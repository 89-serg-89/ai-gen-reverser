import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { DisassemblerTool } from "../src/tools/disassembler-tool.js";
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
  it("дизассемблирует точку входа Dune", async () => {
    const res = await tool.execute({ romPath: DUNE_PATH, startAddress: 0x200, instructionCount: 20 });
    expect(res.success).toBe(true);
    expect(((res.data as any).disassembly as string).length).toBeGreaterThan(0);
  });
});
