import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { buildFixtureRom, makeTmpWorkspace } from "./helpers/fixture-rom.js";
import {
  buildPatchSetFromConfig,
  buildSoundBankFromConfig,
  buildSoundBankSong,
  parseFmPatchRecord,
  parseGemsDacTable,
  parseGemsPatchTable,
  parseGemsPsgTable,
  renderSoundBankSongToWav,
} from "@ai-gen-reverser/extractor/core/audio-extract.js";
import {
  egRateSecondsToFullSwing,
  encodeWavPcm16,
  renderSongToPcm,
  softLimitSample,
  SongSynthesizer,
  velocityGain,
} from "@ai-gen-reverser/runtime/core/audio-synth.js";
import { parseGemsSongDetailed } from "@ai-gen-reverser/extractor/core/midi.js";
import {
  parseSoundBank,
  parseSoundBankJson,
  SOUND_BANK_SCHEMA_VERSION,
  validateSoundBank,
  type SoundBank,
  type SoundBankNote,
  type SoundPatch,
} from "@ai-gen-reverser/contracts/sound-bank.js";
import { AudioEngine, type AudioEngineState } from "@ai-gen-reverser/runtime/remake/audio-runtime.js";
import { parseAddress } from "@ai-gen-reverser/extractor/core/gfx.js";
import { exportRemakePack } from "@ai-gen-reverser/builder/remake-export.js";

function fmRecord(
  overrides: Partial<{ lfo: number; fbAlg: number; tl: number; panFms: number; op: (op: number) => Partial<Record<string, number>> }> = {},
): Buffer {
  const rec = Buffer.alloc(0x27);
  rec[0] = 0x00;
  rec[1] = overrides.lfo ?? 0x0f;
  rec[2] = 0x00;
  rec[3] = overrides.fbAlg ?? 0x39;
  rec[4] = overrides.panFms ?? 0xc0;
  for (let op = 0; op < 4; op++) {
    const base = 5 + op * 6;
    const extra = overrides.op?.(op) ?? {};
    rec[base] = extra.dtMul ?? 0x01 + op;
    rec[base + 1] = extra.tl ?? overrides.tl ?? 0x10 + op;
    rec[base + 2] = extra.ksAr ?? 0x1f;
    rec[base + 3] = extra.amD1r ?? 0x0f;
    rec[base + 4] = extra.d2r ?? 0x01;
    rec[base + 5] = extra.d1lRr ?? 0x0f;
  }
  return rec;
}

function buildPatchTable(rom: Buffer, base: number, records: Buffer[]): void {
  const tableBytes = records.length * 2;
  let cursor = tableBytes;
  for (let i = 0; i < records.length; i++) {
    rom.writeUInt16LE(cursor, base + i * 2);
    cursor += records[i].length;
  }
  let offset = tableBytes;
  for (const record of records) {
    record.copy(rom, base + offset);
    offset += record.length;
  }
}

function buildPsgTable(rom: Buffer, base: number, records: Buffer[]): void {
  const tableBytes = records.length * 2;
  let offset = tableBytes;
  for (let i = 0; i < records.length; i++) {
    rom.writeUInt16LE(offset, base + i * 2);
    records[i].copy(rom, base + offset);
    offset += records[i].length;
  }
}

function buildDacTable(rom: Buffer, base: number, samples: Buffer[]): void {
  const tableBytes = samples.length * 12;
  let dataOffset = tableBytes;
  for (let i = 0; i < samples.length; i++) {
    const rec = base + i * 12;
    rom[rec] = 0x45;
    rom.writeUInt32LE(dataOffset, rec + 1);
    rom.writeUInt32LE(samples[i].length, rec + 6);
    samples[i].copy(rom, base + dataOffset);
    dataOffset += samples[i].length;
  }
}

function buildBank(rom: Buffer, base: number, songs: Buffer[][][]): void {
  const songCount = songs.length;
  const tableBytes = songCount * 2;
  let offset = tableBytes;
  for (let s = 0; s < songCount; s++) {
    const tracks = songs[s][0];
    rom.writeUInt16LE(offset, base + s * 2);
    const header = Buffer.alloc(1 + tracks.length * 2);
    header[0] = tracks.length;
    let trackOffset = offset + header.length;
    for (let i = 0; i < tracks.length; i++) {
      header.writeUInt16LE(trackOffset, 1 + i * 2);
      trackOffset += tracks[i].length;
    }
    header.copy(rom, base + offset);
    let cursor = base + offset + header.length;
    for (const track of tracks) {
      track.copy(rom, cursor);
      cursor += track.length;
    }
    offset += header.length + tracks.reduce((sum, track) => sum + track.length, 0);
  }
}

function prepareAudioRom(): {
  rom: Buffer;
  patchBase: number;
  psgBase: number;
  dacBase: number;
  musicBank: number;
  sfxBank: number;
} {
  const rom = buildFixtureRom();
  const patchBase = 0x6000;
  const psgBase = 0x6400;
  const dacBase = 0x6600;
  const musicBank = 0x7000;
  const sfxBank = 0x7400;

  buildPatchTable(rom, patchBase, [
    fmRecord(),
    Buffer.from([0x02, 0x00, 0xff, 0x09, 0x09, 0x0a, 0x14]),
    Buffer.from([0x03, 0x07, 0x0d, 0x00, 0x0a, 0x05, 0x04]),
    Buffer.from([0x01, 0x04]),
  ]);
  // PSG-таблица переменной длины: сигнатура 0x00 0x00, шаг (5, -500), терминатор 0x00.
  buildPsgTable(rom, psgBase, [Buffer.from([0x00, 0x00, 0x05, 0x0c, 0xfe, 0x00])]);
  const dacSample = Buffer.alloc(64);
  for (let i = 0; i < dacSample.length; i++) dacSample[i] = 128 + Math.round(Math.sin(i / 4) * 64);
  buildDacTable(rom, dacBase, [dacSample, dacSample]);

  // Трек 0 (FM, note 0x30 -> MIDI 60), Трек 1 (PSG type2).
  const fmTrack = Buffer.from([
    0x68, 0x50, // tempo
    0x61, 0x00, // instrument 0 (FM)
    0x81, 0x90, 0xc0, 0x30, // gate, delay 0, note
    0xc8, 0x30, // delay 8, note
    0x60,
  ]);
  const psgTrack = Buffer.from([
    0x61, 0x01, // PSG tone instrument
    0xc4, 0x3c, // delay 4, note
    0x60,
  ]);
  // SFX: 60Hz frame clock (0x6D), pan (0x6A), SFX trigger (0x62), DAC note.
  const sfxTrack = Buffer.from([
    0xc0, 0x6a, 0x57, 0x6d, 0x61, 0x03, 0x72, 0x05, 0x00, 0x62, 0x02,
    0x98, 0xc4, 0x30, // gate 24 frames, delay 4, DAC note 0x30
    0xc0, 0x61, 0x00, // instrument 0 (FM)
    0x86, 0xc6, 0x3a, // gate 6, delay 6, FM note
    0x60,
  ]);
  buildBank(rom, musicBank, [[[fmTrack, psgTrack]]]);
  buildBank(rom, sfxBank, [[[sfxTrack]]]);
  return { rom, patchBase, psgBase, dacBase, musicBank, sfxBank };
}

function makeFmPatch(
  overrides: {
    lfo?: number;
    fbAlg?: number;
    panFms?: number;
    ops?: Array<Partial<{ dtMul: number; tl: number; ksAr: number; amD1r: number; d2r: number; d1lRr: number }>>;
  } = {},
): SoundPatch {
  const baseOp = {
    dtMul: 0x01,
    tl: 0x7f,
    ksAr: 0x1f,
    amD1r: 0x00, // D1R=0
    d2r: 0x00, // D2R=0 (hold sustain)
    d1lRr: 0x01, // D1L=0, RR=1 (медленный release)
  };
  const ops = [0, 1, 2, 3].map((i) => ({ ...baseOp, tl: i === 0 ? 0 : 0x7f, ...(overrides.ops?.[i] ?? {}) }));
  return {
    index: 0,
    kind: "fm",
    lfo: overrides.lfo ?? 0,
    feedbackAlgorithm: overrides.fbAlg ?? 0x07, // alg 7 (все несущие), feedback 0
    specialMode: false,
    panFms: overrides.panFms ?? 0xc0,
    operators: ops,
    ssgEg: 0,
  };
}

function makeSingleSongBank(
  patches: SoundPatch[],
  notes: SoundBankNote[],
  options: {
    durationSeconds?: number;
    loop?: boolean;
    loopStartSeconds?: number;
    loopEndSeconds?: number;
    frameClock?: boolean;
    psgInstruments?: Array<{ index: number; offset: number; envelope: Array<{ durationTicks: number; delta: number }> }>;
    dacSamples?: Array<{ index: number; length: number; dataBase64: string; rate?: number; loop?: boolean; flags?: number }>;
  } = {},
): SoundBank {
  return parseSoundBank({
    schemaVersion: SOUND_BANK_SCHEMA_VERSION,
    game: "test-game",
    patchSets: [
      {
        id: "main",
        patches,
        ...(options.psgInstruments ? { psgInstruments: options.psgInstruments } : {}),
        ...(options.dacSamples ? { dacSamples: options.dacSamples } : {}),
        warnings: [],
      },
    ],
    songs: [
      {
        id: "song",
        kind: "music",
        patchSet: "main",
        durationSeconds: options.durationSeconds ?? 1,
        loop: options.loop ?? false,
        ...(options.loopStartSeconds !== undefined ? { loopStartSeconds: options.loopStartSeconds } : {}),
        ...(options.loopEndSeconds !== undefined ? { loopEndSeconds: options.loopEndSeconds } : {}),
        frameClock: options.frameClock ?? false,
        notes,
      },
    ],
    warnings: [],
  });
}

function makeNote(overrides: Partial<SoundBankNote> = {}): SoundBankNote {
  return {
    track: 0,
    startSeconds: 0,
    endSeconds: 0.5,
    pitch: 60,
    velocity: 127,
    instrument: 0,
    pan: 0x40,
    frameClock: false,
    ...overrides,
  };
}

function rmsRange(samples: Int16Array, sampleRate: number, startSeconds: number, endSeconds: number, channel = 0): number {
  const start = Math.max(0, Math.floor(startSeconds * sampleRate));
  const end = Math.min(Math.floor(samples.length / 2), Math.ceil(endSeconds * sampleRate));
  let sum = 0;
  let count = 0;
  for (let i = start; i < end; i++) {
    const value = samples[i * 2 + channel] / 32768;
    sum += value * value;
    count++;
  }
  return count > 0 ? Math.sqrt(sum / count) : 0;
}

function peakOf(samples: Int16Array, channel?: number): number {
  let peak = 0;
  const frames = Math.floor(samples.length / 2);
  for (let i = 0; i < frames; i++) {
    if (channel === undefined) {
      peak = Math.max(peak, Math.abs(samples[i * 2]), Math.abs(samples[i * 2 + 1]));
    } else {
      peak = Math.max(peak, Math.abs(samples[i * 2 + channel]));
    }
  }
  return peak / 32768;
}

function zeroCrossings(samples: Int16Array, sampleRate: number, startSeconds: number, endSeconds: number): number {
  const start = Math.max(1, Math.floor(startSeconds * sampleRate));
  const end = Math.min(Math.floor(samples.length / 2), Math.ceil(endSeconds * sampleRate));
  let crossings = 0;
  for (let i = start; i < end; i++) {
    const prev = samples[(i - 1) * 2];
    const current = samples[i * 2];
    if ((prev < 0 && current >= 0) || (prev > 0 && current <= 0)) crossings++;
  }
  return crossings;
}

let ws: ReturnType<typeof makeTmpWorkspace>;
let prev: string | undefined;

beforeEach(() => {
  ws = makeTmpWorkspace();
  prev = process.env.WORKSPACE_PATH;
  process.env.WORKSPACE_PATH = ws.root;
});

afterEach(() => {
  ws.cleanup();
  prev === undefined ? delete process.env.WORKSPACE_PATH : (process.env.WORKSPACE_PATH = prev);
});

describe("Этап 7.4: GEMS-патчи и SoundBank", () => {
  it("разбирает FM-патч (0x27) в операторы YM2612 и отклоняет неизвестный тип", () => {
    const rec = fmRecord({ tl: 0x20 });
    const patch = parseFmPatchRecord(rec, 3);
    expect(patch).toMatchObject({
      index: 3,
      kind: "fm",
      lfo: 0x0f,
      feedbackAlgorithm: 0x39,
      panFms: 0xc0,
      ssgEg: 0,
    });
    if (patch.kind !== "fm") throw new Error("expected fm");
    expect(patch.operators).toHaveLength(4);
    expect(patch.operators[0]).toEqual({
      dtMul: 0x01,
      tl: 0x20,
      ksAr: 0x1f,
      amD1r: 0x0f,
      d2r: 0x01,
      d1lRr: 0x0f,
    });
    const specialRecord = fmRecord({ fbAlg: 0x3a });
    specialRecord[2] = 0x40;
    const special = parseFmPatchRecord(specialRecord, 0);
    if (special.kind !== "fm") throw new Error("expected fm");
    expect(special.specialMode).toBe(true);
    expect(special.feedbackAlgorithm).toBe(0x3a);
    expect(() => parseFmPatchRecord(Buffer.from([0x63]), 27)).toThrow(/unsupported GEMS type 0x63/i);
  });

  it("парсит таблицы FM/PSG/DAC с записями переменной длины и пропускает неизвестный тип с warning", () => {
    const { rom, patchBase, psgBase, dacBase } = prepareAudioRom();
    const fm = parseGemsPatchTable(rom, patchBase);
    expect(fm.count).toBe(4);
    expect(fm.patches.map((p) => p.kind)).toEqual(["fm", "psg", "psg", "dac"]);
    expect(fm.warnings).toEqual([]);

    const psg = parseGemsPsgTable(rom, psgBase);
    expect(psg.count).toBe(1);
    expect(psg.records[0]).toHaveLength(6);
    expect(psg.instruments[0]).toEqual({ index: 0, offset: 0, envelope: [{ durationTicks: 5, delta: -500 }] });

    const dac = parseGemsDacTable(rom, dacBase);
    expect(dac.samples).toHaveLength(2);
    expect(dac.samples[0].length).toBe(64);
    expect(dac.samples[0].flags).toBe(0x45);
    expect(dac.samples[0].rate).toBe(22050);
    expect(dac.samples[0].loop).toBe(false);
    expect(Buffer.from(dac.samples[0].dataBase64, "base64").length).toBe(64);

    // Смешанная таблица: FM (39), PSG (7), неизвестный тип 0x63 (1), DAC (2).
    const mixedRom = buildFixtureRom();
    const records = [
      fmRecord(),
      Buffer.from([0x02, 0x00, 0xff, 0x09, 0x09, 0x0a, 0x14]),
      Buffer.from([0x63]),
      Buffer.from([0x01, 0x04]),
    ];
    buildPatchTable(mixedRom, 0x6000, records);
    const mixed = parseGemsPatchTable(mixedRom, 0x6000);
    expect(mixed.patches.map((p) => p.kind)).toEqual(["fm", "psg", "dac"]);
    expect(mixed.skipped).toEqual([
      { index: 2, type: 0x63, reason: "unsupported GEMS patch type 0x63" },
    ]);
    expect(mixed.warnings.join("\n")).toMatch(/patch 2 skipped.*0x63/);

    // Немонотонные/перекрывающиеся offset'ы отклоняются.
    mixedRom.writeUInt16LE(mixedRom.readUInt16LE(0x6000 + 2), 0x6000 + 4);
    expect(() => parseGemsPatchTable(mixedRom, 0x6000)).toThrow(/not strictly increasing/);

    const psgRom = buildFixtureRom();
    buildPsgTable(psgRom, 0x6400, [
      Buffer.from([0x00, 0x00, 0x05, 0x0c, 0xfe, 0x00]),
      Buffer.from([0x10, 0x00, 0x04, 0x01, 0x00, 0x00]),
    ]);
    const mixedPsg = parseGemsPsgTable(psgRom, 0x6400);
    expect(mixedPsg.count).toBe(2);
    expect(mixedPsg.records.map((record) => record.length)).toEqual([6, 6]);
    expect(mixedPsg.instruments[1]).toEqual({
      index: 1,
      offset: 16,
      envelope: [{ durationTicks: 4, delta: 1 }],
    });
  });

  it("строит валидный SoundBank (музыка + SFX 60Hz + патчи + PCM + события) и отклоняет битый JSON", () => {
    const { rom, patchBase, psgBase, dacBase, musicBank, sfxBank } = prepareAudioRom();
    const built = buildSoundBankFromConfig({
      rom,
      game: "test-game",
      sounds: {
        patches: {
          main: {
            fmTableAddress: patchBase,
            psgTableAddress: psgBase,
            pcmTableAddress: dacBase,
          },
        },
        music: {
          mainTheme: { bankAddress: musicBank, songId: 0, durationTicks: 100, patches: "main" },
        },
        sfx: {
          zap: { bankAddress: sfxBank, songId: 0, patches: "main", durationTicks: 120 },
        },
      },
      parseAddress,
    });
    const bank = built.bank;
    expect(bank.schemaVersion).toBe(SOUND_BANK_SCHEMA_VERSION);
    expect(SOUND_BANK_SCHEMA_VERSION).toBe(2);
    expect(bank.patchSets[0].patches).toHaveLength(4);
    expect(bank.patchSets[0].psgInstruments).toHaveLength(1);
    expect(bank.patchSets[0].psgInstruments![0].envelope).toHaveLength(1);
    expect(bank.patchSets[0].dacSamples).toHaveLength(2);
    expect(bank.songs.map((song) => song.id)).toEqual(["mainTheme", "zap"]);
    const music = bank.songs[0];
    expect(music.kind).toBe("music");
    expect(music.loop).toBe(true);
    expect(music.notes.length).toBeGreaterThanOrEqual(3);
    expect(music.notes.every((note) => note.startSeconds >= 0 && note.endSeconds >= note.startSeconds)).toBe(true);
    expect(music.sfxTriggers).toEqual([]);
    expect(music.events).toEqual([]);
    const sfx = bank.songs[1];
    expect(sfx.kind).toBe("sfx");
    expect(sfx.frameClock).toBe(true);
    expect(sfx.durationSeconds).toBeGreaterThan(0.2);
    expect(sfx.notes.length).toBeGreaterThanOrEqual(2);
    expect(sfx.notes[0].pan).toBe(0x57);
    expect(sfx.notes[0].instrument).toBe(3);
    expect(sfx.sfxTriggers.map((trigger) => trigger.value)).toEqual([2]);
    expect(sfx.events).toEqual([]);

    const json = JSON.stringify(bank);
    const reparsed = parseSoundBankJson(json);
    expect(reparsed.game).toBe("test-game");
    expect(validateSoundBank({ schemaVersion: 1, game: "x", patchSets: [], songs: [] }).success).toBe(false);
    expect(validateSoundBank({ schemaVersion: 2, game: "x", patchSets: [], songs: [] }).success).toBe(false);
    expect(() => parseSoundBankJson("{broken")).toThrow(/JSON parse error/);
    expect(() => parseSoundBank({ schemaVersion: 2, game: "x", patchSets: [], songs: [] })).toThrow(
      /Invalid sound bank/,
    );
    expect(() =>
      parseSoundBank({
        schemaVersion: 2,
        game: "x",
        patchSets: [{ id: "main", patches: [], warnings: [] }],
        songs: [
          {
            id: "bad",
            kind: "music",
            patchSet: "main",
            durationSeconds: 1,
            loopStartSeconds: 0.8,
            loopEndSeconds: 0.7,
          },
        ],
        warnings: [],
      }),
    ).toThrow(/loopEndSeconds/);
  });

  it("velocity нот берётся из CVOL на момент ноты (меняется по времени)", () => {
    const rom = buildFixtureRom();
    const track = Buffer.from([
      0x72, 0x05, 0x0a, // channel = 10 (global по умолчанию 12)
      0x82, 0xc4, 0x30, // note at tick 0
      0x72, 0x05, 0x28, // channel = 40 (at tick 4)
      0x82, 0xc4, 0x31, // note at tick 8
      0x60,
    ]);
    buildBank(rom, 0x7c00, [[[track]]]);
    const song = buildSoundBankSong(rom, 0x7c00, 0, 60, { id: "dyn", kind: "music", patchSet: "main" });
    expect(song.notes.map((note) => note.velocity)).toEqual([127 - 22, 127 - 52]);
    expect(song.notes[0].startSeconds).toBeLessThan(song.notes[1].startSeconds);
  });

  it("находит loop-регион 0x64 0x7F..0x65, обрезает повтор и отдаёт регион в SoundBank", () => {
    const rom = buildFixtureRom();
    const track = Buffer.from([
      0x68, 0x50,
      0x82, 0xc4, 0x30, // tick 0..4
      0x82, 0xc4, 0x3c, // tick 4..8
      0x64, 0x7f, // loop start at tick 8
      0x82, 0xc4, 0x36, // tick 8..12
      0x82, 0xc6, 0x38, // tick 12..18
      0x65, // loop end at tick 18
      0x60,
    ]);
    buildBank(rom, 0x7c00, [[[track]]]);
    const detailed = parseGemsSongDetailed(rom, { bankAddress: 0x7c00, songId: 0, durationTicks: 40 });
    expect(detailed.loopStartTick).toBe(8);
    expect(detailed.loopEndTick).toBe(18);
    expect(detailed.tracks[0].loopStartTick).toBe(8);
    expect(detailed.tracks[0].loopEndTick).toBe(18);
    expect(detailed.tracks[0].notes.length).toBeGreaterThan(4);

    const song = buildSoundBankSong(rom, 0x7c00, 0, 40, { id: "looped", kind: "music", patchSet: "main" });
    expect(song.loopStartSeconds).toBeCloseTo(8 * (256 / (60 * 204)), 3);
    expect(song.loopEndSeconds).toBeCloseTo(18 * (256 / (60 * 204)), 3);
    expect(song.durationSeconds).toBeCloseTo(song.loopEndSeconds!, 3);
    expect(song.notes.map((note) => note.track)).toEqual([0, 0, 0, 0]);
    expect(song.notes.every((note) => note.startSeconds < song.loopEndSeconds!)).toBe(true);
  });

  it("экспортирует управляющие команды и SFX-триггеры, не теряя их молча", () => {
    const rom = buildFixtureRom();
    const track = Buffer.from([
      0x66, 0x01,
      0x67, 0x02,
      0x69, 0x03,
      0x6b, 0x04,
      0x6c, 0x11, 0x22,
      0x6e, 0x05,
      0x72, 0x01, 0x02, // selector 0..3 → управляющее событие
      0x62, 0x07, // SFX trigger
      0x72, 0x04, 0x00, // global volume
      0x72, 0x05, 0x0a, // channel volume
      0x82, 0xc4, 0x30,
      0x60,
    ]);
    buildBank(rom, 0x7c00, [[[track]]]);
    const song = buildSoundBankSong(rom, 0x7c00, 0, 20, { id: "events", kind: "music", patchSet: "main" });
    expect(song.sfxTriggers).toHaveLength(1);
    expect(song.sfxTriggers[0].value).toBe(0x07);
    const commands = song.events.map((event) => event.command);
    expect(commands).toEqual(expect.arrayContaining([0x66, 0x67, 0x69, 0x6b, 0x6c, 0x6e, 0x72]));
    expect(song.events.find((event) => event.command === 0x6c)!.args).toEqual([0x11, 0x22]);
    expect(song.events.find((event) => event.command === 0x72)!.args).toEqual([0x01, 0x02]);
    expect(song.notes[0].velocity).toBe(127 - 10);
  });

  it("короткая песня с ранним STOP не рендерит хвост тишины", () => {
    const rom = buildFixtureRom();
    const track = Buffer.from([
      0x68, 0x50,
      0x82, 0xc4, 0x30,
      0x82, 0xc4, 0x3c,
      0x60, // stop at tick 8
    ]);
    buildBank(rom, 0x7c00, [[[track]]]);
    const song = buildSoundBankSong(rom, 0x7c00, 0, 200, { id: "short", kind: "music", patchSet: "main" });
    const expected = 8 * (256 / (60 * 204));
    expect(song.durationSeconds).toBeCloseTo(expected, 2);
    expect(song.durationSeconds).toBeLessThan(0.5);
  });

  it("buildSoundBankSong: 0x6D трек считает время в кадрах 60Hz", () => {
    const { rom, sfxBank } = prepareAudioRom();
    const song = buildSoundBankSong(rom, sfxBank, 0, 120, {
      id: "zap",
      kind: "sfx",
      patchSet: "main",
    });
    expect(song.frameClock).toBe(true);
    for (const note of song.notes) {
      expect(note.frameClock).toBe(true);
      expect(note.startSeconds).toBeCloseTo(note.startSeconds, 6);
    }
    const first = song.notes[0];
    expect(first.startSeconds).toBeCloseTo(0, 3);
    expect(song.durationSeconds).toBeCloseTo(24 / 60, 3);
  });

  it("buildSoundBankFromConfig предупреждает о DAC-ноте с отсутствующим сэмплом", () => {
    const { rom, patchBase, psgBase, dacBase } = prepareAudioRom();
    const track = Buffer.from([
      0x61, 0x03, // DAC patch
      0x86, 0xc6, 0x30, // sample 0
      0x86, 0xc6, 0x32, // sample 2 — отсутствует
      0x60,
    ]);
    buildBank(rom, 0x7c00, [[[track]]]);
    const built = buildSoundBankFromConfig({
      rom,
      game: "test-game",
      sounds: {
        patches: { main: { fmTableAddress: patchBase, psgTableAddress: psgBase, pcmTableAddress: dacBase } },
        music: { missing: { bankAddress: 0x7c00, songId: 0, durationTicks: 60, patches: "main" } },
      },
      includeSfx: false,
      parseAddress,
    });
    expect(built.warnings.join("\n")).toMatch(/missing sample\(s\) \[2\]/);
    expect(built.bank.songs[0].warnings.join("\n")).toMatch(/missing sample/);
  });

  it("buildPatchSetFromConfig валидирует адреса и поддерживает частичные таблицы", () => {
    const { rom, patchBase } = prepareAudioRom();
    const built = buildPatchSetFromConfig(rom, "fm-only", { fmTableAddress: patchBase }, parseAddress);
    expect(built.patchSet.id).toBe("fm-only");
    expect(built.patchSet.psgInstruments).toBeUndefined();
    expect(() =>
      buildPatchSetFromConfig(rom, "bad", { fmTableAddress: 0xfffff0 }, parseAddress),
    ).toThrow(/out of bounds/);
  });
});

describe("Этап 7.4: детерминированный синтезатор и WAV", () => {
  function makeBank(): SoundBank {
    const { rom, patchBase, psgBase, dacBase, musicBank, sfxBank } = prepareAudioRom();
    return buildSoundBankFromConfig({
      rom,
      game: "test-game",
      sounds: {
        patches: {
          main: { fmTableAddress: patchBase, psgTableAddress: psgBase, pcmTableAddress: dacBase },
        },
        music: { mainTheme: { bankAddress: musicBank, songId: 0, durationTicks: 32, patches: "main" } },
        sfx: { zap: { bankAddress: sfxBank, songId: 0, patches: "main", durationTicks: 120 } },
      },
      parseAddress,
    }).bank;
  }

  it("рендерит PCM детерминированно (одинаковые хэши, не тишина, FM/PSG/DAC слышны)", () => {
    const bank = makeBank();
    const a = renderSongToPcm(bank, "mainTheme", { sampleRate: 8000 });
    const b = renderSongToPcm(bank, "mainTheme", { sampleRate: 8000 });
    expect(a.samples).toEqual(b.samples);
    expect(a.sampleRate).toBe(8000);
    expect(a.channels).toBe(2);
    expect(a.samples.length).toBeGreaterThan(1000);
    const hashA = crypto.createHash("sha256").update(Buffer.from(a.samples.buffer)).digest("hex");
    const hashB = crypto.createHash("sha256").update(Buffer.from(b.samples.buffer)).digest("hex");
    expect(hashA).toBe(hashB);
    expect(peakOf(a.samples)).toBeGreaterThan(0.005);

    const sfx = renderSongToPcm(bank, "zap", { sampleRate: 8000 });
    // SFX должен быть слышим сопоставимо с музыкой, а не −30 дБ от полной шкалы.
    expect(peakOf(sfx.samples)).toBeGreaterThan(0.05);
  });

  it("рендерит инкрементально чанками так же, как целиком (сырой микс + общий лимитер)", () => {
    const bank = makeBank();
    const full = renderSongToPcm(bank, "mainTheme", { sampleRate: 8000 });
    const synth = new SongSynthesizer(bank, "mainTheme", { sampleRate: 8000 });
    const count = synth.totalSamples;
    const left = new Float32Array(count);
    const right = new Float32Array(count);
    let offset = 0;
    while (offset < count) {
      const chunk = synth.render(Math.min(257, count - offset));
      left.set(chunk.left, offset);
      right.set(chunk.right, offset);
      offset += chunk.left.length;
      if (chunk.left.length === 0) break;
    }
    const pcm = new Int16Array(count * 2);
    for (let i = 0; i < count; i++) {
      pcm[i * 2] = Math.round(Math.max(-1, Math.min(1, softLimitSample(left[i]))) * 32767);
      pcm[i * 2 + 1] = Math.round(Math.max(-1, Math.min(1, softLimitSample(right[i]))) * 32767);
    }
    expect(pcm).toEqual(full.samples);
  });

  it("кодирует WAV PCM 16-bit stereo с корректным RIFF-заголовком", () => {
    const bank = makeBank();
    const rendered = renderSoundBankSongToWav(bank, "zap", { sampleRate: 8000 });
    expect(rendered.wav.subarray(0, 4).toString("ascii")).toBe("RIFF");
    expect(rendered.wav.subarray(8, 12).toString("ascii")).toBe("WAVE");
    expect(rendered.wav.subarray(12, 16).toString("ascii")).toBe("fmt ");
    expect(rendered.wav.readUInt16LE(20)).toBe(1);
    expect(rendered.wav.readUInt16LE(22)).toBe(2);
    expect(rendered.wav.readUInt32LE(24)).toBe(8000);
    expect(rendered.wav.readUInt16LE(34)).toBe(16);
    expect(rendered.wav.readUInt32LE(40)).toBe(rendered.pcm.samples.length * 2);
    expect(rendered.wav.length).toBe(44 + rendered.pcm.samples.length * 2);
    const raw = encodeWavPcm16(new Int16Array([1, -1, 2, -2]), 8000, 2);
    expect(raw.length).toBe(44 + 8);
  });

  it("velocity → gain нелинейный и не насыщается на 64", () => {
    expect(velocityGain(127)).toBeGreaterThan(velocityGain(64));
    expect(velocityGain(64)).toBeGreaterThan(velocityGain(12));
    expect(velocityGain(127)).toBe(1);
    expect(velocityGain(64)).toBeLessThan(0.5);
    expect(velocityGain(12)).toBeGreaterThan(0);
  });
});

describe("Этап 7.4: FM-огибающие, panFms, LFO и алгоритмы YM2612", () => {
  function renderNote(
    patch: SoundPatch,
    options: { durationSeconds?: number; renderSeconds?: number; velocity?: number; pitch?: number; sampleRate?: number } = {},
  ): Int16Array {
    const duration = options.durationSeconds ?? 0.5;
    const bank = makeSingleSongBank([patch], [makeNote({ endSeconds: duration, velocity: options.velocity ?? 127, pitch: options.pitch ?? 60 })], {
      durationSeconds: options.renderSeconds ?? duration,
    });
    return renderSongToPcm(bank, "song", { sampleRate: options.sampleRate ?? 8000 }).samples;
  }

  it("D2R=0 и D1R=0 удерживают уровень, D1L=15 почти гасит оператор", () => {
    const holdPatch = makeFmPatch({ ops: [{ tl: 0, d1lRr: 0x01, d2r: 0 }] });
    const held = renderNote(holdPatch, { durationSeconds: 0.05, renderSeconds: 0.6 });
    expect(rmsRange(held, 8000, 0.45, 0.6)).toBeGreaterThan(0.05);

    // D1R=31 быстро приводит к D1L=15 (−93 дБ) — после decay почти тишина.
    const quietPatch = makeFmPatch({ ops: [{ tl: 0, amD1r: 0x1f, d1lRr: 0xf1, d2r: 0 }] });
    const quiet = renderNote(quietPatch, { durationSeconds: 0.8, renderSeconds: 0.8 });
    expect(rmsRange(quiet, 8000, 0.5, 0.8)).toBeLessThan(0.005);
    expect(rmsRange(held, 8000, 0.45, 0.6)).toBeGreaterThan(rmsRange(quiet, 8000, 0.5, 0.8) * 10);

    // D1R=0 не затухает до D1L.
    const d1rOffPatch = makeFmPatch({ ops: [{ tl: 0, amD1r: 0x00, d1lRr: 0xf1, d2r: 0 }] });
    const d1rOff = renderNote(d1rOffPatch, { durationSeconds: 0.05, renderSeconds: 0.5 });
    expect(rmsRange(d1rOff, 8000, 0.3, 0.5)).toBeGreaterThan(0.05);
  });

  it("release длиннее 0.35 с не обрезается, хвост плавный", () => {
    // RR=2 → rrRate=4 → полный свинг ~3.56 с.
    const patch = makeFmPatch({ ops: [{ tl: 0, d1lRr: 0x02, d2r: 0 }] });
    const samples = renderNote(patch, { durationSeconds: 0.05, renderSeconds: 1.0 });
    const tail = rmsRange(samples, 8000, 0.55, 0.8);
    expect(tail).toBeGreaterThan(0.005);
    // В конце рендера громкость плавно ушла к нулю.
    expect(Math.abs(samples[(Math.floor(samples.length / 2) - 1) * 2])).toBeLessThan(200);
    expect(egRateSecondsToFullSwing(4)).toBeGreaterThan(1);
    expect(egRateSecondsToFullSwing(0)).toBe(Infinity);
  });

  it("panFms: 0x80 — только левый канал, 0x41 — только правый", () => {
    const leftOnly = renderNote(makeFmPatch({ panFms: 0x80, ops: [{ tl: 0 }] }), { durationSeconds: 0.2 });
    expect(peakOf(leftOnly, 0)).toBeGreaterThan(0.01);
    expect(peakOf(leftOnly, 1)).toBe(0);

    const rightOnly = renderNote(makeFmPatch({ panFms: 0x41, ops: [{ tl: 0 }] }), { durationSeconds: 0.2 });
    expect(peakOf(rightOnly, 0)).toBe(0);
    expect(peakOf(rightOnly, 1)).toBeGreaterThan(0.01);
  });

  it("LFO/FMS периодически модулирует частоту, AMS — амплитуду", () => {
    const plain = renderNote(makeFmPatch({ lfo: 0x00, panFms: 0xc0, ops: [{ tl: 0 }] }), { durationSeconds: 0.4 });
    const vibrato = renderNote(makeFmPatch({ lfo: 0x0b, panFms: 0xc7, ops: [{ tl: 0 }] }), { durationSeconds: 0.4 });
    let diff = 0;
    for (let i = 0; i < plain.length; i++) diff += Math.abs(plain[i] - vibrato[i]);
    expect(diff / plain.length).toBeGreaterThan(50);
    const tremolo = renderNote(makeFmPatch({ lfo: 0x0b, panFms: 0xf0, ops: [{ tl: 0 }] }), { durationSeconds: 0.4 });
    let diffAm = 0;
    for (let i = 0; i < plain.length; i++) diffAm += Math.abs(plain[i] - tremolo[i]);
    expect(diffAm / plain.length).toBeGreaterThan(20);
  });

  it("алгоритм 6: O3 и O4 — независимые несущие, O1 влияет только на O2", () => {
    // O2 приглушён (TL=127), поэтому O1 (модулятор O2) не должен влиять на сумму O3+O4.
    const loudO1 = makeFmPatch({
      fbAlg: 0x06,
      ops: [
        { tl: 0, dtMul: 0x11, ksAr: 0x1f },
        { tl: 0x7f },
        { tl: 0, dtMul: 0x12 },
        { tl: 0, dtMul: 0x13 },
      ],
    });
    const silentO1 = makeFmPatch({
      fbAlg: 0x06,
      ops: [
        { tl: 0x7f, dtMul: 0x11, ksAr: 0x1f },
        { tl: 0x7f },
        { tl: 0, dtMul: 0x12 },
        { tl: 0, dtMul: 0x13 },
      ],
    });
    const a = renderNote(loudO1, { durationSeconds: 0.2, renderSeconds: 0.2 });
    const b = renderNote(silentO1, { durationSeconds: 0.2, renderSeconds: 0.2 });
    let maxDiff = 0;
    let peak = 0;
    for (let i = 0; i < a.length; i++) {
      maxDiff = Math.max(maxDiff, Math.abs(a[i] - b[i]));
      peak = Math.max(peak, Math.abs(b[i]));
    }
    expect(peak).toBeGreaterThan(100);
    expect(maxDiff).toBeLessThanOrEqual(2);
  });
});

describe("Этап 7.4: PSG и DAC", () => {
  it("PSG tone использует 4-битный аттенюатор и огибающую, слышим", () => {
    const decayPatch: SoundPatch = {
      index: 0,
      kind: "psg",
      variant: "tone",
      params: [0, 0xff, 0x0f, 0x00, 0x0f, 0],
    };
    const bank = makeSingleSongBank([decayPatch], [makeNote({ endSeconds: 0.4 })], { durationSeconds: 0.4 });
    const samples = renderSongToPcm(bank, "song", { sampleRate: 8000 }).samples;
    expect(peakOf(samples)).toBeGreaterThan(0.05);
    // fadeTarget=15 (тишина) → после decay громкость почти в ноль (сравниваем с fadeTarget=0).
    const loudPatch: SoundPatch = { ...decayPatch, params: [0, 0xff, 0x00, 0x00, 0x0f, 0] };
    const loudBank = makeSingleSongBank([loudPatch], [makeNote({ endSeconds: 0.4 })], { durationSeconds: 0.4 });
    const loudSamples = renderSongToPcm(loudBank, "song", { sampleRate: 8000 }).samples;
    expect(rmsRange(samples, 8000, 0.25, 0.4)).toBeLessThan(rmsRange(loudSamples, 8000, 0.25, 0.4) * 0.1);
  });

  it("PSG-инструмент с envelope-последовательностью меняет частоту во времени", () => {
    const patch: SoundPatch = {
      index: 0,
      kind: "psg",
      variant: "tone",
      params: [0, 0xff, 0x0f, 0x00, 0x0f, 0],
    };
    const bank = makeSingleSongBank([patch], [makeNote({ endSeconds: 0.4, pitch: 48, velocity: 127 })], {
      durationSeconds: 0.4,
      psgInstruments: [
        { index: 0, offset: 0, envelope: [{ durationTicks: 2, delta: 640 }] }, // +10 полутонов
      ],
    });
    const samples = renderSongToPcm(bank, "song", { sampleRate: 16000 }).samples;
    const early = zeroCrossings(samples, 16000, 0.0, 0.03);
    const late = zeroCrossings(samples, 16000, 0.15, 0.35);
    expect(early).toBeGreaterThan(5);
    expect(late).toBeGreaterThan(early * 2);
  });

  it("PSG noise поддерживает white/periodic control и слышим", () => {
    const noisePatch: SoundPatch = {
      index: 0,
      kind: "psg",
      variant: "noise",
      params: [0x07, 0xff, 0x0f, 0x03, 0x0f, 0],
    };
    const bank = makeSingleSongBank([noisePatch], [makeNote({ endSeconds: 0.25, velocity: 127 })], {
      durationSeconds: 0.25,
    });
    const samples = renderSongToPcm(bank, "song", { sampleRate: 8000 }).samples;
    expect(peakOf(samples)).toBeGreaterThan(0.05);
    expect(peakOf(samples, 0)).toBeGreaterThan(0.01);
  });

  it("DAC использует rate/loop/flags и не пропадает при отсутствии сэмпла", () => {
    const data = Buffer.from(Array.from({ length: 32 }, (_, i) => 128 + Math.round(Math.sin(i / 2) * 100)));
    const dataBase64 = data.toString("base64");
    const dacPatch: SoundPatch = { index: 0, kind: "dac", mode: 4 };
    const slow = makeSingleSongBank([dacPatch], [makeNote({ pitch: 60, endSeconds: 0.5 })], {
      durationSeconds: 0.5,
      dacSamples: [{ index: 0, length: 32, dataBase64, rate: 4000, loop: false, flags: 0x45 }],
    });
    const fast = makeSingleSongBank([dacPatch], [makeNote({ pitch: 60, endSeconds: 0.5 })], {
      durationSeconds: 0.5,
      dacSamples: [{ index: 0, length: 32, dataBase64, rate: 16000, loop: false, flags: 0x4a }],
    });
    const slowPcm = renderSongToPcm(slow, "song", { sampleRate: 8000 }).samples;
    const fastPcm = renderSongToPcm(fast, "song", { sampleRate: 8000 }).samples;
    // При rate=4000 сэмпл из 32 байт длится 8 мс, при 16000 — 2 мс: энергия после 10 мс есть только у loop.
    const looped = makeSingleSongBank([dacPatch], [makeNote({ pitch: 60, endSeconds: 0.3 })], {
      durationSeconds: 0.3,
      dacSamples: [{ index: 0, length: 32, dataBase64, rate: 8000, loop: true, flags: 0x45 }],
    });
    const loopedPcm = renderSongToPcm(looped, "song", { sampleRate: 8000 }).samples;
    expect(peakOf(slowPcm)).toBeGreaterThan(0.05);
    expect(peakOf(fastPcm)).toBeGreaterThan(0.05);
    expect(rmsRange(loopedPcm, 8000, 0.15, 0.3)).toBeGreaterThan(0.05);

    const missing = makeSingleSongBank([dacPatch], [makeNote({ pitch: 62, endSeconds: 0.2 })], {
      durationSeconds: 0.2,
      dacSamples: [{ index: 0, length: 32, dataBase64, rate: 8000 }],
    });
    const missingPcm = renderSongToPcm(missing, "song", { sampleRate: 8000 }).samples;
    expect(peakOf(missingPcm)).toBe(0);
  });
});

describe("Этап 7.4: экспорт SoundBank в Remake Pack", () => {
  it("копирует sound_bank.json, добавляет audio.soundBank, sfx и patches со ссылками на ассет", async () => {
    const { rom, patchBase, psgBase, dacBase, musicBank, sfxBank } = prepareAudioRom();
    const bank = buildSoundBankFromConfig({
      rom,
      game: "test-game",
      sounds: {
        patches: { main: { fmTableAddress: patchBase, psgTableAddress: psgBase, pcmTableAddress: dacBase } },
        music: { mainTheme: { bankAddress: musicBank, songId: 0, durationTicks: 32, patches: "main" } },
        sfx: { zap: { bankAddress: sfxBank, songId: 0, patches: "main", durationTicks: 60 } },
      },
      parseAddress,
    }).bank;
    const gameRoot = path.join(ws.root, "extracted", "test-game");
    fs.mkdirSync(path.join(gameRoot, "sounds"), { recursive: true });
    fs.writeFileSync(path.join(gameRoot, "sounds", "sound_bank.json"), JSON.stringify(bank));
    fs.writeFileSync(
      path.join(gameRoot, "manifest.json"),
      JSON.stringify({ schemaVersion: 1, game: "test-game", ok: true, header: { name: "Test" }, sound: { tracks: [] } }),
    );
    fs.mkdirSync(path.join(ws.root, "games-configs"), { recursive: true });
    fs.writeFileSync(
      path.join(ws.root, "games-configs", "test-game.json"),
      JSON.stringify({ id: "test-game", name: "Test", romFile: "test.gen", soundDriver: "GEMS", knownCompression: [] }),
    );
    const result = await exportRemakePack({ game: "test-game", workspaceRoot: ws.root });
    expect(result.pack.audio.soundBank).toBe("assets/sounds/sound_bank.json");
    expect(result.pack.audio.sfx).toEqual([
      { id: "zap", asset: "assets/sounds/sound_bank.json", format: "soundbank" },
    ]);
    expect(result.pack.audio.patches).toEqual([
      { id: "main", asset: "assets/sounds/sound_bank.json", format: "soundbank" },
    ]);
    const copied = path.join(result.absoluteRemakeDir, "assets", "sounds", "sound_bank.json");
    expect(fs.existsSync(copied)).toBe(true);
    expect(parseSoundBankJson(fs.readFileSync(copied, "utf-8")).songs).toHaveLength(2);
    expect(result.pack.assets.some((asset) => asset.path === "assets/sounds/sound_bank.json")).toBe(true);
  });

  it("битый sound_bank.json не ломает экспорт: warning и деградация", async () => {
    const gameRoot = path.join(ws.root, "extracted", "test-game");
    fs.mkdirSync(path.join(gameRoot, "sounds"), { recursive: true });
    fs.writeFileSync(path.join(gameRoot, "sounds", "sound_bank.json"), "{not-json");
    fs.writeFileSync(
      path.join(gameRoot, "manifest.json"),
      JSON.stringify({ schemaVersion: 1, game: "test-game", ok: true, header: { name: "Test" }, sound: { tracks: [] } }),
    );
    const result = await exportRemakePack({ game: "test-game", workspaceRoot: ws.root });
    expect(result.pack.audio.soundBank).toBeUndefined();
    expect(result.warnings.join("\n")).toMatch(/sound_bank|SoundBank/i);
  });
});

describe("Этап 7.4: AudioEngine (музыка, SFX, громкость, пауза, цикл)", () => {
  function makeBank(options: { loopTrack?: boolean } = {}): SoundBank {
    const { rom, patchBase, psgBase, dacBase, musicBank, sfxBank } = prepareAudioRom();
    const bankAddress = options.loopTrack ? 0x7c00 : musicBank;
    const durationTicks = options.loopTrack ? 40 : 16;
    if (options.loopTrack) {
      const loopTrack = Buffer.from([
        0x68, 0x50,
        0x61, 0x00,
        0x82, 0xc4, 0x30,
        0x64, 0x7f, // loop start at tick 4
        0x82, 0xc4, 0x3c,
        0x82, 0xc6, 0x3e, // loop end at tick 12
        0x65,
        0x60,
      ]);
      buildBank(rom, 0x7c00, [[[loopTrack]]]);
    }
    return buildSoundBankFromConfig({
      rom,
      game: "test-game",
      sounds: {
        patches: { main: { fmTableAddress: patchBase, psgTableAddress: psgBase, pcmTableAddress: dacBase } },
        music: { mainTheme: { bankAddress, songId: 0, durationTicks, patches: "main" } },
        sfx: { zap: { bankAddress: sfxBank, songId: 0, patches: "main", durationTicks: 30 } },
      },
      parseAddress,
    }).bank;
  }

  it("управляет музыкой: play/pause/resume/stop, смена трека, loop по умолчанию", () => {
    const bank = makeBank();
    const engine = new AudioEngine(bank, { sampleRate: 4000 });
    expect(engine.state()).toMatchObject<Partial<AudioEngineState>>({
      musicSongId: null,
      musicPaused: false,
      activeSfx: [],
    });
    expect(engine.playMusic("mainTheme")).toBe(true);
    expect(engine.state().musicSongId).toBe("mainTheme");
    expect(engine.state().musicLoop).toBe(true);
    expect(engine.playMusic("mainTheme")).toBe(true);
    engine.pauseMusic();
    expect(engine.state().musicPaused).toBe(true);
    const paused = engine.render(100);
    expect(paused.done).toBe(false);
    expect(paused.left.every((v) => v === 0)).toBe(true);
    engine.resumeMusic();
    engine.togglePause();
    expect(engine.state().musicPaused).toBe(true);
    engine.resumeMusic();
    engine.stopMusic();
    expect(engine.state().musicSongId).toBe(null);
    expect(engine.playMusic("missing")).toBe(false);
  });

  it("циклит музыку в loop-регион (не в интро), микширует SFX и учитывает masterVolume", () => {
    const bank = makeBank({ loopTrack: true });
    const song = bank.songs[0];
    expect(song.loopStartSeconds).toBeGreaterThan(0);
    expect(song.loopEndSeconds).toBeCloseTo(song.durationSeconds, 3);
    const engine = new AudioEngine(bank, { sampleRate: 4000, maxSfxVoices: 2 });
    engine.playMusic("mainTheme");
    const synth = new SongSynthesizer(bank, "mainTheme", { sampleRate: 4000 });
    const loopStartSample = synth.loopStartSample;
    expect(loopStartSample).toBeGreaterThan(0);
    const total = synth.totalSamples;
    let produced = 0;
    let peak = 0;
    for (let i = 0; i < 8; i++) {
      const chunk = engine.render(Math.ceil(total / 2));
      produced += chunk.left.length;
      for (const v of chunk.left) peak = Math.max(peak, Math.abs(v));
    }
    expect(produced).toBeGreaterThan(total * 2);
    expect(peak).toBeGreaterThan(0.001);
    expect(engine.state().musicSongId).toBe("mainTheme");

    // resetToLoop возвращает позицию в loop-start, а не в 0.
    synth.resetToLoop();
    expect(synth.positionSample).toBe(loopStartSample);

    expect(engine.playSfx("zap")).toBe(true);
    expect(engine.playSfx("zap")).toBe(true);
    expect(engine.playSfx("zap")).toBe(true);
    expect(engine.state().activeSfx).toHaveLength(2);
    engine.setMasterVolume(0);
    const silent = engine.render(2000);
    expect(silent.left.every((v) => v === 0)).toBe(true);
    engine.setMasterVolume(1);
    engine.stopSfx();
    expect(engine.state().activeSfx).toHaveLength(0);
    expect(engine.playSfx("missing")).toBe(false);
  });
});

describe("Golden (metadata-only): реальные данные Dune, если ROM доступен локально", () => {
  const duneRomPath = path.join(
    process.cwd(),
    "workspace",
    "roms",
    "dune",
    "Dune - The Battle for Arrakis (USA).gen",
  );

  it.skipIf(!fs.existsSync(duneRomPath))(
    "mainTheme: loop 1920..2688, 9 темповых событий, per-note velocity, таблицы патчей/PSG",
    () => {
      const rom = fs.readFileSync(duneRomPath);
      const detailed = parseGemsSongDetailed(rom, { bankAddress: 0x0cf970, songId: 0, durationTicks: 3072 });
      expect(detailed.trackCount).toBe(6);
      expect(detailed.noteCount).toBe(1026);
      expect(detailed.tempoEvents).toHaveLength(9);
      expect(detailed.loopStartTick).toBe(1920);
      expect(detailed.loopEndTick).toBe(2688);

      const song = buildSoundBankSong(rom, 0x0cf970, 0, 3072, {
        id: "mainTheme",
        kind: "music",
        patchSet: "title",
      });
      expect(song.loopStartSeconds).toBeCloseTo(51.336, 2);
      expect(song.loopEndSeconds).toBeCloseTo(67.399, 2);
      expect(song.durationSeconds).toBeCloseTo(67.399, 2);
      expect(song.notes.length).toBeGreaterThan(900);
      const track0Velocities = new Set(song.notes.filter((n) => n.track === 0).map((n) => n.velocity));
      const track4Velocities = new Set(song.notes.filter((n) => n.track === 4).map((n) => n.velocity));
      expect(track0Velocities.size).toBeGreaterThan(3);
      expect(track4Velocities.size).toBeGreaterThan(3);
      expect(song.sfxTriggers.length).toBeGreaterThan(0);
      expect(song.events.length).toBeGreaterThan(0);

      const titlePatches = parseGemsPatchTable(rom, 0x0d02ae);
      expect(titlePatches.count).toBe(46);
      expect(titlePatches.patches.filter((p) => p.kind === "fm")).toHaveLength(23);
      expect(titlePatches.patches.filter((p) => p.kind === "psg")).toHaveLength(4);
      expect(titlePatches.patches.filter((p) => p.kind === "dac")).toHaveLength(5);
      expect(titlePatches.skipped.filter((s) => s.type === 0x63)).toHaveLength(14);
      expect(titlePatches.warnings.join("\n")).toMatch(/special mode/);

      const titlePsg = parseGemsPsgTable(rom, 0x0d0251);
      expect(titlePsg.count).toBe(6);
      expect(titlePsg.records.map((record) => record.length)).toEqual([21, 15, 3, 21, 9, 12]);
      expect(titlePsg.instruments[0].envelope.length).toBe(6);

      const missionPatches = parseGemsPatchTable(rom, 0x0fe2b6);
      expect(missionPatches.count).toBe(105);
      expect(missionPatches.patches.filter((p) => p.kind === "fm")).toHaveLength(60);
      expect(missionPatches.patches.filter((p) => p.kind === "psg")).toHaveLength(13);
      expect(missionPatches.patches.filter((p) => p.kind === "dac")).toHaveLength(25);
    },
  );
});
