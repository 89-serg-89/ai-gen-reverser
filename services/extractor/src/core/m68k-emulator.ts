// Этап 6.3: детерминированный эмулятор подмножества Motorola 68000 для валидации гипотез агента.
// Не полный эмулятор Sega Genesis: моделируется адресное пространство ROM + 64KB work RAM,
// M68k-инструкции декодируются из сырых байт, обращения к VDP/Z80/контроллерам только логируются.
// Оценка тактов приближённая и детерминированная (нужна для ограничения maxCycles).

import {
  GenesisVdp,
  VDP_REG,
  bytesToBase64,
  renderVdpFrame,
  type VdpRegion,
  type VdpRenderedFrame,
  type VdpStateSummary,
} from "./vdp.js";
import { GenesisSound, type SoundStateSummary, type SoundTraceOptions, type SoundTraceSummary } from "./genesis-sound.js";
import { cyclesPerFrameForRegion } from "@ai-gen-reverser/runtime/core/genesis-region.js";
import {
  GenesisControllerPad,
  genesisPadButtonsFromInputMask,
  type GenesisControllerType,
} from "@ai-gen-reverser/runtime/core/genesis-controller.js";
import { GenesisSram } from "@ai-gen-reverser/runtime/core/genesis-sram.js";
import {
  HardwareTraceCollector,
  type HardwareTrace,
  type HardwareTraceOptions,
  type HardwareTraceSnapshotSpec,
} from "./hardware-trace.js";

const WORK_RAM_START = 0xff0000;
const WORK_RAM_SIZE = 0x10000;
const ADDRESS_MASK = 0xffffff;
const VDP_ADDRESS_START = 0xc00000;
const VDP_ADDRESS_END = 0xc0001f;

export type M68kStopReason =
  | "returned"
  | "step-limit"
  | "cycle-limit"
  | "frame-limit"
  | "stop"
  | "trap"
  | "illegal"
  | "line-a"
  | "line-f"
  | "unsupported-opcode"
  | "division-by-zero"
  | "address-error";

export type EmulatorSize = 1 | 2 | 4;

/**
 * Этап 9.2: режим обработки исключений.
 * - `halt` (по умолчанию) — прежнее поведение для анализа функций: TRAP/ILLEGAL/деление на 0
 *   останавливают эмуляцию с соответствующим `stopReason`.
 * - `vector` — полный MC68000: исключения раскладывают 6-байтный (или 14-байтный для
 *   address error) кадр на SSP и переходят по вектору из таблицы 0x000000..0x0003FF.
 */
export type M68kExceptionMode = "halt" | "vector";

/** Этап 9.2: запрос прерывания, выставляемый к шагу/кадру (уровень 1..7). */
export interface EmulatorInterruptRequest {
  level: number;
  /** Выставить линию после выполнения `atStep` инструкций (до следующего шага). */
  atStep?: number;
  /** Или при достижении кадра `atFrame`. */
  atFrame?: number;
}

/** Этап 9.2: запись о доставленном исключении/прерывании. */
export interface EmulatorExceptionRecord {
  step: number;
  vector: number;
  kind: string;
  pc: number;
  sr: number;
  level?: number;
}

export type EmulatorRegisterName =
  | "d0"
  | "d1"
  | "d2"
  | "d3"
  | "d4"
  | "d5"
  | "d6"
  | "d7"
  | "a0"
  | "a1"
  | "a2"
  | "a3"
  | "a4"
  | "a5"
  | "a6"
  | "a7"
  | "sr"
  | "ssp"
  | "usp";

export interface IoAccess {
  address: number;
  size: EmulatorSize;
  count: number;
}

export interface MemoryWriteRecord {
  step: number;
  address: number;
  size: EmulatorSize;
  value: number;
}

export interface EmulatorTraceEntry {
  step: number;
  address: number;
  opcode: number;
  instruction: string;
  cycles: number;
}

export interface EmulatorInitialMemoryWrite {
  address: number;
  value: number;
  size?: EmulatorSize;
}

/** Этап 12.3: структурированный ввод геймпада (логическая маска InputState + тип). */
export interface EmulatorPadInput {
  inputMask: number;
  type?: GenesisControllerType;
}

/** Этап 7.5/12.3: сценарий ввода по кадрам (число — сырой байт порта, объект — геймпад). */
export interface EmulatorInputFrame {
  controller1?: number | EmulatorPadInput;
  controller2?: number | EmulatorPadInput;
  controller3?: number | EmulatorPadInput;
}

/** Этап 7.5: снимок RAM в заданной точке прогона (по шагу или кадру). */
export interface EmulatorSnapshotSpec {
  atStep?: number;
  atFrame?: number;
  label?: string;
}

export interface EmulatorRamSnapshot {
  label?: string;
  step: number;
  frame: number;
  pc: number;
  /** 64KB work RAM (0xFF0000-0xFFFFFF) в base64. */
  ramBase64: string;
}

export interface EmulatorEntryPoint {
  address: number;
  name?: string;
}

export interface EmulatorEntryHit {
  step: number;
  frame: number;
  address: number;
  name?: string;
}

export interface EmulatorMemoryTraceEntry {
  step: number;
  frame: number;
  kind: "read" | "write";
  address: number;
  size: EmulatorSize;
  value: number;
  /** Этап 10.3: адрес начала инструкции CPU (только при includeInstructionAddress=true). */
  instructionAddress?: number;
}

export interface EmulatorMemoryTraceOptions {
  addresses?: number[];
  /** Этап 10.3: диапазоны `[start, end)` адресов памяти для трассировки. */
  addressRanges?: Array<{ start: number; end: number }>;
  includeReads?: boolean;
  includeWrites?: boolean;
  maxRecords?: number;
  /** Этап 10.3: добавить адрес инструкции CPU в каждую запись трассы. */
  includeInstructionAddress?: boolean;
}

/** Этап 9.3: снятый кадр VDP (RGBA8 в base64). */
export interface EmulatorVdpFrame {
  frame: number;
  width: number;
  height: number;
  rgbaBase64: string;
  displayEnabled: boolean;
  shadowHighlight: boolean;
  h40: boolean;
  spriteOverflow: boolean;
  spriteCollision: boolean;
}

export interface GenesisMemoryOptions {
  vdpRegion?: VdpRegion;
  vdpCyclesPerFrame?: number;
  vdp?: GenesisVdp;
  /** Этап 9.4: частота захвата PCM (по умолчанию 44100). */
  audioSampleRate?: number;
  /** Этап 9.4: сохранять PCM во время эмуляции. */
  captureAudio?: boolean;
  /** Этап 9.4: готовая звуковая подсистема (например, для прямого управления в тестах). */
  sound?: GenesisSound;
  /** Этап 10.4: трассировка чтений ROM через Z80-окно (soundTrace). */
  soundTrace?: boolean | SoundTraceOptions;
}

/** Этап 9.4: захваченный PCM эмулятора (interleaved stereo Int16 LE в base64). */
export interface EmulatorAudioCapture {
  sampleRate: number;
  channels: 2;
  frames: number;
  bytes: number;
  pcmBase64: string;
}

export interface EmulatorOptions {
  /** Адрес старта (по умолчанию reset PC из вектора 0x4 ROM). */
  entryPoint?: number;
  /** Максимум исполняемых инструкций (по умолчанию 1000). */
  maxSteps?: number;
  /** Максимум приблизительных тактов (если задан, останавливает эмуляцию раньше maxSteps). */
  maxCycles?: number;
  /** Этап 7.5: сколько последних инструкций хранить в trace (0 — не хранить; по умолчанию 32). */
  traceLimit?: number;
  /** Этап 7.5: максимум записываемых в результат RAM-записей (по умолчанию 500). */
  maxRecordedWrites?: number;
  /** Начальные значения регистров (переопределяют векторы ROM). */
  initialRegisters?: Partial<Record<EmulatorRegisterName, number>>;
  /** Начальные записи в память (RAM/ROM/IO) до запуска. */
  initialMemory?: EmulatorInitialMemoryWrite[];
  /** Класть на стек адрес-сентинел 0, чтобы RTS завершал эмуляцию (по умолчанию true). */
  sentinelReturn?: boolean;
  /** Этап 7.5: пошагово-покадровый режим — остановиться после maxFrames кадров. */
  maxFrames?: number;
  /** Этап 7.5: приблизительное число тактов на кадр (по умолчанию cyclesPerFrameForRegion(vdpRegion): 128006 NTSC / 152923 PAL). */
  cyclesPerFrame?: number;
  /** Этап 7.5: инъекция состояния контроллеров по кадрам (индекс = номер кадра). */
  inputFrames?: EmulatorInputFrame[];
  /** Этап 7.5: куда писать номер кадра (work RAM, big-endian). */
  frameCounter?: { address: number; size?: 1 | 2 | 4 };
  /** Этап 7.5: снимки RAM (по atStep и/или atFrame). */
  snapshots?: EmulatorSnapshotSpec[];
  /** Этап 7.5: адреса точек входа для трассировки попаданий. */
  entryPoints?: Array<number | EmulatorEntryPoint>;
  /** Этап 7.5: трассировка чтений/записей памяти CPU. */
  memoryTrace?: EmulatorMemoryTraceOptions;
  /** Этап 9.2: `vector` — полная обработка исключений/прерываний (по умолчанию `halt`). */
  exceptionMode?: M68kExceptionMode;
  /** Этап 9.2: запросы прерываний (уровень 1..7) по шагам/кадрам. */
  interrupts?: EmulatorInterruptRequest[];
  /** Этап 9.3: регион VDP (ntsc/pal; по умолчанию ntsc). */
  vdpRegion?: VdpRegion;
  /** Этап 9.3: номера завершённых кадров VDP, для которых растеризовать кадр. */
  captureVdpFrames?: number[];
  /** Этап 9.3: включить base64 VRAM/CRAM/VSRAM в результат `vdpMemory`. */
  includeVdpMemory?: boolean;
  /** Этап 12.3: включить снимок SRAM (base64+sha256) в результат `sramMemory`. */
  includeSramMemory?: boolean;
  /** Этап 9.4: частота захватываемого PCM (по умолчанию 44100 Гц). */
  audioSampleRate?: number;
  /** Этап 9.4: захватывать стерео PCM в результат `audio`. */
  captureAudio?: boolean;
  /** Этап 9.4: включить base64 Z80 RAM (8 КБ) в результат `soundMemory`. */
  includeSoundMemory?: boolean;
  /** Этап 9.5: собрать версионируемый HardwareTrace (дельты VDP/звука, ввод, RAM, покрытие кода). */
  hardwareTrace?: boolean | HardwareTraceOptions;
  /** Этап 10.1: собрать уникальные исполненные адреса инструкций (для fuzz-расширения карты кода). */
  collectCodeCoverage?: boolean;
  /** Этап 10.4: трассировка обращений Z80 к ROM (звук из трасс). */
  soundTrace?: boolean | SoundTraceOptions;
}

/** Этап 10.1: исполненная инструкция (адрес и число попаданий) для fuzz-покрытия. */
export interface EmulatorCodeCoverageEntry {
  address: number;
  hits: number;
}

/** Этап 10.1: сводка исполненных инструкций (только при collectCodeCoverage=true). */
export interface EmulatorCodeCoverage {
  entries: EmulatorCodeCoverageEntry[];
  uniqueInstructions: number;
  truncated: boolean;
}

export interface EmulatorRegistersSnapshot {
  pc: number;
  sr: number;
  usp: number;
  /** Этап 9.2: сохранённый указатель стека супервизора. */
  ssp: number;
  d: number[];
  a: number[];
  flags: { c: boolean; v: boolean; z: boolean; n: boolean; x: boolean };
}

export interface EmulatorResult {
  entryPoint: number;
  steps: number;
  cycles: number;
  /** Этап 7.5: сколько кадров прошло (frame-limit/снимки). */
  frames: number;
  halted: boolean;
  stopReason: M68kStopReason;
  stopAddress: number;
  registers: EmulatorRegistersSnapshot;
  ioReads: IoAccess[];
  ioWrites: IoAccess[];
  romWrites: number;
  memoryWriteCount: number;
  memoryWrites: MemoryWriteRecord[];
  memoryWritesTruncated: boolean;
  trace: EmulatorTraceEntry[];
  /** Этап 7.5: снимки RAM и трассировка точек входа/памяти. */
  snapshots: EmulatorRamSnapshot[];
  entryHits: EmulatorEntryHit[];
  memoryTrace: EmulatorMemoryTraceEntry[];
  memoryTraceTruncated: boolean;
  /** Этап 9.2: доставленные исключения и принятые прерывания. */
  exceptions: EmulatorExceptionRecord[];
  /** Этап 9.3: сводка VDP и снятые кадры (по запросу captureVdpFrames). */
  vdp: VdpStateSummary;
  vdpFrames: EmulatorVdpFrame[];
  /** Этап 9.3: снимок памяти VDP (только при includeVdpMemory). */
  vdpMemory?: { vramBase64: string; cramBase64: string; vsramBase64: string };
  /** Этап 12.3: снимок SRAM (только при includeSramMemory и наличии SRAM в заголовке). */
  sramMemory?: { startAddress: number; endAddress: number; type: string; dataBase64: string; sha256: string };
  /** Этап 9.4: сводка звуковой подсистемы (Z80/YM2612/PSG/аудио). */
  sound: SoundStateSummary;
  /** Этап 9.4: захваченный PCM (только при captureAudio). */
  audio?: EmulatorAudioCapture;
  /** Этап 9.4: снимок Z80 RAM (только при includeSoundMemory). */
  soundMemory?: { z80RamBase64: string };
  /** Этап 9.5: HardwareTrace (только при hardwareTrace=true/options). */
  hardwareTrace?: HardwareTrace;
  /** Этап 10.1: покрытие исполненных инструкций (только при collectCodeCoverage=true). */
  codeCoverage?: EmulatorCodeCoverage;
  /** Этап 10.4: трассировка обращений Z80 к ROM (только при soundTrace=true/options). */
  soundTrace?: SoundTraceSummary;
  warnings: string[];
}

const SR_C = 0x0001;
const SR_V = 0x0002;
const SR_Z = 0x0004;
const SR_N = 0x0008;
const SR_X = 0x0010;
const SR_MASK = 0x0700;
const SR_S = 0x2000;
const SR_T = 0x8000;
/** Записываемые биты SR MC68000: T, S, маска прерываний, CCR. */
const SR_WRITE_MASK = 0xa71f;
/** Векторы исключений MC68000. */
const VECTOR_ADDRESS_ERROR = 3;
const VECTOR_ILLEGAL = 4;
const VECTOR_DIVIDE_BY_ZERO = 5;
const VECTOR_CHK = 6;
const VECTOR_TRAPV = 7;
const VECTOR_PRIVILEGE = 8;
const VECTOR_TRACE = 9;
const VECTOR_LINE_A = 10;
const VECTOR_LINE_F = 11;
const VECTOR_INTERRUPT_BASE = 24;
const VECTOR_TRAP_BASE = 32;

/** Data-alterable EA MC68000: Dn, (An), (An)+, -(An), d16(An), d8(An,Xn), xxx.W/L. */
function isDataAlterable(mode: number, reg: number): boolean {
  return mode !== 1 && !(mode === 7 && reg >= 2) && !(mode === 7 && reg === 4);
}

const CONDITION_NAMES = [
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
];

const SHIFT_NAMES = ["as", "ls", "rox", "ro"];

function sizeMask(size: EmulatorSize): number {
  return size === 1 ? 0xff : size === 2 ? 0xffff : 0xffffffff;
}

function sizeSuffix(size: EmulatorSize): "b" | "w" | "l" {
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

function writePartial(old: number, value: number, size: EmulatorSize): number {
  if (size === 4) return value >>> 0;
  const mask = sizeMask(size);
  return ((old & ~mask) | (value & mask)) >>> 0;
}

function hex(value: number, width = 6): string {
  return `0x${(value >>> 0).toString(16).toLowerCase().padStart(width, "0")}`;
}

/** Абстракция шины памяти для M68kState (GenesisMemory или RemakeMemory рантайма). */
export interface M68kMemoryBus {
  readonly ram?: Uint8Array;
  read8(address: number): number;
  read16(address: number): number;
  read32(address: number): number;
  write8(address: number, value: number): void;
  write16(address: number, value: number): void;
  write32(address: number, value: number): void;
  /** Можно ли исполнять код по этому адресу (PC). */
  isMapped(address: number): boolean;
}

/**
 * Адресное пространство Genesis для эмулятора:
 * ROM (read-only, Uint8Array), work RAM 0xFF0000-0xFFFFFF (64KB),
 * VDP (0xC00000-0xC0001F: data/control/status/HV, этап 9.3),
 * остальное — логируемые I/O-обращения (чтение = 0, кроме портов контроллеров).
 */
export class GenesisMemory implements M68kMemoryBus {
  readonly rom: Uint8Array;
  readonly ram = new Uint8Array(WORK_RAM_SIZE);
  readonly ioReads = new Map<string, IoAccess>();
  readonly ioWrites = new Map<string, IoAccess>();
  /** Состояние контроллеров (байт данных портов 0xA10003/05/07), инъекция ввода. */
  controllerState: [number, number, number] = [0, 0, 0];
  /** Этап 12.3: структурированные геймпады (null — используется сырой байт controllerState). */
  readonly controllerPads: Array<GenesisControllerPad | null> = [null, null, null];
  readonly controllerDataRegisters: [number, number, number] = [0, 0, 0];
  readonly controllerControlRegisters: [number, number, number] = [0, 0, 0];
  /** Этап 12.3: SRAM картриджа (null, если заголовок ROM не объявляет 'RA'). */
  readonly sram: GenesisSram | null;
  /** Этап 9.3: VDP, доступный через порты 0xC00000..0xC0001F. */
  readonly vdp: GenesisVdp;
  /** Этап 9.4: Z80 + YM2612 + SN76489 + DAC (порты 0xA0xxxx, 0xC00011). */
  readonly sound: GenesisSound;
  romWrites = 0;

  constructor(rom: Uint8Array, options: GenesisMemoryOptions = {}) {
    this.rom = rom;
    this.sram = GenesisSram.fromRom(rom);
    const effectiveCyclesPerFrame =
      options.vdpCyclesPerFrame ?? cyclesPerFrameForRegion(options.vdpRegion ?? "ntsc");
    this.vdp =
      options.vdp ??
      new GenesisVdp({
        ...(options.vdpRegion !== undefined ? { region: options.vdpRegion } : {}),
        cyclesPerFrame: effectiveCyclesPerFrame,
      });
    this.vdp.readBus16 = (address: number) => this.dmaRead16(address);
    this.sound =
      options.sound ??
      new GenesisSound(rom, {
        ...(options.audioSampleRate !== undefined ? { sampleRate: options.audioSampleRate } : {}),
        cyclesPerFrame: effectiveCyclesPerFrame,
        captureAudio: options.captureAudio === true,
        ...(options.soundTrace !== undefined ? { soundTrace: options.soundTrace } : {}),
      });
  }

  private record(map: Map<string, IoAccess>, address: number, size: EmulatorSize): void {
    const key = `${address}:${size}`;
    const existing = map.get(key);
    if (existing) existing.count++;
    else map.set(key, { address, size, count: 1 });
  }

  isMapped(address: number): boolean {
    const a = address & ADDRESS_MASK;
    return this.isSramAddress(a) || a < this.rom.length || a >= WORK_RAM_START;
  }

  private isVdpAddress(address: number): boolean {
    return address >= VDP_ADDRESS_START && address <= VDP_ADDRESS_END;
  }

  private vdpPortOffset(address: number): number {
    return address & 0x0f;
  }

  private vdpReadWord(address: number): number {
    const offset = this.vdpPortOffset(address);
    if (offset < 4) return this.vdp.readData();
    if (offset < 8) return this.vdp.readStatus();
    return this.vdp.readHvCounter();
  }

  private vdpWriteWord(address: number, value: number): void {
    const offset = this.vdpPortOffset(address);
    if (offset < 4) {
      this.vdp.writeData(value & 0xffff);
    } else if (offset < 8) {
      this.vdp.writeControl(value & 0xffff);
    }
    // Записи в H/V-счётчик и зарезервированные порты игнорируются.
  }

  private controllerIndex(address: number): number {
    if (address === 0xa10003) return 0;
    if (address === 0xa10005) return 1;
    if (address === 0xa10007) return 2;
    return -1;
  }

  private controllerControlIndex(address: number): number {
    if (address === 0xa10009) return 0;
    if (address === 0xa1000b) return 1;
    if (address === 0xa1000d) return 2;
    return -1;
  }

  private readControllerData(index: number): number {
    const pad = this.controllerPads[index];
    return pad ? pad.read() : this.controllerState[index] & 0xff;
  }

  private updateControllerPad(index: number): void {
    const pad = this.controllerPads[index];
    if (pad) {
      pad.writePort(this.controllerDataRegisters[index] ?? 0, this.controllerControlRegisters[index] ?? 0);
    }
  }

  private isSramAddress(address: number): boolean {
    return this.sram !== null && this.sram.contains(address);
  }

  private readSramByte(address: number): number {
    return this.sram ? this.sram.read8(address) : 0;
  }

  /** Этап 12.3: сброс памяти/устройств (SRAM сохраняется). */
  reset(): void {
    this.ram.fill(0);
    this.vdp.reset();
    this.sound.reset();
    this.romWrites = 0;
    this.ioReads.clear();
    this.ioWrites.clear();
    for (let i = 0; i < 3; i++) {
      this.controllerState[i] = 0;
      this.controllerPads[i] = null;
      this.controllerDataRegisters[i] = 0;
      this.controllerControlRegisters[i] = 0;
    }
  }

  /** Чтение слова для DMA VDP (без побочных эффектов и логирования I/O). */
  dmaRead16(address: number): number {
    const a = address & ADDRESS_MASK;
    if (this.isSramAddress(a) || this.isSramAddress((a + 1) & ADDRESS_MASK)) {
      const hi = this.isSramAddress(a) ? this.readSramByte(a) : this.read8(a);
      const lo = this.isSramAddress((a + 1) & ADDRESS_MASK)
        ? this.readSramByte((a + 1) & ADDRESS_MASK)
        : this.read8((a + 1) & ADDRESS_MASK);
      return ((hi << 8) | lo) & 0xffff;
    }
    if (a < this.rom.length) {
      const hi = this.rom[a] ?? 0;
      const lo = a + 1 < this.rom.length ? this.rom[a + 1] ?? 0 : 0;
      return ((hi << 8) | lo) & 0xffff;
    }
    if (a >= WORK_RAM_START) {
      const offset = (a - WORK_RAM_START) & 0xffff;
      const hi = this.ram[offset] ?? 0;
      const lo = this.ram[(offset + 1) & 0xffff] ?? 0;
      return ((hi << 8) | lo) & 0xffff;
    }
    return 0;
  }

  read8(address: number): number {
    const a = address & ADDRESS_MASK;
    if (this.isSramAddress(a)) return this.readSramByte(a);
    if (a < this.rom.length) return this.rom[a];
    if (a >= WORK_RAM_START) return this.ram[a - WORK_RAM_START];
    this.record(this.ioReads, a, 1);
    if (GenesisSound.isPsgAddress(a)) return 0xff;
    if (this.sound.is68kSoundAddress(a)) return this.sound.read68k8(a);
    if (this.isVdpAddress(a)) {
      const word = this.vdpReadWord(a);
      return (a & 1) === 0 ? (word >> 8) & 0xff : word & 0xff;
    }
    const controller = this.controllerIndex(a);
    if (controller >= 0) return this.readControllerData(controller);
    const controllerControl = this.controllerControlIndex(a);
    if (controllerControl >= 0) return this.controllerControlRegisters[controllerControl] & 0xff;
    return 0;
  }

  read16(address: number): number {
    const a = address & ADDRESS_MASK;
    if (this.isSramAddress(a) || this.isSramAddress((a + 1) & ADDRESS_MASK)) {
      return ((this.read8(a) << 8) | this.read8((a + 1) & ADDRESS_MASK)) & 0xffff;
    }
    if (a + 1 < this.rom.length) {
      return ((this.rom[a] << 8) | this.rom[a + 1]) & 0xffff;
    }
    if (a >= WORK_RAM_START && a + 1 <= ADDRESS_MASK) {
      const offset = a - WORK_RAM_START;
      return (this.ram[offset] << 8) | this.ram[offset + 1];
    }
    if (a >= this.rom.length && (a + 1 < WORK_RAM_START || a + 1 > ADDRESS_MASK)) {
      // Чистое I/O-обращение (или выход за границу 24-битного адреса).
      if (a + 1 <= ADDRESS_MASK) this.record(this.ioReads, a, 2);
      {
        const psgHigh = GenesisSound.isPsgAddress(a);
        const psgLow = GenesisSound.isPsgAddress((a + 1) & ADDRESS_MASK);
        if (psgHigh || psgLow) {
          // Word на стыке PSG/VDP: PSG-байт (нечётный 0xC00011..17) даёт 0xFF, второй байт — VDP.
          const readVdpByte = (addr: number): number => {
            const word = this.vdpReadWord(addr);
            return (addr & 1) === 0 ? (word >> 8) & 0xff : word & 0xff;
          };
          const hi = psgHigh ? 0xff : this.isVdpAddress(a) ? readVdpByte(a) : 0;
          const lo = psgLow ? 0xff : this.isVdpAddress((a + 1) & ADDRESS_MASK) ? readVdpByte((a + 1) & ADDRESS_MASK) : 0;
          return ((hi << 8) | lo) & 0xffff;
        }
      }
      if (this.sound.is68kSoundAddress(a)) return this.sound.read68k16(a);
      if (this.isVdpAddress(a)) return this.vdpReadWord(a);
      const controller = this.controllerIndex(a);
      if (controller >= 0) return this.readControllerData(controller);
      const controllerLow = this.controllerIndex((a + 1) & ADDRESS_MASK);
      if (controllerLow >= 0) return this.readControllerData(controllerLow);
      const controllerControl = this.controllerControlIndex(a);
      if (controllerControl >= 0) return this.controllerControlRegisters[controllerControl] & 0xff;
      const controllerControlLow = this.controllerControlIndex((a + 1) & ADDRESS_MASK);
      if (controllerControlLow >= 0) return this.controllerControlRegisters[controllerControlLow] & 0xff;
      return 0;
    }
    const hi = this.read8(a);
    const lo = this.read8((a + 1) & ADDRESS_MASK);
    return ((hi << 8) | lo) & 0xffff;
  }

  read32(address: number): number {
    const a = address & ADDRESS_MASK;
    if (
      this.isSramAddress(a) ||
      this.isSramAddress((a + 1) & ADDRESS_MASK) ||
      this.isSramAddress((a + 2) & ADDRESS_MASK) ||
      this.isSramAddress((a + 3) & ADDRESS_MASK)
    ) {
      return (
        ((this.read8(a) << 24) |
          (this.read8((a + 1) & ADDRESS_MASK) << 16) |
          (this.read8((a + 2) & ADDRESS_MASK) << 8) |
          this.read8((a + 3) & ADDRESS_MASK)) >>>
        0
      );
    }
    if (a + 3 < this.rom.length) {
      return (
        ((this.rom[a] << 24) |
          (this.rom[a + 1] << 16) |
          (this.rom[a + 2] << 8) |
          this.rom[a + 3]) >>>
        0
      );
    }
    if (a >= WORK_RAM_START && a + 3 <= ADDRESS_MASK) {
      const offset = a - WORK_RAM_START;
      return (
        (((this.ram[offset] << 24) |
          (this.ram[offset + 1] << 16) |
          (this.ram[offset + 2] << 8) |
          this.ram[offset + 3]) >>>
          0)
      );
    }
    if (a >= this.rom.length && (a + 3 < WORK_RAM_START || a + 3 > ADDRESS_MASK)) {
      if (a + 3 <= ADDRESS_MASK) this.record(this.ioReads, a, 4);
      if (this.sound.is68kSoundAddress(a)) {
        const hi = this.sound.read68k16(a);
        const lo = this.sound.read68k16((a + 2) & ADDRESS_MASK);
        return ((hi << 16) | lo) >>> 0;
      }
      if (this.isVdpAddress(a)) {
        const hi = this.vdpReadWord(a);
        const lo = this.vdpReadWord((a + 2) & ADDRESS_MASK);
        return ((hi << 16) | lo) >>> 0;
      }
      return 0;
    }
    const b0 = this.read8(a);
    const b1 = this.read8((a + 1) & ADDRESS_MASK);
    const b2 = this.read8((a + 2) & ADDRESS_MASK);
    const b3 = this.read8((a + 3) & ADDRESS_MASK);
    return ((b0 << 24) | (b1 << 16) | (b2 << 8) | b3) >>> 0;
  }

  write8(address: number, value: number): void {
    const a = address & ADDRESS_MASK;
    const v = value & 0xff;
    if (this.isSramAddress(a)) {
      this.sram!.write8(a, v);
      return;
    }
    if (a < this.rom.length) {
      this.romWrites++;
      return;
    }
    if (a >= WORK_RAM_START) {
      this.ram[a - WORK_RAM_START] = v;
      return;
    }
    this.record(this.ioWrites, a, 1);
    const controllerData = this.controllerIndex(a);
    if (controllerData >= 0) {
      this.controllerDataRegisters[controllerData] = v & 0xff;
      this.updateControllerPad(controllerData);
      return;
    }
    const controllerControl = this.controllerControlIndex(a);
    if (controllerControl >= 0) {
      this.controllerControlRegisters[controllerControl] = v & 0xff;
      this.updateControllerPad(controllerControl);
      return;
    }
    if (GenesisSound.isPsgAddress(a)) {
      this.sound.write68k8(a, v);
      return;
    }
    if (this.sound.is68kSoundAddress(a)) {
      this.sound.write68k8(a, v);
      return;
    }
    if (this.isVdpAddress(a)) {
      this.vdpWriteWord(a, (v << 8) | v);
      return;
    }
  }

  write16(address: number, value: number): void {
    const a = address & ADDRESS_MASK;
    const v = value & 0xffff;
    if (this.isSramAddress(a) || this.isSramAddress((a + 1) & ADDRESS_MASK)) {
      this.write8(a, (v >>> 8) & 0xff);
      this.write8((a + 1) & ADDRESS_MASK, v & 0xff);
      return;
    }
    if (a + 1 < this.rom.length) {
      this.romWrites++;
      return;
    }
    if (a >= WORK_RAM_START && a + 1 <= ADDRESS_MASK) {
      const offset = a - WORK_RAM_START;
      this.ram[offset] = (v >>> 8) & 0xff;
      this.ram[offset + 1] = v & 0xff;
      return;
    }
    if (a >= this.rom.length && (a + 1 < WORK_RAM_START || a + 1 > ADDRESS_MASK)) {
      if (a + 1 <= ADDRESS_MASK) this.record(this.ioWrites, a, 2);
      for (let i = 0; i < 2; i++) {
        const addressByte = (a + i) & ADDRESS_MASK;
        const controllerData = this.controllerIndex(addressByte);
        if (controllerData >= 0) {
          this.controllerDataRegisters[controllerData] = i === 0 ? (v >>> 8) & 0xff : v & 0xff;
          this.updateControllerPad(controllerData);
        }
        const controllerControl = this.controllerControlIndex(addressByte);
        if (controllerControl >= 0) {
          this.controllerControlRegisters[controllerControl] = i === 0 ? (v >>> 8) & 0xff : v & 0xff;
          this.updateControllerPad(controllerControl);
        }
      }
      {
        const psgHigh = GenesisSound.isPsgAddress(a);
        const psgLow = GenesisSound.isPsgAddress((a + 1) & ADDRESS_MASK);
        if (psgHigh || psgLow) {
          // Word на стыке PSG/VDP: PSG-байт уходит в чип, второй байт — в VDP (как байтовая запись).
          const high = (v >>> 8) & 0xff;
          const low = v & 0xff;
          if (psgHigh) this.sound.write68k8(a, high);
          else if (this.isVdpAddress(a)) this.vdpWriteWord(a, (high << 8) | high);
          if (psgLow) this.sound.write68k8((a + 1) & ADDRESS_MASK, low);
          else if (this.isVdpAddress((a + 1) & ADDRESS_MASK)) {
            this.vdpWriteWord((a + 1) & ADDRESS_MASK, (low << 8) | low);
          }
          return;
        }
      }
      if (this.sound.is68kSoundAddress(a)) {
        this.sound.write68k16(a, v);
        return;
      }
      if (this.isVdpAddress(a)) {
        this.vdpWriteWord(a, v);
      }
      return;
    }
    this.write8(a, (v >>> 8) & 0xff);
    this.write8((a + 1) & ADDRESS_MASK, v & 0xff);
  }

  write32(address: number, value: number): void {
    const a = address & ADDRESS_MASK;
    const v = value >>> 0;
    if (
      this.isSramAddress(a) ||
      this.isSramAddress((a + 1) & ADDRESS_MASK) ||
      this.isSramAddress((a + 2) & ADDRESS_MASK) ||
      this.isSramAddress((a + 3) & ADDRESS_MASK)
    ) {
      this.write8(a, (v >>> 24) & 0xff);
      this.write8((a + 1) & ADDRESS_MASK, (v >>> 16) & 0xff);
      this.write8((a + 2) & ADDRESS_MASK, (v >>> 8) & 0xff);
      this.write8((a + 3) & ADDRESS_MASK, v & 0xff);
      return;
    }
    if (a + 3 < this.rom.length) {
      this.romWrites++;
      return;
    }
    if (a >= WORK_RAM_START && a + 3 <= ADDRESS_MASK) {
      const offset = a - WORK_RAM_START;
      this.ram[offset] = (v >>> 24) & 0xff;
      this.ram[offset + 1] = (v >>> 16) & 0xff;
      this.ram[offset + 2] = (v >>> 8) & 0xff;
      this.ram[offset + 3] = v & 0xff;
      return;
    }
    if (a >= this.rom.length && (a + 3 < WORK_RAM_START || a + 3 > ADDRESS_MASK)) {
      if (a + 3 <= ADDRESS_MASK) this.record(this.ioWrites, a, 4);
      for (let i = 0; i < 4; i++) {
        const addressByte = (a + i) & ADDRESS_MASK;
        const valueByte = (v >>> ((3 - i) * 8)) & 0xff;
        const controllerData = this.controllerIndex(addressByte);
        if (controllerData >= 0) {
          this.controllerDataRegisters[controllerData] = valueByte;
          this.updateControllerPad(controllerData);
        }
        const controllerControl = this.controllerControlIndex(addressByte);
        if (controllerControl >= 0) {
          this.controllerControlRegisters[controllerControl] = valueByte;
          this.updateControllerPad(controllerControl);
        }
      }
      if (this.sound.is68kSoundAddress(a)) {
        this.sound.write68k16(a, (v >>> 16) & 0xffff);
        this.sound.write68k16((a + 2) & ADDRESS_MASK, v & 0xffff);
        return;
      }
      if (this.isVdpAddress(a)) {
        this.vdpWriteWord(a, (v >>> 16) & 0xffff);
        this.vdpWriteWord((a + 2) & ADDRESS_MASK, v & 0xffff);
      }
      return;
    }
    this.write8(a, (v >>> 24) & 0xff);
    this.write8((a + 1) & ADDRESS_MASK, (v >>> 16) & 0xff);
    this.write8((a + 2) & ADDRESS_MASK, (v >>> 8) & 0xff);
    this.write8((a + 3) & ADDRESS_MASK, v & 0xff);
  }

  /**
   * Тихая запись для инициализации памяти/сентинела: пишет только в work RAM,
   * игнорируя ROM/I/O и не увеличивая счётчики обращений гостя.
   */
  writeInitial(address: number, value: number, size: EmulatorSize): void {
    const a = address & ADDRESS_MASK;
    const v = value & sizeMask(size);
    for (let i = 0; i < size; i++) {
      const byte = (v >>> ((size - 1 - i) * 8)) & 0xff;
      const target = (a + i) & ADDRESS_MASK;
      if (target >= WORK_RAM_START) {
        this.ram[target - WORK_RAM_START] = byte;
      }
    }
  }
}

class UnsupportedInstruction extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsupportedInstruction";
  }
}

class AddressError extends Error {
  constructor(
    message: string,
    readonly address = 0,
    readonly write = false,
    readonly size: EmulatorSize = 2,
  ) {
    super(message);
    this.name = "AddressError";
  }
}

/** Исключение MC68000, которое нужно доставить через таблицу векторов. */
class CpuException extends Error {
  constructor(
    readonly vector: number,
    readonly kind: string,
    readonly framePc: number,
    readonly frameSr: number,
    readonly cycles: number,
    readonly level?: number,
    readonly haltReason?: M68kStopReason,
  ) {
    super(kind);
    this.name = "CpuException";
  }
}

interface ResolvedEa {
  kind: "dreg" | "areg" | "mem" | "imm";
  reg: number;
  address: number;
  read(): number;
  write(value: number): void;
}

interface ExecResult {
  text: string;
  cycles: number;
  halt?: M68kStopReason;
}

export interface EmulatorStep {
  address: number;
  opcode: number;
  instruction: string;
  cycles: number;
  halt?: M68kStopReason;
}

export class M68kState {
  readonly memory: M68kMemoryBus;
  readonly d = new Uint32Array(8);
  readonly a = new Uint32Array(8);
  pc = 0;
  sr = 0x2700;
  /** Сохранённый USP; при S=1 активный a7 — это SSP, при S=0 активный a7 — это USP. */
  usp = 0;
  /** Этап 9.2: сохранённый SSP. Активный стек всегда в a[7]. */
  ssp = 0;
  /** Этап 9.2: выбранный режим исключений. */
  exceptionMode: M68kExceptionMode = "halt";
  /** Этап 9.2: обрабатывать trace-бит SR (T); отключается только тестовыми адаптерами. */
  traceEnabled = true;
  /** Этап 9.2: STOP ожидает прерывания. */
  stopped = false;
  /** Этап 9.2: защёлкнутая линия прерывания (0 — нет). */
  pendingInterrupt = 0;
  /** Этап 9.2: двойная ошибка/фатальный halt. */
  fatalHalt: M68kStopReason | null = null;
  /** Этап 9.2: журнал доставленных исключений. */
  readonly exceptions: EmulatorExceptionRecord[] = [];
  private instructionAddress = 0;
  private currentOpcode = 0;
  private a7AtInstructionStart = 0;
  steps = 0;
  cycles = 0;
  frame = 0;
  memoryWriteCount = 0;
  readonly memoryWrites: MemoryWriteRecord[] = [];
  private writesTruncated = false;
  private readonly maxRecordedWrites: number;
  private readonly traceLimit: number;
  readonly trace: EmulatorTraceEntry[] = [];
  readonly memoryTrace: EmulatorMemoryTraceEntry[] = [];
  private memoryTraceAddresses: Set<number> | null = null;
  private memoryTraceRanges: Array<{ start: number; end: number }> | null = null;
  private memoryTraceReads = false;
  private memoryTraceWrites = false;
  private memoryTraceIncludeInstructionAddress = false;
  private memoryTraceMaxRecords = 0;
  memoryTraceTruncated = false;

  constructor(
    memory: M68kMemoryBus,
    options: {
      maxRecordedWrites?: number;
      traceLimit?: number;
      exceptionMode?: M68kExceptionMode;
      traceEnabled?: boolean;
    } = {},
  ) {
    this.memory = memory;
    this.maxRecordedWrites = options.maxRecordedWrites ?? 500;
    this.traceLimit = options.traceLimit ?? 32;
    this.exceptionMode = options.exceptionMode ?? "halt";
    this.traceEnabled = options.traceEnabled ?? true;
  }

  /** Этап 9.2: защёлкнуть линию прерывания (останется до принятия). */
  setInterrupt(level: number): void {
    if (!Number.isInteger(level) || level < 1 || level > 7) {
      throw new Error("interrupt level must be an integer in 1..7");
    }
    if (level > this.pendingInterrupt) this.pendingInterrupt = level;
  }

  /**
   * Этап 9.2: снять линию прерывания (например, после acknowledge во внешнем устройстве).
   * Без аргумента сбрасывает любую защёлку; с уровнем — только если текущий pending >= level
   * (запрос более высокого приоритета не теряется).
   */
  clearInterrupt(level?: number): void {
    if (level === undefined || level >= this.pendingInterrupt) this.pendingInterrupt = 0;
  }

  get supervisor(): boolean {
    return (this.sr & SR_S) !== 0;
  }

  get interruptMask(): number {
    return (this.sr >>> 8) & 7;
  }

  /**
   * Этап 9.2: записать SR. В `vector`-режиме — с маской записываемых битов и переключением
   * банка стека (S=0 ↔ S=1); в legacy `halt`-режиме сохраняется прежнее прямое присваивание
   * без банков SSP/USP (совместимость анализа функций).
   */
  writeSr(value: number): void {
    if (this.exceptionMode !== "vector") {
      this.sr = value & 0xffff;
      return;
    }
    const next = value & SR_WRITE_MASK;
    const wasSupervisor = this.supervisor;
    const willBeSupervisor = (next & SR_S) !== 0;
    if (!wasSupervisor && willBeSupervisor) {
      this.usp = this.a[7] >>> 0;
      this.a[7] = this.ssp >>> 0;
    } else if (wasSupervisor && !willBeSupervisor) {
      this.ssp = this.a[7] >>> 0;
      this.a[7] = this.usp >>> 0;
    }
    this.sr = next;
  }

  /**
   * Этап 9.2: сброс MC68000 — загрузка SSP/PC из векторов 0 и 1, S=1, T=0, маска 7.
   * В отличие от конструктора, читает таблицу векторов через шину памяти.
   */
  reset(): void {
    this.sr = 0x2700;
    this.stopped = false;
    this.pendingInterrupt = 0;
    this.fatalHalt = null;
    this.ssp = this.memory.read32(0) >>> 0;
    this.usp = 0;
    this.a[7] = this.ssp;
    this.pc = this.memory.read32(4) >>> 0;
  }

  configureMemoryTrace(options: EmulatorMemoryTraceOptions | undefined): void {
    if (!options) {
      this.memoryTraceAddresses = null;
      this.memoryTraceRanges = null;
      this.memoryTraceReads = false;
      this.memoryTraceWrites = false;
      this.memoryTraceIncludeInstructionAddress = false;
      this.memoryTraceMaxRecords = 0;
      return;
    }
    this.memoryTraceAddresses = options.addresses ? new Set(options.addresses) : null;
    this.memoryTraceRanges = options.addressRanges
      ? options.addressRanges
          .map((range) => {
            const start = Math.trunc(range.start) & ADDRESS_MASK;
            const rawEnd = Math.trunc(range.end);
            const end = rawEnd > 0x1000000 ? 0x1000000 : rawEnd;
            return { start, end };
          })
          .filter((range) => range.start < range.end)
      : null;
    this.memoryTraceReads = options.includeReads !== false;
    this.memoryTraceWrites = options.includeWrites !== false;
    this.memoryTraceIncludeInstructionAddress = options.includeInstructionAddress === true;
    this.memoryTraceMaxRecords = options.maxRecords ?? 200;
  }

  private recordMemoryTrace(
    kind: "read" | "write",
    address: number,
    size: EmulatorSize,
    value: number,
  ): void {
    if (kind === "read" && !this.memoryTraceReads) return;
    if (kind === "write" && !this.memoryTraceWrites) return;
    if (this.memoryTraceAddresses && !this.memoryTraceAddresses.has(address)) return;
    if (
      this.memoryTraceRanges &&
      !this.memoryTraceRanges.some((range) => address >= range.start && address < range.end)
    ) {
      return;
    }
    if (this.memoryTraceMaxRecords <= 0) return;
    if (this.memoryTrace.length >= this.memoryTraceMaxRecords) {
      this.memoryTraceTruncated = true;
      return;
    }
    this.memoryTrace.push({
      step: this.steps,
      frame: this.frame,
      kind,
      address: address & ADDRESS_MASK,
      size,
      value: value >>> 0,
      ...(this.memoryTraceIncludeInstructionAddress ? { instructionAddress: this.instructionAddress >>> 0 } : {}),
    });
  }

  get writesAreTruncated(): boolean {
    return this.writesTruncated;
  }

  // --- Флаги ---

  private flag(mask: number): number {
    return (this.sr & mask) !== 0 ? 1 : 0;
  }

  private setFlag(mask: number, on: boolean): void {
    if (on) this.sr |= mask;
    else this.sr &= ~mask;
  }

  private condition(cc: number): boolean {
    const c = this.flag(SR_C);
    const v = this.flag(SR_V);
    const z = this.flag(SR_Z);
    const n = this.flag(SR_N);
    switch (cc & 0xf) {
      case 0x0:
        return true;
      case 0x1:
        return false;
      case 0x2:
        return c === 0 && z === 0;
      case 0x3:
        return c !== 0 || z !== 0;
      case 0x4:
        return c === 0;
      case 0x5:
        return c !== 0;
      case 0x6:
        return z === 0;
      case 0x7:
        return z !== 0;
      case 0x8:
        return v === 0;
      case 0x9:
        return v !== 0;
      case 0xa:
        return n === 0;
      case 0xb:
        return n !== 0;
      case 0xc:
        return n === v;
      case 0xd:
        return n !== v;
      case 0xe:
        return z === 0 && n === v;
      default:
        return z !== 0 || n !== v;
    }
  }

  private setLogicFlags(value: number, size: EmulatorSize): number {
    const masked = (value & sizeMask(size)) >>> 0;
    const bits = size * 8;
    this.setFlag(SR_N, ((masked >>> (bits - 1)) & 1) !== 0);
    this.setFlag(SR_Z, masked === 0);
    this.setFlag(SR_V, false);
    this.setFlag(SR_C, false);
    return masked;
  }

  private setAddFlags(
    dest: number,
    src: number,
    size: EmulatorSize,
    carryIn = 0,
    preserveZ = false,
  ): number {
    const bits = size * 8;
    const mask = sizeMask(size);
    const a = (dest & mask) >>> 0;
    const b = (src & mask) >>> 0;
    const carry = carryIn & 1;
    const full = a + b + carry;
    const result = (full & mask) >>> 0;
    this.setFlag(SR_N, ((result >>> (bits - 1)) & 1) !== 0);
    this.setFlag(SR_Z, result === 0 ? (preserveZ ? this.flag(SR_Z) !== 0 : true) : false);
    const carryOut = full > mask;
    this.setFlag(SR_C, carryOut);
    this.setFlag(SR_V, signExtend(a, bits) + signExtend(b, bits) + carry !== signExtend(result, bits));
    this.setFlag(SR_X, carryOut);
    return result;
  }

  private setSubFlags(
    dest: number,
    src: number,
    size: EmulatorSize,
    affectX = true,
    borrowIn = 0,
    preserveZ = false,
  ): number {
    const bits = size * 8;
    const mask = sizeMask(size);
    const a = (dest & mask) >>> 0;
    const b = (src & mask) >>> 0;
    const borrow = borrowIn & 1;
    const full = a - b - borrow;
    const result = (full & mask) >>> 0;
    this.setFlag(SR_N, ((result >>> (bits - 1)) & 1) !== 0);
    this.setFlag(SR_Z, result === 0 ? (preserveZ ? this.flag(SR_Z) !== 0 : true) : false);
    const borrowOut = full < 0;
    this.setFlag(SR_C, borrowOut);
    this.setFlag(SR_V, signExtend(a, bits) - signExtend(b, bits) - borrow !== signExtend(result, bits));
    if (affectX) this.setFlag(SR_X, borrowOut);
    return result;
  }

  // --- Память ---

  private checkAlignment(address: number, size: EmulatorSize, write = false): void {
    if (size > 1 && (address & 1) !== 0) {
      throw new AddressError(`odd address ${hex(address)} for ${size}-byte access`, address, write, size);
    }
  }

  private readMem(address: number, size: EmulatorSize): number {
    const a = address & ADDRESS_MASK;
    this.checkAlignment(a, size);
    let value: number;
    if (size === 1) value = this.memory.read8(a);
    else if (size === 2) value = this.memory.read16(a);
    else value = this.memory.read32(a);
    if (this.memoryTraceMaxRecords > 0) this.recordMemoryTrace("read", a, size, value);
    return value;
  }

  writeMem(address: number, value: number, size: EmulatorSize): void {
    const a = address & ADDRESS_MASK;
    this.checkAlignment(a, size, true);
    const masked = value & sizeMask(size);
    if (a >= WORK_RAM_START) {
      this.memoryWriteCount++;
      if (this.memoryWrites.length < this.maxRecordedWrites) {
        this.memoryWrites.push({ step: this.steps, address: a, size, value: masked });
      } else {
        this.writesTruncated = true;
      }
    }
    if (this.memoryTraceMaxRecords > 0) this.recordMemoryTrace("write", a, size, masked);
    if (size === 1) this.memory.write8(a, masked);
    else if (size === 2) this.memory.write16(a, masked);
    else this.memory.write32(a, masked);
  }

  private fetch16(): number {
    const value = this.memory.read16(this.pc & ADDRESS_MASK);
    this.pc = (this.pc + 2) >>> 0;
    return value;
  }

  private fetch32(): number {
    const value = this.memory.read32(this.pc & ADDRESS_MASK);
    this.pc = (this.pc + 4) >>> 0;
    return value;
  }

  private push16(value: number): void {
    this.a[7] = (this.a[7] - 2) >>> 0;
    this.writeMem(this.a[7], value, 2);
  }

  private push32(value: number): void {
    this.a[7] = (this.a[7] - 4) >>> 0;
    this.writeMem(this.a[7], value, 4);
  }

  private pop16(): number {
    const value = this.readMem(this.a[7], 2) & 0xffff;
    this.a[7] = (this.a[7] + 2) >>> 0;
    return value;
  }

  private pop32(): number {
    const value = this.readMem(this.a[7], 4);
    this.a[7] = (this.a[7] + 4) >>> 0;
    return value >>> 0;
  }

  private unsupported(message: string): never {
    throw new UnsupportedInstruction(message);
  }

  // --- Effective Address ---

  private indexedAddress(base: number, ext: number): number {
    // Brief extension word MC68000: D/A, регистр, W/L, displacement. Бит 8 и биты 10-9
    // (full-format/scale из 68020) на MC68000 не определены и здесь игнорируются —
    // масштабирования индекса на 68000 нет.
    const isAddress = (ext & 0x8000) !== 0;
    const indexReg = (ext >> 12) & 7;
    const isLong = (ext & 0x0800) !== 0;
    const disp = signExtend8(ext & 0xff);
    const raw = isAddress ? this.a[indexReg] : this.d[indexReg];
    const index = isLong ? raw | 0 : signExtend16(raw & 0xffff);
    return (base + disp + index) >>> 0;
  }

  private resolveEa(mode: number, reg: number, size: EmulatorSize): ResolvedEa {
    // Прямая адресация An для байтового операнда на MC68000 недопустима.
    if (mode === 1 && size === 1) this.unsupported("address register direct is not allowed for byte operand");
    switch (mode) {
      case 0: {
        const index = reg;
        return {
          kind: "dreg",
          reg: index,
          address: 0,
          read: () => (this.d[index] & sizeMask(size)) >>> 0,
          write: (value: number) => {
            this.d[index] = writePartial(this.d[index], value, size);
          },
        };
      }
      case 1: {
        const index = reg;
        return {
          kind: "areg",
          reg: index,
          address: this.a[index] >>> 0,
          read: () => this.a[index] >>> 0,
          write: (value: number) => {
            this.a[index] = (size === 2 ? signExtend16(value) : value) >>> 0;
          },
        };
      }
      case 2: {
        const address = this.a[reg] >>> 0;
        return this.memEa(address, size);
      }
      case 3: {
        const address = this.a[reg] >>> 0;
        const step = size === 1 && reg === 7 ? 2 : size;
        this.a[reg] = (this.a[reg] + step) >>> 0;
        return this.memEa(address, size);
      }
      case 4: {
        const step = size === 1 && reg === 7 ? 2 : size;
        this.a[reg] = (this.a[reg] - step) >>> 0;
        return this.memEa(this.a[reg] >>> 0, size);
      }
      case 5: {
        const disp = signExtend16(this.fetch16());
        return this.memEa((this.a[reg] + disp) >>> 0, size);
      }
      case 6: {
        const ext = this.fetch16();
        return this.memEa(this.indexedAddress(this.a[reg] >>> 0, ext), size);
      }
      case 7: {
        switch (reg) {
          case 0: {
            const address = signExtend16(this.fetch16()) >>> 0;
            return this.memEa(address, size);
          }
          case 1: {
            const address = this.fetch32() >>> 0;
            return this.memEa(address, size);
          }
          case 2: {
            const extAddr = this.pc;
            const disp = signExtend16(this.fetch16());
            return this.memEa((extAddr + disp) >>> 0, size);
          }
          case 3: {
            const extAddr = this.pc;
            const ext = this.fetch16();
            return this.memEa(this.indexedAddress(extAddr, ext), size);
          }
          case 4: {
            const value = size === 4 ? this.fetch32() : this.fetch16();
            return {
              kind: "imm",
              reg: 0,
              address: 0,
              read: () => (value & sizeMask(size)) >>> 0,
              write: () => {
                this.unsupported("invalid destination effective address (immediate)");
              },
            };
          }
          default:
            this.unsupported(`invalid effective address mode 7/reg ${reg}`);
        }
      }
      default:
        this.unsupported(`invalid effective address mode ${mode}`);
    }
  }

  private memEa(address: number, size: EmulatorSize): ResolvedEa {
    // Регистры/PC хранят полный 32-битный эффективный адрес; шина маскирует его до 24 бит
    // внутри readMem/writeMem (как на MC68000: адресные вычисления не обрезаются).
    const a = address >>> 0;
    return {
      kind: "mem",
      reg: 0,
      address: a,
      read: () => this.readMem(a, size),
      write: (value: number) => this.writeMem(a, value, size),
    };
  }

  private eaCycles(mode: number): number {
    switch (mode) {
      case 0:
      case 1:
        return 0;
      case 2:
      case 3:
        return 4;
      case 4:
        return 6;
      case 5:
      case 7:
        return 8;
      case 6:
        return 10;
      default:
        return 0;
    }
  }

  // --- Исключения и прерывания (Этап 9.2) ---

  /** Проверка привилегии: в режиме `halt` не enforced (совместимость с анализом функций). */
  private requireSupervisor(): void {
    if (this.exceptionMode === "vector" && !this.supervisor) {
      throw new CpuException(
        VECTOR_PRIVILEGE,
        "privilege violation",
        this.instructionAddress,
        this.sr,
        34,
        undefined,
        "unsupported-opcode",
      );
    }
  }

  /**
   * Вернуть legacy-останов (`halt`) или бросить исключение для доставки через вектор.
   * `framePc` — что положить в кадр: адрес инструкции (ILLEGAL/LINE-A/F/privilege)
   * или следующей инструкции (TRAP/TRAPV/CHK/DIV0/trace).
   */
  private exceptionResult(
    text: string,
    vector: number,
    haltReason: M68kStopReason,
    framePc: number,
    cycles = 34,
    haltCycles = cycles,
  ): ExecResult {
    if (this.exceptionMode === "halt") return { text, cycles: haltCycles, halt: haltReason };
    throw new CpuException(vector, haltReason, framePc, this.sr, cycles, undefined, haltReason);
  }

  private recordException(vector: number, kind: string, pc: number, sr: number, level?: number): void {
    if (this.exceptions.length >= 1000) return;
    this.exceptions.push({
      step: this.steps + 1,
      vector,
      kind,
      pc: pc >>> 0,
      sr: sr & 0xffff,
      ...(level !== undefined ? { level } : {}),
    });
  }

  private enterExceptionFrame(frameSr: number, level?: number): number {
    const oldSr = frameSr & 0xffff;
    let nextSr = (oldSr | SR_S) & ~SR_T;
    if (level !== undefined) nextSr = (nextSr & ~SR_MASK) | ((level & 7) << 8);
    if (!this.supervisor) {
      this.usp = this.a[7] >>> 0;
      this.a[7] = this.ssp >>> 0;
    }
    this.sr = nextSr & SR_WRITE_MASK;
    return oldSr;
  }

  private doubleFault(stepAddress: number, opcode: number, instruction: string): EmulatorStep {
    this.fatalHalt = "address-error";
    this.stopped = false;
    return {
      address: stepAddress >>> 0,
      opcode,
      instruction,
      cycles: 0,
      halt: "address-error",
    };
  }

  private deliverCpuException(exc: CpuException, stepAddress: number): EmulatorStep {
    try {
      const oldSr = this.enterExceptionFrame(exc.frameSr, exc.level);
      this.push32(exc.framePc >>> 0);
      this.push16(oldSr);
      this.ssp = this.a[7] >>> 0;
      this.pc = this.readMem((exc.vector << 2) & ADDRESS_MASK, 4) >>> 0;
      this.stopped = false;
      this.recordException(exc.vector, exc.kind, exc.framePc, oldSr, exc.level);
      return {
        address: stepAddress >>> 0,
        opcode: exc.vector === (VECTOR_INTERRUPT_BASE + (exc.level ?? 0)) && exc.level !== undefined ? 0 : this.currentOpcode,
        instruction: exc.level !== undefined ? `interrupt level ${exc.level} -> vector ${exc.vector}` : `${exc.kind} -> vector ${exc.vector}`,
        cycles: exc.cycles,
      };
    } catch (error) {
      if (error instanceof AddressError) {
        return this.doubleFault(stepAddress, this.currentOpcode, `double fault (${error.message})`);
      }
      throw error;
    }
  }

  private deliverAddressError(err: AddressError, stepAddress: number, opcodeKnown: boolean): EmulatorStep {
    if (this.exceptionMode === "halt") {
      return {
        address: stepAddress >>> 0,
        opcode: opcodeKnown ? this.currentOpcode : 0,
        instruction: `address error (${err.message})`,
        cycles: 0,
        halt: "address-error",
      };
    }
    try {
      // Если инструкция успела сделать A7 нечётным (например UNLINK с нечётным An),
      // кадр address error кладётся на исходный SSP, сохранённый к началу инструкции.
      // В user-режиме нечётный USP (например после RTE) — штатный банк; кадр кладётся
      // на сохранённый SSP. В supervisor-режиме нечётный A7 после UNLINK откатываем.
      if (this.supervisor && (this.a[7] & 1) !== 0) this.a[7] = this.a7AtInstructionStart >>> 0;
      const wasSupervisor = this.supervisor;
      const oldSr = this.enterExceptionFrame(this.sr);
      const framePc = this.pc >>> 0;
      // Групповой кадр 0 MC68000: PC, SR, IR, fault address, SSW (SSW — на вершине стека).
      // Function code: 1/5 — data (user/supervisor), 2/6 — program fetch (user/supervisor).
      const fc = opcodeKnown ? (wasSupervisor ? 5 : 1) : wasSupervisor ? 6 : 2;
      // Наблюдаемое на MC68000 слово состояния: старший байт — от IR, младший —
      // 0xB0 (read) / 0xA0 (write) | function code.
      const statusByte = (err.write ? 0xa0 : 0xb0) | fc;
      const ir = opcodeKnown ? this.currentOpcode : 0;
      const ssw = (ir & 0xff00) | statusByte;
      this.push32(framePc);
      this.push16(oldSr);
      this.push16(ir);
      this.push32(err.address >>> 0);
      this.push16(ssw);
      this.ssp = this.a[7] >>> 0;
      this.pc = this.readMem(VECTOR_ADDRESS_ERROR << 2, 4) >>> 0;
      this.stopped = false;
      this.recordException(VECTOR_ADDRESS_ERROR, "address-error", framePc, oldSr);
      return {
        address: stepAddress >>> 0,
        opcode: opcodeKnown ? this.currentOpcode : 0,
        instruction: `address error (${err.message}) -> vector ${VECTOR_ADDRESS_ERROR}`,
        cycles: 50,
      };
    } catch (error) {
      if (error instanceof AddressError) {
        return this.doubleFault(stepAddress, opcodeKnown ? this.currentOpcode : 0, `double fault (${error.message})`);
      }
      throw error;
    }
  }

  private deliverInterrupt(level: number, stepAddress: number): EmulatorStep {
    const exc = new CpuException(
      VECTOR_INTERRUPT_BASE + level,
      `interrupt level ${level}`,
      this.pc >>> 0,
      this.sr,
      44,
      level,
    );
    return this.deliverCpuException(exc, stepAddress);
  }

  // --- Шаг ---

  step(): EmulatorStep {
    const address = this.pc >>> 0;
    this.currentOpcode = 0;
    this.instructionAddress = address;
    this.a7AtInstructionStart = this.a[7] >>> 0;

    if (this.fatalHalt) {
      return { address, opcode: 0, instruction: "halted", cycles: 0, halt: this.fatalHalt };
    }

    if (this.exceptionMode === "vector") {
      const level = this.pendingInterrupt;
      if (level > 0 && (level === 7 || level > this.interruptMask)) {
        this.pendingInterrupt = 0;
        return this.deliverInterrupt(level, address);
      }
      if (this.stopped) {
        return { address, opcode: 0, instruction: "stopped (waiting for interrupt)", cycles: 4 };
      }
    }

    if ((address & 1) !== 0) {
      return this.deliverAddressError(
        new AddressError(`odd PC ${hex(address)}`, address, false, 2),
        address,
        false,
      );
    }
    const mapped = this.memory.isMapped(address);
    if (!mapped) {
      return this.deliverAddressError(
        new AddressError(`unmapped PC ${hex(address)}`, address, false, 2),
        address,
        false,
      );
    }
    const opcode = this.fetch16();
    this.currentOpcode = opcode;
    try {
      const result = this.execute(opcode);
      // Следующая выборка с нечётного адреса (после RTE/RTS/JMP/ветви) сразу даёт
      // address error; на MC68000 он приоритетнее trace-исключения.
      if (this.exceptionMode === "vector" && !result.halt && (this.pc & 1) !== 0) {
        return this.deliverAddressError(
          new AddressError(`odd PC ${hex(this.pc)}`, this.pc >>> 0, false, 2),
          address,
          true,
        );
      }
      if (this.exceptionMode === "vector" && this.traceEnabled && !result.halt && (this.sr & SR_T) !== 0) {
        // Trace: кадр указывает на следующую инструкцию; STOP отменяется trace-исключением.
        this.stopped = false;
        return this.deliverCpuException(
          new CpuException(VECTOR_TRACE, "trace", this.pc >>> 0, this.sr, 34),
          address,
        );
      }
      return {
        address,
        opcode,
        instruction: result.text,
        cycles: result.cycles,
        ...(result.halt ? { halt: result.halt } : {}),
      };
    } catch (error) {
      if (error instanceof CpuException) {
        if (this.exceptionMode === "halt") {
          return {
            address,
            opcode,
            instruction: error.message,
            cycles: error.cycles,
            halt: error.haltReason ?? "unsupported-opcode",
          };
        }
        return this.deliverCpuException(error, address);
      }
      if (error instanceof UnsupportedInstruction) {
        if (this.exceptionMode === "vector") {
          return this.deliverCpuException(
            new CpuException(VECTOR_ILLEGAL, `illegal instruction (${error.message})`, address, this.sr, 34),
            address,
          );
        }
        return {
          address,
          opcode,
          instruction: `unsupported: ${error.message} (opcode ${hex(opcode, 4)})`,
          cycles: 0,
          halt: "unsupported-opcode",
        };
      }
      if (error instanceof AddressError) {
        return this.deliverAddressError(error, address, true);
      }
      throw error;
    }
  }

  recordTrace(entry: EmulatorTraceEntry): void {
    if (this.traceLimit <= 0) return;
    this.trace.push(entry);
    if (this.trace.length > this.traceLimit) this.trace.shift();
  }

  private execute(op: number): ExecResult {
    const top = (op >> 12) & 0xf;
    switch (top) {
      case 0x0:
        return this.execGroup0(op);
      case 0x1:
      case 0x2:
      case 0x3:
        return this.execMove(op);
      case 0x4:
        return this.execGroup4(op);
      case 0x5:
        return this.execGroup5(op);
      case 0x6:
        return this.execBcc(op);
      case 0x7:
        return this.execMoveq(op);
      case 0x8:
        return this.execGroup8(op);
      case 0x9:
        return this.execAddSub(op, true);
      case 0xa:
        return this.exceptionResult("line-a exception", VECTOR_LINE_A, "line-a", this.instructionAddress);
      case 0xb:
        return this.execGroupB(op);
      case 0xc:
        return this.execGroupC(op);
      case 0xd:
        return this.execAddSub(op, false);
      case 0xe:
        return this.execShift(op);
      default:
        return this.exceptionResult("line-f exception", VECTOR_LINE_F, "line-f", this.instructionAddress);
    }
  }

  // --- Группа 0: immediate / bit ops / MOVEP ---

  private execGroup0(op: number): ExecResult {
    const high = op & 0xff00;

    // ORI/ANDI/EORI to CCR/SR
    if (high === 0x0000 || high === 0x0200 || high === 0x0a00) {
      const name = high === 0x0000 ? "ori" : high === 0x0200 ? "andi" : "eori";
      if (op === 0x003c || op === 0x023c || op === 0x0a3c) {
        const imm = this.fetch16() & 0xff;
        const current = this.sr & 0xff;
        const next =
          high === 0x0000 ? current | imm : high === 0x0200 ? current & imm : current ^ imm;
        this.sr = (this.sr & ~0x1f) | (next & 0x1f);
        return { text: `${name} #${hex(imm, 2)}, ccr`, cycles: 20 };
      }
      if (op === 0x007c || op === 0x027c || op === 0x0a7c) {
        this.requireSupervisor();
        const imm = this.fetch16();
        const next =
          high === 0x0000 ? this.sr | imm : high === 0x0200 ? this.sr & imm : this.sr ^ imm;
        this.writeSr(next & 0xffff);
        return { text: `${name} #${hex(imm, 4)}, sr`, cycles: 20 };
      }
    }

    // BTST/BCHG/BCLR/BSET (static)
    if (high === 0x0800) {
      return this.execBitOp(op, false);
    }
    // BTST/BCHG/BCLR/BSET (dynamic) и MOVEP
    if ((op & 0xf100) === 0x0100) {
      return this.execBitOp(op, true);
    }

    const immNames: Record<number, string> = {
      0x0000: "ori",
      0x0200: "andi",
      0x0400: "subi",
      0x0600: "addi",
      0x0a00: "eori",
      0x0c00: "cmpi",
    };
    const name = Object.hasOwn(immNames, high) ? immNames[high] : undefined;
    if (name) {
      const sizeBits = (op >> 6) & 3;
      if (sizeBits === 3) this.unsupported(`${name} with invalid size`);
      const size: EmulatorSize = sizeBits === 0 ? 1 : sizeBits === 1 ? 2 : 4;
      const imm = size === 4 ? this.fetch32() : this.fetch16();
      const mode = (op >> 3) & 7;
      const reg = op & 7;
      if (!isDataAlterable(mode, reg)) this.unsupported(`${name} with invalid destination`);
      const ea = this.resolveEa(mode, reg, size);
      const dst = ea.read();
      let result: number;
      if (name === "ori") result = this.setLogicFlags(dst | imm, size);
      else if (name === "andi") result = this.setLogicFlags(dst & imm, size);
      else if (name === "eori") result = this.setLogicFlags(dst ^ imm, size);
      else if (name === "addi") result = this.setAddFlags(dst, imm, size);
      else if (name === "subi") result = this.setSubFlags(dst, imm, size);
      else result = this.setSubFlags(dst, imm, size, false);
      if (name !== "cmpi") ea.write(result);
      return {
        text: `${name}.${sizeSuffix(size)} #${hex(imm & sizeMask(size), size * 2)}, ${this.eaText(mode, reg)}`,
        cycles: 8 + this.eaCycles(mode),
      };
    }

    return this.unsupported(`group 0 opcode ${hex(op, 4)}`);
  }

  private eaText(mode: number, reg: number): string {
    if (mode === 0) return `d${reg}`;
    if (mode === 1) return `a${reg}`;
    if (mode === 2) return `(a${reg})`;
    if (mode === 3) return `(a${reg})+`;
    if (mode === 4) return `-(a${reg})`;
    if (mode === 7 && reg === 1) return "(abs.l)";
    if (mode === 7 && reg === 0) return "(abs.w)";
    return `(ea ${mode}/${reg})`;
  }

  private execBitOp(op: number, dynamic: boolean): ExecResult {
    const mode = (op >> 3) & 7;
    const eaReg = op & 7;

    if (dynamic && mode === 1) {
      // MOVEP
      const dn = (op >> 9) & 7;
      const kind = (op >> 6) & 3;
      const disp = signExtend16(this.fetch16());
      const base = (this.a[eaReg] + disp) >>> 0;
      if (kind === 0 || kind === 1) {
        let value = 0;
        const count = kind === 1 ? 4 : 2;
        for (let i = 0; i < count; i++) {
          value = ((value << 8) | this.memory.read8((base + i * 2) & ADDRESS_MASK)) >>> 0;
        }
        if (kind === 0) this.d[dn] = writePartial(this.d[dn], signExtend16(value & 0xffff), 2);
        else this.d[dn] = value >>> 0;
      } else {
        const count = kind === 3 ? 4 : 2;
        const value = this.d[dn] >>> 0;
        for (let i = 0; i < count; i++) {
          const shift = (count - 1 - i) * 8;
          this.writeMem((base + i * 2) & ADDRESS_MASK, (value >>> shift) & 0xff, 1);
        }
      }
      const suffix = kind === 1 || kind === 3 ? "l" : "w";
      return { text: `movep.${suffix} d${dn}, (${hex(disp, 4)},a${eaReg})`, cycles: 16 };
    }

    const type = (op >> 6) & 3; // 0 btst, 1 bchg, 2 bclr, 3 bset
    const bitNumber = dynamic ? this.d[(op >> 9) & 7] : this.fetch16();
    if (type === 0) {
      // BTST: Dn, память (включая PC-relative) или immediate; An недопустим.
      if (mode === 1) {
        this.unsupported("BTST with invalid effective address");
      }
    } else if (!isDataAlterable(mode, eaReg) || mode === 1) {
      // BCHG/BCLR/BSET изменяют приёмник: только data-alterable (без PC-relative).
      this.unsupported(`${type === 1 ? "BCHG" : type === 2 ? "BCLR" : "BSET"} with invalid effective address`);
    }
    const ea = this.resolveEa(mode, eaReg, 1);
    const name = type === 0 ? "btst" : type === 1 ? "bchg" : type === 2 ? "bclr" : "bset";

    if (ea.kind === "dreg") {
      const index = ea.reg;
      const bit = bitNumber & 31;
      const value = this.d[index] >>> 0;
      const oldBit = (value >>> bit) & 1;
      this.setFlag(SR_Z, oldBit === 0);
      const mask = (1 << bit) >>> 0;
      if (type === 1) this.d[index] = (value ^ mask) >>> 0;
      else if (type === 2) this.d[index] = (value & ~mask) >>> 0;
      else if (type === 3) this.d[index] = (value | mask) >>> 0;
      return { text: `${name} #${bit}, d${index}`, cycles: 6 };
    }
    if (ea.kind === "mem" || (ea.kind === "imm" && type === 0)) {
      const bit = bitNumber & 7;
      const value = ea.read() & 0xff;
      const oldBit = (value >>> bit) & 1;
      this.setFlag(SR_Z, oldBit === 0);
      if (type === 1) ea.write(value ^ (1 << bit));
      else if (type === 2) ea.write(value & ~(1 << bit));
      else if (type === 3) ea.write(value | (1 << bit));
      return { text: `${name} #${bit}, ${this.eaText(mode, eaReg)}`, cycles: 8 + this.eaCycles(mode) };
    }
    return this.unsupported(`${name} with invalid destination ${mode}/${eaReg}`);
  }

  // --- MOVE / MOVEA ---

  private execMove(op: number): ExecResult {
    const sizeBits = (op >> 12) & 3;
    const size: EmulatorSize = sizeBits === 1 ? 1 : sizeBits === 3 ? 2 : 4;
    const destMode = (op >> 6) & 7;
    const destReg = (op >> 9) & 7;
    const srcMode = (op >> 3) & 7;
    const srcReg = op & 7;
    const suffix = sizeSuffix(size);

    if (size === 1 && srcMode === 1) this.unsupported("MOVE.B from address register is not allowed");
    const src = this.resolveEa(srcMode, srcReg, size);
    const value = src.read() & sizeMask(size);

    if (destMode === 1) {
      if (size === 1) this.unsupported("MOVEA.B is not a valid 68000 instruction");
      const v = size === 2 ? signExtend16(value) : value;
      this.a[destReg] = v >>> 0;
      return {
        text: `movea.${suffix} ${this.eaText(srcMode, srcReg)}, a${destReg}`,
        cycles: 4 + this.eaCycles(srcMode),
      };
    }

    if (!isDataAlterable(destMode, destReg)) {
      this.unsupported(`MOVE with invalid destination mode ${destMode}/${destReg}`);
    }
    const dest = this.resolveEa(destMode, destReg, size);
    if (dest.kind !== "dreg" && dest.kind !== "mem") {
      this.unsupported(`MOVE with invalid destination mode ${destMode}/${destReg}`);
    }
    dest.write(value);
    this.setLogicFlags(value, size);
    return {
      text: `move.${suffix} ${this.eaText(srcMode, srcReg)}, ${this.eaText(destMode, destReg)}`,
      cycles: 4 + this.eaCycles(srcMode) + this.eaCycles(destMode),
    };
  }

  private execMoveq(op: number): ExecResult {
    const reg = (op >> 9) & 7;
    const imm = signExtend8(op & 0xff) >>> 0;
    this.d[reg] = imm;
    this.setLogicFlags(imm, 4);
    return { text: `moveq #${hex(op & 0xff, 2)}, d${reg}`, cycles: 4 };
  }

  // --- Группа 4: misc ---

  private execGroup4(op: number): ExecResult {
    // CHK.W Dn,<ea> (CHK.L — только 68020, на MC68000 это illegal)
    if ((op & 0xf1c0) === 0x4180) {
      const reg = (op >> 9) & 7;
      const mode = (op >> 3) & 7;
      const eaReg = op & 7;
      const ea = this.resolveEa(mode, eaReg, 2);
      const bound = signExtend16(ea.read() & 0xffff);
      const value = signExtend16(this.d[reg] & 0xffff);
      // MC68000 CHK: Z = (Dn == 0), V = C = 0 (недокументировано, но так на железе);
      // N устанавливается только при trap и только если Dn < 0.
      this.setFlag(SR_Z, value === 0);
      this.setFlag(SR_V, false);
      this.setFlag(SR_C, false);
      this.setFlag(SR_N, value < 0);
      if (value < 0 || value > bound) {
        return this.exceptionResult(
          `chk.w ${this.eaText(mode, eaReg)}, d${reg}`,
          VECTOR_CHK,
          "trap",
          this.pc >>> 0,
          10 + this.eaCycles(mode),
        );
      }
      return { text: `chk.w ${this.eaText(mode, eaReg)}, d${reg}`, cycles: 10 + this.eaCycles(mode) };
    }

    // MOVE from SR / to CCR / to SR
    if ((op & 0xffc0) === 0x40c0) {
      const mode = (op >> 3) & 7;
      const reg = op & 7;
      if (!isDataAlterable(mode, reg)) this.unsupported("MOVE from SR with invalid destination");
      const ea = this.resolveEa(mode, reg, 2);
      ea.write(this.sr & 0xffff);
      return { text: `move.w sr, ${this.eaText(mode, reg)}`, cycles: 6 + this.eaCycles(mode) };
    }
    if ((op & 0xffc0) === 0x44c0) {
      const mode = (op >> 3) & 7;
      const reg = op & 7;
      const ea = this.resolveEa(mode, reg, 2);
      const value = ea.read() & 0xffff;
      this.sr = (this.sr & ~0x1f) | (value & 0x1f);
      return { text: `move.w ${this.eaText(mode, reg)}, ccr`, cycles: 12 + this.eaCycles(mode) };
    }
    if ((op & 0xffc0) === 0x46c0) {
      this.requireSupervisor();
      const mode = (op >> 3) & 7;
      const reg = op & 7;
      const ea = this.resolveEa(mode, reg, 2);
      this.writeSr(ea.read() & 0xffff);
      return { text: `move.w ${this.eaText(mode, reg)}, sr`, cycles: 12 + this.eaCycles(mode) };
    }

    // LINK / UNLK
    if ((op & 0xfff8) === 0x4e50) {
      const an = op & 7;
      const disp = signExtend16(this.fetch16());
      const oldAn = this.a[an] >>> 0;
      this.a[7] = (this.a[7] - 4) >>> 0;
      this.writeMem(this.a[7], oldAn, 4);
      this.a[an] = this.a[7];
      this.a[7] = (this.a[7] + disp) >>> 0;
      return { text: `link a${an}, #${disp}`, cycles: 16 };
    }
    if ((op & 0xfff8) === 0x4e58) {
      const an = op & 7;
      this.a[7] = this.a[an] >>> 0;
      this.a[an] = this.pop32();
      return { text: `unlk a${an}`, cycles: 12 };
    }
    if ((op & 0xfff8) === 0x4e60) {
      this.requireSupervisor();
      const an = op & 7;
      this.usp = this.a[an] >>> 0;
      return { text: `move.l a${an}, usp`, cycles: 4 };
    }
    if ((op & 0xfff8) === 0x4e68) {
      this.requireSupervisor();
      const an = op & 7;
      this.a[an] = (this.usp & 0xffffffff) >>> 0;
      return { text: `move.l usp, a${an}`, cycles: 4 };
    }

    // TRAP #n
    if ((op & 0xfff0) === 0x4e40) {
      return this.exceptionResult(
        `trap #${op & 0xf}`,
        VECTOR_TRAP_BASE + (op & 0xf),
        "trap",
        this.pc >>> 0,
      );
    }

    switch (op) {
      case 0x4e70:
        this.requireSupervisor();
        return { text: "reset", cycles: 132 };
      case 0x4e71:
        return { text: "nop", cycles: 4 };
      case 0x4e72: {
        this.requireSupervisor();
        const imm = this.fetch16();
        this.writeSr(imm & 0xffff);
        if (this.exceptionMode === "halt") {
          return { text: `stop #${hex(imm, 4)}`, cycles: 4, halt: "stop" };
        }
        this.stopped = true;
        return { text: `stop #${hex(imm, 4)}`, cycles: 4 };
      }
      case 0x4e73: {
        this.requireSupervisor();
        const newSr = this.pop16();
        const newPc = this.pop32();
        this.writeSr(newSr & 0xffff);
        this.pc = newPc >>> 0;
        return { text: "rte", cycles: 20 };
      }
      case 0x4e75: {
        const ret = this.pop32();
        this.pc = ret;
        return { text: "rts", cycles: 16, ...(ret === 0 ? { halt: "returned" as const } : {}) };
      }
      case 0x4e76: {
        if (this.flag(SR_V) !== 0) {
          return this.exceptionResult("trapv", VECTOR_TRAPV, "trap", this.pc >>> 0);
        }
        return { text: "trapv", cycles: 4 };
      }
      case 0x4e77: {
        const ccr = this.pop16();
        if (this.exceptionMode === "vector") this.sr = (this.sr & ~0x1f) | (ccr & 0x1f);
        else this.sr = (this.sr & ~0x1f) | (ccr & 0x1f);
        this.pc = this.pop32();
        return { text: "rtr", cycles: 20 };
      }
      case 0x4afc:
        return this.exceptionResult("illegal", VECTOR_ILLEGAL, "illegal", this.instructionAddress);
      default:
        break;
    }

    // JSR / JMP
    if ((op & 0xffc0) === 0x4e80 || (op & 0xffc0) === 0x4ec0) {
      const isCall = (op & 0xffc0) === 0x4e80;
      const mode = (op >> 3) & 7;
      const reg = op & 7;
      if (mode === 0 || mode === 1 || mode === 3 || mode === 4 || (mode === 7 && reg >= 4)) {
        this.unsupported(`${isCall ? "JSR" : "JMP"} with invalid effective address`);
      }
      const target = this.resolveEa(mode, reg, 4);
      if (isCall) {
        this.push32(this.pc);
        this.pc = target.address >>> 0;
      } else {
        this.pc = target.address >>> 0;
      }
      return {
        text: `${isCall ? "jsr" : "jmp"} ${this.eaText(mode, reg)}`,
        cycles: isCall ? 16 : 8,
      };
    }

    // EXT.W / EXT.L (до MOVEM: их маски пересекаются при mode=0/Dn)
    if ((op & 0xfff8) === 0x4880) {
      const reg = op & 7;
      const value = signExtend8(this.d[reg] & 0xff);
      this.d[reg] = writePartial(this.d[reg], value, 2);
      this.setLogicFlags(value, 2);
      return { text: `ext.w d${reg}`, cycles: 4 };
    }
    if ((op & 0xfff8) === 0x48c0) {
      const reg = op & 7;
      const value = signExtend16(this.d[reg] & 0xffff);
      this.d[reg] = value >>> 0;
      this.setLogicFlags(value, 4);
      return { text: `ext.l d${reg}`, cycles: 4 };
    }

    // MOVEM
    if ((op & 0xff80) === 0x4880 || (op & 0xff80) === 0x4c80) {
      return this.execMovem(op);
    }

    // SWAP Dn
    if ((op & 0xfff8) === 0x4840) {
      const reg = op & 7;
      const value = this.d[reg] >>> 0;
      const swapped = (((value & 0xffff) << 16) | (value >>> 16)) >>> 0;
      this.d[reg] = swapped;
      this.setLogicFlags(swapped, 4);
      return { text: `swap d${reg}`, cycles: 4 };
    }

    // PEA
    if ((op & 0xffc0) === 0x4840) {
      const mode = (op >> 3) & 7;
      const reg = op & 7;
      if (mode === 0 || mode === 1 || mode === 3 || mode === 4 || (mode === 7 && reg >= 4)) {
        this.unsupported("PEA with invalid effective address");
      }
      const ea = this.resolveEa(mode, reg, 4);
      if (ea.kind !== "mem") this.unsupported("PEA with invalid effective address");
      this.push32(ea.address);
      return { text: `pea ${this.eaText(mode, reg)}`, cycles: 12 + this.eaCycles(mode) };
    }

    // LEA
    if ((op & 0xf1c0) === 0x41c0) {
      const an = (op >> 9) & 7;
      const mode = (op >> 3) & 7;
      const reg = op & 7;
      if (mode === 0 || mode === 1 || mode === 3 || mode === 4 || (mode === 7 && reg >= 4)) {
        this.unsupported("LEA with invalid effective address");
      }
      const ea = this.resolveEa(mode, reg, 4);
      this.a[an] = ea.address >>> 0;
      return {
        text: `lea ${this.eaText(mode, reg)}, a${an}`,
        cycles: 4 + this.eaCycles(mode),
      };
    }

    // TST
    if ((op & 0xff00) === 0x4a00 && (op & 0x00c0) !== 0x00c0) {
      const sizeBits = (op >> 6) & 3;
      if (sizeBits === 3) this.unsupported("TST with invalid size");
      const size: EmulatorSize = sizeBits === 0 ? 1 : sizeBits === 1 ? 2 : 4;
      const mode = (op >> 3) & 7;
      const reg = op & 7;
      if (!isDataAlterable(mode, reg)) this.unsupported("TST with invalid effective address");
      const ea = this.resolveEa(mode, reg, size);
      this.setLogicFlags(ea.read(), size);
      return { text: `tst.${sizeSuffix(size)} ${this.eaText(mode, reg)}`, cycles: 4 + this.eaCycles(mode) };
    }

    // TAS
    if ((op & 0xffc0) === 0x4ac0) {
      const mode = (op >> 3) & 7;
      const reg = op & 7;
      if (!isDataAlterable(mode, reg)) this.unsupported("TAS with invalid effective address");
      const ea = this.resolveEa(mode, reg, 1);
      if (ea.kind !== "dreg" && ea.kind !== "mem") this.unsupported("TAS with invalid effective address");
      const value = ea.read() & 0xff;
      this.setLogicFlags(value, 1);
      ea.write(value | 0x80);
      return { text: `tas ${this.eaText(mode, reg)}`, cycles: 4 + this.eaCycles(mode) };
    }

    // NBCD
    if ((op & 0xffc0) === 0x4800) {
      const mode = (op >> 3) & 7;
      const reg = op & 7;
      if (!isDataAlterable(mode, reg)) this.unsupported("NBCD with invalid effective address");
      const ea = this.resolveEa(mode, reg, 1);
      if (ea.kind !== "dreg" && ea.kind !== "mem") this.unsupported("NBCD with invalid effective address");
      const value = ea.read() & 0xff;
      const result = this.bcdSubtract(0, value, this.flag(SR_X));
      ea.write(result);
      return { text: `nbcd ${this.eaText(mode, reg)}`, cycles: 6 + this.eaCycles(mode) };
    }

    // CLR / NEG / NEGX / NOT
    const group4 = op & 0xff00;
    if (group4 === 0x4000 || group4 === 0x4200 || group4 === 0x4400 || group4 === 0x4600) {
      const sizeBits = (op >> 6) & 3;
      if (sizeBits === 3) this.unsupported(`group 4 ${hex(group4, 4)} with invalid size`);
      const size: EmulatorSize = sizeBits === 0 ? 1 : sizeBits === 1 ? 2 : 4;
      const mode = (op >> 3) & 7;
      const reg = op & 7;
      if (!isDataAlterable(mode, reg)) {
        this.unsupported(`group 4 op with invalid destination ${mode}/${reg}`);
      }
      const ea = this.resolveEa(mode, reg, size);
      let name: string;
      let result: number;
      if (group4 === 0x4200) {
        name = "clr";
        this.setFlag(SR_N, false);
        this.setFlag(SR_Z, true);
        this.setFlag(SR_V, false);
        this.setFlag(SR_C, false);
        result = 0;
      } else if (group4 === 0x4400) {
        name = "neg";
        result = this.setSubFlags(0, ea.read(), size);
      } else if (group4 === 0x4000) {
        name = "negx";
        result = this.setSubFlags(0, ea.read(), size, true, this.flag(SR_X), true);
      } else {
        name = "not";
        result = this.setLogicFlags(~ea.read(), size);
      }
      ea.write(result);
      return {
        text: `${name}.${sizeSuffix(size)} ${this.eaText(mode, reg)}`,
        cycles: 6 + this.eaCycles(mode),
      };
    }

    return this.unsupported(`group 4 opcode ${hex(op, 4)}`);
  }

  private execMovem(op: number): ExecResult {
    const toMemory = (op & 0xff80) === 0x4880;
    const longSize = (op & 0x0040) !== 0;
    const size: EmulatorSize = longSize ? 4 : 2;
    const mask = this.fetch16();
    const mode = (op >> 3) & 7;
    const reg = op & 7;

    if (toMemory) {
      if (mode === 0 || mode === 1 || mode === 3 || (mode === 7 && (reg === 2 || reg === 3 || reg >= 4))) {
        this.unsupported("MOVEM to memory with invalid effective address");
      }
      if (mode === 4) {
        const an = reg;
        let count = 0;
        // Значения регистров снимаются до каких-либо декрементов: если An входит в
        // список, сохраняется его исходное значение (MC68000).
        const savedA = this.a.slice();
        const savedD = this.d.slice();
        for (let i = 0; i < 16; i++) {
          if ((mask & (1 << i)) === 0) continue;
          const targetReg = i < 8 ? 7 - i : 15 - i;
          const value = i < 8 ? savedA[targetReg] : savedD[targetReg];
          this.a[an] = (this.a[an] - size) >>> 0;
          this.writeMem(this.a[an], value, size);
          count++;
        }
        return { text: `movem.${longSize ? "l" : "w"} ..., -(a${an})`, cycles: 8 + count * 4 };
      }
      let address: number;
      if (mode === 3) {
        address = this.a[reg] >>> 0;
      } else {
        address = this.resolveEa(mode, reg, size).address >>> 0;
      }
      let count = 0;
      for (let i = 0; i < 16; i++) {
        if ((mask & (1 << i)) === 0) continue;
        const value = i < 8 ? this.d[i] : this.a[i - 8];
        this.writeMem(address, value, size);
        address = (address + size) >>> 0;
        count++;
      }
      if (mode === 3) this.a[reg] = address;
      return { text: `movem.${longSize ? "l" : "w"} ..., ${this.eaText(mode, reg)}`, cycles: 8 + count * 4 };
    }

    if (mode === 0 || mode === 1 || mode === 4 || (mode === 7 && (reg === 4 || reg > 4))) {
      this.unsupported("MOVEM to registers with invalid effective address");
    }
    let address: number;
    if (mode === 3) {
      address = this.a[reg] >>> 0;
    } else {
      address = this.resolveEa(mode, reg, size).address >>> 0;
    }
    let count = 0;
    for (let i = 0; i < 16; i++) {
      if ((mask & (1 << i)) === 0) continue;
      const raw = this.readMem(address, size);
      const value = size === 2 ? signExtend16(raw) >>> 0 : raw >>> 0;
      if (i < 8) this.d[i] = value;
      else this.a[i - 8] = value;
      address = (address + size) >>> 0;
      count++;
    }
    if (mode === 3) this.a[reg] = address;
    return { text: `movem.${longSize ? "l" : "w"} ${this.eaText(mode, reg)}, ...`, cycles: 12 + count * 4 };
  }

  // --- Группа 5: ADDQ/SUBQ/DBcc/Scc ---

  private execGroup5(op: number): ExecResult {
    const mode = (op >> 3) & 7;
    const reg = op & 7;
    const sizeBits = (op >> 6) & 3;
    const cc = (op >> 8) & 0xf;

    if (sizeBits === 3) {
      if (mode === 1) {
        // DBcc
        const extAddr = this.pc;
        const disp = signExtend16(this.fetch16());
        const name = `db${CONDITION_NAMES[cc]}`;
        if (!this.condition(cc)) {
          const low = ((this.d[reg] & 0xffff) - 1) & 0xffff;
          this.d[reg] = ((this.d[reg] & 0xffff0000) | low) >>> 0;
          if (low !== 0xffff) {
            this.pc = (extAddr + disp) >>> 0;
            return { text: `${name} d${reg}, ${hex(this.pc)}`, cycles: 12 };
          }
        }
        return { text: `${name} d${reg}, ${hex((extAddr + disp) >>> 0)}`, cycles: 8 };
      }
      // Scc (data alterable EA; An, PC-relative и #imm недопустимы)
      if (mode === 1 || (mode === 7 && reg >= 2)) {
        this.unsupported(`Scc with invalid effective address ${mode}/${reg}`);
      }
      const ea = this.resolveEa(mode, reg, 1);
      ea.write(this.condition(cc) ? 0xff : 0x00);
      return {
        text: `s${CONDITION_NAMES[cc]} ${this.eaText(mode, reg)}`,
        cycles: 6 + this.eaCycles(mode),
      };
    }

    const isSub = (op & 0x0100) !== 0;
    const rawData = (op >> 9) & 7;
    const data = rawData === 0 ? 8 : rawData;
    const size: EmulatorSize = sizeBits === 0 ? 1 : sizeBits === 1 ? 2 : 4;
    const name = isSub ? "subq" : "addq";

    if (mode === 1) {
      if (sizeBits === 0) this.unsupported(`${name}.b with address register destination`);
      this.a[reg] = (isSub ? this.a[reg] - data : this.a[reg] + data) >>> 0;
      return { text: `${name}.l #${data}, a${reg}`, cycles: 8 };
    }
    if (!isDataAlterable(mode, reg)) this.unsupported(`${name} with invalid destination ${mode}/${reg}`);
    const ea = this.resolveEa(mode, reg, size);
    if (ea.kind !== "dreg" && ea.kind !== "mem") {
      this.unsupported(`${name} with invalid destination ${mode}/${reg}`);
    }
    const dst = ea.read();
    const result = isSub ? this.setSubFlags(dst, data, size) : this.setAddFlags(dst, data, size);
    ea.write(result);
    return {
      text: `${name}.${sizeSuffix(size)} #${data}, ${this.eaText(mode, reg)}`,
      cycles: 4 + this.eaCycles(mode),
    };
  }

  // --- Bcc / BRA / BSR ---

  private execBcc(op: number): ExecResult {
    const cc = (op >> 8) & 0xf;
    const disp8 = op & 0xff;
    const nextAddr = this.pc;
    let target: number;
    let suffix: "s" | "w";
    if (disp8 === 0) {
      const disp = signExtend16(this.fetch16());
      target = (nextAddr + disp) >>> 0;
      suffix = "w";
    } else {
      target = (nextAddr + signExtend8(disp8)) >>> 0;
      suffix = "s";
    }

    if (cc === 0) {
      this.pc = target;
      return { text: `bra.${suffix} ${hex(target)}`, cycles: 10 };
    }
    if (cc === 1) {
      this.push32(this.pc);
      this.pc = target;
      return { text: `bsr.${suffix} ${hex(target)}`, cycles: 18 };
    }
    const taken = this.condition(cc);
    if (taken) this.pc = target;
    return {
      text: `b${CONDITION_NAMES[cc]}.${suffix} ${hex(target)}${taken ? "" : " (not taken)"}`,
      cycles: taken ? 10 : 8,
    };
  }

  // --- Группа 8: OR / DIVU / DIVS ---

  private execGroup8(op: number): ExecResult {
    const reg = (op >> 9) & 7;
    const opmode = (op >> 6) & 7;
    const mode = (op >> 3) & 7;
    const eaReg = op & 7;

    // SBCD overlap с OR Dn,Dn (mode 0/1, размер byte)
    if ((op & 0xf1f0) === 0x8100) {
      return this.execAbcd(op, true);
    }

    if (opmode === 3 || opmode === 7) {
      const isSigned = opmode === 7;
      const ea = this.resolveEa(mode, eaReg, 2);
      const divisorRaw = ea.read() & 0xffff;
      const name = isSigned ? "divs" : "divu";
      const dividend = this.d[reg] | 0;
      const dividendUnsigned = this.d[reg] >>> 0;

      if (isSigned) {
        const divisor = signExtend16(divisorRaw);
        if (divisor === 0) {
          return this.exceptionResult(
            `${name}.w ${this.eaText(mode, eaReg)}, d${reg}`,
            VECTOR_DIVIDE_BY_ZERO,
            "division-by-zero",
            this.pc >>> 0,
            34,
            4,
          );
        }
        const quotient = Math.trunc(dividend / divisor);
        if (quotient < -32768 || quotient > 32767) {
          // Переполнение DIVS: N=1, V=1, Z=0, C=0 (X сохраняется), Dn не меняется.
          this.setFlag(SR_N, true);
          this.setFlag(SR_Z, false);
          this.setFlag(SR_V, true);
          this.setFlag(SR_C, false);
        } else {
          const remainder = dividend % divisor;
          this.d[reg] = (((remainder & 0xffff) << 16) | (quotient & 0xffff)) >>> 0;
          this.setFlag(SR_V, false);
          this.setFlag(SR_C, false);
          this.setFlag(SR_N, ((quotient & 0xffff) >>> 15) !== 0);
          this.setFlag(SR_Z, (quotient & 0xffff) === 0);
        }
      } else {
        const divisor = divisorRaw >>> 0;
        if (divisor === 0) {
          return this.exceptionResult(
            `${name}.w ${this.eaText(mode, eaReg)}, d${reg}`,
            VECTOR_DIVIDE_BY_ZERO,
            "division-by-zero",
            this.pc >>> 0,
            34,
            4,
          );
        }
        const quotient = Math.floor(dividendUnsigned / divisor);
        if (quotient > 0xffff) {
          // Переполнение DIVU: V=1, N=1, Z=0, C=0 (X сохраняется), Dn не меняется.
          this.setFlag(SR_N, true);
          this.setFlag(SR_Z, false);
          this.setFlag(SR_V, true);
          this.setFlag(SR_C, false);
        } else {
          const remainder = dividendUnsigned % divisor;
          this.d[reg] = (((remainder & 0xffff) << 16) | (quotient & 0xffff)) >>> 0;
          this.setFlag(SR_V, false);
          this.setFlag(SR_C, false);
          this.setFlag(SR_N, ((quotient & 0xffff) >>> 15) !== 0);
          this.setFlag(SR_Z, (quotient & 0xffff) === 0);
        }
      }
      return {
        text: `${name}.w ${this.eaText(mode, eaReg)}, d${reg}`,
        cycles: (isSigned ? 154 : 140) + this.eaCycles(mode),
      };
    }

    const direction = (opmode & 4) !== 0;
    const sizeBits = opmode & 3;
    if (sizeBits === 3) this.unsupported(`OR opmode ${opmode}`);
    const size: EmulatorSize = sizeBits === 0 ? 1 : sizeBits === 1 ? 2 : 4;
    if (!direction) {
      const ea = this.resolveEa(mode, eaReg, size);
      const result = this.setLogicFlags((this.d[reg] | ea.read()) >>> 0, size);
      this.d[reg] = writePartial(this.d[reg], result, size);
    } else {
      if (!isDataAlterable(mode, eaReg)) this.unsupported("OR with invalid destination");
      const ea = this.resolveEa(mode, eaReg, size);
      const result = this.setLogicFlags((ea.read() | this.d[reg]) >>> 0, size);
      ea.write(result);
    }
    return {
      text: `or.${sizeSuffix(size)} ${this.eaText(mode, eaReg)}, d${reg}`,
      cycles: 4 + this.eaCycles(mode),
    };
  }

  // --- Группа 9/D: SUB/ADD (SUBA/ADDA/SUBX/ADDX/SBCD) и ABCD в C ---

  private execAddSub(op: number, isSub: boolean): ExecResult {
    const reg = (op >> 9) & 7;
    const opmode = (op >> 6) & 7;
    const mode = (op >> 3) & 7;
    const eaReg = op & 7;
    const direction = (opmode & 4) !== 0;

    // ADDA / SUBA (opmode 3/7; проверяется раньше ADDX/SUBX, т.к. opmode 7 имеет бит direction)
    if (opmode === 3 || opmode === 7) {
      const size: EmulatorSize = opmode === 3 ? 2 : 4;
      const ea = this.resolveEa(mode, eaReg, size);
      const raw = ea.read() & sizeMask(size);
      const value = size === 2 ? signExtend16(raw) >>> 0 : raw >>> 0;
      this.a[reg] = (isSub ? this.a[reg] - value : this.a[reg] + value) >>> 0;
      return {
        text: `${isSub ? "suba" : "adda"}.${size === 2 ? "w" : "l"} ${this.eaText(mode, eaReg)}, a${reg}`,
        cycles: 8 + this.eaCycles(mode),
      };
    }

    // SUBX / ADDX (register и predecrement memory формы)
    if (direction && (mode === 0 || mode === 1)) {
      return this.execAddxSubx(op, isSub);
    }

    const sizeBits = opmode & 3;
    if (sizeBits === 3) this.unsupported(`${isSub ? "SUB" : "ADD"} opmode ${opmode}`);
    const size: EmulatorSize = sizeBits === 0 ? 1 : sizeBits === 1 ? 2 : 4;
    const name = isSub ? "sub" : "add";

    if (!direction) {
      const ea = this.resolveEa(mode, eaReg, size);
      const src = ea.read();
      const result = isSub
        ? this.setSubFlags(this.d[reg], src, size)
        : this.setAddFlags(this.d[reg], src, size);
      this.d[reg] = writePartial(this.d[reg], result, size);
      return {
        text: `${name}.${sizeSuffix(size)} ${this.eaText(mode, eaReg)}, d${reg}`,
        cycles: 4 + this.eaCycles(mode),
      };
    }
    if (!isDataAlterable(mode, eaReg)) this.unsupported(`${name} with invalid destination`);
    const ea = this.resolveEa(mode, eaReg, size);
    const dst = ea.read();
    const result = isSub
      ? this.setSubFlags(dst, this.d[reg], size)
      : this.setAddFlags(dst, this.d[reg], size);
    ea.write(result);
    return {
      text: `${name}.${sizeSuffix(size)} d${reg}, ${this.eaText(mode, eaReg)}`,
      cycles: 4 + this.eaCycles(mode),
    };
  }

  private execAddxSubx(op: number, isSub: boolean): ExecResult {
    // Encoding ADDX/SUBX: xxx (bits 11-9) — приёмник Dx, yyy (bits 2-0) — источник Dy.
    const dstReg = (op >> 9) & 7;
    const sizeBits = (op >> 6) & 3;
    const size: EmulatorSize = sizeBits === 0 ? 1 : sizeBits === 1 ? 2 : 4;
    const mode = (op >> 3) & 7;
    const srcReg = op & 7;
    if (mode !== 0 && mode !== 1) this.unsupported(`${isSub ? "SUBX" : "ADDX"} with invalid mode ${mode}`);
    const name = isSub ? "subx" : "addx";
    const x = this.flag(SR_X);
    const step = (reg: number): number => (size === 1 && reg === 7 ? 2 : size);

    let src: number;
    let dst: number;
    if (mode === 0) {
      src = this.d[srcReg] & sizeMask(size);
      dst = this.d[dstReg] & sizeMask(size);
    } else {
      this.a[srcReg] = (this.a[srcReg] - step(srcReg)) >>> 0;
      src = this.readMem(this.a[srcReg], size);
      this.a[dstReg] = (this.a[dstReg] - step(dstReg)) >>> 0;
      dst = this.readMem(this.a[dstReg], size);
    }
    const result = isSub
      ? this.setSubFlags(dst, src, size, true, x, true)
      : this.setAddFlags(dst, src, size, x, true);
    if (mode === 0) this.d[dstReg] = writePartial(this.d[dstReg], result, size);
    else this.writeMem(this.a[dstReg], result, size);
    return {
      text: `${name}.${sizeSuffix(size)} ${mode === 0 ? `d${srcReg}, d${dstReg}` : `-(a${srcReg}), -(a${dstReg})`}`,
      cycles: 4 + (mode === 0 ? 0 : 8),
    };
  }

  /** SBCD/NBCD: вычитание BCD с десятичной коррекцией (алгоритм MC68000/MAME, включая не-BCD нибблы). */
  private bcdSubtract(dst: number, src: number, x: number): number {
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
    this.setFlag(SR_C, carry);
    this.setFlag(SR_X, carry);
    this.setFlag(SR_N, (result & 0x80) !== 0);
    this.setFlag(SR_Z, result === 0 ? this.flag(SR_Z) !== 0 : false);
    this.setFlag(SR_V, ((vMid & ~result) & 0x80) !== 0);
    return result;
  }

  private execAbcd(op: number, isSub: boolean): ExecResult {
    // Encoding ABCD/SBCD: xxx (bits 11-9) — приёмник Dx/Ax, yyy (bits 2-0) — источник Dy/Ay.
    const dstReg = (op >> 9) & 7;
    const mode = (op >> 3) & 7;
    const srcReg = op & 7;
    if (mode !== 0 && mode !== 1) this.unsupported(`${isSub ? "SBCD" : "ABCD"} with invalid mode ${mode}`);
    const x = this.flag(SR_X);
    let src: number;
    let dst: number;
    if (mode === 0) {
      src = this.d[srcReg] & 0xff;
      dst = this.d[dstReg] & 0xff;
    } else {
      // Байтовый predecrement для A7 на MC68000 уменьшает указатель на 2.
      const srcStep = srcReg === 7 ? 2 : 1;
      const dstStep = dstReg === 7 ? 2 : 1;
      this.a[srcReg] = (this.a[srcReg] - srcStep) >>> 0;
      src = this.readMem(this.a[srcReg], 1) & 0xff;
      this.a[dstReg] = (this.a[dstReg] - dstStep) >>> 0;
      dst = this.readMem(this.a[dstReg], 1) & 0xff;
    }

    let result: number;
    if (isSub) {
      result = this.bcdSubtract(dst, src, x);
    } else {
      // ABCD (алгоритм MC68000/MAME): коррекция младшего полубайта (+6 при >9)
      // добавляется после старших; перенос при результате >0x9f, тогда -0xa0.
      let res = ((dst & 0xf) + (src & 0xf) + (x & 1)) >>> 0;
      const corf = res > 9 ? 6 : 0;
      res = (res + (dst & 0xf0) + (src & 0xf0)) >>> 0;
      const vMid = res;
      res = (res + corf) >>> 0;
      const carry = res > 0x9f;
      if (carry) res = (res - 0xa0) >>> 0;
      result = res & 0xff;
      this.setFlag(SR_C, carry);
      this.setFlag(SR_X, carry);
      this.setFlag(SR_N, (result & 0x80) !== 0);
      this.setFlag(SR_Z, result === 0 ? this.flag(SR_Z) !== 0 : false);
      this.setFlag(SR_V, ((~vMid & result) & 0x80) !== 0);
    }

    if (mode === 0) this.d[dstReg] = writePartial(this.d[dstReg], result, 1);
    else this.writeMem(this.a[dstReg], result, 1);
    const name = isSub ? "sbcd" : "abcd";
    return {
      text: `${name} ${mode === 0 ? `d${srcReg}, d${dstReg}` : `-(a${srcReg}), -(a${dstReg})`}`,
      cycles: 6 + (mode === 0 ? 0 : 8),
    };
  }

  // --- Группа B: CMP/CMPA/CMPM/EOR ---

  private execGroupB(op: number): ExecResult {
    const reg = (op >> 9) & 7;
    const opmode = (op >> 6) & 7;
    const mode = (op >> 3) & 7;
    const eaReg = op & 7;

    if (opmode === 3 || opmode === 7) {
      const size: EmulatorSize = opmode === 3 ? 2 : 4;
      const ea = this.resolveEa(mode, eaReg, size);
      const raw = ea.read() & sizeMask(size);
      const value = size === 2 ? signExtend16(raw) >>> 0 : raw >>> 0;
      this.setSubFlags(this.a[reg], value, 4, false);
      return {
        text: `cmpa.${size === 2 ? "w" : "l"} ${this.eaText(mode, eaReg)}, a${reg}`,
        cycles: 6 + this.eaCycles(mode),
      };
    }

    const direction = (opmode & 4) !== 0;
    const sizeBits = opmode & 3;
    if (sizeBits === 3) this.unsupported(`CMP opmode ${opmode}`);
    const size: EmulatorSize = sizeBits === 0 ? 1 : sizeBits === 1 ? 2 : 4;

    if (!direction) {
      const ea = this.resolveEa(mode, eaReg, size);
      this.setSubFlags(this.d[reg], ea.read(), size, false);
      return {
        text: `cmp.${sizeSuffix(size)} ${this.eaText(mode, eaReg)}, d${reg}`,
        cycles: 4 + this.eaCycles(mode),
      };
    }

    if (mode === 1) {
      // CMPM (Ax)+,(Ay)+: source — младшее поле reg, dest — старшее (bits 11-9)
      const srcReg = eaReg;
      const dstReg = reg;
      const srcStep = size === 1 && srcReg === 7 ? 2 : size;
      const dstStep = size === 1 && dstReg === 7 ? 2 : size;
      const src = this.readMem(this.a[srcReg], size);
      this.a[srcReg] = (this.a[srcReg] + srcStep) >>> 0;
      const dst = this.readMem(this.a[dstReg], size);
      this.a[dstReg] = (this.a[dstReg] + dstStep) >>> 0;
      this.setSubFlags(dst, src, size, false);
      return {
        text: `cmpm.${sizeSuffix(size)} (a${srcReg})+, (a${dstReg})+`,
        cycles: 12,
      };
    }

    // EOR Dn,<ea>
    if (!isDataAlterable(mode, eaReg)) {
      this.unsupported("EOR with invalid destination");
    }
    const ea = this.resolveEa(mode, eaReg, size);
    const result = this.setLogicFlags((ea.read() ^ this.d[reg]) >>> 0, size);
    ea.write(result);
    return {
      text: `eor.${sizeSuffix(size)} d${reg}, ${this.eaText(mode, eaReg)}`,
      cycles: 4 + this.eaCycles(mode),
    };
  }

  // --- Группа C: AND/MUL/EXG/ABCD ---

  private execGroupC(op: number): ExecResult {
    const reg = (op >> 9) & 7;
    const opmode = (op >> 6) & 7;
    const mode = (op >> 3) & 7;
    const eaReg = op & 7;

    // EXG
    if ((op & 0xf1f8) === 0xc140) {
      const other = op & 7;
      const tmp = this.d[reg];
      this.d[reg] = this.d[other];
      this.d[other] = tmp;
      return { text: `exg d${reg}, d${other}`, cycles: 6 };
    }
    if ((op & 0xf1f8) === 0xc148) {
      const other = op & 7;
      const tmp = this.a[reg];
      this.a[reg] = this.a[other];
      this.a[other] = tmp;
      return { text: `exg a${reg}, a${other}`, cycles: 6 };
    }
    if ((op & 0xf1f8) === 0xc188) {
      const other = op & 7;
      const tmp = this.d[reg];
      this.d[reg] = this.a[other];
      this.a[other] = tmp;
      return { text: `exg d${reg}, a${other}`, cycles: 6 };
    }

    // ABCD
    if ((op & 0xf1f0) === 0xc100) {
      return this.execAbcd(op, false);
    }

    // MULU / MULS
    if (opmode === 3 || opmode === 7) {
      const isSigned = opmode === 7;
      const ea = this.resolveEa(mode, eaReg, 2);
      const srcRaw = ea.read() & 0xffff;
      let result: number;
      if (isSigned) {
        const a = signExtend16(this.d[reg] & 0xffff);
        const b = signExtend16(srcRaw);
        result = (a * b) >>> 0;
      } else {
        const a = this.d[reg] & 0xffff;
        const b = srcRaw >>> 0;
        result = (a * b) >>> 0;
      }
      this.d[reg] = result >>> 0;
      this.setFlag(SR_N, (result >>> 31) !== 0);
      this.setFlag(SR_Z, result === 0);
      this.setFlag(SR_V, false);
      this.setFlag(SR_C, false);
      return {
        text: `${isSigned ? "muls" : "mulu"}.w ${this.eaText(mode, eaReg)}, d${reg}`,
        cycles: (isSigned ? 70 : 38) + this.eaCycles(mode),
      };
    }

    const direction = (opmode & 4) !== 0;
    const sizeBits = opmode & 3;
    if (sizeBits === 3) this.unsupported(`AND opmode ${opmode}`);
    const size: EmulatorSize = sizeBits === 0 ? 1 : sizeBits === 1 ? 2 : 4;

    if (!direction) {
      const ea = this.resolveEa(mode, eaReg, size);
      const result = this.setLogicFlags((this.d[reg] & ea.read()) >>> 0, size);
      this.d[reg] = writePartial(this.d[reg], result, size);
    } else {
      if (!isDataAlterable(mode, eaReg)) this.unsupported("AND with invalid destination");
      const ea = this.resolveEa(mode, eaReg, size);
      const result = this.setLogicFlags((ea.read() & this.d[reg]) >>> 0, size);
      ea.write(result);
    }
    return {
      text: `and.${sizeSuffix(size)} ${this.eaText(mode, eaReg)}, d${reg}`,
      cycles: 4 + this.eaCycles(mode),
    };
  }

  // --- Группа E: сдвиги/вращения ---

  private execShift(op: number): ExecResult {
    const isMemory = (op & 0x00c0) === 0x00c0;
    const directionLeft = (op & 0x0100) !== 0;

    if (isMemory) {
      const type = (op >> 9) & 3;
      const mode = (op >> 3) & 7;
      const reg = op & 7;
      if (mode === 0 || mode === 1 || (mode === 7 && reg >= 4)) {
        this.unsupported("memory shift with invalid effective address");
      }
      // Память сдвигается/вращается только как слово (16 бит) за одну позицию.
      const ea = this.resolveEa(mode, reg, 2);
      if (ea.kind !== "mem") this.unsupported("memory shift requires memory effective address");
      const result = this.shiftValue(type, directionLeft, ea.read() & 0xffff, 2, 1);
      ea.write(result);
      return {
        text: `${SHIFT_NAMES[type]}${directionLeft ? "l" : "r"}.w ${this.eaText(mode, reg)}`,
        cycles: 8 + this.eaCycles(mode),
      };
    }

    const countField = (op >> 9) & 7;
    const sizeBits = (op >> 6) & 3;
    if (sizeBits === 3) this.unsupported("register shift with invalid size");
    const size: EmulatorSize = sizeBits === 0 ? 1 : sizeBits === 1 ? 2 : 4;
    const fromRegister = (op & 0x0020) !== 0;
    const type = (op >> 3) & 3;
    const reg = op & 7;
    const count = fromRegister ? this.d[countField] & 63 : countField === 0 ? 8 : countField;
    const result = this.shiftValue(type, directionLeft, this.d[reg] & sizeMask(size), size, count);
    this.d[reg] = writePartial(this.d[reg], result, size);
    return {
      text: `${SHIFT_NAMES[type]}${directionLeft ? "l" : "r"}.${sizeSuffix(size)} #${count}, d${reg}`,
      cycles: 6 + 2 * count,
    };
  }

  private shiftValue(
    type: number,
    left: boolean,
    value: number,
    size: EmulatorSize,
    count: number,
  ): number {
    const bits = size * 8;
    const mask = sizeMask(size);
    let v = value & mask;
    let x = this.flag(SR_X);
    let carry = 0;
    let overflow = false;
    const shifts = count & 63;
    if (shifts === 0) {
      // 68000: при count=0 V=0; для ROX/ROXR C=X, для остальных C=0; X не меняется, N/Z по операнду.
      this.setFlag(SR_V, false);
      this.setFlag(SR_C, type === 2 && x !== 0);
      this.setFlag(SR_N, ((v >>> (bits - 1)) & 1) !== 0);
      this.setFlag(SR_Z, v === 0);
      return v >>> 0;
    }
    for (let i = 0; i < shifts; i++) {
      if (type === 0) {
        // AS
        if (left) {
          const oldSign = (v >>> (bits - 1)) & 1;
          const out = oldSign;
          v = (v << 1) & mask;
          x = out;
          carry = out;
          const newSign = (v >>> (bits - 1)) & 1;
          if (oldSign !== newSign) overflow = true;
        } else {
          const out = v & 1;
          v = (signExtend(v, bits) >> 1) & mask;
          x = out;
          carry = out;
        }
      } else if (type === 1) {
        // LS
        if (left) {
          const out = (v >>> (bits - 1)) & 1;
          v = (v << 1) & mask;
          x = out;
          carry = out;
        } else {
          const out = v & 1;
          v = (v >>> 1) & mask;
          x = out;
          carry = out;
        }
      } else if (type === 2) {
        // ROX
        if (left) {
          const out = (v >>> (bits - 1)) & 1;
          v = ((v << 1) | (x & 1)) & mask;
          x = out;
          carry = out;
        } else {
          const out = v & 1;
          v = ((v >>> 1) | ((x & 1) << (bits - 1))) & mask;
          x = out;
          carry = out;
        }
      } else {
        // RO
        if (left) {
          const out = (v >>> (bits - 1)) & 1;
          v = ((v << 1) | out) & mask;
          carry = out;
        } else {
          const out = v & 1;
          v = ((v >>> 1) | (out << (bits - 1))) & mask;
          carry = out;
        }
      }
    }
    this.setFlag(SR_C, carry !== 0);
    this.setFlag(SR_V, type === 0 && left && overflow);
    if (type !== 3) this.setFlag(SR_X, x !== 0);
    this.setFlag(SR_N, ((v >>> (bits - 1)) & 1) !== 0);
    this.setFlag(SR_Z, v === 0);
    return v >>> 0;
  }
}

function ioAccessList(map: Map<string, IoAccess>): IoAccess[] {
  return [...map.values()].sort((a, b) => a.address - b.address || a.size - b.size);
}

function readVector32(rom: Uint8Array, offset: number): number | null {
  if (rom.length < offset + 4) return null;
  return (
    ((rom[offset] << 24) | (rom[offset + 1] << 16) | (rom[offset + 2] << 8) | rom[offset + 3]) >>> 0
  );
}

/**
 * Запускает M68k-эмулятор на ROM с указанным адресом старта и лимитами.
 * Детерминирован: одинаковые входные данные дают одинаковый результат.
 */
export function runM68kEmulator(rom: Uint8Array, options: EmulatorOptions = {}): EmulatorResult {
  const maxSteps = options.maxSteps ?? 1000;
  const traceLimit = options.traceLimit ?? 32;
  const maxRecordedWrites = options.maxRecordedWrites ?? 500;
  const vdpRegion: VdpRegion = options.vdpRegion ?? "ntsc";
  if (vdpRegion !== "ntsc" && vdpRegion !== "pal") {
    throw new Error("vdpRegion must be 'ntsc' or 'pal'");
  }
  const cyclesPerFrame = options.cyclesPerFrame ?? cyclesPerFrameForRegion(vdpRegion);
  if (!Number.isInteger(cyclesPerFrame) || cyclesPerFrame < 1) {
    throw new Error("cyclesPerFrame must be a positive integer");
  }
  if (!Number.isInteger(maxSteps) || maxSteps < 1) {
    throw new Error("maxSteps must be a positive integer");
  }
  if (options.maxCycles !== undefined && (!Number.isInteger(options.maxCycles) || options.maxCycles < 1)) {
    throw new Error("maxCycles must be a positive integer");
  }
  if (options.maxFrames !== undefined && (!Number.isInteger(options.maxFrames) || options.maxFrames < 1)) {
    throw new Error("maxFrames must be a positive integer");
  }
  const captureFrames = new Set<number>();
  if (options.captureVdpFrames !== undefined) {
    if (!Array.isArray(options.captureVdpFrames)) {
      throw new Error("captureVdpFrames must be an array of frame numbers");
    }
    for (const frame of options.captureVdpFrames) {
      if (!Number.isInteger(frame) || frame < 0) {
        throw new Error("captureVdpFrames entries must be non-negative integers");
      }
      captureFrames.add(frame);
    }
  }
  let audioSampleRate = 44100;
  if (options.audioSampleRate !== undefined) {
    if (!Number.isInteger(options.audioSampleRate) || options.audioSampleRate < 1000 || options.audioSampleRate > 192000) {
      throw new Error("audioSampleRate must be an integer in 1000..192000");
    }
    audioSampleRate = options.audioSampleRate;
  }

  const rawHardwareTrace = options.hardwareTrace;
  if (
    rawHardwareTrace !== undefined &&
    typeof rawHardwareTrace !== "boolean" &&
    (typeof rawHardwareTrace !== "object" || rawHardwareTrace === null || Array.isArray(rawHardwareTrace))
  ) {
    throw new Error("hardwareTrace must be a boolean or an options object");
  }
  const rawSoundTrace = options.soundTrace;
  if (
    rawSoundTrace !== undefined &&
    typeof rawSoundTrace !== "boolean" &&
    (typeof rawSoundTrace !== "object" || rawSoundTrace === null || Array.isArray(rawSoundTrace))
  ) {
    throw new Error("soundTrace must be a boolean or an options object");
  }
  const hardwareTraceEnabled = rawHardwareTrace !== undefined && rawHardwareTrace !== false;
  const hardwareTraceOptions: HardwareTraceOptions =
    rawHardwareTrace !== undefined && typeof rawHardwareTrace === "object" ? rawHardwareTrace : {};

  const memory = new GenesisMemory(rom, {
    vdpRegion,
    vdpCyclesPerFrame: cyclesPerFrame,
    audioSampleRate,
    captureAudio: options.captureAudio === true || hardwareTraceEnabled,
    ...(rawSoundTrace !== undefined ? { soundTrace: rawSoundTrace } : {}),
  });
  const exceptionMode = options.exceptionMode ?? "halt";
  const vdpFrames: EmulatorVdpFrame[] = [];
  const capturedVdpFrames = new Set<number>();
  const captureVdpFrame = (frameNumber: number): void => {
    if (!captureFrames.has(frameNumber) || capturedVdpFrames.has(frameNumber)) return;
    capturedVdpFrames.add(frameNumber);
    const rendered: VdpRenderedFrame = renderVdpFrame(memory.vdp, frameNumber);
    vdpFrames.push({
      frame: frameNumber,
      width: rendered.width,
      height: rendered.height,
      rgbaBase64: bytesToBase64(rendered.rgba),
      displayEnabled: rendered.displayEnabled,
      shadowHighlight: rendered.shadowHighlight,
      h40: rendered.h40,
      spriteOverflow: rendered.spriteOverflow,
      spriteCollision: rendered.spriteCollision,
    });
  };
  const state = new M68kState(memory, { maxRecordedWrites, traceLimit, exceptionMode });
  state.configureMemoryTrace(options.memoryTrace);
  const warnings: string[] = [];

  const vectorSsp = readVector32(rom, 0);
  const vectorPc = readVector32(rom, 4);
  const entryPoint = (options.entryPoint !== undefined ? options.entryPoint : (vectorPc ?? 0)) >>> 0;
  const initialSsp =
    vectorSsp !== null && vectorSsp >= WORK_RAM_START && vectorSsp <= 0xffffff ? vectorSsp : 0x00fffffc;
  state.pc = entryPoint;
  state.ssp = initialSsp >>> 0;
  state.a[7] = initialSsp >>> 0;
  state.sr = 0x2700;

  const regs = options.initialRegisters;
  if (regs) {
    for (let i = 0; i < 8; i++) {
      const d = regs[`d${i}` as EmulatorRegisterName];
      if (d !== undefined) state.d[i] = d >>> 0;
      const a = regs[`a${i}` as EmulatorRegisterName];
      if (a !== undefined) state.a[i] = a >>> 0;
    }
    if (regs.ssp !== undefined) {
      state.ssp = regs.ssp >>> 0;
      if ((state.sr & SR_S) !== 0) state.a[7] = state.ssp;
    }
    if (regs.usp !== undefined) state.usp = regs.usp >>> 0;
    if (regs.sr !== undefined) {
      // Начальный SR задаётся напрямую; если он переключает режим, активный a7 переносится в нужный банк.
      const nextSr = regs.sr & 0xffff;
      const wasSupervisor = (state.sr & SR_S) !== 0;
      const willBeSupervisor = (nextSr & SR_S) !== 0;
      if (wasSupervisor && !willBeSupervisor) {
        state.ssp = state.a[7] >>> 0;
        state.a[7] = state.usp >>> 0;
      } else if (!wasSupervisor && willBeSupervisor) {
        state.usp = state.a[7] >>> 0;
        state.a[7] = state.ssp >>> 0;
      }
      state.sr = nextSr;
    }
  }

  for (const write of options.initialMemory ?? []) {
    const size: EmulatorSize = write.size === 1 || write.size === 2 ? write.size : 4;
    const address = write.address & ADDRESS_MASK;
    // Тихая инициализация: не попадает в ioWrites/romWrites/memoryWrites и warnings.
    memory.writeInitial(address, write.value, size);
  }

  const sentinelReturn = options.sentinelReturn !== false;
  if (sentinelReturn) {
    // Сентинел 0 на стеке: RTS на него трактуется как возврат из функции.
    // Пишем тихо, чтобы служебная запись не загрязняла memoryWrites.
    state.a[7] = (state.a[7] - 4) >>> 0;
    memory.writeInitial(state.a[7], 0, 4);
  }

  const entryPointMap = new Map<number, string | undefined>();
  for (const entry of options.entryPoints ?? []) {
    if (typeof entry === "number") entryPointMap.set(entry & ADDRESS_MASK, undefined);
    else entryPointMap.set(entry.address & ADDRESS_MASK, entry.name);
  }
  const entryHits: EmulatorEntryHit[] = [];
  const MAX_ENTRY_HITS = 1000;

  const snapshotSpecs = options.snapshots ?? [];
  const snapshotDone = new Array<boolean>(snapshotSpecs.length).fill(false);
  const snapshots: EmulatorRamSnapshot[] = [];
  let currentFrame = 0;
  state.frame = 0;

  let traceCollector: HardwareTraceCollector | null = null;
  let traceSnapshotSpecs: HardwareTraceSnapshotSpec[] = [];
  const traceSnapshotDone: boolean[] = [];
  let autoTraceRamSnapshots = false;
  if (hardwareTraceEnabled) {
    traceCollector = new HardwareTraceCollector({
      source: {
        engine: "ai-gen-reverser",
        role: "emulator",
        version: "0.1.0",
      },
      rom,
      inputEncoding: "genesis-controller-bytes",
      controllers: 3,
      audioSampleRate,
      region: vdpRegion,
      cyclesPerFrame,
      options: hardwareTraceOptions,
    });
    traceSnapshotSpecs = hardwareTraceOptions.ramSnapshots ?? [];
    autoTraceRamSnapshots = traceSnapshotSpecs.length === 0;
    for (const _spec of traceSnapshotSpecs) traceSnapshotDone.push(false);
  }
  const captureTraceSnapshots = (): void => {
    if (!traceCollector) return;
    for (let i = 0; i < traceSnapshotSpecs.length; i++) {
      if (traceSnapshotDone[i]) continue;
      const spec = traceSnapshotSpecs[i];
      const hasStep = spec.atStep !== undefined;
      const hasFrame = spec.atFrame !== undefined;
      if (!hasStep && !hasFrame) continue;
      if (hasStep && spec.atStep !== state.steps) continue;
      if (hasFrame && spec.atFrame !== currentFrame) continue;
      traceSnapshotDone[i] = true;
      traceCollector.addRamSnapshot(currentFrame, state.steps, state.pc, memory.ram, spec.label);
    }
  };

  const captureSnapshots = (onlyInitial = false): void => {
    for (let i = 0; i < snapshotSpecs.length; i++) {
      if (snapshotDone[i]) continue;
      const spec = snapshotSpecs[i];
      const hasStep = spec.atStep !== undefined;
      const hasFrame = spec.atFrame !== undefined;
      if (onlyInitial && (hasStep || hasFrame)) continue;
      if (hasStep && spec.atStep !== state.steps) continue;
      if (hasFrame && spec.atFrame !== currentFrame) continue;
      if (!hasStep && !hasFrame && !onlyInitial) continue;
      snapshotDone[i] = true;
      snapshots.push({
        ...(spec.label ? { label: spec.label } : {}),
        step: state.steps,
        frame: currentFrame,
        pc: state.pc >>> 0,
        ramBase64: bytesToBase64(memory.ram),
      });
    }
    captureTraceSnapshots();
  };
  captureSnapshots(false);

  const writeFrameCounter = (): void => {
    if (!options.frameCounter) return;
    const size: EmulatorSize = options.frameCounter.size === 1 || options.frameCounter.size === 4 ? options.frameCounter.size : 2;
    memory.writeInitial(options.frameCounter.address & ADDRESS_MASK, currentFrame, size);
  };

  const applyControllerInput = (index: number, value: number | EmulatorPadInput): void => {
    if (typeof value === "number") {
      if (!Number.isFinite(value)) throw new Error(`controller${index + 1} must be a finite number`);
      memory.controllerPads[index] = null;
      memory.controllerState[index] = value & 0xff;
      return;
    }
    if (value === null || typeof value !== "object") {
      throw new Error(`controller${index + 1} input must be a raw byte or { inputMask, type? }`);
    }
    if (typeof value.inputMask !== "number" || !Number.isFinite(value.inputMask)) {
      throw new Error(`controller${index + 1}.inputMask must be a finite number`);
    }
    let pad = memory.controllerPads[index];
    if (!pad) {
      pad = new GenesisControllerPad({ ...(value.type !== undefined ? { type: value.type } : {}) });
      memory.controllerPads[index] = pad;
      if (memory.controllerDataRegisters[index] !== 0 || memory.controllerControlRegisters[index] !== 0) {
        pad.writePort(memory.controllerDataRegisters[index] ?? 0, memory.controllerControlRegisters[index] ?? 0);
      }
    } else if (value.type !== undefined) {
      pad.setType(value.type);
    }
    pad.setButtons(genesisPadButtonsFromInputMask(value.inputMask));
    memory.controllerState[index] = pad.read();
  };

  const applyFrameInput = (frame: number): void => {
    const input = options.inputFrames?.[frame];
    if (input) {
      if (input.controller1 !== undefined) applyControllerInput(0, input.controller1);
      if (input.controller2 !== undefined) applyControllerInput(1, input.controller2);
      if (input.controller3 !== undefined) applyControllerInput(2, input.controller3);
    }
    for (const pad of memory.controllerPads) pad?.onFrame();
    writeFrameCounter();
    traceCollector?.recordInput(frame, Array.from(memory.controllerState));
  };
  applyFrameInput(0);
  if (traceCollector) {
    if (autoTraceRamSnapshots) {
      traceCollector.addRamSnapshot(currentFrame, state.steps, state.pc, memory.ram, "initial");
    } else {
      captureTraceSnapshots();
    }
    traceCollector.captureVdpAndSound(0, 0, memory.vdp, memory.sound);
  }

  const interruptRequests = (options.interrupts ?? []).map((request, index) => {
    const label = `interrupts[${index}]`;
    if (!Number.isInteger(request.level) || request.level < 1 || request.level > 7) {
      throw new Error(`${label}.level must be an integer in 1..7`);
    }
    if (request.atStep !== undefined && (!Number.isInteger(request.atStep) || request.atStep < 0)) {
      throw new Error(`${label}.atStep must be a non-negative integer`);
    }
    if (request.atFrame !== undefined && (!Number.isInteger(request.atFrame) || request.atFrame < 0)) {
      throw new Error(`${label}.atFrame must be a non-negative integer`);
    }
    if (request.atStep === undefined && request.atFrame === undefined) {
      throw new Error(`${label} requires atStep or atFrame`);
    }
    return {
      level: request.level,
      atStep: request.atStep,
      atFrame: request.atFrame,
      fired: false,
    };
  });
  const activateInterrupts = (): void => {
    for (const request of interruptRequests) {
      if (request.fired) continue;
      const dueByStep = request.atStep !== undefined && state.steps >= request.atStep;
      const dueByFrame = request.atFrame !== undefined && currentFrame >= request.atFrame;
      if (dueByStep || dueByFrame) {
        request.fired = true;
        state.setInterrupt(request.level);
      }
    }
  };

  let stopReason: M68kStopReason = "step-limit";
  let stopAddress = state.pc >>> 0;
  const codeCoverageEnabled = options.collectCodeCoverage === true;
  const MAX_CODE_COVERAGE_ADDRESSES = 200_000;
  const codeCoverageHits =
    codeCoverageEnabled ? new Map<number, number>() : null;
  let codeCoverageTruncated = false;

  outer: while (true) {
    activateInterrupts();
    if (state.steps >= maxSteps) {
      stopReason = "step-limit";
      stopAddress = state.pc >>> 0;
      break;
    }
    if (options.maxCycles !== undefined && state.cycles >= options.maxCycles) {
      stopReason = "cycle-limit";
      stopAddress = state.pc >>> 0;
      break;
    }
    if (entryPointMap.has(state.pc >>> 0) && entryHits.length < MAX_ENTRY_HITS) {
      const address = state.pc >>> 0;
      const name = entryPointMap.get(address);
      entryHits.push({
        step: state.steps + 1,
        frame: currentFrame,
        address,
        ...(name !== undefined ? { name } : {}),
      });
    }
    const vdpLineBefore = memory.vdp.line;
    const vdpFrameBefore = memory.vdp.frame;
    const exceptionsBefore = state.exceptions.length;
    const stepResult = state.step();
    state.steps++;
    if (codeCoverageHits) {
      const executedAddress = stepResult.address & ADDRESS_MASK;
      const hits = codeCoverageHits.get(executedAddress);
      if (hits !== undefined) codeCoverageHits.set(executedAddress, hits + 1);
      else if (codeCoverageHits.size < MAX_CODE_COVERAGE_ADDRESSES) {
        codeCoverageHits.set(executedAddress, 1);
      } else {
        codeCoverageTruncated = true;
      }
    }
    traceCollector?.recordStep(stepResult.address);
    state.cycles += stepResult.cycles;
    state.recordTrace({
      step: state.steps,
      address: stepResult.address,
      opcode: stepResult.opcode,
      instruction: stepResult.instruction,
      cycles: stepResult.cycles,
    });
    const vdpIrq = memory.vdp.advance(stepResult.cycles);
    if (vdpIrq > 0) memory.sound.notifyVdpIrq(vdpIrq);
    memory.sound.advance(stepResult.cycles);
    if (exceptionMode === "vector") {
      if (vdpIrq > 0) state.setInterrupt(vdpIrq);
      for (let i = exceptionsBefore; i < state.exceptions.length; i++) {
        const exc = state.exceptions[i];
        const level = exc.level ?? (exc.vector >= 24 ? exc.vector - 24 : 0);
        if (exc.kind.startsWith("interrupt level") && level > 0) {
          const nextIrq = memory.vdp.acknowledgeInterrupt(level);
          if (nextIrq > 0) state.setInterrupt(nextIrq);
        }
      }
    }
    const vdpLineAfter = memory.vdp.line;
    const vdpFrameAfter = memory.vdp.frame;
    if (
      vdpFrameAfter === vdpFrameBefore &&
      vdpLineAfter >= memory.vdp.activeHeight &&
      vdpLineBefore < memory.vdp.activeHeight
    ) {
      captureVdpFrame(vdpFrameAfter);
    }
    if (stepResult.halt) {
      stopReason = stepResult.halt;
      stopAddress = stepResult.address;
      captureSnapshots();
      break;
    }
    if (exceptionMode === "vector" && state.stopped) {
      const level = state.pendingInterrupt;
      const acceptable = level > 0 && (level === 7 || level > state.interruptMask);
      const futureInterrupt = interruptRequests.some((request) => !request.fired);
      const interruptMask = state.interruptMask;
      const futureVdpInterrupt =
        ((memory.vdp.regs[VDP_REG.MODE2] & 0x20) !== 0 && 6 > interruptMask) ||
        ((memory.vdp.regs[VDP_REG.MODE1] & 0x10) !== 0 && 4 > interruptMask);
      // STOP завершает прогон, только если прерываний больше не будет. Будущими считаются
      // и явные options.interrupts, и включённые источники VDP (VInt/HInt), иначе ROM,
      // синхронизирующиеся через STOP #$2300, обрывались бы на первом STOP.
      if (!acceptable && !futureInterrupt && !futureVdpInterrupt) {
        stopReason = "stop";
        stopAddress = state.pc >>> 0;
        captureSnapshots();
        break;
      }
    }
    // Покадровый режим: переход на следующий кадр по накопленным тактам.
    while (state.cycles >= (currentFrame + 1) * cyclesPerFrame) {
      currentFrame++;
      state.frame = currentFrame;
      applyFrameInput(currentFrame);
      traceCollector?.captureVdpAndSound(currentFrame, state.steps, memory.vdp, memory.sound);
      captureSnapshots();
      if (options.maxFrames !== undefined && currentFrame >= options.maxFrames) {
        stopReason = "frame-limit";
        stopAddress = state.pc >>> 0;
        break outer;
      }
      if (options.maxCycles !== undefined && state.cycles >= options.maxCycles) {
        stopReason = "cycle-limit";
        stopAddress = state.pc >>> 0;
        break outer;
      }
    }
    captureSnapshots();
    if (options.maxCycles !== undefined && state.cycles >= options.maxCycles) {
      stopReason = "cycle-limit";
      stopAddress = state.pc >>> 0;
      break;
    }
  }

  const halted = stopReason !== "step-limit" && stopReason !== "cycle-limit" && stopReason !== "frame-limit";
  if (memory.romWrites > 0) {
    warnings.push(`Ignored ${memory.romWrites} write(s) to ROM (ROM is read-only in the emulator)`);
  }
  if (state.writesAreTruncated) {
    warnings.push(`memoryWrites truncated to ${maxRecordedWrites} record(s)`);
  }
  if (state.memoryTraceTruncated) {
    warnings.push(`memoryTrace truncated to ${options.memoryTrace?.maxRecords ?? 200} record(s)`);
  }
  warnings.push(...memory.sound.getWarnings());
  if (options.captureAudio === true) {
    warnings.push("Audio capture uses the deterministic sample-based YM2612/SN76489 model (approximate, not hardware-exact)");
  }
  warnings.push("Cycle counts are approximate (deterministic estimate, not hardware-accurate)");

  const soundTrace =
    rawSoundTrace !== undefined && rawSoundTrace !== false
      ? memory.sound.getSoundTraceSummary() ?? undefined
      : undefined;
  if (soundTrace?.truncated) {
    warnings.push(
      `soundTrace truncated to ${soundTrace.uniqueRomReadAddresses} unique ROM address(es)`,
    );
  }
  let hardwareTrace: HardwareTrace | undefined;
  if (traceCollector) {
    if (traceCollector.lastStep !== state.steps) {
      traceCollector.captureVdpAndSound(currentFrame, state.steps, memory.vdp, memory.sound);
    }
    if (autoTraceRamSnapshots) {
      traceCollector.addRamSnapshot(currentFrame, state.steps, state.pc, memory.ram, "final");
    } else {
      captureTraceSnapshots();
    }
    hardwareTrace = traceCollector.finish({
      frames: currentFrame,
      steps: state.steps,
      cycles: state.cycles,
      stopReason: stopReason,
      halted: stopReason !== "step-limit" && stopReason !== "cycle-limit" && stopReason !== "frame-limit",
      warnings,
    });
  }

  const audioCapture = memory.sound.getAudioCapture();
  const soundSummary = memory.sound.summary();
  return {
    entryPoint,
    steps: state.steps,
    cycles: state.cycles,
    frames: currentFrame,
    halted,
    stopReason,
    stopAddress: stopAddress >>> 0,
    registers: {
      pc: state.pc >>> 0,
      sr: state.sr & 0xffff,
      // Активный банк стека всегда в a[7]; сохранённый — в ssp/usp.
      usp: ((state.sr & SR_S) !== 0 ? state.usp : state.a[7]) >>> 0,
      ssp: ((state.sr & SR_S) !== 0 ? state.a[7] : state.ssp) >>> 0,
      d: Array.from(state.d, (v) => v >>> 0),
      a: Array.from(state.a, (v) => v >>> 0),
      flags: {
        c: state.sr & SR_C ? true : false,
        v: state.sr & SR_V ? true : false,
        z: state.sr & SR_Z ? true : false,
        n: state.sr & SR_N ? true : false,
        x: state.sr & SR_X ? true : false,
      },
    },
    ioReads: ioAccessList(memory.ioReads),
    ioWrites: ioAccessList(memory.ioWrites),
    romWrites: memory.romWrites,
    memoryWriteCount: state.memoryWriteCount,
    memoryWrites: state.memoryWrites,
    memoryWritesTruncated: state.writesAreTruncated,
    trace: state.trace,
    snapshots,
    entryHits,
    memoryTrace: state.memoryTrace,
    memoryTraceTruncated: state.memoryTraceTruncated,
    exceptions: state.exceptions,
    vdp: memory.vdp.summary(),
    vdpFrames,
    ...(options.includeVdpMemory === true
      ? {
          vdpMemory: {
            vramBase64: memory.vdp.getVramBase64(),
            cramBase64: memory.vdp.getCramBase64(),
            vsramBase64: memory.vdp.getVsramBase64(),
          },
        }
      : {}),
    sound: soundSummary,
    ...(audioCapture
      ? {
          audio: {
            sampleRate: audioCapture.sampleRate,
            channels: 2 as const,
            frames: audioCapture.frames,
            bytes: audioCapture.bytes,
            pcmBase64: audioCapture.pcmBase64,
          },
        }
      : {}),
    ...(soundTrace !== undefined ? { soundTrace } : {}),
    ...(options.includeSramMemory === true && memory.sram
      ? {
          sramMemory: {
            ...memory.sram.toSnapshot(),
          },
        }
      : {}),
    ...(options.includeSoundMemory === true
      ? { soundMemory: { z80RamBase64: memory.sound.getZ80RamBase64() } }
      : {}),
    ...(hardwareTrace !== undefined ? { hardwareTrace } : {}),
    ...(codeCoverageHits
      ? {
          codeCoverage: {
            entries: [...codeCoverageHits.entries()]
              .sort((a, b) => a[0] - b[0])
              .map(([address, hits]) => ({ address, hits })),
            uniqueInstructions: codeCoverageHits.size,
            truncated: codeCoverageTruncated,
          },
        }
      : {}),
    warnings,
  };
}
