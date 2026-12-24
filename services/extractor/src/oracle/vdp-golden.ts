// Этап 12.1: golden-сверка браузерного VDP-рендерера (Runtime, Canvas/ImageData)
// с dev-only оракулом Genesis Plus GX. Модуль живёт в Extractor (рядом с оракулом),
// в продукт/браузерную сборку не входит; оракул импортируется динамически из
// headless-oracle.ts, отчёт `vdp-golden` v1 — детерминированный JSON.

import * as crypto from "crypto";
import { PNG } from "pngjs";
import { z } from "zod";
import { runM68kEmulator, type EmulatorInputFrame } from "../core/m68k-emulator.js";
import type { VdpRegion } from "../core/vdp.js";
import {
  buildOracleInputMaskTable,
  parseOracleInputScript,
  type OracleInputScript,
} from "./oracle-input.js";
import { ORACLE_SPEC } from "./oracle-spec.js";
import { runOracle, type OracleObservedCoreInfo } from "./headless-oracle.js";
import {
  collectUnsupportedInputButtons,
  retropadMaskToGenesisControllerByte,
} from "./differential-bench.js";

export const VDP_GOLDEN_SCHEMA_VERSION = 1 as const;
export const VDP_GOLDEN_FORMAT = "vdp-golden" as const;
export const VDP_GOLDEN_SOURCE_VERSION = "0.1.0";
export const DEFAULT_VDP_GOLDEN_FRAMES = 60;
export const MAX_VDP_GOLDEN_FRAMES = 600;
export const MAX_VDP_GOLDEN_STEPS = 50_000_000;
const MIN_DEFAULT_MAX_STEPS = 1_000_000;
const DEFAULT_STEPS_PER_FRAME = 200_000;
const DEFAULT_CYCLES_PER_FRAME = 127_856;

const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/, "expected lowercase sha256 hex");
const nonNegativeInt = z.number().int().min(0);
const positiveInt = z.number().int().positive();
const rgbaTupleSchema = z.tuple([
  z.number().int().min(0).max(255),
  z.number().int().min(0).max(255),
  z.number().int().min(0).max(255),
  z.number().int().min(0).max(255),
]);

function sha256Hex(bytes: Uint8Array): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function formatIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const where = issue.path.length > 0 ? issue.path.join(".") : "(root)";
    return `${where}: ${issue.message}`;
  });
}

export class VdpGoldenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VdpGoldenError";
  }
}

export class VdpGoldenReportValidationError extends Error {
  readonly issues: string[];
  constructor(issues: string[]) {
    super(`Invalid vdp-golden report: ${issues.join("; ")}`);
    this.name = "VdpGoldenReportValidationError";
    this.issues = issues;
  }
}

// ---------------------------------------------------------------------------
// Сравнение кадров (RGB 3 бита на канал, как у CRAM Genesis)
// ---------------------------------------------------------------------------

export interface RgbaFrame {
  width: number;
  height: number;
  /** RGBA8, 4 байта на пиксель. */
  rgba: Uint8Array;
}

/** Квантование 8-битного канала в 3-битный уровень Genesis CRAM (0..7). */
export function quantizeGenesisChannel(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const clamped = Math.max(0, Math.min(255, Math.round(value)));
  return Math.max(0, Math.min(7, Math.round((clamped * 7) / 255)));
}

export interface VdpFrameComparisonOptions {
  /** Допустимая доля совпавших пикселей (0..1, по умолчанию 1 — точное совпадение). */
  minMatchRatio?: number;
}

export interface VdpFrameFirstMismatch {
  x: number;
  y: number;
  oracle: [number, number, number, number];
  renderer: [number, number, number, number];
}

export interface VdpFrameComparison {
  sizeMatch: boolean;
  quantization: "rgb-3bit-per-channel";
  comparedPixels: number;
  matchedPixels: number;
  differingPixels: number;
  colorMismatchPixels: number;
  alphaMismatchPixels: number;
  matchRatio: number;
  firstMismatch: VdpFrameFirstMismatch | null;
  minMatchRatio: number;
  equal: boolean;
  passed: boolean;
}

function validateRgbaFrame(frame: RgbaFrame, label: string): void {
  if (!Number.isInteger(frame.width) || frame.width < 1 || !Number.isInteger(frame.height) || frame.height < 1) {
    throw new VdpGoldenError(`${label} frame dimensions must be positive integers`);
  }
  const expected = frame.width * frame.height * 4;
  if (frame.rgba.length !== expected) {
    throw new VdpGoldenError(`${label} RGBA length ${frame.rgba.length} does not match ${frame.width}x${frame.height}`);
  }
}

/**
 * Сравнивает кадр оракула и кадр VDP-рендерера (Runtime) по квантованным
 * 3-битным каналам RGB и признаку непрозрачности (alpha >= 128).
 * Размеры должны совпадать; иначе `sizeMatch: false`, `passed: false`.
 */
export function compareVdpFrames(
  oracle: RgbaFrame,
  renderer: RgbaFrame,
  options: VdpFrameComparisonOptions = {},
): VdpFrameComparison {
  const minMatchRatio = options.minMatchRatio ?? 1;
  if (!Number.isFinite(minMatchRatio) || minMatchRatio < 0 || minMatchRatio > 1) {
    throw new VdpGoldenError("minMatchRatio must be a number in 0..1");
  }
  validateRgbaFrame(oracle, "oracle");
  validateRgbaFrame(renderer, "renderer");
  if (oracle.width !== renderer.width || oracle.height !== renderer.height) {
    return {
      sizeMatch: false,
      quantization: "rgb-3bit-per-channel",
      comparedPixels: 0,
      matchedPixels: 0,
      differingPixels: 0,
      colorMismatchPixels: 0,
      alphaMismatchPixels: 0,
      matchRatio: 0,
      firstMismatch: null,
      minMatchRatio,
      equal: false,
      passed: false,
    };
  }
  const width = oracle.width;
  const height = oracle.height;
  const comparedPixels = width * height;
  let matchedPixels = 0;
  let colorMismatchPixels = 0;
  let alphaMismatchPixels = 0;
  let firstMismatch: VdpFrameFirstMismatch | null = null;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const offset = (y * width + x) * 4;
      const oR = oracle.rgba[offset];
      const oG = oracle.rgba[offset + 1];
      const oB = oracle.rgba[offset + 2];
      const oA = oracle.rgba[offset + 3];
      const rR = renderer.rgba[offset];
      const rG = renderer.rgba[offset + 1];
      const rB = renderer.rgba[offset + 2];
      const rA = renderer.rgba[offset + 3];
      const colorEqual =
        quantizeGenesisChannel(oR) === quantizeGenesisChannel(rR) &&
        quantizeGenesisChannel(oG) === quantizeGenesisChannel(rG) &&
        quantizeGenesisChannel(oB) === quantizeGenesisChannel(rB);
      const alphaEqual = (oA >= 128) === (rA >= 128);
      if (colorEqual && alphaEqual) {
        matchedPixels++;
        continue;
      }
      if (!colorEqual) colorMismatchPixels++;
      if (!alphaEqual) alphaMismatchPixels++;
      if (firstMismatch === null) {
        firstMismatch = { x, y, oracle: [oR, oG, oB, oA], renderer: [rR, rG, rB, rA] };
      }
    }
  }
  const differingPixels = comparedPixels - matchedPixels;
  const matchRatio = comparedPixels > 0 ? matchedPixels / comparedPixels : 0;
  const equal = differingPixels === 0;
  const passed = equal || matchRatio >= minMatchRatio;
  return {
    sizeMatch: true,
    quantization: "rgb-3bit-per-channel",
    comparedPixels,
    matchedPixels,
    differingPixels,
    colorMismatchPixels,
    alphaMismatchPixels,
    matchRatio,
    firstMismatch,
    minMatchRatio,
    equal,
    passed,
  };
}

// ---------------------------------------------------------------------------
// Опции, внедрение и отчёт
// ---------------------------------------------------------------------------

export interface VdpGoldenOptions {
  rom: Uint8Array;
  /** Количество кадров 1..600 (по умолчанию 60). */
  frames?: number;
  /** 0-based кадр для сравнения (по умолчанию последний). */
  frame?: number;
  /** Скрипт ввода оракула (`{ schemaVersion: 1, events: [...] }`). */
  input?: unknown;
  region?: VdpRegion;
  cyclesPerFrame?: number;
  maxSteps?: number;
  minMatchRatio?: number;
}

export interface VdpGoldenOracleFrame {
  width: number;
  height: number;
  rgba: Uint8Array;
  sha256: string;
  observed: OracleObservedCoreInfo;
}

export interface VdpGoldenRendererFrame {
  width: number;
  height: number;
  rgba: Uint8Array;
  sha256: string;
  stopReason: string;
  halted: boolean;
  frames: number;
  steps: number;
  cycles: number;
  warnings: string[];
}

export interface VdpGoldenOracleRequest {
  rom: Uint8Array;
  frames: number;
  frame: number;
  input: OracleInputScript;
}

export interface VdpGoldenRendererRequest {
  rom: Uint8Array;
  frames: number;
  frame: number;
  region: VdpRegion;
  cyclesPerFrame: number;
  maxSteps: number;
  inputFrames: EmulatorInputFrame[];
}

export interface VdpGoldenDeps {
  captureOracleFrame?: (request: VdpGoldenOracleRequest) => Promise<VdpGoldenOracleFrame> | VdpGoldenOracleFrame;
  captureRendererFrame?: (
    request: VdpGoldenRendererRequest,
  ) => Promise<VdpGoldenRendererFrame> | VdpGoldenRendererFrame;
}

const oracleObservedSchema = z
  .object({
    packageVersion: z.string().min(1),
    wasmSha256: sha256Schema,
    glueSha256: sha256Schema,
    apiVersion: nonNegativeInt,
    libraryName: z.string().min(1),
    libraryVersion: z.string().min(1),
    validExtensions: z.string(),
    needFullpath: z.boolean(),
    blockExtract: z.boolean(),
  })
  .strict();

const firstMismatchSchema = z
  .object({
    x: nonNegativeInt,
    y: nonNegativeInt,
    oracle: rgbaTupleSchema,
    renderer: rgbaTupleSchema,
  })
  .strict();

export const vdpFrameComparisonSchema = z
  .object({
    sizeMatch: z.boolean(),
    quantization: z.literal("rgb-3bit-per-channel"),
    comparedPixels: nonNegativeInt,
    matchedPixels: nonNegativeInt,
    differingPixels: nonNegativeInt,
    colorMismatchPixels: nonNegativeInt,
    alphaMismatchPixels: nonNegativeInt,
    matchRatio: z.number().min(0).max(1),
    firstMismatch: firstMismatchSchema.nullable(),
    minMatchRatio: z.number().min(0).max(1),
    equal: z.boolean(),
    passed: z.boolean(),
  })
  .strict();

const frameDescriptorSchema = z
  .object({
    width: positiveInt,
    height: positiveInt,
    sha256: sha256Schema,
    opaquePixels: nonNegativeInt,
  })
  .strict();

export const vdpGoldenReportSchema = z
  .object({
    schemaVersion: z.literal(VDP_GOLDEN_SCHEMA_VERSION),
    format: z.literal(VDP_GOLDEN_FORMAT),
    source: z
      .object({
        engine: z.literal("ai-gen-reverser"),
        role: z.literal("runtime-vdp-renderer"),
        version: z.literal(VDP_GOLDEN_SOURCE_VERSION),
      })
      .strict(),
    oracle: z
      .object({
        engine: z.string().min(1),
        id: z.string().min(1),
        observed: oracleObservedSchema,
      })
      .strict(),
    rom: z.object({ size: positiveInt, sha256: sha256Schema }).strict(),
    config: z
      .object({
        frames: z.number().int().min(1).max(MAX_VDP_GOLDEN_FRAMES),
        frame: nonNegativeInt,
        region: z.enum(["ntsc", "pal"]),
        cyclesPerFrame: positiveInt,
        inputEvents: nonNegativeInt,
        maxSteps: z.number().int().min(1).max(MAX_VDP_GOLDEN_STEPS),
        minMatchRatio: z.number().min(0).max(1),
      })
      .strict(),
    renderer: z
      .object({
        stopReason: z.string().min(1),
        halted: z.boolean(),
        frames: nonNegativeInt,
        steps: nonNegativeInt,
        cycles: nonNegativeInt,
      })
      .strict(),
    frames: z
      .object({
        oracle: frameDescriptorSchema,
        renderer: frameDescriptorSchema,
        comparison: vdpFrameComparisonSchema,
      })
      .strict(),
    warnings: z.array(z.string()),
  })
  .strict()
  .superRefine((report, ctx) => {
    const addIssue = (path: Array<string | number>, message: string): void => {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path, message });
    };
    if (report.config.frame >= report.config.frames) {
      addIssue(["config", "frame"], "frame must be less than frames");
    }
    const { oracle, renderer, comparison } = report.frames;
    if (oracle.width === renderer.width && oracle.height === renderer.height) {
      if (!comparison.sizeMatch) addIssue(["frames", "comparison", "sizeMatch"], "sizeMatch must be true when dimensions match");
    } else if (comparison.sizeMatch) {
      addIssue(["frames", "comparison", "sizeMatch"], "sizeMatch must be false when dimensions differ");
    }
    const expectedCompared = comparison.sizeMatch ? oracle.width * oracle.height : 0;
    if (comparison.comparedPixels !== expectedCompared) {
      addIssue(["frames", "comparison", "comparedPixels"], `comparedPixels must be ${expectedCompared}`);
    }
    if (comparison.differingPixels !== comparison.comparedPixels - comparison.matchedPixels) {
      addIssue(["frames", "comparison", "differingPixels"], "differingPixels must equal comparedPixels - matchedPixels");
    }
    if (comparison.matchedPixels > comparison.comparedPixels) {
      addIssue(["frames", "comparison", "matchedPixels"], "matchedPixels must not exceed comparedPixels");
    }
    const expectedRatio = comparison.comparedPixels > 0 ? comparison.matchedPixels / comparison.comparedPixels : 0;
    if (Math.abs(comparison.matchRatio - expectedRatio) > 1e-9) {
      addIssue(["frames", "comparison", "matchRatio"], "matchRatio must equal matchedPixels / comparedPixels");
    }
    const expectedEqual = comparison.sizeMatch && comparison.differingPixels === 0;
    if (comparison.equal !== expectedEqual) {
      addIssue(["frames", "comparison", "equal"], "equal must match size/compared/differing pixels");
    }
    const expectedPassed =
      comparison.sizeMatch && (expectedEqual || comparison.matchRatio >= comparison.minMatchRatio);
    if (comparison.passed !== expectedPassed) {
      addIssue(["frames", "comparison", "passed"], "passed must be equal or meet minMatchRatio (with matching sizes)");
    }
    if (comparison.differingPixels === 0 && comparison.firstMismatch !== null) {
      addIssue(["frames", "comparison", "firstMismatch"], "firstMismatch must be null when no pixels differ");
    }
    if (comparison.differingPixels > 0 && comparison.firstMismatch === null) {
      addIssue(["frames", "comparison", "firstMismatch"], "firstMismatch is required when pixels differ");
    }
    const first = comparison.firstMismatch;
    if (first !== null && comparison.sizeMatch) {
      if (first.x >= oracle.width || first.y >= oracle.height) {
        addIssue(["frames", "comparison", "firstMismatch"], "firstMismatch coordinates are outside the frame");
      }
    }
    if (report.config.minMatchRatio !== comparison.minMatchRatio) {
      addIssue(["config", "minMatchRatio"], "config.minMatchRatio must equal frames.comparison.minMatchRatio");
    }
  });

export type VdpGoldenReport = z.infer<typeof vdpGoldenReportSchema>;

export function validateVdpGoldenReport(input: unknown): VdpGoldenReport {
  const parsed = vdpGoldenReportSchema.safeParse(input);
  if (!parsed.success) throw new VdpGoldenReportValidationError(formatIssues(parsed.error));
  return parsed.data;
}

export function parseVdpGoldenReport(input: unknown): VdpGoldenReport {
  return validateVdpGoldenReport(input);
}

export function parseVdpGoldenReportJson(json: string): VdpGoldenReport {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch (error) {
    throw new VdpGoldenReportValidationError([
      `JSON parse error: ${error instanceof Error ? error.message : String(error)}`,
    ]);
  }
  return validateVdpGoldenReport(raw);
}

export function stringifyVdpGoldenReport(report: VdpGoldenReport): string {
  return `${JSON.stringify(validateVdpGoldenReport(report), null, 2)}\n`;
}

function countOpaquePixels(frame: RgbaFrame): number {
  let count = 0;
  for (let i = 3; i < frame.rgba.length; i += 4) {
    if (frame.rgba[i] >= 128) count++;
  }
  return count;
}

async function defaultCaptureOracleFrame(request: VdpGoldenOracleRequest): Promise<VdpGoldenOracleFrame> {
  const result = await runOracle({
    rom: request.rom,
    frames: request.frames,
    input: request.input,
    capturePngFrames: [request.frame],
    snapshotFrames: [],
    includeFrameDigests: false,
  });
  const capture = result.captures.find((entry) => entry.frame === request.frame);
  if (!capture) throw new VdpGoldenError(`Oracle did not capture frame ${request.frame}`);
  const png = PNG.sync.read(Buffer.from(capture.pngBase64, "base64"));
  if (png.width !== capture.width || png.height !== capture.height) {
    throw new VdpGoldenError(
      `Oracle PNG ${png.width}x${png.height} does not match capture dimensions ${capture.width}x${capture.height}`,
    );
  }
  const rgba = new Uint8Array(png.data.length);
  rgba.set(png.data);
  return {
    width: png.width,
    height: png.height,
    rgba,
    sha256: sha256Hex(rgba),
    observed: result.oracle.observed,
  };
}

function defaultCaptureRendererFrame(request: VdpGoldenRendererRequest): VdpGoldenRendererFrame {
  const result = runM68kEmulator(request.rom, {
    exceptionMode: "vector",
    sentinelReturn: false,
    maxSteps: request.maxSteps,
    maxFrames: request.frames,
    traceLimit: 0,
    vdpRegion: request.region,
    cyclesPerFrame: request.cyclesPerFrame,
    captureVdpFrames: [request.frame],
    inputFrames: request.inputFrames,
  });
  const captured = result.vdpFrames.find((entry) => entry.frame === request.frame);
  if (!captured) {
    throw new VdpGoldenError(
      `Emulator did not capture VDP frame ${request.frame} (stop ${result.stopReason} at ${result.frames} frame(s), ${result.steps} step(s))`,
    );
  }
  const rgba = new Uint8Array(Buffer.from(captured.rgbaBase64, "base64"));
  if (rgba.length !== captured.width * captured.height * 4) {
    throw new VdpGoldenError(
      `Emulator RGBA length ${rgba.length} does not match ${captured.width}x${captured.height}`,
    );
  }
  return {
    width: captured.width,
    height: captured.height,
    rgba,
    sha256: sha256Hex(rgba),
    stopReason: result.stopReason,
    halted: result.halted,
    frames: result.frames,
    steps: result.steps,
    cycles: result.cycles,
    warnings: result.warnings,
  };
}

function resolveFrames(value: number | undefined): number {
  const frames = value ?? DEFAULT_VDP_GOLDEN_FRAMES;
  if (!Number.isInteger(frames) || frames < 1 || frames > MAX_VDP_GOLDEN_FRAMES) {
    throw new VdpGoldenError(`frames must be an integer in 1..${MAX_VDP_GOLDEN_FRAMES}`);
  }
  return frames;
}

function resolveMaxSteps(value: number | undefined, frames: number): number {
  if (value !== undefined && (!Number.isInteger(value) || value < 1 || value > MAX_VDP_GOLDEN_STEPS)) {
    throw new VdpGoldenError(`maxSteps must be an integer in 1..${MAX_VDP_GOLDEN_STEPS}`);
  }
  return (
    value ??
    Math.min(MAX_VDP_GOLDEN_STEPS, Math.max(MIN_DEFAULT_MAX_STEPS, frames * DEFAULT_STEPS_PER_FRAME))
  );
}

/**
 * Прогоняет один кадр через оракул и VDP-рендерер Runtime (через эмулятор
 * `runM68kEmulator`, который рендерит кадры общим `renderVdpFrame`) и
 * возвращает валидированный отчёт `vdp-golden` v1.
 */
export async function runVdpGoldenComparison(
  options: VdpGoldenOptions,
  deps: VdpGoldenDeps = {},
): Promise<VdpGoldenReport> {
  if (!(options.rom instanceof Uint8Array) || options.rom.length === 0) {
    throw new VdpGoldenError("rom must be a non-empty Uint8Array");
  }
  const frames = resolveFrames(options.frames);
  const frame = options.frame ?? frames - 1;
  if (!Number.isInteger(frame) || frame < 0 || frame >= frames) {
    throw new VdpGoldenError(`frame must be an integer in 0..${frames - 1}`);
  }
  const region: VdpRegion = options.region ?? "ntsc";
  if (region !== "ntsc" && region !== "pal") {
    throw new VdpGoldenError("region must be 'ntsc' or 'pal'");
  }
  const cyclesPerFrame = options.cyclesPerFrame ?? DEFAULT_CYCLES_PER_FRAME;
  if (!Number.isInteger(cyclesPerFrame) || cyclesPerFrame < 1) {
    throw new VdpGoldenError("cyclesPerFrame must be a positive integer");
  }
  const maxSteps = resolveMaxSteps(options.maxSteps, frames);
  const minMatchRatio = options.minMatchRatio ?? 1;
  if (!Number.isFinite(minMatchRatio) || minMatchRatio < 0 || minMatchRatio > 1) {
    throw new VdpGoldenError("minMatchRatio must be a number in 0..1");
  }

  const inputScript = parseOracleInputScript(options.input ?? { schemaVersion: 1, events: [] }, frames);
  const warnings: string[] = [];
  const unsupportedButtons = collectUnsupportedInputButtons(inputScript);
  if (unsupportedButtons.length > 0) {
    warnings.push(
      `Input parity: RetroPad button(s) ${unsupportedButtons.join(", ")} are not representable in the emulator's 3-button controller byte and were ignored`,
    );
  }
  const inputMasks = buildOracleInputMaskTable(inputScript, frames);
  const inputFrames: EmulatorInputFrame[] = Array.from({ length: frames }, (_, index) => ({
    controller1: retropadMaskToGenesisControllerByte(inputMasks[index]),
  }));

  const captureOracleFrame = deps.captureOracleFrame ?? defaultCaptureOracleFrame;
  const captureRendererFrame = deps.captureRendererFrame ?? defaultCaptureRendererFrame;
  const oracleFrame = await captureOracleFrame({
    rom: options.rom,
    frames,
    frame,
    input: inputScript,
  });
  const rendererFrame = await captureRendererFrame({
    rom: options.rom,
    frames,
    frame,
    region,
    cyclesPerFrame,
    maxSteps,
    inputFrames,
  });
  validateRgbaFrame(oracleFrame, "oracle");
  validateRgbaFrame(rendererFrame, "renderer");
  warnings.push(...rendererFrame.warnings);

  const comparison = compareVdpFrames(
    { width: oracleFrame.width, height: oracleFrame.height, rgba: oracleFrame.rgba },
    { width: rendererFrame.width, height: rendererFrame.height, rgba: rendererFrame.rgba },
    { minMatchRatio },
  );
  const report: VdpGoldenReport = {
    schemaVersion: VDP_GOLDEN_SCHEMA_VERSION,
    format: VDP_GOLDEN_FORMAT,
    source: {
      engine: "ai-gen-reverser",
      role: "runtime-vdp-renderer",
      version: VDP_GOLDEN_SOURCE_VERSION,
    },
    oracle: {
      engine: ORACLE_SPEC.engine,
      id: ORACLE_SPEC.id,
      observed: oracleFrame.observed,
    },
    rom: { size: options.rom.length, sha256: sha256Hex(options.rom) },
    config: {
      frames,
      frame,
      region,
      cyclesPerFrame,
      inputEvents: inputScript.events.length,
      maxSteps,
      minMatchRatio,
    },
    renderer: {
      stopReason: rendererFrame.stopReason,
      halted: rendererFrame.halted,
      frames: rendererFrame.frames,
      steps: rendererFrame.steps,
      cycles: rendererFrame.cycles,
    },
    frames: {
      oracle: {
        width: oracleFrame.width,
        height: oracleFrame.height,
        sha256: oracleFrame.sha256,
        opaquePixels: countOpaquePixels(oracleFrame),
      },
      renderer: {
        width: rendererFrame.width,
        height: rendererFrame.height,
        sha256: rendererFrame.sha256,
        opaquePixels: countOpaquePixels(rendererFrame),
      },
      comparison: {
        ...comparison,
        firstMismatch: comparison.firstMismatch
          ? {
              x: comparison.firstMismatch.x,
              y: comparison.firstMismatch.y,
              oracle: [...comparison.firstMismatch.oracle] as [number, number, number, number],
              renderer: [...comparison.firstMismatch.renderer] as [number, number, number, number],
            }
          : null,
      },
    },
    warnings,
  };
  return validateVdpGoldenReport(report);
}
