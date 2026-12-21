import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { buildFixtureRom, makeTmpWorkspace } from "./helpers/fixture-rom.js";
import {
  buildPatchSetFromConfig,
  buildSoundBankFromConfig,
  parseFmPatchRecord,
  parseGemsDacTable,
  parseGemsPatchTable,
  parseGemsPsgTable,
  renderSoundBankSongToWav,
} from "../src/core/audio-extract.js";
import {
  encodeWavPcm16,
  renderSongToPcm,
  SongSynthesizer,
} from "../src/core/audio-synth.js";
import {
  parseSoundBank,
  parseSoundBankJson,
  SOUND_BANK_SCHEMA_VERSION,
  validateSoundBank,
  type SoundBank,
} from "../src/core/sound-bank.js";
import { AudioEngine, type AudioEngineState } from "../src/remake/audio-runtime.js";
import { buildSoundBankSong } from "../src/core/audio-extract.js";
import { parseAddress } from "../src/core/gfx.js";
import { exportRemakePack } from "../src/core/remake-export.js";

function fmRecord(overrides: Partial<{ lfo: number; fbAlg: number; tl: number }> = {}): Buffer {
  const rec = Buffer.alloc(0x27);
  rec[0] = 0x00;
  rec[1] = overrides.lfo ?? 0x0f;
  rec[2] = 0x00;
  rec[3] = overrides.fbAlg ?? 0x39;
  rec[4] = 0xc0;
  for (let op = 0; op < 4; op++) {
    const base = 5 + op * 6;
    rec[base] = 0x01 + op;
    rec[base + 1] = overrides.tl ?? 0x10 + op;
    rec[base + 2] = 0x1f;
    rec[base + 3] = 0x0f;
    rec[base + 4] = 0x01;
    rec[base + 5] = 0x0f;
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
    const rec = Buffer.alloc(0x20);
    records[i].copy(rec, 0);
    rec.copy(rom, base + offset);
    offset += rec.length;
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
  buildPsgTable(rom, psgBase, [Buffer.from([0x00, 0x00, 0x05, 0x0c, 0xfe, 0x05])]);
  const dacSample = Buffer.alloc(64);
  for (let i = 0; i < dacSample.length; i++) dacSample[i] = 128 + Math.round(Math.sin(i / 4) * 64);
  buildDacTable(rom, dacBase, [dacSample, dacSample]);

  // Трек 0 (FM, note 0x30 -> MIDI 60), Трек 1 (PSG type2).
  const fmTrack = Buffer.from([
    0x68, 0x50, // tempo
    0x61, 0x00, // instrument 0 (FM)
    0x81, 0x90, 0xc0, 0x30, // gate 80? (0x81 0x90 = 0x50=80), delay 0
    0xc0, // delay 0? (0xC0=0)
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
  it("разбирает FM-патч (0x27) в операторы YM2612", () => {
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
  });

  it("парсит таблицы FM/PSG/DAC (offset-таблицы, записи 0x27/0x20, 12-байтные DAC-записи)", () => {
    const { rom, patchBase, psgBase, dacBase } = prepareAudioRom();
    const fm = parseGemsPatchTable(rom, patchBase);
    expect(fm.count).toBe(4);
    expect(fm.patches.map((p) => p.kind)).toEqual(["fm", "psg", "psg", "dac"]);
    const psg = parseGemsPsgTable(rom, psgBase);
    expect(psg.count).toBe(1);
    expect(psg.records[0]).toHaveLength(0x20);
    const dac = parseGemsDacTable(rom, dacBase);
    expect(dac.samples).toHaveLength(2);
    expect(dac.samples[0].length).toBe(64);
    expect(Buffer.from(dac.samples[0].dataBase64, "base64").length).toBe(64);
  });

  it("строит валидный SoundBank (музыка + SFX 60Hz + патчи + PCM) и отклоняет битый JSON", () => {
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
    expect(bank.patchSets[0].patches).toHaveLength(4);
    expect(bank.patchSets[0].psgInstruments).toHaveLength(1);
    expect(bank.patchSets[0].dacSamples).toHaveLength(2);
    expect(bank.songs.map((song) => song.id)).toEqual(["mainTheme", "zap"]);
    const music = bank.songs[0];
    expect(music.kind).toBe("music");
    expect(music.loop).toBe(true);
    expect(music.notes.length).toBeGreaterThanOrEqual(3);
    expect(music.notes.every((note) => note.startSeconds >= 0 && note.endSeconds >= note.startSeconds)).toBe(true);
    const sfx = bank.songs[1];
    expect(sfx.kind).toBe("sfx");
    expect(sfx.frameClock).toBe(true);
    expect(sfx.durationSeconds).toBeGreaterThan(0.2);
    expect(sfx.notes.length).toBeGreaterThanOrEqual(2);
    expect(sfx.notes[0].pan).toBe(0x57);
    expect(sfx.notes[0].instrument).toBe(3);

    const json = JSON.stringify(bank);
    const reparsed = parseSoundBankJson(json);
    expect(reparsed.game).toBe("test-game");
    expect(validateSoundBank({ schemaVersion: 1, game: "x", patchSets: [], songs: [] }).success).toBe(false);
    expect(() => parseSoundBankJson("{broken")).toThrow(/JSON parse error/);
    expect(() => parseSoundBank({ schemaVersion: 1, game: "x", patchSets: [], songs: [] })).toThrow(
      /Invalid sound bank/,
    );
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
    // Первая нота начинается в тике 0; delay-токен сдвигает время следующего события.
    expect(first.startSeconds).toBeCloseTo(0, 3);
    expect(song.durationSeconds).toBeCloseTo(24 / 60, 3);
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
    let peak = 0;
    for (let i = 0; i < a.samples.length; i++) peak = Math.max(peak, Math.abs(a.samples[i]));
    expect(peak).toBeGreaterThan(100);

    const sfx = renderSongToPcm(bank, "zap", { sampleRate: 8000 });
    let sfxPeak = 0;
    for (let i = 0; i < sfx.samples.length; i++) sfxPeak = Math.max(sfxPeak, Math.abs(sfx.samples[i]));
    expect(sfxPeak).toBeGreaterThan(100);
  });

  it("рендерит инкрементально чанками так же, как целиком", () => {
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
      pcm[i * 2] = Math.round(Math.max(-1, Math.min(1, left[i])) * 32767);
      pcm[i * 2 + 1] = Math.round(Math.max(-1, Math.min(1, right[i])) * 32767);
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
  function makeBank(): SoundBank {
    const { rom, patchBase, psgBase, dacBase, musicBank, sfxBank } = prepareAudioRom();
    return buildSoundBankFromConfig({
      rom,
      game: "test-game",
      sounds: {
        patches: { main: { fmTableAddress: patchBase, psgTableAddress: psgBase, pcmTableAddress: dacBase } },
        music: { mainTheme: { bankAddress: musicBank, songId: 0, durationTicks: 16, patches: "main" } },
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

  it("циклит музыку, микширует SFX и учитывает masterVolume", () => {
    const bank = makeBank();
    const engine = new AudioEngine(bank, { sampleRate: 4000, maxSfxVoices: 2 });
    engine.playMusic("mainTheme");
    const totalSamples = Math.ceil(engine.state().musicLoop ? 0 : 0);
    void totalSamples;
    const total = Math.ceil(bank.songs[0].durationSeconds * 4000);
    let produced = 0;
    let peak = 0;
    for (let i = 0; i < 6; i++) {
      const chunk = engine.render(Math.ceil(total / 2));
      produced += chunk.left.length;
      for (const v of chunk.left) peak = Math.max(peak, Math.abs(v));
    }
    expect(produced).toBeGreaterThan(total * 2);
    expect(peak).toBeGreaterThan(0.001);
    expect(engine.state().musicSongId).toBe("mainTheme");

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
