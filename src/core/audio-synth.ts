// Этап 7.4: детерминированный лёгкий синтезатор YM2612 (4-op FM) + SN76489 PSG + DAC.
// Модуль браузерно-безопасен (без Node-зависимостей) и используется:
//   - Node-рендером WAV (src/core/audio-render.ts);
//   - браузерным аудио-рантаймом (src/remake/audio-runtime.ts).
// Это не побитовая эмуляция YM2612, а компактная детерминированная модель FM/PSG,
// сохраняющая патчи (операторы, алгоритм, feedback, TL, огибающие) и тайминг событий.

import type { FmPatch, SoundBank, SoundBankNote, SoundBankPatchSet, SoundBankSong, SoundPatch } from "./sound-bank.js";

export const DEFAULT_SYNTH_SAMPLE_RATE = 44100;

const SINE_SIZE = 4096;
const SINE_TABLE = (() => {
  const table = new Float32Array(SINE_SIZE);
  for (let i = 0; i < SINE_SIZE; i++) table[i] = Math.sin((2 * Math.PI * i) / SINE_SIZE);
  return table;
})();

function sine(phaseCycles: number): number {
  let p = phaseCycles - Math.floor(phaseCycles);
  if (p < 0) p += 1;
  return SINE_TABLE[Math.floor(p * SINE_SIZE) & (SINE_SIZE - 1)];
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

function velocityGain(velocity: number): number {
  return clamp(velocity / 64, 0.05, 1);
}

function tlGain(tl: number): number {
  const attenuation = clamp(tl, 0, 127) * 0.75;
  return Math.pow(10, -attenuation / 20);
}

/** Поправка detune (DT1) для множителя оператора. */
function operatorFrequency(pitch: number, dtMul: number): number {
  const dt = (dtMul >> 4) & 0x07;
  const mul = dtMul & 0x0f;
  const dtSigned = dt < 4 ? dt : dt - 8;
  const ratio = mul === 0 ? 0.5 : mul;
  return notePitchToFrequency(pitch) * ratio * (1 + dtSigned * 0.002);
}

interface OperatorState {
  phase: number;
  prevOut: number;
  env: number;
  stage: "attack" | "decay1" | "decay2" | "release" | "off";
  detuneMul: number;
  tl: number;
  attackSeconds: number;
  decay1Seconds: number;
  decay2Seconds: number;
  releaseSeconds: number;
  sustainLevel: number;
}

function makeOperator(patchOp: FmPatch["operators"][number]): OperatorState {
  const ar = patchOp.ksAr & 0x1f;
  const d1r = patchOp.amD1r & 0x1f;
  const d2r = patchOp.d2r & 0x1f;
  const d1l = (patchOp.d1lRr >> 4) & 0x0f;
  const rr = patchOp.d1lRr & 0x0f;
  const attackSeconds = 0.001 + 0.35 * Math.pow(1 - ar / 31, 2.5);
  const decay1Seconds = 0.01 + 2.5 * Math.pow(1 - d1r / 31, 3);
  const decay2Seconds = 0.05 + 8 * Math.pow(1 - d2r / 31, 4);
  const releaseSeconds = 0.015 + 2.0 * Math.pow(1 - rr / 15, 3);
  return {
    phase: 0,
    prevOut: 0,
    env: 0,
    stage: ar === 0 ? "decay1" : "attack",
    detuneMul: patchOp.dtMul,
    tl: patchOp.tl,
    attackSeconds,
    decay1Seconds,
    decay2Seconds,
    releaseSeconds,
    sustainLevel: 1 - (d1l / 15) * 0.9,
  };
}

function advanceEnvelope(op: OperatorState, dt: number): void {
  switch (op.stage) {
    case "attack":
      op.env += dt / op.attackSeconds;
      if (op.env >= 1) {
        op.env = 1;
        op.stage = "decay1";
      }
      break;
    case "decay1":
      op.env -= (dt / op.decay1Seconds) * (1 - op.sustainLevel * 0.5);
      if (op.env <= op.sustainLevel) {
        op.env = op.sustainLevel;
        op.stage = "decay2";
      }
      if (op.env < 0) op.env = 0;
      break;
    case "decay2":
      op.env -= dt / op.decay2Seconds;
      if (op.env <= 0) {
        op.env = 0;
        op.stage = "off";
      }
      break;
    case "release":
      op.env -= dt / op.releaseSeconds;
      if (op.env <= 0) {
        op.env = 0;
        op.stage = "off";
      }
      break;
    default:
      break;
  }
}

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
  // PSG
  psgVariant?: "tone" | "noise";
  phase?: number;
  lfsr?: number;
  noisePhase?: number;
  psgEnv?: number;
  psgReleaseStep?: number;
  // DAC
  dacData?: Uint8Array;
  dacPos?: number;
  dacStep?: number;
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

export class SongSynthesizer {
  readonly bank: SoundBank;
  readonly song: SoundBankSong;
  readonly patchSet: SoundBankPatchSet;
  readonly sampleRate: number;
  readonly totalSamples: number;
  private readonly durationSeconds: number;
  private readonly voices: Voice[] = [];
  private readonly sortedNotes: SoundBankNote[];
  private noteCursor = 0;
  private sampleIndex = 0;
  private readonly dacByIndex = new Map<number, Uint8Array>();
  private readonly patchesByIndex = new Map<number, SoundPatch>();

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
    for (const patch of patchSet.patches) this.patchesByIndex.set(patch.index, patch);
    for (const sample of patchSet.dacSamples ?? []) {
      this.dacByIndex.set(sample.index, decodeBase64(sample.dataBase64));
    }
  }

  /** Сбрасывает позицию рендера к началу (для циклического воспроизведения). */
  reset(): void {
    this.voices.length = 0;
    this.noteCursor = 0;
    this.sampleIndex = 0;
  }

  /** Рендерит следующий блок в Float32 L/R. */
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
      left[i] = Math.tanh(mixL);
      right[i] = Math.tanh(mixR);
      this.cleanupVoices(time);
      this.sampleIndex++;
    }
    return { left, right, done: this.sampleIndex >= this.totalSamples };
  }

  /** Рендерит весь трек в interleaved Int16 stereo PCM. */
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
      samples[i * 2] = Math.round(clamp(left[i], -1, 1) * 32767);
      samples[i * 2 + 1] = Math.round(clamp(right[i], -1, 1) * 32767);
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
          if (op.stage !== "off") {
            op.stage = "release";
            op.releaseSeconds = 0.004;
          }
        }
      }
      if (voice.kind === "psg") {
        voice.psgReleaseStep = 1 / (0.004 * this.sampleRate);
      }
    }
  }

  private startNote(note: SoundBankNote, startSample: number): void {
    const endSample = Math.max(startSample + 1, Math.ceil(note.endSeconds * this.sampleRate));
    const pan = clamp((note.pan ?? 64) / 127, 0, 1);
    // Небольшая компенсация: pan=0x40 (центр) -> L≈R≈0.707.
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
      const ops = patch.operators.map((op) => makeOperator(op));
      const releaseTailSeconds = 0.35;
      this.voices.push({
        kind: "fm",
        track: note.track,
        startSample,
        endSample,
        removeSample: endSample + Math.ceil(releaseTailSeconds * this.sampleRate),
        gain: gain * 0.55,
        panLeft,
        panRight,
        pitch: note.pitch,
        released: false,
        ops,
        algorithm: patch.feedbackAlgorithm & 0x07,
        feedback: (patch.feedbackAlgorithm >> 3) & 0x07,
        feedbackSample: 0,
      });
      return;
    }
    if (patch.kind === "dac") {
      const driverNote = note.pitch - 12;
      const sampleIndex = ((driverNote - 0x30) % 96 + 96) % 96;
      const data = this.dacByIndex.get(sampleIndex);
      if (!data || data.length === 0) return;
      const step = 22050 / this.sampleRate;
      const durationSamples = Math.ceil(data.length / step);
      this.voices.push({
        kind: "dac",
        track: note.track,
        startSample,
        endSample,
        removeSample: startSample + durationSamples,
        gain: gain * 0.8,
        panLeft,
        panRight,
        pitch: note.pitch,
        released: false,
        dacData: data,
        dacPos: 0,
        dacStep: step,
      });
      return;
    }
    // PSG (tone / noise)
    const variant = patch.variant;
    const decayParam = patch.params.length > 4 ? patch.params[4] : 0x0a;
    const releaseSeconds = 0.02 + 0.008 * clamp(decayParam, 0, 31);
    this.voices.push({
      kind: "psg",
      track: note.track,
      startSample,
      endSample,
      removeSample: endSample + Math.ceil(releaseSeconds * this.sampleRate),
      gain: gain * 0.25,
      panLeft,
      panRight,
      pitch: note.pitch,
      released: false,
      psgVariant: variant,
      phase: 0,
      lfsr: 0x7fff,
      noisePhase: 0,
      psgEnv: 1,
      psgReleaseStep: 1 / (releaseSeconds * this.sampleRate),
    });
  }

  private renderVoice(voice: Voice, time: number): number {
    if (voice.startSample > this.sampleIndex) return 0;
    if (!voice.released && this.sampleIndex >= voice.endSample) {
      voice.released = true;
      if (voice.kind === "fm" && voice.ops) {
        for (const op of voice.ops) {
          if (op.stage !== "off") op.stage = "release";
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
    // YM2612 feedback attenuates выход оператора 1; полный масштаб (fb=7) — около 0.3 цикла,
    // а не 1.75 (иначе оператор уходит в самовозбуждение и звук превращается в шум).
    mod[0] = fb > 0 ? (voice.feedbackSample ?? 0) * fb * 0.045 : 0;
    const alg = voice.algorithm ?? 0;
    // Алгоритмы YM2612 (упрощённая маршрутизация, op0..op3 = операторы 1..4).
    // Модуляция использует выходы операторов с предыдущего сэмпла (детерминированно и без циклов).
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
        mod[1] = prev[0];
        mod[2] = prev[0];
        mod[3] = prev[0] + prev[1];
        break;
      default:
        break;
    }
    let sum = 0;
    for (let i = 0; i < 4; i++) {
      const op = ops[i];
      if (op.stage === "off") continue;
      advanceEnvelope(op, dt);
      if ((op.stage as string) === "off") continue;
      const freq = operatorFrequency(voice.pitch, op.detuneMul);
      const phaseIncrement = freq / this.sampleRate;
      const phase = op.phase + mod[i] * 0.35;
      op.phase += phaseIncrement;
      if (op.phase >= 1) op.phase -= Math.floor(op.phase);
      const value = sine(phase) * op.env * tlGain(op.tl);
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

  private renderPsg(voice: Voice): number {
    if (voice.released) {
      voice.psgEnv = (voice.psgEnv ?? 0) - (voice.psgReleaseStep ?? 0.001);
      if (voice.psgEnv <= 0) {
        voice.psgEnv = 0;
        return 0;
      }
    }
    const freq = notePitchToFrequency(voice.pitch);
    if (voice.psgVariant === "noise") {
      const clock = Math.max(1000, freq * 24);
      const phase = (voice.noisePhase ?? 0) + clock / this.sampleRate;
      voice.noisePhase = phase;
      let lfsr = voice.lfsr ?? 0x7fff;
      while (voice.noisePhase >= 1) {
        voice.noisePhase -= 1;
        const bit = (lfsr ^ (lfsr >> 1)) & 1;
        lfsr = (lfsr >> 1) | (bit << 14);
      }
      voice.lfsr = lfsr;
      const value = (lfsr & 1) === 0 ? 0.6 : -0.6;
      return value * (voice.psgEnv ?? 0) * voice.gain;
    }
    const phase = (voice.phase ?? 0) + freq / this.sampleRate;
    voice.phase = phase - Math.floor(phase);
    const value = voice.phase < 0.5 ? 0.6 : -0.6;
    return value * (voice.psgEnv ?? 0) * voice.gain;
  }

  private renderDac(voice: Voice): number {
    const data = voice.dacData;
    if (!data) return 0;
    const pos = voice.dacPos ?? 0;
    const index = Math.floor(pos);
    if (index >= data.length) return 0;
    const next = index + 1 < data.length ? data[index + 1] : data[index];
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
      }
      if (voice.kind === "dac" && voice.dacData && (voice.dacPos ?? 0) >= voice.dacData.length) {
        this.voices.splice(i, 1);
      }
      if (voice.kind === "psg" && (voice.psgEnv ?? 1) <= 0) {
        this.voices.splice(i, 1);
      }
    }
  }
}

/** Детерминированный рендер песни SoundBank в 16-bit stereo PCM. */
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
