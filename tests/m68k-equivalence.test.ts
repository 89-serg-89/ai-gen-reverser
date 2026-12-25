import { describe, expect, it, beforeEach, afterEach } from "vitest";
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { spawnSync } from "child_process";
import ts from "typescript";
import { compileLinkedCore } from "@ai-gen-reverser/extractor/core/m68k-linked-core.js";
import { loadM68kWasmModule } from "@ai-gen-reverser/extractor/core/m68k-wasm-backend.js";
import {
  createM68kHleCoreFromModule,
  createM68kHleCoreFromWasm,
  runM68kHle,
  type M68kHleCore,
  type M68kHleCoreState,
} from "@ai-gen-reverser/extractor/core/m68k-hle-runtime.js";
import {
  EquivalenceBenchError,
  EquivalenceReportValidationError,
  MAX_EQUIVALENCE_FRAMES,
  buildEquivalenceFuzzInput,
  computeEquivalenceReportHash,
  parseEquivalenceReport,
  parseEquivalenceReportJson,
  runEquivalenceBench,
  stringifyEquivalenceReport,
  validateEquivalenceReport,
  type EquivalenceBenchReport,
} from "@ai-gen-reverser/extractor/oracle/differential-equivalence.js";
import { isOracleAvailable, type OracleRunResult } from "@ai-gen-reverser/extractor/oracle/headless-oracle.js";
import {
  oracleInputScriptSchema,
  buildOracleInputMaskTable,
  parseOracleInputScript,
  type OracleInputScript,
} from "@ai-gen-reverser/extractor/oracle/oracle-input.js";
import { retropadMaskToGenesisControllerByte } from "@ai-gen-reverser/extractor/oracle/differential-bench.js";
import { encodeWavPcm16 } from "@ai-gen-reverser/runtime/core/audio-synth.js";
import { buildFixtureRom, makeTmpWorkspace } from "./helpers/fixture-rom.js";

const repoRoot = process.cwd();
const distEntry = path.join(repoRoot, "dist", "index.js");
const oracleAvailable = isOracleAvailable();

function sha256(bytes: Uint8Array | string): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function putLong(rom: Buffer, offset: number, value: number): void {
  rom.writeUInt32BE(value >>> 0, offset);
}

function putWords(rom: Buffer, offset: number, words: number[]): void {
  for (let i = 0; i < words.length; i++) rom.writeUInt16BE(words[i] & 0xffff, offset + i * 2);
}

function baseRom(size = 0x1000): Buffer {
  const rom = Buffer.alloc(size);
  putLong(rom, 0, 0x00fffffc);
  putLong(rom, 4, 0x00000200);
  return rom;
}

interface LoadedTsCore {
  runM68kCore(memory: never, state: M68kHleCoreState, options?: { maxSteps?: number }): M68kHleCoreState;
}

function loadGeneratedTs(source: string): LoadedTsCore {
  const out = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, strict: true },
  });
  const exportsObject: Record<string, unknown> = {};
  const moduleObject = { exports: exportsObject };
  new Function("exports", "module", out.outputText)(exportsObject, moduleObject);
  return moduleObject.exports as unknown as LoadedTsCore;
}

function compileCores(rom: Buffer, options: Parameters<typeof compileLinkedCore>[1] = {}) {
  const compiled = compileLinkedCore(rom, options);
  const tsCore = createM68kHleCoreFromModule(loadGeneratedTs(compiled.typescript));
  const wasmCore = createM68kHleCoreFromWasm(loadM68kWasmModule(compiled.wasm));
  return { compiled, tsCore, wasmCore };
}

function loopFixtureRom(): Buffer {
  const rom = buildFixtureRom();
  rom.writeUInt16BE(0x60fe, 0x200);
  return rom;
}

function buildTrapRom(): Buffer {
  const rom = baseRom(0x800);
  // trap #2 (vector 34), illegal (vector 4), divu #0,d0 (vector 5), bra.s *
  putWords(rom, 0x200, [0x4e42, 0x4afc, 0x80fc, 0x0000, 0x60fe]);
  putLong(rom, 34 * 4, 0x00000340);
  putLong(rom, 4 * 4, 0x00000300);
  putLong(rom, 5 * 4, 0x00000320);
  // ILLEGAL/LINE векторы сохраняют PC инструкции: обработчик сдвигает сохранённый PC на 2.
  putWords(rom, 0x300, [0x54af, 0x0002, 0x5281, 0x4e73]); // addq.l #2,(2,a7); addq.l #1,d1; rte
  putWords(rom, 0x320, [0x5281, 0x4e73]); // addq.l #1,d1; rte
  putWords(rom, 0x340, [0x5281, 0x4e73]); // addq.l #1,d1; rte
  return rom;
}

function buildTrapvChkRom(): Buffer {
  const rom = baseRom(0x800);
  // move.w #2,ccr; trapv (vector 7); moveq #5,d0; moveq #3,d1; chk.w d1,d0 (vector 6); bra.s *
  putWords(rom, 0x200, [
    0x44fc, 0x0002,
    0x4e76,
    0x7005,
    0x7203,
    0x4181,
    0x60fe,
  ]);
  putLong(rom, 7 * 4, 0x00000300);
  putLong(rom, 6 * 4, 0x00000340);
  putWords(rom, 0x300, [0x5282, 0x4e73]); // addq.l #1,d2; rte
  putWords(rom, 0x340, [0x5283, 0x4e73]); // addq.l #1,d3; rte
  return rom;
}

function buildTraceRom(): Buffer {
  const rom = baseRom(0x800);
  // move.w #$A700,sr (S=1,T=1,маска 7); bra.s *
  putWords(rom, 0x200, [0x46fc, 0xa700, 0x60fe]);
  putLong(rom, 9 * 4, 0x00000300);
  putWords(rom, 0x300, [0x5282, 0x4e73]); // addq.l #1,d2; rte
  return rom;
}

function buildRamFallbackRom(): Buffer {
  const rom = baseRom(0x1000);
  putWords(rom, 0x200, [
    0x33fc, 0x5a80, 0x00ff, 0x0000, // move.w #$5A80,($00FF0000).l (addq.l #5,d0)
    0x33fc, 0x4e75, 0x00ff, 0x0002, // move.w #$4E75,($00FF0002).l (rts)
    0x4eb9, 0x00ff, 0x0000, // jsr ($00FF0000).l
    0x60fe, // bra.s *
  ]);
  return rom;
}

function buildSelfModifyingRom(): Buffer {
  const rom = baseRom(0x1000);
  putWords(rom, 0x200, [
    0x33fc, 0x5a80, 0x00ff, 0x0000, // patch RAM code: addq.l #1 -> addq.l #5
    0x4eb9, 0x00ff, 0x0000, // jsr ($00FF0000).l
    0x60fe, // bra.s *
  ]);
  return rom;
}

describe("HLE 11.4: vector exceptions", () => {
  it("delivers TRAP/ILLEGAL/DIV0 via vector table in vector mode and keeps halt default", () => {
    const rom = buildTrapRom();
    // Вектор TRAP #2 (34) лежит вне именованных системных векторов 0..31: линкер
    // помечает его явной точкой входа; иначе обработчик исполнится через fallback.
    const { tsCore, wasmCore } = compileCores(rom, {
      discoverRamCode: false,
      extraEntryPoints: [0x340],
    });
    const options = { maxSteps: 200, sentinelReturn: false, exceptionMode: "vector" as const };
    const tsResult = runM68kHle(rom, tsCore, options);
    const wasmResult = runM68kHle(rom, wasmCore, options);
    for (const result of [tsResult, wasmResult]) {
      expect(result.exceptions.map((exception) => exception.kind)).toEqual([
        "trap#2",
        "illegal",
        "division-by-zero",
      ]);
      expect(result.exceptions.map((exception) => exception.vector)).toEqual([34, 4, 5]);
      expect(result.exceptions.map((exception) => exception.framePc)).toEqual([0x202, 0x202, 0x208]);
      expect(result.exceptions.map((exception) => exception.fromPc)).toEqual([0x200, 0x202, 0x204]);
      expect(result.registers.d[1]).toBe(3);
      expect(result.fallback.used).toBe(false);
    }
    expect(wasmResult.registers).toEqual(tsResult.registers);
    expect(wasmResult.exceptions).toEqual(tsResult.exceptions);

    const halted = runM68kHle(rom, wasmCore, { maxSteps: 200, sentinelReturn: false });
    expect(halted.stopReason).toBe("trap");
    expect(halted.halted).toBe(true);
    expect(halted.exceptions).toHaveLength(0);
    expect(halted.registers.d[1]).toBe(0);
  });

  it("delivers TRAPV and CHK vectors", () => {
    const rom = buildTrapvChkRom();
    const { wasmCore } = compileCores(rom, { discoverRamCode: false });
    const result = runM68kHle(rom, wasmCore, {
      maxSteps: 300,
      sentinelReturn: false,
      exceptionMode: "vector",
    });
    expect(result.exceptions.map((exception) => exception.kind)).toEqual(["trapv", "chk"]);
    expect(result.exceptions.map((exception) => exception.vector)).toEqual([7, 6]);
    expect(result.exceptions.map((exception) => exception.framePc)).toEqual([0x206, 0x20c]);
    expect(result.registers.d[2]).toBe(1);
    expect(result.registers.d[3]).toBe(1);
  });

  it("aligns compiled vector exception timing with dynamic M68kState (TRAP/ILLEGAL/DIV0/TRAPV/CHK/trace)", () => {
    const forcedFallback: M68kHleCore = {
      run(_memory, state) {
        state.steps++;
        state.halted = true;
        state.stopReason = "out-of-range";
        return state;
      },
    };
    for (const [rom, extraEntryPoints] of [
      [buildTrapRom(), [0x340]],
      [buildTrapvChkRom(), []],
      [buildTraceRom(), []],
    ] as Array<[Buffer, number[]]>) {
      const { wasmCore } = compileCores(rom, { discoverRamCode: false, extraEntryPoints });
      const options = { maxSteps: 120, sentinelReturn: false, exceptionMode: "vector" as const };
      const compiled = runM68kHle(rom, wasmCore, options);
      const dynamic = runM68kHle(rom, forcedFallback, options);
      expect(dynamic.fallback.used).toBe(true);
      expect(compiled.exceptions.length).toBeGreaterThan(0);
      const timingFields = (exceptions: typeof compiled.exceptions) =>
        exceptions.map((exception) => ({
          step: exception.step,
          frame: exception.frame,
          vector: exception.vector,
          framePc: exception.framePc,
          fromPc: exception.fromPc,
          fromSr: exception.fromSr,
        }));
      expect(timingFields(compiled.exceptions)).toEqual(timingFields(dynamic.exceptions));
      // Этап 12.6: compiled-ядро считает точные такты GPGX (refresh/EA), dynamic M68kState —
      // прежнюю приближённую модель; сверяем монотонность/границы тактов и шаги,
      // точные значения — в tests/timing-model.test.ts.
      for (const result of [compiled, dynamic]) {
        expect(result.cycles).toBeGreaterThan(0);
        expect(result.exceptions.every((exception, index) =>
          index === 0 ? exception.cycle >= 0 : exception.cycle > result.exceptions[index - 1]!.cycle,
        )).toBe(true);
        expect(result.exceptions.every((exception) => exception.cycle <= result.cycles)).toBe(true);
      }
      expect(compiled.steps).toBe(dynamic.steps);
      expect(compiled.registers.d).toEqual(dynamic.registers.d);
      expect(compiled.registers.a).toEqual(dynamic.registers.a);
    }
  });

  it("records explicit exception limits and validates options", () => {
    const rom = buildTrapRom();
    const { tsCore } = compileCores(rom, { discoverRamCode: false, extraEntryPoints: [0x340] });
    const truncated = runM68kHle(rom, tsCore, {
      maxSteps: 200,
      sentinelReturn: false,
      exceptionMode: "vector",
      maxExceptionRecords: 1,
    });
    expect(truncated.exceptions).toHaveLength(1);
    expect(truncated.exceptionsTruncated).toBe(true);
    expect(truncated.warnings.some((warning) => warning.includes("exception records truncated"))).toBe(true);
    expect(() => runM68kHle(rom, tsCore, { exceptionMode: "nope" as never })).toThrow(/exceptionMode/);
    expect(() => runM68kHle(rom, tsCore, { maxExceptionRecords: -1 })).toThrow(/maxExceptionRecords/);
  });
});

describe("HLE 11.4: fallback dynamic interpreter", () => {
  it("falls back to dynamic interpretation for RAM code and marks ranges/reasons", () => {
    const rom = buildRamFallbackRom();
    const { compiled, wasmCore, tsCore } = compileCores(rom, { discoverRamCode: false });
    expect(compiled.linked.functions.filter((fn) => fn.region === "ram")).toHaveLength(0);
    const options = { maxSteps: 200, sentinelReturn: false };
    const wasmResult = runM68kHle(rom, wasmCore, options);
    const tsResult = runM68kHle(rom, tsCore, options);
    for (const result of [wasmResult, tsResult]) {
      expect(result.fallback.used).toBe(true);
      expect(result.fallback.enabled).toBe(true);
      expect(result.fallback.instructions).toBeGreaterThanOrEqual(2);
      expect(result.fallback.reasons).toContain("out-of-range");
      expect(result.fallback.addresses).toContain(0xff0000);
      expect(result.fallback.ranges.some((range) => range.startAddress === 0xff0000)).toBe(true);
      expect(result.fallback.selfModifiedRam).toBe(false);
      expect(result.registers.d[0]).toBe(5);
      expect(result.warnings.some((warning) => warning.includes("Fallback dynamic interpretation used"))).toBe(true);
    }
    expect(wasmResult.registers).toEqual(tsResult.registers);

    const disabled = runM68kHle(rom, wasmCore, { ...options, fallback: false });
    expect(disabled.stopReason).toBe("out-of-range");
    expect(disabled.fallback.used).toBe(false);
    expect(disabled.fallback.enabled).toBe(false);
    expect(disabled.registers.d[0]).toBe(0);
  });

  it("detects self-modifying RAM code via ramCodeRanges and executes patched code", () => {
    const rom = buildSelfModifyingRom();
    const overlay = { address: 0xff0000, bytes: Uint8Array.from([0x52, 0x80, 0x4e, 0x75]) };
    const { compiled, wasmCore } = compileCores(rom, {
      discoverRamCode: false,
      ramOverlays: [overlay],
    });
    const ramFunction = compiled.linked.functions.find((fn) => fn.region === "ram");
    expect(ramFunction?.entryAddress).toBe(0xff0000);
    const ramCodeRanges = [{ startAddress: 0xff0000, endAddress: 0xff0004 }];
    const initialMemory = [
      { address: 0xff0000, value: 0x5280, size: 2 as const },
      { address: 0xff0002, value: 0x4e75, size: 2 as const },
    ];
    const result = runM68kHle(rom, wasmCore, {
      maxSteps: 200,
      sentinelReturn: false,
      ramCodeRanges,
      initialMemory,
    });
    expect(result.fallback.used).toBe(true);
    expect(result.fallback.selfModifiedRam).toBe(true);
    expect(result.fallback.reasons).toContain("self-modifying-ram");
    expect(result.fallback.reasons).toContain("dynamic-ram");
    expect(result.registers.d[0]).toBe(5);
    expect(result.warnings.some((warning) => warning.includes("self-modifying code"))).toBe(true);

    // Р‘РµР· РїРѕРјРµС‚РєРё RAM-РґРёР°РїР°Р·РѕРЅРѕРІ СЃРєРѕРјРїРёР»РёСЂРѕРІР°РЅРЅРѕРµ СЏРґСЂРѕ РёСЃРїРѕР»РЅСЏРµС‚ СѓСЃС‚Р°СЂРµРІС€СѓСЋ РёРЅСЃС‚СЂСѓРєС†РёСЋ.
    const unmarked = runM68kHle(rom, wasmCore, { maxSteps: 200, sentinelReturn: false, initialMemory });
    expect(unmarked.fallback.selfModifiedRam).toBe(false);
    expect(unmarked.fallback.used).toBe(false);
    expect(unmarked.registers.d[0]).toBe(1);

    expect(() =>
      runM68kHle(rom, wasmCore, { ramCodeRanges: [{ startAddress: 0x1000, endAddress: 0x2000 }] }),
    ).toThrow(/ramCodeRanges/);
  });

  it("marks self-modifying RAM inside the dynamic fallback path", () => {
    const rom = baseRom(0x1000);
    putWords(rom, 0x200, [0x4eb9, 0x00ff, 0x0000, 0x60fe]); // jsr ($00FF0000).l; bra.s *
    const code: Array<[number, number]> = [
      [0xff0000, 0x33fc], // move.w #$5A80,($00FF0010).l (patch addq #1 -> addq #5)
      [0xff0002, 0x5a80],
      [0xff0004, 0x00ff],
      [0xff0006, 0x0010],
      [0xff0008, 0x4eb9], // jsr ($00FF0010).l
      [0xff000a, 0x00ff],
      [0xff000c, 0x0010],
      [0xff000e, 0x4e75], // rts
      [0xff0010, 0x5280], // addq.l #1,d0 (будет пропатчено в #5)
      [0xff0012, 0x4e75], // rts
    ];
    const initialMemory = code.map(([address, value]) => ({ address, value, size: 2 as const }));
    const { wasmCore } = compileCores(rom, { discoverRamCode: false });
    const result = runM68kHle(rom, wasmCore, {
      maxSteps: 200,
      sentinelReturn: false,
      initialMemory,
      ramCodeRanges: [{ startAddress: 0xff0010, endAddress: 0xff0014 }],
    });
    expect(result.fallback.used).toBe(true);
    expect(result.fallback.selfModifiedRam).toBe(true);
    expect(result.fallback.reasons).toEqual(["dynamic-ram", "out-of-range", "self-modifying-ram"]);
    expect(result.registers.d[0]).toBe(5);
  });

  it("captures RAM snapshots and audio fingerprints on HLE runs", () => {
    const rom = loopFixtureRom();
    const { wasmCore } = compileCores(rom);
    const result = runM68kHle(rom, wasmCore, {
      maxFrames: 2,
      maxSteps: 100000,
      sentinelReturn: false,
      captureRamFrames: [0, 1],
      captureAudio: true,
    });
    expect(result.stopReason).toBe("frame-limit");
    expect(result.ramSnapshots.map((snapshot) => snapshot.frame)).toEqual([0, 1]);
    expect(result.ramSnapshots.map((snapshot) => snapshot.hleFrame)).toEqual([1, 2]);
    for (const snapshot of result.ramSnapshots) {
      expect(snapshot.size).toBe(65536);
      expect(snapshot.sha256).toHaveLength(64);
      const decoded = Buffer.from(snapshot.base64, "base64");
      expect(decoded.length).toBe(65536);
      expect(sha256(decoded)).toBe(snapshot.sha256);
    }
    expect(result.audio).toBeDefined();
    expect(result.audio!.sampleRate).toBe(44100);
    expect(result.audio!.channels).toBe(2);
    expect(result.audio!.bytes).toBe(result.audio!.frames * 4);
    expect(result.audio!.sha256).toHaveLength(64);
    expect(() => runM68kHle(rom, wasmCore, { captureRamFrames: [-1] })).toThrow(/captureRamFrames/);
  });
});

function fakeOracleIdentity() {
  return {
    id: "gpgx-test",
    engine: "genesis-plus-gx",
    role: "oracle",
    includedInProduct: false,
    upstream: { repository: "https://example.invalid", commit: "0", romdevRepository: "https://example.invalid" },
    package: {
      name: "romdev-core-gpgx",
      version: "0.15.3",
      integrity: "sha512-test",
      tarballUrl: "https://example.invalid/pkg.tgz",
      shasum: "0000000000000000000000000000000000000000",
    },
    core: { libraryName: "Genesis Plus GX", libraryVersion: "1.7.4 162c343", apiVersion: 1 },
    license: {
      id: "gpgx",
      name: "Genesis Plus GX license",
      url: "https://example.invalid",
      nonCommercial: true,
      devOnly: true,
      bundledInProduct: false,
      note: "test",
    },
    observed: {
      packageVersion: "0.15.3",
      wasmSha256: "a".repeat(64),
      glueSha256: "b".repeat(64),
      apiVersion: 1,
      libraryName: "Genesis Plus GX",
      libraryVersion: "1.7.4 162c343",
      validExtensions: "gen|md|bin|smd",
      needFullpath: false,
      blockExtract: false,
    },
  };
}

interface HleOracleSnapshot {
  frames: { frame: number; width: number; height: number; sha256: string }[];
  ram: Array<{ frame: number; size: number; sha256: string; base64: string }>;
  audio: { sampleRate: number; frames: number; bytes: number; sha256: string; pcmBase64: string } | null;
}

function runHleForOracle(
  rom: Uint8Array,
  frames: number,
  input: OracleInputScript,
  snapshotFrames: number[],
): HleOracleSnapshot {
  const compiled = compileLinkedCore(rom);
  const core = createM68kHleCoreFromWasm(loadM68kWasmModule(compiled.wasm));
  const masks = buildOracleInputMaskTable(input, frames);
  const inputFrames = Array.from({ length: frames }, (_, frame) => ({
    controller1: retropadMaskToGenesisControllerByte(masks[frame] ?? 0),
  }));
  const result = runM68kHle(rom, core, {
    maxFrames: frames,
    maxSteps: Math.min(20_000_000, Math.max(1_000_000, frames * 250_000)),
    inputFrames,
    captureVdpFrames: Array.from({ length: frames }, (_, frame) => frame),
    captureRamFrames: snapshotFrames,
    captureAudio: true,
    exceptionMode: "vector",
    fallback: true,
    ramCodeRanges: compiled.linked.functions
      .filter((fn) => fn.region === "ram")
      .map((fn) => ({ startAddress: fn.entryAddress, endAddress: fn.endAddress })),
    sentinelReturn: false,
  });
  return {
    frames: result.vdpFrames.map((frame) => ({
      frame: frame.frame,
      width: frame.width,
      height: frame.height,
      sha256: sha256(Buffer.from(frame.rgbaBase64, "base64")),
    })),
    ram: result.ramSnapshots.map((snapshot) => ({
      frame: snapshot.frame,
      size: snapshot.size,
      sha256: snapshot.sha256,
      base64: snapshot.base64,
    })),
    audio: result.audio
      ? {
          sampleRate: result.audio.sampleRate,
          frames: result.audio.frames,
          bytes: result.audio.bytes,
          sha256: result.audio.sha256,
          pcmBase64: result.audio.pcmBase64,
        }
      : null,
  };
}

function makeFakeOracleResult(
  rom: Uint8Array,
  request: {
    frames: number;
    input?: unknown;
    snapshotFrames?: number[];
  },
  mutate: "none" | "all" = "none",
): OracleRunResult {
  const input = parseOracleInputScript(request.input ?? { schemaVersion: 1, events: [] }, request.frames);
  const snapshotFrames = request.snapshotFrames ?? [request.frames - 1];
  const hle = runHleForOracle(rom, request.frames, input, snapshotFrames);
  const frames = hle.frames.map((frame) => ({
    ...frame,
    ...(mutate === "all" ? { sha256: "f".repeat(64) } : {}),
  }));
  const snapshots = hle.ram.map((snapshot) => {
    const bytes = Buffer.from(snapshot.base64, "base64");
    if (mutate === "all" && bytes.length > 0) bytes[0] ^= 0xff;
    return {
      frame: snapshot.frame,
      ram: {
        size: snapshot.size,
        sha256: mutate === "all" ? sha256(bytes) : snapshot.sha256,
        base64: bytes.toString("base64"),
      },
      vram: { size: 0, sha256: null },
      state: { size: 0, sha256: null },
    };
  });
  let audio: OracleRunResult["audio"];
  if (hle.audio) {
    const samples = new Int16Array(hle.audio.frames * 2);
    const source = Buffer.from(hle.audio.pcmBase64, "base64");
    for (let index = 0; index < samples.length; index++) {
      samples[index] = source.readInt16LE(index * 2);
    }
    if (mutate === "all") {
      // Другой PCM при тех же метаданных: RMS/огибающая/корреляция не совпадают.
      for (let index = 0; index < samples.length; index++) samples[index] = index % 2 === 0 ? 1200 : -1200;
    }
    const bytes = Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength);
    audio = {
      sampleRate: hle.audio.sampleRate,
      channels: 2 as const,
      frames: hle.audio.frames,
      bytes: hle.audio.bytes,
      sha256: mutate === "all" ? sha256(bytes) : hle.audio.sha256,
      wavBase64: Buffer.from(encodeWavPcm16(samples, hle.audio.sampleRate, 2)).toString("base64"),
    };
  } else {
    const bytes = new Uint8Array(0);
    audio = {
      sampleRate: 44100,
      channels: 2 as const,
      frames: 0,
      bytes: 0,
      sha256: sha256(bytes),
      wavBase64: Buffer.from(encodeWavPcm16(new Int16Array(0), 44100, 2)).toString("base64"),
    };
  }
  return {
    schemaVersion: 1,
    oracle: fakeOracleIdentity() as never,
    rom: { size: rom.length, sha256: sha256(rom) },
    av: {
      geometry: { baseWidth: 256, baseHeight: 224, maxWidth: 320, maxHeight: 240, aspectRatio: 4 / 3 },
      timing: { fps: 59.9227434, sampleRate: 44100 },
    },
    input,
    frames: { requested: request.frames, digests: frames },
    captures: [],
    snapshots,
    audio,
  };
}

describe("11.4: differential equivalence bench", () => {
  it("reports equivalent scenarios against matching oracle output (script + fuzz) and round-trips", async () => {
    const rom = loopFixtureRom();
    const calledInputs: OracleInputScript[] = [];
    const report = await runEquivalenceBench(
      {
        rom,
        frames: 2,
        snapshotFrames: [0, 1],
        includeAudio: true,
        maxSteps: 500_000,
        scripts: [
          {
            id: "script-hold",
            input: {
              schemaVersion: 1,
              events: [
                { frame: 0, buttons: ["right", "b"] },
                { frame: 1, buttons: [] },
              ],
            },
          },
        ],
        fuzz: { scenarios: 1, seed: 123 },
      },
      {
        runOracle: async (request) => {
          calledInputs.push(request.input as OracleInputScript);
          return makeFakeOracleResult(rom, request);
        },
      },
    );
    expect(report.schemaVersion).toBe(1);
    expect(report.format).toBe("m68k-equivalence");
    expect(report.scenarios.map((scenario) => scenario.id)).toEqual(["idle", "script-hold", "fuzz-1"]);
    expect(report.scenarios.map((scenario) => scenario.kind)).toEqual(["idle", "script", "fuzz"]);
    expect(report.scenarios[2]!.seed).toBe((123 ^ Math.imul(1, 0x9e3779b1)) >>> 0);
    expect(calledInputs).toHaveLength(3);
    expect(report.summary).toMatchObject({
      scenarios: 3,
      equivalent: 3,
      partial: 0,
      divergent: 0,
      framesCompared: 6,
      framesMatched: 6,
      ramSnapshotsCompared: 6,
      ramSnapshotsMatched: 6,
      audioCompared: 3,
      audioEqual: 3,
      fallbackScenarios: 0,
      fullyEquivalent: true,
    });
    expect(report.summary.frameMatchRatio).toBe(1);
    expect(report.summary.ramMatchRatio).toBe(1);
    for (const scenario of report.scenarios) {
      expect(scenario.verdict).toBe("equivalent");
      expect(scenario.mismatches).toEqual([]);
      expect(scenario.frames.entries).toHaveLength(2);
      expect(scenario.ram.snapshots.map((snapshot) => snapshot.frame)).toEqual([0, 1]);
      expect(scenario.audio?.equal).toBe(true);
      expect(scenario.audio?.reasons).toEqual([]);
      expect(scenario.audio?.metrics.rmsRatio).toBe(1);
      expect(scenario.audio?.metrics.envelope.correlation).toBe(1);
      expect(scenario.audio?.metrics.alignment.correlation).toBe(1);
      expect(scenario.execution.fallback.used).toBe(false);
    }
    expect(report.oracle).toMatchObject({
      id: "gpgx-test",
      engine: "genesis-plus-gx",
      libraryVersion: "1.7.4 162c343",
      apiVersion: 1,
      wasmSha256: "a".repeat(64),
    });
    expect(report.core.functions).toBeGreaterThanOrEqual(1);
    expect(report.core.wasmBytes).toBeGreaterThan(0);
    const wrapped: EquivalenceBenchReport = {
      ...report,
      warnings: [],
    };
    const resealed = { ...wrapped, contentHash: computeEquivalenceReportHash(wrapped) };
    expect(parseEquivalenceReport(resealed)).toEqual(resealed);
    const parsed = parseEquivalenceReportJson(stringifyEquivalenceReport(resealed));
    expect(parsed.contentHash).toBe(resealed.contentHash);
    expect(parsed.scenarios[0]!.input).toEqual({ schemaVersion: 1, events: [] });
  });

  it("classifies divergent frames/RAM/audio and marks mismatches", async () => {
    const rom = loopFixtureRom();
    const report = await runEquivalenceBench(
      {
        rom,
        frames: 2,
        snapshotFrames: [1],
        includeAudio: true,
        maxSteps: 500_000,
        fuzz: false,
      },
      {
        runOracle: async (request) => makeFakeOracleResult(rom, request, "all"),
      },
    );
    expect(report.scenarios).toHaveLength(1);
    const scenario = report.scenarios[0]!;
    expect(scenario.verdict).toBe("divergent");
    expect(scenario.mismatches).toEqual(["frames", "ram", "audio"]);
    expect(scenario.frames.matched).toBe(0);
    expect(scenario.frames.firstDivergence?.frame).toBe(0);
    expect(scenario.ram.matched).toBe(0);
    expect(scenario.ram.firstDivergentFrame).toBe(1);
    expect(scenario.ram.snapshots[0]!.status).toBe("compared");
    expect(scenario.ram.snapshots[0]!.differingBytes).toBe(1);
    expect(scenario.ram.snapshots[0]!.firstDifference).toBe(0);
    expect(scenario.audio?.equal).toBe(false);
    expect(report.summary).toMatchObject({
      scenarios: 1,
      equivalent: 0,
      partial: 0,
      divergent: 1,
      fullyEquivalent: false,
    });
    expect(report.config.fuzz).toEqual({ enabled: false, scenarios: 0, seed: 0x5eed });
  });

  it("reports individual audio metric reasons (sample-rate/frames/rms) and keeps hash diagnostic", async () => {
    const rom = loopFixtureRom();
    const mutateWav = (
      oracle: OracleRunResult,
      transform: (samples: Int16Array) => void,
    ): OracleRunResult => {
      const audio = oracle.audio;
      const wav = Buffer.from(audio.wavBase64 ?? "", "base64");
      const samples = new Int16Array((wav.length - 44) / 2);
      for (let i = 0; i < samples.length; i++) samples[i] = wav.readInt16LE(44 + i * 2);
      transform(samples);
      const nextWav = Buffer.from(encodeWavPcm16(samples, audio.sampleRate, 2));
      const pcm = nextWav.subarray(44);
      return {
        ...oracle,
        audio: {
          ...audio,
          bytes: pcm.length,
          sha256: sha256(pcm),
          wavBase64: nextWav.toString("base64"),
        },
      };
    };
    const cases: Array<{ reason: string; mutate: (oracle: OracleRunResult) => OracleRunResult }> = [
      {
        reason: "sample-rate",
        mutate: (oracle) => ({ ...oracle, audio: { ...oracle.audio, sampleRate: 22050 } }),
      },
      {
        reason: "frames",
        mutate: (oracle) => ({
          ...oracle,
          audio: { ...oracle.audio, frames: oracle.audio.frames + 1000 },
        }),
      },
      {
        reason: "rms",
        mutate: (oracle) =>
          mutateWav(oracle, (samples) => {
            for (let i = 0; i < samples.length; i++) {
              samples[i] = Math.max(-32768, Math.min(32767, samples[i]! * 4));
            }
          }),
      },
    ];
    for (const { reason, mutate } of cases) {
      const report = await runEquivalenceBench(
        { rom, frames: 2, includeAudio: true, maxSteps: 500_000, fuzz: false },
        {
          runOracle: async (request) => mutate(makeFakeOracleResult(rom, request)),
        },
      );
      const audio = report.scenarios[0]!.audio!;
      expect(audio.equal).toBe(false);
      expect(audio.reasons).toEqual([reason]);
      expect(report.scenarios[0]!.mismatches).toContain("audio");
      expect(audio.metrics.rmsOracle).toBeGreaterThanOrEqual(0);
    }
  });

  it("marks missing HLE snapshots and fallback scenarios without failing validation", async () => {
    const rom = loopFixtureRom();
    const report = await runEquivalenceBench(
      {
        rom,
        frames: 2,
        snapshotFrames: [0, 1],
        includeAudio: false,
        maxSteps: 10,
        fuzz: { scenarios: 0 },
      },
      {
        runOracle: async (request) => makeFakeOracleResult(rom, request),
      },
    );
    const scenario = report.scenarios[0]!;
    expect(scenario.execution.stopReason).toBe("step-limit");
    expect(scenario.ram.snapshots.map((snapshot) => snapshot.status)).toEqual([
      "missing-hle",
      "missing-hle",
    ]);
    expect(scenario.mismatches).toContain("ram");
    expect(scenario.mismatches).toContain("missing-ram-snapshot");
    expect(scenario.verdict).not.toBe("equivalent");
    expect(report.summary.fullyEquivalent).toBe(false);
    expect(scenario.audio).toBeNull();
    expect(report.summary.audioCompared).toBe(0);
    expect(report.warnings.some((warning) => warning.includes("did not reach RAM snapshot"))).toBe(true);
  });

  it("does not mark a scenario with a partially missing RAM snapshot as equivalent", async () => {
    const rom = loopFixtureRom();
    const report = await runEquivalenceBench(
      {
        rom,
        frames: 2,
        snapshotFrames: [0, 1],
        includeAudio: false,
        maxSteps: 500_000,
        fuzz: false,
      },
      {
        runOracle: async (request) => {
          const oracle = makeFakeOracleResult(rom, request);
          return { ...oracle, snapshots: oracle.snapshots.filter((snapshot) => snapshot.frame === 0) };
        },
      },
    );
    const scenario = report.scenarios[0]!;
    expect(scenario.frames.matched).toBe(scenario.frames.compared);
    expect(scenario.ram.snapshots.map((snapshot) => snapshot.status)).toEqual([
      "compared",
      "missing-oracle",
    ]);
    expect(scenario.ram.compared).toBe(1);
    expect(scenario.ram.matched).toBe(1);
    expect(scenario.verdict).toBe("partial");
    expect(scenario.mismatches).toEqual(["ram", "missing-ram-snapshot"]);
    expect(report.summary).toMatchObject({ partial: 1, equivalent: 0, fullyEquivalent: false });
  });

  it("generates deterministic fuzz scripts over 3-button controls and validates options", async () => {
    const first = buildEquivalenceFuzzInput(77, 20);
    const second = buildEquivalenceFuzzInput(77, 20);
    expect(first).toEqual(second);
    expect(first.events[0]!.frame).toBe(0);
    for (const event of first.events) {
      expect(event.frame).toBeLessThan(20);
      expect(event.buttons.every((button) => ["up", "down", "left", "right", "a", "b"].includes(button))).toBe(true);
    }
    expect(oracleInputScriptSchema.safeParse(first).success).toBe(true);
    expect(buildEquivalenceFuzzInput(78, 20)).not.toEqual(first);

    const rom = loopFixtureRom();
    await expect(runEquivalenceBench({ rom: new Uint8Array(), frames: 1 })).rejects.toThrow(EquivalenceBenchError);
    await expect(runEquivalenceBench({ rom, frames: 0 })).rejects.toThrow(/frames/);
    await expect(runEquivalenceBench({ rom, frames: MAX_EQUIVALENCE_FRAMES + 1 })).rejects.toThrow(/frames/);
    await expect(runEquivalenceBench({ rom, frames: 1, region: "mars" as never })).rejects.toThrow(/region/);
    await expect(runEquivalenceBench({ rom, frames: 1, snapshotFrames: [1] })).rejects.toThrow(/snapshot frame/);
    await expect(runEquivalenceBench({ rom, frames: 1, snapshotFrames: [-1] })).rejects.toThrow(/non-negative/);
    await expect(runEquivalenceBench({ rom, frames: 1, snapshotFrames: [] })).rejects.toThrow(/at least one frame/);
    await expect(
      runEquivalenceBench({
        rom,
        frames: 1,
        scripts: [{ id: "fuzz-1", input: { schemaVersion: 1, events: [] } }],
        fuzz: { scenarios: 1 },
      }),
    ).rejects.toThrow(/collides with fuzz scenario id/);
    await expect(
      runEquivalenceBench({
        rom,
        frames: 1,
        fuzz: false,
        scripts: Array.from({ length: 17 }, (_, index) => ({
          id: `s-${index}`,
          input: { schemaVersion: 1, events: [] },
        })),
      }),
    ).rejects.toThrow(/at most 16/);
    await expect(runEquivalenceBench({ rom, frames: 1, fuzz: { scenarios: 100 } })).rejects.toThrow(/fuzz.scenarios/);
    await expect(runEquivalenceBench({ rom, frames: 1, fuzz: { seed: -1 } })).rejects.toThrow(/fuzz.seed/);
    await expect(runEquivalenceBench({ rom, frames: 1, maxSteps: 0 })).rejects.toThrow(/maxSteps/);
    await expect(runEquivalenceBench({ rom, frames: 1, includeAudio: "yes" as never })).rejects.toThrow(/includeAudio/);
    await expect(
      runEquivalenceBench({
        rom,
        frames: 1,
        fuzz: false,
        scripts: [{ id: "dup", input: { schemaVersion: 1, events: [] } }, { id: "dup", input: { schemaVersion: 1, events: [] } }],
      }),
    ).rejects.toThrow(/duplicate scenario id/);
    await expect(
      runEquivalenceBench({
        rom,
        frames: 1,
        fuzz: false,
        scripts: [{ id: "bad id", input: { schemaVersion: 1, events: [] } }],
      }),
    ).rejects.toThrow(/unsupported characters/);
    await expect(
      runEquivalenceBench({
        rom,
        frames: 1,
        fuzz: false,
        scripts: [{ input: { schemaVersion: 1, events: [{ frame: 1, buttons: [] }] } }],
      }),
    ).rejects.toThrow(/invalid/);
  });

  it("rejects mutated reports and hash mismatches", async () => {
    const rom = loopFixtureRom();
    const report = await runEquivalenceBench(
      { rom, frames: 1, snapshotFrames: [0], includeAudio: false, maxSteps: 500_000, fuzz: false },
      { runOracle: async (request) => makeFakeOracleResult(rom, request) },
    );
    expect(() => validateEquivalenceReport({ ...report, summary: { ...report.summary, framesMatched: 5 } })).toThrow(
      EquivalenceReportValidationError,
    );
    expect(() =>
      validateEquivalenceReport({
        ...report,
        scenarios: [{ ...report.scenarios[0]!, verdict: "equivalent", mismatches: [] }],
      }),
    ).not.toThrow();
    const tampered = {
      ...report,
      summary: { ...report.summary, framesMatched: 0, frameMatchRatio: 0 },
      contentHash: report.contentHash,
    };
    expect(() => validateEquivalenceReport(tampered)).toThrow(/contentHash|framesMatched/);
    expect(() => parseEquivalenceReportJson("{not json")).toThrow(EquivalenceReportValidationError);
  });
});

describe.skipIf(!oracleAvailable)("11.4: equivalence with real oracle", () => {
  it("runs loop ROM scenarios against Genesis Plus GX and validates the report", async () => {
    const rom = loopFixtureRom();
    const report = await runEquivalenceBench({
      rom,
      frames: 2,
      region: "ntsc",
      snapshotFrames: [1],
      includeAudio: false,
      maxSteps: 500_000,
      scripts: [
        {
          id: "script-a",
          input: { schemaVersion: 1, events: [{ frame: 0, buttons: ["start"] }] },
        },
      ],
      fuzz: { scenarios: 1, seed: 9 },
    });
    expect(report.oracle.engine).toBe("Genesis Plus GX");
    expect(report.oracle.id).toBe("genesis-plus-gx");
    expect(report.scenarios.map((scenario) => scenario.id)).toEqual(["idle", "script-a", "fuzz-1"]);
    expect(report.summary.scenarios).toBe(3);
    expect(report.summary.frameMatchRatio).toBeGreaterThanOrEqual(0);
    expect(report.summary.frameMatchRatio).toBeLessThanOrEqual(1);
    expect(report.warnings.some((warning) => warning.includes("RetroPad button(s) start"))).toBe(true);
    const roundTrip = parseEquivalenceReportJson(stringifyEquivalenceReport(report));
    expect(roundTrip.contentHash).toBe(report.contentHash);
  });
});

describe("11.4: CLI equivalence validation", () => {
  let ws: ReturnType<typeof makeTmpWorkspace>;
  let prev: string | undefined;

  beforeEach(() => {
    ws = makeTmpWorkspace();
    prev = process.env.WORKSPACE_PATH;
    process.env.WORKSPACE_PATH = ws.root;
  });

  afterEach(() => {
    ws.cleanup();
    prev === undefined ? delete process.env.WORKSPACE_PATH : (process.env.WORKSPACE_PATH = prev);
  });

  function runCli(args: string[]) {
    return spawnSync(process.execPath, [distEntry, ...args], {
      cwd: repoRoot,
      env: { ...process.env, WORKSPACE_PATH: ws.root },
      encoding: "utf-8",
    });
  }

  it("validates arguments and path guards without requiring the oracle", () => {
    const noRom = runCli(["equivalence"]);
    expect(noRom.status).toBe(1);
    expect(noRom.stderr).toMatch(/ROM path is required/);

    const badFrames = runCli(["equivalence", ws.romPath, "0"]);
    expect(badFrames.status).toBe(1);
    expect(badFrames.stderr).toMatch(/frames must be an integer in 1\.\.600/);

    const badFramesText = runCli(["equivalence", ws.romPath, "abc"]);
    expect(badFramesText.status).toBe(1);
    expect(badFramesText.stderr).toMatch(/frames must be an integer/);

    const unknown = runCli(["equivalence", ws.romPath, "1", "--nope"]);
    expect(unknown.status).toBe(1);
    expect(unknown.stderr).toMatch(/unknown option --nope/);

    const conflict = runCli(["equivalence", ws.romPath, "1", "--no-fuzz", "--seed", "1"]);
    expect(conflict.status).toBe(1);
    expect(conflict.stderr).toMatch(/--fuzz\/--seed are not used with --no-fuzz/);

    const badFuzz = runCli(["equivalence", ws.romPath, "1", "--fuzz", "0"]);
    expect(badFuzz.status).toBe(1);
    expect(badFuzz.stderr).toMatch(/--fuzz must be an integer in 1\.\.32/);

    const badSeed = runCli(["equivalence", ws.romPath, "1", "--seed", "4294967296"]);
    expect(badSeed.status).toBe(1);
    expect(badSeed.stderr).toMatch(/--seed must be an integer in 0\.\.4294967295/);

    const badSnapshot = runCli(["equivalence", ws.romPath, "1", "--snapshot", "-1"]);
    expect(badSnapshot.status).toBe(1);
    expect(badSnapshot.stderr).toMatch(/--snapshot requires a comma-separated list/);

    const outOfRange = runCli(["equivalence", ws.romPath, "1", "--snapshot", "1"]);
    expect(outOfRange.status).toBe(1);
    expect(outOfRange.stderr).toMatch(/snapshot frame 1 is outside 0\.\.0/);

    const badRegion = runCli(["equivalence", ws.romPath, "1", "--region", "mars"]);
    expect(badRegion.status).toBe(1);
    expect(badRegion.stderr).toMatch(/--region must be 'ntsc' or 'pal'/);

    const badAudio = runCli(["equivalence", ws.romPath, "1", "--no-audio", "--output", "outside/report.json"]);
    expect(badAudio.status).toBe(1);
    expect(badAudio.stderr).toMatch(/extracted/);

    const badOutputExt = runCli(["equivalence", ws.romPath, "1", "--output", "extracted/report.txt"]);
    expect(badOutputExt.status).toBe(1);
    expect(badOutputExt.stderr).toMatch(/\.json/);

    const outsideInput = path.join(path.dirname(ws.root), "outside-input.json");
    const badInputPath = runCli(["equivalence", ws.romPath, "1", "--input", outsideInput]);
    expect(badInputPath.status).toBe(1);
    expect(badInputPath.stderr).toMatch(/workspace|inside|resolve/i);

    fs.mkdirSync(path.join(ws.root, "scripts"), { recursive: true });
    const badJsonFile = path.join(ws.root, "scripts", "bad.json");
    fs.writeFileSync(badJsonFile, "{oops", "utf8");
    const badInput = runCli(["equivalence", ws.romPath, "1", "--input", badJsonFile]);
    expect(badInput.status).toBe(1);
    expect(badInput.stderr).toMatch(/Failed to read input script/);

    const badInputShape = path.join(ws.root, "scripts", "shape.json");
    fs.writeFileSync(badInputShape, JSON.stringify({ schemaVersion: 1, events: [{ frame: 99, buttons: [] }] }), "utf8");
    const badShape = runCli(["equivalence", ws.romPath, "1", "--no-fuzz", "--input", badInputShape]);
    expect(badShape.status).toBe(1);
    expect(badShape.stderr).toMatch(/scripts\[0\] is invalid/);
  });

  it.skipIf(!oracleAvailable)("runs CLI equivalence on a loop ROM and writes the report", () => {
    const loopRomPath = path.join(ws.root, "roms", "loop.gen");
    fs.writeFileSync(loopRomPath, loopFixtureRom());
    const run = runCli([
      "equivalence",
      loopRomPath,
      "2",
      "--no-fuzz",
      "--no-audio",
      "--snapshot",
      "1",
      "--max-steps",
      "500000",
      "--output",
      "extracted/loop/analysis/equivalence.json",
    ]);
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toMatch(/Equivalence report saved: workspace\/extracted\/loop\/analysis\/equivalence\.json/);
    expect(run.stdout).toMatch(/Scenarios: 1 \(equivalent \d, partial \d, divergent \d\)/);
    const reportPath = path.join(ws.root, "extracted", "loop", "analysis", "equivalence.json");
    const report = parseEquivalenceReportJson(fs.readFileSync(reportPath, "utf8"));
    expect(report.scenarios).toHaveLength(1);
    expect(report.config.includeAudio).toBe(false);
    expect(report.config.fuzz.enabled).toBe(false);
    expect(report.rom.size).toBe(loopFixtureRom().length);

    // Путь по умолчанию: extracted/<slug>/analysis/equivalence.json.
    const defaultRun = runCli([
      "equivalence",
      loopRomPath,
      "1",
      "--no-fuzz",
      "--no-audio",
      "--max-steps",
      "200000",
    ]);
    expect(defaultRun.status, defaultRun.stderr).toBe(0);
    expect(defaultRun.stdout).toMatch(/Equivalence report saved: workspace\/extracted\/loop\/analysis\/equivalence\.json/);
    const defaultPath = path.join(ws.root, "extracted", "loop", "analysis", "equivalence.json");
    expect(parseEquivalenceReportJson(fs.readFileSync(defaultPath, "utf8")).config.frames).toBe(1);
  });
});

