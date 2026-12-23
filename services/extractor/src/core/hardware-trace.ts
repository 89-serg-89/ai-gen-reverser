// Этап 9.5: версионируемый формат HardwareTrace (zod-схема + коллектор).
// Формат хранит дельты VDP (регистры/VRAM/CRAM/VSRAM/DMA/прерывания), дельты звука
// (Z80/YM2612/PSG + хеш PCM-чанка кадра), таймлайн ввода, снимки RAM и покрытие кода.
// Детерминирован: одинаковые входы дают одинаковый JSON (без времени/случайности).

import * as crypto from "crypto";
import { z } from "zod";
import { bytesToBase64, type GenesisVdp } from "./vdp.js";
import type { GenesisSound, SoundStateSummary } from "./genesis-sound.js";

export const HARDWARE_TRACE_SCHEMA_VERSION = 1 as const;
export const HARDWARE_TRACE_FORMAT = "hardware-trace" as const;

const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/, "expected lowercase sha256 hex");
const nonNegativeInt = z.number().int().min(0);
const positiveInt = z.number().int().positive();
const uint32 = z.number().int().min(0).max(0xffffffff);

function formatIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const path = issue.path.length > 0 ? issue.path.join(".") : "(root)";
    return `${path}: ${issue.message}`;
  });
}

export const hardwareTraceSourceSchema = z
  .object({
    engine: z.enum(["ai-gen-reverser", "genesis-plus-gx"]),
    role: z.enum(["emulator", "oracle"]),
    version: z.string().min(1),
    oracle: z
      .object({
        packageName: z.string().min(1),
        packageVersion: z.string().min(1),
        wasmSha256: sha256Schema,
        glueSha256: sha256Schema,
        libraryVersion: z.string().min(1),
        apiVersion: positiveInt,
      })
      .optional(),
  })
  .superRefine((source, ctx) => {
    if (source.engine === "genesis-plus-gx") {
      if (source.role !== "oracle") {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["role"], message: "genesis-plus-gx source must have role 'oracle'" });
      }
      if (!source.oracle) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["oracle"], message: "genesis-plus-gx source requires oracle pin" });
      }
    } else if (source.role !== "emulator" || source.oracle) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["oracle"],
        message: "ai-gen-reverser source must have role 'emulator' and no oracle pin",
      });
    }
  });

export const hardwareTraceConfigSchema = z.object({
  frames: nonNegativeInt,
  steps: nonNegativeInt.optional(),
  cycles: nonNegativeInt.optional(),
  cyclesPerFrame: positiveInt.optional(),
  region: z.enum(["ntsc", "pal"]).optional(),
  audioSampleRate: positiveInt,
  fps: z.number().positive().optional(),
  stopReason: z.string().min(1).optional(),
  halted: z.boolean().optional(),
});

export const hardwareTraceInputSchema = z
  .object({
    encoding: z.enum(["genesis-controller-bytes", "retropad-buttons"]),
    controllers: z.number().int().min(1).max(3),
    changes: z.array(
      z.object({
        frame: nonNegativeInt,
        values: z.array(z.number().int().min(0).max(0xffff)),
      }),
    ),
  })
  .superRefine((input, ctx) => {
    let previousFrame = -1;
    input.changes.forEach((change, index) => {
      if (change.values.length !== input.controllers) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["changes", index, "values"],
          message: `expected ${input.controllers} controller value(s), got ${change.values.length}`,
        });
      }
      if (change.frame <= previousFrame) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["changes", index, "frame"],
          message: "input changes must have strictly increasing frame numbers",
        });
      }
      previousFrame = change.frame;
    });
  });

export const hardwareTraceVdpRangeSchema = z.object({
  offset: nonNegativeInt,
  length: positiveInt,
  dataBase64: z.string().optional(),
});

export const hardwareTraceVdpMemoryDeltaSchema = z.object({
  size: positiveInt,
  sha256: sha256Schema,
  changedBytes: nonNegativeInt,
  ranges: z.array(hardwareTraceVdpRangeSchema),
  rangesTruncated: z.boolean(),
});

export const hardwareTraceVdpWordsDeltaSchema = z.object({
  size: positiveInt,
  sha256: sha256Schema,
  changedWords: nonNegativeInt,
  changes: z.array(
    z.object({
      index: nonNegativeInt,
      value: nonNegativeInt,
    }),
  ),
});

export const hardwareTraceVdpVideoSchema = z.object({
  width: positiveInt,
  height: positiveInt,
  displayEnabled: z.boolean(),
  shadowHighlight: z.boolean(),
  h40: z.boolean(),
  v30: z.boolean(),
});

export const hardwareTraceVdpDeltaSchema = z
  .object({
    frame: nonNegativeInt,
    step: nonNegativeInt.optional(),
    // undefined у оракула: libretro-ядро не отдаёт регистры VDP, только VRAM.
    registers: z
      .array(
        z.object({
          index: z.number().int().min(0).max(23),
          value: z.number().int().min(0).max(0xff),
        }),
      )
      .optional(),
    video: hardwareTraceVdpVideoSchema.optional(),
    dma: z
      .object({
        transfers: nonNegativeInt,
        fillOps: nonNegativeInt,
        copyOps: nonNegativeInt,
        wordsTransferred: nonNegativeInt,
      })
      .optional(),
    interrupts: z
      .object({
        vblank: nonNegativeInt,
        hblank: nonNegativeInt,
      })
      .optional(),
    vram: hardwareTraceVdpMemoryDeltaSchema,
    cram: hardwareTraceVdpWordsDeltaSchema.optional(),
    vsram: hardwareTraceVdpWordsDeltaSchema.optional(),
  })
  .superRefine((delta, ctx) => {
    for (const [index, range] of delta.vram.ranges.entries()) {
      if (range.offset + range.length > delta.vram.size) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["vram", "ranges", index],
          message: `range ${range.offset}+${range.length} exceeds VRAM size ${delta.vram.size}`,
        });
      }
      if (range.dataBase64 !== undefined) {
        const decodedLength = Buffer.from(range.dataBase64, "base64").length;
        if (decodedLength !== range.length) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["vram", "ranges", index, "dataBase64"],
            message: `decoded length ${decodedLength} does not match range length ${range.length}`,
          });
        }
      }
    }
    if (delta.cram) {
      for (const [index, change] of delta.cram.changes.entries()) {
        if (change.index >= delta.cram.size) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["cram", "changes", index, "index"],
            message: `CRAM index ${change.index} exceeds size ${delta.cram.size}`,
          });
        }
      }
    }
    if (delta.vsram) {
      for (const [index, change] of delta.vsram.changes.entries()) {
        if (change.index >= delta.vsram.size) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["vsram", "changes", index, "index"],
            message: `VSRAM index ${change.index} exceeds size ${delta.vsram.size}`,
          });
        }
      }
    }
  });

const z80StateSchema = z.object({
  pc: nonNegativeInt,
  sp: nonNegativeInt,
  a: nonNegativeInt,
  f: nonNegativeInt,
  b: nonNegativeInt,
  c: nonNegativeInt,
  d: nonNegativeInt,
  e: nonNegativeInt,
  h: nonNegativeInt,
  l: nonNegativeInt,
  ix: nonNegativeInt,
  iy: nonNegativeInt,
  iff1: z.boolean(),
  im: nonNegativeInt,
  halted: z.boolean(),
  steps: nonNegativeInt,
  cycles: nonNegativeInt,
  unsupportedOpcodes: nonNegativeInt,
  unsupportedSeen: z.array(nonNegativeInt),
});

const ymStateSchema = z.object({
  dacEnabled: z.boolean(),
  dacValue: nonNegativeInt,
  lfoEnabled: z.boolean(),
  lfoRate: nonNegativeInt,
  timerA: nonNegativeInt,
  timerB: nonNegativeInt,
  timerFlags: nonNegativeInt,
  keyedChannels: z.array(nonNegativeInt),
  panChannels: z.array(nonNegativeInt),
  writes: nonNegativeInt,
  samples: nonNegativeInt,
});

const psgStateSchema = z.object({
  latchChannel: nonNegativeInt,
  latchType: z.enum(["tone", "volume"]),
  periods: z.array(nonNegativeInt),
  noiseControl: nonNegativeInt,
  volumes: z.array(nonNegativeInt),
  lfsr: nonNegativeInt,
  writes: nonNegativeInt,
  samples: nonNegativeInt,
});

const busStateSchema = z.object({
  z80Reset: z.boolean(),
  busRequested: z.boolean(),
  busGranted: z.boolean(),
  bank: nonNegativeInt,
});

export const hardwareTraceSoundDeltaSchema = z.object({
  frame: nonNegativeInt,
  step: nonNegativeInt.optional(),
  bus: busStateSchema.partial().optional(),
  z80: z80StateSchema.partial().optional(),
  ym: ymStateSchema.partial().optional(),
  psg: psgStateSchema.partial().optional(),
  audio: z.object({
    generatedDelta: nonNegativeInt,
    capturedDelta: nonNegativeInt,
    pcmFrames: nonNegativeInt,
    pcmBytes: nonNegativeInt,
    pcmSha256: sha256Schema.optional(),
  }),
});

export const hardwareTraceRamSnapshotSchema = z.object({
  label: z.string().min(1).optional(),
  frame: nonNegativeInt,
  step: nonNegativeInt.optional(),
  pc: uint32.optional(),
  size: positiveInt,
  sha256: sha256Schema,
  ramBase64: z.string().optional(),
});

export const hardwareTraceCodeCoverageSchema = z.object({
  available: z.boolean(),
  totalInstructions: nonNegativeInt,
  uniqueAddresses: nonNegativeInt,
  truncated: z.boolean(),
  entries: z.array(
    z.object({
      address: uint32,
      hits: positiveInt,
    }),
  ),
});

export const hardwareTraceSchema = z
  .object({
    schemaVersion: z.literal(HARDWARE_TRACE_SCHEMA_VERSION),
    format: z.literal(HARDWARE_TRACE_FORMAT),
    source: hardwareTraceSourceSchema,
    rom: z.object({
      size: positiveInt,
      sha256: sha256Schema,
    }),
    config: hardwareTraceConfigSchema,
    input: hardwareTraceInputSchema,
    vdpDeltas: z.array(hardwareTraceVdpDeltaSchema),
    soundDeltas: z.array(hardwareTraceSoundDeltaSchema),
    ramSnapshots: z.array(hardwareTraceRamSnapshotSchema),
    codeCoverage: hardwareTraceCodeCoverageSchema,
    warnings: z.array(z.string()),
  })
  .superRefine((trace, ctx) => {
    const checkOrder = <T extends { frame: number }>(items: T[], label: string): void => {
      let previous = -1;
      items.forEach((item, index) => {
        if (item.frame < previous) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [label, index, "frame"],
            message: "frames must be non-decreasing",
          });
        }
        previous = item.frame;
      });
    };
    checkOrder(trace.vdpDeltas, "vdpDeltas");
    checkOrder(trace.soundDeltas, "soundDeltas");
    checkOrder(trace.ramSnapshots, "ramSnapshots");

    trace.ramSnapshots.forEach((snapshot, index) => {
      if (snapshot.ramBase64 !== undefined) {
        const decodedLength = Buffer.from(snapshot.ramBase64, "base64").length;
        if (decodedLength !== snapshot.size) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["ramSnapshots", index, "ramBase64"],
            message: `decoded length ${decodedLength} does not match size ${snapshot.size}`,
          });
        }
        if (sha256Hex(Buffer.from(snapshot.ramBase64, "base64")) !== snapshot.sha256) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["ramSnapshots", index, "sha256"],
            message: "sha256 does not match ramBase64",
          });
        }
      }
    });

    if (trace.codeCoverage.available) {
      if (trace.codeCoverage.entries.length !== trace.codeCoverage.uniqueAddresses) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["codeCoverage", "uniqueAddresses"],
          message: "uniqueAddresses must equal entries.length",
        });
      }
      let previousAddress = -1;
      trace.codeCoverage.entries.forEach((entry, index) => {
        if (entry.address <= previousAddress) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["codeCoverage", "entries", index, "address"],
            message: "coverage entries must be sorted by unique address",
          });
        }
        previousAddress = entry.address;
      });
    } else if (trace.codeCoverage.entries.length > 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["codeCoverage", "entries"],
        message: "entries must be empty when coverage is unavailable",
      });
    }
  });

export type HardwareTraceSource = z.infer<typeof hardwareTraceSourceSchema>;
export type HardwareTraceConfig = z.infer<typeof hardwareTraceConfigSchema>;
export type HardwareTraceInput = z.infer<typeof hardwareTraceInputSchema>;
export type HardwareTraceVdpRange = z.infer<typeof hardwareTraceVdpRangeSchema>;
export type HardwareTraceVdpDelta = z.infer<typeof hardwareTraceVdpDeltaSchema>;
export type HardwareTraceSoundDelta = z.infer<typeof hardwareTraceSoundDeltaSchema>;
export type HardwareTraceRamSnapshot = z.infer<typeof hardwareTraceRamSnapshotSchema>;
export type HardwareTraceCodeCoverage = z.infer<typeof hardwareTraceCodeCoverageSchema>;
export type HardwareTrace = z.infer<typeof hardwareTraceSchema>;

export type HardwareTraceValidationResult =
  | { success: true; trace: HardwareTrace }
  | { success: false; errors: string[] };

export class HardwareTraceValidationError extends Error {
  readonly errors: string[];
  constructor(errors: string[]) {
    super(`Invalid HardwareTrace: ${errors.join("; ")}`);
    this.name = "HardwareTraceValidationError";
    this.errors = errors;
  }
}

export function validateHardwareTrace(input: unknown): HardwareTraceValidationResult {
  const result = hardwareTraceSchema.safeParse(input);
  if (result.success) return { success: true, trace: result.data as HardwareTrace };
  return { success: false, errors: formatIssues(result.error) };
}

export function parseHardwareTrace(input: unknown): HardwareTrace {
  const result = validateHardwareTrace(input);
  if (!result.success) throw new HardwareTraceValidationError(result.errors);
  return result.trace;
}

export function parseHardwareTraceJson(text: string): HardwareTrace {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new HardwareTraceValidationError([
      `JSON parse error: ${error instanceof Error ? error.message : String(error)}`,
    ]);
  }
  return parseHardwareTrace(parsed);
}

export function stringifyHardwareTrace(trace: HardwareTrace, pretty = true): string {
  const validated = parseHardwareTrace(trace);
  return pretty ? `${JSON.stringify(validated, null, 2)}\n` : JSON.stringify(validated);
}

export function sha256Hex(bytes: Uint8Array): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function wordsSha256(words: Uint16Array): string {
  const bytes = new Uint8Array(words.length * 2);
  for (let index = 0; index < words.length; index++) {
    const word = words[index] & 0xffff;
    bytes[index * 2] = word & 0xff;
    bytes[index * 2 + 1] = (word >>> 8) & 0xff;
  }
  return sha256Hex(bytes);
}

export interface HardwareTraceByteDiffOptions {
  maxRanges?: number;
  includeData?: boolean;
}

/** Детерминированный diff двух byte-массивов одинаковой длины: изменённые диапазоны [offset, offset+length). */
export function diffByteArrays(
  previous: Uint8Array,
  current: Uint8Array,
  options: HardwareTraceByteDiffOptions = {},
): {
  sha256: string;
  changedBytes: number;
  ranges: Array<{ offset: number; length: number; dataBase64?: string }>;
  rangesTruncated: boolean;
} {
  if (previous.length !== current.length) {
    throw new Error(`Cannot diff byte arrays of different length (${previous.length} vs ${current.length})`);
  }
  const maxRanges = options.maxRanges ?? Number.POSITIVE_INFINITY;
  if (!(maxRanges === Number.POSITIVE_INFINITY || (Number.isInteger(maxRanges) && maxRanges >= 1))) {
    throw new Error("maxRanges must be a positive integer");
  }
  const includeData = options.includeData === true;
  const ranges: Array<{ offset: number; length: number; dataBase64?: string }> = [];
  let changedBytes = 0;
  let rangesTruncated = false;
  let rangeStart = -1;
  const flush = (endExclusive: number): void => {
    if (rangeStart < 0) return;
    const length = endExclusive - rangeStart;
    if (ranges.length < maxRanges) {
      ranges.push({
        offset: rangeStart,
        length,
        ...(includeData ? { dataBase64: bytesToBase64(current.subarray(rangeStart, endExclusive)) } : {}),
      });
    } else {
      rangesTruncated = true;
    }
    rangeStart = -1;
  };
  for (let index = 0; index < current.length; index++) {
    if (previous[index] !== current[index]) {
      changedBytes++;
      if (rangeStart < 0) rangeStart = index;
    } else {
      flush(index);
    }
  }
  flush(current.length);
  return { sha256: sha256Hex(current), changedBytes, ranges, rangesTruncated };
}

function diffWordArray(
  previous: Uint16Array,
  current: Uint16Array,
): {
  sha256: string;
  changedWords: number;
  changes: Array<{ index: number; value: number }>;
} {
  if (previous.length !== current.length) {
    throw new Error(`Cannot diff word arrays of different length (${previous.length} vs ${current.length})`);
  }
  const changes: Array<{ index: number; value: number }> = [];
  for (let index = 0; index < current.length; index++) {
    if (previous[index] !== current[index]) changes.push({ index, value: current[index] & 0xffff });
  }
  return {
    sha256: wordsSha256(current),
    changedWords: changes.length,
    changes,
  };
}

function shallowValueEqual(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((value, index) => value === b[index]);
  }
  return a === b;
}

function changedFields(
  previous: Record<string, unknown> | null,
  current: Record<string, unknown>,
): Record<string, unknown> {
  const changed: Record<string, unknown> = {};
  for (const key of Object.keys(current)) {
    const value = current[key];
    if (previous === null || !shallowValueEqual(previous[key], value)) {
      changed[key] = Array.isArray(value) ? [...value] : value;
    }
  }
  return changed;
}

export interface HardwareTraceSnapshotSpec {
  atStep?: number;
  atFrame?: number;
  label?: string;
}

export interface HardwareTraceOptions {
  /** Снимки RAM (по кадру/шагу); по умолчанию коллектор сам добавляет initial/final. */
  ramSnapshots?: HardwareTraceSnapshotSpec[];
  /** Включать ли base64-байты RAM в снимки (по умолчанию true). */
  includeRamData?: boolean;
  /** Включать ли base64-байты изменённых диапазонов VRAM в дельты (по умолчанию false). */
  includeVdpDeltaData?: boolean;
  /** Максимум адресов в покрытии кода (по умолчанию 100000). */
  maxCoverageAddresses?: number;
  /** Максимум диапазонов VRAM в одной дельте (по умолчанию 256). */
  maxVdpDeltaRanges?: number;
}

export interface HardwareTraceCollectorInit {
  source: HardwareTraceSource;
  rom: Uint8Array;
  inputEncoding: HardwareTraceInput["encoding"];
  controllers: number;
  audioSampleRate: number;
  framesRequested?: number;
  region?: "ntsc" | "pal";
  cyclesPerFrame?: number;
  fps?: number;
  options?: HardwareTraceOptions;
}

const DEFAULT_MAX_COVERAGE_ADDRESSES = 100_000;
const DEFAULT_MAX_VDP_DELTA_RANGES = 256;

function validatePositiveOption(value: number | undefined, fallback: number, label: string): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 1) throw new Error(`${label} must be a positive integer`);
  return value;
}

/**
 * Коллектор HardwareTrace для встроенного эмулятора: накапливает дельты VDP/звука,
 * таймлайн ввода, снимки RAM и покрытие адресов исполненных инструкций.
 */
export class HardwareTraceCollector {
  readonly init: HardwareTraceCollectorInit;
  readonly options: Required<
    Pick<HardwareTraceOptions, "includeRamData" | "includeVdpDeltaData" | "maxCoverageAddresses" | "maxVdpDeltaRanges">
  > & { ramSnapshots: HardwareTraceSnapshotSpec[] };

  private readonly traceWarnings: string[] = [];
  private readonly inputChanges: HardwareTraceInput["changes"] = [];
  private previousInput: number[] | null = null;
  private readonly coverage = new Map<number, number>();
  private coverageTruncated = false;
  private totalInstructions = 0;

  private readonly vdpDeltas: HardwareTraceVdpDelta[] = [];
  private readonly soundDeltas: HardwareTraceSoundDelta[] = [];
  private readonly ramSnapshots: HardwareTraceRamSnapshot[] = [];
  private vdpRangesTruncatedWarning = false;

  private readonly prevVram: Uint8Array;
  private readonly prevCram: Uint16Array;
  private readonly prevVsram: Uint16Array;
  private readonly prevRegs = new Uint8Array(24);
  private prevVideo: HardwareTraceVdpDelta["video"] | null = null;
  private prevDma = { transfers: 0, fillOps: 0, copyOps: 0, wordsTransferred: 0 };
  private prevInterrupts = { vblank: 0, hblank: 0 };
  private prevSound: SoundStateSummary | null = null;
  private prevCapturedFrames = 0;
  private prevGeneratedSamples = 0;
  private lastCapturedStep = -1;
  private lastCapturedFrame = -1;
  private readonly romSha256: string;

  constructor(init: HardwareTraceCollectorInit) {
    if (!Number.isInteger(init.controllers) || init.controllers < 1 || init.controllers > 3) {
      throw new Error("HardwareTrace controllers must be an integer in 1..3");
    }
    if (!Number.isInteger(init.audioSampleRate) || init.audioSampleRate < 1) {
      throw new Error("HardwareTrace audioSampleRate must be a positive integer");
    }
    const options = init.options ?? {};
    const ramSnapshots = options.ramSnapshots ?? [];
    for (const [index, spec] of ramSnapshots.entries()) {
      if (spec.atFrame !== undefined && (!Number.isInteger(spec.atFrame) || spec.atFrame < 0)) {
        throw new Error(`ramSnapshots[${index}].atFrame must be a non-negative integer`);
      }
      if (spec.atStep !== undefined && (!Number.isInteger(spec.atStep) || spec.atStep < 0)) {
        throw new Error(`ramSnapshots[${index}].atStep must be a non-negative integer`);
      }
      if (spec.atFrame === undefined && spec.atStep === undefined) {
        throw new Error(`ramSnapshots[${index}] requires atFrame or atStep`);
      }
    }
    this.init = init;
    this.options = {
      ramSnapshots,
      includeRamData: options.includeRamData !== false,
      includeVdpDeltaData: options.includeVdpDeltaData === true,
      maxCoverageAddresses: validatePositiveOption(
        options.maxCoverageAddresses,
        DEFAULT_MAX_COVERAGE_ADDRESSES,
        "maxCoverageAddresses",
      ),
      maxVdpDeltaRanges: validatePositiveOption(
        options.maxVdpDeltaRanges,
        DEFAULT_MAX_VDP_DELTA_RANGES,
        "maxVdpDeltaRanges",
      ),
    };
    this.prevVram = new Uint8Array(65536);
    this.prevCram = new Uint16Array(64);
    this.prevVsram = new Uint16Array(64);
    this.romSha256 = sha256Hex(init.rom);
  }

  recordInput(frame: number, values: number[]): void {
    if (values.length !== this.init.controllers) {
      throw new Error(`recordInput expected ${this.init.controllers} value(s), got ${values.length}`);
    }
    const normalized = values.map((value) => value & 0xffff);
    if (this.previousInput !== null && normalized.every((value, index) => value === this.previousInput![index])) {
      return;
    }
    const last = this.inputChanges[this.inputChanges.length - 1];
    if (last && frame <= last.frame) {
      // Один и тот же кадр: обновляем последнее состояние, сохраняя строгую возрастающую последовательность.
      last.values = normalized;
    } else {
      this.inputChanges.push({ frame, values: normalized });
    }
    this.previousInput = normalized;
  }

  recordStep(address: number): void {
    this.totalInstructions++;
    const key = address >>> 0;
    const hits = this.coverage.get(key);
    if (hits !== undefined) {
      this.coverage.set(key, hits + 1);
      return;
    }
    if (this.coverage.size >= this.options.maxCoverageAddresses) {
      this.coverageTruncated = true;
      return;
    }
    this.coverage.set(key, 1);
  }

  addRamSnapshot(
    frame: number,
    step: number,
    pc: number,
    ram: Uint8Array,
    label?: string,
  ): HardwareTraceRamSnapshot {
    const snapshot: HardwareTraceRamSnapshot = {
      ...(label !== undefined ? { label } : {}),
      frame,
      step,
      pc: pc >>> 0,
      size: ram.length,
      sha256: sha256Hex(ram),
      ...(this.options.includeRamData ? { ramBase64: bytesToBase64(ram) } : {}),
    };
    this.ramSnapshots.push(snapshot);
    return snapshot;
  }

  captureVdpAndSound(frame: number, step: number, vdp: GenesisVdp, sound: GenesisSound): void {
    this.vdpDeltas.push(this.buildVdpDelta(frame, step, vdp));
    this.soundDeltas.push(this.buildSoundDelta(frame, step, sound));
    this.lastCapturedStep = step;
    this.lastCapturedFrame = frame;
  }

  private buildVdpDelta(frame: number, step: number, vdp: GenesisVdp): HardwareTraceVdpDelta {
    const registers: Array<{ index: number; value: number }> = [];
    for (let index = 0; index < 24; index++) {
      const value = vdp.regs[index] & 0xff;
      if (this.prevRegs[index] !== value) {
        registers.push({ index, value });
        this.prevRegs[index] = value;
      }
    }
    const video = {
      width: vdp.activeWidth,
      height: vdp.activeHeight,
      displayEnabled: vdp.displayEnabled,
      shadowHighlight: vdp.shadowHighlight,
      h40: vdp.h40,
      v30: vdp.v30,
    };
    const previousVideo = this.prevVideo ?? null;
    const videoChanged =
      previousVideo === null ||
      previousVideo.width !== video.width ||
      previousVideo.height !== video.height ||
      previousVideo.displayEnabled !== video.displayEnabled ||
      previousVideo.shadowHighlight !== video.shadowHighlight ||
      previousVideo.h40 !== video.h40 ||
      previousVideo.v30 !== video.v30;
    if (videoChanged) this.prevVideo = video;

    const dmaDelta = {
      transfers: vdp.dma.transfers - this.prevDma.transfers,
      fillOps: vdp.dma.fillOps - this.prevDma.fillOps,
      copyOps: vdp.dma.copyOps - this.prevDma.copyOps,
      wordsTransferred: vdp.dma.wordsTransferred - this.prevDma.wordsTransferred,
    };
    const dmaChanged =
      dmaDelta.transfers > 0 ||
      dmaDelta.fillOps > 0 ||
      dmaDelta.copyOps > 0 ||
      dmaDelta.wordsTransferred > 0;
    if (dmaChanged) this.prevDma = { ...vdp.dma };

    const irqDelta = {
      vblank: vdp.interrupts.vblankCount - this.prevInterrupts.vblank,
      hblank: vdp.interrupts.hblankCount - this.prevInterrupts.hblank,
    };
    const irqChanged = irqDelta.vblank > 0 || irqDelta.hblank > 0;
    if (irqChanged) {
      this.prevInterrupts = { vblank: vdp.interrupts.vblankCount, hblank: vdp.interrupts.hblankCount };
    }

    const vramDiff = diffByteArrays(this.prevVram, vdp.vram, {
      maxRanges: this.options.maxVdpDeltaRanges,
      includeData: this.options.includeVdpDeltaData,
    });
    this.prevVram.set(vdp.vram);
    if (vramDiff.rangesTruncated) this.vdpRangesTruncatedWarning = true;

    const cramDiff = diffWordArray(this.prevCram, vdp.cram);
    this.prevCram.set(vdp.cram);
    const vsramDiff = diffWordArray(this.prevVsram, vdp.vsram);
    this.prevVsram.set(vdp.vsram);

    return {
      frame,
      step,
      registers,
      ...(videoChanged ? { video } : {}),
      ...(dmaChanged ? { dma: dmaDelta } : {}),
      ...(irqChanged ? { interrupts: irqDelta } : {}),
      vram: {
        size: vdp.vram.length,
        sha256: vramDiff.sha256,
        changedBytes: vramDiff.changedBytes,
        ranges: vramDiff.ranges,
        rangesTruncated: vramDiff.rangesTruncated,
      },
      cram: {
        size: vdp.cram.length,
        sha256: cramDiff.sha256,
        changedWords: cramDiff.changedWords,
        changes: cramDiff.changes,
      },
      vsram: {
        size: vdp.vsram.length,
        sha256: vsramDiff.sha256,
        changedWords: vsramDiff.changedWords,
        changes: vsramDiff.changes,
      },
    };
  }

  private buildSoundDelta(frame: number, step: number, sound: GenesisSound): HardwareTraceSoundDelta {
    const summary = sound.summary();
    const previous = this.prevSound;
    const z80Changed = changedFields(
      previous ? { ...previous.z80 } : null,
      { ...summary.z80 },
    );
    const ymChanged = changedFields(
      previous ? { ...previous.ym } : null,
      { ...summary.ym },
    );
    const psgChanged = changedFields(
      previous ? { ...previous.psg } : null,
      { ...summary.psg },
    );
    const busCurrent = {
      z80Reset: summary.z80Reset,
      busRequested: summary.busRequested,
      busGranted: summary.busGranted,
      bank: summary.bank,
    };
    const busChanged = changedFields(
      previous
        ? {
            z80Reset: previous.z80Reset,
            busRequested: previous.busRequested,
            busGranted: previous.busGranted,
            bank: previous.bank,
          }
        : null,
      busCurrent,
    );

    const capturedFrames = sound.captureFrames;
    const newPcmFrames = Math.max(0, capturedFrames - this.prevCapturedFrames);
    let pcmSha256: string | undefined;
    if (newPcmFrames > 0) {
      const pcm = sound.getCapturedPcmSlice(this.prevCapturedFrames, capturedFrames);
      const bytes = new Uint8Array(pcm.length * 2);
      for (let index = 0; index < pcm.length; index++) {
        const sample = pcm[index] & 0xffff;
        bytes[index * 2] = sample & 0xff;
        bytes[index * 2 + 1] = (sample >>> 8) & 0xff;
      }
      pcmSha256 = sha256Hex(bytes);
    }
    const generatedDelta = Math.max(0, summary.audio.generatedSamples - this.prevGeneratedSamples);
    const capturedDelta = Math.max(0, summary.audio.capturedSamples - this.prevCapturedFrames);
    this.prevCapturedFrames = capturedFrames;
    this.prevGeneratedSamples = summary.audio.generatedSamples;
    this.prevSound = summary;

    return {
      frame,
      step,
      ...(Object.keys(busChanged).length > 0 ? { bus: busChanged as HardwareTraceSoundDelta["bus"] } : {}),
      ...(Object.keys(z80Changed).length > 0 ? { z80: z80Changed as HardwareTraceSoundDelta["z80"] } : {}),
      ...(Object.keys(ymChanged).length > 0 ? { ym: ymChanged as HardwareTraceSoundDelta["ym"] } : {}),
      ...(Object.keys(psgChanged).length > 0 ? { psg: psgChanged as HardwareTraceSoundDelta["psg"] } : {}),
      audio: {
        generatedDelta,
        capturedDelta,
        pcmFrames: newPcmFrames,
        pcmBytes: newPcmFrames * 4,
        ...(pcmSha256 !== undefined ? { pcmSha256 } : {}),
      },
    };
  }

  finish(meta: {
    frames: number;
    steps: number;
    cycles: number;
    stopReason?: string;
    halted?: boolean;
    warnings?: string[];
  }): HardwareTrace {
    if (this.coverageTruncated) {
      this.traceWarnings.push(
        `code coverage truncated at ${this.options.maxCoverageAddresses} unique address(es)`,
      );
    }
    if (this.vdpRangesTruncatedWarning) {
      this.traceWarnings.push(
        `VRAM delta ranges truncated to ${this.options.maxVdpDeltaRanges} range(s) per frame`,
      );
    }
    const entries = [...this.coverage.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([address, hits]) => ({ address: address >>> 0, hits }));
    const trace: HardwareTrace = {
      schemaVersion: HARDWARE_TRACE_SCHEMA_VERSION,
      format: HARDWARE_TRACE_FORMAT,
      source: this.init.source,
      rom: { size: this.init.rom.length, sha256: this.romSha256 },
      config: {
        frames: meta.frames,
        steps: meta.steps,
        cycles: meta.cycles,
        ...(this.init.cyclesPerFrame !== undefined ? { cyclesPerFrame: this.init.cyclesPerFrame } : {}),
        ...(this.init.region !== undefined ? { region: this.init.region } : {}),
        audioSampleRate: this.init.audioSampleRate,
        ...(this.init.fps !== undefined ? { fps: this.init.fps } : {}),
        ...(meta.stopReason !== undefined ? { stopReason: meta.stopReason } : {}),
        ...(meta.halted !== undefined ? { halted: meta.halted } : {}),
      },
      input: {
        encoding: this.init.inputEncoding,
        controllers: this.init.controllers,
        changes: this.inputChanges,
      },
      vdpDeltas: this.vdpDeltas,
      soundDeltas: this.soundDeltas,
      ramSnapshots: this.ramSnapshots,
      codeCoverage: {
        available: true,
        totalInstructions: this.totalInstructions,
        uniqueAddresses: entries.length,
        truncated: this.coverageTruncated,
        entries,
      },
      warnings: [...(meta.warnings ?? []), ...this.traceWarnings],
    };
    return parseHardwareTrace(trace);
  }

  get lastStep(): number {
    return this.lastCapturedStep;
  }

  get lastFrame(): number {
    return this.lastCapturedFrame;
  }
}

/** Пустое покрытие для движков, не отдающих исполненные адреса (оракул). */
export function unavailableCodeCoverage(): HardwareTraceCodeCoverage {
  return {
    available: false,
    totalInstructions: 0,
    uniqueAddresses: 0,
    truncated: false,
    entries: [],
  };
}

/** Сборка и валидация HardwareTrace из уже готовых секций (например, для оракула). */
export function buildHardwareTrace(input: Omit<HardwareTrace, "schemaVersion" | "format">): HardwareTrace {
  return parseHardwareTrace({
    schemaVersion: HARDWARE_TRACE_SCHEMA_VERSION,
    format: HARDWARE_TRACE_FORMAT,
    ...input,
  });
}
