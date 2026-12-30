import { describe, expect, it } from "vitest";
import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { spawnSync } from "child_process";
import {
  DEFAULT_ALIGNMENT_WINDOW_FRAMES,
  DIFFERENTIAL_BENCH_FORMAT,
  DIFFERENTIAL_BENCH_SCHEMA_VERSION,
  MAX_DIFFERENTIAL_STEPS,
  ORACLE_TRACE_CACHE_FORMAT,
  ORACLE_TRACE_CACHE_SCHEMA_VERSION,
  DifferentialReportValidationError,
  OracleTraceCacheValidationError,
  buildOracleTraceCacheKey,
  collectUnsupportedInputButtons,
  compareFrameDigests,
  diffAudioPcm,
  diffRamBytes,
  loadOracleTraceCache,
  normalizeDifferentialSnapshotFrames,
  oracleResultToTraceData,
  parseDifferentialReport,
  parseDifferentialReportJson,
  parseOracleTraceCache,
  parseOracleTraceCacheJson,
  resolveOracleCacheDir,
  retropadMaskToGenesisControllerByte,
  retropadMaskToGenesisPadInput,
  runDifferentialBench,
  saveOracleTraceCache,
  validateDifferentialReport,
  validateOracleTraceCache,
  type DifferentialBenchReport,
  type OracleTraceCacheEntry,
  type OracleTraceCacheRequest,
  type OracleTraceData,
} from "@ai-gen-reverser/extractor/oracle/differential-bench.js";
import {
  isOracleAvailable,
  type OracleRunResult,
} from "@ai-gen-reverser/extractor/oracle/headless-oracle.js";
import { ORACLE_SPEC } from "@ai-gen-reverser/extractor/oracle/oracle-spec.js";
import { parseOracleInputScript } from "@ai-gen-reverser/extractor/oracle/oracle-input.js";
import { encodeWavPcm16 } from "@ai-gen-reverser/runtime/core/audio-synth.js";
import type { EmulatorOptions, EmulatorResult } from "@ai-gen-reverser/extractor/core/m68k-emulator.js";
import { DUNE_PATH, buildFixtureRom, makeTmpWorkspace, removeDirQuietly } from "./helpers/fixture-rom.js";

const repoRoot = process.cwd();
const distEntry = path.join(repoRoot, "dist", "index.js");
const oracleAvailable = isOracleAvailable();
const duneAvailable = oracleAvailable && fs.existsSync(DUNE_PATH);

function sha256(input: string | Uint8Array): string {
  return crypto.createHash("sha256").update(input).digest("hex");
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function makeTempWorkspace(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "agr-diff-bench-"));
}

function frameBytes(frame: number): Buffer {
  return Buffer.from(`differential-frame-${frame}`, "utf8");
}

function oracleRamBytes(frame: number): Buffer {
  const bytes = Buffer.alloc(32, 0);
  bytes[0] = frame & 0xff;
  bytes.writeUInt32BE(frame + 1, 4);
  bytes[8] = 0x5a;
  return bytes;
}

function makeRequest(
  overrides: Partial<OracleTraceCacheRequest> & { frames?: number } = {},
): OracleTraceCacheRequest {
  const frames = overrides.frames ?? 3;
  return {
    romSha256: overrides.romSha256 ?? sha256(Uint8Array.from([1, 2, 3, 4])),
    frames,
    input:
      overrides.input ??
      parseOracleInputScript(
        {
          schemaVersion: 1,
          events: [
            { frame: 0, buttons: ["b", "up"] },
            { frame: 2, buttons: [] },
          ],
        },
        frames,
      ),
    snapshotFrames: overrides.snapshotFrames ?? [0, frames - 1],
  };
}

function makeOraclePcm(frames: number): Buffer {
  const chunkFrames = 4;
  const totalFrames = frames * chunkFrames;
  const pcm = Buffer.alloc(totalFrames * 4);
  for (let frame = 0; frame < totalFrames; frame++) {
    const left = ((frame * 37) % 400) - 200;
    const right = ((frame * 53) % 300) - 150;
    pcm.writeInt16LE(left, frame * 4);
    pcm.writeInt16LE(right, frame * 4 + 2);
  }
  return pcm;
}

function makeOracleTraceData(request: OracleTraceCacheRequest): OracleTraceData {
  const frames = request.frames;
  const pcm = makeOraclePcm(frames);
  const chunkFrames = 4;
  const chunkBytes = chunkFrames * 4;
  const soundFrames = Array.from({ length: frames }, (_, frame) => {
    const chunk = pcm.subarray(frame * chunkBytes, (frame + 1) * chunkBytes);
    return {
      frame,
      pcmFrames: chunkFrames,
      pcmBytes: chunkBytes,
      pcmSha256: sha256(chunk),
    };
  });
  return {
    oracle: {
      id: ORACLE_SPEC.id,
      engine: ORACLE_SPEC.engine,
      packageVersion: ORACLE_SPEC.package.version,
      libraryVersion: ORACLE_SPEC.core.libraryVersion,
      apiVersion: ORACLE_SPEC.core.apiVersion,
      wasmSha256: ORACLE_SPEC.package.wasmSha256,
      glueSha256: ORACLE_SPEC.package.glueSha256,
    },
    rom: { size: 4, sha256: request.romSha256 },
    frames: {
      requested: frames,
      digests: Array.from({ length: frames }, (_, frame) => {
        const bytes = frameBytes(frame);
        return { frame, width: 3, height: 2, sha256: sha256(bytes) };
      }),
    },
    snapshots: request.snapshotFrames.map((frame) => {
      const bytes = oracleRamBytes(frame);
      return {
        frame,
        size: bytes.length,
        sha256: sha256(bytes),
        base64: bytes.toString("base64"),
      };
    }),
    audio: {
      sampleRate: 44100,
      channels: 2,
      frames: pcm.length / 4,
      bytes: pcm.length,
      sha256: sha256(pcm),
      pcmBase64: pcm.toString("base64"),
    },
    soundFrames,
  };
}

function makeOracleRunResult(request: OracleTraceCacheRequest): OracleRunResult {
  const trace = makeOracleTraceData(request);
  const pcmBytes = Buffer.from(trace.audio.pcmBase64, "base64");
  const samples = new Int16Array(pcmBytes.length / 2);
  for (let index = 0; index < samples.length; index++) samples[index] = pcmBytes.readInt16LE(index * 2);
  const wavBytes = encodeWavPcm16(samples, trace.audio.sampleRate, 2);
  return {
    schemaVersion: 1,
    oracle: {
      id: trace.oracle.id,
      engine: trace.oracle.engine,
      role: "dev-oracle",
      includedInProduct: false,
      upstream: { repository: "https://github.com/libretro/Genesis-Plus-GX", commit: "0".repeat(40), romdevRepository: "x" },
      package: {
        name: ORACLE_SPEC.package.name,
        version: trace.oracle.packageVersion,
        integrity: ORACLE_SPEC.package.integrity,
        tarballUrl: ORACLE_SPEC.package.tarballUrl,
        shasum: ORACLE_SPEC.package.shasum,
      },
      core: {
        libraryName: ORACLE_SPEC.core.libraryName,
        libraryVersion: trace.oracle.libraryVersion,
        apiVersion: trace.oracle.apiVersion,
      },
      license: {
        id: ORACLE_SPEC.license.id,
        name: ORACLE_SPEC.license.name,
        url: ORACLE_SPEC.license.url,
        nonCommercial: true,
        devOnly: true,
        bundledInProduct: false,
        note: ORACLE_SPEC.license.note,
      },
      observed: {
        packageVersion: trace.oracle.packageVersion,
        wasmSha256: trace.oracle.wasmSha256,
        glueSha256: trace.oracle.glueSha256,
        apiVersion: trace.oracle.apiVersion,
        libraryName: ORACLE_SPEC.core.libraryName,
        libraryVersion: trace.oracle.libraryVersion,
        validExtensions: ".gen",
        needFullpath: false,
        blockExtract: false,
      },
    },
    rom: trace.rom,
    av: {
      geometry: { baseWidth: 320, baseHeight: 224, maxWidth: 320, maxHeight: 224, aspectRatio: 1.4286 },
      timing: { fps: 59.9227, sampleRate: trace.audio.sampleRate },
    },
    input: request.input,
    frames: { requested: trace.frames.requested, digests: trace.frames.digests },
    captures: [],
    snapshots: trace.snapshots.map((snapshot) => ({
      frame: snapshot.frame,
      ram: { size: snapshot.size, sha256: snapshot.sha256, base64: snapshot.base64 },
      vram: { size: 65536, sha256: "0".repeat(64) },
      state: { size: 1, sha256: "0".repeat(64) },
    })),
    audio: {
      sampleRate: trace.audio.sampleRate,
      channels: 2,
      frames: trace.audio.frames,
      bytes: trace.audio.bytes,
      sha256: trace.audio.sha256,
      wavBase64: Buffer.from(wavBytes).toString("base64"),
    },
    hardwareTrace: {
      soundDeltas: trace.soundFrames.map((entry) => ({
        frame: entry.frame,
        audio: {
          generatedDelta: entry.pcmFrames,
          capturedDelta: entry.pcmFrames,
          pcmFrames: entry.pcmFrames,
          pcmBytes: entry.pcmBytes,
          ...(entry.pcmSha256 !== undefined ? { pcmSha256: entry.pcmSha256 } : {}),
        },
      })),
    } as unknown as OracleRunResult["hardwareTrace"],
  } as OracleRunResult;
}

function makeFakeEmulatorResult(options: {
  frames: number;
  snapshotFrames: number[];
  frameBytesByFrame: (frame: number) => Uint8Array;
  ramByFrame: Map<number, Uint8Array>;
  pcm: Uint8Array;
  chunkHashes: Array<string | null>;
}): EmulatorResult {
  const vdpFrames = Array.from({ length: options.frames }, (_, frame) => {
    const bytes = options.frameBytesByFrame(frame);
    return {
      frame,
      width: 3,
      height: 2,
      rgbaBase64: Buffer.from(bytes).toString("base64"),
      displayEnabled: true,
      shadowHighlight: false,
      h40: false,
      spriteOverflow: false,
      spriteCollision: false,
    };
  });
  const snapshots = options.snapshotFrames.map((frame) => ({
    label: `frame_${frame}`,
    step: 10 * (frame + 1),
    frame: frame + 1,
    pc: 0x200,
    ramBase64: Buffer.from(options.ramByFrame.get(frame)!).toString("base64"),
  }));
  const soundDeltas = [
    { frame: 0, audio: { generatedDelta: 0, capturedDelta: 0, pcmFrames: 0, pcmBytes: 0 } },
    ...options.chunkHashes.map((hash, index) => ({
      frame: index + 1,
      audio: {
        generatedDelta: 4,
        capturedDelta: 4,
        pcmFrames: 4,
        pcmBytes: 16,
        ...(hash !== null ? { pcmSha256: hash } : {}),
      },
    })),
  ];
  const pcmFrames = Math.floor(options.pcm.length / 4);
  return {
    entryPoint: 0x200,
    steps: 42,
    cycles: 1000,
    frames: options.frames,
    halted: false,
    stopReason: "frame-limit",
    stopAddress: 0x200,
    registers: {
      pc: 0x200,
      sr: 0x2700,
      usp: 0,
      ssp: 0,
      d: [0, 0, 0, 0, 0, 0, 0, 0],
      a: [0, 0, 0, 0, 0, 0, 0, 0],
      flags: { c: false, v: false, z: false, n: false, x: false },
    },
    ioReads: [],
    ioWrites: [],
    romWrites: 0,
    memoryWriteCount: 0,
    memoryWrites: [],
    memoryWritesTruncated: false,
    trace: [],
    snapshots,
    entryHits: [],
    memoryTrace: [],
    memoryTraceTruncated: false,
    exceptions: [],
    vdp: {} as EmulatorResult["vdp"],
    vdpFrames,
    sound: {} as EmulatorResult["sound"],
    audio: {
      sampleRate: 44100,
      channels: 2,
      frames: pcmFrames,
      bytes: options.pcm.length,
      pcmBase64: Buffer.from(options.pcm).toString("base64"),
    },
    hardwareTrace: { soundDeltas } as unknown as EmulatorResult["hardwareTrace"],
    warnings: [],
  } as unknown as EmulatorResult;
}

function buildFakeEmulatorScenario(trace: OracleTraceData) {
  const frames = trace.frames.requested;
  const frameBytesByFrame = (frame: number): Uint8Array =>
    frame === 1 ? Buffer.from("different-emulator-frame-1", "utf8") : frameBytes(frame);
  const ramByFrame = new Map<number, Uint8Array>();
  for (const snapshot of trace.snapshots) {
    const oracleBytes = Buffer.from(snapshot.base64, "base64");
    if (snapshot.frame === 2) {
      const mutated = Buffer.from(oracleBytes);
      mutated[3] = 0xff;
      mutated[4] = 0xee;
      mutated[9] = 0x11;
      ramByFrame.set(snapshot.frame, mutated);
    } else {
      ramByFrame.set(snapshot.frame, oracleBytes);
    }
  }
  const frame0Snapshot = trace.snapshots.find((snapshot) => snapshot.frame === 0);
  if (!ramByFrame.has(0)) ramByFrame.set(0, Buffer.from(frame0Snapshot?.base64 ?? "", "base64"));
  if (!ramByFrame.has(0)) ramByFrame.set(0, oracleRamBytes(0));
  const snapshotFrames = trace.snapshots.map((snapshot) => snapshot.frame);
  const oraclePcm = Buffer.from(trace.audio.pcmBase64, "base64");
  const emulatorPcm = Buffer.from(oraclePcm);
  emulatorPcm.writeInt16LE(1234, 4);
  const chunkHashes = trace.soundFrames.map((entry, frame) =>
    frame === 1 ? sha256(Buffer.from("other-audio-chunk", "utf8")) : entry.pcmSha256 ?? null,
  );
  const emulatorResult = makeFakeEmulatorResult({
    frames,
    snapshotFrames,
    frameBytesByFrame,
    ramByFrame,
    pcm: emulatorPcm,
    chunkHashes,
  });
  return { emulatorResult, snapshotFrames };
}

describe("Этап 9.6: чистые сравнения кадров/RAM/аудио", () => {
  it("compareFrameDigests находит первый расходящийся кадр и отсутствующие кадры", () => {
    const oracle = [0, 1, 2].map((frame) => ({
      frame,
      width: 320,
      height: 224,
      sha256: sha256(`oracle-${frame}`),
    }));
    const emulator = [
      { frame: 0, width: 320, height: 224, sha256: sha256("oracle-0") },
      { frame: 1, width: 320, height: 224, sha256: sha256("other-1") },
    ];
    const report = compareFrameDigests(oracle, emulator, 3);
    expect(report.requested).toBe(3);
    expect(report.compared).toBe(2);
    expect(report.matched).toBe(1);
    expect(report.entries.map((entry) => entry.match)).toEqual([true, false, false]);
    expect(report.firstDivergence?.frame).toBe(1);
    expect(report.firstDivergence?.emulator?.sha256).toBe(sha256("other-1"));
    expect(report.entries[2].oracle?.sha256).toBe(sha256("oracle-2"));
    expect(report.entries[2].emulator).toBeNull();

    const identical = compareFrameDigests(oracle, oracle, 3);
    expect(identical.matched).toBe(3);
    expect(identical.firstDivergence).toBeNull();

    const dimensionsDiffer = compareFrameDigests(
      oracle,
      [{ frame: 0, width: 256, height: 192, sha256: sha256("oracle-0") }],
      1,
    );
    expect(dimensionsDiffer.firstDivergence?.frame).toBe(0);
  });

  it("diffRamBytes считает диапазоны, размеры и усечение", () => {
    const base = Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(diffRamBytes(base, base)).toEqual({
      comparedBytes: 8,
      differingBytes: 0,
      firstDifference: null,
      ranges: [],
      rangesTruncated: false,
    });
    const modified = Uint8Array.from([1, 2, 9, 4, 0, 0, 7, 8]);
    expect(diffRamBytes(base, modified)).toEqual({
      comparedBytes: 8,
      differingBytes: 3,
      firstDifference: 2,
      ranges: [
        { offset: 2, length: 1 },
        { offset: 4, length: 2 },
      ],
      rangesTruncated: false,
    });
    const truncated = diffRamBytes(base, modified, { maxRanges: 1 });
    expect(truncated.differingBytes).toBe(3);
    expect(truncated.ranges).toEqual([{ offset: 2, length: 1 }]);
    expect(truncated.rangesTruncated).toBe(true);

    const shorter = diffRamBytes(base, Uint8Array.from([1, 2, 3]));
    expect(shorter.comparedBytes).toBe(3);
    expect(shorter.differingBytes).toBe(5);
    expect(shorter.firstDifference).toBe(3);
    expect(shorter.ranges).toEqual([{ offset: 3, length: 5 }]);
    expect(() => diffRamBytes(base, base, { maxRanges: 0 })).toThrow(/maxRanges/);
  });

  it("маппит RetroPad-кнопки в байт контроллера и отмечает неподдерживаемые", () => {
    expect(retropadMaskToGenesisControllerByte(0)).toBe(0x7f);
    expect(retropadMaskToGenesisControllerByte(1 << 4)).toBe(0x7e); // up
    expect(retropadMaskToGenesisControllerByte(1 << 5)).toBe(0x7d); // down
    expect(retropadMaskToGenesisControllerByte(1 << 6)).toBe(0x7b); // left
    expect(retropadMaskToGenesisControllerByte(1 << 7)).toBe(0x77); // right
    expect(retropadMaskToGenesisControllerByte(1 << 0)).toBe(0x6f); // b
    expect(retropadMaskToGenesisControllerByte(1 << 8)).toBe(0x5f); // a
    expect(
      retropadMaskToGenesisControllerByte((1 << 4) | (1 << 5) | (1 << 6) | (1 << 7) | (1 << 0) | (1 << 8)),
    ).toBe(0x40);
    // select/x/y/l/r в 3-кнопочный байт не входят (start — отдельный TH=0 бит пада).
    expect(retropadMaskToGenesisControllerByte((1 << 2) | (1 << 3) | (1 << 1) | (1 << 9) | (1 << 10) | (1 << 11))).toBe(
      0x7f,
    );

    // Структурированный 3-кнопочный пад сохраняет A (TH=0) и Start (TH=0).
    expect(retropadMaskToGenesisPadInput(0)).toEqual({ inputMask: 0, type: "3-button" });
    expect(
      retropadMaskToGenesisPadInput((1 << 0) | (1 << 3) | (1 << 4) | (1 << 8)),
    ).toEqual({ inputMask: 0x0001 | 0x0010 | 0x0020 | 0x0080, type: "3-button" });

    const script = parseOracleInputScript({
      schemaVersion: 1,
      events: [
        { frame: 0, buttons: ["x", "start", "b"] },
        { frame: 2, buttons: ["r", "select"] },
      ],
    });
    expect(collectUnsupportedInputButtons(script)).toEqual(["select", "x", "r"]);
    expect(collectUnsupportedInputButtons(parseOracleInputScript({ schemaVersion: 1, events: [] }))).toEqual([]);
  });

  it("нормализует и валидирует кадры RAM-снимков", () => {
    expect(normalizeDifferentialSnapshotFrames(undefined, 5)).toEqual([4]);
    expect(normalizeDifferentialSnapshotFrames([3, 0, 3, 1], 5)).toEqual([0, 1, 3]);
    expect(normalizeDifferentialSnapshotFrames([], 5)).toEqual([]);
    expect(() => normalizeDifferentialSnapshotFrames([5], 5)).toThrow(/outside 0\.\.4/);
    expect(() => normalizeDifferentialSnapshotFrames([-1], 5)).toThrow(/non-negative/);
    expect(() => normalizeDifferentialSnapshotFrames([1.5], 5)).toThrow(/non-negative/);
  });

  it("diffAudioPcm: точное совпадение, отличия и выравнивание по лагу", () => {
    const totalFrames = 64;
    const pcm = Buffer.alloc(totalFrames * 4);
    for (let frame = 0; frame < totalFrames; frame++) {
      const value = Math.round(1000 * Math.sin((frame * 2 * Math.PI) / 16));
      pcm.writeInt16LE(value, frame * 4);
      pcm.writeInt16LE(-value, frame * 4 + 2);
    }
    const exact = diffAudioPcm(pcm, pcm, { maxLagSamples: 8, alignmentWindowFrames: 64 });
    expect(exact.comparedFrames).toBe(totalFrames);
    expect(exact.differingSampleFrames).toBe(0);
    expect(exact.firstDifferingSample).toBeNull();
    expect(exact.maxAbsDelta).toBe(0);
    expect(exact.meanAbsDelta).toBe(0);
    expect(exact.rmsDelta).toBe(0);
    expect(exact.rmsOracle).toBeCloseTo(exact.rmsEmulator, 6);
    expect(exact.peakOracle).toBe(exact.peakEmulator);
    expect(exact.alignment.bestLagSamples).toBe(0);
    expect(exact.alignment.correlation).toBeCloseTo(1, 6);
    expect(exact.alignment.alignedDifferingSampleFrames).toBe(0);

    // oracle задержан на 3 стерео-кадра: oracle[i+3] == emulator[i].
    const delayFrames = 3;
    const delayed = Buffer.alloc((totalFrames + delayFrames) * 4);
    pcm.copy(delayed, delayFrames * 4);
    const shifted = diffAudioPcm(delayed, pcm, { maxLagSamples: 8, alignmentWindowFrames: 64 });
    expect(shifted.comparedFrames).toBe(totalFrames);
    expect(shifted.alignment.bestLagSamples).toBe(delayFrames);
    expect(shifted.alignment.correlation).toBeGreaterThan(0.99);
    expect(shifted.alignment.alignedComparedFrames).toBe(totalFrames);
    expect(shifted.alignment.alignedDifferingSampleFrames).toBe(0);
    expect(shifted.alignment.alignedMeanAbsDelta).toBe(0);
    expect(shifted.alignment.alignedMaxAbsDelta).toBe(0);
    expect(shifted.differingSampleFrames).toBeGreaterThan(0);

    // Одиночное отличие сэмпла и разная длина потоков.
    const mutated = Buffer.from(pcm);
    mutated.writeInt16LE(12345, 5 * 4);
    const single = diffAudioPcm(pcm, mutated, { maxLagSamples: 4, alignmentWindowFrames: 64 });
    expect(single.firstDifferingSample).toBe(5);
    expect(single.differingSampleFrames).toBe(1);
    expect(single.maxAbsDelta).toBe(Math.abs(pcm.readInt16LE(5 * 4) - 12345));
    expect(single.rmsDelta).toBeGreaterThan(0);

    const shorter = diffAudioPcm(pcm, pcm.subarray(0, 10 * 4), { maxLagSamples: 4, alignmentWindowFrames: 64 });
    expect(shorter.comparedFrames).toBe(10);
    expect(shorter.alignment.windowFrames).toBeLessThanOrEqual(10);
    expect(shorter.alignment.alignedComparedFrames).toBeLessThanOrEqual(10);

    // Отрицательный лаг: оракул опережает эмулятор на 3 стерео-кадра.
    const leading = pcm.subarray(delayFrames * 4);
    const negative = diffAudioPcm(leading, pcm, { maxLagSamples: 8, alignmentWindowFrames: 64 });
    expect(negative.alignment.bestLagSamples).toBe(-delayFrames);
    expect(negative.alignment.correlation).toBeGreaterThan(0.99);
    expect(negative.alignment.alignedDifferingSampleFrames).toBe(0);
    expect(negative.alignment.alignedComparedFrames).toBe(totalFrames - delayFrames);

    // Нулевой лаг, усечённое окно и полностью тихий сигнал.
    const zeroLag = diffAudioPcm(pcm, pcm, { maxLagSamples: 0, alignmentWindowFrames: 8 });
    expect(zeroLag.alignment.maxLagSamples).toBe(0);
    expect(zeroLag.alignment.bestLagSamples).toBe(0);
    expect(zeroLag.alignment.correlation).toBeCloseTo(1, 6);
    expect(zeroLag.alignment.windowFrames).toBeLessThanOrEqual(8);

    const silent = Buffer.alloc(16 * 4);
    const quiet = diffAudioPcm(silent, silent, { maxLagSamples: 4, alignmentWindowFrames: 16 });
    expect(quiet.comparedFrames).toBe(16);
    expect(quiet.differingSampleFrames).toBe(0);
    expect(quiet.rmsOracle).toBe(0);
    expect(quiet.rmsEmulator).toBe(0);
    expect(quiet.peakOracle).toBe(0);
    expect(quiet.alignment.bestLagSamples).toBe(0);
    expect(quiet.alignment.correlation).toBe(0);

    expect(() => diffAudioPcm(pcm, pcm, { maxLagSamples: -1 })).toThrow(/maxLagSamples/);
    expect(() => diffAudioPcm(pcm, pcm, { alignmentWindowFrames: 0 })).toThrow(/alignmentWindowFrames/);
  });

  it("oracleResultToTraceData конвертирует полный OracleRunResult и проверяет WAV/аудио/снимки/ROM/кадры", () => {
    const request = makeRequest();
    const expected = makeOracleTraceData(request);
    const result = makeOracleRunResult(request);
    expect(oracleResultToTraceData(result, request)).toEqual(expected);

    const expectInvalid = (mutate: (value: any) => void, pattern: RegExp): void => {
      const mutated = clone(result) as any;
      mutate(mutated);
      expect(() => oracleResultToTraceData(mutated, request)).toThrow(pattern);
    };
    expectInvalid((r) => (r.schemaVersion = 2), /unsupported oracle result schema 2/);
    expectInvalid((r) => (r.rom.sha256 = "0".repeat(64)), /ROM sha256/);
    expectInvalid((r) => (r.frames.requested += 1), /oracle frames/);
    expectInvalid((r) => (r.frames.digests[0].frame = 1), /digest 0 has frame=1/);
    expectInvalid((r) => delete r.snapshots[0].ram.base64, /missing RAM sha256\/base64/);
    expectInvalid((r) => delete r.snapshots[0].ram.sha256, /missing RAM sha256\/base64/);
    expectInvalid((r) => (r.snapshots[0].frame = 1), /snapshot 0 frame 1/);
    expectInvalid((r) => r.snapshots.pop(), /snapshot\(s\)/);
    expectInvalid((r) => delete r.audio.wavBase64, /missing WAV PCM/);
    expectInvalid((r) => delete r.hardwareTrace, /missing hardwareTrace/);
    expectInvalid((r) => (r.audio.bytes += 4), /!= reported/);
    expectInvalid((r) => (r.audio.sha256 = "f".repeat(64)), /PCM sha256 mismatch/);
    expectInvalid((r) => (r.audio.wavBase64 = Buffer.alloc(10).toString("base64")), /WAV is too short/);
    expectInvalid((r) => {
      const wav = Buffer.from(r.audio.wavBase64, "base64");
      wav[0] = 0;
      r.audio.wavBase64 = wav.toString("base64");
    }, /invalid RIFF\/WAVE/);
    expectInvalid((r) => {
      const wav = Buffer.from(r.audio.wavBase64, "base64");
      wav[8] = 0;
      r.audio.wavBase64 = wav.toString("base64");
    }, /invalid RIFF\/WAVE/);
    expectInvalid((r) => {
      const wav = Buffer.from(r.audio.wavBase64, "base64");
      wav.write("xxxx", 36, "ascii");
      r.audio.wavBase64 = wav.toString("base64");
    }, /no data chunk/);
    {
      const mutated = clone(result) as any;
      const original = Buffer.from(mutated.audio.wavBase64, "base64");
      const payload = original.subarray(44, 44 + original.readUInt32LE(40));
      const extra = Buffer.concat([
        Buffer.from("LIST", "ascii"),
        Buffer.from([4, 0, 0, 0]),
        Buffer.from("junk", "ascii"),
      ]);
      const header = Buffer.from(original.subarray(0, 36));
      header.writeUInt32LE(header.readUInt32LE(4) + extra.length, 4);
      const dataHeader = Buffer.alloc(8);
      dataHeader.write("data", 0, "ascii");
      dataHeader.writeUInt32LE(payload.length, 4);
      const withExtra = Buffer.concat([header, extra, dataHeader, payload]);
      mutated.audio.wavBase64 = withExtra.toString("base64");
      expect(() => oracleResultToTraceData(mutated, request)).not.toThrow();
    }
    expectInvalid((r) => {
      const wav = Buffer.from(r.audio.wavBase64, "base64");
      r.audio.wavBase64 = wav.subarray(0, wav.length - 4).toString("base64");
    }, /WAV truncated/);
  });

  it("ключ кэша детерминирован, учитывает ROM/кадры/ввод/снимки и пин оракула", () => {
    const request = makeRequest();
    const key = buildOracleTraceCacheKey(request);
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(buildOracleTraceCacheKey(clone(request))).toBe(key);
    expect(buildOracleTraceCacheKey({ ...request, frames: 4 })).not.toBe(key);
    expect(buildOracleTraceCacheKey({ ...request, romSha256: "0".repeat(64) })).not.toBe(key);
    expect(buildOracleTraceCacheKey({ ...request, snapshotFrames: [1] })).not.toBe(key);
    expect(
      buildOracleTraceCacheKey({
        ...request,
        input: parseOracleInputScript(
          { schemaVersion: 1, events: [{ frame: 0, buttons: ["up", "b"] }, { frame: 2, buttons: [] }] },
          request.frames,
        ),
      }),
    ).toBe(key);
  });

  it("валидирует и сериализует кэш эталонной трассы, отклоняет подмену", async () => {
    const request = makeRequest();
    const trace = makeOracleTraceData(request);
    const entry: OracleTraceCacheEntry = {
      schemaVersion: ORACLE_TRACE_CACHE_SCHEMA_VERSION,
      format: ORACLE_TRACE_CACHE_FORMAT,
      cacheKey: buildOracleTraceCacheKey(request),
      request,
      result: trace,
    };
    expect(validateOracleTraceCache(entry)).toEqual({ success: true, trace: entry });
    const json = `${JSON.stringify(entry, null, 2)}\n`;
    expect(parseOracleTraceCacheJson(json)).toEqual(entry);
    expect(parseOracleTraceCache(JSON.parse(json))).toEqual(entry);
    expect(() => parseOracleTraceCacheJson("{broken")).toThrow(OracleTraceCacheValidationError);

    const expectInvalid = (mutated: unknown, pattern: RegExp): void => {
      const result = validateOracleTraceCache(mutated);
      expect(result.success).toBe(false);
      if (!result.success) expect(result.errors.join("; ")).toMatch(pattern);
      expect(() => parseOracleTraceCache(mutated)).toThrow(OracleTraceCacheValidationError);
    };
    expectInvalid({ ...entry, schemaVersion: 2 }, /schemaVersion/);
    expectInvalid({ ...entry, format: "other" }, /format/);
    expectInvalid({ ...entry, cacheKey: "0".repeat(64) }, /cacheKey/);
    expectInvalid({ ...entry, extra: true }, /Unrecognized key|unrecognized/i);

    const wrongRom = clone(entry);
    wrongRom.request.romSha256 = "0".repeat(64);
    expectInvalid(wrongRom, /cacheKey|ROM sha256/);

    const wrongOraclePin = clone(entry);
    wrongOraclePin.result.oracle.wasmSha256 = "0".repeat(64);
    expectInvalid(wrongOraclePin, /oracle wasmSha256 .* != pinned/);

    const wrongOracleVersion = clone(entry);
    wrongOracleVersion.result.oracle.libraryVersion = "v9.9.9";
    expectInvalid(wrongOracleVersion, /oracle libraryVersion .* != pinned/);

    const badDigestCount = clone(entry);
    badDigestCount.result.frames.digests.pop();
    expectInvalid(badDigestCount, /expected 3 frame digest/);

    const badSnapshotData = clone(entry);
    const ramBytes = Buffer.from(badSnapshotData.result.snapshots[0].base64, "base64");
    ramBytes[0] ^= 0xff;
    badSnapshotData.result.snapshots[0].base64 = ramBytes.toString("base64");
    expectInvalid(badSnapshotData, /RAM sha256 mismatch/);

    const badAudioData = clone(entry);
    const pcmBytes = Buffer.from(badAudioData.result.audio.pcmBase64, "base64");
    pcmBytes[0] ^= 0xff;
    badAudioData.result.audio.pcmBase64 = pcmBytes.toString("base64");
    expectInvalid(badAudioData, /PCM sha256 mismatch/);

    const wrongSnapshotFrame = clone(entry);
    wrongSnapshotFrame.result.snapshots[0].frame = 1;
    wrongSnapshotFrame.result.snapshots[1].frame = 2;
    expectInvalid(wrongSnapshotFrame, /snapshot frames|expected snapshot frame/);

    const unsortedSound = clone(entry);
    unsortedSound.result.soundFrames.reverse();
    expectInvalid(unsortedSound, /strictly increasing/);

    const badInput = clone(entry);
    badInput.request.input.events = [{ frame: 5, buttons: ["up"] }];
    expectInvalid(badInput, /cacheKey|outside|readonly|frame/i);

    const tempDir = makeTempWorkspace();
    try {
      const file = path.join(tempDir, "entry.json");
      expect(await loadOracleTraceCache(file, entry.cacheKey)).toEqual({ status: "missing" });
      await saveOracleTraceCache(file, entry);
      expect(await loadOracleTraceCache(file, entry.cacheKey)).toEqual({ status: "hit", entry });
      const wrongKey = await loadOracleTraceCache(file, "0".repeat(64));
      expect(wrongKey.status).toBe("invalid");
      if (wrongKey.status === "invalid") expect(wrongKey.errors.join("; ")).toMatch(/cacheKey/);
      fs.writeFileSync(file, "{not json", "utf8");
      const broken = await loadOracleTraceCache(file, entry.cacheKey);
      expect(broken.status).toBe("invalid");
      if (broken.status === "invalid") expect(broken.errors.join("; ")).toMatch(/invalid JSON/);
      await expect(
        saveOracleTraceCache(path.join(tempDir, "bad.json"), { ...entry, schemaVersion: 2 } as never),
      ).rejects.toThrow(OracleTraceCacheValidationError);
    } finally {
      removeDirQuietly(tempDir);
    }
  });

  it("resolveOracleCacheDir держит кэш только внутри workspace/traces", async () => {
    const tempDir = makeTempWorkspace();
    try {
      const defaultDir = await resolveOracleCacheDir(undefined, tempDir);
      expect(defaultDir).toBe(path.join(tempDir, "traces", "oracle-cache"));
      expect(await resolveOracleCacheDir("traces/custom", tempDir)).toBe(path.join(tempDir, "traces", "custom"));
      await expect(resolveOracleCacheDir("extracted/cache", tempDir)).rejects.toThrow(/inside workspace\/traces/);
      await expect(resolveOracleCacheDir("../outside", tempDir)).rejects.toThrow(/inside workspace\/traces/);
      await expect(resolveOracleCacheDir(path.join(tempDir, "traces", "..", "escape"), tempDir)).rejects.toThrow(
        /inside workspace\/traces/,
      );
    } finally {
      removeDirQuietly(tempDir);
    }
  });

  it("diffAudioPcm по умолчанию использует документированные лимиты выравнивания", () => {
    const pcm = Buffer.alloc(16);
    pcm.writeInt16LE(100, 0);
    const diff = diffAudioPcm(pcm, pcm);
    expect(diff.alignment.maxLagSamples).toBeLessThanOrEqual(3);
    expect(diff.alignment.windowFrames).toBeLessThanOrEqual(DEFAULT_ALIGNMENT_WINDOW_FRAMES);
  });
});

describe("Этап 9.6: runDifferentialBench с внедрёнными зависимостями и кэшем", () => {
  it("строит отчёт (первый кадр, RAM-diff, звуковой diff), кэширует трассу и переиспользует её", async () => {
    const tempRoot = makeTempWorkspace();
    try {
      const rom = Uint8Array.from([1, 2, 3, 4]);
      const frames = 3;
      const snapshotFrames = [0, 2];
      const expectedRequest = makeRequest({
        frames,
        snapshotFrames,
        input: parseOracleInputScript({ schemaVersion: 1, events: [] }, frames),
      });
      let oracleCalls = 0;
      let emulatorCalls = 0;
      const expectedTrace = makeOracleTraceData(expectedRequest);
      const { emulatorResult } = buildFakeEmulatorScenario(expectedTrace);
      const options = {
        rom,
        frames,
        snapshotFrames,
        useCache: true,
      };
      const deps = {
        workspaceRoot: tempRoot,
        fetchOracleTrace: async (request: OracleTraceCacheRequest) => {
          oracleCalls++;
          return makeOracleTraceData(request);
        },
        runEmulator: (_rom: Uint8Array, emulatorOptions: EmulatorOptions) => {
          emulatorCalls++;
          expect(emulatorOptions.maxFrames).toBe(frames);
          expect(emulatorOptions.captureVdpFrames).toEqual([0, 1, 2]);
          expect(emulatorOptions.snapshots?.map((snapshot) => snapshot.atFrame)).toEqual([1, 3]);
          expect(emulatorOptions.exceptionMode).toBe("vector");
          expect(emulatorOptions.captureAudio).toBe(true);
          expect(emulatorOptions.hardwareTrace).toBeDefined();
          return emulatorResult;
        },
      };

      const first = await runDifferentialBench(options, deps);
      expect(oracleCalls).toBe(1);
      expect(emulatorCalls).toBe(1);
      expect(first.schemaVersion).toBe(DIFFERENTIAL_BENCH_SCHEMA_VERSION);
      expect(first.format).toBe(DIFFERENTIAL_BENCH_FORMAT);
      expect(first.rom).toEqual({ size: rom.length, sha256: sha256(rom) });
      expect(first.config).toMatchObject({
        frames,
        region: "ntsc",
        snapshotFrames,
        audioSampleRate: 44100,
        inputEvents: 0,
      });
      expect(first.frames.requested).toBe(3);
      expect(first.frames.compared).toBe(3);
      expect(first.frames.matched).toBe(2);
      expect(first.frames.firstDivergence?.frame).toBe(1);
      expect(first.frames.firstDivergence?.emulator?.sha256).toBe(sha256(Buffer.from("different-emulator-frame-1")));
      expect(first.ram.snapshots).toHaveLength(2);
      expect(first.ram.snapshots[0]).toMatchObject({ frame: 0, status: "compared", differingBytes: 0 });
      expect(first.ram.snapshots[1]).toMatchObject({
        frame: 2,
        status: "compared",
        sizeMatch: true,
        differingBytes: 3,
        firstDifference: 3,
        ranges: [
          { offset: 3, length: 2 },
          { offset: 9, length: 1 },
        ],
        rangesTruncated: false,
      });
      expect(first.ram.firstDivergentFrame).toBe(2);
      expect(first.ram.totalDifferingBytes).toBe(3);
      expect(first.audio.equal).toBe(false);
      expect(first.audio.firstDivergingFrame).toBe(1);
      expect(first.audio.frames.map((entry) => entry.match)).toEqual([true, false, true]);
      expect(first.audio.frames[0]).toMatchObject({ match: true });
      expect(first.audio.pcm.comparedFrames).toBe(12);
      expect(first.audio.pcm.differingSampleFrames).toBeGreaterThan(0);
      expect(first.audio.pcm.maxAbsDelta).toBeGreaterThan(0);
      expect(first.cache.enabled).toBe(true);
      expect(first.cache.hit).toBe(false);
      expect(first.cache.written).toBe(true);
      expect(first.cache.key).toMatch(/^[0-9a-f]{64}$/);
      expect(first.cache.file).toBe(`traces/oracle-cache/${first.cache.key}.json`);
      const cachePath = path.join(tempRoot, first.cache.file!);
      expect(fs.existsSync(cachePath)).toBe(true);
      const cachedEntry = parseOracleTraceCacheJson(fs.readFileSync(cachePath, "utf8"));
      expect(cachedEntry.cacheKey).toBe(first.cache.key);

      // Валидация отчёта, round-trip JSON, негативы схемы.
      expect(validateDifferentialReport(first)).toEqual({ success: true, report: first });
      expect(parseDifferentialReportJson(JSON.stringify(first))).toEqual(first);
      expect(parseDifferentialReport(clone(first))).toEqual(first);
      expect(() => parseDifferentialReportJson("{bad")).toThrow(DifferentialReportValidationError);
      const expectInvalidReport = (mutated: unknown, pattern: RegExp): void => {
        const result = validateDifferentialReport(mutated);
        expect(result.success).toBe(false);
        if (!result.success) expect(result.errors.join("; ")).toMatch(pattern);
        expect(() => parseDifferentialReport(mutated)).toThrow(DifferentialReportValidationError);
      };
      expectInvalidReport({ ...first, schemaVersion: 2 }, /schemaVersion/);
      expectInvalidReport({ ...first, format: "other" }, /format/);
      const missingFrameEntry = clone(first) as DifferentialBenchReport;
      missingFrameEntry.frames.entries.pop();
      expectInvalidReport(missingFrameEntry, /expected 3 frame entries/);
      const missingAudioEntry = clone(first) as DifferentialBenchReport;
      missingAudioEntry.audio.frames.pop();
      expectInvalidReport(missingAudioEntry, /expected 3 audio frame entries/);
      const missingRam = clone(first) as DifferentialBenchReport;
      missingRam.ram.snapshots.pop();
      expectInvalidReport(missingRam, /expected 2 RAM snapshots/);
      const badCacheKey = clone(first) as DifferentialBenchReport;
      badCacheKey.cache.key = "not-a-sha";
      expectInvalidReport(badCacheKey, /cache\.key/);
      const wrongCompared = clone(first) as DifferentialBenchReport;
      wrongCompared.frames.compared += 1;
      expectInvalidReport(wrongCompared, /compared .* != counted/);
      const wrongMatched = clone(first) as DifferentialBenchReport;
      wrongMatched.frames.matched += 1;
      expectInvalidReport(wrongMatched, /matched .* != counted/);
      const wrongDivergence = clone(first) as DifferentialBenchReport;
      wrongDivergence.frames.firstDivergence = null;
      expectInvalidReport(wrongDivergence, /firstDivergence/);
      const swappedFrames = clone(first) as DifferentialBenchReport;
      [swappedFrames.frames.entries[0], swappedFrames.frames.entries[1]] = [
        swappedFrames.frames.entries[1],
        swappedFrames.frames.entries[0],
      ];
      expectInvalidReport(swappedFrames, /expected frame 0|firstDivergence/);
      const wrongRamFrame = clone(first) as DifferentialBenchReport;
      wrongRamFrame.ram.snapshots[1].frame = 1;
      expectInvalidReport(wrongRamFrame, /RAM snapshot frame|ram\.firstDivergentFrame/);
      const wrongRamBytes = clone(first) as DifferentialBenchReport;
      wrongRamBytes.ram.totalDifferingBytes += 1;
      expectInvalidReport(wrongRamBytes, /totalDifferingBytes/);
      const wrongRamDivergent = clone(first) as DifferentialBenchReport;
      wrongRamDivergent.ram.firstDivergentFrame = null;
      expectInvalidReport(wrongRamDivergent, /ram\.firstDivergentFrame/);
      const swappedAudioFrames = clone(first) as DifferentialBenchReport;
      [swappedAudioFrames.audio.frames[0], swappedAudioFrames.audio.frames[1]] = [
        swappedAudioFrames.audio.frames[1],
        swappedAudioFrames.audio.frames[0],
      ];
      expectInvalidReport(swappedAudioFrames, /expected audio frame 0/);
      const wrongAudioDivergence = clone(first) as DifferentialBenchReport;
      wrongAudioDivergence.audio.firstDivergingFrame = null;
      expectInvalidReport(wrongAudioDivergence, /audio\.firstDivergingFrame/);
      const wrongAudioEqual = clone(first) as DifferentialBenchReport;
      wrongAudioEqual.audio.equal = true;
      expectInvalidReport(wrongAudioEqual, /audio\.equal/);
      const wrongCacheFlags = clone(first) as DifferentialBenchReport;
      wrongCacheFlags.cache.hit = true;
      wrongCacheFlags.cache.written = true;
      expectInvalidReport(wrongCacheFlags, /both be true/);
      const disabledCacheHit = clone(first) as DifferentialBenchReport;
      disabledCacheHit.cache.enabled = false;
      disabledCacheHit.cache.hit = true;
      expectInvalidReport(disabledCacheHit, /disabled cache/);
      const enabledCacheWithoutFile = clone(first) as DifferentialBenchReport;
      delete enabledCacheWithoutFile.cache.file;
      expectInvalidReport(enabledCacheWithoutFile, /enabled cache requires a cache file/);

      // Второй запуск — попадание в кэш, оракул не вызывается; данные совпадают.
      const second = await runDifferentialBench(options, deps);
      expect(oracleCalls).toBe(1);
      expect(emulatorCalls).toBe(2);
      expect(second.cache).toMatchObject({ enabled: true, hit: true, written: false, key: first.cache.key });
      expect(second.frames).toEqual(first.frames);
      expect(second.ram).toEqual(first.ram);
      expect(second.audio).toEqual(first.audio);
      expect(second.emulator).toEqual(first.emulator);

      // Испорченный файл кэша — предупреждение и повторный запуск оракула.
      fs.writeFileSync(cachePath, "{broken", "utf8");
      const third = await runDifferentialBench(options, deps);
      expect(oracleCalls).toBe(2);
      expect(third.cache).toMatchObject({ enabled: true, hit: false, written: true, key: first.cache.key });
      expect(third.warnings.join("\n")).toMatch(/Oracle cache entry .* is invalid/);
      expect(third.frames).toEqual(first.frames);
      expect(third.ram).toEqual(first.ram);
      expect(third.audio).toEqual(first.audio);

      // useCache:false не читает и не пишет кэш.
      const noCacheRoot = makeTempWorkspace();
      try {
        const noCache = await runDifferentialBench({ ...options, useCache: false }, { ...deps, workspaceRoot: noCacheRoot });
        expect(oracleCalls).toBe(3);
        expect(noCache.cache.enabled).toBe(false);
        expect(noCache.cache.hit).toBe(false);
        expect(noCache.cache.written).toBe(false);
        expect(noCache.cache.file).toBeUndefined();
        expect(fs.existsSync(path.join(noCacheRoot, "traces"))).toBe(false);
        expect(noCache.frames).toEqual(first.frames);
      } finally {
        removeDirQuietly(noCacheRoot);
      }
    } finally {
      removeDirQuietly(tempRoot);
    }
  });

  it("передаёт ввод RetroPad в эмулятор, предупреждает о неподдерживаемых кнопках и валидирует опции", async () => {
    const tempRoot = makeTempWorkspace();
    try {
      const rom = Uint8Array.from([9, 8, 7]);
      const frames = 3;
      const input = {
        schemaVersion: 1,
        events: [
          { frame: 0, buttons: ["up", "start", "x"] },
          { frame: 2, buttons: [] },
        ],
      };
      const expectedRequest = makeRequest({
        frames,
        snapshotFrames: [2],
        romSha256: sha256(rom),
        input: parseOracleInputScript(input, frames),
      });
      const trace = makeOracleTraceData(expectedRequest);
      const { emulatorResult } = buildFakeEmulatorScenario(trace);
      let capturedOptions: EmulatorOptions | undefined;
      const report = await runDifferentialBench(
        { rom, frames, input, useCache: false },
        {
          workspaceRoot: tempRoot,
          fetchOracleTrace: async (request) => makeOracleTraceData(request),
          runEmulator: (_rom, emulatorOptions) => {
            capturedOptions = emulatorOptions;
            return emulatorResult;
          },
        },
      );
      expect(capturedOptions?.inputFrames).toEqual([
        { controller1: { inputMask: 0x0081, type: "3-button" } },
        { controller1: { inputMask: 0x0081, type: "3-button" } },
        { controller1: { inputMask: 0, type: "3-button" } },
      ]);
      expect(report.config.inputEvents).toBe(2);
      expect(report.warnings.join("\n")).toMatch(/\bx\b/);
      expect(report.warnings.join("\n")).toMatch(/3-button controller/);
      expect(report.config.snapshotFrames).toEqual([2]);

      const noopDeps = {
        workspaceRoot: tempRoot,
        fetchOracleTrace: async () => {
          throw new Error("oracle must not be called for invalid options");
        },
        runEmulator: () => {
          throw new Error("emulator must not be called for invalid options");
        },
      };
      await expect(runDifferentialBench({ rom: new Uint8Array(0), frames: 1 }, noopDeps)).rejects.toThrow(/non-empty/);
      await expect(runDifferentialBench({ rom, frames: 0 }, noopDeps)).rejects.toThrow(/1\.\.100000/);
      await expect(runDifferentialBench({ rom, frames: 1.5 }, noopDeps)).rejects.toThrow(/1\.\.100000/);
      await expect(runDifferentialBench({ rom, frames: 2, snapshotFrames: [2] }, noopDeps)).rejects.toThrow(
        /outside 0\.\.1/,
      );
      await expect(runDifferentialBench({ rom, frames: 2, region: "bad" as never }, noopDeps)).rejects.toThrow(
        /region/,
      );
      await expect(runDifferentialBench({ rom, frames: 2, maxAudioLagSamples: -1 }, noopDeps)).rejects.toThrow(
        /maxAudioLagSamples/,
      );
      await expect(runDifferentialBench({ rom, frames: 2, alignmentWindowFrames: 0 }, noopDeps)).rejects.toThrow(
        /alignmentWindowFrames/,
      );
      await expect(runDifferentialBench({ rom, frames: 2, maxRamDiffRanges: 0 }, noopDeps)).rejects.toThrow(
        /maxRamDiffRanges/,
      );
      await expect(runDifferentialBench({ rom, frames: 2, cacheDir: "extracted/cache" }, noopDeps)).rejects.toThrow(
        /inside workspace\/traces/,
      );
      await expect(
        runDifferentialBench({ rom, frames: 2, useCache: false, cacheDir: "extracted/cache" }, noopDeps),
      ).rejects.toThrow(/inside workspace\/traces/);
      await expect(
        runDifferentialBench({ rom, frames: 2, maxSteps: MAX_DIFFERENTIAL_STEPS + 1 }, noopDeps),
      ).rejects.toThrow(/maxSteps must be an integer in 1\.\.50000000/);
      await expect(
        runDifferentialBench(
          { rom, frames: 2, input: { schemaVersion: 1, events: [{ frame: 0, buttons: ["turbo"] }] } },
          noopDeps,
        ),
      ).rejects.toThrow();
      await expect(
        runDifferentialBench(
          { rom, frames: 2, input: { schemaVersion: 1, events: [{ frame: 2, buttons: ["a"] }] } },
          noopDeps,
        ),
      ).rejects.toThrow(/outside 0\.\.1/);
    } finally {
      removeDirQuietly(tempRoot);
    }
  });

  it("нулевой промежуточный PCM-чанк эмулятора не сдвигает покадровое сопоставление", async () => {
    const tempRoot = makeTempWorkspace();
    try {
      const rom = Uint8Array.from([5, 6, 7]);
      const frames = 3;
      const request = makeRequest({
        frames,
        snapshotFrames: [2],
        romSha256: sha256(rom),
        input: parseOracleInputScript({ schemaVersion: 1, events: [] }, frames),
      });
      const trace = makeOracleTraceData(request);
      const { emulatorResult } = buildFakeEmulatorScenario(trace);
      (emulatorResult as unknown as { hardwareTrace: unknown }).hardwareTrace = {
        soundDeltas: [
          { frame: 0, audio: { generatedDelta: 0, capturedDelta: 0, pcmFrames: 0, pcmBytes: 0 } },
          {
            frame: 1,
            audio: {
              generatedDelta: 4,
              capturedDelta: 4,
              pcmFrames: 4,
              pcmBytes: 16,
              pcmSha256: trace.soundFrames[0].pcmSha256,
            },
          },
          { frame: 2, audio: { generatedDelta: 0, capturedDelta: 0, pcmFrames: 0, pcmBytes: 0 } },
          {
            frame: 3,
            audio: {
              generatedDelta: 4,
              capturedDelta: 4,
              pcmFrames: 4,
              pcmBytes: 16,
              pcmSha256: trace.soundFrames[2].pcmSha256,
            },
          },
        ],
      };
      const report = await runDifferentialBench(
        { rom, frames, snapshotFrames: [2], useCache: false },
        {
          workspaceRoot: tempRoot,
          fetchOracleTrace: async () => trace,
          runEmulator: () => emulatorResult,
        },
      );
      expect(validateDifferentialReport(report).success).toBe(true);
      expect(report.audio.frames.map((entry) => entry.match)).toEqual([true, false, true]);
      expect(report.audio.firstDivergingFrame).toBe(1);
      expect(report.audio.frames[1].emulator).toBeNull();
      expect(report.audio.frames[2].emulator?.pcmSha256).toBe(trace.soundFrames[2].pcmSha256);
    } finally {
      removeDirQuietly(tempRoot);
    }
  });

  it("отмечает отсутствие RAM-снимка/аудио/hardwareTrace эмулятора (missing-emulator)", async () => {
    const tempRoot = makeTempWorkspace();
    try {
      const rom = Uint8Array.from([7, 7]);
      const frames = 2;
      const snapshotFrames = [0, 1];
      const request = makeRequest({
        frames,
        snapshotFrames,
        romSha256: sha256(rom),
        input: parseOracleInputScript({ schemaVersion: 1, events: [] }, frames),
      });
      const trace = makeOracleTraceData(request);
      const { emulatorResult } = buildFakeEmulatorScenario(trace);
      const stripped = {
        ...emulatorResult,
        snapshots: emulatorResult.snapshots.filter((snapshot) => snapshot.label === "frame_0"),
      } as EmulatorResult;
      delete (stripped as unknown as { audio?: unknown }).audio;
      delete (stripped as unknown as { hardwareTrace?: unknown }).hardwareTrace;
      const report = await runDifferentialBench(
        { rom, frames, snapshotFrames, useCache: false },
        {
          workspaceRoot: tempRoot,
          fetchOracleTrace: async () => trace,
          runEmulator: () => stripped,
        },
      );
      expect(validateDifferentialReport(report).success).toBe(true);
      expect(report.ram.snapshots[0]).toMatchObject({ frame: 0, status: "compared", emulator: expect.anything() });
      expect(report.ram.snapshots[1]).toEqual({
        frame: 1,
        status: "missing-emulator",
        oracle: {
          size: trace.snapshots[1].size,
          sha256: trace.snapshots[1].sha256,
        },
        emulator: null,
        sizeMatch: false,
        differingBytes: 0,
        firstDifference: null,
        ranges: [],
        rangesTruncated: false,
      });
      expect(report.ram.firstDivergentFrame).toBe(1);
      expect(report.ram.totalDifferingBytes).toBe(0);
      expect(report.audio.emulator).toMatchObject({ frames: 0, bytes: 0 });
      expect(report.audio.frames.every((entry) => entry.emulator === null && !entry.match)).toBe(true);
      expect(report.audio.firstDivergingFrame).toBe(0);
      expect(report.audio.pcm.comparedFrames).toBe(0);
      expect(report.audio.pcm.alignment.windowFrames).toBe(0);
    } finally {
      removeDirQuietly(tempRoot);
    }
  });

  it("отклоняет файл кэша-симлинк, ведущий за пределы workspace/traces", async () => {
    const tempRoot = makeTempWorkspace();
    try {
      const rom = Uint8Array.from([1, 3, 5]);
      const frames = 2;
      const request = makeRequest({
        frames,
        snapshotFrames: [1],
        romSha256: sha256(rom),
        input: parseOracleInputScript({ schemaVersion: 1, events: [] }, frames),
      });
      const trace = makeOracleTraceData(request);
      const { emulatorResult } = buildFakeEmulatorScenario(trace);
      let oracleCalls = 0;
      const deps = {
        workspaceRoot: tempRoot,
        fetchOracleTrace: async () => {
          oracleCalls++;
          return makeOracleTraceData(request);
        },
        runEmulator: () => emulatorResult,
      };
      const first = await runDifferentialBench({ rom, frames, snapshotFrames: [1] }, deps);
      expect(first.cache.written).toBe(true);
      const cachePath = path.join(tempRoot, first.cache.file!);
      const outsidePath = path.join(tempRoot, "outside-cache.json");
      fs.renameSync(cachePath, outsidePath);
      try {
        fs.symlinkSync(outsidePath, cachePath, "file");
      } catch {
        // Windows без прав на symlink: лексическая/realpath-защита каталога уже покрыта выше.
        return;
      }
      await expect(runDifferentialBench({ rom, frames, snapshotFrames: [1] }, deps)).rejects.toThrow(
        /cache file escapes workspace\/traces via symlink/,
      );
      expect(oracleCalls).toBe(1);
    } finally {
      removeDirQuietly(tempRoot);
    }
  });
});

function buildLoopRom(): Buffer {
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
  // move.w #$2700,sr; addq.b #1,(0xFF0000).L; bra.s -8
  Buffer.from("46fc270052b900ff000060f8", "hex").copy(rom, 0x200);
  let checksum = 0;
  for (let offset = 0x200; offset + 1 < rom.length; offset += 2) checksum = (checksum + rom.readUInt16BE(offset)) & 0xffff;
  rom.writeUInt16BE(checksum, 0x18e);
  return rom;
}

describe.skipIf(!duneAvailable)("Этап 9.6: дифференциальный стенд с реальным оракулом (Dune)", () => {
  it("Dune: сравнивает кадры/RAM/звук, валидно и детерминированно, кэш переиспользуется", async () => {
    const tempRoot = makeTempWorkspace();
    try {
      const rom = fs.readFileSync(DUNE_PATH);
      const options = { rom, frames: 6, snapshotFrames: [0, 2, 5] };
      const first = await runDifferentialBench(options, { workspaceRoot: tempRoot });
      expect(validateDifferentialReport(first).success).toBe(true);
      expect(first.frames.requested).toBe(6);
      expect(first.frames.entries).toHaveLength(6);
      expect(first.frames.compared).toBe(6);
      expect(first.frames.matched).toBe(5);
      expect(first.frames.firstDivergence?.frame).toBe(0);
      expect(first.frames.firstDivergence?.oracle).toMatchObject({ width: 256, height: 192 });
      expect(first.frames.firstDivergence?.emulator).toMatchObject({ width: 320, height: 224 });
      expect(first.ram.snapshots.map((snapshot) => snapshot.frame)).toEqual([0, 2, 5]);
      expect(first.ram.snapshots.every((snapshot) => snapshot.status === "compared")).toBe(true);
      expect(first.ram.snapshots[0].differingBytes).toBe(0);
      expect(first.ram.firstDivergentFrame).toBe(2);
      expect(first.audio.frames).toHaveLength(6);
      expect(first.audio.firstDivergingFrame).toBe(0);
      expect(first.audio.pcm.comparedFrames).toBeGreaterThan(0);
      expect(first.audio.pcm.rmsOracle).toBeGreaterThan(0);
      expect(first.cache).toMatchObject({ enabled: true, hit: false, written: true });
      expect(first.cache.file).toMatch(/^traces\/oracle-cache\/[0-9a-f]{64}\.json$/);
      expect(fs.existsSync(path.join(tempRoot, first.cache.file!))).toBe(true);

      const second = await runDifferentialBench(options, { workspaceRoot: tempRoot });
      expect(second.cache).toMatchObject({ enabled: true, hit: true, written: false, key: first.cache.key });
      expect(second.frames).toEqual(first.frames);
      expect(second.ram).toEqual(first.ram);
      expect(second.audio).toEqual(first.audio);
      expect(second.emulator).toEqual(first.emulator);

      const fresh = await runDifferentialBench({ ...options, useCache: false }, { workspaceRoot: tempRoot });
      expect(fresh.cache).toMatchObject({ enabled: false, hit: false, written: false });
      expect(fresh.cache.file).toBeUndefined();
      expect(fresh.frames).toEqual(first.frames);
      expect(fresh.ram).toEqual(first.ram);
      expect(fresh.audio).toEqual(first.audio);
      expect(fresh.emulator).toEqual(first.emulator);
    } finally {
      removeDirQuietly(tempRoot);
    }
  }, 60000);
});

describe.skipIf(!oracleAvailable)("Этап 9.6: CLI diff-bench с реальным оракулом", () => {
  it("CLI diff-bench запускает синтетический ROM, печатает сводку и сохраняет JSON", () => {
    const ws = makeTmpWorkspace();
    try {
      fs.writeFileSync(ws.romPath, buildLoopRom());
      const run = spawnSync(
        process.execPath,
        [
          distEntry,
          "diff-bench",
          ws.romPath,
          "2",
          "--snapshot",
          "0",
          "--no-cache",
          "--output",
          "extracted/test/diff-report.json",
        ],
        {
          cwd: repoRoot,
          encoding: "utf-8",
          env: { ...process.env, WORKSPACE_PATH: ws.root },
        },
      );
      expect(run.status, run.stderr).toBe(0);
      expect(run.stdout).toContain("Differential bench: ai-gen-reverser vs Genesis Plus GX");
      expect(run.stdout).toContain("Frames: 2 requested, 2 compared");
      expect(run.stdout).toContain("First diverging frame:");
      expect(run.stdout).toContain("RAM diff: 1 snapshot(s)");
      expect(run.stdout).toContain("Snapshot frame 0:");
      expect(run.stdout).toContain("Audio:");
      expect(run.stdout).toContain("PCM diff:");
      expect(run.stdout).toContain("Oracle cache: disabled");
      expect(run.stdout).toContain("Differential report saved: workspace/extracted/test/diff-report.json");
      const outputPath = path.join(ws.root, "extracted", "test", "diff-report.json");
      expect(fs.existsSync(outputPath)).toBe(true);
      const report = parseDifferentialReportJson(fs.readFileSync(outputPath, "utf8"));
      expect(report.config).toMatchObject({ frames: 2, snapshotFrames: [0], region: "ntsc" });
      expect(report.cache.enabled).toBe(false);
      expect(report.frames.entries).toHaveLength(2);
      expect(fs.existsSync(path.join(ws.root, "traces"))).toBe(false);
    } finally {
      ws.cleanup();
    }
  }, 60000);

  it("CLI diff-bench с --cache-dir внутри workspace/traces пишет кэш и переиспользует его", () => {
    const ws = makeTmpWorkspace();
    try {
      fs.writeFileSync(ws.romPath, buildLoopRom());
      const args = [
        distEntry,
        "diff-bench",
        ws.romPath,
        "1",
        "--snapshot",
        "0",
        "--cache-dir",
        "traces/custom",
        "--output",
        "extracted/test/diff-cache.json",
      ];
      const env = { ...process.env, WORKSPACE_PATH: ws.root };
      const first = spawnSync(process.execPath, args, { cwd: repoRoot, encoding: "utf-8", env });
      expect(first.status, first.stderr).toBe(0);
      expect(first.stdout).toContain("Oracle cache: miss (written) traces/custom/");
      expect(fs.existsSync(path.join(ws.root, "traces", "custom"))).toBe(true);
      const files = fs.readdirSync(path.join(ws.root, "traces", "custom"));
      expect(files).toHaveLength(1);
      expect(files[0]).toMatch(/^[0-9a-f]{64}\.json$/);

      const second = spawnSync(process.execPath, args, { cwd: repoRoot, encoding: "utf-8", env });
      expect(second.status, second.stderr).toBe(0);
      expect(second.stdout).toContain("Oracle cache: hit traces/custom/");
      const report = parseDifferentialReportJson(
        fs.readFileSync(path.join(ws.root, "extracted", "test", "diff-cache.json"), "utf8"),
      );
      expect(report.cache).toMatchObject({
        enabled: true,
        hit: true,
        written: false,
        file: `traces/custom/${files[0]}`,
      });
    } finally {
      ws.cleanup();
    }
  }, 60000);
});

describe("Этап 9.6: CLI diff-bench — валидация аргументов", () => {
  it("без ROM печатает Usage и завершается кодом 1", () => {
    const run = spawnSync(process.execPath, [distEntry, "diff-bench"], { cwd: repoRoot, encoding: "utf-8" });
    expect(run.status).toBe(1);
    expect(`${run.stdout}${run.stderr}`).toContain(
      "Usage: diff-bench <rom-path> [frames] [--input file] [--snapshot a,b]",
    );
  });

  it("отклоняет неверные frames/опции и output вне extracted до запуска оракула", () => {
    const ws = makeTmpWorkspace();
    try {
      fs.writeFileSync(ws.romPath, buildFixtureRom());
      const env = { ...process.env, WORKSPACE_PATH: ws.root };
      const badFrames = spawnSync(process.execPath, [distEntry, "diff-bench", ws.romPath, "0"], {
        cwd: repoRoot,
        encoding: "utf-8",
        env,
      });
      expect(badFrames.status).toBe(1);
      expect(`${badFrames.stdout}${badFrames.stderr}`).toMatch(/frames must be an integer in 1\.\.600/);

      const unknownOption = spawnSync(process.execPath, [distEntry, "diff-bench", ws.romPath, "1", "--nope"], {
        cwd: repoRoot,
        encoding: "utf-8",
        env,
      });
      expect(unknownOption.status).toBe(1);
      expect(`${unknownOption.stdout}${unknownOption.stderr}`).toMatch(/unknown option --nope/);

      const badSnapshot = spawnSync(
        process.execPath,
        [distEntry, "diff-bench", ws.romPath, "1", "--snapshot", "-1"],
        { cwd: repoRoot, encoding: "utf-8", env },
      );
      expect(badSnapshot.status).toBe(1);
      expect(`${badSnapshot.stdout}${badSnapshot.stderr}`).toMatch(/--snapshot expects non-negative integer frames/);

      const badOutput = spawnSync(
        process.execPath,
        [distEntry, "diff-bench", ws.romPath, "1", "--output", "outside/report.json"],
        { cwd: repoRoot, encoding: "utf-8", env },
      );
      expect(badOutput.status).toBe(1);
      expect(`${badOutput.stdout}${badOutput.stderr}`).toMatch(/outputPath must be inside workspace\/extracted/);

      const badRegion = spawnSync(
        process.execPath,
        [distEntry, "diff-bench", ws.romPath, "1", "--region", "mars"],
        { cwd: repoRoot, encoding: "utf-8", env },
      );
      expect(badRegion.status).toBe(1);
      expect(`${badRegion.stdout}${badRegion.stderr}`).toMatch(/--region must be 'ntsc' or 'pal'/);

      const badMaxSteps = spawnSync(
        process.execPath,
        [distEntry, "diff-bench", ws.romPath, "1", "--max-steps", "50000001"],
        { cwd: repoRoot, encoding: "utf-8", env },
      );
      expect(badMaxSteps.status).toBe(1);
      expect(`${badMaxSteps.stdout}${badMaxSteps.stderr}`).toMatch(/--max-steps must be an integer in 1\.\.50000000/);

      const badCacheDir = spawnSync(
        process.execPath,
        [distEntry, "diff-bench", ws.romPath, "1", "--cache-dir", "extracted/cache"],
        { cwd: repoRoot, encoding: "utf-8", env },
      );
      expect(badCacheDir.status).toBe(1);
      expect(`${badCacheDir.stdout}${badCacheDir.stderr}`).toMatch(/cacheDir must be inside workspace\/traces/);

      const badOutputExt = spawnSync(
        process.execPath,
        [distEntry, "diff-bench", ws.romPath, "1", "--output", "extracted/report.txt"],
        { cwd: repoRoot, encoding: "utf-8", env },
      );
      expect(badOutputExt.status).toBe(1);
      expect(`${badOutputExt.stdout}${badOutputExt.stderr}`).toMatch(/--output must end with \.json/);

      const inputPath = path.join(ws.root, "bad-input.json");
      fs.writeFileSync(inputPath, "{broken", "utf8");
      const badInput = spawnSync(
        process.execPath,
        [distEntry, "diff-bench", ws.romPath, "1", "--input", inputPath],
        { cwd: repoRoot, encoding: "utf-8", env },
      );
      expect(badInput.status).toBe(1);
      expect(`${badInput.stdout}${badInput.stderr}`).toMatch(/failed to parse --input JSON/);

      const snapshotOutOfRange = spawnSync(
        process.execPath,
        [distEntry, "diff-bench", ws.romPath, "1", "--snapshot", "1"],
        { cwd: repoRoot, encoding: "utf-8", env },
      );
      expect(snapshotOutOfRange.status).toBe(1);
      expect(`${snapshotOutOfRange.stdout}${snapshotOutOfRange.stderr}`).toMatch(/snapshot frame 1 is outside 0\.\.0/);

      const tooManyFrames = spawnSync(process.execPath, [distEntry, "diff-bench", ws.romPath, "601"], {
        cwd: repoRoot,
        encoding: "utf-8",
        env,
      });
      expect(tooManyFrames.status).toBe(1);
      expect(`${tooManyFrames.stdout}${tooManyFrames.stderr}`).toMatch(/frames must be an integer in 1\.\.600/);
    } finally {
      ws.cleanup();
    }
  });
});
