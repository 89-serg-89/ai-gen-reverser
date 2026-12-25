// Этап 7.5: браузерно-безопасная исполняемая модель логики ремейка.
// RemakeMemory (work RAM, извлечённые регионы кода/данных, I/O-бэкенд input/render/sound)
// + исполнение окон функций M68k через M68kState (реальные JSR/RTS, косвенные JMP/JSR, jump-таблицы).
// Модуль не использует Node-зависимости и читает только данные Remake Pack.

import {
  M68kState,
  type EmulatorInputFrame,
  type EmulatorRamSnapshot,
  type EmulatorSize,
  type EmulatorStep,
  type EmulatorTraceEntry,
  type IoAccess,
  type M68kMemoryBus,
  type M68kStopReason,
} from "./m68k-emulator.js";
import type {
  RemakeLogicProgram,
  RemakeLogicProgramFunction,
} from "@ai-gen-reverser/contracts/remake-pack.js";

const ADDRESS_MASK = 0xffffff;
const WORK_RAM_START = 0xff0000;
const WORK_RAM_SIZE = 0x10000;

function hex(value: number, width = 6): string {
  return `0x${(value >>> 0).toString(16).toUpperCase().padStart(width, "0")}`;
}

export function hexToBytes(hexText: string): Uint8Array {
  if (hexText.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hexText)) {
    throw new Error("codeHex must contain an even number of hex digits");
  }
  const bytes = new Uint8Array(hexText.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Number.parseInt(hexText.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
  return out;
}

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** Кодирует байты в base64 без Node Buffer (для снимков RAM в рантайме). */
export function encodeBase64(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i] ?? 0;
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += BASE64_ALPHABET[b0 >> 2];
    out += BASE64_ALPHABET[((b0 & 3) << 4) | (b1 >> 4)];
    out += i + 1 < bytes.length ? BASE64_ALPHABET[((b1 & 15) << 2) | (b2 >> 6)] : "=";
    out += i + 2 < bytes.length ? BASE64_ALPHABET[b2 & 63] : "=";
  }
  return out;
}

/** Бэкенд I/O рантайма: ввод/рендер (VDP)/звук подключаются к RemakeMemory. */
export interface RemakeIoBackend {
  /** Байт состояния контроллера (0..2 = порты 0xA10003/05/07). */
  readController?(controller: number): number;
  readVdp?(address: number, size: EmulatorSize): number;
  writeVdp?(address: number, size: EmulatorSize, value: number): void;
  readSound?(address: number, size: EmulatorSize): number;
  writeSound?(address: number, size: EmulatorSize, value: number): void;
  /** Общий fallback чтения не-RAM/не-регионного адреса; undefined — продолжить стандартную обработку. */
  read?(address: number, size: EmulatorSize): number | undefined;
  write?(address: number, size: EmulatorSize, value: number): boolean | void;
  /** Вызывается на каждом тике кадра (после обновления счётчика VBlank). */
  onFrame?(frame: number): void;
}

export interface RemakeMemoryOptions {
  io?: RemakeIoBackend;
  /** Адрес счётчика кадров/VBlank в RAM (по умолчанию 0xFF0006). */
  frameCounterAddress?: number;
  frameCounterSize?: 1 | 2 | 4;
  /** Начальное состояние контроллеров. */
  controllerState?: [number, number, number];
}

interface MemoryRegion {
  start: number;
  bytes: Uint8Array;
  kind: "code" | "data";
}

function isControllerPort(address: number): number {
  if (address === 0xa10003) return 0;
  if (address === 0xa10005) return 1;
  if (address === 0xa10007) return 2;
  return -1;
}

/**
 * Память исполняемой модели: work RAM 64KB (0xFF0000-0xFFFFFF), загруженные регионы
 * (код функций и извлечённые таблицы данных), I/O-бэкенд для контроллеров/VDP/звука.
 */
export class RemakeMemory implements M68kMemoryBus {
  readonly ram = new Uint8Array(WORK_RAM_SIZE);
  readonly controllerState: [number, number, number];
  readonly ioReads = new Map<string, IoAccess>();
  readonly ioWrites = new Map<string, IoAccess>();
  readonly regions: MemoryRegion[] = [];
  frame = 0;
  frameCounterAddress: number;
  frameCounterSize: 1 | 2 | 4;
  ignoredRegionWrites = 0;
  readonly ioBackend: RemakeIoBackend;

  constructor(options: RemakeMemoryOptions = {}) {
    this.ioBackend = options.io ?? {};
    this.controllerState = options.controllerState
      ? [options.controllerState[0] & 0xff, options.controllerState[1] & 0xff, options.controllerState[2] & 0xff]
      : [0, 0, 0];
    this.frameCounterAddress = (options.frameCounterAddress ?? 0xff0006) & ADDRESS_MASK;
    this.frameCounterSize = options.frameCounterSize ?? 2;
  }

  /** Загружает регион памяти (код функции или таблицу данных); пересечения допускаются (поздний поверх раннего). */
  loadRegion(address: number, bytes: Uint8Array, kind: "code" | "data" = "data"): void {
    const start = address & ADDRESS_MASK;
    if (start + bytes.length > 0x1000000) {
      throw new Error(`Memory region ${hex(start)} + ${bytes.length} exceeds 24-bit address space`);
    }
    this.regions.push({ start, bytes: Uint8Array.from(bytes), kind });
  }

  loadHexRegion(address: number, hexText: string, kind: "code" | "data" = "data"): void {
    this.loadRegion(address, hexToBytes(hexText), kind);
  }

  clearRegions(): void {
    this.regions.length = 0;
  }

  resetRam(): void {
    this.ram.fill(0);
    this.ioReads.clear();
    this.ioWrites.clear();
    this.frame = 0;
    this.ignoredRegionWrites = 0;
  }

  private record(map: Map<string, IoAccess>, address: number, size: EmulatorSize): void {
    const key = `${address}:${size}`;
    const existing = map.get(key);
    if (existing) existing.count++;
    else map.set(key, { address, size, count: 1 });
  }

  private findRegion(address: number): MemoryRegion | undefined {
    for (let i = this.regions.length - 1; i >= 0; i--) {
      const region = this.regions[i];
      if (address >= region.start && address < region.start + region.bytes.length) return region;
    }
    return undefined;
  }

  isMapped(address: number): boolean {
    const a = address & ADDRESS_MASK;
    if (a >= WORK_RAM_START) return true;
    // Исполняемым считается код в регионах code или RAM (таблицы данных не исполняются).
    for (let i = this.regions.length - 1; i >= 0; i--) {
      const region = this.regions[i];
      if (a >= region.start && a < region.start + region.bytes.length) return region.kind === "code";
    }
    return false;
  }

  private readRawByte(a: number): number | undefined {
    const addr = a & ADDRESS_MASK;
    if (addr >= WORK_RAM_START) return this.ram[addr - WORK_RAM_START];
    const region = this.findRegion(addr);
    if (region) return region.bytes[addr - region.start];
    return undefined;
  }

  read8(address: number): number {
    const a = address & ADDRESS_MASK;
    const raw = this.readRawByte(a);
    if (raw !== undefined) return raw;
    this.record(this.ioReads, a, 1);
    const controller = isControllerPort(a);
    if (controller >= 0) {
      return (this.ioBackend.readController?.(controller) ?? this.controllerState[controller]) & 0xff;
    }
    if (a >= 0xc00000 && a <= 0xc0001f) return this.ioBackend.readVdp?.(a, 1) ?? 0;
    if (a >= 0xa00000 && a <= 0xa01fff) return this.ioBackend.readSound?.(a, 1) ?? 0;
    return this.ioBackend.read?.(a, 1) ?? 0;
  }

  read16(address: number): number {
    const a = address & ADDRESS_MASK;
    const b0 = this.readRawByte(a);
    const b1 = this.readRawByte((a + 1) & ADDRESS_MASK);
    if (b0 !== undefined && b1 !== undefined) return ((b0 << 8) | b1) & 0xffff;
    if (b0 !== undefined && b1 === undefined) {
      // Пересечение границы региона/RAM: второй байт читаем как I/O.
      return ((b0 << 8) | this.read8((a + 1) & ADDRESS_MASK)) & 0xffff;
    }
    if (b0 === undefined && b1 !== undefined) {
      return ((this.read8(a) << 8) | b1) & 0xffff;
    }
    this.record(this.ioReads, a, 2);
    const controller = isControllerPort(a);
    if (controller >= 0) {
      return (this.ioBackend.readController?.(controller) ?? this.controllerState[controller]) & 0xff;
    }
    if (a >= 0xc00000 && a <= 0xc0001f) return this.ioBackend.readVdp?.(a, 2) ?? 0;
    if (a >= 0xa00000 && a <= 0xa01fff) return this.ioBackend.readSound?.(a, 2) ?? 0;
    return this.ioBackend.read?.(a, 2) ?? 0;
  }

  read32(address: number): number {
    const a = address & ADDRESS_MASK;
    const bytes = [
      this.readRawByte(a),
      this.readRawByte((a + 1) & ADDRESS_MASK),
      this.readRawByte((a + 2) & ADDRESS_MASK),
      this.readRawByte((a + 3) & ADDRESS_MASK),
    ];
    if (bytes.every((value) => value !== undefined)) {
      return (((bytes[0]! << 24) | (bytes[1]! << 16) | (bytes[2]! << 8) | bytes[3]!) >>> 0);
    }
    let value = 0;
    for (let i = 0; i < 4; i++) {
      const byte = bytes[i] !== undefined ? bytes[i]! : this.read8((a + i) & ADDRESS_MASK);
      value = ((value << 8) | (byte & 0xff)) >>> 0;
    }
    return value;
  }

  private writeRawByte(a: number, value: number): boolean {
    const addr = a & ADDRESS_MASK;
    if (addr >= WORK_RAM_START) {
      this.ram[addr - WORK_RAM_START] = value & 0xff;
      return true;
    }
    if (this.findRegion(addr)) {
      this.ignoredRegionWrites++;
      return true;
    }
    return false;
  }

  write8(address: number, value: number): void {
    const a = address & ADDRESS_MASK;
    const v = value & 0xff;
    if (this.writeRawByte(a, v)) return;
    this.record(this.ioWrites, a, 1);
    if (a >= 0xc00000 && a <= 0xc0001f) {
      this.ioBackend.writeVdp?.(a, 1, v);
      return;
    }
    if (a >= 0xa00000 && a <= 0xa01fff) {
      this.ioBackend.writeSound?.(a, 1, v);
      return;
    }
    this.ioBackend.write?.(a, 1, v);
  }

  write16(address: number, value: number): void {
    const a = address & ADDRESS_MASK;
    const v = value & 0xffff;
    const ramOffset = a - WORK_RAM_START;
    if (a >= WORK_RAM_START && a + 1 <= 0xffffff) {
      this.ram[ramOffset] = (v >>> 8) & 0xff;
      this.ram[ramOffset + 1] = v & 0xff;
      return;
    }
    if (this.findRegion(a) && this.findRegion((a + 1) & ADDRESS_MASK)) {
      this.ignoredRegionWrites++;
      return;
    }
    if (!this.findRegion(a) && !this.findRegion((a + 1) & ADDRESS_MASK) && a < WORK_RAM_START) {
      this.record(this.ioWrites, a, 2);
      if (a >= 0xc00000 && a <= 0xc0001f) {
        this.ioBackend.writeVdp?.(a, 2, v);
        return;
      }
      if (a >= 0xa00000 && a <= 0xa01fff) {
        this.ioBackend.writeSound?.(a, 2, v);
        return;
      }
      this.ioBackend.write?.(a, 2, v);
      return;
    }
    if (a >= WORK_RAM_START) this.writeRawByte(a, v >>> 8);
    else this.write8(a, v >>> 8);
    if (a + 1 > 0xffffff) return;
    if ((a + 1) >= WORK_RAM_START) this.writeRawByte((a + 1) & ADDRESS_MASK, v & 0xff);
    else this.write8((a + 1) & ADDRESS_MASK, v & 0xff);
  }

  write32(address: number, value: number): void {
    const a = address & ADDRESS_MASK;
    const v = value >>> 0;
    for (let i = 0; i < 4; i++) {
      const target = (a + i) & ADDRESS_MASK;
      const byte = (v >>> ((3 - i) * 8)) & 0xff;
      this.write8(target, byte);
    }
  }

  /** Тихая запись только в RAM (для сентинела/инициализации состояния, без логов I/O). */
  writeInitial(address: number, value: number, size: EmulatorSize): void {
    const a = address & ADDRESS_MASK;
    const v = value >>> 0;
    for (let i = 0; i < size; i++) {
      const target = (a + i) & ADDRESS_MASK;
      if (target >= WORK_RAM_START) {
        this.ram[target - WORK_RAM_START] = (v >>> ((size - 1 - i) * 8)) & 0xff;
      }
    }
  }

  readRam8(address: number): number {
    const a = address & ADDRESS_MASK;
    if (a < WORK_RAM_START) return 0;
    return this.ram[a - WORK_RAM_START];
  }

  readRam16(address: number): number {
    return ((this.readRam8(address) << 8) | this.readRam8((address + 1) & ADDRESS_MASK)) & 0xffff;
  }

  readRam32(address: number): number {
    return (
      ((this.readRam8(address) << 24) |
        (this.readRam8(address + 1) << 16) |
        (this.readRam8(address + 2) << 8) |
        this.readRam8(address + 3)) >>>
      0
    );
  }

  writeRam8(address: number, value: number): void {
    const a = address & ADDRESS_MASK;
    if (a >= WORK_RAM_START) this.ram[a - WORK_RAM_START] = value & 0xff;
  }

  writeRam16(address: number, value: number): void {
    this.writeRam8(address, (value >>> 8) & 0xff);
    this.writeRam8(address + 1, value & 0xff);
  }

  writeRam32(address: number, value: number): void {
    const v = value >>> 0;
    this.writeRam8(address, (v >>> 24) & 0xff);
    this.writeRam8(address + 1, (v >>> 16) & 0xff);
    this.writeRam8(address + 2, (v >>> 8) & 0xff);
    this.writeRam8(address + 3, v & 0xff);
  }

  setController(controller: 0 | 1 | 2, value: number): void {
    this.controllerState[controller] = value & 0xff;
  }

  applyInputFrame(input: EmulatorInputFrame | undefined): void {
    if (!input) return;
    const toByte = (value: number | { inputMask: number } | undefined): number | undefined => {
      if (value === undefined) return undefined;
      if (typeof value === "number") {
        if (!Number.isFinite(value)) throw new Error("controller input must be a finite number");
        return value & 0xff;
      }
      if (value === null || typeof value !== "object" || Array.isArray(value)) {
        throw new Error("controller input must be a raw byte or { inputMask, type? }");
      }
      if (typeof value.inputMask !== "number" || !Number.isFinite(value.inputMask)) {
        throw new Error("controller inputMask must be a finite number");
      }
      // Контракт RemakeMemory/GameLogicBridge: в controllerState хранится логический
      // байт маски ввода (младшие 8 бит), а не активный-low байт порта.
      return value.inputMask & 0xff;
    };
    const c1 = toByte(input.controller1);
    const c2 = toByte(input.controller2);
    const c3 = toByte(input.controller3);
    if (c1 !== undefined) this.controllerState[0] = c1;
    if (c2 !== undefined) this.controllerState[1] = c2;
    if (c3 !== undefined) this.controllerState[2] = c3;
  }

  private writeFrameCounter(): void {
    this.writeInitial(this.frameCounterAddress, this.frame, this.frameCounterSize);
  }

  /** Продвигает кадр: инкремент счётчика VBlank в RAM и вызов onFrame-бэкенда. */
  tickFrame(): number {
    this.frame = (this.frame + 1) & 0xffffffff;
    this.writeFrameCounter();
    this.ioBackend.onFrame?.(this.frame);
    return this.frame;
  }

  snapshotRam(): Uint8Array {
    return Uint8Array.from(this.ram);
  }

  snapshotRamBase64(): string {
    return encodeBase64(this.ram);
  }

  ioReadList(): IoAccess[] {
    return [...this.ioReads.values()].sort((a, b) => a.address - b.address || a.size - b.size);
  }

  ioWriteList(): IoAccess[] {
    return [...this.ioWrites.values()].sort((a, b) => a.address - b.address || a.size - b.size);
  }
}

export interface RemakeLogicRuntimeOptions {
  io?: RemakeIoBackend;
  frameCounterAddress?: number;
  frameCounterSize?: 1 | 2 | 4;
  controllerState?: [number, number, number];
  traceLimit?: number;
  maxRecordedWrites?: number;
  /** Начальный указатель стека/SSP (по умолчанию 0x00FFFFFC). */
  initialStackPointer?: number;
}

export interface RemakeLogicCallOptions {
  maxSteps?: number;
  maxCycles?: number;
  /** Переопределить начальные регистры D0-D7/A0-A7 (A7 задаёт SP вызова). */
  registers?: { d?: number[]; a?: number[]; sr?: number };
  /** Не сбрасывать регистры/стек перед вызовом (по умолчанию сброс SP и PC, D/A сохраняются). */
  preserveRegisters?: boolean;
}

export interface RemakeLogicCallResult {
  function: {
    key?: string;
    name?: string;
    address: number;
  };
  stopReason: M68kStopReason;
  halted: boolean;
  steps: number;
  cycles: number;
  frames: number;
  registers: {
    pc: number;
    sr: number;
    usp: number;
    d: number[];
    a: number[];
    flags: { c: boolean; v: boolean; z: boolean; n: boolean; x: boolean };
  };
  trace: EmulatorTraceEntry[];
  warnings: string[];
}

function snapshotRegisters(cpu: M68kState) {
  return {
    pc: cpu.pc >>> 0,
    sr: cpu.sr & 0xffff,
    usp: cpu.usp >>> 0,
    d: Array.from(cpu.d, (v) => v >>> 0),
    a: Array.from(cpu.a, (v) => v >>> 0),
    flags: {
      c: (cpu.sr & 0x0001) !== 0,
      v: (cpu.sr & 0x0002) !== 0,
      z: (cpu.sr & 0x0004) !== 0,
      n: (cpu.sr & 0x0008) !== 0,
      x: (cpu.sr & 0x0010) !== 0,
    },
  };
}

/**
 * Исполняемый рантайм логики: загружает окна функций из RemakeLogicProgram в RemakeMemory
 * и исполняет выбранную функцию до RTS/лимита. Межфункциональные JSR/BSR/JMP работают
 * как реальные переходы по адресам в памяти; косвенные вызовы/таблицы читают память.
 */
export class RemakeLogicRuntime {
  readonly program: RemakeLogicProgram;
  readonly memory: RemakeMemory;
  readonly cpu: M68kState;
  readonly warnings: string[] = [];
  private readonly traceLimit: number;
  private readonly initialSp: number;

  constructor(program: RemakeLogicProgram, options: RemakeLogicRuntimeOptions = {}) {
    this.program = program;
    this.memory = new RemakeMemory({
      ...(options.io ? { io: options.io } : {}),
      ...(options.frameCounterAddress !== undefined ? { frameCounterAddress: options.frameCounterAddress } : {}),
      ...(options.frameCounterSize !== undefined ? { frameCounterSize: options.frameCounterSize } : {}),
      ...(options.controllerState ? { controllerState: options.controllerState } : {}),
    });
    this.traceLimit = options.traceLimit ?? 64;
    this.initialSp = (options.initialStackPointer ?? 0x00fffffc) & ADDRESS_MASK;
    for (const fn of program.functions) {
      const start = Number.parseInt(fn.address, 16);
      const bytes = hexToBytes(fn.codeHex);
      this.memory.loadRegion(start, bytes, "code");
    }
    this.cpu = new M68kState(this.memory, {
      maxRecordedWrites: options.maxRecordedWrites ?? 500,
      traceLimit: this.traceLimit,
    });
    this.resetCpu();
  }

  resetCpu(): void {
    this.cpu.d.fill(0);
    this.cpu.a.fill(0);
    this.cpu.pc = 0;
    this.cpu.sr = 0x2700;
    this.cpu.usp = 0;
    this.cpu.steps = 0;
    this.cpu.cycles = 0;
    this.cpu.memoryWriteCount = 0;
    this.cpu.memoryWrites.length = 0;
    this.cpu.trace.length = 0;
    this.cpu.a[7] = this.initialSp;
  }

  findFunction(target: string | number): RemakeLogicProgramFunction | undefined {
    if (typeof target === "number") {
      const address = target & ADDRESS_MASK;
      return this.program.functions.find((fn) => Number.parseInt(fn.address, 16) === address);
    }
    return this.program.functions.find((fn) => fn.key === target || fn.name === target);
  }

  /** Добавляет регион данных (таблицу) в память рантайма по оригинальному адресу. */
  loadDataRegion(address: number, bytes: Uint8Array | string): void {
    this.memory.loadRegion(address, typeof bytes === "string" ? hexToBytes(bytes) : bytes, "data");
  }

  callFunction(target: string | number, options: RemakeLogicCallOptions = {}): RemakeLogicCallResult {
    let functionInfo: RemakeLogicCallResult["function"];
    let address: number;
    if (typeof target === "number") {
      address = target & ADDRESS_MASK;
      const fn = this.findFunction(address);
      functionInfo = {
        ...(fn ? { key: fn.key, name: fn.name } : {}),
        address,
      };
    } else {
      const fn = this.findFunction(target);
      if (!fn) {
        throw new Error(
          `Logic function '${target}' not found in program (available: ${this.program.functions
            .map((entry) => entry.key)
            .join(", ")})`,
        );
      }
      address = Number.parseInt(fn.address, 16) >>> 0;
      functionInfo = { key: fn.key, name: fn.name, address };
    }

    const maxSteps = options.maxSteps ?? 10000;
    const maxCycles = options.maxCycles;
    if (!Number.isInteger(maxSteps) || maxSteps < 1) {
      throw new Error("maxSteps must be a positive integer");
    }
    if (!options.preserveRegisters) {
      // Внешний вызов: сохраняем D/A (вызывающий мог задать аргументы), но чистим стек и PC.
      this.cpu.a[7] = this.initialSp;
      this.cpu.pc = address;
      this.cpu.sr = 0x2700;
    }
    if (options.registers) {
      const d = options.registers.d;
      if (d) for (let i = 0; i < Math.min(8, d.length); i++) this.cpu.d[i] = d[i] >>> 0;
      const a = options.registers.a;
      if (a) for (let i = 0; i < Math.min(8, a.length); i++) this.cpu.a[i] = a[i] >>> 0;
      if (options.registers.sr !== undefined) this.cpu.sr = options.registers.sr & 0xffff;
    }
    this.cpu.pc = address;
    // Сентинел возврата 0 на стеке: RTS верхнего уровня завершает вызов.
    this.cpu.a[7] = (this.cpu.a[7] - 4) >>> 0;
    this.memory.writeInitial(this.cpu.a[7], 0, 4);

    this.cpu.steps = 0;
    this.cpu.cycles = 0;
    this.cpu.trace.length = 0;
    const trace: EmulatorTraceEntry[] = [];
    let stopReason: M68kStopReason = "step-limit";
    let halted = false;
    while (true) {
      if (this.cpu.steps >= maxSteps) {
        stopReason = "step-limit";
        break;
      }
      if (maxCycles !== undefined && this.cpu.cycles >= maxCycles) {
        stopReason = "cycle-limit";
        break;
      }
      const stepResult: EmulatorStep = this.cpu.step();
      this.cpu.steps++;
      this.cpu.cycles += stepResult.cycles;
      const entry: EmulatorTraceEntry = {
        step: this.cpu.steps,
        address: stepResult.address,
        opcode: stepResult.opcode,
        instruction: stepResult.instruction,
        cycles: stepResult.cycles,
      };
      if (this.traceLimit > 0) {
        trace.push(entry);
        if (trace.length > this.traceLimit) trace.shift();
      }
      if (stepResult.halt) {
        stopReason = stepResult.halt;
        halted = stopReason !== "step-limit" && stopReason !== "cycle-limit" && stopReason !== "frame-limit";
        break;
      }
      if (maxCycles !== undefined && this.cpu.cycles >= maxCycles) {
        stopReason = "cycle-limit";
        break;
      }
    }

    const warnings: string[] = [];
    if (stopReason === "step-limit" || stopReason === "cycle-limit") {
      warnings.push(`Execution stopped by ${stopReason} at ${hex(this.cpu.pc)} after ${this.cpu.steps} step(s)`);
    } else if (stopReason !== "returned") {
      warnings.push(`Execution halted: ${stopReason} at ${hex(this.cpu.pc)}`);
    }
    if (this.memory.ignoredRegionWrites > 0) {
      warnings.push(`Ignored ${this.memory.ignoredRegionWrites} write(s) to read-only memory region(s)`);
    }

    return {
      function: functionInfo,
      stopReason,
      halted,
      steps: this.cpu.steps,
      cycles: this.cpu.cycles,
      frames: this.memory.frame,
      registers: snapshotRegisters(this.cpu),
      trace,
      warnings,
    };
  }

  tickFrame(): number {
    return this.memory.tickFrame();
  }

  snapshotRam(): EmulatorRamSnapshot {
    return {
      step: this.cpu.steps,
      frame: this.memory.frame,
      pc: this.cpu.pc >>> 0,
      ramBase64: this.memory.snapshotRamBase64(),
    };
  }
}

/** Загружает данные/код из программы в уже созданный RemakeMemory (для тестов/интеграции). */
export function loadLogicProgramIntoMemory(program: RemakeLogicProgram, memory: RemakeMemory): void {
  for (const fn of program.functions) {
    const start = Number.parseInt(fn.address, 16) >>> 0;
    memory.loadRegion(start, hexToBytes(fn.codeHex), "code");
  }
}

export type { EmulatorRamSnapshot, EmulatorInputFrame };
