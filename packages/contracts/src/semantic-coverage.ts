// Этап 14.4: метрика «доля пересказанного кода» по игре (`semantic-coverage` v1)
// и входной манифест семантического пересказа функций (`semantic-retelling` v1).
// Модуль браузерно-безопасен: zod + чистый TS, без ROM-путей/байтов ROM.

import { z } from "zod";
import { CONTENT_HASH_PATTERN, canonicalJson, sha256Hex } from "./content-hash.js";
import { LIFTED_SUBSYSTEMS } from "./lifted-program.js";
import { MIGRATION_ORDER } from "./subsystem-migration.js";

export const SEMANTIC_COVERAGE_SCHEMA_VERSION = 1 as const;
export const SEMANTIC_COVERAGE_FORMAT = "semantic-coverage" as const;
export const SEMANTIC_COVERAGE_GENERATOR = "ai-gen-reverser/semantic-coverage" as const;
export const SEMANTIC_COVERAGE_GENERATOR_VERSION = "0.1.0" as const;

export const SEMANTIC_RETELLING_SCHEMA_VERSION = 1 as const;
export const SEMANTIC_RETELLING_FORMAT = "semantic-retelling" as const;

/** Виды пересказа функций, которые объявляет входной манифест. */
export const SEMANTIC_RETELLING_KINDS = ["manual", "generated", "override"] as const;
export type SemanticRetellingKind = (typeof SEMANTIC_RETELLING_KINDS)[number];

/** Виды свидетельств пересказа в отчёте (порядок фиксирует сортировку kinds). */
export const SEMANTIC_COVERAGE_KINDS = [
  "migration",
  ...SEMANTIC_RETELLING_KINDS,
] as const;
export type SemanticCoverageKind = (typeof SEMANTIC_COVERAGE_KINDS)[number];

export const SEMANTIC_COVERAGE_SHARE_SCALE = 1_000_000;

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
const versionSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._+-]*$/, "expected version label");
const shareSchema = z.number().min(0).max(1);
const signedShareSchema = z.number().min(-1).max(1);

export function roundCoverageShare(retold: number, total: number): number {
  if (!Number.isFinite(retold) || !Number.isFinite(total) || total <= 0) return 0;
  return roundShareValue(retold / total);
}

export function roundShareValue(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const rounded = Math.round(value * SEMANTIC_COVERAGE_SHARE_SCALE) / SEMANTIC_COVERAGE_SHARE_SCALE;
  return Object.is(rounded, -0) ? 0 : rounded;
}

// ── semantic-retelling v1 ───────────────────────────────────────────────────

export const semanticRetellingEntrySchema = z
  .object({
    functionId: functionIdSchema.optional(),
    entryAddress: z.number().int().min(2).max(0xffffff).optional(),
    name: z.string().min(1).max(128).optional(),
    kind: z.enum(SEMANTIC_RETELLING_KINDS),
    sourceSha256: sha256Schema,
    description: z.string().min(1).max(1024).optional(),
    evidence: z.array(z.string().min(1).max(256)).max(32).optional(),
  })
  .strict()
  .superRefine((entry, ctx) => {
    if (entry.functionId === undefined && entry.entryAddress === undefined && entry.name === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [],
        message: "retelling entry requires functionId, entryAddress or name",
      });
    }
    if (entry.entryAddress !== undefined) {
      if ((entry.entryAddress & 1) !== 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["entryAddress"],
          message: "entryAddress must be even",
        });
      }
      if (entry.functionId !== undefined) {
        const expected = `function:0x${entry.entryAddress.toString(16).toUpperCase().padStart(6, "0")}`;
        if (entry.functionId !== expected) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["functionId"],
            message: `functionId '${entry.functionId}' does not match entryAddress ${expected}`,
          });
        }
      }
    }
  });
export type SemanticRetellingEntry = z.output<typeof semanticRetellingEntrySchema>;

export const semanticRetellingSchema = z
  .object({
    schemaVersion: z.literal(SEMANTIC_RETELLING_SCHEMA_VERSION),
    format: z.literal(SEMANTIC_RETELLING_FORMAT),
    game: gameIdSchema.optional(),
    functions: z.array(semanticRetellingEntrySchema).min(1).max(1_000_000),
    contentHash: sha256Schema,
  })
  .strict();
export type SemanticRetellingManifest = z.output<typeof semanticRetellingSchema>;
export type SemanticRetellingDraft = Omit<SemanticRetellingManifest, "contentHash">;

export class SemanticRetellingValidationError extends Error {
  readonly issues: string[];

  constructor(issues: string[]) {
    super(`Invalid semantic-retelling: ${issues.join("; ")}`);
    this.name = "SemanticRetellingValidationError";
    this.issues = issues;
  }
}

export function computeSemanticRetellingHash(
  manifest: SemanticRetellingDraft | SemanticRetellingManifest,
): string {
  const { contentHash: _ignored, ...rest } = manifest as SemanticRetellingManifest;
  return sha256Hex(canonicalJson(rest));
}

export function buildSemanticRetellingManifest(input: {
  game?: string;
  functions: SemanticRetellingEntry[];
}): SemanticRetellingManifest {
  const draft: SemanticRetellingDraft = {
    schemaVersion: SEMANTIC_RETELLING_SCHEMA_VERSION,
    format: SEMANTIC_RETELLING_FORMAT,
    ...(input.game !== undefined ? { game: input.game } : {}),
    functions: input.functions,
  };
  return parseSemanticRetelling({ ...draft, contentHash: computeSemanticRetellingHash(draft) });
}

function formatZodIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const path = issue.path.length > 0 ? issue.path.join(".") : "(root)";
    return `${path}: ${issue.message}`;
  });
}

function collectRetellingIssues(manifest: SemanticRetellingManifest): string[] {
  const issues: string[] = [];
  const add = (path: string, message: string) => issues.push(`${path}: ${message}`);

  const seenIds = new Map<string, number>();
  const seenAddresses = new Map<number, number>();
  manifest.functions.forEach((entry, index) => {
    const label = `functions[${index}]`;
    if (entry.functionId !== undefined) {
      const previous = seenIds.get(entry.functionId);
      if (previous !== undefined) {
        add(`${label}.functionId`, `duplicate functionId '${entry.functionId}' (also functions[${previous}])`);
      }
      seenIds.set(entry.functionId, index);
    }
    if (entry.entryAddress !== undefined) {
      const previous = seenAddresses.get(entry.entryAddress);
      if (previous !== undefined) {
        const hex = `0x${entry.entryAddress.toString(16).toUpperCase().padStart(6, "0")}`;
        add(`${label}.entryAddress`, `duplicate entryAddress ${hex} (also functions[${previous}])`);
      }
      seenAddresses.set(entry.entryAddress, index);
    }
  });
  return issues;
}

export function validateSemanticRetelling(
  input: unknown,
): { valid: true; report: SemanticRetellingManifest } | { valid: false; errors: string[] } {
  const parsed = semanticRetellingSchema.safeParse(input);
  if (!parsed.success) return { valid: false, errors: formatZodIssues(parsed.error) };
  const issues = collectRetellingIssues(parsed.data);
  if (issues.length > 0) return { valid: false, errors: issues };
  const expected = computeSemanticRetellingHash(parsed.data);
  if (parsed.data.contentHash !== expected) {
    return {
      valid: false,
      errors: [`contentHash: mismatch (expected ${expected}, got ${parsed.data.contentHash})`],
    };
  }
  return { valid: true, report: parsed.data };
}

export function parseSemanticRetelling(input: unknown): SemanticRetellingManifest {
  const result = validateSemanticRetelling(input);
  if (!result.valid) throw new SemanticRetellingValidationError(result.errors);
  return result.report;
}

export function parseSemanticRetellingJson(text: string): SemanticRetellingManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new SemanticRetellingValidationError([
      `JSON parse error: ${error instanceof Error ? error.message : String(error)}`,
    ]);
  }
  return parseSemanticRetelling(parsed);
}

export function stringifySemanticRetelling(manifest: SemanticRetellingManifest): string {
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

// ── semantic-coverage v1 ────────────────────────────────────────────────────

export const coverageFunctionSchema = z
  .object({
    id: functionIdSchema,
    name: identifierSchema,
    entryAddress: z.number().int().min(2).max(0xffffff),
    hexAddress: hexAddressSchema,
    subsystem: z.enum(LIFTED_SUBSYSTEMS),
    instructionCount: z.number().int().min(1).max(1_000_000),
    status: z.enum(["retold", "native"]),
    kinds: z.array(z.enum(SEMANTIC_COVERAGE_KINDS)).max(SEMANTIC_COVERAGE_KINDS.length),
    evidence: z.array(z.string().min(1).max(320)).max(64),
  })
  .strict();
export type CoverageFunction = z.output<typeof coverageFunctionSchema>;

export const coverageSubsystemSchema = z
  .object({
    subsystem: z.enum(LIFTED_SUBSYSTEMS),
    functions: z.number().int().min(0),
    retoldFunctions: z.number().int().min(0),
    instructions: z.number().int().min(0),
    retoldInstructions: z.number().int().min(0),
    share: shareSchema,
    complete: z.boolean(),
  })
  .strict();
export type CoverageSubsystem = z.output<typeof coverageSubsystemSchema>;

export const coverageSourcesSchema = z
  .object({
    lifted: z
      .object({
        hash: sha256Schema,
        functions: z.number().int().min(1),
        instructions: z.number().int().min(1),
      })
      .strict(),
    migration: z
      .object({
        hash: sha256Schema,
        migratedStages: z.number().int().min(0),
        migratedFunctions: z.number().int().min(0),
      })
      .strict()
      .nullable(),
    retellings: z
      .object({
        hash: sha256Schema,
        entries: z.number().int().min(1),
      })
      .strict()
      .nullable(),
  })
  .strict();
export type CoverageSources = z.output<typeof coverageSourcesSchema>;

export const coverageGrowthSchema = z
  .object({
    fromVersion: versionSchema.nullable(),
    deltaTotalFunctions: z.number().int(),
    deltaRetoldFunctions: z.number().int(),
    deltaTotalInstructions: z.number().int(),
    deltaRetoldInstructions: z.number().int(),
    deltaShare: signedShareSchema,
  })
  .strict();
export type CoverageGrowth = z.output<typeof coverageGrowthSchema>;

export const coverageHistoryEntrySchema = z
  .object({
    version: versionSchema,
    sources: z
      .object({
        liftedHash: sha256Schema,
        migrationHash: sha256Schema.nullable(),
        retellingsHash: sha256Schema.nullable(),
      })
      .strict(),
    functions: z.number().int().min(1),
    retoldFunctions: z.number().int().min(0),
    instructions: z.number().int().min(1),
    retoldInstructions: z.number().int().min(0),
    share: shareSchema,
    growth: coverageGrowthSchema,
  })
  .strict();
export type CoverageHistoryEntry = z.output<typeof coverageHistoryEntrySchema>;

export const semanticCoverageSchema = z
  .object({
    schemaVersion: z.literal(SEMANTIC_COVERAGE_SCHEMA_VERSION),
    format: z.literal(SEMANTIC_COVERAGE_FORMAT),
    generator: z.literal(SEMANTIC_COVERAGE_GENERATOR),
    generatorVersion: z.literal(SEMANTIC_COVERAGE_GENERATOR_VERSION),
    game: gameIdSchema.optional(),
    version: versionSchema,
    rom: z
      .object({
        size: z.number().int().min(8).max(0x7fffff),
        sha256: sha256Schema,
      })
      .strict(),
    sources: coverageSourcesSchema,
    functions: z.array(coverageFunctionSchema).min(1).max(1_000_000),
    subsystems: z.array(coverageSubsystemSchema).min(1).max(LIFTED_SUBSYSTEMS.length),
    history: z.array(coverageHistoryEntrySchema).min(1).max(10_000),
    summary: z
      .object({
        functions: z.number().int().min(1),
        retoldFunctions: z.number().int().min(0),
        remainingFunctions: z.number().int().min(0),
        instructions: z.number().int().min(1),
        retoldInstructions: z.number().int().min(0),
        remainingInstructions: z.number().int().min(0),
        share: shareSchema,
        complete: z.boolean(),
        subsystems: z.number().int().min(1),
        completeSubsystems: z.number().int().min(0),
        historyEntries: z.number().int().min(1),
        currentVersion: versionSchema,
        previousVersion: versionSchema.nullable(),
        growth: coverageGrowthSchema,
        warnings: z.number().int().min(0),
      })
      .strict(),
    warnings: z.array(z.string().min(1).max(512)).max(4096),
    contentHash: sha256Schema,
  })
  .strict();
export type SemanticCoverageReport = z.output<typeof semanticCoverageSchema>;
export type SemanticCoverageDraft = Omit<SemanticCoverageReport, "contentHash">;

export class SemanticCoverageValidationError extends Error {
  readonly issues: string[];

  constructor(issues: string[]) {
    super(`Invalid semantic-coverage: ${issues.join("; ")}`);
    this.name = "SemanticCoverageValidationError";
    this.issues = issues;
  }
}

export function computeSemanticCoverageHash(
  report: SemanticCoverageDraft | SemanticCoverageReport,
): string {
  const { contentHash: _ignored, ...rest } = report as SemanticCoverageReport;
  return sha256Hex(canonicalJson(rest));
}

function collectCoverageIssues(report: SemanticCoverageReport): string[] {
  const issues: string[] = [];
  const add = (path: string, message: string) => issues.push(`${path}: ${message}`);

  const seenIds = new Set<string>();
  const seenNames = new Set<string>();
  const seenAddresses = new Set<number>();
  const bySubsystem = new Map<
    string,
    { functions: number; retoldFunctions: number; instructions: number; retoldInstructions: number }
  >();
  for (const subsystem of LIFTED_SUBSYSTEMS) {
    bySubsystem.set(subsystem, { functions: 0, retoldFunctions: 0, instructions: 0, retoldInstructions: 0 });
  }

  let totalFunctions = 0;
  let retoldFunctions = 0;
  let totalInstructions = 0;
  let retoldInstructions = 0;
  let previousAddress = -1;

  report.functions.forEach((fn, index) => {
    const label = `functions[${index}]`;
    if (seenIds.has(fn.id)) add(`${label}.id`, `duplicate id '${fn.id}'`);
    seenIds.add(fn.id);
    if (seenNames.has(fn.name)) add(`${label}.name`, `duplicate name '${fn.name}'`);
    seenNames.add(fn.name);
    if (seenAddresses.has(fn.entryAddress)) {
      add(`${label}.entryAddress`, `duplicate entryAddress ${fn.hexAddress}`);
    }
    seenAddresses.add(fn.entryAddress);
    if (fn.entryAddress < previousAddress) {
      add(`${label}.entryAddress`, "functions must be sorted by entryAddress");
    }
    previousAddress = fn.entryAddress;
    if ((fn.entryAddress & 1) !== 0) add(`${label}.entryAddress`, "entryAddress must be even");
    if (fn.hexAddress !== `0x${fn.entryAddress.toString(16).toUpperCase().padStart(6, "0")}`) {
      add(`${label}.hexAddress`, "hexAddress does not match entryAddress");
    }
    if (fn.id !== `function:${fn.hexAddress}`) {
      add(`${label}.id`, "id does not match hexAddress");
    }
    const uniqueKinds = new Set(fn.kinds);
    if (uniqueKinds.size !== fn.kinds.length) add(`${label}.kinds`, "duplicate kind");
    let kindPrevious = -1;
    for (const kind of fn.kinds) {
      const order = SEMANTIC_COVERAGE_KINDS.indexOf(kind);
      if (order < kindPrevious) add(`${label}.kinds`, "kinds must follow canonical order");
      kindPrevious = order;
    }
    if (fn.status === "retold") {
      if (fn.kinds.length === 0) add(`${label}.kinds`, "retold function requires at least one kind");
      if (fn.evidence.length === 0) add(`${label}.evidence`, "retold function requires evidence");
    } else {
      if (fn.kinds.length > 0) add(`${label}.kinds`, "native function must not have kinds");
      if (fn.evidence.length > 0) add(`${label}.evidence`, "native function must not have evidence");
    }
    const stats = bySubsystem.get(fn.subsystem)!;
    stats.functions++;
    stats.instructions += fn.instructionCount;
    totalFunctions++;
    totalInstructions += fn.instructionCount;
    if (fn.status === "retold") {
      stats.retoldFunctions++;
      stats.retoldInstructions += fn.instructionCount;
      retoldFunctions++;
      retoldInstructions += fn.instructionCount;
    }
  });

  if (report.subsystems.length < 1) add("subsystems", "at least one subsystem is required");
  const seenSubsystems = new Set<string>();
  let previousSubsystemOrder = -1;
  let completeSubsystems = 0;
  report.subsystems.forEach((stats, index) => {
    const label = `subsystems[${index}]`;
    if (seenSubsystems.has(stats.subsystem)) add(`${label}.subsystem`, `duplicate subsystem '${stats.subsystem}'`);
    seenSubsystems.add(stats.subsystem);
    const order = LIFTED_SUBSYSTEMS.indexOf(stats.subsystem);
    if (order < previousSubsystemOrder) add(`${label}.subsystem`, "subsystems must follow canonical order");
    previousSubsystemOrder = order;
    const expected = bySubsystem.get(stats.subsystem)!;
    if (stats.functions !== expected.functions) {
      add(`${label}.functions`, `expected ${expected.functions}, got ${stats.functions}`);
    }
    if (stats.retoldFunctions !== expected.retoldFunctions) {
      add(`${label}.retoldFunctions`, `expected ${expected.retoldFunctions}, got ${stats.retoldFunctions}`);
    }
    if (expected.functions === 0) add(`${label}.functions`, "subsystem with zero functions must be omitted");
    if (stats.instructions !== expected.instructions) {
      add(`${label}.instructions`, `expected ${expected.instructions}, got ${stats.instructions}`);
    }
    if (stats.retoldInstructions !== expected.retoldInstructions) {
      add(`${label}.retoldInstructions`, `expected ${expected.retoldInstructions}, got ${stats.retoldInstructions}`);
    }
    if (stats.share !== roundCoverageShare(stats.retoldInstructions, stats.instructions)) {
      add(`${label}.share`, "share does not match retoldInstructions/instructions");
    }
    if (stats.complete !== (stats.functions > 0 && stats.retoldFunctions === stats.functions)) {
      add(`${label}.complete`, "complete does not match retoldFunctions/functions");
    }
    if (stats.complete) completeSubsystems++;
  });
  for (const [subsystem, expected] of bySubsystem) {
    if (expected.functions > 0 && !seenSubsystems.has(subsystem)) {
      add("subsystems", `missing subsystem '${subsystem}' with ${expected.functions} function(s)`);
    }
  }

  const liftedFunctions = report.sources.lifted.functions;
  const liftedInstructions = report.sources.lifted.instructions;
  if (liftedFunctions !== totalFunctions) {
    add("sources.lifted.functions", `expected ${totalFunctions}, got ${liftedFunctions}`);
  }
  if (liftedInstructions !== totalInstructions) {
    add("sources.lifted.instructions", `expected ${totalInstructions}, got ${liftedInstructions}`);
  }
  if (report.sources.migration !== null) {
    const migration = report.sources.migration;
    if (migration.migratedFunctions > totalFunctions) {
      add("sources.migration.migratedFunctions", "must not exceed total functions");
    }
    if (migration.migratedStages > MIGRATION_ORDER.length) {
      add(
        "sources.migration.migratedStages",
        `must not exceed migration stage count (${MIGRATION_ORDER.length})`,
      );
    }
    if (migration.migratedFunctions > 0 && migration.migratedStages === 0) {
      add("sources.migration.migratedStages", "migratedFunctions requires migratedStages");
    }
  }
  const migrationKindFunctions = report.functions.filter((fn) => fn.kinds.includes("migration")).length;
  if (migrationKindFunctions !== (report.sources.migration?.migratedFunctions ?? 0)) {
    add(
      "sources.migration.migratedFunctions",
      `expected ${migrationKindFunctions} function(s) with kind 'migration'`,
    );
  }
  const retellingKindFunctions = report.functions.filter((fn) =>
    fn.kinds.some((kind) => kind !== "migration"),
  ).length;
  if (retellingKindFunctions !== (report.sources.retellings?.entries ?? 0)) {
    add(
      "sources.retellings.entries",
      `expected ${retellingKindFunctions} function(s) with retelling kinds`,
    );
  }

  const seenVersions = new Set<string>();
  report.history.forEach((entry, index) => {
    const label = `history[${index}]`;
    if (seenVersions.has(entry.version)) add(`${label}.version`, `duplicate version '${entry.version}'`);
    seenVersions.add(entry.version);
    if (entry.retoldFunctions > entry.functions) {
      add(`${label}.retoldFunctions`, "must not exceed functions");
    }
    if (entry.retoldInstructions > entry.instructions) {
      add(`${label}.retoldInstructions`, "must not exceed instructions");
    }
    if (entry.share !== roundCoverageShare(entry.retoldInstructions, entry.instructions)) {
      add(`${label}.share`, "share does not match retoldInstructions/instructions");
    }
    const previous = index > 0 ? report.history[index - 1]! : null;
    const growth = entry.growth;
    if (previous === null) {
      if (growth.fromVersion !== null) add(`${label}.growth.fromVersion`, "first history entry requires null");
      if (
        growth.deltaTotalFunctions !== 0 ||
        growth.deltaRetoldFunctions !== 0 ||
        growth.deltaTotalInstructions !== 0 ||
        growth.deltaRetoldInstructions !== 0 ||
        growth.deltaShare !== 0
      ) {
        add(`${label}.growth`, "first history entry requires zero deltas");
      }
    } else {
      if (growth.fromVersion !== previous.version) {
        add(
          `${label}.growth.fromVersion`,
          `expected '${previous.version}', got '${String(growth.fromVersion)}'`,
        );
      }
      if (growth.deltaTotalFunctions !== entry.functions - previous.functions) {
        add(`${label}.growth.deltaTotalFunctions`, "delta does not match previous history entry");
      }
      if (growth.deltaRetoldFunctions !== entry.retoldFunctions - previous.retoldFunctions) {
        add(`${label}.growth.deltaRetoldFunctions`, "delta does not match previous history entry");
      }
      if (growth.deltaTotalInstructions !== entry.instructions - previous.instructions) {
        add(`${label}.growth.deltaTotalInstructions`, "delta does not match previous history entry");
      }
      if (growth.deltaRetoldInstructions !== entry.retoldInstructions - previous.retoldInstructions) {
        add(`${label}.growth.deltaRetoldInstructions`, "delta does not match previous history entry");
      }
      if (growth.deltaShare !== roundShareValue(entry.share - previous.share)) {
        add(`${label}.growth.deltaShare`, "deltaShare does not match previous history entry");
      }
    }
  });

  const last = report.history[report.history.length - 1]!;
  if (last.version !== report.version) {
    add("version", `expected latest history version '${last.version}', got '${report.version}'`);
  }
  if (last.functions !== totalFunctions) add("history[-1].functions", `expected ${totalFunctions}`);
  if (last.retoldFunctions !== retoldFunctions) add("history[-1].retoldFunctions", `expected ${retoldFunctions}`);
  if (last.instructions !== totalInstructions) add("history[-1].instructions", `expected ${totalInstructions}`);
  if (last.retoldInstructions !== retoldInstructions) {
    add("history[-1].retoldInstructions", `expected ${retoldInstructions}`);
  }
  if (last.sources.liftedHash !== report.sources.lifted.hash) {
    add("history[-1].sources.liftedHash", "does not match current sources.lifted.hash");
  }
  if (last.sources.migrationHash !== (report.sources.migration?.hash ?? null)) {
    add("history[-1].sources.migrationHash", "does not match current sources.migration hash");
  }
  if (last.sources.retellingsHash !== (report.sources.retellings?.hash ?? null)) {
    add("history[-1].sources.retellingsHash", "does not match current sources.retellings hash");
  }

  const summary = report.summary;
  const share = roundCoverageShare(retoldInstructions, totalInstructions);
  if (summary.functions !== totalFunctions) add("summary.functions", `expected ${totalFunctions}`);
  if (summary.retoldFunctions !== retoldFunctions) add("summary.retoldFunctions", `expected ${retoldFunctions}`);
  if (summary.remainingFunctions !== totalFunctions - retoldFunctions) {
    add("summary.remainingFunctions", "does not match functions minus retoldFunctions");
  }
  if (summary.instructions !== totalInstructions) {
    add("summary.instructions", `expected ${totalInstructions}`);
  }
  if (summary.retoldInstructions !== retoldInstructions) {
    add("summary.retoldInstructions", `expected ${retoldInstructions}`);
  }
  if (summary.remainingInstructions !== totalInstructions - retoldInstructions) {
    add("summary.remainingInstructions", "does not match instructions minus retoldInstructions");
  }
  if (summary.share !== share) add("summary.share", "does not match retoldInstructions/instructions");
  const complete = retoldFunctions === totalFunctions && retoldInstructions === totalInstructions && share === 1;
  if (summary.complete !== complete) add("summary.complete", "does not match full coverage");
  if (summary.subsystems !== report.subsystems.length) {
    add("summary.subsystems", `expected ${report.subsystems.length}`);
  }
  if (summary.completeSubsystems !== completeSubsystems) {
    add("summary.completeSubsystems", `expected ${completeSubsystems}`);
  }
  if (summary.historyEntries !== report.history.length) {
    add("summary.historyEntries", `expected ${report.history.length}`);
  }
  if (summary.currentVersion !== report.version) {
    add("summary.currentVersion", `expected '${report.version}'`);
  }
  if (summary.previousVersion !== last.growth.fromVersion) {
    add("summary.previousVersion", `expected '${String(last.growth.fromVersion)}'`);
  }
  if (canonicalJson(summary.growth) !== canonicalJson(last.growth)) {
    add("summary.growth", "does not match latest history growth");
  }
  if (summary.warnings !== report.warnings.length) {
    add("summary.warnings", `expected ${report.warnings.length}`);
  }
  return issues;
}

export function validateSemanticCoverage(
  input: unknown,
): { valid: true; report: SemanticCoverageReport } | { valid: false; errors: string[] } {
  const parsed = semanticCoverageSchema.safeParse(input);
  if (!parsed.success) return { valid: false, errors: formatZodIssues(parsed.error) };
  const issues = collectCoverageIssues(parsed.data);
  if (issues.length > 0) return { valid: false, errors: issues };
  const expected = computeSemanticCoverageHash(parsed.data);
  if (parsed.data.contentHash !== expected) {
    return {
      valid: false,
      errors: [`contentHash: mismatch (expected ${expected}, got ${parsed.data.contentHash})`],
    };
  }
  return { valid: true, report: parsed.data };
}

export function parseSemanticCoverage(input: unknown): SemanticCoverageReport {
  const result = validateSemanticCoverage(input);
  if (!result.valid) throw new SemanticCoverageValidationError(result.errors);
  return result.report;
}

export function parseSemanticCoverageJson(text: string): SemanticCoverageReport {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new SemanticCoverageValidationError([
      `JSON parse error: ${error instanceof Error ? error.message : String(error)}`,
    ]);
  }
  return parseSemanticCoverage(parsed);
}

export function stringifySemanticCoverage(report: SemanticCoverageReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}
