// Этап 15.2: контракт паспорта качества корпуса ROM (`quality-passport` v1):
// грейды A/B/C/D, кластеризация причин («одна причина — много игр»), автоочередь доработок
// и история перепрогонов корпуса после улучшений. Браузерно-безопасные zod-схемы.

import { z } from "zod";
import { canonicalJson, sha256Hex } from "./content-hash.js";

export const QUALITY_PASSPORT_SCHEMA_VERSION = 1 as const;
export const QUALITY_PASSPORT_FORMAT = "quality-passport" as const;
export const QUALITY_PASSPORT_SOURCE_ENGINE = "ai-gen-reverser" as const;
export const QUALITY_PASSPORT_SOURCE_VERSION = "0.1.0";
export const QUALITY_PASSPORT_RULES_VERSION = 1 as const;

export const QUALITY_PASSPORT_GRADES = ["A", "B", "C", "D"] as const;
export type QualityGrade = (typeof QUALITY_PASSPORT_GRADES)[number];

export const QUALITY_PASSPORT_SCORE_BY_GRADE: Record<QualityGrade, number> = {
  A: 100,
  B: 75,
  C: 50,
  D: 0,
};

export const QUALITY_PASSPORT_CAUSE_CATEGORIES = [
  "corpus",
  "core",
  "remake",
  "semantic",
  "oracle",
  "io",
  "emulator",
  "tool",
  "queue",
  "other",
] as const;
export type QualityCauseCategory = (typeof QUALITY_PASSPORT_CAUSE_CATEGORIES)[number];

export const QUALITY_PASSPORT_CHECK_STATUSES = ["pass", "fail", "skip", "unknown"] as const;
export type QualityCheckStatus = (typeof QUALITY_PASSPORT_CHECK_STATUSES)[number];

export const QUALITY_PASSPORT_RERUN_REASONS = [
  "initial",
  "fingerprint-changed",
  "improvement",
  "force-rerun",
] as const;
export type QualityPassportRerunReason = (typeof QUALITY_PASSPORT_RERUN_REASONS)[number];

export const QUALITY_PASSPORT_CORPUS_LEVELS = ["failed", "starts", "menu", "gameplay"] as const;
export type QualityPassportCorpusLevel = (typeof QUALITY_PASSPORT_CORPUS_LEVELS)[number];

export const QUALITY_PASSPORT_CORPUS_FAILURE_CATEGORIES = [
  "read-error",
  "emulator-error",
  "fatal-stop",
  "step-limit",
  "no-display",
  "no-menu",
  "no-gameplay",
] as const;
export type QualityPassportCorpusFailureCategory =
  (typeof QUALITY_PASSPORT_CORPUS_FAILURE_CATEGORIES)[number];

export const QUALITY_PASSPORT_KINDS = ["synthetic", "homebrew", "local"] as const;
export type QualityPassportKind = (typeof QUALITY_PASSPORT_KINDS)[number];

export const QUALITY_PASSPORT_MAX_HISTORY = 100;
export const QUALITY_PASSPORT_MAX_ENTRIES = 5_000;
export const QUALITY_PASSPORT_MAX_CAUSES_PER_ENTRY = 64;
export const QUALITY_PASSPORT_MAX_CLUSTERS = 10_000;
export const QUALITY_PASSPORT_MAX_CHECKS = 64;
export const QUALITY_PASSPORT_MAX_RECORD_KEYS = 256;
export const QUALITY_PASSPORT_MAX_TOTAL_LINKS = 200_000;
export const QUALITY_PASSPORT_MAX_JSON_NODES = 2_000_000;
export const QUALITY_PASSPORT_MAX_JSON_DEPTH = 64;
export const QUALITY_PASSPORT_MAX_ZOD_ISSUES = 25;
export const QUALITY_PASSPORT_MAX_STRING = 1024;
export const QUALITY_PASSPORT_MAX_FRAMES = 600;

export class QualityPassportValidationError extends Error {
  readonly issues: string[];
  constructor(issues: string[]) {
    super(`Invalid quality-passport document: ${issues.join("; ")}`);
    this.name = "QualityPassportValidationError";
    this.issues = issues;
  }
}

const sha256Pattern = /^[0-9a-f]{64}$/;
const sha256Schema = z.string().regex(sha256Pattern, "expected lowercase sha256 hex");
const nonNegativeInt = z.number().int().min(0);
const positiveInt = z.number().int().positive();
const scoreSchema = z.number().int().min(0).max(100);
const entryIdPattern = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const entryIdSchema = z.string().min(1).max(128).regex(entryIdPattern, "must be a safe identifier");
const gameSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-z0-9][a-z0-9-]*$/, "expected game slug");
const causeIdSchema = z
  .string()
  .min(3)
  .max(180)
  .regex(/^[a-z][a-z0-9-]*(?:\.[a-z0-9][a-z0-9._-]*)+$/, "expected dotted cause id");
const checkIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-z][a-z0-9._-]*$/, "expected check id");
const metricKeySchema = z
  .string()
  .min(1)
  .max(96)
  .regex(/^[a-z][a-zA-Z0-9._-]*$/, "expected metric key");
const capabilityKeySchema = z
  .string()
  .min(1)
  .max(96)
  .regex(/^[a-z][a-zA-Z0-9._-]*$/, "expected capability key");
const textSchema = z.string().min(1).max(QUALITY_PASSPORT_MAX_STRING);
const errorTextSchema = z.string().min(1).max(512).nullable();
const singleLineLabelSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[^\u0000-\u001f\u007f]+$/, "control characters are not allowed");
const gradeSchema = z.enum(QUALITY_PASSPORT_GRADES);
const causeCategorySchema = z.enum(QUALITY_PASSPORT_CAUSE_CATEGORIES);
const kindSchema = z.enum(QUALITY_PASSPORT_KINDS);
const safeRelativePathSchema = z
  .string()
  .min(1)
  .max(512)
  .refine(
    (value) =>
      !value.includes("\\") &&
      !value.includes("\0") &&
      !value.startsWith("/") &&
      !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value) &&
      value.split("/").every((segment) => segment.length > 0 && segment !== "." && segment !== ".."),
    "expected safe workspace-relative POSIX path",
  );

const gradeCountsSchema = z
  .object({
    A: nonNegativeInt,
    B: nonNegativeInt,
    C: nonNegativeInt,
    D: nonNegativeInt,
  })
  .strict();

const gradeDeltaSchema = z
  .object({
    A: z.number().int(),
    B: z.number().int(),
    C: z.number().int(),
    D: z.number().int(),
  })
  .strict();

const coreArtifactsSchema = z
  .object({
    exactCore: z.boolean(),
    linkedCore: z.boolean(),
    wasm: z.boolean(),
    romImage: z.boolean(),
    coherent: z.boolean(),
    functions: nonNegativeInt,
    error: errorTextSchema,
  })
  .strict();

const remakeArtifactsSchema = z
  .object({
    present: z.boolean(),
    valid: z.boolean(),
    scenes: nonNegativeInt,
    levels: nonNegativeInt,
    assets: nonNegativeInt,
    functions: nonNegativeInt,
    error: errorTextSchema,
  })
  .strict();

const liftedArtifactsSchema = z
  .object({
    present: z.boolean(),
    valid: z.boolean(),
    functions: nonNegativeInt,
    error: errorTextSchema,
  })
  .strict();

const presenceArtifactsSchema = z
  .object({
    present: z.boolean(),
    valid: z.boolean(),
    error: errorTextSchema,
  })
  .strict();

const semanticCoverageArtifactsSchema = z
  .object({
    present: z.boolean(),
    valid: z.boolean(),
    complete: z.boolean(),
    share: z.number().min(0).max(1).nullable(),
    error: errorTextSchema,
  })
  .strict();

const equivalenceArtifactsSchema = z
  .object({
    present: z.boolean(),
    valid: z.boolean(),
    fullyEquivalent: z.boolean(),
    framesMatched: nonNegativeInt,
    framesCompared: nonNegativeInt,
    ramMatched: nonNegativeInt,
    ramCompared: nonNegativeInt,
    audioMatched: nonNegativeInt,
    audioCompared: nonNegativeInt,
    error: errorTextSchema,
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.framesMatched > value.framesCompared) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["framesMatched"], message: "framesMatched must not exceed framesCompared" });
    }
    if (value.ramMatched > value.ramCompared) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["ramMatched"], message: "ramMatched must not exceed ramCompared" });
    }
    if (value.audioMatched > value.audioCompared) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["audioMatched"], message: "audioMatched must not exceed audioCompared" });
    }
  });

export const qualityPassportArtifactsSchema = z
  .object({
    core: coreArtifactsSchema,
    remake: remakeArtifactsSchema,
    lifted: liftedArtifactsSchema,
    generatedRules: presenceArtifactsSchema,
    markup: presenceArtifactsSchema,
    semanticCoverage: semanticCoverageArtifactsSchema,
    equivalence: equivalenceArtifactsSchema,
  })
  .strict();

const corpusOracleEvidenceSchema = z
  .object({
    framesMatched: nonNegativeInt,
    framesCompared: positiveInt,
    ramDifferingBytes: nonNegativeInt,
    audioEqual: z.boolean(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.framesMatched > value.framesCompared) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["framesMatched"], message: "framesMatched must not exceed framesCompared" });
    }
  });

const corpusEvidenceSchema = z
  .object({
    stopReason: z.string().min(1).max(64),
    halted: z.boolean(),
    frames: nonNegativeInt,
    steps: nonNegativeInt,
    highest: z.enum(QUALITY_PASSPORT_CORPUS_LEVELS),
    failure: z
      .object({
        category: z.enum(QUALITY_PASSPORT_CORPUS_FAILURE_CATEGORIES),
        detail: z.string().min(1).max(QUALITY_PASSPORT_MAX_STRING),
      })
      .strict()
      .nullable(),
    oracle: corpusOracleEvidenceSchema.nullable(),
  })
  .strict();

const causeSchema = z
  .object({
    id: causeIdSchema,
    category: causeCategorySchema,
    title: z.string().min(1).max(200),
    detail: z.string().min(1).max(QUALITY_PASSPORT_MAX_STRING),
  })
  .strict();

const checkSchema = z
  .object({
    id: checkIdSchema,
    name: z.string().min(1).max(160),
    status: z.enum(QUALITY_PASSPORT_CHECK_STATUSES),
    detail: z.string().min(1).max(512).optional(),
  })
  .strict();

const entryBaseSchema = z
  .object({
    id: entryIdSchema,
    title: z.string().min(1).max(256).optional(),
    kind: kindSchema,
    game: gameSchema.nullable(),
    rom: z
      .object({
        size: nonNegativeInt,
        sha256: sha256Schema,
        path: safeRelativePathSchema.optional(),
      })
      .strict(),
    grade: gradeSchema,
    score: scoreSchema,
    capabilities: z
      .record(capabilityKeySchema, z.boolean())
      .refine((value) => Object.keys(value).length <= QUALITY_PASSPORT_MAX_RECORD_KEYS, {
        message: `capabilities must have at most ${QUALITY_PASSPORT_MAX_RECORD_KEYS} keys`,
      }),
    metrics: z
      .record(metricKeySchema, z.number().finite())
      .refine((value) => Object.keys(value).length <= QUALITY_PASSPORT_MAX_RECORD_KEYS, {
        message: `metrics must have at most ${QUALITY_PASSPORT_MAX_RECORD_KEYS} keys`,
      }),
    checks: z.array(checkSchema).max(QUALITY_PASSPORT_MAX_CHECKS),
    causes: z.array(causeSchema).max(QUALITY_PASSPORT_MAX_CAUSES_PER_ENTRY),
    gaps: z.array(z.string().min(1).max(QUALITY_PASSPORT_MAX_STRING)).max(256),
    warnings: z.array(z.string().min(1).max(QUALITY_PASSPORT_MAX_STRING)).max(256),
    evidence: z
      .object({
        corpus: corpusEvidenceSchema,
        artifacts: qualityPassportArtifactsSchema,
      })
      .strict(),
  })
  .strict();

export type QualityPassportCoreArtifacts = z.output<typeof coreArtifactsSchema>;
export type QualityPassportRemakeArtifacts = z.output<typeof remakeArtifactsSchema>;
export type QualityPassportLiftedArtifacts = z.output<typeof liftedArtifactsSchema>;
export type QualityPassportPresenceArtifacts = z.output<typeof presenceArtifactsSchema>;
export type QualityPassportSemanticCoverageArtifacts = z.output<typeof semanticCoverageArtifactsSchema>;
export type QualityPassportEquivalenceArtifacts = z.output<typeof equivalenceArtifactsSchema>;
export type QualityPassportArtifacts = z.output<typeof qualityPassportArtifactsSchema>;
export type QualityPassportCorpusEvidence = z.output<typeof corpusEvidenceSchema>;
export type QualityPassportCause = z.output<typeof causeSchema>;
export type QualityPassportCheck = z.output<typeof checkSchema>;
export type QualityPassportEntryBase = z.output<typeof entryBaseSchema>;
export type QualityPassportEntry = QualityPassportEntryBase & { contentHash: string };
export type QualityGradeCounts = z.output<typeof gradeCountsSchema>;

export function createEmptyQualityPassportArtifacts(): QualityPassportArtifacts {
  return {
    core: {
      exactCore: false,
      linkedCore: false,
      wasm: false,
      romImage: false,
      coherent: false,
      functions: 0,
      error: null,
    },
    remake: { present: false, valid: false, scenes: 0, levels: 0, assets: 0, functions: 0, error: null },
    lifted: { present: false, valid: false, functions: 0, error: null },
    generatedRules: { present: false, valid: false, error: null },
    markup: { present: false, valid: false, error: null },
    semanticCoverage: { present: false, valid: false, complete: false, share: null, error: null },
    equivalence: {
      present: false,
      valid: false,
      fullyEquivalent: false,
      framesMatched: 0,
      framesCompared: 0,
      ramMatched: 0,
      ramCompared: 0,
      audioMatched: 0,
      audioCompared: 0,
      error: null,
    },
  };
}

export function computeQualityPassportEntryHash(entry: Omit<QualityPassportEntry, "contentHash">): string {
  return sha256Hex(canonicalJson(entry));
}

const entrySchema = entryBaseSchema
  .extend({ contentHash: sha256Schema })
  .strict()
  .superRefine((entry, ctx) => {
    const seen = new Set<string>();
    for (const [index, cause] of entry.causes.entries()) {
      if (seen.has(cause.id)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["causes", index, "id"], message: `duplicate cause id ${cause.id}` });
      }
      seen.add(cause.id);
    }
    const expectedScore = QUALITY_PASSPORT_SCORE_BY_GRADE[entry.grade];
    if (entry.score !== expectedScore) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["score"],
        message: `score must equal ${expectedScore} for grade ${entry.grade}`,
      });
    }
    const { contentHash, ...withoutHash } = entry;
    const expectedHash = computeQualityPassportEntryHash(withoutHash);
    if (contentHash !== expectedHash) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["contentHash"], message: "contentHash does not match entry contents" });
    }
  });

const clusterSchema = z
  .object({
    id: causeIdSchema,
    category: causeCategorySchema,
    title: z.string().min(1).max(200),
    detail: z.string().min(1).max(QUALITY_PASSPORT_MAX_STRING),
    entryCount: positiveInt,
    entries: z.array(entryIdSchema).min(1).max(QUALITY_PASSPORT_MAX_ENTRIES),
    grades: gradeCountsSchema,
  })
  .strict();

const expectedChangeSchema = z
  .object({
    entryId: entryIdSchema,
    game: gameSchema.nullable(),
    from: gradeSchema,
    to: gradeSchema,
  })
  .strict();

const queueItemSchema = z
  .object({
    rank: positiveInt,
    causeId: causeIdSchema,
    category: causeCategorySchema,
    title: z.string().min(1).max(200),
    action: z.string().min(1).max(512),
    affectedEntries: z.array(entryIdSchema).min(1).max(QUALITY_PASSPORT_MAX_ENTRIES),
    improvingEntries: nonNegativeInt,
    affectedGrades: gradeCountsSchema,
    potentialBestGrade: gradeSchema,
    expectedChanges: z.array(expectedChangeSchema).max(QUALITY_PASSPORT_MAX_ENTRIES),
  })
  .strict();

const historyEntrySchema = z
  .object({
    run: positiveInt,
    fingerprint: sha256Schema,
    toolVersion: z.string().min(1).max(64),
    improvement: singleLineLabelSchema.nullable(),
    reason: z.enum(QUALITY_PASSPORT_RERUN_REASONS),
    summary: z
      .object({
        total: nonNegativeInt,
        byGrade: gradeCountsSchema,
        openCauses: nonNegativeInt,
      })
      .strict(),
    entries: z
      .array(
        z
          .object({
            id: entryIdSchema,
            game: gameSchema.nullable(),
            grade: gradeSchema,
            score: scoreSchema,
            contentHash: sha256Schema,
          })
          .strict(),
      )
      .min(1)
      .max(QUALITY_PASSPORT_MAX_ENTRIES),
    openCauses: z.array(causeIdSchema).max(QUALITY_PASSPORT_MAX_CLUSTERS),
  })
  .strict();

const gradeChangeSchema = z
  .object({
    entryId: entryIdSchema,
    game: gameSchema.nullable(),
    from: gradeSchema,
    to: gradeSchema,
  })
  .strict();

const changesSchema = z
  .object({
    fromRun: positiveInt,
    fromFingerprint: sha256Schema,
    gradeImproved: z.array(gradeChangeSchema).max(QUALITY_PASSPORT_MAX_ENTRIES),
    gradeRegressed: z.array(gradeChangeSchema).max(QUALITY_PASSPORT_MAX_ENTRIES),
    addedEntries: z.array(entryIdSchema).max(QUALITY_PASSPORT_MAX_ENTRIES),
    removedEntries: z.array(entryIdSchema).max(QUALITY_PASSPORT_MAX_ENTRIES),
    resolvedCauses: z.array(causeIdSchema).max(QUALITY_PASSPORT_MAX_CLUSTERS),
    newCauses: z.array(causeIdSchema).max(QUALITY_PASSPORT_MAX_CLUSTERS),
    stillOpenCauses: z.array(causeIdSchema).max(QUALITY_PASSPORT_MAX_CLUSTERS),
    byGradeDelta: gradeDeltaSchema,
  })
  .strict();

export type QualityPassportCluster = z.output<typeof clusterSchema>;
export type QualityPassportQueueItem = z.output<typeof queueItemSchema>;
export type QualityPassportHistoryEntry = z.output<typeof historyEntrySchema>;
export type QualityPassportChanges = z.output<typeof changesSchema>;

const reportSummarySchema = z
  .object({
    total: positiveInt,
    byGrade: gradeCountsSchema,
    averageScore: z.number().min(0).max(100),
    entriesWithCauses: nonNegativeInt,
    openCauses: nonNegativeInt,
    queueItems: nonNegativeInt,
  })
  .strict();

export type QualityPassportSummary = z.output<typeof reportSummarySchema>;

const reportBaseSchema = z
  .object({
    schemaVersion: z.literal(QUALITY_PASSPORT_SCHEMA_VERSION),
    format: z.literal(QUALITY_PASSPORT_FORMAT),
    source: z
      .object({
        engine: z.literal(QUALITY_PASSPORT_SOURCE_ENGINE),
        version: z.string().min(1).max(64),
      })
      .strict(),
    config: z
      .object({
        frames: z.number().int().min(1).max(QUALITY_PASSPORT_MAX_FRAMES),
        region: z.enum(["ntsc", "pal"]),
        compareOracle: z.boolean(),
        rulesVersion: z.literal(QUALITY_PASSPORT_RULES_VERSION),
        toolFingerprint: singleLineLabelSchema,
      })
      .strict(),
    summary: reportSummarySchema,
    clusters: z.array(clusterSchema).max(QUALITY_PASSPORT_MAX_CLUSTERS),
    queue: z.array(queueItemSchema).max(QUALITY_PASSPORT_MAX_CLUSTERS),
    entries: z.array(entrySchema).min(1).max(QUALITY_PASSPORT_MAX_ENTRIES),
    warnings: z.array(z.string().min(1).max(512)).max(256),
    rerun: z
      .object({
        fingerprint: sha256Schema,
        toolVersion: z.string().min(1).max(64),
        improvement: singleLineLabelSchema.nullable(),
        reason: z.enum(QUALITY_PASSPORT_RERUN_REASONS),
        history: z.array(historyEntrySchema).min(1).max(QUALITY_PASSPORT_MAX_HISTORY),
        changes: changesSchema.nullable(),
      })
      .strict(),
  })
  .strict();

export type QualityPassportReport = z.output<typeof reportBaseSchema>;

function boundIssueText(value: string, maxLength: number): string {
  return value.length <= maxLength ? value : `${value.slice(0, maxLength - 3)}...`;
}

function formatZodIssues(error: z.ZodError): string[] {
  const limit = QUALITY_PASSPORT_MAX_ZOD_ISSUES;
  const issues = error.issues.slice(0, limit).map((issue) => {
    const where = issue.path.length > 0 ? issue.path.join(".") : "(root)";
    return `${boundIssueText(where, 200)}: ${boundIssueText(issue.message, 300)}`;
  });
  if (error.issues.length > limit) {
    issues.push(`... and ${error.issues.length - limit} more validation issue(s) omitted`);
  }
  return issues;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Дешёвая предпроверка сложности JSON до zod (15.2, безопасность):
 * защищает от исчерпания памяти/CPU на недоверенном passport.json (zod 3 накапливает
 * issue на каждый элемент массива). Лимиты намеренно выше реальных размеров корпуса.
 */
function preflightJsonComplexity(value: unknown): string | null {
  const stack: Array<{ value: unknown; depth: number }> = [{ value, depth: 0 }];
  let visited = 1;
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current.depth > QUALITY_PASSPORT_MAX_JSON_DEPTH) {
      return `root: JSON nesting exceeds ${QUALITY_PASSPORT_MAX_JSON_DEPTH} levels`;
    }
    const item = current.value;
    if (item === null || typeof item !== "object") continue;
    if (Array.isArray(item)) {
      if (item.length > QUALITY_PASSPORT_MAX_CLUSTERS) {
        return `root: JSON array exceeds ${QUALITY_PASSPORT_MAX_CLUSTERS} elements`;
      }
      visited += item.length;
      if (visited > QUALITY_PASSPORT_MAX_JSON_NODES) {
        return `root: JSON exceeds ${QUALITY_PASSPORT_MAX_JSON_NODES} nodes`;
      }
      for (let index = item.length - 1; index >= 0; index--) {
        stack.push({ value: item[index], depth: current.depth + 1 });
      }
    } else {
      const record = item as Record<string, unknown>;
      const keys = Object.keys(record);
      visited += keys.length;
      if (visited > QUALITY_PASSPORT_MAX_JSON_NODES) {
        return `root: JSON exceeds ${QUALITY_PASSPORT_MAX_JSON_NODES} nodes`;
      }
      for (let index = keys.length - 1; index >= 0; index--) {
        const key = keys[index]!;
        stack.push({ value: record[key], depth: current.depth + 1 });
      }
    }
  }
  return null;
}

function preflightStringArray(
  value: unknown,
  path: string,
  maxLength: number,
): { issue: string | null; length: number } {
  if (!Array.isArray(value)) return { issue: null, length: 0 };
  if (value.length > maxLength) {
    return { issue: `${path}: must have at most ${maxLength} elements`, length: 0 };
  }
  for (let index = 0; index < value.length; index++) {
    if (typeof value[index] !== "string") {
      return { issue: `${path}[${index}]: expected string`, length: 0 };
    }
  }
  return { issue: null, length: value.length };
}

/**
 * Дешёвая типизация «горячих» массивов до zod: при первом нестроковом/необъектном
 * элементе отклоняет документ, не давая zod накопить до миллионов issues.
 */
function preflightQualityPassportReport(value: unknown): string | null {
  if (!isPlainRecord(value)) return null; // тип/структуру проверит zod
  const rootArrays: Array<[string, number]> = [
    ["entries", QUALITY_PASSPORT_MAX_ENTRIES],
    ["clusters", QUALITY_PASSPORT_MAX_CLUSTERS],
    ["queue", QUALITY_PASSPORT_MAX_CLUSTERS],
    ["warnings", 256],
  ];
  for (const [key, limit] of rootArrays) {
    const candidate = value[key];
    if (Array.isArray(candidate) && candidate.length > limit) {
      return `${key}: must have at most ${limit} elements`;
    }
  }
  if (Array.isArray(value.entries)) {
    for (const [index, rawEntry] of value.entries.entries()) {
      if (!isPlainRecord(rawEntry)) return `entries[${index}]: expected object`;
      for (const [key, limit] of [
        ["checks", QUALITY_PASSPORT_MAX_CHECKS],
        ["causes", QUALITY_PASSPORT_MAX_CAUSES_PER_ENTRY],
        ["gaps", 256],
        ["warnings", 256],
      ] as const) {
        const candidate = rawEntry[key];
        if (Array.isArray(candidate) && candidate.length > limit) {
          return `entries[${index}].${key}: must have at most ${limit} elements`;
        }
      }
      for (const key of ["capabilities", "metrics"] as const) {
        const candidate = rawEntry[key];
        if (isPlainRecord(candidate) && Object.keys(candidate).length > QUALITY_PASSPORT_MAX_RECORD_KEYS) {
          return `entries[${index}].${key}: must have at most ${QUALITY_PASSPORT_MAX_RECORD_KEYS} keys`;
        }
      }
    }
  }
  let totalLinks = 0;
  if (Array.isArray(value.clusters)) {
    for (const [index, rawCluster] of value.clusters.entries()) {
      if (!isPlainRecord(rawCluster)) return `clusters[${index}]: expected object`;
      const entriesCheck = preflightStringArray(
        rawCluster.entries,
        `clusters[${index}].entries`,
        QUALITY_PASSPORT_MAX_ENTRIES,
      );
      if (entriesCheck.issue !== null) return entriesCheck.issue;
      totalLinks += entriesCheck.length;
      if (totalLinks > QUALITY_PASSPORT_MAX_TOTAL_LINKS) {
        return `clusters: total entries links exceed ${QUALITY_PASSPORT_MAX_TOTAL_LINKS}`;
      }
    }
  }
  totalLinks = 0;
  if (Array.isArray(value.queue)) {
    for (const [index, rawItem] of value.queue.entries()) {
      if (!isPlainRecord(rawItem)) return `queue[${index}]: expected object`;
      const affectedCheck = preflightStringArray(
        rawItem.affectedEntries,
        `queue[${index}].affectedEntries`,
        QUALITY_PASSPORT_MAX_ENTRIES,
      );
      if (affectedCheck.issue !== null) return affectedCheck.issue;
      if (Array.isArray(rawItem.expectedChanges)) {
        if (rawItem.expectedChanges.length > QUALITY_PASSPORT_MAX_ENTRIES) {
          return `queue[${index}].expectedChanges: must have at most ${QUALITY_PASSPORT_MAX_ENTRIES} elements`;
        }
        for (const [changeIndex, rawChange] of rawItem.expectedChanges.entries()) {
          if (!isPlainRecord(rawChange) || typeof rawChange.entryId !== "string") {
            return `queue[${index}].expectedChanges[${changeIndex}]: expected object with string entryId`;
          }
        }
      }
      totalLinks += affectedCheck.length;
      if (totalLinks > QUALITY_PASSPORT_MAX_TOTAL_LINKS) {
        return `queue: total affected entries links exceed ${QUALITY_PASSPORT_MAX_TOTAL_LINKS}`;
      }
    }
  }
  if (isPlainRecord(value.rerun)) {
    const rerun = value.rerun;
    if (Array.isArray(rerun.history)) {
      if (rerun.history.length > QUALITY_PASSPORT_MAX_HISTORY) {
        return `rerun.history: must have at most ${QUALITY_PASSPORT_MAX_HISTORY} elements`;
      }
      for (const [index, rawHistory] of rerun.history.entries()) {
        if (!isPlainRecord(rawHistory)) return `rerun.history[${index}]: expected object`;
        if (Array.isArray(rawHistory.entries)) {
          if (rawHistory.entries.length > QUALITY_PASSPORT_MAX_ENTRIES) {
            return `rerun.history[${index}].entries: must have at most ${QUALITY_PASSPORT_MAX_ENTRIES} elements`;
          }
          for (const [entryIndex, rawHistEntry] of rawHistory.entries.entries()) {
            if (!isPlainRecord(rawHistEntry) || typeof rawHistEntry.id !== "string") {
              return `rerun.history[${index}].entries[${entryIndex}]: expected object with string id`;
            }
          }
        }
        const openCheck = preflightStringArray(
          rawHistory.openCauses,
          `rerun.history[${index}].openCauses`,
          QUALITY_PASSPORT_MAX_CLUSTERS,
        );
        if (openCheck.issue !== null) return openCheck.issue;
      }
    }
    if (isPlainRecord(rerun.changes)) {
      const changes = rerun.changes;
      for (const key of ["gradeImproved", "gradeRegressed"] as const) {
        const candidate = changes[key];
        if (Array.isArray(candidate)) {
          if (candidate.length > QUALITY_PASSPORT_MAX_ENTRIES) {
            return `rerun.changes.${key}: must have at most ${QUALITY_PASSPORT_MAX_ENTRIES} elements`;
          }
          for (const [index, rawChange] of candidate.entries()) {
            if (!isPlainRecord(rawChange) || typeof rawChange.entryId !== "string") {
              return `rerun.changes.${key}[${index}]: expected object with string entryId`;
            }
          }
        }
      }
      for (const key of ["addedEntries", "removedEntries"] as const) {
        const check = preflightStringArray(changes[key], `rerun.changes.${key}`, QUALITY_PASSPORT_MAX_ENTRIES);
        if (check.issue !== null) return check.issue;
      }
      for (const key of ["resolvedCauses", "newCauses", "stillOpenCauses"] as const) {
        const check = preflightStringArray(
          changes[key],
          `rerun.changes.${key}`,
          QUALITY_PASSPORT_MAX_CLUSTERS,
        );
        if (check.issue !== null) return check.issue;
      }
    }
  }
  return null;
}

function gradeRank(grade: QualityGrade): number {
  return QUALITY_PASSPORT_GRADES.indexOf(grade);
}

function roundAverageScore(entries: readonly { score: number }[]): number {
  if (entries.length === 0) return 0;
  const sum = entries.reduce((acc, entry) => acc + entry.score, 0);
  return Math.round((sum / entries.length) * 100) / 100;
}

function isSortedUnique(values: readonly string[]): boolean {
  for (let index = 0; index < values.length; index++) {
    if (index > 0 && !(values[index - 1]! < values[index]!)) return false;
  }
  return true;
}

function sameStringSet(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

export function validateQualityPassportReport(value: unknown): QualityPassportReport {
  const complexityIssue = preflightJsonComplexity(value);
  if (complexityIssue !== null) throw new QualityPassportValidationError([complexityIssue]);
  const shapeIssue = preflightQualityPassportReport(value);
  if (shapeIssue !== null) throw new QualityPassportValidationError([shapeIssue]);
  const parsed = reportBaseSchema.safeParse(value);
  if (!parsed.success) throw new QualityPassportValidationError(formatZodIssues(parsed.error));
  const report = parsed.data;
  const issues: string[] = [];
  const add = (path: string, message: string): void => {
    issues.push(`${path}: ${message}`);
  };

  // Записи и сводка.
  const entriesById = new Map<string, QualityPassportEntry>();
  for (const [index, entry] of report.entries.entries()) {
    if (entriesById.has(entry.id)) add(`entries[${index}].id`, `duplicate entry id ${entry.id}`);
    entriesById.set(entry.id, entry);
  }
  const byGrade: QualityGradeCounts = { A: 0, B: 0, C: 0, D: 0 };
  let entriesWithCauses = 0;
  for (const entry of report.entries) {
    byGrade[entry.grade]++;
    if (entry.causes.length > 0) entriesWithCauses++;
  }
  const expectedSummary: QualityPassportSummary = {
    total: report.entries.length,
    byGrade,
    averageScore: roundAverageScore(report.entries),
    entriesWithCauses,
    openCauses: report.clusters.length,
    queueItems: report.queue.length,
  };
  for (const key of Object.keys(expectedSummary) as Array<keyof QualityPassportSummary>) {
    if (key === "byGrade") {
      for (const grade of QUALITY_PASSPORT_GRADES) {
        if (report.summary.byGrade[grade] !== byGrade[grade]) {
          add(`summary.byGrade.${grade}`, `must equal ${byGrade[grade]} (entries recount)`);
        }
      }
    } else if (report.summary[key] !== expectedSummary[key]) {
      add(`summary.${key}`, `must equal ${String(expectedSummary[key])}`);
    }
  }

  // Кластеры причин: ровно по одной записи на каждый cause id из entries.
  const entryCauses = new Map<string, { cause: QualityPassportCause; entry: QualityPassportEntry }[]>();
  for (const entry of report.entries) {
    for (const cause of entry.causes) {
      const list = entryCauses.get(cause.id) ?? [];
      list.push({ cause, entry });
      entryCauses.set(cause.id, list);
    }
  }
  const expectedClusterIds = [...entryCauses.keys()].sort();
  const actualClusterIds = report.clusters.map((cluster) => cluster.id);
  if (!sameStringSet(actualClusterIds, expectedClusterIds)) {
    add("clusters", "cluster ids must exactly match causes across entries, sorted by id");
  }
  for (const [index, cluster] of report.clusters.entries()) {
    const items = entryCauses.get(cluster.id);
    if (!items || items.length === 0) {
      add(`clusters[${index}].id`, `unknown cause id ${cluster.id}`);
      continue;
    }
    const expectedEntries = items.map((item) => item.entry.id).sort();
    if (!sameStringSet(cluster.entries, expectedEntries)) {
      add(`clusters[${index}].entries`, "entries must match entries carrying this cause, sorted");
    }
    if (cluster.entryCount !== expectedEntries.length) {
      add(`clusters[${index}].entryCount`, `must equal ${expectedEntries.length}`);
    }
    const expectedGrades: QualityGradeCounts = { A: 0, B: 0, C: 0, D: 0 };
    for (const item of items) expectedGrades[item.entry.grade]++;
    for (const grade of QUALITY_PASSPORT_GRADES) {
      if (cluster.grades[grade] !== expectedGrades[grade]) {
        add(`clusters[${index}].grades.${grade}`, `must equal ${expectedGrades[grade]}`);
      }
    }
    const first = [...items].sort((a, b) => (a.entry.id < b.entry.id ? -1 : a.entry.id > b.entry.id ? 1 : 0))[0]!;
    if (cluster.category !== first.cause.category) {
      add(`clusters[${index}].category`, `must equal ${first.cause.category}`);
    }
    if (cluster.title !== first.cause.title) {
      add(`clusters[${index}].title`, "must equal the first (by entry id) cause title");
    }
    if (cluster.detail !== first.cause.detail) {
      add(`clusters[${index}].detail`, "must equal the first (by entry id) cause detail");
    }
  }

  // Очередь доработок.
  const clusterById = new Map(report.clusters.map((cluster) => [cluster.id, cluster]));
  const queueSeen = new Set<string>();
  for (const [index, item] of report.queue.entries()) {
    if (item.rank !== index + 1) add(`queue[${index}].rank`, `must equal ${index + 1}`);
    if (queueSeen.has(item.causeId)) add(`queue[${index}].causeId`, `duplicate cause ${item.causeId}`);
    queueSeen.add(item.causeId);
    const cluster = clusterById.get(item.causeId);
    if (!cluster) {
      add(`queue[${index}].causeId`, `unknown cause ${item.causeId}`);
      continue;
    }
    if (!sameStringSet(item.affectedEntries, cluster.entries)) {
      add(`queue[${index}].affectedEntries`, "must match cluster entries, sorted");
    }
    if (item.category !== cluster.category) add(`queue[${index}].category`, "must match cluster category");
    if (item.title !== cluster.title) add(`queue[${index}].title`, "must match cluster title");
    const affectedGrades: QualityGradeCounts = { A: 0, B: 0, C: 0, D: 0 };
    for (const entryId of cluster.entries) {
      const entry = entriesById.get(entryId);
      if (entry) affectedGrades[entry.grade]++;
    }
    for (const grade of QUALITY_PASSPORT_GRADES) {
      if (item.affectedGrades[grade] !== affectedGrades[grade]) {
        add(`queue[${index}].affectedGrades.${grade}`, `must equal ${affectedGrades[grade]}`);
      }
    }
    if (item.expectedChanges.length !== item.improvingEntries) {
      add(`queue[${index}].improvingEntries`, "must equal expectedChanges.length");
    }
    const changeIds = item.expectedChanges.map((change) => change.entryId);
    if (!isSortedUnique(changeIds)) add(`queue[${index}].expectedChanges`, "must be sorted by unique entryId");
    const changeById = new Map(item.expectedChanges.map((change) => [change.entryId, change]));
    const affectedSet = new Set(item.affectedEntries);
    for (const [changeIndex, change] of item.expectedChanges.entries()) {
      if (!affectedSet.has(change.entryId)) {
        add(`queue[${index}].expectedChanges[${changeIndex}].entryId`, "must be an affected entry");
      }
      const entry = entriesById.get(change.entryId);
      if (entry) {
        if (entry.grade !== change.from) add(`queue[${index}].expectedChanges[${changeIndex}].from`, `must equal current grade ${entry.grade}`);
        if (entry.game !== change.game) add(`queue[${index}].expectedChanges[${changeIndex}].game`, "must equal entry game");
      }
      if (gradeRank(change.to) >= gradeRank(change.from)) {
        add(`queue[${index}].expectedChanges[${changeIndex}].to`, "potential grade must be better than current grade");
      }
    }
    // potentialBestGrade = лучший грейд среди затронутых записей после снятия причины:
    // для improving-записей это expectedChanges.to, для остальных — текущий грейд.
    let bestRank = QUALITY_PASSPORT_GRADES.length - 1;
    for (const entryId of cluster.entries) {
      const change = changeById.get(entryId);
      const entry = entriesById.get(entryId);
      const grade = change ? change.to : entry?.grade;
      if (grade) bestRank = Math.min(bestRank, gradeRank(grade));
    }
    const expectedPotential = QUALITY_PASSPORT_GRADES[bestRank];
    if (item.potentialBestGrade !== expectedPotential) {
      add(`queue[${index}].potentialBestGrade`, `must equal ${expectedPotential} (best grade across affected entries)`);
    }
  }
  if (queueSeen.size !== report.clusters.length) {
    add("queue", "every open cause cluster must have exactly one queue item");
  }
  const expectedQueueOrder = [...report.queue]
    .sort(
      (a, b) =>
        b.improvingEntries - a.improvingEntries ||
        b.affectedEntries.length - a.affectedEntries.length ||
        gradeRank(a.potentialBestGrade) - gradeRank(b.potentialBestGrade) ||
        (a.causeId < b.causeId ? -1 : a.causeId > b.causeId ? 1 : 0),
    )
    .map((item) => item.causeId);
  const actualQueueOrder = report.queue.map((item) => item.causeId);
  if (!sameStringSet(actualQueueOrder, expectedQueueOrder)) {
    add(
      "queue",
      "queue must be sorted by improvingEntries desc, affectedEntries.length desc, potentialBestGrade, causeId",
    );
  }

  // История перепрогонов.
  const history = report.rerun.history;
  for (const [index, item] of history.entries()) {
    if (index > 0 && item.run !== history[index - 1]!.run + 1) {
      add(`rerun.history[${index}].run`, "runs must be consecutive");
    }
    const entryIds = item.entries.map((entry) => entry.id);
    if (!isSortedUnique(entryIds)) add(`rerun.history[${index}].entries`, "must be sorted by unique entry id");
    if (!isSortedUnique(item.openCauses)) add(`rerun.history[${index}].openCauses`, "must be sorted by unique cause id");
    const histByGrade: QualityGradeCounts = { A: 0, B: 0, C: 0, D: 0 };
    for (const entry of item.entries) histByGrade[entry.grade]++;
    for (const grade of QUALITY_PASSPORT_GRADES) {
      if (item.summary.byGrade[grade] !== histByGrade[grade]) {
        add(`rerun.history[${index}].summary.byGrade.${grade}`, "must match history entries");
      }
    }
    if (item.summary.total !== item.entries.length) add(`rerun.history[${index}].summary.total`, "must equal entries.length");
    if (item.summary.openCauses !== item.openCauses.length) add(`rerun.history[${index}].summary.openCauses`, "must equal openCauses.length");
  }
  const last = history[history.length - 1]!;
  if (last.fingerprint !== report.rerun.fingerprint) add("rerun.fingerprint", "must equal latest history fingerprint");
  if (last.toolVersion !== report.rerun.toolVersion) add("rerun.toolVersion", "must equal latest history toolVersion");
  if (last.improvement !== report.rerun.improvement) add("rerun.improvement", "must equal latest history improvement");
  if (last.reason !== report.rerun.reason) add("rerun.reason", "must equal latest history reason");
  if (last.summary.total !== report.summary.total) add("rerun.history[last].summary.total", "must equal report.summary.total");
  if (last.summary.openCauses !== report.summary.openCauses) add("rerun.history[last].summary.openCauses", "must equal report.summary.openCauses");
  for (const grade of QUALITY_PASSPORT_GRADES) {
    if (last.summary.byGrade[grade] !== report.summary.byGrade[grade]) {
      add(`rerun.history[last].summary.byGrade.${grade}`, "must equal report.summary.byGrade");
    }
  }
  const expectedOpenCauses = report.clusters.map((cluster) => cluster.id);
  if (!sameStringSet(last.openCauses, expectedOpenCauses)) {
    add("rerun.history[last].openCauses", "must equal current cluster ids");
  }
  const sortedCurrentEntries = [...report.entries].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  if (last.entries.length !== sortedCurrentEntries.length) {
    add("rerun.history[last].entries", "must match current entries");
  } else {
    for (const [index, current] of sortedCurrentEntries.entries()) {
      const histEntry = last.entries[index]!;
      if (
        histEntry.id !== current.id ||
        histEntry.game !== current.game ||
        histEntry.grade !== current.grade ||
        histEntry.score !== current.score ||
        histEntry.contentHash !== current.contentHash
      ) {
        add(`rerun.history[last].entries[${index}]`, "must match current entry id/game/grade/score/contentHash");
      }
    }
  }

  // Изменения относительно предыдущего прогона (пересчитываются из истории).
  if (history.length === 1) {
    if (report.rerun.changes !== null) add("rerun.changes", "initial run must not carry changes");
  } else if (report.rerun.changes !== null) {
    const previous = history[history.length - 2]!;
    const changes = report.rerun.changes;
    if (changes.fromRun !== previous.run) add("rerun.changes.fromRun", `must equal ${previous.run}`);
    if (changes.fromFingerprint !== previous.fingerprint) add("rerun.changes.fromFingerprint", "must equal previous fingerprint");
    const prevEntries = new Map(previous.entries.map((entry) => [entry.id, entry]));
    const curEntries = new Map(last.entries.map((entry) => [entry.id, entry]));
    const expectedImproved: Array<{ entryId: string; game: string | null; from: QualityGrade; to: QualityGrade }> = [];
    const expectedRegressed: typeof expectedImproved = [];
    for (const [id, current] of curEntries) {
      const before = prevEntries.get(id);
      if (!before) continue;
      if (gradeRank(current.grade) < gradeRank(before.grade)) {
        expectedImproved.push({ entryId: id, game: current.game, from: before.grade, to: current.grade });
      } else if (gradeRank(current.grade) > gradeRank(before.grade)) {
        expectedRegressed.push({ entryId: id, game: current.game, from: before.grade, to: current.grade });
      }
    }
    expectedImproved.sort((a, b) => (a.entryId < b.entryId ? -1 : a.entryId > b.entryId ? 1 : 0));
    expectedRegressed.sort((a, b) => (a.entryId < b.entryId ? -1 : a.entryId > b.entryId ? 1 : 0));
    if (canonicalJson(changes.gradeImproved) !== canonicalJson(expectedImproved)) {
      add("rerun.changes.gradeImproved", "must match grade improvements between history[-2] and history[-1]");
    }
    if (canonicalJson(changes.gradeRegressed) !== canonicalJson(expectedRegressed)) {
      add("rerun.changes.gradeRegressed", "must match grade regressions between history[-2] and history[-1]");
    }
    const expectedAdded = [...curEntries.keys()].filter((id) => !prevEntries.has(id)).sort();
    const expectedRemoved = [...prevEntries.keys()].filter((id) => !curEntries.has(id)).sort();
    if (!sameStringSet(changes.addedEntries, expectedAdded)) add("rerun.changes.addedEntries", "must match newly added entries");
    if (!sameStringSet(changes.removedEntries, expectedRemoved)) add("rerun.changes.removedEntries", "must match removed entries");
    const prevOpen = new Set(previous.openCauses);
    const curOpen = new Set(last.openCauses);
    const expectedResolved = [...prevOpen].filter((id) => !curOpen.has(id)).sort();
    const expectedNew = [...curOpen].filter((id) => !prevOpen.has(id)).sort();
    const expectedStill = [...curOpen].filter((id) => prevOpen.has(id)).sort();
    if (!sameStringSet(changes.resolvedCauses, expectedResolved)) add("rerun.changes.resolvedCauses", "must match causes resolved since previous run");
    if (!sameStringSet(changes.newCauses, expectedNew)) add("rerun.changes.newCauses", "must match causes added since previous run");
    if (!sameStringSet(changes.stillOpenCauses, expectedStill)) add("rerun.changes.stillOpenCauses", "must match still-open causes");
    for (const grade of QUALITY_PASSPORT_GRADES) {
      const expectedDelta = last.summary.byGrade[grade] - previous.summary.byGrade[grade];
      if (changes.byGradeDelta[grade] !== expectedDelta) {
        add(`rerun.changes.byGradeDelta.${grade}`, `must equal ${expectedDelta}`);
      }
    }
  } else {
    add("rerun.changes", "non-initial run must carry changes");
  }

  if (issues.length > 0) throw new QualityPassportValidationError(issues);
  return report;
}

export function parseQualityPassportReportJson(text: string): QualityPassportReport {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch (error) {
    throw new QualityPassportValidationError([
      `invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
    ]);
  }
  return validateQualityPassportReport(parsed);
}

export function stringifyQualityPassportReport(report: QualityPassportReport): string {
  return `${JSON.stringify(validateQualityPassportReport(report), null, 2)}\n`;
}
