// Этап 15.1: контракт очереди «обработать всё» (`process-queue` v1) и её кэша по хэшу ROM.
// Браузерно-безопасные zod-схемы без Node-builtins; движок и CLI — в Extractor/корневом CLI.

import { z } from "zod";
import { sha256Hex } from "./content-hash.js";

export const PROCESS_QUEUE_SCHEMA_VERSION = 1 as const;
export const PROCESS_QUEUE_FORMAT = "process-queue" as const;
export const PROCESS_QUEUE_CACHE_FORMAT = "process-queue-cache" as const;
export const PROCESS_QUEUE_SOURCE_ENGINE = "ai-gen-reverser" as const;
export const PROCESS_QUEUE_SOURCE_VERSION = "0.1.0";
/** Версия конвейера обработки: входит в ключ кэша, смена инвалидирует старые записи. */
export const PROCESS_QUEUE_PIPELINE_VERSION = 1 as const;

export const PROCESS_QUEUE_MODES = ["exact", "remake"] as const;
export type ProcessQueueMode = (typeof PROCESS_QUEUE_MODES)[number];

export const PROCESS_QUEUE_STATUSES = ["done", "cached", "duplicate", "failed", "pending"] as const;
export type ProcessQueueStatus = (typeof PROCESS_QUEUE_STATUSES)[number];

export const PROCESS_QUEUE_DEFAULT_JOBS = 1;
export const PROCESS_QUEUE_MAX_JOBS = 16;
export const PROCESS_QUEUE_MAX_ENTRIES = 100_000;
export const PROCESS_QUEUE_MAX_OUTPUTS = 64;
export const PROCESS_QUEUE_MAX_PATH_LENGTH = 512;
export const PROCESS_QUEUE_MAX_ERROR_LENGTH = 1024;
export const PROCESS_QUEUE_MAX_GAME_LENGTH = 128;
/** Верхняя граница размера ROM для очереди (ROM Genesis заведомо меньше 16 МиБ). */
export const PROCESS_QUEUE_MAX_ROM_BYTES = 32 * 1024 * 1024;

export class ProcessQueueValidationError extends Error {
  readonly issues: string[];
  constructor(issues: string[]) {
    super(`Invalid process-queue document: ${issues.join("; ")}`);
    this.name = "ProcessQueueValidationError";
    this.issues = issues;
  }
}

const sha256Pattern = /^[0-9a-f]{64}$/;
const sha256Schema = z.string().regex(sha256Pattern, "expected lowercase sha256 hex");
const nonNegativeInt = z.number().int().min(0);
const gameSchema = z
  .string()
  .min(1)
  .max(PROCESS_QUEUE_MAX_GAME_LENGTH)
  .regex(/^[a-z0-9][a-z0-9-]*$/, "expected game slug");
const errorTextSchema = z.string().min(1).max(PROCESS_QUEUE_MAX_ERROR_LENGTH);
const sourceSchema = z
  .object({
    engine: z.literal(PROCESS_QUEUE_SOURCE_ENGINE),
    version: z.string().min(1).max(64),
  })
  .strict();

function isSafeRelativePath(value: string, prefix?: string): boolean {
  if (typeof value !== "string" || value.length === 0 || value.length > PROCESS_QUEUE_MAX_PATH_LENGTH) return false;
  if (value.includes("\\") || value.includes("\0")) return false;
  if (value.startsWith("/") || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value)) return false;
  const segments = value.split("/");
  if (segments.some((segment) => segment.length === 0 || segment === "." || segment === ".." || segment.length > 255)) {
    return false;
  }
  if (prefix !== undefined && !value.startsWith(prefix)) return false;
  return true;
}

const romPathSchema = z
  .string()
  .min(1)
  .max(PROCESS_QUEUE_MAX_PATH_LENGTH)
  .refine((value) => isSafeRelativePath(value), "expected safe workspace-relative POSIX path");

const outputPathSchema = z
  .string()
  .min(1)
  .max(PROCESS_QUEUE_MAX_PATH_LENGTH)
  .refine((value) => isSafeRelativePath(value, "extracted/"), "expected safe path under extracted/");

const romRefSchema = z
  .object({
    size: z.number().int().min(0).max(PROCESS_QUEUE_MAX_ROM_BYTES),
    sha256: sha256Schema,
  })
  .strict();

/**
 * Ключ кэша по хэшу ROM, режиму и целевому каталогу игры (`extracted/<game>/`):
 * одинаковое содержимое в одном режиме переиспользует результат независимо от имени файла.
 */
export function processQueueCacheKey(
  romSha256: string,
  mode: ProcessQueueMode,
  game: string,
  pipelineVersion: number = PROCESS_QUEUE_PIPELINE_VERSION,
): string {
  if (!sha256Pattern.test(romSha256)) throw new ProcessQueueValidationError(["romSha256 must be lowercase sha256 hex"]);
  if (!(PROCESS_QUEUE_MODES as readonly string[]).includes(mode)) {
    throw new ProcessQueueValidationError([`unsupported mode: ${String(mode)}`]);
  }
  if (!/^[a-z0-9][a-z0-9-]{0,127}$/.test(game)) {
    throw new ProcessQueueValidationError([`invalid game slug: ${String(game)}`]);
  }
  if (!Number.isInteger(pipelineVersion) || pipelineVersion < 1) {
    throw new ProcessQueueValidationError([`invalid pipeline version: ${String(pipelineVersion)}`]);
  }
  return sha256Hex(`process-queue:v${pipelineVersion}:${mode}:${game}:${romSha256}`);
}

/** Проверка безопасного относительного POSIX-пути записи очереди (id/romPath). */
export function isSafeProcessQueueEntryPath(value: string): boolean {
  return isSafeRelativePath(value);
}

export interface ProcessQueueEntryReport {
  id: string;
  mode: ProcessQueueMode;
  cacheKey: string;
  rom: { size: number; sha256: string };
  game: string | null;
  status: ProcessQueueStatus;
  error: string | null;
  outputs: string[];
}

export interface ProcessQueueSummary {
  total: number;
  done: number;
  cached: number;
  duplicate: number;
  failed: number;
  pending: number;
}

export interface ProcessQueueReport {
  schemaVersion: typeof PROCESS_QUEUE_SCHEMA_VERSION;
  format: typeof PROCESS_QUEUE_FORMAT;
  source: { engine: typeof PROCESS_QUEUE_SOURCE_ENGINE; version: string };
  config: { mode: ProcessQueueMode; jobs: number; force: boolean; dryRun: boolean };
  entries: ProcessQueueEntryReport[];
  summary: ProcessQueueSummary;
}

export interface ProcessQueueCacheRecord {
  cacheKey: string;
  romSha256: string;
  mode: ProcessQueueMode;
  game: string;
  outputs: string[];
}

export interface ProcessQueueCache {
  schemaVersion: typeof PROCESS_QUEUE_SCHEMA_VERSION;
  format: typeof PROCESS_QUEUE_CACHE_FORMAT;
  source: { engine: typeof PROCESS_QUEUE_SOURCE_ENGINE; version: string };
  /** Версия конвейера, которым записаны ключи; при несовпадении с текущей кэш игнорируется. */
  pipelineVersion: number;
  records: ProcessQueueCacheRecord[];
}

export function summarizeProcessQueueEntries(entries: readonly ProcessQueueEntryReport[]): ProcessQueueSummary {
  const summary: ProcessQueueSummary = { total: entries.length, done: 0, cached: 0, duplicate: 0, failed: 0, pending: 0 };
  for (const entry of entries) summary[entry.status] += 1;
  return summary;
}

const successStatuses: ReadonlySet<ProcessQueueStatus> = new Set(["done", "cached", "duplicate"]);

const entrySchema = z
  .object({
    id: romPathSchema,
    mode: z.enum(PROCESS_QUEUE_MODES),
    cacheKey: sha256Schema,
    rom: romRefSchema,
    game: gameSchema.nullable(),
    status: z.enum(PROCESS_QUEUE_STATUSES),
    error: errorTextSchema.nullable(),
    outputs: z.array(outputPathSchema).max(PROCESS_QUEUE_MAX_OUTPUTS),
  })
  .strict();

export const processQueueReportSchema = z
  .object({
    schemaVersion: z.literal(PROCESS_QUEUE_SCHEMA_VERSION),
    format: z.literal(PROCESS_QUEUE_FORMAT),
    source: sourceSchema,
    config: z
      .object({
        mode: z.enum(PROCESS_QUEUE_MODES),
        jobs: z.number().int().min(1).max(PROCESS_QUEUE_MAX_JOBS),
        force: z.boolean(),
        dryRun: z.boolean(),
      })
      .strict(),
    entries: z.array(entrySchema).max(PROCESS_QUEUE_MAX_ENTRIES),
    summary: z
      .object({
        total: nonNegativeInt,
        done: nonNegativeInt,
        cached: nonNegativeInt,
        duplicate: nonNegativeInt,
        failed: nonNegativeInt,
        pending: nonNegativeInt,
      })
      .strict(),
  })
  .strict()
  .superRefine((report, ctx) => {
    const ids = new Set<string>();
    for (const [index, entry] of report.entries.entries()) {
      const where = `entries[${index}]`;
      if (ids.has(entry.id)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["entries", index, "id"], message: "duplicate entry id" });
      ids.add(entry.id);
      if (entry.mode !== report.config.mode) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["entries", index, "mode"], message: "entry mode differs from config.mode" });
      }
      if (entry.game !== null) {
        const expectedKey = processQueueCacheKey(entry.rom.sha256, entry.mode, entry.game);
        if (entry.cacheKey !== expectedKey) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["entries", index, "cacheKey"], message: "cacheKey does not match rom sha256/mode/game" });
        }
      }
      if (successStatuses.has(entry.status)) {
        if (entry.game === null) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["entries", index, "game"], message: "successful entry requires game" });
        }
        if (entry.error !== null) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["entries", index, "error"], message: "successful entry must not carry error" });
        }
        if (entry.outputs.length === 0) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["entries", index, "outputs"], message: "successful entry requires outputs" });
        }
        if (new Set(entry.outputs).size !== entry.outputs.length) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["entries", index, "outputs"], message: "outputs must be unique" });
        }
        if (entry.game !== null) {
          const prefix = `extracted/${entry.game}/`;
          for (const output of entry.outputs) {
            if (!output.startsWith(prefix)) {
              ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["entries", index, "outputs"],
                message: `output must be under ${prefix}`,
              });
            }
          }
        }
      } else if (entry.status === "failed") {
        if (entry.error === null) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["entries", index, "error"], message: "failed entry requires error" });
        }
        if (entry.outputs.length > 0) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["entries", index, "outputs"], message: "failed entry must not carry outputs" });
        }
      } else {
        if (entry.error !== null) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["entries", index, "error"], message: "pending entry must not carry error" });
        }
        if (entry.outputs.length > 0) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["entries", index, "outputs"], message: "pending entry must not carry outputs" });
        }
      }
    }
    const expected = summarizeProcessQueueEntries(report.entries);
    for (const key of Object.keys(expected) as Array<keyof ProcessQueueSummary>) {
      if (report.summary[key] !== expected[key]) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["summary", key],
          message: `summary ${key} must equal ${expected[key]} (entries recount)`,
        });
      }
    }
  });

const cacheRecordSchema = z
  .object({
    cacheKey: sha256Schema,
    romSha256: sha256Schema,
    mode: z.enum(PROCESS_QUEUE_MODES),
    game: gameSchema,
    outputs: z.array(outputPathSchema).min(1).max(PROCESS_QUEUE_MAX_OUTPUTS),
  })
  .strict();

export const processQueueCacheSchema = z
  .object({
    schemaVersion: z.literal(PROCESS_QUEUE_SCHEMA_VERSION),
    format: z.literal(PROCESS_QUEUE_CACHE_FORMAT),
    source: sourceSchema,
    pipelineVersion: z.number().int().min(1).max(1_000_000),
    records: z.array(cacheRecordSchema).max(PROCESS_QUEUE_MAX_ENTRIES),
  })
  .strict()
  .superRefine((cache, ctx) => {
    let previous: string | null = null;
    for (const [index, record] of cache.records.entries()) {
      const expectedKey = processQueueCacheKey(record.romSha256, record.mode, record.game, cache.pipelineVersion);
      if (record.cacheKey !== expectedKey) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["records", index, "cacheKey"], message: "cacheKey does not match romSha256/mode/game" });
      }
      if (previous !== null && !(previous < record.cacheKey)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["records", index, "cacheKey"],
          message: "records must be strictly sorted by cacheKey without duplicates",
        });
      }
      previous = record.cacheKey;
      if (new Set(record.outputs).size !== record.outputs.length) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["records", index, "outputs"], message: "outputs must be unique" });
      }
      const prefix = `extracted/${record.game}/`;
      for (const output of record.outputs) {
        if (!output.startsWith(prefix)) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["records", index, "outputs"], message: `output must be under ${prefix}` });
        }
      }
    }
  });

export function createEmptyProcessQueueCache(): ProcessQueueCache {
  return {
    schemaVersion: PROCESS_QUEUE_SCHEMA_VERSION,
    format: PROCESS_QUEUE_CACHE_FORMAT,
    source: { engine: PROCESS_QUEUE_SOURCE_ENGINE, version: PROCESS_QUEUE_SOURCE_VERSION },
    pipelineVersion: PROCESS_QUEUE_PIPELINE_VERSION,
    records: [],
  };
}

function formatZodIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const where = issue.path.length > 0 ? issue.path.join(".") : "(root)";
    return `${where}: ${issue.message}`;
  });
}

function parseJsonInput(text: string, label: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new ProcessQueueValidationError([`${label}: invalid JSON (${error instanceof Error ? error.message : String(error)})`]);
  }
}

export function validateProcessQueueReport(value: unknown): ProcessQueueReport {
  const parsed = processQueueReportSchema.safeParse(value);
  if (!parsed.success) throw new ProcessQueueValidationError(formatZodIssues(parsed.error));
  return parsed.data;
}

export function parseProcessQueueReportJson(text: string): ProcessQueueReport {
  return validateProcessQueueReport(parseJsonInput(text, "process-queue report"));
}

export function stringifyProcessQueueReport(report: ProcessQueueReport): string {
  return `${JSON.stringify(validateProcessQueueReport(report), null, 2)}\n`;
}

export function validateProcessQueueCache(value: unknown): ProcessQueueCache {
  const parsed = processQueueCacheSchema.safeParse(value);
  if (!parsed.success) throw new ProcessQueueValidationError(formatZodIssues(parsed.error));
  return parsed.data;
}

export function parseProcessQueueCacheJson(text: string): ProcessQueueCache {
  return validateProcessQueueCache(parseJsonInput(text, "process-queue cache"));
}

export function stringifyProcessQueueCache(cache: ProcessQueueCache): string {
  return `${JSON.stringify(validateProcessQueueCache(cache), null, 2)}\n`;
}
