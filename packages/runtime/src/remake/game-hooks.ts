// Этап 8.6: точки хуков SDK v0 и контракт диспетчера между GameRuntime и ModHost.
// Модуль браузерно-безопасен: только типы и чистые снимки состояния.
// Сама регистрация/валидация/изоляция хуков живёт в SDK (packages/sdk);
// Runtime лишь вызывает диспетчер в объявленных точках и передаёт управляемые payload'ы.

import type { ModHookKind, ModHookPoint } from "@ai-gen-reverser/contracts/mods.js";
import type {
  GameEvent,
  GameFaction,
  GamePhase,
  GameRuntimeSnapshot,
} from "./game-runtime.js";

export interface GameHookEntitySnapshot {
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
  stats: Record<string, number>;
  hp: number;
  maxHp: number;
  alive: boolean;
  hflip: boolean;
  vflip: boolean;
  zIndex: number;
  attackRange?: number;
}

export interface GameHookProjectileSnapshot {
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

/**
 * Безопасный снимок состояния runtime, доступный хукам/событиям SDK.
 * Все поля — копии: хуки не получают ссылок на внутренние объекты движка.
 */
export interface GameHookStateSnapshot extends GameRuntimeSnapshot {
  camera: { x: number; y: number };
  variables: Record<string, number>;
  entities: GameHookEntitySnapshot[];
  projectiles: GameHookProjectileSnapshot[];
}

/** Управляемый набор полей сущности, которые разрешено менять хуку `frame:before`. */
export interface GameHookEntityPatch {
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  speed?: number;
  hp?: number;
  maxHp?: number;
  attackRange?: number;
  hflip?: boolean;
  vflip?: boolean;
  zIndex?: number;
  stats?: Record<string, number>;
}

export type GameDamageSource = "projectile" | "contact" | "other";

export interface GameInputHookPayload {
  readonly state: GameHookStateSnapshot;
  getMask(): number;
  setMask(mask: number): void;
}

export interface GameFrameBeforeHookPayload {
  readonly state: GameHookStateSnapshot;
  readonly dtSeconds: number;
  getMask(): number;
  setMask(mask: number): void;
  updateEntity(id: string, patch: GameHookEntityPatch): boolean;
  setVariable(key: string, value: number): boolean;
}

export interface GameFrameAfterHookPayload {
  readonly state: GameHookStateSnapshot;
  readonly dtSeconds: number;
  readonly previousPhase: GamePhase;
  readonly events: readonly GameEvent[];
}

export interface GameEntityEventHookPayload {
  readonly state: GameHookStateSnapshot;
  readonly entityId: string;
  readonly entityType: string;
  readonly faction: GameFaction;
}

export interface GameEntityDamageBeforeHookPayload {
  readonly state: GameHookStateSnapshot;
  readonly entityId: string;
  readonly faction: GameFaction;
  readonly source: GameDamageSource;
  getAmount(): number;
  setAmount(amount: number): void;
}

export interface GameEntityDamageAfterHookPayload {
  readonly state: GameHookStateSnapshot;
  readonly entityId: string;
  readonly faction: GameFaction;
  readonly source: GameDamageSource;
  readonly amount: number;
  readonly hpAfter: number;
  readonly defeated: boolean;
}

export interface GamePhaseEnterHookPayload {
  readonly state: GameHookStateSnapshot;
  readonly phase: GamePhase;
  readonly previousPhase: GamePhase;
}

/** Payload'ы всех поддерживаемых точек хуков (ключи — ModHookPoint из contracts/mods). */
export interface GameHookPayloads {
  "input:before": GameInputHookPayload;
  "frame:before": GameFrameBeforeHookPayload;
  "frame:after": GameFrameAfterHookPayload;
  "entity:spawn": GameEntityEventHookPayload;
  "entity:damage:before": GameEntityDamageBeforeHookPayload;
  "entity:damage:after": GameEntityDamageAfterHookPayload;
  "entity:defeated": GameEntityEventHookPayload;
  "phase:enter": GamePhaseEnterHookPayload;
}

export type GameHookPayload = GameHookPayloads[ModHookPoint];

/** Диспетчер, который GameRuntime вызывает в объявленных точках (реализация — ModHost в SDK). */
export interface GameHookDispatcher {
  dispatch(point: ModHookPoint, payload: GameHookPayload): void;
  /** Необязательная доставка игровых событий подписчикам SDK после шага/перехода. */
  emitEvents?(events: readonly GameEvent[], state: GameHookStateSnapshot): void;
}

/** Минимальный контракт runtime, нужный SDK для чтения сущностей вне хуков. */
export interface GameModRuntimeLike {
  hookSnapshot(): GameHookStateSnapshot;
}

/** Объект, возвращаемый сгенерированным модулем `virtual:remake-mods`. */
export interface GameModsRuntime extends GameHookDispatcher {
  readonly warnings?: readonly string[];
  bindRuntime?(runtime: GameModRuntimeLike): void;
  state?(): unknown;
  dispose?(): void;
}

export type { ModHookKind, ModHookPoint };
