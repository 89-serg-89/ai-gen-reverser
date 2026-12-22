// Этап 7.3: извлечение тайловых уровней Genesis (plane-тайлмапы, метатайлы,
// коллизии, палитровые циклы, HUD/шрифты) в JSON-ассет уровня.
// Node-only модуль (ROM-декодеры); браузерный рантайм использует схему из remake-pack.ts.

import type {
  GraphicDataFormat,
  LevelConfig,
  LevelHudConfig,
  LevelLayerConfig,
  LevelMetatileConfig,
  PlaneConfig,
} from "@ai-gen-reverser/contracts/types.js";
import {
  TILE_BYTES,
  bytesToWords,
  decodeDuneLzss,
  decodeDunePlaneStream,
  decodeEnigma,
  decodeKosinski,
  decodeNemesis,
  parseAddress,
  rgbToHex,
} from "./gfx.js";
import { decodeSpriteTiles, readPaletteLinesFromRom } from "./sprites.js";
import {
  levelSchema,
  parseLevel,
  type LevelAsset,
  type LevelCollision,
  type LevelLayer,
  type PaletteCycle,
} from "@ai-gen-reverser/contracts/remake-pack.js";
import { renderLevelFrame, type LevelFrame } from "@ai-gen-reverser/runtime/remake/level-renderer.js";

export const LEVEL_SCHEMA_VERSION = 1 as const;
const FORMATS: GraphicDataFormat[] = [
  "none",
  "dune-lzss",
  "dune-lzss-list",
  "kosinski",
  "nemesis",
  "enigma",
];

function resolveFormat(format: unknown, label: string): GraphicDataFormat {
  const value = format === undefined ? "none" : format;
  if (typeof value !== "string" || !FORMATS.includes(value as GraphicDataFormat)) {
    throw new Error(`${label}.format is unsupported: ${String(format)}`);
  }
  return value as GraphicDataFormat;
}

function decodeWordStream(
  rom: Buffer,
  addressValue: string | number,
  formatValue: unknown,
  label: string,
): number[] {
  const address = parseAddress(addressValue, `${label}.address`);
  const format = resolveFormat(formatValue, label);
  if (address < 0 || address >= rom.length) {
    throw new Error(`${label}.address out of bounds: 0x${address.toString(16)}`);
  }
  let bytes: Buffer;
  if (format === "dune-lzss") bytes = decodeDuneLzss(rom, address);
  else if (format === "dune-lzss-list") bytes = decodeDunePlaneStream(rom, address).data;
  else if (format === "kosinski") bytes = decodeKosinski(rom, address);
  else if (format === "nemesis") bytes = decodeNemesis(rom, address);
  else if (format === "enigma") bytes = decodeEnigma(rom, address);
  else throw new Error(`${label}: raw format requires explicit size`);
  return bytesToWords(bytes);
}

export interface DecodedPlane {
  words: number[];
  width: number;
  height: number;
}

/** Декодирует plane-тайлмап (слова tilemap) из ROM по формату и размерам. */
export function decodePlaneWords(rom: Buffer, plane: PlaneConfig, label: string): DecodedPlane {
  const width = Number(plane.width);
  if (!Number.isInteger(width) || width < 1 || width > 512) {
    throw new Error(`${label}.width must be an integer in 1..512`);
  }
  const heightArg = plane.height === undefined ? undefined : Number(plane.height);
  if (heightArg !== undefined && (!Number.isInteger(heightArg) || heightArg < 1 || heightArg > 512)) {
    throw new Error(`${label}.height must be an integer in 1..512`);
  }
  const address = parseAddress(plane.address, `${label}.address`);
  const format = resolveFormat(plane.format, label);
  if (address < 0 || address >= rom.length) {
    throw new Error(`${label}.address out of bounds: 0x${address.toString(16)}`);
  }
  let bytes: Buffer;
  if (format === "none") {
    if (heightArg === undefined) throw new Error(`${label}.height is required for raw plane data`);
    const byteLength = width * heightArg * 2;
    if (address + byteLength > rom.length) throw new Error(`${label} raw plane data out of bounds`);
    bytes = rom.subarray(address, address + byteLength);
  } else {
    if (format === "dune-lzss") bytes = decodeDuneLzss(rom, address);
    else if (format === "dune-lzss-list") bytes = decodeDunePlaneStream(rom, address).data;
    else if (format === "kosinski") bytes = decodeKosinski(rom, address);
    else if (format === "nemesis") bytes = decodeNemesis(rom, address);
    else bytes = decodeEnigma(rom, address);
  }
  const words = bytesToWords(bytes);
  let height: number;
  if (heightArg !== undefined) {
    if (words.length < width * heightArg) {
      throw new Error(
        `${label} data is shorter than width*height (${words.length} words, expected ${width * heightArg})`,
      );
    }
    height = heightArg;
  } else {
    if (words.length === 0) throw new Error(`${label} has no data`);
    if (words.length % width !== 0) {
      throw new Error(
        `${label} auto-height is ambiguous: ${words.length} words is not a multiple of width ${width}`,
      );
    }
    height = words.length / width;
    if (height > 512) throw new Error(`${label} auto-height ${height} exceeds 512`);
  }
  return { words: words.slice(0, width * height), width, height };
}

function decodeMetatiles(
  rom: Buffer,
  metatiles: LevelMetatileConfig,
  label: string,
): { widthTiles: number; heightTiles: number; count: number; words: number[] } {
  const widthTiles = Number(metatiles.widthTiles);
  const heightTiles = Number(metatiles.heightTiles);
  if (!Number.isInteger(widthTiles) || widthTiles < 1 || widthTiles > 8) {
    throw new Error(`${label}.widthTiles must be an integer in 1..8`);
  }
  if (!Number.isInteger(heightTiles) || heightTiles < 1 || heightTiles > 8) {
    throw new Error(`${label}.heightTiles must be an integer in 1..8`);
  }
  const perMetatile = widthTiles * heightTiles;
  let words: number[];
  if ((metatiles.format ?? "none") === "none") {
    const address = parseAddress(metatiles.address, `${label}.address`);
    let count = metatiles.count === undefined ? undefined : Number(metatiles.count);
    if (count === undefined) throw new Error(`${label}.count is required for raw metatile data`);
    if (!Number.isInteger(count) || count < 1) {
      throw new Error(`${label}.count must be a positive integer`);
    }
    const byteLength = count * perMetatile * 2;
    if (address < 0 || address + byteLength > rom.length) {
      throw new Error(`${label} raw metatile data out of bounds`);
    }
    words = bytesToWords(rom.subarray(address, address + byteLength));
    return { widthTiles, heightTiles, count, words };
  }
  words = decodeWordStream(rom, metatiles.address, metatiles.format, label);
  const available = Math.floor(words.length / perMetatile);
  const count = metatiles.count === undefined ? available : Number(metatiles.count);
  if (!Number.isInteger(count) || count < 1) {
    throw new Error(`${label}.count must be a positive integer`);
  }
  if (available < count) {
    throw new Error(`${label}: metatile stream has ${available} metatile(s), expected ${count}`);
  }
  return { widthTiles, heightTiles, count, words: words.slice(0, count * perMetatile) };
}

function buildLayer(rom: Buffer, name: string, config: LevelLayerConfig, index: number): LevelLayer {
  const label = `level '${name}' layers[${index}] (${config.id})`;
  const plane = decodePlaneWords(rom, config.plane, `${label}.plane`);
  let width = plane.width;
  let height = plane.height;
  let words = plane.words;
  let offsetX = config.plane.offsetX ?? 0;
  let offsetY = config.plane.offsetY ?? 0;
  if (!Number.isInteger(offsetX) || !Number.isInteger(offsetY)) {
    throw new Error(`${label}.plane offsets must be integers`);
  }
  if (config.metatiles) {
    const metatiles = decodeMetatiles(rom, config.metatiles, `${label}.metatiles`);
    const expanded = new Array<number>(width * metatiles.widthTiles * height * metatiles.heightTiles);
    const expandedWidth = width * metatiles.widthTiles;
    for (let cellY = 0; cellY < height; cellY++) {
      for (let cellX = 0; cellX < width; cellX++) {
        const cellWord = words[cellY * width + cellX] ?? 0;
        const metaIndex = cellWord & 0x07ff;
        if (metaIndex >= metatiles.count) {
          throw new Error(
            `${label}: metatile index ${metaIndex} at cell (${cellX}, ${cellY}) out of bounds (count ${metatiles.count})`,
          );
        }
        for (let my = 0; my < metatiles.heightTiles; my++) {
          for (let mx = 0; mx < metatiles.widthTiles; mx++) {
            const tileWord = metatiles.words[metaIndex * metatiles.widthTiles * metatiles.heightTiles + my * metatiles.widthTiles + mx];
            expanded[(cellY * metatiles.heightTiles + my) * expandedWidth + cellX * metatiles.widthTiles + mx] = tileWord;
          }
        }
      }
    }
    width = expandedWidth;
    height = height * metatiles.heightTiles;
    words = expanded;
    offsetX *= metatiles.widthTiles;
    offsetY *= metatiles.heightTiles;
  }
  const scroll = config.scroll ?? {};
  const factorX = scroll.factorX ?? 1;
  const factorY = scroll.factorY ?? 1;
  const autoX = scroll.autoX ?? 0;
  const autoY = scroll.autoY ?? 0;
  if (!Number.isFinite(factorX) || !Number.isFinite(factorY)) {
    throw new Error(`${label}.scroll factors must be finite numbers`);
  }
  if (!Number.isFinite(autoX) || !Number.isFinite(autoY)) {
    throw new Error(`${label}.scroll auto speeds must be finite numbers`);
  }
  return {
    id: config.id,
    role: config.role ?? "background",
    width,
    height,
    words,
    offsetX,
    offsetY,
    ...(config.plane.tileBase !== undefined ? { tileBase: config.plane.tileBase } : {}),
    transparentColor0: config.plane.transparentColor0 === true,
    skipZeroCells: false,
    scroll: {
      factorX,
      factorY,
      autoX,
      autoY,
      wrapX: scroll.wrapX !== false,
      wrapY: scroll.wrapY === true,
    },
  };
}

function buildHudLayer(config: LevelHudConfig, tileCount: number, levelName: string): LevelLayer {
  const label = `level '${levelName}' hud`;
  const width = config.widthTiles ?? 40;
  const height = config.heightTiles ?? 28;
  if (!Number.isInteger(width) || width < 1 || width > 128 || !Number.isInteger(height) || height < 1 || height > 128) {
    throw new Error(`${label}: widthTiles/heightTiles must be integers in 1..128`);
  }
  const font = config.font;
  const firstChar = font.firstChar ?? 32;
  if (!Number.isInteger(firstChar) || firstChar < 0 || firstChar > 0xffff) {
    throw new Error(`${label}.font.firstChar must be an integer in 0..65535`);
  }
  const advanceTiles = font.advanceTiles ?? 1;
  const lineHeightTiles = font.lineHeightTiles ?? 1;
  if (!Number.isInteger(advanceTiles) || advanceTiles < 1 || !Number.isInteger(lineHeightTiles) || lineHeightTiles < 1) {
    throw new Error(`${label}.font: advanceTiles/lineHeightTiles must be positive integers`);
  }
  if (!Array.isArray(font.table) && font.tileOffset === undefined) {
    throw new Error(`${label}.font: either table or tileOffset is required`);
  }
  if (font.table && !font.table.every((entry) => entry === null || (Number.isInteger(entry) && entry >= 0))) {
    throw new Error(`${label}.font.table entries must be non-negative integers or null`);
  }
  const words = new Array<number>(width * height).fill(0);
  const texts = config.texts ?? [];
  for (let textIndex = 0; textIndex < texts.length; textIndex++) {
    const entry = texts[textIndex];
    if (
      !Number.isInteger(entry.x) ||
      !Number.isInteger(entry.y) ||
      entry.x < 0 ||
      entry.y < 0
    ) {
      throw new Error(`${label}.texts[${textIndex}]: x/y must be non-negative integers`);
    }
    const paletteLine = entry.paletteLine ?? 0;
    if (!Number.isInteger(paletteLine) || paletteLine < 0 || paletteLine > 3) {
      throw new Error(`${label}.texts[${textIndex}].paletteLine must be an integer in 0..3`);
    }
    let cursorX = entry.x;
    let cursorY = entry.y;
    for (const char of entry.text) {
      if (char === "\n") {
        cursorX = entry.x;
        cursorY += lineHeightTiles;
        continue;
      }
      const code = char.charCodeAt(0);
      let glyph: number | null;
      if (font.table) {
        const tableIndex = code - firstChar;
        if (tableIndex < 0 || tableIndex >= font.table.length) {
          throw new Error(
            `${label}.texts[${textIndex}]: character '${char}' (code ${code}) is outside font.table range`,
          );
        }
        glyph = font.table[tableIndex];
      } else {
        glyph = (font.tileOffset ?? 0) + (code - firstChar);
      }
      if (glyph !== null && code !== 0x20) {
        if (glyph < 0 || glyph >= tileCount) {
          throw new Error(
            `${label}.texts[${textIndex}]: glyph tile ${glyph} for '${char}' is out of bounds (tileCount ${tileCount})`,
          );
        }
        if (cursorX >= width || cursorY >= height) {
          throw new Error(`${label}.texts[${textIndex}]: text exceeds HUD layer ${width}x${height} at (${cursorX}, ${cursorY})`);
        }
        words[cursorY * width + cursorX] = (glyph & 0x07ff) | ((paletteLine & 3) << 13);
      }
      cursorX += advanceTiles;
    }
  }
  return {
    id: config.id ?? "hud",
    role: "hud",
    width,
    height,
    words,
    offsetX: 0,
    offsetY: 0,
    transparentColor0: false,
    skipZeroCells: true,
    scroll: { factorX: 0, factorY: 0, autoX: 0, autoY: 0, wrapX: false, wrapY: false },
  };
}

function buildCollision(
  config: LevelConfig,
  layers: LevelLayer[],
  levelName: string,
): LevelCollision | undefined {
  if (!config.collision) return undefined;
  const label = `level '${levelName}' collision`;
  const solidTiles = config.collision.solidTiles;
  const solidSet =
    solidTiles === undefined ? null : new Set(solidTiles.map((tile, index) => Number(tile)));
  if (solidSet && [...solidSet].some((tile) => !Number.isInteger(tile) || tile < 0 || tile > 0x7ff)) {
    throw new Error(`${label}.solidTiles must contain integers in 0..2047`);
  }
  const source =
    config.collision.layer !== undefined
      ? layers.find((layer) => layer.id === config.collision!.layer)
      : layers.find((layer) => layer.role !== "hud");
  if (!source) {
    throw new Error(
      config.collision.layer !== undefined
        ? `${label}: layer '${config.collision.layer}' not found`
        : `${label}: no non-HUD layer available for collision map`,
    );
  }
  const treatEmptyAsSolid = config.collision.treatEmptyAsSolid === true;
  const solid: boolean[] = [];
  for (let i = 0; i < source.width * source.height; i++) {
    const word = source.words[i] ?? 0;
    const empty = word === 0;
    let solidCell: boolean;
    if (empty) {
      solidCell = treatEmptyAsSolid && (solidSet === null || solidSet.has(0));
    } else {
      let tileIndex = word & 0x07ff;
      if (source.tileBase !== undefined) {
        if (tileIndex < source.tileBase) {
          throw new Error(
            `${label}: tile index ${tileIndex} is below tileBase ${source.tileBase} at cell (${i % source.width}, ${Math.floor(i / source.width)})`,
          );
        }
        tileIndex -= source.tileBase;
      }
      solidCell = solidSet === null ? true : solidSet.has(tileIndex);
    }
    solid.push(solidCell);
  }
  return {
    width: source.width,
    height: source.height,
    tileWidth: 8,
    tileHeight: 8,
    solid,
  };
}

function buildPaletteCycles(config: LevelConfig, paletteLineCount: number, levelName: string): PaletteCycle[] {
  const cycles = config.paletteCycles ?? [];
  return cycles.map((cycle, index) => {
    const label = `level '${levelName}' paletteCycles[${index}]`;
    const paletteLine = Number(cycle.paletteLine);
    const start = Number(cycle.start);
    const end = Number(cycle.end);
    const speedMs = cycle.speedMs ?? 100;
    if (!Number.isInteger(paletteLine) || paletteLine < 0 || paletteLine >= paletteLineCount) {
      throw new Error(`${label}.paletteLine must be in 0..${paletteLineCount - 1}`);
    }
    if (!Number.isInteger(start) || start < 1 || start > 15 || !Number.isInteger(end) || end < 1 || end > 15) {
      throw new Error(`${label}: start/end must be integers in 1..15`);
    }
    if (start > end) throw new Error(`${label}: start must be <= end`);
    if (!Number.isFinite(speedMs) || speedMs <= 0) {
      throw new Error(`${label}.speedMs must be a positive number`);
    }
    return { paletteLine, start, end, speedMs, reverse: cycle.reverse === true };
  });
}

export interface BuildLevelOptions {
  /** Размер превью-кадра в пикселях (по умолчанию 320x224). */
  previewViewport?: { width: number; height: number };
  /** Не рендерить превью-кадр (например, если он не нужен). */
  skipPreview?: boolean;
}

export interface BuiltLevel {
  metadata: LevelAsset;
  /** Превью-кадр (стартовая камера, timeMs = 0), если не skipPreview. */
  frame?: LevelFrame;
}

/** Полный цикл извлечения уровня по конфигу и ROM. */
export function buildLevelFromConfig(
  rom: Buffer,
  levelName: string,
  config: LevelConfig,
  options: BuildLevelOptions = {},
): BuiltLevel {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(levelName)) {
    throw new Error(`Invalid level name: '${levelName}'`);
  }
  const tiles = decodeSpriteTiles(rom, config.tiles, `level '${levelName}' tiles`);
  const tileCount = Math.floor(tiles.length / TILE_BYTES);
  if (tileCount < 1) throw new Error(`level '${levelName}': no tiles decoded`);
  if (tileCount > 4096) throw new Error(`level '${levelName}': tileCount ${tileCount} exceeds 4096`);
  const paletteRgb = readPaletteLinesFromRom(
    rom,
    config.paletteSegments,
    `level '${levelName}' paletteSegments`,
  );
  if (paletteRgb.length > 4) {
    throw new Error(`level '${levelName}': palette has ${paletteRgb.length} lines (max 4)`);
  }
  const paletteLines = paletteRgb.map((line) => line.map((rgb) => rgbToHex(rgb)));

  if (!Array.isArray(config.layers) || config.layers.length === 0) {
    throw new Error(`level '${levelName}': layers must be a non-empty array`);
  }
  const layers = config.layers.map((layer, index) => buildLayer(rom, levelName, layer, index));
  const ids = new Set<string>();
  for (const layer of layers) {
    if (ids.has(layer.id)) throw new Error(`level '${levelName}': duplicate layer id '${layer.id}'`);
    ids.add(layer.id);
  }
  if (config.hud) {
    if (ids.has(config.hud.id ?? "hud")) {
      throw new Error(`level '${levelName}': duplicate layer id '${config.hud.id ?? "hud"}'`);
    }
    const hudLayer = buildHudLayer(config.hud, tileCount, levelName);
    layers.push(hudLayer);
  }

  const worldLayers = layers.filter((layer) => layer.role !== "hud");
  const sizeSource = worldLayers.length > 0 ? worldLayers : layers;
  const widthTiles = Math.max(...sizeSource.map((layer) => layer.width));
  const heightTiles = Math.max(...sizeSource.map((layer) => layer.height));
  if (widthTiles < 1 || heightTiles < 1) {
    throw new Error(`level '${levelName}': level dimensions are empty`);
  }
  const collision = buildCollision(config, layers, levelName);
  const paletteCycles = buildPaletteCycles(config, paletteLines.length, levelName);

  let spawn: { x: number; y: number } | undefined;
  if (config.spawn !== undefined) {
    if (
      !Number.isInteger(config.spawn.x) ||
      !Number.isInteger(config.spawn.y) ||
      config.spawn.x < 0 ||
      config.spawn.y < 0
    ) {
      throw new Error(`level '${levelName}'.spawn: x/y must be non-negative integers`);
    }
    spawn = { x: config.spawn.x, y: config.spawn.y };
  }

  const metadata = parseLevel({
    schemaVersion: LEVEL_SCHEMA_VERSION,
    id: levelName,
    ...(config.title ? { title: config.title } : {}),
    widthTiles,
    heightTiles,
    tileWidth: 8,
    tileHeight: 8,
    tileCount,
    tilesBase64: tiles.toString("base64"),
    paletteLines,
    layers,
    ...(collision ? { collision } : {}),
    paletteCycles,
    ...(spawn ? { spawn } : {}),
  });

  if (options.skipPreview) return { metadata };
  const viewport = options.previewViewport ?? { width: 320, height: 224 };
  const frame = renderLevelFrame(metadata, {
    viewport,
    camera: metadata.spawn ?? { x: 0, y: 0 },
    timeMs: 0,
  });
  return { metadata, frame };
}

export { levelSchema };
