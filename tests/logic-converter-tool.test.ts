import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { LogicConverterTool, type DisassemblerLike } from "@ai-gen-reverser/extractor/tools/logic-converter-tool.js";
import { makeTmpWorkspace } from "./helpers/fixture-rom.js";

const R2_DISASSEMBLY = [
  "0x00000200      4e71          nop",
  "0x00000202      7000          moveq 0x0, d0",
  "0x00000204      4e75          rts",
].join("\n");

function fakeDisassembler(
  disassembly = R2_DISASSEMBLY,
  result: { success: boolean; error?: string } = { success: true },
): DisassemblerLike & { calls: Record<string, unknown>[] } {
  const calls: Record<string, unknown>[] = [];
  return {
    calls,
    async execute(args) {
      calls.push(args);
      if (!result.success) {
        return { toolCallId: "", success: false, error: result.error ?? "boom" };
      }
      return {
        toolCallId: "",
        success: true,
        data: { disassembly, startAddress: `0x${Number(args.startAddress).toString(16)}` },
      };
    },
  };
}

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

describe("LogicConverterTool: детерминированная конвертация (без r2)", () => {
  it("конвертирует функцию, сохраняет .ts в extracted и возвращает метаданные", async () => {
    const disassembler = fakeDisassembler();
    const tool = new LogicConverterTool(disassembler);
    expect(tool.name).toBe("translate_m68k_function");

    const result = await tool.execute({
      romPath: ws.romPath,
      address: "0x200",
      instructionCount: 3,
      outputPath: "extracted/test-game/logic/sub_0200.ts",
    });
    expect(result.success).toBe(true);
    const data = result.data as {
      savedPath: string;
      name: string;
      address: string;
      endAddress: string;
      instructionCount: number;
      typescript: string;
      warnings: string[];
    };
    expect(data.name).toBe("sub_0200");
    expect(data.address).toBe("0x000200");
    expect(data.endAddress).toBe("0x000206");
    expect(data.instructionCount).toBe(3);
    expect(data.warnings).toEqual([]);
    expect(data.typescript).toContain("export function sub_0200(memory: M68kMemory): void");
    expect(data.savedPath).toBe(path.join(ws.root, "extracted", "test-game", "logic", "sub_0200.ts"));
    expect(fs.readFileSync(data.savedPath, "utf-8")).toBe(data.typescript);

    expect(disassembler.calls).toHaveLength(1);
    expect(disassembler.calls[0]).toMatchObject({
      romPath: ws.romPath,
      startAddress: 0x200,
      instructionCount: 3,
    });
  });

  it("использует пользовательское имя и вернёт TS без сохранения, если outputPath не задан", async () => {
    const tool = new LogicConverterTool(fakeDisassembler());
    const result = await tool.execute({
      romPath: ws.romPath,
      address: 0x200,
      instructionCount: 3,
      name: "readController",
    });
    expect(result.success).toBe(true);
    const data = result.data as { savedPath: string | null; name: string; typescript: string };
    expect(data.savedPath).toBeNull();
    expect(data.name).toBe("readController");
    expect(data.typescript).toContain("export function readController(memory: M68kMemory): void");
    expect(fs.existsSync(path.join(ws.root, "extracted"))).toBe(false);
  });

  it("добавляет description и комментарии сигнатур в шапку TS и возвращает их в data", async () => {
    const disassembly = [
      "0x00000200      103900a10003  move.b 0xa10003.l, d0",
      "0x00000206      0200003f      andi.b 0x3f, d0",
      "0x0000020a      4e75          rts",
    ].join("\n");
    const tool = new LogicConverterTool(fakeDisassembler(disassembly));
    const result = await tool.execute({
      romPath: ws.romPath,
      address: 0x200,
      name: "readJoystickInput",
      description: "Читает джойстик.\nФильтрует биты кнопок.",
    });
    expect(result.success).toBe(true);
    const data = result.data as {
      typescript: string;
      signatures: string[];
      suggestedName: string | null;
    };
    expect(data.signatures).toEqual(["controller-read"]);
    expect(data.suggestedName).toBe("readJoystickInput");
    expect(data.typescript).toContain("export function readJoystickInput(memory: M68kMemory): void");
    expect(data.typescript).toContain("// Description: Читает джойстик.");
    expect(data.typescript).toContain("// Description: Фильтрует биты кнопок.");
    expect(data.typescript).toContain("// Note: Detected signature controller-read (high):");
  });

  it("ограничивает instructionCount и сообщает о неподдерживаемых инструкциях", async () => {
    const disassembly = [
      "0x00000200      4e71          nop",
      "0x00000202      ffff          invalid",
      "0x00000204      4e75          rts",
    ].join("\n");
    const tool = new LogicConverterTool(fakeDisassembler(disassembly));
    const result = await tool.execute({
      romPath: ws.romPath,
      address: "0x200",
      instructionCount: 2,
    });
    expect(result.success).toBe(true);
    const data = result.data as { instructionCount: number; warnings: string[]; typescript: string };
    expect(data.instructionCount).toBe(2);
    expect(data.warnings).toHaveLength(1);
    expect(data.typescript).toContain("// TODO(unsupported): invalid");
  });

  it("возвращает analysisWarnings и не считает TODO в description неподдерживаемой инструкцией", async () => {
    const disassembly = [
      "0x00000200      08390003000c0004  btst 0x3, 0xc00004.l",
      "0x00000206      4e75          rts",
    ].join("\n");
    const tool = new LogicConverterTool(fakeDisassembler(disassembly));
    const result = await tool.execute({
      romPath: ws.romPath,
      address: "0x200",
      description: "Текст // TODO(unsupported): не инструкция",
    });
    expect(result.success).toBe(true);
    const data = result.data as {
      warnings: string[];
      analysisWarnings: string[];
      typescript: string;
    };
    expect(data.warnings).toEqual([]);
    expect(data.analysisWarnings).toHaveLength(1);
    expect(data.analysisWarnings[0]).toMatch(/VDP status port 0xC00004 referenced without a backward branch/);
    expect(data.typescript).toContain("// Note: Analysis warning:");
  });

  it("возвращает прямые вызовы (calls) и аннотирует именованные цели из callTargets", async () => {
    const disassembly = [
      "0x00000200      4eb900000400  jsr 0x00000400.l",
      "0x00000206      4ef900000420  jmp 0x00000420.l",
      "0x0000020c      4e90          jsr (a0)",
      "0x0000020e      4e75          rts",
    ].join("\n");
    const tool = new LogicConverterTool(fakeDisassembler(disassembly));
    const result = await tool.execute({
      romPath: ws.romPath,
      address: "0x200",
      name: "mainLoop",
      callTargets: [
        { address: "0x400", name: "readJoystickInput" },
        { address: 0x420, name: "waitForVBlank" },
      ],
    });
    expect(result.success).toBe(true);
    const data = result.data as {
      typescript: string;
      calls: unknown[];
    };
    expect(data.calls).toEqual([
      { instructionAddress: 0x200, targetAddress: 0x400, mnemonic: "jsr", kind: "call" },
      { instructionAddress: 0x206, targetAddress: 0x420, mnemonic: "jmp", kind: "tail" },
    ]);
    expect(data.typescript).toContain("// jsr -> readJoystickInput (0x000400)");
    expect(data.typescript).toContain("// jmp -> waitForVBlank (0x000420)");
  });

  it("пробрасывает ошибку дизассемблера и пустой вывод", async () => {
    const failing = new LogicConverterTool(fakeDisassembler(R2_DISASSEMBLY, { success: false, error: "r2 failed" }));
    const failed = await failing.execute({ romPath: ws.romPath, address: 0x200 });
    expect(failed.success).toBe(false);
    expect(failed.error).toMatch(/r2 failed/);

    const empty = new LogicConverterTool(fakeDisassembler("   \n"));
    const emptyResult = await empty.execute({ romPath: ws.romPath, address: 0x200 });
    expect(emptyResult.success).toBe(false);
    expect(emptyResult.error).toMatch(/empty output/);

    const garbage = new LogicConverterTool(fakeDisassembler("not radare output"));
    const garbageResult = await garbage.execute({ romPath: ws.romPath, address: 0x200 });
    expect(garbageResult.success).toBe(false);
    expect(garbageResult.error).toMatch(/no M68k instructions/);
  });

  it.each([
    [{ address: "0x200", romPath: "/etc/passwd" }, /inside workspace|not found/i],
    [{ romPath: "", address: 0x200 }, /romPath is required/],
    [{ address: "zzz" }, /address/],
    [{ address: 0x200, instructionCount: 0 }, /instructionCount/],
    [{ address: 0x200, instructionCount: 1001 }, /instructionCount/],
    [{ address: 0x200, name: "class" }, /name must be a valid/],
    [{ address: 0x200, name: "1bad" }, /name must be a valid/],
    [{ address: 0x200, description: "" }, /description/],
    [{ address: 0x200, description: "x".repeat(2001) }, /description/],
    [{ address: 0x200, callTargets: "bad" }, /callTargets/],
    [{ address: 0x200, callTargets: [{ address: "zzz", name: "okName" }] }, /callTargets/],
    [{ address: 0x200, callTargets: [{ address: "0x400", name: "1bad" }] }, /callTargets/],
    [{ address: 0x200, outputPath: "roms/evil.ts" }, /extracted/],
    [{ address: 0x200, outputPath: "extracted/../roms/evil.ts" }, /extracted/],
    [{ address: 0x20000 }, /out of bounds/],
  ])("отклоняет некорректные аргументы %j", async (overrides, pattern) => {
    const disassembler = fakeDisassembler();
    const tool = new LogicConverterTool(disassembler);
    const base: Record<string, unknown> = { romPath: ws.romPath, address: 0x200 };
    const res = await tool.execute({ ...base, ...overrides });
    expect(res.success).toBe(false);
    expect(res.error).toMatch(pattern);
    expect(disassembler.calls).toHaveLength(0);
    expect(fs.existsSync(path.join(ws.root, "roms", "evil.ts"))).toBe(false);
  });

  it("отклоняет несуществующий ROM внутри workspace", async () => {
    const tool = new LogicConverterTool(fakeDisassembler());
    const res = await tool.execute({
      romPath: path.join(ws.root, "roms", "missing.gen"),
      address: 0x200,
    });
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/not found/);
  });
});
