// Этап 7.3: детерминированный программный рендерер тайлового уровня (без Node/DOM-зависимостей).
// Возвращает RGBA-буфер кадра: слои background/foreground/hud, камера, параллакс,
// автопрокрутка, зацикливание, палитровые циклы и прозрачный цвет 0.

import type { LevelAsset, LevelLayer, PaletteCycle } from "@ai-gen-reverser/contracts/remake-pack.js";

export interface LevelViewportSize {
  width: number;
  height: number;
}

export interface LevelCamera {
  x: number;
  y: number;
}

export interface RenderLevelFrameOptions {
  viewport: LevelViewportSize;
  camera?: LevelCamera;
  /** Время для автопрокрутки и палитровых циклов (мс). */
  timeMs?: number;
  /**
   * Этап 13.2: замещающие палитровые линии (bindings `palette`) поверх исходных линий
   * уровня. Тайлы/слои/коллизии не меняются — только цвета рендера.
   */
  paletteLines?: ReadonlyArray<ReadonlyArray<string>>;
}

export interface LevelFrame {
  width: number;
  height: number;
  /** RGBA, 4 байта на пиксель (alpha = 255). */
  data: Uint8Array;
}

type Rgb = [number, number, number];

function decodeBase64(input: string): Uint8Array {
  if (typeof atob !== "function") {
    throw new Error("Base64 decoding is not available in this environment");
  }
  const binary = atob(input);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function parseHexColor(hex: string): Rgb {
  const match = /^#([0-9a-fA-F]{2})([0-9a-fA-F]{2})([0-9a-fA-F]{2})$/.exec(hex);
  if (!match) throw new Error(`Invalid hex color in level palette: ${hex}`);
  return [parseInt(match[1], 16), parseInt(match[2], 16), parseInt(match[3], 16)];
}

/** Декодирует 4bpp тайлы уровня (32 байта/тайл) и проверяет tileCount. */
export function decodeLevelTiles(level: LevelAsset): Uint8Array {
  const bytes = decodeBase64(level.tilesBase64);
  const required = level.tileCount * 32;
  if (bytes.length < required) {
    throw new Error(
      `Level '${level.id}': tile data is shorter than tileCount (${bytes.length} bytes, expected ${required})`,
    );
  }
  return bytes;
}

/**
 * Применяет палитровые циклы к линиям (hex-строки) на момент timeMs.
 * Цвета в диапазоне [start..end] вращаются на floor(timeMs / speedMs) шагов.
 */
export function applyPaletteCycles(
  lines: ReadonlyArray<ReadonlyArray<string>>,
  cycles: ReadonlyArray<PaletteCycle>,
  timeMs: number,
): string[][] {
  const result = lines.map((line) => line.slice());
  if (!Number.isFinite(timeMs) || timeMs <= 0) return result;
  for (const cycle of cycles) {
    const line = result[cycle.paletteLine];
    if (!line) {
      throw new Error(`Palette cycle references missing palette line ${cycle.paletteLine}`);
    }
    if (cycle.start > cycle.end || cycle.end >= line.length) {
      throw new Error(`Palette cycle range ${cycle.start}..${cycle.end} is out of palette line bounds`);
    }
    const length = cycle.end - cycle.start + 1;
    const rawOffset = Math.floor(timeMs / cycle.speedMs) % length;
    const offset = ((cycle.reverse ? -rawOffset : rawOffset) % length + length) % length;
    if (offset === 0) continue;
    const source = line.slice();
    for (let i = 0; i < length; i++) {
      const sourceIndex = cycle.start + (((i - offset) % length) + length) % length;
      line[cycle.start + i] = source[sourceIndex];
    }
  }
  return result;
}

function layerOrder(role: LevelLayer["role"]): number {
  if (role === "background") return 0;
  if (role === "foreground") return 1;
  return 2;
}

/**
 * Рендерит кадр уровня в RGBA-буфер:
 * слои в порядке background → foreground → hud (стабильно внутри роли),
 * world-слои учитывают камеру/параллакс/автопрокрутку, hud — экранные координаты.
 */
export function renderLevelFrame(level: LevelAsset, options: RenderLevelFrameOptions): LevelFrame {
  const width = Math.floor(options.viewport.width);
  const height = Math.floor(options.viewport.height);
  if (!Number.isInteger(width) || width < 1 || width > 1024 || !Number.isInteger(height) || height < 1 || height > 1024) {
    throw new Error("Level viewport dimensions must be integers in 1..1024");
  }
  const timeMs = Math.max(0, options.timeMs ?? 0);
  const camera = options.camera ?? { x: 0, y: 0 };
  const tileData = decodeLevelTiles(level);
  const basePaletteLines = level.paletteLines.map((line, index) =>
    options.paletteLines?.[index] !== undefined ? [...options.paletteLines[index]!] : line,
  );
  const paletteHexLines = applyPaletteCycles(basePaletteLines, level.paletteCycles, timeMs);
  const palettes: Rgb[][] = paletteHexLines.map((line) => line.map(parseHexColor));

  // Чёрный непрозрачный фон.
  const data = new Uint8Array(width * height * 4);
  for (let i = 3; i < data.length; i += 4) data[i] = 255;

  const ordered = level.layers
    .map((layer, index) => ({ layer, index }))
    .sort((a, b) => {
      const roleDiff = layerOrder(a.layer.role) - layerOrder(b.layer.role);
      return roleDiff !== 0 ? roleDiff : a.index - b.index;
    });

  const timeSeconds = timeMs / 1000;
  for (const { layer } of ordered) {
    if (layer.words.length !== layer.width * layer.height) {
      throw new Error(
        `Level '${level.id}' layer '${layer.id}': words length does not match width*height`,
      );
    }
    const planeWidthPx = layer.width * 8;
    const planeHeightPx = layer.height * 8;
    const isHud = layer.role === "hud";
    const scroll = layer.scroll;
    const pixelOffsetX = layer.pixelOffsetX ?? 0;
    const pixelOffsetY = layer.pixelOffsetY ?? 0;
    const scrollX = isHud
      ? layer.offsetX * 8 + pixelOffsetX
      : layer.offsetX * 8 + pixelOffsetX + camera.x * scroll.factorX + scroll.autoX * timeSeconds;
    const scrollY = isHud
      ? layer.offsetY * 8 + pixelOffsetY
      : layer.offsetY * 8 + pixelOffsetY + camera.y * scroll.factorY + scroll.autoY * timeSeconds;
    const wrapX = !isHud && scroll.wrapX;
    const wrapY = !isHud && scroll.wrapY;

    for (let sy = 0; sy < height; sy++) {
      for (let sx = 0; sx < width; sx++) {
        let worldX = Math.floor(sx + scrollX);
        let worldY = Math.floor(sy + scrollY);
        if (wrapX) {
          worldX = ((worldX % planeWidthPx) + planeWidthPx) % planeWidthPx;
        } else if (worldX < 0 || worldX >= planeWidthPx) {
          continue;
        }
        if (wrapY) {
          worldY = ((worldY % planeHeightPx) + planeHeightPx) % planeHeightPx;
        } else if (worldY < 0 || worldY >= planeHeightPx) {
          continue;
        }
        const tileX = Math.floor(worldX / 8);
        const tileY = Math.floor(worldY / 8);
        const word = layer.words[tileY * layer.width + tileX] ?? 0;
        if (word === 0 && layer.skipZeroCells) continue;
        let tileIndex = word & 0x07ff;
        if (layer.tileBase !== undefined) {
          if (word === 0) continue;
          if (tileIndex < layer.tileBase) {
            throw new Error(
              `Level '${level.id}' layer '${layer.id}': tile index ${tileIndex} is below tileBase ${layer.tileBase}`,
            );
          }
          tileIndex -= layer.tileBase;
        }
        if (tileIndex >= level.tileCount) {
          throw new Error(
            `Level '${level.id}' layer '${layer.id}': tile index ${tileIndex} out of bounds (tileCount ${level.tileCount})`,
          );
        }
        const paletteLine = (word >> 13) & 0x03;
        const palette = palettes[paletteLine];
        if (!palette) {
          throw new Error(
            `Level '${level.id}' layer '${layer.id}': palette line ${paletteLine} is missing`,
          );
        }
        const hflip = (word & 0x0800) !== 0;
        const vflip = (word & 0x1000) !== 0;
        let intraX = worldX - tileX * 8;
        let intraY = worldY - tileY * 8;
        if (hflip) intraX = 7 - intraX;
        if (vflip) intraY = 7 - intraY;
        const byte = tileData[tileIndex * 32 + intraY * 4 + (intraX >> 1)];
        const colorIndex = (intraX & 1) === 0 ? byte >> 4 : byte & 0x0f;
        if (layer.transparentColor0 && colorIndex === 0) continue;
        const rgb = palette[colorIndex];
        if (!rgb) {
          throw new Error(
            `Level '${level.id}' layer '${layer.id}': palette line ${paletteLine} has no color ${colorIndex}`,
          );
        }
        const out = (sy * width + sx) * 4;
        data[out] = rgb[0];
        data[out + 1] = rgb[1];
        data[out + 2] = rgb[2];
        data[out + 3] = 255;
      }
    }
  }

  return { width, height, data };
}
