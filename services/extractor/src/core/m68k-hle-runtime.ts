// Этап 11.3: исполнитель рекомпилированного M68k-ядра (TS или WASM) поверх
// HLE-системы Genesis с доставкой прерываний, STOP/пробуждением и покадровой синхронизацией.
// Модуль детерминирован и браузерно-безопасен (без Node-builtins).

import {
  GenesisHleSystem,
  HLE_INTERRUPT_CYCLES,
  HLE_INTERRUPT_VECTOR_BASE,
  type GenesisHleOptions,
  type HleInterruptDelivery,
  type HleMachineSummary,
  type HleRenderedFrame,
  type HleTimerSpec,
} from "./hle-genesis.js";

const WORK_RAM_START = 0xff0000;
const WORK_RAM_END = 0xffffff;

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
  state.cycles += HLE_INTERRUPT_CYCLES;
  machine.tick(HLE_INTERRUPT_CYCLES);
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

  const machine = new GenesisHleSystem(rom, options);
  for (const timer of options.timers ?? []) machine.scheduleTimer(timer);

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
    halted: false,
    stopReason: null,
  };
  state.a[7] = initialSsp >>> 0;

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

  const interrupts: HleInterruptDelivery[] = [];
  let interruptsTruncated = false;
  let stopReason = "step-limit";
  let stopAddress = state.pc >>> 0;
  let stopped = false;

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
      if (options.maxFrames !== undefined && machine.frame >= options.maxFrames) {
        stopReason = "frame-limit";
        stopAddress = state.pc >>> 0;
        break;
      }
      continue;
    }

    const cyclesBefore = state.cycles;
    const stepsBefore = state.steps;
    const instructionAddress = state.pc >>> 0;
    state.halted = false;
    state.stopReason = null;
    core.run(machine, state, { maxSteps: state.steps + 1 });
    const executed = state.steps - stepsBefore;
    const delta = state.cycles - cyclesBefore;
    if (delta > 0) machine.tick(delta);

    if (state.halted) {
      if (state.stopReason === "stop") {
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
      stopReason = state.stopReason ?? "halted";
      stopAddress = instructionAddress;
      break;
    }
    if (executed === 0) {
      stopReason = state.stopReason ?? "halted";
      stopAddress = instructionAddress;
      break;
    }
    if (options.maxFrames !== undefined && machine.frame >= options.maxFrames) {
      stopReason = "frame-limit";
      stopAddress = state.pc >>> 0;
      break;
    }
  }

  const halted = stopReason !== "step-limit" && stopReason !== "cycle-limit" && stopReason !== "frame-limit";
  const warnings = [...machine.summary().warnings];
  if (options.captureAudio === true) {
    warnings.push("Audio capture uses the deterministic sample-based YM2612/SN76489 model (approximate, not hardware-exact)");
  }
  warnings.push("HLE CPU cycles and VDP timing are approximate (deterministic estimate, not hardware-accurate)");
  if (interruptsTruncated) warnings.push(`interrupt records truncated to ${maxInterruptRecords} record(s)`);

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
  };
}
