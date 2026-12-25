// Этап 12.2: браузерное звуковое железо Genesis в Runtime (YM2612, SN76489,
// DAC + общий тракт с покадровой синхронизацией и записью PCM).
// Модели чипов и тракт описаны внутри самодостаточной фабрики
// `createGenesisAudioCore`, чтобы тот же исходный код исполнялся в AudioWorklet.
// Node-builtins не используются; Extractor реэкспортирует модули для эмулятора/HLE.

import {
  createGenesisAudioCore,
  type GenesisAudioHardwareChip,
  type Ym2612Chip,
  type Sn76489Chip,
} from "./genesis-audio-core.js";
import { bytesToBase64 } from "./vdp.js";

const core = createGenesisAudioCore();

export const Ym2612 = core.Ym2612;
export const Sn76489 = core.Sn76489;
export const GenesisAudioHardware = core.GenesisAudioHardware;

export type Ym2612 = Ym2612Chip;
export type Sn76489 = Sn76489Chip;
export type GenesisAudioHardware = GenesisAudioHardwareChip;

export type {
  Ym2612Options,
  Ym2612Summary,
  YmChannelState,
  YmOperatorState,
  Sn76489Channel,
  Sn76489Summary,
  GenesisAudioHardwareOptions,
  AudioHardwareSummary,
  AudioCommand,
  RenderedAudioBlock,
  Ym2612Chip,
  Sn76489Chip,
  GenesisAudioHardwareChip,
  GenesisAudioCore,
} from "./genesis-audio-core.js";

export const YM_NATIVE_SAMPLE_RATE = 53267;
export const YM_CHANNELS = 6;
export const YM_OPERATORS = 4;
export const PSG_CLOCK_HZ = 3579545;
export const PSG_CHANNELS = 4;

/** Тактовая частота M68k Genesis (53693175 / 7 Гц). */
export const GENESIS_M68K_CLOCK_HZ = 53693175 / 7;
export const GENESIS_DEFAULT_AUDIO_SAMPLE_RATE = 44100;
/** Этап 12.6: точные 3420 MCLK/строка * 262 / 7 = 128006 тактов M68k (как GPGX). */
export const GENESIS_DEFAULT_CYCLES_PER_FRAME = 128006;

/**
 * Номер первого PCM-сэмпла кадра `frame` (частота audioSampleRate, тактов
 * cyclesPerFrame на кадр) — точная рациональная формула, совпадающая с
 * аккумулятором `GenesisAudioHardware.advanceCycles/advanceFrame`.
 */
export function frameStartSample(
  frame: number,
  sampleRate = GENESIS_DEFAULT_AUDIO_SAMPLE_RATE,
  cyclesPerFrame = GENESIS_DEFAULT_CYCLES_PER_FRAME,
): number {
  if (!Number.isInteger(frame) || frame < 0) {
    throw new Error("frame must be a non-negative integer");
  }
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
    throw new Error("sampleRate must be a positive number");
  }
  if (!Number.isInteger(cyclesPerFrame) || cyclesPerFrame < 1) {
    throw new Error("cyclesPerFrame must be a positive integer");
  }
  return Math.floor((frame * cyclesPerFrame * sampleRate * 7) / 53693175);
}

/** Число PCM-сэмплов для `cycles` тактов M68k (та же формула, что у железа). */
export function samplesForCycles(
  cycles: number,
  sampleRate = GENESIS_DEFAULT_AUDIO_SAMPLE_RATE,
): number {
  if (!Number.isFinite(cycles) || cycles < 0) {
    throw new Error("cycles must be a non-negative number");
  }
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
    throw new Error("sampleRate must be a positive number");
  }
  return Math.floor((cycles * sampleRate * 7) / 53693175);
}

/** Interleaved Int16 stereo PCM → little-endian байты base64 (для тестов/отчётов). */
export function pcmToBase64(pcm: Int16Array): string {
  const bytes = new Uint8Array(pcm.length * 2);
  for (let i = 0; i < pcm.length; i++) {
    const sample = pcm[i] & 0xffff;
    bytes[i * 2] = sample & 0xff;
    bytes[i * 2 + 1] = (sample >> 8) & 0xff;
  }
  return bytesToBase64(bytes);
}

export interface CapturedPcm {
  sampleRate: number;
  channels: 2;
  frames: number;
  bytes: number;
  pcmBase64: string;
  pcm: Int16Array;
}

/** Снимок захваченного PCM в сериализуемом виде (base64 + Int16). */
export function buildCapturedPcm(sampleRate: number, pcm: Int16Array): CapturedPcm {
  const frames = Math.floor(pcm.length / 2);
  return {
    sampleRate,
    channels: 2,
    frames,
    bytes: frames * 4,
    pcmBase64: pcmToBase64(pcm),
    pcm,
  };
}
