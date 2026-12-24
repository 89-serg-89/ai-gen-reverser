// Этап 9.4 + 12.2: модели YM2612/SN76489 перенесены в браузерное звуковое
// железо Runtime (`packages/runtime/src/core/genesis-audio-hardware.ts`);
// этот модуль оставлен для импорта по подпути runtime.
export {
  Sn76489,
  PSG_CLOCK_HZ,
  PSG_CHANNELS,
} from "./genesis-audio-hardware.js";
export type {
  Sn76489 as Sn76489Instance,
  Sn76489Channel,
  Sn76489Summary,
} from "./genesis-audio-hardware.js";
