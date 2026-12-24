// Этап 9.4 + 12.2: SN76489 перенесён в браузерное звуковое железо Runtime
// (`packages/runtime/src/core/genesis-audio-hardware.ts`); Extractor
// реэкспортирует модель для эмулятора/HLE/тестов.
export {
  Sn76489,
  PSG_CLOCK_HZ,
  PSG_CHANNELS,
} from "@ai-gen-reverser/runtime/core/genesis-audio-hardware.js";
export type {
  Sn76489 as Sn76489Instance,
  Sn76489Channel,
  Sn76489Summary,
} from "@ai-gen-reverser/runtime/core/genesis-audio-hardware.js";
