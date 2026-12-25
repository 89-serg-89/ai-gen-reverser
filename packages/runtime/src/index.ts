// Публичный API браузерного движка (без Node-зависимостей).
export * from "./core/audio-synth.js";
export * from "./core/vdp.js";
export * from "./core/genesis-region.js";
export * from "./core/genesis-controller.js";
export * from "./core/genesis-sram.js";
export * from "./core/audio-worklet.js";
export * from "./core/sound-driver-hle.js";
export * from "./core/genesis-sound.js";
export * from "./core/hle-genesis.js";
export * from "./core/native-core-wasm.js";
export * from "./core/native-core-session.js";
export * from "./remake/native-assets.js";
export * from "./remake/native-audio.js";
export * from "./remake/native-headless.js";
export {
  GenesisAudioHardware,
  Ym2612,
  Sn76489,
  YM_NATIVE_SAMPLE_RATE,
  YM_CHANNELS,
  YM_OPERATORS,
  GENESIS_M68K_CLOCK_HZ,
  GENESIS_DEFAULT_AUDIO_SAMPLE_RATE,
  GENESIS_DEFAULT_CYCLES_PER_FRAME,
  frameStartSample,
  samplesForCycles,
  pcmToBase64,
  buildCapturedPcm,
} from "./core/genesis-audio-hardware.js";
export type {
  CapturedPcm,
  GenesisAudioHardwareChip,
  GenesisAudioHardwareOptions,
  AudioHardwareSummary,
  AudioCommand,
  RenderedAudioBlock,
  Ym2612Chip,
  Sn76489Chip,
  Ym2612 as Ym2612Instance,
  Sn76489 as Sn76489Instance,
  Ym2612Options,
  Ym2612Summary,
  YmChannelState,
  YmOperatorState,
  Sn76489Channel,
  Sn76489Summary,
  GenesisAudioCore,
} from "./core/genesis-audio-hardware.js";
export * from "./remake/audio-runtime.js";
export * from "./remake/entity-renderer.js";
export * from "./remake/game-adapter.js";
export * from "./remake/game-hooks.js";
export * from "./remake/game-loop.js";
export * from "./remake/game-runtime.js";
export * from "./remake/input.js";
export * from "./remake/level-renderer.js";
export * from "./remake/level-runtime.js";
export * from "./remake/overlay.js";
export * from "./remake/pack-loader.js";
export * from "./remake/renderer.js";
export * from "./remake/sprite-runtime.js";
