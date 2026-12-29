// Этап 7.6: игровой слой браузерного ремейка — состояния, сущности, физика/коллизии,
// камера, правила победы/поражения, HUD, переходы сцен и рестарт.
// Модуль браузерно-безопасен и детерминирован: состояние зависит только от definition,
// начального состояния и последовательности (deltaSeconds, inputMask).

import type { LevelAsset, RemakeScreenFlow } from "@ai-gen-reverser/contracts/remake-pack.js";
import {
  INPUT_A,
  INPUT_B,
  INPUT_DOWN,
  INPUT_LEFT,
  INPUT_RIGHT,
  INPUT_START,
  INPUT_UP,
} from "./input.js";
import {
  isSolidLevelPixel,
  levelPixelSize,
  moveLevelRect,
  type Rect,
} from "./level-runtime.js";
import type {
  GameDamageSource,
  GameFrameAfterHookPayload,
  GameFrameBeforeHookPayload,
  GameHookDispatcher,
  GameHookEntityPatch,
  GameHookEntitySnapshot,
  GameHookPayload,
  GameHookPayloads,
  GameHookProjectileSnapshot,
  GameHookStateSnapshot,
  GameInputHookPayload,
} from "./game-hooks.js";
import type { ModHookPoint } from "@ai-gen-reverser/contracts/mods.js";
import {
  parseRemakeSaveState,
  REMAKE_SAVE_STATE_FORMAT,
  REMAKE_SAVE_STATE_SCHEMA_VERSION,
  type RemakeSaveState,
} from "@ai-gen-reverser/contracts/remake-save-state.js";

export interface GameRuntimeOptions {
  /** Этап 8.6: диспетчер хуков SDK v0 (см. packages/sdk, virtual:remake-mods). */
  hooks?: GameHookDispatcher | null;
}

export type GamePhase =
  | "boot"
  | "title"
  | "menu"
  | "select"
  | "briefing"
  | "level"
  | "pause"
  | "gameOver"
  | "victory";
export type GameFaction = "player" | "enemy" | "neutral";
export type GameVictoryCondition = "defeatEnemies" | "collectAll" | "reachGoal" | "surviveMs";
export type GameDefeatCondition = "playerDead" | "timeout";

export interface GameEntityDefinition {
  id: string;
  name?: string;
  sprite?: string;
  animation?: string;
  faction: GameFaction;
  stats?: Record<string, number>;
  speed?: number;
  attackRange?: number;
  width?: number;
  height?: number;
  zIndex?: number;
}

export interface GameEntityPlacement {
  id?: string;
  type: string;
  x: number;
  y: number;
  stats?: Record<string, number>;
}

export interface GameSliceAudio {
  titleMusic?: string;
  menuMusic?: string;
  selectMusic?: string;
  briefingMusic?: string;
  levelMusic?: string;
  victoryMusic?: string;
  defeatMusic?: string;
  startSfx?: string;
  shotSfx?: string;
  hitSfx?: string;
  enemyDownSfx?: string;
  victorySfx?: string;
  defeatSfx?: string;
}

export interface GameSliceRules {
  victory: GameVictoryCondition;
  defeat: GameDefeatCondition[];
  /** Длительность миссии/таймаут в мс (для timeout/surviveMs). */
  missionMs?: number;
  /** Заставлять врагов преследовать игрока. */
  enemyChase?: boolean;
  /** Цель для victory: reachGoal (мировые координаты). */
  goal?: { x: number; y: number; width: number; height: number };
}

/** Полное описание вертикального среза, поставляемое адаптером игры. */
export interface GameSliceDefinition {
  game: string;
  title: string;
  viewport: { width: number; height: number };
  /** Сцена-фон для title/menu/результатов (id из pack.scenes). */
  titleSceneId?: string;
  /** Сцена меню (если нет — используется title-сцена/фон). */
  menuSceneId?: string;
  /** Этап 16.1: экран выбора (дом/миссия), брифинг, HUD и финальные экраны пака. */
  selectSceneId?: string;
  briefingSceneId?: string;
  hudSceneId?: string;
  victorySceneId?: string;
  defeatSceneId?: string;
  /** Этап 16.1: поток экранов из пака (шаги и переходы accept/back). */
  screenFlow?: RemakeScreenFlow;
  /** Этап 16.1: варианты выбора на экране select. */
  screenOptions?: Array<{ id: string; label: string }>;
  /** Сцена-фон для level, если level-ассет отсутствует. */
  backgroundSceneId?: string;
  /** Сцена/уровень миссии. */
  levelSceneId?: string;
  levelId?: string;
  level?: LevelAsset | null;
  entities: Record<string, GameEntityDefinition>;
  playerType?: string;
  initialEntities: GameEntityPlacement[];
  initialVariables?: Record<string, number>;
  rules: GameSliceRules;
  audio?: GameSliceAudio;
  /** Подписи/тексты HUD (необязательны). */
  labels?: { missionName?: string; subtitle?: string };
}

export interface GameEntityState {
  id: string;
  type: string;
  name?: string;
  sprite?: string;
  animation?: string;
  faction: GameFaction;
  x: number;
  y: number;
  width: number;
  height: number;
  speed: number;
  attackRange?: number;
  stats: Record<string, number>;
  hp: number;
  maxHp: number;
  alive: boolean;
  hflip: boolean;
  vflip: boolean;
  zIndex: number;
  animationMs: number;
  fireCooldownMs: number;
  contactCooldownMs: number;
  hitMs: number;
  aimX: number;
  aimY: number;
}

export interface GameProjectileState {
  id: string;
  ownerId: string;
  faction: GameFaction;
  x: number;
  y: number;
  vx: number;
  vy: number;
  radius: number;
  damage: number;
  ttlMs: number;
  alive: boolean;
}

export type GameEvent =
  | { type: "music"; id: string }
  | { type: "sfx"; id: string }
  | { type: "phase"; phase: GamePhase; previous: GamePhase }
  | { type: "victory"; condition: GameVictoryCondition }
  | { type: "defeat"; reason: GameDefeatCondition }
  | { type: "shot"; entityId: string }
  | { type: "entityDefeated"; entityId: string; faction: GameFaction };

export interface GameStepResult {
  phase: GamePhase;
  previousPhase: GamePhase;
  frame: number;
  timeMs: number;
  missionTimeMs: number;
  events: GameEvent[];
}

export interface GameHudState {
  phase: GamePhase;
  title: string;
  missionName: string;
  lines: string[];
  prompt: string;
}

export interface GameRuntimeSnapshot {
  game: string;
  phase: GamePhase;
  frame: number;
  timeMs: number;
  missionTimeMs: number;
  camera: { x: number; y: number };
  playerId: string | null;
  variables: Record<string, number>;
  entities: Array<{
    id: string;
    type: string;
    faction: GameFaction;
    x: number;
    y: number;
    hp: number;
    maxHp: number;
    alive: boolean;
  }>;
  projectiles: Array<{ id: string; faction: GameFaction; x: number; y: number; damage: number }>;
  enemiesLeft: number;
  collectiblesLeft: number;
}

export interface GameReplaySegment {
  frames: number;
  input?: number;
}

export interface GameReplayResult {
  steps: number;
  events: GameEvent[];
  snapshot: GameRuntimeSnapshot;
  /** true, если прогон остановился досрочно на victory/gameOver (stopOnTerminal). */
  stoppedEarly: boolean;
}

const DEFAULT_ENTITY_SIZE = 16;
const IDENTIFIER_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const RESERVED_FIELD_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isSafeFieldKey(key: string): boolean {
  return IDENTIFIER_KEY_PATTERN.test(key) && !RESERVED_FIELD_KEYS.has(key);
}

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(max, Math.max(min, value));
}

function rectsOverlap(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}

function entityRect(entity: GameEntityState): Rect {
  return { x: entity.x, y: entity.y, width: entity.width, height: entity.height };
}

function validateDefinition(definition: GameSliceDefinition): void {
  if (!Number.isInteger(definition.viewport.width) || definition.viewport.width < 1) {
    throw new Error("Game viewport width must be a positive integer");
  }
  if (!Number.isInteger(definition.viewport.height) || definition.viewport.height < 1) {
    throw new Error("Game viewport height must be a positive integer");
  }
  if (!Array.isArray(definition.rules.defeat) || definition.rules.defeat.length === 0) {
    throw new Error("Game rules.defeat must contain at least one condition");
  }
  if (definition.rules.missionMs !== undefined && (!Number.isFinite(definition.rules.missionMs) || definition.rules.missionMs <= 0)) {
    throw new Error("Game rules.missionMs must be a positive finite number");
  }
  for (const [index, placement] of definition.initialEntities.entries()) {
    if (!Number.isFinite(placement.x) || !Number.isFinite(placement.y)) {
      throw new Error(`initialEntities[${index}]: x/y must be finite numbers`);
    }
  }
}

/**
 * Детерминированный рантайм вертикального среза:
 * boot → title → menu → level ⇄ pause → victory/gameOver → рестарт/возврат.
 * Включает систему сущностей, движение игрока/врагов, снаряды, коллизии с уровнем,
 * камеру, правила победы/поражения, HUD и события музыки/SFX.
 */
export class GameRuntime {
  readonly definition: GameSliceDefinition;
  phase: GamePhase = "boot";
  frame = 0;
  /** Общее время рантайма (мс). */
  timeMs = 0;
  phaseTimeMs = 0;
  missionTimeMs = 0;
  camera = { x: 0, y: 0 };
  entities: GameEntityState[] = [];
  projectiles: GameProjectileState[] = [];
  variables: Record<string, number> = {};
  playerId: string | null = null;
  private prevInputMask = 0;
  private nextProjectileId = 1;
  private totalEnemiesAtStart = 0;
  private totalCollectiblesAtStart = 0;
  private defeatReason: GameDefeatCondition | null = null;
  private selectedOptionIndex = 0;
  private readonly hooks: GameHookDispatcher | null;

  constructor(definition: GameSliceDefinition, options: GameRuntimeOptions = {}) {
    validateDefinition(definition);
    this.definition = definition;
    this.hooks = options.hooks ?? null;
  }

  get level(): LevelAsset | null {
    return this.definition.level ?? null;
  }

  get arenaSize(): { width: number; height: number } {
    if (this.definition.level) return levelPixelSize(this.definition.level);
    return { width: this.definition.viewport.width, height: this.definition.viewport.height };
  }

  get player(): GameEntityState | undefined {
    if (!this.playerId) return undefined;
    return this.entities.find((entity) => entity.id === this.playerId);
  }

  /** Этап 16.1: индекс и id выбранного варианта на экране select. */
  get selectedOption(): number {
    return this.selectedOptionIndex;
  }

  get selectedOptionId(): string | undefined {
    return this.definition.screenOptions?.[this.selectedOptionIndex]?.id;
  }

  getEnemyCount(): number {
    return this.entities.filter((entity) => entity.alive && entity.faction === "enemy").length;
  }

  getCollectibleCount(): number {
    return this.entities.filter(
      (entity) => entity.alive && entity.faction === "neutral" && (entity.stats.collectible ?? 0) > 0,
    ).length;
  }

  /**
   * Свежий безопасный снимок состояния для SDK/хуков: копии сущностей/переменных/снарядов.
   * Мутация возвращённых объектов не влияет на рантайм.
   */
  hookSnapshot(): GameHookStateSnapshot {
    return {
      game: this.definition.game,
      phase: this.phase,
      frame: this.frame,
      timeMs: this.timeMs,
      missionTimeMs: this.missionTimeMs,
      camera: { x: this.camera.x, y: this.camera.y },
      playerId: this.playerId,
      variables: { ...this.variables },
      entities: this.entities.map((entity): GameHookEntitySnapshot => ({
        id: entity.id,
        type: entity.type,
        ...(entity.name !== undefined ? { name: entity.name } : {}),
        ...(entity.sprite !== undefined ? { sprite: entity.sprite } : {}),
        ...(entity.animation !== undefined ? { animation: entity.animation } : {}),
        faction: entity.faction,
        x: entity.x,
        y: entity.y,
        width: entity.width,
        height: entity.height,
        speed: entity.speed,
        stats: { ...entity.stats },
        hp: entity.hp,
        maxHp: entity.maxHp,
        alive: entity.alive,
        hflip: entity.hflip,
        vflip: entity.vflip,
        zIndex: entity.zIndex,
        ...(entity.attackRange !== undefined ? { attackRange: entity.attackRange } : {}),
      })),
      projectiles: this.projectiles.map((projectile): GameHookProjectileSnapshot => ({
        id: projectile.id,
        ownerId: projectile.ownerId,
        faction: projectile.faction,
        x: projectile.x,
        y: projectile.y,
        vx: projectile.vx,
        vy: projectile.vy,
        radius: projectile.radius,
        damage: projectile.damage,
        ttlMs: projectile.ttlMs,
        alive: projectile.alive,
      })),
      enemiesLeft: this.getEnemyCount(),
      collectiblesLeft: this.getCollectibleCount(),
    };
  }

  private dispatchHook<P extends ModHookPoint>(point: P, payload: GameHookPayloads[P]): void {
    const hooks = this.hooks;
    if (!hooks) return;
    try {
      hooks.dispatch(point, payload as GameHookPayload);
    } catch {
      // Ошибки диспетчера/хуков изолированы: движок продолжает детерминированный шаг.
    }
  }

  private emitHookEvents(events: readonly GameEvent[]): void {
    const hooks = this.hooks;
    if (!hooks || events.length === 0) return;
    const emit = hooks.emitEvents;
    if (typeof emit !== "function") return;
    try {
      emit.call(hooks, events.map((event) => ({ ...event }) as GameEvent), this.hookSnapshot());
    } catch {
      // Ошибки подписчиков событий не должны влиять на рантайм.
    }
  }

  /** Валидирует и применяет управляемый патч сущности (frame:before). */
  private applyEntityPatch(id: string, patch: GameHookEntityPatch): boolean {
    if (typeof id !== "string" || id.length === 0 || patch === null || typeof patch !== "object") {
      return false;
    }
    const entity = this.entities.find((candidate) => candidate.id === id);
    if (!entity) return false;
    const isFiniteNumber = (value: unknown): value is number =>
      typeof value === "number" && Number.isFinite(value);
    const numericFields = [
      "x",
      "y",
      "width",
      "height",
      "speed",
      "hp",
      "maxHp",
      "attackRange",
      "zIndex",
    ] as const;
    const nextNumbers: Partial<Record<(typeof numericFields)[number], number>> = {};
    for (const field of numericFields) {
      const value = patch[field];
      if (value === undefined) continue;
      if (!isFiniteNumber(value)) return false;
      nextNumbers[field] = value;
    }
    if (nextNumbers.width !== undefined && nextNumbers.width < 1) return false;
    if (nextNumbers.height !== undefined && nextNumbers.height < 1) return false;
    if (nextNumbers.speed !== undefined && nextNumbers.speed < 0) return false;
    if (nextNumbers.maxHp !== undefined && nextNumbers.maxHp < 1) return false;
    if (nextNumbers.hp !== undefined && nextNumbers.hp < 0) return false;
    if (nextNumbers.attackRange !== undefined && nextNumbers.attackRange < 0) return false;
    if (nextNumbers.zIndex !== undefined) nextNumbers.zIndex = Math.trunc(nextNumbers.zIndex);
    if ((patch.hflip !== undefined && typeof patch.hflip !== "boolean") || (patch.vflip !== undefined && typeof patch.vflip !== "boolean")) {
      return false;
    }
    const statsPatch: Record<string, number> = {};
    if (patch.stats !== undefined) {
      if (patch.stats === null || typeof patch.stats !== "object" || Array.isArray(patch.stats)) {
        return false;
      }
      for (const [key, value] of Object.entries(patch.stats)) {
        if (!isSafeFieldKey(key) || !isFiniteNumber(value)) return false;
        statsPatch[key] = value;
      }
    }

    // Применение после полной валидации (атомарно для патча).
    if (nextNumbers.width !== undefined) entity.width = nextNumbers.width;
    if (nextNumbers.height !== undefined) entity.height = nextNumbers.height;
    if (nextNumbers.speed !== undefined) entity.speed = nextNumbers.speed;
    if (nextNumbers.maxHp !== undefined) entity.maxHp = nextNumbers.maxHp;
    if (nextNumbers.hp !== undefined) entity.hp = Math.min(nextNumbers.hp, entity.maxHp);
    else if (entity.hp > entity.maxHp) entity.hp = entity.maxHp;
    if (nextNumbers.attackRange !== undefined) entity.attackRange = nextNumbers.attackRange;
    if (nextNumbers.zIndex !== undefined) entity.zIndex = nextNumbers.zIndex;
    if (patch.hflip !== undefined) entity.hflip = patch.hflip;
    if (patch.vflip !== undefined) entity.vflip = patch.vflip;
    for (const [key, value] of Object.entries(statsPatch)) entity.stats[key] = value;
    const arena = this.arenaSize;
    if (nextNumbers.x !== undefined) {
      entity.x = clamp(nextNumbers.x, 0, Math.max(0, arena.width - entity.width));
    }
    if (nextNumbers.y !== undefined) {
      entity.y = clamp(nextNumbers.y, 0, Math.max(0, arena.height - entity.height));
    }
    return true;
  }

  /** Валидирует и устанавливает числовую переменную игры (frame:before). */
  private applyVariablePatch(key: string, value: number): boolean {
    if (typeof key !== "string" || !isSafeFieldKey(key)) return false;
    if (typeof value !== "number" || !Number.isFinite(value)) return false;
    this.variables[key] = value;
    return true;
  }

  private transition(next: GamePhase, events: GameEvent[]): void {
    if (this.phase === next) return;
    const previous = this.phase;
    this.phase = next;
    this.phaseTimeMs = 0;
    events.push({ type: "phase", phase: next, previous });
    this.dispatchHook("phase:enter", {
      state: this.hookSnapshot(),
      phase: next,
      previousPhase: previous,
    });
  }

  private pushSfx(events: GameEvent[], id: string | undefined): void {
    if (id !== undefined && id.length > 0) events.push({ type: "sfx", id });
  }

  private pushMusic(events: GameEvent[], id: string | undefined): void {
    if (id !== undefined && id.length > 0) events.push({ type: "music", id });
  }

  private screenPhaseToGamePhase(
    phase: NonNullable<GameSliceDefinition["screenFlow"]>["steps"][number]["phase"],
  ): GamePhase {
    switch (phase) {
      case "title":
        return "title";
      case "menu":
        return "menu";
      case "select":
        return "select";
      case "briefing":
        return "briefing";
      case "hud":
        return "level";
      case "victory":
        return "victory";
      case "defeat":
        return "gameOver";
    }
  }

  private flowTarget(from: GamePhase, edge: "accept" | "back"): GamePhase | null {
    const flow = this.definition.screenFlow;
    if (!flow) return null;
    let screenPhase: string;
    switch (from) {
      case "title":
        screenPhase = "title";
        break;
      case "menu":
        screenPhase = "menu";
        break;
      case "select":
        screenPhase = "select";
        break;
      case "briefing":
        screenPhase = "briefing";
        break;
      case "level":
        screenPhase = "hud";
        break;
      case "victory":
        screenPhase = "victory";
        break;
      case "gameOver":
        screenPhase = "defeat";
        break;
      default:
        return null;
    }
    const step = flow.steps.find((candidate) => candidate.phase === screenPhase);
    const targetSceneId = edge === "accept" ? step?.accept : step?.back;
    if (targetSceneId === undefined) return null;
    const target = flow.steps.find((candidate) => candidate.sceneId === targetSceneId);
    return target ? this.screenPhaseToGamePhase(target.phase) : null;
  }

  private enterFlowPhase(next: GamePhase, events: GameEvent[]): void {
    if (next === "level") {
      this.beginMission(events);
      return;
    }
    if (next === "title") {
      this.enterTitle(events);
      return;
    }
    if (next === "select") this.selectedOptionIndex = 0;
    this.transition(next, events);
    const audio = this.definition.audio;
    if (next === "menu") {
      this.pushMusic(events, audio?.menuMusic ?? audio?.titleMusic);
    } else if (next === "select") {
      this.pushMusic(events, audio?.selectMusic ?? audio?.menuMusic ?? audio?.titleMusic);
    } else if (next === "briefing") {
      this.pushMusic(events, audio?.briefingMusic ?? audio?.menuMusic ?? audio?.titleMusic);
    }
  }

  private moveSelection(delta: number): void {
    const count = this.definition.screenOptions?.length ?? 0;
    if (count <= 0) return;
    this.selectedOptionIndex = (this.selectedOptionIndex + delta + count) % count;
  }

  private enterTitle(events: GameEvent[]): void {
    this.selectedOptionIndex = 0;
    this.transition("title", events);
    this.pushMusic(events, this.definition.audio?.titleMusic);
  }

  /** Переход из boot в title (возвращает события, включая запуск музыки). */
  boot(): GameEvent[] {
    const events: GameEvent[] = [];
    if (this.phase === "boot") this.enterTitle(events);
    this.emitHookEvents(events);
    return events;
  }

  /** Возврат на заглавный экран из любой фазы. */
  returnToTitle(): GameEvent[] {
    const events: GameEvent[] = [];
    this.projectiles = [];
    this.defeatReason = null;
    this.enterTitle(events);
    this.emitHookEvents(events);
    return events;
  }

  private spawnEntity(placement: GameEntityPlacement, index: number): GameEntityState | null {
    const definition = this.definition.entities[placement.type];
    if (!definition) return null;
    const stats = { ...(definition.stats ?? {}), ...(placement.stats ?? {}) };
    const width = definition.width ?? (stats.width > 0 ? Math.round(stats.width) : DEFAULT_ENTITY_SIZE);
    const height = definition.height ?? (stats.height > 0 ? Math.round(stats.height) : DEFAULT_ENTITY_SIZE);
    const hp = stats.hp !== undefined && stats.hp > 0 ? stats.hp : 1;
    const speed = stats.speed ?? definition.speed ?? 0;
    const id = placement.id ?? `${placement.type}_${index}`;
    return {
      id,
      type: placement.type,
      ...(definition.name !== undefined ? { name: definition.name } : {}),
      ...(definition.sprite !== undefined ? { sprite: definition.sprite } : {}),
      ...(definition.animation !== undefined ? { animation: definition.animation } : {}),
      faction: definition.faction,
      x: placement.x,
      y: placement.y,
      width,
      height,
      speed,
      ...(definition.attackRange !== undefined || stats.attackRange !== undefined
        ? { attackRange: stats.attackRange ?? definition.attackRange }
        : {}),
      stats,
      hp,
      maxHp: hp,
      alive: true,
      hflip: false,
      vflip: false,
      zIndex: definition.zIndex ?? (definition.faction === "player" ? 10 : 5),
      animationMs: 0,
      fireCooldownMs: 0,
      contactCooldownMs: 0,
      hitMs: 0,
      aimX: definition.faction === "player" ? 1 : 0,
      aimY: 0,
    };
  }

  private beginMission(events: GameEvent[]): void {
    this.entities = [];
    this.projectiles = [];
    this.nextProjectileId = 1;
    this.missionTimeMs = 0;
    this.defeatReason = null;
    this.variables = { ...(this.definition.initialVariables ?? {}) };
    const usedIds = new Set<string>();
    const arena = this.arenaSize;
    for (const [index, placement] of this.definition.initialEntities.entries()) {
      const entity = this.spawnEntity(placement, index);
      if (!entity) continue;
      entity.x = clamp(entity.x, 0, Math.max(0, arena.width - entity.width));
      entity.y = clamp(entity.y, 0, Math.max(0, arena.height - entity.height));
      let id = entity.id;
      let suffix = 1;
      while (usedIds.has(id)) {
        id = `${entity.id}_${suffix++}`;
      }
      entity.id = id;
      usedIds.add(id);
      this.entities.push(entity);
      this.dispatchHook("entity:spawn", {
        state: this.hookSnapshot(),
        entityId: entity.id,
        entityType: entity.type,
        faction: entity.faction,
      });
    }

    const preferred = this.definition.playerType
      ? this.entities.find((entity) => entity.type === this.definition.playerType && entity.faction === "player")
      : undefined;
    const player =
      preferred ?? this.entities.find((entity) => entity.faction === "player") ?? undefined;
    this.playerId = player?.id ?? null;
    if (player) {
      this.camera = { x: 0, y: 0 };
      this.updateCamera();
    } else {
      this.camera = { x: 0, y: 0 };
    }
    this.totalEnemiesAtStart = this.entities.filter((entity) => entity.faction === "enemy").length;
    this.totalCollectiblesAtStart = this.entities.filter(
      (entity) => entity.faction === "neutral" && (entity.stats.collectible ?? 0) > 0,
    ).length;

    this.transition("level", events);
    this.pushSfx(events, this.definition.audio?.startSfx);
    this.pushMusic(events, this.definition.audio?.levelMusic);
  }

  /** Запуск/рестарт миссии из любой фазы (возвращает события перехода). */
  startMission(): GameEvent[] {
    const events: GameEvent[] = [];
    this.beginMission(events);
    this.emitHookEvents(events);
    return events;
  }

  private moveEntity(entity: GameEntityState, dx: number, dy: number): void {
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) return;
    const arena = this.arenaSize;
    const level = this.definition.level;
    let x = entity.x;
    let y = entity.y;
    if (level && level.collision) {
      const moved = moveLevelRect(level, entityRect(entity), dx, dy);
      x = moved.x;
      y = moved.y;
    } else {
      if (dx !== 0 || dy !== 0) {
        x += dx;
        y += dy;
      }
    }
    x = clamp(x, 0, Math.max(0, arena.width - entity.width));
    y = clamp(y, 0, Math.max(0, arena.height - entity.height));
    entity.x = x;
    entity.y = y;
  }

  private spawnProjectile(
    owner: GameEntityState,
    dirX: number,
    dirY: number,
    speed: number,
    damage: number,
    ttlMs: number,
    events: GameEvent[],
  ): void {
    const length = Math.hypot(dirX, dirY);
    if (length === 0) return;
    const nx = dirX / length;
    const ny = dirY / length;
    const projectile: GameProjectileState = {
      id: `p${this.nextProjectileId++}`,
      ownerId: owner.id,
      faction: owner.faction,
      x: owner.x + owner.width / 2 + nx * (owner.width / 2),
      y: owner.y + owner.height / 2 + ny * (owner.height / 2),
      vx: nx * speed,
      vy: ny * speed,
      radius: Math.max(1, owner.stats.projectileRadius ?? 2),
      damage,
      ttlMs,
      alive: true,
    };
    this.projectiles.push(projectile);
    events.push({ type: "shot", entityId: owner.id });
    this.pushSfx(events, owner.faction === "player" ? this.definition.audio?.shotSfx : undefined);
  }

  private damageEntity(
    entity: GameEntityState,
    amount: number,
    events: GameEvent[],
    source: GameDamageSource = "other",
  ): void {
    if (!entity.alive || !Number.isFinite(amount) || amount <= 0) return;
    let effectiveAmount = amount;
    if (this.hooks) {
      const payload = {
        state: this.hookSnapshot(),
        entityId: entity.id,
        faction: entity.faction,
        source,
        getAmount: () => effectiveAmount,
        setAmount: (next: number) => {
          if (typeof next === "number" && Number.isFinite(next)) {
            effectiveAmount = Math.max(0, Math.min(next, 1_000_000_000));
          }
        },
      };
      this.dispatchHook("entity:damage:before", payload);
      effectiveAmount = payload.getAmount();
    }
    if (!Number.isFinite(effectiveAmount) || effectiveAmount <= 0) return;
    entity.hp = Math.max(0, entity.hp - effectiveAmount);
    entity.hitMs = 120;
    let defeated = false;
    if (entity.hp <= 0) {
      entity.alive = false;
      defeated = true;
      events.push({ type: "entityDefeated", entityId: entity.id, faction: entity.faction });
      if (entity.faction === "player") {
        this.pushSfx(events, this.definition.audio?.defeatSfx);
      } else if (entity.faction === "enemy") {
        this.pushSfx(events, this.definition.audio?.enemyDownSfx);
      }
    } else {
      this.pushSfx(events, this.definition.audio?.hitSfx);
    }
    if (this.hooks) {
      this.dispatchHook("entity:damage:after", {
        state: this.hookSnapshot(),
        entityId: entity.id,
        faction: entity.faction,
        source,
        amount: effectiveAmount,
        hpAfter: entity.hp,
        defeated,
      });
      if (defeated) {
        this.dispatchHook("entity:defeated", {
          state: this.hookSnapshot(),
          entityId: entity.id,
          entityType: entity.type,
          faction: entity.faction,
        });
      }
    }
  }

  private updateCamera(): void {
    const viewport = this.definition.viewport;
    const arena = this.arenaSize;
    const player = this.player;
    if (!player || !player.alive) return;
    const maxX = Math.max(0, arena.width - viewport.width);
    const maxY = Math.max(0, arena.height - viewport.height);
    const targetX = player.x + player.width / 2 - viewport.width / 2;
    const targetY = player.y + player.height / 2 - viewport.height / 2;
    this.camera = {
      x: Math.round(clamp(targetX, 0, maxX)),
      y: Math.round(clamp(targetY, 0, maxY)),
    };
  }

  private simulate(dtSeconds: number, inputMask: number, events: GameEvent[]): void {
    let mask = inputMask & 0xff;
    if (this.hooks) {
      const hookPayload: GameFrameBeforeHookPayload = {
        state: this.hookSnapshot(),
        dtSeconds,
        getMask: () => mask,
        setMask: (next: number) => {
          if (typeof next === "number" && Number.isFinite(next)) mask = Math.trunc(next) & 0xff;
        },
        updateEntity: (id: string, patch: GameHookEntityPatch) => this.applyEntityPatch(id, patch),
        setVariable: (key: string, value: number) => this.applyVariablePatch(key, value),
      };
      this.dispatchHook("frame:before", hookPayload);
      mask = hookPayload.getMask() & 0xff;
    }
    const dtMs = dtSeconds * 1000;
    this.missionTimeMs += dtMs;
    const arena = this.arenaSize;

    for (const entity of this.entities) {
      if (!entity.alive) continue;
      entity.animationMs += dtMs;
      entity.fireCooldownMs = Math.max(0, entity.fireCooldownMs - dtMs);
      entity.contactCooldownMs = Math.max(0, entity.contactCooldownMs - dtMs);
      entity.hitMs = Math.max(0, entity.hitMs - dtMs);
    }

    const player = this.player;
    if (player && player.alive) {
      const dx =
        ((mask & INPUT_RIGHT) !== 0 ? 1 : 0) - ((mask & INPUT_LEFT) !== 0 ? 1 : 0);
      const dy =
        ((mask & INPUT_DOWN) !== 0 ? 1 : 0) - ((mask & INPUT_UP) !== 0 ? 1 : 0);
      if (dx !== 0 || dy !== 0) {
        const length = Math.hypot(dx, dy);
        this.moveEntity(player, (dx / length) * player.speed * dtSeconds, (dy / length) * player.speed * dtSeconds);
        player.aimX = dx / length;
        player.aimY = dy / length;
        if (dx < 0) player.hflip = true;
        else if (dx > 0) player.hflip = false;
      }

      const canFire =
        player.attackRange !== undefined ||
        player.stats.damage !== undefined ||
        player.stats.projectileSpeed !== undefined ||
        player.stats.fireCooldownMs !== undefined;
      if ((mask & INPUT_A) !== 0 && canFire && player.fireCooldownMs <= 0) {
        const cooldown = player.stats.fireCooldownMs ?? 250;
        player.fireCooldownMs = cooldown;
        this.spawnProjectile(
          player,
          player.aimX,
          player.aimY,
          player.stats.projectileSpeed ?? 180,
          player.stats.damage ?? 1,
          player.stats.projectileLifeMs ?? 1200,
          events,
        );
      }
    }

    for (const entity of this.entities) {
      if (!entity.alive || entity.faction !== "enemy") continue;
      if (!player || !player.alive) break;
      const cx = entity.x + entity.width / 2;
      const cy = entity.y + entity.height / 2;
      const px = player.x + player.width / 2;
      const py = player.y + player.height / 2;
      const toPlayerX = px - cx;
      const toPlayerY = py - cy;
      const distance = Math.hypot(toPlayerX, toPlayerY);
      const chase =
        (entity.stats.chase ?? 0) > 0 ||
        (this.definition.rules.enemyChase === true && (entity.stats.chase ?? 1) !== 0);
      if (chase && entity.speed > 0 && distance > 0.001) {
        const stopDistance = entity.attackRange !== undefined ? entity.attackRange * 0.8 : 0;
        if (distance > stopDistance) {
          this.moveEntity(
            entity,
            (toPlayerX / distance) * entity.speed * dtSeconds,
            (toPlayerY / distance) * entity.speed * dtSeconds,
          );
        }
      }

      const rangedDamage = entity.stats.damage ?? 0;
      const projectileSpeed = entity.stats.projectileSpeed ?? 0;
      if (
        player.alive &&
        entity.attackRange !== undefined &&
        rangedDamage > 0 &&
        projectileSpeed > 0 &&
        entity.fireCooldownMs <= 0 &&
        distance <= entity.attackRange &&
        distance > 0.001
      ) {
        entity.fireCooldownMs = entity.stats.fireCooldownMs ?? 900;
        this.spawnProjectile(
          entity,
          toPlayerX,
          toPlayerY,
          projectileSpeed,
          rangedDamage,
          entity.stats.projectileLifeMs ?? 1200,
          events,
        );
      }

      const contactDamage = entity.stats.contactDamage ?? 0;
      if (
        contactDamage > 0 &&
        entity.contactCooldownMs <= 0 &&
        rectsOverlap(entityRect(entity), entityRect(player))
      ) {
        entity.contactCooldownMs = entity.stats.contactCooldownMs ?? 700;
        this.damageEntity(player, contactDamage, events, "contact");
      }
    }

    if (player && player.alive) {
      for (const entity of this.entities) {
        if (!entity.alive || entity.faction !== "neutral") continue;
        if ((entity.stats.collectible ?? 0) <= 0) continue;
        if (rectsOverlap(entityRect(player), entityRect(entity))) {
          entity.alive = false;
          this.variables.collected = (this.variables.collected ?? 0) + 1;
          events.push({ type: "entityDefeated", entityId: entity.id, faction: entity.faction });
        }
      }
    }

    const level = this.definition.level;
    for (const projectile of this.projectiles) {
      if (!projectile.alive) continue;
      projectile.x += projectile.vx * dtSeconds;
      projectile.y += projectile.vy * dtSeconds;
      projectile.ttlMs -= dtMs;
      if (
        projectile.ttlMs <= 0 ||
        projectile.x < -projectile.radius ||
        projectile.y < -projectile.radius ||
        projectile.x > arena.width + projectile.radius ||
        projectile.y > arena.height + projectile.radius ||
        (level && isSolidLevelPixel(level, projectile.x, projectile.y))
      ) {
        projectile.alive = false;
        continue;
      }
      for (const entity of this.entities) {
        if (!entity.alive) continue;
        const hostile =
          (projectile.faction === "player" && entity.faction === "enemy") ||
          (projectile.faction === "enemy" && entity.faction === "player");
        if (!hostile) continue;
        const hit =
          projectile.x + projectile.radius >= entity.x &&
          projectile.x - projectile.radius <= entity.x + entity.width &&
          projectile.y + projectile.radius >= entity.y &&
          projectile.y - projectile.radius <= entity.y + entity.height;
        if (!hit) continue;
        projectile.alive = false;
        this.damageEntity(entity, projectile.damage, events, "projectile");
        break;
      }
    }
    this.projectiles = this.projectiles.filter((projectile) => projectile.alive);

    this.updateCamera();

    // Поражение.
    if (this.definition.rules.defeat.includes("playerDead")) {
      if (this.playerId !== null && (!player || !player.alive)) {
        this.defeatReason = "playerDead";
      }
    }
    if (
      this.defeatReason === null &&
      this.definition.rules.defeat.includes("timeout") &&
      this.definition.rules.missionMs !== undefined &&
      this.missionTimeMs >= this.definition.rules.missionMs &&
      this.definition.rules.victory !== "surviveMs"
    ) {
      this.defeatReason = "timeout";
    }
    if (this.defeatReason !== null && (this.defeatReason !== "playerDead" || this.playerId !== null)) {
      this.transition("gameOver", events);
      events.push({ type: "defeat", reason: this.defeatReason });
      this.pushSfx(events, this.definition.audio?.defeatSfx);
      this.pushMusic(events, this.definition.audio?.defeatMusic);
      return;
    }

    // Победа.
    const rules = this.definition.rules;
    let victory = false;
    if (rules.victory === "defeatEnemies") {
      victory = this.totalEnemiesAtStart > 0 && this.getEnemyCount() === 0;
    } else if (rules.victory === "collectAll") {
      victory = this.totalCollectiblesAtStart > 0 && this.getCollectibleCount() === 0;
    } else if (rules.victory === "reachGoal") {
      victory = Boolean(
        rules.goal &&
          player &&
          player.alive &&
          rectsOverlap(entityRect(player), rules.goal),
      );
    } else if (rules.victory === "surviveMs") {
      victory = rules.missionMs !== undefined && this.missionTimeMs >= rules.missionMs;
    }
    if (victory) {
      this.transition("victory", events);
      events.push({ type: "victory", condition: rules.victory });
      this.pushSfx(events, this.definition.audio?.victorySfx);
      this.pushMusic(events, this.definition.audio?.victoryMusic);
    }
  }

  /** Продвигает рантайм на фиксированный шаг dtSeconds с маской ввода. */
  step(dtSeconds: number, inputMask = 0): GameStepResult {
    const events: GameEvent[] = [];
    const previousPhase = this.phase;
    let mask = inputMask & 0xff;
    if (this.hooks) {
      const payload: GameInputHookPayload = {
        state: this.hookSnapshot(),
        getMask: () => mask,
        setMask: (next: number) => {
          if (typeof next === "number" && Number.isFinite(next)) mask = Math.trunc(next) & 0xff;
        },
      };
      this.dispatchHook("input:before", payload);
      mask = payload.getMask() & 0xff;
    }
    const pressed = mask & ~this.prevInputMask;
    this.prevInputMask = mask;
    this.frame++;
    if (Number.isFinite(dtSeconds) && dtSeconds > 0) {
      this.timeMs += dtSeconds * 1000;
      this.phaseTimeMs += dtSeconds * 1000;
    }
    const accept = (button: number) => (pressed & button) !== 0;

    switch (this.phase) {
      case "boot":
        this.enterTitle(events);
        break;
      case "title":
        if (accept(INPUT_START | INPUT_A)) {
          const target = this.flowTarget("title", "accept") ?? "menu";
          this.enterFlowPhase(target, events);
        }
        break;
      case "menu":
        if (accept(INPUT_START | INPUT_A)) {
          const target = this.flowTarget("menu", "accept") ?? "level";
          this.enterFlowPhase(target, events);
        } else if (accept(INPUT_B)) {
          const target = this.flowTarget("menu", "back") ?? "title";
          this.enterFlowPhase(target, events);
        }
        break;
      case "select":
        if (accept(INPUT_LEFT | INPUT_UP)) this.moveSelection(-1);
        if (accept(INPUT_RIGHT | INPUT_DOWN)) this.moveSelection(1);
        if (accept(INPUT_START | INPUT_A)) {
          const target = this.flowTarget("select", "accept") ?? "level";
          this.enterFlowPhase(target, events);
        } else if (accept(INPUT_B)) {
          const target = this.flowTarget("select", "back") ?? "menu";
          this.enterFlowPhase(target, events);
        }
        break;
      case "briefing":
        if (accept(INPUT_START | INPUT_A)) {
          const target = this.flowTarget("briefing", "accept") ?? "level";
          this.enterFlowPhase(target, events);
        } else if (accept(INPUT_B)) {
          const target = this.flowTarget("briefing", "back") ?? "menu";
          this.enterFlowPhase(target, events);
        }
        break;
      case "level":
        if (accept(INPUT_START)) {
          this.transition("pause", events);
        } else if (Number.isFinite(dtSeconds) && dtSeconds > 0) {
          const levelPhase = this.phase;
          this.simulate(dtSeconds, mask, events);
          if (this.hooks) {
            const afterPayload: GameFrameAfterHookPayload = {
              state: this.hookSnapshot(),
              dtSeconds,
              previousPhase: levelPhase,
              events: events.map((event) => ({ ...event }) as GameEvent),
            };
            this.dispatchHook("frame:after", afterPayload);
          }
        }
        break;
      case "pause":
        if (accept(INPUT_START)) this.transition("level", events);
        else if (accept(INPUT_B)) this.enterTitle(events);
        break;
      case "gameOver":
      case "victory":
        if (accept(INPUT_START | INPUT_A)) {
          const target = this.flowTarget(this.phase, "accept") ?? "level";
          this.enterFlowPhase(target, events);
        } else if (accept(INPUT_B)) {
          const target = this.flowTarget(this.phase, "back") ?? "title";
          this.enterFlowPhase(target, events);
        }
        break;
    }

    this.emitHookEvents(events);
    return {
      phase: this.phase,
      previousPhase,
      frame: this.frame,
      timeMs: this.timeMs,
      missionTimeMs: this.missionTimeMs,
      events,
    };
  }

  /** Текст HUD/подсказок для текущей фазы. */
  hud(): GameHudState {
    const rules = this.definition.rules;
    const missionName =
      this.definition.labels?.missionName ??
      this.definition.level?.title ??
      this.definition.title;
    const player = this.player;
    const lines: string[] = [];
    let prompt = "";
    switch (this.phase) {
      case "boot":
        prompt = "Loading...";
        break;
      case "title": {
        lines.push(this.definition.title);
        if (this.definition.labels?.subtitle) lines.push(this.definition.labels.subtitle);
        prompt = "A / Start — открыть меню";
        break;
      }
      case "menu": {
        lines.push(`Mission: ${missionName}`);
        lines.push(`Targets: ${this.countInitialEnemiesOrCollectibles(rules.victory)}`);
        prompt = "A / Start — начать миссию · B — заглавный экран";
        break;
      }
      case "select": {
        lines.push(this.definition.level?.title ?? this.definition.title);
        const options = this.definition.screenOptions ?? [];
        for (const [index, option] of options.entries()) {
          lines.push(`${index === this.selectedOptionIndex ? "▶ " : "  "}${option.label}`);
        }
        prompt = "Стрелки — выбор · A / Start — подтвердить · B — назад";
        break;
      }
      case "briefing": {
        lines.push(missionName);
        prompt = "A / Start — начать миссию · B — назад";
        break;
      }
      case "level": {
        if (player) lines.push(`HP: ${Math.ceil(player.hp)}/${Math.ceil(player.maxHp)}`);
        if (rules.victory === "defeatEnemies") lines.push(`Targets: ${this.getEnemyCount()}`);
        else if (rules.victory === "collectAll") lines.push(`Collected: ${this.totalCollectiblesAtStart - this.getCollectibleCount()}/${this.totalCollectiblesAtStart}`);
        else if (rules.victory === "surviveMs" && rules.missionMs !== undefined) {
          const left = Math.max(0, rules.missionMs - this.missionTimeMs);
          lines.push(`Survive: ${Math.ceil(left / 1000)}s`);
        } else if (rules.victory === "reachGoal") {
          lines.push("Reach the goal");
        }
        lines.push(`Time: ${Math.floor(this.missionTimeMs / 1000)}s`);
        prompt = "Стрелки/WASD — движение · A — огонь · Start — пауза";
        break;
      }
      case "pause":
        lines.push("Paused");
        prompt = "Start — продолжить · B — выйти на заглавный экран";
        break;
      case "gameOver":
        lines.push("Mission failed");
        if (this.defeatReason === "timeout") lines.push("Причина: время истекло");
        else if (this.defeatReason === "playerDead") lines.push("Причина: игрок уничтожен");
        prompt = "A / Start — рестарт · B — заглавный экран";
        break;
      case "victory":
        lines.push("Mission complete");
        prompt = "A / Start — рестарт · B — заглавный экран";
        break;
    }
    return {
      phase: this.phase,
      title: this.definition.title,
      missionName,
      lines,
      prompt,
    };
  }

  private countInitialEnemiesOrCollectibles(victory: GameVictoryCondition): number {
    if (victory === "defeatEnemies") {
      return this.definition.initialEntities.filter(
        (placement) => this.definition.entities[placement.type]?.faction === "enemy",
      ).length;
    }
    if (victory === "collectAll") {
      return this.definition.initialEntities.filter((placement) => {
        const definition = this.definition.entities[placement.type];
        if (!definition || definition.faction !== "neutral") return false;
        const stats = { ...(definition.stats ?? {}), ...(placement.stats ?? {}) };
        return (stats.collectible ?? 0) > 0;
      }).length;
    }
    return 0;
  }

  /** Этап 12.3: аппаратный/полный сброс игры (SRAM/сейвы не затрагиваются). */
  reset(): GameEvent[] {
    this.phase = "boot";
    this.frame = 0;
    this.timeMs = 0;
    this.phaseTimeMs = 0;
    this.missionTimeMs = 0;
    this.camera = { x: 0, y: 0 };
    this.entities = [];
    this.projectiles = [];
    this.variables = {};
    this.playerId = null;
    this.prevInputMask = 0;
    this.nextProjectileId = 1;
    this.totalEnemiesAtStart = 0;
    this.totalCollectiblesAtStart = 0;
    this.defeatReason = null;
    this.selectedOptionIndex = 0;
    return this.boot();
  }

  /** Этап 12.3: снимок состояния (save state v1) для сохранения/восстановления. */
  saveState(): RemakeSaveState {
    return parseRemakeSaveState({
      schemaVersion: REMAKE_SAVE_STATE_SCHEMA_VERSION,
      format: REMAKE_SAVE_STATE_FORMAT,
      game: this.definition.game,
      phase: this.phase,
      frame: this.frame,
      timeMs: Math.max(0, this.timeMs),
      phaseTimeMs: Math.max(0, this.phaseTimeMs),
      missionTimeMs: Math.max(0, this.missionTimeMs),
      prevInputMask: this.prevInputMask & 0xff,
      nextProjectileId: this.nextProjectileId,
      totalEnemiesAtStart: this.totalEnemiesAtStart,
      totalCollectiblesAtStart: this.totalCollectiblesAtStart,
      defeatReason: this.defeatReason,
      selectedOptionIndex: this.selectedOptionIndex,
      camera: { x: this.camera.x, y: this.camera.y },
      playerId: this.playerId,
      variables: { ...this.variables },
      entities: this.entities.map((entity) => ({
        id: entity.id,
        type: entity.type,
        ...(entity.name !== undefined ? { name: entity.name } : {}),
        ...(entity.sprite !== undefined ? { sprite: entity.sprite } : {}),
        ...(entity.animation !== undefined ? { animation: entity.animation } : {}),
        faction: entity.faction,
        x: entity.x,
        y: entity.y,
        width: entity.width,
        height: entity.height,
        speed: entity.speed,
        ...(entity.attackRange !== undefined ? { attackRange: entity.attackRange } : {}),
        stats: { ...entity.stats },
        hp: entity.hp,
        maxHp: entity.maxHp,
        alive: entity.alive,
        hflip: entity.hflip,
        vflip: entity.vflip,
        zIndex: entity.zIndex,
        animationMs: entity.animationMs,
        fireCooldownMs: entity.fireCooldownMs,
        contactCooldownMs: entity.contactCooldownMs,
        hitMs: entity.hitMs,
        aimX: entity.aimX,
        aimY: entity.aimY,
      })),
      projectiles: this.projectiles.map((projectile) => ({
        id: projectile.id,
        ownerId: projectile.ownerId,
        faction: projectile.faction,
        x: projectile.x,
        y: projectile.y,
        vx: projectile.vx,
        vy: projectile.vy,
        radius: projectile.radius,
        damage: projectile.damage,
        ttlMs: projectile.ttlMs,
        alive: projectile.alive,
      })),
    });
  }

  /** Этап 12.3: восстановление состояния из валидированного save state v1. */
  loadState(input: unknown): void {
    const state = parseRemakeSaveState(input);
    if (state.game !== this.definition.game) {
      throw new Error(`Save state game '${state.game}' does not match '${this.definition.game}'`);
    }
    for (const key of Object.keys(state.variables)) {
      if (!isSafeFieldKey(key)) throw new Error(`Unsafe variable key in save state: ${key}`);
    }
    for (const entity of state.entities) {
      for (const key of Object.keys(entity.stats)) {
        if (!isSafeFieldKey(key)) throw new Error(`Unsafe entity stat key in save state: ${key}`);
      }
    }
    this.phase = state.phase;
    this.frame = state.frame;
    this.timeMs = state.timeMs;
    this.phaseTimeMs = state.phaseTimeMs;
    this.missionTimeMs = state.missionTimeMs;
    this.prevInputMask = state.prevInputMask;
    this.nextProjectileId = state.nextProjectileId;
    this.totalEnemiesAtStart = state.totalEnemiesAtStart;
    this.totalCollectiblesAtStart = state.totalCollectiblesAtStart;
    this.defeatReason = state.defeatReason;
    this.selectedOptionIndex = state.selectedOptionIndex ?? 0;
    this.camera = { x: state.camera.x, y: state.camera.y };
    this.playerId = state.playerId;
    this.variables = { ...state.variables };
    this.entities = state.entities.map((entity) => ({
      ...entity,
      stats: { ...entity.stats },
    }));
    this.projectiles = state.projectiles.map((projectile) => ({ ...projectile }));
  }

  snapshot(): GameRuntimeSnapshot {
    return {
      game: this.definition.game,
      phase: this.phase,
      frame: this.frame,
      timeMs: this.timeMs,
      missionTimeMs: this.missionTimeMs,
      camera: { x: this.camera.x, y: this.camera.y },
      playerId: this.playerId,
      variables: { ...this.variables },
      entities: this.entities.map((entity) => ({
        id: entity.id,
        type: entity.type,
        faction: entity.faction,
        x: entity.x,
        y: entity.y,
        hp: entity.hp,
        maxHp: entity.maxHp,
        alive: entity.alive,
      })),
      projectiles: this.projectiles.map((projectile) => ({
        id: projectile.id,
        faction: projectile.faction,
        x: projectile.x,
        y: projectile.y,
        damage: projectile.damage,
      })),
      enemiesLeft: this.getEnemyCount(),
      collectiblesLeft: this.getCollectibleCount(),
    };
  }
}

/** Прогоняет детерминированный скрипт ввода (отрезки кадров с фиксированной маской). */
export function runGameReplay(
  runtime: GameRuntime,
  script: readonly GameReplaySegment[],
  options: { stepSeconds?: number; collectEvents?: boolean; stopOnTerminal?: boolean } = {},
): GameReplayResult {
  const stepSeconds = options.stepSeconds ?? 1 / 60;
  if (!Number.isFinite(stepSeconds) || stepSeconds <= 0) {
    throw new Error("Replay stepSeconds must be a positive finite number");
  }
  let steps = 0;
  let stoppedEarly = false;
  const events: GameEvent[] = [];
  outer: for (const [index, segment] of script.entries()) {
    if (!Number.isInteger(segment.frames) || segment.frames < 0) {
      throw new Error(`Replay segment ${index}: frames must be a non-negative integer`);
    }
    const input = segment.input ?? 0;
    for (let i = 0; i < segment.frames; i++) {
      const result = runtime.step(stepSeconds, input);
      steps++;
      if (options.collectEvents !== false) events.push(...result.events);
      if (
        options.stopOnTerminal === true &&
        (runtime.phase === "victory" || runtime.phase === "gameOver")
      ) {
        stoppedEarly = true;
        break outer;
      }
    }
  }
  return { steps, events, snapshot: runtime.snapshot(), stoppedEarly };
}

/** Возвращает маску ввода скрипта для кадра stepIndex (для демо-режима в main.ts). */
export function replayInputAt(script: readonly GameReplaySegment[], stepIndex: number): number {
  let cursor = 0;
  for (const segment of script) {
    if (stepIndex < cursor + segment.frames) return segment.input ?? 0;
    cursor += segment.frames;
  }
  return 0;
}

/** Суммарная длительность скрипта в кадрах. */
export function replayLength(script: readonly GameReplaySegment[]): number {
  return script.reduce((total, segment) => total + segment.frames, 0);
}
