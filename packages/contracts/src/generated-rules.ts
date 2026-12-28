// Этап 14.3: отчёт автогенерации правил и данных без адаптеров под игру
// (`generated-rules` v1). Детерминированно собирает GameplayAsset и правила
// с evidence/confidence из авторазборщиков (code-map, data-map, markup, lifted,
// autoconfig) и явных ручных патчей. Модуль браузерно-безопасен (zod + чистый TS),
// ROM-путей и байтов ROM в отчёте нет — только размер/SHA-256 и производные данные.

import { z } from "zod";
import { CONTENT_HASH_PATTERN, canonicalJson, sha256Hex } from "./content-hash.js";
import { gameplayAssetSchema, type GameplayAsset } from "./gameplay.js";

export const GENERATED_RULES_SCHEMA_VERSION = 1 as const;
export const GENERATED_RULES_FORMAT = "generated-rules" as const;
export const GENERATED_RULES_GENERATOR = "ai-gen-reverser/generated-rules" as const;
export const GENERATED_RULES_GENERATOR_VERSION = "0.1.0" as const;

export const GENERATED_RULE_KINDS = [
  "entity",
  "player",
  "victory",
  "defeat",
  "mission",
  "spawn",
  "subsystem",
] as const;
export type GeneratedRuleKind = (typeof GENERATED_RULE_KINDS)[number];

export const GENERATED_DATA_KINDS = [
  "entity",
  "placement",
  "table",
  "constant",
  "entry-point",
  "text",
] as const;
export type GeneratedDataKind = (typeof GENERATED_DATA_KINDS)[number];

export const GENERATED_RULE_SUBSYSTEMS = [
  "input",
  "movement",
  "ai",
  "combat",
  "hud",
  "menu",
  "map",
  "audio",
  "video",
  "system",
  "other",
] as const;
export type GeneratedRuleSubsystem = (typeof GENERATED_RULE_SUBSYSTEMS)[number];

export const GENERATED_RULES_CONFIDENCE = ["high", "medium", "low"] as const;
export type GeneratedRulesConfidence = (typeof GENERATED_RULES_CONFIDENCE)[number];

const sha256Schema = z.string().regex(CONTENT_HASH_PATTERN, "expected lowercase hex sha256");
const identifierSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "expected simple identifier");
const stableIdSchema = z
  .string()
  .min(3)
  .max(192)
  .regex(/^[a-z][a-z0-9-]*(?::[A-Za-z0-9][A-Za-z0-9._-]*)+$/, "expected stable id '<kind>:<value>'");
const hexAddressSchema = z.string().regex(/^0x[0-9A-F]{6}$/, "expected 0xXXXXXX uppercase hex address");
const primitiveSchema = z.union([z.string().max(512), z.number().finite(), z.boolean()]);
const parametersSchema = z.record(
  z.string().min(1).max(64).regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "expected parameter identifier"),
  primitiveSchema,
);
const evidenceSchema = z.array(z.string().min(1).max(512)).min(1).max(32);

export const generatedRuleSchema = z
  .object({
    id: stableIdSchema,
    kind: z.enum(GENERATED_RULE_KINDS),
    subsystem: z.enum(GENERATED_RULE_SUBSYSTEMS),
    description: z.string().min(1).max(512),
    parameters: parametersSchema,
    confidence: z.enum(GENERATED_RULES_CONFIDENCE),
    evidence: evidenceSchema,
  })
  .strict();
export type GeneratedRule = z.output<typeof generatedRuleSchema>;

export const generatedDataItemSchema = z
  .object({
    id: stableIdSchema,
    kind: z.enum(GENERATED_DATA_KINDS),
    name: identifierSchema,
    address: hexAddressSchema.optional(),
    details: parametersSchema,
    confidence: z.enum(GENERATED_RULES_CONFIDENCE),
    evidence: evidenceSchema,
  })
  .strict();
export type GeneratedDataItem = z.output<typeof generatedDataItemSchema>;

export const generatedRulesSourcesSchema = z
  .object({
    codeMap: z
      .object({ provided: z.boolean(), functions: z.number().int().min(0) })
      .strict(),
    dataMap: z
      .object({
        provided: z.boolean(),
        tables: z.number().int().min(0),
        texts: z.number().int().min(0),
        rules: z.number().int().min(0),
      })
      .strict(),
    markup: z
      .object({
        provided: z.boolean(),
        entities: z.number().int().min(0),
        functions: z.number().int().min(0),
        bindings: z.number().int().min(0),
      })
      .strict(),
    lifted: z
      .object({
        provided: z.boolean(),
        functions: z.number().int().min(0),
        subsystems: z.number().int().min(0),
      })
      .strict(),
    config: z
      .object({
        provided: z.boolean(),
        entities: z.number().int().min(0),
        tables: z.number().int().min(0),
        constants: z.number().int().min(0),
        entryPoints: z.number().int().min(0),
      })
      .strict(),
    manualGameplay: z
      .object({
        provided: z.boolean(),
        entities: z.number().int().min(0),
        placements: z.number().int().min(0),
        tables: z.number().int().min(0),
        entryPoints: z.number().int().min(0),
      })
      .strict(),
  })
  .strict();

export const generatedRulesSummarySchema = z
  .object({
    rules: z.number().int().min(0),
    data: z.number().int().min(0),
    entities: z.number().int().min(0),
    placements: z.number().int().min(0),
    tables: z.number().int().min(0),
    constants: z.number().int().min(0),
    entryPoints: z.number().int().min(0),
    texts: z.number().int().min(0),
    highConfidence: z.number().int().min(0),
    mediumConfidence: z.number().int().min(0),
    lowConfidence: z.number().int().min(0),
    warnings: z.number().int().min(0),
  })
  .strict();

export const generatedRulesReportSchema = z
  .object({
    schemaVersion: z.literal(GENERATED_RULES_SCHEMA_VERSION),
    format: z.literal(GENERATED_RULES_FORMAT),
    generator: z.literal(GENERATED_RULES_GENERATOR),
    generatorVersion: z.literal(GENERATED_RULES_GENERATOR_VERSION),
    game: identifierSchema,
    rom: z
      .object({
        size: z.number().int().min(8).max(0x7fffff),
        sha256: sha256Schema,
      })
      .strict(),
    sources: generatedRulesSourcesSchema,
    rules: z.array(generatedRuleSchema).max(100_000),
    data: z.array(generatedDataItemSchema).max(100_000),
    gameplay: gameplayAssetSchema,
    summary: generatedRulesSummarySchema,
    warnings: z.array(z.string().min(1).max(512)).max(4096),
    contentHash: sha256Schema,
  })
  .strict();

export type GeneratedRulesSources = z.output<typeof generatedRulesSourcesSchema>;
export type GeneratedRulesSummary = z.output<typeof generatedRulesSummarySchema>;
export type GeneratedRulesReport = z.output<typeof generatedRulesReportSchema>;
export type GeneratedRulesReportDraft = Omit<GeneratedRulesReport, "contentHash">;
export type GeneratedRulesGameplay = GameplayAsset;

export class GeneratedRulesValidationError extends Error {
  readonly issues: string[];

  constructor(issues: string[]) {
    super(`Invalid generated-rules: ${issues.join("; ")}`);
    this.name = "GeneratedRulesValidationError";
    this.issues = issues;
  }
}

export function computeGeneratedRulesHash(
  report: GeneratedRulesReportDraft | GeneratedRulesReport,
): string {
  const { contentHash: _ignored, ...rest } = report as GeneratedRulesReport;
  return sha256Hex(canonicalJson(rest));
}

function formatZodIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const path = issue.path.length > 0 ? issue.path.join(".") : "(root)";
    return `${path}: ${issue.message}`;
  });
}

function collectIssues(report: GeneratedRulesReport): string[] {
  const issues: string[] = [];
  const add = (path: string, message: string) => issues.push(`${path}: ${message}`);

  if (report.game !== report.gameplay.game) {
    add("gameplay.game", `expected '${report.game}', got '${report.gameplay.game}'`);
  }

  const ruleIds = new Set<string>();
  report.rules.forEach((rule, index) => {
    if (ruleIds.has(rule.id)) add(`rules[${index}].id`, `duplicate id '${rule.id}'`);
    ruleIds.add(rule.id);
    if (!rule.id.startsWith("rule:")) add(`rules[${index}].id`, "rule id must start with 'rule:'");
  });
  const dataIds = new Set<string>();
  report.data.forEach((item, index) => {
    if (dataIds.has(item.id)) add(`data[${index}].id`, `duplicate id '${item.id}'`);
    dataIds.add(item.id);
    if (!item.id.startsWith("data:")) add(`data[${index}].id`, "data id must start with 'data:'");
  });

  const confidenceCounts: Record<GeneratedRulesConfidence, number> = {
    high: 0,
    medium: 0,
    low: 0,
  };
  for (const item of [...report.rules, ...report.data]) confidenceCounts[item.confidence]++;
  for (const confidence of GENERATED_RULES_CONFIDENCE) {
    const key = `${confidence}Confidence` as const;
    if (report.summary[key] !== confidenceCounts[confidence]) {
      add(`summary.${key}`, `expected ${confidenceCounts[confidence]}, got ${report.summary[key]}`);
    }
  }

  const expectedSummary = {
    rules: report.rules.length,
    data: report.data.length,
    entities: Object.keys(report.gameplay.entities).length,
    placements: report.gameplay.initialState.entities.length,
    tables: report.gameplay.tables.length,
    constants: Object.keys(report.gameplay.constants).length,
    entryPoints: report.gameplay.entryPoints.length,
    texts: report.data.filter((item) => item.kind === "text").length,
    warnings: report.warnings.length,
  };
  for (const [key, value] of Object.entries(expectedSummary)) {
    const actual = report.summary[key as keyof GeneratedRulesSummary];
    if (actual !== value) add(`summary.${key}`, `expected ${value}, got ${actual}`);
  }

  const expectedDataByKind: Record<string, number> = {
    entity: expectedSummary.entities,
    placement: expectedSummary.placements,
    table: expectedSummary.tables,
    constant: expectedSummary.constants,
    "entry-point": expectedSummary.entryPoints,
  };
  for (const [kind, expected] of Object.entries(expectedDataByKind)) {
    const actual = report.data.filter((item) => item.kind === kind).length;
    if (actual !== expected) {
      add("data", `expected ${expected} item(s) of kind '${kind}', got ${actual}`);
    }
  }

  if (report.rom.size < 8) add("rom.size", "ROM size is too small");
  return issues;
}

export function validateGeneratedRules(
  input: unknown,
): { valid: true; report: GeneratedRulesReport } | { valid: false; errors: string[] } {
  const parsed = generatedRulesReportSchema.safeParse(input);
  if (!parsed.success) return { valid: false, errors: formatZodIssues(parsed.error) };
  const issues = collectIssues(parsed.data);
  if (issues.length > 0) return { valid: false, errors: issues };
  const expected = computeGeneratedRulesHash(parsed.data);
  if (parsed.data.contentHash !== expected) {
    return {
      valid: false,
      errors: [`contentHash: mismatch (expected ${expected}, got ${parsed.data.contentHash})`],
    };
  }
  return { valid: true, report: parsed.data };
}

export function parseGeneratedRules(input: unknown): GeneratedRulesReport {
  const result = validateGeneratedRules(input);
  if (!result.valid) throw new GeneratedRulesValidationError(result.errors);
  return result.report;
}

export function parseGeneratedRulesJson(text: string): GeneratedRulesReport {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new GeneratedRulesValidationError([
      `JSON parse error: ${error instanceof Error ? error.message : String(error)}`,
    ]);
  }
  return parseGeneratedRules(parsed);
}

export function stringifyGeneratedRules(report: GeneratedRulesReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}
