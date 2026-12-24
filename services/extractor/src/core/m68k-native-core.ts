// Этап 11.1: AOT-компиляция M68k-ядра на этапе сборки пака.
// ROM-байты → IR → TS (читаемость) и WASM (скорость/размер) + манифест с SHA-256.
// Модуль браузерно-безопасен (без Node-builtins); запись файлов — на стороне CLI/сборки.

import { z } from "zod";
import { canonicalJson, sha256Hex } from "@ai-gen-reverser/contracts/content-hash.js";
import {
  buildM68kIrProgram,
  DEFAULT_IR_INSTRUCTION_COUNT,
  MAX_IR_INSTRUCTION_COUNT,
  M68K_IR_FORMAT,
  m68kIrProgramSchema,
  type M68kIrProgram,
} from "./m68k-ir.js";
import { emitM68kTypeScript } from "./m68k-ts-backend.js";
import { emitM68kWasm } from "./m68k-wasm-backend.js";

export const NATIVE_CORE_SCHEMA_VERSION = 1 as const;
export const NATIVE_CORE_FORMAT = "native-core" as const;
export const NATIVE_CORE_GENERATOR = "ai-gen-reverser/native-core" as const;
export const NATIVE_CORE_GENERATOR_VERSION = "0.1.0" as const;
export const MAX_NATIVE_CORE_FUNCTION_WARNINGS = 256;
export const MAX_NATIVE_CORE_WARNINGS = 1024;

export interface NativeCoreFunctionRequest {
  /** Стабильный id функции в паке (например `function:sub_4000` или `entry:0x000200`). */
  id: string;
  name?: string;
  address: number;
  instructionCount?: number;
  stopAtTerminator?: boolean;
}

export interface NativeCoreFunctionEntry {
  id: string;
  name?: string;
  entryAddress: number;
  instructionCount: number;
  irHash: string;
  irFile: string;
  typescriptFile: string;
  wasmFile: string;
  typescriptBytes: number;
  wasmBytes: number;
  typescriptSha256: string;
  wasmSha256: string;
  warnings: string[];
}

export interface NativeCoreManifest {
  schemaVersion: typeof NATIVE_CORE_SCHEMA_VERSION;
  format: typeof NATIVE_CORE_FORMAT;
  generator: typeof NATIVE_CORE_GENERATOR;
  generatorVersion: typeof NATIVE_CORE_GENERATOR_VERSION;
  rom: { size: number; sha256: string };
  functions: NativeCoreFunctionEntry[];
  warnings: string[];
  contentHash: string;
}

export interface NativeCoreArtifactFile {
  /** Относительный POSIX-путь внутри каталога core/ (без `..` и абсолютных путей). */
  path: string;
  content: string | Uint8Array;
}

export interface NativeCoreFunctionCompiled {
  entry: NativeCoreFunctionEntry;
  program: M68kIrProgram;
  typescript: string;
  wasm: Uint8Array;
}

export interface NativeCoreCompileResult {
  manifest: NativeCoreManifest;
  functions: NativeCoreFunctionCompiled[];
  files: NativeCoreArtifactFile[];
  /** Манифест как JSON-текст (для записи в native-core.json). */
  manifestJson: string;
}

export class NativeCoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NativeCoreError";
  }
}

export class NativeCoreValidationError extends NativeCoreError {
  readonly issues: string[];

  constructor(issues: string[]) {
    super(`Invalid native-core manifest: ${issues.join("; ")}`);
    this.name = "NativeCoreValidationError";
    this.issues = issues;
  }
}

const u32Schema = z.number().int().min(0).max(0xffffffff);
const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/, "expected lowercase sha256 hex");
const safePathSchema = z
  .string()
  .min(1)
  .max(300)
  .refine((value) => isSafeRelativeFilePath(value), "expected safe relative POSIX path");

export const nativeCoreFunctionEntrySchema = z
  .object({
    id: z.string().min(1).max(192),
    name: z.string().min(1).max(256).optional(),
    entryAddress: u32Schema,
    instructionCount: z.number().int().min(1).max(MAX_IR_INSTRUCTION_COUNT),
    irHash: sha256Schema,
    irFile: safePathSchema,
    typescriptFile: safePathSchema,
    wasmFile: safePathSchema,
    typescriptBytes: z.number().int().positive(),
    wasmBytes: z.number().int().positive(),
    typescriptSha256: sha256Schema,
    wasmSha256: sha256Schema,
    warnings: z.array(z.string().max(512)).max(MAX_NATIVE_CORE_FUNCTION_WARNINGS),
  })
  .strict();

export const nativeCoreManifestSchema = z
  .object({
    schemaVersion: z.literal(NATIVE_CORE_SCHEMA_VERSION),
    format: z.literal(NATIVE_CORE_FORMAT),
    generator: z.literal(NATIVE_CORE_GENERATOR),
    generatorVersion: z.literal(NATIVE_CORE_GENERATOR_VERSION),
    rom: z
      .object({
        size: z.number().int().positive().max(64 * 1024 * 1024),
        sha256: sha256Schema,
      })
      .strict(),
    functions: z.array(nativeCoreFunctionEntrySchema).min(1).max(4096),
    warnings: z.array(z.string().max(512)).max(MAX_NATIVE_CORE_WARNINGS),
    contentHash: sha256Schema,
  })
  .strict();

function truncateWarnings(list: string[], max: number): string[] {
  if (list.length <= max) return [...list];
  const kept = list.slice(0, max - 1);
  kept.push(`... ${list.length - kept.length} warning(s) omitted (limit ${max})`);
  return kept;
}

function isSafeRelativeFilePath(value: string): boolean {
  if (typeof value !== "string" || value.length === 0 || value.length > 300) return false;
  if (value.includes("\\") || value.includes("\0")) return false;
  if (value.startsWith("/") || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value)) return false;
  const segments = value.split("/");
  return segments.every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

function slug(value: string): string {
  const cleaned = value
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "_")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/_+/g, "_")
    .slice(0, 80);
  return cleaned.length > 0 ? cleaned : "function";
}

export function computeNativeCoreHash(manifest: Omit<NativeCoreManifest, "contentHash"> | NativeCoreManifest): string {
  const { contentHash: _ignored, ...rest } = manifest as NativeCoreManifest;
  return sha256Hex(canonicalJson(rest));
}

/**
 * Компилирует AOT-артефакты M68k-ядра для набора функций ROM в память:
 * IR (`m68k-ir` v1), TS-модуль, WASM-модуль и манифест `native-core` v1.
 */
export function compileNativeCore(
  rom: Uint8Array,
  requests: NativeCoreFunctionRequest[],
): NativeCoreCompileResult {
  if (!(rom instanceof Uint8Array)) throw new NativeCoreError("rom must be a Uint8Array");
  if (!Array.isArray(requests) || requests.length === 0) {
    throw new NativeCoreError("at least one function request is required");
  }
  if (requests.length > 4096) throw new NativeCoreError("too many function requests (max 4096)");

  const romSha = sha256Hex(rom);
  const rawWarnings: string[] = [];
  const usedFiles = new Set<string>();
  const usedIds = new Set<string>();
  const functions: NativeCoreFunctionCompiled[] = [];
  const files: NativeCoreArtifactFile[] = [];

  for (let index = 0; index < requests.length; index++) {
    const request = requests[index];
    const label = `functions[${index}]`;
    if (typeof request !== "object" || request === null) throw new NativeCoreError(`${label} must be an object`);
    if (typeof request.id !== "string" || request.id.length === 0 || request.id.length > 192) {
      throw new NativeCoreError(`${label}.id must be a non-empty string (max 192)`);
    }
    if (usedIds.has(request.id)) throw new NativeCoreError(`duplicate function id '${request.id}'`);
    usedIds.add(request.id);
    if (!Number.isInteger(request.address) || request.address < 0 || request.address > 0xffffffff) {
      throw new NativeCoreError(`${label}.address must be an integer in 0..0xFFFFFFFF`);
    }
    const address = request.address >>> 0;
    if (address < 2 || ((address & 1) !== 0)) {
      throw new NativeCoreError(`${label}.address must be an even address >= 2`);
    }
    if (address >= rom.length) {
      throw new NativeCoreError(
        `${label}.address 0x${address.toString(16)} is outside ROM (${rom.length} bytes)`,
      );
    }
    if (request.name !== undefined && (typeof request.name !== "string" || request.name.length === 0)) {
      throw new NativeCoreError(`${label}.name must be a non-empty string`);
    }
    const instructionCount = request.instructionCount ?? DEFAULT_IR_INSTRUCTION_COUNT;
    if (!Number.isInteger(instructionCount) || instructionCount < 1 || instructionCount > MAX_IR_INSTRUCTION_COUNT) {
      throw new NativeCoreError(`${label}.instructionCount must be an integer in 1..${MAX_IR_INSTRUCTION_COUNT}`);
    }
    if (request.stopAtTerminator !== undefined && typeof request.stopAtTerminator !== "boolean") {
      throw new NativeCoreError(`${label}.stopAtTerminator must be a boolean`);
    }

    const baseSlug = slug(request.id);
    let fileBase = baseSlug;
    let suffix = 2;
    while (usedFiles.has(`${fileBase}.core.ts`)) {
      fileBase = `${baseSlug}_${suffix++}`;
    }
    usedFiles.add(`${fileBase}.core.ts`);
    usedFiles.add(`${fileBase}.core.wasm`);
    usedFiles.add(`${fileBase}.core.ir.json`);

    const program = buildM68kIrProgram(rom, {
      entryAddress: address,
      instructionCount,
      ...(request.stopAtTerminator !== undefined ? { stopAtTerminator: request.stopAtTerminator } : {}),
    });
    const typescript = emitM68kTypeScript(program, {
      title: `${request.name ?? request.id} @ 0x${address.toString(16).padStart(6, "0")}`,
    });
    const wasm = emitM68kWasm(program);

    const irFile = `${fileBase}.core.ir.json`;
    const typescriptFile = `${fileBase}.core.ts`;
    const wasmFile = `${fileBase}.core.wasm`;
    const typescriptSha256 = sha256Hex(typescript);
    const wasmSha256 = sha256Hex(wasm);

    const functionWarnings = truncateWarnings(program.warnings, MAX_NATIVE_CORE_FUNCTION_WARNINGS);
    const entry: NativeCoreFunctionEntry = {
      id: request.id,
      ...(request.name !== undefined ? { name: request.name } : {}),
      entryAddress: address,
      instructionCount: program.instructions.length,
      irHash: program.contentHash,
      irFile,
      typescriptFile,
      wasmFile,
      typescriptBytes: new TextEncoder().encode(typescript).length,
      wasmBytes: wasm.length,
      typescriptSha256,
      wasmSha256,
      warnings: functionWarnings,
    };
    functions.push({ entry, program, typescript, wasm });
    files.push(
      { path: irFile, content: `${JSON.stringify(program, null, 2)}\n` },
      { path: typescriptFile, content: typescript },
      { path: wasmFile, content: wasm },
    );
    for (const warning of functionWarnings) rawWarnings.push(`${request.id}: ${warning}`);
  }

  const manifestDraft: Omit<NativeCoreManifest, "contentHash"> = {
    schemaVersion: NATIVE_CORE_SCHEMA_VERSION,
    format: NATIVE_CORE_FORMAT,
    generator: NATIVE_CORE_GENERATOR,
    generatorVersion: NATIVE_CORE_GENERATOR_VERSION,
    rom: { size: rom.length, sha256: romSha },
    functions: functions.map((fn) => fn.entry),
    warnings: truncateWarnings(rawWarnings, MAX_NATIVE_CORE_WARNINGS),
  };
  const manifest: NativeCoreManifest = {
    ...manifestDraft,
    contentHash: computeNativeCoreHash(manifestDraft),
  };
  validateNativeCoreManifest(manifest);
  return {
    manifest,
    functions,
    files,
    manifestJson: `${JSON.stringify(manifest, null, 2)}\n`,
  };
}

function collectManifestIssues(manifest: NativeCoreManifest): string[] {
  const issues: string[] = [];
  const add = (label: string, message: string) => issues.push(`${label}: ${message}`);
  const ids = new Set<string>();
  const filePaths = new Set<string>();
  manifest.functions.forEach((fn, index) => {
    const label = `functions[${index}]`;
    if (ids.has(fn.id)) add(`${label}.id`, `duplicate function id '${fn.id}'`);
    ids.add(fn.id);
    for (const [labelPart, path] of [
      ["irFile", fn.irFile],
      ["typescriptFile", fn.typescriptFile],
      ["wasmFile", fn.wasmFile],
    ] as const) {
      if (!isSafeRelativeFilePath(path)) add(`${label}.${labelPart}`, `unsafe path '${path}'`);
      if (filePaths.has(path)) add(`${label}.${labelPart}`, `duplicate artifact path '${path}'`);
      filePaths.add(path);
    }
    if (!/^[0-9a-f]{64}$/.test(fn.irHash)) add(`${label}.irHash`, "expected sha256 hex");
    if (fn.typescriptBytes < 1 || fn.wasmBytes < 1) add(`${label}`, "artifact sizes must be positive");
    if (fn.entryAddress < 2 || (fn.entryAddress & 1) !== 0) {
      add(`${label}.entryAddress`, "entryAddress must be even and >= 2");
    }
  });
  return issues;
}

export function validateNativeCoreManifest(input: unknown): NativeCoreManifest {
  const parsed = nativeCoreManifestSchema.safeParse(input);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => {
      const path = issue.path.length > 0 ? issue.path.join(".") : "(root)";
      return `${path}: ${issue.message}`;
    });
    throw new NativeCoreValidationError(issues);
  }
  const manifest = parsed.data as NativeCoreManifest;
  const issues = collectManifestIssues(manifest);
  if (issues.length > 0) throw new NativeCoreValidationError(issues);
  const expected = computeNativeCoreHash(manifest);
  if (manifest.contentHash !== expected) {
    throw new NativeCoreValidationError([`contentHash: mismatch (expected ${expected}, got ${manifest.contentHash})`]);
  }
  return manifest;
}

export function parseNativeCoreManifest(input: unknown): NativeCoreManifest {
  return validateNativeCoreManifest(input);
}

export function parseNativeCoreManifestJson(text: string): NativeCoreManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new NativeCoreValidationError([
      `JSON parse error: ${error instanceof Error ? error.message : String(error)}`,
    ]);
  }
  return parseNativeCoreManifest(parsed);
}

export function stringifyNativeCoreManifest(manifest: NativeCoreManifest): string {
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

/** Проверяет, что IR внутри результата AOT — валидный `m68k-ir` v1 (для тестов/потребителей). */
export function parseCompiledIr(program: unknown): M68kIrProgram {
  const parsed = m68kIrProgramSchema.safeParse(program);
  if (!parsed.success) throw new NativeCoreValidationError(parsed.error.issues.map((i) => i.message));
  if ((parsed.data as { format?: string }).format !== M68K_IR_FORMAT) {
    throw new NativeCoreValidationError(["IR format must be 'm68k-ir'"]);
  }
  return parsed.data as M68kIrProgram;
}
