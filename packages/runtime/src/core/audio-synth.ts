// Этап 7.4: детерминированный лёгкий синтезатор YM2612 (4-op FM) + SN76489 PSG + DAC.
// Модуль браузерно-безопасен (без Node-зависимостей) и используется:
//   - Node-рендером WAV (src/core/audio-extract.ts, renderSoundBankSongToWav);
//   - браузерным аудио-рантаймом (src/remake/audio-runtime.ts).
// Это не побитовая эмуляция YM2612/SN76489, а компактная детерминированная модель:
//   - YM2612: 8 алгоритмов, feedback, TL (0.75 дБ/ед.), 4-операторные огибающие в дБ-домене
//     (AR/D1R/D2R/D1L/RR, D1R=0/D2R=0 удерживают уровень, KS-масштабирование),
//     LFO (enable/rate), AMS/FMS, стерео-биты panFms; special mode/SSG-EG не моделируются;
//   - PSG: tone/noise SN76489 с 4-битным аттенюатором (2 дБ/шаг), огибающей из параметров
//     патча и последовательностями PSG-инструментов; 15-битный LFSR;
//   - DAC: 8-bit unsigned PCM с частотой из DacSample.rate (по умолчанию 22050 Гц).
// SongSynthesizer.render() возвращает сырой микс; мягкий лимитер применяется один раз
// на выходе renderAll()/AudioEngine.

import type {
  DacSample,
  FmOperator,
  FmPatch,
  PsgPatch,
  SoundBank,
  SoundBankNote,
  SoundBankPatchSet,
  SoundBankSong,
  SoundPatch,
} from "@ai-gen-reverser/contracts/sound-bank.js";
import { DEFAULT_DAC_SAMPLE_RATE } from "@ai-gen-reverser/contracts/sound-bank.js";

export const DEFAULT_SYNTH_SAMPLE_RATE = 44100;
export const PSG_CLOCK_HZ = 3579545;
const DEFAULT_LOOP_FADE_SECONDS = 0.005;

const SINE_SIZE = 4096;
const SINE_TABLE = (() => {
  const table = new Float32Array(SINE_SIZE);
  for (let i = 0; i < SINE_SIZE; i++) table[i] = Math.sin((2 * Math.PI * i) / SINE_SIZE);
  return table;
})();

function sine(phaseCycles: number): number {
  let p = phaseCycles - Math.floor(phaseCycles);
  if (p < 0) p += 1;
  const pos = p * SINE_SIZE;
  const i0 = Math.floor(pos) & (SINE_SIZE - 1);
  const i1 = (i0 + 1) & (SINE_SIZE - 1);
  const frac = pos - Math.floor(pos);
  return SINE_TABLE[i0] * (1 - frac) + SINE_TABLE[i1] * frac;
}

function decodeBase64(value: string): Uint8Array {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const clean = value.replace(/[^A-Za-z0-9+/=]/g, "");
  const padding = clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0;
  const out = new Uint8Array(Math.max(0, Math.floor((clean.length * 3) / 4) - padding));
  let buffer = 0;
  let bits = 0;
  let index = 0;
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (ch === "=") break;
    const val = alphabet.indexOf(ch);
    if (val < 0) continue;
    buffer = (buffer << 6) | val;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[index++] = (buffer >> bits) & 0xff;
    }
  }
  return out.subarray(0, index);
}

export function notePitchToFrequency(pitch: number): number {
  return 440 * Math.pow(2, (pitch - 69) / 12);
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/** Мягкий memoryless-лимитер: ниже 0.85 — почти линейный, выше — плавно насыщается к ±1. */
export function softLimitSample(value: number): number {
  const sign = value < 0 ? -1 : 1;
  const magnitude = Math.abs(value);
  if (magnitude <= 0.85) return value;
  return sign * (0.85 + 0.15 * Math.tanh((magnitude - 0.85) / 0.15));
}

/**
 * Громкость velocity (1..127, 127 — громко) → gain без насыщения на 64.
 * Оставлено как общая кривая громкости; GEMS-ноты FM используют точную
 * модель драйвера (затухание TL несущих, см. gemsCarrierTl).
 */
export function velocityGain(velocity: number): number {
  const v = clamp(velocity, 0, 127) / 127;
  return Math.pow(v, 1.5);
}

/**
 * Драйвер Dune GEMS (0x15D2) при key-on масштабирует TL несущих операторов:
 *   effectiveTl = tl + floor(2 * (127 - tl) * volume / 256),
 * где volume = clamp(global + channel, 0, 127) — это ЗАТУХАНИЕ (0 — громко,
 * 127 — почти тишина), а не громкость. В SoundBank velocity = 127 - volume.
 */
export function gemsCarrierTl(tl: number, velocity: number): number {
  const baseTl = clamp(tl, 0, 127);
  const attenuation = clamp(127 - clamp(velocity, 1, 127), 0, 127);
  return Math.min(127, baseTl + Math.floor((2 * (127 - baseTl) * attenuation) / 256));
}

/** Поправка detune (DT1) и множитель оператора. */
function operatorFrequency(pitch: number, dtMul: number, pitchModSemitones = 0): number {
  const dt = (dtMul >> 4) & 0x07;
  const mul = dtMul & 0x0f;
  const dtSigned = dt < 4 ? dt : dt - 8;
  const ratio = mul === 0 ? 0.5 : mul;
  return notePitchToFrequency(pitch + pitchModSemitones) * ratio * (1 + dtSigned * 0.002);
}

// ---------------------------------------------------------------------------
// YM2612 envelope generator (10-битный счётчик затухания, как в ymfm/OPN)
// ---------------------------------------------------------------------------

/** Частота клока EG YM2612: внутренние 53267 Гц / 3 (делитель OPN). */
const ENV_CLOCK_HZ = 53267 / 3;
/** Один шаг 10-битного затухания: 96 дБ / 1023 ≈ 0.09375 дБ (TL-шаг = 8 шагов). */
const ENV_UNIT_DB = 96 / 1024;
const EG_MAX_ATT = 0x3ff;

const ATTENUATION_INCREMENT_TABLE = [
  0x00000000, 0x00000000, 0x10101010, 0x10101010,
  0x10101010, 0x10101010, 0x11101110, 0x11101110,
  0x10101010, 0x10111010, 0x11101110, 0x11111110,
  0x10101010, 0x10111010, 0x11101110, 0x11111110,
  0x10101010, 0x10111010, 0x11101110, 0x11111110,
  0x10101010, 0x10111010, 0x11101110, 0x11111110,
  0x10101010, 0x10111010, 0x11101110, 0x11111110,
  0x10101010, 0x10111010, 0x11101110, 0x11111110,
  0x10101010, 0x10111010, 0x11101110, 0x11111110,
  0x10101010, 0x10111010, 0x11101110, 0x11111110,
  0x10101010, 0x10111010, 0x11101110, 0x11111110,
  0x10101010, 0x10111010, 0x11101110, 0x11111110,
  0x11111111, 0x21112111, 0x21212121, 0x22212221,
  0x22222222, 0x42224222, 0x42424242, 0x44424442,
  0x44444444, 0x84448444, 0x84848484, 0x88848884,
  0x88888888, 0x88888888, 0x88888888, 0x88888888,
];

function attenuationIncrement(rate: number, index: number): number {
  return (ATTENUATION_INCREMENT_TABLE[clamp(rate, 0, 63)] >>> (4 * index)) & 0x0f;
}

/**
 * Среднее время полного свинга 96 дБ для 6-битной EG-скорости (1..63)
 * по таблице инкрементов ymfm/OPN. rate=0 — без изменения (Infinity).
 */
export function egRateSecondsToFullSwing(rate: number): number {
  if (rate <= 0) return Infinity;
  const r = clamp(Math.round(rate), 0, 63);
  let sum = 0;
  for (let index = 0; index < 8; index++) sum += attenuationIncrement(r, index);
  const average = sum / 8;
  if (average <= 0) return Infinity;
  const shift = r >> 2;
  const gating = shift <= 11 ? Math.pow(2, 11 - shift) : 1;
  const perClock = average / gating;
  return 1024 / perClock / ENV_CLOCK_HZ;
}

function opKeycode(pitch: number): number {
  const note = pitch - 12; // driverNote: 0x30 = C4 (MIDI 60)
  const block = clamp(Math.floor(note / 12), 0, 7);
  const semitone = ((note % 12) + 12) % 12;
  // YM2612 FNUM-таблица драйвера (0x116A): 0x284 * 2^(s/12); keycode = block*4 + FNUM[10:8].
  const fnum = 0x284 * Math.pow(2, semitone / 12);
  const fnumHigh = clamp(Math.floor(fnum / 256), 0, 7);
  return clamp(block * 4 + fnumHigh, 0, 31);
}

/** 6-битная EG-скорость OPN: rawRate*2 + keycode>>(KS^3), как в ymfm. */
function effectiveEgRate(rawRate: number, ksrBits: number, ksrval: number): number {
  if (rawRate <= 0) return 0;
  return Math.min(63, rawRate * 2 + ksrval);
}

interface OperatorState {
  phase: number;
  prevOut: number;
  /** 10-битное затухание 0..0x3ff (0 = максимум, 0x3ff ≈ 96 дБ). */
  envAtten: number;
  stage: "attack" | "decay" | "sustain" | "release" | "off";
  dtMul: number;
  tl: number;
  arRate: number;
  d1rRate: number;
  d2rRate: number;
  rrRate: number;
  sustainUnits: number;
  envCounter: number;
  envClockPhase: number;
}

function makeOperator(patchOp: FmOperator, pitch: number): OperatorState {
  const ksAr = patchOp.ksAr;
  const ksrBits = (ksAr >> 6) & 0x03;
  const keycode = opKeycode(pitch);
  const ksrval = keycode >> (ksrBits ^ 3);
  const arReg = ksAr & 0x1f;
  const d1rReg = patchOp.amD1r & 0x1f;
  const d2rReg = patchOp.d2r & 0x1f;
  const d1l = (patchOp.d1lRr >> 4) & 0x0f;
  const rrReg = patchOp.d1lRr & 0x0f;
  const arRate = effectiveEgRate(arReg, ksrBits, ksrval);
  // D1L: 4 бита, но 15 трактуется как 31 (5 бит), затем <<5.
  let sustainLevel = d1l;
  sustainLevel |= (sustainLevel + 1) & 0x10;
  const sustainUnits = sustainLevel << 5;
  return {
    phase: 0,
    prevOut: 0,
    // При AR>=62 атака мгновенная (как EG_ATTACK_FULL в ymfm).
    envAtten: arReg > 0 && arRate >= 62 ? 0 : EG_MAX_ATT,
    stage: arReg > 0 ? "attack" : "off",
    dtMul: patchOp.dtMul,
    tl: patchOp.tl,
    arRate,
    d1rRate: effectiveEgRate(d1rReg, ksrBits, ksrval),
    d2rRate: effectiveEgRate(d2rReg, ksrBits, ksrval),
    rrRate: Math.min(63, rrReg * 4 + 2 + ksrval),
    sustainUnits,
    envCounter: 0,
    envClockPhase: 0,
  };
}

function clockEnvelope(op: OperatorState): void {
  if (op.stage === "off") return;
  op.envCounter = (op.envCounter + 1) >>> 0;
  // Переходы состояний до вычисления инкремента (как в ymfm clock_envelope).
  if (op.stage === "attack" && op.envAtten === 0) op.stage = "decay";
  if (op.stage === "decay" && op.envAtten >= op.sustainUnits) op.stage = "sustain";
  const rate =
    op.stage === "attack"
      ? op.arRate
      : op.stage === "decay"
        ? op.d1rRate
        : op.stage === "sustain"
          ? op.d2rRate
          : op.rrRate;
  if (rate <= 0) return;
  const rateShift = rate >> 2;
  const shifted = (op.envCounter << rateShift) >>> 0;
  if ((shifted & 0x7ff) !== 0) return;
  const relevantBits = (shifted >>> (rateShift <= 11 ? 11 : rateShift)) & 0x07;
  const increment = attenuationIncrement(rate, relevantBits);
  if (increment === 0) return;
  if (op.stage === "attack") {
    // rate >= 62 уже сброшен в 0 при key-on; иначе экспоненциальная атака.
    op.envAtten = Math.max(0, op.envAtten - ((((op.envAtten + 1) * increment) >> 4) >>> 0));
    if (op.envAtten === 0) op.stage = "decay";
  } else {
    op.envAtten = Math.min(EG_MAX_ATT, op.envAtten + increment);
    if (op.stage === "release" && op.envAtten >= EG_MAX_ATT) op.stage = "off";
  }
}

function advanceEnvelope(op: OperatorState, dt: number): void {
  if (op.stage === "off") return;
  op.envClockPhase += ENV_CLOCK_HZ * dt;
  // Защита от больших dt: не более 64 клоков за кадр.
  let guard = 0;
  while (op.envClockPhase >= 1 && guard++ < 64) {
    op.envClockPhase -= 1;
    clockEnvelope(op);
  }
  if (op.envClockPhase >= 1) op.envClockPhase = 0;
}

/** Худшее время релиза операторов (для расчёта момента удаления голоса). */
function maxReleaseSeconds(ops: OperatorState[]): number {
  let max = 0;
  for (const op of ops) {
    if (op.stage === "off") continue;
    const rate = op.rrRate > 0 ? op.rrRate : 1;
    const seconds = egRateSecondsToFullSwing(rate);
    if (Number.isFinite(seconds)) max = Math.max(max, seconds);
  }
  return max;
}

// ---------------------------------------------------------------------------
// Голоса
// ---------------------------------------------------------------------------

interface Voice {
  kind: "fm" | "psg" | "dac" | "silent";
  track: number;
  startSample: number;
  endSample: number;
  removeSample: number;
  gain: number;
  panLeft: number;
  panRight: number;
  pitch: number;
  released: boolean;
  /** Короткий fade-out при перекрытии ноты на том же логическом треке. */
  fadeOutRemaining?: number;
  fadeOutTotal?: number;
  // FM
  ops?: OperatorState[];
  algorithm?: number;
  feedback?: number;
  feedbackSample?: number;
  lfoEnabled?: boolean;
  lfoPhase?: number;
  lfoIncrement?: number;
  fms?: number;
  ams?: number;
  // PSG
  psgVariant?: "tone" | "noise";
  psgNoiseControl?: number;
  psgPhase?: number;
  psgLfsr?: number;
  psgNoisePhase?: number;
  psgNoiseOutput?: number;
  psgPhaseIncrement?: number;
  /**
   * 8-битная громкость драйвера (0x00..0xFF): старшая тетрада — аттенюатор
   * SN76489 0..15 (0 = громко, 15 = тихо), как в драйвере Dune (IY+4).
   */
  psgVolume?: number;
  /** Состояние PSG-огибающей драйвера: 1 attack, 2 fade-to-target, 3 hold, 4 release, 0 off. */
  psgEnvState?: 0 | 1 | 2 | 3 | 4;
  psgAttackStep?: number;
  psgDecayTarget?: number;
  psgDecayStep?: number;
  psgSustainLevel?: number;
  psgReleaseStep?: number;
  psgEnvelopePhase?: number;
  psgPitchOffset?: number;
  // DAC
  dacData?: Uint8Array;
  dacPos?: number;
  dacStep?: number;
  dacLoop?: boolean;
}

export interface SongSynthesizerOptions {
  sampleRate?: number;
  /** Добавить хвост после endSeconds (для релизов). По умолчанию 0 (длина = длительность песни). */
  tailSeconds?: number;
  /** Максимальная длительность рендера в секундах (защита). По умолчанию durationSeconds. */
  maxSeconds?: number;
}

export interface RenderedAudioChunk {
  left: Float32Array;
  right: Float32Array;
  done: boolean;
}

export interface RenderedPcm {
  sampleRate: number;
  channels: 2;
  durationSeconds: number;
  /** Interleaved stereo 16-bit signed PCM. */
  samples: Int16Array;
}

const FM_MASTER_GAIN = 0.7;
const PSG_MASTER_GAIN = 0.3;
const DAC_MASTER_GAIN = 0.9;

function lfoFrequencyHz(rateBits: number): number {
  // Приближённые частоты LFO YM2612 для кода 0..7.
  const table = [0.6, 1.2, 2.4, 4.8, 9.6, 19.2, 38.4, 76.8];
  return table[clamp(rateBits, 0, 7)];
}

function driverIncrementFromValue(value: number): number {
  return Math.max(1, Math.floor(((value + 0x28) * 436) / 256));
}

export class SongSynthesizer {
  readonly bank: SoundBank;
  readonly song: SoundBankSong;
  readonly patchSet: SoundBankPatchSet;
  readonly sampleRate: number;
  readonly totalSamples: number;
  readonly loopStartSample: number;
  readonly loopEndSample: number;
  private readonly durationSeconds: number;
  private readonly voices: Voice[] = [];
  private readonly sortedNotes: SoundBankNote[];
  private noteCursor = 0;
  private sampleIndex = 0;
  private readonly dacByIndex = new Map<number, DacSample>();
  private readonly decodedDac = new Map<number, Uint8Array>();
  private readonly patchesByIndex = new Map<number, SoundPatch>();
  private readonly fadeSamples: number;
  private fadeInRemaining = 0;
  private readonly loopCrossfadeSamples: number;

  constructor(bank: SoundBank, songId: string, options: SongSynthesizerOptions = {}) {
    this.bank = bank;
    const song = bank.songs.find((candidate) => candidate.id === songId);
    if (!song) throw new Error(`Song '${songId}' not found in sound bank '${bank.game}'`);
    const patchSet = bank.patchSets.find((candidate) => candidate.id === song.patchSet);
    if (!patchSet) throw new Error(`Patch set '${song.patchSet}' not found in sound bank '${bank.game}'`);
    this.song = song;
    this.patchSet = patchSet;
    this.sampleRate = Math.max(4000, Math.round(options.sampleRate ?? DEFAULT_SYNTH_SAMPLE_RATE));
    const tail = Math.max(0, options.tailSeconds ?? 0);
    const maxSeconds = options.maxSeconds ?? 3600;
    this.durationSeconds = Math.min(
      Math.max(0.05, song.durationSeconds + tail),
      Math.max(0.05, maxSeconds),
    );
    this.totalSamples = Math.ceil(this.durationSeconds * this.sampleRate);
    this.sortedNotes = [...song.notes].sort(
      (a, b) => a.startSeconds - b.startSeconds || a.track - b.track || a.pitch - b.pitch,
    );
    this.loopCrossfadeSamples = Math.max(1, Math.round(this.sampleRate * DEFAULT_LOOP_FADE_SECONDS));
    this.fadeSamples = this.loopCrossfadeSamples;
    const hasLoop =
      song.loop &&
      song.loopStartSeconds !== undefined &&
      song.loopEndSeconds !== undefined &&
      song.loopEndSeconds > song.loopStartSeconds;
    const rawLoopStart = hasLoop ? Math.max(0, Math.round(song.loopStartSeconds! * this.sampleRate)) : 0;
    const rawLoopEnd = hasLoop
      ? Math.min(this.totalSamples, Math.round(song.loopEndSeconds! * this.sampleRate))
      : this.totalSamples;
    this.loopStartSample = Math.min(rawLoopStart, Math.max(0, this.totalSamples - 1));
    this.loopEndSample = Math.max(this.loopStartSample + 1, rawLoopEnd);

    for (const patch of patchSet.patches) this.patchesByIndex.set(patch.index, patch);
    for (const sample of patchSet.dacSamples ?? []) {
      this.dacByIndex.set(sample.index, sample);
    }
  }

  /** Текущая позиция рендера в сэмплах (для тестов/диагностики). */
  get positionSample(): number {
    return this.sampleIndex;
  }

  /** Сбрасывает позицию рендера к началу. */
  reset(): void {
    this.voices.length = 0;
    this.noteCursor = 0;
    this.sampleIndex = 0;
    this.fadeInRemaining = 0;
  }

  /** Сбрасывает рендер в начало найденного loop-региона (или к началу песни). */
  resetToLoop(): void {
    if (this.loopStartSample <= 0) {
      this.reset();
      return;
    }
    this.voices.length = 0;
    this.sampleIndex = this.loopStartSample;
    const targetSeconds = this.loopStartSample / this.sampleRate;
    let cursor = 0;
    while (cursor < this.sortedNotes.length && this.sortedNotes[cursor].startSeconds < targetSeconds - 1e-6) {
      cursor++;
    }
    this.noteCursor = cursor;
    this.fadeInRemaining = this.fadeSamples;
  }

  private decodeDacSample(sample: DacSample): Uint8Array {
    let data = this.decodedDac.get(sample.index);
    if (!data) {
      data = decodeBase64(sample.dataBase64);
      this.decodedDac.set(sample.index, data);
    }
    return data;
  }

  /** Рендерит следующий блок в Float32 L/R (сырой микс без лимитера). */
  render(count: number): RenderedAudioChunk {
    const n = Math.max(0, Math.floor(count));
    const left = new Float32Array(n);
    const right = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      if (this.sampleIndex >= this.totalSamples) {
        return { left: left.subarray(0, i), right: right.subarray(0, i), done: true };
      }
      const time = this.sampleIndex / this.sampleRate;
      while (this.noteCursor < this.sortedNotes.length && this.sortedNotes[this.noteCursor].startSeconds <= time) {
        this.startNote(this.sortedNotes[this.noteCursor], this.sampleIndex);
        this.noteCursor++;
      }
      let mixL = 0;
      let mixR = 0;
      for (const voice of this.voices) {
        let sample = this.renderVoice(voice, time);
        if (voice.fadeOutRemaining !== undefined && voice.fadeOutTotal) {
          sample *= voice.fadeOutRemaining / voice.fadeOutTotal;
          voice.fadeOutRemaining -= 1;
        }
        mixL += sample * voice.panLeft;
        mixR += sample * voice.panRight;
      }
      // Микрофейд на границе конца песни/цикла, чтобы не было щелчка.
      const remainingToEnd = this.totalSamples - this.sampleIndex;
      if (remainingToEnd <= this.fadeSamples) {
        const fade = Math.max(0, remainingToEnd - 1) / this.fadeSamples;
        mixL *= fade;
        mixR *= fade;
      }
      if (this.fadeInRemaining > 0) {
        const fade = 1 - this.fadeInRemaining / this.fadeSamples;
        mixL *= fade;
        mixR *= fade;
        this.fadeInRemaining -= 1;
      }
      left[i] = mixL;
      right[i] = mixR;
      this.cleanupVoices(time);
      this.sampleIndex++;
    }
    return { left, right, done: this.sampleIndex >= this.totalSamples };
  }

  /** Рендерит весь трек в interleaved Int16 stereo PCM (с одним мягким лимитером). */
  renderAll(): RenderedPcm {
    this.reset();
    const left = new Float32Array(this.totalSamples);
    const right = new Float32Array(this.totalSamples);
    let offset = 0;
    while (offset < this.totalSamples) {
      const chunk = this.render(Math.min(4096, this.totalSamples - offset));
      if (chunk.left.length === 0) break;
      left.set(chunk.left, offset);
      right.set(chunk.right, offset);
      offset += chunk.left.length;
      if (chunk.done) break;
    }
    const samples = new Int16Array(this.totalSamples * 2);
    for (let i = 0; i < this.totalSamples; i++) {
      samples[i * 2] = Math.round(clamp(softLimitSample(left[i]), -1, 1) * 32767);
      samples[i * 2 + 1] = Math.round(clamp(softLimitSample(right[i]), -1, 1) * 32767);
    }
    return {
      sampleRate: this.sampleRate,
      channels: 2,
      durationSeconds: this.totalSamples / this.sampleRate,
      samples,
    };
  }

  /** Гасит голоса того же логического трека (GEMS-трек монодорожечный: новая нота перекрывает старую). */
  private stealTrackVoices(track: number, startSample: number): void {
    const stealSamples = Math.max(1, Math.round(this.sampleRate * 0.006));
    for (const voice of this.voices) {
      if (voice.track !== track) continue;
      if (voice.fadeOutRemaining !== undefined) continue;
      voice.fadeOutTotal = stealSamples;
      voice.fadeOutRemaining = stealSamples;
      voice.released = true;
      voice.removeSample = Math.min(voice.removeSample, startSample + stealSamples);
      if (voice.kind === "fm" && voice.ops) {
        for (const op of voice.ops) {
          if (op.stage !== "off") op.stage = "release";
        }
      }
    }
  }

  private startNote(note: SoundBankNote, startSample: number): void {
    const endSample = Math.max(startSample + 1, Math.ceil(note.endSeconds * this.sampleRate));
    const pan = clamp((note.pan ?? 0x40) / 127, 0, 1);
    const panLeft = Math.cos((pan * Math.PI) / 2);
    const panRight = Math.sin((pan * Math.PI) / 2);
    const patch = note.instrument !== null && note.instrument !== undefined
      ? this.patchesByIndex.get(note.instrument)
      : undefined;
    this.stealTrackVoices(note.track, startSample);
    if (!patch) {
      this.voices.push({
        kind: "silent",
        track: note.track,
        startSample,
        endSample,
        removeSample: endSample,
        gain: 1,
        panLeft,
        panRight,
        pitch: note.pitch,
        released: false,
      });
      return;
    }
    if (patch.kind === "fm") {
      this.startFmNote(note, patch, startSample, endSample, panLeft, panRight);
      return;
    }
    if (patch.kind === "dac") {
      this.startDacNote(note, startSample, endSample, panLeft, panRight);
      return;
    }
    this.startPsgNote(note, patch, startSample, endSample, panLeft, panRight);
  }

  private startFmNote(
    note: SoundBankNote,
    patch: FmPatch,
    startSample: number,
    endSample: number,
    panLeft: number,
    panRight: number,
  ): void {
    const ops = patch.operators.map((op) => makeOperator(op, note.pitch));
    const algorithm = patch.feedbackAlgorithm & 0x07;
    // Громкость в GEMS — затухание TL несущих; применяем точно как драйвер (0x15D2).
    for (let i = 0; i < 4; i++) {
      if (this.isCarrier(algorithm, i)) {
        ops[i].tl = gemsCarrierTl(ops[i].tl, note.velocity);
      }
    }
    const leftEnabled = (patch.panFms & 0x80) !== 0;
    const rightEnabled = (patch.panFms & 0x40) !== 0;
    const ams = (patch.panFms >> 4) & 0x03;
    const fms = patch.panFms & 0x07;
    const lfoEnabled = (patch.lfo & 0x08) !== 0;
    const lfoRate = lfoFrequencyHz(patch.lfo & 0x07);
    const releaseTail = Math.min(15, maxReleaseSeconds(ops));
    const removeSample = endSample + Math.ceil((releaseTail + 0.05) * this.sampleRate);
    this.voices.push({
      kind: "fm",
      track: note.track,
      startSample,
      endSample,
      removeSample,
      gain: FM_MASTER_GAIN,
      panLeft: panLeft * (leftEnabled ? 1 : 0),
      panRight: panRight * (rightEnabled ? 1 : 0),
      pitch: note.pitch,
      released: false,
      ops,
      algorithm,
      feedback: (patch.feedbackAlgorithm >> 3) & 0x07,
      feedbackSample: 0,
      lfoEnabled,
      lfoPhase: 0,
      lfoIncrement: (lfoRate / this.sampleRate) * Math.PI * 2,
      fms,
      ams,
    });
  }

  private startDacNote(
    note: SoundBankNote,
    startSample: number,
    endSample: number,
    panLeft: number,
    panRight: number,
  ): void {
    const driverNote = note.pitch - 12;
    const sampleIndex = ((driverNote - 0x30) % 96 + 96) % 96;
    const sample = this.dacByIndex.get(sampleIndex);
    const data = sample ? this.decodeDacSample(sample) : undefined;
    if (!sample || !data || data.length === 0) {
      // Нет сэмпла: не пропускаем ноту молча в учёте трека (warning формируется при сборке банка).
      this.voices.push({
        kind: "silent",
        track: note.track,
        startSample,
        endSample,
        removeSample: endSample,
        gain: 1,
        panLeft,
        panRight,
        pitch: note.pitch,
        released: false,
      });
      return;
    }
    const sampleRate = sample.rate && sample.rate > 0 ? sample.rate : DEFAULT_DAC_SAMPLE_RATE;
    const step = sampleRate / this.sampleRate;
    const durationSamples = Math.ceil(data.length / step);
    const loop = sample.loop === true;
    const removeSample = loop
      ? Math.max(endSample + Math.ceil(0.05 * this.sampleRate), startSample + durationSamples)
      : startSample + durationSamples;
    this.voices.push({
      kind: "dac",
      track: note.track,
      startSample,
      endSample,
      removeSample,
      // Драйвер копирует PCM в DAC без масштабирования громкостью канала.
      gain: DAC_MASTER_GAIN,
      panLeft,
      panRight,
      pitch: note.pitch,
      released: false,
      dacData: data,
      dacPos: 0,
      dacStep: step,
      dacLoop: loop,
    });
  }

  private startPsgNote(
    note: SoundBankNote,
    patch: PsgPatch,
    startSample: number,
    endSample: number,
    panLeft: number,
    panRight: number,
  ): void {
    const params = patch.params;
    const variant = patch.variant;
    // Раскладка параметров PSG-патча Dune (драйвер 0x12C6, IX = patch+1):
    //   params[1] -> шаг атаки (0xFF — мгновенно к params[3]<<4),
    //   params[2] -> цель второй стадии (<<4), params[3] -> уровень после атаки (<<4),
    //   params[4] -> шаг второй стадии, params[5] -> шаг release.
    const attackStep = clamp(params[1] ?? 0xff, 0, 255);
    const decayTarget = clamp(params[2] ?? 0x0f, 0, 15) << 4;
    const sustainLevel = clamp(params[3] ?? 0x07, 0, 15) << 4;
    const decayStep = clamp(params[4] ?? 0x05, 0, 255);
    const releaseStep = clamp(params[5] ?? 0x05, 0, 255);
    const releaseTicks = releaseStep > 0 ? Math.ceil(256 / releaseStep) : 0;
    const removeSample = endSample + Math.ceil((releaseTicks / 60 + 0.05) * this.sampleRate);
    const psgIncrement = notePitchToFrequency(note.pitch) / this.sampleRate;
    this.voices.push({
      kind: "psg",
      track: note.track,
      startSample,
      endSample,
      removeSample,
      // PSG-громкость задаётся патчем/огибающей, а не CVOL/глобальной громкостью GEMS.
      gain: PSG_MASTER_GAIN,
      panLeft,
      panRight,
      pitch: note.pitch,
      released: false,
      psgVariant: variant,
      psgNoiseControl: variant === "noise" ? (params[0] ?? 0) & 0x07 : 0,
      psgPhase: 0,
      psgPhaseIncrement: psgIncrement,
      psgLfsr: 0x7fff,
      psgNoisePhase: 0,
      psgNoiseOutput: 0.5,
      // На key-on драйвер выставляет 0xFF (тишина) и запускает attack.
      psgVolume: 0xff,
      psgEnvState: 1,
      psgAttackStep: attackStep,
      psgDecayTarget: decayTarget,
      psgDecayStep: decayStep,
      psgSustainLevel: sustainLevel,
      psgReleaseStep: releaseStep,
      psgEnvelopePhase: 0,
      psgPitchOffset: 0,
    });
  }

  private renderVoice(voice: Voice, time: number): number {
    if (voice.startSample > this.sampleIndex) return 0;
    if (!voice.released && this.sampleIndex >= voice.endSample) {
      if (voice.kind === "psg" && (voice.psgEnvState ?? 0) !== 0) {
        // Драйвер (0x00A7) переводит голос в release (state 4).
        voice.psgEnvState = 4;
      }
      voice.released = true;
      if (voice.kind === "fm" && voice.ops) {
        for (const op of voice.ops) {
          if (op.stage !== "off" && op.stage !== "release") op.stage = "release";
        }
      }
      if (voice.kind === "silent") return 0;
    }
    void time;
    switch (voice.kind) {
      case "fm":
        return this.renderFm(voice);
      case "psg":
        return this.renderPsg(voice);
      case "dac":
        return this.renderDac(voice);
      default:
        return 0;
    }
  }

  private renderFm(voice: Voice): number {
    const ops = voice.ops;
    if (!ops) return 0;
    const dt = 1 / this.sampleRate;
    const prev: number[] = [ops[0].prevOut, ops[1].prevOut, ops[2].prevOut, ops[3].prevOut];
    const mod: number[] = [0, 0, 0, 0];
    const fb = voice.feedback ?? 0;
    // YM2612 feedback: затухание выхода оператора 1 и масштаб обратной связи.
    mod[0] = fb > 0 ? (voice.feedbackSample ?? 0) * fb * 0.05 : 0;
    const alg = voice.algorithm ?? 0;
    switch (alg) {
      case 0:
        mod[1] = prev[0];
        mod[2] = prev[1];
        mod[3] = prev[2];
        break;
      case 1:
        mod[2] = prev[0] + prev[1];
        mod[3] = prev[2];
        break;
      case 2:
        mod[2] = prev[1];
        mod[3] = prev[0] + prev[2];
        break;
      case 3:
        mod[1] = prev[0];
        mod[3] = prev[1] + prev[2];
        break;
      case 4:
        mod[1] = prev[0];
        mod[3] = prev[2];
        break;
      case 5:
        mod[1] = prev[0];
        mod[2] = prev[0];
        mod[3] = prev[0];
        break;
      case 6:
        // YM2612 alg 6: (O1→O2) + O3 + O4; O3 и O4 — независимые несущие.
        mod[1] = prev[0];
        mod[2] = 0;
        mod[3] = 0;
        break;
      default:
        break;
    }
    let lfoValue = 0;
    if (voice.lfoEnabled) {
      const phase = voice.lfoPhase ?? 0;
      lfoValue = Math.sin(phase);
      let next = phase + (voice.lfoIncrement ?? 0);
      if (next >= Math.PI * 2) next -= Math.PI * 2;
      voice.lfoPhase = next;
    }
    const pitchMod = (voice.fms ?? 0) * 0.12 * lfoValue;
    const amDepthDb = (voice.ams ?? 0) * 1.5 * (0.5 - 0.5 * lfoValue);
    let sum = 0;
    for (let i = 0; i < 4; i++) {
      const op = ops[i];
      if (op.stage === "off") continue;
      advanceEnvelope(op, dt);
      if ((op.stage as string) === "off") continue;
      const freq = operatorFrequency(voice.pitch, op.dtMul, pitchMod);
      const phaseIncrement = freq / this.sampleRate;
      const phase = op.phase + mod[i] * 0.45;
      op.phase += phaseIncrement;
      if (op.phase >= 1) op.phase -= Math.floor(op.phase);
      // Суммарное затухание в 10-битных EG-единицах: конверт + TL (8 ед. = 0.75 дБ) + AM.
      const totalUnits = Math.min(
        EG_MAX_ATT,
        op.envAtten + clamp(op.tl, 0, 127) * 8 + amDepthDb / ENV_UNIT_DB,
      );
      const envGain = totalUnits >= EG_MAX_ATT ? 0 : Math.pow(10, -(totalUnits * ENV_UNIT_DB) / 20);
      const value = sine(phase) * envGain;
      op.prevOut = value;
      if (this.isCarrier(alg, i)) sum += value;
    }
    voice.feedbackSample = ops[0].prevOut;
    return sum * voice.gain;
  }

  private isCarrier(alg: number, op: number): boolean {
    switch (alg) {
      case 0:
      case 1:
      case 2:
      case 3:
        return op === 3;
      case 4:
        return op === 1 || op === 3;
      case 5:
      case 6:
        return op === 1 || op === 2 || op === 3;
      default:
        return true;
    }
  }

  /** Один тик 60Hz-огибающей PSG-драйвера Dune (routine 0x0066). */
  private advancePsgEnvelopeTick(voice: Voice): void {
    const state = voice.psgEnvState ?? 0;
    if (state === 1) {
      // Attack: volume -= params[1] до уровня params[3]<<4.
      const next = (voice.psgVolume ?? 0xff) - (voice.psgAttackStep ?? 0xff);
      const target = voice.psgSustainLevel ?? 0;
      if (next < 0 || next <= target) {
        voice.psgVolume = target;
        voice.psgEnvState = 2;
      } else {
        voice.psgVolume = next;
      }
    } else if (state === 2) {
      // Вторая стадия: линейно к params[2]<<4 шагом params[4]; затем hold (3).
      const target = voice.psgDecayTarget ?? 0;
      const step = voice.psgDecayStep ?? 0;
      let volume = voice.psgVolume ?? 0;
      if (volume < target) {
        volume += step;
        if (volume > 255 || volume >= target) {
          voice.psgVolume = target;
          voice.psgEnvState = 3;
        } else {
          voice.psgVolume = volume;
        }
      } else if (volume > target) {
        volume -= step;
        if (volume < 0 || volume <= target) {
          voice.psgVolume = target;
          voice.psgEnvState = 3;
        } else {
          voice.psgVolume = volume;
        }
      } else {
        voice.psgVolume = target;
        voice.psgEnvState = 3;
      }
    } else if (state === 4) {
      // Release: volume += params[5]; переполнение → 0xFF (тишина) и state 0.
      const next = (voice.psgVolume ?? 0) + (voice.psgReleaseStep ?? 0);
      if (next > 255) {
        voice.psgVolume = 0xff;
        voice.psgEnvState = 0;
      } else {
        voice.psgVolume = next;
      }
    }
  }

  private renderPsg(voice: Voice): number {
    if ((voice.psgEnvState ?? 0) === 0) return 0;
    // Драйвер обновляет PSG-огибающую каждый кадр (60 Гц), независимо от темпа.
    let phase = (voice.psgEnvelopePhase ?? 0) + 60 / this.sampleRate;
    let guard = 0;
    while (phase >= 1 && guard++ < 8) {
      phase -= 1;
      this.advancePsgEnvelopeTick(voice);
      if ((voice.psgEnvState ?? 0) === 0) return 0;
    }
    if (phase >= 1) phase = 0;
    voice.psgEnvelopePhase = phase;
    // 4-битный аттенюатор SN76489 (старшая тетрада 8-битной громкости): 2 дБ на шаг.
    const atten = clamp((voice.psgVolume ?? 0xff) >> 4, 0, 15);
    const attenGain = Math.pow(10, -(2 * atten) / 20);
    const amplitude = 0.5;
    let raw: number;
    if (voice.psgVariant === "noise") {
      const control = voice.psgNoiseControl ?? 0;
      const white = (control & 0x04) !== 0;
      const rateSel = control & 0x03;
      const baseFreq = notePitchToFrequency(voice.pitch + (voice.psgPitchOffset ?? 0));
      const clock = rateSel === 3 ? baseFreq * 32 : 13982 / (1 << rateSel);
      let noisePhase = (voice.psgNoisePhase ?? 0) + clock / this.sampleRate;
      let lfsr = voice.psgLfsr ?? 0x7fff;
      let output = voice.psgNoiseOutput ?? 0.5;
      let guardNoise = 0;
      while (noisePhase >= 1 && guardNoise++ < 64) {
        noisePhase -= 1;
        const feedback = (lfsr ^ (lfsr >> 1)) & 1;
        lfsr = (lfsr >> 1) | (feedback << 14);
        if (!white && (lfsr & 0x0f) === 0) lfsr = 0x7fff;
        output = (lfsr & 1) === 0 ? amplitude : -amplitude;
      }
      voice.psgNoisePhase = noisePhase;
      voice.psgLfsr = lfsr;
      voice.psgNoiseOutput = output;
      raw = output;
    } else {
      let tonePhase = (voice.psgPhase ?? 0) + (voice.psgPhaseIncrement ?? 0);
      tonePhase -= Math.floor(tonePhase);
      voice.psgPhase = tonePhase;
      raw = tonePhase < 0.5 ? amplitude : -amplitude;
    }
    return raw * attenGain * voice.gain;
  }

  private renderDac(voice: Voice): number {
    const data = voice.dacData;
    if (!data) return 0;
    let pos = voice.dacPos ?? 0;
    if (pos >= data.length) {
      if (!voice.dacLoop || voice.released) return 0;
      pos -= data.length * Math.floor(pos / data.length);
      voice.dacPos = pos;
    }
    if (voice.released && pos >= data.length) return 0;
    const index = Math.floor(pos);
    if (index >= data.length) return 0;
    const next = index + 1 < data.length ? data[index + 1] : voice.dacLoop ? data[0] : data[index];
    const frac = pos - index;
    const value = (data[index] * (1 - frac) + next * frac - 128) / 128;
    voice.dacPos = pos + (voice.dacStep ?? 0.5);
    return value * voice.gain;
  }

  private cleanupVoices(time: number): void {
    void time;
    for (let i = this.voices.length - 1; i >= 0; i--) {
      const voice = this.voices[i];
      if (this.sampleIndex >= voice.removeSample) {
        this.voices.splice(i, 1);
        continue;
      }
      if (voice.kind === "fm" && voice.ops && voice.ops.every((op) => op.stage === "off")) {
        this.voices.splice(i, 1);
        continue;
      }
      if (
        voice.kind === "dac" &&
        voice.dacData &&
        !voice.dacLoop &&
        (voice.dacPos ?? 0) >= voice.dacData.length
      ) {
        this.voices.splice(i, 1);
        continue;
      }
      if (voice.kind === "psg" && (voice.psgEnvState ?? 0) === 0) {
        this.voices.splice(i, 1);
      }
    }
  }
}

/** Детерминированный рендер песни SoundBank в 16-bit stereo PCM (с мягким лимитером). */
export function renderSongToPcm(
  bank: SoundBank,
  songId: string,
  options: SongSynthesizerOptions = {},
): RenderedPcm {
  return new SongSynthesizer(bank, songId, options).renderAll();
}

/** Кодирует interleaved Int16 PCM в WAV-буфер (RIFF/WAVE, PCM 16-bit). */
export function encodeWavPcm16(samples: Int16Array, sampleRate: number, channels = 2): Uint8Array {
  const bytesPerSample = 2;
  const blockAlign = channels * bytesPerSample;
  const dataSize = samples.length * bytesPerSample;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);
  const writeAscii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
  };
  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true);
  writeAscii(36, "data");
  view.setUint32(40, dataSize, true);
  let offset = 44;
  for (let i = 0; i < samples.length; i++) {
    view.setInt16(offset, samples[i], true);
    offset += 2;
  }
  return new Uint8Array(buffer);
}
