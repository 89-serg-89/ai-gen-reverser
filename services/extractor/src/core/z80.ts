// Этап 9.4: детерминированный Z80 для звукового сопроцессора Sega Genesis.
// Реализовано документированное подмножество Z80 (включая CB/ED/DD/FD/DDCB/FDCB):
// загрузка/сохранение регистров, 8/16-битная арифметика и логика, сдвиги/вращения,
// строковые операции, I/O (IN/OUT, INI/OUTI/INIR/OTIR), прерывания IM 0/1/2, HALT, EI/DI.
// Неопределённые/недокументированные опкоды трактуются как NOP и учитываются в счётчике.
// Такты приближённые, но детерминированные.

export interface Z80Bus {
  read8(address: number): number;
  write8(address: number, value: number): void;
  in8(port: number): number;
  out8(port: number, value: number): void;
}

const FLAG_C = 0x01;
const FLAG_N = 0x02;
const FLAG_PV = 0x04;
const FLAG_X = 0x08;
const FLAG_H = 0x10;
const FLAG_Y = 0x20;
const FLAG_Z = 0x40;
const FLAG_S = 0x80;

const PARITY = new Uint8Array(256);
for (let i = 0; i < 256; i++) {
  let v = i;
  let bits = 0;
  while (v) {
    bits ^= v & 1;
    v >>>= 1;
  }
  PARITY[i] = bits === 0 ? FLAG_PV : 0;
}

const CONDITION = (f: number, cc: number): boolean => {
  switch (cc & 7) {
    case 0:
      return (f & FLAG_Z) === 0; // NZ
    case 1:
      return (f & FLAG_Z) !== 0; // Z
    case 2:
      return (f & FLAG_C) === 0; // NC
    case 3:
      return (f & FLAG_C) !== 0; // C
    case 4:
      return (f & FLAG_PV) === 0; // PO
    case 5:
      return (f & FLAG_PV) !== 0; // PE
    case 6:
      return (f & FLAG_S) === 0; // P
    default:
      return (f & FLAG_S) !== 0; // M
  }
};

function szp(value: number): number {
  const v = value & 0xff;
  return (v & 0x80 ? FLAG_S : 0) | (v === 0 ? FLAG_Z : 0) | PARITY[v] | (v & (FLAG_X | FLAG_Y));
}

function add8(a: number, value: number, carry: number): { result: number; flags: number } {
  const x = a & 0xff;
  const y = value & 0xff;
  const sum = x + y + carry;
  const result = sum & 0xff;
  let flags = 0;
  if (result & 0x80) flags |= FLAG_S;
  if (result === 0) flags |= FLAG_Z;
  if ((x ^ y ^ result) & 0x10) flags |= FLAG_H;
  if (((x ^ result) & (y ^ result)) & 0x80) flags |= FLAG_PV;
  if (sum > 0xff) flags |= FLAG_C;
  flags |= result & (FLAG_X | FLAG_Y);
  return { result, flags };
}

function sub8(a: number, value: number, carry: number): { result: number; flags: number } {
  const x = a & 0xff;
  const y = value & 0xff;
  const diff = x - y - carry;
  const result = diff & 0xff;
  let flags = FLAG_N;
  if (result & 0x80) flags |= FLAG_S;
  if (result === 0) flags |= FLAG_Z;
  if ((x ^ y ^ result) & 0x10) flags |= FLAG_H;
  if (((x ^ y) & (x ^ result)) & 0x80) flags |= FLAG_PV;
  if (diff < 0) flags |= FLAG_C;
  flags |= result & (FLAG_X | FLAG_Y);
  return { result, flags };
}

function inc8(a: number): { result: number; flags: number } {
  const x = a & 0xff;
  const result = (x + 1) & 0xff;
  let flags = 0;
  if (result & 0x80) flags |= FLAG_S;
  if (result === 0) flags |= FLAG_Z;
  if ((x & 0x0f) === 0x0f) flags |= FLAG_H;
  if (x === 0x7f) flags |= FLAG_PV;
  flags |= result & (FLAG_X | FLAG_Y);
  return { result, flags };
}

function dec8(a: number): { result: number; flags: number } {
  const x = a & 0xff;
  const result = (x - 1) & 0xff;
  let flags = FLAG_N;
  if (result & 0x80) flags |= FLAG_S;
  if (result === 0) flags |= FLAG_Z;
  if ((x & 0x0f) === 0x00) flags |= FLAG_H;
  if (x === 0x80) flags |= FLAG_PV;
  flags |= result & (FLAG_X | FLAG_Y);
  return { result, flags };
}

function add16(a: number, b: number): { result: number; flags: number } {
  const result = (a + b) & 0xffff;
  // ADD HL,rr сохраняет S/Z/PV, меняет H/C/N и undocumented X/Y из старшего байта.
  const flags = ((result >> 8) & (FLAG_X | FLAG_Y)) | ((a & 0x0fff) + (b & 0x0fff) > 0x0fff ? FLAG_H : 0) | (a + b > 0xffff ? FLAG_C : 0);
  return { result, flags };
}

function adc16(a: number, b: number, carry: number): { result: number; flags: number } {
  const x = a & 0xffff;
  const y = b & 0xffff;
  const sum = x + y + carry;
  const result = sum & 0xffff;
  let flags = 0;
  if (result & 0x8000) flags |= FLAG_S;
  if (result === 0) flags |= FLAG_Z;
  if ((x ^ y ^ result) & 0x1000) flags |= FLAG_H;
  if (((x ^ result) & (y ^ result)) & 0x8000) flags |= FLAG_PV;
  if (sum > 0xffff) flags |= FLAG_C;
  flags |= (result >> 8) & (FLAG_X | FLAG_Y);
  return { result, flags };
}

function sbc16(a: number, b: number, carry: number): { result: number; flags: number } {
  const x = a & 0xffff;
  const y = b & 0xffff;
  const diff = x - y - carry;
  const result = diff & 0xffff;
  let flags = FLAG_N;
  if (result & 0x8000) flags |= FLAG_S;
  if (result === 0) flags |= FLAG_Z;
  if ((x ^ y ^ result) & 0x1000) flags |= FLAG_H;
  if (((x ^ y) & (x ^ result)) & 0x8000) flags |= FLAG_PV;
  if (diff < 0) flags |= FLAG_C;
  flags |= (result >> 8) & (FLAG_X | FLAG_Y);
  return { result, flags };
}

export class Z80Cpu {
  a = 0;
  f = 0;
  b = 0;
  c = 0;
  d = 0;
  e = 0;
  h = 0;
  l = 0;
  ix = 0;
  iy = 0;
  sp = 0xffff;
  pc = 0;
  i = 0;
  r = 0;
  iff1 = false;
  iff2 = false;
  im = 0;
  halted = false;
  /** Задержка EI: прерывание принимается только после следующей инструкции. */
  private eiDelay = 0;
  /** Запросы прерываний (маска/немаскируемое). */
  private pendingInt = false;
  private pendingNmi = false;
  /** Порт/данные для IM2 (обычно 0xFF). */
  intDataBus = 0xff;
  cycles = 0;
  steps = 0;
  unsupportedOpcodes = 0;
  readonly unsupportedSeen = new Set<number>();

  /** Временное состояние текущей инструкции: индексный регистр и displacement. */
  private indexMode: "none" | "ix" | "iy" = "none";
  private disp: number | null = null;

  constructor(private readonly bus: Z80Bus) {}

  reset(): void {
    this.a = 0;
    this.f = 0;
    this.b = 0;
    this.c = 0;
    this.d = 0;
    this.e = 0;
    this.h = 0;
    this.l = 0;
    this.ix = 0;
    this.iy = 0;
    this.sp = 0xffff;
    this.pc = 0;
    this.i = 0;
    this.r = 0;
    this.iff1 = false;
    this.iff2 = false;
    this.im = 0;
    this.halted = false;
    this.eiDelay = 0;
    this.pendingInt = false;
    this.pendingNmi = false;
    this.cycles = 0;
    this.steps = 0;
    this.indexMode = "none";
    this.disp = null;
  }

  requestInterrupt(): void {
    this.pendingInt = true;
  }

  requestNmi(): void {
    this.pendingNmi = true;
  }

  clearInterrupt(): void {
    this.pendingInt = false;
  }

  get iff(): boolean {
    return this.iff1;
  }

  private read8(address: number): number {
    return this.bus.read8(address & 0xffff) & 0xff;
  }

  private write8(address: number, value: number): void {
    this.bus.write8(address & 0xffff, value & 0xff);
  }

  private fetch8(): number {
    const value = this.read8(this.pc);
    this.pc = (this.pc + 1) & 0xffff;
    return value;
  }

  private fetch16(): number {
    const lo = this.fetch8();
    const hi = this.fetch8();
    return lo | (hi << 8);
  }

  private read16(address: number): number {
    const lo = this.read8(address);
    const hi = this.read8((address + 1) & 0xffff);
    return lo | (hi << 8);
  }

  private write16(address: number, value: number): void {
    this.write8(address, value & 0xff);
    this.write8((address + 1) & 0xffff, (value >> 8) & 0xff);
  }

  private push16(value: number): void {
    this.sp = (this.sp - 1) & 0xffff;
    this.write8(this.sp, (value >> 8) & 0xff);
    this.sp = (this.sp - 1) & 0xffff;
    this.write8(this.sp, value & 0xff);
  }

  private pop16(): number {
    const lo = this.read8(this.sp);
    this.sp = (this.sp + 1) & 0xffff;
    const hi = this.read8(this.sp);
    this.sp = (this.sp + 1) & 0xffff;
    return lo | (hi << 8);
  }

  private getFlag(mask: number): number {
    return this.f & mask ? 1 : 0;
  }

  private setFlags(flags: number, mask = 0xff): void {
    this.f = (this.f & ~mask) | (flags & mask);
  }

  private getAF(): number {
    return (this.a << 8) | this.f;
  }

  private setAF(value: number): void {
    this.a = (value >> 8) & 0xff;
    this.f = value & 0xff;
  }

  private getPair(left: number, right: number): number {
    return (left << 8) | right;
  }

  private getIXReg(): number {
    return this.indexMode === "iy" ? this.iy : this.ix;
  }

  private setIXReg(value: number): void {
    const v = value & 0xffff;
    if (this.indexMode === "iy") this.iy = v;
    else this.ix = v;
  }

  private getHL(): number {
    return this.indexMode === "none" ? this.getPair(this.h, this.l) : this.getIXReg();
  }

  private setHL(value: number): void {
    const v = value & 0xffff;
    if (this.indexMode === "none") {
      this.h = (v >> 8) & 0xff;
      this.l = v & 0xff;
    } else {
      this.setIXReg(v);
    }
  }

  private getRR(rr: number): number {
    switch (rr & 3) {
      case 0:
        return this.getPair(this.b, this.c);
      case 1:
        return this.getPair(this.d, this.e);
      case 2:
        return this.getHL();
      default:
        return this.sp;
    }
  }

  private setRR(rr: number, value: number): void {
    const v = value & 0xffff;
    switch (rr & 3) {
      case 0:
        this.b = (v >> 8) & 0xff;
        this.c = v & 0xff;
        break;
      case 1:
        this.d = (v >> 8) & 0xff;
        this.e = v & 0xff;
        break;
      case 2:
        this.setHL(v);
        break;
      default:
        this.sp = v;
        break;
    }
  }

  /** Адрес (HL)/(IX+d)/(IY+d); displacement читается один раз на инструкцию. */
  private hlAddress(): number {
    if (this.indexMode === "none") return this.getPair(this.h, this.l);
    if (this.disp === null) {
      const raw = this.fetch8();
      this.disp = raw;
    }
    const d = this.disp >= 0x80 ? this.disp - 0x100 : this.disp;
    return (this.getIXReg() + d) & 0xffff;
  }

  private readR(r: number): number {
    switch (r & 7) {
      case 0:
        return this.b;
      case 1:
        return this.c;
      case 2:
        return this.d;
      case 3:
        return this.e;
      case 4:
        return this.indexMode === "none" ? this.h : (this.getIXReg() >> 8) & 0xff;
      case 5:
        return this.indexMode === "none" ? this.l : this.getIXReg() & 0xff;
      case 6:
        return this.read8(this.hlAddress());
      default:
        return this.a;
    }
  }

  private writeR(r: number, value: number): void {
    const v = value & 0xff;
    switch (r & 7) {
      case 0:
        this.b = v;
        break;
      case 1:
        this.c = v;
        break;
      case 2:
        this.d = v;
        break;
      case 3:
        this.e = v;
        break;
      case 4:
        if (this.indexMode === "none") this.h = v;
        else this.setIXReg((v << 8) | (this.getIXReg() & 0xff));
        break;
      case 5:
        if (this.indexMode === "none") this.l = v;
        else this.setIXReg((this.getIXReg() & 0xff00) | v);
        break;
      case 6:
        this.write8(this.hlAddress(), v);
        break;
      default:
        this.a = v;
        break;
    }
  }

  /** Чтение/запись 8-битного регистра без индексной подстановки H/L (для DD/FD с (IX+d)). */
  private readRNoIndex(r: number): number {
    switch (r & 7) {
      case 0:
        return this.b;
      case 1:
        return this.c;
      case 2:
        return this.d;
      case 3:
        return this.e;
      case 4:
        return this.h;
      case 5:
        return this.l;
      case 6:
        return this.read8(this.getPair(this.h, this.l));
      default:
        return this.a;
    }
  }

  private writeRNoIndex(r: number, value: number): void {
    const v = value & 0xff;
    switch (r & 7) {
      case 0:
        this.b = v;
        break;
      case 1:
        this.c = v;
        break;
      case 2:
        this.d = v;
        break;
      case 3:
        this.e = v;
        break;
      case 4:
        this.h = v;
        break;
      case 5:
        this.l = v;
        break;
      case 6:
        this.write8(this.getPair(this.h, this.l), v);
        break;
      default:
        this.a = v;
        break;
    }
  }

  private alu8(op: number, value: number): void {
    const v = value & 0xff;
    const carry = this.getFlag(FLAG_C);
    switch (op & 7) {
      case 0: {
        const r = add8(this.a, v, 0);
        this.a = r.result;
        this.f = r.flags;
        break;
      }
      case 1: {
        const r = add8(this.a, v, carry);
        this.a = r.result;
        this.f = r.flags;
        break;
      }
      case 2: {
        const r = sub8(this.a, v, 0);
        this.a = r.result;
        this.f = r.flags;
        break;
      }
      case 3: {
        const r = sub8(this.a, v, carry);
        this.a = r.result;
        this.f = r.flags;
        break;
      }
      case 4: {
        this.a = this.a & v;
        this.f = szp(this.a) | FLAG_H;
        break;
      }
      case 5: {
        this.a = this.a ^ v;
        this.f = szp(this.a);
        break;
      }
      case 6: {
        this.a = this.a | v;
        this.f = szp(this.a);
        break;
      }
      default: {
        const r = sub8(this.a, v, 0);
        this.f = r.flags;
        break;
      }
    }
  }

  private rotateAccumulator(kind: number): void {
    const carry = this.getFlag(FLAG_C);
    let c = 0;
    let result = this.a;
    switch (kind) {
      case 0: // RLCA
        c = (this.a >> 7) & 1;
        result = ((this.a << 1) | c) & 0xff;
        break;
      case 1: // RRCA
        c = this.a & 1;
        result = ((this.a >> 1) | (c << 7)) & 0xff;
        break;
      case 2: // RLA
        c = (this.a >> 7) & 1;
        result = ((this.a << 1) | carry) & 0xff;
        break;
      default: // RRA
        c = this.a & 1;
        result = ((this.a >> 1) | (carry << 7)) & 0xff;
        break;
    }
    this.a = result;
    this.f = (this.f & ~(FLAG_H | FLAG_N | FLAG_C)) | (c ? FLAG_C : 0) | (result & (FLAG_X | FLAG_Y));
  }

  private daa(): void {
    const n = this.getFlag(FLAG_N);
    const h = this.getFlag(FLAG_H);
    const c = this.getFlag(FLAG_C);
    let correction = 0;
    let newC = c;
    if (h || (this.a & 0x0f) > 9) correction |= 0x06;
    if (c || this.a > 0x99) {
      correction |= 0x60;
      newC = 1;
    }
    const before = this.a;
    this.a = n ? (this.a - correction) & 0xff : (this.a + correction) & 0xff;
    let flags = szp(this.a);
    if (n) flags |= FLAG_N;
    if (((before ^ this.a) & 0x10) === 0x10) flags |= FLAG_H;
    if (newC) flags |= FLAG_C;
    this.f = flags;
  }

  private handleIndexPrefix(mode: "ix" | "iy"): number {
    // Считывает следующий опкод и исполняет DD/FD-префиксную инструкцию.
    const op = this.fetch8();
    if (op === 0xcb) {
      const rawDisp = this.fetch8();
      const cbOp = this.fetch8();
      this.indexMode = mode;
      this.disp = rawDisp;
      const addr = this.hlAddress();
      const cycles = this.execCb(cbOp, addr);
      this.indexMode = "none";
      this.disp = null;
      return cycles;
    }
    this.indexMode = mode;
    this.disp = null;
    let cycles: number;
    if (op === 0xdd || op === 0xfd) {
      this.indexMode = "none";
      return this.handleIndexPrefix(op === 0xdd ? "ix" : "iy") + 4;
    }
    if (op === 0xed) {
      this.indexMode = "none";
      cycles = this.execEd();
    } else {
      cycles = this.execMain(op);
    }
    this.indexMode = "none";
    this.disp = null;
    return cycles + 4;
  }

  private execCb(cbOp: number, explicitAddr?: number): number {
    const group = (cbOp >> 6) & 3;
    const sub = (cbOp >> 3) & 7;
    const r = cbOp & 7;
    const memOp = explicitAddr !== undefined || r === 6;
    const addr = explicitAddr !== undefined ? explicitAddr : memOp ? this.hlAddress() : 0;
    const value = memOp ? this.read8(addr) : this.readR(r);
    if (group === 0) {
      // RLC/RRC/RL/RR/SLA/SRA/SLL/SRL
      const carry = this.getFlag(FLAG_C);
      let out = 0;
      let c = 0;
      switch (sub) {
        case 0: // RLC
          c = (value >> 7) & 1;
          out = ((value << 1) | c) & 0xff;
          break;
        case 1: // RRC
          c = value & 1;
          out = ((value >> 1) | (c << 7)) & 0xff;
          break;
        case 2: // RL
          c = (value >> 7) & 1;
          out = ((value << 1) | carry) & 0xff;
          break;
        case 3: // RR
          c = value & 1;
          out = ((value >> 1) | (carry << 7)) & 0xff;
          break;
        case 4: // SLA
          c = (value >> 7) & 1;
          out = (value << 1) & 0xff;
          break;
        case 5: // SRA
          c = value & 1;
          out = ((value >> 1) | (value & 0x80)) & 0xff;
          break;
        case 6: // SLL (undocumented)
          c = (value >> 7) & 1;
          out = ((value << 1) | 1) & 0xff;
          break;
        default: // SRL
          c = value & 1;
          out = (value >> 1) & 0xff;
          break;
      }
      this.f = szp(out) | (c ? FLAG_C : 0);
      if (memOp) this.write8(addr, out);
      if (explicitAddr !== undefined) {
        // DDCB/FDCB: результат всегда в (IX+d)/(IY+d); при r != 6 копируется и в регистр.
        if (r !== 6) this.writeRNoIndex(r, out);
        return 23;
      }
      if (!memOp) this.writeR(r, out);
      return memOp ? 15 : 8;
    }
    const bit = 1 << sub;
    if (group === 1) {
      // BIT b,r: Z = !(value & bit), H=1, N=0, PV=Z; C сохраняется; X/Y из значения
      const zero = (value & bit) === 0;
      this.f =
        (this.f & FLAG_C) |
        FLAG_H |
        (zero ? FLAG_Z | FLAG_PV : 0) |
        (sub === 7 && !zero ? FLAG_S : 0) |
        (value & (FLAG_X | FLAG_Y));
      if (explicitAddr !== undefined) return 20;
      return memOp ? 12 : 8;
    }
    if (group === 2) {
      const out = value & ~bit & 0xff;
      if (memOp) this.write8(addr, out);
      if (explicitAddr !== undefined) {
        if (r !== 6) this.writeRNoIndex(r, out);
        return 23;
      }
      if (!memOp) this.writeR(r, out);
      return memOp ? 15 : 8;
    }
    const out = (value | bit) & 0xff;
    if (memOp) this.write8(addr, out);
    if (explicitAddr !== undefined) {
      if (r !== 6) this.writeRNoIndex(r, out);
      return 23;
    }
    if (!memOp) this.writeR(r, out);
    return memOp ? 15 : 8;
  }

  private execEd(): number {
    const op = this.fetch8();
    const rr = (op >> 4) & 3;
    switch (op) {
      case 0x40: // IN B,(C)
      case 0x48:
      case 0x50:
      case 0x58:
      case 0x60:
      case 0x68:
      case 0x70:
      case 0x78: {
        const value = this.bus.in8(this.getPair(this.b, this.c)) & 0xff;
        this.setFlags(szp(value) | FLAG_H, 0xff & ~FLAG_C);
        const dest = (op >> 3) & 7;
        if (dest !== 6) this.writeR(dest, value);
        return 12;
      }
      case 0x41: // OUT (C),B
      case 0x49:
      case 0x51:
      case 0x59:
      case 0x61:
      case 0x69:
      case 0x71:
      case 0x79: {
        const src = (op >> 3) & 7;
        const value = src === 6 ? 0 : this.readR(src);
        this.bus.out8(this.getPair(this.b, this.c), value & 0xff);
        return 12;
      }
      case 0x42: // SBC HL,rr
      case 0x52:
      case 0x62:
      case 0x72: {
        const r = sbc16(this.getHL(), this.getRR(rr), this.getFlag(FLAG_C));
        this.setHL(r.result);
        this.f = r.flags;
        return 15;
      }
      case 0x4a: // ADC HL,rr
      case 0x5a:
      case 0x6a:
      case 0x7a: {
        const r = adc16(this.getHL(), this.getRR(rr), this.getFlag(FLAG_C));
        this.setHL(r.result);
        this.f = r.flags;
        return 15;
      }
      case 0x43:
      case 0x53:
      case 0x63:
      case 0x73: {
        const address = this.fetch16();
        this.write16(address, this.getRR(rr));
        return 20;
      }
      case 0x4b:
      case 0x5b:
      case 0x6b:
      case 0x7b: {
        const address = this.fetch16();
        this.setRR(rr, this.read16(address));
        return 20;
      }
      case 0x44:
      case 0x4c:
      case 0x54:
      case 0x5c:
      case 0x64:
      case 0x6c:
      case 0x74:
      case 0x7c: {
        const r = sub8(0, this.a, 0);
        this.a = r.result;
        this.f = r.flags;
        return 8;
      }
      case 0x45:
      case 0x4d:
      case 0x55:
      case 0x5d:
      case 0x65:
      case 0x6d:
      case 0x75:
      case 0x7d: {
        // RETN/RETI
        this.pc = this.pop16();
        this.iff1 = this.iff2;
        return 14;
      }
      case 0x46:
      case 0x4e:
      case 0x56:
      case 0x5e:
      case 0x66:
      case 0x6e:
      case 0x76:
      case 0x7e: {
        const imCode = (op >> 3) & 3;
        this.im = imCode === 3 ? 2 : imCode === 2 ? 1 : 0;
        return 8;
      }
      case 0x47:
        this.i = this.a;
        return 9;
      case 0x4f:
        this.r = this.a;
        return 9;
      case 0x57: {
        this.a = this.i;
        this.f = (this.f & FLAG_C) | (szp(this.a) & ~FLAG_PV) | (this.iff2 ? FLAG_PV : 0);
        return 9;
      }
      case 0x5f: {
        this.a = (this.r & 0x80) | (this.r & 0x7f);
        this.f = (this.f & FLAG_C) | (szp(this.a) & ~FLAG_PV) | (this.iff2 ? FLAG_PV : 0);
        return 9;
      }
      case 0x67: {
        // RRD
        const address = this.getHL();
        const mem = this.read8(address);
        this.write8(address, ((this.a & 0x0f) << 4) | (mem >> 4));
        this.a = (this.a & 0xf0) | (mem & 0x0f);
        this.f = szp(this.a) | (this.f & FLAG_C);
        return 18;
      }
      case 0x6f: {
        // RLD
        const address = this.getHL();
        const mem = this.read8(address);
        this.write8(address, ((mem << 4) & 0xf0) | (this.a & 0x0f));
        this.a = (this.a & 0xf0) | (mem >> 4);
        this.f = szp(this.a) | (this.f & FLAG_C);
        return 18;
      }
      case 0xa0:
      case 0xa8:
      case 0xb0:
      case 0xb8:
        return this.blockLoad(op);
      case 0xa1:
      case 0xa9:
      case 0xb1:
      case 0xb9:
        return this.blockCompare(op);
      case 0xa2:
      case 0xaa:
      case 0xb2:
      case 0xba:
        return this.blockIn(op);
      case 0xa3:
      case 0xab:
      case 0xb3:
      case 0xbb:
        return this.blockOut(op);
      default:
        this.recordUnsupported(op);
        return 8;
    }
  }

  private blockLoad(op: number): number {
    const step = (op === 0xa0 || op === 0xb0) ? 1 : -1;
    const repeat = op >= 0xb0;
    const value = this.read8(this.getHL());
    this.write8(this.getPair(this.d, this.e), value);
    this.setHL((this.getHL() + step) & 0xffff);
    const de = (this.getPair(this.d, this.e) + step) & 0xffff;
    this.d = (de >> 8) & 0xff;
    this.e = de & 0xff;
    const bc = (this.getPair(this.b, this.c) - 1) & 0xffff;
    this.b = (bc >> 8) & 0xff;
    this.c = bc & 0xff;
    const sum = this.a + value;
    this.f = (this.f & (FLAG_S | FLAG_Z | FLAG_C)) | (bc !== 0 ? FLAG_PV : 0) | (sum & (FLAG_X | FLAG_Y));
    if (repeat && bc !== 0) {
      this.pc = (this.pc - 2) & 0xffff;
      return 21;
    }
    return 16;
  }

  private blockCompare(op: number): number {
    const step = (op === 0xa1 || op === 0xb1) ? 1 : -1;
    const repeat = op >= 0xb1;
    const value = this.read8(this.getHL());
    const r = sub8(this.a, value, 0);
    const newF = (r.flags & ~(FLAG_C | FLAG_N | FLAG_PV)) | FLAG_N | (this.f & FLAG_C);
    this.setHL((this.getHL() + step) & 0xffff);
    const bc = (this.getPair(this.b, this.c) - 1) & 0xffff;
    this.b = (bc >> 8) & 0xff;
    this.c = bc & 0xff;
    this.f = (newF & ~FLAG_PV) | (bc !== 0 ? FLAG_PV : 0);
    if (repeat && bc !== 0 && (this.f & FLAG_Z) === 0) {
      this.pc = (this.pc - 2) & 0xffff;
      return 21;
    }
    return 16;
  }

  private blockIn(op: number): number {
    const step = op === 0xa2 || op === 0xb2 ? 1 : -1;
    const repeat = op >= 0xb2;
    const value = this.bus.in8(this.getPair(this.b, this.c)) & 0xff;
    this.write8(this.getHL(), value);
    this.setHL((this.getHL() + step) & 0xffff);
    const b = (this.b - 1) & 0xff;
    this.b = b;
    let flags = this.f & FLAG_C;
    if (b === 0) flags |= FLAG_Z;
    flags |= FLAG_N;
    if (value & 0x80) flags |= FLAG_S;
    this.f = flags;
    if (repeat && b !== 0) {
      this.pc = (this.pc - 2) & 0xffff;
      return 21;
    }
    return 16;
  }

  private blockOut(op: number): number {
    const step = op === 0xa3 || op === 0xb3 ? 1 : -1;
    const repeat = op >= 0xb3;
    const value = this.read8(this.getHL());
    this.bus.out8(this.getPair(this.b, this.c), value);
    this.setHL((this.getHL() + step) & 0xffff);
    const b = (this.b - 1) & 0xff;
    this.b = b;
    let flags = this.f & FLAG_C;
    if (b === 0) flags |= FLAG_Z;
    flags |= FLAG_N;
    if (value & 0x80) flags |= FLAG_S;
    this.f = flags;
    if (repeat && b !== 0) {
      this.pc = (this.pc - 2) & 0xffff;
      return 21;
    }
    return 16;
  }

  private execMain(op: number): number {
    // 0x40..0x7F: LD r,r' и HALT
    if (op >= 0x40 && op <= 0x7f) {
      if (op === 0x76) {
        this.halted = true;
        return 4;
      }
      const dest = (op >> 3) & 7;
      const src = op & 7;
      if (this.indexMode !== "none" && (dest === 6 || src === 6)) {
        // DD/FD 66/6E/74/75: H/L остаются обычными регистрами при работе с (IX+d)/(IY+d).
        if (src === 6) {
          const value = this.read8(this.hlAddress());
          this.writeRNoIndex(dest, value);
        } else {
          const value = this.readRNoIndex(src);
          this.write8(this.hlAddress(), value);
        }
        return 7;
      }
      if (dest === 6 || src === 6) {
        // Один из операндов (HL)/(IX+d): важно прочитать displacement один раз.
        const value = this.readR(src);
        this.writeR(dest, value);
        return 7;
      }
      this.writeR(dest, this.readR(src));
      return 4;
    }
    // 0x80..0xBF: ALU A,r
    if (op >= 0x80 && op <= 0xbf) {
      const src = op & 7;
      this.alu8((op >> 3) & 7, this.readR(src));
      return src === 6 ? 7 : 4;
    }

    switch (op) {
      case 0x00:
        return 4;
      case 0x08: {
        const a = this.a;
        const f = this.f;
        this.a = this.a2;
        this.f = this.f2;
        this.a2 = a;
        this.f2 = f;
        return 4;
      }
      case 0x10: {
        const d = this.fetch8();
        this.b = (this.b - 1) & 0xff;
        if (this.b !== 0) {
          this.pc = (this.pc + (d >= 0x80 ? d - 0x100 : d)) & 0xffff;
          return 13;
        }
        return 8;
      }
      case 0x18: {
        const d = this.fetch8();
        this.pc = (this.pc + (d >= 0x80 ? d - 0x100 : d)) & 0xffff;
        return 12;
      }
      case 0x20:
      case 0x28:
      case 0x30:
      case 0x38: {
        const d = this.fetch8();
        if (CONDITION(this.f, (op >> 3) & 3)) {
          this.pc = (this.pc + (d >= 0x80 ? d - 0x100 : d)) & 0xffff;
          return 12;
        }
        return 7;
      }
      case 0x01:
      case 0x11:
      case 0x21:
      case 0x31:
        this.setRR((op >> 4) & 3, this.fetch16());
        return 10;
      case 0x09:
      case 0x19:
      case 0x29:
      case 0x39: {
        const r = add16(this.getHL(), this.getRR(op === 0x29 ? 2 : (op >> 4) & 3));
        this.setHL(r.result);
        this.f = (this.f & (FLAG_S | FLAG_Z | FLAG_PV)) | r.flags;
        return 11;
      }
      case 0x02:
        this.write8(this.getPair(this.b, this.c), this.a);
        return 7;
      case 0x12:
        this.write8(this.getPair(this.d, this.e), this.a);
        return 7;
      case 0x0a:
        this.a = this.read8(this.getPair(this.b, this.c));
        return 7;
      case 0x1a:
        this.a = this.read8(this.getPair(this.d, this.e));
        return 7;
      case 0x22: {
        const address = this.fetch16();
        this.write16(address, this.getHL());
        return 16;
      }
      case 0x2a: {
        const address = this.fetch16();
        this.setHL(this.read16(address));
        return 16;
      }
      case 0x32:
        this.write8(this.fetch16(), this.a);
        return 13;
      case 0x3a:
        this.a = this.read8(this.fetch16());
        return 13;
      case 0x03:
      case 0x13:
      case 0x23:
      case 0x33: {
        const rr = (op >> 4) & 3;
        this.setRR(rr, this.getRR(rr) + 1);
        return 6;
      }
      case 0x0b:
      case 0x1b:
      case 0x2b:
      case 0x3b: {
        const rr = (op >> 4) & 3;
        this.setRR(rr, this.getRR(rr) - 1);
        return 6;
      }
      case 0x04:
      case 0x0c:
      case 0x14:
      case 0x1c:
      case 0x24:
      case 0x2c:
      case 0x34:
      case 0x3c: {
        const r = (op >> 3) & 7;
        const value = this.readR(r);
        const res = inc8(value);
        this.f = (this.f & FLAG_C) | res.flags;
        this.writeR(r, res.result);
        return r === 6 ? 11 : 4;
      }
      case 0x05:
      case 0x0d:
      case 0x15:
      case 0x1d:
      case 0x25:
      case 0x2d:
      case 0x35:
      case 0x3d: {
        const r = (op >> 3) & 7;
        const value = this.readR(r);
        const res = dec8(value);
        this.f = (this.f & FLAG_C) | res.flags;
        this.writeR(r, res.result);
        return r === 6 ? 11 : 4;
      }
      case 0x06:
      case 0x0e:
      case 0x16:
      case 0x1e:
      case 0x26:
      case 0x2e:
      case 0x36:
      case 0x3e: {
        const r = (op >> 3) & 7;
        if (r === 6 && this.indexMode !== "none") {
          // DD/FD 36: байт displacement идёт перед непосредственным значением.
          const raw = this.fetch8();
          this.disp = raw;
          const d = raw >= 0x80 ? raw - 0x100 : raw;
          const address = (this.getIXReg() + d) & 0xffff;
          this.write8(address, this.fetch8());
          return 12;
        }
        const value = this.fetch8();
        this.writeR(r, value);
        return r === 6 ? 10 : 7;
      }
      case 0x07:
      case 0x0f:
      case 0x17:
      case 0x1f:
        this.rotateAccumulator(op === 0x07 ? 0 : op === 0x0f ? 1 : op === 0x17 ? 2 : 3);
        return 4;
      case 0x27:
        this.daa();
        return 4;
      case 0x2f:
        this.a = ~this.a & 0xff;
        this.f = (this.f & ~(FLAG_H | FLAG_N)) | FLAG_H | FLAG_N;
        return 4;
      case 0x37:
        this.f = (this.f & ~(FLAG_H | FLAG_N)) | FLAG_C | (this.a & (FLAG_X | FLAG_Y));
        return 4;
      case 0x3f: {
        const oldC = this.getFlag(FLAG_C);
        this.f = (this.f & ~(FLAG_H | FLAG_N | FLAG_C)) | (oldC ? 0 : FLAG_C) | (this.a & (FLAG_X | FLAG_Y));
        return 4;
      }
      case 0xc0:
      case 0xc8:
      case 0xd0:
      case 0xd8:
      case 0xe0:
      case 0xe8:
      case 0xf0:
      case 0xf8: {
        if (CONDITION(this.f, (op >> 3) & 7)) {
          this.pc = this.pop16();
          return 11;
        }
        return 5;
      }
      case 0xc9:
        this.pc = this.pop16();
        return 10;
      case 0xd9: {
        // EXX
        const b = this.b;
        const c = this.c;
        const d = this.d;
        const e = this.e;
        const h = this.h;
        const l = this.l;
        this.b = this.b2;
        this.c = this.c2;
        this.d = this.d2;
        this.e = this.e2;
        this.h = this.h2;
        this.l = this.l2;
        this.b2 = b;
        this.c2 = c;
        this.d2 = d;
        this.e2 = e;
        this.h2 = h;
        this.l2 = l;
        return 4;
      }
      case 0xe9:
        this.pc = this.getHL();
        return 4;
      case 0xf9:
        this.sp = this.getHL();
        return 6;
      case 0xc1:
      case 0xd1:
      case 0xe1:
      case 0xf1: {
        const pair = this.pop16();
        if (op === 0xf1) this.setAF(pair);
        else this.setRR((op >> 4) & 3, pair);
        return 10;
      }
      case 0xc5:
      case 0xd5:
      case 0xe5:
      case 0xf5: {
        const pair = op === 0xf5 ? this.getAF() : this.getRR((op >> 4) & 3);
        this.push16(pair);
        return 11;
      }
      case 0xc2:
      case 0xca:
      case 0xd2:
      case 0xda:
      case 0xe2:
      case 0xea:
      case 0xf2:
      case 0xfa: {
        const address = this.fetch16();
        if (CONDITION(this.f, (op >> 3) & 7)) {
          this.pc = address;
          return 10;
        }
        return 10;
      }
      case 0xc3:
        this.pc = this.fetch16();
        return 10;
      case 0xc4:
      case 0xcc:
      case 0xd4:
      case 0xdc:
      case 0xe4:
      case 0xec:
      case 0xf4:
      case 0xfc: {
        const address = this.fetch16();
        if (CONDITION(this.f, (op >> 3) & 7)) {
          this.push16(this.pc);
          this.pc = address;
          return 17;
        }
        return 10;
      }
      case 0xcd: {
        const address = this.fetch16();
        this.push16(this.pc);
        this.pc = address;
        return 17;
      }
      case 0xc6:
      case 0xce:
      case 0xd6:
      case 0xde:
      case 0xe6:
      case 0xee:
      case 0xf6:
      case 0xfe:
        this.alu8((op >> 3) & 7, this.fetch8());
        return 7;
      case 0xc7:
      case 0xcf:
      case 0xd7:
      case 0xdf:
      case 0xe7:
      case 0xef:
      case 0xf7:
      case 0xff:
        this.push16(this.pc);
        this.pc = op & 0x38;
        return 11;
      case 0xd3: {
        const port = this.fetch8();
        this.bus.out8((this.a << 8) | port, this.a);
        return 11;
      }
      case 0xdb: {
        const port = this.fetch8();
        this.a = this.bus.in8((this.a << 8) | port) & 0xff;
        return 11;
      }
      case 0xcb: {
        const cbOp = this.fetch8();
        const cycles = this.execCb(cbOp);
        if ((cbOp & 7) === 6) return (cbOp & 0xc0) === 0x40 ? 12 : 15;
        return 8;
      }
      case 0xdd:
        return this.handleIndexPrefix("ix");
      case 0xfd:
        return this.handleIndexPrefix("iy");
      case 0xed:
        return this.execEd();
      case 0xe3: {
        const value = this.getHL();
        const mem = this.read16(this.sp);
        this.write16(this.sp, value);
        this.setHL(mem);
        return 19;
      }
      case 0xeb: {
        const d = this.d;
        const e = this.e;
        this.d = this.h;
        this.e = this.l;
        this.h = d;
        this.l = e;
        return 4;
      }
      case 0xf3:
        this.iff1 = false;
        this.iff2 = false;
        this.eiDelay = 0;
        return 4;
      case 0xfb:
        this.iff1 = true;
        this.iff2 = true;
        this.eiDelay = 1;
        return 4;
      default:
        this.recordUnsupported(op);
        return 4;
    }
  }

  // Альтернативные регистры (EX AF,AF' и EXX).
  private a2 = 0;
  private f2 = 0;
  private b2 = 0;
  private c2 = 0;
  private d2 = 0;
  private e2 = 0;
  private h2 = 0;
  private l2 = 0;

  private recordUnsupported(op: number): void {
    this.unsupportedOpcodes++;
    if (this.unsupportedSeen.size < 64) this.unsupportedSeen.add(op);
  }

  private acceptInterrupts(): number | null {
    if (this.pendingNmi) {
      this.pendingNmi = false;
      this.halted = false;
      // NMI: IFF2 сохраняет старое IFF1, IFF1 сбрасывается (RETN восстанавливает из IFF2).
      this.iff2 = this.iff1;
      this.iff1 = false;
      this.push16(this.pc);
      this.pc = 0x0066;
      return 11;
    }
    if (this.pendingInt && this.iff1 && this.eiDelay === 0) {
      this.pendingInt = false;
      this.halted = false;
      // Маскируемый INT сбрасывает оба IFF1 и IFF2; RETI/RETN копируют IFF2 в IFF1.
      this.iff1 = false;
      this.iff2 = false;
      this.push16(this.pc);
      if (this.im === 2) {
        const vector = this.read16((this.i << 8) | (this.intDataBus & 0xff));
        this.pc = vector;
      } else {
        // IM 0 (по умолчанию RST 38h) и IM 1 — вектор 0x0038.
        this.pc = 0x0038;
      }
      return 13;
    }
    return null;
  }

  /** Выполнить одну инструкцию (или принять прерывание/HALT) и вернуть число тактов. */
  step(): number {
    let cycles: number;
    if (this.halted) {
      const intCycles = this.acceptInterrupts();
      cycles = intCycles ?? 4;
      this.cycles += cycles;
      this.steps++;
      return cycles;
    }
    const intCycles = this.acceptInterrupts();
    if (intCycles !== null) {
      this.cycles += intCycles;
      this.steps++;
      return intCycles;
    }
    if (this.eiDelay > 0) this.eiDelay--;
    const op = this.fetch8();
    this.r = (this.r & 0x80) | ((this.r + 1) & 0x7f);
    this.indexMode = "none";
    this.disp = null;
    cycles = this.execMain(op);
    this.cycles += cycles;
    this.steps++;
    return cycles;
  }
}
