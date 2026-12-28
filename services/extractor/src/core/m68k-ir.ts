// Этап 11.1: M68k → IR с точной семантикой флагов.
// Детерминированный декодер MC68000 (из байтов ROM) в типизированный, версионируемый IR.
// Модуль браузерно-безопасен (без Node-builtins): используется бэкендами TS/WASM и AOT-сборкой пака.

import { z } from "zod";
import { canonicalJson, sha256Hex } from "@ai-gen-reverser/contracts/content-hash.js";

export const M68K_IR_SCHEMA_VERSION = 1 as const;
export const M68K_IR_FORMAT = "m68k-ir" as const;
export const M68K_IR_GENERATOR = "ai-gen-reverser/m68k-ir" as const; // 0.1.0
export const M68K_IR_GENERATOR_VERSION = "0.1.0" as const;

export const DEFAULT_IR_INSTRUCTION_COUNT = 256;
export const MAX_IR_INSTRUCTION_COUNT = 10_000;
export const MAX_IR_INSTRUCTIONS = 20_000;
export const MAX_IR_WARNINGS = 1024;

export type M68kIrSize = 1 | 2 | 4;

// ---------------------------------------------------------------------------
// Effective addresses
// ---------------------------------------------------------------------------

export type M68kIrEa =
  | { kind: "dreg"; register: number }
  | { kind: "areg"; register: number }
  | { kind: "ind"; register: number }
  | { kind: "postinc"; register: number }
  | { kind: "predec"; register: number }
  | { kind: "disp"; register: number; displacement: number }
  | { kind: "indexed"; register: number; extension: number }
  | { kind: "absw"; displacement: number }
  | { kind: "absl"; address: number }
  | { kind: "pcdisp"; displacement: number; pcBase: number }
  | { kind: "pcindexed"; extension: number; pcBase: number }
  | { kind: "imm"; value: number };

const registerSchema = z.number().int().min(0).max(7);
const signed16Schema = z.number().int().min(-32768).max(32767);
const u16Schema = z.number().int().min(0).max(0xffff);
const u32Schema = z.number().int().min(0).max(0xffffffff);
const u8Schema = z.number().int().min(0).max(0xff);

export const m68kIrEaSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("dreg"), register: registerSchema }).strict(),
  z.object({ kind: z.literal("areg"), register: registerSchema }).strict(),
  z.object({ kind: z.literal("ind"), register: registerSchema }).strict(),
  z.object({ kind: z.literal("postinc"), register: registerSchema }).strict(),
  z.object({ kind: z.literal("predec"), register: registerSchema }).strict(),
  z.object({ kind: z.literal("disp"), register: registerSchema, displacement: signed16Schema }).strict(),
  z.object({ kind: z.literal("indexed"), register: registerSchema, extension: u16Schema }).strict(),
  z.object({ kind: z.literal("absw"), displacement: signed16Schema }).strict(),
  z.object({ kind: z.literal("absl"), address: u32Schema }).strict(),
  z.object({ kind: z.literal("pcdisp"), displacement: signed16Schema, pcBase: u32Schema }).strict(),
  z.object({ kind: z.literal("pcindexed"), extension: u16Schema, pcBase: u32Schema }).strict(),
  z.object({ kind: z.literal("imm"), value: u32Schema }).strict(),
]);

// ---------------------------------------------------------------------------
// Instruction schema (discriminated by kind)
// ---------------------------------------------------------------------------

const sizeSchema = z.union([z.literal(1), z.literal(2), z.literal(4)]);

const instructionBase = {
  address: u32Schema,
  opcode: u16Schema,
  mnemonic: z.string().min(1).max(64),
  text: z.string().min(1).max(256),
  size: sizeSchema,
  byteLength: z.number().int().min(2).max(16),
  nextAddress: u32Schema,
  /** Базовые/статические такты; для условных переходов и сдвигов уточняются в бэкендах. */
  cycles: z.number().int().min(0).max(100000),
};

const baseFields = {
  address: u32Schema,
  opcode: u16Schema,
  mnemonic: z.string().min(1).max(64),
  text: z.string().min(1).max(256),
  size: sizeSchema,
  byteLength: z.number().int().min(2).max(16),
  nextAddress: u32Schema,
  cycles: z.number().int().min(0).max(100000),
};
void instructionBase;

function inst<K extends string, T extends z.ZodRawShape>(kind: K, fields: T) {
  return z.object({ ...baseFields, kind: z.literal(kind), ...fields }).strict();
}

const conditionSchema = z.number().int().min(0).max(15);

export const m68kIrInstructionSchema = z.discriminatedUnion("kind", [
  inst("move", { src: m68kIrEaSchema, dst: m68kIrEaSchema, moveAddress: z.boolean() }),
  inst("moveq", { register: registerSchema, immediate: u32Schema }),
  inst("alu", {
    operation: z.enum(["add", "sub", "and", "or", "eor", "cmp"]),
    src: m68kIrEaSchema,
    dst: m68kIrEaSchema,
  }),
  inst("addressAlu", {
    operation: z.enum(["add", "sub", "cmp"]),
    areg: registerSchema,
    src: m68kIrEaSchema,
  }),
  inst("addx", {
    operation: z.enum(["add", "sub"]),
    mode: z.enum(["register", "predecrement"]),
    srcReg: registerSchema,
    dstReg: registerSchema,
  }),
  inst("cmpm", { srcAreg: registerSchema, dstAreg: registerSchema }),
  inst("bcd", {
    operation: z.enum(["abcd", "sbcd"]),
    mode: z.enum(["register", "predecrement"]),
    srcReg: registerSchema,
    dstReg: registerSchema,
  }),
  inst("nbcd", { dst: m68kIrEaSchema }),
  inst("unary", {
    operation: z.enum(["clr", "neg", "negx", "not", "tst", "tas"]),
    dst: m68kIrEaSchema,
  }),
  inst("ext", { register: registerSchema }),
  inst("swap", { register: registerSchema }),
  inst("mul", { signed: z.boolean(), dstReg: registerSchema, src: m68kIrEaSchema }),
  inst("div", { signed: z.boolean(), dstReg: registerSchema, src: m68kIrEaSchema }),
  inst("shift", {
    type: z.enum(["as", "ls", "rox", "ro"]),
    direction: z.enum(["left", "right"]),
    memory: z.boolean(),
    countKind: z.enum(["immediate", "register"]),
    count: u8Schema,
    countReg: registerSchema.optional(),
    dst: m68kIrEaSchema,
  }),
  inst("bit", {
    operation: z.enum(["btst", "bchg", "bclr", "bset"]),
    dynamic: z.boolean(),
    bitReg: registerSchema.optional(),
    bit: u16Schema.optional(),
    dst: m68kIrEaSchema,
  }),
  inst("moveToCcr", { src: m68kIrEaSchema }),
  inst("moveToSr", { src: m68kIrEaSchema }),
  inst("moveFromSr", { dst: m68kIrEaSchema }),
  inst("moveUsp", { direction: z.enum(["toUsp", "fromUsp"]), areg: registerSchema }),
  inst("logicToStatus", {
    target: z.enum(["ccr", "sr"]),
    operation: z.enum(["and", "or", "eor"]),
    immediate: u16Schema,
  }),
  inst("exg", {
    mode: z.enum(["dd", "aa", "da"]),
    rx: registerSchema,
    ry: registerSchema,
  }),
  inst("link", { areg: registerSchema, displacement: signed16Schema }),
  inst("unlk", { areg: registerSchema }),
  inst("movem", {
    direction: z.enum(["toMemory", "fromMemory"]),
    mask: u16Schema,
    ea: m68kIrEaSchema,
  }),
  inst("movep", {
    direction: z.enum(["toMemory", "fromMemory"]),
    dreg: registerSchema,
    areg: registerSchema,
    displacement: signed16Schema,
  }),
  inst("chk", { register: registerSchema, src: m68kIrEaSchema }),
  inst("branch", { condition: conditionSchema, target: u32Schema, width: z.enum(["s", "w"]) }),
  inst("dbcc", { condition: conditionSchema, register: registerSchema, target: u32Schema }),
  inst("scc", { condition: conditionSchema, dst: m68kIrEaSchema }),
  inst("jump", { isCall: z.boolean(), target: m68kIrEaSchema }),
  inst("lea", { areg: registerSchema, src: m68kIrEaSchema }),
  inst("pea", { src: m68kIrEaSchema }),
  inst("rts", {}),
  inst("rte", {}),
  inst("rtr", {}),
  inst("nop", {}),
  inst("reset", {}),
  inst("trapv", {}),
  inst("illegal", {}),
  inst("stop", { immediate: u16Schema }),
  inst("trap", { vector: z.number().int().min(0).max(15) }),
  inst("exception", { reason: z.enum(["line-a", "line-f"]) }),
  inst("unsupported", { reason: z.string().min(1).max(256) }),
]);

export type M68kIrInstruction = z.output<typeof m68kIrInstructionSchema>;
export type M68kIrInstructionKind = M68kIrInstruction["kind"];
export type M68kIrInstructionOf<K extends M68kIrInstructionKind> = Extract<M68kIrInstruction, { kind: K }>;

/** Читатель байтов 24-битного адресного пространства для декодера/линкера. */
export type M68kIrByteReader = (address: number) => number | undefined;

/** Минимальный общий вид программы для бэкендов TS/WASM (одиночное окно или связанная программа). */
export interface M68kCoreProgram {
  schemaVersion: number;
  format: string;
  generator: string;
  generatorVersion: string;
  entryAddress: number;
  instructions: M68kIrInstruction[];
  contentHash: string;
}

/** Проверка границ цели косвенного JMP/JSR в сгенерированном ядре (этап 11.2). */
export interface M68kCoreIndirectCheck {
  instructionAddress: number;
  check: "target-set" | "code-bounds";
  bounds: Array<{ startAddress: number; endAddress: number }>;
  resolvedTargets: number[];
}

// ---------------------------------------------------------------------------
// Program
// ---------------------------------------------------------------------------

export const m68kIrProgramSchema = z
  .object({
    schemaVersion: z.literal(M68K_IR_SCHEMA_VERSION),
    format: z.literal(M68K_IR_FORMAT),
    generator: z.literal(M68K_IR_GENERATOR),
    generatorVersion: z.literal(M68K_IR_GENERATOR_VERSION),
    entryAddress: u32Schema,
    instructions: z.array(m68kIrInstructionSchema).min(1).max(MAX_IR_INSTRUCTIONS),
    warnings: z.array(z.string().max(512)).max(MAX_IR_WARNINGS),
    contentHash: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();

export type M68kIrProgram = z.output<typeof m68kIrProgramSchema>;

export interface BuildM68kIrProgramOptions {
  entryAddress: number;
  instructionCount?: number;
  maxBytes?: number;
  /** Максимум инструкций (предохранитель от слишком длинных окон). */
  maxInstructions?: number;
  /** Остановиться после первой встреченной терминальной инструкции (RTS/RTE/STOP/TRAP/ILLEGAL). */
  stopAtTerminator?: boolean;
}

export class M68kIrError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "M68kIrError";
  }
}

export class M68kIrValidationError extends M68kIrError {
  readonly issues: string[];

  constructor(issues: string[]) {
    super(`Invalid m68k IR: ${issues.join("; ")}`);
    this.name = "M68kIrValidationError";
    this.issues = issues;
  }
}

// ---------------------------------------------------------------------------
// Decoder
// ---------------------------------------------------------------------------

const ADDRESS_MASK = 0xffffff;
const SR_C = 0x0001;
const SR_V = 0x0002;
const SR_Z = 0x0004;
const SR_N = 0x0008;
const SR_X = 0x0010;
const SR_S = 0x2000;

const CONDITION_NAMES = [
  "t", "f", "hi", "ls", "cc", "cs", "ne", "eq", "vc", "vs", "pl", "mi", "ge", "lt", "gt", "le",
] as const;
const SHIFT_NAMES = ["as", "ls", "rox", "ro"] as const;

function sizeMask(size: M68kIrSize): number {
  return size === 1 ? 0xff : size === 2 ? 0xffff : 0xffffffff;
}

function maskHex(size: M68kIrSize): string {
  return size === 1 ? "0xff" : size === 2 ? "0xffff" : "0xffffffff";
}

function sizeSuffix(size: M68kIrSize): "b" | "w" | "l" {
  return size === 1 ? "b" : size === 2 ? "w" : "l";
}

function signExtend(value: number, bits: number): number {
  const shift = 32 - bits;
  return (value << shift) >> shift;
}

function signExtend8(value: number): number {
  return signExtend(value & 0xff, 8);
}

function signExtend16(value: number): number {
  return signExtend(value & 0xffff, 16);
}

function hex(value: number, width = 6): string {
  return `0x${(value >>> 0).toString(16).toLowerCase().padStart(width, "0")}`;
}

function isDataAlterable(mode: number, reg: number): boolean {
  return mode !== 1 && !(mode === 7 && reg >= 2) && !(mode === 7 && reg === 4);
}

/** Число тактов расчёта эффективного адреса (и чтения/записи через него) MC68000. */
function eaCycles(mode: number, reg: number, size: number): number {
  let base = 0;
  switch (mode) {
    case 0:
    case 1:
      base = 0;
      break;
    case 2:
    case 3:
      base = 4;
      break;
    case 4:
      base = 6;
      break;
    case 5:
      base = 8;
      break;
    case 6:
      base = 10;
      break;
    case 7:
      switch (reg) {
        case 0:
          base = 8;
          break;
        case 1:
          base = 12;
          break;
        case 2:
          base = 8;
          break;
        case 3:
          base = 10;
          break;
        case 4:
          base = 4;
          break;
        default:
          base = 0;
      }
      break;
    default:
      base = 0;
  }
  // Длинный операнд в памяти/непосредственный требует дополнительного шинного цикла (4 такта).
  if (size === 4 && mode >= 2) base += 4;
  return base;
}

/** Запись в память: predecrement-адресация у MOVE на 2 такта дешевле чтения. */
function eaWriteCycles(mode: number, reg: number, size: number): number {
  const cycles = eaCycles(mode, reg, size);
  return mode === 4 ? cycles - 2 : cycles;
}

/** Этап 12.6: такты LEA/PEA (официальная таблица MC68000: indexed — 12, abs.L — 12). */
function leaCycles(mode: number, reg: number): number {
  switch (mode) {
    case 2:
      return 4;
    case 5:
      return 8;
    case 6:
      return 12;
    case 7:
      switch (reg) {
        case 0:
        case 2:
          return 8;
        case 1:
        case 3:
          return 12;
        default:
          return 0;
      }
    default:
      return 0;
  }
}

/** Этап 12.6: такты управления JMP/JSR (JMP: (An)=8, d/abs.W/PC=10, abs.L=12, indexed=14). */
function jumpCycles(mode: number, reg: number, isCall: boolean): number {
  let base: number;
  if (mode === 2) base = 8;
  else if (mode === 5) base = 10;
  else if (mode === 6) base = 14;
  else if (mode === 7 && reg === 0) base = 10;
  else if (mode === 7 && reg === 1) base = 12;
  else if (mode === 7 && reg === 2) base = 10;
  else if (mode === 7 && reg === 3) base = 14;
  else base = 8;
  return isCall ? base + 8 : base;
}

function isMemoryEaMode(mode: number, reg: number): boolean {
  return (
    mode === 2 ||
    mode === 3 ||
    mode === 4 ||
    mode === 5 ||
    mode === 6 ||
    (mode === 7 && (reg === 0 || reg === 1 || reg === 2 || reg === 3))
  );
}

/** Базовые такты ALU op<ea>,Dn (ADD/SUB/AND/OR): byte/word 4, long 6/8 для direct/imm. */
function aluErBase(model: "add" | "cmp" | "logic", size: number, eaMode: number, eaReg: number): number {
  if (size !== 4) return model === "cmp" ? 4 : 4;
  if (model === "cmp") return 6;
  if (model === "logic") return eaMode <= 1 || (eaMode === 7 && eaReg === 4) ? 8 : 6;
  return eaMode <= 1 || (eaMode === 7 && eaReg === 4) ? 8 : 6;
}

/** Базовые такты ALU Dn,<M> без EA. */
function aluReBase(operation: "add" | "sub" | "logic" | "eor", size: number): number {
  if (operation === "eor") return size === 4 ? 12 : 8;
  return size === 4 ? 12 : 8;
}

function eaModeCycles(mode: number): number {
  return eaCycles(mode, 0, 2);
}

/** Дополнительные такты эффективного адреса (как в эмуляторе M68kState). */
export function m68kEaCycles(ea: M68kIrEa): number {
  switch (ea.kind) {
    case "dreg":
    case "areg":
      return 0;
    case "ind":
    case "postinc":
      return 4;
    case "predec":
      return 6;
    case "disp":
    case "absw":
    case "absl":
    case "pcdisp":
    case "pcindexed":
    case "imm":
      return 8;
    case "indexed":
      return 10;
  }
}

export function isMemoryEa(ea: M68kIrEa): boolean {
  return (
    ea.kind === "ind" ||
    ea.kind === "postinc" ||
    ea.kind === "predec" ||
    ea.kind === "disp" ||
    ea.kind === "indexed" ||
    ea.kind === "absw" ||
    ea.kind === "absl" ||
    ea.kind === "pcdisp" ||
    ea.kind === "pcindexed"
  );
}

export function isRegisterEa(ea: M68kIrEa): boolean {
  return ea.kind === "dreg" || ea.kind === "areg";
}

class IrDecodeFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IrDecodeFailure";
  }
}

interface DecodeContext {
  rom: Uint8Array;
  pc: number;
  startAddress: number;
  opcode: number;
}

class IrDecoder {
  private startAddress: number;
  private pc: number;
  private opcode = 0;

  constructor(private readonly readByte: M68kIrByteReader) {
    this.startAddress = 0;
    this.pc = 0;
  }

  begin(address: number): void {
    this.startAddress = address >>> 0;
    this.pc = address >>> 0;
    this.opcode = 0;
  }

  get address(): number {
    return this.startAddress;
  }

  get byteLength(): number {
    return (this.pc - this.startAddress) >>> 0;
  }

  private fetch16(): number {
    const hi = this.readByte(this.pc);
    const lo = this.readByte(this.pc + 1);
    if (hi === undefined || lo === undefined) {
      throw new IrDecodeFailure(`truncated instruction at ${hex(this.pc)}`);
    }
    const value = ((hi & 0xff) << 8) | (lo & 0xff);
    this.pc = (this.pc + 2) >>> 0;
    return value & 0xffff;
  }

  private fetch32(): number {
    const hi = this.fetch16();
    const lo = this.fetch16();
    return ((hi << 16) | lo) >>> 0;
  }

  private decodeEa(mode: number, reg: number, size: M68kIrSize): M68kIrEa {
    if (mode === 1 && size === 1) {
      throw new IrDecodeFailure("address register direct is not allowed for byte operand");
    }
    switch (mode) {
      case 0:
        return { kind: "dreg", register: reg };
      case 1:
        return { kind: "areg", register: reg };
      case 2:
        return { kind: "ind", register: reg };
      case 3:
        return { kind: "postinc", register: reg };
      case 4:
        return { kind: "predec", register: reg };
      case 5:
        return { kind: "disp", register: reg, displacement: signExtend16(this.fetch16()) };
      case 6:
        return { kind: "indexed", register: reg, extension: this.fetch16() };
      case 7:
        switch (reg) {
          case 0:
            return { kind: "absw", displacement: signExtend16(this.fetch16()) };
          case 1:
            return { kind: "absl", address: this.fetch32() };
          case 2: {
            const pcBase = this.pc >>> 0;
            const displacement = signExtend16(this.fetch16());
            return { kind: "pcdisp", displacement, pcBase };
          }
          case 3: {
            const pcBase = this.pc >>> 0;
            const extension = this.fetch16();
            return { kind: "pcindexed", extension, pcBase };
          }
          case 4: {
            const raw = size === 4 ? this.fetch32() : this.fetch16();
            return { kind: "imm", value: (raw & sizeMask(size)) >>> 0 };
          }
          default:
            throw new IrDecodeFailure(`invalid effective address mode 7/reg ${reg}`);
        }
      default:
        throw new IrDecodeFailure(`invalid effective address mode ${mode}`);
    }
  }

  /** Декодирует одну инструкцию по адресу; возвращает IR-описание без общих полей. */
  decodeAt(address: number): Omit<M68kIrInstruction, "address" | "opcode" | "byteLength" | "nextAddress"> {
    this.begin(address);
    const opcode = this.fetch16();
    this.opcode = opcode;
    const top = (opcode >> 12) & 0xf;
    const sizeBox: { value: M68kIrSize } = { value: 2 };
    let decoded: DecodedInstruction;
    switch (top) {
      case 0x0:
        decoded = this.decodeGroup0(opcode, sizeBox);
        break;
      case 0x1:
      case 0x2:
      case 0x3:
        decoded = this.decodeMove(opcode, top, sizeBox);
        break;
      case 0x4:
        decoded = this.decodeGroup4(opcode, sizeBox);
        break;
      case 0x5:
        decoded = this.decodeGroup5(opcode, sizeBox);
        break;
      case 0x6:
        decoded = this.decodeBcc(opcode, sizeBox);
        break;
      case 0x7:
        decoded = this.decodeMoveq(opcode, sizeBox);
        break;
      case 0x8:
        decoded = this.decodeGroup8(opcode, sizeBox);
        break;
      case 0x9:
      case 0xd:
        decoded = this.decodeAddSub(opcode, top === 0x9, sizeBox);
        break;
      case 0xa:
        decoded = {
          kind: "exception",
          reason: "line-a",
          mnemonic: "line-a",
          text: `line-a exception (opcode ${hex(opcode, 4)})`,
          size: 2,
          cycles: 34,
        };
        break;
      case 0xb:
        decoded = this.decodeGroupB(opcode, sizeBox);
        break;
      case 0xc:
        decoded = this.decodeGroupC(opcode, sizeBox);
        break;
      case 0xe:
        decoded = this.decodeGroupE(opcode, sizeBox);
        break;
      default:
        decoded = {
          kind: "exception",
          reason: "line-f",
          mnemonic: "line-f",
          text: `line-f exception (opcode ${hex(opcode, 4)})`,
          size: 2,
          cycles: 34,
        };
        break;
    }
    return {
      ...decoded,
      size: decoded.size ?? sizeBox.value,
      mnemonic: decoded.mnemonic,
    } as Omit<M68kIrInstruction, "address" | "opcode" | "byteLength" | "nextAddress">;
  }

  private eaText(ea: M68kIrEa): string {
    switch (ea.kind) {
      case "dreg":
        return `d${ea.register}`;
      case "areg":
        return `a${ea.register}`;
      case "ind":
        return `(a${ea.register})`;
      case "postinc":
        return `(a${ea.register})+`;
      case "predec":
        return `-(a${ea.register})`;
      case "disp":
        return `${ea.displacement}(a${ea.register})`;
      case "indexed":
        return `(${hex(ea.extension, 4)},a${ea.register})`;
      case "absw":
        return `${hex(ea.displacement >>> 0)}.w`;
      case "absl":
        return `${hex(ea.address)}.l`;
      case "pcdisp":
        return `${ea.displacement}(pc)`;
      case "pcindexed":
        return `(${hex(ea.extension, 4)},pc)`;
      case "imm":
        return `#${hex(ea.value)}`;
    }
  }

  private decodeGroup0(op: number, sizeBox: { value: M68kIrSize }): DecodedInstruction {
    const high = op & 0xff00;

    if (op === 0x003c || op === 0x023c || op === 0x0a3c) {
      const immediate = this.fetch16();
      const operation = op === 0x003c ? "or" : op === 0x023c ? "and" : "eor";
      return {
        kind: "logicToStatus",
        target: "ccr",
        operation,
        immediate,
        mnemonic: `${operation === "or" ? "ori" : operation === "and" ? "andi" : "eori"} #${hex(immediate & 0xff, 2)}, ccr`,
        text: `${operation === "or" ? "ori" : operation === "and" ? "andi" : "eori"} #${hex(immediate & 0xff, 2)}, ccr`,
        size: 2,
        cycles: 20,
      };
    }
    if (op === 0x007c || op === 0x027c || op === 0x0a7c) {
      const immediate = this.fetch16();
      const operation = op === 0x007c ? "or" : op === 0x027c ? "and" : "eor";
      const mnemonic = operation === "or" ? "ori" : operation === "and" ? "andi" : "eori";
      return {
        kind: "logicToStatus",
        target: "sr",
        operation,
        immediate,
        mnemonic: `${mnemonic}.sr #${hex(immediate, 4)}`,
        text: `${mnemonic}.sr #${hex(immediate, 4)}`,
        size: 2,
        cycles: 20,
      };
    }

    if (high === 0x0800) {
      sizeBox.value = 1;
      return this.decodeBitOp(op, false);
    }
    if ((op & 0xf100) === 0x0100) {
      return this.decodeBitOp(op, true);
    }

    const immNames: Record<number, { op: "or" | "and" | "sub" | "add" | "eor" | "cmp"; mnemonic: string }> = {
      0x0000: { op: "or", mnemonic: "ori" },
      0x0200: { op: "and", mnemonic: "andi" },
      0x0400: { op: "sub", mnemonic: "subi" },
      0x0600: { op: "add", mnemonic: "addi" },
      0x0a00: { op: "eor", mnemonic: "eori" },
      0x0c00: { op: "cmp", mnemonic: "cmpi" },
    };
    const entry = Object.hasOwn(immNames, high) ? immNames[high] : undefined;
    if (entry) {
      const sizeBits = (op >> 6) & 3;
      if (sizeBits === 3) throw new IrDecodeFailure(`${entry.mnemonic} with invalid size`);
      const size: M68kIrSize = sizeBits === 0 ? 1 : sizeBits === 1 ? 2 : 4;
      sizeBox.value = size;
      const immediate = size === 4 ? this.fetch32() : this.fetch16();
      const mode = (op >> 3) & 7;
      const reg = op & 7;
      if (!isDataAlterable(mode, reg)) throw new IrDecodeFailure(`${entry.mnemonic} with invalid destination`);
      const dst = this.decodeEa(mode, reg, size);
      const suffix = sizeSuffix(size);
      return {
        kind: "alu",
        operation: entry.op,
        src: { kind: "imm", value: (immediate & sizeMask(size)) >>> 0 },
        dst,
        mnemonic: `${entry.mnemonic}.${suffix}`,
        text: `${entry.mnemonic}.${suffix} #${hex(immediate & sizeMask(size), size * 2)}, ${this.eaText(dst)}`,
        size,
      cycles: mode === 0 ? (entry.op === "cmp" ? (size === 4 ? 14 : 8) : (size === 4 ? 16 : 8)) : (entry.op === "cmp" ? (size === 4 ? 12 : 8) : (size === 4 ? 20 : 12)) + eaCycles(mode, reg, size),
      };
    }

    throw new IrDecodeFailure(`group 0 opcode ${hex(op, 4)}`);
  }

  private decodeBitOp(op: number, dynamic: boolean): DecodedInstruction {
    const mode = (op >> 3) & 7;
    const eaReg = op & 7;

    if (dynamic && mode === 1) {
      // MOVEP
      const dn = (op >> 9) & 7;
      const kind = (op >> 6) & 3;
      const displacement = signExtend16(this.fetch16());
      const size: M68kIrSize = kind === 1 || kind === 3 ? 4 : 2;
      const direction = kind === 0 || kind === 1 ? "fromMemory" : "toMemory";
      const suffix = size === 4 ? "l" : "w";
      const text =
        direction === "fromMemory"
          ? `movep.${suffix} ${this.eaText({ kind: "disp", register: eaReg, displacement })}, d${dn}`
          : `movep.${suffix} d${dn}, ${this.eaText({ kind: "disp", register: eaReg, displacement })}`;
      return {
        kind: "movep",
        direction,
        dreg: dn,
        areg: eaReg,
        displacement,
        mnemonic: `movep.${suffix}`,
        text,
        size,
        cycles: size === 4 ? 24 : 16,
      };
    }

    const type = (op >> 6) & 3;
    const bitOperation = type === 0 ? "btst" : type === 1 ? "bchg" : type === 2 ? "bclr" : "bset";
    if (type === 0) {
      if (mode === 1) throw new IrDecodeFailure("BTST with invalid effective address");
    } else if (!isDataAlterable(mode, eaReg) || mode === 1) {
      throw new IrDecodeFailure(`${bitOperation.toUpperCase()} with invalid effective address`);
    }
    // У статических битовых операций слово номера бита идёт до расширения EA
    // (d16(An)/indexed/abs/pc-relative); иначе бит и displacement меняются местами.
    const bit = dynamic ? 0 : this.fetch16();
    const dst = this.decodeEa(mode, eaReg, 1);
    if (dynamic) {
      const bitReg = (op >> 9) & 7;
      return {
        kind: "bit",
        operation: bitOperation,
        dynamic: true,
        bitReg,
        dst,
        mnemonic: bitOperation,
        text: `${bitOperation} d${bitReg}, ${this.eaText(dst)}`,
        size: 1,
        cycles:
          dst.kind === "dreg"
            ? bitOperation === "bclr"
              ? 8
              : 6
            : (bitOperation === "btst" ? 4 : 8) + eaCycles(mode, eaReg, 1),
      };
    }
    const eaMode = mode;
    return {
      kind: "bit",
      operation: bitOperation,
      dynamic: false,
      bit,
      dst,
      mnemonic: bitOperation,
      text: `${bitOperation} #${hex(bit & (dst.kind === "dreg" ? 31 : 7), 2)}, ${this.eaText(dst)}`,
      size: 1,
      cycles:
        dst.kind === "dreg"
          ? bitOperation === "bclr"
            ? 12
            : 10
          : (bitOperation === "btst" ? 8 : 12) + eaCycles(eaMode, eaReg, 1),
    };
  }

  private decodeMove(op: number, top: number, sizeBox: { value: M68kIrSize }): DecodedInstruction {
    const size: M68kIrSize = top === 1 ? 1 : top === 3 ? 2 : 4;
    sizeBox.value = size;
    const destMode = (op >> 6) & 7;
    const destReg = (op >> 9) & 7;
    const srcMode = (op >> 3) & 7;
    const srcReg = op & 7;
    if (size === 1 && srcMode === 1) throw new IrDecodeFailure("MOVE.B from address register is not allowed");
    const src = this.decodeEa(srcMode, srcReg, size);
    const suffix = sizeSuffix(size);
    if (destMode === 1) {
      if (size === 1) throw new IrDecodeFailure("MOVEA.B is not a valid 68000 instruction");
      const dst: M68kIrEa = { kind: "areg", register: destReg };
      return {
        kind: "move",
        src,
        dst,
        moveAddress: true,
        mnemonic: `movea.${suffix}`,
        text: `movea.${suffix} ${this.eaText(src)}, a${destReg}`,
        size,
        cycles: 4 + eaCycles(srcMode, srcReg, size),
      };
    }
    if (!isDataAlterable(destMode, destReg)) {
      throw new IrDecodeFailure(`MOVE with invalid destination mode ${destMode}/${destReg}`);
    }
    const dst = this.decodeEa(destMode, destReg, size);
    if (dst.kind !== "dreg" && !isMemoryEa(dst)) {
      throw new IrDecodeFailure(`MOVE with invalid destination mode ${destMode}/${destReg}`);
    }
    return {
      kind: "move",
      src,
      dst,
      moveAddress: false,
      mnemonic: `move.${suffix}`,
      text: `move.${suffix} ${this.eaText(src)}, ${this.eaText(dst)}`,
      size,
      cycles:
        4 + eaCycles(srcMode, srcReg, size) + eaWriteCycles(destMode, destReg, size),
    };
  }

  private decodeMoveq(op: number, sizeBox: { value: M68kIrSize }): DecodedInstruction {
    if ((op & 0x0100) !== 0) throw new IrDecodeFailure(`invalid MOVEQ encoding ${hex(op, 4)}`);
    const reg = (op >> 9) & 7;
    const raw = op & 0xff;
    const immediate = signExtend8(raw) >>> 0;
    sizeBox.value = 4;
    return {
      kind: "moveq",
      register: reg,
      immediate,
      mnemonic: "moveq",
      text: `moveq #${hex(raw, 2)}, d${reg}`,
      size: 4,
      cycles: 4,
    };
  }

  private decodeGroup4(op: number, sizeBox: { value: M68kIrSize }): DecodedInstruction {
    // CHK.W Dn,<ea>
    if ((op & 0xf1c0) === 0x4180) {
      const reg = (op >> 9) & 7;
      const mode = (op >> 3) & 7;
      const eaReg = op & 7;
      const src = this.decodeEa(mode, eaReg, 2);
      sizeBox.value = 2;
      return {
        kind: "chk",
        register: reg,
        src,
        mnemonic: "chk.w",
        text: `chk.w ${this.eaText(src)}, d${reg}`,
        size: 2,
        cycles: 10 + eaCycles(mode, eaReg, 2),
      };
    }
    if ((op & 0xffc0) === 0x40c0) {
      const mode = (op >> 3) & 7;
      const reg = op & 7;
      if (!isDataAlterable(mode, reg)) throw new IrDecodeFailure("MOVE from SR with invalid destination");
      const dst = this.decodeEa(mode, reg, 2);
      sizeBox.value = 2;
      return {
        kind: "moveFromSr",
        dst,
        mnemonic: "move.w",
        text: `move.w sr, ${this.eaText(dst)}`,
        size: 2,
        cycles: mode === 0 ? 6 : 8 + eaCycles(mode, reg, 2),
      };
    }
    if ((op & 0xffc0) === 0x44c0) {
      const mode = (op >> 3) & 7;
      const reg = op & 7;
      const src = this.decodeEa(mode, reg, 2);
      sizeBox.value = 2;
      return {
        kind: "moveToCcr",
        src,
        mnemonic: "move.w",
        text: `move.w ${this.eaText(src)}, ccr`,
        size: 2,
        cycles: 12 + eaCycles(mode, reg, 2),
      };
    }
    if ((op & 0xffc0) === 0x46c0) {
      const mode = (op >> 3) & 7;
      const reg = op & 7;
      const src = this.decodeEa(mode, reg, 2);
      sizeBox.value = 2;
      return {
        kind: "moveToSr",
        src,
        mnemonic: "move.w",
        text: `move.w ${this.eaText(src)}, sr`,
        size: 2,
        cycles: 12 + eaCycles(mode, reg, 2),
      };
    }
    if ((op & 0xfff8) === 0x4e50) {
      const areg = op & 7;
      const displacement = signExtend16(this.fetch16());
      sizeBox.value = 2;
      return {
        kind: "link",
        areg,
        displacement,
        mnemonic: "link",
        text: `link a${areg}, #${displacement}`,
        size: 2,
        cycles: 16,
      };
    }
    if ((op & 0xfff8) === 0x4e58) {
      const areg = op & 7;
      sizeBox.value = 2;
      return {
        kind: "unlk",
        areg,
        mnemonic: "unlk",
        text: `unlk a${areg}`,
        size: 2,
        cycles: 12,
      };
    }
    if ((op & 0xfff8) === 0x4e60) {
      const areg = op & 7;
      sizeBox.value = 4;
      return {
        kind: "moveUsp",
        direction: "toUsp",
        areg,
        mnemonic: "move.l",
        text: `move.l a${areg}, usp`,
        size: 4,
        cycles: 4,
      };
    }
    if ((op & 0xfff8) === 0x4e68) {
      const areg = op & 7;
      sizeBox.value = 4;
      return {
        kind: "moveUsp",
        direction: "fromUsp",
        areg,
        mnemonic: "move.l",
        text: `move.l usp, a${areg}`,
        size: 4,
        cycles: 4,
      };
    }
    if ((op & 0xfff0) === 0x4e40) {
      const vector = op & 0xf;
      sizeBox.value = 2;
      return {
        kind: "trap",
        vector,
        mnemonic: "trap",
        text: `trap #${vector}`,
        size: 2,
        cycles: 34,
      };
    }
    switch (op) {
      case 0x4e70:
        sizeBox.value = 2;
        return { kind: "reset", mnemonic: "reset", text: "reset", size: 2, cycles: 132 };
      case 0x4e71:
        sizeBox.value = 2;
        return { kind: "nop", mnemonic: "nop", text: "nop", size: 2, cycles: 4 };
      case 0x4e72: {
        const immediate = this.fetch16();
        sizeBox.value = 2;
        return {
          kind: "stop",
          immediate,
          mnemonic: "stop",
          text: `stop #${hex(immediate, 4)}`,
          size: 2,
          cycles: 4,
        };
      }
      case 0x4e73:
        sizeBox.value = 2;
        return { kind: "rte", mnemonic: "rte", text: "rte", size: 2, cycles: 20 };
      case 0x4e75:
        sizeBox.value = 2;
        return { kind: "rts", mnemonic: "rts", text: "rts", size: 2, cycles: 16 };
      case 0x4e76:
        sizeBox.value = 2;
        return { kind: "trapv", mnemonic: "trapv", text: "trapv", size: 2, cycles: 4 };
      case 0x4e77:
        sizeBox.value = 2;
        return { kind: "rtr", mnemonic: "rtr", text: "rtr", size: 2, cycles: 20 };
      case 0x4afc:
        sizeBox.value = 2;
        return { kind: "illegal", mnemonic: "illegal", text: "illegal", size: 2, cycles: 34 };
      default:
        break;
    }
    if ((op & 0xffc0) === 0x4e80 || (op & 0xffc0) === 0x4ec0) {
      const isCall = (op & 0xffc0) === 0x4e80;
      const mode = (op >> 3) & 7;
      const reg = op & 7;
      if (mode === 0 || mode === 1 || mode === 3 || mode === 4 || (mode === 7 && reg >= 4)) {
        throw new IrDecodeFailure(`${isCall ? "JSR" : "JMP"} with invalid effective address`);
      }
      const target = this.decodeEa(mode, reg, 4);
      sizeBox.value = 4;
      return {
        kind: "jump",
        isCall,
        target,
        mnemonic: isCall ? "jsr" : "jmp",
        text: `${isCall ? "jsr" : "jmp"} ${this.eaText(target)}`,
        size: 4,
        cycles: jumpCycles(mode, reg, isCall),
      };
    }
    if ((op & 0xfff8) === 0x4880) {
      const register = op & 7;
      sizeBox.value = 2;
      return {
        kind: "ext",
        register,
        mnemonic: "ext.w",
        text: `ext.w d${register}`,
        size: 2,
        cycles: 4,
      };
    }
    if ((op & 0xfff8) === 0x48c0) {
      const register = op & 7;
      sizeBox.value = 4;
      return {
        kind: "ext",
        register,
        mnemonic: "ext.l",
        text: `ext.l d${register}`,
        size: 4,
        cycles: 4,
      };
    }
    if ((op & 0xff80) === 0x4880 || (op & 0xff80) === 0x4c80) {
      const toMemory = (op & 0xff80) === 0x4880;
      const size: M68kIrSize = (op & 0x0040) !== 0 ? 4 : 2;
      sizeBox.value = size;
      const mask = this.fetch16();
      const mode = (op >> 3) & 7;
      const reg = op & 7;
      if (toMemory) {
        if (mode === 0 || mode === 1 || mode === 3 || (mode === 7 && (reg === 2 || reg === 3 || reg >= 4))) {
          throw new IrDecodeFailure("MOVEM to memory with invalid effective address");
        }
      } else if (mode === 0 || mode === 1 || mode === 4 || (mode === 7 && (reg === 4 || reg > 4))) {
        throw new IrDecodeFailure("MOVEM to registers with invalid effective address");
      }
      const ea = this.decodeEa(mode, reg, size);
      const count = popcount16(mask);
      const suffix = size === 4 ? "l" : "w";
      // MOVEM.W: 4 такта/регистр; MOVEM.L: 8 тактов/регистр (длинное слово — 2 шинных цикла).
      const perRegister = size === 4 ? 8 : 4;
      const cycles = toMemory
        ? (mode === 4 ? 8 : 4 + eaCycles(mode, reg, 2)) + count * perRegister
        : 8 + eaCycles(mode, reg, 2) + count * perRegister;
      return {
        kind: "movem",
        direction: toMemory ? "toMemory" : "fromMemory",
        mask,
        ea,
        mnemonic: `movem.${suffix}`,
        text:
          toMemory === false
            ? `movem.${suffix} ${this.eaText(ea)}, ...`
            : `movem.${suffix} ..., ${this.eaText(ea)}`,
        size,
        cycles,
      };
    }
    if ((op & 0xfff8) === 0x4840) {
      const register = op & 7;
      sizeBox.value = 4;
      return {
        kind: "swap",
        register,
        mnemonic: "swap",
        text: `swap d${register}`,
        size: 4,
        cycles: 4,
      };
    }
    if ((op & 0xffc0) === 0x4840) {
      const mode = (op >> 3) & 7;
      const reg = op & 7;
      if (mode === 0 || mode === 1 || mode === 3 || mode === 4 || (mode === 7 && reg >= 4)) {
        throw new IrDecodeFailure("PEA with invalid effective address");
      }
      const src = this.decodeEa(mode, reg, 4);
      sizeBox.value = 4;
      return {
        kind: "pea",
        src,
        mnemonic: "pea",
        text: `pea ${this.eaText(src)}`,
        size: 4,
        cycles: 8 + leaCycles(mode, reg),
      };
    }
    if ((op & 0xf1c0) === 0x41c0) {
      const areg = (op >> 9) & 7;
      const mode = (op >> 3) & 7;
      const reg = op & 7;
      if (mode === 0 || mode === 1 || mode === 3 || mode === 4 || (mode === 7 && reg >= 4)) {
        throw new IrDecodeFailure("LEA with invalid effective address");
      }
      const src = this.decodeEa(mode, reg, 4);
      sizeBox.value = 4;
      return {
        kind: "lea",
        areg,
        src,
        mnemonic: "lea",
        text: `lea ${this.eaText(src)}, a${areg}`,
        size: 4,
        cycles: leaCycles(mode, reg),
      };
    }
    if ((op & 0xff00) === 0x4a00 && (op & 0x00c0) !== 0x00c0) {
      const sizeBits = (op >> 6) & 3;
      if (sizeBits === 3) throw new IrDecodeFailure("TST with invalid size");
      const size: M68kIrSize = sizeBits === 0 ? 1 : sizeBits === 1 ? 2 : 4;
      sizeBox.value = size;
      const mode = (op >> 3) & 7;
      const reg = op & 7;
      if (!isDataAlterable(mode, reg)) throw new IrDecodeFailure("TST with invalid effective address");
      const dst = this.decodeEa(mode, reg, size);
      return {
        kind: "unary",
        operation: "tst",
        dst,
        mnemonic: `tst.${sizeSuffix(size)}`,
        text: `tst.${sizeSuffix(size)} ${this.eaText(dst)}`,
        size,
        cycles: 4 + eaCycles(mode, reg, size),
      };
    }
    if ((op & 0xffc0) === 0x4ac0) {
      const mode = (op >> 3) & 7;
      const reg = op & 7;
      if (!isDataAlterable(mode, reg)) throw new IrDecodeFailure("TAS with invalid effective address");
      const dst = this.decodeEa(mode, reg, 1);
      if (!(dst.kind === "dreg" || isMemoryEa(dst))) {
        throw new IrDecodeFailure("TAS with invalid effective address");
      }
      sizeBox.value = 1;
      return {
        kind: "unary",
        operation: "tas",
        dst,
        mnemonic: "tas",
        text: `tas ${this.eaText(dst)}`,
        size: 1,
        cycles: dst.kind === "dreg" ? 4 : 10 + eaCycles(mode, reg, 1),
      };
    }
    if ((op & 0xffc0) === 0x4800) {
      const mode = (op >> 3) & 7;
      const reg = op & 7;
      if (!isDataAlterable(mode, reg)) throw new IrDecodeFailure("NBCD with invalid effective address");
      const dst = this.decodeEa(mode, reg, 1);
      if (!(dst.kind === "dreg" || isMemoryEa(dst))) {
        throw new IrDecodeFailure("NBCD with invalid effective address");
      }
      sizeBox.value = 1;
      return {
        kind: "nbcd",
        dst,
        mnemonic: "nbcd",
        text: `nbcd ${this.eaText(dst)}`,
        size: 1,
        cycles: dst.kind === "dreg" ? 6 : 8 + eaCycles(mode, reg, 1),
      };
    }
    const group4 = op & 0xff00;
    if (group4 === 0x4000 || group4 === 0x4200 || group4 === 0x4400 || group4 === 0x4600) {
      const sizeBits = (op >> 6) & 3;
      if (sizeBits === 3) throw new IrDecodeFailure(`group 4 ${hex(group4, 4)} with invalid size`);
      const size: M68kIrSize = sizeBits === 0 ? 1 : sizeBits === 1 ? 2 : 4;
      sizeBox.value = size;
      const mode = (op >> 3) & 7;
      const reg = op & 7;
      if (!isDataAlterable(mode, reg)) {
        throw new IrDecodeFailure(`group 4 op with invalid destination ${mode}/${reg}`);
      }
      const dst = this.decodeEa(mode, reg, size);
      const operation = group4 === 0x4200 ? "clr" : group4 === 0x4400 ? "neg" : group4 === 0x4000 ? "negx" : "not";
      return {
        kind: "unary",
        operation,
        dst,
        mnemonic: `${operation}.${sizeSuffix(size)}`,
        text: `${operation}.${sizeSuffix(size)} ${this.eaText(dst)}`,
        size,
        cycles: mode === 0 ? (size === 4 ? 6 : 4) : (size === 4 ? 12 : 8) + eaCycles(mode, reg, size),
      };
    }
    throw new IrDecodeFailure(`group 4 opcode ${hex(op, 4)}`);
  }

  private decodeGroup5(op: number, sizeBox: { value: M68kIrSize }): DecodedInstruction {
    const mode = (op >> 3) & 7;
    const reg = op & 7;
    const sizeBits = (op >> 6) & 3;
    const cc = (op >> 8) & 0xf;
    if (sizeBits === 3) {
      sizeBox.value = 2;
      if (mode === 1) {
        const extAddr = this.pc;
        const displacement = signExtend16(this.fetch16());
        const target = (extAddr + displacement) >>> 0;
        const name = `db${CONDITION_NAMES[cc]}`;
        return {
          kind: "dbcc",
          condition: cc,
          register: reg,
          target,
          mnemonic: name,
          text: `${name} d${reg}, ${hex(target)}`,
          size: 2,
          cycles: 12,
        };
      }
      if (mode === 1 || (mode === 7 && reg >= 2)) {
        throw new IrDecodeFailure(`Scc with invalid effective address ${mode}/${reg}`);
      }
      const dst = this.decodeEa(mode, reg, 1);
      const name = `s${CONDITION_NAMES[cc]}`;
      return {
        kind: "scc",
        condition: cc,
        dst,
        mnemonic: name,
        text: `${name} ${this.eaText(dst)}`,
        size: 1,
        cycles: mode === 0 ? 6 : 8 + eaCycles(mode, reg, 1),
      };
    }

    const isSub = (op & 0x0100) !== 0;
    const rawData = (op >> 9) & 7;
    const data = rawData === 0 ? 8 : rawData;
    const size: M68kIrSize = sizeBits === 0 ? 1 : sizeBits === 1 ? 2 : 4;
    sizeBox.value = size;
    const name = isSub ? "subq" : "addq";
    if (mode === 1) {
      if (sizeBits === 0) throw new IrDecodeFailure(`${name}.b with address register destination`);
      sizeBox.value = 4;
      return {
        kind: "addressAlu",
        operation: isSub ? "sub" : "add",
        areg: reg,
        src: { kind: "imm", value: data },
        mnemonic: `${name}.l`,
        text: `${name}.l #${data}, a${reg}`,
        size: 4,
        cycles: 8,
      };
    }
    if (!isDataAlterable(mode, reg)) throw new IrDecodeFailure(`${name} with invalid destination ${mode}/${reg}`);
    const dst = this.decodeEa(mode, reg, size);
    if (!(dst.kind === "dreg" || isMemoryEa(dst))) {
      throw new IrDecodeFailure(`${name} with invalid destination ${mode}/${reg}`);
    }
    return {
      kind: "alu",
      operation: isSub ? "sub" : "add",
      src: { kind: "imm", value: data },
      dst,
      mnemonic: `${name}.${sizeSuffix(size)}`,
      text: `${name}.${sizeSuffix(size)} #${data}, ${this.eaText(dst)}`,
      size,
      cycles: mode === 0 ? (size === 4 ? 8 : 4) : (size === 4 ? 12 : 8) + eaCycles(mode, reg, size),
    };
  }

  private decodeBcc(op: number, sizeBox: { value: M68kIrSize }): DecodedInstruction {
    const cc = (op >> 8) & 0xf;
    const disp8 = op & 0xff;
    const nextAddr = this.pc;
    let target: number;
    let width: "s" | "w";
    if (disp8 === 0) {
      const disp = signExtend16(this.fetch16());
      target = (nextAddr + disp) >>> 0;
      width = "w";
    } else {
      target = (nextAddr + signExtend8(disp8)) >>> 0;
      width = "s";
    }
    sizeBox.value = 2;
    if (cc === 0) {
      return {
        kind: "branch",
        condition: cc,
        target,
        width,
        mnemonic: `bra.${width}`,
        text: `bra.${width} ${hex(target)}`,
        size: 2,
        cycles: 10,
      };
    }
    if (cc === 1) {
      return {
        kind: "branch",
        condition: cc,
        target,
        width,
        mnemonic: `bsr.${width}`,
        text: `bsr.${width} ${hex(target)}`,
        size: 2,
        cycles: 18,
      };
    }
    return {
      kind: "branch",
      condition: cc,
      target,
      width,
      mnemonic: `b${CONDITION_NAMES[cc]}.${width}`,
      text: `b${CONDITION_NAMES[cc]}.${width} ${hex(target)}`,
      size: 2,
      // Взятый переход (для невзятых бэкенды вычитают/добавляют 2 такта по ширине).
      cycles: 10,
    };
  }

  private decodeAbcd(op: number, operation: "abcd" | "sbcd"): DecodedInstruction {
    const dstReg = (op >> 9) & 7;
    const mode = (op >> 3) & 7;
    const srcReg = op & 7;
    if (mode !== 0 && mode !== 1) throw new IrDecodeFailure(`${operation.toUpperCase()} with invalid mode ${mode}`);
    const eaMode = mode === 0 ? "register" : "predecrement";
    return {
      kind: "bcd",
      operation,
      mode: eaMode,
      srcReg,
      dstReg,
      mnemonic: operation,
      text:
        eaMode === "register"
          ? `${operation} d${srcReg}, d${dstReg}`
          : `${operation} -(a${srcReg}), -(a${dstReg})`,
      size: 1,
      cycles: eaMode === "register" ? 6 : 18,
    };
  }

  private decodeGroup8(op: number, sizeBox: { value: M68kIrSize }): DecodedInstruction {
    const reg = (op >> 9) & 7;
    const opmode = (op >> 6) & 7;
    const mode = (op >> 3) & 7;
    const eaReg = op & 7;
    if ((op & 0xf1f0) === 0x8100) return this.decodeAbcd(op, "sbcd");
    if (opmode === 3 || opmode === 7) {
      const signed = opmode === 7;
      const src = this.decodeEa(mode, eaReg, 2);
      sizeBox.value = 2;
      return {
        kind: "div",
        signed,
        dstReg: reg,
        src,
        mnemonic: signed ? "divs.w" : "divu.w",
        text: `${signed ? "divs.w" : "divu.w"} ${this.eaText(src)}, d${reg}`,
        size: 2,
        cycles: (signed ? 122 : 76) + eaCycles(mode, eaReg, 2),
      };
    }
    const direction = (opmode & 4) !== 0;
    const sizeBits = opmode & 3;
    if (sizeBits === 3) throw new IrDecodeFailure(`OR opmode ${opmode}`);
    const size: M68kIrSize = sizeBits === 0 ? 1 : sizeBits === 1 ? 2 : 4;
    sizeBox.value = size;
    if (!direction) {
      const src = this.decodeEa(mode, eaReg, size);
      return {
        kind: "alu",
        operation: "or",
        src,
        dst: { kind: "dreg", register: reg },
        mnemonic: `or.${sizeSuffix(size)}`,
        text: `or.${sizeSuffix(size)} ${this.eaText(src)}, d${reg}`,
        size,
        cycles: aluErBase("logic", size, mode, eaReg) + eaCycles(mode, eaReg, size),
      };
    }
    if (!isDataAlterable(mode, eaReg)) throw new IrDecodeFailure("OR with invalid destination");
    const dst = this.decodeEa(mode, eaReg, size);
    return {
      kind: "alu",
      operation: "or",
      src: { kind: "dreg", register: reg },
      dst,
      mnemonic: `or.${sizeSuffix(size)}`,
      text: `or.${sizeSuffix(size)} d${reg}, ${this.eaText(dst)}`,
      size,
      cycles: mode === 0 ? aluErBase("logic", size, 0, eaReg) : aluReBase("logic", size) + eaCycles(mode, eaReg, size),
    };
  }

  private decodeAddSub(op: number, isSub: boolean, sizeBox: { value: M68kIrSize }): DecodedInstruction {
    const reg = (op >> 9) & 7;
    const opmode = (op >> 6) & 7;
    const mode = (op >> 3) & 7;
    const eaReg = op & 7;
    const direction = (opmode & 4) !== 0;
    const name = isSub ? "sub" : "add";

    if (opmode === 3 || opmode === 7) {
      const size: M68kIrSize = opmode === 3 ? 2 : 4;
      sizeBox.value = size;
      const src = this.decodeEa(mode, eaReg, size);
      return {
        kind: "addressAlu",
        operation: isSub ? "sub" : "add",
        areg: reg,
        src,
        mnemonic: `${isSub ? "suba" : "adda"}.${size === 2 ? "w" : "l"}`,
        text: `${isSub ? "suba" : "adda"}.${size === 2 ? "w" : "l"} ${this.eaText(src)}, a${reg}`,
        size,
        cycles: (size === 4 ? (mode <= 1 || (mode === 7 && eaReg === 4) ? 8 : 6) : 8) + eaCycles(mode, eaReg, size),
      };
    }

    if (direction && (mode === 0 || mode === 1)) {
      const dstReg = (op >> 9) & 7;
      const sizeBits = (op >> 6) & 3;
      const size: M68kIrSize = sizeBits === 0 ? 1 : sizeBits === 1 ? 2 : 4;
      sizeBox.value = size;
      const srcReg = op & 7;
      const eaMode = mode === 0 ? "register" : "predecrement";
      const opName = isSub ? "subx" : "addx";
      return {
        kind: "addx",
        operation: isSub ? "sub" : "add",
        mode: eaMode,
        srcReg,
        dstReg,
        mnemonic: `${opName}.${sizeSuffix(size)}`,
        text:
          eaMode === "register"
            ? `${opName}.${sizeSuffix(size)} d${srcReg}, d${dstReg}`
            : `${opName}.${sizeSuffix(size)} -(a${srcReg}), -(a${dstReg})`,
        size,
        cycles:
          eaMode === "register"
            ? size === 4
              ? 8
              : 4
            : size === 4
              ? 30
              : 18,
      };
    }

    const sizeBits = opmode & 3;
    if (sizeBits === 3) throw new IrDecodeFailure(`${name.toUpperCase()} opmode ${opmode}`);
    const size: M68kIrSize = sizeBits === 0 ? 1 : sizeBits === 1 ? 2 : 4;
    sizeBox.value = size;
    if (!direction) {
      const src = this.decodeEa(mode, eaReg, size);
      return {
        kind: "alu",
        operation: isSub ? "sub" : "add",
        src,
        dst: { kind: "dreg", register: reg },
        mnemonic: `${name}.${sizeSuffix(size)}`,
        text: `${name}.${sizeSuffix(size)} ${this.eaText(src)}, d${reg}`,
        size,
        cycles: aluErBase("add", size, mode, eaReg) + eaCycles(mode, eaReg, size),
      };
    }
    if (!isDataAlterable(mode, eaReg)) throw new IrDecodeFailure(`${name} with invalid destination`);
    const dst = this.decodeEa(mode, eaReg, size);
    return {
      kind: "alu",
      operation: isSub ? "sub" : "add",
      src: { kind: "dreg", register: reg },
      dst,
      mnemonic: `${name}.${sizeSuffix(size)}`,
      text: `${name}.${sizeSuffix(size)} d${reg}, ${this.eaText(dst)}`,
      size,
      cycles: mode === 0 ? aluErBase("add", size, 0, eaReg) : aluReBase("add", size) + eaCycles(mode, eaReg, size),
    };
  }

  private decodeGroupB(op: number, sizeBox: { value: M68kIrSize }): DecodedInstruction {
    const reg = (op >> 9) & 7;
    const opmode = (op >> 6) & 7;
    const mode = (op >> 3) & 7;
    const eaReg = op & 7;

    if (opmode === 3 || opmode === 7) {
      const size: M68kIrSize = opmode === 3 ? 2 : 4;
      sizeBox.value = size;
      const src = this.decodeEa(mode, eaReg, size);
      return {
        kind: "addressAlu",
        operation: "cmp",
        areg: reg,
        src,
        mnemonic: `cmpa.${size === 2 ? "w" : "l"}`,
        text: `cmpa.${size === 2 ? "w" : "l"} ${this.eaText(src)}, a${reg}`,
        size,
        cycles: 6 + eaCycles(mode, eaReg, size),
      };
    }

    const direction = (opmode & 4) !== 0;
    const sizeBits = opmode & 3;
    if (sizeBits === 3) throw new IrDecodeFailure(`CMP opmode ${opmode}`);
    const size: M68kIrSize = sizeBits === 0 ? 1 : sizeBits === 1 ? 2 : 4;
    sizeBox.value = size;
    if (!direction) {
      const src = this.decodeEa(mode, eaReg, size);
      return {
        kind: "alu",
        operation: "cmp",
        src,
        dst: { kind: "dreg", register: reg },
        mnemonic: `cmp.${sizeSuffix(size)}`,
        text: `cmp.${sizeSuffix(size)} ${this.eaText(src)}, d${reg}`,
        size,
        cycles: aluErBase("cmp", size, mode, eaReg) + eaCycles(mode, eaReg, size),
      };
    }
    if (mode === 1) {
      return {
        kind: "cmpm",
        srcAreg: eaReg,
        dstAreg: reg,
        mnemonic: `cmpm.${sizeSuffix(size)}`,
        text: `cmpm.${sizeSuffix(size)} (a${eaReg})+, (a${reg})+`,
        size,
        cycles: size === 4 ? 20 : 12,
      };
    }
    if (!isDataAlterable(mode, eaReg)) throw new IrDecodeFailure("EOR with invalid destination");
    const dst = this.decodeEa(mode, eaReg, size);
    return {
      kind: "alu",
      operation: "eor",
      src: { kind: "dreg", register: reg },
      dst,
      mnemonic: `eor.${sizeSuffix(size)}`,
      text: `eor.${sizeSuffix(size)} d${reg}, ${this.eaText(dst)}`,
      size,
      cycles: mode === 0 ? (size === 4 ? 8 : 4) : aluReBase("eor", size) + eaCycles(mode, eaReg, size),
    };
  }

  private decodeGroupC(op: number, sizeBox: { value: M68kIrSize }): DecodedInstruction {
    const reg = (op >> 9) & 7;
    const opmode = (op >> 6) & 7;
    const mode = (op >> 3) & 7;
    const eaReg = op & 7;
    if ((op & 0xf1f8) === 0xc140) {
      const other = op & 7;
      sizeBox.value = 4;
      return {
        kind: "exg",
        mode: "dd",
        rx: reg,
        ry: other,
        mnemonic: "exg",
        text: `exg d${reg}, d${other}`,
        size: 4,
        cycles: 6,
      };
    }
    if ((op & 0xf1f8) === 0xc148) {
      const other = op & 7;
      sizeBox.value = 4;
      return {
        kind: "exg",
        mode: "aa",
        rx: reg,
        ry: other,
        mnemonic: "exg",
        text: `exg a${reg}, a${other}`,
        size: 4,
        cycles: 6,
      };
    }
    if ((op & 0xf1f8) === 0xc188) {
      const other = op & 7;
      sizeBox.value = 4;
      return {
        kind: "exg",
        mode: "da",
        rx: reg,
        ry: other,
        mnemonic: "exg",
        text: `exg d${reg}, a${other}`,
        size: 4,
        cycles: 6,
      };
    }
    if ((op & 0xf1f0) === 0xc100) return this.decodeAbcd(op, "abcd");
    if (opmode === 3 || opmode === 7) {
      const signed = opmode === 7;
      const src = this.decodeEa(mode, eaReg, 2);
      sizeBox.value = 2;
      return {
        kind: "mul",
        signed,
        dstReg: reg,
        src,
        mnemonic: signed ? "muls.w" : "mulu.w",
        text: `${signed ? "muls.w" : "mulu.w"} ${this.eaText(src)}, d${reg}`,
        size: 2,
        cycles: 38 + eaCycles(mode, eaReg, 2),
      };
    }
    const direction = (opmode & 4) !== 0;
    const sizeBits = opmode & 3;
    if (sizeBits === 3) throw new IrDecodeFailure(`AND opmode ${opmode}`);
    const size: M68kIrSize = sizeBits === 0 ? 1 : sizeBits === 1 ? 2 : 4;
    sizeBox.value = size;
    if (!direction) {
      const src = this.decodeEa(mode, eaReg, size);
      return {
        kind: "alu",
        operation: "and",
        src,
        dst: { kind: "dreg", register: reg },
        mnemonic: `and.${sizeSuffix(size)}`,
        text: `and.${sizeSuffix(size)} ${this.eaText(src)}, d${reg}`,
        size,
        cycles: aluErBase("logic", size, mode, eaReg) + eaCycles(mode, eaReg, size),
      };
    }
    if (!isDataAlterable(mode, eaReg)) throw new IrDecodeFailure("AND with invalid destination");
    const dst = this.decodeEa(mode, eaReg, size);
    return {
      kind: "alu",
      operation: "and",
      src: { kind: "dreg", register: reg },
      dst,
      mnemonic: `and.${sizeSuffix(size)}`,
      text: `and.${sizeSuffix(size)} d${reg}, ${this.eaText(dst)}`,
      size,
      cycles: mode === 0 ? aluErBase("logic", size, 0, eaReg) : aluReBase("logic", size) + eaCycles(mode, eaReg, size),
    };
  }

  private decodeGroupE(op: number, sizeBox: { value: M68kIrSize }): DecodedInstruction {
    const isMemory = (op & 0x00c0) === 0x00c0;
    const direction = (op & 0x0100) !== 0 ? "left" : "right";
    if (isMemory) {
      const typeCode = (op >> 9) & 3;
      const type = SHIFT_NAMES[typeCode] ?? "as";
      const mode = (op >> 3) & 7;
      const reg = op & 7;
      if (mode === 0 || mode === 1 || (mode === 7 && reg >= 4)) {
        throw new IrDecodeFailure("memory shift with invalid effective address");
      }
      const dst = this.decodeEa(mode, reg, 2);
      if (!isMemoryEa(dst)) throw new IrDecodeFailure("memory shift requires memory effective address");
      sizeBox.value = 2;
      return {
        kind: "shift",
        type,
        direction,
        memory: true,
        countKind: "immediate",
        count: 1,
        dst,
        mnemonic: `${type}${direction === "left" ? "l" : "r"}.w`,
        text: `${type}${direction === "left" ? "l" : "r"}.w ${this.eaText(dst)}`,
        size: 2,
        cycles: 8 + eaCycles(mode, reg, 2),
      };
    }
    const countField = (op >> 9) & 7;
    const sizeBits = (op >> 6) & 3;
    if (sizeBits === 3) throw new IrDecodeFailure("register shift with invalid size");
    const size: M68kIrSize = sizeBits === 0 ? 1 : sizeBits === 1 ? 2 : 4;
    sizeBox.value = size;
    const fromRegister = (op & 0x0020) !== 0;
    const typeCode = (op >> 3) & 3;
    const type = SHIFT_NAMES[typeCode] ?? "as";
    const reg = op & 7;
    const dst: M68kIrEa = { kind: "dreg", register: reg };
    if (fromRegister) {
      return {
        kind: "shift",
        type,
        direction,
        memory: false,
        countKind: "register",
        count: 0,
        countReg: countField,
        dst,
        mnemonic: `${type}${direction === "left" ? "l" : "r"}.${sizeSuffix(size)}`,
        text: `${type}${direction === "left" ? "l" : "r"}.${sizeSuffix(size)} d${countField}, d${reg}`,
        size,
        cycles: size === 4 ? 8 : 6,
      };
    }
    const count = countField === 0 ? 8 : countField;
    return {
      kind: "shift",
      type,
      direction,
      memory: false,
      countKind: "immediate",
      count,
      dst,
      mnemonic: `${type}${direction === "left" ? "l" : "r"}.${sizeSuffix(size)}`,
      text: `${type}${direction === "left" ? "l" : "r"}.${sizeSuffix(size)} #${count}, d${reg}`,
      size,
      cycles: (size === 4 ? 8 : 6) + 2 * count,
    };
  }
}

type DistOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

type DecodedInstruction = DistOmit<
  M68kIrInstruction,
  "address" | "opcode" | "byteLength" | "nextAddress" | "size"
> & { size?: M68kIrSize };

function popcount16(value: number): number {
  let v = value & 0xffff;
  let count = 0;
  while (v !== 0) {
    count += v & 1;
    v >>>= 1;
  }
  return count;
}

/**
 * Декодирует одну инструкцию по адресу из произвольного образа памяти (ROM/RAM-оверлей).
 * Неподдерживаемые/усечённые коды возвращают узел `unsupported` и предупреждение (как в `buildM68kIrProgram`).
 */
export function decodeM68kIrInstruction(
  readByte: M68kIrByteReader,
  rawAddress: number,
): { instruction: M68kIrInstruction; warning?: string } {
  const address = rawAddress >>> 0;
  const decoder = new IrDecoder(readByte);
  try {
    const decoded = decoder.decodeAt(address);
    const byteLength = Math.max(2, decoder.byteLength);
    const nextAddress = (address + byteLength) >>> 0;
    return {
      instruction: {
        ...decoded,
        address,
        opcode: readOpcodeFromReader(readByte, address),
        byteLength,
        nextAddress,
      } as M68kIrInstruction,
    };
  } catch (error) {
    if (!(error instanceof IrDecodeFailure)) throw error;
    // Неподдерживаемый/битый код: сохраняем узел и идём дальше по words.
    const byteLength = Math.max(2, Math.min(decoder.byteLength, 16));
    const nextAddress = (address + byteLength) >>> 0;
    const opcode = readOpcodeFromReader(readByte, address);
    return {
      instruction: {
        kind: "unsupported",
        reason: error.message,
        address,
        opcode,
        mnemonic: "unsupported",
        text: `unsupported: ${error.message} (opcode ${hex(opcode, 4)})`,
        size: 2,
        byteLength,
        nextAddress,
        cycles: 0,
      } as M68kIrInstruction,
      warning: `${hex(address)}: unsupported instruction (${error.message})`,
    };
  }
}

function readOpcodeFromReader(readByte: M68kIrByteReader, address: number): number {
  return (((readByte(address) ?? 0) << 8) | (readByte(address + 1) ?? 0)) & 0xffff;
}

/**
 * Строит IR-программу из ROM-байтов начиная с entryAddress.
 * Инструкции декодируются последовательно (включая неисполняемые адреса окна);
 * недекодируемые/неподдерживаемые коды дают узел `unsupported` + warning.
 */
export function buildM68kIrProgram(rom: Uint8Array, options: BuildM68kIrProgramOptions): M68kIrProgram {
  if (!(rom instanceof Uint8Array)) throw new M68kIrError("rom must be a Uint8Array");
  const entryAddress = options.entryAddress >>> 0;
  if (!Number.isInteger(options.entryAddress) || options.entryAddress < 0 || options.entryAddress > 0xffffffff) {
    throw new M68kIrError("entryAddress must be an integer in 0..0xFFFFFFFF");
  }
  if (entryAddress >= rom.length) {
    throw new M68kIrError(`entryAddress 0x${entryAddress.toString(16)} is outside ROM (${rom.length} bytes)`);
  }
  const instructionCount = options.instructionCount ?? DEFAULT_IR_INSTRUCTION_COUNT;
  const maxInstructions = options.maxInstructions ?? MAX_IR_INSTRUCTION_COUNT;
  if (!Number.isInteger(instructionCount) || instructionCount < 1 || instructionCount > MAX_IR_INSTRUCTION_COUNT) {
    throw new M68kIrError(`instructionCount must be an integer in 1..${MAX_IR_INSTRUCTION_COUNT}`);
  }
  if (!Number.isInteger(maxInstructions) || maxInstructions < 1 || maxInstructions > MAX_IR_INSTRUCTIONS) {
    throw new M68kIrError(`maxInstructions must be an integer in 1..${MAX_IR_INSTRUCTIONS}`);
  }
  const limit = Math.min(instructionCount, maxInstructions);
  const maxBytes = options.maxBytes;
  if (maxBytes !== undefined && (!Number.isInteger(maxBytes) || maxBytes < 2)) {
    throw new M68kIrError("maxBytes must be an integer >= 2");
  }

  const readByte: M68kIrByteReader = (address) =>
    address >= 0 && address < rom.length ? rom[address] : undefined;
  const instructions: M68kIrInstruction[] = [];
  const warnings: string[] = [];
  let omittedWarnings = 0;
  const addWarning = (message: string): void => {
    if (warnings.length < MAX_IR_WARNINGS - 1) warnings.push(message);
    else omittedWarnings++;
  };
  let address = entryAddress;

  for (let index = 0; index < limit; index++) {
    if (maxBytes !== undefined && index > 0) {
      const consumed = ((address - entryAddress) >>> 0) |
        (address < entryAddress ? 0x100000000 : 0);
      if (consumed >= maxBytes) break;
    }
    if (address >= rom.length) {
      addWarning(`stopped at ${hex(address)}: end of ROM (${rom.length} bytes)`);
      break;
    }
    const { instruction, warning } = decodeM68kIrInstruction(readByte, address);
    if (warning) addWarning(warning);
    instructions.push(instruction);
    if (instructions.length >= limit) break;
    if (options.stopAtTerminator && isTerminatorInstruction(instruction)) break;
    address = instruction.nextAddress;
  }
  if (omittedWarnings > 0) {
    warnings.push(`... ${omittedWarnings} warning(s) omitted (limit ${MAX_IR_WARNINGS})`);
  }

  const program: M68kIrProgram = {
    schemaVersion: M68K_IR_SCHEMA_VERSION,
    format: M68K_IR_FORMAT,
    generator: M68K_IR_GENERATOR,
    generatorVersion: M68K_IR_GENERATOR_VERSION,
    entryAddress,
    instructions,
    warnings,
    contentHash: "0".repeat(64),
  };
  program.contentHash = computeM68kIrHash(program);
  return validateM68kIrProgram(program);
}

function isTerminatorInstruction(instruction: M68kIrInstruction): boolean {
  return (
    instruction.kind === "rts" ||
    instruction.kind === "rte" ||
    instruction.kind === "rtr" ||
    instruction.kind === "stop" ||
    instruction.kind === "trap" ||
    instruction.kind === "illegal"
  );
}

export { isTerminatorInstruction, maskHex, sizeMask, sizeSuffix, signExtend, popcount16, eaModeCycles, CONDITION_NAMES };

// ---------------------------------------------------------------------------
// Validation / serialization / hash
// ---------------------------------------------------------------------------

export function computeM68kIrHash(program: Omit<M68kIrProgram, "contentHash"> | M68kIrProgram): string {
  const { contentHash: _ignored, ...rest } = program as M68kIrProgram;
  return sha256Hex(canonicalJson(rest));
}

function collectIrIssues(program: M68kIrProgram): string[] {
  const issues: string[] = [];
  const add = (label: string, message: string) => issues.push(`${label}: ${message}`);
  const seen = new Set<number>();
  let previous: M68kIrInstruction | undefined;
  program.instructions.forEach((inst, index) => {
    const label = `instructions[${index}]`;
    if (seen.has(inst.address)) add(`${label}.address`, `duplicate instruction address ${hex(inst.address)}`);
    seen.add(inst.address);
    if (inst.byteLength < 2 || inst.byteLength % 2 !== 0) {
      add(`${label}.byteLength`, "byteLength must be an even integer >= 2");
    }
    if (inst.nextAddress !== ((inst.address + inst.byteLength) >>> 0)) {
      add(`${label}.nextAddress`, "nextAddress must equal address + byteLength (mod 2^32)");
    }
    if (inst.opcode !== undefined && inst.opcode > 0xffff) add(`${label}.opcode`, "opcode out of range");
    if (previous) {
      if (inst.address <= previous.address) add(`${label}.address`, "instructions must be sorted by address");
      if (previous.nextAddress !== inst.address) {
        add(`${label}.address`, `address ${hex(inst.address)} does not follow previous ${hex(previous.nextAddress)}`);
      }
    }
    previous = inst;
    if (inst.kind === "shift") {
      if (inst.countKind === "immediate" && inst.count < 1) {
        // count 0 is rejected except memory shifts (1) and immediate 1..8
        add(`${label}.count`, "immediate shift count must be 1..8");
      }
      if (inst.countKind === "register" && inst.countReg === undefined) {
        add(`${label}.countReg`, "register shift requires countReg");
      }
      if (inst.memory && inst.size !== 2) add(`${label}.size`, "memory shift must be word-sized");
    }
    if (inst.kind === "bit") {
      if (inst.dynamic && inst.bitReg === undefined) add(`${label}.bitReg`, "dynamic bit op requires bitReg");
      if (!inst.dynamic && inst.bit === undefined) add(`${label}.bit`, "static bit op requires bit");
    }
    if (inst.kind === "move" && inst.moveAddress && inst.dst.kind !== "areg") {
      add(`${label}.dst`, "MOVEA destination must be an address register");
    }
    if ((inst.kind === "moveToSr" || inst.kind === "moveFromSr" || inst.kind === "logicToStatus") && inst.size !== 2) {
      add(`${label}.size`, "status register operations are word-sized");
    }
  });
  const entryIndex = program.instructions.findIndex((inst) => inst.address === program.entryAddress);
  if (entryIndex < 0) add("entryAddress", `no instruction starts at entry address ${hex(program.entryAddress)}`);
  else if (entryIndex !== 0) add("entryAddress", "entry address must be the first instruction");
  if (program.instructions.length > MAX_IR_INSTRUCTIONS) {
    add("instructions", `too many instructions (${program.instructions.length} > ${MAX_IR_INSTRUCTIONS})`);
  }
  return issues;
}

export function validateM68kIrProgram(input: unknown): M68kIrProgram {
  const parsed = m68kIrProgramSchema.safeParse(input);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => {
      const path = issue.path.length > 0 ? issue.path.join(".") : "(root)";
      return `${path}: ${issue.message}`;
    });
    throw new M68kIrValidationError(issues);
  }
  const program = parsed.data as M68kIrProgram;
  const issues = collectIrIssues(program);
  if (issues.length > 0) throw new M68kIrValidationError(issues);
  const expected = computeM68kIrHash(program);
  if (program.contentHash !== expected) {
    throw new M68kIrValidationError([`contentHash: mismatch (expected ${expected}, got ${program.contentHash})`]);
  }
  return program;
}

export function parseM68kIrProgram(input: unknown): M68kIrProgram {
  return validateM68kIrProgram(input);
}

export function parseM68kIrProgramJson(text: string): M68kIrProgram {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new M68kIrValidationError([
      `JSON parse error: ${error instanceof Error ? error.message : String(error)}`,
    ]);
  }
  return parseM68kIrProgram(parsed);
}

export function stringifyM68kIrProgram(program: M68kIrProgram): string {
  return `${JSON.stringify(program, null, 2)}\n`;
}

/** Вычисляет адрес цели ветви/PC-relative EA в IR (для проверок/документации). */
export function resolveIrDirectTarget(instruction: M68kIrInstruction): number | null {
  if (instruction.kind === "branch" || instruction.kind === "dbcc") return instruction.target;
  if (instruction.kind === "jump" && instruction.target.kind === "absl") return instruction.target.address;
  return null;
}

/** Статическая цель прямого JMP/JSR (absl/absw/pcdisp) в 24-битном адресном пространстве; `null` — косвенный. */
export function resolveIrStaticJumpTarget(instruction: M68kIrInstruction): number | null {
  if (instruction.kind !== "jump") return null;
  const target = instruction.target;
  switch (target.kind) {
    case "absl":
      return target.address & 0xffffff;
    case "absw":
      return target.displacement & 0xffffff;
    case "pcdisp":
      return (target.pcBase + target.displacement) & 0xffffff;
    default:
      return null;
  }
}

void SR_C;
void SR_V;
void SR_Z;
void SR_N;
void SR_X;
void SR_S;
void ADDRESS_MASK;
