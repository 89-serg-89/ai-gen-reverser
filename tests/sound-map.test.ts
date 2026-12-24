import { describe, expect, it } from "vitest";
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { spawnSync } from "child_process";
import {
  SOUND_MAP_FORMAT,
  SOUND_MAP_SCHEMA_VERSION,
  SoundMapValidationError,
  analyzeRomSoundMap,
  computeSoundMapHash,
  parseSoundMapReport,
  parseSoundMapReportJson,
  stringifySoundMapReport,
  validateSoundMapReport,
} from "@ai-gen-reverser/extractor/core/sound-map.js";
import { runM68kEmulator } from "@ai-gen-reverser/extractor/core/m68k-emulator.js";
import { DUNE_PATH, makeTmpWorkspace } from "./helpers/fixture-rom.js";

const repoRoot = process.cwd();
const distEntry = path.join(repoRoot, "dist", "index.js");
const ROM_SIZE = 0x10000;

function moveByteImmToAbs(value: number, address: number): number[] {
  return [0x13fc, value & 0xff, (address >> 16) & 0xffff, address & 0xffff];
}

function moveWordImmToAbs(value: number, address: number): number[] {
  return [0x33fc, value & 0xffff, (address >> 16) & 0xffff, address & 0xffff];
}

function leaAbs(address: number): number[] {
  return [0x41f9, (address >>> 16) & 0xffff, address & 0xffff];
}

const SHORT_DELAY_WORDS = [0x323c, 0x0400, 0x51c9, 0xfffe];

function makeRomWithWords(words: number[]): Buffer {
  const rom = Buffer.alloc(ROM_SIZE);
  rom.writeUInt32BE(0x00fffffc, 0);
  rom.writeUInt32BE(0x200, 4);
  rom.write("SEGA GENESIS    ", 0x100, 16, "ascii");
  rom.write("(C)TEST 2026.DEC", 0x110, 16, "ascii");
  rom.write("TEST ROM (DOMESTIC)".padEnd(48), 0x120, 48, "ascii");
  rom.write("TEST ROM (OVERSEAS)".padEnd(48), 0x150, 48, "ascii");
  rom.write("GM 00000000-00", 0x180, 14, "ascii");
  rom.writeUInt32BE(0, 0x1a0);
  rom.writeUInt32BE(0xffff, 0x1a4);
  rom.writeUInt32BE(0xff0000, 0x1a8);
  rom.writeUInt32BE(0xffffff, 0x1ac);
  rom.write("JUE", 0x1f0, 3, "ascii");
  for (let i = 0; i < words.length; i++) rom.writeUInt16BE(words[i] & 0xffff, 0x200 + i * 2);
  return rom;
}

function buildSongBank(rom: Buffer, base: number, tracks: number[][]): void {
  const header = Buffer.alloc(1 + tracks.length * 2);
  header[0] = tracks.length;
  let trackOffset = 2 + header.length;
  for (let i = 0; i < tracks.length; i++) {
    header.writeUInt16LE(trackOffset, 1 + i * 2);
    trackOffset += tracks[i].length;
  }
  rom.writeUInt16LE(2, base);
  header.copy(rom, base + 2);
  let cursor = base + 2 + header.length;
  for (const track of tracks) {
    Buffer.from(track).copy(rom, cursor);
    cursor += track.length;
  }
}

function buildSyntheticSoundMapRom(): Buffer {
  // Z80-программа в RAM: читает ROM-окно банка (0xD000 -> ROM 0x5000, 0xE000 -> ROM 0x6000),
  // пишет PSG-тон и DAC YM2612, затем крутится.
  const z80Program = [
    0xf3,
    0x31, 0x00, 0x1b,
    0x21, 0x00, 0xe0,
    0x06, 0x10,
    0x7e, 0x23, 0x10, 0xfc,
    0x21, 0x00, 0xd0,
    0x06, 0x10,
    0x7e, 0x23, 0x10, 0xfc,
    0x3e, 0x80, 0x32, 0x11, 0x7f,
    0x3e, 0x0f, 0x32, 0x11, 0x7f,
    0x3e, 0x90, 0x32, 0x11, 0x7f,
    0x3e, 0x00, 0x32, 0x11, 0x7f,
    0x3e, 0x2b, 0x32, 0x00, 0x40,
    0x3e, 0x80, 0x32, 0x01, 0x40,
    0x3e, 0x2a, 0x32, 0x00, 0x40,
    0x3e, 0x55, 0x32, 0x01, 0x40,
    0x18, 0xfe,
  ];
  const words: number[] = [];
  words.push(...moveWordImmToAbs(0x0100, 0xa11200));
  words.push(...moveWordImmToAbs(0x0100, 0xa11100));
  words.push(...SHORT_DELAY_WORDS);
  for (let i = 0; i < z80Program.length; i++) {
    words.push(...moveByteImmToAbs(z80Program[i]!, 0xa00000 + i));
  }
  // Статические ссылки 68k на GEMS-таблицы/банки (LEA в A0).
  for (const address of [0x5000, 0x5100, 0x5200, 0x6000, 0x6800]) words.push(...leaAbs(address));
  words.push(...moveWordImmToAbs(0x0000, 0xa11100));
  words.push(...moveWordImmToAbs(0x0000, 0xa11200));
  words.push(...SHORT_DELAY_WORDS);
  words.push(...moveWordImmToAbs(0x0100, 0xa11200));
  words.push(0x60fe);
  const rom = makeRomWithWords(words);

  // Статический образ Z80-драйвера GEMS для detectSoundDriver.
  Buffer.from([0xf3, 0xed, 0x56, 0x31, 0x20, 0x1b, 0xc3, 0xc3, 0x08]).copy(rom, 0x3000);
  Buffer.from([0x21, 0x00, 0x40, 0x32, 0x00, 0x40, 0x21, 0x11, 0x7f, 0x32, 0x11, 0x7f]).copy(
    rom,
    0x3020,
  );

  // FM patch table: first u16 = 2 (count=1, offset[0]=2), запись с 0x5002 (тип 0, 0x27 байт).
  rom.writeUInt16LE(2, 0x5000);
  rom[0x5002] = 0;
  rom[0x5003] = 0x3f;
  rom[0x5005] = 0x30;

  // PSG table: 1 инструмент с одной ступенью огибающей и терминатором 0x00.
  rom.writeUInt16LE(2, 0x5100);
  Buffer.from([0x10, 0x00, 0x05, 0xfe, 0xff, 0x00]).copy(rom, 0x5102);

  // DAC table: 1 сэмпл длиной 16 байт.
  rom.writeUInt8(0x45, 0x5200);
  rom.writeUInt32LE(0x0c, 0x5201);
  rom.writeUInt32LE(0x10, 0x5206);
  for (let i = 0; i < 0x10; i++) rom[0x520c + i] = 0x80 + i;

  // GEMS-банки: музыкальный и 60Hz SFX.
  const musicTrack = [0x68, 0x50, 0x61, 0x05, 0x86, 0xc6, 0x3c, 0x83, 0xc3, 0x3e, 0x40, 0x60];
  const sfxTrack = [0x68, 0x50, 0x61, 0x05, 0x86, 0xc6, 0x3c, 0x6d, 0x83, 0x60];
  buildSongBank(rom, 0x6000, [musicTrack]);
  buildSongBank(rom, 0x6800, [sfxTrack]);
  return rom;
}

describe("Этап 10.4: sound-map из трасс", () => {
  it("runM68kEmulator: soundTrace записывает чтения ROM через банковое окно", () => {
    const rom = buildSyntheticSoundMapRom();
    const result = runM68kEmulator(rom, {
      maxFrames: 2,
      exceptionMode: "vector",
      traceLimit: 0,
      maxRecordedWrites: 0,
      maxSteps: 5_000_000,
      soundTrace: true,
    });
    expect(result.stopReason).toBe("frame-limit");
    expect(result.soundTrace).toBeDefined();
    const trace = result.soundTrace!;
    expect(trace.z80RomReads).toBeGreaterThan(0);
    expect(trace.readAddresses.some((address) => address >= 0x5000 && address < 0x5010)).toBe(true);
    expect(trace.readAddresses.some((address) => address >= 0x6000 && address < 0x6010)).toBe(true);
    expect(trace.readCounts.length).toBe(trace.readAddresses.length);
    expect(trace.readCounts.every((count) => count >= 1)).toBe(true);
    expect(trace.romReadRanges.length).toBeGreaterThan(0);
    expect(trace.truncated).toBe(false);
    expect(() =>
      runM68kEmulator(rom, { soundTrace: { maxRomReadAddresses: 0 } }),
    ).toThrow(/maxRomReadAddresses/);
    expect(() => runM68kEmulator(rom, { soundTrace: "yes" as never })).toThrow(/soundTrace/);
  });

  it("находит GEMS-песни/таблицы и пишет PCM/MIDI-артефакты (с трассой)", () => {
    const rom = buildSyntheticSoundMapRom();
    const analysis = analyzeRomSoundMap(rom, { frames: 2, audioSampleRate: 22050, maxSteps: 5_000_000 });
    const { report, artifacts } = analysis;
    expect(report.format).toBe(SOUND_MAP_FORMAT);
    expect(report.schemaVersion).toBe(SOUND_MAP_SCHEMA_VERSION);
    expect(report.driver.driver).toBe("GEMS");
    expect(report.trace.stopReason).toBe("frame-limit");
    expect(report.trace.z80RomReads).toBeGreaterThan(0);
    expect(report.trace.romReadRanges.length).toBeGreaterThan(0);
    expect(report.trace.romReadRanges.some((range) => range.start <= 0x5000 && range.end >= 0x5000)).toBe(true);
    expect(report.trace.romReadRanges.some((range) => range.start <= 0x6000 && range.end >= 0x6000)).toBe(true);
    expect(report.trace.z80Ram68kWrites).toBeGreaterThan(0);
    expect(report.trace.psgWrites).toBeGreaterThan(0);

    // PCM трассы захвачен и не тихий (PSG + DAC).
    expect(report.audio.captured).toBe(true);
    expect(report.audio.sampleRate).toBe(22050);
    expect(report.audio.frames).toBeGreaterThan(0);
    expect(report.audio.bytes).toBe(report.audio.frames * 4);
    expect(report.audio.silent).toBe(false);
    expect(report.audio.peak).toBeGreaterThan(0);
    expect(report.audio.sha256).toMatch(/^[0-9a-f]{64}$/);

    // Песни: музыкальный банк 0x6000 и 60Hz SFX-банк 0x6800.
    const music = report.songs.find((song) => song.bankAddress === 0x6000 && song.songId === 0);
    expect(music, JSON.stringify(report.songs)).toBeDefined();
    expect(music!.kind).toBe("music");
    expect(music!.frameClock).toBe(false);
    expect(music!.noteCount).toBeGreaterThan(0);
    expect(music!.midiArtifact).toBe("midi/song_0x006000_0.mid");
    expect(music!.confidence).toBe("high");
    expect(music!.references.some((ref) => ref.kind === "trace-read")).toBe(true);
    expect(music!.references.some((ref) => ref.kind === "static-ref")).toBe(true);
    const sfx = report.songs.find((song) => song.bankAddress === 0x6800 && song.songId === 0);
    expect(sfx, JSON.stringify(report.songs)).toBeDefined();
    expect(sfx!.kind).toBe("sfx");
    expect(sfx!.frameClock).toBe(true);
    expect(sfx!.midiArtifact).toBeNull();
    expect(sfx!.durationTicks).toBe(120);

    // Таблицы: FM, PSG, DAC.
    const fm = report.patchTables.find((table) => table.kind === "fm" && table.address === 0x5000);
    expect(fm).toBeDefined();
    expect(fm!.recordCount).toBe(1);
    expect(fm!.confidence).toBe("high");
    const psg = report.patchTables.find((table) => table.kind === "psg" && table.address === 0x5100);
    expect(psg).toBeDefined();
    expect(psg!.recordCount).toBe(1);
    expect(psg!.summary.psgInstrumentCount).toBe(1);
    expect(psg!.summary.psgEnvelopeStepCount).toBe(1);
    const dac = report.patchTables.find((table) => table.kind === "dac" && table.address === 0x5200);
    expect(dac).toBeDefined();
    expect(dac!.recordCount).toBe(1);
    expect(dac!.dacSamples).toHaveLength(1);
    expect(dac!.dacSamples![0]).toMatchObject({ dataAddress: 0x520c, length: 0x10 });
    expect(dac!.summary.dacTotalBytes).toBe(0x10);

    // Артефакты: WAV трассы + MIDI только для музыкальной песни.
    const wav = artifacts.find((artifact) => artifact.path === "trace_audio.wav");
    expect(wav).toBeDefined();
    expect(wav!.format).toBe("wav");
    expect(wav!.bytes.subarray(0, 4).toString("ascii")).toBe("RIFF");
    expect(wav!.bytes.readUInt32LE(24)).toBe(22050);
    const midi = artifacts.find((artifact) => artifact.path === "midi/song_0x006000_0.mid");
    expect(midi).toBeDefined();
    expect(midi!.bytes.subarray(0, 4).toString("ascii")).toBe("MThd");
    expect(artifacts.some((artifact) => artifact.path.includes("6800"))).toBe(false);
    const wavInfo = report.artifacts.find((artifact) => artifact.path === "trace_audio.wav")!;
    expect(wavInfo.sha256).toBe(crypto.createHash("sha256").update(wav!.bytes).digest("hex"));
    expect(wavInfo.bytes).toBe(wav!.bytes.length);

    expect(parseSoundMapReportJson(stringifySoundMapReport(report))).toEqual(report);
    expect(validateSoundMapReport(report).success).toBe(true);
    expect(computeSoundMapHash(report)).toMatch(/^[0-9a-f]{64}$/);

    // Детерминизм.
    const again = analyzeRomSoundMap(rom, { frames: 2, audioSampleRate: 22050, maxSteps: 5_000_000 });
    expect(again.report).toEqual(report);
    expect(again.artifacts.map((artifact) => artifact.path)).toEqual(
      artifacts.map((artifact) => artifact.path),
    );
    expect(computeSoundMapHash(again.report)).toBe(computeSoundMapHash(report));
  }, 60_000);

  it("--no-trace режим (trace:false): только статические ссылки, без PCM и WAV", () => {
    const rom = buildSyntheticSoundMapRom();
    const { report, artifacts } = analyzeRomSoundMap(rom, { trace: false });
    expect(report.trace.stopReason).toBe("disabled");
    expect(report.trace.z80RomReads).toBe(0);
    expect(report.audio.captured).toBe(false);
    expect(report.audio.frames).toBe(0);
    expect(report.audio.silent).toBe(true);
    expect(artifacts.some((artifact) => artifact.format === "wav")).toBe(false);
    expect(artifacts.some((artifact) => artifact.format === "midi")).toBe(true);
    expect(report.songs.some((song) => song.bankAddress === 0x6000)).toBe(true);
    expect(report.patchTables.some((table) => table.kind === "fm" && table.address === 0x5000)).toBe(true);
    expect(report.songs.every((song) => song.confidence === "medium")).toBe(true);
  }, 60_000);

  it("валидирует опции и отчёты", () => {
    const rom = buildSyntheticSoundMapRom();
    expect(() => analyzeRomSoundMap(Buffer.alloc(0))).toThrow(/empty/);
    expect(() => analyzeRomSoundMap(rom, { frames: 0 })).toThrow(/frames/);
    expect(() => analyzeRomSoundMap(rom, { frames: 601 })).toThrow(/frames/);
    expect(() => analyzeRomSoundMap(rom, { region: "mars" as never })).toThrow(/region/);
    expect(() => analyzeRomSoundMap(rom, { maxSongs: 0 })).toThrow(/maxSongs/);
    expect(() => analyzeRomSoundMap(rom, { maxPatchTables: 0 })).toThrow(/maxPatchTables/);
    expect(() => analyzeRomSoundMap(rom, { audioSampleRate: 999 })).toThrow(/audioSampleRate/);
    expect(() => analyzeRomSoundMap(rom, { musicDurationTicks: 0 })).toThrow(/musicDurationTicks/);
    expect(() => parseSoundMapReportJson("{")).toThrow(SoundMapValidationError);
    const { report } = analyzeRomSoundMap(rom, { trace: false });
    const broken = { ...report, summary: { ...report.summary, songCount: report.summary.songCount + 1 } };
    const validation = validateSoundMapReport(broken);
    expect(validation.success).toBe(false);
    if (!validation.success) {
      expect(validation.errors.some((line) => line.includes("songCount"))).toBe(true);
    }
    expect(() => parseSoundMapReport(broken)).toThrow(SoundMapValidationError);
    expect(validateSoundMapReport({ ...report, format: "other" }).success).toBe(false);

    // Усечение трассы не ломает валидацию и даёт warning.
    const truncated = analyzeRomSoundMap(rom, {
      frames: 2,
      maxSteps: 5_000_000,
      maxTraceAddresses: 1,
    });
    expect(truncated.report.trace.truncated).toBe(true);
    expect(truncated.report.trace.uniqueRomReadAddresses).toBe(1);
    expect(
      truncated.report.warnings.some((warning) => warning.includes("sound trace truncated")),
    ).toBe(true);
    expect(validateSoundMapReport(truncated.report).success).toBe(true);
  }, 60_000);
});

const duneAvailable = fs.existsSync(DUNE_PATH);

describe.skipIf(!duneAvailable)("sound-map на dune.gen", () => {
  it("находит GEMS-драйвер, mainTheme и таблицы патчей из конфига Dune", () => {
    const rom = fs.readFileSync(DUNE_PATH);
    const { report } = analyzeRomSoundMap(rom, { frames: 2, maxSongs: 256, maxSteps: 20_000_000 });
    expect(report.driver.driver).toBe("GEMS");
    expect(report.driver.romAddress).toBe(0x2952);
    const mainTheme = report.songs.find((song) => song.bankAddress === 0x0cf970 && song.songId === 0);
    expect(mainTheme, "mainTheme song 0").toBeDefined();
    expect(mainTheme!.kind).toBe("music");
    expect(mainTheme!.noteCount).toBe(1026);
    expect(mainTheme!.trackCount).toBe(6);
    expect(mainTheme!.midiArtifact).toBe("midi/song_0x0cf970_0.mid");
    const missionSelect = report.songs.find((song) => song.bankAddress === 0x0f6363 && song.songId === 20);
    expect(missionSelect, "missionSelect sfx song 20").toBeDefined();
    expect(missionSelect!.kind).toBe("sfx");
    expect(missionSelect!.frameClock).toBe(true);
    expect(missionSelect!.midiArtifact).toBeNull();

    const fmTitle = report.patchTables.find((table) => table.kind === "fm" && table.address === 0x0d02ae);
    expect(fmTitle).toBeDefined();
    expect(fmTitle!.recordCount).toBe(46);
    const psgTitle = report.patchTables.find((table) => table.kind === "psg" && table.address === 0x0d0251);
    expect(psgTitle).toBeDefined();
    expect(psgTitle!.recordCount).toBe(6);
    const dacTitle = report.patchTables.find((table) => table.kind === "dac" && table.address === 0x0c8160);
    expect(dacTitle).toBeDefined();
    expect(dacTitle!.recordCount).toBe(5);
    expect(dacTitle!.summary.dacTotalBytes).toBe(30664);
    // Дубликаты (FM-таблица, распарсенная как PSG) не попадают в отчёт.
    expect(report.patchTables.some((table) => table.kind === "psg" && table.address === 0x0d02ae)).toBe(false);

    expect(validateSoundMapReport(report).success).toBe(true);
  }, 60_000);
});

describe("sound-map CLI (10.4)", () => {
  it("сохраняет отчёт, WAV трассы и MIDI в workspace/extracted", () => {
    const ws = makeTmpWorkspace();
    try {
      fs.writeFileSync(ws.romPath, buildSyntheticSoundMapRom());
      const run = spawnSync(
        process.execPath,
        [distEntry, "sound-map", ws.romPath, "--frames", "2", "--sample-rate", "22050", "--max-steps", "5000000"],
        {
          cwd: repoRoot,
          env: { ...process.env, WORKSPACE_PATH: ws.root },
          encoding: "utf-8",
        },
      );
      expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(0);
      expect(run.stdout).toContain("Sound map saved:");
      expect(run.stdout).toContain("Driver: GEMS");
      expect(run.stdout).toContain("Songs: 2");
      expect(run.stdout).toContain("patch_fm_0x005000");
      const soundsDir = path.join(ws.root, "extracted", "test", "sounds");
      const reportPath = path.join(soundsDir, "sound_map.json");
      expect(fs.existsSync(reportPath)).toBe(true);
      const wavPath = path.join(soundsDir, "trace_audio.wav");
      expect(fs.existsSync(wavPath)).toBe(true);
      expect(fs.readFileSync(wavPath).subarray(0, 4).toString("ascii")).toBe("RIFF");
      const midiPath = path.join(soundsDir, "midi", "song_0x006000_0.mid");
      expect(fs.existsSync(midiPath)).toBe(true);
      expect(fs.readFileSync(midiPath).subarray(0, 4).toString("ascii")).toBe("MThd");
      const report = parseSoundMapReportJson(fs.readFileSync(reportPath, "utf-8"));
      expect(report.summary.songCount).toBe(2);
      const wavInfo = report.artifacts.find((artifact) => artifact.path === "trace_audio.wav")!;
      expect(wavInfo.sha256).toBe(
        crypto.createHash("sha256").update(fs.readFileSync(wavPath)).digest("hex"),
      );
      expect(report.trace.z80RomReads).toBeGreaterThan(0);
    } finally {
      ws.cleanup();
    }
  }, 60_000);

  it("--no-trace пишет только отчёт+MIDI, а несовместимые опции/пути отклоняет", () => {
    const ws = makeTmpWorkspace();
    try {
      fs.writeFileSync(ws.romPath, buildSyntheticSoundMapRom());
      const env = { ...process.env, WORKSPACE_PATH: ws.root };
      const staticRun = spawnSync(
        process.execPath,
        [distEntry, "sound-map", ws.romPath, "extracted/custom/sound_map.json", "--no-trace"],
        { cwd: repoRoot, env, encoding: "utf-8" },
      );
      expect(staticRun.status, staticRun.stderr).toBe(0);
      const customDir = path.join(ws.root, "extracted", "custom");
      expect(fs.existsSync(path.join(customDir, "sound_map.json"))).toBe(true);
      expect(fs.existsSync(path.join(customDir, "trace_audio.wav"))).toBe(false);
      const report = parseSoundMapReportJson(
        fs.readFileSync(path.join(customDir, "sound_map.json"), "utf-8"),
      );
      expect(report.audio.captured).toBe(false);
      expect(report.config.trace).toBe(false);
      expect(report.artifacts.some((artifact) => artifact.format === "wav")).toBe(false);

      const conflict = spawnSync(
        process.execPath,
        [distEntry, "sound-map", ws.romPath, "--no-trace", "--frames", "2"],
        { cwd: repoRoot, env, encoding: "utf-8" },
      );
      expect(conflict.status).toBe(1);
      expect(conflict.stderr).toMatch(/--no-trace cannot be combined/);

      const missingRom = spawnSync(process.execPath, [distEntry, "sound-map"], {
        cwd: repoRoot,
        env,
        encoding: "utf-8",
      });
      expect(missingRom.status).toBe(1);
      expect(missingRom.stderr).toMatch(/ROM path is required/);

      const badOutput = spawnSync(
        process.execPath,
        [distEntry, "sound-map", ws.romPath, "roms/escape.json"],
        { cwd: repoRoot, env, encoding: "utf-8" },
      );
      expect(badOutput.status).toBe(1);
      expect(badOutput.stderr).toMatch(/extracted/);

      const badOption = spawnSync(
        process.execPath,
        [distEntry, "sound-map", ws.romPath, "--unknown"],
        { cwd: repoRoot, env, encoding: "utf-8" },
      );
      expect(badOption.status).toBe(1);
      expect(badOption.stderr).toMatch(/unknown option --unknown/);

      const badRange = spawnSync(
        process.execPath,
        [distEntry, "sound-map", ws.romPath, "--frames", "0"],
        { cwd: repoRoot, env, encoding: "utf-8" },
      );
      expect(badRange.status).toBe(1);
      expect(badRange.stderr).toMatch(/frames/);
    } finally {
      ws.cleanup();
    }
  }, 60_000);
});
