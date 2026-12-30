// Этап 17.3: открытые функции игровой модели — поток меню/миссий, ввод и выделение,
// камера/карта, HUD. Модуль браузерно-безопасен и детерминирован: состояние зависит
// только от GameModel, начального состояния и последовательности масок ввода.
// Переиспользует контракт game-model (условия/цели) и input (биты кнопок).

import {
  evaluateGameModelObjectives,
  type GameModel,
  type GameModelEntitySnapshot,
  type GameModelFaction,
  type GameModelMission,
  type GameModelPlacement,
} from "@ai-gen-reverser/contracts/game-model.js";
import {
  OPEN_LOGIC_FORMAT,
  OPEN_LOGIC_SCHEMA_VERSION,
  validateOpenLogicReport,
  validateOpenLogicScenario,
  validateOpenLogicState,
  type OpenLogicCheckpoint,
  type OpenLogicCheckpointReport,
  type OpenLogicHud,
  type OpenLogicObjectiveStatus,
  type OpenLogicPhase,
  type OpenLogicPoint,
  type OpenLogicReport,
  type OpenLogicScenarioConfig,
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

export const OPEN_LOGIC_FRAME_MS = 1000 / 60;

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

export interface OpenLogicEntity {
  id: string;
  type: string;
  kind: "unit" | "building";
  name?: string;
  faction: GameModelFaction;
  x: number;
  y: number;
  width: number;
  height: number;
  alive: boolean;
  hp: number;
}

export interface OpenLogicSessionOptions {
  viewport?: OpenViewport;
  initialState?: OpenLogicScenarioConfig["initialState"];
}

export interface OpenLogicStepEvents {
  phaseChanged: boolean;
  missionChanged: boolean;
  selectionChanged: boolean;
  sfx?: "select" | "confirm" | "cancel" | "move";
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
  mission.placements.forEach((placement, index) => {
    const isUnit = Object.hasOwn(model.units, placement.type);
    const isBuilding = !isUnit && Object.hasOwn(model.buildings, placement.type);
    if (!isUnit && !isBuilding) return;
    const position = placementPosition(map, placement);
    if (isUnit) {
      const unit = model.units[placement.type]!;
      const hp = Math.max(1, Math.round(placement.stats?.hp ?? unit.hp));
      entities.push({
        id: placement.id ?? `${placement.type}_${index}`,
        type: placement.type,
        kind: "unit",
        ...(unit.name !== undefined ? { name: unit.name } : {}),
        faction: unit.faction,
        x: position.x,
        y: position.y,
        width: unit.width,
        height: unit.height,
        alive: hp > 0,
        hp,
      });
    } else {
      const building = model.buildings[placement.type]!;
      const hp = Math.max(1, Math.round(placement.stats?.hp ?? building.hp));
      entities.push({
        id: placement.id ?? `${placement.type}_${index}`,
        type: placement.type,
        kind: "building",
        ...(building.name !== undefined ? { name: building.name } : {}),
        faction: building.faction,
        x: position.x,
        y: position.y,
        width: building.footprint.width * cellWidth,
        height: building.footprint.height * cellHeight,
        alive: hp > 0,
        hp,
      });
    }
  });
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
    missionTimeMs: number;
    entities: readonly OpenLogicEntity[];
    cursor: OpenLogicPoint;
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
    value: Math.round(selection.resources[id] ?? resource.initial),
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
      x: entity.x,
      y: entity.y,
    }));
    const statuses = evaluateGameModelObjectives(model, mission, {
      elapsedMs: selection.missionTimeMs,
      variables: mission.variables,
      resources: selection.resources,
      collectedResources: {},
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

function initialStateForMission(
  model: GameModel,
  missionId: string | null,
  selection: { optionIndex: number; missionIndex: number },
  map: GameModel["maps"][string] | undefined,
  resources: Record<string, number>,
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
      missionTimeMs: 0,
      entities,
      cursor,
    }),
  };
}

/** Сессия открытой логики: состояние + детерминированные шаги по кадрам. */
export class OpenLogicSession {
  readonly model: GameModel;
  readonly viewport: OpenViewport;
  private current: OpenLogicState;
  private currentEntities: OpenLogicEntity[] = [];
  private previousInputMask = 0;

  constructor(model: GameModel, options: OpenLogicSessionOptions = {}) {
    this.model = model;
    this.viewport = {
      width: options.viewport?.width ?? DEFAULT_VIEWPORT.width,
      height: options.viewport?.height ?? DEFAULT_VIEWPORT.height,
    };
    const initial = options.initialState ?? {};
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
    for (const [id, resource] of Object.entries(model.resources)) resources[id] = resource.initial;
    if (initial.resources) {
      for (const [id, value] of Object.entries(initial.resources)) {
        if (Object.hasOwn(model.resources, id)) resources[id] = value;
      }
    }
    const entities = buildMissionEntities(model, mission);
    const state = initialStateForMission(
      model,
      missionId,
      {
        optionIndex: selection?.optionIndex ?? 0,
        missionIndex: selection?.missionIndex ?? 0,
      },
      map,
      resources,
      entities,
    );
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
    this.refreshDerived();
  }

  /** Безопасный снимок состояния (копия; мутация не влияет на сессию). */
  get state(): OpenLogicState {
    return structuredCloneState(this.current);
  }

  /** Безопасный снимок сущностей миссии (копии; мутация не влияет на сессию). */
  get entities(): readonly OpenLogicEntity[] {
    return this.currentEntities.map((entity) => ({ ...entity }));
  }

  snapshot(): OpenLogicSessionSnapshot {
    return {
      state: structuredCloneState(this.current),
      entities: this.currentEntities.map((entity) => ({ ...entity })),
    };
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
    this.currentEntities = buildMissionEntities(this.model, this.currentMission());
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
        missionTimeMs: this.current.missionTimeMs,
        entities: this.currentEntities,
        cursor: this.current.cursor,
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

  private selectMission(optionIndex: number, missionIndex: number): void {
    const selection = resolveOpenMissionSelection(this.model, optionIndex, missionIndex);
    if (!selection) return;
    this.current.optionIndex = selection.optionIndex;
    this.current.missionIndex = selection.missionIndex;
    this.current.missionId = selection.missionId;
    this.current.selectedEntityId = null;
    this.refreshMission();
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
        this.selectMission(current.optionIndex + delta, 0);
        sfx = "move";
      } else if (accept(INPUT_UP | INPUT_DOWN)) {
        const delta = accept(INPUT_UP) ? -1 : 1;
        this.selectMission(current.optionIndex, current.missionIndex + delta);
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
        if (accept(INPUT_A)) {
          this.selectAtCursor();
          sfx = "select";
        } else if (accept(INPUT_B)) {
          current.selectedEntityId = null;
          sfx = "cancel";
        } else if (accept(INPUT_C)) {
          current.selectedEntityId = cycleOpenSelection(this.currentEntities, current.selectedEntityId);
          sfx = "select";
        }
        current.missionTimeMs = Math.round(current.missionTimeMs + OPEN_LOGIC_FRAME_MS);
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
        sfx = "confirm";
      } else if (accept(INPUT_B)) {
        current.phase = "title";
        sfx = "cancel";
      }
    }
    this.refreshDerived();
    return {
      phaseChanged: beforePhase !== current.phase,
      missionChanged: beforeMission !== current.missionId,
      selectionChanged: beforeSelection !== current.selectedEntityId,
      ...(sfx !== undefined ? { sfx } : {}),
    };
  }

  /** Явное завершение миссии (используется правилами 17.5/тестами). */
  finishMission(outcome: "victory" | "defeat"): void {
    if (this.current.phase !== "level" && this.current.phase !== "pause") return;
    this.current.phase = outcome;
    this.refreshDerived();
  }
}

function structuredCloneState(state: OpenLogicState): OpenLogicState {
  return validateOpenLogicState({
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
  });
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
    ...(scenario.initialState !== undefined ? { initialState: scenario.initialState } : {}),
  });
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
    warnings: [],
  });
}
