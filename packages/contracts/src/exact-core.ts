// Этап 11.5: версионируемый артефакт «точное ядро» (`exact-core` v1).
// Модуль браузерно-безопасен (только zod + pure TS): компактный манифест над
// `linked-core` v1 с картой скомпилированных функций для диспетчера и Base Pack.

import { z } from "zod";
import {
  CONTENT_HASH_PATTERN,
  canonicalJson,
  sha256Hex,
} from "./content-hash.js";

export const EXACT_CORE_SCHEMA_VERSION = 1 as const;
export const EXACT_CORE_FORMAT = "exact-core" as const;
export const EXACT_CORE_GENERATOR = "ai-gen-reverser/exact-core" as const;
export const EXACT_CORE_GENERATOR_VERSION = "0.1.0" as const;

export const EXACT_CORE_MANIFEST_FILE = "exact-core.json" as const;
/** Этап 12.4: имя файла образа ROM ядра в каталоге core (base-only, локально). */
export const EXACT_CORE_ROM_FILE = "program.linked.rom" as const;

const sha256Schema = z.string().regex(CONTENT_HASH_PATTERN, "expected lowercase hex sha256");
const safeFilePathSchema = z
  .string()
  .min(1)
  .max(300)
  .refine((value) => isSafeExactCoreFilePath(value), "expected safe relative POSIX path");

export function isSafeExactCoreFilePath(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 300) return false;
  if (value.includes("\\") || value.includes("\0") || value.includes(":")) return false;
  if (value.startsWith("/") || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value)) return false;
  return value.split("/").every((segment) => {
    if (segment.length === 0 || segment === "." || segment === "..") return false;
    if (/[. ]$/.test(segment)) return false;
    // Зарезервированные имена устройств Windows (CON, NUL, COM1 и т. п., в т. ч. с расширением).
    if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(segment)) return false;
    return true;
  });
}

export const exactCoreFileRefSchema = z
  .object({
    file: safeFilePathSchema,
    bytes: z.number().int().positive().max(64 * 1024 * 1024),
    sha256: sha256Schema,
  })
  .strict();

export const exactCoreFunctionRegionSchema = z.enum(["rom", "ram"]);
export const exactCoreFunctionImplementationSchema = z.enum(["native", "interpretive", "fallback"]);

export const exactCoreFunctionSchema = z
  .object({
    id: z
      .string()
      .min(3)
      .max(192)
      .regex(/^[a-z][a-z0-9-]*(?::[A-Za-z0-9][A-Za-z0-9._-]*)+$/, "expected stable id '<kind>:<value>'"),
    name: z.string().min(1).max(128),
    entryAddress: z.number().int().min(2).max(0xffffff),
    endAddress: z.number().int().min(2).max(0xffffff),
    region: exactCoreFunctionRegionSchema,
    instructionCount: z.number().int().min(1).max(1_000_000),
    implementation: exactCoreFunctionImplementationSchema.default("native"),
  })
  .strict();

export const exactCoreCountsSchema = z
  .object({
    functions: z.number().int().min(1),
    instructions: z.number().int().min(1),
    codeRegions: z.number().int().min(1),
    jumpTables: z.number().int().min(0),
    indirectSites: z.number().int().min(0),
    dataSegments: z.number().int().min(0),
    ramFunctions: z.number().int().min(0),
  })
  .strict();

const exactCoreBaseSchema = z
  .object({
    schemaVersion: z.literal(EXACT_CORE_SCHEMA_VERSION),
    format: z.literal(EXACT_CORE_FORMAT),
    generator: z.literal(EXACT_CORE_GENERATOR),
    generatorVersion: z.literal(EXACT_CORE_GENERATOR_VERSION),
    entryAddress: z.number().int().min(2).max(0xffffff),
    linkedCore: z
      .object({
        contentHash: sha256Schema,
        linkedHash: sha256Schema,
        manifest: exactCoreFileRefSchema,
      })
      .strict(),
    files: z
      .object({
        linkedIr: exactCoreFileRefSchema,
        typescript: exactCoreFileRefSchema,
        wasm: exactCoreFileRefSchema,
        /** Этап 12.4: образ ROM для HLE-памяти браузерного режима точной копии (base-only, локально). */
        romImage: exactCoreFileRefSchema.optional(),
      })
      .strict(),
    counts: exactCoreCountsSchema,
    functions: z.array(exactCoreFunctionSchema).min(1).max(100_000),
    warnings: z.array(z.string().max(512)).max(4096),
    contentHash: sha256Schema,
  })
  .strict();

export type ExactCoreFileRef = z.output<typeof exactCoreFileRefSchema>;
export type ExactCoreFunction = z.output<typeof exactCoreFunctionSchema>;
export type ExactCoreCounts = z.output<typeof exactCoreCountsSchema>;
export type ExactCoreArtifact = z.output<typeof exactCoreBaseSchema>;

export class ExactCoreValidationError extends Error {
  readonly issues: string[];

  constructor(issues: string[]) {
    super(`Invalid exact core artifact: ${issues.join("; ")}`);
    this.name = "ExactCoreValidationError";
    this.issues = issues;
  }
}

const RAM_START = 0xe00000;

export function computeExactCoreHash(
  artifact: Omit<ExactCoreArtifact, "contentHash"> | ExactCoreArtifact,
): string {
  const { contentHash: _ignored, ...rest } = artifact as ExactCoreArtifact;
  return sha256Hex(canonicalJson(rest));
}

function collectExactCoreIssues(artifact: ExactCoreArtifact): string[] {
  const issues: string[] = [];
  const add = (path: string, message: string): void => {
    issues.push(`${path}: ${message}`);
  };

  const filePaths = new Set<string>();
  const checkFile = (label: string, ref: ExactCoreFileRef): void => {
    if (!isSafeExactCoreFilePath(ref.file)) add(`${label}.file`, `unsafe path '${ref.file}'`);
    if (filePaths.has(ref.file)) add(`${label}.file`, `duplicate file '${ref.file}'`);
    filePaths.add(ref.file);
  };
  checkFile("linkedCore.manifest", artifact.linkedCore.manifest);
  checkFile("files.linkedIr", artifact.files.linkedIr);
  checkFile("files.typescript", artifact.files.typescript);
  checkFile("files.wasm", artifact.files.wasm);
  if (artifact.files.romImage) checkFile("files.romImage", artifact.files.romImage);

  if ((artifact.entryAddress & 1) !== 0) add("entryAddress", "entryAddress must be even");
  if (artifact.counts.functions !== artifact.functions.length) {
    add(
      "counts.functions",
      `functions count ${artifact.functions.length} does not match counts.functions ${artifact.counts.functions}`,
    );
  }
  const ramFunctions = artifact.functions.filter((fn) => fn.region === "ram").length;
  if (artifact.counts.ramFunctions !== ramFunctions) {
    add(
      "counts.ramFunctions",
      `RAM functions count ${ramFunctions} does not match counts.ramFunctions ${artifact.counts.ramFunctions}`,
    );
  }
  if (artifact.counts.instructions < artifact.counts.functions) {
    add("counts.instructions", "instructions must be >= functions");
  }

  const ids = new Set<string>();
  let previousEntry = -1;
  artifact.functions.forEach((fn, index) => {
    const label = `functions[${index}]`;
    if (ids.has(fn.id)) add(`${label}.id`, `duplicate function id '${fn.id}'`);
    ids.add(fn.id);
    if ((fn.entryAddress & 1) !== 0) add(`${label}.entryAddress`, "entryAddress must be even");
    if ((fn.endAddress & 1) !== 0) add(`${label}.endAddress`, "endAddress must be even");
    if (fn.endAddress < fn.entryAddress) {
      add(`${label}.endAddress`, `endAddress 0x${fn.endAddress.toString(16)} is before entryAddress 0x${fn.entryAddress.toString(16)}`);
    }
    if (fn.entryAddress <= previousEntry) {
      add(`${label}.entryAddress`, "functions must be sorted by unique increasing entryAddress");
    }
    previousEntry = fn.entryAddress;
    const expectedRegion = fn.entryAddress >= RAM_START ? "ram" : "rom";
    if (fn.region !== expectedRegion) {
      add(`${label}.region`, `region '${fn.region}' does not match entryAddress 0x${fn.entryAddress.toString(16)}`);
    }
  });
  return issues;
}

export function validateExactCoreArtifact(input: unknown): ExactCoreArtifact {
  const parsed = exactCoreBaseSchema.safeParse(input);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => {
      const path = issue.path.length > 0 ? issue.path.join(".") : "(root)";
      return `${path}: ${issue.message}`;
    });
    throw new ExactCoreValidationError(issues);
  }
  const artifact = parsed.data as ExactCoreArtifact;
  const issues = collectExactCoreIssues(artifact);
  if (issues.length > 0) throw new ExactCoreValidationError(issues);
  const expected = computeExactCoreHash(artifact);
  if (artifact.contentHash !== expected) {
    throw new ExactCoreValidationError([
      `contentHash: mismatch (expected ${expected}, got ${artifact.contentHash})`,
    ]);
  }
  return artifact;
}

export function parseExactCoreArtifact(input: unknown): ExactCoreArtifact {
  return validateExactCoreArtifact(input);
}

export function parseExactCoreArtifactJson(text: string): ExactCoreArtifact {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new ExactCoreValidationError([
      `JSON parse error: ${error instanceof Error ? error.message : String(error)}`,
    ]);
  }
  return parseExactCoreArtifact(parsed);
}

export function stringifyExactCoreArtifact(artifact: ExactCoreArtifact): string {
  return `${JSON.stringify(artifact, null, 2)}\n`;
}
