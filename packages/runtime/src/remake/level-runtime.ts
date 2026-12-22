// Этап 7.3: рантайм уровня — камера, прокрутка, коллизии (без Node/DOM-зависимостей).
// Детерминирован: состояние зависит только от уровня, входной маски и суммы dt.

import type { LevelAsset } from "@ai-gen-reverser/contracts/remake-pack.js";
import { INPUT_DOWN, INPUT_LEFT, INPUT_RIGHT, INPUT_UP } from "./input.js";
import {
  renderLevelFrame,
  type LevelCamera,
  type LevelFrame,
  type LevelViewportSize,
} from "./level-renderer.js";

export interface LevelRuntimeOptions {
  viewport?: LevelViewportSize;
  camera?: LevelCamera;
}

export interface LevelRuntime {
  level: LevelAsset;
  viewport: LevelViewportSize;
  camera: LevelCamera;
  timeMs: number;
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface MoveResult {
  x: number;
  y: number;
  hitX: boolean;
  hitY: boolean;
}

export const DEFAULT_LEVEL_VIEWPORT: LevelViewportSize = { width: 320, height: 224 };
export const DEFAULT_CAMERA_SPEED = 256;

/** Размер уровня в пикселях. */
export function levelPixelSize(level: LevelAsset): { width: number; height: number } {
  return { width: level.widthTiles * level.tileWidth, height: level.heightTiles * level.tileHeight };
}

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(max, Math.max(min, value));
}

/** Ограничивает камеру границами уровня (если уровень больше viewport). */
export function clampLevelCamera(
  level: LevelAsset,
  camera: LevelCamera,
  viewport: LevelViewportSize,
): LevelCamera {
  const size = levelPixelSize(level);
  const maxX = Math.max(0, size.width - viewport.width);
  const maxY = Math.max(0, size.height - viewport.height);
  return {
    x: clamp(camera.x, 0, maxX),
    y: clamp(camera.y, 0, maxY),
  };
}

export function createLevelRuntime(level: LevelAsset, options: LevelRuntimeOptions = {}): LevelRuntime {
  const viewport = {
    width: options.viewport?.width ?? DEFAULT_LEVEL_VIEWPORT.width,
    height: options.viewport?.height ?? DEFAULT_LEVEL_VIEWPORT.height,
  };
  if (
    !Number.isInteger(viewport.width) ||
    viewport.width < 1 ||
    !Number.isInteger(viewport.height) ||
    viewport.height < 1
  ) {
    throw new Error("Level runtime viewport must have positive integer width/height");
  }
  const initialCamera = options.camera ?? {
    x: level.spawn?.x ?? 0,
    y: level.spawn?.y ?? 0,
  };
  return {
    level,
    viewport,
    camera: clampLevelCamera(level, { x: initialCamera.x, y: initialCamera.y }, viewport),
    timeMs: 0,
  };
}

export function setLevelCamera(runtime: LevelRuntime, x: number, y: number): LevelCamera {
  runtime.camera = clampLevelCamera(runtime.level, { x, y }, runtime.viewport);
  return runtime.camera;
}

/**
 * Продвигает время уровня на dtSeconds и двигает камеру по битовой маске ввода
 * (INPUT_UP/DOWN/LEFT/RIGHT) со скоростью speedPixelsPerSecond.
 */
export function advanceLevelRuntime(
  runtime: LevelRuntime,
  dtSeconds: number,
  inputMask = 0,
  speedPixelsPerSecond = DEFAULT_CAMERA_SPEED,
): LevelRuntime {
  if (!Number.isFinite(dtSeconds) || dtSeconds <= 0) return runtime;
  runtime.timeMs += dtSeconds * 1000;
  const dx = ((inputMask & INPUT_RIGHT) !== 0 ? 1 : 0) - ((inputMask & INPUT_LEFT) !== 0 ? 1 : 0);
  const dy = ((inputMask & INPUT_DOWN) !== 0 ? 1 : 0) - ((inputMask & INPUT_UP) !== 0 ? 1 : 0);
  if (dx !== 0 || dy !== 0) {
    const distance = speedPixelsPerSecond * dtSeconds;
    setLevelCamera(
      runtime,
      runtime.camera.x + dx * distance,
      runtime.camera.y + dy * distance,
    );
  }
  return runtime;
}

/** Рендерит текущий кадр уровня (камера + время + палитровые циклы). */
export function renderLevelRuntime(runtime: LevelRuntime): LevelFrame {
  return renderLevelFrame(runtime.level, {
    viewport: runtime.viewport,
    camera: runtime.camera,
    timeMs: runtime.timeMs,
  });
}

/** Значение клетки коллизий по тайловым координатам (вне сетки — false). */
export function isSolidLevelTile(level: LevelAsset, tileX: number, tileY: number): boolean {
  const collision = level.collision;
  if (!collision) return false;
  if (
    !Number.isInteger(tileX) ||
    !Number.isInteger(tileY) ||
    tileX < 0 ||
    tileY < 0 ||
    tileX >= collision.width ||
    tileY >= collision.height
  ) {
    return false;
  }
  return collision.solid[tileY * collision.width + tileX] === true;
}

/** Твёрдость в пиксельной точке (координаты мира). */
export function isSolidLevelPixel(level: LevelAsset, x: number, y: number): boolean {
  const collision = level.collision;
  if (!collision) return false;
  const tileX = Math.floor(x / collision.tileWidth);
  const tileY = Math.floor(y / collision.tileHeight);
  return isSolidLevelTile(level, tileX, tileY);
}

/** Пересекается ли прямоугольник (координаты мира) с твёрдыми клетками. */
export function levelRectCollides(level: LevelAsset, rect: Rect): boolean {
  const collision = level.collision;
  if (!collision) return false;
  if (rect.width <= 0 || rect.height <= 0) return false;
  const startX = Math.floor(rect.x / collision.tileWidth);
  const endX = Math.floor((rect.x + rect.width - 1e-9) / collision.tileWidth);
  const startY = Math.floor(rect.y / collision.tileHeight);
  const endY = Math.floor((rect.y + rect.height - 1e-9) / collision.tileHeight);
  for (let ty = startY; ty <= endY; ty++) {
    for (let tx = startX; tx <= endX; tx++) {
      if (isSolidLevelTile(level, tx, ty)) return true;
    }
  }
  return false;
}

/** Двигает прямоугольник с раздельным разрешением коллизий по X и Y (шаг <= 1 px). */
export function moveLevelRect(level: LevelAsset, rect: Rect, dx: number, dy: number): MoveResult {
  let x = rect.x;
  let y = rect.y;
  let hitX = false;
  let hitY = false;

  const moveAxis = (delta: number, isX: boolean): void => {
    if (!Number.isFinite(delta) || delta === 0) return;
    const direction = Math.sign(delta);
    let remaining = Math.abs(delta);
    while (remaining > 0) {
      const step = Math.min(1, remaining) * direction;
      remaining -= Math.min(1, remaining);
      const candidate: Rect = isX
        ? { x: x + step, y, width: rect.width, height: rect.height }
        : { x, y: y + step, width: rect.width, height: rect.height };
      if (levelRectCollides(level, candidate)) {
        if (isX) hitX = true;
        else hitY = true;
        break;
      }
      x = candidate.x;
      y = candidate.y;
    }
  };

  moveAxis(dx, true);
  moveAxis(dy, false);
  return { x, y, hitX, hitY };
}
