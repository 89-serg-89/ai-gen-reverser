// Этап 11.3: HLE-устройства Sega Genesis и модель памяти/прерываний/таймеров
// с покадровой синхронизацией для рекомпилированного M68k-ядра.
// Модуль детерминирован и браузерно-безопасен (без Node-builtins).

import {
  GenesisVdp,
  VDP_REG,
  bytesToBase64,
  renderVdpFrame,
  type VdpRegion,
  type VdpRenderedFrame,
  type VdpStateSummary,
} from "./vdp.js";
import { GenesisSound, type SoundStateSummary, type SoundTraceOptions } from "./genesis-sound.js";
import { cyclesPerFrameForRegion } from "./genesis-region.js";
import {
  GenesisControllerPad,
  genesisPadButtonsFromInputMask,
  type GenesisControllerType,
} from "./genesis-controller.js";
import {
  GenesisSram,
  emptyGenesisSramSummary,
  type GenesisSramSummary,
} from "./genesis-sram.js";

const ADDRESS_MASK = 0xffffff;
const ROM_REGION_START = 0x000000;
const ROM_REGION_END = 0x3fffff;
const WORK_RAM_START = 0xff0000;
const WORK_RAM_MIRROR_START = 0xe00000;
const WORK_RAM_END = 0xffffff;
const WORK_RAM_SIZE = 0x10000;
const VDP_ADDRESS_START = 0xc00000;
const VDP_ADDRESS_END = 0xc0001f;

export const HLE_DEFAULT_CYCLES_PER_FRAME = cyclesPerFrameForRegion("ntsc");
export const HLE_INTERRUPT_VECTOR_BASE = 24;

/** Этап 12.6: такты обработки IRQ как в GPGX (50..59 в зависимости от (cycles % 10)). */
export function hleInterruptCycles(cycles: number): number {
  const rem = ((cycles % 10) + 10) % 10;
  return rem === 0 ? 50 : 60 - rem;
}

/** Этап 12.3: структурированный ввод геймпада (логическая маска InputState + тип). */
export interface HlePadInput {
  inputMask: number;
  type?: GenesisControllerType;
}

/** Входные байты/геймпады портов контроллеров на кадр (число — сырой байт). */
export interface HleInputFrame {
  controller1?: number | HlePadInput;
  controller2?: number | HlePadInput;
  controller3?: number | HlePadInput;
}

export interface GenesisHleOptions {
  region?: VdpRegion;
  cyclesPerFrame?: number;
  /**
   * Этап 12.6: фаза кадра VDP. По умолчанию "vblank" при региональной сетке
   * (cyclesPerFrame не задан явно) и "active" при явном cyclesPerFrame.
   */
  vdpFrameStart?: "active" | "vblank";
  audioSampleRate?: number;
  captureAudio?: boolean;
  soundTrace?: boolean | SoundTraceOptions;
  /** Инъекция состояния контроллеров по кадрам (индекс = номер кадра). */
  inputFrames?: HleInputFrame[];
  /** Номера кадров VDP, для которых сохранить растеризованный кадр. */
  captureVdpFrames?: number[];
  /** Зеркалировать ROM по всему окну 0x000000..0x3FFFFF (по умолчанию true). */
  romMirror?: boolean;
  /** Зеркалировать 64KB work RAM на 0xE00000..0xFFFFFF (по умолчанию true). */
  workRamMirror?: boolean;
}

export interface HleIoAccess {
  address: number;
  size: 1 | 2 | 4;
  count: number;
}

export interface HleRenderedFrame {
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

export interface HleTimerSpec {
  id: string;
  /** Период (или интервал до срабатывания для одиночного таймера), такты CPU. */
  periodCycles: number;
  /** Уровень прерывания 1..7, выставляемый при срабатывании. */
  level: number;
  /** Задержка первого срабатывания; по умолчанию равна periodCycles. */
  delayCycles?: number;
  /** Повторяющийся таймер (по умолчанию false). */
  periodic?: boolean;
  /** Имя источника прерывания; по умолчанию `timer:<id>`. */
  source?: string;
}

export interface HleTimerFire {
  id: string;
  source: string;
  level: number;
  /** Абсолютный такт срабатывания. */
  cycle: number;
  fireCount: number;
}

export interface HleTimerState {
  id: string;
  source: string;
  level: number;
  periodCycles: number;
  remainingCycles: number;
  periodic: boolean;
  fireCount: number;
}

export interface HleTimerStats {
  scheduled: number;
  fired: number;
  cancelled: number;
  active: number;
}

export interface HleInterruptRequestInfo {
  source: string;
  level: number;
  requestedAtCycle: number;
}

export interface HleInterruptStats {
  requests: number;
  accepted: number;
  cleared: number;
  pending: number;
  highestPendingLevel: number;
  byLevel: Record<"1" | "2" | "3" | "4" | "5" | "6" | "7", number>;
}

export interface HleInterruptDelivery {
  step: number;
  frame: number;
  cycle: number;
  level: number;
  vector: number;
  fromPc: number;
  fromSr: number;
}

export interface HleMachineSummary {
  region: VdpRegion;
  cyclesPerFrame: number;
  cycles: number;
  frame: number;
  pendingInterruptLevel: number;
  controllerState: [number, number, number];
  romWrites: number;
  ioReads: HleIoAccess[];
  ioWrites: HleIoAccess[];
  interrupts: HleInterruptStats;
  timers: HleTimerStats;
  vdp: VdpStateSummary;
  sound: SoundStateSummary;
  sram: GenesisSramSummary;
  warnings: string[];
}

/**
 * Контроллер прерываний 68k: источники (VDP, таймеры) заявляют уровень 1..7,
 * CPU принимает высший уровень выше маски SR (или немаскируемый 7).
 */
export class HleInterruptController {
  private requests = new Map<string, { level: number; order: number; requestedAtCycle: number }>();
  private nextOrder = 0;
  private totalRequests = 0;
  private totalAccepted = 0;
  private totalCleared = 0;
  private readonly byLevel: Record<"1" | "2" | "3" | "4" | "5" | "6" | "7", number> = {
    "1": 0,
    "2": 0,
    "3": 0,
    "4": 0,
    "5": 0,
    "6": 0,
    "7": 0,
  };

  /**
   * Запросить/поднять уровень от источника. Для одного источника сохраняется
   * максимальный ожидающий уровень (как защёлка линии прерывания).
   */
  request(source: string, level: number, cycle = 0): boolean {
    if (typeof source !== "string" || source.length === 0) throw new Error("interrupt source must be a non-empty string");
    if (!Number.isInteger(level) || level < 1 || level > 7) {
      throw new Error("interrupt level must be an integer in 1..7");
    }
    const existing = this.requests.get(source);
    if (existing && existing.level >= level) return false;
    const order = existing ? existing.order : this.nextOrder++;
    this.requests.set(source, { level, order, requestedAtCycle: cycle >>> 0 });
    this.totalRequests++;
    this.byLevel[String(level) as keyof typeof this.byLevel]++;
    return true;
  }

  /** Снять запрос источника (например, чтение статуса VDP очищает линию VDP). */
  clear(source: string): boolean {
    if (!this.requests.delete(source)) return false;
    this.totalCleared++;
    return true;
  }

  clearAll(): void {
    this.requests.clear();
  }

  /** Все ожидающие запросы: уровень по убыванию, затем порядок поступления. */
  pending(): HleInterruptRequestInfo[] {
    return [...this.requests.entries()]
      .map(([source, value]) => ({
        source,
        level: value.level,
        requestedAtCycle: value.requestedAtCycle,
        order: value.order,
      }))
      .sort((a, b) => b.level - a.level || a.order - b.order)
      .map(({ source, level, requestedAtCycle }) => ({ source, level, requestedAtCycle }));
  }

  pendingLevel(): number {
    let level = 0;
    for (const request of this.requests.values()) {
      if (request.level > level) level = request.level;
    }
    return level;
  }

  /** Уровень, который CPU примет при данном SR (высший > маски; level 7 безусловен). */
  acceptedLevel(sr: number): number {
    const mask = (sr >>> 8) & 7;
    let best = 0;
    for (const request of this.requests.values()) {
      if (request.level === 7 || request.level > mask) {
        if (request.level > best) best = request.level;
      }
    }
    return best;
  }

  /**
   * Подтвердить принятый уровень: снимается самый ранний запрос этого уровня.
   * Возвращает имя снятого источника или null.
   */
  acknowledge(level: number): string | null {
    let chosen: [string, { level: number; order: number; requestedAtCycle: number }] | null = null;
    for (const entry of this.requests.entries()) {
      if (entry[1].level !== level) continue;
      if (!chosen || entry[1].order < chosen[1].order) chosen = entry;
    }
    if (!chosen) return null;
    this.requests.delete(chosen[0]);
    this.totalAccepted++;
    return chosen[0];
  }

  stats(): HleInterruptStats {
    return {
      requests: this.totalRequests,
      accepted: this.totalAccepted,
      cleared: this.totalCleared,
      pending: this.requests.size,
      highestPendingLevel: this.pendingLevel(),
      byLevel: { ...this.byLevel },
    };
  }
}

interface InternalHleTimer {
  id: string;
  source: string;
  level: number;
  periodCycles: number;
  remainingCycles: number;
  periodic: boolean;
  fireCount: number;
  order: number;
}

/** Детерминированные цикловые таймеры (one-shot/periodic), выставляющие IRQ-уровень. */
export class HleTimerController {
  private timers = new Map<string, InternalHleTimer>();
  private nextOrder = 0;
  private scheduled = 0;
  private fired = 0;
  private cancelled = 0;
  /** Абсолютное время контроллера в тактах CPU. */
  cycles = 0;

  schedule(spec: HleTimerSpec): void {
    if (typeof spec.id !== "string" || spec.id.length === 0) throw new Error("timer id must be a non-empty string");
    if (this.timers.has(spec.id)) throw new Error(`timer '${spec.id}' is already scheduled`);
    if (!Number.isInteger(spec.periodCycles) || spec.periodCycles < 1) {
      throw new Error(`timer '${spec.id}' periodCycles must be a positive integer`);
    }
    if (!Number.isInteger(spec.level) || spec.level < 1 || spec.level > 7) {
      throw new Error(`timer '${spec.id}' level must be an integer in 1..7`);
    }
    const delay = spec.delayCycles ?? spec.periodCycles;
    if (!Number.isInteger(delay) || delay < 0) {
      throw new Error(`timer '${spec.id}' delayCycles must be a non-negative integer`);
    }
    const source = spec.source ?? `timer:${spec.id}`;
    if (typeof source !== "string" || source.length === 0) {
      throw new Error(`timer '${spec.id}' source must be a non-empty string`);
    }
    this.timers.set(spec.id, {
      id: spec.id,
      source,
      level: spec.level,
      periodCycles: spec.periodCycles,
      remainingCycles: delay,
      periodic: spec.periodic === true,
      fireCount: 0,
      order: this.nextOrder++,
    });
    this.scheduled++;
  }

  cancel(id: string): boolean {
    const existed = this.timers.delete(id);
    if (existed) this.cancelled++;
    return existed;
  }

  nextEventIn(): number | null {
    if (this.timers.size === 0) return null;
    let min = Infinity;
    for (const timer of this.timers.values()) {
      if (timer.remainingCycles < min) min = timer.remainingCycles;
    }
    return Number.isFinite(min) ? min : null;
  }

  hasActive(predicate?: (timer: HleTimerState) => boolean): boolean {
    if (!predicate) return this.timers.size > 0;
    for (const timer of this.timers.values()) {
      if (predicate(this.snapshot(timer))) return true;
    }
    return false;
  }

  list(): HleTimerState[] {
    return [...this.timers.values()]
      .sort((a, b) => a.order - b.order)
      .map((timer) => this.snapshot(timer));
  }

  stats(): HleTimerStats {
    return { scheduled: this.scheduled, fired: this.fired, cancelled: this.cancelled, active: this.timers.size };
  }

  /** Этап 12.3: сброс таймеров/счётчиков при reset системы. */
  reset(): void {
    this.timers.clear();
    this.nextOrder = 0;
    this.scheduled = 0;
    this.fired = 0;
    this.cancelled = 0;
    this.cycles = 0;
  }

  private snapshot(timer: InternalHleTimer): HleTimerState {
    return {
      id: timer.id,
      source: timer.source,
      level: timer.level,
      periodCycles: timer.periodCycles,
      remainingCycles: timer.remainingCycles,
      periodic: timer.periodic,
      fireCount: timer.fireCount,
    };
  }

  /**
   * Продвинуть время на `delta` тактов, вызывая `onFire` для каждого срабатывания
   * в хронологическом порядке (при равенстве — по порядку регистрации).
   */
  advance(delta: number, onFire: (fire: HleTimerFire) => void): HleTimerFire[] {
    if (!Number.isInteger(delta) || delta < 0) throw new Error("timer advance delta must be a non-negative integer");
    const events: HleTimerFire[] = [];
    if (delta === 0) return events;
    let remainingDelta = delta;
    let guard = 0;
    while (remainingDelta > 0 && this.timers.size > 0) {
      if (++guard > 1_000_000) throw new Error("timer advance exceeded safety limit");
      let step = Infinity;
      for (const timer of this.timers.values()) {
        if (timer.remainingCycles < step) step = timer.remainingCycles;
      }
      if (!Number.isFinite(step)) break;
      if (step > remainingDelta) step = remainingDelta;
      if (step > 0) {
        for (const timer of this.timers.values()) timer.remainingCycles -= step;
        this.cycles += step;
        remainingDelta -= step;
      }
      const due = [...this.timers.values()]
        .filter((timer) => timer.remainingCycles === 0)
        .sort((a, b) => a.order - b.order);
      if (due.length > 0) {
        const dueEvents: HleTimerFire[] = [];
        for (const timer of due) {
          timer.fireCount++;
          this.fired++;
          dueEvents.push({
            id: timer.id,
            source: timer.source,
            level: timer.level,
            cycle: this.cycles,
            fireCount: timer.fireCount,
          });
          if (timer.periodic) timer.remainingCycles = timer.periodCycles;
          else this.timers.delete(timer.id);
        }
        for (const fire of dueEvents) {
          events.push(fire);
          onFire(fire);
        }
      }
    }
    if (remainingDelta > 0) this.cycles += remainingDelta;
    return events;
  }
}

/**
 * HLE-система Sega Genesis: адресное пространство 68k (ROM с зеркалами, 64KB work RAM
 * с зеркалами, VDP, Z80/YM2612/SN76489/DAC, контроллеры), контроллер прерываний,
 * цикловые таймеры и покадровая синхронизация. Такты CPU приближённые (как у эмулятора).
 */
export class GenesisHleSystem {
  readonly rom: Uint8Array;
  readonly ram = new Uint8Array(WORK_RAM_SIZE);
  readonly vdp: GenesisVdp;
  readonly sound: GenesisSound;
  readonly interrupts = new HleInterruptController();
  readonly timers = new HleTimerController();
  readonly controllerState: [number, number, number] = [0, 0, 0];
  /** Этап 12.3: структурированные геймпады (null — используется сырой байт controllerState). */
  readonly controllerPads: Array<GenesisControllerPad | null> = [null, null, null];
  readonly controllerDataRegisters: [number, number, number] = [0, 0, 0];
  readonly controllerControlRegisters: [number, number, number] = [0, 0, 0];
  /** Этап 12.3: SRAM картриджа (null, если заголовок ROM не объявляет 'RA'). */
  readonly sram: GenesisSram | null;
  readonly ioReads = new Map<string, HleIoAccess>();
  readonly ioWrites = new Map<string, HleIoAccess>();
  readonly region: VdpRegion;
  readonly cyclesPerFrame: number;
  readonly vdpFrameStart: "active" | "vblank";
  readonly romMirror: boolean;
  readonly workRamMirror: boolean;
  readonly capturedFrames: HleRenderedFrame[] = [];

  romWrites = 0;
  /** Всего тактов CPU с момента старта. */
  cycles = 0;
  /** Номер текущего кадра (сколько границ кадров пройдено). */
  frame = 0;

  private readonly inputFrames: HleInputFrame[];
  private readonly captureFrames: Set<number>;
  private readonly capturedFrameNumbers = new Set<number>();

  constructor(rom: Uint8Array, options: GenesisHleOptions = {}) {
    if (!(rom instanceof Uint8Array)) throw new Error("rom must be a Uint8Array");
    this.rom = rom;
    this.region = options.region ?? "ntsc";
    if (this.region !== "ntsc" && this.region !== "pal") {
      throw new Error("HLE region must be 'ntsc' or 'pal'");
    }
    const cyclesPerFrame = options.cyclesPerFrame ?? cyclesPerFrameForRegion(this.region);
    if (!Number.isInteger(cyclesPerFrame) || cyclesPerFrame < 1) {
      throw new Error("cyclesPerFrame must be a positive integer");
    }
    this.cyclesPerFrame = cyclesPerFrame;
    this.vdpFrameStart = options.vdpFrameStart ?? (options.cyclesPerFrame === undefined ? "vblank" : "active");
    this.romMirror = options.romMirror !== false;
    this.workRamMirror = options.workRamMirror !== false;
    this.sram = GenesisSram.fromRom(rom);
    this.vdp = new GenesisVdp({ region: this.region, cyclesPerFrame, frameStart: this.vdpFrameStart });
    this.vdp.readBus16 = (address: number) => this.dmaRead16(address);
    this.sound = new GenesisSound(rom, {
      ...(options.audioSampleRate !== undefined ? { sampleRate: options.audioSampleRate } : {}),
      cyclesPerFrame,
      captureAudio: options.captureAudio === true,
      ...(options.soundTrace !== undefined ? { soundTrace: options.soundTrace } : {}),
    });
    this.inputFrames = options.inputFrames ?? [];
    this.captureFrames = new Set(options.captureVdpFrames ?? []);
    for (const frame of options.captureVdpFrames ?? []) {
      if (!Number.isInteger(frame) || frame < 0) {
        throw new Error("captureVdpFrames entries must be non-negative integers");
      }
    }
    this.applyFrameInput(0);
  }

  // ---------------------------------------------------------------------------
  // Адресное пространство
  // ---------------------------------------------------------------------------

  private record(map: Map<string, HleIoAccess>, address: number, size: 1 | 2 | 4): void {
    const key = `${address}:${size}`;
    const existing = map.get(key);
    if (existing) existing.count++;
    else map.set(key, { address, size, count: 1 });
  }

  private isRomAddress(address: number): boolean {
    const a = address & ADDRESS_MASK;
    if (a > ROM_REGION_END || a < ROM_REGION_START) return false;
    return this.romMirror ? this.rom.length > 0 : a < this.rom.length;
  }

  private romOffset(address: number): number {
    const a = address & ADDRESS_MASK;
    if (!this.romMirror) return a;
    if (this.rom.length === 0) return 0;
    if ((this.rom.length & (this.rom.length - 1)) === 0) return a & (this.rom.length - 1);
    return a % this.rom.length;
  }

  private isRamAddress(address: number): boolean {
    const a = address & ADDRESS_MASK;
    if (a >= WORK_RAM_START) return true;
    return this.workRamMirror && a >= WORK_RAM_MIRROR_START && a <= WORK_RAM_END;
  }

  private ramOffset(address: number): number {
    const a = address & ADDRESS_MASK;
    if (this.workRamMirror && a >= WORK_RAM_MIRROR_START) return (a - WORK_RAM_MIRROR_START) & 0xffff;
    return (a - WORK_RAM_START) & 0xffff;
  }

  private isVdpAddress(address: number): boolean {
    const a = address & ADDRESS_MASK;
    return a >= VDP_ADDRESS_START && a <= VDP_ADDRESS_END;
  }

  private controllerIndex(address: number): number {
    const a = address & ADDRESS_MASK;
    if (a === 0xa10003) return 0;
    if (a === 0xa10005) return 1;
    if (a === 0xa10007) return 2;
    return -1;
  }

  private controllerControlIndex(address: number): number {
    const a = address & ADDRESS_MASK;
    if (a === 0xa10009) return 0;
    if (a === 0xa1000b) return 1;
    if (a === 0xa1000d) return 2;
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

  private vdpPortOffset(address: number): number {
    return (address & ADDRESS_MASK) & 0x0f;
  }

  private vdpReadWord(address: number): number {
    const offset = this.vdpPortOffset(address);
    if (offset < 4) return this.vdp.readData();
    if (offset < 8) {
      const status = this.vdp.readStatus();
      this.interrupts.clear("vdp");
      return status;
    }
    return this.vdp.readHvCounter();
  }

  private vdpWriteWord(address: number, value: number): void {
    const offset = this.vdpPortOffset(address);
    if (offset < 4) this.vdp.writeData(value & 0xffff);
    else if (offset < 8) this.vdp.writeControl(value & 0xffff);
    // Записи в H/V-счётчик и зарезервированные порты игнорируются.
  }

  /** Чтение слова для DMA VDP без побочных эффектов и логирования I/O. */
  dmaRead16(address: number): number {
    const a = address & ADDRESS_MASK;
    if (this.isSramAddress(a) || this.isSramAddress((a + 1) & ADDRESS_MASK)) {
      const hi = this.isSramAddress(a) ? this.readSramByte(a) : this.read8(a);
      const lo = this.isSramAddress((a + 1) & ADDRESS_MASK)
        ? this.readSramByte((a + 1) & ADDRESS_MASK)
        : this.read8((a + 1) & ADDRESS_MASK);
      return ((hi << 8) | lo) & 0xffff;
    }
    if (this.isRomAddress(a)) {
      return ((this.romByte(a) << 8) | this.romByte((a + 1) & ADDRESS_MASK)) & 0xffff;
    }
    if (this.isRamAddress(a)) {
      const offset = this.ramOffset(a);
      return ((this.ram[offset] << 8) | this.ram[(offset + 1) & 0xffff]) & 0xffff;
    }
    return 0;
  }

  private romByte(address: number): number {
    if (this.rom.length === 0) return 0;
    return this.rom[this.romOffset(address)] ?? 0;
  }

  isMapped(address: number): boolean {
    const a = address & ADDRESS_MASK;
    return this.isSramAddress(a) || this.isRomAddress(a) || this.isRamAddress(a);
  }

  read8(address: number): number {
    const a = address & ADDRESS_MASK;
    if (this.isSramAddress(a)) return this.readSramByte(a);
    if (this.isRomAddress(a)) return this.romByte(a);
    if (this.isRamAddress(a)) return this.ram[this.ramOffset(a)] ?? 0;
    this.record(this.ioReads, a, 1);
    return this.ioRead8(a);
  }

  private ioRead8(a: number): number {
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
    if ((a & 1) === 0) {
      if (
        this.isSramAddress(a) ||
        this.isSramAddress((a + 1) & ADDRESS_MASK)
      ) {
        return ((this.read8(a) << 8) | this.read8((a + 1) & ADDRESS_MASK)) & 0xffff;
      }
      if (this.isRomAddress(a) && this.isRomAddress((a + 1) & ADDRESS_MASK)) {
        return ((this.romByte(a) << 8) | this.romByte((a + 1) & ADDRESS_MASK)) & 0xffff;
      }
      if (this.isRamAddress(a) && this.isRamAddress((a + 1) & ADDRESS_MASK)) {
        const offset = this.ramOffset(a);
        return ((this.ram[offset] << 8) | this.ram[(offset + 1) & 0xffff]) & 0xffff;
      }
      if (this.isVdpAddress(a) && !GenesisSound.isPsgAddress((a + 1) & ADDRESS_MASK)) {
        if (a + 1 <= VDP_ADDRESS_END) return this.vdpReadWord(a);
        return (this.read8(a) << 8) | this.read8((a + 1) & ADDRESS_MASK);
      }
      const psgHigh = GenesisSound.isPsgAddress(a);
      const psgLow = GenesisSound.isPsgAddress((a + 1) & ADDRESS_MASK);
      if (psgHigh || psgLow) {
        this.record(this.ioReads, a, 2);
        const readVdpByte = (addr: number): number => {
          const word = this.vdpReadWord(addr);
          return (addr & 1) === 0 ? (word >> 8) & 0xff : word & 0xff;
        };
        const hi = psgHigh ? 0xff : this.isVdpAddress(a) ? readVdpByte(a) : this.ioRead8(a);
        const lo = psgLow ? 0xff : this.isVdpAddress((a + 1) & ADDRESS_MASK) ? readVdpByte((a + 1) & ADDRESS_MASK) : this.ioRead8((a + 1) & ADDRESS_MASK);
        return ((hi << 8) | lo) & 0xffff;
      }
      if (this.sound.is68kSoundAddress(a)) {
        this.record(this.ioReads, a, 2);
        return this.sound.read68k16(a);
      }
    }
    const hi = this.read8(a);
    const lo = this.read8((a + 1) & ADDRESS_MASK);
    return ((hi << 8) | lo) & 0xffff;
  }

  read32(address: number): number {
    const a = address & ADDRESS_MASK;
    if ((a & 1) === 0) {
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
      if (
        this.isRomAddress(a) &&
        this.isRomAddress((a + 1) & ADDRESS_MASK) &&
        this.isRomAddress((a + 2) & ADDRESS_MASK) &&
        this.isRomAddress((a + 3) & ADDRESS_MASK)
      ) {
        return (
          ((this.romByte(a) << 24) |
            (this.romByte((a + 1) & ADDRESS_MASK) << 16) |
            (this.romByte((a + 2) & ADDRESS_MASK) << 8) |
            this.romByte((a + 3) & ADDRESS_MASK)) >>>
          0
        );
      }
      if (
        this.isRamAddress(a) &&
        this.isRamAddress((a + 1) & ADDRESS_MASK) &&
        this.isRamAddress((a + 2) & ADDRESS_MASK) &&
        this.isRamAddress((a + 3) & ADDRESS_MASK)
      ) {
        const offset = this.ramOffset(a);
        return (
          (((this.ram[offset] ?? 0) << 24) |
            ((this.ram[(offset + 1) & 0xffff] ?? 0) << 16) |
            ((this.ram[(offset + 2) & 0xffff] ?? 0) << 8) |
            (this.ram[(offset + 3) & 0xffff] ?? 0)) >>>
          0
        );
      }
      if (this.isVdpAddress(a)) {
        this.record(this.ioReads, a, 4);
        const hi = this.vdpReadWord(a);
        const lo = this.vdpReadWord((a + 2) & ADDRESS_MASK);
        return ((hi << 16) | lo) >>> 0;
      }
      if (this.sound.is68kSoundAddress(a)) {
        this.record(this.ioReads, a, 4);
        const hi = this.sound.read68k16(a);
        const lo = this.sound.read68k16((a + 2) & ADDRESS_MASK);
        return ((hi << 16) | lo) >>> 0;
      }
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
    if (this.isRomAddress(a)) {
      this.romWrites++;
      return;
    }
    if (this.isRamAddress(a)) {
      this.ram[this.ramOffset(a)] = v;
      return;
    }
    this.record(this.ioWrites, a, 1);
    this.ioWrite8(a, v);
  }

  private ioWrite8(a: number, v: number): void {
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
    }
  }

  write16(address: number, value: number): void {
    const a = address & ADDRESS_MASK;
    const v = value & 0xffff;
    if ((a & 1) === 0) {
      if (
        this.isSramAddress(a) ||
        this.isSramAddress((a + 1) & ADDRESS_MASK)
      ) {
        this.write8(a, (v >>> 8) & 0xff);
        this.write8((a + 1) & ADDRESS_MASK, v & 0xff);
        return;
      }
      if (this.isRomAddress(a)) {
        this.romWrites++;
        return;
      }
      if (this.isRamAddress(a) && this.isRamAddress((a + 1) & ADDRESS_MASK)) {
        const offset = this.ramOffset(a);
        this.ram[offset] = (v >>> 8) & 0xff;
        this.ram[(offset + 1) & 0xffff] = v & 0xff;
        return;
      }
      if (this.isVdpAddress(a) && !GenesisSound.isPsgAddress((a + 1) & ADDRESS_MASK)) {
        this.record(this.ioWrites, a, 2);
        if (a + 1 <= VDP_ADDRESS_END) {
          this.vdpWriteWord(a, v);
          return;
        }
      }
      const psgHigh = GenesisSound.isPsgAddress(a);
      const psgLow = GenesisSound.isPsgAddress((a + 1) & ADDRESS_MASK);
      if (psgHigh || psgLow) {
        this.record(this.ioWrites, a, 2);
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
      if (this.sound.is68kSoundAddress(a)) {
        this.record(this.ioWrites, a, 2);
        this.sound.write68k16(a, v);
        return;
      }
    }
    this.write8(a, (v >>> 8) & 0xff);
    this.write8((a + 1) & ADDRESS_MASK, v & 0xff);
  }

  write32(address: number, value: number): void {
    const a = address & ADDRESS_MASK;
    const v = value >>> 0;
    if ((a & 1) === 0) {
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
      if (this.isRomAddress(a)) {
        this.romWrites++;
        return;
      }
      if (
        this.isRamAddress(a) &&
        this.isRamAddress((a + 1) & ADDRESS_MASK) &&
        this.isRamAddress((a + 2) & ADDRESS_MASK) &&
        this.isRamAddress((a + 3) & ADDRESS_MASK)
      ) {
        const offset = this.ramOffset(a);
        this.ram[offset] = (v >>> 24) & 0xff;
        this.ram[(offset + 1) & 0xffff] = (v >>> 16) & 0xff;
        this.ram[(offset + 2) & 0xffff] = (v >>> 8) & 0xff;
        this.ram[(offset + 3) & 0xffff] = v & 0xff;
        return;
      }
      if (this.isVdpAddress(a)) {
        this.record(this.ioWrites, a, 4);
        this.vdpWriteWord(a, (v >>> 16) & 0xffff);
        this.vdpWriteWord((a + 2) & ADDRESS_MASK, v & 0xffff);
        return;
      }
      if (this.sound.is68kSoundAddress(a)) {
        this.record(this.ioWrites, a, 4);
        this.sound.write68k16(a, (v >>> 16) & 0xffff);
        this.sound.write68k16((a + 2) & ADDRESS_MASK, v & 0xffff);
        return;
      }
    }
    this.write8(a, (v >>> 24) & 0xff);
    this.write8((a + 1) & ADDRESS_MASK, (v >>> 16) & 0xff);
    this.write8((a + 2) & ADDRESS_MASK, (v >>> 8) & 0xff);
    this.write8((a + 3) & ADDRESS_MASK, v & 0xff);
  }

  /** Тихая запись инициализации (только RAM), не увеличивает I/O-счётчики. */
  writeInitial(address: number, value: number, size: 1 | 2 | 4): void {
    const a = address & ADDRESS_MASK;
    const v = value & (size === 1 ? 0xff : size === 2 ? 0xffff : 0xffffffff);
    for (let i = 0; i < size; i++) {
      const byte = (v >>> ((size - 1 - i) * 8)) & 0xff;
      const target = (a + i) & ADDRESS_MASK;
      if (this.isRamAddress(target)) this.ram[this.ramOffset(target)] = byte;
    }
  }

  // ---------------------------------------------------------------------------
  // Прерывания, таймеры, покадровая синхронизация
  // ---------------------------------------------------------------------------

  pendingInterruptLevel(): number {
    return this.interrupts.pendingLevel();
  }

  acceptedInterruptLevel(sr: number): number {
    return this.interrupts.acceptedLevel(sr);
  }

  /**
   * Подтвердить принятое прерывание: снять запрос источника; для VDP —
   * подтвердить уровень в VDP и заново выставить следующий ожидающий IRQ.
   */
  acknowledgeInterrupt(level: number): string | null {
    const source = this.interrupts.acknowledge(level);
    if (source === "vdp") {
      const next = this.vdp.acknowledgeInterrupt(level);
      if (next > 0) this.interrupts.request("vdp", next, this.cycles);
    }
    return source;
  }

  /** Внешний запрос прерывания (например, отладчик/тест); учитывает текущий такт. */
  requestInterrupt(level: number, source = "external"): boolean {
    return this.interrupts.request(source, level, this.cycles);
  }

  scheduleTimer(spec: HleTimerSpec): void {
    this.timers.schedule(spec);
  }

  cancelTimer(id: string): boolean {
    return this.timers.cancel(id);
  }

  /** Есть ли включённый источник прерывания, способный разбудить STOP при данном SR. */
  hasPossibleInterrupt(sr: number): boolean {
    const mask = (sr >>> 8) & 7;
    const acceptable = (level: number): boolean => level === 7 || level > mask;
    if (this.interrupts.acceptedLevel(sr) > 0) return true;
    if ((this.vdp.regs[VDP_REG.MODE2] & 0x20) !== 0 && acceptable(6)) return true;
    if ((this.vdp.regs[VDP_REG.MODE1] & 0x10) !== 0 && acceptable(4)) return true;
    return this.timers.hasActive((timer) => acceptable(timer.level));
  }

  private applyControllerInput(index: number, value: number | HlePadInput): void {
    if (typeof value === "number") {
      if (!Number.isFinite(value)) throw new Error(`controller${index + 1} must be a finite number`);
      this.controllerPads[index] = null;
      this.controllerState[index] = value & 0xff;
      return;
    }
    if (value === null || typeof value !== "object") {
      throw new Error(`controller${index + 1} input must be a raw byte or { inputMask, type? }`);
    }
    if (typeof value.inputMask !== "number" || !Number.isFinite(value.inputMask)) {
      throw new Error(`controller${index + 1}.inputMask must be a finite number`);
    }
    let pad = this.controllerPads[index];
    if (!pad) {
      pad = new GenesisControllerPad({
        ...(value.type !== undefined ? { type: value.type } : {}),
      });
      this.controllerPads[index] = pad;
      if (this.controllerDataRegisters[index] !== 0 || this.controllerControlRegisters[index] !== 0) {
        pad.writePort(this.controllerDataRegisters[index] ?? 0, this.controllerControlRegisters[index] ?? 0);
      }
    } else if (value.type !== undefined) {
      pad.setType(value.type);
    }
    pad.setButtons(genesisPadButtonsFromInputMask(value.inputMask));
    // Фиксируем байт порта на границе кадра для summary/трассировки (TH на этот момент).
    this.controllerState[index] = pad.read();
  }

  private applyInput(input: HleInputFrame | undefined): void {
    if (!input) return;
    if (input.controller1 !== undefined) this.applyControllerInput(0, input.controller1);
    if (input.controller2 !== undefined) this.applyControllerInput(1, input.controller2);
    if (input.controller3 !== undefined) this.applyControllerInput(2, input.controller3);
  }

  private applyFrameInput(frame: number): void {
    this.applyInput(this.inputFrames[frame]);
  }

  /**
   * Этап 12.4: задать/обновить ввод для кадра `frame` (индекс = номер кадра от 0).
   * Если кадр уже текущий — ввод применяется сразу (интерактивный режим точной копии)
   * без накопления записей в массиве `inputFrames`.
   */
  setFrameInput(frame: number, input: HleInputFrame | undefined): void {
    if (!Number.isInteger(frame) || frame < 0) {
      throw new Error("HLE frame input index must be a non-negative integer");
    }
    if (frame === this.frame) {
      this.applyInput(input);
      return;
    }
    if (input === undefined) delete this.inputFrames[frame];
    else this.inputFrames[frame] = input;
  }

  private captureVdpFrame(frameNumber: number): void {
    if (!this.captureFrames.has(frameNumber) || this.capturedFrameNumbers.has(frameNumber)) return;
    this.capturedFrameNumbers.add(frameNumber);
    const rendered: VdpRenderedFrame = renderVdpFrame(this.vdp, frameNumber, {
      width: this.vdp.completedOutputWidth,
      height: this.vdp.completedOutputHeight,
      colorSpace: "rgb565",
    });
    this.capturedFrames.push({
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
  }

  /**
   * Продвинуть устройства и таймеры на `delta` тактов CPU, выставить IRQ от VDP/таймеров,
   * синхронизировать кадры/ввод и при необходимости снять VDP-кадр.
   */
  tick(delta: number): { vdpIrq: number; framesCompleted: number[] } {
    if (!Number.isInteger(delta) || delta < 0) {
      throw new Error("HLE tick delta must be a non-negative integer");
    }
    if (delta === 0) return { vdpIrq: 0, framesCompleted: [] };
    this.cycles += delta;
    const lineBefore = this.vdp.line;
    const vdpFrameBefore = this.vdp.frame;
    const vdpIrq = this.vdp.advance(delta);
    if (vdpIrq > 0) {
      this.sound.notifyVdpIrq(vdpIrq);
      this.interrupts.request("vdp", vdpIrq, this.cycles);
    }
    this.sound.advance(delta);
    this.timers.advance(delta, (fire) => {
      this.interrupts.request(fire.source, fire.level, fire.cycle);
    });
    const lineAfter = this.vdp.line;
    if (this.vdpFrameStart === "vblank") {
      if (this.vdp.frame !== vdpFrameBefore) {
        for (let frame = vdpFrameBefore; frame < this.vdp.frame; frame++) {
          this.captureVdpFrame(frame);
        }
      }
    } else if (this.vdp.frame === vdpFrameBefore && lineAfter >= this.vdp.activeHeight && lineBefore < this.vdp.activeHeight) {
      this.captureVdpFrame(this.vdp.frame);
    }
    const framesCompleted: number[] = [];
    while (this.frame < Math.floor(this.cycles / this.cyclesPerFrame)) {
      this.frame++;
      framesCompleted.push(this.frame);
      this.applyFrameInput(this.frame);
      for (const pad of this.controllerPads) pad?.onFrame();
    }
    return { vdpIrq, framesCompleted };
  }

  /** Этап 12.3: сброс системы (RAM/VDP/звук/контроллеры/IRQ/таймеры); SRAM сохраняется. */
  reset(): void {
    this.ram.fill(0);
    this.vdp.reset();
    this.sound.reset();
    this.interrupts.clearAll();
    this.timers.reset();
    this.cycles = 0;
    this.frame = 0;
    this.romWrites = 0;
    this.ioReads.clear();
    this.ioWrites.clear();
    this.capturedFrames.length = 0;
    this.capturedFrameNumbers.clear();
    for (let i = 0; i < 3; i++) {
      this.controllerState[i] = 0;
      this.controllerPads[i] = null;
      this.controllerDataRegisters[i] = 0;
      this.controllerControlRegisters[i] = 0;
    }
    this.applyFrameInput(0);
  }

  cyclesUntilNextFrame(): number {
    return Math.max(1, (this.frame + 1) * this.cyclesPerFrame - this.cycles);
  }

  /** Этап 12.6: забрать такты простоя CPU из-за DMA 68k→VDP (GPGX m68k.cycles = dma_endCycles). */
  takeCpuStallCycles(): number {
    return this.vdp.takeCpuStallCycles();
  }

  summary(): HleMachineSummary {
    const warnings = [...this.sound.getWarnings()];
    if (this.romWrites > 0) {
      warnings.push(`Ignored ${this.romWrites} write(s) to ROM (ROM is read-only in HLE)`);
    }
    return {
      region: this.region,
      cyclesPerFrame: this.cyclesPerFrame,
      cycles: this.cycles,
      frame: this.frame,
      pendingInterruptLevel: this.interrupts.pendingLevel(),
      controllerState: [this.controllerState[0], this.controllerState[1], this.controllerState[2]],
      romWrites: this.romWrites,
      ioReads: [...this.ioReads.values()],
      ioWrites: [...this.ioWrites.values()],
      interrupts: this.interrupts.stats(),
      timers: this.timers.stats(),
      vdp: this.vdp.summary(),
      sound: this.sound.summary(),
      sram: this.sram ? this.sram.summary() : emptyGenesisSramSummary(),
      warnings,
    };
  }
}
