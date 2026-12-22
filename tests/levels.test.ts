import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { PNG } from "pngjs";
import {
  REMAKE_PACK_SCHEMA_VERSION,
  parseLevel,
  parseLevelJson,
  validateLevel,
  validateRemakePack,
  type LevelAsset,
} from "@ai-gen-reverser/contracts/remake-pack.js";
import { buildLevelFromConfig } from "@ai-gen-reverser/extractor/core/levels.js";
import { exportRemakePack } from "@ai-gen-reverser/builder/remake-export.js";
import type { LevelConfig } from "@ai-gen-reverser/contracts/types.js";
import {
  LevelExtractorTool,
  validateLevelConfig,
  validateLevelConfigs,
} from "@ai-gen-reverser/extractor/tools/level-extractor-tool.js";
import {
  applyPaletteCycles,
  renderLevelFrame,
} from "@ai-gen-reverser/runtime/remake/level-renderer.js";
import {
  advanceLevelRuntime,
  clampLevelCamera,
  createLevelRuntime,
  isSolidLevelPixel,
  isSolidLevelTile,
  levelRectCollides,
  moveLevelRect,
  renderLevelRuntime,
  setLevelCamera,
} from "@ai-gen-reverser/runtime/remake/level-runtime.js";
import { INPUT_LEFT, INPUT_RIGHT } from "@ai-gen-reverser/runtime/remake/input.js";
import { buildFixtureRom, makeTmpWorkspace } from "./helpers/fixture-rom.js";

// ---- Синтетическая фикстура уровня ----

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

function quadrant(): number[] {
  const pattern: number[] = [];
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      pattern.push(x < 4 ? (y < 4 ? 1 : 3) : y < 4 ? 2 : 4);
    }
  }
  return pattern;
}

// 12 тайлов: 0 пустой, 1..7 узоры, 8..10 глифы шрифта, 11 запасной.
const TILES = makeTiles([
  solid(0), // 0
  solid(1), // 1
  solid(2), // 2
  quadrant(), // 3
  solid(3), // 4
  solid(4), // 5
  solid(4), // 6
  solid(5), // 7
  solid(3), // 8 (A)
  solid(4), // 9 (B)
  solid(5), // 10 (C)
  solid(1), // 11
]);

function cram(r: number, g: number, b: number): number {
  return ((r & 7) << 1) | ((g & 7) << 5) | ((b & 7) << 9);
}

const PALETTE = (() => {
  const bytes = Buffer.alloc(2 * 16 * 2);
  const line0 = [0, cram(7, 0, 0), cram(0, 7, 0), cram(0, 0, 7), cram(7, 7, 0), cram(7, 7, 7)];
  const line1 = [0, cram(7, 0, 7), cram(0, 7, 7), cram(7, 7, 0), cram(7, 7, 7), cram(7, 0, 0)];
  for (let i = 0; i < 16; i++) {
    bytes.writeUInt16BE(line0[i] ?? 0, i * 2);
    bytes.writeUInt16BE(line1[i] ?? 0, (16 + i) * 2);
  }
  return bytes;
})();

const BG_WORDS = [
  1,
  2,
  3,
  4,
  0,
  1 | (1 << 13),
  3 | (1 << 13) | 0x0800,
  3 | 0x1000,
  0,
  4,
  5,
  6,
];

const FG_WORDS = [0, 0, 5 | (1 << 13), 0, 0, 0, 7 | (1 << 13), 0];

function wordsBuffer(words: number[]): Buffer {
  const buffer = Buffer.alloc(words.length * 2);
  words.forEach((word, index) => buffer.writeUInt16BE(word & 0xffff, index * 2));
  return buffer;
}

function writeLevelRomData(rom: Buffer): Buffer {
  TILES.copy(rom, 0x4000);
  PALETTE.copy(rom, 0x5000);
  wordsBuffer(BG_WORDS).copy(rom, 0x6000);
  // dune-lzss-list (raw inline chunk): word = длина в байтах, затем данные, терминатор 0.
  const fgBytes = wordsBuffer(FG_WORDS);
  rom.writeUInt16BE(fgBytes.length, 0x6100);
  fgBytes.copy(rom, 0x6102);
  rom.writeUInt16BE(0, 0x6102 + fgBytes.length);
  // Метатайлы: 2 метатайла 2x2.
  wordsBuffer([1, 2, 3, 4, 5, 6, 7, 8]).copy(rom, 0x6200);
  // Внешний plane метатайлов 2x2 (индексы 0/1).
  wordsBuffer([0, 1, 0, 1]).copy(rom, 0x6300);
  return rom;
}

const FONT_TABLE: Array<number | null> = (() => {
  const table: Array<number | null> = Array.from({ length: 36 }, () => null);
  table[0] = null; // пробел
  table["A".charCodeAt(0) - 32] = 8;
  table["B".charCodeAt(0) - 32] = 9;
  table["C".charCodeAt(0) - 32] = 10;
  return table;
})();

function demoConfig(): LevelConfig {
  return validateLevelConfig({
    sceneId: "mission",
    title: "Synthetic Mission",
    music: "mainTheme",
    tiles: { address: "0x4000", format: "none", count: 12 },
    paletteSegments: [{ address: "0x5000", paletteCount: 2 }],
    layers: [
      {
        id: "background",
        plane: { address: "0x6000", format: "none", width: 4, height: 3 },
        scroll: { factorX: 0.5, factorY: 1, wrapX: false, wrapY: false },
      },
      {
        id: "foreground",
        role: "foreground",
        plane: {
          address: "0x6100",
          format: "dune-lzss-list",
          width: 4,
          height: 2,
          transparentColor0: true,
        },
        scroll: { factorX: 0.5, factorY: 1, wrapX: false, wrapY: false },
      },
    ],
    hud: {
      widthTiles: 4,
      heightTiles: 3,
      font: { firstChar: 32, table: FONT_TABLE },
      texts: [
        { text: "A", x: 1, y: 1, paletteLine: 1 },
        { text: "C", x: 2, y: 2, paletteLine: 0 },
      ],
    },
    collision: { layer: "background", solidTiles: [1, 2] },
    paletteCycles: [{ paletteLine: 0, start: 1, end: 3, speedMs: 100 }],
    spawn: { x: 16, y: 0 },
    viewport: { widthTiles: 4, heightTiles: 3 },
  });
}

function metaConfig(): LevelConfig {
  return validateLevelConfig({
    tiles: { address: "0x4000", format: "none", count: 12 },
    paletteSegments: [{ address: "0x5000", paletteCount: 2 }],
    layers: [
      {
        id: "metamap",
        plane: { address: "0x6300", format: "none", width: 2, height: 2 },
        metatiles: {
          widthTiles: 2,
          heightTiles: 2,
          address: "0x6200",
          format: "none",
          count: 2,
        },
      },
    ],
  });
}

function buttonConfig(): LevelConfig {
  return validateLevelConfig({
    tiles: { address: "0x4000", format: "none", count: 12 },
    paletteSegments: [{ address: "0x5000", paletteCount: 2 }],
    layers: [
      {
        id: "scroll",
        plane: { address: "0x6400", format: "none", width: 2, height: 1 },
        scroll: { factorX: 0, factorY: 0, autoX: 8, autoY: 0, wrapX: true, wrapY: false },
      },
    ],
  });
}

function buildTestRom(): Buffer {
  const rom = writeLevelRomData(buildFixtureRom());
  // scroller plane: [tile1, tile2].
  wordsBuffer([1, 2]).copy(rom, 0x6400);
  return rom;
}

function pixel(frame: { width: number; data: Uint8Array }, x: number, y: number): number[] {
  const offset = (y * frame.width + x) * 4;
  return Array.from(frame.data.subarray(offset, offset + 4));
}

describe("Этап 7.3: схема уровня и валидация", () => {
  it("принимает корректный levelSchema и отклоняет битые данные", () => {
    const level = buildLevelFromConfig(buildTestRom(), "demo", demoConfig(), { skipPreview: true }).metadata;
    expect(validateLevel(level).success).toBe(true);
    expect(parseLevel(level).id).toBe("demo");
    expect(level.layers.map((layer) => `${layer.id}:${layer.role}`)).toEqual([
      "background:background",
      "foreground:foreground",
      "hud:hud",
    ]);
    expect(level.layers[2].skipZeroCells).toBe(true);
    expect(level.collision).toEqual({
      width: 4,
      height: 3,
      tileWidth: 8,
      tileHeight: 8,
      solid: [true, true, false, false, false, true, false, false, false, false, false, false],
    });
    expect(level.paletteLines[0][1]).toBe("#FF0000");
    expect(level.paletteLines[1][1]).toBe("#FF00FF");
    expect(level.spawn).toEqual({ x: 16, y: 0 });

    expect(validateLevel({ ...level, layers: [{ ...level.layers[0], words: [1, 2] }] }).success).toBe(false);
    expect(
      validateLevel({
        ...level,
        paletteCycles: [{ paletteLine: 3, start: 1, end: 2, speedMs: 100, reverse: false }],
      }).success,
    ).toBe(false);
    expect(
      validateLevel({
        ...level,
        paletteCycles: [{ paletteLine: 0, start: 5, end: 2, speedMs: 100, reverse: false }],
      }).success,
    ).toBe(false);
    expect(
      validateLevel({
        ...level,
        collision: { ...level.collision!, solid: [true] },
      }).success,
    ).toBe(false);
    expect(() => parseLevelJson("{bad")).toThrow(/JSON parse error/);
  });

  it("meta-слой разворачивает метатайлы в сетку тайлов", () => {
    const level = buildLevelFromConfig(buildTestRom(), "meta", metaConfig(), { skipPreview: true }).metadata;
    expect(level.layers[0].width).toBe(4);
    expect(level.layers[0].height).toBe(4);
    expect(level.layers[0].words).toEqual([
      1, 2, 5, 6, 3, 4, 7, 8, 1, 2, 5, 6, 3, 4, 7, 8,
    ]);

    const bad = metaConfig();
    bad.layers[0].metatiles = { ...bad.layers[0].metatiles!, count: 1 };
    expect(() => buildLevelFromConfig(buildTestRom(), "meta", bad, { skipPreview: true })).toThrow(
      /metatile index 1/,
    );
  });

  it("remake pack: level-сцена требует levelId/background и ссылается на levels[]", () => {
    const base = {
      schemaVersion: REMAKE_PACK_SCHEMA_VERSION,
      game: "dune",
      assets: [
        { path: "assets/levels/demo.json", kind: "level", mediaType: "application/json" },
      ],
      levels: [
        { id: "demo", sceneId: "mission", width: 32, height: 24, asset: "assets/levels/demo.json" },
      ],
      scenes: [
        {
          id: "mission",
          kind: "level",
          levelId: "demo",
          title: "Mission",
          paletteId: "level_demo",
        },
      ],
      palettes: [{ id: "level_demo", lines: [["#000000"]] }],
    };
    expect(validateRemakePack(base).success).toBe(true);
    expect(
      validateRemakePack({ ...base, scenes: [{ id: "mission", kind: "level" }] }).success,
    ).toBe(false);
    expect(
      validateRemakePack({ ...base, scenes: [{ ...base.scenes[0], levelId: "nope" }] }).success,
    ).toBe(false);
    expect(
      validateRemakePack({ ...base, scenes: [{ ...base.scenes[0], levelId: undefined, background: undefined }] }).success,
    ).toBe(false);
    expect(
      validateRemakePack({
        ...base,
        levels: [{ ...base.levels[0], sceneId: "other" }],
      }).success,
    ).toBe(false);
  });
});

describe("Этап 7.3: LevelExtractorTool", () => {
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

  it("извлекает JSON + PNG-превью, валидирует конфиг и пути", async () => {
    fs.writeFileSync(ws.romPath, buildTestRom());
    expect(() =>
      validateLevelConfigs({ bad: { tiles: { address: "0x4000", format: "none", count: 1 } } }),
    ).toThrow(/Invalid levels config/);
    const configs = validateLevelConfigs({ demo: demoConfig(), meta: metaConfig() });
    expect(() => validateLevelConfig({}, "demo")).toThrow(/Invalid level config 'demo'/);

    const tool = new LevelExtractorTool();
    const result = await tool.execute({
      romPath: ws.romPath,
      levels: configs,
      game: "testgame",
      level: "demo",
      viewport: { width: 32, height: 24 },
    });
    expect(result.success, result.error).toBe(true);
    const data = result.data as {
      levels: Array<{
        name: string;
        jsonPath: string;
        pngPath: string;
        width: number;
        height: number;
        layerCount: number;
        tileCount: number;
        hasCollision: boolean;
        paletteCycles: number;
      }>;
    };
    expect(data.levels).toHaveLength(1);
    expect(data.levels[0]).toMatchObject({
      name: "demo",
      jsonPath: "extracted/testgame/levels/demo.json",
      pngPath: "extracted/testgame/levels/demo.png",
      width: 32,
      height: 24,
      layerCount: 3,
      tileCount: 12,
      hasCollision: true,
      paletteCycles: 1,
    });

    const json = parseLevelJson(
      fs.readFileSync(path.join(ws.root, data.levels[0].jsonPath), "utf-8"),
    );
    expect(json.id).toBe("demo");
    const png = PNG.sync.read(fs.readFileSync(path.join(ws.root, data.levels[0].pngPath)));
    expect(png.width).toBe(32);
    expect(png.height).toBe(24);

    const missingLevel = await tool.execute({
      romPath: ws.romPath,
      levels: configs,
      level: "nope",
    });
    expect(missingLevel.success).toBe(false);
    expect(missingLevel.error).toMatch(/is not defined/);

    const outside = await tool.execute({
      romPath: ws.romPath,
      levels: configs,
      outputDir: "../outside",
    });
    expect(outside.success).toBe(false);
    expect(outside.error).toMatch(/inside workspace\/extracted/);

    const badHud = validateLevelConfig({
      ...demoConfig(),
      hud: {
        widthTiles: 2,
        heightTiles: 2,
        font: { firstChar: 65, tileOffset: 0 },
        texts: [{ text: "A", x: 5, y: 0 }],
      },
    });
    const hudResult = await tool.execute({
      romPath: ws.romPath,
      levels: { demo: badHud },
      game: "testgame",
    });
    expect(hudResult.success).toBe(false);
    expect(hudResult.error).toMatch(/exceeds HUD layer/);
  });
});

describe("Этап 7.3: рендерер и рантайм уровня", () => {
  const rom = buildTestRom();

  function demoLevel(): LevelAsset {
    return buildLevelFromConfig(rom, "demo", demoConfig(), { previewViewport: { width: 32, height: 24 } }).metadata;
  }

  it("рисует слои, прозрачный 0, flips, палитровые линии и HUD", () => {
    const level = demoLevel();
    const built = buildLevelFromConfig(rom, "demo", demoConfig(), {
      previewViewport: { width: 32, height: 24 },
    });
    expect(built.frame).toBeDefined();
    const frame = renderLevelFrame(level, { viewport: { width: 32, height: 24 } });

    // background: tile1 color1 line0 red; tile2 color2 green.
    expect(pixel(frame, 0, 0)).toEqual([255, 0, 0, 255]);
    expect(pixel(frame, 8, 0)).toEqual([0, 255, 0, 255]);
    // tile3 (квадранты) без flips.
    expect(pixel(frame, 16, 0)).toEqual([255, 255, 255, 255]); // foreground line1 color4 white
    expect(pixel(frame, 24, 0)).toEqual([0, 0, 255, 255]); // tile4 color3 blue
    // foreground row1 (16,8): line1 color5 red поверх background (tile3 line1 hflip).
    expect(pixel(frame, 16, 8)).toEqual([255, 0, 0, 255]);
    expect(pixel(frame, 23, 8)).toEqual([255, 0, 0, 255]);
    // vflip background (24,8): верх = нижний левый color3 (blue), низ = color1 (red).
    expect(pixel(frame, 24, 8)).toEqual([0, 0, 255, 255]);
    expect(pixel(frame, 24, 15)).toEqual([255, 0, 0, 255]);
    // прозрачный 0 в foreground: правый столбец показывает background.
    // HUD A: (1,1) tile8 line1 color3 yellow — поверх background (8,8).
    expect(pixel(frame, 8, 8)).toEqual([255, 255, 0, 255]);
    expect(pixel(frame, 8, 15)).toEqual([255, 255, 0, 255]);
    // HUD C: (2,2) tile10 line0 color5 white поверх background (16,16).
    expect(pixel(frame, 16, 16)).toEqual([255, 255, 255, 255]);
    // background row2 col3 tile6 color4 yellow (24,16).
    expect(pixel(frame, 24, 16)).toEqual([255, 255, 0, 255]);

    // Палитровый цикл: при timeMs=100 line0 color1 -> старый color3 (blue), color2 -> старый color1 (red).
    const cycled = renderLevelFrame(level, { viewport: { width: 32, height: 24 }, timeMs: 100 });
    expect(pixel(cycled, 0, 0)).toEqual([0, 0, 255, 255]);
    expect(pixel(cycled, 8, 0)).toEqual([255, 0, 0, 255]);
    // line1 не циклится: HUD A остаётся yellow.
    expect(pixel(cycled, 8, 8)).toEqual([255, 255, 0, 255]);

    // Камера: background со скроллом 0.5 -> при camera.x=16 сдвиг 8 px, HUD не двигается.
    const cameraFrame = renderLevelFrame(level, {
      viewport: { width: 32, height: 24 },
      camera: { x: 16, y: 0 },
    });
    expect(pixel(cameraFrame, 0, 0)).toEqual([0, 255, 0, 255]); // старый (8,0) tile2 green
    expect(pixel(cameraFrame, 8, 8)).toEqual([255, 255, 0, 255]); // HUD A на месте

    // Превью-кадр из билдера (стартовая камера = spawn) совпадает с рендером.
    const spawnFrame = renderLevelFrame(level, {
      viewport: { width: 32, height: 24 },
      camera: level.spawn,
    });
    expect(spawnFrame.data).toEqual(built.frame!.data);
    // Golden-хэш кадра (регрессия рендерера/парсера).
    const hash = crypto.createHash("sha256").update(frame.data).digest("hex");
    expect(hash).toBe("0432e36566de7a89d2db809027378631ea3dab7e19a3e2045cea67b73b4362a5");
  });

  it("applyPaletteCycles поддерживает reverse и несколько циклов", () => {
    const lines = [
      ["#000000", "#FF0000", "#00FF00", "#0000FF"],
      ["#000000", "#111111", "#222222", "#333333"],
    ];
    const cycles = [
      { paletteLine: 0, start: 1, end: 3, speedMs: 100, reverse: false },
      { paletteLine: 1, start: 1, end: 3, speedMs: 100, reverse: true },
    ];
    expect(applyPaletteCycles(lines, cycles, 0)).toEqual(lines);
    expect(applyPaletteCycles(lines, cycles, 100)).toEqual([
      ["#000000", "#0000FF", "#FF0000", "#00FF00"],
      ["#000000", "#222222", "#333333", "#111111"],
    ]);
    expect(applyPaletteCycles(lines, cycles, 250)[0][1]).toBe("#00FF00");
    expect(() =>
      applyPaletteCycles(lines, [{ paletteLine: 5, start: 1, end: 2, speedMs: 100, reverse: false }], 100),
    ).toThrow(/missing palette line/);
  });

  it("автопрокрутка и зацикливание слоя работают на уровне с autoX/wrapX", () => {
    const level = buildLevelFromConfig(buildTestRom(), "scroller", buttonConfig(), { skipPreview: true }).metadata;
    const frame0 = renderLevelFrame(level, { viewport: { width: 16, height: 8 }, timeMs: 0 });
    expect(pixel(frame0, 0, 0)).toEqual([255, 0, 0, 255]); // tile1 red
    expect(pixel(frame0, 8, 0)).toEqual([0, 255, 0, 255]); // tile2 green
    const frame1 = renderLevelFrame(level, { viewport: { width: 16, height: 8 }, timeMs: 1000 });
    expect(pixel(frame1, 0, 0)).toEqual([0, 255, 0, 255]); // сдвиг 8px -> tile2
    expect(pixel(frame1, 8, 0)).toEqual([255, 0, 0, 255]); // wrap -> tile1
  });

  it("рантайм: камера, ограничение границ, ввод и рендер", () => {
    const level = demoLevel();
    const runtime = createLevelRuntime(level, { viewport: { width: 16, height: 16 } });
    expect(runtime.camera).toEqual({ x: 16, y: 0 }); // spawn clamp (level 32 - viewport 16 = 16)
    expect(clampLevelCamera(level, { x: -10, y: 100 }, { width: 16, height: 16 })).toEqual({
      x: 0,
      y: 8,
    });
    advanceLevelRuntime(runtime, 1 / 60);
    expect(runtime.timeMs).toBeCloseTo(1000 / 60, 6);
    advanceLevelRuntime(runtime, 0.025, INPUT_RIGHT, 200);
    expect(runtime.camera.x).toBe(16);
    expect(runtime.camera.y).toBe(0);
    advanceLevelRuntime(runtime, 0.025, INPUT_LEFT, 200);
    expect(runtime.camera.x).toBe(11);
    setLevelCamera(runtime, 0, 0);
    expect(runtime.camera).toEqual({ x: 0, y: 0 });
    const frame = renderLevelRuntime(runtime);
    expect(frame.width).toBe(16);
    expect(frame.height).toBe(16);
    expect(pixel(frame, 0, 0)).toEqual([255, 0, 0, 255]);
  });

  it("API коллизий: сетка, пиксели, прямоугольники и раздельное движение", () => {
    const level = demoLevel();
    expect(isSolidLevelTile(level, 0, 0)).toBe(true);
    expect(isSolidLevelTile(level, 1, 0)).toBe(true);
    expect(isSolidLevelTile(level, 2, 0)).toBe(false);
    expect(isSolidLevelTile(level, 1, 1)).toBe(true);
    expect(isSolidLevelTile(level, -1, 0)).toBe(false);
    expect(isSolidLevelTile(level, 10, 10)).toBe(false);
    expect(isSolidLevelPixel(level, 3, 3)).toBe(true);
    expect(isSolidLevelPixel(level, 17, 3)).toBe(false);
    expect(levelRectCollides(level, { x: 0, y: 0, width: 8, height: 8 })).toBe(true);
    expect(levelRectCollides(level, { x: 16, y: 0, width: 16, height: 24 })).toBe(false);
    expect(levelRectCollides(level, { x: 0, y: 0, width: 0, height: 8 })).toBe(false);

    // Упор в стену слева: колонки 2-3 свободны, колонка 1 — твёрдая.
    const blocked = moveLevelRect(level, { x: 16, y: 8, width: 4, height: 4 }, -16, 0);
    expect(blocked).toEqual({ x: 16, y: 8, hitX: true, hitY: false });
    // Свободное движение вниз и вправо.
    const free = moveLevelRect(level, { x: 16, y: 0, width: 4, height: 4 }, 8, 8);
    expect(free).toEqual({ x: 24, y: 8, hitX: false, hitY: false });
    // Без карты коллизий движение свободно.
    const noCollision = parseLevel({ ...level, collision: undefined });
    expect(moveLevelRect(noCollision, { x: 0, y: 0, width: 4, height: 4 }, 100, 50)).toEqual({
      x: 100,
      y: 50,
      hitX: false,
      hitY: false,
    });
  });
});

describe("Этап 7.3: экспорт уровней в Remake Pack", () => {
  let ws: ReturnType<typeof makeTmpWorkspace>;

  beforeEach(() => {
    ws = makeTmpWorkspace();
  });

  afterEach(() => {
    ws.cleanup();
  });

  it("копирует уровень, создаёт level-сцену, палитру и проверяет ссылки", async () => {
    const gameRoot = path.join(ws.root, "extracted", "dune");
    const levelsDir = path.join(gameRoot, "levels");
    fs.mkdirSync(levelsDir, { recursive: true });
    fs.mkdirSync(path.join(gameRoot, "graphics"), { recursive: true });
    fs.mkdirSync(path.join(ws.root, "games-configs"), { recursive: true });

    const built = buildLevelFromConfig(buildTestRom(), "demo", demoConfig(), {
      previewViewport: { width: 32, height: 24 },
    });
    fs.writeFileSync(path.join(levelsDir, "demo.json"), JSON.stringify(built.metadata, null, 2));
    fs.writeFileSync(
      path.join(levelsDir, "demo.png"),
      PNG.sync.write(
        (() => {
          const png = new PNG({ width: 32, height: 24 });
          png.data.set(built.frame!.data);
          return png;
        })(),
      ),
    );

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
        sound: {
          status: "ok",
          tracks: [{ key: "mainTheme", midiPath: "extracted/dune/sounds/main_theme.mid" }],
        },
        logic: { status: "ok", functions: [] },
        assets: [],
        warnings: [],
      }),
    );
    fs.mkdirSync(path.join(gameRoot, "sounds"), { recursive: true });
    fs.writeFileSync(path.join(gameRoot, "sounds", "main_theme.mid"), Buffer.from("MThd", "ascii"));
    fs.writeFileSync(
      path.join(ws.root, "games-configs", "dune.json"),
      JSON.stringify({
        id: "dune",
        name: "Dune",
        romFile: "dune/game.gen",
        soundDriver: "GEMS",
        knownCompression: ["dune-lzss"],
        levels: {
          demo: {
            sceneId: "mission",
            title: "Mission 1",
            music: "mainTheme",
            tiles: { address: "0x4000", format: "none", count: 12 },
            paletteSegments: [{ address: "0x5000", paletteCount: 2 }],
            layers: [
              { id: "background", plane: { address: "0x6000", format: "none", width: 4, height: 3 } },
            ],
          },
          missing: {
            tiles: { address: "0x4000", format: "none", count: 12 },
            paletteSegments: [{ address: "0x5000", paletteCount: 2 }],
            layers: [
              { id: "background", plane: { address: "0x6000", format: "none", width: 4, height: 3 } },
            ],
          },
        },
      }),
    );

    const result = await exportRemakePack({ workspaceRoot: ws.root, game: "dune" });
    expect(result.pack.levels).toEqual([
      {
        id: "demo",
        sceneId: "mission",
        title: "Mission 1",
        width: 32,
        height: 24,
        asset: "assets/levels/demo.json",
      },
    ]);
    const scene = result.pack.scenes.find((candidate) => candidate.id === "mission");
    expect(scene).toMatchObject({
      id: "mission",
      kind: "level",
      title: "Mission 1",
      levelId: "demo",
      paletteId: "level_demo",
      music: "mainTheme",
    });
    expect(scene?.background).toBeUndefined();
    const levelPalette = result.pack.palettes.find((palette) => palette.id === "level_demo");
    expect(levelPalette?.lines[0][1]).toBe("#FF0000");
    expect(result.pack.assets.map((asset) => `${asset.kind}:${asset.path}`)).toEqual(
      expect.arrayContaining([
        "level:assets/levels/demo.json",
        "level:assets/levels/demo.png",
      ]),
    );
    expect(result.warnings.join("\n")).toMatch(/levels 'missing': level metadata not found/);
    expect(validateRemakePack(result.pack).success).toBe(true);

    const packText = fs.readFileSync(result.absolutePackPath, "utf-8");
    expect(packText).not.toContain("romPath");
    // Ассет уровня скопирован в пак и валиден.
    const copiedLevel = parseLevelJson(
      fs.readFileSync(path.join(ws.root, "extracted", "dune", "remake", "assets", "levels", "demo.json"), "utf-8"),
    );
    expect(copiedLevel.id).toBe("demo");
  });
});
