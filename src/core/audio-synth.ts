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
  PsgInstrument,
  PsgPatch,
  SoundBank,
  SoundBankNote,
  SoundBankPatchSet,
  SoundBankSong,
  SoundPatch,
} from "./sound-bank.js";
import { DEFAULT_DAC_SAMPLE_RATE } from "./sound-bank.js";

export const DEFAULT_SYNTH_SAMPLE_RATE = 44100;
export const PSG_CLOCK_HZ = 3579545;
const DEFAULT_LOOP_FADE_SECONDS = 0.005;
const MAX_EG_DB = 96;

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

/** GEMS volume (1..127) → нелинейный gain без насыщения на 64. */
export function velocityGain(velocity: number): number {
  const v = clamp(velocity, 0, 127) / 127;
  return Math.pow(v, 1.5);
}

function tlGain(tl: number): number {
  const attenuation = clamp(tl, 0, 255) * 0.75;
  return Math.pow(10, -attenuation / 20);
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
// YM2612 envelope generator (дБ-домен)
// ---------------------------------------------------------------------------

/**
 * Приблизительная таблица времени полного свинга 96 дБ для внутренней EG-скорости
 * (1..63): rate 31 ≈ 33 мс, rate 15 ≈ 0.53 с, rate 4 ≈ 3.6 с, rate 1 ≈ 6 с.
 * rate=0 означает «без изменения» (удержание/бесконечность).
 */
export function egRateSecondsToFullSwing(rate: number): number {
  if (rate <= 0) return Infinity;
  return 6.0 * Math.pow(2, -(rate - 1) / 4);
}

function effectiveEgRate(regRate: number, ksAr: number, pitch: number): number {
  const rate = clamp(regRate, 0, 31);
  if (rate === 0) return 0;
  const ks = (ksAr >> 6) & 0x03;
  const ksr = (ksAr >> 5) & 0x01;
  const keyCode = Math.max(0, Math.floor((pitch + 12) / 12));
  const keyScale = ksr ? keyCode >> (3 - ks) : 0;
  return clamp(rate + keyScale, 1, 63);
}

interface OperatorState {
  phase: number;
  prevOut: number;
  /** Текущее затухание, дБ: 0 = максимум, 96 = тишина. */
  attenDb: number;
  stage: "attack" | "decay1" | "decay2" | "release" | "off";
  dtMul: number;
  tl: number;
  arRate: number;
  d1rRate: number;
  d2rRate: number;
  rrRate: number;
  sustainDb: number;
}

function makeOperator(patchOp: FmOperator, pitch: number): OperatorState {
  const ksAr = patchOp.ksAr;
  const arReg = ksAr & 0x1f;
  const d1rReg = patchOp.amD1r & 0x1f;
  const d2rReg = patchOp.d2r & 0x1f;
  const d1l = (patchOp.d1lRr >> 4) & 0x0f;
  const rrReg = patchOp.d1lRr & 0x0f;
  const arRate = effectiveEgRate(arReg, ksAr, pitch);
  return {
    phase: 0,
    prevOut: 0,
    attenDb: MAX_EG_DB,
    stage: arRate === 0 ? "off" : "attack",
    dtMul: patchOp.dtMul,
    tl: patchOp.tl,
    arRate,
    d1rRate: effectiveEgRate(d1rReg, ksAr, pitch),
    d2rRate: effectiveEgRate(d2rReg, ksAr, pitch),
    rrRate: rrReg === 0 ? 1 : clamp(rrReg * 2, 1, 63),
    // D1L — экспоненциальный уровень: 15 → почти −93 дБ.
    sustainDb: d1l * 6.2,
  };
}

function advanceEnvelope(op: OperatorState, dt: number): void {
  switch (op.stage) {
    case "attack": {
      if (op.arRate === 0) {
        op.stage = "off";
        break;
      }
      const seconds = egRateSecondsToFullSwing(op.arRate);
      op.attenDb -= (MAX_EG_DB * dt) / seconds;
      if (op.attenDb <= 0) {
        op.attenDb = 0;
        op.stage = "decay1";
      }
      break;
    }
    case "decay1": {
      if (op.d1rRate === 0) {
        // D1R=0 — без затухания на первой стадии.
        op.stage = "decay2";
        break;
      }
      if (op.attenDb >= op.sustainDb) {
        op.stage = "decay2";
        break;
      }
      const seconds = egRateSecondsToFullSwing(op.d1rRate);
      op.attenDb = Math.min(op.sustainDb, op.attenDb + (MAX_EG_DB * dt) / seconds);
      if (op.attenDb >= op.sustainDb) op.stage = "decay2";
      break;
    }
    case "decay2": {
      if (op.d2rRate === 0) break; // D2R=0 — sustain удерживается бесконечно.
      const seconds = egRateSecondsToFullSwing(op.d2rRate);
      op.attenDb += (MAX_EG_DB * dt) / seconds;
      if (op.attenDb >= MAX_EG_DB) {
        op.attenDb = MAX_EG_DB;
        op.stage = "off";
      }
      break;
    }
    case "release": {
      const rate = op.rrRate > 0 ? op.rrRate : 1;
      const seconds = egRateSecondsToFullSwing(rate);
      op.attenDb += (MAX_EG_DB * dt) / seconds;
      if (op.attenDb >= MAX_EG_DB) {
        op.attenDb = MAX_EG_DB;
        op.stage = "off";
      }
      break;
    }
    default:
      break;
  }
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
  psgAttackSeconds?: number;
  psgDecaySeconds?: number;
  psgReleaseSeconds?: number;
  psgSustainAtten?: number;
  psgReleaseStartAtten?: number;
  // PSG pitch envelope (из psgInstruments)
  psgEnvelope?: PsgInstrument["envelope"];
  psgEnvStepIndex?: number;
  psgEnvStepRemainingTicks?: number;
  psgPitchOffset?: number;
  psgTickSeconds?: number;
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

const FM_MASTER_GAIN = 0.42;
const PSG_MASTER_GAIN = 0.95;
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
  private readonly psgById = new Map<number, PsgInstrument>();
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
    for (const instrument of patchSet.psgInstruments ?? []) {
      this.psgById.set(instrument.index, instrument);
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

  private tickSecondsAt(time: number): number {
    if (this.song.frameClock) return 1 / 60;
    let value = 0x50;
    let found = false;
    for (const event of this.song.tempoEvents) {
      if (event.timeSeconds > time + 1e-9) break;
      value = event.value;
      found = true;
    }
    if (!found && this.song.tempoEvents.length > 0) value = this.song.tempoEvents[0].value;
    return 256 / (60 * driverIncrementFromValue(value));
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
    const gain = velocityGain(note.velocity);
    this.stealTrackVoices(note.track, startSample);
    if (!patch) {
      this.voices.push({
        kind: "silent",
        track: note.track,
        startSample,
        endSample,
        removeSample: endSample,
        gain,
        panLeft,
        panRight,
        pitch: note.pitch,
        released: false,
      });
      return;
    }
    if (patch.kind === "fm") {
      this.startFmNote(note, patch, startSample, endSample, gain, panLeft, panRight);
      return;
    }
    if (patch.kind === "dac") {
      this.startDacNote(note, startSample, endSample, gain, panLeft, panRight);
      return;
    }
    this.startPsgNote(note, patch, startSample, endSample, gain, panLeft, panRight);
  }

  private startFmNote(
    note: SoundBankNote,
    patch: FmPatch,
    startSample: number,
    endSample: number,
    gain: number,
    panLeft: number,
    panRight: number,
  ): void {
    const ops = patch.operators.map((op) => makeOperator(op, note.pitch));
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
      gain: gain * FM_MASTER_GAIN,
      panLeft: panLeft * (leftEnabled ? 1 : 0),
      panRight: panRight * (rightEnabled ? 1 : 0),
      pitch: note.pitch,
      released: false,
      ops,
      algorithm: patch.feedbackAlgorithm & 0x07,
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
    gain: number,
    panLeft: number,
    panRight: number,
  ): void {
    const driverNote = note.pitch - 12;
    const sampleIndex = ((driverNote - 0x30) % 96 + 96) % 96;
    const sample = this.dacByIndex.get(sampleIndex);
    const data = sample ? this.decodeDacSample(sample) : undefined;
    if (!sample || !data || data.length === 0) {
      // Нет сэмпла: не пропускаем ноту молча в учёте трека (warning формируется extractor'ом).
      this.voices.push({
        kind: "silent",
        track: note.track,
        startSample,
        endSample,
        removeSample: endSample,
        gain,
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
      gain: gain * DAC_MASTER_GAIN,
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
    gain: number,
    panLeft: number,
    panRight: number,
  ): void {
    const params = patch.params;
    const variant = patch.variant;
    const decayParam = clamp(params[2] ?? 0x0f, 0, 15);
    const sustainParam = clamp(params[3] ?? 0x07, 0, 15);
    const releaseParam = clamp(params[4] ?? 0x05, 0, 15);
    const attackSeconds = 0.004;
    const decaySeconds = 0.015 + 0.03 * (15 - decayParam);
    const releaseSeconds = 0.015 + 0.025 * (15 - releaseParam);
    const sustainAtten = sustainParam;
    const envelopeIndex = (params[0] ?? 0) & 0xff;
    const psgInstrument = this.psgById.get(envelopeIndex);
    const envelope = psgInstrument && psgInstrument.envelope.length > 0 ? psgInstrument.envelope : undefined;
    const initialOffset = psgInstrument ? psgInstrument.offset / 64 : 0;
    const tickSeconds = this.tickSecondsAt(note.startSeconds);
    const removeSample = endSample + Math.ceil((releaseSeconds + 0.02) * this.sampleRate);
    const psgIncrement = (notePitchToFrequency(note.pitch) * Math.pow(2, initialOffset / 12)) / this.sampleRate;
    this.voices.push({
      kind: "psg",
      track: note.track,
      startSample,
      endSample,
      removeSample,
      gain: gain * PSG_MASTER_GAIN,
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
      psgAttackSeconds: attackSeconds,
      psgDecaySeconds: decaySeconds,
      psgReleaseSeconds: releaseSeconds,
      psgSustainAtten: sustainAtten,
      psgReleaseStartAtten: undefined,
      psgEnvelope: envelope,
      psgEnvStepIndex: 0,
      psgEnvStepRemainingTicks: envelope ? envelope[0]?.durationTicks : undefined,
      psgPitchOffset: initialOffset,
      psgTickSeconds: tickSeconds,
    });
  }

  private renderVoice(voice: Voice, time: number): number {
    if (voice.startSample > this.sampleIndex) return 0;
    if (!voice.released && this.sampleIndex >= voice.endSample) {
      if (voice.kind === "psg") {
        // Фиксируем аттенюацию до перевода в release (пока голос ещё не released).
        voice.psgReleaseStartAtten = this.psgEnvelopeAtten(voice);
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
      const envGain = Math.pow(10, -(op.attenDb + amDepthDb) / 20);
      const value = sine(phase) * envGain * tlGain(op.tl);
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

  /** Аттенюация PSG (0..15, шаг 2 дБ) как функция времени жизни голоса. */
  private psgEnvelopeAtten(voice: Voice): number {
    if (voice.released) {
      const startAtten = voice.psgReleaseStartAtten ?? 0;
      const elapsed = (this.sampleIndex - voice.endSample) / this.sampleRate;
      const release = Math.max(0.001, voice.psgReleaseSeconds ?? 0.05);
      return clamp(startAtten + ((15 - startAtten) * elapsed) / release, 0, 15);
    }
    const elapsed = (this.sampleIndex - voice.startSample) / this.sampleRate;
    const attack = Math.max(0.0005, voice.psgAttackSeconds ?? 0.004);
    if (elapsed < attack) return 15 - (15 * elapsed) / attack;
    const decay = Math.max(0.001, voice.psgDecaySeconds ?? 0.05);
    const sustain = clamp(voice.psgSustainAtten ?? 7, 0, 15);
    if (elapsed < attack + decay) {
      return (sustain * (elapsed - attack)) / decay;
    }
    return sustain;
  }

  private renderPsg(voice: Voice): number {
    // Обновляем pitch-огибающую из PSG-таблицы (шаги в тиках драйвера).
    if (voice.psgEnvelope) {
      const dtTicks = 1 / this.sampleRate / Math.max(1e-6, voice.psgTickSeconds ?? 1 / 60);
      let remaining = (voice.psgEnvStepRemainingTicks ?? 0) - dtTicks;
      let index = voice.psgEnvStepIndex ?? 0;
      let offset = voice.psgPitchOffset ?? 0;
      while (voice.psgEnvelope && index < voice.psgEnvelope.length && remaining <= 0) {
        const step = voice.psgEnvelope[index];
        offset += step.delta / 64;
        index += 1;
        remaining += voice.psgEnvelope[index]?.durationTicks ?? Infinity;
      }
      voice.psgEnvStepIndex = index;
      voice.psgEnvStepRemainingTicks = Number.isFinite(remaining) ? remaining : 0;
      voice.psgPitchOffset = offset;
      voice.psgPhaseIncrement =
        (notePitchToFrequency(voice.pitch + offset) / this.sampleRate);
      if (index >= voice.psgEnvelope.length) {
        voice.psgEnvelope = undefined;
      }
    }
    const atten = this.psgEnvelopeAtten(voice);
    if (voice.released && atten >= 15) return 0;
    // 4-битный аттенюатор SN76489: 2 дБ на шаг.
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
      let guard = 0;
      while (noisePhase >= 1 && guard++ < 64) {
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
      let phase = (voice.psgPhase ?? 0) + (voice.psgPhaseIncrement ?? 0);
      phase -= Math.floor(phase);
      voice.psgPhase = phase;
      raw = phase < 0.5 ? amplitude : -amplitude;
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
      if (voice.kind === "psg" && voice.released) {
        const atten = this.psgEnvelopeAtten(voice);
        if (atten >= 15) this.voices.splice(i, 1);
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
