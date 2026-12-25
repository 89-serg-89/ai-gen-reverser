// Этап 7.6: отрисовка динамических сущностей вертикального среза (атласы 7.2 + камера 7.3).
// Без Node/DOM-зависимостей: работает с RemakeDrawContext и CanvasImageSource.

import type { SpriteAtlas } from "@ai-gen-reverser/contracts/remake-pack.js";
import type { GameEntityState, GameProjectileState } from "./game-runtime.js";
import type { RemakeDrawContext } from "./renderer.js";
import { drawAtlasFrame, resolveSpriteAnimationFrameAtTime } from "./sprite-runtime.js";

export interface EntitySpriteSources {
  resolveAtlas(spriteId: string): SpriteAtlas | undefined;
  resolveImage(spriteId: string): CanvasImageSource | undefined;
  /** Этап 13.2: подмена спрайта сущности слоем bindings (логика/состояние не меняются). */
  resolveSpriteId?(entity: GameEntityState): string | undefined;
}

/**
 * Рисует живые сущности в мировых координатах со смещением камеры.
 * Сортировка стабильная: слой zIndex → исходный порядок. Возвращает число нарисованных.
 */
export function drawRuntimeEntities(
  ctx: RemakeDrawContext,
  entities: readonly GameEntityState[],
  camera: { x: number; y: number },
  sources: EntitySpriteSources,
): number {
  let drawn = 0;
  const ordered = entities
    .map((entity, index) => ({ entity, index }))
    .filter(({ entity }) => entity.alive)
    .sort((a, b) => {
      if (a.entity.zIndex !== b.entity.zIndex) return a.entity.zIndex - b.entity.zIndex;
      return a.index - b.index;
    });
  for (const { entity } of ordered) {
    const spriteId = sources.resolveSpriteId?.(entity) ?? entity.sprite;
    if (!spriteId) continue;
    const atlas = sources.resolveAtlas(spriteId);
    const image = sources.resolveImage(spriteId);
    if (!atlas || !image) continue;
    const animationName =
      entity.animation !== undefined && Object.hasOwn(atlas.animations, entity.animation)
        ? entity.animation
        : Object.keys(atlas.animations)[0];
    if (!animationName) continue;
    let resolved: ReturnType<typeof resolveSpriteAnimationFrameAtTime>;
    try {
      resolved = resolveSpriteAnimationFrameAtTime(atlas, animationName, entity.animationMs);
    } catch {
      continue;
    }
    drawAtlasFrame(
      ctx,
      image,
      resolved.frame,
      Math.round(entity.x - camera.x),
      Math.round(entity.y - camera.y),
      entity.hflip,
      entity.vflip,
    );
    drawn++;
  }
  return drawn;
}

/** Рисует снаряды без спрайтов (простые прямоугольники/квадраты цвета фракции). */
export function drawRuntimeProjectiles(
  ctx: RemakeDrawContext,
  projectiles: readonly GameProjectileState[],
  camera: { x: number; y: number },
): number {
  let drawn = 0;
  const canDraw = typeof ctx.fillRect === "function";
  if (!canDraw) return 0;
  for (const projectile of projectiles) {
    if (!projectile.alive) continue;
    ctx.fillStyle = projectile.faction === "player" ? "#7fe3ff" : "#ff7a5c";
    const size = Math.max(2, Math.round(projectile.radius * 2));
    ctx.fillRect(
      Math.round(projectile.x - projectile.radius - camera.x),
      Math.round(projectile.y - projectile.radius - camera.y),
      size,
      size,
    );
    drawn++;
  }
  return drawn;
}
