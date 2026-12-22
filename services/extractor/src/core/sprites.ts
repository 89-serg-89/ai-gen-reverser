// Этап 7.2: декодирование спрайтов Genesis (SAT), сборка спрайт-атласов PNG + JSON.
// Node-only модуль (pngjs); браузерный рантайм использует только схему из remake-pack.ts.

import { PNG } from "pngjs";
import type {
  GraphicDataFormat,
  PaletteSegmentConfig,
  SpriteAnimationConfig,
  SpriteConfig,
  SpriteEntryDefinitionConfig,
  TileSourceConfig,
} from "@ai-gen-reverser/contracts/types.js";
import {
  PALETTE_SIZE,
  RGB,
  TILE_BYTES,
  TILE_SIZE,
  decodeDuneLzss,
  decodeDuneTileList,
  decodeEnigma,
  decodeKosinski,
  decodeNemesis,
  decodeTileIndices,
  parseAddress,
  parseCramBuffer,
} from "./gfx.js";
import {
  parseSpriteAtlas,
  type SpriteAtlas,
  type SpriteAtlasFrame,
} from "@ai-gen-reverser/contracts/remake-pack.js";

export const SAT_ENTRY_BYTES = 8;
export const SAT_MAX_ENTRIES = 80;
export const SAT_COORDINATE_BIAS = 128;
export const DEFAULT_ATLAS_WIDTH = 256;
export const DEFAULT_FRAME_DURATION_MS = 100;

/** SAT-запись Genesis VDP (8 байт big-endian: Y, size/link, attr, X). */
export interface SatEntry {
  /** Индекс записи в таблице SAT (0..79). */
  index: number;
  link: number;
  /** Экранные координаты верхнего левого угла (raw - 128). */
  x: number;
  y: number;
  widthTiles: number;
  heightTiles: number;
  tileIndex: number;
  paletteLine: number;
  hflip: boolean;
  vflip: boolean;
  priority: boolean;
}

export interface SatParseOptions {
  /** Число записей при followLinks=false (1..80). */
  count?: number;
  /** Идти по link-цепочке от записи 0 (по умолчанию true). */
  followLinks?: boolean;
}

/**
 * Разбирает одну SAT-запись Genesis:
 *  - word 0: Y позиция (9 бит, экранная = raw - 128);
 *  - word 1: старший байт — размер (widthTiles-1 в битах 3..2, heightTiles-1 в битах 1..0),
 *            младший байт — link (7 бит, 0 = конец цепочки);
 *  - word 2: priority (bit 15), palette line (bits 14..13), vflip (12), hflip (11), tile index (10..0);
 *  - word 3: X позиция (9 бит, экранная = raw - 128).
 */
export function parseSatEntry(bytes: Buffer, offset = 0, index = 0): SatEntry {
  if (!Number.isInteger(offset) || offset < 0 || offset + SAT_ENTRY_BYTES > bytes.length) {
    throw new Error(`SAT entry at offset ${offset} is out of bounds`);
  }
  const word0 = bytes.readUInt16BE(offset);
  const word1 = bytes.readUInt16BE(offset + 2);
  const word2 = bytes.readUInt16BE(offset + 4);
  const word3 = bytes.readUInt16BE(offset + 6);
  const rawY = word0 & 0x01ff;
  const rawX = word3 & 0x01ff;
  const size = (word1 >> 8) & 0xff;
  return {
    index,
    link: word1 & 0x7f,
    y: rawY - SAT_COORDINATE_BIAS,
    x: rawX - SAT_COORDINATE_BIAS,
    widthTiles: ((size >> 2) & 0x03) + 1,
    heightTiles: (size & 0x03) + 1,
    tileIndex: word2 & 0x07ff,
    paletteLine: (word2 >> 13) & 0x03,
    hflip: ((word2 >> 11) & 0x01) !== 0,
    vflip: ((word2 >> 12) & 0x01) !== 0,
    priority: ((word2 >> 15) & 0x01) !== 0,
  };
}

/**
 * Разбирает таблицу SAT из ROM/RAM-образа.
 * При followLinks=true (по умолчанию) идёт от записи 0 по link до 0 (конец цепочки),
 * обнаруживает циклы и выход за пределы таблицы.
 */
export function parseSatTable(bytes: Buffer, options: SatParseOptions = {}): SatEntry[] {
  const followLinks = options.followLinks !== false;
  const capacity = Math.min(SAT_MAX_ENTRIES, Math.floor(bytes.length / SAT_ENTRY_BYTES));
  if (capacity === 0) throw new Error("SAT data is empty");

  if (!followLinks) {
    const requested = options.count ?? capacity;
    if (!Number.isInteger(requested) || requested < 1 || requested > SAT_MAX_ENTRIES) {
      throw new Error(`SAT count must be an integer in 1..${SAT_MAX_ENTRIES}`);
    }
    if (requested > capacity) {
      throw new Error(`SAT table has only ${capacity} entries, requested ${requested}`);
    }
    const entries: SatEntry[] = [];
    for (let i = 0; i < requested; i++) entries.push(parseSatEntry(bytes, i * SAT_ENTRY_BYTES, i));
    return entries;
  }

  const entries: SatEntry[] = [];
  const visited = new Set<number>();
  let index = 0;
  while (true) {
    if (index < 0 || index >= capacity) {
      throw new Error(`SAT link points to entry ${index} outside table (capacity ${capacity})`);
    }
    if (visited.has(index)) {
      throw new Error(`SAT link cycle detected at entry ${index}`);
    }
    visited.add(index);
    const entry = parseSatEntry(bytes, index * SAT_ENTRY_BYTES, index);
    entries.push(entry);
    if (entry.link === 0) break;
    index = entry.link;
    if (entries.length > SAT_MAX_ENTRIES) throw new Error("SAT link chain exceeds 80 entries");
  }
  return entries;
}

/** Преобразует definitions-запись конфига в SatEntry (с индексом позиции в массиве). */
export function definitionToSatEntry(definition: SpriteEntryDefinitionConfig, index: number): SatEntry {
  const tileIndex = parseAddress(definition.tile, `entries[${index}].tile`);
  if (tileIndex > 0x7ff) throw new Error(`entries[${index}].tile must be in 0..2047`);
  const widthTiles = definition.widthTiles ?? 1;
  const heightTiles = definition.heightTiles ?? 1;
  if (!Number.isInteger(widthTiles) || widthTiles < 1 || widthTiles > 4) {
    throw new Error(`entries[${index}].widthTiles must be an integer in 1..4`);
  }
  if (!Number.isInteger(heightTiles) || heightTiles < 1 || heightTiles > 4) {
    throw new Error(`entries[${index}].heightTiles must be an integer in 1..4`);
  }
  const paletteLine = definition.paletteLine ?? 0;
  if (!Number.isInteger(paletteLine) || paletteLine < 0 || paletteLine > 3) {
    throw new Error(`entries[${index}].paletteLine must be an integer in 0..3`);
  }
  const x = definition.x ?? 0;
  const y = definition.y ?? 0;
  if (!Number.isInteger(x) || !Number.isInteger(y)) {
    throw new Error(`entries[${index}] x/y must be integers`);
  }
  const link = definition.link ?? 0;
  if (!Number.isInteger(link) || link < 0 || link > 0x7f) {
    throw new Error(`entries[${index}].link must be an integer in 0..127`);
  }
  return {
    index,
    link,
    x,
    y,
    widthTiles,
    heightTiles,
    tileIndex,
    paletteLine,
    hflip: definition.hflip === true,
    vflip: definition.vflip === true,
    priority: definition.priority === true,
  };
}

function isDataFormat(value: unknown): value is GraphicDataFormat {
  return (
    value === "none" ||
    value === "dune-lzss" ||
    value === "dune-lzss-list" ||
    value === "kosinski" ||
    value === "nemesis" ||
    value === "enigma"
  );
}

/** Декодирует тайлы спрайта из ROM с учётом формата сжатия (в т.ч. Dune LZSS/LZSS-list). */
export function decodeSpriteTiles(rom: Buffer, spec: TileSourceConfig, label = "tiles"): Buffer {
  const address = parseAddress(spec.address, `${label}.address`);
  const format: GraphicDataFormat = spec.format ?? "none";
  if (!isDataFormat(format)) throw new Error(`${label}.format is unsupported: ${String(spec.format)}`);
  const count = spec.count;
  if (count !== undefined && (!Number.isInteger(count) || count < 1)) {
    throw new Error(`${label}.count must be a positive integer`);
  }

  let data: Buffer;
  if (format === "none") {
    if (address < 0 || address >= rom.length) throw new Error(`${label}.address out of bounds: ${address}`);
    if (count === undefined) throw new Error(`${label}.count is required for raw tile data`);
    const byteLength = count * TILE_BYTES;
    if (address + byteLength > rom.length) throw new Error(`${label} raw tile data out of bounds`);
    data = rom.subarray(address, address + byteLength);
  } else if (format === "dune-lzss") {
    data = decodeDuneLzss(rom, address);
    if (count !== undefined) {
      if (data.length < count * TILE_BYTES) throw new Error(`${label} stream is shorter than count tiles`);
      data = data.subarray(0, count * TILE_BYTES);
    }
  } else if (format === "dune-lzss-list") {
    data = decodeDuneTileList(rom, address).data;
    if (count !== undefined) {
      if (data.length < count * TILE_BYTES) throw new Error(`${label} tile list is shorter than count tiles`);
      data = data.subarray(0, count * TILE_BYTES);
    }
  } else {
    if (format === "kosinski") data = decodeKosinski(rom, address);
    else if (format === "nemesis") data = decodeNemesis(rom, address);
    else data = decodeEnigma(rom, address);
    if (count !== undefined) {
      if (data.length < count * TILE_BYTES) throw new Error(`${label} stream is shorter than count tiles`);
      data = data.subarray(0, count * TILE_BYTES);
    }
  }
  if (data.length < TILE_BYTES) throw new Error(`${label} data is empty`);
  return data;
}

/** Читает палитровые линии (RGB) из CRAM-сегментов ROM. */
export function readPaletteLinesFromRom(
  rom: Buffer,
  segments: PaletteSegmentConfig[],
  label = "paletteSegments",
): Array<Array<RGB>> {
  if (!Array.isArray(segments) || segments.length === 0) {
    throw new Error(`${label} must be a non-empty array`);
  }
  const lines: Array<Array<RGB>> = [];
  segments.forEach((segment, index) => {
    const address = parseAddress(segment.address, `${label}[${index}].address`);
    if (segment.paletteCount !== undefined && segment.colorCount !== undefined) {
      throw new Error(`${label}[${index}] must specify either paletteCount or colorCount, not both`);
    }
    let colorCount = PALETTE_SIZE;
    if (segment.paletteCount !== undefined) {
      const count = Number(segment.paletteCount);
      if (!Number.isInteger(count) || count < 1 || count > 16) {
        throw new Error(`${label}[${index}].paletteCount must be an integer in 1..16`);
      }
      colorCount = count * PALETTE_SIZE;
    } else if (segment.colorCount !== undefined) {
      colorCount = Number(segment.colorCount);
    }
    if (!Number.isInteger(colorCount) || colorCount < 1 || colorCount > 256) {
      throw new Error(`${label}[${index}].colorCount must be an integer in 1..256`);
    }
    const byteLength = colorCount * 2;
    if (address < 0 || address + byteLength > rom.length) {
      throw new Error(
        `${label}[${index}] 0x${address.toString(16)} (${colorCount} colors) out of bounds (ROM size: ${rom.length})`,
      );
    }
    const parsed = parseCramBuffer(rom.subarray(address, address + byteLength), PALETTE_SIZE);
    for (const line of parsed.palettes) {
      lines.push(line.colors.map((color) => color.rgb));
    }
  });
  if (lines.length === 0) throw new Error(`${label} contains no palette colors`);
  return lines;
}

export interface SpritePixels {
  width: number;
  height: number;
  /** RGBA, 4 байта на пиксель. */
  rgba: Uint8Array;
}

/**
 * Собирает пиксели спрайта из SAT-записи и tileset:
 * тайлы в Genesis расположены по столбцам (up->down->left->right),
 * цвет 0 прозрачен, flips применяются к изображению целиком, палитра — по paletteLine.
 */
export function composeSatEntryPixels(
  entry: SatEntry,
  tiles: Buffer,
  palettes: Array<Array<RGB>>,
): SpritePixels {
  const width = entry.widthTiles * TILE_SIZE;
  const height = entry.heightTiles * TILE_SIZE;
  const palette = palettes[entry.paletteLine];
  if (!palette) {
    throw new Error(
      `Palette line ${entry.paletteLine} is missing for SAT entry ${entry.index} (available lines: ${palettes.length})`,
    );
  }
  const availableTiles = Math.floor(tiles.length / TILE_BYTES);
  const rgba = new Uint8Array(width * height * 4);

  for (let col = 0; col < entry.widthTiles; col++) {
    for (let row = 0; row < entry.heightTiles; row++) {
      const tileNumber = entry.tileIndex + col * entry.heightTiles + row;
      if (tileNumber >= availableTiles) {
        throw new Error(
          `SAT entry ${entry.index}: tile index ${tileNumber} out of bounds (available tiles: ${availableTiles})`,
        );
      }
      const pixels = decodeTileIndices(tiles, tileNumber);
      for (let py = 0; py < TILE_SIZE; py++) {
        for (let px = 0; px < TILE_SIZE; px++) {
          const colorIndex = pixels[py * TILE_SIZE + px];
          if (colorIndex === 0) continue;
          const rgb = palette[colorIndex];
          if (!rgb) {
            throw new Error(
              `SAT entry ${entry.index}: palette line ${entry.paletteLine} has no color ${colorIndex}`,
            );
          }
          const imageX = col * TILE_SIZE + px;
          const imageY = row * TILE_SIZE + py;
          const outX = entry.hflip ? width - 1 - imageX : imageX;
          const outY = entry.vflip ? height - 1 - imageY : imageY;
          const out = (outY * width + outX) * 4;
          rgba[out] = rgb[0];
          rgba[out + 1] = rgb[1];
          rgba[out + 2] = rgb[2];
          rgba[out + 3] = 255;
        }
      }
    }
  }
  return { width, height, rgba };
}

export interface BuildSpriteAtlasOptions {
  name: string;
  entries: SatEntry[];
  tiles: Buffer;
  palettes: Array<Array<RGB>>;
  animations?: Record<string, SpriteAnimationConfig>;
  defaultFrameDurationMs?: number;
  origin?: { x?: number; y?: number };
  hitbox?: { x: number; y: number; width: number; height: number };
  atlasWidth?: number;
  image?: string;
}

export interface BuiltSpriteAtlas {
  png: Buffer;
  metadata: SpriteAtlas;
  frames: Array<{ id: string; x: number; y: number; width: number; height: number }>;
}

/** Идентификатор кадра атласа для SAT-записи. */
export function spriteFrameId(index: number): string {
  return `frame_${index}`;
}

/**
 * Собирает спрайт-атлас: раскладывает кадры полками (shelf packing) в PNG,
 * формирует JSON-метаданные (frames/origin/hitbox/paletteLine/animations) и валидирует схемой.
 */
export function buildSpriteAtlas(options: BuildSpriteAtlasOptions): BuiltSpriteAtlas {
  const { name, entries, tiles, palettes } = options;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) {
    throw new Error(`Invalid sprite atlas name: '${name}'`);
  }
  if (entries.length === 0) throw new Error(`Sprite '${name}' has no entries/frames`);
  const requestedWidth = options.atlasWidth ?? DEFAULT_ATLAS_WIDTH;
  if (!Number.isInteger(requestedWidth) || requestedWidth < 8 || requestedWidth > 4096) {
    throw new Error(`Sprite '${name}': atlasWidth must be an integer in 8..4096`);
  }
  const defaultDuration = options.defaultFrameDurationMs ?? DEFAULT_FRAME_DURATION_MS;
  if (!Number.isFinite(defaultDuration) || defaultDuration <= 0) {
    throw new Error(`Sprite '${name}': defaultFrameDurationMs must be a positive number`);
  }
  const originX = options.origin?.x ?? 0;
  const originY = options.origin?.y ?? 0;
  if (!Number.isInteger(originX) || !Number.isInteger(originY)) {
    throw new Error(`Sprite '${name}': origin must contain integer x/y`);
  }
  if (options.hitbox) {
    const { x, y, width, height } = options.hitbox;
    if (
      !Number.isInteger(x) ||
      !Number.isInteger(y) ||
      !Number.isInteger(width) ||
      !Number.isInteger(height) ||
      width <= 0 ||
      height <= 0
    ) {
      throw new Error(`Sprite '${name}': hitbox must have integer x/y and positive integer width/height`);
    }
  }

  const composed = entries.map((entry) => ({
    entry,
    id: spriteFrameId(entry.index),
    pixels: composeSatEntryPixels(entry, tiles, palettes),
  }));
  const maxFrameWidth = Math.max(...composed.map((frame) => frame.pixels.width));
  const atlasWidth = Math.max(requestedWidth, maxFrameWidth);

  interface Placement {
    id: string;
    entry: SatEntry;
    pixels: SpritePixels;
    x: number;
    y: number;
  }
  const placements: Placement[] = [];
  let cursorX = 0;
  let cursorY = 0;
  let rowHeight = 0;
  let usedWidth = 0;
  for (const frame of composed) {
    if (cursorX > 0 && cursorX + frame.pixels.width > atlasWidth) {
      cursorX = 0;
      cursorY += rowHeight;
      rowHeight = 0;
    }
    placements.push({ ...frame, x: cursorX, y: cursorY });
    cursorX += frame.pixels.width;
    usedWidth = Math.max(usedWidth, cursorX);
    rowHeight = Math.max(rowHeight, frame.pixels.height);
  }
  const imageWidth = Math.max(1, usedWidth);
  const imageHeight = Math.max(1, cursorY + rowHeight);
  const png = new PNG({ width: imageWidth, height: imageHeight });
  // PNG буфер по умолчанию заполнен нулями (прозрачный фон).
  png.data.fill(0);

  const frames: SpriteAtlasFrame[] = [];
  for (const placement of placements) {
    const { pixels, x: dstX, y: dstY } = placement;
    for (let row = 0; row < pixels.height; row++) {
      const srcOffset = row * pixels.width * 4;
      const dstOffset = ((dstY + row) * imageWidth + dstX) * 4;
      png.data.set(pixels.rgba.subarray(srcOffset, srcOffset + pixels.width * 4), dstOffset);
    }
    frames.push({
      id: placement.id,
      x: dstX,
      y: dstY,
      width: pixels.width,
      height: pixels.height,
      originX,
      originY,
      ...(options.hitbox ? { hitbox: { ...options.hitbox } } : {}),
      paletteLine: placement.entry.paletteLine,
      priority: placement.entry.priority,
    });
  }

  const frameIds = new Set(frames.map((frame) => frame.id));
  let animations: SpriteAtlas["animations"];
  if (options.animations && Object.keys(options.animations).length > 0) {
    animations = {};
    for (const [animationName, animation] of Object.entries(options.animations)) {
      if (!animation || !Array.isArray(animation.frames) || animation.frames.length === 0) {
        throw new Error(`Sprite '${name}': animation '${animationName}' must have at least one frame`);
      }
      animations[animationName] = {
        loop: animation.loop !== false,
        frames: animation.frames.map((frame, index) => {
          if (!Number.isInteger(frame.index) || !frameIds.has(spriteFrameId(frame.index))) {
            throw new Error(
              `Sprite '${name}': animation '${animationName}' references unknown frame index ${String(frame.index)}`,
            );
          }
          const durationMs = frame.durationMs ?? defaultDuration;
          if (!Number.isFinite(durationMs) || durationMs <= 0) {
            throw new Error(
              `Sprite '${name}': animation '${animationName}' frames[${index}] durationMs must be positive`,
            );
          }
          return { frame: spriteFrameId(frame.index), durationMs };
        }),
      };
    }
  } else {
    animations = {
      default: {
        loop: true,
        frames: frames.map((frame) => ({ frame: frame.id, durationMs: defaultDuration })),
      },
    };
  }

  const metadata = parseSpriteAtlas({
    schemaVersion: 1,
    name,
    ...(options.image ? { image: options.image } : {}),
    imageWidth,
    imageHeight,
    frames,
    animations,
  });

  return {
    png: PNG.sync.write(png),
    metadata,
    frames: frames.map((frame) => ({
      id: frame.id,
      x: frame.x,
      y: frame.y,
      width: frame.width,
      height: frame.height,
    })),
  };
}

/** Извлекает SatEntry[] из source-секции конфига спрайта. */
export function resolveSpriteEntries(rom: Buffer, config: Pick<SpriteConfig, "source">, spriteName: string): SatEntry[] {
  if (config.source.type === "sat") {
    const address = parseAddress(config.source.address, `sprite '${spriteName}' source.address`);
    const followLinks = config.source.followLinks !== false;
    const count = config.source.count;
    if (count !== undefined && (!Number.isInteger(count) || count < 1 || count > SAT_MAX_ENTRIES)) {
      throw new Error(`sprite '${spriteName}' source.count must be an integer in 1..${SAT_MAX_ENTRIES}`);
    }
    if (address < 0 || address >= rom.length) {
      throw new Error(`sprite '${spriteName}' SAT at 0x${address.toString(16)} is out of bounds`);
    }
    const available = Math.min(SAT_MAX_ENTRIES, Math.floor((rom.length - address) / SAT_ENTRY_BYTES));
    const capacity = count ?? available;
    if (capacity > available) {
      throw new Error(
        `sprite '${spriteName}' SAT at 0x${address.toString(16)} requests ${capacity} entries, ` +
          `but only ${available} fit in ROM`,
      );
    }
    const bytesLength = capacity * SAT_ENTRY_BYTES;
    return parseSatTable(rom.subarray(address, address + bytesLength), { count, followLinks });
  }
  if (!Array.isArray(config.source.entries) || config.source.entries.length === 0) {
    throw new Error(`sprite '${spriteName}' source.entries must be a non-empty array`);
  }
  return config.source.entries.map((entry, index) => definitionToSatEntry(entry, index));
}

/** Полный цикл сборки атласа по конфигу спрайта и ROM. */
export function buildSpriteAtlasFromConfig(
  rom: Buffer,
  spriteName: string,
  config: SpriteConfig,
): BuiltSpriteAtlas {
  const tiles = decodeSpriteTiles(rom, config.tiles, `sprite '${spriteName}' tiles`);
  const palettes = readPaletteLinesFromRom(rom, config.paletteSegments, `sprite '${spriteName}' paletteSegments`);
  const entries = resolveSpriteEntries(rom, config, spriteName);
  return buildSpriteAtlas({
    name: spriteName,
    entries,
    tiles,
    palettes,
    animations: config.animations,
    defaultFrameDurationMs: config.defaultFrameDurationMs,
    origin: config.origin,
    hitbox: config.hitbox,
    atlasWidth: config.atlasWidth,
    image: `${spriteName}.png`,
  });
}
