// Этап 10.3: карта данных/текстов/правил ROM без game-конфига.
// Кандидаты строятся по закономерностям чтения памяти: статические ссылки/индексные
// обращения из карты кода (10.1) + детерминированная трасса чтений ROM встроенного
// эмулятора (fuzz-входы). Тексты ищутся по ASCII-строкам ROM и подтверждаются чтениями.
// Правила — немедленные константы инструкций в контексте чтения памяти (сравнения,
// маски, шаги/модификаторы) с доказательствами по каждому кандидату.
// Модуль браузерно-безопасный: sha256 из contracts, эмулятор/декодер из core, zod.

import { z } from "zod";
import { canonicalJson, sha256Hex } from "@ai-gen-reverser/contracts/content-hash.js";
import {
  analyzeRomCodeMap,
  decodeM68kInstruction,
  type CodeMapDataReference,
  type CodeMapReport,
} from "./code-map.js";
import { runM68kEmulator, type EmulatorInputFrame } from "./m68k-emulator.js";

export const DATA_MAP_SCHEMA_VERSION = 1 as const;
export const DATA_MAP_FORMAT = "data-map" as const;
export const DATA_MAP_SOURCE_VERSION = "0.1.0";

export const DEFAULT_DATA_MAP_MAX_TABLES = 128;
export const MAX_DATA_MAP_MAX_TABLES = 1024;
export const DEFAULT_DATA_MAP_MAX_TEXTS = 128;
export const MAX_DATA_MAP_MAX_TEXTS = 2048;
export const DEFAULT_DATA_MAP_MAX_RULES = 128;
export const MAX_DATA_MAP_MAX_RULES = 2048;
export const DEFAULT_DATA_MAP_MIN_TEXT_LENGTH = 4;
export const MAX_DATA_MAP_MIN_TEXT_LENGTH = 64;
export const DEFAULT_DATA_MAP_MAX_TABLE_SPAN_BYTES = 4096;
export const MAX_DATA_MAP_MAX_TABLE_SPAN_BYTES = 65536;
export const DEFAULT_DATA_MAP_MAX_STATIC_TABLE_ELEMENTS = 16;
export const MAX_DATA_MAP_MAX_STATIC_TABLE_ELEMENTS = 4096;
export const DEFAULT_DATA_MAP_FUZZ_ITERATIONS = 2;
export const MAX_DATA_MAP_FUZZ_ITERATIONS = 32;
export const DEFAULT_DATA_MAP_FUZZ_FRAMES = 4;
export const MAX_DATA_MAP_FUZZ_FRAMES = 120;
export const DEFAULT_DATA_MAP_FUZZ_SEED = 0x5eed1234;
export const DEFAULT_DATA_MAP_MAX_STEPS_PER_RUN = 120_000;
export const MAX_DATA_MAP_MAX_STEPS_PER_RUN = 5_000_000;
export const DEFAULT_DATA_MAP_MAX_MEMORY_RECORDS = 20_000;
export const MAX_DATA_MAP_MAX_MEMORY_RECORDS = 200_000;

const DEFAULT_CYCLES_PER_FRAME = 127_856;
const CODE_START_MIN = 0x200;
const ADDRESS_MASK = 0xffffff;
const TABLE_GAP_BYTES = 32;
const TEXT_MAX_LENGTH = 4096;
const MAX_STRING_SCAN_BYTES = 8 * 1024 * 1024;

export type DataMapConfidence = "high" | "medium" | "low";
export type DataTableRole = "data-table" | "record-table" | "pointer-table" | "lookup-table";
export type DataTableEncoding = "u8" | "u16be" | "u32be";
export type RuleRole = "threshold" | "mask" | "modifier" | "constant";
export type RuleMemoryContext = "runtime-read" | "static-ref" | "none";

export interface DataMapFuzzOptions {
  iterations?: number;
  frames?: number;
  seed?: number;
  maxStepsPerRun?: number;
  region?: "ntsc" | "pal";
  maxMemoryRecords?: number;
}

export interface DataMapOptions {
  maxTables?: number;
  maxTexts?: number;
  maxRules?: number;
  minTextLength?: number;
  maxTableSpanBytes?: number;
  maxStaticTableElements?: number;
  /** false — без эмулятора (только статические ссылки/индексные обращения и тексты). */
  fuzz?: boolean | DataMapFuzzOptions;
}

export interface DataMapTableReference {
  kind: "static-ref" | "indexed-access" | "runtime-read";
  functionKey: string | null;
  instructionAddress: number | null;
  hexInstructionAddress: string | null;
  targetAddress?: number;
  scale?: number;
  accessSize?: 1 | 2 | 4;
  readCount?: number;
  evidence: string;
}

export interface DataMapTableValue {
  index: number;
  address: number;
  unsigned: number;
  signed: number;
}

export interface DataMapTableCandidate {
  id: string;
  address: number;
  hexAddress: string;
  endAddress: number;
  hexEndAddress: string;
  byteLength: number;
  elementSize: 1 | 2 | 4;
  elementCount: number;
  recordStride: number;
  role: DataTableRole;
  encoding: DataTableEncoding;
  valuesPreview: DataMapTableValue[];
  valueStats: {
    min: number;
    max: number;
    distinct: number;
    zeroCount: number;
    inRomPointerCount: number;
  };
  readPattern: {
    runtimeReads: number;
    distinctAddresses: number;
    accessSizes: number[];
    observedStride: number | null;
    readSites: number;
  };
  references: DataMapTableReference[];
  evidence: string[];
  confidence: DataMapConfidence;
}

export interface DataMapTextReference {
  kind: "static-ref" | "runtime-read" | "table-pointer";
  functionKey: string | null;
  instructionAddress: number | null;
  hexInstructionAddress: string | null;
  readCount?: number;
  tableId?: string;
  evidence: string;
}

export interface DataMapTextCandidate {
  id: string;
  address: number;
  hexAddress: string;
  byteLength: number;
  rawLength: number;
  encoding: "ascii";
  text: string;
  nullTerminated: boolean;
  runtimeReads: number;
  references: DataMapTextReference[];
  evidence: string[];
  confidence: DataMapConfidence;
}

export interface DataMapRuleOccurrence {
  functionKey: string;
  instructionAddress: number;
  hexInstructionAddress: string;
  mnemonic: string;
  role: RuleRole;
  size: 1 | 2 | 4;
  value: number;
  signedValue: number;
  memoryContext: RuleMemoryContext;
  pairedInstructionAddress: number | null;
  evidence: string[];
}

export interface DataMapRuleCandidate {
  id: string;
  value: number;
  signedValue: number;
  hexValue: string;
  size: 1 | 2 | 4;
  role: RuleRole;
  occurrenceCount: number;
  readContextCount: number;
  functionCount: number;
  occurrences: DataMapRuleOccurrence[];
  evidence: string[];
  confidence: DataMapConfidence;
}

export interface DataMapFuzzRun {
  id: string;
  seed: number;
  frames: number;
  steps: number;
  cycles: number;
  stopReason: string;
  romReads: number;
  uniqueRomReadAddresses: number;
  readSites: number;
  truncated: boolean;
}

export interface DataMapFuzzSummary {
  enabled: boolean;
  iterations: number;
  frames: number;
  seed: number;
  maxStepsPerRun: number;
  region: "ntsc" | "pal";
  maxMemoryRecords: number;
  runs: DataMapFuzzRun[];
  romReads: number;
  uniqueRomReadAddresses: number;
  readSites: number;
}

export interface DataMapSummary {
  tableCount: number;
  dataTableCount: number;
  recordTableCount: number;
  pointerTableCount: number;
  lookupTableCount: number;
  textCount: number;
  ruleCount: number;
  ruleReadContextCount: number;
  referencedTextCount: number;
  runtimeRomReads: number;
  runtimeRomReadAddresses: number;
  runtimeRomReadSites: number;
  fuzzTruncatedRuns: number;
}

export interface DataMapReport {
  schemaVersion: 1;
  format: "data-map";
  source: { engine: string; version: string };
  rom: { size: number; sha256: string };
  config: {
    maxTables: number;
    maxTexts: number;
    maxRules: number;
    minTextLength: number;
    maxTableSpanBytes: number;
    maxStaticTableElements: number;
    fuzz: {
      iterations: number;
      frames: number;
      seed: number;
      maxStepsPerRun: number;
      region: "ntsc" | "pal";
      maxMemoryRecords: number;
    };
  };
  codeMap: {
    functionCount: number;
    dataReferenceCount: number;
    jumpTableCount: number;
  };
  summary: DataMapSummary;
  tables: DataMapTableCandidate[];
  texts: DataMapTextCandidate[];
  rules: DataMapRuleCandidate[];
  fuzz: DataMapFuzzSummary;
  warnings: string[];
}

// ---------------------------------------------------------------------------
// Нормализация опций
// ---------------------------------------------------------------------------

interface NormalizedFuzz {
  enabled: boolean;
  iterations: number;
  frames: number;
  seed: number;
  maxStepsPerRun: number;
  region: "ntsc" | "pal";
  maxMemoryRecords: number;
}

interface NormalizedOptions {
  maxTables: number;
  maxTexts: number;
  maxRules: number;
  minTextLength: number;
  maxTableSpanBytes: number;
  maxStaticTableElements: number;
  fuzz: NormalizedFuzz;
}

function normalizeFuzz(fuzz: boolean | DataMapFuzzOptions | undefined): NormalizedFuzz {
  if (fuzz === false) {
    return {
      enabled: false,
      iterations: 0,
      frames: 0,
      seed: DEFAULT_DATA_MAP_FUZZ_SEED,
      maxStepsPerRun: DEFAULT_DATA_MAP_MAX_STEPS_PER_RUN,
      region: "ntsc",
      maxMemoryRecords: DEFAULT_DATA_MAP_MAX_MEMORY_RECORDS,
    };
  }
  const candidate: unknown = fuzz;
  let options: DataMapFuzzOptions;
  if (candidate === undefined || candidate === true) options = {};
  else if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) {
    throw new Error("fuzz must be a boolean or an options object");
  } else {
    options = candidate as DataMapFuzzOptions;
  }
  const iterations = options.iterations ?? DEFAULT_DATA_MAP_FUZZ_ITERATIONS;
  const frames = options.frames ?? DEFAULT_DATA_MAP_FUZZ_FRAMES;
  const seed = options.seed ?? DEFAULT_DATA_MAP_FUZZ_SEED;
  const maxStepsPerRun = options.maxStepsPerRun ?? DEFAULT_DATA_MAP_MAX_STEPS_PER_RUN;
  const region = options.region ?? "ntsc";
  const maxMemoryRecords = options.maxMemoryRecords ?? DEFAULT_DATA_MAP_MAX_MEMORY_RECORDS;
  if (!Number.isInteger(iterations) || iterations < 1 || iterations > MAX_DATA_MAP_FUZZ_ITERATIONS) {
    throw new Error(`fuzz.iterations must be an integer in 1..${MAX_DATA_MAP_FUZZ_ITERATIONS}`);
  }
  if (!Number.isInteger(frames) || frames < 1 || frames > MAX_DATA_MAP_FUZZ_FRAMES) {
    throw new Error(`fuzz.frames must be an integer in 1..${MAX_DATA_MAP_FUZZ_FRAMES}`);
  }
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) {
    throw new Error("fuzz.seed must be an integer in 0..4294967295");
  }
  if (
    !Number.isInteger(maxStepsPerRun) ||
    maxStepsPerRun < 1 ||
    maxStepsPerRun > MAX_DATA_MAP_MAX_STEPS_PER_RUN
  ) {
    throw new Error(`fuzz.maxStepsPerRun must be an integer in 1..${MAX_DATA_MAP_MAX_STEPS_PER_RUN}`);
  }
  if (region !== "ntsc" && region !== "pal") {
    throw new Error("fuzz.region must be 'ntsc' or 'pal'");
  }
  if (
    !Number.isInteger(maxMemoryRecords) ||
    maxMemoryRecords < 1 ||
    maxMemoryRecords > MAX_DATA_MAP_MAX_MEMORY_RECORDS
  ) {
    throw new Error(
      `fuzz.maxMemoryRecords must be an integer in 1..${MAX_DATA_MAP_MAX_MEMORY_RECORDS}`,
    );
  }
  return { enabled: true, iterations, frames, seed, maxStepsPerRun, region, maxMemoryRecords };
}

function normalizeOptions(options: DataMapOptions): NormalizedOptions {
  const maxTables = options.maxTables ?? DEFAULT_DATA_MAP_MAX_TABLES;
  const maxTexts = options.maxTexts ?? DEFAULT_DATA_MAP_MAX_TEXTS;
  const maxRules = options.maxRules ?? DEFAULT_DATA_MAP_MAX_RULES;
  const minTextLength = options.minTextLength ?? DEFAULT_DATA_MAP_MIN_TEXT_LENGTH;
  const maxTableSpanBytes = options.maxTableSpanBytes ?? DEFAULT_DATA_MAP_MAX_TABLE_SPAN_BYTES;
  const maxStaticTableElements =
    options.maxStaticTableElements ?? DEFAULT_DATA_MAP_MAX_STATIC_TABLE_ELEMENTS;
  if (!Number.isInteger(maxTables) || maxTables < 1 || maxTables > MAX_DATA_MAP_MAX_TABLES) {
    throw new Error(`maxTables must be an integer in 1..${MAX_DATA_MAP_MAX_TABLES}`);
  }
  if (!Number.isInteger(maxTexts) || maxTexts < 1 || maxTexts > MAX_DATA_MAP_MAX_TEXTS) {
    throw new Error(`maxTexts must be an integer in 1..${MAX_DATA_MAP_MAX_TEXTS}`);
  }
  if (!Number.isInteger(maxRules) || maxRules < 1 || maxRules > MAX_DATA_MAP_MAX_RULES) {
    throw new Error(`maxRules must be an integer in 1..${MAX_DATA_MAP_MAX_RULES}`);
  }
  if (
    !Number.isInteger(minTextLength) ||
    minTextLength < 1 ||
    minTextLength > MAX_DATA_MAP_MIN_TEXT_LENGTH
  ) {
    throw new Error(`minTextLength must be an integer in 1..${MAX_DATA_MAP_MIN_TEXT_LENGTH}`);
  }
  if (
    !Number.isInteger(maxTableSpanBytes) ||
    maxTableSpanBytes < 1 ||
    maxTableSpanBytes > MAX_DATA_MAP_MAX_TABLE_SPAN_BYTES
  ) {
    throw new Error(
      `maxTableSpanBytes must be an integer in 1..${MAX_DATA_MAP_MAX_TABLE_SPAN_BYTES}`,
    );
  }
  if (
    !Number.isInteger(maxStaticTableElements) ||
    maxStaticTableElements < 1 ||
    maxStaticTableElements > MAX_DATA_MAP_MAX_STATIC_TABLE_ELEMENTS
  ) {
    throw new Error(
      `maxStaticTableElements must be an integer in 1..${MAX_DATA_MAP_MAX_STATIC_TABLE_ELEMENTS}`,
    );
  }
  return {
    maxTables,
    maxTexts,
    maxRules,
    minTextLength,
    maxTableSpanBytes,
    maxStaticTableElements,
    fuzz: normalizeFuzz(options.fuzz),
  };
}

// ---------------------------------------------------------------------------
// Утилиты
// ---------------------------------------------------------------------------

type DecodedInstruction = NonNullable<ReturnType<typeof decodeM68kInstruction>>;

function hexAddress(value: number, width = 6): string {
  return `0x${(value >>> 0).toString(16).toUpperCase().padStart(width, "0")}`;
}

function maskAddress(value: number): number {
  return value & ADDRESS_MASK;
}

function readU16(rom: Uint8Array, offset: number): number | null {
  if (offset < 0 || offset + 2 > rom.length) return null;
  return ((rom[offset] << 8) | rom[offset + 1]) & 0xffff;
}

function readU32(rom: Uint8Array, offset: number): number | null {
  if (offset < 0 || offset + 4 > rom.length) return null;
  return (
    (((rom[offset] << 24) |
      (rom[offset + 1] << 16) |
      (rom[offset + 2] << 8) |
      rom[offset + 3]) >>>
      0)
  );
}

function readValue(rom: Uint8Array, offset: number, size: 1 | 2 | 4): number | null {
  if (size === 1) return offset >= 0 && offset < rom.length ? rom[offset] : null;
  if (size === 2) return readU16(rom, offset);
  return readU32(rom, offset);
}

function signedValue(value: number, size: 1 | 2 | 4): number {
  if (size === 1) return (value << 24) >> 24;
  if (size === 2) return (value << 16) >> 16;
  return value | 0;
}

function maskForSize(size: 1 | 2 | 4): number {
  return size === 1 ? 0xff : size === 2 ? 0xffff : 0xffffffff;
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function buildFuzzInputFrames(runIndex: number, frames: number, seed: number): EmulatorInputFrame[] {
  if (runIndex === 0) {
    return Array.from({ length: frames }, () => ({ controller1: 0x7f }));
  }
  const rng = mulberry32((seed ^ Math.imul(runIndex + 1, 0x9e3779b1)) >>> 0);
  const output: EmulatorInputFrame[] = [];
  let held = 0;
  for (let frame = 0; frame < frames; frame++) {
    if (frame % 2 === 0) {
      held = 0;
      for (let bit = 0; bit < 6; bit++) {
        if (rng() < 0.22) held |= 1 << bit;
      }
    }
    output.push({ controller1: 0x7f & ~held });
  }
  return output;
}

function gcd(a: number, b: number): number {
  let x = Math.abs(a);
  let y = Math.abs(b);
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x;
}

function observedStrideOfSorted(addresses: number[]): number | null {
  if (addresses.length < 2) return null;
  let stride = 0;
  for (let i = 1; i < addresses.length; i++) {
    const diff = addresses[i] - addresses[i - 1];
    if (diff > 0) stride = stride === 0 ? diff : gcd(stride, diff);
  }
  return stride > 0 ? stride : null;
}

function lowerBound(values: number[], target: number): number {
  let lo = 0;
  let hi = values.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (values[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function confidenceRank(confidence: DataMapConfidence): number {
  return confidence === "high" ? 3 : confidence === "medium" ? 2 : 1;
}

function isPrintableAscii(byte: number): boolean {
  return byte >= 0x20 && byte <= 0x7e;
}

function decodeAscii(bytes: Uint8Array, start: number, length: number): string {
  let text = "";
  for (let i = 0; i < length; i++) {
    const code = bytes[start + i];
    if (code >= 0x20 && code <= 0x7e) text += String.fromCharCode(code);
  }
  return text;
}

function maskImmediate(value: number, size: 1 | 2 | 4): number {
  return (value & maskForSize(size)) >>> 0;
}

// ---------------------------------------------------------------------------
// Статический обход инструкций/ссылок
// ---------------------------------------------------------------------------

interface StaticRefSite {
  functionKey: string;
  instructionAddress: number;
  targetAddress: number;
  kind: "abs" | "pcrel";
  width: "w" | "l";
}

interface IndexedAccessSite {
  functionKey: string;
  instructionAddress: number;
  baseAddress: number;
  scale: number;
  operandSize: 0 | 1 | 2 | 4;
  indexSize: "w" | "l";
}

interface FunctionCode {
  key: string;
  address: number;
  endAddress: number;
  instructions: Array<{ inst: DecodedInstruction; functionKey: string }>;
}

function collectFunctionInstructions(
  rom: Uint8Array,
  fn: CodeMapReport["functions"][number],
): FunctionCode {
  const decoded = new Map<number, DecodedInstruction>();
  const stack = [fn.address];
  const limit = Math.min(100_000, Math.max(64, fn.instructionCount * 4 + 32));
  while (stack.length > 0 && decoded.size < limit) {
    const address = stack.pop()!;
    if (
      address < fn.address ||
      address >= fn.endAddress ||
      (address & 1) !== 0 ||
      decoded.has(address)
    ) {
      continue;
    }
    const inst = decodeM68kInstruction(rom, address);
    if (!inst || inst.truncated || inst.kind === "unknown") {
      continue;
    }
    decoded.set(address, inst);
    const next = address + inst.length;
    const targetInRange = (target: number | undefined): target is number =>
      target !== undefined && target >= fn.address && target < fn.endAddress && (target & 1) === 0;
    switch (inst.kind) {
      case "normal":
        stack.push(next);
        break;
      case "bra":
      case "jmp-direct":
        if (targetInRange(inst.branchTarget ?? inst.transferTarget)) {
          stack.push((inst.branchTarget ?? inst.transferTarget)!);
        }
        break;
      case "bcc":
      case "dbcc":
        stack.push(next);
        if (targetInRange(inst.branchTarget)) stack.push(inst.branchTarget);
        break;
      case "bsr":
      case "jsr-direct":
      case "jsr-indirect":
        stack.push(next);
        break;
      case "jmp-indirect":
      case "rts":
      case "rte":
      case "rtr":
      case "stop":
      case "trap":
      case "illegal":
      default:
        break;
    }
  }
  const instructions = [...decoded.values()]
    .sort((a, b) => a.address - b.address)
    .map((inst) => ({ inst, functionKey: fn.key }));
  return {
    key: fn.key,
    address: fn.address,
    endAddress: fn.endAddress,
    instructions,
  };
}

function buildCodeRanges(
  functions: FunctionCode[],
): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = [];
  for (const fn of functions) {
    for (const entry of fn.instructions) {
      ranges.push({
        start: entry.inst.address,
        end: entry.inst.address + Math.max(2, entry.inst.length),
      });
    }
  }
  ranges.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: Array<{ start: number; end: number }> = [];
  for (const range of ranges) {
    const last = merged[merged.length - 1];
    if (last && range.start <= last.end) last.end = Math.max(last.end, range.end);
    else merged.push({ ...range });
  }
  return merged;
}

function collectStaticAnalysis(
  rom: Uint8Array,
  codeMap: CodeMapReport,
): {
  functions: FunctionCode[];
  staticRefs: StaticRefSite[];
  indexedAccesses: IndexedAccessSite[];
  allDataReferences: CodeMapDataReference[];
} {
  const functions = codeMap.functions.map((fn) => collectFunctionInstructions(rom, fn));
  const staticRefs: StaticRefSite[] = [];
  const indexedAccesses: IndexedAccessSite[] = [];
  for (const fn of functions) {
    const constants = new Map<number, number>();
    for (const { inst } of fn.instructions) {
      if (inst.leaConstant) constants.set(inst.leaConstant.reg, inst.leaConstant.value);
      if (inst.writesAn !== undefined && !inst.leaConstant) {
        constants.delete(inst.writesAn);
      }
      for (const ea of inst.indexedEas) {
        let base: number | undefined;
        if (ea.pcrel && ea.indexedBase !== undefined) {
          base = ea.indexedBase;
        } else if (ea.baseAn !== undefined && constants.has(ea.baseAn)) {
          base = maskAddress(constants.get(ea.baseAn)! + (ea.disp ?? 0));
        }
        if (base === undefined || base < CODE_START_MIN || base >= rom.length) continue;
        indexedAccesses.push({
          functionKey: fn.key,
          instructionAddress: inst.address,
          baseAddress: base,
          scale: ea.scale ?? 1,
          operandSize: inst.operandSize,
          indexSize: ea.indexSize ?? "w",
        });
      }
    }
  }
  const allDataReferences = codeMap.dataReferences;
  for (const ref of allDataReferences) {
    staticRefs.push({
      functionKey: ref.functionKey,
      instructionAddress: ref.instructionAddress,
      targetAddress: ref.targetAddress,
      kind: ref.kind,
      width: ref.width,
    });
  }
  const dedupIndexed = new Map<string, IndexedAccessSite>();
  for (const site of indexedAccesses) {
    const key = `${site.functionKey}:${site.instructionAddress}:${site.baseAddress}:${site.scale}`;
    if (!dedupIndexed.has(key)) dedupIndexed.set(key, site);
  }
  const dedupRefs = new Map<string, StaticRefSite>();
  for (const ref of staticRefs) {
    const key = `${ref.functionKey}:${ref.instructionAddress}:${ref.targetAddress}:${ref.kind}`;
    if (!dedupRefs.has(key)) dedupRefs.set(key, ref);
  }
  return {
    functions,
    staticRefs: [...dedupRefs.values()].sort(
      (a, b) =>
        a.targetAddress - b.targetAddress ||
        a.instructionAddress - b.instructionAddress ||
        a.functionKey.localeCompare(b.functionKey),
    ),
    indexedAccesses: [...dedupIndexed.values()].sort(
      (a, b) =>
        a.baseAddress - b.baseAddress ||
        a.instructionAddress - b.instructionAddress ||
        a.functionKey.localeCompare(b.functionKey),
    ),
    allDataReferences,
  };
}

// ---------------------------------------------------------------------------
// Динамическая трасса чтений ROM
// ---------------------------------------------------------------------------

interface DynamicAddressStats {
  readCount: number;
  sizes: Map<1 | 2 | 4, number>;
  sites: Set<number>;
  runs: Set<number>;
}

interface DynamicSiteStats {
  readCount: number;
  sizes: Map<1 | 2 | 4, number>;
  addresses: Map<number, number>;
}

interface DynamicReadStats {
  fuzz: DataMapFuzzSummary;
  byAddress: Map<number, DynamicAddressStats>;
  bySite: Map<number, DynamicSiteStats>;
  sortedAddresses: number[];
  warnings: string[];
}

function collectDynamicReads(
  rom: Uint8Array,
  normalized: NormalizedOptions,
  warnings: string[],
): DynamicReadStats {
  const byAddress = new Map<number, DynamicAddressStats>();
  const bySite = new Map<number, DynamicSiteStats>();
  const runs: DataMapFuzzRun[] = [];
  let romReadsTotal = 0;

  if (normalized.fuzz.enabled) {
    for (let runIndex = 0; runIndex < normalized.fuzz.iterations; runIndex++) {
      const inputFrames = buildFuzzInputFrames(runIndex, normalized.fuzz.frames, normalized.fuzz.seed);
      const result = runM68kEmulator(rom, {
        maxFrames: normalized.fuzz.frames,
        maxSteps: normalized.fuzz.maxStepsPerRun,
        cyclesPerFrame: DEFAULT_CYCLES_PER_FRAME,
        vdpRegion: normalized.fuzz.region,
        exceptionMode: "vector",
        traceLimit: 0,
        maxRecordedWrites: 0,
        inputFrames,
        memoryTrace: {
          addressRanges: [{ start: 0, end: Math.min(rom.length, 0x1000000) }],
          includeReads: true,
          includeWrites: false,
          includeInstructionAddress: true,
          maxRecords: normalized.fuzz.maxMemoryRecords,
        },
      });
      const runId = runIndex === 0 ? "idle" : `fuzz-${runIndex}`;
      const runAddresses = new Set<number>();
      const runSites = new Set<number>();
      for (const entry of result.memoryTrace) {
        if (entry.kind !== "read") continue;
        const address = entry.address & ADDRESS_MASK;
        if (address >= rom.length) continue;
        romReadsTotal++;
        runAddresses.add(address);
        let addressStats = byAddress.get(address);
        if (!addressStats) {
          addressStats = { readCount: 0, sizes: new Map(), sites: new Set(), runs: new Set() };
          byAddress.set(address, addressStats);
        }
        addressStats.readCount++;
        addressStats.sizes.set(entry.size, (addressStats.sizes.get(entry.size) ?? 0) + 1);
        addressStats.runs.add(runIndex);
        if (entry.instructionAddress !== undefined) {
          const pc = entry.instructionAddress & ADDRESS_MASK;
          addressStats.sites.add(pc);
          runSites.add(pc);
          let siteStats = bySite.get(pc);
          if (!siteStats) {
            siteStats = { readCount: 0, sizes: new Map(), addresses: new Map() };
            bySite.set(pc, siteStats);
          }
          siteStats.readCount++;
          siteStats.sizes.set(entry.size, (siteStats.sizes.get(entry.size) ?? 0) + 1);
          siteStats.addresses.set(address, (siteStats.addresses.get(address) ?? 0) + 1);
        }
      }
      const truncated = result.memoryTraceTruncated;
      if (truncated) {
        warnings.push(
          `Fuzz run ${runId} memory trace truncated at ${normalized.fuzz.maxMemoryRecords} record(s); read patterns may be incomplete`,
        );
      }
      runs.push({
        id: runId,
        seed: normalized.fuzz.seed,
        frames: normalized.fuzz.frames,
        steps: result.steps,
        cycles: result.cycles,
        stopReason: result.stopReason,
        romReads: result.memoryTrace.length,
        uniqueRomReadAddresses: runAddresses.size,
        readSites: runSites.size,
        truncated,
      });
    }
  }

  const sortedAddresses = [...byAddress.keys()].sort((a, b) => a - b);
  const uniqueSites = new Set<number>();
  for (const site of bySite.keys()) uniqueSites.add(site);
  const fuzz: DataMapFuzzSummary = {
    enabled: normalized.fuzz.enabled,
    iterations: normalized.fuzz.iterations,
    frames: normalized.fuzz.frames,
    seed: normalized.fuzz.seed,
    maxStepsPerRun: normalized.fuzz.maxStepsPerRun,
    region: normalized.fuzz.region,
    maxMemoryRecords: normalized.fuzz.maxMemoryRecords,
    runs,
    romReads: romReadsTotal,
    uniqueRomReadAddresses: byAddress.size,
    readSites: uniqueSites.size,
  };
  return { fuzz, byAddress, bySite, sortedAddresses, warnings };
}

// ---------------------------------------------------------------------------
// Тексты: черновая разметка ASCII-строк
// ---------------------------------------------------------------------------

interface TextDraft {
  address: number;
  byteLength: number;
  rawLength: number;
  text: string;
  nullTerminated: boolean;
  insideCode: boolean;
  letters: number;
  digits: number;
  spaces: number;
  lowercase: number;
}

function scanTextDrafts(
  rom: Uint8Array,
  normalized: NormalizedOptions,
  functionRanges: Array<{ start: number; end: number }>,
): TextDraft[] {
  const drafts: TextDraft[] = [];
  const limit = Math.min(rom.length, MAX_STRING_SCAN_BYTES);
  const insideCode = (address: number): boolean =>
    functionRanges.some((range) => address >= range.start && address < range.end);
  let offset = 0;
  while (offset < limit) {
    if (!isPrintableAscii(rom[offset])) {
      offset++;
      continue;
    }
    const start = offset;
    while (offset < limit && isPrintableAscii(rom[offset])) offset++;
    const end = offset;
    const length = end - start;
    if (length < normalized.minTextLength || length > TEXT_MAX_LENGTH) continue;
    const text = decodeAscii(rom, start, length);
    let letters = 0;
    let digits = 0;
    let spaces = 0;
    let lowercase = 0;
    let uppercase = 0;
    const distinctChars = new Set<string>();
    let repeated = true;
    for (const char of text) {
      distinctChars.add(char);
      if (char !== text[0]) repeated = false;
      if (char >= "A" && char <= "Z") {
        letters++;
        uppercase++;
      } else if (char >= "a" && char <= "z") {
        letters++;
        lowercase++;
      } else if (char >= "0" && char <= "9") digits++;
      else if (char === " ") spaces++;
    }
    if (repeated || distinctChars.size < 2) continue;
    if (letters < 2) continue;
    // Отсеиваем случайные печатные фрагменты бинарных данных/кода.
    if (!/^[A-Za-z0-9 .,!?;:'"()\-+/%&]+$/.test(text)) continue;
    if (letters / length < 0.5) continue;
    if ((letters + digits + spaces) / length < 0.75) continue;
    const hasPunctuation = length - letters - digits - spaces > 0;
    if (spaces === 0 && uppercase > 0 && lowercase > 0) continue;
    if (spaces === 0 && lowercase > 0 && (digits > 0 || hasPunctuation)) continue;
    const nullTerminated = end < rom.length && rom[end] === 0;
    drafts.push({
      address: start,
      byteLength: length,
      rawLength: length + (nullTerminated ? 1 : 0),
      text,
      nullTerminated,
      insideCode: insideCode(start) || insideCode(end - 1),
      letters,
      digits,
      spaces,
      lowercase,
    });
  }
  return drafts;
}

function buildTextRanges(drafts: TextDraft[]): Array<{ start: number; end: number }> {
  return drafts
    .map((draft) => ({ start: draft.address, end: draft.address + draft.rawLength }))
    .sort((a, b) => a.start - b.start);
}

// ---------------------------------------------------------------------------
// Таблицы данных
// ---------------------------------------------------------------------------

interface DynamicAddressObservation {
  readCount: number;
  sizeCounts: Map<1 | 2 | 4, number>;
}

interface TableDraft {
  start: number;
  end: number;
  staticRefs: StaticRefSite[];
  indexed: IndexedAccessSite[];
  dynamicAddresses: Map<number, DynamicAddressObservation>;
  dynamicSites: Map<number, number>;
  dynamicReads: number;
  staticEstimate: boolean;
  elementCountOverride?: number;
}

function dominantSize(sizeCounts: Map<number, number>): 1 | 2 | 4 | null {
  let best: 1 | 2 | 4 | null = null;
  let bestCount = -1;
  for (const size of [4, 2, 1] as const) {
    const count = sizeCounts.get(size) ?? 0;
    if (count > bestCount) {
      bestCount = count;
      best = count > 0 ? size : best;
    }
  }
  return bestCount > 0 ? best : null;
}

function staticElementSizeHint(indexed: IndexedAccessSite[]): 1 | 2 | 4 | null {
  for (const site of indexed) {
    if (site.operandSize === 1 || site.operandSize === 2 || site.operandSize === 4) {
      return site.operandSize;
    }
  }
  for (const site of indexed) {
    if (site.scale === 2) return 2;
    if (site.scale >= 4) return 4;
  }
  return null;
}

function decodeTableValue(
  rom: Uint8Array,
  address: number,
  elementSize: 1 | 2 | 4,
): number | null {
  return readValue(rom, address, elementSize);
}

function estimateStaticExtent(
  rom: Uint8Array,
  start: number,
  elementSize: 1 | 2 | 4,
  maxElements: number,
  blockedRanges: Array<{ start: number; end: number }>,
): { end: number; count: number } {
  const maxEnd = Math.min(rom.length, start + maxElements * elementSize);
  let count = 0;
  let consecutiveZeros = 0;
  let pointerLike = true;
  for (let index = 0; index < maxElements; index++) {
    const address = start + index * elementSize;
    if (address + elementSize > maxEnd) break;
    if (blockedRanges.some((range) => address >= range.start && address < range.end)) break;
    const value = decodeTableValue(rom, address, elementSize);
    if (value === null) break;
    if (index > 0 && address + elementSize > rom.length) break;
    if (value === 0) {
      consecutiveZeros++;
      if (consecutiveZeros >= 3) break;
    } else {
      consecutiveZeros = 0;
    }
    if (
      !(
        elementSize === 4 &&
        value >= CODE_START_MIN &&
        value < rom.length &&
        (value & 1) === 0
      )
    ) {
      pointerLike = false;
    }
    count++;
    // Для таблиц указателей продолжаем, пока значения выглядят как адреса ROM.
    if (elementSize === 4 && pointerLike && index >= 3) {
      const next = decodeTableValue(rom, address + elementSize, elementSize);
      if (
        next === null ||
        next < CODE_START_MIN ||
        next >= rom.length ||
        (next & 1) !== 0
      ) {
        break;
      }
    }
  }
  return { end: Math.min(rom.length, start + count * elementSize), count };
}

function buildTableDrafts(
  rom: Uint8Array,
  normalized: NormalizedOptions,
  codeMap: CodeMapReport,
  staticAnalysis: ReturnType<typeof collectStaticAnalysis>,
  dynamic: DynamicReadStats,
  textRanges: Array<{ start: number; end: number }>,
  functionRanges: Array<{ start: number; end: number }>,
): TableDraft[] {
  // Диапазоны реально декодированного кода и текста исключаем из данных.
  // (fn.endAddress из карты кода может включать цели jump-таблиц, поэтому берём
  // точные интервалы инструкций из статического обхода.)
  const blockedForTables = [...functionRanges, ...textRanges].sort(
    (a, b) => a.start - b.start || a.end - b.end,
  );
  const insideBlocked = (address: number): boolean =>
    blockedForTables.some((range) => address >= range.start && address < range.end);

  const eligibleDynamicAddresses = dynamic.sortedAddresses.filter(
    (address) => !insideBlocked(address),
  );

  // Статические якоря: ссылки на ROM-данные и индексные базы.
  const refsByBase = new Map<number, StaticRefSite[]>();
  for (const ref of staticAnalysis.staticRefs) {
    if (ref.targetAddress < CODE_START_MIN || ref.targetAddress >= rom.length) continue;
    if (insideBlocked(ref.targetAddress)) continue;
    const list = refsByBase.get(ref.targetAddress) ?? [];
    list.push(ref);
    refsByBase.set(ref.targetAddress, list);
  }
  const indexedByBase = new Map<number, IndexedAccessSite[]>();
  for (const site of staticAnalysis.indexedAccesses) {
    if (site.baseAddress < CODE_START_MIN || site.baseAddress >= rom.length) continue;
    if (insideBlocked(site.baseAddress)) continue;
    const list = indexedByBase.get(site.baseAddress) ?? [];
    list.push(site);
    indexedByBase.set(site.baseAddress, list);
  }
  const anchorAddresses = [...new Set([...refsByBase.keys(), ...indexedByBase.keys()])].sort(
    (a, b) => a - b,
  );

  const drafts: TableDraft[] = [];
  for (const anchor of anchorAddresses) {
    const refs = refsByBase.get(anchor) ?? [];
    const indexed = indexedByBase.get(anchor) ?? [];
    if (indexed.length === 0 && refs.length === 0) continue;
    const dynamicAddresses = new Map<number, DynamicAddressObservation>();
    const dynamicSites = new Map<number, number>();
    let dynamicReads = 0;
    const spanLimit = Math.min(rom.length, anchor + normalized.maxTableSpanBytes);
    let cursor = anchor;
    const startIndex = lowerBound(eligibleDynamicAddresses, anchor);
    for (let i = startIndex; i < eligibleDynamicAddresses.length; i++) {
      const address = eligibleDynamicAddresses[i];
      if (address >= spanLimit) break;
      if (address - cursor > TABLE_GAP_BYTES) break;
      const stats = dynamic.byAddress.get(address)!;
      dynamicAddresses.set(address, {
        readCount: stats.readCount,
        sizeCounts: new Map(stats.sizes),
      });
      dynamicReads += stats.readCount;
      for (const site of stats.sites) {
        const siteStats = dynamic.bySite.get(site);
        const count = siteStats?.addresses.get(address) ?? 0;
        if (count > 0) dynamicSites.set(site, (dynamicSites.get(site) ?? 0) + count);
      }
      cursor = Math.max(cursor, address);
    }
    const hint = staticElementSizeHint(indexed);
    if (dynamicAddresses.size === 0 && indexed.length > 0) {
      // Статическая оценка: таблица доступна по индексу, но в fuzz не читалась.
      const elementSize = hint ?? 2;
      const estimate = estimateStaticExtent(
        rom,
        anchor,
        elementSize,
        normalized.maxStaticTableElements,
        blockedForTables,
      );
      if (estimate.count < 1) continue;
      drafts.push({
        start: anchor,
        end: Math.max(anchor + elementSize, estimate.end),
        staticRefs: refs,
        indexed,
        dynamicAddresses,
        dynamicSites,
        dynamicReads,
        staticEstimate: true,
        elementCountOverride: estimate.count,
      });
      continue;
    }
    if (dynamicAddresses.size === 0) {
      // Одиночная статическая ссылка без индексного доступа — не таблица.
      continue;
    }
    // Динамические чтения без индексного доступа, но с несколькими адресами —
    // последовательный/пошаговый доступ (например, postincrement-цикл).
    if (indexed.length === 0 && dynamicAddresses.size < 2) continue;
    let end = anchor;
    for (const address of dynamicAddresses.keys()) {
      const stats = dynamicAddresses.get(address)!;
      let maxSize = 1;
      for (const size of stats.sizeCounts.keys()) maxSize = Math.max(maxSize, size);
      end = Math.max(end, address + maxSize);
    }
    if (end <= anchor) continue;
    drafts.push({
      start: anchor,
      end: Math.min(rom.length, end),
      staticRefs: refs,
      indexed,
      dynamicAddresses,
      dynamicSites,
      dynamicReads,
      staticEstimate: false,
    });
  }

  // Динамические группы вне статических якорей.
  const coveredByStatic = (address: number): boolean =>
    drafts.some((draft) => address >= draft.start && address < draft.end);
  const uncovered = eligibleDynamicAddresses.filter((address) => !coveredByStatic(address));
  if (uncovered.length >= 2) {
    let groupStart = 0;
    for (let i = 1; i <= uncovered.length; i++) {
      const isBreak =
        i === uncovered.length || uncovered[i] - uncovered[i - 1] > TABLE_GAP_BYTES;
      if (!isBreak) continue;
      const group = uncovered.slice(groupStart, i);
      groupStart = i;
      if (group.length < 2) continue;
      const start = group[0];
      const dynamicAddresses = new Map<number, DynamicAddressObservation>();
      const dynamicSites = new Map<number, number>();
      let dynamicReads = 0;
      let end = start;
      for (const address of group) {
        const stats = dynamic.byAddress.get(address)!;
        dynamicAddresses.set(address, {
          readCount: stats.readCount,
          sizeCounts: new Map(stats.sizes),
        });
        dynamicReads += stats.readCount;
        let maxSize = 1;
        for (const size of stats.sizes.keys()) maxSize = Math.max(maxSize, size);
        end = Math.max(end, address + maxSize);
        for (const site of stats.sites) {
          const siteStats = dynamic.bySite.get(site);
          const count = siteStats?.addresses.get(address) ?? 0;
          if (count > 0) dynamicSites.set(site, (dynamicSites.get(site) ?? 0) + count);
        }
      }
      drafts.push({
        start,
        end: Math.min(rom.length, end),
        staticRefs: [],
        indexed: [],
        dynamicAddresses,
        dynamicSites,
        dynamicReads,
        staticEstimate: false,
      });
    }
  }

  // Слияние перекрывающихся черновиков (несколько якорей одной таблицы).
  drafts.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: TableDraft[] = [];
  for (const draft of drafts) {
    const current = merged[merged.length - 1];
    if (current && draft.start < current.end) {
      current.start = Math.min(current.start, draft.start);
      current.end = Math.max(current.end, draft.end);
      current.staticRefs.push(...draft.staticRefs);
      current.indexed.push(...draft.indexed);
      current.dynamicReads += draft.dynamicReads;
      current.staticEstimate = current.staticEstimate && draft.staticEstimate;
      if (draft.elementCountOverride !== undefined) {
        current.elementCountOverride = Math.max(
          current.elementCountOverride ?? 0,
          draft.elementCountOverride,
        );
      }
      for (const [address, observation] of draft.dynamicAddresses) {
        const existing = current.dynamicAddresses.get(address);
        if (!existing) {
          current.dynamicAddresses.set(address, {
            readCount: observation.readCount,
            sizeCounts: new Map(observation.sizeCounts),
          });
        } else {
          existing.readCount += observation.readCount;
          for (const [size, count] of observation.sizeCounts) {
            existing.sizeCounts.set(size, (existing.sizeCounts.get(size) ?? 0) + count);
          }
        }
      }
      for (const [site, count] of draft.dynamicSites) {
        current.dynamicSites.set(site, (current.dynamicSites.get(site) ?? 0) + count);
      }
    } else {
      merged.push({
        start: draft.start,
        end: draft.end,
        staticRefs: [...draft.staticRefs],
        indexed: [...draft.indexed],
        dynamicAddresses: new Map(
          [...draft.dynamicAddresses.entries()].map(([address, observation]) => [
            address,
            {
              readCount: observation.readCount,
              sizeCounts: new Map(observation.sizeCounts),
            },
          ]),
        ),
        dynamicSites: new Map(draft.dynamicSites),
        dynamicReads: draft.dynamicReads,
        staticEstimate: draft.staticEstimate,
        ...(draft.elementCountOverride !== undefined
          ? { elementCountOverride: draft.elementCountOverride }
          : {}),
      });
    }
  }
  return merged;
}

interface BuiltTable {
  candidate: DataMapTableCandidate;
  values: number[];
}

function finalizeTable(
  rom: Uint8Array,
  draft: TableDraft,
  functionLookup: (address: number) => string | null,
): BuiltTable | null {
  if (draft.end <= draft.start) return null;
  const start = draft.start;
  const end = Math.min(rom.length, draft.end);
  if (end <= start) return null;
  const sizeCounts = new Map<number, number>();
  let runtimeReads = 0;
  for (const observation of draft.dynamicAddresses.values()) {
    runtimeReads += observation.readCount;
    for (const [size, count] of observation.sizeCounts) {
      sizeCounts.set(size, (sizeCounts.get(size) ?? 0) + count);
    }
  }
  const indexedHint = staticElementSizeHint(draft.indexed);
  const dynamicSize = dominantSize(sizeCounts);
  let elementSize: 1 | 2 | 4 = dynamicSize ?? indexedHint ?? 2;
  if (elementSize !== 1 && elementSize !== 2 && elementSize !== 4) elementSize = 2;
  const dynamicAddressesSorted = [...draft.dynamicAddresses.keys()].sort((a, b) => a - b);
  const observedStride = observedStrideOfSorted(dynamicAddressesSorted);
  const indexedStride = draft.indexed.length > 0 ? Math.max(1, ...draft.indexed.map((i) => i.scale)) : null;
  const strideCandidate = observedStride ?? indexedStride;
  const recordStride =
    strideCandidate !== null && strideCandidate >= elementSize ? strideCandidate : elementSize;
  let elementCount: number;
  if (draft.elementCountOverride !== undefined && dynamicAddressesSorted.length === 0) {
    elementCount = draft.elementCountOverride;
  } else if (dynamicAddressesSorted.length > 0) {
    const maxAddress = dynamicAddressesSorted[dynamicAddressesSorted.length - 1];
    elementCount = Math.max(1, Math.floor((maxAddress - start) / recordStride) + 1);
  } else {
    elementCount = Math.max(1, Math.floor((end - start) / elementSize));
  }
  if (elementCount < 1) return null;

  const values: number[] = [];
  for (let index = 0; index < elementCount; index++) {
    const address = start + index * recordStride;
    const value = decodeTableValue(rom, address, elementSize);
    values.push(value === null ? 0 : value);
  }
  const previewValues = values.slice(0, 8);
  const valuesPreview: DataMapTableValue[] = previewValues.map((unsigned, index) => ({
    index,
    address: start + index * recordStride,
    unsigned,
    signed: signedValue(unsigned, elementSize),
  }));
  let min = values[0] ?? 0;
  let max = values[0] ?? 0;
  let zeroCount = 0;
  let pointerCount = 0;
  const distinct = new Set<number>();
  for (const value of values) {
    if (value < min) min = value;
    if (value > max) max = value;
    if (value === 0) zeroCount++;
    distinct.add(value);
    if (value >= CODE_START_MIN && value < rom.length && (value & 1) === 0) pointerCount++;
  }

  let role: DataTableRole = "data-table";
  if (elementSize === 4 && elementCount >= 2 && pointerCount / elementCount >= 0.75) {
    role = "pointer-table";
  } else if (recordStride > elementSize) {
    role = "record-table";
  } else if (elementSize <= 2 && elementCount >= 4 && max <= 0xff) {
    role = "lookup-table";
  }

  const references: DataMapTableReference[] = [];
  const seenRefs = new Set<string>();
  for (const ref of draft.staticRefs) {
    const key = `static:${ref.functionKey}:${ref.instructionAddress}:${ref.targetAddress}`;
    if (seenRefs.has(key)) continue;
    seenRefs.add(key);
    references.push({
      kind: "static-ref",
      functionKey: ref.functionKey,
      instructionAddress: ref.instructionAddress,
      hexInstructionAddress: hexAddress(ref.instructionAddress),
      targetAddress: ref.targetAddress,
      evidence: `static ${ref.kind} reference from ${hexAddress(ref.instructionAddress)} in ${ref.functionKey}`,
    });
  }
  for (const site of draft.indexed) {
    const key = `indexed:${site.functionKey}:${site.instructionAddress}:${site.baseAddress}:${site.scale}`;
    if (seenRefs.has(key)) continue;
    seenRefs.add(key);
    references.push({
      kind: "indexed-access",
      functionKey: site.functionKey,
      instructionAddress: site.instructionAddress,
      hexInstructionAddress: hexAddress(site.instructionAddress),
      targetAddress: site.baseAddress,
      scale: site.scale,
      ...(site.operandSize === 1 || site.operandSize === 2 || site.operandSize === 4
        ? { accessSize: site.operandSize }
        : {}),
      evidence: `indexed access (scale ${site.scale}${site.operandSize > 0 ? `, operand ${site.operandSize} byte(s)` : ""}) at ${hexAddress(site.instructionAddress)} in ${site.functionKey}`,
    });
  }
  const siteSizes = new Map<number, number>();
  for (const observation of draft.dynamicAddresses.values()) {
    for (const [size, count] of observation.sizeCounts) {
      siteSizes.set(size, (siteSizes.get(size) ?? 0) + count);
    }
  }
  const dominantAccessSize = dominantSize(siteSizes);
  for (const [site, readCount] of [...draft.dynamicSites.entries()].sort(
    (a, b) => a[0] - b[0],
  )) {
    const key = `runtime:${site}`;
    if (seenRefs.has(key)) continue;
    seenRefs.add(key);
    references.push({
      kind: "runtime-read",
      functionKey: functionLookup(site),
      instructionAddress: site,
      hexInstructionAddress: hexAddress(site),
      ...(dominantAccessSize !== null ? { accessSize: dominantAccessSize } : {}),
      readCount,
      evidence: `runtime read(s) at ${hexAddress(site)} touch the table region (${readCount} read(s))`,
    });
  }
  references.sort(
    (a, b) =>
      (a.instructionAddress ?? Number.MAX_SAFE_INTEGER) -
        (b.instructionAddress ?? Number.MAX_SAFE_INTEGER) ||
      a.kind.localeCompare(b.kind) ||
      (a.targetAddress ?? 0) - (b.targetAddress ?? 0),
  );

  const evidence: string[] = [];
  if (runtimeReads > 0) {
    evidence.push(
      `${runtimeReads} runtime ROM read(s) across ${draft.dynamicAddresses.size} distinct address(es) from ${draft.dynamicSites.size} instruction site(s)`,
    );
  } else {
    evidence.push("not observed in runtime trace; extent is a static estimate");
  }
  if (draft.staticRefs.length > 0) {
    const first = draft.staticRefs[0];
    evidence.push(
      `${draft.staticRefs.length} static reference(s) from code (first at ${hexAddress(first.instructionAddress)} in ${first.functionKey})`,
    );
  }
  if (draft.indexed.length > 0) {
    const first = draft.indexed[0];
    evidence.push(
      `indexed addressing with scale ${first.scale} at ${hexAddress(first.instructionAddress)} in ${first.functionKey}`,
    );
  }
  evidence.push(
    `${elementCount} element(s) of ${elementSize} byte(s), observed/estimated record stride ${recordStride}`,
  );
  if (observedStride !== null) {
    evidence.push(`observed runtime address stride ${observedStride} byte(s)`);
  }
  if (role === "pointer-table") {
    evidence.push(`${pointerCount}/${elementCount} element(s) look like ROM pointers`);
  } else if (role === "lookup-table") {
    evidence.push(`all values are small (max ${hexAddress(max, 2)}), lookup-table shape`);
  } else if (role === "record-table") {
    evidence.push(`record stride ${recordStride} > element size ${elementSize}`);
  }
  if (draft.staticEstimate) {
    evidence.push("runtime reads not observed; element count is a static scan estimate");
  }

  const distinctAddresses = draft.dynamicAddresses.size;
  let confidence: DataMapConfidence = "low";
  if (
    distinctAddresses >= 2 &&
    runtimeReads > 0 &&
    (draft.indexed.length > 0 || draft.staticRefs.length > 0)
  ) {
    confidence = "high";
  } else if (
    distinctAddresses >= 2 ||
    (draft.indexed.length > 0 && runtimeReads > 0) ||
    (draft.dynamicSites.size > 0 && draft.staticRefs.length > 0)
  ) {
    confidence = "medium";
  }

  const accessSizes = [...new Set(
    [...draft.dynamicAddresses.values()].flatMap((observation) =>
      [...observation.sizeCounts.keys()],
    ),
  )].sort((a, b) => a - b);
  const candidate: DataMapTableCandidate = {
    id: `table_${hexAddress(start)}`,
    address: start,
    hexAddress: hexAddress(start),
    endAddress: end,
    hexEndAddress: hexAddress(end),
    byteLength: end - start,
    elementSize,
    elementCount,
    recordStride,
    role,
    encoding: elementSize === 1 ? "u8" : elementSize === 2 ? "u16be" : "u32be",
    valuesPreview,
    valueStats: {
      min,
      max,
      distinct: distinct.size,
      zeroCount,
      inRomPointerCount: pointerCount,
    },
    readPattern: {
      runtimeReads,
      distinctAddresses,
      accessSizes,
      observedStride,
      readSites: draft.dynamicSites.size,
    },
    references,
    evidence,
    confidence,
  };
  return { candidate, values };
}

// ---------------------------------------------------------------------------
// Текстовые кандидаты
// ---------------------------------------------------------------------------

function buildTextCandidates(
  drafts: TextDraft[],
  rom: Uint8Array,
  normalized: NormalizedOptions,
  staticRefs: StaticRefSite[],
  dynamic: DynamicReadStats,
  pointerTables: Array<{ id: string; start: number; end: number; stride: number }>,
  functionLookup: (address: number) => string | null,
  warnings: string[],
): DataMapTextCandidate[] {
  const sortedStaticRefs = [...staticRefs].sort(
    (a, b) =>
      a.targetAddress - b.targetAddress ||
      a.instructionAddress - b.instructionAddress ||
      a.functionKey.localeCompare(b.functionKey),
  );
  const sortedStaticTargets = sortedStaticRefs.map((ref) => ref.targetAddress);
  interface DraftTextResult {
    candidate: DataMapTextCandidate;
    score: number;
  }
  const results: DraftTextResult[] = [];
  for (const draft of drafts) {
    const end = draft.address + draft.byteLength;
    const rawEnd = draft.address + draft.rawLength;
    const refs: DataMapTextReference[] = [];
    const evidence: string[] = [];
    let staticCount = 0;
    let firstStaticInstruction: number | null = null;
    for (let i = lowerBound(sortedStaticTargets, draft.address); i < sortedStaticRefs.length; i++) {
      const ref = sortedStaticRefs[i];
      if (ref.targetAddress >= rawEnd) break;
      staticCount++;
      if (firstStaticInstruction === null) firstStaticInstruction = ref.instructionAddress;
      if (refs.length < 4) {
        refs.push({
          kind: "static-ref",
          functionKey: ref.functionKey,
          instructionAddress: ref.instructionAddress,
          hexInstructionAddress: hexAddress(ref.instructionAddress),
          evidence: `referenced from ${hexAddress(ref.instructionAddress)} in ${ref.functionKey}`,
        });
      }
    }
    let runtimeReads = 0;
    const startIndex = lowerBound(dynamic.sortedAddresses, draft.address);
    const dynamicRanges: Array<{ address: number; count: number }> = [];
    for (let i = startIndex; i < dynamic.sortedAddresses.length; i++) {
      const address = dynamic.sortedAddresses[i];
      if (address >= rawEnd) break;
      const stats = dynamic.byAddress.get(address)!;
      runtimeReads += stats.readCount;
      dynamicRanges.push({ address, count: stats.readCount });
    }
    const runtimeSites = new Map<number, number>();
    for (const [site, siteStats] of dynamic.bySite) {
      let count = 0;
      for (const { address, count: addressCount } of dynamicRanges) {
        if (siteStats.addresses.has(address)) count += addressCount;
      }
      if (count > 0) runtimeSites.set(site, count);
    }
    if (draft.insideCode && staticCount === 0 && runtimeReads === 0) continue;
    const pointerTableRefs: string[] = [];
    for (const table of pointerTables) {
      if (draft.address < CODE_START_MIN || draft.address >= rom.length) continue;
      // Значения таблицы указателей читаем на позициях с шагом записи.
      let matched = false;
      for (
        let address = table.start;
        address + 4 <= rom.length && address < table.end;
        address += table.stride
      ) {
        const value = readU32(rom, address);
        if (value === draft.address) {
          matched = true;
          break;
        }
      }
      if (matched) pointerTableRefs.push(table.id);
    }
    for (const [site, count] of [...runtimeSites.entries()].sort((a, b) => a[0] - b[0])) {
      if (refs.length < 8) {
        refs.push({
          kind: "runtime-read",
          functionKey: functionLookup(site),
          instructionAddress: site,
          hexInstructionAddress: hexAddress(site),
          readCount: count,
          evidence: `${count} runtime read(s) at ${hexAddress(site)} touch the string`,
        });
      }
    }
    for (const tableId of pointerTableRefs) {
      refs.push({
        kind: "table-pointer",
        functionKey: null,
        instructionAddress: null,
        hexInstructionAddress: null,
        tableId,
        evidence: `address appears in pointer table ${tableId}`,
      });
    }
    if (staticCount > 0) {
      evidence.push(
        `${staticCount} static code reference(s) target the string (first at ${hexAddress(firstStaticInstruction ?? 0)})`,
      );
    }
    if (runtimeReads > 0) {
      evidence.push(`${runtimeReads} runtime read(s) from ${runtimeSites.size} instruction site(s)`);
    }
    if (pointerTableRefs.length > 0) {
      evidence.push(`address appears in pointer table(s): ${pointerTableRefs.join(", ")}`);
    }
    evidence.unshift(
      `ASCII string of ${draft.byteLength} byte(s) at ${hexAddress(draft.address)}${draft.nullTerminated ? " (null-terminated)" : ""}`,
    );
    if (draft.letters + draft.digits > 0) {
      evidence.push(
        `${draft.letters} letter(s), ${draft.digits} digit(s), ${draft.spaces} space(s)`,
      );
    }
    if (draft.insideCode) {
      evidence.push("lies inside a code range but has explicit read/reference evidence");
    }
    const referenced = staticCount > 0 || runtimeReads > 0 || pointerTableRefs.length > 0;
    let confidence: DataMapConfidence;
    if (
      referenced &&
      draft.nullTerminated &&
      draft.text.length >= 5 &&
      draft.letters >= 3 &&
      (draft.spaces > 0 || draft.lowercase > 0 || draft.letters >= 5) &&
      !draft.insideCode
    ) {
      confidence = "high";
    } else if (
      (!draft.insideCode && draft.text.length >= 5 && draft.letters >= 3) ||
      (referenced && draft.text.length >= normalized.minTextLength)
    ) {
      confidence = draft.insideCode ? (referenced ? "medium" : "low") : "medium";
    } else {
      confidence = "low";
    }
    const phraseScore =
      (draft.spaces > 0 ? 4 : 0) +
      (draft.lowercase > 0 ? 3 : 0) +
      (draft.nullTerminated ? 2 : 0) +
      (referenced ? 5 : 0) +
      Math.min(4, Math.floor(draft.letters / 4)) +
      (draft.insideCode ? -5 : 0);
    const candidate: DataMapTextCandidate = {
      id: `text_${hexAddress(draft.address)}`,
      address: draft.address,
      hexAddress: hexAddress(draft.address),
      byteLength: draft.byteLength,
      rawLength: draft.rawLength,
      encoding: "ascii",
      text: draft.text,
      nullTerminated: draft.nullTerminated,
      runtimeReads,
      references: refs,
      evidence,
      confidence,
    };
    results.push({ candidate, score: phraseScore });
  }
  results.sort(
    (a, b) =>
      confidenceRank(b.candidate.confidence) - confidenceRank(a.candidate.confidence) ||
      b.score - a.score ||
      b.candidate.byteLength - a.candidate.byteLength ||
      a.candidate.address - b.candidate.address,
  );
  if (results.length > normalized.maxTexts) {
    warnings.push(
      `Text candidates truncated to ${normalized.maxTexts} of ${results.length}`,
    );
  }
  return results
    .slice(0, normalized.maxTexts)
    .map((item) => item.candidate)
    .sort((a, b) => a.address - b.address);
}

// ---------------------------------------------------------------------------
// Правила: immediate-константы в контексте чтения памяти
// ---------------------------------------------------------------------------

function classifyRuleRole(mnemonic: string): RuleRole {
  if (mnemonic === "cmpi" || mnemonic === "cmp" || mnemonic === "cmpa" || mnemonic === "chk") {
    return "threshold";
  }
  if (mnemonic === "andi" || mnemonic === "ori" || mnemonic === "eori") return "mask";
  if (
    mnemonic === "addq" ||
    mnemonic === "subq" ||
    mnemonic === "addi" ||
    mnemonic === "subi" ||
    mnemonic === "add" ||
    mnemonic === "sub" ||
    mnemonic === "adda" ||
    mnemonic === "suba"
  ) {
    return "modifier";
  }
  return "constant";
}

function buildRuleCandidates(
  functions: FunctionCode[],
  staticAnalysis: ReturnType<typeof collectStaticAnalysis>,
  dynamic: DynamicReadStats,
  normalized: NormalizedOptions,
  romLength: number,
  warnings: string[],
): DataMapRuleCandidate[] {
  const staticRefsByInstruction = new Map<number, StaticRefSite[]>();
  for (const ref of staticAnalysis.staticRefs) {
    const list = staticRefsByInstruction.get(ref.instructionAddress) ?? [];
    list.push(ref);
    staticRefsByInstruction.set(ref.instructionAddress, list);
  }
  const runtimeReadsByInstruction = new Map<number, { count: number; addresses: Map<number, number> }>();
  for (const [site, stats] of dynamic.bySite) {
    runtimeReadsByInstruction.set(site, { count: stats.readCount, addresses: stats.addresses });
  }
  interface RuleAggregate {
    value: number;
    size: 1 | 2 | 4;
    occurrences: DataMapRuleOccurrence[];
  }
  const aggregates = new Map<string, RuleAggregate>();

  for (const fn of functions) {
    for (let instructionIndex = 0; instructionIndex < fn.instructions.length; instructionIndex++) {
      const { inst } = fn.instructions[instructionIndex];
      const runtimeAtInst = runtimeReadsByInstruction.get(inst.address);
      const staticAtInst = staticRefsByInstruction.get(inst.address) ?? [];
      const readsMemoryAtInst =
        runtimeAtInst !== undefined || staticAtInst.length > 0 || inst.dataRefs.length > 0;
      if (inst.immediates.length === 0) continue;
      let memoryContext: RuleMemoryContext = "none";
      let pairedInstructionAddress: number | null = null;
      let contextDetail: string | null = null;
      if (readsMemoryAtInst) {
        memoryContext = runtimeAtInst !== undefined ? "runtime-read" : "static-ref";
        pairedInstructionAddress = inst.address;
        contextDetail =
          runtimeAtInst !== undefined
            ? `instruction also reads memory at runtime (${runtimeAtInst.count} read(s))`
            : `instruction also references memory${staticAtInst[0] ? ` (${hexAddress(staticAtInst[0].targetAddress)})` : ""}`;
      } else {
        // Ищем чтение памяти среди до 4 предыдущих инструкций функции.
        const lookback = fn.instructions
          .slice(Math.max(0, instructionIndex - 4), instructionIndex)
          .reverse();
        for (const previous of lookback) {
          const runtimePrev = runtimeReadsByInstruction.get(previous.inst.address);
          const staticPrev = staticRefsByInstruction.get(previous.inst.address) ?? [];
          if (runtimePrev) {
            memoryContext = "runtime-read";
            pairedInstructionAddress = previous.inst.address;
            const firstAddress = [...runtimePrev.addresses.keys()].sort((a, b) => a - b)[0];
            contextDetail = `after runtime memory read at ${hexAddress(previous.inst.address)}${
              firstAddress !== undefined ? ` (${hexAddress(firstAddress)})` : ""
            }`;
            break;
          }
          if (staticPrev.length > 0 || previous.inst.dataRefs.length > 0) {
            memoryContext = "static-ref";
            pairedInstructionAddress = previous.inst.address;
            const target = staticPrev[0]?.targetAddress ?? previous.inst.dataRefs[0]?.targetAddress;
            contextDetail = `after memory reference at ${hexAddress(previous.inst.address)}${
              target !== undefined ? ` (${hexAddress(target)})` : ""
            }`;
            break;
          }
        }
      }
      for (const immediate of inst.immediates) {
        const value = maskImmediate(immediate.value, immediate.size);
        if (value === 0 || value === 1) continue;
        // Адреса ROM/железа (например, MOVEA #$2000 или порт 0xC00004) — не правило.
        const looksLikeAddress =
          (value & 1) === 0 &&
          value >= CODE_START_MIN &&
          (value < romLength || (value >= 0xa00000 && value <= 0xffffff));
        if (looksLikeAddress) continue;
        const role = classifyRuleRole(inst.mnemonic);
        const occurrenceEvidence: string[] = [];
        const signed = signedValue(value, immediate.size);
        occurrenceEvidence.push(
          `${inst.mnemonic} immediate ${hexAddress(value, immediate.size * 2)} (${signed}) at ${hexAddress(inst.address)}`,
        );
        if (contextDetail) occurrenceEvidence.push(contextDetail);
        const occurrence: DataMapRuleOccurrence = {
          functionKey: fn.key,
          instructionAddress: inst.address,
          hexInstructionAddress: hexAddress(inst.address),
          mnemonic: inst.mnemonic,
          role,
          size: immediate.size,
          value,
          signedValue: signed,
          memoryContext,
          pairedInstructionAddress,
          evidence: occurrenceEvidence,
        };
        const key = `${immediate.size}:${value}`;
        let aggregate = aggregates.get(key);
        if (!aggregate) {
          aggregate = { value, size: immediate.size, occurrences: [] };
          aggregates.set(key, aggregate);
        }
        aggregate.occurrences.push(occurrence);
      }
    }
  }

  const candidates: Array<{ candidate: DataMapRuleCandidate; score: number }> = [];
  for (const aggregate of aggregates.values()) {
    const occurrences = aggregate.occurrences.sort(
      (a, b) =>
        a.instructionAddress - b.instructionAddress ||
        a.functionKey.localeCompare(b.functionKey) ||
        a.mnemonic.localeCompare(b.mnemonic),
    );
    const roleCounts = new Map<RuleRole, number>();
    for (const occurrence of occurrences) {
      roleCounts.set(occurrence.role, (roleCounts.get(occurrence.role) ?? 0) + 1);
    }
    const roleOrder: RuleRole[] = ["threshold", "mask", "modifier", "constant"];
    let role: RuleRole = occurrences[0].role;
    let bestRoleCount = -1;
    for (const candidateRole of roleOrder) {
      const count = roleCounts.get(candidateRole) ?? 0;
      if (count > bestRoleCount) {
        bestRoleCount = count;
        role = candidateRole;
      }
    }
    const readContextCount = occurrences.filter((o) => o.memoryContext !== "none").length;
    const runtimeContextCount = occurrences.filter((o) => o.memoryContext === "runtime-read").length;
    const functionCount = new Set(occurrences.map((o) => o.functionKey)).size;
    let confidence: DataMapConfidence = "low";
    if (
      ((role === "threshold" || role === "mask") && readContextCount > 0) ||
      (readContextCount > 0 && functionCount >= 2)
    ) {
      confidence = "high";
    } else if (readContextCount > 0 || occurrences.length >= 2) {
      confidence = "medium";
    }
    const evidence: string[] = [
      `value ${hexAddress(aggregate.value, aggregate.size * 2)} (${signedValue(aggregate.value, aggregate.size)}) appears ${occurrences.length} time(s) in ${functionCount} function(s)`,
      `role: ${role}; memory-context occurrences: ${readContextCount} (runtime ${runtimeContextCount})`,
    ];
    const contextSites = occurrences.slice(0, 3).map((o) => {
      const context = o.memoryContext === "none" ? "" : ` [${o.memoryContext}]`;
      return `${hexAddress(o.instructionAddress)} ${o.mnemonic}${context}`;
    });
    evidence.push(`sites: ${contextSites.join(", ")}`);
    const candidate: DataMapRuleCandidate = {
      id: `rule_${hexAddress(aggregate.value, aggregate.size * 2)}_${aggregate.size}`,
      value: aggregate.value,
      signedValue: signedValue(aggregate.value, aggregate.size),
      hexValue: hexAddress(aggregate.value, aggregate.size * 2),
      size: aggregate.size,
      role,
      occurrenceCount: occurrences.length,
      readContextCount,
      functionCount,
      occurrences,
      evidence,
      confidence,
    };
    const score =
      confidenceRank(confidence) * 1_000_000 +
      readContextCount * 10_000 +
      runtimeContextCount * 2_000 +
      occurrences.length * 100 +
      // Предпочитаем более длинные/выразительные immediate при равенстве.
      aggregate.size;
    candidates.push({ candidate, score });
  }
  candidates.sort(
    (a, b) =>
      b.score - a.score ||
      a.candidate.size - b.candidate.size ||
      a.candidate.value - b.candidate.value ||
      a.candidate.id.localeCompare(b.candidate.id),
  );
  if (candidates.length > normalized.maxRules) {
    warnings.push(`Rule candidates truncated to ${normalized.maxRules} of ${candidates.length}`);
  }
  return candidates
    .slice(0, normalized.maxRules)
    .map((item) => item.candidate)
    .sort(
      (a, b) =>
        confidenceRank(b.confidence) - confidenceRank(a.confidence) ||
        b.readContextCount - a.readContextCount ||
        b.occurrenceCount - a.occurrenceCount ||
        a.value - b.value ||
        a.size - b.size,
    );
}

// ---------------------------------------------------------------------------
// Основная функция
// ---------------------------------------------------------------------------

/**
 * Строит карту данных/текстов/правил ROM без game-конфига.
 * Статические ссылки и индексные обращения берутся из карты кода (10.1),
 * память чтений — из детерминированной fuzz-трассы встроенного эмулятора.
 */
export function analyzeRomDataMap(rom: Uint8Array, options: DataMapOptions = {}): DataMapReport {
  if (!(rom instanceof Uint8Array) || rom.length < 0x200) {
    throw new Error("ROM must be a Uint8Array of at least 0x200 bytes");
  }
  const normalized = normalizeOptions(options);
  const warnings: string[] = [];
  const codeMap = analyzeRomCodeMap(rom, { fuzz: false });
  const staticAnalysis = collectStaticAnalysis(rom, codeMap);

  const codeRanges = buildCodeRanges(staticAnalysis.functions);
  const instructionOwner = new Map<number, string>();
  for (const fn of staticAnalysis.functions) {
    for (const entry of fn.instructions) instructionOwner.set(entry.inst.address, fn.key);
  }
  const functionLookup = (address: number): string | null =>
    instructionOwner.get(address) ?? null;

  const dynamic = collectDynamicReads(rom, normalized, warnings);
  for (const warning of dynamic.warnings) {
    if (!warnings.includes(warning)) warnings.push(warning);
  }

  const textDrafts = scanTextDrafts(rom, normalized, codeRanges);
  const textRanges = buildTextRanges(textDrafts);
  const tableDrafts = buildTableDrafts(
    rom,
    normalized,
    codeMap,
    staticAnalysis,
    dynamic,
    textRanges,
    codeRanges,
  );
  const builtTables: BuiltTable[] = [];
  for (const draft of tableDrafts) {
    const built = finalizeTable(rom, draft, functionLookup);
    if (built) builtTables.push(built);
  }
  builtTables.sort(
    (a, b) =>
      confidenceRank(b.candidate.confidence) - confidenceRank(a.candidate.confidence) ||
      b.candidate.readPattern.runtimeReads - a.candidate.readPattern.runtimeReads ||
      b.candidate.elementCount - a.candidate.elementCount ||
      a.candidate.address - b.candidate.address,
  );
  if (builtTables.length > normalized.maxTables) {
    warnings.push(`Table candidates truncated to ${normalized.maxTables} of ${builtTables.length}`);
  }
  const selectedTables = builtTables
    .slice(0, normalized.maxTables)
    .sort((a, b) => a.candidate.address - b.candidate.address);
  const tables = selectedTables.map((item) => item.candidate);
  const pointerTables = selectedTables
    .filter((item) => item.candidate.role === "pointer-table")
    .map((item) => ({
      id: item.candidate.id,
      start: item.candidate.address,
      end: item.candidate.endAddress,
      stride: item.candidate.recordStride,
    }));

  const texts = buildTextCandidates(
    textDrafts,
    rom,
    normalized,
    staticAnalysis.staticRefs,
    dynamic,
    pointerTables,
    functionLookup,
    warnings,
  );
  const rules = buildRuleCandidates(
    staticAnalysis.functions,
    staticAnalysis,
    dynamic,
    normalized,
    rom.length,
    warnings,
  );

  const tableCounts = {
    "data-table": 0,
    "record-table": 0,
    "pointer-table": 0,
    "lookup-table": 0,
  };
  for (const table of tables) tableCounts[table.role]++;
  const summary: DataMapSummary = {
    tableCount: tables.length,
    dataTableCount: tableCounts["data-table"],
    recordTableCount: tableCounts["record-table"],
    pointerTableCount: tableCounts["pointer-table"],
    lookupTableCount: tableCounts["lookup-table"],
    textCount: texts.length,
    ruleCount: rules.length,
    ruleReadContextCount: rules.reduce((sum, rule) => sum + rule.readContextCount, 0),
    referencedTextCount: texts.filter((text) => text.references.length > 0).length,
    runtimeRomReads: dynamic.fuzz.romReads,
    runtimeRomReadAddresses: dynamic.fuzz.uniqueRomReadAddresses,
    runtimeRomReadSites: dynamic.fuzz.readSites,
    fuzzTruncatedRuns: dynamic.fuzz.runs.filter((run) => run.truncated).length,
  };
  const report: DataMapReport = {
    schemaVersion: DATA_MAP_SCHEMA_VERSION,
    format: DATA_MAP_FORMAT,
    source: { engine: "ai-gen-reverser", version: DATA_MAP_SOURCE_VERSION },
    rom: { size: rom.length, sha256: sha256Hex(rom) },
    config: {
      maxTables: normalized.maxTables,
      maxTexts: normalized.maxTexts,
      maxRules: normalized.maxRules,
      minTextLength: normalized.minTextLength,
      maxTableSpanBytes: normalized.maxTableSpanBytes,
      maxStaticTableElements: normalized.maxStaticTableElements,
      fuzz: {
        iterations: normalized.fuzz.iterations,
        frames: normalized.fuzz.frames,
        seed: normalized.fuzz.seed,
        maxStepsPerRun: normalized.fuzz.maxStepsPerRun,
        region: normalized.fuzz.region,
        maxMemoryRecords: normalized.fuzz.maxMemoryRecords,
      },
    },
    codeMap: {
      functionCount: codeMap.functions.length,
      dataReferenceCount: staticAnalysis.allDataReferences.length,
      jumpTableCount: codeMap.jumpTables.length,
    },
    summary,
    tables,
    texts,
    rules,
    fuzz: dynamic.fuzz,
    warnings,
  };
  return report;
}

// ---------------------------------------------------------------------------
// zod-схема отчёта, валидация, хеш
// ---------------------------------------------------------------------------

const hexAddressSchema = z.string().regex(/^0x[0-9A-Fa-f]{4,8}$/);
const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/);
const nonNegativeInt = z.number().int().min(0);
const positiveInt = z.number().int().min(1);
const confidenceSchema = z.enum(["high", "medium", "low"]);
const elementSizeSchema = z.union([z.literal(1), z.literal(2), z.literal(4)]);
const roleSchema = z.enum(["data-table", "record-table", "pointer-table", "lookup-table"]);
const ruleRoleSchema = z.enum(["threshold", "mask", "modifier", "constant"]);

const tableReferenceSchema = z
  .object({
    kind: z.enum(["static-ref", "indexed-access", "runtime-read"]),
    functionKey: z.string().min(1).nullable(),
    instructionAddress: nonNegativeInt.nullable(),
    hexInstructionAddress: hexAddressSchema.nullable(),
    targetAddress: nonNegativeInt.optional(),
    scale: positiveInt.optional(),
    accessSize: elementSizeSchema.optional(),
    readCount: nonNegativeInt.optional(),
    evidence: z.string().min(1),
  })
  .strict();

const tableValueSchema = z
  .object({
    index: nonNegativeInt,
    address: nonNegativeInt,
    unsigned: nonNegativeInt,
    signed: z.number().int(),
  })
  .strict();

export const dataMapTableSchema = z
  .object({
    id: z.string().min(1),
    address: nonNegativeInt,
    hexAddress: hexAddressSchema,
    endAddress: nonNegativeInt,
    hexEndAddress: hexAddressSchema,
    byteLength: positiveInt,
    elementSize: elementSizeSchema,
    elementCount: positiveInt,
    recordStride: positiveInt,
    role: roleSchema,
    encoding: z.enum(["u8", "u16be", "u32be"]),
    valuesPreview: z.array(tableValueSchema),
    valueStats: z
      .object({
        min: nonNegativeInt,
        max: nonNegativeInt,
        distinct: positiveInt,
        zeroCount: nonNegativeInt,
        inRomPointerCount: nonNegativeInt,
      })
      .strict(),
    readPattern: z
      .object({
        runtimeReads: nonNegativeInt,
        distinctAddresses: nonNegativeInt,
        accessSizes: z.array(elementSizeSchema),
        observedStride: positiveInt.nullable(),
        readSites: nonNegativeInt,
      })
      .strict(),
    references: z.array(tableReferenceSchema),
    evidence: z.array(z.string().min(1)).min(1),
    confidence: confidenceSchema,
  })
  .strict();

const textReferenceSchema = z
  .object({
    kind: z.enum(["static-ref", "runtime-read", "table-pointer"]),
    functionKey: z.string().min(1).nullable(),
    instructionAddress: nonNegativeInt.nullable(),
    hexInstructionAddress: hexAddressSchema.nullable(),
    readCount: nonNegativeInt.optional(),
    tableId: z.string().min(1).optional(),
    evidence: z.string().min(1),
  })
  .strict();

export const dataMapTextSchema = z
  .object({
    id: z.string().min(1),
    address: nonNegativeInt,
    hexAddress: hexAddressSchema,
    byteLength: positiveInt,
    rawLength: positiveInt,
    encoding: z.literal("ascii"),
    text: z.string(),
    nullTerminated: z.boolean(),
    runtimeReads: nonNegativeInt,
    references: z.array(textReferenceSchema),
    evidence: z.array(z.string().min(1)).min(1),
    confidence: confidenceSchema,
  })
  .strict();

const ruleOccurrenceSchema = z
  .object({
    functionKey: z.string().min(1),
    instructionAddress: nonNegativeInt,
    hexInstructionAddress: hexAddressSchema,
    mnemonic: z.string().min(1),
    role: ruleRoleSchema,
    size: elementSizeSchema,
    value: nonNegativeInt,
    signedValue: z.number().int(),
    memoryContext: z.enum(["runtime-read", "static-ref", "none"]),
    pairedInstructionAddress: nonNegativeInt.nullable(),
    evidence: z.array(z.string().min(1)).min(1),
  })
  .strict();

export const dataMapRuleSchema = z
  .object({
    id: z.string().min(1),
    value: nonNegativeInt,
    signedValue: z.number().int(),
    hexValue: z.string().regex(/^0x[0-9A-Fa-f]{2,8}$/),
    size: elementSizeSchema,
    role: ruleRoleSchema,
    occurrenceCount: positiveInt,
    readContextCount: nonNegativeInt,
    functionCount: positiveInt,
    occurrences: z.array(ruleOccurrenceSchema),
    evidence: z.array(z.string().min(1)).min(1),
    confidence: confidenceSchema,
  })
  .strict();

const fuzzRunSchema = z
  .object({
    id: z.string().min(1),
    seed: nonNegativeInt,
    frames: nonNegativeInt,
    steps: nonNegativeInt,
    cycles: nonNegativeInt,
    stopReason: z.string().min(1),
    romReads: nonNegativeInt,
    uniqueRomReadAddresses: nonNegativeInt,
    readSites: nonNegativeInt,
    truncated: z.boolean(),
  })
  .strict();

const fuzzSummarySchema = z
  .object({
    enabled: z.boolean(),
    iterations: nonNegativeInt,
    frames: nonNegativeInt,
    seed: nonNegativeInt,
    maxStepsPerRun: positiveInt,
    region: z.enum(["ntsc", "pal"]),
    maxMemoryRecords: positiveInt,
    runs: z.array(fuzzRunSchema),
    romReads: nonNegativeInt,
    uniqueRomReadAddresses: nonNegativeInt,
    readSites: nonNegativeInt,
  })
  .strict();

const summarySchema = z
  .object({
    tableCount: nonNegativeInt,
    dataTableCount: nonNegativeInt,
    recordTableCount: nonNegativeInt,
    pointerTableCount: nonNegativeInt,
    lookupTableCount: nonNegativeInt,
    textCount: nonNegativeInt,
    ruleCount: nonNegativeInt,
    ruleReadContextCount: nonNegativeInt,
    referencedTextCount: nonNegativeInt,
    runtimeRomReads: nonNegativeInt,
    runtimeRomReadAddresses: nonNegativeInt,
    runtimeRomReadSites: nonNegativeInt,
    fuzzTruncatedRuns: nonNegativeInt,
  })
  .strict();

export const dataMapReportSchema = z
  .object({
    schemaVersion: z.literal(DATA_MAP_SCHEMA_VERSION),
    format: z.literal(DATA_MAP_FORMAT),
    source: z.object({ engine: z.string().min(1), version: z.string().min(1) }).strict(),
    rom: z.object({ size: positiveInt, sha256: sha256Schema }).strict(),
    config: z
      .object({
        maxTables: positiveInt,
        maxTexts: positiveInt,
        maxRules: positiveInt,
        minTextLength: positiveInt,
        maxTableSpanBytes: positiveInt,
        maxStaticTableElements: positiveInt,
        fuzz: z
          .object({
            iterations: nonNegativeInt,
            frames: nonNegativeInt,
            seed: nonNegativeInt,
            maxStepsPerRun: positiveInt,
            region: z.enum(["ntsc", "pal"]),
            maxMemoryRecords: positiveInt,
          })
          .strict(),
      })
      .strict(),
    codeMap: z
      .object({
        functionCount: nonNegativeInt,
        dataReferenceCount: nonNegativeInt,
        jumpTableCount: nonNegativeInt,
      })
      .strict(),
    summary: summarySchema,
    tables: z.array(dataMapTableSchema),
    texts: z.array(dataMapTextSchema),
    rules: z.array(dataMapRuleSchema),
    fuzz: fuzzSummarySchema,
    warnings: z.array(z.string().min(1)),
  })
  .strict()
  .superRefine((report, ctx) => {
    const addIssue = (path: Array<string | number>, message: string): void => {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path, message });
    };
    const tableIds = new Set<string>();
    report.tables.forEach((table, index) => {
      if (tableIds.has(table.id)) addIssue(["tables", index, "id"], `duplicate table id ${table.id}`);
      tableIds.add(table.id);
      if (table.endAddress <= table.address) {
        addIssue(["tables", index, "endAddress"], "endAddress must be greater than address");
      }
      if (table.byteLength !== table.endAddress - table.address) {
        addIssue(["tables", index, "byteLength"], "byteLength must equal endAddress - address");
      }
      if (table.endAddress > report.rom.size) {
        addIssue(["tables", index, "endAddress"], "table exceeds ROM size");
      }
      if (table.elementCount < table.valuesPreview.length) {
        addIssue(["tables", index, "valuesPreview"], "valuesPreview exceeds elementCount");
      }
      if (table.recordStride < table.elementSize) {
        addIssue(["tables", index, "recordStride"], "recordStride must be >= elementSize");
      }
      table.valuesPreview.forEach((value, valueIndex) => {
        if (value.index !== valueIndex) {
          addIssue(
            ["tables", index, "valuesPreview", valueIndex, "index"],
            "valuesPreview indices must be sequential from 0",
          );
        }
      });
    });
    const textIds = new Set<string>();
    report.texts.forEach((text, index) => {
      if (textIds.has(text.id)) addIssue(["texts", index, "id"], `duplicate text id ${text.id}`);
      textIds.add(text.id);
      if (text.byteLength !== text.text.length) {
        addIssue(["texts", index, "byteLength"], "byteLength must equal ASCII text length");
      }
      if (text.address + text.byteLength > report.rom.size) {
        addIssue(["texts", index, "byteLength"], "text exceeds ROM size");
      }
      if (text.nullTerminated && text.rawLength !== text.byteLength + 1) {
        addIssue(["texts", index, "rawLength"], "null-terminated rawLength must be byteLength + 1");
      }
      if (!text.nullTerminated && text.rawLength !== text.byteLength) {
        addIssue(["texts", index, "rawLength"], "rawLength must equal byteLength without null terminator");
      }
    });
    const ruleIds = new Set<string>();
    let contextTotal = 0;
    report.rules.forEach((rule, index) => {
      if (ruleIds.has(rule.id)) addIssue(["rules", index, "id"], `duplicate rule id ${rule.id}`);
      ruleIds.add(rule.id);
      if (rule.occurrences.length !== rule.occurrenceCount) {
        addIssue(["rules", index, "occurrenceCount"], "occurrenceCount must match occurrences.length");
      }
      if (rule.occurrences.length === 0) {
        addIssue(["rules", index, "occurrences"], "rule must have at least one occurrence");
      }
      const functions = new Set(rule.occurrences.map((o) => o.functionKey));
      if (functions.size !== rule.functionCount) {
        addIssue(["rules", index, "functionCount"], "functionCount must match occurrences");
      }
      const readContext = rule.occurrences.filter((o) => o.memoryContext !== "none").length;
      if (readContext !== rule.readContextCount) {
        addIssue(["rules", index, "readContextCount"], "readContextCount must match occurrences");
      }
      contextTotal += readContext;
      rule.occurrences.forEach((occurrence, occurrenceIndex) => {
        if (occurrence.size !== rule.size || occurrence.value !== rule.value) {
          addIssue(
            ["rules", index, "occurrences", occurrenceIndex],
            "occurrence value/size must match parent rule",
          );
        }
        if (occurrence.signedValue !== signedValue(occurrence.value, occurrence.size)) {
          addIssue(
            ["rules", index, "occurrences", occurrenceIndex, "signedValue"],
            "signedValue does not match value/size",
          );
        }
      });
      if (rule.signedValue !== signedValue(rule.value, rule.size)) {
        addIssue(["rules", index, "signedValue"], "signedValue does not match value/size");
      }
    });
    const roleCounts: Record<DataTableRole, number> = {
      "data-table": 0,
      "record-table": 0,
      "pointer-table": 0,
      "lookup-table": 0,
    };
    for (const table of report.tables) roleCounts[table.role]++;
    if (report.summary.tableCount !== report.tables.length) {
      addIssue(["summary", "tableCount"], "tableCount must match tables.length");
    }
    if (report.summary.dataTableCount !== roleCounts["data-table"]) {
      addIssue(["summary", "dataTableCount"], "dataTableCount must match tables");
    }
    if (report.summary.recordTableCount !== roleCounts["record-table"]) {
      addIssue(["summary", "recordTableCount"], "recordTableCount must match tables");
    }
    if (report.summary.pointerTableCount !== roleCounts["pointer-table"]) {
      addIssue(["summary", "pointerTableCount"], "pointerTableCount must match tables");
    }
    if (report.summary.lookupTableCount !== roleCounts["lookup-table"]) {
      addIssue(["summary", "lookupTableCount"], "lookupTableCount must match tables");
    }
    if (report.summary.textCount !== report.texts.length) {
      addIssue(["summary", "textCount"], "textCount must match texts.length");
    }
    if (report.summary.ruleCount !== report.rules.length) {
      addIssue(["summary", "ruleCount"], "ruleCount must match rules.length");
    }
    if (report.summary.ruleReadContextCount !== contextTotal) {
      addIssue(["summary", "ruleReadContextCount"], "ruleReadContextCount must match rules");
    }
    if (report.summary.referencedTextCount !== report.texts.filter((t) => t.references.length > 0).length) {
      addIssue(["summary", "referencedTextCount"], "referencedTextCount must match texts");
    }
    if (report.fuzz.enabled) {
      if (report.fuzz.runs.length !== report.fuzz.iterations) {
        addIssue(["fuzz", "runs"], "fuzz.runs length must match iterations when enabled");
      }
    } else if (report.fuzz.runs.length !== 0 || report.fuzz.iterations !== 0) {
      addIssue(["fuzz"], "disabled fuzz must have no runs and iterations 0");
    }
    const runReads = report.fuzz.runs.reduce((sum, run) => sum + run.romReads, 0);
    if (report.fuzz.romReads !== runReads) {
      addIssue(["fuzz", "romReads"], "fuzz.romReads must match runs");
    }
    if (report.summary.runtimeRomReads !== report.fuzz.romReads) {
      addIssue(["summary", "runtimeRomReads"], "runtimeRomReads must match fuzz.romReads");
    }
    if (report.summary.runtimeRomReadAddresses !== report.fuzz.uniqueRomReadAddresses) {
      addIssue(
        ["summary", "runtimeRomReadAddresses"],
        "runtimeRomReadAddresses must match fuzz.uniqueRomReadAddresses",
      );
    }
    if (report.summary.runtimeRomReadSites !== report.fuzz.readSites) {
      addIssue(["summary", "runtimeRomReadSites"], "runtimeRomReadSites must match fuzz.readSites");
    }
    if (
      report.summary.fuzzTruncatedRuns !==
      report.fuzz.runs.filter((run) => run.truncated).length
    ) {
      addIssue(
        ["summary", "fuzzTruncatedRuns"],
        "fuzzTruncatedRuns must match truncated runs",
      );
    }
  });

export class DataMapValidationError extends Error {
  readonly errors: string[];
  constructor(errors: string[]) {
    super(`Invalid data map: ${errors.join("; ")}`);
    this.name = "DataMapValidationError";
    this.errors = errors;
  }
}

export type DataMapValidationResult =
  | { success: true; report: DataMapReport }
  | { success: false; errors: string[] };

export function validateDataMapReport(value: unknown): DataMapValidationResult {
  const parsed = dataMapReportSchema.safeParse(value);
  if (parsed.success) return { success: true, report: parsed.data as DataMapReport };
  return {
    success: false,
    errors: parsed.error.issues.map((issue) => {
      const where = issue.path.length > 0 ? issue.path.join(".") : "(root)";
      return `${where}: ${issue.message}`;
    }),
  };
}

export function parseDataMapReport(value: unknown): DataMapReport {
  const result = validateDataMapReport(value);
  if (!result.success) throw new DataMapValidationError(result.errors);
  return result.report;
}

export function parseDataMapReportJson(json: string): DataMapReport {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch (error) {
    throw new DataMapValidationError([
      `invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
    ]);
  }
  return parseDataMapReport(value);
}

export function stringifyDataMapReport(report: DataMapReport, pretty = true): string {
  return JSON.stringify(report, null, pretty ? 2 : 0);
}

/** Детерминированный хеш отчёта (SHA-256 канонического JSON). */
export function computeDataMapHash(report: DataMapReport): string {
  return sha256Hex(canonicalJson(report));
}
