// Этап 15.3: бюджеты на игру (время, размер выходов, стоимость ИИ) и журнал использования.
// Браузерно-безопасные zod-схемы: конфиг `game-budgets-config` v1, журнал `game-usage` v1
// и отчёт `game-budgets` v1. Движок и файловая обвязка — в Extractor/CLI.

import { z } from "zod";
import { canonicalJson, sha256Hex } from "./content-hash.js";

export const GAME_BUDGETS_SCHEMA_VERSION = 1 as const;
export const GAME_BUDGETS_FORMAT = "game-budgets" as const;
export const GAME_BUDGETS_CONFIG_FORMAT = "game-budgets-config" as const;
export const GAME_USAGE_FORMAT = "game-usage" as const;
export const GAME_BUDGETS_SOURCE_ENGINE = "ai-gen-reverser" as const;
export const GAME_BUDGETS_SOURCE_VERSION = "0.1.0";

export const GAME_BUDGET_MAX_ENTRIES = 5_000;
export const GAME_USAGE_MAX_RECORDS = 100_000;
export const GAME_BUDGETS_MAX_CONFIG_GAMES = 10_000;
export const GAME_BUDGETS_MAX_WARNINGS = 256;
export const GAME_BUDGETS_MAX_STRING = 512;
export const GAME_BUDGETS_MAX_LIMIT = 1_000_000_000_000_000;
export const GAME_BUDGETS_MAX_COUNTER = Number.MAX_SAFE_INTEGER;

export const GAME_USAGE_SOURCES = [
  "process-all",
  "extract-all",
  "quality-passport",
  "studio-assistant",
  "manual",
  "other",
] as const;
export type GameUsageSource = (typeof GAME_USAGE_SOURCES)[number];

export const GAME_BUDGET_METRICS = ["time", "size", "ai-cost"] as const;
export type GameBudgetMetric = (typeof GAME_BUDGET_METRICS)[number];

export const GAME_BUDGET_UNITS = ["ms", "bytes", "micro-usd"] as const;
export type GameBudgetUnit = (typeof GAME_BUDGET_UNITS)[number];

export const GAME_BUDGET_ENTRY_STATUSES = ["within", "exceeded"] as const;
export type GameBudgetEntryStatus = (typeof GAME_BUDGET_ENTRY_STATUSES)[number];

/** Встроенный профиль по умолчанию: 10 минут, 512 МиБ выходов, 5 USD на ИИ. */
export const DEFAULT_GAME_BUDGET_LIMITS: GameBudgetLimits = {
  maxDurationMs: 10 * 60 * 1000,
  maxOutputBytes: 512 * 1024 * 1024,
  maxAiCostMicros: 5_000_000,
};

export class GameBudgetsValidationError extends Error {
  readonly issues: string[];
  constructor(issues: string[]) {
    super(`Invalid game-budgets document: ${issues.join("; ")}`);
    this.name = "GameBudgetsValidationError";
    this.issues = issues;
  }
}

const gameSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-z0-9][a-z0-9-]*$/, "expected game slug");
const counterSchema = z.number().int().min(0).max(GAME_BUDGETS_MAX_COUNTER);
const limitSchema = z.number().int().min(0).max(GAME_BUDGETS_MAX_LIMIT);
const warningSchema = z
  .string()
  .min(1)
  .max(GAME_BUDGETS_MAX_STRING)
  .regex(/^[^\u0000-\u001f\u007f]+$/, "control characters are not allowed");
const sha256Pattern = /^[0-9a-f]{64}$/;
const sha256Schema = z.string().regex(sha256Pattern, "expected lowercase sha256 hex");

export const gameBudgetLimitsSchema = z
  .object({
    maxDurationMs: limitSchema,
    maxOutputBytes: limitSchema,
    maxAiCostMicros: limitSchema,
  })
  .strict();

export type GameBudgetLimits = z.output<typeof gameBudgetLimitsSchema>;

export const gameBudgetOverrideSchema = z
  .object({
    game: gameSchema,
    maxDurationMs: limitSchema.optional(),
    maxOutputBytes: limitSchema.optional(),
    maxAiCostMicros: limitSchema.optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.maxDurationMs !== undefined ||
      value.maxOutputBytes !== undefined ||
      value.maxAiCostMicros !== undefined,
    "override must set at least one limit",
  );

export type GameBudgetOverride = z.output<typeof gameBudgetOverrideSchema>;

export const gameBudgetsConfigSchema = z
  .object({
    schemaVersion: z.literal(GAME_BUDGETS_SCHEMA_VERSION),
    format: z.literal(GAME_BUDGETS_CONFIG_FORMAT),
    default: gameBudgetLimitsSchema,
    games: z.array(gameBudgetOverrideSchema).max(GAME_BUDGETS_MAX_CONFIG_GAMES),
  })
  .strict();

export type GameBudgetsConfig = z.output<typeof gameBudgetsConfigSchema>;

export const gameUsageRecordSchema = z
  .object({
    game: gameSchema,
    source: z.enum(GAME_USAGE_SOURCES),
    durationMs: counterSchema,
    aiRequests: counterSchema,
    aiPromptTokens: counterSchema,
    aiCompletionTokens: counterSchema,
    aiCostMicros: counterSchema,
  })
  .strict();

export type GameUsageRecord = z.output<typeof gameUsageRecordSchema>;

export const gameUsageSchema = z
  .object({
    schemaVersion: z.literal(GAME_BUDGETS_SCHEMA_VERSION),
    format: z.literal(GAME_USAGE_FORMAT),
    records: z.array(gameUsageRecordSchema).max(GAME_USAGE_MAX_RECORDS),
  })
  .strict();

export type GameUsage = z.output<typeof gameUsageSchema>;

export const gameBudgetViolationSchema = z
  .object({
    metric: z.enum(GAME_BUDGET_METRICS),
    unit: z.enum(GAME_BUDGET_UNITS),
    limit: limitSchema,
    actual: counterSchema,
  })
  .strict();

export type GameBudgetViolation = z.output<typeof gameBudgetViolationSchema>;

export const gameBudgetUsageSchema = z
  .object({
    durationMs: counterSchema,
    outputBytes: counterSchema,
    aiCostMicros: counterSchema,
    aiRequests: counterSchema,
    aiPromptTokens: counterSchema,
    aiCompletionTokens: counterSchema,
  })
  .strict();

export type GameBudgetUsage = z.output<typeof gameBudgetUsageSchema>;

export interface GameBudgetEntry {
  game: string;
  limits: GameBudgetLimits;
  usage: GameBudgetUsage;
  status: GameBudgetEntryStatus;
  violations: GameBudgetViolation[];
  contentHash: string;
}

export interface GameBudgetsTotals {
  durationMs: number;
  outputBytes: number;
  aiCostMicros: number;
  aiRequests: number;
  aiPromptTokens: number;
  aiCompletionTokens: number;
}

export interface GameBudgetsSummary {
  total: number;
  within: number;
  exceeded: number;
  totals: GameBudgetsTotals;
  violations: { time: number; size: number; aiCost: number };
}

export interface GameBudgetsReport {
  schemaVersion: typeof GAME_BUDGETS_SCHEMA_VERSION;
  format: typeof GAME_BUDGETS_FORMAT;
  source: { engine: typeof GAME_BUDGETS_SOURCE_ENGINE; version: string };
  entries: GameBudgetEntry[];
  summary: GameBudgetsSummary;
  warnings: string[];
}

const usageSchema = gameBudgetUsageSchema;

const violationSchema = gameBudgetViolationSchema;

export const gameBudgetEntrySchema = z
  .object({
    game: gameSchema,
    limits: gameBudgetLimitsSchema,
    usage: usageSchema,
    status: z.enum(GAME_BUDGET_ENTRY_STATUSES),
    violations: z.array(violationSchema).max(GAME_BUDGET_METRICS.length),
    contentHash: sha256Schema,
  })
  .strict();

export const gameBudgetsTotalsSchema = z
  .object({
    durationMs: counterSchema,
    outputBytes: counterSchema,
    aiCostMicros: counterSchema,
    aiRequests: counterSchema,
    aiPromptTokens: counterSchema,
    aiCompletionTokens: counterSchema,
  })
  .strict();

export const gameBudgetsSummarySchema = z
  .object({
    total: counterSchema,
    within: counterSchema,
    exceeded: counterSchema,
    totals: gameBudgetsTotalsSchema,
    violations: z
      .object({
        time: counterSchema,
        size: counterSchema,
        aiCost: counterSchema,
      })
      .strict(),
  })
  .strict();

export const gameBudgetsReportSchema = z
  .object({
    schemaVersion: z.literal(GAME_BUDGETS_SCHEMA_VERSION),
    format: z.literal(GAME_BUDGETS_FORMAT),
    source: z
      .object({
        engine: z.literal(GAME_BUDGETS_SOURCE_ENGINE),
        version: z.string().min(1).max(64),
      })
      .strict(),
    entries: z.array(gameBudgetEntrySchema).max(GAME_BUDGET_MAX_ENTRIES),
    summary: gameBudgetsSummarySchema,
    warnings: z.array(warningSchema).max(GAME_BUDGETS_MAX_WARNINGS),
  })
  .strict();

/** Переводит десятичные USD (строку или число) в целые микро-доллары без float-ошибок. */
export function usdToMicros(value: string | number): number {
  const text = typeof value === "number" ? (Number.isFinite(value) ? String(value) : "") : value.trim();
  if (!/^\d+(?:\.\d{1,6})?$/.test(text)) {
    throw new GameBudgetsValidationError(["USD amount must be a non-negative decimal with at most 6 fractional digits"]);
  }
  const [whole, fraction = ""] = text.split(".");
  const micros = Number(whole) * 1_000_000 + Number(fraction.padEnd(6, "0"));
  if (!Number.isSafeInteger(micros) || micros > GAME_BUDGETS_MAX_LIMIT) {
    throw new GameBudgetsValidationError(["USD amount is out of range"]);
  }
  return micros;
}

/** Форматирует целые микро-доллары как USD-строку с 2..6 знаками после точки. */
export function formatMicrosUsd(micros: number): string {
  if (!Number.isSafeInteger(micros) || micros < 0) return "NaN";
  const whole = Math.floor(micros / 1_000_000);
  const fraction = String(micros % 1_000_000).padStart(6, "0").replace(/0+$/, "");
  return `$${whole}${fraction.length > 0 ? `.${fraction.padEnd(2, "0")}` : ".00"}`;
}

export function createEmptyGameUsage(): GameUsage {
  return { schemaVersion: GAME_BUDGETS_SCHEMA_VERSION, format: GAME_USAGE_FORMAT, records: [] };
}

export function createDefaultGameBudgetsConfig(): GameBudgetsConfig {
  return {
    schemaVersion: GAME_BUDGETS_SCHEMA_VERSION,
    format: GAME_BUDGETS_CONFIG_FORMAT,
    default: { ...DEFAULT_GAME_BUDGET_LIMITS },
    games: [],
  };
}

function formatIssues(error: z.ZodError): string[] {
  return error.issues.slice(0, 25).map((issue) => {
    const path = issue.path.length > 0 ? issue.path.join(".") : "(root)";
    return `${path}: ${issue.message}`.slice(0, 500);
  });
}

function preflightObject(value: unknown, maxEntriesField: string, maxEntries: number, issues: string[]): boolean {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    issues.push("(root): expected object");
    return false;
  }
  const record = value as Record<string, unknown>;
  const list = record[maxEntriesField];
  if (Array.isArray(list) && list.length > maxEntries) {
    issues.push(`${maxEntriesField}: exceeds ${maxEntries} entries`);
    return false;
  }
  return true;
}

export function validateGameBudgetsConfig(input: unknown): GameBudgetsConfig {
  const issues: string[] = [];
  if (preflightObject(input, "games", GAME_BUDGETS_MAX_CONFIG_GAMES, issues)) {
    const parsed = gameBudgetsConfigSchema.safeParse(input);
    if (parsed.success) {
      const seen = new Set<string>();
      for (const item of parsed.data.games) {
        if (seen.has(item.game)) issues.push(`games: duplicate game '${item.game}'`);
        seen.add(item.game);
      }
      if (issues.length === 0) return parsed.data;
    } else {
      issues.push(...formatIssues(parsed.error));
    }
  }
  throw new GameBudgetsValidationError(issues);
}

export function parseGameBudgetsConfigJson(text: string): GameBudgetsConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch (error) {
    throw new GameBudgetsValidationError([
      `invalid JSON: ${error instanceof Error ? error.message : String(error)}`.slice(0, 500),
    ]);
  }
  return validateGameBudgetsConfig(parsed);
}

export function stringifyGameBudgetsConfig(config: GameBudgetsConfig): string {
  return `${JSON.stringify(config, null, 2)}\n`;
}

export function validateGameUsage(input: unknown): GameUsage {
  const issues: string[] = [];
  if (preflightObject(input, "records", GAME_USAGE_MAX_RECORDS, issues)) {
    const parsed = gameUsageSchema.safeParse(input);
    if (parsed.success) return parsed.data;
    issues.push(...formatIssues(parsed.error));
  }
  throw new GameBudgetsValidationError(issues);
}

export function parseGameUsageJson(text: string): GameUsage {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch (error) {
    throw new GameBudgetsValidationError([
      `invalid JSON: ${error instanceof Error ? error.message : String(error)}`.slice(0, 500),
    ]);
  }
  return validateGameUsage(parsed);
}

export function stringifyGameUsage(usage: GameUsage): string {
  return `${JSON.stringify(usage, null, 2)}\n`;
}

/** Хэш записи бюджета без поля contentHash (канонический JSON + SHA-256). */
export function computeGameBudgetEntryHash(entry: Omit<GameBudgetEntry, "contentHash"> | GameBudgetEntry): string {
  const { contentHash: _omitted, ...rest } = entry as GameBudgetEntry;
  return sha256Hex(canonicalJson(rest));
}

export function validateGameBudgetsReport(input: unknown): GameBudgetsReport {
  const issues: string[] = [];
  if (preflightObject(input, "entries", GAME_BUDGET_MAX_ENTRIES, issues)) {
    const parsed = gameBudgetsReportSchema.safeParse(input);
    if (!parsed.success) {
      issues.push(...formatIssues(parsed.error));
    } else {
      const report = parsed.data;
      let previousGame: string | null = null;
      const totals: GameBudgetsTotals = {
        durationMs: 0,
        outputBytes: 0,
        aiCostMicros: 0,
        aiRequests: 0,
        aiPromptTokens: 0,
        aiCompletionTokens: 0,
      };
      const violationCounts = { time: 0, size: 0, aiCost: 0 };
      let within = 0;
      let exceeded = 0;
      report.entries.forEach((entry, index) => {
        const label = `entries[${index}]`;
        if (previousGame !== null && entry.game <= previousGame) {
          issues.push(`${label}.game: entries must be strictly sorted by game without duplicates`);
        }
        previousGame = entry.game;
        const expectedViolations: GameBudgetViolation[] = [];
        if (entry.usage.durationMs > entry.limits.maxDurationMs) {
          expectedViolations.push({
            metric: "time",
            unit: "ms",
            limit: entry.limits.maxDurationMs,
            actual: entry.usage.durationMs,
          });
        }
        if (entry.usage.outputBytes > entry.limits.maxOutputBytes) {
          expectedViolations.push({
            metric: "size",
            unit: "bytes",
            limit: entry.limits.maxOutputBytes,
            actual: entry.usage.outputBytes,
          });
        }
        if (entry.usage.aiCostMicros > entry.limits.maxAiCostMicros) {
          expectedViolations.push({
            metric: "ai-cost",
            unit: "micro-usd",
            limit: entry.limits.maxAiCostMicros,
            actual: entry.usage.aiCostMicros,
          });
        }
        const sameViolations =
          entry.violations.length === expectedViolations.length &&
          entry.violations.every((violation, violationIndex) => {
            const expected = expectedViolations[violationIndex]!;
            return (
              violation.metric === expected.metric &&
              violation.unit === expected.unit &&
              violation.limit === expected.limit &&
              violation.actual === expected.actual
            );
          });
        if (!sameViolations) {
          issues.push(`${label}.violations: does not match limits and usage`);
        }
        const expectedStatus: GameBudgetEntryStatus = expectedViolations.length > 0 ? "exceeded" : "within";
        if (entry.status !== expectedStatus) {
          issues.push(`${label}.status: expected '${expectedStatus}'`);
        }
        if (entry.contentHash !== computeGameBudgetEntryHash(entry)) {
          issues.push(`${label}.contentHash: does not match entry content`);
        }
        if (entry.status === "within") within += 1;
        else exceeded += 1;
        totals.durationMs += entry.usage.durationMs;
        totals.outputBytes += entry.usage.outputBytes;
        totals.aiCostMicros += entry.usage.aiCostMicros;
        totals.aiRequests += entry.usage.aiRequests;
        totals.aiPromptTokens += entry.usage.aiPromptTokens;
        totals.aiCompletionTokens += entry.usage.aiCompletionTokens;
        for (const violation of entry.violations) {
          if (violation.metric === "time") violationCounts.time += 1;
          else if (violation.metric === "size") violationCounts.size += 1;
          else violationCounts.aiCost += 1;
        }
      });
      for (const key of Object.keys(totals) as Array<keyof GameBudgetsTotals>) {
        if (!Number.isSafeInteger(totals[key])) issues.push(`summary.totals.${key}: exceeds safe integer range`);
      }
      const summary = report.summary;
      if (summary.total !== report.entries.length) issues.push("summary.total: does not match entries");
      if (summary.within !== within) issues.push("summary.within: does not match entries");
      if (summary.exceeded !== exceeded) issues.push("summary.exceeded: does not match entries");
      for (const key of Object.keys(totals) as Array<keyof GameBudgetsTotals>) {
        if (summary.totals[key] !== totals[key]) issues.push(`summary.totals.${key}: does not match entries`);
      }
      for (const key of Object.keys(violationCounts) as Array<keyof typeof violationCounts>) {
        if (summary.violations[key] !== violationCounts[key]) {
          issues.push(`summary.violations.${key}: does not match entries`);
        }
      }
      if (issues.length === 0) return report;
    }
  }
  throw new GameBudgetsValidationError(issues);
}

export function parseGameBudgetsReportJson(text: string): GameBudgetsReport {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch (error) {
    throw new GameBudgetsValidationError([
      `invalid JSON: ${error instanceof Error ? error.message : String(error)}`.slice(0, 500),
    ]);
  }
  return validateGameBudgetsReport(parsed);
}

export function stringifyGameBudgetsReport(report: GameBudgetsReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}
