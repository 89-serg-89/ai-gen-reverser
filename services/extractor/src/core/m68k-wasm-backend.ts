// Этап 11.1: WASM-бэкенд из M68k IR (скорость/размер) — бинарный WebAssembly MVP.
// Генерирует компактный модуль с экспортированными глобальными регистрами и функцией run(stepBudget, cycleBudget) — относительные бюджеты на вызов.
// Импорты: env.read8/16/32, env.write8/16/32 (адреса маскируются, проверка выравнивания внутри).
// Модуль браузерно-безопасен (без Node-builtins); ABI описан в knowledge/m68k-ir.md.

import {
  type M68kCoreIndirectCheck,
  type M68kCoreProgram,
  type M68kIrEa,
  type M68kIrInstruction,
  type M68kIrProgram,
} from "./m68k-ir.js";

export interface M68kWasmMemory {
  read8(address: number): number;
  read16(address: number): number;
  read32(address: number): number;
  write8(address: number, value: number): void;
  write16(address: number, value: number): void;
  write32(address: number, value: number): void;
}

export interface M68kWasmCoreState {
  d: number[];
  a: number[];
  sr: number;
  pc: number;
  usp: number;
  ssp: number;
  steps: number;
  cycles: number;
  /** Этап 12.6: порог следующего bus-refresh (GPGX: +2 такта каждые 128 тактов 68k). */
  refreshCycles: number;
  halted: boolean;
  stopReason: string | null;
}

export interface M68kWasmRunOptions {
  /** Абсолютный лимит шагов (сравнивается с полным `state.steps`); в WASM уходит относительный бюджет 0..2^31-1. */
  maxSteps?: number;
  /** Абсолютный лимит тактов; `0` — без лимита (в пределах вызова — бюджет 2^31-1 тактов). Остаток от `state.cycles` зажимается в 0..2^31-1. */
  maxCycles?: number;
}

export interface M68kWasmCore {
  run(memory: M68kWasmMemory, state: M68kWasmCoreState, options?: M68kWasmRunOptions): M68kWasmCoreState;
}

// Глобальные индексы в модуле.
const G_D0 = 0;
const G_A0 = 8;
const G_SR = 16;
const G_PC = 17;
const G_USP = 18;
const G_SSP = 19;
const G_STEPS = 20;
const G_CYCLES = 21;
const G_HALTED = 22;
const G_STOP = 23;
const G_REFRESH = 24;
const GLOBAL_COUNT = 25;

const GLOBAL_NAMES = [
  "d0", "d1", "d2", "d3", "d4", "d5", "d6", "d7",
  "a0", "a1", "a2", "a3", "a4", "a5", "a6", "a7",
  "sr", "pc", "usp", "ssp", "steps", "cycles", "halted", "stopReason", "refreshCycles",
] as const;

// Индексы импортов/функций.
const FN_READ8 = 0;
const FN_READ16 = 1;
const FN_READ32 = 2;
const FN_WRITE8 = 3;
const FN_WRITE16 = 4;
const FN_WRITE32 = 5;
const FN_COND = 6;
const FN_MASK = 7;
const FN_LOGIC_FLAGS = 8;
const FN_ADD_FLAGS = 9;
const FN_SUB_FLAGS = 10;
const FN_SHIFT = 11;
const FN_BCD_SUB = 12;
const FN_BCD_ADD = 13;
const FN_MULU_CYCLES = 14;
const FN_MULS_CYCLES = 15;
const FN_DIVU_CYCLES = 16;
const FN_DIVS_CYCLES = 17;
const FN_RUN = 18;

export const M68K_WASM_STOP_REASONS = [
  "none",
  "returned",
  "step-limit",
  "cycle-limit",
  "stop",
  "trap",
  "illegal",
  "line-a",
  "line-f",
  "unsupported-opcode",
  "division-by-zero",
  "address-error",
  "out-of-range",
  "indirect-bounds",
] as const;

export interface M68kWasmBackendOptions {
  /** Проверки границ целей косвенных JMP/JSR (для связанной программы, этап 11.2). */
  indirectChecks?: readonly M68kCoreIndirectCheck[];
}

const STOP_RETURNED = 1;
const STOP_STEP_LIMIT = 2;
const STOP_CYCLE_LIMIT = 3;
const STOP_STOP = 4;
const STOP_TRAP = 5;
const STOP_ILLEGAL = 6;
const STOP_LINE_A = 7;
const STOP_LINE_F = 8;
const STOP_UNSUPPORTED = 9;
const STOP_DIV_ZERO = 10;
const STOP_ADDRESS_ERROR = 11;
const STOP_OUT_OF_RANGE = 12;
const STOP_INDIRECT_BOUNDS = 13;

function encodeUleb(value: number): number[] {
  let v = value >>> 0;
  const out: number[] = [];
  do {
    let byte = v & 0x7f;
    v >>>= 7;
    if (v !== 0) byte |= 0x80;
    out.push(byte);
  } while (v !== 0);
  return out;
}

function encodeSleb32(value: number): number[] {
  let v = value | 0;
  const out: number[] = [];
  while (true) {
    const byte = v & 0x7f;
    v >>= 7;
    const sign = (byte & 0x40) !== 0;
    if ((v === 0 && !sign) || (v === -1 && sign)) {
      out.push(byte);
      return out;
    }
    out.push(byte | 0x80);
  }
}

function encodeString(text: string): number[] {
  const bytes = new TextEncoder().encode(text);
  const out = encodeUleb(bytes.length);
  for (const byte of bytes) out.push(byte);
  return out;
}

function encodeVector(items: number[][]): number[] {
  const out = encodeUleb(items.length);
  for (const item of items) {
    for (const byte of item) out.push(byte);
  }
  return out;
}

function section(id: number, payload: number[]): number[] {
  const out = [id, ...encodeUleb(payload.length)];
  for (const byte of payload) out.push(byte);
  return out;
}

const I32 = 0x7f;
const VOID = 0x40;
const OP_UNREACHABLE = 0x00;
const OP_RETURN = 0x0f;
const OP_DROP = 0x1a;
const OP_SELECT = 0x1b;
const OP_END = 0x0b;
const OP_IF = 0x04;
const OP_ELSE = 0x05;
const OP_LOOP = 0x03;
const OP_BR = 0x0c;
const OP_BR_IF = 0x0d;
const OP_LOCAL_GET = 0x20;
const OP_LOCAL_SET = 0x21;
const OP_LOCAL_TEE = 0x22;
const OP_GLOBAL_GET = 0x23;
const OP_GLOBAL_SET = 0x24;
const OP_CALL = 0x10;
const OP_I32_CONST = 0x41;
const OP_I32_EQZ = 0x45;
const OP_I32_EQ = 0x46;
const OP_I32_NE = 0x47;
const OP_I32_LT_S = 0x48;
const OP_I32_LT_U = 0x49;
const OP_I32_GT_S = 0x4a;
const OP_I32_GT_U = 0x4b;
const OP_I32_LE_S = 0x4c;
const OP_I32_LE_U = 0x4d;
const OP_I32_GE_S = 0x4e;
const OP_I32_GE_U = 0x4f;
const OP_I32_ADD = 0x6a;
const OP_I32_SUB = 0x6b;
const OP_I32_MUL = 0x6c;
const OP_I32_DIV_S = 0x6d;
const OP_I32_DIV_U = 0x6e;
const OP_I32_REM_S = 0x6f;
const OP_I32_REM_U = 0x70;
const OP_I32_AND = 0x71;
const OP_I32_OR = 0x72;
const OP_I32_XOR = 0x73;
const OP_I32_SHL = 0x74;
const OP_I32_SHR_S = 0x75;
const OP_I32_SHR_U = 0x76;

class WFunc {
  readonly bytes: number[] = [];
  private nextLocal: number;
  private maxLocal: number;
  /** Локальные слоты < allocFloor зарезервированы на всю функцию и не переиспользуются. */
  private allocFloor: number;

  constructor(readonly paramCount: number) {
    this.nextLocal = paramCount;
    this.maxLocal = paramCount - 1;
    this.allocFloor = paramCount;
  }

  alloc(): number {
    const index = this.nextLocal++;
    if (index > this.maxLocal) this.maxLocal = index;
    return index;
  }

  /** Постоянный локальный слот (живёт всю функцию; resetAlloc его не трогает). */
  reserveLocal(): number {
    const index = this.alloc();
    this.allocFloor = this.nextLocal;
    return index;
  }

  /** Переиспользует временные локальные слоты между инструкциями (локальные не живут между инструкциями). */
  resetAlloc(): void {
    this.nextLocal = this.allocFloor;
  }

  get localCount(): number {
    return Math.max(0, this.maxLocal - this.paramCount + 1);
  }

  uleb(value: number): void {
    this.bytes.push(...encodeUleb(value));
  }

  i32Const(value: number): void {
    this.bytes.push(OP_I32_CONST, ...encodeSleb32(value));
  }

  getLocal(index: number): void {
    this.bytes.push(OP_LOCAL_GET, ...encodeUleb(index));
  }

  setLocal(index: number): void {
    this.bytes.push(OP_LOCAL_SET, ...encodeUleb(index));
  }

  teeLocal(index: number): void {
    this.bytes.push(OP_LOCAL_TEE, ...encodeUleb(index));
  }

  getGlobal(index: number): void {
    this.bytes.push(OP_GLOBAL_GET, ...encodeUleb(index));
  }

  setGlobal(index: number): void {
    this.bytes.push(OP_GLOBAL_SET, ...encodeUleb(index));
  }

  call(index: number): void {
    this.bytes.push(OP_CALL, ...encodeUleb(index));
  }

  op(code: number): void {
    this.bytes.push(code);
  }

  if_(): void {
    this.bytes.push(OP_IF, VOID);
  }

  else_(): void {
    this.bytes.push(OP_ELSE);
  }

  loop(): void {
    this.bytes.push(OP_LOOP, VOID);
  }

  end(): void {
    this.bytes.push(OP_END);
  }

  br(depth = 0): void {
    this.bytes.push(OP_BR, ...encodeUleb(depth));
  }

  brIf(depth = 0): void {
    this.bytes.push(OP_BR_IF, ...encodeUleb(depth));
  }

  ret(): void {
    this.bytes.push(OP_RETURN);
  }

  drop(): void {
    this.bytes.push(OP_DROP);
  }

  bodyBytes(): number[] {
    const localDecl =
      this.localCount > 0
        ? encodeVector([[...encodeUleb(this.localCount), I32]])
        : encodeVector([]);
    const out = encodeUleb(localDecl.length + this.bytes.length + 1);
    for (const byte of localDecl) out.push(byte);
    for (const byte of this.bytes) out.push(byte);
    out.push(OP_END);
    return out;
  }
}

// ---------------------------------------------------------------------------
// Вспомогательные генераторы WASM-последовательностей
// ---------------------------------------------------------------------------

class WasmCodegen {
  private readonly indirectChecks: Map<number, M68kCoreIndirectCheck>;

  constructor(
    private readonly fb: WFunc,
    private readonly program: M68kCoreProgram,
    indirectChecks: readonly M68kCoreIndirectCheck[] = [],
  ) {
    this.indirectChecks = new Map(indirectChecks.map((check) => [check.instructionAddress, check]));
  }

  private local(): number {
    return this.fb.alloc();
  }

  private dGlobal(reg: number): number {
    return G_D0 + reg;
  }

  private aGlobal(reg: number): number {
    return G_A0 + reg;
  }

  private mask(size: number): number {
    return size === 1 ? 0xff : size === 2 ? 0xffff : -1;
  }

  private bits(size: number): number {
    return size * 8;
  }

  private addCycles(constant: number): void {
    this.fb.getGlobal(G_CYCLES);
    this.fb.i32Const(constant);
    this.fb.op(OP_I32_ADD);
    this.fb.setGlobal(G_CYCLES);
  }

  /**
   * Этап 12.6: refresh-задержка шины Genesis (GPGX: +2 такта при пересечении порога,
   * новый порог = cycles+128). Сравнение через разность в окне 2^31, чтобы пересечение
   * границы 2^32 не ломало проверку (счётчик в WASM по-прежнему i32).
   */
  emitRefreshCheck(): void {
    const fb = this.fb;
    fb.getGlobal(G_CYCLES);
    fb.getGlobal(G_REFRESH);
    fb.op(OP_I32_SUB);
    fb.i32Const(0x80000000);
    fb.op(OP_I32_LT_U);
    fb.if_();
    fb.getGlobal(G_CYCLES);
    fb.i32Const(128);
    fb.op(OP_I32_ADD);
    fb.setGlobal(G_REFRESH);
    fb.getGlobal(G_CYCLES);
    fb.i32Const(2);
    fb.op(OP_I32_ADD);
    fb.setGlobal(G_CYCLES);
    fb.end();
  }

  /** SKIP_BUS_REFRESH() из GPGX: длинная инструкция (MUL/DIV/сдвиг по Dn) «съедает» refresh. */
  private emitSkipBusRefresh(): void {
    const fb = this.fb;
    fb.getGlobal(G_CYCLES);
    fb.getGlobal(G_REFRESH);
    fb.op(OP_I32_SUB);
    fb.i32Const(0x80000000);
    fb.op(OP_I32_LT_U);
    fb.if_();
    fb.getGlobal(G_REFRESH);
    fb.i32Const(128);
    fb.op(OP_I32_ADD);
    fb.setGlobal(G_REFRESH);
    fb.end();
  }

  /** Такты EA для word-операнда (как в таблице MC68000; для MUL/DIV/CHK/битовых). */
  private eaTimeCycles(ea: M68kIrEa, size: 2 | 4 = 2): number {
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
      case "pcdisp":
        return size === 4 ? 12 : 8;
      case "indexed":
      case "pcindexed":
        return size === 4 ? 14 : 10;
      case "absl":
        return size === 4 ? 16 : 12;
      case "imm":
        return size === 4 ? 8 : 4;
    }
  }

  private setFlag(mask: number, condition: () => void): void {
    condition();
    this.fb.if_();
    this.fb.getGlobal(G_SR);
    this.fb.i32Const(mask);
    this.fb.op(OP_I32_OR);
    this.fb.setGlobal(G_SR);
    this.fb.else_();
    this.fb.getGlobal(G_SR);
    this.fb.i32Const(~mask | 0);
    this.fb.op(OP_I32_AND);
    this.fb.setGlobal(G_SR);
    this.fb.end();
  }

  private setLogicFlagsInPlace(valueLocal: number, bits: number, storeResult?: number): void {
    this.fb.getLocal(valueLocal);
    this.fb.i32Const(bits);
    this.fb.call(FN_LOGIC_FLAGS);
    if (storeResult !== undefined) this.fb.setLocal(storeResult);
    else this.fb.drop();
  }

  private setAddFlags(dstLocal: number, srcLocal: number, bits: number, carryIn: number, preserveZ: number, store: number): void {
    this.fb.getLocal(dstLocal);
    this.fb.getLocal(srcLocal);
    this.fb.i32Const(bits);
    this.fb.i32Const(carryIn);
    this.fb.i32Const(preserveZ);
    this.fb.call(FN_ADD_FLAGS);
    this.fb.setLocal(store);
  }

  private setSubFlags(
    dstLocal: number,
    srcLocal: number,
    bits: number,
    affectX: number,
    borrowIn: number,
    preserveZ: number,
    store?: number,
  ): void {
    this.fb.getLocal(dstLocal);
    this.fb.getLocal(srcLocal);
    this.fb.i32Const(bits);
    this.fb.i32Const(affectX);
    this.fb.i32Const(borrowIn);
    this.fb.i32Const(preserveZ);
    this.fb.call(FN_SUB_FLAGS);
    if (store !== undefined) this.fb.setLocal(store);
    else this.fb.drop();
  }

  /** Записать SR с переключением банков стека SSP/USP при смене бита S. */
  private emitWriteSr(valueLocal: number): void {
    const fb = this.fb;
    const oldS = this.local();
    const newS = this.local();
    const a7 = this.aGlobal(7);
    fb.getGlobal(G_SR);
    fb.i32Const(0x2000);
    fb.op(OP_I32_AND);
    fb.setLocal(oldS);
    fb.getLocal(valueLocal);
    fb.i32Const(0x2000);
    fb.op(OP_I32_AND);
    fb.setLocal(newS);
    // user -> supervisor: usp = a7; a7 = ssp
    fb.getLocal(oldS);
    fb.op(OP_I32_EQZ);
    fb.getLocal(newS);
    fb.op(OP_I32_AND);
    fb.if_();
    fb.getGlobal(a7);
    fb.setGlobal(G_USP);
    fb.getGlobal(G_SSP);
    fb.setGlobal(a7);
    fb.else_();
    // supervisor -> user: ssp = a7; a7 = usp
    fb.getLocal(oldS);
    fb.op(OP_I32_EQZ);
    fb.op(OP_I32_EQZ);
    fb.getLocal(newS);
    fb.op(OP_I32_EQZ);
    fb.op(OP_I32_AND);
    fb.if_();
    fb.getGlobal(a7);
    fb.setGlobal(G_SSP);
    fb.getGlobal(G_USP);
    fb.setGlobal(a7);
    fb.end();
    fb.end();
    fb.getLocal(valueLocal);
    fb.i32Const(0xffff);
    fb.op(OP_I32_AND);
    fb.setGlobal(G_SR);
  }

  private emitHalt(reasonCode: number): void {
    this.fb.i32Const(reasonCode);
    this.fb.setGlobal(G_STOP);
    this.fb.i32Const(1);
    this.fb.setGlobal(G_HALTED);
    this.fb.i32Const(0);
    this.fb.ret();
  }

  /** Проверка границ цели косвенного перехода: при нарушении — halt `indirect-bounds`. */
  private emitIndirectCheck(target: number, check: M68kCoreIndirectCheck): void {
    const fb = this.fb;
    fb.getLocal(target);
    fb.i32Const(0xffffff);
    fb.op(OP_I32_AND);
    fb.setLocal(target);
    const valid = this.local();
    fb.i32Const(0);
    fb.setLocal(valid);
    if (check.check === "target-set") {
      for (const address of check.resolvedTargets) {
        fb.getLocal(target);
        fb.i32Const(address | 0);
        fb.op(OP_I32_EQ);
        fb.if_();
        fb.i32Const(1);
        fb.setLocal(valid);
        fb.end();
      }
    } else {
      for (const bounds of check.bounds) {
        fb.getLocal(target);
        fb.i32Const(bounds.startAddress | 0);
        fb.op(OP_I32_GE_U);
        fb.getLocal(target);
        fb.i32Const(bounds.endAddress | 0);
        fb.op(OP_I32_LT_U);
        fb.op(OP_I32_AND);
        fb.if_();
        fb.i32Const(1);
        fb.setLocal(valid);
        fb.end();
      }
    }
    fb.getLocal(valid);
    fb.op(OP_I32_EQZ);
    fb.if_();
    this.emitHalt(STOP_INDIRECT_BOUNDS);
    fb.end();
  }

  private emitAlignCheck(addrLocal: number, size: number): void {
    if (size <= 1) return;
    this.fb.getLocal(addrLocal);
    this.fb.i32Const(1);
    this.fb.op(OP_I32_AND);
    this.fb.if_();
    this.emitHalt(STOP_ADDRESS_ERROR);
    this.fb.end();
  }

  private emitReadMem(addrLocal: number, size: number, destLocal: number): void {
    this.emitAlignCheck(addrLocal, size);
    this.fb.getLocal(addrLocal);
    this.fb.i32Const(0xffffff);
    this.fb.op(OP_I32_AND);
    if (size === 1) {
      this.fb.call(FN_READ8);
      this.fb.i32Const(0xff);
      this.fb.op(OP_I32_AND);
    } else if (size === 2) {
      this.fb.call(FN_READ16);
      this.fb.i32Const(0xffff);
      this.fb.op(OP_I32_AND);
    } else {
      this.fb.call(FN_READ32);
    }
    this.fb.setLocal(destLocal);
  }

  private emitWriteMem(addrLocal: number, valueLocal: number, size: number): void {
    this.emitAlignCheck(addrLocal, size);
    this.fb.getLocal(addrLocal);
    this.fb.i32Const(0xffffff);
    this.fb.op(OP_I32_AND);
    this.fb.getLocal(valueLocal);
    if (size !== 4) {
      this.fb.i32Const(this.mask(size));
      this.fb.op(OP_I32_AND);
    }
    this.fb.call(size === 1 ? FN_WRITE8 : size === 2 ? FN_WRITE16 : FN_WRITE32);
  }

  private emitIndexedAddress(baseValueMode: "areg" | "constant", baseRegOrConst: number, ext: number, dest: number): void {
    // dest = base + disp + (long ? raw : signExtend16(raw & 0xffff))
    const isAddress = (ext & 0x8000) !== 0;
    const indexReg = (ext >> 12) & 7;
    const isLong = (ext & 0x0800) !== 0;
    const disp = ((ext << 24) >> 24) | 0; // signExtend8
    if (baseValueMode === "areg") {
      this.fb.getGlobal(this.aGlobal(baseRegOrConst));
    } else {
      this.fb.i32Const(baseRegOrConst);
    }
    this.fb.i32Const(disp);
    this.fb.op(OP_I32_ADD);
    this.fb.getGlobal(isAddress ? this.aGlobal(indexReg) : this.dGlobal(indexReg));
    if (!isLong) {
      // signExtend16(raw & 0xffff): (raw << 16) >>s 16
      this.fb.i32Const(16);
      this.fb.op(OP_I32_SHL);
      this.fb.i32Const(16);
      this.fb.op(OP_I32_SHR_S);
    }
    this.fb.op(OP_I32_ADD);
    this.fb.setLocal(dest);
  }

  private emitAddr(ea: M68kIrEa, size: number): number {
    const dest = this.local();
    switch (ea.kind) {
      case "ind":
        this.fb.getGlobal(this.aGlobal(ea.register));
        this.fb.setLocal(dest);
        break;
      case "postinc": {
        const step = size === 1 && ea.register === 7 ? 2 : size;
        this.fb.getGlobal(this.aGlobal(ea.register));
        this.fb.setLocal(dest);
        this.fb.getGlobal(this.aGlobal(ea.register));
        this.fb.i32Const(step);
        this.fb.op(OP_I32_ADD);
        this.fb.setGlobal(this.aGlobal(ea.register));
        break;
      }
      case "predec": {
        const step = size === 1 && ea.register === 7 ? 2 : size;
        this.fb.getGlobal(this.aGlobal(ea.register));
        this.fb.i32Const(step);
        this.fb.op(OP_I32_SUB);
        this.fb.setGlobal(this.aGlobal(ea.register));
        this.fb.getGlobal(this.aGlobal(ea.register));
        this.fb.setLocal(dest);
        break;
      }
      case "disp":
        this.fb.getGlobal(this.aGlobal(ea.register));
        this.fb.i32Const(ea.displacement);
        this.fb.op(OP_I32_ADD);
        this.fb.setLocal(dest);
        break;
      case "indexed":
        this.emitIndexedAddress("areg", ea.register, ea.extension, dest);
        break;
      case "absw":
        this.fb.i32Const(ea.displacement);
        this.fb.setLocal(dest);
        break;
      case "absl":
        this.fb.i32Const(ea.address | 0);
        this.fb.setLocal(dest);
        break;
      case "pcdisp":
        this.fb.i32Const((ea.pcBase + ea.displacement) | 0);
        this.fb.setLocal(dest);
        break;
      case "pcindexed":
        this.emitIndexedAddress("constant", ea.pcBase | 0, ea.extension, dest);
        break;
      default:
        throw new Error(`EA ${ea.kind} has no address`);
    }
    return dest;
  }

  private emitWritePartialD(reg: number, size: number, valueLocal: number): void {
    if (size === 4) {
      this.fb.getLocal(valueLocal);
      this.fb.setGlobal(this.dGlobal(reg));
      return;
    }
    const mask = this.mask(size);
    this.fb.getGlobal(this.dGlobal(reg));
    this.fb.i32Const(~mask | 0);
    this.fb.op(OP_I32_AND);
    this.fb.getLocal(valueLocal);
    this.fb.i32Const(mask);
    this.fb.op(OP_I32_AND);
    this.fb.op(OP_I32_OR);
    this.fb.setGlobal(this.dGlobal(reg));
  }

  private emitWritePartialA(reg: number, size: number, valueLocal: number): void {
    if (size === 2) {
      this.fb.getLocal(valueLocal);
      this.fb.i32Const(16);
      this.fb.op(OP_I32_SHL);
      this.fb.i32Const(16);
      this.fb.op(OP_I32_SHR_S);
      this.fb.setGlobal(this.aGlobal(reg));
    } else {
      this.fb.getLocal(valueLocal);
      this.fb.setGlobal(this.aGlobal(reg));
    }
  }

  private resolveEa(ea: M68kIrEa, size: number): WasmResolvedEa {
    switch (ea.kind) {
      case "dreg":
        return { kind: "d", reg: ea.register };
      case "areg":
        return { kind: "a", reg: ea.register };
      case "imm":
        return { kind: "imm", value: ea.value >>> 0 };
      default:
        return { kind: "mem", addr: this.emitAddr(ea, size) };
    }
  }

  private emitReadResolved(res: WasmResolvedEa, size: number): number {
    const dest = this.local();
    switch (res.kind) {
      case "d":
        this.fb.getGlobal(this.dGlobal(res.reg));
        if (size !== 4) {
          this.fb.i32Const(this.mask(size));
          this.fb.op(OP_I32_AND);
        }
        this.fb.setLocal(dest);
        break;
      case "a":
        this.fb.getGlobal(this.aGlobal(res.reg));
        this.fb.setLocal(dest);
        break;
      case "imm":
        this.fb.i32Const(res.value | 0);
        this.fb.setLocal(dest);
        break;
      case "mem":
        this.emitReadMem(res.addr, size, dest);
        break;
    }
    return dest;
  }

  private emitWriteResolved(res: WasmResolvedEa, size: number, valueLocal: number): void {
    switch (res.kind) {
      case "d":
        this.emitWritePartialD(res.reg, size, valueLocal);
        break;
      case "a":
        this.emitWritePartialA(res.reg, size, valueLocal);
        break;
      case "imm":
        throw new Error("Cannot write to immediate operand");
      case "mem":
        this.emitWriteMem(res.addr, valueLocal, size);
        break;
    }
  }

  private emitEaRead(ea: M68kIrEa, size: number): number {
    const res = this.resolveEa(ea, size);
    return this.emitReadResolved(res, size);
  }

  emitInstruction(inst: M68kIrInstruction): void {
    const fb = this.fb;
    fb.resetAlloc();
    const size = inst.size;
    const bits = this.bits(size);
    // pc = nextAddress (как после выборки опкода/расширений)
    fb.i32Const(inst.nextAddress | 0);
    fb.setGlobal(G_PC);

    switch (inst.kind) {
      case "move": {
        const value = this.emitEaRead(inst.src, size);
        if (inst.moveAddress) {
          if (inst.dst.kind !== "areg") throw new Error("MOVEA requires areg destination");
          this.emitWritePartialA(inst.dst.register, size, value);
        } else {
          const res = this.resolveEa(inst.dst, size);
          this.emitWriteResolved(res, size, value);
          this.setLogicFlagsInPlace(value, bits);
        }
        this.addCycles(inst.cycles);
        return;
      }
      case "moveq": {
        const value = this.local();
        fb.i32Const(inst.immediate | 0);
        fb.setLocal(value);
        fb.getLocal(value);
        fb.setGlobal(this.dGlobal(inst.register));
        this.setLogicFlagsInPlace(value, 32);
        this.addCycles(inst.cycles);
        return;
      }
      case "alu": {
        const src = this.emitEaRead(inst.src, size);
        const res = this.resolveEa(inst.dst, size);
        const dst = this.emitReadResolved(res, size);
        if (inst.operation === "add") {
          const result = this.local();
          this.setAddFlags(dst, src, bits, 0, 0, result);
          this.emitWriteResolved(res, size, result);
        } else if (inst.operation === "sub") {
          const result = this.local();
          this.setSubFlags(dst, src, bits, 1, 0, 0, result);
          this.emitWriteResolved(res, size, result);
        } else if (inst.operation === "cmp") {
          this.setSubFlags(dst, src, bits, 0, 0, 0);
        } else {
          const result = this.local();
          fb.getLocal(dst);
          fb.getLocal(src);
          fb.op(inst.operation === "and" ? OP_I32_AND : inst.operation === "or" ? OP_I32_OR : OP_I32_XOR);
          this.fb.i32Const(bits);
          this.fb.call(FN_LOGIC_FLAGS);
          fb.setLocal(result);
          this.emitWriteResolved(res, size, result);
        }
        this.addCycles(inst.cycles);
        return;
      }
      case "addressAlu": {
        let value = this.emitEaRead(inst.src, size);
        if (size === 2) {
          const extended = this.local();
          fb.getLocal(value);
          fb.i32Const(16);
          fb.op(OP_I32_SHL);
          fb.i32Const(16);
          fb.op(OP_I32_SHR_S);
          fb.setLocal(extended);
          value = extended;
        }
        if (inst.operation === "cmp") {
          const dst = this.local();
          fb.getGlobal(this.aGlobal(inst.areg));
          fb.setLocal(dst);
          this.setSubFlags(dst, value, 32, 0, 0, 0);
        } else {
          fb.getGlobal(this.aGlobal(inst.areg));
          fb.getLocal(value);
          fb.op(inst.operation === "add" ? OP_I32_ADD : OP_I32_SUB);
          fb.setGlobal(this.aGlobal(inst.areg));
        }
        this.addCycles(inst.cycles);
        return;
      }
      case "addx": {
        const x = this.local();
        fb.getGlobal(G_SR);
        fb.i32Const(4);
        fb.op(OP_I32_SHR_U);
        fb.i32Const(1);
        fb.op(OP_I32_AND);
        fb.setLocal(x);
        let src: number;
        let dst: number;
        if (inst.mode === "register") {
          src = this.local();
          dst = this.local();
          fb.getGlobal(this.dGlobal(inst.srcReg));
          fb.i32Const(this.mask(size));
          fb.op(OP_I32_AND);
          fb.setLocal(src);
          fb.getGlobal(this.dGlobal(inst.dstReg));
          fb.i32Const(this.mask(size));
          fb.op(OP_I32_AND);
          fb.setLocal(dst);
        } else {
          const srcStep = size === 1 && inst.srcReg === 7 ? 2 : size;
          const dstStep = size === 1 && inst.dstReg === 7 ? 2 : size;
          fb.getGlobal(this.aGlobal(inst.srcReg));
          fb.i32Const(srcStep);
          fb.op(OP_I32_SUB);
          fb.setGlobal(this.aGlobal(inst.srcReg));
          src = this.local();
          const srcAddr = this.local();
          fb.getGlobal(this.aGlobal(inst.srcReg));
          fb.setLocal(srcAddr);
          this.emitReadMem(srcAddr, size, src);
          fb.getGlobal(this.aGlobal(inst.dstReg));
          fb.i32Const(dstStep);
          fb.op(OP_I32_SUB);
          fb.setGlobal(this.aGlobal(inst.dstReg));
          dst = this.local();
          const dstAddr = this.local();
          fb.getGlobal(this.aGlobal(inst.dstReg));
          fb.setLocal(dstAddr);
          this.emitReadMem(dstAddr, size, dst);
        }
        const result = this.local();
        if (inst.operation === "add") {
          this.fb.getLocal(dst);
          this.fb.getLocal(src);
          this.fb.i32Const(bits);
          this.fb.getLocal(x);
          this.fb.i32Const(1);
          this.fb.call(FN_ADD_FLAGS);
          this.fb.setLocal(result);
        } else {
          this.fb.getLocal(dst);
          this.fb.getLocal(src);
          this.fb.i32Const(bits);
          this.fb.i32Const(1);
          this.fb.getLocal(x);
          this.fb.i32Const(1);
          this.fb.call(FN_SUB_FLAGS);
          this.fb.setLocal(result);
        }
        if (inst.mode === "register") {
          this.emitWritePartialD(inst.dstReg, size, result);
        } else {
          const addr = this.local();
          fb.getGlobal(this.aGlobal(inst.dstReg));
          fb.setLocal(addr);
          this.emitWriteMem(addr, result, size);
        }
        this.addCycles(inst.cycles);
        return;
      }
      case "cmpm": {
        const srcStep = size === 1 && inst.srcAreg === 7 ? 2 : size;
        const dstStep = size === 1 && inst.dstAreg === 7 ? 2 : size;
        const srcAddr = this.local();
        const dstAddr = this.local();
        const src = this.local();
        const dst = this.local();
        fb.getGlobal(this.aGlobal(inst.srcAreg));
        fb.setLocal(srcAddr);
        this.emitReadMem(srcAddr, size, src);
        fb.getGlobal(this.aGlobal(inst.srcAreg));
        fb.i32Const(srcStep);
        fb.op(OP_I32_ADD);
        fb.setGlobal(this.aGlobal(inst.srcAreg));
        fb.getGlobal(this.aGlobal(inst.dstAreg));
        fb.setLocal(dstAddr);
        this.emitReadMem(dstAddr, size, dst);
        fb.getGlobal(this.aGlobal(inst.dstAreg));
        fb.i32Const(dstStep);
        fb.op(OP_I32_ADD);
        fb.setGlobal(this.aGlobal(inst.dstAreg));
        this.setSubFlags(dst, src, bits, 0, 0, 0);
        this.addCycles(inst.cycles);
        return;
      }
      case "bcd": {
        const x = this.local();
        fb.getGlobal(G_SR);
        fb.i32Const(4);
        fb.op(OP_I32_SHR_U);
        fb.i32Const(1);
        fb.op(OP_I32_AND);
        fb.setLocal(x);
        let src: number;
        let dst: number;
        if (inst.mode === "register") {
          src = this.local();
          dst = this.local();
          fb.getGlobal(this.dGlobal(inst.srcReg));
          fb.i32Const(0xff);
          fb.op(OP_I32_AND);
          fb.setLocal(src);
          fb.getGlobal(this.dGlobal(inst.dstReg));
          fb.i32Const(0xff);
          fb.op(OP_I32_AND);
          fb.setLocal(dst);
        } else {
          const srcStep = inst.srcReg === 7 ? 2 : 1;
          const dstStep = inst.dstReg === 7 ? 2 : 1;
          const srcAddr = this.local();
          const dstAddr = this.local();
          src = this.local();
          dst = this.local();
          fb.getGlobal(this.aGlobal(inst.srcReg));
          fb.i32Const(srcStep);
          fb.op(OP_I32_SUB);
          fb.setGlobal(this.aGlobal(inst.srcReg));
          fb.getGlobal(this.aGlobal(inst.srcReg));
          fb.setLocal(srcAddr);
          this.emitReadMem(srcAddr, 1, src);
          fb.getGlobal(this.aGlobal(inst.dstReg));
          fb.i32Const(dstStep);
          fb.op(OP_I32_SUB);
          fb.setGlobal(this.aGlobal(inst.dstReg));
          fb.getGlobal(this.aGlobal(inst.dstReg));
          fb.setLocal(dstAddr);
          this.emitReadMem(dstAddr, 1, dst);
        }
        const result = this.local();
        fb.getLocal(dst);
        fb.getLocal(src);
        fb.getLocal(x);
        fb.call(inst.operation === "sbcd" ? FN_BCD_SUB : FN_BCD_ADD);
        fb.setLocal(result);
        if (inst.mode === "register") {
          this.emitWritePartialD(inst.dstReg, 1, result);
        } else {
          const addr = this.local();
          fb.getGlobal(this.aGlobal(inst.dstReg));
          fb.setLocal(addr);
          this.emitWriteMem(addr, result, 1);
        }
        this.addCycles(inst.cycles);
        return;
      }
      case "nbcd": {
        const res = this.resolveEa(inst.dst, 1);
        const value = this.emitReadResolved(res, 1);
        const x = this.local();
        fb.getGlobal(G_SR);
        fb.i32Const(4);
        fb.op(OP_I32_SHR_U);
        fb.i32Const(1);
        fb.op(OP_I32_AND);
        fb.setLocal(x);
        const result = this.local();
        fb.i32Const(0);
        fb.getLocal(value);
        fb.getLocal(x);
        fb.call(FN_BCD_SUB);
        fb.setLocal(result);
        this.emitWriteResolved(res, 1, result);
        this.addCycles(inst.cycles);
        return;
      }
      case "unary": {
        const res = this.resolveEa(inst.dst, size);
        if (inst.operation === "clr") {
          const result = this.local();
          fb.i32Const(0);
          fb.i32Const(bits);
          fb.call(FN_LOGIC_FLAGS);
          fb.setLocal(result);
          this.emitWriteResolved(res, size, result);
        } else if (inst.operation === "tst") {
          const value = this.emitReadResolved(res, size);
          this.setLogicFlagsInPlace(value, bits);
        } else if (inst.operation === "tas") {
          const value = this.emitReadResolved(res, 1);
          this.setLogicFlagsInPlace(value, 8);
          const result = this.local();
          fb.getLocal(value);
          fb.i32Const(0x80);
          fb.op(OP_I32_OR);
          fb.i32Const(0xff);
          fb.op(OP_I32_AND);
          fb.setLocal(result);
          this.emitWriteResolved(res, 1, result);
        } else {
          const value = this.emitReadResolved(res, size);
          const result = this.local();
          if (inst.operation === "neg") {
            const zero = this.local();
            fb.i32Const(0);
            fb.setLocal(zero);
            this.setSubFlags(zero, value, bits, 1, 0, 0, result);
          } else if (inst.operation === "negx") {
            const zero = this.local();
            const x = this.local();
            fb.i32Const(0);
            fb.setLocal(zero);
            fb.getGlobal(G_SR);
            fb.i32Const(4);
            fb.op(OP_I32_SHR_U);
            fb.i32Const(1);
            fb.op(OP_I32_AND);
            fb.setLocal(x);
            this.fb.getLocal(zero);
            this.fb.getLocal(value);
            this.fb.i32Const(bits);
            this.fb.i32Const(1);
            this.fb.getLocal(x);
            this.fb.i32Const(1);
            this.fb.call(FN_SUB_FLAGS);
            this.fb.setLocal(result);
          } else {
            // not
            fb.getLocal(value);
            fb.i32Const(-1);
            fb.op(OP_I32_XOR);
            fb.i32Const(bits);
            fb.call(FN_LOGIC_FLAGS);
            fb.setLocal(result);
          }
          this.emitWriteResolved(res, size, result);
        }
        this.addCycles(inst.cycles);
        return;
      }
      case "ext": {
        const reg = inst.register;
        const value = this.local();
        if (size === 2) {
          fb.getGlobal(this.dGlobal(reg));
          fb.i32Const(0xff);
          fb.op(OP_I32_AND);
          fb.i32Const(24);
          fb.op(OP_I32_SHL);
          fb.i32Const(24);
          fb.op(OP_I32_SHR_S);
          fb.setLocal(value);
          this.emitWritePartialD(reg, 2, value);
        } else {
          fb.getGlobal(this.dGlobal(reg));
          fb.i32Const(0xffff);
          fb.op(OP_I32_AND);
          fb.i32Const(16);
          fb.op(OP_I32_SHL);
          fb.i32Const(16);
          fb.op(OP_I32_SHR_S);
          fb.setLocal(value);
          fb.getLocal(value);
          fb.setGlobal(this.dGlobal(reg));
        }
        this.setLogicFlagsInPlace(value, bits);
        this.addCycles(inst.cycles);
        return;
      }
      case "swap": {
        const value = this.local();
        const result = this.local();
        fb.getGlobal(this.dGlobal(inst.register));
        fb.setLocal(value);
        fb.getLocal(value);
        fb.i32Const(0xffff);
        fb.op(OP_I32_AND);
        fb.i32Const(16);
        fb.op(OP_I32_SHL);
        fb.getLocal(value);
        fb.i32Const(16);
        fb.op(OP_I32_SHR_U);
        fb.op(OP_I32_OR);
        fb.setLocal(result);
        fb.getLocal(result);
        fb.setGlobal(this.dGlobal(inst.register));
        this.setLogicFlagsInPlace(result, 32);
        this.addCycles(inst.cycles);
        return;
      }
      case "mul": {
        const raw = this.emitEaRead(inst.src, 2);
        const result = this.local();
        if (inst.signed) {
          fb.getGlobal(this.dGlobal(inst.dstReg));
          fb.i32Const(16);
          fb.op(OP_I32_SHL);
          fb.i32Const(16);
          fb.op(OP_I32_SHR_S);
          fb.getLocal(raw);
          fb.i32Const(16);
          fb.op(OP_I32_SHL);
          fb.i32Const(16);
          fb.op(OP_I32_SHR_S);
          fb.op(OP_I32_MUL);
          fb.setLocal(result);
        } else {
          fb.getGlobal(this.dGlobal(inst.dstReg));
          fb.i32Const(0xffff);
          fb.op(OP_I32_AND);
          fb.getLocal(raw);
          fb.i32Const(0xffff);
          fb.op(OP_I32_AND);
          fb.op(OP_I32_MUL);
          fb.setLocal(result);
        }
        fb.getLocal(result);
        fb.setGlobal(this.dGlobal(inst.dstReg));
        this.setLogicFlagsInPlace(result, 32);
        // cycles += EA + 38 + 2*N (MULU: единицы, MULS: переходы 01/10)
        fb.getGlobal(G_CYCLES);
        fb.i32Const(this.eaTimeCycles(inst.src, 2));
        fb.op(OP_I32_ADD);
        fb.getLocal(raw);
        fb.i32Const(0);
        fb.call(inst.signed ? FN_MULS_CYCLES : FN_MULU_CYCLES);
        fb.op(OP_I32_ADD);
        fb.setGlobal(G_CYCLES);
        return;
      }
      case "div": {
        const raw = this.emitEaRead(inst.src, 2);
        const divisor = this.local();
        const dividend = this.local();
        const quotient = this.local();
        const remainder = this.local();
        const result = this.local();
        const overflow = this.local();
        if (inst.signed) {
          fb.getLocal(raw);
          fb.i32Const(16);
          fb.op(OP_I32_SHL);
          fb.i32Const(16);
          fb.op(OP_I32_SHR_S);
          fb.setLocal(divisor);
          fb.getGlobal(this.dGlobal(inst.dstReg));
          fb.setLocal(dividend);
        } else {
          fb.getLocal(raw);
          fb.i32Const(0xffff);
          fb.op(OP_I32_AND);
          fb.setLocal(divisor);
          fb.getGlobal(this.dGlobal(inst.dstReg));
          fb.setLocal(dividend);
        }
        // divisor == 0 -> halt (cycles 4)
        fb.getLocal(divisor);
        fb.op(OP_I32_EQZ);
        fb.if_();
        this.addCycles(4);
        this.emitHalt(STOP_DIV_ZERO);
        fb.end();
        fb.i32Const(0);
        fb.setLocal(overflow);
        // safe dividend for signed INT_MIN / -1 (avoid WASM trap): treat as overflow without dividing
        let skipCompute = false;
        if (inst.signed) {
          fb.getLocal(dividend);
          fb.i32Const(-2147483648);
          fb.op(OP_I32_EQ);
          fb.getLocal(divisor);
          fb.i32Const(-1);
          fb.op(OP_I32_EQ);
          fb.op(OP_I32_AND);
          fb.if_();
          fb.i32Const(1);
          fb.setLocal(overflow);
          fb.else_();
          skipCompute = true;
        }
        if (inst.signed) {
          fb.getLocal(dividend);
          fb.getLocal(divisor);
          fb.op(OP_I32_DIV_S);
          fb.setLocal(quotient);
          fb.getLocal(dividend);
          fb.getLocal(divisor);
          fb.op(OP_I32_REM_S);
          fb.setLocal(remainder);
          fb.getLocal(quotient);
          fb.i32Const(-32768);
          fb.op(OP_I32_LT_S);
          fb.getLocal(quotient);
          fb.i32Const(32767);
          fb.op(OP_I32_GT_S);
          fb.op(OP_I32_OR);
          fb.if_();
          fb.i32Const(1);
          fb.setLocal(overflow);
          fb.end();
        } else {
          fb.getLocal(dividend);
          fb.getLocal(divisor);
          fb.op(OP_I32_DIV_U);
          fb.setLocal(quotient);
          fb.getLocal(dividend);
          fb.getLocal(divisor);
          fb.op(OP_I32_REM_U);
          fb.setLocal(remainder);
          fb.getLocal(quotient);
          fb.i32Const(0xffff);
          fb.op(OP_I32_GT_U);
          fb.if_();
          fb.i32Const(1);
          fb.setLocal(overflow);
          fb.end();
        }
        if (skipCompute) {
          fb.end(); // closes INT_MIN/-1 else; overflow path already set
        }
        // if overflow: N=1,Z=0,V=1,C=0 else store result and flags N=bit15(q),Z=(q&0xffff)==0,V=0,C=0
        fb.getLocal(overflow);
        fb.if_();
        this.setFlag(0x8, () => fb.i32Const(1));
        this.setFlag(0x4, () => fb.i32Const(0));
        this.setFlag(0x2, () => fb.i32Const(1));
        this.setFlag(0x1, () => fb.i32Const(0));
        fb.else_();
        fb.getLocal(remainder);
        fb.i32Const(0xffff);
        fb.op(OP_I32_AND);
        fb.i32Const(16);
        fb.op(OP_I32_SHL);
        fb.getLocal(quotient);
        fb.i32Const(0xffff);
        fb.op(OP_I32_AND);
        fb.op(OP_I32_OR);
        fb.setLocal(result);
        fb.getLocal(result);
        fb.setGlobal(this.dGlobal(inst.dstReg));
        this.setFlag(0x2, () => fb.i32Const(0));
        this.setFlag(0x1, () => fb.i32Const(0));
        this.setFlag(0x8, () => {
          fb.getLocal(quotient);
          fb.i32Const(15);
          fb.op(OP_I32_SHR_U);
          fb.i32Const(1);
          fb.op(OP_I32_AND);
        });
        this.setFlag(0x4, () => {
          fb.getLocal(quotient);
          fb.i32Const(0xffff);
          fb.op(OP_I32_AND);
          fb.op(OP_I32_EQZ);
        });
        fb.end();
        // cycles += EA + (DIVS: UseDivsCycles; DIVU: overflow ? 10 : UseDivuCycles)
        fb.getGlobal(G_CYCLES);
        fb.i32Const(this.eaTimeCycles(inst.src, 2));
        fb.op(OP_I32_ADD);
        if (inst.signed) {
          fb.getLocal(dividend);
          fb.getLocal(divisor);
          fb.call(FN_DIVS_CYCLES);
        } else {
          const divCycles = this.local();
          fb.getLocal(overflow);
          fb.if_();
          fb.i32Const(10);
          fb.setLocal(divCycles);
          fb.else_();
          fb.getLocal(dividend);
          fb.getLocal(divisor);
          fb.call(FN_DIVU_CYCLES);
          fb.setLocal(divCycles);
          fb.end();
          fb.getLocal(divCycles);
        }
        fb.op(OP_I32_ADD);
        fb.setGlobal(G_CYCLES);
        return;
      }
      case "shift": {
        const typeCode = inst.type === "as" ? 0 : inst.type === "ls" ? 1 : inst.type === "rox" ? 2 : 3;
        const left = inst.direction === "left" ? 1 : 0;
        if (inst.memory) {
          const res = this.resolveEa(inst.dst, 2);
          const value = this.emitReadResolved(res, 2);
          const result = this.local();
          // call shiftValue(type, left, value, bits, count)
          fb.i32Const(typeCode);
          fb.i32Const(left);
          fb.getLocal(value);
          fb.i32Const(16);
          fb.i32Const(1);
          fb.call(FN_SHIFT);
          fb.setLocal(result);
          this.emitWriteResolved(res, 2, result);
          this.addCycles(inst.cycles);
        } else {
          if (inst.dst.kind !== "dreg") throw new Error("Register shift requires Dn");
          const reg = inst.dst.register;
          const count = this.local();
          if (inst.countKind === "register") {
            fb.getGlobal(this.dGlobal(inst.countReg ?? 0));
            fb.i32Const(63);
            fb.op(OP_I32_AND);
            fb.setLocal(count);
          } else {
            fb.i32Const(inst.count);
            fb.setLocal(count);
          }
          const result = this.local();
          fb.i32Const(typeCode);
          fb.i32Const(left);
          fb.getGlobal(this.dGlobal(reg));
          fb.i32Const(bits);
          fb.getLocal(count);
          fb.call(FN_SHIFT);
          fb.setLocal(result);
          this.emitWritePartialD(reg, size, result);
          // cycles += (size===4 ? 8 : 6) + 2 * count
          fb.getGlobal(G_CYCLES);
          fb.i32Const(size === 4 ? 8 : 6);
          fb.getLocal(count);
          fb.i32Const(2);
          fb.op(OP_I32_MUL);
          fb.op(OP_I32_ADD);
          fb.op(OP_I32_ADD);
          fb.setGlobal(G_CYCLES);
          if (inst.countKind === "register") {
            // SKIP_BUS_REFRESH() в GPGX — только при ненулевом счётчике
            fb.getLocal(count);
            fb.op(OP_I32_EQZ);
            fb.if_();
            fb.else_();
            this.emitSkipBusRefresh();
            fb.end();
          }
        }
        return;
      }
      case "bit": {
        const res = this.resolveEa(inst.dst, 1);
        const bitNumber = this.local();
        if (inst.dynamic) {
          fb.getGlobal(this.dGlobal(inst.bitReg ?? 0));
          fb.setLocal(bitNumber);
        } else {
          fb.i32Const(inst.bit ?? 0);
          fb.setLocal(bitNumber);
        }
        const bit = this.local();
        let dBitLocal: number | null = null;
        if (res.kind === "d") {
          fb.getLocal(bitNumber);
          fb.i32Const(31);
          fb.op(OP_I32_AND);
          fb.setLocal(bit);
          dBitLocal = bit;
          const value = this.local();
          fb.getGlobal(this.dGlobal(res.reg));
          fb.setLocal(value);
          this.setFlag(0x4, () => {
            fb.getLocal(value);
            fb.getLocal(bit);
            fb.op(OP_I32_SHR_U);
            fb.i32Const(1);
            fb.op(OP_I32_AND);
            fb.op(OP_I32_EQZ);
          });
          if (inst.operation !== "btst") {
            fb.getLocal(value);
            fb.i32Const(1);
            fb.getLocal(bit);
            fb.op(OP_I32_SHL);
            if (inst.operation === "bchg") fb.op(OP_I32_XOR);
            else if (inst.operation === "bset") fb.op(OP_I32_OR);
            else {
              // bclr: value & ~(1 << bit)
              // Stack has: value, (1<<bit). Build ~(1<<bit): need intermediate.
            }
            if (inst.operation === "bclr") {
              // уже положены value и mask; заменяем на value & ~mask
              fb.i32Const(-1);
              fb.op(OP_I32_XOR);
              fb.op(OP_I32_AND);
            }
            fb.setGlobal(this.dGlobal(res.reg));
          }
        } else {
          fb.getLocal(bitNumber);
          fb.i32Const(7);
          fb.op(OP_I32_AND);
          fb.setLocal(bit);
          const value = this.emitReadResolved(res, 1);
          this.setFlag(0x4, () => {
            fb.getLocal(value);
            fb.getLocal(bit);
            fb.op(OP_I32_SHR_U);
            fb.i32Const(1);
            fb.op(OP_I32_AND);
            fb.op(OP_I32_EQZ);
          });
          if (inst.operation !== "btst") {
            const result = this.local();
            fb.getLocal(value);
            fb.i32Const(1);
            fb.getLocal(bit);
            fb.op(OP_I32_SHL);
            if (inst.operation === "bchg") fb.op(OP_I32_XOR);
            else if (inst.operation === "bset") fb.op(OP_I32_OR);
            else {
              fb.i32Const(-1);
              fb.op(OP_I32_XOR);
              fb.op(OP_I32_AND);
            }
            fb.setLocal(result);
            this.emitWriteResolved(res, 1, result);
          }
        }
        this.addCycles(inst.cycles);
        if (dBitLocal !== null && inst.operation !== "btst") {
          // GPGX: +2 такта для битов 16..31 у Dn-назначения (bchg/bclr/bset)
          fb.getLocal(dBitLocal);
          fb.i32Const(16);
          fb.op(OP_I32_GE_S);
          fb.if_();
          this.addCycles(2);
          fb.end();
        }
        return;
      }
      case "moveToCcr": {
        const value = this.emitEaRead(inst.src, 2);
        fb.getGlobal(G_SR);
        fb.i32Const(~0x1f | 0);
        fb.op(OP_I32_AND);
        fb.getLocal(value);
        fb.i32Const(0x1f);
        fb.op(OP_I32_AND);
        fb.op(OP_I32_OR);
        fb.setGlobal(G_SR);
        this.addCycles(inst.cycles);
        return;
      }
      case "moveToSr": {
        const value = this.emitEaRead(inst.src, 2);
        this.emitWriteSr(value);
        this.addCycles(inst.cycles);
        return;
      }
      case "moveFromSr": {
        const res = this.resolveEa(inst.dst, 2);
        const value = this.local();
        fb.getGlobal(G_SR);
        fb.i32Const(0xffff);
        fb.op(OP_I32_AND);
        fb.setLocal(value);
        this.emitWriteResolved(res, 2, value);
        this.addCycles(inst.cycles);
        return;
      }
      case "moveUsp": {
        if (inst.direction === "toUsp") {
          fb.getGlobal(this.aGlobal(inst.areg));
          fb.setGlobal(G_USP);
        } else {
          fb.getGlobal(G_USP);
          fb.setGlobal(this.aGlobal(inst.areg));
        }
        this.addCycles(inst.cycles);
        return;
      }
      case "logicToStatus": {
        const op = inst.operation === "and" ? OP_I32_AND : inst.operation === "or" ? OP_I32_OR : OP_I32_XOR;
        if (inst.target === "ccr") {
          fb.getGlobal(G_SR);
          fb.i32Const(~0x1f | 0);
          fb.op(OP_I32_AND);
          fb.getGlobal(G_SR);
          fb.i32Const(0xff);
          fb.op(OP_I32_AND);
          fb.i32Const(inst.immediate & 0xff);
          fb.op(op);
          fb.i32Const(0x1f);
          fb.op(OP_I32_AND);
          fb.op(OP_I32_OR);
          fb.setGlobal(G_SR);
        } else {
          const result = this.local();
          fb.getGlobal(G_SR);
          fb.i32Const(inst.immediate);
          fb.op(op);
          fb.i32Const(0xffff);
          fb.op(OP_I32_AND);
          fb.setLocal(result);
          this.emitWriteSr(result);
        }
        this.addCycles(inst.cycles);
        return;
      }
      case "exg": {
        const tmp = this.local();
        if (inst.mode === "dd") {
          fb.getGlobal(this.dGlobal(inst.rx));
          fb.setLocal(tmp);
          fb.getGlobal(this.dGlobal(inst.ry));
          fb.setGlobal(this.dGlobal(inst.rx));
          fb.getLocal(tmp);
          fb.setGlobal(this.dGlobal(inst.ry));
        } else if (inst.mode === "aa") {
          fb.getGlobal(this.aGlobal(inst.rx));
          fb.setLocal(tmp);
          fb.getGlobal(this.aGlobal(inst.ry));
          fb.setGlobal(this.aGlobal(inst.rx));
          fb.getLocal(tmp);
          fb.setGlobal(this.aGlobal(inst.ry));
        } else {
          fb.getGlobal(this.dGlobal(inst.rx));
          fb.setLocal(tmp);
          fb.getGlobal(this.aGlobal(inst.ry));
          fb.setGlobal(this.dGlobal(inst.rx));
          fb.getLocal(tmp);
          fb.setGlobal(this.aGlobal(inst.ry));
        }
        this.addCycles(inst.cycles);
        return;
      }
      case "link": {
        const old = this.local();
        const addr = this.local();
        fb.getGlobal(this.aGlobal(inst.areg));
        fb.setLocal(old);
        fb.getGlobal(this.aGlobal(7));
        fb.i32Const(4);
        fb.op(OP_I32_SUB);
        fb.setGlobal(this.aGlobal(7));
        fb.getGlobal(this.aGlobal(7));
        fb.setLocal(addr);
        this.emitWriteMem(addr, old, 4);
        fb.getGlobal(this.aGlobal(7));
        fb.setGlobal(this.aGlobal(inst.areg));
        fb.getGlobal(this.aGlobal(7));
        fb.i32Const(inst.displacement);
        fb.op(OP_I32_ADD);
        fb.setGlobal(this.aGlobal(7));
        this.addCycles(inst.cycles);
        return;
      }
      case "unlk": {
        const value = this.local();
        const addr = this.local();
        fb.getGlobal(this.aGlobal(inst.areg));
        fb.setGlobal(this.aGlobal(7));
        fb.getGlobal(this.aGlobal(7));
        fb.setLocal(addr);
        this.emitReadMem(addr, 4, value);
        fb.getGlobal(this.aGlobal(7));
        fb.i32Const(4);
        fb.op(OP_I32_ADD);
        fb.setGlobal(this.aGlobal(7));
        fb.getLocal(value);
        fb.setGlobal(this.aGlobal(inst.areg));
        this.addCycles(inst.cycles);
        return;
      }
      case "movem": {
        const mask = inst.mask & 0xffff;
        if (inst.direction === "toMemory") {
          if (inst.ea.kind === "predec") {
            const an = inst.ea.register;
            const oldAan = this.local();
            fb.getGlobal(this.aGlobal(an));
            fb.setLocal(oldAan);
            for (let i = 0; i < 16; i++) {
              if ((mask & (1 << i)) === 0) continue;
              const targetReg = i < 8 ? 7 - i : 15 - i;
              const value = this.local();
              if (i < 8) {
                if (targetReg === an) fb.getLocal(oldAan);
                else fb.getGlobal(this.aGlobal(targetReg));
              } else {
                fb.getGlobal(this.dGlobal(targetReg));
              }
              fb.setLocal(value);
              fb.getGlobal(this.aGlobal(an));
              fb.i32Const(size);
              fb.op(OP_I32_SUB);
              fb.setGlobal(this.aGlobal(an));
              const addr = this.local();
              fb.getGlobal(this.aGlobal(an));
              fb.setLocal(addr);
              this.emitWriteMem(addr, value, size);
            }
          } else {
            const addr = this.emitAddr(inst.ea, size);
            for (let i = 0; i < 16; i++) {
              if ((mask & (1 << i)) === 0) continue;
              const value = this.local();
              if (i < 8) fb.getGlobal(this.dGlobal(i));
              else fb.getGlobal(this.aGlobal(i - 8));
              fb.setLocal(value);
              this.emitWriteMem(addr, value, size);
              fb.getLocal(addr);
              fb.i32Const(size);
              fb.op(OP_I32_ADD);
              fb.setLocal(addr);
            }
          }
        } else {
          const postinc = inst.ea.kind === "postinc";
          let addr: number;
          if (postinc) {
            if (inst.ea.kind !== "postinc") throw new Error("unreachable");
            addr = this.local();
            fb.getGlobal(this.aGlobal(inst.ea.register));
            fb.setLocal(addr);
          } else {
            addr = this.emitAddr(inst.ea, size);
          }
          for (let i = 0; i < 16; i++) {
            if ((mask & (1 << i)) === 0) continue;
            const raw = this.local();
            this.emitReadMem(addr, size, raw);
            if (size === 2) {
              fb.getLocal(raw);
              fb.i32Const(16);
              fb.op(OP_I32_SHL);
              fb.i32Const(16);
              fb.op(OP_I32_SHR_S);
            } else {
              fb.getLocal(raw);
            }
            fb.setGlobal(i < 8 ? this.dGlobal(i) : this.aGlobal(i - 8));
            fb.getLocal(addr);
            fb.i32Const(size);
            fb.op(OP_I32_ADD);
            fb.setLocal(addr);
          }
          if (postinc && inst.ea.kind === "postinc") {
            fb.getLocal(addr);
            fb.setGlobal(this.aGlobal(inst.ea.register));
          }
        }
        this.addCycles(inst.cycles);
        return;
      }
      case "movep": {
        const base = this.local();
        fb.getGlobal(this.aGlobal(inst.areg));
        fb.i32Const(inst.displacement);
        fb.op(OP_I32_ADD);
        fb.setLocal(base);
        const count = size === 4 ? 4 : 2;
        const value = this.local();
        if (inst.direction === "fromMemory") {
          fb.i32Const(0);
          fb.setLocal(value);
          for (let i = 0; i < count; i++) {
            const addr = this.local();
            const byte = this.local();
            fb.getLocal(base);
            fb.i32Const(i * 2);
            fb.op(OP_I32_ADD);
            fb.setLocal(addr);
            this.emitReadMem(addr, 1, byte);
            fb.getLocal(value);
            fb.i32Const(8);
            fb.op(OP_I32_SHL);
            fb.getLocal(byte);
            fb.op(OP_I32_OR);
            fb.setLocal(value);
          }
          if (size === 2) {
            this.emitWritePartialD(inst.dreg, 2, value);
          } else {
            fb.getLocal(value);
            fb.setGlobal(this.dGlobal(inst.dreg));
          }
        } else {
          fb.getGlobal(this.dGlobal(inst.dreg));
          fb.setLocal(value);
          for (let i = 0; i < count; i++) {
            const addr = this.local();
            const byte = this.local();
            fb.getLocal(base);
            fb.i32Const(i * 2);
            fb.op(OP_I32_ADD);
            fb.setLocal(addr);
            fb.getLocal(value);
            const shift = (count - 1 - i) * 8;
            if (shift !== 0) {
              fb.i32Const(shift);
              fb.op(OP_I32_SHR_U);
            }
            fb.i32Const(0xff);
            fb.op(OP_I32_AND);
            fb.setLocal(byte);
            this.emitWriteMem(addr, byte, 1);
          }
        }
        this.addCycles(inst.cycles);
        return;
      }
      case "chk": {
        const raw = this.emitEaRead(inst.src, 2);
        const bound = this.local();
        const value = this.local();
        fb.getLocal(raw);
        fb.i32Const(0xffff);
        fb.op(OP_I32_AND);
        fb.i32Const(16);
        fb.op(OP_I32_SHL);
        fb.i32Const(16);
        fb.op(OP_I32_SHR_S);
        fb.setLocal(bound);
        fb.getGlobal(this.dGlobal(inst.register));
        fb.i32Const(0xffff);
        fb.op(OP_I32_AND);
        fb.i32Const(16);
        fb.op(OP_I32_SHL);
        fb.i32Const(16);
        fb.op(OP_I32_SHR_S);
        fb.setLocal(value);
        this.setFlag(0x4, () => {
          fb.getLocal(value);
          fb.op(OP_I32_EQZ);
        });
        this.setFlag(0x2, () => fb.i32Const(0));
        this.setFlag(0x1, () => fb.i32Const(0));
        this.setFlag(0x8, () => {
          fb.getLocal(value);
          fb.i32Const(0);
          fb.op(OP_I32_LT_S);
        });
        fb.getLocal(value);
        fb.i32Const(0);
        fb.op(OP_I32_LT_S);
        fb.getLocal(value);
        fb.getLocal(bound);
        fb.op(OP_I32_GT_S);
        fb.op(OP_I32_OR);
        fb.if_();
        this.addCycles(inst.cycles);
        // CHK out-of-range: GPGX добавляет 2 (src<0) + 38 (trap) к базе EA (вместо +10)
        fb.getLocal(value);
        fb.i32Const(0);
        fb.op(OP_I32_LT_S);
        fb.if_();
        this.addCycles(30);
        fb.else_();
        this.addCycles(28);
        fb.end();
        this.emitHalt(STOP_TRAP);
        fb.end();
        this.addCycles(inst.cycles);
        return;
      }
      case "branch": {
        if (inst.condition === 0) {
          fb.i32Const(inst.target | 0);
          fb.setGlobal(G_PC);
          this.addCycles(10);
        } else if (inst.condition === 1) {
          const addr = this.local();
          const value = this.local();
          fb.getGlobal(this.aGlobal(7));
          fb.i32Const(4);
          fb.op(OP_I32_SUB);
          fb.setGlobal(this.aGlobal(7));
          fb.getGlobal(this.aGlobal(7));
          fb.setLocal(addr);
          fb.getGlobal(G_PC);
          fb.setLocal(value);
          this.emitWriteMem(addr, value, 4);
          fb.i32Const(inst.target | 0);
          fb.setGlobal(G_PC);
          this.addCycles(18);
        } else {
          fb.i32Const(inst.condition);
          fb.call(FN_COND);
          fb.if_();
          fb.i32Const(inst.target | 0);
          fb.setGlobal(G_PC);
          this.addCycles(10);
          fb.else_();
          this.addCycles(inst.width === "w" ? 12 : 8);
          fb.end();
        }
        return;
      }
      case "dbcc": {
        fb.i32Const(inst.condition);
        fb.call(FN_COND);
        fb.op(OP_I32_EQZ);
        fb.if_();
        const low = this.local();
        fb.getGlobal(this.dGlobal(inst.register));
        fb.i32Const(0xffff);
        fb.op(OP_I32_AND);
        fb.i32Const(1);
        fb.op(OP_I32_SUB);
        fb.i32Const(0xffff);
        fb.op(OP_I32_AND);
        fb.setLocal(low);
        fb.getGlobal(this.dGlobal(inst.register));
        fb.i32Const(-65536);
        fb.op(OP_I32_AND);
        fb.getLocal(low);
        fb.op(OP_I32_OR);
        fb.setGlobal(this.dGlobal(inst.register));
        fb.getLocal(low);
        fb.i32Const(0xffff);
        fb.op(OP_I32_EQ);
        fb.if_();
        this.addCycles(14);
        fb.else_();
        fb.i32Const(inst.target | 0);
        fb.setGlobal(G_PC);
        this.addCycles(10);
        fb.end();
        fb.else_();
        this.addCycles(12);
        fb.end();
        return;
      }
      case "scc": {
        const res = this.resolveEa(inst.dst, 1);
        const value = this.local();
        const cond = this.local();
        fb.i32Const(inst.condition);
        fb.call(FN_COND);
        fb.setLocal(cond);
        fb.getLocal(cond);
        fb.if_();
        fb.i32Const(0xff);
        fb.setLocal(value);
        fb.else_();
        fb.i32Const(0);
        fb.setLocal(value);
        fb.end();
        this.emitWriteResolved(res, 1, value);
        this.addCycles(inst.cycles);
        if (inst.dst.kind === "dreg") {
          // GPGX: Scc Dn при истинном условии +2 такта
          fb.getLocal(cond);
          fb.if_();
          this.addCycles(2);
          fb.end();
        }
        return;
      }
      case "jump": {
        const target = this.emitAddr(inst.target, 4);
        const check = this.indirectChecks.get(inst.address);
        if (check) this.emitIndirectCheck(target, check);
        if (inst.isCall) {
          const addr = this.local();
          const value = this.local();
          fb.getGlobal(this.aGlobal(7));
          fb.i32Const(4);
          fb.op(OP_I32_SUB);
          fb.setGlobal(this.aGlobal(7));
          fb.getGlobal(this.aGlobal(7));
          fb.setLocal(addr);
          fb.getGlobal(G_PC);
          fb.setLocal(value);
          this.emitWriteMem(addr, value, 4);
        }
        fb.getLocal(target);
        fb.setGlobal(G_PC);
        this.addCycles(inst.cycles);
        return;
      }
      case "lea": {
        const addr = this.emitAddr(inst.src, 4);
        fb.getLocal(addr);
        fb.setGlobal(this.aGlobal(inst.areg));
        this.addCycles(inst.cycles);
        return;
      }
      case "pea": {
        const addr = this.emitAddr(inst.src, 4);
        fb.getGlobal(this.aGlobal(7));
        fb.i32Const(4);
        fb.op(OP_I32_SUB);
        fb.setGlobal(this.aGlobal(7));
        const sp = this.local();
        fb.getGlobal(this.aGlobal(7));
        fb.setLocal(sp);
        this.emitWriteMem(sp, addr, 4);
        this.addCycles(inst.cycles);
        return;
      }
      case "rts": {
        const addr = this.local();
        const value = this.local();
        fb.getGlobal(this.aGlobal(7));
        fb.setLocal(addr);
        this.emitReadMem(addr, 4, value);
        fb.getGlobal(this.aGlobal(7));
        fb.i32Const(4);
        fb.op(OP_I32_ADD);
        fb.setGlobal(this.aGlobal(7));
        fb.getLocal(value);
        fb.setGlobal(G_PC);
        this.addCycles(16);
        fb.getLocal(value);
        fb.op(OP_I32_EQZ);
        fb.if_();
        this.emitHalt(STOP_RETURNED);
        fb.end();
        return;
      }
      case "rte": {
        const addr1 = this.local();
        const srValue = this.local();
        const addr2 = this.local();
        const pcValue = this.local();
        fb.getGlobal(this.aGlobal(7));
        fb.setLocal(addr1);
        this.emitReadMem(addr1, 2, srValue);
        fb.getGlobal(this.aGlobal(7));
        fb.i32Const(2);
        fb.op(OP_I32_ADD);
        fb.setGlobal(this.aGlobal(7));
        fb.getGlobal(this.aGlobal(7));
        fb.setLocal(addr2);
        this.emitReadMem(addr2, 4, pcValue);
        fb.getGlobal(this.aGlobal(7));
        fb.i32Const(4);
        fb.op(OP_I32_ADD);
        fb.setGlobal(this.aGlobal(7));
        this.emitWriteSr(srValue);
        fb.getLocal(pcValue);
        fb.setGlobal(G_PC);
        this.addCycles(20);
        return;
      }
      case "rtr": {
        const addr1 = this.local();
        const ccrValue = this.local();
        const addr2 = this.local();
        const pcValue = this.local();
        fb.getGlobal(this.aGlobal(7));
        fb.setLocal(addr1);
        this.emitReadMem(addr1, 2, ccrValue);
        fb.getGlobal(this.aGlobal(7));
        fb.i32Const(2);
        fb.op(OP_I32_ADD);
        fb.setGlobal(this.aGlobal(7));
        fb.getGlobal(G_SR);
        fb.i32Const(~0x1f | 0);
        fb.op(OP_I32_AND);
        fb.getLocal(ccrValue);
        fb.i32Const(0x1f);
        fb.op(OP_I32_AND);
        fb.op(OP_I32_OR);
        fb.setGlobal(G_SR);
        fb.getGlobal(this.aGlobal(7));
        fb.setLocal(addr2);
        this.emitReadMem(addr2, 4, pcValue);
        fb.getGlobal(this.aGlobal(7));
        fb.i32Const(4);
        fb.op(OP_I32_ADD);
        fb.setGlobal(this.aGlobal(7));
        fb.getLocal(pcValue);
        fb.setGlobal(G_PC);
        this.addCycles(20);
        return;
      }
      case "nop":
        this.addCycles(4);
        return;
      case "reset":
        this.addCycles(132);
        return;
      case "stop": {
        const immediate = this.local();
        fb.i32Const(inst.immediate & 0xffff);
        fb.setLocal(immediate);
        this.emitWriteSr(immediate);
        this.addCycles(4);
        this.emitHalt(STOP_STOP);
        return;
      }
      case "trapv": {
        fb.getGlobal(G_SR);
        fb.i32Const(2);
        fb.op(OP_I32_AND);
        fb.if_();
        this.addCycles(34);
        this.emitHalt(STOP_TRAP);
        fb.end();
        this.addCycles(4);
        return;
      }
      case "trap": {
        this.addCycles(inst.cycles);
        this.emitHalt(STOP_TRAP);
        return;
      }
      case "illegal": {
        this.addCycles(inst.cycles);
        this.emitHalt(STOP_ILLEGAL);
        return;
      }
      case "exception": {
        this.addCycles(inst.cycles);
        this.emitHalt(inst.reason === "line-a" ? STOP_LINE_A : STOP_LINE_F);
        return;
      }
      case "unsupported": {
        this.emitHalt(STOP_UNSUPPORTED);
        return;
      }
    }
  }
}

type WasmResolvedEa =
  | { kind: "d"; reg: number }
  | { kind: "a"; reg: number }
  | { kind: "imm"; value: number }
  | { kind: "mem"; addr: number };

// ---------------------------------------------------------------------------
// Встроенные функции-хелперы модуля
// ---------------------------------------------------------------------------

function emitOperatorCondition(fb: WFunc, kind: "eq" | "ne" | "lt" | "ge"): void {
  void fb;
  void kind;
}

function buildCondFunction(): WFunc {
  const fb = new WFunc(1); // local 0 = cc
  // if cc == 0 return 1; if cc == 1 return 0; ...
  const emitIfEq = (value: number, body: () => void) => {
    fb.getLocal(0);
    fb.i32Const(value);
    fb.op(OP_I32_EQ);
    fb.if_();
    body();
    fb.end();
  };
  emitIfEq(0, () => {
    fb.i32Const(1);
    fb.ret();
  });
  emitIfEq(1, () => {
    fb.i32Const(0);
    fb.ret();
  });
  // helpers for flags
  const flagTestZero = (mask: number, negative: boolean) => {
    fb.getGlobal(G_SR);
    fb.i32Const(mask);
    fb.op(OP_I32_AND);
    if (!negative) fb.op(OP_I32_EQZ);
    else {
      fb.op(OP_I32_EQZ);
      fb.op(OP_I32_EQZ);
    }
  };
  const emitValue = (cc: number, emitter: () => void) => {
    emitIfEq(cc, () => {
      emitter();
      fb.ret();
    });
  };
  emitValue(2, () => {
    flagTestZero(0x5, false); // (C|Z)==0
  });
  emitValue(3, () => {
    flagTestZero(0x5, true);
  });
  emitValue(4, () => {
    flagTestZero(0x1, false);
  });
  emitValue(5, () => {
    flagTestZero(0x1, true);
  });
  emitValue(6, () => {
    flagTestZero(0x4, false);
  });
  emitValue(7, () => {
    flagTestZero(0x4, true);
  });
  emitValue(8, () => {
    flagTestZero(0x2, false);
  });
  emitValue(9, () => {
    flagTestZero(0x2, true);
  });
  emitValue(10, () => {
    flagTestZero(0x8, false);
  });
  emitValue(11, () => {
    flagTestZero(0x8, true);
  });
  // N == V: ((sr >> 3) ^ (sr >> 1)) & 1 == 0
  const emitNvDiff = () => {
    fb.getGlobal(G_SR);
    fb.i32Const(3);
    fb.op(OP_I32_SHR_U);
    fb.getGlobal(G_SR);
    fb.i32Const(1);
    fb.op(OP_I32_SHR_U);
    fb.op(OP_I32_XOR);
    fb.i32Const(1);
    fb.op(OP_I32_AND);
  };
  emitValue(12, () => {
    emitNvDiff();
    fb.op(OP_I32_EQZ);
  });
  emitValue(13, () => {
    emitNvDiff();
  });
  emitValue(14, () => {
    emitNvDiff();
    fb.op(OP_I32_EQZ);
    flagTestZero(0x4, false);
    fb.op(OP_I32_AND);
  });
  // le: Z==1 || N!=V
  emitIfEq(15, () => {
    emitNvDiff();
    fb.op(OP_I32_EQZ);
    fb.op(OP_I32_EQZ); // N!=V
    flagTestZero(0x4, true);
    fb.op(OP_I32_OR);
    fb.ret();
  });
  fb.i32Const(0);
  fb.ret();
  return fb;
}

function buildMaskFunction(): WFunc {
  const fb = new WFunc(1); // bits
  fb.getLocal(0);
  fb.i32Const(32);
  fb.op(OP_I32_EQ);
  fb.if_();
  fb.i32Const(-1);
  fb.ret();
  fb.end();
  fb.i32Const(1);
  fb.getLocal(0);
  fb.op(OP_I32_SHL);
  fb.i32Const(1);
  fb.op(OP_I32_SUB);
  fb.ret();
  return fb;
}

function buildLogicFlagsFunction(): WFunc {
  const fb = new WFunc(2); // value, bits
  const maskv = fb.alloc();
  const masked = fb.alloc();
  const signMask = fb.alloc();
  fb.getLocal(1);
  fb.call(FN_MASK);
  fb.setLocal(maskv);
  fb.getLocal(0);
  fb.getLocal(maskv);
  fb.op(OP_I32_AND);
  fb.setLocal(masked);
  // clear N,V,Z,C (0xfffffff0) keep X
  fb.getGlobal(G_SR);
  fb.i32Const(0xfffffff0 | 0);
  fb.op(OP_I32_AND);
  fb.setGlobal(G_SR);
  // signMask = 1 << ((bits - 1) & 31)
  fb.i32Const(1);
  fb.getLocal(1);
  fb.i32Const(1);
  fb.op(OP_I32_SUB);
  fb.op(OP_I32_SHL);
  fb.setLocal(signMask);
  // Z if masked == 0
  fb.getLocal(masked);
  fb.op(OP_I32_EQZ);
  fb.if_();
  fb.getGlobal(G_SR);
  fb.i32Const(4);
  fb.op(OP_I32_OR);
  fb.setGlobal(G_SR);
  fb.end();
  // N if masked & signMask
  fb.getLocal(masked);
  fb.getLocal(signMask);
  fb.op(OP_I32_AND);
  fb.if_();
  fb.getGlobal(G_SR);
  fb.i32Const(8);
  fb.op(OP_I32_OR);
  fb.setGlobal(G_SR);
  fb.end();
  fb.getLocal(masked);
  fb.ret();
  return fb;
}

function buildAddFlagsFunction(): WFunc {
  const fb = new WFunc(5); // dst, src, bits, carryIn, preserveZ
  const maskv = fb.alloc();
  const a = fb.alloc();
  const b = fb.alloc();
  const carry = fb.alloc();
  const result = fb.alloc();
  const carryOut = fb.alloc();
  const oldZ = fb.alloc();
  const signMask = fb.alloc();
  const sum = fb.alloc();
  const c1 = fb.alloc();
  fb.getLocal(2);
  fb.call(FN_MASK);
  fb.setLocal(maskv);
  fb.getLocal(0);
  fb.getLocal(maskv);
  fb.op(OP_I32_AND);
  fb.setLocal(a);
  fb.getLocal(1);
  fb.getLocal(maskv);
  fb.op(OP_I32_AND);
  fb.setLocal(b);
  fb.getLocal(3);
  fb.i32Const(1);
  fb.op(OP_I32_AND);
  fb.setLocal(carry);
  // result = (a + b + carry) & mask
  fb.getLocal(a);
  fb.getLocal(b);
  fb.op(OP_I32_ADD);
  fb.getLocal(carry);
  fb.op(OP_I32_ADD);
  fb.getLocal(maskv);
  fb.op(OP_I32_AND);
  fb.setLocal(result);
  // signMask
  fb.i32Const(1);
  fb.getLocal(2);
  fb.i32Const(1);
  fb.op(OP_I32_SUB);
  fb.op(OP_I32_SHL);
  fb.setLocal(signMask);
  // oldZ
  fb.getGlobal(G_SR);
  fb.i32Const(4);
  fb.op(OP_I32_AND);
  fb.setLocal(oldZ);
  // carryOut
  fb.getLocal(2);
  fb.i32Const(32);
  fb.op(OP_I32_EQ);
  fb.if_();
  // sum1 = a + b; c1 = sum1 <u a; sum2 = sum1 + carry; c2 = sum2 <u sum1
  fb.getLocal(a);
  fb.getLocal(b);
  fb.op(OP_I32_ADD);
  fb.setLocal(sum);
  fb.getLocal(sum);
  fb.getLocal(a);
  fb.op(OP_I32_LT_U);
  fb.setLocal(c1);
  fb.getLocal(sum);
  fb.getLocal(carry);
  fb.op(OP_I32_ADD);
  fb.getLocal(sum);
  fb.op(OP_I32_LT_U);
  fb.getLocal(c1);
  fb.op(OP_I32_OR);
  fb.setLocal(carryOut);
  fb.else_();
  fb.getLocal(a);
  fb.getLocal(b);
  fb.op(OP_I32_ADD);
  fb.getLocal(carry);
  fb.op(OP_I32_ADD);
  fb.getLocal(maskv);
  fb.op(OP_I32_GT_U);
  fb.setLocal(carryOut);
  fb.end();
  // clear N,V,Z,C,X
  fb.getGlobal(G_SR);
  fb.i32Const(0xffffffe0 | 0);
  fb.op(OP_I32_AND);
  fb.setGlobal(G_SR);
  // N
  fb.getLocal(result);
  fb.getLocal(signMask);
  fb.op(OP_I32_AND);
  fb.if_();
  fb.getGlobal(G_SR);
  fb.i32Const(8);
  fb.op(OP_I32_OR);
  fb.setGlobal(G_SR);
  fb.end();
  // Z (preserve)
  fb.getLocal(result);
  fb.op(OP_I32_EQZ);
  fb.if_();
  // if preserveZ == 0 || oldZ != 0
  fb.getLocal(4);
  fb.op(OP_I32_EQZ);
  fb.getLocal(oldZ);
  fb.op(OP_I32_OR);
  fb.if_();
  fb.getGlobal(G_SR);
  fb.i32Const(4);
  fb.op(OP_I32_OR);
  fb.setGlobal(G_SR);
  fb.end();
  fb.end();
  // C + X = carryOut
  fb.getLocal(carryOut);
  fb.if_();
  fb.getGlobal(G_SR);
  fb.i32Const(1);
  fb.op(OP_I32_OR);
  fb.setGlobal(G_SR);
  fb.getGlobal(G_SR);
  fb.i32Const(16);
  fb.op(OP_I32_OR);
  fb.setGlobal(G_SR);
  fb.end();
  // V = (~(a ^ b) & (a ^ result) & signMask) != 0
  fb.getLocal(a);
  fb.getLocal(b);
  fb.op(OP_I32_XOR);
  fb.i32Const(-1);
  fb.op(OP_I32_XOR);
  fb.getLocal(a);
  fb.getLocal(result);
  fb.op(OP_I32_XOR);
  fb.op(OP_I32_AND);
  fb.getLocal(signMask);
  fb.op(OP_I32_AND);
  fb.if_();
  fb.getGlobal(G_SR);
  fb.i32Const(2);
  fb.op(OP_I32_OR);
  fb.setGlobal(G_SR);
  fb.end();
  fb.getLocal(result);
  fb.ret();
  return fb;
}

function buildSubFlagsFunction(): WFunc {
  const fb = new WFunc(6); // dst, src, bits, affectX, borrowIn, preserveZ
  const maskv = fb.alloc();
  const a = fb.alloc();
  const b = fb.alloc();
  const borrow = fb.alloc();
  const result = fb.alloc();
  const borrowOut = fb.alloc();
  const oldZ = fb.alloc();
  const signMask = fb.alloc();
  fb.getLocal(2);
  fb.call(FN_MASK);
  fb.setLocal(maskv);
  fb.getLocal(0);
  fb.getLocal(maskv);
  fb.op(OP_I32_AND);
  fb.setLocal(a);
  fb.getLocal(1);
  fb.getLocal(maskv);
  fb.op(OP_I32_AND);
  fb.setLocal(b);
  fb.getLocal(4);
  fb.i32Const(1);
  fb.op(OP_I32_AND);
  fb.setLocal(borrow);
  fb.getLocal(a);
  fb.getLocal(b);
  fb.op(OP_I32_SUB);
  fb.getLocal(borrow);
  fb.op(OP_I32_SUB);
  fb.getLocal(maskv);
  fb.op(OP_I32_AND);
  fb.setLocal(result);
  fb.i32Const(1);
  fb.getLocal(2);
  fb.i32Const(1);
  fb.op(OP_I32_SUB);
  fb.op(OP_I32_SHL);
  fb.setLocal(signMask);
  fb.getGlobal(G_SR);
  fb.i32Const(4);
  fb.op(OP_I32_AND);
  fb.setLocal(oldZ);
  // borrowOut = (a <u b) | (borrow != 0 && a ==u b)
  fb.getLocal(a);
  fb.getLocal(b);
  fb.op(OP_I32_LT_U);
  fb.getLocal(a);
  fb.getLocal(b);
  fb.op(OP_I32_EQ);
  fb.getLocal(borrow);
  fb.op(OP_I32_AND);
  fb.op(OP_I32_OR);
  fb.setLocal(borrowOut);
  // clear N,V,Z,C
  fb.getGlobal(G_SR);
  fb.i32Const(0xfffffff0 | 0);
  fb.op(OP_I32_AND);
  fb.setGlobal(G_SR);
  // if affectX clear X
  fb.getLocal(3);
  fb.if_();
  fb.getGlobal(G_SR);
  fb.i32Const(0xffffffef | 0);
  fb.op(OP_I32_AND);
  fb.setGlobal(G_SR);
  fb.end();
  // N
  fb.getLocal(result);
  fb.getLocal(signMask);
  fb.op(OP_I32_AND);
  fb.if_();
  fb.getGlobal(G_SR);
  fb.i32Const(8);
  fb.op(OP_I32_OR);
  fb.setGlobal(G_SR);
  fb.end();
  // Z preserve
  fb.getLocal(result);
  fb.op(OP_I32_EQZ);
  fb.if_();
  fb.getLocal(5);
  fb.op(OP_I32_EQZ);
  fb.getLocal(oldZ);
  fb.op(OP_I32_OR);
  fb.if_();
  fb.getGlobal(G_SR);
  fb.i32Const(4);
  fb.op(OP_I32_OR);
  fb.setGlobal(G_SR);
  fb.end();
  fb.end();
  // C = borrowOut
  fb.getLocal(borrowOut);
  fb.if_();
  fb.getGlobal(G_SR);
  fb.i32Const(1);
  fb.op(OP_I32_OR);
  fb.setGlobal(G_SR);
  fb.end();
  // X = borrowOut if affectX
  fb.getLocal(3);
  fb.if_();
  fb.getLocal(borrowOut);
  fb.if_();
  fb.getGlobal(G_SR);
  fb.i32Const(16);
  fb.op(OP_I32_OR);
  fb.setGlobal(G_SR);
  fb.end();
  fb.end();
  // V = ((a ^ b) & (a ^ result) & signMask) != 0
  fb.getLocal(a);
  fb.getLocal(b);
  fb.op(OP_I32_XOR);
  fb.getLocal(a);
  fb.getLocal(result);
  fb.op(OP_I32_XOR);
  fb.op(OP_I32_AND);
  fb.getLocal(signMask);
  fb.op(OP_I32_AND);
  fb.if_();
  fb.getGlobal(G_SR);
  fb.i32Const(2);
  fb.op(OP_I32_OR);
  fb.setGlobal(G_SR);
  fb.end();
  fb.getLocal(result);
  fb.ret();
  return fb;
}

function buildShiftFunction(): WFunc {
  const fb = new WFunc(5); // type, left, value, bits, count
  const maskv = fb.alloc(); // 5
  const v = fb.alloc(); // 6
  const x = fb.alloc(); // 7
  const carry = fb.alloc(); // 8
  const overflow = fb.alloc(); // 9
  const shifts = fb.alloc(); // 10
  const i = fb.alloc(); // 11
  const out = fb.alloc(); // 12
  const oldSign = fb.alloc(); // 13
  const newSign = fb.alloc(); // 14
  const signMask = fb.alloc(); // 15
  const t = fb.alloc(); // 16
  const shiftCount = fb.alloc(); // 17

  fb.getLocal(3);
  fb.call(FN_MASK);
  fb.setLocal(maskv);
  fb.getLocal(2);
  fb.getLocal(maskv);
  fb.op(OP_I32_AND);
  fb.setLocal(v);
  fb.getGlobal(G_SR);
  fb.i32Const(4);
  fb.op(OP_I32_SHR_U);
  fb.i32Const(1);
  fb.op(OP_I32_AND);
  fb.setLocal(x);
  fb.i32Const(0);
  fb.setLocal(carry);
  fb.i32Const(0);
  fb.setLocal(overflow);
  fb.getLocal(4);
  fb.i32Const(63);
  fb.op(OP_I32_AND);
  fb.setLocal(shifts);
  fb.i32Const(1);
  fb.getLocal(3);
  fb.i32Const(1);
  fb.op(OP_I32_SUB);
  fb.op(OP_I32_SHL);
  fb.setLocal(signMask);

  fb.getLocal(shifts);
  fb.op(OP_I32_EQZ);
  fb.if_();
  // clear V,C,N,Z (keep X)
  fb.getGlobal(G_SR);
  fb.i32Const(0xfffffff0 | 0);
  fb.op(OP_I32_AND);
  fb.setGlobal(G_SR);
  // C = type==2 && x!=0
  fb.getLocal(0);
  fb.i32Const(2);
  fb.op(OP_I32_EQ);
  fb.getLocal(x);
  fb.op(OP_I32_AND);
  fb.if_();
  fb.getGlobal(G_SR);
  fb.i32Const(1);
  fb.op(OP_I32_OR);
  fb.setGlobal(G_SR);
  fb.end();
  // N
  fb.getLocal(v);
  fb.getLocal(signMask);
  fb.op(OP_I32_AND);
  fb.if_();
  fb.getGlobal(G_SR);
  fb.i32Const(8);
  fb.op(OP_I32_OR);
  fb.setGlobal(G_SR);
  fb.end();
  // Z
  fb.getLocal(v);
  fb.op(OP_I32_EQZ);
  fb.if_();
  fb.getGlobal(G_SR);
  fb.i32Const(4);
  fb.op(OP_I32_OR);
  fb.setGlobal(G_SR);
  fb.end();
  fb.getLocal(v);
  fb.ret();
  fb.end();

  fb.i32Const(0);
  fb.setLocal(i);
  fb.loop();
  // i++
  fb.getLocal(i);
  fb.i32Const(1);
  fb.op(OP_I32_ADD);
  fb.setLocal(i);

  const emitIfType = (type: number, body: () => void) => {
    fb.getLocal(0);
    fb.i32Const(type);
    fb.op(OP_I32_EQ);
    fb.if_();
    body();
    fb.end();
  };
  emitIfType(0, () => {
    // AS
    fb.getLocal(1);
    fb.if_();
    // left
    fb.getLocal(v);
    fb.getLocal(3);
    fb.i32Const(1);
    fb.op(OP_I32_SUB);
    fb.op(OP_I32_SHR_U);
    fb.i32Const(1);
    fb.op(OP_I32_AND);
    fb.setLocal(oldSign);
    fb.getLocal(oldSign);
    fb.setLocal(out);
    fb.getLocal(v);
    fb.i32Const(1);
    fb.op(OP_I32_SHL);
    fb.getLocal(maskv);
    fb.op(OP_I32_AND);
    fb.setLocal(v);
    fb.getLocal(out);
    fb.setLocal(x);
    fb.getLocal(out);
    fb.setLocal(carry);
    fb.getLocal(v);
    fb.getLocal(3);
    fb.i32Const(1);
    fb.op(OP_I32_SUB);
    fb.op(OP_I32_SHR_U);
    fb.i32Const(1);
    fb.op(OP_I32_AND);
    fb.setLocal(newSign);
    fb.getLocal(oldSign);
    fb.getLocal(newSign);
    fb.op(OP_I32_NE);
    fb.if_();
    fb.i32Const(1);
    fb.setLocal(overflow);
    fb.end();
    fb.else_();
    // right
    fb.getLocal(v);
    fb.i32Const(1);
    fb.op(OP_I32_AND);
    fb.setLocal(out);
    // signExtend(v,bits) = (v << (32-bits)) >>s (32-bits)
    fb.i32Const(32);
    fb.getLocal(3);
    fb.op(OP_I32_SUB);
    fb.setLocal(shiftCount);
    fb.getLocal(v);
    fb.getLocal(shiftCount);
    fb.op(OP_I32_SHL);
    fb.getLocal(shiftCount);
    fb.op(OP_I32_SHR_S);
    fb.i32Const(1);
    fb.op(OP_I32_SHR_S);
    fb.getLocal(maskv);
    fb.op(OP_I32_AND);
    fb.setLocal(v);
    fb.getLocal(out);
    fb.setLocal(x);
    fb.getLocal(out);
    fb.setLocal(carry);
    fb.end();
  });
  emitIfType(1, () => {
    fb.getLocal(1);
    fb.if_();
    fb.getLocal(v);
    fb.getLocal(3);
    fb.i32Const(1);
    fb.op(OP_I32_SUB);
    fb.op(OP_I32_SHR_U);
    fb.i32Const(1);
    fb.op(OP_I32_AND);
    fb.setLocal(out);
    fb.getLocal(v);
    fb.i32Const(1);
    fb.op(OP_I32_SHL);
    fb.getLocal(maskv);
    fb.op(OP_I32_AND);
    fb.setLocal(v);
    fb.getLocal(out);
    fb.setLocal(x);
    fb.getLocal(out);
    fb.setLocal(carry);
    fb.else_();
    fb.getLocal(v);
    fb.i32Const(1);
    fb.op(OP_I32_AND);
    fb.setLocal(out);
    fb.getLocal(v);
    fb.i32Const(1);
    fb.op(OP_I32_SHR_U);
    fb.getLocal(maskv);
    fb.op(OP_I32_AND);
    fb.setLocal(v);
    fb.getLocal(out);
    fb.setLocal(x);
    fb.getLocal(out);
    fb.setLocal(carry);
    fb.end();
  });
  emitIfType(2, () => {
    fb.getLocal(1);
    fb.if_();
    fb.getLocal(v);
    fb.getLocal(3);
    fb.i32Const(1);
    fb.op(OP_I32_SUB);
    fb.op(OP_I32_SHR_U);
    fb.i32Const(1);
    fb.op(OP_I32_AND);
    fb.setLocal(out);
    fb.getLocal(v);
    fb.i32Const(1);
    fb.op(OP_I32_SHL);
    fb.getLocal(x);
    fb.i32Const(1);
    fb.op(OP_I32_AND);
    fb.op(OP_I32_OR);
    fb.getLocal(maskv);
    fb.op(OP_I32_AND);
    fb.setLocal(v);
    fb.getLocal(out);
    fb.setLocal(x);
    fb.getLocal(out);
    fb.setLocal(carry);
    fb.else_();
    fb.getLocal(v);
    fb.i32Const(1);
    fb.op(OP_I32_AND);
    fb.setLocal(out);
    fb.getLocal(v);
    fb.i32Const(1);
    fb.op(OP_I32_SHR_U);
    fb.getLocal(x);
    fb.i32Const(1);
    fb.op(OP_I32_AND);
    fb.getLocal(3);
    fb.i32Const(1);
    fb.op(OP_I32_SUB);
    fb.op(OP_I32_SHL);
    fb.op(OP_I32_OR);
    fb.getLocal(maskv);
    fb.op(OP_I32_AND);
    fb.setLocal(v);
    fb.getLocal(out);
    fb.setLocal(x);
    fb.getLocal(out);
    fb.setLocal(carry);
    fb.end();
  });
  // type 3 (RO) or anything else
  fb.getLocal(0);
  fb.i32Const(3);
  fb.op(OP_I32_EQ);
  fb.if_();
  fb.getLocal(1);
  fb.if_();
  fb.getLocal(v);
  fb.getLocal(3);
  fb.i32Const(1);
  fb.op(OP_I32_SUB);
  fb.op(OP_I32_SHR_U);
  fb.i32Const(1);
  fb.op(OP_I32_AND);
  fb.setLocal(out);
  fb.getLocal(v);
  fb.i32Const(1);
  fb.op(OP_I32_SHL);
  fb.getLocal(out);
  fb.op(OP_I32_OR);
  fb.getLocal(maskv);
  fb.op(OP_I32_AND);
  fb.setLocal(v);
  fb.getLocal(out);
  fb.setLocal(carry);
  fb.else_();
  fb.getLocal(v);
  fb.i32Const(1);
  fb.op(OP_I32_AND);
  fb.setLocal(out);
  fb.getLocal(v);
  fb.i32Const(1);
  fb.op(OP_I32_SHR_U);
  fb.getLocal(out);
  fb.getLocal(3);
  fb.i32Const(1);
  fb.op(OP_I32_SUB);
  fb.op(OP_I32_SHL);
  fb.op(OP_I32_OR);
  fb.getLocal(maskv);
  fb.op(OP_I32_AND);
  fb.setLocal(v);
  fb.getLocal(out);
  fb.setLocal(carry);
  fb.end();
  fb.end();

  // continue while i < shifts
  fb.getLocal(i);
  fb.getLocal(shifts);
  fb.op(OP_I32_LT_S);
  fb.brIf(0);
  fb.end(); // loop

  // final flags: clear N,V,Z,C; X conditionally
  fb.getGlobal(G_SR);
  fb.i32Const(0xfffffff0 | 0);
  fb.op(OP_I32_AND);
  fb.setGlobal(G_SR);
  fb.getLocal(carry);
  fb.if_();
  fb.getGlobal(G_SR);
  fb.i32Const(1);
  fb.op(OP_I32_OR);
  fb.setGlobal(G_SR);
  fb.end();
  fb.getLocal(0);
  fb.i32Const(0);
  fb.op(OP_I32_EQ);
  fb.getLocal(1);
  fb.op(OP_I32_AND);
  fb.getLocal(overflow);
  fb.op(OP_I32_AND);
  fb.if_();
  fb.getGlobal(G_SR);
  fb.i32Const(2);
  fb.op(OP_I32_OR);
  fb.setGlobal(G_SR);
  fb.end();
  // X if type != 3: set to x
  fb.getLocal(0);
  fb.i32Const(3);
  fb.op(OP_I32_NE);
  fb.if_();
  fb.getLocal(x);
  fb.if_();
  fb.getGlobal(G_SR);
  fb.i32Const(16);
  fb.op(OP_I32_OR);
  fb.setGlobal(G_SR);
  fb.else_();
  fb.getGlobal(G_SR);
  fb.i32Const(0xffffffef | 0);
  fb.op(OP_I32_AND);
  fb.setGlobal(G_SR);
  fb.end();
  fb.end();
  // N
  fb.getLocal(v);
  fb.getLocal(signMask);
  fb.op(OP_I32_AND);
  fb.if_();
  fb.getGlobal(G_SR);
  fb.i32Const(8);
  fb.op(OP_I32_OR);
  fb.setGlobal(G_SR);
  fb.end();
  // Z
  fb.getLocal(v);
  fb.op(OP_I32_EQZ);
  fb.if_();
  fb.getGlobal(G_SR);
  fb.i32Const(4);
  fb.op(OP_I32_OR);
  fb.setGlobal(G_SR);
  fb.end();
  fb.getLocal(v);
  fb.ret();
  void t;
  return fb;
}

function buildBcdSubFunction(): WFunc {
  const fb = new WFunc(3); // dst, src, x
  const res = fb.alloc(); // 3
  const corf = fb.alloc(); // 4
  const vMid = fb.alloc(); // 5
  const carry = fb.alloc(); // 6
  const result = fb.alloc(); // 7
  const oldZ = fb.alloc(); // 8
  // res = (dst&0xf) - (src&0xf) - (x&1)
  fb.getLocal(0);
  fb.i32Const(0xf);
  fb.op(OP_I32_AND);
  fb.getLocal(1);
  fb.i32Const(0xf);
  fb.op(OP_I32_AND);
  fb.op(OP_I32_SUB);
  fb.getLocal(2);
  fb.i32Const(1);
  fb.op(OP_I32_AND);
  fb.op(OP_I32_SUB);
  fb.setLocal(res);
  fb.i32Const(0);
  fb.setLocal(corf);
  fb.getLocal(res);
  fb.i32Const(0xf);
  fb.op(OP_I32_GT_U);
  fb.if_();
  fb.i32Const(6);
  fb.setLocal(corf);
  fb.end();
  fb.getLocal(res);
  fb.getLocal(0);
  fb.i32Const(0xf0);
  fb.op(OP_I32_AND);
  fb.op(OP_I32_ADD);
  fb.getLocal(1);
  fb.i32Const(0xf0);
  fb.op(OP_I32_AND);
  fb.op(OP_I32_SUB);
  fb.setLocal(res);
  fb.getLocal(res);
  fb.setLocal(vMid);
  // carry logic
  fb.getLocal(res);
  fb.i32Const(0xff);
  fb.op(OP_I32_GT_U);
  fb.if_();
  fb.getLocal(res);
  fb.i32Const(0xa0);
  fb.op(OP_I32_ADD);
  fb.setLocal(res);
  fb.i32Const(1);
  fb.setLocal(carry);
  fb.else_();
  fb.getLocal(res);
  fb.getLocal(corf);
  fb.op(OP_I32_LT_U);
  fb.if_();
  fb.i32Const(1);
  fb.setLocal(carry);
  fb.else_();
  fb.i32Const(0);
  fb.setLocal(carry);
  fb.end();
  fb.end();
  fb.getLocal(res);
  fb.getLocal(corf);
  fb.op(OP_I32_SUB);
  fb.setLocal(res);
  fb.getLocal(res);
  fb.i32Const(0xff);
  fb.op(OP_I32_AND);
  fb.setLocal(result);
  fb.getGlobal(G_SR);
  fb.i32Const(4);
  fb.op(OP_I32_AND);
  fb.setLocal(oldZ);
  // clear N,V,Z,C,X (0xffffffe0)
  fb.getGlobal(G_SR);
  fb.i32Const(0xffffffe0 | 0);
  fb.op(OP_I32_AND);
  fb.setGlobal(G_SR);
  fb.getLocal(carry);
  fb.if_();
  fb.getGlobal(G_SR);
  fb.i32Const(1 | 16);
  fb.op(OP_I32_OR);
  fb.setGlobal(G_SR);
  fb.end();
  // N
  fb.getLocal(result);
  fb.i32Const(0x80);
  fb.op(OP_I32_AND);
  fb.if_();
  fb.getGlobal(G_SR);
  fb.i32Const(8);
  fb.op(OP_I32_OR);
  fb.setGlobal(G_SR);
  fb.end();
  // Z preserve
  fb.getLocal(result);
  fb.op(OP_I32_EQZ);
  fb.if_();
  fb.getLocal(oldZ);
  fb.if_();
  fb.getGlobal(G_SR);
  fb.i32Const(4);
  fb.op(OP_I32_OR);
  fb.setGlobal(G_SR);
  fb.end();
  fb.end();
  // V = ((vMid & ~result) & 0x80) != 0
  fb.getLocal(vMid);
  fb.getLocal(result);
  fb.i32Const(-1);
  fb.op(OP_I32_XOR);
  fb.op(OP_I32_AND);
  fb.i32Const(0x80);
  fb.op(OP_I32_AND);
  fb.if_();
  fb.getGlobal(G_SR);
  fb.i32Const(2);
  fb.op(OP_I32_OR);
  fb.setGlobal(G_SR);
  fb.end();
  fb.getLocal(result);
  fb.ret();
  return fb;
}

function buildBcdAddFunction(): WFunc {
  const fb = new WFunc(3); // dst, src, x
  const res = fb.alloc();
  const corf = fb.alloc();
  const vMid = fb.alloc();
  const carry = fb.alloc();
  const result = fb.alloc();
  const oldZ = fb.alloc();
  // res = (dst&0xf)+(src&0xf)+(x&1)
  fb.getLocal(0);
  fb.i32Const(0xf);
  fb.op(OP_I32_AND);
  fb.getLocal(1);
  fb.i32Const(0xf);
  fb.op(OP_I32_AND);
  fb.op(OP_I32_ADD);
  fb.getLocal(2);
  fb.i32Const(1);
  fb.op(OP_I32_AND);
  fb.op(OP_I32_ADD);
  fb.setLocal(res);
  // corf = res > 9 ? 6 : 0
  fb.i32Const(0);
  fb.setLocal(corf);
  fb.getLocal(res);
  fb.i32Const(9);
  fb.op(OP_I32_GT_U);
  fb.if_();
  fb.i32Const(6);
  fb.setLocal(corf);
  fb.end();
  // res += (dst&0xf0)+(src&0xf0)
  fb.getLocal(res);
  fb.getLocal(0);
  fb.i32Const(0xf0);
  fb.op(OP_I32_AND);
  fb.op(OP_I32_ADD);
  fb.getLocal(1);
  fb.i32Const(0xf0);
  fb.op(OP_I32_AND);
  fb.op(OP_I32_ADD);
  fb.setLocal(res);
  fb.getLocal(res);
  fb.setLocal(vMid);
  fb.getLocal(res);
  fb.getLocal(corf);
  fb.op(OP_I32_ADD);
  fb.setLocal(res);
  // carry = res > 0x9f
  fb.getLocal(res);
  fb.i32Const(0x9f);
  fb.op(OP_I32_GT_U);
  fb.setLocal(carry);
  fb.getLocal(carry);
  fb.if_();
  fb.getLocal(res);
  fb.i32Const(0xa0);
  fb.op(OP_I32_SUB);
  fb.setLocal(res);
  fb.end();
  fb.getLocal(res);
  fb.i32Const(0xff);
  fb.op(OP_I32_AND);
  fb.setLocal(result);
  fb.getGlobal(G_SR);
  fb.i32Const(4);
  fb.op(OP_I32_AND);
  fb.setLocal(oldZ);
  // clear N,V,Z,C,X
  fb.getGlobal(G_SR);
  fb.i32Const(0xffffffe0 | 0);
  fb.op(OP_I32_AND);
  fb.setGlobal(G_SR);
  fb.getLocal(carry);
  fb.if_();
  fb.getGlobal(G_SR);
  fb.i32Const(1 | 16);
  fb.op(OP_I32_OR);
  fb.setGlobal(G_SR);
  fb.end();
  fb.getLocal(result);
  fb.i32Const(0x80);
  fb.op(OP_I32_AND);
  fb.if_();
  fb.getGlobal(G_SR);
  fb.i32Const(8);
  fb.op(OP_I32_OR);
  fb.setGlobal(G_SR);
  fb.end();
  fb.getLocal(result);
  fb.op(OP_I32_EQZ);
  fb.if_();
  fb.getLocal(oldZ);
  fb.if_();
  fb.getGlobal(G_SR);
  fb.i32Const(4);
  fb.op(OP_I32_OR);
  fb.setGlobal(G_SR);
  fb.end();
  fb.end();
  // V = ((~vMid & result) & 0x80) != 0
  fb.getLocal(vMid);
  fb.i32Const(-1);
  fb.op(OP_I32_XOR);
  fb.getLocal(result);
  fb.op(OP_I32_AND);
  fb.i32Const(0x80);
  fb.op(OP_I32_AND);
  fb.if_();
  fb.getGlobal(G_SR);
  fb.i32Const(2);
  fb.op(OP_I32_OR);
  fb.setGlobal(G_SR);
  fb.end();
  fb.getLocal(result);
  fb.ret();
  return fb;
}

/** Этап 12.6: такты MULU/MULS (GPGX: 38 + 2*N, где N — единицы/переходы в 16-битном источнике). */
function buildMulCyclesFunction(signed: boolean): WFunc {
  const fb = new WFunc(2);
  const src = fb.alloc();
  const res = fb.alloc();
  if (signed) {
    fb.getLocal(0);
    fb.i32Const(1);
    fb.op(OP_I32_SHL);
    fb.getLocal(0);
    fb.op(OP_I32_XOR);
    fb.i32Const(0xffff);
    fb.op(OP_I32_AND);
  } else {
    fb.getLocal(0);
    fb.i32Const(0xffff);
    fb.op(OP_I32_AND);
  }
  fb.setLocal(src);
  fb.i32Const(38);
  fb.setLocal(res);
  fb.loop();
  fb.getLocal(res);
  fb.getLocal(src);
  fb.i32Const(1);
  fb.op(OP_I32_AND);
  fb.i32Const(2);
  fb.op(OP_I32_MUL);
  fb.op(OP_I32_ADD);
  fb.setLocal(res);
  fb.getLocal(src);
  fb.i32Const(1);
  fb.op(OP_I32_SHR_U);
  fb.setLocal(src);
  fb.getLocal(src);
  fb.op(OP_I32_EQZ);
  fb.op(OP_I32_EQZ);
  fb.brIf(0);
  fb.end();
  fb.getLocal(res);
  fb.ret();
  return fb;
}

/** Этап 12.6: такты DIVU (GPGX UseDivuCycles: 76 + 15-итерационный алгоритм; 10 при переполнении). */
function buildDivCyclesFunction(): WFunc {
  const fb = new WFunc(2);
  const res = fb.alloc();
  const dst = fb.alloc();
  const src = fb.alloc();
  fb.i32Const(76);
  fb.setLocal(res);
  fb.getLocal(1);
  fb.i32Const(16);
  fb.op(OP_I32_SHL);
  fb.setLocal(src);
  fb.getLocal(0);
  fb.setLocal(dst);
  for (let i = 0; i < 15; i++) {
    fb.getLocal(dst);
    fb.i32Const(0);
    fb.op(OP_I32_LT_S);
    fb.if_();
    fb.getLocal(dst);
    fb.i32Const(1);
    fb.op(OP_I32_SHL);
    fb.getLocal(src);
    fb.op(OP_I32_SUB);
    fb.setLocal(dst);
    fb.else_();
    fb.getLocal(dst);
    fb.i32Const(1);
    fb.op(OP_I32_SHL);
    fb.setLocal(dst);
    fb.getLocal(res);
    fb.i32Const(4);
    fb.op(OP_I32_ADD);
    fb.setLocal(res);
    fb.getLocal(dst);
    fb.getLocal(src);
    fb.op(OP_I32_GE_U);
    fb.if_();
    fb.getLocal(dst);
    fb.getLocal(src);
    fb.op(OP_I32_SUB);
    fb.setLocal(dst);
    fb.getLocal(res);
    fb.i32Const(2);
    fb.op(OP_I32_SUB);
    fb.setLocal(res);
    fb.end();
    fb.end();
  }
  fb.getLocal(res);
  fb.ret();
  return fb;
}

/** Этап 12.6: такты DIVS (GPGX UseDivsCycles). */
function buildDivSCyclesFunction(): WFunc {
  const fb = new WFunc(2);
  const res = fb.alloc();
  const ad = fb.alloc();
  const as = fb.alloc();
  const q = fb.alloc();
  fb.i32Const(12);
  fb.setLocal(res);
  fb.getLocal(0);
  fb.i32Const(0);
  fb.op(OP_I32_LT_S);
  fb.if_();
  fb.getLocal(res);
  fb.i32Const(2);
  fb.op(OP_I32_ADD);
  fb.setLocal(res);
  fb.end();
  // ad = |dividend| (для INT_MIN — 0x80000000 как беззнаковое)
  fb.getLocal(0);
  fb.i32Const(0);
  fb.op(OP_I32_LT_S);
  fb.if_();
  fb.i32Const(0);
  fb.getLocal(0);
  fb.op(OP_I32_SUB);
  fb.setLocal(ad);
  fb.else_();
  fb.getLocal(0);
  fb.setLocal(ad);
  fb.end();
  // as = |divisor| (16-битный знаковый, уже расширен вызывающим)
  fb.getLocal(1);
  fb.i32Const(0);
  fb.op(OP_I32_LT_S);
  fb.if_();
  fb.i32Const(0);
  fb.getLocal(1);
  fb.op(OP_I32_SUB);
  fb.setLocal(as);
  fb.else_();
  fb.getLocal(1);
  fb.setLocal(as);
  fb.end();
  // if ((ad >>> 16) < as)
  fb.getLocal(ad);
  fb.i32Const(16);
  fb.op(OP_I32_SHR_U);
  fb.getLocal(as);
  fb.op(OP_I32_LT_S);
  fb.if_();
  fb.getLocal(ad);
  fb.getLocal(as);
  fb.op(OP_I32_DIV_U);
  fb.setLocal(q);
  fb.getLocal(res);
  fb.i32Const(110);
  fb.op(OP_I32_ADD);
  fb.setLocal(res);
  fb.getLocal(1);
  fb.i32Const(0);
  fb.op(OP_I32_GE_S);
  fb.if_();
  fb.getLocal(0);
  fb.i32Const(0);
  fb.op(OP_I32_GE_S);
  fb.if_();
  fb.getLocal(res);
  fb.i32Const(2);
  fb.op(OP_I32_SUB);
  fb.setLocal(res);
  fb.else_();
  fb.getLocal(res);
  fb.i32Const(2);
  fb.op(OP_I32_ADD);
  fb.setLocal(res);
  fb.end();
  fb.end();
  for (let i = 0; i < 15; i++) {
    fb.getLocal(q);
    fb.i32Const(1);
    fb.op(OP_I32_SHR_U);
    fb.setLocal(q);
    fb.getLocal(q);
    fb.i32Const(1);
    fb.op(OP_I32_AND);
    fb.op(OP_I32_EQZ);
    fb.if_();
    fb.getLocal(res);
    fb.i32Const(2);
    fb.op(OP_I32_ADD);
    fb.setLocal(res);
    fb.end();
  }
  fb.else_();
  fb.getLocal(res);
  fb.i32Const(4);
  fb.op(OP_I32_ADD);
  fb.setLocal(res);
  fb.end();
  fb.getLocal(res);
  fb.ret();
  return fb;
}

function buildRunFunction(program: M68kCoreProgram, options: M68kWasmBackendOptions = {}): WFunc {
  // local 0 — бюджет шагов на вызов (0 = ни одного шага), local 1 — бюджет тактов
  // (0 = ни одного такта). Бюджеты относительные, 0..2^31-1, поэтому граница 2^32
  // не смешивается с особым значением «ноль».
  const fb = new WFunc(2);
  const targetSteps = fb.reserveLocal();
  const targetCycles = fb.reserveLocal();
  const codegen = new WasmCodegen(fb, program, options.indirectChecks ?? []);

  fb.i32Const(0);
  fb.setGlobal(G_STOP);
  fb.i32Const(0);
  fb.setGlobal(G_HALTED);
  // Целевые значения в i32-пространстве (сложение по модулю 2^32; бюджет < 2^31).
  fb.getGlobal(G_STEPS);
  fb.getLocal(0);
  fb.op(OP_I32_ADD);
  fb.setLocal(targetSteps);
  fb.getGlobal(G_CYCLES);
  fb.getLocal(1);
  fb.op(OP_I32_ADD);
  fb.setLocal(targetCycles);
  fb.loop();

  // if (steps - targetSteps) <u 0x80000000: stop-limit
  fb.getGlobal(G_STEPS);
  fb.getLocal(targetSteps);
  fb.op(OP_I32_SUB);
  fb.i32Const(0x80000000);
  fb.op(OP_I32_LT_U);
  fb.if_();
  fb.i32Const(STOP_STEP_LIMIT);
  fb.setGlobal(G_STOP);
  fb.i32Const(0);
  fb.ret();
  fb.end();

  // if (cycles - targetCycles) <u 0x80000000: stop cycle-limit
  fb.getGlobal(G_CYCLES);
  fb.getLocal(targetCycles);
  fb.op(OP_I32_SUB);
  fb.i32Const(0x80000000);
  fb.op(OP_I32_LT_U);
  fb.if_();
  fb.i32Const(STOP_CYCLE_LIMIT);
  fb.setGlobal(G_STOP);
  fb.i32Const(0);
  fb.ret();
  fb.end();

  // pc odd -> address error
  fb.getGlobal(G_PC);
  fb.i32Const(1);
  fb.op(OP_I32_AND);
  fb.if_();
  fb.getGlobal(G_STEPS);
  fb.i32Const(1);
  fb.op(OP_I32_ADD);
  fb.setGlobal(G_STEPS);
  fb.i32Const(STOP_ADDRESS_ERROR);
  fb.setGlobal(G_STOP);
  fb.i32Const(1);
  fb.setGlobal(G_HALTED);
  fb.i32Const(0);
  fb.ret();
  fb.end();

  // pc = pc & 0xffffff (24-битная шина адресов; цели JMP/JSR/ветвей маскируются как в эмуляторе)
  fb.getGlobal(G_PC);
  fb.i32Const(0xffffff);
  fb.op(OP_I32_AND);
  fb.setGlobal(G_PC);

  // Этап 12.6: refresh-задержка шины перед инструкцией (как в GPGX m68k_run).
  codegen.emitRefreshCheck();

  // steps++
  fb.getGlobal(G_STEPS);
  fb.i32Const(1);
  fb.op(OP_I32_ADD);
  fb.setGlobal(G_STEPS);

  const emitOutOfRange = () => {
    fb.i32Const(STOP_OUT_OF_RANGE);
    fb.setGlobal(G_STOP);
    fb.i32Const(1);
    fb.setGlobal(G_HALTED);
    fb.i32Const(0);
    fb.ret();
  };

  const emitLeaf = (inst: M68kIrInstruction) => {
    fb.getGlobal(G_PC);
    fb.i32Const(inst.address | 0);
    fb.op(OP_I32_EQ);
    fb.if_();
    codegen.emitInstruction(inst);
    fb.else_();
    emitOutOfRange();
    fb.end();
  };

  const emitDispatch = (lo: number, hi: number) => {
    if (lo >= hi) {
      emitOutOfRange();
      return;
    }
    if (hi - lo === 1) {
      emitLeaf(program.instructions[lo]);
      return;
    }
    const mid = (lo + hi) >> 1;
    fb.getGlobal(G_PC);
    fb.i32Const(program.instructions[mid].address | 0);
    fb.op(OP_I32_LT_U);
    fb.if_();
    emitDispatch(lo, mid);
    fb.else_();
    emitDispatch(mid, hi);
    fb.end();
  };
  emitDispatch(0, program.instructions.length);
  fb.br(0);
  fb.end(); // loop
  fb.i32Const(0);
  fb.ret();
  void emitOperatorCondition;
  return fb;
}

// ---------------------------------------------------------------------------
// Сборка бинарного модуля
// ---------------------------------------------------------------------------

function buildModule(program: M68kCoreProgram, options: M68kWasmBackendOptions = {}): Uint8Array {
  const types: number[][] = [
    [0x60, 0x01, I32, 0x01, I32], // 0: (i32)->i32
    [0x60, 0x02, I32, I32, 0x00], // 1: (i32,i32)->()
    [0x60, 0x02, I32, I32, 0x01, I32], // 2: (i32,i32)->i32
    [0x60, 0x05, I32, I32, I32, I32, I32, 0x01, I32], // 3: (i32*5)->i32
    [0x60, 0x06, I32, I32, I32, I32, I32, I32, 0x01, I32], // 4: (i32*6)->i32
    [0x60, 0x03, I32, I32, I32, 0x01, I32], // 5: (i32*3)->i32
  ];
  const importNames: Array<[string, number]> = [
    ["read8", 0],
    ["read16", 0],
    ["read32", 0],
    ["write8", 1],
    ["write16", 1],
    ["write32", 1],
  ];
  const funcTypeIndices = [0, 0, 2, 3, 4, 3, 5, 5, 2, 2, 2, 2, 2];
  const helperFunctions: WFunc[] = [
    buildCondFunction(),
    buildMaskFunction(),
    buildLogicFlagsFunction(),
    buildAddFlagsFunction(),
    buildSubFlagsFunction(),
    buildShiftFunction(),
    buildBcdSubFunction(),
    buildBcdAddFunction(),
    buildMulCyclesFunction(false),
    buildMulCyclesFunction(true),
    buildDivCyclesFunction(),
    buildDivSCyclesFunction(),
    buildRunFunction(program, options),
  ];

  const typeSection = section(1, encodeVector(types));
  const importSection = section(
    2,
    encodeVector(
      importNames.map(([name, typeIndex]) => [
        ...encodeString("env"),
        ...encodeString(name),
        0x00, // func import
        ...encodeUleb(typeIndex),
      ]),
    ),
  );
  const funcSection = section(3, encodeVector(funcTypeIndices.map((index) => encodeUleb(index))));
  const globalSection = section(
    6,
    encodeVector(
      Array.from({ length: GLOBAL_COUNT }, () => [I32, 0x01, OP_I32_CONST, 0x00, OP_END]),
    ),
  );
  const exportEntries: number[][] = [
    [...encodeString("run"), 0x00, ...encodeUleb(FN_RUN)],
    ...GLOBAL_NAMES.map((name, index) => [...encodeString(name), 0x03, ...encodeUleb(index)]),
  ];
  const exportSection = section(7, encodeVector(exportEntries));
  const codeSection = section(10, encodeVector(helperFunctions.map((fn) => fn.bodyBytes())));

  const bytes: number[] = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
  for (const part of [typeSection, importSection, funcSection, globalSection, exportSection, codeSection]) {
    for (const byte of part) bytes.push(byte);
  }
  return Uint8Array.from(bytes);
}

/** Компилирует M68k IR в бинарный WebAssembly-модуль. */
export function emitM68kWasm(program: M68kIrProgram, options: M68kWasmBackendOptions = {}): Uint8Array {
  return emitM68kCoreWasm(program, options);
}

/** Компилирует общий вид программы (окно IR или связанная программа 11.2) в WASM-модуль. */
export function emitM68kCoreWasm(program: M68kCoreProgram, options: M68kWasmBackendOptions = {}): Uint8Array {
  return buildModule(program, options);
}

export interface M68kLoadedWasmModule {
  bytes: Uint8Array;
  createCore(): M68kWasmCore;
}

/** Загружает/инстанцирует WASM-ядро (для тестов, CLI-проверок и рантайма). */
export function loadM68kWasmModule(wasm: Uint8Array | ArrayBuffer): M68kWasmCore {
  const module = new WebAssembly.Module(wasm as unknown as BufferSource);
  let currentMemory: M68kWasmMemory | null = null;
  const imports = {
    env: {
      read8(address: number): number {
        if (!currentMemory) throw new Error("WASM memory bus is not attached");
        return currentMemory.read8(address) & 0xff;
      },
      read16(address: number): number {
        if (!currentMemory) throw new Error("WASM memory bus is not attached");
        return currentMemory.read16(address) & 0xffff;
      },
      read32(address: number): number {
        if (!currentMemory) throw new Error("WASM memory bus is not attached");
        return currentMemory.read32(address) >>> 0;
      },
      write8(address: number, value: number): void {
        if (!currentMemory) throw new Error("WASM memory bus is not attached");
        currentMemory.write8(address, value & 0xff);
      },
      write16(address: number, value: number): void {
        if (!currentMemory) throw new Error("WASM memory bus is not attached");
        currentMemory.write16(address, value & 0xffff);
      },
      write32(address: number, value: number): void {
        if (!currentMemory) throw new Error("WASM memory bus is not attached");
        currentMemory.write32(address, value >>> 0);
      },
    },
  };
  const instance = new WebAssembly.Instance(module, imports as unknown as WebAssembly.Imports);
  const exportsObject = instance.exports as unknown as Record<string, unknown>;
  const runFunction = exportsObject.run as (stepBudget: number, cycleBudget: number) => number;
  const globals = new Map<string, WebAssembly.Global>();
  for (const name of GLOBAL_NAMES) {
    const global = exportsObject[name];
    if (!(global instanceof WebAssembly.Global)) throw new Error(`WASM module is missing exported global '${name}'`);
    globals.set(name, global);
  }
  const getGlobal = (name: string): number => (globals.get(name)?.value as number) >>> 0;
  const setGlobal = (name: string, value: number): void => {
    const global = globals.get(name);
    if (!global) throw new Error(`missing global '${name}'`);
    global.value = value | 0;
  };
  // WASM получает относительные бюджеты (0..2^31-1); maxCycles=0 («без лимита»)
  // отображается в максимальный бюджет на вызов 2^31-1 (при исчерпании — cycle-limit,
  // следующий вызов продолжает с текущих счётчиков). Полная разность в JS не зависит
  // от 32-битного оборота счётчиков; остаток вне окна зажимается.
  const toStepBudget = (limit: number, base: number): number => {
    const remaining = limit - base;
    if (!Number.isFinite(remaining) || remaining <= 0) return 0;
    return Math.min(0x7fffffff, Math.floor(remaining));
  };
  const toCycleBudget = (limit: number, base: number): number =>
    limit === 0 ? 0x7fffffff : toStepBudget(limit, base);

  return {
    run(memory, state, options = {}): M68kWasmCoreState {
      currentMemory = memory;
      try {
        const maxSteps = options.maxSteps ?? 1_000_000;
        const maxCycles = options.maxCycles ?? 0;
        // Полные (64-битные в JS) счётчики сессии; в WASM уходят младшие 32 бита.
        // За один вызов run счётчики могут пересечь не более одной границы 2^32
        // (лимиты/refresh сравниваются в окне 2^31), поэтому обратное восстановление
        // по беззнаковой разности младших 32 бит однозначно.
        const baseSteps = state.steps;
        const baseCycles = state.cycles;
        const baseRefresh = state.refreshCycles ?? state.cycles + 62;
        for (let i = 0; i < 8; i++) {
          setGlobal(`d${i}`, state.d[i] ?? 0);
          setGlobal(`a${i}`, state.a[i] ?? 0);
        }
        setGlobal("sr", state.sr & 0xffff);
        setGlobal("pc", state.pc);
        setGlobal("usp", state.usp);
        setGlobal("ssp", state.ssp);
        setGlobal("steps", baseSteps);
        setGlobal("cycles", baseCycles);
        setGlobal("refreshCycles", baseRefresh);
        setGlobal("halted", state.halted ? 1 : 0);
        setGlobal("stopReason", 0);
        runFunction(toStepBudget(maxSteps, baseSteps), toCycleBudget(maxCycles, baseCycles));
        for (let i = 0; i < 8; i++) {
          state.d[i] = getGlobal(`d${i}`);
          state.a[i] = getGlobal(`a${i}`);
        }
        state.sr = getGlobal("sr") & 0xffff;
        state.pc = getGlobal("pc");
        state.usp = getGlobal("usp");
        state.ssp = getGlobal("ssp");
        state.steps = baseSteps + (((getGlobal("steps") - (baseSteps >>> 0)) >>> 0));
        state.cycles = baseCycles + (((getGlobal("cycles") - (baseCycles >>> 0)) >>> 0));
        state.refreshCycles =
          baseRefresh + (((getGlobal("refreshCycles") - (baseRefresh >>> 0)) >>> 0));
        const code = getGlobal("stopReason");
        state.halted = getGlobal("halted") !== 0;
        state.stopReason = code === 0 ? null : M68K_WASM_STOP_REASONS[code] ?? `unknown-${code}`;
        return state;
      } finally {
        currentMemory = null;
      }
    },
  };
}
