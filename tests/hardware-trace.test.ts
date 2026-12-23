import { describe, expect, it } from "vitest";
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { spawnSync } from "child_process";
import {
  HARDWARE_TRACE_FORMAT,
  HARDWARE_TRACE_SCHEMA_VERSION,
  HardwareTraceValidationError,
  buildHardwareTrace,
  diffByteArrays,
  parseHardwareTrace,
  parseHardwareTraceJson,
  stringifyHardwareTrace,
  unavailableCodeCoverage,
  validateHardwareTrace,
  type HardwareTrace,
} from "@ai-gen-reverser/extractor/core/hardware-trace.js";
import { runM68kEmulator } from "@ai-gen-reverser/extractor/core/m68k-emulator.js";
import { EmulatorStateTool } from "@ai-gen-reverser/extractor/tools/emulator-state-tool.js";
import { isOracleAvailable, runOracle } from "@ai-gen-reverser/extractor/oracle/headless-oracle.js";
import { makeTmpWorkspace, REPO_WORKSPACE, ROM_SIZE } from "./helpers/fixture-rom.js";

const oracleAvailable = isOracleAvailable();
const repoRoot = process.cwd();
const distEntry = path.join(repoRoot, "dist", "index.js");

function sha256(bytes: Uint8Array): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function moveWordImmToAbs(value: number, address: number): number[] {
  return [0x33fc, value & 0xffff, (address >>> 16) & 0xffff, address & 0xffff];
}

function moveByteImmToAbs(value: number, address: number): number[] {
  return [0x13fc, value & 0xff, (address >>> 16) & 0xffff, address & 0xffff];
}

function makeRomWithWords(words: number[]): Buffer {
  const rom = Buffer.alloc(ROM_SIZE);
  rom.writeUInt32BE(0x00fffffc, 0);
  rom.writeUInt32BE(0x200, 4);
  rom.write("SEGA GENESIS    ", 0x100, 16, "ascii");
  rom.write("(C)TEST 2026.DEC", 0x110, 16, "ascii");
  rom.write("TEST ROM (DOMESTIC)".padEnd(48), 0x120, 48, "ascii");
  rom.write("TEST ROM (OVERSEAS)".padEnd(48), 0x150, 48, "ascii");
  rom.write("GM 00000000-00", 0x180, 14, "ascii");
  rom.writeUInt32BE(0, 0x1a0);
  rom.writeUInt32BE(ROM_SIZE - 1, 0x1a4);
  rom.writeUInt32BE(0x00ff0000, 0x1a8);
  rom.writeUInt32BE(0x00ffffff, 0x1ac);
  rom.write("JUE", 0x1f0, 3, "ascii");
  for (let i = 0; i < words.length; i++) rom.writeUInt16BE(words[i] & 0xffff, 0x200 + i * 2);
  return rom;
}

/** Синтетический ROM: VDP-регистры/VRAM/CRAM, PSG, инкремент RAM в вечном цикле. */
function buildTraceRom(): Buffer {
  const words = [
    0x46fc,
    0x2700, // move.w #$2700,sr
    ...moveWordImmToAbs(0x8104, 0xc00004), // reg1 mode5
    ...moveWordImmToAbs(0x8c81, 0xc00004), // reg12 H40
    // CRAM write addr 0: low word 0xC000, high word 0x0000
    ...moveWordImmToAbs(0xc000, 0xc00004),
    ...moveWordImmToAbs(0x0000, 0xc00004),
    ...moveWordImmToAbs(0x000e, 0xc00000), // CRAM[0] = red
    // VRAM write addr 0x2000
    ...moveWordImmToAbs(0x6000, 0xc00004),
    ...moveWordImmToAbs(0x0000, 0xc00004),
    ...moveWordImmToAbs(0x1234, 0xc00000),
    // VRAM write addr 0x3000 (второй диапазон)
    ...moveWordImmToAbs(0x7000, 0xc00004),
    ...moveWordImmToAbs(0x0000, 0xc00004),
    ...moveWordImmToAbs(0x5678, 0xc00000),
    ...moveByteImmToAbs(0x8e, 0xc00011), // PSG ch0 period low
    ...moveByteImmToAbs(0x0f, 0xc00011),
    ...moveByteImmToAbs(0x90, 0xc00011), // PSG ch0 volume
    ...moveByteImmToAbs(0x00, 0xc00011),
    ...moveWordImmToAbs(0x8164, 0xc00004), // display on + VInt
    0x52b9,
    0x00ff,
    0x0000, // addq.b #1,(0xFF0000).L
    0x60fe, // bra.s *
  ];
  return makeRomWithWords(words);
}

/** Синтетический ROM, читающий порт контроллера и пишущий его в RAM (для оракула). */
function buildInputEchoRom(): Buffer {
  const rom = makeRomWithWords([]);
  Buffer.from("103900A1000313C000FF000060F2", "hex").copy(rom, 0x200);
  return rom;
}

function minimalTrace(): HardwareTrace {
  return buildHardwareTrace({
    source: { engine: "ai-gen-reverser", role: "emulator", version: "0.1.0" },
    rom: { size: 4, sha256: sha256(Uint8Array.from([1, 2, 3, 4])) },
    config: { frames: 1, steps: 1, cycles: 10, audioSampleRate: 44100 },
    input: {
      encoding: "genesis-controller-bytes",
      controllers: 3,
      changes: [{ frame: 0, values: [0, 0, 0] }],
    },
    vdpDeltas: [
      {
        frame: 0,
        step: 0,
        registers: [{ index: 1, value: 0x04 }],
        vram: {
          size: 8,
          sha256: sha256(Uint8Array.from([0, 1, 2, 3, 4, 5, 6, 7])),
          changedBytes: 2,
          ranges: [{ offset: 2, length: 2 }],
          rangesTruncated: false,
        },
      },
    ],
    soundDeltas: [
      {
        frame: 0,
        step: 0,
        psg: { writes: 1 },
        audio: { generatedDelta: 0, capturedDelta: 0, pcmFrames: 0, pcmBytes: 0 },
      },
    ],
    ramSnapshots: [
      {
        frame: 0,
        step: 0,
        pc: 0x200,
        size: 4,
        sha256: sha256(Uint8Array.from([1, 2, 3, 4])),
        ramBase64: Buffer.from([1, 2, 3, 4]).toString("base64"),
      },
    ],
    codeCoverage: {
      available: true,
      totalInstructions: 1,
      uniqueAddresses: 1,
      truncated: false,
      entries: [{ address: 0x200, hits: 1 }],
    },
    warnings: [],
  });
}

describe("Этап 9.5: формат HardwareTrace (zod, версионируемый)", () => {
  it("валидирует минимальную трассу, сериализует и парсит JSON round-trip", () => {
    const trace = minimalTrace();
    expect(trace.schemaVersion).toBe(HARDWARE_TRACE_SCHEMA_VERSION);
    expect(trace.format).toBe(HARDWARE_TRACE_FORMAT);
    expect(validateHardwareTrace(trace)).toEqual({ success: true, trace });

    const text = stringifyHardwareTrace(trace);
    expect(parseHardwareTraceJson(text)).toEqual(trace);
    expect(parseHardwareTrace(JSON.parse(text))).toEqual(trace);
    // compact-формат тоже валиден и детерминирован
    const compact = stringifyHardwareTrace(trace, false);
    expect(compact.includes("\n")).toBe(false);
    expect(compact).toBe(JSON.stringify(trace));
  });

  it("отклоняет неверные версию/формат/поля и битые ссылки", () => {
    const trace = minimalTrace();
    const expectInvalid = (mutated: unknown, pattern: RegExp): void => {
      const result = validateHardwareTrace(mutated);
      expect(result.success).toBe(false);
      if (!result.success) expect(result.errors.join("; ")).toMatch(pattern);
      expect(() => parseHardwareTrace(mutated)).toThrow(HardwareTraceValidationError);
    };
    expectInvalid({ ...trace, schemaVersion: 2 }, /schemaVersion/);
    expectInvalid({ ...trace, format: "other" }, /format/);
    expectInvalid({ ...trace, rom: { size: 4, sha256: "xyz" } }, /sha256/);
    expectInvalid({ ...trace, warnings: "none" }, /warnings/);

    const badInput = {
      ...trace,
      input: { ...trace.input, changes: [{ frame: 0, values: [0, 0] }] },
    };
    expectInvalid(badInput, /expected 3 controller/);
    const unsortedFrames = {
      ...trace,
      input: {
        ...trace.input,
        changes: [
          { frame: 1, values: [0, 0, 0] },
          { frame: 1, values: [1, 0, 0] },
        ],
      },
    };
    expectInvalid(unsortedFrames, /strictly increasing/);

    const badVramRange = {
      ...trace,
      vdpDeltas: [
        {
          ...trace.vdpDeltas[0],
          vram: { ...trace.vdpDeltas[0].vram, ranges: [{ offset: 7, length: 2 }] },
        },
      ],
    };
    expectInvalid(badVramRange, /exceeds VRAM size/);

    const badRamSha = {
      ...trace,
      ramSnapshots: [{ ...trace.ramSnapshots[0], sha256: "0".repeat(64) }],
    };
    expectInvalid(badRamSha, /sha256 does not match/);
    const badVramDataLength = {
      ...trace,
      vdpDeltas: [
        {
          ...trace.vdpDeltas[0],
          vram: {
            ...trace.vdpDeltas[0].vram,
            ranges: [{ offset: 2, length: 2, dataBase64: Buffer.from([1]).toString("base64") }],
          },
        },
      ],
    };
    expectInvalid(badVramDataLength, /decoded length 1 does not match range length 2/);
    expectInvalid(
      { ...trace, source: { engine: "genesis-plus-gx", role: "oracle", version: "v1" } },
      /requires oracle pin/,
    );
    expectInvalid(
      { ...trace, source: { engine: "ai-gen-reverser", role: "oracle", version: "0.1.0" } },
      /must have role 'emulator'/,
    );
    const badRamLength = {
      ...trace,
      ramSnapshots: [{ ...trace.ramSnapshots[0], ramBase64: Buffer.from([1, 2]).toString("base64") }],
    };
    expectInvalid(badRamLength, /decoded length/);

    const unsortedCoverage = {
      ...trace,
      codeCoverage: {
        available: true,
        totalInstructions: 2,
        uniqueAddresses: 2,
        truncated: false,
        entries: [
          { address: 0x204, hits: 1 },
          { address: 0x200, hits: 1 },
        ],
      },
    };
    expectInvalid(unsortedCoverage, /sorted by unique address/);
    const unavailableWithEntries = {
      ...trace,
      codeCoverage: { ...trace.codeCoverage, available: false },
    };
    expectInvalid(unavailableWithEntries, /entries must be empty/);

    const unsortedDeltas = { ...trace, vdpDeltas: [trace.vdpDeltas[0], { ...trace.vdpDeltas[0], frame: 0 }] };
    expectInvalid({ ...unsortedDeltas, vdpDeltas: [{ ...trace.vdpDeltas[0], frame: 2 }, trace.vdpDeltas[0]] }, /non-decreasing/);
  });

  it("diffByteArrays вычисляет sha256, изменённые диапазоны, dataBase64 и усечение", () => {
    const previous = Uint8Array.from([0, 0, 0, 0, 0, 0, 0, 0]);
    const current = Uint8Array.from([0, 1, 2, 0, 0, 3, 0, 0]);
    const diff = diffByteArrays(previous, current, { includeData: true });
    expect(diff.changedBytes).toBe(3);
    expect(diff.sha256).toBe(sha256(current));
    expect(diff.ranges).toEqual([
      { offset: 1, length: 2, dataBase64: Buffer.from([1, 2]).toString("base64") },
      { offset: 5, length: 1, dataBase64: Buffer.from([3]).toString("base64") },
    ]);
    expect(diff.rangesTruncated).toBe(false);

    const truncated = diffByteArrays(previous, current, { maxRanges: 1 });
    expect(truncated.ranges).toHaveLength(1);
    expect(truncated.rangesTruncated).toBe(true);
    expect(truncated.changedBytes).toBe(3);
    expect(truncated.ranges[0].dataBase64).toBeUndefined();
    expect(() => diffByteArrays(previous, current.subarray(0, 4))).toThrow(/different length/);
    expect(() => diffByteArrays(previous, current, { maxRanges: 0 })).toThrow(/maxRanges/);
  });
});

describe("Этап 9.5: HardwareTrace из встроенного эмулятора", () => {
  it("собирает дельты VDP, звук, ввод, RAM-снимки и покрытие кода детерминированно", () => {
    const rom = buildTraceRom();
    const options = {
      exceptionMode: "vector" as const,
      sentinelReturn: false,
      maxSteps: 1_000_000,
      maxFrames: 3,
      traceLimit: 0,
      inputFrames: [
        { controller1: 0x00 },
        { controller1: 0x10 },
        { controller1: 0x10 },
      ],
      hardwareTrace: { includeVdpDeltaData: true },
    };
    const first = runM68kEmulator(rom, options);
    const second = runM68kEmulator(rom, options);
    expect(first.stopReason).toBe("frame-limit");
    expect(first.hardwareTrace).toBeDefined();
    const trace = first.hardwareTrace!;
    expect(second.hardwareTrace).toEqual(trace);
    expect(parseHardwareTrace(trace)).toEqual(trace);

    expect(trace.source).toMatchObject({
      engine: "ai-gen-reverser",
      role: "emulator",
      version: "0.1.0",
    });
    expect(trace.rom).toEqual({ size: rom.length, sha256: sha256(rom) });
    expect(trace.config).toMatchObject({
      frames: 3,
      steps: first.steps,
      cycles: first.cycles,
      cyclesPerFrame: 127856,
      region: "ntsc",
      audioSampleRate: 44100,
      stopReason: "frame-limit",
      halted: false,
    });

    // Ввод: начальное состояние frame 0 + изменение на frame 1, frame 2 без изменений.
    expect(trace.input).toEqual({
      encoding: "genesis-controller-bytes",
      controllers: 3,
      changes: [
        { frame: 0, values: [0, 0, 0] },
        { frame: 1, values: [0x10, 0, 0] },
      ],
    });

    // VDP: baseline frame 0 + 3 границы кадров; в одном из дельт есть регистры/VRAM/CRAM/DMA/irq.
    expect(trace.vdpDeltas.length).toBe(4);
    expect(trace.vdpDeltas.map((delta) => delta.frame)).toEqual([0, 1, 2, 3]);
    expect(trace.vdpDeltas[0].vram.changedBytes).toBe(0);
    const setupDelta = trace.vdpDeltas[1];
    expect(setupDelta.registers).toEqual(
      expect.arrayContaining([
        { index: 1, value: 0x64 },
        { index: 12, value: 0x81 },
      ]),
    );
    expect(setupDelta.video).toMatchObject({
      width: 320,
      height: 224,
      displayEnabled: true,
      shadowHighlight: false,
      h40: true,
      v30: false,
    });
    expect(setupDelta.vram.changedBytes).toBe(4);
    expect(setupDelta.vram.ranges).toEqual([
      expect.objectContaining({ offset: 0x2000, length: 2 }),
      expect.objectContaining({ offset: 0x3000, length: 2 }),
    ]);
    for (const range of setupDelta.vram.ranges) {
      const decoded = Buffer.from(range.dataBase64 ?? "", "base64");
      expect(decoded.length).toBe(range.length);
    }
    expect(setupDelta.vram.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(setupDelta.cram?.changes).toEqual([{ index: 0, value: 7 }]);
    expect(setupDelta.vsram?.changes).toEqual([]);
    expect(setupDelta.interrupts?.vblank).toBeGreaterThan(0);
    expect(trace.vdpDeltas[2].vram.changedBytes).toBe(0);
    expect(trace.vdpDeltas[2].registers).toEqual([]);
    expect(trace.vdpDeltas[3].vram.changedBytes).toBe(0);

    // Звук: baseline + границы; в baseline есть psg.writes и list, аудио-чанки с pcmSha256.
    expect(trace.soundDeltas.length).toBe(4);
    expect(trace.soundDeltas.map((delta) => delta.frame)).toEqual([0, 1, 2, 3]);
    expect(trace.soundDeltas[0].psg).toMatchObject({ writes: 0, volumes: [15, 15, 15, 15] });
    expect(trace.soundDeltas[0].audio.pcmFrames).toBe(0);
    expect(trace.soundDeltas[1].psg).toMatchObject({ writes: 4, volumes: [0, 15, 15, 15] });
    for (const delta of trace.soundDeltas.slice(1)) {
      expect(delta.audio.pcmFrames).toBeGreaterThan(500);
      expect(delta.audio.pcmBytes).toBe(delta.audio.pcmFrames * 4);
      expect(delta.audio.pcmSha256).toMatch(/^[0-9a-f]{64}$/);
    }

    // RAM: автоматические initial/final снимки, разные sha из-за инкремента RAM в цикле.
    expect(trace.ramSnapshots.map((snapshot) => snapshot.label)).toEqual(["initial", "final"]);
    expect(trace.ramSnapshots[0].frame).toBe(0);
    expect(trace.ramSnapshots[0].step).toBe(0);
    expect(trace.ramSnapshots[1].frame).toBe(3);
    expect(trace.ramSnapshots[1].step).toBe(first.steps);
    expect(trace.ramSnapshots[0].size).toBe(65536);
    expect(trace.ramSnapshots[0].sha256).not.toBe(trace.ramSnapshots[1].sha256);
    const finalRam = Buffer.from(trace.ramSnapshots[1].ramBase64 ?? "", "base64");
    expect(finalRam.length).toBe(65536);
    expect(sha256(finalRam)).toBe(trace.ramSnapshots[1].sha256);

    // Покрытие кода: все шаги учтены, адреса отсортированы, entry и цикл присутствуют.
    expect(trace.codeCoverage.available).toBe(true);
    expect(trace.codeCoverage.truncated).toBe(false);
    expect(trace.codeCoverage.totalInstructions).toBe(first.steps);
    expect(trace.codeCoverage.uniqueAddresses).toBe(trace.codeCoverage.entries.length);
    const addresses = trace.codeCoverage.entries.map((entry) => entry.address);
    expect(addresses).toEqual([...addresses].sort((a, b) => a - b));
    expect(addresses[0]).toBe(0x200);
    const loopEntry = trace.codeCoverage.entries.find((entry) => entry.hits > 1);
    expect(loopEntry).toBeDefined();
    expect(trace.codeCoverage.entries.reduce((sum, entry) => sum + entry.hits, 0)).toBe(first.steps);

    // Восстановление VRAM из дельт совпадает с итоговой VRAM эмулятора.
    const withMemory = runM68kEmulator(rom, { ...options, includeVdpMemory: true });
    const reconstructed = new Uint8Array(65536);
    for (const delta of trace.vdpDeltas) {
      for (const range of delta.vram.ranges) {
        reconstructed.set(Buffer.from(range.dataBase64 ?? "", "base64"), range.offset);
      }
    }
    expect(Buffer.from(reconstructed).equals(Buffer.from(withMemory.vdpMemory!.vramBase64, "base64"))).toBe(true);
  });

  it("поддерживает опции снимков/усечения и не включает RAM-байты при includeRamData=false", () => {
    const rom = buildTraceRom();
    const result = runM68kEmulator(rom, {
      exceptionMode: "vector",
      sentinelReturn: false,
      maxSteps: 1_000_000,
      maxFrames: 2,
      traceLimit: 0,
      hardwareTrace: {
        ramSnapshots: [
          { atFrame: 0, label: "start" },
          { atFrame: 1, label: "frame1" },
        ],
        includeRamData: false,
        maxCoverageAddresses: 1,
        maxVdpDeltaRanges: 1,
      },
    });
    const trace = result.hardwareTrace!;
    expect(parseHardwareTrace(trace)).toEqual(trace);
    expect(trace.ramSnapshots.map((snapshot) => snapshot.label)).toEqual(["start", "frame1"]);
    expect(trace.ramSnapshots.map((snapshot) => snapshot.frame)).toEqual([0, 1]);
    for (const snapshot of trace.ramSnapshots) expect(snapshot.ramBase64).toBeUndefined();
    expect(trace.codeCoverage.truncated).toBe(true);
    expect(trace.codeCoverage.entries).toHaveLength(1);
    expect(trace.codeCoverage.uniqueAddresses).toBe(1);
    expect(trace.codeCoverage.totalInstructions).toBe(result.steps);
    expect(trace.vdpDeltas[1].vram.changedBytes).toBe(4);
    expect(trace.vdpDeltas[1].vram.ranges).toHaveLength(1);
    expect(trace.vdpDeltas[1].vram.rangesTruncated).toBe(true);
    expect(trace.warnings.some((warning) => /code coverage truncated/.test(warning))).toBe(true);
    expect(trace.warnings.some((warning) => /VRAM delta ranges truncated/.test(warning))).toBe(true);

    // Без hardwareTrace поле отсутствует, поведение прежнее.
    const plain = runM68kEmulator(rom, { maxSteps: 10 });
    expect(plain.hardwareTrace).toBeUndefined();
    expect(() =>
      runM68kEmulator(rom, { maxSteps: 10, hardwareTrace: { ramSnapshots: [{}] } }),
    ).toThrow(/atFrame or atStep/);
    expect(() =>
      runM68kEmulator(rom, { maxSteps: 10, hardwareTrace: { maxCoverageAddresses: 0 } }),
    ).toThrow(/maxCoverageAddresses/);
  });

  it("EmulatorStateTool отдаёт hardwareTrace в результате", async () => {
    const ws = makeTmpWorkspace();
    const previous = process.env.WORKSPACE_PATH;
    process.env.WORKSPACE_PATH = ws.root;
    try {
      fs.writeFileSync(ws.romPath, buildTraceRom());
      const result = await new EmulatorStateTool().execute({
        romPath: ws.romPath,
        maxSteps: 2000,
        traceLimit: 0,
        hardwareTrace: true,
      });
      expect(result.success, result.error).toBe(true);
      const data = result.data as { hardwareTrace?: HardwareTrace };
      expect(data.hardwareTrace).toBeDefined();
      expect(parseHardwareTrace(data.hardwareTrace)).toEqual(data.hardwareTrace);
      expect(data.hardwareTrace!.source.engine).toBe("ai-gen-reverser");
      expect(data.hardwareTrace!.codeCoverage.totalInstructions).toBe(2000);
    } finally {
      if (previous === undefined) delete process.env.WORKSPACE_PATH;
      else process.env.WORKSPACE_PATH = previous;
      ws.cleanup();
    }
  });

  it("CLI hardware-trace сохраняет валидную трассу в extracted и печатает сводку", () => {
    const ws = makeTmpWorkspace();
    try {
      fs.writeFileSync(ws.romPath, buildTraceRom());
      const run = spawnSync(
        process.execPath,
        [
          distEntry,
          "hardware-trace",
          ws.romPath,
          "2",
          "extracted/test/hardware-trace.json",
          "--snapshot",
          "0,1",
          "--vdp-data",
        ],
        {
          cwd: repoRoot,
          env: { ...process.env, WORKSPACE_PATH: ws.root },
          encoding: "utf-8",
        },
      );
      expect(run.status, run.stderr).toBe(0);
      expect(run.stdout).toContain("Hardware trace: ai-gen-reverser 0.1.0 (emulator)");
      expect(run.stdout).toContain("Run: 2 frame(s)");
      expect(run.stdout).toContain("Coverage:");
      expect(run.stdout).toContain("Hardware trace saved: workspace/extracted/test/hardware-trace.json");
      const outputPath = path.join(ws.root, "extracted", "test", "hardware-trace.json");
      expect(fs.existsSync(outputPath)).toBe(true);
      const trace = parseHardwareTraceJson(fs.readFileSync(outputPath, "utf-8"));
      expect(trace.schemaVersion).toBe(1);
      expect(trace.ramSnapshots.map((snapshot) => snapshot.frame)).toEqual([0, 1]);
      expect(trace.vdpDeltas.length).toBe(3);
      expect(trace.vdpDeltas[1].vram.ranges.some((range) => range.dataBase64 !== undefined)).toBe(true);

      const bad = spawnSync(process.execPath, [distEntry, "hardware-trace", ws.romPath, "2", "--region", "xx"], {
        cwd: repoRoot,
        env: { ...process.env, WORKSPACE_PATH: ws.root },
        encoding: "utf-8",
      });
      expect(bad.status).toBe(1);
      expect(bad.stderr).toContain("--region must be 'ntsc' or 'pal'");
    } finally {
      ws.cleanup();
    }
  });
});

describe.skipIf(!oracleAvailable)("Этап 9.5: HardwareTrace из оракула", () => {
  it("строит трассу оракула (VRAM-дельты, звук, ввод, RAM) и она детерминирована", async () => {
    const rom = buildInputEchoRom();
    const options = {
      rom,
      frames: 3,
      input: {
        schemaVersion: 1,
        events: [
          { frame: 0, buttons: [] },
          { frame: 1, buttons: ["start"] },
        ],
      },
      captureHardwareTrace: { includeVdpDeltaData: true },
    };
    const first = await runOracle(options);
    const second = await runOracle(options);
    expect(first.hardwareTrace).toBeDefined();
    const trace = first.hardwareTrace!;
    expect(second.hardwareTrace).toEqual(trace);
    expect(parseHardwareTrace(trace)).toEqual(trace);

    expect(trace.source.engine).toBe("genesis-plus-gx");
    expect(trace.source.role).toBe("oracle");
    expect(trace.source.oracle?.packageName).toBe("romdev-core-gpgx");
    expect(trace.rom).toEqual({ size: rom.length, sha256: sha256(rom) });
    expect(trace.config).toMatchObject({ frames: 3, audioSampleRate: 44100 });
    expect(trace.config.fps).toBeCloseTo(59.9227, 3);

    expect(trace.input.encoding).toBe("retropad-buttons");
    expect(trace.input.controllers).toBe(1);
    expect(trace.input.changes).toEqual([
      { frame: 0, values: [0] },
      { frame: 1, values: [1 << 3] },
    ]);

    expect(trace.vdpDeltas).toHaveLength(3);
    for (const delta of trace.vdpDeltas) {
      expect(delta.registers).toBeUndefined();
      expect(delta.vram.size).toBe(65536);
      expect(delta.vram.sha256).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(trace.soundDeltas).toHaveLength(3);
    for (const delta of trace.soundDeltas) {
      expect(delta.bus).toBeUndefined();
      expect(delta.z80).toBeUndefined();
      expect(delta.audio.pcmFrames).toBeGreaterThan(0);
      expect(delta.audio.pcmBytes).toBe(delta.audio.pcmFrames * 4);
      expect(delta.audio.pcmSha256).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(trace.ramSnapshots.map((snapshot) => snapshot.frame)).toEqual([0, 2]);
    for (const snapshot of trace.ramSnapshots) {
      expect(snapshot.size).toBe(65536);
      expect(snapshot.pc).toBeUndefined();
      const bytes = Buffer.from(snapshot.ramBase64 ?? "", "base64");
      expect(bytes.length).toBe(65536);
      expect(sha256(bytes)).toBe(snapshot.sha256);
    }
    expect(trace.codeCoverage).toEqual(unavailableCodeCoverage());
    expect(trace.warnings.some((warning) => /libretro does not expose/.test(warning))).toBe(true);

    // Без флага трасса не прикладывается; неверные опции отклоняются.
    const plain = await runOracle({ rom, frames: 1 });
    expect(plain.hardwareTrace).toBeUndefined();
    await expect(
      runOracle({ rom, frames: 1, captureHardwareTrace: { maxVdpDeltaRanges: 0 } }),
    ).rejects.toThrow(/maxVdpDeltaRanges/);
  });
});

// Проверка, что границы пакетов не нарушены новым модулем: HardwareTrace — часть Extractor.
describe("Этап 9.5: расположение модуля", () => {
  it("hardware-trace.ts находится в services/extractor/src/core", () => {
    expect(fs.existsSync(path.join(REPO_WORKSPACE, "..", "services/extractor/src/core/hardware-trace.ts"))).toBe(true);
  });
});
