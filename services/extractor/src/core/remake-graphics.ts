// Этап 16.3: извлечение реальной графики и карт миссий из VDP-кадра эмулятора.
// Тайлсет/метатайлы/палитры/уровень собираются из VRAM/CRAM кадра (тайлы, nametable),
// спрайты — из SAT-таблицы в VRAM + CRAM; результат — редактируемые JSON/PNG-ассеты
// extracted/<game>/{graphics/tilesets,levels,graphics/sprites}. Node-only модуль.

import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { PNG } from "pngjs";
import {
  REMAKE_GRAPHICS_SCHEMA_VERSION,
  TILESETS_FORMAT,
  parseRemakeGraphicsConfig,
  parseTilesetAsset,
  validateTilesetManifest,
  type RemakeGraphicsConfig,
  type TilesetAsset,
  type TilesetManifest,
  type TilesetManifestEntry,
  type VdpLevelConfig,
  type VdpSpriteConfig,
  type VdpSpriteFrameConfig,
} from "@ai-gen-reverser/contracts/remake-graphics.js";
import {
  parseLevel,
  parseSpriteAtlas,
  type LevelAsset,
  type LevelLayer,
  type SpriteAtlas,
  type SpriteAtlasFrame,
} from "@ai-gen-reverser/contracts/remake-pack.js";
import { INPUT_BIT } from "@ai-gen-reverser/runtime/remake/input.js";
import { cyclesPerFrameForRegion } from "@ai-gen-reverser/runtime/core/genesis-region.js";
import { renderLevelFrame } from "@ai-gen-reverser/runtime/remake/level-renderer.js";
import { runM68kEmulator } from "./m68k-emulator.js";
import type { VdpRegion } from "./vdp.js";

const TILE_BYTES = 32;
const VRAM_SIZE = 0x10000;
const CRAM_SIZE = 128;
const DEFAULT_PLANE_A = 0xc000;
const DEFAULT_PLANE_B = 0xe000;

export interface RemakeGraphicsInputEvent {
  frame: number;
  buttons: readonly string[];
}

export interface ExtractRemakeGraphicsOptions {
  game: string;
  /** Конфиг `remake.graphics` из games-configs/<game>.json. */
  config: unknown;
  /** Корень extracted/<game>/ (внутри workspace/extracted, проверяется CLI path-guard). */
  outputRoot: string;
  /** Сценарий ввода `remake.screens` для `useScreensInput: true`. */
  screensInput?: {
    region?: VdpRegion;
    events: readonly RemakeGraphicsInputEvent[];
  };
}

export interface ExtractedTileset extends TilesetManifestEntry {
  /** Абсолютный путь записанного JSON-ассета. */
  absolutePath: string;
}

export interface ExtractRemakeGraphicsResult {
  manifest: TilesetManifest;
  manifestPath: string;
  tilesets: ExtractedTileset[];
  levelPaths: string[];
  spritePaths: string[];
}

interface VdpSnapshot {
  vram: Buffer;
  cram: Buffer;
}

function parseHex(value: string, label: string): number {
  if (!/^0x[0-9a-fA-F]{1,8}$/.test(value)) throw new Error(`remake-graphics: ${label} must be a hex address`);
  const parsed = Number.parseInt(value.slice(2), 16);
  if (!Number.isFinite(parsed) || parsed < 0) throw new Error(`remake-graphics: ${label} is invalid`);
  return parsed;
}

function parseCramColor(cram: Buffer, line: number, index: number): string {
  const offset = (line * 16 + index) * 2;
  if (offset + 1 >= cram.length) throw new Error("remake-graphics: VDP CRAM snapshot is incomplete");
  const word = (cram[offset]! << 8) | cram[offset + 1]!;
  const color = word & 0x1ff;
  const component = (value: number): number => Math.round((value * 2 * 255) / 15);
  const r = component(color & 7);
  const g = component((color >> 3) & 7);
  const b = component((color >> 6) & 7);
  const hex = (value: number) => value.toString(16).padStart(2, "0").toUpperCase();
  return `#${hex(r)}${hex(g)}${hex(b)}`;
}

function readCramLines(cram: Buffer, lines: readonly number[]): string[][] {
  return lines.map((line) => Array.from({ length: 16 }, (_, index) => parseCramColor(cram, line, index)));
}

function readPlaneWords(
  vram: Buffer,
  address: number,
  width: number,
  height: number,
  label: string,
): number[] {
  if (!Number.isInteger(address) || address < 0 || address >= VRAM_SIZE) {
    throw new Error(`remake-graphics: ${label} address 0x${address.toString(16)} is outside VRAM`);
  }
  const byteLength = width * height * 2;
  if (address + byteLength > VRAM_SIZE) {
    throw new Error(
      `remake-graphics: ${label} nametable ${width}x${height} at 0x${address.toString(16)} exceeds VRAM`,
    );
  }
  const words: number[] = [];
  for (let index = 0; index < width * height; index++) {
    const offset = address + index * 2;
    words.push((vram[offset]! << 8) | vram[offset + 1]!);
  }
  return words;
}

function buttonsToMask(buttons: readonly string[]): number {
  let mask = 0;
  for (const button of buttons) {
    const bit = (INPUT_BIT as Record<string, number>)[button];
    if (bit === undefined) throw new Error(`remake-graphics: unknown input button '${button}'`);
    mask |= bit;
  }
  return mask;
}

/** Детерминированный прогон ROM до кадра и снимок VRAM/CRAM для извлечения графики. */
export class VdpFrameReader {
  private readonly cache = new Map<string, VdpSnapshot>();

  constructor(private readonly rom: Uint8Array) {}

  read(
    frame: number,
    region: VdpRegion,
    events: readonly RemakeGraphicsInputEvent[],
  ): VdpSnapshot {
    const normalized = events
      .filter((event) => event.frame < frame)
      .map((event) => ({ frame: event.frame, mask: buttonsToMask(event.buttons) }))
      .sort((a, b) => a.frame - b.frame);
    const key = `${frame}|${region}|${JSON.stringify(normalized)}`;
    const cached = this.cache.get(key);
    if (cached) return cached;
    const inputFrames = Array.from({ length: frame }, () => ({
      controller1: { inputMask: 0, type: "3-button" as const },
    }));
    let eventIndex = 0;
    let currentMask = 0;
    for (let index = 0; index < frame; index++) {
      while (eventIndex < normalized.length && normalized[eventIndex]!.frame === index) {
        currentMask = normalized[eventIndex]!.mask;
        eventIndex++;
      }
      inputFrames[index] = { controller1: { inputMask: currentMask, type: "3-button" } };
    }
    const result = runM68kEmulator(this.rom, {
      maxSteps: 1_000_000_000,
      maxFrames: frame,
      vdpRegion: region,
      cyclesPerFrame: cyclesPerFrameForRegion(region),
      exceptionMode: "vector",
      inputFrames,
      includeVdpMemory: true,
      traceLimit: 0,
    });
    if (result.stopReason !== "frame-limit") {
      throw new Error(
        `remake-graphics: emulator stopped early (${result.stopReason}) at frame ${result.frames}, pc=0x${result.registers.pc.toString(16)}`,
      );
    }
    if (!result.vdpMemory) throw new Error("remake-graphics: emulator did not return VDP memory");
    const vram = Buffer.from(result.vdpMemory.vramBase64, "base64");
    const cram = Buffer.from(result.vdpMemory.cramBase64, "base64");
    if (vram.length < VRAM_SIZE) throw new Error("remake-graphics: VDP VRAM snapshot is incomplete");
    if (cram.length < CRAM_SIZE) throw new Error("remake-graphics: VDP CRAM snapshot is incomplete");
    const snapshot = { vram, cram };
    this.cache.set(key, snapshot);
    return snapshot;
  }
}

function planeAddressFor(
  plane: "a" | "b",
  explicit: string | undefined,
  label: string,
): number {
  if (explicit !== undefined) return parseHex(explicit, `${label}.planeAddress`);
  return plane === "a" ? DEFAULT_PLANE_A : DEFAULT_PLANE_B;
}

/** Собирает метатайлы (уникальные блоки тайлов plane-региона) из VRAM. */
export function extractMetatilesFromPlane(
  vram: Buffer,
  config: {
    widthTiles: number;
    heightTiles: number;
    planeAddress: number;
    offsetX: number;
    offsetY: number;
    width?: number;
    height?: number;
  },
): { widthTiles: number; heightTiles: number; count: number; words: number[] } {
  const planeWidth = 64;
  const planeHeight = 32;
  const width = config.width ?? planeWidth - config.offsetX;
  const height = config.height ?? planeHeight - config.offsetY;
  if (
    config.offsetX < 0 ||
    config.offsetY < 0 ||
    config.offsetX + width > planeWidth ||
    config.offsetY + height > planeHeight
  ) {
    throw new Error("remake-graphics: metatile region exceeds 64x32 nametable");
  }
  const planeWords = readPlaneWords(vram, config.planeAddress, planeWidth, planeHeight, "metatiles");
  const unique = new Map<string, number[]>();
  const stepX = config.widthTiles;
  const stepY = config.heightTiles;
  const usableWidth = Math.floor(width / stepX) * stepX;
  const usableHeight = Math.floor(height / stepY) * stepY;
  for (let y = 0; y < usableHeight; y += stepY) {
    for (let x = 0; x < usableWidth; x += stepX) {
      const block: number[] = [];
      for (let my = 0; my < stepY; my++) {
        for (let mx = 0; mx < stepX; mx++) {
          const px = config.offsetX + x + mx;
          const py = config.offsetY + y + my;
          block.push(planeWords[py * planeWidth + px] ?? 0);
        }
      }
      const key = block.join(",");
      if (unique.has(key)) continue;
      if (unique.size >= 4096) {
        throw new Error("remake-graphics: metatile count exceeds 4096");
      }
      unique.set(key, block);
    }
  }
  if (unique.size === 0) {
    throw new Error("remake-graphics: metatile region produced no blocks");
  }
  const words: number[] = [];
  for (const block of unique.values()) words.push(...block);
  return {
    widthTiles: config.widthTiles,
    heightTiles: config.heightTiles,
    count: unique.size,
    words,
  };
}

/** Строит LevelAsset + TilesetAsset из уже снятого VDP-кадра. */
export function buildVdpLevel(
  snapshot: VdpSnapshot,
  levelId: string,
  config: VdpLevelConfig,
): { level: LevelAsset; tileset: TilesetAsset; previewFrame?: { width: number; height: number; data: Uint8Array } } {
  const tileOffset = config.tiles.tileStart * TILE_BYTES;
  const tileBytes = config.tiles.tileCount * TILE_BYTES;
  if (tileOffset + tileBytes > snapshot.vram.length) {
    throw new Error(
      `remake-graphics: level '${levelId}' tile range ${config.tiles.tileStart}..${config.tiles.tileStart + config.tiles.tileCount} exceeds VRAM`,
    );
  }
  const tiles = snapshot.vram.subarray(tileOffset, tileOffset + tileBytes);
  const paletteLines = readCramLines(snapshot.cram, config.paletteLines);

  const layers: LevelLayer[] = config.layers.map((layer) => {
    const address = planeAddressFor(layer.plane, layer.planeAddress, `levels.${levelId}.layers.${layer.id}`);
    const words = readPlaneWords(snapshot.vram, address, layer.width, layer.height, `levels.${levelId}.${layer.id}`);
    const tileBase = layer.tileBase ?? (config.tiles.tileStart > 0 ? config.tiles.tileStart : undefined);
    if (tileBase !== undefined) {
      for (const word of words) {
        if (word === 0) continue;
        const tileIndex = word & 0x07ff;
        if (tileIndex < tileBase || tileIndex - tileBase >= config.tiles.tileCount) {
          throw new Error(
            `remake-graphics: level '${levelId}' layer '${layer.id}' references tile ${tileIndex} outside tileset ${tileBase}..${tileBase + config.tiles.tileCount - 1}`,
          );
        }
      }
    } else {
      for (const word of words) {
        const tileIndex = word & 0x07ff;
        if (word !== 0 && tileIndex >= config.tiles.tileCount) {
          throw new Error(
            `remake-graphics: level '${levelId}' layer '${layer.id}' references tile ${tileIndex} outside tileCount ${config.tiles.tileCount}`,
          );
        }
      }
    }
    return {
      id: layer.id,
      role: layer.role,
      width: layer.width,
      height: layer.height,
      words,
      offsetX: layer.offsetX,
      offsetY: layer.offsetY,
      ...(layer.pixelOffsetX !== undefined && layer.pixelOffsetX !== 0
        ? { pixelOffsetX: layer.pixelOffsetX }
        : {}),
      ...(layer.pixelOffsetY !== undefined && layer.pixelOffsetY !== 0
        ? { pixelOffsetY: layer.pixelOffsetY }
        : {}),
      ...(tileBase !== undefined ? { tileBase } : {}),
      transparentColor0: layer.transparentColor0,
      skipZeroCells: layer.skipZeroCells,
      scroll: {
        factorX: layer.scroll.factorX,
        factorY: layer.scroll.factorY,
        autoX: layer.scroll.autoX,
        autoY: layer.scroll.autoY,
        wrapX: layer.scroll.wrapX,
        wrapY: layer.scroll.wrapY,
      },
    };
  });

  let collision: LevelAsset["collision"];
  if (config.collision) {
    const source =
      (config.collision.layer !== undefined
        ? layers.find((layer) => layer.id === config.collision!.layer)
        : layers.find((layer) => layer.role !== "hud")) ?? undefined;
    if (!source) {
      throw new Error(`remake-graphics: level '${levelId}' collision layer is missing`);
    }
    const solidSet =
      config.collision.solidTiles === undefined
        ? null
        : new Set(config.collision.solidTiles.map((tile) => Number(tile)));
    const solid: boolean[] = [];
    for (let index = 0; index < source.width * source.height; index++) {
      const word = source.words[index] ?? 0;
      if (word === 0) {
        solid.push(false);
        continue;
      }
      let tileIndex = word & 0x07ff;
      if (source.tileBase !== undefined) tileIndex -= source.tileBase;
      solid.push(solidSet === null ? true : solidSet.has(tileIndex));
    }
    collision = {
      width: source.width,
      height: source.height,
      tileWidth: 8,
      tileHeight: 8,
      solid,
    };
  }

  const widthTiles = Math.max(...layers.map((layer) => layer.width));
  const heightTiles = Math.max(...layers.map((layer) => layer.height));
  const tilesBase64 = Buffer.from(tiles).toString("base64");
  const level = parseLevel({
    schemaVersion: 1,
    id: levelId,
    ...(config.title !== undefined ? { title: config.title } : {}),
    widthTiles,
    heightTiles,
    tileWidth: 8,
    tileHeight: 8,
    tileCount: config.tiles.tileCount,
    tilesBase64,
    paletteLines,
    layers,
    ...(collision ? { collision } : {}),
    paletteCycles: [],
    ...(config.spawn ? { spawn: { x: config.spawn.x, y: config.spawn.y } } : {}),
  });

  const metatiles = config.metatiles
    ? extractMetatilesFromPlane(snapshot.vram, {
        widthTiles: config.metatiles.widthTiles,
        heightTiles: config.metatiles.heightTiles,
        planeAddress: planeAddressFor(
          config.metatiles.plane,
          config.metatiles.planeAddress,
          `levels.${levelId}.metatiles`,
        ),
        offsetX: config.metatiles.offsetX,
        offsetY: config.metatiles.offsetY,
        ...(config.metatiles.width !== undefined ? { width: config.metatiles.width } : {}),
        ...(config.metatiles.height !== undefined ? { height: config.metatiles.height } : {}),
      })
    : undefined;
  const tileset = parseTilesetAsset({
    schemaVersion: REMAKE_GRAPHICS_SCHEMA_VERSION,
    id: levelId,
    tileWidth: 8,
    tileHeight: 8,
    tileCount: config.tiles.tileCount,
    tilesBase64,
    paletteLines,
    ...(metatiles ? { metatiles } : {}),
  });

  const viewport = config.preview ?? { width: 320, height: 224 };
  const previewFrame = renderLevelFrame(level, {
    viewport,
    camera: { x: 0, y: 0 },
    timeMs: 0,
  });
  return { level, tileset, previewFrame };
}

interface SatFrameSpec {
  tile: number;
  widthTiles: number;
  heightTiles: number;
  paletteLine: number;
  hflip: boolean;
  vflip: boolean;
  originX?: number;
  originY?: number;
}

function readSatFrameSpec(
  vram: Buffer,
  satAddress: number,
  frame: VdpSpriteFrameConfig,
  label: string,
): SatFrameSpec {
  if (frame.satIndex === undefined) {
    return {
      tile: frame.tile!,
      widthTiles: frame.widthTiles!,
      heightTiles: frame.heightTiles!,
      paletteLine: frame.paletteLine ?? 0,
      hflip: frame.hflip === true,
      vflip: frame.vflip === true,
      ...(frame.originX !== undefined ? { originX: frame.originX } : {}),
      ...(frame.originY !== undefined ? { originY: frame.originY } : {}),
    };
  }
  const offset = satAddress + frame.satIndex * 8;
  if (offset < 0 || offset + 8 > vram.length) {
    throw new Error(`remake-graphics: ${label}.satIndex ${frame.satIndex} is outside VRAM`);
  }
  const word0 = vram.readUInt16BE(offset);
  const word1 = vram.readUInt16BE(offset + 2);
  const word2 = vram.readUInt16BE(offset + 4);
  const size = (word1 >> 8) & 0xff;
  const widthTiles = ((size >> 2) & 0x03) + 1;
  const heightTiles = (size & 0x03) + 1;
  return {
    tile: word2 & 0x07ff,
    widthTiles,
    heightTiles,
    paletteLine: (word2 >> 13) & 0x03,
    hflip: frame.hflip ?? ((word2 >> 11) & 0x01) !== 0,
    vflip: frame.vflip ?? ((word2 >> 12) & 0x01) !== 0,
    ...(frame.originX !== undefined ? { originX: frame.originX } : {}),
    ...(frame.originY !== undefined ? { originY: frame.originY } : {}),
  };
}

function renderSatFramePixels(
  vram: Buffer,
  cram: Buffer,
  spec: SatFrameSpec,
): { width: number; height: number; rgba: Uint8Array } {
  const width = spec.widthTiles * 8;
  const height = spec.heightTiles * 8;
  const rgba = new Uint8Array(width * height * 4);
  const palette = Array.from({ length: 16 }, (_, index) => parseCramColor(cram, spec.paletteLine, index));
  for (let sy = 0; sy < height; sy++) {
    for (let sx = 0; sx < width; sx++) {
      const fx = spec.hflip ? width - 1 - sx : sx;
      const fy = spec.vflip ? height - 1 - sy : sy;
      const col = fx >> 3;
      const row = fy >> 3;
      // Genesis SAT: тайлы мульти-тайлового спрайта идут column-major (col*heightTiles+row).
      const tileIndex = (spec.tile + col * spec.heightTiles + row) & 0x07ff;
      const ix = fx & 7;
      const iy = fy & 7;
      const byte = vram[tileIndex * TILE_BYTES + iy * 4 + (ix >> 1)] ?? 0;
      const colorIndex = (ix & 1) === 0 ? byte >> 4 : byte & 0x0f;
      if (colorIndex === 0) continue;
      const hex = palette[colorIndex]!;
      const out = (sy * width + sx) * 4;
      rgba[out] = Number.parseInt(hex.slice(1, 3), 16);
      rgba[out + 1] = Number.parseInt(hex.slice(3, 5), 16);
      rgba[out + 2] = Number.parseInt(hex.slice(5, 7), 16);
      rgba[out + 3] = 255;
    }
  }
  return { width, height, rgba };
}

/** Строит спрайт-атлас (PNG+JSON) из SAT/тайлов VDP-кадра. */
export function buildVdpSprite(
  snapshot: VdpSnapshot,
  spriteName: string,
  config: VdpSpriteConfig,
): { atlas: SpriteAtlas; png: Buffer } {
  const satAddress = parseHex(config.satAddress, `sprites.${spriteName}.satAddress`);
  const renderedFrames = config.frames.map((frame) => {
    const spec = readSatFrameSpec(snapshot.vram, satAddress, frame, `sprites.${spriteName}.frames.${frame.id}`);
    return { id: frame.id, spec, ...renderSatFramePixels(snapshot.vram, snapshot.cram, spec) };
  });
  const atlasWidth = config.atlasWidth;
  let cursorX = 0;
  let cursorY = 0;
  let rowHeight = 0;
  const layouts: Array<{
    id: string;
    spec: SatFrameSpec;
    x: number;
    y: number;
    width: number;
    height: number;
    rgba: Uint8Array;
  }> = [];
  for (const frame of renderedFrames) {
    if (frame.width > atlasWidth) {
      throw new Error(`remake-graphics: sprite '${spriteName}' frame '${frame.id}' exceeds atlasWidth ${atlasWidth}`);
    }
    if (cursorX + frame.width > atlasWidth) {
      cursorX = 0;
      cursorY += rowHeight;
      rowHeight = 0;
    }
    layouts.push({ ...frame, x: cursorX, y: cursorY });
    cursorX += frame.width;
    rowHeight = Math.max(rowHeight, frame.height);
  }
  const imageWidth = atlasWidth;
  const imageHeight = Math.max(1, cursorY + rowHeight);
  const png = new PNG({ width: imageWidth, height: imageHeight });
  png.data = Buffer.alloc(imageWidth * imageHeight * 4, 0);
  const frames: SpriteAtlasFrame[] = [];
  for (const frame of layouts) {
    for (let y = 0; y < frame.height; y++) {
      for (let x = 0; x < frame.width; x++) {
        const src = (y * frame.width + x) * 4;
        const dst = ((frame.y + y) * imageWidth + (frame.x + x)) * 4;
        png.data[dst] = frame.rgba[src]!;
        png.data[dst + 1] = frame.rgba[src + 1]!;
        png.data[dst + 2] = frame.rgba[src + 2]!;
        png.data[dst + 3] = frame.rgba[src + 3]!;
      }
    }
    const originX = frame.spec.originX ?? config.origin?.x ?? 0;
    const originY = frame.spec.originY ?? config.origin?.y ?? 0;
    const hitbox =
      config.hitbox !== undefined
        ? (() => {
            if (config.hitbox.width > frame.width || config.hitbox.height > frame.height) {
              throw new Error(
                `remake-graphics: sprite '${spriteName}' hitbox ${config.hitbox.width}x${config.hitbox.height} exceeds frame '${frame.id}' ${frame.width}x${frame.height}`,
              );
            }
            return { ...config.hitbox };
          })()
        : undefined;
    frames.push({
      id: frame.id,
      x: frame.x,
      y: frame.y,
      width: frame.width,
      height: frame.height,
      originX,
      originY,
      ...(hitbox ? { hitbox } : {}),
      paletteLine: frame.spec.paletteLine,
    });
  }
  const animations =
    config.animations !== undefined
      ? Object.fromEntries(
          Object.entries(config.animations).map(([name, animation]) => [
            name,
            {
              loop: animation.loop,
              frames: animation.frames.map((entry) => ({ frame: entry.frame, durationMs: entry.durationMs })),
            },
          ]),
        )
      : {
          default: {
            loop: true,
            frames: frames.map((frame) => ({ frame: frame.id, durationMs: 100 })),
          },
        };
  const atlas = parseSpriteAtlas({
    schemaVersion: 1,
    name: spriteName,
    image: `${spriteName}.png`,
    imageWidth,
    imageHeight,
    frames,
    animations,
  });
  return { atlas, png: PNG.sync.write(png, { colorType: 6 }) };
}

function resolveEvents(
  config: { useScreensInput: boolean; events?: readonly RemakeGraphicsInputEvent[]; frame: number },
  screensInput: ExtractRemakeGraphicsOptions["screensInput"],
  label: string,
): RemakeGraphicsInputEvent[] {
  if (config.events !== undefined) return config.events.map((event) => ({ ...event, buttons: [...event.buttons] }));
  if (config.useScreensInput) {
    if (!screensInput) {
      throw new Error(`remake-graphics: ${label} requires screensInput but remake.screens is not configured`);
    }
    return screensInput.events
      .filter((event) => event.frame < config.frame)
      .map((event) => ({ ...event, buttons: [...event.buttons] }));
  }
  return [];
}

/**
 * Извлекает `remake.graphics`: уровни/тайлсеты/метатайлы/превью и спрайты/анимации
 * из VDP-кадров встроенного эмулятора. Детерминировано, ROM не изменяется.
 */
export function extractRemakeGraphics(
  rom: Uint8Array,
  options: ExtractRemakeGraphicsOptions,
): ExtractRemakeGraphicsResult {
  if (!(rom instanceof Uint8Array) || rom.length < 8) {
    throw new Error("remake-graphics: ROM must be a non-empty Uint8Array");
  }
  const config: RemakeGraphicsConfig = parseRemakeGraphicsConfig(options.config);
  const reader = new VdpFrameReader(rom);
  const levelsDir = path.join(options.outputRoot, "levels");
  const tilesetsDir = path.join(options.outputRoot, "graphics", "tilesets");
  const spritesDir = path.join(options.outputRoot, "graphics", "sprites");
  fs.mkdirSync(levelsDir, { recursive: true });
  fs.mkdirSync(tilesetsDir, { recursive: true });
  fs.mkdirSync(spritesDir, { recursive: true });

  const tilesets: ExtractedTileset[] = [];
  const manifestEntries: TilesetManifestEntry[] = [];
  const levelPaths: string[] = [];
  const spritePaths: string[] = [];
  const warnings: string[] = [];

  for (const [levelId, levelConfig] of Object.entries(config.levels ?? {})) {
    const region = levelConfig.region as VdpRegion;
    const events = resolveEvents(levelConfig, options.screensInput, `levels.${levelId}`);
    const snapshot = reader.read(levelConfig.frame, region, events);
    const { level, tileset, previewFrame } = buildVdpLevel(snapshot, levelId, levelConfig);
    const levelJsonPath = path.join(levelsDir, `${levelId}.json`);
    fs.writeFileSync(levelJsonPath, `${JSON.stringify(level, null, 2)}\n`, "utf8");
    levelPaths.push(levelJsonPath);
    if (previewFrame) {
      const png = new PNG({ width: previewFrame.width, height: previewFrame.height });
      png.data = Buffer.from(previewFrame.data);
      fs.writeFileSync(path.join(levelsDir, `${levelId}.png`), PNG.sync.write(png, { colorType: 6 }));
    }
    const tilesetJson = `${JSON.stringify(tileset, null, 2)}\n`;
    const tilesetPath = path.join(tilesetsDir, `${levelId}.json`);
    fs.writeFileSync(tilesetPath, tilesetJson, "utf8");
    const entry: TilesetManifestEntry = {
      id: tileset.id,
      asset: `graphics/tilesets/${levelId}.json`,
      tileWidth: tileset.tileWidth,
      tileHeight: tileset.tileHeight,
      tileCount: tileset.tileCount,
      hasMetatiles: tileset.metatiles !== undefined,
      sha256: crypto.createHash("sha256").update(tilesetJson).digest("hex"),
    };
    manifestEntries.push(entry);
    tilesets.push({ ...entry, absolutePath: tilesetPath });
  }

  for (const [spriteName, spriteConfig] of Object.entries(config.sprites ?? {})) {
    const region = spriteConfig.region as VdpRegion;
    const events = resolveEvents(spriteConfig, options.screensInput, `sprites.${spriteName}`);
    const snapshot = reader.read(spriteConfig.frame, region, events);
    const { atlas, png } = buildVdpSprite(snapshot, spriteName, spriteConfig);
    fs.writeFileSync(path.join(spritesDir, `${spriteName}.json`), `${JSON.stringify(atlas, null, 2)}\n`, "utf8");
    fs.writeFileSync(path.join(spritesDir, `${spriteName}.png`), png);
    spritePaths.push(path.join(spritesDir, `${spriteName}.json`));
  }

  const manifest = validateTilesetManifest({
    schemaVersion: REMAKE_GRAPHICS_SCHEMA_VERSION,
    format: TILESETS_FORMAT,
    game: options.game,
    tilesets: manifestEntries,
    warnings,
  });
  const manifestPath = path.join(tilesetsDir, "tilesets.json");
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  return { manifest, manifestPath, tilesets, levelPaths, spritePaths };
}

export { buildVdpSprite as buildVdpSpriteFromSnapshot, buildVdpLevel as buildVdpLevelFromSnapshot };
