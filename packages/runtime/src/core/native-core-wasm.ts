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
  steps: number;
  cycles: number;
  /** Этап 12.6: порог bus-refresh (GPGX: +2 такта 68k при пересечении, новый порог = cycles+128). */
  refreshCycles: number;
  halted: boolean;
  stopReason: string | null;
}

export interface NativeCoreWasmRunOptions {
  maxSteps?: number;
  maxCycles?: number;
}

export interface NativeCoreWasm {
  run(
    memory: NativeCoreWasmMemory,
    state: NativeCoreWasmState,
    options?: NativeCoreWasmRunOptions,
  ): NativeCoreWasmState;
  /**
   * Этап 12.5: текущий счётчик тактов WASM-ядра (глобальный `cycles`). Внутри `run`
   * читается из JS-импортов памяти, чтобы лениво догонять HLE-машину до текущей инструкции.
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
  const runFunction = exportsObject.run as (maxSteps: number, maxCycles: number) => number;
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

  return {
    getCycles(): number {
      return ((gCycles.value as number) ?? 0) >>> 0;
    },
    run(memory, state, options = {}): NativeCoreWasmState {
      currentMemory = memory;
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
        gSteps.value = state.steps | 0;
        gCycles.value = state.cycles | 0;
        gRefresh.value = (state.refreshCycles ?? state.cycles + 62) | 0;
        gHalted.value = state.halted ? 1 : 0;
        gStopReason.value = 0;
        runFunction(maxSteps, maxCycles);
        for (let i = 0; i < 8; i++) {
          state.d[i] = ((dGlobals[i]!.value as number) ?? 0) >>> 0;
          state.a[i] = ((aGlobals[i]!.value as number) ?? 0) >>> 0;
        }
        state.sr = ((gSr.value as number) ?? 0) & 0xffff;
        state.pc = ((gPc.value as number) ?? 0) >>> 0;
        state.usp = ((gUsp.value as number) ?? 0) >>> 0;
        state.ssp = ((gSsp.value as number) ?? 0) >>> 0;
        state.steps = ((gSteps.value as number) ?? 0) >>> 0;
        state.cycles = ((gCycles.value as number) ?? 0) >>> 0;
        state.refreshCycles = ((gRefresh.value as number) ?? 0) >>> 0;
        state.halted = (((gHalted.value as number) ?? 0) & 0xff) !== 0;
        const code = ((gStopReason.value as number) ?? 0) | 0;
        state.stopReason =
          code === 0 ? null : NATIVE_CORE_WASM_STOP_REASONS[code] ?? `unknown-${code}`;
        return state;
      } finally {
        currentMemory = null;
      }
    },
  };
}
