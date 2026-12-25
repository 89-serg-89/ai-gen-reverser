// Этап 12.4: воспроизведение PCM звукового HLE-железа в режиме точной копии.
// Чистая очередь (детерминированный ring buffer) + браузерный адаптер на ScriptProcessorNode
// (без AudioWorklet/Blob — совместимо с CSP `script-src 'self'`).

import type { GenesisAudioHardware } from "../core/genesis-audio-hardware.js";

/** Кольцевой буфер stereo Float32 (L/R чередуются) с отбрасыванием переполнения. */
export class NativeAudioQueue {
  private readonly samples: Float32Array;
  private readIndex = 0;
  private writeIndex = 0;
  private count = 0;
  droppedFrames = 0;

  constructor(capacityFrames = 44100) {
    if (!Number.isInteger(capacityFrames) || capacityFrames < 64) {
      throw new Error("NativeAudioQueue capacityFrames must be an integer >= 64");
    }
    this.samples = new Float32Array(capacityFrames * 2);
  }

  get capacityFrames(): number {
    return this.samples.length / 2;
  }

  get availableFrames(): number {
    return this.count;
  }

  clear(): void {
    this.readIndex = 0;
    this.writeIndex = 0;
    this.count = 0;
    this.droppedFrames = 0;
  }

  /** Добавляет interleaved Int16 stereo PCM (L,R,L,R...), конвертируя в Float32 [-1,1]. */
  pushInt16(pcm: Int16Array): void {
    if (pcm.length === 0) return;
    if ((pcm.length & 1) !== 0) throw new Error("PCM must be interleaved stereo Int16 (even length)");
    const capacity = this.samples.length;
    let frames = pcm.length >> 1;
    if (frames > this.capacityFrames) {
      const skip = frames - this.capacityFrames;
      pcm = pcm.subarray(skip * 2);
      this.droppedFrames += skip;
      frames = this.capacityFrames;
    }
    if (this.count + frames > this.capacityFrames) {
      const drop = this.count + frames - this.capacityFrames;
      this.readIndex = (this.readIndex + drop * 2) % capacity;
      this.count -= drop;
      this.droppedFrames += drop;
    }
    for (let i = 0; i < frames * 2; i++) {
      this.samples[this.writeIndex] = (pcm[i] ?? 0) / 32768;
      this.writeIndex = (this.writeIndex + 1) % capacity;
    }
    this.count += frames;
  }

  /** Читает до count кадров в L/R (недостающее заполняется нулями). Возвращает число записанных кадров. */
  read(left: Float32Array, right: Float32Array, count: number): number {
    const frames = Math.max(0, Math.min(count, left.length, right.length));
    const capacity = this.samples.length;
    let written = 0;
    for (; written < frames && this.count > 0; written++) {
      left[written] = this.samples[this.readIndex] ?? 0;
      right[written] = this.samples[this.readIndex + 1] ?? 0;
      this.readIndex = (this.readIndex + 2) % capacity;
      this.count--;
    }
    for (let i = written; i < frames; i++) {
      left[i] = 0;
      right[i] = 0;
    }
    return written;
  }
}

export interface NativeAudioOutput {
  readonly queue: NativeAudioQueue;
  readonly sampleRate: number;
  readonly context: AudioContext;
  pushPcm(pcm: Int16Array): void;
  resume(): Promise<void>;
  close(): void;
  state(): "suspended" | "running" | "closed";
}

interface ScriptProcessorLike {
  connect(destination: unknown): void;
  disconnect(): void;
  onaudioprocess:
    | ((event: { outputBuffer: { getChannelData(channel: number): Float32Array; length: number } }) => void)
    | null;
}

/**
 * Подключает очередь к WebAudio через ScriptProcessorNode (без сети/ворклетов).
 * Возвращает null, если WebAudio недоступен — режим точной копии остаётся без звука.
 */
export function attachNativeAudioOutput(
  context?: AudioContext,
  options: { capacityFrames?: number; bufferSize?: number } = {},
): NativeAudioOutput | null {
  const Ctor =
    (globalThis as unknown as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext })
      .AudioContext ??
    (globalThis as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  const ctx = context ?? (typeof Ctor === "function" ? (() => {
    try {
      return new Ctor();
    } catch {
      return null;
    }
  })() : null);
  if (!ctx) return null;
  const createScriptProcessor = (ctx as unknown as { createScriptProcessor?: (bufferSize: number, inputs: number, outputs: number) => ScriptProcessorLike }).createScriptProcessor;
  if (typeof createScriptProcessor !== "function") return null;
  const bufferSize = options.bufferSize ?? 2048;
  const queue = new NativeAudioQueue(options.capacityFrames ?? 44100);
  let node: ScriptProcessorLike;
  try {
    node = createScriptProcessor.call(ctx, bufferSize, 0, 2);
  } catch {
    return null;
  }
  node.onaudioprocess = (event) => {
    const buffer = event.outputBuffer;
    const left = buffer.getChannelData(0);
    const right = buffer.getChannelData(1);
    queue.read(left, right, buffer.length);
  };
  try {
    node.connect(ctx.destination);
  } catch {
    return null;
  }
  return {
    queue,
    sampleRate: ctx.sampleRate,
    context: ctx,
    pushPcm(pcm: Int16Array): void {
      queue.pushInt16(pcm);
    },
    resume: async () => {
      if (ctx.state === "suspended") await ctx.resume();
    },
    close: () => {
      node.onaudioprocess = null;
      try {
        node.disconnect();
      } catch {
        // ignore
      }
      if (ctx.state !== "closed") void ctx.close().catch(() => undefined);
    },
    state: () => ctx.state as "suspended" | "running" | "closed",
  };
}

/** Забирает накопленный PCM у звукового железа HLE и пишет его в очередь воспроизведения. */
export function pumpNativeAudio(audio: GenesisAudioHardware, output: NativeAudioOutput | null): void {
  if (!audio.captureAudio) return;
  const pcm = audio.getCapturedPcm();
  audio.resetCapture();
  if (output && pcm.length > 0) output.pushPcm(pcm);
}
