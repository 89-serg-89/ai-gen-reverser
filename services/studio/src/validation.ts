// Этап 7.7: детерминированная валидация ремейка — трассы реплеев, сравнение
// эталон/рантайм, аудит Remake Pack (отсутствие ROM/сетевых ссылок, бюджеты размеров).
// Модуль браузерно-безопасен: не импортирует Node-модули и не использует Buffer.

import type { RemakePack } from "@ai-gen-reverser/contracts/remake-pack.js";
import type {
  GameEvent,
  GameReplaySegment,
  GameRuntime,
  GameRuntimeSnapshot,
} from "@ai-gen-reverser/runtime/remake/game-runtime.js";

export const REPLAY_TRACE_SCHEMA_VERSION = 1 as const;

/** Кадр записанной трассы реплея: шаг, события и полный снимок состояния. */
export interface ReplayTraceFrame {
  step: number;
  events: GameEvent[];
  snapshot: GameRuntimeSnapshot;
}

export interface GameReplayTrace {
  schemaVersion: typeof REPLAY_TRACE_SCHEMA_VERSION;
  game: string;
  script: GameReplaySegment[];
  steps: number;
  stoppedEarly: boolean;
  frames: ReplayTraceFrame[];
  events: GameEvent[];
  eventSummary: Record<string, number>;
  finalSnapshot: GameRuntimeSnapshot;
  hash: string;
}

export interface ReplayTraceOptions {
  stepSeconds?: number;
  stopOnTerminal?: boolean;
}

export interface ReplayTraceDifference {
  path: string;
  expected: unknown;
  actual: unknown;
}

export interface ReplayTraceComparison {
  equal: boolean;
  hashEqual: boolean;
  expectedHash: string;
  actualHash: string;
  differences: ReplayTraceDifference[];
}

export interface ReplayTraceCompareOptions {
  maxDifferences?: number;
}

/** 64-битный FNV-1a в hex (16 символов); детерминирован и не требует crypto/Node. */
export function fnv1a64Hex(text: string): string {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let index = 0; index < text.length; index++) {
    hash ^= BigInt(text.charCodeAt(index));
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, "0");
}

/** Каноническая подпись игрового события для трасс/сводок. */
export function formatGameEvent(event: GameEvent): string {
  switch (event.type) {
    case "music":
    case "sfx":
      return `${event.type}:${event.id}`;
    case "phase":
      return `phase:${event.previous}>${event.phase}`;
    case "victory":
      return `victory:${event.condition}`;
    case "defeat":
      return `defeat:${event.reason}`;
    case "shot":
      return `shot:${event.entityId}`;
    case "entityDefeated":
      return `defeated:${event.entityId}:${event.faction}`;
  }
}

/** Сводка событий трассы: отсортированные ключи → количество. */
export function summarizeGameEvents(events: readonly GameEvent[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const event of events) {
    const key = formatGameEvent(event);
    counts[key] = (counts[key] ?? 0) + 1;
  }
  const sorted: Record<string, number> = {};
  for (const key of Object.keys(counts).sort()) sorted[key] = counts[key];
  return sorted;
}

function cloneEvent(event: GameEvent): GameEvent {
  return { ...event } as GameEvent;
}

/** Записывает детерминированную трассу реплея (по кадрам) и её hash. */
export function recordGameReplay(
  runtime: GameRuntime,
  script: readonly GameReplaySegment[],
  options: ReplayTraceOptions = {},
): GameReplayTrace {
  const stepSeconds = options.stepSeconds ?? 1 / 60;
  if (!Number.isFinite(stepSeconds) || stepSeconds <= 0) {
    throw new Error("Replay stepSeconds must be a positive finite number");
  }
  let steps = 0;
  let stoppedEarly = false;
  const frames: ReplayTraceFrame[] = [];
  const events: GameEvent[] = [];
  outer: for (const [index, segment] of script.entries()) {
    if (!Number.isInteger(segment.frames) || segment.frames < 0) {
      throw new Error(`Replay segment ${index}: frames must be a non-negative integer`);
    }
    const input = segment.input ?? 0;
    for (let frameIndex = 0; frameIndex < segment.frames; frameIndex++) {
      const result = runtime.step(stepSeconds, input);
      steps++;
      const frameEvents = result.events.map(cloneEvent);
      events.push(...frameEvents.map(cloneEvent));
      frames.push({ step: steps, events: frameEvents, snapshot: runtime.snapshot() });
      if (
        options.stopOnTerminal === true &&
        (runtime.phase === "victory" || runtime.phase === "gameOver")
      ) {
        stoppedEarly = true;
        break outer;
      }
    }
  }
  const eventSummary = summarizeGameEvents(events);
  const finalSnapshot = runtime.snapshot();
  const hashInput = {
    schemaVersion: REPLAY_TRACE_SCHEMA_VERSION,
    game: runtime.definition.game,
    script: script.map((segment) => ({ frames: segment.frames, input: segment.input ?? 0 })),
    steps,
    stoppedEarly,
    frames,
    finalSnapshot,
  };
  const hash = fnv1a64Hex(JSON.stringify(hashInput));
  return {
    schemaVersion: REPLAY_TRACE_SCHEMA_VERSION,
    game: runtime.definition.game,
    script: script.map((segment) => ({ ...segment })),
    steps,
    stoppedEarly,
    frames,
    events,
    eventSummary,
    finalSnapshot,
    hash,
  };
}

/** Вычисляет hash трассы после сериализации/десериализации (без поля hash). */
export function computeReplayTraceHash(trace: Omit<GameReplayTrace, "hash">): string {
  const hashInput = {
    schemaVersion: REPLAY_TRACE_SCHEMA_VERSION,
    game: trace.game,
    script: trace.script.map((segment) => ({ frames: segment.frames, input: segment.input ?? 0 })),
    steps: trace.steps,
    stoppedEarly: trace.stoppedEarly,
    frames: trace.frames,
    finalSnapshot: trace.finalSnapshot,
  };
  return fnv1a64Hex(JSON.stringify(hashInput));
}

function normalizeComparable(value: unknown): unknown {
  return value === undefined ? null : JSON.parse(JSON.stringify(value));
}

function collectDifferences(
  expected: unknown,
  actual: unknown,
  path: string,
  out: ReplayTraceDifference[],
  limit: number,
): void {
  if (out.length >= limit) return;
  if (expected === actual) return;
  const expectedIsArray = Array.isArray(expected);
  const actualIsArray = Array.isArray(actual);
  if (expectedIsArray && actualIsArray) {
    const length = Math.max(expected.length, actual.length);
    for (let index = 0; index < length && out.length < limit; index++) {
      if (index >= expected.length || index >= actual.length) {
        out.push({ path: `${path}[${index}]`, expected: expected[index], actual: actual[index] });
      } else {
        collectDifferences(expected[index], actual[index], `${path}[${index}]`, out, limit);
      }
    }
    return;
  }
  const expectedIsObject = expected !== null && typeof expected === "object";
  const actualIsObject = actual !== null && typeof actual === "object";
  if (expectedIsObject && actualIsObject) {
    const keys = new Set([
      ...Object.keys(expected as Record<string, unknown>),
      ...Object.keys(actual as Record<string, unknown>),
    ]);
    for (const key of keys) {
      if (out.length >= limit) return;
      collectDifferences(
        (expected as Record<string, unknown>)[key],
        (actual as Record<string, unknown>)[key],
        path ? `${path}.${key}` : key,
        out,
        limit,
      );
    }
    return;
  }
  out.push({ path, expected, actual });
}

/** Сравнивает две трассы реплея и возвращает первые различия. */
export function compareReplayTraces(
  expected: GameReplayTrace,
  actual: GameReplayTrace,
  options: ReplayTraceCompareOptions = {},
): ReplayTraceComparison {
  const limit = Math.max(1, Math.floor(options.maxDifferences ?? 20));
  const expectedComparable = normalizeComparable({
    game: expected.game,
    script: expected.script,
    steps: expected.steps,
    stoppedEarly: expected.stoppedEarly,
    frames: expected.frames,
    finalSnapshot: expected.finalSnapshot,
  });
  const actualComparable = normalizeComparable({
    game: actual.game,
    script: actual.script,
    steps: actual.steps,
    stoppedEarly: actual.stoppedEarly,
    frames: actual.frames,
    finalSnapshot: actual.finalSnapshot,
  });
  const differences: ReplayTraceDifference[] = [];
  collectDifferences(expectedComparable, actualComparable, "", differences, limit);
  const hashEqual = expected.hash === actual.hash;
  return {
    equal: differences.length === 0 && hashEqual,
    hashEqual,
    expectedHash: expected.hash,
    actualHash: actual.hash,
    differences,
  };
}

/** Бюджеты размера Remake Pack/Runtime (по умолчанию — с запасом для Dune). */
export interface RemakeSizeBudgets {
  maxPackJsonBytes: number;
  maxTotalAssetBytes: number;
  maxAssetBytes: number;
}

export const DEFAULT_REMAKE_SIZE_BUDGETS: RemakeSizeBudgets = {
  maxPackJsonBytes: 1024 * 1024,
  maxTotalAssetBytes: 8 * 1024 * 1024,
  maxAssetBytes: 4 * 1024 * 1024,
};

export type RemakeAuditAssetValue = Uint8Array | string;
export type RemakeAuditAssetStore =
  | ReadonlyMap<string, RemakeAuditAssetValue>
  | Record<string, RemakeAuditAssetValue>;

export interface RemakePackAuditAssetStat {
  path: string;
  kind: string;
  mediaType: string;
  bytes: number;
}

export interface RemakePackAuditStats {
  packJsonBytes: number;
  declaredAssetCount: number;
  presentAssetCount: number;
  missingAssets: string[];
  totalAssetBytes: number;
  largestAssetBytes: number;
  assets: RemakePackAuditAssetStat[];
}

export interface RemakePackAuditResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
  stats: RemakePackAuditStats;
  budgets: RemakeSizeBudgets;
}

const ROM_SIGNATURES = [
  "SEGA GENESIS",
  "SEGA MEGA DRIVE",
  "SEGA 32X",
  "SEGA PICO",
  "SEGA CD",
] as const;

const TEXT_LIKE_MEDIA_TYPES = new Set([
  "application/json",
  "text/plain",
  "audio/midi",
]);

const EXTERNAL_URL_PATTERN = /\b(?:https?|wss?|ftp):\/\/[^\s"'`<>)\]]+/gi;

/** Ищет внешние сетевые URL в тексте (JSON/логика/бандл). */
export function findExternalUrlReferences(text: string): string[] {
  const matches = text.match(EXTERNAL_URL_PATTERN);
  if (!matches) return [];
  return [...new Set(matches)].sort();
}

function encodeUtf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function decodeUtf8(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
}

function findAsciiSignature(bytes: Uint8Array, signature: string): boolean {
  const first = signature.charCodeAt(0);
  outer: for (let start = 0; start <= bytes.length - signature.length; start++) {
    if (bytes[start] !== first) continue;
    for (let offset = 1; offset < signature.length; offset++) {
      if (bytes[start + offset] !== signature.charCodeAt(offset)) continue outer;
    }
    return true;
  }
  return false;
}

function isMapStore(
  store: RemakeAuditAssetStore,
): store is ReadonlyMap<string, RemakeAuditAssetValue> {
  return typeof (store as ReadonlyMap<string, RemakeAuditAssetValue>).get === "function";
}

function getStoreValue(
  store: RemakeAuditAssetStore,
  path: string,
): RemakeAuditAssetValue | undefined {
  if (isMapStore(store)) return store.get(path);
  if (Object.hasOwn(store, path)) return store[path];
  return undefined;
}

function storeKeys(store: RemakeAuditAssetStore): string[] {
  if (isMapStore(store)) return [...store.keys()];
  return Object.keys(store);
}

function normalizeBudget(
  budgets: Partial<RemakeSizeBudgets> | undefined,
): RemakeSizeBudgets {
  const result = { ...DEFAULT_REMAKE_SIZE_BUDGETS, ...(budgets ?? {}) };
  for (const key of ["maxPackJsonBytes", "maxTotalAssetBytes", "maxAssetBytes"] as const) {
    const value = result[key];
    if (!Number.isFinite(value) || value <= 0) {
      throw new Error(`Remake size budget ${key} must be a positive finite number`);
    }
  }
  return result;
}

/**
 * Аудит Remake Pack и его ассетов: отсутствующие ассеты, ROM-сигнатуры,
 * внешние URL, небезопасные расширения и превышение бюджетов размера.
 */
export function auditRemakePack(
  pack: RemakePack,
  assets: RemakeAuditAssetStore,
  options: { budgets?: Partial<RemakeSizeBudgets> } = {},
): RemakePackAuditResult {
  const budgets = normalizeBudget(options.budgets);
  const errors: string[] = [];
  const warnings: string[] = [];
  const rawPack = pack as unknown as Record<string, unknown>;
  const packJson = JSON.stringify(pack);
  const packJsonBytes = encodeUtf8(packJson).length;

  if (packJsonBytes > budgets.maxPackJsonBytes) {
    errors.push(
      `pack.json is ${packJsonBytes} bytes, exceeds budget ${budgets.maxPackJsonBytes}`,
    );
  }
  if (Object.hasOwn(rawPack, "romPath") || Object.hasOwn(rawPack, "romFile")) {
    errors.push("pack contains ROM path fields (romPath/romFile)");
  }
  if (/"(?:roms[\\/]|[^"]*\.gen")|SEGA (?:GENESIS|MEGA DRIVE|32X|PICO|CD)/i.test(packJson)) {
    errors.push("pack JSON references a ROM path or ROM signature");
  }
  for (const url of findExternalUrlReferences(packJson)) {
    errors.push(`pack JSON contains external URL reference '${url}'`);
  }

  const declaredPaths = new Set(pack.assets.map((asset) => asset.path));
  for (const key of storeKeys(assets).sort()) {
    if (!declaredPaths.has(key)) {
      warnings.push(`asset store contains undeclared asset '${key}'`);
    }
  }

  const stats: RemakePackAuditStats = {
    packJsonBytes,
    declaredAssetCount: pack.assets.length,
    presentAssetCount: 0,
    missingAssets: [],
    totalAssetBytes: 0,
    largestAssetBytes: 0,
    assets: [],
  };

  for (const asset of pack.assets) {
    if (/\.(?:gen|smd|md|32x|bin)$/i.test(asset.path)) {
      errors.push(`asset '${asset.path}': ROM-like file extension is not allowed in pack`);
    }
    const value = getStoreValue(assets, asset.path);
    if (value === undefined) {
      stats.missingAssets.push(asset.path);
      errors.push(`asset '${asset.path}': missing from bundle`);
      continue;
    }
    const bytes = typeof value === "string" ? encodeUtf8(value) : value;
    stats.presentAssetCount++;
    stats.totalAssetBytes += bytes.length;
    stats.largestAssetBytes = Math.max(stats.largestAssetBytes, bytes.length);
    stats.assets.push({
      path: asset.path,
      kind: asset.kind,
      mediaType: asset.mediaType,
      bytes: bytes.length,
    });
    if (bytes.length > budgets.maxAssetBytes) {
      errors.push(
        `asset '${asset.path}': ${bytes.length} bytes exceeds per-asset budget ${budgets.maxAssetBytes}`,
      );
    }
    for (const signature of ROM_SIGNATURES) {
      if (findAsciiSignature(bytes, signature)) {
        errors.push(`asset '${asset.path}': contains ROM signature '${signature}'`);
      }
    }
    if (typeof value === "string") {
      for (const url of findExternalUrlReferences(value)) {
        errors.push(`asset '${asset.path}': contains external URL reference '${url}'`);
      }
    } else if (TEXT_LIKE_MEDIA_TYPES.has(asset.mediaType)) {
      const text = decodeUtf8(bytes);
      for (const url of findExternalUrlReferences(text)) {
        errors.push(`asset '${asset.path}': contains external URL reference '${url}'`);
      }
      for (const signature of ROM_SIGNATURES) {
        if (text.includes(signature)) {
          errors.push(`asset '${asset.path}': contains ROM signature '${signature}'`);
        }
      }
    }
  }

  if (stats.totalAssetBytes > budgets.maxTotalAssetBytes) {
    errors.push(
      `total asset size ${stats.totalAssetBytes} bytes exceeds budget ${budgets.maxTotalAssetBytes}`,
    );
  }

  return { ok: errors.length === 0, errors, warnings, stats, budgets };
}
