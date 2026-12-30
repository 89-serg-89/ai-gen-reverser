// Этап 11.4: дифференциальная эквивалентность рекомпилированного ядра на HLE
// против headless-оракула Genesis Plus GX на скриптах ввода и детерминированных
// fuzz-сценариях. Модуль живёт в dev-only oracle-зоне (импортирует runOracle).
// Отчёт версионируется zod-схемой, детерминирован и содержит SHA-256 contentHash.

import { z } from "zod";
import { canonicalJson, sha256Hex } from "@ai-gen-reverser/contracts/content-hash.js";
import { compileLinkedCore, type LinkedCoreCompileResult } from "../core/m68k-linked-core.js";
import { loadM68kWasmModule } from "../core/m68k-wasm-backend.js";
import {
  createM68kHleCoreFromWasm,
  runM68kHle,
  type M68kHleFallbackReport,
  type M68kHleRamSnapshot,
  type M68kHleRunResult,
} from "../core/m68k-hle-runtime.js";
import {
  buildOracleInputMaskTable,
  oracleInputScriptSchema,
  parseOracleInputScript,
  type OracleInputEvent,
  type OracleInputScript,
} from "./oracle-input.js";
import { runOracle, type OracleRunOptions, type OracleRunResult } from "./headless-oracle.js";
import {
  collectUnsupportedInputButtons,
  compareFrameDigests,
  diffAudioPcm,
  diffRamBytes,
  retropadMaskToGenesisPadInput,
  type RamBytesDiff,
} from "./differential-bench.js";

export const EQUIVALENCE_SCHEMA_VERSION = 1 as const;
export const EQUIVALENCE_FORMAT = "m68k-equivalence" as const;
export const EQUIVALENCE_GENERATOR = "ai-gen-reverser/m68k-equivalence" as const;
export const EQUIVALENCE_GENERATOR_VERSION = "0.1.0" as const;

export const DEFAULT_EQUIVALENCE_FRAMES = 30;
export const MAX_EQUIVALENCE_FRAMES = 600;
export const DEFAULT_EQUIVALENCE_FUZZ_SCENARIOS = 2;
export const MAX_EQUIVALENCE_FUZZ_SCENARIOS = 32;
export const DEFAULT_EQUIVALENCE_FUZZ_SEED = 0x5eed;
export const DEFAULT_EQUIVALENCE_MAX_STEPS = 20_000_000;
export const MIN_EQUIVALENCE_MAX_STEPS = 1_000_000;
export const MAX_EQUIVALENCE_MAX_STEPS = 50_000_000;
export const STEPS_PER_EQUIVALENCE_FRAME = 250_000;
export const DEFAULT_EQUIVALENCE_MAX_RAM_DIFF_RANGES = 64;
export const MAX_EQUIVALENCE_SCRIPTS = 16;
export const DEFAULT_EQUIVALENCE_AUDIO_SAMPLE_RATE = 44100;

/**
 * Этап 12.6: объективные допуски аудио-эквивалентности. Звук HLE — детерминированная
 * sample-based модель YM2612/SN76489/DAC, поэтому побайтовое равенство PCM с оракулом
 * не является критерием: сравниваются частота, число кадров, RMS, огибающая по кадрам
 * и кросс-корреляция формы с выравниванием по лагу. SHA-256 остаётся диагностикой.
 */
export const EQUIVALENCE_AUDIO_TOLERANCE = {
  framesRelative: 0.005,
  framesMinSlack: 2,
  rmsRatioMin: 0.6,
  rmsRatioMax: 1.6,
  envelopeCorrelationMin: 0.5,
  lagCorrelationMin: 0.5,
  silenceRmsThreshold: 1,
} as const;

const sha256Pattern = /^[0-9a-f]{64}$/;

const FUZZ_BUTTONS = ["up", "down", "left", "right", "a", "b"] as const;

export type EquivalenceScenarioKind = "idle" | "script" | "fuzz";
export type EquivalenceVerdict = "equivalent" | "partial" | "divergent";

export interface EquivalenceOracleInfo {
  id: string;
  engine: string;
  packageVersion: string;
  libraryName: string;
  libraryVersion: string;
  apiVersion: number;
  wasmSha256: string;
  glueSha256: string;
}

export interface EquivalenceScriptInput {
  id?: string;
  input: unknown;
}

export interface EquivalenceFuzzOptions {
  scenarios?: number;
  seed?: number;
}

export interface EquivalenceBenchOptions {
  rom: Uint8Array;
  frames?: number;
  region?: "ntsc" | "pal";
  scripts?: EquivalenceScriptInput[];
  fuzz?: boolean | EquivalenceFuzzOptions;
  snapshotFrames?: number[];
  includeAudio?: boolean;
  maxSteps?: number;
  maxRamDiffRanges?: number;
}

export interface EquivalenceBenchDependencies {
  /** Подмена запуска оракула (для тестов без установленного эталона). */
  runOracle?: (options: OracleRunOptions) => Promise<OracleRunResult>;
}

export interface EquivalenceScenarioSpec {
  id: string;
  kind: EquivalenceScenarioKind;
  seed: number | null;
  input: OracleInputScript;
}

export interface EquivalenceFrameSide {
  width: number;
  height: number;
  sha256: string;
}

export interface EquivalenceFrameEntry {
  frame: number;
  match: boolean;
  oracle: EquivalenceFrameSide | null;
  hle: EquivalenceFrameSide | null;
}

export interface EquivalenceFramesReport {
  requested: number;
  compared: number;
  matched: number;
  ratio: number;
  firstDivergence: EquivalenceFrameEntry | null;
  entries: EquivalenceFrameEntry[];
}

export interface EquivalenceByteRange {
  offset: number;
  length: number;
}

export interface EquivalenceRamSide {
  size: number;
  sha256: string;
}

export interface EquivalenceRamSnapshot {
  frame: number;
  status: "compared" | "missing-oracle" | "missing-hle";
  oracle: EquivalenceRamSide | null;
  hle: EquivalenceRamSide | null;
  sizeMatch: boolean;
  differingBytes: number;
  firstDifference: number | null;
  ranges: EquivalenceByteRange[];
  rangesTruncated: boolean;
}

export interface EquivalenceRamReport {
  snapshots: EquivalenceRamSnapshot[];
  compared: number;
  matched: number;
  ratio: number;
  firstDivergentFrame: number | null;
  totalDifferingBytes: number;
}

export interface EquivalenceAudioSide {
  sampleRate: number;
  channels: 2;
  frames: number;
  bytes: number;
  sha256: string;
}

export interface EquivalenceAudioToleranceReport {
  framesRelative: number;
  framesMinSlack: number;
  rmsRatioMin: number;
  rmsRatioMax: number;
  envelopeCorrelationMin: number;
  lagCorrelationMin: number;
  silenceRmsThreshold: number;
}

export interface EquivalenceAudioEnvelopeReport {
  /** Число видеокадров (бакетов) в огибающей. */
  frames: number;
  correlation: number;
  firstAudibleFrame: {
    oracle: number | null;
    hle: number | null;
  };
}

export interface EquivalenceAudioAlignmentReport {
  bestLagSamples: number;
  correlation: number;
  windowStartSample: number;
  windowFrames: number;
}

export interface EquivalenceAudioMetricsReport {
  comparedFrames: number;
  /** RMS в единицах Int16-сэмплов (LPCM), усреднённый по обоим каналам. */
  rmsOracle: number;
  rmsHle: number;
  rmsRatio: number;
  maxAbsDelta: number;
  meanAbsDelta: number;
  envelope: EquivalenceAudioEnvelopeReport;
  alignment: EquivalenceAudioAlignmentReport;
}

export interface EquivalenceAudioReport {
  oracle: EquivalenceAudioSide;
  hle: EquivalenceAudioSide;
  equal: boolean;
  framesRatio: number;
  tolerance: EquivalenceAudioToleranceReport;
  metrics: EquivalenceAudioMetricsReport;
  /** Причины, по которым `equal = false` (пусто при эквивалентном аудио). */
  reasons: string[];
}

export interface EquivalenceFallbackReport {
  used: boolean;
  instructions: number;
  reasons: string[];
  triggers: Record<string, number>;
  ranges: Array<{ startAddress: number; endAddress: number }>;
  selfModifiedRam: boolean;
}

export interface EquivalenceExecutionReport {
  stopReason: string;
  halted: boolean;
  frames: number;
  steps: number;
  cycles: number;
  interrupts: number;
  exceptions: number;
  vdpFramesCaptured: number;
  fallback: EquivalenceFallbackReport;
  warnings: string[];
}

export interface EquivalenceScenarioReport {
  id: string;
  kind: EquivalenceScenarioKind;
  seed: number | null;
  input: OracleInputScript;
  inputEvents: number;
  verdict: EquivalenceVerdict;
  mismatches: string[];
  frames: EquivalenceFramesReport;
  ram: EquivalenceRamReport;
  audio: EquivalenceAudioReport | null;
  execution: EquivalenceExecutionReport;
}

export interface EquivalenceSummaryReport {
  scenarios: number;
  equivalent: number;
  partial: number;
  divergent: number;
  framesCompared: number;
  framesMatched: number;
  frameMatchRatio: number;
  ramSnapshotsCompared: number;
  ramSnapshotsMatched: number;
  ramMatchRatio: number;
  audioCompared: number;
  audioEqual: number;
  fallbackScenarios: number;
  fallbackInstructions: number;
  totalSteps: number;
  totalCycles: number;
  fullyEquivalent: boolean;
}

export interface EquivalenceBenchReport {
  schemaVersion: typeof EQUIVALENCE_SCHEMA_VERSION;
  format: typeof EQUIVALENCE_FORMAT;
  generator: typeof EQUIVALENCE_GENERATOR;
  generatorVersion: typeof EQUIVALENCE_GENERATOR_VERSION;
  oracle: EquivalenceOracleInfo;
  rom: { size: number; sha256: string };
  config: {
    frames: number;
    region: "ntsc" | "pal";
    snapshotFrames: number[];
    includeAudio: boolean;
    maxSteps: number;
    fuzz: { enabled: boolean; scenarios: number; seed: number };
  };
  core: {
    entryAddress: number;
    functions: number;
    instructions: number;
    codeRegions: number;
    jumpTables: number;
    indirectSites: number;
    dataSegments: number;
    ramFunctions: number;
    typescriptBytes: number;
    wasmBytes: number;
  };
  scenarios: EquivalenceScenarioReport[];
  summary: EquivalenceSummaryReport;
  warnings: string[];
  contentHash: string;
}

export class EquivalenceBenchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EquivalenceBenchError";
  }
}

export class EquivalenceReportValidationError extends EquivalenceBenchError {
  readonly issues: string[];
  constructor(issues: string[]) {
    super(`Invalid m68k-equivalence report: ${issues.join("; ")}`);
    this.name = "EquivalenceReportValidationError";
    this.issues = issues;
  }
}

function roundRatio(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const rounded = Math.round(value * 1_000_000) / 1_000_000;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function sha256HexBytes(bytes: Uint8Array): string {
  return sha256Hex(bytes);
}

function decodeBase64(value: string): Uint8Array {
  return new Uint8Array(Buffer.from(value, "base64"));
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Детерминированный fuzz-скрипт RetroPad: только кнопки 3-кнопочного контроллера. */
export function buildEquivalenceFuzzInput(
  seed: number,
  frames: number,
): OracleInputScript {
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) {
    throw new EquivalenceBenchError("fuzz seed must be an integer in 0..4294967295");
  }
  if (!Number.isInteger(frames) || frames < 1 || frames > MAX_EQUIVALENCE_FRAMES) {
    throw new EquivalenceBenchError(`frames must be an integer in 1..${MAX_EQUIVALENCE_FRAMES}`);
  }
  const rng = mulberry32(seed);
  const events: OracleInputEvent[] = [];
  let frame = 0;
  while (frame < frames) {
    const buttons = FUZZ_BUTTONS.filter(() => rng() < 0.3);
    events.push({ frame, buttons: [...buttons] });
    frame += 1 + Math.floor(rng() * 6);
  }
  return parseOracleInputScript({ schemaVersion: 1, events }, frames);
}

function normalizeEquivalenceSnapshotFrames(
  raw: number[] | undefined,
  frames: number,
): number[] {
  const list = raw ?? [frames - 1];
  if (!Array.isArray(list)) throw new EquivalenceBenchError("snapshotFrames must be an array of frame numbers");
  const unique: number[] = [];
  for (const frame of list) {
    if (!Number.isInteger(frame) || frame < 0) {
      throw new EquivalenceBenchError("snapshotFrames entries must be non-negative integers");
    }
    if (frame >= frames) {
      throw new EquivalenceBenchError(`snapshot frame ${frame} is outside 0..${frames - 1}`);
    }
    if (!unique.includes(frame)) unique.push(frame);
  }
  if (unique.length === 0) {
    throw new EquivalenceBenchError("snapshotFrames must contain at least one frame");
  }
  return unique.sort((a, b) => a - b);
}

function normalizeFuzzOptions(
  raw: boolean | EquivalenceFuzzOptions | undefined,
): { enabled: boolean; scenarios: number; seed: number } {
  if (raw === false) return { enabled: false, scenarios: 0, seed: DEFAULT_EQUIVALENCE_FUZZ_SEED };
  if (raw === undefined || raw === true) {
    return {
      enabled: true,
      scenarios: DEFAULT_EQUIVALENCE_FUZZ_SCENARIOS,
      seed: DEFAULT_EQUIVALENCE_FUZZ_SEED,
    };
  }
  if (typeof raw !== "object" || raw === null) {
    throw new EquivalenceBenchError("fuzz must be a boolean or { scenarios, seed }");
  }
  const scenarios = raw.scenarios ?? DEFAULT_EQUIVALENCE_FUZZ_SCENARIOS;
  const seed = raw.seed ?? DEFAULT_EQUIVALENCE_FUZZ_SEED;
  if (!Number.isInteger(scenarios) || scenarios < 0 || scenarios > MAX_EQUIVALENCE_FUZZ_SCENARIOS) {
    throw new EquivalenceBenchError(
      `fuzz.scenarios must be an integer in 0..${MAX_EQUIVALENCE_FUZZ_SCENARIOS}`,
    );
  }
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) {
    throw new EquivalenceBenchError("fuzz.seed must be an integer in 0..4294967295");
  }
  return { enabled: scenarios > 0, scenarios, seed };
}

function normalizeScenarios(
  frames: number,
  scripts: EquivalenceScriptInput[] | undefined,
  fuzz: { enabled: boolean; scenarios: number; seed: number },
): { idle: EquivalenceScenarioSpec; scenarios: EquivalenceScenarioSpec[]; warnings: string[] } {
  const warnings: string[] = [];
  const idle: EquivalenceScenarioSpec = {
    id: "idle",
    kind: "idle",
    seed: null,
    input: parseOracleInputScript({ schemaVersion: 1, events: [] }, frames),
  };
  const scenarios: EquivalenceScenarioSpec[] = [idle];
  const ids = new Set<string>([idle.id]);
  if (scripts !== undefined && !Array.isArray(scripts)) {
    throw new EquivalenceBenchError("scripts must be an array of { id?, input }");
  }
  if ((scripts?.length ?? 0) > MAX_EQUIVALENCE_SCRIPTS) {
    throw new EquivalenceBenchError(`scripts supports at most ${MAX_EQUIVALENCE_SCRIPTS} entries`);
  }
  for (const [index, entry] of (scripts ?? []).entries()) {
    if (typeof entry !== "object" || entry === null || !("input" in entry)) {
      throw new EquivalenceBenchError(`scripts[${index}] must be an object with input`);
    }
    const id = entry.id ?? `script-${index + 1}`;
    if (typeof id !== "string" || id.trim().length === 0 || id.length > 120) {
      throw new EquivalenceBenchError(`scripts[${index}].id must be a non-empty string up to 120 chars`);
    }
    if (!/^[A-Za-z0-9._:-]+$/.test(id)) {
      throw new EquivalenceBenchError(`scripts[${index}].id contains unsupported characters`);
    }
    if (ids.has(id)) throw new EquivalenceBenchError(`duplicate scenario id '${id}'`);
    ids.add(id);
    let input: OracleInputScript;
    try {
      input = parseOracleInputScript(entry.input, frames);
    } catch (error) {
      throw new EquivalenceBenchError(
        `scripts[${index}] is invalid: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    scenarios.push({ id, kind: "script", seed: null, input });
  }
  for (let index = 0; index < fuzz.scenarios; index++) {
    const id = `fuzz-${index + 1}`;
    if (ids.has(id)) {
      throw new EquivalenceBenchError(`script id '${id}' collides with fuzz scenario id; rename the script`);
    }
    ids.add(id);
    const seed = (fuzz.seed ^ Math.imul(index + 1, 0x9e3779b1)) >>> 0;
    scenarios.push({
      id,
      kind: "fuzz",
      seed,
      input: buildEquivalenceFuzzInput(seed, frames),
    });
  }
  if (scripts !== undefined && scripts.length > 0) {
    const unsupported = new Set<string>();
    for (const scenario of scenarios) {
      for (const button of collectUnsupportedInputButtons(scenario.input)) unsupported.add(button);
    }
    if (unsupported.size > 0) {
      warnings.push(
        `Input parity: RetroPad button(s) ${[...unsupported].join(", ")} are not representable in the HLE 3-button controller and were ignored`,
      );
    }
  }
  return { idle, scenarios, warnings };
}

function buildEquivalenceOracleInfo(result: OracleRunResult): EquivalenceOracleInfo {
  return {
    id: result.oracle.id,
    engine: result.oracle.engine,
    packageVersion: result.oracle.package.version,
    libraryName: result.oracle.core.libraryName,
    libraryVersion: result.oracle.core.libraryVersion,
    apiVersion: result.oracle.core.apiVersion,
    wasmSha256: result.oracle.observed.wasmSha256,
    glueSha256: result.oracle.observed.glueSha256,
  };
}

function buildFrameDigests(hle: M68kHleRunResult): Array<{
  frame: number;
  width: number;
  height: number;
  sha256: string;
}> {
  return hle.vdpFrames.map((frame) => ({
    frame: frame.frame,
    width: frame.width,
    height: frame.height,
    sha256: sha256HexBytes(decodeBase64(frame.rgbaBase64)),
  }));
}

function compareFramesReport(
  oracleDigests: ReadonlyArray<{ frame: number; width: number; height: number; sha256: string }>,
  hleDigests: ReadonlyArray<{ frame: number; width: number; height: number; sha256: string }>,
  frames: number,
): EquivalenceFramesReport {
  const raw = compareFrameDigests(oracleDigests, hleDigests, frames);
  const entries: EquivalenceFrameEntry[] = raw.entries.map((entry) => ({
    frame: entry.frame,
    match: entry.match,
    oracle: entry.oracle ? { ...entry.oracle } : null,
    hle: entry.emulator ? { ...entry.emulator } : null,
  }));
  const first = raw.firstDivergence;
  return {
    requested: frames,
    compared: raw.compared,
    matched: raw.matched,
    ratio: raw.compared > 0 ? roundRatio(raw.matched / raw.compared) : 0,
    firstDivergence: first
      ? {
          frame: first.frame,
          match: false,
          oracle: first.oracle ? { ...first.oracle } : null,
          hle: first.emulator ? { ...first.emulator } : null,
        }
      : null,
    entries,
  };
}

function compareRamReport(
  oracleSnapshots: OracleRunResult["snapshots"],
  hleSnapshots: M68kHleRamSnapshot[],
  snapshotFrames: number[],
  maxRanges: number,
): EquivalenceRamReport {
  const oracleByFrame = new Map(oracleSnapshots.map((snapshot) => [snapshot.frame, snapshot]));
  const hleByFrame = new Map(hleSnapshots.map((snapshot) => [snapshot.frame, snapshot]));
  const snapshots: EquivalenceRamSnapshot[] = [];
  let compared = 0;
  let matched = 0;
  let firstDivergentFrame: number | null = null;
  let totalDifferingBytes = 0;
  for (const frame of snapshotFrames) {
    const oracleSnapshot = oracleByFrame.get(frame);
    const hleSnapshot = hleByFrame.get(frame);
    const oracle =
      oracleSnapshot?.ram.sha256 && oracleSnapshot.ram.base64
        ? { size: oracleSnapshot.ram.size, sha256: oracleSnapshot.ram.sha256 }
        : oracleSnapshot
          ? { size: oracleSnapshot.ram.size, sha256: oracleSnapshot.ram.sha256 ?? sha256HexBytes(new Uint8Array(0)) }
          : null;
    const hle = hleSnapshot ? { size: hleSnapshot.size, sha256: hleSnapshot.sha256 } : null;
    if (!oracle || !oracleSnapshot?.ram.base64) {
      if (firstDivergentFrame === null) firstDivergentFrame = frame;
      snapshots.push({
        frame,
        status: "missing-oracle",
        oracle,
        hle,
        sizeMatch: false,
        differingBytes: 0,
        firstDifference: null,
        ranges: [],
        rangesTruncated: false,
      });
      continue;
    }
    if (!hle || !hleSnapshot) {
      if (firstDivergentFrame === null) firstDivergentFrame = frame;
      snapshots.push({
        frame,
        status: "missing-hle",
        oracle,
        hle,
        sizeMatch: false,
        differingBytes: 0,
        firstDifference: null,
        ranges: [],
        rangesTruncated: false,
      });
      continue;
    }
    const oracleBytes = decodeBase64(oracleSnapshot.ram.base64);
    const hleBytes = decodeBase64(hleSnapshot.base64);
    const diff: RamBytesDiff = diffRamBytes(oracleBytes, hleBytes, { maxRanges });
    const sizeMatch = oracleBytes.length === hleBytes.length;
    compared++;
    if (sizeMatch && diff.differingBytes === 0) matched++;
    else if (firstDivergentFrame === null) firstDivergentFrame = frame;
    totalDifferingBytes += diff.differingBytes;
    snapshots.push({
      frame,
      status: "compared",
      oracle,
      hle,
      sizeMatch,
      differingBytes: diff.differingBytes,
      firstDifference: diff.firstDifference,
      ranges: diff.ranges,
      rangesTruncated: diff.rangesTruncated,
    });
  }
  return {
    snapshots,
    compared,
    matched,
    ratio: compared > 0 ? roundRatio(matched / compared) : 0,
    firstDivergentFrame,
    totalDifferingBytes,
  };
}

function readPcmInt16Le(bytes: Uint8Array, offset: number): number {
  const low = bytes[offset] ?? 0;
  const high = bytes[offset + 1] ?? 0;
  return (((low | (high << 8)) << 16) >> 16);
}

function decodeOracleAudioPcm(audio: OracleRunResult["audio"]): Uint8Array {
  if (!audio.wavBase64) {
    throw new EquivalenceBenchError("includeAudio requires oracle WAV PCM (includeAudioWav: true)");
  }
  const wav = Buffer.from(audio.wavBase64, "base64");
  if (wav.length < 44) throw new EquivalenceBenchError(`oracle WAV is too short (${wav.length} bytes)`);
  if (wav.toString("ascii", 0, 4) !== "RIFF" || wav.toString("ascii", 8, 12) !== "WAVE") {
    throw new EquivalenceBenchError("oracle WAV has invalid RIFF/WAVE header");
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
      throw new EquivalenceBenchError(`oracle WAV has malformed '${chunkId}' chunk at offset ${offset}`);
    }
    offset = next;
  }
  if (dataOffset < 0) {
    throw new EquivalenceBenchError("oracle WAV has no data chunk");
  }
  if (wav.length < dataOffset + dataBytes) {
    throw new EquivalenceBenchError(
      `oracle WAV truncated: expected ${dataOffset + dataBytes} bytes, got ${wav.length}`,
    );
  }
  if (dataBytes !== audio.bytes) {
    throw new EquivalenceBenchError(`oracle WAV PCM ${dataBytes} bytes != reported ${audio.bytes}`);
  }
  return new Uint8Array(wav.buffer, wav.byteOffset + dataOffset, dataBytes);
}

function computeRmsEnvelope(pcm: Uint8Array, videoFrames: number): number[] {
  const totalFrames = Math.floor(pcm.length / 4);
  const buckets = Math.max(1, videoFrames);
  const envelope: number[] = [];
  for (let bucket = 0; bucket < buckets; bucket++) {
    const start = Math.floor((bucket * totalFrames) / buckets);
    const end = Math.floor(((bucket + 1) * totalFrames) / buckets);
    let sumSq = 0;
    let count = 0;
    for (let frame = start; frame < end; frame++) {
      const offset = frame * 4;
      const left = readPcmInt16Le(pcm, offset);
      const right = readPcmInt16Le(pcm, offset + 2);
      sumSq += left * left + right * right;
      count += 2;
    }
    envelope.push(count > 0 ? Math.sqrt(sumSq / count) : 0);
  }
  return envelope;
}

function pearsonCorrelation(a: readonly number[], b: readonly number[]): number {
  const length = Math.min(a.length, b.length);
  if (length === 0) return 0;
  let meanA = 0;
  let meanB = 0;
  for (let index = 0; index < length; index++) {
    meanA += a[index]!;
    meanB += b[index]!;
  }
  meanA /= length;
  meanB /= length;
  let sumAB = 0;
  let sumAA = 0;
  let sumBB = 0;
  for (let index = 0; index < length; index++) {
    const da = a[index]! - meanA;
    const db = b[index]! - meanB;
    sumAB += da * db;
    sumAA += da * da;
    sumBB += db * db;
  }
  if (sumAA <= 0 || sumBB <= 0) return 0;
  return sumAB / Math.sqrt(sumAA * sumBB);
}

function buildAudioReport(
  oracle: OracleRunResult["audio"],
  hle: M68kHleRunResult["audio"],
  videoFrames: number,
): EquivalenceAudioReport | null {
  if (!hle) return null;
  const tolerance: EquivalenceAudioToleranceReport = { ...EQUIVALENCE_AUDIO_TOLERANCE };
  const oracleSide: EquivalenceAudioSide = {
    sampleRate: oracle.sampleRate,
    channels: 2,
    frames: oracle.frames,
    bytes: oracle.bytes,
    sha256: oracle.sha256,
  };
  const hleSide: EquivalenceAudioSide = {
    sampleRate: hle.sampleRate,
    channels: 2,
    frames: hle.frames,
    bytes: hle.bytes,
    sha256: hle.sha256,
  };
  const oraclePcm = decodeOracleAudioPcm(oracle);
  const hlePcm = new Uint8Array(Buffer.from(hle.pcmBase64, "base64"));
  // maxLag 2048 сэмплов (~46 мс при 44.1 кГц), окно 4096 сэмплов — как в differential-bench.
  const pcmDiff = diffAudioPcm(oraclePcm, hlePcm, {
    maxLagSamples: 2048,
    alignmentWindowFrames: 4096,
  });
  const oracleEnvelope = computeRmsEnvelope(oraclePcm, videoFrames);
  const hleEnvelope = computeRmsEnvelope(hlePcm, videoFrames);
  const envelopeThreshold = tolerance.silenceRmsThreshold;
  const oracleEnvelopeSilent = oracleEnvelope.every((value) => value <= envelopeThreshold);
  const hleEnvelopeSilent = hleEnvelope.every((value) => value <= envelopeThreshold);
  let envelopeCorrelation: number;
  if (oracleEnvelopeSilent && hleEnvelopeSilent) envelopeCorrelation = 1;
  else if (oracleEnvelopeSilent !== hleEnvelopeSilent) envelopeCorrelation = 0;
  else envelopeCorrelation = roundRatio(pearsonCorrelation(oracleEnvelope, hleEnvelope));
  const firstAudible = (envelope: number[]): number | null => {
    const index = envelope.findIndex((value) => value > envelopeThreshold);
    return index >= 0 ? index : null;
  };
  const bothSilent =
    pcmDiff.rmsOracle <= tolerance.silenceRmsThreshold &&
    pcmDiff.rmsEmulator <= tolerance.silenceRmsThreshold;

  const reasons: string[] = [];
  if (oracleSide.sampleRate !== hleSide.sampleRate) reasons.push("sample-rate");
  const allowedFrameDelta = Math.max(
    tolerance.framesMinSlack,
    Math.ceil(oracleSide.frames * tolerance.framesRelative),
  );
  if (Math.abs(hleSide.frames - oracleSide.frames) > allowedFrameDelta) reasons.push("frames");
  let rmsRatio = 1;
  if (bothSilent) {
    rmsRatio = 1;
  } else if (
    pcmDiff.rmsOracle <= tolerance.silenceRmsThreshold ||
    pcmDiff.rmsEmulator <= tolerance.silenceRmsThreshold
  ) {
    rmsRatio = 0;
    reasons.push("rms");
  } else {
    rmsRatio = roundRatio(pcmDiff.rmsEmulator / pcmDiff.rmsOracle);
    if (rmsRatio < tolerance.rmsRatioMin || rmsRatio > tolerance.rmsRatioMax) reasons.push("rms");
  }
  if (envelopeCorrelation < tolerance.envelopeCorrelationMin) reasons.push("envelope");
  const alignmentCorrelation = bothSilent ? 1 : roundRatio(pcmDiff.alignment.correlation);
  if (alignmentCorrelation < tolerance.lagCorrelationMin) reasons.push("waveform");
  const equal = reasons.length === 0;
  return {
    oracle: oracleSide,
    hle: hleSide,
    equal,
    framesRatio: oracleSide.frames > 0 ? roundRatio(hleSide.frames / oracleSide.frames) : 0,
    tolerance,
    metrics: {
      comparedFrames: pcmDiff.comparedFrames,
      rmsOracle: pcmDiff.rmsOracle,
      rmsHle: pcmDiff.rmsEmulator,
      rmsRatio,
      maxAbsDelta: pcmDiff.maxAbsDelta,
      meanAbsDelta: pcmDiff.meanAbsDelta,
      envelope: {
        frames: Math.max(1, videoFrames),
        correlation: envelopeCorrelation,
        firstAudibleFrame: {
          oracle: firstAudible(oracleEnvelope),
          hle: firstAudible(hleEnvelope),
        },
      },
      alignment: {
        bestLagSamples: pcmDiff.alignment.bestLagSamples,
        correlation: alignmentCorrelation,
        windowStartSample: pcmDiff.alignment.windowStartSample,
        windowFrames: pcmDiff.alignment.windowFrames,
      },
    },
    reasons,
  };
}

function mapFallbackReport(report: M68kHleFallbackReport): EquivalenceFallbackReport {
  return {
    used: report.used,
    instructions: report.instructions,
    reasons: [...report.reasons],
    triggers: { ...report.triggers },
    ranges: report.ranges.map((range) => ({ ...range })),
    selfModifiedRam: report.selfModifiedRam,
  };
}

function classifyScenario(
  frames: EquivalenceFramesReport,
  ram: EquivalenceRamReport,
  audio: EquivalenceAudioReport | null,
  fallback: EquivalenceFallbackReport,
): { verdict: EquivalenceVerdict; mismatches: string[] } {
  const mismatches: string[] = [];
  const framesOk = frames.compared > 0 && frames.matched === frames.compared;
  const snapshotsOk = ram.snapshots.every((snapshot) => snapshot.status === "compared");
  const ramOk = ram.compared > 0 && ram.matched === ram.compared && snapshotsOk;
  if (frames.compared === 0 || frames.matched < frames.compared) mismatches.push("frames");
  if (!ramOk) mismatches.push("ram");
  if (audio && !audio.equal) mismatches.push("audio");
  if (ram.snapshots.some((snapshot) => snapshot.status !== "compared")) {
    mismatches.push("missing-ram-snapshot");
  }
  if (fallback.used) mismatches.push("fallback-dynamic");
  let verdict: EquivalenceVerdict;
  if (framesOk && ramOk) verdict = "equivalent";
  else if (frames.matched > 0 || ram.matched > 0) verdict = "partial";
  else verdict = "divergent";
  return { verdict, mismatches };
}

function oracleInputToHleInputFrames(
  script: OracleInputScript,
  frames: number,
): Array<{ controller1: ReturnType<typeof retropadMaskToGenesisPadInput> }> {
  const masks = buildOracleInputMaskTable(script, frames);
  return Array.from({ length: frames }, (_, frame) => ({
    controller1: retropadMaskToGenesisPadInput(masks[frame] ?? 0),
  }));
}

function runHleScenario(
  rom: Uint8Array,
  compiled: LinkedCoreCompileResult,
  hleCore: ReturnType<typeof createM68kHleCoreFromWasm>,
  scenario: EquivalenceScenarioSpec,
  options: {
    frames: number;
    region: "ntsc" | "pal";
    snapshotFrames: number[];
    includeAudio: boolean;
    maxSteps: number;
  },
): M68kHleRunResult {
  const inputFrames = oracleInputToHleInputFrames(scenario.input, options.frames);
  const ramCodeRanges = compiled.linked.functions
    .filter((fn) => fn.region === "ram")
    .map((fn) => ({ startAddress: fn.entryAddress, endAddress: fn.endAddress }));
  return runM68kHle(rom, hleCore, {
    maxFrames: options.frames,
    maxSteps: options.maxSteps,
    region: options.region,
    inputFrames,
    captureVdpFrames: Array.from({ length: options.frames }, (_, frame) => frame),
    captureRamFrames: options.snapshotFrames,
    captureAudio: options.includeAudio,
    audioSampleRate: DEFAULT_EQUIVALENCE_AUDIO_SAMPLE_RATE,
    exceptionMode: "vector",
    fallback: true,
    ramCodeRanges,
    sentinelReturn: false,
  });
}

export async function runEquivalenceBench(
  options: EquivalenceBenchOptions,
  deps: EquivalenceBenchDependencies = {},
): Promise<EquivalenceBenchReport> {
  const { rom } = options;
  if (!(rom instanceof Uint8Array) || rom.length === 0) {
    throw new EquivalenceBenchError("rom must be a non-empty Uint8Array");
  }
  const frames = options.frames ?? DEFAULT_EQUIVALENCE_FRAMES;
  if (!Number.isInteger(frames) || frames < 1 || frames > MAX_EQUIVALENCE_FRAMES) {
    throw new EquivalenceBenchError(`frames must be an integer in 1..${MAX_EQUIVALENCE_FRAMES}`);
  }
  const region = options.region ?? "ntsc";
  if (region !== "ntsc" && region !== "pal") {
    throw new EquivalenceBenchError("region must be 'ntsc' or 'pal'");
  }
  const snapshotFrames = normalizeEquivalenceSnapshotFrames(options.snapshotFrames, frames);
  const includeAudio = options.includeAudio !== false;
  if (options.includeAudio !== undefined && typeof options.includeAudio !== "boolean") {
    throw new EquivalenceBenchError("includeAudio must be a boolean");
  }
  const maxSteps =
    options.maxSteps ??
    Math.min(
      DEFAULT_EQUIVALENCE_MAX_STEPS,
      Math.max(MIN_EQUIVALENCE_MAX_STEPS, frames * STEPS_PER_EQUIVALENCE_FRAME),
    );
  if (
    !Number.isInteger(maxSteps) ||
    maxSteps < 1 ||
    maxSteps > MAX_EQUIVALENCE_MAX_STEPS
  ) {
    throw new EquivalenceBenchError(
      `maxSteps must be an integer in 1..${MAX_EQUIVALENCE_MAX_STEPS}`,
    );
  }
  const maxRamDiffRanges = options.maxRamDiffRanges ?? DEFAULT_EQUIVALENCE_MAX_RAM_DIFF_RANGES;
  if (!Number.isInteger(maxRamDiffRanges) || maxRamDiffRanges < 1) {
    throw new EquivalenceBenchError("maxRamDiffRanges must be a positive integer");
  }
  const fuzzConfig = normalizeFuzzOptions(options.fuzz);
  const normalized = normalizeScenarios(frames, options.scripts, fuzzConfig);
  const warnings = [...normalized.warnings];

  const compiled = compileLinkedCore(rom);
  const wasmCore = loadM68kWasmModule(compiled.wasm);
  const hleCore = createM68kHleCoreFromWasm(wasmCore);
  const oracleRunner = deps.runOracle ?? runOracle;

  const scenarios: EquivalenceScenarioReport[] = [];
  let oracleInfo: EquivalenceOracleInfo | null = null;

  for (const scenario of normalized.scenarios) {
    const hle = runHleScenario(rom, compiled, hleCore, scenario, {
      frames,
      region,
      snapshotFrames,
      includeAudio,
      maxSteps,
    });
    const oracleResult = await oracleRunner({
      rom,
      frames,
      input: scenario.input,
      snapshotFrames,
      includeMemoryData: true,
      includeAudioWav: includeAudio,
    });
    if (!oracleInfo) oracleInfo = buildEquivalenceOracleInfo(oracleResult);
    const framesReport = compareFramesReport(
      oracleResult.frames.digests,
      buildFrameDigests(hle),
      frames,
    );
    const ramReport = compareRamReport(
      oracleResult.snapshots,
      hle.ramSnapshots,
      snapshotFrames,
      maxRamDiffRanges,
    );
    const audioReport = includeAudio
      ? buildAudioReport(oracleResult.audio, hle.audio, frames)
      : null;
    const fallback = mapFallbackReport(hle.fallback);
    const { verdict, mismatches } = classifyScenario(
      framesReport,
      ramReport,
      audioReport,
      fallback,
    );
    if (ramReport.snapshots.some((snapshot) => snapshot.status === "missing-hle")) {
      warnings.push(
        `Scenario ${scenario.id}: HLE did not reach RAM snapshot frame(s) ${ramReport.snapshots
          .filter((snapshot) => snapshot.status === "missing-hle")
          .map((snapshot) => snapshot.frame)
          .join(", ")}`,
      );
    }
    scenarios.push({
      id: scenario.id,
      kind: scenario.kind,
      seed: scenario.seed,
      input: scenario.input,
      inputEvents: scenario.input.events.length,
      verdict,
      mismatches,
      frames: framesReport,
      ram: ramReport,
      audio: audioReport,
      execution: {
        stopReason: hle.stopReason,
        halted: hle.halted,
        frames: hle.frames,
        steps: hle.steps,
        cycles: hle.cycles,
        interrupts: hle.interrupts.length,
        exceptions: hle.exceptions.length,
        vdpFramesCaptured: hle.vdpFrames.length,
        fallback,
        warnings: hle.warnings,
      },
    });
  }

  const framesCompared = scenarios.reduce((sum, s) => sum + s.frames.compared, 0);
  const framesMatched = scenarios.reduce((sum, s) => sum + s.frames.matched, 0);
  const ramSnapshotsCompared = scenarios.reduce((sum, s) => sum + s.ram.compared, 0);
  const ramSnapshotsMatched = scenarios.reduce((sum, s) => sum + s.ram.matched, 0);
  const audioCompared = scenarios.filter((s) => s.audio !== null).length;
  const audioEqual = scenarios.filter((s) => s.audio?.equal === true).length;
  const equivalent = scenarios.filter((s) => s.verdict === "equivalent").length;
  const partial = scenarios.filter((s) => s.verdict === "partial").length;
  const divergent = scenarios.filter((s) => s.verdict === "divergent").length;
  const summary: EquivalenceSummaryReport = {
    scenarios: scenarios.length,
    equivalent,
    partial,
    divergent,
    framesCompared,
    framesMatched,
    frameMatchRatio: framesCompared > 0 ? roundRatio(framesMatched / framesCompared) : 0,
    ramSnapshotsCompared,
    ramSnapshotsMatched,
    ramMatchRatio:
      ramSnapshotsCompared > 0
        ? roundRatio(ramSnapshotsMatched / ramSnapshotsCompared)
        : 0,
    audioCompared,
    audioEqual,
    fallbackScenarios: scenarios.filter((s) => s.execution.fallback.used).length,
    fallbackInstructions: scenarios.reduce(
      (sum, s) => sum + s.execution.fallback.instructions,
      0,
    ),
    totalSteps: scenarios.reduce((sum, s) => sum + s.execution.steps, 0),
    totalCycles: scenarios.reduce((sum, s) => sum + s.execution.cycles, 0),
    fullyEquivalent: scenarios.length > 0 && equivalent === scenarios.length,
  };

  const draft: Omit<EquivalenceBenchReport, "contentHash"> = {
    schemaVersion: EQUIVALENCE_SCHEMA_VERSION,
    format: EQUIVALENCE_FORMAT,
    generator: EQUIVALENCE_GENERATOR,
    generatorVersion: EQUIVALENCE_GENERATOR_VERSION,
    oracle: oracleInfo ?? {
      id: "unknown",
      engine: "unknown",
      packageVersion: "0.0.0",
      libraryName: "unknown",
      libraryVersion: "unknown",
      apiVersion: 1,
      wasmSha256: sha256HexBytes(new Uint8Array(0)),
      glueSha256: sha256HexBytes(new Uint8Array(0)),
    },
    rom: { size: rom.length, sha256: sha256HexBytes(rom) },
    config: {
      frames,
      region,
      snapshotFrames,
      includeAudio,
      maxSteps,
      fuzz: fuzzConfig,
    },
    core: {
      entryAddress: compiled.linked.entryAddress,
      functions: compiled.linked.functions.length,
      instructions: compiled.linked.functions.reduce(
        (sum, fn) => sum + fn.instructionCount,
        0,
      ),
      codeRegions: compiled.linked.codeRegions.length,
      jumpTables: compiled.linked.jumpTables.length,
      indirectSites: compiled.linked.indirectSites.length,
      dataSegments: compiled.linked.dataSegments.length,
      ramFunctions: compiled.linked.functions.filter((fn) => fn.region === "ram").length,
      typescriptBytes: compiled.manifest.files.typescript.bytes,
      wasmBytes: compiled.manifest.files.wasm.bytes,
    },
    scenarios,
    summary,
    warnings,
  };
  const report: EquivalenceBenchReport = {
    ...draft,
    contentHash: computeEquivalenceReportHash(draft),
  };
  validateEquivalenceReport(report);
  return report;
}

export function computeEquivalenceReportHash(
  report: Omit<EquivalenceBenchReport, "contentHash"> | EquivalenceBenchReport,
): string {
  const { contentHash: _ignored, ...rest } = report as EquivalenceBenchReport;
  return sha256Hex(canonicalJson(rest));
}

// ---------------------------------------------------------------------------
// Zod-схема отчёта и валидация
// ---------------------------------------------------------------------------

const sha256Schema = z.string().regex(sha256Pattern);

const frameSideSchema = z
  .object({
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    sha256: sha256Schema,
  })
  .strict();

const frameEntrySchema = z
  .object({
    frame: z.number().int().nonnegative(),
    match: z.boolean(),
    oracle: frameSideSchema.nullable(),
    hle: frameSideSchema.nullable(),
  })
  .strict();

const framesReportSchema = z
  .object({
    requested: z.number().int().min(1).max(MAX_EQUIVALENCE_FRAMES),
    compared: z.number().int().nonnegative(),
    matched: z.number().int().nonnegative(),
    ratio: z.number().min(0).max(1),
    firstDivergence: frameEntrySchema.nullable(),
    entries: z.array(frameEntrySchema),
  })
  .strict();

const byteRangeSchema = z
  .object({
    offset: z.number().int().nonnegative(),
    length: z.number().int().positive(),
  })
  .strict();

const ramSideSchema = z
  .object({
    size: z.number().int().nonnegative(),
    sha256: sha256Schema,
  })
  .strict();

const ramSnapshotSchema = z
  .object({
    frame: z.number().int().nonnegative(),
    status: z.enum(["compared", "missing-oracle", "missing-hle"]),
    oracle: ramSideSchema.nullable(),
    hle: ramSideSchema.nullable(),
    sizeMatch: z.boolean(),
    differingBytes: z.number().int().nonnegative(),
    firstDifference: z.number().int().nonnegative().nullable(),
    ranges: z.array(byteRangeSchema),
    rangesTruncated: z.boolean(),
  })
  .strict();

const ramReportSchema = z
  .object({
    snapshots: z.array(ramSnapshotSchema),
    compared: z.number().int().nonnegative(),
    matched: z.number().int().nonnegative(),
    ratio: z.number().min(0).max(1),
    firstDivergentFrame: z.number().int().nonnegative().nullable(),
    totalDifferingBytes: z.number().int().nonnegative(),
  })
  .strict();

const audioSideSchema = z
  .object({
    sampleRate: z.number().int().positive(),
    channels: z.literal(2),
    frames: z.number().int().nonnegative(),
    bytes: z.number().int().nonnegative(),
    sha256: sha256Schema,
  })
  .strict();

const audioToleranceSchema = z
  .object({
    framesRelative: z.number().nonnegative(),
    framesMinSlack: z.number().int().nonnegative(),
    rmsRatioMin: z.number().nonnegative(),
    rmsRatioMax: z.number().nonnegative(),
    envelopeCorrelationMin: z.number().min(-1).max(1),
    lagCorrelationMin: z.number().min(-1).max(1),
    silenceRmsThreshold: z.number().nonnegative(),
  })
  .strict();

const audioEnvelopeSchema = z
  .object({
    frames: z.number().int().positive(),
    correlation: z.number().min(-1).max(1),
    firstAudibleFrame: z
      .object({
        oracle: z.number().int().nonnegative().nullable(),
        hle: z.number().int().nonnegative().nullable(),
      })
      .strict(),
  })
  .strict();

const audioAlignmentSchema = z
  .object({
    bestLagSamples: z.number().int(),
    correlation: z.number().min(-1).max(1),
    windowStartSample: z.number().int().nonnegative(),
    windowFrames: z.number().int().nonnegative(),
  })
  .strict();

const audioMetricsSchema = z
  .object({
    comparedFrames: z.number().int().nonnegative(),
    rmsOracle: z.number().nonnegative(),
    rmsHle: z.number().nonnegative(),
    rmsRatio: z.number().nonnegative(),
    maxAbsDelta: z.number().int().nonnegative(),
    meanAbsDelta: z.number().nonnegative(),
    envelope: audioEnvelopeSchema,
    alignment: audioAlignmentSchema,
  })
  .strict();

const audioReportSchema = z
  .object({
    oracle: audioSideSchema,
    hle: audioSideSchema,
    equal: z.boolean(),
    framesRatio: z.number().nonnegative(),
    tolerance: audioToleranceSchema,
    metrics: audioMetricsSchema,
    reasons: z.array(z.string().min(1).max(64)).max(16),
  })
  .strict();

const fallbackReportSchema = z
  .object({
    used: z.boolean(),
    instructions: z.number().int().nonnegative(),
    reasons: z.array(z.string().min(1).max(200)).max(64),
    triggers: z.record(z.string().min(1).max(200), z.number().int().nonnegative()),
    ranges: z
      .array(
        z
          .object({
            startAddress: z.number().int().nonnegative().max(0xffffff),
            endAddress: z.number().int().positive().max(0x1000000),
          })
          .strict(),
      )
      .max(4096),
    selfModifiedRam: z.boolean(),
  })
  .strict();

const executionSchema = z
  .object({
    stopReason: z.string().min(1).max(100),
    halted: z.boolean(),
    frames: z.number().int().nonnegative(),
    steps: z.number().int().nonnegative(),
    cycles: z.number().int().nonnegative(),
    interrupts: z.number().int().nonnegative(),
    exceptions: z.number().int().nonnegative(),
    vdpFramesCaptured: z.number().int().nonnegative(),
    fallback: fallbackReportSchema,
    warnings: z.array(z.string().max(1024)).max(1024),
  })
  .strict();

const scenarioSchema = z
  .object({
    id: z.string().min(1).max(120).regex(/^[A-Za-z0-9._:-]+$/),
    kind: z.enum(["idle", "script", "fuzz"]),
    seed: z.number().int().min(0).max(0xffffffff).nullable(),
    input: oracleInputScriptSchema,
    inputEvents: z.number().int().nonnegative(),
    verdict: z.enum(["equivalent", "partial", "divergent"]),
    mismatches: z.array(z.string().min(1).max(100)).max(64),
    frames: framesReportSchema,
    ram: ramReportSchema,
    audio: audioReportSchema.nullable(),
    execution: executionSchema,
  })
  .strict();

const oracleInfoSchema = z
  .object({
    id: z.string().min(1),
    engine: z.string().min(1),
    packageVersion: z.string().min(1),
    libraryName: z.string().min(1),
    libraryVersion: z.string().min(1),
    apiVersion: z.number().int().min(0),
    wasmSha256: sha256Schema,
    glueSha256: sha256Schema,
  })
  .strict();

const summarySchema = z
  .object({
    scenarios: z.number().int().min(1),
    equivalent: z.number().int().nonnegative(),
    partial: z.number().int().nonnegative(),
    divergent: z.number().int().nonnegative(),
    framesCompared: z.number().int().nonnegative(),
    framesMatched: z.number().int().nonnegative(),
    frameMatchRatio: z.number().min(0).max(1),
    ramSnapshotsCompared: z.number().int().nonnegative(),
    ramSnapshotsMatched: z.number().int().nonnegative(),
    ramMatchRatio: z.number().min(0).max(1),
    audioCompared: z.number().int().nonnegative(),
    audioEqual: z.number().int().nonnegative(),
    fallbackScenarios: z.number().int().nonnegative(),
    fallbackInstructions: z.number().int().nonnegative(),
    totalSteps: z.number().int().nonnegative(),
    totalCycles: z.number().int().nonnegative(),
    fullyEquivalent: z.boolean(),
  })
  .strict();

export const equivalenceReportSchema = z
  .object({
    schemaVersion: z.literal(EQUIVALENCE_SCHEMA_VERSION),
    format: z.literal(EQUIVALENCE_FORMAT),
    generator: z.literal(EQUIVALENCE_GENERATOR),
    generatorVersion: z.literal(EQUIVALENCE_GENERATOR_VERSION),
    oracle: oracleInfoSchema,
    rom: z
      .object({
        size: z.number().int().positive(),
        sha256: sha256Schema,
      })
      .strict(),
    config: z
      .object({
        frames: z.number().int().min(1).max(MAX_EQUIVALENCE_FRAMES),
        region: z.enum(["ntsc", "pal"]),
        snapshotFrames: z.array(z.number().int().nonnegative()).min(1).max(MAX_EQUIVALENCE_FRAMES),
        includeAudio: z.boolean(),
        maxSteps: z.number().int().min(1).max(MAX_EQUIVALENCE_MAX_STEPS),
        fuzz: z
          .object({
            enabled: z.boolean(),
            scenarios: z.number().int().min(0).max(MAX_EQUIVALENCE_FUZZ_SCENARIOS),
            seed: z.number().int().min(0).max(0xffffffff),
          })
          .strict(),
      })
      .strict(),
    core: z
      .object({
        entryAddress: z.number().int().nonnegative().max(0xffffff),
        functions: z.number().int().min(1),
        instructions: z.number().int().min(1),
        codeRegions: z.number().int().min(1),
        jumpTables: z.number().int().nonnegative(),
        indirectSites: z.number().int().nonnegative(),
        dataSegments: z.number().int().nonnegative(),
        ramFunctions: z.number().int().nonnegative(),
        typescriptBytes: z.number().int().positive(),
        wasmBytes: z.number().int().positive(),
      })
      .strict(),
    scenarios: z.array(scenarioSchema).min(1).max(1 + MAX_EQUIVALENCE_SCRIPTS + MAX_EQUIVALENCE_FUZZ_SCENARIOS),
    summary: summarySchema,
    warnings: z.array(z.string().max(1024)).max(1024),
    contentHash: sha256Schema,
  })
  .strict();

function collectEquivalenceIssues(report: EquivalenceBenchReport): string[] {
  const issues: string[] = [];
  const add = (label: string, message: string): void => {
    issues.push(`${label}: ${message}`);
  };
  const { config, scenarios, summary, core } = report;
  if (scenarios.length !== summary.scenarios) {
    add("summary.scenarios", "does not match scenarios length");
  }
  if (summary.equivalent + summary.partial + summary.divergent !== summary.scenarios) {
    add("summary", "equivalent + partial + divergent must equal scenarios");
  }
  if (core.ramFunctions > core.functions) add("core.ramFunctions", "must be <= functions");
  if (config.fuzz.enabled === (config.fuzz.scenarios === 0)) {
    add("config.fuzz.enabled", "must be true iff scenarios > 0");
  }
  for (const frame of config.snapshotFrames) {
    if (frame >= config.frames) add("config.snapshotFrames", `frame ${frame} is outside 0..${config.frames - 1}`);
  }
  if (config.snapshotFrames.length !== new Set(config.snapshotFrames).size) {
    add("config.snapshotFrames", "must not contain duplicates");
  }
  const ids = new Set<string>();
  for (const [index, scenario] of scenarios.entries()) {
    const label = `scenarios[${index}]`;
    if (ids.has(scenario.id)) add(`${label}.id`, `duplicate scenario id '${scenario.id}'`);
    ids.add(scenario.id);
    if (scenario.inputEvents !== scenario.input.events.length) {
      add(`${label}.inputEvents`, "does not match input.events length");
    }
    if (scenario.kind === "fuzz" && scenario.seed === null) {
      add(`${label}.seed`, "fuzz scenario requires seed");
    }
    if (scenario.kind !== "fuzz" && scenario.seed !== null) {
      add(`${label}.seed`, "only fuzz scenarios carry a derived seed");
    }
    if (scenario.frames.requested !== config.frames) {
      add(`${label}.frames.requested`, "must equal config.frames");
    }
    if (scenario.frames.matched > scenario.frames.compared) {
      add(`${label}.frames.matched`, "must be <= frames.compared");
    }
    if (scenario.frames.compared > scenario.frames.requested) {
      add(`${label}.frames.compared`, "must be <= frames.requested");
    }
    if (scenario.frames.entries.length !== scenario.frames.requested) {
      add(`${label}.frames.entries`, "must include every requested frame");
    }
    if (scenario.ram.matched > scenario.ram.compared) {
      add(`${label}.ram.matched`, "must be <= ram.compared");
    }
    if (scenario.ram.snapshots.length !== config.snapshotFrames.length) {
      add(`${label}.ram.snapshots`, "must match config.snapshotFrames length");
    }
    if (scenario.execution.fallback.used === false && scenario.execution.fallback.instructions > 0) {
      add(`${label}.execution.fallback`, "unused fallback must have 0 instructions");
    }
    if (scenario.execution.fallback.selfModifiedRam && scenario.execution.fallback.reasons.length === 0) {
      add(`${label}.execution.fallback.reasons`, "self-modified RAM must add a fallback reason");
    }
    if (scenario.verdict === "equivalent") {
      const framesOk = scenario.frames.compared > 0 && scenario.frames.matched === scenario.frames.compared;
      const snapshotsOk = scenario.ram.snapshots.every((snapshot) => snapshot.status === "compared");
      const ramOk = scenario.ram.compared > 0 && scenario.ram.matched === scenario.ram.compared && snapshotsOk;
      if (!framesOk || !ramOk) {
        add(`${label}.verdict`, "equivalent requires all compared frames and RAM snapshots (including every requested snapshot) to match");
      }
    }
  }
  const framesCompared = scenarios.reduce((sum, s) => sum + s.frames.compared, 0);
  if (summary.framesCompared !== framesCompared) add("summary.framesCompared", "does not equal sum of scenario frames.compared");
  const framesMatched = scenarios.reduce((sum, s) => sum + s.frames.matched, 0);
  if (summary.framesMatched !== framesMatched) add("summary.framesMatched", "does not equal sum of scenario frames.matched");
  const ramCompared = scenarios.reduce((sum, s) => sum + s.ram.compared, 0);
  if (summary.ramSnapshotsCompared !== ramCompared) {
    add("summary.ramSnapshotsCompared", "does not equal sum of scenario ram.compared");
  }
  const ramMatched = scenarios.reduce((sum, s) => sum + s.ram.matched, 0);
  if (summary.ramSnapshotsMatched !== ramMatched) {
    add("summary.ramSnapshotsMatched", "does not equal sum of scenario ram.matched");
  }
  const totalSteps = scenarios.reduce((sum, s) => sum + s.execution.steps, 0);
  if (summary.totalSteps !== totalSteps) add("summary.totalSteps", "does not equal sum of scenario steps");
  const totalCycles = scenarios.reduce((sum, s) => sum + s.execution.cycles, 0);
  if (summary.totalCycles !== totalCycles) add("summary.totalCycles", "does not equal sum of scenario cycles");
  const expectedEquivalent = scenarios.filter((s) => s.verdict === "equivalent").length;
  if (summary.equivalent !== expectedEquivalent) add("summary.equivalent", "does not match scenario verdicts");
  const expectedPartial = scenarios.filter((s) => s.verdict === "partial").length;
  if (summary.partial !== expectedPartial) add("summary.partial", "does not match scenario verdicts");
  const expectedDivergent = scenarios.filter((s) => s.verdict === "divergent").length;
  if (summary.divergent !== expectedDivergent) add("summary.divergent", "does not match scenario verdicts");
  if (summary.fullyEquivalent !== (summary.equivalent === summary.scenarios)) {
    add("summary.fullyEquivalent", "must be true iff every scenario is equivalent");
  }
  const audioCompared = scenarios.filter((s) => s.audio !== null).length;
  if (summary.audioCompared !== audioCompared) add("summary.audioCompared", "does not match scenarios with audio");
  const audioEqual = scenarios.filter((s) => s.audio?.equal === true).length;
  if (summary.audioEqual !== audioEqual) add("summary.audioEqual", "does not match scenarios with equal audio");
  for (const scenario of scenarios) {
    if (!scenario.audio) continue;
    if (scenario.audio.equal !== (scenario.audio.reasons.length === 0)) {
      add(`scenarios[${scenario.id}].audio.equal`, "must be true iff audio.reasons is empty");
    }
  }
  const fallbackScenarios = scenarios.filter((s) => s.execution.fallback.used).length;
  if (summary.fallbackScenarios !== fallbackScenarios) {
    add("summary.fallbackScenarios", "does not match scenarios with fallback");
  }
  const fallbackInstructions = scenarios.reduce((sum, s) => sum + s.execution.fallback.instructions, 0);
  if (summary.fallbackInstructions !== fallbackInstructions) {
    add("summary.fallbackInstructions", "does not equal sum of fallback instructions");
  }
  return issues;
}

export function validateEquivalenceReport(input: unknown): EquivalenceBenchReport {
  const parsed = equivalenceReportSchema.safeParse(input);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => {
      const where = issue.path.length > 0 ? issue.path.join(".") : "(root)";
      return `${where}: ${issue.message}`;
    });
    throw new EquivalenceReportValidationError(issues);
  }
  const report = parsed.data as EquivalenceBenchReport;
  const issues = collectEquivalenceIssues(report);
  if (issues.length > 0) throw new EquivalenceReportValidationError(issues);
  const expected = computeEquivalenceReportHash(report);
  if (report.contentHash !== expected) {
    throw new EquivalenceReportValidationError([
      `contentHash: mismatch (expected ${expected}, got ${report.contentHash})`,
    ]);
  }
  return report;
}

export function parseEquivalenceReport(input: unknown): EquivalenceBenchReport {
  return validateEquivalenceReport(input);
}

export function parseEquivalenceReportJson(text: string): EquivalenceBenchReport {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new EquivalenceReportValidationError([
      `JSON parse error: ${error instanceof Error ? error.message : String(error)}`,
    ]);
  }
  return parseEquivalenceReport(parsed);
}

export function stringifyEquivalenceReport(report: EquivalenceBenchReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}

export type { OracleInputEvent, OracleInputScript, RamBytesDiff };
