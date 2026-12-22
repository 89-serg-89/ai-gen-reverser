import { describe, it, expect } from "vitest";
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { spawnSync } from "child_process";
import { PNG } from "pngjs";
import {
  ORACLE_SPEC,
  OraclePinError,
  collectOracleCorePinMismatches,
  collectOraclePackagePinMismatches,
  collectOraclePinMismatches,
  validateOraclePin,
} from "@ai-gen-reverser/extractor/oracle/oracle-spec.js";
import {
  ORACLE_RETROPAD_BUTTONS,
  buildOracleInputMaskTable,
  buttonsToMask,
  parseOracleInputScript,
} from "@ai-gen-reverser/extractor/oracle/oracle-input.js";
import {
  convertOracleFrameToRgba,
  getOracleInstallationStatus,
  isOracleAvailable,
  runOracle,
} from "@ai-gen-reverser/extractor/oracle/headless-oracle.js";
import { DUNE_PATH, buildFixtureRom, makeTmpWorkspace } from "./helpers/fixture-rom.js";

const repoRoot = process.cwd();
const distEntry = path.join(repoRoot, "dist", "index.js");

function sha256(bytes: Uint8Array): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function checksum(rom: Buffer): number {
  let sum = 0;
  let i = 0x200;
  for (; i + 1 < rom.length; i += 2) sum += rom.readUInt16BE(i);
  if (i < rom.length) sum += rom[i] << 8;
  return sum & 0xffff;
}

/** Синтетический ROM: вечный цикл читает порт контроллера 1 (0xA10003) и пишет байт в work RAM (0xFF0000). */
function buildInputEchoRom(): Buffer {
  const rom = Buffer.alloc(0x10000);
  rom.writeUInt32BE(0x00fffffc, 0);
  rom.writeUInt32BE(0x200, 4);
  rom.write("SEGA GENESIS    ", 0x100, 16, "ascii");
  rom.write("(C)TEST 2026.DEC", 0x110, 16, "ascii");
  rom.write("TEST ROM (DOMESTIC)".padEnd(48), 0x120, 48, "ascii");
  rom.write("TEST ROM (OVERSEAS)".padEnd(48), 0x150, 48, "ascii");
  rom.write("GM 00000000-00", 0x180, 14, "ascii");
  rom.writeUInt32BE(0x00000000, 0x1a0);
  rom.writeUInt32BE(0x0000ffff, 0x1a4);
  rom.writeUInt32BE(0x00ff0000, 0x1a8);
  rom.writeUInt32BE(0x00ffffff, 0x1ac);
  rom.write("JUE", 0x1f0, 3, "ascii");
  // move.b $00A10003.l, d0 ; move.b d0, $00FF0000.l ; bra.s -14
  Buffer.from("103900A1000313C000FF000060F2", "hex").copy(rom, 0x200);
  rom.writeUInt16BE(checksum(rom), 0x18e);
  return rom;
}

const oracleAvailable = isOracleAvailable();

describe("Этап 9.1: спецификация оракула и пиннинг", () => {
  it("фиксирует версию, артефакты и некоммерческую dev-only лицензию", () => {
    expect(ORACLE_SPEC.id).toBe("genesis-plus-gx");
    expect(ORACLE_SPEC.role).toBe("dev-oracle");
    expect(ORACLE_SPEC.includedInProduct).toBe(false);
    expect(ORACLE_SPEC.engine).toBe("Genesis Plus GX");
    expect(ORACLE_SPEC.upstream.repository).toContain("libretro/Genesis-Plus-GX");
    expect(ORACLE_SPEC.upstream.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(ORACLE_SPEC.package.name).toBe("romdev-core-gpgx");
    expect(ORACLE_SPEC.package.version).toBe("0.15.3");
    expect(ORACLE_SPEC.package.integrity).toMatch(/^sha512-/);
    expect(ORACLE_SPEC.package.wasmSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(ORACLE_SPEC.package.glueSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(ORACLE_SPEC.core).toEqual({
      libraryName: "Genesis Plus GX",
      libraryVersion: "v1.7.4 162c343",
      apiVersion: 1,
    });
    expect(ORACLE_SPEC.license).toMatchObject({
      id: "LicenseRef-Genesis-Plus-GX-NonCommercial",
      nonCommercial: true,
      devOnly: true,
      bundledInProduct: false,
    });
    expect(ORACLE_SPEC.license.note).toMatch(/never bundled/i);
  });

  it("validateOraclePin принимает точное совпадение и отклоняет любое расхождение", () => {
    const matching = {
      packageVersion: ORACLE_SPEC.package.version,
      wasmSha256: ORACLE_SPEC.package.wasmSha256,
      glueSha256: ORACLE_SPEC.package.glueSha256,
      libraryName: ORACLE_SPEC.core.libraryName,
      libraryVersion: ORACLE_SPEC.core.libraryVersion,
      apiVersion: ORACLE_SPEC.core.apiVersion,
    };
    expect(collectOraclePinMismatches(matching)).toEqual([]);
    expect(() => validateOraclePin(matching)).not.toThrow();
    expect(
      collectOraclePinMismatches({
        ...matching,
        wasmSha256: matching.wasmSha256.toUpperCase(),
        glueSha256: matching.glueSha256.toUpperCase(),
      }),
    ).toEqual([]);

    expect(() => validateOraclePin({ ...matching, packageVersion: "0.15.4" })).toThrow(OraclePinError);
    try {
      validateOraclePin({
        ...matching,
        packageVersion: "0.15.4",
        wasmSha256: "0".repeat(64),
        glueSha256: "1".repeat(64),
        libraryName: "Other Emulator",
        libraryVersion: "v0.0.0",
        apiVersion: 2,
      });
      throw new Error("expected OraclePinError");
    } catch (error) {
      expect(error).toBeInstanceOf(OraclePinError);
      const mismatches = (error as OraclePinError).mismatches;
      expect(mismatches).toHaveLength(6);
      expect(mismatches.join(" | ")).toContain("package version 0.15.4 != pinned 0.15.3");
      expect(mismatches.join(" | ")).toContain("wasm sha256");
      expect(mismatches.join(" | ")).toContain("glue sha256");
      expect(mismatches.join(" | ")).toContain('core library "Other Emulator"');
      expect(mismatches.join(" | ")).toContain('core version "v0.0.0"');
      expect(mismatches.join(" | ")).toContain("libretro api 2 != pinned 1");
    }

    expect(collectOraclePackagePinMismatches("0.15.3", ORACLE_SPEC.package.wasmSha256, "f".repeat(64))).toHaveLength(1);
    expect(
      collectOracleCorePinMismatches(ORACLE_SPEC.core.libraryName, ORACLE_SPEC.core.libraryVersion, 1),
    ).toEqual([]);
  });
});

describe("Этап 9.1: ввод и конвертация кадров оракула", () => {
  it("маппит кнопки RetroPad в маску и валидирует скрипт ввода", () => {
    expect(ORACLE_RETROPAD_BUTTONS).toEqual([
      "b",
      "y",
      "select",
      "start",
      "up",
      "down",
      "left",
      "right",
      "a",
      "x",
      "l",
      "r",
    ]);
    expect(buttonsToMask([])).toBe(0);
    expect(buttonsToMask(["b", "start", "r"])).toBe((1 << 0) | (1 << 3) | (1 << 11));

    const script = parseOracleInputScript(
      {
        schemaVersion: 1,
        events: [
          { frame: 0, buttons: ["b"] },
          { frame: 2, buttons: ["a"] },
          { frame: 3, buttons: [] },
        ],
      },
      4,
    );
    expect(Array.from(buildOracleInputMaskTable(script, 4))).toEqual([1, 1, 1 << 8, 0]);

    expect(() =>
      parseOracleInputScript({ schemaVersion: 1, events: [{ frame: 1, buttons: ["b"] }, { frame: 1, buttons: [] }] }),
    ).toThrow(/strictly increasing unique frames/);
    expect(() =>
      parseOracleInputScript({ schemaVersion: 1, events: [{ frame: 2, buttons: ["b"] }, { frame: 1, buttons: [] }] }),
    ).toThrow(/strictly increasing unique frames/);
    expect(() =>
      parseOracleInputScript({ schemaVersion: 1, events: [{ frame: 4, buttons: ["b"] }] }, 4),
    ).toThrow(/outside 0\.\.3/);
    expect(() =>
      parseOracleInputScript({ schemaVersion: 1, events: [{ frame: 0, buttons: ["b", "b"] }] }),
    ).toThrow(/duplicate buttons/);
    expect(() =>
      parseOracleInputScript({ schemaVersion: 1, events: [{ frame: 0, buttons: ["turbo"] }] }),
    ).toThrow();
    expect(() => parseOracleInputScript({ schemaVersion: 2, events: [] })).toThrow();
    expect(() =>
      parseOracleInputScript({ schemaVersion: 1, events: [], extra: true }),
    ).toThrow();
  });

  it("конвертирует libretro-форматы пикселей в RGBA с учётом pitch", () => {
    const rgb565Red = Uint8Array.from([0x00, 0xf8]);
    expect(Array.from(convertOracleFrameToRgba(rgb565Red, 0, 1, 1, 2, 2))).toEqual([255, 0, 0, 255]);
    expect(Array.from(convertOracleFrameToRgba(Uint8Array.from([0xe0, 0x07]), 0, 1, 1, 2, 2))).toEqual([
      0, 255, 0, 255,
    ]);
    expect(Array.from(convertOracleFrameToRgba(Uint8Array.from([0x1f, 0x00]), 0, 1, 1, 2, 2))).toEqual([
      0, 0, 255, 255,
    ]);
    expect(Array.from(convertOracleFrameToRgba(Uint8Array.from([0xff, 0x7f]), 0, 1, 1, 2, 0))).toEqual([
      255, 255, 255, 255,
    ]);
    expect(Array.from(convertOracleFrameToRgba(Uint8Array.from([0x33, 0x22, 0x11, 0x00]), 0, 1, 1, 4, 1))).toEqual([
      0x11, 0x22, 0x33, 255,
    ]);

    // 1 пиксель в строке, pitch с паддингом: берём только первые 2 байта каждой строки.
    const padded = Uint8Array.from([0x00, 0xf8, 0, 0, 0x1f, 0x00, 0, 0]);
    const rgba = convertOracleFrameToRgba(padded, 0, 1, 2, 4, 2);
    expect(Array.from(rgba)).toEqual([255, 0, 0, 255, 0, 0, 255, 255]);
    expect(() => convertOracleFrameToRgba(rgb565Red, 0, 1, 1, 1, 2)).toThrow(/pitch/);
    expect(() => convertOracleFrameToRgba(rgb565Red, 0, 1, 1, 4, 1)).toThrow(/shorter/);
  });
});

describe("Этап 9.1: недоступный оракул", () => {
  it("ORACLE_PACKAGE_PATH на отсутствующий пакет даёт OracleUnavailableError/status unavailable", async () => {
    const previous = process.env.ORACLE_PACKAGE_PATH;
    process.env.ORACLE_PACKAGE_PATH = path.join(repoRoot, "__missing_oracle_package__");
    try {
      expect(isOracleAvailable()).toBe(false);
      const status = await getOracleInstallationStatus();
      expect(status.available).toBe(false);
      expect(status.pinValid).toBe(false);
      expect(status.mismatches).toEqual([]);
      expect(status.error).toMatch(/not installed/);
      await expect(runOracle({ rom: buildFixtureRom(), frames: 1 })).rejects.toThrow(/not installed/);
      expect(fs.existsSync(path.join(repoRoot, "__missing_oracle_package__"))).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.ORACLE_PACKAGE_PATH;
      else process.env.ORACLE_PACKAGE_PATH = previous;
    }
  });
});

describe.skipIf(!oracleAvailable)("Этап 9.1: headless-оракул (Genesis Plus GX WASM)", () => {
  it("находит установленный пакет и подтверждает пин версии/хешей", async () => {
    const status = await getOracleInstallationStatus();
    expect(status.available).toBe(true);
    expect(status.pinValid).toBe(true);
    expect(status.mismatches).toEqual([]);
    expect(status.packageVersion).toBe(ORACLE_SPEC.package.version);
    expect(status.wasmSha256).toBe(ORACLE_SPEC.package.wasmSha256);
    expect(status.glueSha256).toBe(ORACLE_SPEC.package.glueSha256);
  });

  it("детерминированно снимает кадры/звук/RAM/VRAM/state и отдаёт PNG и WAV", async () => {
    const rom = buildFixtureRom();
    const options = {
      rom,
      frames: 3,
      capturePngFrames: [2],
      snapshotFrames: [0, 2],
      includeMemoryData: true,
      includeAudioWav: true,
    };
    const first = await runOracle(options);
    const second = await runOracle(options);

    expect(first.schemaVersion).toBe(1);
    expect(first.oracle).toMatchObject({
      id: "genesis-plus-gx",
      engine: "Genesis Plus GX",
      role: "dev-oracle",
      includedInProduct: false,
      license: {
        id: "LicenseRef-Genesis-Plus-GX-NonCommercial",
        nonCommercial: true,
        devOnly: true,
        bundledInProduct: false,
      },
    });
    expect(first.oracle.observed).toMatchObject({
      packageVersion: ORACLE_SPEC.package.version,
      wasmSha256: ORACLE_SPEC.package.wasmSha256,
      glueSha256: ORACLE_SPEC.package.glueSha256,
      apiVersion: 1,
      libraryName: "Genesis Plus GX",
      libraryVersion: "v1.7.4 162c343",
    });
    expect(first.oracle.observed.libraryVersion).toBe(ORACLE_SPEC.core.libraryVersion);

    expect(first.rom).toEqual({ size: rom.length, sha256: sha256(rom) });
    expect(first.frames.requested).toBe(3);
    expect(first.frames.digests).toHaveLength(3);
    expect(first.frames.digests.map((d) => d.frame)).toEqual([0, 1, 2]);
    for (const digest of first.frames.digests) {
      expect(digest.width).toBeGreaterThan(0);
      expect(digest.height).toBeGreaterThan(0);
      expect(digest.sha256).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(first.av.timing.fps).toBeCloseTo(59.9227, 3);
    expect(first.av.timing.sampleRate).toBe(44100);
    expect(first.av.geometry.baseWidth).toBe(256);
    expect(first.av.geometry.baseHeight).toBe(192);
    expect(first.av.geometry.maxWidth).toBeGreaterThanOrEqual(320);
    expect(first.av.geometry.maxHeight).toBeGreaterThanOrEqual(224);

    expect(first.captures).toHaveLength(1);
    const capture = first.captures[0];
    expect(capture.frame).toBe(2);
    expect(capture.width).toBe(first.frames.digests[2].width);
    expect(capture.height).toBe(first.frames.digests[2].height);
    expect(capture.sha256).toBe(first.frames.digests[2].sha256);
    const png = PNG.sync.read(Buffer.from(capture.pngBase64, "base64"));
    expect(png.width).toBe(capture.width);
    expect(png.height).toBe(capture.height);
    expect(sha256(png.data)).toBe(capture.sha256);

    expect(first.snapshots).toHaveLength(2);
    for (const snapshot of first.snapshots) {
      expect(snapshot.ram.size).toBe(65536);
      expect(snapshot.ram.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(snapshot.vram.size).toBe(65536);
      expect(snapshot.vram.sha256).toMatch(/^[0-9a-f]{64}$/);
      const ramBytes = Buffer.from(snapshot.ram.base64 ?? "", "base64");
      expect(ramBytes.length).toBe(65536);
      expect(sha256(ramBytes)).toBe(snapshot.ram.sha256);
      const vramBytes = Buffer.from(snapshot.vram.base64 ?? "", "base64");
      expect(vramBytes.length).toBe(65536);
      expect(sha256(vramBytes)).toBe(snapshot.vram.sha256);
      expect(snapshot.state.size).toBeGreaterThan(0);
      expect(snapshot.state.sha256).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(first.snapshots.map((s) => s.frame)).toEqual([0, 2]);

    expect(first.audio.sampleRate).toBe(44100);
    expect(first.audio.channels).toBe(2);
    expect(first.audio.frames).toBeGreaterThan(1500);
    expect(first.audio.bytes).toBe(first.audio.frames * 4);
    expect(first.audio.sha256).toMatch(/^[0-9a-f]{64}$/);
    const wav = Buffer.from(first.audio.wavBase64 ?? "", "base64");
    expect(wav.subarray(0, 4).toString("ascii")).toBe("RIFF");
    expect(wav.subarray(8, 12).toString("ascii")).toBe("WAVE");
    expect(wav.readUInt16LE(22)).toBe(2);
    expect(wav.readUInt32LE(24)).toBe(44100);
    expect(wav.readUInt16LE(34)).toBe(16);
    expect(wav.subarray(36, 40).toString("ascii")).toBe("data");
    const dataBytes = wav.readUInt32LE(40);
    expect(dataBytes).toBe(first.audio.bytes);
    expect(wav.length).toBe(44 + dataBytes);
    expect(sha256(wav.subarray(44, 44 + dataBytes))).toBe(first.audio.sha256);

    // Полный результат без времени/случайности: два прогона идентичны.
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
  });

  it("без includeMemoryData не возвращает base64 памяти", async () => {
    const result = await runOracle({ rom: buildFixtureRom(), frames: 1, snapshotFrames: [0] });
    expect(result.snapshots).toHaveLength(1);
    expect(result.snapshots[0].ram.base64).toBeUndefined();
    expect(result.snapshots[0].vram.base64).toBeUndefined();
    expect(result.audio.wavBase64).toBeUndefined();
    expect(result.frames.digests).toHaveLength(1);
  });

  it("инъекция ввода через input-state меняет состояние RAM", async () => {
    const rom = buildInputEchoRom();
    const base = await runOracle({ rom, frames: 3, snapshotFrames: [1] });
    const pressed = await runOracle({
      rom,
      frames: 3,
      snapshotFrames: [1],
      input: {
        schemaVersion: 1,
        events: [
          { frame: 0, buttons: ["a"] },
          { frame: 2, buttons: [] },
        ],
      },
    });
    expect(base.snapshots[0].ram.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(pressed.snapshots[0].ram.sha256).not.toBe(base.snapshots[0].ram.sha256);
    expect(pressed.input.events).toEqual([
      { frame: 0, buttons: ["a"] },
      { frame: 2, buttons: [] },
    ]);
    expect(pressed.frames.digests.map((d) => d.sha256)).toEqual(base.frames.digests.map((d) => d.sha256));
  });

  it("отклоняет некорректные параметры запуска", async () => {
    await expect(runOracle({ rom: new Uint8Array(), frames: 1 })).rejects.toThrow(/non-empty Uint8Array/);
    await expect(runOracle({ rom: buildFixtureRom(), frames: 0 })).rejects.toThrow(/1\.\.100000/);
    await expect(runOracle({ rom: buildFixtureRom(), frames: 1.5 })).rejects.toThrow(/1\.\.100000/);
    await expect(runOracle({ rom: buildFixtureRom(), frames: 2, snapshotFrames: [2] })).rejects.toThrow(
      /outside 0\.\.1/,
    );
    await expect(runOracle({ rom: buildFixtureRom(), frames: 2, capturePngFrames: [-1] })).rejects.toThrow(
      /outside 0\.\.1/,
    );
    await expect(
      runOracle({
        rom: buildFixtureRom(),
        frames: 2,
        input: { schemaVersion: 1, events: [{ frame: 2, buttons: ["start"] }] },
      }),
    ).rejects.toThrow(/outside 0\.\.1/);
  });
});

describe.skipIf(!oracleAvailable)("Этап 9.1: CLI oracle", () => {
  it("oracle --status печатает пин, лицензию и статус установленного пакета", () => {
    const run = spawnSync(process.execPath, [distEntry, "oracle", "--status"], {
      cwd: repoRoot,
      encoding: "utf-8",
    });
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("Oracle: Genesis Plus GX (genesis-plus-gx)");
    expect(run.stdout).toContain("included in product: no");
    expect(run.stdout).toContain("Genesis Plus GX license (non-commercial)");
    expect(run.stdout).toContain("non-commercial: yes");
    expect(run.stdout).toContain("bundled in product: no");
    expect(run.stdout).toContain(`Package pin: romdev-core-gpgx@${ORACLE_SPEC.package.version}`);
    expect(run.stdout).toContain("Pin: ok");
  });

  it("oracle запускает ROM по пути из workspace и сохраняет JSON-трассу в extracted", () => {
    const ws = makeTmpWorkspace();
    try {
      const run = spawnSync(
        process.execPath,
        [
          distEntry,
          "oracle",
          ws.romPath,
          "2",
          "--capture",
          "1",
          "--snapshot",
          "1",
          "--memory",
          "--wav",
          "--output",
          "extracted/test/oracle-trace.json",
        ],
        {
          cwd: repoRoot,
          env: { ...process.env, WORKSPACE_PATH: ws.root },
          encoding: "utf-8",
        },
      );
      expect(run.status, run.stderr).toBe(0);
      expect(run.stdout).toContain("Oracle run: Genesis Plus GX v1.7.4 162c343");
      expect(run.stdout).toContain("Oracle role: dev-oracle");
      expect(run.stdout).toContain("Frames: 2 @ 59.9227 fps");
      expect(run.stdout).toContain("Capture frame 1:");
      expect(run.stdout).toContain("Snapshot frame 1:");
      expect(run.stdout).toContain("Audio: 44100 Hz");
      expect(run.stdout).toContain("Oracle trace saved: workspace/extracted/test/oracle-trace.json");

      const outputPath = path.join(ws.root, "extracted", "test", "oracle-trace.json");
      expect(fs.existsSync(outputPath)).toBe(true);
      const saved = JSON.parse(fs.readFileSync(outputPath, "utf-8")) as {
        schemaVersion: number;
        frames: { requested: number; digests: unknown[] };
        captures: unknown[];
        snapshots: Array<{ frame: number; ram: { size: number; base64?: string } }>;
        audio: { frames: number; wavBase64?: string };
      };
      expect(saved.schemaVersion).toBe(1);
      expect(saved.frames.requested).toBe(2);
      expect(saved.frames.digests).toHaveLength(2);
      expect(saved.captures).toHaveLength(1);
      expect(saved.snapshots).toHaveLength(1);
      expect(saved.snapshots[0].frame).toBe(1);
      expect(saved.snapshots[0].ram.size).toBe(65536);
      expect(saved.snapshots[0].ram.base64).toBeDefined();
      expect(saved.audio.frames).toBeGreaterThan(0);
      expect(saved.audio.wavBase64).toBeDefined();
    } finally {
      ws.cleanup();
    }
  });

  it("oracle --input читает скрипт ввода только из workspace", () => {
    const ws = makeTmpWorkspace();
    try {
      const inputPath = path.join(ws.root, "oracle-input.json");
      fs.writeFileSync(
        inputPath,
        JSON.stringify({
          schemaVersion: 1,
          events: [
            { frame: 0, buttons: ["a"] },
            { frame: 1, buttons: [] },
          ],
        }),
      );
      const run = spawnSync(
        process.execPath,
        [distEntry, "oracle", ws.romPath, "2", "--input", inputPath, "--snapshot", "1", "--memory"],
        {
          cwd: repoRoot,
          env: { ...process.env, WORKSPACE_PATH: ws.root },
          encoding: "utf-8",
        },
      );
      expect(run.status, run.stderr).toBe(0);
      expect(run.stdout).toContain("Input events: 2");
      expect(run.stdout).toContain("Snapshot frame 1:");

      const outside = spawnSync(
        process.execPath,
        [distEntry, "oracle", ws.romPath, "1", "--input", path.join(repoRoot, "tsconfig.json")],
        {
          cwd: repoRoot,
          env: { ...process.env, WORKSPACE_PATH: ws.root },
          encoding: "utf-8",
        },
      );
      expect(outside.status).toBe(1);
      expect(outside.stderr).toMatch(/inside workspace/);
    } finally {
      ws.cleanup();
    }
  });

  it("oracle отклоняет неизвестные опции, --status с ROM и запись вне extracted", () => {
    const badOption = spawnSync(process.execPath, [distEntry, "oracle", "--nope"], {
      cwd: repoRoot,
      encoding: "utf-8",
    });
    expect(badOption.status).toBe(1);
    expect(badOption.stderr).toMatch(/unknown option --nope/);

    const statusWithRom = spawnSync(process.execPath, [distEntry, "oracle", "--status", "foo.gen"], {
      cwd: repoRoot,
      encoding: "utf-8",
    });
    expect(statusWithRom.status).toBe(1);
    expect(statusWithRom.stderr).toMatch(/--status cannot be combined/);

    const ws = makeTmpWorkspace();
    try {
      const escapeOutput = spawnSync(
        process.execPath,
        [distEntry, "oracle", ws.romPath, "1", "--output", "outside/file.json"],
        {
          cwd: repoRoot,
          env: { ...process.env, WORKSPACE_PATH: ws.root },
          encoding: "utf-8",
        },
      );
      expect(escapeOutput.status).toBe(1);
      expect(escapeOutput.stderr).toMatch(/outputPath must be inside workspace\/extracted/);
    } finally {
      ws.cleanup();
    }
  });
});

describe.skipIf(!oracleAvailable || !fs.existsSync(DUNE_PATH))("Этап 9.1: локальный прогон оракула на Dune ROM", () => {
  it("снимает 64 кадра Dune, включая 320x224 и звук", async () => {
    const result = await runOracle({
      rom: fs.readFileSync(DUNE_PATH),
      frames: 64,
      capturePngFrames: [63],
      snapshotFrames: [63],
    });
    expect(result.frames.digests).toHaveLength(64);
    expect(result.frames.digests.some((d) => d.width === 320 && d.height === 224)).toBe(true);
    expect(result.audio.frames).toBeGreaterThan(40000);
    expect(result.snapshots[0].ram.size).toBe(65536);
    expect(result.snapshots[0].vram.size).toBe(65536);
    expect(result.oracle.license.devOnly).toBe(true);
    expect(result.oracle.includedInProduct).toBe(false);
    const png = PNG.sync.read(Buffer.from(result.captures[0].pngBase64, "base64"));
    expect(png.width).toBe(result.captures[0].width);
    expect(png.height).toBe(result.captures[0].height);
  });
});
