// Этап 14.1: версионируемый отчёт автоаннотации и подъёма M68k IR в читаемый TS
// по подсистемам (`lifted-program` v1). Модуль браузерно-безопасен (zod + чистый TS);
// ROM-путей и байтов ROM в отчёте нет — только размер/SHA-256 и производный код.

import { z } from "zod";
import { CONTENT_HASH_PATTERN, canonicalJson, sha256Hex } from "./content-hash.js";

export const LIFTED_PROGRAM_SCHEMA_VERSION = 1 as const;
export const LIFTED_PROGRAM_FORMAT = "lifted-program" as const;
export const LIFTED_PROGRAM_GENERATOR = "ai-gen-reverser/lifted-program" as const;
export const LIFTED_PROGRAM_GENERATOR_VERSION = "0.1.0" as const;

export const LIFTED_SUBSYSTEMS = [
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

export type LiftedSubsystemId = (typeof LIFTED_SUBSYSTEMS)[number];

export const LIFTED_SUBSYSTEM_TITLES: Record<LiftedSubsystemId, string> = {
  input: "Input",
  movement: "Movement",
  ai: "AI",
  combat: "Combat",
  hud: "HUD",
  menu: "Menu",
  map: "Map",
  audio: "Audio",
  video: "Video",
  system: "System",
  other: "Other",
};

export const LIFTED_CONFIDENCE = ["high", "medium", "low"] as const;
export type LiftedConfidence = (typeof LIFTED_CONFIDENCE)[number];

export const LIFTED_ANNOTATION_KINDS = [
  "call",
  "branch",
  "memory",
  "port",
  "data",
  "constant",
  "subsystem",
  "comment",
] as const;
export type LiftedAnnotationKind = (typeof LIFTED_ANNOTATION_KINDS)[number];

export const LIFTED_FILE_KINDS = ["runtime", "subsystem", "index"] as const;
export type LiftedFileKind = (typeof LIFTED_FILE_KINDS)[number];

const sha256Schema = z.string().regex(CONTENT_HASH_PATTERN, "expected lowercase hex sha256");
const identifierSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z_$][A-Za-z0-9_$]*$/, "expected TypeScript identifier");
const gameIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "expected simple game id");
const hexAddressSchema = z
  .string()
  .regex(/^0x[0-9A-F]{6}$/, "expected 0xXXXXXX uppercase hex address");
const safePathSchema = z
  .string()
  .min(1)
  .max(300)
  .refine((value) => isSafeLiftedFilePath(value), "expected safe relative POSIX path");

export function isSafeLiftedFilePath(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 300) return false;
  if (value.includes("\\") || value.includes("\0") || value.includes(":")) return false;
  if (value.startsWith("/") || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value)) return false;
  return value.split("/").every((segment) => {
    if (segment.length === 0 || segment === "." || segment === "..") return false;
    if (/[. ]$/.test(segment)) return false;
    if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(segment)) return false;
    return true;
  });
}

export const liftedAnnotationSchema = z
  .object({
    address: z.number().int().min(0).max(0xffffff),
    hexAddress: hexAddressSchema,
    kind: z.enum(LIFTED_ANNOTATION_KINDS),
    text: z.string().min(1).max(512),
    evidence: z.array(z.string().min(1).max(512)).max(32).optional(),
  })
  .strict();

export const liftedCallSchema = z
  .object({
    instructionAddress: z.number().int().min(0).max(0xffffff),
    targetAddress: z.number().int().min(0).max(0xffffffff).nullable(),
    targetId: z.string().min(1).max(192).nullable(),
    targetName: z.string().min(1).max(128).nullable(),
    kind: z.enum(["call", "tail", "indirect"]),
  })
  .strict();

export const liftedFunctionSchema = z
  .object({
    id: z
      .string()
      .min(3)
      .max(192)
      .regex(/^function:0x[0-9A-F]{6}$/, "expected 'function:0xXXXXXX'"),
    key: z.string().min(1).max(192),
    name: identifierSchema,
    originalName: z.string().min(1).max(128),
    entryAddress: z.number().int().min(2).max(0xffffff),
    endAddress: z.number().int().min(2).max(0xffffff),
    hexAddress: hexAddressSchema,
    hexEndAddress: hexAddressSchema,
    region: z.enum(["rom", "ram"]),
    instructionCount: z.number().int().min(1).max(1_000_000),
    subsystem: z.enum(LIFTED_SUBSYSTEMS),
    subsystemConfidence: z.enum(LIFTED_CONFIDENCE),
    subsystemEvidence: z.array(z.string().min(1).max(512)).max(64),
    signature: z.string().min(1).max(256),
    description: z.string().min(1).max(1024).optional(),
    annotations: z.array(liftedAnnotationSchema).max(100_000),
    calls: z.array(liftedCallSchema).max(10_000),
    source: z.string().min(1).max(8_000_000),
    sourceSha256: sha256Schema,
    lineCount: z.number().int().min(1).max(200_000),
    warnings: z.array(z.string().min(1).max(512)).max(256),
  })
  .strict();

export const liftedSubsystemSchema = z
  .object({
    id: z.enum(LIFTED_SUBSYSTEMS),
    title: z.string().min(1).max(64),
    file: safePathSchema,
    functionIds: z.array(z.string().min(1).max(192)).max(100_000),
    evidence: z.array(z.string().min(1).max(512)).max(256),
  })
  .strict();

export const liftedFileSchema = z
  .object({
    path: safePathSchema,
    kind: z.enum(LIFTED_FILE_KINDS),
    content: z.string().min(1).max(50_000_000),
    bytes: z.number().int().positive().max(50_000_000),
    sha256: sha256Schema,
  })
  .strict();

export const liftedProgramSchema = z
  .object({
    schemaVersion: z.literal(LIFTED_PROGRAM_SCHEMA_VERSION),
    format: z.literal(LIFTED_PROGRAM_FORMAT),
    generator: z.literal(LIFTED_PROGRAM_GENERATOR),
    generatorVersion: z.literal(LIFTED_PROGRAM_GENERATOR_VERSION),
    game: gameIdSchema.optional(),
    rom: z
      .object({
        size: z.number().int().min(8).max(0x7fffff),
        sha256: sha256Schema,
      })
      .strict(),
    source: z
      .object({
        linkedHash: sha256Schema,
        entryAddress: z.number().int().min(2).max(0xffffff),
        functionCount: z.number().int().min(1).max(1_000_000),
        instructionCount: z.number().int().min(1).max(10_000_000),
        dataSegments: z.number().int().min(0).max(1_000_000),
      })
      .strict(),
    sources: z
      .object({
        codeMap: z.boolean(),
        markup: z.boolean(),
        config: z.boolean(),
        gameplay: z.boolean(),
      })
      .strict(),
    subsystems: z.array(liftedSubsystemSchema).min(1).max(LIFTED_SUBSYSTEMS.length),
    functions: z.array(liftedFunctionSchema).min(1).max(1_000_000),
    files: z.array(liftedFileSchema).min(1).max(LIFTED_SUBSYSTEMS.length + 8),
    summary: z
      .object({
        functions: z.number().int().min(1),
        subsystems: z.number().int().min(1),
        annotatedFunctions: z.number().int().min(0),
        annotations: z.number().int().min(0),
        instructions: z.number().int().min(1),
        liftedLines: z.number().int().min(1),
        unresolvedCalls: z.number().int().min(0),
        warnings: z.number().int().min(0),
      })
      .strict(),
    warnings: z.array(z.string().min(1).max(512)).max(4096),
    contentHash: sha256Schema,
  })
  .strict();

export type LiftedAnnotation = z.output<typeof liftedAnnotationSchema>;
export type LiftedCall = z.output<typeof liftedCallSchema>;
export type LiftedFunction = z.output<typeof liftedFunctionSchema>;
export type LiftedSubsystem = z.output<typeof liftedSubsystemSchema>;
export type LiftedFile = z.output<typeof liftedFileSchema>;
export type LiftedProgram = z.output<typeof liftedProgramSchema>;
export type LiftedProgramDraft = Omit<LiftedProgram, "contentHash">;

export class LiftedProgramValidationError extends Error {
  readonly issues: string[];

  constructor(issues: string[]) {
    super(`Invalid lifted-program: ${issues.join("; ")}`);
    this.name = "LiftedProgramValidationError";
    this.issues = issues;
  }
}

export function computeLiftedProgramHash(
  program: Omit<LiftedProgram, "contentHash"> | LiftedProgram,
): string {
  const { contentHash: _ignored, ...rest } = program as LiftedProgram;
  return sha256Hex(canonicalJson(rest));
}

function formatZodIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const path = issue.path.length > 0 ? issue.path.join(".") : "(root)";
    return `${path}: ${issue.message}`;
  });
}

function collectIssues(program: LiftedProgram): string[] {
  const issues: string[] = [];
  const add = (path: string, message: string) => issues.push(`${path}: ${message}`);

  const subsystemIds = new Set<string>();
  program.subsystems.forEach((subsystem, index) => {
    if (subsystemIds.has(subsystem.id)) {
      add(`subsystems[${index}].id`, `duplicate subsystem '${subsystem.id}'`);
    }
    subsystemIds.add(subsystem.id);
  });

  const filePaths = new Set<string>();
  program.files.forEach((file, index) => {
    if (!isSafeLiftedFilePath(file.path)) add(`files[${index}].path`, `unsafe path '${file.path}'`);
    if (filePaths.has(file.path)) add(`files[${index}].path`, `duplicate file '${file.path}'`);
    filePaths.add(file.path);
    const bytes = new TextEncoder().encode(file.content).length;
    if (file.bytes !== bytes) {
      add(`files[${index}].bytes`, `bytes ${file.bytes} does not match content (${bytes})`);
    }
    if (file.sha256 !== sha256Hex(file.content)) {
      add(`files[${index}].sha256`, "sha256 does not match content");
    }
  });

  const functionsByAddress = new Map<number, LiftedFunction>();
  const allFunctionIds = new Set(program.functions.map((fn) => fn.id));
  const functionById = new Map(program.functions.map((fn) => [fn.id, fn]));
  const functionIds = new Set<string>();
  const functionNames = new Set<string>();
  const functionsBySubsystem = new Map<string, Set<string>>();
  let previousAddress = -1;
  let annotationCount = 0;
  let unresolvedCalls = 0;
  let liftedLines = 0;

  program.functions.forEach((fn, index) => {
    const label = `functions[${index}]`;
    if (functionIds.has(fn.id)) add(`${label}.id`, `duplicate id '${fn.id}'`);
    functionIds.add(fn.id);
    if (functionNames.has(fn.name)) add(`${label}.name`, `duplicate TypeScript name '${fn.name}'`);
    functionNames.add(fn.name);
    if (functionsByAddress.has(fn.entryAddress)) {
      add(`${label}.entryAddress`, `duplicate entry address 0x${fn.entryAddress.toString(16)}`);
    }
    functionsByAddress.set(fn.entryAddress, fn);
    if (fn.entryAddress < previousAddress) {
      add(`${label}.entryAddress`, "functions must be sorted by entryAddress");
    }
    previousAddress = fn.entryAddress;
    if ((fn.entryAddress & 1) !== 0) add(`${label}.entryAddress`, "entryAddress must be even");
    if (fn.endAddress < fn.entryAddress) add(`${label}.endAddress`, "endAddress is before entryAddress");
    if (fn.instructionCount < 1) add(`${label}.instructionCount`, "instructionCount must be positive");
    if (!subsystemIds.has(fn.subsystem)) add(`${label}.subsystem`, `unknown subsystem '${fn.subsystem}'`);
    if (fn.sourceSha256 !== sha256Hex(fn.source)) {
      add(`${label}.sourceSha256`, "sourceSha256 does not match source");
    }
    if (fn.lineCount !== fn.source.split("\n").length) {
      add(`${label}.lineCount`, `lineCount ${fn.lineCount} does not match source`);
    }
    if (!fn.source.includes(`function ${fn.name}(`)) {
      add(`${label}.source`, `source does not declare function ${fn.name}`);
    }
    fn.calls.forEach((call, callIndex) => {
      const callLabel = `${label}.calls[${callIndex}]`;
      if ((call.instructionAddress & 1) !== 0) {
        add(`${callLabel}.instructionAddress`, "instructionAddress must be even");
      }
      if (
        call.instructionAddress < fn.entryAddress ||
        call.instructionAddress >= fn.endAddress
      ) {
        add(`${callLabel}.instructionAddress`, "instructionAddress is outside the function range");
      }
      if (call.kind === "indirect") {
        if (call.targetAddress !== null) add(`${callLabel}.targetAddress`, "indirect call must have null targetAddress");
        if (call.targetId !== null) add(`${callLabel}.targetId`, "indirect call must have null targetId");
        if (call.targetName !== null) add(`${callLabel}.targetName`, "indirect call must have null targetName");
        return;
      }
      if (call.targetAddress === null) {
        add(`${callLabel}.targetAddress`, `${call.kind} call requires targetAddress`);
        return;
      }
      if (call.targetId === null) {
        if (call.targetName !== null) {
          add(`${callLabel}.targetName`, "unresolved call must have null targetName");
        }
        return;
      }
      if (!allFunctionIds.has(call.targetId)) {
        add(`${callLabel}.targetId`, `unknown function id '${call.targetId}'`);
        return;
      }
      const targetFunction = functionById.get(call.targetId);
      if (targetFunction) {
        if (
          call.targetAddress < targetFunction.entryAddress ||
          call.targetAddress >= targetFunction.endAddress
        ) {
          add(
            `${callLabel}.targetAddress`,
            `targetAddress 0x${call.targetAddress.toString(16)} is outside target function ${call.targetId} range`,
          );
        }
        if (call.targetName === null) add(`${callLabel}.targetName`, "resolved call requires targetName");
        else if (call.targetName !== targetFunction.name) {
          add(`${callLabel}.targetName`, `targetName '${call.targetName}' does not match '${targetFunction.name}'`);
        }
      }
    });
    const ids = functionsBySubsystem.get(fn.subsystem) ?? new Set<string>();
    ids.add(fn.id);
    functionsBySubsystem.set(fn.subsystem, ids);
    annotationCount += fn.annotations.length;
    unresolvedCalls += fn.calls.filter((call) => call.targetId === null).length;
    liftedLines += fn.source.split("\n").length;
  });

  program.subsystems.forEach((subsystem, index) => {
    const label = `subsystems[${index}]`;
    if (!filePaths.has(subsystem.file)) {
      add(`${label}.file`, `unknown file '${subsystem.file}'`);
    }
    const seen = new Set<string>();
    for (const functionId of subsystem.functionIds) {
      if (seen.has(functionId)) add(`${label}.functionIds`, `duplicate function id '${functionId}'`);
      seen.add(functionId);
      const fn = functionById.get(functionId);
      if (!fn) add(`${label}.functionIds`, `unknown function id '${functionId}'`);
      else if (fn.subsystem !== subsystem.id) {
        add(`${label}.functionIds`, `function '${functionId}' belongs to '${fn.subsystem}', not '${subsystem.id}'`);
      }
    }
    const expected = functionsBySubsystem.get(subsystem.id) ?? new Set<string>();
    if (seen.size !== expected.size || [...expected].some((id) => !seen.has(id))) {
      add(`${label}.functionIds`, "does not cover exactly the functions of this subsystem");
    }
  });

  if (program.subsystems.length < 1) add("subsystems", "at least one subsystem is required");

  const totalFunctions = program.functions.length;
  if (program.summary.functions !== totalFunctions) {
    add("summary.functions", `expected ${totalFunctions}, got ${program.summary.functions}`);
  }
  if (program.summary.subsystems !== program.subsystems.length) {
    add("summary.subsystems", `expected ${program.subsystems.length}, got ${program.summary.subsystems}`);
  }
  if (program.summary.annotations !== annotationCount) {
    add("summary.annotations", `expected ${annotationCount}, got ${program.summary.annotations}`);
  }
  if (program.summary.annotatedFunctions !== program.functions.filter((fn) => fn.annotations.length > 0).length) {
    add(
      "summary.annotatedFunctions",
      `expected ${program.functions.filter((fn) => fn.annotations.length > 0).length}, got ${program.summary.annotatedFunctions}`,
    );
  }
  if (program.summary.unresolvedCalls !== unresolvedCalls) {
    add("summary.unresolvedCalls", `expected ${unresolvedCalls}, got ${program.summary.unresolvedCalls}`);
  }
  if (program.summary.warnings !== program.warnings.length) {
    add("summary.warnings", `expected ${program.warnings.length}, got ${program.summary.warnings}`);
  }
  const totalInstructions = program.functions.reduce((sum, fn) => sum + fn.instructionCount, 0);
  if (program.summary.instructions !== totalInstructions) {
    add("summary.instructions", `expected ${totalInstructions}, got ${program.summary.instructions}`);
  }
  if (program.summary.liftedLines !== liftedLines) {
    add("summary.liftedLines", `expected ${liftedLines}, got ${program.summary.liftedLines}`);
  }
  if (program.source.functionCount !== totalFunctions) {
    add("source.functionCount", `expected ${totalFunctions}, got ${program.source.functionCount}`);
  }
  if (program.source.instructionCount !== totalInstructions) {
    add("source.instructionCount", `expected ${totalInstructions}, got ${program.source.instructionCount}`);
  }
  return issues;
}

export function validateLiftedProgram(input: unknown): { valid: true; report: LiftedProgram } | { valid: false; errors: string[] } {
  const parsed = liftedProgramSchema.safeParse(input);
  if (!parsed.success) return { valid: false, errors: formatZodIssues(parsed.error) };
  const issues = collectIssues(parsed.data);
  if (issues.length > 0) return { valid: false, errors: issues };
  const expected = computeLiftedProgramHash(parsed.data);
  if (parsed.data.contentHash !== expected) {
    return {
      valid: false,
      errors: [`contentHash: mismatch (expected ${expected}, got ${parsed.data.contentHash})`],
    };
  }
  return { valid: true, report: parsed.data };
}

export function parseLiftedProgram(input: unknown): LiftedProgram {
  const result = validateLiftedProgram(input);
  if (!result.valid) throw new LiftedProgramValidationError(result.errors);
  return result.report;
}

export function parseLiftedProgramJson(text: string): LiftedProgram {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new LiftedProgramValidationError([
      `JSON parse error: ${error instanceof Error ? error.message : String(error)}`,
    ]);
  }
  return parseLiftedProgram(parsed);
}

export function stringifyLiftedProgram(program: LiftedProgram): string {
  return `${JSON.stringify(program, null, 2)}\n`;
}
