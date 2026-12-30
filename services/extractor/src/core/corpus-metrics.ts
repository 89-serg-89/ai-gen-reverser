// Этап 10.6: метрики авторазбора по корпусу ROM (без games-configs и LLM).
// Для каждого ROM запускает существующие авторазборщики (через autoconfig detailed —
// без повторного прогона), считает покрытие кода fuzz-исполнением и долю ROM-байтов,
// объяснённых картой кода/данных, и агрегирует частые пробелы по корпусу.

import { z } from "zod";
import { canonicalJson, sha256Hex } from "@ai-gen-reverser/contracts/content-hash.js";
import {
  analyzeRomAutoConfigDetailed,
  type AutoConfigConfidence,
  type AutoConfigDetailedAnalysis,
  type AutoConfigSectionStatus,
} from "./auto-config.js";

export const CORPUS_METRICS_SCHEMA_VERSION = 1 as const;
export const CORPUS_METRICS_FORMAT = "corpus-metrics" as const;
export const CORPUS_METRICS_SOURCE_VERSION = "0.1.0";

export const DEFAULT_CORPUS_METRICS_FRAMES = 30;
export const MAX_CORPUS_METRICS_FRAMES = 600;
export const DEFAULT_CORPUS_METRICS_FUZZ_ITERATIONS = 2;
export const MAX_CORPUS_METRICS_FUZZ_ITERATIONS = 32;
export const DEFAULT_CORPUS_METRICS_FUZZ_FRAMES = 4;
export const MAX_CORPUS_METRICS_FUZZ_FRAMES = 120;
export const DEFAULT_CORPUS_METRICS_FUZZ_SEED = 0x5eed1234;
export const DEFAULT_CORPUS_METRICS_FUZZ_MAX_STEPS = 250_000;
export const MAX_CORPUS_METRICS_FUZZ_MAX_STEPS = 5_000_000;
export const DEFAULT_CORPUS_METRICS_SOUND_FRAMES = 120;
export const MAX_CORPUS_METRICS_SOUND_FRAMES = 600;
export const DEFAULT_CORPUS_METRICS_MAX_SONGS = 256;
export const MAX_CORPUS_METRICS_MAX_SONGS = 256;
export const DEFAULT_CORPUS_METRICS_MAX_PATCH_TABLES = 64;
export const MAX_CORPUS_METRICS_MAX_PATCH_TABLES = 256;

export const CORPUS_METRICS_KINDS = ["synthetic", "homebrew", "local"] as const;
export type CorpusMetricsKind = (typeof CORPUS_METRICS_KINDS)[number];

export const CORPUS_METRICS_GAP_CATEGORIES = [
  "code",
  "data",
  "sound",
  "graphics",
  "autoconfig",
] as const;
export type CorpusMetricsGapCategory = (typeof CORPUS_METRICS_GAP_CATEGORIES)[number];

/** Фиксированные коды пробелов (кроме autoconfig.section-*.<name>, где name — имя секции autoconfig). */
export const CORPUS_METRICS_FIXED_GAP_CODES = [
  "code.unresolved-target",
  "code.unresolved-indirect-call",
  "code.function-not-reached-by-fuzz",
  "code.no-fuzz-execution",
  "data.unclassified-bytes",
  "data.low-confidence-table",
  "data.low-confidence-text",
  "data.low-confidence-rule",
  "data.fuzz-truncated-run",
  "data.skipped-table",
  "sound.driver-unknown",
  "sound.no-song-candidates",
  "sound.no-patch-table-candidates",
  "sound.low-confidence-candidate",
  "graphics.no-display",
  "graphics.no-scenes",
  "graphics.no-sprites",
  "graphics.no-levels",
] as const;

const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/, "expected lowercase sha256 hex");
const nonNegativeInt = z.number().int().min(0);
const positiveInt = z.number().int().positive();
const ratioSchema = z.number().min(0).max(1);
const confidenceSchema = z.enum(["high", "medium", "low"]);
const kindSchema = z.enum(CORPUS_METRICS_KINDS);
const gapCategorySchema = z.enum(CORPUS_METRICS_GAP_CATEGORIES);
const gapCodeSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^(?:code|data|sound|graphics|autoconfig)\.[a-z0-9][a-z0-9.-]*$/, "expected <category>.<gap>");
const entryIdSchema = z.string().min(1).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "must be a safe identifier");
const sectionStatusSchema = z.enum(["derived", "partial", "not-derived"]);
const driverSchema = z.enum(["GEMS", "SMPS", "custom", "unknown"]);

export class CorpusMetricsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CorpusMetricsError";
  }
}

// ---------------------------------------------------------------------------
// Входные данные и опции
// ---------------------------------------------------------------------------

export interface CorpusMetricsEntry {
  id: string;
  title?: string;
  kind: CorpusMetricsKind;
  romPath?: string;
  /** Ошибка чтения ROM на стороне вызывающего (CLI); запись попадёт как read-error. */
  loadError?: string;
  rom?: Uint8Array;
}

export interface CorpusMetricsFuzzOptions {
  iterations?: number;
  frames?: number;
  seed?: number;
  maxStepsPerRun?: number;
}

export interface CorpusMetricsOptions {
  entries: CorpusMetricsEntry[];
  frames?: number;
  region?: "ntsc" | "pal";
  /** false — без fuzz-прогонов code-map/data-map (покрытие кода будет нулевым). */
  fuzz?: boolean | CorpusMetricsFuzzOptions;
  soundTrace?: boolean;
  soundFrames?: number;
  maxSongs?: number;
  maxPatchTables?: number;
}

export interface CorpusMetricsDependencies {
  analyzeRom?: (rom: Uint8Array, options: Parameters<typeof analyzeRomAutoConfigDetailed>[1]) => AutoConfigDetailedAnalysis;
}

interface NormalizedOptions {
  frames: number;
  region: "ntsc" | "pal";
  fuzz: {
    enabled: boolean;
    iterations: number;
    frames: number;
    seed: number;
    maxStepsPerRun: number;
  };
  soundTrace: boolean;
  soundFrames: number;
  maxSongs: number;
  maxPatchTables: number;
}

function intInRange(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
  label: string,
): number {
  const resolved = value ?? fallback;
  if (!Number.isInteger(resolved) || resolved < min || resolved > max) {
    throw new CorpusMetricsError(`${label} must be an integer in ${min}..${max}`);
  }
  return resolved;
}

function resolveOptions(options: CorpusMetricsOptions): NormalizedOptions {
  if (!Array.isArray(options.entries) || options.entries.length === 0) {
    throw new CorpusMetricsError("corpus metrics requires at least one entry");
  }
  const frames = intInRange(options.frames, DEFAULT_CORPUS_METRICS_FRAMES, 1, MAX_CORPUS_METRICS_FRAMES, "frames");
  const region = options.region ?? "ntsc";
  if (region !== "ntsc" && region !== "pal") {
    throw new CorpusMetricsError("region must be 'ntsc' or 'pal'");
  }
  const rawFuzz = options.fuzz;
  if (rawFuzz !== undefined && typeof rawFuzz !== "boolean" && (typeof rawFuzz !== "object" || rawFuzz === null || Array.isArray(rawFuzz))) {
    throw new CorpusMetricsError("fuzz must be a boolean or an options object");
  }
  const fuzzEnabled = rawFuzz !== false;
  const fuzzObject = typeof rawFuzz === "object" && rawFuzz !== null ? rawFuzz : {};
  const iterations = fuzzEnabled
    ? intInRange(
        fuzzObject.iterations,
        DEFAULT_CORPUS_METRICS_FUZZ_ITERATIONS,
        1,
        MAX_CORPUS_METRICS_FUZZ_ITERATIONS,
        "fuzz.iterations",
      )
    : 0;
  const fuzzFrames = fuzzEnabled
    ? intInRange(
        fuzzObject.frames,
        DEFAULT_CORPUS_METRICS_FUZZ_FRAMES,
        1,
        MAX_CORPUS_METRICS_FUZZ_FRAMES,
        "fuzz.frames",
      )
    : 0;
  const seed = fuzzEnabled
    ? intInRange(fuzzObject.seed, DEFAULT_CORPUS_METRICS_FUZZ_SEED, 0, 0xffffffff, "fuzz.seed")
    : DEFAULT_CORPUS_METRICS_FUZZ_SEED;
  const maxStepsPerRun = fuzzEnabled
    ? intInRange(
        fuzzObject.maxStepsPerRun,
        DEFAULT_CORPUS_METRICS_FUZZ_MAX_STEPS,
        1,
        MAX_CORPUS_METRICS_FUZZ_MAX_STEPS,
        "fuzz.maxStepsPerRun",
      )
    : DEFAULT_CORPUS_METRICS_FUZZ_MAX_STEPS;
  const soundTrace = options.soundTrace === true;
  const soundFrames = intInRange(
    options.soundFrames,
    DEFAULT_CORPUS_METRICS_SOUND_FRAMES,
    1,
    MAX_CORPUS_METRICS_SOUND_FRAMES,
    "soundFrames",
  );
  const maxSongs = intInRange(
    options.maxSongs,
    DEFAULT_CORPUS_METRICS_MAX_SONGS,
    1,
    MAX_CORPUS_METRICS_MAX_SONGS,
    "maxSongs",
  );
  const maxPatchTables = intInRange(
    options.maxPatchTables,
    DEFAULT_CORPUS_METRICS_MAX_PATCH_TABLES,
    1,
    MAX_CORPUS_METRICS_MAX_PATCH_TABLES,
    "maxPatchTables",
  );
  return {
    frames,
    region,
    fuzz: { enabled: fuzzEnabled, iterations, frames: fuzzFrames, seed, maxStepsPerRun },
    soundTrace,
    soundFrames,
    maxSongs,
    maxPatchTables,
  };
}

// ---------------------------------------------------------------------------
// Метрики и пробелы
// ---------------------------------------------------------------------------

export interface CorpusMetricsCodeMetrics {
  functionCount: number;
  instructionCount: number;
  codeBytes: number;
  directCallCount: number;
  indirectCallCount: number;
  resolvedIndirectCallCount: number;
  unresolvedTargetCount: number;
  unresolvedIndirectCallCount: number;
  jumpTableCount: number;
  dataReferenceCount: number;
  fuzzEnabled: boolean;
  fuzzExecutedRomInstructions: number;
  fuzzCoveredStaticInstructions: number;
  instructionCoverageRatio: number;
  functionsReachedByFuzz: number;
  functionCoverageRatio: number;
}

export interface CorpusMetricsDataMetrics {
  tableCount: number;
  dataTableCount: number;
  recordTableCount: number;
  pointerTableCount: number;
  lookupTableCount: number;
  textCount: number;
  ruleCount: number;
  tableBytes: number;
  textBytes: number;
  parsedDataBytes: number;
  nonCodeBytes: number;
  dataShareRatio: number;
  accountedByteRatio: number;
  unclassifiedBytes: number;
  lowConfidenceTableCount: number;
  lowConfidenceTextCount: number;
  lowConfidenceRuleCount: number;
  skippedTableCount: number;
  runtimeRomReads: number;
  runtimeRomReadAddresses: number;
  fuzzTruncatedRuns: number;
}

export interface CorpusMetricsSoundMetrics {
  driver: "GEMS" | "SMPS" | "custom" | "unknown";
  driverConfidence: AutoConfigConfidence;
  driverKnown: boolean;
  songCount: number;
  musicSongCount: number;
  sfxSongCount: number;
  patchTableCount: number;
  fmTableCount: number;
  psgTableCount: number;
  dacTableCount: number;
  lowConfidenceSongCount: number;
  lowConfidencePatchTableCount: number;
  lowConfidenceCandidateCount: number;
  traceEnabled: boolean;
  audioActive: boolean;
}

export interface CorpusMetricsGraphicsMetrics {
  analyzedFrames: number;
  displayEnabledFrames: number;
  scenes: number;
  staticScenes: number;
  dynamicScenes: number;
  scrollingScenes: number;
  palettes: number;
  tiles: number;
  spriteFrames: number;
  animations: number;
  levels: number;
}

export interface CorpusMetricsAutoConfigSection {
  name: string;
  status: AutoConfigSectionStatus;
  confidence: AutoConfigConfidence;
}

export interface CorpusMetricsAutoConfigMetrics {
  confidence: AutoConfigConfidence;
  evidenceCount: number;
  derivedSections: number;
  partialSections: number;
  notDerivedSections: number;
  sections: CorpusMetricsAutoConfigSection[];
}

export interface CorpusMetricsRomMetrics {
  romBytes: number;
  code: CorpusMetricsCodeMetrics;
  data: CorpusMetricsDataMetrics;
  sound: CorpusMetricsSoundMetrics;
  graphics: CorpusMetricsGraphicsMetrics;
  autoconfig: CorpusMetricsAutoConfigMetrics;
}

export interface CorpusMetricsGap {
  code: string;
  category: CorpusMetricsGapCategory;
  count: number;
}

export interface CorpusMetricsGapAggregate {
  code: string;
  category: CorpusMetricsGapCategory;
  count: number;
  entryCount: number;
  entries: string[];
}

export type CorpusMetricsEntryStatus = "analyzed" | "read-error" | "analysis-error";

export interface CorpusMetricsEntryFailure {
  category: "read-error" | "analysis-error";
  detail: string;
}

export interface CorpusMetricsEntryReport {
  id: string;
  title?: string;
  kind: CorpusMetricsKind;
  rom: { size: number; sha256: string; path?: string };
  status: CorpusMetricsEntryStatus;
  failure: CorpusMetricsEntryFailure | null;
  metrics: CorpusMetricsRomMetrics | null;
  gaps: CorpusMetricsGap[];
  warnings: string[];
}

export interface CorpusMetricsSummary {
  total: number;
  byKind: Record<CorpusMetricsKind, number>;
  analyzed: number;
  failed: number;
  analyzedByKind: Record<CorpusMetricsKind, number>;
  code: {
    functionCount: number;
    instructionCount: number;
    codeBytes: number;
    directCallCount: number;
    indirectCallCount: number;
    resolvedIndirectCallCount: number;
    unresolvedTargetCount: number;
    unresolvedIndirectCallCount: number;
    jumpTableCount: number;
    dataReferenceCount: number;
    fuzzExecutedRomInstructions: number;
    fuzzCoveredStaticInstructions: number;
    instructionCoverageRatio: number;
    functionsReachedByFuzz: number;
    functionCoverageRatio: number;
  };
  data: {
    tableCount: number;
    textCount: number;
    ruleCount: number;
    tableBytes: number;
    textBytes: number;
    parsedDataBytes: number;
    nonCodeBytes: number;
    dataShareRatio: number;
    accountedByteRatio: number;
    unclassifiedBytes: number;
    lowConfidenceTableCount: number;
    lowConfidenceTextCount: number;
    lowConfidenceRuleCount: number;
    skippedTableCount: number;
    runtimeRomReads: number;
    runtimeRomReadAddresses: number;
    fuzzTruncatedRuns: number;
  };
  sound: {
    driverKnownEntries: number;
    driverUnknownEntries: number;
    songCount: number;
    patchTableCount: number;
    lowConfidenceCandidateCount: number;
  };
  graphics: {
    analyzedFrames: number;
    displayEnabledFrames: number;
    scenes: number;
    palettes: number;
    tiles: number;
    spriteFrames: number;
    animations: number;
    levels: number;
  };
  autoconfig: {
    evidenceCount: number;
    derivedSections: number;
    partialSections: number;
    notDerivedSections: number;
  };
  gaps: {
    totalCount: number;
    uniqueGapCount: number;
    entriesWithGaps: number;
  };
}

export interface CorpusMetricsReport {
  schemaVersion: 1;
  format: "corpus-metrics";
  source: { engine: "ai-gen-reverser"; version: string };
  config: {
    frames: number;
    region: "ntsc" | "pal";
    fuzz: {
      enabled: boolean;
      iterations: number;
      frames: number;
      seed: number;
      maxStepsPerRun: number;
    };
    soundTrace: boolean;
    soundFrames: number;
    maxSongs: number;
    maxPatchTables: number;
  };
  summary: CorpusMetricsSummary;
  gaps: CorpusMetricsGapAggregate[];
  entries: CorpusMetricsEntryReport[];
  warnings: string[];
}

// ---------------------------------------------------------------------------
// Подсчёт покрытия байтов
// ---------------------------------------------------------------------------

interface Interval {
  start: number;
  end: number;
}

function clampIntervals(intervals: Interval[], limit: number): Interval[] {
  const out: Interval[] = [];
  for (const interval of intervals) {
    const start = Math.max(0, Math.min(limit, interval.start));
    const end = Math.max(0, Math.min(limit, interval.end));
    if (end > start) out.push({ start, end });
  }
  return out;
}

function mergeIntervals(intervals: Interval[]): Interval[] {
  const sorted = [...intervals].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: Interval[] = [];
  for (const interval of sorted) {
    const last = merged[merged.length - 1];
    if (last && interval.start <= last.end) {
      last.end = Math.max(last.end, interval.end);
    } else {
      merged.push({ ...interval });
    }
  }
  return merged;
}

function intervalBytes(intervals: Interval[]): number {
  return intervals.reduce((sum, interval) => sum + (interval.end - interval.start), 0);
}

/** Вычитает из base объединённые blockers: результат — непересекающиеся интервалы вне blockers. */
function subtractIntervals(base: Interval[], blockers: Interval[]): Interval[] {
  if (blockers.length === 0) return base;
  const out: Interval[] = [];
  for (const interval of base) {
    let cursor = interval.start;
    for (const blocker of blockers) {
      if (blocker.end <= cursor) continue;
      if (blocker.start >= interval.end) break;
      if (blocker.start > cursor) out.push({ start: cursor, end: Math.min(blocker.start, interval.end) });
      cursor = Math.max(cursor, blocker.end);
      if (cursor >= interval.end) break;
    }
    if (cursor < interval.end) out.push({ start: cursor, end: interval.end });
  }
  return out;
}

function roundRatio(numerator: number, denominator: number): number {
  if (denominator <= 0) return 0;
  const value = numerator / denominator;
  return Math.round(value * 1_000_000) / 1_000_000;
}

function roundMetric(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const rounded = Math.round(value * 1_000_000) / 1_000_000;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function addGap(
  gaps: CorpusMetricsGap[],
  code: string,
  category: CorpusMetricsGapCategory,
  count: number,
): void {
  if (!Number.isInteger(count) || count <= 0) return;
  gaps.push({ code, category, count });
}

function autoconfigSectionGapCode(sectionName: string, status: "partial" | "not-derived"): string {
  const normalized = sectionName
    .toLowerCase()
    .replace(/[^a-z0-9.-]+/g, "-")
    .replace(/^-+|-+$/g, "") || "section";
  return `autoconfig.section-${status}.${normalized}`;
}

function buildRomMetrics(
  rom: Uint8Array,
  analysis: AutoConfigDetailedAnalysis,
): { metrics: CorpusMetricsRomMetrics; gaps: CorpusMetricsGap[] } {
  const { codeMap, dataMap, soundMap, vdpAssets, report: autoConfig } = analysis;
  const romBytes = rom.length;

  const codeIntervals = mergeIntervals(
    clampIntervals(
      codeMap.functions.map((fn) => ({ start: fn.address, end: fn.endAddress })),
      romBytes,
    ),
  );
  const codeBytes = intervalBytes(codeIntervals);

  const tableIntervals = mergeIntervals(
    clampIntervals(
      dataMap.tables.map((table) => ({ start: table.address, end: table.address + table.byteLength })),
      romBytes,
    ),
  );
  const textIntervals = mergeIntervals(
    clampIntervals(
      dataMap.texts.map((text) => ({ start: text.address, end: text.address + text.byteLength })),
      romBytes,
    ),
  );
  const tableBytes = intervalBytes(tableIntervals);
  const textBytes = intervalBytes(textIntervals);

  const dataIntervals = mergeIntervals([...tableIntervals, ...textIntervals]);
  const parsedDataIntervals = subtractIntervals(dataIntervals, codeIntervals);
  const parsedDataBytes = intervalBytes(parsedDataIntervals);
  const nonCodeBytes = Math.max(0, romBytes - codeBytes);
  const unclassifiedBytes = Math.max(0, romBytes - codeBytes - parsedDataBytes);
  const accountedByteRatio = roundRatio(codeBytes + parsedDataBytes, romBytes);
  const dataShareRatio = roundRatio(parsedDataBytes, nonCodeBytes);

  const fuzzEnabled = codeMap.fuzz.enabled;
  const instructionCount = codeMap.coverage.instructionCount;
  const functionsReachedByFuzz = codeMap.coverage.functionsReachedByFuzz;
  const code: CorpusMetricsCodeMetrics = {
    functionCount: codeMap.functions.length,
    instructionCount,
    codeBytes,
    directCallCount: codeMap.directCalls.length,
    indirectCallCount: codeMap.indirectCalls.length,
    resolvedIndirectCallCount: codeMap.coverage.resolvedIndirectCallCount,
    unresolvedTargetCount: codeMap.unresolvedTargets.length,
    unresolvedIndirectCallCount: codeMap.indirectCalls.filter((call) => call.resolvedTargets.length === 0).length,
    jumpTableCount: codeMap.jumpTables.length,
    dataReferenceCount: codeMap.dataReferences.length,
    fuzzEnabled,
    fuzzExecutedRomInstructions: codeMap.coverage.fuzzExecutedRomInstructions,
    fuzzCoveredStaticInstructions: codeMap.coverage.fuzzCoveredStaticInstructions,
    instructionCoverageRatio: fuzzEnabled
      ? roundRatio(codeMap.coverage.fuzzCoveredStaticInstructions, instructionCount)
      : 0,
    functionsReachedByFuzz,
    functionCoverageRatio: fuzzEnabled
      ? roundRatio(functionsReachedByFuzz, codeMap.functions.length)
      : 0,
  };

  const data: CorpusMetricsDataMetrics = {
    tableCount: dataMap.summary.tableCount,
    dataTableCount: dataMap.summary.dataTableCount,
    recordTableCount: dataMap.summary.recordTableCount,
    pointerTableCount: dataMap.summary.pointerTableCount,
    lookupTableCount: dataMap.summary.lookupTableCount,
    textCount: dataMap.summary.textCount,
    ruleCount: dataMap.summary.ruleCount,
    tableBytes,
    textBytes,
    parsedDataBytes,
    nonCodeBytes,
    dataShareRatio,
    accountedByteRatio,
    unclassifiedBytes,
    lowConfidenceTableCount: dataMap.tables.filter((table) => table.confidence === "low").length,
    lowConfidenceTextCount: dataMap.texts.filter((text) => text.confidence === "low").length,
    lowConfidenceRuleCount: dataMap.rules.filter((rule) => rule.confidence === "low").length,
    skippedTableCount: autoConfig.sources.dataMap.skippedTables,
    runtimeRomReads: dataMap.summary.runtimeRomReads,
    runtimeRomReadAddresses: dataMap.summary.runtimeRomReadAddresses,
    fuzzTruncatedRuns: dataMap.summary.fuzzTruncatedRuns,
  };

  const lowConfidenceSongCount = soundMap.songs.filter((song) => song.confidence === "low").length;
  const lowConfidencePatchTableCount = soundMap.patchTables.filter((table) => table.confidence === "low").length;
  const sound: CorpusMetricsSoundMetrics = {
    driver: soundMap.driver.driver,
    driverConfidence: soundMap.driver.confidence,
    driverKnown: soundMap.driver.driver !== "unknown",
    songCount: soundMap.summary.songCount,
    musicSongCount: soundMap.summary.musicSongCount,
    sfxSongCount: soundMap.summary.sfxSongCount,
    patchTableCount: soundMap.summary.patchTableCount,
    fmTableCount: soundMap.summary.fmTableCount,
    psgTableCount: soundMap.summary.psgTableCount,
    dacTableCount: soundMap.summary.dacTableCount,
    lowConfidenceSongCount,
    lowConfidencePatchTableCount,
    lowConfidenceCandidateCount: lowConfidenceSongCount + lowConfidencePatchTableCount,
    traceEnabled: soundMap.config.trace,
    audioActive: !soundMap.audio.silent && soundMap.audio.captured,
  };

  const graphics: CorpusMetricsGraphicsMetrics = {
    analyzedFrames: vdpAssets.summary.frames,
    displayEnabledFrames: vdpAssets.summary.displayEnabledFrames,
    scenes: vdpAssets.summary.scenes,
    staticScenes: vdpAssets.summary.staticScenes,
    dynamicScenes: vdpAssets.summary.dynamicScenes,
    scrollingScenes: vdpAssets.summary.scrollingScenes,
    palettes: vdpAssets.summary.palettes,
    tiles: vdpAssets.summary.tiles,
    spriteFrames: vdpAssets.summary.spriteFrames,
    animations: vdpAssets.summary.animations,
    levels: vdpAssets.summary.levels,
  };

  const sections: CorpusMetricsAutoConfigSection[] = autoConfig.sections.map((section) => ({
    name: section.name,
    status: section.status,
    confidence: section.confidence,
  }));
  const derivedSections = sections.filter((section) => section.status === "derived").length;
  const partialSections = sections.filter((section) => section.status === "partial").length;
  const notDerivedSections = sections.filter((section) => section.status === "not-derived").length;
  const autoconfigMetrics: CorpusMetricsAutoConfigMetrics = {
    confidence: autoConfig.confidence,
    evidenceCount: autoConfig.evidence.length,
    derivedSections,
    partialSections,
    notDerivedSections,
    sections,
  };

  const gaps: CorpusMetricsGap[] = [];
  addGap(gaps, "code.unresolved-target", "code", code.unresolvedTargetCount);
  addGap(gaps, "code.unresolved-indirect-call", "code", code.unresolvedIndirectCallCount);
  if (fuzzEnabled) {
    addGap(
      gaps,
      "code.function-not-reached-by-fuzz",
      "code",
      Math.max(0, codeMap.functions.length - functionsReachedByFuzz),
    );
    if (codeMap.coverage.fuzzExecutedRomInstructions === 0) {
      addGap(gaps, "code.no-fuzz-execution", "code", 1);
    }
  }
  addGap(gaps, "data.unclassified-bytes", "data", unclassifiedBytes);
  addGap(gaps, "data.low-confidence-table", "data", data.lowConfidenceTableCount);
  addGap(gaps, "data.low-confidence-text", "data", data.lowConfidenceTextCount);
  addGap(gaps, "data.low-confidence-rule", "data", data.lowConfidenceRuleCount);
  addGap(gaps, "data.fuzz-truncated-run", "data", data.fuzzTruncatedRuns);
  addGap(gaps, "data.skipped-table", "data", data.skippedTableCount);
  if (!sound.driverKnown) addGap(gaps, "sound.driver-unknown", "sound", 1);
  if (soundMap.songs.length === 0) addGap(gaps, "sound.no-song-candidates", "sound", 1);
  if (soundMap.patchTables.length === 0) addGap(gaps, "sound.no-patch-table-candidates", "sound", 1);
  addGap(gaps, "sound.low-confidence-candidate", "sound", sound.lowConfidenceCandidateCount);
  if (graphics.displayEnabledFrames === 0) addGap(gaps, "graphics.no-display", "graphics", 1);
  if (graphics.scenes === 0) addGap(gaps, "graphics.no-scenes", "graphics", 1);
  if (graphics.spriteFrames === 0) addGap(gaps, "graphics.no-sprites", "graphics", 1);
  if (graphics.levels === 0) addGap(gaps, "graphics.no-levels", "graphics", 1);
  for (const section of sections) {
    if (section.status === "partial" || section.status === "not-derived") {
      addGap(gaps, autoconfigSectionGapCode(section.name, section.status), "autoconfig", 1);
    }
  }
  gaps.sort((a, b) => compareStrings(a.code, b.code));

  return {
    metrics: {
      romBytes,
      code,
      data,
      sound,
      graphics,
      autoconfig: autoconfigMetrics,
    },
    gaps,
  };
}

// ---------------------------------------------------------------------------
// Агрегация и прогон
// ---------------------------------------------------------------------------

function emptyByKind(): Record<CorpusMetricsKind, number> {
  return { synthetic: 0, homebrew: 0, local: 0 };
}

function summarize(entries: CorpusMetricsEntryReport[]): { summary: CorpusMetricsSummary; gaps: CorpusMetricsGapAggregate[] } {
  const byKind = emptyByKind();
  const analyzedByKind = emptyByKind();
  const summary: CorpusMetricsSummary = {
    total: entries.length,
    byKind,
    analyzed: 0,
    failed: 0,
    analyzedByKind,
    code: {
      functionCount: 0,
      instructionCount: 0,
      codeBytes: 0,
      directCallCount: 0,
      indirectCallCount: 0,
      resolvedIndirectCallCount: 0,
      unresolvedTargetCount: 0,
      unresolvedIndirectCallCount: 0,
      jumpTableCount: 0,
      dataReferenceCount: 0,
      fuzzExecutedRomInstructions: 0,
      fuzzCoveredStaticInstructions: 0,
      instructionCoverageRatio: 0,
      functionsReachedByFuzz: 0,
      functionCoverageRatio: 0,
    },
    data: {
      tableCount: 0,
      textCount: 0,
      ruleCount: 0,
      tableBytes: 0,
      textBytes: 0,
      parsedDataBytes: 0,
      nonCodeBytes: 0,
      dataShareRatio: 0,
      accountedByteRatio: 0,
      unclassifiedBytes: 0,
      lowConfidenceTableCount: 0,
      lowConfidenceTextCount: 0,
      lowConfidenceRuleCount: 0,
      skippedTableCount: 0,
      runtimeRomReads: 0,
      runtimeRomReadAddresses: 0,
      fuzzTruncatedRuns: 0,
    },
    sound: {
      driverKnownEntries: 0,
      driverUnknownEntries: 0,
      songCount: 0,
      patchTableCount: 0,
      lowConfidenceCandidateCount: 0,
    },
    graphics: {
      analyzedFrames: 0,
      displayEnabledFrames: 0,
      scenes: 0,
      palettes: 0,
      tiles: 0,
      spriteFrames: 0,
      animations: 0,
      levels: 0,
    },
    autoconfig: {
      evidenceCount: 0,
      derivedSections: 0,
      partialSections: 0,
      notDerivedSections: 0,
    },
    gaps: { totalCount: 0, uniqueGapCount: 0, entriesWithGaps: 0 },
  };

  const gapMap = new Map<string, { category: CorpusMetricsGapCategory; count: number; entries: Set<string> }>();
  let totalRomBytes = 0;
  let accountedBytes = 0;
  for (const entry of entries) {
    byKind[entry.kind]++;
    if (entry.status === "analyzed") summary.analyzed++;
    else summary.failed++;
    if (entry.status === "analyzed" && entry.metrics) {
      analyzedByKind[entry.kind]++;
      const m = entry.metrics;
      totalRomBytes += m.romBytes;
      accountedBytes += m.code.codeBytes + m.data.parsedDataBytes;

      summary.code.functionCount += m.code.functionCount;
      summary.code.instructionCount += m.code.instructionCount;
      summary.code.codeBytes += m.code.codeBytes;
      summary.code.directCallCount += m.code.directCallCount;
      summary.code.indirectCallCount += m.code.indirectCallCount;
      summary.code.resolvedIndirectCallCount += m.code.resolvedIndirectCallCount;
      summary.code.unresolvedTargetCount += m.code.unresolvedTargetCount;
      summary.code.unresolvedIndirectCallCount += m.code.unresolvedIndirectCallCount;
      summary.code.jumpTableCount += m.code.jumpTableCount;
      summary.code.dataReferenceCount += m.code.dataReferenceCount;
      summary.code.fuzzExecutedRomInstructions += m.code.fuzzExecutedRomInstructions;
      summary.code.fuzzCoveredStaticInstructions += m.code.fuzzCoveredStaticInstructions;
      summary.code.functionsReachedByFuzz += m.code.functionsReachedByFuzz;

      summary.data.tableCount += m.data.tableCount;
      summary.data.textCount += m.data.textCount;
      summary.data.ruleCount += m.data.ruleCount;
      summary.data.tableBytes += m.data.tableBytes;
      summary.data.textBytes += m.data.textBytes;
      summary.data.parsedDataBytes += m.data.parsedDataBytes;
      summary.data.nonCodeBytes += m.data.nonCodeBytes;
      summary.data.unclassifiedBytes += m.data.unclassifiedBytes;
      summary.data.lowConfidenceTableCount += m.data.lowConfidenceTableCount;
      summary.data.lowConfidenceTextCount += m.data.lowConfidenceTextCount;
      summary.data.lowConfidenceRuleCount += m.data.lowConfidenceRuleCount;
      summary.data.skippedTableCount += m.data.skippedTableCount;
      summary.data.runtimeRomReads += m.data.runtimeRomReads;
      summary.data.runtimeRomReadAddresses += m.data.runtimeRomReadAddresses;
      summary.data.fuzzTruncatedRuns += m.data.fuzzTruncatedRuns;

      if (m.sound.driverKnown) summary.sound.driverKnownEntries++;
      else summary.sound.driverUnknownEntries++;
      summary.sound.songCount += m.sound.songCount;
      summary.sound.patchTableCount += m.sound.patchTableCount;
      summary.sound.lowConfidenceCandidateCount += m.sound.lowConfidenceCandidateCount;

      summary.graphics.analyzedFrames += m.graphics.analyzedFrames;
      summary.graphics.displayEnabledFrames += m.graphics.displayEnabledFrames;
      summary.graphics.scenes += m.graphics.scenes;
      summary.graphics.palettes += m.graphics.palettes;
      summary.graphics.tiles += m.graphics.tiles;
      summary.graphics.spriteFrames += m.graphics.spriteFrames;
      summary.graphics.animations += m.graphics.animations;
      summary.graphics.levels += m.graphics.levels;

      summary.autoconfig.evidenceCount += m.autoconfig.evidenceCount;
      summary.autoconfig.derivedSections += m.autoconfig.derivedSections;
      summary.autoconfig.partialSections += m.autoconfig.partialSections;
      summary.autoconfig.notDerivedSections += m.autoconfig.notDerivedSections;
    }
    if (entry.gaps.length > 0) summary.gaps.entriesWithGaps++;
    for (const gap of entry.gaps) {
      summary.gaps.totalCount += gap.count;
      const existing = gapMap.get(gap.code);
      if (existing) {
        existing.count += gap.count;
        existing.entries.add(entry.id);
      } else {
        gapMap.set(gap.code, { category: gap.category, count: gap.count, entries: new Set([entry.id]) });
      }
    }
  }
  summary.byKind = byKind;
  summary.analyzedByKind = analyzedByKind;
  summary.code.instructionCoverageRatio = roundRatio(
    summary.code.fuzzCoveredStaticInstructions,
    summary.code.instructionCount,
  );
  summary.code.functionCoverageRatio = roundRatio(
    summary.code.functionsReachedByFuzz,
    summary.code.functionCount,
  );
  summary.data.dataShareRatio = roundRatio(summary.data.parsedDataBytes, summary.data.nonCodeBytes);
  summary.data.accountedByteRatio = roundRatio(accountedBytes, totalRomBytes);
  summary.gaps.uniqueGapCount = gapMap.size;

  const gaps: CorpusMetricsGapAggregate[] = [...gapMap.entries()]
    .map(([code, value]) => ({
      code,
      category: value.category,
      count: value.count,
      entryCount: value.entries.size,
      entries: [...value.entries].sort(compareStrings),
    }))
    .sort(
      (a, b) =>
        b.entryCount - a.entryCount ||
        b.count - a.count ||
        compareStrings(a.code, b.code),
    );

  return { summary, gaps };
}

export async function runCorpusMetrics(
  options: CorpusMetricsOptions,
  deps: CorpusMetricsDependencies = {},
): Promise<CorpusMetricsReport> {
  const normalized = resolveOptions(options);
  const seenIds = new Set<string>();
  for (const entry of options.entries) {
    if (!entryIdSchema.safeParse(entry.id).success) {
      throw new CorpusMetricsError(`invalid corpus metrics entry id: ${String(entry.id)}`);
    }
    if (seenIds.has(entry.id)) throw new CorpusMetricsError(`duplicate corpus metrics entry id: ${entry.id}`);
    seenIds.add(entry.id);
    if (entry.title !== undefined && entry.title.trim().length === 0) {
      throw new CorpusMetricsError(`corpus metrics entry ${entry.id}: title must be a non-empty string`);
    }
    if (entry.romPath !== undefined && entry.romPath.trim().length === 0) {
      throw new CorpusMetricsError(`corpus metrics entry ${entry.id}: romPath must be a non-empty string`);
    }
    if (!CORPUS_METRICS_KINDS.includes(entry.kind)) {
      throw new CorpusMetricsError(`corpus metrics entry ${entry.id}: kind must be one of ${CORPUS_METRICS_KINDS.join(", ")}`);
    }
  }

  const analyzeRom = deps.analyzeRom ?? analyzeRomAutoConfigDetailed;
  const entries: CorpusMetricsEntryReport[] = [];
  const topWarnings: string[] = [];

  for (const entry of options.entries) {
    const base = {
      id: entry.id,
      ...(entry.title !== undefined ? { title: entry.title } : {}),
      kind: entry.kind,
    };
    if (entry.loadError !== undefined) {
      const detail = entry.loadError;
      entries.push({
        ...base,
        rom: { size: 0, sha256: "0".repeat(64), ...(entry.romPath !== undefined ? { path: entry.romPath } : {}) },
        status: "read-error",
        failure: { category: "read-error", detail },
        metrics: null,
        gaps: [],
        warnings: [`failed to read ROM: ${detail}`],
      });
      continue;
    }
    if (!(entry.rom instanceof Uint8Array) || entry.rom.length === 0) {
      const detail = "ROM bytes are missing or empty";
      entries.push({
        ...base,
        rom: { size: 0, sha256: "0".repeat(64), ...(entry.romPath !== undefined ? { path: entry.romPath } : {}) },
        status: "read-error",
        failure: { category: "read-error", detail },
        metrics: null,
        gaps: [],
        warnings: [detail],
      });
      continue;
    }

    const rom = entry.rom;
    const romInfo = {
      size: rom.length,
      sha256: sha256Hex(rom),
      ...(entry.romPath !== undefined ? { path: entry.romPath } : {}),
    };

    let analysis: AutoConfigDetailedAnalysis;
    try {
      analysis = analyzeRom(rom, {
        codeMap: {
          fuzz: normalized.fuzz.enabled
            ? {
                iterations: normalized.fuzz.iterations,
                frames: normalized.fuzz.frames,
                seed: normalized.fuzz.seed,
                maxStepsPerRun: normalized.fuzz.maxStepsPerRun,
                region: normalized.region,
              }
            : false,
        },
        dataMap: {
          fuzz: normalized.fuzz.enabled
            ? {
                iterations: normalized.fuzz.iterations,
                frames: normalized.fuzz.frames,
                seed: normalized.fuzz.seed,
                maxStepsPerRun: normalized.fuzz.maxStepsPerRun,
                region: normalized.region,
              }
            : false,
        },
        soundMap: {
          trace: normalized.soundTrace,
          frames: normalized.soundFrames,
          region: normalized.region,
          maxSongs: normalized.maxSongs,
          maxPatchTables: normalized.maxPatchTables,
        },
        vdpAssets: {
          frames: normalized.frames,
          region: normalized.region,
        },
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      const message = `analysis error for ${entry.id}: ${detail}`;
      topWarnings.push(message);
      entries.push({
        ...base,
        rom: romInfo,
        status: "analysis-error",
        failure: { category: "analysis-error", detail },
        metrics: null,
        gaps: [],
        warnings: [detail],
      });
      continue;
    }

    const { metrics, gaps } = buildRomMetrics(rom, analysis);
    entries.push({
      ...base,
      rom: romInfo,
      status: "analyzed",
      failure: null,
      metrics,
      gaps,
      warnings: [...analysis.report.warnings],
    });
  }

  const { summary, gaps } = summarize(entries);
  const report: CorpusMetricsReport = {
    schemaVersion: CORPUS_METRICS_SCHEMA_VERSION,
    format: CORPUS_METRICS_FORMAT,
    source: { engine: "ai-gen-reverser", version: CORPUS_METRICS_SOURCE_VERSION },
    config: {
      frames: normalized.frames,
      region: normalized.region,
      fuzz: normalized.fuzz,
      soundTrace: normalized.soundTrace,
      soundFrames: normalized.soundFrames,
      maxSongs: normalized.maxSongs,
      maxPatchTables: normalized.maxPatchTables,
    },
    summary,
    gaps,
    entries,
    warnings: topWarnings,
  };
  const validation = validateCorpusMetricsReport(report);
  if (!validation.success) {
    throw new CorpusMetricsError(`internal corpus metrics report validation failed: ${validation.errors.join("; ")}`);
  }
  return report;
}

// ---------------------------------------------------------------------------
// Zod-схема, валидация, сериализация
// ---------------------------------------------------------------------------

const codeMetricsSchema = z
  .object({
    functionCount: nonNegativeInt,
    instructionCount: nonNegativeInt,
    codeBytes: nonNegativeInt,
    directCallCount: nonNegativeInt,
    indirectCallCount: nonNegativeInt,
    resolvedIndirectCallCount: nonNegativeInt,
    unresolvedTargetCount: nonNegativeInt,
    unresolvedIndirectCallCount: nonNegativeInt,
    jumpTableCount: nonNegativeInt,
    dataReferenceCount: nonNegativeInt,
    fuzzEnabled: z.boolean(),
    fuzzExecutedRomInstructions: nonNegativeInt,
    fuzzCoveredStaticInstructions: nonNegativeInt,
    instructionCoverageRatio: ratioSchema,
    functionsReachedByFuzz: nonNegativeInt,
    functionCoverageRatio: ratioSchema,
  })
  .strict();

const dataMetricsSchema = z
  .object({
    tableCount: nonNegativeInt,
    dataTableCount: nonNegativeInt,
    recordTableCount: nonNegativeInt,
    pointerTableCount: nonNegativeInt,
    lookupTableCount: nonNegativeInt,
    textCount: nonNegativeInt,
    ruleCount: nonNegativeInt,
    tableBytes: nonNegativeInt,
    textBytes: nonNegativeInt,
    parsedDataBytes: nonNegativeInt,
    nonCodeBytes: nonNegativeInt,
    dataShareRatio: ratioSchema,
    accountedByteRatio: ratioSchema,
    unclassifiedBytes: nonNegativeInt,
    lowConfidenceTableCount: nonNegativeInt,
    lowConfidenceTextCount: nonNegativeInt,
    lowConfidenceRuleCount: nonNegativeInt,
    skippedTableCount: nonNegativeInt,
    runtimeRomReads: nonNegativeInt,
    runtimeRomReadAddresses: nonNegativeInt,
    fuzzTruncatedRuns: nonNegativeInt,
  })
  .strict();

const soundMetricsSchema = z
  .object({
    driver: driverSchema,
    driverConfidence: confidenceSchema,
    driverKnown: z.boolean(),
    songCount: nonNegativeInt,
    musicSongCount: nonNegativeInt,
    sfxSongCount: nonNegativeInt,
    patchTableCount: nonNegativeInt,
    fmTableCount: nonNegativeInt,
    psgTableCount: nonNegativeInt,
    dacTableCount: nonNegativeInt,
    lowConfidenceSongCount: nonNegativeInt,
    lowConfidencePatchTableCount: nonNegativeInt,
    lowConfidenceCandidateCount: nonNegativeInt,
    traceEnabled: z.boolean(),
    audioActive: z.boolean(),
  })
  .strict();

const graphicsMetricsSchema = z
  .object({
    analyzedFrames: positiveInt,
    displayEnabledFrames: nonNegativeInt,
    scenes: nonNegativeInt,
    staticScenes: nonNegativeInt,
    dynamicScenes: nonNegativeInt,
    scrollingScenes: nonNegativeInt,
    palettes: nonNegativeInt,
    tiles: nonNegativeInt,
    spriteFrames: nonNegativeInt,
    animations: nonNegativeInt,
    levels: nonNegativeInt,
  })
  .strict();

const autoconfigSectionSchema = z
  .object({
    name: z.string().min(1).max(128),
    status: sectionStatusSchema,
    confidence: confidenceSchema,
  })
  .strict();

const autoconfigMetricsSchema = z
  .object({
    confidence: confidenceSchema,
    evidenceCount: nonNegativeInt,
    derivedSections: nonNegativeInt,
    partialSections: nonNegativeInt,
    notDerivedSections: nonNegativeInt,
    sections: z.array(autoconfigSectionSchema).min(1),
  })
  .strict();

const romMetricsSchema = z
  .object({
    romBytes: positiveInt,
    code: codeMetricsSchema,
    data: dataMetricsSchema,
    sound: soundMetricsSchema,
    graphics: graphicsMetricsSchema,
    autoconfig: autoconfigMetricsSchema,
  })
  .strict();

const gapSchema = z
  .object({
    code: gapCodeSchema,
    category: gapCategorySchema,
    count: positiveInt,
  })
  .strict();

const gapAggregateSchema = z
  .object({
    code: gapCodeSchema,
    category: gapCategorySchema,
    count: positiveInt,
    entryCount: positiveInt,
    entries: z.array(entryIdSchema).min(1),
  })
  .strict();

const entryReportSchema = z
  .object({
    id: entryIdSchema,
    title: z.string().min(1).optional(),
    kind: kindSchema,
    rom: z
      .object({
        size: nonNegativeInt,
        sha256: sha256Schema,
        path: z.string().min(1).optional(),
      })
      .strict(),
    status: z.enum(["analyzed", "read-error", "analysis-error"]),
    failure: z
      .object({
        category: z.enum(["read-error", "analysis-error"]),
        detail: z.string().min(1),
      })
      .strict()
      .nullable(),
    metrics: romMetricsSchema.nullable(),
    gaps: z.array(gapSchema),
    warnings: z.array(z.string().min(1)),
  })
  .strict();

const summarySchema: z.ZodType<CorpusMetricsSummary> = z
  .object({
    total: nonNegativeInt,
    byKind: z
      .object({ synthetic: nonNegativeInt, homebrew: nonNegativeInt, local: nonNegativeInt })
      .strict(),
    analyzed: nonNegativeInt,
    failed: nonNegativeInt,
    analyzedByKind: z
      .object({ synthetic: nonNegativeInt, homebrew: nonNegativeInt, local: nonNegativeInt })
      .strict(),
    code: z
      .object({
        functionCount: nonNegativeInt,
        instructionCount: nonNegativeInt,
        codeBytes: nonNegativeInt,
        directCallCount: nonNegativeInt,
        indirectCallCount: nonNegativeInt,
        resolvedIndirectCallCount: nonNegativeInt,
        unresolvedTargetCount: nonNegativeInt,
        unresolvedIndirectCallCount: nonNegativeInt,
        jumpTableCount: nonNegativeInt,
        dataReferenceCount: nonNegativeInt,
        fuzzExecutedRomInstructions: nonNegativeInt,
        fuzzCoveredStaticInstructions: nonNegativeInt,
        instructionCoverageRatio: ratioSchema,
        functionsReachedByFuzz: nonNegativeInt,
        functionCoverageRatio: ratioSchema,
      })
      .strict(),
    data: z
      .object({
        tableCount: nonNegativeInt,
        textCount: nonNegativeInt,
        ruleCount: nonNegativeInt,
        tableBytes: nonNegativeInt,
        textBytes: nonNegativeInt,
        parsedDataBytes: nonNegativeInt,
        nonCodeBytes: nonNegativeInt,
        dataShareRatio: ratioSchema,
        accountedByteRatio: ratioSchema,
        unclassifiedBytes: nonNegativeInt,
        lowConfidenceTableCount: nonNegativeInt,
        lowConfidenceTextCount: nonNegativeInt,
        lowConfidenceRuleCount: nonNegativeInt,
        skippedTableCount: nonNegativeInt,
        runtimeRomReads: nonNegativeInt,
        runtimeRomReadAddresses: nonNegativeInt,
        fuzzTruncatedRuns: nonNegativeInt,
      })
      .strict(),
    sound: z
      .object({
        driverKnownEntries: nonNegativeInt,
        driverUnknownEntries: nonNegativeInt,
        songCount: nonNegativeInt,
        patchTableCount: nonNegativeInt,
        lowConfidenceCandidateCount: nonNegativeInt,
      })
      .strict(),
    graphics: z
      .object({
        analyzedFrames: nonNegativeInt,
        displayEnabledFrames: nonNegativeInt,
        scenes: nonNegativeInt,
        palettes: nonNegativeInt,
        tiles: nonNegativeInt,
        spriteFrames: nonNegativeInt,
        animations: nonNegativeInt,
        levels: nonNegativeInt,
      })
      .strict(),
    autoconfig: z
      .object({
        evidenceCount: nonNegativeInt,
        derivedSections: nonNegativeInt,
        partialSections: nonNegativeInt,
        notDerivedSections: nonNegativeInt,
      })
      .strict(),
    gaps: z
      .object({
        totalCount: nonNegativeInt,
        uniqueGapCount: nonNegativeInt,
        entriesWithGaps: nonNegativeInt,
      })
      .strict(),
  })
  .strict();

const reportSchema = z
  .object({
    schemaVersion: z.literal(CORPUS_METRICS_SCHEMA_VERSION),
    format: z.literal(CORPUS_METRICS_FORMAT),
    source: z.object({ engine: z.literal("ai-gen-reverser"), version: z.string().min(1) }).strict(),
    config: z
      .object({
        frames: z.number().int().min(1).max(MAX_CORPUS_METRICS_FRAMES),
        region: z.enum(["ntsc", "pal"]),
        fuzz: z
          .object({
            enabled: z.boolean(),
            iterations: nonNegativeInt,
            frames: nonNegativeInt,
            seed: z.number().int().min(0).max(0xffffffff),
            maxStepsPerRun: positiveInt,
          })
          .strict(),
        soundTrace: z.boolean(),
        soundFrames: z.number().int().min(1).max(MAX_CORPUS_METRICS_SOUND_FRAMES),
        maxSongs: z.number().int().min(1).max(MAX_CORPUS_METRICS_MAX_SONGS),
        maxPatchTables: z.number().int().min(1).max(MAX_CORPUS_METRICS_MAX_PATCH_TABLES),
      })
      .strict(),
    summary: summarySchema,
    gaps: z.array(gapAggregateSchema),
    entries: z.array(entryReportSchema).min(1),
    warnings: z.array(z.string().min(1)),
  })
  .strict();

function compareSummaryField(
  issues: string[],
  path: string,
  actual: unknown,
  expected: unknown,
): void {
  if (actual !== expected) issues.push(`${path}: expected ${String(expected)}, got ${String(actual)}`);
}

function collectReportIssues(report: CorpusMetricsReport): string[] {
  const issues: string[] = [];
  const { entries, summary, gaps, config } = report;
  if (config.fuzz.enabled) {
    if (config.fuzz.iterations < 1 || config.fuzz.iterations > MAX_CORPUS_METRICS_FUZZ_ITERATIONS) {
      issues.push(`config.fuzz.iterations: must be in 1..${MAX_CORPUS_METRICS_FUZZ_ITERATIONS} when fuzz is enabled`);
    }
    if (config.fuzz.frames < 1 || config.fuzz.frames > MAX_CORPUS_METRICS_FUZZ_FRAMES) {
      issues.push(`config.fuzz.frames: must be in 1..${MAX_CORPUS_METRICS_FUZZ_FRAMES} when fuzz is enabled`);
    }
  } else if (config.fuzz.iterations !== 0 || config.fuzz.frames !== 0) {
    issues.push("config.fuzz: disabled fuzz must have iterations 0 and frames 0");
  }

  const entriesById = new Map<string, CorpusMetricsEntryReport>();
  for (const [index, entry] of entries.entries()) {
    if (entriesById.has(entry.id)) issues.push(`entries[${index}].id: duplicate entry id ${entry.id}`);
    entriesById.set(entry.id, entry);
    if (entry.status === "analyzed") {
      if (entry.failure !== null) issues.push(`entries[${index}].failure: analyzed entry must not have failure`);
      if (entry.metrics === null) issues.push(`entries[${index}].metrics: analyzed entry requires metrics`);
      if (entry.metrics) {
        const m = entry.metrics;
        if (m.romBytes !== entry.rom.size) {
          issues.push(`entries[${index}].metrics.romBytes: must equal rom.size`);
        }
        if (m.code.unresolvedIndirectCallCount > m.code.indirectCallCount) {
          issues.push(`entries[${index}].metrics.code.unresolvedIndirectCallCount: must not exceed indirectCallCount`);
        }
        if (m.code.resolvedIndirectCallCount > m.code.indirectCallCount) {
          issues.push(`entries[${index}].metrics.code.resolvedIndirectCallCount: must not exceed indirectCallCount`);
        }
        if (m.code.functionsReachedByFuzz > m.code.functionCount) {
          issues.push(`entries[${index}].metrics.code.functionsReachedByFuzz: must not exceed functionCount`);
        }
        if (m.code.fuzzCoveredStaticInstructions > m.code.instructionCount) {
          issues.push(`entries[${index}].metrics.code.fuzzCoveredStaticInstructions: must not exceed instructionCount`);
        }
        if (!m.code.fuzzEnabled && (m.code.instructionCoverageRatio !== 0 || m.code.functionCoverageRatio !== 0)) {
          issues.push(`entries[${index}].metrics.code: disabled fuzz must have zero coverage ratios`);
        }
        const expectedInstructionRatio = m.code.fuzzEnabled
          ? roundRatio(m.code.fuzzCoveredStaticInstructions, m.code.instructionCount)
          : 0;
        if (m.code.instructionCoverageRatio !== expectedInstructionRatio) {
          issues.push(`entries[${index}].metrics.code.instructionCoverageRatio: must equal ${expectedInstructionRatio}`);
        }
        const expectedFunctionRatio = m.code.fuzzEnabled
          ? roundRatio(m.code.functionsReachedByFuzz, m.code.functionCount)
          : 0;
        if (m.code.functionCoverageRatio !== expectedFunctionRatio) {
          issues.push(`entries[${index}].metrics.code.functionCoverageRatio: must equal ${expectedFunctionRatio}`);
        }
        if (m.code.codeBytes > m.romBytes) {
          issues.push(`entries[${index}].metrics.code.codeBytes: must not exceed romBytes`);
        }
        const roleSum =
          m.data.dataTableCount +
          m.data.recordTableCount +
          m.data.pointerTableCount +
          m.data.lookupTableCount;
        if (roleSum !== m.data.tableCount) {
          issues.push(`entries[${index}].metrics.data: table role counts must sum to tableCount`);
        }
        if (m.data.nonCodeBytes !== Math.max(0, m.romBytes - m.code.codeBytes)) {
          issues.push(`entries[${index}].metrics.data.nonCodeBytes: must equal romBytes - codeBytes`);
        }
        if (m.data.parsedDataBytes > m.data.nonCodeBytes) {
          issues.push(`entries[${index}].metrics.data.parsedDataBytes: must not exceed nonCodeBytes`);
        }
        if (m.data.tableBytes > m.data.parsedDataBytes + m.code.codeBytes) {
          issues.push(`entries[${index}].metrics.data.tableBytes: inconsistent with ROM bytes`);
        }
        if (m.data.unclassifiedBytes !== m.romBytes - m.code.codeBytes - m.data.parsedDataBytes) {
          issues.push(`entries[${index}].metrics.data.unclassifiedBytes: must equal romBytes - codeBytes - parsedDataBytes`);
        }
        const expectedDataShare = roundRatio(m.data.parsedDataBytes, m.data.nonCodeBytes);
        if (m.data.dataShareRatio !== expectedDataShare) {
          issues.push(`entries[${index}].metrics.data.dataShareRatio: must equal ${expectedDataShare}`);
        }
        const expectedAccounted = roundRatio(m.code.codeBytes + m.data.parsedDataBytes, m.romBytes);
        if (m.data.accountedByteRatio !== expectedAccounted) {
          issues.push(`entries[${index}].metrics.data.accountedByteRatio: must equal ${expectedAccounted}`);
        }
        if (m.sound.driverKnown !== (m.sound.driver !== "unknown")) {
          issues.push(`entries[${index}].metrics.sound.driverKnown: must match driver`);
        }
        if (m.sound.lowConfidenceCandidateCount !== m.sound.lowConfidenceSongCount + m.sound.lowConfidencePatchTableCount) {
          issues.push(`entries[${index}].metrics.sound.lowConfidenceCandidateCount: must equal song + patch table low-confidence counts`);
        }
        const audioSections = m.autoconfig.sections;
        const derived = audioSections.filter((section) => section.status === "derived").length;
        const partial = audioSections.filter((section) => section.status === "partial").length;
        const notDerived = audioSections.filter((section) => section.status === "not-derived").length;
        if (m.autoconfig.derivedSections !== derived) {
          issues.push(`entries[${index}].metrics.autoconfig.derivedSections: must equal derived sections`);
        }
        if (m.autoconfig.partialSections !== partial) {
          issues.push(`entries[${index}].metrics.autoconfig.partialSections: must equal partial sections`);
        }
        if (m.autoconfig.notDerivedSections !== notDerived) {
          issues.push(`entries[${index}].metrics.autoconfig.notDerivedSections: must equal not-derived sections`);
        }
      }
    } else {
      if (entry.failure === null) issues.push(`entries[${index}].failure: failed entry requires failure`);
      if (entry.metrics !== null) issues.push(`entries[${index}].metrics: failed entry must have metrics null`);
      if (entry.gaps.length > 0) issues.push(`entries[${index}].gaps: failed entry must not have gaps`);
      if (entry.status === "read-error") {
        if (entry.failure?.category !== "read-error") {
          issues.push(`entries[${index}].failure.category: read-error entry requires read-error failure`);
        }
        if (entry.rom.size !== 0 || entry.rom.sha256 !== "0".repeat(64)) {
          issues.push(`entries[${index}].rom: read-error entry must have zero size and sha256`);
        }
      }
      if (entry.status === "analysis-error") {
        if (entry.failure?.category !== "analysis-error") {
          issues.push(`entries[${index}].failure.category: analysis-error entry requires analysis-error failure`);
        }
        if (entry.rom.size === 0) issues.push(`entries[${index}].rom.size: analysis-error entry has ROM bytes`);
      }
    }
    for (let gapIndex = 1; gapIndex < entry.gaps.length; gapIndex++) {
      if (entry.gaps[gapIndex].code <= entry.gaps[gapIndex - 1].code) {
        issues.push(`entries[${index}].gaps: must be sorted by unique code`);
        break;
      }
    }
    for (const gap of entry.gaps) {
      if (!gap.code.startsWith(`${gap.category}.`)) {
        issues.push(`entries[${index}].gaps: code ${gap.code} does not match category ${gap.category}`);
      }
    }
  }

  // Согласованность summary с entries.
  compareSummaryField(issues, "summary.total", summary.total, entries.length);
  for (const kind of CORPUS_METRICS_KINDS) {
    compareSummaryField(
      issues,
      `summary.byKind.${kind}`,
      summary.byKind[kind],
      entries.filter((entry) => entry.kind === kind).length,
    );
    compareSummaryField(
      issues,
      `summary.analyzedByKind.${kind}`,
      summary.analyzedByKind[kind],
      entries.filter((entry) => entry.status === "analyzed" && entry.kind === kind).length,
    );
  }
  const analyzed = entries.filter((entry) => entry.status === "analyzed");
  const analyzedWithMetrics = analyzed.filter(
    (entry): entry is CorpusMetricsEntryReport & { metrics: CorpusMetricsRomMetrics } =>
      entry.metrics !== null,
  );
  compareSummaryField(issues, "summary.analyzed", summary.analyzed, analyzed.length);
  compareSummaryField(issues, "summary.failed", summary.failed, entries.length - analyzed.length);

  const sum = (pick: (m: CorpusMetricsRomMetrics) => number): number =>
    analyzedWithMetrics.reduce((total, entry) => total + pick(entry.metrics), 0);
  const codeFields = [
    "functionCount",
    "instructionCount",
    "codeBytes",
    "directCallCount",
    "indirectCallCount",
    "resolvedIndirectCallCount",
    "unresolvedTargetCount",
    "unresolvedIndirectCallCount",
    "jumpTableCount",
    "dataReferenceCount",
    "fuzzExecutedRomInstructions",
    "fuzzCoveredStaticInstructions",
    "functionsReachedByFuzz",
  ] as const;
  for (const field of codeFields) {
    compareSummaryField(issues, `summary.code.${field}`, summary.code[field], sum((m) => m.code[field]));
  }
  const expectedInstructionCoverage = roundRatio(
    summary.code.fuzzCoveredStaticInstructions,
    summary.code.instructionCount,
  );
  compareSummaryField(
    issues,
    "summary.code.instructionCoverageRatio",
    summary.code.instructionCoverageRatio,
    expectedInstructionCoverage,
  );
  const expectedFunctionCoverage = roundRatio(summary.code.functionsReachedByFuzz, summary.code.functionCount);
  compareSummaryField(
    issues,
    "summary.code.functionCoverageRatio",
    summary.code.functionCoverageRatio,
    expectedFunctionCoverage,
  );

  const dataFields = [
    "tableCount",
    "textCount",
    "ruleCount",
    "tableBytes",
    "textBytes",
    "parsedDataBytes",
    "nonCodeBytes",
    "unclassifiedBytes",
    "lowConfidenceTableCount",
    "lowConfidenceTextCount",
    "lowConfidenceRuleCount",
    "skippedTableCount",
    "runtimeRomReads",
    "runtimeRomReadAddresses",
    "fuzzTruncatedRuns",
  ] as const;
  for (const field of dataFields) {
    compareSummaryField(issues, `summary.data.${field}`, summary.data[field], sum((m) => m.data[field]));
  }
  compareSummaryField(
    issues,
    "summary.data.dataShareRatio",
    summary.data.dataShareRatio,
    roundRatio(summary.data.parsedDataBytes, summary.data.nonCodeBytes),
  );
  const totalRomBytes = sum((m) => m.romBytes);
  const totalAccounted = sum((m) => m.code.codeBytes + m.data.parsedDataBytes);
  compareSummaryField(
    issues,
    "summary.data.accountedByteRatio",
    summary.data.accountedByteRatio,
    roundRatio(totalAccounted, totalRomBytes),
  );

  compareSummaryField(
    issues,
    "summary.sound.driverKnownEntries",
    summary.sound.driverKnownEntries,
    sum((m) => (m.sound.driverKnown ? 1 : 0)),
  );
  compareSummaryField(
    issues,
    "summary.sound.driverUnknownEntries",
    summary.sound.driverUnknownEntries,
    sum((m) => (m.sound.driverKnown ? 0 : 1)),
  );
  for (const field of ["songCount", "patchTableCount", "lowConfidenceCandidateCount"] as const) {
    compareSummaryField(issues, `summary.sound.${field}`, summary.sound[field], sum((m) => m.sound[field]));
  }
  for (const field of [
    "analyzedFrames",
    "displayEnabledFrames",
    "scenes",
    "palettes",
    "tiles",
    "spriteFrames",
    "animations",
    "levels",
  ] as const) {
    compareSummaryField(issues, `summary.graphics.${field}`, summary.graphics[field], sum((m) => m.graphics[field]));
  }
  for (const field of ["evidenceCount", "derivedSections", "partialSections", "notDerivedSections"] as const) {
    compareSummaryField(
      issues,
      `summary.autoconfig.${field}`,
      summary.autoconfig[field],
      sum((m) => m.autoconfig[field]),
    );
  }

  // Агрегат пробелов.
  const recomputed = new Map<string, { category: CorpusMetricsGapCategory; count: number; entries: Set<string> }>();
  let totalGapCount = 0;
  let entriesWithGaps = 0;
  for (const entry of entries) {
    if (entry.gaps.length > 0) entriesWithGaps++;
    for (const gap of entry.gaps) {
      totalGapCount += gap.count;
      const existing = recomputed.get(gap.code);
      if (existing) {
        existing.count += gap.count;
        existing.entries.add(entry.id);
      } else {
        recomputed.set(gap.code, { category: gap.category, count: gap.count, entries: new Set([entry.id]) });
      }
    }
  }
  compareSummaryField(issues, "summary.gaps.totalCount", summary.gaps.totalCount, totalGapCount);
  compareSummaryField(issues, "summary.gaps.uniqueGapCount", summary.gaps.uniqueGapCount, recomputed.size);
  compareSummaryField(issues, "summary.gaps.entriesWithGaps", summary.gaps.entriesWithGaps, entriesWithGaps);
  if (gaps.length !== recomputed.size) {
    issues.push(`gaps: expected ${recomputed.size} unique gap(s), got ${gaps.length}`);
  }
  const seenGapCodes = new Set<string>();
  for (const [index, gap] of gaps.entries()) {
    if (seenGapCodes.has(gap.code)) issues.push(`gaps[${index}].code: duplicate gap code ${gap.code}`);
    seenGapCodes.add(gap.code);
    const expected = recomputed.get(gap.code);
    if (!expected) {
      issues.push(`gaps[${index}].code: unknown gap code ${gap.code}`);
      continue;
    }
    compareSummaryField(issues, `gaps[${index}].category`, gap.category, expected.category);
    compareSummaryField(issues, `gaps[${index}].count`, gap.count, expected.count);
    compareSummaryField(issues, `gaps[${index}].entryCount`, gap.entryCount, expected.entries.size);
    const expectedEntries = [...expected.entries].sort(compareStrings);
    if (gap.entries.join("|") !== expectedEntries.join("|")) {
      issues.push(`gaps[${index}].entries: must list affected entry ids sorted`);
    }
    if (index > 0) {
      const previous = gaps[index - 1];
      const outOfOrder =
        previous.entryCount < gap.entryCount ||
        (previous.entryCount === gap.entryCount && previous.count < gap.count) ||
        (previous.entryCount === gap.entryCount &&
          previous.count === gap.count &&
          compareStrings(previous.code, gap.code) > 0);
      if (outOfOrder) issues.push(`gaps[${index}]: gaps must be sorted by entryCount desc, count desc, code asc`);
    }
  }
  return issues;
}

export function validateCorpusMetricsReport(
  value: unknown,
): { success: true; report: CorpusMetricsReport } | { success: false; errors: string[] } {
  const parsed = reportSchema.safeParse(value);
  if (!parsed.success) {
    return {
      success: false,
      errors: parsed.error.issues.map((issue) => {
        const where = issue.path.length > 0 ? issue.path.join(".") : "(root)";
        return `${where}: ${issue.message}`;
      }),
    };
  }
  const report = parsed.data as CorpusMetricsReport;
  const issues = collectReportIssues(report);
  if (issues.length > 0) return { success: false, errors: issues };
  return { success: true, report };
}

export class CorpusMetricsValidationError extends Error {
  readonly errors: string[];
  constructor(errors: string[]) {
    super(`Invalid corpus metrics report: ${errors.join("; ")}`);
    this.name = "CorpusMetricsValidationError";
    this.errors = errors;
  }
}

export function parseCorpusMetricsReport(value: unknown): CorpusMetricsReport {
  const result = validateCorpusMetricsReport(value);
  if (!result.success) throw new CorpusMetricsValidationError(result.errors);
  return result.report;
}

export function parseCorpusMetricsReportJson(text: string): CorpusMetricsReport {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new CorpusMetricsValidationError([
      `invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
    ]);
  }
  return parseCorpusMetricsReport(value);
}

export function stringifyCorpusMetricsReport(report: CorpusMetricsReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}

export function computeCorpusMetricsHash(report: CorpusMetricsReport): string {
  return sha256Hex(canonicalJson(report));
}
