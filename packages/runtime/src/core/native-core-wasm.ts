// Этап 12.4: загрузчик скомпилированного M68k WASM-ядра (`program.linked.wasm`) в браузере.
// Это тонкий ABI-адаптер (globals/imports `env.*`), без декодера/IR и без Node-builtins.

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
}

const GLOBAL_NAMES = [
  "d0",
  "d1",
  "d2",
  "d3",
  "d4",
  "d5",
  "d6",
  "d7",
  "a0",
  "a1",
  "a2",
  "a3",
  "a4",
  "a5",
  "a6",
  "a7",
  "sr",
  "pc",
  "usp",
  "ssp",
  "steps",
  "cycles",
  "halted",
  "stopReason",
] as const;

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
  const globals = new Map<string, WebAssembly.Global>();
  for (const name of GLOBAL_NAMES) {
    const global = exportsObject[name];
    if (!(global instanceof WebAssembly.Global)) {
      throw new Error(`Native core WASM module is missing exported global '${name}'`);
    }
    globals.set(name, global);
  }
  const getGlobal = (name: string): number => ((globals.get(name)?.value as number) ?? 0) >>> 0;
  const setGlobal = (name: string, value: number): void => {
    const global = globals.get(name);
    if (!global) throw new Error(`Native core WASM module is missing global '${name}'`);
    global.value = value | 0;
  };

  return {
    run(memory, state, options = {}): NativeCoreWasmState {
      currentMemory = memory;
      try {
        const maxSteps = options.maxSteps ?? 1_000_000;
        const maxCycles = options.maxCycles ?? 0;
        for (let i = 0; i < 8; i++) {
          setGlobal(`d${i}`, state.d[i] ?? 0);
          setGlobal(`a${i}`, state.a[i] ?? 0);
        }
        setGlobal("sr", state.sr & 0xffff);
        setGlobal("pc", state.pc);
        setGlobal("usp", state.usp);
        setGlobal("ssp", state.ssp);
        setGlobal("steps", state.steps);
        setGlobal("cycles", state.cycles);
        setGlobal("halted", state.halted ? 1 : 0);
        setGlobal("stopReason", 0);
        runFunction(maxSteps, maxCycles);
        for (let i = 0; i < 8; i++) {
          state.d[i] = getGlobal(`d${i}`);
          state.a[i] = getGlobal(`a${i}`);
        }
        state.sr = getGlobal("sr") & 0xffff;
        state.pc = getGlobal("pc");
        state.usp = getGlobal("usp");
        state.ssp = getGlobal("ssp");
        state.steps = getGlobal("steps");
        state.cycles = getGlobal("cycles");
        state.halted = getGlobal("halted") !== 0;
        const code = getGlobal("stopReason");
        state.stopReason =
          code === 0 ? null : NATIVE_CORE_WASM_STOP_REASONS[code] ?? `unknown-${code}`;
        return state;
      } finally {
        currentMemory = null;
      }
    },
  };
}
