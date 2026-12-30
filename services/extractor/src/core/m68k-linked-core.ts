// Этап 11.2: AOT-артефакты связанной программы M68k (linked-core v1).
// Связывает ROM в `m68k-linked-program`, компилирует общее ядро (TS + WASM) с проверками
// границ косвенных переходов и подписывает манифест SHA-256.
// Модуль браузерно-безопасен; запись файлов — на стороне CLI/сборки.

import { z } from "zod";
import { canonicalJson, sha256Hex } from "@ai-gen-reverser/contracts/content-hash.js";
import { emitM68kCoreTypeScript } from "./m68k-ts-backend.js";
import { emitM68kCoreWasm } from "./m68k-wasm-backend.js";
import type { M68kCoreIndirectCheck, M68kCoreProgram } from "./m68k-ir.js";
import {
  linkM68kProgram,
  stringifyM68kLinkedProgram,
  type M68kLinkProgramOptions,
  type M68kLinkedProgram,
} from "./m68k-linked-program.js";

export const LINKED_CORE_SCHEMA_VERSION = 1 as const;
export const LINKED_CORE_FORMAT = "linked-core" as const;
export const LINKED_CORE_GENERATOR = "ai-gen-reverser/linked-core" as const;
export const LINKED_CORE_GENERATOR_VERSION = "0.1.0" as const;

export const LINKED_PROGRAM_FILE = "program.linked.json" as const;
export const LINKED_TYPESCRIPT_FILE = "program.linked.ts" as const;
export const LINKED_WASM_FILE = "program.linked.wasm" as const;
export const LINKED_CORE_MANIFEST_FILE = "linked-core.json" as const;

export interface LinkedCoreFileRef {
  file: string;
  bytes: number;
  sha256: string;
}

export interface LinkedCoreCounts {
  functions: number;
  instructions: number;
  codeRegions: number;
  jumpTables: number;
  indirectSites: number;
  dataSegments: number;
  ramFunctions: number;
}

export interface LinkedCoreManifest {
  schemaVersion: typeof LINKED_CORE_SCHEMA_VERSION;
  format: typeof LINKED_CORE_FORMAT;
  generator: typeof LINKED_CORE_GENERATOR;
  generatorVersion: typeof LINKED_CORE_GENERATOR_VERSION;
  rom: { size: number; sha256: string };
  entryAddress: number;
  linkedHash: string;
  counts: LinkedCoreCounts;
  files: {
    linkedIr: LinkedCoreFileRef;
    typescript: LinkedCoreFileRef;
    wasm: LinkedCoreFileRef;
  };
  warnings: string[];
  contentHash: string;
}

export interface LinkedCoreArtifactFile {
  /** Относительный POSIX-путь внутри каталога core/. */
  path: string;
  content: string | Uint8Array;
}

export interface LinkedCoreCompileResult {
  linked: M68kLinkedProgram;
  manifest: LinkedCoreManifest;
  manifestJson: string;
  typescript: string;
  wasm: Uint8Array;
  files: LinkedCoreArtifactFile[];
}

export class LinkedCoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LinkedCoreError";
  }
}

export class LinkedCoreValidationError extends LinkedCoreError {
  readonly issues: string[];

  constructor(issues: string[]) {
    super(`Invalid linked-core manifest: ${issues.join("; ")}`);
    this.name = "LinkedCoreValidationError";
    this.issues = issues;
  }
}

const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/);
const safePathSchema = z
  .string()
  .min(1)
  .max(300)
  .refine((value) => isSafeRelativeFilePath(value), "expected safe relative POSIX path");

function isSafeRelativeFilePath(value: string): boolean {
  if (typeof value !== "string" || value.length === 0 || value.length > 300) return false;
  if (value.includes("\\") || value.includes("\0")) return false;
  if (value.startsWith("/") || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value)) return false;
  return value.split("/").every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

const fileRefSchema = z
  .object({
    file: safePathSchema,
    bytes: z.number().int().positive(),
    sha256: sha256Schema,
  })
  .strict();

const countsSchema = z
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

export const linkedCoreManifestSchema = z
  .object({
    schemaVersion: z.literal(LINKED_CORE_SCHEMA_VERSION),
    format: z.literal(LINKED_CORE_FORMAT),
    generator: z.literal(LINKED_CORE_GENERATOR),
    generatorVersion: z.literal(LINKED_CORE_GENERATOR_VERSION),
    rom: z
      .object({
        size: z.number().int().min(8).max(0xff0000),
        sha256: sha256Schema,
      })
      .strict(),
    entryAddress: z.number().int().min(2).max(0xffffffff),
    linkedHash: sha256Schema,
    counts: countsSchema,
    files: z
      .object({
        linkedIr: fileRefSchema,
        typescript: fileRefSchema,
        wasm: fileRefSchema,
      })
      .strict(),
    warnings: z.array(z.string().max(512)).max(1024),
    contentHash: sha256Schema,
  })
  .strict();

export function computeLinkedCoreHash(
  manifest: Omit<LinkedCoreManifest, "contentHash"> | LinkedCoreManifest,
): string {
  const { contentHash: _ignored, ...rest } = manifest as LinkedCoreManifest;
  return sha256Hex(canonicalJson(rest));
}

function fileRef(file: string, content: string | Uint8Array): LinkedCoreFileRef {
  const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
  return { file, bytes: bytes.length, sha256: sha256Hex(bytes) };
}

function buildCoreIndirectChecks(linked: M68kLinkedProgram): M68kCoreIndirectCheck[] {
  return linked.indirectSites.map((site) => ({
    instructionAddress: site.instructionAddress,
    check: site.check,
    bounds: site.bounds,
    resolvedTargets: site.resolvedTargets,
  }));
}

function buildCoreProgram(linked: M68kLinkedProgram): M68kCoreProgram {
  const instructions = linked.functions
    .flatMap((fn) => fn.instructions)
    .sort((a, b) => a.address - b.address);
  return {
    schemaVersion: linked.schemaVersion,
    format: linked.format,
    generator: linked.generator,
    generatorVersion: linked.generatorVersion,
    entryAddress: linked.entryAddress,
    instructions,
    contentHash: linked.contentHash,
  };
}

/** Связывает ROM и компилирует общее M68k-ядро (IR + TS + WASM) с манифестом `linked-core` v1. */
export function compileLinkedCore(rom: Uint8Array, options: M68kLinkProgramOptions = {}): LinkedCoreCompileResult {
  if (!(rom instanceof Uint8Array)) throw new LinkedCoreError("rom must be a Uint8Array");
  let linked: ReturnType<typeof linkM68kProgram>;
  try {
    linked = linkM68kProgram(rom, options);
  } catch (error) {
    if (error instanceof LinkedCoreError) throw error;
    throw new LinkedCoreError(error instanceof Error ? error.message : String(error));
  }
  const coreProgram = buildCoreProgram(linked);
  const indirectChecks = buildCoreIndirectChecks(linked);
  const typescript = emitM68kCoreTypeScript(coreProgram, {
    title: `linked M68k core @ 0x${linked.entryAddress.toString(16).padStart(6, "0")} (${linked.functions.length} function(s))`,
    indirectChecks,
  });
  const wasm = emitM68kCoreWasm(coreProgram, { indirectChecks });
  const linkedJson = stringifyM68kLinkedProgram(linked);

  const counts: LinkedCoreCounts = {
    functions: linked.functions.length,
    instructions: coreProgram.instructions.length,
    codeRegions: linked.codeRegions.length,
    jumpTables: linked.jumpTables.length,
    indirectSites: linked.indirectSites.length,
    dataSegments: linked.dataSegments.length,
    ramFunctions: linked.functions.filter((fn) => fn.region === "ram").length,
  };
  const manifestDraft: Omit<LinkedCoreManifest, "contentHash"> = {
    schemaVersion: LINKED_CORE_SCHEMA_VERSION,
    format: LINKED_CORE_FORMAT,
    generator: LINKED_CORE_GENERATOR,
    generatorVersion: LINKED_CORE_GENERATOR_VERSION,
    rom: { size: rom.length, sha256: sha256Hex(rom) },
    entryAddress: linked.entryAddress,
    linkedHash: linked.contentHash,
    counts,
    files: {
      linkedIr: fileRef(LINKED_PROGRAM_FILE, linkedJson),
      typescript: fileRef(LINKED_TYPESCRIPT_FILE, typescript),
      wasm: fileRef(LINKED_WASM_FILE, wasm),
    },
    warnings: [...linked.warnings],
  };
  const manifest: LinkedCoreManifest = {
    ...manifestDraft,
    contentHash: computeLinkedCoreHash(manifestDraft),
  };
  validateLinkedCoreManifest(manifest);
  const files: LinkedCoreArtifactFile[] = [
    { path: LINKED_PROGRAM_FILE, content: linkedJson },
    { path: LINKED_TYPESCRIPT_FILE, content: typescript },
    { path: LINKED_WASM_FILE, content: wasm },
  ];
  return {
    linked,
    manifest,
    manifestJson: stringifyLinkedCoreManifest(manifest),
    typescript,
    wasm,
    files,
  };
}

function collectLinkedCoreIssues(manifest: LinkedCoreManifest): string[] {
  const issues: string[] = [];
  const add = (label: string, message: string): void => {
    issues.push(`${label}: ${message}`);
  };
  if ((manifest.entryAddress & 1) !== 0) add("entryAddress", "entryAddress must be even");
  const paths = new Set<string>();
  for (const [label, ref] of [
    ["files.linkedIr", manifest.files.linkedIr],
    ["files.typescript", manifest.files.typescript],
    ["files.wasm", manifest.files.wasm],
  ] as const) {
    if (!isSafeRelativeFilePath(ref.file)) add(`${label}.file`, `unsafe path '${ref.file}'`);
    if (paths.has(ref.file)) add(`${label}.file`, `duplicate file '${ref.file}'`);
    paths.add(ref.file);
    if (ref.bytes < 1) add(`${label}.bytes`, "bytes must be positive");
    if (!/^[0-9a-f]{64}$/.test(ref.sha256)) add(`${label}.sha256`, "expected sha256 hex");
  }
  if (manifest.counts.instructions < manifest.counts.functions) {
    add("counts.instructions", "instructions must be >= functions");
  }
  if (manifest.counts.ramFunctions > manifest.counts.functions) {
    add("counts.ramFunctions", "ramFunctions must be <= functions");
  }
  return issues;
}

export function validateLinkedCoreManifest(input: unknown): LinkedCoreManifest {
  const parsed = linkedCoreManifestSchema.safeParse(input);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => {
      const path = issue.path.length > 0 ? issue.path.join(".") : "(root)";
      return `${path}: ${issue.message}`;
    });
    throw new LinkedCoreValidationError(issues);
  }
  const manifest = parsed.data as LinkedCoreManifest;
  const issues = collectLinkedCoreIssues(manifest);
  if (issues.length > 0) throw new LinkedCoreValidationError(issues);
  const expected = computeLinkedCoreHash(manifest);
  if (manifest.contentHash !== expected) {
    throw new LinkedCoreValidationError([`contentHash: mismatch (expected ${expected}, got ${manifest.contentHash})`]);
  }
  return manifest;
}

export function parseLinkedCoreManifest(input: unknown): LinkedCoreManifest {
  return validateLinkedCoreManifest(input);
}

export function parseLinkedCoreManifestJson(text: string): LinkedCoreManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new LinkedCoreValidationError([
      `JSON parse error: ${error instanceof Error ? error.message : String(error)}`,
    ]);
  }
  return parseLinkedCoreManifest(parsed);
}

export function stringifyLinkedCoreManifest(manifest: LinkedCoreManifest): string {
  return `${JSON.stringify(manifest, null, 2)}\n`;
}
