// Этап 13.1: разметка изменяемости в Extractor (mutability-markup v1).
// Собирает имена сущностей/функций, привязки адресов памяти (игрок/камера/HP/инвентарь/...),
// события и точки-хуки из ручного конфига/извлечённых данных, карты кода и трасс эмулятора.
// Для неразобранных игр адреса и функции выводятся детерминированно по трассам исполнения.
// Модуль детерминирован, не содержит Node-builtins и пишет только отчёт (запись — CLI).

import { makeStableId, normalizeRomAddress } from "@ai-gen-reverser/contracts/base-pack.js";
import {
  MUTABILITY_MARKUP_FORMAT,
  MUTABILITY_MARKUP_SCHEMA_VERSION,
  computeMutabilityMarkupHash,
  parseMutabilityMarkupReport,
  parseMutabilityMarkupReportJson,
  stringifyMutabilityMarkupReport,
  validateMutabilityMarkupReport,
  MutabilityMarkupValidationError,
  type MutabilityMarkupReport,
  type MutabilityMarkupDraft,
  type MutabilityMarkupValidationResult,
} from "@ai-gen-reverser/contracts/mutability-markup.js";
import { isAllowedModHookKind, MOD_HOOK_REGISTRY, type ModHookPoint } from "@ai-gen-reverser/contracts/mods.js";
import { canonicalJson, sha256Hex } from "@ai-gen-reverser/contracts/content-hash.js";
import { analyzeRomCodeMap, type CodeMapFunction, type CodeMapReport } from "./code-map.js";
import { runM68kEmulator, type EmulatorInputFrame } from "./m68k-emulator.js";
import { defaultFunctionName } from "./m68k.js";

export {
  MUTABILITY_MARKUP_FORMAT,
  MUTABILITY_MARKUP_SCHEMA_VERSION,
  MutabilityMarkupValidationError,
  computeMutabilityMarkupHash,
  parseMutabilityMarkupReport,
  parseMutabilityMarkupReportJson,
  stringifyMutabilityMarkupReport,
  validateMutabilityMarkupReport,
};
export type { MutabilityMarkupDraft, MutabilityMarkupReport, MutabilityMarkupValidationResult };

export const MUTABILITY_MARKUP_ENGINE = "ai-gen-reverser" as const;
export const MUTABILITY_MARKUP_TOOL_VERSION = "0.1.0" as const;

export const DEFAULT_MUTABILITY_ITERATIONS = 2;
export const DEFAULT_MUTABILITY_FRAMES = 4;
export const DEFAULT_MUTABILITY_SEED = 0x5eed1234;
export const DEFAULT_MUTABILITY_MAX_STEPS_PER_RUN = 120_000;
export const DEFAULT_MUTABILITY_MAX_MEMORY_RECORDS = 20_000;
export const MAX_MUTABILITY_ITERATIONS = 64;
export const MAX_MUTABILITY_FRAMES = 120;
export const MAX_MUTABILITY_MAX_STEPS_PER_RUN = 5_000_000;
export const MAX_MUTABILITY_MEMORY_RECORDS = 2_000_000;
export const DEFAULT_MUTABILITY_MAX_FUNCTIONS = 256;
export const DEFAULT_MUTABILITY_MAX_BINDINGS = 128;
export const DEFAULT_MUTABILITY_MAX_EVENTS = 64;
export const DEFAULT_MUTABILITY_MAX_HOOKS = 64;
export const MAX_MUTABILITY_LIMIT = 10_000;

const DEFAULT_CYCLES_PER_FRAME = 127_856;
const WORK_RAM_START = 0xff0000;
const WORK_RAM_END = 0xffffff;
const STACK_GUARD_BYTES = 0x800;
const MAX_TRACE_BINDING_BYTES = 64;
const ADDRESS_MASK = 0xffffff;

export type MutabilityMarkupConfidence = "high" | "medium" | "low";
export type MutabilityMarkupRegion = "ntsc" | "pal";

export interface MutabilityMarkupTraceOptions {
  iterations?: number;
  frames?: number;
  seed?: number;
  maxStepsPerRun?: number;
  region?: MutabilityMarkupRegion;
  maxMemoryRecords?: number;
}

export interface MutabilityMarkupLimits {
  maxFunctions?: number;
  maxBindings?: number;
  maxEvents?: number;
  maxHooks?: number;
}

export interface MutabilityMarkupOptions {
  /** Идентификатор игры (по умолчанию из config.id). */
  id?: string;
  /** Имя игры (по умолчанию из config.name). */
  name?: string;
  /** Ручной GameConfig (или его фрагмент): knownAddresses/logic/gameplay. */
  config?: unknown;
  /** Извлечённый gameplay.json (GameplayAsset). */
  gameplay?: unknown;
  /** `false` — без эмулятора/трасс (только конфиг и статическая карта кода). */
  trace?: boolean | MutabilityMarkupTraceOptions;
  limits?: MutabilityMarkupLimits;
}

interface NormalizedTraceConfig {
  enabled: boolean;
  iterations: number;
  frames: number;
  seed: number;
  maxStepsPerRun: number;
  region: MutabilityMarkupRegion;
  maxMemoryRecords: number;
}

interface NormalizedLimits {
  maxFunctions: number;
  maxBindings: number;
  maxEvents: number;
  maxHooks: number;
}

interface FunctionDraft {
  id: string;
  key: string;
  name: string;
  address: string;
  endAddress?: string;
  signature?: string;
  implementation: "unresolved";
  openLogicId?: string;
  description?: string;
  signatures: string[];
  source: "config" | "code" | "trace";
  confidence: MutabilityMarkupConfidence;
  evidence: string[];
}

interface EntityDraft {
  id: string;
  name?: string;
  kind: "player" | "enemy" | "neutral" | "projectile" | "item" | "world" | "other";
  gameplayType?: string;
  spriteId?: string;
  address?: string;
  sizeBytes?: number;
  fields: Array<{
    name: string;
    offset: number;
    size: number;
    type: "u8" | "i8" | "u16" | "i16" | "u32" | "i32" | "ptr" | "bytes" | "unknown";
    description?: string;
  }>;
  description?: string;
  source: "config" | "gameplay" | "code" | "trace";
  confidence: MutabilityMarkupConfidence;
  evidence: string[];
}

interface BindingDraft {
  id: string;
  name?: string;
  kind: "memory";
  role: "player" | "camera" | "hp" | "inventory" | "score" | "timer" | "input" | "state" | "other";
  address: string;
  endAddress?: string;
  sizeBytes?: number;
  access?: "read" | "write" | "read-write";
  description?: string;
  source: "config" | "gameplay" | "code" | "trace";
  confidence: MutabilityMarkupConfidence;
  evidence: string[];
}

interface EventDraft {
  id: string;
  name: string;
  kind: "input" | "frame" | "interrupt" | "entity" | "phase" | "audio" | "memory" | "other";
  source: "config" | "gameplay" | "code" | "trace";
  targetId?: string;
  address?: string;
  description?: string;
  confidence: MutabilityMarkupConfidence;
  evidence: string[];
}

interface HookDraft {
  id: string;
  name: string;
  point: string;
  kind: "before" | "after";
  targetId?: string;
  eventId?: string;
  address?: string;
  description?: string;
  source: "config" | "gameplay" | "code" | "trace";
  confidence: MutabilityMarkupConfidence;
  evidence: string[];
}

interface TraceRunSummary {
  id: string;
  frames: number;
  steps: number;
  cycles: number;
  stopReason: string;
  ramReads: number;
  ramWrites: number;
  uniqueRamAddresses: number;
  executedInstructions: number;
  truncated: boolean;
}

interface RamStats {
  address: number;
  reads: number;
  writes: number;
  maxSize: number;
  sizes: Set<number>;
  readSites: Map<number, number>;
  writeSites: Map<number, number>;
  runs: Set<number>;
}

interface RawConfigSummary {
  provided: boolean;
  id?: string;
  name?: string;
  knownAddresses: number;
  logicFunctions: number;
  logicTables: number;
  logicConstants: number;
  entryPoints: number;
  gameplayEntities: number;
  gameplayTables: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function trimEvidence(text: string): string {
  return text.length > 256 ? `${text.slice(0, 253)}...` : text;
}

function addEvidence(target: string[], ...items: string[]): void {
  for (const item of items) {
    const trimmed = trimEvidence(item);
    if (trimmed.length > 0 && !target.includes(trimmed)) target.push(trimmed);
  }
}

function hexAddress(value: number): string {
  return `0x${(value >>> 0).toString(16).toUpperCase().padStart(6, "0")}`;
}

function addressNumber(address: string): number {
  return Number.parseInt(address.slice(2), 16);
}

function parseAddress(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isInteger(value) && value >= 0 && value <= 0xffffff ? value : undefined;
  }
  if (typeof value !== "string") return undefined;
  try {
    return Number.parseInt(normalizeRomAddress(value).slice(2), 16);
  } catch {
    return undefined;
  }
}

function slugSegment(value: string, fallback: string): string {
  const cleaned = value
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^[^A-Za-z0-9]+/, "")
    .replace(/_+/g, "_");
  const base = cleaned.length > 0 ? cleaned : fallback;
  return /^[A-Za-z0-9]/.test(base) ? base : fallback;
}

function uniqueStableId(
  kind: string,
  baseValue: string,
  used: Set<string>,
): string {
  const segment = slugSegment(baseValue, "item");
  let candidate = makeStableId(kind, segment);
  let suffix = 2;
  while (used.has(candidate)) candidate = makeStableId(kind, `${segment}_${suffix++}`);
  used.add(candidate);
  return candidate;
}

function normalizeTraceOptions(raw: MutabilityMarkupOptions["trace"]): NormalizedTraceConfig {
  if (raw === false) {
    return {
      enabled: false,
      iterations: DEFAULT_MUTABILITY_ITERATIONS,
      frames: DEFAULT_MUTABILITY_FRAMES,
      seed: DEFAULT_MUTABILITY_SEED,
      maxStepsPerRun: DEFAULT_MUTABILITY_MAX_STEPS_PER_RUN,
      region: "ntsc",
      maxMemoryRecords: DEFAULT_MUTABILITY_MAX_MEMORY_RECORDS,
    };
  }
  const input = isRecord(raw) ? raw : {};
  const iterations = input.iterations ?? DEFAULT_MUTABILITY_ITERATIONS;
  const frames = input.frames ?? DEFAULT_MUTABILITY_FRAMES;
  const seed = input.seed ?? DEFAULT_MUTABILITY_SEED;
  const maxStepsPerRun = input.maxStepsPerRun ?? DEFAULT_MUTABILITY_MAX_STEPS_PER_RUN;
  const region = input.region ?? "ntsc";
  const maxMemoryRecords = input.maxMemoryRecords ?? DEFAULT_MUTABILITY_MAX_MEMORY_RECORDS;
  if (!Number.isInteger(iterations) || (iterations as number) < 1 || (iterations as number) > MAX_MUTABILITY_ITERATIONS) {
    throw new Error(`trace.iterations must be an integer in 1..${MAX_MUTABILITY_ITERATIONS}`);
  }
  if (!Number.isInteger(frames) || (frames as number) < 1 || (frames as number) > MAX_MUTABILITY_FRAMES) {
    throw new Error(`trace.frames must be an integer in 1..${MAX_MUTABILITY_FRAMES}`);
  }
  if (!Number.isInteger(seed) || (seed as number) < 0 || (seed as number) > 0xffffffff) {
    throw new Error("trace.seed must be an integer in 0..4294967295");
  }
  if (
    !Number.isInteger(maxStepsPerRun) ||
    (maxStepsPerRun as number) < 1 ||
    (maxStepsPerRun as number) > MAX_MUTABILITY_MAX_STEPS_PER_RUN
  ) {
    throw new Error(`trace.maxStepsPerRun must be an integer in 1..${MAX_MUTABILITY_MAX_STEPS_PER_RUN}`);
  }
  if (region !== "ntsc" && region !== "pal") {
    throw new Error("trace.region must be 'ntsc' or 'pal'");
  }
  if (
    !Number.isInteger(maxMemoryRecords) ||
    (maxMemoryRecords as number) < 1 ||
    (maxMemoryRecords as number) > MAX_MUTABILITY_MEMORY_RECORDS
  ) {
    throw new Error(`trace.maxMemoryRecords must be an integer in 1..${MAX_MUTABILITY_MEMORY_RECORDS}`);
  }
  return {
    enabled: true,
    iterations: iterations as number,
    frames: frames as number,
    seed: seed as number,
    maxStepsPerRun: maxStepsPerRun as number,
    region: region as MutabilityMarkupRegion,
    maxMemoryRecords: maxMemoryRecords as number,
  };
}

function normalizeLimits(raw: MutabilityMarkupLimits | undefined): NormalizedLimits {
  const source = raw ?? {};
  const check = (name: keyof MutabilityMarkupLimits, fallback: number): number => {
    const value = source[name] ?? fallback;
    if (!Number.isInteger(value) || value < 1 || value > MAX_MUTABILITY_LIMIT) {
      throw new Error(`limits.${name} must be an integer in 1..${MAX_MUTABILITY_LIMIT}`);
    }
    return value;
  };
  return {
    maxFunctions: check("maxFunctions", DEFAULT_MUTABILITY_MAX_FUNCTIONS),
    maxBindings: check("maxBindings", DEFAULT_MUTABILITY_MAX_BINDINGS),
    maxEvents: check("maxEvents", DEFAULT_MUTABILITY_MAX_EVENTS),
    maxHooks: check("maxHooks", DEFAULT_MUTABILITY_MAX_HOOKS),
  };
}

function inferRole(text: string): BindingDraft["role"] {
  if (/player|hero|avatar/i.test(text)) return "player";
  if (/camera|scroll|viewport/i.test(text)) return "camera";
  if (/\bhp\b|hitpoints?|health|damage|life/i.test(text)) return "hp";
  if (/inventory|inv\b|ammo|weapon|item/i.test(text)) return "inventory";
  if (/score|points?/i.test(text)) return "score";
  if (/timer|timeleft|countdown/i.test(text)) return "timer";
  if (/input|joystick|controller|joypad/i.test(text)) return "input";
  if (/state|status|flags?|mode/i.test(text)) return "state";
  return "other";
}

function entityKindFromFaction(faction: unknown, key: string): EntityDraft["kind"] {
  if (faction === "player") return "player";
  if (faction === "enemy") return "enemy";
  if (/projectile|bullet|missile|shot|laser/i.test(key)) return "projectile";
  if (/item|pickup|inventory|ammo|weapon/i.test(key)) return "item";
  if (/camera|world|level|map/i.test(key)) return "world";
  if (faction === "neutral") return "neutral";
  return "other";
}

function buildInputFrames(runIndex: number, frames: number, seed: number): EmulatorInputFrame[] {
  if (runIndex === 0) return Array.from({ length: frames }, () => ({ controller1: 0x7f }));
  let state = (seed ^ Math.imul(runIndex + 1, 0x9e3779b1)) >>> 0;
  const rng = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const output: EmulatorInputFrame[] = [];
  let held = 0;
  for (let frame = 0; frame < frames; frame++) {
    if (frame % 2 === 0) {
      held = 0;
      for (let bit = 0; bit < 6; bit++) {
        if (rng() < 0.22) held |= 1 << bit;
      }
    }
    output.push({ controller1: 0x7f & ~held });
  }
  return output;
}

function stackWindow(rom: Uint8Array): { start: number; end: number } | null {
  if (rom.length < 8) return null;
  const ssp = (((rom[0] << 24) | (rom[1] << 16) | (rom[2] << 8) | rom[3]) >>> 0) & ADDRESS_MASK;
  if (ssp < WORK_RAM_START || ssp > WORK_RAM_END) return null;
  return {
    start: Math.max(WORK_RAM_START, ssp - STACK_GUARD_BYTES),
    end: Math.min(WORK_RAM_END, ssp + 1),
  };
}

function normalizeConfigEntities(
  raw: unknown,
  source: "config" | "gameplay",
  entitiesById: Map<string, EntityDraft>,
  evidencePrefix: string,
  warnings: string[],
): number {
  if (!isRecord(raw)) return 0;
  let count = 0;
  for (const key of Object.keys(raw).sort()) {
    const entry = raw[key];
    if (!isRecord(entry)) {
      warnings.push(`${evidencePrefix}.${key}: expected object; skipped`);
      continue;
    }
    count++;
    const slug = slugSegment(key, "entity");
    const id = `entity:${slug}`;
    const faction = entry.faction;
    const name = typeof entry.name === "string" && entry.name.trim().length > 0 ? entry.name.trim() : key;
    const sprite = typeof entry.sprite === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(entry.sprite)
      ? entry.sprite
      : undefined;
    const evidence = [`${evidencePrefix}.${key}`];
    if (isRecord(entry.stats)) {
      for (const statKey of Object.keys(entry.stats).sort()) {
        const value = entry.stats[statKey];
        if (typeof value === "number" && Number.isFinite(value)) evidence.push(`stats:${statKey}=${value}`);
      }
    }
    const existing = entitiesById.get(id);
    if (existing) {
      if (existing.name === undefined) existing.name = name;
      if (existing.spriteId === undefined && sprite) existing.spriteId = sprite;
      addEvidence(existing.evidence, ...evidence);
      continue;
    }
    const draft: EntityDraft = {
      id,
      name,
      kind: entityKindFromFaction(faction, key),
      gameplayType: key,
      ...(sprite ? { spriteId: sprite } : {}),
      fields: [],
      source,
      confidence: "high",
      evidence,
    };
    entitiesById.set(id, draft);
  }
  return count;
}

function normalizeConfigTables(
  raw: unknown,
  source: "config" | "gameplay",
  bindings: BindingDraft[],
  usedBindingIds: Set<string>,
  evidencePrefix: string,
  warnings: string[],
): number {
  let count = 0;
  const entries: Array<{ key: string; entry: Record<string, unknown> }> = [];
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (isRecord(entry) && typeof entry.id === "string") entries.push({ key: entry.id, entry });
    }
  } else if (isRecord(raw)) {
    for (const key of Object.keys(raw).sort()) {
      const entry = raw[key];
      if (isRecord(entry)) entries.push({ key, entry });
    }
  }
  for (const { key, entry } of entries) {
    const address = parseAddress(entry.address);
    if (address === undefined) {
      warnings.push(`${evidencePrefix}.${key}: invalid address; skipped`);
      continue;
    }
    const entrySize = entry.entrySize;
    const tableCount = entry.count;
    if (
      !Number.isInteger(entrySize) ||
      (entrySize as number) < 1 ||
      (entrySize as number) > 256 ||
      !Number.isInteger(tableCount) ||
      (tableCount as number) < 1 ||
      (tableCount as number) > 4096
    ) {
      warnings.push(`${evidencePrefix}.${key}: invalid table dimensions; skipped`);
      continue;
    }
    count++;
    const total = (entrySize as number) * (tableCount as number);
    const end = address + total - 1;
    const id = uniqueStableId("memory", key, usedBindingIds);
    const binding: BindingDraft = {
      id,
      name: key,
      kind: "memory",
      role: inferRole(key),
      address: hexAddress(address),
      ...(total <= 65536 && end <= WORK_RAM_END ? { sizeBytes: total } : {}),
      ...(end <= WORK_RAM_END ? { endAddress: hexAddress(end) } : {}),
      access: "read",
      description: `Data table '${key}' (${tableCount as number} x ${entrySize as number} bytes)`,
      source,
      confidence: "high",
      evidence: [`${evidencePrefix}.${key}`],
    };
    bindings.push(binding);
  }
  return count;
}

function normalizeConfigConstants(
  raw: unknown,
  source: "config" | "gameplay",
  bindings: BindingDraft[],
  usedBindingIds: Set<string>,
  evidencePrefix: string,
  warnings: string[],
): number {
  if (!isRecord(raw)) return 0;
  let count = 0;
  for (const key of Object.keys(raw).sort()) {
    const value = raw[key];
    if (typeof value !== "number" || !Number.isInteger(value)) continue;
    if (value < WORK_RAM_START || value > WORK_RAM_END) continue;
    count++;
    const slug = slugSegment(key, "constant");
    const existing = bindings.find((binding) => binding.address === hexAddress(value));
    if (existing) {
      addEvidence(existing.evidence, `${evidencePrefix}.${key}=${hexAddress(value)}`);
      continue;
    }
    bindings.push({
      id: uniqueStableId("memory", slug, usedBindingIds),
      name: key,
      kind: "memory",
      role: inferRole(key),
      address: hexAddress(value),
      description: `Named RAM constant '${key}'`,
      source,
      confidence: "high",
      evidence: [`${evidencePrefix}.${key}=${hexAddress(value)}`],
    });
  }
  return count;
}

function functionNames(codeFn: CodeMapFunction, configText?: string): string {
  return [
    configText ?? "",
    codeFn.key,
    ...codeFn.nameCandidates.map((candidate) => candidate.name),
  ].join(" ");
}

function bestCandidate(codeFn: CodeMapFunction): { name: string; confidence: MutabilityMarkupConfidence; evidence: string[] } {
  const rank: Record<MutabilityMarkupConfidence, number> = { high: 0, medium: 1, low: 2 };
  const fallback = defaultFunctionName(codeFn.address);
  const ordered = [...codeFn.nameCandidates].sort((a, b) => {
    const aFallback = a.name === fallback ? 1 : 0;
    const bFallback = b.name === fallback ? 1 : 0;
    const genericScore = (name: string): number =>
      name === "resetEntry" ? 1 : /^(?:hblank|vblank)InterruptHandler$/.test(name) ? 2 : 0;
    return (
      rank[a.confidence] - rank[b.confidence] ||
      genericScore(a.name) - genericScore(b.name) ||
      aFallback - bFallback
    );
  });
  const chosen = ordered[0];
  if (!chosen) return { name: fallback, confidence: "low", evidence: [] };
  return {
    name: chosen.name,
    confidence: chosen.confidence,
    evidence: [
      `code-map:name:${chosen.name}:${chosen.confidence}`,
      ...chosen.evidence.slice(0, 2).map((item) => trimEvidence(`name-evidence:${item}`)),
    ],
  };
}

/**
 * Строит отчёт `mutability-markup` v1: сущности, функции, привязки адресов памяти,
 * события и точки-хуки. Ручной конфиг/gameplay имеют приоритет; для неразобранных
 * игр функции и RAM-адреса выводятся из карты кода и трасс эмулятора.
 */
export function analyzeRomMutabilityMarkup(
  romBytes: Uint8Array,
  options: MutabilityMarkupOptions = {},
): MutabilityMarkupReport {
  if (!(romBytes instanceof Uint8Array) || romBytes.length < 0x200) {
    throw new Error("ROM must be a Uint8Array of at least 0x200 bytes");
  }
  const traceConfig = normalizeTraceOptions(options.trace);
  const limits = normalizeLimits(options.limits);
  const warnings: string[] = [];
  const rom = romBytes;
  const config = isRecord(options.config) ? options.config : undefined;
  const gameplay = isRecord(options.gameplay) ? options.gameplay : undefined;

  const configSummary: RawConfigSummary = {
    provided: config !== undefined,
    ...(typeof options.id === "string" && options.id.length > 0
      ? { id: options.id }
      : typeof config?.id === "string" && config.id.length > 0
        ? { id: config.id }
        : {}),
    ...(typeof options.name === "string" && options.name.length > 0
      ? { name: options.name }
      : typeof config?.name === "string" && config.name.length > 0
        ? { name: config.name }
        : {}),
    knownAddresses: 0,
    logicFunctions: 0,
    logicTables: 0,
    logicConstants: 0,
    entryPoints: 0,
    gameplayEntities: 0,
    gameplayTables: 0,
  };

  const entitiesById = new Map<string, EntityDraft>();
  const bindings: BindingDraft[] = [];
  const usedBindingIds = new Set<string>();
  const functionsByAddress = new Map<number, FunctionDraft[]>();
  const configFunctionsByKey = new Map<string, FunctionDraft>();
  const usedFunctionIds = new Set<string>();

  interface RawEntryPoint {
    key: string;
    functionKey?: string;
    address?: number;
    description?: string;
    source: "config" | "gameplay";
    evidence: string;
  }
  const rawEntryPoints: RawEntryPoint[] = [];

  // 1. Ручной конфиг: knownAddresses, logic.functions/data, gameplay.
  if (config) {
    if (isRecord(config.knownAddresses)) {
      for (const key of Object.keys(config.knownAddresses).sort()) {
        const address = parseAddress(config.knownAddresses[key]);
        if (address === undefined) {
          warnings.push(`config.knownAddresses.${key}: invalid address; skipped`);
          continue;
        }
        configSummary.knownAddresses++;
        const slug = slugSegment(key, "address");
        const existing = bindings.find((binding) => binding.address === hexAddress(address));
        if (existing) {
          addEvidence(existing.evidence, `config:knownAddresses.${key}`);
          if (existing.role === "other" || existing.role === "state") {
            const inferred = inferRole(key);
            if (inferred !== "other" && inferred !== "state") existing.role = inferred;
          }
          continue;
        }
        bindings.push({
          id: uniqueStableId("memory", slug, usedBindingIds),
          name: key,
          kind: "memory",
          role: inferRole(key),
          address: hexAddress(address),
          description: `Named address '${key}' from game config`,
          source: "config",
          confidence: "high",
          evidence: [`config:knownAddresses.${key}`],
        });
      }
    }
    const logic = isRecord(config.logic) ? config.logic : undefined;
    if (logic && isRecord(logic.functions)) {
      const keys = Object.keys(logic.functions).sort();
      keys.forEach((key, index) => {
        const entry = (logic.functions as Record<string, unknown>)[key];
        if (!isRecord(entry)) {
          warnings.push(`config.logic.functions.${key}: expected object; skipped`);
          return;
        }
        const address = parseAddress(entry.address);
        if (address === undefined) {
          warnings.push(`config.logic.functions.${key}: invalid address; skipped`);
          return;
        }
        configSummary.logicFunctions++;
        const slug = slugSegment(key, `fn_${index}`);
        const id = uniqueStableId("function", slug, usedFunctionIds);
        const draft: FunctionDraft = {
          id,
          key: slug,
          name: key,
          address: hexAddress(address),
          implementation: "unresolved",
          signatures: [],
          source: "config",
          confidence: "high",
          evidence: [`config:logic.functions.${key}`],
        };
        if (typeof entry.description === "string" && entry.description.trim().length > 0) {
          draft.description = entry.description.trim();
        }
        const list = functionsByAddress.get(address) ?? [];
        list.push(draft);
        functionsByAddress.set(address, list);
        if (!configFunctionsByKey.has(key)) configFunctionsByKey.set(key, draft);
      });
    }
    const logicData = logic && isRecord(logic.data) ? logic.data : undefined;
    if (logicData) {
      if (isRecord(logicData.tables)) {
        configSummary.logicTables += normalizeConfigTables(
          logicData.tables,
          "config",
          bindings,
          usedBindingIds,
          "config:logic.data.tables",
          warnings,
        );
      }
      if (isRecord(logicData.constants)) {
        configSummary.logicConstants += normalizeConfigConstants(
          logicData.constants,
          "config",
          bindings,
          usedBindingIds,
          "config:logic.data.constants",
          warnings,
        );
      }
      if (isRecord(logicData.entryPoints)) {
        for (const key of Object.keys(logicData.entryPoints).sort()) {
          const entry = logicData.entryPoints[key];
          if (!isRecord(entry)) {
            warnings.push(`config.logic.data.entryPoints.${key}: expected object; skipped`);
            continue;
          }
          configSummary.entryPoints++;
          rawEntryPoints.push({
            key,
            ...(typeof entry.function === "string" && entry.function.length > 0
              ? { functionKey: entry.function }
              : {}),
            ...(parseAddress(entry.address) !== undefined ? { address: parseAddress(entry.address)! } : {}),
            ...(typeof entry.description === "string" && entry.description.length > 0
              ? { description: entry.description }
              : {}),
            source: "config",
            evidence: `config:logic.data.entryPoints.${key}`,
          });
        }
      }
    }
    const gameplayConfig = isRecord(config.gameplay) ? config.gameplay : undefined;
    if (gameplayConfig && isRecord(gameplayConfig.entities)) {
      configSummary.gameplayEntities += normalizeConfigEntities(
        gameplayConfig.entities,
        "config",
        entitiesById,
        "config:gameplay.entities",
        warnings,
      );
    }
  }

  // 2. Извлечённый gameplay.json (если передан).
  if (gameplay) {
    if (isRecord(gameplay.entities)) {
      configSummary.gameplayEntities += normalizeConfigEntities(
        gameplay.entities,
        "gameplay",
        entitiesById,
        "gameplay:entities",
        warnings,
      );
    }
    if (Array.isArray(gameplay.tables)) {
      configSummary.gameplayTables += normalizeConfigTables(
        gameplay.tables,
        "gameplay",
        bindings,
        usedBindingIds,
        "gameplay:tables",
        warnings,
      );
    }
    if (isRecord(gameplay.constants)) {
      configSummary.logicConstants += normalizeConfigConstants(
        gameplay.constants,
        "gameplay",
        bindings,
        usedBindingIds,
        "gameplay:constants",
        warnings,
      );
    }
    if (Array.isArray(gameplay.entryPoints)) {
      for (const entry of gameplay.entryPoints) {
        if (!isRecord(entry) || typeof entry.name !== "string") continue;
        configSummary.entryPoints++;
        rawEntryPoints.push({
          key: entry.name,
          ...(typeof entry.function === "string" && entry.function.length > 0
            ? { functionKey: entry.function }
            : {}),
          ...(parseAddress(entry.address) !== undefined ? { address: parseAddress(entry.address)! } : {}),
          ...(typeof entry.description === "string" && entry.description.length > 0
            ? { description: entry.description }
            : {}),
          source: "gameplay",
          evidence: `gameplay:entryPoints.${entry.name}`,
        });
      }
    }
  }

  // 3. Статическая карта кода (+ fuzz-покрытие, если трасса включена).
  const codeMap: CodeMapReport = analyzeRomCodeMap(rom, {
    fuzz: traceConfig.enabled
      ? {
          iterations: traceConfig.iterations,
          frames: traceConfig.frames,
          seed: traceConfig.seed,
          maxStepsPerRun: traceConfig.maxStepsPerRun,
          region: traceConfig.region,
        }
      : false,
  });
  const codeFunctionsByAddress = new Map<number, CodeMapFunction>();
  for (const fn of codeMap.functions) {
    if (!codeFunctionsByAddress.has(fn.address)) codeFunctionsByAddress.set(fn.address, fn);
  }
  const codeFunctionRange = [...codeMap.functions]
    .map((fn) => ({ start: fn.address, end: fn.endAddress, fn }))
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const functionAt = (address: number): CodeMapFunction | undefined => {
    let low = 0;
    let high = codeFunctionRange.length - 1;
    let found = -1;
    while (low <= high) {
      const middle = (low + high) >> 1;
      if (codeFunctionRange[middle]!.start <= address) {
        found = middle;
        low = middle + 1;
      } else {
        high = middle - 1;
      }
    }
    for (let index = found; index >= 0 && index >= found - 4; index--) {
      const range = codeFunctionRange[index]!;
      if (address >= range.start && address < range.end) return range.fn;
    }
    return undefined;
  };

  // Обогащаем функции конфига информацией карты кода (endAddress, следы трассы).
  const configFunctionTextByAddress = new Map<number, string>();
  for (const [address, drafts] of functionsByAddress) {
    const codeFn = codeFunctionsByAddress.get(address);
    for (const draft of drafts) {
      const text = `${draft.name} ${draft.description ?? ""}`;
      configFunctionTextByAddress.set(address, `${configFunctionTextByAddress.get(address) ?? ""} ${text}`);
      if (codeFn) {
        draft.endAddress = hexAddress(codeFn.endAddress);
        addEvidence(draft.evidence, `code-map:function:${codeFn.key}`);
        if (codeFn.reachedByFuzz) addEvidence(draft.evidence, "trace:fuzz-reached");
      }
    }
  }

  // 4. Семантические сигналы для событий (вход, кадр, vblank-вектор).
  interface EventSignal {
    canonId: string;
    name: string;
    kind: EventDraft["kind"];
    address: number;
    source: "config" | "gameplay" | "code" | "trace";
    confidence: MutabilityMarkupConfidence;
    evidence: string[];
    description: string;
    priority: number;
  }
  const eventSignals = new Map<string, EventSignal>();
  const addSignal = (signal: EventSignal): void => {
    const existing = eventSignals.get(signal.canonId);
    if (!existing) {
      eventSignals.set(signal.canonId, signal);
      return;
    }
    if (signal.priority < existing.priority) {
      existing.address = signal.address;
      existing.priority = signal.priority;
      existing.source = signal.source;
      existing.description = signal.description;
      if (signal.confidence === "high") existing.confidence = "high";
      else if (signal.confidence === "medium" && existing.confidence === "low") existing.confidence = "medium";
    }
    addEvidence(existing.evidence, ...signal.evidence);
  };
  const inputText = (text: string): boolean =>
    /(read.*(input|joy|controller)|(input|joy|controller).*(read|poll|scan)|joystick|joypad)/i.test(text);
  const frameWaitText = (text: string): boolean => /(wait.*vblank|vblank.*wait|wait.*frame|frame.*wait|waitForVBlank)/i.test(text);
  const frameLoopText = (text: string): boolean => /(mainLoop|gameLoop|sessionLoop|runGameSessionLoop)/i.test(text);

  for (const entry of rawEntryPoints) {
    const text = `${entry.key} ${entry.functionKey ?? ""} ${entry.description ?? ""}`;
    let address = entry.address;
    const linked = entry.functionKey ? configFunctionsByKey.get(entry.functionKey) : undefined;
    if (address === undefined && linked) address = addressNumber(linked.address);
    if (address === undefined) continue;
    const targetCode = codeFunctionsByAddress.get(address);
    const evidence = [entry.evidence, ...(entry.functionKey ? [`function:${entry.functionKey}`] : [])];
    if (inputText(text)) {
      addSignal({
        canonId: "event:input",
        name: "input",
        kind: "input",
        address,
        source: entry.source,
        confidence: "high",
        evidence,
        description: entry.description ?? "Controller input processing",
        priority: 1,
      });
      if (targetCode?.reachedByFuzz) {
        const existing = eventSignals.get("event:input");
        if (existing) addEvidence(existing.evidence, "trace:fuzz-reached");
      }
    } else if (frameWaitText(text)) {
      addSignal({
        canonId: "event:frame",
        name: "frame",
        kind: "frame",
        address,
        source: entry.source,
        confidence: "high",
        evidence,
        description: entry.description ?? "Frame/VBlank wait",
        priority: 2,
      });
    } else if (frameLoopText(text)) {
      addSignal({
        canonId: "event:frame-loop",
        name: "frame-loop",
        kind: "frame",
        address,
        source: entry.source,
        confidence: "medium",
        evidence,
        description: entry.description ?? "Game frame/session loop",
        priority: 3,
      });
    } else {
      const slug = slugSegment(entry.key, "entry");
      const kind: EventDraft["kind"] = /audio|sound|music|sfx/i.test(text)
        ? "audio"
        : /entity|spawn|damage|kill|death/i.test(text)
          ? "entity"
          : /phase|level|scene|mission|state/i.test(text)
            ? "phase"
            : /interrupt|irq/i.test(text)
              ? "interrupt"
              : "other";
      addSignal({
        canonId: `event:${slug}`,
        name: slug,
        kind,
        address,
        source: entry.source,
        confidence: "medium",
        evidence,
        description: entry.description ?? `Entry point '${entry.key}'`,
        priority: 10,
      });
    }
  }

  for (const [address, drafts] of functionsByAddress) {
    for (const draft of drafts) {
      if (inputText(`${draft.name} ${draft.description ?? ""}`)) {
        addSignal({
          canonId: "event:input",
          name: "input",
          kind: "input",
          address,
          source: "config",
          confidence: "high",
          evidence: [`config:logic.functions.${draft.name}`],
          description: draft.description ?? "Controller input processing",
          priority: 2,
        });
      }
      if (frameWaitText(`${draft.name} ${draft.description ?? ""}`)) {
        addSignal({
          canonId: "event:frame",
          name: "frame",
          kind: "frame",
          address,
          source: "config",
          confidence: "high",
          evidence: [`config:logic.functions.${draft.name}`],
          description: draft.description ?? "Frame/VBlank wait",
          priority: 2,
        });
      } else if (frameLoopText(`${draft.name} ${draft.description ?? ""}`)) {
        addSignal({
          canonId: "event:frame-loop",
          name: "frame-loop",
          kind: "frame",
          address,
          source: "config",
          confidence: "medium",
          evidence: [`config:logic.functions.${draft.name}`],
          description: draft.description ?? "Game frame/session loop",
          priority: 3,
        });
      }
    }
  }

  for (const fn of codeMap.functions) {
    if (functionsByAddress.has(fn.address)) continue;
    const names = fn.nameCandidates.map((candidate) => candidate.name).join(" ");
    if (!names) continue;
    const source: "code" | "trace" = fn.reachedByFuzz ? "trace" : "code";
    const baseEvidence = [`code-map:function:${fn.key}`];
    if (fn.reachedByFuzz) baseEvidence.push("trace:fuzz-reached");
    const named = fn.nameCandidates.find((candidate) => candidate.name !== defaultFunctionName(fn.address));
    if (inputText(`${names} ${fn.key}`)) {
      addSignal({
        canonId: "event:input",
        name: "input",
        kind: "input",
        address: fn.address,
        source,
        confidence: fn.nameCandidates.some(
          (candidate) => candidate.name === "readControllerInput" && candidate.confidence === "high",
        )
          ? "high"
          : "medium",
        evidence: [
          ...baseEvidence,
          ...fn.nameCandidates
            .filter((candidate) => inputText(candidate.name))
            .map((candidate) => `code-map:name:${candidate.name}:${candidate.confidence}`),
        ],
        description: "Controller input processing (code-map candidate)",
        priority: named ? 3 : 4,
      });
    }
    if (frameWaitText(`${names} ${fn.key}`)) {
      addSignal({
        canonId: "event:frame",
        name: "frame",
        kind: "frame",
        address: fn.address,
        source,
        confidence: fn.nameCandidates.some((candidate) => candidate.name === "waitForVBlank" && candidate.confidence === "high")
          ? "high"
          : "medium",
        evidence: [
          ...baseEvidence,
          ...fn.nameCandidates
            .filter((candidate) => frameWaitText(candidate.name))
            .map((candidate) => `code-map:name:${candidate.name}:${candidate.confidence}`),
        ],
        description: "Frame/VBlank wait (code-map candidate)",
        priority: 3,
      });
    } else if (frameLoopText(`${names} ${fn.key}`)) {
      addSignal({
        canonId: "event:frame-loop",
        name: "frame-loop",
        kind: "frame",
        address: fn.address,
        source,
        confidence: "medium",
        evidence: [
          ...baseEvidence,
          ...fn.nameCandidates
            .filter((candidate) => frameLoopText(candidate.name))
            .map((candidate) => `code-map:name:${candidate.name}:${candidate.confidence}`),
        ],
        description: "Game frame/session loop (code-map candidate)",
        priority: 4,
      });
    }
  }

  // Косвенный сигнал ввода: ссылки кода на порты контроллеров.
  for (const ref of codeMap.dataReferences) {
    if (ref.portName === undefined || !/^controller\dData$/.test(ref.portName)) continue;
    const fn = codeMap.functions.find((entry) => entry.key === ref.functionKey);
    if (!fn) continue;
    addSignal({
      canonId: "event:input",
      name: "input",
      kind: "input",
      address: fn.address,
      source: fn.reachedByFuzz ? "trace" : "code",
      confidence: "high",
      evidence: [`code-map:dataRef:${ref.portName}`, `code-map:function:${fn.key}`],
      description: "Controller input processing (controller port access)",
      priority: 3,
    });
  }

  // VBlank-вектор (30 / interruptLevel6) и, при явном имени, HBlank.
  const vblankVector = codeMap.vectors.find((vector) => vector.index === 30 && vector.isCodeTarget);
  if (vblankVector) {
    const fn = functionAt(vblankVector.address);
    if (fn) {
      addSignal({
        canonId: "event:vblank",
        name: "vblank",
        kind: "interrupt",
        address: vblankVector.address,
        source: fn.reachedByFuzz ? "trace" : "code",
        confidence: "high",
        evidence: [`code-map:vector:30:${vblankVector.name}`, `code-map:function:${fn.key}`],
        description: "VBlank interrupt handler (vector 30)",
        priority: 2,
      });
    }
  }

  // 5. Выбор функций разметки (конфиг + события + именованные/покрытые трассой).
  const selectedByAddress = new Map<number, FunctionDraft[]>();
  for (const [address, drafts] of functionsByAddress) selectedByAddress.set(address, [...drafts]);
  const selectedFunctionIds = new Set<string>();
  const selectedFunctionKeys = new Set<string>();
  for (const drafts of selectedByAddress.values()) {
    for (const draft of drafts) {
      selectedFunctionIds.add(draft.id);
      selectedFunctionKeys.add(draft.key);
    }
  }
  const requiredAddresses = new Set<number>();
  for (const signal of eventSignals.values()) requiredAddresses.add(signal.address);

  const extraCodeFunctions: FunctionDraft[] = [];
  const codeExtraAddresses = new Set<number>();
  const rankedCodeFunctions = [...codeMap.functions].sort((a, b) => {
    const aRequired = requiredAddresses.has(a.address) || configFunctionsByKey.has(defaultFunctionName(a.address)) ? 0 : 1;
    const bRequired = requiredAddresses.has(b.address) ? 0 : 1;
    return aRequired - bRequired || a.address - b.address;
  });
  for (const fn of rankedCodeFunctions) {
    if (selectedByAddress.has(fn.address)) continue;
    const isRequired = requiredAddresses.has(fn.address);
    const fallback = defaultFunctionName(fn.address);
    const hasNamed = fn.nameCandidates.some(
      (candidate) => candidate.name !== fallback || candidate.confidence !== "low",
    );
    if (!isRequired && !fn.reachedByFuzz && !hasNamed) continue;
    if (codeExtraAddresses.has(fn.address)) continue;
    codeExtraAddresses.add(fn.address);
    const candidate = bestCandidate(fn);
    const id = uniqueStableId("function", hexAddress(fn.address), selectedFunctionIds);
    const keyBase = slugSegment(fn.key, `sub_${fn.address.toString(16)}`);
    let key = keyBase;
    let suffix = 2;
    while (selectedFunctionKeys.has(key)) key = `${keyBase}_${suffix++}`;
    selectedFunctionKeys.add(key);
    let confidence: MutabilityMarkupConfidence = candidate.confidence;
    if (fn.reachedByFuzz && confidence === "low") confidence = "medium";
    if (isRequired && confidence === "low") confidence = "medium";
    const evidence = [`code-map:function:${fn.key}`, `code-map:entry:${fn.entrySources.join("+")}`];
    addEvidence(evidence, ...candidate.evidence);
    if (fn.reachedByFuzz) addEvidence(evidence, "trace:fuzz-reached");
    const draft: FunctionDraft = {
      id,
      key,
      name: candidate.name,
      address: hexAddress(fn.address),
      endAddress: hexAddress(fn.endAddress),
      implementation: "unresolved",
      signatures: [],
      source: fn.reachedByFuzz ? "trace" : "code",
      confidence,
      evidence,
    };
    extraCodeFunctions.push(draft);
  }
  const essentialCount =
    [...selectedByAddress.values()].reduce((sum, list) => sum + list.length, 0) +
    extraCodeFunctions.filter((fn) => requiredAddresses.has(addressNumber(fn.address))).length;
  let extraBudget = Math.max(0, limits.maxFunctions - [...selectedByAddress.values()].reduce((sum, list) => sum + list.length, 0));
  if (essentialCount > limits.maxFunctions) {
    warnings.push(
      `mutability-markup: essential functions (${essentialCount}) exceed limits.maxFunctions (${limits.maxFunctions})`,
    );
    extraBudget = Math.max(extraBudget, extraCodeFunctions.filter((fn) => requiredAddresses.has(addressNumber(fn.address))).length);
  }
  const requiredExtra = extraCodeFunctions.filter((fn) => requiredAddresses.has(addressNumber(fn.address)));
  const optionalExtra = extraCodeFunctions
    .filter((fn) => !requiredAddresses.has(addressNumber(fn.address)))
    .sort((a, b) => addressNumber(a.address) - addressNumber(b.address) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const allowedOptional = Math.max(0, extraBudget - requiredExtra.length);
  if (optionalExtra.length > allowedOptional) {
    warnings.push(
      `mutability-markup: function limit reached (${limits.maxFunctions}); ${optionalExtra.length - allowedOptional} code-map function(s) skipped`,
    );
  }
  for (const fn of [...requiredExtra, ...optionalExtra.slice(0, allowedOptional)]) {
    const list = selectedByAddress.get(addressNumber(fn.address)) ?? [];
    list.push(fn);
    selectedByAddress.set(addressNumber(fn.address), list);
  }

  const functions: FunctionDraft[] = [];
  for (const address of [...selectedByAddress.keys()].sort((a, b) => a - b)) {
    for (const fn of selectedByAddress.get(address)!) functions.push(fn);
  }
  functions.sort(
    (a, b) =>
      addressNumber(a.address) - addressNumber(b.address) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  const functionTextByAddress = new Map<number, string>();
  for (const fn of functions) {
    const address = addressNumber(fn.address);
    const text = `${fn.name} ${fn.description ?? ""}`;
    functionTextByAddress.set(address, `${functionTextByAddress.get(address) ?? ""} ${text}`);
  }
  for (const [address, text] of configFunctionTextByAddress) {
    functionTextByAddress.set(address, `${functionTextByAddress.get(address) ?? ""} ${text}`);
  }
  const functionIdByAddress = new Map<number, string>();
  const functionIdByKey = new Map<string, string>();
  for (const fn of functions) {
    const address = addressNumber(fn.address);
    if (!functionIdByAddress.has(address)) functionIdByAddress.set(address, fn.id);
    if (!functionIdByKey.has(fn.key)) functionIdByKey.set(fn.key, fn.id);
  }
  for (const [key, draft] of configFunctionsByKey) {
    if (!functionIdByKey.has(key)) functionIdByKey.set(key, draft.id);
  }

  // 6. Трасса памяти RAM: чтения/записи с сайтами инструкций.
  const traceRuns: TraceRunSummary[] = [];
  const ramStats = new Map<number, RamStats>();
  let totalRamReads = 0;
  let totalRamWrites = 0;
  const ramWindow = stackWindow(rom);
  if (traceConfig.enabled) {
    for (let runIndex = 0; runIndex < traceConfig.iterations; runIndex++) {
      const inputFrames = buildInputFrames(runIndex, traceConfig.frames, traceConfig.seed);
      const result = runM68kEmulator(rom, {
        maxFrames: traceConfig.frames,
        maxSteps: traceConfig.maxStepsPerRun,
        cyclesPerFrame: DEFAULT_CYCLES_PER_FRAME,
        vdpRegion: traceConfig.region,
        exceptionMode: "vector",
        traceLimit: 0,
        maxRecordedWrites: 0,
        inputFrames,
        collectCodeCoverage: true,
        memoryTrace: {
          addressRanges: [{ start: WORK_RAM_START, end: WORK_RAM_END + 1 }],
          includeReads: true,
          includeWrites: true,
          includeInstructionAddress: true,
          maxRecords: traceConfig.maxMemoryRecords,
        },
      });
      const runId = runIndex === 0 ? "idle" : `fuzz-${runIndex}`;
      let reads = 0;
      let writes = 0;
      let unique = new Set<number>();
      for (const entry of result.memoryTrace) {
        const address = entry.address & ADDRESS_MASK;
        if (address < WORK_RAM_START || address > WORK_RAM_END) continue;
        if (ramWindow && address >= ramWindow.start && address < ramWindow.end) continue;
        if (entry.kind === "read") reads++;
        else writes++;
        unique.add(address);
        let stats = ramStats.get(address);
        if (!stats) {
          stats = {
            address,
            reads: 0,
            writes: 0,
            maxSize: 0,
            sizes: new Set(),
            readSites: new Map(),
            writeSites: new Map(),
            runs: new Set(),
          };
          ramStats.set(address, stats);
        }
        if (entry.kind === "read") stats.reads++;
        else stats.writes++;
        stats.maxSize = Math.max(stats.maxSize, entry.size);
        stats.sizes.add(entry.size);
        stats.runs.add(runIndex);
        if (entry.instructionAddress !== undefined) {
          const site = entry.instructionAddress & ADDRESS_MASK;
          const sites = entry.kind === "read" ? stats.readSites : stats.writeSites;
          sites.set(site, (sites.get(site) ?? 0) + 1);
        }
      }
      totalRamReads += reads;
      totalRamWrites += writes;
      traceRuns.push({
        id: runId,
        frames: result.frames,
        steps: result.steps,
        cycles: result.cycles,
        stopReason: result.stopReason,
        ramReads: reads,
        ramWrites: writes,
        uniqueRamAddresses: unique.size,
        executedInstructions: result.codeCoverage?.uniqueInstructions ?? 0,
        truncated: result.memoryTraceTruncated,
      });
      if (result.memoryTraceTruncated) {
        warnings.push(
          `trace ${runId}: memory trace truncated at ${traceConfig.maxMemoryRecords} record(s); RAM bindings may be incomplete`,
        );
      }
    }
  }
  const uniqueRamAddresses = ramStats.size;

  // Кластеризация RAM-адресов (соседние байты/поля объединяются).
  interface RamCluster {
    start: number;
    end: number;
    stats: RamStats[];
  }
  const clusters: RamCluster[] = [];
  const sortedRamAddresses = [...ramStats.keys()].sort((a, b) => a - b);
  for (const address of sortedRamAddresses) {
    const stats = ramStats.get(address)!;
    const spanEnd = address + Math.max(1, stats.maxSize);
    const last = clusters[clusters.length - 1];
    if (last && address <= last.end && spanEnd - last.start <= MAX_TRACE_BINDING_BYTES) {
      last.end = Math.max(last.end, spanEnd);
      last.stats.push(stats);
    } else {
      clusters.push({ start: address, end: spanEnd, stats: [stats] });
    }
  }

  const traceBindingDrafts: Array<{
    start: number;
    end: number;
    reads: number;
    writes: number;
    runs: number;
    sites: number;
    siteFunctions: string[];
    address: string;
    access: "read" | "write" | "read-write";
    role: BindingDraft["role"];
    confidence: MutabilityMarkupConfidence;
    evidence: string[];
    sizeBytes: number;
  }> = [];
  for (const cluster of clusters) {
    let reads = 0;
    let writes = 0;
    const runs = new Set<number>();
    const siteFunctions = new Set<string>();
    const sitePcs = new Set<number>();
    for (const stats of cluster.stats) {
      reads += stats.reads;
      writes += stats.writes;
      for (const run of stats.runs) runs.add(run);
      for (const site of [...stats.readSites.keys(), ...stats.writeSites.keys()]) {
        sitePcs.add(site);
        const fn = functionAt(site);
        if (fn) siteFunctions.add(fn.key);
      }
    }
    const sizeBytes = cluster.end - cluster.start;
    const address = hexAddress(cluster.start);
    const endAddress = hexAddress(cluster.end - 1);
    const access: BindingDraft["access"] =
      reads > 0 && writes > 0 ? "read-write" : writes > 0 ? "write" : "read";
    const evidence: string[] = [`trace:ram:${address}..${endAddress}`];
    if (writes > 0) evidence.push(`trace:writes=${writes}`);
    if (reads > 0) evidence.push(`trace:reads=${reads}`);
    evidence.push(`trace:runs=${runs.size}`);
    evidence.push(`trace:sites=${sitePcs.size}`);
    const functionKeys = [...siteFunctions].sort();
    if (functionKeys.length > 0) evidence.push(`trace:functions=${functionKeys.slice(0, 4).join(",")}`);
    let role: BindingDraft["role"] = "state";
    for (const fnKey of functionKeys) {
      const codeFn = codeMap.functions.find((fn) => fn.key === fnKey);
      const text = [
        fnKey,
        codeFn ? functionTextByAddress.get(codeFn.address) ?? "" : "",
      ].join(" ");
      const inferred = inferRole(text);
      if (inferred !== "other" && inferred !== "state") {
        role = inferred;
        break;
      }
    }
    const confidence: MutabilityMarkupConfidence =
      runs.size >= 2 && reads > 0 && writes > 0 ? "high" : "medium";
    traceBindingDrafts.push({
      start: cluster.start,
      end: cluster.end,
      reads,
      writes,
      runs: runs.size,
      sites: sitePcs.size,
      siteFunctions: functionKeys,
      address,
      access,
      role,
      confidence,
      evidence,
      sizeBytes,
    });
  }

  // Слияние трассовых кластеров с конфиговыми привязками памяти.
  const consumedClusters = new Set<number>();
  for (const binding of bindings) {
    if (binding.kind !== "memory" || binding.address === undefined) continue;
    const start = addressNumber(binding.address);
    const end = binding.endAddress !== undefined ? addressNumber(binding.endAddress) + 1 : start + 1;
    for (let index = 0; index < traceBindingDrafts.length; index++) {
      const cluster = traceBindingDrafts[index]!;
      if (cluster.end <= start || cluster.start >= end) continue;
      consumedClusters.add(index);
      addEvidence(binding.evidence, ...cluster.evidence);
      if (binding.access === undefined) binding.access = cluster.access;
      if (binding.role === "other" || binding.role === "state") {
        if (cluster.role !== "state" && cluster.role !== "other") binding.role = cluster.role;
      }
      if (binding.sizeBytes === undefined && cluster.sizeBytes <= 65536) binding.sizeBytes = cluster.sizeBytes;
      if (binding.endAddress === undefined && cluster.end > start && cluster.end - 1 <= WORK_RAM_END) {
        binding.endAddress = hexAddress(cluster.end - 1);
      }
    }
  }
  const remainingClusters = traceBindingDrafts
    .filter((_, index) => !consumedClusters.has(index))
    .sort(
      (a, b) =>
        b.writes + b.reads - (a.writes + a.reads) ||
        b.runs - a.runs ||
        a.start - b.start,
    );
  const availableTraceBindings = Math.max(0, limits.maxBindings - bindings.length);
  if (remainingClusters.length > availableTraceBindings) {
    warnings.push(
      `mutability-markup: memory binding limit reached (${limits.maxBindings}); ${remainingClusters.length - availableTraceBindings} RAM cluster(s) skipped`,
    );
  }
  for (const cluster of remainingClusters.slice(0, availableTraceBindings)) {
    const id = uniqueStableId("memory", cluster.address, usedBindingIds);
    bindings.push({
      id,
      name: `ram_${cluster.address}`,
      kind: "memory",
      role: cluster.role,
      address: cluster.address,
      endAddress: hexAddress(cluster.end - 1),
      ...(cluster.sizeBytes <= 65536 ? { sizeBytes: cluster.sizeBytes } : {}),
      access: cluster.access,
      description: `Work RAM region ${cluster.address}..${hexAddress(cluster.end - 1)} (trace-derived)`,
      source: "trace",
      confidence: cluster.confidence,
      evidence: cluster.evidence,
    });
  }
  bindings.sort(
    (a, b) =>
      addressNumber(a.address) - addressNumber(b.address) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );

  // 7. События из сигналов.
  const events: EventDraft[] = [];
  const signalList = [...eventSignals.values()].sort(
    (a, b) =>
      a.priority - b.priority ||
      (a.canonId < b.canonId ? -1 : a.canonId > b.canonId ? 1 : 0),
  );
  const droppedEventIds: string[] = [];
  for (const signal of signalList) {
    if (events.length >= limits.maxEvents) {
      droppedEventIds.push(signal.canonId);
      continue;
    }
    const targetId = functionIdByAddress.get(signal.address);
    if (targetId === undefined) continue;
    const evidence = [...signal.evidence];
    if (signal.source === "trace") addEvidence(evidence, `trace:function:${hexAddress(signal.address)}`);
    events.push({
      id: signal.canonId,
      name: signal.name,
      kind: signal.kind,
      source: signal.source,
      targetId,
      address: hexAddress(signal.address),
      description: signal.description,
      confidence: signal.confidence,
      evidence,
    });
  }
  if (droppedEventIds.length > 0) {
    warnings.push(
      `mutability-markup: event limit reached (${limits.maxEvents}); skipped ${droppedEventIds.join(", ")}`,
    );
  }
  events.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  // 8. Точки-хуки из реестра SDK для найденных событий/сущностей.
  const hooksById = new Map<string, HookDraft>();
  const pointToName = (point: string): string =>
    point
      .split(":")
      .map((part, index) => {
        const cleaned = part
          .replace(/[^A-Za-z0-9]+(.)?/g, (_, ch: string | undefined) => (ch ? ch.toUpperCase() : ""))
          .replace(/^[A-Z]/, (ch) => ch.toLowerCase());
        if (index === 0) return cleaned;
        return cleaned.length > 0 ? `${cleaned[0]!.toUpperCase()}${cleaned.slice(1)}` : cleaned;
      })
      .join("");
  const addHook = (
    point: ModHookPoint,
    options: {
      targetId?: string;
      eventId?: string;
      address?: string;
      source: "config" | "gameplay" | "code" | "trace";
      confidence: MutabilityMarkupConfidence;
      evidence: string[];
    },
  ): void => {
    const kind = MOD_HOOK_REGISTRY[point].kinds[0];
    if (kind === undefined || !isAllowedModHookKind(point, kind)) return;
    const id = `hook:${point.replace(/:/g, "-")}`;
    if (hooksById.has(id)) return;
    const name = pointToName(point);
    const evidence = [`mod-hook-registry:${point}`, ...options.evidence];
    hooksById.set(id, {
      id,
      name,
      point,
      kind,
      ...(options.targetId !== undefined ? { targetId: options.targetId } : {}),
      ...(options.eventId !== undefined ? { eventId: options.eventId } : {}),
      ...(options.address !== undefined ? { address: options.address } : {}),
      description: MOD_HOOK_REGISTRY[point].description,
      source: options.source,
      confidence: options.confidence,
      evidence: [...new Set(evidence.map(trimEvidence))],
    });
  };
  const inputEvent = events.find((event) => event.id === "event:input");
  if (inputEvent) {
    addHook("input:before", {
      targetId: inputEvent.targetId,
      eventId: inputEvent.id,
      address: inputEvent.address,
      source: inputEvent.source,
      confidence: inputEvent.confidence,
      evidence: inputEvent.evidence,
    });
  }
  const frameEvent =
    events.find((event) => event.id === "event:frame-loop") ??
    events.find((event) => event.id === "event:frame") ??
    events.find((event) => event.id === "event:vblank");
  if (frameEvent) {
    for (const point of ["frame:before", "frame:after"] as const) {
      addHook(point, {
        targetId: frameEvent.targetId,
        eventId: frameEvent.id,
        address: frameEvent.address,
        source: frameEvent.source,
        confidence: frameEvent.confidence,
        evidence: frameEvent.evidence,
      });
    }
  }
  for (const event of events) {
    if (event.kind === "phase") {
      addHook("phase:enter", {
        targetId: event.targetId,
        eventId: event.id,
        address: event.address,
        source: event.source,
        confidence: event.confidence,
        evidence: event.evidence,
      });
    }
  }
  for (const event of events) {
    if (event.kind === "entity") {
      const points: ModHookPoint[] = ["entity:spawn", "entity:damage:before", "entity:damage:after", "entity:defeated"];
      for (const point of points) {
        addHook(point, {
          targetId: event.targetId,
          eventId: event.id,
          address: event.address,
          source: event.source,
          confidence: event.confidence,
          evidence: event.evidence,
        });
      }
    }
  }
  if (entitiesById.size > 0) {
    const sortedEntities = [...entitiesById.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const targetEntity = sortedEntities.find((entity) => entity.kind === "player") ?? sortedEntities[0]!;
    const entityEvidence = sortedEntities.flatMap((entity) => entity.evidence.slice(0, 1)).slice(0, 4);
    const source = sortedEntities.some((entity) => entity.source === "config") ? "config" : "gameplay";
    const points: ModHookPoint[] = ["entity:spawn", "entity:damage:before", "entity:damage:after", "entity:defeated"];
    for (const point of points) {
      addHook(point, {
        targetId: targetEntity.id,
        source,
        confidence: "medium",
        evidence: ["markup:entities", ...entityEvidence],
      });
    }
  }
  const hookPriority = (hook: HookDraft): number => {
    if (hook.point === "input:before") return 1;
    if (hook.point === "frame:before") return 2;
    if (hook.point === "frame:after") return 3;
    if (hook.point.startsWith("entity:")) return 4;
    if (hook.point === "phase:enter") return 5;
    return 6;
  };
  let hooks = [...hooksById.values()].sort(
    (a, b) => hookPriority(a) - hookPriority(b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  if (hooks.length > limits.maxHooks) {
    const skipped = hooks.length - limits.maxHooks;
    warnings.push(`mutability-markup: hook limit reached (${limits.maxHooks}); ${skipped} hook(s) skipped`);
    hooks = hooks.slice(0, limits.maxHooks);
  }
  hooks.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const entities = [...entitiesById.values()].sort((a, b) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  );
  const namedFunctionCount = functions.filter((fn) => !/^sub_/i.test(fn.name)).length;
  const traceReachedFunctions = functions.filter((fn) => fn.source === "trace").length;
  const memoryBindings = bindings.filter((binding) => binding.kind === "memory").length;
  const truncatedTraceRuns = traceRuns.filter((run) => run.truncated).length;
  const configured =
    configSummary.knownAddresses > 0 ||
    configSummary.logicFunctions > 0 ||
    configSummary.logicTables > 0 ||
    configSummary.logicConstants > 0 ||
    configSummary.entryPoints > 0 ||
    configSummary.gameplayEntities > 0 ||
    configSummary.gameplayTables > 0 ||
    (gameplay !== undefined &&
      (isRecord(gameplay.entities) ||
        Array.isArray(gameplay.tables) ||
        isRecord(gameplay.constants) ||
        Array.isArray(gameplay.entryPoints)));
  const mode: MutabilityMarkupReport["mode"] =
    configured && traceConfig.enabled
      ? "mixed"
      : configured
        ? "configured"
        : traceConfig.enabled
          ? "trace"
          : "static";

  const rawReport = {
    schemaVersion: MUTABILITY_MARKUP_SCHEMA_VERSION,
    format: MUTABILITY_MARKUP_FORMAT,
    source: { engine: MUTABILITY_MARKUP_ENGINE, version: MUTABILITY_MARKUP_TOOL_VERSION },
    ...(configSummary.id !== undefined ? { game: configSummary.id } : {}),
    rom: { size: rom.length, sha256: sha256Hex(rom) },
    mode,
    config: { trace: traceConfig, limits },
    markup: {
      entities,
      functions,
      bindings,
      hooks,
      events,
    },
    sources: {
      config: configSummary,
      codeMap: {
        enabled: true,
        functionCount: codeMap.functions.length,
        namedFunctionCount: codeMap.functions.filter(
          (fn) =>
            fn.nameCandidates.length > 0 &&
            fn.nameCandidates.some((candidate) => candidate.name !== defaultFunctionName(fn.address)),
        ).length,
        traceReachedFunctionCount: codeMap.functions.filter((fn) => fn.reachedByFuzz).length,
      },
      trace: {
        enabled: traceConfig.enabled,
        iterations: traceConfig.iterations,
        frames: traceConfig.frames,
        seed: traceConfig.seed,
        maxStepsPerRun: traceConfig.maxStepsPerRun,
        region: traceConfig.region,
        maxMemoryRecords: traceConfig.maxMemoryRecords,
        runs: traceRuns,
        ramReads: totalRamReads,
        ramWrites: totalRamWrites,
        uniqueRamAddresses,
        truncatedRuns: truncatedTraceRuns,
      },
    },
    summary: {
      entities: entities.length,
      functions: functions.length,
      namedFunctions: namedFunctionCount,
      traceReachedFunctions,
      bindings: bindings.length,
      memoryBindings,
      events: events.length,
      hooks: hooks.length,
      traceMemoryAddresses: uniqueRamAddresses,
      truncatedTraceRuns,
    },
    warnings,
  };
  return parseMutabilityMarkupReport(rawReport);
}

/** Экспорт для проверки детерминированности/каноничности вне разбора. */
export function computeMutabilityMarkupReportContentHash(report: MutabilityMarkupReport): string {
  return sha256Hex(canonicalJson(report));
}

/** Преобразует отчёт в черновик разметки Base Pack (без contentHash). */
export function mutabilityMarkupDraft(report: MutabilityMarkupReport): MutabilityMarkupDraft {
  return report.markup;
}
