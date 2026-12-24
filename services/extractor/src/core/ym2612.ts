// Этап 9.4 + 12.2: YM2612 перенесён в браузерное звуковое железо Runtime
// (`packages/runtime/src/core/genesis-audio-hardware.ts`); Extractor
// реэкспортирует модель для эмулятора/HLE/тестов.
export {
  Ym2612,
  YM_NATIVE_SAMPLE_RATE,
  YM_CHANNELS,
  YM_OPERATORS,
} from "@ai-gen-reverser/runtime/core/genesis-audio-hardware.js";
export type {
  Ym2612 as Ym2612Instance,
  Ym2612Options,
  Ym2612Summary,
  YmChannelState,
  YmOperatorState,
} from "@ai-gen-reverser/runtime/core/genesis-audio-hardware.js";
