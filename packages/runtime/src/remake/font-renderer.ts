// Этап 16.2: рендер текста глифами шрифта игры (4bpp-тайлы + палитра) без системных шрифтов.
// Используется браузерным Runtime для текстовых оверлеев сцен и Studio — для PNG-превью строк.

import {
  fontGlyphByteLength,
  type RemakeFontAsset,
} from "@ai-gen-reverser/contracts/texts.js";
import type { RemakePack, RemakeScene } from "@ai-gen-reverser/contracts/remake-pack.js";

export interface FontDrawContext {
  fillStyle: string;
  fillRect(x: number, y: number, width: number, height: number): void;
}

export interface TextClearRect {
  x: number;
  y: number;
  width: number;
  height: number;
  color: string;
}

export interface DrawTextOptions {
  uppercase?: boolean;
  wrapWidth?: number;
  clear?: TextClearRect;
}

export interface RasterizeTextOptions {
  uppercase?: boolean;
  wrapWidth?: number;
  padding?: number;
  background?: string | null;
}

export interface RasterizedText {
  width: number;
  height: number;
  data: Uint8Array;
}

function hexToRgb(color: string): [number, number, number] {
  const match = /^#([0-9a-fA-F]{6})$/.exec(color);
  if (!match) return [0, 0, 0];
  const value = Number.parseInt(match[1]!, 16);
  return [(value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff];
}

function glyphOffset(font: RemakeFontAsset, glyphIndex: number): number {
  return glyphIndex * fontGlyphByteLength(font.width, font.height);
}

/** Индекс палитры пикселя глифа (0 — прозрачный/фон). */
export function fontGlyphPixel(
  font: RemakeFontAsset,
  bytes: Uint8Array,
  glyphIndex: number,
  x: number,
  y: number,
): number {
  if (glyphIndex < 0 || glyphIndex >= font.glyphCount) return 0;
  if (x < 0 || x >= font.width || y < 0 || y >= font.height) return 0;
  const rowBytes = font.width / 2;
  const offset = glyphOffset(font, glyphIndex) + y * rowBytes;
  const byte = bytes[offset + (x >> 1)] ?? 0;
  return (x & 1) === 0 ? (byte >> 4) & 0x0f : byte & 0x0f;
}

function glyphIndexForChar(font: RemakeFontAsset, char: string): number {
  const code = char.charCodeAt(0);
  const index = code - font.firstChar;
  return index >= 0 && index < font.glyphCount ? index : -1;
}

function transformText(text: string, uppercase: boolean): string {
  if (!uppercase) return text;
  return text.toUpperCase();
}

function wrapLine(line: string, maxChars: number): string[] {
  if (maxChars < 1 || line.length <= maxChars) return [line];
  const words = line.split(/\s+/);
  const lines: string[] = [];
  let current = "";
  for (const word of words) {
    if (word.length === 0) continue;
    if (current.length === 0) {
      if (word.length <= maxChars) {
        current = word;
      } else {
        for (let index = 0; index < word.length; index += maxChars) {
          lines.push(word.slice(index, index + maxChars));
        }
        current = "";
      }
      continue;
    }
    if (current.length + 1 + word.length <= maxChars) {
      current += ` ${word}`;
    } else {
      lines.push(current);
      if (word.length <= maxChars) {
        current = word;
      } else {
        for (let index = 0; index < word.length; index += maxChars) {
          lines.push(word.slice(index, index + maxChars));
        }
        current = "";
      }
    }
  }
  if (current.length > 0) lines.push(current);
  return lines.length > 0 ? lines : [""];
}

/** Разбивает текст на строки (явные \n и перенос по словам при wrapWidth в пикселях). */
export function layoutRemakeTextLines(
  font: RemakeFontAsset,
  text: string,
  options: { uppercase?: boolean; wrapWidth?: number } = {},
): string[] {
  const transformed = transformText(text, options.uppercase === true);
  const maxChars =
    options.wrapWidth !== undefined && options.wrapWidth > 0
      ? Math.max(1, Math.floor(options.wrapWidth / font.advance))
      : undefined;
  const lines: string[] = [];
  for (const rawLine of transformed.split(/\r?\n/)) {
    if (maxChars === undefined) lines.push(rawLine);
    else lines.push(...wrapLine(rawLine, maxChars));
  }
  return lines.length > 0 ? lines : [""];
}

export function measureRemakeText(
  font: RemakeFontAsset,
  lines: readonly string[],
): { width: number; height: number } {
  const maxChars = lines.reduce((max, line) => Math.max(max, line.length), 0);
  return {
    width: maxChars * font.advance,
    height: Math.max(1, lines.length) * font.lineHeight,
  };
}

/** Рисует текст глифами шрифта игры в Canvas-подобный контекст. */
export function drawRemakeText(
  ctx: FontDrawContext,
  font: RemakeFontAsset,
  text: string,
  x: number,
  y: number,
  options: DrawTextOptions & { bytes?: Uint8Array } = {},
): void {
  const bytes = options.bytes ?? fontBytes(font);
  if (options.clear) {
    ctx.fillStyle = options.clear.color;
    ctx.fillRect(options.clear.x, options.clear.y, options.clear.width, options.clear.height);
  }
  const lines = layoutRemakeTextLines(font, text, options);
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const line = lines[lineIndex]!;
    const baseY = y + lineIndex * font.lineHeight;
    for (let charIndex = 0; charIndex < line.length; charIndex++) {
      const glyph = glyphIndexForChar(font, line[charIndex]!);
      if (glyph < 0) continue;
      const baseX = x + charIndex * font.advance;
      for (let py = 0; py < font.height; py++) {
        for (let px = 0; px < font.width; px++) {
          const colorIndex = fontGlyphPixel(font, bytes, glyph, px, py);
          if (colorIndex === 0) continue;
          ctx.fillStyle = font.palette[colorIndex] ?? "#FFFFFF";
          ctx.fillRect(baseX + px, baseY + py, 1, 1);
        }
      }
    }
  }
}

function decodeBase64(base64: string): Uint8Array {
  const binary = atob(base64);
  const out = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) out[index] = binary.charCodeAt(index);
  return out;
}

const fontBytesCache = new WeakMap<RemakeFontAsset, Uint8Array>();

function fontBytes(font: RemakeFontAsset): Uint8Array {
  let bytes = fontBytesCache.get(font);
  if (!bytes) {
    bytes = decodeBase64(font.tilesBase64);
    fontBytesCache.set(font, bytes);
  }
  return bytes;
}

/** Рисует все текстовые оверлеи сцены из pack.texts[] шрифтами pack.fonts[]. */
export function drawSceneTexts(
  ctx: FontDrawContext,
  pack: RemakePack,
  scene: RemakeScene,
  fontAssets: ReadonlyMap<string, RemakeFontAsset>,
): void {
  if (!scene.texts || scene.texts.length === 0) return;
  const fallbackFontId = pack.fonts?.[0]?.id;
  for (const overlay of scene.texts) {
    const textEntry = pack.texts?.find((entry) => entry.id === overlay.textId);
    if (!textEntry) continue;
    const fontId = overlay.fontId ?? fallbackFontId;
    const fontAsset = fontId !== undefined ? fontAssets.get(fontId) : undefined;
    if (!fontAsset) continue;
    drawRemakeText(ctx, fontAsset, textEntry.text, overlay.x, overlay.y, {
      uppercase: overlay.uppercase,
      ...(overlay.wrapWidth !== undefined ? { wrapWidth: overlay.wrapWidth } : {}),
      ...(overlay.clear !== undefined ? { clear: overlay.clear } : {}),
    });
  }
}

/** Растеризует текст в RGBA-буфер шрифтом игры (PNG-превью Studio/тесты). */
export function rasterizeRemakeText(
  font: RemakeFontAsset,
  text: string,
  options: RasterizeTextOptions = {},
): RasterizedText {
  const padding = options.padding ?? 2;
  const lines = layoutRemakeTextLines(font, text, options);
  const measured = measureRemakeText(font, lines);
  const width = Math.max(1, measured.width + padding * 2);
  const height = Math.max(1, measured.height + padding * 2);
  const data = new Uint8Array(width * height * 4);
  const background = options.background === undefined ? "#000000" : options.background;
  if (background !== null) {
    const [r, g, b] = hexToRgb(background);
    for (let offset = 0; offset < data.length; offset += 4) {
      data[offset] = r;
      data[offset + 1] = g;
      data[offset + 2] = b;
      data[offset + 3] = 255;
    }
  }
  const bytes = fontBytes(font);
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const line = lines[lineIndex]!;
    const baseY = padding + lineIndex * font.lineHeight;
    for (let charIndex = 0; charIndex < line.length; charIndex++) {
      const glyph = glyphIndexForChar(font, line[charIndex]!);
      if (glyph < 0) continue;
      const baseX = padding + charIndex * font.advance;
      for (let py = 0; py < font.height; py++) {
        for (let px = 0; px < font.width; px++) {
          const colorIndex = fontGlyphPixel(font, bytes, glyph, px, py);
          if (colorIndex === 0) continue;
          const dstX = baseX + px;
          const dstY = baseY + py;
          if (dstX < 0 || dstX >= width || dstY < 0 || dstY >= height) continue;
          const [r, g, b] = hexToRgb(font.palette[colorIndex] ?? "#FFFFFF");
          const offset = (dstY * width + dstX) * 4;
          data[offset] = r;
          data[offset + 1] = g;
          data[offset + 2] = b;
          data[offset + 3] = 255;
        }
      }
    }
  }
  return { width, height, data };
}
