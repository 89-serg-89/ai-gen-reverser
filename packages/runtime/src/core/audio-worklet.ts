// Этап 12.2: AudioWorklet для браузерного звукового железа Genesis.
// `createGenesisAudioWorkletSource` собирает самодостаточный модуль ворклета:
// в него встраивается исходный код фабрики `createGenesisAudioCore` (YM2612,
// SN76489, DAC, тракт с покадровым аккумулятором и захватом PCM), поэтому
// синтез идёт в потоке AudioWorklet без дублирования моделей и без Node/DOM.

import type { AudioCommand } from "./genesis-audio-core.js";
import {
  buildCapturedPcm,
  GENESIS_DEFAULT_AUDIO_SAMPLE_RATE,
  type CapturedPcm,
} from "./genesis-audio-hardware.js";
import { createGenesisAudioCore } from "./genesis-audio-core.js";

export const GENESIS_AUDIO_WORKLET_PROCESSOR = "genesis-audio-processor";

export interface GenesisAudioWorkletConfig {
  sampleRate?: number;
  cyclesPerFrame?: number;
  captureAudio?: boolean;
  captureInitialCapacity?: number;
  ymClockHz?: number;
}

export interface GenesisAudioWorkletMessage {
  type: "schedule" | "reset" | "capture" | "clear-capture" | "set-capture";
  id?: number;
  commands?: AudioCommand[];
  config?: GenesisAudioWorkletConfig;
  captureAudio?: boolean;
}

/**
 * Исходный код модуля AudioWorklet (ES-модуль без импортов): регистрирует
 * процессор `processorName`, принимает команды (`schedule`/`reset`/`capture`)
 * и рендерит YM2612+SN76489+DAC в выходные каналы.
 */
export function createGenesisAudioWorkletSource(
  processorName = GENESIS_AUDIO_WORKLET_PROCESSOR,
): string {
  if (typeof processorName !== "string" || processorName.length === 0) {
    throw new Error("processorName must be a non-empty string");
  }
  const factorySource = createGenesisAudioCore.toString();
  return `(function () {
  "use strict";
  const core = (${factorySource})();
  const PROCESSOR_NAME = ${JSON.stringify(processorName)};
  class GenesisAudioProcessor extends AudioWorkletProcessor {
    constructor(options) {
      super();
      const config = options && options.processorOptions ? options.processorOptions : {};
      this._config = config;
      this._globalSampleRate =
        typeof sampleRate === "number" && sampleRate > 0 ? sampleRate : ${GENESIS_DEFAULT_AUDIO_SAMPLE_RATE};
      this._hardware = null;
      this._createHardware(config);
      this.port.onmessage = (event) => this._onMessage(event && event.data ? event.data : {});
    }
    _createHardware(config) {
      const cfg = config || {};
      const hardwareOptions = {
        sampleRate: this._globalSampleRate,
        renderAudio: true,
        captureAudio: cfg.captureAudio === true,
      };
      if (cfg.cyclesPerFrame !== undefined) hardwareOptions.cyclesPerFrame = cfg.cyclesPerFrame;
      if (cfg.ymClockHz !== undefined) hardwareOptions.ymClockHz = cfg.ymClockHz;
      if (cfg.captureInitialCapacity !== undefined) hardwareOptions.captureInitialCapacity = cfg.captureInitialCapacity;
      this._hardware = new core.GenesisAudioHardware(hardwareOptions);
    }
    _onMessage(data) {
      const id = data && typeof data.id === "number" ? data.id : undefined;
      try {
        switch (data.type) {
          case "schedule": {
            this._hardware.schedule(Array.isArray(data.commands) ? data.commands : []);
            this.port.postMessage({ type: "scheduled", id, pending: this._hardware.pendingCommands });
            return;
          }
          case "reset": {
            const config = Object.assign({}, this._config || {}, data.config || {});
            this._config = config;
            this._createHardware(config);
            this.port.postMessage({ type: "reset", id });
            return;
          }
          case "set-capture": {
            this._hardware.setCaptureAudio(data.captureAudio === true);
            this.port.postMessage({ type: "capture-mode", id, captureAudio: this._hardware.captureAudio });
            return;
          }
          case "clear-capture": {
            this._hardware.resetCapture();
            this.port.postMessage({ type: "capture-cleared", id });
            return;
          }
          case "capture": {
            const pcm = this._hardware.getCapturedPcm();
            const message = {
              type: "capture",
              id,
              sampleRate: this._hardware.sampleRate,
              channels: 2,
              frames: this._hardware.capturedFrames,
              bytes: pcm.length * 2,
              pcm: pcm.buffer,
            };
            this.port.postMessage(message, [pcm.buffer]);
            return;
          }
          default:
            this.port.postMessage({ type: "error", id, message: "unknown message type " + String(data.type) });
        }
      } catch (error) {
        this.port.postMessage({
          type: "error",
          id,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
    process(inputs, outputs) {
      const output = outputs && outputs[0];
      if (!output || output.length === 0) return true;
      const outL = output[0];
      const outR = output.length > 1 ? output[1] : outL;
      if (!outL || outL.length === 0) return true;
      if (outR === outL) {
        const scratch = new Float32Array(outL.length);
        this._hardware.renderBlockInto(outL, scratch, outL.length);
      } else {
        this._hardware.renderBlockInto(outL, outR, outL.length);
      }
      return true;
    }
  }
  registerProcessor(PROCESSOR_NAME, GenesisAudioProcessor);
})();
`;
}

export interface GenesisAudioWorkletOptions extends GenesisAudioWorkletConfig {
  processorName?: string;
  context?: AudioContext;
  /**
   * URL статического модуля ворклета (например, `./genesis-audio-worklet.js`).
   * Если задан, Blob не создаётся и работает CSP `script-src 'self'`;
   * по умолчанию модуль грузится из Blob URL (нужен `script-src blob:`).
   */
  moduleUrl?: string;
  /** Подключить AudioWorkletNode к context.destination (по умолчанию true). */
  connect?: boolean;
  /** Не закрывать context при close() (по умолчанию внешний context сохраняется, собственный — закрывается). */
  keepContextOpen?: boolean;
}

export interface GenesisAudioWorkletOutput {
  readonly context: AudioContext;
  readonly node: AudioWorkletNode;
  readonly processorName: string;
  /** Фактическая частота AudioContext (совпадает с частотой синтеза в ворклете). */
  readonly sampleRate: number;
  readonly mode: "worklet";
  schedule(commands: AudioCommand[]): void;
  reset(config?: GenesisAudioWorkletConfig): void;
  setCaptureAudio(enabled: boolean): void;
  clearCapture(): void;
  capture(): Promise<CapturedPcm>;
  resume(): Promise<void>;
  close(): Promise<void>;
}

function createAudioContextWithRate(sampleRate: number): AudioContext {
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
 * Подключает браузерное звуковое железо Genesis к WebAudio через AudioWorklet.
 * Синтез (YM2612 + PSG + DAC), приём команд по осям сэмплов и запись PCM
 * выполняются внутри AudioWorkletProcessor; главный поток только планирует
 * команды и забирает захваченный PCM.
 */
export async function attachGenesisAudioWorklet(
  options: GenesisAudioWorkletOptions = {},
): Promise<GenesisAudioWorkletOutput> {
  const processorName = options.processorName ?? GENESIS_AUDIO_WORKLET_PROCESSOR;
  const requestedSampleRate = options.sampleRate ?? GENESIS_DEFAULT_AUDIO_SAMPLE_RATE;
  if (!Number.isFinite(requestedSampleRate) || requestedSampleRate <= 0) {
    throw new Error("sampleRate must be a positive number");
  }
  if (
    options.moduleUrl !== undefined &&
    (typeof options.moduleUrl !== "string" || options.moduleUrl.length === 0)
  ) {
    throw new Error("moduleUrl must be a non-empty string");
  }
  const ownsContext = options.context === undefined;
  const context = options.context ?? createAudioContextWithRate(requestedSampleRate);
  const effectiveSampleRate =
    typeof context.sampleRate === "number" && context.sampleRate > 0
      ? context.sampleRate
      : requestedSampleRate;
  const needsBlob = options.moduleUrl === undefined;
  if (
    typeof context.audioWorklet === "undefined" ||
    typeof globalThis.AudioWorkletNode === "undefined" ||
    (needsBlob && (typeof Blob === "undefined" || typeof URL === "undefined"))
  ) {
    if (ownsContext) {
      try {
        if (context.state !== "closed") await context.close();
      } catch {
        // ignore
      }
    }
    throw new Error("AudioWorklet недоступен в этом окружении");
  }
  let node: AudioWorkletNode;
  try {
    if (needsBlob) {
      const blob = new Blob([createGenesisAudioWorkletSource(processorName)], {
        type: "application/javascript",
      });
      const moduleUrl = URL.createObjectURL(blob);
      try {
        await context.audioWorklet.addModule(moduleUrl);
      } finally {
        URL.revokeObjectURL(moduleUrl);
      }
    } else {
      await context.audioWorklet.addModule(options.moduleUrl as string);
    }
    const processorOptions: GenesisAudioWorkletConfig = {
      sampleRate: effectiveSampleRate,
      cyclesPerFrame: options.cyclesPerFrame,
      captureAudio: options.captureAudio === true,
      captureInitialCapacity: options.captureInitialCapacity,
      ymClockHz: options.ymClockHz,
    };
    node = new AudioWorkletNode(context, processorName, {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [2],
      processorOptions,
    });
  } catch (error) {
    if (ownsContext) {
      try {
        if (context.state !== "closed") await context.close();
      } catch {
        // ignore
      }
    }
    throw error;
  }
  if (options.connect !== false) node.connect(context.destination);

  let nextRequestId = 1;
  const pending = new Map<
    number,
    { resolve: (value: CapturedPcm) => void; reject: (error: Error) => void }
  >();
  const port = node.port;
  port.onmessage = (event: MessageEvent) => {
    const data = event.data as {
      type?: string;
      id?: number;
      sampleRate?: number;
      channels?: 2;
      frames?: number;
      bytes?: number;
      pcm?: ArrayBuffer;
      message?: string;
    } | null;
    if (!data || typeof data !== "object") return;
    if (data.type === "capture" && typeof data.id === "number") {
      const waiter = pending.get(data.id);
      if (!waiter) return;
      pending.delete(data.id);
      const pcm = data.pcm instanceof ArrayBuffer ? new Int16Array(data.pcm) : new Int16Array(0);
      waiter.resolve(buildCapturedPcm(data.sampleRate ?? effectiveSampleRate, pcm));
      return;
    }
    if (data.type === "error" && typeof data.id === "number") {
      const waiter = pending.get(data.id);
      if (waiter) {
        pending.delete(data.id);
        waiter.reject(new Error(data.message ?? "AudioWorklet error"));
      }
    }
  };

  return {
    context,
    node,
    processorName,
    sampleRate: effectiveSampleRate,
    mode: "worklet",
    schedule(commands: AudioCommand[]): void {
      port.postMessage({ type: "schedule", commands } satisfies GenesisAudioWorkletMessage);
    },
    reset(config: GenesisAudioWorkletConfig = {}): void {
      port.postMessage({ type: "reset", config } satisfies GenesisAudioWorkletMessage);
    },
    setCaptureAudio(enabled: boolean): void {
      port.postMessage({
        type: "set-capture",
        captureAudio: enabled === true,
      } satisfies GenesisAudioWorkletMessage);
    },
    clearCapture(): void {
      port.postMessage({ type: "clear-capture" } satisfies GenesisAudioWorkletMessage);
    },
    capture(): Promise<CapturedPcm> {
      const id = nextRequestId++;
      return new Promise<CapturedPcm>((resolve, reject) => {
        pending.set(id, { resolve, reject });
        port.postMessage({ type: "capture", id } satisfies GenesisAudioWorkletMessage);
      });
    },
    async resume(): Promise<void> {
      if (context.state === "suspended") await context.resume();
    },
    async close(): Promise<void> {
      for (const waiter of pending.values()) {
        waiter.reject(new Error("AudioWorklet closed"));
      }
      pending.clear();
      try {
        node.disconnect();
      } catch {
        // ignore
      }
      const shouldCloseContext =
        options.keepContextOpen === false ||
        (ownsContext && options.keepContextOpen !== true);
      if (shouldCloseContext && context.state !== "closed") {
        await context.close();
      }
    },
  };
}
