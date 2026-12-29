// Этап 16.3: графика и уровни ремейка — контракты тайлсетов/метатайлов, извлечение
// уровня/спрайтов из VDP-снимка, редакторы тайла/палитры/спрайта и видимость правок
// в собранном Remake Pack (Base + Project).

import { afterEach, describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { createHash } from "node:crypto";
import { PNG } from "pngjs";
import {
  parseTilesetAsset,
  parseTilesetManifestJson,
  validateRemakeGraphicsConfig,
  validateTilesetManifest,
} from "@ai-gen-reverser/contracts/remake-graphics.js";
import {
  parseLevel,
  parseRemakePack,
  type LevelAsset,
} from "@ai-gen-reverser/contracts/remake-pack.js";
import { buildBasePackFromRemakePack } from "@ai-gen-reverser/contracts/base-pack.js";
import { renderLevelFrame } from "@ai-gen-reverser/runtime/remake/level-renderer.js";
import { GameRuntime } from "@ai-gen-reverser/runtime/remake/game-runtime.js";
import {
  buildVdpLevelFromSnapshot,
  buildVdpSpriteFromSnapshot,
  extractMetatilesFromPlane,
  extractRemakeGraphics,
} from "@ai-gen-reverser/extractor/core/remake-graphics.js";
import { assembleRemakePack } from "@ai-gen-reverser/builder/remake-assemble.js";
import { exportRemakePack } from "@ai-gen-reverser/builder/remake-export.js";
import { applyStudioEdit } from "@ai-gen-reverser/studio/studio-edit.js";
import { openStudioProject } from "@ai-gen-reverser/studio/project-session.js";
import { buildSyntheticRemakeFixture } from "./helpers/remake-fixture.js";
import { DUNE_PATH, makeTmpWorkspace } from "./helpers/fixture-rom.js";
import {
  setupSyntheticWorkspace,
  writeExtracted,
} from "./helpers/synthetic-remake-workspace.js";

let ws: ReturnType<typeof makeTmpWorkspace> | null = null;

afterEach(() => {
  ws?.cleanup();
  ws = null;
});

function makeCram(colorsByLine: string[][]): Buffer {
  const cram = Buffer.alloc(128);
  for (let line = 0; line < 4; line++) {
    for (let index = 0; index < 16; index++) {
      const hex = colorsByLine[line]?.[index] ?? "#000000";
      const r = Number.parseInt(hex.slice(1, 3), 16) >> 4;
      const g = Number.parseInt(hex.slice(3, 5), 16) >> 4;
      const b = Number.parseInt(hex.slice(5, 7), 16) >> 4;
      const value = ((b & 7) << 6) | ((g & 7) << 3) | (r & 7);
      cram.writeUInt16BE(value, (line * 16 + index) * 2);
    }
  }
  return cram;
}

/** Синтетический снимок VDP: тайл 1 — сплошной цвет 1, plane A/B, SAT-запись 0. */
function makeVdpSnapshot(): { vram: Buffer; cram: Buffer } {
  const vram = Buffer.alloc(0x10000);
  // Тайл 1: 8 строк по 4 байта, каждый байт 0x11 (два пикселя цвета 1).
  for (let i = 0; i < 32; i++) vram[32 + i] = 0x11;
  // Plane A (0xC000): видимая область offsetX=2, строка 1, колонка 3 (глобально x=5)
  vram.writeUInt16BE(0x0001, 0xc000 + (1 * 64 + 5) * 2);
  // Plane B (0xE000): слово 0 в ячейке (2,1) — прозрачно; тайл 1 в (4,1)
  vram.writeUInt16BE(0x0001, 0xe000 + (1 * 64 + 6) * 2);
  // SAT по адресу 0xF000: запись 0 — 2x2 тайла с тайла 1, палитра 1.
  vram.writeUInt16BE(0x0080, 0xf000); // Y raw 128 -> 0
  vram.writeUInt16BE(0x0500, 0xf002); // size byte 0x05: 2x2, link 0
  vram.writeUInt16BE((1 << 13) | 1, 0xf004); // paletteLine 1, tile 1
  vram.writeUInt16BE(0x0080, 0xf006); // X raw 128 -> 0
  const palette = ["#000000", "#FF0000", "#00FF00", "#0000FF", ...Array.from({ length: 12 }, () => "#FFFFFF")];
  const cram = makeCram([palette, palette, palette, palette]);
  return { vram, cram };
}

describe("этап 16.3: контракты графики и тайлсетов", () => {
  it("валидирует конфиг remake.graphics и отклоняет некорректные слои/спрайты", () => {
    const config = validateRemakeGraphicsConfig({
      levels: {
        mission: {
          source: "vdp",
          frame: 100,
          tiles: { tileStart: 0, tileCount: 4 },
          paletteLines: [0, 1],
          layers: [{ id: "terrain", plane: "a", width: 64, height: 32, offsetX: 16 }],
        },
      },
      sprites: {
        unit: { source: "vdp", frame: 100, frames: [{ id: "idle", satIndex: 0 }] },
      },
    });
    expect(config.levels?.mission?.region).toBe("ntsc");
    expect(config.levels?.mission?.layers[0]?.role).toBe("background");
    expect(() =>
      validateRemakeGraphicsConfig({
        levels: {
          mission: {
            source: "vdp",
            frame: 100,
            tiles: { tileCount: 4 },
            paletteLines: [0],
            layers: [{ id: "l", plane: "c", width: 64, height: 32 }],
          },
        },
      }),
    ).toThrow();
    expect(() =>
      validateRemakeGraphicsConfig({
        sprites: { unit: { source: "vdp", frame: 100, frames: [{ id: "idle" }] } },
      }),
    ).toThrow(/satIndex or explicit tile/);
    expect(() =>
      validateRemakeGraphicsConfig({
        sprites: {
          unit: {
            source: "vdp",
            frame: 100,
            frames: [{ id: "idle", satIndex: 0 }],
            animations: { run: { frames: [{ frame: "missing" }] } },
          },
        },
      }),
    ).toThrow(/not declared/);
  });

  it("проверяет JSON-ассет тайлсета (длина base64, метатайлы) и манифест", () => {
    const tiles = Buffer.alloc(64, 0);
    const asset = parseTilesetAsset({
      schemaVersion: 1,
      id: "mission",
      tileCount: 2,
      tilesBase64: tiles.toString("base64"),
      paletteLines: [["#000000", "#FFFFFF"]],
      metatiles: { widthTiles: 2, heightTiles: 2, count: 1, words: [1, 1, 1, 1] },
    });
    expect(asset.metatiles?.count).toBe(1);
    expect(() =>
      parseTilesetAsset({
        schemaVersion: 1,
        id: "mission",
        tileCount: 2,
        tilesBase64: Buffer.alloc(32).toString("base64"),
        paletteLines: [["#000000"]],
      }),
    ).toThrow(/tilesBase64/);
    expect(() =>
      parseTilesetAsset({
        schemaVersion: 1,
        id: "mission",
        tileCount: 1,
        tilesBase64: Buffer.alloc(32).toString("base64"),
        paletteLines: [["#000000"]],
        metatiles: { widthTiles: 2, heightTiles: 2, count: 2, words: [1, 1, 1, 1] },
      }),
    ).toThrow(/metatiles words length/);
    const manifest = validateTilesetManifest({
      schemaVersion: 1,
      format: "tilesets",
      game: "dune",
      tilesets: [
        {
          id: "mission",
          asset: "graphics/tilesets/mission.json",
          tileWidth: 8,
          tileHeight: 8,
          tileCount: 2,
          hasMetatiles: true,
          sha256: "a".repeat(64),
        },
      ],
      warnings: [],
    });
    expect(manifest.tilesets).toHaveLength(1);
    expect(() =>
      parseTilesetManifestJson(
        JSON.stringify({ ...manifest, tilesets: [manifest.tilesets[0], manifest.tilesets[0]] }),
      ),
    ).toThrow(/duplicate tileset id/);
    expect(() =>
      validateTilesetManifest({ ...manifest, tilesets: [{ ...manifest.tilesets[0], asset: "../x.json" }] }),
    ).toThrow(/unsafe tileset asset path/);
  });
});

describe("этап 16.3: сборка уровня/метатайлов/спрайтов из VDP-снимка", () => {
  it("строит LevelAsset + TilesetAsset с метатайлами и превью из VRAM/CRAM", () => {
    const snapshot = makeVdpSnapshot();
    const metatiles = extractMetatilesFromPlane(snapshot.vram, {
      widthTiles: 2,
      heightTiles: 2,
      planeAddress: 0xc000,
      offsetX: 2,
      offsetY: 0,
      width: 4,
      height: 4,
    });
    expect(metatiles.count).toBeGreaterThanOrEqual(2);
    expect(metatiles.words).toContain(1);

    const { level, tileset, previewFrame } = buildVdpLevelFromSnapshot(snapshot, "mission", {
      source: "vdp",
      frame: 1,
      region: "ntsc",
      useScreensInput: false,
      tiles: { tileStart: 0, tileCount: 2 },
      paletteLines: [0],
      layers: [
        {
          id: "terrain",
          role: "background",
          plane: "a",
          width: 64,
          height: 32,
          offsetX: 2,
          offsetY: 0,
          pixelOffsetX: 3,
          pixelOffsetY: 1,
          transparentColor0: false,
          skipZeroCells: false,
          scroll: { factorX: 1, factorY: 1, autoX: 0, autoY: 0, wrapX: false, wrapY: false },
        },
        {
          id: "overlay",
          role: "foreground",
          plane: "b",
          width: 64,
          height: 32,
          offsetX: 2,
          offsetY: 0,
          pixelOffsetX: 3,
          pixelOffsetY: 1,
          transparentColor0: true,
          skipZeroCells: false,
          scroll: { factorX: 1, factorY: 1, autoX: 0, autoY: 0, wrapX: false, wrapY: false },
        },
        {
          id: "hud",
          role: "hud",
          plane: "a",
          width: 64,
          height: 32,
          offsetX: 0,
          offsetY: 0,
          pixelOffsetX: 3,
          pixelOffsetY: 1,
          transparentColor0: false,
          skipZeroCells: true,
          scroll: { factorX: 0, factorY: 0, autoX: 0, autoY: 0, wrapX: false, wrapY: false },
        },
      ],
      metatiles: { widthTiles: 2, heightTiles: 2, plane: "a", offsetX: 2, offsetY: 0, width: 4, height: 4 },
      title: "Mission",
      preview: { width: 320, height: 224 },
    });
    expect(level.id).toBe("mission");
    expect(level.layers[0]?.words[1 * 64 + 5]).toBe(1);
    expect(level.layers[0]).toMatchObject({ pixelOffsetX: 3, pixelOffsetY: 1 });
    expect(level.paletteLines[0]?.[1]).toBe("#EE0000");
    expect(tileset.metatiles?.count).toBe(metatiles.count);
    expect(parseLevel(level).id).toBe("mission");
    // Слой terrain: tile (5,1) при offsetX=2 (16px) + pixelOffset(3,1) -> экран (21..28, 7..14).
    expect(previewFrame).toBeDefined();
    const readPixel = (x: number, y: number) => {
      const offset = (y * previewFrame!.width + x) * 4;
      return [...previewFrame!.data.slice(offset, offset + 4)];
    };
    expect(readPixel(21, 7)).toEqual([238, 0, 0, 255]);
    expect(readPixel(20, 8)).toEqual([0, 0, 0, 255]);
    // HUD-слой тоже учитывает pixelOffset: tile (5,1) при offsetX=0 -> экран (37..44,7..14).
    expect(readPixel(37, 9)).toEqual([238, 0, 0, 255]);
    expect(readPixel(45, 9)).toEqual([0, 0, 0, 255]);
  });

  it.skipIf(!fs.existsSync(DUNE_PATH))(
    "извлекает реальные тайлсет/метатайлы/карту миссии и спрайты Dune из VDP-кадров",
    () => {
      const rom = fs.readFileSync(DUNE_PATH);
      const duneConfig = JSON.parse(
        fs.readFileSync(path.resolve("workspace/games-configs/dune.json"), "utf-8"),
      ) as {
        remake: {
          graphics: unknown;
          sceneSprites?: Array<{ sceneId?: string; sprite: string; animation?: string }>;
          screens?: { region?: "ntsc" | "pal"; events?: Array<{ frame: number; buttons: string[] }> };
        };
        gameplay?: {
          initialState: { entities: Array<{ id?: string; type: string; x: number; y: number }> };
        };
      };
      ws = makeTmpWorkspace();
      const outputRoot = path.join(ws.root, "extracted", "dune");
      const screens = duneConfig.remake.screens;
      const result = extractRemakeGraphics(rom, {
        game: "dune",
        config: duneConfig.remake.graphics,
        outputRoot,
        ...(screens?.events
          ? {
              screensInput: {
                ...(screens.region !== undefined ? { region: screens.region } : {}),
                events: screens.events,
              },
            }
          : {}),
      });
      expect(result.manifest.tilesets).toHaveLength(1);
      expect(result.manifest.tilesets[0]).toMatchObject({ id: "mission1", hasMetatiles: true });
      const tileset = parseTilesetAsset(
        JSON.parse(fs.readFileSync(path.join(outputRoot, "graphics", "tilesets", "mission1.json"), "utf-8")),
      );
      expect(tileset.tileCount).toBe(2048);
      expect(tileset.metatiles?.count).toBeGreaterThan(0);
      const level = parseLevel(
        JSON.parse(fs.readFileSync(path.join(outputRoot, "levels", "mission1.json"), "utf-8")),
      );
      expect(level.layers).toHaveLength(2);
      expect(level.layers[0]).toMatchObject({ pixelOffsetX: 7, pixelOffsetY: 7 });
      expect(level.paletteLines).toHaveLength(4);
      expect(result.spritePaths).toHaveLength(6);
      const sprite = JSON.parse(
        fs.readFileSync(path.join(outputRoot, "graphics", "sprites", "unit_infantry.json"), "utf-8"),
      ) as { frames: Array<{ id: string; width: number; height: number }> };
      expect(sprite.frames[0]).toMatchObject({ id: "idle", width: 16, height: 16 });
      const raider = JSON.parse(
        fs.readFileSync(path.join(outputRoot, "graphics", "sprites", "unit_raider.json"), "utf-8"),
      ) as { frames: Array<{ width: number; height: number }> };
      expect(raider.frames[0]).toMatchObject({ width: 8, height: 8 });
      const digits = JSON.parse(
        fs.readFileSync(path.join(outputRoot, "graphics", "sprites", "hud_digits.json"), "utf-8"),
      ) as { frames: Array<{ id: string; width: number; height: number }> };
      expect(digits.frames.map((frame) => [frame.id, frame.width, frame.height])).toEqual([
        ["left", 16, 8],
        ["right", 32, 8],
      ]);
      expect(
        duneConfig.remake.sceneSprites?.filter((placement) => placement.sceneId === "level_mission1"),
      ).toHaveLength(16);

      // Превью уровня (camera {0,0}) совпадает с эталонным кадром hud.png (локальная проверка).
      const hudPath = path.resolve("workspace/extracted/dune/graphics/screens/hud.png");
      if (fs.existsSync(hudPath)) {
        const preview = PNG.sync.read(
          fs.readFileSync(path.join(outputRoot, "levels", "mission1.png")),
        );
        const hud = PNG.sync.read(fs.readFileSync(hudPath));
        expect(preview.width).toBe(320);
        expect(preview.height).toBe(224);
        let matched = 0;
        for (let index = 0; index < 320 * 224; index++) {
          const offset = index * 4;
          const diff =
            Math.abs(preview.data[offset]! - hud.data[offset]!) +
            Math.abs(preview.data[offset + 1]! - hud.data[offset + 1]!) +
            Math.abs(preview.data[offset + 2]! - hud.data[offset + 2]!);
          if (diff <= 12) matched++;
        }
        expect(matched / (320 * 224)).toBeGreaterThan(0.96);
      }

      // Реальная стартовая камера GameRuntime для Dune — {0,0} (иначе фон сдвинут на 8 px).
      const gameplay = duneConfig.gameplay;
      if (gameplay) {
        const runtime = new GameRuntime({
          game: "dune",
          title: "Dune",
          viewport: { width: 320, height: 224 },
          level,
          levelSceneId: "level_mission1",
          entities: {
            missile: { id: "missile", faction: "player", stats: {} },
            raider: { id: "raider", faction: "enemy", stats: {} },
          },
          initialEntities: gameplay.initialState.entities.map((entity) => ({
            ...(entity.id !== undefined ? { id: entity.id } : {}),
            type: entity.type,
            x: entity.x,
            y: entity.y,
            stats: {},
          })),
          rules: { victory: "defeatEnemies", defeat: ["playerDead"] },
        });
        runtime.startMission();
        expect(runtime.camera).toEqual({ x: 0, y: 0 });
      }
    },
    120_000,
  );

  it("собирает 2x2 SAT-кадр в порядке column-major (tile + col*heightTiles + row)", () => {
    const vram = Buffer.alloc(0x10000);
    const colors: Array<[number, string]> = [
      [1, "#FF0000"],
      [2, "#00FF00"],
      [3, "#0000FF"],
      [4, "#FFFF00"],
    ];
    for (const [index] of colors) {
      for (let i = 0; i < 32; i++) vram[index * 32 + i] = (index << 4) | index;
    }
    // SAT по 0xF800: запись 0 — 2x2 тайла с базового tile 1, палитра 1.
    vram.writeUInt16BE(0x0080, 0xf800);
    vram.writeUInt16BE(0x0500, 0xf802);
    vram.writeUInt16BE((1 << 13) | 1, 0xf804);
    vram.writeUInt16BE(0x0080, 0xf806);
    const basePalette = ["#000000", "#FF0000", "#00FF00", "#0000FF", "#FFFF00", ...Array.from({ length: 11 }, () => "#000000")];
    const cram = makeCram([basePalette, basePalette, basePalette, basePalette]);
    const { atlas, png } = buildVdpSpriteFromSnapshot(
      { vram, cram },
      "quad",
      {
        source: "vdp",
        frame: 1,
        region: "ntsc",
        useScreensInput: false,
        satAddress: "0x0F800",
        frames: [{ id: "idle", satIndex: 0 }],
        atlasWidth: 16,
      },
    );
    expect(atlas.frames[0]).toMatchObject({ width: 16, height: 16 });
    const decoded = PNG.sync.read(png);
    const pixel = (x: number, y: number) => [
      ...decoded.data.slice((y * decoded.width + x) * 4, (y * decoded.width + x) * 4 + 4),
    ];
    expect(pixel(0, 0)).toEqual([238, 0, 0, 255]);
    expect(pixel(0, 8)).toEqual([0, 238, 0, 255]);
    expect(pixel(8, 0)).toEqual([0, 0, 238, 255]);
    expect(pixel(8, 8)).toEqual([238, 238, 0, 255]);
  });

  it("отклоняет hitbox больше кадра спрайта", () => {
    const snapshot = makeVdpSnapshot();
    expect(() =>
      buildVdpSpriteFromSnapshot(snapshot, "unit", {
        source: "vdp",
        frame: 1,
        region: "ntsc",
        useScreensInput: false,
        satAddress: "0x0F000",
        frames: [{ id: "small", tile: 1, widthTiles: 1, heightTiles: 1, paletteLine: 0 }],
        hitbox: { x: 0, y: 0, width: 16, height: 16 },
        atlasWidth: 32,
      }),
    ).toThrow(/hitbox/);
  });

  it("строит спрайт-атлас из SAT: размер кадра, палитра, PNG и анимация", () => {
    const snapshot = makeVdpSnapshot();
    const { atlas, png } = buildVdpSpriteFromSnapshot(snapshot, "unit", {
      source: "vdp",
      frame: 1,
      region: "ntsc",
      useScreensInput: false,
      satAddress: "0x0F000",
      frames: [{ id: "idle", satIndex: 0 }],
      animations: { idle: { loop: true, frames: [{ frame: "idle", durationMs: 120 }] } },
      origin: { x: 4, y: 4 },
      hitbox: { x: 0, y: 0, width: 8, height: 8 },
      atlasWidth: 32,
    });
    expect(atlas.frames).toHaveLength(1);
    expect(atlas.frames[0]).toMatchObject({
      id: "idle",
      x: 0,
      y: 0,
      width: 16,
      height: 16,
      originX: 4,
      originY: 4,
      paletteLine: 1,
    });
    expect(atlas.animations.idle?.frames[0]).toEqual({ frame: "idle", durationMs: 120 });
    const decoded = PNG.sync.read(png);
    expect(decoded.width).toBe(32);
    expect(decoded.height).toBe(16);
    // Палитра SAT = линия 1 = palette[1] = #EE0000 (9-битный Genesis RGB, 7/7 -> 238).
    expect([...decoded.data.slice(0, 4)]).toEqual([238, 0, 0, 255]);
  });
});

describe("этап 16.3: правка тайла/палитры/спрайта видна в собранном паке", () => {
  it("применяет level-tile-pixel/level-palette-color/sprite-frame через Base + Project", () => {
    ws = makeTmpWorkspace();
    const fixture = buildSyntheticRemakeFixture();
    const base = buildBasePackFromRemakePack(fixture.pack);
    const baseDir = path.join(ws.root, "base");
    for (const [relPath, bytes] of fixture.assets) {
      const abs = path.join(baseDir, ...relPath.split("/"));
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, Buffer.from(bytes));
    }
    const previewPack = parseRemakePack(fixture.pack);
    const assets = new Map<string, Buffer>();
    for (const [relPath, bytes] of fixture.assets) assets.set(relPath, Buffer.from(bytes));

    const levelEntry = previewPack.levels.find((entry) => entry.id === "arena")!;
    const levelBefore = parseLevel(JSON.parse(assets.get(levelEntry.asset)!.toString("utf-8")));
    const frameBefore = renderLevelFrame(levelBefore, {
      viewport: { width: 320, height: 224 },
      camera: { x: 0, y: 0 },
      timeMs: 0,
    });

    const pixelEdit = applyStudioEdit({
      base,
      edit: { type: "level-tile-pixel", levelId: "arena", tileIndex: 1, x: 0, y: 0, colorIndex: 2 },
      pack: previewPack,
      assets,
    });
    expect(pixelEdit.layerId).toBe("layer:studio-level");
    let project = pixelEdit.project;

    const paletteEdit = applyStudioEdit({
      base,
      project,
      edit: { type: "level-palette-color", levelId: "arena", line: 0, index: 1, color: "#123456" },
      pack: previewPack,
      assets,
    });
    project = paletteEdit.project;

    const spriteEdit = applyStudioEdit({
      base,
      project,
      edit: {
        type: "sprite-frame",
        spriteId: "missile",
        frameId: "idle0",
        x: 0,
        y: 0,
        width: 8,
        height: 8,
        originX: 4,
        originY: 4,
      },
      pack: previewPack,
      assets,
    });
    project = spriteEdit.project;

    const assembled = assembleRemakePack({ base, project, baseDirAbs: baseDir });
    const levelAsset = parseLevel(
      JSON.parse(assembled.files.get(levelEntry.asset)!.toString("utf-8")),
    );
    expect(levelAsset.paletteLines[0]?.[1]).toBe("#123456");
    const tileBefore = Buffer.from(levelBefore.tilesBase64, "base64");
    const tileAfter = Buffer.from(levelAsset.tilesBase64, "base64");
    expect(tileAfter.equals(tileBefore)).toBe(false);
    // Правка пикселя (tile 1, x=0,y=0): старший nibble первого байта тайла = 2.
    expect(tileAfter[32]! >> 4).toBe(2);
    const frameAfter = renderLevelFrame(levelAsset, {
      viewport: { width: 320, height: 224 },
      camera: { x: 0, y: 0 },
      timeMs: 0,
    });
    expect(Buffer.from(frameAfter.data).equals(Buffer.from(frameBefore.data))).toBe(false);

    const spriteAsset = assembled.pack.sprites.find((sprite) => sprite.id === "missile")!;
    const atlas = JSON.parse(assembled.files.get(spriteAsset.metadata)!.toString("utf-8")) as {
      frames: Array<{ id: string; width: number; height: number }>;
    };
    expect(atlas.frames.find((frame) => frame.id === "idle0")).toMatchObject({ width: 8, height: 8 });
    // Правка ассета пересчитала размер и sha256 ассета в паке.
    const spriteMetaAsset = assembled.pack.assets.find((asset) => asset.path === spriteAsset.metadata)!;
    expect(spriteMetaAsset.bytes).toBe(assembled.files.get(spriteAsset.metadata)!.length);
  });

  it("отклоняет level-tile-pixel вне границ и невалидный уровень при сборке", () => {
    const fixture = buildSyntheticRemakeFixture();
    const base = buildBasePackFromRemakePack(fixture.pack);
    const pack = parseRemakePack(fixture.pack);
    const assets = new Map<string, Buffer>();
    for (const [relPath, bytes] of fixture.assets) assets.set(relPath, Buffer.from(bytes));
    const apply = (edit: Parameters<typeof applyStudioEdit>[0]["edit"]) =>
      applyStudioEdit({ base, edit, pack, assets });

    expect(() =>
      apply({ type: "level-tile-pixel", levelId: "arena", tileIndex: 2, x: 0, y: 0, colorIndex: 1 }),
    ).toThrow(/no tile index/);
    expect(() =>
      apply({ type: "level-tile-pixel", levelId: "arena", tileIndex: 1, x: 8, y: 0, colorIndex: 1 }),
    ).toThrow(/outside tile/);
    expect(() =>
      apply({ type: "level-tile-pixel", levelId: "arena", tileIndex: 1, x: 0, y: 8, colorIndex: 1 }),
    ).toThrow(/outside tile/);
    expect(() =>
      apply({ type: "level-tile-pixel", levelId: "arena", tileIndex: 1, x: 0, y: 0, colorIndex: 16 }),
    ).toThrow();
    expect(() =>
      apply({ type: "level-tile-pixel", levelId: "missing", tileIndex: 0, x: 0, y: 0, colorIndex: 1 }),
    ).toThrow(/Unknown level/);
    const shortAssets = new Map(assets);
    const shortLevel = JSON.parse(shortAssets.get("assets/levels/arena.json")!.toString("utf-8")) as {
      paletteLines: string[][];
    };
    shortLevel.paletteLines = [["#000000", "#FFFFFF"]];
    shortAssets.set("assets/levels/arena.json", Buffer.from(JSON.stringify(shortLevel)));
    expect(() =>
      applyStudioEdit({
        base,
        pack,
        assets: shortAssets,
        edit: { type: "level-tile-pixel", levelId: "arena", tileIndex: 1, x: 0, y: 0, colorIndex: 2 },
      }),
    ).toThrow(/colorIndex 2 is out of range/);

    const valid = apply({ type: "level-tile-pixel", levelId: "arena", tileIndex: 1, x: 0, y: 0, colorIndex: 2 });
    const session = openStudioProject(base, valid.project);
    session.updateLayer("layer:studio-level", {
      changes: [
        {
          id: "change:bad-tiles",
          targetId: "level:arena",
          op: "set",
          path: "tilesBase64",
          value: "not-base64!",
        },
      ],
    } as Parameters<typeof session.updateLayer>[1]);
    ws = makeTmpWorkspace();
    const baseDirReal = path.join(ws.root, "base");
    for (const [relPath, bytes] of fixture.assets) {
      const abs = path.join(baseDirReal, ...relPath.split("/"));
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, Buffer.from(bytes));
    }
    expect(() =>
      assembleRemakePack({ base, project: session.project, baseDirAbs: baseDirReal }),
    ).toThrow();
  });

  it("экспортирует graphics/tilesets в pack.tilesets и предупреждает о битом манифесте", async () => {
    const synthetic = await setupSyntheticWorkspace("dune", { withNative: false });
    ws = synthetic.ws;
    const tiles = Buffer.alloc(64, 0);
    const paletteLines = [["#000000", "#FFFFFF"]];
    const tileset = {
      schemaVersion: 1,
      id: "mission",
      tileWidth: 8,
      tileHeight: 8,
      tileCount: 2,
      tilesBase64: tiles.toString("base64"),
      paletteLines,
      metatiles: { widthTiles: 2, heightTiles: 2, count: 1, words: [1, 1, 1, 1] },
    };
    const tilesetText = `${JSON.stringify(tileset, null, 2)}\n`;
    const sha256 = cryptoHash(tilesetText);
    const manifest = {
      schemaVersion: 1,
      format: "tilesets",
      game: "dune",
      tilesets: [
        {
          id: "mission",
          asset: "graphics/tilesets/mission.json",
          tileWidth: 8,
          tileHeight: 8,
          tileCount: 2,
          hasMetatiles: true,
          sha256,
        },
      ],
      warnings: [],
    };
    writeExtracted(synthetic.ws.root, "dune/graphics/tilesets/mission.json", tilesetText);
    writeExtracted(
      synthetic.ws.root,
      "dune/graphics/tilesets/tilesets.json",
      `${JSON.stringify(manifest, null, 2)}\n`,
    );

    const exported = await exportRemakePack({ workspaceRoot: synthetic.ws.root, game: "dune" });
    expect(exported.pack.tilesets).toEqual([
      {
        id: "mission",
        asset: "assets/tilesets/mission.json",
        tileWidth: 8,
        tileHeight: 8,
        tileCount: 2,
        paletteId: "tileset_mission",
      },
    ]);
    expect(exported.pack.palettes.find((palette) => palette.id === "tileset_mission")?.lines).toEqual(
      paletteLines,
    );
    expect(
      fs.existsSync(path.join(synthetic.ws.root, "extracted", "dune", "remake", "assets", "tilesets", "mission.json")),
    ).toBe(true);

    const reexport = async (
      mutate: (manifest: Record<string, any>, sha256: string) => void,
      assetMutate?: (asset: Record<string, any>) => void,
    ) => {
      const nextAsset = JSON.parse(JSON.stringify(tileset));
      const nextManifest = JSON.parse(JSON.stringify(manifest));
      const text = `${JSON.stringify(assetMutate ? (assetMutate(nextAsset), nextAsset) : nextAsset, null, 2)}\n`;
      const nextSha = cryptoHash(text);
      mutate(nextManifest, nextSha);
      writeExtracted(synthetic.ws.root, "dune/graphics/tilesets/mission.json", text);
      writeExtracted(
        synthetic.ws.root,
        "dune/graphics/tilesets/tilesets.json",
        `${JSON.stringify(nextManifest, null, 2)}\n`,
      );
      return exportRemakePack({ workspaceRoot: synthetic.ws.root, game: "dune" });
    };

    const wrongGame = await reexport((m) => {
      m.game = "other";
    });
    expect(wrongGame.pack.tilesets).toEqual([]);
    expect(wrongGame.pack.warnings.some((w) => w.includes("does not match game"))).toBe(true);

    const badSha = await reexport((m) => {
      m.game = "dune";
      m.tilesets[0].sha256 = "b".repeat(64);
    });
    expect(badSha.pack.tilesets).toEqual([]);
    expect(badSha.pack.warnings.some((w) => w.includes("sha256 mismatch"))).toBe(true);

    const badId = await reexport((m, nextSha) => {
      m.game = "dune";
      m.tilesets[0].sha256 = nextSha;
    }, (a) => {
      a.id = "other";
    });
    expect(badId.pack.tilesets).toEqual([]);
    expect(badId.pack.warnings.some((w) => w.includes("asset id 'other' mismatch"))).toBe(true);

    const badMeta = await reexport((m, nextSha) => {
      m.game = "dune";
      m.tilesets[0].id = "mission";
      m.tilesets[0].hasMetatiles = false;
      m.tilesets[0].sha256 = nextSha;
    });
    expect(badMeta.pack.tilesets).toEqual([]);
    expect(badMeta.pack.warnings.some((w) => w.includes("metadata mismatch"))).toBe(true);

    const unsafe = await reexport((m, nextSha) => {
      m.game = "dune";
      m.tilesets[0].hasMetatiles = true;
      m.tilesets[0].asset = "../escape.json";
      m.tilesets[0].sha256 = nextSha;
    });
    expect(unsafe.pack.tilesets).toEqual([]);
    expect(unsafe.pack.warnings.some((w) => w.includes("invalid tileset manifest"))).toBe(true);
  });
});

function cryptoHash(text: string): string {
  // Локальный SHA-256 через node:crypto без дополнительных импортов верхнего уровня.
  return createHash("sha256").update(text).digest("hex");
}
