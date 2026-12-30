import { describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";
import ts from "typescript";
import {
  linkM68kProgram,
  parseM68kLinkedProgram,
  parseM68kLinkedProgramJson,
  stringifyM68kLinkedProgram,
  computeM68kLinkedProgramHash,
  M68kLinkedProgramValidationError,
  M68kLinkerError,
  m68kLinkedProgramSchema,
} from "@ai-gen-reverser/extractor/core/m68k-linked-program.js";
import {
  compileLinkedCore,
  parseLinkedCoreManifest,
  parseLinkedCoreManifestJson,
  computeLinkedCoreHash,
  LinkedCoreError,
  LinkedCoreValidationError,
} from "@ai-gen-reverser/extractor/core/m68k-linked-core.js";
import { M68K_WASM_STOP_REASONS } from "@ai-gen-reverser/extractor/core/m68k-wasm-backend.js";
import { loadM68kWasmModule } from "@ai-gen-reverser/extractor/core/m68k-wasm-backend.js";
import { GenesisMemory, runM68kEmulator } from "@ai-gen-reverser/extractor/core/m68k-emulator.js";
import type { M68kLinkProgramOptions } from "@ai-gen-reverser/extractor/core/m68k-linked-program.js";

const ROM_SIZE = 0x2000;

describe("m68k-linked-core error wrapping", () => {
  it("wraps linker errors in LinkedCoreError", () => {
    expect(() => compileLinkedCore(new Uint8Array(4))).toThrow(LinkedCoreError);
  });
});

function putWord(rom: Buffer, offset: number, ...words: number[]): void {
  words.forEach((word, index) => rom.writeUInt16BE(word & 0xffff, offset + index * 2));
}

function putLong(rom: Buffer, offset: number, value: number): void {
  rom.writeUInt32BE(value >>> 0, offset);
}

function buildLinkedRom(): Buffer {
  const rom = Buffer.alloc(ROM_SIZE);
  putLong(rom, 0, 0x00fffffc); // initialSSP
  putLong(rom, 4, 0x00000200); // reset PC
  putLong(rom, 30 * 4, 0x00000500); // VBlank vector
  putLong(rom, 31 * 4, 0x00000510); // VBlank end handler

  // 0x200 reset: jsr 0x300; jsr 0x400; jsr 0x600; jsr 0x700; rts
  putWord(rom, 0x200, 0x4eb9);
  putLong(rom, 0x202, 0x00000300);
  putWord(rom, 0x206, 0x4eb9);
  putLong(rom, 0x208, 0x00000400);
  putWord(rom, 0x20c, 0x4eb9);
  putLong(rom, 0x20e, 0x00000600);
  putWord(rom, 0x212, 0x4eb9);
  putLong(rom, 0x214, 0x00000700);
  putWord(rom, 0x218, 0x4e75); // rts

  // 0x300: moveq #7,d0; rts
  putWord(rom, 0x300, 0x7007, 0x4e75);

  // 0x400: moveq #0,d0; lea 0x414(pc),a0; move.l (a0,d0.w),a1; jmp (a1)
  putWord(rom, 0x400, 0x7000);
  putWord(rom, 0x402, 0x41fa, 0x0010);
  putWord(rom, 0x406, 0x2270, 0x0000);
  putWord(rom, 0x40a, 0x4ed1);
  // 0x414: absolute32 jump table -> 0x420, 0x430, terminator 0
  putLong(rom, 0x414, 0x00000420);
  putLong(rom, 0x418, 0x00000430);
  putLong(rom, 0x41c, 0x00000000);
  putWord(rom, 0x420, 0x4e75); // rts
  putWord(rom, 0x430, 0x7001, 0x4e75); // moveq #1,d0; rts

  // 0x500 VBlank: nop; rts
  putWord(rom, 0x500, 0x4e71, 0x4e75);
  // 0x510 VBlank end handler: rts
  putWord(rom, 0x510, 0x4e75);

  // 0x600: movea.l #0x300,a0; jsr (a0); rts
  putWord(rom, 0x600, 0x207c);
  putLong(rom, 0x602, 0x00000300);
  putWord(rom, 0x606, 0x4e90, 0x4e75);

  // 0x700: move.l $00001000.l,d0; rts
  putWord(rom, 0x700, 0x2039);
  putLong(rom, 0x702, 0x00001000);
  putWord(rom, 0x706, 0x4e75);
  rom[0x1000] = 0xaa;
  rom[0x1001] = 0xbb;
  rom[0x1002] = 0xcc;
  rom[0x1003] = 0xdd;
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

function loadGeneratedTs(source: string): LoadedTsCore {
  const out = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, strict: true },
  });
  const exportsObject: Record<string, unknown> = {};
  const moduleObject = { exports: exportsObject };
  new Function("exports", "module", out.outputText)(exportsObject, moduleObject);
  return moduleObject.exports as unknown as LoadedTsCore;
}

function setupState(
  memory: GenesisMemory,
  core: LoadedTsCore,
  options: { pc: number; d?: number[]; a?: number[]; sr?: number; sentinel?: boolean },
) {
  const d = [0, 0, 0, 0, 0, 0, 0, 0];
  const a = [0, 0, 0, 0, 0, 0, 0, 0x00fffffc];
  for (let i = 0; i < 8; i++) {
    if (options.d?.[i] !== undefined) d[i] = options.d[i]! >>> 0;
    if (options.a?.[i] !== undefined) a[i] = options.a[i]! >>> 0;
  }
  if (options.sentinel !== false) {
    a[7] = (a[7] - 4) >>> 0;
    memory.writeInitial(a[7], 0, 4);
  }
  const state = core.createM68kCoreState({
    d,
    a,
    sr: options.sr ?? 0x2700,
    pc: options.pc,
    ssp: 0x00fffffc,
    usp: 0,
  });
  return state;
}

function runBothCores(
  rom: Buffer,
  options: { pc?: number; d?: number[]; a?: number[]; maxSteps?: number; compileOptions?: M68kLinkProgramOptions } = {},
) {
  const compiled = compileLinkedCore(rom, options.compileOptions ?? {});
  const tsCore = loadGeneratedTs(compiled.typescript);
  const wasmCore = loadM68kWasmModule(compiled.wasm);
  const tsMemory = new GenesisMemory(rom);
  const wasmMemory = new GenesisMemory(rom);
  const tsState = setupState(tsMemory, tsCore, {
    pc: options.pc ?? compiled.linked.entryAddress,
    ...(options.d ? { d: options.d } : {}),
    ...(options.a ? { a: options.a } : {}),
  });
  const wasmState = setupState(wasmMemory, tsCore, {
    pc: options.pc ?? compiled.linked.entryAddress,
    ...(options.d ? { d: options.d } : {}),
    ...(options.a ? { a: options.a } : {}),
  });
  tsCore.runM68kCore(tsMemory, tsState, { maxSteps: options.maxSteps ?? 10_000 });
  wasmCore.run(wasmMemory, wasmState as never, { maxSteps: options.maxSteps ?? 10_000 });
  return { compiled, tsCore, tsState, wasmState, tsMemory, wasmMemory };
}

describe("m68k linked program (11.2)", () => {
  it("links vectors, direct/indirect calls, jump tables and ROM data segments", () => {
    const rom = buildLinkedRom();
    const program = linkM68kProgram(rom);

    expect(program.schemaVersion).toBe(1);
    expect(program.format).toBe("m68k-linked-program");
    expect(program.entryAddress).toBe(0x200);
    expect(program.initialSsp).toBe(0x00fffffc);
    expect(program.rom).toMatchObject({ size: rom.length });
    expect(program.vectors[1]).toMatchObject({ name: "resetPC", address: 0x200, isCodeTarget: true });
    expect(program.vectors[30]).toMatchObject({ name: "interruptLevel6", address: 0x500, isCodeTarget: true });

    // Функции: reset, 0x300, 0x400, таблица (0x420/0x430), 0x500/0x510, 0x600, 0x700.
    const entries = program.functions.map((fn) => fn.entryAddress);
    expect(entries).toEqual(expect.arrayContaining([0x200, 0x300, 0x400, 0x420, 0x430, 0x500, 0x510, 0x600, 0x700]));
    const reset = program.functions.find((fn) => fn.entryAddress === 0x200)!;
    expect(reset.sources).toContain("reset");
    expect(reset.vectorIndices).toContain(1);
    expect(reset.region).toBe("rom");
    expect(reset.instructions[0]).toMatchObject({ kind: "jump", isCall: true, target: { kind: "absl", address: 0x300 } });

    // Jump-таблица и сегмент данных.
    expect(program.jumpTables).toHaveLength(1);
    expect(program.jumpTables[0]).toMatchObject({
      instructionAddress: 0x406,
      tableAddress: 0x414,
      entrySize: 4,
      interpretation: "absolute32",
      relativeBase: null,
      entryCount: 2,
      targets: [0x420, 0x430],
    });
    const tableSegment = program.dataSegments.find((segment) => segment.startAddress === 0x414)!;
    expect(tableSegment).toMatchObject({ endAddress: 0x41c, kind: "jump-table" });
    expect(Buffer.from(tableSegment.bytesBase64, "base64")).toEqual(
      Buffer.from([0x00, 0x00, 0x04, 0x20, 0x00, 0x00, 0x04, 0x30]),
    );

    const dataSegment = program.dataSegments.find((segment) => segment.startAddress === 0x1000)!;
    expect(dataSegment).toMatchObject({ endAddress: 0x1004, kind: "referenced-data" });
    expect(Buffer.from(dataSegment.bytesBase64, "base64")).toEqual(Buffer.from([0xaa, 0xbb, 0xcc, 0xdd]));
    expect(dataSegment.references).toEqual([{ instructionAddress: 0x700, kind: "abs" }]);

    // Косвенные вызовы: jump-таблица (target-set) и косвенный JSR через константу A0 (code-bounds).
    const tableSite = program.indirectSites.find((site) => site.instructionAddress === 0x40a)!;
    expect(tableSite).toMatchObject({
      mnemonic: "jmp",
      isCall: false,
      check: "target-set",
      resolvedTargets: [0x420, 0x430],
    });
    expect(tableSite.bounds.length).toBeGreaterThan(0);
    const indirectCall = program.indirectSites.find((site) => site.instructionAddress === 0x606)!;
    expect(indirectCall).toMatchObject({
      mnemonic: "jsr",
      isCall: true,
      check: "code-bounds",
      resolvedTargets: [0x300],
    });

    // Код-регионы не включают данные таблицы (0x414..0x41c — разрыв).
    expect(program.codeRegions.some((region) => region.startAddress === 0x414)).toBe(false);
    expect(program.codeRegions.some((region) => region.startAddress <= 0x400 && region.endAddress >= 0x40c)).toBe(true);

    // Валидация/round-trip/hash/детерминизм.
    expect(program.contentHash).toBe(computeM68kLinkedProgramHash(program));
    expect(parseM68kLinkedProgram(program)).toEqual(program);
    expect(parseM68kLinkedProgramJson(stringifyM68kLinkedProgram(program))).toEqual(program);
    expect(m68kLinkedProgramSchema.parse(program)).toMatchObject({ format: "m68k-linked-program" });
    const again = linkM68kProgram(rom);
    expect(again.contentHash).toBe(program.contentHash);
    expect(stringifyM68kLinkedProgram(again)).toBe(stringifyM68kLinkedProgram(program));
  });

  it("executes the linked program in TS and WASM backends and matches the emulator", () => {
    const rom = buildLinkedRom();
    const { tsState, wasmState } = runBothCores(rom);
    const reference = runM68kEmulator(rom, { maxSteps: 10_000, sentinelReturn: true });

    for (const state of [tsState, wasmState]) {
      expect(state.stopReason).toBe("returned");
      expect(state.stopReason).toBe(reference.stopReason);
      expect(state.d).toEqual(reference.registers.d);
      expect(state.a).toEqual(reference.registers.a);
      expect(state.sr & 0xffff).toBe(reference.registers.sr & 0xffff);
      expect(state.steps).toBe(reference.steps);
      // Этап 12.6: точные такты GPGX для всего linked-прогона (TS и WASM совпадают).
      expect(state.cycles).toBe(274);
    }
    expect(tsState.cycles).toBe(wasmState.cycles);
    // reset: jsr 0x300 (d0=7); jsr 0x400 (table -> 0x420 rts); jsr 0x600 (jsr (a0) -> 0x300 d0=7);
    // jsr 0x700 (d0 = data.long 0xaabbccdd)
    expect(tsState.d[0]).toBe(0xaabbccdd);
    expect(tsState.d[0]).toBe(reference.registers.d[0]);
  });

  it("seeds code entry points from stored pointers and rejects false pointer candidates", () => {
    const buildPointerRom = (target: number, writeTarget: (rom: Buffer) => void): Buffer => {
      const rom = Buffer.alloc(0x1000);
      putLong(rom, 0, 0x00fffffc);
      putLong(rom, 4, 0x00000200);
      // 0x200: move.l #target,$00000800.l; rts
      putWord(rom, 0x200, 0x23fc);
      putLong(rom, 0x202, target);
      putLong(rom, 0x206, 0x00000800);
      putWord(rom, 0x20a, 0x4e75);
      writeTarget(rom);
      return rom;
    };

    // Позитив: граница кода (RTS перед 0x300) + линейный проход до терминатора.
    const validRom = buildPointerRom(0x300, (rom) => {
      putWord(rom, 0x2fe, 0x4e75);
      putWord(rom, 0x300, 0x7007, 0x4e75); // moveq #7,d0; rts
    });
    const valid = linkM68kProgram(validRom);
    const pointerFn = valid.functions.find((fn) => fn.entryAddress === 0x300);
    expect(pointerFn).toBeDefined();
    expect(pointerFn!.sources).toContain("pointer");
    expect(pointerFn!.instructions.map((inst) => inst.kind)).toEqual(["moveq", "rts"]);

    // Негатив: цель указывает на данные/невалидную инструкцию (ILLEGAL).
    const dataRom = buildPointerRom(0x300, (rom) => {
      putWord(rom, 0x2fe, 0x4e75);
      putWord(rom, 0x300, 0x4afc);
    });
    const data = linkM68kProgram(dataRom);
    expect(data.functions.some((fn) => fn.entryAddress === 0x300 && fn.sources.includes("pointer"))).toBe(false);

    // Негатив: указатель в середину инструкции (0x302 внутри move.l #imm,d0).
    const midRom = buildPointerRom(0x302, (rom) => {
      putWord(rom, 0x2fe, 0x4e75);
      putWord(rom, 0x300, 0x203c, 0x1234, 0x5678, 0x4e75);
    });
    const mid = linkM68kProgram(midRom);
    expect(mid.functions.some((fn) => fn.sources.includes("pointer"))).toBe(false);

    // Негатив: линейный проход не находит терминатор за 128 инструкций.
    const endlessRom = buildPointerRom(0x300, (rom) => {
      putWord(rom, 0x2fe, 0x4e75);
      for (let i = 0; i < 130; i++) putWord(rom, 0x300 + i * 2, 0x4e71);
    });
    const endless = linkM68kProgram(endlessRom);
    expect(endless.functions.some((fn) => fn.entryAddress === 0x300 && fn.sources.includes("pointer"))).toBe(false);
  });

  it("seeds PEA-pushed return address after an unconditional branch as code", () => {
    const rom = Buffer.alloc(0x1000);
    putLong(rom, 0, 0x00fffffc);
    putLong(rom, 4, 0x00000200);
    // 0x200: jsr 0x300; rts
    putWord(rom, 0x200, 0x4eb9);
    putLong(rom, 0x202, 0x00000300);
    putWord(rom, 0x206, 0x4e75);
    // 0x300: pea 0x310(pc) (pcBase = 0x302, disp = 0x0e); nop*5; bra.s 0x320; 0x310: addq.l #1,d0; rts
    putWord(rom, 0x300, 0x487a, 0x000e);
    for (let i = 0; i < 5; i++) putWord(rom, 0x304 + i * 2, 0x4e71);
    putWord(rom, 0x30e, 0x6010);
    putWord(rom, 0x310, 0x5280, 0x4e75);
    // 0x320: moveq #41,d0; rts (rts возвращается на push-адрес 0x310)
    putWord(rom, 0x320, 0x7029, 0x4e75);

    const linked = linkM68kProgram(rom);
    const retFn = linked.functions.find((fn) => fn.entryAddress === 0x310);
    expect(retFn).toBeDefined();
    expect(retFn!.sources).toContain("pointer");
    expect(retFn!.instructions.map((inst) => inst.kind)).toEqual(["alu", "rts"]);
    expect(linked.dataSegments.some((seg) => seg.startAddress <= 0x310 && seg.endAddress > 0x310)).toBe(false);

    const { tsState, wasmState } = runBothCores(rom);
    const reference = runM68kEmulator(rom, { maxSteps: 10_000, sentinelReturn: true });
    for (const state of [tsState, wasmState]) {
      expect(state.stopReason).toBe("returned");
      expect(state.d[0]).toBe(42);
      expect(state.d).toEqual(reference.registers.d);
      expect(state.a).toEqual(reference.registers.a);
      expect(state.sr & 0xffff).toBe(reference.registers.sr & 0xffff);
    }
  });

  it("handles inline BRA.W jump chains as code slots with target-set bounds", () => {
    const rom = Buffer.alloc(0x1000);
    putLong(rom, 0, 0x00fffffc);
    putLong(rom, 4, 0x00000200);
    // 0x200: moveq #0,d0; jmp (12(pc),d0.w) -> target 0x210
    putWord(rom, 0x200, 0x7000);
    putWord(rom, 0x202, 0x4efb, 0x000c);
    // 0x210: bra.w 0x220; 0x220: moveq #7,d0; rts
    putWord(rom, 0x210, 0x6000, 0x000e);
    putWord(rom, 0x220, 0x7007, 0x4e75);

    const linked = linkM68kProgram(rom);
    expect(linked.jumpTables.some((table) => table.tableAddress === 0x210)).toBe(false);
    const site = linked.indirectSites.find((entry) => entry.instructionAddress === 0x202);
    expect(site).toMatchObject({ mnemonic: "jmp", check: "target-set", resolvedTargets: [0x210] });
    const slot = linked.functions.find((fn) => fn.entryAddress === 0x210);
    expect(slot).toBeDefined();
    expect(slot!.instructions.map((inst) => inst.kind)).toEqual(["branch", "moveq", "rts"]);

    const { tsState, wasmState } = runBothCores(rom);
    const reference = runM68kEmulator(rom, { maxSteps: 10_000, sentinelReturn: true });
    for (const state of [tsState, wasmState]) {
      expect(state.stopReason).toBe("returned");
      expect(state.d[0]).toBe(7);
      expect(state.d).toEqual(reference.registers.d);
    }
  });

  it("seeds code entry points from 32-bit function-pointer tables referenced by LEA", () => {
    const rom = Buffer.alloc(0x1000);
    putLong(rom, 0, 0x00fffffc);
    putLong(rom, 4, 0x00000200);
    // 0x200: lea 0x310(pc),a0 (pcBase=0x202, disp=0x10e); movea.l (a0),a2; jsr (a2); rts
    putWord(rom, 0x200, 0x41fa, 0x010e);
    putWord(rom, 0x204, 0x2450);
    putWord(rom, 0x206, 0x4e92, 0x4e75);
    putWord(rom, 0x2fe, 0x4e75);
    // 0x300: moveq #7,d0; rts
    putWord(rom, 0x300, 0x7007, 0x4e75);
    // 0x310: таблица указателей (0x300, затем 0-терминатор).
    putLong(rom, 0x310, 0x00000300);
    putLong(rom, 0x314, 0x00000000);

    const linked = linkM68kProgram(rom);
    const callback = linked.functions.find((fn) => fn.entryAddress === 0x300);
    expect(callback).toBeDefined();
    expect(callback!.sources).toContain("pointer");
    expect(linked.indirectSites.find((site) => site.instructionAddress === 0x206)).toMatchObject({
      check: "code-bounds",
    });

    const { tsState, wasmState } = runBothCores(rom);
    for (const state of [tsState, wasmState]) {
      expect(state.stopReason).toBe("returned");
      expect(state.d[0]).toBe(7);
    }
  });

  it("seeds LEA function pointers only for registers used by indirect JSR/JMP", () => {
    const rom = Buffer.alloc(0x1000);
    putLong(rom, 0, 0x00fffffc);
    putLong(rom, 4, 0x00000200);
    // 0x200: lea 0x310(pc),a5 (pcBase=0x202, disp=0x10e); bsr.w 0x300; lea 0x340(pc),a4; rts
    putWord(rom, 0x200, 0x4bfa, 0x010e);
    putWord(rom, 0x204, 0x6100, 0x00fa);
    putWord(rom, 0x208, 0x49fa, 0x0136);
    putWord(rom, 0x20c, 0x4e75);
    // 0x300: jsr (a5); rts
    putWord(rom, 0x300, 0x4e95, 0x4e75);
    // 0x310: addq.l #1,d0; rts (граница кода — rts перед функцией)
    putWord(rom, 0x30e, 0x4e75);
    putWord(rom, 0x310, 0x5280, 0x4e75);
    // 0x340: moveq #5,d0; rts — цель LEA в a4, регистр не используется в JSR/JMP (не seed)
    putWord(rom, 0x33e, 0x4e75);
    putWord(rom, 0x340, 0x7005, 0x4e75);

    const linked = linkM68kProgram(rom);
    const helper = linked.functions.find((fn) => fn.entryAddress === 0x310);
    expect(helper).toBeDefined();
    expect(helper!.sources).toContain("pointer");
    expect(helper!.instructions.map((inst) => inst.kind)).toEqual(["alu", "rts"]);
    expect(linked.functions.some((fn) => fn.entryAddress === 0x340 && fn.sources.includes("pointer"))).toBe(false);
    expect(linked.indirectSites.find((site) => site.instructionAddress === 0x300)).toMatchObject({
      mnemonic: "jsr",
      check: "code-bounds",
    });

    const { tsState, wasmState } = runBothCores(rom);
    for (const state of [tsState, wasmState]) {
      expect(state.stopReason).toBe("returned");
      expect(state.d[0]).toBe(1);
    }
  });

  it("enforces indirect bounds checks in TS and WASM backends (target-set and code-bounds)", () => {
    const rom = buildLinkedRom();
    // Индекс d0=8 читает 0x41c (за таблицей) -> a1=0 -> jmp (a1) нарушает target-set [0x420, 0x430].
    const tableOut = runBothCores(rom, { pc: 0x402, d: [8, 0, 0, 0, 0, 0, 0, 0] });
    expect(tableOut.tsState.stopReason).toBe("indirect-bounds");
    expect(tableOut.wasmState.stopReason).toBe("indirect-bounds");
    expect(tableOut.tsState.halted).toBe(true);
    expect(tableOut.wasmState.halted).toBe(true);
    expect(M68K_WASM_STOP_REASONS).toContain("indirect-bounds");

    // Валидный байтовый индекс d0=4 -> запись 0x430 (moveq #1,d0; rts).
    const tableOk = runBothCores(rom, { pc: 0x402, d: [4, 0, 0, 0, 0, 0, 0, 0] });
    expect(tableOk.tsState.stopReason).toBe("returned");
    expect(tableOk.wasmState.stopReason).toBe("returned");
    expect(tableOk.tsState.d[0]).toBe(1);
    expect(tableOk.wasmState.d[0]).toBe(1);

    // jsr (a0) с A0 вне codeRegions -> indirect-bounds (ts + wasm), без записи адреса возврата в стек.
    const callOut = runBothCores(rom, { pc: 0x606, a: [0x0100, 0, 0, 0, 0, 0, 0, 0x00fffffc] });
    expect(callOut.tsState.stopReason).toBe("indirect-bounds");
    expect(callOut.wasmState.stopReason).toBe("indirect-bounds");
    expect(callOut.tsState.a[7]).toBe(0x00fffffc - 4);
    expect(callOut.wasmState.a[7]).toBe(0x00fffffc - 4);

    // jsr (a0) с валидным A0=0x300 -> вызов и возврат к rts -> returned, d0=7.
    const callOk = runBothCores(rom, { pc: 0x606, a: [0x0300, 0, 0, 0, 0, 0, 0, 0x00fffffc] });
    expect(callOk.tsState.stopReason).toBe("returned");
    expect(callOk.wasmState.stopReason).toBe("returned");
    expect(callOk.tsState.d[0]).toBe(7);
    expect(callOk.wasmState.d[0]).toBe(7);
  });

  it("decodes RAM code from explicit overlays and executes it", () => {
    const rom = Buffer.alloc(0x1000);
    putLong(rom, 0, 0x00fffffc);
    putLong(rom, 4, 0x00000200);
    // 0x200: jmp 0x00ff0200.l; (до RAM-кода доходит только через RAM)
    putWord(rom, 0x200, 0x4ef9);
    putLong(rom, 0x202, 0x00ff0200);
    const program = linkM68kProgram(rom, {
      discoverRamCode: false,
      ramOverlays: [{ address: 0x00ff0200, bytes: Uint8Array.from([0x72, 0x05, 0x4e, 0x75]) }], // moveq #5,d1; rts
    });
    expect(program.ramCode.mode).toBe("overlays");
    expect(program.ramCode.entryAddresses).toEqual([0x00ff0200]);
    const ramFn = program.functions.find((fn) => fn.entryAddress === 0x00ff0200)!;
    expect(ramFn.region).toBe("ram");
    expect(ramFn.sources).toContain("ram-overlay");
    expect(ramFn.instructions.map((inst) => inst.kind)).toEqual(["moveq", "rts"]);
    expect(program.codeRegions.some((region) => region.region === "ram" && region.startAddress === 0x00ff0200)).toBe(
      true,
    );

    // Без RAM-кода переход в RAM упирается в стандартный out-of-range (без indirect-bounds).
    const noRam = compileLinkedCore(rom, { discoverRamCode: false });
    const noRamTs = loadGeneratedTs(noRam.typescript);
    const noRamWasm = loadM68kWasmModule(noRam.wasm);
    const noRamTsMemory = new GenesisMemory(rom);
    const noRamWasmMemory = new GenesisMemory(rom);
    const noRamTsState = setupState(noRamTsMemory, noRamTs, { pc: 0x200 });
    const noRamWasmState = setupState(noRamWasmMemory, noRamTs, { pc: 0x200 });
    noRamTs.runM68kCore(noRamTsMemory, noRamTsState, { maxSteps: 100 });
    noRamWasm.run(noRamWasmMemory, noRamWasmState as never, { maxSteps: 100 });
    expect(noRamTsState.stopReason).toBe("out-of-range");
    expect(noRamWasmState.stopReason).toBe("out-of-range");

    const compiled = compileLinkedCore(rom, {
      discoverRamCode: false,
      ramOverlays: [{ address: 0x00ff0200, bytes: Uint8Array.from([0x72, 0x05, 0x4e, 0x75]) }],
    });
    const tsCore = loadGeneratedTs(compiled.typescript);
    const wasmCore = loadM68kWasmModule(compiled.wasm);
    const tsMemory = new GenesisMemory(rom);
    const wasmMemory = new GenesisMemory(rom);
    const tsState2 = setupState(tsMemory, tsCore, { pc: 0x200 });
    const wasmState2 = setupState(wasmMemory, tsCore, { pc: 0x200 });
    tsCore.runM68kCore(tsMemory, tsState2, { maxSteps: 100 });
    wasmCore.run(wasmMemory, wasmState2 as never, { maxSteps: 100 });
    for (const state of [tsState2, wasmState2]) {
      expect(state.stopReason).toBe("returned");
      expect(state.d[1]).toBe(5);
      expect(state.d[0]).toBe(0);
    }
  });

  it("discovers RAM code deterministically via the emulator probe", () => {
    const rom = Buffer.alloc(0x1000);
    putLong(rom, 0, 0x00fffffc);
    putLong(rom, 4, 0x00000200);
    // RAM-код в ROM по 0x800: moveq #42,d0; rts
    putWord(rom, 0x800, 0x702a, 0x4e75);
    // 0x200: move.w $800.l,d0; move.w d0,$00ff0000.l; move.w $802.l,d0; move.w d0,$00ff0002.l; jmp $00ff0000.l
    putWord(rom, 0x200, 0x3039);
    putLong(rom, 0x202, 0x00000800);
    putWord(rom, 0x206, 0x33c0);
    putLong(rom, 0x208, 0x00ff0000);
    putWord(rom, 0x20c, 0x3039);
    putLong(rom, 0x20e, 0x00000802);
    putWord(rom, 0x212, 0x33c0);
    putLong(rom, 0x214, 0x00ff0002);
    putWord(rom, 0x218, 0x4ef9);
    putLong(rom, 0x21a, 0x00ff0000);

    const reference = runM68kEmulator(rom, { maxSteps: 1000, sentinelReturn: true });
    expect(reference.stopReason).toBe("returned");
    expect(reference.registers.d[0]).toBe(42);

    const program = linkM68kProgram(rom);
    expect(program.ramCode.mode).toBe("emulate");
    expect(program.ramCode.entryAddresses).toEqual([0x00ff0000]);
    const ramFn = program.functions.find((fn) => fn.region === "ram")!;
    expect(ramFn.entryAddress).toBe(0x00ff0000);
    expect(ramFn.instructions.map((inst) => inst.kind)).toEqual(["moveq", "rts"]);
    expect(ramFn.sources).toContain("jump");
    const again = linkM68kProgram(rom);
    expect(again.contentHash).toBe(program.contentHash);

    const compiled = compileLinkedCore(rom);
    const tsCore = loadGeneratedTs(compiled.typescript);
    const wasmCore = loadM68kWasmModule(compiled.wasm);
    const tsMemory = new GenesisMemory(rom);
    const wasmMemory = new GenesisMemory(rom);
    const tsState = setupState(tsMemory, tsCore, { pc: 0x200 });
    const wasmState = setupState(wasmMemory, tsCore, { pc: 0x200 });
    tsCore.runM68kCore(tsMemory, tsState, { maxSteps: 1000 });
    wasmCore.run(wasmMemory, wasmState as never, { maxSteps: 1000 });
    for (const state of [tsState, wasmState]) {
      expect(state.stopReason).toBe("returned");
      expect(state.d[0]).toBe(42);
      expect(state.steps).toBe(reference.steps);
    }
    // Память в RAM после копирования совпадает с оригиналом.
    expect(Buffer.from(tsMemory.ram).subarray(0, 4)).toEqual(Buffer.from([0x70, 0x2a, 0x4e, 0x75]));
  });

  it("resolves signed16-relative jump tables with sign extension and executes them", () => {
    const rom = Buffer.alloc(0x2000);
    putLong(rom, 0, 0x00fffffc);
    putLong(rom, 4, 0x00000200);
    // 0x200 reset: moveq #0,d0; jsr 0x300; rts
    putWord(rom, 0x200, 0x7000, 0x4eb9);
    putLong(rom, 0x204, 0x00000300);
    putWord(rom, 0x208, 0x4e75);
    // 0x300 dispatch: lea 0x312(pc),a0; move.w (a0,d0.w),d1; jmp (a0,d1.w)
    putWord(rom, 0x300, 0x41fa, 0x0010);
    putWord(rom, 0x304, 0x3230, 0x0000);
    putWord(rom, 0x308, 0x4ef0, 0x1000);
    // 0x30c (отрицательное смещение из таблицы): moveq #7,d0; rts
    putWord(rom, 0x30c, 0x7007, 0x4e75);
    // 0x312: signed16-relative table: +0x0e -> 0x320, -6 -> 0x30c, terminator 0
    putWord(rom, 0x312, 0x000e, 0xfffa, 0x0000);
    putWord(rom, 0x320, 0x7001, 0x4e75);

    const program = linkM68kProgram(rom, { discoverRamCode: false });
    expect(program.jumpTables).toHaveLength(1);
    expect(program.jumpTables[0]).toMatchObject({
      tableAddress: 0x312,
      entrySize: 2,
      interpretation: "signed16-relative",
      relativeBase: 0x312,
      entryCount: 2,
      targets: [0x30c, 0x320],
    });
    expect(program.jumpTables[0]!.entries).toEqual([
      { index: 0, rawValue: 0x000e, targetAddress: 0x320 },
      { index: 1, rawValue: 0xfffa, targetAddress: 0x30c },
    ]);
    const site = program.indirectSites.find((item) => item.instructionAddress === 0x308)!;
    expect(site).toMatchObject({
      mnemonic: "jmp",
      isCall: false,
      check: "target-set",
      resolvedTargets: [0x30c, 0x320],
    });
    const tableSegment = program.dataSegments.find((segment) => segment.startAddress === 0x312)!;
    expect(tableSegment).toMatchObject({ endAddress: 0x316, kind: "jump-table" });
    expect(Buffer.from(tableSegment.bytesBase64, "base64")).toEqual(Buffer.from([0x00, 0x0e, 0xff, 0xfa]));

    // Reset-путь (d0=0): таблица ведёт на 0x320 (moveq #1,d0; rts).
    const resetRun = runBothCores(rom);
    const resetReference = runM68kEmulator(rom, { maxSteps: 10_000, sentinelReturn: true });
    expect(resetReference.stopReason).toBe("returned");
    expect(resetReference.registers.d[0]).toBe(1);
    for (const state of [resetRun.tsState, resetRun.wasmState]) {
      expect(state.stopReason).toBe("returned");
      expect(state.d).toEqual(resetReference.registers.d);
      expect(state.a).toEqual(resetReference.registers.a);
      expect(state.steps).toBe(resetReference.steps);
      expect(state.cycles).toBe(98);
    }
    expect(resetRun.wasmState.cycles).toBe(resetRun.tsState.cycles);

    // Отрицательное смещение: d0=2 (байтовый индекс) -> word 0xfffa (-6) -> 0x30c (moveq #7,d0; rts).
    const negativeRun = runBothCores(rom, { pc: 0x300, d: [2, 0, 0, 0, 0, 0, 0, 0] });
    const negativeReference = runM68kEmulator(rom, {
      entryPoint: 0x300,
      initialRegisters: { d0: 2 },
      maxSteps: 10_000,
      sentinelReturn: true,
    });
    expect(negativeReference.stopReason).toBe("returned");
    expect(negativeReference.registers.d[0]).toBe(7);
    for (const state of [negativeRun.tsState, negativeRun.wasmState]) {
      expect(state.stopReason).toBe("returned");
      expect(state.d[0]).toBe(7);
      expect(state.d).toEqual(negativeReference.registers.d);
      expect(state.steps).toBe(negativeReference.steps);
      expect(state.cycles).toBe(56);
    }
    expect(negativeRun.wasmState.cycles).toBe(negativeRun.tsState.cycles);
  });

  it("keeps scanning signed16-relative jump tables across duplicate targets", () => {
    const rom = Buffer.alloc(0x2000);
    putLong(rom, 0, 0x00fffffc);
    putLong(rom, 4, 0x00000200);
    // 0x200 reset: moveq #0,d0; jsr 0x300; rts
    putWord(rom, 0x200, 0x7000, 0x4eb9);
    putLong(rom, 0x204, 0x00000300);
    putWord(rom, 0x208, 0x4e75);
    // 0x300 dispatch: lea 0x312(pc),a0; move.w (a0,d0.w),d1; jmp (a0,d1.w)
    putWord(rom, 0x300, 0x41fa, 0x0010);
    putWord(rom, 0x304, 0x3230, 0x0000);
    putWord(rom, 0x308, 0x4ef0, 0x1000);
    // 0x312: +0x0e -> 0x320, +0x16 -> 0x328 (дважды), +0x1e -> 0x330, terminator 0.
    putWord(rom, 0x312, 0x000e, 0x0016, 0x0016, 0x001e, 0x0000);
    // Обработчики стоят вплотную за таблицей: следующий слот таблицы совпадает с целью.
    putWord(rom, 0x320, 0x7001, 0x4e75); // moveq #1,d0; rts
    putWord(rom, 0x328, 0x7002, 0x4e75); // moveq #2,d0; rts
    putWord(rom, 0x330, 0x7003, 0x4e75); // moveq #3,d0; rts

    const program = linkM68kProgram(rom, { discoverRamCode: false });
    expect(program.jumpTables).toHaveLength(1);
    expect(program.jumpTables[0]).toMatchObject({
      tableAddress: 0x312,
      relativeBase: 0x312,
      entryCount: 4,
      targets: [0x320, 0x328, 0x330],
    });
    expect(program.jumpTables[0]!.entries).toEqual([
      { index: 0, rawValue: 0x000e, targetAddress: 0x320 },
      { index: 1, rawValue: 0x0016, targetAddress: 0x328 },
      { index: 2, rawValue: 0x0016, targetAddress: 0x328 },
      { index: 3, rawValue: 0x001e, targetAddress: 0x330 },
    ]);
    const site = program.indirectSites.find((item) => item.instructionAddress === 0x308)!;
    expect(site).toMatchObject({ check: "target-set", resolvedTargets: [0x320, 0x328, 0x330] });
    expect(program.functions.map((fn) => fn.entryAddress)).toEqual(
      expect.arrayContaining([0x320, 0x328, 0x330]),
    );
    const tableSegment = program.dataSegments.find((segment) => segment.startAddress === 0x312)!;
    expect(tableSegment).toMatchObject({ endAddress: 0x31a, kind: "jump-table" });

    // d0=6 (word index 3) -> последний обработчик 0x330 не должен давать indirect-bounds.
    const run = runBothCores(rom, { pc: 0x300, d: [6, 0, 0, 0, 0, 0, 0, 0] });
    for (const state of [run.tsState, run.wasmState]) {
      expect(state.stopReason).toBe("returned");
      expect(state.d[0]).toBe(3);
    }
  });

  it("accepts signed16-relative jump tables with zero hole slots and returns indirect-bounds for a hole", () => {
    const rom = Buffer.alloc(0x2000);
    putLong(rom, 0, 0x00fffffc);
    putLong(rom, 4, 0x00000200);
    // 0x200 reset: jsr 0x300; rts
    putWord(rom, 0x200, 0x4eb9);
    putLong(rom, 0x202, 0x00000300);
    putWord(rom, 0x206, 0x4e75);
    // 0x300 dispatch (как sub_418dc в Dune): lea 0x318(pc),a0;
    // move.w (a0,d0.w),d0; jsr (a0,d0.w); rts
    putWord(rom, 0x300, 0x41fa, 0x0016);
    putWord(rom, 0x304, 0x3030, 0x0000);
    putWord(rom, 0x308, 0x4eb0, 0x0000);
    putWord(rom, 0x30c, 0x4e75);
    // 0x318: слот 0 — нулевая заглушка, слот 1 (+0x06 -> 0x31e), слот 2 (+0x0a -> 0x322).
    // Следующий слот (0x31e) уже код — таблица заканчивается на границе цели.
    putWord(rom, 0x318, 0x0000, 0x0006, 0x000a);
    putWord(rom, 0x31e, 0x7001, 0x4e75); // moveq #1,d0; rts
    putWord(rom, 0x322, 0x7002, 0x4e75); // moveq #2,d0; rts

    const program = linkM68kProgram(rom, { discoverRamCode: false });
    expect(program.jumpTables).toHaveLength(1);
    expect(program.jumpTables[0]).toMatchObject({
      tableAddress: 0x318,
      entrySize: 2,
      interpretation: "signed16-relative",
      relativeBase: 0x318,
      entryCount: 3,
      targets: [0x31e, 0x322],
    });
    expect(program.jumpTables[0]!.entries).toEqual([
      { index: 1, rawValue: 0x0006, targetAddress: 0x31e },
      { index: 2, rawValue: 0x000a, targetAddress: 0x322 },
    ]);
    const site = program.indirectSites.find((item) => item.instructionAddress === 0x308)!;
    expect(site).toMatchObject({
      mnemonic: "jsr",
      isCall: true,
      check: "target-set",
      resolvedTargets: [0x31e, 0x322],
    });
    expect(program.functions.map((fn) => fn.entryAddress)).toEqual(expect.arrayContaining([0x31e, 0x322]));
    const tableSegment = program.dataSegments.find((segment) => segment.startAddress === 0x318)!;
    expect(tableSegment).toMatchObject({ endAddress: 0x31e, kind: "jump-table" });
    expect(Buffer.from(tableSegment.bytesBase64, "base64")).toEqual(
      Buffer.from([0x00, 0x00, 0x00, 0x06, 0x00, 0x0a]),
    );
    expect(parseM68kLinkedProgram(program)).toEqual(program);

    // d0=4 (байтовый слот 2) -> 0x322 (moveq #2,d0; rts) без indirect-bounds.
    const run = runBothCores(rom, { pc: 0x300, d: [4, 0, 0, 0, 0, 0, 0, 0] });
    for (const state of [run.tsState, run.wasmState]) {
      expect(state.stopReason).toBe("returned");
      expect(state.d[0]).toBe(2);
    }
    // Слот 0 — заглушка: переход в саму таблицу данных остаётся indirect-bounds.
    const holeRun = runBothCores(rom, { pc: 0x300, d: [0, 0, 0, 0, 0, 0, 0, 0] });
    for (const state of [holeRun.tsState, holeRun.wasmState]) {
      expect(state.stopReason).toBe("indirect-bounds");
    }
  });

  it("merges adjacent jump-table and referenced-data into a mixed data segment", () => {
    const rom = Buffer.alloc(0x2000);
    putLong(rom, 0, 0x00fffffc);
    putLong(rom, 4, 0x00000200);
    // 0x200 reset: jsr 0x300; jsr 0x400; rts
    putWord(rom, 0x200, 0x4eb9);
    putLong(rom, 0x202, 0x00000300);
    putWord(rom, 0x206, 0x4eb9);
    putLong(rom, 0x208, 0x00000400);
    putWord(rom, 0x20c, 0x4e75);
    // 0x300 dispatch: moveq #0,d0; lea 0x312(pc),a0; move.l (a0,d0.w),a1; jmp (a1)
    putWord(rom, 0x300, 0x7000);
    putWord(rom, 0x302, 0x41fa, 0x000e);
    putWord(rom, 0x306, 0x2270, 0x0000);
    putWord(rom, 0x30a, 0x4ed1);
    // 0x312: absolute32 table -> 0x320, 0x330, terminator 0; 0x31a..0x31e — referenced data вплотную.
    putLong(rom, 0x312, 0x00000320);
    putLong(rom, 0x316, 0x00000330);
    putLong(rom, 0x31a, 0x00000000);
    putLong(rom, 0x31e, 0x00000000);
    putWord(rom, 0x320, 0x4e75);
    putWord(rom, 0x330, 0x7001, 0x4e75);
    // 0x400: move.l $0000031a.l,d0; rts — ссылка на данные вплотную к таблице.
    putWord(rom, 0x400, 0x2039);
    putLong(rom, 0x402, 0x0000031a);
    putWord(rom, 0x406, 0x4e75);

    const program = linkM68kProgram(rom, { discoverRamCode: false });
    const segment = program.dataSegments.find((item) => item.startAddress === 0x312)!;
    expect(segment).toMatchObject({ startAddress: 0x312, endAddress: 0x31e, kind: "mixed" });
    expect(Buffer.from(segment.bytesBase64, "base64")).toHaveLength(0x31e - 0x312);
    expect(segment.references.map((ref) => ref.kind)).toEqual(
      expect.arrayContaining(["jump-table", "abs"]),
    );
    expect(segment.references.some((ref) => ref.instructionAddress === 0x400 && ref.kind === "abs")).toBe(true);
    expect(parseM68kLinkedProgram(program)).toEqual(program);
  });

  it("skips targets inside already decoded instructions, limits traversal and honours entry options", () => {
    const rom = Buffer.alloc(0x2000);
    putLong(rom, 0, 0x00fffffc);
    putLong(rom, 4, 0x00000200);
    // 0x200: move.l #0x4e754e75,d0; rts (0x4e75 внутри immediate выглядит как валидный RTS)
    putWord(rom, 0x200, 0x203c, 0x4e75, 0x4e75, 0x4e75);
    // Вектор 30 указывает внутрь многословной инструкции (0x202).
    putLong(rom, 30 * 4, 0x00000202);

    const program = linkM68kProgram(rom, { discoverRamCode: false });
    expect(program.warnings.some((warning) => /inside an already decoded instruction/.test(warning))).toBe(true);
    const addresses = program.functions.flatMap((fn) => fn.instructions.map((inst) => inst.address));
    expect(addresses).toEqual([0x200, 0x206]);
    expect(parseM68kLinkedProgram(program)).toEqual(program);

    const limited = linkM68kProgram(buildLinkedRom(), { discoverRamCode: false, maxInstructions: 1 });
    expect(limited.functions).toHaveLength(1);
    expect(limited.functions[0]!.instructions).toHaveLength(1);
    expect(limited.warnings.some((warning) => /instruction limit reached/.test(warning))).toBe(true);
    // Граница maxInstructions ровно в конце функции (reset = 5 инструкций) не должна оставлять пустую функцию.
    for (const limit of [5, 6]) {
      const boundary = linkM68kProgram(buildLinkedRom(), { discoverRamCode: false, maxInstructions: limit });
      expect(parseM68kLinkedProgram(boundary)).toEqual(boundary);
      expect(boundary.warnings.some((warning) => /instruction limit reached/.test(warning))).toBe(true);
      const total = boundary.functions.reduce((sum, fn) => sum + fn.instructions.length, 0);
      expect(total).toBeLessThanOrEqual(limit);
    }
    const limitedFunctions = linkM68kProgram(buildLinkedRom(), { discoverRamCode: false, maxFunctions: 1 });
    expect(limitedFunctions.functions).toHaveLength(1);
    expect(limitedFunctions.warnings.some((warning) => /function limit reached/.test(warning))).toBe(true);

    const customEntry = linkM68kProgram(buildLinkedRom(), {
      discoverRamCode: false,
      includeVectors: false,
      entryAddress: 0x400,
    });
    expect(customEntry.functions.some((fn) => fn.entryAddress === 0x400)).toBe(true);
    expect(customEntry.functions.some((fn) => fn.entryAddress === 0x500)).toBe(false);
    expect(customEntry.functions.some((fn) => fn.entryAddress === 0x200)).toBe(false);
    const extraEntry = linkM68kProgram(rom, {
      discoverRamCode: false,
      includeVectors: false,
      entryAddress: 0x200,
      extraEntryPoints: [0x206],
    });
    expect(extraEntry.functions.some((fn) => fn.entryAddress === 0x206)).toBe(true);
    const oddTableRom = Buffer.alloc(0x1000);
    putLong(oddTableRom, 0, 0x00fffffc);
    putLong(oddTableRom, 4, 0x00000200);
    // 0x200: lea 0x411(pc),a0 (нечётная база); move.l (a0,d0.w),a1; jmp (a1)
    putWord(oddTableRom, 0x200, 0x41fa, 0x020f);
    putWord(oddTableRom, 0x204, 0x2270, 0x0000);
    putWord(oddTableRom, 0x208, 0x4ed1);
    const oddTable = linkM68kProgram(oddTableRom, { discoverRamCode: false });
    expect(oddTable.jumpTables).toEqual([]);
    expect(oddTable.indirectSites).toEqual([
      {
        instructionAddress: 0x208,
        mnemonic: "jmp",
        isCall: false,
        check: "code-bounds",
        bounds: oddTable.codeRegions.map((region) => ({
          startAddress: region.startAddress,
          endAddress: region.endAddress,
        })),
        resolvedTargets: [],
      },
    ]);
    expect(parseM68kLinkedProgram(oddTable)).toEqual(oddTable);

    expect(() =>
      linkM68kProgram(rom, { discoverRamCode: false, entryAddress: 0x90000 }),
    ).toThrow(M68kLinkerError);
  });

  it("validates and rejects tampered linked programs, manifests and invalid options", () => {
    const rom = buildLinkedRom();
    const program = linkM68kProgram(rom);
    expect(() => parseM68kLinkedProgram({ ...program, contentHash: "0".repeat(64) })).toThrow(
      M68kLinkedProgramValidationError,
    );
    expect(() => parseM68kLinkedProgramJson("{bad json")).toThrow(M68kLinkedProgramValidationError);

    const badFunction = {
      ...program,
      functions: program.functions.map((fn, index) =>
        index === 0 ? { ...fn, instructionCount: fn.instructionCount + 1 } : fn,
      ),
    };
    expect(() => parseM68kLinkedProgram(badFunction)).toThrow(M68kLinkedProgramValidationError);

    const badIndirect = {
      ...program,
      indirectSites: program.indirectSites.map((site, index) =>
        index === 0 ? { ...site, check: "target-set" as const, resolvedTargets: [] } : site,
      ),
    };
    expect(() => parseM68kLinkedProgram(badIndirect)).toThrow(M68kLinkedProgramValidationError);

    const badSegment = {
      ...program,
      dataSegments: program.dataSegments.map((segment, index) =>
        index === 0 ? { ...segment, bytesBase64: "AAAA" } : segment,
      ),
    };
    expect(() => parseM68kLinkedProgram(badSegment)).toThrow(M68kLinkedProgramValidationError);

    const table = program.jumpTables[0]!;
    const badEntryOrder = {
      ...program,
      jumpTables: [
        { ...table, entries: [table.entries[0]!, { ...table.entries[1]!, index: 0 }] },
      ],
    };
    expect(() => parseM68kLinkedProgram(badEntryOrder)).toThrow(M68kLinkedProgramValidationError);
    const badEntryRange = {
      ...program,
      jumpTables: [
        { ...table, entryCount: 2, entries: [table.entries[0]!, { ...table.entries[1]!, index: 2 }] },
      ],
    };
    expect(() => parseM68kLinkedProgram(badEntryRange)).toThrow(M68kLinkedProgramValidationError);
    const badEntryCount = {
      ...program,
      jumpTables: [{ ...table, entryCount: 3 }],
    };
    expect(() => parseM68kLinkedProgram(badEntryCount)).toThrow(M68kLinkedProgramValidationError);
    const absolute32Gap = {
      ...program,
      jumpTables: [
        {
          ...table,
          entryCount: 3,
          entries: [table.entries[0]!, { ...table.entries[1]!, index: 2 }],
        },
      ],
    };
    expect(() => parseM68kLinkedProgram(absolute32Gap)).toThrow(M68kLinkedProgramValidationError);

    // Новые ветки валидации: entryAddress (нечётный/вне 24 бит/не граница инструкции) и span за codeRegion.
    expect(() => parseM68kLinkedProgram({ ...program, entryAddress: 0x201 })).toThrow(
      M68kLinkedProgramValidationError,
    );
    expect(() => parseM68kLinkedProgram({ ...program, entryAddress: 0x01000000 })).toThrow(
      M68kLinkedProgramValidationError,
    );
    const badBoundary = {
      ...program,
      entryAddress: 0x204,
      functions: program.functions.map((fn, index) => (index === 0 ? { ...fn, entryAddress: 0x204 } : fn)),
    };
    expect(() => parseM68kLinkedProgram(badBoundary)).toThrow(M68kLinkedProgramValidationError);
    const badRegionEnd = {
      ...program,
      codeRegions: program.codeRegions.map((region, index) =>
        index === 0 ? { ...region, endAddress: region.startAddress + 2 } : region,
      ),
    };
    expect(() => parseM68kLinkedProgram(badRegionEnd)).toThrow(M68kLinkedProgramValidationError);

    expect(() => linkM68kProgram(new Uint8Array(4))).toThrow(M68kLinkerError);
    const oddEntry = Buffer.alloc(0x400);
    putLong(oddEntry, 4, 0x201);
    expect(() => linkM68kProgram(oddEntry, { discoverRamCode: false })).toThrow(M68kLinkerError);
    const noCode = Buffer.alloc(0x400);
    expect(() => linkM68kProgram(noCode, { discoverRamCode: false })).toThrow(M68kLinkerError);
    expect(() => linkM68kProgram(rom, { discoverRamCode: false, maxFunctions: 0 })).toThrow(M68kLinkerError);
    expect(() =>
      linkM68kProgram(rom, {
        discoverRamCode: false,
        ramOverlays: [{ address: 0x100, bytes: Uint8Array.from([0x4e, 0x75]) }],
      }),
    ).toThrow(M68kLinkerError);
    expect(() =>
      linkM68kProgram(rom, {
        discoverRamCode: false,
        ramOverlays: [{ address: 0x00ff0000, bytes: Uint8Array.from([0x4e]) }],
      }),
    ).toThrow(M68kLinkerError);
    expect(() =>
      linkM68kProgram(rom, {
        discoverRamCode: false,
        ramOverlays: [{ address: 0x00ff0000, bytes: Uint8Array.from([0x00, 0x00]) }],
      }),
    ).toThrow(/non-zero instruction word/);

    const compiled = compileLinkedCore(rom);
    expect(parseLinkedCoreManifest(compiled.manifest)).toEqual(compiled.manifest);
    expect(parseLinkedCoreManifestJson(compiled.manifestJson)).toEqual(compiled.manifest);
    expect(compiled.manifest.contentHash).toBe(computeLinkedCoreHash(compiled.manifest));
    expect(compiled.files.map((file) => file.path)).toEqual([
      "program.linked.json",
      "program.linked.ts",
      "program.linked.wasm",
    ]);
    expect(WebAssembly.validate(compiled.wasm as unknown as BufferSource)).toBe(true);
    expect(() =>
      parseLinkedCoreManifest({ ...compiled.manifest, contentHash: "f".repeat(64) }),
    ).toThrow(LinkedCoreValidationError);
    expect(() => parseLinkedCoreManifestJson("{oops")).toThrow(LinkedCoreValidationError);
    const tamperedManifest = {
      ...compiled.manifest,
      files: {
        ...compiled.manifest.files,
        wasm: { ...compiled.manifest.files.wasm, file: "../evil.wasm" },
      },
    };
    expect(() => parseLinkedCoreManifest(tamperedManifest)).toThrow(LinkedCoreValidationError);
  });

  it("decodes LEA + ADDA #imm,aN indirect-jump targets (Kosinski-style)", () => {
    const rom = Buffer.alloc(ROM_SIZE);
    putLong(rom, 0, 0x00fffffc);
    putLong(rom, 4, 0x00000200);
    // 0x200 reset: jsr 0x300; rts
    putWord(rom, 0x200, 0x4eb9);
    putLong(rom, 0x202, 0x00000300);
    putWord(rom, 0x206, 0x4e75);
    // 0x300: lea 0x330(pc),a3; jsr 0x310; rts (a3 передаётся в другую функцию)
    putWord(rom, 0x300, 0x47fa, 0x002e);
    putWord(rom, 0x304, 0x4eb9);
    putLong(rom, 0x306, 0x00000310);
    putWord(rom, 0x30a, 0x4e75);
    // 0x310: adda.w #0x0a,a3; jmp (a3) -> 0x330 + 0x0a = 0x33a
    putWord(rom, 0x310, 0xd6fc, 0x000a);
    putWord(rom, 0x314, 0x4ed3);
    putWord(rom, 0x338, 0x4e75); // граница кода перед целью
    putWord(rom, 0x33a, 0x7009, 0x4e75); // moveq #9,d0; rts

    const program = linkM68kProgram(rom, { discoverRamCode: false });
    expect(program.functions.map((fn) => fn.entryAddress)).toEqual(expect.arrayContaining([0x33a]));
    const run = runBothCores(rom, { compileOptions: { discoverRamCode: false } });
    for (const state of [run.tsState, run.wasmState]) {
      expect(state.stopReason).toBe("returned");
      expect(state.d[0]).toBe(9);
    }
  });

  it("accepts 1-based absolute32 pointer tables with an invalid slot 0", () => {
    const rom = Buffer.alloc(ROM_SIZE);
    putLong(rom, 0, 0x00fffffc);
    putLong(rom, 4, 0x00000200);
    // 0x200 reset: jsr 0x300; rts
    putWord(rom, 0x200, 0x4eb9);
    putLong(rom, 0x202, 0x00000300);
    putWord(rom, 0x206, 0x4e75);
    // 0x300: moveq #1,d0; add.w d0,d0; add.w d0,d0; movea.l (8,pc,d0.w),a1; jsr (a1); rts
    putWord(rom, 0x300, 0x7001);
    putWord(rom, 0x302, 0xd040, 0xd040);
    putWord(rom, 0x306, 0x227b, 0x0008); // pcBase 0x308 + 8 = 0x310
    putWord(rom, 0x30a, 0x4e91);
    putWord(rom, 0x30c, 0x4e75);
    putLong(rom, 0x310, 0x00000001); // слот 0 не используется и невалиден
    putLong(rom, 0x314, 0x00000320); // слот 1 -> 0x320
    putLong(rom, 0x318, 0xffffffff);
    putWord(rom, 0x320, 0x7005, 0x4e75); // moveq #5,d0; rts

    const program = linkM68kProgram(rom, { discoverRamCode: false });
    const table = program.jumpTables.find((item) => item.tableAddress === 0x310)!;
    expect(table).toMatchObject({ interpretation: "absolute32", entryCount: 2 });
    expect(table.entries).toEqual([{ index: 1, rawValue: 0x320, targetAddress: 0x320 }]);
    const site = program.indirectSites.find((item) => item.instructionAddress === 0x30a)!;
    expect(site).toMatchObject({ check: "target-set", resolvedTargets: [0x320] });
    const run = runBothCores(rom, { compileOptions: { discoverRamCode: false } });
    for (const state of [run.tsState, run.wasmState]) {
      expect(state.stopReason).toBe("returned");
      expect(state.d[0]).toBe(5);
    }
  });
});

const duneRomPath = path.join(
  process.cwd(),
  "workspace",
  "roms",
  "dune",
  "Dune - The Battle for Arrakis (USA).gen",
);

describe.skipIf(!fs.existsSync(duneRomPath))("m68k linked program: локальный Dune smoke (11.2)", () => {
  it("links the real Dune ROM (backward branches, multi-word instructions, jump tables) without validation errors", () => {
    const rom = fs.readFileSync(duneRomPath);
    const program = linkM68kProgram(rom, { discoverRamCode: false });
    expect(program.entryAddress).toBe(0x200);
    expect(program.functions.length).toBeGreaterThan(50);
    expect(program.functions.some((fn) => fn.entryAddress === program.entryAddress)).toBe(true);
    expect(program.jumpTables.length).toBeGreaterThan(0);
    // Обратные ветви могут декодировать инструкции ниже entryAddress внутри той же функции.
    expect(program.functions.some((fn) => fn.instructions.some((inst) => inst.address < fn.entryAddress))).toBe(true);
    // 0x1f774: signed16-таблица с дубликатами целей (0x2c, 0x2c, 0x2c, затем 0x4e).
    // До исправления сканирование обрывалось на первом повторе (2 записи), и
    // jmp 0x1f770 на брифинге Харконенов падал в halt indirect-bounds на 0x1f7c2.
    const briefingTable = program.jumpTables.find((table) => table.tableAddress === 0x1f774);
    expect(briefingTable).toMatchObject({
      entryCount: 5,
      targets: [0x1f77e, 0x1f7a0, 0x1f7c2],
    });
    expect(program.indirectSites.find((site) => site.instructionAddress === 0x1f770)?.resolvedTargets).toEqual(
      expect.arrayContaining([0x1f77e, 0x1f7a0, 0x1f7c2]),
    );
    expect(program.functions.some((fn) => fn.entryAddress === 0x1f7c2)).toBe(true);
    // 0x41936: switch-таблица sub_418dc с нулевым слотом 0 (туториал/меню):
    // 27 слотов int16, слоты 1..26 ведут на обработчики 0x4196c..0x41b16.
    // До исправления таблица не детектилась, и jsr 0x41908 падал в
    // halt indirect-bounds (PC 0x4190c) при выборе Tutorial на кадре 2324.
    const menuTable = program.jumpTables.find((table) => table.tableAddress === 0x41936);
    expect(menuTable).toMatchObject({
      entrySize: 2,
      interpretation: "signed16-relative",
      relativeBase: 0x41936,
      entryCount: 27,
    });
    expect(menuTable!.entries).toHaveLength(26);
    expect(menuTable!.entries[0]).toMatchObject({ index: 1, targetAddress: 0x4196c });
    expect(menuTable!.targets).toEqual(expect.arrayContaining([0x4196c, 0x41b16]));
    expect(program.indirectSites.find((site) => site.instructionAddress === 0x41908)).toMatchObject({
      mnemonic: "jsr",
      isCall: true,
      check: "target-set",
    });
    expect(program.indirectSites.find((site) => site.instructionAddress === 0x41908)!.resolvedTargets).toEqual(
      expect.arrayContaining([0x4196c, 0x41b16]),
    );
    expect(program.functions.some((fn) => fn.entryAddress === 0x4196c)).toBe(true);
    // 0x2458a: bset #1,24(a0) — слово номера бита идёт до расширения EA
    // (иначе флаги объектов анимации карты не обновляются и падение карты зацикливается).
    const planetMapInst = program.functions
      .flatMap((fn) => fn.instructions)
      .find((inst) => inst.address === 0x2458a);
    expect(planetMapInst).toMatchObject({
      kind: "bit",
      operation: "bset",
      dynamic: false,
      bit: 1,
      dst: { kind: "disp", register: 0, displacement: 24 },
    });
    // 0x6e78: jmp (d8(pc),D0.w) в inline-цепочку BRA.W (0x6e7c..): слоты — код,
    // а не signed16-таблица; 0x181a вызывает колбэк 0x6d10 из VBlank.
    const inlineSite = program.indirectSites.find((site) => site.instructionAddress === 0x6e78);
    expect(inlineSite).toMatchObject({ mnemonic: "jmp", check: "target-set" });
    expect(inlineSite!.resolvedTargets).toContain(0x6e7c);
    expect(program.jumpTables.some((table) => table.tableAddress === 0x6e7c)).toBe(false);
    expect(program.functions.some((fn) => fn.entryAddress === 0x6e7c)).toBe(true);
    // 0x2e312: jmp (d8(pc),D0.w) в inline-таблицу заглушек RTS/BRA.S (0x2e316..).
    const rtsStubSite = program.indirectSites.find((site) => site.instructionAddress === 0x2e312);
    expect(rtsStubSite).toMatchObject({ mnemonic: "jmp", check: "target-set" });
    expect(rtsStubSite!.resolvedTargets).toEqual([0x2e316, 0x2e318, 0x2e31a, 0x2e31c, 0x2e31e]);
    expect(program.functions.some((fn) => fn.entryAddress === 0x2e198)).toBe(true);
    expect(program.functions.some((fn) => fn.entryAddress === 0x2e316)).toBe(true);
    expect(program.functions.some((fn) => fn.entryAddress === 0x6d10)).toBe(true);
    // 0x78d0 (диспетчер на старте миссии) грузит LEA label(pc),a5 и вызывает
    // 0x771c/0x7774/0x7820/0x7878, которые делают JSR (a5) на 0x746c/0x7508/
    // 0x75b4/0x7652. Без seed'ов из LEA-регистра — halt indirect-bounds (PC 0x77ca).
    for (const helperAddress of [0x746c, 0x7508, 0x75b4, 0x7652]) {
      const helper = program.functions.find((fn) => fn.entryAddress === helperAddress);
      expect(helper).toBeDefined();
      expect(helper!.sources).toContain("pointer");
      expect(program.codeRegions.some((region) => region.startAddress <= helperAddress && region.endAddress > helperAddress)).toBe(
        true,
      );
    }
    expect(program.indirectSites.find((site) => site.instructionAddress === 0x77c8)).toMatchObject({
      mnemonic: "jsr",
      check: "code-bounds",
    });
    expect(parseM68kLinkedProgram(program)).toEqual(program);
  });
});
