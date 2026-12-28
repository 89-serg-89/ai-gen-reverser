// Этап 14.2: отчёт «удушающей» миграции подсистем (`subsystem-migration` v1).
// Фиксирует порядок миграции input → movement → ai → combat → hud → menu → map,
// набор заменённых функций (по lifted-program) и результат сверки с точным ядром
// на детерминированном прогоне (VDP-кадры, RAM, регистры, такты, аудио).
// Модуль браузерно-безопасен: zod + чистый TS, без ROM-путей/байтов ROM.

import { z } from "zod";
import { CONTENT_HASH_PATTERN, canonicalJson, sha256Hex } from "./content-hash.js";

export const SUBSYSTEM_MIGRATION_SCHEMA_VERSION = 1 as const;
export const SUBSYSTEM_MIGRATION_FORMAT = "subsystem-migration" as const;
export const SUBSYSTEM_MIGRATION_GENERATOR = "ai-gen-reverser/subsystem-migration" as const;
export const SUBSYSTEM_MIGRATION_GENERATOR_VERSION = "0.1.0" as const;

/** Порядок «удушающей» миграции подсистем (фиксирован ROADMAP 14.2). */
export const MIGRATION_ORDER = [
  "input",
  "movement",
  "ai",
  "combat",
  "hud",
  "menu",
  "map",
] as const;
export type MigrationSubsystemId = (typeof MIGRATION_ORDER)[number];

export const MIGRATION_STAGE_STATUSES = ["migrated", "failed", "pending", "empty"] as const;
export type MigrationStageStatus = (typeof MIGRATION_STAGE_STATUSES)[number];

export const MIGRATION_DIVERGENCE_KINDS = ["frame", "ram", "audio", "state", "halt"] as const;
export type MigrationDivergenceKind = (typeof MIGRATION_DIVERGENCE_KINDS)[number];

export const MIGRATION_MAX_FRAMES = 600 as const;

const sha256Schema = z.string().regex(CONTENT_HASH_PATTERN, "expected lowercase hex sha256");
const identifierSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z_$][A-Za-z0-9_$]*$/, "expected TypeScript identifier");
const functionIdSchema = z
  .string()
  .min(3)
  .max(192)
  .regex(/^function:0x[0-9A-F]{6}$/, "expected 'function:0xXXXXXX'");
const hexAddressSchema = z
  .string()
  .regex(/^0x[0-9A-F]{6}$/, "expected 0xXXXXXX uppercase hex address");
const gameIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "expected simple game id");
const errorTextSchema = z.string().min(1).max(1024);

export const migrationFunctionSchema = z
  .object({
    id: functionIdSchema,
    key: z.string().min(1).max(192),
    name: identifierSchema,
    entryAddress: z.number().int().min(2).max(0xffffff),
    hexAddress: hexAddressSchema,
    instructionCount: z.number().int().min(1).max(1_000_000),
    liftedSourceSha256: sha256Schema,
    steppedSourceSha256: sha256Schema,
  })
  .strict();
export type MigrationFunction = z.output<typeof migrationFunctionSchema>;

export const migrationRunSummarySchema = z
  .object({
    frames: z.number().int().min(0).max(MIGRATION_MAX_FRAMES),
    steps: z.number().int().min(0),
    cycles: z.number().int().min(0),
    stopReason: z.string().min(1).max(128),
    halted: z.boolean(),
    finalFrameSha256: sha256Schema.nullable(),
    framesDigestSha256: sha256Schema,
    finalRamSha256: sha256Schema.nullable(),
    ramDigestSha256: sha256Schema,
    finalStateSha256: sha256Schema,
    audioSha256: sha256Schema.nullable(),
  })
  .strict();
export type MigrationRunSummary = z.output<typeof migrationRunSummarySchema>;

export const migrationDivergenceSchema = z
  .object({
    kind: z.enum(MIGRATION_DIVERGENCE_KINDS),
    frame: z.number().int().min(0).max(MIGRATION_MAX_FRAMES).optional(),
    detail: errorTextSchema,
    expected: z.string().min(1).max(1024).optional(),
    actual: z.string().min(1).max(1024).optional(),
  })
  .strict();
export type MigrationDivergence = z.output<typeof migrationDivergenceSchema>;

export const migrationCoverageSchema = z
  .object({
    functions: z.number().int().min(0),
    exercisedFunctions: z.number().int().min(0),
    missingFunctionIds: z.array(functionIdSchema).max(100_000),
    executedInstructions: z.number().int().min(0),
  })
  .strict();
export type MigrationCoverage = z.output<typeof migrationCoverageSchema>;

export const migrationStageVerificationSchema = z
  .object({
    matches: z.boolean(),
    expected: migrationRunSummarySchema,
    actual: migrationRunSummarySchema,
    divergence: migrationDivergenceSchema.optional(),
    coverage: migrationCoverageSchema,
  })
  .strict();
export type MigrationStageVerification = z.output<typeof migrationStageVerificationSchema>;

export const migrationStageSchema = z
  .object({
    order: z.number().int().min(0).max(MIGRATION_ORDER.length - 1),
    subsystem: z.enum(MIGRATION_ORDER),
    status: z.enum(MIGRATION_STAGE_STATUSES),
    functions: z.array(migrationFunctionSchema).max(100_000),
    verification: migrationStageVerificationSchema.optional(),
    error: errorTextSchema.optional(),
    reason: errorTextSchema.optional(),
  })
  .strict();
export type MigrationStage = z.output<typeof migrationStageSchema>;

export const migrationSummarySchema = z
  .object({
    subsystems: z.number().int().min(1),
    migrated: z.number().int().min(0),
    failed: z.number().int().min(0),
    pending: z.number().int().min(0),
    empty: z.number().int().min(0),
    functionsTotal: z.number().int().min(0),
    functionsMigrated: z.number().int().min(0),
    functionsFailed: z.number().int().min(0),
    functionsPending: z.number().int().min(0),
    functionsOutsideOrder: z.number().int().min(0),
    verifiedFrames: z.number().int().min(1).max(MIGRATION_MAX_FRAMES),
  })
  .strict();
export type MigrationSummary = z.output<typeof migrationSummarySchema>;

export const subsystemMigrationSchema = z
  .object({
    schemaVersion: z.literal(SUBSYSTEM_MIGRATION_SCHEMA_VERSION),
    format: z.literal(SUBSYSTEM_MIGRATION_FORMAT),
    generator: z.literal(SUBSYSTEM_MIGRATION_GENERATOR),
    generatorVersion: z.literal(SUBSYSTEM_MIGRATION_GENERATOR_VERSION),
    game: gameIdSchema.optional(),
    rom: z
      .object({
        size: z.number().int().min(8).max(0x7fffff),
        sha256: sha256Schema,
      })
      .strict(),
    liftedProgramHash: sha256Schema,
    linkedHash: sha256Schema,
    verification: z
      .object({
        frames: z.number().int().min(1).max(MIGRATION_MAX_FRAMES),
        region: z.enum(["ntsc", "pal"]),
        inputMasksSha256: sha256Schema,
        audio: z.boolean(),
        fallback: z.boolean(),
        requireCoverage: z.boolean(),
      })
      .strict(),
    order: z.array(z.enum(MIGRATION_ORDER)).length(MIGRATION_ORDER.length),
    stages: z.array(migrationStageSchema).length(MIGRATION_ORDER.length),
    summary: migrationSummarySchema,
    warnings: z.array(z.string().min(1).max(512)).max(4096),
    contentHash: sha256Schema,
  })
  .strict();

export type SubsystemMigrationReport = z.output<typeof subsystemMigrationSchema>;
export type SubsystemMigrationDraft = Omit<SubsystemMigrationReport, "contentHash">;

export class SubsystemMigrationValidationError extends Error {
  readonly issues: string[];

  constructor(issues: string[]) {
    super(`Invalid subsystem-migration: ${issues.join("; ")}`);
    this.name = "SubsystemMigrationValidationError";
    this.issues = issues;
  }
}

export function computeSubsystemMigrationHash(
  report: Omit<SubsystemMigrationReport, "contentHash"> | SubsystemMigrationReport,
): string {
  const { contentHash: _ignored, ...rest } = report as SubsystemMigrationReport;
  return sha256Hex(canonicalJson(rest));
}

function formatZodIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const path = issue.path.length > 0 ? issue.path.join(".") : "(root)";
    return `${path}: ${issue.message}`;
  });
}

function collectIssues(report: SubsystemMigrationReport): string[] {
  const issues: string[] = [];
  const add = (path: string, message: string) => issues.push(`${path}: ${message}`);

  if (report.order.length !== MIGRATION_ORDER.length) {
    add("order", `expected ${MIGRATION_ORDER.length} subsystems`);
  }
  MIGRATION_ORDER.forEach((subsystem, index) => {
    if (report.order[index] !== subsystem) {
      add(`order[${index}]`, `expected '${subsystem}', got '${String(report.order[index])}'`);
    }
  });

  const seenIds = new Set<string>();
  const seenNames = new Set<string>();
  const seenAddresses = new Set<number>();
  const statusCounts: Record<MigrationStageStatus, number> = {
    migrated: 0,
    failed: 0,
    pending: 0,
    empty: 0,
  };
  const functionCountByStatus: Record<MigrationStageStatus, number> = {
    migrated: 0,
    failed: 0,
    pending: 0,
    empty: 0,
  };
  let failedSeen = false;
  let functionsTotal = 0;

  report.stages.forEach((stage, index) => {
    const label = `stages[${index}]`;
    if (stage.order !== index) {
      add(`${label}.order`, `expected ${index}, got ${stage.order}`);
    }
    if (stage.subsystem !== report.order[index]) {
      add(
        `${label}.subsystem`,
        `expected '${String(report.order[index])}', got '${stage.subsystem}'`,
      );
    }
    statusCounts[stage.status]++;
    functionCountByStatus[stage.status] += stage.functions.length;
    functionsTotal += stage.functions.length;

    if (failedSeen && stage.status !== "pending" && stage.status !== "empty") {
      add(`${label}.status`, `stage after a failed stage must be pending/empty, got '${stage.status}'`);
    }
    if (stage.status === "failed") failedSeen = true;

    let previousAddress = -1;
    for (let fnIndex = 0; fnIndex < stage.functions.length; fnIndex++) {
      const fn = stage.functions[fnIndex]!;
      const fnLabel = `${label}.functions[${fnIndex}]`;
      if (seenIds.has(fn.id)) add(`${fnLabel}.id`, `duplicate function id '${fn.id}'`);
      seenIds.add(fn.id);
      if (seenNames.has(fn.name)) add(`${fnLabel}.name`, `duplicate function name '${fn.name}'`);
      seenNames.add(fn.name);
      if (seenAddresses.has(fn.entryAddress)) {
        add(`${fnLabel}.entryAddress`, `duplicate entry address ${fn.hexAddress}`);
      }
      seenAddresses.add(fn.entryAddress);
      if ((fn.entryAddress & 1) !== 0) add(`${fnLabel}.entryAddress`, "entryAddress must be even");
      if (fn.hexAddress !== `0x${fn.entryAddress.toString(16).toUpperCase().padStart(6, "0")}`) {
        add(`${fnLabel}.hexAddress`, "hexAddress does not match entryAddress");
      }
      if (fn.entryAddress < previousAddress) {
        add(`${fnLabel}.entryAddress`, "functions must be sorted by entryAddress");
      }
      previousAddress = fn.entryAddress;
    }

    if (stage.status === "empty") {
      if (stage.functions.length !== 0) add(label, "empty stage must not contain functions");
      if (stage.verification !== undefined) add(`${label}.verification`, "empty stage must not have verification");
      if (stage.error !== undefined) add(`${label}.error`, "empty stage must not have error");
      if (stage.reason === undefined) add(`${label}.reason`, "empty stage requires reason");
    } else if (stage.status === "pending") {
      if (!failedSeen) add(`${label}.status`, "pending stage must follow a failed stage");
      if (stage.verification !== undefined) add(`${label}.verification`, "pending stage must not have verification");
      if (stage.error !== undefined) add(`${label}.error`, "pending stage must not have error");
      if (stage.reason === undefined) add(`${label}.reason`, "pending stage requires reason");
    } else {
      if (stage.functions.length === 0) {
        add(`${label}.functions`, `${stage.status} stage requires at least one function`);
      }
      if (stage.status === "migrated") {
        if (stage.verification === undefined) add(`${label}.verification`, "migrated stage requires verification");
        if (stage.error !== undefined) add(`${label}.error`, "migrated stage must not have error");
        if (stage.reason !== undefined) add(`${label}.reason`, "migrated stage must not have reason");
      } else if (stage.reason === undefined) {
        add(`${label}.reason`, "failed stage requires reason");
      }
      if (stage.error !== undefined && stage.verification !== undefined) {
        add(label, "stage must not have both error and verification");
      }
      if (stage.verification !== undefined) {
        const verification = stage.verification;
        const coverage = verification.coverage;
        if (coverage.functions !== stage.functions.length) {
          add(`${label}.verification.coverage.functions`, `expected ${stage.functions.length}`);
        }
        if (coverage.exercisedFunctions > coverage.functions) {
          add(`${label}.verification.coverage.exercisedFunctions`, "must not exceed functions");
        }
        const missingUnique = new Set(coverage.missingFunctionIds);
        if (missingUnique.size !== coverage.missingFunctionIds.length) {
          add(`${label}.verification.coverage.missingFunctionIds`, "duplicate function id");
        }
        if (coverage.exercisedFunctions + coverage.missingFunctionIds.length !== coverage.functions) {
          add(
            `${label}.verification.coverage`,
            "exercisedFunctions + missingFunctionIds must equal functions",
          );
        }
        const stageIds = new Set(stage.functions.map((fn) => fn.id));
        for (const missingId of coverage.missingFunctionIds) {
          if (!stageIds.has(missingId)) {
            add(
              `${label}.verification.coverage.missingFunctionIds`,
              `function '${missingId}' is not in this stage`,
            );
          }
        }
        for (const summary of [verification.expected, verification.actual]) {
          if (summary.frames > report.verification.frames) {
            add(`${label}.verification`, "run summary frames exceed configured verification frames");
          }
        }
        if (verification.matches !== (verification.divergence === undefined)) {
          add(
            `${label}.verification.divergence`,
            "divergence must be present iff verification does not match",
          );
        }
        if (stage.status === "migrated") {
          if (!verification.matches) {
            add(`${label}.verification.matches`, "migrated stage requires matches=true");
          }
        } else if (stage.status === "failed") {
          const coverageIncomplete = coverage.missingFunctionIds.length > 0;
          if (verification.matches && !coverageIncomplete) {
            add(`${label}.verification`, "failed stage must have a mismatch or incomplete coverage");
          }
          if (verification.matches && !report.verification.requireCoverage) {
            add(`${label}.verification`, "failed stage with requireCoverage=false must not match");
          }
        }
      } else if (stage.error === undefined) {
        add(`${label}`, `${stage.status} stage must have verification or error`);
      }
      if (stage.status === "migrated" && stage.verification !== undefined) {
        const missing = stage.verification.coverage.missingFunctionIds.length;
        if (missing > 0 && report.verification.requireCoverage) {
          add(
            `${label}.verification.coverage.missingFunctionIds`,
            "migrated stage must exercise every function when requireCoverage=true",
          );
        }
      }
    }
  });

  if (report.summary.subsystems !== report.stages.length) {
    add("summary.subsystems", `expected ${report.stages.length}, got ${report.summary.subsystems}`);
  }
  for (const status of MIGRATION_STAGE_STATUSES) {
    if (report.summary[status] !== statusCounts[status]) {
      add(`summary.${status}`, `expected ${statusCounts[status]}, got ${report.summary[status]}`);
    }
  }
  if (report.summary.functionsTotal !== functionsTotal) {
    add("summary.functionsTotal", `expected ${functionsTotal}, got ${report.summary.functionsTotal}`);
  }
  if (report.summary.functionsMigrated !== functionCountByStatus.migrated) {
    add(
      "summary.functionsMigrated",
      `expected ${functionCountByStatus.migrated}, got ${report.summary.functionsMigrated}`,
    );
  }
  if (report.summary.functionsFailed !== functionCountByStatus.failed) {
    add(
      "summary.functionsFailed",
      `expected ${functionCountByStatus.failed}, got ${report.summary.functionsFailed}`,
    );
  }
  if (report.summary.functionsPending !== functionCountByStatus.pending) {
    add(
      "summary.functionsPending",
      `expected ${functionCountByStatus.pending}, got ${report.summary.functionsPending}`,
    );
  }
  if (report.summary.verifiedFrames !== report.verification.frames) {
    add(
      "summary.verifiedFrames",
      `expected ${report.verification.frames}, got ${report.summary.verifiedFrames}`,
    );
  }
  if (report.rom.size < 8) add("rom.size", "ROM size is too small");

  return issues;
}

export function validateSubsystemMigration(
  input: unknown,
): { valid: true; report: SubsystemMigrationReport } | { valid: false; errors: string[] } {
  const parsed = subsystemMigrationSchema.safeParse(input);
  if (!parsed.success) return { valid: false, errors: formatZodIssues(parsed.error) };
  const issues = collectIssues(parsed.data);
  if (issues.length > 0) return { valid: false, errors: issues };
  const expected = computeSubsystemMigrationHash(parsed.data);
  if (parsed.data.contentHash !== expected) {
    return {
      valid: false,
      errors: [`contentHash: mismatch (expected ${expected}, got ${parsed.data.contentHash})`],
    };
  }
  return { valid: true, report: parsed.data };
}

export function parseSubsystemMigration(input: unknown): SubsystemMigrationReport {
  const result = validateSubsystemMigration(input);
  if (!result.valid) throw new SubsystemMigrationValidationError(result.errors);
  return result.report;
}

export function parseSubsystemMigrationJson(text: string): SubsystemMigrationReport {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new SubsystemMigrationValidationError([
      `JSON parse error: ${error instanceof Error ? error.message : String(error)}`,
    ]);
  }
  return parseSubsystemMigration(parsed);
}

export function stringifySubsystemMigration(report: SubsystemMigrationReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}
