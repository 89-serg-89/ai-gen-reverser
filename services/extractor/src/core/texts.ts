// Этап 16.2: извлечение строк ROM и глифов шрифта игры в редактируемую таблицу texts.
// Шрифт берётся из ROM-таблицы тайлов (bitDepth 1/4) либо из VRAM кадра эмулятора
// (source="vdp": тайлы шрифта + палитра CRAM); строки — null-terminated ASCII из ROM.
// Результат: extracted/<game>/texts/font.json (JSON-ассет шрифта) и texts/texts.json.

import * as fs from "fs";
import * as path from "path";
import {
  TEXTS_FONT_ASSET_PATH,
  TEXTS_FORMAT,
  TEXTS_MAX_STRING_SCAN_BYTES,
  TEXTS_MAX_TEXT_LENGTH,
  TEXTS_SCHEMA_VERSION,
  fontGlyphByteLength,
  parseRemakeFontAsset,
  validateTextExtractConfig,
  validateTextsManifest,
  type RemakeFontAsset,
  type TextFontSourceConfig,
  type TextsManifest,
  type TextsManifestOverlay,
  type TextsManifestString,
} from "@ai-gen-reverser/contracts/texts.js";
import { cyclesPerFrameForRegion } from "@ai-gen-reverser/runtime/core/genesis-region.js";
import { runM68kEmulator } from "./m68k-emulator.js";
import type { VdpRegion } from "./vdp.js";

export interface ExtractTextsOptions {
  game: string;
  config: unknown;
  /** Каталог вывода (обычно extracted/<game>/texts; проверяется CLI path-guard). */
  outputDir: string;
  /** Регион эмулятора для source="vdp" (по умолчанию ntsc). */
  region?: VdpRegion;
}

export interface ExtractTextsResult {
  manifest: TextsManifest;
  fontAsset: RemakeFontAsset;
  manifestPath: string;
  fontPath: string;
}

const DEFAULT_FONT_PALETTE: readonly string[] = [
  "#000000",
  "#FFFFFF",
  "#FFFFFF",
  "#FFFFFF",
  "#FFFFFF",
  "#FFFFFF",
  "#FFFFFF",
  "#FFFFFF",
  "#FFFFFF",
  "#FFFFFF",
  "#FFFFFF",
  "#FFFFFF",
  "#FFFFFF",
  "#FFFFFF",
  "#FFFFFF",
  "#FFFFFF",
];

function parseAddress(value: string | number | undefined, label: string): number {
  if (typeof value === "number") {
    if (!Number.isInteger(value) || value < 0 || value > 0xffffff) {
      throw new Error(`texts: ${label} must be an integer in 0..0xFFFFFF`);
    }
    return value;
  }
  if (typeof value === "string" && /^0x[0-9a-fA-F]{1,6}$/.test(value)) {
    return Number.parseInt(value.slice(2), 16);
  }
  throw new Error(`texts: ${label} must be a hex address like 0x0173FC`);
}

function readRomTileFont(
  rom: Uint8Array,
  font: TextFontSourceConfig,
): { tiles: Uint8Array; palette: string[] } {
  const address = parseAddress(font.address, "font.address");
  const palette = [...(font.palette ?? DEFAULT_FONT_PALETTE)];
  if (font.bitDepth === 4) {
    const bytesPerGlyph = fontGlyphByteLength(font.width, font.height);
    const total = font.glyphCount * bytesPerGlyph;
    if (address + total > rom.length) {
      throw new Error(
        `texts: font table at 0x${address.toString(16)} + ${total} bytes exceeds ROM size ${rom.length}`,
      );
    }
    return { tiles: rom.subarray(address, address + total), palette };
  }
  const bytesPerRow = Math.ceil(font.width / 8);
  const bytesPerGlyph = bytesPerRow * font.height;
  const total = font.glyphCount * bytesPerGlyph;
  if (address + total > rom.length) {
    throw new Error(
      `texts: 1bpp font table at 0x${address.toString(16)} + ${total} bytes exceeds ROM size ${rom.length}`,
    );
  }
  const canonicalBytesPerGlyph = fontGlyphByteLength(font.width, font.height);
  const tiles = new Uint8Array(font.glyphCount * canonicalBytesPerGlyph);
  for (let glyph = 0; glyph < font.glyphCount; glyph++) {
    const srcBase = address + glyph * bytesPerGlyph;
    const dstBase = glyph * canonicalBytesPerGlyph;
    let dst = dstBase;
    for (let y = 0; y < font.height; y++) {
      const rowBase = srcBase + y * bytesPerRow;
      const pixel = (x: number): number => {
        const byte = rom[rowBase + (x >> 3)] ?? 0;
        return (byte >> (7 - (x & 7))) & 1;
      };
      for (let x = 0; x < font.width; x += 2) {
        tiles[dst++] = ((pixel(x) & 0xf) << 4) | (pixel(x + 1) & 0xf);
      }
    }
  }
  return { tiles, palette };
}

function readVdpTileFont(
  rom: Uint8Array,
  font: TextFontSourceConfig,
  region: VdpRegion,
): { tiles: Uint8Array; palette: string[] } {
  const frame = font.frame ?? 0;
  const tileBase = font.tileBase ?? 0;
  if (frame < 1) throw new Error("texts: font.source='vdp' requires frame >= 1");
  const result = runM68kEmulator(rom, {
    maxSteps: 1_000_000_000,
    maxFrames: frame,
    vdpRegion: region,
    cyclesPerFrame: cyclesPerFrameForRegion(region),
    exceptionMode: "vector",
    includeVdpMemory: true,
    traceLimit: 0,
  });
  if (result.stopReason !== "frame-limit") {
    throw new Error(
      `texts: emulator stopped early (${result.stopReason}) at frame ${result.frames}, pc=0x${result.registers.pc.toString(16)}`,
    );
  }
  if (!result.vdpMemory) throw new Error("texts: emulator did not return VDP memory");
  const vram = Buffer.from(result.vdpMemory.vramBase64, "base64");
  const cram = Buffer.from(result.vdpMemory.cramBase64, "base64");
  if (vram.length < 0x10000) throw new Error("texts: VDP VRAM snapshot is incomplete");
  if (cram.length < 128) throw new Error("texts: VDP CRAM snapshot is incomplete");
  const bytesPerGlyph = fontGlyphByteLength(8, 8);
  const tiles = new Uint8Array(font.glyphCount * bytesPerGlyph);
  for (let glyph = 0; glyph < font.glyphCount; glyph++) {
    const tile = tileBase + glyph;
    if (tile < 0 || tile > 0x7ff) {
      throw new Error(`texts: VDP tile ${tile} is outside VRAM tile range`);
    }
    const offset = tile * bytesPerGlyph;
    tiles.set(vram.subarray(offset, offset + bytesPerGlyph), glyph * bytesPerGlyph);
  }
  const palette: string[] = [];
  if (font.palette) {
    palette.push(...font.palette);
  } else {
    const lineBase = font.paletteLine * 16;
    for (let index = 0; index < 16; index++) {
      const colorIndex = lineBase + index;
      const word = ((cram[colorIndex * 2] ?? 0) << 8) | (cram[colorIndex * 2 + 1] ?? 0);
      const color = word & 0x1ff;
      const component = (value: number): number => {
        const level4 = value * 2;
        return Math.round((level4 * 255) / 15);
      };
      const r = component(color & 7);
      const g = component((color >> 3) & 7);
      const b = component((color >> 6) & 7);
      const hex = (value: number) => value.toString(16).padStart(2, "0").toUpperCase();
      palette.push(`#${hex(r)}${hex(g)}${hex(b)}`);
    }
  }
  return { tiles, palette };
}

function isPrintableAscii(byte: number): boolean {
  return byte >= 0x20 && byte <= 0x7e;
}

function isAcceptableString(text: string, minLength: number, maxLength: number): boolean {
  if (text.length < minLength || text.length > maxLength) return false;
  if (/[\\|<>^~`{}]/.test(text)) return false;
  const letters = (text.match(/[A-Za-z]/g) ?? []).length;
  if (letters < 2) return false;
  const nonSpace = text.replace(/ /g, "").length;
  if (nonSpace === 0 || letters / nonSpace < 0.65) return false;
  if (text.length <= 4 && !text.includes(" ") && /^[A-Z]+$/.test(text)) return false;
  return true;
}

function scanRomStrings(
  rom: Uint8Array,
  options: { minLength: number; maxLength: number },
): Map<number, string> {
  const found = new Map<number, string>();
  const limit = Math.min(rom.length, TEXTS_MAX_STRING_SCAN_BYTES);
  let start = -1;
  const flush = (end: number): void => {
    if (start < 0) return;
    const length = end - start;
    const before = start > 0 ? rom[start - 1]! : 0;
    const after = end < rom.length ? rom[end]! : 0;
    if (
      length >= options.minLength &&
      length <= options.maxLength &&
      length <= TEXTS_MAX_TEXT_LENGTH &&
      before === 0 &&
      after === 0
    ) {
      const text = Buffer.from(rom.subarray(start, end)).toString("latin1");
      if (isAcceptableString(text, options.minLength, options.maxLength)) {
        found.set(start, text);
      }
    }
    start = -1;
  };
  for (let index = 0; index <= limit; index++) {
    const byte = index < limit ? rom[index]! : 0;
    if (isPrintableAscii(byte) && index < limit) {
      if (start < 0) start = index;
    } else {
      flush(index);
    }
  }
  return found;
}

function readNullTerminatedString(rom: Uint8Array, address: number): string {
  if (!Number.isInteger(address) || address < 0 || address >= rom.length) {
    throw new Error(`texts: forced string address 0x${address.toString(16)} is outside ROM`);
  }
  const bytes: number[] = [];
  for (let offset = address; offset < rom.length; offset++) {
    const byte = rom[offset]!;
    if (byte === 0) break;
    if (!isPrintableAscii(byte)) {
      throw new Error(
        `texts: forced string at 0x${address.toString(16)} contains non-printable byte 0x${byte.toString(16)} at +${offset - address}`,
      );
    }
    bytes.push(byte);
    if (bytes.length > TEXTS_MAX_TEXT_LENGTH) {
      throw new Error(`texts: forced string at 0x${address.toString(16)} exceeds ${TEXTS_MAX_TEXT_LENGTH} characters`);
    }
  }
  if (bytes.length === 0) {
    throw new Error(`texts: forced string at 0x${address.toString(16)} is empty`);
  }
  return Buffer.from(bytes).toString("latin1");
}

function textIdForAddress(address: number): string {
  return `text_0x${address.toString(16).toUpperCase().padStart(6, "0")}`;
}

/**
 * Извлекает шрифт и строки из ROM в `outputDir/font.json` и `outputDir/texts.json`.
 * Детерминировано; ROM не изменяется; ошибки конфига/адресов — явные исключения.
 */
export function extractTexts(rom: Uint8Array, options: ExtractTextsOptions): ExtractTextsResult {
  if (!(rom instanceof Uint8Array) || rom.length < 8) {
    throw new Error("texts: ROM must be a non-empty Uint8Array");
  }
  const config = validateTextExtractConfig(options.config);
  const region = options.region ?? config.font.region ?? "ntsc";
  const { font } = config;
  const { tiles, palette } = font.source === "vdp"
    ? readVdpTileFont(rom, font, region)
    : readRomTileFont(rom, font);

  const advance = font.advance ?? font.width;
  const lineHeight = font.lineHeight ?? font.height;
  const fontAsset = parseRemakeFontAsset({
    schemaVersion: 1,
    id: "font",
    width: font.width,
    height: font.height,
    firstChar: font.firstChar,
    glyphCount: font.glyphCount,
    advance,
    lineHeight,
    palette,
    tilesBase64: Buffer.from(tiles).toString("base64"),
  });

  const scanned = scanRomStrings(rom, config.strings);
  const forcedAddresses = new Set<number>();
  for (const raw of config.strings.includeAddresses ?? []) {
    forcedAddresses.add(parseAddress(raw, "strings.includeAddresses[]"));
  }
  for (const overlay of config.overlays) {
    forcedAddresses.add(parseAddress(overlay.textAddress, "overlays[].textAddress"));
  }
  for (const address of forcedAddresses) {
    if (!scanned.has(address)) {
      scanned.set(address, readNullTerminatedString(rom, address));
    }
  }

  const sorted = [...scanned.entries()].sort((a, b) => a[0] - b[0]);
  let selected = sorted;
  if (sorted.length > config.strings.maxStrings) {
    const forced = sorted.filter(([address]) => forcedAddresses.has(address));
    const rest = sorted.filter(([address]) => !forcedAddresses.has(address));
    const room = Math.max(0, config.strings.maxStrings - forced.length);
    selected = [...forced, ...rest.slice(0, room)].sort((a, b) => a[0] - b[0]);
  }
  const stringIdByAddress = new Map<number, string>();
  const strings: TextsManifestString[] = selected.map(([address, text]) => {
    const id = textIdForAddress(address);
    stringIdByAddress.set(address, id);
    return {
      id,
      address: `0x${address.toString(16).toUpperCase().padStart(6, "0")}`,
      text,
    };
  });

  const overlays: TextsManifestOverlay[] = config.overlays.map((overlay) => {
    const address = parseAddress(overlay.textAddress, "overlays[].textAddress");
    const textId = stringIdByAddress.get(address);
    if (!textId) {
      throw new Error(
        `texts: overlay for scene '${overlay.sceneId}' references address 0x${address.toString(16)} not present in extracted strings`,
      );
    }
    return {
      sceneId: overlay.sceneId,
      textId,
      x: overlay.x,
      y: overlay.y,
      uppercase: overlay.uppercase,
      ...(overlay.wrapWidth !== undefined ? { wrapWidth: overlay.wrapWidth } : {}),
      ...(overlay.clear !== undefined ? { clear: { ...overlay.clear } } : {}),
      ...(overlay.description !== undefined ? { description: overlay.description } : {}),
    };
  });

  const warnings: string[] = [];
  if (sorted.length > selected.length) {
    warnings.push(
      `string limit ${config.strings.maxStrings} reached; ${sorted.length - selected.length} string(s) skipped`,
    );
  }
  const manifest = validateTextsManifest({
    schemaVersion: TEXTS_SCHEMA_VERSION,
    format: TEXTS_FORMAT,
    game: options.game,
    font: {
      id: fontAsset.id,
      asset: TEXTS_FONT_ASSET_PATH,
      width: fontAsset.width,
      height: fontAsset.height,
      firstChar: fontAsset.firstChar,
      glyphCount: fontAsset.glyphCount,
      advance: fontAsset.advance,
      lineHeight: fontAsset.lineHeight,
    },
    strings,
    overlays,
    warnings,
  });

  fs.mkdirSync(options.outputDir, { recursive: true });
  const fontPath = path.join(options.outputDir, "font.json");
  fs.writeFileSync(fontPath, `${JSON.stringify(fontAsset, null, 2)}\n`, "utf8");
  const manifestPath = path.join(options.outputDir, "texts.json");
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  return { manifest, fontAsset, manifestPath, fontPath };
}
