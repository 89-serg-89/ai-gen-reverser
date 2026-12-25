// Этап 12.3: региональный тайминг Genesis (NTSC/PAL) для Runtime и HLE/эмулятора.
// Браузерно-безопасный модуль без Node-builtins.
// Модель приближённая (как VDP/эмулятор проекта): 488 тактов M68k на строку,
// NTSC — 262 строки (127856 тактов/кадр), PAL — 313 строк (152744 такта/кадр).

export const GENESIS_REGIONS = ["ntsc", "pal"] as const;
export type GenesisRegion = (typeof GENESIS_REGIONS)[number];

export const GENESIS_CYCLES_PER_LINE = 488;
export const GENESIS_NTSC_LINES = 262;
export const GENESIS_PAL_LINES = 313;
/** Тактов M68k на кадр NTSC (488 * 262). */
export const GENESIS_NTSC_CYCLES_PER_FRAME = GENESIS_CYCLES_PER_LINE * GENESIS_NTSC_LINES;
/** Тактов M68k на кадр PAL (488 * 313). */
export const GENESIS_PAL_CYCLES_PER_FRAME = GENESIS_CYCLES_PER_LINE * GENESIS_PAL_LINES;
/** Алиас для NTSC по умолчанию (совместимость с прежними константами). */
export const GENESIS_DEFAULT_CYCLES_PER_FRAME = GENESIS_NTSC_CYCLES_PER_FRAME;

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

/** Тактов M68k на кадр для региона (детерминированная приближённая сетка 488 тактов/строка). */
export function cyclesPerFrameForRegion(region: GenesisRegion): number {
  return region === "pal" ? GENESIS_PAL_CYCLES_PER_FRAME : GENESIS_NTSC_CYCLES_PER_FRAME;
}

export function linesPerFrameForRegion(region: GenesisRegion): number {
  return region === "pal" ? GENESIS_PAL_LINES : GENESIS_NTSC_LINES;
}

/** Номинальная частота кадров региона по принятому таймингу проекта (для справок/статуса). */
export function nominalFpsForRegion(region: GenesisRegion): number {
  const mclk = region === "pal" ? GENESIS_PAL_MCLK_HZ : GENESIS_NTSC_MCLK_HZ;
  const cyclesPerFrame = cyclesPerFrameForRegion(region);
  return (mclk / 7) / cyclesPerFrame;
}
