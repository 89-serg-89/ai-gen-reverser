// Этап 9.4 + 12.2: модели YM2612/SN76489 перенесены в браузерное звуковое
// железо Runtime (`packages/runtime/src/core/genesis-audio-hardware.ts`);
// этот модуль оставлен для импорта по подпути runtime.
export {
  Ym2612,
  YM_NATIVE_SAMPLE_RATE,
  YM_CHANNELS,
  YM_OPERATORS,
} from "./genesis-audio-hardware.js";
export type {
  Ym2612 as Ym2612Instance,
  Ym2612Options,
  Ym2612Summary,
  YmChannelState,
  YmOperatorState,
} from "./genesis-audio-hardware.js";
