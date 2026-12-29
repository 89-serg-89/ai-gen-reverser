// Этап 12.4: загрузчик скомпилированного M68k WASM-ядра (`program.linked.wasm`) в браузере.
// Этап 12.5: прямые ссылки на WebAssembly.Global (без Map/строк на каждый шаг) и `getCycles()`
// для ленивой синхронизации HLE-железа при батч-исполнении. Без декодера/IR и Node-builtins.

export interface NativeCoreWasmMemory {
  read8(address: number): number;
  read16(address: number): number;
  read32(address: number): number;
  write8(address: number, value: number): void;
  write16(address: number, value: number): void;
  write32(address: number, value: number): void;
}

export interface NativeCoreWasmState {
  d: number[];
  a: number[];
  sr: number;
  pc: number;
  usp: number;
  ssp: number;
  /** Полные счётчики сессии (JS number, точно до 2^53); в WASM уходят младшие 32 бита. */
  steps: number;
  cycles: number;
  /** Этап 12.6: порог bus-refresh (GPGX: +2 такта 68k при пересечении, новый порог = cycles+128). */
  refreshCycles: number;
  halted: boolean;
  stopReason: string | null;
}

export interface NativeCoreWasmRunOptions {
  /** Абсолютный лимит шагов (сравнивается с полным `state.steps`); в WASM уходит относительный бюджет 0..2^31-1. */
  maxSteps?: number;
  /** Абсолютный лимит тактов; `0` — без лимита (в пределах вызова — бюджет 2^31-1 тактов). Остаток от `state.cycles` зажимается в 0..2^31-1. */
  maxCycles?: number;
}

export interface NativeCoreWasm {
  run(
    memory: NativeCoreWasmMemory,
    state: NativeCoreWasmState,
    options?: NativeCoreWasmRunOptions,
  ): NativeCoreWasmState;
  /**
   * Этап 12.5: текущий счётчик тактов ядра. Возвращает полное (не 32-битное) значение:
   * внутри `run` — непрерывные такты от начала исполнения (для ленивой досинхронизации
   * HLE-машины в JS-импортах памяти), вне `run` — значение последнего `run` или 0.
   */
  getCycles(): number;
}

export const NATIVE_CORE_WASM_STOP_REASONS = [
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

/**
 * Инстанцирует WASM-ядро и возвращает обёртку с тем же ABI, что у `loadM68kWasmModule`.
 * Требует только стандартный `WebAssembly` (есть в браузере и Node без Node-API).
 */
export function loadNativeCoreWasm(wasm: Uint8Array | ArrayBuffer): NativeCoreWasm {
  const bytes = wasm instanceof Uint8Array ? wasm : new Uint8Array(wasm);
  if (bytes.length === 0) throw new Error("Native core WASM bytes are empty");
  let currentMemory: NativeCoreWasmMemory | null = null;
  const module = new WebAssembly.Module(bytes as unknown as BufferSource);
  const imports = {
    env: {
      read8(address: number): number {
        if (!currentMemory) throw new Error("Native core WASM memory bus is not attached");
        return currentMemory.read8(address) & 0xff;
      },
      read16(address: number): number {
        if (!currentMemory) throw new Error("Native core WASM memory bus is not attached");
        return currentMemory.read16(address) & 0xffff;
      },
      read32(address: number): number {
        if (!currentMemory) throw new Error("Native core WASM memory bus is not attached");
        return currentMemory.read32(address) >>> 0;
      },
      write8(address: number, value: number): void {
        if (!currentMemory) throw new Error("Native core WASM memory bus is not attached");
        currentMemory.write8(address, value & 0xff);
      },
      write16(address: number, value: number): void {
        if (!currentMemory) throw new Error("Native core WASM memory bus is not attached");
        currentMemory.write16(address, value & 0xffff);
      },
      write32(address: number, value: number): void {
        if (!currentMemory) throw new Error("Native core WASM memory bus is not attached");
        currentMemory.write32(address, value >>> 0);
      },
    },
  };
  const instance = new WebAssembly.Instance(module, imports as unknown as WebAssembly.Imports);
  const exportsObject = instance.exports as unknown as Record<string, unknown>;
  const runFunction = exportsObject.run as (stepBudget: number, cycleBudget: number) => number;
  if (typeof runFunction !== "function") {
    throw new Error("Native core WASM module is missing exported 'run' function");
  }
  const getGlobal = (name: string): WebAssembly.Global => {
    const global = exportsObject[name];
    if (!(global instanceof WebAssembly.Global)) {
      throw new Error(`Native core WASM module is missing exported global '${name}'`);
    }
    return global;
  };
  const dGlobals = Array.from({ length: 8 }, (_, index) => getGlobal(`d${index}`));
  const aGlobals = Array.from({ length: 8 }, (_, index) => getGlobal(`a${index}`));
  const gSr = getGlobal("sr");
  const gPc = getGlobal("pc");
  const gUsp = getGlobal("usp");
  const gSsp = getGlobal("ssp");
  const gSteps = getGlobal("steps");
  const gCycles = getGlobal("cycles");
  const gRefresh = getGlobal("refreshCycles");
  const gHalted = getGlobal("halted");
  const gStopReason = getGlobal("stopReason");

  const readLow = (global: WebAssembly.Global): number => ((global.value as number) ?? 0) >>> 0;
  // Полные (64-битные в JS) счётчики сессии; WASM хранит младшие 32 бита. За один
  // вызов run счётчики пересекают не более одной границы 2^32 (сравнения в ядре —
  // в окне 2^31), поэтому дельта младших 32 бит восстанавливает полное значение.
  let currentCycles = 0;
  let runBaseCycles = 0;
  let inRun = false;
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
    getCycles(): number {
      if (inRun) {
        const low = ((gCycles.value as number) ?? 0) >>> 0;
        return runBaseCycles + ((low - (runBaseCycles >>> 0)) >>> 0);
      }
      return currentCycles;
    },
    run(memory, state, options = {}): NativeCoreWasmState {
      currentMemory = memory;
      inRun = true;
      const baseSteps = state.steps;
      const baseCycles = state.cycles;
      const baseRefresh = state.refreshCycles ?? state.cycles + 62;
      runBaseCycles = baseCycles;
      try {
        const maxSteps = options.maxSteps ?? 1_000_000;
        const maxCycles = options.maxCycles ?? 0;
        for (let i = 0; i < 8; i++) {
          dGlobals[i]!.value = (state.d[i] ?? 0) | 0;
          aGlobals[i]!.value = (state.a[i] ?? 0) | 0;
        }
        gSr.value = state.sr & 0xffff;
        gPc.value = state.pc | 0;
        gUsp.value = state.usp | 0;
        gSsp.value = state.ssp | 0;
        gSteps.value = baseSteps | 0;
        gCycles.value = baseCycles | 0;
        gRefresh.value = baseRefresh | 0;
        gHalted.value = state.halted ? 1 : 0;
        gStopReason.value = 0;
        runFunction(toStepBudget(maxSteps, baseSteps), toCycleBudget(maxCycles, baseCycles));
        for (let i = 0; i < 8; i++) {
          state.d[i] = ((dGlobals[i]!.value as number) ?? 0) >>> 0;
          state.a[i] = ((aGlobals[i]!.value as number) ?? 0) >>> 0;
        }
        state.sr = ((gSr.value as number) ?? 0) & 0xffff;
        state.pc = ((gPc.value as number) ?? 0) >>> 0;
        state.usp = ((gUsp.value as number) ?? 0) >>> 0;
        state.ssp = ((gSsp.value as number) ?? 0) >>> 0;
        state.steps = baseSteps + ((readLow(gSteps) - (baseSteps >>> 0)) >>> 0);
        state.cycles = baseCycles + ((readLow(gCycles) - (baseCycles >>> 0)) >>> 0);
        state.refreshCycles =
          baseRefresh + ((readLow(gRefresh) - (baseRefresh >>> 0)) >>> 0);
        currentCycles = state.cycles;
        state.halted = (((gHalted.value as number) ?? 0) & 0xff) !== 0;
        const code = ((gStopReason.value as number) ?? 0) | 0;
        state.stopReason =
          code === 0 ? null : NATIVE_CORE_WASM_STOP_REASONS[code] ?? `unknown-${code}`;
        return state;
      } finally {
        inRun = false;
        currentMemory = null;
      }
    },
  };
}
