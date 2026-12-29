// Этап 7.6: обобщённый адаптер игры (fallback для любой игры с gameplay-ассетом).
// Строит GameSliceDefinition из Remake Pack, gameplay.json и (опционально) уровня.

import type {
  GameModel,
  GameModelCondition,
  GameModelMission,
  GameModelSceneCooperation,
} from "@ai-gen-reverser/contracts/game-model.js";
import { resolveGameModelScenes } from "@ai-gen-reverser/contracts/game-model.js";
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

export function selectGameModelMission(
  model: GameModel,
): { missionId: string; mission: GameModelMission } | null {
  const missionId =
    model.startMission !== undefined && Object.hasOwn(model.missions, model.startMission)
      ? model.startMission
      : Object.keys(model.missions)[0];
  if (missionId === undefined) return null;
  const mission = Object.hasOwn(model.missions, missionId) ? model.missions[missionId] : undefined;
  return mission ? { missionId, mission } : null;
}

function collectConditions(condition: GameModelCondition, out: GameModelCondition[]): void {
  out.push(condition);
  // Совместимый маппинг не разворачивает отрицание: `not` не считается
  // подтверждением вложенного условия (иначе смысл инвертируется).
  if (condition.kind === "allOf" || condition.kind === "anyOf") {
    for (const child of condition.conditions) collectConditions(child, out);
  }
}

/** Совместимый маппинг условий модели в ограниченные правила GameSliceRules (17.1). */
export function deriveGameRulesFromGameModel(
  model: GameModel,
  mission: GameModelMission,
): {
  victory: GameVictoryCondition;
  defeat: GameDefeatCondition[];
  missionMs?: number;
  goal?: { x: number; y: number; width: number; height: number };
  enemyChase: boolean;
} {
  const map = model.maps[mission.mapId];
  const victoryConditions: GameModelCondition[] = [];
  for (const condition of mission.victory.conditions) collectConditions(condition, victoryConditions);
  const defeatConditions: GameModelCondition[] = [];
  for (const condition of mission.defeat.conditions) collectConditions(condition, defeatConditions);

  let victory: GameVictoryCondition = "defeatEnemies";
  let goal: { x: number; y: number; width: number; height: number } | undefined;
  const goalCondition = victoryConditions.find(
    (condition): condition is Extract<GameModelCondition, { kind: "entityInZone" }> =>
      condition.kind === "entityInZone",
  );
  const surviveCondition = victoryConditions.find(
    (condition): condition is Extract<GameModelCondition, { kind: "timeElapsed" }> =>
      condition.kind === "timeElapsed",
  );
  if (goalCondition && map) {
    const zone = map.zones.find((candidate) => candidate.id === goalCondition.zoneId);
    if (zone) {
      victory = "reachGoal";
      goal = {
        x: zone.x * map.cellWidth,
        y: zone.y * map.cellHeight,
        width: zone.width * map.cellWidth,
        height: zone.height * map.cellHeight,
      };
    }
  }
  if (!goal && surviveCondition) {
    victory = "surviveMs";
  }
  if (victory === "defeatEnemies") {
    const hasCollect = victoryConditions.some(
      (condition) => condition.kind === "resourceCollected",
    );
    if (hasCollect) victory = "collectAll";
  }

  const defeat: GameDefeatCondition[] = [];
  if (
    defeatConditions.some(
      (condition) =>
        condition.kind === "entityDefeated" && condition.faction === "player",
    )
  ) {
    defeat.push("playerDead");
  }
  const timeoutCondition = defeatConditions.find(
    (condition): condition is Extract<GameModelCondition, { kind: "timeElapsed" }> =>
      condition.kind === "timeElapsed",
  );
  if (timeoutCondition) defeat.push("timeout");
  if (defeat.length === 0) defeat.push("playerDead");

  let missionMs: number | undefined = timeoutCondition?.ms ?? surviveCondition?.ms;
  if (missionMs === undefined) {
    const variableMs = mission.variables.missionMs;
    if (typeof variableMs === "number" && Number.isFinite(variableMs) && variableMs > 0) {
      missionMs = variableMs;
    }
  }
  if (victory === "surviveMs" && missionMs === undefined) missionMs = 30000;

  return {
    victory,
    defeat,
    ...(missionMs !== undefined && missionMs > 0 ? { missionMs } : {}),
    ...(goal ? { goal } : {}),
    enemyChase: mission.variables.enemyChase !== 0,
  };
}

function modelEntityDefinitions(
  model: GameModel,
  mission: GameModelMission,
): Record<string, GameEntityDefinition> {
  const map = model.maps[mission.mapId];
  const entities: Record<string, GameEntityDefinition> = {};
  for (const [id, unit] of Object.entries(model.units)) {
    entities[id] = {
      id,
      ...(unit.name !== undefined ? { name: unit.name } : {}),
      ...(unit.sprite !== undefined ? { sprite: unit.sprite } : {}),
      ...(unit.animation !== undefined ? { animation: unit.animation } : {}),
      faction: unit.faction,
      stats: { hp: unit.hp, ...unit.stats },
      speed: unit.speed,
      ...(unit.attackRange !== undefined ? { attackRange: unit.attackRange } : {}),
      width: unit.width,
      height: unit.height,
    };
  }
  if (map) {
    for (const [id, building] of Object.entries(model.buildings)) {
      entities[id] = {
        id,
        ...(building.name !== undefined ? { name: building.name } : {}),
        ...(building.sprite !== undefined ? { sprite: building.sprite } : {}),
        ...(building.animation !== undefined ? { animation: building.animation } : {}),
        faction: building.faction,
        stats: { hp: building.hp, ...building.stats },
        speed: 0,
        width: building.footprint.width * map.cellWidth,
        height: building.footprint.height * map.cellHeight,
      };
    }
  }
  return entities;
}

function modelPlacementPosition(
  model: GameModel,
  mission: GameModelMission,
  placement: {
    x?: number;
    y?: number;
    cell?: { x: number; y: number };
    zoneId?: string;
  },
): { x: number; y: number } {
  const map = model.maps[mission.mapId];
  const cellWidth = map?.cellWidth ?? 8;
  const cellHeight = map?.cellHeight ?? 8;
  if (placement.x !== undefined && placement.y !== undefined) {
    return { x: placement.x, y: placement.y };
  }
  if (placement.cell) {
    return { x: placement.cell.x * cellWidth, y: placement.cell.y * cellHeight };
  }
  if (placement.zoneId && map) {
    const zone = map.zones.find((candidate) => candidate.id === placement.zoneId);
    if (zone) {
      return {
        x: zone.x * cellWidth + (zone.width * cellWidth) / 2,
        y: zone.y * cellHeight + (zone.height * cellHeight) / 2,
      };
    }
  }
  return { x: 0, y: 0 };
}

export interface CreateGameSliceInput {
  pack: RemakePack;
  gameplay?: GameplayAsset | null;
  gameModel?: GameModel | null;
  levelAssets?: ReadonlyMap<string, LevelAsset>;
}

/** Строит определение вертикального среза для игры без специализированного адаптера. */
export function createGenericSlice(input: CreateGameSliceInput): GameSliceDefinition {
  const { pack } = input;
  const gameplay = input.gameplay ?? null;
  const gameModel = input.gameModel ?? null;
  const modelMission = gameModel ? selectGameModelMission(gameModel) : null;
  const modelScenes: GameModelSceneCooperation =
    gameModel && modelMission
      ? resolveGameModelScenes(gameModel, modelMission.missionId)
      : (gameModel?.scenes ?? {});
  const titleScene = findTitleScene(pack);
  const levelEntry = findLevelScene(pack, input.levelAssets ?? new Map());
  const flowStepFor = (phase: string) => pack.screenFlow?.steps.find((step) => step.phase === phase);
  const modelSceneFor = (phase: string): string | undefined => {
    const candidate = modelScenes[phase as keyof GameModelSceneCooperation];
    if (candidate !== undefined && pack.scenes.some((scene) => scene.id === candidate)) {
      return candidate;
    }
    return undefined;
  };
  const sceneIdForPhase = (phase: string): string | undefined =>
    modelSceneFor(phase) ??
    flowStepFor(phase)?.sceneId ??
    pack.scenes.find((scene) => scene.kind === phase)?.id;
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
  let initialEntities: GameEntityPlacement[] = [];
  let rules: GameSliceDefinition["rules"];
  let initialVariables: Record<string, number> = {};
  let playerType: string | undefined;
  let labels: GameSliceDefinition["labels"];
  if (gameModel && modelMission) {
    Object.assign(entities, modelEntityDefinitions(gameModel, modelMission.mission));
    initialEntities = modelMission.mission.placements.map((placement, index) => {
      const position = modelPlacementPosition(gameModel, modelMission.mission, placement);
      return {
        id: placement.id ?? `${placement.type}_${index}`,
        type: placement.type,
        x: position.x,
        y: position.y,
        ...(placement.stats !== undefined ? { stats: { ...placement.stats } } : {}),
      };
    });
    rules = deriveGameRulesFromGameModel(gameModel, modelMission.mission);
    initialVariables = { ...modelMission.mission.variables };
    playerType =
      modelMission.mission.playerUnitType ??
      Object.entries(entities).find(([, definition]) => definition.faction === "player")?.[0];
    if (modelMission.mission.name !== undefined) {
      labels = { missionName: modelMission.mission.name };
    }
  } else {
    for (const [id, entity] of Object.entries(gameplay?.entities ?? {})) {
      entities[id] = entityDefinitionFromGameplay(id, entity, pack);
    }
    initialEntities = (gameplay?.initialState.entities ?? []).map((placement) => ({
      ...(placement.id !== undefined ? { id: placement.id } : {}),
      type: placement.type,
      x: placement.x,
      y: placement.y,
      stats: { ...placement.stats },
    }));
    rules = deriveGameRules(gameplay, levelEntry?.level ?? null);
    playerType =
      gameplay?.rules.player ??
      Object.entries(entities).find(([, definition]) => definition.faction === "player")?.[0];
    initialVariables = { ...(gameplay?.initialState.variables ?? {}) };
  }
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
    initialVariables,
    rules,
    ...(labels !== undefined ? { labels } : {}),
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
