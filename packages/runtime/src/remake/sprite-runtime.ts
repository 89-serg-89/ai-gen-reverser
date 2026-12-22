// Этап 7.2: спрайтовый рантайм-рендерер и проигрывание анимаций (без Node-зависимостей).
// Детерминирован: состояние анимации зависит только от суммы deltaMs и данных атласа.

import type {
  RemakePack,
  RemakeScene,
  RemakeSceneSprite,
  SpriteAnimation,
  SpriteAtlas,
  SpriteAtlasFrame,
  SpriteHitbox,
} from "@ai-gen-reverser/contracts/remake-pack.js";
import { drawSceneBackground, type RemakeDrawContext, type SceneDrawResult } from "./renderer.js";

export interface SpriteAnimationState {
  animation: string;
  elapsedMs: number;
}

export interface RuntimeSpriteHandle {
  placement: RemakeSceneSprite;
  atlas: SpriteAtlas;
  image: CanvasImageSource;
  state: SpriteAnimationState;
}

export function resolveSpriteAnimation(atlas: SpriteAtlas, animationName?: string): { name: string; animation: SpriteAnimation } {
  const name = animationName ?? Object.keys(atlas.animations)[0];
  if (!name || !Object.hasOwn(atlas.animations, name)) {
    throw new Error(
      `Animation '${String(animationName)}' not found in sprite atlas '${atlas.name}' (available: ${
        Object.keys(atlas.animations).join(", ") || "none"
      })`,
    );
  }
  return { name, animation: atlas.animations[name] };
}

export function animationDurationMs(animation: SpriteAnimation): number {
  return animation.frames.reduce((total, frame) => total + frame.durationMs, 0);
}

export function createSpriteAnimationState(atlas: SpriteAtlas, animationName?: string): SpriteAnimationState {
  const { name } = resolveSpriteAnimation(atlas, animationName);
  return { animation: name, elapsedMs: 0 };
}

/** Продвигает время анимации на deltaMs; loop — по модулю, без loop — удерживает последний кадр. */
export function advanceSpriteAnimation(
  atlas: SpriteAtlas,
  state: SpriteAnimationState,
  deltaMs: number,
  playing = true,
): void {
  if (!playing) return;
  if (!Number.isFinite(deltaMs) || deltaMs <= 0) return;
  const { animation } = resolveSpriteAnimation(atlas, state.animation);
  const total = animationDurationMs(animation);
  if (total <= 0) return;
  state.elapsedMs += deltaMs;
  if (animation.loop) {
    state.elapsedMs %= total;
  } else if (state.elapsedMs > total) {
    state.elapsedMs = total;
  }
}

export function resolveSpriteAnimationFrame(
  atlas: SpriteAtlas,
  state: SpriteAnimationState,
): { frame: SpriteAtlasFrame; frameIndex: number; animationFrameIndex: number } {
  const { animation } = resolveSpriteAnimation(atlas, state.animation);
  const total = animationDurationMs(animation);
  let elapsed = Math.max(0, state.elapsedMs);
  if (animation.loop && total > 0) {
    elapsed %= total;
  } else if (elapsed >= total) {
    elapsed = Math.max(0, total - Number.EPSILON);
  }
  let cursor = 0;
  for (let i = 0; i < animation.frames.length; i++) {
    const entry = animation.frames[i];
    if (elapsed < cursor + entry.durationMs) {
      const frame = atlas.frames.find((candidate) => candidate.id === entry.frame);
      if (!frame) throw new Error(`Atlas '${atlas.name}' is missing frame '${entry.frame}'`);
      const frameIndex = atlas.frames.indexOf(frame);
      return { frame, frameIndex, animationFrameIndex: i };
    }
    cursor += entry.durationMs;
  }
  // Fallback: последний кадр (например, total == 0 или погрешность округления).
  const lastEntry = animation.frames[animation.frames.length - 1];
  const frame = atlas.frames.find((candidate) => candidate.id === lastEntry.frame);
  if (!frame) throw new Error(`Atlas '${atlas.name}' is missing frame '${lastEntry.frame}'`);
  return { frame, frameIndex: atlas.frames.indexOf(frame), animationFrameIndex: animation.frames.length - 1 };
}

/** Стабильная сортировка спрайтов сцены по слою, zIndex и исходному порядку. */
export function sortSceneSprites(
  sprites: RemakeSceneSprite[],
  layer?: "back" | "front",
): Array<{ placement: RemakeSceneSprite; index: number }> {
  return sprites
    .map((placement, index) => ({ placement, index }))
    .filter((entry) => layer === undefined || entry.placement.layer === layer)
    .sort((a, b) => {
      if (a.placement.layer !== b.placement.layer) {
        return a.placement.layer === "back" ? -1 : 1;
      }
      if (a.placement.zIndex !== b.placement.zIndex) return a.placement.zIndex - b.placement.zIndex;
      return a.index - b.index;
    });
}

export interface SceneSpriteRuntimeResult {
  handles: RuntimeSpriteHandle[];
  /** Отсутствующие спрайты/ассеты (spriteId или asset path). */
  missing: string[];
}

/** Создаёт runtime-состояния для спрайтов сцены (по порядку scene.sprites). */
export function createSceneSpriteRuntime(
  scene: RemakeScene,
  resolveAtlas: (spriteId: string) => SpriteAtlas | undefined,
  resolveImage: (spriteId: string) => CanvasImageSource | undefined,
): SceneSpriteRuntimeResult {
  const handles: RuntimeSpriteHandle[] = [];
  const missing: string[] = [];
  for (const placement of scene.sprites) {
    const atlas = resolveAtlas(placement.spriteId);
    const image = resolveImage(placement.spriteId);
    if (!atlas || !image) {
      missing.push(placement.spriteId);
      continue;
    }
    let state: SpriteAnimationState;
    try {
      state = createSpriteAnimationState(atlas, placement.animation);
    } catch {
      missing.push(`${placement.spriteId}:${placement.animation ?? "(default)"}`);
      continue;
    }
    handles.push({ placement, atlas, image, state });
  }
  return { handles, missing };
}

/** Продвигает все анимации сцены на dt (мс). */
export function advanceSceneSprites(handles: RuntimeSpriteHandle[], deltaMs: number): void {
  for (const handle of handles) {
    advanceSpriteAnimation(handle.atlas, handle.state, deltaMs, handle.placement.playing);
  }
}

/** Экранный прямоугольник hitbox текущего кадра с учётом origin и flips. */
export function computeSpriteHitboxScreenRect(
  placement: RemakeSceneSprite,
  frame: SpriteAtlasFrame,
): SpriteHitbox | null {
  const hitbox = frame.hitbox;
  if (!hitbox) return null;
  let x = hitbox.x;
  if (placement.hflip) x = frame.width - (hitbox.x + hitbox.width);
  let y = hitbox.y;
  if (placement.vflip) y = frame.height - (hitbox.y + hitbox.height);
  return {
    x: Math.round(placement.x - frame.originX + x),
    y: Math.round(placement.y - frame.originY + y),
    width: hitbox.width,
    height: hitbox.height,
  };
}

/** Возвращает кадр анимации по времени elapsedMs (без изменения состояния). */
export function resolveSpriteAnimationFrameAtTime(
  atlas: SpriteAtlas,
  animationName: string | undefined,
  elapsedMs: number,
): { frame: SpriteAtlasFrame; frameIndex: number; animationFrameIndex: number } {
  return resolveSpriteAnimationFrame(atlas, { animation: animationName ?? Object.keys(atlas.animations)[0], elapsedMs });
}

/**
 * Рисует кадр атласа с точкой привязки origin в (anchorX, anchorY) с учётом flips.
 * Используется сценами (7.2) и динамическими сущностями игрового слоя (7.6).
 */
export function drawAtlasFrame(
  ctx: RemakeDrawContext,
  image: CanvasImageSource,
  frame: SpriteAtlasFrame,
  anchorX: number,
  anchorY: number,
  hflip = false,
  vflip = false,
): void {
  const drawAtOriginX = -frame.originX;
  const drawAtOriginY = -frame.originY;
  const canTransform =
    typeof ctx.save === "function" &&
    typeof ctx.restore === "function" &&
    typeof ctx.translate === "function" &&
    typeof ctx.scale === "function";
  if (canTransform) {
    ctx.save!();
    ctx.translate!(anchorX, anchorY);
    if (hflip || vflip) ctx.scale!(hflip ? -1 : 1, vflip ? -1 : 1);
    ctx.drawImage(
      image,
      frame.x,
      frame.y,
      frame.width,
      frame.height,
      drawAtOriginX,
      drawAtOriginY,
      frame.width,
      frame.height,
    );
    ctx.restore!();
    return;
  }
  // Fallback для минимальных контекстов без трансформаций: рисуем без flips.
  ctx.drawImage(
    image,
    frame.x,
    frame.y,
    frame.width,
    frame.height,
    anchorX + drawAtOriginX,
    anchorY + drawAtOriginY,
    frame.width,
    frame.height,
  );
}

function drawSpriteHandle(ctx: RemakeDrawContext, handle: RuntimeSpriteHandle): void {
  const { frame } = resolveSpriteAnimationFrame(handle.atlas, handle.state);
  const { placement, image } = handle;
  drawAtlasFrame(
    ctx,
    image,
    frame,
    placement.x,
    placement.y,
    placement.hflip,
    placement.vflip,
  );
}

/**
 * Рисует только спрайты сцены в порядке layer/zIndex (без очистки и фона).
 * Используется, когда фон уже отрисован (например, кадром тайлового уровня 7.3).
 */
export function drawSceneSprites(
  ctx: RemakeDrawContext,
  scene: RemakeScene,
  handles: RuntimeSpriteHandle[],
): number {
  const byPlacement = new Map<RemakeSceneSprite, RuntimeSpriteHandle>();
  for (const handle of handles) byPlacement.set(handle.placement, handle);
  let spritesDrawn = 0;
  const drawLayer = (layer: "back" | "front") => {
    for (const { placement } of sortSceneSprites(scene.sprites, layer)) {
      const handle = byPlacement.get(placement);
      if (!handle) continue;
      drawSpriteHandle(ctx, handle);
      spritesDrawn++;
    }
  };
  drawLayer("back");
  drawLayer("front");
  return spritesDrawn;
}

/**
 * Рисует сцену целиком: чёрный фон → слой back → фоновая картинка → слой front.
 * Спрайты внутри слоя сортируются по zIndex (стабильно).
 */
export function drawSceneWithSprites(
  ctx: RemakeDrawContext,
  pack: RemakePack,
  scene: RemakeScene,
  resolveImage: (assetPath: string) => CanvasImageSource | undefined,
  handles: RuntimeSpriteHandle[],
): SceneDrawResult & { spritesDrawn: number } {
  ctx.imageSmoothingEnabled = false;
  ctx.fillStyle = "#000000";
  ctx.fillRect(0, 0, pack.viewport.width, pack.viewport.height);

  const byPlacement = new Map<RemakeSceneSprite, RuntimeSpriteHandle>();
  for (const handle of handles) byPlacement.set(handle.placement, handle);
  let spritesDrawn = 0;
  const drawLayer = (layer: "back" | "front") => {
    for (const { placement } of sortSceneSprites(scene.sprites, layer)) {
      const handle = byPlacement.get(placement);
      if (!handle) continue;
      drawSpriteHandle(ctx, handle);
      spritesDrawn++;
    }
  };

  drawLayer("back");
  const background = drawSceneBackground(ctx, scene, resolveImage);
  drawLayer("front");
  return { ...background, spritesDrawn };
}
