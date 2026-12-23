// Этап 10.1: карта кода/данных ROM без game-конфига.
// Детерминированный обход от векторов 68000, прямых JSR/BSR/JMP/Bcc, jump-таблиц;
// границы функций, прямые/косвенные вызовы, ссылки на данные и кандидаты имён.
// Дополнительно покрытие расширяется детерминированными fuzz-входами (collectCodeCoverage эмулятора).
// Браузерно-безопасный модуль (без Node-builtins): sha256 из contracts/content-hash, эмулятор из core.

import { z } from "zod";
import { canonicalJson, sha256Hex } from "@ai-gen-reverser/contracts/content-hash.js";
import { defaultFunctionName } from "./m68k.js";
import {
  runM68kEmulator,
  type EmulatorInputFrame,
  type M68kStopReason,
} from "./m68k-emulator.js";

export const CODE_MAP_SCHEMA_VERSION = 1 as const;
export const CODE_MAP_FORMAT = "code-map" as const;

export const DEFAULT_CODE_MAP_MAX_FUNCTIONS = 2048;
export const DEFAULT_CODE_MAP_MAX_INSTRUCTIONS = 200_000;
export const DEFAULT_CODE_MAP_MAX_INSTRUCTIONS_PER_FUNCTION = 20_000;
export const DEFAULT_CODE_MAP_MAX_JUMP_TABLE_ENTRIES = 128;
export const DEFAULT_CODE_MAP_FUZZ_ITERATIONS = 6;
export const DEFAULT_CODE_MAP_FUZZ_FRAMES = 8;
export const DEFAULT_CODE_MAP_FUZZ_SEED = 0x5eed1234;
export const DEFAULT_CODE_MAP_MAX_STEPS_PER_RUN = 250_000;
export const MAX_CODE_MAP_FUZZ_ITERATIONS = 64;
export const MAX_CODE_MAP_FUZZ_FRAMES = 120;
export const MAX_CODE_MAP_FUZZ_STEPS_PER_RUN = 5_000_000;
export const MAX_CODE_MAP_FUNCTIONS_LIMIT = 100_000;
export const MAX_CODE_MAP_INSTRUCTIONS_LIMIT = 2_000_000;

const DEFAULT_CYCLES_PER_FRAME = 127_856;
const CODE_START_MIN = 0x200;
const ADDRESS_MASK = 0xffffff;
const WORK_RAM_START = 0xff0000;
const WORK_RAM_END = 0xffffff;

export type CodeMapEntrySource = "vector" | "call" | "jump-table" | "fuzz";
export type CodeMapConfidence = "high" | "medium" | "low";
export type CodeMapRegion = "rom" | "ram" | "io" | "other";

export interface CodeMapOptions {
  maxFunctions?: number;
  maxInstructions?: number;
  maxInstructionsPerFunction?: number;
  maxJumpTableEntries?: number;
  /** false — только статическая карта, без fuzz-прогонов. */
  fuzz?: boolean | CodeMapFuzzOptions;
}

export interface CodeMapFuzzOptions {
  iterations?: number;
  frames?: number;
  seed?: number;
  maxStepsPerRun?: number;
  region?: "ntsc" | "pal";
}

export interface CodeMapVector {
  index: number;
  name: string;
  address: number;
  hexAddress: string;
  isCodeTarget: boolean;
}

export interface CodeMapEntryPoint {
  address: number;
  hexAddress: string;
  source: CodeMapEntrySource;
  vectorIndex?: number;
  label?: string;
}

export interface CodeMapDirectCall {
  functionKey: string;
  instructionAddress: number;
  targetAddress: number;
  mnemonic: "jsr" | "bsr" | "jmp";
  kind: "call" | "tail";
  resolvedFunctionKey: string | null;
}

export interface CodeMapIndirectCall {
  functionKey: string;
  instructionAddress: number;
  mnemonic: "jsr" | "jmp";
  operand: string;
  resolvedTargets: number[];
}

export interface CodeMapJumpTableEntry {
  index: number;
  rawValue: number;
  targetAddress: number;
}

export interface CodeMapJumpTable {
  functionKey: string;
  instructionAddress: number;
  tableAddress: number;
  entrySize: 2 | 4;
  interpretation: "absolute32" | "signed16-relative";
  relativeBase: number | null;
  entryCount: number;
  entries: CodeMapJumpTableEntry[];
  targets: number[];
}

export interface CodeMapDataReference {
  functionKey: string;
  instructionAddress: number;
  kind: "abs" | "pcrel";
  targetAddress: number;
  width: "w" | "l";
  region: CodeMapRegion;
  portName?: string;
}

export interface CodeMapDataRegion {
  startAddress: number;
  endAddress: number;
  kind: "jump-table" | "referenced-data";
  evidence: string;
}

export interface CodeMapNameCandidate {
  name: string;
  confidence: CodeMapConfidence;
  evidence: string[];
}

export interface CodeMapFunction {
  key: string;
  address: number;
  hexAddress: string;
  endAddress: number;
  hexEndAddress: string;
  instructionCount: number;
  entrySources: CodeMapEntrySource[];
  vectorIndices: number[];
  directCalls: Array<Omit<CodeMapDirectCall, "functionKey">>;
  indirectCalls: Array<Omit<CodeMapIndirectCall, "functionKey">>;
  jumpTableSites: number[];
  nameCandidates: CodeMapNameCandidate[];
  reachedByFuzz: boolean;
  fuzzHitInstructions: number;
}

export interface CodeMapFuzzRun {
  id: string;
  seed: number;
  frames: number;
  steps: number;
  cycles: number;
  stopReason: M68kStopReason;
  uniqueExecutedAddresses: number;
  executedRomAddresses: number;
  hits: number;
}

export interface CodeMapFuzzSummary {
  enabled: boolean;
  iterations: number;
  frames: number;
  seed: number;
  maxStepsPerRun: number;
  region: "ntsc" | "pal";
  runs: CodeMapFuzzRun[];
  uniqueExecutedAddresses: number;
  executedRomAddresses: number;
  discoveredEntryPoints: number[];
}

export interface CodeMapCoverage {
  functionCount: number;
  instructionCount: number;
  directCallCount: number;
  indirectCallCount: number;
  resolvedIndirectCallCount: number;
  jumpTableCount: number;
  dataReferenceCount: number;
  fuzzExecutedInstructions: number;
  fuzzExecutedRomInstructions: number;
  fuzzCoveredStaticInstructions: number;
  fuzzDiscoveredEntryPoints: number;
  functionsReachedByFuzz: number;
  functionCoverageRatio: number;
}

export interface CodeMapReport {
  schemaVersion: 1;
  format: "code-map";
  rom: { size: number; sha256: string };
  config: {
    maxFunctions: number;
    maxInstructions: number;
    maxInstructionsPerFunction: number;
    maxJumpTableEntries: number;
    fuzz: {
      iterations: number;
      frames: number;
      seed: number;
      maxStepsPerRun: number;
      region: "ntsc" | "pal";
    };
  };
  vectors: CodeMapVector[];
  entryPoints: CodeMapEntryPoint[];
  functions: CodeMapFunction[];
  directCalls: CodeMapDirectCall[];
  indirectCalls: CodeMapIndirectCall[];
  unresolvedTargets: string[];
  jumpTables: CodeMapJumpTable[];
  dataReferences: CodeMapDataReference[];
  dataRegions: CodeMapDataRegion[];
  coverage: CodeMapCoverage;
  fuzz: CodeMapFuzzSummary;
  warnings: string[];
}

// ---------------------------------------------------------------------------
// Векторы 68000
// ---------------------------------------------------------------------------

export const M68K_VECTOR_NAMES: readonly string[] = [
  "initialSSP",
  "resetPC",
  "busError",
  "addressError",
  "illegalInstruction",
  "divideByZero",
  "chk",
  "trapv",
  "privilegeViolation",
  "trace",
  "lineA",
  "lineF",
  "reserved12",
  "reserved13",
  "reserved14",
  "reserved15",
  "reserved16",
  "reserved17",
  "reserved18",
  "reserved19",
  "reserved20",
  "reserved21",
  "reserved22",
  "reserved23",
  "spuriousInterrupt",
  "interruptLevel1",
  "interruptLevel2",
  "interruptLevel3",
  "interruptLevel4",
  "interruptLevel5",
  "interruptLevel6",
  "interruptLevel7",
];

export function vectorName(index: number): string {
  return M68K_VECTOR_NAMES[index] ?? `vector${index}`;
}

function hexAddress(value: number, width = 6): string {
  return `0x${(value >>> 0).toString(16).toUpperCase().padStart(width, "0")}`;
}

function readU16(rom: Uint8Array, offset: number): number | null {
  if (offset < 0 || offset + 2 > rom.length) return null;
  return ((rom[offset] << 8) | rom[offset + 1]) & 0xffff;
}

function readU32(rom: Uint8Array, offset: number): number | null {
  if (offset < 0 || offset + 4 > rom.length) return null;
  return (
    ((rom[offset] << 24) |
      (rom[offset + 1] << 16) |
      (rom[offset + 2] << 8) |
      rom[offset + 3]) >>>
    0
  );
}

function signExtend8(value: number): number {
  return ((value & 0xff) << 24) >> 24;
}

function signExtend16(value: number): number {
  return ((value & 0xffff) << 16) >> 16;
}

function maskAddress(value: number): number {
  return value & ADDRESS_MASK;
}

function isCodeAddress(rom: Uint8Array, address: number): boolean {
  return (
    Number.isInteger(address) &&
    address >= CODE_START_MIN &&
    address < rom.length &&
    (address & 1) === 0
  );
}

function vectorTargets(rom: Uint8Array): CodeMapVector[] {
  const vectors: CodeMapVector[] = [];
  for (let index = 0; index < M68K_VECTOR_NAMES.length; index++) {
    const raw = readU32(rom, index * 4);
    const address = raw === null ? 0 : index === 0 ? raw : maskAddress(raw);
    const isCodeTarget = index >= 1 && raw !== null && isCodeAddress(rom, address);
    vectors.push({
      index,
      name: vectorName(index),
      address,
      hexAddress: hexAddress(address),
      isCodeTarget,
    });
  }
  return vectors;
}

// ---------------------------------------------------------------------------
// Лёгкий декодер 68000: длина инструкции, управление, операнды EA, ссылки
// ---------------------------------------------------------------------------

type DecodedKind =
  | "normal"
  | "bra"
  | "bcc"
  | "bsr"
  | "dbcc"
  | "jsr-direct"
  | "jsr-indirect"
  | "jmp-direct"
  | "jmp-indirect"
  | "rts"
  | "rte"
  | "rtr"
  | "stop"
  | "trap"
  | "illegal"
  | "unknown";

interface DecodedEa {
  mode: number;
  reg: number;
  kind:
    | "dreg"
    | "areg"
    | "indirect"
    | "postinc"
    | "predec"
    | "disp"
    | "indexed"
    | "abs"
    | "pcrel"
    | "immediate"
    | "invalid";
  absoluteAddress?: number;
  width?: "w" | "l";
  baseAn?: number;
  disp?: number;
  indexKind?: "d" | "a";
  indexReg?: number;
  indexSize?: "w" | "l";
  scale?: number;
  pcrel?: boolean;
  indexedBase?: number;
  immediateValue?: number;
}

interface DecodedInstruction {
  address: number;
  length: number;
  word: number;
  kind: DecodedKind;
  mnemonic: string;
  branchTarget?: number;
  transferTarget?: number;
  indirectEa?: DecodedEa;
  dataRefs: Array<{
    kind: "abs" | "pcrel";
    targetAddress: number;
    width: "w" | "l";
  }>;
  displacements: number[];
  indexedEas: DecodedEa[];
  leaConstant?: { reg: number; value: number };
  destAn?: number;
  writesAn?: number;
  mathOp: boolean;
  truncated: boolean;
  /** Этап 10.3: размер операнда (1/2/4; 0 — не определён). */
  operandSize: 0 | 1 | 2 | 4;
  /** Этап 10.3: непосредственные значения инструкции (для кандидатов-правил). */
  immediates: Array<{ value: number; size: 1 | 2 | 4 }>;
}

class CodeCursor {
  offset = 2;
  truncated = false;

  constructor(
    private readonly rom: Uint8Array,
    private readonly instructionAddress: number,
  ) {}

  get pcAddress(): number {
    return maskAddress(this.instructionAddress + this.offset);
  }

  readWord(): number {
    const value = readU16(this.rom, this.instructionAddress + this.offset);
    this.offset += 2;
    if (value === null) {
      this.truncated = true;
      return 0;
    }
    return value;
  }

  readSignedWord(): number {
    return signExtend16(this.readWord());
  }

  readLong(): number {
    const value = readU32(this.rom, this.instructionAddress + this.offset);
    this.offset += 4;
    if (value === null) {
      this.truncated = true;
      return 0;
    }
    return value;
  }
}

interface DecodeContext {
  rom: Uint8Array;
  cursor: CodeCursor;
  dataRefs: DecodedInstruction["dataRefs"];
  displacements: number[];
  indexedEas: DecodedEa[];
}

function parseEa(
  ctx: DecodeContext,
  mode: number,
  reg: number,
  immediateSize: 0 | 1 | 2 | 4,
  recordDataRef: boolean,
): DecodedEa {
  const baseEa = (): DecodedEa => ({ mode, reg, kind: "invalid" });
  const pushRef = (kind: "abs" | "pcrel", targetAddress: number, width: "w" | "l"): void => {
    if (!recordDataRef) return;
    ctx.dataRefs.push({ kind, targetAddress: maskAddress(targetAddress), width });
  };

  const readIndexedExtension = (
    baseAn: number | undefined,
    pcrelBase: number | undefined,
  ): DecodedEa => {
    const ext = ctx.cursor.readWord();
    const disp = signExtend8(ext & 0xff);
    if (disp !== 0) ctx.displacements.push(disp);
    const isAddress = (ext & 0x8000) !== 0;
    const indexReg = (ext >> 12) & 7;
    const indexSize: "w" | "l" = (ext & 0x0800) !== 0 ? "l" : "w";
    const scaleBits = (ext >> 9) & 3;
    const scale = scaleBits === 0 ? 1 : scaleBits === 1 ? 2 : scaleBits === 2 ? 4 : 8;
    const ea: DecodedEa = {
      mode,
      reg,
      kind: "indexed",
      disp,
      indexKind: isAddress ? "a" : "d",
      indexReg,
      indexSize,
      scale,
    };
    if (pcrelBase !== undefined) {
      ea.pcrel = true;
      ea.indexedBase = maskAddress(pcrelBase + disp);
      pushRef("pcrel", ea.indexedBase, "w");
    } else {
      ea.baseAn = baseAn;
      // Для базового An таблица/адрес уточняются по константе LEA при обходе.
      ea.indexedBase = undefined;
    }
    ctx.indexedEas.push(ea);
    return ea;
  };

  switch (mode) {
    case 0:
      return { mode, reg, kind: "dreg" };
    case 1:
      return { mode, reg, kind: "areg" };
    case 2:
      return { mode, reg, kind: "indirect", baseAn: reg, disp: 0 };
    case 3:
      return { mode, reg, kind: "postinc", baseAn: reg, disp: 0 };
    case 4:
      return { mode, reg, kind: "predec", baseAn: reg, disp: 0 };
    case 5: {
      const disp = ctx.cursor.readSignedWord();
      if (disp !== 0) ctx.displacements.push(disp);
      return { mode, reg, kind: "disp", baseAn: reg, disp };
    }
    case 6:
      return readIndexedExtension(reg, undefined);
    case 7:
      switch (reg) {
        case 0: {
          const raw = ctx.cursor.readSignedWord();
          const absoluteAddress = maskAddress(raw);
          pushRef("abs", absoluteAddress, "w");
          return { mode, reg, kind: "abs", absoluteAddress, width: "w" };
        }
        case 1: {
          const raw = ctx.cursor.readLong();
          const absoluteAddress = maskAddress(raw);
          pushRef("abs", absoluteAddress, "l");
          return { mode, reg, kind: "abs", absoluteAddress, width: "l" };
        }
        case 2: {
          const pcBase = ctx.cursor.pcAddress;
          const disp = ctx.cursor.readSignedWord();
          if (disp !== 0) ctx.displacements.push(disp);
          const absoluteAddress = maskAddress(pcBase + disp);
          pushRef("pcrel", absoluteAddress, "w");
          return {
            mode,
            reg,
            kind: "pcrel",
            absoluteAddress,
            pcrel: true,
            disp,
            width: "w",
          };
        }
        case 3: {
          const pcBase = ctx.cursor.pcAddress;
          return readIndexedExtension(undefined, pcBase);
        }
        case 4: {
          const value =
            immediateSize === 4
              ? ctx.cursor.readLong()
              : immediateSize === 0
                ? ctx.cursor.readWord()
                : ctx.cursor.readWord();
          return { mode, reg, kind: "immediate", immediateValue: value >>> 0 };
        }
        default:
          return baseEa();
      }
    default:
      return baseEa();
  }
}

function conditionName(cc: number): string {
  return (
    [
      "t",
      "f",
      "hi",
      "ls",
      "cc",
      "cs",
      "ne",
      "eq",
      "vc",
      "vs",
      "pl",
      "mi",
      "ge",
      "lt",
      "gt",
      "le",
    ][cc & 0xf] ?? "cc"
  );
}

function describeIndirectEa(ea: DecodedEa): string {
  switch (ea.kind) {
    case "indirect":
      return `(a${ea.baseAn ?? ea.reg})`;
    case "disp":
      return `${ea.disp ?? 0}(a${ea.baseAn ?? ea.reg})`;
    case "indexed": {
      const index = `${ea.indexKind ?? "d"}${ea.indexReg ?? 0}.${ea.indexSize ?? "w"}${
        (ea.scale ?? 1) !== 1 ? `*${ea.scale}` : ""
      }`;
      if (ea.pcrel) return `(d8,pc,${index})`;
      return `(d8,a${ea.baseAn ?? ea.reg},${index})`;
    }
    case "abs":
      return hexAddress(ea.absoluteAddress ?? 0);
    case "pcrel":
      return `${hexAddress(ea.absoluteAddress ?? 0)}(pc)`;
    case "postinc":
      return `(a${ea.baseAn ?? ea.reg})+`;
    case "predec":
      return `-(a${ea.baseAn ?? ea.reg})`;
    default:
      return `ea(${ea.mode}/${ea.reg})`;
  }
}

/**
 * Декодирует одну инструкцию 68000 из ROM по адресу.
 * Возвращает длину, класс управления, EA для косвенных переходов, ссылки на данные.
 * Это не полный дизассемблер: текст мнемоники нужен только для эвристик имён/вызовов.
 */
export function decodeM68kInstruction(
  rom: Uint8Array,
  address: number,
): DecodedInstruction | null {
  if (address < 0 || (address & 1) !== 0 || address + 2 > rom.length) return null;
  const word = readU16(rom, address);
  if (word === null) return null;
  const cursor = new CodeCursor(rom, address);
  const ctx: DecodeContext = {
    rom,
    cursor,
    dataRefs: [],
    displacements: [],
    indexedEas: [],
  };
  let kind: DecodedKind = "normal";
  let mnemonic = "misc";
  let branchTarget: number | undefined;
  let transferTarget: number | undefined;
  let indirectEa: DecodedEa | undefined;
  let leaConstant: DecodedInstruction["leaConstant"];
  let destAn: number | undefined;
  let writesAn: number | undefined;
  let mathOp = false;
  let operandSize: 0 | 1 | 2 | 4 = 0;
  const immediates: Array<{ value: number; size: 1 | 2 | 4 }> = [];
  const pushImmediate = (rawValue: number, size: 1 | 2 | 4): void => {
    const mask = size === 1 ? 0xff : size === 2 ? 0xffff : 0xffffffff;
    immediates.push({ value: (rawValue & mask) >>> 0, size });
  };
  const sizeFromBits = (bits: number): 0 | 1 | 2 | 4 =>
    bits === 0 ? 1 : bits === 1 ? 2 : bits === 2 ? 4 : 0;
  const top = (word >> 12) & 0xf;

  const singleEa = (immSize: 0 | 1 | 2 | 4 = 0, record = true): DecodedEa =>
    parseEa(ctx, (word >> 3) & 7, word & 7, immSize, record);

  const finish = (): DecodedInstruction => {
    if (ctx.cursor.truncated || ctx.cursor.offset > 20) {
      return {
        address,
        length: Math.max(2, Math.min(20, ctx.cursor.offset)),
        word,
        kind: "unknown",
        mnemonic,
        dataRefs: ctx.dataRefs,
        displacements: ctx.displacements,
        indexedEas: ctx.indexedEas,
        mathOp,
        operandSize,
        immediates: [...immediates],
        truncated: true,
        ...(branchTarget !== undefined ? { branchTarget } : {}),
        ...(transferTarget !== undefined ? { transferTarget } : {}),
        ...(indirectEa ? { indirectEa } : {}),
        ...(leaConstant ? { leaConstant } : {}),
        ...(destAn !== undefined ? { destAn } : {}),
        ...(writesAn !== undefined ? { writesAn } : {}),
      };
    }
    return {
      address,
      length: ctx.cursor.offset,
      word,
      kind,
      mnemonic,
      dataRefs: ctx.dataRefs,
      displacements: ctx.displacements,
      indexedEas: ctx.indexedEas,
      mathOp,
      operandSize,
      immediates: [...immediates],
      truncated: false,
      ...(branchTarget !== undefined ? { branchTarget } : {}),
      ...(transferTarget !== undefined ? { transferTarget } : {}),
      ...(indirectEa ? { indirectEa } : {}),
      ...(leaConstant ? { leaConstant } : {}),
      ...(destAn !== undefined ? { destAn } : {}),
      ...(writesAn !== undefined ? { writesAn } : {}),
    };
  };

  // Исключения/терминаторы группы 4E..
  if (word === 0x4afc) {
    kind = "illegal";
    mnemonic = "illegal";
    return finish();
  }
  if ((word & 0xfff0) === 0x4e40) {
    kind = "trap";
    mnemonic = "trap";
    return finish();
  }
  if (word === 0x4e70) {
    mnemonic = "reset";
    return finish();
  }
  if (word === 0x4e71) {
    mnemonic = "nop";
    return finish();
  }
  if (word === 0x4e72) {
    cursor.readWord();
    kind = "stop";
    mnemonic = "stop";
    return finish();
  }
  if (word === 0x4e73) {
    kind = "rte";
    mnemonic = "rte";
    return finish();
  }
  if (word === 0x4e75) {
    kind = "rts";
    mnemonic = "rts";
    return finish();
  }
  if (word === 0x4e76) {
    kind = "trap";
    mnemonic = "trapv";
    return finish();
  }
  if (word === 0x4e77) {
    kind = "rtr";
    mnemonic = "rtr";
    return finish();
  }
  if (word >= 0x4e80 && word <= 0x4ebf) {
    // JSR <ea>
    const mode = (word >> 3) & 7;
    const reg = word & 7;
    const indexedBefore = ctx.indexedEas.length;
    const ea = parseEa(ctx, mode, reg, 0, false);
    // Косвенный JSR с indexed EA — это вычисляемый переход, а не чтение таблицы.
    ctx.indexedEas.splice(indexedBefore);
    mnemonic = "jsr";
    if (ea.kind === "abs" || ea.kind === "pcrel") {
      kind = "jsr-direct";
      transferTarget = ea.absoluteAddress;
    } else {
      kind = "jsr-indirect";
      indirectEa = ea;
    }
    return finish();
  }
  if (word >= 0x4ec0 && word <= 0x4eff) {
    // JMP <ea>
    const mode = (word >> 3) & 7;
    const reg = word & 7;
    const indexedBefore = ctx.indexedEas.length;
    const ea = parseEa(ctx, mode, reg, 0, false);
    // Косвенный JMP с indexed EA — это вычисляемый переход, а не чтение таблицы.
    ctx.indexedEas.splice(indexedBefore);
    mnemonic = "jmp";
    if (ea.kind === "abs" || ea.kind === "pcrel") {
      kind = "jmp-direct";
      transferTarget = ea.absoluteAddress;
    } else {
      kind = "jmp-indirect";
      indirectEa = ea;
    }
    return finish();
  }
  if ((word & 0xfff8) === 0x4e50) {
    cursor.readWord();
    mnemonic = "link";
    writesAn = (word >> 9) & 7;
    return finish();
  }
  if ((word & 0xfff8) === 0x4e58) {
    mnemonic = "unlk";
    return finish();
  }
  if (word === 0x4e60 || word === 0x4e68) {
    mnemonic = "move_usp";
    return finish();
  }

  // Группа 4: одиночные EA / специальные.
  if ((word & 0xfff8) === 0x4840) {
    mnemonic = "swap";
    return finish();
  }
  if ((word & 0xfff8) === 0x4880 || (word & 0xfff8) === 0x48c0) {
    mnemonic = "ext";
    return finish();
  }
  if ((word & 0xffc0) === 0x4840) {
    // PEA <ea>
    operandSize = 4;
    singleEa(0, true);
    mnemonic = "pea";
    return finish();
  }
  if ((word & 0xfb80) === 0x4880) {
    // MOVEM: слово-маска, затем EA (для -(An) расширения EA нет).
    cursor.readWord();
    operandSize = (word & 0x0040) !== 0 ? 4 : 2;
    singleEa(0, true);
    mnemonic = "movem";
    return finish();
  }
  if ((word & 0xf1c0) === 0x41c0) {
    // LEA <ea>,An
    const ea = singleEa(0, true);
    mnemonic = "lea";
    destAn = (word >> 9) & 7;
    operandSize = 4;
    if (ea.kind === "abs" || ea.kind === "pcrel") {
      if (ea.absoluteAddress !== undefined) {
        leaConstant = { reg: destAn, value: ea.absoluteAddress };
      }
    }
    return finish();
  }
  if ((word & 0xf1c0) === 0x4180) {
    // CHK.W <ea>,Dn
    operandSize = 2;
    singleEa(0, true);
    mnemonic = "chk";
    return finish();
  }
  if ((word & 0xffc0) === 0x40c0 || (word & 0xffc0) === 0x42c0) {
    operandSize = 2;
    singleEa(0, true);
    mnemonic = "move_from_sr";
    return finish();
  }
  if ((word & 0xffc0) === 0x44c0 || (word & 0xffc0) === 0x46c0) {
    operandSize = 2;
    singleEa(0, true);
    mnemonic = "move_to_sr";
    return finish();
  }
  if ((word & 0xffc0) === 0x4ac0) {
    operandSize = 1;
    singleEa(0, true);
    mnemonic = "tas";
    return finish();
  }
  if (top === 4) {
    const highByte = word & 0xff00;
    if (
      highByte === 0x4000 ||
      highByte === 0x4200 ||
      highByte === 0x4400 ||
      highByte === 0x4600 ||
      highByte === 0x4a00
    ) {
      const sizeBits = (word >> 6) & 3;
      if (sizeBits !== 3) {
        operandSize = sizeFromBits(sizeBits);
        singleEa(0, true);
        mnemonic =
          highByte === 0x4000
            ? "negx"
            : highByte === 0x4200
              ? "clr"
              : highByte === 0x4400
                ? "neg"
                : highByte === 0x4600
                  ? "not"
                  : "tst";
        return finish();
      }
    }
    kind = "unknown";
    mnemonic = "unknown4";
    return finish();
  }

  // Группа 0: immediate/битовые/CCR/SR.
  if (top === 0) {
    if (
      word === 0x003c ||
      word === 0x007c ||
      word === 0x023c ||
      word === 0x027c ||
      word === 0x0a3c ||
      word === 0x0a7c
    ) {
      // ANDI/ORI/EORI to CCR (0x..3c) — байтовая маска, to SR (0x..7c) — 16-битная.
      const isSrForm = word === 0x007c || word === 0x027c || word === 0x0a7c;
      pushImmediate(cursor.readWord(), isSrForm ? 2 : 1);
      mnemonic = (word & 0xff00) === 0x0200 ? "andi" : (word & 0xff00) === 0x0a00 ? "eori" : "ori";
      return finish();
    }
    if (word >= 0x0800 && word <= 0x08ff) {
      cursor.readWord();
      singleEa(0, true);
      mnemonic = "btst";
      return finish();
    }
    if ((word & 0xf100) === 0x0100) {
      const mode = (word >> 3) & 7;
      if (mode === 1) {
        // MOVEP: d16(An) + регистр.
        cursor.readWord();
        mnemonic = "movep";
        return finish();
      }
      singleEa(0, true);
      const opmode = (word >> 6) & 3;
      mnemonic = opmode === 0 ? "btst" : opmode === 1 ? "bchg" : opmode === 2 ? "bclr" : "bset";
      return finish();
    }
    const immOp = word & 0xff00;
    const immNames: Record<number, string> = {
      0x0000: "ori",
      0x0200: "andi",
      0x0400: "subi",
      0x0600: "addi",
      0x0a00: "eori",
      0x0c00: "cmpi",
    };
    if (Object.hasOwn(immNames, immOp)) {
      const sizeBits = (word >> 6) & 3;
      mnemonic = immNames[immOp];
      if (sizeBits === 3) {
        kind = "unknown";
        return finish();
      }
      const immSize: 2 | 4 = sizeBits === 2 ? 4 : 2;
      const immediate = immSize === 4 ? cursor.readLong() : cursor.readWord();
      operandSize = sizeFromBits(sizeBits);
      if (operandSize !== 0) pushImmediate(immediate, operandSize);
      singleEa(0, true);
      return finish();
    }
    kind = "unknown";
    mnemonic = "unknown0";
    return finish();
  }

  // MOVE/MOVEA (группы 1..3).
  if (top >= 1 && top <= 3) {
    const sizeBytes = top === 1 ? 1 : top === 3 ? 2 : 4;
    operandSize = sizeBytes;
    const srcMode = (word >> 3) & 7;
    const srcReg = word & 7;
    const dstMode = (word >> 6) & 7;
    const dstReg = (word >> 9) & 7;
    const srcEa = parseEa(ctx, srcMode, srcReg, sizeBytes as 1 | 2 | 4, true);
    if (srcEa.kind === "immediate" && srcEa.immediateValue !== undefined) {
      pushImmediate(srcEa.immediateValue, sizeBytes as 1 | 2 | 4);
    }
    if (dstMode !== 1) parseEa(ctx, dstMode, dstReg, 0, true);
    const isMovea = dstMode === 1;
    mnemonic = isMovea ? "movea" : "move";
    if (isMovea) {
      destAn = dstReg;
      writesAn = dstReg;
      if (srcEa.kind === "immediate" && srcEa.immediateValue !== undefined) {
        const value =
          sizeBytes === 2 ? maskAddress(signExtend16(srcEa.immediateValue & 0xffff)) : maskAddress(srcEa.immediateValue);
        leaConstant = { reg: dstReg, value };
      }
      // MOVEA.L/W из памяти (abs/pc-rel/indexed) загружает значение, а не адрес:
      // константой An он не является (в отличие от LEA).
    }
    return finish();
  }

  // Группа 5: ADDQ/SUBQ/Scc/DBcc.
  if (top === 5) {
    if ((word & 0xf0f8) === 0x50c8) {
      const disp = cursor.readSignedWord();
      branchTarget = maskAddress(address + 2 + disp);
      kind = "dbcc";
      mnemonic = `db${conditionName((word >> 8) & 0xf)}`;
      return finish();
    }
    if ((word & 0xf0c0) === 0x50c0) {
      singleEa(0, true);
      mnemonic = `s${conditionName((word >> 8) & 0xf)}`;
      return finish();
    }
    const sizeBits = (word >> 6) & 3;
    operandSize = sizeFromBits(sizeBits);
    singleEa(0, true);
    const quick = (word >> 9) & 7;
    if (operandSize !== 0) pushImmediate(quick === 0 ? 8 : quick, operandSize);
    mnemonic = (word & 0x0100) !== 0 ? "subq" : "addq";
    return finish();
  }

  // Группа 6: BRA/BSR/Bcc.
  if (top === 6) {
    const cc = (word >> 8) & 0xf;
    const low = word & 0xff;
    let disp: number;
    if (low !== 0) disp = signExtend8(low);
    else disp = cursor.readSignedWord();
    branchTarget = maskAddress(address + 2 + disp);
    if (cc === 0) {
      kind = "bra";
      mnemonic = "bra";
    } else if (cc === 1) {
      kind = "bsr";
      mnemonic = "bsr";
      transferTarget = branchTarget;
    } else {
      kind = "bcc";
      mnemonic = `b${conditionName(cc)}`;
    }
    return finish();
  }

  // Группа 7: MOVEQ.
  if (top === 7) {
    mnemonic = "moveq";
    operandSize = 4;
    pushImmediate(word & 0xff, 1);
    return finish();
  }

  // Группа A/F — исключения-линии (на 68000 терминальные).
  if (top === 0xa || top === 0xf) {
    kind = "illegal";
    mnemonic = top === 0xa ? "line-a" : "line-f";
    return finish();
  }

  // Группы 8..D: один alterable EA + регистр; DIV/MUL, AND/OR/SUB/ADD/EOR.
  if (top === 0x8 || top === 0x9 || top === 0xb || top === 0xc || top === 0xd) {
    const mode = (word >> 3) & 7;
    const reg = word & 7;
    const opmode = (word >> 6) & 7;
    operandSize = sizeFromBits((word >> 6) & 3);
    if (mode === 7 && reg === 4) {
      // Immediate для этих классов недопустим — не читаем расширение как EA.
      kind = "unknown";
      mnemonic = "unknown";
      return finish();
    }
    singleEa(0, true);
    if (top === 0x8) {
      if (opmode === 3) {
        mathOp = true;
        mnemonic = "divu";
      } else if (opmode === 7) {
        mathOp = true;
        mnemonic = "divs";
      } else if ((word & 0xf1f0) === 0x8100) {
        mnemonic = "sbcd";
      } else {
        mnemonic = "or";
      }
    } else if (top === 0x9) {
      mnemonic = opmode === 3 || opmode === 7 ? "suba" : "sub";
    } else if (top === 0xb) {
      mnemonic = "eor";
    } else if (top === 0xc) {
      if ((word & 0xf1f0) === 0xc100) {
        mnemonic = "abcd";
      } else if ((word & 0xf1f8) === 0xc140 || (word & 0xf1f8) === 0xc148 || (word & 0xf1f8) === 0xc188) {
        mnemonic = "exg";
      } else if (opmode === 3) {
        mathOp = true;
        mnemonic = "mulu";
      } else if (opmode === 7) {
        mathOp = true;
        mnemonic = "muls";
      } else {
        mnemonic = "and";
      }
    } else {
      mnemonic = opmode === 3 || opmode === 7 ? "adda" : "add";
    }
    return finish();
  }

  // Группа E: сдвиги/вращения (память или регистр).
  if (top === 0xe) {
    operandSize = sizeFromBits((word >> 6) & 3);
    if ((word & 0x00c0) === 0x00c0) singleEa(0, true);
    mnemonic = "shift";
    return finish();
  }

  kind = "unknown";
  mnemonic = "unknown";
  return finish();
}

// ---------------------------------------------------------------------------
// Статический обход и построение отчёта
// ---------------------------------------------------------------------------

interface StaticSeed {
  address: number;
  source: CodeMapEntrySource;
  vectorIndex?: number;
  label?: string;
}

interface FunctionBuild {
  key: string;
  startAddress: number;
  endAddress: number;
  entrySources: Set<CodeMapEntrySource>;
  vectorIndices: Set<number>;
  instructions: DecodedInstruction[];
  directCalls: CodeMapDirectCall[];
  indirectCalls: CodeMapIndirectCall[];
  jumpTableSites: Set<number>;
}

interface PendingBlock {
  address: number;
  constants: Map<number, number>;
  registerTargets: Map<number, number[]>;
}

interface TraversalState {
  rom: Uint8Array;
  options: Required<Pick<CodeMapOptions, "maxFunctions" | "maxInstructions" | "maxInstructionsPerFunction" | "maxJumpTableEntries">>;
  warnings: string[];
  ownerByAddress: Map<number, string>;
  decodedByAddress: Map<number, DecodedInstruction>;
  functions: Map<string, FunctionBuild>;
  seeds: StaticSeed[];
  seedIndex: number;
  jumpTables: Map<string, CodeMapJumpTable>;
  totalDecoded: number;
  limitWarnings: Set<string>;
}

function classifyAddress(rom: Uint8Array, address: number): { region: CodeMapRegion; portName?: string } {
  const a = maskAddress(address);
  if (a >= 0xa10000 && a <= 0xa1001f) {
    if (a === 0xa10003) return { region: "io", portName: "controller1Data" };
    if (a === 0xa10005) return { region: "io", portName: "controller2Data" };
    if (a === 0xa10007) return { region: "io", portName: "controller3Data" };
    return { region: "io", portName: `controllerPort_${a.toString(16)}` };
  }
  if (a >= 0xc00000 && a <= 0xc0001f) {
    if (a >= 0xc00000 && a <= 0xc00003) return { region: "io", portName: "vdpData" };
    if (a >= 0xc00004 && a <= 0xc00007) return { region: "io", portName: "vdpControlStatus" };
    return { region: "io", portName: "vdpHvCounter" };
  }
  if (a >= WORK_RAM_START && a <= WORK_RAM_END) return { region: "ram" };
  if (a < rom.length) return { region: "rom" };
  return { region: "other" };
}

function isPlausibleCodeTarget(rom: Uint8Array, address: number): boolean {
  if (!isCodeAddress(rom, address)) return false;
  const targetWord = readU16(rom, address);
  if (targetWord === null || targetWord === 0x0000) return false;
  const decoded = decodeM68kInstruction(rom, address);
  if (!decoded) return false;
  return decoded.kind !== "unknown" && !decoded.truncated;
}

interface ResolvedTable {
  tableAddress: number;
  entrySize: 2 | 4;
  interpretation: "absolute32" | "signed16-relative";
  relativeBase: number | null;
  entries: CodeMapJumpTableEntry[];
  targets: number[];
}

function tryReadTable(
  rom: Uint8Array,
  tableAddress: number,
  entrySize: 2 | 4,
  maxEntries: number,
  relativeBases: number[],
): ResolvedTable | null {
  if (tableAddress < 0 || tableAddress + entrySize > rom.length) return null;
  if (entrySize === 4) {
    const entries: CodeMapJumpTableEntry[] = [];
    for (let index = 0; index < maxEntries; index++) {
      const offset = tableAddress + index * 4;
      if (offset + 4 > rom.length) break;
      const raw = readU32(rom, offset)!;
      const target = maskAddress(raw);
      if (!isPlausibleCodeTarget(rom, target)) break;
      entries.push({ index, rawValue: raw, targetAddress: target });
    }
    if (entries.length === 0) return null;
    return {
      tableAddress,
      entrySize: 4,
      interpretation: "absolute32",
      relativeBase: null,
      entries,
      targets: [...new Set(entries.map((entry) => entry.targetAddress))],
    };
  }

  let best: ResolvedTable | null = null;
  const seenBases = new Set<number>();
  for (const base of relativeBases) {
    if (!Number.isInteger(base) || base < 0) continue;
    const normalizedBase = maskAddress(base);
    if (seenBases.has(normalizedBase)) continue;
    seenBases.add(normalizedBase);
    const entries: CodeMapJumpTableEntry[] = [];
    const seenTargets = new Set<number>();
    for (let index = 0; index < maxEntries; index++) {
      const offset = tableAddress + index * 2;
      if (offset + 2 > rom.length) break;
      const rawWord = readU16(rom, offset)!;
      const rawSigned = signExtend16(rawWord);
      if (rawWord === 0 || rawWord === 0xffff) break;
      const target = maskAddress(normalizedBase + rawSigned);
      if (!isPlausibleCodeTarget(rom, target)) break;
      if (target === tableAddress || seenTargets.has(target)) break;
      seenTargets.add(target);
      entries.push({ index, rawValue: rawWord, targetAddress: target });
    }
    if (
      entries.length > 0 &&
      (best === null || entries.length > best.entries.length)
    ) {
      best = {
        tableAddress,
        entrySize: 2,
        interpretation: "signed16-relative",
        relativeBase: normalizedBase,
        entries,
        targets: [...new Set(entries.map((entry) => entry.targetAddress))],
      };
    }
  }
  return best;
}

function recordJumpTable(
  state: TraversalState,
  fn: FunctionBuild,
  instructionAddress: number,
  table: ResolvedTable,
): CodeMapJumpTable {
  const key = `${table.tableAddress}:${table.entrySize}:${table.relativeBase ?? "abs"}`;
  const existing = state.jumpTables.get(key);
  fn.jumpTableSites.add(instructionAddress);
  if (existing) return existing;
  const record: CodeMapJumpTable = {
    functionKey: fn.key,
    instructionAddress,
    tableAddress: table.tableAddress,
    entrySize: table.entrySize,
    interpretation: table.interpretation,
    relativeBase: table.relativeBase,
    entryCount: table.entries.length,
    entries: table.entries,
    targets: table.targets,
  };
  state.jumpTables.set(key, record);
  return record;
}

function addSeed(state: TraversalState, seed: StaticSeed): void {
  if (!Number.isFinite(seed.address) || seed.address < 0) return;
  const address = maskAddress(seed.address);
  const existing = state.seeds.find(
    (item) => item.address === address && item.source === seed.source && item.vectorIndex === seed.vectorIndex,
  );
  if (existing) return;
  state.seeds.push({ ...seed, address });
}

function enqueueFunctionSeed(
  state: TraversalState,
  address: number,
  source: CodeMapEntrySource,
): void {
  if (!isCodeAddress(state.rom, address)) return;
  addSeed(state, { address, source });
}

function cloneMap<K, V>(map: Map<K, V>): Map<K, V> {
  return new Map(map);
}

function resolveIndexedTableForEa(
  state: TraversalState,
  ea: DecodedEa,
  constants: Map<number, number>,
  functionStart: number,
): { table: ResolvedTable; tableAddress: number } | null {
  if (ea.kind !== "indexed") return null;
  let tableAddress: number | undefined;
  if (ea.pcrel) {
    tableAddress = ea.indexedBase;
  } else if (ea.baseAn !== undefined) {
    const baseConstant = constants.get(ea.baseAn);
    if (baseConstant !== undefined) {
      tableAddress = maskAddress(baseConstant + (ea.disp ?? 0));
    }
  }
  if (tableAddress === undefined) return null;
  const entrySize: 2 | 4 =
    ea.indexSize === "l" || (ea.scale ?? 1) >= 4 ? 4 : 2;
  const relativeBases =
    entrySize === 2
      ? [tableAddress, ea.indexedBase ?? maskAddress(functionStart + 2)]
      : [];
  const table = tryReadTable(
    state.rom,
    tableAddress,
    entrySize,
    state.options.maxJumpTableEntries,
    relativeBases,
  );
  return table ? { table, tableAddress } : null;
}

function decodeAndRecord(
  state: TraversalState,
  address: number,
): DecodedInstruction | null {
  const cached = state.decodedByAddress.get(address);
  if (cached) return cached;
  const decoded = decodeM68kInstruction(state.rom, address);
  if (!decoded)
    return null;
  state.decodedByAddress.set(address, decoded);
  state.totalDecoded++;
  return decoded;
}

function traverseFunction(state: TraversalState, seed: StaticSeed): FunctionBuild | null {
  const existingOwner = state.ownerByAddress.get(seed.address);
  if (existingOwner) {
    const existing = state.functions.get(existingOwner);
    if (existing) {
      existing.entrySources.add(seed.source);
      if (seed.vectorIndex !== undefined) existing.vectorIndices.add(seed.vectorIndex);
    }
    return existing ?? null;
  }
  const start = seed.address;
  if (!isCodeAddress(state.rom, start)) return null;
  if (state.functions.size >= state.options.maxFunctions) {
    const key = `max-functions:${state.options.maxFunctions}`;
    if (!state.limitWarnings.has(key)) {
      state.limitWarnings.add(key);
      state.warnings.push(`Code map stopped discovering functions at limit ${state.options.maxFunctions}`);
    }
    return null;
  }
  const decodedStart = state.decodedByAddress.get(start) ?? null;
  if (!decodedStart && state.totalDecoded >= state.options.maxInstructions) {
    const limitKey = `max-instructions:${state.options.maxInstructions}`;
    if (!state.limitWarnings.has(limitKey)) {
      state.limitWarnings.add(limitKey);
      state.warnings.push(
        `Code map traversal truncated at limit (max-instructions=${state.options.maxInstructions})`,
      );
    }
    return null;
  }
  const startDecoded = decodedStart ?? decodeAndRecord(state, start);
  if (!startDecoded || startDecoded.kind === "unknown" || startDecoded.truncated) {
    state.warnings.push(`Entry point ${hexAddress(start)} is not decodable code; skipped`);
    return null;
  }

  const key = defaultFunctionName(start);
  const fn: FunctionBuild = {
    key,
    startAddress: start,
    endAddress: start,
    entrySources: new Set([seed.source]),
    vectorIndices: new Set(seed.vectorIndex !== undefined ? [seed.vectorIndex] : []),
    instructions: [],
    directCalls: [],
    indirectCalls: [],
    jumpTableSites: new Set(),
  };
  state.functions.set(key, fn);

  const visited = new Set<number>();
  const pending: PendingBlock[] = [
    { address: start, constants: new Map(), registerTargets: new Map() },
  ];
  let functionInstructionCount = 0;

  const pushPending = (
    block: PendingBlock,
    target: number | undefined,
  ): void => {
    if (target === undefined) return;
    const address = maskAddress(target);
    if (!isCodeAddress(state.rom, address) || (address & 1) !== 0) return;
    pending.push({
      address,
      constants: cloneMap(block.constants),
      registerTargets: cloneMap(block.registerTargets),
    });
  };

  while (pending.length > 0) {
    const block = pending.pop()!;
    let address = block.address;
    const constants = block.constants;
    const registerTargets = block.registerTargets;

    while (true) {
      if (!isCodeAddress(state.rom, address)) break;
      const owner = state.ownerByAddress.get(address);
      if (owner && owner !== key) break;
      if (visited.has(address)) break;
      if (
        functionInstructionCount >= state.options.maxInstructionsPerFunction ||
        state.totalDecoded >= state.options.maxInstructions
      ) {
        const limitKey =
          functionInstructionCount >= state.options.maxInstructionsPerFunction
            ? `max-instructions-per-function:${state.options.maxInstructionsPerFunction}`
            : `max-instructions:${state.options.maxInstructions}`;
        if (!state.limitWarnings.has(limitKey)) {
          state.limitWarnings.add(limitKey);
          state.warnings.push(
            `Code map traversal truncated at limit (${limitKey.split(":")[0]}=${
              functionInstructionCount >= state.options.maxInstructionsPerFunction
                ? state.options.maxInstructionsPerFunction
                : state.options.maxInstructions
            })`,
          );
        }
        break;
      }
      const inst = decodeAndRecord(state, address);
      if (!inst || inst.kind === "unknown" || inst.truncated) {
        if (!state.limitWarnings.has(`undecodable:${address}`)) {
          state.limitWarnings.add(`undecodable:${address}`);
          state.warnings.push(
            `Undecodable instruction at ${hexAddress(address)}; block traversal stopped`,
          );
        }
        break;
      }
      state.ownerByAddress.set(address, key);
      visited.add(address);
      fn.instructions.push(inst);
      functionInstructionCount++;
      fn.endAddress = Math.max(fn.endAddress, address + inst.length);

      // Отслеживаем константы An (LEA/MOVEA #imm/PC-rel).
      if (inst.leaConstant) constants.set(inst.leaConstant.reg, inst.leaConstant.value);
      if (inst.writesAn !== undefined && !inst.leaConstant) {
        constants.delete(inst.writesAn);
        registerTargets.delete(inst.writesAn);
      }

      let tableTargetsForCurrent: number[] | null = null;
      for (const indexedEa of inst.indexedEas) {
        const resolved = resolveIndexedTableForEa(state, indexedEa, constants, fn.startAddress);
        if (!resolved) continue;
        recordJumpTable(state, fn, address, resolved.table);
        tableTargetsForCurrent = resolved.table.targets;
        if (inst.destAn !== undefined) {
          registerTargets.set(inst.destAn, resolved.table.targets);
        }
        // Цели таблицы, прочитанной как данные (переключатель/обработчики), обходим
        // в пределах текущей функции; невалидные цели отфильтрованы tryReadTable.
        for (const target of resolved.table.targets) {
          if (!visited.has(target)) {
            pending.push({
              address: maskAddress(target),
              constants: cloneMap(constants),
              registerTargets: cloneMap(registerTargets),
            });
          }
        }
      }

      const nextFallthrough = address + inst.length;

      switch (inst.kind) {
        case "normal": {
          address = nextFallthrough;
          continue;
        }
        case "bra": {
          if (inst.branchTarget !== undefined) {
            if (inst.branchTarget <= address && !state.ownerByAddress.has(inst.branchTarget)) {
              address = inst.branchTarget;
              continue;
            }
            const target = inst.branchTarget;
            if (state.ownerByAddress.has(target) && state.ownerByAddress.get(target) !== key) break;
            if (target < fn.startAddress) break;
            address = target;
            continue;
          }
          break;
        }
        case "bcc":
        case "dbcc": {
          if (inst.branchTarget !== undefined) pushPending(block, inst.branchTarget);
          address = nextFallthrough;
          continue;
        }
        case "bsr":
        case "jsr-direct": {
          const target = inst.transferTarget;
          if (target !== undefined) {
            fn.directCalls.push({
              functionKey: key,
              instructionAddress: address,
              targetAddress: target,
              mnemonic: inst.kind === "bsr" ? "bsr" : "jsr",
              kind: "call",
              resolvedFunctionKey: null,
            });
            enqueueFunctionSeed(state, target, "call");
          }
          address = nextFallthrough;
          continue;
        }
        case "jsr-indirect": {
          const operand = inst.indirectEa ? describeIndirectEa(inst.indirectEa) : "unknown";
          const resolvedTargets = resolveIndirectTargets(
            state,
            inst.indirectEa,
            constants,
            registerTargets,
            fn.startAddress,
            address,
            fn,
          );
          fn.indirectCalls.push({
            functionKey: key,
            instructionAddress: address,
            mnemonic: "jsr",
            operand,
            resolvedTargets,
          });
          for (const target of resolvedTargets) enqueueFunctionSeed(state, target, "call");
          address = nextFallthrough;
          continue;
        }
        case "jmp-direct": {
          const target = inst.transferTarget;
          if (target !== undefined) {
            if (
              (target <= address || visited.has(target)) &&
              !(state.ownerByAddress.has(target) && state.ownerByAddress.get(target) !== key)
            ) {
              address = target;
              continue;
            }
            if (state.ownerByAddress.has(target) && state.ownerByAddress.get(target) !== key) break;
            fn.directCalls.push({
              functionKey: key,
              instructionAddress: address,
              targetAddress: target,
              mnemonic: "jmp",
              kind: "tail",
              resolvedFunctionKey: null,
            });
            enqueueFunctionSeed(state, target, "call");
          }
          break;
        }
        case "jmp-indirect": {
          const operand = inst.indirectEa ? describeIndirectEa(inst.indirectEa) : "unknown";
          const resolvedTargets = resolveIndirectTargets(
            state,
            inst.indirectEa,
            constants,
            registerTargets,
            fn.startAddress,
            address,
            fn,
          );
          fn.indirectCalls.push({
            functionKey: key,
            instructionAddress: address,
            mnemonic: "jmp",
            operand,
            resolvedTargets,
          });
          if (tableTargetsForCurrent) {
            for (const target of tableTargetsForCurrent) {
              pending.push({
                address: maskAddress(target),
                constants: cloneMap(constants),
                registerTargets: cloneMap(registerTargets),
              });
            }
          } else {
            for (const target of resolvedTargets) {
              pending.push({
                address: maskAddress(target),
                constants: cloneMap(constants),
                registerTargets: cloneMap(registerTargets),
              });
            }
          }
          break;
        }
        case "rts":
        case "rte":
        case "rtr":
        case "stop":
        case "trap":
        case "illegal":
          break;
        default:
          break;
      }
      break;
    }
  }

  fn.instructions.sort((a, b) => a.address - b.address);
  return fn;
}

function resolveIndirectTargets(
  state: TraversalState,
  ea: DecodedEa | undefined,
  constants: Map<number, number>,
  registerTargets: Map<number, number[]>,
  functionStart: number,
  instructionAddress: number,
  fn: FunctionBuild,
): number[] {
  if (!ea) return [];
  const targets = new Set<number>();
  if (ea.kind === "indirect" || ea.kind === "disp") {
    if (ea.baseAn !== undefined) {
      const constant = constants.get(ea.baseAn);
      const computed =
        constant !== undefined
          ? maskAddress(constant + (ea.kind === "disp" ? ea.disp ?? 0 : 0))
          : undefined;
      if (computed !== undefined && isPlausibleCodeTarget(state.rom, computed)) targets.add(computed);
      for (const target of registerTargets.get(ea.baseAn) ?? []) {
        if (isPlausibleCodeTarget(state.rom, target)) targets.add(target);
      }
    }
  } else if (ea.kind === "indexed") {
    const resolved = resolveIndexedTableForEa(state, ea, constants, functionStart);
    if (resolved) {
      recordJumpTable(state, fn, instructionAddress, resolved.table);
      for (const target of resolved.table.targets) targets.add(target);
    }
  }
  return [...targets].sort((a, b) => a - b);
}

function buildNameCandidates(fn: FunctionBuild): CodeMapNameCandidate[] {
  const candidates: CodeMapNameCandidate[] = [];
  const names = new Set<string>();
  const add = (name: string, confidence: CodeMapConfidence, evidence: string[]): void => {
    if (names.has(name) || evidence.length === 0) return;
    names.add(name);
    candidates.push({ name, confidence, evidence });
  };

  const controllerRefs = new Set<number>();
  const vdpRefs = new Set<number>();
  const structOffsets = new Set<number>();
  let mathCount = 0;
  for (const inst of fn.instructions) {
    if (inst.mathOp) mathCount++;
    for (const disp of inst.displacements) {
      if (disp !== 0) structOffsets.add(disp);
    }
    for (const ref of inst.dataRefs) {
      if (ref.targetAddress >= 0xa10000 && ref.targetAddress <= 0xa1001f) {
        controllerRefs.add(ref.targetAddress);
      }
      if (ref.targetAddress >= 0xc00000 && ref.targetAddress <= 0xc0001f) {
        vdpRefs.add(ref.targetAddress);
      }
    }
  }

  const vectorEvidence = [...fn.vectorIndices]
    .sort((a, b) => a - b)
    .map((index) => `vector ${index} (${vectorName(index)})`);
  if (fn.vectorIndices.has(1)) {
    add("resetEntry", "high", ["reset PC vector 1", ...vectorEvidence.slice(0, 2)]);
  }
  if (fn.vectorIndices.has(30)) {
    add("vblankInterruptHandler", "high", ["Genesis VBlank interrupt level 6 (vector 30)", ...vectorEvidence]);
  } else if (fn.vectorIndices.has(28)) {
    add("hblankInterruptHandler", "high", ["Genesis HBlank interrupt level 4 (vector 28)", ...vectorEvidence]);
  } else if (vectorEvidence.length > 0) {
    const first = [...fn.vectorIndices].sort((a, b) => a - b)[0];
    if (first >= 25 && first <= 31) {
      add(`interruptLevel${first - 24}Handler`, "medium", vectorEvidence);
    } else if (first >= 2 && first <= 11) {
      add(`${vectorName(first)}Handler`, "medium", vectorEvidence);
    }
  }

  const hasBackwardBranch = fn.instructions.some(
    (inst) =>
      inst.branchTarget !== undefined &&
      inst.branchTarget < inst.address &&
      inst.kind !== "bsr" &&
      inst.kind !== "jsr-direct",
  );
  const callCount = fn.directCalls.length + fn.indirectCalls.length;

  if (controllerRefs.size > 0) {
    add(
      "readControllerInput",
      "high",
      [...controllerRefs]
        .sort((a, b) => a - b)
        .slice(0, 3)
        .map((port) => `reads controller port ${hexAddress(port)}`),
    );
  }
  if (vdpRefs.has(0xc00004) && hasBackwardBranch) {
    add("waitForVBlank", "high", [
      "reads VDP status/control port 0xC00004 in a backward-branch loop",
    ]);
  } else if (vdpRefs.size > 0) {
    add(
      "vdpPortAccess",
      "medium",
      [...vdpRefs]
        .sort((a, b) => a - b)
        .slice(0, 3)
        .map((port) => `accesses VDP port ${hexAddress(port)}`),
    );
  }
  if (fn.jumpTableSites.size > 0 || fn.indirectCalls.some((call) => call.resolvedTargets.length > 0)) {
    add(
      "dispatchJumpTable",
      "medium",
      [`resolved jump table(s) at ${[...fn.jumpTableSites].map((value) => hexAddress(value)).slice(0, 3).join(", ")}`],
    );
  }
  if (hasBackwardBranch && callCount > 0) {
    add("mainLoop", "medium", [
      `backward branch with ${callCount} call site(s)`,
    ]);
  }
  if (mathCount > 0) {
    add(
      structOffsets.size >= 2 ? "calculateValue" : "mathRoutine",
      "low",
      [`${mathCount} MUL/DIV instruction(s)`, structOffsets.size >= 2 ? `${structOffsets.size} struct-like displacement(s)` : ""].filter(Boolean),
    );
  } else if (structOffsets.size >= 2) {
    add("structAccessRoutine", "low", [
      `struct-like displacements: ${[...structOffsets].slice(0, 4).map((value) => hexAddress(value, 2)).join(", ")}`,
    ]);
  }
  if (candidates.length === 0) {
    add(defaultFunctionName(fn.startAddress), "low", ["no strong signature; address-based fallback name"]);
  }
  return candidates;
}

function mergeRegions(regions: CodeMapDataRegion[]): CodeMapDataRegion[] {
  const sorted = [...regions].sort((a, b) => a.startAddress - b.startAddress || a.endAddress - b.endAddress);
  const merged: CodeMapDataRegion[] = [];
  for (const region of sorted) {
    const last = merged[merged.length - 1];
    if (
      last &&
      last.kind === region.kind &&
      region.startAddress <= last.endAddress
    ) {
      last.endAddress = Math.max(last.endAddress, region.endAddress);
      if (!last.evidence.includes(region.evidence)) last.evidence = `${last.evidence}; ${region.evidence}`;
    } else {
      merged.push({ ...region });
    }
  }
  return merged;
}

interface StaticBuildResult {
  vectors: CodeMapVector[];
  entryPoints: CodeMapEntryPoint[];
  functions: CodeMapFunction[];
  directCalls: CodeMapDirectCall[];
  indirectCalls: CodeMapIndirectCall[];
  unresolvedTargets: string[];
  jumpTables: CodeMapJumpTable[];
  dataReferences: CodeMapDataReference[];
  dataRegions: CodeMapDataRegion[];
  warnings: string[];
  instructionAddresses: Set<number>;
  functionRanges: Array<{ key: string; startAddress: number; endAddress: number }>;
}

function buildStatic(
  rom: Uint8Array,
  normalized: {
    maxFunctions: number;
    maxInstructions: number;
    maxInstructionsPerFunction: number;
    maxJumpTableEntries: number;
  },
  extraSeeds: StaticSeed[] = [],
): StaticBuildResult {
  const vectors = vectorTargets(rom);
  const warnings: string[] = [];
  const state: TraversalState = {
    rom,
    options: normalized,
    warnings,
    ownerByAddress: new Map(),
    decodedByAddress: new Map(),
    functions: new Map(),
    seeds: [],
    seedIndex: 0,
    jumpTables: new Map(),
    totalDecoded: 0,
    limitWarnings: new Set(),
  };

  const vectorSeeds: StaticSeed[] = [];
  for (const vector of vectors) {
    if (!vector.isCodeTarget) continue;
    vectorSeeds.push({
      address: vector.address,
      source: "vector",
      vectorIndex: vector.index,
      label: vector.name,
    });
  }
  vectorSeeds.sort((a, b) => a.address - b.address || (a.vectorIndex ?? 0) - (b.vectorIndex ?? 0));
  for (const seed of vectorSeeds) addSeed(state, seed);
  for (const seed of extraSeeds) addSeed(state, seed);

  while (state.seedIndex < state.seeds.length) {
    const seed = state.seeds[state.seedIndex++];
    traverseFunction(state, seed);
  }

  // Связываем прямые вызовы с функциями по адресу цели.
  const functions = [...state.functions.values()].sort(
    (a, b) => a.startAddress - b.startAddress || a.key.localeCompare(b.key),
  );
  const directCalls: CodeMapDirectCall[] = [];
  const indirectCalls: CodeMapIndirectCall[] = [];
  const unresolved = new Set<number>();

  for (const fn of functions) {
    for (const call of fn.directCalls) {
      const targetOwner = state.ownerByAddress.get(call.targetAddress);
      if (targetOwner !== undefined) call.resolvedFunctionKey = targetOwner;
      else {
        unresolved.add(call.targetAddress);
      }
      directCalls.push({ ...call, functionKey: fn.key });
    }
    for (const call of fn.indirectCalls) {
      for (const target of call.resolvedTargets) {
        if (!state.ownerByAddress.has(target) && !isCodeAddress(rom, target)) {
          unresolved.add(target);
        }
      }
      indirectCalls.push({ ...call, functionKey: fn.key });
    }
  }

  const allDecoded = new Map<number, DecodedInstruction>();
  for (const fn of functions) {
    for (const inst of fn.instructions) allDecoded.set(inst.address, inst);
  }

  const dataReferences: CodeMapDataReference[] = [];
  const seenDataRefs = new Set<string>();
  for (const fn of functions) {
    for (const inst of fn.instructions) {
      for (const ref of inst.dataRefs) {
        const target = maskAddress(ref.targetAddress);
        const key = `${fn.key}:${inst.address}:${ref.kind}:${target}:${ref.width}`;
        if (seenDataRefs.has(key)) continue;
        seenDataRefs.add(key);
        const classified = classifyAddress(rom, target);
        dataReferences.push({
          functionKey: fn.key,
          instructionAddress: inst.address,
          kind: ref.kind,
          targetAddress: target,
          width: ref.width,
          region: classified.region,
          ...(classified.portName !== undefined ? { portName: classified.portName } : {}),
        });
      }
    }
  }
  dataReferences.sort(
    (a, b) =>
      a.instructionAddress - b.instructionAddress ||
      a.targetAddress - b.targetAddress ||
      a.kind.localeCompare(b.kind),
  );

  const jumpTables = [...state.jumpTables.values()].sort(
    (a, b) =>
      a.tableAddress - b.tableAddress ||
      a.instructionAddress - b.instructionAddress ||
      a.entrySize - b.entrySize,
  );

  const functionRanges = functions.map((fn) => ({
    key: fn.key,
    startAddress: fn.startAddress,
    endAddress: fn.endAddress,
  }));
  const coveredByCode = (address: number): boolean =>
    functionRanges.some((range) => address >= range.startAddress && address < range.endAddress);

  const regions: CodeMapDataRegion[] = [];
  for (const table of jumpTables) {
    regions.push({
      startAddress: table.tableAddress,
      endAddress: table.tableAddress + table.entryCount * table.entrySize,
      kind: "jump-table",
      evidence: `jump table referenced at ${hexAddress(table.instructionAddress)} (${table.interpretation})`,
    });
  }
  for (const ref of dataReferences) {
    if (ref.region !== "rom") continue;
    if (coveredByCode(ref.targetAddress)) continue;
    const size = ref.width === "l" ? 4 : 2;
    if (ref.targetAddress >= rom.length) continue;
    regions.push({
      startAddress: ref.targetAddress,
      endAddress: Math.min(rom.length, ref.targetAddress + size),
      kind: "referenced-data",
      evidence: `referenced from ${hexAddress(ref.instructionAddress)} (${ref.kind})`,
    });
  }
  const dataRegions = mergeRegions(regions);

  const codeMapFunctions: CodeMapFunction[] = functions.map((fn) => {
    const nameCandidates = buildNameCandidates(fn);
    return {
      key: fn.key,
      address: fn.startAddress,
      hexAddress: hexAddress(fn.startAddress),
      endAddress: fn.endAddress,
      hexEndAddress: hexAddress(fn.endAddress),
      instructionCount: fn.instructions.length,
      entrySources: [...fn.entrySources].sort() as CodeMapEntrySource[],
      vectorIndices: [...fn.vectorIndices].sort((a, b) => a - b),
      directCalls: fn.directCalls.map(({ functionKey: _functionKey, ...call }) => call),
      indirectCalls: fn.indirectCalls.map(({ functionKey: _functionKey, ...call }) => call),
      jumpTableSites: [...fn.jumpTableSites].sort((a, b) => a - b),
      nameCandidates,
      reachedByFuzz: fn.entrySources.has("fuzz"),
      fuzzHitInstructions: 0,
    };
  });

  const entryPoints: CodeMapEntryPoint[] = state.seeds
    .filter((seed) => state.ownerByAddress.has(seed.address))
    .map((seed) => ({
      address: seed.address,
      hexAddress: hexAddress(seed.address),
      source: seed.source,
      ...(seed.vectorIndex !== undefined ? { vectorIndex: seed.vectorIndex } : {}),
      ...(seed.label !== undefined ? { label: seed.label } : {}),
    }))
    .sort(
      (a, b) =>
        a.address - b.address ||
        a.source.localeCompare(b.source) ||
        (a.vectorIndex ?? 0) - (b.vectorIndex ?? 0),
    );

  return {
    vectors,
    entryPoints,
    functions: codeMapFunctions,
    directCalls,
    indirectCalls,
    unresolvedTargets: [...unresolved].sort((a, b) => a - b).map((address) => hexAddress(address)),
    jumpTables,
    dataReferences,
    dataRegions,
    warnings,
    instructionAddresses: new Set(allDecoded.keys()),
    functionRanges,
  };
}

// ---------------------------------------------------------------------------
// Fuzz-покрытие (детерминированные входы + collectCodeCoverage эмулятора)
// ---------------------------------------------------------------------------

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

function normalizeFuzzOptions(
  fuzz: boolean | CodeMapFuzzOptions | undefined,
): { enabled: boolean; iterations: number; frames: number; seed: number; maxStepsPerRun: number; region: "ntsc" | "pal" } {
  if (fuzz === false) {
    return {
      enabled: false,
      iterations: 0,
      frames: 0,
      seed: DEFAULT_CODE_MAP_FUZZ_SEED,
      maxStepsPerRun: DEFAULT_CODE_MAP_MAX_STEPS_PER_RUN,
      region: "ntsc",
    };
  }
  const raw = fuzz === undefined || fuzz === true ? {} : fuzz;
  const iterations = raw.iterations ?? DEFAULT_CODE_MAP_FUZZ_ITERATIONS;
  const frames = raw.frames ?? DEFAULT_CODE_MAP_FUZZ_FRAMES;
  const seed = raw.seed ?? DEFAULT_CODE_MAP_FUZZ_SEED;
  const maxStepsPerRun = raw.maxStepsPerRun ?? DEFAULT_CODE_MAP_MAX_STEPS_PER_RUN;
  const region = raw.region ?? "ntsc";
  if (!Number.isInteger(iterations) || iterations < 1 || iterations > MAX_CODE_MAP_FUZZ_ITERATIONS) {
    throw new Error(`fuzz.iterations must be an integer in 1..${MAX_CODE_MAP_FUZZ_ITERATIONS}`);
  }
  if (!Number.isInteger(frames) || frames < 1 || frames > MAX_CODE_MAP_FUZZ_FRAMES) {
    throw new Error(`fuzz.frames must be an integer in 1..${MAX_CODE_MAP_FUZZ_FRAMES}`);
  }
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) {
    throw new Error("fuzz.seed must be an integer in 0..4294967295");
  }
  if (
    !Number.isInteger(maxStepsPerRun) ||
    maxStepsPerRun < 1 ||
    maxStepsPerRun > MAX_CODE_MAP_FUZZ_STEPS_PER_RUN
  ) {
    throw new Error(`fuzz.maxStepsPerRun must be an integer in 1..${MAX_CODE_MAP_FUZZ_STEPS_PER_RUN}`);
  }
  if (region !== "ntsc" && region !== "pal") {
    throw new Error("fuzz.region must be 'ntsc' or 'pal'");
  }
  return { enabled: true, iterations, frames, seed, maxStepsPerRun, region };
}

function buildFuzzInputFrames(
  runIndex: number,
  frames: number,
  seed: number,
): EmulatorInputFrame[] {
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

function buildFuzzSummary(
  enabled: boolean,
  normalizedFuzz: { iterations: number; frames: number; seed: number; maxStepsPerRun: number; region: "ntsc" | "pal" },
  runs: CodeMapFuzzRun[],
  uniqueExecuted: Map<number, number>,
  discoveredEntryPoints: number[],
  romLength: number,
): CodeMapFuzzSummary {
  let executedRomAddresses = 0;
  for (const address of uniqueExecuted.keys()) {
    if (address < romLength) executedRomAddresses++;
  }
  return {
    enabled,
    iterations: normalizedFuzz.iterations,
    frames: normalizedFuzz.frames,
    seed: normalizedFuzz.seed,
    maxStepsPerRun: normalizedFuzz.maxStepsPerRun,
    region: normalizedFuzz.region,
    runs,
    uniqueExecutedAddresses: uniqueExecuted.size,
    executedRomAddresses,
    discoveredEntryPoints,
  };
}

/**
 * Строит карту кода/данных ROM без game-конфига.
 * Статический обход идёт от векторов, прямых JSR/BSR/JMP/Bcc и jump-таблиц;
 * при включённом fuzz (по умолчанию) выполняется серия детерминированных входов
 * через встроенный эмулятор, новые исполненные адреса становятся точками входа,
 * после чего статический обход повторяется.
 */
export function analyzeRomCodeMap(
  rom: Uint8Array,
  options: CodeMapOptions = {},
): CodeMapReport {
  if (!(rom instanceof Uint8Array) || rom.length < 0x200) {
    throw new Error("ROM must be a Uint8Array of at least 0x200 bytes");
  }
  const normalized = {
    maxFunctions: options.maxFunctions ?? DEFAULT_CODE_MAP_MAX_FUNCTIONS,
    maxInstructions: options.maxInstructions ?? DEFAULT_CODE_MAP_MAX_INSTRUCTIONS,
    maxInstructionsPerFunction:
      options.maxInstructionsPerFunction ?? DEFAULT_CODE_MAP_MAX_INSTRUCTIONS_PER_FUNCTION,
    maxJumpTableEntries: options.maxJumpTableEntries ?? DEFAULT_CODE_MAP_MAX_JUMP_TABLE_ENTRIES,
  };
  if (
    !Number.isInteger(normalized.maxFunctions) ||
    normalized.maxFunctions < 1 ||
    normalized.maxFunctions > MAX_CODE_MAP_FUNCTIONS_LIMIT
  ) {
    throw new Error(`maxFunctions must be an integer in 1..${MAX_CODE_MAP_FUNCTIONS_LIMIT}`);
  }
  if (
    !Number.isInteger(normalized.maxInstructions) ||
    normalized.maxInstructions < 1 ||
    normalized.maxInstructions > MAX_CODE_MAP_INSTRUCTIONS_LIMIT
  ) {
    throw new Error(`maxInstructions must be an integer in 1..${MAX_CODE_MAP_INSTRUCTIONS_LIMIT}`);
  }
  if (
    !Number.isInteger(normalized.maxInstructionsPerFunction) ||
    normalized.maxInstructionsPerFunction < 1 ||
    normalized.maxInstructionsPerFunction > MAX_CODE_MAP_INSTRUCTIONS_LIMIT
  ) {
    throw new Error(
      `maxInstructionsPerFunction must be an integer in 1..${MAX_CODE_MAP_INSTRUCTIONS_LIMIT}`,
    );
  }
  if (
    !Number.isInteger(normalized.maxJumpTableEntries) ||
    normalized.maxJumpTableEntries < 1 ||
    normalized.maxJumpTableEntries > 1024
  ) {
    throw new Error("maxJumpTableEntries must be an integer in 1..1024");
  }
  const fuzz = normalizeFuzzOptions(options.fuzz);

  let staticMap = buildStatic(rom, normalized);
  const runs: CodeMapFuzzRun[] = [];
  const uniqueExecuted = new Map<number, number>();

  if (fuzz.enabled) {
    for (let runIndex = 0; runIndex < fuzz.iterations; runIndex++) {
      const inputFrames = buildFuzzInputFrames(runIndex, fuzz.frames, fuzz.seed);
      const result = runM68kEmulator(rom, {
        maxFrames: fuzz.frames,
        maxSteps: fuzz.maxStepsPerRun,
        cyclesPerFrame: DEFAULT_CYCLES_PER_FRAME,
        vdpRegion: fuzz.region,
        exceptionMode: "vector",
        traceLimit: 0,
        maxRecordedWrites: 0,
        inputFrames,
        collectCodeCoverage: true,
      });
      const coverage = result.codeCoverage;
      let hits = 0;
      let executedRomAddresses = 0;
      if (coverage) {
        for (const entry of coverage.entries) {
          const address = entry.address & ADDRESS_MASK;
          hits += entry.hits;
          if (address < rom.length) executedRomAddresses++;
          uniqueExecuted.set(address, (uniqueExecuted.get(address) ?? 0) + entry.hits);
        }
      }
      runs.push({
        id: runIndex === 0 ? "idle" : `fuzz-${runIndex}`,
        seed: runIndex === 0 ? 0 : (fuzz.seed ^ Math.imul(runIndex + 1, 0x9e3779b1)) >>> 0,
        frames: result.frames,
        steps: result.steps,
        cycles: result.cycles,
        stopReason: result.stopReason,
        uniqueExecutedAddresses: coverage?.uniqueInstructions ?? 0,
        executedRomAddresses,
        hits,
      });
    }

    const discovered = new Set<number>();
    for (const address of uniqueExecuted.keys()) {
      if (!isCodeAddress(rom, address)) continue;
      const insideKnownFunction = staticMap.functionRanges.some(
        (range) => address >= range.startAddress && address < range.endAddress,
      );
      if (insideKnownFunction) continue;
      if (staticMap.instructionAddresses.has(address)) continue;
      discovered.add(address);
    }
    const discoveredEntryPoints = [...discovered].sort((a, b) => a - b);
    if (discoveredEntryPoints.length > 0) {
      staticMap = buildStatic(
        rom,
        normalized,
        discoveredEntryPoints.map((address) => ({ address, source: "fuzz" as const })),
      );
    }

    // Отмечаем функции, покрытые fuzz-выполнением.
    const fuzzHitsByFunction = new Map<string, number>();
    for (const fn of staticMap.functions) {
      let hitCount = 0;
      for (const address of uniqueExecuted.keys()) {
        if (staticMap.instructionAddresses.has(address)) {
          // Адрес инструкции может принадлежать только одной функции (owner в buildStatic).
          // Для O(1) используем диапазон [address,endAddress).
          if (address >= fn.address && address < fn.endAddress) hitCount++;
        }
      }
      fuzzHitsByFunction.set(fn.key, hitCount);
    }
    for (const fn of staticMap.functions) {
      const hits = fuzzHitsByFunction.get(fn.key) ?? 0;
      fn.fuzzHitInstructions = hits;
      fn.reachedByFuzz = hits > 0 || fn.entrySources.includes("fuzz");
    }
  }

  const executed = [...uniqueExecuted.keys()];
  const executedRom = executed.filter((address) => address < rom.length);
  let coveredStatic = 0;
  for (const address of executed) {
    if (staticMap.instructionAddresses.has(address)) coveredStatic++;
  }
  const functionsReachedByFuzz = staticMap.functions.filter((fn) => fn.reachedByFuzz).length;
  const fuzzSummary = buildFuzzSummary(
    fuzz.enabled,
    fuzz,
    runs,
    uniqueExecuted,
    staticMap.functions
      .filter((fn) => fn.entrySources.includes("fuzz"))
      .map((fn) => fn.address)
      .sort((a, b) => a - b),
    rom.length,
  );

  return {
    schemaVersion: CODE_MAP_SCHEMA_VERSION,
    format: CODE_MAP_FORMAT,
    rom: { size: rom.length, sha256: sha256Hex(rom) },
    config: {
      ...normalized,
      fuzz: {
        iterations: fuzz.iterations,
        frames: fuzz.frames,
        seed: fuzz.seed,
        maxStepsPerRun: fuzz.maxStepsPerRun,
        region: fuzz.region,
      },
    },
    vectors: staticMap.vectors,
    entryPoints: staticMap.entryPoints,
    functions: staticMap.functions,
    directCalls: staticMap.directCalls,
    indirectCalls: staticMap.indirectCalls,
    unresolvedTargets: staticMap.unresolvedTargets,
    jumpTables: staticMap.jumpTables,
    dataReferences: staticMap.dataReferences,
    dataRegions: staticMap.dataRegions,
    coverage: {
      functionCount: staticMap.functions.length,
      instructionCount: staticMap.instructionAddresses.size,
      directCallCount: staticMap.directCalls.length,
      indirectCallCount: staticMap.indirectCalls.length,
      resolvedIndirectCallCount: staticMap.indirectCalls.filter((call) => call.resolvedTargets.length > 0)
        .length,
      jumpTableCount: staticMap.jumpTables.length,
      dataReferenceCount: staticMap.dataReferences.length,
      fuzzExecutedInstructions: uniqueExecuted.size,
      fuzzExecutedRomInstructions: executedRom.length,
      fuzzCoveredStaticInstructions: coveredStatic,
      fuzzDiscoveredEntryPoints: fuzzSummary.discoveredEntryPoints.length,
      functionsReachedByFuzz,
      functionCoverageRatio:
        staticMap.functions.length === 0
          ? 0
          : Math.round((functionsReachedByFuzz / staticMap.functions.length) * 1_000_000) /
            1_000_000,
    },
    fuzz: fuzzSummary,
    warnings: staticMap.warnings,
  };
}

// ---------------------------------------------------------------------------
// zod-схема отчёта, валидация, хеш
// ---------------------------------------------------------------------------

const hexAddressSchema = z.string().regex(/^0x[0-9A-F]{6,}$/);
const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/);
const nonNegativeInt = z.number().int().min(0);
const positiveInt = z.number().int().min(1);

const codeMapEntrySourceSchema = z.enum(["vector", "call", "jump-table", "fuzz"]);
const codeMapConfidenceSchema = z.enum(["high", "medium", "low"]);
const codeMapRegionSchema = z.enum(["rom", "ram", "io", "other"]);

const codeMapVectorSchema = z.object({
  index: nonNegativeInt,
  name: z.string().min(1),
  address: nonNegativeInt,
  hexAddress: hexAddressSchema,
  isCodeTarget: z.boolean(),
});

const codeMapEntryPointSchema = z.object({
  address: nonNegativeInt,
  hexAddress: hexAddressSchema,
  source: codeMapEntrySourceSchema,
  vectorIndex: nonNegativeInt.optional(),
  label: z.string().min(1).optional(),
});

const codeMapDirectCallSchema = z.object({
  functionKey: z.string().min(1),
  instructionAddress: nonNegativeInt,
  targetAddress: nonNegativeInt,
  mnemonic: z.enum(["jsr", "bsr", "jmp"]),
  kind: z.enum(["call", "tail"]),
  resolvedFunctionKey: z.string().min(1).nullable(),
});

const codeMapIndirectCallSchema = z.object({
  functionKey: z.string().min(1),
  instructionAddress: nonNegativeInt,
  mnemonic: z.enum(["jsr", "jmp"]),
  operand: z.string().min(1),
  resolvedTargets: z.array(nonNegativeInt),
});

const codeMapFunctionDirectCallSchema = codeMapDirectCallSchema.omit({ functionKey: true });
const codeMapFunctionIndirectCallSchema = codeMapIndirectCallSchema.omit({ functionKey: true });

const codeMapNameCandidateSchema = z.object({
  name: z.string().min(1),
  confidence: codeMapConfidenceSchema,
  evidence: z.array(z.string().min(1)).min(1),
});

const codeMapFunctionSchema = z.object({
  key: z.string().min(1),
  address: nonNegativeInt,
  hexAddress: hexAddressSchema,
  endAddress: nonNegativeInt,
  hexEndAddress: hexAddressSchema,
  instructionCount: nonNegativeInt,
  entrySources: z.array(codeMapEntrySourceSchema),
  vectorIndices: z.array(nonNegativeInt),
  directCalls: z.array(codeMapFunctionDirectCallSchema),
  indirectCalls: z.array(codeMapFunctionIndirectCallSchema),
  jumpTableSites: z.array(nonNegativeInt),
  nameCandidates: z.array(codeMapNameCandidateSchema),
  reachedByFuzz: z.boolean(),
  fuzzHitInstructions: nonNegativeInt,
});

const codeMapJumpTableEntrySchema = z.object({
  index: nonNegativeInt,
  rawValue: nonNegativeInt,
  targetAddress: nonNegativeInt,
});

const codeMapJumpTableSchema = z.object({
  functionKey: z.string().min(1),
  instructionAddress: nonNegativeInt,
  tableAddress: nonNegativeInt,
  entrySize: z.union([z.literal(2), z.literal(4)]),
  interpretation: z.enum(["absolute32", "signed16-relative"]),
  relativeBase: nonNegativeInt.nullable(),
  entryCount: nonNegativeInt,
  entries: z.array(codeMapJumpTableEntrySchema),
  targets: z.array(nonNegativeInt),
});

const codeMapDataReferenceSchema = z.object({
  functionKey: z.string().min(1),
  instructionAddress: nonNegativeInt,
  kind: z.enum(["abs", "pcrel"]),
  targetAddress: nonNegativeInt,
  width: z.enum(["w", "l"]),
  region: codeMapRegionSchema,
  portName: z.string().min(1).optional(),
});

const codeMapDataRegionSchema = z.object({
  startAddress: nonNegativeInt,
  endAddress: nonNegativeInt,
  kind: z.enum(["jump-table", "referenced-data"]),
  evidence: z.string().min(1),
});

const codeMapFuzzRunSchema = z.object({
  id: z.string().min(1),
  seed: nonNegativeInt,
  frames: nonNegativeInt,
  steps: nonNegativeInt,
  cycles: nonNegativeInt,
  stopReason: z.string().min(1),
  uniqueExecutedAddresses: nonNegativeInt,
  executedRomAddresses: nonNegativeInt,
  hits: nonNegativeInt,
});

const codeMapFuzzSummarySchema = z.object({
  enabled: z.boolean(),
  iterations: nonNegativeInt,
  frames: nonNegativeInt,
  seed: nonNegativeInt,
  maxStepsPerRun: positiveInt,
  region: z.enum(["ntsc", "pal"]),
  runs: z.array(codeMapFuzzRunSchema),
  uniqueExecutedAddresses: nonNegativeInt,
  executedRomAddresses: nonNegativeInt,
  discoveredEntryPoints: z.array(nonNegativeInt),
});

const codeMapCoverageSchema = z.object({
  functionCount: nonNegativeInt,
  instructionCount: nonNegativeInt,
  directCallCount: nonNegativeInt,
  indirectCallCount: nonNegativeInt,
  resolvedIndirectCallCount: nonNegativeInt,
  jumpTableCount: nonNegativeInt,
  dataReferenceCount: nonNegativeInt,
  fuzzExecutedInstructions: nonNegativeInt,
  fuzzExecutedRomInstructions: nonNegativeInt,
  fuzzCoveredStaticInstructions: nonNegativeInt,
  fuzzDiscoveredEntryPoints: nonNegativeInt,
  functionsReachedByFuzz: nonNegativeInt,
  functionCoverageRatio: z.number().min(0).max(1),
});

export const codeMapReportSchema = z
  .object({
    schemaVersion: z.literal(CODE_MAP_SCHEMA_VERSION),
    format: z.literal(CODE_MAP_FORMAT),
    rom: z.object({ size: positiveInt, sha256: sha256Schema }),
    config: z.object({
      maxFunctions: positiveInt,
      maxInstructions: positiveInt,
      maxInstructionsPerFunction: positiveInt,
      maxJumpTableEntries: positiveInt,
      fuzz: z.object({
        iterations: nonNegativeInt,
        frames: nonNegativeInt,
        seed: nonNegativeInt,
        maxStepsPerRun: positiveInt,
        region: z.enum(["ntsc", "pal"]),
      }),
    }),
    vectors: z.array(codeMapVectorSchema),
    entryPoints: z.array(codeMapEntryPointSchema),
    functions: z.array(codeMapFunctionSchema),
    directCalls: z.array(codeMapDirectCallSchema),
    indirectCalls: z.array(codeMapIndirectCallSchema),
    unresolvedTargets: z.array(hexAddressSchema),
    jumpTables: z.array(codeMapJumpTableSchema),
    dataReferences: z.array(codeMapDataReferenceSchema),
    dataRegions: z.array(codeMapDataRegionSchema),
    coverage: codeMapCoverageSchema,
    fuzz: codeMapFuzzSummarySchema,
    warnings: z.array(z.string()),
  })
  .strict()
  .superRefine((report, ctx) => {
    const keys = new Set<string>();
    report.functions.forEach((fn, index) => {
      if (keys.has(fn.key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["functions", index, "key"],
          message: `duplicate function key ${fn.key}`,
        });
      }
      keys.add(fn.key);
      if (fn.endAddress <= fn.address) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["functions", index, "endAddress"],
          message: "function endAddress must be greater than address",
        });
      }
    });
    if (report.coverage.functionCount !== report.functions.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["coverage", "functionCount"],
        message: "coverage.functionCount must match functions.length",
      });
    }
    if (report.coverage.directCallCount !== report.directCalls.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["coverage", "directCallCount"],
        message: "coverage.directCallCount must match directCalls.length",
      });
    }
    if (report.coverage.indirectCallCount !== report.indirectCalls.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["coverage", "indirectCallCount"],
        message: "coverage.indirectCallCount must match indirectCalls.length",
      });
    }
    if (report.coverage.jumpTableCount !== report.jumpTables.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["coverage", "jumpTableCount"],
        message: "coverage.jumpTableCount must match jumpTables.length",
      });
    }
    if (report.coverage.dataReferenceCount !== report.dataReferences.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["coverage", "dataReferenceCount"],
        message: "coverage.dataReferenceCount must match dataReferences.length",
      });
    }
    if (report.fuzz.enabled && report.fuzz.runs.length !== report.fuzz.iterations) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["fuzz", "runs"],
        message: "fuzz.runs length must match fuzz.iterations when enabled",
      });
    }
    report.jumpTables.forEach((table, index) => {
      if (table.entries.length !== table.entryCount) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["jumpTables", index, "entryCount"],
          message: "entryCount must match entries.length",
        });
      }
    });
    report.dataRegions.forEach((region, index) => {
      if (region.endAddress <= region.startAddress) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["dataRegions", index, "endAddress"],
          message: "data region endAddress must be greater than startAddress",
        });
      }
    });
  });

export class CodeMapValidationError extends Error {
  readonly errors: string[];
  constructor(errors: string[]) {
    super(`Invalid code map: ${errors.join("; ")}`);
    this.name = "CodeMapValidationError";
    this.errors = errors;
  }
}

export type CodeMapValidationResult =
  | { success: true; report: CodeMapReport }
  | { success: false; errors: string[] };

export function validateCodeMap(value: unknown): CodeMapValidationResult {
  const parsed = codeMapReportSchema.safeParse(value);
  if (parsed.success) return { success: true, report: parsed.data as CodeMapReport };
  return {
    success: false,
    errors: parsed.error.issues.map((issue) => {
      const where = issue.path.length > 0 ? issue.path.join(".") : "(root)";
      return `${where}: ${issue.message}`;
    }),
  };
}

export function parseCodeMap(value: unknown): CodeMapReport {
  const result = validateCodeMap(value);
  if (!result.success) throw new CodeMapValidationError(result.errors);
  return result.report;
}

export function parseCodeMapJson(json: string): CodeMapReport {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch (error) {
    throw new CodeMapValidationError([
      `invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
    ]);
  }
  return parseCodeMap(value);
}

/** Детерминированный хеш отчёта (SHA-256 канонического JSON). */
export function computeCodeMapHash(report: CodeMapReport): string {
  return sha256Hex(canonicalJson(report));
}
