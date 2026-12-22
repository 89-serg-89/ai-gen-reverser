import { describe, it, expect } from "vitest";
import ts from "typescript";
import {
  buildCallGraph,
  callGraphSummary,
  extractM68kCallSites,
  type CallGraphFunctionInput,
} from "@ai-gen-reverser/extractor/core/call-graph.js";
import { convertM68kToTypeScript, parseM68kDisassembly, resolveDirectTransferTarget } from "@ai-gen-reverser/extractor/core/m68k.js";

function r2Line(address: number, bytes: string, asm: string): string {
  return `0x${address.toString(16).padStart(8, "0")}      ${bytes}  ${asm}`;
}

function checkTypeScript(source: string): ts.Diagnostic[] {
  const result = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      strict: true,
    },
    reportDiagnostics: true,
  });
  return result.diagnostics ?? [];
}

describe("core/call-graph: извлечение прямых вызовов и хвостовых переходов", () => {
  it("находит JSR/BSR/JMP с прямыми целями и пропускает косвенные вызовы", () => {
    const disassembly = [
      r2Line(0x300, "4eb900000400", "jsr 0x00000400.l"),
      r2Line(0x306, "610000000a", "bsr 0x00000420"),
      r2Line(0x30a, "4ef900000420", "jmp 0x00000420.l"),
      r2Line(0x310, "4ed0", "jmp (a0)"),
      r2Line(0x312, "4e90", "jsr (a0)"),
      r2Line(0x314, "4eb900000500", "jsr 0x00000500(pc)"),
      r2Line(0x31a, "4e75", "rts"),
    ].join("\n");
    const instructions = parseM68kDisassembly(disassembly);
    const sites = extractM68kCallSites(instructions);

    expect(sites).toEqual([
      {
        instructionAddress: 0x300,
        targetAddress: 0x400,
        mnemonic: "jsr",
        kind: "call",
      },
      {
        instructionAddress: 0x306,
        targetAddress: 0x420,
        mnemonic: "bsr",
        kind: "call",
      },
      {
        instructionAddress: 0x30a,
        targetAddress: 0x420,
        mnemonic: "jmp",
        kind: "tail",
      },
      {
        instructionAddress: 0x314,
        targetAddress: 0x500,
        mnemonic: "jsr",
        kind: "call",
      },
    ]);

    expect(resolveDirectTransferTarget(instructions[3])).toBeNull();
    expect(resolveDirectTransferTarget(instructions[4])).toBeNull();
  });
});

describe("core/call-graph: построение графа между функциями", () => {
  it("разрешает цели по старту/диапазону, копит неразрешённые и находит циклы", () => {
    const functions: CallGraphFunctionInput[] = [
      {
        key: "mainLoop",
        name: "mainLoop",
        address: 0x300,
        endAddress: 0x30c,
        calls: [
          { instructionAddress: 0x300, targetAddress: 0x400, mnemonic: "jsr", kind: "call" },
          { instructionAddress: 0x306, targetAddress: 0x400, mnemonic: "bsr", kind: "call" },
          { instructionAddress: 0x30a, targetAddress: 0x900, mnemonic: "jsr", kind: "call" },
        ],
      },
      {
        key: "readJoystickInput",
        name: "readJoystickInput",
        address: 0x400,
        endAddress: 0x40c,
        calls: [{ instructionAddress: 0x408, targetAddress: 0x506, mnemonic: "jmp", kind: "tail" }],
      },
      {
        key: "waitForVBlank",
        name: "waitForVBlank",
        address: 0x500,
        endAddress: 0x50a,
        calls: [{ instructionAddress: 0x506, targetAddress: 0x402, mnemonic: "jsr", kind: "call" }],
      },
      {
        key: "recursiveHelper",
        name: "recursiveHelper",
        address: 0x600,
        endAddress: 0x608,
        calls: [{ instructionAddress: 0x604, targetAddress: 0x600, mnemonic: "jsr", kind: "call" }],
      },
    ];

    const graph = buildCallGraph(functions);
    expect(graph.nodes.map((node) => node.key)).toEqual([
      "mainLoop",
      "readJoystickInput",
      "waitForVBlank",
      "recursiveHelper",
    ]);
    expect(graph.edges).toEqual([
      {
        from: "mainLoop",
        fromAddress: "0x000300",
        instructionAddress: "0x000300",
        to: "readJoystickInput",
        toAddress: "0x000400",
        mnemonic: "jsr",
        kind: "call",
      },
      {
        from: "mainLoop",
        fromAddress: "0x000300",
        instructionAddress: "0x000306",
        to: "readJoystickInput",
        toAddress: "0x000400",
        mnemonic: "bsr",
        kind: "call",
      },
      {
        from: "mainLoop",
        fromAddress: "0x000300",
        instructionAddress: "0x00030A",
        to: null,
        toAddress: "0x000900",
        mnemonic: "jsr",
        kind: "call",
      },
      {
        from: "readJoystickInput",
        fromAddress: "0x000400",
        instructionAddress: "0x000408",
        to: "waitForVBlank",
        toAddress: "0x000506",
        mnemonic: "jmp",
        kind: "tail",
      },
      {
        from: "waitForVBlank",
        fromAddress: "0x000500",
        instructionAddress: "0x000506",
        to: "readJoystickInput",
        toAddress: "0x000402",
        mnemonic: "jsr",
        kind: "call",
      },
      {
        from: "recursiveHelper",
        fromAddress: "0x000600",
        instructionAddress: "0x000604",
        to: "recursiveHelper",
        toAddress: "0x000600",
        mnemonic: "jsr",
        kind: "call",
      },
    ]);

    const mainLoop = graph.nodes.find((node) => node.key === "mainLoop");
    expect(mainLoop).toMatchObject({
      key: "mainLoop",
      name: "mainLoop",
      address: "0x000300",
      endAddress: "0x00030C",
      calls: ["readJoystickInput"],
      callers: [],
    });
    expect(graph.nodes.find((node) => node.key === "readJoystickInput")).toMatchObject({
      calls: ["waitForVBlank"],
      callers: ["mainLoop", "waitForVBlank"],
    });
    expect(graph.unresolvedTargets).toEqual(["0x000900"]);
    expect(graph.cycles).toEqual([
      ["readJoystickInput", "waitForVBlank"],
      ["recursiveHelper"],
    ]);

    // Детерминированность вывода.
    expect(buildCallGraph(functions)).toEqual(graph);
    expect(callGraphSummary(graph)).toBe("6 edge(s), 4 function(s), 1 unresolved target(s), 2 cycle(s)");
  });

  it("отклоняет дубликаты ключей и поддерживает пустой граф", () => {
    expect(() =>
      buildCallGraph([
        { key: "dup", address: 0x200, endAddress: 0x210, calls: [] },
        { key: "dup", name: "dup", address: 0x300, endAddress: 0x310, calls: [] },
      ]),
    ).toThrow(/Duplicate call graph function key 'dup'/);

    const empty = buildCallGraph([]);
    expect(empty).toEqual({ nodes: [], edges: [], unresolvedTargets: [], cycles: [] });
  });

  it("не превращает внутрифункциональный jmp в самовызов/цикл и отклоняет одинаковые старты", () => {
    const graph = buildCallGraph([
      {
        key: "loopWithLocalJump",
        address: 0x300,
        endAddress: 0x320,
        calls: [
          { instructionAddress: 0x308, targetAddress: 0x310, mnemonic: "jmp", kind: "tail" },
          { instructionAddress: 0x30c, targetAddress: 0x300, mnemonic: "jmp", kind: "tail" },
          { instructionAddress: 0x318, targetAddress: 0x400, mnemonic: "jsr", kind: "call" },
        ],
      },
      { key: "callee", address: 0x400, endAddress: 0x410, calls: [] },
    ]);
    expect(graph.edges.map((edge) => [edge.from, edge.to, edge.mnemonic, edge.kind])).toEqual([
      ["loopWithLocalJump", "callee", "jsr", "call"],
    ]);
    expect(graph.cycles).toEqual([]);
    expect(graph.unresolvedTargets).toEqual([]);
    expect(graph.nodes.find((node) => node.key === "loopWithLocalJump")?.calls).toEqual(["callee"]);

    expect(() =>
      buildCallGraph([
        { key: "a", address: 0x200, endAddress: 0x210, calls: [] },
        { key: "b", address: 0x200, endAddress: 0x220, calls: [] },
      ]),
    ).toThrow(/Duplicate call graph function start address/);
  });

  it("при перекрытии окон выбирает функцию с минимальным покрывающим диапазоном", () => {
    const graph = buildCallGraph([
      {
        key: "big",
        address: 0x300,
        endAddress: 0x500,
        calls: [
          { instructionAddress: 0x304, targetAddress: 0x420, mnemonic: "jsr", kind: "call" },
          { instructionAddress: 0x308, targetAddress: 0x3a0, mnemonic: "jsr", kind: "call" },
        ],
      },
      { key: "small", address: 0x400, endAddress: 0x440, calls: [] },
    ]);
    expect(graph.edges.find((edge) => edge.instructionAddress === "0x000304")?.to).toBe("small");
    expect(graph.edges.find((edge) => edge.instructionAddress === "0x000308")?.to).toBe("big");
  });
});

describe("m68k converter: именованные JSR/BSR/JMP-цели", () => {
  it("добавляет комментарии // <mnemonic> -> <name> (адрес) и сохраняет семантику вызова", () => {
    const disassembly = [
      r2Line(0x200, "4eb900000400", "jsr 0x00000400.l"),
      r2Line(0x206, "4ef900000420", "jmp 0x00000420.l"),
      r2Line(0x20c, "4e75", "rts"),
    ].join("\n");
    const converted = convertM68kToTypeScript({
      disassembly,
      functionName: "mainLoop",
      callTargets: [
        { address: 0x400, name: "readJoystickInput" },
        { address: 0x420, name: "waitForVBlank" },
      ],
    });

    expect(checkTypeScript(converted.typescript)).toEqual([]);
    expect(converted.typescript).toContain("// jsr -> readJoystickInput (0x000400)");
    expect(converted.typescript).toContain("// jmp -> waitForVBlank (0x000420)");
    expect(converted.typescript).toContain("sp = (sp - 4) >>> 0;");
    expect(converted.typescript).toContain("write32(sp, 0x000206);");
    expect(converted.typescript).toContain("pc = _target;");
    expect(converted.warnings).toEqual([]);
  });

  it("не аннотирует косвенные вызовы и неизвестные цели", () => {
    const disassembly = [
      r2Line(0x200, "4eb900000400", "jsr 0x00000400.l"),
      r2Line(0x206, "4e90", "jsr (a0)"),
      r2Line(0x208, "4e75", "rts"),
    ].join("\n");
    const converted = convertM68kToTypeScript({
      disassembly,
      functionName: "dispatch",
    });

    expect(converted.typescript).not.toContain("// jsr ->");
    expect(checkTypeScript(converted.typescript)).toEqual([]);
  });
});
