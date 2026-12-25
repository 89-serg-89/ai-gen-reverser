import * as fs from "fs";
import * as path from "path";
import { Tool, ToolResult } from "@ai-gen-reverser/contracts/types.js";
import { messageBus } from "../core/message-bus.js";
import { parseAddress } from "../core/gfx.js";
import {
  runM68kEmulator,
  type EmulatorEntryPoint,
  type EmulatorInitialMemoryWrite,
  type EmulatorInputFrame,
  type EmulatorInterruptRequest,
  type EmulatorMemoryTraceOptions,
  type EmulatorRegisterName,
  type EmulatorSize,
  type EmulatorSnapshotSpec,
  type M68kExceptionMode,
  type M68kStopReason,
} from "../core/m68k-emulator.js";
import type { VdpRegion, VdpStateSummary } from "../core/vdp.js";
import type { SoundStateSummary } from "../core/genesis-sound.js";
import { resolveExistingInsideWorkspace, resolveExtractedOutputPath } from "@ai-gen-reverser/contracts/node/path-guard.js";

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
  "ssp",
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

export function formatEmulatorResult(result: ReturnType<typeof runM68kEmulator>) {
  const regs = result.registers;
  return {
    entryPoint: hex(result.entryPoint),
    steps: result.steps,
    cycles: result.cycles,
    frames: result.frames,
    halted: result.halted,
    stopReason: result.stopReason as M68kStopReason,
    stopAddress: hex(result.stopAddress),
    registers: {
      pc: hex(regs.pc),
      sr: hex(regs.sr, 4),
      sp: hex(regs.a[7]),
      usp: hex(regs.usp),
      ssp: hex(regs.ssp),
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
    snapshots: result.snapshots.map((snapshot) => ({
      ...(snapshot.label !== undefined ? { label: snapshot.label } : {}),
      step: snapshot.step,
      frame: snapshot.frame,
      pc: hex(snapshot.pc),
      ramBase64: snapshot.ramBase64,
    })),
    entryHits: result.entryHits.map((hit) => ({
      step: hit.step,
      frame: hit.frame,
      address: hex(hit.address),
      ...(hit.name !== undefined ? { name: hit.name } : {}),
    })),
    memoryTrace: result.memoryTrace.map((entry) => ({
      step: entry.step,
      frame: entry.frame,
      kind: entry.kind,
      address: hex(entry.address),
      size: entry.size,
      value: hex(entry.value, entry.size * 2),
    })),
    memoryTraceTruncated: result.memoryTraceTruncated,
    exceptions: result.exceptions.map((exception) => ({
      step: exception.step,
      vector: exception.vector,
      kind: exception.kind,
      pc: hex(exception.pc),
      sr: hex(exception.sr, 4),
      ...(exception.level !== undefined ? { level: exception.level } : {}),
    })),
    vdp: formatVdpSummary(result.vdp),
    vdpFrames: result.vdpFrames.map((frame) => ({
      frame: frame.frame,
      width: frame.width,
      height: frame.height,
      rgbaBase64: frame.rgbaBase64,
      displayEnabled: frame.displayEnabled,
      shadowHighlight: frame.shadowHighlight,
      h40: frame.h40,
      spriteOverflow: frame.spriteOverflow,
      spriteCollision: frame.spriteCollision,
    })),
    ...(result.vdpMemory !== undefined ? { vdpMemory: result.vdpMemory } : {}),
    ...(result.sramMemory !== undefined ? { sramMemory: result.sramMemory } : {}),
    sound: formatSoundSummary(result.sound),
    ...(result.audio !== undefined
      ? {
          audio: {
            sampleRate: result.audio.sampleRate,
            channels: result.audio.channels,
            frames: result.audio.frames,
            bytes: result.audio.bytes,
            pcmBase64: result.audio.pcmBase64,
          },
        }
      : {}),
    ...(result.soundMemory !== undefined ? { soundMemory: result.soundMemory } : {}),
    ...(result.hardwareTrace !== undefined ? { hardwareTrace: result.hardwareTrace } : {}),
    warnings: result.warnings,
  };
}

function formatSoundSummary(sound: SoundStateSummary) {
  return {
    z80Reset: sound.z80Reset,
    busRequested: sound.busRequested,
    busGranted: sound.busGranted,
    bank: sound.bank,
    z80RamBytes: sound.z80RamBytes,
    z80: {
      ...sound.z80,
      pc: hex(sound.z80.pc, 4),
      sp: hex(sound.z80.sp, 4),
      ix: hex(sound.z80.ix, 4),
      iy: hex(sound.z80.iy, 4),
      unsupportedSeen: sound.z80.unsupportedSeen.map((op) => hex(op, 2)),
    },
    ym: sound.ym,
    psg: sound.psg,
    audio: sound.audio,
  };
}

function formatVdpSummary(vdp: VdpStateSummary) {
  return {
    region: vdp.region,
    frame: vdp.frame,
    line: vdp.line,
    cycles: vdp.cycles,
    cyclesIntoLine: vdp.cyclesIntoLine,
    cyclesPerLine: vdp.cyclesPerLine,
    cyclesPerFrame: vdp.cyclesPerFrame,
    linesPerFrame: vdp.linesPerFrame,
    hCounter: hex(vdp.hCounter, 2),
    vCounter: hex(vdp.vCounter, 2),
    activeWidth: vdp.activeWidth,
    activeHeight: vdp.activeHeight,
    h40: vdp.h40,
    v30: vdp.v30,
    status: hex(vdp.status, 4),
    registers: vdp.registers.map((value, index) => `${index.toString(16)}:${hex(value, 2)}`),
    dma: vdp.dma,
    interrupts: vdp.interrupts,
    flags: vdp.flags,
  };
}

/**
 * Этап 6.3: запуск детерминированного M68k-эмулятора на N инструкций/тактов для валидации
 * гипотез агента (значения регистров, флаги, обращения к VDP/контроллерам, запись в RAM).
 */
export class EmulatorStateTool implements Tool {
  name = "emulate_m68k";
  description =
    "Запускает встроенный детерминированный эмулятор Motorola 68000 на ROM Sega Genesis: выполняет до maxSteps инструкций (или до maxCycles приблизительных тактов) с указанного адреса (по умолчанию reset PC из вектора 0x4), возвращает финальные регистры/флаги, trace, записи в RAM, VDP (9.3), звуковую подсистему Z80/YM2612/SN76489/DAC и захваченный PCM (9.4). Такты и звук приближённые/детерминированные, не являются полным такт-в-такт эмулятором железа.";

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
          "Начальные значения регистров: d0..d7, a0..a7, sr, ssp, usp (числа или hex-строки); переопределяют векторы ROM",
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
      maxFrames: {
        type: "number",
        description: "Этап 7.5: остановиться после N кадров (покадровый режим, приблизительные такты cyclesPerFrame)",
      },
      cyclesPerFrame: {
        type: "number",
        description:
          "Этап 7.5/12.6: тактов на кадр; по умолчанию cyclesPerFrameForRegion(vdpRegion) — 128006 для NTSC / 152923 для PAL (точная сетка GPGX)",
      },
      inputFrames: {
        type: "array",
        description:
          "Этап 7.5/12.3: инъекция ввода по кадрам: [{ controller1?, controller2?, controller3? }]; число — сырой байт порта (0..255), объект { inputMask: 0..4095, type?: '3-button'|'6-button' } — структурированный геймпад с TH-протоколом",
        items: {
          type: "object",
          properties: {
            controller1: {
              anyOf: [
                { type: "number" },
                {
                  type: "object",
                  properties: {
                    inputMask: { type: "number" },
                    type: { type: "string", enum: ["3-button", "6-button"] },
                  },
                  required: ["inputMask"],
                },
              ],
            },
            controller2: {
              anyOf: [
                { type: "number" },
                {
                  type: "object",
                  properties: {
                    inputMask: { type: "number" },
                    type: { type: "string", enum: ["3-button", "6-button"] },
                  },
                  required: ["inputMask"],
                },
              ],
            },
            controller3: {
              anyOf: [
                { type: "number" },
                {
                  type: "object",
                  properties: {
                    inputMask: { type: "number" },
                    type: { type: "string", enum: ["3-button", "6-button"] },
                  },
                  required: ["inputMask"],
                },
              ],
            },
          },
        },
      },
      frameCounter: {
        type: "object",
        description: "Этап 7.5: куда писать номер кадра в work RAM (big-endian): { address, size? }",
        properties: {
          address: { type: ["string", "number"] },
          size: { type: "number", enum: [1, 2, 4] },
        },
        required: ["address"],
      },
      snapshots: {
        type: "array",
        description: "Этап 7.5: снимки 64KB RAM: [{ atStep?, atFrame?, label? }]",
        items: {
          type: "object",
          properties: {
            atStep: { type: "number" },
            atFrame: { type: "number" },
            label: { type: "string" },
          },
        },
      },
      entryPoints: {
        type: "array",
        description:
          "Этап 7.5: точки входа для трассировки: [{ address, name? }] или числа/hex-строки адресов",
        items: {
          type: ["object", "number", "string"],
        },
      },
      memoryTrace: {
        type: "object",
        description:
          "Этап 7.5: трассировка чтений/записей памяти CPU: { addresses?: number[], includeReads?, includeWrites?, maxRecords? }",
        properties: {
          addresses: { type: "array", items: { type: ["string", "number"] } },
          includeReads: { type: "boolean" },
          includeWrites: { type: "boolean" },
          maxRecords: { type: "number" },
        },
      },
      exceptionMode: {
        type: "string",
        enum: ["halt", "vector"],
        description:
          "Этап 9.2: halt (по умолчанию) — останавливаться на TRAP/ILLEGAL/DIV0; vector — полный MC68000 с таблицей векторов, режимами S/U, TRACE и прерываниями",
      },
      interrupts: {
        type: "array",
        description:
          "Этап 9.2: запросы прерываний (только с exceptionMode=vector): [{ level: 1..7, atStep?, atFrame? }]",
        items: {
          type: "object",
          properties: {
            level: { type: "number" },
            atStep: { type: "number" },
            atFrame: { type: "number" },
          },
          required: ["level"],
        },
      },
      vdpRegion: {
        type: "string",
        enum: ["ntsc", "pal"],
        description: "Этап 9.3: регион VDP (ntsc по умолчанию; pal — 313 строк, флаг PAL в статусе)",
      },
      captureVdpFrames: {
        type: "array",
        description:
          "Этап 9.3: номера завершённых кадров VDP, для которых растеризовать кадр (RGBA base64 в результате vdpFrames; до 8 кадров)",
        items: { type: "number" },
        maxItems: 8,
      },
      includeVdpMemory: {
        type: "boolean",
        description: "Этап 9.3: включить снимок VRAM/CRAM/VSRAM (base64) в результат vdpMemory",
      },
      includeSramMemory: {
        type: "boolean",
        description:
          "Этап 12.3: включить снимок SRAM (base64+SHA-256) в результат sramMemory, если заголовок ROM содержит 'RA'",
      },
      audioSampleRate: {
        type: "number",
        description: "Этап 9.4: частота захватываемого PCM в Гц (1000..192000, по умолчанию 44100)",
      },
      captureAudio: {
        type: "boolean",
        description: "Этап 9.4: захватить стерео PCM (interleaved Int16 LE в base64) в результат audio",
      },
      includeSoundMemory: {
        type: "boolean",
        description: "Этап 9.4: включить снимок 8 КБ Z80 RAM (base64) в результат soundMemory",
      },
      hardwareTrace: {
        type: "boolean",
        description:
          "Этап 9.5: собрать версионируемый HardwareTrace (дельты VDP/звука, ввод, снимки RAM, покрытие кода) в результат hardwareTrace",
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
        return fail("registers must be an object with d0..d7, a0..a7, sr, ssp, usp");
      }
      initialRegisters = {};
      for (const [key, raw] of Object.entries(args.registers as Record<string, unknown>)) {
        if (!REGISTER_NAMES.includes(key as EmulatorRegisterName)) {
          return fail(`Unknown register '${key}' (allowed: d0..d7, a0..a7, sr, ssp, usp)`);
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

    let maxFrames: number | undefined;
    if (args.maxFrames !== undefined) {
      try {
        maxFrames = parseInteger(args.maxFrames, "maxFrames", 1, 100000);
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      }
    }
    let cyclesPerFrame: number | undefined;
    if (args.cyclesPerFrame !== undefined) {
      try {
        cyclesPerFrame = parseInteger(args.cyclesPerFrame, "cyclesPerFrame", 1, 10000000);
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      }
    }
    let inputFrames: EmulatorInputFrame[] | undefined;
    if (args.inputFrames !== undefined) {
      if (!Array.isArray(args.inputFrames)) return fail("inputFrames must be an array");
      inputFrames = [];
      for (let i = 0; i < args.inputFrames.length; i++) {
        const raw = args.inputFrames[i];
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
          return fail(`inputFrames[${i}] must be an object { controller1?, controller2?, controller3? }`);
        }
        const item = raw as Record<string, unknown>;
        const frame: EmulatorInputFrame = {};
        for (const key of ["controller1", "controller2", "controller3"] as const) {
          if (item[key] !== undefined) {
            const value = item[key];
            try {
              if (typeof value === "number") {
                frame[key] = parseInteger(value, `inputFrames[${i}].${key}`, 0, 255);
              } else if (value && typeof value === "object" && !Array.isArray(value)) {
                const pad = value as Record<string, unknown>;
                if (pad.inputMask === undefined) {
                  return fail(`inputFrames[${i}].${key}.inputMask is required`);
                }
                const inputMask = parseInteger(pad.inputMask, `inputFrames[${i}].${key}.inputMask`, 0, 0xfff);
                let type: "3-button" | "6-button" | undefined;
                if (pad.type !== undefined) {
                  if (pad.type !== "3-button" && pad.type !== "6-button") {
                    return fail(`inputFrames[${i}].${key}.type must be '3-button' or '6-button'`);
                  }
                  type = pad.type;
                }
                frame[key] = { inputMask, ...(type !== undefined ? { type } : {}) };
              } else {
                return fail(`inputFrames[${i}].${key} must be a byte (0..255) or { inputMask, type? }`);
              }
            } catch (error) {
              return fail(error instanceof Error ? error.message : String(error));
            }
          }
        }
        inputFrames.push(frame);
      }
    }
    let frameCounter: { address: number; size?: 1 | 2 | 4 } | undefined;
    if (args.frameCounter !== undefined) {
      if (!args.frameCounter || typeof args.frameCounter !== "object" || Array.isArray(args.frameCounter)) {
        return fail("frameCounter must be an object { address, size? }");
      }
      const raw = args.frameCounter as Record<string, unknown>;
      let counterAddress: number;
      try {
        counterAddress = parseAddress(raw.address, "frameCounter.address");
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      }
      let counterSize: 1 | 2 | 4 | undefined;
      if (raw.size !== undefined) {
        if (raw.size !== 1 && raw.size !== 2 && raw.size !== 4) {
          return fail("frameCounter.size must be 1, 2 or 4");
        }
        counterSize = raw.size;
      }
      frameCounter = { address: counterAddress, ...(counterSize !== undefined ? { size: counterSize } : {}) };
    }
    let snapshots: EmulatorSnapshotSpec[] | undefined;
    if (args.snapshots !== undefined) {
      if (!Array.isArray(args.snapshots)) return fail("snapshots must be an array");
      snapshots = [];
      for (let i = 0; i < args.snapshots.length; i++) {
        const raw = args.snapshots[i];
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
          return fail(`snapshots[${i}] must be an object { atStep?, atFrame?, label? }`);
        }
        const item = raw as Record<string, unknown>;
        const spec: EmulatorSnapshotSpec = {};
        if (item.atStep !== undefined) {
          try {
            spec.atStep = parseInteger(item.atStep, `snapshots[${i}].atStep`, 0, 100000);
          } catch (error) {
            return fail(error instanceof Error ? error.message : String(error));
          }
        }
        if (item.atFrame !== undefined) {
          try {
            spec.atFrame = parseInteger(item.atFrame, `snapshots[${i}].atFrame`, 0, 100000);
          } catch (error) {
            return fail(error instanceof Error ? error.message : String(error));
          }
        }
        if (item.label !== undefined) {
          if (typeof item.label !== "string" || item.label.length === 0) {
            return fail(`snapshots[${i}].label must be a non-empty string`);
          }
          spec.label = item.label;
        }
        if (spec.atStep === undefined && spec.atFrame === undefined) {
          return fail(`snapshots[${i}] requires atStep or atFrame`);
        }
        snapshots.push(spec);
      }
    }
    let entryPoints: EmulatorEntryPoint[] | undefined;
    if (args.entryPoints !== undefined) {
      if (!Array.isArray(args.entryPoints)) return fail("entryPoints must be an array");
      entryPoints = [];
      for (let i = 0; i < args.entryPoints.length; i++) {
        const raw = args.entryPoints[i];
        if (raw && typeof raw === "object" && !Array.isArray(raw)) {
          const item = raw as Record<string, unknown>;
          let entryAddress: number;
          try {
            entryAddress = parseAddress(item.address, `entryPoints[${i}].address`);
          } catch (error) {
            return fail(error instanceof Error ? error.message : String(error));
          }
          if (item.name !== undefined && (typeof item.name !== "string" || item.name.length === 0)) {
            return fail(`entryPoints[${i}].name must be a non-empty string`);
          }
          entryPoints.push({
            address: entryAddress,
            ...(typeof item.name === "string" ? { name: item.name } : {}),
          });
        } else {
          try {
            entryPoints.push({ address: parseAddress(raw, `entryPoints[${i}]`) });
          } catch (error) {
            return fail(error instanceof Error ? error.message : String(error));
          }
        }
      }
    }
    let memoryTrace: EmulatorMemoryTraceOptions | undefined;
    if (args.memoryTrace !== undefined) {
      if (!args.memoryTrace || typeof args.memoryTrace !== "object" || Array.isArray(args.memoryTrace)) {
        return fail("memoryTrace must be an object");
      }
      const raw = args.memoryTrace as Record<string, unknown>;
      let addresses: number[] | undefined;
      if (raw.addresses !== undefined) {
        if (!Array.isArray(raw.addresses)) return fail("memoryTrace.addresses must be an array");
        addresses = [];
        for (let i = 0; i < raw.addresses.length; i++) {
          try {
            addresses.push(parseAddress(raw.addresses[i], `memoryTrace.addresses[${i}]`));
          } catch (error) {
            return fail(error instanceof Error ? error.message : String(error));
          }
        }
      }
      let maxRecords: number | undefined;
      if (raw.maxRecords !== undefined) {
        try {
          maxRecords = parseInteger(raw.maxRecords, "memoryTrace.maxRecords", 0, 10000);
        } catch (error) {
          return fail(error instanceof Error ? error.message : String(error));
        }
      }
      memoryTrace = {
        ...(addresses !== undefined ? { addresses } : {}),
        ...(typeof raw.includeReads === "boolean" ? { includeReads: raw.includeReads } : {}),
        ...(typeof raw.includeWrites === "boolean" ? { includeWrites: raw.includeWrites } : {}),
        ...(maxRecords !== undefined ? { maxRecords } : {}),
      };
    }

    let exceptionMode: M68kExceptionMode = "halt";
    if (args.exceptionMode !== undefined) {
      if (args.exceptionMode !== "halt" && args.exceptionMode !== "vector") {
        return fail("exceptionMode must be 'halt' or 'vector'");
      }
      exceptionMode = args.exceptionMode;
    }

    if (args.interrupts !== undefined && exceptionMode !== "vector") {
      return fail("interrupts require exceptionMode='vector' (in halt mode exceptions stop emulation)");
    }

    let interrupts: EmulatorInterruptRequest[] | undefined;
    if (args.interrupts !== undefined) {
      if (!Array.isArray(args.interrupts)) return fail("interrupts must be an array");
      interrupts = [];
      for (let i = 0; i < args.interrupts.length; i++) {
        const raw = args.interrupts[i];
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
          return fail(`interrupts[${i}] must be an object { level, atStep?, atFrame? }`);
        }
        const item = raw as Record<string, unknown>;
        let level: number;
        try {
          level = parseInteger(item.level, `interrupts[${i}].level`, 1, 7);
        } catch (error) {
          return fail(error instanceof Error ? error.message : String(error));
        }
        const request: EmulatorInterruptRequest = { level };
        if (item.atStep !== undefined) {
          try {
            request.atStep = parseInteger(item.atStep, `interrupts[${i}].atStep`, 0, 100000);
          } catch (error) {
            return fail(error instanceof Error ? error.message : String(error));
          }
        }
        if (item.atFrame !== undefined) {
          try {
            request.atFrame = parseInteger(item.atFrame, `interrupts[${i}].atFrame`, 0, 100000);
          } catch (error) {
            return fail(error instanceof Error ? error.message : String(error));
          }
        }
        if (request.atStep === undefined && request.atFrame === undefined) {
          return fail(`interrupts[${i}] requires atStep or atFrame`);
        }
        interrupts.push(request);
      }
    }

    let vdpRegion: VdpRegion = "ntsc";
    if (args.vdpRegion !== undefined) {
      if (args.vdpRegion !== "ntsc" && args.vdpRegion !== "pal") {
        return fail("vdpRegion must be 'ntsc' or 'pal'");
      }
      vdpRegion = args.vdpRegion;
    }

    let captureVdpFrames: number[] | undefined;
    if (args.captureVdpFrames !== undefined) {
      if (!Array.isArray(args.captureVdpFrames)) return fail("captureVdpFrames must be an array");
      if (args.captureVdpFrames.length > 8) return fail("captureVdpFrames supports at most 8 frames");
      captureVdpFrames = [];
      for (let i = 0; i < args.captureVdpFrames.length; i++) {
        try {
          captureVdpFrames.push(parseInteger(args.captureVdpFrames[i], `captureVdpFrames[${i}]`, 0, 100000));
        } catch (error) {
          return fail(error instanceof Error ? error.message : String(error));
        }
      }
    }

    let includeVdpMemory = false;
    if (args.includeVdpMemory !== undefined) {
      if (typeof args.includeVdpMemory !== "boolean") return fail("includeVdpMemory must be a boolean");
      includeVdpMemory = args.includeVdpMemory;
    }
    let includeSramMemory = false;
    if (args.includeSramMemory !== undefined) {
      if (typeof args.includeSramMemory !== "boolean") return fail("includeSramMemory must be a boolean");
      includeSramMemory = args.includeSramMemory;
    }

    let audioSampleRate = 44100;
    if (args.audioSampleRate !== undefined) {
      try {
        audioSampleRate = parseInteger(args.audioSampleRate, "audioSampleRate", 1000, 192000);
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      }
    }
    let captureAudio = false;
    if (args.captureAudio !== undefined) {
      if (typeof args.captureAudio !== "boolean") return fail("captureAudio must be a boolean");
      captureAudio = args.captureAudio;
    }
    let includeSoundMemory = false;
    if (args.includeSoundMemory !== undefined) {
      if (typeof args.includeSoundMemory !== "boolean") return fail("includeSoundMemory must be a boolean");
      includeSoundMemory = args.includeSoundMemory;
    }
    let hardwareTrace = false;
    if (args.hardwareTrace !== undefined) {
      if (typeof args.hardwareTrace !== "boolean") return fail("hardwareTrace must be a boolean");
      hardwareTrace = args.hardwareTrace;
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
        ...(maxFrames !== undefined ? { maxFrames } : {}),
        ...(cyclesPerFrame !== undefined ? { cyclesPerFrame } : {}),
        ...(inputFrames !== undefined ? { inputFrames } : {}),
        ...(frameCounter !== undefined ? { frameCounter } : {}),
        ...(snapshots !== undefined ? { snapshots } : {}),
        ...(entryPoints !== undefined ? { entryPoints } : {}),
        ...(memoryTrace !== undefined ? { memoryTrace } : {}),
        ...(exceptionMode !== "halt" ? { exceptionMode } : {}),
        ...(interrupts !== undefined ? { interrupts } : {}),
        vdpRegion,
        ...(captureVdpFrames !== undefined ? { captureVdpFrames } : {}),
        ...(includeVdpMemory ? { includeVdpMemory } : {}),
        ...(includeSramMemory ? { includeSramMemory } : {}),
        ...(args.audioSampleRate !== undefined ? { audioSampleRate } : {}),
        ...(captureAudio ? { captureAudio } : {}),
        ...(includeSoundMemory ? { includeSoundMemory } : {}),
        ...(hardwareTrace ? { hardwareTrace: true } : {}),
      });
      const data = formatEmulatorResult(result);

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
