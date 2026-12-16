import { describe, it, expect } from "vitest";
import {
  bytesToWords,
  cramWordToRgb,
  decodeDuneLzss,
  decodeDunePlaneStream,
  decodeDuneTileList,
  decodeTileIndices,
  parseAddress,
  parseCramBuffer,
  renderViewport,
} from "../src/core/gfx.js";
import { PNG } from "pngjs";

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

  it("декодирует список тайлов и поток plane", () => {
    // tile list: chunk word=0x8001 (compressed, 1 tile), pointer -> stream literal 32 bytes
    const tileBytes = Buffer.alloc(32, 0x11);
    const stream = Buffer.concat([Buffer.from([0xbf]), tileBytes, Buffer.from([0x80])]); // literal len 63? wait 0xbf&0x3f=63
    // Используем последовательность литеральных чанков по 6 байт: проще один RLE.
    const rleStream = Buffer.concat([Buffer.from([0xfe, 0x20, 0x00, 0x11, 0x80])]);
    void stream;
    const rom = Buffer.alloc(0x100);
    rom.writeUInt16BE(0x8001, 0x10);
    rom.writeUInt32BE(0x40, 0x12);
    rom.writeUInt16BE(0x0000, 0x16);
    rleStream.copy(rom, 0x40);

    const tiles = decodeDuneTileList(rom, 0x10);
    expect(tiles.tileCount).toBe(1);
    expect(tiles.chunks).toBe(1);
    expect(tiles.data).toEqual(Buffer.alloc(32, 0x11));

    const planeRom = Buffer.alloc(0x100);
    planeRom.writeUInt16BE(0x9004, 0x10); // compressed chunk, длина 4 байта
    planeRom.writeUInt32BE(0x50, 0x12);
    planeRom.writeUInt16BE(0x0000, 0x16);
    Buffer.from([0xfe, 0x04, 0x00, 0x00, 0x80]).copy(planeRom, 0x50);
    expect(decodeDunePlaneStream(planeRom, 0x10).data).toEqual(Buffer.alloc(4, 0));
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
    const tiles = Buffer.alloc(32 * 2);
    // tile 0: всё цвет 1; tile 1: всё цвет 2; tile 2: всё цвет 0
    tiles.fill(0x11, 0, 32);
    tiles.fill(0x22, 32, 64);
    const palettes: Array<Array<[number, number, number]>> = [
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
    const png = PNG.sync.read(pngBytes);
    const px = (x: number, y: number) => {
      const o = (y * png.width + x) * 4;
      return [png.data[o], png.data[o + 1], png.data[o + 2]];
    };
    expect(px(0, 0)).toEqual([255, 0, 0]); // fg прозрачный -> фон
    expect(px(8, 0)).toEqual([255, 0, 0]); // fg tile0 -> красный поверх зелёного
    expect(px(0, 8)).toEqual([255, 0, 0]);
    expect(px(8, 8)).toEqual([255, 0, 0]); // hflip tile0 (красный)
  });

  it("parseAddress принимает hex и decimal, отклоняет мусор", () => {
    expect(parseAddress("0x1A0000")).toBe(0x1a0000);
    expect(parseAddress("123")).toBe(123);
    expect(() => parseAddress("/etc/passwd")).toThrow();
    expect(() => parseAddress(-1)).toThrow();
    expect(bytesToWords(Buffer.from([0x12, 0x34]))).toEqual([0x1234]);
  });
});
