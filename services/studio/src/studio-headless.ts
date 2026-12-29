// Этап 13.6: детерминированный headless-прогон Studio для подтверждения
// изменений ассистента. Работает только с Base Pack / Project / SDK и
// preview-байтами ассетов (без ROM, DOM и сети).

import * as vm from "vm";
import {
  canonicalJson,
  sha256Hex,
} from "@ai-gen-reverser/contracts/content-hash.js";
import type { BasePack } from "@ai-gen-reverser/contracts/base-pack.js";
import { validateGameplayAsset } from "@ai-gen-reverser/contracts/gameplay.js";
import { parseGameModelJson, type GameModel } from "@ai-gen-reverser/contracts/game-model.js";
import {
  isAllowedModHookKind,
  isSupportedModHookPoint,
  type ModHookPoint,
  type RemakeModHook,
} from "@ai-gen-reverser/contracts/mods.js";
import {
  sortProjectLayers,
  type Project,
  type ProjectHookChange,
} from "@ai-gen-reverser/contracts/project.js";
import {
  parseLevel,
  parseRemakePack,
  type LevelAsset,
  type RemakePack,
} from "@ai-gen-reverser/contracts/remake-pack.js";
import type {
  GameHookDispatcher,
  GameHookPayload,
  GameHookStateSnapshot,
} from "@ai-gen-reverser/runtime/remake/game-hooks.js";
import { GameRuntime } from "@ai-gen-reverser/runtime/remake/game-runtime.js";
import { createGameDemoScript, createGameSlice } from "./games/index.js";
import { applyStudioProjectPreview } from "./studio-preview.js";

export const DEFAULT_STUDIO_HEADLESS_FRAMES = 300;
export const MAX_STUDIO_HEADLESS_FRAMES = 1200;
export const DEFAULT_STUDIO_HOOK_TIMEOUT_MS = 200;

/** Общий бюджет кадров headless-прогонов на один запрос ассистента. */
export const STUDIO_ASSISTANT_HEADLESS_FRAME_BUDGET = 12_000;

export class StudioHookSourceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StudioHookSourceError";
  }
}

function normalizeHookExpression(source: string): string {
  const trimmed = source.trim();
  if (trimmed.length === 0) throw new StudioHookSourceError("hook handler source is empty");
  if (/^\s*import\b|\brequire\s*\(/.test(trimmed)) {
    throw new StudioHookSourceError("hook handler must not import or require modules");
  }
  let expression = trimmed;
  if (/^export\s+default\b/.test(expression)) {
    expression = expression.replace(/^export\s+default\s+/, "").trim();
  } else if (/^export\s+/.test(expression)) {
    expression = expression.replace(/^export\s+/, "").trim();
  }
  if (/^export\b/.test(expression)) {
    throw new StudioHookSourceError("hook handler must be a single function expression");
  }
  if (/^(?:async\s+)?function\b/.test(expression) || /^(?:async\s*)?\(/.test(expression)) {
    return `(${expression})`;
  }
  if (/^(?:async\s+)?[A-Za-z_$][A-Za-z0-9_$]*\s*=>/.test(expression)) {
    return `(${expression})`;
  }
  if (/^(?:const|let|var)\b/.test(expression)) {
    throw new StudioHookSourceError(
      "hook handler must be a function expression, not a variable declaration",
    );
  }
  return `(${expression})`;
}

/**
 * Гостевая обёртка исполняется в изолированном vm-контексте с отключённой
 * генерацией кода. Хост передаёт в неё только JSON-строку и получает только
 * JSON-список эффектов; объекты/функции хоста в контекст не попадают.
 */
function buildGuestScript(expression: string): string {
  return `"use strict";
const __handler = ${expression};
if (typeof __handler !== "function") {
  throw new Error("hook handler must evaluate to a function");
}
function __studioInvoke(payloadJson) {
  if (typeof payloadJson !== "string") throw new Error("payload must be a JSON string");
  const __p = JSON.parse(payloadJson);
  const __state = __p.state;
  const __entities = __state && Array.isArray(__state.entities) ? __state.entities : [];
  const __effects = [];
  const __find = function (id) {
    for (let i = 0; i < __entities.length; i++) {
      if (__entities[i] && __entities[i].id === id) return __entities[i];
    }
    return null;
  };
  const __safeNumber = function (value) {
    return typeof value === "number" && isFinite(value);
  };
  const __assetList = Array.isArray(__p.assets) ? __p.assets : [];
  const __ctx = {
    hookId: __p.hookId,
    hookName: __p.hookName,
    point: __p.point,
    kind: __p.kind,
    frame: __state ? __state.frame : __p.frame,
    phase: __state ? __state.phase : __p.phase,
    timeMs: __state ? __state.timeMs : __p.timeMs,
    missionTimeMs: __state ? __state.missionTimeMs : __p.missionTimeMs,
    state: __state,
    entities: __entities,
    player: __p.playerId !== null && __p.playerId !== undefined ? __find(__p.playerId) : null,
    assets: {
      list: function () { return __assetList.slice(); },
      has: function (path) {
        for (let i = 0; i < __assetList.length; i++) {
          if (__assetList[i] && __assetList[i].path === path) return true;
        }
        return false;
      },
      info: function (path) {
        for (let i = 0; i < __assetList.length; i++) {
          if (__assetList[i] && __assetList[i].path === path) return __assetList[i];
        }
        return null;
      },
      resolve: function () { return null; }
    },
    dtSeconds: __p.dtSeconds,
    previousPhase: __p.previousPhase,
    events: __p.events,
    entityId: __p.entityId,
    entityType: __p.entityType,
    faction: __p.faction,
    source: __p.source,
    hpAfter: __p.hpAfter,
    defeated: __p.defeated
  };
  if (__p.point === "input:before" || __p.point === "frame:before") {
    Object.defineProperty(__ctx, "inputMask", {
      enumerable: true,
      get: function () { return __p.inputMask; }
    });
    __ctx.setInputMask = function (mask) {
      if (__safeNumber(mask)) __effects.push({ op: "setInputMask", value: Math.trunc(mask) });
    };
  }
  if (__p.point === "frame:before") {
    __ctx.updateEntity = function (id, patch) {
      if (typeof id !== "string" || !__find(id)) return false;
      if (!patch || typeof patch !== "object" || Array.isArray(patch)) return false;
      __effects.push({ op: "updateEntity", id: id, patch: patch });
      return true;
    };
    __ctx.setEntityStat = function (id, key, value) {
      if (typeof id !== "string" || !__find(id)) return false;
      if (typeof key !== "string" || !__safeNumber(value)) return false;
      if (!/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(key)) return false;
      __effects.push({ op: "setEntityStat", id: id, key: key, value: value });
      return true;
    };
    __ctx.setVariable = function (key, value) {
      if (typeof key !== "string" || !__safeNumber(value)) return false;
      if (!/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(key)) return false;
      __effects.push({ op: "setVariable", key: key, value: value });
      return true;
    };
  }
  if (__p.point === "entity:damage:before" || __p.point === "entity:damage:after") {
    Object.defineProperty(__ctx, "amount", {
      enumerable: true,
      get: function () { return __p.amount; }
    });
  }
  if (__p.point === "entity:damage:before") {
    __ctx.setAmount = function (amount) {
      if (__safeNumber(amount)) __effects.push({ op: "setAmount", value: Math.trunc(amount) });
    };
  }
  Object.freeze(__ctx);
  const __result = __handler.call(undefined, __ctx);
  if (__result && typeof __result.then === "function") {
    if (typeof __result.catch === "function") __result.catch(function () {});
    throw new Error("async hook handlers are not supported");
  }
  const __json = JSON.stringify(__effects);
  if (typeof __json !== "string" || __json.length > 200000) {
    throw new Error("hook effects too large");
  }
  return __json;
}
`;
}

export interface StudioCompiledHookHandler {
  invoke(payloadJson: string): string;
}

export interface StudioCompileHookOptions {
  timeoutMs?: number;
}

/**
 * Компилирует обработчик в изолированный vm-контекст:
 * - генерация кода из строк (`eval`/`Function`/WASM) внутри контекста запрещена;
 * - в контекст не передаются host-объекты/функции (только примитивная JSON-строка);
 * - вызов функции ограничен `timeoutMs` (зависающий handler прерывается).
 */
export function compileStudioHookHandler(
  source: string,
  options: StudioCompileHookOptions = {},
): StudioCompiledHookHandler {
  const expression = normalizeHookExpression(source);
  const guestSource = buildGuestScript(expression);
  const timeoutMs =
    options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.min(1000, Math.trunc(options.timeoutMs))
      : DEFAULT_STUDIO_HOOK_TIMEOUT_MS;
  const sandbox = Object.create(null) as Record<string, unknown>;
  const context = vm.createContext(sandbox, {
    name: "studio-hook-sandbox",
    codeGeneration: { strings: false, wasm: false },
  });
  try {
    const setup = new vm.Script(guestSource, { filename: "studio-hook-setup.js" });
    setup.runInContext(context, { timeout: 100 });
    const probe = new vm.Script("typeof __studioInvoke", { filename: "studio-hook-probe.js" });
    if (probe.runInContext(context, { timeout: 100 }) !== "function") {
      throw new StudioHookSourceError("hook handler failed to initialize in sandbox");
    }
  } catch (error) {
    if (error instanceof StudioHookSourceError) throw error;
    throw new StudioHookSourceError(
      `hook handler is invalid: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const invocation = new vm.Script("__studioInvoke(__studioPayloadJson)", {
    filename: "studio-hook-call.js",
  });
  return {
    invoke(payloadJson: string): string {
      if (typeof payloadJson !== "string") {
        throw new StudioHookSourceError("hook payload must be a JSON string");
      }
      sandbox.__studioPayloadJson = payloadJson;
      let result: unknown;
      try {
        result = invocation.runInContext(context, { timeout: timeoutMs });
      } catch (error) {
        throw new StudioHookSourceError(
          `hook invocation failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      if (typeof result !== "string") {
        throw new StudioHookSourceError("hook invocation returned a non-string result");
      }
      return result;
    },
  };
}

export interface StudioEffectiveHooksResult {
  hooks: RemakeModHook[];
  sources: Record<string, string>;
  issues: string[];
}

/**
 * Собирает действующие SDK-хуки: слои `hooks` Project (сортировка слоёв как в
 * сборке). Возвращает дескрипторы, исходники и ошибки валидации/компиляции.
 */
export function collectStudioEffectiveHooks(
  base: BasePack,
  project: Project | null,
  assets: ReadonlyMap<string, Buffer>,
): StudioEffectiveHooksResult {
  const executable = new Map<string, Omit<RemakeModHook, "id">>();
  if (project) {
    const layers = sortProjectLayers(project.layers.filter((layer) => layer.enabled));
    for (const layer of layers) {
      if (layer.kind !== "hooks") continue;
      for (const change of layer.changes) {
        const hookChange = change as ProjectHookChange;
        if (hookChange.op === "set") {
          const payload = hookChange.hook;
          executable.set(hookChange.targetId, {
            name: payload.name,
            point: payload.point,
            kind: payload.kind,
            ...(payload.targetId !== undefined ? { targetId: payload.targetId } : {}),
            ...(payload.signature !== undefined ? { signature: payload.signature } : {}),
            ...(payload.description !== undefined ? { description: payload.description } : {}),
            ...(payload.handler !== undefined ? { handler: payload.handler } : {}),
            ...(payload.asset !== undefined ? { asset: payload.asset } : {}),
          });
        } else {
          executable.delete(hookChange.targetId);
        }
      }
    }
  }

  const hooks: RemakeModHook[] = [];
  const sources: Record<string, string> = {};
  const issues: string[] = [];
  const ids = [...executable.keys()].sort();
  for (const id of ids) {
    const payload = executable.get(id)!;
    const source =
      payload.handler !== undefined
        ? payload.handler
        : payload.asset !== undefined
          ? assets.get(payload.asset)?.toString("utf-8")
          : undefined;
    if (source === undefined) {
      issues.push(`hook '${id}' has no handler source or asset '${payload.asset ?? ""}' is missing`);
      continue;
    }
    if (!isSupportedModHookPoint(payload.point)) {
      issues.push(`hook '${id}' point '${payload.point}' is not in SDK v0 allowlist`);
      continue;
    }
    if (!isAllowedModHookKind(payload.point, payload.kind)) {
      issues.push(
        `hook '${id}' kind '${payload.kind}' is not allowed for point '${payload.point}'`,
      );
      continue;
    }
    try {
      compileStudioHookHandler(source);
    } catch (error) {
      issues.push(
        `hook '${id}' failed to compile: ${error instanceof Error ? error.message : String(error)}`,
      );
      continue;
    }
    hooks.push({
      id,
      name: payload.name,
      point: payload.point,
      kind: payload.kind,
      ...(payload.targetId !== undefined ? { targetId: payload.targetId } : {}),
      ...(payload.signature !== undefined ? { signature: payload.signature } : {}),
      ...(payload.description !== undefined ? { description: payload.description } : {}),
      ...(payload.handler !== undefined ? { handler: payload.handler } : { asset: payload.asset! }),
    });
    sources[id] = source;
  }
  return { hooks, sources, issues };
}

const SAFE_FIELD_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const NUMERIC_PATCH_KEYS = new Set([
  "x",
  "y",
  "width",
  "height",
  "speed",
  "hp",
  "maxHp",
  "attackRange",
  "zIndex",
]);
const BOOLEAN_PATCH_KEYS = new Set(["hflip", "vflip"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isSafeKey(key: string): boolean {
  return SAFE_FIELD_PATTERN.test(key) && !RESERVED_KEYS.has(key);
}

function cleanEntityPatch(raw: unknown): Record<string, unknown> | null {
  if (!isRecord(raw)) return null;
  const patch: Record<string, unknown> = {};
  let touched = false;
  for (const [key, value] of Object.entries(raw)) {
    if (RESERVED_KEYS.has(key)) continue;
    if (NUMERIC_PATCH_KEYS.has(key)) {
      if (typeof value === "number" && Number.isFinite(value)) {
        patch[key] = value;
        touched = true;
      }
    } else if (BOOLEAN_PATCH_KEYS.has(key)) {
      if (typeof value === "boolean") {
        patch[key] = value;
        touched = true;
      }
    } else if (key === "stats" && isRecord(value)) {
      const stats: Record<string, number> = {};
      let hasStats = false;
      for (const [statKey, statValue] of Object.entries(value)) {
        if (!isSafeKey(statKey)) continue;
        if (typeof statValue === "number" && Number.isFinite(statValue)) {
          stats[statKey] = statValue;
          hasStats = true;
        }
      }
      if (hasStats) {
        patch.stats = stats;
        touched = true;
      }
    }
  }
  return touched ? patch : null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function applyHookEffects(
  point: ModHookPoint,
  payload: GameHookPayload,
  effectsJson: string,
): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(effectsJson);
  } catch (error) {
    throw new Error(`invalid hook effects JSON: ${errorMessage(error)}`);
  }
  if (!Array.isArray(parsed)) throw new Error("hook effects must be an array");
  if (parsed.length > 256) throw new Error("too many hook effects per invocation");
  for (const raw of parsed) {
    if (!isRecord(raw) || typeof raw.op !== "string") {
      throw new Error("invalid hook effect entry");
    }
    switch (raw.op) {
      case "setInputMask": {
        if (typeof raw.value !== "number" || !Number.isFinite(raw.value)) {
          throw new Error("invalid setInputMask effect");
        }
        if (!("setMask" in payload) || typeof payload.setMask !== "function") {
          throw new Error(`effect 'setInputMask' is not supported at point '${point}'`);
        }
        payload.setMask(Math.trunc(raw.value) & 0xff);
        break;
      }
      case "updateEntity": {
        if (typeof raw.id !== "string") throw new Error("invalid updateEntity effect");
        const patch = cleanEntityPatch(raw.patch);
        if (patch === null) throw new Error("invalid updateEntity patch");
        if (!("updateEntity" in payload) || typeof payload.updateEntity !== "function") {
          throw new Error(`effect 'updateEntity' is not supported at point '${point}'`);
        }
        payload.updateEntity(raw.id, patch as never);
        break;
      }
      case "setEntityStat": {
        if (
          typeof raw.id !== "string" ||
          typeof raw.key !== "string" ||
          !isSafeKey(raw.key) ||
          typeof raw.value !== "number" ||
          !Number.isFinite(raw.value)
        ) {
          throw new Error("invalid setEntityStat effect");
        }
        if (!("updateEntity" in payload) || typeof payload.updateEntity !== "function") {
          throw new Error(`effect 'setEntityStat' is not supported at point '${point}'`);
        }
        payload.updateEntity(raw.id, { stats: { [raw.key]: raw.value } } as never);
        break;
      }
      case "setVariable": {
        if (
          typeof raw.key !== "string" ||
          !isSafeKey(raw.key) ||
          typeof raw.value !== "number" ||
          !Number.isFinite(raw.value)
        ) {
          throw new Error("invalid setVariable effect");
        }
        if (!("setVariable" in payload) || typeof payload.setVariable !== "function") {
          throw new Error(`effect 'setVariable' is not supported at point '${point}'`);
        }
        payload.setVariable(raw.key, raw.value);
        break;
      }
      case "setAmount": {
        if (typeof raw.value !== "number" || !Number.isFinite(raw.value)) {
          throw new Error("invalid setAmount effect");
        }
        if (!("setAmount" in payload) || typeof payload.setAmount !== "function") {
          throw new Error(`effect 'setAmount' is not supported at point '${point}'`);
        }
        payload.setAmount(Math.trunc(raw.value));
        break;
      }
      default:
        throw new Error(`unsupported hook effect '${raw.op}'`);
    }
  }
}

function buildHookPayload(
  hook: RemakeModHook,
  point: ModHookPoint,
  payload: GameHookPayload,
  assetInfos: readonly Record<string, unknown>[],
): Record<string, unknown> {
  const state = payload.state as GameHookStateSnapshot;
  const out: Record<string, unknown> = {
    hookId: hook.id,
    hookName: hook.name,
    point,
    kind: hook.kind,
    state,
    playerId: (state as unknown as Record<string, unknown>).playerId ?? null,
    assets: assetInfos,
  };
  if ("dtSeconds" in payload) out.dtSeconds = payload.dtSeconds;
  if ("previousPhase" in payload) out.previousPhase = payload.previousPhase;
  if ("events" in payload) out.events = payload.events;
  if ("entityId" in payload) out.entityId = payload.entityId;
  if ("entityType" in payload) out.entityType = payload.entityType;
  if ("faction" in payload) out.faction = payload.faction;
  if ("source" in payload) out.source = payload.source;
  if ("hpAfter" in payload) out.hpAfter = payload.hpAfter;
  if ("defeated" in payload) out.defeated = payload.defeated;
  if ("getMask" in payload && typeof payload.getMask === "function") {
    out.inputMask = payload.getMask();
  }
  if ("getAmount" in payload && typeof payload.getAmount === "function") {
    out.amount = payload.getAmount();
  } else if ("amount" in payload) {
    out.amount = payload.amount;
  }
  if (point === "phase:enter") {
    out.phase = state.phase;
  }
  return out;
}

export interface StudioHeadlessHookSummary {
  count: number;
  registered: number;
  invocations: number;
  errors: string[];
  warnings: string[];
}

export interface StudioHookDispatcherHandle {
  dispatcher: GameHookDispatcher;
  summary(): StudioHeadlessHookSummary;
  dispose(): void;
}

export interface StudioHookDispatcherOptions extends StudioCompileHookOptions {
  /** Метаданные ассетов для ctx.assets (list/has/info; resolve в Studio headless → null). */
  assets?: readonly Record<string, unknown>[];
}

export function createStudioHookDispatcher(
  hooks: readonly RemakeModHook[],
  sources: Readonly<Record<string, string>>,
  options: StudioHookDispatcherOptions = {},
): StudioHookDispatcherHandle {
  const assetInfos = options.assets ?? [];
  const runnerHooks = hooks.map((descriptor) => ({
    descriptor,
    compiled: compileStudioHookHandler(sources[descriptor.id] ?? "", options),
    invocations: 0,
    errors: 0,
    enabled: true,
  }));
  const errors: string[] = [];
  const warnings: string[] = [];
  const dispatcher: GameHookDispatcher = {
    dispatch(point, payload) {
      const matching = runnerHooks.filter(
        (hook) => hook.enabled && hook.descriptor.point === point && hook.descriptor.kind !== "replace",
      );
      if (matching.length === 0) return;
      for (const hook of matching) {
        if (!hook.enabled) continue;
        hook.invocations++;
        try {
          const payloadJson = JSON.stringify(
            buildHookPayload(hook.descriptor, point, payload, assetInfos),
          );
          const effectsJson = hook.compiled.invoke(payloadJson);
          applyHookEffects(point, payload, effectsJson);
        } catch (error) {
          hook.errors++;
          hook.enabled = false;
          const message = `Hook '${hook.descriptor.id}' failed at '${point}': ${errorMessage(error)}`;
          errors.push(message);
          warnings.push(message);
        }
      }
    },
    emitEvents() {
      // Слушателей событий в Studio headless нет; автозагрузка хуков — только dispatch.
    },
  };
  return {
    dispatcher,
    summary() {
      return {
        count: runnerHooks.length,
        registered: runnerHooks.length,
        invocations: runnerHooks.reduce((sum, hook) => sum + hook.invocations, 0),
        errors: [...errors],
        warnings: [...warnings],
      };
    },
    dispose() {
      for (const hook of runnerHooks) hook.enabled = false;
    },
  };
}

export interface StudioHeadlessOptions {
  game: string;
  base: BasePack;
  project?: Project | null;
  baseAssets: ReadonlyMap<string, Buffer>;
  maxFrames?: number;
  /** Повторить прогон и сверить digest/хуки (по умолчанию true). */
  verifyDeterminism?: boolean;
}

export interface StudioHeadlessReport {
  ok: boolean;
  framesRun: number;
  requestedFrames: number;
  finalPhase: string;
  stoppedEarly: boolean;
  digest: string;
  deterministic: boolean;
  eventCount: number;
  hooks: StudioHeadlessHookSummary;
  warnings: string[];
  error?: string;
}

interface SingleRunResult {
  framesRun: number;
  stoppedEarly: boolean;
  finalPhase: string;
  digest: string;
  eventCount: number;
  hooks: StudioHeadlessHookSummary;
  warnings: string[];
}

function clampFrames(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_STUDIO_HEADLESS_FRAMES;
  return Math.max(1, Math.min(MAX_STUDIO_HEADLESS_FRAMES, Math.trunc(value)));
}

function loadLevelAssets(
  pack: RemakePack,
  assets: ReadonlyMap<string, Buffer>,
): Map<string, LevelAsset> {
  const out = new Map<string, LevelAsset>();
  for (const entry of pack.levels) {
    const buffer = assets.get(entry.asset);
    if (!buffer) continue;
    out.set(entry.id, parseLevel(JSON.parse(buffer.toString("utf-8"))));
  }
  return out;
}

function loadGameplay(
  pack: RemakePack,
  assets: ReadonlyMap<string, Buffer>,
): ReturnType<typeof validateGameplayAsset> | null {
  if (!pack.logic.gameplay) return null;
  const buffer = assets.get(pack.logic.gameplay);
  if (!buffer) throw new Error(`gameplay asset '${pack.logic.gameplay}' is missing`);
  return validateGameplayAsset(JSON.parse(buffer.toString("utf-8")));
}

function loadGameModel(
  pack: RemakePack,
  assets: ReadonlyMap<string, Buffer>,
): GameModel | null {
  if (!pack.gameModel) return null;
  const buffer = assets.get(pack.gameModel);
  if (!buffer) throw new Error(`game model asset '${pack.gameModel}' is missing`);
  const model = parseGameModelJson(buffer.toString("utf-8"));
  if (model.game !== pack.game) {
    throw new Error(`game model '${model.game}' does not match pack game '${pack.game}'`);
  }
  return model;
}

function makeReport(
  base: Partial<StudioHeadlessReport>,
  frames: number,
): StudioHeadlessReport {
  return {
    ok: false,
    framesRun: 0,
    requestedFrames: frames,
    finalPhase: "boot",
    stoppedEarly: false,
    digest: "",
    deterministic: false,
    eventCount: 0,
    hooks: { count: 0, registered: 0, invocations: 0, errors: [], warnings: [] },
    warnings: [],
    ...base,
  };
}

function runSingle(params: {
  game: string;
  pack: RemakePack;
  assets: ReadonlyMap<string, Buffer>;
  hooks: readonly RemakeModHook[];
  sources: Readonly<Record<string, string>>;
  maxFrames: number;
}): SingleRunResult {
  const gameplay = loadGameplay(params.pack, params.assets);
  const gameModel = loadGameModel(params.pack, params.assets);
  const levelAssets = loadLevelAssets(params.pack, params.assets);
  const slice = createGameSlice({
    pack: params.pack,
    gameplay,
    gameModel,
    levelAssets,
  });

  const hookHandle =
    params.hooks.length > 0
      ? createStudioHookDispatcher(params.hooks, params.sources, {
          assets: params.pack.assets.map((asset) => ({
            path: asset.path,
            kind: asset.kind,
            mediaType: asset.mediaType,
            ...(asset.bytes !== undefined ? { bytes: asset.bytes } : {}),
            ...(asset.sha256 !== undefined ? { sha256: asset.sha256 } : {}),
          })),
        })
      : null;

  const runtime = new GameRuntime(slice, { hooks: hookHandle?.dispatcher ?? null });
  const script = createGameDemoScript(params.game, params.pack);
  const frameDigests: string[] = [];
  let framesRun = 0;
  let eventCount = 0;
  let stoppedEarly = false;
  let lastPhase = runtime.phase;

  outer: for (const segment of script) {
    const frames = Math.max(0, Math.trunc(segment.frames));
    const input = segment.input ?? 0;
    for (let i = 0; i < frames; i++) {
      if (framesRun >= params.maxFrames) break outer;
      const result = runtime.step(1 / 60, input);
      framesRun++;
      eventCount += result.events.length;
      lastPhase = result.phase;
      frameDigests.push(
        sha256Hex(
          canonicalJson({
            frame: result.frame,
            phase: result.phase,
            events: result.events,
          }),
        ),
      );
      if (runtime.phase === "victory" || runtime.phase === "gameOver") {
        stoppedEarly = framesRun < params.maxFrames;
        break outer;
      }
    }
  }

  const hooks: StudioHeadlessHookSummary = hookHandle
    ? hookHandle.summary()
    : { count: 0, registered: 0, invocations: 0, errors: [], warnings: [] };
  hookHandle?.dispose();

  const digest = computeDigest(runtime.saveState(), frameDigests, hooks, lastPhase);
  return {
    framesRun,
    stoppedEarly,
    finalPhase: lastPhase,
    digest,
    eventCount,
    hooks,
    warnings: [],
  };
}

function computeDigest(
  finalState: unknown,
  frameDigests: string[],
  hooks: StudioHeadlessHookSummary,
  finalPhase: string,
): string {
  return sha256Hex(
    canonicalJson({
      finalState,
      frameDigests,
      finalPhase,
      hooks: {
        count: hooks.count,
        registered: hooks.registered,
        invocations: hooks.invocations,
        errors: hooks.errors,
      },
    }),
  );
}

/**
 * Применяет Project к копии Base Pack и исполняет детерминированный demo-скрипт
 * `GameRuntime` с SDK-хуками в изолированной песочнице. При любой ошибке ok=false.
 */
export function runStudioHeadless(options: StudioHeadlessOptions): StudioHeadlessReport {
  const maxFrames = clampFrames(options.maxFrames);
  const verify = options.verifyDeterminism !== false;
  try {
    const preview = applyStudioProjectPreview({
      base: options.base,
      project: options.project ?? null,
      baseAssets: options.baseAssets,
    });
    const effective = collectStudioEffectiveHooks(
      options.base,
      options.project ?? null,
      preview.assets,
    );
    if (effective.issues.length > 0) {
      return makeReport(
        {
          error: effective.issues.join("; "),
          warnings: [...preview.warnings],
          hooks: {
            count: effective.hooks.length,
            registered: 0,
            invocations: 0,
            errors: [...effective.issues],
            warnings: [],
          },
        },
        maxFrames,
      );
    }

    const first = runSingle({
      game: options.game,
      pack: preview.pack,
      assets: preview.assets,
      hooks: effective.hooks,
      sources: effective.sources,
      maxFrames,
    });
    const baseReport: Partial<StudioHeadlessReport> = {
      framesRun: first.framesRun,
      finalPhase: first.finalPhase,
      stoppedEarly: first.stoppedEarly,
      digest: first.digest,
      eventCount: first.eventCount,
      hooks: first.hooks,
      warnings: [...preview.warnings],
    };
    if (first.hooks.errors.length > 0) {
      return makeReport(
        {
          ...baseReport,
          error: `SDK hook errors: ${first.hooks.errors.join("; ")}`,
        },
        maxFrames,
      );
    }
    if (first.hooks.warnings.length > 0) {
      return makeReport(
        {
          ...baseReport,
          error: `SDK hook warnings: ${first.hooks.warnings.join("; ")}`,
        },
        maxFrames,
      );
    }
    if (first.framesRun === 0) {
      return makeReport({ ...baseReport, error: "headless run executed 0 frames" }, maxFrames);
    }

    let deterministic = true;
    if (verify) {
      const second = runSingle({
        game: options.game,
        pack: preview.pack,
        assets: preview.assets,
        hooks: effective.hooks,
        sources: effective.sources,
        maxFrames,
      });
      deterministic =
        second.digest === first.digest &&
        second.framesRun === first.framesRun &&
        second.finalPhase === first.finalPhase &&
        second.hooks.invocations === first.hooks.invocations &&
        second.hooks.registered === first.hooks.registered;
      if (!deterministic) {
        return makeReport(
          {
            ...baseReport,
            deterministic: false,
            error: "headless run is not deterministic (digest mismatch between runs)",
          },
          maxFrames,
        );
      }
    }

    return makeReport(
      {
        ...baseReport,
        ok: true,
        deterministic,
      },
      maxFrames,
    );
  } catch (error) {
    return makeReport(
      {
        error: errorMessage(error),
      },
      maxFrames,
    );
  }
}
