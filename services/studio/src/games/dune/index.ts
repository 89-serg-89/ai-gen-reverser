// Этап 7.6: адаптер целевой игры Dune — связывает данные gameplay.json, спрайты/фон/уровень
// и звуковые id пака с общим вертикальным срезом (title → menu → mission → victory/defeat).

import type { GameplayAsset } from "@ai-gen-reverser/contracts/gameplay.js";
import type { LevelAsset, RemakePack } from "@ai-gen-reverser/contracts/remake-pack.js";
import type {
  GameEntityDefinition,
  GameEntityPlacement,
  GameSliceDefinition,
} from "@ai-gen-reverser/runtime/remake/game-runtime.js";
import {
  defaultAnimationForSprite,
  deriveGameRules,
  findLevelScene,
  findTitleScene,
} from "../generic.js";

const DUNE_PLAYER_DEFAULT: GameEntityDefinition = {
  id: "missile",
  name: "Missile",
  sprite: "missile",
  faction: "player",
  speed: 96,
  width: 16,
  height: 16,
  stats: {
    hp: 3,
    damage: 1,
    fireCooldownMs: 180,
    projectileSpeed: 240,
    projectileLifeMs: 1200,
  },
};

const DUNE_ENEMY_DEFAULT: GameEntityDefinition = {
  id: "raider",
  name: "Raider",
  sprite: "explosion",
  faction: "enemy",
  speed: 24,
  width: 16,
  height: 16,
  stats: {
    hp: 1,
    contactDamage: 1,
    contactCooldownMs: 800,
  },
};

export interface CreateDuneSliceInput {
  pack: RemakePack;
  gameplay?: GameplayAsset | null;
  levelAssets?: ReadonlyMap<string, LevelAsset>;
}

function withDefaultAnimation(
  pack: RemakePack,
  entity: GameEntityDefinition,
): GameEntityDefinition {
  if (entity.animation !== undefined || entity.sprite === undefined) return entity;
  const animation = defaultAnimationForSprite(pack, entity.sprite);
  return animation !== undefined ? { ...entity, animation } : entity;
}

/** Строит вертикальный срез Dune из пака, gameplay-ассета и опционального уровня. */
export function createDuneSlice(input: CreateDuneSliceInput): GameSliceDefinition {
  const { pack } = input;
  const gameplay = input.gameplay ?? null;
  const titleScene = findTitleScene(pack);
  const levelEntry = findLevelScene(pack, input.levelAssets ?? new Map());
  const level = levelEntry?.level ?? null;

  const entities: Record<string, GameEntityDefinition> = {};
  for (const [id, entity] of Object.entries(gameplay?.entities ?? {})) {
    entities[id] = withDefaultAnimation(pack, {
      id,
      ...(entity.name !== undefined ? { name: entity.name } : {}),
      ...(entity.sprite !== undefined ? { sprite: entity.sprite } : {}),
      faction: entity.faction,
      stats: { ...entity.stats },
      ...(entity.speed !== undefined ? { speed: entity.speed } : {}),
      ...(entity.attackRange !== undefined ? { attackRange: entity.attackRange } : {}),
      ...(entity.width !== undefined ? { width: entity.width } : {}),
      ...(entity.height !== undefined ? { height: entity.height } : {}),
    });
  }

  const hasPlayerDefinition = Object.values(entities).some((entity) => entity.faction === "player");
  if (!hasPlayerDefinition) {
    const playerId = DUNE_PLAYER_DEFAULT.id;
    entities[playerId] = withDefaultAnimation(pack, { ...DUNE_PLAYER_DEFAULT, stats: { ...DUNE_PLAYER_DEFAULT.stats } });
  }
  const hasEnemyDefinition = Object.values(entities).some((entity) => entity.faction === "enemy");
  if (!hasEnemyDefinition) {
    const enemyId = Object.hasOwn(entities, DUNE_ENEMY_DEFAULT.id) ? `${DUNE_ENEMY_DEFAULT.id}_unit` : DUNE_ENEMY_DEFAULT.id;
    entities[enemyId] = withDefaultAnimation(pack, {
      ...DUNE_ENEMY_DEFAULT,
      id: enemyId,
      stats: { ...DUNE_ENEMY_DEFAULT.stats },
    });
  }

  const initialEntities: GameEntityPlacement[] = [];
  for (const placement of gameplay?.initialState.entities ?? []) {
    if (!Object.hasOwn(entities, placement.type)) continue;
    initialEntities.push({
      ...(placement.id !== undefined ? { id: placement.id } : {}),
      type: placement.type,
      x: placement.x,
      y: placement.y,
      stats: { ...placement.stats },
    });
  }

  const playerType =
    (gameplay?.rules.player && Object.hasOwn(entities, gameplay.rules.player)
      ? gameplay.rules.player
      : undefined) ??
    Object.values(entities).find((entity) => entity.faction === "player")?.id ??
    "missile";
  const enemyTypes = Object.values(entities)
    .filter((entity) => entity.faction === "enemy")
    .map((entity) => entity.id);
  const enemyType = enemyTypes[0] ?? "raider";

  const spawnX = level?.spawn?.x ?? 48;
  const spawnY = level?.spawn?.y ?? 112;
  const hasPlayerPlacement = initialEntities.some(
    (placement) => entities[placement.type]?.faction === "player",
  );
  if (!hasPlayerPlacement) {
    initialEntities.unshift({
      id: "player",
      type: playerType,
      x: spawnX,
      y: spawnY,
      stats: {},
    });
  }
  const hasEnemyPlacement = initialEntities.some(
    (placement) => entities[placement.type]?.faction === "enemy",
  );
  if (!hasEnemyPlacement) {
    const arenaWidth = level ? level.widthTiles * level.tileWidth : pack.viewport.width;
    const arenaHeight = level ? level.heightTiles * level.tileHeight : pack.viewport.height;
    const baseX = Math.max(spawnX + 64, Math.min(arenaWidth - 48, 220));
    const baseY = Math.max(16, Math.min(arenaHeight - 32, spawnY));
    initialEntities.push(
      { id: "raider-1", type: enemyType, x: baseX, y: baseY, stats: {} },
      {
        id: "raider-2",
        type: enemyType,
        x: Math.min(arenaWidth - 24, baseX + 44),
        y: Math.max(16, Math.min(arenaHeight - 32, baseY + 32)),
        stats: {},
      },
    );
  }

  const derivedRules = gameplay
    ? deriveGameRules(gameplay, level)
    : { victory: "defeatEnemies" as const, defeat: ["playerDead" as const], enemyChase: true };
  const sfxIds = new Set(pack.audio.sfx.map((event) => event.id));
  const titleMusic = titleScene?.music;
  const levelMusic = levelEntry?.scene.music ?? titleMusic;

  return {
    game: pack.game,
    title: pack.title ?? "Dune: The Battle for Arrakis — Remake",
    viewport: { width: pack.viewport.width, height: pack.viewport.height },
    ...(titleScene ? { titleSceneId: titleScene.id, menuSceneId: titleScene.id, backgroundSceneId: titleScene.id } : {}),
    ...(levelEntry
      ? { levelSceneId: levelEntry.scene.id, levelId: levelEntry.level.id, level: levelEntry.level }
      : {}),
    entities,
    playerType,
    initialEntities,
    initialVariables: { ...(gameplay?.initialState.variables ?? {}) },
    rules: { ...derivedRules, enemyChase: true },
    audio: {
      ...(titleMusic ? { titleMusic, menuMusic: titleMusic } : {}),
      ...(levelMusic ? { levelMusic } : {}),
      ...(sfxIds.has("missionSelect") ? { startSfx: "missionSelect" } : {}),
      ...(sfxIds.has("titleCue") ? { victorySfx: "titleCue" } : {}),
    },
    labels: {
      missionName: levelEntry?.level.title ?? "Arrakis",
      subtitle: "Dune: The Battle for Arrakis — Remake",
    },
  };
}
