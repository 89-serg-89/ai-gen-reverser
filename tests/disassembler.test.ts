import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { DisassemblerTool } from "@ai-gen-reverser/extractor/tools/disassembler-tool.js";
import { makeTmpWorkspace, hasRadare2, DUNE_PATH, REPO_WORKSPACE, ENTRY_POINT } from "./helpers/fixture-rom.js";

const tool = new DisassemblerTool();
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

describe("DisassemblerTool: валидация (r2 не нужен)", () => {
  it.each([
    [{ romPath: "/etc/passwd", startAddress: 0x200, instructionCount: 3 }],
    [{ startAddress: -1, instructionCount: 3 }],
    [{ startAddress: 0x200, instructionCount: 0 }],
    [{ startAddress: 0x200, instructionCount: 10001 }],
    [{ startAddress: 0x20000, instructionCount: 3 }],
  ])("отклоняет %j", async (overrides) => {
    const res = await tool.execute({ romPath: ws.romPath, ...overrides });
    expect(res.success).toBe(false);
  });

  it("ошибка на несуществующем ROM внутри workspace", async () => {
    const res = await tool.execute({
      romPath: path.join(ws.root, "roms", "nope.gen"),
      startAddress: 0x200,
      instructionCount: 3,
    });
    expect(res.success).toBe(false);
  });
});

describe.skipIf(!hasRadare2())("DisassemblerTool + r2 (фикстура)", () => {
  it("дизассемблирует nop/moveq/rts по адресу 0x200", async () => {
    const res = await tool.execute({ romPath: ws.romPath, startAddress: ENTRY_POINT, instructionCount: 3 });
    expect(res.success).toBe(true);
    const asm = (res.data as any).disassembly as string;
    expect(asm).toMatch(/nop/i);
    expect(asm).toMatch(/moveq/i);
    expect(asm).toMatch(/rts/i);
  });
});

describe.skipIf(!hasRadare2() || !fs.existsSync(DUNE_PATH))("DisassemblerTool на dune.gen", () => {
  beforeEach(() => {
    process.env.WORKSPACE_PATH = REPO_WORKSPACE;
  });
  it("дизассемблирует точку входа Dune без ASCII-графики ветвей (каждая инструкция начинается с адреса)", async () => {
    const res = await tool.execute({ romPath: DUNE_PATH, startAddress: 0x200, instructionCount: 20 });
    expect(res.success).toBe(true);
    const asm = (res.data as any).disassembly as string;
    const lines = asm.split(/\r?\n/).filter((line) => line.trim().length > 0);
    const instructionLines = lines.filter((line) => line.trim().startsWith("0x"));
    expect(instructionLines).toHaveLength(20);
    for (const line of instructionLines) {
      expect(line.trim()).toMatch(/^0x[0-9a-f]+\s+[0-9a-f]+/);
    }
    expect(asm).not.toMatch(/^\s*[,|:`.=<>]/m);
  });

  it("не подменяет immediate именем секции/флага и не обрезает байты длинных инструкций", async () => {
    const res = await tool.execute({ romPath: DUNE_PATH, startAddress: 0xef8, instructionCount: 1 });
    expect(res.success).toBe(true);
    const asm = ((res.data as any).disassembly as string).trim();
    expect(asm).toMatch(/move\.w\s+0x100,\s+0xa11100\.l/i);
    expect(asm).not.toMatch(/section\.header/i);
    expect(asm).not.toMatch(/\.\./);
  });
});
