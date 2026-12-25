// Этап 13.1: контракт отчёта разметки изменяемости (mutability-markup v1).
// Отчёт браузерно-безопасен (zod + чистый TS) и переносится в Base Pack как
// markup (сущности/функции/привязки памяти/события/точки-хуки). ROM-полей нет.

import { z } from "zod";
import { canonicalJson, sha256Hex } from "./content-hash.js";
import {
  basePackMarkupDraftSchema,
  isStableId,
  type BasePackMarkup,
  type BasePackMarkupDraft,
} from "./base-pack.js";

export const MUTABILITY_MARKUP_SCHEMA_VERSION = 1 as const;
export const MUTABILITY_MARKUP_FORMAT = "mutability-markup" as const;

const identifierSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "must contain only letters, digits, '.', '_' or '-'");
const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/, "expected lowercase sha256 hex");
const nonNegativeInt = z.number().int().min(0);
const positiveInt = z.number().int().positive();

export const mutabilityMarkupTraceConfigSchema = z
  .object({
    enabled: z.boolean(),
    iterations: positiveInt,
    frames: positiveInt,
    seed: nonNegativeInt,
    maxStepsPerRun: positiveInt,
    region: z.enum(["ntsc", "pal"]),
    maxMemoryRecords: positiveInt,
  })
  .strict();

export const mutabilityMarkupLimitsSchema = z
  .object({
    maxFunctions: positiveInt,
    maxBindings: positiveInt,
    maxEvents: positiveInt,
    maxHooks: positiveInt,
  })
  .strict();

export const mutabilityMarkupConfigSchema = z
  .object({
    trace: mutabilityMarkupTraceConfigSchema,
    limits: mutabilityMarkupLimitsSchema,
  })
  .strict();

export const mutabilityMarkupTraceRunSchema = z
  .object({
    id: z.string().min(1),
    frames: nonNegativeInt,
    steps: nonNegativeInt,
    cycles: nonNegativeInt,
    stopReason: z.string().min(1),
    ramReads: nonNegativeInt,
    ramWrites: nonNegativeInt,
    uniqueRamAddresses: nonNegativeInt,
    executedInstructions: nonNegativeInt,
    truncated: z.boolean(),
  })
  .strict();

export const mutabilityMarkupSourcesSchema = z
  .object({
    config: z
      .object({
        provided: z.boolean(),
        id: z.string().min(1).optional(),
        name: z.string().min(1).optional(),
        knownAddresses: nonNegativeInt,
        logicFunctions: nonNegativeInt,
        logicTables: nonNegativeInt,
        logicConstants: nonNegativeInt,
        entryPoints: nonNegativeInt,
        gameplayEntities: nonNegativeInt,
        gameplayTables: nonNegativeInt,
      })
      .strict(),
    codeMap: z
      .object({
        enabled: z.boolean(),
        functionCount: nonNegativeInt,
        namedFunctionCount: nonNegativeInt,
        traceReachedFunctionCount: nonNegativeInt,
      })
      .strict(),
    trace: z
      .object({
        enabled: z.boolean(),
        iterations: nonNegativeInt,
        frames: nonNegativeInt,
        seed: nonNegativeInt,
        maxStepsPerRun: positiveInt,
        region: z.enum(["ntsc", "pal"]),
        maxMemoryRecords: positiveInt,
        runs: z.array(mutabilityMarkupTraceRunSchema),
        ramReads: nonNegativeInt,
        ramWrites: nonNegativeInt,
        uniqueRamAddresses: nonNegativeInt,
        truncatedRuns: nonNegativeInt,
      })
      .strict(),
  })
  .strict();

export const mutabilityMarkupSummarySchema = z
  .object({
    entities: nonNegativeInt,
    functions: nonNegativeInt,
    namedFunctions: nonNegativeInt,
    traceReachedFunctions: nonNegativeInt,
    bindings: nonNegativeInt,
    memoryBindings: nonNegativeInt,
    events: nonNegativeInt,
    hooks: nonNegativeInt,
    traceMemoryAddresses: nonNegativeInt,
    truncatedTraceRuns: nonNegativeInt,
  })
  .strict();

const baseMutabilityMarkupReportSchema = z
  .object({
    schemaVersion: z.literal(MUTABILITY_MARKUP_SCHEMA_VERSION),
    format: z.literal(MUTABILITY_MARKUP_FORMAT),
    source: z.object({ engine: z.string().min(1), version: z.string().min(1) }).strict(),
    game: identifierSchema.optional(),
    rom: z.object({ size: positiveInt, sha256: sha256Schema }).strict(),
    mode: z.enum(["configured", "trace", "mixed", "static"]),
    config: mutabilityMarkupConfigSchema,
    markup: basePackMarkupDraftSchema,
    sources: mutabilityMarkupSourcesSchema,
    summary: mutabilityMarkupSummarySchema,
    warnings: z.array(z.string().min(1)),
  })
  .strict();

function formatZodIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const path = issue.path.length > 0 ? issue.path.join(".") : "(root)";
    return `${path}: ${issue.message}`;
  });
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
    for (const bracket of match[2].matchAll(/\[(\d+)\]/g)) parts.push(Number(bracket[1]));
  }
  return parts;
}

function checkMarkupReferences(markup: BasePackMarkupDraft): string[] {
  const issues: string[] = [];
  const add = (path: string, message: string) => issues.push(`${path}: ${message}`);
  const unique = (items: Array<{ id: string }>, array: string) => {
    const ids = new Set<string>();
    items.forEach((item, index) => {
      if (ids.has(item.id)) add(`markup.${array}[${index}].id`, `duplicate id '${item.id}'`);
      ids.add(item.id);
    });
    return ids;
  };
  const entityIds = unique(markup.entities, "entities");
  const functionIds = unique(markup.functions, "functions");
  const eventIds = unique(markup.events, "events");
  const bindingIds = unique(markup.bindings, "bindings");
  const hookIds = unique(markup.hooks, "hooks");
  const knownIds = new Set<string>([
    ...entityIds,
    ...functionIds,
    ...eventIds,
    ...bindingIds,
    ...hookIds,
  ]);

  markup.functions.forEach((fn, index) => {
    if (fn.endAddress !== undefined) {
      if (Number.parseInt(fn.endAddress.slice(2), 16) < Number.parseInt(fn.address.slice(2), 16)) {
        add(`markup.functions[${index}].endAddress`, "endAddress is before address");
      }
    }
    if (fn.implementation === "open" && fn.openLogicId === undefined) {
      add(`markup.functions[${index}].openLogicId`, "open function requires openLogicId");
    }
  });
  markup.events.forEach((event, index) => {
    if (event.targetId !== undefined && !knownIds.has(event.targetId)) {
      add(`markup.events[${index}].targetId`, `unknown stable id '${event.targetId}'`);
    }
  });
  markup.bindings.forEach((binding, index) => {
    if (binding.targetId !== undefined && !knownIds.has(binding.targetId)) {
      add(`markup.bindings[${index}].targetId`, `unknown stable id '${binding.targetId}'`);
    }
    if (binding.sourceId !== undefined && !knownIds.has(binding.sourceId)) {
      add(`markup.bindings[${index}].sourceId`, `unknown stable id '${binding.sourceId}'`);
    }
    if (binding.address !== undefined && binding.endAddress !== undefined) {
      if (Number.parseInt(binding.endAddress.slice(2), 16) < Number.parseInt(binding.address.slice(2), 16)) {
        add(`markup.bindings[${index}].endAddress`, "endAddress is before address");
      }
    }
  });
  markup.hooks.forEach((hook, index) => {
    if (hook.targetId !== undefined && !knownIds.has(hook.targetId)) {
      add(`markup.hooks[${index}].targetId`, `unknown stable id '${hook.targetId}'`);
    }
    if (hook.eventId !== undefined && !eventIds.has(hook.eventId)) {
      add(`markup.hooks[${index}].eventId`, `unknown event id '${hook.eventId}'`);
    }
  });
  return issues;
}

export const mutabilityMarkupReportSchema = baseMutabilityMarkupReportSchema.superRefine((report, ctx) => {
  const issues: string[] = [];
  const add = (path: string, message: string) => issues.push(`${path}: ${message}`);

  if (report.game !== undefined && !identifierSchema.safeParse(report.game).success) {
    add("game", "invalid game id");
  }
  for (const issue of checkMarkupReferences(report.markup)) issues.push(issue);

  const markup = report.markup;
  const expectedMemoryBindings = markup.bindings.filter((binding) => binding.kind === "memory").length;
  const expected = {
    entities: markup.entities.length,
    functions: markup.functions.length,
    namedFunctions: markup.functions.filter((fn) => !/^sub_/i.test(fn.name)).length,
    traceReachedFunctions: markup.functions.filter((fn) => fn.source === "trace").length,
    bindings: markup.bindings.length,
    memoryBindings: expectedMemoryBindings,
    events: markup.events.length,
    hooks: markup.hooks.length,
    traceMemoryAddresses: report.sources.trace.uniqueRamAddresses,
    truncatedTraceRuns: report.sources.trace.truncatedRuns,
  };
  for (const [key, value] of Object.entries(expected)) {
    const actual = report.summary[key as keyof typeof report.summary];
    if (actual !== value) add(`summary.${key}`, `expected ${value}, got ${actual}`);
  }

  const traceRuns = report.sources.trace.runs;
  if (traceRuns.length !== (report.sources.trace.enabled ? report.sources.trace.iterations : 0)) {
    add(
      "sources.trace.runs",
      `expected ${report.sources.trace.enabled ? report.sources.trace.iterations : 0} run(s), got ${traceRuns.length}`,
    );
  }
  const truncatedRuns = traceRuns.filter((run) => run.truncated).length;
  if (report.sources.trace.truncatedRuns !== truncatedRuns) {
    add("sources.trace.truncatedRuns", `expected ${truncatedRuns}, got ${report.sources.trace.truncatedRuns}`);
  }
  if (report.config.trace.enabled !== report.sources.trace.enabled) {
    add("sources.trace.enabled", "does not match config.trace.enabled");
  }
  if (report.sources.trace.iterations !== report.config.trace.iterations) {
    add("sources.trace.iterations", "does not match config.trace.iterations");
  }
  if (report.sources.trace.frames !== report.config.trace.frames) {
    add("sources.trace.frames", "does not match config.trace.frames");
  }
  if (report.sources.trace.seed !== report.config.trace.seed) {
    add("sources.trace.seed", "does not match config.trace.seed");
  }
  if (report.sources.trace.maxStepsPerRun !== report.config.trace.maxStepsPerRun) {
    add("sources.trace.maxStepsPerRun", "does not match config.trace.maxStepsPerRun");
  }
  if (report.sources.trace.region !== report.config.trace.region) {
    add("sources.trace.region", "does not match config.trace.region");
  }
  if (report.sources.trace.maxMemoryRecords !== report.config.trace.maxMemoryRecords) {
    add("sources.trace.maxMemoryRecords", "does not match config.trace.maxMemoryRecords");
  }
  if (report.sources.trace.ramReads !== traceRuns.reduce((sum, run) => sum + run.ramReads, 0)) {
    add("sources.trace.ramReads", "does not match sum of runs");
  }
  if (report.sources.trace.ramWrites !== traceRuns.reduce((sum, run) => sum + run.ramWrites, 0)) {
    add("sources.trace.ramWrites", "does not match sum of runs");
  }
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

export type MutabilityMarkupReport = z.output<typeof mutabilityMarkupReportSchema>;
export type MutabilityMarkupDraft = BasePackMarkupDraft;

export interface MutabilityMarkupValidationSuccess {
  success: true;
  report: MutabilityMarkupReport;
}

export interface MutabilityMarkupValidationFailure {
  success: false;
  errors: string[];
}

export type MutabilityMarkupValidationResult =
  | MutabilityMarkupValidationSuccess
  | MutabilityMarkupValidationFailure;

export class MutabilityMarkupValidationError extends Error {
  readonly issues: string[];

  constructor(issues: string[]) {
    super(`Invalid mutability-markup report: ${issues.join("; ")}`);
    this.name = "MutabilityMarkupValidationError";
    this.issues = issues;
  }
}

export function validateMutabilityMarkupReport(input: unknown): MutabilityMarkupValidationResult {
  const parsed = mutabilityMarkupReportSchema.safeParse(input);
  if (!parsed.success) return { success: false, errors: formatZodIssues(parsed.error) };
  return { success: true, report: parsed.data };
}

export function parseMutabilityMarkupReport(input: unknown): MutabilityMarkupReport {
  const result = validateMutabilityMarkupReport(input);
  if (!result.success) throw new MutabilityMarkupValidationError(result.errors);
  return result.report;
}

export function parseMutabilityMarkupReportJson(text: string): MutabilityMarkupReport {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new MutabilityMarkupValidationError([
      `JSON parse error: ${error instanceof Error ? error.message : String(error)}`,
    ]);
  }
  return parseMutabilityMarkupReport(parsed);
}

export function stringifyMutabilityMarkupReport(report: MutabilityMarkupReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}

/** SHA-256 канонического JSON отчёта (детерминированный отпечаток). */
export function computeMutabilityMarkupHash(report: MutabilityMarkupReport): string {
  return sha256Hex(canonicalJson(report));
}

/** Преобразует черновик разметки отчёта в проверяемые ID Base Pack. */
export function isMutabilityMarkupStableId(value: unknown): value is string {
  return isStableId(value);
}

export type { BasePackMarkup };
