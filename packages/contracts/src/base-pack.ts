// Этап 8.2: контракт Base Pack v2 — неизменяемая база для Studio/Builder/Runtime.
// Модуль браузерно-безопасен (только zod + чистый TS): стабильные ID, contentHash,
// ассеты, точное ядро, открытая логика, разметка, эталонные трассы и паспорт качества.

import { z } from "zod";
import {
  parseRemakePack,
  remakeAssetSchema,
  remakePackSchema,
  type RemakeAsset,
  type RemakePack,
} from "./remake-pack.js";
import {
  CONTENT_HASH_PATTERN,
  computeContentHash,
  computeElementContentHash,
} from "./content-hash.js";
import { functionContractSchema } from "./function-contracts.js";
import {
  OPEN_LOGIC_MAX_SCENARIOS,
  openLogicScenarioConfigSchema,
} from "./open-logic.js";

export const BASE_PACK_SCHEMA_VERSION = 2 as const;

const identifierSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "must contain only letters, digits, '.', '_' or '-'");

/** Стабильный ID вида `<kind>:<value>` (например `rom:0x000EC0`, `scene:title`, `asset:level:abcd`). */
export const STABLE_ID_PATTERN = /^[a-z][a-z0-9-]*(?::[A-Za-z0-9][A-Za-z0-9._-]*)+$/;

export const stableIdSchema = z
  .string()
  .min(3)
  .max(192)
  .regex(STABLE_ID_PATTERN, "expected stable id '<kind>:<value>'");

const contentHashSchema = z
  .string()
  .regex(CONTENT_HASH_PATTERN, "expected lowercase hex sha256 contentHash");

const assetPathSchema = z
  .string()
  .min(1)
  .max(512)
  .refine((value) => isSafeAssetPath(value), "must be a safe relative POSIX asset path");

const hexAddressSchema = z
  .string()
  .regex(/^0x[0-9a-fA-F]{1,8}$/, "expected hex address like 0x000200");

export interface ParsedStableId {
  kind: string;
  value: string;
}

export function isStableId(value: unknown): value is string {
  return typeof value === "string" && STABLE_ID_PATTERN.test(value);
}

export function parseStableId(id: string): ParsedStableId | null {
  if (!isStableId(id)) return null;
  const separator = id.indexOf(":");
  return { kind: id.slice(0, separator), value: id.slice(separator + 1) };
}

/** Создаёт стабильный ID из kind и сегментов значения (значение может содержать ':'). */
export function makeStableId(kind: string, ...parts: string[]): string {
  if (!/^[a-z][a-z0-9-]*$/.test(kind)) {
    throw new Error(`Invalid stable id kind '${kind}'`);
  }
  if (parts.length === 0) throw new Error("Stable id requires at least one value segment");
  for (const part of parts) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(part)) {
      throw new Error(`Invalid stable id segment '${part}'`);
    }
  }
  const id = `${kind}:${parts.join(":")}`;
  if (!isStableId(id)) throw new Error(`Invalid stable id '${id}'`);
  return id;
}

/** Нормализует 24-битный адрес ROM/RAM к каноническому `0xXXXXXX`. */
export function normalizeRomAddress(address: string | number): string {
  let value: number;
  if (typeof address === "number") {
    value = address;
  } else if (/^0x[0-9a-fA-F]{1,8}$/.test(address)) {
    value = Number.parseInt(address.slice(2), 16);
  } else if (/^\d+$/.test(address)) {
    value = Number(address);
  } else {
    throw new Error(`Invalid address '${String(address)}'`);
  }
  if (!Number.isInteger(value) || value < 0 || value > 0xffffff) {
    throw new Error(`Address '${String(address)}' must be an integer in 0..0xFFFFFF`);
  }
  return `0x${value.toString(16).toUpperCase().padStart(6, "0")}`;
}

/** Стабильный ID адреса: `rom:0x000EC0`, `ram:0xFF1234` и т. п. */
export function makeAddressStableId(kind: string, address: string | number): string {
  return makeStableId(kind, normalizeRomAddress(address));
}

/** Детерминированный стабильный ID ассета: зависит от пути (а не от содержимого), чтобы
 *  правка ассета в проекте не ломала ссылки слоёв. */
export function stableAssetId(asset: Pick<RemakeAsset, "kind" | "path"> | { kind: string; path: string }): string {
  const suffix = computeContentHash({ path: asset.path }).slice(0, 16);
  const kind = /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(asset.kind) ? asset.kind : "other";
  return makeStableId("asset", kind, suffix);
}

// ---------------------------------------------------------------------------
// Секции Base Pack v2
// ---------------------------------------------------------------------------

/** Ассет базы: безопасный путь + стабильный ID + contentHash (в дополнение к sha256). */
export const basePackAssetSchema = z.object({
  id: stableIdSchema,
  contentHash: contentHashSchema,
  ...remakeAssetSchema.shape,
});

/** Функция точного ядра (перекомпилированный/интерпретируемый код ROM). */
export const basePackCoreFunctionSchema = z.object({
  id: stableIdSchema,
  name: z.string().min(1).optional(),
  address: hexAddressSchema,
  endAddress: hexAddressSchema.optional(),
  implementation: z.enum(["native", "interpretive", "fallback"]).default("native"),
  /** Ссылка на локальный артефакт точного ядра (если есть отдельный файл ассета). */
  artifact: assetPathSchema.optional(),
  contentHash: contentHashSchema,
});

/** Секция точного ядра: режим, артефакт, карта функций и память. */
export const basePackCoreSchema = z.object({
  mode: z.enum(["none", "recompiled", "interpreter-fallback"]).default("none"),
  artifact: assetPathSchema.optional(),
  functions: z.array(basePackCoreFunctionSchema).default([]),
  memory: z
    .object({
      ramBytes: z.number().int().positive().max(16 * 1024 * 1024).default(65536),
      romBytes: z.number().int().positive().max(64 * 1024 * 1024).optional(),
    })
    .optional(),
  warnings: z.array(z.string()).default([]),
});

/** Открытая логика: переписанные/прочитанные функции с проверяемым контрактом. */
export const basePackOpenLogicFunctionSchema = z.object({
  id: stableIdSchema,
  functionId: stableIdSchema,
  name: z.string().min(1),
  address: hexAddressSchema.optional(),
  endAddress: hexAddressSchema.optional(),
  asset: assetPathSchema,
  signature: z.string().min(1).optional(),
  description: z.string().min(1).optional(),
  verifiedAgainstCore: z.boolean().default(false),
  contentHash: contentHashSchema,
});

export const basePackOpenLogicSchema = z.object({
  functions: z.array(basePackOpenLogicFunctionSchema).default([]),
  /** Этап 17.6: скриптовые сценарии сверки/регрессии открытой логики (из remake.openLogic). */
  scenarios: z.array(openLogicScenarioConfigSchema).max(OPEN_LOGIC_MAX_SCENARIOS).default([]),
});

export const basePackEntityFieldSchema = z.object({
  name: identifierSchema,
  offset: z.number().int().nonnegative(),
  size: z.number().int().min(1).max(16),
  type: z.enum(["u8", "i8", "u16", "i16", "u32", "i32", "ptr", "bytes", "unknown"]).default("unknown"),
  description: z.string().min(1).optional(),
});

/** Интервал/доступ памяти для привязки изменяемости (Этап 13.1). */
export const BASE_PACK_MEMORY_ROLES = [
  "player",
  "camera",
  "hp",
  "inventory",
  "score",
  "timer",
  "input",
  "state",
  "other",
] as const;
export const basePackMemoryRoleSchema = z.enum(BASE_PACK_MEMORY_ROLES);
export const BASE_PACK_MEMORY_ACCESS = ["read", "write", "read-write"] as const;
export const basePackMemoryAccessSchema = z.enum(BASE_PACK_MEMORY_ACCESS);
export const BASE_PACK_MARKUP_CONFIDENCE = ["high", "medium", "low"] as const;
export const basePackMarkupConfidenceSchema = z.enum(BASE_PACK_MARKUP_CONFIDENCE);
/** Источник разметки: ручной конфиг/извлечённые данные, код-карта, трасса или ядро. */
export const BASE_PACK_MARKUP_SOURCES = ["config", "gameplay", "code", "trace", "core"] as const;
export const basePackMarkupSourceSchema = z.enum(BASE_PACK_MARKUP_SOURCES);
const markupEvidenceSchema = z.array(z.string().min(1).max(256)).optional();

/** Размеченная сущность игры (игрок, враг, снаряд и т. д.) со стабильным ID. */
export const basePackEntitySchema = z.object({
  id: stableIdSchema,
  name: z.string().min(1).optional(),
  kind: z.enum(["player", "enemy", "neutral", "projectile", "item", "world", "other"]).default("other"),
  gameplayType: identifierSchema.optional(),
  spriteId: identifierSchema.optional(),
  address: hexAddressSchema.optional(),
  sizeBytes: z.number().int().positive().max(65536).optional(),
  fields: z.array(basePackEntityFieldSchema).default([]),
  description: z.string().min(1).optional(),
  source: basePackMarkupSourceSchema.optional(),
  confidence: basePackMarkupConfidenceSchema.optional(),
  evidence: markupEvidenceSchema,
  contentHash: contentHashSchema,
});

/** Разметка функции: диспетчер выбирает реализацию native/open/override. */
export const basePackFunctionSchema = z.object({
  id: stableIdSchema,
  key: identifierSchema,
  name: z.string().min(1),
  address: hexAddressSchema,
  endAddress: hexAddressSchema.optional(),
  signature: z.string().min(1).optional(),
  implementation: z.enum(["native", "open", "override", "unresolved"]).default("unresolved"),
  openLogicId: stableIdSchema.optional(),
  /** Этап 13.3: контракт функции (входы/выходы/регистры/память) для проверки overrides. */
  contract: functionContractSchema.optional(),
  description: z.string().min(1).optional(),
  signatures: z.array(z.string()).default([]),
  source: basePackMarkupSourceSchema.optional(),
  confidence: basePackMarkupConfidenceSchema.optional(),
  evidence: markupEvidenceSchema,
  contentHash: contentHashSchema,
});

/** Привязка: связывает стабильные ID (сущность/функцию/сцену/ассет и источник) или адрес памяти. */
export const basePackBindingSchema = z.object({
  id: stableIdSchema,
  name: z.string().min(1).optional(),
  kind: z.enum(["entity", "sprite", "sound", "scene", "palette", "logic", "memory", "hud", "other"]),
  targetId: stableIdSchema.optional(),
  sourceId: stableIdSchema.optional(),
  address: hexAddressSchema.optional(),
  endAddress: hexAddressSchema.optional(),
  sizeBytes: z.number().int().positive().max(65536).optional(),
  /** Семантическая роль привязки памяти (игрок/камера/HP/инвентарь/...). */
  role: basePackMemoryRoleSchema.optional(),
  access: basePackMemoryAccessSchema.optional(),
  description: z.string().min(1).optional(),
  source: basePackMarkupSourceSchema.optional(),
  confidence: basePackMarkupConfidenceSchema.optional(),
  evidence: markupEvidenceSchema,
  contentHash: contentHashSchema,
});

/** Событие игры/железа, к которому привязываются хуки и точки-хуки. */
export const basePackEventSchema = z.object({
  id: stableIdSchema,
  name: identifierSchema,
  kind: z.enum(["input", "frame", "interrupt", "entity", "phase", "audio", "memory", "other"]).default("other"),
  source: basePackMarkupSourceSchema.optional(),
  targetId: stableIdSchema.optional(),
  address: hexAddressSchema.optional(),
  description: z.string().min(1).optional(),
  confidence: basePackMarkupConfidenceSchema.optional(),
  evidence: markupEvidenceSchema,
  contentHash: contentHashSchema,
});

/** Точка-хук: место, куда Mod SDK/проект может подписаться или подменить поведение. */
export const basePackHookSchema = z.object({
  id: stableIdSchema,
  name: identifierSchema,
  point: z.string().min(1).max(192),
  kind: z.enum(["before", "after", "replace"]).default("before"),
  targetId: stableIdSchema.optional(),
  eventId: stableIdSchema.optional(),
  address: hexAddressSchema.optional(),
  signature: z.string().min(1).optional(),
  description: z.string().min(1).optional(),
  source: basePackMarkupSourceSchema.optional(),
  confidence: basePackMarkupConfidenceSchema.optional(),
  evidence: markupEvidenceSchema,
  contentHash: contentHashSchema,
});

/** Черновик разметки без contentHash: используется отчётом mutability-markup и sealBasePackMarkup. */
export const basePackMarkupDraftSchema = z.object({
  entities: z.array(basePackEntitySchema.omit({ contentHash: true })).default([]),
  functions: z.array(basePackFunctionSchema.omit({ contentHash: true })).default([]),
  bindings: z.array(basePackBindingSchema.omit({ contentHash: true })).default([]),
  hooks: z.array(basePackHookSchema.omit({ contentHash: true })).default([]),
  events: z.array(basePackEventSchema.omit({ contentHash: true })).default([]),
});

/** Разметка изменяемости: сущности, функции, привязки, события и хуки. */
export const basePackMarkupSchema = z.object({
  entities: z.array(basePackEntitySchema).default([]),
  functions: z.array(basePackFunctionSchema).default([]),
  bindings: z.array(basePackBindingSchema).default([]),
  hooks: z.array(basePackHookSchema).default([]),
  events: z.array(basePackEventSchema).default([]),
});

export const basePackTraceScriptSegmentSchema = z.object({
  frames: z.number().int().nonnegative(),
  input: z.number().int().nonnegative().default(0),
});

/** Эталонная трасса/отпечаток базы: ссылка на ассет или inline-скрипт + hash. */
export const basePackTraceSchema = z.object({
  id: stableIdSchema,
  kind: z.enum(["replay", "ram", "frame", "screenshot", "audio"]),
  description: z.string().min(1).optional(),
  asset: assetPathSchema.optional(),
  hash: z
    .string()
    .regex(/^(?:[0-9a-f]{16}|[0-9a-f]{64})$/, "expected 16- or 64-char lowercase hex hash"),
  steps: z.number().int().nonnegative().optional(),
  game: identifierSchema.optional(),
  script: z.array(basePackTraceScriptSegmentSchema).optional(),
  contentHash: contentHashSchema,
});

export const basePackQualityCheckSchema = z.object({
  id: stableIdSchema,
  name: z.string().min(1),
  status: z.enum(["pass", "fail", "skip", "unknown"]),
  detail: z.string().min(1).optional(),
});

/** Паспорт качества ROM: грейд A/B/C/D, метрики, возможности, проверки и пробелы. */
export const basePackQualityPassportSchema = z.object({
  grade: z.enum(["A", "B", "C", "D"]),
  score: z.number().min(0).max(100).optional(),
  metrics: z.record(z.string().min(1).max(128), z.number().finite()).default({}),
  capabilities: z.record(identifierSchema, z.boolean()).default({}),
  checks: z.array(basePackQualityCheckSchema).default([]),
  gaps: z.array(z.string()).default([]),
  notes: z.array(z.string()).default([]),
  contentHash: contentHashSchema,
});

const basePackBaseSchema = z
  .object({
    schemaVersion: z.literal(BASE_PACK_SCHEMA_VERSION),
    game: identifierSchema,
    title: z.string().min(1).optional(),
    contentHash: contentHashSchema,
    /** Текущий Remake Pack (игровые данные/сцены/уровни/звук/логика) как слой базы. */
    remake: remakePackSchema,
    assets: z.array(basePackAssetSchema).default([]),
    core: basePackCoreSchema.default({}),
    openLogic: basePackOpenLogicSchema.default({}),
    markup: basePackMarkupSchema.default({}),
    traces: z.array(basePackTraceSchema).default([]),
    quality: basePackQualityPassportSchema,
    warnings: z.array(z.string()).default([]),
  })
  .superRefine((pack, ctx) => {
    const issues: string[] = [];
    const add = (path: string, message: string) => issues.push(`${path}: ${message}`);

    if (pack.remake.game !== pack.game) {
      add("remake.game", `remake game '${pack.remake.game}' does not match base game '${pack.game}'`);
    }

    // Ассеты: уникальные ID/пути, безопасные пути, покрытие всех ассетов remake.
    const assetIds = new Set<string>();
    const assetPaths = new Set<string>();
    const assetByPath = new Map<string, z.output<typeof basePackAssetSchema>>();
    pack.assets.forEach((asset, index) => {
      if (assetIds.has(asset.id)) add(`assets[${index}].id`, `duplicate asset id '${asset.id}'`);
      assetIds.add(asset.id);
      if (!isSafeAssetPath(asset.path)) add(`assets[${index}].path`, `unsafe asset path '${asset.path}'`);
      if (assetPaths.has(asset.path)) add(`assets[${index}].path`, `duplicate asset path '${asset.path}'`);
      assetPaths.add(asset.path);
      assetByPath.set(asset.path, asset);
    });
    pack.remake.assets.forEach((remakeAsset, index) => {
      const baseAsset = assetByPath.get(remakeAsset.path);
      if (!baseAsset) {
        add(`remake.assets[${index}]`, `asset '${remakeAsset.path}' is not declared in base assets[]`);
        return;
      }
      if (baseAsset.kind !== remakeAsset.kind) {
        add(`remake.assets[${index}].kind`, `base asset kind '${baseAsset.kind}' differs from remake kind '${remakeAsset.kind}'`);
      }
      if (baseAsset.mediaType !== remakeAsset.mediaType) {
        add(`remake.assets[${index}].mediaType`, `base asset mediaType differs from remake mediaType`);
      }
      if (remakeAsset.sha256 !== undefined && baseAsset.sha256 !== remakeAsset.sha256) {
        add(`remake.assets[${index}].sha256`, `base asset sha256 differs from remake sha256 for '${remakeAsset.path}'`);
      }
      if (remakeAsset.bytes !== undefined && baseAsset.bytes !== remakeAsset.bytes) {
        add(`remake.assets[${index}].bytes`, `base asset bytes differs from remake bytes for '${remakeAsset.path}'`);
      }
    });

    const requireAssetPath = (assetPath: string | undefined, label: string) => {
      if (assetPath !== undefined && !assetPaths.has(assetPath)) {
        add(label, `asset '${assetPath}' is not declared in assets[]`);
      }
    };

    requireAssetPath(pack.core.artifact, "core.artifact");
    const coreFunctionIds = new Set<string>();
    pack.core.functions.forEach((fn, index) => {
      if (coreFunctionIds.has(fn.id)) add(`core.functions[${index}].id`, `duplicate core function id '${fn.id}'`);
      coreFunctionIds.add(fn.id);
      requireAssetPath(fn.artifact, `core.functions[${index}].artifact`);
      if (fn.endAddress !== undefined && compareHexAddress(fn.endAddress, fn.address) < 0) {
        add(`core.functions[${index}].endAddress`, `endAddress ${fn.endAddress} is before address ${fn.address}`);
      }
    });

    // Функции разметки — единая карта реализаций.
    const functionById = new Map<string, z.output<typeof basePackFunctionSchema>>();
    pack.markup.functions.forEach((fn, index) => {
      if (functionById.has(fn.id)) add(`markup.functions[${index}].id`, `duplicate function id '${fn.id}'`);
      functionById.set(fn.id, fn);
      if (fn.endAddress !== undefined && compareHexAddress(fn.endAddress, fn.address) < 0) {
        add(`markup.functions[${index}].endAddress`, `endAddress ${fn.endAddress} is before address ${fn.address}`);
      }
    });

    // Открытая логика: ссылки на функции разметки и ассеты.
    const openLogicById = new Map<string, z.output<typeof basePackOpenLogicFunctionSchema>>();
    pack.openLogic.functions.forEach((fn, index) => {
      if (openLogicById.has(fn.id)) add(`openLogic.functions[${index}].id`, `duplicate open logic id '${fn.id}'`);
      openLogicById.set(fn.id, fn);
      requireAssetPath(fn.asset, `openLogic.functions[${index}].asset`);
      const markupFn = functionById.get(fn.functionId);
      if (!markupFn) {
        add(
          `openLogic.functions[${index}].functionId`,
          `function '${fn.functionId}' is not declared in markup.functions[]`,
        );
      } else {
        if (markupFn.implementation !== "open") {
          add(
            `openLogic.functions[${index}].functionId`,
            `function '${fn.functionId}' has implementation '${markupFn.implementation}', expected 'open'`,
          );
        }
        if (markupFn.openLogicId !== fn.id) {
          add(
            `openLogic.functions[${index}].id`,
            `function '${fn.functionId}' references open logic '${String(markupFn.openLogicId)}' instead of '${fn.id}'`,
          );
        }
      }
    });

    // Точное ядро: каждая функция должна быть в карте разметки с реализацией для диспетчера
    // (native — код ядра, open — переписанный TS, override — правка проекта).
    pack.core.functions.forEach((fn, index) => {
      const markupFn = functionById.get(fn.id);
      if (!markupFn) {
        add(`core.functions[${index}].id`, `function '${fn.id}' is not declared in markup.functions[]`);
      } else if (
        markupFn.implementation !== "native" &&
        markupFn.implementation !== "open" &&
        markupFn.implementation !== "override"
      ) {
        add(
          `core.functions[${index}].id`,
          `function '${fn.id}' has implementation '${markupFn.implementation}', expected 'native', 'open' or 'override'`,
        );
      }
    });
    pack.markup.functions.forEach((fn, index) => {
      if (fn.implementation === "open") {
        if (fn.openLogicId === undefined) {
          add(`markup.functions[${index}].openLogicId`, "open function requires openLogicId");
        } else if (!openLogicById.has(fn.openLogicId)) {
          add(
            `markup.functions[${index}].openLogicId`,
            `open logic '${fn.openLogicId}' is not declared in openLogic.functions[]`,
          );
        }
      } else if (fn.openLogicId !== undefined && !openLogicById.has(fn.openLogicId)) {
        add(
          `markup.functions[${index}].openLogicId`,
          `open logic '${fn.openLogicId}' is not declared in openLogic.functions[]`,
        );
      }
    });

    const entityIds = new Set<string>();
    pack.markup.entities.forEach((entity, index) => {
      if (entityIds.has(entity.id)) add(`markup.entities[${index}].id`, `duplicate entity id '${entity.id}'`);
      entityIds.add(entity.id);
    });

    const eventIds = new Set<string>();
    pack.markup.events.forEach((event, index) => {
      if (eventIds.has(event.id)) add(`markup.events[${index}].id`, `duplicate event id '${event.id}'`);
      eventIds.add(event.id);
    });

    // Реестр стабильных ID для проверки ссылок привязок и хуков.
    const knownIds = new Set<string>([
      ...assetIds,
      ...coreFunctionIds,
      ...functionById.keys(),
      ...openLogicById.keys(),
      ...entityIds,
      ...eventIds,
      ...pack.markup.bindings.map((binding) => binding.id),
      ...pack.markup.hooks.map((hook) => hook.id),
      ...pack.traces.map((trace) => trace.id),
    ]);
    for (const scene of pack.remake.scenes) knownIds.add(`scene:${scene.id}`);
    for (const level of pack.remake.levels) knownIds.add(`level:${level.id}`);
    for (const sprite of pack.remake.sprites) knownIds.add(`sprite:${sprite.id}`);
    for (const palette of pack.remake.palettes) knownIds.add(`palette:${palette.id}`);
    for (const font of pack.remake.fonts ?? []) knownIds.add(`font:${font.id}`);
    for (const text of pack.remake.texts ?? []) knownIds.add(`text:${text.id}`);
    for (const tileset of pack.remake.tilesets) knownIds.add(`tileset:${tileset.id}`);
    for (const track of pack.remake.audio.tracks) knownIds.add(`track:${track.id}`);
    for (const sfx of pack.remake.audio.sfx) knownIds.add(`sfx:${sfx.id}`);
    for (const patch of pack.remake.audio.patches) knownIds.add(`patch:${patch.id}`);
    // Этап 13.2: специальная цель палитры VDP точной копии (перекраска CRAM на рендере).
    knownIds.add("palette:vdp");

    pack.markup.events.forEach((event, index) => {
      if (event.targetId !== undefined && !knownIds.has(event.targetId)) {
        add(`markup.events[${index}].targetId`, `unknown stable id '${event.targetId}'`);
      }
    });

    const bindingIds = new Set<string>();
    pack.markup.bindings.forEach((binding, index) => {
      if (bindingIds.has(binding.id)) add(`markup.bindings[${index}].id`, `duplicate binding id '${binding.id}'`);
      bindingIds.add(binding.id);
      if (binding.targetId !== undefined && !knownIds.has(binding.targetId)) {
        add(`markup.bindings[${index}].targetId`, `unknown stable id '${binding.targetId}'`);
      }
      if (binding.sourceId !== undefined && !knownIds.has(binding.sourceId)) {
        add(`markup.bindings[${index}].sourceId`, `unknown stable id '${binding.sourceId}'`);
      }
      if (
        binding.address !== undefined &&
        binding.endAddress !== undefined &&
        compareHexAddress(binding.endAddress, binding.address) < 0
      ) {
        add(
          `markup.bindings[${index}].endAddress`,
          `endAddress ${binding.endAddress} is before address ${binding.address}`,
        );
      }
    });

    const hookIds = new Set<string>();
    pack.markup.hooks.forEach((hook, index) => {
      if (hookIds.has(hook.id)) add(`markup.hooks[${index}].id`, `duplicate hook id '${hook.id}'`);
      hookIds.add(hook.id);
      if (hook.targetId !== undefined && !knownIds.has(hook.targetId)) {
        add(`markup.hooks[${index}].targetId`, `unknown stable id '${hook.targetId}'`);
      }
      if (hook.eventId !== undefined && !eventIds.has(hook.eventId)) {
        add(`markup.hooks[${index}].eventId`, `unknown event id '${hook.eventId}'`);
      }
    });

    const traceIds = new Set<string>();
    pack.traces.forEach((trace, index) => {
      if (traceIds.has(trace.id)) add(`traces[${index}].id`, `duplicate trace id '${trace.id}'`);
      traceIds.add(trace.id);
      requireAssetPath(trace.asset, `traces[${index}].asset`);
    });

    const checkIds = new Set<string>();
    pack.quality.checks.forEach((check, index) => {
      if (checkIds.has(check.id)) add(`quality.checks[${index}].id`, `duplicate check id '${check.id}'`);
      checkIds.add(check.id);
    });

    for (const issue of issues) {
      const separator = issue.indexOf(": ");
      const rawPath = separator >= 0 ? issue.slice(0, separator) : "";
      const message = separator >= 0 ? issue.slice(separator + 2) : issue;
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: rawPath ? splitIssuePath(rawPath) : [],
        message,
      });
    }
  });

function isSafeAssetPath(value: string): boolean {
  if (typeof value !== "string" || value.length === 0 || value.length > 512) return false;
  if (value.includes("\\") || value.includes("\0")) return false;
  if (value.startsWith("/") || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value)) return false;
  const segments = value.split("/");
  return segments.every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

/** Сравнение hex-адресов по числовому значению (для детерминированной сортировки/сопоставления). */
export function compareHexAddress(a: string, b: string): number {
  return Number.parseInt(a.slice(2), 16) - Number.parseInt(b.slice(2), 16);
}

function splitIssuePath(path: string): Array<string | number> {
  const parts: Array<string | number> = [];
  for (const segment of path.split(".")) {
    const match = /^([^\[\]]+)(.*)$/.exec(segment);
    if (!match) {
      if (segment.length > 0) parts.push(segment);
      continue;
    }
    parts.push(match[1]);
    const rest = match[2];
    if (!rest) continue;
    for (const bracket of rest.matchAll(/\[(\d+)\]/g)) {
      parts.push(Number(bracket[1]));
    }
  }
  return parts;
}

export type BasePackAsset = z.output<typeof basePackAssetSchema>;
export type BasePackCoreFunction = z.output<typeof basePackCoreFunctionSchema>;
export type BasePackCore = z.output<typeof basePackCoreSchema>;
export type BasePackOpenLogicFunction = z.output<typeof basePackOpenLogicFunctionSchema>;
export type BasePackOpenLogic = z.output<typeof basePackOpenLogicSchema>;
export type BasePackEntity = z.output<typeof basePackEntitySchema>;
export type BasePackFunction = z.output<typeof basePackFunctionSchema>;
export type BasePackBinding = z.output<typeof basePackBindingSchema>;
export type BasePackEvent = z.output<typeof basePackEventSchema>;
export type BasePackHook = z.output<typeof basePackHookSchema>;
export type BasePackMarkup = z.output<typeof basePackMarkupSchema>;
export type BasePackMarkupDraft = z.output<typeof basePackMarkupDraftSchema>;
export type BasePackMemoryRole = z.output<typeof basePackMemoryRoleSchema>;
export type BasePackMemoryAccess = z.output<typeof basePackMemoryAccessSchema>;
export type BasePackMarkupConfidence = z.output<typeof basePackMarkupConfidenceSchema>;
export type BasePackMarkupSource = z.output<typeof basePackMarkupSourceSchema>;
export type BasePackTrace = z.output<typeof basePackTraceSchema>;
export type BasePackQualityCheck = z.output<typeof basePackQualityCheckSchema>;
export type BasePackQualityPassport = z.output<typeof basePackQualityPassportSchema>;

/** Валидированный Base Pack v2 (все default-поля заполнены). */
export type BasePack = z.output<typeof basePackBaseSchema>;

export interface BasePackValidationSuccess {
  success: true;
  pack: BasePack;
}

export interface BasePackValidationFailure {
  success: false;
  errors: string[];
}

export type BasePackValidationResult = BasePackValidationSuccess | BasePackValidationFailure;

export class BasePackValidationError extends Error {
  readonly issues: string[];

  constructor(issues: string[]) {
    super(`Invalid base pack: ${issues.join("; ")}`);
    this.name = "BasePackValidationError";
    this.issues = issues;
  }
}

function formatZodIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const path = issue.path.length > 0 ? issue.path.join(".") : "(root)";
    return `${path}: ${issue.message}`;
  });
}

/** Проверяет contentHash элементов и верхнего уровня (без повторного zod-parse). */
export function verifyBasePackHashes(pack: BasePack): string[] {
  const errors: string[] = [];
  const checkElement = (label: string, item: { contentHash: string }) => {
    const expected = computeElementContentHash(item);
    if (item.contentHash !== expected) {
      errors.push(`${label}.contentHash: content hash mismatch (expected ${expected}, got ${item.contentHash})`);
    }
  };
  pack.assets.forEach((asset, index) => checkElement(`assets[${index}]`, asset));
  pack.core.functions.forEach((fn, index) => checkElement(`core.functions[${index}]`, fn));
  pack.openLogic.functions.forEach((fn, index) => checkElement(`openLogic.functions[${index}]`, fn));
  pack.markup.entities.forEach((entity, index) => checkElement(`markup.entities[${index}]`, entity));
  pack.markup.functions.forEach((fn, index) => checkElement(`markup.functions[${index}]`, fn));
  pack.markup.bindings.forEach((binding, index) => checkElement(`markup.bindings[${index}]`, binding));
  pack.markup.hooks.forEach((hook, index) => checkElement(`markup.hooks[${index}]`, hook));
  pack.markup.events.forEach((event, index) => checkElement(`markup.events[${index}]`, event));
  pack.traces.forEach((trace, index) => checkElement(`traces[${index}]`, trace));
  checkElement("quality", pack.quality);
  const { contentHash, ...withoutTopHash } = pack;
  const expectedTop = computeContentHash(withoutTopHash);
  if (contentHash !== expectedTop) {
    errors.push(`contentHash: content hash mismatch (expected ${expectedTop}, got ${contentHash})`);
  }
  return errors;
}

/** Валидирует Base Pack v2: схема, перекрёстные ссылки, стабильные ID и contentHash. */
export function validateBasePack(input: unknown): BasePackValidationResult {
  const parsed = basePackBaseSchema.safeParse(input);
  if (!parsed.success) return { success: false, errors: formatZodIssues(parsed.error) };
  const pack = parsed.data as unknown as BasePack;
  const hashErrors = verifyBasePackHashes(pack);
  if (hashErrors.length > 0) return { success: false, errors: hashErrors };
  return { success: true, pack };
}

export function parseBasePack(input: unknown): BasePack {
  const result = validateBasePack(input);
  if (!result.success) throw new BasePackValidationError(result.errors);
  return result.pack;
}

export function parseBasePackJson(text: string): BasePack {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new BasePackValidationError([
      `JSON parse error: ${error instanceof Error ? error.message : String(error)}`,
    ]);
  }
  return parseBasePack(parsed);
}

const ZERO_HASH = "0".repeat(64);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function clonePlain(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(clonePlain);
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) out[key] = clonePlain(entry);
    return out;
  }
  return value;
}

function injectHash(item: unknown): void {
  if (isRecord(item)) item.contentHash = ZERO_HASH;
}

function injectHashList(list: unknown): void {
  if (!Array.isArray(list)) return;
  for (const item of list) injectHash(item);
}

/** Заполняет placeholder-хеши перед нормализующим parse (нужно для применённых default-полей). */
function withPlaceholderHashes(input: unknown): unknown {
  const draft = clonePlain(input);
  if (!isRecord(draft)) return draft;
  draft.contentHash = ZERO_HASH;
  injectHashList(draft.assets);
  if (isRecord(draft.core)) injectHashList(draft.core.functions);
  if (isRecord(draft.openLogic)) injectHashList(draft.openLogic.functions);
  if (isRecord(draft.markup)) {
    injectHashList(draft.markup.entities);
    injectHashList(draft.markup.functions);
    injectHashList(draft.markup.bindings);
    injectHashList(draft.markup.hooks);
    injectHashList(draft.markup.events);
  }
  injectHashList(draft.traces);
  injectHash(draft.quality);
  return draft;
}

/**
 * Нормализует Base Pack и заново вычисляет все contentHash (элементов и верхнего уровня).
 * Идемпотентен: sealBasePack(sealBasePack(x)) даёт тот же contentHash.
 */
export function sealBasePack(input: unknown): BasePack {
  const normalized = basePackBaseSchema.safeParse(withPlaceholderHashes(input));
  if (!normalized.success) throw new BasePackValidationError(formatZodIssues(normalized.error));
  const pack = normalized.data as unknown as BasePack;
  const sealElement = (item: { contentHash: string }) => {
    item.contentHash = computeElementContentHash(item);
  };
  pack.assets.forEach(sealElement);
  pack.core.functions.forEach(sealElement);
  pack.openLogic.functions.forEach(sealElement);
  pack.markup.entities.forEach(sealElement);
  pack.markup.functions.forEach(sealElement);
  pack.markup.bindings.forEach(sealElement);
  pack.markup.hooks.forEach(sealElement);
  pack.markup.events.forEach(sealElement);
  pack.traces.forEach(sealElement);
  sealElement(pack.quality);
  const { contentHash: _drop, ...withoutTopHash } = pack;
  pack.contentHash = computeContentHash(withoutTopHash);
  return parseBasePack(pack);
}

/**
 * Заполняет contentHash черновика разметки (элементы без contentHash) и проверяет
 * схему Base Pack. Ссылки между элементами окончательно проверяет validateBasePack.
 */
export function sealBasePackMarkup(input: unknown): BasePackMarkup {
  const draft = basePackMarkupDraftSchema.safeParse(input);
  if (!draft.success) throw new BasePackValidationError(formatZodIssues(draft.error));
  const withHashes: Record<string, unknown> = {};
  for (const key of ["entities", "functions", "bindings", "hooks", "events"] as const) {
    const items = draft.data[key].map((item) => ({ ...item }));
    for (const item of items) {
      (item as Record<string, unknown>).contentHash = computeElementContentHash(item);
    }
    withHashes[key] = items;
  }
  const parsed = basePackMarkupSchema.safeParse(withHashes);
  if (!parsed.success) throw new BasePackValidationError(formatZodIssues(parsed.error));
  return parsed.data;
}

export interface BuildBasePackOptions {
  core?: unknown;
  openLogic?: unknown;
  /** Этап 17.6: сценарии открытой логики из конфига игры (remake.openLogic). */
  openLogicScenarios?: unknown;
  markup?: unknown;
  /** Дополнительная разметка Extractor (mutability-markup): сливается с функциями открытой логики/ядра. */
  markupExtras?: unknown;
  traces?: unknown;
  quality?: unknown;
  warnings?: string[];
  /** Доп. ассеты базы, не входящие в remake.assets (например, локальный артефакт точного ядра). */
  extraAssets?: unknown;
}

function normalizeOptionalAddress(value: unknown): unknown {
  if (typeof value !== "string" && typeof value !== "number") return value;
  try {
    return normalizeRomAddress(value);
  } catch {
    return value;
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

/**
 * Собирает Base Pack v2 из текущего Remake Pack (первый Base Pack):
 * ассеты получают стабильные ID/contentHash, функции — разметку и открытую логику,
 * паспорт качества — базовую оценку. Пользовательские секции можно передать явно.
 */
export function buildBasePackFromRemakePack(
  remakeInput: unknown,
  options: BuildBasePackOptions = {},
): BasePack {
  const remake: RemakePack = parseRemakePack(remakeInput);
  const assets: Array<Record<string, unknown>> = remake.assets.map((asset) => ({
    ...asset,
    id: stableAssetId(asset),
  }));

  const usedFunctionIds = new Set<string>();
  const usedStableFunctionIds = new Set<string>();
  const markupFunctions: Array<Record<string, unknown>> = [];
  const openLogicFunctions: Array<Record<string, unknown>> = [];
  for (const [index, fn] of remake.logic.functions.entries()) {
    const baseSlug = slugSegment(fn.name, `fn_${index}`);
    let slug = baseSlug;
    let suffix = 1;
    while (usedFunctionIds.has(slug)) {
      slug = `${baseSlug}_${suffix++}`;
    }
    usedFunctionIds.add(slug);
    const functionId = makeStableId("function", slug);
    const openLogicId = makeStableId("open", slug);
    usedStableFunctionIds.add(functionId);
    markupFunctions.push({
      id: functionId,
      key: slug,
      name: fn.name,
      address: fn.address,
      endAddress: fn.endAddress,
      ...(fn.signatures[0] ? { signature: fn.signatures[0] } : {}),
      implementation: "open",
      openLogicId,
      ...(fn.description ? { description: fn.description } : {}),
      signatures: [...fn.signatures],
    });
    openLogicFunctions.push({
      id: openLogicId,
      functionId,
      name: fn.name,
      address: fn.address,
      endAddress: fn.endAddress,
      asset: fn.asset,
      ...(fn.signatures[0] ? { signature: fn.signatures[0] } : {}),
      ...(fn.description ? { description: fn.description } : {}),
      verifiedAgainstCore: false,
    });
  }

  // Этап 11.5: точное ядро → карта функций с реализациями для диспетчера.
  // Функция core, совпавшая по адресу входа с открытой логикой, сохраняет ID/имя
  // открытой функции (реализация open остаётся выбором диспетчера); остальные
  // скомпилированные функции получают запись native в markup.functions.
  let coreValue: unknown = options.core ?? { mode: "none", functions: [], warnings: [] };
  if (isRecord(coreValue) && Array.isArray(coreValue.functions)) {
    const existingByAddress = new Map<string, Record<string, unknown>>();
    for (const fn of markupFunctions) {
      const addr = normalizeOptionalAddress(fn.address);
      if (typeof addr === "string" && !existingByAddress.has(addr)) existingByAddress.set(addr, fn);
    }
    const coreFunctions: unknown[] = [];
    for (const entry of coreValue.functions) {
      if (!isRecord(entry)) {
        coreFunctions.push(entry);
        continue;
      }
      const rawAddress = entry.address ?? entry.entryAddress;
      const address = normalizeOptionalAddress(rawAddress);
      const endAddress = normalizeOptionalAddress(entry.endAddress);
      const matched =
        options.markup === undefined && typeof address === "string"
          ? existingByAddress.get(address)
          : undefined;
      let id: unknown;
      let name: unknown;
      if (matched) {
        id = matched.id;
        name = matched.name;
      } else if (options.markup === undefined) {
        const rawId = typeof entry.id === "string" && isStableId(entry.id) ? entry.id : undefined;
        if (rawId && !usedStableFunctionIds.has(rawId)) {
          id = rawId;
        } else if (typeof address === "string") {
          const baseId = makeAddressStableId("function", address);
          let candidate = baseId;
          let idSuffix = 2;
          while (usedStableFunctionIds.has(candidate)) candidate = `${baseId}_${idSuffix++}`;
          id = candidate;
        } else {
          id = entry.id;
        }
        const baseName =
          typeof entry.name === "string" && entry.name.length > 0
            ? entry.name
            : typeof id === "string"
              ? id.slice(id.indexOf(":") + 1)
              : "core_function";
        name = baseName;
        if (typeof id === "string") {
          let keyBase = slugSegment(baseName, "core_function");
          let key = keyBase;
          let suffix = 2;
          while (usedFunctionIds.has(key)) key = `${keyBase}_${suffix++}`;
          usedFunctionIds.add(key);
          usedStableFunctionIds.add(id);
          markupFunctions.push({
            id,
            key,
            name: baseName,
            address,
            ...(endAddress !== undefined ? { endAddress } : {}),
            implementation: "native",
            signatures: [],
          });
          if (typeof address === "string") existingByAddress.set(address, markupFunctions[markupFunctions.length - 1]!);
        }
      } else {
        id = entry.id;
        name = entry.name;
      }
      if (typeof id === "string") usedStableFunctionIds.add(id);
      coreFunctions.push({
        id,
        name,
        address,
        ...(endAddress !== undefined ? { endAddress } : {}),
        implementation: typeof entry.implementation === "string" ? entry.implementation : "native",
        ...(typeof entry.artifact === "string" ? { artifact: entry.artifact } : {}),
      });
    }
    coreValue = { ...coreValue, functions: coreFunctions };
  }

  // Этап 13.1: разметка изменяемости от Extractor (markupExtras) сливается с разметкой
  // открытой логики и точного ядра: совпавшие функции обогащаются метаданными без
  // потери реализации, ссылки на переименованные по ID функции перенаправляются.
  const markupEntities: Array<Record<string, unknown>> = [];
  const markupBindings: Array<Record<string, unknown>> = [];
  const markupHooks: Array<Record<string, unknown>> = [];
  const markupEvents: Array<Record<string, unknown>> = [];
  if (options.markup === undefined && isRecord(options.markupExtras)) {
    const extras = options.markupExtras;
    const functionById = new Map<string, Record<string, unknown>>();
    const functionByAddress = new Map<string, Record<string, unknown>>();
    for (const fn of markupFunctions) {
      if (typeof fn.id === "string") functionById.set(fn.id, fn);
      const address = normalizeOptionalAddress(fn.address);
      if (typeof address === "string" && !functionByAddress.has(address)) {
        functionByAddress.set(address, fn);
      }
    }
    const idRemap = new Map<string, string>();
    const remapId = (value: unknown): unknown =>
      typeof value === "string" && idRemap.has(value) ? idRemap.get(value) : value;
    const extraFunctions = Array.isArray(extras.functions) ? extras.functions : [];
    for (const raw of extraFunctions) {
      if (!isRecord(raw) || typeof raw.id !== "string") continue;
      const address = normalizeOptionalAddress(raw.address);
      const target =
        functionById.get(raw.id) ??
        (typeof address === "string" ? functionByAddress.get(address) : undefined);
      if (target !== undefined && typeof target.id === "string") {
        idRemap.set(raw.id, target.id);
        const knownKeys = ["description", "signature", "source", "confidence", "contract"] as const;
        for (const key of knownKeys) {
          if (target[key] === undefined && raw[key] !== undefined) target[key] = raw[key];
        }
        if (Array.isArray(raw.evidence)) {
          const current = Array.isArray(target.evidence) ? (target.evidence as unknown[]) : [];
          target.evidence = [...new Set([...current, ...raw.evidence])];
        }
        if (
          (!Array.isArray(target.signatures) || target.signatures.length === 0) &&
          Array.isArray(raw.signatures)
        ) {
          target.signatures = raw.signatures;
        }
        continue;
      }
      const { contentHash: _ignored, ...rest } = raw;
      const id = raw.id;
      let slug = typeof raw.key === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(raw.key)
        ? raw.key
        : slugSegment(typeof raw.name === "string" ? raw.name : id.slice(id.indexOf(":") + 1), "core_function");
      let key = slug;
      let suffix = 2;
      while (markupFunctions.some((fn) => fn.key === key)) key = `${slug}_${suffix++}`;
      slug = key;
      const implementation =
        raw.implementation === "native" || raw.implementation === "override"
          ? raw.implementation
          : "unresolved";
      const fn: Record<string, unknown> = {
        ...rest,
        id,
        key: slug,
        name: typeof raw.name === "string" && raw.name.length > 0 ? raw.name : slug,
        address: typeof address === "string" ? address : raw.address,
        implementation,
      };
      for (const keyName of ["description", "signature", "source", "confidence", "evidence", "openLogicId", "contract"] as const) {
        if (raw[keyName] === undefined) delete fn[keyName];
      }
      delete fn.openLogicId;
      markupFunctions.push(fn);
      functionById.set(id, fn);
      if (typeof address === "string") functionByAddress.set(address, fn);
    }

    const extraEntities = Array.isArray(extras.entities) ? extras.entities : [];
    const entityIds = new Set<string>();
    for (const raw of extraEntities) {
      if (!isRecord(raw) || typeof raw.id !== "string" || entityIds.has(raw.id)) continue;
      entityIds.add(raw.id);
      const { contentHash: _ignored, ...rest } = raw;
      markupEntities.push(rest);
    }

    const appendExtras = (
      target: Array<Record<string, unknown>>,
      source: unknown,
      fieldsToRemap: readonly string[],
    ): void => {
      if (!Array.isArray(source)) return;
      const ids = new Set(target.map((item) => item.id));
      for (const raw of source) {
        if (!isRecord(raw) || typeof raw.id !== "string" || ids.has(raw.id)) continue;
        ids.add(raw.id);
        const { contentHash: _ignored, ...rest } = raw;
        for (const field of fieldsToRemap) {
          if (rest[field] !== undefined) rest[field] = remapId(rest[field]);
        }
        for (const field of ["address", "endAddress"] as const) {
          if (rest[field] !== undefined) rest[field] = normalizeOptionalAddress(rest[field]);
        }
        target.push(rest);
      }
    };
    appendExtras(markupBindings, extras.bindings, ["targetId", "sourceId"]);
    appendExtras(markupHooks, extras.hooks, ["targetId", "eventId"]);
    appendExtras(markupEvents, extras.events, ["targetId"]);
  }
  if (options.markup === undefined && remake.bindings !== undefined) {
    const existingBindingIds = new Set(markupBindings.map((binding) => binding.id));
    for (const binding of remake.bindings) {
      if (existingBindingIds.has(binding.id)) continue;
      existingBindingIds.add(binding.id);
      markupBindings.push({
        id: binding.id,
        kind: binding.kind,
        targetId: binding.targetId,
        sourceId: binding.sourceId,
        ...(binding.address !== undefined ? { address: binding.address } : {}),
        ...(binding.description !== undefined ? { description: binding.description } : {}),
      });
    }
  }

  const extraAssetInputs = Array.isArray(options.extraAssets) ? options.extraAssets : [];
  const extraAssets: unknown[] = extraAssetInputs.map((asset) => {
    if (!isRecord(asset) || typeof asset.path !== "string") return asset;
    const kind = typeof asset.kind === "string" ? asset.kind : "other";
    const id =
      typeof asset.id === "string"
        ? asset.id
        : stableAssetId({ kind, path: asset.path });
    return { ...asset, id };
  });
  const allAssets: unknown[] = [...assets, ...extraAssets];
  const coreFunctionCount =
    isRecord(coreValue) && Array.isArray(coreValue.functions) ? coreValue.functions.length : 0;

  const defaultQuality = () => {
    const hasScenes = remake.scenes.length > 0;
    const hasAssets = assets.length > 0;
    const checks: Array<Record<string, unknown>> = [
      {
        id: "check:scenes",
        name: "Playable scenes present",
        status: hasScenes ? "pass" : "fail",
        ...(hasScenes ? {} : { detail: "remake.scenes[] is empty" }),
      },
      {
        id: "check:assets",
        name: "Assets declared",
        status: hasAssets ? "pass" : "fail",
        ...(hasAssets ? {} : { detail: "remake.assets[] is empty" }),
      },
    ];
    return {
      grade: hasScenes && hasAssets ? "C" : "D",
      metrics: {
        scenes: remake.scenes.length,
        levels: remake.levels.length,
        sprites: remake.sprites.length,
        functions: remake.logic.functions.length,
        assets: assets.length,
        ...(coreFunctionCount > 0 ? { coreFunctions: coreFunctionCount } : {}),
      },
      capabilities: {
        boot: hasScenes,
        title: remake.scenes.some((scene) => scene.kind === "title"),
        menu: remake.scenes.some((scene) => scene.kind === "menu"),
        level: remake.scenes.some((scene) => scene.kind === "level") || remake.levels.length > 0,
        audio: remake.audio.tracks.length > 0 || remake.audio.sfx.length > 0,
        logic: remake.logic.functions.length > 0 || remake.logic.program !== undefined,
        ...(coreFunctionCount > 0 ? { exactCore: true } : {}),
        moddable: true,
      },
      checks,
      gaps: hasScenes && hasAssets ? [] : ["base pack is incomplete: add scenes and assets"],
      notes: ["initial passport generated from Remake Pack metadata"],
    };
  };

  const markup =
    options.markup !== undefined
      ? options.markup
      : {
          entities: markupEntities,
          functions: markupFunctions,
          bindings: markupBindings,
          hooks: markupHooks,
          events: markupEvents,
        };
  const openLogicBase =
    options.openLogic !== undefined
      ? options.openLogic
      : options.markup !== undefined
        ? { functions: [] }
        : { functions: openLogicFunctions };
  const openLogic =
    isRecord(openLogicBase) && options.openLogicScenarios !== undefined
      ? { ...openLogicBase, scenarios: options.openLogicScenarios }
      : openLogicBase;

  const input = {
    schemaVersion: BASE_PACK_SCHEMA_VERSION,
    game: remake.game,
    ...(remake.title !== undefined ? { title: remake.title } : {}),
    remake,
    assets: allAssets,
    core: coreValue,
    openLogic,
    markup,
    traces: options.traces ?? [],
    quality: options.quality ?? defaultQuality(),
    warnings: [...remake.warnings, ...(options.warnings ?? [])],
  };
  return sealBasePack(input);
}

/** Запись карты функций Base Pack для диспетчера: выбранная реализация + ссылки на неё. */
export interface BasePackDispatchFunction {
  id: string;
  key: string;
  name: string;
  address: string;
  endAddress?: string;
  implementation: BasePackFunction["implementation"];
  openLogicId?: string;
  openLogicAsset?: string;
  /** Реализация функции в точном ядре (если функция есть в core.functions). */
  coreImplementation?: BasePackCoreFunction["implementation"];
  coreArtifact?: string;
}

/**
 * Строит детерминированную карту функций с реализациями для диспетчера:
 * порядок — по адресу (hex), затем по стабильному ID; ссылки на open-логику и точное ядро разрешены.
 */
export function resolveBasePackFunctionMap(input: BasePack | unknown): BasePackDispatchFunction[] {
  const pack = parseBasePack(input);
  const openById = new Map(pack.openLogic.functions.map((fn) => [fn.id, fn]));
  const coreById = new Map(pack.core.functions.map((fn) => [fn.id, fn]));
  return pack.markup.functions
    .map((fn): BasePackDispatchFunction => {
      const open = fn.openLogicId !== undefined ? openById.get(fn.openLogicId) : undefined;
      const core = coreById.get(fn.id);
      return {
        id: fn.id,
        key: fn.key,
        name: fn.name,
        address: fn.address,
        ...(fn.endAddress !== undefined ? { endAddress: fn.endAddress } : {}),
        implementation: fn.implementation,
        ...(fn.openLogicId !== undefined ? { openLogicId: fn.openLogicId } : {}),
        ...(open !== undefined ? { openLogicAsset: open.asset } : {}),
        ...(core !== undefined ? { coreImplementation: core.implementation } : {}),
        ...(core?.artifact !== undefined
          ? { coreArtifact: core.artifact }
          : pack.core.artifact !== undefined && core !== undefined
            ? { coreArtifact: pack.core.artifact }
            : {}),
      };
    })
    .sort((a, b) => compareHexAddress(a.address, b.address) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}
