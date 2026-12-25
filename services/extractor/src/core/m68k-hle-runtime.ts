// Этап 11.3: исполнитель рекомпилированного M68k-ядра (TS или WASM) поверх
// HLE-системы Genesis с доставкой прерываний, STOP/пробуждением и покадровой синхронизацией.
// Модуль детерминирован и браузерно-безопасен (без Node-builtins).

import {
  GenesisHleSystem,
  HLE_INTERRUPT_VECTOR_BASE,
  hleInterruptCycles,
  type GenesisHleOptions,
  type HleInterruptDelivery,
  type HleMachineSummary,
  type HleRenderedFrame,
  type HleTimerSpec,
} from "./hle-genesis.js";
import {
  GENESIS_NTSC_RESET_CYCLES,
  GENESIS_NTSC_RESET_REFRESH_CYCLES,
  GENESIS_PAL_RESET_CYCLES,
  GENESIS_PAL_RESET_REFRESH_CYCLES,
} from "@ai-gen-reverser/runtime/core/genesis-region.js";
import { bytesToBase64 } from "./vdp.js";
import { sha256Hex } from "@ai-gen-reverser/contracts/content-hash.js";
import { M68kState, type M68kMemoryBus } from "./m68k-emulator.js";

const WORK_RAM_START = 0xff0000;
const WORK_RAM_END = 0xffffff;
const WORK_RAM_MIRROR_START = 0xe00000;

export type M68kHleExceptionMode = "halt" | "vector";

export interface M68kHleRamSnapshot {
  /** Номер кадра оракула (снимок после HLE-кадра `hleFrame`). */
  frame: number;
  hleFrame: number;
  size: number;
  sha256: string;
  base64: string;
}

export interface M68kHleExceptionDelivery {
  step: number;
  frame: number;
  cycle: number;
  vector: number;
  kind: string;
  framePc: number;
  fromPc: number;
  fromSr: number;
}

export interface M68kHleFallbackRange {
  startAddress: number;
  endAddress: number;
}

export interface M68kHleFallbackReport {
  enabled: boolean;
  used: boolean;
  instructions: number;
  reasons: string[];
  triggers: Record<string, number>;
  addresses: number[];
  ranges: M68kHleFallbackRange[];
  selfModifiedRam: boolean;
}

export interface M68kHleAudioCapture {
  sampleRate: number;
  channels: 2;
  frames: number;
  bytes: number;
  sha256: string;
  /** Этап 12.6: сырой stereo Int16LE PCM в base64 для объективного сравнения с оракулом. */
  pcmBase64: string;
}

export interface M68kHleRamCodeRange {
  startAddress: number;
  endAddress: number;
}

export interface M68kHleMemory {
  read8(address: number): number;
  read16(address: number): number;
  read32(address: number): number;
  write8(address: number, value: number): void;
  write16(address: number, value: number): void;
  write32(address: number, value: number): void;
}

export interface M68kHleCoreState {
  d: number[];
  a: number[];
  sr: number;
  pc: number;
  usp: number;
  ssp: number;
  steps: number;
  cycles: number;
  /** Этап 12.6: порог bus-refresh (GPGX). */
  refreshCycles: number;
  halted: boolean;
  stopReason: string | null;
}

export interface M68kHleCoreRunOptions {
  maxSteps?: number;
  maxCycles?: number;
}

export interface M68kHleCore {
  run(memory: M68kHleMemory, state: M68kHleCoreState, options?: M68kHleCoreRunOptions): M68kHleCoreState;
}

export type HleRegisterName =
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

export interface HleInitialMemoryWrite {
  address: number;
  value: number;
  size?: 1 | 2 | 4;
}

export interface M68kHleRunOptions extends GenesisHleOptions {
  /** Точка входа (по умолчанию reset PC из вектора 0x4 ROM). */
  entryPoint?: number;
  maxFrames?: number;
  maxSteps?: number;
  maxCycles?: number;
  initialRegisters?: Partial<Record<HleRegisterName, number>>;
  initialMemory?: HleInitialMemoryWrite[];
  /** Положить на стек сентинел 0, чтобы RTS завершал прогон (`returned`). */
  sentinelReturn?: boolean;
  /** Таймеры, запланированные до запуска. */
  timers?: HleTimerSpec[];
  maxInterruptRecords?: number;
  /** Этап 11.4: `vector` доставляет исключения CPU по таблице векторов (по умолчанию `halt`). */
  exceptionMode?: M68kHleExceptionMode;
  /** Этап 11.4: запасная динамическая интерпретация нестатических случаев (по умолчанию true). */
  fallback?: boolean;
  /** Известные RAM-диапазоны скомпилированного кода: запись в них включает fallback и пометку. */
  ramCodeRanges?: M68kHleRamCodeRange[];
  /** Кадры оракула (0-based), для которых снять RAM-снимок после HLE-кадра frame+1. */
  captureRamFrames?: number[];
  maxExceptionRecords?: number;
}

export interface M68kHleRegisters {
  pc: number;
  sr: number;
  usp: number;
  ssp: number;
  d: number[];
  a: number[];
  flags: { c: boolean; v: boolean; z: boolean; n: boolean; x: boolean };
}

export interface M68kHleRunResult {
  entryPoint: number;
  steps: number;
  cycles: number;
  frames: number;
  halted: boolean;
  stopReason: string;
  stopAddress: number;
  registers: M68kHleRegisters;
  interrupts: HleInterruptDelivery[];
  interruptsTruncated: boolean;
  vdpFrames: HleRenderedFrame[];
  machine: HleMachineSummary;
  warnings: string[];
  ramSnapshots: M68kHleRamSnapshot[];
  exceptions: M68kHleExceptionDelivery[];
  exceptionsTruncated: boolean;
  fallback: M68kHleFallbackReport;
  audio?: M68kHleAudioCapture;
}

function readRomVector32(rom: Uint8Array, offset: number): number | null {
  if (offset + 3 >= rom.length) return null;
  return (
    (((rom[offset] ?? 0) << 24) |
      ((rom[offset + 1] ?? 0) << 16) |
      ((rom[offset + 2] ?? 0) << 8) |
      (rom[offset + 3] ?? 0)) >>>
    0
  );
}

/** Адаптер для сгенерированного TS-модуля: `loadGeneratedTs(source).runM68kCore`. */
export function createM68kHleCoreFromModule(module: {
  runM68kCore(
    memory: M68kHleMemory,
    state: M68kHleCoreState,
    options?: M68kHleCoreRunOptions,
  ): M68kHleCoreState;
}): M68kHleCore {
  return {
    run(memory, state, options) {
      return module.runM68kCore(memory, state, options);
    },
  };
}

/** Адаптер для загруженного WASM-ядра (`loadM68kWasmModule`). */
export function createM68kHleCoreFromWasm(core: {
  run(
    memory: M68kHleMemory,
    state: M68kHleCoreState,
    options?: M68kHleCoreRunOptions,
  ): M68kHleCoreState;
}): M68kHleCore {
  return {
    run(memory, state, options) {
      return core.run(memory, state, options);
    },
  };
}

function deliverInterrupt(
  machine: GenesisHleSystem,
  state: M68kHleCoreState,
  level: number,
): void {
  const oldSr = state.sr & 0xffff;
  const oldPc = state.pc >>> 0;
  machine.acknowledgeInterrupt(level);
  if ((oldSr & 0x2000) === 0) {
    // Исключение из user-режима переключает стек на SSP (как MC68000).
    state.usp = state.a[7] >>> 0;
    state.a[7] = state.ssp >>> 0;
  }
  const sp = (state.a[7] - 6) >>> 0;
  machine.write16(sp, oldSr);
  machine.write32((sp + 2) >>> 0, oldPc);
  state.a[7] = sp;
  state.ssp = sp;
  state.sr =
    ((((oldSr | 0x2000) & ~0x8000) & ~0x0700) | ((level & 7) << 8)) & 0xffff;
  state.pc = machine.read32(((HLE_INTERRUPT_VECTOR_BASE + level) << 2) & 0xffffff) >>> 0;
  state.steps++;
  const interruptCycles = hleInterruptCycles(state.cycles);
  state.cycles += interruptCycles;
  machine.tick(interruptCycles);
}

function deliverCpuException(
  machine: GenesisHleSystem,
  state: M68kHleCoreState,
  vector: number,
  framePc: number,
): void {
  const oldSr = state.sr & 0xffff;
  if ((oldSr & 0x2000) === 0) {
    // Исключение из user-режима переключает стек на SSP (как MC68000).
    state.usp = state.a[7] >>> 0;
    state.a[7] = state.ssp >>> 0;
  }
  const sp = (state.a[7] - 6) >>> 0;
  machine.write16(sp, oldSr);
  machine.write32((sp + 2) >>> 0, framePc >>> 0);
  state.a[7] = sp;
  state.ssp = sp;
  // Исключение оставляет маску прерываний SR, включает S и снимает T.
  state.sr = ((oldSr | 0x2000) & ~0x8000) & 0xffff;
  state.pc = machine.read32(((vector & 0xff) << 2) & 0xffffff) >>> 0;
  state.halted = false;
  state.stopReason = null;
}

interface HleCompiledExceptionInfo {
  vector: number;
  kind: string;
  framePc: number;
  extraCycles: number;
}

function resolveCompiledException(
  machine: GenesisHleSystem,
  stopReason: string,
  stopAddress: number,
  nextPc: number,
): HleCompiledExceptionInfo | null {
  switch (stopReason) {
    case "trap": {
      const opcode = machine.read16(stopAddress) & 0xffff;
      if (opcode === 0x4e76) {
        // Бэкенды уже добавили 34 такта исключения TRAPV до halt.
        return { vector: 7, kind: "trapv", framePc: nextPc >>> 0, extraCycles: 0 };
      }
      if ((opcode & 0xfff0) === 0x4e40) {
        return {
          vector: 32 + (opcode & 0x0f),
          kind: `trap#${opcode & 0x0f}`,
          framePc: nextPc >>> 0,
          extraCycles: 0,
        };
      }
      if ((opcode & 0xf1c0) === 0x4180) {
        return { vector: 6, kind: "chk", framePc: nextPc >>> 0, extraCycles: 0 };
      }
      return { vector: 4, kind: "trap", framePc: nextPc >>> 0, extraCycles: 0 };
    }
    case "illegal":
      return { vector: 4, kind: "illegal", framePc: stopAddress >>> 0, extraCycles: 0 };
    case "line-a":
      return { vector: 10, kind: "line-a", framePc: stopAddress >>> 0, extraCycles: 0 };
    case "line-f":
      return { vector: 11, kind: "line-f", framePc: stopAddress >>> 0, extraCycles: 0 };
    case "division-by-zero":
      // Бэкенды добавляют 4 такта halt-режима; полное исключение MC68000 — 34 такта.
      return { vector: 5, kind: "division-by-zero", framePc: nextPc >>> 0, extraCycles: 30 };
    default:
      return null;
  }
}

function isFallbackTrigger(stopReason: string): boolean {
  return (
    stopReason === "out-of-range" ||
    stopReason === "indirect-bounds" ||
    stopReason === "unsupported-opcode" ||
    stopReason === "unknown-opcode"
  );
}

function syncToFallback(fallback: M68kState, state: M68kHleCoreState): void {
  for (let i = 0; i < 8; i++) {
    fallback.d[i] = (state.d[i] ?? 0) >>> 0;
    fallback.a[i] = (state.a[i] ?? 0) >>> 0;
  }
  fallback.sr = state.sr & 0xffff;
  fallback.pc = state.pc >>> 0;
  fallback.usp = state.usp >>> 0;
  fallback.ssp = state.ssp >>> 0;
  fallback.steps = state.steps;
  fallback.cycles = state.cycles;
  fallback.stopped = false;
  fallback.pendingInterrupt = 0;
  fallback.fatalHalt = null;
}

function syncFromFallback(fallback: M68kState, state: M68kHleCoreState): void {
  for (let i = 0; i < 8; i++) {
    state.d[i] = fallback.d[i] >>> 0;
    state.a[i] = fallback.a[i] >>> 0;
  }
  state.sr = fallback.sr & 0xffff;
  state.pc = fallback.pc >>> 0;
  state.usp = fallback.usp >>> 0;
  state.ssp = fallback.ssp >>> 0;
}

function mergeAddressRanges(addresses: number[]): M68kHleFallbackRange[] {
  const sorted = [...new Set(addresses)].sort((a, b) => a - b);
  const ranges: M68kHleFallbackRange[] = [];
  for (const address of sorted) {
    const last = ranges[ranges.length - 1];
    if (last && address <= last.endAddress + 2) {
      if (address + 2 > last.endAddress) last.endAddress = address + 2;
    } else {
      ranges.push({ startAddress: address, endAddress: address + 2 });
    }
  }
  return ranges;
}

function pcmCaptureSha256(pcm: Int16Array): Uint8Array {
  const bytes = new Uint8Array(pcm.length * 2);
  for (let i = 0; i < pcm.length; i++) {
    const value = pcm[i] & 0xffff;
    bytes[i * 2] = value & 0xff;
    bytes[i * 2 + 1] = (value >>> 8) & 0xff;
  }
  return bytes;
}

/**
 * Исполнить рекомпилированное ядро поверх HLE-системы Genesis.
 * Один вызов `core.run(..., { maxSteps: steps + 1 })` исполняет одну инструкцию,
 * поэтому прерывания/таймеры/VDP синхронизируются на границе каждой инструкции.
 */
export function runM68kHle(
  rom: Uint8Array,
  core: M68kHleCore,
  options: M68kHleRunOptions = {},
): M68kHleRunResult {
  if (typeof core?.run !== "function") throw new Error("HLE core runner must provide run(memory, state, options)");
  const maxSteps = options.maxSteps ?? 1_000_000;
  if (!Number.isInteger(maxSteps) || maxSteps < 1) throw new Error("maxSteps must be a positive integer");
  if (options.maxCycles !== undefined && (!Number.isInteger(options.maxCycles) || options.maxCycles < 1)) {
    throw new Error("maxCycles must be a positive integer");
  }
  if (options.maxFrames !== undefined && (!Number.isInteger(options.maxFrames) || options.maxFrames < 1)) {
    throw new Error("maxFrames must be a positive integer");
  }
  const maxInterruptRecords = options.maxInterruptRecords ?? 1000;
  if (!Number.isInteger(maxInterruptRecords) || maxInterruptRecords < 0 || maxInterruptRecords > 100000) {
    throw new Error("maxInterruptRecords must be an integer in 0..100000");
  }
  const maxExceptionRecords = options.maxExceptionRecords ?? 1000;
  if (!Number.isInteger(maxExceptionRecords) || maxExceptionRecords < 0 || maxExceptionRecords > 100000) {
    throw new Error("maxExceptionRecords must be an integer in 0..100000");
  }
  const exceptionMode: M68kHleExceptionMode = options.exceptionMode ?? "halt";
  if (exceptionMode !== "halt" && exceptionMode !== "vector") {
    throw new Error("exceptionMode must be 'halt' or 'vector'");
  }
  const fallbackEnabled = options.fallback !== false;
  if (options.fallback !== undefined && typeof options.fallback !== "boolean") {
    throw new Error("fallback must be a boolean");
  }
  const ramCodeRanges: M68kHleRamCodeRange[] = [];
  for (const [index, range] of (options.ramCodeRanges ?? []).entries()) {
    if (
      typeof range !== "object" ||
      range === null ||
      !Number.isInteger(range.startAddress) ||
      !Number.isInteger(range.endAddress) ||
      range.startAddress < WORK_RAM_MIRROR_START ||
      range.endAddress > 0x1000000 ||
      range.endAddress <= range.startAddress
    ) {
      throw new Error(`ramCodeRanges[${index}] must be a non-empty range inside 0xE00000..0xFFFFFF`);
    }
    ramCodeRanges.push({ startAddress: range.startAddress, endAddress: range.endAddress });
  }
  const ramSnapshotFrames: number[] = [];
  for (const frame of options.captureRamFrames ?? []) {
    if (!Number.isInteger(frame) || frame < 0) {
      throw new Error("captureRamFrames entries must be non-negative integers");
    }
    if (!ramSnapshotFrames.includes(frame)) ramSnapshotFrames.push(frame);
  }
  ramSnapshotFrames.sort((a, b) => a - b);

  const machine = new GenesisHleSystem(rom, options);
  for (const timer of options.timers ?? []) machine.scheduleTimer(timer);

  const ramSnapshots: M68kHleRamSnapshot[] = [];
  const capturePendingRamSnapshots = (): void => {
    while (ramSnapshotFrames.length > 0 && machine.frame >= ramSnapshotFrames[0]! + 1) {
      const frame = ramSnapshotFrames.shift()!;
      ramSnapshots.push({
        frame,
        hleFrame: machine.frame,
        size: machine.ram.length,
        sha256: sha256Hex(machine.ram),
        base64: bytesToBase64(machine.ram),
      });
    }
  };

  const vectorSsp = readRomVector32(rom, 0);
  const vectorPc = readRomVector32(rom, 4);
  const entryPoint = (options.entryPoint !== undefined ? options.entryPoint : (vectorPc ?? 0)) >>> 0;
  const initialSsp =
    vectorSsp !== null && vectorSsp >= WORK_RAM_START && vectorSsp <= WORK_RAM_END ? vectorSsp : 0x00fffffc;
  const state: M68kHleCoreState = {
    d: [0, 0, 0, 0, 0, 0, 0, 0],
    a: [0, 0, 0, 0, 0, 0, 0, 0],
    sr: 0x2700,
    pc: entryPoint,
    usp: 0,
    ssp: initialSsp,
    steps: 0,
    cycles: 0,
    refreshCycles: 62,
    halted: false,
    stopReason: null,
  };
  state.a[7] = initialSsp >>> 0;
  // Этап 12.6: как GPGX gen_reset — CPU стартует со смещением внутри кадра 0.
  const gpgxResetTiming =
    options.cyclesPerFrame === undefined &&
    options.entryPoint === undefined &&
    (options.timers === undefined || options.timers.length === 0);
  if (gpgxResetTiming) {
    const resetRegion = options.region ?? "ntsc";
    state.cycles = resetRegion === "pal" ? GENESIS_PAL_RESET_CYCLES : GENESIS_NTSC_RESET_CYCLES;
    state.refreshCycles =
      resetRegion === "pal" ? GENESIS_PAL_RESET_REFRESH_CYCLES : GENESIS_NTSC_RESET_REFRESH_CYCLES;
  }

  const regs = options.initialRegisters;
  if (regs) {
    for (let i = 0; i < 8; i++) {
      const d = regs[`d${i}` as HleRegisterName];
      if (d !== undefined) state.d[i] = d >>> 0;
      const a = regs[`a${i}` as HleRegisterName];
      if (a !== undefined) state.a[i] = a >>> 0;
    }
    if (regs.ssp !== undefined) {
      state.ssp = regs.ssp >>> 0;
      if ((state.sr & 0x2000) !== 0) state.a[7] = state.ssp;
    }
    if (regs.usp !== undefined) state.usp = regs.usp >>> 0;
    if (regs.sr !== undefined) {
      const nextSr = regs.sr & 0xffff;
      const wasSupervisor = (state.sr & 0x2000) !== 0;
      const willBeSupervisor = (nextSr & 0x2000) !== 0;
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
    const size: 1 | 2 | 4 = write.size === 1 || write.size === 2 ? write.size : 4;
    machine.writeInitial(write.address, write.value, size);
  }
  if (options.sentinelReturn === true) {
    state.a[7] = (state.a[7] - 4) >>> 0;
    machine.writeInitial(state.a[7], 0, 4);
  }
  if (gpgxResetTiming) machine.tick(state.cycles);

  const interrupts: HleInterruptDelivery[] = [];
  let interruptsTruncated = false;
  const exceptions: M68kHleExceptionDelivery[] = [];
  let exceptionsTruncated = false;
  let stopReason = "step-limit";
  let stopAddress = state.pc >>> 0;
  let stopped = false;

  const fallbackAddresses: number[] = [];
  const fallbackTriggerCounts = new Map<string, number>();
  const fallbackReasons = new Set<string>();
  let fallbackUsed = false;
  let fallbackEngaged = false;
  let fallbackInstructions = 0;
  let selfModifiedRam = false;
  let fallbackState: M68kState | null = null;

  const recordException = (record: M68kHleExceptionDelivery): void => {
    if (exceptions.length < maxExceptionRecords) exceptions.push(record);
    else exceptionsTruncated = true;
  };
  const recordFallbackTrigger = (reason: string): void => {
    fallbackUsed = true;
    fallbackEngaged = true;
    fallbackReasons.add(reason);
    fallbackTriggerCounts.set(reason, (fallbackTriggerCounts.get(reason) ?? 0) + 1);
  };
  const normalizedRamAddress = (address: number): number => {
    const a = address & 0xffffff;
    if (a < WORK_RAM_MIRROR_START || a > WORK_RAM_END) return a;
    return WORK_RAM_START + ((a - WORK_RAM_MIRROR_START) & 0xffff);
  };
  const checkRamCodeWrite = (address: number, size: number): void => {
    if (ramCodeRanges.length === 0) return;
    for (let offset = 0; offset < size; offset++) {
      const normalized = normalizedRamAddress((address + offset) >>> 0);
      if (ramCodeRanges.some((range) => normalized >= range.startAddress && normalized < range.endAddress)) {
        selfModifiedRam = true;
        if (fallbackEnabled) recordFallbackTrigger("self-modifying-ram");
        return;
      }
    }
  };
  const coreMemory: M68kHleMemory =
    ramCodeRanges.length > 0
      ? {
          read8: (address) => machine.read8(address),
          read16: (address) => machine.read16(address),
          read32: (address) => machine.read32(address),
          write8: (address, value) => {
            checkRamCodeWrite(address, 1);
            machine.write8(address, value);
          },
          write16: (address, value) => {
            checkRamCodeWrite(address, 2);
            machine.write16(address, value);
          },
          write32: (address, value) => {
            checkRamCodeWrite(address, 4);
            machine.write32(address, value);
          },
        }
      : machine;
  const fallbackBus: M68kMemoryBus =
    ramCodeRanges.length > 0
      ? {
          read8: (address) => machine.read8(address),
          read16: (address) => machine.read16(address),
          read32: (address) => machine.read32(address),
          write8: (address, value) => {
            checkRamCodeWrite(address, 1);
            machine.write8(address, value);
          },
          write16: (address, value) => {
            checkRamCodeWrite(address, 2);
            machine.write16(address, value);
          },
          write32: (address, value) => {
            checkRamCodeWrite(address, 4);
            machine.write32(address, value);
          },
          isMapped: (address) => machine.isMapped(address),
        }
      : machine;
  const getFallbackState = (): M68kState => {
    if (!fallbackState) {
      fallbackState = new M68kState(fallbackBus, {
        exceptionMode: exceptionMode === "vector" ? "vector" : "halt",
        traceEnabled: true,
        traceLimit: 0,
        maxRecordedWrites: 0,
      });
    }
    return fallbackState;
  };

  const runFallbackStep = (
    instructionAddress: number,
    reason: string,
    trigger: boolean,
  ): { halt?: string; stopped?: boolean } => {
    if (trigger) recordFallbackTrigger(reason);
    else {
      fallbackUsed = true;
      fallbackEngaged = true;
    }
    const fb = getFallbackState();
    syncToFallback(fb, state);
    const beforeExceptions = fb.exceptions.length;
    const stepResult = fb.step();
    let fbDelta = stepResult.cycles;
    const fbDmaStall = machine.takeCpuStallCycles();
    if (fbDmaStall > 0) fbDelta += fbDmaStall;
    syncFromFallback(fb, state);
    state.steps++;
    state.cycles += fbDelta;
    if (fbDelta > 0) {
      machine.tick(fbDelta);
      capturePendingRamSnapshots();
    }
    for (let i = beforeExceptions; i < fb.exceptions.length; i++) {
      const exc = fb.exceptions[i]!;
      recordException({
        step: state.steps,
        frame: machine.frame,
        cycle: state.cycles,
        vector: exc.vector,
        kind: exc.kind,
        framePc: exc.pc,
        fromPc: instructionAddress >>> 0,
        fromSr: exc.sr,
      });
    }
    fallbackInstructions++;
    fallbackAddresses.push(instructionAddress >>> 0);
    fallbackReasons.add(reason);
    if (stepResult.halt === "stop" || fb.stopped) {
      fb.stopped = false;
      return { stopped: true };
    }
    if (stepResult.halt) return { halt: stepResult.halt };
    return {};
  };

  while (true) {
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
    if (options.maxFrames !== undefined && machine.frame >= options.maxFrames) {
      stopReason = "frame-limit";
      stopAddress = state.pc >>> 0;
      break;
    }

    const accepted = machine.acceptedInterruptLevel(state.sr);
    if (accepted > 0) {
      if ((state.a[7] & 1) !== 0) {
        stopReason = "address-error";
        stopAddress = state.pc >>> 0;
        break;
      }
      const record: HleInterruptDelivery = {
        step: state.steps + 1,
        frame: machine.frame,
        cycle: state.cycles,
        level: accepted,
        vector: HLE_INTERRUPT_VECTOR_BASE + accepted,
        fromPc: state.pc >>> 0,
        fromSr: state.sr & 0xffff,
      };
      if (interrupts.length < maxInterruptRecords) interrupts.push(record);
      else interruptsTruncated = true;
      deliverInterrupt(machine, state, accepted);
      stopped = false;
      if (options.maxCycles !== undefined && state.cycles >= options.maxCycles) {
        stopReason = "cycle-limit";
        stopAddress = state.pc >>> 0;
        break;
      }
      continue;
    }

    if (stopped) {
      if (!machine.hasPossibleInterrupt(state.sr)) {
        stopReason = "stop";
        stopAddress = state.pc >>> 0;
        break;
      }
      let delta = machine.cyclesUntilNextFrame();
      const nextTimer = machine.timers.nextEventIn();
      if (nextTimer !== null && nextTimer < delta) delta = nextTimer;
      const lineWait = Math.max(1, machine.vdp.cyclesPerLine);
      if (lineWait < delta) delta = lineWait;
      if (options.maxCycles !== undefined) {
        const remaining = options.maxCycles - state.cycles;
        if (remaining <= 0) {
          stopReason = "cycle-limit";
          stopAddress = state.pc >>> 0;
          break;
        }
        if (delta > remaining) delta = remaining;
      }
      if (!Number.isInteger(delta) || delta < 1) delta = 1;
      state.cycles += delta;
      state.steps++;
      machine.tick(delta);
      capturePendingRamSnapshots();
      if (options.maxFrames !== undefined && machine.frame >= options.maxFrames) {
        stopReason = "frame-limit";
        stopAddress = state.pc >>> 0;
        break;
      }
      continue;
    }

    const instructionAddress = state.pc >>> 0;
    if (fallbackEnabled && fallbackEngaged && instructionAddress >= WORK_RAM_MIRROR_START) {
      const outcome = runFallbackStep(instructionAddress, "dynamic-ram", false);
      if (outcome.stopped) {
        stopped = true;
        if (options.maxFrames !== undefined && machine.frame >= options.maxFrames) {
          stopReason = "frame-limit";
          stopAddress = state.pc >>> 0;
          break;
        }
        continue;
      }
      if (outcome.halt) {
        if (outcome.halt === "stop") {
          stopped = true;
          continue;
        }
        stopReason = outcome.halt;
        stopAddress = instructionAddress;
        break;
      }
      if (options.maxFrames !== undefined && machine.frame >= options.maxFrames) {
        stopReason = "frame-limit";
        stopAddress = state.pc >>> 0;
        break;
      }
      continue;
    }

    const cyclesBefore = state.cycles;
    const stepsBefore = state.steps;
    const stateSnapshot = {
      d: [...state.d],
      a: [...state.a],
      sr: state.sr,
      pc: state.pc,
      usp: state.usp,
      ssp: state.ssp,
    };
    state.halted = false;
    state.stopReason = null;
    core.run(coreMemory, state, { maxSteps: state.steps + 1 });
    const dmaStall = machine.takeCpuStallCycles();
    if (dmaStall > 0) state.cycles += dmaStall;
    const executed = state.steps - stepsBefore;
    const delta = state.cycles - cyclesBefore;

    if (state.halted) {
      if (state.stopReason === "stop") {
        if (delta > 0) {
          machine.tick(delta);
          capturePendingRamSnapshots();
        }
        stopped = true;
        state.halted = false;
        state.stopReason = null;
        if (options.maxFrames !== undefined && machine.frame >= options.maxFrames) {
          stopReason = "frame-limit";
          stopAddress = instructionAddress;
          break;
        }
        continue;
      }
      if (exceptionMode === "vector") {
        const info = resolveCompiledException(machine, state.stopReason ?? "", instructionAddress, state.pc >>> 0);
        if (info) {
          if (delta > 0) {
            machine.tick(delta);
            capturePendingRamSnapshots();
          }
          if (info.extraCycles > 0) {
            state.cycles += info.extraCycles;
            machine.tick(info.extraCycles);
            capturePendingRamSnapshots();
          }
          recordException({
            step: state.steps,
            frame: machine.frame,
            cycle: state.cycles,
            vector: info.vector,
            kind: info.kind,
            framePc: info.framePc,
            fromPc: instructionAddress,
            fromSr: state.sr & 0xffff,
          });
          deliverCpuException(machine, state, info.vector, info.framePc);
          if (options.maxFrames !== undefined && machine.frame >= options.maxFrames) {
            stopReason = "frame-limit";
            stopAddress = state.pc >>> 0;
            break;
          }
          continue;
        }
      }
      const triggerReason = state.stopReason ?? "";
      if (fallbackEnabled && isFallbackTrigger(triggerReason)) {
        // Скомпилированное ядро остановилось до побочных эффектов (delta обычно 0):
        // откатываем состояние и такты, затем исполняем инструкцию динамическим интерпретатором.
        state.steps = stepsBefore;
        state.cycles = cyclesBefore;
        state.pc = stateSnapshot.pc;
        state.sr = stateSnapshot.sr;
        state.usp = stateSnapshot.usp;
        state.ssp = stateSnapshot.ssp;
        state.d = stateSnapshot.d;
        state.a = stateSnapshot.a;
        state.halted = false;
        state.stopReason = null;
        const outcome = runFallbackStep(instructionAddress, triggerReason, true);
        if (outcome.stopped) {
          stopped = true;
          if (options.maxFrames !== undefined && machine.frame >= options.maxFrames) {
            stopReason = "frame-limit";
            stopAddress = state.pc >>> 0;
            break;
          }
          continue;
        }
        if (outcome.halt) {
          if (outcome.halt === "stop") {
            stopped = true;
            continue;
          }
          stopReason = outcome.halt;
          stopAddress = instructionAddress;
          break;
        }
        if (options.maxFrames !== undefined && machine.frame >= options.maxFrames) {
          stopReason = "frame-limit";
          stopAddress = state.pc >>> 0;
          break;
        }
        continue;
      }
      if (delta > 0) {
        machine.tick(delta);
        capturePendingRamSnapshots();
      }
      stopReason = state.stopReason ?? "halted";
      stopAddress = instructionAddress;
      break;
    }
    if (executed === 0) {
      if (delta > 0) {
        machine.tick(delta);
        capturePendingRamSnapshots();
      }
      stopReason = state.stopReason ?? "halted";
      stopAddress = instructionAddress;
      break;
    }
    if (exceptionMode === "vector" && (state.sr & 0x8000) !== 0) {
      const traceFramePc = state.pc >>> 0;
      const traceFromSr = state.sr & 0xffff;
      // Как M68kState: trace-шаг целиком стоит 34 такта (включая инструкцию и исключение).
      state.cycles = cyclesBefore + 34;
      machine.tick(34);
      capturePendingRamSnapshots();
      recordException({
        step: state.steps,
        frame: machine.frame,
        cycle: state.cycles,
        vector: 9,
        kind: "trace",
        framePc: traceFramePc,
        fromPc: instructionAddress,
        fromSr: traceFromSr,
      });
      deliverCpuException(machine, state, 9, traceFramePc);
      if (options.maxFrames !== undefined && machine.frame >= options.maxFrames) {
        stopReason = "frame-limit";
        stopAddress = state.pc >>> 0;
        break;
      }
      continue;
    }
    if (delta > 0) {
      machine.tick(delta);
      capturePendingRamSnapshots();
    }
    if (options.maxFrames !== undefined && machine.frame >= options.maxFrames) {
      stopReason = "frame-limit";
      stopAddress = state.pc >>> 0;
      break;
    }
  }

  capturePendingRamSnapshots();
  const halted = stopReason !== "step-limit" && stopReason !== "cycle-limit" && stopReason !== "frame-limit";
  const warnings = [...machine.summary().warnings];
  if (options.captureAudio === true) {
    warnings.push("Audio capture uses the deterministic sample-based YM2612/SN76489 model (approximate, not hardware-exact)");
  }
  warnings.push("HLE CPU cycles and VDP timing are approximate (deterministic estimate, not hardware-accurate)");
  if (interruptsTruncated) warnings.push(`interrupt records truncated to ${maxInterruptRecords} record(s)`);
  if (exceptionsTruncated) warnings.push(`exception records truncated to ${maxExceptionRecords} record(s)`);
  if (selfModifiedRam) {
    warnings.push("RAM code was modified at runtime; dynamic interpretation (fallback) is required for self-modifying code");
  }
  if (fallbackUsed) {
    warnings.push(
      `Fallback dynamic interpretation used for ${fallbackInstructions} instruction(s) at ${new Set(fallbackAddresses).size} address(es) (${[...fallbackReasons].sort().join(", ")})`,
    );
  }

  const fallbackReport: M68kHleFallbackReport = {
    enabled: fallbackEnabled,
    used: fallbackUsed,
    instructions: fallbackInstructions,
    reasons: [...fallbackReasons].sort(),
    triggers: Object.fromEntries([...fallbackTriggerCounts.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
    addresses: [...new Set(fallbackAddresses)].sort((a, b) => a - b),
    ranges: mergeAddressRanges(fallbackAddresses),
    selfModifiedRam,
  };

  let audio: M68kHleAudioCapture | undefined;
  if (options.captureAudio === true) {
    const capture = machine.sound.getAudioCapture();
    if (capture) {
      const bytes = pcmCaptureSha256(capture.pcm);
      audio = {
        sampleRate: capture.sampleRate,
        channels: 2,
        frames: capture.pcm.length / 2,
        bytes: bytes.length,
        sha256: sha256Hex(bytes),
        pcmBase64: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64"),
      };
    }
  }

  return {
    entryPoint,
    steps: state.steps,
    cycles: state.cycles,
    frames: machine.frame,
    halted,
    stopReason,
    stopAddress: stopAddress >>> 0,
    registers: {
      pc: state.pc >>> 0,
      sr: state.sr & 0xffff,
      usp: ((state.sr & 0x2000) !== 0 ? state.usp : state.a[7]) >>> 0,
      ssp: ((state.sr & 0x2000) !== 0 ? state.a[7] : state.ssp) >>> 0,
      d: state.d.map((value) => value >>> 0),
      a: state.a.map((value) => value >>> 0),
      flags: {
        c: (state.sr & 0x1) !== 0,
        v: (state.sr & 0x2) !== 0,
        z: (state.sr & 0x4) !== 0,
        n: (state.sr & 0x8) !== 0,
        x: (state.sr & 0x10) !== 0,
      },
    },
    interrupts,
    interruptsTruncated,
    vdpFrames: machine.capturedFrames.map((frame) => ({ ...frame })),
    machine: machine.summary(),
    warnings,
    ramSnapshots,
    exceptions,
    exceptionsTruncated,
    fallback: fallbackReport,
    ...(audio ? { audio } : {}),
  };
}
