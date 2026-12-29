import { describe, expect, it } from "vitest";
import ts from "typescript";
import {
  buildM68kIrProgram,
  computeM68kIrHash,
  parseM68kIrProgram,
  parseM68kIrProgramJson,
  stringifyM68kIrProgram,
  m68kIrProgramSchema,
  M68kIrValidationError,
  decodeM68kIrInstruction,
} from "@ai-gen-reverser/extractor/core/m68k-ir.js";
import { emitM68kTypeScript } from "@ai-gen-reverser/extractor/core/m68k-ts-backend.js";
import { emitM68kWasm, loadM68kWasmModule } from "@ai-gen-reverser/extractor/core/m68k-wasm-backend.js";
import {
  compileNativeCore,
  computeNativeCoreHash,
  parseNativeCoreManifest,
  parseNativeCoreManifestJson,
  stringifyNativeCoreManifest,
  NativeCoreError,
  NativeCoreValidationError,
} from "@ai-gen-reverser/extractor/core/m68k-native-core.js";
import { runM68kEmulator, GenesisMemory } from "@ai-gen-reverser/extractor/core/m68k-emulator.js";

function romWith(words: number[], extra: Record<number, Buffer> = {}): Buffer {
  const rom = Buffer.alloc(0x1000);
  rom.writeUInt32BE(0x00fffffc, 0);
  rom.writeUInt32BE(0x200, 4);
  for (let i = 0; i < words.length; i++) rom.writeUInt16BE(words[i] & 0xffff, 0x200 + i * 2);
  for (const [address, data] of Object.entries(extra)) data.copy(rom, Number(address));
  return rom;
}

interface LoadedTsCore {
  createM68kCoreState(overrides?: Record<string, unknown>): {
    d: number[];
    a: number[];
    sr: number;
    pc: number;
    usp: number;
    ssp: number;
    steps: number;
    cycles: number;
    halted: boolean;
    stopReason: string | null;
  };
  runM68kCore(
    memory: GenesisMemory,
    state: ReturnType<LoadedTsCore["createM68kCoreState"]>,
    options?: { maxSteps?: number; maxCycles?: number },
  ): ReturnType<LoadedTsCore["createM68kCoreState"]>;
}

const tsCache = new Map<string, LoadedTsCore>();

function loadGeneratedTs(source: string): LoadedTsCore {
  const cached = tsCache.get(source);
  if (cached) return cached;
  const out = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, strict: true },
  });
  const exportsObject: Record<string, unknown> = {};
  const moduleObject = { exports: exportsObject };
  new Function("exports", "module", out.outputText)(exportsObject, moduleObject);
  const loaded = moduleObject.exports as unknown as LoadedTsCore;
  tsCache.set(source, loaded);
  return loaded;
}

interface InitState {
  d?: number[];
  a?: number[];
  sr?: number;
  initialMemory?: Array<{ address: number; value: number; size?: 1 | 2 | 4 }>;
}

function compareWithEmulator(
  words: number[],
  maxSteps = 200,
  extra: Record<number, Buffer> = {},
  init: InitState = {},
  maxCycles?: number,
) {
  const rom = romWith(words, extra);
  const initialRegisters: Record<string, number> = {};
  for (let i = 0; i < 8; i++) {
    if (init.d?.[i] !== undefined) initialRegisters[`d${i}`] = init.d[i] >>> 0;
    if (init.a?.[i] !== undefined) initialRegisters[`a${i}`] = init.a[i] >>> 0;
  }
  if (init.sr !== undefined) initialRegisters.sr = init.sr >>> 0;
  const reference = runM68kEmulator(rom, {
    maxSteps,
    initialRegisters,
    initialMemory: init.initialMemory ?? [],
    sentinelReturn: true,
    ...(maxCycles !== undefined ? { maxCycles } : {}),
  });
  const program = buildM68kIrProgram(rom, {
    entryAddress: 0x200,
    instructionCount: Math.max(1, words.length),
    stopAtTerminator: false,
  });
  const source = emitM68kTypeScript(program);
  const core = loadGeneratedTs(source);
  const baseD = [0, 0, 0, 0, 0, 0, 0, 0];
  const baseA = [0, 0, 0, 0, 0, 0, 0, 0x00fffffc];
  for (let i = 0; i < 8; i++) {
    if (init.d?.[i] !== undefined) baseD[i] = init.d[i] >>> 0;
    if (init.a?.[i] !== undefined) baseA[i] = init.a[i] >>> 0;
  }
  const initMemory = (memory: GenesisMemory): void => {
    for (const write of init.initialMemory ?? []) {
      memory.writeInitial(write.address & 0xffffff, write.value, write.size ?? 4);
    }
  };
  const memory = new GenesisMemory(rom);
  initMemory(memory);
  const sentinel = (a: number[]): number[] => {
    const next = [...a];
    next[7] = (next[7] - 4) >>> 0;
    memory.writeInitial(next[7], 0, 4);
    return next;
  };
  const state = core.createM68kCoreState({
    d: [...baseD],
    a: sentinel(baseA),
    sr: init.sr ?? 0x2700,
    ssp: 0x00fffffc,
    usp: 0,
    pc: 0x200,
  });
  core.runM68kCore(memory, state, { maxSteps, ...(maxCycles !== undefined ? { maxCycles } : {}) });

  const wasmMemory = new GenesisMemory(rom);
  initMemory(wasmMemory);
  const wasmA = sentinel(baseA);
  wasmMemory.writeInitial(wasmA[7], 0, 4);
  const wasmState = {
    d: [...baseD],
    a: [...wasmA],
    sr: init.sr ?? 0x2700,
    pc: 0x200,
    usp: 0,
    ssp: 0x00fffffc,
    steps: 0,
    cycles: 0,
    halted: false,
    stopReason: null as string | null,
    refreshCycles: 62,
  };
  const wasmCore = loadM68kWasmModule(emitM68kWasm(program));
  wasmCore.run(wasmMemory, wasmState, { maxSteps, ...(maxCycles !== undefined ? { maxCycles } : {}) });
  return { reference, state, wasmState, memory, wasmMemory, program, source };
}

function expectMatchesReference(
  reference: ReturnType<typeof runM68kEmulator>,
  state: {
    d: number[];
    a: number[];
    sr: number;
    pc: number;
    steps: number;
    cycles: number;
    stopReason: string | null;
  },
) {
  expect(state.stopReason).toBe(reference.stopReason);
  expect(state.d).toEqual(reference.registers.d);
  expect(state.a).toEqual(reference.registers.a);
  expect(state.sr & 0xffff).toBe(reference.registers.sr & 0xffff);
  expect(state.pc).toBe(reference.registers.pc);
  expect(state.steps).toBe(reference.steps);
  // Этап 12.6: компилируемые ядра переведены на точные тайминги GPGX (bus-refresh + EA/ветви/
  // сдвиги/MUL/DIV), а M68kState сохраняет прежнюю приближённую модель тактов. Точные значения
  // и паритет TS↔WASM по циклам проверяются в tests/timing-model.test.ts; здесь — семантика,
  // а в check() — равенство cycles у TS/WASM бэкендов.
}

describe("m68k IR (11.1)", () => {
  it("decodes a small program and round-trips JSON/hash", () => {
    // moveq #5,d0; addq.l #3,d0; rts
    const rom = romWith([0x7005, 0x5680, 0x4e75]);
    const program = buildM68kIrProgram(rom, { entryAddress: 0x200, instructionCount: 3 });
    expect(program.instructions.map((i) => i.kind)).toEqual(["moveq", "alu", "rts"]);
    expect(program.instructions.map((i) => i.address)).toEqual([0x200, 0x202, 0x204]);
    expect(program.contentHash).toBe(computeM68kIrHash(program));
    expect(parseM68kIrProgram(program)).toEqual(program);
    expect(parseM68kIrProgramJson(stringifyM68kIrProgram(program))).toEqual(program);
    expect(program).toMatchObject(m68kIrProgramSchema.parse(program));
  });

  it("rejects tampered IR and invalid structure", () => {
    const rom = romWith([0x7005, 0x4e75]);
    const program = buildM68kIrProgram(rom, { entryAddress: 0x200, instructionCount: 2 });
    expect(() => parseM68kIrProgram({ ...program, contentHash: "0".repeat(64) })).toThrow(M68kIrValidationError);
    expect(() => parseM68kIrProgramJson("{bad json")).toThrow(M68kIrValidationError);
    expect(() => parseM68kIrProgram({ ...program, instructions: [] })).toThrow(M68kIrValidationError);
  });

  it("TS backend matches emulator on simple arithmetic and stack", () => {
    // moveq #5,d0; addq.l #3,d0; move.w d0,-(sp); move.w (sp)+,d1; subq.l #3,d1; rts
    const { reference, state, wasmState } = compareWithEmulator([0x7005, 0x5680, 0x3f00, 0x321f, 0x5781, 0x4e75]);
    expect(state.stopReason).toBe(reference.stopReason);
    expect(state.stopReason).toBe("returned");
    expect(wasmState.cycles).toBe(state.cycles);
    expectMatchesReference(reference, state);
  });

  it("TS backend matches emulator on loop, flags and branch cycles", () => {
    // moveq #5,d0; moveq #0,d1; loop: add.l d0,d1; subq.l #1,d0; bne.s loop; rts
    const { reference, state, wasmState } = compareWithEmulator([0x7005, 0x7200, 0xd280, 0x5380, 0x66fa, 0x4e75]);
    expect(state.stopReason).toBe("returned");
    expect(wasmState.cycles).toBe(state.cycles);
    expectMatchesReference(reference, state);
  });

  it("WASM backend validates and matches emulator on arithmetic, stack and loops", () => {
    const simple = compareWithEmulator([0x7005, 0x5680, 0x3f00, 0x321f, 0x5781, 0x4e75]);
    expectMatchesReference(simple.reference, simple.wasmState);
    expect(simple.wasmState.cycles).toBe(simple.state.cycles);
    const loop = compareWithEmulator([0x7005, 0x7200, 0xd280, 0x5380, 0x66fa, 0x4e75]);
    expectMatchesReference(loop.reference, loop.wasmState);
    expect(loop.wasmState.cycles).toBe(loop.state.cycles);
  });

  function check(words: number[], init: InitState = {}, maxSteps = 1000, extra: Record<number, Buffer> = {}) {
    const result = compareWithEmulator(words, maxSteps, extra, init);
    expectMatchesReference(result.reference, result.state);
    expectMatchesReference(result.reference, result.wasmState);
    expect(result.state.halted).toBe(result.reference.halted);
    expect(result.wasmState.halted).toBe(result.reference.halted);
    expect(Array.from(result.memory.ram)).toEqual(Array.from(result.wasmMemory.ram));
    return result;
  }

  it("matches on MOVE/MOVEA/MOVEQ and addressing modes", () => {
    check(
      [
        0x303c, 0x1234,
        0x3080,
        0x3218,
        0x3420,
        0x217c, 0x1122, 0x3344, 0x0004,
        0x2628, 0x0004,
        0x3839, 0x0000, 0x0300,
        0x7a01,
        0x1145, 0x0302,
        0x1c28, 0x0302,
        0x4e75,
      ],
      { a: [0x00ff0000, 0, 0, 0, 0, 0, 0, 0x00fffffc], initialMemory: [{ address: 0x00ff0004, value: 0xdeadbeef }] },
      500,
      { 0x300: Buffer.from([0xaa, 0xbb]) },
    );
    // indexed: moveq #2,d0; move.w (a0,d0.w),d1; rts
    const indexed = check(
      [0x7002, 0x3230, 0x0000, 0x4e75],
      { a: [0x00ff0010, 0, 0, 0, 0, 0, 0, 0x00fffffc], initialMemory: [{ address: 0x00ff0012, value: 0xbeef, size: 2 }] },
    );
    expect(indexed.state.d[1]).toBe(0xbeef);

    // place-pc-relative LEA: lea -2(pc),a0 (at 0x200, pcBase 0x202 -> 0x200); rts
    const pcRel = check([0x41fa, 0xfffe, 0x4e75]);
    expect(pcRel.state.a[0]).toBe(0x200);
  });

  it("matches on arithmetic/logic families and flag edges", () => {
    check([0x70ff, 0x7201, 0xd280, 0xd380, 0x9280, 0x9380, 0x4e75]);
    check([
      0x0640, 0x7fff, 0x0640, 0x0001, 0x0400, 0x0001, 0x0c00, 0x007f,
      0x0281, 0xf0f0, 0xf0f0, 0x0041, 0xaaaa, 0x0a01, 0x00ff, 0x4e75,
    ]);
    check(
      [0xd190, 0x8250, 0xb350, 0xb240, 0x4e75],
      { d: [0x7fffffff, 0x0000ffff], a: [0x00ff0010, 0, 0, 0, 0, 0, 0, 0x00fffffc], initialMemory: [{ address: 0x00ff0010, value: 0xffff0001, size: 4 }] },
    );
    check(
      [0xd0fc, 0xfffe, 0x92fc, 0x0004, 0xb4fc, 0x0002, 0x5488, 0x5588, 0x4e75],
      { a: [0x00ff0000, 0, 0x00000010, 0, 0, 0, 0, 0x00fffffc] },
    );
    // cmp/sub on memory and x preservation
    check(
      [0x13fc, 0x0010, 0x00ff, 0x0010, 0x44fc, 0x0010, 0x4a39, 0x00ff, 0x0010, 0x4e75],
    );
  });

  it("matches on MUL/DIV including overflow and divide by zero", () => {
    check([0x303c, 0xfffd, 0x323c, 0x0004, 0xc0c1, 0x4e75]);
    check([0x303c, 0xfffd, 0x323c, 0x0004, 0xc1c1, 0x4e75]);
    check([0x7007, 0x7203, 0x80c1, 0x4e75]);
    check([0x7007, 0x323c, 0x0002, 0x80c1, 0x4e75]);
    check([0x303c, 0xff9c, 0x48c0, 0x323c, 0x0007, 0x81c1, 0x4e75]);
    check([0x203c, 0x8000, 0x0000, 0x323c, 0xffff, 0x81c1, 0x4e75]);
    const dz = check([0x7005, 0x7200, 0x80c1, 0x4e75]);
    expect(dz.state.stopReason).toBe("division-by-zero");
    expect(dz.wasmState.cycles).toBe(dz.state.cycles);
    expect(dz.state.cycles).toBeGreaterThan(0);
  });

  it("matches on shifts and rotates", () => {
    check([0x7001, 0xe948, 0x4e75]);
    check([0x323c, 0xfff8, 0xe441, 0x4e75]);
    check([0x203c, 0x4000, 0x0000, 0xe380, 0x4e75]);
    check([0x203c, 0xc000, 0x0000, 0xe380, 0x4e75]);
    check([0x323c, 0x8001, 0xe249, 0x4e75]);
    check([0x323c, 0x8001, 0x44fc, 0x0000, 0x7000, 0xe069, 0x4e75]);
    check([0x323c, 0x8001, 0x44fc, 0x0010, 0x7000, 0xe069, 0x4e75]);
    check([0x13fc, 0x0040, 0x00ff, 0x0010, 0xe1f9, 0x00ff, 0x0010, 0x4e75]);
    check([0x13fc, 0x0040, 0x00ff, 0x0010, 0xe1f9, 0x00ff, 0x0010, 0x1039, 0x00ff, 0x0010, 0x4e75]);
    // rotates with X
    check([0x303c, 0x8001, 0x44fc, 0x0013, 0xe350, 0x4e75]);
    check([0x303c, 0x0001, 0x44fc, 0x0000, 0xe250, 0x4e75]);
    check([0x303c, 0x8001, 0x44fc, 0x0000, 0xe358, 0x4e75]);
    check([0x303c, 0x0001, 0x44fc, 0x0000, 0xe258, 0x4e75]);
  });

  it("decodes static bit ops with the bit number before the EA extension word", () => {
    const decodeBytes = (bytes: number[]) => {
      const buffer = Buffer.from(bytes);
      const { instruction } = decodeM68kIrInstruction((address) => buffer[address], 0);
      return instruction;
    };
    // bset #1, 24(a0): 08e8 0001 0018 (не bset #0x18, 1(a0)).
    const disp = decodeBytes([0x08, 0xe8, 0x00, 0x01, 0x00, 0x18]);
    expect(disp).toMatchObject({
      kind: "bit",
      operation: "bset",
      dynamic: false,
      bit: 1,
      dst: { kind: "disp", register: 0, displacement: 24 },
    });
    expect(disp.byteLength).toBe(6);
    // btst #5, 0x0010.w: 0838 0005 0010.
    expect(decodeBytes([0x08, 0x38, 0x00, 0x05, 0x00, 0x10])).toMatchObject({
      kind: "bit",
      operation: "btst",
      dynamic: false,
      bit: 5,
      dst: { kind: "absw", displacement: 0x10 },
    });
    // bclr #2, 0x00ff0010.l: 08b9 0002 00ff 0010.
    expect(decodeBytes([0x08, 0xb9, 0x00, 0x02, 0x00, 0xff, 0x00, 0x10])).toMatchObject({
      kind: "bit",
      operation: "bclr",
      dynamic: false,
      bit: 2,
      dst: { kind: "absl", address: 0x00ff0010 },
    });
    // bchg #3, 4(a0,d1.w): 0870 0003 0410 (одно слово расширения: disp=4, D1.w).
    expect(decodeBytes([0x08, 0x70, 0x00, 0x03, 0x04, 0x10])).toMatchObject({
      kind: "bit",
      operation: "bchg",
      dynamic: false,
      bit: 3,
      dst: { kind: "indexed", register: 0, extension: 0x0410 },
    });
    // Динамический bset d1,24(a0): 03e8 0018 — бит из регистра, disp=24.
    expect(decodeBytes([0x03, 0xe8, 0x00, 0x18])).toMatchObject({
      kind: "bit",
      operation: "bset",
      dynamic: true,
      bitReg: 1,
      dst: { kind: "disp", register: 0, displacement: 24 },
    });
  });

  it("matches on bit operations, BCD, ADDX/SUBX, EXT/SWAP/EXG", () => {
    check([0x7001, 0x7200, 0x08c1, 0x0003, 0x0801, 0x0003, 0x0881, 0x0003, 0x4e75]);
    // Статические битовые операции с расширением EA: бит и displacement не должны меняться местами.
    check(
      [
        0x08e8, 0x0001, 0x0018, // bset #1,24(a0)
        0x08a8, 0x0000, 0x0018, // bclr #0,24(a0)
        0x0868, 0x0003, 0x0018, // bchg #3,24(a0)
        0x0828, 0x0005, 0x0018, // btst #5,24(a0)
        0x08f9, 0x0002, 0x00ff, 0x0020, // bset #2,0x00ff0020.l
        0x0838, 0x0006, 0x0021, // btst #6,0x0021.w
        0x4e75,
      ],
      { a: [0x00ff0010, 0, 0, 0, 0, 0, 0, 0x00fffffc] },
      500,
      { 0x21: Buffer.from([0x40]) },
    );
    // Индексированная адресация: bset #2,4(a0,d1.w), d1=2 -> байт по 0x00ff0016.
    check(
      [0x7202, 0x08f0, 0x0002, 0x0410, 0x4e75],
      { a: [0x00ff0010, 0, 0, 0, 0, 0, 0, 0x00fffffc], initialMemory: [{ address: 0x00ff0016, value: 0x01, size: 1 }] },
    );
    // Динамическая битовая операция с displacement: moveq #5,d1; bset d1,24(a0).
    check(
      [0x7205, 0x03e8, 0x0018, 0x4e75],
      { a: [0x00ff0010, 0, 0, 0, 0, 0, 0, 0x00fffffc] },
    );
    check([0x7015, 0x7227, 0xc300, 0x4e75]);
    check([0x7042, 0x7215, 0x8101, 0x4e75]);
    check([0x7015, 0x4800, 0x4e75]);
    check([0x203c, 0xffff, 0xffff, 0x7200, 0x44fc, 0x001f, 0xd380, 0x4e75]);
    check([0x203c, 0x1234, 0x5678, 0x4840, 0x4880, 0x48c0, 0x4e75]);
    check([0x203c, 0x1234, 0x5678, 0xc141, 0xc149, 0xc189, 0x4e75], { a: [0x11111111, 0x22222222, 0, 0, 0, 0, 0, 0x00fffffc] });
    // dynamic bit ops on d0 and memory
    check([0x7205, 0x03c0, 0x0300, 0x4e75], { d: [0x12345678, 5] });
    check(
      [0x08d0, 0x0007, 0x0850, 0x0007, 0x0810, 0x0007, 0x4e75],
      { a: [0x00ff0010, 0, 0, 0, 0, 0, 0, 0x00fffffc], initialMemory: [{ address: 0x00ff0010, value: 0, size: 4 }] },
    );
    // predecrement ABCD/SBCD
    check(
      [0xc308, 0x4e75],
      { a: [0x00ff0011, 0x00ff0013, 0, 0, 0, 0, 0, 0x00fffffc], initialMemory: [{ address: 0x00ff0010, value: 0x15, size: 1 }, { address: 0x00ff0012, value: 0x27, size: 1 }] },
    );
    check(
      [0x8308, 0x4e75],
      { a: [0x00ff0011, 0x00ff0013, 0, 0, 0, 0, 0, 0x00fffffc], initialMemory: [{ address: 0x00ff0010, value: 0x42, size: 1 }, { address: 0x00ff0012, value: 0x15, size: 1 }] },
    );
    // ADDX/SUBX memory predecrement and CMPM
    check(
      [0xd308, 0x4e75],
      { a: [0x00ff0011, 0x00ff0013, 0, 0, 0, 0, 0, 0x00fffffc], sr: 0x2710, initialMemory: [{ address: 0x00ff0010, value: 0xffff, size: 2 }, { address: 0x00ff0012, value: 0x0001, size: 2 }] },
    );
    check(
      [0x9308, 0x4e75],
      { a: [0x00ff0011, 0x00ff0013, 0, 0, 0, 0, 0, 0x00fffffc], sr: 0x2700, initialMemory: [{ address: 0x00ff0010, value: 0x0001, size: 2 }, { address: 0x00ff0012, value: 0x0002, size: 2 }] },
    );
    check(
      [0xb308, 0x4e75],
      { a: [0x00ff0011, 0x00ff0013, 0, 0, 0, 0, 0, 0x00fffffc], initialMemory: [{ address: 0x00ff0010, value: 0x0001, size: 2 }, { address: 0x00ff0012, value: 0x0002, size: 2 }] },
    );
  });

  it("matches on MOVEM/MOVEP/LINK/JSR/LEA/PEA and control ops", () => {
    check([0x7001, 0x7202, 0x7400, 0x7600, 0x48e7, 0xc000, 0x4cdf, 0x000c, 0x4e75]);
    check([0x4e56, 0xfffc, 0x2d7c, 0x1122, 0x3344, 0xfffc, 0x202e, 0xfffc, 0x4e5e, 0x4e75]);
    // jsr abs.l 0x20a; nop; rts; rts
    check([0x4eb9, 0x0000, 0x020a, 0x4e71, 0x4e75, 0x4e75]);
    // bsr.s 0x206; nop; rts; rts
    check([0x6104, 0x4e71, 0x4e75, 0x4e75]);
    // jmp abs.l 0x206; rts; rts
    check([0x4ef9, 0x0000, 0x0206, 0x4e75, 0x4e75]);
    // lea 0x00ff0010.l,a0; pea (a0); move.l (sp)+,d1; rts
    check([0x41f9, 0x00ff, 0x0010, 0x4850, 0x221f, 0x4e75]);
    // movem normal: movem.l d0-d1,-(sp); movem.l (sp)+,d2-d3
    // movep: move.l #0x11223344,d0; movep.l d0,0(a0); movep.l 0(a0),d1; rts
    check(
      [0x203c, 0x1122, 0x3344, 0x01c8, 0x0000, 0x0348, 0x0000, 0x4e75],
      { a: [0x00ff0010, 0, 0, 0, 0, 0, 0, 0x00fffffc] },
    );
    // move to/from sr/ccr, usp
    check([0x203c, 0xdead, 0xbeef, 0x44fc, 0x0015, 0x40c0, 0x4e60, 0x4e68, 0x4e75], { a: [0, 0, 0, 0, 0, 0, 0, 0x00fffffc] });
    // swap twice returns original
    check([0x203c, 0x1234, 0x5678, 0x4840, 0x4e75]);
  });

  it("matches on branches, DBcc, Scc and CHK", () => {
    check([0x7003, 0x7200, 0x5281, 0x51c8, 0xfffc, 0x4e75]);
    check([0x7005, 0x7200, 0x9240, 0x57c2, 0x4e75]);
    check([0x70ff, 0x5280, 0x56c1, 0x57c2, 0x4e75]);
    // chk non-trap
    check([0x303c, 0x0005, 0x323c, 0x000a, 0x4181, 0x4e75]);
    // chk trap
    check([0x303c, 0x0014, 0x323c, 0x000a, 0x4181, 0x4e75]);
    // chk negative trap
    check([0x303c, 0xffff, 0x323c, 0x000a, 0x4181, 0x4e75]);
    // Bcc taken/not taken with X preserved
    check([0x44fc, 0x0010, 0x7001, 0x4a80, 0x6204, 0x4e71, 0x4e71, 0x4e75]);
  });

  it("matches on STOP/ILLEGAL/TRAP/TRAPV/line exceptions and unsupported opcodes", () => {
    check([0x4e72, 0x2700]);
    check([0x4afc]);
    check([0x4e40]);
    check([0xa000]);
    check([0xf000]);
    check([0x44fc, 0x0002, 0x4e76, 0x4e75]);
    check([0x44fc, 0x0000, 0x4e76, 0x4e75]);
    check([0x4e74]);
    check([0x1040]);
    check([0x4e98]);
    check([0x4ea0]);
    check([0x4ed8]);
    check([0x50fa, 0x0002]);
  });

  it("matches on odd-address faults and step/cycle limits", () => {
    const oddRead = check([0x3039, 0x00ff, 0x0001, 0x4e75]);
    expect(oddRead.state.stopReason).toBe("address-error");
    const oddWrite = check([0x33fc, 0x0001, 0x00ff, 0x0001, 0x4e75]);
    expect(oddWrite.state.stopReason).toBe("address-error");
    const limited = check([0x60fe], {}, 10);
    expect(limited.state.stopReason).toBe("step-limit");
    expect(limited.state.halted).toBe(false);
  });
});

describe("m68k IR (11.1): extended instruction coverage", () => {
  const check = (words: number[], init: InitState = {}, maxSteps = 1000, extra: Record<number, Buffer> = {}) => {
    const result = compareWithEmulator(words, maxSteps, extra, init);
    expectMatchesReference(result.reference, result.state);
    expectMatchesReference(result.reference, result.wasmState);
    expect(result.state.halted).toBe(result.reference.halted);
    expect(result.wasmState.halted).toBe(result.reference.halted);
    expect(Array.from(result.memory.ram)).toEqual(Array.from(result.wasmMemory.ram));
    expect(result.wasmState.cycles).toBe(result.state.cycles);
    return result;
  };

  it("matches unary operations and CCR/SR logic", () => {
    check([
      0x44fc, 0x001f, 0x303c, 0x8000, 0x4440, 0x4640, 0x4000, 0x4ac0, 0x4240, 0x4a40, 0x4e75,
    ]);
    check([
      0x003c, 0x0011, 0x023c, 0x0014, 0x0a3c, 0x0005,
      0x007c, 0x0004, 0x027c, 0xffef, 0x0a7c, 0x0001,
      0x40c0, 0x46fc, 0x2704, 0x4e75,
    ]);
  });

  it("matches dynamic shifts, MOVEM variants and indirect JMP/JSR", () => {
    check([0x7203, 0x203c, 0x8000, 0x0001, 0xe3a0, 0x4e75]);
    check([0x7205, 0x203c, 0x8000, 0x0001, 0xe3a8, 0x4e75]);
    check([0x7205, 0x203c, 0x8000, 0x0001, 0xe2a8, 0x4e75]);
    check([0x7203, 0x203c, 0x8000, 0x0001, 0xe2b0, 0x4e75]);
    check(
      [0x48d0, 0x0003, 0x4cd0, 0x000c, 0x4e75],
      { d: [0xaaaa5555, 0x12345678], a: [0x00ff0010, 0, 0, 0, 0, 0, 0, 0x00fffffc] },
    );
    check(
      [0x48d0, 0x0003, 0x4cd0, 0x000c, 0x4e75],
      { d: [0x00008000, 0x0000ffff], a: [0x00ff0010, 0, 0, 0, 0, 0, 0, 0x00fffffc] },
    );
    // jsr (a0) after movea.l #0x20c,a0
    check([0x207c, 0x0000, 0x020c, 0x4e90, 0x4e71, 0x4e75, 0x4e75]);
    // jmp (a0) after movea.l #0x20a,a0
    check([0x207c, 0x0000, 0x020a, 0x4ed0, 0x4e71, 0x4e75]);
  });
});

describe("native core AOT (11.1)", () => {
  it("compiles ROM windows to IR + TS + WASM and seals the manifest", () => {
    const rom = romWith([0x7005, 0x5680, 0x4e75]);
    rom.writeUInt16BE(0x7201, 0x210);
    rom.writeUInt16BE(0x4e75, 0x212);
    const result = compileNativeCore(rom, [
      { id: "entry:0x000200", name: "entry", address: 0x200, instructionCount: 3 },
      { id: "helper:0x000210", name: "helper", address: 0x210, instructionCount: 2 },
    ]);
    expect(result.manifest.functions).toHaveLength(2);
    expect(result.manifest.functions[0].entryAddress).toBe(0x200);
    expect(result.manifest.functions[0].instructionCount).toBe(3);
    expect(result.manifest.contentHash).toBe(computeNativeCoreHash(result.manifest));
    expect(result.manifest.rom.size).toBe(rom.length);
    expect(result.files.length).toBe(6);
    for (const fn of result.manifest.functions) {
      expect(fn.irFile).toMatch(/\.core\.ir\.json$/);
      expect(fn.typescriptFile).toMatch(/\.core\.ts$/);
      expect(fn.wasmFile).toMatch(/\.core\.wasm$/);
      expect(fn.typescriptSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(fn.wasmSha256).toMatch(/^[0-9a-f]{64}$/);
    }
    const parsed = parseNativeCoreManifestJson(stringifyNativeCoreManifest(result.manifest));
    expect(parsed).toEqual(result.manifest);
    // wasm is valid and executes the compiled entry
    const wasmFile = result.files.find((file) => file.path === "entry_0x000200.core.wasm");
    expect(wasmFile).toBeDefined();
    expect(WebAssembly.validate(wasmFile!.content as unknown as BufferSource)).toBe(true);
    const core = loadM68kWasmModule(wasmFile!.content as Uint8Array);
    const ir = result.functions[0].program;
    expect(ir.instructions.map((inst) => inst.kind)).toEqual(["moveq", "alu", "rts"]);
    const memory = new GenesisMemory(rom);
    const state = {
      d: [0, 0, 0, 0, 0, 0, 0, 0],
      a: [0, 0, 0, 0, 0, 0, 0, 0x00fffff8],
      sr: 0x2700,
      pc: 0x200,
      usp: 0,
      ssp: 0x00fffffc,
      steps: 0,
      cycles: 0,
      halted: false,
      stopReason: null as string | null,
      refreshCycles: 62,
    };
    core.run(memory, state, { maxSteps: 20 });
    expect(state.stopReason).toBe("returned");
    expect(state.d[0]).toBe(8);
  });

  it("rejects invalid requests and tampered manifests", () => {
    const rom = romWith([0x4e75]);
    expect(() => compileNativeCore(rom, [])).toThrow(NativeCoreError);
    expect(() =>
      compileNativeCore(rom, [
        { id: "a", address: 0x200, instructionCount: 1 },
        { id: "a", address: 0x202, instructionCount: 1 },
      ]),
    ).toThrow(/duplicate/);
    expect(() => compileNativeCore(rom, [{ id: "a", address: 0x201, instructionCount: 1 }])).toThrow(/even/);
    expect(() => compileNativeCore(rom, [{ id: "a", address: 0x5000, instructionCount: 1 }])).toThrow(/outside ROM/);
    expect(() => buildM68kIrProgram(rom, { entryAddress: 0x5000, instructionCount: 1 })).toThrow(/outside ROM/);
    expect(() => compileNativeCore(rom, [{ id: "a", address: 0x200, instructionCount: 0 }])).toThrow(/instructionCount/);
    const result = compileNativeCore(rom, [{ id: "entry", address: 0x200, instructionCount: 1 }]);
    expect(() => parseNativeCoreManifest({ ...result.manifest, contentHash: "0".repeat(64) })).toThrow(
      NativeCoreValidationError,
    );
    expect(() => parseNativeCoreManifestJson("{bad")).toThrow(NativeCoreValidationError);
  });
});

describe("m68k IR (11.1): limits, large windows, warnings and extra instructions", () => {
  it("handles large valid windows (3000 NOP) in IR and WASM without stack overflow", () => {
    const count = 3000;
    const rom = Buffer.alloc(0x2000);
    rom.writeUInt32BE(0x00fffffc, 0);
    rom.writeUInt32BE(0x200, 4);
    for (let i = 0; i < count; i++) rom.writeUInt16BE(0x4e71, 0x200 + i * 2);
    const program = buildM68kIrProgram(rom, { entryAddress: 0x200, instructionCount: count });
    expect(program.instructions).toHaveLength(count);
    const wasm = emitM68kWasm(program);
    expect(WebAssembly.validate(wasm as unknown as BufferSource)).toBe(true);
    const core = loadM68kWasmModule(wasm);
    const memory = new GenesisMemory(rom);
    const state = {
      d: [0, 0, 0, 0, 0, 0, 0, 0],
      a: [0, 0, 0, 0, 0, 0, 0, 0x00fffff8],
      sr: 0x2700,
      pc: 0x200,
      usp: 0,
      ssp: 0x00fffffc,
      steps: 0,
      cycles: 0,
      halted: false,
      stopReason: null as string | null,
      refreshCycles: 62,
    };
    core.run(memory, state, { maxSteps: 5 });
    expect(state.stopReason).toBe("step-limit");
    expect(state.steps).toBe(5);
    expect(state.pc).toBe(0x200 + 5 * 2);
  });

  it("truncates IR and native-core warnings deterministically instead of failing validation", () => {
    const irRom = Buffer.alloc(0x1000);
    irRom.writeUInt32BE(0x200, 4);
    for (let i = 0; i < 1500; i++) irRom.writeUInt16BE(0x4e74, 0x200 + i * 2);
    const program = buildM68kIrProgram(irRom, { entryAddress: 0x200, instructionCount: 1500 });
    expect(program.instructions).toHaveLength(1500);
    expect(program.warnings.length).toBeLessThanOrEqual(1024);
    expect(program.warnings.at(-1)).toMatch(/omitted/);

    const aotRom = Buffer.alloc(0x1000);
    aotRom.writeUInt32BE(0x200, 4);
    for (let i = 0; i < 300; i++) aotRom.writeUInt16BE(0x4e74, 0x200 + i * 2);
    const result = compileNativeCore(aotRom, [{ id: "entry", address: 0x200, instructionCount: 300 }]);
    expect(result.manifest.functions[0].warnings.length).toBeLessThanOrEqual(256);
    expect(result.manifest.functions[0].warnings.at(-1)).toMatch(/omitted/);
    expect(result.manifest.warnings.length).toBeLessThanOrEqual(1024);
    expect(parseNativeCoreManifestJson(result.manifestJson)).toEqual(result.manifest);
  });

  it("matches on RTE/RTR/RESET, cycle-limit and MOVEM.W/MOVEP.W", () => {
    const rte = compareWithEmulator([0x2e7c, 0x00ff, 0x0010, 0x4e73, 0x4e75], 1000, {}, {
      initialMemory: [
        { address: 0x00ff0010, value: 0x2710, size: 2 },
        { address: 0x00ff0012, value: 0x208, size: 4 },
      ],
    });
    expectMatchesReference(rte.reference, rte.state);
    expectMatchesReference(rte.reference, rte.wasmState);
    const rtr = compareWithEmulator([0x2e7c, 0x00ff, 0x0010, 0x4e77, 0x4e75], 1000, {}, {
      initialMemory: [
        { address: 0x00ff0010, value: 0x0015, size: 2 },
        { address: 0x00ff0012, value: 0x208, size: 4 },
      ],
    });
    expectMatchesReference(rtr.reference, rtr.state);
    expectMatchesReference(rtr.reference, rtr.wasmState);
    const reset = compareWithEmulator([0x4e70, 0x4e75], 1000);
    expectMatchesReference(reset.reference, reset.state);
    expectMatchesReference(reset.reference, reset.wasmState);
    const limited = compareWithEmulator([0x60fe], 1000, {}, {}, 25);
    expect(limited.reference.stopReason).toBe("cycle-limit");
    expectMatchesReference(limited.reference, limited.state);
    expectMatchesReference(limited.reference, limited.wasmState);
    expect(limited.state.halted).toBe(false);
    expect(limited.state.cycles).toBeGreaterThanOrEqual(25);
    // MOVEM.W (word load sign extends into registers)
    const movemW = compareWithEmulator([0x4890, 0x0003, 0x4c90, 0x000c, 0x4e75], 1000, {}, {
      d: [0x12348000, 0xabcd7fff, 0, 0],
      a: [0x00ff0010, 0, 0, 0, 0, 0, 0, 0x00fffffc],
    });
    expectMatchesReference(movemW.reference, movemW.state);
    expectMatchesReference(movemW.reference, movemW.wasmState);
    // MOVEP.W
    const movepW = compareWithEmulator([0x0188, 0x0000, 0x0308, 0x0000, 0x4e75], 1000, {}, {
      d: [0xabcd1234, 0, 0, 0],
      a: [0x00ff0010, 0, 0, 0, 0, 0, 0, 0x00fffffc],
    });
    expectMatchesReference(movepW.reference, movepW.state);
    expectMatchesReference(movepW.reference, movepW.wasmState);
  });

  it("WASM-ядро устойчиво пересекает границу 2^32 для cycles/refreshCycles/steps", () => {
    const rom = romWith([0x60fe]); // bra.s *
    const program = buildM68kIrProgram(rom, {
      entryAddress: 0x200,
      instructionCount: 1,
      stopAtTerminator: false,
    });
    const makeState = (baseCycles: number, baseSteps: number) => ({
      d: [0, 0, 0, 0, 0, 0, 0, 0],
      a: [0, 0, 0, 0, 0, 0, 0, 0x00fffffc],
      sr: 0x2700,
      pc: 0x200,
      usp: 0,
      ssp: 0x00fffffc,
      steps: baseSteps,
      cycles: baseCycles,
      refreshCycles: baseCycles + 62,
      halted: false,
      stopReason: null as string | null,
    });
    const baseCycles = 0xfffffff0;
    const baseSteps = 0xfffffff8;
    const maxCycles = baseCycles + 100;
    const maxSteps = baseSteps + 100;
    const byCycles = makeState(baseCycles, baseSteps);
    const core = loadM68kWasmModule(emitM68kWasm(program));
    core.run(new GenesisMemory(rom), byCycles, { maxCycles, maxSteps });
    expect(byCycles.stopReason).toBe("cycle-limit");
    expect(byCycles.cycles).toBeGreaterThanOrEqual(maxCycles);
    expect(byCycles.cycles).toBeLessThan(maxCycles + 64);
    expect(byCycles.cycles).toBeGreaterThan(0xffffffff);
    expect(byCycles.steps).toBeGreaterThan(0xffffffff);
    // Порог refresh после пересечения = cycles на срабатывании (base+70) + 128.
    expect(byCycles.refreshCycles).toBe(baseCycles + 70 + 128);

    const bySteps = makeState(baseCycles, baseSteps);
    const stepCore = loadM68kWasmModule(emitM68kWasm(program));
    stepCore.run(new GenesisMemory(rom), bySteps, { maxSteps: baseSteps + 15 });
    expect(bySteps.stopReason).toBe("step-limit");
    expect(bySteps.steps).toBe(baseSteps + 15);
    expect(bySteps.steps).toBeGreaterThan(0xffffffff);
    expect(bySteps.cycles).toBeGreaterThan(baseCycles);

    // Ненулевой лимит, кратный 2^32 (младшие 32 бита = 0), не должен стать «без лимита».
    const exactLimit = makeState(baseCycles, baseSteps);
    loadM68kWasmModule(emitM68kWasm(program)).run(new GenesisMemory(rom), exactLimit, {
      maxSteps: baseSteps + 100,
      maxCycles: 0x100000000,
    });
    expect(exactLimit.stopReason).toBe("cycle-limit");
    expect(exactLimit.cycles).toBeGreaterThanOrEqual(0xffffffff);
    expect(exactLimit.cycles).toBeLessThan(0x100000100);

    // Точная граница 2^32 при базе 0xffffffff: +1 шаг и +1 такт не должны стать 0-лимитом.
    const exactBase = makeState(0xffffffff, 0xffffffff);
    loadM68kWasmModule(emitM68kWasm(program)).run(new GenesisMemory(rom), exactBase, {
      maxSteps: 0x100000000,
      maxCycles: 0x100000001,
    });
    expect(exactBase.stopReason).toBe("step-limit");
    expect(exactBase.steps).toBe(0x100000000);
    expect(exactBase.cycles).toBeGreaterThan(0xffffffff);

    const exactCycleBase = makeState(0xffffffff, 0);
    loadM68kWasmModule(emitM68kWasm(program)).run(new GenesisMemory(rom), exactCycleBase, {
      maxSteps: 100,
      maxCycles: 0x100000000,
    });
    expect(exactCycleBase.stopReason).toBe("cycle-limit");
    expect(exactCycleBase.cycles).toBeGreaterThan(0xffffffff);
    expect(exactCycleBase.steps).toBeLessThan(100);

    // maxCycles позади текущих тактов — немедленный cycle-limit без исполнения.
    const behindCycles = makeState(100, 0);
    loadM68kWasmModule(emitM68kWasm(program)).run(new GenesisMemory(rom), behindCycles, {
      maxSteps: 100,
      maxCycles: 50,
    });
    expect(behindCycles.stopReason).toBe("cycle-limit");
    expect(behindCycles.cycles).toBe(100);
    expect(behindCycles.steps).toBe(0);

    // maxSteps=0 — немедленный step-limit; maxCycles=0 — без лимита тактов.
    const zeroSteps = makeState(0, 0);
    loadM68kWasmModule(emitM68kWasm(program)).run(new GenesisMemory(rom), zeroSteps, {
      maxSteps: 0,
      maxCycles: 0,
    });
    expect(zeroSteps.stopReason).toBe("step-limit");
    expect(zeroSteps.steps).toBe(0);
    expect(zeroSteps.cycles).toBe(0);
  });
});
