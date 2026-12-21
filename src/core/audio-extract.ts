// Этап 7.4: извлечение FM/PSG/PCM-патчей, SFX и 60Hz-треков из GEMS ROM в SoundBank.
// Node-only модуль (Buffer/fs не используются внутри, кроме Buffer для base64).

import type { GameSoundConfig, MusicTrackConfig, SoundPatchBankConfig, SoundSfxConfig } from "../types/index.js";
import {
  DEFAULT_MIDI_DURATION_TICKS,
  gemsTickToSeconds,
  parseGemsSongDetailed,
  type GemsDetailedSong,
  type GemsTempoEvent,
} from "./midi.js";
import {
  SOUND_BANK_SCHEMA_VERSION,
  parseSoundBank,
  type DacSample,
  type FmOperator,
  type SoundBank,
  type SoundBankNote,
  type SoundBankPatchSet,
  type SoundBankSong,
  type SoundPatch,
} from "./sound-bank.js";
import { encodeWavPcm16, renderSongToPcm, type RenderedPcm, type SongSynthesizerOptions } from "./audio-synth.js";

export const DEFAULT_SFX_DURATION_TICKS = 600;

function hexAddress(value: number, width = 6): string {
  return `0x${value.toString(16).toUpperCase().padStart(width, "0")}`;
}

function ensureRange(rom: Buffer, address: number, length: number, label: string): void {
  if (!Number.isInteger(address) || address < 0 || address + length > rom.length) {
    throw new Error(`${label} out of bounds: 0x${address.toString(16).toUpperCase()} (ROM size: ${rom.length})`);
  }
}

function readU16(rom: Buffer, address: number, label: string): number {
  ensureRange(rom, address, 2, label);
  return rom.readUInt16LE(address);
}

function readU32FromOffset(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset] |
      (bytes[offset + 1] << 8) |
      (bytes[offset + 2] << 16) |
      (bytes[offset + 3] << 24)) >>>
    0
  );
}

/** Парсит запись FM-патча (0x27 байт) в канонический вид YM2612. */
export function parseFmPatchRecord(record: Uint8Array, index: number): SoundPatch {
  const type = record[0] ?? 0;
  if (type === 0) {
    if (record.length < 29) {
      throw new Error(`FM patch ${index} is truncated (${record.length} bytes, expected 0x27)`);
    }
    // Раскладка Dune GEMS (драйвер читает поля от patch+1):
    //   [1] LFO (0x22), [2] флаги (bit6 — special mode), [3] FB/ALG (0xB0),
    //   [4] AMS/FMS/pan (0xB4), [5..28] — 4 оператора × 6 байт.
    const operators: FmOperator[] = [];
    for (let op = 0; op < 4; op++) {
      const base = 5 + op * 6;
      operators.push({
        dtMul: record[base],
        tl: record[base + 1],
        ksAr: record[base + 2],
        amD1r: record[base + 3],
        d2r: record[base + 4],
        d1lRr: record[base + 5],
      });
    }
    return {
      index,
      kind: "fm",
      lfo: record[1],
      feedbackAlgorithm: record[3] & 0x3f,
      specialMode: (record[2] & 0x40) !== 0,
      panFms: record[4],
      operators,
      ssgEg: 0,
    };
  }
  if (type === 1) {
    return { index, kind: "dac", mode: record[1] ?? 0x04 };
  }
  if (type === 2) {
    return {
      index,
      kind: "psg",
      variant: "tone",
      params: Array.from(record.slice(1, Math.min(record.length, 7))),
    };
  }
  if (type === 3) {
    return {
      index,
      kind: "psg",
      variant: "noise",
      params: Array.from(record.slice(1, Math.min(record.length, 7))),
    };
  }
  return { index, kind: "psg", variant: "noise", params: [type] };
}

export interface ParsedPatchTable {
  address: number;
  addressHex: string;
  count: number;
  patches: SoundPatch[];
}

/** Парсит GEMS patch table: u16 offset[0] (== table length) + записи 0x27 байт. */
export function parseGemsPatchTable(rom: Buffer, address: number): ParsedPatchTable {
  ensureRange(rom, address, 2, "patch table");
  const firstOffset = rom.readUInt16LE(address);
  if (firstOffset < 2 || firstOffset % 2 !== 0) {
    throw new Error(`patch table at ${hexAddress(address)} has invalid first offset ${firstOffset}`);
  }
  const count = firstOffset / 2;
  if (count > 512) {
    throw new Error(`patch table at ${hexAddress(address)} has too many entries (${count})`);
  }
  ensureRange(rom, address, firstOffset, "patch table offsets");
  const patches: SoundPatch[] = [];
  for (let i = 0; i < count; i++) {
    const offset = rom.readUInt16LE(address + i * 2);
    const recordAddress = address + offset;
    ensureRange(rom, recordAddress, 1, `patch ${i} record`);
    const length = Math.min(0x27, rom.length - recordAddress);
    const record = new Uint8Array(rom.subarray(recordAddress, recordAddress + length));
    patches.push(parseFmPatchRecord(record, i));
  }
  return { address, addressHex: hexAddress(address), count, patches };
}

export interface ParsedPsgTable {
  address: number;
  addressHex: string;
  count: number;
  records: number[][];
}

/** Парсит таблицу PSG-инструментов (offset-таблица + записи 0x20 байт). */
export function parseGemsPsgTable(rom: Buffer, address: number): ParsedPsgTable {
  ensureRange(rom, address, 2, "PSG instrument table");
  const firstOffset = rom.readUInt16LE(address);
  if (firstOffset < 2 || firstOffset % 2 !== 0) {
    throw new Error(`PSG instrument table at ${hexAddress(address)} has invalid first offset ${firstOffset}`);
  }
  const count = Math.min(256, firstOffset / 2);
  ensureRange(rom, address, firstOffset, "PSG instrument table offsets");
  const records: number[][] = [];
  for (let i = 0; i < count; i++) {
    const offset = rom.readUInt16LE(address + i * 2);
    const recordAddress = address + offset;
    ensureRange(rom, recordAddress, 1, `PSG instrument ${i}`);
    const length = Math.min(0x20, rom.length - recordAddress);
    records.push(Array.from(rom.subarray(recordAddress, recordAddress + length)));
  }
  return { address, addressHex: hexAddress(address), count, records };
}

export interface ParsedDacTable {
  address: number;
  addressHex: string;
  samples: DacSample[];
}

/** Парсит таблицу DAC/PCM-сэмплов (12-байтные записи + 8-bit PCM; начало данных = конец таблицы). */
export function parseGemsDacTable(rom: Buffer, address: number): ParsedDacTable {
  ensureRange(rom, address, 12, "DAC sample table");
  const firstRecord = rom.subarray(address, address + 12);
  const firstStart = readU32FromOffset(firstRecord, 1);
  let count: number;
  if (firstRecord[0] !== 0 && firstStart >= 12 && firstStart % 12 === 0 && firstStart / 12 <= 48) {
    count = firstStart / 12;
  } else {
    count = 0;
    for (let index = 0; index < 48; index++) {
      const recordAddress = address + index * 12;
      if (recordAddress + 12 > rom.length || rom[recordAddress] === 0) break;
      count++;
    }
  }
  const samples: DacSample[] = [];
  for (let index = 0; index < count; index++) {
    const recordAddress = address + index * 12;
    if (recordAddress + 12 > rom.length) break;
    const record = rom.subarray(recordAddress, recordAddress + 12);
    if (record[0] === 0) continue;
    const start = readU32FromOffset(record, 1);
    const length = readU32FromOffset(record, 6);
    if (length === 0 || length > 500_000 || start < count * 12) continue;
    const dataAddress = address + start;
    if (dataAddress < 0 || dataAddress + length > rom.length) continue;
    const data = rom.subarray(dataAddress, dataAddress + length);
    samples.push({
      index,
      offset: start,
      length,
      dataBase64: Buffer.from(data).toString("base64"),
    });
  }
  return { address, addressHex: hexAddress(address), samples };
}

export interface BuiltPatchSet {
  patchSet: SoundBankPatchSet;
  fm: ParsedPatchTable;
  psg?: ParsedPsgTable;
  dac?: ParsedDacTable;
}

export function buildPatchSetFromConfig(
  rom: Buffer,
  id: string,
  config: SoundPatchBankConfig,
  parseAddress: (value: string | number, label: string) => number,
): BuiltPatchSet {
  const fmAddress = parseAddress(config.fmTableAddress, `sounds.patches.${id}.fmTableAddress`);
  const fm = parseGemsPatchTable(rom, fmAddress);
  let psg: ParsedPsgTable | undefined;
  if (config.psgTableAddress !== undefined) {
    psg = parseGemsPsgTable(rom, parseAddress(config.psgTableAddress, `sounds.patches.${id}.psgTableAddress`));
  }
  let dac: ParsedDacTable | undefined;
  if (config.pcmTableAddress !== undefined) {
    dac = parseGemsDacTable(rom, parseAddress(config.pcmTableAddress, `sounds.patches.${id}.pcmTableAddress`));
  }
  const patchSet: SoundBankPatchSet = {
    id,
    fmAddress: fm.addressHex,
    ...(psg ? { psgAddress: psg.addressHex, psgInstruments: psg.records } : {}),
    ...(dac ? { pcmAddress: dac.addressHex, dacSamples: dac.samples } : {}),
    patches: fm.patches,
  };
  return { patchSet, fm, psg, dac };
}

function trackSeconds(tick: number, frameClock: boolean, tempoEvents: GemsTempoEvent[]): number {
  if (frameClock) return tick / 60;
  return gemsTickToSeconds(tick, tempoEvents);
}

export interface BuildSongOptions {
  id: string;
  title?: string;
  kind: "music" | "sfx";
  patchSet: string;
  loop?: boolean;
}

export function buildSoundBankSong(
  rom: Buffer,
  bankAddress: number,
  songId: number,
  durationTicks: number,
  options: BuildSongOptions,
): SoundBankSong {
  const detailed: GemsDetailedSong = parseGemsSongDetailed(rom, { bankAddress, songId, durationTicks });
  const notes: SoundBankNote[] = [];
  for (const track of detailed.tracks) {
    for (const note of track.notes) {
      const startSeconds = trackSeconds(note.startTick, track.usesFrameClock, detailed.tempoEvents);
      let endSeconds = trackSeconds(note.endTick, track.usesFrameClock, detailed.tempoEvents);
      if (endSeconds < startSeconds) endSeconds = startSeconds;
      notes.push({
        track: note.track,
        startSeconds,
        endSeconds,
        pitch: note.pitch,
        velocity: note.velocity,
        instrument: note.instrument,
        pan: note.pan,
        frameClock: note.frameClock,
      });
    }
  }
  notes.sort((a, b) => a.startSeconds - b.startSeconds || a.track - b.track || a.pitch - b.pitch);

  let songDuration: number;
  if (detailed.frameClock && detailed.tracks.every((track) => track.usesFrameClock)) {
    let maxTick = 0;
    for (const track of detailed.tracks) {
      let lastNoteEnd = 0;
      for (const note of track.notes) lastNoteEnd = Math.max(lastNoteEnd, note.endTick);
      const trackEnd = Math.max(track.stoppedAtTick ?? 0, lastNoteEnd);
      maxTick = Math.max(maxTick, trackEnd);
    }
    if (maxTick <= 0) maxTick = Math.min(durationTicks, 60);
    // Если трек зациклен и не остановился — используем окно durationTicks.
    const anyStopped = detailed.tracks.some((track) => track.stoppedAtTick !== undefined);
    songDuration = (anyStopped ? Math.min(maxTick, durationTicks) : durationTicks) / 60;
  } else {
    songDuration = gemsTickToSeconds(durationTicks, detailed.tempoEvents);
  }
  if (!Number.isFinite(songDuration) || songDuration <= 0) songDuration = 0.05;

  const tempoEvents = detailed.tempoEvents.map((event) => ({
    tick: event.tick,
    value: event.value,
    timeSeconds: gemsTickToSeconds(event.tick, detailed.tempoEvents),
  }));

  return {
    id: options.id,
    ...(options.title ? { title: options.title } : {}),
    kind: options.kind,
    bankAddress: detailed.bankAddressHex,
    songId: detailed.songId,
    patchSet: options.patchSet,
    frameClock: detailed.frameClock,
    durationSeconds: Math.max(0.05, Math.round(songDuration * 1000) / 1000),
    loop: options.loop ?? options.kind === "music",
    tempoEvents,
    tracks: detailed.tracks.map((track) => ({
      index: track.index,
      frameClock: track.usesFrameClock,
      noteCount: track.notes.length,
      trackCount: detailed.trackCount,
    })),
    notes,
  };
}

export interface BuildSoundBankResult {
  bank: SoundBank;
  patchSets: Record<string, BuiltPatchSet>;
  warnings: string[];
}

export interface BuildSoundBankOptions {
  rom: Buffer;
  game: string;
  sounds: GameSoundConfig;
  /** Ограничить музыку одним ключом (как trackKey в SoundHunterAgent). */
  musicKey?: string;
  /** Ограничить SFX одним ключом. */
  sfxKey?: string;
  includeMusic?: boolean;
  includeSfx?: boolean;
  parseAddress: (value: string | number, label: string) => number;
}

function defaultPatchSetKey(
  patchSets: Record<string, SoundPatchBankConfig>,
  requested: string | undefined,
  label: string,
): string {
  const keys = Object.keys(patchSets);
  if (requested !== undefined) {
    if (!Object.hasOwn(patchSets, requested)) {
      throw new Error(
        `${label} references unknown patch set '${requested}'. Available: ${keys.join(", ") || "none"}`,
      );
    }
    return requested;
  }
  if (keys.length === 1) return keys[0];
  if (keys.length === 0) {
    throw new Error(`${label} requires sounds.patches.<set> { fmTableAddress, psgTableAddress?, pcmTableAddress? }`);
  }
  throw new Error(`${label} must specify patches: one of ${keys.join(", ")}`);
}

export function buildSoundBankFromConfig(options: BuildSoundBankOptions): BuildSoundBankResult {
  const { rom, game, sounds, parseAddress } = options;
  const warnings: string[] = [];
  const patchConfigs = sounds.patches ?? {};
  const patchSets: Record<string, BuiltPatchSet> = {};
  for (const [id, config] of Object.entries(patchConfigs)) {
    patchSets[id] = buildPatchSetFromConfig(rom, id, config, parseAddress);
  }

  const songs: SoundBankSong[] = [];
  const includeMusic = options.includeMusic !== false;
  const includeSfx = options.includeSfx !== false;

  if (includeMusic && sounds.music) {
    const musicEntries: Array<[string, MusicTrackConfig]> = Object.entries(sounds.music).filter(([key]) =>
      options.musicKey === undefined ? true : key === options.musicKey,
    );
    for (const [key, track] of musicEntries) {
      const patchSetId = defaultPatchSetKey(patchConfigs, track.patches, `sounds.music.${key}`);
      const bankAddress = parseAddress(track.bankAddress, `sounds.music.${key}.bankAddress`);
      const song = buildSoundBankSong(
        rom,
        bankAddress,
        track.songId,
        track.durationTicks ?? DEFAULT_MIDI_DURATION_TICKS,
        { id: key, title: track.title, kind: "music", patchSet: patchSetId, loop: true },
      );
      songs.push(song);
    }
  }

  if (includeSfx && sounds.sfx) {
    const sfxEntries: Array<[string, SoundSfxConfig]> = Object.entries(sounds.sfx).filter(([key]) =>
      options.sfxKey === undefined ? true : key === options.sfxKey,
    );
    for (const [key, sfx] of sfxEntries) {
      const patchSetId = defaultPatchSetKey(patchConfigs, sfx.patches, `sounds.sfx.${key}`);
      const bankAddress = parseAddress(sfx.bankAddress, `sounds.sfx.${key}.bankAddress`);
      const song = buildSoundBankSong(
        rom,
        bankAddress,
        sfx.songId,
        sfx.durationTicks ?? DEFAULT_SFX_DURATION_TICKS,
        { id: key, title: sfx.title, kind: "sfx", patchSet: patchSetId, loop: sfx.loop === true },
      );
      songs.push(song);
    }
  }

  // Оставляем только использованные наборы патчей (стабильный порядок конфига).
  const usedPatchSets = new Set(songs.map((song) => song.patchSet));
  const bankPatchSets = Object.entries(patchSets)
    .filter(([id]) => usedPatchSets.has(id))
    .map(([, built]) => built.patchSet);
  if (bankPatchSets.length === 0 && Object.keys(patchSets).length > 0) {
    for (const built of Object.values(patchSets)) bankPatchSets.push(built.patchSet);
  }
  if (bankPatchSets.length === 0) {
    throw new Error(`Sound bank for '${game}' requires at least one patch set in sounds.patches`);
  }

  const bank = parseSoundBank({
    schemaVersion: SOUND_BANK_SCHEMA_VERSION,
    game,
    patchSets: bankPatchSets,
    songs,
  });
  return { bank, patchSets, warnings };
}

export interface RenderedWavResult {
  wav: Buffer;
  pcm: RenderedPcm;
  sampleRate: number;
}

/** Рендерит песню SoundBank в детерминированный WAV (PCM 16-bit stereo). */
export function renderSoundBankSongToWav(
  bank: SoundBank,
  songId: string,
  options: SongSynthesizerOptions = {},
): RenderedWavResult {
  const pcm = renderSongToPcm(bank, songId, options);
  const wavBytes = encodeWavPcm16(pcm.samples, pcm.sampleRate, pcm.channels);
  return { wav: Buffer.from(wavBytes), pcm, sampleRate: pcm.sampleRate };
}
