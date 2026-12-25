// Этап 12.6: точные тайминги GPGX (региональная сетка, reset/bus-refresh,
// статические/динамические такты IR в TS и WASM, reset-сдвиг HLE).
import { describe, expect, it } from "vitest";
import ts from "typescript";
import {
  GENESIS_CYCLES_PER_LINE,
  GENESIS_NTSC_CYCLES_PER_FRAME,
  GENESIS_NTSC_RESET_CYCLES,
  GENESIS_NTSC_RESET_REFRESH_CYCLES,
  GENESIS_PAL_CYCLES_PER_FRAME,
  GENESIS_PAL_RESET_CYCLES,
  GENESIS_PAL_RESET_REFRESH_CYCLES,
  lineBoundaryCycles,
} from "@ai-gen-reverser/runtime/core/genesis-region.js";
import { hleInterruptCycles } from "@ai-gen-reverser/runtime/core/hle-genesis.js";
import { buildM68kIrProgram } from "@ai-gen-reverser/extractor/core/m68k-ir.js";
import { emitM68kTypeScript } from "@ai-gen-reverser/extractor/core/m68k-ts-backend.js";
import { emitM68kWasm, loadM68kWasmModule } from "@ai-gen-reverser/extractor/core/m68k-wasm-backend.js";
import { compileLinkedCore } from "@ai-gen-reverser/extractor/core/m68k-linked-core.js";
import {
  createM68kHleCoreFromModule,
  createM68kHleCoreFromWasm,
  runM68kHle,
  type M68kHleCoreState,
} from "@ai-gen-reverser/extractor/core/m68k-hle-runtime.js";
import { GenesisMemory } from "@ai-gen-reverser/extractor/core/m68k-emulator.js";

function romWithWords(words: number[]): Buffer {
  const rom = Buffer.alloc(0x1000);
  rom.writeUInt32BE(0x00fffffc, 0);
  rom.writeUInt32BE(0x200, 4);
  for (let i = 0; i < words.length; i++) rom.writeUInt16BE(words[i]! & 0xffff, 0x200 + i * 2);
  return rom;
}

interface LoadedTsCore {
  createM68kCoreState(overrides?: Record<string, unknown>): Record<string, unknown> & {
    d: number[];
    a: number[];
    sr: number;
    pc: number;
    steps: number;
    cycles: number;
    refreshCycles: number;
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

function runTimingProgram(
  words: number[],
  options: {
    maxSteps?: number;
    refreshCycles?: number;
    initialCycles?: number;
    d?: number[];
  } = {},
) {
  const rom = romWithWords(words);
  const maxSteps = options.maxSteps ?? words.length;
  const program = buildM68kIrProgram(rom, {
    entryAddress: 0x200,
    instructionCount: words.length,
    stopAtTerminator: false,
  });
  const tsCore = loadGeneratedTs(emitM68kTypeScript(program));
  const wasmCore = loadM68kWasmModule(emitM68kWasm(program));
  const makeInit = (): Record<string, unknown> => ({
    d: options.d ?? [0, 0, 0, 0, 0, 0, 0, 0],
    a: [0, 0, 0, 0, 0, 0, 0, 0x00fffffc],
    sr: 0x2700,
    pc: 0x200,
    usp: 0,
    ssp: 0x00fffffc,
    steps: 0,
    cycles: options.initialCycles ?? 0,
    refreshCycles: options.refreshCycles ?? 62,
    halted: false,
    stopReason: null,
  });
  const tsState = tsCore.runM68kCore(new GenesisMemory(rom), tsCore.createM68kCoreState(makeInit()), {
    maxSteps,
  });
  const wasmState = wasmCore.run(new GenesisMemory(rom), makeInit() as never, { maxSteps });
  expect(wasmState.cycles).toBe(tsState.cycles);
  expect(wasmState.steps).toBe(tsState.steps);
  return { tsState, wasmState };
}

describe("Этап 12.6: региональная сетка GPGX и HLE-сброс", () => {
  it("фиксирует точные границы кадров/строк и reset/bus-refresh константы", () => {
    expect(GENESIS_CYCLES_PER_LINE).toBe(488); // номинальная константа 12.3
    expect(GENESIS_NTSC_CYCLES_PER_FRAME).toBe(128006);
    expect(GENESIS_PAL_CYCLES_PER_FRAME).toBe(152923);
    expect(lineBoundaryCycles(0)).toBe(0);
    expect(lineBoundaryCycles(1)).toBe(Math.ceil(3420 / 7)); // 489
    expect(lineBoundaryCycles(7)).toBe(3420);
    expect(lineBoundaryCycles(262)).toBe(128006);
    expect(lineBoundaryCycles(313)).toBe(152923);
    expect(GENESIS_NTSC_RESET_CYCLES).toBe(112066);
    expect(GENESIS_NTSC_RESET_REFRESH_CYCLES).toBe(112128);
    expect(GENESIS_PAL_RESET_CYCLES).toBe(123792);
    expect(GENESIS_PAL_RESET_REFRESH_CYCLES).toBe(123904);
  });

  it("hleInterruptCycles повторяет GPGX-зависимость 50..59 от cycles % 10", () => {
    expect([0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((cycles) => hleInterruptCycles(cycles))).toEqual([
      50, 59, 58, 57, 56, 55, 54, 53, 52, 51,
    ]);
    expect(hleInterruptCycles(10)).toBe(50);
    expect(hleInterruptCycles(123)).toBe(57);
    expect(hleInterruptCycles(124)).toBe(56);
  });

  it("runM68kHle применяет GPGX reset-сдвиг только на региональной сетке без явных опций", () => {
    const rom = romWithWords([0x4e71]); // nop
    const compiled = compileLinkedCore(rom, { discoverRamCode: false });
    const loadedTs = loadGeneratedTs(compiled.typescript);
    const tsCore = createM68kHleCoreFromModule(
      loadedTs as unknown as Parameters<typeof createM68kHleCoreFromModule>[0],
    );
    const wasmCore = createM68kHleCoreFromWasm(loadM68kWasmModule(compiled.wasm));
    for (const core of [tsCore, wasmCore]) {
      const ntsc = runM68kHle(rom, core, { region: "ntsc", maxSteps: 1, sentinelReturn: false });
      expect(ntsc.cycles).toBe(GENESIS_NTSC_RESET_CYCLES + 4);
      const pal = runM68kHle(rom, core, { region: "pal", maxSteps: 1, sentinelReturn: false });
      expect(pal.cycles).toBe(GENESIS_PAL_RESET_CYCLES + 4);
      // Явный entryPoint/cyclesPerFrame/таймеры отключают сдвиг (стенды и синтетика).
      const customEntry = runM68kHle(rom, core, {
        maxSteps: 1,
        sentinelReturn: false,
        entryPoint: 0x200,
      });
      expect(customEntry.cycles).toBe(4);
      const customFrame = runM68kHle(rom, core, {
        maxSteps: 1,
        sentinelReturn: false,
        cyclesPerFrame: 1000,
      });
      expect(customFrame.cycles).toBe(4);
      const customTimer = runM68kHle(rom, core, {
        maxSteps: 1,
        sentinelReturn: false,
        timers: [{ id: "t", periodCycles: 1000, level: 3, delayCycles: 10, periodic: false }],
      });
      expect(customTimer.cycles).toBe(4);
    }
  });
});

describe("Этап 12.6: точные такты M68k IR в TS и WASM", () => {
  it("считает статические такты EA/MOVE/ADD", () => {
    // moveq #5,d0 (4) + add.l d0,d1 (8) + nop (4)
    expect(runTimingProgram([0x7005, 0xd280, 0x4e71]).tsState.cycles).toBe(16);
    // move.w #20,d0 (8) + move.l #$12345678,d1 (12) + nop (4)
    expect(
      runTimingProgram([0x303c, 0x0014, 0x223c, 0x1234, 0x5678, 0x4e71], { maxSteps: 3 }).tsState.cycles,
    ).toBe(24);
  });

  it("считает условные переходы (short/word taken/not-taken) и DBcc", () => {
    // moveq #0,d0 (4) + beq.s taken (10) + nop (4)
    expect(runTimingProgram([0x7000, 0x6702, 0x4e71, 0x4e71], { maxSteps: 3 }).tsState.cycles).toBe(18);
    // moveq #1,d0 (4) + beq.s not-taken (8) + nop (4)
    expect(runTimingProgram([0x7001, 0x6702, 0x4e71, 0x4e71], { maxSteps: 3 }).tsState.cycles).toBe(16);
    // moveq #1,d0 (4) + beq.w not-taken (12) + nop (4)
    expect(
      runTimingProgram([0x7001, 0x6700, 0x0004, 0x4e71, 0x4e71], { maxSteps: 3 }).tsState.cycles,
    ).toBe(20);
    // DBF: d0=0 -> decrement до 0xFFFF (expired, 14); d0=2 -> taken (10); DBT -> 12
    expect(runTimingProgram([0x7000, 0x51c8, 0x0000], { maxSteps: 2 }).tsState.cycles).toBe(18);
    expect(runTimingProgram([0x7002, 0x51c8, 0x0000], { maxSteps: 2 }).tsState.cycles).toBe(14);
    expect(runTimingProgram([0x7000, 0x50c8, 0x0000], { maxSteps: 2 }).tsState.cycles).toBe(16);
  });

  it("считает Scc (Dreg true +2), сдвиги (immediate/register count) и битовые операции", () => {
    // SEQ D0 при Z=1 (true): 6 + 2; при Z=0 (false): 6
    expect(runTimingProgram([0x7000, 0x57c0], { maxSteps: 2 }).tsState.cycles).toBe(4 + 6 + 2);
    expect(runTimingProgram([0x7001, 0x57c0], { maxSteps: 2 }).tsState.cycles).toBe(4 + 6);
    // ASL.L #3,D0: 8 + 2*3 = 14
    expect(runTimingProgram([0x7001, 0xe780], { maxSteps: 2 }).tsState.cycles).toBe(4 + 14);
    // LSL.L D1,D0 (d1=3): 8 + 2*3 = 14
    expect(runTimingProgram([0x7203, 0x7001, 0xe3a0], { maxSteps: 3 }).tsState.cycles).toBe(4 + 4 + 14);
    // BCLR #20,D0: 12 + 2 (номер бита >= 16 для Dn); BCLR D1,D0: 8, при bit>=16 = 10
    expect(runTimingProgram([0x0880, 0x0014], { maxSteps: 1 }).tsState.cycles).toBe(14);
    expect(runTimingProgram([0x7205, 0x0380], { maxSteps: 2 }).tsState.cycles).toBe(4 + 8);
    expect(runTimingProgram([0x7214, 0x0380], { maxSteps: 2 }).tsState.cycles).toBe(4 + 10);
  });

  it("считает CHK (обычный/исключение) и динамические MUL/DIV", () => {
    // CHK.W D1,D0: d0=10 <= d1=20 (без trap): 8 + 8 + 10
    expect(
      runTimingProgram([0x303c, 0x000a, 0x323c, 0x0014, 0x4181], { maxSteps: 3 }).tsState.cycles,
    ).toBe(8 + 8 + 10);
    // CHK.W D1,D0: d0=20 > d1=10 (trap): +28
    const trapped = runTimingProgram([0x303c, 0x0014, 0x323c, 0x000a, 0x4181], { maxSteps: 3 });
    expect(trapped.tsState.cycles).toBe(8 + 8 + 10 + 28);
    expect(trapped.tsState.stopReason).toBe("trap");
    // MULU.W D1,D0 (d1=5 -> 2 единичных бита: 38 + 2*2 = 42)
    expect(runTimingProgram([0x7205, 0x7003, 0xc0c1], { maxSteps: 3 }).tsState.cycles).toBe(4 + 4 + 42);
    // MULS.W D1,D0 (GPGX: (src<<1)^src = 15 -> 4 бита: 38 + 8 = 46)
    expect(runTimingProgram([0x7205, 0x7003, 0xc1c1], { maxSteps: 3 }).tsState.cycles).toBe(4 + 4 + 46);
    // DIVU.W D1,D0: d0=10, d1=2 (GPGX UseDivuCycles: 134)
    const divu = runTimingProgram([0x7202, 0x700a, 0x80c1], { maxSteps: 3 });
    expect(divu.tsState.cycles).toBe(4 + 4 + 134);
    // DIVS.W D1,D0: d0=10, d1=3 (GPGX UseDivsCycles: 148)
    const divs = runTimingProgram([0x7203, 0x700a, 0x81c1], { maxSteps: 3 });
    expect(divs.tsState.cycles).toBe(4 + 4 + 148);
  });

  it("применяет bus-refresh +2 при пересечении порога и сдвигает порог на +128", () => {
    // 16 NOP (64 такта) ещё не пересекают refresh на старте инструкции; 17-й стартует с 64 >= 62:
    // +2 и порог 64+128=192, затем сам NOP +4 => 70.
    const seventeen = Array.from({ length: 17 }, () => 0x4e71);
    const refreshed = runTimingProgram(seventeen, { maxSteps: 17 });
    expect(refreshed.tsState.cycles).toBe(70);
    expect(refreshed.wasmState.refreshCycles).toBe(192);
    // Явный порог 10: второй NOP стартует с 4<10, третий — с 8<10, четвёртый — с 12>=10.
    const four = runTimingProgram([0x4e71, 0x4e71, 0x4e71, 0x4e71], {
      maxSteps: 4,
      refreshCycles: 10,
    });
    expect(four.tsState.cycles).toBe(4 * 4 + 2);
    expect(four.tsState.refreshCycles).toBe(12 + 128);
  });
});
