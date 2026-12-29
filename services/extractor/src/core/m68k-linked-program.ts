// Этап 11.2: линковка всей программы M68k — код, данные, код в RAM, jump-таблицы
// и косвенные вызовы с проверкой границ.
// Детерминированный обход от векторов/точек входа по IR-декодеру: функции (ROM/RAM),
// статические и косвенные переходы, таблицы переходов, сегменты данных.
// Модуль браузерно-безопасен (без Node-builtins): только contracts/content-hash, IR и эмулятор.

import { z } from "zod";
import { canonicalJson, sha256Hex } from "@ai-gen-reverser/contracts/content-hash.js";
import {
  decodeM68kIrInstruction,
  m68kIrInstructionSchema,
  resolveIrStaticJumpTarget,
  type M68kIrByteReader,
  type M68kIrEa,
  type M68kIrInstruction,
} from "./m68k-ir.js";
import { runM68kEmulator } from "./m68k-emulator.js";
import { M68K_VECTOR_NAMES } from "./code-map.js";

export const M68K_LINKED_PROGRAM_SCHEMA_VERSION = 1 as const;
export const M68K_LINKED_PROGRAM_FORMAT = "m68k-linked-program" as const;
export const M68K_LINKED_PROGRAM_GENERATOR = "ai-gen-reverser/m68k-linker" as const;
export const M68K_LINKED_PROGRAM_GENERATOR_VERSION = "0.1.0" as const;

export const DEFAULT_LINK_MAX_FUNCTIONS = 2048;
export const MAX_LINK_FUNCTIONS = 16_384;
export const DEFAULT_LINK_MAX_INSTRUCTIONS = 200_000;
export const MAX_LINK_INSTRUCTIONS = 1_000_000;
export const DEFAULT_LINK_MAX_JUMP_TABLE_ENTRIES = 256;
export const MAX_LINK_JUMP_TABLE_ENTRIES = 1024;
export const DEFAULT_LINK_RAM_PROBE_STEPS = 100_000;
export const MAX_LINK_RAM_PROBE_STEPS = 2_000_000;
export const MAX_LINKED_PROGRAM_WARNINGS = 1024;

const ADDRESS_MASK = 0xffffff;
const ROM_LIMIT = 0xff0000;
const RAM_START = 0xff0000;
const RAM_SIZE = 0x10000;
const CODE_START_MIN = 0x200;
const MIN_INSTRUCTION_BYTES = 2;
const MAX_BYTE_LENGTH = 16;

export type M68kLinkedRegion = "rom" | "ram";
export type M68kLinkedEntrySource =
  | "reset"
  | "vector"
  | "call"
  | "jump"
  | "jump-table"
  | "entry"
  | "ram-trace"
  | "ram-overlay"
  | "pointer";
export type M68kLinkedIndirectCheckKind = "target-set" | "code-bounds";
export type M68kLinkedDataSegmentKind = "jump-table" | "referenced-data" | "mixed";
export type M68kLinkedDataReferenceKind = "abs" | "pcrel" | "jump-table";
export type M68kLinkedRamCodeMode = "none" | "emulate" | "overlays" | "emulate+overlays";

export interface M68kLinkedFunction {
  id: string;
  name: string;
  entryAddress: number;
  region: M68kLinkedRegion;
  sources: M68kLinkedEntrySource[];
  vectorIndices: number[];
  endAddress: number;
  instructionCount: number;
  instructionHash: string;
  instructions: M68kIrInstruction[];
}

export interface M68kLinkedCodeRegion {
  startAddress: number;
  endAddress: number;
  region: M68kLinkedRegion;
}

export interface M68kLinkedJumpTableEntry {
  index: number;
  rawValue: number;
  targetAddress: number;
}

export interface M68kLinkedJumpTable {
  instructionAddress: number;
  tableAddress: number;
  entrySize: 2 | 4;
  interpretation: "absolute32" | "signed16-relative";
  relativeBase: number | null;
  entryCount: number;
  entries: M68kLinkedJumpTableEntry[];
  targets: number[];
}

export interface M68kLinkedIndirectSite {
  instructionAddress: number;
  mnemonic: "jsr" | "jmp";
  isCall: boolean;
  check: M68kLinkedIndirectCheckKind;
  bounds: Array<{ startAddress: number; endAddress: number }>;
  resolvedTargets: number[];
}

export interface M68kLinkedDataReference {
  instructionAddress: number;
  kind: M68kLinkedDataReferenceKind;
}

export interface M68kLinkedDataSegment {
  startAddress: number;
  endAddress: number;
  kind: M68kLinkedDataSegmentKind;
  bytesBase64: string;
  sha256: string;
  references: M68kLinkedDataReference[];
}

export interface M68kLinkedVector {
  index: number;
  name: string;
  address: number;
  isCodeTarget: boolean;
}

export interface M68kLinkedRamCode {
  mode: M68kLinkedRamCodeMode;
  entryAddresses: number[];
}

export interface M68kLinkedProgram {
  schemaVersion: typeof M68K_LINKED_PROGRAM_SCHEMA_VERSION;
  format: typeof M68K_LINKED_PROGRAM_FORMAT;
  generator: typeof M68K_LINKED_PROGRAM_GENERATOR;
  generatorVersion: typeof M68K_LINKED_PROGRAM_GENERATOR_VERSION;
  rom: { size: number; sha256: string };
  entryAddress: number;
  initialSsp: number;
  vectors: M68kLinkedVector[];
  codeRegions: M68kLinkedCodeRegion[];
  functions: M68kLinkedFunction[];
  jumpTables: M68kLinkedJumpTable[];
  indirectSites: M68kLinkedIndirectSite[];
  dataSegments: M68kLinkedDataSegment[];
  ramCode: M68kLinkedRamCode;
  warnings: string[];
  contentHash: string;
}

export interface M68kLinkRamProbeOptions {
  /** Максимум инструкций детерминированного прогона эмулятора. */
  maxSteps?: number;
  maxCycles?: number;
  maxFrames?: number;
}

export interface M68kLinkRamOverlay {
  /** Адрес в work RAM (0xFF0000..0xFFFFFF), чётный. */
  address: number;
  /** Байты кода, которые окажутся по этому адресу (декодируются как инструкции по адресу). */
  bytes: Uint8Array;
}

export interface M68kLinkProgramOptions {
  /** Явная точка входа вместо reset PC из вектора 0x4. */
  entryAddress?: number;
  /** Дополнительные точки входа (например, из карты кода/манифеста). */
  extraEntryPoints?: number[];
  /** Засевать функции из таблицы векторов MC68000 (по умолчанию true). */
  includeVectors?: boolean;
  /** Обнаружение кода в RAM прогоном эмулятора; по умолчанию true (без записи RAM-снимка в отчёт). */
  discoverRamCode?: boolean | M68kLinkRamProbeOptions;
  /** Явные RAM-оверлеи кода (декодируются по адресам RAM). */
  ramOverlays?: M68kLinkRamOverlay[];
  maxFunctions?: number;
  maxInstructions?: number;
  maxJumpTableEntries?: number;
}

export class M68kLinkerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "M68kLinkerError";
  }
}

export class M68kLinkedProgramValidationError extends M68kLinkerError {
  readonly issues: string[];

  constructor(issues: string[]) {
    super(`Invalid m68k-linked-program: ${issues.join("; ")}`);
    this.name = "M68kLinkedProgramValidationError";
    this.issues = issues;
  }
}

// ---------------------------------------------------------------------------
// Zod-схема
// ---------------------------------------------------------------------------

const u32Schema = z.number().int().min(0).max(0xffffffff);
const u16Schema = z.number().int().min(0).max(0xffff);
const positiveU32Schema = z.number().int().min(1).max(0xffffffff);
const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/);
const base64Schema = z.string().regex(/^[A-Za-z0-9+/]*={0,2}$/);

export const m68kLinkedRegionSchema = z.enum(["rom", "ram"]);
export const m68kLinkedEntrySourceSchema = z.enum([
  "reset",
  "vector",
  "call",
  "jump",
  "jump-table",
  "entry",
  "ram-trace",
  "ram-overlay",
  "pointer",
]);

const rangeSchema = z
  .object({ startAddress: u32Schema, endAddress: u32Schema })
  .strict();

export const m68kLinkedFunctionSchema = z
  .object({
    id: z.string().min(1).max(128),
    name: z.string().min(1).max(128),
    entryAddress: u32Schema,
    region: m68kLinkedRegionSchema,
    sources: z.array(m68kLinkedEntrySourceSchema).min(1),
    vectorIndices: z.array(z.number().int().min(0).max(31)),
    endAddress: u32Schema,
    instructionCount: z.number().int().min(1).max(MAX_LINK_INSTRUCTIONS),
    instructionHash: sha256Schema,
    instructions: z.array(m68kIrInstructionSchema).min(1).max(MAX_LINK_INSTRUCTIONS),
  })
  .strict();

export const m68kLinkedCodeRegionSchema = z
  .object({
    startAddress: u32Schema,
    endAddress: u32Schema,
    region: m68kLinkedRegionSchema,
  })
  .strict();

export const m68kLinkedJumpTableSchema = z
  .object({
    instructionAddress: u32Schema,
    tableAddress: u32Schema,
    entrySize: z.union([z.literal(2), z.literal(4)]),
    interpretation: z.enum(["absolute32", "signed16-relative"]),
    relativeBase: u32Schema.nullable(),
    entryCount: z.number().int().min(1).max(MAX_LINK_JUMP_TABLE_ENTRIES),
    entries: z
      .array(
        z
          .object({
            index: z.number().int().min(0).max(MAX_LINK_JUMP_TABLE_ENTRIES),
            rawValue: u32Schema,
            targetAddress: u32Schema,
          })
          .strict(),
      )
      .min(1),
    targets: z.array(u32Schema).min(1),
  })
  .strict();

export const m68kLinkedIndirectSiteSchema = z
  .object({
    instructionAddress: u32Schema,
    mnemonic: z.enum(["jsr", "jmp"]),
    isCall: z.boolean(),
    check: z.enum(["target-set", "code-bounds"]),
    bounds: z.array(rangeSchema).min(1),
    resolvedTargets: z.array(u32Schema),
  })
  .strict();

export const m68kLinkedDataSegmentSchema = z
  .object({
    startAddress: u32Schema,
    endAddress: u32Schema,
    kind: z.enum(["jump-table", "referenced-data", "mixed"]),
    bytesBase64: base64Schema,
    sha256: sha256Schema,
    references: z
      .array(
        z
          .object({
            instructionAddress: u32Schema,
            kind: z.enum(["abs", "pcrel", "jump-table"]),
          })
          .strict(),
      )
      .min(1),
  })
  .strict();

export const m68kLinkedVectorSchema = z
  .object({
    index: z.number().int().min(0).max(63),
    name: z.string().min(1).max(64),
    address: u32Schema,
    isCodeTarget: z.boolean(),
  })
  .strict();

export const m68kLinkedProgramSchema = z
  .object({
    schemaVersion: z.literal(M68K_LINKED_PROGRAM_SCHEMA_VERSION),
    format: z.literal(M68K_LINKED_PROGRAM_FORMAT),
    generator: z.literal(M68K_LINKED_PROGRAM_GENERATOR),
    generatorVersion: z.literal(M68K_LINKED_PROGRAM_GENERATOR_VERSION),
    rom: z
      .object({
        size: z.number().int().min(8).max(ROM_LIMIT),
        sha256: sha256Schema,
      })
      .strict(),
    entryAddress: u32Schema,
    initialSsp: u32Schema,
    vectors: z.array(m68kLinkedVectorSchema).length(M68K_VECTOR_NAMES.length),
    codeRegions: z.array(m68kLinkedCodeRegionSchema).min(1),
    functions: z.array(m68kLinkedFunctionSchema).min(1).max(MAX_LINK_FUNCTIONS),
    jumpTables: z.array(m68kLinkedJumpTableSchema).max(MAX_LINK_FUNCTIONS * 4),
    indirectSites: z.array(m68kLinkedIndirectSiteSchema).max(MAX_LINK_INSTRUCTIONS),
    dataSegments: z.array(m68kLinkedDataSegmentSchema).max(MAX_LINK_INSTRUCTIONS),
    ramCode: z
      .object({
        mode: z.enum(["none", "emulate", "overlays", "emulate+overlays"]),
        entryAddresses: z.array(u32Schema),
      })
      .strict(),
    warnings: z.array(z.string().max(512)).max(MAX_LINKED_PROGRAM_WARNINGS),
    contentHash: sha256Schema,
  })
  .strict();

// ---------------------------------------------------------------------------
// Хеш / сериализация / валидация
// ---------------------------------------------------------------------------

export function computeM68kLinkedProgramHash(
  program: Omit<M68kLinkedProgram, "contentHash"> | M68kLinkedProgram,
): string {
  const { contentHash: _ignored, ...rest } = program as M68kLinkedProgram;
  return sha256Hex(canonicalJson(rest));
}

export function computeLinkedInstructionHash(instructions: readonly M68kIrInstruction[]): string {
  return sha256Hex(canonicalJson(instructions));
}

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function encodeBase64(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i] ?? 0;
    const b1 = i + 1 < bytes.length ? bytes[i + 1] ?? 0 : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] ?? 0 : 0;
    out += BASE64_ALPHABET[b0 >> 2];
    out += BASE64_ALPHABET[((b0 & 3) << 4) | (b1 >> 4)];
    out += i + 1 < bytes.length ? BASE64_ALPHABET[((b1 & 15) << 2) | (b2 >> 6)] : "=";
    out += i + 2 < bytes.length ? BASE64_ALPHABET[b2 & 63] : "=";
  }
  return out;
}

function decodeBase64(text: string): Uint8Array | null {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(text) || text.length % 4 !== 0) return null;
  const padding = text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0;
  const out = new Uint8Array((text.length / 4) * 3 - padding);
  let outIndex = 0;
  const value = (ch: string): number => BASE64_ALPHABET.indexOf(ch);
  for (let i = 0; i < text.length; i += 4) {
    const c0 = value(text[i]!);
    const c1 = value(text[i + 1]!);
    const c2 = text[i + 2] === "=" ? 0 : value(text[i + 2]!);
    const c3 = text[i + 3] === "=" ? 0 : value(text[i + 3]!);
    if (c0 < 0 || c1 < 0 || c2 < 0 || c3 < 0) return null;
    out[outIndex++] = (c0 << 2) | (c1 >> 4);
    if (text[i + 2] !== "=") out[outIndex++] = ((c1 & 15) << 4) | (c2 >> 2);
    if (text[i + 3] !== "=") out[outIndex++] = ((c2 & 3) << 6) | c3;
  }
  return out;
}

function hex(value: number): string {
  return `0x${(value >>> 0).toString(16)}`;
}

function collectLinkedIssues(program: M68kLinkedProgram): string[] {
  const issues: string[] = [];
  const add = (label: string, message: string): void => {
    issues.push(`${label}: ${message}`);
  };
  const allInstructionAddresses = new Set<number>();
  const allInstructionSpans: Array<{ start: number; end: number }> = [];
  let totalInstructions = 0;

  if (
    program.entryAddress < 2 ||
    (program.entryAddress & 1) !== 0 ||
    program.entryAddress > ADDRESS_MASK
  ) {
    add("entryAddress", "entryAddress must be an even 24-bit address >= 2");
  }
  if (!program.functions.some((fn) => fn.entryAddress === program.entryAddress)) {
    add("entryAddress", "functions must include the program entry point");
  }
  if (program.vectors.length !== M68K_VECTOR_NAMES.length) {
    add("vectors", `expected ${M68K_VECTOR_NAMES.length} vectors`);
  }
  program.vectors.forEach((vector, index) => {
    if (vector.index !== index) add(`vectors[${index}].index`, `expected index ${index}`);
    if (vector.name !== M68K_VECTOR_NAMES[index]) {
      add(`vectors[${index}].name`, `expected '${M68K_VECTOR_NAMES[index]}'`);
    }
    if (vector.address > ADDRESS_MASK) add(`vectors[${index}].address`, "address must fit 24 bits");
  });

  const functionIds = new Set<string>();
  let previousEntry = -1;
  program.functions.forEach((fn, fnIndex) => {
    const label = `functions[${fnIndex}]`;
    if (functionIds.has(fn.id)) add(`${label}.id`, `duplicate function id '${fn.id}'`);
    functionIds.add(fn.id);
    if (fn.entryAddress <= previousEntry) add(`${label}.entryAddress`, "functions must be sorted by entryAddress");
    previousEntry = fn.entryAddress;
    if (fn.entryAddress < 2 || (fn.entryAddress & 1) !== 0) add(`${label}.entryAddress`, "entryAddress must be even and >= 2");
    if (fn.region === "ram" ? fn.entryAddress < RAM_START : fn.entryAddress >= ROM_LIMIT) {
      add(`${label}.region`, `region '${fn.region}' does not match entryAddress ${hex(fn.entryAddress)}`);
    }
    if (fn.instructionCount !== fn.instructions.length) {
      add(`${label}.instructionCount`, "instructionCount must match instructions.length");
    }
    if (fn.instructions.length === 0) return;
    if (!fn.instructions.some((inst) => inst.address === fn.entryAddress)) {
      add(`${label}.instructions`, "entryAddress must be an instruction boundary inside the function");
    }
    let previousAddress = -1;
    let endAddress = 0;
    for (let i = 0; i < fn.instructions.length; i++) {
      const inst = fn.instructions[i]!;
      const instLabel = `${label}.instructions[${i}]`;
      if (inst.address <= previousAddress) {
        add(`${instLabel}.address`, "instructions must be strictly sorted by address");
      }
      previousAddress = inst.address;
      if (inst.nextAddress !== ((inst.address + inst.byteLength) >>> 0)) {
        add(`${instLabel}.nextAddress`, "nextAddress must equal address + byteLength");
      }
      if (inst.byteLength < MIN_INSTRUCTION_BYTES || inst.byteLength % 2 !== 0 || inst.byteLength > MAX_BYTE_LENGTH) {
        add(`${instLabel}.byteLength`, "byteLength must be an even integer in 2..16");
      }
      if (allInstructionAddresses.has(inst.address)) {
        add(`${instLabel}.address`, `duplicate instruction address ${hex(inst.address)}`);
      }
      allInstructionAddresses.add(inst.address);
      const end = (inst.address + inst.byteLength) >>> 0;
      endAddress = Math.max(endAddress, end);
      allInstructionSpans.push({ start: inst.address, end });
      totalInstructions++;
      const expectedRegion: M68kLinkedRegion = inst.address >= RAM_START ? "ram" : "rom";
      if (expectedRegion !== fn.region) {
        add(`${instLabel}.address`, `instruction ${hex(inst.address)} is outside function region '${fn.region}'`);
      }
    }
    if (fn.endAddress !== endAddress) {
      add(`${label}.endAddress`, `endAddress must equal ${hex(endAddress)}`);
    }
    if (fn.instructions.length > 0) {
      const expectedHash = computeLinkedInstructionHash(fn.instructions);
      if (fn.instructionHash !== expectedHash) {
        add(`${label}.instructionHash`, "instructionHash does not match instructions");
      }
    }
    const sources = new Set(fn.sources);
    if (sources.size !== fn.sources.length) add(`${label}.sources`, "sources must be unique");
    const vectors = new Set(fn.vectorIndices);
    if (vectors.size !== fn.vectorIndices.length) add(`${label}.vectorIndices`, "vectorIndices must be unique");
  });
  if (totalInstructions > MAX_LINK_INSTRUCTIONS) {
    add("functions", `too many instructions (${totalInstructions} > ${MAX_LINK_INSTRUCTIONS})`);
  }

  // Непересекающиеся байтовые диапазоны инструкций.
  const sortedSpans = [...allInstructionSpans].sort((a, b) => a.start - b.start || a.end - b.end);
  for (let i = 1; i < sortedSpans.length; i++) {
    if (sortedSpans[i]!.start < sortedSpans[i - 1]!.end) {
      add("functions", `instruction ranges overlap at ${hex(sortedSpans[i]!.start)}`);
      break;
    }
  }

  // Код-регионы: отсортированы, не пересекаются, покрывают все инструкции.
  let previousRegionEnd = -1;
  program.codeRegions.forEach((region, index) => {
    const label = `codeRegions[${index}]`;
    if (region.endAddress <= region.startAddress) add(`${label}.endAddress`, "endAddress must be greater than startAddress");
    if (region.startAddress < previousRegionEnd) add(`${label}.startAddress`, "codeRegions must be sorted and disjoint");
    if (region.region !== (region.startAddress >= RAM_START ? "ram" : "rom")) {
      add(`${label}.region`, "region does not match startAddress");
    }
    previousRegionEnd = region.endAddress;
  });
  const covers = (address: number): boolean =>
    program.codeRegions.some((region) => address >= region.startAddress && address < region.endAddress);
  const coversSpan = (span: { start: number; end: number }): boolean =>
    program.codeRegions.some(
      (region) => span.start >= region.startAddress && span.end <= region.endAddress,
    );
  for (const span of sortedSpans) {
    if (!coversSpan(span)) {
      add("codeRegions", `instruction at ${hex(span.start)}..${hex(span.end)} is not covered by any code region`);
      break;
    }
  }

  // Jump-таблицы.
  const tableKeys = new Set<string>();
  program.jumpTables.forEach((table, index) => {
    const label = `jumpTables[${index}]`;
    if (!allInstructionAddresses.has(table.instructionAddress)) {
      add(`${label}.instructionAddress`, `no instruction at ${hex(table.instructionAddress)}`);
    }
    if ((table.tableAddress & 1) !== 0) add(`${label}.tableAddress`, "tableAddress must be even");
    if (table.entries.length === 0) add(`${label}.entries`, "entries must not be empty");
    if (table.entryCount < table.entries.length) {
      add(`${label}.entryCount`, "entryCount must be at least entries.length");
    }
    const lastTableEntry = table.entries[table.entries.length - 1];
    if (lastTableEntry && lastTableEntry.index !== table.entryCount - 1) {
      add(`${label}.entryCount`, "entryCount must equal the last entry index + 1");
    }
    if (table.entrySize === 4 && table.interpretation !== "absolute32") {
      add(`${label}.interpretation`, "4-byte entries must be absolute32");
    }
    if (table.entrySize === 2 && (table.interpretation !== "signed16-relative" || table.relativeBase === null)) {
      add(`${label}.interpretation`, "2-byte entries must be signed16-relative with relativeBase");
    }
    if (table.interpretation === "absolute32" && table.relativeBase !== null) {
      add(`${label}.relativeBase`, "absolute32 table must have null relativeBase");
    }
    table.entries.forEach((entry, entryIndex) => {
      // Нулевые слоты-заглушки (switch с пустыми case) в entries не попадают,
      // поэтому индексы обязаны строго возрастать, но могут иметь пропуски.
      const previousIndex = entryIndex > 0 ? table.entries[entryIndex - 1]!.index : -1;
      if (entry.index <= previousIndex) {
        add(`${label}.entries[${entryIndex}].index`, "entry indices must be strictly increasing");
      }
      if (entry.index >= table.entryCount) {
        add(`${label}.entries[${entryIndex}].index`, "entry index must be less than entryCount");
      }
      // У absolute32 допустим только ведущий пропуск (слоты с индексацией от
      // единицы), далее индексы обязаны быть непрерывными; у signed16-relative
      // пропуски — это нулевые слоты-заглушки в любом месте.
      if (
        table.interpretation !== "signed16-relative" &&
        entry.index !== entryIndex + (table.entries[0]?.index ?? 0)
      ) {
        add(`${label}.entries[${entryIndex}].index`, "only leading gaps are allowed for absolute32 tables");
      }
      if (entry.rawValue > (table.entrySize === 2 ? 0xffff : 0xffffffff)) {
        add(`${label}.entries[${entryIndex}].rawValue`, "rawValue out of range for entrySize");
      }
      if (entry.targetAddress > ADDRESS_MASK) {
        add(`${label}.entries[${entryIndex}].targetAddress`, "targetAddress must fit 24 bits");
      }
      if (!covers(entry.targetAddress)) {
        add(`${label}.entries[${entryIndex}].targetAddress`, `target ${hex(entry.targetAddress)} is outside codeRegions`);
      }
    });
    if (new Set(table.targets).size !== table.targets.length) {
      add(`${label}.targets`, "targets must be unique");
    }
    for (let i = 1; i < table.targets.length; i++) {
      if (table.targets[i]! <= table.targets[i - 1]!) add(`${label}.targets`, "targets must be sorted ascending");
    }
    for (const target of table.targets) {
      if (!covers(target)) add(`${label}.targets`, `target ${hex(target)} is outside codeRegions`);
    }
    const key = `${table.tableAddress}:${table.entrySize}:${table.relativeBase ?? "abs"}`;
    if (tableKeys.has(key)) add(`${label}`, `duplicate jump table ${key}`);
    tableKeys.add(key);
  });

  // Косвенные вызовы/переходы с проверкой границ.
  const indirectAddresses = new Set<number>();
  program.indirectSites.forEach((site, index) => {
    const label = `indirectSites[${index}]`;
    if (indirectAddresses.has(site.instructionAddress)) {
      add(`${label}.instructionAddress`, `duplicate indirect site ${hex(site.instructionAddress)}`);
    }
    indirectAddresses.add(site.instructionAddress);
    if (site.mnemonic !== (site.isCall ? "jsr" : "jmp")) {
      add(`${label}.mnemonic`, "mnemonic must match isCall");
    }
    if (site.bounds.length === 0) add(`${label}.bounds`, "bounds must not be empty");
    site.bounds.forEach((bounds, boundsIndex) => {
      if (bounds.endAddress <= bounds.startAddress) {
        add(`${label}.bounds[${boundsIndex}]`, "endAddress must be greater than startAddress");
      }
    });
    for (let i = 1; i < site.resolvedTargets.length; i++) {
      if (site.resolvedTargets[i]! <= site.resolvedTargets[i - 1]!) {
        add(`${label}.resolvedTargets`, "resolvedTargets must be unique and sorted ascending");
      }
    }
    if (site.check === "target-set" && site.resolvedTargets.length === 0) {
      add(`${label}.resolvedTargets`, "target-set check requires at least one resolved target");
    }
    for (const target of site.resolvedTargets) {
      if ((target & 1) !== 0 || !covers(target)) {
        add(`${label}.resolvedTargets`, `target ${hex(target)} is not an even address inside codeRegions`);
      }
    }
  });

  // Сегменты данных: отсортированы, не пересекаются, байты совпадают с sha256.
  let previousSegmentEnd = -1;
  program.dataSegments.forEach((segment, index) => {
    const label = `dataSegments[${index}]`;
    if (segment.endAddress <= segment.startAddress) {
      add(`${label}.endAddress`, "endAddress must be greater than startAddress");
    }
    if (segment.startAddress < previousSegmentEnd) {
      add(`${label}.startAddress`, "dataSegments must be sorted and disjoint");
    }
    previousSegmentEnd = segment.endAddress;
    if (segment.startAddress < CODE_START_MIN || segment.endAddress > ROM_LIMIT) {
      add(`${label}`, "data segment must be inside ROM address range");
    }
    if (segment.references.length === 0) add(`${label}.references`, "references must not be empty");
    for (let i = 1; i < segment.references.length; i++) {
      const previous = segment.references[i - 1]!;
      const current = segment.references[i]!;
      if (
        current.instructionAddress < previous.instructionAddress ||
        (current.instructionAddress === previous.instructionAddress && current.kind <= previous.kind)
      ) {
        add(`${label}.references`, "references must be unique and sorted");
      }
    }
    if (segment.kind === "mixed") {
      const kinds = new Set(segment.references.map((reference) => reference.kind));
      if (!(kinds.has("jump-table") && (kinds.has("abs") || kinds.has("pcrel")))) {
        add(`${label}.kind`, "mixed segments must reference both jump-table and data accesses");
      }
    }
    const bytes = decodeBase64(segment.bytesBase64);
    if (bytes === null) {
      add(`${label}.bytesBase64`, "invalid base64");
    } else {
      if (bytes.length !== segment.endAddress - segment.startAddress) {
        add(`${label}.bytesBase64`, "decoded length must equal endAddress - startAddress");
      }
      if (sha256Hex(bytes) !== segment.sha256) {
        add(`${label}.sha256`, "sha256 does not match bytesBase64");
      }
    }
  });

  // RAM-код: адреса записей соответствуют RAM-функциям.
  let previousRamEntry = -1;
  program.ramCode.entryAddresses.forEach((address, index) => {
    const label = `ramCode.entryAddresses[${index}]`;
    if (address < RAM_START || address > ADDRESS_MASK || (address & 1) !== 0) {
      add(label, "RAM entry must be even inside 0xFF0000..0xFFFFFF");
    }
    if (address <= previousRamEntry) add(label, "entryAddresses must be sorted ascending");
    previousRamEntry = address;
    if (!program.functions.some((fn) => fn.region === "ram" && fn.entryAddress === address)) {
      add(label, `no RAM function with entryAddress ${hex(address)}`);
    }
  });
  for (const fn of program.functions) {
    if (fn.region === "ram" && !program.ramCode.entryAddresses.includes(fn.entryAddress)) {
      add("ramCode.entryAddresses", `missing RAM function entry ${hex(fn.entryAddress)}`);
    }
  }
  if (program.ramCode.mode === "none" && program.ramCode.entryAddresses.length > 0) {
    add("ramCode.mode", "mode 'none' cannot have RAM functions");
  }
  if (program.ramCode.mode === "overlays" && program.ramCode.entryAddresses.length === 0) {
    add("ramCode.entryAddresses", "overlays mode requires at least one RAM function entry");
  }

  return issues;
}

export function validateM68kLinkedProgram(input: unknown): M68kLinkedProgram {
  const parsed = m68kLinkedProgramSchema.safeParse(input);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => {
      const path = issue.path.length > 0 ? issue.path.join(".") : "(root)";
      return `${path}: ${issue.message}`;
    });
    throw new M68kLinkedProgramValidationError(issues);
  }
  const program = parsed.data as M68kLinkedProgram;
  const issues = collectLinkedIssues(program);
  if (issues.length > 0) throw new M68kLinkedProgramValidationError(issues);
  const expected = computeM68kLinkedProgramHash(program);
  if (program.contentHash !== expected) {
    throw new M68kLinkedProgramValidationError([`contentHash: mismatch (expected ${expected}, got ${program.contentHash})`]);
  }
  return program;
}

export function parseM68kLinkedProgram(input: unknown): M68kLinkedProgram {
  return validateM68kLinkedProgram(input);
}

export function parseM68kLinkedProgramJson(text: string): M68kLinkedProgram {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new M68kLinkedProgramValidationError([
      `JSON parse error: ${error instanceof Error ? error.message : String(error)}`,
    ]);
  }
  return parseM68kLinkedProgram(parsed);
}

export function stringifyM68kLinkedProgram(program: M68kLinkedProgram): string {
  return `${JSON.stringify(program, null, 2)}\n`;
}

// ---------------------------------------------------------------------------
// Вспомогательные функции линкера
// ---------------------------------------------------------------------------

function maskAddress(value: number): number {
  return value & ADDRESS_MASK;
}

function signExtend8(value: number): number {
  return (value & 0x80) !== 0 ? (value & 0xff) - 0x100 : value & 0xff;
}

function signExtend16(value: number): number {
  return (value & 0x8000) !== 0 ? (value & 0xffff) - 0x10000 : value & 0xffff;
}

function readU16(readByte: M68kIrByteReader, address: number): number | null {
  const hi = readByte(address);
  const lo = readByte(address + 1);
  if (hi === undefined || lo === undefined) return null;
  return (((hi & 0xff) << 8) | (lo & 0xff)) & 0xffff;
}

function readU32(readByte: M68kIrByteReader, address: number): number | null {
  const hi = readU16(readByte, address);
  const lo = readU16(readByte, address + 2);
  if (hi === null || lo === null) return null;
  return ((hi << 16) | lo) >>> 0;
}

const EA_KIND_SET = new Set<string>([
  "dreg",
  "areg",
  "ind",
  "postinc",
  "predec",
  "disp",
  "indexed",
  "absw",
  "absl",
  "pcdisp",
  "pcindexed",
  "imm",
]);

function isIrEa(value: unknown): value is M68kIrEa {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { kind?: unknown }).kind === "string" &&
    EA_KIND_SET.has((value as { kind: string }).kind)
  );
}

/** Все эффективные адреса инструкции (src/dst/ea/target), без дублей по ссылке. */
function instructionEas(inst: M68kIrInstruction): M68kIrEa[] {
  const record = inst as unknown as Record<string, unknown>;
  const result: M68kIrEa[] = [];
  for (const key of ["src", "dst", "ea", "target"]) {
    const value = record[key];
    if (isIrEa(value) && !result.includes(value)) result.push(value);
  }
  return result;
}

/** Статический адрес EA (absw/absl/pcdisp) в 24-битном пространстве; `null` — динамический. */
function staticEaAddress(ea: M68kIrEa): number | null {
  switch (ea.kind) {
    case "absw":
      return ea.displacement & ADDRESS_MASK;
    case "absl":
      return ea.address & ADDRESS_MASK;
    case "pcdisp":
      return (ea.pcBase + ea.displacement) & ADDRESS_MASK;
    default:
      return null;
  }
}

function eaIsPcRelative(ea: M68kIrEa): boolean {
  return ea.kind === "pcdisp" || ea.kind === "pcindexed";
}

function staticEaValue(ea: M68kIrEa, size: number): number | null {
  if (ea.kind === "imm") {
    if (size === 1) return (ea.value & 0xff) << 24 >> 24 & ADDRESS_MASK;
    if (size === 2) return signExtend16(ea.value & 0xffff) & ADDRESS_MASK;
    return ea.value & ADDRESS_MASK;
  }
  return staticEaAddress(ea);
}

/** Адрес-регистры, которые инструкция может изменить (для отслеживания констант jump-таблиц). */
function regsWrittenByInstruction(inst: M68kIrInstruction): Set<number> {
  const regs = new Set<number>();
  for (const ea of instructionEas(inst)) {
    if (ea.kind === "predec" || ea.kind === "postinc") regs.add(ea.register);
  }
  switch (inst.kind) {
    case "move":
      if (inst.dst.kind === "areg") regs.add(inst.dst.register);
      break;
    case "lea":
      regs.add(inst.areg);
      break;
    case "addressAlu":
      if (inst.operation !== "cmp") regs.add(inst.areg);
      break;
    case "addx":
      if (inst.mode === "predecrement") {
        regs.add(inst.srcReg);
        regs.add(inst.dstReg);
      }
      break;
    case "bcd":
      if (inst.mode === "predecrement") {
        regs.add(inst.srcReg);
        regs.add(inst.dstReg);
      }
      break;
    case "cmpm":
      regs.add(inst.srcAreg);
      regs.add(inst.dstAreg);
      break;
    case "exg":
      regs.add(inst.rx);
      regs.add(inst.ry);
      break;
    case "link":
    case "unlk":
      regs.add(inst.areg);
      regs.add(7);
      break;
    case "moveUsp":
      if (inst.direction === "fromUsp") regs.add(inst.areg);
      break;
    case "movem":
      if (inst.direction === "fromMemory") {
        for (let i = 0; i < 8; i++) {
          if ((inst.mask & (1 << (8 + i))) !== 0) regs.add(i);
        }
      }
      break;
    case "pea":
    case "rts":
    case "rte":
    case "rtr":
      regs.add(7);
      break;
    case "branch":
      if (inst.condition === 1) regs.add(7);
      break;
    case "jump":
      if (inst.isCall) regs.add(7);
      break;
    default:
      break;
  }
  return regs;
}

function applyConstants(inst: M68kIrInstruction, before: Map<number, number>): Map<number, number> {
  const next = new Map(before);
  for (const reg of regsWrittenByInstruction(inst)) next.delete(reg);
  if (inst.kind === "lea") {
    const target = staticEaAddress(inst.src);
    if (target !== null) next.set(inst.areg, target);
  } else if (inst.kind === "move" && inst.moveAddress && inst.dst.kind === "areg") {
    const target = staticEaValue(inst.src, inst.size);
    if (target !== null) next.set(inst.dst.register, target);
  }
  return next;
}

function sortedUnique(values: Iterable<number>): number[] {
  return [...new Set(values)].sort((a, b) => a - b);
}

function eaIsMemoryDst(ea: M68kIrEa): boolean {
  switch (ea.kind) {
    case "ind":
    case "postinc":
    case "predec":
    case "disp":
    case "indexed":
    case "absw":
    case "absl":
      return true;
    default:
      return false;
  }
}

/**
 * Этап 12.6: адрес ROM, сохраняемый в память (обработчик/колбэк: `LEA sub, aN` +
 * `MOVE.L aN, <abs>` или `MOVE.L #sub, <abs>`), — кандидат в точку входа функции.
 */
function storedCodePointerValue(inst: M68kIrInstruction, constants: Map<number, number>): number | null {
  if (inst.kind !== "move" || inst.size !== 4 || !eaIsMemoryDst(inst.dst)) return null;
  if (inst.src.kind === "imm") return inst.src.value & ADDRESS_MASK;
  if (inst.src.kind === "areg") return constants.get(inst.src.register) ?? null;
  return null;
}


interface ExtractedJumpTable {
  tableAddress: number;
  entrySize: 2 | 4;
  interpretation: "absolute32" | "signed16-relative";
  relativeBase: number | null;
  entries: M68kLinkedJumpTableEntry[];
  targets: number[];
}

/**
 * Inline-таблица переходов: сразу после `JMP (d8(pc),Dn.w)` идут короткие кодовые
 * заглушки (RTS и/или BRA.W/BRA.S), а регистр индекса содержит смещение в байтах
 * на одну из них. Возвращает адреса слотов (пустой массив — это не inline-таблица).
 */
function extractInlineBranchSlots(
  readByte: M68kIrByteReader,
  isCodeAddress: (address: number) => boolean,
  tableAddress: number,
  maxEntries: number,
): number[] {
  const slots: number[] = [];
  let cursor = tableAddress;
  const seen = new Set<number>();
  for (let index = 0; index < maxEntries; index++) {
    if ((cursor & 1) !== 0 || !isCodeAddress(cursor) || seen.has(cursor)) break;
    const decoded = decodeM68kIrInstruction(readByte, cursor).instruction;
    const isStubBranch =
      decoded.kind === "branch" &&
      decoded.condition === 0 &&
      decoded.target !== null &&
      (decoded.target & 1) === 0 &&
      isCodeAddress(decoded.target) &&
      (readU16(readByte, decoded.target) ?? 0) !== 0;
    if (decoded.kind !== "rts" && !isStubBranch) break;
    seen.add(cursor);
    slots.push(cursor);
    cursor = (cursor + decoded.byteLength) & ADDRESS_MASK;
  }
  // Непосредственно после заглушек обычно идёт default-обработчик (fallthrough
  // для индекса за пределами switch) — тоже допустимая цель перехода.
  if (slots.length > 0 && (cursor & 1) === 0 && isCodeAddress(cursor) && !seen.has(cursor)) {
    const trailingWord = readU16(readByte, cursor) ?? 0;
    const trailing = decodeM68kIrInstruction(readByte, cursor).instruction;
    if (trailingWord !== 0 && trailing.kind !== "unsupported" && trailing.kind !== "illegal") {
      slots.push(cursor);
    }
  }
  return slots;
}

function extractJumpTable(
  readByte: M68kIrByteReader,
  isCodeAddress: (address: number) => boolean,
  tableAddress: number,
  entrySize: 2 | 4,
  maxEntries: number,
  relativeBases: number[],
): ExtractedJumpTable | null {
  if ((tableAddress & 1) !== 0) return null;
  const isPlausible = (target: number): boolean => {
    if ((target & 1) !== 0 || !isCodeAddress(target)) return false;
    const word = readU16(readByte, target);
    if (word === null || word === 0) return false;
    return decodeM68kIrInstruction(readByte, target).instruction.kind !== "unsupported";
  };

  if (entrySize === 4) {
    // Таблицы указателей на функции могут индексироваться с единицы (слот 0 не
    // используется и содержит произвольные байты — например, Sonic 1: таблица
    // `off_D37E` при индексе `OBJ_TYPE*4`). Пропускаем ведущие невалидные слоты,
    // но сохраняем фактический индекс слота: `entryCount` и диапазон данных
    // таблицы должны включать пропущенные слоты.
    let firstSlot = 0;
    for (; firstSlot < 16; firstSlot++) {
      const raw = readU32(readByte, (tableAddress + firstSlot * 4) & ADDRESS_MASK);
      if (raw !== null && isPlausible(raw & ADDRESS_MASK)) break;
    }
    if (firstSlot >= 16) return null;
    const entries: M68kLinkedJumpTableEntry[] = [];
    for (let index = 0; index < maxEntries; index++) {
      const raw = readU32(readByte, (tableAddress + (firstSlot + index) * 4) & ADDRESS_MASK);
      if (raw === null) break;
      const target = raw & ADDRESS_MASK;
      if (!isPlausible(target)) break;
      entries.push({ index: firstSlot + index, rawValue: raw >>> 0, targetAddress: target });
    }
    if (entries.length === 0) return null;
    return {
      tableAddress,
      entrySize: 4,
      interpretation: "absolute32",
      relativeBase: null,
      entries,
      targets: sortedUnique(entries.map((entry) => entry.targetAddress)),
    };
  }

  // Inline-переходы (jmp по индексу в цепочку BRA.W/BRA.S) — это код, а не таблица
  // смещений: не сканируем их как данные, обработка слотов отдельная
  // (extractInlineBranchSlots в обходе).
  const first = decodeM68kIrInstruction(readByte, tableAddress).instruction;
  if (first.kind === "branch" && first.condition === 0) return null;

  let best: ExtractedJumpTable | null = null;
  let bestEndedAtCode = false;
  const seenBases = new Set<number>();
  for (const rawBase of relativeBases) {
    const base = rawBase & ADDRESS_MASK;
    if (seenBases.has(base)) continue;
    seenBases.add(base);
    // Несколько case подряд могут вести на один и тот же обработчик (дубликаты
    // целей — нормальный switch). Останавливаемся не на повторе цели, а когда
    // следующая позиция таблицы уже совпадает с одной из её целей: таблица
    // физически закончилась и дальше начинается код.
    const scan = (allowHoles: boolean): {
      entries: M68kLinkedJumpTableEntry[];
      firstDuplicateIndex: number | null;
      endedAtCode: boolean;
      endedAtSeenTarget: boolean;
    } => {
      const entries: M68kLinkedJumpTableEntry[] = [];
      const seenTargets = new Set<number>();
      let firstDuplicateIndex: number | null = null;
      let endedAtCode = false;
      let endedAtSeenTarget = false;
      for (let index = 0; index < maxEntries; index++) {
        const entryAddress = (tableAddress + index * 2) & ADDRESS_MASK;
        if (seenTargets.has(entryAddress)) {
          endedAtCode = entries.length > 0;
          endedAtSeenTarget = entries.length > 0;
          break;
        }
        const raw = readU16(readByte, entryAddress);
        if (raw === null) break;
        if (raw === 0) {
          if (allowHoles) continue;
          // Явный терминатор таблицы — тоже «чистый» конец.
          endedAtCode = entries.length > 0;
          break;
        }
        if (raw === 0xffff) {
          endedAtCode = entries.length > 0;
          break;
        }
        const target = (base + signExtend16(raw)) & ADDRESS_MASK;
        if (!isPlausible(target)) break;
        if (target === tableAddress) break;
        if (seenTargets.has(target) && firstDuplicateIndex === null) firstDuplicateIndex = index;
        seenTargets.add(target);
        entries.push({ index, rawValue: raw, targetAddress: target });
      }
      return { entries, firstDuplicateIndex, endedAtCode, endedAtSeenTarget };
    };
    const baseScan = scan(false);
    // Расширенное сканирование принимаем только для настоящей таблицы данных:
    // она не начинается с безусловного перехода и упирается в собственную цель
    // (следующий слот уже код). Иначе откатываемся к обрыву на первом повторе.
    let acceptedEntries = baseScan.entries;
    if (!baseScan.endedAtCode && baseScan.firstDuplicateIndex !== null) {
      acceptedEntries = baseScan.entries.slice(0, baseScan.firstDuplicateIndex);
    }
    let acceptedEndedAtCode =
      baseScan.endedAtCode &&
      acceptedEntries.length === baseScan.entries.length &&
      baseScan.entries.length > 0;
    // Switch-таблицы могут иметь нулевые слоты-заглушки (неиспользуемые case),
    // в том числе первым слотом: тогда базовое сканирование обрывается на нуле.
    // Принимаем скан с дырками только при чистом конце (слот совпал с целью),
    // чтобы не «уехать» в код после настоящего нулевого терминатора.
    const holeScan = scan(true);
    if (holeScan.endedAtSeenTarget && holeScan.entries.length > acceptedEntries.length) {
      acceptedEntries = holeScan.entries;
      acceptedEndedAtCode = true;
    }
    if (acceptedEntries.length === 0) continue;
    // Кандидат с «чистым» концом (следующий слот уже код) надёжнее длинного
    // кандидата, который уехал в байты инструкций: для неверной базы таблица
    // не упирается в собственную цель.
    const better =
      best === null ||
      (acceptedEndedAtCode && !bestEndedAtCode) ||
      (acceptedEndedAtCode === bestEndedAtCode && acceptedEntries.length > best.entries.length);
    if (!better) continue;
    best = {
      tableAddress,
      entrySize: 2,
      interpretation: "signed16-relative",
      relativeBase: base,
      entries: acceptedEntries,
      targets: sortedUnique(acceptedEntries.map((entry) => entry.targetAddress)),
    };
    bestEndedAtCode = acceptedEndedAtCode;
  }
  return best;
}

function jumpTableAddressForEa(ea: M68kIrEa, constants: Map<number, number>): number | null {
  if (ea.kind === "pcindexed") {
    return (ea.pcBase + signExtend8(ea.extension & 0xff)) & ADDRESS_MASK;
  }
  if (ea.kind === "indexed") {
    const base = constants.get(ea.register);
    if (base === undefined) return null;
    return (base + signExtend8(ea.extension & 0xff)) & ADDRESS_MASK;
  }
  return null;
}

function jumpTableEntrySize(ea: M68kIrEa): 2 | 4 | null {
  if (ea.kind !== "indexed" && ea.kind !== "pcindexed") return null;
  return (ea.extension & 0x0800) !== 0 ? 4 : 2;
}

function resolveIndirectTargetViaConstant(ea: M68kIrEa, constants: Map<number, number>): number | null {
  switch (ea.kind) {
    case "ind":
      return constants.get(ea.register) ?? null;
    case "disp": {
      const base = constants.get(ea.register);
      return base === undefined ? null : (base + ea.displacement) & ADDRESS_MASK;
    }
    case "postinc":
      return constants.get(ea.register) ?? null;
    case "predec": {
      const base = constants.get(ea.register);
      return base === undefined ? null : (base - 4) & ADDRESS_MASK;
    }
    default:
      return null;
  }
}

interface RamProbeResult {
  ram: Uint8Array;
  executedRamAddresses: number[];
  truncated: boolean;
}

function probeRamCodeByEmulation(rom: Uint8Array, options: M68kLinkRamProbeOptions): RamProbeResult | null {
  const maxSteps = options.maxSteps ?? DEFAULT_LINK_RAM_PROBE_STEPS;
  const result = runM68kEmulator(rom, {
    maxSteps,
    ...(options.maxCycles !== undefined ? { maxCycles: options.maxCycles } : {}),
    ...(options.maxFrames !== undefined ? { maxFrames: options.maxFrames } : {}),
    traceLimit: 0,
    maxRecordedWrites: 0,
    hardwareTrace: { maxCoverageAddresses: 100_000 },
  });
  const trace = result.hardwareTrace;
  if (!trace) return null;
  const snapshot =
    trace.ramSnapshots.find((item) => item.label === "final") ?? trace.ramSnapshots[trace.ramSnapshots.length - 1];
  let ram: Uint8Array = new Uint8Array(RAM_SIZE);
  if (snapshot?.ramBase64) {
    const decoded = decodeBase64(snapshot.ramBase64);
    if (decoded && decoded.length === RAM_SIZE) ram = decoded;
  }
  const executedRamAddresses = trace.codeCoverage.available
    ? sortedUnique(
        trace.codeCoverage.entries
          .map((entry) => entry.address & ADDRESS_MASK)
          .filter((address) => address >= RAM_START && address <= ADDRESS_MASK),
      )
    : [];
  return { ram, executedRamAddresses, truncated: trace.codeCoverage.truncated };
}

// ---------------------------------------------------------------------------
// Линковка
// ---------------------------------------------------------------------------

interface SeedInfo {
  sources: Set<M68kLinkedEntrySource>;
  vectorIndices: Set<number>;
  hard: boolean;
}

interface BuiltJumpTable extends M68kLinkedJumpTable {}

interface BuiltIndirectSite extends M68kLinkedIndirectSite {}

interface DataRefCandidate {
  instructionAddress: number;
  address: number;
  kind: "abs" | "pcrel";
}

interface DataSegmentBuild {
  startAddress: number;
  endAddress: number;
  kinds: Set<"jump-table" | "referenced-data">;
  references: Map<string, M68kLinkedDataReference>;
}

interface BuiltFunction {
  entryAddress: number;
  region: M68kLinkedRegion;
  sources: Set<M68kLinkedEntrySource>;
  vectorIndices: Set<number>;
  instructions: M68kIrInstruction[];
}

function functionId(entryAddress: number): string {
  return `function:0x${entryAddress.toString(16).padStart(6, "0")}`;
}

function functionName(entryAddress: number): string {
  return `sub_${entryAddress.toString(16).padStart(4, "0")}`;
}

class SeedHeap {
  private readonly values: number[] = [];

  push(value: number): void {
    this.values.push(value);
    let index = this.values.length - 1;
    while (index > 0) {
      const parent = (index - 1) >> 1;
      if (this.values[parent]! <= this.values[index]!) break;
      [this.values[parent], this.values[index]] = [this.values[index]!, this.values[parent]!];
      index = parent;
    }
  }

  pop(): number | undefined {
    if (this.values.length === 0) return undefined;
    const first = this.values[0]!;
    const last = this.values.pop()!;
    if (this.values.length > 0) {
      this.values[0] = last;
      let index = 0;
      for (;;) {
        const left = index * 2 + 1;
        const right = left + 1;
        let smallest = index;
        if (left < this.values.length && this.values[left]! < this.values[smallest]!) smallest = left;
        if (right < this.values.length && this.values[right]! < this.values[smallest]!) smallest = right;
        if (smallest === index) break;
        [this.values[smallest], this.values[index]] = [this.values[index]!, this.values[smallest]!];
        index = smallest;
      }
    }
    return first;
  }
}

/**
 * Связывает всю программу M68k из ROM: функции (ROM и RAM), код-регионы, jump-таблицы,
 * косвенные вызовы с границами и статические сегменты данных.
 */
export function linkM68kProgram(rom: Uint8Array, options: M68kLinkProgramOptions = {}): M68kLinkedProgram {
  if (!(rom instanceof Uint8Array)) throw new M68kLinkerError("rom must be a Uint8Array");
  if (rom.length < 8) throw new M68kLinkerError("ROM is too small (need at least 8 bytes for reset vectors)");
  if (rom.length > ROM_LIMIT) {
    throw new M68kLinkerError(`ROM is too large (${rom.length} bytes; max ${ROM_LIMIT} for 24-bit address space)`);
  }
  const maxFunctions = options.maxFunctions ?? DEFAULT_LINK_MAX_FUNCTIONS;
  if (!Number.isInteger(maxFunctions) || maxFunctions < 1 || maxFunctions > MAX_LINK_FUNCTIONS) {
    throw new M68kLinkerError(`maxFunctions must be an integer in 1..${MAX_LINK_FUNCTIONS}`);
  }
  const maxInstructions = options.maxInstructions ?? DEFAULT_LINK_MAX_INSTRUCTIONS;
  if (!Number.isInteger(maxInstructions) || maxInstructions < 1 || maxInstructions > MAX_LINK_INSTRUCTIONS) {
    throw new M68kLinkerError(`maxInstructions must be an integer in 1..${MAX_LINK_INSTRUCTIONS}`);
  }
  const maxJumpTableEntries = options.maxJumpTableEntries ?? DEFAULT_LINK_MAX_JUMP_TABLE_ENTRIES;
  if (
    !Number.isInteger(maxJumpTableEntries) ||
    maxJumpTableEntries < 1 ||
    maxJumpTableEntries > MAX_LINK_JUMP_TABLE_ENTRIES
  ) {
    throw new M68kLinkerError(`maxJumpTableEntries must be an integer in 1..${MAX_LINK_JUMP_TABLE_ENTRIES}`);
  }
  if (options.extraEntryPoints !== undefined && !Array.isArray(options.extraEntryPoints)) {
    throw new M68kLinkerError("extraEntryPoints must be an array of addresses");
  }
  const discoverOption = options.discoverRamCode ?? true;
  if (typeof discoverOption !== "boolean" && (typeof discoverOption !== "object" || discoverOption === null)) {
    throw new M68kLinkerError("discoverRamCode must be a boolean or an options object");
  }
  const probeOptions: M68kLinkRamProbeOptions = typeof discoverOption === "object" ? discoverOption : {};
  if (probeOptions.maxSteps !== undefined) {
    if (
      !Number.isInteger(probeOptions.maxSteps) ||
      probeOptions.maxSteps < 1 ||
      probeOptions.maxSteps > MAX_LINK_RAM_PROBE_STEPS
    ) {
      throw new M68kLinkerError(`discoverRamCode.maxSteps must be an integer in 1..${MAX_LINK_RAM_PROBE_STEPS}`);
    }
  }
  if (probeOptions.maxCycles !== undefined && (!Number.isInteger(probeOptions.maxCycles) || probeOptions.maxCycles < 1)) {
    throw new M68kLinkerError("discoverRamCode.maxCycles must be a positive integer");
  }
  if (probeOptions.maxFrames !== undefined && (!Number.isInteger(probeOptions.maxFrames) || probeOptions.maxFrames < 1)) {
    throw new M68kLinkerError("discoverRamCode.maxFrames must be a positive integer");
  }

  const warnings: string[] = [];
  const warnOnceKeys = new Set<string>();
  let omittedWarnings = 0;
  const addWarning = (message: string): void => {
    if (warnings.length < MAX_LINKED_PROGRAM_WARNINGS - 1) warnings.push(message);
    else omittedWarnings++;
  };
  const warnOnce = (key: string, message: string): void => {
    if (warnOnceKeys.has(key)) return;
    warnOnceKeys.add(key);
    addWarning(message);
  };

  // --- RAM-образ: детерминированный прогон эмулятора + явные оверлеи ---
  const ramImage = new Uint8Array(RAM_SIZE);
  const softSeeds: number[] = [];
  let ramMode: M68kLinkedRamCodeMode = "none";
  if (discoverOption !== false) {
    let probe: RamProbeResult | null = null;
    try {
      probe = probeRamCodeByEmulation(rom, probeOptions);
    } catch (error) {
      addWarning(`RAM code discovery failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (probe) {
      ramMode = "emulate";
      ramImage.set(probe.ram);
      softSeeds.push(...probe.executedRamAddresses);
      if (probe.truncated) addWarning("RAM code discovery coverage was truncated (maxCoverageAddresses=100000)");
    }
  }
  const overlays = options.ramOverlays ?? [];
  if (!Array.isArray(overlays)) throw new M68kLinkerError("ramOverlays must be an array");
  if (overlays.length > 0) {
    if (ramMode === "emulate") ramMode = "emulate+overlays";
    else ramMode = "overlays";
  }
  for (let index = 0; index < overlays.length; index++) {
    const overlay = overlays[index]!;
    const label = `ramOverlays[${index}]`;
    if (typeof overlay !== "object" || overlay === null) throw new M68kLinkerError(`${label} must be an object`);
    if (!(overlay.bytes instanceof Uint8Array)) throw new M68kLinkerError(`${label}.bytes must be a Uint8Array`);
    if (overlay.bytes.length < 2 || overlay.bytes.length % 2 !== 0) {
      throw new M68kLinkerError(`${label}.bytes must have an even length >= 2`);
    }
    if ((((overlay.bytes[0] ?? 0) << 8) | (overlay.bytes[1] ?? 0)) === 0) {
      throw new M68kLinkerError(`${label}.bytes must start with a non-zero instruction word`);
    }
    if (
      !Number.isInteger(overlay.address) ||
      overlay.address < RAM_START ||
      overlay.address > ADDRESS_MASK ||
      (overlay.address & 1) !== 0
    ) {
      throw new M68kLinkerError(`${label}.address must be an even address in 0xFF0000..0xFFFFFF`);
    }
    const offset = overlay.address - RAM_START;
    if (offset + overlay.bytes.length > RAM_SIZE) {
      throw new M68kLinkerError(`${label}.bytes escape work RAM at ${hex(overlay.address)}`);
    }
    ramImage.set(overlay.bytes, offset);
  }

  const ramActive = ramMode !== "none";
  const readByte: M68kIrByteReader = (rawAddress) => {
    if (!Number.isInteger(rawAddress) || rawAddress < 0 || rawAddress > ADDRESS_MASK) return undefined;
    if (rawAddress < rom.length && rawAddress < RAM_START) return rom[rawAddress];
    if (rawAddress >= RAM_START && ramActive) return ramImage[rawAddress - RAM_START]!;
    return undefined;
  };
  const isCodeAddress = (rawAddress: number): boolean => {
    if (!Number.isInteger(rawAddress) || rawAddress < 0 || rawAddress > ADDRESS_MASK) return false;
    const address = rawAddress & ADDRESS_MASK;
    if ((address & 1) !== 0) return false;
    if (address >= CODE_START_MIN && address < rom.length) return true;
    if (address >= RAM_START) {
      if (!ramActive) return false;
      const offset = address - RAM_START;
      const word = ((ramImage[offset] ?? 0) << 8) | (ramImage[offset + 1] ?? 0);
      return (word & 0xffff) !== 0;
    }
    return false;
  };

  // --- Семена: reset, векторы, явные точки входа, RAM ---
  const seeds = new Map<number, SeedInfo>();
  const heap = new SeedHeap();
  const pushSeed = (rawAddress: number, source: M68kLinkedEntrySource, vectorIndex?: number): boolean => {
    if (!Number.isInteger(rawAddress)) return false;
    const address = rawAddress & ADDRESS_MASK;
    if ((address & 1) !== 0 || !isCodeAddress(address)) return false;
    let info = seeds.get(address);
    if (!info) {
      info = { sources: new Set(), vectorIndices: new Set(), hard: false };
      seeds.set(address, info);
      heap.push(address);
    }
    info.sources.add(source);
    if (vectorIndex !== undefined) info.vectorIndices.add(vectorIndex);
    if (source !== "ram-trace") info.hard = true;
    return true;
  };

  const resetRaw = readU32(readByte, 4) ?? 0;
  if (
    options.entryAddress !== undefined &&
    (!Number.isInteger(options.entryAddress) || options.entryAddress < 0 || options.entryAddress > 0xffffffff)
  ) {
    throw new M68kLinkerError("entryAddress must be an integer in 0..0xFFFFFFFF");
  }
  const entryAddress =
    options.entryAddress !== undefined ? options.entryAddress & ADDRESS_MASK : resetRaw & ADDRESS_MASK;
  if ((entryAddress & 1) !== 0 || !isCodeAddress(entryAddress)) {
    throw new M68kLinkerError(
      `entry address ${hex(entryAddress)} is not a valid even code address in the loaded image`,
    );
  }
  pushSeed(entryAddress, "reset");
  if (options.entryAddress === undefined || (resetRaw & ADDRESS_MASK) === entryAddress) {
    seeds.get(entryAddress)?.vectorIndices.add(1);
  }

  const sspRaw = readU32(readByte, 0) ?? 0;
  const initialSsp = (sspRaw & ADDRESS_MASK) >= RAM_START ? sspRaw & ADDRESS_MASK : 0xfffffc;

  const vectors: M68kLinkedVector[] = [];
  for (let index = 0; index < M68K_VECTOR_NAMES.length; index++) {
    const name = M68K_VECTOR_NAMES[index] ?? `vector${index}`;
    const raw = index === 0 ? sspRaw : index === 1 ? resetRaw : readU32(readByte, index * 4) ?? 0;
    const address = raw & ADDRESS_MASK;
    let isCodeTarget = false;
    if (index !== 0 && isCodeAddress(address)) {
      const word = readU16(readByte, address);
      if (word !== null && word !== 0) {
        const decoded = decodeM68kIrInstruction(readByte, address);
        if (decoded.instruction.kind !== "unsupported") {
          isCodeTarget = true;
          if (index === 1) {
            if (options.includeVectors !== false || address === entryAddress) pushSeed(address, "vector", 1);
          } else if (options.includeVectors !== false) {
            pushSeed(address, "vector", index);
          }
        }
      }
    }
    vectors.push({ index, name, address, isCodeTarget });
  }

  for (const entry of options.extraEntryPoints ?? []) {
    if (!Number.isInteger(entry) || entry < 0 || entry > 0xffffffff) {
      throw new M68kLinkerError(`extra entry point ${String(entry)} is not a valid address`);
    }
    if (!pushSeed(entry, "entry")) {
      throw new M68kLinkerError(`extra entry point ${hex(entry)} is not a valid even code address`);
    }
  }

  // RAM soft-seeds из прогона: регистрируются без блокировки обхода (hard=false).
  for (const address of softSeeds) {
    pushSeed(address, "ram-trace");
  }
  for (const overlay of overlays) {
    pushSeed(overlay.address, "ram-overlay");
  }

  // --- Обход и декодирование ---
  const functions: BuiltFunction[] = [];
  const owner = new Map<number, number>();
  const decodedByAddress = new Map<number, M68kIrInstruction>();
  const jumpTables: BuiltJumpTable[] = [];
  const jumpTableKeys = new Set<string>();
  const indirectSites: BuiltIndirectSite[] = [];
  const processedSeeds = new Set<number>();
  const dataRefCandidates: DataRefCandidate[] = [];
  const pointerCandidates = new Set<number>();
  const explicitPointerCandidates = new Set<number>();
  // LEA label(pc|abs),aN — адрес функции-хелпера в регистре, который вызывается
  // косвенно (`JSR (aN)`) в другой функции. Кандидат принимается, только если
  // регистр действительно встречается как цель косвенного JMP/JSR, чтобы не
  // сеять данные из обычных LEA-ссылок на таблицы.
  const indirectCallRegisters = new Set<number>();
  const leaPointerCandidates = new Map<number, Set<number>>();
  const testedPointerCandidates = new Set<number>();
  // Кандидат в код из LEA label,aN (или того же регистра со смещением ADDA/SUBA #imm,aN):
  // регистр копится в leaPointerCandidates и продвигается в pointerCandidates, как только
  // он становится целью косвенного JMP/JSR (в т.ч. из другой функции).
  const recordIndirectPointerCandidate = (reg: number, value: number): void => {
    const candidate = value & ADDRESS_MASK;
    let pending = leaPointerCandidates.get(reg);
    if (!pending) {
      pending = new Set<number>();
      leaPointerCandidates.set(reg, pending);
    }
    pending.add(candidate);
    if (indirectCallRegisters.has(reg)) pointerCandidates.add(candidate);
  };
  const scannedPointerTables = new Set<number>();
  const decodedEndKinds = new Map<number, string>();
  const unconditionalBranchEnds = new Set<number>();
  let totalInstructions = 0;
  let limitReached = false;

  const isHardEntry = (address: number): boolean => seeds.get(address)?.hard === true;

  const isInsideDecodedGlobal = (address: number): boolean => {
    if (decodedByAddress.has(address)) return true;
    for (let back = 2; back <= MAX_BYTE_LENGTH; back += 2) {
      const previous = decodedByAddress.get((address - back) & ADDRESS_MASK);
      if (previous && previous.address + previous.byteLength > address) return true;
    }
    return false;
  };

  const hasCodeBoundaryBefore = (address: number): boolean => {
    const prevWord = readU16(readByte, (address - 2) & ADDRESS_MASK);
    if (prevWord === 0x4e75 || prevWord === 0x4e73 || prevWord === 0x4e77) return true;
    const kind = decodedEndKinds.get(address);
    if (kind === "rts" || kind === "rte" || kind === "rtr" || kind === "jump") return true;
    return unconditionalBranchEnds.has(address);
  };

  /**
   * Этап 12.6: адрес, сохранённый в память как указатель на код, считается точкой входа,
   * только если он лежит в ROM, не разобран, стоит на границе кода (после RTS/RTE/RTR/JMP)
   * и линейный проход по инструкциям без unsupported/исключений доходит до терминатора.
   */
  const isPlausiblePointerCode = (address: number, requireBoundary = true): boolean => {
    if (!Number.isInteger(address) || (address & 1) !== 0) return false;
    if (address < CODE_START_MIN || address >= ROM_LIMIT || address >= rom.length) return false;
    if (owner.has(address) || isInsideDecodedGlobal(address)) return false;
    if (requireBoundary && !hasCodeBoundaryBefore(address)) return false;
    let cursor = address;
    for (let step = 0; step < 128; step++) {
      if (cursor < CODE_START_MIN || cursor >= rom.length || (cursor & 1) !== 0) return false;
      if (decodedByAddress.has(cursor)) return false;
      const decoded = decodeM68kIrInstruction(readByte, cursor);
      const kind = decoded.instruction.kind;
      if (kind === "unsupported" || kind === "illegal" || kind === "exception") {
        return false;
      }
      if (kind === "rts" || kind === "rte" || kind === "rtr" || kind === "stop" || kind === "trap") {
        return true;
      }
      if (kind === "branch" && decoded.instruction.condition === 0) return true;
      if (kind === "jump" && !decoded.instruction.isCall) return true;
      cursor = (cursor + decoded.instruction.byteLength) & ADDRESS_MASK;
    }
    return false;
  };

  const seedPointerCandidates = (): boolean => {
    let added = false;
    const pending = [...pointerCandidates]
      .filter((candidate) => !testedPointerCandidates.has(candidate))
      .sort((a, b) => a - b);
    for (const candidate of pending) {
      testedPointerCandidates.add(candidate);
      if (owner.has(candidate) || processedSeeds.has(candidate)) continue;
      // Явно сохранённый указатель (MOVE.L #func,<mem>) без границы кода перед целью
      // принимаем только для 4-байтово выровненного адреса (данные/выравнивание перед функцией).
      const requireBoundary = !(explicitPointerCandidates.has(candidate) && (candidate & 3) === 0);
      if (!isPlausiblePointerCode(candidate, requireBoundary)) continue;
      if (functions.length >= maxFunctions || totalInstructions >= maxInstructions) break;
      if (pushSeed(candidate, "pointer")) added = true;
    }
    return added;
  };

  while (true) {
    const seedAddress = heap.pop();
    if (seedAddress === undefined) {
      if (seedPointerCandidates()) continue;
      break;
    }
    if (processedSeeds.has(seedAddress)) continue;
    processedSeeds.add(seedAddress);
    const seed = seeds.get(seedAddress);
    if (!seed) continue;
    if (owner.has(seedAddress)) {
      const existing = functions[owner.get(seedAddress)!]!;
      if (existing.entryAddress === seedAddress) {
        for (const source of seed.sources) existing.sources.add(source);
        for (const vectorIndex of seed.vectorIndices) existing.vectorIndices.add(vectorIndex);
      } else if (seed.hard && (seed.sources.has("call") || seed.sources.has("jump") || seed.sources.has("entry"))) {
        warnOnce(
          `inside:${seedAddress}`,
          `entry seed at ${hex(seedAddress)} points inside function ${hex(existing.entryAddress)}`,
        );
      }
      continue;
    }
    if (functions.length >= maxFunctions) {
      if (!limitReached) {
        limitReached = true;
        addWarning(`function limit reached (maxFunctions=${maxFunctions}); traversal truncated`);
      }
      break;
    }

    const fn: BuiltFunction = {
      entryAddress: seedAddress,
      region: seedAddress >= RAM_START ? "ram" : "rom",
      sources: new Set(seed.sources),
      vectorIndices: new Set(seed.vectorIndices),
      instructions: [],
    };
    const fnIndex = functions.length;
    functions.push(fn);

    interface PendingBlock {
      address: number;
      constants: Map<number, number>;
      targets: Map<number, number[]>;
    }
    const queue: PendingBlock[] = [{ address: seedAddress, constants: new Map(), targets: new Map() }];
    const queuedInFn = new Set<number>([seedAddress]);
    let queueHead = 0;

    const enqueue = (
      rawTarget: number,
      constants: Map<number, number>,
      targets: Map<number, number[]>,
    ): void => {
      if (!Number.isInteger(rawTarget)) return;
      const target = rawTarget & ADDRESS_MASK;
      if ((target & 1) !== 0 || !isCodeAddress(target)) {
        warnOnce(`target:${target}`, `target ${hex(target)} is outside the loaded code image`);
        return;
      }
      if (queuedInFn.has(target)) return;
      queuedInFn.add(target);
      queue.push({ address: target, constants, targets });
    };

    const resolveTableForEa = (
      ea: M68kIrEa,
      constants: Map<number, number>,
      entrySize: 2 | 4,
    ): ExtractedJumpTable | null => {
      if (ea.kind !== "indexed" && ea.kind !== "pcindexed") return null;
      const tableAddress = jumpTableAddressForEa(ea, constants);
      if (tableAddress === null) return null;
      // Signed16-смещения отсчитываются от адреса таблицы (эффективный адрес
      // индексированного pc-relative/регистрового EA уже совпадает с таблицей).
      const relativeBases = entrySize === 2 ? [tableAddress] : [];
      return extractJumpTable(
        readByte,
        isCodeAddress,
        tableAddress,
        entrySize,
        maxJumpTableEntries,
        relativeBases,
      );
    };

    const isInsideDecodedInstruction = (address: number): boolean => {
      for (let back = 2; back <= MAX_BYTE_LENGTH; back += 2) {
        const previous = decodedByAddress.get((address - back) & ADDRESS_MASK);
        if (previous && previous.address + previous.byteLength > address) return true;
      }
      return false;
    };

    const spanCoversDecodedInstruction = (inst: M68kIrInstruction): boolean => {
      for (let offset = 2; offset < inst.byteLength; offset += 2) {
        if (decodedByAddress.has((inst.address + offset) & ADDRESS_MASK)) return true;
      }
      return false;
    };

    const functionLoop: boolean = (() => {
      while (queueHead < queue.length) {
        const block = queue[queueHead++]!;
        const address = block.address;
        if (owner.has(address)) continue;
        if (address !== fn.entryAddress && isHardEntry(address)) continue;
        if (totalInstructions >= maxInstructions) {
          if (!limitReached) {
            limitReached = true;
            addWarning(`instruction limit reached (maxInstructions=${maxInstructions}); traversal truncated`);
          }
          return false;
        }

        if (isInsideDecodedInstruction(address)) {
          warnOnce(
            `overlap:${address}`,
            `address ${hex(address)} points inside an already decoded instruction; skipped`,
          );
          continue;
        }

        const decoded = decodeM68kIrInstruction(readByte, address);
        if (decoded.warning) addWarning(decoded.warning);
        const inst = decoded.instruction;
        if (spanCoversDecodedInstruction(inst)) {
          warnOnce(
            `overlap:${address}`,
            `instruction at ${hex(address)} overlaps already decoded code; skipped`,
          );
          continue;
        }
        owner.set(address, fnIndex);
        decodedByAddress.set(address, inst);
        decodedEndKinds.set((inst.address + inst.byteLength) >>> 0, inst.kind);
        fn.instructions.push(inst);
        totalInstructions++;

        // Этап 12.6: указатель на код, сохраняемый в память (LEA sub, aN + MOVE.L aN, abs).
        const storedPointer = storedCodePointerValue(inst, block.constants);
        if (storedPointer !== null) {
          const candidate = storedPointer & ADDRESS_MASK;
          pointerCandidates.add(candidate);
          // Явная запись адреса (MOVE.L #func, <mem> / LEA func + MOVE.L aN,<mem>) —
          // сильное свидетельство указателя на функцию: граница кода перед целью не обязательна.
          explicitPointerCandidates.add(candidate);
        }
        // PEA #addr / PEA label(pc) часто пушит адрес возврата для tail-jump трюка
        // (pea ret(pc); ...; jmp helper), поэтому адрес — кандидат в код.
        if (inst.kind === "pea") {
          const peaTarget = staticEaAddress(inst.src);
          if (peaTarget !== null) pointerCandidates.add(peaTarget & ADDRESS_MASK);
        }
        // LEA label(pc),aN — адрес функции-хелпера, вызываемой позже через JSR (aN)
        // (например, диспетчер 0x78d0 загружает a5 и вызывает 0x771c/0x7774/0x7820/0x7878).
        if (inst.kind === "lea") {
          const leaTarget = staticEaAddress(inst.src);
          if (leaTarget !== null) {
            recordIndirectPointerCandidate(inst.areg, leaTarget);
          }
        }
        // ADDA/SUBA #imm,aN поверх LEA label,aN (например, Kosinski: LEA $1502,a3;
        // ADDA.W #$A,a3; ...; JMP (a3)) — смещённый адрес тоже кандидат в код.
        if (inst.kind === "addressAlu" && inst.src.kind === "imm" && inst.operation !== "cmp") {
          const baseValues = leaPointerCandidates.get(inst.areg);
          if (baseValues && baseValues.size > 0) {
            const delta = inst.operation === "add" ? inst.src.value : -inst.src.value;
            const shifted: number[] = [];
            for (const base of baseValues) {
              const next = (base + delta) & ADDRESS_MASK;
              if (!baseValues.has(next)) shifted.push(next);
            }
            for (const next of shifted) recordIndirectPointerCandidate(inst.areg, next);
          }
        }
        if (inst.kind === "jump" && typeof (inst.target as { register?: unknown }).register === "number") {
          const reg = (inst.target as { register: number }).register;
          if (Number.isInteger(reg) && reg >= 0 && reg < 8) {
            indirectCallRegisters.add(reg);
            const pending = leaPointerCandidates.get(reg);
            if (pending) {
              for (const candidate of pending) pointerCandidates.add(candidate);
            }
          }
        }

        // Статические ссылки на данные (будут отфильтрованы по кодовым диапазонам).
        for (const ea of instructionEas(inst)) {
          const target = staticEaAddress(ea);
          if (target !== null) {
            dataRefCandidates.push({
              instructionAddress: address,
              address: target,
              kind: eaIsPcRelative(ea) ? "pcrel" : "abs",
            });
            // Таблицы 32-битных указателей на функции (LEA table,a0 + (a0,Dn.w)):
            // читаем подряд идущие «похожие на адрес ROM» long-слова как кандидатов в код;
            // окончательно их отфильтрует isPlausiblePointerCode.
            if (!scannedPointerTables.has(target) && target < rom.length) {
              scannedPointerTables.add(target);
              for (let entryIndex = 0; entryIndex < 64; entryIndex++) {
                const entryAddress = (target + entryIndex * 4) & ADDRESS_MASK;
                if (entryAddress + 3 >= rom.length) break;
                const value = readU32(readByte, entryAddress);
                if (value === null) break;
                const candidate = value & ADDRESS_MASK;
                if ((candidate & 1) !== 0 || candidate < CODE_START_MIN || candidate >= ROM_LIMIT || candidate >= rom.length) {
                  break;
                }
                pointerCandidates.add(candidate);
              }
            }
          }
        }

        // Jump-таблицы: переход по индексированному EA или загрузка указателя из таблицы в A-регистр.
        const resolvedTables: Array<{ ea: M68kIrEa; table: ExtractedJumpTable }> = [];
        const inlineBranchTargets = new Map<M68kIrEa, number[]>();
        for (const ea of instructionEas(inst)) {
          if (ea.kind !== "indexed" && ea.kind !== "pcindexed") continue;
          const isJumpTarget = inst.kind === "jump" && inst.target === ea;
          const isPointerLoadToAreg =
            inst.kind === "move" && inst.moveAddress && inst.dst.kind === "areg" && inst.src === ea;
          if (!isJumpTarget && !isPointerLoadToAreg) continue;
          if (isJumpTarget) {
            const tableAddress = jumpTableAddressForEa(ea, block.constants);
            const slots =
              tableAddress !== null
                ? extractInlineBranchSlots(readByte, isCodeAddress, tableAddress, maxJumpTableEntries)
                : [];
            if (slots.length > 0) {
              inlineBranchTargets.set(ea, slots);
              continue;
            }
          }
          const entrySize = isJumpTarget ? jumpTableEntrySize(ea) : inst.size === 4 ? 4 : 2;
          if (entrySize === null) continue;
          const table = resolveTableForEa(ea, block.constants, entrySize);
          if (table) resolvedTables.push({ ea, table });
        }
        for (const item of resolvedTables) {
          recordJumpTable(item.table, address);
          for (const target of item.table.targets) pushSeed(target, "jump-table");
        }

        const nextConstants = applyConstants(inst, block.constants);
        const nextTargets = new Map(block.targets);
        for (const reg of regsWrittenByInstruction(inst)) nextTargets.delete(reg);
        if (inst.kind === "move" && inst.moveAddress && inst.dst.kind === "areg") {
          const tableEntry = resolvedTables.find((item) => item.ea === inst.src);
          if (tableEntry) {
            nextConstants.delete(inst.dst.register);
            nextTargets.set(inst.dst.register, [...tableEntry.table.targets]);
          }
        }
        const fallthrough = (): void => enqueue(inst.nextAddress, nextConstants, nextTargets);

        if (inst.kind === "branch") {
          if (inst.condition === 0 && inst.nextAddress !== undefined) {
            unconditionalBranchEnds.add(inst.nextAddress);
          }
          if (inst.condition === 1) {
            // BSR: вызов функции + продолжение после возврата.
            pushSeed(inst.target, "call");
            fallthrough();
          } else if (inst.condition === 0) {
            enqueue(inst.target, nextConstants, nextTargets);
          } else {
            enqueue(inst.target, nextConstants, nextTargets);
            fallthrough();
          }
          continue;
        }
        if (inst.kind === "dbcc") {
          enqueue(inst.target, nextConstants, nextTargets);
          fallthrough();
          continue;
        }
        if (inst.kind === "jump") {
          const staticTarget = resolveIrStaticJumpTarget(inst);
          if (staticTarget !== null) {
            if (inst.isCall) {
              if (!pushSeed(staticTarget, "call")) {
                warnOnce(`target:${staticTarget}`, `call target ${hex(staticTarget)} is outside the loaded code image`);
              }
              fallthrough();
            } else if (!pushSeed(staticTarget, "jump")) {
              warnOnce(`target:${staticTarget}`, `jump target ${hex(staticTarget)} is outside the loaded code image`);
            }
            continue;
          }

          // Inline-цепочка BRA.W/BRA.S: цель перехода — сам слот (код перехода),
          // адреса слотов — в target-set, каждый слот становится точкой входа.
          const inlineTargets = inlineBranchTargets.get(inst.target);
          if (inlineTargets) {
            const targets = sortedUnique(inlineTargets);
            indirectSites.push({
              instructionAddress: address,
              mnemonic: inst.isCall ? "jsr" : "jmp",
              isCall: inst.isCall,
              check: "target-set",
              bounds: [],
              resolvedTargets: targets,
            });
            for (const target of targets) pushSeed(target, "jump-table");
            if (inst.isCall) fallthrough();
            continue;
          }

          // Косвенный JMP/JSR: прямая jump-таблица, таблица в регистре или константный адрес.
          const targetTable = resolvedTables.find((item) => item.ea === inst.target)?.table ?? null;
          if (targetTable) {
            indirectSites.push({
              instructionAddress: address,
              mnemonic: inst.isCall ? "jsr" : "jmp",
              isCall: inst.isCall,
              check: "target-set",
              bounds: [],
              resolvedTargets: sortedUnique(targetTable.targets),
            });
            for (const target of targetTable.targets) pushSeed(target, "jump-table");
            if (inst.isCall) fallthrough();
            continue;
          }

          const targetEa = inst.target;
          const registerTargets =
            (targetEa.kind === "ind" || targetEa.kind === "disp") && block.targets.has(targetEa.register)
              ? block.targets.get(targetEa.register)!
              : null;
          if (registerTargets && registerTargets.length > 0) {
            const targets = sortedUnique(registerTargets);
            indirectSites.push({
              instructionAddress: address,
              mnemonic: inst.isCall ? "jsr" : "jmp",
              isCall: inst.isCall,
              check: "target-set",
              bounds: [],
              resolvedTargets: targets,
            });
            for (const target of targets) pushSeed(target, "jump-table");
            if (inst.isCall) fallthrough();
            continue;
          }

          const constantTarget = resolveIndirectTargetViaConstant(targetEa, block.constants);
          if (constantTarget !== null) {
            indirectSites.push({
              instructionAddress: address,
              mnemonic: inst.isCall ? "jsr" : "jmp",
              isCall: inst.isCall,
              check: "code-bounds",
              bounds: [],
              resolvedTargets: [constantTarget],
            });
            if (isCodeAddress(constantTarget)) {
              pushSeed(constantTarget, inst.isCall ? "call" : "jump");
            } else {
              warnOnce(
                `target:${constantTarget}`,
                `indirect target ${hex(constantTarget)} is outside the loaded code image`,
              );
            }
            if (inst.isCall) fallthrough();
            continue;
          }

          // Неразрешённый косвенный переход: в рантайме проверяется попадание в codeRegions.
          indirectSites.push({
            instructionAddress: address,
            mnemonic: inst.isCall ? "jsr" : "jmp",
            isCall: inst.isCall,
            check: "code-bounds",
            bounds: [],
            resolvedTargets: [],
          });
          if (inst.isCall) fallthrough();
          continue;
        }
        if (inst.kind === "stop" || inst.kind === "trap" || inst.kind === "illegal" || inst.kind === "exception") {
          // STOP возвращается по прерыванию с адреса следующей инструкции (11.3).
          // TRAP/ILLEGAL/LINE-A/F: обработчик исключения возвращает управление по RTE на следующую
          // инструкцию (TRAP) либо после сдвига PC обработчиком (ILLEGAL/LINE-A/F, 11.4).
          fallthrough();
          continue;
        }
        if (
          inst.kind === "rts" ||
          inst.kind === "rte" ||
          inst.kind === "rtr" ||
          inst.kind === "unsupported"
        ) {
          continue;
        }
        fallthrough();
      }
      return true;
    })();
    if (fn.instructions.length === 0) {
      // Все цели функции оказались перекрытиями/вне кода или лимит исчерпан до старта — пустую функцию не оставляем.
      functions.pop();
    }
    if (!functionLoop) break;
  }

  function recordJumpTable(table: ExtractedJumpTable, instructionAddress: number): void {
    const key = `${table.tableAddress}:${table.entrySize}:${table.relativeBase ?? "abs"}`;
    if (jumpTableKeys.has(key)) return;
    jumpTableKeys.add(key);
    const lastEntry = table.entries[table.entries.length - 1];
    jumpTables.push({
      instructionAddress,
      tableAddress: table.tableAddress,
      entrySize: table.entrySize,
      interpretation: table.interpretation,
      relativeBase: table.relativeBase,
      // Число слотов таблицы, а не только разрешённых записей: ведущие/внутренние
      // нулевые слоты-заглушки входят в диапазон таблицы (данные/entryCount).
      entryCount: lastEntry ? lastEntry.index + 1 : table.entries.length,
      entries: table.entries,
      targets: table.targets,
    });
  }

  // --- Код-регионы и функции ---
  const instructionSpans = [...decodedByAddress.values()]
    .map((inst) => ({ start: inst.address, end: (inst.address + inst.byteLength) >>> 0 }))
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const codeRegions: M68kLinkedCodeRegion[] = [];
  for (const span of instructionSpans) {
    const region: M68kLinkedRegion = span.start >= RAM_START ? "ram" : "rom";
    const last = codeRegions[codeRegions.length - 1];
    if (last && last.region === region && span.start <= last.endAddress) {
      last.endAddress = Math.max(last.endAddress, span.end);
    } else {
      codeRegions.push({ startAddress: span.start, endAddress: span.end, region });
    }
  }

  const linkedFunctions: M68kLinkedFunction[] = functions
    .map((fn) => {
      const instructions = [...fn.instructions].sort((a, b) => a.address - b.address);
      const endAddress = instructions.reduce((max, inst) => Math.max(max, inst.nextAddress), fn.entryAddress);
      return {
        id: functionId(fn.entryAddress),
        name: functionName(fn.entryAddress),
        entryAddress: fn.entryAddress,
        region: fn.region,
        sources: [...fn.sources].sort() as M68kLinkedEntrySource[],
        vectorIndices: [...fn.vectorIndices].sort((a, b) => a - b),
        endAddress,
        instructionCount: instructions.length,
        instructionHash: computeLinkedInstructionHash(instructions),
        instructions,
      };
    })
    .sort((a, b) => a.entryAddress - b.entryAddress);

  // --- Косвенные вызовы: границы и сортировка ---
  const bounds = codeRegions.map((region) => ({
    startAddress: region.startAddress,
    endAddress: region.endAddress,
  }));
  const linkedIndirectSites: M68kLinkedIndirectSite[] = indirectSites
    .map((site) => ({
      instructionAddress: site.instructionAddress,
      mnemonic: site.mnemonic,
      isCall: site.isCall,
      check: site.check,
      bounds: site.bounds.length > 0 ? site.bounds : bounds,
      resolvedTargets: sortedUnique(site.resolvedTargets),
    }))
    .sort((a, b) => a.instructionAddress - b.instructionAddress);

  // --- Сегменты данных (ROM): jump-таблицы и статические ссылки ---
  const isInCode = (address: number): boolean =>
    codeRegions.some((region) => address >= region.startAddress && address < region.endAddress);
  const segmentBuilds = new Map<string, DataSegmentBuild>();
  const addSegmentInterval = (
    startAddress: number,
    endAddress: number,
    kind: "jump-table" | "referenced-data",
    reference: M68kLinkedDataReference,
  ): void => {
    if (endAddress <= startAddress || startAddress < 0 || endAddress > ROM_LIMIT || endAddress > rom.length) return;
    let build: DataSegmentBuild | undefined;
    for (const candidate of segmentBuilds.values()) {
      if (startAddress <= candidate.endAddress && endAddress >= candidate.startAddress) {
        build = candidate;
        break;
      }
    }
    if (!build) {
      build = {
        startAddress,
        endAddress,
        kinds: new Set(),
        references: new Map(),
      };
      segmentBuilds.set(`${startAddress}:${endAddress}`, build);
    }
    build.startAddress = Math.min(build.startAddress, startAddress);
    build.endAddress = Math.max(build.endAddress, endAddress);
    build.kinds.add(kind);
    build.references.set(`${reference.instructionAddress}:${reference.kind}`, reference);
    segmentBuilds.delete(`${startAddress}:${endAddress}`);
    segmentBuilds.set(`${build.startAddress}:${build.endAddress}`, build);
  };

  for (const table of jumpTables) {
    if (table.tableAddress < CODE_START_MIN || table.tableAddress >= ROM_LIMIT) continue;
    const length = table.entryCount * table.entrySize;
    addSegmentInterval(table.tableAddress, Math.min(rom.length, table.tableAddress + length), "jump-table", {
      instructionAddress: table.instructionAddress,
      kind: "jump-table",
    });
  }
  const jumpTableRanges = jumpTables
    .map((table) => {
      const start = table.tableAddress;
      const end = Math.min(rom.length, start + table.entryCount * table.entrySize);
      return { start, end };
    })
    .filter((range) => range.end > range.start);
  for (const candidate of dataRefCandidates) {
    if (candidate.address < CODE_START_MIN || candidate.address >= rom.length || candidate.address >= ROM_LIMIT) continue;
    if (isInCode(candidate.address)) continue;
    const inst = decodedByAddress.get(candidate.instructionAddress);
    if (!inst) continue;
    const width = Math.max(1, Math.min(4, inst.size));
    const table = jumpTableRanges.find(
      (range) => candidate.address >= range.start && candidate.address < range.end,
    );
    if (table) {
      // Ссылка (например LEA) на саму jump-таблицу не делает сегмент mixed.
      addSegmentInterval(table.start, table.end, "jump-table", {
        instructionAddress: candidate.instructionAddress,
        kind: "jump-table",
      });
      continue;
    }
    const endAddress = Math.min(rom.length, candidate.address + width);
    addSegmentInterval(candidate.address, endAddress, "referenced-data", {
      instructionAddress: candidate.instructionAddress,
      kind: candidate.kind,
    });
  }

  // Слияние соприкасающихся/перекрывающихся сегментов данных.
  const sortedBuilds = [...new Set(segmentBuilds.values())].sort(
    (a, b) => a.startAddress - b.startAddress || a.endAddress - b.endAddress,
  );
  const mergedBuilds: DataSegmentBuild[] = [];
  for (const build of sortedBuilds) {
    const last = mergedBuilds[mergedBuilds.length - 1];
    if (last && build.startAddress <= last.endAddress) {
      last.endAddress = Math.max(last.endAddress, build.endAddress);
      for (const kind of build.kinds) last.kinds.add(kind);
      for (const [key, reference] of build.references) last.references.set(key, reference);
    } else {
      mergedBuilds.push({
        startAddress: build.startAddress,
        endAddress: build.endAddress,
        kinds: new Set(build.kinds),
        references: new Map(build.references),
      });
    }
  }
  const dataSegments: M68kLinkedDataSegment[] = mergedBuilds.map((build) => {
    const bytes = rom.slice(build.startAddress, build.endAddress);
    const kinds = build.kinds;
    const kind: M68kLinkedDataSegmentKind =
      kinds.size > 1 ? "mixed" : kinds.has("jump-table") ? "jump-table" : "referenced-data";
    const references = [...build.references.values()].sort(
      (a, b) => a.instructionAddress - b.instructionAddress || (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0),
    );
    return {
      startAddress: build.startAddress,
      endAddress: build.endAddress,
      kind,
      bytesBase64: encodeBase64(bytes),
      sha256: sha256Hex(bytes),
      references,
    };
  });

  const ramEntryAddresses = linkedFunctions
    .filter((fn) => fn.region === "ram")
    .map((fn) => fn.entryAddress)
    .sort((a, b) => a - b);

  const finalWarnings = warnings;
  if (omittedWarnings > 0) {
    finalWarnings.push(`... ${omittedWarnings} warning(s) omitted (limit ${MAX_LINKED_PROGRAM_WARNINGS})`);
  }

  const programDraft: Omit<M68kLinkedProgram, "contentHash"> = {
    schemaVersion: M68K_LINKED_PROGRAM_SCHEMA_VERSION,
    format: M68K_LINKED_PROGRAM_FORMAT,
    generator: M68K_LINKED_PROGRAM_GENERATOR,
    generatorVersion: M68K_LINKED_PROGRAM_GENERATOR_VERSION,
    rom: { size: rom.length, sha256: sha256Hex(rom) },
    entryAddress,
    initialSsp,
    vectors,
    codeRegions,
    functions: linkedFunctions,
    jumpTables: jumpTables
      .map((table) => ({
        ...table,
        targets: sortedUnique(table.targets),
      }))
      .sort((a, b) => a.instructionAddress - b.instructionAddress || a.tableAddress - b.tableAddress),
    indirectSites: linkedIndirectSites,
    dataSegments,
    ramCode: { mode: ramMode, entryAddresses: ramEntryAddresses },
    warnings: finalWarnings,
  };
  const program: M68kLinkedProgram = {
    ...programDraft,
    contentHash: computeM68kLinkedProgramHash(programDraft),
  };
  return validateM68kLinkedProgram(program);
}

export { encodeBase64, decodeBase64 };
