import { describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { spawnSync } from "child_process";
import ts from "typescript";
import {
  computeLiftedProgramHash,
  parseLiftedProgram,
  parseLiftedProgramJson,
  stringifyLiftedProgram,
  validateLiftedProgram,
  LiftedProgramValidationError,
  type LiftedProgram,
} from "@ai-gen-reverser/contracts/lifted-program.js";
import { liftM68kProgram } from "@ai-gen-reverser/extractor/core/ir-lift.js";
import { makeTmpWorkspace } from "./helpers/fixture-rom.js";

const repoRoot = process.cwd();
const distEntry = path.join(repoRoot, "dist", "index.js");

function makeRom(write: (ctx: { put: (address: number, words: number[]) => void; rom: Buffer }) => void): Buffer {
  const rom = Buffer.alloc(0x2000);
  rom.writeUInt32BE(0x00fffffc, 0);
  rom.writeUInt32BE(0x00000200, 4);
  const put = (address: number, words: number[]): void => {
    for (let i = 0; i < words.length; i++) rom.writeUInt16BE(words[i] & 0xffff, address + i * 2);
  };
  write({ put, rom });
  return rom;
}

function syntheticRom(): Buffer {
  return makeRom(({ put }) => {
    // 0x200: jsr 0x300; jsr 0x400; jsr 0x500; rts
    put(0x200, [0x4eb9, 0x0000, 0x0300, 0x4eb9, 0x0000, 0x0400, 0x4eb9, 0x0000, 0x0500, 0x4e75]);
    // 0x300: move.b 0xA10003, d0; rts — input
    put(0x300, [0x1039, 0x00a1, 0x0003, 0x4e75]);
    // 0x400: move.w #0x1234, 0xFF0010; rts — movement via RAM player binding
    put(0x400, [0x33fc, 0x1234, 0x00ff, 0x0010, 0x4e75]);
    // 0x500: move.w 0xC00004, d1; rts — video via VDP status/control port
    put(0x500, [0x3239, 0x00c0, 0x0004, 0x4e75]);
  });
}

const markup = {
  functions: [
    { address: "0x000300", name: "readControllerInput", evidence: ["markup:functions"] },
    { address: "0x000400", name: "updatePlayerPosition", evidence: ["markup:functions"] },
    { address: "0x000500", name: "readVdpStatus", evidence: ["markup:functions"] },
  ],
  bindings: [
    { address: "0x00FF0010", sizeBytes: 2, role: "player", name: "playerPosX", evidence: ["test"] },
  ],
};

describe("lifted-program (этап 14.1)", () => {
  it("поднимает IR в читаемый TS по подсистемам, аннотирует порты/память/вызовы и детерминирован", () => {
    const rom = syntheticRom();
    const options = {
      game: "synthetic",
      markup,
      linkOptions: { discoverRamCode: false },
    } as const;
    const report = liftM68kProgram(rom, options);
    const again = liftM68kProgram(rom, options);

    expect(stringifyLiftedProgram(report)).toBe(stringifyLiftedProgram(again));
    expect(report.format).toBe("lifted-program");
    expect(report.game).toBe("synthetic");
    expect(report.sources.markup).toBe(true);
    expect(report.contentHash).toBe(computeLiftedProgramHash(report));

    const parsed = parseLiftedProgramJson(stringifyLiftedProgram(report));
    expect(parsed.contentHash).toBe(report.contentHash);

    const inputFn = report.functions.find((fn) => fn.name === "readControllerInput");
    expect(inputFn).toBeDefined();
    expect(inputFn!.entryAddress).toBe(0x300);
    expect(inputFn!.subsystem).toBe("input");
    expect(inputFn!.subsystemConfidence).toBe("high");
    expect(inputFn!.annotations.some((a) => a.kind === "port" && a.text.includes("controller1Data"))).toBe(true);
    expect(inputFn!.source).toContain("export function readControllerInput(");
    expect(inputFn!.source).toContain("_readMem(state, memory, _a1, 1)");
    expect(inputFn!.source).toContain("controller1Data");

    const movementFn = report.functions.find((fn) => fn.name === "updatePlayerPosition");
    expect(movementFn).toBeDefined();
    expect(movementFn!.subsystem).toBe("movement");
    expect(movementFn!.subsystemConfidence).toBe("high");
    expect(movementFn!.annotations.some((a) => a.kind === "memory" && a.text.includes("playerPosX"))).toBe(true);

    const vdpFn = report.functions.find((fn) => fn.name === "readVdpStatus");
    expect(vdpFn).toBeDefined();
    expect(vdpFn!.subsystem).toBe("video");
    expect(vdpFn!.annotations.some((a) => a.text.includes("vdpControlStatus"))).toBe(true);

    const rootFn = report.functions.find((fn) => fn.entryAddress === 0x200);
    expect(rootFn).toBeDefined();
    expect(rootFn!.calls.map((call) => call.targetAddress)).toEqual([0x300, 0x400, 0x500]);
    expect(rootFn!.calls.every((call) => call.targetName !== null && call.targetId !== null)).toBe(true);
    expect(rootFn!.annotations.some((a) => a.kind === "call" && a.text.includes("readControllerInput"))).toBe(true);

    expect(report.subsystems.map((s) => s.id)).toContain("input");
    expect(report.subsystems.map((s) => s.id)).toContain("movement");
    expect(report.subsystems.map((s) => s.id)).toContain("video");
    expect(report.files.map((f) => f.path)).toEqual(["runtime.ts", "input.ts", "movement.ts", "video.ts", "index.ts"]);
    expect(report.summary.functions).toBe(report.functions.length);
    expect(report.summary.instructions).toBe(report.functions.reduce((sum, fn) => sum + fn.instructionCount, 0));
    expect(report.summary.annotations).toBe(report.functions.reduce((sum, fn) => sum + fn.annotations.length, 0));
    expect(report.summary.annotatedFunctions).toBe(report.functions.length);

    for (const file of report.files) {
      const transpiled = ts.transpileModule(file.content, {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, strict: true },
        reportDiagnostics: true,
      });
      expect(transpiled.diagnostics ?? []).toEqual([]);
    }
  });

  it("сохраняет исходное имя функции в originalName до нормализации идентификатора", () => {
    const report = liftM68kProgram(syntheticRom(), {
      game: "synthetic",
      markup: {
        ...markup,
        functions: [
          { address: "0x000300", name: "read controller-input!", evidence: ["markup:functions"] },
        ],
      },
      linkOptions: { discoverRamCode: false },
    });
    const fn = report.functions.find((item) => item.entryAddress === 0x300)!;
    expect(fn.name).toBe("read_controller_input");
    expect(fn.originalName).toBe("read controller-input!");
  });

  it("сгенерированный TS исполняет семантику инструкций (runtime + input module)", () => {
    const report = liftM68kProgram(syntheticRom(), {
      game: "synthetic",
      markup,
      linkOptions: { discoverRamCode: false },
    });
    const runtimeSource = report.files.find((file) => file.path === "runtime.ts")!.content;
    const inputSource = report.files.find((file) => file.path === "input.ts")!.content;
    const runtimeOut = ts.transpileModule(runtimeSource, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, strict: true },
      reportDiagnostics: true,
    });
    expect(runtimeOut.diagnostics ?? []).toEqual([]);
    const runtimeExports: Record<string, unknown> = {};
    new Function("exports", "module", runtimeOut.outputText)(
      runtimeExports,
      { exports: runtimeExports },
    );

    const inputOut = ts.transpileModule(inputSource, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, strict: true },
      reportDiagnostics: true,
    });
    expect(inputOut.diagnostics ?? []).toEqual([]);
    const inputExports: Record<string, unknown> = {};
    const requireShim = (id: string): unknown => {
      if (id === "./runtime.js") return runtimeExports;
      throw new Error(`unexpected require ${id}`);
    };
    new Function("exports", "module", "require", inputOut.outputText)(
      inputExports,
      { exports: inputExports },
      requireShim,
    );

    const readControllerInput = inputExports.readControllerInput as (
      memory: Record<string, (...args: number[]) => number | void>,
      state: Record<string, unknown>,
    ) => void;
    expect(typeof readControllerInput).toBe("function");
    const memory = {
      read8: (address: number) => (address === 0xa10003 ? 0xab : 0),
      read16: () => 0,
      read32: () => 0,
      write8: () => undefined,
      write16: () => undefined,
      write32: () => undefined,
    };
    const state = {
      d: [0, 0, 0, 0, 0, 0, 0, 0],
      a: [0, 0, 0, 0, 0, 0, 0, 0x00ffff00],
      sr: 0x2700,
      pc: 0x300,
      usp: 0,
      ssp: 0,
      steps: 0,
      cycles: 0,
      refreshCycles: 62,
      halted: false,
      stopReason: null as string | null,
    };
    readControllerInput(memory, state);
    expect((state.d as number[])[0] & 0xff).toBe(0xab);
    expect(state.cycles as number).toBeGreaterThan(0);
    expect(state.stopReason).toBe("returned");
  });

  it("классифицирует подсистемы без конфига/разметки по портам и именам", () => {
    const rom = makeRom(({ put }) => {
      put(0x200, [0x4eb9, 0x0000, 0x0300, 0x4eb9, 0x0000, 0x0400, 0x4e75]);
      // 0x300: move.b 0xA10003, d0; rts
      put(0x300, [0x1039, 0x00a1, 0x0003, 0x4e75]);
      // 0x400: move.w 0xC00004, d1; rts
      put(0x400, [0x3239, 0x00c0, 0x0004, 0x4e75]);
    });
    const report = liftM68kProgram(rom, { linkOptions: { discoverRamCode: false } });
    expect(report.sources.markup).toBe(false);
    expect(report.sources.config).toBe(false);
    const inputFn = report.functions.find((fn) => fn.entryAddress === 0x300)!;
    const videoFn = report.functions.find((fn) => fn.entryAddress === 0x400)!;
    expect(inputFn.subsystem).toBe("input");
    expect(videoFn.subsystem).toBe("video");
    expect(inputFn.subsystemEvidence.some((line) => line.includes("controller1Data"))).toBe(true);
    expect(videoFn.subsystemEvidence.some((line) => line.includes("vdpControlStatus"))).toBe(true);
  });

  it("поднимает цикл с условным переходом в структурированный while", () => {
    const rom = makeRom(({ put }) => {
      put(0x200, [0x4eb9, 0x0000, 0x0300, 0x4e75]);
      // 0x300: move.w 0xC00004, d1; bne.s -8; rts (ожидание VDP-статуса)
      put(0x300, [0x3239, 0x00c0, 0x0004, 0x66f8, 0x4e75]);
    });
    const report = liftM68kProgram(rom, { linkOptions: { discoverRamCode: false } });
    const loopFn = report.functions.find((fn) => fn.entryAddress === 0x300)!;
    expect(loopFn.subsystem).toBe("video");
    expect(loopFn.source).toContain("loop_0x000300: while (true)");
    expect(loopFn.source).toContain("continue loop_0x000300;");
    expect(loopFn.source).not.toContain("switch (state.pc");
    expect(loopFn.warnings).toEqual([]);
  });

  it("учитывает реальные формы config.logic.data.tables и gameplay.tables", () => {
    const rom = makeRom(({ put }) => {
      put(0x200, [0x4eb9, 0x0000, 0x0300, 0x4e75]);
      // 0x300: move.w 0xFF0080, d0; rts — внутри таблицы entrySize*count
      put(0x300, [0x3039, 0x00ff, 0x0080, 0x4e75]);
    });
    const config = {
      logic: {
        functions: { updateUnit: { address: "0x000300", instructionCount: 3 } },
        data: {
          tables: {
            playerTable: { address: "0xFF0010", entrySize: 8, count: 16, fields: [] },
          },
        },
      },
    };
    const fromConfig = liftM68kProgram(rom, {
      config,
      linkOptions: { discoverRamCode: false },
    });
    const fn = fromConfig.functions.find((item) => item.entryAddress === 0x300)!;
    expect(fn.name).toBe("updateUnit");
    expect(fn.annotations.some((a) => a.kind === "memory" && a.text.includes("playerTable"))).toBe(true);
    expect(fn.subsystem).toBe("movement");
    expect(fn.annotations.some((a) => a.text.includes("memory state:playerTable"))).toBe(false);

    const gameplay = {
      tables: [
        { id: "playerTable", address: "0x00FF0010", entrySize: 8, count: 16, fields: [], rows: [] },
      ],
    };
    const fromGameplay = liftM68kProgram(rom, {
      gameplay,
      linkOptions: { discoverRamCode: false },
    });
    const gpFn = fromGameplay.functions.find((item) => item.entryAddress === 0x300)!;
    expect(fromGameplay.sources.gameplay).toBe(true);
    expect(gpFn.annotations.some((a) => a.kind === "memory" && a.text.includes("playerTable"))).toBe(true);
    expect(gpFn.annotations.some((a) => a.text.includes("table_0"))).toBe(false);
  });

  it("применяет code-map имена, коллизии имён и порты YM2612/PSG/Z80", () => {
    const rom = makeRom(({ put }) => {
      put(0x200, [
        0x4eb9, 0x0000, 0x0300,
        0x4eb9, 0x0000, 0x0400,
        0x4eb9, 0x0000, 0x0500,
        0x4e75,
      ]);
      // 0x300: move.w 0xA04000, d0; rts — YM2612
      put(0x300, [0x3039, 0x00a0, 0x4000, 0x4e75]);
      // 0x400: move.w 0x7F11, d0; rts — PSG через Z80-окно
      put(0x400, [0x3039, 0x0000, 0x7f11, 0x4e75]);
      // 0x500: move.w 0xA00000, d0; rts — Z80 RAM
      put(0x500, [0x3039, 0x00a0, 0x0000, 0x4e75]);
    });
    const codeMap = {
      functions: [
        { key: "fn_300", hexAddress: "0x000300", nameCandidates: [{ name: "readControllerInput", confidence: "high" }] },
        { key: "fn_400", hexAddress: "0x000400", nameCandidates: [{ name: "readControllerInput", confidence: "high" }] },
      ],
    };
    const report = liftM68kProgram(rom, { codeMap, linkOptions: { discoverRamCode: false } });
    expect(report.sources.codeMap).toBe(true);
    const fn300 = report.functions.find((fn) => fn.entryAddress === 0x300)!;
    const fn400 = report.functions.find((fn) => fn.entryAddress === 0x400)!;
    const fn500 = report.functions.find((fn) => fn.entryAddress === 0x500)!;
    expect(fn300.name).toBe("readControllerInput");
    expect(fn400.name).toBe("readControllerInput_2");
    expect(new Set(report.functions.map((fn) => fn.name)).size).toBe(report.functions.length);
    expect(fn300.annotations.some((a) => a.text.includes("ym2612"))).toBe(true);
    expect(fn400.annotations.some((a) => a.text.includes("psg-z80"))).toBe(true);
    expect(fn500.annotations.some((a) => a.text.includes("z80Ram"))).toBe(true);
    expect(fn300.subsystem).toBe("audio");
    expect(fn400.subsystem).toBe("audio");
    expect(fn500.subsystem).toBe("audio");
  });

  it("maxFunctions не оставляет висячих targetId и проверяется контрактом", () => {
    const report = liftM68kProgram(syntheticRom(), {
      markup,
      maxFunctions: 2,
      linkOptions: { discoverRamCode: false },
    });
    expect(report.functions).toHaveLength(2);
    expect(report.warnings.some((warning) => warning.includes("maxFunctions"))).toBe(true);
    const ids = new Set(report.functions.map((fn) => fn.id));
    for (const fn of report.functions) {
      for (const call of fn.calls) {
        if (call.targetId !== null) {
          expect(ids.has(call.targetId)).toBe(true);
          expect(call.targetName).not.toBeNull();
        } else {
          expect(call.targetName).toBeNull();
        }
      }
    }
    expect(report.summary.unresolvedCalls).toBeGreaterThan(0);
    expect(validateLiftedProgram(report).valid).toBe(true);

    const tampered: LiftedProgram = {
      ...report,
      functions: report.functions.map((fn, index) =>
        index === 0 && fn.calls.length > 0
          ? {
              ...fn,
              calls: [{ ...fn.calls[0], targetId: "function:0xFFFFFF", targetName: "ghost" }],
            }
          : fn,
      ),
    };
    const invalid = validateLiftedProgram(tampered);
    expect(invalid.valid).toBe(false);
    if (!invalid.valid) {
      expect(invalid.errors.join("\n")).toMatch(/unknown function id/);
    }
  });

  it("использует fallback-диспетчер для пересекающихся интервалов CFG и поддерживает dbcc", () => {
    const crossingRom = makeRom(({ put }) => {
      put(0x200, [0x4eb9, 0x0000, 0x0300, 0x4e75]);
      // beq.s 0x306; bne.s 0x308; nop; rts; rts — интервалы [0,3) и [1,4) пересекаются
      put(0x300, [0x6704, 0x6604, 0x4e71, 0x4e75, 0x4e75]);
    });
    const crossing = liftM68kProgram(crossingRom, { linkOptions: { discoverRamCode: false } });
    const crossingFn = crossing.functions.find((fn) => fn.entryAddress === 0x300)!;
    expect(crossingFn.source).toContain("switch (state.pc & 0xffffff)");
    expect(crossingFn.warnings.some((warning) => warning.includes("pc dispatcher fallback"))).toBe(true);
    expect(crossing.warnings.some((warning) => warning.includes("CFG fallback"))).toBe(true);
    const transpiled = ts.transpileModule(crossingFn.source, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, strict: true },
      reportDiagnostics: true,
    });
    expect(transpiled.diagnostics ?? []).toEqual([]);

    const dbccRom = makeRom(({ put }) => {
      put(0x200, [0x4eb9, 0x0000, 0x0300, 0x4e75]);
      // moveq #5,d0; dbf d0, 0x300; rts
      put(0x300, [0x7005, 0x51c8, 0xfffc, 0x4e75]);
    });
    const dbcc = liftM68kProgram(dbccRom, { linkOptions: { discoverRamCode: false } });
    const dbccFn = dbcc.functions.find((fn) => fn.entryAddress === 0x300)!;
    expect(dbccFn.source).toContain("_low !== 0xffff");
    expect(dbccFn.source).toContain("continue loop_0x000300;");
    expect(dbccFn.source).not.toContain("switch (state.pc");
  });

  it("не конфликтует по фиксированным именам эмиттера при нескольких Scc/Movep в функции", () => {
    const loadSubsystemModule = (report: LiftedProgram, entryAddress: number): Record<string, unknown> => {
      const subsystem = report.subsystems.find((item) => item.functionIds.includes(`function:0x${entryAddress.toString(16).toUpperCase().padStart(6, "0")}`))!;
      const runtimeSource = report.files.find((file) => file.path === "runtime.ts")!.content;
      const moduleSource = report.files.find((file) => file.path === subsystem.file)!.content;
      const compile = (source: string): string => {
        const out = ts.transpileModule(source, {
          compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, strict: true },
          reportDiagnostics: true,
        });
        expect(out.diagnostics ?? []).toEqual([]);
        return out.outputText;
      };
      const runtimeExports: Record<string, unknown> = {};
      new Function("exports", "module", compile(runtimeSource))(runtimeExports, { exports: runtimeExports });
      const moduleExports: Record<string, unknown> = {};
      new Function("exports", "module", "require", compile(moduleSource))(
        moduleExports,
        { exports: moduleExports },
        (id: string) => {
          if (id === "./runtime.js") return runtimeExports;
          throw new Error(`unexpected require ${id}`);
        },
      );
      return moduleExports;
    };

    const sccRom = makeRom(({ put }) => {
      put(0x200, [0x4eb9, 0x0000, 0x0300, 0x4e75]);
      // st d0 (scc cc=0); st d0; rts — два `_ccv` в одной функции
      put(0x300, [0x50c0, 0x50c0, 0x4e75]);
    });
    const sccReport = liftM68kProgram(sccRom, { linkOptions: { discoverRamCode: false } });
    const sccFn = sccReport.functions.find((item) => item.entryAddress === 0x300)!;
    expect(sccFn.source).toContain("_ccv");
    expect(validateLiftedProgram(sccReport).valid).toBe(true);
    const sccExports = loadSubsystemModule(sccReport, 0x300);
    expect(typeof sccExports[sccFn.name]).toBe("function");

    const movepRom = makeRom(({ put }) => {
      put(0x200, [0x4eb9, 0x0000, 0x0300, 0x4e75]);
      // movep.w (0,a0),d0; movep.w (0,a0),d0; rts — два `_b0`/`_b1` в одной функции
      put(0x300, [0x0108, 0x0000, 0x0108, 0x0000, 0x4e75]);
    });
    const movepReport = liftM68kProgram(movepRom, { linkOptions: { discoverRamCode: false } });
    const movepFn = movepReport.functions.find((item) => item.entryAddress === 0x300)!;
    expect(movepFn.source).toContain("_b0");
    expect(validateLiftedProgram(movepReport).valid).toBe(true);
    const movepExports = loadSubsystemModule(movepReport, 0x300);
    expect(typeof movepExports[movepFn.name]).toBe("function");
  });

  it("разрешает вызов внутрь функции через покрывающий диапазон", () => {
    const rom = makeRom(({ put }) => {
      // reset: jsr 0x300; rts
      put(0x200, [0x4eb9, 0x0000, 0x0300, 0x4e75]);
      // 0x300: bsr.w 0x302; nop; rts — цель bsr (0x302) внутри той же функции
      put(0x300, [0x6100, 0x0000, 0x4e71, 0x4e75]);
    });
    const report = liftM68kProgram(rom, { linkOptions: { discoverRamCode: false } });
    const fn = report.functions.find((item) => item.entryAddress === 0x300)!;
    const innerCall = fn.calls.find((call) => call.targetAddress === 0x302)!;
    expect(innerCall).toBeDefined();
    expect(innerCall.targetId).toBe("function:0x000300");
    expect(innerCall.targetName).toBe("sub_0300");
    expect(validateLiftedProgram(report).valid).toBe(true);
    expect(parseLiftedProgram(report).contentHash).toBe(report.contentHash);
  });

  it("динамический jmp (a0) помечается indirect с null targetAddress и проходит контракт", () => {
    const rom = makeRom(({ put }) => {
      put(0x200, [0x4ed0]); // jmp (a0) — динамическая цель
    });
    const report = liftM68kProgram(rom, { linkOptions: { discoverRamCode: false } });
    const fn = report.functions.find((item) => item.entryAddress === 0x200)!;
    expect(fn.calls).toHaveLength(1);
    expect(fn.calls[0]).toMatchObject({
      kind: "indirect",
      targetAddress: null,
      targetId: null,
      targetName: null,
    });
    expect(validateLiftedProgram(report).valid).toBe(true);
  });

  it("не включает в calls вызовы из CFG-блоков вне [entryAddress, endAddress)", () => {
    const rom = makeRom(({ put }) => {
      // reset: jsr 0x300; rts
      put(0x200, [0x4eb9, 0x0000, 0x0300, 0x4e75]);
      // 0x2F0: jsr 0x400; rts — общий блок до точки входа 0x300
      put(0x2f0, [0x4eb9, 0x0000, 0x0400, 0x4e75]);
      // 0x300: bra.w 0x2F0 (PC после слова опкода = 0x302; disp = 0x2F0 - 0x302)
      put(0x300, [0x6000, 0xffee]);
      put(0x400, [0x4e75]);
    });
    const report = liftM68kProgram(rom, { linkOptions: { discoverRamCode: false } });
    const fn = report.functions.find((item) => item.entryAddress === 0x300)!;
    expect(fn.instructionCount).toBeGreaterThan(1); // блок 0x2F0 достижим из 0x300
    expect(fn.source).toContain("0x000400"); // jsr 0x400 действительно в теле функции
    expect(fn.calls).toEqual([]); // вызов 0x2F0: jsr 0x400 отброшен как вне диапазона
    expect(validateLiftedProgram(report).valid).toBe(true);
  });

  it("валидирует контракт: пути, дубли, сортировку, хеши, подсистемы и summary", () => {
    const report = liftM68kProgram(syntheticRom(), {
      game: "synthetic",
      markup,
      linkOptions: { discoverRamCode: false },
    });
    expect(validateLiftedProgram(report).valid).toBe(true);
    const hasError = (candidate: unknown, pattern: RegExp): void => {
      const result = validateLiftedProgram(candidate);
      expect(result.valid).toBe(false);
      if (!result.valid) expect(result.errors.join("\n")).toMatch(pattern);
    };
    const clone = (): LiftedProgram => JSON.parse(JSON.stringify(report)) as LiftedProgram;

    const badSummary = clone();
    badSummary.summary.functions += 1;
    hasError(badSummary, /summary\.functions/);
    const badHash = clone();
    badHash.contentHash = "0".repeat(64);
    expect(() => parseLiftedProgram(badHash)).toThrow(LiftedProgramValidationError);

    const badPath = clone();
    badPath.files[0].path = "../escape.ts";
    hasError(badPath, /path/);

    const badBytes = clone();
    badBytes.files[0].bytes += 1;
    hasError(badBytes, /files\[0\]\.bytes/);

    const badFileSha = clone();
    badFileSha.files[0].sha256 = "0".repeat(64);
    hasError(badFileSha, /files\[0\]\.sha256/);

    const badSourceSha = clone();
    badSourceSha.functions[0].sourceSha256 = "0".repeat(64);
    hasError(badSourceSha, /sourceSha256/);

    const duplicateName = clone();
    duplicateName.functions[1].name = duplicateName.functions[0].name;
    hasError(duplicateName, /duplicate TypeScript name/);

    const duplicateId = clone();
    duplicateId.functions[1].id = duplicateId.functions[0].id;
    hasError(duplicateId, /duplicate id/);

    const unsorted = clone();
    unsorted.functions = [unsorted.functions[1], unsorted.functions[0], ...unsorted.functions.slice(2)];
    hasError(unsorted, /sorted by entryAddress/);

    const incomplete = clone();
    const subsystem = incomplete.subsystems.find((item) => item.functionIds.length > 0)!;
    subsystem.functionIds = subsystem.functionIds.slice(1);
    hasError(incomplete, /does not cover exactly/);

    const badIndirect = clone();
    badIndirect.functions[0].calls = [
      {
        instructionAddress: 0x200,
        targetAddress: 0x300,
        targetId: null,
        targetName: null,
        kind: "indirect",
      },
    ];
    hasError(badIndirect, /indirect call must have null targetAddress/);
    expect(computeLiftedProgramHash(report)).toBe(report.contentHash);
  });

  it("CLI lift-ir: дефолтный/явный путь, id/max-functions, path-guard и ошибки опций", () => {
    const ws = makeTmpWorkspace();
    try {
      const rom = syntheticRom();
      fs.writeFileSync(ws.romPath, rom);
      const configDir = path.join(ws.root, "games-configs");
      fs.mkdirSync(configDir, { recursive: true });
      const configPath = path.join(configDir, "synth.json");
      fs.writeFileSync(
        configPath,
        JSON.stringify({
          logic: { functions: { readControllerInput: { address: "0x000300" } } },
        }),
      );
      const env = { ...process.env, WORKSPACE_PATH: ws.root, OPENAI_API_KEY: "" };
      const runCli = (args: string[]) =>
        spawnSync(process.execPath, [distEntry, "lift-ir", ...args], {
          cwd: repoRoot,
          env,
          encoding: "utf-8",
        });

      const run = runCli([ws.romPath, "--game-config", configPath]);
      expect(run.status, run.stderr).toBe(0);
      expect(run.stdout).toContain("Lifted program saved: workspace/extracted/test/lifted/lifted-program.json");
      const defaultReportPath = path.join(ws.root, "extracted", "test", "lifted", "lifted-program.json");
      expect(fs.existsSync(defaultReportPath)).toBe(true);
      const report = parseLiftedProgramJson(fs.readFileSync(defaultReportPath, "utf-8"));
      expect(report.sources.config).toBe(true);
      expect(report.functions.find((fn) => fn.entryAddress === 0x300)?.name).toBe("readControllerInput");
      for (const file of report.files) {
        expect(fs.existsSync(path.join(path.dirname(defaultReportPath), file.path))).toBe(true);
      }

      const custom = runCli([
        ws.romPath,
        "extracted/test/lifted/custom.json",
        "--id",
        "customgame",
        "--max-functions",
        "2",
      ]);
      expect(custom.status, custom.stderr).toBe(0);
      const customReport = parseLiftedProgramJson(
        fs.readFileSync(path.join(ws.root, "extracted", "test", "lifted", "custom.json"), "utf-8"),
      );
      expect(customReport.game).toBe("customgame");
      expect(customReport.functions).toHaveLength(2);
      expect(customReport.summary.unresolvedCalls).toBeGreaterThan(0);

      const unknown = runCli([ws.romPath, "--wat"]);
      expect(unknown.status).toBe(1);
      expect(unknown.stderr).toMatch(/unknown option --wat/);

      const missingRom = runCli([]);
      expect(missingRom.status).toBe(1);
      expect(missingRom.stderr).toMatch(/ROM path is required/);

      const escape = runCli([ws.romPath, "../escape.json"]);
      expect(escape.status).toBe(1);
      expect(escape.stderr).toMatch(/inside workspace\/extracted/);
      expect(fs.existsSync(path.join(ws.root, "extracted", "escape.json"))).toBe(false);

      const outsideInput = runCli([ws.romPath, "--game-config", path.join(repoRoot, "package.json")]);
      expect(outsideInput.status).toBe(1);
      expect(outsideInput.stderr).toMatch(/inside workspace/);

      const missingLinked = runCli([ws.romPath, "--linked", "linked/missing.json"]);
      expect(missingLinked.status).toBe(1);
      expect(missingLinked.stderr).toMatch(/not found|does not exist|ENOENT|inside workspace/i);
    } finally {
      ws.cleanup();
    }
  });
});
