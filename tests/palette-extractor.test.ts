import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { PaletteExtractorTool } from "../src/tools/palette-extractor-tool.js";
import { makeTmpWorkspace, ROM_SIZE } from "./helpers/fixture-rom.js";

const tool = new PaletteExtractorTool();
let ws: ReturnType<typeof makeTmpWorkspace>;
let prev: string | undefined;

function writePalette(offset: number, words: number[]): void {
  const rom = fs.readFileSync(ws.romPath);
  for (let i = 0; i < words.length; i++) rom.writeUInt16BE(words[i], offset + i * 2);
  fs.writeFileSync(ws.romPath, rom);
}

beforeEach(() => {
  ws = makeTmpWorkspace();
  prev = process.env.WORKSPACE_PATH;
  process.env.WORKSPACE_PATH = ws.root;
});

afterEach(() => {
  ws.cleanup();
  prev === undefined ? delete process.env.WORKSPACE_PATH : (process.env.WORKSPACE_PATH = prev);
});

describe("PaletteExtractorTool", () => {
  it("извлекает палитру, пишет JSON в extracted и возвращает цвета", async () => {
    const words = Array(16).fill(0x0000);
    words[0] = 0x0000;
    words[1] = 0x0eee; // white
    words[2] = 0x000e; // red
    words[8] = 0x0e00; // blue
    writePalette(0x400, words);

    const res = await tool.execute({
      romPath: ws.romPath,
      address: "0x400",
      colorCount: 16,
      outputPath: "extracted/test/graphics/palette.json",
    });
    expect(res.success).toBe(true);
    const data = res.data as any;
    expect(data.colorCount).toBe(16);
    expect(data.palettes).toHaveLength(1);
    expect(data.palettes[0].colors[1]).toMatchObject({ hex: "#FFFFFF", cram: "0x0EEE" });
    expect(data.palettes[0].colors[2]).toMatchObject({ hex: "#FF0000" });

    const saved = path.join(ws.root, "extracted", "test", "graphics", "palette.json");
    expect(fs.existsSync(saved)).toBe(true);
    const json = JSON.parse(fs.readFileSync(saved, "utf-8"));
    expect(json.colorCount).toBe(16);
    expect(json.source.segments[0]).toEqual({ address: "0x000400", colorCount: 16 });
    expect(json.palettes[0].colors[1].rgb).toEqual([255, 255, 255]);
  });

  it("склеивает несколько сегментов (segments) в 4 линии", async () => {
    writePalette(0x400, [0x0000, 0x000e]); // 2 цвета
    writePalette(0x500, [0x00e0, 0x0e00]); // 2 цвета
    const res = await tool.execute({
      romPath: ws.romPath,
      segments: [
        { address: 0x400, colorCount: 2 },
        { address: 0x500, colorCount: 2 },
      ],
    });
    expect(res.success).toBe(true);
    const data = res.data as any;
    expect(data.colorCount).toBe(4);
    expect(data.palettes[0].colors.map((c: any) => c.hex)).toEqual(["#000000", "#FF0000", "#00FF00", "#0000FF"]);
  });

  it("валидирует аргументы и границы ROM", async () => {
    expect((await tool.execute({ romPath: "/etc/passwd", address: 0 })).success).toBe(false);
    expect((await tool.execute({ romPath: ws.romPath })).success).toBe(false);
    expect((await tool.execute({ romPath: ws.romPath, address: "nope" })).success).toBe(false);
    expect((await tool.execute({ romPath: ws.romPath, address: ROM_SIZE - 4, colorCount: 16 })).success).toBe(false);
    expect((await tool.execute({ romPath: ws.romPath, address: 0x400, colorCount: 0 })).success).toBe(false);
  });

  it("не даёт записать извлечённую палитру вне workspace/extracted", async () => {
    const res = await tool.execute({
      romPath: ws.romPath,
      address: 0x400,
      outputPath: "../evil.json",
    });
    expect(res.success).toBe(false);
    expect(fs.existsSync(path.join(ws.root, "..", "evil.json"))).toBe(false);

    const res2 = await tool.execute({
      romPath: ws.romPath,
      address: 0x400,
      outputPath: "roms/palette.json",
    });
    expect(res2.success).toBe(false);
    expect(fs.existsSync(path.join(ws.root, "roms", "palette.json"))).toBe(false);
  });
});
