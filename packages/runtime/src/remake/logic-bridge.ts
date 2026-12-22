// Этап 7.6: мост между игровым циклом и извлечённой исполняемой логикой (7.5).
// На каждом кадре уровня передаёт состояние ввода в entry point 'input' (если он есть в программе).

import type { GameplayEntryPoint } from "@ai-gen-reverser/contracts/gameplay.js";
import type { RemakeLogicCallResult, RemakeLogicRuntime } from "../core/remake-logic.js";

export interface GameLogicBridgeOptions {
  maxSteps?: number;
  controllerIndex?: 0 | 1 | 2;
}

export interface GameLogicBridgeState {
  calls: number;
  lastStopReason: string | null;
  lastSteps: number;
  lastCycles: number;
  warnings: string[];
  inputEntry: string | null;
}

/** Связывает GameRuntime/кадр с RemakeLogicRuntime через entryPoints из gameplay.json. */
export class GameLogicBridge {
  readonly logic: RemakeLogicRuntime;
  readonly entryPoints: GameplayEntryPoint[];
  readonly maxSteps: number;
  readonly controllerIndex: 0 | 1 | 2;
  private calls = 0;
  private lastResult: RemakeLogicCallResult | null = null;
  private warningSet = new Set<string>();
  private readonly inputEntry: string | null;

  constructor(
    logic: RemakeLogicRuntime,
    entryPoints: readonly GameplayEntryPoint[],
    options: GameLogicBridgeOptions = {},
  ) {
    this.logic = logic;
    this.entryPoints = entryPoints.map((entry) => ({ ...entry }));
    this.maxSteps = Math.max(1, Math.floor(options.maxSteps ?? 4000));
    this.controllerIndex = options.controllerIndex ?? 0;
    const input = this.entryPoints.find((entry) => entry.name === "input");
    if (input?.function !== undefined && logic.findFunction(input.function)) {
      this.inputEntry = input.function;
    } else {
      this.inputEntry = null;
    }
  }

  hasInputEntry(): boolean {
    return this.inputEntry !== null;
  }

  /** Передаёт маску ввода (0..255) в контроллер и вызывает input-функцию; возвращает null, если её нет. */
  applyInput(inputMask: number): RemakeLogicCallResult | null {
    if (!this.inputEntry) return null;
    this.logic.memory.setController(this.controllerIndex, inputMask & 0xff);
    return this.callEntryFunction(this.inputEntry);
  }

  callEntryFunction(functionKey: string): RemakeLogicCallResult | null {
    if (!this.logic.findFunction(functionKey)) return null;
    const result = this.logic.callFunction(functionKey, { maxSteps: this.maxSteps });
    this.calls++;
    this.lastResult = result;
    for (const warning of result.warnings) this.warningSet.add(warning);
    return result;
  }

  state(): GameLogicBridgeState {
    return {
      calls: this.calls,
      lastStopReason: this.lastResult?.stopReason ?? null,
      lastSteps: this.lastResult?.steps ?? 0,
      lastCycles: this.lastResult?.cycles ?? 0,
      warnings: [...this.warningSet],
      inputEntry: this.inputEntry,
    };
  }
}
