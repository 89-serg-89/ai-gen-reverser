// Этап 8.6: SDK v0 — браузерно-безопасный хост модов.
// Возможности: чтение сущностей (замороженные снимки), подписка на события
// рантайма, доступ к ассетам пака и безопасная регистрация хуков в белом списке
// точек (валидация, детерминированный порядок, изоляция ошибок, без eval).

import { isStableId } from "@ai-gen-reverser/contracts/base-pack.js";
import {
  MOD_HOOK_KINDS,
  MOD_HOOK_POINTS,
  MOD_HOOK_REGISTRY,
  isAllowedModHookKind,
  isSupportedModHookPoint,
  type ModHookKind,
  type ModHookPoint,
} from "@ai-gen-reverser/contracts/mods.js";
import { parseRemakePack, type RemakePack } from "@ai-gen-reverser/contracts/remake-pack.js";
import type {
  GameDamageSource,
  GameEntityDamageAfterHookPayload,
  GameEntityDamageBeforeHookPayload,
  GameEntityEventHookPayload,
  GameFrameAfterHookPayload,
  GameFrameBeforeHookPayload,
  GameHookDispatcher,
  GameHookEntityPatch,
  GameHookEntitySnapshot,
  GameHookPayload,
  GameHookStateSnapshot,
  GameInputHookPayload,
  GameModRuntimeLike,
  GamePhaseEnterHookPayload,
} from "@ai-gen-reverser/runtime/remake/game-hooks.js";
import type { RemakeAssetStore } from "@ai-gen-reverser/runtime/remake/pack-loader.js";
import type {
  GameEvent,
  GameFaction,
  GamePhase,
} from "@ai-gen-reverser/runtime/remake/game-runtime.js";

export const SDK_VERSION = "0.1.0" as const;

/** Этап 8.6: допустимые типы событий для подписки SDK (события GameRuntime + "*"). */
export const MOD_EVENT_TYPES = [
  "*",
  "music",
  "sfx",
  "phase",
  "victory",
  "defeat",
  "shot",
  "entityDefeated",
] as const;
export type ModEventType = (typeof MOD_EVENT_TYPES)[number];

export { MOD_HOOK_KINDS, MOD_HOOK_POINTS, MOD_HOOK_REGISTRY };
export type { ModHookKind, ModHookPoint };

export class ModSdkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ModSdkError";
  }
}

export type ModEntityView = Readonly<Omit<GameHookEntitySnapshot, "stats">> & {
  readonly stats: Readonly<Record<string, number>>;
};

export interface ModAssetInfo {
  path: string;
  kind: string;
  mediaType: string;
  bytes?: number;
  sha256?: string;
}

/** Доступ к ассетам пака только на чтение: метаданные пака + URL из хранилища сборки. */
export interface ModAssetAccess {
  list(): ModAssetInfo[];
  has(path: string): boolean;
  info(path: string): ModAssetInfo | null;
  resolve(path: string): string | null;
}

export interface ModEventContext {
  readonly state: Readonly<GameHookStateSnapshot>;
  readonly assets: ModAssetAccess;
}

export type ModEventListener = (event: GameEvent, context: ModEventContext) => void;

export interface ModEventsAccess {
  on(type: ModEventType, listener: ModEventListener): () => void;
  count(): number;
}

export interface ModEntitiesReader {
  all(): readonly ModEntityView[];
  get(id: string): ModEntityView | null;
  player(): ModEntityView | null;
  byFaction(faction: GameFaction): readonly ModEntityView[];
  count(): number;
}

export interface ModHookContextBase {
  readonly hookId: string;
  readonly hookName: string;
  readonly point: ModHookPoint;
  readonly kind: ModHookKind;
  readonly frame: number;
  readonly phase: GamePhase;
  readonly timeMs: number;
  readonly missionTimeMs: number;
  readonly state: Readonly<GameHookStateSnapshot>;
  readonly entities: readonly ModEntityView[];
  readonly player: ModEntityView | null;
  readonly assets: ModAssetAccess;
}

export interface ModHookContextMap {
  "input:before": ModHookContextBase & {
    readonly inputMask: number;
    setInputMask(mask: number): void;
  };
  "frame:before": ModHookContextBase & {
    readonly inputMask: number;
    readonly dtSeconds: number;
    setInputMask(mask: number): void;
    updateEntity(id: string, patch: GameHookEntityPatch): boolean;
    setEntityStat(id: string, key: string, value: number): boolean;
    setVariable(key: string, value: number): boolean;
  };
  "frame:after": ModHookContextBase & {
    readonly dtSeconds: number;
    readonly previousPhase: GamePhase;
    readonly events: readonly GameEvent[];
  };
  "entity:spawn": ModHookContextBase & {
    readonly entityId: string;
    readonly entityType: string;
    readonly faction: GameFaction;
  };
  "entity:damage:before": ModHookContextBase & {
    readonly entityId: string;
    readonly faction: GameFaction;
    readonly source: GameDamageSource;
    readonly amount: number;
    setAmount(amount: number): void;
  };
  "entity:damage:after": ModHookContextBase & {
    readonly entityId: string;
    readonly faction: GameFaction;
    readonly source: GameDamageSource;
    readonly amount: number;
    readonly hpAfter: number;
    readonly defeated: boolean;
  };
  "entity:defeated": ModHookContextBase & {
    readonly entityId: string;
    readonly entityType: string;
    readonly faction: GameFaction;
  };
  "phase:enter": ModHookContextBase & {
    readonly previousPhase: GamePhase;
  };
}

export type ModHookContextFor<P extends ModHookPoint> = ModHookContextMap[P];
export type ModHookContext = ModHookContextMap[ModHookPoint];
export type ModHookHandler<P extends ModHookPoint = ModHookPoint> = (
  context: ModHookContextFor<P>,
) => void;

/** Совместимость с каркасом SDK v0 (этап 8.1): контекст/хендлер хука. */
export type ModHookContextCompat = ModHookContextBase;
export type ModHook = ModHookHandler;

export interface ModHookRegistrationInput<P extends ModHookPoint = ModHookPoint> {
  id: string;
  name: string;
  point: P;
  kind?: ModHookKind;
  targetId?: string;
  signature?: string;
  description?: string;
  handler: ModHookHandler<P>;
}

export interface ModHookHandle {
  readonly id: string;
  unregister(): void;
  isEnabled(): boolean;
}

export interface ModHookState {
  id: string;
  name: string;
  point: ModHookPoint;
  kind: ModHookKind;
  source: "pack" | "sdk";
  enabled: boolean;
  invocations: number;
  errors: number;
  disabledReason?: string;
  targetId?: string;
}

export interface ModHostState {
  version: string;
  game: string;
  hookCount: number;
  hooks: ModHookState[];
  listenerCount: number;
  dispatchCount: number;
  eventCount: number;
  warnings: string[];
  errors: string[];
}

export interface RemakeModSdk {
  readonly version: string;
  readonly assets: ModAssetAccess;
  readonly events: ModEventsAccess;
  readonly entities: ModEntitiesReader;
  registerHook<P extends ModHookPoint>(input: ModHookRegistrationInput<P>): ModHookHandle;
  bindRuntime(runtime: GameModRuntimeLike): void;
  warnings(): string[];
  errors(): string[];
  state(): ModHostState;
}

export interface RemakeModHost extends GameHookDispatcher {
  readonly sdk: RemakeModSdk;
  readonly warnings: readonly string[];
  readonly errors: readonly string[];
  readonly assets: ModAssetAccess;
  readonly events: ModEventsAccess;
  readonly entities: ModEntitiesReader;
  registerHook<P extends ModHookPoint>(input: ModHookRegistrationInput<P>): ModHookHandle;
  bindRuntime(runtime: GameModRuntimeLike): void;
  state(): ModHostState;
  dispose(): void;
}

export interface CreateModHostOptions {
  pack: RemakePack | unknown;
  assets?: RemakeAssetStore;
  /** Скомпилированные обработчики хуков пака: id хука → функция (из virtual:remake-mods). */
  handlers?: Readonly<Record<string, unknown>>;
  /** Не регистрировать хуки из pack.mods (по умолчанию регистрируются). */
  autoLoadPackHooks?: boolean;
}

interface InternalHook {
  id: string;
  name: string;
  point: ModHookPoint;
  kind: ModHookKind;
  source: "pack" | "sdk";
  targetId?: string;
  signature?: string;
  description?: string;
  handler: ModHookHandler;
  enabled: boolean;
  invocations: number;
  errors: number;
  disabledReason?: string;
}

interface InternalListener {
  id: number;
  type: ModEventType;
  handler: ModEventListener;
  enabled: boolean;
  invocations: number;
}

const MAX_HOOKS = 256;
const MAX_LISTENERS = 256;
// То же правило, что в схемах Project/BasePack/Remake Pack для hook.name (имя хука).
const HOOK_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const IDENTIFIER_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const STAT_KEY_PATTERN = IDENTIFIER_PATTERN;
const VARIABLE_KEY_PATTERN = IDENTIFIER_PATTERN;
const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isSafeFieldKey(key: string, pattern: RegExp): boolean {
  return pattern.test(key) && !RESERVED_KEYS.has(key);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

function freezeClone<T>(value: T): T {
  return deepFreeze(JSON.parse(JSON.stringify(value)) as T);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Проверяет дескриптор регистрации хука (без учёта дубликатов/лимитов хоста).
 * Возвращает список ошибок; пустой список — хук допустим.
 */
export function validateModHookRegistration(input: unknown): string[] {
  const issues: string[] = [];
  if (!isRecord(input)) return ["hook descriptor must be an object"];
  const id = input.id;
  if (typeof id !== "string" || !isStableId(id)) {
    issues.push(`hook.id must be a stable id '<kind>:<value>' (got ${JSON.stringify(id)})`);
  }
  const name = input.name;
  if (typeof name !== "string" || !HOOK_NAME_PATTERN.test(name)) {
    issues.push(`hook.name must match [A-Za-z0-9][A-Za-z0-9._-]{0,127} (got ${JSON.stringify(name)})`);
  }
  const point = input.point;
  if (!isSupportedModHookPoint(point)) {
    issues.push(
      `hook.point '${String(point)}' is not in SDK v0 allowlist (${MOD_HOOK_POINTS.join(", ")})`,
    );
  } else {
    const rawKind = input.kind;
    const kind = rawKind === undefined ? "before" : rawKind;
    if (typeof kind !== "string" || !(MOD_HOOK_KINDS as readonly string[]).includes(kind)) {
      issues.push(`hook.kind '${String(rawKind)}' must be before/after/replace`);
    } else if (!isAllowedModHookKind(point, kind as ModHookKind)) {
      issues.push(
        `hook.kind '${kind}' is not allowed for point '${point}' (allowed: ${MOD_HOOK_REGISTRY[
          point
        ].kinds.join(", ")})`,
      );
    }
  }
  if (input.targetId !== undefined && (typeof input.targetId !== "string" || !isStableId(input.targetId))) {
    issues.push("hook.targetId must be a stable id");
  }
  if (input.signature !== undefined && (typeof input.signature !== "string" || input.signature.length === 0 || input.signature.length > 256)) {
    issues.push("hook.signature must be a non-empty string up to 256 chars");
  }
  if (input.description !== undefined && (typeof input.description !== "string" || input.description.length === 0 || input.description.length > 512)) {
    issues.push("hook.description must be a non-empty string up to 512 chars");
  }
  if (typeof input.handler !== "function") {
    issues.push("hook.handler must be a function");
  }
  return issues;
}

function resolveHookKind(point: ModHookPoint, kind: unknown): ModHookKind {
  if (kind === undefined) return "before";
  return kind as ModHookKind;
}

function assetInfo(asset: RemakePack["assets"][number]): ModAssetInfo {
  return {
    path: asset.path,
    kind: asset.kind,
    mediaType: asset.mediaType,
    ...(asset.bytes !== undefined ? { bytes: asset.bytes } : {}),
    ...(asset.sha256 !== undefined ? { sha256: asset.sha256 } : {}),
  };
}

/**
 * Создаёт хост модов SDK v0 поверх Remake Pack:
 * регистрирует хуки из `pack.mods.hooks` (с компилированными обработчиками) и даёт
 * программный API чтения сущностей/событий/ассетов и безопасной регистрации хуков.
 */
export function createModHost(options: CreateModHostOptions): RemakeModHost {
  const pack: RemakePack = parseRemakePack(options.pack);
  const store = options.assets;
  const compiledHandlers: Readonly<Record<string, unknown>> = options.handlers ?? {};
  const hooks: InternalHook[] = [];
  const listeners: InternalListener[] = [];
  const warnings: string[] = [];
  const errors: string[] = [];
  let nextListenerId = 1;
  let dispatchDepth = 0;
  let eventDepth = 0;
  let dispatchCount = 0;
  let eventCount = 0;
  let disposed = false;
  let boundRuntime: GameModRuntimeLike | null = null;
  let lastState: GameHookStateSnapshot | null = null;

  const addWarning = (message: string): void => {
    warnings.push(message);
  };

  const currentState = (): GameHookStateSnapshot | null => {
    if (boundRuntime) {
      try {
        lastState = boundRuntime.hookSnapshot();
        return lastState;
      } catch {
        return lastState;
      }
    }
    return lastState;
  };

  const assets: ModAssetAccess = Object.freeze({
    list: () => pack.assets.map(assetInfo),
    has: (path: string) => {
      if (typeof path !== "string" || !pack.assets.some((asset) => asset.path === path)) return false;
      return store ? store.has(path) : true;
    },
    info: (path: string) => {
      if (typeof path !== "string") return null;
      const found = pack.assets.find((asset) => asset.path === path);
      return found ? assetInfo(found) : null;
    },
    resolve: (path: string) => {
      if (typeof path !== "string" || !store) return null;
      if (!pack.assets.some((asset) => asset.path === path)) return null;
      return store.resolve(path) ?? null;
    },
  });

  const entities: ModEntitiesReader = {
    all: () => {
      const state = currentState();
      return state ? (freezeClone(state.entities) as readonly ModEntityView[]) : [];
    },
    get: (id: string) => {
      if (typeof id !== "string") return null;
      const state = currentState();
      const found = state?.entities.find((entity) => entity.id === id);
      return found ? (freezeClone(found) as ModEntityView) : null;
    },
    player: () => {
      const state = currentState();
      if (!state || state.playerId === null) return null;
      const found = state.entities.find((entity) => entity.id === state.playerId);
      return found ? (freezeClone(found) as ModEntityView) : null;
    },
    byFaction: (faction: GameFaction) => {
      const state = currentState();
      if (!state) return [];
      return freezeClone(state.entities.filter((entity) => entity.faction === faction)) as ModEntityView[];
    },
    count: () => currentState()?.entities.length ?? 0,
  };

  const events: ModEventsAccess = {
    on: (type: ModEventType, listener: ModEventListener) => {
      if (disposed) throw new ModSdkError("Mod host is disposed");
      if (typeof type !== "string" || !(MOD_EVENT_TYPES as readonly string[]).includes(type)) {
        throw new ModSdkError(
          `Unknown event type '${String(type)}' (allowed: ${MOD_EVENT_TYPES.join(", ")})`,
        );
      }
      if (typeof listener !== "function") {
        throw new ModSdkError("Event listener must be a function");
      }
      if (listeners.length >= MAX_LISTENERS) {
        throw new ModSdkError(`Too many event listeners (max ${MAX_LISTENERS})`);
      }
      const entry: InternalListener = {
        id: nextListenerId++,
        type,
        handler: listener,
        enabled: true,
        invocations: 0,
      };
      listeners.push(entry);
      return () => {
        const index = listeners.indexOf(entry);
        if (index >= 0) listeners.splice(index, 1);
      };
    },
    count: () => listeners.length,
  };

  const validateNewHook = (input: unknown): string[] => {
    const issues = validateModHookRegistration(input);
    if (disposed) issues.push("mod host is disposed");
    if (dispatchDepth > 0) issues.push("cannot register hooks during hook dispatch");
    if (isRecord(input) && typeof input.id === "string" && hooks.some((hook) => hook.id === input.id)) {
      issues.push(`duplicate hook id '${input.id}'`);
    }
    if (hooks.length >= MAX_HOOKS) issues.push(`too many hooks (max ${MAX_HOOKS})`);
    return issues;
  };

  const addHook = (input: unknown, source: "pack" | "sdk"): ModHookHandle => {
    const issues = validateNewHook(input);
    if (issues.length > 0) throw new ModSdkError(`Invalid mod hook: ${issues.join("; ")}`);
    const record = input as Record<string, unknown>;
    const point = record.point as ModHookPoint;
    const hook: InternalHook = {
      id: record.id as string,
      name: record.name as string,
      point,
      kind: resolveHookKind(point, record.kind),
      source,
      ...(typeof record.targetId === "string" ? { targetId: record.targetId } : {}),
      ...(typeof record.signature === "string" ? { signature: record.signature } : {}),
      ...(typeof record.description === "string" ? { description: record.description } : {}),
      handler: record.handler as ModHookHandler,
      enabled: true,
      invocations: 0,
      errors: 0,
    };
    hooks.push(hook);
    return {
      id: hook.id,
      unregister: () => {
        hook.enabled = false;
        const index = hooks.indexOf(hook);
        if (index >= 0) hooks.splice(index, 1);
      },
      isEnabled: () => hook.enabled,
    };
  };

  // Автозагрузка хуков пака: неподдерживаемые/без обработчика — warning, не падение.
  if (options.autoLoadPackHooks !== false && pack.mods && pack.mods.hooks.length > 0) {
    for (const descriptor of pack.mods.hooks) {
      const hasHandler = Object.prototype.hasOwnProperty.call(compiledHandlers, descriptor.id);
      const handler = hasHandler ? compiledHandlers[descriptor.id] : undefined;
      if (typeof handler !== "function") {
        addWarning(
          `Hook '${descriptor.id}' (${descriptor.point}): no compiled handler found; hook skipped`,
        );
        continue;
      }
      try {
        addHook(
          {
            id: descriptor.id,
            name: descriptor.name,
            point: descriptor.point,
            kind: descriptor.kind,
            ...(descriptor.targetId !== undefined ? { targetId: descriptor.targetId } : {}),
            ...(descriptor.signature !== undefined ? { signature: descriptor.signature } : {}),
            ...(descriptor.description !== undefined ? { description: descriptor.description } : {}),
            handler,
          },
          "pack",
        );
      } catch (error) {
        addWarning(`Hook '${descriptor.id}' (${descriptor.point}) was rejected: ${errorMessage(error)}`);
      }
    }
  }

  const makeEntityArray = (state: Readonly<GameHookStateSnapshot>): readonly ModEntityView[] =>
    state.entities as readonly ModEntityView[];

  const baseContext = (hook: InternalHook, state: Readonly<GameHookStateSnapshot>): ModHookContextBase => {
    const list = makeEntityArray(state);
    return {
      hookId: hook.id,
      hookName: hook.name,
      point: hook.point,
      kind: hook.kind,
      frame: state.frame,
      phase: state.phase,
      timeMs: state.timeMs,
      missionTimeMs: state.missionTimeMs,
      state,
      entities: list,
      player: state.playerId !== null ? list.find((entity) => entity.id === state.playerId) ?? null : null,
      assets,
    };
  };

  const buildContext = (
    hook: InternalHook,
    payload: GameHookPayload,
    state: Readonly<GameHookStateSnapshot>,
  ): ModHookContext => {
    const base = baseContext(hook, state);
    switch (hook.point) {
      case "input:before": {
        const p = payload as GameInputHookPayload;
        const ctx: Record<string, unknown> = {
          ...base,
          setInputMask: (mask: number) => {
            if (typeof mask === "number" && Number.isFinite(mask)) p.setMask(mask);
          },
        };
        Object.defineProperty(ctx, "inputMask", { enumerable: true, get: () => p.getMask() });
        return Object.freeze(ctx) as unknown as ModHookContext;
      }
      case "frame:before": {
        const p = payload as GameFrameBeforeHookPayload;
        const ctx: Record<string, unknown> = {
          ...base,
          dtSeconds: p.dtSeconds,
          setInputMask: (mask: number) => {
            if (typeof mask === "number" && Number.isFinite(mask)) p.setMask(mask);
          },
          updateEntity: (id: string, patch: GameHookEntityPatch) => {
            if (typeof id !== "string" || !isRecord(patch)) return false;
            return p.updateEntity(id, patch);
          },
          setEntityStat: (id: string, key: string, value: number) => {
            if (
              typeof id !== "string" ||
              typeof key !== "string" ||
              !isSafeFieldKey(key, STAT_KEY_PATTERN) ||
              typeof value !== "number" ||
              !Number.isFinite(value)
            ) {
              return false;
            }
            return p.updateEntity(id, { stats: { [key]: value } });
          },
          setVariable: (key: string, value: number) => {
            if (
              typeof key !== "string" ||
              !isSafeFieldKey(key, VARIABLE_KEY_PATTERN) ||
              typeof value !== "number" ||
              !Number.isFinite(value)
            ) {
              return false;
            }
            return p.setVariable(key, value);
          },
        };
        Object.defineProperty(ctx, "inputMask", { enumerable: true, get: () => p.getMask() });
        return Object.freeze(ctx) as unknown as ModHookContext;
      }
      case "frame:after": {
        const p = payload as GameFrameAfterHookPayload;
        return Object.freeze({
          ...base,
          dtSeconds: p.dtSeconds,
          previousPhase: p.previousPhase,
          events: freezeClone(p.events),
        }) as unknown as ModHookContext;
      }
      case "entity:spawn": {
        const p = payload as GameEntityEventHookPayload;
        return Object.freeze({
          ...base,
          entityId: p.entityId,
          entityType: p.entityType,
          faction: p.faction,
        }) as unknown as ModHookContext;
      }
      case "entity:damage:before": {
        const p = payload as GameEntityDamageBeforeHookPayload;
        const ctx: Record<string, unknown> = {
          ...base,
          entityId: p.entityId,
          faction: p.faction,
          source: p.source,
          setAmount: (amount: number) => {
            if (typeof amount === "number" && Number.isFinite(amount)) p.setAmount(amount);
          },
        };
        Object.defineProperty(ctx, "amount", { enumerable: true, get: () => p.getAmount() });
        return Object.freeze(ctx) as unknown as ModHookContext;
      }
      case "entity:damage:after": {
        const p = payload as GameEntityDamageAfterHookPayload;
        return Object.freeze({
          ...base,
          entityId: p.entityId,
          faction: p.faction,
          source: p.source,
          amount: p.amount,
          hpAfter: p.hpAfter,
          defeated: p.defeated,
        }) as unknown as ModHookContext;
      }
      case "entity:defeated": {
        const p = payload as GameEntityEventHookPayload;
        return Object.freeze({
          ...base,
          entityId: p.entityId,
          entityType: p.entityType,
          faction: p.faction,
        }) as unknown as ModHookContext;
      }
      case "phase:enter": {
        const p = payload as GamePhaseEnterHookPayload;
        return Object.freeze({
          ...base,
          previousPhase: p.previousPhase,
        }) as unknown as ModHookContext;
      }
    }
  };

  const dispatch = (point: ModHookPoint, payload: GameHookPayload): void => {
    if (disposed) return;
    if (dispatchDepth > 0) return;
    lastState = payload.state;
    const matching = hooks.filter((hook) => hook.enabled && hook.point === point);
    if (matching.length === 0) return;
    dispatchDepth++;
    dispatchCount++;
    try {
      const frozenState = freezeClone(payload.state) as Readonly<GameHookStateSnapshot>;
      for (const hook of matching) {
        if (!hook.enabled || disposed) continue;
        hook.invocations++;
        try {
          const context = buildContext(hook, payload, frozenState);
          hook.handler(context);
        } catch (error) {
          hook.errors++;
          hook.enabled = false;
          hook.disabledReason = "handler error";
          const message = `Hook '${hook.id}' failed at '${point}': ${errorMessage(error)}`;
          errors.push(message);
          warnings.push(message);
        }
      }
    } finally {
      dispatchDepth--;
    }
  };

  const emitEvents = (incoming: readonly GameEvent[], state: GameHookStateSnapshot): void => {
    if (disposed || eventDepth > 0) return;
    lastState = state;
    if (listeners.length === 0) return;
    eventDepth++;
    try {
      const frozenState = freezeClone(state) as Readonly<GameHookStateSnapshot>;
      for (const rawEvent of incoming) {
        eventCount++;
        const event = Object.freeze({ ...rawEvent }) as GameEvent;
        for (const listener of listeners.slice()) {
          if (!listener.enabled || disposed) continue;
          if (listener.type !== "*" && listener.type !== event.type) continue;
          listener.invocations++;
          try {
            listener.handler(event, Object.freeze({ state: frozenState, assets }));
          } catch (error) {
            listener.enabled = false;
            const message = `Event listener for '${listener.type}' failed on '${event.type}': ${errorMessage(error)}`;
            errors.push(message);
            warnings.push(message);
          }
        }
      }
    } finally {
      eventDepth--;
    }
  };

  const registerHook = <P extends ModHookPoint>(
    input: ModHookRegistrationInput<P>,
  ): ModHookHandle => addHook(input, "sdk");

  const bindRuntime = (runtime: GameModRuntimeLike): void => {
    if (disposed) throw new ModSdkError("Mod host is disposed");
    if (!runtime || typeof runtime.hookSnapshot !== "function") {
      throw new ModSdkError("bindRuntime expects an object with hookSnapshot()");
    }
    boundRuntime = runtime;
  };

  const state = (): ModHostState => ({
    version: SDK_VERSION,
    game: pack.game,
    hookCount: hooks.length,
    hooks: hooks.map((hook) => ({
      id: hook.id,
      name: hook.name,
      point: hook.point,
      kind: hook.kind,
      source: hook.source,
      enabled: hook.enabled,
      invocations: hook.invocations,
      errors: hook.errors,
      ...(hook.disabledReason !== undefined ? { disabledReason: hook.disabledReason } : {}),
      ...(hook.targetId !== undefined ? { targetId: hook.targetId } : {}),
    })),
    listenerCount: listeners.length,
    dispatchCount,
    eventCount,
    warnings: [...warnings],
    errors: [...errors],
  });

  const sdk: RemakeModSdk = {
    version: SDK_VERSION,
    assets,
    events,
    entities,
    registerHook,
    bindRuntime,
    warnings: () => [...warnings],
    errors: () => [...errors],
    state,
  };

  const host: RemakeModHost = {
    sdk,
    assets,
    events,
    entities,
    registerHook,
    bindRuntime,
    state,
    dispatch,
    emitEvents,
    get warnings() {
      return warnings.slice();
    },
    get errors() {
      return errors.slice();
    },
    dispose: () => {
      disposed = true;
      hooks.length = 0;
      listeners.length = 0;
      boundRuntime = null;
      lastState = null;
    },
  };
  return host;
}
