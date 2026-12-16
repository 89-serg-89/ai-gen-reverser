import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { PNG } from "pngjs";
import { TileDecoderTool } from "../src/tools/tile-decoder-tool.js";
import { makeTmpWorkspace, ROM_SIZE } from "./helpers/fixture-rom.js";

const tool = new TileDecoderTool();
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

function writeSyntheticGraphics(): void {
  const rom = fs.readFileSync(ws.romPath);
  // 2 тайла: tile0 слева цвет 1, справа 0; tile1 сплошной цвет 2
  const tiles = Buffer.alloc(64);
  for (let y = 0; y < 8; y++) {
    tiles[y * 4] = 0x11;
    tiles[y * 4 + 1] = 0x11;
  }
  tiles.fill(0x22, 32, 64);
  tiles.copy(rom, 0x1000);

  // plane 2x2: [tile0, tile1, tile0(hflip), tile0(palette line 1)]
  const words = [0x0000, 0x0001, 0x0800, 0x2000];
  words.forEach((w, i) => rom.writeUInt16BE(w, 0x2000 + i * 2));

  // palette: 16 цветов (line0: black/red/green; line1: black/blue)
  const pal = [0x0000, 0x000e, 0x00e0];
  pal.forEach((w, i) => rom.writeUInt16BE(w, 0x3000 + i * 2));
  const pal2 = [0x0000, 0x0e00];
  pal2.forEach((w, i) => rom.writeUInt16BE(w, 0x3020 + i * 2));
  fs.writeFileSync(ws.romPath, rom);
}

describe("TileDecoderTool", () => {
  it("декодирует raw тайлы и tilemap, рендерит PNG с палитрой из JSON", async () => {
    writeSyntheticGraphics();

    // Сначала сохраним палитру через JSON-файл (как это делает pipeline).
    const palettePath = "extracted/test/graphics/palette.json";
    const absolutePalette = path.join(ws.root, palettePath);
    fs.mkdirSync(path.dirname(absolutePalette), { recursive: true });
    fs.writeFileSync(
      absolutePalette,
      JSON.stringify({
        colorCount: 64,
        palettes: [
          {
            index: 0,
            colors: [
              { rgb: [0, 0, 0] },
              { rgb: [255, 0, 0] },
              { rgb: [0, 255, 0] },
            ],
          },
          {
            index: 1,
            colors: [
              { rgb: [0, 0, 0] },
              { rgb: [0, 0, 255] },
            ],
          },
        ],
      }),
    );

    const res = await tool.execute({
      romPath: ws.romPath,
      outputPath: "extracted/test/graphics/title_screen.png",
      palettePath,
      viewport: { widthTiles: 2, heightTiles: 2 },
      tiles: { address: "0x1000", format: "none", count: 2 },
      planes: [{ address: "0x2000", format: "none", width: 2, height: 2 }],
    });
    expect(res.success).toBe(true);
    const data = res.data as any;
    expect(data.width).toBe(16);
    expect(data.height).toBe(16);
    expect(data.tileCount).toBe(2);

    const outPath = path.join(ws.root, "extracted", "test", "graphics", "title_screen.png");
    expect(fs.existsSync(outPath)).toBe(true);
    const png = PNG.sync.read(fs.readFileSync(outPath));
    expect(png.width).toBe(16);
    expect(png.height).toBe(16);
    const px = (x: number, y: number) => {
      const o = (y * png.width + x) * 4;
      return [png.data[o], png.data[o + 1], png.data[o + 2]];
    };
    expect(px(0, 0)).toEqual([255, 0, 0]); // tile0 слева цвет 1
    expect(px(4, 0)).toEqual([0, 0, 0]); // tile0 справа цвет 0
    expect(px(8, 0)).toEqual([0, 255, 0]); // tile1 цвет 2
    expect(px(0, 8)).toEqual([0, 0, 0]); // hflip tile0: слева оказывается исходная правая половина (цвет 0)
  });

  it("поддерживает inline-палитры и прозрачный цвет 0 переднего плана", async () => {
    const rom = fs.readFileSync(ws.romPath);
    const tiles = Buffer.alloc(96);
    tiles.fill(0x00, 0, 32); // tile0: прозрачный/чёрный
    tiles.fill(0x11, 32, 64); // tile1: красный
    tiles.fill(0x22, 64, 96); // tile2: зелёный
    tiles.copy(rom, 0x1000);
    // фон: два тайла tile2 (зелёный)
    rom.writeUInt16BE(0x0002, 0x2000);
    rom.writeUInt16BE(0x0002, 0x2002);
    // передний план: tile0 (прозрачный), tile1 (красный)
    rom.writeUInt16BE(0x0000, 0x2020);
    rom.writeUInt16BE(0x0001, 0x2022);
    fs.writeFileSync(ws.romPath, rom);

    const res = await tool.execute({
      romPath: ws.romPath,
      outputPath: "extracted/test/overlay.png",
      palettes: [["#000000", "#FF0000", "#00FF00"]],
      viewport: { widthTiles: 2, heightTiles: 1 },
      tiles: { address: 0x1000, format: "none", count: 3 },
      planes: [
        { address: 0x2000, format: "none", width: 2, height: 1 },
        { address: 0x2020, format: "none", width: 2, height: 1, transparentColor0: true },
      ],
    });
    expect(res.success).toBe(true);
    const png = PNG.sync.read(fs.readFileSync(path.join(ws.root, "extracted", "test", "overlay.png")));
    const px = (x: number, y: number) => {
      const o = (y * png.width + x) * 4;
      return [png.data[o], png.data[o + 1], png.data[o + 2]];
    };
    expect(px(0, 0)).toEqual([0, 255, 0]); // прозрачный передний план -> зелёный фон
    expect(px(8, 0)).toEqual([255, 0, 0]); // красный tile1 поверх фона
  });

  it("валидирует аргументы и путь вывода", async () => {
    expect((await tool.execute({ romPath: ws.romPath, outputPath: "../x.png", tiles: {}, planes: [] })).success).toBe(
      false,
    );
    expect(
      (
        await tool.execute({
          romPath: ws.romPath,
          outputPath: "extracted/x.png",
          palettePath: "roms/test.gen",
          tiles: { address: 0x1000, format: "none", count: 1 },
          planes: [{ address: 0x2000, format: "none", width: 1, height: 1 }],
        })
      ).success,
    ).toBe(false);
    expect(
      (
        await tool.execute({
          romPath: ws.romPath,
          outputPath: "extracted/x.png",
          palettes: [["#000000"]],
          tiles: { address: ROM_SIZE - 4, format: "none", count: 2 },
          planes: [{ address: 0x2000, format: "none", width: 1, height: 1 }],
        })
      ).success,
    ).toBe(false);
  });
});
