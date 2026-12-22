import { describe, it, expect } from "vitest";
import {
  bytesToWords,
  cramWordToRgb,
  decodeDuneLzss,
  decodeDunePlaneStream,
  decodeDuneTileList,
  decodeTileIndices,
  palettesFromJson,
  parseAddress,
  parseCramBuffer,
  renderViewport,
  RGB,
} from "@ai-gen-reverser/extractor/core/gfx.js";
import { PNG } from "pngjs";

function pngPixels(pngBytes: Buffer) {
  const png = PNG.sync.read(pngBytes);
  return (x: number, y: number): [number, number, number, number] => {
    const o = (y * png.width + x) * 4;
    return [png.data[o], png.data[o + 1], png.data[o + 2], png.data[o + 3]];
  };
}

describe("gfx: CRAM палитра", () => {
  it("конвертирует BGR 3-bit в RGB 8-bit", () => {
    expect(cramWordToRgb(0x0000)).toEqual([0, 0, 0]);
    expect(cramWordToRgb(0x0eee)).toEqual([255, 255, 255]);
    expect(cramWordToRgb(0x000e)).toEqual([255, 0, 0]);
    expect(cramWordToRgb(0x00e0)).toEqual([0, 255, 0]);
    expect(cramWordToRgb(0x0e00)).toEqual([0, 0, 255]);
  });

  it("раскладывает цвета по линиям по 16", () => {
    const bytes = Buffer.alloc(32 * 2);
    for (let i = 0; i < 32; i++) bytes.writeUInt16BE(i === 0 ? 0x0000 : 0x0eee, i * 2);
    const parsed = parseCramBuffer(bytes);
    expect(parsed.colorCount).toBe(32);
    expect(parsed.palettes).toHaveLength(2);
    expect(parsed.palettes[0].colors[1]).toMatchObject({ index: 1, hex: "#FFFFFF", cram: "0x0EEE" });
    expect(parsed.palettes[1].colors[0].index).toBe(0);
  });
});

describe("gfx: Dune LZSS", () => {
  it("декодирует литералы, относительные (с перекрытием), RLE и абсолютные ссылки", () => {
    const rom = Buffer.from([
      0x83, 0x41, 0x42, 0x43, // literal "ABC"
      0x00, 0x03, // relative len=3 offset=3 -> "ABC"
      0xfe, 0x03, 0x00, 0x21, // RLE 3 x '!'
      0xff, 0x03, 0x00, 0x00, 0x00, // absolute len=3 offset=0 -> "ABC"
      0x80,
    ]);
    expect(decodeDuneLzss(rom, 0).toString("ascii")).toBe("ABCABC!!!ABC");
  });

  it("поддерживает перекрывающуюся относительную копию", () => {
    const rom = Buffer.from([0x81, 0x41, 0x00, 0x01, 0x80]);
    expect(decodeDuneLzss(rom, 0).toString("ascii")).toBe("AAAA");
  });

  it("читает незаписанные байты абсолютного буфера как нули и ловит битый поток", () => {
    const rom = Buffer.from([0xff, 0x02, 0x00, 0x05, 0x00, 0x80]);
    expect(decodeDuneLzss(rom, 0)).toEqual(Buffer.from([0, 0]));
    expect(() => decodeDuneLzss(Buffer.from([0x00, 0x05, 0x80]), 0)).toThrow(/relative back-reference/i);
    expect(() => decodeDuneLzss(Buffer.from([0x83, 0x41]), 0)).toThrow(/Unexpected end/i);
  });

  it("отклоняет относительную ссылку offset === 0 и обрыв токена 0xFF", () => {
    expect(() => decodeDuneLzss(Buffer.from([0x00, 0x00, 0x80]), 0)).toThrow(/back-reference offset/i);
    expect(() => decodeDuneLzss(Buffer.from([0xff, 0x02, 0x00]), 0)).toThrow(/Unexpected end/i);
    expect(() => decodeDuneLzss(Buffer.from([0x81, 0x41, 0xff, 0x01, 0x00, 0x00]), 0)).toThrow(/Unexpected end/i);
  });

  it("ограничивает размер вывода и игнорирует данные после 0x80", () => {
    expect(() =>
      decodeDuneLzss(Buffer.from([0xfe, 0x03, 0x00, 0x21, 0x80]), 0, { maxOutputBytes: 2 }),
    ).toThrow(/exceeds limit/i);
    const rom = Buffer.from([0x81, 0x41, 0x80, 0xfe, 0x03, 0x00, 0x21]);
    expect(decodeDuneLzss(rom, 0).toString("ascii")).toBe("A");
  });

  it("декодирует абсолютную ссылку за пределами 64K-буфера как нули", () => {
    const rom = Buffer.from([0xff, 0x03, 0x00, 0xfe, 0xff, 0x80]);
    expect(decodeDuneLzss(rom, 0)).toEqual(Buffer.from([0, 0, 0]));
  });
});

describe("gfx: Dune tile list и plane stream", () => {
  it("декодирует список тайлов (compressed/raw, несколько чанков, declaredTileCount)", () => {
    const rom = Buffer.alloc(0x400);
    // chunk 1: compressed 1 tile (declared 1), stream RLE 32 x 0x11
    rom.writeUInt16BE(0x8001, 0x10);
    rom.writeUInt32BE(0x100, 0x12);
    // chunk 2: raw 2 tiles at 0x140 (0x22)
    rom.writeUInt16BE(0x0002, 0x16);
    rom.writeUInt32BE(0x140, 0x18);
    // terminator
    rom.writeUInt16BE(0x0000, 0x1c);
    Buffer.from([0xfe, 0x20, 0x00, 0x11, 0x80]).copy(rom, 0x100);
    rom.fill(0x22, 0x140, 0x180);

    const tiles = decodeDuneTileList(rom, 0x10);
    expect(tiles.tileCount).toBe(3);
    expect(tiles.declaredTileCount).toBe(3);
    expect(tiles.chunks).toBe(2);
    expect(tiles.data.subarray(0, 32)).toEqual(Buffer.alloc(32, 0x11));
    expect(tiles.data.subarray(32)).toEqual(Buffer.alloc(64, 0x22));
  });

  it("обрезает compressed tile payload до count * 32 и ловит выходы за границы", () => {
    const rom = Buffer.alloc(0x400);
    // declared 1 tile, but stream decodes 2 tiles (64 bytes) -> trims to 32
    rom.writeUInt16BE(0x8001, 0x10);
    rom.writeUInt32BE(0x100, 0x12);
    rom.writeUInt16BE(0x0000, 0x16);
    Buffer.from([0xfe, 0x40, 0x00, 0x33, 0x80]).copy(rom, 0x100);
    const tiles = decodeDuneTileList(rom, 0x10);
    expect(tiles.tileCount).toBe(1);
    expect(tiles.declaredTileCount).toBe(1);
    expect(tiles.data).toEqual(Buffer.alloc(32, 0x33));

    // pointer out of bounds
    rom.writeUInt16BE(0x8001, 0x20);
    rom.writeUInt32BE(0xfff, 0x22);
    rom.writeUInt16BE(0x0000, 0x26);
    expect(() => decodeDuneTileList(rom, 0x20)).toThrow(/pointer out of bounds/i);

    // raw chunk out of bounds
    rom.writeUInt16BE(0x0002, 0x30);
    rom.writeUInt32BE(0x3e0, 0x32);
    rom.writeUInt16BE(0x0000, 0x36);
    expect(() => decodeDuneTileList(rom, 0x30)).toThrow(/Raw tile chunk out of bounds/i);

    // list truncated before pointer/terminator
    expect(() => decodeDuneTileList(Buffer.from([0x00, 0x01]), 0)).toThrow(/out of bounds/i);
  });

  it("декодирует compressed plane chunk с реалистичным заголовком 0x9000 (4096 байт)", () => {
    const planeRom = Buffer.alloc(0x1100);
    planeRom.writeUInt16BE(0x9000, 0x10); // compressed, длина 4096 (0x1000 — часть длины)
    planeRom.writeUInt32BE(0x50, 0x12);
    planeRom.writeUInt16BE(0x0000, 0x16);
    // RLE 4096 байт нуля + терминатор
    Buffer.from([0xfe, 0x00, 0x10, 0x00, 0x80]).copy(planeRom, 0x50);
    const stream = decodeDunePlaneStream(planeRom, 0x10);
    expect(stream.chunks).toBe(1);
    expect(stream.data).toEqual(Buffer.alloc(4096, 0));
  });

  it("читает raw-чанк с ненулевым битом 0x1000 как длину 0x1004 и несколько чанков", () => {
    const rom = Buffer.alloc(0x2000);
    // header 0x1004 = raw, len = 0x1004 = 4100 bytes (bit 0x1000 is part of length)
    rom.writeUInt16BE(0x1004, 0);
    for (let i = 0; i < 0x1004; i++) rom[2 + i] = i & 0xff;
    const p = 2 + 0x1004;
    rom.writeUInt16BE(0x0002, p); // second raw chunk len=2
    rom[p + 2] = 0xaa;
    rom[p + 3] = 0xbb;
    rom.writeUInt16BE(0x0000, p + 4); // terminator

    const stream = decodeDunePlaneStream(rom, 0);
    expect(stream.chunks).toBe(2);
    expect(stream.data.length).toBe(0x1004 + 2);
    expect(stream.data[0]).toBe(0);
    expect(stream.data[0x1003]).toBe(0x03);
    expect(stream.data.subarray(0x1004)).toEqual(Buffer.from([0xaa, 0xbb]));
  });

  it("обрезает compressed plane payload до len и проверяет обрыв/переполнение", () => {
    const rom = Buffer.alloc(0x200);
    // compressed len=2, stream decodes 4 bytes -> trim to 2
    rom.writeUInt16BE(0x8002, 0x10);
    rom.writeUInt32BE(0x50, 0x12);
    rom.writeUInt16BE(0x0000, 0x16);
    Buffer.from([0x84, 0x01, 0x02, 0x03, 0x04, 0x80]).copy(rom, 0x50);
    expect(decodeDunePlaneStream(rom, 0x10).data).toEqual(Buffer.from([0x01, 0x02]));

    // compressed len=4, stream decodes only 2 -> error
    rom.writeUInt16BE(0x8004, 0x20);
    rom.writeUInt32BE(0x70, 0x22);
    rom.writeUInt16BE(0x0000, 0x26);
    Buffer.from([0x82, 0x01, 0x02, 0x80]).copy(rom, 0x70);
    expect(() => decodeDunePlaneStream(rom, 0x20)).toThrow(/expected at least 4/i);

    // truncated compressed header (word + only 2 bytes of pointer)
    const truncated = Buffer.alloc(4);
    truncated.writeUInt16BE(0x8001, 0);
    expect(() => decodeDunePlaneStream(truncated, 0)).toThrow(/Truncated compressed plane chunk header/i);

    // truncated raw chunk
    const raw = Buffer.from([0x00, 0x08, 0xaa, 0xbb]);
    expect(() => decodeDunePlaneStream(raw, 0)).toThrow(/Truncated raw plane chunk/i);

    // missing terminator -> out of bounds
    const noTerm = Buffer.from([0x00, 0x02, 0xaa, 0xbb]);
    expect(() => decodeDunePlaneStream(noTerm, 0)).toThrow(/out of bounds/i);
  });
});

describe("gfx: тайлы и рендер", () => {
  it("декодирует 4bpp packed тайл (старший ниббл — левый пиксель)", () => {
    const tile = Buffer.alloc(32);
    // Первая строка: пиксели 1,0,2,0,3,0,4,0
    tile[0] = 0x10;
    tile[1] = 0x20;
    tile[2] = 0x30;
    tile[3] = 0x40;
    const pixels = decodeTileIndices(tile, 0);
    expect(Array.from(pixels.subarray(0, 8))).toEqual([1, 0, 2, 0, 3, 0, 4, 0]);
  });

  it("рендерит viewport с палитрами, flip-битами и прозрачностью переднего плана", () => {
    const tiles = Buffer.alloc(32 * 3);
    // tile 0: всё цвет 1; tile 1: всё цвет 2; tile 2: всё цвет 0
    tiles.fill(0x11, 0, 32);
    tiles.fill(0x22, 32, 64);
    tiles.fill(0x00, 64, 96);
    const palettes: Array<Array<RGB>> = [
      [
        [0, 0, 0],
        [255, 0, 0],
        [0, 255, 0],
      ],
      [
        [0, 0, 0],
        [0, 0, 255],
      ],
    ];
    const words = [
      0x0000, // фон: tile0 -> красный
      0x0001, // tile1 -> зелёный
      0x0800, // tile0 hflip -> всё ещё красный
      0x2000 | 0x0000, // palette line 1, tile0 -> синий
    ];
    // передний план: в (0,0) прозрачный (tile2), в (1,0) поверх фона tile0 -> красный
    const fgWords = [0x0002, 0x0000, 0x0002, 0x0800];
    const pngBytes = renderViewport({
      widthTiles: 2,
      heightTiles: 2,
      tiles,
      palettes,
      planes: [
        { words, width: 2, height: 2 },
        { words: fgWords, width: 2, height: 2, transparentColor0: true },
      ],
    });
    const px = pngPixels(pngBytes);
    expect(px(0, 0)).toEqual([255, 0, 0, 255]); // fg прозрачный -> фон
    expect(px(8, 0)).toEqual([255, 0, 0, 255]); // fg tile0 -> красный поверх зелёного
    expect(px(0, 8)).toEqual([255, 0, 0, 255]);
    expect(px(8, 8)).toEqual([255, 0, 0, 255]); // hflip tile0 (красный)
  });

  it("поддерживает offsetX/offsetY с клиппингом к краям viewport", () => {
    const tiles = Buffer.alloc(32 * 2);
    tiles.fill(0x11, 0, 32); // tile0 красный
    tiles.fill(0x22, 32, 64); // tile1 зелёный
    const palettes: Array<Array<RGB>> = [
      [
        [0, 0, 0],
        [255, 0, 0],
        [0, 255, 0],
      ],
    ];
    // positive offsetX=1: tx0 берёт px=1 (зелёный), tx1 за границей plane -> tile0 (красный)
    const positive = renderViewport({
      widthTiles: 2,
      heightTiles: 1,
      tiles,
      palettes,
      planes: [{ words: [0x0000, 0x0001], width: 2, height: 1, offsetX: 1 }],
    });
    expect(pngPixels(positive)(0, 0)).toEqual([0, 255, 0, 255]);
    expect(pngPixels(positive)(8, 0)).toEqual([255, 0, 0, 255]);

    // negative offsetX=-1: tx0 вне plane -> tile0 (красный), tx1 -> px0 (зелёный)
    const negative = renderViewport({
      widthTiles: 2,
      heightTiles: 1,
      tiles,
      palettes,
      planes: [{ words: [0x0001, 0x0000], width: 2, height: 1, offsetX: -1 }],
    });
    expect(pngPixels(negative)(0, 0)).toEqual([255, 0, 0, 255]);
    expect(pngPixels(negative)(8, 0)).toEqual([0, 255, 0, 255]);

    // offsetY=1: row0 берёт py=1 (зелёный), row1 вне plane -> tile0 (красный)
    const vertical = renderViewport({
      widthTiles: 1,
      heightTiles: 2,
      tiles,
      palettes,
      planes: [{ words: [0x0000, 0x0001], width: 1, height: 2, offsetY: 1 }],
    });
    expect(pngPixels(vertical)(0, 0)).toEqual([0, 255, 0, 255]);
    expect(pngPixels(vertical)(0, 8)).toEqual([255, 0, 0, 255]);
  });

  it("поддерживает vflip и палитровые линии 2/3", () => {
    const tiles = Buffer.alloc(32);
    // tile0: верхняя строка (8 px) цвет 1, остальные строки цвет 2
    tiles.fill(0x22);
    tiles.fill(0x11, 0, 4);
    const palettes: Array<Array<RGB>> = [
      [
        [0, 0, 0],
        [255, 0, 0],
        [0, 0, 0],
      ],
      [
        [0, 0, 0],
        [0, 0, 0],
        [0, 0, 0],
      ],
      [
        [0, 0, 0],
        [0, 255, 0],
        [0, 0, 0],
      ],
      [
        [0, 0, 0],
        [0, 0, 255],
        [0, 0, 0],
      ],
    ];
    const pngBytes = renderViewport({
      widthTiles: 2,
      heightTiles: 1,
      tiles,
      palettes,
      planes: [
        {
          // tx0: vflip (верхняя строка станет нижней -> (0,0) цвет 2), tx1: palette line 3 (синий)
          words: [0x1000 | 0x0000, 0x6000 | 0x0000],
          width: 2,
          height: 1,
        },
      ],
    });
    const px = pngPixels(pngBytes);
    // vflip: верхний пиксель tile0 теперь нижняя строка = цвет 2 (чёрный), нижний = цвет 1 (красный)
    expect(px(0, 0)).toEqual([0, 0, 0, 255]);
    expect(px(0, 7)).toEqual([255, 0, 0, 255]);
    // palette line 3 -> top row (цвет 1) blue, bottom row (цвет 2) чёрный
    expect(px(8, 0)).toEqual([0, 0, 255, 255]);
    expect(px(8, 7)).toEqual([0, 0, 0, 255]);

    const line2 = renderViewport({
      widthTiles: 1,
      heightTiles: 1,
      tiles,
      palettes,
      planes: [{ words: [0x4000 | 0x0000], width: 1, height: 1 }],
    });
    expect(pngPixels(line2)(0, 0)).toEqual([0, 255, 0, 255]);
    expect(pngPixels(line2)(0, 7)).toEqual([0, 0, 0, 255]);
  });

  it("tileBase: вычитает базу, пропускает пустые/внеплоскостные ячейки и отклоняет индексы ниже базы", () => {
    const tiles = Buffer.alloc(32 * 3);
    tiles.fill(0x11, 0, 32); // tile0: пиксели цвета 1
    tiles.fill(0x22, 32, 64); // tile1: цвет 2
    tiles.fill(0x33, 64, 96); // tile2: цвет 3
    const palettes: Array<Array<RGB>> = [
      [
        [0, 0, 0],
        [255, 0, 0],
        [0, 255, 0],
        [0, 0, 255],
      ],
    ];
    // viewport 5x2, plane 3x1 со смещением (-1,-1): ряд 0 вне плоскости; в ряду 1:
    // tx0 вне плоскости; tx1..3: index2 -> tile0, 0 -> пусто, index3 -> tile1; tx4 вне плоскости.
    const png = renderViewport({
      widthTiles: 5,
      heightTiles: 2,
      tiles,
      palettes,
      planes: [
        {
          words: [0x0002, 0x0000, 0x0003],
          width: 3,
          height: 1,
          offsetX: -1,
          offsetY: -1,
          tileBase: 2,
        },
      ],
    });
    const px = pngPixels(png);
    expect(px(0, 0)).toEqual([0, 0, 0, 0]); // ряд вне плоскости — прозрачно
    expect(px(0, 8)).toEqual([0, 0, 0, 0]); // tx0 вне плоскости — прозрачно (не tile 0)
    expect(px(8, 8)).toEqual([255, 0, 0, 255]); // index 2 - base 2 = tile 0
    expect(px(16, 8)).toEqual([0, 0, 0, 0]); // word 0 — пусто/прозрачно
    expect(px(24, 8)).toEqual([0, 255, 0, 255]); // index 3 - base 2 = tile 1
    expect(px(32, 8)).toEqual([0, 0, 0, 0]); // tx4 вне плоскости

    // Ненулевой индекс ниже базы — ошибка конфига, а не тихий алиас на tile N.
    expect(() =>
      renderViewport({
        widthTiles: 1,
        heightTiles: 1,
        tiles,
        palettes,
        planes: [{ words: [0x0001], width: 1, height: 1, tileBase: 2 }],
      }),
    ).toThrow(/tile index 1 below tileBase 2/i);

    // Некорректная база отклоняется.
    for (const tileBase of [-1, 1.5, 2048]) {
      expect(() =>
        renderViewport({
          widthTiles: 1,
          heightTiles: 1,
          tiles,
          palettes,
          planes: [{ words: [0x0002], width: 1, height: 1, tileBase }],
        }),
      ).toThrow(/tileBase/);
    }

    // tileBase=0: ненулевые индексы используются как есть, word 0 остаётся пустым.
    const zeroBase = renderViewport({
      widthTiles: 2,
      heightTiles: 1,
      tiles,
      palettes,
      planes: [{ words: [0x0000, 0x0001], width: 2, height: 1, tileBase: 0 }],
    });
    expect(pngPixels(zeroBase)(0, 0)).toEqual([0, 0, 0, 0]);
    expect(pngPixels(zeroBase)(8, 0)).toEqual([0, 255, 0, 255]);
  });

  it("оставляет прозрачный фон, если прозрачный цвет 0 без нижнего слоя", () => {
    const tiles = Buffer.alloc(32);
    const pngBytes = renderViewport({
      widthTiles: 1,
      heightTiles: 1,
      tiles,
      palettes: [
        [
          [255, 0, 0],
          [0, 0, 0],
        ],
      ],
      planes: [{ words: [0x0000], width: 1, height: 1, transparentColor0: true }],
    });
    const png = PNG.sync.read(pngBytes);
    expect(Array.from(png.data.subarray(0, 4))).toEqual([0, 0, 0, 0]);
  });

  it("бросает ошибки на tile/palette вне границ и невалидный viewport", () => {
    const tiles = Buffer.alloc(32);
    tiles.fill(0x11);
    const palettes: Array<Array<RGB>> = [
      [
        [0, 0, 0],
        [255, 0, 0],
      ],
    ];
    expect(() =>
      renderViewport({
        widthTiles: 1,
        heightTiles: 1,
        tiles,
        palettes,
        planes: [{ words: [0x0001], width: 1, height: 1 }], // tile 1 out of bounds
      }),
    ).toThrow(/Invalid tile index 1.*\(0, 0\)/i);
    expect(() =>
      renderViewport({
        widthTiles: 1,
        heightTiles: 1,
        tiles,
        palettes,
        planes: [{ words: [0x4000], width: 1, height: 1 }], // palette line 2 missing
      }),
    ).toThrow(/Palette line 2 is missing/i);
    expect(() =>
      renderViewport({
        widthTiles: 1,
        heightTiles: 1,
        tiles: Buffer.alloc(32).fill(0x22), // цвет 2
        palettes,
        planes: [{ words: [0x0000], width: 1, height: 1 }],
      }),
    ).toThrow(/has no color 2/i);
    expect(() =>
      renderViewport({ widthTiles: 0, heightTiles: 1, tiles, palettes, planes: [] }),
    ).toThrow(/widthTiles/);
    expect(() =>
      renderViewport({ widthTiles: 129, heightTiles: 1, tiles, palettes, planes: [] }),
    ).toThrow(/widthTiles/);
    expect(() =>
      renderViewport({ widthTiles: 1, heightTiles: 1.5, tiles, palettes, planes: [] }),
    ).toThrow(/heightTiles/);
    expect(() =>
      renderViewport({ widthTiles: 1, heightTiles: 1, tiles, palettes: [], planes: [] }),
    ).toThrow(/palette/i);
  });

  it("parseAddress принимает hex/decimal в 32-битном диапазоне, отклоняет мусор и переполнение", () => {
    expect(parseAddress("0x1A0000")).toBe(0x1a0000);
    expect(parseAddress("123")).toBe(123);
    expect(parseAddress("0xFFFFFFFF")).toBe(0xffffffff);
    expect(() => parseAddress("/etc/passwd")).toThrow();
    expect(() => parseAddress(-1)).toThrow();
    expect(() => parseAddress("0x100000000")).toThrow(/32-bit|range/i);
    expect(() => parseAddress("4294967296")).toThrow(/range/i);
    expect(() => parseAddress("0xFFFFFFFFF")).toThrow(/range/i);
    expect(() => parseAddress("-0x1")).toThrow();
    expect(() => parseAddress("9".repeat(60))).toThrow(/range/i);
    expect(bytesToWords(Buffer.from([0x12, 0x34]))).toEqual([0x1234]);
    expect(() => bytesToWords(Buffer.from([0x12, 0x34, 0x56]))).toThrow(/even/i);
  });

  it("palettesFromJson валидирует структуру и отклоняет битые rgb/палитры", () => {
    expect(
      palettesFromJson({
        palettes: [{ index: 0, colors: [{ index: 0, cram: "0x0000", rgb: [1, 2, 3], hex: "#010203" }] }],
      }),
    ).toEqual([[[1, 2, 3]]]);
    expect(() => palettesFromJson({})).toThrow(/palettes/i);
    expect(() => palettesFromJson({ palettes: [] })).toThrow(/palettes/i);
    expect(() =>
      palettesFromJson({
        palettes: [{ index: 0, colors: [{ index: 0, cram: "", rgb: [1, 2] as unknown as RGB, hex: "" }] }],
      }),
    ).toThrow(/rgb/i);
  });
});
