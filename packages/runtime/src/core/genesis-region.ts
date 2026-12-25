// Этап 12.3: региональный тайминг Genesis (NTSC/PAL) для Runtime и HLE/эмулятора.
// Браузерно-безопасный модуль без Node-builtins.
// Этап 12.6: точные границы кадров как в Genesis Plus GX: 3420 MCLK/строка,
// 68k = MCLK/7 => NTSC 262 строки = ceil(262*3420/7) = 128006 тактов, PAL 313 = 152923.

export const GENESIS_REGIONS = ["ntsc", "pal"] as const;
export type GenesisRegion = (typeof GENESIS_REGIONS)[number];

/** Номинальные 488 тактов/строку (упрощённая сетка 12.3; оставлено для совместимости). */
export const GENESIS_CYCLES_PER_LINE = 488;
export const GENESIS_MCLKS_PER_LINE = 3420;
export const GENESIS_M68K_CLOCK_DIVIDER = 7;
export const GENESIS_NTSC_LINES = 262;
export const GENESIS_PAL_LINES = 313;
/** Тактов M68k на кадр NTSC: ceil(262 * 3420 / 7) = 128006 (GPGX: 128005.71). */
export const GENESIS_NTSC_CYCLES_PER_FRAME = 128006;
/** Тактов M68k на кадр PAL: ceil(313 * 3420 / 7) = 152923 (GPGX: 152922.86). */
export const GENESIS_PAL_CYCLES_PER_FRAME = 152923;
/** Алиас для NTSC по умолчанию (совместимость с прежними константами). */
export const GENESIS_DEFAULT_CYCLES_PER_FRAME = GENESIS_NTSC_CYCLES_PER_FRAME;
/** Этап 12.6: стартовый сдвиг CPU в кадре 0 как в GPGX gen_reset (112026 + 40 тактов reset). */
export const GENESIS_NTSC_RESET_CYCLES = 112066;
/** Этап 12.6: первый порог bus-refresh GPGX после reset (784896 MCLK / 7). */
export const GENESIS_NTSC_RESET_REFRESH_CYCLES = 112128;
/** PAL: (313-192+159-27)*3420 + 1004 MCLK -> 123752, +40 тактов reset exception. */
export const GENESIS_PAL_RESET_CYCLES = 123792;
export const GENESIS_PAL_RESET_REFRESH_CYCLES = 123904;

export const GENESIS_NTSC_MCLK_HZ = 53693175;
export const GENESIS_PAL_MCLK_HZ = 53203424;

export function isGenesisRegion(value: unknown): value is GenesisRegion {
  return value === "ntsc" || value === "pal";
}

export function normalizeGenesisRegion(value: unknown): GenesisRegion {
  if (value === undefined || value === null) return "ntsc";
  if (!isGenesisRegion(value)) {
    throw new Error("region must be 'ntsc' or 'pal'");
  }
  return value;
}

/** Тактов M68k на кадр для региона (точные границы GPGX, округлённые вверх). */
export function cyclesPerFrameForRegion(region: GenesisRegion): number {
  return region === "pal" ? GENESIS_PAL_CYCLES_PER_FRAME : GENESIS_NTSC_CYCLES_PER_FRAME;
}

export function linesPerFrameForRegion(region: GenesisRegion): number {
  return region === "pal" ? GENESIS_PAL_LINES : GENESIS_NTSC_LINES;
}

/** Граница строки n (в тактах M68k от начала кадра) по сетке GPGX: ceil(n * 3420 / 7). */
export function lineBoundaryCycles(lineIndex: number): number {
  return Math.ceil((lineIndex * GENESIS_MCLKS_PER_LINE) / GENESIS_M68K_CLOCK_DIVIDER);
}

/** Номинальная частота кадров региона по принятому таймингу проекта (для справок/статуса). */
export function nominalFpsForRegion(region: GenesisRegion): number {
  const mclk = region === "pal" ? GENESIS_PAL_MCLK_HZ : GENESIS_NTSC_MCLK_HZ;
  const cyclesPerFrame = cyclesPerFrameForRegion(region);
  return (mclk / 7) / cyclesPerFrame;
}
