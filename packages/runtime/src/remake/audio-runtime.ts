// Этап 7.4: рантайм-менеджер аудио ремейка.
// Музыка (с циклами/сменой треков), SFX по событиям, громкость/пауза.
// Чистая часть (AudioEngine) детерминирована и тестируется в Node;
// браузерный адаптер (BrowserAudioOutput) подключает её к WebAudio ScriptProcessor.

import { softLimitSample, type RenderedAudioChunk } from "../core/audio-synth.js";
import { GenesisAudioHardware, frameStartSample } from "../core/genesis-audio-hardware.js";
import { HleZ80SoundDriver } from "../core/sound-driver-hle.js";
import type { SoundBank } from "@ai-gen-reverser/contracts/sound-bank.js";

export interface AudioEngineOptions {
  sampleRate?: number;
  maxSfxVoices?: number;
}

export interface AudioEngineState {
  musicSongId: string | null;
  musicPaused: boolean;
  musicLoop: boolean;
  masterVolume: number;
  activeSfx: string[];
}

interface ActiveSfxWindow {
  id: string;
  endSample: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/**
 * Движок звука ремейка. С 12.6 рендерит музыку и SFX через HLE Z80-драйвер
 * (`HleZ80SoundDriver`) и звуковое железо Genesis (`GenesisAudioHardware`:
 * YM2612 + SN76489 + DAC), а не упрощённый `SongSynthesizer`: тембр/баланс
 * ближе к оригинальному ROM.
 */
export class AudioEngine {
  readonly bank: SoundBank;
  readonly sampleRate: number;
  private readonly maxSfxVoices: number;
  private readonly driver: HleZ80SoundDriver;
  private readonly hardware: GenesisAudioHardware;
  private readonly cyclesPerFrame: number;
  private scheduledFrames = 0;
  private renderedSamples = 0;
  private musicPaused = false;
  private sfxActive: ActiveSfxWindow[] = [];
  private masterVolume = 1;
  private sfxGain = 1;

  constructor(bank: SoundBank, options: AudioEngineOptions = {}) {
    this.bank = bank;
    this.sampleRate = Math.max(4000, Math.round(options.sampleRate ?? 44100));
    this.maxSfxVoices = Math.max(1, Math.floor(options.maxSfxVoices ?? 4));
    this.driver = new HleZ80SoundDriver(bank, {
      sampleRate: this.sampleRate,
      maxSfx: this.maxSfxVoices,
    });
    this.cyclesPerFrame = this.driver.cyclesPerFrame;
    this.hardware = new GenesisAudioHardware({ sampleRate: this.sampleRate });
  }

  private pruneSfx(): void {
    this.sfxActive = this.sfxActive.filter((entry) => entry.endSample > this.renderedSamples);
  }

  state(): AudioEngineState {
    this.pruneSfx();
    const driverState = this.driver.state();
    return {
      musicSongId: driverState.musicSongId,
      musicPaused: driverState.musicSongId !== null && this.musicPaused,
      musicLoop: driverState.musicLoop,
      masterVolume: this.masterVolume,
      activeSfx: this.sfxActive.map((entry) => entry.id),
    };
  }

  setMasterVolume(volume: number): void {
    this.masterVolume = clamp(volume, 0, 1);
  }

  setSfxVolume(volume: number): void {
    this.sfxGain = clamp(volume, 0, 1);
  }

  /** Запускает музыку по id песни (`music` из сцены пака). Если уже играет — не перезапускает. */
  playMusic(songId: string, options: { loop?: boolean; restart?: boolean } = {}): boolean {
    if (!this.driver.playMusic(songId, options)) return false;
    this.musicPaused = false;
    return true;
  }

  stopMusic(): void {
    this.driver.stopMusic();
    this.musicPaused = false;
  }

  pauseMusic(): void {
    if (this.driver.state().musicSongId !== null) this.musicPaused = true;
  }

  resumeMusic(): void {
    this.musicPaused = false;
  }

  togglePause(): void {
    if (this.driver.state().musicSongId !== null) this.musicPaused = !this.musicPaused;
  }

  /** Запускает SFX по id (одновременно до maxSfxVoices; старые вытесняются). */
  playSfx(songId: string, gain = 1): boolean {
    if (!this.driver.playSfx(songId)) return false;
    void gain;
    const song = this.bank.songs.find((candidate) => candidate.id === songId);
    const startSample = frameStartSample(this.scheduledFrames, this.sampleRate, this.cyclesPerFrame);
    const durationSamples =
      song && song.loop ? Number.POSITIVE_INFINITY : Math.ceil((song?.durationSeconds ?? 0) * this.sampleRate);
    this.sfxActive.push({ id: songId, endSample: startSample + durationSamples + 1 });
    while (this.sfxActive.length > this.maxSfxVoices) this.sfxActive.shift();
    // Громкость SFX в железе общая с музыкой; отдельный коэффициент хранится для API-совместимости.
    void this.sfxGain;
    return true;
  }

  stopSfx(): void {
    this.driver.stopSfx();
    this.sfxActive = [];
  }

  /** Рендерит следующий блок микса (музыка + SFX) в Float32 L/R. */
  render(count: number): RenderedAudioChunk {
    const n = Math.max(0, Math.floor(count));
    const left = new Float32Array(n);
    const right = new Float32Array(n);
    const hasMusic = this.driver.state().musicSongId !== null;
    if (hasMusic && this.musicPaused) {
      return { left, right, done: false };
    }
    if (n > 0) {
      const endSample = this.renderedSamples + n;
      let guard = 0;
      // Команды драйвера привязаны к абсолютным сэмплам; досрочно планируем только нужные кадры.
      while (
        frameStartSample(this.scheduledFrames, this.sampleRate, this.cyclesPerFrame) < endSample &&
        guard++ < 10000
      ) {
        this.hardware.schedule(this.driver.scheduleFrame(this.scheduledFrames));
        this.scheduledFrames++;
      }
      this.hardware.renderBlockInto(left, right, n);
      this.renderedSamples = endSample;
      for (let i = 0; i < n; i++) {
        left[i] = softLimitSample(left[i] * this.masterVolume);
        right[i] = softLimitSample(right[i] * this.masterVolume);
      }
      this.pruneSfx();
    }
    return { left, right, done: !hasMusic && this.sfxActive.length === 0 };
  }
}

export interface BrowserAudioOutput {
  context: AudioContext;
  resume(): Promise<void>;
  close(): Promise<void>;
  readonly node: AudioNode;
  readonly mode: "worklet" | "audio-buffer";
}

const AUDIO_WORKLET_SOURCE = `
class RemakeAudioProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.capacity = Math.max(Math.round(sampleRate * 4), 8192);
    this.left = new Float32Array(this.capacity);
    this.right = new Float32Array(this.capacity);
    this.readIndex = 0;
    this.writeIndex = 0;
    this.size = 0;
    this.port.onmessage = (event) => {
      const data = event.data;
      if (!data || data.type !== "pcm") return;
      const left = new Float32Array(data.left);
      const right = new Float32Array(data.right);
      const frames = Math.min(left.length, right.length);
      for (let i = 0; i < frames; i++) {
        if (this.size >= this.capacity) {
          this.readIndex = (this.readIndex + 1) % this.capacity;
          this.size--;
        }
        this.left[this.writeIndex] = left[i];
        this.right[this.writeIndex] = right[i];
        this.writeIndex = (this.writeIndex + 1) % this.capacity;
        this.size++;
      }
    };
  }
  process(inputs, outputs) {
    const output = outputs[0];
    if (!output || output.length === 0) return true;
    const outL = output[0];
    const outR = output.length > 1 ? output[1] : outL;
    for (let i = 0; i < outL.length; i++) {
      if (this.size > 0) {
        outL[i] = this.left[this.readIndex];
        if (outR !== outL) outR[i] = this.right[this.readIndex];
        this.readIndex = (this.readIndex + 1) % this.capacity;
        this.size--;
      } else {
        outL[i] = 0;
        if (outR !== outL) outR[i] = 0;
      }
    }
    return true;
  }
}
registerProcessor("remake-audio-processor", RemakeAudioProcessor);
`;

/** Создаёт AudioContext (желательно заранее, чтобы AudioEngine использовал его sampleRate). */
export function createBrowserAudioContext(sampleRate = 44100): AudioContext {
  const Ctor =
    (globalThis as unknown as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext })
      .AudioContext ??
    (globalThis as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) throw new Error("WebAudio AudioContext недоступен в этом окружении");
  try {
    return new Ctor({ sampleRate, latencyHint: "interactive" });
  } catch {
    return new Ctor();
  }
}

/**
 * Подключает AudioEngine к WebAudio через AudioWorkletNode (основной путь)
 * с fallback на ScriptProcessorNode только если AudioWorklet недоступен.
 * PCM-чанки синтезируются на главном потоке и передаются в worklet-кольцевой буфер.
 */
export async function attachBrowserAudioOutput(
  engine: AudioEngine,
  options: { bufferSize?: number; context?: AudioContext } = {},
): Promise<BrowserAudioOutput> {
  const context = options.context ?? createBrowserAudioContext(engine.sampleRate);
  const chunkSize = Math.max(512, Math.round(options.bufferSize ?? 1024));
  const targetQueued = Math.round(engine.sampleRate * 0.25);
  let queued = 0;
  let lastPump = performance.now();
  let timer: ReturnType<typeof setInterval> | null = null;

  const canUseWorklet =
    typeof context.audioWorklet !== "undefined" &&
    typeof globalThis.AudioWorkletNode !== "undefined" &&
    typeof Blob !== "undefined" &&
    typeof URL !== "undefined";

  if (canUseWorklet) {
    try {
      const blob = new Blob([AUDIO_WORKLET_SOURCE], { type: "application/javascript" });
      const moduleUrl = URL.createObjectURL(blob);
      try {
        await context.audioWorklet.addModule(moduleUrl);
      } finally {
        URL.revokeObjectURL(moduleUrl);
      }
      const node = new AudioWorkletNode(context, "remake-audio-processor", {
        numberOfInputs: 0,
        numberOfOutputs: 1,
        outputChannelCount: [2],
      });
      node.connect(context.destination);
      const pump = () => {
        if (context.state !== "running") {
          lastPump = performance.now();
          return;
        }
        const now = performance.now();
        const elapsedSeconds = Math.max(0, (now - lastPump) / 1000);
        lastPump = now;
        queued = Math.max(0, queued - elapsedSeconds * engine.sampleRate);
        let guard = 0;
        while (queued < targetQueued && guard++ < 8) {
          const chunk = engine.render(chunkSize);
          if (chunk.left.length === 0) break;
          const left = chunk.left.slice();
          const right = chunk.right.slice();
          node.port.postMessage(
            { type: "pcm", left: left.buffer, right: right.buffer },
            [left.buffer, right.buffer],
          );
          queued += left.length;
        }
      };
      timer = setInterval(pump, 10);
      return {
        context,
        node,
        mode: "worklet",
        resume: async () => {
          if (context.state === "suspended") await context.resume();
          lastPump = performance.now();
          pump();
        },
        close: async () => {
          if (timer) clearInterval(timer);
          timer = null;
          try {
            node.disconnect();
          } catch {
            // ignore
          }
          if (context.state !== "closed") await context.close();
        },
      };
    } catch (error) {
      console.warn("AudioWorklet недоступен, используется fallback ScriptProcessorNode:", error);
    }
  }

  // Fallback без ScriptProcessorNode: заранее рендерим PCM-чанки в AudioBuffer
  // и планируем их через AudioBufferSourceNode (работает в любом WebAudio, в т.ч. file://).
  const gain = context.createGain();
  gain.connect(context.destination);
  const scheduleChunk = Math.max(1024, chunkSize * 2);
  const scheduleAheadSeconds = 0.4;
  let nextStartTime = 0;

  const pumpBuffers = () => {
    if (context.state !== "running") return;
    const now = context.currentTime;
    if (nextStartTime < now) nextStartTime = now + 0.05;
    if (nextStartTime - now > scheduleAheadSeconds * 3) return;
    let guard = 0;
    while (nextStartTime - now < scheduleAheadSeconds && guard++ < 8) {
      const chunk = engine.render(scheduleChunk);
      if (chunk.left.length === 0) break;
      const buffer = context.createBuffer(2, chunk.left.length, engine.sampleRate);
      buffer.copyToChannel(new Float32Array(chunk.left), 0);
      buffer.copyToChannel(new Float32Array(chunk.right), 1);
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(gain);
      const startAt = Math.max(nextStartTime, now + 0.02);
      source.start(startAt);
      nextStartTime = startAt + buffer.duration;
    }
  };
  timer = setInterval(pumpBuffers, 50);
  return {
    context,
    node: gain,
    mode: "audio-buffer",
    resume: async () => {
      if (context.state === "suspended") await context.resume();
      pumpBuffers();
    },
    close: async () => {
      if (timer) clearInterval(timer);
      timer = null;
      try {
        gain.disconnect();
      } catch {
        // ignore
      }
      if (context.state !== "closed") await context.close();
    },
  };
}
