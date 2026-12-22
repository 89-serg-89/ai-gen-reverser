import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { PNG } from "pngjs";
import { TileDecoderTool } from "@ai-gen-reverser/extractor/tools/tile-decoder-tool.js";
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

  it("валидирует tileBase и применяет его при рендере", async () => {
    writeSyntheticGraphics();
    const badBases = [-1, 2048, 1.5];
    for (const tileBase of badBases) {
      const res = await tool.execute({
        romPath: ws.romPath,
        outputPath: "extracted/test/graphics/bad.png",
        palettes: [[[0, 0, 0], [255, 0, 0], [0, 255, 0]]],
        viewport: { widthTiles: 2, heightTiles: 1 },
        tiles: { address: "0x1000", format: "none", count: 2 },
        planes: [{ address: "0x2000", format: "none", width: 2, height: 2, tileBase }],
      });
      expect(res.success).toBe(false);
      expect(res.error).toMatch(/tileBase/);
    }

    // index 1 ниже tileBase 2 — понятная ошибка конфига.
    const rom = fs.readFileSync(ws.romPath);
    rom.writeUInt16BE(0x0001, 0x2000);
    rom.writeUInt16BE(0x0002, 0x2002);
    fs.writeFileSync(ws.romPath, rom);
    const belowBase = await tool.execute({
      romPath: ws.romPath,
      outputPath: "extracted/test/graphics/below.png",
      palettes: [[[0, 0, 0], [255, 0, 0], [0, 255, 0]]],
      viewport: { widthTiles: 1, heightTiles: 1 },
      tiles: { address: "0x1000", format: "none", count: 2 },
      planes: [{ address: "0x2000", format: "none", width: 1, height: 1, tileBase: 2 }],
    });
    expect(belowBase.success).toBe(false);
    expect(belowBase.error).toMatch(/below tileBase 2/i);

    // index 2 при tileBase 2 -> tile0 (красный), word 0 -> прозрачный.
    rom.writeUInt16BE(0x0002, 0x2000);
    rom.writeUInt16BE(0x0000, 0x2002);
    fs.writeFileSync(ws.romPath, rom);
    const ok = await tool.execute({
      romPath: ws.romPath,
      outputPath: "extracted/test/graphics/tilebase.png",
      palettes: [[[0, 0, 0], [255, 0, 0], [0, 255, 0]]],
      viewport: { widthTiles: 2, heightTiles: 1 },
      tiles: { address: "0x1000", format: "none", count: 2 },
      planes: [{ address: "0x2000", format: "none", width: 2, height: 1, tileBase: 2 }],
    });
    expect(ok.success).toBe(true);
    const png = PNG.sync.read(fs.readFileSync(path.join(ws.root, "extracted/test/graphics/tilebase.png")));
    expect(Array.from(png.data.subarray(0, 4))).toEqual([255, 0, 0, 255]);
    expect(Array.from(png.data.subarray(8 * 4, 8 * 4 + 4))).toEqual([0, 0, 0, 0]);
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

  it("поддерживает formats dune-lzss (tiles) и dune-lzss-list (plane), авто-высоту", async () => {
    const rom = fs.readFileSync(ws.romPath);
    // tiles stream: 32 x 0x11 + 32 x 0x22 + terminator
    Buffer.from([0xfe, 0x20, 0x00, 0x11, 0xfe, 0x20, 0x00, 0x22, 0x80]).copy(rom, 0x1000);
    // plane chunk list at 0x1080: compressed len=4 -> pointer 0x1100 (words [tile0, tile1])
    rom.writeUInt16BE(0x8004, 0x1080);
    rom.writeUInt32BE(0x1100, 0x1082);
    rom.writeUInt16BE(0x0000, 0x1086);
    Buffer.from([0x84, 0x00, 0x00, 0x00, 0x01, 0x80]).copy(rom, 0x1100);
    fs.writeFileSync(ws.romPath, rom);

    const res = await tool.execute({
      romPath: ws.romPath,
      outputPath: "extracted/test/dune.png",
      palettes: [["#000000", "#FF0000", "#00FF00"]],
      viewport: { widthTiles: 2, heightTiles: 1 },
      tiles: { address: "0x1000", format: "dune-lzss" },
      planes: [{ address: "0x1080", format: "dune-lzss-list", width: 2 }], // height auto = 1
    });
    expect(res.success).toBe(true);
    expect((res.data as any).tileCount).toBe(2);
    const png = PNG.sync.read(fs.readFileSync(path.join(ws.root, "extracted", "test", "dune.png")));
    expect(png.width).toBe(16);
    expect(png.height).toBe(8);
    const px = (x: number, y: number) => {
      const o = (y * png.width + x) * 4;
      return [png.data[o], png.data[o + 1], png.data[o + 2]];
    };
    expect(px(0, 0)).toEqual([255, 0, 0]);
    expect(px(8, 0)).toEqual([0, 255, 0]);
  });

  it("поддерживает formats kosinski, nemesis и enigma для тайлов и plane-слоёв", async () => {
    const rom = fs.readFileSync(ws.romPath);
    // Nemesis: 1 тайл, серия 8 нибблов 1 (8 раз) -> 32 байта 0x11 (цвет 1).
    Buffer.from([0x00, 0x01, 0x81, 0x71, 0x00, 0xff, 0x00]).copy(rom, 0x1000);
    // Enigma (tiles): packetLength=11, mask=0, common=0x2222; common count=15 -> 16 слов -> 32 байта 0x22.
    Buffer.from([0x0b, 0x00, 0x00, 0x00, 0x22, 0x22, 0x7f, 0xf8]).copy(rom, 0x1100);
    // Kosinski (plane): literal 0 + inline copy dist=1 len=3 -> 4 нулевых байта (2 слова tile 0).
    Buffer.from([0x51, 0x00, 0x00, 0xff, 0x00, 0xf0, 0x00]).copy(rom, 0x1200);
    // Enigma (plane): один common-слово 0x0000 + терминaтор.
    Buffer.from([0x0b, 0x00, 0x00, 0x00, 0x00, 0x00, 0x43, 0xf8]).copy(rom, 0x1300);
    fs.writeFileSync(ws.romPath, rom);

    const palette = [["#000000", "#FF0000", "#00FF00"]];
    const nemesisKosinski = await tool.execute({
      romPath: ws.romPath,
      outputPath: "extracted/test/nemesis_kosinski.png",
      palettes: palette,
      viewport: { widthTiles: 1, heightTiles: 1 },
      tiles: { address: "0x1000", format: "nemesis" },
      planes: [{ address: "0x1200", format: "kosinski", width: 2, height: 1 }],
    });
    expect(nemesisKosinski.success).toBe(true);
    expect((nemesisKosinski.data as any).tileCount).toBe(1);
    let png = PNG.sync.read(fs.readFileSync(path.join(ws.root, "extracted", "test", "nemesis_kosinski.png")));
    expect([png.data[0], png.data[1], png.data[2]]).toEqual([255, 0, 0]);

    const enigma = await tool.execute({
      romPath: ws.romPath,
      outputPath: "extracted/test/enigma.png",
      palettes: palette,
      viewport: { widthTiles: 1, heightTiles: 1 },
      tiles: { address: "0x1100", format: "enigma" },
      planes: [{ address: "0x1300", format: "enigma", width: 1, height: 1 }],
    });
    expect(enigma.success).toBe(true);
    expect((enigma.data as any).tileCount).toBe(1);
    png = PNG.sync.read(fs.readFileSync(path.join(ws.root, "extracted", "test", "enigma.png")));
    expect([png.data[0], png.data[1], png.data[2]]).toEqual([0, 255, 0]);

    const unknownFormat = await tool.execute({
      romPath: ws.romPath,
      outputPath: "extracted/test/unknown.png",
      palettes: palette,
      viewport: { widthTiles: 1, heightTiles: 1 },
      tiles: { address: "0x1000", format: "lz4" },
      planes: [{ address: "0x1300", format: "enigma", width: 1, height: 1 }],
    });
    expect(unknownFormat.success).toBe(false);
    expect(unknownFormat.error).toMatch(/Unknown data format.*kosinski.*nemesis.*enigma/i);
  });

  it("валидирует аргументы, пути, палитры и неполные данные", async () => {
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

    const base = {
      romPath: ws.romPath,
      outputPath: "extracted/test/err.png",
      palettes: [["#000000", "#FF0000"]],
    };
    // tiles.count invalid
    expect(
      (
        await tool.execute({
          ...base,
          tiles: { address: 0x1000, format: "none", count: 0 },
          planes: [{ address: 0x2000, format: "none", width: 1, height: 1 }],
        })
      ).success,
    ).toBe(false);
    // raw plane without height
    expect(
      (
        await tool.execute({
          ...base,
          tiles: { address: 0x1000, format: "none", count: 1 },
          planes: [{ address: 0x2000, format: "none", width: 1 }],
        })
      ).success,
    ).toBe(false);
    // invalid inline palette hex / channel / too many colors
    for (const palettes of [[["#zzzzzz"]], [[[300, 0, 0]]], [Array(17).fill("#000000")]]) {
      expect(
        (
          await tool.execute({
            ...base,
            palettes,
            tiles: { address: 0x1000, format: "none", count: 1 },
            planes: [{ address: 0x2000, format: "none", width: 1, height: 1 }],
          })
        ).success,
      ).toBe(false);
    }
    // missing palettePath
    expect(
      (
        await tool.execute({
          romPath: ws.romPath,
          outputPath: "extracted/test/err.png",
          palettePath: "extracted/test/missing.json",
          tiles: { address: 0x1000, format: "none", count: 1 },
          planes: [{ address: 0x2000, format: "none", width: 1, height: 1 }],
        })
      ).success,
    ).toBe(false);
    // broken palette JSON
    const brokenPalette = path.join(ws.root, "extracted", "test", "broken.json");
    fs.mkdirSync(path.dirname(brokenPalette), { recursive: true });
    fs.writeFileSync(brokenPalette, "{not json");
    expect(
      (
        await tool.execute({
          romPath: ws.romPath,
          outputPath: "extracted/test/err.png",
          palettePath: "extracted/test/broken.json",
          tiles: { address: 0x1000, format: "none", count: 1 },
          planes: [{ address: 0x2000, format: "none", width: 1, height: 1 }],
        })
      ).success,
    ).toBe(false);

    // odd LZSS plane stream -> bytesToWords error
    const rom = fs.readFileSync(ws.romPath);
    Buffer.from([0xfe, 0x03, 0x00, 0x00, 0x80]).copy(rom, 0x1200); // 3 bytes
    Buffer.from([0xfe, 0x06, 0x00, 0x00, 0x80]).copy(rom, 0x1210); // 6 bytes = 3 words
    fs.writeFileSync(ws.romPath, rom);
    expect(
      (
        await tool.execute({
          ...base,
          tiles: { address: 0x1000, format: "none", count: 1 },
          planes: [{ address: "0x1200", format: "dune-lzss", width: 2 }],
        })
      ).success,
    ).toBe(false);
    // auto-height remainder (3 words, width 2)
    const remainder = await tool.execute({
      ...base,
      tiles: { address: 0x1000, format: "none", count: 1 },
      planes: [{ address: "0x1210", format: "dune-lzss", width: 2 }],
    });
    expect(remainder.success).toBe(false);
    expect(remainder.error).toMatch(/auto-height/i);
    // explicit height expects more words than stream provides
    const short = await tool.execute({
      ...base,
      tiles: { address: 0x1000, format: "none", count: 1 },
      planes: [{ address: "0x1210", format: "dune-lzss", width: 2, height: 2 }],
    });
    expect(short.success).toBe(false);
    expect(short.error).toMatch(/shorter than width\*height/i);
  });

  it("принимает абсолютный outputPath внутри extracted и отклоняет вне/symlink-escape", async () => {
    writeSyntheticGraphics();
    const inside = path.join(ws.root, "extracted", "test", "abs.png");
    const ok = await tool.execute({
      romPath: ws.romPath,
      outputPath: inside,
      palettes: [["#000000", "#FF0000", "#00FF00"]],
      viewport: { widthTiles: 1, heightTiles: 1 },
      tiles: { address: 0x1000, format: "none", count: 1 },
      planes: [{ address: 0x2000, format: "none", width: 1, height: 1 }],
    });
    expect(ok.success).toBe(true);
    expect(fs.existsSync(inside)).toBe(true);

    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "agr-tile-outside-"));
    try {
      const outsideFile = path.join(outside, "outside.png");
      const res = await tool.execute({
        romPath: ws.romPath,
        outputPath: outsideFile,
        palettes: [["#000000", "#FF0000"]],
        viewport: { widthTiles: 1, heightTiles: 1 },
        tiles: { address: 0x1000, format: "none", count: 1 },
        planes: [{ address: 0x2000, format: "none", width: 1, height: 1 }],
      });
      expect(res.success).toBe(false);
      expect(fs.existsSync(outsideFile)).toBe(false);

      const link = path.join(ws.root, "extracted", "escape");
      fs.mkdirSync(path.join(ws.root, "extracted"), { recursive: true });
      fs.symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
      const symlinkOut = await tool.execute({
        romPath: ws.romPath,
        outputPath: "extracted/escape/evil.png",
        palettes: [["#000000", "#FF0000"]],
        viewport: { widthTiles: 1, heightTiles: 1 },
        tiles: { address: 0x1000, format: "none", count: 1 },
        planes: [{ address: 0x2000, format: "none", width: 1, height: 1 }],
      });
      expect(symlinkOut.success).toBe(false);
      expect(fs.existsSync(path.join(outside, "evil.png"))).toBe(false);

      // palettePath symlink escape
      fs.writeFileSync(path.join(outside, "palette.json"), JSON.stringify({ palettes: [{ colors: [{ rgb: [0, 0, 0] }] }] }));
      const symlinkPalette = await tool.execute({
        romPath: ws.romPath,
        outputPath: "extracted/test/safe.png",
        palettePath: "extracted/escape/palette.json",
        viewport: { widthTiles: 1, heightTiles: 1 },
        tiles: { address: 0x1000, format: "none", count: 1 },
        planes: [{ address: 0x2000, format: "none", width: 1, height: 1 }],
      });
      expect(symlinkPalette.success).toBe(false);
      expect(fs.existsSync(path.join(ws.root, "extracted", "test", "safe.png"))).toBe(false);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("отклоняет ROM, который через symlink/junction указывает вне workspace", async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "agr-rom-outside-"));
    try {
      fs.writeFileSync(path.join(outside, "test.gen"), fs.readFileSync(ws.romPath));
      const link = path.join(ws.root, "roms", "escape");
      fs.symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
      const res = await tool.execute({
        romPath: path.join(link, "test.gen"),
        outputPath: "extracted/x.png",
        palettes: [["#000000"]],
        tiles: { address: 0x1000, format: "none", count: 1 },
        planes: [{ address: 0x2000, format: "none", width: 1, height: 1 }],
      });
      expect(res.success).toBe(false);
      expect(res.error).toMatch(/escapes workspace/i);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});
