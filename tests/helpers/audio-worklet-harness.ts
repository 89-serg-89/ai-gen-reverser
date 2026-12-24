import { createGenesisAudioWorkletSource, GENESIS_AUDIO_WORKLET_PROCESSOR } from "@ai-gen-reverser/runtime/core/audio-worklet.js";

export interface GenesisAudioWorkletHarness {
  messages: Array<Record<string, unknown>>;
  transfers: Array<unknown[] | undefined>;
  processors: Map<string, new (options?: { processorOptions?: Record<string, unknown> }) => {
    port: {
      onmessage: (event: { data: Record<string, unknown> }) => void;
      postMessage: (message: Record<string, unknown>, transfer?: unknown[]) => void;
    };
    process: (inputs: unknown, outputs: Float32Array[][]) => boolean;
  }>;
  create(processorOptions?: Record<string, unknown>): {
    port: {
      onmessage: (event: { data: Record<string, unknown> }) => void;
      postMessage: (message: Record<string, unknown>, transfer?: unknown[]) => void;
    };
    process: (inputs: unknown, outputs: Float32Array[][]) => boolean;
  };
}

/**
 * Минимальная симуляция AudioWorkletGlobalScope для тестов: выполняет
 * сгенерированный исходник процессора в `new Function` окружении с фейковым
 * `AudioWorkletProcessor`, `registerProcessor` и `sampleRate`.
 */
export function genesisAudioWorklet(
  sampleRate = 44100,
  options: { processorOptions?: Record<string, unknown> } = {},
): GenesisAudioWorkletHarness {
  const messages: Array<Record<string, unknown>> = [];
  const transfers: Array<unknown[] | undefined> = [];
  const processors = new Map<string, any>();
  class FakeAudioWorkletProcessor {
    port = {
      onmessage: null as ((event: { data: Record<string, unknown> }) => void) | null,
      postMessage: (message: Record<string, unknown>, transfer?: unknown[]) => {
        messages.push(message);
        transfers.push(transfer);
      },
    };
  }
  const registerProcessor = (name: string, ctor: unknown) => {
    processors.set(name, ctor);
  };
  const execute = new Function(
    "AudioWorkletProcessor",
    "registerProcessor",
    "sampleRate",
    createGenesisAudioWorkletSource(),
  ) as (
    base: typeof FakeAudioWorkletProcessor,
    register: (name: string, ctor: unknown) => void,
    rate: number,
  ) => void;
  execute(FakeAudioWorkletProcessor, registerProcessor, sampleRate);
  const ProcessorCtor = processors.get(GENESIS_AUDIO_WORKLET_PROCESSOR);
  if (!ProcessorCtor) {
    throw new Error("AudioWorklet processor was not registered");
  }
  return {
    messages,
    transfers,
    processors,
    create(processorOptions = options.processorOptions ?? {}) {
      return new ProcessorCtor({ processorOptions });
    },
  };
}
