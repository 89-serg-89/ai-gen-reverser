import { describe, expect, it } from "vitest";
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { spawnSync } from "child_process";
import {
  AUTO_CONFIG_FORMAT,
  AUTO_CONFIG_SCHEMA_VERSION,
  AutoConfigError,
  AutoConfigValidationError,
  analyzeRomAutoConfig,
  computeAutoConfigHash,
  diffAutoConfigWithManualConfig,
  parseAutoConfigReportJson,
  stringifyAutoConfigReport,
  validateAutoConfigReport,
} from "@ai-gen-reverser/extractor/core/auto-config.js";
import { analyzeRomAutoConfig as analyzeFromPackage } from "@ai-gen-reverser/extractor";
import { DUNE_PATH, makeTmpWorkspace, REPO_WORKSPACE } from "./helpers/fixture-rom.js";

const repoRoot = process.cwd();
const distEntry = path.join(repoRoot, "dist", "index.js");
const ROM_SIZE = 0x10000;

class CodeBuilder {
  readonly rom: Buffer;
  address: number;
  private readonly labels = new Map<string, number>();
  private readonly branchFixups: Array<{ wordOffset: number; label: string }> = [];

  constructor(rom: Buffer, start: number) {
    this.rom = rom;
    this.address = start;
  }

  private word(value: number): void {
    this.rom.writeUInt16BE(value & 0xffff, this.address);
    this.address += 2;
  }

  raw(words: readonly number[]): this {
    for (const word of words) this.word(word);
    return this;
  }

  label(name: string): this {
    if (this.labels.has(name)) throw new Error(`duplicate label ${name}`);
    this.labels.set(name, this.address);
    return this;
  }

  moveq(immediate: number, dn: number): this {
    this.word(0x7000 | ((dn & 7) << 9) | (immediate & 0xff));
    return this;
  }

  lea(an: number, address: number): this {
    this.word(0x41f9 | ((an & 7) << 9));
    this.word((address >>> 16) & 0xffff);
    this.word(address & 0xffff);
    return this;
  }

  moveWordIndexed(an: number, indexDn: number, scaleBits: number, dstDn: number): this {
    this.word(0x3000 | ((dstDn & 7) << 9) | (6 << 3) | (an & 7));
    this.word(((indexDn & 7) << 12) | ((scaleBits & 3) << 9));
    return this;
  }

  addqWord(dn: number, immediate: number): this {
    const quick = immediate === 8 ? 0 : immediate & 7;
    this.word(0x5000 | (quick << 9) | 0x0040 | (dn & 7));
    return this;
  }

  cmpiWord(dn: number, immediate: number): this {
    this.word(0x0c00 | 0x0040 | (dn & 7));
    this.word(immediate & 0xffff);
    return this;
  }

  bne(label: string): this {
    const wordOffset = this.address;
    this.word(0x6600);
    this.branchFixups.push({ wordOffset, label });
    return this;
  }

  rts(): this {
    this.word(0x4e75);
    return this;
  }

  resolve(): void {
    for (const fixup of this.branchFixups) {
      const target = this.labels.get(fixup.label);
      if (target === undefined) throw new Error(`unknown label ${fixup.label}`);
      const displacement = target - (fixup.wordOffset + 2);
      if (displacement < -128 || displacement > 127) {
        throw new Error(`branch to ${fixup.label} out of range`);
      }
      const word = this.rom.readUInt16BE(fixup.wordOffset);
      this.rom.writeUInt16BE((word & 0xff00) | (displacement & 0xff), fixup.wordOffset);
    }
  }
}

function moveByteImmToAbs(value: number, address: number): number[] {
  return [0x13fc, value & 0xff, (address >>> 16) & 0xffff, address & 0xffff];
}

function moveWordImmToAbs(value: number, address: number): number[] {
  return [0x33fc, value & 0xffff, (address >>> 16) & 0xffff, address & 0xffff];
}

function buildSongBank(rom: Buffer, base: number, tracks: number[][]): void {
  const header = Buffer.alloc(1 + tracks.length * 2);
  header[0] = tracks.length;
  let trackOffset = 2 + header.length;
  for (let i = 0; i < tracks.length; i++) {
    header.writeUInt16LE(trackOffset, 1 + i * 2);
    trackOffset += tracks[i]!.length;
  }
  rom.writeUInt16LE(2, base);
  header.copy(rom, base + 2);
  let cursor = base + 2 + header.length;
  for (const track of tracks) {
    Buffer.from(track).copy(rom, cursor);
    cursor += track.length;
  }
}

/** Синтетический ROM: заголовок, простая таблица/циклы, Z80 GEMS-драйвер, FM-таблица и песня. */
function buildSyntheticAutoConfigRom(): Buffer {
  const rom = Buffer.alloc(ROM_SIZE);
  rom.writeUInt32BE(0x00fffffc, 0);
  rom.writeUInt32BE(0x00000200, 4);
  rom.write("SEGA GENESIS    ", 0x100, 16, "ascii");
  rom.write("(C)TEST 2026.DEC", 0x110, 16, "ascii");
  rom.write("AUTO CONFIG TEST".padEnd(48), 0x120, 48, "ascii");
  rom.write("AUTO CONFIG TEST (OVERSEAS)".padEnd(48), 0x150, 48, "ascii");
  rom.write("GM 00000000-00", 0x180, 14, "ascii");
  rom.writeUInt32BE(0, 0x1a0);
  rom.writeUInt32BE(0xffff, 0x1a4);
  rom.writeUInt32BE(0xff0000, 0x1a8);
  rom.writeUInt32BE(0xffffff, 0x1ac);
  rom.write("JUE", 0x1f0, 3, "ascii");

  // Простая lookup-таблица 6 x u16.
  [10, 20, 30, 40, 50, 60].forEach((value, index) => {
    rom.writeUInt16BE(value, 0x1000 + index * 2);
  });

  // Z80-образ GEMS: минимальный entry + ссылки на порты YM2612/PSG.
  Buffer.from([0xf3, 0xed, 0x56, 0x31, 0x20, 0x1b, 0xc3, 0xc3, 0x08]).copy(rom, 0x3000);
  Buffer.from([0x21, 0x00, 0x40, 0x32, 0x00, 0x40, 0x21, 0x11, 0x7f, 0x32, 0x11, 0x7f]).copy(
    rom,
    0x3020,
  );

  // FM-таблица: count=1 (u16LE=2), запись OK.
  rom.writeUInt16LE(2, 0x5000);
  rom[0x5002] = 0;
  rom[0x5003] = 0x3f;
  rom[0x5005] = 0x30;

  // GEMS-банк с одной музыкальной песней.
  const musicTrack = [0x68, 0x50, 0x61, 0x05, 0x86, 0xc6, 0x3c, 0x83, 0xc3, 0x3e, 0x40, 0x60];
  buildSongBank(rom, 0x6000, [musicTrack]);

  const code = new CodeBuilder(rom, 0x200);
  code.label("start").moveq(0, 0).lea(0, 0x1000).label("loop_lookup");
  code.moveWordIndexed(0, 0, 0, 1);
  code.cmpiWord(1, 0x0064);
  code.addqWord(0, 2);
  code.cmpiWord(0, 12);
  code.bne("loop_lookup");
  // Ссылки на звуковые таблицы/банк и на Z80-драйвер (для статического sound-map).
  code.lea(0, 0x3000);
  code.lea(1, 0x5000);
  code.lea(2, 0x6000);
  code.raw(moveWordImmToAbs(0x0100, 0xa11200));
  code.raw(moveWordImmToAbs(0x0100, 0xa11100));
  code.raw(moveByteImmToAbs(0xf3, 0xa00000));
  code.raw(moveByteImmToAbs(0xed, 0xa00001));
  code.raw([0x60fe]);
  code.rts();
  code.resolve();
  return rom;
}

function buildManualFromReport(report: ReturnType<typeof analyzeRomAutoConfig>) {
  return {
    id: report.draft.id,
    name: report.draft.name,
    ...(report.draft.soundDriver ? { soundDriver: report.draft.soundDriver } : {}),
    sounds: {
      ...(report.draft.sounds?.z80Driver ? { z80Driver: report.draft.sounds.z80Driver } : {}),
      ...(report.draft.sounds?.music
        ? {
            music: Object.fromEntries(
              Object.entries(report.draft.sounds.music).map(([key, song]) => [
                key,
                {
                  bankAddress: song.bankAddress,
                  songId: song.songId,
                  durationTicks: song.durationTicks,
                },
              ]),
            ),
          }
        : {}),
      ...(report.draft.sounds?.patchTables
        ? {
            patches: {
              auto: {
                ...(report.draft.sounds.patchTables.find((table) => table.kind === "fm")
                  ? {
                      fmTableAddress: report.draft.sounds.patchTables.find((table) => table.kind === "fm")!
                        .address,
                    }
                  : {}),
              },
            },
          }
        : {}),
    },
    logic: {
      functions: Object.fromEntries(
        Object.entries(report.draft.logic?.functions ?? {}).map(([key, fn]) => [
          key,
          { address: fn.address, instructionCount: fn.instructionCount },
        ]),
      ),
      data: {
        tables: Object.fromEntries(
          Object.entries(report.draft.logic?.data?.tables ?? {}).map(([key, table]) => [
            key,
            { address: table.address, entrySize: table.entrySize, count: table.count },
          ]),
        ),
      },
    },
  };
}

describe("autoconfig (10.5): автогенерация конфига с evidence/confidence", () => {
  it("собирает черновик, evidence и детерминированный валидируемый отчёт", () => {
    const rom = buildSyntheticAutoConfigRom();
    const report = analyzeRomAutoConfig(rom, {
      id: "synthetic",
      codeMap: { fuzz: false },
      dataMap: { fuzz: false },
      soundMap: { trace: false, maxSongs: 8 },
      vdpAssets: { frames: 2 },
    });
    expect(report.schemaVersion).toBe(AUTO_CONFIG_SCHEMA_VERSION);
    expect(report.format).toBe(AUTO_CONFIG_FORMAT);
    expect(report.rom.size).toBe(rom.length);
    expect(report.rom.sha256).toBe(crypto.createHash("sha256").update(rom).digest("hex"));
    expect(report.draft.id).toBe("synthetic");
    expect(report.draft.name).toBe("AUTO CONFIG TEST");
    expect(report.draft.soundDriver).toBe("GEMS");

    // Водитель Z80 и песня из GEMS-банка найдены без ручного конфига.
    expect(report.draft.sounds?.z80Driver?.address).toBe("0x003000");
    expect(report.draft.sounds?.music).toBeDefined();
    expect(Object.keys(report.draft.sounds?.music ?? {}).length).toBeGreaterThan(0);
    expect(report.draft.sounds?.patchTables?.some((table) => table.kind === "fm" && table.address === "0x005000")).toBe(
      true,
    );

    // Функции и простая таблица данных перенесены в черновик.
    expect(Object.keys(report.draft.logic?.functions ?? {}).length).toBeGreaterThan(0);
    expect(report.draft.logic?.functions?.sub_0200?.address).toBe("0x000200");
    expect(report.draft.logic?.data?.tables?.table_0x001000).toMatchObject({
      address: "0x001000",
      entrySize: 2,
      fields: [{ name: "value", offset: 0, type: "u16" }],
    });
    expect(report.draft.logic?.data?.tables?.table_0x001000?.count).toBeGreaterThanOrEqual(6);

    // VDP-секция присутствует, ручные секции честно помечены not-derived.
    expect(report.draft.graphics?.vdp).toBeDefined();
    expect(report.sections.find((section) => section.name === "gameplay")?.status).toBe("not-derived");
    expect(report.sections.find((section) => section.name === "compression")?.status).toBe("not-derived");
    expect(report.sections.find((section) => section.name === "sound")?.status).toBe("partial");
    expect(["high", "medium", "low"]).toContain(report.confidence);

    // Evidence/confidence у каждого ключевого сгенерированного поля.
    const evidencePaths = new Set(report.evidence.map((entry) => entry.path));
    for (const requiredPath of [
      "id",
      "name",
      "soundDriver",
      "sounds.z80Driver",
      "logic.functions.sub_0200",
      "logic.data.tables.table_0x001000",
    ]) {
      expect(evidencePaths.has(requiredPath), requiredPath).toBe(true);
    }
    expect(report.evidence.every((entry) => entry.evidence.length > 0)).toBe(true);
    expect(report.summary.evidenceCount).toBe(report.evidence.length);
    expect(report.summary.generatedFunctions).toBe(Object.keys(report.draft.logic?.functions ?? {}).length);
    expect(report.summary.generatedTables).toBe(Object.keys(report.draft.logic?.data?.tables ?? {}).length);

    // Валидация, round-trip, хэш и детерминизм.
    expect(validateAutoConfigReport(report)).toEqual({ success: true, report });
    expect(parseAutoConfigReportJson(stringifyAutoConfigReport(report))).toEqual(report);
    expect(parseAutoConfigReportJson(JSON.stringify(report))).toEqual(report);
    expect(computeAutoConfigHash(report)).toMatch(/^[0-9a-f]{64}$/);
    const again = analyzeRomAutoConfig(rom, {
      id: "synthetic",
      codeMap: { fuzz: false },
      dataMap: { fuzz: false },
      soundMap: { trace: false, maxSongs: 8 },
      vdpAssets: { frames: 2 },
    });
    expect(again).toEqual(report);
    expect(computeAutoConfigHash(again)).toBe(computeAutoConfigHash(report));

    // Пакетный экспорт.
    expect(typeof analyzeFromPackage).toBe("function");
  }, 60_000);

  it("diff с ручным конфигом: совпадения, расхождения, auto/manual-only и пробелы секций", () => {
    const rom = buildSyntheticAutoConfigRom();
    const base = analyzeRomAutoConfig(rom, {
      id: "synthetic",
      codeMap: { fuzz: false },
      dataMap: { fuzz: false },
      soundMap: { trace: false, maxSongs: 8 },
      vdpAssets: { frames: 2 },
    });
    const manual = {
      ...buildManualFromReport(base),
      name: "Manual Different Name",
      sounds: {
        ...buildManualFromReport(base).sounds,
        music: {
          ...(buildManualFromReport(base).sounds.music ?? {}),
          extraSong: { bankAddress: "0x00070000", songId: 99, durationTicks: 120 },
          extraSong2: { bankAddress: "0x00071000", songId: 100, durationTicks: 120 },
          extraSong3: { bankAddress: "0x00072000", songId: 101, durationTicks: 120 },
        },
      },
      graphics: { titleScreen: { tiles: { address: "0x00000100" }, planes: [], paletteSegments: [] } },
      gameplay: { rules: { victoryCondition: "defeat all enemies" } },
    };
    const report = analyzeRomAutoConfig(rom, {
      id: "synthetic",
      codeMap: { fuzz: false },
      dataMap: { fuzz: false },
      soundMap: { trace: false, maxSongs: 8 },
      vdpAssets: { frames: 2 },
      manualConfig: manual,
      limits: { maxDiffEntries: 2 },
    });
    expect(report.diff).toBeDefined();
    const diff = report.diff!;
    expect(diff.manual.id).toBe("synthetic");
    expect(diff.manual.sections).toContain("graphics");
    expect(diff.groups.fields.mismatched.some((entry) => entry.key === "name")).toBe(true);
    expect(diff.groups.fields.matched.some((entry) => entry.key === "id")).toBe(true);
    expect(diff.groups.fields.matched.some((entry) => entry.key === "soundDriver")).toBe(true);
    expect(diff.groups.fields.matched.some((entry) => entry.key === "sounds.z80Driver.address")).toBe(true);
    expect(diff.groups.songs.manualOnly.some((entry) => entry.key.endsWith(":99"))).toBe(true);
    expect(diff.groups.songs.matched.length).toBeGreaterThan(0);
    expect(diff.groups.patchTables.matched.some((entry) => entry.key === "fm:0x005000")).toBe(true);
    expect(diff.groups.functions.matched.some((entry) => entry.key === "0x000200")).toBe(true);
    expect(diff.groups.tables.matched.some((entry) => entry.key === "0x001000")).toBe(true);
    expect(diff.manualOnlySections.map((gap) => gap.path)).toContain("graphics.titleScreen");
    expect(diff.manualOnlySections.map((gap) => gap.path)).toContain("gameplay");
    expect(diff.groups.songs.truncated).toBe(true);
    expect(diff.summary.truncated).toBe(true);
    expect(diff.summary.matchRatio).toBeGreaterThan(0);
    expect(validateAutoConfigReport(report).success).toBe(true);
    expect(parseAutoConfigReportJson(stringifyAutoConfigReport(report))).toEqual(report);

    // Адрес с ведущими нулями тоже нормализуется (Dune: 0x00124DC).
    const manualLeadingZero = {
      ...manual,
      logic: {
        functions: {
          fn: { address: "0x000000200", instructionCount: base.draft.logic?.functions?.sub_0200?.instructionCount },
        },
      },
    };
    const leadingDiff = diffAutoConfigWithManualConfig(base, manualLeadingZero);
    expect(leadingDiff.groups.functions.matched.some((entry) => entry.key === "0x000200")).toBe(true);

    // Некорректные входы diff.
    expect(() => diffAutoConfigWithManualConfig(base, null)).toThrow(AutoConfigError);
    expect(() => diffAutoConfigWithManualConfig(base, [])).toThrow(AutoConfigError);
    expect(() =>
      diffAutoConfigWithManualConfig(base, { logic: { functions: { broken: { address: "0xZZ" } } } }),
    ).not.toThrow();
    const brokenWarnings = diffAutoConfigWithManualConfig(base, {
      logic: { functions: { broken: { address: "0xZZ" } } },
    });
    expect(brokenWarnings.warnings.some((warning) => warning.includes("broken"))).toBe(true);
  }, 60_000);

  it("валидирует отчёт и опции", () => {
    const rom = buildSyntheticAutoConfigRom();
    expect(() => analyzeRomAutoConfig(new Uint8Array(10))).toThrow(/at least 0x200/);
    expect(() =>
      analyzeRomAutoConfig(rom, { id: "bad id", codeMap: { fuzz: false }, vdpAssets: { frames: 1 } }),
    ).toThrow(/id must match/);
    expect(() =>
      analyzeRomAutoConfig(rom, {
        codeMap: { fuzz: false },
        dataMap: { fuzz: false },
        soundMap: { trace: false },
        vdpAssets: { frames: 1 },
        limits: { maxDiffEntries: 0 },
      }),
    ).toThrow(/maxDiffEntries/);

    const report = analyzeRomAutoConfig(rom, {
      codeMap: { fuzz: false },
      dataMap: { fuzz: false },
      soundMap: { trace: false, maxSongs: 8 },
      vdpAssets: { frames: 2 },
    });
    expect(validateAutoConfigReport({ ...report, schemaVersion: 2 }).success).toBe(false);
    expect(validateAutoConfigReport({ ...report, format: "other" }).success).toBe(false);
    expect(() => parseAutoConfigReportJson("{bad")).toThrow(AutoConfigValidationError);

    const duplicateEvidence = {
      ...report,
      evidence: [report.evidence[0], report.evidence[0]],
      summary: { ...report.summary, evidenceCount: 2 },
    };
    const duplicateResult = validateAutoConfigReport(duplicateEvidence);
    expect(duplicateResult.success).toBe(false);
    if (!duplicateResult.success) {
      expect(duplicateResult.errors.join("\n")).toContain("duplicate evidence path");
    }

    const badSummary = { ...report, summary: { ...report.summary, generatedFunctions: 999 } };
    expect(validateAutoConfigReport(badSummary).success).toBe(false);

    const badTable = {
      ...report,
      draft: {
        ...report.draft,
        logic: {
          ...report.draft.logic,
          data: {
            tables: {
              ...report.draft.logic?.data?.tables,
              bad: {
                address: "0x001000",
                entrySize: 2,
                count: 6,
                fields: [{ name: "value", offset: 1, type: "u16" }],
              },
            },
          },
        },
      },
      summary: { ...report.summary, generatedTables: report.summary.generatedTables + 1 },
      sources: {
        ...report.sources,
        dataMap: {
          ...report.sources.dataMap,
          generatedTables: report.sources.dataMap.generatedTables + 1,
        },
      },
    };
    const badTableResult = validateAutoConfigReport(badTable);
    expect(badTableResult.success).toBe(false);
    if (!badTableResult.success) {
      expect(badTableResult.errors.join("\n")).toContain("field exceeds entrySize");
    }

    const withDiff = analyzeRomAutoConfig(rom, {
      codeMap: { fuzz: false },
      dataMap: { fuzz: false },
      soundMap: { trace: false, maxSongs: 8 },
      vdpAssets: { frames: 2 },
      manualConfig: buildManualFromReport(report),
    });
    const brokenDiff = {
      ...withDiff,
      diff: {
        ...withDiff.diff!,
        summary: { ...withDiff.diff!.summary, matchedEntries: 999 },
      },
    };
    expect(validateAutoConfigReport(brokenDiff).success).toBe(false);
  }, 60_000);
});

describe("autoconfig CLI (10.5)", () => {
  it("пишет отчёт в workspace/extracted и поддерживает --manual diff", () => {
    const ws = makeTmpWorkspace();
    try {
      fs.writeFileSync(ws.romPath, buildSyntheticAutoConfigRom());
      const romForManual = fs.readFileSync(ws.romPath);
      const first = analyzeRomAutoConfig(romForManual, {
        id: "test",
        codeMap: { fuzz: false },
        dataMap: { fuzz: false },
        soundMap: { trace: false, maxSongs: 8 },
        vdpAssets: { frames: 2 },
      });
      const manualPath = path.join(ws.root, "manual.json");
      fs.writeFileSync(manualPath, `${JSON.stringify(buildManualFromReport(first), null, 2)}\n`);

      const run = spawnSync(
        process.execPath,
        [
          distEntry,
          "autoconfig",
          ws.romPath,
          "--id",
          "test",
          "--name",
          "Synthetic Test",
          "--manual",
          manualPath,
          "--no-fuzz",
          "--frames",
          "2",
          "--max-songs",
          "8",
        ],
        {
          cwd: repoRoot,
          env: { ...process.env, WORKSPACE_PATH: ws.root },
          encoding: "utf-8",
        },
      );
      expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(0);
      expect(run.stdout).toContain("Auto config saved:");
      expect(run.stdout).toContain("Identity: test");
      expect(run.stdout).toContain("Driver: GEMS");
      expect(run.stdout).toContain("Generated: functions");
      expect(run.stdout).toContain("Diff:");
      expect(run.stdout).toContain("Evidence:");
      const outputPath = path.join(ws.root, "extracted", "test", "analysis", "autoconfig.json");
      expect(fs.existsSync(outputPath)).toBe(true);
      const report = parseAutoConfigReportJson(fs.readFileSync(outputPath, "utf-8"));
      expect(report.draft.id).toBe("test");
      expect(report.draft.name).toBe("Synthetic Test");
      expect(report.diff?.groups.fields.matched.some((entry) => entry.key === "sounds.z80Driver.address")).toBe(
        true,
      );
      expect(report.diff?.groups.songs.matched.length).toBeGreaterThan(0);
    } finally {
      ws.cleanup();
    }
  }, 60_000);

  it("отклоняет некорректные опции, конфликты и выход за workspace/extracted", () => {
    const ws = makeTmpWorkspace();
    try {
      fs.writeFileSync(ws.romPath, buildSyntheticAutoConfigRom());
      const env = { ...process.env, WORKSPACE_PATH: ws.root };
      const run = (args: string[]) =>
        spawnSync(process.execPath, [distEntry, "autoconfig", ...args], {
          cwd: repoRoot,
          env,
          encoding: "utf-8",
        });

      expect(run([]).stderr).toMatch(/ROM path is required/);
      expect(run([ws.romPath, "roms/escape.json", "--no-fuzz"]).stderr).toMatch(/extracted/);
      expect(run([ws.romPath, "--unknown"]).stderr).toMatch(/unknown option --unknown/);
      expect(run([ws.romPath, "--no-fuzz", "--iterations", "1"]).stderr).toMatch(/--no-fuzz cannot be combined/);
      expect(run([ws.romPath, "--sample-rate", "22050"]).stderr).toMatch(/require --sound-trace/);
      expect(run([ws.romPath, "--sound-trace", "--no-trace"]).stderr).toMatch(
        /--sound-trace cannot be combined with --no-trace/,
      );
      expect(run([ws.romPath, "--frames", "0", "--no-fuzz"]).stderr).toMatch(/frames/);
      expect(run([ws.romPath, "--manual", "../outside.json", "--no-fuzz"]).stderr).toMatch(/workspace/);
      expect(run([ws.romPath, "extracted/out.txt", "--no-fuzz"]).stderr).toMatch(/\.json/);
      const trace = run([ws.romPath, "--sound-trace", "--sound-frames", "2", "--no-fuzz", "--frames", "2"]);
      expect(trace.status, trace.stderr).toBe(0);
      expect(trace.stdout).toContain("Auto config saved:");
    } finally {
      ws.cleanup();
    }
  }, 60_000);
});

const duneAvailable = fs.existsSync(DUNE_PATH);
const duneConfigPath = path.join(REPO_WORKSPACE, "games-configs", "dune.json");

describe.skipIf(!duneAvailable || !fs.existsSync(duneConfigPath))(
  "autoconfig (10.5): diff с ручным конфигом Dune",
  () => {
    it("совпадает с ручным конфигом по звуку/таблицам/функциям и перечисляет ручные пробелы", () => {
      const rom = fs.readFileSync(DUNE_PATH);
      const manualConfig = JSON.parse(fs.readFileSync(duneConfigPath, "utf-8")) as unknown;
      const report = analyzeRomAutoConfig(rom, {
        id: "dune",
        codeMap: { fuzz: false },
        dataMap: { fuzz: false },
        soundMap: { trace: false, maxSongs: 256 },
        vdpAssets: { frames: 2 },
        manualConfig,
      });
      expect(validateAutoConfigReport(report)).toEqual({ success: true, report });
      expect(report.draft.soundDriver).toBe("GEMS");
      expect(report.draft.sounds?.z80Driver).toMatchObject({ address: "0x002952", size: 6282 });
      expect(report.diff).toBeDefined();
      const diff = report.diff!;

      expect(diff.groups.fields.matched.some((entry) => entry.key === "soundDriver")).toBe(true);
      expect(diff.groups.fields.matched.some((entry) => entry.key === "sounds.z80Driver.address")).toBe(true);
      expect(diff.groups.fields.matched.some((entry) => entry.key === "sounds.z80Driver.size")).toBe(true);
      expect(diff.groups.songs.matched.some((entry) => entry.key === "0x0CF970:0")).toBe(true);
      expect(diff.groups.songs.matched.some((entry) => entry.key === "0x0F6363:20")).toBe(true);
      // Все 6 таблиц патчей ручного конфига (FM/PSG/DAC) найдены автоматически.
      expect(diff.groups.patchTables.matched.length).toBe(6);
      expect(diff.groups.patchTables.manualOnly).toEqual([]);
      // Все три ручные функции найдены по адресу; instructionCount у readJoystickInput расходится.
      expect(diff.groups.functions.manualOnly).toEqual([]);
      expect(diff.groups.functions.matched.some((entry) => entry.key === "0x000FD4")).toBe(true);
      expect(diff.groups.functions.matched.some((entry) => entry.key === "0x0124DC")).toBe(true);
      expect(diff.groups.functions.mismatched.some((entry) => entry.key === "0x000EC0")).toBe(true);
      const manualGaps = diff.manualOnlySections.map((gap) => gap.path);
      expect(manualGaps).toContain("graphics.titleScreen");
      expect(manualGaps).toContain("graphics.sprites");
      expect(manualGaps).toContain("gameplay");
      expect(manualGaps).toContain("remake");
      expect(manualGaps).toContain("knownAddresses");
      expect(manualGaps).toContain("logic.data.entryPoints");
      expect(diff.summary.matchRatio).toBeGreaterThan(0.7);
    }, 120_000);
  },
);
