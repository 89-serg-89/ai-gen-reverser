// Этап 7.1: рендерер сцены на Canvas 2D (минимальный набор для статического заглавного экрана).

import type { RemakePack, RemakeScene } from "@ai-gen-reverser/contracts/remake-pack.js";

export interface RemakeDrawContext {
  imageSmoothingEnabled: boolean;
  fillStyle: string;
  fillRect(x: number, y: number, width: number, height: number): void;
  drawImage(image: CanvasImageSource, ...args: number[]): void;
  /** Трансформации Canvas 2D (используются для hflip/vflip спрайтов; опциональны для простых моков). */
  save?(): void;
  restore?(): void;
  translate?(dx: number, dy: number): void;
  scale?(sx: number, sy: number): void;
}

export interface IntegerScale {
  scale: number;
  width: number;
  height: number;
}

/**
 * Целочисленное масштабирование виртуального экрана (320x224 и т.п.) под доступную область.
 * Минимум 1, чтобы canvas оставался видимым на маленьких окнах.
 */
export function computeIntegerScale(
  viewportWidth: number,
  viewportHeight: number,
  maxWidth: number,
  maxHeight: number,
): IntegerScale {
  if (
    !Number.isFinite(viewportWidth) ||
    !Number.isFinite(viewportHeight) ||
    viewportWidth <= 0 ||
    viewportHeight <= 0
  ) {
    throw new Error("Viewport dimensions must be positive");
  }
  const safeMaxWidth = Number.isFinite(maxWidth) ? Math.max(1, Math.floor(maxWidth)) : viewportWidth;
  const safeMaxHeight = Number.isFinite(maxHeight) ? Math.max(1, Math.floor(maxHeight)) : viewportHeight;
  const scale = Math.max(
    1,
    Math.floor(Math.min(safeMaxWidth / viewportWidth, safeMaxHeight / viewportHeight)),
  );
  return {
    scale,
    width: Math.round(viewportWidth) * scale,
    height: Math.round(viewportHeight) * scale,
  };
}

export interface SceneDrawResult {
  drawn: boolean;
  missingAsset?: string;
}

/** Рисует только background image сцены (без очистки экрана). */
export function drawSceneBackground(
  ctx: RemakeDrawContext,
  scene: RemakeScene,
  resolveImage: (assetPath: string) => CanvasImageSource | undefined,
): SceneDrawResult {
  if (!scene.background) return { drawn: false };
  const assetPath = scene.background.asset;
  const image = resolveImage(assetPath);
  if (!image) {
    return { drawn: false, missingAsset: assetPath };
  }
  ctx.drawImage(image, 0, 0, scene.background.width, scene.background.height);
  return { drawn: true };
}

/** Рисует статическую сцену: чёрный фон + background image из пака. */
export function drawScene(
  ctx: RemakeDrawContext,
  pack: RemakePack,
  scene: RemakeScene,
  resolveImage: (assetPath: string) => CanvasImageSource | undefined,
): SceneDrawResult {
  ctx.imageSmoothingEnabled = false;
  ctx.fillStyle = "#000000";
  ctx.fillRect(0, 0, pack.viewport.width, pack.viewport.height);
  return drawSceneBackground(ctx, scene, resolveImage);
}
