// Этап 11.1: TS-бэкенд из M68k IR (читаемость + точная семантика флагов).
// Генерирует самодостаточный TypeScript-модуль; модуль кодогенератора браузерно-безопасен.

import {
  maskHex,
  type M68kCoreIndirectCheck,
  type M68kCoreProgram,
  type M68kIrEa,
  type M68kIrInstruction,
  type M68kIrProgram,
} from "./m68k-ir.js";

const CONDITION_MASKS = {
  C: 0x1,
  V: 0x2,
  Z: 0x4,
  N: 0x8,
  X: 0x10,
} as const;

const TS_HELPERS = `
export class M68kCoreFault extends Error {
  constructor(public readonly reason: string) {
    super(reason);
    this.name = "M68kCoreFault";
  }
}

function _sizeMask(size: number): number {
  return size === 1 ? 0xff : size === 2 ? 0xffff : 0xffffffff;
}

function _signExtend(value: number, bits: number): number {
  const shift = 32 - bits;
  return (value << shift) >> shift;
}

function _getFlag(state: M68kCoreState, mask: number): number {
  return (state.sr & mask) !== 0 ? 1 : 0;
}

function _setFlag(state: M68kCoreState, mask: number, on: boolean): void {
  if (on) state.sr |= mask;
  else state.sr &= ~mask;
}

function _setLogicFlags(state: M68kCoreState, value: number, size: number): number {
  const masked = (value & _sizeMask(size)) >>> 0;
  const bits = size * 8;
  _setFlag(state, 0x8, ((masked >>> (bits - 1)) & 1) !== 0);
  _setFlag(state, 0x4, masked === 0);
  _setFlag(state, 0x2, false);
  _setFlag(state, 0x1, false);
  return masked;
}

function _setAddFlags(
  state: M68kCoreState,
  dest: number,
  src: number,
  size: number,
  carryIn = 0,
  preserveZ = false,
): number {
  const bits = size * 8;
  const mask = _sizeMask(size);
  const a = (dest & mask) >>> 0;
  const b = (src & mask) >>> 0;
  const carry = carryIn & 1;
  const full = a + b + carry;
  const result = (full & mask) >>> 0;
  _setFlag(state, 0x8, ((result >>> (bits - 1)) & 1) !== 0);
  _setFlag(state, 0x4, result === 0 ? (preserveZ ? _getFlag(state, 0x4) !== 0 : true) : false);
  const carryOut = full > mask;
  _setFlag(state, 0x1, carryOut);
  _setFlag(state, 0x2, _signExtend(a, bits) + _signExtend(b, bits) + carry !== _signExtend(result, bits));
  _setFlag(state, 0x10, carryOut);
  return result;
}

function _setSubFlags(
  state: M68kCoreState,
  dest: number,
  src: number,
  size: number,
  affectX = true,
  borrowIn = 0,
  preserveZ = false,
): number {
  const bits = size * 8;
  const mask = _sizeMask(size);
  const a = (dest & mask) >>> 0;
  const b = (src & mask) >>> 0;
  const borrow = borrowIn & 1;
  const full = a - b - borrow;
  const result = (full & mask) >>> 0;
  _setFlag(state, 0x8, ((result >>> (bits - 1)) & 1) !== 0);
  _setFlag(state, 0x4, result === 0 ? (preserveZ ? _getFlag(state, 0x4) !== 0 : true) : false);
  const borrowOut = full < 0;
  _setFlag(state, 0x1, borrowOut);
  _setFlag(state, 0x2, _signExtend(a, bits) - _signExtend(b, bits) - borrow !== _signExtend(result, bits));
  if (affectX) _setFlag(state, 0x10, borrowOut);
  return result;
}

function _condition(state: M68kCoreState, cc: number): boolean {
  const c = _getFlag(state, 0x1);
  const v = _getFlag(state, 0x2);
  const z = _getFlag(state, 0x4);
  const n = _getFlag(state, 0x8);
  switch (cc & 0xf) {
    case 0x0: return true;
    case 0x1: return false;
    case 0x2: return c === 0 && z === 0;
    case 0x3: return c !== 0 || z !== 0;
    case 0x4: return c === 0;
    case 0x5: return c !== 0;
    case 0x6: return z === 0;
    case 0x7: return z !== 0;
    case 0x8: return v === 0;
    case 0x9: return v !== 0;
    case 0xa: return n === 0;
    case 0xb: return n !== 0;
    case 0xc: return n === v;
    case 0xd: return n !== v;
    case 0xe: return z === 0 && n === v;
    default: return z !== 0 || n !== v;
  }
}

function _shiftValue(
  state: M68kCoreState,
  type: number,
  left: boolean,
  value: number,
  size: number,
  count: number,
): number {
  const bits = size * 8;
  const mask = _sizeMask(size);
  let v = (value & mask) >>> 0;
  let x = _getFlag(state, 0x10);
  let carry = 0;
  let overflow = false;
  const shifts = count & 63;
  if (shifts === 0) {
    _setFlag(state, 0x2, false);
    _setFlag(state, 0x1, type === 2 && x !== 0);
    _setFlag(state, 0x8, ((v >>> (bits - 1)) & 1) !== 0);
    _setFlag(state, 0x4, v === 0);
    return v >>> 0;
  }
  for (let i = 0; i < shifts; i++) {
    if (type === 0) {
      if (left) {
        const oldSign = (v >>> (bits - 1)) & 1;
        const out = oldSign;
        v = ((v << 1) & mask) >>> 0;
        x = out;
        carry = out;
        const newSign = (v >>> (bits - 1)) & 1;
        if (oldSign !== newSign) overflow = true;
      } else {
        const out = v & 1;
        v = ((_signExtend(v, bits) >> 1) & mask) >>> 0;
        x = out;
        carry = out;
      }
    } else if (type === 1) {
      if (left) {
        const out = (v >>> (bits - 1)) & 1;
        v = ((v << 1) & mask) >>> 0;
        x = out;
        carry = out;
      } else {
        const out = v & 1;
        v = ((v >>> 1) & mask) >>> 0;
        x = out;
        carry = out;
      }
    } else if (type === 2) {
      if (left) {
        const out = (v >>> (bits - 1)) & 1;
        v = (((v << 1) | (x & 1)) & mask) >>> 0;
        x = out;
        carry = out;
      } else {
        const out = v & 1;
        v = (((v >>> 1) | ((x & 1) << (bits - 1))) & mask) >>> 0;
        x = out;
        carry = out;
      }
    } else {
      if (left) {
        const out = (v >>> (bits - 1)) & 1;
        v = (((v << 1) | out) & mask) >>> 0;
        carry = out;
      } else {
        const out = v & 1;
        v = (((v >>> 1) | (out << (bits - 1))) & mask) >>> 0;
        carry = out;
      }
    }
  }
  _setFlag(state, 0x1, carry !== 0);
  _setFlag(state, 0x2, type === 0 && left && overflow);
  if (type !== 3) _setFlag(state, 0x10, x !== 0);
  _setFlag(state, 0x8, ((v >>> (bits - 1)) & 1) !== 0);
  _setFlag(state, 0x4, v === 0);
  return v >>> 0;
}

function _bcdSubtract(state: M68kCoreState, dst: number, src: number, x: number): number {
  let res = ((dst & 0xf) - (src & 0xf) - (x & 1)) >>> 0;
  let corf = 0;
  if (res > 0xf) corf = 6;
  res = (res + (dst & 0xf0) - (src & 0xf0)) >>> 0;
  const vMid = res;
  let carry: boolean;
  if (res > 0xff) {
    res = (res + 0xa0) >>> 0;
    carry = true;
  } else if (res < corf) {
    carry = true;
  } else {
    carry = false;
  }
  res = (res - corf) >>> 0;
  const result = res & 0xff;
  _setFlag(state, 0x1, carry);
  _setFlag(state, 0x10, carry);
  _setFlag(state, 0x8, (result & 0x80) !== 0);
  _setFlag(state, 0x4, result === 0 ? _getFlag(state, 0x4) !== 0 : false);
  _setFlag(state, 0x2, ((vMid & ~result) & 0x80) !== 0);
  return result;
}

function _bcdAdd(state: M68kCoreState, dst: number, src: number, x: number): number {
  let res = ((dst & 0xf) + (src & 0xf) + (x & 1)) >>> 0;
  const corf = res > 9 ? 6 : 0;
  res = (res + (dst & 0xf0) + (src & 0xf0)) >>> 0;
  const vMid = res;
  res = (res + corf) >>> 0;
  const carry = res > 0x9f;
  if (carry) res = (res - 0xa0) >>> 0;
  const result = res & 0xff;
  _setFlag(state, 0x1, carry);
  _setFlag(state, 0x10, carry);
  _setFlag(state, 0x8, (result & 0x80) !== 0);
  _setFlag(state, 0x4, result === 0 ? _getFlag(state, 0x4) !== 0 : false);
  _setFlag(state, 0x2, ((~vMid & result) & 0x80) !== 0);
  return result;
}

function _indexedAddress(state: M68kCoreState, base: number, ext: number): number {
  const isAddress = (ext & 0x8000) !== 0;
  const indexReg = (ext >> 12) & 7;
  const isLong = (ext & 0x0800) !== 0;
  const disp = _signExtend(ext & 0xff, 8);
  const raw = isAddress ? state.a[indexReg] : state.d[indexReg];
  const index = isLong ? raw | 0 : _signExtend(raw & 0xffff, 16);
  return (base + disp + index) >>> 0;
}

function _writeSr(state: M68kCoreState, value: number): void {
  const next = value & 0xffff;
  const wasSupervisor = (state.sr & 0x2000) !== 0;
  const willBeSupervisor = (next & 0x2000) !== 0;
  if (!wasSupervisor && willBeSupervisor) {
    state.usp = state.a[7] >>> 0;
    state.a[7] = state.ssp >>> 0;
  } else if (wasSupervisor && !willBeSupervisor) {
    state.ssp = state.a[7] >>> 0;
    state.a[7] = state.usp >>> 0;
  }
  state.sr = next;
}

function _readMem(state: M68kCoreState, memory: M68kCoreMemory, address: number, size: number): number {
  const a = address & 0xffffff;
  if (size > 1 && (a & 1) !== 0) throw new M68kCoreFault("address-error");
  void state;
  if (size === 1) return memory.read8(a) & 0xff;
  if (size === 2) return memory.read16(a) & 0xffff;
  return memory.read32(a) >>> 0;
}

function _writeMem(
  state: M68kCoreState,
  memory: M68kCoreMemory,
  address: number,
  value: number,
  size: number,
): void {
  const a = address & 0xffffff;
  if (size > 1 && (a & 1) !== 0) throw new M68kCoreFault("address-error");
  const masked = value & _sizeMask(size);
  void state;
  if (size === 1) memory.write8(a, masked & 0xff);
  else if (size === 2) memory.write16(a, masked & 0xffff);
  else memory.write32(a, masked >>> 0);
}

/** Этап 12.6: динамические такты MULU/MULS (GPGX: 38 + 2*N). */
function _mulCycles(signed: boolean, raw: number): number {
  let src = raw & 0xffff;
  if (signed) src = (((src << 1) ^ src) & 0xffff) >>> 0;
  let res = 38;
  while (src !== 0) {
    res += (src & 1) * 2;
    src = src >>> 1;
  }
  return res;
}

/** Этап 12.6: динамические такты DIVU/DIVS (GPGX UseDivuCycles/UseDivsCycles). */
function _divCycles(signed: boolean, dividend: number, divisor: number): number {
  if (!signed) {
    const q = Math.floor(dividend / divisor);
    if (q > 0xffff) return 10;
    let dst = dividend >>> 0;
    let src = ((divisor & 0xffff) << 16) >>> 0;
    let mcycles = 76;
    for (let i = 0; i < 15; i++) {
      if ((dst | 0) < 0) {
        dst = ((dst << 1) >>> 0) - src >>> 0;
      } else {
        dst = (dst << 1) >>> 0;
        mcycles += 4;
        if (dst >= src) {
          dst = (dst - src) >>> 0;
          mcycles -= 2;
        }
      }
    }
    return mcycles;
  }
  let mcycles = 12;
  if (dividend < 0) mcycles += 2;
  const ad = Math.abs(dividend);
  const as = Math.abs(divisor);
  if (Math.floor(ad / 65536) < as) {
    let q = Math.floor(ad / as);
    mcycles += 110;
    if (divisor >= 0) {
      if (dividend >= 0) mcycles -= 2;
      else mcycles += 2;
    }
    for (let i = 0; i < 15; i++) {
      q = Math.floor(q / 2);
      if ((q & 1) === 0) mcycles += 2;
    }
  } else {
    mcycles += 4;
  }
  return mcycles;
}
`;

/** Runtime-хелперы TS-бэкенда (этап 14.1: реэкспорт для поднятого TS по подсистемам). */
export const M68K_TS_RUNTIME_HELPERS = TS_HELPERS;

export interface M68kTsBackendOptions {
  /** Комментарий к сгенерированному модулю. */
  title?: string;
  /** Проверки границ целей косвенных JMP/JSR (для связанной программы, этап 11.2). */
  indirectChecks?: readonly M68kCoreIndirectCheck[];
}

function hex(value: number): string {
  return `0x${(value >>> 0).toString(16)}`;
}

interface ResolvedEa {
  kind: "d" | "a" | "imm" | "mem";
  reg?: number;
  value?: number;
  addrVar?: string;
}

class TsEmitter {
  private tmpCounter = 0;
  private readonly indirectChecks: Map<number, M68kCoreIndirectCheck>;

  constructor(
    private readonly program: M68kCoreProgram | null,
    indirectChecks: readonly M68kCoreIndirectCheck[] = [],
  ) {
    this.indirectChecks = new Map(indirectChecks.map((check) => [check.instructionAddress, check]));
  }

  /** Этап 14.1: тело одной инструкции (без обёртки `case`/`pc`/тактов) для поднятого TS. */
  emitBodyLines(inst: M68kIrInstruction): string[] {
    const lines: string[] = [];
    this.emitBody(inst, lines);
    return lines;
  }

  private tmp(prefix = "_t"): string {
    this.tmpCounter++;
    return `${prefix}${this.tmpCounter}`;
  }

  private resolveEa(ea: M68kIrEa, size: number, lines: string[]): ResolvedEa {
    switch (ea.kind) {
      case "dreg":
        return { kind: "d", reg: ea.register };
      case "areg":
        return { kind: "a", reg: ea.register };
      case "imm":
        return { kind: "imm", value: ea.value >>> 0 };
      case "ind": {
        const addr = this.tmp("_a");
        lines.push(`const ${addr} = state.a[${ea.register}] >>> 0;`);
        return { kind: "mem", addrVar: addr };
      }
      case "postinc": {
        const addr = this.tmp("_a");
        const step = size === 1 && ea.register === 7 ? 2 : size;
        lines.push(`const ${addr} = state.a[${ea.register}] >>> 0;`);
        lines.push(`state.a[${ea.register}] = (state.a[${ea.register}] + ${step}) >>> 0;`);
        return { kind: "mem", addrVar: addr };
      }
      case "predec": {
        const addr = this.tmp("_a");
        const step = size === 1 && ea.register === 7 ? 2 : size;
        lines.push(`state.a[${ea.register}] = (state.a[${ea.register}] - ${step}) >>> 0;`);
        lines.push(`const ${addr} = state.a[${ea.register}] >>> 0;`);
        return { kind: "mem", addrVar: addr };
      }
      case "disp": {
        const addr = this.tmp("_a");
        lines.push(`const ${addr} = (state.a[${ea.register}] + (${ea.displacement})) >>> 0;`);
        return { kind: "mem", addrVar: addr };
      }
      case "indexed": {
        const addr = this.tmp("_a");
        lines.push(`const ${addr} = _indexedAddress(state, state.a[${ea.register}], ${hex(ea.extension)});`);
        return { kind: "mem", addrVar: addr };
      }
      case "absw": {
        const addr = this.tmp("_a");
        lines.push(`const ${addr} = (${ea.displacement}) >>> 0;`);
        return { kind: "mem", addrVar: addr };
      }
      case "absl": {
        const addr = this.tmp("_a");
        lines.push(`const ${addr} = ${hex(ea.address)};`);
        return { kind: "mem", addrVar: addr };
      }
      case "pcdisp": {
        const addr = this.tmp("_a");
        lines.push(`const ${addr} = (${hex(ea.pcBase)} + (${ea.displacement})) >>> 0;`);
        return { kind: "mem", addrVar: addr };
      }
      case "pcindexed": {
        const addr = this.tmp("_a");
        lines.push(`const ${addr} = _indexedAddress(state, ${hex(ea.pcBase)}, ${hex(ea.extension)});`);
        return { kind: "mem", addrVar: addr };
      }
    }
  }

  private readResolved(res: ResolvedEa, size: number, lines: string[]): string {
    const out = this.tmp("_v");
    const mask = maskHex(size as 1 | 2 | 4);
    if (res.kind === "d") lines.push(`const ${out} = (state.d[${res.reg}] & ${mask}) >>> 0;`);
    else if (res.kind === "a") lines.push(`const ${out} = state.a[${res.reg}] >>> 0;`);
    else if (res.kind === "imm") lines.push(`const ${out} = ${hex(res.value ?? 0)};`);
    else lines.push(`const ${out} = _readMem(state, memory, ${res.addrVar}, ${size});`);
    return out;
  }

  private writeResolved(res: ResolvedEa, size: number, valueExpr: string, lines: string[]): void {
    const mask = maskHex(size as 1 | 2 | 4);
    if (res.kind === "d") {
      lines.push(
        `state.d[${res.reg}] = ((state.d[${res.reg}] & ~${mask}) | ((${valueExpr}) & ${mask})) >>> 0;`,
      );
    } else if (res.kind === "a") {
      const expr = size === 2 ? `_signExtend((${valueExpr}) & 0xffff, 16)` : valueExpr;
      lines.push(`state.a[${res.reg}] = (${expr}) >>> 0;`);
    } else if (res.kind === "mem") {
      lines.push(`_writeMem(state, memory, ${res.addrVar}, ${valueExpr}, ${size});`);
    } else {
      throw new Error("Cannot write to immediate operand");
    }
  }

  private readOperand(ea: M68kIrEa, size: number, lines: string[]): string {
    const res = this.resolveEa(ea, size, lines);
    return this.readResolved(res, size, lines);
  }

  private writeOperand(ea: M68kIrEa, size: number, valueExpr: string, lines: string[]): void {
    const res = this.resolveEa(ea, size, lines);
    this.writeResolved(res, size, valueExpr, lines);
  }

  private needAddress(ea: M68kIrEa, size: number, lines: string[]): string {
    const res = this.resolveEa(ea, size, lines);
    if (res.kind !== "mem" || res.addrVar === undefined) {
      throw new Error(`Expected memory effective address, got ${ea.kind}`);
    }
    return res.addrVar;
  }

  generate(): string {
    const program = this.program;
    if (!program) throw new Error("Cannot generate a full module without a program");
    const body: string[] = [];
    for (const inst of program.instructions) {
      body.push(this.emitInstruction(inst));
    }
    const entry = hex(program.entryAddress);
    return `// Generated from ${program.format} v${program.schemaVersion} by ${program.generator} ${program.generatorVersion}.
// Program: ${hex(program.entryAddress)}.., ${program.instructions.length} instruction(s), program hash ${program.contentHash}.
// Do not edit by hand; regenerate from the IR. Backend: TypeScript (readable, exact flag semantics).

export interface M68kCoreMemory {
  read8(address: number): number;
  read16(address: number): number;
  read32(address: number): number;
  write8(address: number, value: number): void;
  write16(address: number, value: number): void;
  write32(address: number, value: number): void;
}

export interface M68kCoreState {
  d: number[];
  a: number[];
  sr: number;
  pc: number;
  usp: number;
  ssp: number;
  steps: number;
  cycles: number;
  /** Этап 12.6: порог bus-refresh (GPGX: +2 такта при пересечении, новый порог = cycles + 128). */
  refreshCycles: number;
  halted: boolean;
  stopReason: string | null;
}

export interface M68kCoreRunOptions {
  maxSteps?: number;
  maxCycles?: number;
}

export function createM68kCoreState(overrides: Partial<M68kCoreState> = {}): M68kCoreState {
  return {
    d: [0, 0, 0, 0, 0, 0, 0, 0],
    a: [0, 0, 0, 0, 0, 0, 0, 0],
    sr: 0x2700,
    pc: ${entry},
    usp: 0,
    ssp: 0,
    steps: 0,
    cycles: 0,
    refreshCycles: 62,
    halted: false,
    stopReason: null,
    ...overrides,
  };
}
${TS_HELPERS}
export function runM68kCore(
  memory: M68kCoreMemory,
  state: M68kCoreState,
  options: M68kCoreRunOptions = {},
): M68kCoreState {
  const maxSteps = options.maxSteps ?? 1_000_000;
  const maxCycles = options.maxCycles;
  state.halted = false;
  state.stopReason = null;
  while (!state.halted) {
    if (state.steps >= maxSteps) {
      state.stopReason = "step-limit";
      break;
    }
    if (maxCycles !== undefined && maxCycles > 0 && state.cycles >= maxCycles) {
      state.stopReason = "cycle-limit";
      break;
    }
    const pc = state.pc & 0xffffff;
    if ((pc & 1) !== 0) {
      state.steps++;
      state.stopReason = "address-error";
      state.halted = true;
      break;
    }
    state.steps++;
    try {
      switch (pc) {
${body.join("\n")}
        default: {
          state.stopReason = "out-of-range";
          state.halted = true;
          break;
        }
      }
    } catch (error) {
      if (error instanceof M68kCoreFault) {
        state.stopReason = error.reason;
        state.halted = true;
        break;
      }
      throw error;
    }
  }
  return state;
}
`;
  }

  private emitInstruction(inst: M68kIrInstruction): string {
    const lines: string[] = [];
    const addr = hex(inst.address);
    const header = `      case ${addr}: { // ${inst.text}`;
    lines.push(
      "if (state.cycles >= state.refreshCycles) { state.refreshCycles = state.cycles + 128; state.cycles += 2; }",
    );
    lines.push(`state.pc = ${hex(inst.nextAddress)};`);
    this.emitBody(inst, lines);
    const filtered = lines.filter((line) => line.length > 0);
    return [`${header}`, ...filtered.map((line) => `        ${line}`), "        break;", "      }"].join("\n");
  }

  private addCycles(lines: string[], expr: string | number): void {
    if (typeof expr === "number") lines.push(`state.cycles += ${expr};`);
    else lines.push(`state.cycles += ${expr};`);
  }

  /** Такты EA (word/long) по таблице MC68000 — для динамических MUL/DIV/CHK/битовых. */
  private eaTime(ea: M68kIrEa, size: 2 | 4 = 2): number {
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

  private halt(lines: string[], reason: string): void {
    lines.push(`state.stopReason = ${JSON.stringify(reason)};`);
    lines.push("state.halted = true;");
  }

  private indirectCheckCondition(check: M68kCoreIndirectCheck, target: string): string {
    if (check.check === "target-set") {
      if (check.resolvedTargets.length === 0) return "false";
      return check.resolvedTargets.map((address) => `${target} === ${hex(address)}`).join(" || ");
    }
    if (check.bounds.length === 0) return "false";
    return check.bounds
      .map((bounds) => `(${target} >= ${hex(bounds.startAddress)} && ${target} < ${hex(bounds.endAddress)})`)
      .join(" || ");
  }

  private emitBody(inst: M68kIrInstruction, lines: string[]): void {
    const size = inst.size;
    const mask = maskHex(size);
    switch (inst.kind) {
      case "move": {
        const value = this.readOperand(inst.src, size, lines);
        if (inst.moveAddress) {
          if (inst.dst.kind !== "areg") throw new Error("MOVEA destination must be areg");
          if (size === 2) {
            const v = this.tmp();
            lines.push(`const ${v} = _signExtend((${value}) & 0xffff, 16);`);
            lines.push(`state.a[${inst.dst.register}] = ${v} >>> 0;`);
          } else {
            lines.push(`state.a[${inst.dst.register}] = ${value} >>> 0;`);
          }
        } else {
          this.writeOperand(inst.dst, size, value, lines);
          lines.push(`_setLogicFlags(state, ${value}, ${size});`);
        }
        this.addCycles(lines, inst.cycles);
        return;
      }
      case "moveq": {
        lines.push(`state.d[${inst.register}] = ${hex(inst.immediate)};`);
        lines.push(`_setLogicFlags(state, state.d[${inst.register}], 4);`);
        this.addCycles(lines, inst.cycles);
        return;
      }
      case "alu": {
        const src = this.readOperand(inst.src, size, lines);
        const res = this.resolveEa(inst.dst, size, lines);
        const dst = this.readResolved(res, size, lines);
        switch (inst.operation) {
          case "add": {
            const r = this.tmp("_r");
            lines.push(`const ${r} = _setAddFlags(state, ${dst}, ${src}, ${size});`);
            this.writeResolved(res, size, r, lines);
            break;
          }
          case "sub": {
            const r = this.tmp("_r");
            lines.push(`const ${r} = _setSubFlags(state, ${dst}, ${src}, ${size});`);
            this.writeResolved(res, size, r, lines);
            break;
          }
          case "cmp": {
            lines.push(`_setSubFlags(state, ${dst}, ${src}, ${size}, false);`);
            break;
          }
          case "and":
          case "or":
          case "eor": {
            const r = this.tmp("_r");
            const symbol = inst.operation === "and" ? "&" : inst.operation === "or" ? "|" : "^";
            lines.push(`const ${r} = _setLogicFlags(state, ((${dst}) ${symbol} (${src})) >>> 0, ${size});`);
            this.writeResolved(res, size, r, lines);
            break;
          }
        }
        this.addCycles(lines, inst.cycles);
        return;
      }
      case "addressAlu": {
        const raw = this.readOperand(inst.src, size, lines);
        let value = raw;
        if (size === 2) {
          const v = this.tmp();
          lines.push(`const ${v} = _signExtend((${raw}) & 0xffff, 16) >>> 0;`);
          value = v;
        }
        if (inst.operation === "cmp") {
          lines.push(`_setSubFlags(state, state.a[${inst.areg}], ${value}, 4, false);`);
        } else {
          const symbol = inst.operation === "add" ? "+" : "-";
          lines.push(`state.a[${inst.areg}] = (state.a[${inst.areg}] ${symbol} (${value})) >>> 0;`);
        }
        this.addCycles(lines, inst.cycles);
        return;
      }
      case "addx": {
        const x = this.tmp("_x");
        lines.push(`const ${x} = _getFlag(state, 0x10);`);
        let src: string;
        let dst: string;
        if (inst.mode === "register") {
          src = this.tmp("_s");
          dst = this.tmp("_d");
          lines.push(`const ${src} = (state.d[${inst.srcReg}] & ${mask}) >>> 0;`);
          lines.push(`const ${dst} = (state.d[${inst.dstReg}] & ${mask}) >>> 0;`);
        } else {
          const stepFor = (reg: number): number => (size === 1 && reg === 7 ? 2 : size);
          src = this.tmp("_s");
          lines.push(`state.a[${inst.srcReg}] = (state.a[${inst.srcReg}] - ${stepFor(inst.srcReg)}) >>> 0;`);
          lines.push(`const ${src} = _readMem(state, memory, state.a[${inst.srcReg}], ${size});`);
          dst = this.tmp("_d");
          lines.push(`state.a[${inst.dstReg}] = (state.a[${inst.dstReg}] - ${stepFor(inst.dstReg)}) >>> 0;`);
          lines.push(`const ${dst} = _readMem(state, memory, state.a[${inst.dstReg}], ${size});`);
        }
        const result = this.tmp("_r");
        if (inst.operation === "add") {
          lines.push(`const ${result} = _setAddFlags(state, ${dst}, ${src}, ${size}, ${x}, true);`);
        } else {
          lines.push(`const ${result} = _setSubFlags(state, ${dst}, ${src}, ${size}, true, ${x}, true);`);
        }
        if (inst.mode === "register") {
          lines.push(
            `state.d[${inst.dstReg}] = ((state.d[${inst.dstReg}] & ~${mask}) | (${result} & ${mask})) >>> 0;`,
          );
        } else {
          lines.push(`_writeMem(state, memory, state.a[${inst.dstReg}], ${result}, ${size});`);
        }
        this.addCycles(lines, inst.cycles);
        return;
      }
      case "cmpm": {
        const stepFor = (reg: number): number => (size === 1 && reg === 7 ? 2 : size);
        const src = this.tmp("_s");
        const dst = this.tmp("_d");
        lines.push(`const ${src} = _readMem(state, memory, state.a[${inst.srcAreg}], ${size});`);
        lines.push(`state.a[${inst.srcAreg}] = (state.a[${inst.srcAreg}] + ${stepFor(inst.srcAreg)}) >>> 0;`);
        lines.push(`const ${dst} = _readMem(state, memory, state.a[${inst.dstAreg}], ${size});`);
        lines.push(`state.a[${inst.dstAreg}] = (state.a[${inst.dstAreg}] + ${stepFor(inst.dstAreg)}) >>> 0;`);
        lines.push(`_setSubFlags(state, ${dst}, ${src}, ${size}, false);`);
        this.addCycles(lines, inst.cycles);
        return;
      }
      case "bcd": {
        const x = this.tmp("_x");
        lines.push(`const ${x} = _getFlag(state, 0x10);`);
        let src: string;
        let dst: string;
        if (inst.mode === "register") {
          src = this.tmp("_s");
          dst = this.tmp("_d");
          lines.push(`const ${src} = state.d[${inst.srcReg}] & 0xff;`);
          lines.push(`const ${dst} = state.d[${inst.dstReg}] & 0xff;`);
        } else {
          const srcStep = inst.srcReg === 7 ? 2 : 1;
          const dstStep = inst.dstReg === 7 ? 2 : 1;
          src = this.tmp("_s");
          dst = this.tmp("_d");
          lines.push(`state.a[${inst.srcReg}] = (state.a[${inst.srcReg}] - ${srcStep}) >>> 0;`);
          lines.push(`const ${src} = _readMem(state, memory, state.a[${inst.srcReg}], 1) & 0xff;`);
          lines.push(`state.a[${inst.dstReg}] = (state.a[${inst.dstReg}] - ${dstStep}) >>> 0;`);
          lines.push(`const ${dst} = _readMem(state, memory, state.a[${inst.dstReg}], 1) & 0xff;`);
        }
        const result = this.tmp("_r");
        const helper = inst.operation === "sbcd" ? "_bcdSubtract" : "_bcdAdd";
        lines.push(`const ${result} = ${helper}(state, ${dst}, ${src}, ${x});`);
        if (inst.mode === "register") {
          lines.push(
            `state.d[${inst.dstReg}] = ((state.d[${inst.dstReg}] & ~0xff) | (${result} & 0xff)) >>> 0;`,
          );
        } else {
          lines.push(`_writeMem(state, memory, state.a[${inst.dstReg}], ${result}, 1);`);
        }
        this.addCycles(lines, inst.cycles);
        return;
      }
      case "nbcd": {
        const res = this.resolveEa(inst.dst, 1, lines);
        const value = this.readResolved(res, 1, lines);
        const r = this.tmp("_r");
        lines.push(`const ${r} = _bcdSubtract(state, 0, ${value}, _getFlag(state, 0x10) ? 1 : 0);`);
        this.writeResolved(res, 1, r, lines);
        this.addCycles(lines, inst.cycles);
        return;
      }
      case "unary": {
        const res = this.resolveEa(inst.dst, size, lines);
        if (inst.operation === "clr") {
          const r = this.tmp("_r");
          lines.push(`const ${r} = _setLogicFlags(state, 0, ${size});`);
          this.writeResolved(res, size, r, lines);
        } else if (inst.operation === "tst") {
          const value = this.readResolved(res, size, lines);
          lines.push(`_setLogicFlags(state, ${value}, ${size});`);
        } else {
          const value = this.readResolved(res, size, lines);
          if (inst.operation === "neg") {
            const r = this.tmp("_r");
            lines.push(`const ${r} = _setSubFlags(state, 0, ${value}, ${size});`);
            this.writeResolved(res, size, r, lines);
          } else if (inst.operation === "negx") {
            const r = this.tmp("_r");
            lines.push(`const ${r} = _setSubFlags(state, 0, ${value}, ${size}, true, _getFlag(state, 0x10), true);`);
            this.writeResolved(res, size, r, lines);
          } else if (inst.operation === "not") {
            const r = this.tmp("_r");
            lines.push(`const ${r} = _setLogicFlags(state, (~${value}) >>> 0, ${size});`);
            this.writeResolved(res, size, r, lines);
          } else {
            // tas: flags from old value, then set high bit
            lines.push(`_setLogicFlags(state, (${value}) & 0xff, 1);`);
            this.writeResolved(res, 1, `((${value}) | 0x80) & 0xff`, lines);
          }
        }
        this.addCycles(lines, inst.cycles);
        return;
      }
      case "ext": {
        const reg = inst.register;
        const v = this.tmp("_v");
        if (size === 2) {
          lines.push(`const ${v} = _signExtend(state.d[${reg}] & 0xff, 8);`);
          lines.push(`state.d[${reg}] = ((state.d[${reg}] & ~0xffff) | (${v} & 0xffff)) >>> 0;`);
        } else {
          lines.push(`const ${v} = _signExtend(state.d[${reg}] & 0xffff, 16);`);
          lines.push(`state.d[${reg}] = ${v} >>> 0;`);
        }
        lines.push(`_setLogicFlags(state, ${v}, ${size});`);
        this.addCycles(lines, inst.cycles);
        return;
      }
      case "swap": {
        const reg = inst.register;
        const v = this.tmp("_v");
        const s = this.tmp("_s");
        lines.push(`const ${v} = state.d[${reg}] >>> 0;`);
        lines.push(`const ${s} = ((((${v}) & 0xffff) << 16) | ((${v}) >>> 16)) >>> 0;`);
        lines.push(`state.d[${reg}] = ${s};`);
        lines.push(`_setLogicFlags(state, ${s}, 4);`);
        this.addCycles(lines, inst.cycles);
        return;
      }
      case "mul": {
        const raw = this.readOperand(inst.src, 2, lines);
        const reg = inst.dstReg;
        const result = this.tmp("_r");
        if (inst.signed) {
          lines.push(
            `const ${result} = ((_signExtend(state.d[${reg}] & 0xffff, 16) * _signExtend((${raw}) & 0xffff, 16)) >>> 0);`,
          );
        } else {
          lines.push(`const ${result} = (((state.d[${reg}] & 0xffff) * ((${raw}) & 0xffff)) >>> 0);`);
        }
        lines.push(`state.d[${reg}] = ${result};`);
        lines.push(`_setLogicFlags(state, ${result}, 4);`);
        lines.push(`state.cycles += ${this.eaTime(inst.src)} + _mulCycles(${inst.signed}, ${raw});`);
        return;
      }
      case "div": {
        const raw = this.readOperand(inst.src, 2, lines);
        const reg = inst.dstReg;
        const divisor = this.tmp("_div");
        const dividend = this.tmp("_dd");
        if (inst.signed) {
          lines.push(`const ${divisor} = _signExtend((${raw}) & 0xffff, 16);`);
          lines.push(`if (${divisor} === 0) { state.cycles += 4; state.stopReason = "division-by-zero"; state.halted = true; break; }`);
          lines.push(`const ${dividend} = state.d[${reg}] | 0;`);
          const q = this.tmp("_q");
          lines.push(`const ${q} = Math.trunc(${dividend} / ${divisor});`);
          lines.push(`if (${q} < -32768 || ${q} > 32767) {`);
          lines.push("  _setFlag(state, 0x8, true); _setFlag(state, 0x4, false); _setFlag(state, 0x2, true); _setFlag(state, 0x1, false);");
          lines.push("} else {");
          lines.push(`  const _rem = ${dividend} % ${divisor};`);
          lines.push(`  state.d[${reg}] = (((_rem & 0xffff) << 16) | (${q} & 0xffff)) >>> 0;`);
          lines.push("  _setFlag(state, 0x2, false); _setFlag(state, 0x1, false);");
          lines.push(`  _setFlag(state, 0x8, (((${q}) & 0xffff) >>> 15) !== 0);`);
          lines.push(`  _setFlag(state, 0x4, ((${q}) & 0xffff) === 0);`);
          lines.push("}");
        } else {
          lines.push(`const ${divisor} = (${raw}) & 0xffff;`);
          lines.push(`if (${divisor} === 0) { state.cycles += 4; state.stopReason = "division-by-zero"; state.halted = true; break; }`);
          lines.push(`const ${dividend} = state.d[${reg}] >>> 0;`);
          const q = this.tmp("_q");
          lines.push(`const ${q} = Math.floor(${dividend} / ${divisor});`);
          lines.push(`if (${q} > 0xffff) {`);
          lines.push("  _setFlag(state, 0x8, true); _setFlag(state, 0x4, false); _setFlag(state, 0x2, true); _setFlag(state, 0x1, false);");
          lines.push("} else {");
          lines.push(`  const _rem = ${dividend} % ${divisor};`);
          lines.push(`  state.d[${reg}] = (((_rem & 0xffff) << 16) | (${q} & 0xffff)) >>> 0;`);
          lines.push("  _setFlag(state, 0x2, false); _setFlag(state, 0x1, false);");
          lines.push(`  _setFlag(state, 0x8, (((${q}) & 0xffff) >>> 15) !== 0);`);
          lines.push(`  _setFlag(state, 0x4, ((${q}) & 0xffff) === 0);`);
          lines.push("}");
        }
        lines.push(`state.cycles += ${this.eaTime(inst.src)} + _divCycles(${inst.signed}, ${dividend}, ${divisor});`);
        return;
      }
      case "shift": {
        const typeCode = inst.type === "as" ? 0 : inst.type === "ls" ? 1 : inst.type === "rox" ? 2 : 3;
        const left = inst.direction === "left";
        if (inst.memory) {
          const res = this.resolveEa(inst.dst, 2, lines);
          const value = this.readResolved(res, 2, lines);
          const r = this.tmp("_r");
          lines.push(`const ${r} = _shiftValue(state, ${typeCode}, ${left}, ${value}, 2, 1);`);
          this.writeResolved(res, 2, r, lines);
          this.addCycles(lines, inst.cycles);
        } else {
          if (inst.dst.kind !== "dreg") throw new Error("Register shift requires Dn destination");
          const reg = inst.dst.register;
          const count = this.tmp("_cnt");
          if (inst.countKind === "register") {
            lines.push(`const ${count} = state.d[${inst.countReg}] & 63;`);
          } else {
            lines.push(`const ${count} = ${inst.count};`);
          }
          const r = this.tmp("_r");
          lines.push(`const ${r} = _shiftValue(state, ${typeCode}, ${left}, state.d[${reg}], ${size}, ${count});`);
          lines.push(`state.d[${reg}] = ((state.d[${reg}] & ~${mask}) | (${r} & ${mask})) >>> 0;`);
          lines.push(`state.cycles += ${size === 4 ? 8 : 6} + 2 * ${count};`);
          if (inst.countKind === "register") {
            lines.push(`if (${count} !== 0 && state.cycles >= state.refreshCycles) state.refreshCycles += 128;`);
          }
        }
        return;
      }
      case "bit": {
        const res = this.resolveEa(inst.dst, 1, lines);
        const bitNumber =
          inst.dynamic && inst.bitReg !== undefined ? `(state.d[${inst.bitReg}] >>> 0)` : `${inst.bit ?? 0}`;
        let dnBitName: string | null = null;
        if (res.kind === "d") {
          const reg = res.reg ?? 0;
          const bit = this.tmp("_bit");
          const value = this.tmp("_val");
          const old = this.tmp("_old");
          dnBitName = bit;
          lines.push(`const ${bit} = (${bitNumber}) & 31;`);
          lines.push(`const ${value} = state.d[${reg}] >>> 0;`);
          lines.push(`const ${old} = (${value} >>> ${bit}) & 1;`);
          lines.push(`_setFlag(state, 0x4, ${old} === 0);`);
          if (inst.operation === "bchg") lines.push(`state.d[${reg}] = (${value} ^ (1 << ${bit})) >>> 0;`);
          else if (inst.operation === "bclr") lines.push(`state.d[${reg}] = (${value} & ~(1 << ${bit})) >>> 0;`);
          else if (inst.operation === "bset") lines.push(`state.d[${reg}] = (${value} | (1 << ${bit})) >>> 0;`);
        } else {
          const value = this.readResolved(res, 1, lines);
          const bit = this.tmp("_bit");
          const old = this.tmp("_old");
          lines.push(`const ${bit} = (${bitNumber}) & 7;`);
          lines.push(`const ${old} = (${value} >>> ${bit}) & 1;`);
          lines.push(`_setFlag(state, 0x4, ${old} === 0);`);
          if (inst.operation === "bchg") this.writeResolved(res, 1, `(${value}) ^ (1 << ${bit})`, lines);
          else if (inst.operation === "bclr") this.writeResolved(res, 1, `(${value}) & ~(1 << ${bit})`, lines);
          else if (inst.operation === "bset") this.writeResolved(res, 1, `(${value}) | (1 << ${bit})`, lines);
        }
        this.addCycles(lines, inst.cycles);
        if (dnBitName !== null && inst.operation !== "btst") {
          lines.push(`if (${dnBitName} >= 16) state.cycles += 2;`);
        }
        return;
      }
      case "moveToCcr": {
        const value = this.readOperand(inst.src, 2, lines);
        lines.push(`state.sr = (state.sr & ~0x1f) | ((${value}) & 0x1f);`);
        this.addCycles(lines, inst.cycles);
        return;
      }
      case "moveToSr": {
        const value = this.readOperand(inst.src, 2, lines);
        lines.push(`_writeSr(state, ${value});`);
        this.addCycles(lines, inst.cycles);
        return;
      }
      case "moveFromSr": {
        this.writeOperand(inst.dst, 2, "state.sr & 0xffff", lines);
        this.addCycles(lines, inst.cycles);
        return;
      }
      case "moveUsp": {
        if (inst.direction === "toUsp") lines.push(`state.usp = state.a[${inst.areg}] >>> 0;`);
        else lines.push(`state.a[${inst.areg}] = state.usp >>> 0;`);
        this.addCycles(lines, inst.cycles);
        return;
      }
      case "logicToStatus": {
        if (inst.target === "ccr") {
          const symbol = inst.operation === "and" ? "&" : inst.operation === "or" ? "|" : "^";
          lines.push(`state.sr = (state.sr & ~0x1f) | (((state.sr & 0xff) ${symbol} (${inst.immediate & 0xff})) & 0x1f);`);
        } else {
          const symbol = inst.operation === "and" ? "&" : inst.operation === "or" ? "|" : "^";
          lines.push(`_writeSr(state, (state.sr ${symbol} ${inst.immediate}) & 0xffff);`);
        }
        this.addCycles(lines, inst.cycles);
        return;
      }
      case "exg": {
        const t = this.tmp("_t");
        if (inst.mode === "dd") {
          lines.push(`const ${t} = state.d[${inst.rx}];`);
          lines.push(`state.d[${inst.rx}] = state.d[${inst.ry}];`);
          lines.push(`state.d[${inst.ry}] = ${t};`);
        } else if (inst.mode === "aa") {
          lines.push(`const ${t} = state.a[${inst.rx}];`);
          lines.push(`state.a[${inst.rx}] = state.a[${inst.ry}];`);
          lines.push(`state.a[${inst.ry}] = ${t};`);
        } else {
          lines.push(`const ${t} = state.d[${inst.rx}];`);
          lines.push(`state.d[${inst.rx}] = state.a[${inst.ry}];`);
          lines.push(`state.a[${inst.ry}] = ${t};`);
        }
        this.addCycles(lines, inst.cycles);
        return;
      }
      case "link": {
        const old = this.tmp("_old");
        lines.push(`const ${old} = state.a[${inst.areg}] >>> 0;`);
        lines.push("state.a[7] = (state.a[7] - 4) >>> 0;");
        lines.push(`_writeMem(state, memory, state.a[7], ${old}, 4);`);
        lines.push(`state.a[${inst.areg}] = state.a[7];`);
        lines.push(`state.a[7] = (state.a[7] + (${inst.displacement})) >>> 0;`);
        this.addCycles(lines, inst.cycles);
        return;
      }
      case "unlk": {
        const value = this.tmp("_v");
        lines.push(`state.a[7] = state.a[${inst.areg}] >>> 0;`);
        lines.push(`const ${value} = _readMem(state, memory, state.a[7], 4);`);
        lines.push("state.a[7] = (state.a[7] + 4) >>> 0;");
        lines.push(`state.a[${inst.areg}] = ${value} >>> 0;`);
        this.addCycles(lines, inst.cycles);
        return;
      }
      case "movem": {
        const maskValue = inst.mask & 0xffff;
        if (inst.direction === "toMemory") {
          if (inst.ea.kind === "predec") {
            const an = inst.ea.register;
            const savedA = this.tmp("_savedA");
            const savedD = this.tmp("_savedD");
            lines.push(`const ${savedA} = state.a.slice();`);
            lines.push(`const ${savedD} = state.d.slice();`);
            lines.push("for (let i = 0; i < 16; i++) {");
            lines.push(`  if ((${hex(maskValue)} & (1 << i)) === 0) continue;`);
            lines.push("  const targetReg = i < 8 ? 7 - i : 15 - i;");
            lines.push(`  const value = i < 8 ? ${savedA}[targetReg] : ${savedD}[targetReg];`);
            lines.push(`  state.a[${an}] = (state.a[${an}] - ${size}) >>> 0;`);
            lines.push(`  _writeMem(state, memory, state.a[${an}], value, ${size});`);
            lines.push("}");
          } else {
            const base = this.needAddress(inst.ea, size, lines);
            const address = this.tmp("_addr");
            lines.push(`let ${address} = ${base} >>> 0;`);
            lines.push("for (let i = 0; i < 16; i++) {");
            lines.push(`  if ((${hex(maskValue)} & (1 << i)) === 0) continue;`);
            lines.push(`  const value = i < 8 ? state.d[i] : state.a[i - 8];`);
            lines.push(`  _writeMem(state, memory, ${address}, value, ${size});`);
            lines.push(`  ${address} = (${address} + ${size}) >>> 0;`);
            lines.push("}");
          }
        } else {
          const isPostinc = inst.ea.kind === "postinc";
          let address: string;
          if (isPostinc) {
            if (inst.ea.kind !== "postinc") throw new Error("unreachable");
            address = this.tmp("_addr");
            lines.push(`let ${address} = state.a[${inst.ea.register}] >>> 0;`);
          } else {
            const base = this.needAddress(inst.ea, size, lines);
            address = this.tmp("_addr");
            lines.push(`let ${address} = ${base} >>> 0;`);
          }
          lines.push("for (let i = 0; i < 16; i++) {");
          lines.push(`  if ((${hex(maskValue)} & (1 << i)) === 0) continue;`);
          lines.push(`  const raw = _readMem(state, memory, ${address}, ${size});`);
          lines.push(size === 2 ? "  const value = _signExtend(raw & 0xffff, 16) >>> 0;" : "  const value = raw >>> 0;");
          lines.push("  if (i < 8) state.d[i] = value; else state.a[i - 8] = value;");
          lines.push(`  ${address} = (${address} + ${size}) >>> 0;`);
          lines.push("}");
          if (isPostinc && inst.ea.kind === "postinc") {
            lines.push(`state.a[${inst.ea.register}] = ${address};`);
          }
        }
        this.addCycles(lines, inst.cycles);
        return;
      }
      case "movep": {
        const base = this.tmp("_base");
        lines.push(`const ${base} = (state.a[${inst.areg}] + (${inst.displacement})) >>> 0;`);
        const count = size === 4 ? 4 : 2;
        if (inst.direction === "fromMemory") {
          const value = this.tmp("_mp");
          lines.push(`let ${value} = 0;`);
          for (let i = 0; i < count; i++) {
            lines.push(`const _b${i} = _readMem(state, memory, ${base} + ${i * 2}, 1);`);
            lines.push(`${value} = ((${value} << 8) | _b${i}) >>> 0;`);
          }
          if (size === 2) {
            lines.push(
              `state.d[${inst.dreg}] = ((state.d[${inst.dreg}] & ~0xffff) | (${value} & 0xffff)) >>> 0;`,
            );
          } else {
            lines.push(`state.d[${inst.dreg}] = ${value};`);
          }
        } else {
          const value = this.tmp("_mp");
          lines.push(`const ${value} = state.d[${inst.dreg}] >>> 0;`);
          for (let i = 0; i < count; i++) {
            const shift = (count - 1 - i) * 8;
            lines.push(
              `_writeMem(state, memory, ${base} + ${i * 2}, (${value} >>> ${shift}) & 0xff, 1);`,
            );
          }
        }
        this.addCycles(lines, inst.cycles);
        return;
      }
      case "chk": {
        const raw = this.readOperand(inst.src, 2, lines);
        const bound = this.tmp("_bound");
        const value = this.tmp("_value");
        lines.push(`const ${bound} = _signExtend((${raw}) & 0xffff, 16);`);
        lines.push(`const ${value} = _signExtend(state.d[${inst.register}] & 0xffff, 16);`);
        lines.push(`_setFlag(state, 0x4, ${value} === 0);`);
        lines.push("_setFlag(state, 0x2, false);");
        lines.push("_setFlag(state, 0x1, false);");
        lines.push(`_setFlag(state, 0x8, ${value} < 0);`);
        lines.push(`if (${value} < 0 || ${value} > ${bound}) {`);
        this.addCycles(lines, inst.cycles);
        lines.push(`  state.cycles += ${value} < 0 ? 30 : 28;`);
        lines.push("  state.stopReason = \"trap\"; state.halted = true;");
        lines.push("} else {");
        this.addCycles(lines, inst.cycles);
        lines.push("}");
        return;
      }
      case "branch": {
        if (inst.condition === 0) {
          lines.push(`state.pc = ${hex(inst.target)};`);
          this.addCycles(lines, 10);
        } else if (inst.condition === 1) {
          lines.push("state.a[7] = (state.a[7] - 4) >>> 0;");
          lines.push("_writeMem(state, memory, state.a[7], state.pc, 4);");
          lines.push(`state.pc = ${hex(inst.target)};`);
          this.addCycles(lines, 18);
        } else {
          lines.push(`if (_condition(state, ${inst.condition})) {`);
          lines.push(`  state.pc = ${hex(inst.target)};`);
          this.addCycles(lines, 10);
          lines.push("} else {");
          this.addCycles(lines, inst.width === "w" ? 12 : 8);
          lines.push("}");
        }
        return;
      }
      case "dbcc": {
        lines.push(`if (!_condition(state, ${inst.condition})) {`);
        lines.push(`  const _low = ((state.d[${inst.register}] & 0xffff) - 1) & 0xffff;`);
        lines.push(`  state.d[${inst.register}] = ((state.d[${inst.register}] & 0xffff0000) | _low) >>> 0;`);
        lines.push(`  if (_low !== 0xffff) { state.pc = ${hex(inst.target)}; state.cycles += 10; } else { state.cycles += 14; }`);
        lines.push("} else { state.cycles += 12; }");
        return;
      }
      case "scc": {
        lines.push(`const _ccv = _condition(state, ${inst.condition});`);
        this.writeOperand(inst.dst, 1, "_ccv ? 0xff : 0x00", lines);
        this.addCycles(lines, inst.cycles);
        if (inst.dst.kind === "dreg") lines.push("if (_ccv) state.cycles += 2;");
        return;
      }
      case "jump": {
        const target = this.needAddress(inst.target, 4, lines);
        const check = this.indirectChecks.get(inst.address);
        let pcExpr = target;
        if (check) {
          const masked = this.tmp("_jt");
          lines.push(`const ${masked} = (${target}) & 0xffffff;`);
          lines.push(
            `if (!(${this.indirectCheckCondition(check, masked)})) throw new M68kCoreFault("indirect-bounds");`,
          );
          pcExpr = masked;
        }
        if (inst.isCall) {
          lines.push("state.a[7] = (state.a[7] - 4) >>> 0;");
          lines.push("_writeMem(state, memory, state.a[7], state.pc, 4);");
        }
        lines.push(`state.pc = ${pcExpr} >>> 0;`);
        this.addCycles(lines, inst.cycles);
        return;
      }
      case "lea": {
        const address = this.needAddress(inst.src, 4, lines);
        lines.push(`state.a[${inst.areg}] = ${address} >>> 0;`);
        this.addCycles(lines, inst.cycles);
        return;
      }
      case "pea": {
        const address = this.needAddress(inst.src, 4, lines);
        lines.push("state.a[7] = (state.a[7] - 4) >>> 0;");
        lines.push(`_writeMem(state, memory, state.a[7], ${address} >>> 0, 4);`);
        this.addCycles(lines, inst.cycles);
        return;
      }
      case "rts": {
        const value = this.tmp("_ret");
        lines.push(`const ${value} = _readMem(state, memory, state.a[7], 4);`);
        lines.push("state.a[7] = (state.a[7] + 4) >>> 0;");
        lines.push(`state.pc = ${value} >>> 0;`);
        this.addCycles(lines, 16);
        lines.push(`if (${value} === 0) { state.stopReason = "returned"; state.halted = true; }`);
        return;
      }
      case "rte": {
        const sr = this.tmp("_sr");
        const pc = this.tmp("_pc");
        lines.push(`const ${sr} = _readMem(state, memory, state.a[7], 2) & 0xffff;`);
        lines.push("state.a[7] = (state.a[7] + 2) >>> 0;");
        lines.push(`const ${pc} = _readMem(state, memory, state.a[7], 4) >>> 0;`);
        lines.push("state.a[7] = (state.a[7] + 4) >>> 0;");
        lines.push(`_writeSr(state, ${sr} & 0xffff);`);
        lines.push(`state.pc = ${pc};`);
        this.addCycles(lines, 20);
        return;
      }
      case "rtr": {
        const ccr = this.tmp("_ccr");
        const pc = this.tmp("_pc");
        lines.push(`const ${ccr} = _readMem(state, memory, state.a[7], 2) & 0xffff;`);
        lines.push("state.a[7] = (state.a[7] + 2) >>> 0;");
        lines.push(`state.sr = (state.sr & ~0x1f) | (${ccr} & 0x1f);`);
        lines.push(`const ${pc} = _readMem(state, memory, state.a[7], 4) >>> 0;`);
        lines.push("state.a[7] = (state.a[7] + 4) >>> 0;");
        lines.push(`state.pc = ${pc};`);
        this.addCycles(lines, 20);
        return;
      }
      case "nop": {
        this.addCycles(lines, 4);
        return;
      }
      case "reset": {
        this.addCycles(lines, 132);
        return;
      }
      case "stop": {
        lines.push(`_writeSr(state, ${inst.immediate} & 0xffff);`);
        this.addCycles(lines, 4);
        this.halt(lines, "stop");
        return;
      }
      case "trapv": {
        lines.push("if ((state.sr & 0x2) !== 0) {");
        this.addCycles(lines, 34);
        lines.push("  state.stopReason = \"trap\"; state.halted = true;");
        lines.push("} else {");
        this.addCycles(lines, 4);
        lines.push("}");
        return;
      }
      case "trap": {
        this.addCycles(lines, inst.cycles);
        this.halt(lines, "trap");
        return;
      }
      case "illegal": {
        this.addCycles(lines, inst.cycles);
        this.halt(lines, "illegal");
        return;
      }
      case "exception": {
        this.addCycles(lines, inst.cycles);
        this.halt(lines, inst.reason);
        return;
      }
      case "unsupported": {
        this.halt(lines, "unsupported-opcode");
        return;
      }
    }
  }
}

export interface M68kTsBodyEmitterOptions {
  indirectChecks?: readonly M68kCoreIndirectCheck[];
}

/** Этап 14.1: эмиттер тела IR-инструкций для читаемого TS по функциям/подсистемам. */
export class M68kTsBodyEmitter {
  private readonly emitter: TsEmitter;

  constructor(options: M68kTsBodyEmitterOptions = {}) {
    this.emitter = new TsEmitter(null, options.indirectChecks ?? []);
  }

  /** Строки кода инструкции (семантика флагов/EA/тактов как в точном TS-бэкенде). */
  emitBody(inst: M68kIrInstruction, options: { linear?: boolean } = {}): string[] {
    const lines = this.emitter.emitBodyLines(inst);
    if (!options.linear) return lines;
    // В точном бэкенде `break` внутри `case` завершает диспетчер; в линейной функции — возврат.
    return lines.map((line) => line.replace(/\bbreak;\s*\}/g, "return; }"));
  }
}

/** Генерирует читаемый TS-модуль с точной семантикой флагов из M68k IR. */
export function emitM68kTypeScript(program: M68kIrProgram, options: M68kTsBackendOptions = {}): string {
  return emitM68kCoreTypeScript(program, options);
}

/** Генерирует читаемый TS-модуль из общего вида программы (окно IR или связанная программа 11.2). */
export function emitM68kCoreTypeScript(program: M68kCoreProgram, options: M68kTsBackendOptions = {}): string {
  const header = options.title ? `// ${options.title.replace(/\r?\n/g, " ")}\n` : "";
  return header + new TsEmitter(program, options.indirectChecks ?? []).generate();
}

// Для документации/потребителей: соответствие служебных масок флагов.
export const M68K_TS_FLAG_MASKS = CONDITION_MASKS;
