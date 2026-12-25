import { describe, it, expect } from "vitest";
import * as fs from "fs";
import * as path from "path";
import {
  parseSoundBank,
  SOUND_BANK_SCHEMA_VERSION,
  type FmPatch,
  type PsgPatch,
  type SoundBank,
  type SoundBankNote,
  type SoundPatch,
} from "@ai-gen-reverser/contracts/sound-bank.js";
import {
  buildCapturedPcm,
  frameStartSample,
  GENESIS_DEFAULT_AUDIO_SAMPLE_RATE,
  GENESIS_DEFAULT_CYCLES_PER_FRAME,
  GENESIS_M68K_CLOCK_HZ,
  GenesisAudioHardware,
  pcmToBase64,
  samplesForCycles,
  Sn76489,
  Ym2612,
  type AudioCommand,
} from "@ai-gen-reverser/runtime/core/genesis-audio-hardware.js";
import { createGenesisAudioCore } from "@ai-gen-reverser/runtime/core/genesis-audio-core.js";
import {
  createGenesisAudioWorkletSource,
  GENESIS_AUDIO_WORKLET_PROCESSOR,
} from "@ai-gen-reverser/runtime/core/audio-worklet.js";
import { attachGenesisAudioWorklet } from "@ai-gen-reverser/runtime/core/audio-worklet.js";
import {
  HleZ80SoundDriver,
  hleYmFrequencyToFnumBlock,
} from "@ai-gen-reverser/runtime/core/sound-driver-hle.js";
import { HleZ80SoundDriver as HleFromSoundDriver } from "@ai-gen-reverser/runtime/core/sound-driver-hle.js";
import { GenesisAudioHardware as HardwareFromWorklet } from "@ai-gen-reverser/runtime/core/genesis-audio-hardware.js";
import { GenesisSound } from "@ai-gen-reverser/extractor/core/genesis-sound.js";
import { Ym2612 as ExtractorYm2612 } from "@ai-gen-reverser/extractor/core/ym2612.js";
import { Sn76489 as ExtractorSn76489 } from "@ai-gen-reverser/extractor/core/sn76489.js";
import { genesisAudioWorklet } from "./helpers/audio-worklet-harness.js";

function rms(pcm: Int16Array, startFrame = 0, endFrame = pcm.length / 2): number {
  const start = Math.max(0, Math.floor(startFrame));
  const end = Math.min(Math.floor(pcm.length / 2), Math.floor(endFrame));
  let sum = 0;
  let count = 0;
  for (let i = start; i < end; i++) {
    const l = pcm[i * 2] / 32768;
    const r = pcm[i * 2 + 1] / 32768;
    sum += l * l + r * r;
    count += 2;
  }
  return count > 0 ? Math.sqrt(sum / count) : 0;
}

function peak(pcm: Int16Array): number {
  let result = 0;
  for (let i = 0; i < pcm.length; i++) result = Math.max(result, Math.abs(pcm[i]));
  return result / 32768;
}

function zeroCrossings(pcm: Int16Array, startFrame: number, endFrame: number): number {
  let count = 0;
  const start = Math.max(1, startFrame);
  const end = Math.min(Math.floor(pcm.length / 2), endFrame);
  for (let i = start; i < end; i++) {
    const prev = pcm[(i - 1) * 2] + pcm[(i - 1) * 2 + 1];
    const current = pcm[i * 2] + pcm[i * 2 + 1];
    if ((prev < 0 && current >= 0) || (prev > 0 && current <= 0)) count++;
  }
  return count;
}

function psgToneCommands(atSample: number, period = 254): AudioCommand[] {
  const latch = 0x80 | (period & 0x0f);
  return [
    { atSample, kind: "psg", value: latch },
    { atSample, kind: "psg", value: (period >> 4) & 0x3f },
    { atSample, kind: "psg", value: 0x90 },
    { atSample, kind: "psg", value: 0x00 },
  ];
}

function dacCommands(atSample: number, value = 0xff): AudioCommand[] {
  return [
    { atSample, kind: "ym-write", port: 1, address: 0xb6, value: 0xc0 },
    { atSample, kind: "ym-write", port: 0, address: 0x2b, value: 0x80 },
    { atSample, kind: "ym-write", port: 0, address: 0x2a, value },
  ];
}

function makeFmPatch(overrides: Partial<FmPatch> = {}): FmPatch {
  const operator = (i: number) => ({
    dtMul: 0x01,
    tl: i === 0 ? 0 : 0x7f,
    ksAr: 0x1f,
    amD1r: 0x00,
    d2r: 0x00,
    d1lRr: 0x0f,
  });
  return {
    index: 0,
    kind: "fm",
    lfo: 0,
    feedbackAlgorithm: 0x07,
    specialMode: false,
    panFms: 0xc0,
    operators: [operator(0), operator(1), operator(2), operator(3)],
    ssgEg: 0,
    ...overrides,
  };
}

function makePsgPatch(index = 1, variant: "tone" | "noise" = "tone"): PsgPatch {
  return {
    index,
    kind: "psg",
    variant,
    params: variant === "noise" ? [0x04, 0xff, 0x09, 0x09, 0x0a, 0x14] : [0, 0xff, 0x09, 0x09, 0x0a, 0x14],
  };
}

function makeDacPatch(index = 2): SoundPatch {
  return { index, kind: "dac", mode: 0x04 };
}

function makeNote(overrides: Partial<SoundBankNote> = {}): SoundBankNote {
  return {
    track: 0,
    startSeconds: 0,
    endSeconds: 0.25,
    pitch: 69,
    velocity: 127,
    instrument: 0,
    pan: 0x40,
    frameClock: false,
    ...overrides,
  };
}

function makeHleBank(options: {
  patches?: SoundPatch[];
  notes?: SoundBankNote[];
  songs?: Array<{
    id: string;
    kind?: "music" | "sfx";
    notes: SoundBankNote[];
    durationSeconds?: number;
    loop?: boolean;
    loopStartSeconds?: number;
    loopEndSeconds?: number;
    patchSet?: string;
  }>;
  dacSamples?: Array<{ index: number; length: number; dataBase64: string; rate?: number; loop?: boolean }>;
} = {}): SoundBank {
  const patches = options.patches ?? [makeFmPatch(), makePsgPatch(1), makeDacPatch(2)];
  const songs = options.songs ?? [
    { id: "mainTheme", kind: "music", notes: options.notes ?? [makeNote()] },
  ];
  return parseSoundBank({
    schemaVersion: SOUND_BANK_SCHEMA_VERSION,
    game: "test-game",
    patchSets: [
      {
        id: "main",
        patches,
        ...(options.dacSamples ? { dacSamples: options.dacSamples } : {}),
        warnings: [],
      },
    ],
    songs: songs.map((song) => ({
      id: song.id,
      kind: song.kind ?? "music",
      patchSet: song.patchSet ?? "main",
      durationSeconds: song.durationSeconds ?? 0.5,
      loop: song.loop ?? false,
      ...(song.loopStartSeconds !== undefined ? { loopStartSeconds: song.loopStartSeconds } : {}),
      ...(song.loopEndSeconds !== undefined ? { loopEndSeconds: song.loopEndSeconds } : {}),
      frameClock: false,
      tempoEvents: [],
      tracks: [],
      notes: song.notes,
      sfxTriggers: [],
      events: [],
      warnings: [],
    })),
    warnings: [],
  });
}

function renderCommandsWithHardware(
  commands: AudioCommand[],
  options: { sampleRate?: number; cyclesPerFrame?: number; frames?: number } = {},
): Int16Array {
  const sampleRate = options.sampleRate ?? 8000;
  const cyclesPerFrame = options.cyclesPerFrame ?? GENESIS_DEFAULT_CYCLES_PER_FRAME;
  const hardware = new GenesisAudioHardware({
    sampleRate,
    cyclesPerFrame,
    captureAudio: true,
    renderAudio: true,
  });
  hardware.schedule(commands);
  if (options.frames !== undefined) hardware.advanceFrame(options.frames);
  return hardware.getCapturedPcm();
}

// ---------------------------------------------------------------------------
// Модуль железа и реэкспорты
// ---------------------------------------------------------------------------

describe("Этап 12.2: звуковое железо Runtime и реэкспорты Extractor", () => {
  it("экспортирует единый набор YM2612/SN76489/GenesisAudioHardware и фабрику", () => {
    const core = createGenesisAudioCore();
    expect(typeof Ym2612).toBe("function");
    expect(typeof Sn76489).toBe("function");
    expect(typeof GenesisAudioHardware).toBe("function");
    expect(HardwareFromWorklet).toBe(GenesisAudioHardware);
    expect(HleFromSoundDriver).toBe(HleZ80SoundDriver);
    expect(typeof core.Ym2612).toBe("function");
    expect(typeof core.Sn76489).toBe("function");
    expect(typeof core.GenesisAudioHardware).toBe("function");
    expect(new core.Ym2612().summary().writes).toBe(0);
    expect(new core.Sn76489().summary().writes).toBe(0);
    expect(GENESIS_DEFAULT_AUDIO_SAMPLE_RATE).toBe(44100);
    expect(GENESIS_DEFAULT_CYCLES_PER_FRAME).toBe(128006);
    expect(GENESIS_M68K_CLOCK_HZ).toBeCloseTo(53693175 / 7, 6);
  });

  it("GenesisSound Extractor использует то же железо Runtime и покадровый захват", () => {
    expect(ExtractorYm2612).toBe(Ym2612);
    expect(ExtractorSn76489).toBe(Sn76489);
    const sampleRate = 8000;
    const rom = new Uint8Array(0x1000);
    const sound = new GenesisSound(rom, { sampleRate, captureAudio: true });
    expect(sound.audio).toBeInstanceOf(GenesisAudioHardware);
    expect(sound.ym).toBe(sound.audio.ym);
    expect(sound.psg).toBe(sound.audio.psg);
    expect(sound.ym).toBeInstanceOf(Ym2612);
    expect(sound.psg).toBeInstanceOf(Sn76489);
    sound.scheduleAudioCommands(psgToneCommands(0));
    sound.advanceFrame(3);
    const frames = frameStartSample(3, sampleRate, GENESIS_DEFAULT_CYCLES_PER_FRAME);
    expect(sound.captureFrames).toBe(frames);
    expect(sound.summary().audio.generatedSamples).toBe(frames);
    expect(sound.summary().audio.capturedSamples).toBe(frames);
    expect(sound.summary().audio.m68kCycles).toBe(3 * GENESIS_DEFAULT_CYCLES_PER_FRAME);
    const capture = sound.getAudioCapture();
    expect(capture).not.toBeNull();
    expect(capture!.sampleRate).toBe(sampleRate);
    expect(capture!.channels).toBe(2);
    expect(capture!.frames).toBe(frames);
    expect(capture!.bytes).toBe(frames * 4);
    expect(capture!.pcmBase64).toBe(pcmToBase64(sound.getCapturedPcm()));
    expect(rms(capture!.pcm)).toBeGreaterThan(0.01);

    const direct = new GenesisAudioHardware({
      sampleRate,
      captureAudio: true,
      renderAudio: true,
    });
    direct.schedule(psgToneCommands(0));
    direct.advanceFrame(3);
    expect(direct.getCapturedPcm()).toEqual(capture!.pcm);

    // Без captureAudio GenesisSound ведёт счётчик сэмплов, не сохраняя PCM.
    const uncaptured = new GenesisSound(rom, { sampleRate });
    uncaptured.advanceFrame(3);
    expect(uncaptured.getAudioCapture()).toBeNull();
    expect(uncaptured.captureFrames).toBe(0);
    expect(uncaptured.summary().audio.generatedSamples).toBe(frames);
  });

  it("конструктор проверяет параметры и учитывает аргументы по умолчанию", () => {
    const defaults = new GenesisAudioHardware();
    expect(defaults.sampleRate).toBe(44100);
    expect(defaults.cyclesPerFrame).toBe(128006);
    expect(defaults.captureAudio).toBe(false);
    expect(defaults.renderAudio).toBe(false);
    expect(defaults.summary().pendingCommands).toBe(0);
    expect(() => new GenesisAudioHardware({ cyclesPerFrame: 0 })).toThrow(/cyclesPerFrame/);
    expect(() => new GenesisAudioHardware({ cyclesPerFrame: 1.5 })).toThrow(/cyclesPerFrame/);
    expect(() => new GenesisAudioHardware({ sampleRate: 0 })).toThrow(/sampleRate/);
    expect(() => new GenesisAudioHardware({ sampleRate: Number.NaN })).toThrow(/sampleRate/);
    expect(() => new GenesisAudioHardware({ ymClockHz: 0 })).toThrow(/ymClockHz/);
    expect(() => new GenesisAudioHardware({ captureInitialCapacity: 0 })).toThrow(/captureInitialCapacity/);
    const small = new GenesisAudioHardware({
      sampleRate: 8000,
      cyclesPerFrame: 1000,
      captureAudio: true,
      captureInitialCapacity: 4,
    });
    expect(small.sampleRate).toBe(8000);
    expect(small.cyclesPerFrame).toBe(1000);
    expect(small.captureAudio).toBe(true);
    expect(small.renderAudio).toBe(true);
    expect(small.summary().renderedAudio).toBe(true);
  });

  it("без capture/renderAudio ведёт счётчик сэмплов без синтеза и без буфера", () => {
    const hardware = new GenesisAudioHardware({ sampleRate: 8000, renderAudio: false });
    hardware.psg.write(0x8e);
    hardware.psg.write(0x0f);
    hardware.psg.write(0x90);
    hardware.psg.write(0x00);
    hardware.advanceCycles(50000);
    expect(hardware.generatedSamples).toBe(samplesForCycles(50000, 8000));
    expect(hardware.capturedFrames).toBe(0);
    expect(hardware.getCapturedPcm().length).toBe(0);
    expect(hardware.ym.summary().samples).toBe(0);
    expect(hardware.psg.summary().samples).toBe(0);
    expect(hardware.summary().capturedSamples).toBe(0);
    hardware.advanceCycles(-100);
    hardware.advanceCycles(Number.NaN);
    expect(hardware.cycles).toBe(50000);
  });
});

// ---------------------------------------------------------------------------
// Захват PCM и покадровая синхронизация
// ---------------------------------------------------------------------------

describe("Этап 12.2: захват PCM и синхронизация с кадром", () => {
  it("захватывает детерминированный PCM, режет срезы и растит буфер без потерь", () => {
    const hardware = new GenesisAudioHardware({
      sampleRate: 44100,
      captureAudio: true,
      captureInitialCapacity: 4,
    });
    hardware.schedule(psgToneCommands(0));
    hardware.advanceCycles(200000);
    const expectedFrames = samplesForCycles(200000, 44100);
    expect(hardware.generatedSamples).toBe(expectedFrames);
    expect(hardware.capturedFrames).toBe(expectedFrames);
    const pcm = hardware.getCapturedPcm();
    expect(pcm.length).toBe(expectedFrames * 2);
    expect(rms(pcm)).toBeGreaterThan(0.02);
    expect(hardware.getCapturedPcmSlice(100, 200).length).toBe(200);
    expect(Array.from(hardware.getCapturedPcmSlice(100, 200))).toEqual(Array.from(pcm.slice(200, 400)));
    expect(hardware.getCapturedPcmSlice(200, 100).length).toBe(0);
    const capture = buildCapturedPcm(hardware.sampleRate, pcm);
    expect(capture.frames).toBe(expectedFrames);
    expect(capture.bytes).toBe(expectedFrames * 4);
    expect(capture.pcmBase64).toBe(pcmToBase64(pcm));
    expect(capture.pcm).toBe(pcm);

    const reference = new GenesisAudioHardware({ sampleRate: 44100, captureAudio: true });
    reference.schedule(psgToneCommands(0));
    reference.advanceCycles(200000);
    expect(reference.getCapturedPcm()).toEqual(pcm);
    expect(pcmToBase64(reference.getCapturedPcm())).toBe(capture.pcmBase64);

    hardware.reset();
    expect(hardware.generatedSamples).toBe(0);
    expect(hardware.capturedFrames).toBe(0);
    expect(hardware.getCapturedPcm().length).toBe(0);
    expect(hardware.ym.summary().samples).toBe(0);
    expect(hardware.psg.summary().samples).toBe(0);
    expect(hardware.psg.summary().volumes).toEqual([15, 15, 15, 15]);
  });

  it("покадровый аккумулятор совпадает с frameStartSample и не зависит от нарезки", () => {
    expect(frameStartSample(0, 44100, 127856)).toBe(0);
    expect(frameStartSample(1, 44100, 127856)).toBe(735);
    expect(frameStartSample(2, 44100, 127856)).toBe(1470);
    expect(frameStartSample(60, 8000, 127856)).toBe(8000);
    expect(() => frameStartSample(-1)).toThrow(/frame/);
    expect(() => frameStartSample(1, 0)).toThrow(/sampleRate/);
    expect(() => frameStartSample(1, 44100, 0)).toThrow(/cyclesPerFrame/);
    expect(() => samplesForCycles(-1)).toThrow(/cycles/);
    expect(() => samplesForCycles(1, 0)).toThrow(/sampleRate/);

    const sampleRate = 8000;
    const cyclesPerFrame = 127856;
    const frames = 19;
    const expected = frameStartSample(frames, sampleRate, cyclesPerFrame);
    const byFrame = new GenesisAudioHardware({
      sampleRate,
      cyclesPerFrame,
      captureAudio: true,
    });
    byFrame.schedule(psgToneCommands(0));
    byFrame.advanceFrame(frames);
    expect(byFrame.generatedSamples).toBe(expected);
    expect(byFrame.capturedFrames).toBe(expected);
    expect(byFrame.cycles).toBe(frames * cyclesPerFrame);

    const byCyclesOnce = new GenesisAudioHardware({
      sampleRate,
      cyclesPerFrame,
      captureAudio: true,
    });
    byCyclesOnce.schedule(psgToneCommands(0));
    byCyclesOnce.advanceCycles(frames * cyclesPerFrame);
    expect(byCyclesOnce.getCapturedPcm()).toEqual(byFrame.getCapturedPcm());

    const byChunks = new GenesisAudioHardware({
      sampleRate,
      cyclesPerFrame,
      captureAudio: true,
    });
    byChunks.schedule(psgToneCommands(0));
    for (let i = 0; i < frames; i++) {
      byChunks.advanceCycles(cyclesPerFrame / 3);
      byChunks.advanceCycles(cyclesPerFrame / 3);
      byChunks.advanceCycles(cyclesPerFrame - 2 * (cyclesPerFrame / 3));
    }
    expect(byChunks.generatedSamples).toBe(expected);
    expect(byChunks.getCapturedPcm()).toEqual(byFrame.getCapturedPcm());
    expect(() => byFrame.advanceFrame(-1)).toThrow(/frames/);
  });

  it("поддерживает произвольный cyclesPerFrame и сброс/включение захвата", () => {
    const hardware = new GenesisAudioHardware({
      sampleRate: 4000,
      cyclesPerFrame: 1234,
      captureAudio: false,
      renderAudio: true,
    });
    hardware.advanceFrame(3);
    expect(hardware.generatedSamples).toBe(frameStartSample(3, 4000, 1234));
    expect(hardware.capturedFrames).toBe(0);
    hardware.setCaptureAudio(true);
    hardware.advanceFrame(1);
    expect(hardware.capturedFrames).toBeGreaterThan(0);
    const before = hardware.capturedFrames;
    hardware.resetCapture();
    expect(hardware.capturedFrames).toBe(0);
    expect(hardware.generatedSamples).toBeGreaterThan(before);
    hardware.setCaptureAudio(false);
    hardware.advanceFrame(1);
    expect(hardware.capturedFrames).toBeGreaterThanOrEqual(0);
  });
});

// ---------------------------------------------------------------------------
// Команды железу: регистры, PSG, DAC
// ---------------------------------------------------------------------------

describe("Этап 12.2: команды железному тракту", () => {
  it("применяет ym-write/psg точно в указанном сэмпле", () => {
    const hardware = new GenesisAudioHardware({ sampleRate: 8000, renderAudio: true, captureAudio: true });
    hardware.schedule(psgToneCommands(5));
    const block = hardware.renderBlock(60);
    expect(block.left.length).toBe(60);
    // Этап 12.6: YM2612 DAC ladder даёт постоянный DC-сдвиг (+768), поэтому «тишина» — это
    // экспоненциально спадающий после HP-фильтра baseline, а не нули.
    const baseLeft = block.left[0]!;
    const baseRight = block.right[0]!;
    expect(baseLeft).toBeGreaterThan(0.02);
    expect(Math.abs(baseLeft - baseRight)).toBeLessThan(0.001);
    // HP-фильтр (14 Гц) экспоненциально спадает от +768/32768; до команды PSG значения положительны и убывают.
    expect(Array.from(block.left.slice(0, 5)).every((v, i, arr) => v > 0 && (i === 0 || v < arr[i - 1]!))).toBe(true);
    expect(Array.from(block.right.slice(0, 5)).every((v, i, arr) => v > 0 && (i === 0 || v < arr[i - 1]!))).toBe(true);
    expect(block.left[5]).toBeGreaterThan(baseLeft * 2);
    expect(block.left.slice(6).some((v) => Math.abs(v - baseLeft) > 0.01)).toBe(true);
    expect(hardware.generatedSamples).toBe(60);
    expect(hardware.hasPendingCommands()).toBe(false);
    expect(hardware.lastLeft).not.toBe(0);
  });

  it("проигрывает dac-sample с rate/loop/endSample и останавливает поток", () => {
    const data = new Uint8Array(16).fill(0xff);
    const dataBase64 = Buffer.from(data).toString("base64");
    const hardware = new GenesisAudioHardware({ sampleRate: 8000, renderAudio: true, captureAudio: true });
    hardware.schedule([
      ...dacCommands(0),
      { atSample: 0, kind: "dac-sample", dataBase64, rate: 8000, loop: true, endSample: 100 },
    ]);
    hardware.advanceCycles(100 * 7 * 53693175 / (8000 * 7)); // ~100 сэмплов
    // Проверяем на точном рендере блоков:
    hardware.reset();
    hardware.schedule([
      ...dacCommands(0),
      { atSample: 0, kind: "dac-sample", dataBase64, rate: 8000, loop: true, endSample: 50 },
    ]);
    const block = hardware.renderBlock(60);
    expect(peak(Int16Array.from(block.left, (v) => Math.round(v * 32768)))).toBeGreaterThan(0.1);
    expect(hardware.ym.summary().dacEnabled).toBe(false);

    const nonLoop = new GenesisAudioHardware({ sampleRate: 8000, renderAudio: true });
    nonLoop.schedule([
      ...dacCommands(0),
      { atSample: 0, kind: "dac-sample", dataBase64, rate: 8000, loop: false },
    ]);
    nonLoop.renderBlock(20);
    expect(nonLoop.ym.summary().dacEnabled).toBe(false);

    const stopped = new GenesisAudioHardware({ sampleRate: 8000, renderAudio: true });
    stopped.schedule([
      ...dacCommands(0),
      { atSample: 0, kind: "dac-sample", dataBase64, rate: 8000, loop: true },
      { atSample: 5, kind: "dac-stop" },
    ]);
    stopped.renderBlock(10);
    expect(stopped.ym.summary().dacEnabled).toBe(false);
  });

  it("поддерживает ym-address/ym-data, моно-выход и валидацию команд", () => {
    const hardware = new GenesisAudioHardware({ sampleRate: 8000, renderAudio: true });
    hardware.schedule([
      { atSample: 0, kind: "ym-address", port: 0, value: 0x2b },
      { atSample: 0, kind: "ym-data", port: 0, value: 0x80 },
      { atSample: 0, kind: "ym-address", port: 0, value: 0x2a },
      { atSample: 0, kind: "ym-data", port: 0, value: 0xff },
      { atSample: 0, kind: "ym-write", port: 1, address: 0xb6, value: 0xc0 },
    ]);
    hardware.renderSample();
    expect(hardware.ym.summary().dacEnabled).toBe(true);
    expect(hardware.ym.summary().dacValue).toBe(0xff);
    const monoLeft = new Float32Array(4);
    const monoRight = new Float32Array(4);
    hardware.renderBlockInto(monoLeft, monoRight, 4);
    expect(monoLeft.every((v) => Number.isFinite(v))).toBe(true);

    expect(() => hardware.schedule("bad" as unknown as AudioCommand[])).toThrow(/array/);
    expect(() => hardware.schedule([null as unknown as AudioCommand])).toThrow(/audio command #0/);
    expect(() => hardware.schedule([{ atSample: -1, kind: "psg", value: 0 }])).toThrow(/atSample/);
    expect(() => hardware.schedule([{ atSample: 0.5, kind: "psg", value: 0 }])).toThrow(/atSample/);
    expect(() => hardware.schedule([{ atSample: 0, kind: "unknown", value: 0 } as unknown as AudioCommand])).toThrow(/kind/);
    expect(() => hardware.schedule([{ atSample: 0, kind: "psg", value: 256 }])).toThrow(/value/);
    expect(() => hardware.schedule([{ atSample: 0, kind: "ym-write", port: 2, address: 0, value: 0 }])).toThrow(/port/);
    expect(() => hardware.schedule([{ atSample: 0, kind: "dac-sample", dataBase64: "" }])).toThrow(/dataBase64/);
    expect(() => hardware.schedule([{ atSample: 0, kind: "dac-sample", dataBase64: "AA==", rate: 0 }])).toThrow(/rate/);
    expect(() =>
      hardware.schedule([{ atSample: 5, kind: "dac-sample", dataBase64: "AA==", loop: "yes" as unknown as boolean }]),
    ).toThrow(/loop/);
    expect(() =>
      hardware.schedule([{ atSample: 5, kind: "dac-sample", dataBase64: "AA==", endSample: 4 }]),
    ).toThrow(/endSample/);
    expect(() => hardware.renderBlock(-1)).toThrow(/count/);
    expect(() => hardware.renderBlockInto(new Float32Array(2), new Float32Array(2), 3)).toThrow(/count/);
    hardware.clearCommands();
    expect(hardware.pendingCommands).toBe(0);
    hardware.schedule(psgToneCommands(999));
    expect(hardware.pendingCommands).toBe(4);
    hardware.clearCommands();
    expect(hardware.hasPendingCommands()).toBe(false);

    // schedule() атомарен: ошибка в середине пакета не оставляет применённых команд.
    const atomic = new GenesisAudioHardware({ sampleRate: 8000, renderAudio: true });
    atomic.schedule(psgToneCommands(10).slice(0, 2));
    expect(atomic.pendingCommands).toBe(2);
    expect(() =>
      atomic.schedule([
        ...psgToneCommands(5),
        { atSample: 20, kind: "psg", value: 256 },
      ]),
    ).toThrow(/audio command #4/);
    expect(atomic.pendingCommands).toBe(2);
    atomic.renderBlock(10);
    expect(atomic.pendingCommands).toBe(2);
    atomic.renderBlock(1);
    expect(atomic.pendingCommands).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// AudioWorklet: исходник, симуляция и паритет с прямым железом
// ---------------------------------------------------------------------------

describe("Этап 12.2: AudioWorklet (YM2612 + PSG + DAC, запись PCM)", () => {
  it("генерирует самодостаточный детерминированный модуль процессора", () => {
    const source = createGenesisAudioWorkletSource();
    expect(source).toBe(createGenesisAudioWorkletSource(GENESIS_AUDIO_WORKLET_PROCESSOR));
    expect(source).toContain("registerProcessor");
    expect(source).toContain(GENESIS_AUDIO_WORKLET_PROCESSOR);
    expect(source).toContain("GenesisAudioProcessor");
    expect(source).toContain("dac-sample");
    expect(source).not.toMatch(/\bimport\s|\brequire\s*\(|from\s+["']/);
    expect(source).toContain("createGenesisAudioCore");
    expect(source).not.toMatch(/node:|process\.env|\bfs\./);
    expect(createGenesisAudioWorkletSource("custom-processor")).toContain("custom-processor");
    expect(() => createGenesisAudioWorkletSource("")).toThrow(/processorName/);
  });

  it("в симуляции AudioWorklet рендерит блоки и возвращает PCM по capture", () => {
    const harness = genesisAudioWorklet(8000, {
      processorOptions: { sampleRate: 8000, captureAudio: true, captureInitialCapacity: 4 },
    });
    const processor = harness.create();
    processor.port.onmessage({
      data: { type: "schedule", id: 1, commands: psgToneCommands(5) },
    });
    expect(harness.messages).toContainEqual({ type: "scheduled", id: 1, pending: 4 });

    const blocks = [128, 128, 64];
    const left = new Float32Array(320);
    const right = new Float32Array(320);
    let offset = 0;
    for (const size of blocks) {
      const outL = new Float32Array(size);
      const outR = new Float32Array(size);
      const keepAlive = processor.process([], [[outL, outR]]);
      expect(keepAlive).toBe(true);
      left.set(outL, offset);
      right.set(outR, offset);
      offset += size;
    }
    expect(left.slice(10).some((v) => Math.abs(v) > 0.005)).toBe(true);
    // Этап 12.6: baseline — DC ladder YM2612 после HP (не нули), до команды PSG на 5-м сэмпле затухает.
    expect(left.slice(0, 4).every((v, i, arr) => v > 0 && (i === 0 || v < arr[i - 1]!))).toBe(true);
    expect(right.every((v) => Number.isFinite(v))).toBe(true);

    processor.port.onmessage({ data: { type: "capture", id: 9 } });
    const captureMessage = harness.messages.find((m) => m.type === "capture" && m.id === 9) as {
      type: string;
      id: number;
      sampleRate: number;
      channels: number;
      frames: number;
      bytes: number;
      pcm: ArrayBuffer;
    };
    expect(captureMessage).toBeDefined();
    expect(captureMessage.sampleRate).toBe(8000);
    expect(captureMessage.channels).toBe(2);
    expect(captureMessage.frames).toBe(320);
    expect(captureMessage.bytes).toBe(320 * 4);
    expect(harness.transfers[harness.messages.indexOf(captureMessage)]).toHaveLength(1);

    // Тот же вход у эталонного железа даёт идентичный PCM.
    const reference = new GenesisAudioHardware({
      sampleRate: 8000,
      renderAudio: true,
      captureAudio: true,
    });
    reference.schedule(psgToneCommands(5));
    reference.renderBlock(320);
    const pcm = new Int16Array(captureMessage.pcm);
    expect(Array.from(pcm)).toEqual(Array.from(reference.getCapturedPcm()));
    const floats = Array.from(left, (v) => Math.round(v * 32768));
    expect(floats.map((v) => Math.max(-32768, Math.min(32767, v)))).toEqual(
      Array.from({ length: 320 }, (_, i) => pcm[i * 2]),
    );

    // Worklet игнорирует processorOptions.sampleRate и синтезирует на частоте
    // собственного AudioWorkletGlobalScope (sampleRate), как в браузере.
    const mismatch = genesisAudioWorklet(48000, {
      processorOptions: { sampleRate: 8000, captureAudio: true },
    });
    const mismatchProcessor = mismatch.create();
    const monoL = new Float32Array(4);
    const monoR = new Float32Array(4);
    mismatchProcessor.process([], [[monoL, monoR]]);
    mismatchProcessor.port.onmessage({ data: { type: "capture", id: 3 } });
    const mismatchCapture = mismatch.messages.find((m) => m.type === "capture" && m.id === 3) as {
      sampleRate: number;
      frames: number;
    };
    expect(mismatchCapture.sampleRate).toBe(48000);
    expect(mismatchCapture.frames).toBe(4);
  });

  it("применяет команды на границе блоков, сбрасывает и очищает захват", () => {
    const harness = genesisAudioWorklet(8000, {
      processorOptions: { sampleRate: 8000, captureAudio: true },
    });
    const processor = harness.create();
    processor.port.onmessage({
      data: { type: "schedule", id: 10, commands: psgToneCommands(130) },
    });
    const outL1 = new Float32Array(128);
    const outR1 = new Float32Array(128);
    processor.process([], [[outL1, outR1]]);
    // До команды PSG (atSample=130) блок — только DC ladder baseline (спад HP).
    expect(outL1.every((v, i) => v > 0 && (i === 0 || v <= outL1[i - 1]!))).toBe(true);
    expect(outL1[0]).toBeGreaterThan(0.02);
    const outL2 = new Float32Array(128);
    const outR2 = new Float32Array(128);
    processor.process([], [[outL2, outR2]]);
    expect(outL2.slice(0, 2).every((v) => v > 0 && v <= outL1[outL1.length - 1]!)).toBe(true);
    expect(outL2.slice(3).some((v) => Math.abs(v) > 0.01)).toBe(true);
    expect(harness.messages).toContainEqual({ type: "scheduled", id: 10, pending: 4 });

    processor.port.onmessage({ data: { type: "clear-capture", id: 11 } });
    expect(harness.messages).toContainEqual({ type: "capture-cleared", id: 11 });
    processor.port.onmessage({ data: { type: "capture", id: 12 } });
    const empty = harness.messages.find((m) => m.type === "capture" && m.id === 12) as {
      frames: number;
      pcm: ArrayBuffer;
    };
    expect(empty.frames).toBe(0);
    expect(empty.pcm.byteLength).toBe(0);

    processor.port.onmessage({ data: { type: "set-capture", id: 13, captureAudio: false } });
    expect(harness.messages).toContainEqual({ type: "capture-mode", id: 13, captureAudio: false });
    const before = harness.messages.length;
    processor.port.onmessage({ data: { type: "reset", id: 14, config: { captureAudio: true } } });
    expect(harness.messages.slice(before)).toContainEqual({ type: "reset", id: 14 });
    processor.port.onmessage({ data: { type: "capture", id: 15 } });
    const cleared = harness.messages.find((m) => m.type === "capture" && m.id === 15) as { frames: number };
    expect(cleared.frames).toBe(0);

    // Ошибки команд и неизвестные сообщения не роняют процессор.
    processor.port.onmessage({
      data: { type: "schedule", id: 16, commands: [{ atSample: -5, kind: "psg", value: 0 }] },
    });
    const error = harness.messages.find((m) => m.type === "error" && m.id === 16);
    expect(error).toBeDefined();
    expect(String((error as { message: string }).message)).toMatch(/atSample/);
    processor.port.onmessage({ data: { type: "bogus", id: 17 } });
    expect(harness.messages.some((m) => m.type === "error" && m.id === 17)).toBe(true);
    expect(processor.process([], [])).toBe(true);
  });

  it("attachGenesisAudioWorklet: модуль Blob, processorOptions, команды, capture и close", async () => {
    const originalAudioContext = (globalThis as Record<string, unknown>).AudioContext;
    const originalWorkletNode = (globalThis as Record<string, unknown>).AudioWorkletNode;
    const loadedUrls: string[] = [];
    const posted: Array<Record<string, unknown>> = [];
    const resumed: string[] = [];
    let closed = false;
    let nodeOptions: Record<string, unknown> | null = null;

    class FakeNode {
      port = {
        onmessage: null as ((event: { data: Record<string, unknown> }) => void) | null,
        postMessage: (message: Record<string, unknown>) => {
          posted.push(message);
          if (message.type === "capture") {
            const pcm = new Int16Array([100, -100, 200, -200]);
            this.port.onmessage?.({
              data: {
                type: "capture",
                id: message.id,
                sampleRate: 8000,
                channels: 2,
                frames: 2,
                bytes: 8,
                pcm: pcm.buffer,
              },
            });
          }
        },
      };
      connected = false;
      disconnected = false;
      constructor(_contextArg?: unknown, _nameArg?: unknown, options?: Record<string, unknown>) {
        nodeOptions = options ?? null;
      }
      connect(destination: unknown): void {
        void destination;
        this.connected = true;
      }
      disconnect(): void {
        this.disconnected = true;
      }
    }
    class FakeAudioContext {
      sampleRate = 8000;
      state = "suspended";
      destination = { name: "destination" };
      audioWorklet = {
        addModule: async (url: string) => {
          loadedUrls.push(url);
        },
      };
      async resume(): Promise<void> {
        resumed.push("resume");
        this.state = "running";
      }
      async close(): Promise<void> {
        closed = true;
        this.state = "closed";
      }
    }
    (globalThis as Record<string, unknown>).AudioContext = FakeAudioContext;
    (globalThis as Record<string, unknown>).AudioWorkletNode = FakeNode;
    try {
      const output = await attachGenesisAudioWorklet({
        sampleRate: 8000,
        cyclesPerFrame: 1000,
        captureAudio: true,
        captureInitialCapacity: 8,
        ymClockHz: 7670453,
      });
      expect(output.mode).toBe("worklet");
      expect(output.processorName).toBe(GENESIS_AUDIO_WORKLET_PROCESSOR);
      expect(loadedUrls).toHaveLength(1);
      expect(loadedUrls[0]).toMatch(/^blob:/);
      expect(nodeOptions).toMatchObject({
        numberOfInputs: 0,
        numberOfOutputs: 1,
        outputChannelCount: [2],
        processorOptions: {
          sampleRate: 8000,
          cyclesPerFrame: 1000,
          captureAudio: true,
          captureInitialCapacity: 8,
          ymClockHz: 7670453,
        },
      });
      expect((output.context as unknown as FakeAudioContext).sampleRate).toBe(8000);

      output.schedule(psgToneCommands(0));
      expect(posted[posted.length - 1]).toMatchObject({ type: "schedule" });
      expect((posted[posted.length - 1].commands as AudioCommand[]).length).toBe(4);
      output.reset({ captureAudio: false });
      expect(posted[posted.length - 1]).toEqual({
        type: "reset",
        config: { captureAudio: false },
      });
      output.setCaptureAudio(true);
      expect(posted[posted.length - 1]).toEqual({ type: "set-capture", captureAudio: true });
      output.clearCapture();
      expect(posted[posted.length - 1]).toEqual({ type: "clear-capture" });

      const captured = await output.capture();
      expect(captured.sampleRate).toBe(8000);
      expect(captured.channels).toBe(2);
      expect(captured.frames).toBe(2);
      expect(captured.bytes).toBe(8);
      expect(Array.from(captured.pcm)).toEqual([100, -100, 200, -200]);
      expect(captured.pcmBase64).toBe(pcmToBase64(new Int16Array([100, -100, 200, -200])));

      await output.resume();
      expect(resumed).toEqual(["resume"]);
      await output.close();
      expect(closed).toBe(true);

      // Внешний context по умолчанию не закрывается; keepContextOpen:false закрывает,
      // keepContextOpen:true не закрывает и собственный.
      const external1 = new FakeAudioContext();
      const outputExternal1 = await attachGenesisAudioWorklet({
        sampleRate: 8000,
        context: external1 as unknown as AudioContext,
      });
      await outputExternal1.close();
      expect(external1.state).toBe("suspended");
      const external2 = new FakeAudioContext();
      const outputExternal2 = await attachGenesisAudioWorklet({
        sampleRate: 8000,
        context: external2 as unknown as AudioContext,
        keepContextOpen: false,
      });
      await outputExternal2.close();
      expect(external2.state).toBe("closed");
      const ownKept = new FakeAudioContext();
      (globalThis as Record<string, unknown>).AudioContext = class extends FakeAudioContext {
        constructor() {
          super();
          void ownKept;
        }
      };
      const outputOwnKept = await attachGenesisAudioWorklet({ sampleRate: 8000, keepContextOpen: true });
      await outputOwnKept.close();
      expect(outputOwnKept.context.state).not.toBe("closed");

      // Фактическая частота берётся из AudioContext, а статический moduleUrl
      // позволяет работать под CSP `script-src 'self'` без Blob.
      const externalHighRate = new FakeAudioContext();
      externalHighRate.sampleRate = 48000;
      const outputStatic = await attachGenesisAudioWorklet({
        sampleRate: 8000,
        context: externalHighRate as unknown as AudioContext,
        moduleUrl: "/remake/testgame/genesis-audio-worklet.js",
      });
      expect(outputStatic.sampleRate).toBe(48000);
      expect(nodeOptions).toMatchObject({ processorOptions: { sampleRate: 48000 } });
      expect(loadedUrls[loadedUrls.length - 1]).toBe("/remake/testgame/genesis-audio-worklet.js");
      await outputStatic.close();
      expect(externalHighRate.state).toBe("suspended");
    } finally {
      if (originalAudioContext === undefined) delete (globalThis as Record<string, unknown>).AudioContext;
      else (globalThis as Record<string, unknown>).AudioContext = originalAudioContext;
      if (originalWorkletNode === undefined) delete (globalThis as Record<string, unknown>).AudioWorkletNode;
      else (globalThis as Record<string, unknown>).AudioWorkletNode = originalWorkletNode;
    }
  });

  it("attachGenesisAudioWorklet: ошибки окружения и rejected capture при close", async () => {
    const originalAudioContext = (globalThis as Record<string, unknown>).AudioContext;
    const originalWorkletNode = (globalThis as Record<string, unknown>).AudioWorkletNode;
    try {
      delete (globalThis as Record<string, unknown>).AudioContext;
      await expect(attachGenesisAudioWorklet()).rejects.toThrow(/AudioContext/);

      class NoWorkletContext {
        sampleRate = 44100;
        state = "running";
        destination = {};
        audioWorklet: { addModule: (url: string) => Promise<void> } | undefined = undefined;
        async close(): Promise<void> {
          this.state = "closed";
        }
      }
      (globalThis as Record<string, unknown>).AudioContext = NoWorkletContext;
      (globalThis as Record<string, unknown>).AudioWorkletNode = function FakeNode() {};
      await expect(attachGenesisAudioWorklet({ context: new NoWorkletContext() as unknown as AudioContext })).rejects.toThrow(
        /AudioWorklet/,
      );

      class SilentNode {
        port = {
          onmessage: null as ((event: { data: Record<string, unknown> }) => void) | null,
          postMessage: () => {},
        };
        connect(): void {}
        disconnect(): void {}
      }
      class WorkletContext extends NoWorkletContext {
        audioWorklet = { addModule: async () => {} };
      }
      (globalThis as Record<string, unknown>).AudioContext = WorkletContext;
      (globalThis as Record<string, unknown>).AudioWorkletNode = SilentNode;
      const output = await attachGenesisAudioWorklet();
      const pending = output.capture();
      await output.close();
      await expect(pending).rejects.toThrow(/closed/);

      // Сбой addModule: собственный контекст закрывается, Blob URL отзывается.
      let failedClosed = false;
      class FailModuleContext extends NoWorkletContext {
        constructor() {
          super();
          this.state = "suspended";
        }
        audioWorklet = {
          addModule: async (_url: string): Promise<void> => {
            throw new Error("module failed");
          },
        };
        override async close(): Promise<void> {
          failedClosed = true;
          this.state = "closed";
        }
      }
      (globalThis as Record<string, unknown>).AudioContext = FailModuleContext;
      await expect(attachGenesisAudioWorklet({ sampleRate: 8000 })).rejects.toThrow(/module failed/);
      expect(failedClosed).toBe(true);
      await expect(attachGenesisAudioWorklet({ moduleUrl: "" })).rejects.toThrow(/moduleUrl/);
    } finally {
      if (originalAudioContext === undefined) delete (globalThis as Record<string, unknown>).AudioContext;
      else (globalThis as Record<string, unknown>).AudioContext = originalAudioContext;
      if (originalWorkletNode === undefined) delete (globalThis as Record<string, unknown>).AudioWorkletNode;
      else (globalThis as Record<string, unknown>).AudioWorkletNode = originalWorkletNode;
    }
  });

  it("совпадает с прямым железом на HLE-музыке покадрово", () => {
    const bank = makeHleBank({
      patches: [
        { ...makeFmPatch(), index: 0 },
        makePsgPatch(1),
        makeDacPatch(2),
      ],
      dacSamples: [
        {
          index: 0,
          length: 16,
          dataBase64: Buffer.from(new Uint8Array(16).fill(0xee)).toString("base64"),
          rate: 8000,
          loop: true,
        },
      ],
      songs: [
        {
          id: "mainTheme",
          kind: "music",
          durationSeconds: 1,
          notes: [
            makeNote({ track: 0, startSeconds: 0, endSeconds: 0.3, pitch: 69, instrument: 0 }),
            makeNote({ track: 1, startSeconds: 0.05, endSeconds: 0.4, pitch: 69, instrument: 1 }),
            makeNote({ track: 2, startSeconds: 0.1, endSeconds: 0.35, pitch: 60, instrument: 2 }),
          ],
        },
      ],
    });
    const sampleRate = 8000;
    const driver = new HleZ80SoundDriver(bank, { sampleRate });
    expect(driver.playMusic("mainTheme")).toBe(true);
    const frames = 12;
    const commands = driver.scheduleFrames(frames);
    expect(commands.length).toBeGreaterThan(0);
    const totalFrames = frameStartSample(frames, sampleRate);
    const direct = renderCommandsWithHardware(commands, { sampleRate, frames });
    expect(direct.length).toBe(totalFrames * 2);
    expect(rms(direct)).toBeGreaterThan(0.005);

    const harness = genesisAudioWorklet(sampleRate, {
      processorOptions: { sampleRate, captureAudio: true, captureInitialCapacity: 1024 },
    });
    const processor = harness.create();
    processor.port.onmessage({ data: { type: "schedule", id: 1, commands } });
    let rendered = 0;
    const blockSize = 100;
    while (rendered < totalFrames) {
      const count = Math.min(blockSize, totalFrames - rendered);
      const outL = new Float32Array(count);
      const outR = new Float32Array(count);
      processor.process([], [[outL, outR]]);
      rendered += count;
    }
    processor.port.onmessage({ data: { type: "capture", id: 2 } });
    const captureMessage = harness.messages.find((m) => m.type === "capture" && m.id === 2) as {
      frames: number;
      pcm: ArrayBuffer;
    };
    expect(captureMessage.frames).toBe(totalFrames);
    expect(Array.from(new Int16Array(captureMessage.pcm))).toEqual(Array.from(direct));
  });
});

// ---------------------------------------------------------------------------
// HLE Z80-звуковой драйвер
// ---------------------------------------------------------------------------

describe("Этап 12.2: HLE Z-80 звуковой драйвер (SoundBank → регистры)", () => {
  it("FM-нота: патч и key-on/key-off в регистрах YM2612, тон ~440 Гц", () => {
    const bank = makeHleBank({
      patches: [makeFmPatch()],
      songs: [
        {
          id: "mainTheme",
          kind: "music",
          durationSeconds: 0.5,
          notes: [makeNote({ startSeconds: 0, endSeconds: 0.25, pitch: 69, instrument: 0 })],
        },
      ],
    });
    const driver = new HleZ80SoundDriver(bank, { sampleRate: 8000 });
    expect(driver.playMusic("mainTheme")).toBe(true);
    expect(driver.state()).toMatchObject({ musicSongId: "mainTheme", musicLoop: false });
    const commands = driver.scheduleFrames(30);
    const keyOn = commands.find((c) => c.kind === "ym-write" && c.address === 0x28 && c.value === 0xf0);
    expect(keyOn).toBeDefined();
    expect(keyOn!.atSample).toBe(0);
    const keyOffSample = frameStartSample(30, 8000) - 1;
    const keyOff = commands.find(
      (c) =>
        c.kind === "ym-write" &&
        c.address === 0x28 &&
        c.value === 0 &&
        c.atSample >= Math.floor(0.25 * 8000) - 1,
    );
    expect(keyOff).toBeDefined();
    expect(keyOff!.atSample).toBeLessThanOrEqual(keyOffSample);
    expect(commands.some((c) => c.kind === "ym-write" && c.address === 0xa0 && c.port === 0)).toBe(true);
    expect(commands.some((c) => c.kind === "ym-write" && c.address === 0xb4 && c.value === 0xc0)).toBe(true);
    const pcm = renderCommandsWithHardware(commands, { sampleRate: 8000, frames: 30 });
    expect(rms(pcm)).toBeGreaterThan(0.01);
    const crossings = zeroCrossings(pcm, 500, 1500);
    const frequency = crossings / 2 / ((1000) / 8000);
    expect(frequency).toBeGreaterThan(380);
    expect(frequency).toBeLessThan(500);
    expect(driver.state().activeFmVoices).toBe(0);

    const again = new HleZ80SoundDriver(bank, { sampleRate: 8000 });
    again.playMusic("mainTheme");
    const commandsAgain = again.scheduleFrames(30);
    expect(commandsAgain).toEqual(commands);
    const directAgain = renderCommandsWithHardware(commandsAgain, { sampleRate: 8000, frames: 30 });
    expect(pcmToBase64(directAgain)).toBe(pcmToBase64(pcm));
  });

  it("FM-полифония: 5 каналов, вытеснение самого старого голоса, TL по velocity", () => {
    const notes = Array.from({ length: 6 }, (_, i) =>
      makeNote({
        track: i,
        startSeconds: 0,
        endSeconds: 0.5,
        pitch: 60 + i,
        velocity: i === 0 ? 64 : 127,
        instrument: 0,
      }),
    );
    const bank = makeHleBank({
      patches: [makeFmPatch()],
      songs: [{ id: "chord", kind: "music", notes, durationSeconds: 0.5 }],
    });
    const driver = new HleZ80SoundDriver(bank, { sampleRate: 8000 });
    expect(driver.playSfx("chord")).toBe(true);
    const commands = driver.scheduleFrames(1);
    const keyOns = commands.filter(
      (c): c is Extract<AudioCommand, { kind: "ym-write" }> =>
        c.kind === "ym-write" && c.address === 0x28 && (c.value & 0xf0) === 0xf0,
    );
    expect(keyOns).toHaveLength(6);
    expect(new Set(keyOns.map((c) => c.value & 0x07)).size).toBe(5);
    const keyOffBeforeSteal = commands.filter(
      (c, index) => c.kind === "ym-write" && c.address === 0x28 && (c.value & 0xf0) === 0 && index > 0,
    );
    expect(keyOffBeforeSteal.length).toBeGreaterThanOrEqual(1);
    // velocity 64 даёт больший TL (тише), чем 127: ищем запись TL для канала 0.
    const tlWritesChannel0 = commands.filter(
      (c) => c.kind === "ym-write" && c.port === 0 && ((c.address & 0xf0) === 0x40) && (c.address & 0x03) === 0,
    );
    expect(tlWritesChannel0.length).toBeGreaterThan(0);
    expect(tlWritesChannel0[0].kind === "ym-write" && tlWritesChannel0[0].value).toBeGreaterThan(0);
  });

  it("PSG: тон и шум через SN76489, огибающая по кадрам и release", () => {
    const bank = makeHleBank({
      patches: [makePsgPatch(1, "tone"), makePsgPatch(2, "noise")],
      songs: [
        {
          id: "psgTune",
          kind: "music",
          durationSeconds: 0.5,
          notes: [
            makeNote({ track: 0, startSeconds: 0, endSeconds: 0.2, pitch: 69, instrument: 1 }),
            makeNote({ track: 1, startSeconds: 0.05, endSeconds: 0.3, pitch: 69, instrument: 2 }),
          ],
        },
      ],
    });
    const driver = new HleZ80SoundDriver(bank, { sampleRate: 8000 });
    expect(driver.playMusic("psgTune")).toBe(true);
    const commands = driver.scheduleFrames(12);
    const psgCommands = commands.filter((c) => c.kind === "psg");
    expect(psgCommands.length).toBeGreaterThan(6);
    // Тон 440 Гц: latch ch0 period low 0x0E и data 0x0F.
    expect(psgCommands.some((c) => c.kind === "psg" && c.value === 0x8e)).toBe(true);
    expect(psgCommands.some((c) => c.kind === "psg" && c.value === 0x0f)).toBe(true);
    // Шум control 0x04 (white): latch 0xE4.
    expect(psgCommands.some((c) => c.kind === "psg" && c.value === 0xe4)).toBe(true);
    // Громкость меняется по кадрам (attack -> hold -> release).
    const volumes = new Set(
      psgCommands
        .filter((c) => c.kind === "psg" && (c.value & 0x90) === 0x90)
        .map((c) => c.value & 0x0f),
    );
    expect(volumes.size).toBeGreaterThan(1);
    const pcm = renderCommandsWithHardware(commands, { sampleRate: 8000, frames: 12 });
    expect(peak(pcm)).toBeGreaterThan(0.002);
  });

  it("PSG: release затухает до volume 15 и освобождает голос", () => {
    const bank = makeHleBank({
      patches: [{ index: 1, kind: "psg", variant: "tone", params: [0, 0xff, 0, 0, 10, 0xff] }],
      songs: [
        {
          id: "release",
          kind: "music",
          durationSeconds: 0.5,
          notes: [makeNote({ track: 0, startSeconds: 0, endSeconds: 0.1, pitch: 69, instrument: 1 })],
        },
      ],
    });
    const driver = new HleZ80SoundDriver(bank, { sampleRate: 8000 });
    expect(driver.playMusic("release")).toBe(true);
    const commands = driver.scheduleFrames(10);
    const volumes = commands.filter(
      (c): c is Extract<AudioCommand, { kind: "psg" }> =>
        c.kind === "psg" && (c.value & 0xf0) === 0x90,
    );
    // Старт с тишины (volume 15), громкость 0 после attack и возврат к 15 при release.
    expect(volumes.some((c) => (c.value & 0x0f) === 15)).toBe(true);
    expect(volumes.some((c) => (c.value & 0x0f) === 0)).toBe(true);
    expect(volumes.filter((c) => (c.value & 0x0f) === 15).length).toBeGreaterThanOrEqual(2);
    expect(driver.state().activePsgVoices).toBe(0);
  });

  it("FM: канал переиспользуется сразу после key-off без release-резерва", () => {
    const bank = makeHleBank({
      patches: [makeFmPatch()],
      songs: [
        {
          id: "reuse",
          kind: "music",
          durationSeconds: 0.5,
          notes: [
            makeNote({ track: 0, startSeconds: 0, endSeconds: 0.1, pitch: 60, instrument: 0 }),
            makeNote({ track: 1, startSeconds: 0.1, endSeconds: 0.2, pitch: 64, instrument: 0 }),
          ],
        },
      ],
    });
    const driver = new HleZ80SoundDriver(bank, { sampleRate: 8000 });
    expect(driver.playMusic("reuse")).toBe(true);
    const commands = driver.scheduleFrames(12);
    const keyOns = commands.filter(
      (c): c is Extract<AudioCommand, { kind: "ym-write" }> =>
        c.kind === "ym-write" && c.address === 0x28 && (c.value & 0xf0) === 0xf0,
    );
    expect(keyOns).toHaveLength(2);
    expect(keyOns[0].value & 0x07).toBe(0);
    expect(keyOns[1].value & 0x07).toBe(0);
    expect(keyOns[1].atSample).toBe(800);
    expect(
      commands.some(
        (c) =>
          c.kind === "ym-write" &&
          c.address === 0x28 &&
          c.value === 0 &&
          c.atSample === 800,
      ),
    ).toBe(true);
  });

  it("DAC: семпл по драйверной ноте, панорама канала 6 и остановка при stopMusic", () => {
    const data = new Uint8Array(32);
    for (let i = 0; i < data.length; i++) data[i] = Math.round(128 + Math.sin((i / 32) * Math.PI * 2) * 100);
    const bank = makeHleBank({
      patches: [makeDacPatch(0)],
      dacSamples: [{ index: 0, length: data.length, dataBase64: Buffer.from(data).toString("base64"), rate: 8000, loop: true }],
      songs: [
        {
          id: "dacSfx",
          kind: "sfx",
          durationSeconds: 0.3,
          notes: [makeNote({ startSeconds: 0, endSeconds: 0.2, pitch: 60, instrument: 0 })],
        },
      ],
    });
    const driver = new HleZ80SoundDriver(bank, { sampleRate: 8000 });
    expect(driver.playSfx("dacSfx")).toBe(true);
    const commands = driver.scheduleFrames(6);
    const dacStart = commands.find((c) => c.kind === "dac-sample");
    expect(dacStart).toBeDefined();
    expect(dacStart!.kind === "dac-sample" && dacStart!.rate).toBe(8000);
    expect(dacStart!.kind === "dac-sample" && dacStart!.loop).toBe(true);
    expect(commands.some((c) => c.kind === "ym-write" && c.address === 0xb6 && c.value === 0xc0)).toBe(true);
    const pcm = renderCommandsWithHardware(commands, { sampleRate: 8000, frames: 6 });
    expect(peak(pcm)).toBeGreaterThan(0.02);

    const stopCommand = driver.scheduleFrame(6);
    // stopMusic до 7-го кадра: key-off/dac-stop попадут в начало следующего кадра.
    driver.stopSfx();
    const afterStop = driver.scheduleFrame(7);
    expect(afterStop.some((c) => c.kind === "dac-stop" && c.atSample === frameStartSample(7, 8000))).toBe(true);
    expect(stopCommand.length).toBe(0);
  });

  it("цикл музыки повторяет loop-регион и не играет интро заново", () => {
    const bank = makeHleBank({
      patches: [makeFmPatch()],
      songs: [
        {
          id: "looped",
          kind: "music",
          durationSeconds: 0.3,
          loop: true,
          loopStartSeconds: 0.1,
          loopEndSeconds: 0.2,
          notes: [
            makeNote({ track: 0, startSeconds: 0, endSeconds: 0.05, pitch: 60, instrument: 0 }),
            makeNote({ track: 1, startSeconds: 0.1, endSeconds: 0.15, pitch: 72, instrument: 0 }),
          ],
        },
      ],
    });
    const driver = new HleZ80SoundDriver(bank, { sampleRate: 8000 });
    expect(driver.playMusic("looped")).toBe(true);
    const commands = driver.scheduleFrames(60); // 1 секунда ≈ 3 цикла по 0.1 c
    const keyOns = commands.filter(
      (c) => c.kind === "ym-write" && c.address === 0x28 && (c.value & 0xf0) === 0xf0,
    );
    const introOn = keyOns.filter((c) => c.atSample === 0);
    expect(introOn).toHaveLength(1); // интро-нота только один раз
    expect(keyOns.length).toBeGreaterThanOrEqual(10); // ≥3 повторов loop-ноты
    const loopNotesAt = keyOns
      .map((c) => c.atSample)
      .filter((s) => s > 0)
      .slice(0, 3);
    // Повторы с шагом ~0.1 c = 800 сэмплов.
    expect(loopNotesAt[1] - loopNotesAt[0]).toBeGreaterThanOrEqual(795);
    expect(loopNotesAt[1] - loopNotesAt[0]).toBeLessThanOrEqual(805);
    const pcm = renderCommandsWithHardware(commands, { sampleRate: 8000, frames: 60 });
    expect(rms(pcm, 800, 900)).toBeGreaterThan(0.005);
  });

  it("музыка + SFX, maxSfx, смена/остановка и валидация планирования", () => {
    const bank = makeHleBank({
      patches: [makeFmPatch(), makePsgPatch(1)],
      songs: [
        {
          id: "music",
          kind: "music",
          durationSeconds: 1,
          notes: [makeNote({ track: 0, startSeconds: 0, endSeconds: 0.8, pitch: 60, instrument: 0 })],
        },
        {
          id: "sfxA",
          kind: "sfx",
          durationSeconds: 0.5,
          notes: [makeNote({ track: 0, startSeconds: 0, endSeconds: 0.3, pitch: 72, instrument: 0 })],
        },
        {
          id: "sfxB",
          kind: "sfx",
          durationSeconds: 0.5,
          notes: [makeNote({ track: 0, startSeconds: 0, endSeconds: 0.3, pitch: 64, instrument: 1 })],
        },
      ],
    });
    const driver = new HleZ80SoundDriver(bank, { sampleRate: 8000, maxSfx: 2 });
    expect(driver.playMusic("music")).toBe(true);
    expect(driver.playMusic("missing")).toBe(false);
    expect(driver.playSfx("sfxA")).toBe(true);
    expect(driver.playSfx("sfxB")).toBe(true);
    expect(driver.playSfx("sfxA")).toBe(true);
    expect(driver.state().sfxSongIds).toEqual(["sfxB", "sfxA"]);
    const firstFrame = driver.scheduleFrame(0);
    expect(firstFrame.length).toBeGreaterThan(0);
    expect(driver.state().activeFmVoices + driver.state().activePsgVoices).toBeGreaterThan(0);
    expect(() => driver.scheduleFrame(0)).toThrow(/sequentially/);
    expect(() => driver.scheduleFrame(5)).toThrow(/sequentially/);
    expect(() => driver.scheduleFrame(-1)).toThrow(/frame/);
    expect(() => driver.scheduleFrames(-1)).toThrow(/count/);
    expect(driver.state().nextFrame).toBe(1);

    driver.stopMusic();
    expect(driver.state().musicSongId).toBe(null);
    const afterStop = driver.scheduleFrame(1);
    expect(afterStop.some((c) => c.kind === "ym-write" && c.address === 0x28 && c.value === 0)).toBe(true);
    driver.stopSfx("sfxA");
    expect(driver.state().sfxSongIds).toEqual(["sfxB"]);
    driver.stopAll();
    expect(driver.state().sfxSongIds).toEqual([]);
    driver.reset();
    expect(driver.state().nextFrame).toBe(0);
    expect(driver.state().musicSongId).toBe(null);
    expect(() => new HleZ80SoundDriver(bank, { sampleRate: 0 })).toThrow(/sampleRate/);
    expect(() => new HleZ80SoundDriver(bank, { cyclesPerFrame: 0 })).toThrow(/cyclesPerFrame/);
    expect(() => new HleZ80SoundDriver(bank, { ymClockHz: 0 })).toThrow(/ymClockHz/);
    expect(() => new HleZ80SoundDriver(bank, { maxSfx: 0 })).toThrow(/maxSfx/);
  });

  it("FNUM/BLOCK: 440 Гц -> block 4 fnum ~1083, края диапазона зажаты", () => {
    const tone = hleYmFrequencyToFnumBlock(69);
    expect(tone.block).toBe(4);
    expect(tone.fnum).toBe(1083);
    for (const pitch of [0, 12, 60, 69, 96, 127]) {
      const value = hleYmFrequencyToFnumBlock(pitch);
      expect(value.block).toBeGreaterThanOrEqual(0);
      expect(value.block).toBeLessThanOrEqual(7);
      expect(value.fnum).toBeGreaterThanOrEqual(1);
      expect(value.fnum).toBeLessThanOrEqual(2047);
      expect(Number.isInteger(value.fnum)).toBe(true);
    }
    const fast = hleYmFrequencyToFnumBlock(69, 7670453 * 2);
    expect(fast.block).toBeLessThan(tone.block);
    expect(fast.fnum).toBe(tone.fnum);
  });
});

// ---------------------------------------------------------------------------
// Локальный Dune (skipIf без извлечённого пака)
// ---------------------------------------------------------------------------

const duneBankPath = path.join(process.cwd(), "workspace", "extracted", "dune", "sounds", "sound_bank.json");

describe.skipIf(!fs.existsSync(duneBankPath))("Этап 12.2: HLE-рендер локального Dune SoundBank", () => {
  it("планирует и детерминированно рендерит музыку в YM2612/PSG/DAC через AudioWorklet-паритет", () => {
    const bank = parseSoundBank(JSON.parse(fs.readFileSync(duneBankPath, "utf8")));
    const song = bank.songs.find((candidate) => candidate.kind === "music") ?? bank.songs[0];
    expect(song).toBeDefined();
    const driver = new HleZ80SoundDriver(bank, { sampleRate: 8000 });
    expect(driver.playMusic(song.id)).toBe(true);
    const commands = driver.scheduleFrames(12);
    expect(commands.length).toBeGreaterThan(0);
    const pcm = renderCommandsWithHardware(commands, { sampleRate: 8000, frames: 12 });
    expect(pcm.length).toBe(frameStartSample(12, 8000) * 2);
    const again = new HleZ80SoundDriver(bank, { sampleRate: 8000 });
    again.playMusic(song.id);
    const pcmAgain = renderCommandsWithHardware(again.scheduleFrames(12), { sampleRate: 8000, frames: 12 });
    expect(pcmToBase64(pcmAgain)).toBe(pcmToBase64(pcm));
  });
});
