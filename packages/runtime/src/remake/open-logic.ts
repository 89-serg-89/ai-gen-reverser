// Этап 17.3: открытые функции игровой модели — поток меню/миссий, ввод и выделение,
// камера/карта, HUD. Модуль браузерно-безопасен и детерминирован: состояние зависит
// только от GameModel, начального состояния и последовательности масок ввода.
// Переиспользует контракт game-model (условия/цели) и input (биты кнопок).

import {
  evaluateGameModelMission,
  evaluateGameModelObjectives,
  evaluateGameModelSpawnTrigger,
  type GameModel,
  type GameModelEntitySnapshot,
  type GameModelMission,
  type GameModelMissionScript,
  type GameModelPlacement,
  type GameModelScriptAction,
  type GameModelSpawn,
} from "@ai-gen-reverser/contracts/game-model.js";
import {
  OPEN_LOGIC_FORMAT,
  OPEN_LOGIC_MAX_COOLDOWN_MS,
  OPEN_LOGIC_MAX_ENTITIES,
  OPEN_LOGIC_MAX_MESSAGES,
  OPEN_LOGIC_MAX_MISSION_TIME_MS,
  OPEN_LOGIC_MAX_MISSION_SCRIPTS,
  OPEN_LOGIC_MAX_NEXT_SPAWN_MS,
  OPEN_LOGIC_MAX_PRODUCTION,
  OPEN_LOGIC_MAX_VARIABLE_VALUE,
  OPEN_LOGIC_MAX_VARIABLES,
  OPEN_LOGIC_SCHEMA_VERSION,
  openLogicSessionMaxSeq,
  validateOpenLogicInitialState,
  validateOpenLogicOrder,
  validateOpenLogicReport,
  validateOpenLogicScenario,
  validateOpenLogicSessionState,
  validateOpenLogicState,
  validateOpenLogicViewport,
  type OpenLogicCheckpoint,
  type OpenLogicCheckpointReport,
  type OpenLogicEntityState,
  type OpenLogicHud,
  type OpenLogicInitialEntity,
  type OpenLogicInitialProduction,
  type OpenLogicObjectiveStatus,
  type OpenLogicOrder,
  type OpenLogicPhase,
  type OpenLogicPoint,
  type OpenLogicProductionEntry,
  type OpenLogicReport,
  type OpenLogicScenarioConfig,
  type OpenLogicScriptState,
  type OpenLogicSessionState,
  type OpenLogicSpawnState,
  type OpenLogicState,
  type OpenLogicStateExpectation,
  type OpenLogicSubsystem,
} from "@ai-gen-reverser/contracts/open-logic.js";
import {
  INPUT_A,
  INPUT_B,
  INPUT_C,
  INPUT_DOWN,
  INPUT_LEFT,
  INPUT_RIGHT,
  INPUT_START,
  INPUT_UP,
} from "./input.js";
import {
  OPEN_LOGIC_AI_INTERVAL_FRAMES,
  OPEN_LOGIC_FRAME_MS,
  accrueOpenIncome,
  advanceOpenMovement,
  canOpenStartProduction,
  computeOpenDamage,
  computeOpenPassiveIncome,
  computeOpenStorageBonus,
  entityAttackRangePx,
  entityBuilt,
  entityCenter,
  entityCooldownMs,
  entityHasDamage,
  entityMaxHp,
  entityOrder,
  findOpenAttackTarget,
  findOpenPlacementCell,
  getOpenBuildingDefinition,
  getOpenUnitDefinition,
  issueOpenOrder,
  planOpenEnemyAi,
  planOpenPath,
  resolveOpenCombatTick,
  roundOpenCoordinate,
  type OpenLogicEntity,
  type OpenProductionCheck,
} from "./open-logic-sim.js";

export {
  OPEN_LOGIC_AI_INTERVAL_FRAMES,
  OPEN_LOGIC_INCOME_SCALE,
  OPEN_LOGIC_MAX_PATH_EXPANSIONS,
  advanceOpenMovement,
  canOpenStartProduction,
  computeOpenDamage,
  computeOpenPassiveIncome,
  computeOpenStorageBonus,
  findOpenAttackTarget,
  findOpenPlacementCell,
  issueOpenOrder,
  planOpenEnemyAi,
  planOpenPath,
  resolveOpenCombatTick,
  type OpenLogicEntity,
  type OpenLogicPathResult,
  type OpenMovementResult,
  type OpenProductionCheck,
  type OpenCombatTickResult,
} from "./open-logic-sim.js";

export interface OpenLogicFunctionDescriptor {
  id: string;
  name: string;
  subsystem: OpenLogicSubsystem;
  signature: string;
  description: string;
}

/**
 * Каталог открытых функций 17.3 (читаемая логика поверх GameModel).
 * Используется документацией/тестами и следующими шагами (17.4–17.5).
 */
export const OPEN_LOGIC_FUNCTIONS: readonly OpenLogicFunctionDescriptor[] = [
  {
    id: "open:list-mission-groups",
    name: "listOpenMissionGroups",
    subsystem: "menu-flow",
    signature: "listOpenMissionGroups(model: GameModel): OpenMissionGroup[]",
    description: "Группирует миссии модели по дому/префиксу id и метке, сохраняя порядок модели.",
  },
  {
    id: "open:resolve-mission-selection",
    name: "resolveOpenMissionSelection",
    subsystem: "menu-flow",
    signature:
      "resolveOpenMissionSelection(model, optionIndex, missionIndex): { optionId, missionIndex, missionId } | null",
    description: "Детерминированно выбирает миссию по индексу дома и миссии (с заворачиванием).",
  },
  {
    id: "open:step-flow",
    name: "OpenLogicSession.step",
    subsystem: "menu-flow",
    signature: "session.step(inputMask): step events",
    description:
      "Поток title → menu → select → briefing → level ⇄ pause → victory/defeat по фронту нажатия кнопок.",
  },
  {
    id: "open:move-cursor",
    name: "moveOpenCursor",
    subsystem: "input-selection",
    signature: "moveOpenCursor(cursor, dx, dy, map): OpenLogicPoint",
    description: "Перемещает курсор по клеткам карты и ограничивает границами карты.",
  },
  {
    id: "open:select-at-cursor",
    name: "selectOpenEntityAt",
    subsystem: "input-selection",
    signature: "selectOpenEntityAt(entities, cursor, map): string | null",
    description: "Выбирает сущность под курсором (детерминированный порядок при пересечении).",
  },
  {
    id: "open:cycle-selection",
    name: "cycleOpenSelection",
    subsystem: "input-selection",
    signature: "cycleOpenSelection(entities, selectedId): string | null",
    description: "Циклически переключает выбранную сущность игрока в стабильном порядке id.",
  },
  {
    id: "open:update-camera",
    name: "computeOpenCamera",
    subsystem: "camera-map",
    signature: "computeOpenCamera(map, viewport, target): OpenLogicPoint",
    description: "Центрирует камеру на выбранной сущности/игроке/курсоре и ограничивает картой.",
  },
  {
    id: "open:build-hud",
    name: "buildOpenHud",
    subsystem: "hud",
    signature: "buildOpenHud(model, mission, state, entities): OpenLogicHud",
    description: "Собирает детерминированный HUD: миссия, ресурсы, цели (game-model), выделение, таймер.",
  },
  {
    id: "open:plan-path",
    name: "planOpenPath",
    subsystem: "movement-orders",
    signature: "planOpenPath(map, from, to, maxExpansions?): { cells, cost } | null",
    description: "Детерминированный путь по проходимым клеткам (Dijkstra, стоимость местности, лимит расширений).",
  },
  {
    id: "open:issue-order",
    name: "issueOpenOrder",
    subsystem: "movement-orders",
    signature: "issueOpenOrder(order, entity, entities, map): OpenLogicOrder | null",
    description: "Проверяет и нормализует приказ (move/attack/hold/stop); недостижимое движение отклоняется.",
  },
  {
    id: "open:advance-movement",
    name: "advanceOpenMovement",
    subsystem: "movement-orders",
    signature: "advanceOpenMovement(entity, destination, map, dtMs, model): { x, y, arrived }",
    description: "Сдвигает юнита к цели с учётом скорости, местности и движения по воздуху.",
  },
  {
    id: "open:combat-damage",
    name: "computeOpenDamage",
    subsystem: "combat",
    signature: "computeOpenDamage(attacker, target, model): number",
    description: "Детерминированный урон: stats.damage минус stats.armor, минимум 1.",
  },
  {
    id: "open:find-target",
    name: "findOpenAttackTarget",
    subsystem: "combat",
    signature: "findOpenAttackTarget(entities, attacker, model, map, maxRangePx?): string | null",
    description: "Выбирает ближайшую враждебную живую цель (стабильный порядок id при равенстве).",
  },
  {
    id: "open:combat-tick",
    name: "resolveOpenCombatTick",
    subsystem: "combat",
    signature: "resolveOpenCombatTick(attacker, target, model, map, dtMs): result",
    description: "Тик боя: кулдаун по reloadTicks, проверка дистанции, урон и гибель цели.",
  },
  {
    id: "open:passive-income",
    name: "computeOpenPassiveIncome",
    subsystem: "economy-build",
    signature: "computeOpenPassiveIncome(model, entities): Record<string, number>",
    description: "Пассивный доход в секунду от живых зданий игрока (incomePerSecond).",
  },
  {
    id: "open:storage-bonus",
    name: "computeOpenStorageBonus",
    subsystem: "economy-build",
    signature: "computeOpenStorageBonus(model, entities): Record<string, number>",
    description: "Прибавка к пределу хранения ресурса от живых зданий игрока (storage).",
  },
  {
    id: "open:can-start-production",
    name: "canOpenStartProduction",
    subsystem: "economy-build",
    signature: "canOpenStartProduction(producer, type, entities, model, resources, queueCount): check",
    description: "Проверяет производителя/requires/очередь/стоимость для постройки или найма.",
  },
  {
    id: "open:find-placement",
    name: "findOpenPlacementCell",
    subsystem: "economy-build",
    signature: "findOpenPlacementCell(map, entities, widthCells, heightCells, origin, options?): cell | null",
    description: "Ищет ближайшую свободную проходимую (и buildable для зданий) клетку.",
  },
  {
    id: "open:start-production",
    name: "OpenLogicSession.startProduction",
    subsystem: "economy-build",
    signature: "session.startProduction(producerId, type): OpenLogicProductionEntry | null",
    description: "Списывает стоимость и ставит юнита/здание в очередь производства.",
  },
  {
    id: "open:enemy-ai",
    name: "planOpenEnemyAi",
    subsystem: "enemy-ai",
    signature: "planOpenEnemyAi(entity, entities, model): OpenLogicOrder",
    description: "ИИ противника: атаковать ближайшую сущность игрока или удерживать позицию.",
  },
  {
    id: "open:trigger-spawn",
    name: "OpenLogicSession.triggerSpawn",
    subsystem: "enemy-ai",
    signature: "session.triggerSpawn(spawnId): boolean",
    description: "Ручной запуск волны спавна (trigger.kind === manual); каждая волна — отдельный вызов.",
  },
  {
    id: "open:session-issue-order",
    name: "OpenLogicSession.issueOrder",
    subsystem: "movement-orders",
    signature: "session.issueOrder(entityId, order): boolean",
    description: "Выдаёт проверенный приказ move/attack/hold/stop живой сущности игрока.",
  },
  {
    id: "open:session-order-selected",
    name: "OpenLogicSession.orderSelected",
    subsystem: "movement-orders",
    signature: "session.orderSelected(kind, target?): boolean",
    description: "Приказ выбранной сущности (move/attack в цель или hold/stop).",
  },
  {
    id: "open:step-mission-scripts",
    name: "OpenLogicSession.stepMissionScripts",
    subsystem: "mission-scripts",
    signature: "session.stepMissionScripts(mission): void",
    description:
      "Скрипты миссии (time/condition/manual, repeat) исполняют setVariable/addResource/collectResource/spawn/message/finishMission.",
  },
  {
    id: "open:trigger-script",
    name: "OpenLogicSession.triggerScript",
    subsystem: "mission-scripts",
    signature: "session.triggerScript(scriptId): boolean",
    description: "Ручной запуск скрипта миссии (trigger.kind === manual) с учётом repeat.maxRuns.",
  },
  {
    id: "open:evaluate-mission-rules",
    name: "evaluateGameModelMission",
    subsystem: "mission-scripts",
    signature: "session-level rules → phase victory/defeat (defeat priority)",
    description:
      "Автоматическая оценка целей и правил mission.victory/defeat в фазе level (приоритет поражения).",
  },
  {
    id: "open:finish-mission",
    name: "OpenLogicSession.finishMission",
    subsystem: "mission-scripts",
    signature: "session.finishMission(outcome: victory | defeat): void",
    description: "Явное завершение миссии из скрипта/правил (переход level/pause → victory/defeat).",
  },
];

const DEFAULT_VIEWPORT = { width: 320, height: 224 };
const CURSOR_MOVE_BIT = 1;
const CONFIRM_BITS = INPUT_A | INPUT_START | INPUT_C;

export interface OpenViewport {
  width: number;
  height: number;
}

export interface OpenMissionGroup {
  id: string;
  label: string;
  missions: Array<{ id: string; name: string; index: number }>;
}

export interface OpenMissionSelection {
  optionId: string;
  optionIndex: number;
  missionIndex: number;
  missionId: string;
}

export interface OpenLogicSessionOptions {
  viewport?: OpenViewport;
  rules?: "auto" | "manual";
  initialState?: OpenLogicScenarioConfig["initialState"];
  /** Этап 18.1: доступность миссии для выбора (кампания блокирует ещё не открытые). */
  isMissionAvailable?: (selection: OpenMissionSelection) => boolean;
  /** Этап 18.1: предыдущая маска ввода (чтобы удержание кнопки не сработало на новом экране). */
  previousInputMask?: number;
}

export interface OpenLogicStepEvents {
  phaseChanged: boolean;
  missionChanged: boolean;
  selectionChanged: boolean;
  sfx?: "select" | "confirm" | "cancel" | "move";
  combat?: boolean;
  production?: boolean;
  /** Миссия завершена правилами/скриптом в этом кадре. */
  outcome?: "victory" | "defeat";
}

export interface OpenLogicSessionSnapshot {
  state: OpenLogicState;
  entities: OpenLogicEntity[];
}

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(max, Math.max(min, value));
}

function wrapIndex(index: number, count: number): number {
  if (count <= 0) return 0;
  return ((index % count) + count) % count;
}

function ownNumber(record: Record<string, number>, key: string): number {
  return Object.hasOwn(record, key) ? record[key]! : 0;
}

function setOwnNumber(record: Record<string, number>, key: string, value: number): void {
  Object.defineProperty(record, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

function copyNumberRecord(record: Record<string, number>): Record<string, number> {
  const copy: Record<string, number> = {};
  for (const key of Object.keys(record)) setOwnNumber(copy, key, record[key]!);
  return copy;
}

function clampVariableValue(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(OPEN_LOGIC_MAX_VARIABLE_VALUE, Math.max(-OPEN_LOGIC_MAX_VARIABLE_VALUE, value));
}

function truncate(text: string, maxLength: number): string {
  const normalized = text.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  if (normalized.length <= maxLength) return normalized.length > 0 ? normalized : "-";
  return `${normalized.slice(0, Math.max(1, maxLength - 1))}…`;
}

export function listOpenMissionGroups(model: GameModel): OpenMissionGroup[] {
  const groups = new Map<string, OpenMissionGroup>();
  for (const missionId of Object.keys(model.missions)) {
    if (!Object.hasOwn(model.missions, missionId)) continue;
    const mission = model.missions[missionId]!;
    const match = /^(.+?)_mission(\d+)$/.exec(missionId);
    const groupId = match ? match[1]! : "default";
    const missionNumber = match ? Number.parseInt(match[2]!, 10) : null;
    let group = groups.get(groupId);
    if (!group) {
      const labelFromName = mission.name?.split(":")[0]?.trim();
      const label =
        labelFromName && labelFromName.length > 0
          ? labelFromName
          : groupId === "default"
            ? model.game
            : groupId.charAt(0).toUpperCase() + groupId.slice(1);
      group = { id: groupId, label, missions: [] };
      groups.set(groupId, group);
    }
    group.missions.push({
      id: missionId,
      name: mission.name ?? missionId,
      index: missionNumber ?? group.missions.length + 1,
    });
  }
  return [...groups.values()];
}

export function resolveOpenMissionSelection(
  model: GameModel,
  optionIndex: number,
  missionIndex: number,
): OpenMissionSelection | null {
  const groups = listOpenMissionGroups(model);
  if (groups.length === 0) return null;
  const option = wrapIndex(optionIndex, groups.length);
  const group = groups[option]!;
  if (group.missions.length === 0) return null;
  const missionPosition = wrapIndex(missionIndex, group.missions.length);
  const mission = group.missions[missionPosition]!;
  return {
    optionId: group.id,
    optionIndex: option,
    missionIndex: missionPosition,
    missionId: mission.id,
  };
}

export function resolveOpenCamera(
  map: GameModel["maps"][string] | undefined,
  viewport: OpenViewport,
  target: OpenLogicPoint,
): OpenLogicPoint {
  if (!map) return { x: 0, y: 0 };
  const arenaWidth = map.width * map.cellWidth;
  const arenaHeight = map.height * map.cellHeight;
  const maxX = Math.max(0, arenaWidth - viewport.width);
  const maxY = Math.max(0, arenaHeight - viewport.height);
  return {
    x: Math.round(clamp(target.x - viewport.width / 2, 0, maxX)),
    y: Math.round(clamp(target.y - viewport.height / 2, 0, maxY)),
  };
}

export interface OpenCameraInput {
  map?: GameModel["maps"][string];
  viewport: OpenViewport;
  cursor: OpenLogicPoint;
  cursorCell?: { x: number; y: number };
  selected?: OpenLogicEntity;
  player?: OpenLogicEntity;
}

/** Центр цели камеры: выбранная сущность → игрок → курсор. */
export function computeOpenCamera(input: OpenCameraInput): OpenLogicPoint {
  const cellWidth = input.map?.cellWidth ?? 8;
  const cellHeight = input.map?.cellHeight ?? 8;
  const target = input.selected
    ? { x: input.selected.x + input.selected.width / 2, y: input.selected.y + input.selected.height / 2 }
    : input.player
      ? { x: input.player.x + input.player.width / 2, y: input.player.y + input.player.height / 2 }
      : {
          x: input.cursor.x + cellWidth / 2,
          y: input.cursor.y + cellHeight / 2,
        };
  return resolveOpenCamera(input.map, input.viewport, target);
}

export function moveOpenCursor(
  cursor: OpenLogicPoint,
  dx: number,
  dy: number,
  map: GameModel["maps"][string] | undefined,
): OpenLogicPoint {
  if (!map) return { x: 0, y: 0 };
  const cellWidth = map.cellWidth;
  const cellHeight = map.cellHeight;
  const cellX = Math.floor(cursor.x / cellWidth);
  const cellY = Math.floor(cursor.y / cellHeight);
  const nextCellX = clamp(cellX + Math.trunc(dx), 0, Math.max(0, map.width - 1));
  const nextCellY = clamp(cellY + Math.trunc(dy), 0, Math.max(0, map.height - 1));
  return { x: nextCellX * cellWidth, y: nextCellY * cellHeight };
}

export function selectOpenEntityAt(
  entities: readonly OpenLogicEntity[],
  cursor: OpenLogicPoint,
  map: GameModel["maps"][string] | undefined,
): string | null {
  if (entities.length === 0) return null;
  const cellWidth = map?.cellWidth ?? 8;
  const cellHeight = map?.cellHeight ?? 8;
  const rect = { x: cursor.x, y: cursor.y, width: cellWidth, height: cellHeight };
  let best: OpenLogicEntity | null = null;
  for (const entity of entities) {
    if (!entity.alive) continue;
    if (
      entity.x >= rect.x + rect.width ||
      entity.x + entity.width <= rect.x ||
      entity.y >= rect.y + rect.height ||
      entity.y + entity.height <= rect.y
    ) {
      continue;
    }
    if (best === null) {
      best = entity;
      continue;
    }
    const entityOwned = entity.faction === "player";
    const bestOwned = best.faction === "player";
    if (entityOwned && !bestOwned) best = entity;
    else if (entityOwned === bestOwned && entity.id < best.id) best = entity;
  }
  return best?.id ?? null;
}

export function cycleOpenSelection(
  entities: readonly OpenLogicEntity[],
  selectedId: string | null,
): string | null {
  const owned = entities
    .filter((entity) => entity.alive && entity.kind === "unit" && entity.faction === "player")
    .map((entity) => entity.id)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (owned.length === 0) return null;
  const index = selectedId === null ? -1 : owned.indexOf(selectedId);
  return owned[(index + 1) % owned.length] ?? null;
}

function entityLabel(model: GameModel, entity: OpenLogicEntity): string {
  if (entity.name) return entity.name;
  const definition =
    entity.kind === "unit"
      ? (model.units[entity.type] as { name?: string } | undefined)
      : (model.buildings[entity.type] as { name?: string } | undefined);
  return definition?.name ?? entity.type;
}

function placementPosition(
  map: GameModel["maps"][string] | undefined,
  placement: GameModelPlacement,
): { x: number; y: number } {
  const cellWidth = map?.cellWidth ?? 8;
  const cellHeight = map?.cellHeight ?? 8;
  if (placement.x !== undefined && placement.y !== undefined) return { x: placement.x, y: placement.y };
  if (placement.cell) return { x: placement.cell.x * cellWidth, y: placement.cell.y * cellHeight };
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

export function buildMissionEntities(
  model: GameModel,
  mission: GameModelMission | undefined,
): OpenLogicEntity[] {
  if (!mission) return [];
  const map = Object.hasOwn(model.maps, mission.mapId) ? model.maps[mission.mapId] : undefined;
  const cellWidth = map?.cellWidth ?? 8;
  const cellHeight = map?.cellHeight ?? 8;
  const entities: OpenLogicEntity[] = [];
  const usedIds = new Set<string>();
  for (const [index, placement] of mission.placements.entries()) {
    if (entities.length >= OPEN_LOGIC_MAX_ENTITIES) break;
    const isUnit = Object.hasOwn(model.units, placement.type);
    const isBuilding = !isUnit && Object.hasOwn(model.buildings, placement.type);
    if (!isUnit && !isBuilding) continue;
    const position = placementPosition(map, placement);
    const id = placement.id ?? `${placement.type}_${index}`;
    if (usedIds.has(id)) continue;
    usedIds.add(id);
    if (isUnit) {
      const unit = model.units[placement.type]!;
      const hp = Math.max(1, Math.round(placement.stats?.hp ?? unit.hp));
      entities.push({
        id,
        type: placement.type,
        kind: "unit",
        ...(unit.name !== undefined ? { name: unit.name } : {}),
        faction: placement.faction ?? unit.faction,
        x: position.x,
        y: position.y,
        width: unit.width,
        height: unit.height,
        alive: hp > 0,
        hp,
        maxHp: hp,
        built: false,
        order: null,
        cooldownMs: 0,
      });
    } else {
      const building = model.buildings[placement.type]!;
      const hp = Math.max(1, Math.round(placement.stats?.hp ?? building.hp));
      entities.push({
        id,
        type: placement.type,
        kind: "building",
        ...(building.name !== undefined ? { name: building.name } : {}),
        faction: placement.faction ?? building.faction,
        x: position.x,
        y: position.y,
        width: building.footprint.width * cellWidth,
        height: building.footprint.height * cellHeight,
        alive: hp > 0,
        hp,
        maxHp: hp,
        built: false,
        order: null,
        cooldownMs: 0,
      });
    }
  }
  return entities;
}

export function buildOpenHud(
  model: GameModel,
  mission: GameModelMission | undefined,
  missionId: string | null,
  phase: OpenLogicPhase,
  selection: {
    optionIndex: number;
    missionIndex: number;
    selectedEntityId: string | null;
    resources: Record<string, number>;
    variables?: Record<string, number>;
    missionTimeMs: number;
    entities: readonly OpenLogicEntity[];
    cursor: OpenLogicPoint;
    collectedResources?: Record<string, number>;
    messages?: readonly string[];
  },
): OpenLogicHud {
  const title = truncate(model.game, 160);
  const missionName = truncate(mission?.name ?? missionId ?? model.game, 160);
  const selected = selection.selectedEntityId
    ? selection.entities.find((entity) => entity.id === selection.selectedEntityId)
    : undefined;
  const selectedLabel = selected
    ? truncate(`${entityLabel(model, selected)}${selected.kind === "unit" ? ` HP ${Math.ceil(selected.hp)}` : ""}`, 160)
    : null;
  const resources = Object.entries(model.resources).map(([id, resource]) => ({
    id,
    label: truncate(resource.name ?? id, 120),
    value: Math.round(
      Object.hasOwn(selection.resources, id)
        ? selection.resources[id]!
        : resource.initial,
    ),
    ...(resource.max !== undefined ? { max: resource.max } : {}),
  }));
  let objectives: OpenLogicHud["objectives"] = [];
  if (mission) {
    const snapshots: GameModelEntitySnapshot[] = selection.entities.map((entity) => ({
      id: entity.id,
      type: entity.type,
      kind: entity.kind,
      faction: entity.faction,
      alive: entity.alive,
      built: entityBuilt(entity),
      x: entity.x,
      y: entity.y,
    }));
    const statuses = evaluateGameModelObjectives(model, mission, {
      elapsedMs: selection.missionTimeMs,
      variables: selection.variables ?? mission.variables,
      resources: selection.resources,
      collectedResources: selection.collectedResources ?? {},
      entities: snapshots,
    });
    objectives = mission.objectives.map((objective) => {
      const status: OpenLogicObjectiveStatus = statuses[objective.id] ?? "pending";
      return {
        id: objective.id,
        ...(objective.title !== undefined ? { title: truncate(objective.title, 512) } : {}),
        status,
      };
    });
  }
  const lines: string[] = [];
  lines.push(truncate(`${mission ? "Mission" : "Title"}: ${missionName}`, 256));
  for (const resource of resources.slice(0, 8)) {
    const max = resource.max !== undefined ? `/${resource.max}` : "";
    lines.push(truncate(`${resource.label}: ${resource.value}${max}`, 256));
  }
  if (selectedLabel !== null) lines.push(truncate(`Selected: ${selectedLabel}`, 256));
  for (const objective of objectives.slice(0, 8)) {
    const mark = objective.status === "complete" ? "[x]" : objective.status === "failed" ? "[!]" : "[ ]";
    lines.push(truncate(`${mark} ${objective.title ?? objective.id}`, 256));
  }
  for (const message of (selection.messages ?? []).slice(-4)) {
    lines.push(truncate(`Msg: ${message}`, 256));
  }
  if (phase === "level" || phase === "pause") {
    lines.push(`Time: ${Math.floor(selection.missionTimeMs / 1000)}s`);
  } else if (phase === "select") {
    lines.push(`Option: ${selection.optionIndex + 1} · Mission: ${selection.missionIndex + 1}`);
  }
  if (lines.length === 0) lines.push(truncate(title, 256));
  return {
    title,
    missionName,
    selectedLabel,
    resources,
    objectives,
    lines: lines.slice(0, 64),
  };
}

function toStateEntity(entity: OpenLogicEntity): OpenLogicEntityState {
  const maxHp = Math.max(1, Math.round(entityMaxHp(entity)));
  const hp = Math.max(0, Math.min(maxHp, Math.round(entity.hp)));
  return {
    id: entity.id,
    type: entity.type,
    kind: entity.kind,
    ...(entity.name !== undefined ? { name: entity.name } : {}),
    faction: entity.faction,
    x: roundOpenCoordinate(entity.x),
    y: roundOpenCoordinate(entity.y),
    width: entity.width,
    height: entity.height,
    alive: hp > 0,
    hp,
    maxHp,
    built: entityBuilt(entity),
    order: entityOrder(entity),
    cooldownMs: Math.max(0, Math.round(entityCooldownMs(entity))),
  };
}

function initialStateForMission(
  model: GameModel,
  missionId: string | null,
  selection: { optionIndex: number; missionIndex: number },
  map: GameModel["maps"][string] | undefined,
  resources: Record<string, number>,
  variables: Record<string, number>,
  entities: OpenLogicEntity[],
): OpenLogicState {
  const mission = missionId !== null && Object.hasOwn(model.missions, missionId) ? model.missions[missionId] : undefined;
  const cursor = { x: 0, y: 0 };
  const phase: OpenLogicPhase = "title";
  return {
    phase,
    optionIndex: selection.optionIndex,
    missionIndex: selection.missionIndex,
    missionId: missionId ?? null,
    selectedEntityId: null,
    cursor,
    camera: computeOpenCamera({
      ...(map ? { map } : {}),
      viewport: DEFAULT_VIEWPORT,
      cursor,
      ...(entities.find((entity) => entity.faction === "player") !== undefined
        ? { player: entities.find((entity) => entity.faction === "player")! }
        : {}),
    }),
    resources,
    missionTimeMs: 0,
    hud: buildOpenHud(model, mission, missionId, phase, {
      optionIndex: selection.optionIndex,
      missionIndex: selection.missionIndex,
      selectedEntityId: null,
      resources,
      variables,
      missionTimeMs: 0,
      entities,
      cursor,
      collectedResources: {},
      messages: [],
    }),
    entities: entities.map((entity) => toStateEntity(entity)),
    production: [],
    spawns: {},
    collectedResources: {},
    variables,
    messages: [],
    scripts: {},
  };
}

/** Сессия открытой логики: состояние + детерминированные шаги по кадрам. */
export class OpenLogicSession {
  readonly model: GameModel;
  readonly viewport: OpenViewport;
  private readonly rulesMode: "auto" | "manual";
  private readonly missionAccess?: (selection: OpenMissionSelection) => boolean;
  private current: OpenLogicState;
  private currentEntities: OpenLogicEntity[] = [];
  private previousInputMask = 0;
  private levelFrame = 0;
  private nextProductionSeq = 1;
  private nextBuiltSeq = 1;
  private nextSpawnSeq = 1;
  private readonly pathCache = new Map<
    string,
    {
      targetCell: { x: number; y: number };
      cells: Array<{ x: number; y: number }>;
      failed: boolean;
    }
  >();
  private readonly incomeAccumulators = new Map<string, number>();

  constructor(model: GameModel, options: OpenLogicSessionOptions = {}) {
    this.model = model;
    this.viewport = validateOpenLogicViewport(options.viewport ?? DEFAULT_VIEWPORT);
    this.rulesMode = options.rules === "manual" ? "manual" : "auto";
    this.missionAccess = options.isMissionAvailable;
    if (options.previousInputMask !== undefined) {
      if (
        !Number.isInteger(options.previousInputMask) ||
        options.previousInputMask < 0 ||
        options.previousInputMask > 0xff
      ) {
        throw new Error("previousInputMask must be an integer in 0..255");
      }
      this.previousInputMask = options.previousInputMask;
    }
    const initial =
      options.initialState !== undefined
        ? validateOpenLogicInitialState(options.initialState)
        : {};
    const selection = resolveOpenMissionSelection(
      model,
      initial.optionIndex ?? 0,
      initial.missionIndex ?? 0,
    );
    const missionId = selection?.missionId ?? null;
    const mission = missionId !== null ? model.missions[missionId] : undefined;
    const map =
      mission && Object.hasOwn(model.maps, mission.mapId)
        ? model.maps[mission.mapId]
        : undefined;
    const resources: Record<string, number> = {};
    const missionResources = mission?.resources;
    for (const [id, resource] of Object.entries(model.resources)) {
      resources[id] =
        missionResources !== undefined && Object.hasOwn(missionResources, id)
          ? missionResources[id]!
          : resource.initial;
    }
    if (initial.resources) {
      for (const [id, value] of Object.entries(initial.resources)) {
        if (Object.hasOwn(model.resources, id)) resources[id] = value;
      }
    }
    const variables = copyNumberRecord(mission?.variables ?? {});
    if (initial.variables) {
      for (const [id, value] of Object.entries(initial.variables)) {
        if (
          !Object.hasOwn(variables, id) &&
          Object.keys(variables).length >= OPEN_LOGIC_MAX_VARIABLES
        ) {
          continue;
        }
        setOwnNumber(variables, id, value);
      }
    }
    const entities =
      initial.entities !== undefined
        ? this.buildInitialEntities(initial.entities, map)
        : buildMissionEntities(model, mission);
    const state = initialStateForMission(
      model,
      missionId,
      {
        optionIndex: selection?.optionIndex ?? 0,
        missionIndex: selection?.missionIndex ?? 0,
      },
      map,
      resources,
      variables,
      entities,
    );
    if (initial.collectedResources !== undefined) {
      state.collectedResources = { ...initial.collectedResources };
    }
    if (initial.phase !== undefined) state.phase = initial.phase;
    if (initial.cursor !== undefined) {
      state.cursor = moveOpenCursor(
        { x: 0, y: 0 },
        Math.floor(initial.cursor.x / (map?.cellWidth ?? 8)),
        Math.floor(initial.cursor.y / (map?.cellHeight ?? 8)),
        map,
      );
    }
    if (initial.selectedEntityId !== undefined) {
      state.selectedEntityId =
        initial.selectedEntityId !== null &&
        entities.some((entity) => entity.id === initial.selectedEntityId)
          ? initial.selectedEntityId
          : null;
    }
    if (initial.missionTimeMs !== undefined) state.missionTimeMs = initial.missionTimeMs;
    this.current = state;
    this.currentEntities = entities;
    this.levelFrame = Math.max(0, Math.round(state.missionTimeMs / OPEN_LOGIC_FRAME_MS));
    // Начальные приказы применяются после сборки всех сущностей (цели могут ссылаться вперёд).
    if (initial.entities !== undefined) {
      for (const [index, entry] of initial.entities.entries()) {
        if (entry.order === undefined) continue;
        const entity = this.currentEntities.find(
          (candidate) => candidate.id === (entry.id ?? `${entry.type}_init_${index}`),
        );
        if (!entity || !entity.alive) continue;
        const normalized = issueOpenOrder(
          entry.order,
          entity,
          this.currentEntities,
          map,
          this.model,
        );
        if (normalized) entity.order = normalized;
      }
    }
    if (initial.production !== undefined) {
      for (const entry of initial.production) this.startProduction(entry.producerId, entry.type);
    }
    this.refreshDerived();
  }

  private buildInitialEntities(
    entries: readonly OpenLogicInitialEntity[],
    map: GameModel["maps"][string] | undefined,
  ): OpenLogicEntity[] {
    const cellWidth = map?.cellWidth ?? 8;
    const cellHeight = map?.cellHeight ?? 8;
    const entities: OpenLogicEntity[] = [];
    const usedIds = new Set<string>();
    for (const [index, entry] of entries.entries()) {
      if (entities.length >= OPEN_LOGIC_MAX_ENTITIES) break;
      const id = entry.id ?? `${entry.type}_init_${index}`;
      if (usedIds.has(id)) continue;
      const unit = getOpenUnitDefinition(this.model, entry.type);
      const building = unit ? undefined : getOpenBuildingDefinition(this.model, entry.type);
      if (!unit && !building) continue;
      const x = entry.cell ? entry.cell.x * cellWidth : entry.x!;
      const y = entry.cell ? entry.cell.y * cellHeight : entry.y!;
      if (entry.cell && map) {
        if (entry.cell.x >= map.width || entry.cell.y >= map.height) continue;
      }
      if (map && (x >= map.width * cellWidth || y >= map.height * cellHeight)) continue;
      if (unit) {
        const maxHp = Math.max(1, Math.round(unit.hp));
        const hp = entry.hp !== undefined ? Math.min(maxHp, Math.max(1, entry.hp)) : maxHp;
        entities.push({
          id,
          type: entry.type,
          kind: "unit",
          ...(unit.name !== undefined ? { name: unit.name } : {}),
          faction: entry.faction ?? unit.faction,
          x: roundOpenCoordinate(x),
          y: roundOpenCoordinate(y),
          width: unit.width,
          height: unit.height,
          alive: true,
          hp,
          maxHp,
          built: false,
          order: null,
          cooldownMs: 0,
        });
      } else if (building) {
        const maxHp = Math.max(1, Math.round(building.hp));
        const hp = entry.hp !== undefined ? Math.min(maxHp, Math.max(1, entry.hp)) : maxHp;
        entities.push({
          id,
          type: entry.type,
          kind: "building",
          ...(building.name !== undefined ? { name: building.name } : {}),
          faction: entry.faction ?? building.faction,
          x: roundOpenCoordinate(x),
          y: roundOpenCoordinate(y),
          width: building.footprint.width * cellWidth,
          height: building.footprint.height * cellHeight,
          alive: true,
          hp,
          maxHp,
          built: false,
          order: null,
          cooldownMs: 0,
        });
      }
      usedIds.add(id);
    }
    return entities;
  }

  /** Безопасный снимок состояния (копия; мутация не влияет на сессию). */
  get state(): OpenLogicState {
    return structuredCloneState(this.current);
  }

  /** Безопасный снимок сущностей миссии (копии; мутация не влияет на сессию). */
  get entities(): readonly OpenLogicEntity[] {
    return this.currentEntities.map((entity) => ({
      ...entity,
      ...(entity.order !== null && entity.order !== undefined ? { order: { ...entity.order } } : {}),
    }));
  }

  snapshot(): OpenLogicSessionSnapshot {
    return {
      state: structuredCloneState(this.current),
      entities: this.currentEntities.map((entity) => ({
        ...entity,
        ...(entity.order !== null && entity.order !== undefined ? { order: { ...entity.order } } : {}),
      })),
    };
  }

  /** Этап 18.1: лёгкая копия состояния для рендера/UI без повторной zod-валидации. */
  stateCopy(): OpenLogicState {
    return cloneOpenLogicStateRaw(this.current);
  }

  /** Текущая фаза без клонирования состояния. */
  get phase(): OpenLogicPhase {
    return this.current.phase;
  }

  get missionId(): string | null {
    return this.current.missionId;
  }

  get optionIndex(): number {
    return this.current.optionIndex;
  }

  get missionIndex(): number {
    return this.current.missionIndex;
  }

  get missionTimeMs(): number {
    return this.current.missionTimeMs;
  }

  get rules(): "auto" | "manual" {
    return this.rulesMode;
  }

  /** Этап 18.1: полное сериализуемое состояние сессии для `remake-save-state`. */
  exportSessionState(): OpenLogicSessionState {
    return validateOpenLogicSessionState({
      rules: this.rulesMode,
      state: structuredCloneState(this.current),
      previousInputMask: this.previousInputMask,
      levelFrame: this.levelFrame,
      nextProductionSeq: this.nextProductionSeq,
      nextBuiltSeq: this.nextBuiltSeq,
      nextSpawnSeq: this.nextSpawnSeq,
      incomeAccumulators: Object.fromEntries(this.incomeAccumulators),
    });
  }

  /** Этап 18.1: восстановление состояния сессии из валидированного снимка. */
  importSessionState(input: unknown): void {
    const saved = validateOpenLogicSessionState(input);
    if (saved.rules !== this.rulesMode) {
      throw new Error(
        `Session rules '${saved.rules}' do not match current rules '${this.rulesMode}'`,
      );
    }
    const state = saved.state;
    if (state.missionId !== null) {
      if (!Object.hasOwn(this.model.missions, state.missionId)) {
        throw new Error(`Save state mission '${state.missionId}' is not present in game model`);
      }
      const selection = resolveOpenMissionSelection(
        this.model,
        state.optionIndex,
        state.missionIndex,
      );
      if (!selection || selection.missionId !== state.missionId) {
        throw new Error(
          `Save state mission '${state.missionId}' does not match option ${state.optionIndex} / mission ${state.missionIndex}`,
        );
      }
    }
    for (const entity of state.entities) {
      if (
        !Object.hasOwn(this.model.units, entity.type) &&
        !Object.hasOwn(this.model.buildings, entity.type)
      ) {
        throw new Error(`Save state entity '${entity.id}' references unknown type '${entity.type}'`);
      }
    }
    for (const resource of Object.keys(saved.incomeAccumulators)) {
      if (!Object.hasOwn(this.model.resources, resource)) {
        throw new Error(`Save state income accumulator references unknown resource '${resource}'`);
      }
    }
    this.current = cloneOpenLogicStateRaw(state);
    this.currentEntities = state.entities.map((entity) => ({
      id: entity.id,
      type: entity.type,
      kind: entity.kind,
      ...(entity.name !== undefined ? { name: entity.name } : {}),
      faction: entity.faction,
      x: entity.x,
      y: entity.y,
      width: entity.width,
      height: entity.height,
      alive: entity.alive,
      hp: entity.hp,
      maxHp: entity.maxHp,
      built: entity.built,
      order: entity.order !== null ? { ...entity.order } : null,
      cooldownMs: entity.cooldownMs,
    }));
    this.previousInputMask = saved.previousInputMask;
    this.levelFrame = saved.levelFrame;
    this.nextProductionSeq = saved.nextProductionSeq;
    this.nextBuiltSeq = saved.nextBuiltSeq;
    this.nextSpawnSeq = saved.nextSpawnSeq;
    this.pathCache.clear();
    this.incomeAccumulators.clear();
    for (const [resource, value] of Object.entries(saved.incomeAccumulators)) {
      this.incomeAccumulators.set(resource, value);
    }
    this.refreshDerived();
  }

  activeMap(): GameModel["maps"][string] | undefined {
    const mission = this.currentMission();
    return mission && Object.hasOwn(this.model.maps, mission.mapId)
      ? this.model.maps[mission.mapId]
      : undefined;
  }

  private currentMission(): GameModelMission | undefined {
    const id = this.current.missionId;
    return id !== null && id !== undefined && Object.hasOwn(this.model.missions, id)
      ? this.model.missions[id]
      : undefined;
  }

  private refreshMission(): void {
    const selection = resolveOpenMissionSelection(
      this.model,
      this.current.optionIndex,
      this.current.missionIndex,
    );
    this.current.optionIndex = selection?.optionIndex ?? 0;
    this.current.missionIndex = selection?.missionIndex ?? 0;
    this.current.missionId = selection?.missionId ?? null;
    const mission = this.currentMission();
    this.currentEntities = buildMissionEntities(this.model, mission);
    this.current.production = [];
    this.current.spawns = {};
    this.current.collectedResources = {};
    this.current.variables = copyNumberRecord(mission?.variables ?? {});
    this.current.messages = [];
    this.current.scripts = {};
    this.pathCache.clear();
    this.incomeAccumulators.clear();
    this.levelFrame = 0;
    if (
      this.current.selectedEntityId !== null &&
      !this.currentEntities.some((entity) => entity.id === this.current.selectedEntityId)
    ) {
      this.current.selectedEntityId = null;
    }
  }

  private refreshDerived(): void {
    const mission = this.currentMission();
    const map =
      mission && Object.hasOwn(this.model.maps, mission.mapId)
        ? this.model.maps[mission.mapId]
        : undefined;
    if (
      this.current.selectedEntityId !== null &&
      !this.currentEntities.some(
        (entity) => entity.id === this.current.selectedEntityId && entity.alive,
      )
    ) {
      this.current.selectedEntityId = null;
    }
    this.current.entities = this.currentEntities
      .slice(0, OPEN_LOGIC_MAX_ENTITIES)
      .map((entity) => toStateEntity(entity));
    this.current.hud = buildOpenHud(
      this.model,
      mission,
      this.current.missionId,
      this.current.phase,
      {
        optionIndex: this.current.optionIndex,
        missionIndex: this.current.missionIndex,
        selectedEntityId: this.current.selectedEntityId,
        resources: this.current.resources,
        variables: this.current.variables,
        missionTimeMs: this.current.missionTimeMs,
        entities: this.currentEntities,
        cursor: this.current.cursor,
        collectedResources: this.current.collectedResources,
        messages: this.current.messages,
      },
    );
    const selected =
      this.current.selectedEntityId !== null
        ? this.currentEntities.find((entity) => entity.id === this.current.selectedEntityId && entity.alive)
        : undefined;
    const playerType = mission?.playerUnitType;
    const player =
      this.currentEntities.find(
        (entity) => entity.alive && entity.faction === "player" && (playerType === undefined || entity.type === playerType),
      ) ?? this.currentEntities.find((entity) => entity.alive && entity.faction === "player");
    this.current.camera = computeOpenCamera({
      ...(map ? { map } : {}),
      viewport: this.viewport,
      cursor: this.current.cursor,
      ...(selected ? { selected } : {}),
      ...(player ? { player } : {}),
    });
  }

  private isSelectionAvailable(optionIndex: number, missionIndex: number): OpenMissionSelection | null {
    const selection = resolveOpenMissionSelection(this.model, optionIndex, missionIndex);
    if (!selection) return null;
    if (this.missionAccess && !this.missionAccess(selection)) return null;
    return selection;
  }

  private applySelection(selection: OpenMissionSelection): void {
    this.current.optionIndex = selection.optionIndex;
    this.current.missionIndex = selection.missionIndex;
    this.current.missionId = selection.missionId;
    this.current.selectedEntityId = null;
    this.refreshMission();
  }

  /** Этап 18.1: смена дома с пропуском недоступных опций (кампания). */
  private selectAdjacentOption(optionIndex: number, delta: number): void {
    const groups = listOpenMissionGroups(this.model);
    if (groups.length === 0) return;
    for (let step = 1; step <= groups.length; step++) {
      const option = wrapIndex(optionIndex + delta * step, groups.length);
      const selection = this.isSelectionAvailable(option, 0);
      if (selection) {
        this.applySelection(selection);
        return;
      }
    }
  }

  /** Этап 18.1: смена миссии внутри дома с обходом только доступных (кампания). */
  private selectAdjacentMission(optionIndex: number, missionIndex: number, delta: number): void {
    const groups = listOpenMissionGroups(this.model);
    if (groups.length === 0) return;
    const option = wrapIndex(optionIndex, groups.length);
    const group = groups[option]!;
    const available: number[] = [];
    for (let index = 0; index < group.missions.length; index++) {
      if (this.isSelectionAvailable(option, index)) available.push(index);
    }
    if (available.length === 0) return;
    const position = available.indexOf(missionIndex);
    const nextPosition =
      position < 0 ? 0 : wrapIndex(position + delta, available.length);
    const selection = this.isSelectionAvailable(option, available[nextPosition]!);
    if (selection) this.applySelection(selection);
  }

  private moveCursor(dx: number, dy: number): void {
    this.current.cursor = moveOpenCursor(this.current.cursor, dx, dy, this.activeMap());
  }

  private selectAtCursor(): void {
    this.current.selectedEntityId = selectOpenEntityAt(
      this.currentEntities,
      this.current.cursor,
      this.activeMap(),
    );
  }

  /** Выдаёт приказ сущности игрока (move/attack/hold/stop). */
  issueOrder(entityId: string, input: OpenLogicOrder): boolean {
    const entity = this.currentEntities.find((candidate) => candidate.id === entityId);
    if (!entity || !entity.alive || entity.faction !== "player") return false;
    let order: OpenLogicOrder;
    try {
      order = validateOpenLogicOrder(input);
    } catch {
      return false;
    }
    const normalized = issueOpenOrder(
      order,
      entity,
      this.currentEntities,
      this.activeMap(),
      this.model,
    );
    if (!normalized) return false;
    entity.order = normalized;
    this.pathCache.delete(entity.id);
    this.refreshDerived();
    return true;
  }

  /** Приказ выбранной сущности: move/attack в точку или по цели, либо hold/stop. */
  orderSelected(
    kind: OpenLogicOrder["kind"],
    target?: OpenLogicPoint | string,
  ): boolean {
    const selectedId = this.current.selectedEntityId;
    if (selectedId === null) return false;
    if (kind === "move") {
      if (typeof target !== "object" || target === null) return false;
      return this.issueOrder(selectedId, {
        kind: "move",
        x: target.x,
        y: target.y,
      });
    }
    if (kind === "attack") {
      if (typeof target !== "string") return false;
      return this.issueOrder(selectedId, { kind: "attack", targetId: target });
    }
    return this.issueOrder(selectedId, { kind });
  }

  /** Ставит производство/постройку в очередь производителя, списывая стоимость. */
  startProduction(producerId: string, typeId: string): OpenLogicProductionEntry | null {
    const producer = this.currentEntities.find(
      (candidate) => candidate.id === producerId && candidate.alive,
    );
    if (!producer) return null;
    const check = canOpenStartProduction(
      producer,
      typeId,
      this.currentEntities,
      this.model,
      this.current.resources,
      this.current.production.length,
    );
    if (!check.ok || !check.kind) return null;
    if (this.current.production.length >= OPEN_LOGIC_MAX_PRODUCTION) return null;
    for (const [resource, amount] of Object.entries(check.cost ?? {})) {
      if (!Object.hasOwn(check.cost ?? {}, resource)) continue;
      const current = Object.hasOwn(this.current.resources, resource)
        ? this.current.resources[resource]!
        : 0;
      this.current.resources[resource] = current - amount;
    }
    const usedIds = new Set(this.current.production.map((entry) => entry.id));
    let id = `prod_${this.takeSequence("production")}`;
    while (usedIds.has(id)) id = `prod_${this.takeSequence("production")}`;
    const entry: OpenLogicProductionEntry = {
      id,
      producerId,
      type: typeId,
      kind: check.kind,
      progressMs: 0,
      buildTimeMs: check.buildTimeMs ?? 0,
    };
    this.current.production.push(entry);
    this.refreshDerived();
    return { ...entry };
  }

  /** Этап 18.1: выдача порядкового номера id с закольцовыванием в границах схемы снимка. */
  private takeSequence(kind: "production" | "built" | "spawn"): number {
    let current: number;
    if (kind === "production") {
      current = this.nextProductionSeq;
      this.nextProductionSeq = current >= openLogicSessionMaxSeq ? 1 : current + 1;
    } else if (kind === "built") {
      current = this.nextBuiltSeq;
      this.nextBuiltSeq = current >= openLogicSessionMaxSeq ? 1 : current + 1;
    } else {
      current = this.nextSpawnSeq;
      this.nextSpawnSeq = current >= openLogicSessionMaxSeq ? 1 : current + 1;
    }
    return current;
  }

  private nextGeneratedId(prefix: string, typeId: string, used: Set<string>): string {
    let seq =
      prefix === "built" ? this.takeSequence("built") : this.takeSequence("spawn");
    let id = `${typeId}_${prefix}_${seq}`;
    while (used.has(id)) {
      seq = prefix === "built" ? this.takeSequence("built") : this.takeSequence("spawn");
      id = `${typeId}_${prefix}_${seq}`;
    }
    return id;
  }

  private createEntityForType(
    kind: "unit" | "building",
    typeId: string,
    x: number,
    y: number,
    cellWidth: number,
    cellHeight: number,
    built: boolean,
    factionOverride?: "player" | "enemy" | "neutral",
  ): OpenLogicEntity | null {
    const used = new Set(this.currentEntities.map((entity) => entity.id));
    if (this.currentEntities.length >= OPEN_LOGIC_MAX_ENTITIES) return null;
    if (kind === "unit") {
      const unit = getOpenUnitDefinition(this.model, typeId);
      if (!unit) return null;
      const maxHp = Math.max(1, Math.round(unit.hp));
      const id = this.nextGeneratedId(built ? "built" : "spawn", typeId, used);
      return {
        id,
        type: typeId,
        kind: "unit",
        ...(unit.name !== undefined ? { name: unit.name } : {}),
        faction: factionOverride ?? unit.faction,
        x: roundOpenCoordinate(x),
        y: roundOpenCoordinate(y),
        width: unit.width,
        height: unit.height,
        alive: true,
        hp: maxHp,
        maxHp,
        built,
        order: null,
        cooldownMs: 0,
      };
    }
    const building = getOpenBuildingDefinition(this.model, typeId);
    if (!building) return null;
    const maxHp = Math.max(1, Math.round(building.hp));
    const id = this.nextGeneratedId(built ? "built" : "spawn", typeId, used);
    void cellWidth;
    void cellHeight;
    return {
      id,
      type: typeId,
      kind: "building",
      ...(building.name !== undefined ? { name: building.name } : {}),
      faction: factionOverride ?? building.faction,
      x: roundOpenCoordinate(x),
      y: roundOpenCoordinate(y),
      width: building.footprint.width * cellWidth,
      height: building.footprint.height * cellHeight,
      alive: true,
      hp: maxHp,
      maxHp,
      built,
      order: null,
      cooldownMs: 0,
    };
  }

  private stepProduction(dtMs: number): boolean {
    const map = this.activeMap();
    if (!map) return false;
    let changed = false;
    const remaining: OpenLogicProductionEntry[] = [];
    for (const entry of this.current.production) {
      const producer = this.currentEntities.find(
        (entity) => entity.id === entry.producerId && entity.alive,
      );
      if (!producer) {
        changed = true;
        continue;
      }
      const progress = Math.round(entry.progressMs + dtMs);
      if (progress < entry.buildTimeMs) {
        remaining.push({ ...entry, progressMs: progress });
        continue;
      }
      let widthCells = 1;
      let heightCells = 1;
      if (entry.kind === "building") {
        const definition = getOpenBuildingDefinition(this.model, entry.type);
        if (!definition) {
          changed = true;
          continue;
        }
        widthCells = definition.footprint.width;
        heightCells = definition.footprint.height;
      } else {
        const definition = getOpenUnitDefinition(this.model, entry.type);
        if (!definition) {
          changed = true;
          continue;
        }
        widthCells = Math.max(1, Math.ceil(definition.width / map.cellWidth));
        heightCells = Math.max(1, Math.ceil(definition.height / map.cellHeight));
      }
      const originCell = {
        x: Math.floor(producer.x / map.cellWidth),
        y: Math.floor(producer.y / map.cellHeight),
      };
      const cell = findOpenPlacementCell(map, this.currentEntities, widthCells, heightCells, originCell, {
        buildable: entry.kind === "building",
      });
      if (!cell) {
        // Нет свободной клетки — ждём, сохраняя завершённую очередь.
        remaining.push({ ...entry, progressMs: entry.buildTimeMs });
        continue;
      }
      const created = this.createEntityForType(
        entry.kind,
        entry.type,
        cell.x * map.cellWidth,
        cell.y * map.cellHeight,
        map.cellWidth,
        map.cellHeight,
        true,
      );
      if (!created) {
        changed = true;
        continue;
      }
      this.currentEntities.push(created);
      changed = true;
    }
    this.current.production = remaining;
    return changed;
  }

  private spawnSpecPosition(
    spec: {
      x?: number;
      y?: number;
      cell?: { x: number; y: number };
      zoneId?: string;
    },
    map: GameModel["maps"][string],
  ): { x: number; y: number } {
    if (spec.x !== undefined && spec.y !== undefined) return { x: spec.x, y: spec.y };
    if (spec.cell) return { x: spec.cell.x * map.cellWidth, y: spec.cell.y * map.cellHeight };
    if (spec.zoneId) {
      const zone = map.zones.find((candidate) => candidate.id === spec.zoneId);
      if (zone) {
        return {
          x: zone.x * map.cellWidth + (zone.width * map.cellWidth) / 2,
          y: zone.y * map.cellHeight + (zone.height * map.cellHeight) / 2,
        };
      }
    }
    return { x: 0, y: 0 };
  }

  private spawnWave(spawn: GameModelSpawn): boolean {
    const map = this.activeMap();
    if (!map) return false;
    let spawnedAny = false;
    const spawnOne = (kind: "unit" | "building", typeId: string, spec: {
      faction?: "player" | "enemy" | "neutral";
      x?: number;
      y?: number;
      cell?: { x: number; y: number };
      zoneId?: string;
    }) => {
      if (this.currentEntities.length >= OPEN_LOGIC_MAX_ENTITIES) return;
      const definition =
        kind === "unit"
          ? getOpenUnitDefinition(this.model, typeId)
          : getOpenBuildingDefinition(this.model, typeId);
      if (!definition) return;
      const widthPx = kind === "unit" ? (definition as { width: number }).width : (definition as { footprint: { width: number } }).footprint.width * map.cellWidth;
      const heightPx = kind === "unit" ? (definition as { height: number }).height : (definition as { footprint: { height: number } }).footprint.height * map.cellHeight;
      const widthCells = Math.max(1, Math.ceil(widthPx / map.cellWidth));
      const heightCells = Math.max(1, Math.ceil(heightPx / map.cellHeight));
      const base = this.spawnSpecPosition(spec, map);
      const origin = {
        x: Math.floor(base.x / map.cellWidth),
        y: Math.floor(base.y / map.cellHeight),
      };
      const cell = findOpenPlacementCell(map, this.currentEntities, widthCells, heightCells, origin, {
        buildable: kind === "building",
      });
      if (!cell) return;
      const created = this.createEntityForType(
        kind,
        typeId,
        cell.x * map.cellWidth,
        cell.y * map.cellHeight,
        map.cellWidth,
        map.cellHeight,
        false,
        spec.faction,
      );
      if (!created) return;
      this.currentEntities.push(created);
      spawnedAny = true;
    };
    for (const entry of spawn.units) {
      for (let index = 0; index < entry.count; index++) {
        spawnOne("unit", entry.unitType, entry);
      }
    }
    for (const entry of spawn.buildings) {
      for (let index = 0; index < entry.count; index++) {
        spawnOne("building", entry.buildingType, entry);
      }
    }
    return spawnedAny;
  }

  private spawnContext(mission: GameModelMission): {
    elapsedMs: number;
    variables: Record<string, number>;
    resources: Record<string, number>;
    collectedResources: Record<string, number>;
    entities: GameModelEntitySnapshot[];
  } {
    void mission;
    return {
      elapsedMs: this.current.missionTimeMs,
      variables: this.current.variables,
      resources: this.current.resources,
      collectedResources: this.current.collectedResources,
      entities: this.currentEntities.map((entity) => ({
        id: entity.id,
        type: entity.type,
        kind: entity.kind,
        faction: entity.faction,
        alive: entity.alive,
        built: entityBuilt(entity),
        x: entity.x,
        y: entity.y,
      })),
    };
  }

  private stepSpawns(mission: GameModelMission): boolean {
    const context = this.spawnContext(mission);
    let changed = false;
    for (const spawn of mission.spawns) {
      const maxWaves = spawn.repeat?.maxWaves ?? 1;
      const entry: OpenLogicSpawnState = Object.hasOwn(this.current.spawns, spawn.id)
        ? { ...this.current.spawns[spawn.id]! }
        : { waves: 0, nextMs: null };
      if (entry.waves >= maxWaves) continue;
      let ready = false;
      if (spawn.trigger.kind !== "manual") {
        if (entry.waves === 0) {
          ready = evaluateGameModelSpawnTrigger(spawn.trigger, context, this.model, mission);
        } else if (spawn.repeat && entry.nextMs !== null && this.current.missionTimeMs >= entry.nextMs) {
          ready = true;
        }
      }
      if (!ready) continue;
      entry.waves += 1;
      if (spawn.repeat && entry.waves < maxWaves) {
        const base =
          entry.waves === 1
            ? spawn.trigger.kind === "time"
              ? spawn.trigger.atMs
              : this.current.missionTimeMs
            : (entry.nextMs ?? this.current.missionTimeMs);
        entry.nextMs = Math.min(
          OPEN_LOGIC_MAX_NEXT_SPAWN_MS,
          Math.max(0, Math.round(base + spawn.repeat.everyMs)),
        );
      } else {
        entry.nextMs = null;
      }
      Object.defineProperty(this.current.spawns, spawn.id, {
        value: entry,
        enumerable: true,
        configurable: true,
        writable: true,
      });
      this.spawnWave(spawn);
      changed = true;
    }
    return changed;
  }

  private clearEntityPath(entityId: string): void {
    this.pathCache.delete(entityId);
  }

  private waypointFor(
    entity: OpenLogicEntity,
    targetCell: { x: number; y: number },
    map: GameModel["maps"][string],
  ): { x: number; y: number } | null {
    const fromCell = {
      x: Math.min(map.width - 1, Math.max(0, Math.floor(entity.x / map.cellWidth))),
      y: Math.min(map.height - 1, Math.max(0, Math.floor(entity.y / map.cellHeight))),
    };
    if (fromCell.x === targetCell.x && fromCell.y === targetCell.y) return null;
    let cached = this.pathCache.get(entity.id);
    if (
      cached &&
      cached.targetCell.x === targetCell.x &&
      cached.targetCell.y === targetCell.y &&
      cached.failed
    ) {
      return null;
    }
    if (
      !cached ||
      cached.targetCell.x !== targetCell.x ||
      cached.targetCell.y !== targetCell.y ||
      cached.cells.length === 0
    ) {
      const path = planOpenPath(map, fromCell, targetCell);
      if (!path) {
        this.pathCache.set(entity.id, { targetCell, cells: [], failed: true });
        return null;
      }
      cached = { targetCell, cells: path.cells, failed: false };
      this.pathCache.set(entity.id, cached);
    }
    while (
      cached.cells.length > 0 &&
      cached.cells[0]!.x === fromCell.x &&
      cached.cells[0]!.y === fromCell.y
    ) {
      cached.cells.shift();
    }
    const next = cached.cells[0];
    if (!next) return null;
    return { x: next.x * map.cellWidth, y: next.y * map.cellHeight };
  }

  private moveEntity(entity: OpenLogicEntity, destination: { x: number; y: number }, dtMs: number): boolean {
    const map = this.activeMap();
    const result = advanceOpenMovement(entity, destination, map, dtMs, this.model);
    entity.x = result.x;
    entity.y = result.y;
    return result.arrived;
  }

  private stepMovement(dtMs: number): void {
    const map = this.activeMap();
    const entityById = new Map(this.currentEntities.map((entity) => [entity.id, entity]));
    for (const entity of this.currentEntities) {
      if (!entity.alive || entity.kind !== "unit") continue;
      const order = entityOrder(entity);
      if (!order || order.kind === "hold" || order.kind === "stop") continue;
      const unit = getOpenUnitDefinition(this.model, entity.type);
      if (!unit || unit.speed <= 0 || unit.movement === "static") continue;
      if (order.kind === "move") {
        if (order.x === undefined || order.y === undefined) {
          entity.order = null;
          continue;
        }
        if (!map) {
          entity.order = null;
          continue;
        }
        const dest = { x: order.x, y: order.y };
        if (unit.movement === "air") {
          if (this.moveEntity(entity, dest, dtMs)) {
            entity.order = null;
            this.clearEntityPath(entity.id);
          }
          continue;
        }
        const targetCell = {
          x: Math.min(map.width - 1, Math.max(0, Math.floor(order.x / map.cellWidth))),
          y: Math.min(map.height - 1, Math.max(0, Math.floor(order.y / map.cellHeight))),
        };
        const fromCell = {
          x: Math.min(map.width - 1, Math.max(0, Math.floor(entity.x / map.cellWidth))),
          y: Math.min(map.height - 1, Math.max(0, Math.floor(entity.y / map.cellHeight))),
        };
        if (fromCell.x === targetCell.x && fromCell.y === targetCell.y) {
          if (this.moveEntity(entity, dest, dtMs)) {
            entity.order = null;
            this.clearEntityPath(entity.id);
          }
          continue;
        }
        const waypoint = this.waypointFor(entity, targetCell, map);
        if (!waypoint) continue;
        if (this.moveEntity(entity, waypoint, dtMs)) {
          const cached = this.pathCache.get(entity.id);
          if (cached && cached.cells.length > 0) cached.cells.shift();
        }
        continue;
      }
      // attack
      if (order.targetId === undefined) {
        entity.order = null;
        continue;
      }
      const target = entityById.get(order.targetId);
      if (!target || !target.alive) {
        entity.order = null;
        this.clearEntityPath(entity.id);
        continue;
      }
      const attackerCenter = entityCenter(entity);
      const targetCenter = entityCenter(target);
      const range = entityAttackRangePx(this.model, entity, map);
      const distance = Math.hypot(targetCenter.x - attackerCenter.x, targetCenter.y - attackerCenter.y);
      if (distance <= range + 0.001) continue;
      if (!map) continue;
      const dest = {
        x: target.x + (target.width - entity.width) / 2,
        y: target.y + (target.height - entity.height) / 2,
      };
      if (unit.movement === "air") {
        this.moveEntity(entity, dest, dtMs);
        continue;
      }
      const targetCell = {
        x: Math.min(map.width - 1, Math.max(0, Math.floor((target.x + target.width / 2) / map.cellWidth))),
        y: Math.min(map.height - 1, Math.max(0, Math.floor((target.y + target.height / 2) / map.cellHeight))),
      };
      const fromCell = {
        x: Math.min(map.width - 1, Math.max(0, Math.floor(entity.x / map.cellWidth))),
        y: Math.min(map.height - 1, Math.max(0, Math.floor(entity.y / map.cellHeight))),
      };
      if (fromCell.x === targetCell.x && fromCell.y === targetCell.y) {
        this.moveEntity(entity, dest, dtMs);
        continue;
      }
      const waypoint = this.waypointFor(entity, targetCell, map);
      if (!waypoint) continue;
      if (this.moveEntity(entity, waypoint, dtMs)) {
        const cached = this.pathCache.get(entity.id);
        if (cached && cached.cells.length > 0) cached.cells.shift();
      }
    }
  }

  private stepAi(): void {
    for (const entity of this.currentEntities) {
      if (!entity.alive || entity.faction !== "enemy" || entity.kind !== "unit") continue;
      const current = entityOrder(entity);
      const order = planOpenEnemyAi(entity, this.currentEntities, this.model);
      if (order.kind === "hold") {
        if (current !== null) {
          entity.order = { kind: "hold" };
          this.clearEntityPath(entity.id);
        }
        continue;
      }
      if (
        current &&
        current.kind === "attack" &&
        current.targetId === order.targetId
      ) {
        continue;
      }
      entity.order = order;
      this.clearEntityPath(entity.id);
    }
  }

  private stepCombat(dtMs: number): boolean {
    const map = this.activeMap();
    const entityById = new Map(this.currentEntities.map((entity) => [entity.id, entity]));
    let attackedAny = false;
    const orderedIds = this.currentEntities.map((entity) => entity.id);
    for (const id of orderedIds) {
      const attacker = entityById.get(id);
      if (!attacker || !attacker.alive) continue;
      const cooldown = entityCooldownMs(attacker);
      if (cooldown - dtMs > 0) {
        attacker.cooldownMs = Math.max(0, Math.round(cooldown - dtMs));
        continue;
      }
      if (!entityHasDamage(this.model, attacker)) {
        attacker.cooldownMs = 0;
        continue;
      }
      const order = entityOrder(attacker);
      let target: OpenLogicEntity | undefined;
      if (order && order.kind === "attack" && order.targetId !== undefined) {
        const candidate = entityById.get(order.targetId);
        if (candidate && candidate.alive) target = candidate;
      }
      if (!target) {
        // Авто-поиск цели для обороны ограничиваем интервалом, чтобы не сканировать
        // всех противников на каждом кадре (произвольный сценарий до 60 000 кадров).
        if ((this.levelFrame - 1) % 10 !== 0) {
          attacker.cooldownMs = 0;
          continue;
        }
        const targetId = findOpenAttackTarget(this.currentEntities, attacker, this.model, map);
        if (targetId !== null) target = entityById.get(targetId);
      }
      if (!target) {
        attacker.cooldownMs = Math.max(
          0,
          Math.round(entityCooldownMs(attacker) - Math.max(0, dtMs)),
        );
        continue;
      }
      const result = resolveOpenCombatTick(attacker, target, this.model, map, dtMs);
      entityById.set(attacker.id, result.attacker);
      entityById.set(target.id, result.target);
      const attackerIndex = this.currentEntities.findIndex((entity) => entity.id === attacker.id);
      const targetIndex = this.currentEntities.findIndex((entity) => entity.id === target!.id);
      if (attackerIndex >= 0) this.currentEntities[attackerIndex] = result.attacker;
      if (targetIndex >= 0) this.currentEntities[targetIndex] = result.target;
      if (result.attacked) {
        attackedAny = true;
        if (result.killed) {
          this.clearEntityPath(result.target.id);
          // Цель погибла — все атакующие с приказом attack на неё сбрасывают приказ.
          for (const other of this.currentEntities) {
            const otherOrder = entityOrder(other);
            if (
              otherOrder &&
              otherOrder.kind === "attack" &&
              otherOrder.targetId === result.target.id
            ) {
              other.order = null;
              this.clearEntityPath(other.id);
            }
          }
        }
      }
    }
    return attackedAny;
  }

  private storageLimit(resource: string): number | undefined {
    const baseMax = Object.hasOwn(this.model.resources, resource)
      ? this.model.resources[resource]!.max
      : undefined;
    if (baseMax === undefined) return undefined;
    const bonus = computeOpenStorageBonus(this.model, this.currentEntities);
    const storage = Object.hasOwn(bonus, resource) ? bonus[resource]! : 0;
    return Math.min(1_000_000_000, baseMax + Math.max(0, storage));
  }

  private adjustResource(resource: string, amount: number): void {
    if (!Object.hasOwn(this.model.resources, resource) || amount === 0) return;
    const current = ownNumber(this.current.resources, resource);
    let next = Math.max(-1_000_000_000, Math.min(1_000_000_000, current + amount));
    if (amount > 0) {
      const max = this.storageLimit(resource);
      if (max !== undefined) next = Math.min(max, next);
    }
    setOwnNumber(this.current.resources, resource, next);
  }

  private applyScriptAction(action: GameModelScriptAction): boolean {
    switch (action.kind) {
      case "setVariable": {
        const exists = Object.hasOwn(this.current.variables, action.name);
        if (!exists && Object.keys(this.current.variables).length >= OPEN_LOGIC_MAX_VARIABLES) {
          return false;
        }
        const current = ownNumber(this.current.variables, action.name);
        const next =
          action.op === "set"
            ? action.value
            : action.op === "add"
              ? current + action.value
              : current - action.value;
        setOwnNumber(this.current.variables, action.name, clampVariableValue(next));
        return true;
      }
      case "addResource":
        this.adjustResource(action.resource, action.amount);
        return true;
      case "collectResource": {
        if (!Object.hasOwn(this.model.resources, action.resource)) return false;
        const current = ownNumber(this.current.collectedResources, action.resource);
        const next = Math.max(0, Math.min(1_000_000_000, current + action.amount));
        setOwnNumber(this.current.collectedResources, action.resource, next);
        this.adjustResource(action.resource, action.amount);
        return true;
      }
      case "spawn":
        return this.triggerSpawnInternal(action.spawnId);
      case "message": {
        this.current.messages.push(truncate(action.text, 256));
        while (this.current.messages.length > OPEN_LOGIC_MAX_MESSAGES) {
          this.current.messages.shift();
        }
        return true;
      }
      case "finishMission": {
        if (this.current.phase !== "level" && this.current.phase !== "pause") return false;
        this.current.phase = action.outcome;
        return true;
      }
    }
  }

  private runScriptActions(script: GameModelMissionScript): void {
    for (const action of script.actions) {
      this.applyScriptAction(action);
      if (this.current.phase === "victory" || this.current.phase === "defeat") break;
    }
  }

  private stepMissionScripts(mission: GameModelMission): void {
    if (mission.scripts.length === 0) return;
    for (const script of mission.scripts) {
      if (this.current.phase !== "level") return;
      const maxRuns = script.repeat?.maxRuns ?? 1;
      const entry: OpenLogicScriptState = Object.hasOwn(this.current.scripts, script.id)
        ? { ...this.current.scripts[script.id]! }
        : { runs: 0, nextMs: null };
      if (entry.runs >= maxRuns) continue;
      let ready = false;
      if (script.trigger.kind !== "manual") {
        if (entry.runs === 0) {
          // Контекст пересобирается на каждый скрипт: условия видят действия предыдущих скриптов кадра.
          const context = this.spawnContext(mission);
          ready = evaluateGameModelSpawnTrigger(script.trigger, context, this.model, mission);
        } else if (
          script.repeat &&
          entry.nextMs !== null &&
          this.current.missionTimeMs >= entry.nextMs
        ) {
          ready = true;
        }
      }
      if (!ready) continue;
      entry.runs += 1;
      if (script.repeat && entry.runs < maxRuns) {
        const base =
          entry.runs === 1
            ? script.trigger.kind === "time"
              ? script.trigger.atMs
              : this.current.missionTimeMs
            : (entry.nextMs ?? this.current.missionTimeMs);
        entry.nextMs = Math.min(
          OPEN_LOGIC_MAX_NEXT_SPAWN_MS,
          Math.max(0, Math.round(base + script.repeat.everyMs)),
        );
      } else {
        entry.nextMs = null;
      }
      Object.defineProperty(this.current.scripts, script.id, {
        value: entry,
        enumerable: true,
        configurable: true,
        writable: true,
      });
      this.runScriptActions(script);
    }
  }

  private evaluateMissionRules(mission: GameModelMission): void {
    if (this.rulesMode !== "auto" || this.current.phase !== "level") return;
    const missionId = this.current.missionId;
    if (missionId === null || !Object.hasOwn(this.model.missions, missionId)) return;
    const evaluation = evaluateGameModelMission(this.model, missionId, this.spawnContext(mission));
    if (evaluation.status === "victory" || evaluation.status === "defeat") {
      this.current.phase = evaluation.status;
    }
  }

  private stepSimulationFrame(): { combat: boolean; production: boolean } {
    const dtMs = OPEN_LOGIC_FRAME_MS;
    const mission = this.currentMission();
    const income = computeOpenPassiveIncome(this.model, this.currentEntities);
    const storageBonus = computeOpenStorageBonus(this.model, this.currentEntities);
    accrueOpenIncome(
      this.model,
      income,
      this.incomeAccumulators,
      this.current.resources,
      storageBonus,
    );
    const production = this.stepProduction(dtMs);
    if (mission) this.stepSpawns(mission);
    if ((this.levelFrame - 1) % OPEN_LOGIC_AI_INTERVAL_FRAMES === 0) this.stepAi();
    this.stepMovement(dtMs);
    const combat = this.stepCombat(dtMs);
    if (mission) {
      this.stepMissionScripts(mission);
      this.evaluateMissionRules(mission);
    }
    return { combat, production };
  }

  /** Один кадр (1/60 с) с маской ввода; кнопки срабатывают по фронту нажатия. */
  step(inputMask: number): OpenLogicStepEvents {
    const mask = inputMask & 0xff;
    const pressed = mask & ~this.previousInputMask;
    this.previousInputMask = mask;
    const beforePhase = this.current.phase;
    const beforeMission = this.current.missionId;
    const beforeSelection = this.current.selectedEntityId;
    const accept = (bit: number) => (pressed & bit) !== 0;
    const current = this.current;
    let sfx: OpenLogicStepEvents["sfx"];
    let combat = false;
    let production = false;

    if (current.phase === "title") {
      if (accept(CONFIRM_BITS)) {
        current.phase = "menu";
        sfx = "confirm";
      }
    } else if (current.phase === "menu") {
      if (accept(CONFIRM_BITS)) {
        current.phase = "select";
        sfx = "confirm";
      } else if (accept(INPUT_B)) {
        current.phase = "title";
        sfx = "cancel";
      }
    } else if (current.phase === "select") {
      if (accept(INPUT_LEFT | INPUT_RIGHT)) {
        const delta = accept(INPUT_LEFT) ? -1 : 1;
        this.selectAdjacentOption(current.optionIndex, delta);
        sfx = "move";
      } else if (accept(INPUT_UP | INPUT_DOWN)) {
        const delta = accept(INPUT_UP) ? -1 : 1;
        this.selectAdjacentMission(current.optionIndex, current.missionIndex, delta);
        sfx = "move";
      } else if (accept(CONFIRM_BITS)) {
        current.phase = "briefing";
        sfx = "confirm";
      } else if (accept(INPUT_B)) {
        current.phase = "menu";
        sfx = "cancel";
      }
    } else if (current.phase === "briefing") {
      if (accept(CONFIRM_BITS)) {
        current.phase = "level";
        current.missionTimeMs = 0;
        this.levelFrame = 0;
        sfx = "confirm";
      } else if (accept(INPUT_B)) {
        current.phase = "select";
        sfx = "cancel";
      }
    } else if (current.phase === "level") {
      if (accept(INPUT_START)) {
        current.phase = "pause";
        sfx = "confirm";
      } else {
        const commandCombo = accept(INPUT_A) && accept(INPUT_B);
        const holdCombo = accept(INPUT_B) && accept(INPUT_C);
        let dx = 0;
        let dy = 0;
        if (accept(INPUT_LEFT)) dx -= CURSOR_MOVE_BIT;
        if (accept(INPUT_RIGHT)) dx += CURSOR_MOVE_BIT;
        if (accept(INPUT_UP)) dy -= CURSOR_MOVE_BIT;
        if (accept(INPUT_DOWN)) dy += CURSOR_MOVE_BIT;
        if (dx !== 0 || dy !== 0) {
          this.moveCursor(dx, dy);
          sfx = "move";
        }
        if (commandCombo) {
          const selectedId = current.selectedEntityId;
          if (selectedId !== null) {
            const selected = this.currentEntities.find(
              (entity) => entity.id === selectedId && entity.alive,
            );
            if (selected && selected.faction === "player") {
              const cursorCell = {
                x: Math.floor(current.cursor.x / (this.activeMap()?.cellWidth ?? 8)),
                y: Math.floor(current.cursor.y / (this.activeMap()?.cellHeight ?? 8)),
              };
              const target = this.currentEntities.find(
                (entity) =>
                  entity.alive &&
                  entity.id !== selected.id &&
                  entity.faction !== selected.faction &&
                  cursorCell.x >= Math.floor(entity.x / (this.activeMap()?.cellWidth ?? 8)) &&
                  cursorCell.x <
                    Math.ceil((entity.x + entity.width) / (this.activeMap()?.cellWidth ?? 8)) &&
                  cursorCell.y >= Math.floor(entity.y / (this.activeMap()?.cellHeight ?? 8)) &&
                  cursorCell.y <
                    Math.ceil((entity.y + entity.height) / (this.activeMap()?.cellHeight ?? 8)),
              );
              if (target) {
                if (this.issueOrder(selected.id, { kind: "attack", targetId: target.id })) {
                  sfx = "select";
                }
              } else if (
                this.issueOrder(selected.id, {
                  kind: "move",
                  x: current.cursor.x,
                  y: current.cursor.y,
                })
              ) {
                sfx = "move";
              }
            }
          }
        } else if (holdCombo) {
          this.orderSelected("hold");
          sfx = "select";
        } else if (accept(INPUT_A)) {
          this.selectAtCursor();
          sfx = "select";
        } else if (accept(INPUT_B)) {
          current.selectedEntityId = null;
          sfx = "cancel";
        } else if (accept(INPUT_C)) {
          current.selectedEntityId = cycleOpenSelection(this.currentEntities, current.selectedEntityId);
          sfx = "select";
        }
        current.missionTimeMs = Math.min(
          OPEN_LOGIC_MAX_MISSION_TIME_MS,
          Math.round(current.missionTimeMs + OPEN_LOGIC_FRAME_MS),
        );
        this.levelFrame = Math.min(openLogicSessionMaxSeq, this.levelFrame + 1);
        const simulated = this.stepSimulationFrame();
        combat = simulated.combat;
        production = simulated.production;
      }
    } else if (current.phase === "pause") {
      if (accept(INPUT_START)) {
        current.phase = "level";
        sfx = "confirm";
      } else if (accept(INPUT_B)) {
        current.phase = "title";
        sfx = "cancel";
      }
    } else if (current.phase === "victory" || current.phase === "defeat") {
      if (accept(CONFIRM_BITS)) {
        current.phase = "level";
        current.missionTimeMs = 0;
        this.levelFrame = 0;
        sfx = "confirm";
      } else if (accept(INPUT_B)) {
        current.phase = "title";
        sfx = "cancel";
      }
    }
    this.refreshDerived();
    const outcome =
      (current.phase === "victory" || current.phase === "defeat") &&
      beforePhase !== current.phase
        ? current.phase
        : undefined;
    return {
      phaseChanged: beforePhase !== current.phase,
      missionChanged: beforeMission !== current.missionId,
      selectionChanged: beforeSelection !== current.selectedEntityId,
      ...(sfx !== undefined ? { sfx } : {}),
      ...(combat ? { combat: true } : {}),
      ...(production ? { production: true } : {}),
      ...(outcome !== undefined ? { outcome } : {}),
    };
  }

  private triggerSpawnInternal(spawnId: string): boolean {
    const mission = this.currentMission();
    if (!mission) return false;
    const spawn = mission.spawns.find((candidate) => candidate.id === spawnId);
    if (!spawn) return false;
    const maxWaves = spawn.repeat?.maxWaves ?? 1;
    const entry: OpenLogicSpawnState = Object.hasOwn(this.current.spawns, spawn.id)
      ? { ...this.current.spawns[spawn.id]! }
      : { waves: 0, nextMs: null };
    if (entry.waves >= maxWaves) return false;
    entry.waves += 1;
    // Ручные волны не ставятся на таймер: каждая следующая — отдельный triggerSpawn.
    entry.nextMs = null;
    Object.defineProperty(this.current.spawns, spawn.id, {
      value: entry,
      enumerable: true,
      configurable: true,
      writable: true,
    });
    this.spawnWave(spawn);
    return true;
  }

  /** Ручной запуск волны спавна (trigger.kind === "manual") и повторных волн. */
  triggerSpawn(spawnId: string): boolean {
    if (!this.triggerSpawnInternal(spawnId)) return false;
    this.refreshDerived();
    return true;
  }

  /** Ручной запуск manual-скрипта миссии в фазах level/pause; каждая волна — отдельный вызов. */
  triggerScript(scriptId: string): boolean {
    if (this.current.phase !== "level" && this.current.phase !== "pause") return false;
    const mission = this.currentMission();
    if (!mission) return false;
    const script = mission.scripts.find((candidate) => candidate.id === scriptId);
    if (!script || script.trigger.kind !== "manual") return false;
    const maxRuns = script.repeat?.maxRuns ?? 1;
    const entry: OpenLogicScriptState = Object.hasOwn(this.current.scripts, script.id)
      ? { ...this.current.scripts[script.id]! }
      : { runs: 0, nextMs: null };
    if (entry.runs >= maxRuns) return false;
    entry.runs += 1;
    entry.nextMs = null;
    Object.defineProperty(this.current.scripts, script.id, {
      value: entry,
      enumerable: true,
      configurable: true,
      writable: true,
    });
    this.runScriptActions(script);
    this.refreshDerived();
    return true;
  }

  /** Явное завершение миссии (используется правилами 17.5/тестами). */
  finishMission(outcome: "victory" | "defeat"): void {
    if (this.current.phase !== "level" && this.current.phase !== "pause") return;
    this.current.phase = outcome;
    this.refreshDerived();
  }
}

function cloneOpenLogicStateRaw(state: OpenLogicState): OpenLogicState {
  return {
    ...state,
    cursor: { ...state.cursor },
    camera: { ...state.camera },
    resources: { ...state.resources },
    hud: {
      ...state.hud,
      resources: state.hud.resources.map((resource) => ({ ...resource })),
      objectives: state.hud.objectives.map((objective) => ({ ...objective })),
      lines: [...state.hud.lines],
    },
    entities: state.entities.map((entity) => ({
      ...entity,
      order: entity.order !== null ? { ...entity.order } : null,
    })),
    production: state.production.map((entry) => ({ ...entry })),
    spawns: Object.fromEntries(
      Object.entries(state.spawns).map(([id, entry]) => [id, { ...entry }]),
    ),
    collectedResources: { ...state.collectedResources },
    variables: { ...state.variables },
    messages: [...state.messages],
    scripts: Object.fromEntries(
      Object.entries(state.scripts).map(([id, entry]) => [id, { ...entry }]),
    ),
  };
}

function structuredCloneState(state: OpenLogicState): OpenLogicState {
  return validateOpenLogicState(cloneOpenLogicStateRaw(state));
}

function compareValue(path: string, expected: unknown, actual: unknown, mismatches: string[]): void {
  if (JSON.stringify(expected) !== JSON.stringify(actual)) {
    const detail = `${path}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`;
    mismatches.push(detail.length > 512 ? `${detail.slice(0, 511)}…` : detail);
  }
}

/** Сверяет снимок открытой логики с ожиданием checkpoint; возвращает список расхождений. */
export function evaluateOpenStateExpectation(
  state: OpenLogicState,
  expected: OpenLogicStateExpectation,
): string[] {
  const mismatches: string[] = [];
  if (expected.phase !== undefined) compareValue("phase", expected.phase, state.phase, mismatches);
  if (expected.optionIndex !== undefined)
    compareValue("optionIndex", expected.optionIndex, state.optionIndex, mismatches);
  if (expected.missionIndex !== undefined)
    compareValue("missionIndex", expected.missionIndex, state.missionIndex, mismatches);
  if (expected.missionId !== undefined)
    compareValue("missionId", expected.missionId, state.missionId, mismatches);
  if (expected.selectedEntityId !== undefined)
    compareValue("selectedEntityId", expected.selectedEntityId, state.selectedEntityId, mismatches);
  if (expected.missionTimeMs !== undefined)
    compareValue("missionTimeMs", expected.missionTimeMs, state.missionTimeMs, mismatches);
  if (expected.cursor !== undefined) {
    if (expected.cursor.x !== undefined) compareValue("cursor.x", expected.cursor.x, state.cursor.x, mismatches);
    if (expected.cursor.y !== undefined) compareValue("cursor.y", expected.cursor.y, state.cursor.y, mismatches);
  }
  if (expected.camera !== undefined) {
    if (expected.camera.x !== undefined) compareValue("camera.x", expected.camera.x, state.camera.x, mismatches);
    if (expected.camera.y !== undefined) compareValue("camera.y", expected.camera.y, state.camera.y, mismatches);
  }
  if (expected.resources !== undefined) {
    for (const [id, value] of Object.entries(expected.resources)) {
      const actual = Object.hasOwn(state.resources, id) ? state.resources[id] : undefined;
      compareValue(`resources.${id}`, value, actual, mismatches);
    }
  }
  if (expected.hud !== undefined) {
    const hudExpected = expected.hud;
    if (hudExpected.title !== undefined)
      compareValue("hud.title", hudExpected.title, state.hud.title, mismatches);
    if (hudExpected.missionName !== undefined)
      compareValue("hud.missionName", hudExpected.missionName, state.hud.missionName, mismatches);
    if (hudExpected.selectedLabel !== undefined)
      compareValue("hud.selectedLabel", hudExpected.selectedLabel, state.hud.selectedLabel, mismatches);
    if (hudExpected.resources !== undefined)
      compareValue("hud.resources", hudExpected.resources, state.hud.resources, mismatches);
    if (hudExpected.objectives !== undefined)
      compareValue("hud.objectives", hudExpected.objectives, state.hud.objectives, mismatches);
    if (hudExpected.lines !== undefined)
      compareValue("hud.lines", hudExpected.lines, state.hud.lines, mismatches);
  }
  if (expected.entityCount !== undefined)
    compareValue("entityCount", expected.entityCount, state.entities.length, mismatches);
  if (expected.entities !== undefined) {
    for (const entityExpectation of expected.entities) {
      const actual = state.entities.find((entity) => entity.id === entityExpectation.id);
      if (!actual) {
        compareValue(`entities.${entityExpectation.id}`, entityExpectation, null, mismatches);
        continue;
      }
      for (const field of [
        "type",
        "kind",
        "faction",
        "alive",
        "hp",
        "x",
        "y",
        "built",
        "order",
        "cooldownMs",
      ] as const) {
        if (entityExpectation[field] !== undefined) {
          compareValue(
            `entities.${entityExpectation.id}.${field}`,
            entityExpectation[field],
            actual[field],
            mismatches,
          );
        }
      }
    }
  }
  if (expected.production !== undefined)
    compareValue("production", expected.production, state.production, mismatches);
  if (expected.spawns !== undefined)
    compareValue("spawns", expected.spawns, state.spawns, mismatches);
  if (expected.collectedResources !== undefined) {
    for (const [id, value] of Object.entries(expected.collectedResources)) {
      const actual = Object.hasOwn(state.collectedResources, id)
        ? state.collectedResources[id]
        : undefined;
      compareValue(`collectedResources.${id}`, value, actual, mismatches);
    }
  }
  if (expected.variables !== undefined) {
    for (const [id, value] of Object.entries(expected.variables)) {
      const actual = Object.hasOwn(state.variables, id) ? state.variables[id] : undefined;
      compareValue(`variables.${id}`, value, actual, mismatches);
    }
  }
  if (expected.messages !== undefined)
    compareValue("messages", expected.messages, state.messages, mismatches);
  if (expected.scripts !== undefined)
    compareValue("scripts", expected.scripts, state.scripts, mismatches);
  return mismatches.slice(0, 64);
}

export function buttonsMask(buttons: readonly string[]): number {
  let mask = 0;
  for (const button of buttons) {
    switch (button) {
      case "up":
        mask |= INPUT_UP;
        break;
      case "down":
        mask |= INPUT_DOWN;
        break;
      case "left":
        mask |= INPUT_LEFT;
        break;
      case "right":
        mask |= INPUT_RIGHT;
        break;
      case "a":
        mask |= INPUT_A;
        break;
      case "b":
        mask |= INPUT_B;
        break;
      case "c":
        mask |= INPUT_C;
        break;
      case "start":
        mask |= INPUT_START;
        break;
      default:
        break;
    }
  }
  return mask;
}

function inputMasksByFrame(scenario: OpenLogicScenarioConfig): Uint16Array {
  const masks = new Uint16Array(scenario.frames);
  let mask = 0;
  let eventIndex = 0;
  for (let frame = 0; frame < scenario.frames; frame++) {
    while (
      eventIndex < scenario.events.length &&
      scenario.events[eventIndex]!.frame === frame
    ) {
      mask = buttonsMask(scenario.events[eventIndex]!.buttons);
      eventIndex++;
    }
    masks[frame] = mask;
  }
  return masks;
}

/**
 * Прогоняет скриптовый сценарий открытых функций без эталонных кадров:
 * состояние на checkpoint сверяется с ожиданием; frameCheck остаётся «не сравнивался»
 * (его заполняет сверка с оракулом в Extractor).
 */
export function runOpenLogicScenario(
  model: GameModel,
  scenarioInput: unknown,
): OpenLogicReport {
  const scenario = validateOpenLogicScenario(scenarioInput);
  const session = new OpenLogicSession(model, {
    viewport: scenario.viewport,
    rules: scenario.rules,
    ...(scenario.initialState !== undefined ? { initialState: scenario.initialState } : {}),
  });
  const warnings: string[] = [];
  const initialMissionId = session.state.missionId;
  const initialMission =
    initialMissionId !== null && Object.hasOwn(model.missions, initialMissionId)
      ? model.missions[initialMissionId]
      : undefined;
  if (
    scenario.initialState?.entities === undefined &&
    initialMission &&
    initialMission.placements.length > OPEN_LOGIC_MAX_ENTITIES
  ) {
    warnings.push(
      `mission '${initialMissionId}' has ${initialMission.placements.length} placements; only first ${OPEN_LOGIC_MAX_ENTITIES} are simulated`,
    );
  }
  const masks = inputMasksByFrame(scenario);
  const checkpointsByFrame = new Map<number, OpenLogicCheckpoint>();
  for (const checkpoint of scenario.checkpoints) checkpointsByFrame.set(checkpoint.frame, checkpoint);
  const sortedFrames = [...checkpointsByFrame.keys()].sort((a, b) => a - b);
  const reports: OpenLogicCheckpointReport[] = [];
  let checkpointCursor = 0;
  for (let frame = 0; frame < scenario.frames; frame++) {
    session.step(masks[frame]!);
    if (sortedFrames[checkpointCursor] !== frame) continue;
    const checkpoint = checkpointsByFrame.get(frame)!;
    const state = session.snapshot().state;
    const mismatches = evaluateOpenStateExpectation(state, checkpoint.expected);
    reports.push({
      ...(checkpoint.id !== undefined ? { id: checkpoint.id } : {}),
      frame,
      state,
      statePassed: mismatches.length === 0,
      mismatches,
      frameCheck: {
        compared: false,
        passed: true,
        minMatchRatio: checkpoint.minMatchRatio,
      },
    });
    checkpointCursor++;
  }
  const passed = reports.every(
    (checkpoint) => checkpoint.statePassed && checkpoint.frameCheck.passed,
  );
  return validateOpenLogicReport({
    schemaVersion: OPEN_LOGIC_SCHEMA_VERSION,
    format: OPEN_LOGIC_FORMAT,
    game: model.game,
    scenarioId: scenario.id,
    passed,
    checkpoints: reports,
    warnings,
  });
}
