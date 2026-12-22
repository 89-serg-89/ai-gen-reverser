import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { AssetExtractorTool } from "@ai-gen-reverser/extractor/tools/asset-extractor-tool.js";
import { makeTmpWorkspace, CODE_HEX, ROM_SIZE } from "./helpers/fixture-rom.js";

const tool = new AssetExtractorTool();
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

describe("AssetExtractorTool", () => {
  it("извлекает известный код по адресу 0x200", async () => {
    const res = await tool.execute({ romPath: ws.romPath, startAddress: 0x200, length: 6 });
    expect(res.success).toBe(true);
    const d = res.data as any;
    expect(d.hexPreview).toBe(CODE_HEX);
    expect(d.base64).toBe(Buffer.from(CODE_HEX, "hex").toString("base64"));
    expect(d.length).toBe(6);
    expect(d.truncated).toBe(false);
    expect(d.startAddressHex).toBe("0x200");
  });

  it("обрезает по концу ROM и помечает truncated", async () => {
    const d = (await tool.execute({ romPath: ws.romPath, startAddress: ROM_SIZE - 0x10, length: 0x100 })).data as any;
    expect(d.length).toBe(0x10);
    expect(d.truncated).toBe(true);
    expect(d.endAddress).toBe(ROM_SIZE);
  });

  it("сохраняет байты в файл внутри workspace", async () => {
    const out = path.join(ws.root, "extracted", "chunk.bin");
    const d = (await tool.execute({ romPath: ws.romPath, startAddress: 0x200, length: 6, outputPath: out }))
      .data as any;
    expect(d.savedPath).toBe(out);
    expect(fs.readFileSync(out).toString("hex")).toBe(CODE_HEX);
  });

  it.each([
    [{ romPath: "/etc/passwd", startAddress: 0, length: 16 }],
    [{ startAddress: -1, length: 16 }],
    [{ startAddress: ROM_SIZE, length: 16 }],
    [{ startAddress: 0, length: 0 }],
    [{ startAddress: 0, length: -5 }],
    [{ startAddress: 0, length: 3.5 }],
  ])("отклоняет невалидный ввод %j", async (overrides) => {
    const res = await tool.execute({ romPath: ws.romPath, ...overrides });
    expect(res.success).toBe(false);
  });

  it("запрещает запись вне workspace", async () => {
    const res = await tool.execute({
      romPath: ws.romPath,
      startAddress: 0x200,
      length: 6,
      outputPath: "/etc/evil.bin",
    });
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/workspace/);
  });

  it("запрещает перезапись roms/games-configs через outputPath", async () => {
    const res = await tool.execute({
      romPath: ws.romPath,
      startAddress: 0x200,
      length: 6,
      outputPath: path.join(ws.root, "roms", "test.gen"),
    });
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/workspace\/extracted/);
  });

  it("защищает от symlink-escape через outputPath", async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "agr-asset-outside-"));
    try {
      fs.mkdirSync(path.join(ws.root, "extracted"), { recursive: true });
      const link = path.join(ws.root, "extracted", "escape");
      fs.symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");

      const res = await tool.execute({
        romPath: ws.romPath,
        startAddress: 0x200,
        length: 6,
        outputPath: path.join(ws.root, "extracted", "escape", "evil.bin"),
      });
      expect(res.success).toBe(false);
      expect(res.error).toMatch(/symlink|extracted/i);
      expect(fs.existsSync(path.join(outside, "evil.bin"))).toBe(false);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});
