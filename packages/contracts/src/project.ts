// Этап 8.3: контракт Project — слои правок поверх неизменяемой Base Pack.
// Модуль браузерно-безопасен (только zod + чистый TS): версии, происхождение,
// детерминированный порядок применения и разрешение конфликтов.

import { z } from "zod";
import { BASE_PACK_SCHEMA_VERSION, stableIdSchema, type BasePack } from "./base-pack.js";
import { CONTENT_HASH_PATTERN, computeContentHash, computeElementContentHash } from "./content-hash.js";
import { functionContractSchema, overrideTraceSampleSchema } from "./function-contracts.js";

export const PROJECT_SCHEMA_VERSION = 1 as const;

const identifierSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "must contain only letters, digits, '.', '_' or '-'");

const contentHashSchema = z
  .string()
  .regex(CONTENT_HASH_PATTERN, "expected lowercase hex sha256 contentHash");

const semverSchema = z
  .string()
  .regex(
    /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/,
    "expected semver version like 1.0.0",
  );

const assetPathSchema = z
  .string()
  .min(1)
  .max(512)
  .refine((value) => isSafeAssetPath(value), "must be a safe relative POSIX asset path");

const RESERVED_DATA_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/** Зарезервированные ключи, которые нельзя использовать в data-путях и JSON-значениях проекта. */
export function isReservedProjectDataKey(key: string): boolean {
  return RESERVED_DATA_KEYS.has(key);
}

/** Проверяет data-путь: без обратных слэшей/NUL и без зарезервированных сегментов. */
export function isSafeProjectDataPath(value: string): boolean {
  if (value.length === 0 || value.includes("\\") || value.includes("\0")) return false;
  const normalized = value.replace(/\[(\d+)\]/g, ".$1");
  const segments = normalized.split(".").filter((segment) => segment.length > 0);
  return segments.every((segment) => !isReservedProjectDataKey(segment));
}

function isSafeProjectJsonValue(value: unknown, depth = 0): value is ProjectJsonValue {
  if (depth > 64) return false;
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every((entry) => isSafeProjectJsonValue(entry, depth + 1));
  if (typeof value === "object") {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return false;
    for (const key of Object.keys(value as Record<string, unknown>)) {
      if (isReservedProjectDataKey(key)) return false;
      if (!isSafeProjectJsonValue((value as Record<string, unknown>)[key], depth + 1)) return false;
    }
    return true;
  }
  return false;
}

const dataPathSchema = z
  .string()
  .min(1)
  .max(256)
  .refine(
    (value) => isSafeProjectDataPath(value),
    "data path must not contain backslashes, NUL or reserved keys (__proto__, constructor, prototype)",
  );

/** Слой, какие данные он меняет. Порядок объявления совпадает с порядком применения. */
export const PROJECT_LAYER_KINDS = [
  "assets",
  "data",
  "bindings",
  "hooks",
  "overrides",
  "patches",
  "new",
] as const;

export const projectLayerKindSchema = z.enum(PROJECT_LAYER_KINDS);
export type ProjectLayerKind = z.infer<typeof projectLayerKindSchema>;

/** Канонический порядок применения слоёв: assets → data → bindings → hooks → overrides → patches → new. */
export const PROJECT_LAYER_APPLY_ORDER: readonly ProjectLayerKind[] = PROJECT_LAYER_KINDS;

const LAYER_KIND_RANK = new Map<ProjectLayerKind, number>(
  PROJECT_LAYER_APPLY_ORDER.map((kind, index) => [kind, index]),
);

export function projectLayerKindRank(kind: ProjectLayerKind): number {
  return LAYER_KIND_RANK.get(kind) ?? Number.MAX_SAFE_INTEGER;
}

const provenanceSourceSchema = z.enum(["manual", "extractor", "llm", "import", "template", "sdk"]);

/** Происхождение изменения: кто/чем/на какой версии базы создан слой. */
export const projectProvenanceSchema = z.object({
  source: provenanceSourceSchema,
  tool: z.string().min(1).max(128).optional(),
  toolVersion: z.string().min(1).max(128).optional(),
  author: z.string().min(1).max(128).optional(),
  createdAt: z.string().min(1).max(64).optional(),
  baseContentHash: contentHashSchema.optional(),
  description: z.string().min(1).max(512).optional(),
});

/** JSON-значение для data/new-слоёв. */
export type ProjectJsonValue =
  | string
  | number
  | boolean
  | null
  | ProjectJsonValue[]
  | { [key: string]: ProjectJsonValue };

const jsonValueSchema: z.ZodType<ProjectJsonValue> = z.custom<ProjectJsonValue>(
  (value) => isSafeProjectJsonValue(value),
  { message: "expected a JSON value with finite numbers and without reserved keys (__proto__, constructor, prototype)" },
);

const projectJsonObjectSchema: z.ZodType<Record<string, ProjectJsonValue>> = z.custom<
  Record<string, ProjectJsonValue>
>(
  (value) =>
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) !== null &&
    isSafeProjectJsonValue(value),
  { message: "expected a JSON object without reserved keys (__proto__, constructor, prototype)" },
);

const changeBaseShape = {
  id: stableIdSchema,
  targetId: stableIdSchema,
  description: z.string().min(1).max(512).optional(),
};

// ---------------------------------------------------------------------------
// assets: замена/удаление ассетов базы по стабильному ID
// ---------------------------------------------------------------------------

const base64Schema = z
  .string()
  .min(1)
  .max(8 * 1024 * 1024)
  .regex(/^[A-Za-z0-9+/]+={0,2}$/, "expected base64 content");

const projectAssetReplacementSchema = z
  .object({
    path: assetPathSchema.optional(),
    kind: identifierSchema.optional(),
    mediaType: z
      .string()
      .min(3)
      .max(128)
      .regex(/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i, "expected media type like image/png")
      .optional(),
    bytes: z.number().int().nonnegative().optional(),
    sha256: z.string().regex(/^[0-9a-f]{64}$/, "expected lowercase hex sha256").optional(),
    dataBase64: base64Schema.optional(),
  })
  .superRefine((asset, ctx) => {
    if (
      asset.path === undefined &&
      asset.kind === undefined &&
      asset.mediaType === undefined &&
      asset.bytes === undefined &&
      asset.sha256 === undefined &&
      asset.dataBase64 === undefined
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "asset replacement requires at least one of path/kind/mediaType/bytes/sha256/dataBase64",
      });
    }
  });

export const projectAssetChangeSchema = z.discriminatedUnion("op", [
  z.object({
    ...changeBaseShape,
    op: z.literal("replace"),
    asset: projectAssetReplacementSchema,
  }),
  z.object({
    ...changeBaseShape,
    op: z.literal("remove"),
  }),
]);

// ---------------------------------------------------------------------------
// data: правка данных/таблиц/сущностей по стабильному ID
// ---------------------------------------------------------------------------

export const projectDataChangeSchema = z.discriminatedUnion("op", [
  z.object({
    ...changeBaseShape,
    op: z.literal("set"),
    path: dataPathSchema.optional(),
    value: jsonValueSchema,
  }),
  z.object({
    ...changeBaseShape,
    op: z.literal("patch"),
    path: dataPathSchema.optional(),
    value: jsonValueSchema,
  }),
  z.object({
    ...changeBaseShape,
    op: z.literal("delete"),
    path: dataPathSchema.optional(),
  }),
]);

// ---------------------------------------------------------------------------
// bindings: привязки сущностей/спрайтов/звука/сцен к стабильным ID
// ---------------------------------------------------------------------------

const bindingKindSchema = z.enum([
  "entity",
  "sprite",
  "sound",
  "scene",
  "palette",
  "logic",
  "memory",
  "hud",
  "other",
]);

const bindingPayloadSchema = z.object({
  kind: bindingKindSchema,
  targetId: stableIdSchema,
  sourceId: stableIdSchema.optional(),
  address: z.string().regex(/^0x[0-9a-fA-F]{1,8}$/).optional(),
  description: z.string().min(1).max(512).optional(),
});

export const projectBindingChangeSchema = z.discriminatedUnion("op", [
  z.object({
    ...changeBaseShape,
    op: z.literal("set"),
    binding: bindingPayloadSchema,
  }),
  z.object({
    ...changeBaseShape,
    op: z.literal("remove"),
  }),
]);

// ---------------------------------------------------------------------------
// hooks: пользовательский код на точках-хуках
// ---------------------------------------------------------------------------

const hookPayloadSchema = z.object({
  name: identifierSchema,
  point: z.string().min(1).max(192),
  kind: z.enum(["before", "after", "replace"]).default("before"),
  targetId: stableIdSchema.optional(),
  signature: z.string().min(1).max(256).optional(),
  handler: z.string().min(1).optional(),
  asset: assetPathSchema.optional(),
  description: z.string().min(1).max(512).optional(),
});

export const projectHookChangeSchema = z.union([
  z
    .object({
      ...changeBaseShape,
      op: z.literal("set"),
      hook: hookPayloadSchema,
    })
    .superRefine((change, ctx) => {
      if (change.hook.handler === undefined && change.hook.asset === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["hook"],
          message: "hook set requires handler code or asset",
        });
      }
    }),
  z.object({
    ...changeBaseShape,
    op: z.literal("remove"),
  }),
]);

// ---------------------------------------------------------------------------
// overrides: замена функции игры реализацией с тем же контрактом
// ---------------------------------------------------------------------------

const overridePayloadSchema = z.object({
  code: z.string().min(1).optional(),
  asset: assetPathSchema.optional(),
  /** Необязательные имя/адрес цели (альтернатива targetId `function:<name|address>`). */
  name: z.string().min(1).max(128).optional(),
  address: z.string().regex(/^0x[0-9a-fA-F]{1,8}$/).optional(),
  signature: z.string().min(1).max(256).optional(),
  /** Этап 13.3: контракт функции (входы/выходы/регистры/память). */
  contract: functionContractSchema.optional(),
  /** Наблюдения трассы для проверки контракта override при сборке. */
  traces: z.array(overrideTraceSampleSchema).default([]),
  description: z.string().min(1).max(512).optional(),
});

export const projectOverrideChangeSchema = z.union([
  z
    .object({
      ...changeBaseShape,
      op: z.literal("replace"),
      override: overridePayloadSchema,
    })
    .superRefine((change, ctx) => {
      if (change.override.code === undefined && change.override.asset === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["override"],
          message: "override replace requires code or asset",
        });
      }
    }),
  z.object({
    ...changeBaseShape,
    op: z.literal("remove"),
  }),
]);

// ---------------------------------------------------------------------------
// patches: правка открытой логики (читаемый TS/diff)
// ---------------------------------------------------------------------------

export const projectPatchChangeSchema = z.object({
  ...changeBaseShape,
  format: z.enum(["ts", "diff", "text"]).default("ts"),
  patch: z.string().min(1),
  /** Этап 13.5: необязательные имя/адрес цели для перебазирования при смене стабильного ID. */
  name: z.string().min(1).max(128).optional(),
  address: z.string().regex(/^0x[0-9a-fA-F]{1,8}$/).optional(),
});

// ---------------------------------------------------------------------------
// new: новые ассеты/сущности/сцены/механики и т. п.
// ---------------------------------------------------------------------------

export const NEW_PROJECT_ITEM_TYPES = [
  "asset",
  "palette",
  "sprite",
  "level",
  "scene",
  "entity",
  "function",
  "hook",
  "data",
  "mechanic",
  "other",
] as const;

export const projectNewChangeSchema = z.object({
  ...changeBaseShape,
  item: z.object({
    type: z.enum(NEW_PROJECT_ITEM_TYPES),
    definition: projectJsonObjectSchema.default({}),
  }),
});

// ---------------------------------------------------------------------------
// Слои
// ---------------------------------------------------------------------------

const layerBaseShape = {
  id: stableIdSchema,
  name: z.string().min(1).max(160),
  description: z.string().min(1).max(512).optional(),
  version: semverSchema,
  enabled: z.boolean().default(true),
  /** Порядок применения внутри одного kind (меньше — раньше). */
  order: z.number().int().nonnegative().default(0),
  provenance: projectProvenanceSchema,
  contentHash: contentHashSchema,
};

export const projectAssetsLayerSchema = z.object({
  ...layerBaseShape,
  kind: z.literal("assets"),
  changes: z.array(projectAssetChangeSchema).default([]),
});

export const projectDataLayerSchema = z.object({
  ...layerBaseShape,
  kind: z.literal("data"),
  changes: z.array(projectDataChangeSchema).default([]),
});

export const projectBindingsLayerSchema = z.object({
  ...layerBaseShape,
  kind: z.literal("bindings"),
  changes: z.array(projectBindingChangeSchema).default([]),
});

export const projectHooksLayerSchema = z.object({
  ...layerBaseShape,
  kind: z.literal("hooks"),
  changes: z.array(projectHookChangeSchema).default([]),
});

export const projectOverridesLayerSchema = z.object({
  ...layerBaseShape,
  kind: z.literal("overrides"),
  changes: z.array(projectOverrideChangeSchema).default([]),
});

export const projectPatchesLayerSchema = z.object({
  ...layerBaseShape,
  kind: z.literal("patches"),
  changes: z.array(projectPatchChangeSchema).default([]),
});

export const projectNewLayerSchema = z.object({
  ...layerBaseShape,
  kind: z.literal("new"),
  changes: z.array(projectNewChangeSchema).default([]),
});

export const projectLayerSchema = z.discriminatedUnion("kind", [
  projectAssetsLayerSchema,
  projectDataLayerSchema,
  projectBindingsLayerSchema,
  projectHooksLayerSchema,
  projectOverridesLayerSchema,
  projectPatchesLayerSchema,
  projectNewLayerSchema,
]);

// ---------------------------------------------------------------------------
// Политика конфликтов
// ---------------------------------------------------------------------------

/** Явное разрешение конфликта по targetId: какой слой побеждает. */
export const projectConflictResolutionSchema = z.object({
  id: stableIdSchema,
  targetId: stableIdSchema,
  kind: projectLayerKindSchema.optional(),
  layerId: stableIdSchema,
  note: z.string().min(1).max(512).optional(),
});

export const projectConflictPolicySchema = z.object({
  onConflict: z.enum(["error", "last-wins", "first-wins"]).default("error"),
  resolutions: z.array(projectConflictResolutionSchema).default([]),
});

// ---------------------------------------------------------------------------
// Project schema
// ---------------------------------------------------------------------------

const baseReferenceSchema = z.object({
  schemaVersion: z.literal(BASE_PACK_SCHEMA_VERSION),
  game: identifierSchema,
  contentHash: contentHashSchema,
  title: z.string().min(1).optional(),
});

function isSafeAssetPath(value: string): boolean {
  if (typeof value !== "string" || value.length === 0 || value.length > 512) return false;
  if (value.includes("\\") || value.includes("\0")) return false;
  if (value.startsWith("/") || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value)) return false;
  const segments = value.split("/");
  return segments.every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

const projectBaseSchema = z
  .object({
    schemaVersion: z.literal(PROJECT_SCHEMA_VERSION),
    id: identifierSchema,
    name: z.string().min(1).max(160),
    game: identifierSchema,
    version: semverSchema,
    /** Ссылка на неизменяемую базу: игра, версия схемы и contentHash Base Pack. */
    base: baseReferenceSchema,
    provenance: projectProvenanceSchema,
    layers: z.array(projectLayerSchema).default([]),
    conflictPolicy: projectConflictPolicySchema.default({}),
    warnings: z.array(z.string()).default([]),
    contentHash: contentHashSchema,
  })
  .superRefine((project, ctx) => {
    const issues: string[] = [];
    const add = (path: string, message: string) => issues.push(`${path}: ${message}`);

    if (project.base.game !== project.game) {
      add("base.game", `base game '${project.base.game}' does not match project game '${project.game}'`);
    }

    const layerById = new Map<string, z.output<typeof projectLayerSchema>>();
    project.layers.forEach((layer, index) => {
      if (layerById.has(layer.id)) add(`layers[${index}].id`, `duplicate layer id '${layer.id}'`);
      layerById.set(layer.id, layer);
    });

    const changesByTarget = new Map<string, Set<string>>();
    project.layers.forEach((layer, layerIndex) => {
      const changeIds = new Set<string>();
      const newTargets = new Set<string>();
      layer.changes.forEach((change, changeIndex) => {
        const path = `layers[${layerIndex}].changes[${changeIndex}]`;
        if (changeIds.has(change.id)) add(`${path}.id`, `duplicate change id '${change.id}' in layer '${layer.id}'`);
        changeIds.add(change.id);
        if (layer.kind === "new") {
          if (newTargets.has(change.targetId)) {
            add(`${path}.targetId`, `duplicate new item id '${change.targetId}' in layer '${layer.id}'`);
          }
          newTargets.add(change.targetId);
        }
        const key = `${layer.kind}:${change.targetId}`;
        let layers = changesByTarget.get(key);
        if (!layers) {
          layers = new Set<string>();
          changesByTarget.set(key, layers);
        }
        layers.add(layer.id);
      });
    });

    const resolutionIds = new Set<string>();
    const resolutionKeys = new Set<string>();
    project.conflictPolicy.resolutions.forEach((resolution, index) => {
      const path = `conflictPolicy.resolutions[${index}]`;
      if (resolutionIds.has(resolution.id)) add(`${path}.id`, `duplicate resolution id '${resolution.id}'`);
      resolutionIds.add(resolution.id);
      const key = `${resolution.kind ?? "*"}|${resolution.targetId}`;
      if (resolutionKeys.has(key)) {
        add(`${path}.targetId`, `duplicate resolution for '${resolution.targetId}' (${resolution.kind ?? "any kind"})`);
      }
      resolutionKeys.add(key);
      const layer = layerById.get(resolution.layerId);
      if (!layer) {
        add(`${path}.layerId`, `unknown layer id '${resolution.layerId}'`);
        return;
      }
      if (resolution.kind !== undefined && layer.kind !== resolution.kind) {
        add(
          `${path}.kind`,
          `layer '${resolution.layerId}' has kind '${layer.kind}', expected '${resolution.kind}'`,
        );
      }
      const targetKey = `${layer.kind}:${resolution.targetId}`;
      if (!changesByTarget.get(targetKey)?.has(resolution.layerId)) {
        add(
          `${path}.layerId`,
          `layer '${resolution.layerId}' does not modify target '${resolution.targetId}' (${layer.kind})`,
        );
      }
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

export type ProjectProvenance = z.output<typeof projectProvenanceSchema>;
export type ProjectAssetReplacement = z.output<typeof projectAssetReplacementSchema>;
export type ProjectAssetChange = z.output<typeof projectAssetChangeSchema>;
export type ProjectDataChange = z.output<typeof projectDataChangeSchema>;
export type ProjectBindingChange = z.output<typeof projectBindingChangeSchema>;
export type ProjectHookChange = z.output<typeof projectHookChangeSchema>;
export type ProjectOverrideChange = z.output<typeof projectOverrideChangeSchema>;
export type ProjectPatchChange = z.output<typeof projectPatchChangeSchema>;
export type ProjectNewChange = z.output<typeof projectNewChangeSchema>;
export type ProjectLayer = z.output<typeof projectLayerSchema>;
export type ProjectConflictResolution = z.output<typeof projectConflictResolutionSchema>;
export type ProjectConflictPolicy = z.output<typeof projectConflictPolicySchema>;
export type Project = z.output<typeof projectBaseSchema>;
export type ProjectChange =
  | ProjectAssetChange
  | ProjectDataChange
  | ProjectBindingChange
  | ProjectHookChange
  | ProjectOverrideChange
  | ProjectPatchChange
  | ProjectNewChange;

export interface ProjectValidationSuccess {
  success: true;
  project: Project;
}

export interface ProjectValidationFailure {
  success: false;
  errors: string[];
}

export type ProjectValidationResult = ProjectValidationSuccess | ProjectValidationFailure;

export class ProjectValidationError extends Error {
  readonly issues: string[];

  constructor(issues: string[]) {
    super(`Invalid project: ${issues.join("; ")}`);
    this.name = "ProjectValidationError";
    this.issues = issues;
  }
}

function formatZodIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const path = issue.path.length > 0 ? issue.path.join(".") : "(root)";
    return `${path}: ${issue.message}`;
  });
}

/** Проверяет contentHash слоёв и проекта (без повторного zod-parse). */
export function verifyProjectHashes(project: Project): string[] {
  const errors: string[] = [];
  project.layers.forEach((layer, index) => {
    const expected = computeElementContentHash(layer);
    if (layer.contentHash !== expected) {
      errors.push(
        `layers[${index}].contentHash: content hash mismatch (expected ${expected}, got ${layer.contentHash})`,
      );
    }
  });
  const { contentHash, ...withoutTopHash } = project;
  const expectedTop = computeContentHash(withoutTopHash);
  if (contentHash !== expectedTop) {
    errors.push(`contentHash: content hash mismatch (expected ${expectedTop}, got ${contentHash})`);
  }
  return errors;
}

/** Валидирует Project: схема, перекрёстные ссылки, разрешения и contentHash. */
export function validateProject(input: unknown): ProjectValidationResult {
  const parsed = projectBaseSchema.safeParse(input);
  if (!parsed.success) return { success: false, errors: formatZodIssues(parsed.error) };
  const project = parsed.data as unknown as Project;
  const hashErrors = verifyProjectHashes(project);
  if (hashErrors.length > 0) return { success: false, errors: hashErrors };
  return { success: true, project };
}

export function parseProject(input: unknown): Project {
  const result = validateProject(input);
  if (!result.success) throw new ProjectValidationError(result.errors);
  return result.project;
}

export function parseProjectJson(text: string): Project {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new ProjectValidationError([
      `JSON parse error: ${error instanceof Error ? error.message : String(error)}`,
    ]);
  }
  return parseProject(parsed);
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

function withPlaceholderHashes(input: unknown): unknown {
  const draft = clonePlain(input);
  if (!isRecord(draft)) return draft;
  draft.contentHash = ZERO_HASH;
  if (Array.isArray(draft.layers)) {
    for (const layer of draft.layers) {
      if (isRecord(layer)) layer.contentHash = ZERO_HASH;
    }
  }
  return draft;
}

/**
 * Нормализует Project и пересчитывает contentHash слоёв и верхнего уровня.
 * Идемпотентен: sealProject(sealProject(x)) даёт тот же contentHash.
 */
export function sealProject(input: unknown): Project {
  const normalized = projectBaseSchema.safeParse(withPlaceholderHashes(input));
  if (!normalized.success) throw new ProjectValidationError(formatZodIssues(normalized.error));
  const project = normalized.data as unknown as Project;
  for (const layer of project.layers) {
    layer.contentHash = computeElementContentHash(layer);
  }
  const { contentHash: _drop, ...withoutTopHash } = project;
  project.contentHash = computeContentHash(withoutTopHash);
  return parseProject(project);
}

// ---------------------------------------------------------------------------
// Порядок применения и разрешение конфликтов
// ---------------------------------------------------------------------------

/** Детерминированная сортировка слоёв: kind по каноническому порядку, затем order, затем id. */
export function sortProjectLayers<T extends Pick<ProjectLayer, "kind" | "order" | "id">>(layers: readonly T[]): T[] {
  return [...layers].sort((a, b) => {
    const rankDiff = projectLayerKindRank(a.kind) - projectLayerKindRank(b.kind);
    if (rankDiff !== 0) return rankDiff;
    if (a.order !== b.order) return a.order - b.order;
    if (a.id < b.id) return -1;
    if (a.id > b.id) return 1;
    return 0;
  });
}

export type ProjectConflictResolutionKind = "unresolved" | "explicit" | "last-wins" | "first-wins";

export interface ProjectConflict {
  id: string;
  kind: ProjectLayerKind;
  targetId: string;
  layerIds: string[];
  changeIds: string[];
  resolution: ProjectConflictResolutionKind;
  winnerLayerId?: string;
  resolutionId?: string;
}

export interface ProjectPlanEntry {
  layerId: string;
  layerKind: ProjectLayerKind;
  changeId: string;
  targetId: string;
  applied: boolean;
  supersededBy?: string;
}

export interface ProjectPlanLayer {
  id: string;
  kind: ProjectLayerKind;
  version: string;
  order: number;
  changes: number;
}

export interface ProjectPlan {
  /** Активные (enabled) слои в порядке применения. */
  layers: ProjectPlanLayer[];
  /** Все изменения активных слоёв с флагом применения. */
  entries: ProjectPlanEntry[];
  applied: ProjectPlanEntry[];
  skipped: ProjectPlanEntry[];
  conflicts: ProjectConflict[];
  unresolved: ProjectConflict[];
  ok: boolean;
}

/**
 * Строит план применения проекта: порядок слоёв, конфликты по (kind, targetId)
 * и победителей согласно conflictPolicy (явные resolutions → onConflict).
 * Конфликт — только между разными слоями; несколько изменений одного слоя
 * к одной цели применяются последовательно.
 */
export function resolveProjectPlan(project: Project): ProjectPlan {
  const activeLayers = sortProjectLayers(project.layers.filter((layer) => layer.enabled));
  const entries: ProjectPlanEntry[] = [];
  activeLayers.forEach((layer) => {
    for (const change of layer.changes) {
      entries.push({
        layerId: layer.id,
        layerKind: layer.kind,
        changeId: change.id,
        targetId: change.targetId,
        applied: true,
      });
    }
  });

  const resolutionByKey = new Map<string, ProjectConflictResolution>();
  for (const resolution of project.conflictPolicy.resolutions) {
    if (resolution.kind !== undefined) {
      resolutionByKey.set(`${resolution.kind}|${resolution.targetId}`, resolution);
    } else {
      resolutionByKey.set(`*|${resolution.targetId}`, resolution);
    }
  }

  const groups = new Map<string, ProjectPlanEntry[]>();
  for (const entry of entries) {
    const key = `${entry.layerKind}|${entry.targetId}`;
    let group = groups.get(key);
    if (!group) {
      group = [];
      groups.set(key, group);
    }
    group.push(entry);
  }

  const conflicts: ProjectConflict[] = [];
  for (const group of groups.values()) {
    const distinctLayers: string[] = [];
    for (const entry of group) {
      if (!distinctLayers.includes(entry.layerId)) distinctLayers.push(entry.layerId);
    }
    if (distinctLayers.length <= 1) continue;
    // distinctLayers уже в порядке применения (entries строились по activeLayers).
    const first = group[0];
    const kind = first.layerKind;
    const targetId = first.targetId;
    const conflictId = `conflict:${kind}:${targetId}`;
    const explicit = resolutionByKey.get(`${kind}|${targetId}`) ?? resolutionByKey.get(`*|${targetId}`);
    let resolution: ProjectConflictResolutionKind;
    let winnerLayerId: string | undefined;
    let resolutionId: string | undefined;

    if (explicit !== undefined && distinctLayers.includes(explicit.layerId)) {
      resolution = "explicit";
      winnerLayerId = explicit.layerId;
      resolutionId = explicit.id;
    } else if (project.conflictPolicy.onConflict === "last-wins") {
      resolution = "last-wins";
      winnerLayerId = distinctLayers[distinctLayers.length - 1];
    } else if (project.conflictPolicy.onConflict === "first-wins") {
      resolution = "first-wins";
      winnerLayerId = distinctLayers[0];
    } else {
      resolution = "unresolved";
    }

    const changeIds: string[] = [];
    for (const entry of group) {
      changeIds.push(entry.changeId);
      if (winnerLayerId === undefined) {
        entry.applied = false;
      } else if (entry.layerId !== winnerLayerId) {
        entry.applied = false;
        entry.supersededBy = winnerLayerId;
      }
    }
    const conflict: ProjectConflict = {
      id: conflictId,
      kind,
      targetId,
      layerIds: distinctLayers,
      changeIds,
      resolution,
      ...(winnerLayerId !== undefined ? { winnerLayerId } : {}),
      ...(resolutionId !== undefined ? { resolutionId } : {}),
    };
    conflicts.push(conflict);
  }

  // Детерминированный порядок конфликтов: kind rank, targetId.
  conflicts.sort((a, b) => {
    const rankDiff = projectLayerKindRank(a.kind) - projectLayerKindRank(b.kind);
    if (rankDiff !== 0) return rankDiff;
    if (a.targetId < b.targetId) return -1;
    if (a.targetId > b.targetId) return 1;
    return 0;
  });

  const applied = entries.filter((entry) => entry.applied);
  const skipped = entries.filter((entry) => !entry.applied);
  const unresolved = conflicts.filter((conflict) => conflict.resolution === "unresolved");

  return {
    layers: activeLayers.map((layer) => ({
      id: layer.id,
      kind: layer.kind,
      version: layer.version,
      order: layer.order,
      changes: layer.changes.length,
    })),
    entries,
    applied,
    skipped,
    conflicts,
    unresolved,
    ok: unresolved.length === 0,
  };
}

export interface CreateProjectOptions {
  id: string;
  name: string;
  version?: string;
  provenance: ProjectProvenance;
  layers?: unknown[];
  conflictPolicy?: unknown;
  warnings?: string[];
}

/** Создаёт пустой (или с готовыми слоями) Project, привязанный к конкретной Base Pack. */
export function createProjectForBase(
  base: Pick<BasePack, "game" | "contentHash" | "title">,
  options: CreateProjectOptions,
): Project {
  return sealProject({
    schemaVersion: PROJECT_SCHEMA_VERSION,
    id: options.id,
    name: options.name,
    game: base.game,
    version: options.version ?? "1.0.0",
    base: {
      schemaVersion: BASE_PACK_SCHEMA_VERSION,
      game: base.game,
      contentHash: base.contentHash,
      ...(base.title !== undefined ? { title: base.title } : {}),
    },
    provenance: options.provenance,
    layers: options.layers ?? [],
    conflictPolicy: options.conflictPolicy ?? { onConflict: "error", resolutions: [] },
    warnings: options.warnings ?? [],
  });
}

export interface ProjectBaseCompatibility {
  compatible: boolean;
  gameMatches: boolean;
  baseHashMatches: boolean;
  errors: string[];
}

/** Проверяет, что проект собран для данной Base Pack (перед применением/перебазированием). */
export function checkProjectBase(project: Project, base: Pick<BasePack, "game" | "contentHash">): ProjectBaseCompatibility {
  const errors: string[] = [];
  const gameMatches = project.game === base.game && project.base.game === base.game;
  if (!gameMatches) {
    errors.push(`project game '${project.game}' targets base game '${project.base.game}', got '${base.game}'`);
  }
  const baseHashMatches = project.base.contentHash === base.contentHash;
  if (!baseHashMatches) {
    errors.push(
      `project targets base contentHash ${project.base.contentHash}, got ${base.contentHash} (rebase required)`,
    );
  }
  return { compatible: gameMatches && baseHashMatches, gameMatches, baseHashMatches, errors };
}
