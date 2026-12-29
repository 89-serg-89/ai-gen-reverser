// Этап 7.6: обобщённый адаптер игры (fallback для любой игры с gameplay-ассетом).
// Строит GameSliceDefinition из Remake Pack, gameplay.json и (опционально) уровня.

import type { GameplayAsset, GameplayEntity } from "@ai-gen-reverser/contracts/gameplay.js";
import type { LevelAsset, RemakePack, RemakeScene } from "@ai-gen-reverser/contracts/remake-pack.js";
import type {
  GameDefeatCondition,
  GameEntityDefinition,
  GameEntityPlacement,
  GameSliceDefinition,
  GameVictoryCondition,
} from "@ai-gen-reverser/runtime/remake/game-runtime.js";

export function defaultAnimationForSprite(pack: RemakePack, spriteId: string | undefined): string | undefined {
  if (!spriteId) return undefined;
  const sprite = pack.sprites.find((entry) => entry.id === spriteId);
  return sprite?.animations[0];
}

export function findTitleScene(pack: RemakePack): RemakeScene | undefined {
  return pack.scenes.find((scene) => scene.kind === "title") ?? pack.scenes[0];
}

export function findLevelScene(
  pack: RemakePack,
  levelAssets: ReadonlyMap<string, LevelAsset>,
): { scene: RemakeScene; level: LevelAsset } | undefined {
  for (const scene of pack.scenes) {
    if (scene.kind !== "level" || !scene.levelId) continue;
    const level = levelAssets.get(scene.levelId);
    if (level) return { scene, level };
  }
  for (const entry of pack.levels) {
    const level = levelAssets.get(entry.id);
    if (!level) continue;
    const scene = pack.scenes.find((candidate) => candidate.levelId === entry.id);
    if (scene) return { scene, level };
    return {
      // Синтетическая сцена без фона: рендерер уровня использует level-ассет.
      scene: { id: entry.id, kind: "level", title: entry.title, levelId: entry.id, sprites: [] },
      level,
    };
  }
  return undefined;
}

function entityDefinitionFromGameplay(
  id: string,
  entity: GameplayEntity,
  pack: RemakePack,
): GameEntityDefinition {
  const animation = defaultAnimationForSprite(pack, entity.sprite);
  return {
    id,
    ...(entity.name !== undefined ? { name: entity.name } : {}),
    ...(entity.sprite !== undefined ? { sprite: entity.sprite } : {}),
    ...(animation !== undefined ? { animation } : {}),
    faction: entity.faction,
    stats: { ...entity.stats },
    ...(entity.speed !== undefined ? { speed: entity.speed } : {}),
    ...(entity.attackRange !== undefined ? { attackRange: entity.attackRange } : {}),
    ...(entity.width !== undefined ? { width: entity.width } : {}),
    ...(entity.height !== undefined ? { height: entity.height } : {}),
  };
}

function parseDurationMs(text: string | undefined): number | undefined {
  if (!text) return undefined;
  const match = /(\d+(?:\.\d+)?)\s*(ms|мс|s|sec|с)\b/i.exec(text);
  if (!match) return undefined;
  const value = Number.parseFloat(match[1]);
  if (!Number.isFinite(value) || value <= 0) return undefined;
  return /^ms$|^мс$/i.test(match[2]) ? Math.round(value) : Math.round(value * 1000);
}

/** Выводит правила победы/поражения из строк gameplay.rules + констант/переменных. */
export function deriveGameRules(
  gameplay: GameplayAsset | null,
  level: LevelAsset | null,
): {
  victory: GameVictoryCondition;
  defeat: GameDefeatCondition[];
  missionMs?: number;
  goal?: { x: number; y: number; width: number; height: number };
  enemyChase: boolean;
} {
  const rules = gameplay?.rules ?? {};
  const victoryText = (rules.victoryCondition ?? "").toLowerCase();
  const defeatText = (rules.defeatCondition ?? "").toLowerCase();
  const placements = gameplay?.initialState.entities ?? [];
  const definitions = gameplay?.entities ?? {};

  let victory: GameVictoryCondition;
  if (victoryText.includes("collect")) victory = "collectAll";
  else if (victoryText.includes("reach") || victoryText.includes("goal") || victoryText.includes("цель"))
    victory = "reachGoal";
  else if (victoryText.includes("survive") || victoryText.includes("выжи")) victory = "surviveMs";
  else if (
    victoryText.includes("defeat") ||
    victoryText.includes("destroy") ||
    victoryText.includes("eliminate") ||
    victoryText.includes("enem") ||
    victoryText.includes("враг") ||
    victoryText.includes("уничтож")
  ) {
    victory = "defeatEnemies";
  } else {
    const hasEnemies = placements.some(
      (placement) => definitions[placement.type]?.faction === "enemy",
    );
    const hasCollectibles = placements.some((placement) => {
      const definition = definitions[placement.type];
      if (!definition || definition.faction !== "neutral") return false;
      const stats = { ...definition.stats, ...placement.stats };
      return (stats.collectible ?? 0) > 0;
    });
    victory = hasEnemies ? "defeatEnemies" : hasCollectibles ? "collectAll" : "reachGoal";
  }

  const defeat: GameDefeatCondition[] = [];
  if (defeatText.includes("timeout") || defeatText.includes("время") || defeatText.includes("timer")) {
    defeat.push("timeout");
  }
  if (
    defeat.length === 0 ||
    defeatText.includes("dead") ||
    defeatText.includes("kill") ||
    defeatText.includes("hp") ||
    defeatText.includes("игрок") ||
    defeatText.includes("player")
  ) {
    defeat.unshift("playerDead");
  }
  if (defeat.length === 0) defeat.push("playerDead");

  const constants = gameplay?.constants ?? {};
  const variables = gameplay?.initialState.variables ?? {};
  const missionMs =
    constants.missionMs ??
    variables.missionMs ??
    (constants.missionSeconds !== undefined ? constants.missionSeconds * 1000 : undefined) ??
    parseDurationMs(rules.victoryCondition) ??
    parseDurationMs(rules.defeatCondition) ??
    (victory === "surviveMs" ? 30000 : undefined);

  let goal: { x: number; y: number; width: number; height: number } | undefined;
  if (victory === "reachGoal") {
    const width = constants.goalWidth ?? variables.goalWidth ?? 16;
    const height = constants.goalHeight ?? variables.goalHeight ?? 16;
    const x =
      constants.goalX ??
      variables.goalX ??
      (level ? level.widthTiles * level.tileWidth - width - 8 : 304 - width);
    const y = constants.goalY ?? variables.goalY ?? 16;
    goal = { x, y, width, height };
  }

  return {
    victory,
    defeat,
    ...(missionMs !== undefined && missionMs > 0 ? { missionMs } : {}),
    ...(goal ? { goal } : {}),
    enemyChase: variables.enemyChase !== 0,
  };
}

export interface CreateGameSliceInput {
  pack: RemakePack;
  gameplay?: GameplayAsset | null;
  levelAssets?: ReadonlyMap<string, LevelAsset>;
}

/** Строит определение вертикального среза для игры без специализированного адаптера. */
export function createGenericSlice(input: CreateGameSliceInput): GameSliceDefinition {
  const { pack } = input;
  const gameplay = input.gameplay ?? null;
  const titleScene = findTitleScene(pack);
  const levelEntry = findLevelScene(pack, input.levelAssets ?? new Map());
  const flowStepFor = (phase: string) => pack.screenFlow?.steps.find((step) => step.phase === phase);
  const sceneIdForPhase = (phase: string): string | undefined =>
    flowStepFor(phase)?.sceneId ?? pack.scenes.find((scene) => scene.kind === phase)?.id;
  const titleSceneId = sceneIdForPhase("title") ?? titleScene?.id;
  const menuSceneId = sceneIdForPhase("menu") ?? titleSceneId;
  const selectSceneId = sceneIdForPhase("select");
  const briefingSceneId = sceneIdForPhase("briefing");
  const hudSceneId = sceneIdForPhase("hud");
  const victorySceneId = sceneIdForPhase("victory");
  const defeatSceneId = sceneIdForPhase("defeat");
  const selectScene = selectSceneId ? pack.scenes.find((scene) => scene.id === selectSceneId) : undefined;
  const menuScene = menuSceneId ? pack.scenes.find((scene) => scene.id === menuSceneId) : undefined;
  const briefingScene = briefingSceneId
    ? pack.scenes.find((scene) => scene.id === briefingSceneId)
    : undefined;
  const victoryScene = victorySceneId
    ? pack.scenes.find((scene) => scene.id === victorySceneId)
    : undefined;
  const defeatScene = defeatSceneId ? pack.scenes.find((scene) => scene.id === defeatSceneId) : undefined;
  const screenOptions = selectScene?.options?.map((option) => ({ id: option.id, label: option.label })) ?? [];
  const hudScene = hudSceneId ? pack.scenes.find((scene) => scene.id === hudSceneId) : undefined;
  const entities: Record<string, GameEntityDefinition> = {};
  for (const [id, entity] of Object.entries(gameplay?.entities ?? {})) {
    entities[id] = entityDefinitionFromGameplay(id, entity, pack);
  }
  const initialEntities: GameEntityPlacement[] = (gameplay?.initialState.entities ?? []).map(
    (placement) => ({
      ...(placement.id !== undefined ? { id: placement.id } : {}),
      type: placement.type,
      x: placement.x,
      y: placement.y,
      stats: { ...placement.stats },
    }),
  );
  const rules = deriveGameRules(gameplay, levelEntry?.level ?? null);
  const playerType =
    gameplay?.rules.player ??
    Object.entries(entities).find(([, definition]) => definition.faction === "player")?.[0];
  return {
    game: pack.game,
    title: pack.title ?? pack.game,
    viewport: { width: pack.viewport.width, height: pack.viewport.height },
    ...(titleSceneId ? { titleSceneId } : {}),
    ...(menuSceneId ? { menuSceneId } : {}),
    ...(selectSceneId ? { selectSceneId } : {}),
    ...(briefingSceneId ? { briefingSceneId } : {}),
    ...(hudSceneId ? { hudSceneId } : {}),
    ...(victorySceneId ? { victorySceneId } : {}),
    ...(defeatSceneId ? { defeatSceneId } : {}),
    ...(pack.screenFlow ? { screenFlow: pack.screenFlow } : {}),
    ...(screenOptions.length > 0 ? { screenOptions } : {}),
    ...(hudSceneId ?? titleSceneId ? { backgroundSceneId: hudSceneId ?? titleSceneId } : {}),
    ...(levelEntry
      ? { levelSceneId: levelEntry.scene.id, levelId: levelEntry.level.id, level: levelEntry.level }
      : {}),
    entities,
    ...(playerType !== undefined ? { playerType } : {}),
    initialEntities,
    initialVariables: { ...(gameplay?.initialState.variables ?? {}) },
    rules,
    audio: buildGenericAudio(
      pack,
      {
        title: titleScene,
        menu: menuScene,
        select: selectScene,
        briefing: briefingScene,
        hud: hudScene,
        level: levelEntry?.scene,
        victory: victoryScene,
        defeat: defeatScene,
      },
    ),
  };
}

function buildGenericAudio(
  pack: RemakePack,
  scenes: {
    title?: RemakeScene;
    menu?: RemakeScene;
    select?: RemakeScene;
    briefing?: RemakeScene;
    hud?: RemakeScene;
    level?: RemakeScene;
    victory?: RemakeScene;
    defeat?: RemakeScene;
  },
): GameSliceDefinition["audio"] {
  const audio: NonNullable<GameSliceDefinition["audio"]> = {};
  const set = <K extends keyof NonNullable<GameSliceDefinition["audio"]>>(
    key: K,
    value: string | undefined,
  ): void => {
    if (value !== undefined && value.length > 0) audio[key] = value;
  };
  const levelMusic =
    (scenes.hud?.kind === "hud" ? scenes.hud.music : undefined) ??
    (scenes.level?.kind === "level" ? scenes.level.music : undefined);
  set("titleMusic", scenes.title?.music);
  set("menuMusic", scenes.menu?.kind === "menu" ? scenes.menu.music : undefined);
  set("selectMusic", scenes.select?.kind === "select" ? scenes.select.music : undefined);
  set("briefingMusic", scenes.briefing?.kind === "briefing" ? scenes.briefing.music : undefined);
  set("levelMusic", levelMusic);
  set("victoryMusic", scenes.victory?.kind === "victory" ? scenes.victory.music : undefined);
  set("defeatMusic", scenes.defeat?.kind === "defeat" ? scenes.defeat.music : undefined);
  const cues = pack.audio.cues;
  if (cues) {
    set("startSfx", cues.start);
    set("shotSfx", cues.shot);
    set("hitSfx", cues.hit);
    set("enemyDownSfx", cues.enemyDown);
    set("victorySfx", cues.victory);
    set("defeatSfx", cues.defeat);
  }
  return Object.keys(audio).length > 0 ? audio : undefined;
}
