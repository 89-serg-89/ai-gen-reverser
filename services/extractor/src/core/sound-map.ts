// Этап 10.4: звук из трасс без game-конфига.
// Прогоняет ROM во встроенном эмуляторе с трассировкой обращений Z80 к ROM-окну
// (банк-регистр + 32КБ окно) и захваченным PCM, а также собирает статические ссылки
// из карты кода (10.1). Кандидаты GEMS-структур (песни, FM/PSG/DAC-таблицы) ищутся
// среди адресов, прочитанных Z80 или упомянутых 68k-кодом, и проверяются
// существующими GEMS-парсерами (parseGemsSong/parseGemsPatchTable/parseGemsPsgTable/
// parseGemsDacTable) с evidence/confidence. Для найденных GEMS-песен пишутся MIDI,
// а сырой PCM трассы — в WAV: звук не зависит от наличия конфига и формата драйвера.

import { z } from "zod";
import { canonicalJson, sha256Hex } from "@ai-gen-reverser/contracts/content-hash.js";
import { encodeWavPcm16 } from "@ai-gen-reverser/runtime/core/audio-synth.js";
import { cyclesPerFrameForRegion } from "@ai-gen-reverser/runtime/core/genesis-region.js";
import { detectSoundDriver, type SoundDriverDetection } from "./sound.js";
import { analyzeRomCodeMap, type CodeMapDataReference } from "./code-map.js";
import {
  assertMeaningfulGemsSong,
  buildMidiFromGemsSong,
  parseGemsSong,
  type GemsSong,
} from "./midi.js";
import { DEFAULT_DAC_SAMPLE_RATE } from "@ai-gen-reverser/contracts/sound-bank.js";
import {
  parseGemsDacTable,
  parseGemsPatchTable,
  parseGemsPsgTable,
} from "./audio-extract.js";
import { runM68kEmulator, type EmulatorInputFrame } from "./m68k-emulator.js";
import type { SoundTraceRomReadRange } from "./genesis-sound.js";

export const SOUND_MAP_SCHEMA_VERSION = 1 as const;
export const SOUND_MAP_FORMAT = "sound-map" as const;
export const SOUND_MAP_SOURCE_VERSION = "0.1.0";

export const DEFAULT_SOUND_MAP_FRAMES = 120;
export const MAX_SOUND_MAP_FRAMES = 600;
export const DEFAULT_SOUND_MAP_MAX_SONGS = 64;
export const MAX_SOUND_MAP_MAX_SONGS = 256;
export const DEFAULT_SOUND_MAP_MAX_PATCH_TABLES = 64;
export const MAX_SOUND_MAP_MAX_PATCH_TABLES = 256;
export const DEFAULT_SOUND_MAP_MUSIC_DURATION_TICKS = 3072;
export const MAX_SOUND_MAP_MUSIC_DURATION_TICKS = 100_000;
export const DEFAULT_SOUND_MAP_SFX_DURATION_TICKS = 120;
export const MAX_SOUND_MAP_SFX_DURATION_TICKS = 10_000;
export const DEFAULT_SOUND_MAP_MAX_STEPS = 200_000_000;
export const MAX_SOUND_MAP_MAX_STEPS = 500_000_000;
export const DEFAULT_SOUND_MAP_SAMPLE_RATE = 44100;
export const MIN_SOUND_MAP_SAMPLE_RATE = 1000;
export const MAX_SOUND_MAP_SAMPLE_RATE = 192_000;
export const DEFAULT_SOUND_MAP_MAX_TRACE_ADDRESSES = 200_000;
export const MAX_SOUND_MAP_MAX_TRACE_ADDRESSES = 1_000_000;
export const DEFAULT_SOUND_MAP_MAX_SONG_SCAN = 128;
export const SOUND_MAP_EVIDENCE_LIMIT = 8;

const BASE36_SAFE = /^[a-z0-9_]+$/;

export class SoundMapError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SoundMapError";
  }
}

export type SoundMapConfidence = "high" | "medium" | "low";
export type SoundMapPatchTableKind = "fm" | "psg" | "dac";

export interface SoundMapOptions {
  /** Сколько кадров эмулировать и записывать в трассу (1..600). */
  frames?: number;
  region?: "ntsc" | "pal";
  cyclesPerFrame?: number;
  maxSteps?: number;
  inputFrames?: EmulatorInputFrame[];
  audioSampleRate?: number;
  /** Максимум найденных GEMS-песен (с приоритетом музыкальных). */
  maxSongs?: number;
  /** Максимум найденных GEMS-таблиц патчей. */
  maxPatchTables?: number;
  musicDurationTicks?: number;
  sfxDurationTicks?: number;
  maxTraceAddresses?: number;
  /** false — не запускать эмулятор (только статические ссылки без трассы и PCM). */
  trace?: boolean;
}

interface ResolvedOptions {
  frames: number;
  region: "ntsc" | "pal";
  cyclesPerFrame: number;
  maxSteps: number;
  inputFrames?: EmulatorInputFrame[];
  audioSampleRate: number;
  maxSongs: number;
  maxPatchTables: number;
  musicDurationTicks: number;
  sfxDurationTicks: number;
  maxTraceAddresses: number;
  trace: boolean;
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
    throw new SoundMapError(`${label} must be an integer in ${min}..${max}`);
  }
  return resolved;
}

function resolveOptions(options: SoundMapOptions): ResolvedOptions {
  const frames = intInRange(options.frames, DEFAULT_SOUND_MAP_FRAMES, 1, MAX_SOUND_MAP_FRAMES, "frames");
  const region = options.region ?? "ntsc";
  if (region !== "ntsc" && region !== "pal") {
    throw new SoundMapError("region must be 'ntsc' or 'pal'");
  }
  const cyclesPerFrame = intInRange(
    options.cyclesPerFrame,
    cyclesPerFrameForRegion(region),
    1,
    10_000_000,
    "cyclesPerFrame",
  );
  const defaultMaxSteps = Math.min(
    MAX_SOUND_MAP_MAX_STEPS,
    Math.max(1_000_000, frames * 1_000_000),
  );
  const maxSteps = intInRange(options.maxSteps, defaultMaxSteps, 1, MAX_SOUND_MAP_MAX_STEPS, "maxSteps");
  const audioSampleRate = intInRange(
    options.audioSampleRate,
    DEFAULT_SOUND_MAP_SAMPLE_RATE,
    MIN_SOUND_MAP_SAMPLE_RATE,
    MAX_SOUND_MAP_SAMPLE_RATE,
    "audioSampleRate",
  );
  const maxSongs = intInRange(options.maxSongs, DEFAULT_SOUND_MAP_MAX_SONGS, 1, MAX_SOUND_MAP_MAX_SONGS, "maxSongs");
  const maxPatchTables = intInRange(
    options.maxPatchTables,
    DEFAULT_SOUND_MAP_MAX_PATCH_TABLES,
    1,
    MAX_SOUND_MAP_MAX_PATCH_TABLES,
    "maxPatchTables",
  );
  const musicDurationTicks = intInRange(
    options.musicDurationTicks,
    DEFAULT_SOUND_MAP_MUSIC_DURATION_TICKS,
    1,
    MAX_SOUND_MAP_MUSIC_DURATION_TICKS,
    "musicDurationTicks",
  );
  const sfxDurationTicks = intInRange(
    options.sfxDurationTicks,
    DEFAULT_SOUND_MAP_SFX_DURATION_TICKS,
    1,
    MAX_SOUND_MAP_SFX_DURATION_TICKS,
    "sfxDurationTicks",
  );
  const maxTraceAddresses = intInRange(
    options.maxTraceAddresses,
    DEFAULT_SOUND_MAP_MAX_TRACE_ADDRESSES,
    1,
    MAX_SOUND_MAP_MAX_TRACE_ADDRESSES,
    "maxTraceAddresses",
  );
  return {
    frames,
    region,
    cyclesPerFrame,
    maxSteps,
    ...(options.inputFrames !== undefined ? { inputFrames: options.inputFrames } : {}),
    audioSampleRate,
    maxSongs,
    maxPatchTables,
    musicDurationTicks,
    sfxDurationTicks,
    maxTraceAddresses,
    trace: options.trace !== false,
  };
}

function hexAddress(value: number, width = 6): string {
  return `0x${value.toString(16).toUpperCase().padStart(width, "0")}`;
}

function sha256Bytes(bytes: Uint8Array): string {
  return sha256Hex(bytes);
}

// ---------------------------------------------------------------------------
// Отчёт (типы)
// ---------------------------------------------------------------------------

export interface SoundMapDriverInfo {
  driver: SoundDriverDetection["driver"];
  confidence: SoundMapConfidence;
  mode: SoundDriverDetection["mode"];
  romAddress: number | null;
  hexRomAddress: string | null;
  size: number | null;
  romSize: number | null;
  compression: SoundDriverDetection["compression"] | null;
  evidence: string[];
}

export interface SoundMapSongTrack {
  index: number;
  startAddress: number;
  hexStartAddress: string;
  noteCount: number;
  programChangeCount: number;
  usesFrameClock: boolean;
  stoppedAtTick: number | null;
}

export interface SoundMapSongReference {
  kind: "static-ref" | "trace-read";
  functionKey: string | null;
  instructionAddress: number | null;
  hexInstructionAddress: string | null;
  readAddresses: number;
  readCount: number;
  evidence: string;
}

export interface SoundMapSongCandidate {
  id: string;
  kind: "music" | "sfx";
  bankAddress: number;
  hexBankAddress: string;
  songId: number;
  headerAddress: number;
  hexHeaderAddress: string;
  trackCount: number;
  noteCount: number;
  programChangeCount: number;
  durationTicks: number;
  durationSeconds: number;
  frameClock: boolean;
  tempoEventCount: number;
  tracks: SoundMapSongTrack[];
  references: SoundMapSongReference[];
  evidence: string[];
  confidence: SoundMapConfidence;
  midiArtifact: string | null;
}

export interface SoundMapPatchTableReference {
  kind: "static-ref" | "trace-read";
  functionKey: string | null;
  instructionAddress: number | null;
  hexInstructionAddress: string | null;
  readAddresses: number;
  readCount: number;
  evidence: string;
}

export interface SoundMapDacSampleInfo {
  index: number;
  dataAddress: number;
  hexDataAddress: string;
  length: number;
  rate: number;
  traceReadAddresses: number;
}

export interface SoundMapPatchTableCandidate {
  id: string;
  kind: SoundMapPatchTableKind;
  address: number;
  hexAddress: string;
  recordCount: number;
  /** FM: всего/по видам записей; PSG: число огибающих; DAC: число сэмплов. */
  summary: {
    fmPatchCount?: number;
    dacPatchCount?: number;
    psgPatchCount?: number;
    specialModePatchCount?: number;
    skippedPatchCount?: number;
    psgInstrumentCount?: number;
    psgEnvelopeStepCount?: number;
    dacSampleCount?: number;
    dacTotalBytes?: number;
  };
  dacSamples?: SoundMapDacSampleInfo[];
  references: SoundMapPatchTableReference[];
  evidence: string[];
  confidence: SoundMapConfidence;
}

export interface SoundMapAudioSummary {
  captured: boolean;
  sampleRate: number;
  channels: 2;
  frames: number;
  bytes: number;
  sha256: string | null;
  peak: number;
  rms: number;
  silent: boolean;
}

export interface SoundMapArtifactInfo {
  path: string;
  format: "midi" | "wav";
  bytes: number;
  sha256: string;
  songId: string | null;
}

export interface SoundMapSummary {
  driver: SoundDriverDetection["driver"];
  songCount: number;
  musicSongCount: number;
  sfxSongCount: number;
  patchTableCount: number;
  fmTableCount: number;
  psgTableCount: number;
  dacTableCount: number;
  dacSampleCount: number;
  staticReferenceCount: number;
  traceReadRangeCount: number;
  z80RomReads: number;
  uniqueRomReadAddresses: number;
  audioActive: boolean;
  artifactCount: number;
  midiArtifactCount: number;
  wavArtifactCount: number;
}

export interface SoundMapReport {
  schemaVersion: 1;
  format: "sound-map";
  source: { engine: string; version: string };
  rom: { size: number; sha256: string };
  config: {
    frames: number;
    region: "ntsc" | "pal";
    cyclesPerFrame: number;
    maxSteps: number;
    audioSampleRate: number;
    maxSongs: number;
    maxPatchTables: number;
    musicDurationTicks: number;
    sfxDurationTicks: number;
    maxTraceAddresses: number;
    trace: boolean;
  };
  driver: SoundMapDriverInfo;
  trace: {
    frames: number;
    steps: number;
    stopReason: string;
    z80Steps: number;
    z80Halted: boolean;
    z80UnsupportedOpcodes: number;
    z80RomReads: number;
    uniqueRomReadAddresses: number;
    truncated: boolean;
    bankWrites: number;
    z80RamZ80Writes: number;
    z80Ram68kWrites: number;
    ymRegisterWrites: number;
    psgWrites: number;
    romReadRanges: SoundTraceRomReadRange[];
  };
  /** Статические ссылки 68k-кода на ROM (кандидаты без трассы). */
  staticReferenceCount: number;
  audio: SoundMapAudioSummary;
  summary: SoundMapSummary;
  songs: SoundMapSongCandidate[];
  patchTables: SoundMapPatchTableCandidate[];
  artifacts: SoundMapArtifactInfo[];
  warnings: string[];
}

export interface SoundMapArtifact {
  path: string;
  format: "midi" | "wav";
  bytes: Buffer;
}

export interface SoundMapAnalysis {
  report: SoundMapReport;
  artifacts: SoundMapArtifact[];
}

// ---------------------------------------------------------------------------
// Индексы трассы и статических ссылок
// ---------------------------------------------------------------------------

class TraceReadIndex {
  private readonly addresses: number[];
  private readonly prefixReads: number[];

  constructor(readAddresses: number[], readsByAddress: Map<number, number> | null) {
    this.addresses = readAddresses;
    this.prefixReads = new Array(readAddresses.length + 1).fill(0);
    for (let i = 0; i < readAddresses.length; i++) {
      this.prefixReads[i + 1] = this.prefixReads[i] + (readsByAddress?.get(readAddresses[i]) ?? 1);
    }
  }

  private lowerBound(value: number): number {
    let low = 0;
    let high = this.addresses.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (this.addresses[mid]! < value) low = mid + 1;
      else high = mid;
    }
    return low;
  }

  stats(start: number, length: number): { addresses: number; reads: number } {
    if (length <= 0 || this.addresses.length === 0) return { addresses: 0, reads: 0 };
    const from = this.lowerBound(start);
    const to = this.lowerBound(start + length);
    const addresses = to - from;
    const reads = this.prefixReads[to]! - this.prefixReads[from]!;
    return { addresses, reads };
  }

  has(address: number): boolean {
    const index = this.lowerBound(address);
    return this.addresses[index] === address;
  }
}

interface StaticReferenceGroup {
  count: number;
  references: CodeMapDataReference[];
}

function groupStaticReferences(report: ReturnType<typeof analyzeRomCodeMap>, romSize: number): Map<number, StaticReferenceGroup> {
  const map = new Map<number, StaticReferenceGroup>();
  for (const reference of report.dataReferences) {
    if (reference.region !== "rom") continue;
    const target = reference.targetAddress;
    if (!Number.isInteger(target) || target < 0 || target >= romSize) continue;
    const existing = map.get(target);
    if (existing) {
      existing.count++;
      if (existing.references.length < SOUND_MAP_EVIDENCE_LIMIT) existing.references.push(reference);
    } else {
      map.set(target, { count: 1, references: [reference] });
    }
  }
  return map;
}

function staticEvidenceLines(group: StaticReferenceGroup): string[] {
  return group.references.map(
    (ref) =>
      `68k code ${ref.functionKey} at ${hexAddress(ref.instructionAddress)} references ROM ${hexAddress(ref.targetAddress)} (${ref.kind}, ${ref.width})`,
  );
}

function traceReadIndex(
  readAddresses: number[],
  readCounts: number[] | null,
): TraceReadIndex {
  const counts = new Map<number, number>();
  if (readCounts !== null) {
    for (let i = 0; i < Math.min(readAddresses.length, readCounts.length); i++) {
      counts.set(readAddresses[i]!, readCounts[i]!);
    }
  }
  return new TraceReadIndex(readAddresses, readCounts !== null ? counts : null);
}

// ---------------------------------------------------------------------------
// Кандидаты GEMS-таблиц и песен
// ---------------------------------------------------------------------------

function readU16LE(rom: Buffer, offset: number): number | null {
  if (offset < 0 || offset + 2 > rom.length) return null;
  return rom.readUInt16LE(offset);
}

function readU32LE(rom: Buffer, offset: number): number | null {
  if (offset < 0 || offset + 4 > rom.length) return null;
  return rom.readUInt32LE(offset) >>> 0;
}

function quickPatchTableCandidate(rom: Buffer, address: number): boolean {
  const firstOffset = readU16LE(rom, address);
  if (firstOffset === null) return false;
  // FM/PSG-таблицы начинаются с u16 длины таблицы offset'ов (чётный, >= 4 байт).
  if (firstOffset < 2 || firstOffset % 2 !== 0 || firstOffset > 4096) return false;
  if (address + firstOffset > rom.length) return false;
  return true;
}

function quickDacTableCandidate(rom: Buffer, address: number): boolean {
  if (address + 12 > rom.length) return false;
  const firstFlags = rom[address]!;
  const firstStart = readU32LE(rom, address + 1);
  const firstLength = readU32LE(rom, address + 6);
  if (firstFlags === 0) return false;
  if (firstStart === null || firstLength === null) return false;
  if (firstStart < 12 || firstStart > 4096 || firstLength === 0 || firstLength > 500_000) return false;
  return address + firstStart + firstLength <= rom.length;
}

function probePatchTables(
  rom: Buffer,
  candidates: number[],
  staticRefs: Map<number, StaticReferenceGroup>,
  traceIndex: TraceReadIndex,
  limit: number,
  songBankAddresses: Set<number>,
): { tables: SoundMapPatchTableCandidate[]; warnings: string[] } {
  const found: Array<SoundMapPatchTableCandidate & { _score: number }> = [];
  const warnings: string[] = [];
  const seen = new Set<string>();
  const pushCandidate = (
    kind: SoundMapPatchTableKind,
    address: number,
    recordCount: number,
    summary: SoundMapPatchTableCandidate["summary"],
    parserWarnings: string[],
    dacSamples: SoundMapDacSampleInfo[] | undefined,
    traceStats: { addresses: number; reads: number },
  ): void => {
    const key = `${kind}:${address}`;
    if (seen.has(key)) return;
    seen.add(key);
    const group = staticRefs.get(address);
    const references: SoundMapPatchTableReference[] = [];
    if (group) {
      for (const ref of group.references) {
        references.push({
          kind: "static-ref",
          functionKey: ref.functionKey,
          instructionAddress: ref.instructionAddress,
          hexInstructionAddress: hexAddress(ref.instructionAddress),
          readAddresses: 0,
          readCount: 0,
          evidence: `${ref.functionKey} at ${hexAddress(ref.instructionAddress)} references ${hexAddress(address)} (${ref.kind}, ${ref.width})`,
        });
      }
    }
    if (traceStats.addresses > 0) {
      references.push({
        kind: "trace-read",
        functionKey: null,
        instructionAddress: null,
        hexInstructionAddress: null,
        readAddresses: traceStats.addresses,
        readCount: traceStats.reads,
        evidence: `Z80 read ${traceStats.reads} byte(s) across ${traceStats.addresses} address(es) in the table region`,
      });
    }
    const evidence: string[] = [];
    for (const ref of references.slice(0, SOUND_MAP_EVIDENCE_LIMIT)) evidence.push(ref.evidence);
    const parserSummary =
      kind === "fm"
        ? `${recordCount} FM/DAC/PSG patch record(s) parsed`
        : kind === "psg"
          ? `${recordCount} PSG instrument(s) parsed`
          : `${recordCount} DAC sample(s) parsed`;
    evidence.push(parserSummary);
    for (const warning of parserWarnings.slice(0, 2)) evidence.push(`parser warning: ${warning}`);
    const staticCount = group?.count ?? 0;
    let confidence: SoundMapConfidence = "low";
    if (staticCount > 0 && traceStats.addresses > 0) confidence = "high";
    else if (staticCount > 0 || traceStats.addresses > 0) confidence = "medium";
    const score = (confidence === "high" ? 4 : confidence === "medium" ? 2 : 1) + Math.min(staticCount, 4);
    // DAC-парсер мягкий: без статической ссылки или чтения в трассе не выдаём.
    if (kind === "dac" && traceStats.addresses === 0 && group === undefined) return;
    found.push({
      id: `patch_${kind}_${hexAddress(address)}`,
      kind,
      address,
      hexAddress: hexAddress(address),
      recordCount,
      summary,
      ...(dacSamples !== undefined ? { dacSamples } : {}),
      references,
      evidence,
      confidence,
      _score: score,
    });
    for (const warning of parserWarnings) warnings.push(warning);
  };

  for (const address of candidates) {
    if (address < 0 || address >= rom.length) continue;
    if (songBankAddresses.has(address)) continue;
    if (quickPatchTableCandidate(rom, address)) {
      let fmParsed = false;
      let psgParsed = false;
      try {
        const parsed = parseGemsPatchTable(rom, address);
        if (parsed.patches.length > 0) {
          fmParsed = true;
          const fmPatchCount = parsed.patches.filter((patch) => patch.kind === "fm").length;
          const dacPatchCount = parsed.patches.filter((patch) => patch.kind === "dac").length;
          const psgPatchCount = parsed.patches.filter((patch) => patch.kind === "psg").length;
          const specialModePatchCount = parsed.patches.filter(
            (patch) => patch.kind === "fm" && patch.specialMode,
          ).length;
          const probeLength = Math.max(2, parsed.count * 2);
          pushCandidate(
            "fm",
            address,
            parsed.count,
            {
              fmPatchCount,
              dacPatchCount,
              psgPatchCount,
              specialModePatchCount,
              skippedPatchCount: parsed.skipped.length,
            },
            parsed.warnings,
            undefined,
            traceIndex.stats(address, probeLength),
          );
        }
      } catch {
        // Не таблица — ожидаемо для большинства адресов-кандидатов.
      }
      if (!fmParsed) {
        try {
          const parsed = parseGemsPsgTable(rom, address);
          psgParsed = true;
          const psgEnvelopeStepCount = parsed.instruments.reduce(
            (sum, instrument) => sum + instrument.envelope.length,
            0,
          );
          pushCandidate(
            "psg",
            address,
            parsed.instruments.length,
            {
              psgInstrumentCount: parsed.instruments.length,
              psgEnvelopeStepCount,
            },
            parsed.warnings,
            undefined,
            traceIndex.stats(address, Math.max(2, parsed.count * 2)),
          );
        } catch {
          // Не PSG-таблица.
        }
      }
      if (fmParsed || psgParsed) continue;
    }
    if (quickDacTableCandidate(rom, address)) {
      try {
        const parsed = parseGemsDacTable(rom, address);
        if (parsed.samples.length > 0) {
          const samples: SoundMapDacSampleInfo[] = parsed.samples.map((sample) => {
          const start = readU32LE(rom, address + sample.index * 12 + 1) ?? sample.offset ?? 0;
          const dataAddress = address + start;
          const traceStats = traceIndex.stats(dataAddress, sample.length);
          return {
            index: sample.index,
            dataAddress,
            hexDataAddress: hexAddress(dataAddress),
            length: sample.length,
            rate: sample.rate ?? DEFAULT_DAC_SAMPLE_RATE,
            traceReadAddresses: traceStats.addresses,
          };
          });
          const totalBytes = samples.reduce((sum, sample) => sum + sample.length, 0);
          const tableTrace = traceIndex.stats(address, samples.length * 12);
          const sampleTraceAddresses = samples.reduce((sum, sample) => sum + sample.traceReadAddresses, 0);
          // Засчитываем трассу по таблице или по данным сэмплов.
          const traceStats = {
            addresses: tableTrace.addresses + sampleTraceAddresses,
            reads: tableTrace.reads,
          };
          pushCandidate(
            "dac",
            address,
            samples.length,
            { dacSampleCount: samples.length, dacTotalBytes: totalBytes },
            parsed.warnings,
            samples,
            traceStats,
          );
        }
      } catch {
        // Не DAC-таблица.
      }
    }
  }

  found.sort(
    (a, b) =>
      b._score - a._score ||
      kindOrder(a.kind) - kindOrder(b.kind) ||
      a.address - b.address,
  );
  const selected = found.slice(0, limit).map(({ _score, ...table }) => table);
  selected.sort((a, b) => a.address - b.address || kindOrder(a.kind) - kindOrder(b.kind));
  return { tables: selected, warnings };
}

function kindOrder(kind: SoundMapPatchTableKind): number {
  return kind === "fm" ? 0 : kind === "psg" ? 1 : 2;
}

function plausibleSongHeader(rom: Buffer, bankAddress: number, songId: number): boolean {
  const tableEntry = readU16LE(rom, bankAddress + songId * 2);
  if (tableEntry === null || tableEntry < 2) return false;
  const headerAddress = bankAddress + tableEntry;
  if (headerAddress + 1 > rom.length) return false;
  const trackCount = rom[headerAddress]!;
  if (trackCount < 1 || trackCount > 16) return false;
  if (headerAddress + 1 + trackCount * 2 > rom.length) return false;
  const minimumTrackOffset = 1 + trackCount * 2;
  for (let i = 0; i < trackCount; i++) {
    const offset = readU16LE(rom, headerAddress + 1 + i * 2);
    if (offset === null || offset < minimumTrackOffset) return false;
    if (headerAddress - 1 + offset >= rom.length) return false;
  }
  return true;
}

function plausibleSongBank(rom: Buffer, bankAddress: number): boolean {
  if (bankAddress < 0 || bankAddress + 2 > rom.length) return false;
  return plausibleSongHeader(rom, bankAddress, 0);
}

interface ParsedSongInternal {
  song: GemsSong;
  frameClock: boolean;
}

function parseCandidateSong(
  rom: Buffer,
  bankAddress: number,
  songId: number,
  options: ResolvedOptions,
): ParsedSongInternal | null {
  try {
    let song = parseGemsSong(rom, {
      bankAddress,
      songId,
      durationTicks: options.musicDurationTicks,
    });
    assertMeaningfulGemsSong(song);
    let frameClock = song.tracks.some((track) => track.usesFrameClock);
    if (frameClock && options.sfxDurationTicks !== options.musicDurationTicks) {
      try {
        const sfxSong = parseGemsSong(rom, {
          bankAddress,
          songId,
          durationTicks: options.sfxDurationTicks,
        });
        assertMeaningfulGemsSong(sfxSong);
        song = sfxSong;
        frameClock = song.tracks.some((track) => track.usesFrameClock);
      } catch {
        // Оставляем музыкальную длительность, если SFX-окно не проходит валидацию.
      }
    }
    return { song, frameClock };
  } catch {
    return null;
  }
}

function probeSongs(
  rom: Buffer,
  candidates: number[],
  staticRefs: Map<number, StaticReferenceGroup>,
  traceIndex: TraceReadIndex,
  options: ResolvedOptions,
): { songs: SoundMapSongCandidate[]; bankAddresses: Set<number>; warnings: string[] } {
  const warnings: string[] = [];
  const found: Array<SoundMapSongCandidate & { _priority: number; _score: number }> = [];
  const seen = new Set<string>();
  const bankAddresses = new Set<number>();
  for (const bankAddress of candidates) {
    if (!plausibleSongBank(rom, bankAddress)) continue;
    for (let songId = 0; songId < DEFAULT_SOUND_MAP_MAX_SONG_SCAN; songId++) {
      if (!plausibleSongHeader(rom, bankAddress, songId)) {
        // Таблица смещений обычно монотонна; после первого неподходящего индекса
        // продолжаем только если следующий заголовок ещё валиден (бывают дыры).
        if (songId > 0 && !plausibleSongHeader(rom, bankAddress, songId + 1)) break;
        continue;
      }
      const key = `${bankAddress}:${songId}`;
      if (seen.has(key)) continue;
      const parsed = parseCandidateSong(rom, bankAddress, songId, options);
      if (!parsed) continue;
      seen.add(key);
      const { song, frameClock } = parsed;
      const kind: "music" | "sfx" = frameClock ? "sfx" : "music";
      const bankGroup = staticRefs.get(bankAddress);
      // Трасса подтверждает песню, если читались байты в её банке/заголовке.
      const traceBank = traceIndex.stats(bankAddress, Math.min(rom.length - bankAddress, 0x10000));
      const traceHeader = traceIndex.stats(song.headerAddress, 1);
      const references: SoundMapSongReference[] = [];
      if (bankGroup) {
        for (const ref of bankGroup.references) {
          references.push({
            kind: "static-ref",
            functionKey: ref.functionKey,
            instructionAddress: ref.instructionAddress,
            hexInstructionAddress: hexAddress(ref.instructionAddress),
            readAddresses: 0,
            readCount: 0,
            evidence: `${ref.functionKey} at ${hexAddress(ref.instructionAddress)} references song bank ${hexAddress(bankAddress)} (${ref.kind}, ${ref.width})`,
          });
        }
      }
      if (traceBank.addresses > 0 || traceHeader.addresses > 0) {
        references.push({
          kind: "trace-read",
          functionKey: null,
          instructionAddress: null,
          hexInstructionAddress: null,
          readAddresses: traceBank.addresses,
          readCount: traceBank.reads,
          evidence:
            traceHeader.addresses > 0
              ? `Z80 read song header at ${hexAddress(song.headerAddress)} and ${traceBank.addresses} address(es) in bank ${hexAddress(bankAddress)}`
              : `Z80 read ${traceBank.addresses} address(es) in song bank ${hexAddress(bankAddress)} (${traceBank.reads} byte(s))`,
        });
      }
      const evidence: string[] = [];
      for (const ref of references.slice(0, SOUND_MAP_EVIDENCE_LIMIT)) evidence.push(ref.evidence);
      evidence.push(
        `GEMS parser: ${song.trackCount} track(s), ${song.noteCount} note(s), ${song.durationTicks} tick(s), ${song.tempoEvents.length} tempo event(s)`,
      );
      const staticCount = bankGroup?.count ?? 0;
      const hasTrace = traceBank.addresses > 0 || traceHeader.addresses > 0;
      let confidence: SoundMapConfidence = "low";
      if (staticCount > 0 && hasTrace) confidence = "high";
      else if (staticCount > 0 || hasTrace) confidence = "medium";
      if (staticCount === 0 && !hasTrace) continue;
      const id = `song_${hexAddress(bankAddress)}_${songId}`;
      const referencesOut = references;
      bankAddresses.add(bankAddress);
      found.push({
        id,
        kind,
        bankAddress,
        hexBankAddress: hexAddress(bankAddress),
        songId,
        headerAddress: song.headerAddress,
        hexHeaderAddress: hexAddress(song.headerAddress),
        trackCount: song.trackCount,
        noteCount: song.noteCount,
        programChangeCount: song.tracks.reduce((sum, track) => sum + track.programChanges.length, 0),
        durationTicks: song.durationTicks,
        durationSeconds: song.durationSeconds,
        frameClock,
        tempoEventCount: song.tempoEvents.length,
        tracks: song.tracks.map((track) => ({
          index: track.index,
          startAddress: track.startAddress,
          hexStartAddress: hexAddress(track.startAddress),
          noteCount: track.notes.length,
          programChangeCount: track.programChanges.length,
          usesFrameClock: track.usesFrameClock,
          stoppedAtTick: track.stoppedAtTick ?? null,
        })),
        references: referencesOut,
        evidence,
        confidence,
        midiArtifact: null,
        _priority: kind === "music" ? 1 : 0,
        _score: noteCountScore(song.noteCount) + staticCount + (hasTrace ? 2 : 0),
      });
    }
  }
  found.sort(
    (a, b) =>
      b._priority - a._priority ||
      b._score - a._score ||
      b.noteCount - a.noteCount ||
      a.bankAddress - b.bankAddress ||
      a.songId - b.songId,
  );
  // Оставляем квоту для SFX, чтобы музыка не вытесняла все 60Hz-треки.
  const sfxFound = found.filter((song) => song.kind === "sfx");
  const musicFound = found.filter((song) => song.kind === "music");
  const sfxQuota =
    sfxFound.length > 0 ? Math.min(sfxFound.length, Math.max(1, Math.floor(options.maxSongs / 4))) : 0;
  const selectedSfx = sfxFound.slice(0, sfxQuota);
  const selectedMusic = musicFound.slice(0, Math.max(0, options.maxSongs - selectedSfx.length));
  const combined = [...selectedMusic, ...selectedSfx];
  if (combined.length < options.maxSongs) {
    const remainingSfx = sfxFound.slice(selectedSfx.length);
    combined.push(...remainingSfx.slice(0, options.maxSongs - combined.length));
  }
  const selected = combined.map(({ _priority, _score, ...song }) => song);
  selected.sort((a, b) => a.bankAddress - b.bankAddress || a.songId - b.songId);
  return { songs: selected, bankAddresses, warnings };
}

function noteCountScore(noteCount: number): number {
  return Math.min(16, Math.floor(Math.log2(noteCount + 1) * 2));
}

// ---------------------------------------------------------------------------
// Анализ
// ---------------------------------------------------------------------------

function decodeAudioPcm(audioBytes: Uint8Array): Int16Array {
  const samples = new Int16Array(Math.floor(audioBytes.length / 2));
  for (let i = 0; i < samples.length; i++) {
    const low = audioBytes[i * 2] ?? 0;
    const high = audioBytes[i * 2 + 1] ?? 0;
    const value = (high << 8) | low;
    samples[i] = value & 0x8000 ? value - 0x10000 : value;
  }
  return samples;
}

function audioStats(samples: Int16Array): { peak: number; rms: number; silent: boolean } {
  if (samples.length === 0) return { peak: 0, rms: 0, silent: true };
  let peak = 0;
  let sumSquares = 0;
  for (const sample of samples) {
    const abs = Math.abs(sample);
    if (abs > peak) peak = abs;
    sumSquares += sample * sample;
  }
  const rms = Math.round(Math.sqrt(sumSquares / samples.length) * 1000) / 1000;
  return { peak, rms, silent: peak === 0 };
}

function normalizeSongId(id: string): string {
  return id.toLowerCase();
}

function safeArtifactFileName(id: string): string {
  const lowered = normalizeSongId(id);
  if (!BASE36_SAFE.test(lowered)) {
    throw new SoundMapError(`unsafe artifact id '${id}'`);
  }
  return lowered;
}

export function analyzeRomSoundMap(rom: Uint8Array, options: SoundMapOptions = {}): SoundMapAnalysis {
  if (rom.length === 0) throw new SoundMapError("ROM is empty");
  const romBuffer = Buffer.isBuffer(rom) ? rom : Buffer.from(rom);
  const resolved = resolveOptions(options);
  const warnings: string[] = [];

  let driver: SoundDriverDetection;
  try {
    driver = detectSoundDriver(romBuffer);
  } catch (error) {
    warnings.push(`sound driver detection failed: ${error instanceof Error ? error.message : String(error)}`);
    driver = {
      driver: "unknown",
      confidence: "low",
      mode: "auto-discovery",
      evidence: ["driver detection failed"],
      candidates: [],
    };
  }

  let codeMap: ReturnType<typeof analyzeRomCodeMap> | null = null;
  try {
    codeMap = analyzeRomCodeMap(romBuffer, { fuzz: false });
  } catch (error) {
    warnings.push(`code map failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  const staticRefs = codeMap ? groupStaticReferences(codeMap, romBuffer.length) : new Map<number, StaticReferenceGroup>();

  let emulatorResult: ReturnType<typeof runM68kEmulator> | null = null;
  let traceIndex: TraceReadIndex;
  let audioSummary: SoundMapAudioSummary;
  let audioArtifact: SoundMapArtifact | null = null;
  let traceSummary: SoundMapReport["trace"];
  let readAddresses: number[] = [];

  if (resolved.trace) {
    emulatorResult = runM68kEmulator(romBuffer, {
      maxFrames: resolved.frames,
      exceptionMode: "vector",
      vdpRegion: resolved.region,
      cyclesPerFrame: resolved.cyclesPerFrame,
      maxSteps: resolved.maxSteps,
      traceLimit: 0,
      maxRecordedWrites: 0,
      captureAudio: true,
      audioSampleRate: resolved.audioSampleRate,
      soundTrace: { maxRomReadAddresses: resolved.maxTraceAddresses },
      ...(resolved.inputFrames !== undefined ? { inputFrames: resolved.inputFrames } : {}),
    });
    for (const warning of emulatorResult.warnings) {
      if (/^memoryWrites truncated to 0/.test(warning)) continue;
      if (/^soundTrace truncated to /.test(warning)) continue;
      warnings.push(warning);
    }
    readAddresses = emulatorResult.soundTrace?.readAddresses ?? [];
    if (emulatorResult.soundTrace?.truncated) {
      warnings.push(
        `sound trace truncated to ${emulatorResult.soundTrace.uniqueRomReadAddresses} unique ROM address(es); increase maxTraceAddresses`,
      );
    }
    traceIndex = traceReadIndex(readAddresses, emulatorResult.soundTrace?.readCounts ?? null);
    const audioBytes = emulatorResult.audio
      ? Buffer.from(emulatorResult.audio.pcmBase64, "base64")
      : Buffer.alloc(0);
    const samples = decodeAudioPcm(audioBytes);
    const stats = audioStats(samples);
    const sampleRate = emulatorResult.audio?.sampleRate ?? resolved.audioSampleRate;
    audioSummary = {
      captured: emulatorResult.audio !== undefined,
      sampleRate,
      channels: 2,
      frames: emulatorResult.audio?.frames ?? 0,
      bytes: audioBytes.length,
      sha256: audioBytes.length > 0 ? sha256Bytes(audioBytes) : null,
      peak: stats.peak,
      rms: stats.rms,
      silent: stats.silent,
    };
    if (audioBytes.length > 0) {
      const wavBytes = Buffer.from(encodeWavPcm16(samples, sampleRate, 2));
      audioArtifact = { path: "trace_audio.wav", format: "wav", bytes: wavBytes };
    }
    traceSummary = {
      frames: emulatorResult.frames,
      steps: emulatorResult.steps,
      stopReason: emulatorResult.stopReason,
      z80Steps: emulatorResult.sound.z80.steps,
      z80Halted: emulatorResult.sound.z80.halted,
      z80UnsupportedOpcodes: emulatorResult.sound.z80.unsupportedOpcodes,
      z80RomReads: emulatorResult.soundTrace?.z80RomReads ?? 0,
      uniqueRomReadAddresses: emulatorResult.soundTrace?.uniqueRomReadAddresses ?? 0,
      truncated: emulatorResult.soundTrace?.truncated ?? false,
      bankWrites: emulatorResult.soundTrace?.bankWrites ?? 0,
      z80RamZ80Writes: emulatorResult.soundTrace?.z80RamZ80Writes ?? 0,
      z80Ram68kWrites: emulatorResult.soundTrace?.z80Ram68kWrites ?? 0,
      ymRegisterWrites: emulatorResult.soundTrace?.ymRegisterWrites ?? 0,
      psgWrites: emulatorResult.soundTrace?.psgWrites ?? 0,
      romReadRanges: emulatorResult.soundTrace?.romReadRanges ?? [],
    };
  } else {
    traceIndex = new TraceReadIndex([], null);
    audioSummary = {
      captured: false,
      sampleRate: resolved.audioSampleRate,
      channels: 2,
      frames: 0,
      bytes: 0,
      sha256: null,
      peak: 0,
      rms: 0,
      silent: true,
    };
    traceSummary = {
      frames: 0,
      steps: 0,
      stopReason: "disabled",
      z80Steps: 0,
      z80Halted: false,
      z80UnsupportedOpcodes: 0,
      z80RomReads: 0,
      uniqueRomReadAddresses: 0,
      truncated: false,
      bankWrites: 0,
      z80RamZ80Writes: 0,
      z80Ram68kWrites: 0,
      ymRegisterWrites: 0,
      psgWrites: 0,
      romReadRanges: [],
    };
  }

  // Кандидаты: статические ссылки 68k-кода + адреса, прочитанные Z80.
  const candidateSet = new Set<number>();
  for (const address of staticRefs.keys()) candidateSet.add(address);
  for (const address of readAddresses) candidateSet.add(address);
  const candidates = [...candidateSet].sort((a, b) => a - b);

  // GEMS-парсеры применяем там, где это применимо: драйвер определён как GEMS
  // либо Z80 в трассе реально читал ROM-окно (данные звука). Для SMPS/Sonic-подобных
  // ROM без таких признаков парсеры дали бы только случайные совпадения на данных.
  const gemsParsingEnabled =
    driver.driver === "GEMS" || (resolved.trace && traceSummary.z80RomReads > 0);
  if (!gemsParsingEnabled) {
    warnings.push(
      `GEMS parsers skipped: driver is ${driver.driver} (${driver.confidence}) and trace has no Z80 ROM reads`,
    );
  }
  const songProbe = gemsParsingEnabled
    ? probeSongs(romBuffer, candidates, staticRefs, traceIndex, resolved)
    : { songs: [], bankAddresses: new Set<number>(), warnings: [] as string[] };
  const patchProbe = gemsParsingEnabled
    ? probePatchTables(
        romBuffer,
        candidates,
        staticRefs,
        traceIndex,
        resolved.maxPatchTables,
        songProbe.bankAddresses,
      )
    : { tables: [], warnings: [] as string[] };
  warnings.push(...patchProbe.warnings);
  warnings.push(...songProbe.warnings);

  // Артефакты: сырой PCM трассы + MIDI для GEMS-песен без 60Hz-трека.
  const artifacts: SoundMapArtifact[] = [];
  const artifactInfos: SoundMapArtifactInfo[] = [];
  if (audioArtifact) {
    const info: SoundMapArtifactInfo = {
      path: audioArtifact.path,
      format: "wav",
      bytes: audioArtifact.bytes.length,
      sha256: sha256Bytes(audioArtifact.bytes),
      songId: null,
    };
    artifacts.push(audioArtifact);
    artifactInfos.push(info);
  }
  const songs = songProbe.songs.map((song) => {
    if (song.frameClock) return song;
    const songKey = safeArtifactFileName(song.id);
    // Перепарсим песню для MIDI (нужен GemsSong; парсер детерминирован).
    try {
      const parsedSong = parseGemsSong(romBuffer, {
        bankAddress: song.bankAddress,
        songId: song.songId,
        durationTicks: song.durationTicks,
      });
      if (parsedSong.tracks.some((track) => track.usesFrameClock)) return song;
      const midi = buildMidiFromGemsSong(parsedSong, { title: song.id });
      const artifactPath = `midi/${songKey}.mid`;
      const artifact: SoundMapArtifact = {
        path: artifactPath,
        format: "midi",
        bytes: Buffer.from(midi),
      };
      artifacts.push(artifact);
      artifactInfos.push({
        path: artifactPath,
        format: "midi",
        bytes: artifact.bytes.length,
        sha256: sha256Bytes(artifact.bytes),
        songId: song.id,
      });
      return { ...song, midiArtifact: artifactPath };
    } catch (error) {
      warnings.push(
        `MIDI artifact for ${song.id} skipped: ${error instanceof Error ? error.message : String(error)}`,
      );
      return song;
    }
  });

  const patchTables = patchProbe.tables;
  const fmTables = patchTables.filter((table) => table.kind === "fm");
  const psgTables = patchTables.filter((table) => table.kind === "psg");
  const dacTables = patchTables.filter((table) => table.kind === "dac");
  const dacSampleCount = dacTables.reduce((sum, table) => sum + (table.dacSamples?.length ?? 0), 0);
  const musicSongCount = songs.filter((song) => song.kind === "music").length;
  const sfxSongCount = songs.filter((song) => song.kind === "sfx").length;
  const summary: SoundMapSummary = {
    driver: driver.driver,
    songCount: songs.length,
    musicSongCount,
    sfxSongCount,
    patchTableCount: patchTables.length,
    fmTableCount: fmTables.length,
    psgTableCount: psgTables.length,
    dacTableCount: dacTables.length,
    dacSampleCount,
    staticReferenceCount: codeMap
      ? codeMap.dataReferences.filter(
          (ref) => ref.region === "rom" && ref.targetAddress >= 0 && ref.targetAddress < romBuffer.length,
        ).length
      : 0,
    traceReadRangeCount: traceSummary.romReadRanges.length,
    z80RomReads: traceSummary.z80RomReads,
    uniqueRomReadAddresses: traceSummary.uniqueRomReadAddresses,
    audioActive: !audioSummary.silent,
    artifactCount: artifactInfos.length,
    midiArtifactCount: artifactInfos.filter((artifact) => artifact.format === "midi").length,
    wavArtifactCount: artifactInfos.filter((artifact) => artifact.format === "wav").length,
  };

  const driverInfo: SoundMapDriverInfo = {
    driver: driver.driver,
    confidence: driver.confidence,
    mode: driver.mode,
    romAddress: driver.romAddress ?? null,
    hexRomAddress: driver.romAddress !== undefined ? hexAddress(driver.romAddress) : null,
    size: driver.size ?? null,
    romSize: driver.romSize ?? null,
    compression: driver.compression ?? null,
    evidence: driver.evidence,
  };

  const report: SoundMapReport = {
    schemaVersion: SOUND_MAP_SCHEMA_VERSION,
    format: SOUND_MAP_FORMAT,
    source: { engine: "ai-gen-reverser", version: SOUND_MAP_SOURCE_VERSION },
    rom: { size: romBuffer.length, sha256: sha256Bytes(romBuffer) },
    config: {
      frames: resolved.frames,
      region: resolved.region,
      cyclesPerFrame: resolved.cyclesPerFrame,
      maxSteps: resolved.maxSteps,
      audioSampleRate: resolved.audioSampleRate,
      maxSongs: resolved.maxSongs,
      maxPatchTables: resolved.maxPatchTables,
      musicDurationTicks: resolved.musicDurationTicks,
      sfxDurationTicks: resolved.sfxDurationTicks,
      maxTraceAddresses: resolved.maxTraceAddresses,
      trace: resolved.trace,
    },
    driver: driverInfo,
    trace: traceSummary,
    staticReferenceCount: summary.staticReferenceCount,
    audio: audioSummary,
    summary,
    songs,
    patchTables,
    artifacts: artifactInfos,
    warnings,
  };

  const validation = validateSoundMapReport(report);
  if (!validation.success) {
    throw new SoundMapError(`internal sound-map report validation failed: ${validation.errors.join("; ")}`);
  }
  return { report: validation.report, artifacts };
}

// ---------------------------------------------------------------------------
// zod-схема отчёта, валидация, хеш
// ---------------------------------------------------------------------------

const hexAddressSchema = z.string().regex(/^0x[0-9A-Fa-f]{4,8}$/);
const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/);
const nonNegativeInt = z.number().int().min(0);
const positiveInt = z.number().int().min(1);
const confidenceSchema = z.enum(["high", "medium", "low"]);
const artifactPathSchema = z
  .string()
  .min(1)
  .refine((value) => !value.startsWith("/") && !value.includes("\\") && !value.split("/").includes(".."), "artifact path must be relative without traversal");

const soundMapDriverSchema = z
  .object({
    driver: z.enum(["GEMS", "SMPS", "custom", "unknown"]),
    confidence: confidenceSchema,
    mode: z.enum(["explicit-address", "auto-discovery"]),
    romAddress: nonNegativeInt.nullable(),
    hexRomAddress: hexAddressSchema.nullable(),
    size: positiveInt.nullable(),
    romSize: positiveInt.nullable(),
    compression: z.enum(["kosinski"]).nullable(),
    evidence: z.array(z.string().min(1)),
  })
  .strict();

const soundMapSongReferenceSchema = z
  .object({
    kind: z.enum(["static-ref", "trace-read"]),
    functionKey: z.string().min(1).nullable(),
    instructionAddress: nonNegativeInt.nullable(),
    hexInstructionAddress: hexAddressSchema.nullable(),
    readAddresses: nonNegativeInt,
    readCount: nonNegativeInt,
    evidence: z.string().min(1),
  })
  .strict();

const soundMapSongTrackSchema = z
  .object({
    index: nonNegativeInt,
    startAddress: nonNegativeInt,
    hexStartAddress: hexAddressSchema,
    noteCount: nonNegativeInt,
    programChangeCount: nonNegativeInt,
    usesFrameClock: z.boolean(),
    stoppedAtTick: nonNegativeInt.nullable(),
  })
  .strict();

const soundMapSongSchema = z
  .object({
    id: z.string().min(1),
    kind: z.enum(["music", "sfx"]),
    bankAddress: nonNegativeInt,
    hexBankAddress: hexAddressSchema,
    songId: nonNegativeInt,
    headerAddress: nonNegativeInt,
    hexHeaderAddress: hexAddressSchema,
    trackCount: positiveInt,
    noteCount: positiveInt,
    programChangeCount: nonNegativeInt,
    durationTicks: positiveInt,
    durationSeconds: z.number().finite().min(0),
    frameClock: z.boolean(),
    tempoEventCount: nonNegativeInt,
    tracks: z.array(soundMapSongTrackSchema).min(1),
    references: z.array(soundMapSongReferenceSchema).min(1),
    evidence: z.array(z.string().min(1)).min(1),
    confidence: confidenceSchema,
    midiArtifact: artifactPathSchema.nullable(),
  })
  .strict()
  .superRefine((song, ctx) => {
    if (song.tracks.length !== song.trackCount) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["tracks"], message: "tracks length must match trackCount" });
    }
    const notes = song.tracks.reduce((sum, track) => sum + track.noteCount, 0);
    if (notes !== song.noteCount) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["noteCount"], message: "noteCount must match tracks" });
    }
    const programs = song.tracks.reduce((sum, track) => sum + track.programChangeCount, 0);
    if (programs !== song.programChangeCount) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["programChangeCount"],
        message: "programChangeCount must match tracks",
      });
    }
    const trackFrameClock = song.tracks.some((track) => track.usesFrameClock);
    if (song.frameClock !== trackFrameClock) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["frameClock"], message: "frameClock must match tracks" });
    }
    if (song.kind !== (trackFrameClock ? "sfx" : "music")) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["kind"], message: "kind must match frameClock" });
    }
  });

const soundMapPatchTableReferenceSchema = z
  .object({
    kind: z.enum(["static-ref", "trace-read"]),
    functionKey: z.string().min(1).nullable(),
    instructionAddress: nonNegativeInt.nullable(),
    hexInstructionAddress: hexAddressSchema.nullable(),
    readAddresses: nonNegativeInt,
    readCount: nonNegativeInt,
    evidence: z.string().min(1),
  })
  .strict();

const soundMapDacSampleSchema = z
  .object({
    index: nonNegativeInt,
    dataAddress: nonNegativeInt,
    hexDataAddress: hexAddressSchema,
    length: positiveInt,
    rate: positiveInt,
    traceReadAddresses: nonNegativeInt,
  })
  .strict();

const soundMapPatchTableSchema = z
  .object({
    id: z.string().min(1),
    kind: z.enum(["fm", "psg", "dac"]),
    address: nonNegativeInt,
    hexAddress: hexAddressSchema,
    recordCount: positiveInt,
    summary: z
      .object({
        fmPatchCount: nonNegativeInt.optional(),
        dacPatchCount: nonNegativeInt.optional(),
        psgPatchCount: nonNegativeInt.optional(),
        specialModePatchCount: nonNegativeInt.optional(),
        skippedPatchCount: nonNegativeInt.optional(),
        psgInstrumentCount: nonNegativeInt.optional(),
        psgEnvelopeStepCount: nonNegativeInt.optional(),
        dacSampleCount: nonNegativeInt.optional(),
        dacTotalBytes: nonNegativeInt.optional(),
      })
      .strict(),
    dacSamples: z.array(soundMapDacSampleSchema).optional(),
    references: z.array(soundMapPatchTableReferenceSchema),
    evidence: z.array(z.string().min(1)).min(1),
    confidence: confidenceSchema,
  })
  .strict()
  .superRefine((table, ctx) => {
    if (table.kind === "fm") {
      const sum =
        (table.summary.fmPatchCount ?? 0) +
        (table.summary.dacPatchCount ?? 0) +
        (table.summary.psgPatchCount ?? 0) +
        (table.summary.skippedPatchCount ?? 0);
      if (sum !== table.recordCount) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["summary"],
          message: "FM patch summary counts must sum to recordCount",
        });
      }
      if (table.dacSamples !== undefined) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["dacSamples"], message: "dacSamples only valid for dac tables" });
      }
    } else if (table.kind === "psg") {
      if (table.summary.psgInstrumentCount !== table.recordCount) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["summary", "psgInstrumentCount"],
          message: "psgInstrumentCount must match recordCount",
        });
      }
      if (table.dacSamples !== undefined) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["dacSamples"], message: "dacSamples only valid for dac tables" });
      }
    } else {
      if (table.summary.dacSampleCount !== table.recordCount) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["summary", "dacSampleCount"],
          message: "dacSampleCount must match recordCount",
        });
      }
      if (table.dacSamples === undefined || table.dacSamples.length !== table.recordCount) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["dacSamples"],
          message: "dacSamples must match recordCount for dac tables",
        });
      }
      const total = (table.dacSamples ?? []).reduce((sum, sample) => sum + sample.length, 0);
      if (table.summary.dacTotalBytes !== total) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["summary", "dacTotalBytes"],
          message: "dacTotalBytes must match dacSamples",
        });
      }
    }
  });

const soundMapAudioSchema = z
  .object({
    captured: z.boolean(),
    sampleRate: positiveInt,
    channels: z.literal(2),
    frames: nonNegativeInt,
    bytes: nonNegativeInt,
    sha256: sha256Schema.nullable(),
    peak: nonNegativeInt,
    rms: z.number().finite().min(0),
    silent: z.boolean(),
  })
  .strict()
  .superRefine((audio, ctx) => {
    if (audio.bytes !== audio.frames * 4) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["bytes"], message: "bytes must equal frames * 4" });
    }
    if (audio.frames > 0 && audio.sha256 === null) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["sha256"], message: "sha256 required when audio has frames" });
    }
    if (!audio.captured && (audio.frames !== 0 || audio.bytes !== 0)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["captured"], message: "disabled capture must have no audio" });
    }
    if (audio.silent !== (audio.peak === 0)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["silent"], message: "silent must match peak === 0" });
    }
  });

const soundMapArtifactSchema = z
  .object({
    path: artifactPathSchema,
    format: z.enum(["midi", "wav"]),
    bytes: positiveInt,
    sha256: sha256Schema,
    songId: z.string().min(1).nullable(),
  })
  .strict();

const soundMapTraceRangeSchema = z
  .object({
    start: nonNegativeInt,
    end: nonNegativeInt,
    byteLength: positiveInt,
    distinctAddresses: positiveInt,
    reads: positiveInt,
  })
  .strict()
  .superRefine((range, ctx) => {
    if (range.end < range.start) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["end"], message: "end must be >= start" });
    }
    if (range.byteLength !== range.end - range.start + 1) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["byteLength"], message: "byteLength must equal end - start + 1" });
    }
    if (range.distinctAddresses !== range.byteLength) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["distinctAddresses"],
        message: "distinctAddresses must equal byteLength for contiguous merged ranges",
      });
    }
  });

const soundMapTraceSchema = z
  .object({
    frames: nonNegativeInt,
    steps: nonNegativeInt,
    stopReason: z.string().min(1),
    z80Steps: nonNegativeInt,
    z80Halted: z.boolean(),
    z80UnsupportedOpcodes: nonNegativeInt,
    z80RomReads: nonNegativeInt,
    uniqueRomReadAddresses: nonNegativeInt,
    truncated: z.boolean(),
    bankWrites: nonNegativeInt,
    z80RamZ80Writes: nonNegativeInt,
    z80Ram68kWrites: nonNegativeInt,
    ymRegisterWrites: nonNegativeInt,
    psgWrites: nonNegativeInt,
    romReadRanges: z.array(soundMapTraceRangeSchema),
  })
  .strict()
  .superRefine((trace, ctx) => {
    let previousEnd = -2;
    let totalAddresses = 0;
    for (const [index, range] of trace.romReadRanges.entries()) {
      if (range.start <= previousEnd + 1) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["romReadRanges", index, "start"],
          message: "romReadRanges must be sorted, non-overlapping and merged",
        });
      }
      previousEnd = range.end;
      totalAddresses += range.distinctAddresses;
    }
    if (totalAddresses !== trace.uniqueRomReadAddresses) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["uniqueRomReadAddresses"],
        message: "uniqueRomReadAddresses must equal sum of range distinctAddresses",
      });
    }
    const totalReads = trace.romReadRanges.reduce((sum, range) => sum + range.reads, 0);
    // При усечении трассы часть чтений новых адресов не попадает в диапазоны,
    // поэтому z80RomReads может превышать сумму записанных диапазонов.
    if (!trace.truncated && trace.romReadRanges.length > 0 && totalReads !== trace.z80RomReads) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["z80RomReads"],
        message: "z80RomReads must equal sum of range reads",
      });
    }
  });

const soundMapSummarySchema = z
  .object({
    driver: z.enum(["GEMS", "SMPS", "custom", "unknown"]),
    songCount: nonNegativeInt,
    musicSongCount: nonNegativeInt,
    sfxSongCount: nonNegativeInt,
    patchTableCount: nonNegativeInt,
    fmTableCount: nonNegativeInt,
    psgTableCount: nonNegativeInt,
    dacTableCount: nonNegativeInt,
    dacSampleCount: nonNegativeInt,
    staticReferenceCount: nonNegativeInt,
    traceReadRangeCount: nonNegativeInt,
    z80RomReads: nonNegativeInt,
    uniqueRomReadAddresses: nonNegativeInt,
    audioActive: z.boolean(),
    artifactCount: nonNegativeInt,
    midiArtifactCount: nonNegativeInt,
    wavArtifactCount: nonNegativeInt,
  })
  .strict();

export const soundMapReportSchema = z
  .object({
    schemaVersion: z.literal(SOUND_MAP_SCHEMA_VERSION),
    format: z.literal(SOUND_MAP_FORMAT),
    source: z.object({ engine: z.string().min(1), version: z.string().min(1) }).strict(),
    rom: z.object({ size: positiveInt, sha256: sha256Schema }).strict(),
    config: z
      .object({
        frames: positiveInt,
        region: z.enum(["ntsc", "pal"]),
        cyclesPerFrame: positiveInt,
        maxSteps: positiveInt,
        audioSampleRate: positiveInt,
        maxSongs: positiveInt,
        maxPatchTables: positiveInt,
        musicDurationTicks: positiveInt,
        sfxDurationTicks: positiveInt,
        maxTraceAddresses: positiveInt,
        trace: z.boolean(),
      })
      .strict(),
    driver: soundMapDriverSchema,
    trace: soundMapTraceSchema,
    staticReferenceCount: nonNegativeInt,
    audio: soundMapAudioSchema,
    summary: soundMapSummarySchema,
    songs: z.array(soundMapSongSchema),
    patchTables: z.array(soundMapPatchTableSchema),
    artifacts: z.array(soundMapArtifactSchema),
    warnings: z.array(z.string().min(1)),
  })
  .strict()
  .superRefine((report, ctx) => {
    const addIssue = (path: Array<string | number>, message: string): void => {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path, message });
    };
    const songIds = new Set<string>();
    report.songs.forEach((song, index) => {
      if (songIds.has(song.id)) addIssue(["songs", index, "id"], `duplicate song id ${song.id}`);
      songIds.add(song.id);
      if (!Number.isFinite(song.durationSeconds) || song.durationSeconds < 0) {
        addIssue(["songs", index, "durationSeconds"], "durationSeconds must be non-negative");
      }
      if (song.headerAddress >= report.rom.size) {
        addIssue(["songs", index, "headerAddress"], "headerAddress must be inside ROM");
      }
      for (const track of song.tracks) {
        if (track.startAddress >= report.rom.size) {
          addIssue(["songs", index, "tracks"], "track startAddress must be inside ROM");
        }
      }
    });
    const tableIds = new Set<string>();
    let fmCount = 0;
    let psgCount = 0;
    let dacCount = 0;
    let dacSamples = 0;
    report.patchTables.forEach((table, index) => {
      if (tableIds.has(table.id)) addIssue(["patchTables", index, "id"], `duplicate patch table id ${table.id}`);
      tableIds.add(table.id);
      if (table.address >= report.rom.size) {
        addIssue(["patchTables", index, "address"], "table address must be inside ROM");
      }
      if (table.kind === "fm") fmCount++;
      else if (table.kind === "psg") psgCount++;
      else {
        dacCount++;
        dacSamples += table.dacSamples?.length ?? 0;
        for (const sample of table.dacSamples ?? []) {
          if (sample.dataAddress + sample.length > report.rom.size) {
            addIssue(["patchTables", index, "dacSamples"], "DAC sample exceeds ROM size");
          }
        }
      }
    });
    const artifactPaths = new Set<string>();
    report.artifacts.forEach((artifact, index) => {
      if (artifactPaths.has(artifact.path)) addIssue(["artifacts", index, "path"], "duplicate artifact path");
      artifactPaths.add(artifact.path);
      if (artifact.format === "midi" && artifact.songId === null) {
        addIssue(["artifacts", index, "songId"], "MIDI artifact must reference songId");
      }
      if (artifact.format === "wav" && artifact.songId !== null) {
        addIssue(["artifacts", index, "songId"], "WAV trace artifact must not reference songId");
      }
      if (artifact.songId !== null) {
        const song = report.songs.find((candidate) => candidate.id === artifact.songId);
        if (!song) addIssue(["artifacts", index, "songId"], "artifact references unknown song");
        else if (song.midiArtifact !== artifact.path) {
          addIssue(["artifacts", index, "path"], "artifact path must match song.midiArtifact");
        }
      }
    });
    for (const [index, song] of report.songs.entries()) {
      if (song.midiArtifact !== null && !artifactPaths.has(song.midiArtifact)) {
        addIssue(["songs", index, "midiArtifact"], "song midiArtifact is missing from artifacts");
      }
      if (song.kind === "sfx" && song.midiArtifact !== null) {
        addIssue(["songs", index, "midiArtifact"], "60Hz SFX songs must not have MIDI artifact");
      }
    }
    const musicCount = report.songs.filter((song) => song.kind === "music").length;
    const sfxCount = report.songs.length - musicCount;
    const checks: Array<[boolean, Array<string | number>, string]> = [
      [report.summary.driver === report.driver.driver, ["summary", "driver"], "driver must match report.driver"],
      [report.summary.songCount === report.songs.length, ["summary", "songCount"], "songCount must match songs"],
      [report.summary.musicSongCount === musicCount, ["summary", "musicSongCount"], "musicSongCount must match songs"],
      [report.summary.sfxSongCount === sfxCount, ["summary", "sfxSongCount"], "sfxSongCount must match songs"],
      [report.summary.patchTableCount === report.patchTables.length, ["summary", "patchTableCount"], "patchTableCount must match patchTables"],
      [report.summary.fmTableCount === fmCount, ["summary", "fmTableCount"], "fmTableCount must match patchTables"],
      [report.summary.psgTableCount === psgCount, ["summary", "psgTableCount"], "psgTableCount must match patchTables"],
      [report.summary.dacTableCount === dacCount, ["summary", "dacTableCount"], "dacTableCount must match patchTables"],
      [report.summary.dacSampleCount === dacSamples, ["summary", "dacSampleCount"], "dacSampleCount must match tables"],
      [report.summary.traceReadRangeCount === report.trace.romReadRanges.length, ["summary", "traceReadRangeCount"], "traceReadRangeCount must match trace"],
      [report.summary.z80RomReads === report.trace.z80RomReads, ["summary", "z80RomReads"], "z80RomReads must match trace"],
      [
        report.summary.uniqueRomReadAddresses === report.trace.uniqueRomReadAddresses,
        ["summary", "uniqueRomReadAddresses"],
        "uniqueRomReadAddresses must match trace",
      ],
      [report.summary.audioActive === !report.audio.silent, ["summary", "audioActive"], "audioActive must match audio.silent"],
      [report.summary.artifactCount === report.artifacts.length, ["summary", "artifactCount"], "artifactCount must match artifacts"],
      [
        report.summary.midiArtifactCount === report.artifacts.filter((artifact) => artifact.format === "midi").length,
        ["summary", "midiArtifactCount"],
        "midiArtifactCount must match artifacts",
      ],
      [
        report.summary.wavArtifactCount === report.artifacts.filter((artifact) => artifact.format === "wav").length,
        ["summary", "wavArtifactCount"],
        "wavArtifactCount must match artifacts",
      ],
      [report.staticReferenceCount >= 0, ["staticReferenceCount"], "staticReferenceCount must be non-negative"],
    ];
    for (const [ok, path, message] of checks) {
      if (!ok) addIssue(path, message);
    }
    const totalArtifactsByFile = new Map<string, number>();
    for (const artifact of report.artifacts) {
      totalArtifactsByFile.set(artifact.path, (totalArtifactsByFile.get(artifact.path) ?? 0) + 1);
    }
    void totalArtifactsByFile;
    for (const [index, range] of report.trace.romReadRanges.entries()) {
      if (range.end >= report.rom.size) {
        addIssue(["trace", "romReadRanges", index, "end"], "range exceeds ROM size");
      }
    }
  });

export class SoundMapValidationError extends Error {
  readonly errors: string[];
  constructor(errors: string[]) {
    super(`Invalid sound map: ${errors.join("; ")}`);
    this.name = "SoundMapValidationError";
    this.errors = errors;
  }
}

export type SoundMapValidationResult =
  | { success: true; report: SoundMapReport }
  | { success: false; errors: string[] };

export function validateSoundMapReport(value: unknown): SoundMapValidationResult {
  const parsed = soundMapReportSchema.safeParse(value);
  if (parsed.success) return { success: true, report: parsed.data as SoundMapReport };
  return {
    success: false,
    errors: parsed.error.issues.map((issue) => {
      const where = issue.path.length > 0 ? issue.path.join(".") : "(root)";
      return `${where}: ${issue.message}`;
    }),
  };
}

export function parseSoundMapReport(value: unknown): SoundMapReport {
  const result = validateSoundMapReport(value);
  if (!result.success) throw new SoundMapValidationError(result.errors);
  return result.report;
}

export function parseSoundMapReportJson(json: string): SoundMapReport {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch (error) {
    throw new SoundMapValidationError([
      `invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
    ]);
  }
  return parseSoundMapReport(value);
}

export function stringifySoundMapReport(report: SoundMapReport, pretty = true): string {
  return JSON.stringify(report, null, pretty ? 2 : 0);
}

/** Детерминированный хеш отчёта (SHA-256 канонического JSON). */
export function computeSoundMapHash(report: SoundMapReport): string {
  return sha256Hex(canonicalJson(report));
}
