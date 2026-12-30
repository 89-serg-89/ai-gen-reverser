import { describe, expect, it } from "vitest";
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { spawnSync } from "child_process";
import {
  CORPUS_METRICS_FORMAT,
  CORPUS_METRICS_SCHEMA_VERSION,
  CorpusMetricsError,
  CorpusMetricsValidationError,
  computeCorpusMetricsHash,
  parseCorpusMetricsReport,
  parseCorpusMetricsReportJson,
  runCorpusMetrics,
  stringifyCorpusMetricsReport,
  validateCorpusMetricsReport,
  type CorpusMetricsEntry,
  type CorpusMetricsReport,
} from "@ai-gen-reverser/extractor/core/corpus-metrics.js";
import type { AutoConfigDetailedAnalysis } from "@ai-gen-reverser/extractor/core/auto-config.js";
import { runCorpusMetrics as runFromPackage } from "@ai-gen-reverser/extractor";
import { DUNE_PATH, makeTmpWorkspace } from "./helpers/fixture-rom.js";

const repoRoot = process.cwd();
const distEntry = path.join(repoRoot, "dist", "index.js");
const ROM_SIZE = 0x10000;

// ---------------------------------------------------------------------------
// Синтетический ROM с кодом, таблицей, GEMS-драйвером, FM-таблицей и песней
// ---------------------------------------------------------------------------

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
      if (displacement < -128 || displacement > 127) throw new Error(`branch to ${fixup.label} out of range`);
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

/** Синтетический ROM: заголовок, lookup-таблица, ASCII-текст, GEMS-драйвер/FM-таблица/песня. */
function buildSyntheticMetricsRom(): Buffer {
  const rom = Buffer.alloc(ROM_SIZE);
  rom.writeUInt32BE(0x00fffffc, 0);
  rom.writeUInt32BE(0x00000200, 4);
  rom.write("SEGA GENESIS    ", 0x100, 16, "ascii");
  rom.write("(C)TEST 2026.DEC", 0x110, 16, "ascii");
  rom.write("METRICS TEST".padEnd(48), 0x120, 48, "ascii");
  rom.write("METRICS TEST (OVERSEAS)".padEnd(48), 0x150, 48, "ascii");
  rom.write("GM 00000000-00", 0x180, 14, "ascii");
  rom.writeUInt32BE(0, 0x1a0);
  rom.writeUInt32BE(0xffff, 0x1a4);
  rom.writeUInt32BE(0xff0000, 0x1a8);
  rom.writeUInt32BE(0xffffff, 0x1ac);
  rom.write("JUE", 0x1f0, 3, "ascii");

  // Lookup-таблица 10 x u16.
  [10, 20, 30, 40, 50, 60, 70, 80, 90, 100].forEach((value, index) => {
    rom.writeUInt16BE(value, 0x1000 + index * 2);
  });
  // ASCII-строка без нулевого терминатора, ограниченная нулями вокруг.
  Buffer.from("METRICS TEST STRING").copy(rom, 0x1100);

  // Z80-образ GEMS: минимальный entry + ссылки на порты YM2612/PSG.
  Buffer.from([0xf3, 0xed, 0x56, 0x31, 0x20, 0x1b, 0xc3, 0xc3, 0x08]).copy(rom, 0x3000);
  Buffer.from([0x21, 0x00, 0x40, 0x32, 0x00, 0x40, 0x21, 0x11, 0x7f, 0x32, 0x11, 0x7f]).copy(rom, 0x3020);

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
  code.cmpiWord(0, 20);
  code.bne("loop_lookup");
  code.lea(0, 0x3000);
  code.lea(1, 0x5000);
  code.lea(2, 0x6000);
  code.lea(3, 0x1100);
  code.raw(moveWordImmToAbs(0x0100, 0xa11200));
  code.raw(moveWordImmToAbs(0x0100, 0xa11100));
  code.raw(moveByteImmToAbs(0xf3, 0xa00000));
  code.raw([0x60fe]);
  code.rts();
  code.resolve();
  return rom;
}

// ---------------------------------------------------------------------------
// Минимальный fake detailed-анализатор для точных проверок формул и агрегатов
// ---------------------------------------------------------------------------

function fakeAnalysis(overrides: {
  fuzzEnabled?: boolean;
  sections?: Array<{ name: string; status: "derived" | "partial" | "not-derived"; confidence: "high" | "medium" | "low" }>;
  skippedTables?: number;
  driver?: "GEMS" | "SMPS" | "custom" | "unknown";
  songConfidence?: "high" | "medium" | "low";
} = {}): AutoConfigDetailedAnalysis {
  const fuzzEnabled = overrides.fuzzEnabled ?? true;
  const sections = overrides.sections ?? [
    { name: "identity", status: "derived", confidence: "high" },
    { name: "data", status: "partial", confidence: "medium" },
    { name: "gameplay", status: "not-derived", confidence: "low" },
  ];
  return {
    codeMap: {
      functions: [
        { address: 0x200, endAddress: 0x300, instructionCount: 8, reachedByFuzz: false },
        { address: 0x300, endAddress: 0x340, instructionCount: 4, reachedByFuzz: true },
      ],
      directCalls: [{}, {}],
      indirectCalls: [{ resolvedTargets: [0x300] }, { resolvedTargets: [] }],
      unresolvedTargets: ["0x000900"],
      jumpTables: [{}],
      dataReferences: [{}, {}, {}],
      fuzz: { enabled: fuzzEnabled },
      coverage: {
        instructionCount: 12,
        resolvedIndirectCallCount: 1,
        fuzzExecutedRomInstructions: 8,
        fuzzCoveredStaticInstructions: fuzzEnabled ? 6 : 0,
        functionsReachedByFuzz: fuzzEnabled ? 1 : 0,
      },
    },
    dataMap: {
      tables: [
        { address: 0x400, byteLength: 32, confidence: "high", role: "lookup-table" },
        { address: 0x500, byteLength: 32, confidence: "low", role: "data-table" },
      ],
      texts: [{ address: 0x600, byteLength: 16, confidence: "medium" }],
      rules: [
        { confidence: "low" },
        { confidence: "medium" },
      ],
      summary: {
        tableCount: 2,
        dataTableCount: 1,
        recordTableCount: 0,
        pointerTableCount: 0,
        lookupTableCount: 1,
        textCount: 1,
        ruleCount: 2,
        runtimeRomReads: 10,
        runtimeRomReadAddresses: 5,
        fuzzTruncatedRuns: 1,
      },
    },
    soundMap: {
      driver: { driver: overrides.driver ?? "GEMS", confidence: "high" },
      songs: [{ confidence: overrides.songConfidence ?? "low" }],
      patchTables: [{ confidence: "medium" }],
      summary: {
        songCount: 1,
        musicSongCount: 1,
        sfxSongCount: 0,
        patchTableCount: 1,
        fmTableCount: 1,
        psgTableCount: 0,
        dacTableCount: 0,
      },
      config: { trace: false },
      audio: { captured: false, silent: true },
    },
    vdpAssets: {
      summary: {
        frames: 2,
        displayEnabledFrames: 2,
        scenes: 1,
        staticScenes: 1,
        dynamicScenes: 0,
        scrollingScenes: 0,
        palettes: 1,
        tiles: 4,
        spriteFrames: 0,
        animations: 0,
        levels: 0,
      },
    },
    report: {
      confidence: "medium",
      evidence: [{}, {}, {}, {}],
      sections,
      sources: { dataMap: { skippedTables: overrides.skippedTables ?? 1 } },
      warnings: ["code-map: synthetic warning"],
    },
  } as unknown as AutoConfigDetailedAnalysis;
}

function entry(id: string, rom: Uint8Array, kind: CorpusMetricsEntry["kind"] = "synthetic"): CorpusMetricsEntry {
  return { id, kind, rom };
}

describe("corpus metrics (10.6): покрытие кода, доля данных, частые пробелы", () => {
  it("считает байтовое покрытие, доли и пробелы по каждому ROM", async () => {
    const rom = new Uint8Array(2048);
    const analysis = fakeAnalysis();
    const report = await runCorpusMetrics(
      { entries: [entry("fake-one", rom)], frames: 2, fuzz: { iterations: 1, frames: 1 } },
      { analyzeRom: () => analysis },
    );
    expect(report.schemaVersion).toBe(CORPUS_METRICS_SCHEMA_VERSION);
    expect(report.format).toBe(CORPUS_METRICS_FORMAT);
    expect(report.config).toEqual({
      frames: 2,
      region: "ntsc",
      fuzz: { enabled: true, iterations: 1, frames: 1, seed: 0x5eed1234, maxStepsPerRun: 250_000 },
      soundTrace: false,
      soundFrames: 120,
      maxSongs: 256,
      maxPatchTables: 64,
    });
    expect(report.entries).toHaveLength(1);
    const item = report.entries[0]!;
    expect(item.status).toBe("analyzed");
    expect(item.failure).toBeNull();
    expect(item.rom).toEqual({
      size: 2048,
      sha256: crypto.createHash("sha256").update(rom).digest("hex"),
    });
    expect(item.warnings).toEqual(["code-map: synthetic warning"]);
    const m = item.metrics!;
    // Код: 0x200..0x300 (256) + 0x300..0x340 (64) = 320 байт.
    expect(m.romBytes).toBe(2048);
    expect(m.code.codeBytes).toBe(320);
    expect(m.code.fuzzEnabled).toBe(true);
    expect(m.code.instructionCoverageRatio).toBe(0.5);
    expect(m.code.functionCoverageRatio).toBe(0.5);
    expect(m.code.unresolvedIndirectCallCount).toBe(1);
    expect(m.code.resolvedIndirectCallCount).toBe(1);
    // Данные: таблицы 0x400..0x420 + 0x500..0x520 = 64, текст 0x600..0x610 = 16.
    expect(m.data.tableBytes).toBe(64);
    expect(m.data.textBytes).toBe(16);
    expect(m.data.parsedDataBytes).toBe(80);
    expect(m.data.nonCodeBytes).toBe(1728);
    expect(m.data.unclassifiedBytes).toBe(1648);
    expect(m.data.dataShareRatio).toBe(0.046296);
    expect(m.data.accountedByteRatio).toBe(0.195313);
    expect(m.data.lowConfidenceTableCount).toBe(1);
    expect(m.data.lowConfidenceTextCount).toBe(0);
    expect(m.data.lowConfidenceRuleCount).toBe(1);
    expect(m.data.skippedTableCount).toBe(1);
    expect(m.sound).toMatchObject({
      driver: "GEMS",
      driverKnown: true,
      songCount: 1,
      patchTableCount: 1,
      lowConfidenceSongCount: 1,
      lowConfidencePatchTableCount: 0,
      lowConfidenceCandidateCount: 1,
      traceEnabled: false,
      audioActive: false,
    });
    expect(m.graphics).toMatchObject({ scenes: 1, displayEnabledFrames: 2, spriteFrames: 0, levels: 0 });
    expect(m.autoconfig).toMatchObject({
      confidence: "medium",
      evidenceCount: 4,
      derivedSections: 1,
      partialSections: 1,
      notDerivedSections: 1,
    });

    const codes = item.gaps.map((gap) => gap.code);
    expect(codes).toEqual([
      "autoconfig.section-not-derived.gameplay",
      "autoconfig.section-partial.data",
      "code.function-not-reached-by-fuzz",
      "code.unresolved-indirect-call",
      "code.unresolved-target",
      "data.fuzz-truncated-run",
      "data.low-confidence-rule",
      "data.low-confidence-table",
      "data.skipped-table",
      "data.unclassified-bytes",
      "graphics.no-levels",
      "graphics.no-sprites",
      "sound.low-confidence-candidate",
    ]);
    expect(item.gaps.find((gap) => gap.code === "data.unclassified-bytes")).toEqual({
      code: "data.unclassified-bytes",
      category: "data",
      count: 1648,
    });
    expect(item.gaps.find((gap) => gap.code === "code.unresolved-target")?.count).toBe(1);

    // Сводка и агрегат пробелов.
    expect(report.summary.total).toBe(1);
    expect(report.summary.analyzed).toBe(1);
    expect(report.summary.byKind.synthetic).toBe(1);
    expect(report.summary.code.codeBytes).toBe(320);
    expect(report.summary.code.instructionCoverageRatio).toBe(0.5);
    expect(report.summary.code.functionCoverageRatio).toBe(0.5);
    expect(report.summary.data.parsedDataBytes).toBe(80);
    expect(report.summary.data.dataShareRatio).toBe(0.046296);
    expect(report.summary.data.accountedByteRatio).toBe(0.195313);
    expect(report.summary.sound.driverKnownEntries).toBe(1);
    expect(report.summary.autoconfig.derivedSections).toBe(1);
    expect(report.summary.gaps.entriesWithGaps).toBe(1);
    expect(report.summary.gaps.uniqueGapCount).toBe(report.gaps.length);
    expect(report.summary.gaps.totalCount).toBe(
      item.gaps.reduce((sum, gap) => sum + gap.count, 0),
    );
    expect(report.gaps[0]?.entries).toEqual(["fake-one"]);
    expect(report.gaps.find((gap) => gap.code === "data.unclassified-bytes")).toMatchObject({
      category: "data",
      count: 1648,
      entryCount: 1,
    });

    // Валидация, round-trip и детерминизм.
    expect(validateCorpusMetricsReport(report)).toEqual({ success: true, report });
    expect(parseCorpusMetricsReport(report)).toEqual(report);
    expect(parseCorpusMetricsReportJson(stringifyCorpusMetricsReport(report))).toEqual(report);
    expect(parseCorpusMetricsReportJson(JSON.stringify(report))).toEqual(report);
    expect(computeCorpusMetricsHash(report)).toMatch(/^[0-9a-f]{64}$/);

    const again = await runCorpusMetrics(
      { entries: [entry("fake-one", rom)], frames: 2, fuzz: { iterations: 1, frames: 1 } },
      { analyzeRom: () => analysis },
    );
    expect(again).toEqual(report);
    expect(computeCorpusMetricsHash(again)).toBe(computeCorpusMetricsHash(report));
    expect(typeof runFromPackage).toBe("function");
  });

  it("агрегирует несколько ROM, сортирует частые пробелы и поддерживает --no-fuzz", async () => {
    const first = new Uint8Array(2048);
    const second = new Uint8Array(4096);
    const fuzzOff = fakeAnalysis({ fuzzEnabled: false, driver: "unknown", songConfidence: "high" });
    const report = await runCorpusMetrics(
      {
        entries: [
          { id: "rom-b", kind: "local", rom: first },
          { id: "rom-a", kind: "homebrew", rom: second },
        ],
        frames: 2,
        fuzz: false,
        soundTrace: true,
        soundFrames: 2,
        maxSongs: 8,
        maxPatchTables: 4,
      },
      { analyzeRom: () => fuzzOff },
    );
    expect(report.config.fuzz).toEqual({
      enabled: false,
      iterations: 0,
      frames: 0,
      seed: 0x5eed1234,
      maxStepsPerRun: 250_000,
    });
    expect(report.config.soundTrace).toBe(true);
    expect(report.config.soundFrames).toBe(2);
    expect(report.entries.map((item) => item.id)).toEqual(["rom-b", "rom-a"]);
    for (const item of report.entries) {
      expect(item.metrics?.code.fuzzEnabled).toBe(false);
      expect(item.metrics?.code.instructionCoverageRatio).toBe(0);
      expect(item.metrics?.code.functionCoverageRatio).toBe(0);
      expect(item.gaps.some((gap) => gap.code.startsWith("code.function-not-reached"))).toBe(false);
      expect(item.gaps.some((gap) => gap.code === "sound.driver-unknown")).toBe(true);
    }
    // 2048: nonCode 1728, parsed 80; 4096: nonCode 3776, parsed 80.
    expect(report.summary.data.nonCodeBytes).toBe(5504);
    expect(report.summary.data.parsedDataBytes).toBe(160);
    expect(report.summary.data.dataShareRatio).toBe(0.02907);
    expect(report.summary.data.accountedByteRatio).toBe(0.130208);
    expect(report.summary.analyzedByKind).toEqual({ synthetic: 0, homebrew: 1, local: 1 });
    expect(report.summary.sound.driverUnknownEntries).toBe(2);
    const unclassified = report.gaps.find((gap) => gap.code === "data.unclassified-bytes")!;
    expect(unclassified.entryCount).toBe(2);
    expect(unclassified.count).toBe(1648 + 3696);
    expect(unclassified.entries).toEqual(["rom-a", "rom-b"]);
    // Сортировка: сначала по entryCount убыв., затем count убыв., затем code возр.
    for (let index = 1; index < report.gaps.length; index++) {
      const previous = report.gaps[index - 1]!;
      const current = report.gaps[index]!;
      expect(
        previous.entryCount > current.entryCount ||
          (previous.entryCount === current.entryCount && previous.count > current.count) ||
          (previous.entryCount === current.entryCount &&
            previous.count === current.count &&
            previous.code < current.code),
      ).toBe(true);
    }
    expect(validateCorpusMetricsReport(report).success).toBe(true);
  });

  it("обрабатывает read-error, analysis-error и не роняет корпус", async () => {
    const okRom = new Uint8Array(1024);
    const badRom = new Uint8Array(1024);
    badRom[0] = 1;
    const report = await runCorpusMetrics(
      {
        entries: [
          { id: "ok", kind: "synthetic", rom: okRom },
          { id: "missing", kind: "local", romPath: "roms/missing.gen", loadError: "not found" },
          { id: "empty", kind: "homebrew" },
          { id: "broken", kind: "local", rom: badRom },
        ],
        frames: 2,
        fuzz: false,
      },
      {
        analyzeRom: (rom) => {
          if (rom[0] === 1) throw new Error("analyzer exploded");
          return fakeAnalysis();
        },
      },
    );
    expect(report.summary.analyzed).toBe(1);
    expect(report.summary.failed).toBe(3);
    const [ok, missing, empty, broken] = report.entries;
    expect(ok?.status).toBe("analyzed");
    expect(missing).toMatchObject({
      status: "read-error",
      rom: { size: 0, sha256: "0".repeat(64), path: "roms/missing.gen" },
      failure: { category: "read-error", detail: "not found" },
      metrics: null,
      gaps: [],
    });
    expect(empty).toMatchObject({
      status: "read-error",
      failure: { category: "read-error" },
      metrics: null,
    });
    expect(broken).toMatchObject({
      status: "analysis-error",
      failure: { category: "analysis-error", detail: "analyzer exploded" },
      metrics: null,
      gaps: [],
    });
    expect(broken?.rom.size).toBe(1024);
    expect(report.warnings).toContain("analysis error for broken: analyzer exploded");
    expect(validateCorpusMetricsReport(report).success).toBe(true);
  });

  it("валидирует опции, входы и подменённый отчёт", async () => {
    const rom = new Uint8Array(1024);
    const analysis = fakeAnalysis();
    const deps = { analyzeRom: () => analysis };
    await expect(runCorpusMetrics({ entries: [] }, deps)).rejects.toThrow(CorpusMetricsError);
    await expect(
      runCorpusMetrics({ entries: [{ id: "bad id", kind: "local", rom }] }, deps),
    ).rejects.toThrow(/invalid corpus metrics entry id/);
    await expect(
      runCorpusMetrics(
        { entries: [{ id: "dup", kind: "local", rom }, { id: "dup", kind: "local", rom }] },
        deps,
      ),
    ).rejects.toThrow(/duplicate corpus metrics entry id/);
    await expect(
      runCorpusMetrics({ entries: [{ id: "x", kind: "weird" as never, rom }] }, deps),
    ).rejects.toThrow(/kind must be one of/);
    await expect(
      runCorpusMetrics({ entries: [{ id: "x", kind: "local", rom, title: "  " }] }, deps),
    ).rejects.toThrow(/title must be a non-empty string/);
    await expect(
      runCorpusMetrics({ entries: [{ id: "x", kind: "local", rom: undefined, romPath: "" }] }, deps),
    ).rejects.toThrow(/romPath must be a non-empty string/);
    for (const bad of [
      { frames: 0 },
      { frames: 601 },
      { frames: 1.5 },
      { region: "eu" as never },
      { fuzz: null as never },
      { fuzz: [] as never },
      { fuzz: { iterations: 0 } },
      { fuzz: { iterations: 33 } },
      { fuzz: { frames: 0 } },
      { fuzz: { frames: 121 } },
      { fuzz: { seed: -1 } },
      { fuzz: { seed: 0x1_0000_0000 } },
      { fuzz: { maxStepsPerRun: 0 } },
      { soundFrames: 0 },
      { soundFrames: 601 },
      { maxSongs: 0 },
      { maxSongs: 257 },
      { maxPatchTables: 0 },
      { maxPatchTables: 257 },
    ]) {
      await expect(runCorpusMetrics({ entries: [entry("x", rom)], ...bad }, deps)).rejects.toThrow(
        /must be|fuzz must be/,
      );
    }

    const report = await runCorpusMetrics({ entries: [entry("x", rom)], frames: 2 }, deps);
    const clone = (): CorpusMetricsReport => JSON.parse(JSON.stringify(report)) as CorpusMetricsReport;
    expect(validateCorpusMetricsReport({ ...report, schemaVersion: 2 }).success).toBe(false);
    expect(validateCorpusMetricsReport({ ...report, format: "other" }).success).toBe(false);
    expect(validateCorpusMetricsReport({ ...report, extra: true }).success).toBe(false);

    const badTotal = clone();
    badTotal.summary.total = 2;
    expect(validateCorpusMetricsReport(badTotal).success).toBe(false);

    const badRatio = clone();
    badRatio.summary.code.instructionCoverageRatio = 0.1;
    expect(validateCorpusMetricsReport(badRatio).success).toBe(false);

    const badGapOrder = clone();
    badGapOrder.gaps.reverse();
    const gapOrderResult = validateCorpusMetricsReport(badGapOrder);
    expect(gapOrderResult.success).toBe(false);
    if (!gapOrderResult.success) expect(gapOrderResult.errors.join("\n")).toContain("sorted");

    const badGapEntries = clone();
    badGapEntries.gaps[0]!.entries = ["other"];
    expect(validateCorpusMetricsReport(badGapEntries).success).toBe(false);

    const badStatus = clone();
    badStatus.entries[0]!.status = "read-error";
    expect(validateCorpusMetricsReport(badStatus).success).toBe(false);

    const badMetrics = clone();
    badMetrics.entries[0]!.metrics!.data.dataShareRatio = 0.999;
    expect(validateCorpusMetricsReport(badMetrics).success).toBe(false);

    const nullMetrics = clone();
    nullMetrics.entries[0]!.metrics = null;
    const nullMetricsResult = validateCorpusMetricsReport(nullMetrics);
    expect(nullMetricsResult.success).toBe(false);
    if (!nullMetricsResult.success) {
      expect(nullMetricsResult.errors.join("\n")).toContain("analyzed entry requires metrics");
    }
    expect(() => parseCorpusMetricsReport(nullMetrics)).toThrow(CorpusMetricsValidationError);

    const badFailure = clone();
    badFailure.entries[0]!.failure = { category: "read-error", detail: "x" };
    expect(validateCorpusMetricsReport(badFailure).success).toBe(false);

    const duplicate = clone();
    duplicate.entries.push(JSON.parse(JSON.stringify(duplicate.entries[0])) as (typeof duplicate.entries)[number]);
    duplicate.summary.total = 2;
    expect(validateCorpusMetricsReport(duplicate).success).toBe(false);

    expect(() => parseCorpusMetricsReportJson("{bad")).toThrow(CorpusMetricsValidationError);
    expect(() => parseCorpusMetricsReport({ ...report, format: "nope" })).toThrow(CorpusMetricsValidationError);
  });

  it("реальный синтетический ROM: code-map/data-map/sound-map/vdp-assets без конфига", async () => {
    const rom = buildSyntheticMetricsRom();
    const report = await runCorpusMetrics({
      entries: [{ id: "synthetic-metrics", title: "Synthetic metrics", kind: "synthetic", rom }],
      frames: 2,
      fuzz: false,
      soundTrace: false,
      maxSongs: 8,
    });
    expect(report.entries).toHaveLength(1);
    const item = report.entries[0]!;
    expect(item.status, JSON.stringify(item.failure)).toBe("analyzed");
    const m = item.metrics!;
    expect(m.code.functionCount).toBeGreaterThan(0);
    expect(m.code.instructionCount).toBeGreaterThan(0);
    expect(m.code.codeBytes).toBeGreaterThan(0);
    expect(m.code.functionCoverageRatio).toBe(0);
    expect(m.data.tableCount).toBeGreaterThan(0);
    expect(m.data.parsedDataBytes).toBeGreaterThanOrEqual(m.data.tableBytes);
    expect(m.data.accountedByteRatio).toBeGreaterThan(0);
    expect(m.data.accountedByteRatio).toBeLessThanOrEqual(1);
    expect(m.sound.driver).toBe("GEMS");
    expect(m.sound.driverKnown).toBe(true);
    expect(m.sound.songCount).toBeGreaterThan(0);
    expect(m.sound.patchTableCount).toBeGreaterThan(0);
    expect(m.autoconfig.notDerivedSections).toBeGreaterThan(0);
    expect(m.autoconfig.sections.some((section) => section.name === "gameplay" && section.status === "not-derived")).toBe(true);
    expect(item.gaps.some((gap) => gap.code === "autoconfig.section-not-derived.gameplay")).toBe(true);
    expect(item.gaps.some((gap) => gap.code === "sound.driver-unknown")).toBe(false);
    expect(validateCorpusMetricsReport(report)).toEqual({ success: true, report });
  }, 120_000);

  it("включает fuzz-покрытие кода, когда fuzz не отключён", async () => {
    const rom = buildSyntheticMetricsRom();
    const report = await runCorpusMetrics({
      entries: [{ id: "synthetic-fuzz", kind: "synthetic", rom }],
      frames: 1,
      fuzz: { iterations: 1, frames: 1, seed: 0x1234, maxStepsPerRun: 50_000 },
      soundTrace: false,
      maxSongs: 4,
    });
    expect(report.config.fuzz.enabled).toBe(true);
    const m = report.entries[0]!.metrics!;
    expect(m.code.fuzzEnabled).toBe(true);
    expect(m.code.fuzzExecutedRomInstructions).toBeGreaterThan(0);
    expect(m.code.instructionCoverageRatio).toBeGreaterThan(0);
    expect(m.code.instructionCoverageRatio).toBeLessThanOrEqual(1);
    expect(m.code.functionCoverageRatio).toBeGreaterThan(0);
    expect(report.entries[0]!.gaps.some((gap) => gap.code === "code.no-fuzz-execution")).toBe(false);
    expect(validateCorpusMetricsReport(report).success).toBe(true);
  }, 120_000);
});

describe("corpus metrics CLI", () => {
  it("пишет отчёт по синтетике, manifest, локальным ROM и отклоняет плохие опции", () => {
    const ws = makeTmpWorkspace();
    try {
      fs.writeFileSync(path.join(ws.root, "roms", "custom.gen"), buildSyntheticMetricsRom());
      const manifest = {
        schemaVersion: 1,
        entries: [
          { id: "manifest-synthetic", title: "Manifest Synthetic", kind: "synthetic", synthetic: "menu-only" },
          { id: "manifest-rom", kind: "homebrew", romPath: "roms/custom.gen" },
          { id: "manifest-missing", kind: "local", romPath: "roms/missing.gen" },
        ],
      };
      fs.writeFileSync(path.join(ws.root, "manifest.json"), JSON.stringify(manifest));
      const env = { ...process.env, WORKSPACE_PATH: ws.root };
      const run = (args: string[]) =>
        spawnSync(process.execPath, [distEntry, "corpus-metrics", ...args], {
          cwd: repoRoot,
          env,
          encoding: "utf-8",
        });

      const synth = run(["--frames", "1", "--no-fuzz", "--output", "extracted/corpus/metrics.json"]);
      expect(synth.status, synth.stderr).toBe(0);
      expect(synth.stdout).toContain("Corpus metrics: 4 ROM(s)");
      expect(synth.stdout).toContain("Code: functions");
      expect(synth.stdout).toContain("Data: tables");
      expect(synth.stdout).toContain("Gaps:");
      expect(synth.stdout).toContain("Corpus metrics saved:");
      const output = path.join(ws.root, "extracted", "corpus", "metrics.json");
      expect(fs.existsSync(output)).toBe(true);
      const parsed = parseCorpusMetricsReportJson(fs.readFileSync(output, "utf-8"));
      expect(parsed.entries.map((item) => item.id)).toEqual([
        "synthetic-boot-only",
        "synthetic-menu-only",
        "synthetic-menu-gameplay",
        "synthetic-fatal-stop",
      ]);
      expect(parsed.summary.analyzed).toBe(4);
      expect(parsed.config.frames).toBe(1);
      expect(parsed.config.fuzz.enabled).toBe(false);

      const fromManifest = run([
        "--no-synthetic",
        "--manifest",
        "manifest.json",
        "--frames",
        "1",
        "--no-fuzz",
        "--output",
        "extracted/corpus/manifest.json",
      ]);
      expect(fromManifest.status, fromManifest.stderr).toBe(0);
      const manifestReport = parseCorpusMetricsReportJson(
        fs.readFileSync(path.join(ws.root, "extracted", "corpus", "manifest.json"), "utf-8"),
      );
      expect(manifestReport.entries.map((item) => item.id)).toEqual([
        "manifest-synthetic",
        "manifest-rom",
        "manifest-missing",
      ]);
      expect(manifestReport.entries[1]?.status).toBe("analyzed");
      expect(manifestReport.entries[1]?.metrics?.sound.driver).toBe("GEMS");
      expect(manifestReport.entries[2]?.status).toBe("read-error");
      expect(manifestReport.summary.failed).toBe(1);

      const local = run([
        "--no-synthetic",
        "--include-local",
        "--frames",
        "1",
        "--no-fuzz",
        "--output",
        "extracted/corpus/local.json",
      ]);
      expect(local.status, local.stderr).toBe(0);
      const localReport = parseCorpusMetricsReportJson(
        fs.readFileSync(path.join(ws.root, "extracted", "corpus", "local.json"), "utf-8"),
      );
      expect(localReport.entries.some((item) => item.kind === "local" && item.id.startsWith("local-roms-custom"))).toBe(
        true,
      );

      // Конфликты опций и path-guard.
      expect(run(["--no-synthetic"]).stderr).toMatch(/no corpus metrics entries selected/);
      expect(run(["--no-fuzz", "--iterations", "1"]).stderr).toMatch(/--no-fuzz cannot be combined/);
      expect(run(["--sound-frames", "2"]).stderr).toMatch(/require --sound-trace/);
      expect(run(["--max-songs", "2"]).stderr).toMatch(/require --sound-trace/);
      expect(run(["--max-patch-tables", "2"]).stderr).toMatch(/require --sound-trace/);
      expect(run(["--frames", "0"]).stderr).toMatch(/frames/);
      expect(run(["--frames", "abc"]).stderr).toMatch(/non-negative integer/);
      expect(run(["--region", "eu"]).stderr).toMatch(/--region/);
      expect(run(["--unknown"]).stderr).toMatch(/unknown option --unknown/);
      expect(run(["--output", "roms/escape.json"]).stderr).toMatch(/extracted/);
      expect(run(["--output", "extracted/out.txt"]).stderr).toMatch(/\.json/);
      expect(run(["--manifest", "../outside.json", "--no-synthetic"]).stderr).toMatch(/workspace/);
      expect(run(["--rom", "../outside.gen", "--no-synthetic"]).stderr).toMatch(/workspace/);
    } finally {
      ws.cleanup();
    }
  }, 120_000);
});

const duneAvailable = fs.existsSync(DUNE_PATH);

describe.skipIf(!duneAvailable)("corpus metrics (10.6): Dune", () => {
  it("строит валидный отчёт по локальному Dune без конфига", async () => {
    const rom = fs.readFileSync(DUNE_PATH);
    const report = await runCorpusMetrics({
      entries: [{ id: "dune", kind: "local", rom }],
      frames: 2,
      fuzz: false,
      soundTrace: false,
      maxSongs: 256,
    });
    expect(validateCorpusMetricsReport(report)).toEqual({ success: true, report });
    const item = report.entries[0]!;
    expect(item.status).toBe("analyzed");
    const m = item.metrics!;
    expect(m.code.functionCount).toBeGreaterThan(0);
    expect(m.data.parsedDataBytes).toBeGreaterThan(0);
    expect(m.sound.driver).toBe("GEMS");
    expect(m.sound.songCount).toBeGreaterThan(0);
    expect(m.sound.patchTableCount).toBeGreaterThan(0);
    expect(item.gaps.some((gap) => gap.code === "autoconfig.section-not-derived.gameplay")).toBe(true);
    expect(report.summary.autoconfig.notDerivedSections).toBeGreaterThan(0);
  }, 180_000);
});
