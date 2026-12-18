import * as fs from "fs";
import * as path from "path";
import { Tool, ToolResult } from "../types/index.js";
import { messageBus } from "../core/message-bus.js";
import { parseAddress } from "../core/gfx.js";
import {
  runM68kEmulator,
  type EmulatorInitialMemoryWrite,
  type EmulatorRegisterName,
  type EmulatorSize,
  type M68kStopReason,
} from "../core/m68k-emulator.js";
import { resolveExistingInsideWorkspace, resolveExtractedOutputPath } from "./path-guard.js";

export const DEFAULT_EMULATOR_STEPS = 1000;
export const MAX_EMULATOR_STEPS = 100000;
export const MAX_EMULATOR_CYCLES = 10000000;
export const DEFAULT_EMULATOR_TRACE_LIMIT = 20;
export const MAX_EMULATOR_TRACE_LIMIT = 200;
export const MAX_RECORDED_WRITES_LIMIT = 1000;

const REGISTER_NAMES: EmulatorRegisterName[] = [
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
  "usp",
];

function hex(value: number, width = 6): string {
  return `0x${(value >>> 0).toString(16).toUpperCase().padStart(width, "0")}`;
}

function parseInteger(value: unknown, label: string, min: number, max: number): number {
  const parsed = typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value.trim()) : NaN;
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${label} must be an integer in ${min}..${max}`);
  }
  return parsed;
}

function formatResult(result: ReturnType<typeof runM68kEmulator>) {
  const regs = result.registers;
  return {
    entryPoint: hex(result.entryPoint),
    steps: result.steps,
    cycles: result.cycles,
    halted: result.halted,
    stopReason: result.stopReason as M68kStopReason,
    stopAddress: hex(result.stopAddress),
    registers: {
      pc: hex(regs.pc),
      sr: hex(regs.sr, 4),
      sp: hex(regs.a[7]),
      usp: hex(regs.usp),
      d: regs.d.map((value) => hex(value, 8)),
      a: regs.a.map((value) => hex(value, 8)),
      flags: regs.flags,
    },
    ioReads: result.ioReads.map((access) => ({
      address: hex(access.address),
      size: access.size,
      count: access.count,
    })),
    ioWrites: result.ioWrites.map((access) => ({
      address: hex(access.address),
      size: access.size,
      count: access.count,
    })),
    romWrites: result.romWrites,
    memoryWriteCount: result.memoryWriteCount,
    memoryWritesTruncated: result.memoryWritesTruncated,
    memoryWrites: result.memoryWrites.map((write) => ({
      step: write.step,
      address: hex(write.address),
      size: write.size,
      value: hex(write.value, write.size * 2),
    })),
    trace: result.trace.map((entry) => ({
      step: entry.step,
      address: hex(entry.address),
      opcode: hex(entry.opcode, 4),
      instruction: entry.instruction,
      cycles: entry.cycles,
    })),
    warnings: result.warnings,
  };
}

/**
 * Этап 6.3: запуск детерминированного M68k-эмулятора на N инструкций/тактов для валидации
 * гипотез агента (значения регистров, флаги, обращения к VDP/контроллерам, запись в RAM).
 */
export class EmulatorStateTool implements Tool {
  name = "emulate_m68k";
  description =
    "Запускает встроенный детерминированный эмулятор подмножества Motorola 68000 на ROM Sega Genesis: выполняет до maxSteps инструкций (или до maxCycles приблизительных тактов) с указанного адреса (по умолчанию reset PC из вектора 0x4), возвращает финальные регистры/флаги, trace, записи в RAM и логированные обращения к VDP/Z80/контроллерам. Подходит для проверки гипотез о поведении функции; не является полным эмулятором Genesis (нет VDP/Z80/YM2612, I/O-чтения возвращают 0).";

  parameters = {
    type: "object",
    properties: {
      romPath: { type: "string", description: "Путь к ROM внутри workspace" },
      address: {
        type: ["string", "number"],
        description: "Адрес старта (hex-строка 0x... или число); по умолчанию reset PC из вектора 0x4 ROM",
      },
      maxSteps: {
        type: "number",
        description: `Максимум исполняемых инструкций (1..${MAX_EMULATOR_STEPS}, по умолчанию ${DEFAULT_EMULATOR_STEPS})`,
      },
      maxCycles: {
        type: "number",
        description: `Максимум приблизительных тактов (1..${MAX_EMULATOR_CYCLES}, опционально)`,
      },
      traceLimit: {
        type: "number",
        description: `Сколько последних инструкций вернуть в trace (0..${MAX_EMULATOR_TRACE_LIMIT}, по умолчанию ${DEFAULT_EMULATOR_TRACE_LIMIT})`,
      },
      maxRecordedWrites: {
        type: "number",
        description: `Максимум записей RAM в результате (0..${MAX_RECORDED_WRITES_LIMIT}, по умолчанию 100)`,
      },
      registers: {
        type: "object",
        description:
          "Начальные значения регистров: d0..d7, a0..a7, sr, usp (числа или hex-строки); переопределяют векторы ROM",
        properties: Object.fromEntries(
          REGISTER_NAMES.map((name) => [name, { type: ["string", "number"] }]),
        ),
      },
      initialMemory: {
        type: "array",
        description: "Начальные записи в память до запуска: [{ address, value, size? }] (size: 1|2|4, по умолчанию 4)",
        items: {
          type: "object",
          properties: {
            address: { type: ["string", "number"] },
            value: { type: ["string", "number"] },
            size: { type: "number", enum: [1, 2, 4] },
          },
          required: ["address", "value"],
        },
      },
      outputPath: {
        type: "string",
        description: "Куда сохранить полный JSON-результат (относительно workspace, только внутри extracted/)",
      },
    },
    required: ["romPath"],
  };

  async execute(args: Record<string, unknown>): Promise<ToolResult> {
    const fail = (error: string): ToolResult => ({ toolCallId: "", success: false, error });
    const romPath = args.romPath;
    if (typeof romPath !== "string" || romPath.trim().length === 0) return fail("romPath is required");

    let absRom: string;
    try {
      absRom = await resolveExistingInsideWorkspace(romPath, "ROM path");
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }

    let address: number | undefined;
    if (args.address !== undefined) {
      try {
        address = parseAddress(args.address, "address");
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      }
    }

    let maxSteps = DEFAULT_EMULATOR_STEPS;
    if (args.maxSteps !== undefined) {
      try {
        maxSteps = parseInteger(args.maxSteps, "maxSteps", 1, MAX_EMULATOR_STEPS);
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      }
    }

    let maxCycles: number | undefined;
    if (args.maxCycles !== undefined) {
      try {
        maxCycles = parseInteger(args.maxCycles, "maxCycles", 1, MAX_EMULATOR_CYCLES);
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      }
    }

    let traceLimit = DEFAULT_EMULATOR_TRACE_LIMIT;
    if (args.traceLimit !== undefined) {
      try {
        traceLimit = parseInteger(args.traceLimit, "traceLimit", 0, MAX_EMULATOR_TRACE_LIMIT);
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      }
    }

    let maxRecordedWrites = 100;
    if (args.maxRecordedWrites !== undefined) {
      try {
        maxRecordedWrites = parseInteger(args.maxRecordedWrites, "maxRecordedWrites", 0, MAX_RECORDED_WRITES_LIMIT);
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      }
    }

    let initialRegisters: Partial<Record<EmulatorRegisterName, number>> | undefined;
    if (args.registers !== undefined) {
      if (typeof args.registers !== "object" || args.registers === null || Array.isArray(args.registers)) {
        return fail("registers must be an object with d0..d7, a0..a7, sr, usp");
      }
      initialRegisters = {};
      for (const [key, raw] of Object.entries(args.registers as Record<string, unknown>)) {
        if (!REGISTER_NAMES.includes(key as EmulatorRegisterName)) {
          return fail(`Unknown register '${key}' (allowed: d0..d7, a0..a7, sr, usp)`);
        }
        try {
          initialRegisters[key as EmulatorRegisterName] = parseAddress(raw, `registers.${key}`);
        } catch (error) {
          return fail(error instanceof Error ? error.message : String(error));
        }
      }
    }

    let initialMemory: EmulatorInitialMemoryWrite[] | undefined;
    if (args.initialMemory !== undefined) {
      if (!Array.isArray(args.initialMemory)) return fail("initialMemory must be an array");
      initialMemory = [];
      for (let i = 0; i < args.initialMemory.length; i++) {
        const entry = args.initialMemory[i];
        if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
          return fail(`initialMemory[${i}] must be an object { address, value, size? }`);
        }
        const item = entry as Record<string, unknown>;
        let memAddress: number;
        let memValue: number;
        try {
          memAddress = parseAddress(item.address, `initialMemory[${i}].address`);
          memValue = parseAddress(item.value, `initialMemory[${i}].value`);
        } catch (error) {
          return fail(error instanceof Error ? error.message : String(error));
        }
        let size: EmulatorSize = 4;
        if (item.size !== undefined) {
          if (item.size !== 1 && item.size !== 2 && item.size !== 4) {
            return fail(`initialMemory[${i}].size must be 1, 2 or 4`);
          }
          size = item.size;
        }
        initialMemory.push({ address: memAddress, value: memValue, size });
      }
    }

    let absOut: string | null = null;
    if (args.outputPath !== undefined) {
      if (typeof args.outputPath !== "string" || args.outputPath.length === 0) {
        return fail("outputPath must be a string");
      }
      try {
        absOut = await resolveExtractedOutputPath(args.outputPath);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return fail(message.startsWith("outputPath ") ? message : `Invalid outputPath: ${message}`);
      }
    }

    try {
      const rom = fs.readFileSync(absRom);
      const result = runM68kEmulator(rom, {
        ...(address !== undefined ? { entryPoint: address } : {}),
        maxSteps,
        ...(maxCycles !== undefined ? { maxCycles } : {}),
        traceLimit,
        maxRecordedWrites,
        ...(initialRegisters && Object.keys(initialRegisters).length > 0 ? { initialRegisters } : {}),
        ...(initialMemory && initialMemory.length > 0 ? { initialMemory } : {}),
      });
      const data = formatResult(result);

      let savedPath: string | null = null;
      if (absOut) {
        fs.mkdirSync(path.dirname(absOut), { recursive: true });
        fs.writeFileSync(absOut, `${JSON.stringify(data, null, 2)}\n`, "utf-8");
        savedPath = absOut;
        messageBus.log("EmulatorStateTool", "info", `Emulator state saved: ${absOut}`);
      }

      return {
        toolCallId: "",
        success: true,
        data: { ...data, savedPath },
      };
    } catch (error) {
      return fail(`Emulator run failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
