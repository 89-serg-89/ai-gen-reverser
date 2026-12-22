// Этап 7.4: извлечение FM/PSG/PCM-патчей, SFX и 60Hz-треков из GEMS ROM в SoundBank.
// Node-only модуль (Buffer/fs не используются внутри, кроме Buffer для base64).

import type { GameSoundConfig, MusicTrackConfig, SoundPatchBankConfig, SoundSfxConfig } from "@ai-gen-reverser/contracts/types.js";
import {
  DEFAULT_MIDI_DURATION_TICKS,
  GEMS_DEFAULT_GLOBAL_VOLUME,
  gemsTickToSeconds,
  parseGemsSongDetailed,
  type GemsDetailedSong,
  type GemsTempoEvent,
} from "./midi.js";
import {
  DEFAULT_DAC_SAMPLE_RATE,
  SOUND_BANK_SCHEMA_VERSION,
  parseSoundBank,
  type DacSample,
  type FmOperator,
  type PsgInstrument,
  type SoundBank,
  type SoundBankEvent,
  type SoundBankNote,
  type SoundBankPatchSet,
  type SoundBankSfxTrigger,
  type SoundBankSong,
  type SoundPatch,
} from "@ai-gen-reverser/contracts/sound-bank.js";
import { encodeWavPcm16, renderSongToPcm, type RenderedPcm, type SongSynthesizerOptions } from "@ai-gen-reverser/runtime/core/audio-synth.js";

export const DEFAULT_SFX_DURATION_TICKS = 600;
/** Ожидаемые длины записей FM-таблицы по типу (байт 0). */
const PATCH_RECORD_LENGTHS: Record<number, number> = {
  0: 0x27, // FM/YM2612
  1: 2, // DAC/PCM mode
  2: 7, // PSG tone (type + 6 params)
  3: 7, // PSG noise (type + 6 params)
};

function hexAddress(value: number, width = 6): string {
  return `0x${value.toString(16).toUpperCase().padStart(width, "0")}`;
}

function ensureRange(rom: Buffer, address: number, length: number, label: string): void {
  if (!Number.isInteger(address) || address < 0 || address + length > rom.length) {
    throw new Error(`${label} out of bounds: 0x${address.toString(16).toUpperCase()} (ROM size: ${rom.length})`);
  }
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

/** Парсит запись FM/PSG/DAC-патча в канонический вид YM2612/SN76489. */
export function parseFmPatchRecord(record: Uint8Array, index: number): SoundPatch {
  const type = record[0] ?? 0;
  if (type === 0) {
    if (record.length < 0x27) {
      throw new Error(`FM patch ${index} is truncated (${record.length} bytes, expected 0x27)`);
    }
    // Раскладка Dune GEMS (драйвер читает поля от patch+1):
    //   [1] LFO (0x22), [2] флаги (bit6 — special mode), [3] FB/ALG (0xB0),
    //   [4] AMS/FMS/pan (0xB4), [5..28] — 4 оператора × 6 байт.
    // Записи операторов в GEMS идут в порядке слотов YM2612 S1, S3, S2, S4
    // (регистры 0x30, 0x34, 0x38, 0x3C): т.е. группы patch[5..10]=OP1/S1,
    // patch[11..16]=OP3/S3, patch[17..22]=OP2/S2, patch[23..28]=OP4/S4.
    // В алгоритмах YM2612 OP1..OP4 — это S1..S4, поэтому OP2 и OP3 меняем местами.
    const operatorGroup = (groupIndex: number): FmOperator => {
      const base = 5 + groupIndex * 6;
      return {
        dtMul: record[base],
        tl: record[base + 1],
        ksAr: record[base + 2],
        amD1r: record[base + 3],
        d2r: record[base + 4],
        d1lRr: record[base + 5],
      };
    };
    const operators: FmOperator[] = [
      operatorGroup(0), // S1 = OP1 (reg 0x30)
      operatorGroup(2), // S2 = OP2 (reg 0x38)
      operatorGroup(1), // S3 = OP3 (reg 0x34)
      operatorGroup(3), // S4 = OP4 (reg 0x3C)
    ];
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
    if (record.length < 2) {
      throw new Error(`DAC patch ${index} is truncated (${record.length} bytes, expected 2)`);
    }
    return { index, kind: "dac", mode: record[1] };
  }
  if (type === 2 || type === 3) {
    if (record.length < 7) {
      throw new Error(`PSG patch ${index} is truncated (${record.length} bytes, expected 7)`);
    }
    return {
      index,
      kind: "psg",
      variant: type === 2 ? "tone" : "noise",
      params: Array.from(record.slice(1, 7)),
    };
  }
  // Тип 0x63 (99) и иные неизвестные типы не являются PSG noise: отклоняем явно.
  throw new Error(`patch ${index} has unsupported GEMS type 0x${type.toString(16).toUpperCase()}`);
}

export interface ParsedPatchTable {
  address: number;
  addressHex: string;
  count: number;
  patches: SoundPatch[];
  /** Записи неизвестных типов (например, 0x63), пропущенные с warning. */
  skipped: Array<{ index: number; type: number; reason: string }>;
  warnings: string[];
}

/** Парсит GEMS patch table с записями переменной длины (0x27 / 7 / 2 / 1 байт по типу). */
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
  const offsets: number[] = [];
  for (let i = 0; i < count; i++) {
    const offset = rom.readUInt16LE(address + i * 2);
    if (offset < firstOffset) {
      throw new Error(
        `patch table at ${hexAddress(address)}: offset[${i}]=0x${offset.toString(16)} overlaps offset table (first record at 0x${firstOffset.toString(16)})`,
      );
    }
    if (i > 0 && offset <= offsets[i - 1]) {
      throw new Error(
        `patch table at ${hexAddress(address)}: offsets are not strictly increasing at index ${i} (0x${offsets[i - 1].toString(16)} -> 0x${offset.toString(16)})`,
      );
    }
    offsets.push(offset);
  }
  const patches: SoundPatch[] = [];
  const skipped: ParsedPatchTable["skipped"] = [];
  const warnings: string[] = [];
  for (let i = 0; i < count; i++) {
    const offset = offsets[i];
    const recordAddress = address + offset;
    ensureRange(rom, recordAddress, 1, `patch ${i} record`);
    const type = rom[recordAddress];
    const expectedLength = PATCH_RECORD_LENGTHS[type] ?? 1;
    const nextOffset = i + 1 < count ? offsets[i + 1] : undefined;
    const available = nextOffset !== undefined ? nextOffset - offset : rom.length - recordAddress;
    if (available < expectedLength) {
      throw new Error(
        `patch ${i} at ${hexAddress(recordAddress)} is truncated: ${available} bytes available, expected ${expectedLength} (type 0x${type.toString(16)})`,
      );
    }
    ensureRange(rom, recordAddress, expectedLength, `patch ${i} record`);
    const record = new Uint8Array(rom.subarray(recordAddress, recordAddress + expectedLength));
    if (PATCH_RECORD_LENGTHS[type] === undefined) {
      const reason = `unsupported GEMS patch type 0x${type.toString(16).toUpperCase()}`;
      skipped.push({ index: i, type, reason });
      warnings.push(`patch table at ${hexAddress(address)}: patch ${i} skipped (${reason})`);
      continue;
    }
    try {
      const patch = parseFmPatchRecord(record, i);
      if (patch.kind === "fm" && patch.specialMode) {
        warnings.push(
          `patch table at ${hexAddress(address)}: FM patch ${i} uses special mode (channel 3/6, bytes 29..36) — not modeled`,
        );
      }
      patches.push(patch);
    } catch (error) {
      throw new Error(
        `patch table at ${hexAddress(address)}: patch ${i} invalid: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return { address, addressHex: hexAddress(address), count, patches, skipped, warnings };
}

export interface ParsedPsgTable {
  address: number;
  addressHex: string;
  count: number;
  /** Сырые записи фактической длины (без чтения фиксированных 0x20 байт). */
  records: number[][];
  /** Структурированные огибающие: signed16 offset + шаги (durationTicks, delta16). */
  instruments: PsgInstrument[];
  warnings: string[];
}

/**
 * Парсит таблицу PSG-инструментов Dune GEMS: u16 offset[0] (== длина таблицы),
 * записи переменной длины по фактическим offset'ам. Запись:
 *   i16 LE initial offset, затем шаги [u8 durationTicks, i16 LE delta], терминатор 0x00.
 */
export function parseGemsPsgTable(rom: Buffer, address: number): ParsedPsgTable {
  ensureRange(rom, address, 2, "PSG instrument table");
  const firstOffset = rom.readUInt16LE(address);
  if (firstOffset < 2 || firstOffset % 2 !== 0) {
    throw new Error(`PSG instrument table at ${hexAddress(address)} has invalid first offset ${firstOffset}`);
  }
  const count = firstOffset / 2;
  if (count > 256) {
    throw new Error(`PSG instrument table at ${hexAddress(address)} has too many entries (${count})`);
  }
  ensureRange(rom, address, firstOffset, "PSG instrument table offsets");
  const offsets: number[] = [];
  for (let i = 0; i < count; i++) {
    const offset = rom.readUInt16LE(address + i * 2);
    if (offset < firstOffset) {
      throw new Error(
        `PSG instrument table at ${hexAddress(address)}: offset[${i}]=0x${offset.toString(16)} overlaps offset table`,
      );
    }
    if (i > 0 && offset <= offsets[i - 1]) {
      throw new Error(
        `PSG instrument table at ${hexAddress(address)}: offsets are not strictly increasing at index ${i}`,
      );
    }
    offsets.push(offset);
  }
  const records: number[][] = [];
  const instruments: PsgInstrument[] = [];
  const warnings: string[] = [];
  for (let i = 0; i < count; i++) {
    const offset = offsets[i];
    const recordAddress = address + offset;
    ensureRange(rom, recordAddress, 2, `PSG instrument ${i} header`);
    const nextOffset = i + 1 < count ? offsets[i + 1] : undefined;
    const structuralLimit = nextOffset !== undefined ? nextOffset : 0x100;
    const maxLength = Math.min(structuralLimit, rom.length - recordAddress);
    if (maxLength < 3) {
      throw new Error(`PSG instrument ${i} at ${hexAddress(recordAddress)} is truncated (${maxLength} bytes)`);
    }
    let pos = 2;
    const envelope: PsgInstrument["envelope"] = [];
    let terminated = false;
    while (pos < maxLength) {
      const duration = rom[recordAddress + pos];
      if (duration === 0) {
        terminated = true;
        pos += 1;
        break;
      }
      if (pos + 3 > maxLength) break;
      const delta = rom.readInt16LE(recordAddress + pos + 1);
      envelope.push({ durationTicks: duration, delta });
      pos += 3;
    }
    if (!terminated) {
      // Некоторые записи могут не иметь терминатора в пределах до следующего offset:
      // сохраняем сырой диапазон и warning, но не читаем чужие данные.
      warnings.push(`PSG instrument ${i} at ${hexAddress(recordAddress)} has no 0x00 terminator within ${maxLength} bytes`);
      pos = maxLength;
    }
    ensureRange(rom, recordAddress, pos, `PSG instrument ${i} record`);
    const record = Array.from(rom.subarray(recordAddress, recordAddress + pos));
    const initialOffset = rom.readInt16LE(recordAddress);
    records.push(record);
    instruments.push({ index: i, offset: initialOffset, envelope });
  }
  return { address, addressHex: hexAddress(address), count, records, instruments, warnings };
}

export interface ParsedDacTable {
  address: number;
  addressHex: string;
  samples: DacSample[];
  warnings: string[];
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
  const warnings: string[] = [];
  for (let index = 0; index < count; index++) {
    const recordAddress = address + index * 12;
    if (recordAddress + 12 > rom.length) break;
    const record = rom.subarray(recordAddress, recordAddress + 12);
    if (record[0] === 0) continue;
    const start = readU32FromOffset(record, 1);
    const length = readU32FromOffset(record, 6);
    if (length === 0 || length > 500_000 || start < count * 12) {
      warnings.push(`DAC sample ${index} at ${hexAddress(recordAddress)} skipped (invalid start/length)`);
      continue;
    }
    const dataAddress = address + start;
    if (dataAddress < 0 || dataAddress + length > rom.length) {
      warnings.push(`DAC sample ${index} at ${hexAddress(recordAddress)} skipped (data out of ROM bounds)`);
      continue;
    }
    const data = rom.subarray(dataAddress, dataAddress + length);
    samples.push({
      index,
      offset: start,
      length,
      dataBase64: Buffer.from(data).toString("base64"),
      flags: record[0],
      rate: DEFAULT_DAC_SAMPLE_RATE,
      loop: false,
    });
  }
  return { address, addressHex: hexAddress(address), samples, warnings };
}

export interface BuiltPatchSet {
  patchSet: SoundBankPatchSet;
  fm: ParsedPatchTable;
  psg?: ParsedPsgTable;
  dac?: ParsedDacTable;
  warnings: string[];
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
  const warnings = [
    ...fm.warnings,
    ...(psg?.warnings ?? []),
    ...(dac?.warnings ?? []),
  ];
  const patchSet: SoundBankPatchSet = {
    id,
    fmAddress: fm.addressHex,
    ...(psg ? { psgAddress: psg.addressHex, psgInstruments: psg.instruments } : {}),
    ...(dac ? { pcmAddress: dac.addressHex, dacSamples: dac.samples } : {}),
    patches: fm.patches,
    warnings,
  };
  return { patchSet, fm, psg, dac, warnings };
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
  const detailed: GemsDetailedSong = parseGemsSongDetailed(rom, {
    bankAddress,
    songId,
    durationTicks,
    // 60Hz SFX-треки Dune не задают 0x72 04: затухание по умолчанию 0 (полная громкость).
    defaultGlobalVolume: options.kind === "sfx" ? 0 : GEMS_DEFAULT_GLOBAL_VOLUME,
  });
  const warnings: string[] = [];
  const loopStartTick = detailed.loopStartTick;
  const loopEndTick = detailed.loopEndTick;
  let loopValid =
    loopStartTick !== undefined &&
    loopEndTick !== undefined &&
    loopEndTick > loopStartTick &&
    loopEndTick <= durationTicks;
  if (
    loopStartTick !== undefined &&
    loopEndTick !== undefined &&
    loopEndTick > durationTicks
  ) {
    warnings.push(
      `song ${options.id}: loop region ${loopStartTick}..${loopEndTick} exceeds durationTicks=${durationTicks}; increase durationTicks`,
    );
    loopValid = false;
  }
  const effectiveEndTick = loopValid ? loopEndTick! : durationTicks;

  const notes: SoundBankNote[] = [];
  for (const track of detailed.tracks) {
    for (const note of track.notes) {
      if (note.startTick >= effectiveEndTick) continue;
      const startSeconds = trackSeconds(note.startTick, track.usesFrameClock, detailed.tempoEvents);
      let endTick = note.endTick;
      if (loopValid && endTick > effectiveEndTick) endTick = effectiveEndTick;
      let endSeconds = trackSeconds(endTick, track.usesFrameClock, detailed.tempoEvents);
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

  const sfxTriggers: SoundBankSfxTrigger[] = [];
  const events: SoundBankEvent[] = [];
  for (const track of detailed.tracks) {
    for (const trigger of track.sfxTriggers) {
      if (trigger.tick >= effectiveEndTick) continue;
      sfxTriggers.push({
        track: track.index,
        timeSeconds: trackSeconds(trigger.tick, track.usesFrameClock, detailed.tempoEvents),
        value: trigger.value,
      });
    }
    for (const effect of track.effects) {
      if (effect.tick >= effectiveEndTick) continue;
      events.push({
        track: track.index,
        timeSeconds: trackSeconds(effect.tick, track.usesFrameClock, detailed.tempoEvents),
        command: effect.command,
        args: effect.args,
      });
    }
  }
  sfxTriggers.sort((a, b) => a.timeSeconds - b.timeSeconds || a.track - b.track || a.value - b.value);
  events.sort((a, b) => a.timeSeconds - b.timeSeconds || a.track - b.track || a.command - b.command);

  const allFrameClock = detailed.frameClock && detailed.tracks.every((track) => track.usesFrameClock);
  const trackEndTick = (track: (typeof detailed.tracks)[number]): number => {
    let end = track.stoppedAtTick ?? 0;
    for (const note of track.notes) {
      if (note.startTick >= effectiveEndTick) continue;
      end = Math.max(end, Math.min(note.endTick, effectiveEndTick));
    }
    return end;
  };

  let songDuration: number;
  if (loopValid) {
    songDuration = gemsTickToSeconds(loopEndTick!, detailed.tempoEvents);
  } else if (allFrameClock) {
    let maxTick = 0;
    for (const track of detailed.tracks) maxTick = Math.max(maxTick, trackEndTick(track));
    if (maxTick <= 0) maxTick = Math.min(durationTicks, 60);
    const anyStopped = detailed.tracks.some((track) => track.stoppedAtTick !== undefined);
    songDuration = (anyStopped ? Math.min(maxTick, durationTicks) : durationTicks) / 60;
  } else if (detailed.tracks.length > 0 && detailed.tracks.every((track) => track.stoppedAtTick !== undefined)) {
    // Все треки явно остановились (0x60) раньше durationTicks: не рендерим хвост тишины.
    let maxTick = 0;
    for (const track of detailed.tracks) maxTick = Math.max(maxTick, trackEndTick(track));
    maxTick = Math.min(maxTick, durationTicks);
    songDuration = gemsTickToSeconds(Math.max(1, maxTick), detailed.tempoEvents);
  } else {
    songDuration = gemsTickToSeconds(durationTicks, detailed.tempoEvents);
  }
  if (!Number.isFinite(songDuration) || songDuration <= 0) songDuration = 0.05;

  let loopStartSeconds: number | undefined;
  let loopEndSeconds: number | undefined;
  if (loopValid) {
    loopStartSeconds = Math.round(gemsTickToSeconds(loopStartTick!, detailed.tempoEvents) * 1000) / 1000;
    loopEndSeconds = Math.round(songDuration * 1000) / 1000;
  }
  const roundedDuration = Math.max(0.05, Math.round(songDuration * 1000) / 1000);
  if (loopEndSeconds !== undefined && loopEndSeconds > roundedDuration) loopEndSeconds = roundedDuration;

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
    durationSeconds: roundedDuration,
    loop: options.loop ?? options.kind === "music",
    ...(loopStartSeconds !== undefined && loopEndSeconds !== undefined
      ? { loopStartSeconds, loopEndSeconds }
      : {}),
    tempoEvents,
    tracks: detailed.tracks.map((track) => ({
      index: track.index,
      frameClock: track.usesFrameClock,
      noteCount: track.notes.filter((note) => note.startTick < effectiveEndTick).length,
      trackCount: detailed.trackCount,
    })),
    notes,
    sfxTriggers,
    events,
    warnings,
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

function dacSampleIndexForPitch(pitch: number): number {
  const driverNote = pitch - 12;
  return ((driverNote - 0x30) % 96 + 96) % 96;
}

export function buildSoundBankFromConfig(options: BuildSoundBankOptions): BuildSoundBankResult {
  const { rom, game, sounds, parseAddress } = options;
  const warnings: string[] = [];
  const patchConfigs = sounds.patches ?? {};
  const patchSets: Record<string, BuiltPatchSet> = {};
  for (const [id, config] of Object.entries(patchConfigs)) {
    patchSets[id] = buildPatchSetFromConfig(rom, id, config, parseAddress);
    for (const warning of patchSets[id].warnings) warnings.push(`patchSet '${id}': ${warning}`);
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

  // Проверяем DAC-ноты: при отсутствии сэмпла нота не должна пропадать молча.
  for (const song of songs) {
    const built = patchSets[song.patchSet];
    if (!built) continue;
    const patchByIndex = new Map(built.fm.patches.map((patch) => [patch.index, patch]));
    const sampleIndexes = new Set((built.dac?.samples ?? []).map((sample) => sample.index));
    let missingDacNotes = 0;
    const missingIndexes = new Set<number>();
    for (const note of song.notes) {
      if (note.instrument === undefined || note.instrument === null) continue;
      const patch = patchByIndex.get(note.instrument);
      if (patch?.kind !== "dac") continue;
      const sampleIndex = dacSampleIndexForPitch(note.pitch);
      if (!sampleIndexes.has(sampleIndex)) {
        missingDacNotes += 1;
        missingIndexes.add(sampleIndex);
      }
    }
    if (missingDacNotes > 0) {
      const detail = `song '${song.id}': ${missingDacNotes} DAC note(s) reference missing sample(s) [${[...missingIndexes]
        .sort((a, b) => a - b)
        .join(", ")}]`;
      song.warnings.push(detail);
      warnings.push(detail);
    }
    for (const songWarning of song.warnings) {
      if (!songWarning.startsWith("song '")) warnings.push(songWarning);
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
    warnings,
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
