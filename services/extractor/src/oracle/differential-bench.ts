// Этап 9.6: дифференциальный стенд «наш эмулятор vs эталон» (Genesis Plus GX).
// Прогоняет один и тот же ROM/ввод через оракул и `runM68kEmulator`, сравнивает
// кадры (первый расходящийся), RAM-снимки (диапазоны отличий) и PCM (покадровые
// хеши + покадровый/выровненный diff). Результат — версионируемый JSON-отчёт;
// эталонные трассы кэшируются локально в `workspace/traces/` (gitignored).

import * as crypto from "crypto";
import * as fs from "fs/promises";
import * as path from "path";
import { z } from "zod";
import { canonicalJson, sha256Hex } from "@ai-gen-reverser/contracts/content-hash.js";
import { getWorkspaceRoot, isInside, resolveRealPath } from "@ai-gen-reverser/contracts/node/path-guard.js";
import {
  runM68kEmulator,
  type EmulatorInputFrame,
  type EmulatorOptions,
  type EmulatorPadInput,
  type EmulatorResult,
} from "../core/m68k-emulator.js";
import { cyclesPerFrameForRegion } from "@ai-gen-reverser/runtime/core/genesis-region.js";
import { ORACLE_SPEC } from "./oracle-spec.js";
import {
  ORACLE_RETROPAD_BUTTONS,
  buildOracleInputMaskTable,
  oracleInputScriptSchema,
  parseOracleInputScript,
  type OracleButton,
  type OracleInputScript,
} from "./oracle-input.js";
import { runOracle, type OracleFrameDigest, type OracleRunOptions, type OracleRunResult } from "./headless-oracle.js";

export const DIFFERENTIAL_BENCH_SCHEMA_VERSION = 1 as const;
export const DIFFERENTIAL_BENCH_FORMAT = "differential-bench" as const;
export const DIFFERENTIAL_BENCH_SOURCE_VERSION = "0.1.0" as const;
export const ORACLE_TRACE_CACHE_SCHEMA_VERSION = 1 as const;
export const ORACLE_TRACE_CACHE_FORMAT = "oracle-trace-cache" as const;

export const DEFAULT_DIFFERENTIAL_FRAMES = 60;
export const DEFAULT_RAM_DIFF_MAX_RANGES = 256;
export const DEFAULT_AUDIO_MAX_LAG_SAMPLES = 2048;
export const DEFAULT_ALIGNMENT_WINDOW_FRAMES = 4096;
export const DEFAULT_BENCH_AUDIO_SAMPLE_RATE = 44100;
export const MAX_DIFFERENTIAL_FRAMES = 100000;
export const MAX_DIFFERENTIAL_STEPS = 50_000_000;
export const DEFAULT_STEPS_PER_FRAME = 200_000;
export const MIN_DEFAULT_MAX_STEPS = 1_000_000;

const sha256Pattern = /^[0-9a-f]{64}$/;
const base64Pattern = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function sha256HexBytes(bytes: Uint8Array): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function decodeBase64(value: string): Buffer {
  return Buffer.from(value, "base64");
}

function encodeBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}

function roundMetric(value: number, digits = 6): number {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** digits;
  const rounded = Math.round(value * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function formatZodIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const where = issue.path.length > 0 ? issue.path.join(".") : "(root)";
    return `${where}: ${issue.message}`;
  });
}

// ---------------------------------------------------------------------------
// Ввод: RetroPad-скрипт оракула → байт 3-кнопочного контроллера для эмулятора
// ---------------------------------------------------------------------------

/**
 * Маппинг RetroPad-битов в активный-low байт порта контроллера Genesis (TH=1):
 * baseline 0x7f, нажатые кнопки сбрасывают биты U/D/L/R/B/A. Кнопки,
 * доступные только через TH=0/6-кнопочный режим (select/x/y/l/r), в байт не входят.
 */
export function retropadMaskToGenesisControllerByte(mask: number): number {
  const buttonBit = (button: OracleButton): number => 1 << ORACLE_RETROPAD_BUTTONS.indexOf(button);
  const bitMap: Array<[OracleButton, number]> = [
    ["up", 0x01],
    ["down", 0x02],
    ["left", 0x04],
    ["right", 0x08],
    ["b", 0x10],
    ["a", 0x20],
  ];
  let value = 0x7f;
  for (const [button, controllerBit] of bitMap) {
    if ((mask & buttonBit(button)) !== 0) value &= ~controllerBit;
  }
  return value & 0xff;
}

/**
 * Маппинг RetroPad-маски в структурированный 3-кнопочный геймпад Genesis
 * (InputState-маска: U/D/L/R/A/B/C/Start). TH-протокол в эмуляторе отдаёт
 * A и Start на TH=0, поэтому игровой ввод не теряет Start.
 */
export function retropadMaskToGenesisPadInput(mask: number): EmulatorPadInput {
  const buttonBit = (button: OracleButton): number => 1 << ORACLE_RETROPAD_BUTTONS.indexOf(button);
  let inputMask = 0;
  if ((mask & buttonBit("up")) !== 0) inputMask |= 0x0001;
  if ((mask & buttonBit("down")) !== 0) inputMask |= 0x0002;
  if ((mask & buttonBit("left")) !== 0) inputMask |= 0x0004;
  if ((mask & buttonBit("right")) !== 0) inputMask |= 0x0008;
  if ((mask & buttonBit("a")) !== 0) inputMask |= 0x0010;
  if ((mask & buttonBit("b")) !== 0) inputMask |= 0x0020;
  if ((mask & buttonBit("start")) !== 0) inputMask |= 0x0080;
  return { inputMask, type: "3-button" };
}

const EMULATOR_UNSUPPORTED_INPUT_BUTTONS: ReadonlySet<OracleButton> = new Set([
  "select",
  "x",
  "y",
  "l",
  "r",
]);

export function collectUnsupportedInputButtons(script: OracleInputScript): OracleButton[] {
  const found = new Set<OracleButton>();
  for (const event of script.events) {
    for (const button of event.buttons) {
      if (EMULATOR_UNSUPPORTED_INPUT_BUTTONS.has(button)) found.add(button);
    }
  }
  return ORACLE_RETROPAD_BUTTONS.filter((button) => found.has(button));
}

// ---------------------------------------------------------------------------
// Кэш эталонных трасс (локально, workspace/traces/)
// ---------------------------------------------------------------------------

export interface OracleTraceOracleInfo {
  id: string;
  engine: string;
  packageVersion: string;
  libraryVersion: string;
  apiVersion: number;
  wasmSha256: string;
  glueSha256: string;
}

export interface OracleTraceFrameDigest {
  frame: number;
  width: number;
  height: number;
  sha256: string;
}

export interface OracleTraceRamSnapshot {
  frame: number;
  size: number;
  sha256: string;
  base64: string;
}

export interface OracleTraceAudio {
  sampleRate: number;
  channels: 2;
  frames: number;
  bytes: number;
  sha256: string;
  pcmBase64: string;
}

export interface OracleTraceSoundFrame {
  frame: number;
  pcmFrames: number;
  pcmBytes: number;
  pcmSha256?: string;
}

/** Минимальная эталонная трасса, достаточная для дифференциального сравнения. */
export interface OracleTraceData {
  oracle: OracleTraceOracleInfo;
  rom: { size: number; sha256: string };
  frames: { requested: number; digests: OracleTraceFrameDigest[] };
  snapshots: OracleTraceRamSnapshot[];
  audio: OracleTraceAudio;
  soundFrames: OracleTraceSoundFrame[];
}

export interface OracleTraceCacheRequest {
  romSha256: string;
  frames: number;
  input: OracleInputScript;
  snapshotFrames: number[];
}

export interface OracleTraceCacheEntry {
  schemaVersion: 1;
  format: "oracle-trace-cache";
  cacheKey: string;
  request: OracleTraceCacheRequest;
  result: OracleTraceData;
}

export class OracleTraceCacheValidationError extends Error {
  readonly errors: string[];
  constructor(errors: string[]) {
    super(`Invalid oracle trace cache: ${errors.join("; ")}`);
    this.name = "OracleTraceCacheValidationError";
    this.errors = errors;
  }
}

const oracleTraceFrameDigestSchema = z
  .object({
    frame: z.number().int().nonnegative(),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    sha256: z.string().regex(sha256Pattern),
  })
  .strict();

const oracleTraceRamSnapshotSchema = z
  .object({
    frame: z.number().int().nonnegative(),
    size: z.number().int().positive(),
    sha256: z.string().regex(sha256Pattern),
    base64: z.string().regex(base64Pattern),
  })
  .strict()
  .superRefine((snapshot, ctx) => {
    const bytes = decodeBase64(snapshot.base64);
    if (bytes.length !== snapshot.size) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["base64"],
        message: `decoded RAM size ${bytes.length} != ${snapshot.size}`,
      });
    } else if (sha256HexBytes(bytes) !== snapshot.sha256) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["sha256"], message: "RAM sha256 mismatch" });
    }
  });

const oracleTraceSoundFrameSchema = z
  .object({
    frame: z.number().int().nonnegative(),
    pcmFrames: z.number().int().nonnegative(),
    pcmBytes: z.number().int().nonnegative(),
    pcmSha256: z.string().regex(sha256Pattern).optional(),
  })
  .strict()
  .superRefine((frame, ctx) => {
    if (frame.pcmBytes !== frame.pcmFrames * 4) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["pcmBytes"],
        message: `pcmBytes ${frame.pcmBytes} != pcmFrames*4 (${frame.pcmFrames * 4})`,
      });
    }
    if (frame.pcmFrames > 0 && frame.pcmSha256 === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["pcmSha256"],
        message: "pcmSha256 is required when pcmFrames > 0",
      });
    }
  });

const oracleTraceAudioSchema = z
  .object({
    sampleRate: z.number().int().positive(),
    channels: z.literal(2),
    frames: z.number().int().nonnegative(),
    bytes: z.number().int().nonnegative(),
    sha256: z.string().regex(sha256Pattern),
    pcmBase64: z.string().regex(base64Pattern),
  })
  .strict()
  .superRefine((audio, ctx) => {
    const bytes = decodeBase64(audio.pcmBase64);
    if (bytes.length !== audio.bytes) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["pcmBase64"],
        message: `decoded PCM size ${bytes.length} != ${audio.bytes}`,
      });
    }
    if (audio.bytes !== audio.frames * 4) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["bytes"],
        message: `bytes ${audio.bytes} != frames*4 (${audio.frames * 4})`,
      });
    }
    if (bytes.length === audio.bytes && sha256HexBytes(bytes) !== audio.sha256) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["sha256"], message: "PCM sha256 mismatch" });
    }
  });

const oracleTraceOracleInfoSchema = z
  .object({
    id: z.string().min(1),
    engine: z.string().min(1),
    packageVersion: z.string().min(1),
    libraryVersion: z.string().min(1),
    apiVersion: z.number().int().positive(),
    wasmSha256: z.string().regex(sha256Pattern),
    glueSha256: z.string().regex(sha256Pattern),
  })
  .strict();

const oracleTraceDataSchema = z
  .object({
    oracle: oracleTraceOracleInfoSchema,
    rom: z
      .object({
        size: z.number().int().positive(),
        sha256: z.string().regex(sha256Pattern),
      })
      .strict(),
    frames: z
      .object({
        requested: z.number().int().positive(),
        digests: z.array(oracleTraceFrameDigestSchema),
      })
      .strict(),
    snapshots: z.array(oracleTraceRamSnapshotSchema),
    audio: oracleTraceAudioSchema,
    soundFrames: z.array(oracleTraceSoundFrameSchema),
  })
  .strict()
  .superRefine((trace, ctx) => {
    if (trace.frames.digests.length !== trace.frames.requested) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["frames", "digests"],
        message: `expected ${trace.frames.requested} frame digest(s), got ${trace.frames.digests.length}`,
      });
    }
    trace.frames.digests.forEach((digest, index) => {
      if (digest.frame !== index) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["frames", "digests", index, "frame"],
          message: `expected frame ${index}, got ${digest.frame}`,
        });
      }
    });
    let previousSnapshotFrame = -1;
    trace.snapshots.forEach((snapshot, index) => {
      if (snapshot.frame <= previousSnapshotFrame) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["snapshots", index, "frame"],
          message: "snapshot frames must be strictly increasing",
        });
      } else if (snapshot.frame >= trace.frames.requested) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["snapshots", index, "frame"],
          message: `snapshot frame ${snapshot.frame} outside 0..${trace.frames.requested - 1}`,
        });
      }
      previousSnapshotFrame = snapshot.frame;
    });
    let previousSoundFrame = -1;
    trace.soundFrames.forEach((soundFrame, index) => {
      if (soundFrame.frame <= previousSoundFrame) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["soundFrames", index, "frame"],
          message: "sound frame numbers must be strictly increasing",
        });
      } else if (soundFrame.frame >= trace.frames.requested) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["soundFrames", index, "frame"],
          message: `sound frame ${soundFrame.frame} outside 0..${trace.frames.requested - 1}`,
        });
      }
      previousSoundFrame = soundFrame.frame;
    });
  });

const oracleTraceCacheRequestSchema = z
  .object({
    romSha256: z.string().regex(sha256Pattern),
    frames: z.number().int().min(1).max(MAX_DIFFERENTIAL_FRAMES),
    input: oracleInputScriptSchema,
    snapshotFrames: z.array(z.number().int().nonnegative()),
  })
  .strict()
  .superRefine((request, ctx) => {
    try {
      parseOracleInputScript(request.input, request.frames);
    } catch (error) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["input"],
        message: error instanceof Error ? error.message : String(error),
      });
    }
    let previous = -1;
    request.snapshotFrames.forEach((frame, index) => {
      if (frame <= previous) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["snapshotFrames", index],
          message: "snapshot frames must be strictly increasing",
        });
      } else if (frame >= request.frames) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["snapshotFrames", index],
          message: `snapshot frame ${frame} outside 0..${request.frames - 1}`,
        });
      }
      previous = frame;
    });
  });

const oracleTraceCacheEntrySchema = z
  .object({
    schemaVersion: z.literal(ORACLE_TRACE_CACHE_SCHEMA_VERSION),
    format: z.literal(ORACLE_TRACE_CACHE_FORMAT),
    cacheKey: z.string().regex(sha256Pattern),
    request: oracleTraceCacheRequestSchema,
    result: oracleTraceDataSchema,
  })
  .strict()
  .superRefine((entry, ctx) => {
    const expectedKey = buildOracleTraceCacheKeyFromRequest(entry.request, false);
    if (entry.cacheKey !== expectedKey) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["cacheKey"],
        message: "cacheKey does not match request/oracle pin",
      });
    }
    const pinnedIdentity: Array<[string, unknown, unknown]> = [
      ["id", entry.result.oracle.id, ORACLE_SPEC.id],
      ["engine", entry.result.oracle.engine, ORACLE_SPEC.engine],
      ["packageVersion", entry.result.oracle.packageVersion, ORACLE_SPEC.package.version],
      ["libraryVersion", entry.result.oracle.libraryVersion, ORACLE_SPEC.core.libraryVersion],
      ["apiVersion", entry.result.oracle.apiVersion, ORACLE_SPEC.core.apiVersion],
      ["wasmSha256", entry.result.oracle.wasmSha256, ORACLE_SPEC.package.wasmSha256],
      ["glueSha256", entry.result.oracle.glueSha256, ORACLE_SPEC.package.glueSha256],
    ];
    for (const [field, actual, expected] of pinnedIdentity) {
      if (actual !== expected) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["result", "oracle", field],
          message: `oracle ${field} ${String(actual)} != pinned ${String(expected)}`,
        });
      }
    }
    if (entry.request.romSha256 !== entry.result.rom.sha256) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["result", "rom", "sha256"],
        message: "result ROM sha256 does not match request",
      });
    }
    if (entry.request.frames !== entry.result.frames.requested) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["result", "frames", "requested"],
        message: "result frame count does not match request",
      });
    }
    const requestedSnapshotFrames = entry.request.snapshotFrames;
    if (entry.result.snapshots.length !== requestedSnapshotFrames.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["result", "snapshots"],
        message: `expected ${requestedSnapshotFrames.length} snapshot(s), got ${entry.result.snapshots.length}`,
      });
    } else {
      for (let index = 0; index < requestedSnapshotFrames.length; index++) {
        if (entry.result.snapshots[index].frame !== requestedSnapshotFrames[index]) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["result", "snapshots", index, "frame"],
            message: `expected snapshot frame ${requestedSnapshotFrames[index]}, got ${entry.result.snapshots[index].frame}`,
          });
        }
      }
    }
  });

export type OracleTraceCacheValidationResult =
  | { success: true; trace: OracleTraceCacheEntry }
  | { success: false; errors: string[] };

export function validateOracleTraceCache(value: unknown): OracleTraceCacheValidationResult {
  const parsed = oracleTraceCacheEntrySchema.safeParse(value);
  if (parsed.success) return { success: true, trace: parsed.data as OracleTraceCacheEntry };
  return { success: false, errors: formatZodIssues(parsed.error) };
}

export function parseOracleTraceCache(value: unknown): OracleTraceCacheEntry {
  const result = validateOracleTraceCache(value);
  if (!result.success) throw new OracleTraceCacheValidationError(result.errors);
  return result.trace;
}

export function parseOracleTraceCacheJson(text: string): OracleTraceCacheEntry {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new OracleTraceCacheValidationError([
      `invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
    ]);
  }
  return parseOracleTraceCache(parsed);
}

function normalizeOracleInput(script: OracleInputScript): OracleInputScript {
  const buttonOrder = new Map<OracleButton, number>(ORACLE_RETROPAD_BUTTONS.map((button, index) => [button, index]));
  return {
    schemaVersion: 1,
    events: script.events.map((event) => ({
      frame: event.frame,
      buttons: [...event.buttons].sort((a, b) => (buttonOrder.get(a) ?? 0) - (buttonOrder.get(b) ?? 0)),
    })),
  };
}

function buildOracleTraceCacheKeyFromRequest(request: OracleTraceCacheRequest, alreadyNormalized = true): string {
  const normalized: OracleTraceCacheRequest = alreadyNormalized
    ? request
    : {
        romSha256: request.romSha256,
        frames: request.frames,
        input: normalizeOracleInput(request.input),
        snapshotFrames: [...request.snapshotFrames],
      };
  const keyMaterial = {
    schemaVersion: ORACLE_TRACE_CACHE_SCHEMA_VERSION,
    format: ORACLE_TRACE_CACHE_FORMAT,
    oracle: {
      id: ORACLE_SPEC.id,
      engine: ORACLE_SPEC.engine,
      packageName: ORACLE_SPEC.package.name,
      packageVersion: ORACLE_SPEC.package.version,
      integrity: ORACLE_SPEC.package.integrity,
      tarballSha1: ORACLE_SPEC.package.shasum,
      wasmSha256: ORACLE_SPEC.package.wasmSha256,
      glueSha256: ORACLE_SPEC.package.glueSha256,
      libraryName: ORACLE_SPEC.core.libraryName,
      libraryVersion: ORACLE_SPEC.core.libraryVersion,
      apiVersion: ORACLE_SPEC.core.apiVersion,
    },
    request: {
      romSha256: normalized.romSha256,
      frames: normalized.frames,
      input: normalized.input,
      snapshotFrames: normalized.snapshotFrames,
    },
  };
  return sha256Hex(canonicalJson(keyMaterial));
}

export function buildOracleTraceCacheKey(request: OracleTraceCacheRequest): string {
  return buildOracleTraceCacheKeyFromRequest(request, false);
}

/** Каталог кэша: по умолчанию `<workspace>/traces/oracle-cache`; только внутри `workspace/traces/`. */
export async function resolveOracleCacheDir(cacheDir: string | undefined, workspaceRoot: string): Promise<string> {
  const tracesRoot = path.join(workspaceRoot, "traces");
  let candidate: string | undefined;
  if (cacheDir === undefined) {
    candidate = path.join(tracesRoot, "oracle-cache");
  } else if (path.isAbsolute(cacheDir)) {
    candidate = path.resolve(cacheDir);
  } else {
    // Относительный путь принимается от корня workspace (`traces/...`) или от cwd
    // (`workspace/traces/...`), если соответствующий кандидат попадает внутрь traces.
    const candidates = [path.resolve(workspaceRoot, cacheDir), path.resolve(process.cwd(), cacheDir)];
    candidate = candidates.find((value) => isInside(tracesRoot, value));
  }
  if (!candidate || !isInside(tracesRoot, candidate)) {
    throw new Error(`cacheDir must be inside workspace/traces: ${cacheDir ?? "traces/oracle-cache"}`);
  }
  const realRoot = await resolveRealPath(tracesRoot);
  const realCandidate = await resolveRealPath(candidate);
  if (!isInside(realRoot, realCandidate)) {
    throw new Error(`cacheDir escapes workspace/traces via symlink: ${cacheDir ?? "traces/oracle-cache"}`);
  }
  return candidate;
}

type CacheLoadResult =
  | { status: "missing" }
  | { status: "hit"; entry: OracleTraceCacheEntry }
  | { status: "invalid"; errors: string[] };

export async function loadOracleTraceCache(filePath: string, expectedKey: string): Promise<CacheLoadResult> {
  let text: string;
  try {
    text = await fs.readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { status: "missing" };
    return { status: "invalid", errors: [error instanceof Error ? error.message : String(error)] };
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return { status: "invalid", errors: [`invalid JSON: ${error instanceof Error ? error.message : String(error)}`] };
  }
  const validation = validateOracleTraceCache(value);
  if (!validation.success) return { status: "invalid", errors: validation.errors };
  if (validation.trace.cacheKey !== expectedKey) {
    return { status: "invalid", errors: [`cacheKey ${validation.trace.cacheKey} != expected ${expectedKey}`] };
  }
  return { status: "hit", entry: validation.trace };
}

export async function saveOracleTraceCache(filePath: string, entry: OracleTraceCacheEntry): Promise<void> {
  const validation = validateOracleTraceCache(entry);
  if (!validation.success) throw new OracleTraceCacheValidationError(validation.errors);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  try {
    await fs.writeFile(tempPath, `${JSON.stringify(entry, null, 2)}\n`, "utf8");
    await fs.rename(tempPath, filePath);
  } catch (error) {
    try {
      await fs.unlink(tempPath);
    } catch {
      // best-effort cleanup
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Оракул: запуск/кэширование и преобразование в компактную трассу
// ---------------------------------------------------------------------------

function buildOracleRunOptions(
  rom: Uint8Array,
  request: OracleTraceCacheRequest,
): OracleRunOptions {
  return {
    rom,
    frames: request.frames,
    input: request.input,
    snapshotFrames: request.snapshotFrames,
    includeMemoryData: true,
    includeAudioWav: true,
    includeFrameDigests: true,
    captureHardwareTrace: {
      ramSnapshotFrames: [],
      includeRamData: false,
      includeVdpDeltaData: false,
    },
  };
}

function extractWavPcm(wav: Buffer): Buffer {
  if (wav.length < 44) throw new Error(`oracle WAV is too short (${wav.length} bytes)`);
  if (wav.toString("ascii", 0, 4) !== "RIFF" || wav.toString("ascii", 8, 12) !== "WAVE") {
    throw new Error("oracle WAV has invalid RIFF/WAVE header");
  }
  let offset = 12;
  let dataOffset = -1;
  let dataBytes = 0;
  while (offset + 8 <= wav.length) {
    const chunkId = wav.toString("ascii", offset, offset + 4);
    const chunkSize = wav.readUInt32LE(offset + 4);
    const payloadOffset = offset + 8;
    if (chunkId === "data") {
      dataOffset = payloadOffset;
      dataBytes = chunkSize;
      break;
    }
    const next = payloadOffset + chunkSize + (chunkSize % 2);
    if (next <= offset || next > wav.length) {
      throw new Error(`oracle WAV has malformed '${chunkId}' chunk at offset ${offset}`);
    }
    offset = next;
  }
  if (dataOffset < 0) throw new Error("oracle WAV has no data chunk");
  if (wav.length < dataOffset + dataBytes) {
    throw new Error(`oracle WAV truncated: expected ${dataOffset + dataBytes} bytes, got ${wav.length}`);
  }
  return wav.subarray(dataOffset, dataOffset + dataBytes);
}

/** Преобразует полный результат `runOracle` в компактную кэшируемую эталонную трассу. */
export function oracleResultToTraceData(result: OracleRunResult, request: OracleTraceCacheRequest): OracleTraceData {
  if (result.schemaVersion !== 1) throw new Error(`unsupported oracle result schema ${String(result.schemaVersion)}`);
  if (result.rom.sha256 !== request.romSha256) {
    throw new Error(`oracle ROM sha256 ${result.rom.sha256} != requested ${request.romSha256}`);
  }
  if (result.frames.requested !== request.frames) {
    throw new Error(`oracle frames ${result.frames.requested} != requested ${request.frames}`);
  }
  const digests: OracleTraceFrameDigest[] = result.frames.digests.map((digest: OracleFrameDigest, index) => {
    if (digest.frame !== index) throw new Error(`oracle frame digest ${index} has frame=${digest.frame}`);
    return { frame: digest.frame, width: digest.width, height: digest.height, sha256: digest.sha256 };
  });
  const snapshots: OracleTraceRamSnapshot[] = result.snapshots.map((snapshot) => {
    if (!snapshot.ram.sha256 || !snapshot.ram.base64) {
      throw new Error(`oracle snapshot frame ${snapshot.frame} is missing RAM sha256/base64`);
    }
    return {
      frame: snapshot.frame,
      size: snapshot.ram.size,
      sha256: snapshot.ram.sha256,
      base64: snapshot.ram.base64,
    };
  });
  if (snapshots.length !== request.snapshotFrames.length) {
    throw new Error(`oracle returned ${snapshots.length} snapshot(s), expected ${request.snapshotFrames.length}`);
  }
  for (let index = 0; index < snapshots.length; index++) {
    if (snapshots[index].frame !== request.snapshotFrames[index]) {
      throw new Error(
        `oracle snapshot ${index} frame ${snapshots[index].frame} != requested ${request.snapshotFrames[index]}`,
      );
    }
  }
  if (!result.audio.wavBase64) throw new Error("oracle result is missing WAV PCM (includeAudioWav)");
  const pcm = extractWavPcm(Buffer.from(result.audio.wavBase64, "base64"));
  if (pcm.length !== result.audio.bytes) {
    throw new Error(`oracle WAV PCM ${pcm.length} bytes != reported ${result.audio.bytes}`);
  }
  if (sha256HexBytes(pcm) !== result.audio.sha256) throw new Error("oracle WAV PCM sha256 mismatch");
  if (!result.hardwareTrace) throw new Error("oracle result is missing hardwareTrace (per-frame audio)");
  const soundFrames: OracleTraceSoundFrame[] = result.hardwareTrace.soundDeltas.map((delta) => ({
    frame: delta.frame,
    pcmFrames: delta.audio.pcmFrames,
    pcmBytes: delta.audio.pcmBytes,
    ...(delta.audio.pcmSha256 !== undefined ? { pcmSha256: delta.audio.pcmSha256 } : {}),
  }));
  return {
    oracle: {
      id: result.oracle.id,
      engine: result.oracle.engine,
      packageVersion: result.oracle.observed.packageVersion,
      libraryVersion: result.oracle.observed.libraryVersion,
      apiVersion: result.oracle.observed.apiVersion,
      wasmSha256: result.oracle.observed.wasmSha256,
      glueSha256: result.oracle.observed.glueSha256,
    },
    rom: { size: result.rom.size, sha256: result.rom.sha256 },
    frames: { requested: result.frames.requested, digests },
    snapshots,
    audio: {
      sampleRate: result.audio.sampleRate,
      channels: 2,
      frames: result.audio.frames,
      bytes: result.audio.bytes,
      sha256: result.audio.sha256,
      pcmBase64: encodeBase64(pcm),
    },
    soundFrames,
  };
}

export interface DifferentialBenchDependencies {
  /** Замена запуска оракула (для тестов): возвращает уже компактную трассу. */
  fetchOracleTrace?: (request: OracleTraceCacheRequest, rom: Uint8Array) => Promise<OracleTraceData>;
  /** Замена `runM68kEmulator` (для тестов). */
  runEmulator?: (rom: Uint8Array, options: EmulatorOptions) => EmulatorResult;
  /** Корень workspace для кэша (по умолчанию `getWorkspaceRoot()`). */
  workspaceRoot?: string;
}

interface FetchOracleTraceResult {
  trace: OracleTraceData;
  cache: DifferentialCacheReport;
  warnings: string[];
}

async function fetchOracleTraceWithCache(
  rom: Uint8Array,
  request: OracleTraceCacheRequest,
  options: { useCache: boolean; cacheDir?: string },
  deps: DifferentialBenchDependencies,
): Promise<FetchOracleTraceResult> {
  const workspaceRoot = deps.workspaceRoot ?? getWorkspaceRoot();
  const cacheKey = buildOracleTraceCacheKey(request);
  const warnings: string[] = [];
  const cacheReport: DifferentialCacheReport = {
    enabled: options.useCache,
    hit: false,
    written: false,
    key: cacheKey,
  };
  let cacheFile: string | undefined;
  if (options.useCache) {
    const cacheDir = await resolveOracleCacheDir(options.cacheDir, workspaceRoot);
    cacheFile = await resolveOracleCacheFile(cacheDir, cacheKey, workspaceRoot);
    cacheReport.file = path.relative(workspaceRoot, cacheFile).split(path.sep).join("/");
    const loaded = await loadOracleTraceCache(cacheFile, cacheKey);
    if (loaded.status === "hit") {
      cacheReport.hit = true;
      return { trace: loaded.entry.result, cache: cacheReport, warnings };
    }
    if (loaded.status === "invalid") {
      warnings.push(
        `Oracle cache entry ${cacheReport.file} is invalid (${loaded.errors.join("; ")}); re-running oracle`,
      );
    }
  } else if (options.cacheDir !== undefined) {
    // Даже при отключённом кэше неверный cacheDir — ошибка конфигурации, а не тихое игнорирование.
    await resolveOracleCacheDir(options.cacheDir, workspaceRoot);
  }
  let trace: OracleTraceData;
  if (deps.fetchOracleTrace) {
    trace = await deps.fetchOracleTrace(request, rom);
  } else {
    const result = await runOracle(buildOracleRunOptions(rom, request));
    trace = oracleResultToTraceData(result, request);
  }
  const entry: OracleTraceCacheEntry = {
    schemaVersion: ORACLE_TRACE_CACHE_SCHEMA_VERSION,
    format: ORACLE_TRACE_CACHE_FORMAT,
    cacheKey,
    request,
    result: trace,
  };
  const validation = validateOracleTraceCache(entry);
  if (!validation.success) {
    throw new OracleTraceCacheValidationError(validation.errors);
  }
  if (options.useCache && cacheFile) {
    try {
      await saveOracleTraceCache(cacheFile, entry);
      cacheReport.written = true;
    } catch (error) {
      warnings.push(
        `Failed to write oracle cache ${cacheReport.file}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return { trace, cache: cacheReport, warnings };
}

// ---------------------------------------------------------------------------
// Диффы кадров / RAM / PCM
// ---------------------------------------------------------------------------

export interface FrameDigestSide {
  width: number;
  height: number;
  sha256: string;
}

export interface DifferentialFrameEntry {
  frame: number;
  match: boolean;
  oracle: FrameDigestSide | null;
  emulator: FrameDigestSide | null;
}

export interface DifferentialFramesReport {
  requested: number;
  compared: number;
  matched: number;
  firstDivergence: DifferentialFrameEntry | null;
  entries: DifferentialFrameEntry[];
}

export function compareFrameDigests(
  oracleDigests: ReadonlyArray<OracleTraceFrameDigest>,
  emulatorFrames: ReadonlyArray<OracleTraceFrameDigest>,
  frames: number,
): DifferentialFramesReport {
  const oracleByFrame = new Map(oracleDigests.map((digest) => [digest.frame, digest]));
  const emulatorByFrame = new Map(emulatorFrames.map((digest) => [digest.frame, digest]));
  const entries: DifferentialFrameEntry[] = [];
  let compared = 0;
  let matched = 0;
  let firstDivergence: DifferentialFrameEntry | null = null;
  for (let frame = 0; frame < frames; frame++) {
    const oracle = oracleByFrame.get(frame);
    const emulator = emulatorByFrame.get(frame);
    const oracleSide: FrameDigestSide | null = oracle
      ? { width: oracle.width, height: oracle.height, sha256: oracle.sha256 }
      : null;
    const emulatorSide: FrameDigestSide | null = emulator
      ? { width: emulator.width, height: emulator.height, sha256: emulator.sha256 }
      : null;
    if (oracleSide && emulatorSide) compared++;
    const match =
      oracleSide !== null &&
      emulatorSide !== null &&
      oracleSide.width === emulatorSide.width &&
      oracleSide.height === emulatorSide.height &&
      oracleSide.sha256 === emulatorSide.sha256;
    if (match) matched++;
    const entry: DifferentialFrameEntry = {
      frame,
      match,
      oracle: oracleSide,
      emulator: emulatorSide,
    };
    entries.push(entry);
    if (!match && firstDivergence === null) firstDivergence = entry;
  }
  return { requested: frames, compared, matched, firstDivergence, entries };
}

export interface ByteRange {
  offset: number;
  length: number;
}

export interface RamBytesDiff {
  comparedBytes: number;
  differingBytes: number;
  firstDifference: number | null;
  ranges: ByteRange[];
  rangesTruncated: boolean;
}

export function diffRamBytes(
  oracleBytes: Uint8Array,
  emulatorBytes: Uint8Array,
  options: { maxRanges?: number } = {},
): RamBytesDiff {
  const maxRanges = options.maxRanges ?? DEFAULT_RAM_DIFF_MAX_RANGES;
  if (!Number.isInteger(maxRanges) || maxRanges < 1) throw new Error("maxRanges must be a positive integer");
  const comparedBytes = Math.min(oracleBytes.length, emulatorBytes.length);
  const maxLength = Math.max(oracleBytes.length, emulatorBytes.length);
  let differingBytes = 0;
  let firstDifference: number | null = null;
  const ranges: ByteRange[] = [];
  let rangesTruncated = false;
  let currentStart: number | null = null;

  const closeRange = (endExclusive: number): void => {
    if (currentStart === null) return;
    if (ranges.length < maxRanges) {
      ranges.push({ offset: currentStart, length: endExclusive - currentStart });
    } else {
      rangesTruncated = true;
    }
    currentStart = null;
  };

  for (let index = 0; index < maxLength; index++) {
    const differs =
      index >= comparedBytes ? true : oracleBytes[index] !== emulatorBytes[index];
    if (differs) {
      differingBytes++;
      if (firstDifference === null) firstDifference = index;
      if (currentStart === null) currentStart = index;
    } else {
      closeRange(index);
    }
  }
  closeRange(maxLength);
  return { comparedBytes, differingBytes, firstDifference, ranges, rangesTruncated };
}

export interface DifferentialRamSnapshot {
  frame: number;
  status: "compared" | "missing-emulator";
  oracle: { size: number; sha256: string };
  emulator: { size: number; sha256: string } | null;
  sizeMatch: boolean;
  differingBytes: number;
  firstDifference: number | null;
  ranges: ByteRange[];
  rangesTruncated: boolean;
}

export interface DifferentialRamReport {
  snapshots: DifferentialRamSnapshot[];
  firstDivergentFrame: number | null;
  totalDifferingBytes: number;
}

function buildRamReport(
  oracleSnapshots: ReadonlyArray<OracleTraceRamSnapshot>,
  emulatorSnapshots: ReadonlyArray<{ frame: number; label?: string; ramBase64: string }>,
  options: { maxRanges: number },
): DifferentialRamReport {
  const emulatorByLabel = new Map<string, { label?: string; ramBase64: string }>();
  for (const snapshot of emulatorSnapshots) {
    if (snapshot.label !== undefined) emulatorByLabel.set(snapshot.label, snapshot);
  }
  const snapshots: DifferentialRamSnapshot[] = [];
  let firstDivergentFrame: number | null = null;
  let totalDifferingBytes = 0;
  for (const oracleSnapshot of oracleSnapshots) {
    const oracleBytes = decodeBase64(oracleSnapshot.base64);
    const emulatorSnapshot = emulatorByLabel.get(`frame_${oracleSnapshot.frame}`);
    const oracleSide = { size: oracleSnapshot.size, sha256: oracleSnapshot.sha256 };
    let emulatorSide: { size: number; sha256: string } | null = null;
    let status: DifferentialRamSnapshot["status"];
    let sizeMatch = false;
    let differingBytes = 0;
    let firstDifference: number | null = null;
    let ranges: ByteRange[] = [];
    let rangesTruncated = false;

    if (!emulatorSnapshot) {
      status = "missing-emulator";
    } else {
      const emulatorBytes = decodeBase64(emulatorSnapshot.ramBase64);
      emulatorSide = {
        size: emulatorBytes.length,
        sha256: sha256HexBytes(emulatorBytes),
      };
      status = "compared";
      sizeMatch = oracleBytes.length === emulatorBytes.length;
      const diff = diffRamBytes(oracleBytes, emulatorBytes, { maxRanges: options.maxRanges });
      differingBytes = diff.differingBytes;
      firstDifference = diff.firstDifference;
      ranges = diff.ranges;
      rangesTruncated = diff.rangesTruncated;
    }
    const divergent = status !== "compared" || differingBytes > 0;
    if (divergent && firstDivergentFrame === null) firstDivergentFrame = oracleSnapshot.frame;
    totalDifferingBytes += differingBytes;
    snapshots.push({
      frame: oracleSnapshot.frame,
      status,
      oracle: oracleSide,
      emulator: emulatorSide,
      sizeMatch,
      differingBytes,
      firstDifference,
      ranges,
      rangesTruncated,
    });
  }
  return { snapshots, firstDivergentFrame, totalDifferingBytes };
}

export interface DifferentialAudioSide {
  sampleRate: number;
  channels: 2;
  frames: number;
  bytes: number;
  sha256: string;
}

export interface DifferentialAudioFrameEntry {
  frame: number;
  match: boolean;
  oracle: { pcmFrames: number; pcmBytes: number; pcmSha256: string | null } | null;
  emulator: { pcmFrames: number; pcmBytes: number; pcmSha256: string | null } | null;
}

export interface DifferentialAudioAlignment {
  maxLagSamples: number;
  bestLagSamples: number;
  correlation: number;
  windowStartSample: number;
  windowFrames: number;
  alignedComparedFrames: number;
  alignedDifferingSampleFrames: number;
  alignedMeanAbsDelta: number;
  alignedMaxAbsDelta: number;
}

export interface DifferentialAudioPcmDiff {
  comparedFrames: number;
  differingSampleFrames: number;
  firstDifferingSample: number | null;
  maxAbsDelta: number;
  meanAbsDelta: number;
  rmsOracle: number;
  rmsEmulator: number;
  rmsDelta: number;
  peakOracle: number;
  peakEmulator: number;
  alignment: DifferentialAudioAlignment;
}

export interface DifferentialAudioReport {
  oracle: DifferentialAudioSide;
  emulator: DifferentialAudioSide;
  equal: boolean;
  firstDivergingFrame: number | null;
  frames: DifferentialAudioFrameEntry[];
  pcm: DifferentialAudioPcmDiff;
}

function readInt16Le(bytes: Uint8Array, offset: number): number {
  return (((bytes[offset] | (bytes[offset + 1] << 8)) << 16) >> 16) | 0;
}

function pcmFrameCount(bytes: Uint8Array): number {
  return Math.floor(bytes.length / 4);
}

export interface AudioPcmDiffOptions {
  maxLagSamples?: number;
  alignmentWindowFrames?: number;
}

/** Детерминированный diff сырого stereo Int16LE PCM: покадровые метрики и выравнивание по лагу. */
export function diffAudioPcm(
  oraclePcm: Uint8Array,
  emulatorPcm: Uint8Array,
  options: AudioPcmDiffOptions = {},
): DifferentialAudioPcmDiff {
  const maxLagOption = options.maxLagSamples ?? DEFAULT_AUDIO_MAX_LAG_SAMPLES;
  const windowOption = options.alignmentWindowFrames ?? DEFAULT_ALIGNMENT_WINDOW_FRAMES;
  if (!Number.isInteger(maxLagOption) || maxLagOption < 0) {
    throw new Error("maxLagSamples must be a non-negative integer");
  }
  if (!Number.isInteger(windowOption) || windowOption < 1) {
    throw new Error("alignmentWindowFrames must be a positive integer");
  }
  const oracleFrames = pcmFrameCount(oraclePcm);
  const emulatorFrames = pcmFrameCount(emulatorPcm);
  const comparedFrames = Math.min(oracleFrames, emulatorFrames);
  let differingSampleFrames = 0;
  let firstDifferingSample: number | null = null;
  let maxAbsDelta = 0;
  let sumAbsDelta = 0;
  let sumSqOracle = 0;
  let sumSqEmulator = 0;
  let sumSqDelta = 0;
  let peakOracle = 0;
  let peakEmulator = 0;

  for (let frame = 0; frame < comparedFrames; frame++) {
    const oracleOffset = frame * 4;
    const emulatorOffset = frame * 4;
    let frameDiffers = false;
    for (let channel = 0; channel < 2; channel++) {
      const oracleSample = readInt16Le(oraclePcm, oracleOffset + channel * 2);
      const emulatorSample = readInt16Le(emulatorPcm, emulatorOffset + channel * 2);
      if (oracleSample !== emulatorSample) frameDiffers = true;
      const delta = oracleSample - emulatorSample;
      const absDelta = Math.abs(delta);
      if (absDelta > maxAbsDelta) maxAbsDelta = absDelta;
      sumAbsDelta += absDelta;
      if (absDelta > 0) sumSqDelta += delta * delta;
      sumSqOracle += oracleSample * oracleSample;
      sumSqEmulator += emulatorSample * emulatorSample;
      const absOracle = Math.abs(oracleSample);
      const absEmulator = Math.abs(emulatorSample);
      if (absOracle > peakOracle) peakOracle = absOracle;
      if (absEmulator > peakEmulator) peakEmulator = absEmulator;
    }
    if (frameDiffers) {
      differingSampleFrames++;
      if (firstDifferingSample === null) firstDifferingSample = frame;
    }
  }
  const comparedSamples = comparedFrames * 2;
  const meanAbsDelta = comparedSamples > 0 ? sumAbsDelta / comparedSamples : 0;
  const rmsOracle = comparedSamples > 0 ? Math.sqrt(sumSqOracle / comparedSamples) : 0;
  const rmsEmulator = comparedSamples > 0 ? Math.sqrt(sumSqEmulator / comparedSamples) : 0;
  const rmsDelta = comparedSamples > 0 ? Math.sqrt(sumSqDelta / comparedSamples) : 0;

  // Окно для выравнивания: начинаем с первого ненулевого участка (пропуская ведущую тишину).
  let windowStart = 0;
  const findThreshold = 16;
  for (let frame = 0; frame < comparedFrames; frame++) {
    const offset = frame * 4;
    const loud =
      Math.abs(readInt16Le(oraclePcm, offset)) >= findThreshold ||
      Math.abs(readInt16Le(oraclePcm, offset + 2)) >= findThreshold ||
      Math.abs(readInt16Le(emulatorPcm, offset)) >= findThreshold ||
      Math.abs(readInt16Le(emulatorPcm, offset + 2)) >= findThreshold;
    if (loud) {
      windowStart = frame;
      break;
    }
  }
  let windowFrames = Math.min(windowOption, comparedFrames - windowStart);
  if (windowFrames <= 0) {
    windowStart = 0;
    windowFrames = 0;
  }
  const maxLag = Math.min(maxLagOption, Math.max(0, comparedFrames - 1));

  const correlationAtLag = (lag: number): number => {
    if (windowFrames <= 0) return 0;
    const low = Math.max(windowStart, -lag);
    const high = Math.min(windowStart + windowFrames - 1, oracleFrames - 1 - lag, emulatorFrames - 1);
    if (high < low) return 0;
    let sumAB = 0;
    let sumAA = 0;
    let sumBB = 0;
    for (let index = low; index <= high; index++) {
      const oracleOffset = (index + lag) * 4;
      const emulatorOffset = index * 4;
      for (let channel = 0; channel < 2; channel++) {
        const a = readInt16Le(oraclePcm, oracleOffset + channel * 2);
        const b = readInt16Le(emulatorPcm, emulatorOffset + channel * 2);
        sumAB += a * b;
        sumAA += a * a;
        sumBB += b * b;
      }
    }
    if (sumAA <= 0 || sumBB <= 0) return 0;
    return sumAB / Math.sqrt(sumAA) / Math.sqrt(sumBB);
  };

  let bestLagSamples = 0;
  let bestCorrelation = correlationAtLag(0);
  const coarseStep = Math.max(1, Math.ceil((maxLag * 2) / 256));
  const consider = (lag: number): void => {
    if (lag < -maxLag || lag > maxLag) return;
    const correlation = correlationAtLag(lag);
    if (correlation > bestCorrelation + 1e-12) {
      bestCorrelation = correlation;
      bestLagSamples = lag;
    }
  };
  for (let lag = -maxLag; lag <= maxLag; lag += coarseStep) {
    if (lag !== 0) consider(lag);
  }
  const refineLow = Math.max(-maxLag, bestLagSamples - coarseStep);
  const refineHigh = Math.min(maxLag, bestLagSamples + coarseStep);
  for (let lag = refineLow; lag <= refineHigh; lag++) {
    if (lag !== 0 && lag !== bestLagSamples) consider(lag);
  }

  const alignedLow = Math.max(0, -bestLagSamples);
  const alignedHigh = Math.min(emulatorFrames, oracleFrames - bestLagSamples);
  let alignedComparedFrames = 0;
  let alignedDifferingSampleFrames = 0;
  let alignedMaxAbsDelta = 0;
  let alignedSumAbsDelta = 0;
  for (let index = alignedLow; index < alignedHigh; index++) {
    alignedComparedFrames++;
    const oracleOffset = (index + bestLagSamples) * 4;
    const emulatorOffset = index * 4;
    let differs = false;
    for (let channel = 0; channel < 2; channel++) {
      const oracleSample = readInt16Le(oraclePcm, oracleOffset + channel * 2);
      const emulatorSample = readInt16Le(emulatorPcm, emulatorOffset + channel * 2);
      if (oracleSample !== emulatorSample) differs = true;
      const absDelta = Math.abs(oracleSample - emulatorSample);
      if (absDelta > alignedMaxAbsDelta) alignedMaxAbsDelta = absDelta;
      alignedSumAbsDelta += absDelta;
    }
    if (differs) alignedDifferingSampleFrames++;
  }
  const alignedSamples = alignedComparedFrames * 2;
  const alignedMeanAbsDelta = alignedSamples > 0 ? alignedSumAbsDelta / alignedSamples : 0;

  return {
    comparedFrames,
    differingSampleFrames,
    firstDifferingSample,
    maxAbsDelta,
    meanAbsDelta: roundMetric(meanAbsDelta),
    rmsOracle: roundMetric(rmsOracle),
    rmsEmulator: roundMetric(rmsEmulator),
    rmsDelta: roundMetric(rmsDelta),
    peakOracle,
    peakEmulator,
    alignment: {
      maxLagSamples: maxLag,
      bestLagSamples,
      correlation: roundMetric(bestCorrelation),
      windowStartSample: windowStart,
      windowFrames,
      alignedComparedFrames,
      alignedDifferingSampleFrames,
      alignedMeanAbsDelta: roundMetric(alignedMeanAbsDelta),
      alignedMaxAbsDelta,
    },
  };
}

interface EmulatorSoundChunk {
  pcmFrames: number;
  pcmBytes: number;
  pcmSha256: string | null;
}

function emulatorSoundChunks(emulatorResult: EmulatorResult): Array<EmulatorSoundChunk | null> {
  const deltas = emulatorResult.hardwareTrace?.soundDeltas ?? [];
  const chunks: Array<EmulatorSoundChunk | null> = [];
  for (let index = 0; index < deltas.length; index++) {
    const delta = deltas[index];
    // Baseline-запись frame 0 (до первого шага) не является звуковым чанком кадра.
    if (index === 0 && delta.frame === 0 && delta.audio.pcmFrames <= 0) continue;
    if (delta.audio.pcmFrames <= 0) {
      // Промежуточный/финальный нулевой чанк сохраняет позицию логического кадра.
      chunks.push(null);
      continue;
    }
    chunks.push({
      pcmFrames: delta.audio.pcmFrames,
      pcmBytes: delta.audio.pcmBytes,
      pcmSha256: delta.audio.pcmSha256 ?? null,
    });
  }
  return chunks;
}

export interface DifferentialAudioBuildOptions extends AudioPcmDiffOptions {
  emulatorSampleRate?: number;
}

function buildAudioReport(
  oracleTrace: OracleTraceData,
  emulatorResult: EmulatorResult,
  options: DifferentialAudioBuildOptions,
): DifferentialAudioReport {
  const oraclePcm = decodeBase64(oracleTrace.audio.pcmBase64);
  const emulatorAudio = emulatorResult.audio;
  const emulatorPcm = emulatorAudio ? decodeBase64(emulatorAudio.pcmBase64) : new Uint8Array(0);
  const emulatorSampleRate = emulatorAudio?.sampleRate ?? options.emulatorSampleRate ?? DEFAULT_BENCH_AUDIO_SAMPLE_RATE;
  const oracleSide: DifferentialAudioSide = {
    sampleRate: oracleTrace.audio.sampleRate,
    channels: 2,
    frames: oracleTrace.audio.frames,
    bytes: oracleTrace.audio.bytes,
    sha256: oracleTrace.audio.sha256,
  };
  const emulatorSide: DifferentialAudioSide = {
    sampleRate: emulatorSampleRate,
    channels: 2,
    frames: emulatorAudio?.frames ?? 0,
    bytes: emulatorPcm.length,
    sha256: sha256HexBytes(emulatorPcm),
  };
  const oracleSoundByFrame = new Map(oracleTrace.soundFrames.map((entry) => [entry.frame, entry]));
  const ourChunks = emulatorSoundChunks(emulatorResult);
  const frameEntries: DifferentialAudioFrameEntry[] = [];
  let firstDivergingFrame: number | null = null;
  for (let frame = 0; frame < oracleTrace.frames.requested; frame++) {
    const oracleEntry = oracleSoundByFrame.get(frame);
    const ourChunk = ourChunks[frame] ?? null;
    const oracleSideEntry = oracleEntry
      ? {
          pcmFrames: oracleEntry.pcmFrames,
          pcmBytes: oracleEntry.pcmBytes,
          pcmSha256: oracleEntry.pcmSha256 ?? null,
        }
      : null;
    const emulatorSideEntry = ourChunk
      ? { pcmFrames: ourChunk.pcmFrames, pcmBytes: ourChunk.pcmBytes, pcmSha256: ourChunk.pcmSha256 }
      : null;
    const match =
      oracleSideEntry !== null &&
      emulatorSideEntry !== null &&
      oracleSideEntry.pcmFrames === emulatorSideEntry.pcmFrames &&
      oracleSideEntry.pcmSha256 === emulatorSideEntry.pcmSha256;
    if (!match && firstDivergingFrame === null) firstDivergingFrame = frame;
    frameEntries.push({
      frame,
      match,
      oracle: oracleSideEntry,
      emulator: emulatorSideEntry,
    });
  }
  const equal =
    oracleSide.sampleRate === emulatorSide.sampleRate &&
    oracleSide.frames === emulatorSide.frames &&
    oracleSide.bytes === emulatorSide.bytes &&
    oracleSide.sha256 === emulatorSide.sha256;
  const pcm = diffAudioPcm(oraclePcm, emulatorPcm, {
    maxLagSamples: options.maxLagSamples,
    alignmentWindowFrames: options.alignmentWindowFrames,
  });
  return {
    oracle: oracleSide,
    emulator: emulatorSide,
    equal,
    firstDivergingFrame,
    frames: frameEntries,
    pcm,
  };
}

// ---------------------------------------------------------------------------
// Отчёт (zod-схема и валидация)
// ---------------------------------------------------------------------------

export interface DifferentialCacheReport {
  enabled: boolean;
  hit: boolean;
  written: boolean;
  key: string;
  file?: string;
}

/** Проверяет, что файл кэша (существующий или создаваемый) не уводит за пределы `workspace/traces/` через symlink. */
export async function resolveOracleCacheFile(
  cacheDir: string,
  cacheKey: string,
  workspaceRoot: string,
): Promise<string> {
  if (!sha256Pattern.test(cacheKey)) {
    throw new Error("cacheKey must be a lowercase sha256 hex string");
  }
  const tracesRoot = path.join(workspaceRoot, "traces");
  const filePath = path.join(cacheDir, `${cacheKey}.json`);
  if (!isInside(tracesRoot, filePath)) {
    throw new Error(`cache file must be inside workspace/traces: ${cacheKey}.json`);
  }
  const realRoot = await resolveRealPath(tracesRoot);
  const realFile = await resolveRealPath(filePath);
  if (!isInside(realRoot, realFile)) {
    throw new Error(`cache file escapes workspace/traces via symlink: ${cacheKey}.json`);
  }
  return filePath;
}

export interface DifferentialBenchReport {
  schemaVersion: 1;
  format: "differential-bench";
  source: { engine: "ai-gen-reverser"; role: "emulator"; version: string };
  oracle: OracleTraceOracleInfo;
  rom: { size: number; sha256: string };
  config: {
    frames: number;
    region: "ntsc" | "pal";
    cyclesPerFrame: number;
    snapshotFrames: number[];
    audioSampleRate: number;
    inputEvents: number;
  };
  emulator: {
    stopReason: string;
    halted: boolean;
    frames: number;
    steps: number;
    cycles: number;
    capturedFrames: number;
  };
  frames: DifferentialFramesReport;
  ram: DifferentialRamReport;
  audio: DifferentialAudioReport;
  cache: DifferentialCacheReport;
  warnings: string[];
}

export class DifferentialReportValidationError extends Error {
  readonly errors: string[];
  constructor(errors: string[]) {
    super(`Invalid differential bench report: ${errors.join("; ")}`);
    this.name = "DifferentialReportValidationError";
    this.errors = errors;
  }
}

const frameSideSchema = z
  .object({
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    sha256: z.string().regex(sha256Pattern),
  })
  .strict();

const frameEntrySchema = z
  .object({
    frame: z.number().int().nonnegative(),
    match: z.boolean(),
    oracle: frameSideSchema.nullable(),
    emulator: frameSideSchema.nullable(),
  })
  .strict();

const byteRangeSchema = z
  .object({
    offset: z.number().int().nonnegative(),
    length: z.number().int().positive(),
  })
  .strict();

const differentialReportSchema = z
  .object({
    schemaVersion: z.literal(DIFFERENTIAL_BENCH_SCHEMA_VERSION),
    format: z.literal(DIFFERENTIAL_BENCH_FORMAT),
    source: z
      .object({
        engine: z.literal("ai-gen-reverser"),
        role: z.literal("emulator"),
        version: z.string().min(1),
      })
      .strict(),
    oracle: oracleTraceOracleInfoSchema,
    rom: z
      .object({
        size: z.number().int().positive(),
        sha256: z.string().regex(sha256Pattern),
      })
      .strict(),
    config: z
      .object({
        frames: z.number().int().min(1).max(MAX_DIFFERENTIAL_FRAMES),
        region: z.enum(["ntsc", "pal"]),
        cyclesPerFrame: z.number().int().positive(),
        snapshotFrames: z.array(z.number().int().nonnegative()),
        audioSampleRate: z.number().int().positive(),
        inputEvents: z.number().int().nonnegative(),
      })
      .strict(),
    emulator: z
      .object({
        stopReason: z.string().min(1),
        halted: z.boolean(),
        frames: z.number().int().nonnegative(),
        steps: z.number().int().nonnegative(),
        cycles: z.number().int().nonnegative(),
        capturedFrames: z.number().int().nonnegative(),
      })
      .strict(),
    frames: z
      .object({
        requested: z.number().int().min(1).max(MAX_DIFFERENTIAL_FRAMES),
        compared: z.number().int().nonnegative(),
        matched: z.number().int().nonnegative(),
        firstDivergence: frameEntrySchema.nullable(),
        entries: z.array(frameEntrySchema),
      })
      .strict(),
    ram: z
      .object({
        snapshots: z.array(
          z
            .object({
              frame: z.number().int().nonnegative(),
              status: z.enum(["compared", "missing-emulator"]),
              oracle: z
                .object({
                  size: z.number().int().positive(),
                  sha256: z.string().regex(sha256Pattern),
                })
                .strict(),
              emulator: z
                .object({
                  size: z.number().int().positive(),
                  sha256: z.string().regex(sha256Pattern),
                })
                .strict()
                .nullable(),
              sizeMatch: z.boolean(),
              differingBytes: z.number().int().nonnegative(),
              firstDifference: z.number().int().nonnegative().nullable(),
              ranges: z.array(byteRangeSchema),
              rangesTruncated: z.boolean(),
            })
            .strict(),
        ),
        firstDivergentFrame: z.number().int().nonnegative().nullable(),
        totalDifferingBytes: z.number().int().nonnegative(),
      })
      .strict(),
    audio: z
      .object({
        oracle: z
          .object({
            sampleRate: z.number().int().positive(),
            channels: z.literal(2),
            frames: z.number().int().nonnegative(),
            bytes: z.number().int().nonnegative(),
            sha256: z.string().regex(sha256Pattern),
          })
          .strict(),
        emulator: z
          .object({
            sampleRate: z.number().int().positive(),
            channels: z.literal(2),
            frames: z.number().int().nonnegative(),
            bytes: z.number().int().nonnegative(),
            sha256: z.string().regex(sha256Pattern),
          })
          .strict(),
        equal: z.boolean(),
        firstDivergingFrame: z.number().int().nonnegative().nullable(),
        frames: z.array(
          z
            .object({
              frame: z.number().int().nonnegative(),
              match: z.boolean(),
              oracle: z
                .object({
                  pcmFrames: z.number().int().nonnegative(),
                  pcmBytes: z.number().int().nonnegative(),
                  pcmSha256: z.string().regex(sha256Pattern).nullable(),
                })
                .strict()
                .nullable(),
              emulator: z
                .object({
                  pcmFrames: z.number().int().nonnegative(),
                  pcmBytes: z.number().int().nonnegative(),
                  pcmSha256: z.string().regex(sha256Pattern).nullable(),
                })
                .strict()
                .nullable(),
            })
            .strict(),
        ),
        pcm: z
          .object({
            comparedFrames: z.number().int().nonnegative(),
            differingSampleFrames: z.number().int().nonnegative(),
            firstDifferingSample: z.number().int().nonnegative().nullable(),
            maxAbsDelta: z.number().int().nonnegative(),
            meanAbsDelta: z.number().nonnegative(),
            rmsOracle: z.number().nonnegative(),
            rmsEmulator: z.number().nonnegative(),
            rmsDelta: z.number().nonnegative(),
            peakOracle: z.number().int().nonnegative(),
            peakEmulator: z.number().int().nonnegative(),
            alignment: z
              .object({
                maxLagSamples: z.number().int().nonnegative(),
                bestLagSamples: z.number().int(),
                correlation: z.number(),
                windowStartSample: z.number().int().nonnegative(),
                windowFrames: z.number().int().nonnegative(),
                alignedComparedFrames: z.number().int().nonnegative(),
                alignedDifferingSampleFrames: z.number().int().nonnegative(),
                alignedMeanAbsDelta: z.number().nonnegative(),
                alignedMaxAbsDelta: z.number().int().nonnegative(),
              })
              .strict(),
          })
          .strict(),
      })
      .strict(),
    cache: z
      .object({
        enabled: z.boolean(),
        hit: z.boolean(),
        written: z.boolean(),
        key: z.string().regex(sha256Pattern),
        file: z.string().min(1).optional(),
      })
      .strict(),
    warnings: z.array(z.string()),
  })
  .strict()
  .superRefine((report, ctx) => {
    if (report.frames.requested !== report.config.frames) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["frames", "requested"],
        message: `frames.requested ${report.frames.requested} != config.frames ${report.config.frames}`,
      });
    }
    if (report.frames.entries.length !== report.frames.requested) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["frames", "entries"],
        message: `expected ${report.frames.requested} frame entries, got ${report.frames.entries.length}`,
      });
    }
    report.frames.entries.forEach((entry, index) => {
      if (entry.frame !== index) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["frames", "entries", index, "frame"],
          message: `expected frame ${index}, got ${entry.frame}`,
        });
      }
    });
    let previousSnapshotFrame = -1;
    report.config.snapshotFrames.forEach((frame, index) => {
      if (frame <= previousSnapshotFrame) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["config", "snapshotFrames", index],
          message: "snapshot frames must be strictly increasing",
        });
      } else if (frame >= report.config.frames) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["config", "snapshotFrames", index],
          message: `snapshot frame ${frame} outside 0..${report.config.frames - 1}`,
        });
      }
      previousSnapshotFrame = frame;
    });
    if (report.audio.frames.length !== report.config.frames) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["audio", "frames"],
        message: `expected ${report.config.frames} audio frame entries, got ${report.audio.frames.length}`,
      });
    }
    report.audio.frames.forEach((entry, index) => {
      if (entry.frame !== index) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["audio", "frames", index, "frame"],
          message: `expected audio frame ${index}, got ${entry.frame}`,
        });
      }
    });
    if (report.ram.snapshots.length !== report.config.snapshotFrames.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["ram", "snapshots"],
        message: `expected ${report.config.snapshotFrames.length} RAM snapshots, got ${report.ram.snapshots.length}`,
      });
    } else {
      report.ram.snapshots.forEach((snapshot, index) => {
        if (snapshot.frame !== report.config.snapshotFrames[index]) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["ram", "snapshots", index, "frame"],
            message: `expected RAM snapshot frame ${report.config.snapshotFrames[index]}, got ${snapshot.frame}`,
          });
        }
      });
    }
    const expectedCompared = report.frames.entries.filter(
      (entry) => entry.oracle !== null && entry.emulator !== null,
    ).length;
    if (report.frames.compared !== expectedCompared) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["frames", "compared"],
        message: `compared ${report.frames.compared} != counted ${expectedCompared}`,
      });
    }
    const expectedMatched = report.frames.entries.filter((entry) => entry.match).length;
    if (report.frames.matched !== expectedMatched) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["frames", "matched"],
        message: `matched ${report.frames.matched} != counted ${expectedMatched}`,
      });
    }
    const expectedDivergence = report.frames.entries.find((entry) => !entry.match) ?? null;
    if (
      (report.frames.firstDivergence?.frame ?? null) !== (expectedDivergence?.frame ?? null) ||
      (expectedDivergence !== null &&
        report.frames.firstDivergence !== null &&
        canonicalJson(report.frames.firstDivergence) !== canonicalJson(expectedDivergence))
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["frames", "firstDivergence"],
        message: "firstDivergence does not match the first non-matching frame entry",
      });
    }
    const expectedRamDivergent = report.ram.snapshots.find(
      (snapshot) => snapshot.status !== "compared" || snapshot.differingBytes > 0,
    );
    if ((report.ram.firstDivergentFrame ?? null) !== (expectedRamDivergent?.frame ?? null)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["ram", "firstDivergentFrame"],
        message: "ram.firstDivergentFrame does not match the first divergent RAM snapshot",
      });
    }
    const expectedRamBytes = report.ram.snapshots.reduce((sum, snapshot) => sum + snapshot.differingBytes, 0);
    if (report.ram.totalDifferingBytes !== expectedRamBytes) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["ram", "totalDifferingBytes"],
        message: `totalDifferingBytes ${report.ram.totalDifferingBytes} != counted ${expectedRamBytes}`,
      });
    }
    const expectedAudioDivergence = report.audio.frames.find((entry) => !entry.match) ?? null;
    if ((report.audio.firstDivergingFrame ?? null) !== (expectedAudioDivergence?.frame ?? null)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["audio", "firstDivergingFrame"],
        message: "audio.firstDivergingFrame does not match the first non-matching audio frame",
      });
    }
    const sidesEqual =
      report.audio.oracle.sampleRate === report.audio.emulator.sampleRate &&
      report.audio.oracle.frames === report.audio.emulator.frames &&
      report.audio.oracle.bytes === report.audio.emulator.bytes &&
      report.audio.oracle.sha256 === report.audio.emulator.sha256;
    if (report.audio.equal !== sidesEqual) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["audio", "equal"],
        message: `audio.equal ${report.audio.equal} != side comparison ${sidesEqual}`,
      });
    }
    if (report.cache.hit && report.cache.written) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["cache"],
        message: "cache.hit and cache.written cannot both be true",
      });
    }
    if (!report.cache.enabled && (report.cache.hit || report.cache.written || report.cache.file !== undefined)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["cache"],
        message: "disabled cache cannot be hit/written or have a file",
      });
    }
    if (report.cache.enabled && report.cache.file === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["cache", "file"],
        message: "enabled cache requires a cache file",
      });
    }
  });

export type DifferentialReportValidationResult =
  | { success: true; report: DifferentialBenchReport }
  | { success: false; errors: string[] };

export function validateDifferentialReport(value: unknown): DifferentialReportValidationResult {
  const parsed = differentialReportSchema.safeParse(value);
  if (parsed.success) return { success: true, report: parsed.data as DifferentialBenchReport };
  return { success: false, errors: formatZodIssues(parsed.error) };
}

export function parseDifferentialReport(value: unknown): DifferentialBenchReport {
  const result = validateDifferentialReport(value);
  if (!result.success) throw new DifferentialReportValidationError(result.errors);
  return result.report;
}

export function parseDifferentialReportJson(text: string): DifferentialBenchReport {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new DifferentialReportValidationError([
      `invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
    ]);
  }
  return parseDifferentialReport(parsed);
}

// ---------------------------------------------------------------------------
// Запуск стенда
// ---------------------------------------------------------------------------

export interface DifferentialBenchOptions {
  rom: Uint8Array;
  frames: number;
  input?: unknown;
  /** Кадры (0-based), на которых сравнить RAM; по умолчанию последний кадр. */
  snapshotFrames?: number[];
  region?: "ntsc" | "pal";
  cyclesPerFrame?: number;
  /** Лимит инструкций эмулятора; по умолчанию вычисляется с запасом на кадр. */
  maxSteps?: number;
  /** Использовать локальный кэш эталонных трасс (по умолчанию true). */
  useCache?: boolean;
  /** Каталог кэша внутри workspace/traces (по умолчанию traces/oracle-cache). */
  cacheDir?: string;
  maxRamDiffRanges?: number;
  maxAudioLagSamples?: number;
  alignmentWindowFrames?: number;
}

export function normalizeDifferentialSnapshotFrames(
  snapshotFrames: number[] | undefined,
  frames: number,
): number[] {
  const raw = snapshotFrames ?? [frames - 1];
  if (!Array.isArray(raw)) throw new Error("snapshotFrames must be an array of frame numbers");
  const unique: number[] = [];
  for (const frame of raw) {
    if (!Number.isInteger(frame) || frame < 0) {
      throw new Error("snapshotFrames entries must be non-negative integers");
    }
    if (frame >= frames) {
      throw new Error(`snapshot frame ${frame} is outside 0..${frames - 1}`);
    }
    if (!unique.includes(frame)) unique.push(frame);
  }
  return unique.sort((a, b) => a - b);
}

export async function runDifferentialBench(
  options: DifferentialBenchOptions,
  deps: DifferentialBenchDependencies = {},
): Promise<DifferentialBenchReport> {
  const { rom, frames } = options;
  if (!(rom instanceof Uint8Array) || rom.length === 0) {
    throw new Error("rom must be a non-empty Uint8Array");
  }
  if (!Number.isInteger(frames) || frames < 1 || frames > MAX_DIFFERENTIAL_FRAMES) {
    throw new Error(`frames must be an integer in 1..${MAX_DIFFERENTIAL_FRAMES}`);
  }
  const region = options.region ?? "ntsc";
  if (region !== "ntsc" && region !== "pal") throw new Error("region must be 'ntsc' or 'pal'");
  const cyclesPerFrame = options.cyclesPerFrame ?? cyclesPerFrameForRegion(region);
  if (!Number.isInteger(cyclesPerFrame) || cyclesPerFrame < 1) {
    throw new Error("cyclesPerFrame must be a positive integer");
  }
  if (
    options.maxSteps !== undefined &&
    (!Number.isInteger(options.maxSteps) || options.maxSteps < 1 || options.maxSteps > MAX_DIFFERENTIAL_STEPS)
  ) {
    throw new Error(`maxSteps must be an integer in 1..${MAX_DIFFERENTIAL_STEPS}`);
  }
  const maxRamDiffRanges = options.maxRamDiffRanges ?? DEFAULT_RAM_DIFF_MAX_RANGES;
  if (!Number.isInteger(maxRamDiffRanges) || maxRamDiffRanges < 1) {
    throw new Error("maxRamDiffRanges must be a positive integer");
  }
  const maxAudioLagSamples = options.maxAudioLagSamples ?? DEFAULT_AUDIO_MAX_LAG_SAMPLES;
  if (!Number.isInteger(maxAudioLagSamples) || maxAudioLagSamples < 0) {
    throw new Error("maxAudioLagSamples must be a non-negative integer");
  }
  const alignmentWindowFrames = options.alignmentWindowFrames ?? DEFAULT_ALIGNMENT_WINDOW_FRAMES;
  if (!Number.isInteger(alignmentWindowFrames) || alignmentWindowFrames < 1) {
    throw new Error("alignmentWindowFrames must be a positive integer");
  }
  const useCache = options.useCache !== false;
  if (options.cacheDir !== undefined && (typeof options.cacheDir !== "string" || options.cacheDir.trim().length === 0)) {
    throw new Error("cacheDir must be a non-empty string");
  }
  const snapshotFrames = normalizeDifferentialSnapshotFrames(options.snapshotFrames, frames);
  const rawInput = options.input ?? { schemaVersion: 1, events: [] };
  const inputScript = normalizeOracleInput(parseOracleInputScript(rawInput, frames));
  const request: OracleTraceCacheRequest = {
    romSha256: sha256HexBytes(rom),
    frames,
    input: inputScript,
    snapshotFrames,
  };

  const warnings: string[] = [];
  const fetched = await fetchOracleTraceWithCache(
    rom,
    request,
    { useCache, ...(options.cacheDir !== undefined ? { cacheDir: options.cacheDir } : {}) },
    deps,
  );
  warnings.push(...fetched.warnings);
  const oracleTrace = fetched.trace;

  const unsupportedButtons = collectUnsupportedInputButtons(inputScript);
  if (unsupportedButtons.length > 0) {
    warnings.push(
      `Input parity: RetroPad button(s) ${unsupportedButtons.join(", ")} are not representable in the emulator's 3-button controller and were ignored`,
    );
  }

  const inputMasks = buildOracleInputMaskTable(inputScript, frames);
  const inputFrames: EmulatorInputFrame[] = Array.from({ length: frames }, (_, frame) => ({
    controller1: retropadMaskToGenesisPadInput(inputMasks[frame]),
  }));
  const emulatorOptions: EmulatorOptions = {
    maxFrames: frames,
    maxSteps:
      options.maxSteps ??
      Math.min(MAX_DIFFERENTIAL_STEPS, Math.max(MIN_DEFAULT_MAX_STEPS, frames * DEFAULT_STEPS_PER_FRAME)),
    cyclesPerFrame,
    vdpRegion: region,
    exceptionMode: "vector",
    traceLimit: 0,
    captureVdpFrames: Array.from({ length: frames }, (_, frame) => frame),
    snapshots: snapshotFrames.map((frame) => ({ atFrame: frame + 1, label: `frame_${frame}` })),
    inputFrames,
    captureAudio: true,
    audioSampleRate: DEFAULT_BENCH_AUDIO_SAMPLE_RATE,
    hardwareTrace: {
      includeRamData: false,
      includeVdpDeltaData: false,
      ramSnapshots: [],
    },
  };
  const runEmulator = deps.runEmulator ?? runM68kEmulator;
  const emulatorResult = runEmulator(rom, emulatorOptions);
  warnings.push(...emulatorResult.warnings);

  const emulatorFrameDigests: OracleTraceFrameDigest[] = emulatorResult.vdpFrames.map((frame) => {
    const rgba = decodeBase64(frame.rgbaBase64);
    return {
      frame: frame.frame,
      width: frame.width,
      height: frame.height,
      sha256: sha256HexBytes(rgba),
    };
  });
  const frameReport = compareFrameDigests(oracleTrace.frames.digests, emulatorFrameDigests, frames);
  const ramReport = buildRamReport(oracleTrace.snapshots, emulatorResult.snapshots, {
    maxRanges: maxRamDiffRanges,
  });
  const audioReport = buildAudioReport(oracleTrace, emulatorResult, {
    maxLagSamples: maxAudioLagSamples,
    alignmentWindowFrames,
    emulatorSampleRate: DEFAULT_BENCH_AUDIO_SAMPLE_RATE,
  });

  const report: DifferentialBenchReport = {
    schemaVersion: DIFFERENTIAL_BENCH_SCHEMA_VERSION,
    format: DIFFERENTIAL_BENCH_FORMAT,
    source: { engine: "ai-gen-reverser", role: "emulator", version: DIFFERENTIAL_BENCH_SOURCE_VERSION },
    oracle: oracleTrace.oracle,
    rom: { size: rom.length, sha256: request.romSha256 },
    config: {
      frames,
      region,
      cyclesPerFrame,
      snapshotFrames,
      audioSampleRate: DEFAULT_BENCH_AUDIO_SAMPLE_RATE,
      inputEvents: inputScript.events.length,
    },
    emulator: {
      stopReason: emulatorResult.stopReason,
      halted: emulatorResult.halted,
      frames: emulatorResult.frames,
      steps: emulatorResult.steps,
      cycles: emulatorResult.cycles,
      capturedFrames: emulatorResult.vdpFrames.length,
    },
    frames: frameReport,
    ram: ramReport,
    audio: audioReport,
    cache: fetched.cache,
    warnings,
  };
  const validation = validateDifferentialReport(report);
  if (!validation.success) throw new DifferentialReportValidationError(validation.errors);
  return report;
}

export type { EmulatorResult, OracleRunResult };
