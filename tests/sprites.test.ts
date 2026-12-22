import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { PNG } from "pngjs";
import {
  REMAKE_PACK_SCHEMA_VERSION,
  parseRemakePack,
  parseSpriteAtlas,
  parseSpriteAtlasJson,
  validateSpriteAtlas,
  validateRemakePack,
} from "@ai-gen-reverser/contracts/remake-pack.js";
import {
  buildSpriteAtlas,
  buildSpriteAtlasFromConfig,
  composeSatEntryPixels,
  definitionToSatEntry,
  parseSatEntry,
  parseSatTable,
  readPaletteLinesFromRom,
  type SatEntry,
} from "@ai-gen-reverser/extractor/core/sprites.js";
import { exportRemakePack } from "@ai-gen-reverser/builder/remake-export.js";
import type { RGB } from "@ai-gen-reverser/extractor/core/gfx.js";
import { SpriteExtractorTool, validateSpriteConfigs } from "@ai-gen-reverser/extractor/tools/sprite-extractor-tool.js";
import { makeTmpWorkspace } from "./helpers/fixture-rom.js";
import {
  advanceSceneSprites,
  advanceSpriteAnimation,
  animationDurationMs,
  computeSpriteHitboxScreenRect,
  createSceneSpriteRuntime,
  createSpriteAnimationState,
  drawSceneWithSprites,
  resolveSpriteAnimationFrame,
  sortSceneSprites,
} from "@ai-gen-reverser/runtime/remake/sprite-runtime.js";
import type { RemakeDrawContext } from "@ai-gen-reverser/runtime/remake/renderer.js";

function makeTiles(patterns: number[][]): Buffer {
  const tiles = Buffer.alloc(patterns.length * 32);
  patterns.forEach((pattern, tileIndex) => {
    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 8; x++) {
        const color = pattern[y * 8 + x];
        const offset = tileIndex * 32 + y * 4 + (x >> 1);
        if ((x & 1) === 0) tiles[offset] = (tiles[offset] & 0x0f) | (color << 4);
        else tiles[offset] = (tiles[offset] & 0xf0) | color;
      }
    }
  });
  return tiles;
}

function solid(color: number): number[] {
  return Array.from({ length: 64 }, () => color);
}

function buildCramLine(colors: number[]): Buffer {
  const bytes = Buffer.alloc(64 * 2);
  for (let i = 0; i < 64; i++) bytes.writeUInt16BE(colors[i] ?? 0, i * 2);
  return bytes;
}

// Палитра: line0 (red/green/blue/yellow/white), line1 (white/cyan/magenta/yellow/black).
const PALETTE_ROM = (() => {
  const line0 = [0x0000, 0x000e, 0x00e0, 0x0e00, 0x00ee, 0x0eee];
  const line1 = [0x0000, 0x0eee, 0x0ee0, 0x00ee, 0x00ee, 0x0eee];
  const bytes = Buffer.alloc(32 * 2);
  for (let i = 0; i < 16; i++) {
    bytes.writeUInt16BE(line0[i] ?? 0, i * 2);
    bytes.writeUInt16BE(line1[i] ?? 0, (16 + i) * 2);
  }
  return bytes;
})();

function writeSatWord(entries: Array<{
  link: number;
  y: number;
  x: number;
  widthTiles: number;
  heightTiles: number;
  tile: number;
  paletteLine?: number;
  hflip?: boolean;
  vflip?: boolean;
  priority?: boolean;
}>): Buffer {
  const bytes = Buffer.alloc(entries.length * 8);
  entries.forEach((entry, index) => {
    const offset = index * 8;
    const y = (entry.y + 128) & 0x1ff;
    const x = (entry.x + 128) & 0x1ff;
    const size = (((entry.widthTiles - 1) & 3) << 2) | ((entry.heightTiles - 1) & 3);
    const word1 = (size << 8) | (entry.link & 0x7f);
    let attr = entry.tile & 0x7ff;
    attr |= ((entry.paletteLine ?? 0) & 3) << 13;
    if (entry.hflip) attr |= 1 << 11;
    if (entry.vflip) attr |= 1 << 12;
    if (entry.priority) attr |= 1 << 15;
    bytes.writeUInt16BE(y, offset);
    bytes.writeUInt16BE(word1, offset + 2);
    bytes.writeUInt16BE(attr, offset + 4);
    bytes.writeUInt16BE(x, offset + 6);
  });
  return bytes;
}

const SAMPLE_ENTRIES = writeSatWord([
  { link: 1, y: 10, x: 20, widthTiles: 2, heightTiles: 1, tile: 0 },
  {
    link: 0,
    y: 40,
    x: 60,
    widthTiles: 1,
    heightTiles: 2,
    tile: 2,
    paletteLine: 1,
    hflip: true,
    priority: true,
  },
]);

describe("sprites: SAT-парсер и композиция (Этап 7.2)", () => {
  it("разбирает SAT-запись: link, координаты -128, размер, palette/flip/priority/tile", () => {
    const entry = parseSatEntry(SAMPLE_ENTRIES, 0, 0);
    expect(entry).toEqual({
      index: 0,
      link: 1,
      x: 20,
      y: 10,
      widthTiles: 2,
      heightTiles: 1,
      tileIndex: 0,
      paletteLine: 0,
      hflip: false,
      vflip: false,
      priority: false,
    });
    const second = parseSatEntry(SAMPLE_ENTRIES, 8, 1);
    expect(second).toMatchObject({
      link: 0,
      x: 60,
      y: 40,
      widthTiles: 1,
      heightTiles: 2,
      tileIndex: 2,
      paletteLine: 1,
      hflip: true,
      priority: true,
    });

    const entries = parseSatTable(SAMPLE_ENTRIES);
    expect(entries.map((e) => e.index)).toEqual([0, 1]);
  });

  it("обходит link-цепочку, читает без цепочки по count и ловит циклы", () => {
    const chain = writeSatWord([
      { link: 2, y: 0, x: 0, widthTiles: 1, heightTiles: 1, tile: 0 },
      { link: 0, y: 0, x: 0, widthTiles: 1, heightTiles: 1, tile: 0 },
      { link: 0, y: 8, x: 8, widthTiles: 1, heightTiles: 1, tile: 1 },
    ]);
    expect(parseSatTable(chain).map((e) => e.index)).toEqual([0, 2]);
    expect(parseSatTable(chain, { followLinks: false, count: 3 }).map((e) => e.index)).toEqual([0, 1, 2]);
    expect(parseSatTable(chain, { followLinks: false, count: 2 }).map((e) => e.index)).toEqual([0, 1]);

    const cycle = writeSatWord([
      { link: 1, y: 0, x: 0, widthTiles: 1, heightTiles: 1, tile: 0 },
      { link: 0, y: 0, x: 0, widthTiles: 1, heightTiles: 1, tile: 0 },
    ]);
    cycle.writeUInt16BE(0 | 1, 8 + 2); // entry1.link = 1 -> цикл
    expect(() => parseSatTable(cycle)).toThrow(/cycle/);

    const outside = writeSatWord([
      { link: 5, y: 0, x: 0, widthTiles: 1, heightTiles: 1, tile: 0 },
    ]);
    expect(() => parseSatTable(outside)).toThrow(/outside table/);
    expect(() => parseSatTable(Buffer.alloc(0))).toThrow(/empty/);
  });

  it("композиция: column-major тайлы, палитровая линия, прозрачный 0, flips", () => {
    const tile0 = solid(1);
    tile0[0] = 2; // зелёный пиксель в (0,0)
    const tile1 = solid(3);
    const tile2 = solid(4);
    const tile3 = solid(5);
    const tiles = makeTiles([tile0, tile1, tile2, tile3]);
    const palettes: RGB[][] = [
      // R, G, B, B, Y, W
      [0x0000, 0x000e, 0x00e0, 0x0e00, 0x00ee, 0x0eee].map((word) => {
        const r = (word >> 1) & 7;
        const g = (word >> 5) & 7;
        const b = (word >> 9) & 7;
        return [Math.round((r * 255) / 7), Math.round((g * 255) / 7), Math.round((b * 255) / 7)] as RGB;
      }),
      [
        [0, 0, 0],
        [255, 255, 255],
        [0, 255, 255],
        [255, 0, 255],
        [255, 255, 0],
        [255, 255, 255],
      ] as RGB[],
    ];
    const entries = parseSatTable(SAMPLE_ENTRIES);
    const first = composeSatEntryPixels(entries[0], tiles, palettes);
    expect(first.width).toBe(16);
    expect(first.height).toBe(8);
    const px = (img: typeof first, x: number, y: number) => Array.from(img.rgba.subarray((y * img.width + x) * 4, (y * img.width + x) * 4 + 4));
    expect(px(first, 0, 0)).toEqual([0, 255, 0, 255]); // tile0 (0,0) color2 green
    expect(px(first, 1, 0)).toEqual([255, 0, 0, 255]); // tile0 color1 red
    expect(px(first, 8, 0)).toEqual([0, 0, 255, 255]); // tile1 (column-major) blue
    expect(px(first, 8, 0)).not.toEqual([0, 0, 0, 255]); // color0 прозрачен, не чёрный

    const second = composeSatEntryPixels(entries[1], tiles, palettes);
    expect(second.width).toBe(8);
    expect(second.height).toBe(16);
    expect(px(second, 0, 0)).toEqual([255, 255, 0, 255]); // tile2 paletteLine1 color4 yellow
    expect(px(second, 0, 8)).toEqual([255, 255, 255, 255]); // tile3 color5 white

    // hflip+vflip: зелёный пиксель (0,0) переезжает в правый нижний угол.
    const flipped = definitionToSatEntry(
      { tile: 0, widthTiles: 1, heightTiles: 1, hflip: true, vflip: true },
      0,
    );
    const flippedPixels = composeSatEntryPixels(flipped, tiles, palettes);
    expect(px(flippedPixels, 7, 7)).toEqual([0, 255, 0, 255]);
    expect(px(flippedPixels, 0, 0)).toEqual([255, 0, 0, 255]);

    // Прозрачность: пустой тайл (все color 0) даёт alpha 0.
    const emptyTiles = makeTiles([solid(0)]);
    const transparent = composeSatEntryPixels(
      definitionToSatEntry({ tile: 0 }, 0),
      emptyTiles,
      palettes,
    );
    expect(px(transparent, 0, 0)).toEqual([0, 0, 0, 0]);
  });

  it("ошибки композиции: нет палитровой линии, индекс тайла вне диапазона", () => {
    const tiles = makeTiles([solid(1)]);
    const palettes: RGB[][] = [[[0, 0, 0], [255, 0, 0]]];
    const entry = definitionToSatEntry({ tile: 0, paletteLine: 2 }, 0);
    expect(() => composeSatEntryPixels(entry, tiles, palettes)).toThrow(/Palette line 2/);
    const badTile = definitionToSatEntry({ tile: 3 }, 0);
    expect(() => composeSatEntryPixels(badTile, tiles, palettes)).toThrow(/out of bounds/);
  });

  it("readPaletteLinesFromRom читает сегменты CRAM", () => {
    const rom = Buffer.alloc(0x100);
    PALETTE_ROM.copy(rom, 0x40);
    const lines = readPaletteLinesFromRom(rom, [{ address: 0x40, paletteCount: 2 }]);
    expect(lines).toHaveLength(2);
    expect(lines[0][1]).toEqual([255, 0, 0]);
    expect(lines[1][1]).toEqual([255, 255, 255]);
    expect(() => readPaletteLinesFromRom(rom, [{ address: 0xf8, colorCount: 16 }])).toThrow(/out of bounds/);
    expect(() => readPaletteLinesFromRom(rom, [])).toThrow(/non-empty/);
  });
});

describe("sprites: сборка атласа PNG + JSON и валидация схемы", () => {
  it("раскладывает кадры в атлас, пишет origin/hitbox/animations и валидный PNG", () => {
    const tiles = makeTiles([solid(1), solid(3), solid(4), solid(5)]);
    const paletteRom = Buffer.alloc(0x100);
    PALETTE_ROM.copy(paletteRom, 0);
    const palettes = readPaletteLinesFromRom(paletteRom, [{ address: 0, paletteCount: 2 }]);
    const entries = parseSatTable(SAMPLE_ENTRIES);
    const built = buildSpriteAtlas({
      name: "unit",
      entries,
      tiles,
      palettes,
      animations: {
        idle: { loop: true, frames: [{ index: 0, durationMs: 120 }, { index: 1, durationMs: 80 }] },
      },
      origin: { x: 8, y: 8 },
      hitbox: { x: 2, y: 4, width: 10, height: 12 },
      image: "unit.png",
    });

    expect(built.metadata.name).toBe("unit");
    expect(built.metadata.image).toBe("unit.png");
    expect(built.metadata.imageWidth).toBe(24);
    expect(built.metadata.imageHeight).toBe(16);
    expect(built.metadata.frames).toEqual([
      {
        id: "frame_0",
        x: 0,
        y: 0,
        width: 16,
        height: 8,
        originX: 8,
        originY: 8,
        hitbox: { x: 2, y: 4, width: 10, height: 12 },
        paletteLine: 0,
        priority: false,
      },
      {
        id: "frame_1",
        x: 16,
        y: 0,
        width: 8,
        height: 16,
        originX: 8,
        originY: 8,
        hitbox: { x: 2, y: 4, width: 10, height: 12 },
        paletteLine: 1,
        priority: true,
      },
    ]);
    expect(built.metadata.animations).toEqual({
      idle: {
        loop: true,
        frames: [
          { frame: "frame_0", durationMs: 120 },
          { frame: "frame_1", durationMs: 80 },
        ],
      },
    });
    expect(parseSpriteAtlas(built.metadata)).toEqual(built.metadata);

    const png = PNG.sync.read(built.png);
    expect(png.width).toBe(24);
    expect(png.height).toBe(16);
    const pixel = (x: number, y: number) =>
      Array.from(png.data.subarray((y * png.width + x) * 4, (y * png.width + x) * 4 + 4));
    expect(pixel(0, 0)).toEqual([255, 0, 0, 255]);
    expect(pixel(8, 0)).toEqual([0, 0, 255, 255]);
    expect(pixel(16, 0)).toEqual([255, 255, 0, 255]); // кадр 1, paletteLine 1
    expect(pixel(16, 8)).toEqual([255, 255, 255, 255]);
    expect(pixel(23, 15)).toEqual([255, 255, 255, 255]);
  });

  it("без animations создаёт default-анимацию и упаковывает полками по atlasWidth", () => {
    const tiles = makeTiles([solid(1), solid(2), solid(3)]);
    const palettes: RGB[][] = [[[0, 0, 0], [255, 0, 0], [0, 255, 0], [0, 0, 255]]];
    const entries: SatEntry[] = [0, 1, 2].map((index) =>
      definitionToSatEntry({ tile: index, widthTiles: 1, heightTiles: 1 }, index),
    );
    const built = buildSpriteAtlas({
      name: "sheet",
      entries,
      tiles,
      palettes,
      atlasWidth: 16,
      defaultFrameDurationMs: 50,
    });
    expect(built.metadata.imageWidth).toBe(16);
    expect(built.metadata.imageHeight).toBe(16);
    expect(built.metadata.frames.map((f) => [f.x, f.y])).toEqual([
      [0, 0],
      [8, 0],
      [0, 8],
    ]);
    expect(built.metadata.animations).toEqual({
      default: {
        loop: true,
        frames: [
          { frame: "frame_0", durationMs: 50 },
          { frame: "frame_1", durationMs: 50 },
          { frame: "frame_2", durationMs: 50 },
        ],
      },
    });
  });

  it("валидирует схему атласа: границы, ссылки анимаций, уникальность кадров", () => {
    const base = {
      schemaVersion: 1,
      name: "unit",
      imageWidth: 16,
      imageHeight: 16,
      frames: [{ id: "a", x: 0, y: 0, width: 8, height: 8 }],
      animations: { default: { frames: [{ frame: "a", durationMs: 100 }] } },
    };
    expect(validateSpriteAtlas(base).success).toBe(true);
    expect(validateSpriteAtlas({ ...base, frames: [{ id: "a", x: 12, y: 0, width: 8, height: 8 }] }).success).toBe(false);
    expect(
      validateSpriteAtlas({ ...base, animations: { default: { frames: [{ frame: "nope", durationMs: 10 }] } } }).success,
    ).toBe(false);
    expect(validateSpriteAtlas({ ...base, animations: {} }).success).toBe(false);
    expect(
      validateSpriteAtlas({ ...base, frames: [...base.frames, ...base.frames] }).success,
    ).toBe(false);
    expect(() => parseSpriteAtlasJson("{bad")).toThrow(/JSON parse error/);
  });

  it("buildSpriteAtlasFromConfig: sat-источник, dune-lzss-list и definitions", () => {
    const rom = Buffer.alloc(0x1000);
    const tiles = makeTiles([solid(1), solid(2)]);
    // dune-lzss-list: word=2 (2 raw tiles) + ptr
    rom.writeUInt16BE(0x0002, 0x100);
    rom.writeUInt32BE(0x200, 0x102);
    rom.writeUInt16BE(0x0000, 0x106);
    tiles.copy(rom, 0x200);
    PALETTE_ROM.copy(rom, 0x400);
    const sat = writeSatWord([{ link: 0, y: 0, x: 0, widthTiles: 1, heightTiles: 1, tile: 0 }]);
    sat.copy(rom, 0x500);

    const viaSat = buildSpriteAtlasFromConfig(rom, "viaSat", {
      tiles: { address: "0x100", format: "dune-lzss-list" },
      paletteSegments: [{ address: "0x400", paletteCount: 2 }],
      source: { type: "sat", address: "0x500" },
    });
    expect(viaSat.metadata.frames).toHaveLength(1);
    expect(viaSat.metadata.image).toBe("viaSat.png");

    const viaDefs = buildSpriteAtlasFromConfig(rom, "viaDefs", {
      tiles: { address: "0x100", format: "dune-lzss-list" },
      paletteSegments: [{ address: "0x400", paletteCount: 2 }],
      source: {
        type: "definitions",
        entries: [
          { tile: 0, paletteLine: 0 },
          { tile: 1, paletteLine: 1, hflip: true },
        ],
      },
      animations: { walk: { frames: [{ index: 0, durationMs: 100 }, { index: 1, durationMs: 150 }] } },
    });
    expect(viaDefs.metadata.frames).toHaveLength(2);
    expect(Object.keys(viaDefs.metadata.animations)).toEqual(["walk"]);

    expect(() =>
      buildSpriteAtlasFromConfig(rom, "badAnim", {
        tiles: { address: "0x100", format: "dune-lzss-list" },
        paletteSegments: [{ address: "0x400", paletteCount: 2 }],
        source: { type: "definitions", entries: [{ tile: 0 }] },
        animations: { walk: { frames: [{ index: 5, durationMs: 100 }] } },
      }),
    ).toThrow(/unknown frame index 5/);
  });
});

describe("sprite extractor tool", () => {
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

  it("извлекает PNG + JSON атласы в extracted, валидирует конфиг и пути", async () => {
    const rom = fs.readFileSync(ws.romPath);
    makeTiles([solid(1), solid(2), solid(3), solid(4)]).copy(rom, 0x4000);
    PALETTE_ROM.copy(rom, 0x5000);
    SAMPLE_ENTRIES.copy(rom, 0x6000);
    fs.writeFileSync(ws.romPath, rom);

    const configs = validateSpriteConfigs({
      unit: {
        tiles: { address: "0x4000", format: "none", count: 4 },
        paletteSegments: [{ address: "0x5000", paletteCount: 2 }],
        source: { type: "sat", address: "0x6000" },
        animations: {
          idle: { loop: true, frames: [{ index: 0, durationMs: 120 }, { index: 1, durationMs: 80 }] },
        },
        origin: { x: 4, y: 4 },
        hitbox: { x: 1, y: 2, width: 4, height: 5 },
      },
    });
    expect(() =>
      validateSpriteConfigs({ bad: { tiles: { address: "0x4000", format: "none", count: 2 } } }),
    ).toThrow(/Invalid graphics\.sprites config/);

    const tool = new SpriteExtractorTool();
    const result = await tool.execute({
      romPath: ws.romPath,
      sprites: configs,
      game: "testgame",
      sprite: "unit",
    });
    expect(result.success, result.error).toBe(true);
    const data = result.data as {
      sprites: Array<{ name: string; pngPath: string; metadataPath: string; frameCount: number; animations: string[] }>;
    };
    expect(data.sprites).toHaveLength(1);
    expect(data.sprites[0].pngPath).toBe("extracted/testgame/graphics/sprites/unit.png");
    expect(data.sprites[0].metadataPath).toBe("extracted/testgame/graphics/sprites/unit.json");
    expect(data.sprites[0].frameCount).toBe(2);
    expect(data.sprites[0].animations).toEqual(["idle"]);

    const png = PNG.sync.read(fs.readFileSync(path.join(ws.root, data.sprites[0].pngPath)));
    expect(png.width).toBe(24);
    expect(png.height).toBe(16);
    const meta = parseSpriteAtlasJson(fs.readFileSync(path.join(ws.root, data.sprites[0].metadataPath), "utf-8"));
    expect(meta.frames[0]).toMatchObject({ originX: 4, originY: 4, hitbox: { x: 1, y: 2, width: 4, height: 5 } });
    expect(meta.animations.idle.frames[1]).toEqual({ frame: "frame_1", durationMs: 80 });

    const outside = await tool.execute({
      romPath: ws.romPath,
      sprites: configs,
      outputDir: "../outside",
    });
    expect(outside.success).toBe(false);
    expect(outside.error).toMatch(/inside workspace\/extracted/);

    const missingSprite = await tool.execute({
      romPath: ws.romPath,
      sprites: configs,
      sprite: "nope",
    });
    expect(missingSprite.success).toBe(false);
    expect(missingSprite.error).toMatch(/is not defined/);
  });
});

describe("remake runtime: спрайтовый рендерер и анимации (Этап 7.2)", () => {
  const atlas = parseSpriteAtlas({
    schemaVersion: 1,
    name: "hero",
    imageWidth: 32,
    imageHeight: 16,
    frames: [
      { id: "idle0", x: 0, y: 0, width: 16, height: 16, originX: 8, originY: 16, hitbox: { x: 2, y: 4, width: 10, height: 12 }, paletteLine: 0 },
      { id: "idle1", x: 16, y: 0, width: 16, height: 16, originX: 8, originY: 16, paletteLine: 1 },
      { id: "hit", x: 0, y: 8, width: 8, height: 8, originX: 4, originY: 8 },
    ],
    animations: {
      idle: {
        loop: true,
        frames: [
          { frame: "idle0", durationMs: 100 },
          { frame: "idle1", durationMs: 50 },
        ],
      },
      attack: { loop: false, frames: [{ frame: "hit", durationMs: 40 }] },
    },
  });

  function makePack(sceneSprites: unknown[], spriteOverrides: Record<string, unknown> = {}) {
    return parseRemakePack({
      schemaVersion: REMAKE_PACK_SCHEMA_VERSION,
      game: "dune",
      assets: [
        { path: "assets/graphics/title.png", kind: "title-screen", mediaType: "image/png" },
        { path: "assets/sprites/hero.png", kind: "sprite-atlas", mediaType: "image/png" },
        { path: "assets/sprites/hero.json", kind: "sprite-atlas", mediaType: "application/json" },
      ],
      sprites: [
        {
          id: "hero",
          asset: "assets/sprites/hero.png",
          metadata: "assets/sprites/hero.json",
          width: 32,
          height: 16,
          animations: ["idle", "attack"],
          ...spriteOverrides,
        },
      ],
      scenes: [
        {
          id: "title",
          kind: "title",
          background: { type: "image", asset: "assets/graphics/title.png", width: 320, height: 224 },
          sprites: sceneSprites,
        },
      ],
    });
  }

  it("проигрывает анимации: loop по модулю, non-loop удерживает последний кадр", () => {
    const idle = createSpriteAnimationState(atlas, "idle");
    expect(animationDurationMs(atlas.animations.idle)).toBe(150);
    expect(resolveSpriteAnimationFrame(atlas, idle).frame.id).toBe("idle0");
    advanceSpriteAnimation(atlas, idle, 99);
    expect(resolveSpriteAnimationFrame(atlas, idle).frame.id).toBe("idle0");
    advanceSpriteAnimation(atlas, idle, 2);
    expect(resolveSpriteAnimationFrame(atlas, idle).frame.id).toBe("idle1");
    advanceSpriteAnimation(atlas, idle, 50);
    expect(idle.elapsedMs).toBe(1);
    expect(resolveSpriteAnimationFrame(atlas, idle).frame.id).toBe("idle0");
    advanceSpriteAnimation(atlas, idle, 100, false); // playing=false
    expect(idle.elapsedMs).toBe(1);
    advanceSpriteAnimation(atlas, idle, -5);
    advanceSpriteAnimation(atlas, idle, Number.NaN);
    expect(idle.elapsedMs).toBe(1);

    const attack = createSpriteAnimationState(atlas, "attack");
    advanceSpriteAnimation(atlas, attack, 1000);
    expect(attack.elapsedMs).toBe(40);
    expect(resolveSpriteAnimationFrame(atlas, attack).frame.id).toBe("hit");
    expect(() => createSpriteAnimationState(atlas, "nope")).toThrow(/not found/);
  });

  it("сортирует спрайты по слою, zIndex и исходному порядку", () => {
    const pack = makePack([
      { spriteId: "hero", animation: "idle", x: 0, y: 0, layer: "front", zIndex: 2 },
      { spriteId: "hero", animation: "idle", x: 1, y: 0, layer: "back", zIndex: 5 },
      { spriteId: "hero", animation: "idle", x: 2, y: 0, layer: "front", zIndex: 1 },
      { spriteId: "hero", animation: "idle", x: 3, y: 0, layer: "back", zIndex: 1 },
      { spriteId: "hero", animation: "idle", x: 4, y: 0, layer: "front", zIndex: 1 },
    ]);
    const scene = pack.scenes[0];
    expect(sortSceneSprites(scene.sprites).map((s) => s.placement.x)).toEqual([3, 1, 2, 4, 0]);
    expect(sortSceneSprites(scene.sprites, "back").map((s) => s.placement.x)).toEqual([3, 1]);
    expect(sortSceneSprites(scene.sprites, "front").map((s) => s.placement.x)).toEqual([2, 4, 0]);
  });

  it("рисует фон и спрайты в порядке back → фон → front с flips и frame-подпрямоугольником", () => {
    const pack = makePack([
      { spriteId: "hero", animation: "idle", x: 100, y: 80, layer: "front", zIndex: 1, hflip: true },
      { spriteId: "hero", animation: "attack", x: 20, y: 30, layer: "back", playing: false },
      { spriteId: "hero", animation: "idle", x: 50, y: 60, layer: "front", zIndex: 0, vflip: true },
    ]);
    const scene = pack.scenes[0];
    const atlasMap = new Map([["hero", atlas]]);
    const fakeSpriteImage = { width: 32, height: 16 } as unknown as CanvasImageSource;
    const fakeBackground = { width: 320, height: 224 } as unknown as CanvasImageSource;
    const runtime = createSceneSpriteRuntime(
      scene,
      (id) => atlasMap.get(id),
      () => fakeSpriteImage,
    );
    expect(runtime.missing).toEqual([]);
    expect(runtime.handles).toHaveLength(3);

    const ops: Array<{ op: string; args: unknown[] }> = [];
    const ctx: RemakeDrawContext = {
      imageSmoothingEnabled: true,
      fillStyle: "",
      fillRect: (...args) => void ops.push({ op: "fillRect", args }),
      drawImage: (image, ...args) => void ops.push({ op: "drawImage", args: [image, ...args] }),
      save: () => void ops.push({ op: "save", args: [] }),
      restore: () => void ops.push({ op: "restore", args: [] }),
      translate: (x, y) => void ops.push({ op: "translate", args: [x, y] }),
      scale: (x, y) => void ops.push({ op: "scale", args: [x, y] }),
    };
    const result = drawSceneWithSprites(
      ctx,
      pack,
      scene,
      (assetPath) => (assetPath === scene.background!.asset ? fakeBackground : undefined),
      runtime.handles,
    );
    expect(result).toEqual({ drawn: true, spritesDrawn: 3 });
    expect(ctx.imageSmoothingEnabled).toBe(false);

    // Ожидаемая последовательность: fill, back-спрайт, фон, front zIndex0, front zIndex1.
    const summary = ops.map((op) => {
      if (op.op === "drawImage") {
        const image = op.args[0];
        if (image === fakeBackground) return "background";
        return `sprite:${op.args.slice(1).join(",")}`;
      }
      if (op.op === "translate" || op.op === "scale") return `${op.op}:${op.args.join(",")}`;
      return op.op;
    });
    expect(summary).toEqual([
      "fillRect",
      "save",
      "translate:20,30",
      "sprite:0,8,8,8,-4,-8,8,8",
      "restore",
      "background",
      "save",
      "translate:50,60",
      "scale:1,-1",
      "sprite:0,0,16,16,-8,-16,16,16",
      "restore",
      "save",
      "translate:100,80",
      "scale:-1,1",
      "sprite:0,0,16,16,-8,-16,16,16",
      "restore",
    ]);

    // hitbox текущего кадра с учётом flips/origin (hflip кадра idle0).
    const flippedHandle = runtime.handles[0];
    const flippedFrame = resolveSpriteAnimationFrame(atlas, flippedHandle.state).frame;
    expect(computeSpriteHitboxScreenRect(flippedHandle.placement, flippedFrame)).toEqual({
      x: 96,
      y: 68,
      width: 10,
      height: 12,
    });

    // Продвижение анимаций: attack (non-loop) остаётся на hit, idle переключает кадры.
    advanceSceneSprites(runtime.handles, 100);
    const frontHandle = runtime.handles[2];
    expect(resolveSpriteAnimationFrame(frontHandle.atlas, frontHandle.state).frame.id).toBe("idle1");
    expect(resolveSpriteAnimationFrame(runtime.handles[1].atlas, runtime.handles[1].state).frame.id).toBe("hit");
    const frame = resolveSpriteAnimationFrame(atlas, runtime.handles[2].state).frame;
    expect(frame.paletteLine).toBe(1);
  });

  it("createSceneSpriteRuntime сообщает об отсутствующих ассетах/анимациях", () => {
    const pack = makePack([{ spriteId: "hero", animation: "idle", x: 0, y: 0 }], { animations: ["idle"] });
    const scene = pack.scenes[0];
    const runtime = createSceneSpriteRuntime(
      scene,
      () => atlas,
      () => ({ width: 32, height: 16 } as unknown as CanvasImageSource),
    );
    expect(runtime.missing).toEqual([]);
    const missing = createSceneSpriteRuntime(scene, () => undefined, () => undefined);
    expect(missing.missing).toEqual(["hero"]);
  });
});

describe("remake-pack: спрайты в паке и экспорт из extracted (Этап 7.2)", () => {
  it("валидирует перекрёстные ссылки спрайтов сцены и анимаций", () => {
    const base = {
      schemaVersion: REMAKE_PACK_SCHEMA_VERSION,
      game: "dune",
      assets: [
        { path: "assets/graphics/title.png", kind: "title-screen", mediaType: "image/png" },
        { path: "assets/sprites/hero.png", kind: "sprite-atlas", mediaType: "image/png" },
        { path: "assets/sprites/hero.json", kind: "sprite-atlas", mediaType: "application/json" },
      ],
      sprites: [
        {
          id: "hero",
          asset: "assets/sprites/hero.png",
          metadata: "assets/sprites/hero.json",
          width: 32,
          height: 16,
          animations: ["idle"],
        },
      ],
      scenes: [
        {
          id: "title",
          kind: "title",
          background: { type: "image", asset: "assets/graphics/title.png", width: 320, height: 224 },
          sprites: [{ spriteId: "hero", animation: "idle", x: 10, y: 20 }],
        },
      ],
    };
    const ok = validateRemakePack(base);
    expect(ok.success).toBe(true);
    if (ok.success) {
      expect(ok.pack.scenes[0].sprites[0]).toMatchObject({
        spriteId: "hero",
        animation: "idle",
        layer: "front",
        zIndex: 0,
        hflip: false,
        vflip: false,
        playing: true,
      });
    }

    const missingSprite = validateRemakePack({
      ...base,
      scenes: [{ ...base.scenes[0], sprites: [{ spriteId: "nope", x: 0, y: 0 }] }],
    });
    expect(missingSprite.success).toBe(false);
    if (!missingSprite.success) expect(missingSprite.errors.join("\n")).toMatch(/not declared in sprites/);

    const missingAnimation = validateRemakePack({
      ...base,
      scenes: [{ ...base.scenes[0], sprites: [{ spriteId: "hero", animation: "run", x: 0, y: 0 }] }],
    });
    expect(missingAnimation.success).toBe(false);
    if (!missingAnimation.success) expect(missingAnimation.errors.join("\n")).toMatch(/not declared in sprite/);

    const missingMetadataAsset = validateRemakePack({
      ...base,
      assets: base.assets.filter((asset) => !asset.path.endsWith(".json")),
    });
    expect(missingMetadataAsset.success).toBe(false);
  });

  let ws: ReturnType<typeof makeTmpWorkspace>;

  beforeEach(() => {
    ws = makeTmpWorkspace();
  });

  afterEach(() => {
    ws.cleanup();
  });

  it("экспортирует атласы и размещения спрайтов из remake.sceneSprites с warnings", async () => {
    const gameRoot = path.join(ws.root, "extracted", "dune");
    const spritesDir = path.join(gameRoot, "graphics", "sprites");
    fs.mkdirSync(spritesDir, { recursive: true });
    fs.mkdirSync(path.join(ws.root, "games-configs"), { recursive: true });

    const png = new PNG({ width: 24, height: 16 });
    png.data.fill(0);
    fs.writeFileSync(path.join(spritesDir, "unit.png"), PNG.sync.write(png));
    const metadata = {
      schemaVersion: 1,
      name: "unit",
      image: "unit.png",
      imageWidth: 24,
      imageHeight: 16,
      frames: [
        { id: "frame_0", x: 0, y: 0, width: 16, height: 8, originX: 8, originY: 8, paletteLine: 0 },
        { id: "frame_1", x: 16, y: 0, width: 8, height: 16, originX: 8, originY: 8, paletteLine: 1 },
      ],
      animations: {
        idle: { loop: true, frames: [{ frame: "frame_0", durationMs: 100 }, { frame: "frame_1", durationMs: 100 }] },
      },
    };
    fs.writeFileSync(path.join(spritesDir, "unit.json"), JSON.stringify(metadata, null, 2));

    const tinyPng = Buffer.alloc(24);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(tinyPng, 0);
    tinyPng.write("IHDR", 12, 4, "ascii");
    tinyPng.writeUInt32BE(320, 16);
    tinyPng.writeUInt32BE(224, 20);
    fs.writeFileSync(path.join(gameRoot, "graphics", "title_screen.png"), tinyPng);
    fs.writeFileSync(
      path.join(gameRoot, "graphics", "palette.json"),
      JSON.stringify({ palettes: [{ colors: [{ hex: "#000000" }, { hex: "#FFFFFF" }] }] }),
    );
    fs.writeFileSync(
      path.join(gameRoot, "manifest.json"),
      JSON.stringify({
        schemaVersion: 1,
        game: "dune",
        header: { name: "DUNE" },
        graphics: {
          status: "ok",
          titleScreenPath: "extracted/dune/graphics/title_screen.png",
          palettePath: "extracted/dune/graphics/palette.json",
        },
        sound: { status: "ok", tracks: [] },
        logic: { status: "ok", functions: [] },
        assets: [],
        warnings: [],
      }),
    );
    fs.writeFileSync(
      path.join(ws.root, "games-configs", "dune.json"),
      JSON.stringify({
        id: "dune",
        name: "Dune",
        romFile: "dune/game.gen",
        soundDriver: "GEMS",
        knownCompression: ["dune-lzss"],
        graphics: {
          sprites: {
            unit: {
              tiles: { address: "0x4000", format: "none", count: 2 },
              paletteSegments: [{ address: "0x5000", paletteCount: 1 }],
              source: { type: "sat", address: "0x6000" },
            },
            missing: {
              tiles: { address: "0x4000", format: "none", count: 2 },
              paletteSegments: [{ address: "0x5000", paletteCount: 1 }],
              source: { type: "definitions", entries: [{ tile: 0 }] },
            },
          },
        },
        remake: {
          sceneSprites: [
            { sprite: "unit", animation: "idle", x: 100, y: 120, layer: "front", zIndex: 2, hflip: true },
            { sprite: "unit", animation: "nope", x: 0, y: 0 },
            { sprite: "ghost", x: 0, y: 0 },
            { sprite: "unit", x: "bad", y: 0 },
          ],
        },
      }),
    );

    const result = await exportRemakePack({ workspaceRoot: ws.root, game: "dune" });
    expect(result.pack.sprites).toEqual([
      {
        id: "unit",
        asset: "assets/sprites/unit.png",
        metadata: "assets/sprites/unit.json",
        width: 24,
        height: 16,
        animations: ["idle"],
      },
    ]);
    expect(result.pack.scenes[0].sprites).toEqual([
      {
        spriteId: "unit",
        animation: "idle",
        x: 100,
        y: 120,
        layer: "front",
        zIndex: 2,
        hflip: true,
        vflip: false,
        playing: true,
      },
    ]);
    expect(result.pack.assets.map((asset) => `${asset.kind}:${asset.path}`)).toEqual(
      expect.arrayContaining([
        "sprite-atlas:assets/sprites/unit.png",
        "sprite-atlas:assets/sprites/unit.json",
      ]),
    );
    const warnings = result.warnings.join("\n");
    expect(warnings).toMatch(/missing.*atlas metadata not found/);
    expect(warnings).toMatch(/animation 'nope' not found/);
    expect(warnings).toMatch(/sprite 'ghost' not available/);
    expect(warnings).toMatch(/x\/y must be integers/);
    expect(warnings).not.toContain("romPath");
  });
});
