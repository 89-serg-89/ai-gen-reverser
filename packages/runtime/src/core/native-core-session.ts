// Этап 12.4: браузерная сессия точной копии — исполняет скомпилированное WASM-ядро (exact-core)
// поверх браузерной HLE-системы Genesis (VDP/звук/ввод/SRAM/регионы) кадр за кадром.
// Без Node-builtins, DOM и M68k-интерпретатора: нестатические случаи честно рапортуются halt-причиной.

import {
  GenesisHleSystem,
  HLE_INTERRUPT_VECTOR_BASE,
  hleInterruptCycles,
  type GenesisHleOptions,
  type HleInputFrame,
  type HleInterruptDelivery,
  type HleMachineSummary,
  type HleTimerSpec,
} from "./hle-genesis.js";
import {
  GENESIS_NTSC_RESET_CYCLES,
  GENESIS_NTSC_RESET_REFRESH_CYCLES,
  GENESIS_PAL_RESET_CYCLES,
  GENESIS_PAL_RESET_REFRESH_CYCLES,
} from "./genesis-region.js";
import { renderVdpFrame, type VdpRenderedFrame } from "./vdp.js";
import type { GenesisControllerType } from "./genesis-controller.js";
import type {
  NativeCoreWasm,
  NativeCoreWasmMemory,
  NativeCoreWasmState,
} from "./native-core-wasm.js";

const WORK_RAM_START = 0xff0000;
const WORK_RAM_END = 0xffffff;

export type NativeCoreExceptionMode = "halt" | "vector";

export interface NativeCoreSessionOptions {
  region?: GenesisHleOptions["region"];
  cyclesPerFrame?: number;
  /** Точка входа (по умолчанию reset PC из вектора 0x4 ROM). */
  entryPoint?: number;
  /** Тип геймпада 1 (3/6 кнопок, TH-протокол). */
  controller?: GenesisControllerType;
  /** Начальная маска ввода (12 бит InputState). */
  initialInputMask?: number;
  audioSampleRate?: number;
  /** Захватывать PCM звукового железа (нужно для воспроизведения/отладки). */
  captureAudio?: boolean;
  /** Ограничение числа исполненных кадров (maxFrames из сцены). */
  maxFrames?: number;
  /** Предохранитель шагов на один кадр (по умолчанию 2 000 000). */
  maxStepsPerFrame?: number;
  exceptionMode?: NativeCoreExceptionMode;
  maxInterruptRecords?: number;
  maxExceptionRecords?: number;
  timers?: HleTimerSpec[];
  /**
   * Этап 13.2: замещающие палитровые линии (bindings `palette:vdp` -> palette) для
   * рендера VDP-кадра. Применяются только при растеризации; CRAM/состояние/логика не меняются.
   */
  paletteOverride?: ReadonlyArray<ReadonlyArray<string>>;
}

export interface NativeCoreExceptionRecord {
  step: number;
  frame: number;
  cycle: number;
  vector: number;
  kind: string;
  framePc: number;
  fromPc: number;
  fromSr: number;
}

export interface NativeCoreFrameResult {
  frame: number;
  rendered: VdpRenderedFrame;
  halted: boolean;
  stopReason: string;
  steps: number;
  cycles: number;
  interrupts: HleInterruptDelivery[];
  exceptions: NativeCoreExceptionRecord[];
}

function readRomVector32(rom: Uint8Array, offset: number): number | null {
  if (offset + 3 >= rom.length) return null;
  return (
    ((((rom[offset] ?? 0) << 24) |
      ((rom[offset + 1] ?? 0) << 16) |
      ((rom[offset + 2] ?? 0) << 8) |
      (rom[offset + 3] ?? 0)) >>>
      0)
  );
}

function resolveCompiledException(
  machine: GenesisHleSystem,
  stopReason: string,
  stopAddress: number,
  nextPc: number,
): { vector: number; kind: string; framePc: number; extraCycles: number } | null {
  switch (stopReason) {
    case "trap": {
      const opcode = machine.read16(stopAddress) & 0xffff;
      if (opcode === 0x4e76) {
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
      return { vector: 5, kind: "division-by-zero", framePc: nextPc >>> 0, extraCycles: 30 };
    default:
      return null;
  }
}

function deliverInterrupt(
  machine: GenesisHleSystem,
  state: NativeCoreWasmState,
  level: number,
): void {
  const oldSr = state.sr & 0xffff;
  const oldPc = state.pc >>> 0;
  machine.acknowledgeInterrupt(level);
  if ((oldSr & 0x2000) === 0) {
    state.usp = state.a[7] ?? 0;
    state.a[7] = state.ssp >>> 0;
  }
  const sp = ((state.a[7] ?? 0) - 6) >>> 0;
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

function parsePaletteOverrideLines(lines: ReadonlyArray<ReadonlyArray<string>>): number[][] {
  if (!Array.isArray(lines) || lines.length === 0 || lines.length > 4) {
    throw new Error("paletteOverride must contain 1..4 palette lines");
  }
  return lines.map((line, lineIndex) => {
    if (!Array.isArray(line) || line.length === 0 || line.length > 16) {
      throw new Error(`paletteOverride line ${lineIndex} must contain 1..16 colors`);
    }
    return line.map((hex, colorIndex) => {
      const match = /^#([0-9a-fA-F]{2})([0-9a-fA-F]{2})([0-9a-fA-F]{2})$/.exec(hex);
      if (!match) {
        throw new Error(`paletteOverride line ${lineIndex} color ${colorIndex} must be #RRGGBB`);
      }
      const r = Number.parseInt(match[1]!, 16) >> 5;
      const g = Number.parseInt(match[2]!, 16) >> 5;
      const b = Number.parseInt(match[3]!, 16) >> 5;
      // CRAM: BBBGGGRRR (9 бит).
      return (b << 6) | (g << 3) | r;
    });
  });
}

function deliverCpuException(
  machine: GenesisHleSystem,
  state: NativeCoreWasmState,
  vector: number,
  framePc: number,
): void {
  const oldSr = state.sr & 0xffff;
  if ((oldSr & 0x2000) === 0) {
    state.usp = state.a[7] ?? 0;
    state.a[7] = state.ssp >>> 0;
  }
  const sp = ((state.a[7] ?? 0) - 6) >>> 0;
  machine.write16(sp, oldSr);
  machine.write32((sp + 2) >>> 0, framePc >>> 0);
  state.a[7] = sp;
  state.ssp = sp;
  state.sr = ((oldSr | 0x2000) & ~0x8000) & 0xffff;
  state.pc = machine.read32(((vector & 0xff) << 2) & 0xffffff) >>> 0;
  state.halted = false;
  state.stopReason = null;
}

/**
 * Сессия точной копии: один вызов `runFrame` продвигает HLE-систему ровно на один кадр
 * (до следующей границы `cyclesPerFrame`) и рендерит VDP-кадр. Ввод задаётся живой маской
 * `InputState` (12 бит) на каждый кадр; STOP ждёт прерывания/границы кадра.
 */
export class NativeCoreSession {
  readonly rom: Uint8Array;
  readonly core: NativeCoreWasm;
  readonly machine: GenesisHleSystem;
  readonly entryPoint: number;
  readonly controller: GenesisControllerType;
  readonly maxFrames: number | undefined;
  readonly maxStepsPerFrame: number;
  readonly exceptionMode: NativeCoreExceptionMode;

  private readonly inputFrames: HleInputFrame[];
  private readonly state: NativeCoreWasmState;
  private readonly maxInterruptRecords: number;
  private readonly maxExceptionRecords: number;
  private readonly coreMemory: NativeCoreWasmMemory;
  private readonly interrupts: HleInterruptDelivery[] = [];
  private readonly exceptions: NativeCoreExceptionRecord[] = [];
  private stopped = false;
  private halted = false;
  private haltReason = "running";
  private lastInputMask = 0;
  private lastRendered: VdpRenderedFrame | null = null;
  private readonly paletteOverride: number[][] | undefined;

  constructor(rom: Uint8Array, core: NativeCoreWasm, options: NativeCoreSessionOptions = {}) {
    if (!(rom instanceof Uint8Array)) throw new Error("Native core session rom must be a Uint8Array");
    if (!core || typeof core.run !== "function") {
      throw new Error("Native core session requires a core with run(memory, state, options)");
    }
    if (options.maxFrames !== undefined && (!Number.isInteger(options.maxFrames) || options.maxFrames < 1)) {
      throw new Error("maxFrames must be a positive integer");
    }
    const maxStepsPerFrame = options.maxStepsPerFrame ?? 2_000_000;
    if (!Number.isInteger(maxStepsPerFrame) || maxStepsPerFrame < 1) {
      throw new Error("maxStepsPerFrame must be a positive integer");
    }
    const maxInterruptRecords = options.maxInterruptRecords ?? 1000;
    if (!Number.isInteger(maxInterruptRecords) || maxInterruptRecords < 0 || maxInterruptRecords > 100000) {
      throw new Error("maxInterruptRecords must be an integer in 0..100000");
    }
    const maxExceptionRecords = options.maxExceptionRecords ?? 1000;
    if (!Number.isInteger(maxExceptionRecords) || maxExceptionRecords < 0 || maxExceptionRecords > 100000) {
      throw new Error("maxExceptionRecords must be an integer in 0..100000");
    }
    const exceptionMode = options.exceptionMode ?? "halt";
    if (exceptionMode !== "halt" && exceptionMode !== "vector") {
      throw new Error("exceptionMode must be 'halt' or 'vector'");
    }
    const controller = options.controller ?? "3-button";
    if (controller !== "3-button" && controller !== "6-button") {
      throw new Error("controller must be '3-button' or '6-button'");
    }
    const initialInputRaw = options.initialInputMask ?? 0;
    if (!Number.isInteger(initialInputRaw) || initialInputRaw < 0 || initialInputRaw > 0x0fff) {
      throw new Error("initialInputMask must be an integer in 0..0x0fff");
    }
    const initialInput = initialInputRaw;

    this.rom = rom;
    this.core = core;
    this.controller = controller;
    this.maxFrames = options.maxFrames;
    this.maxStepsPerFrame = maxStepsPerFrame;
    this.exceptionMode = exceptionMode;
    this.maxInterruptRecords = maxInterruptRecords;
    this.maxExceptionRecords = maxExceptionRecords;
    this.lastInputMask = initialInput;
    this.paletteOverride =
      options.paletteOverride === undefined
        ? undefined
        : parsePaletteOverrideLines(options.paletteOverride);

    this.inputFrames = [];
    this.inputFrames[0] = {
      controller1: { inputMask: initialInput, type: controller },
    };
    this.machine = new GenesisHleSystem(rom, {
      ...(options.region !== undefined ? { region: options.region } : {}),
      ...(options.cyclesPerFrame !== undefined ? { cyclesPerFrame: options.cyclesPerFrame } : {}),
      ...(options.audioSampleRate !== undefined ? { audioSampleRate: options.audioSampleRate } : {}),
      captureAudio: options.captureAudio === true,
      inputFrames: this.inputFrames,
    });
    for (const timer of options.timers ?? []) this.machine.scheduleTimer(timer);

    const vectorSsp = readRomVector32(rom, 0);
    const vectorPc = readRomVector32(rom, 4);
    const entryPoint = (options.entryPoint !== undefined ? options.entryPoint : (vectorPc ?? 0)) >>> 0;
    if (!Number.isInteger(entryPoint) || entryPoint < 0 || entryPoint > 0xffffff) {
      throw new Error("entryPoint must be a 24-bit address");
    }
    if ((entryPoint & 1) !== 0) throw new Error("entryPoint must be even");
    const initialSsp =
      vectorSsp !== null && vectorSsp >= WORK_RAM_START && vectorSsp <= WORK_RAM_END
        ? vectorSsp
        : 0x00fffffc;
    this.entryPoint = entryPoint;
    // Этап 12.6: GPGX стартует CPU не с нуля кадра 0, а со сдвигом gen_reset (+40 тактов reset).
    const gpgxResetTiming =
      options.cyclesPerFrame === undefined &&
      options.entryPoint === undefined &&
      (options.timers === undefined || options.timers.length === 0);
    const resetRegion = options.region ?? "ntsc";
    this.state = {
      d: [0, 0, 0, 0, 0, 0, 0, 0],
      a: [0, 0, 0, 0, 0, 0, 0, initialSsp >>> 0],
      sr: 0x2700,
      pc: entryPoint,
      usp: 0,
      ssp: initialSsp >>> 0,
      steps: 0,
      cycles: gpgxResetTiming
        ? resetRegion === "pal"
          ? GENESIS_PAL_RESET_CYCLES
          : GENESIS_NTSC_RESET_CYCLES
        : 0,
      refreshCycles: gpgxResetTiming
        ? resetRegion === "pal"
          ? GENESIS_PAL_RESET_REFRESH_CYCLES
          : GENESIS_NTSC_RESET_REFRESH_CYCLES
        : 62,
      halted: false,
      stopReason: null,
    };
    this.coreMemory = {
      read8: (address) => {
        this.syncMachineTo(this.currentCycles());
        return this.machine.read8(address);
      },
      read16: (address) => {
        this.syncMachineTo(this.currentCycles());
        return this.machine.read16(address);
      },
      read32: (address) => {
        this.syncMachineTo(this.currentCycles());
        return this.machine.read32(address);
      },
      write8: (address, value) => {
        this.syncMachineTo(this.currentCycles());
        this.machine.write8(address, value);
      },
      write16: (address, value) => {
        this.syncMachineTo(this.currentCycles());
        this.machine.write16(address, value);
      },
      write32: (address, value) => {
        this.syncMachineTo(this.currentCycles());
        this.machine.write32(address, value);
      },
    };
  }

  /** Этап 12.5: такты, уже исполненные WASM-ядром в текущем батче/шаге. */
  private currentCycles(): number {
    return typeof this.core.getCycles === "function"
      ? this.core.getCycles()
      : this.state.cycles;
  }

  /**
   * Этап 12.5: ленивая досинхронизация HLE-железа до указанного такта. При батч-исполнении
   * машина продвигается перед каждым обращением к памяти и в конце батча; суммарно это те же
   * тики, что и при пошаговом исполнении (VDP/таймеры/звук аддитивны).
   */
  private syncMachineTo(cycles: number): void {
    const delta = cycles - this.machine.cycles;
    if (delta > 0) this.machine.tick(delta);
  }

  get frame(): number {
    return this.machine.frame;
  }

  get steps(): number {
    return this.state.steps;
  }

  get cycles(): number {
    return this.state.cycles;
  }

  get isHalted(): boolean {
    return this.halted;
  }

  get stopReason(): string {
    return this.haltReason;
  }

  get registers(): { pc: number; sr: number } {
    return { pc: this.state.pc >>> 0, sr: this.state.sr & 0xffff };
  }

  /** Состояние для отладочного API/статуса. */
  stateSnapshot(): {
    frame: number;
    steps: number;
    cycles: number;
    halted: boolean;
    stopReason: string;
    pc: number;
    sr: number;
  } {
    return {
      frame: this.machine.frame,
      steps: this.state.steps,
      cycles: this.state.cycles,
      halted: this.halted,
      stopReason: this.haltReason,
      pc: this.state.pc >>> 0,
      sr: this.state.sr & 0xffff,
    };
  }

  /** Захваченный PCM (Int16 stereo) с прошлого вызова; сбрасывает счётчик захвата. */
  takeCapturedAudio(): Int16Array {
    const audio = this.machine.sound.audio;
    if (!audio.captureAudio) return new Int16Array(0);
    const pcm = audio.getCapturedPcm();
    audio.resetCapture();
    return pcm;
  }

  private applyInput(inputMask: number): void {
    const mask = inputMask & 0x0fff;
    this.lastInputMask = mask;
    this.machine.setFrameInput(this.machine.frame, {
      controller1: { inputMask: mask, type: this.controller },
    });
  }

  private recordInterrupt(record: HleInterruptDelivery): void {
    if (this.interrupts.length < this.maxInterruptRecords) this.interrupts.push(record);
  }

  private recordException(record: NativeCoreExceptionRecord): void {
    if (this.exceptions.length < this.maxExceptionRecords) this.exceptions.push(record);
  }

  private renderCurrentFrame(width?: number, height?: number): VdpRenderedFrame {
    this.lastRendered = renderVdpFrame(this.machine.vdp, undefined, {
      width: width ?? this.machine.vdp.outputWidth,
      height: height ?? this.machine.vdp.outputHeight,
      colorSpace: "rgb565",
      ...(this.paletteOverride !== undefined ? { paletteOverride: this.paletteOverride } : {}),
    });
    return this.lastRendered;
  }

  /**
   * Исполняет ровно один кадр сессии (до следующей границы кадра HLE). Возвращает
   * отрендеренный VDP-кадр и итоговое состояние; при остановке ядра `halted=true`.
   */
  runFrame(inputMask?: number): NativeCoreFrameResult {
    if (this.maxFrames !== undefined && this.machine.frame >= this.maxFrames) {
      this.halted = true;
      this.haltReason = "frame-limit";
      return {
        frame: this.machine.frame,
        rendered: this.lastRendered ?? this.renderCurrentFrame(),
        halted: true,
        stopReason: this.haltReason,
        steps: this.state.steps,
        cycles: this.state.cycles,
        interrupts: this.interrupts.slice(),
        exceptions: this.exceptions.slice(),
      };
    }
    if (this.halted) {
      return {
        frame: this.machine.frame,
        rendered: this.lastRendered ?? this.renderCurrentFrame(),
        halted: true,
        stopReason: this.haltReason,
        steps: this.state.steps,
        cycles: this.state.cycles,
        interrupts: this.interrupts.slice(),
        exceptions: this.exceptions.slice(),
      };
    }
    this.applyInput(inputMask ?? this.lastInputMask);
    this.syncMachineTo(this.state.cycles);
    const frameOutputWidth = this.machine.vdp.outputWidth;
    const frameOutputHeight = this.machine.vdp.outputHeight;
    const targetFrame = this.machine.frame + 1;
    const state = this.state;
    const machine = this.machine;
    let stepsThisFrame = 0;

    while (machine.frame < targetFrame) {
      if (stepsThisFrame >= this.maxStepsPerFrame) {
        this.halted = true;
        this.haltReason = "step-limit";
        break;
      }
      this.syncMachineTo(state.cycles);
      const accepted = machine.acceptedInterruptLevel(state.sr);
      if (accepted > 0) {
        if (((state.a[7] ?? 0) & 1) !== 0) {
          this.halted = true;
          this.haltReason = "address-error";
          break;
        }
        if (state.cycles > 0xffffffff - 60) {
          this.halted = true;
          this.haltReason = "cycle-overflow";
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
        this.recordInterrupt(record);
        deliverInterrupt(machine, state, accepted);
        this.stopped = false;
        stepsThisFrame++;
        continue;
      }

      if (this.stopped) {
        if (!machine.hasPossibleInterrupt(state.sr)) {
          this.halted = true;
          this.haltReason = "stop";
          break;
        }
        let delta = machine.cyclesUntilNextFrame();
        const nextTimer = machine.timers.nextEventIn();
        if (nextTimer !== null && nextTimer < delta) delta = nextTimer;
        const lineWait = Math.max(1, machine.vdp.cyclesPerLine);
        if (lineWait < delta) delta = lineWait;
        if (!Number.isInteger(delta) || delta < 1) delta = 1;
        if (state.cycles > 0xffffffff - delta) {
          this.halted = true;
          this.haltReason = "cycle-overflow";
          break;
        }
        state.cycles += delta;
        state.steps++;
        machine.tick(delta);
        stepsThisFrame++;
        continue;
      }

      const instructionAddress = state.pc >>> 0;
      const cyclesBefore = state.cycles;
      const stepsBefore = state.steps;
      state.halted = false;
      state.stopReason = null;

      // Этап 12.5: батч-исполнение compiled-ядра (halt-режим). Батч ограничен ближайшей
      // границей события VDP/таймера/кадра, а HLE-машина лениво догоняется до тактов WASM
      // в JS-импортах памяти и в конце батча. Это сохраняет пошаговую семантику прерываний.
      const canBatch =
        this.exceptionMode === "halt" && typeof this.core.getCycles === "function";
      if (canBatch && machine.pendingInterruptLevel() === 0) {
        const remainingSteps = this.maxStepsPerFrame - stepsThisFrame;
        let budget = machine.vdp.cyclesUntilNextLineBoundary();
        const nextTimer = machine.timers.nextEventIn();
        if (nextTimer !== null && nextTimer < budget) budget = nextTimer;
        const nextFrame = machine.cyclesUntilNextFrame();
        if (nextFrame < budget) budget = nextFrame;
        if (!Number.isInteger(budget) || budget < 1) budget = 1;
        if (state.cycles + budget >= 0xffffffff) {
          this.halted = true;
          this.haltReason = "cycle-overflow";
          break;
        }
        this.syncMachineTo(state.cycles);
        this.core.run(this.coreMemory, state, {
          maxSteps: state.steps + remainingSteps,
          maxCycles: state.cycles + budget,
        });
        const batchDmaStall = machine.takeCpuStallCycles();
        if (batchDmaStall > 0) state.cycles += batchDmaStall;
        if (state.cycles < cyclesBefore) {
          this.halted = true;
          this.haltReason = "cycle-overflow";
          break;
        }
        this.syncMachineTo(state.cycles);
        const executedBatch = state.steps - stepsBefore;
        stepsThisFrame += executedBatch > 0 ? executedBatch : 1;
        if (state.halted) {
          if (state.stopReason === "stop") {
            this.stopped = true;
            state.halted = false;
            state.stopReason = null;
            continue;
          }
          this.halted = true;
          this.haltReason = state.stopReason ?? "halted";
          break;
        }
        if (executedBatch === 0) {
          this.halted = true;
          this.haltReason = state.stopReason ?? "halted";
          break;
        }
        continue;
      }

      this.core.run(this.coreMemory, state, { maxSteps: state.steps + 1 });
      const dmaStall = machine.takeCpuStallCycles();
      if (dmaStall > 0) {
        if (state.cycles > 0xffffffff - dmaStall) {
          this.halted = true;
          this.haltReason = "cycle-overflow";
          break;
        }
        state.cycles += dmaStall;
      }
      if (state.cycles < cyclesBefore) {
        this.halted = true;
        this.haltReason = "cycle-overflow";
        break;
      }
      const executed = state.steps - stepsBefore;
      const delta = state.cycles - cyclesBefore;
      stepsThisFrame++;

      if (state.halted) {
        if (state.stopReason === "stop") {
          this.syncMachineTo(state.cycles);
          this.stopped = true;
          state.halted = false;
          state.stopReason = null;
          continue;
        }
        if (this.exceptionMode === "vector") {
          const info = resolveCompiledException(
            machine,
            state.stopReason ?? "",
            instructionAddress,
            state.pc >>> 0,
          );
          if (info) {
            this.syncMachineTo(state.cycles);
            if (info.extraCycles > 0) {
              if (state.cycles > 0xffffffff - info.extraCycles) {
                this.halted = true;
                this.haltReason = "cycle-overflow";
                break;
              }
              state.cycles += info.extraCycles;
              this.syncMachineTo(state.cycles);
            }
            this.recordException({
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
            stepsThisFrame++;
            continue;
          }
        }
        this.syncMachineTo(state.cycles);
        this.halted = true;
        this.haltReason = state.stopReason ?? "halted";
        break;
      }
      if (executed === 0) {
        this.syncMachineTo(state.cycles);
        this.halted = true;
        this.haltReason = state.stopReason ?? "halted";
        break;
      }
      if (this.exceptionMode === "vector" && (state.sr & 0x8000) !== 0) {
        const traceFramePc = state.pc >>> 0;
        const traceFromSr = state.sr & 0xffff;
        if (cyclesBefore > 0xffffffff - 34) {
          this.halted = true;
          this.haltReason = "cycle-overflow";
          break;
        }
        state.cycles = cyclesBefore + 34;
        this.syncMachineTo(state.cycles);
        this.recordException({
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
        stepsThisFrame++;
        continue;
      }
      if (delta > 0) this.syncMachineTo(state.cycles);
    }

    const rendered = this.renderCurrentFrame(frameOutputWidth, frameOutputHeight);
    return {
      frame: machine.frame,
      rendered,
      halted: this.halted,
      stopReason: this.haltReason,
      steps: state.steps,
      cycles: state.cycles,
      interrupts: this.interrupts.slice(),
      exceptions: this.exceptions.slice(),
    };
  }
}
