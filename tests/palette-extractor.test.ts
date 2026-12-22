import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { PaletteExtractorTool } from "@ai-gen-reverser/extractor/tools/palette-extractor-tool.js";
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
    expect(data.savedPath).toBe(saved);
  });

  it("поддерживает paletteCount и colorCount не кратный 16", async () => {
    const words = Array(48).fill(0x0000);
    words[16] = 0x0eee;
    words[17] = 0x000e;
    words.forEach((w, i) => {
      const rom = fs.readFileSync(ws.romPath);
      rom.writeUInt16BE(w, 0x400 + i * 2);
      fs.writeFileSync(ws.romPath, rom);
    });

    const byPaletteCount = await tool.execute({ romPath: ws.romPath, address: "0x400", paletteCount: 2 });
    expect(byPaletteCount.success).toBe(true);
    expect((byPaletteCount.data as any).colorCount).toBe(32);
    expect((byPaletteCount.data as any).palettes).toHaveLength(2);
    expect((byPaletteCount.data as any).palettes[1].colors[0].hex).toBe("#FFFFFF");
    expect((byPaletteCount.data as any).savedPath).toBeNull();

    const fromSegments = await tool.execute({
      romPath: ws.romPath,
      segments: [{ address: "0x400", paletteCount: 3 }],
    });
    expect(fromSegments.success).toBe(true);
    expect((fromSegments.data as any).palettes).toHaveLength(3);

    const partial = await tool.execute({ romPath: ws.romPath, address: "0x400", colorCount: 20 });
    expect(partial.success).toBe(true);
    expect((partial.data as any).colorCount).toBe(20);
    expect((partial.data as any).palettes).toHaveLength(2);
    expect((partial.data as any).palettes[1].colors).toHaveLength(4);
  });

  it("отклоняет конфликт paletteCount/colorCount и невалидные segments", async () => {
    const topConflict = await tool.execute({
      romPath: ws.romPath,
      address: 0x400,
      paletteCount: 1,
      colorCount: 16,
    });
    expect(topConflict.success).toBe(false);
    expect(topConflict.error).toMatch(/both/i);

    const segmentConflict = await tool.execute({
      romPath: ws.romPath,
      segments: [{ address: 0x400, paletteCount: 1, colorCount: 16 }],
    });
    expect(segmentConflict.success).toBe(false);
    expect(segmentConflict.error).toMatch(/both/i);

    expect((await tool.execute({ romPath: ws.romPath, segments: [] })).success).toBe(false);
    expect((await tool.execute({ romPath: ws.romPath, segments: [null] })).success).toBe(false);
    expect(
      (await tool.execute({ romPath: ws.romPath, address: "abc", colorCount: "not-a-number" })).success,
    ).toBe(false);
    const outOfBounds = await tool.execute({
      romPath: ws.romPath,
      segments: [
        { address: 0x400, colorCount: 16 },
        { address: ROM_SIZE - 4, colorCount: 16 },
      ],
    });
    expect(outOfBounds.success).toBe(false);
    expect(outOfBounds.error).toMatch(/out of bounds/i);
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

  it("принимает абсолютный outputPath внутри extracted и защищает от symlink-escape", async () => {
    const inside = path.join(ws.root, "extracted", "abs", "palette.json");
    const ok = await tool.execute({ romPath: ws.romPath, address: 0x400, outputPath: inside });
    expect(ok.success).toBe(true);
    expect(fs.existsSync(inside)).toBe(true);

    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "agr-pal-outside-"));
    try {
      const outsideFile = path.join(outside, "palette.json");
      const res = await tool.execute({ romPath: ws.romPath, address: 0x400, outputPath: outsideFile });
      expect(res.success).toBe(false);
      expect(fs.existsSync(outsideFile)).toBe(false);

      fs.mkdirSync(path.join(ws.root, "extracted"), { recursive: true });
      const link = path.join(ws.root, "extracted", "escape");
      fs.symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
      const symlinkRes = await tool.execute({
        romPath: ws.romPath,
        address: 0x400,
        outputPath: "extracted/escape/evil.json",
      });
      expect(symlinkRes.success).toBe(false);
      expect(fs.existsSync(path.join(outside, "evil.json"))).toBe(false);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("отклоняет ROM, который через symlink/junction указывает вне workspace", async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "agr-pal-rom-outside-"));
    try {
      fs.writeFileSync(path.join(outside, "test.gen"), fs.readFileSync(ws.romPath));
      const link = path.join(ws.root, "roms", "escape");
      fs.symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
      const res = await tool.execute({ romPath: path.join(link, "test.gen"), address: 0x400 });
      expect(res.success).toBe(false);
      expect(res.error).toMatch(/escapes workspace/i);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});
