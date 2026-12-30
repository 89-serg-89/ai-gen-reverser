// Этап 9.3 + 12.1: VDP Sega Genesis / Mega Drive — регистры, VRAM/CRAM/VSRAM,
// плоскости A/B, окно, SAT/спрайты, DMA (68k→VDP, fill, copy), H/V-счётчики,
// прерывания (VBlank/HBlank) и детерминированная растеризация кадра из состояния.
//
// Этап 12.1: модуль живёт в браузерном Runtime (Canvas/WebGL-рендерер из
// VRAM/CRAM/регистров, снимки `vdp-state` v1, палитровые циклы, Canvas 2D backend);
// Extractor реэкспортирует его через services/extractor/src/core/vdp.ts.
//
// Модуль браузерно-безопасен (без Node-builtins) и детерминирован: одинаковое
// состояние VDP всегда даёт одинаковый кадр. Тайминги сканирования и H/V-счётчики
// приближены к NTSC/PAL (циклы на кадр задаются снаружи), не являются
// такт-в-такт копией кремния.

import type { PaletteCycle } from "@ai-gen-reverser/contracts/remake-pack.js";
import {
  VDP_STATE_CRAM_BYTES,
  VDP_STATE_VSRAM_WORDS,
  VDP_STATE_VRAM_BYTES,
  parseVdpStateSnapshot,
  type VdpStateSnapshot,
} from "@ai-gen-reverser/contracts/vdp-state.js";
import {
  GENESIS_NTSC_CYCLES_PER_FRAME,
  cyclesPerFrameForRegion,
  lineBoundaryCycles,
} from "./genesis-region.js";

export type { VdpStateSnapshot } from "@ai-gen-reverser/contracts/vdp-state.js";

export const VDP_VRAM_SIZE = 0x10000;
export const VDP_CRAM_COLORS = 64;
export const VDP_VSRAM_WORDS = 40;
export const VDP_REGISTER_COUNT = 0x18;

export const VDP_H32_WIDTH = 256;
export const VDP_H40_WIDTH = 320;
export const VDP_V28_HEIGHT = 224;
export const VDP_V30_HEIGHT = 240;
export const VDP_NTSC_LINES = 262;
export const VDP_PAL_LINES = 313;
export const VDP_DEFAULT_CYCLES_PER_FRAME = GENESIS_NTSC_CYCLES_PER_FRAME;

const ADDRESS_MASK = 0xffffff;
const ADDRESS_MASK_16 = 0xffff;

export type VdpRegion = "ntsc" | "pal";

/** Регистры VDP (номера 0..23). */
export const VDP_REG = {
  MODE1: 0x00,
  MODE2: 0x01,
  PLANE_A: 0x02,
  WINDOW: 0x03,
  PLANE_B: 0x04,
  SPRITE_TABLE: 0x05,
  BACKGROUND_COLOR: 0x07,
  HINT_RATE: 0x0a,
  MODE3: 0x0b,
  MODE4: 0x0c,
  HSCROLL_TABLE: 0x0d,
  AUTO_INCREMENT: 0x0f,
  TILEMAP_SIZE: 0x10,
  WINDOW_X: 0x11,
  WINDOW_Y: 0x12,
  DMA_LENGTH_LOW: 0x13,
  DMA_LENGTH_HIGH: 0x14,
  DMA_SOURCE_LOW: 0x15,
  DMA_SOURCE_MID: 0x16,
  DMA_SOURCE_HIGH: 0x17,
} as const;

/** Команды доступа к видео-памяти (младшие биты code-регистра). */
export const VDP_ACCESS = {
  VRAM_READ: 0x00,
  VRAM_WRITE: 0x01,
  CRAM_WRITE: 0x03,
  VSRAM_READ: 0x04,
  VSRAM_WRITE: 0x05,
  CRAM_READ: 0x08,
  VRAM_READ_8: 0x0c,
} as const;

export interface VdpOptions {
  region?: VdpRegion;
  cyclesPerFrame?: number;
  /**
   * Этап 12.6: фаза кадра. "vblank" — как в GPGX: кадр начинается с VBlank
   * (строка activeHeight), VINT через ~110 тактов, активные строки 0..h-1 в конце кадра.
   * "active" (по умолчанию) — прежняя фаза стенда: активные строки с начала кадра.
   */
  frameStart?: "active" | "vblank";
}

export interface VdpDmaStats {
  transfers: number;
  fillOps: number;
  copyOps: number;
  wordsTransferred: number;
}

export interface VdpInterruptStats {
  vblankCount: number;
  hblankCount: number;
}

export interface VdpFlags {
  vblankActive: boolean;
  vblankPending: boolean;
  hblankPending: boolean;
  dmaFillPending: boolean;
  spriteOverflow: boolean;
  spriteCollision: boolean;
  displayEnabled: boolean;
  shadowHighlight: boolean;
}

export interface VdpStateSummary {
  region: VdpRegion;
  frame: number;
  line: number;
  cycles: number;
  cyclesIntoLine: number;
  cyclesPerLine: number;
  cyclesPerFrame: number;
  linesPerFrame: number;
  hCounter: number;
  vCounter: number;
  activeWidth: number;
  activeHeight: number;
  h40: boolean;
  v30: boolean;
  status: number;
  registers: number[];
  dma: VdpDmaStats;
  interrupts: VdpInterruptStats;
  flags: VdpFlags;
}

export interface VdpRenderedFrame {
  width: number;
  height: number;
  rgba: Uint8Array;
  displayEnabled: boolean;
  shadowHighlight: boolean;
  h40: boolean;
  activeWidth: number;
  activeHeight: number;
  spriteOverflow: boolean;
  spriteCollision: boolean;
  /** Номер кадра VDP на момент рендера (снимок счётчика завершённых кадров). */
  frame: number;
}

/** Этап 12.1: опции рендера кадра (палитровые циклы применяются к копии CRAM). */
export interface VdpRenderOptions {
  /** Время (мс) для палитровых циклов; при отсутствии циклов не влияет на кадр. */
  timeMs?: number;
  /** Палитровые циклы линий CRAM (0..3). */
  paletteCycles?: readonly PaletteCycle[];
  /**
   * Этап 13.2: замещающая палитра (bindings `palette:vdp`) — линии по 16 9-битных цветов
   * (BBBGGGRRR). Применяется к копии CRAM на рендере; состояние VDP/логика не меняются.
   */
  paletteOverride?: ReadonlyArray<ReadonlyArray<number>>;
  /** Этап 12.6: явная геометрия кадра (по умолчанию — активный режим VDP). */
  width?: number;
  height?: number;
  /** Этап 12.6: "rgb565" — палитра как у GPGX/libretro (RGB565 + LUT5/6), по умолчанию "rgb8". */
  colorSpace?: "rgb8" | "rgb565";
}

/** Минимальный интерфейс Canvas 2D-контекста для вывода кадра VDP. */
export interface VdpCanvas2D {
  createImageData(width: number, height: number): { width: number; height: number; data: Uint8ClampedArray };
  putImageData(imageData: { width: number; height: number; data: Uint8ClampedArray }, dx: number, dy: number): void;
  imageSmoothingEnabled?: boolean;
}

export interface DrawVdpOptions extends VdpRenderOptions {
  /** Номер кадра для растеризации (по умолчанию текущий кадр состояния). */
  frameNumber?: number;
  /** Смещение на канвасе в пикселях. */
  dx?: number;
  dy?: number;
  /** Целочисленное масштабирование (1..8, nearest-neighbor). */
  scale?: number;
}

export interface VdpFrameImageData {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

export interface VdpStateSnapshotOptions {
  /** Палитровые циклы, прикладываемые к снимку (для воспроизведения в Runtime). */
  paletteCycles?: readonly PaletteCycle[];
}

/** Упаковка 16-битного слова шины (BBB0GGG0RRR0) в 9-битный CRAM (BBBGGGRRR). */
export function packCramWord(word: number): number {
  const w = word & 0xffff;
  return ((w & 0xe00) >> 3) | ((w & 0x0e0) >> 2) | ((w & 0x00e) >> 1);
}

/** Распаковка 9-битного CRAM (BBBGGGRRR) в 16-битное слово шины (BBB0GGG0RRR0). */
export function unpackCramWord(color: number): number {
  const c = color & 0x1ff;
  return ((c & 0x1c0) << 3) | ((c & 0x038) << 2) | ((c & 0x007) << 1);
}

function bgrToRgb(color: number, intensity: 0 | 1 | 2): [number, number, number] {
  const r = color & 7;
  const g = (color >> 3) & 7;
  const b = (color >> 6) & 7;
  // 4-битный уровень канала (0..15): normal = 2c, shadow = c, highlight = c+7;
  // масштаб к RGB8 — по полной 4-битной шкале (15), а не 14 (max normal c=7 = 14/15).
  const scale = (component: number): number => {
    const level4 = intensity === 0 ? component : intensity === 1 ? component * 2 : component + 7;
    return Math.round((level4 * 255) / 15);
  };
  return [scale(r), scale(g), scale(b)];
}

const COLOR_LUT: Uint8Array[] = (() => {
  const tables = [new Uint8Array(512 * 3), new Uint8Array(512 * 3), new Uint8Array(512 * 3)];
  for (let intensity = 0; intensity < 3; intensity++) {
    const table = tables[intensity];
    for (let c = 0; c < 512; c++) {
      const [r, g, b] = bgrToRgb(c, intensity as 0 | 1 | 2);
      table[c * 3 + 0] = r;
      table[c * 3 + 1] = g;
      table[c * 3 + 2] = b;
    }
  }
  return tables;
})();

function readColorComponent(color: number, intensity: 0 | 1 | 2): [number, number, number] {
  const offset = (color & 0x1ff) * 3;
  const table = COLOR_LUT[intensity];
  return [table[offset], table[offset + 1], table[offset + 2]];
}

/**
 * Этап 12.6: палитра для кадров, сверяемых/отображаемых как в оракуле GPGX:
 * 4-битный уровень (shadow=c, normal=2c, highlight=c+7) → RGB565 (5/6 бит) →
 * RGB8 через те же LUT5/LUT6, что использует headless-oracle.
 */
const COLOR_LUT_RGB565: Uint8Array[] = (() => {
  const tables = [new Uint8Array(512 * 3), new Uint8Array(512 * 3), new Uint8Array(512 * 3)];
  for (let intensity = 0; intensity < 3; intensity++) {
    const table = tables[intensity];
    for (let c = 0; c < 512; c++) {
      const r = c & 7;
      const g = (c >> 3) & 7;
      const b = (c >> 6) & 7;
      const level = (component: number): number =>
        intensity === 0 ? component : intensity === 1 ? component * 2 : component + 7;
      // GPGX/libretro расширяет 4-битный уровень до RGB565 репликацией старших битов.
      const red5 = (level(r) << 1) | (level(r) >> 3);
      const green6 = (level(g) << 2) | (level(g) >> 2);
      const blue5 = (level(b) << 1) | (level(b) >> 3);
      table[c * 3 + 0] = Math.round((red5 * 255) / 31);
      table[c * 3 + 1] = Math.round((green6 * 255) / 63);
      table[c * 3 + 2] = Math.round((blue5 * 255) / 31);
    }
  }
  return tables;
})();

// LUT-функции режима shadow/highlight (порт color_update_m5 / make_lut_*_ste из GPGX):
// байт слоя = P pp cccc (bit6 priority, bits5-4 palette, bits3-0 color);
// результат merge: bit7 highlight, bit6 normal, bits5-0 palette/color (0 = backdrop).
function makeLutBgSte(bx: number, ax: number): number {
  const bf = bx & 0x7f;
  const bp = bx & 0x40;
  const b = bx & 0x0f;
  const af = ax & 0x7f;
  const ap = ax & 0x40;
  const a = ax & 0x0f;
  let c = ap ? (a ? af : bf) : bp ? (b ? bf : af) : a ? af : bf;
  c |= (ap | bp) << 1;
  if ((c & 0x0f) === 0) c &= 0x80;
  return c;
}

function makeLutBgObjSte(bx: number, sx: number): number {
  const bf = bx & 0x3f;
  const bp = bx & 0x40;
  const b = bx & 0x0f;
  const bi = (bx & 0x80) >> 1;
  const sf = sx & 0x3f;
  const sp = sx & 0x40;
  const s = sx & 0x0f;
  const si = sp | bi;
  let c: number;
  const special = (): number => {
    if ((sf & 0x3e) === 0x3e) {
      if (sf & 1) return bf;
      return bx & 0x80 ? bf | 0x80 : bf | 0x40;
    }
    if (sf === 0x0e || sf === 0x1e || sf === 0x2e) return sf | 0x40;
    return sf | si;
  };
  if (sp) {
    if (s) c = special();
    else c = bf | bi;
  } else if (bp) {
    if (b) c = bf | bi;
    else if (s) c = special();
    else c = bf | bi;
  } else {
    if (s) c = special();
    else c = bf | bi;
  }
  if ((c & 0x0f) === 0) c &= 0xc0;
  return c;
}

/** Преобразование CRAM-цвета (9-бит или 16-бит слово шины) в RGB8. */
export function vdpColorToRgb(color: number, mode: "normal" | "shadow" | "highlight" = "normal"): [number, number, number] {
  const packed = color > 0x1ff ? packCramWord(color) : color & 0x1ff;
  const intensity = mode === "shadow" ? 0 : mode === "highlight" ? 2 : 1;
  return readColorComponent(packed, intensity);
}

/**
 * Этап 12.1: вращает цвета в диапазоне [start..end] палитровой линии CRAM
 * (`paletteLine * 16 + index`) на floor(timeMs / speedMs) шагов (reverse — назад).
 * Возвращает копию CRAM, исходный массив не меняется; семантика совпадает с
 * `applyPaletteCycles` уровней (`level-renderer.ts`).
 */
export function applyCramPaletteCycles(
  cram: ReadonlyArrayLike<number>,
  cycles: readonly PaletteCycle[],
  timeMs: number,
): Uint16Array {
  const initial = new Uint16Array(VDP_CRAM_COLORS);
  for (let i = 0; i < VDP_CRAM_COLORS; i++) initial[i] = (cram[i] ?? 0) & 0x1ff;
  if (!Number.isFinite(timeMs) || timeMs <= 0 || cycles.length === 0) return initial;
  const result = initial.slice();
  for (const cycle of cycles) {
    if (!Number.isInteger(cycle.paletteLine) || cycle.paletteLine < 0 || cycle.paletteLine > 3) {
      throw new Error(`Palette cycle references invalid palette line ${String(cycle.paletteLine)}`);
    }
    if (
      !Number.isInteger(cycle.start) ||
      !Number.isInteger(cycle.end) ||
      cycle.start < 0 ||
      cycle.end >= 16 ||
      cycle.start > cycle.end
    ) {
      throw new Error(`Palette cycle range ${String(cycle.start)}..${String(cycle.end)} is out of palette line bounds`);
    }
    if (!Number.isFinite(cycle.speedMs) || cycle.speedMs <= 0) {
      throw new Error("Palette cycle speedMs must be a positive number");
    }
    const lineBase = cycle.paletteLine * 16;
    const length = cycle.end - cycle.start + 1;
    const rawOffset = Math.floor(timeMs / cycle.speedMs) % length;
    const offset = (((cycle.reverse ? -rawOffset : rawOffset) % length) + length) % length;
    if (offset === 0) continue;
    // Как applyPaletteCycles уровней: каждый следующий цикл видит результат предыдущего.
    const source = result.slice();
    for (let i = 0; i < length; i++) {
      const sourceIndex = lineBase + cycle.start + ((((i - offset) % length) + length) % length);
      result[lineBase + cycle.start + i] = source[sourceIndex];
    }
  }
  return result;
}

interface ReadonlyArrayLike<T> {
  readonly length: number;
  readonly [index: number]: T | undefined;
}

interface ObjectInfo {
  xRaw: number;
  x: number;
  row: number;
  width: number;
  height: number;
  sizeByte: number;
  attr: number;
  baseTile: number;
  palette: number;
  priority: boolean;
  hflip: boolean;
  vflip: boolean;
}

interface SpriteLine {
  sprites: ObjectInfo[];
  overflow: boolean;
}

interface LayerPixel {
  color: number;
  palette: number;
  priority: boolean;
}

interface EvaluatedLineSprites {
  sprites: ObjectInfo[];
  overflow: boolean;
  collision: boolean;
}

const EMPTY_PIXEL: LayerPixel = { color: 0, palette: 0, priority: false };

/**
 * Sega Genesis VDP в чистом детерминированном виде.
 * Не знает о CPU: CPU подключается через GenesisMemory (порты 0xC00000..0xC0001F)
 * и вызов `advance(cycles)` из эмулятора.
 */
export class GenesisVdp {
  readonly region: VdpRegion;
  readonly cyclesPerFrame: number;
  readonly linesPerFrame: number;
  readonly cyclesPerLine: number;

  readonly vram = new Uint8Array(VDP_VRAM_SIZE);
  /** 64 цвета CRAM, по 9 бит (BBBGGGRRR). */
  readonly cram = new Uint16Array(VDP_CRAM_COLORS);
  /** VSRAM: 40 используемых слов (хранение 64 слов как в железе/Genesis Plus GX). */
  readonly vsram = new Uint16Array(64);
  /** Регистры VDP 0..23. */
  readonly regs = new Uint8Array(VDP_REGISTER_COUNT);

  /** Всего циклов с момента сброса. */
  cycles = 0;
  /** Завершённые кадры (инкремент при переходе строки на 0). */
  frame = 0;
  /** Текущая строка развёртки 0..linesPerFrame-1. */
  line = 0;
  /** Цикл внутри текущей строки (0..длина строки). */
  cyclesIntoLine = 0;
  /** Кол-во завершённых строк развёртки (служебное для точных границ кадров). */
  private totalLines = 0;
  /** Этап 12.6: фаза кадра и регистр 1 (MODE2) записан — режим VDP сконфигурирован (viewport GPGX). */
  private readonly vblankFirst: boolean;
  private modeRegisterWritten = false;
  private lastVintFrame = -1;
  /** Геометрия кадра, зафиксированная на его начале (viewport GPGX отстаёт на кадр). */
  private frameOutputWidth = VDP_H32_WIDTH;
  private frameOutputHeight = 192;
  private lastCompletedOutputWidth = VDP_H32_WIDTH;
  private lastCompletedOutputHeight = 192;

  dma: VdpDmaStats = { transfers: 0, fillOps: 0, copyOps: 0, wordsTransferred: 0 };
  interrupts: VdpInterruptStats = { vblankCount: 0, hblankCount: 0 };

  private addr = 0;
  private code = 0;
  private controlPending = false;
  private addrLatch = 0;

  private vblankActive = false;
  private vblankPending = false;
  private hblankPending = false;
  private dmaFillPending = false;
  private activeDma: {
    kind: "fill" | "copy";
    remaining: number;
    original: number;
    unitAcc: number;
    autoInc: number;
    access: number;
    fillByte: number;
    fillWord: number;
    copySource: number;
  } | null = null;
  /** Этап 12.6: циклы, на которые 68k обязан ждать DMA 68k→VDP (GPGX m68k.cycles = dma_endCycles). */
  private cpuStallCycles = 0;
  private dmaBusyUntilCycle = 0;
  private spriteOverflowFlag = false;
  private spriteCollisionFlag = false;
  private hIntCounter = 0;
  private pendingIrqLevel = 0;
  private oddFrame = false;

  /** Чтение 16-битного слова 68k-шины для DMA (устанавливает GenesisMemory). */
  readBus16: ((address: number) => number) | null = null;

  constructor(options: VdpOptions = {}) {
    this.region = options.region ?? "ntsc";
    if (this.region !== "ntsc" && this.region !== "pal") {
      throw new Error("VDP region must be 'ntsc' or 'pal'");
    }
    const cyclesPerFrame = options.cyclesPerFrame ?? cyclesPerFrameForRegion(this.region);
    if (!Number.isInteger(cyclesPerFrame) || cyclesPerFrame < 1) {
      throw new Error("cyclesPerFrame must be a positive integer");
    }
    this.cyclesPerFrame = cyclesPerFrame;
    this.linesPerFrame = this.region === "pal" ? VDP_PAL_LINES : VDP_NTSC_LINES;
    this.cyclesPerLine = Math.max(1, Math.ceil(cyclesPerFrame / this.linesPerFrame));
    this.vblankFirst = options.frameStart === "vblank";
    if (this.vblankFirst) {
      this.line = this.activeHeight;
      this.vblankActive = true;
    }
  }

  /** Граница строки n (в тактах M68k от начала кадра): для региональной сетки — точно как GPGX (ceil(n*3420/7)). */
  private boundaryAt(lineIndex: number): number {
    if (this.cyclesPerFrame === cyclesPerFrameForRegion(this.region)) {
      return lineBoundaryCycles(lineIndex);
    }
    // Явный cyclesPerFrame — прежняя детерминированная сетка (floor), совместимость стендов.
    return Math.floor((lineIndex * this.cyclesPerFrame) / this.linesPerFrame);
  }

  private lineEndBoundary(): number {
    return this.boundaryAt(this.totalLines + 1);
  }

  private lineStartBoundary(): number {
    return this.boundaryAt(this.totalLines);
  }

  /** Такты от начала кадра до VINT (GPGX: 770 MCLK / 7 = 110, H40 788/7 = 113). */
  private vintDelayCycles(): number {
    return this.h40 ? 113 : 110;
  }

  /** Сброс VDP в исходное состояние (память видео очищается). */
  reset(): void {
    this.vram.fill(0);
    this.cram.fill(0);
    this.vsram.fill(0);
    this.regs.fill(0);
    this.addr = 0;
    this.code = 0;
    this.controlPending = false;
    this.addrLatch = 0;
    this.cycles = 0;
    this.frame = 0;
    this.line = this.vblankFirst ? this.activeHeight : 0;
    this.totalLines = 0;
    this.modeRegisterWritten = false;
    this.lastVintFrame = -1;
    this.frameOutputWidth = VDP_H32_WIDTH;
    this.frameOutputHeight = 192;
    this.lastCompletedOutputWidth = VDP_H32_WIDTH;
    this.lastCompletedOutputHeight = 192;
    this.cyclesIntoLine = 0;
    this.dma = { transfers: 0, fillOps: 0, copyOps: 0, wordsTransferred: 0 };
    this.interrupts = { vblankCount: 0, hblankCount: 0 };
    this.vblankActive = this.vblankFirst;
    this.vblankPending = false;
    this.hblankPending = false;
    this.dmaFillPending = false;
    this.activeDma = null;
    this.cpuStallCycles = 0;
    this.dmaBusyUntilCycle = 0;
    this.spriteOverflowFlag = false;
    this.spriteCollisionFlag = false;
    this.hIntCounter = this.regs[VDP_REG.HINT_RATE];
    this.pendingIrqLevel = 0;
    this.oddFrame = false;
  }

  // ---------------------------------------------------------------------------
  // Режим/размеры
  // ---------------------------------------------------------------------------

  get h40(): boolean {
    return (this.regs[VDP_REG.MODE4] & 0x01) !== 0;
  }

  get v30(): boolean {
    return (this.regs[VDP_REG.MODE2] & 0x08) !== 0;
  }

  get displayEnabled(): boolean {
    return (this.regs[VDP_REG.MODE2] & 0x40) !== 0;
  }

  get shadowHighlight(): boolean {
    return (this.regs[VDP_REG.MODE4] & 0x08) !== 0;
  }

  get activeWidth(): number {
    return this.h40 ? VDP_H40_WIDTH : VDP_H32_WIDTH;
  }

  get activeHeight(): number {
    return this.v30 ? VDP_V30_HEIGHT : VDP_V28_HEIGHT;
  }

  /**
   * Этап 12.6: геометрия кадра как в GPGX — по умолчанию (до записи регистра 1)
   * 256×192, затем размер активного режима, зафиксированный на границе кадра.
   */
  get outputWidth(): number {
    return this.frameOutputWidth;
  }

  get outputHeight(): number {
    return this.frameOutputHeight;
  }

  /** Геометрия завершённого кадра (для захвата HLE в фазе vblank-first). */
  get completedOutputWidth(): number {
    return this.vblankFirst ? this.lastCompletedOutputWidth : this.frameOutputWidth;
  }

  get completedOutputHeight(): number {
    return this.vblankFirst ? this.lastCompletedOutputHeight : this.frameOutputHeight;
  }

  /** Фаза кадра vblank-first (GPGX-совместимая). */
  get vblankFirstPhase(): boolean {
    return this.vblankFirst;
  }

  get planeAColumns(): number {
    const h = this.regs[VDP_REG.TILEMAP_SIZE] & 3;
    return h === 0 ? 32 : h === 1 ? 64 : h === 3 ? 128 : 32;
  }

  get planeARows(): number {
    const v = (this.regs[VDP_REG.TILEMAP_SIZE] >> 4) & 3;
    return v === 0 ? 32 : v === 1 ? 64 : v === 2 ? 96 : 128;
  }

  get planeBColumns(): number {
    return this.planeAColumns;
  }

  get planeBRows(): number {
    return this.planeARows;
  }

  // ---------------------------------------------------------------------------
  // Порты CPU
  // ---------------------------------------------------------------------------

  /** Чтение data-порта (0xC00000): VRAM/CRAM/VSRAM согласно code. */
  readData(): number {
    this.controlPending = false;
    let data = 0;
    const access = this.code & 0x1f;
    switch (access) {
      case VDP_ACCESS.VRAM_READ: {
        data = this.readVramWord(this.addr);
        break;
      }
      case VDP_ACCESS.VSRAM_READ: {
        let index = (this.addr >> 1) & 0x3f;
        if (index >= VDP_VSRAM_WORDS) index = 0;
        data = this.vsram[index] & 0x7ff;
        break;
      }
      case VDP_ACCESS.CRAM_READ: {
        const index = (this.addr >> 1) & 0x3f;
        data = unpackCramWord(this.cram[index]);
        break;
      }
      case VDP_ACCESS.VRAM_READ_8: {
        data = this.vram[this.addr & ADDRESS_MASK_16] & 0xff;
        break;
      }
      default:
        data = 0;
        break;
    }
    this.addr = (this.addr + this.regs[VDP_REG.AUTO_INCREMENT]) & ADDRESS_MASK_16;
    return data & 0xffff;
  }

  /** Запись data-порта (0xC00000). */
  writeData(word: number): void {
    this.controlPending = false;
    const value = word & 0xffff;
    this.busWrite(value);
    if (this.dmaFillPending) {
      this.dmaFillPending = false;
      this.startDmaFill(value);
    }
  }

  /** Этап 12.6: забрать накопленные циклы ожидания DMA 68k→VDP (для CPU-циклов сессии). */
  takeCpuStallCycles(): number {
    const stall = this.cpuStallCycles;
    this.cpuStallCycles = 0;
    return stall;
  }

  /** Чтение status-порта (0xC00004). Очищает флаги SOVR/SCOL и ожидающие прерывания. */
  readStatus(): number {
    const value = this.currentStatusWord();
    this.vblankPending = false;
    this.hblankPending = false;
    this.spriteOverflowFlag = false;
    this.spriteCollisionFlag = false;
    this.pendingIrqLevel = 0;
    return value;
  }

  /**
   * Подтверждение принятого CPU прерывания (уровень 4 — HInt, 6 — VInt).
   * Возвращает следующий уровень прерывания, который нужно выставить CPU (0 если нет).
   */
  acknowledgeInterrupt(level: number): number {
    if (level === 6) {
      this.vblankPending = false;
    } else if (level === 4) {
      this.hblankPending = false;
    }
    if (this.vblankPending && (this.regs[VDP_REG.MODE2] & 0x20) !== 0) {
      this.pendingIrqLevel = 6;
    } else if (this.hblankPending && (this.regs[VDP_REG.MODE1] & 0x10) !== 0) {
      this.pendingIrqLevel = 4;
    } else {
      this.pendingIrqLevel = 0;
    }
    return this.pendingIrqLevel;
  }

  /** Запись control-порта (0xC00004): первое/второе слово команды или регистр. */
  writeControl(word: number): void {
    const data = word & 0xffff;
    if (!this.controlPending) {
      this.addr = this.addrLatch | (data & 0x3fff);
      this.code = (this.code & 0x3c) | ((data >> 14) & 0x03);
      if ((data & 0xc000) === 0x8000) {
        this.writeRegister((data >> 8) & 0x1f, data & 0xff);
      } else {
        this.controlPending = (this.regs[VDP_REG.MODE2] & 0x04) !== 0;
      }
      return;
    }
    this.controlPending = false;
    this.addrLatch = (data & 0x03) << 14;
    this.addr = this.addrLatch | (this.addr & 0x3fff);
    this.code = (this.code & 0x03) | ((data >> 2) & 0x3c);
    if ((this.code & 0x20) !== 0 && (this.regs[VDP_REG.MODE2] & 0x10) !== 0) {
      this.startDma();
    }
  }

  /** Чтение H/V-счётчика (0xC00008): младший байт H, старший байт V. */
  readHvCounter(): number {
    const h = this.currentHCounter() & 0xff;
    const v = this.currentVCounter() & 0xff;
    return ((v << 8) | h) & 0xffff;
  }

  /** Текущее слово статуса (без побочных эффектов). */
  currentStatusWord(): number {
    let status = this.region === "pal" ? 0x0001 : 0x0000;
    if (this.dmaFillPending || this.activeDma !== null || this.cycles < this.dmaBusyUntilCycle) {
      status |= 0x0002;
    }
    if (this.inHBlank()) status |= 0x0004;
    if (this.vblankActive || !this.displayEnabled) status |= 0x0008;
    if (this.oddFrame) status |= 0x0010;
    if (this.spriteCollisionFlag) status |= 0x0020;
    if (this.spriteOverflowFlag) status |= 0x0040;
    if (this.vblankPending) status |= 0x0080;
    // FIFO пуст — запись не моделируется поштучно.
    status |= 0x0200;
    return status & 0xffff;
  }

  /** Текущее состояние H/V-счётчиков без побочных эффектов. */
  get hCounter(): number {
    return this.currentHCounter();
  }

  get vCounter(): number {
    return this.currentVCounter();
  }

  /** Сигнал прерывания уровня 6 (VDP) для CPU; 0 если событий нет. */
  consumeInterrupt(): number {
    const level = this.pendingIrqLevel;
    this.pendingIrqLevel = 0;
    return level;
  }

  // ---------------------------------------------------------------------------
  // Продвижение времени
  // ---------------------------------------------------------------------------

  /**
   * Продвигает VDP на `delta` циклов CPU. Возвращает уровень прерывания (6 или 0),
   * если за этот интервал сгенерировано событие VBlank/HBlank.
   */
  advance(delta: number): number {
    if (!Number.isInteger(delta) || delta < 0) {
      throw new Error("VDP advance delta must be a non-negative integer");
    }
    if (delta === 0) return 0;
    const target = this.cycles + delta;
    while (this.cycles < target) {
      const boundary = this.lineEndBoundary();
      const step = Math.min(target, boundary) - this.cycles;
      if (step > 0) {
        this.cycles += step;
        this.advanceDmaProgress(step);
      }
      if (this.cycles >= this.lineEndBoundary()) {
        this.totalLines++;
        this.cyclesIntoLine = this.cycles - this.lineStartBoundary();
        this.advanceLine();
      } else if (step <= 0) {
        break;
      }
    }
    this.cyclesIntoLine = this.cycles - this.lineStartBoundary();
    if (this.vblankFirst) {
      // GPGX: VINT возникает на такте 110 (H32) / 113 (H40) от начала кадра (строка 192).
      const frameIndex = Math.floor(this.totalLines / this.linesPerFrame);
      if (this.lastVintFrame < frameIndex) {
        const frameStart =
          this.cyclesPerFrame === cyclesPerFrameForRegion(this.region)
            ? frameIndex * this.cyclesPerFrame
            : this.boundaryAt(frameIndex * this.linesPerFrame);
        if (this.cycles >= frameStart + this.vintDelayCycles()) {
          this.lastVintFrame = frameIndex;
          // GPGX: после сброса VDP стартует уже после VBLANK — в кадре 0 VINT не возникает.
          if (frameIndex >= 1) {
            this.vblankPending = true;
            if ((this.regs[VDP_REG.MODE2] & 0x20) !== 0) {
              this.interrupts.vblankCount++;
              this.raiseIrq(6);
            }
          }
        }
      }
    }
    return this.consumeInterrupt();
  }

  /**
   * Этап 12.5: такты CPU до следующей границы строки VDP (HBlank/VBlank/инкремент
   * кадра). Батчи compiled-ядра не пересекают её без тика HLE-машины.
   */
  cyclesUntilNextLineBoundary(): number {
    return Math.max(1, this.lineEndBoundary() - this.cycles);
  }

  private advanceLine(): void {
    const previousLine = this.line;
    const activeHeight = this.activeHeight;
    if (this.vblankFirst) {
      // GPGX-фаза: кадр = VBlank (строки h..L-1) + активные строки 0..h-1.
      const wrapped = this.totalLines % this.linesPerFrame;
      const frameStart = wrapped === 0;
      const vdpLine = (activeHeight + wrapped) % this.linesPerFrame;
      this.line = vdpLine;
      if (frameStart) {
        this.lastCompletedOutputWidth = this.frameOutputWidth;
        this.lastCompletedOutputHeight = this.frameOutputHeight;
        this.frame++;
        this.oddFrame = !this.oddFrame;
        if (this.modeRegisterWritten) {
          this.frameOutputWidth = this.activeWidth;
          this.frameOutputHeight = this.activeHeight;
        } else {
          this.frameOutputWidth = VDP_H32_WIDTH;
          this.frameOutputHeight = 192;
        }
        this.vblankActive = true;
        this.vblankPending = false;
        this.hblankPending = false;
        this.hIntCounter = this.regs[VDP_REG.HINT_RATE];
      }
      if (vdpLine === 0) {
        this.vblankActive = false;
        this.hblankPending = false;
        this.hIntCounter = this.regs[VDP_REG.HINT_RATE];
      }
      if (vdpLine < activeHeight) {
        // HInt только на активных строках (GPGX).
        if (this.hIntCounter <= 0) {
          this.hIntCounter = this.regs[VDP_REG.HINT_RATE];
          if ((this.regs[VDP_REG.MODE1] & 0x10) !== 0) {
            this.hblankPending = true;
            this.interrupts.hblankCount++;
            this.raiseIrq(4);
          }
        } else {
          this.hIntCounter--;
        }
        if (this.displayEnabled) {
          const evaluated = this.evaluateSpriteLine(vdpLine);
          if (evaluated.overflow) this.spriteOverflowFlag = true;
          if (evaluated.collision) this.spriteCollisionFlag = true;
        }
      }
      void previousLine;
      return;
    }
    this.line = this.totalLines % this.linesPerFrame;
    if (this.line === 0) {
      this.frame++;
      this.oddFrame = !this.oddFrame;
      if (this.modeRegisterWritten) {
        this.frameOutputWidth = this.activeWidth;
        this.frameOutputHeight = this.activeHeight;
      } else {
        this.frameOutputWidth = VDP_H32_WIDTH;
        this.frameOutputHeight = 192;
      }
    }

    if (this.line === 0) {
      this.vblankActive = false;
      this.hblankPending = false;
    }
    if (this.line === activeHeight) {
      this.vblankActive = true;
      this.vblankPending = true;
      if ((this.regs[VDP_REG.MODE2] & 0x20) !== 0) {
        this.interrupts.vblankCount++;
        this.raiseIrq(6);
      }
    }

    // HInt: счётчик строк перезагружается из reg10 (reg10+1 строк между прерываниями).
    // На Genesis HBlank прерывание — уровень 4 (VBlank — уровень 6).
    if (this.hIntCounter <= 0) {
      this.hIntCounter = this.regs[VDP_REG.HINT_RATE];
      if ((this.regs[VDP_REG.MODE1] & 0x10) !== 0) {
        this.hblankPending = true;
        this.interrupts.hblankCount++;
        this.raiseIrq(4);
      }
    } else {
      this.hIntCounter--;
    }

    // Флаги спрайтов для активных строк (для чтения статуса игрой до рендера).
    if (this.displayEnabled && this.line < activeHeight) {
      const evaluated = this.evaluateSpriteLine(this.line);
      if (evaluated.overflow) this.spriteOverflowFlag = true;
      if (evaluated.collision) this.spriteCollisionFlag = true;
    }

    // HInt/VBlank не зависят от previousLine, но сохраняем его для отладки/будущих растровых эффектов.
    void previousLine;
  }

  private raiseIrq(level: number): void {
    if (level > this.pendingIrqLevel) this.pendingIrqLevel = level;
  }

  // ---------------------------------------------------------------------------
  // Внутренняя память / DMA
  // ---------------------------------------------------------------------------

  private writeRegister(reg: number, value: number): void {
    const r = reg & 0x1f;
    const v = value & 0xff;
    // Регистры 0..23; 24..31 зеркалируют 0..7.
    const index = r % VDP_REGISTER_COUNT;
    const old = this.regs[index];
    this.regs[index] = v;
    switch (index) {
      case VDP_REG.HINT_RATE:
        this.hIntCounter = v;
        break;
      case VDP_REG.MODE2:
        this.modeRegisterWritten = true;
        if ((old & 0x04) === 0 && (v & 0x04) !== 0) {
          // Вход в Mode 5: сбрасываем ожидание второго слова команды.
          this.controlPending = false;
        }
        break;
      case VDP_REG.WINDOW_X:
        // Горизонтальный сдвиг окна не требует кэша в нашей модели.
        break;
      default:
        break;
    }
  }

  private busWrite(word: number): void {
    const access = this.code & 0x0f;
    switch (access) {
      case VDP_ACCESS.VRAM_WRITE: {
        this.writeVramWord(this.addr, word);
        break;
      }
      case VDP_ACCESS.CRAM_WRITE: {
        const index = (this.addr >> 1) & 0x3f;
        this.cram[index] = packCramWord(word) & 0x1ff;
        break;
      }
      case VDP_ACCESS.VSRAM_WRITE: {
        const rawIndex = (this.addr >> 1) & 0x3f;
        this.vsram[rawIndex % VDP_VSRAM_WORDS] = word & 0xffff;
        break;
      }
      default:
        break;
    }
    this.addr = (this.addr + this.regs[VDP_REG.AUTO_INCREMENT]) & ADDRESS_MASK_16;
  }

  private startDma(): void {
    const mode = (this.regs[VDP_REG.DMA_SOURCE_HIGH] >> 6) & 3;
    const lengthRaw = ((this.regs[VDP_REG.DMA_LENGTH_HIGH] << 8) | this.regs[VDP_REG.DMA_LENGTH_LOW]) & 0xffff;
    const length = lengthRaw === 0 ? 0x10000 : lengthRaw;
    switch (mode) {
      case 2: {
        // DMA Fill: данные будут взяты из следующей записи data-порта.
        this.dmaFillPending = true;
        break;
      }
      case 3: {
        this.startDmaCopy(length);
        break;
      }
      default: {
        this.performDma68k(length);
        break;
      }
    }
  }

  /** Единиц DMA на строку (GPGX dma_timing с учётом display-off = blanking и типа DMA). */
  private dmaUnitsPerLine(kind: "fill" | "copy" | "68k", dma68kType: number): number {
    const blanking = this.vblankActive || !this.displayEnabled;
    const base = blanking ? (this.h40 ? 204 : 166) : (this.h40 ? 18 : 16);
    const shift = kind === "fill" ? 0 : kind === "copy" ? 1 : dma68kType & 1;
    return Math.max(1, base >> shift);
  }

  /** Этап 12.6: прогресс активного DMA Fill/Copy при продвижении VDP (как dma_update в GPGX). */
  private advanceDmaProgress(cycles: number): void {
    const dma = this.activeDma;
    if (!dma || cycles <= 0) return;
    const rate = this.dmaUnitsPerLine(dma.kind, 0);
    dma.unitAcc += cycles * rate * 7;
    let units = Math.floor(dma.unitAcc / 3420);
    if (units <= 0) return;
    dma.unitAcc -= units * 3420;
    if (units > dma.remaining) units = dma.remaining;
    if (dma.kind === "fill") this.applyDmaFillUnits(dma, units);
    else this.applyDmaCopyUnits(dma, units);
    dma.remaining -= units;
    if (dma.remaining <= 0) {
      if (dma.kind === "fill") {
        const sourceWords =
          (((this.regs[VDP_REG.DMA_SOURCE_MID] << 8) | this.regs[VDP_REG.DMA_SOURCE_LOW]) + dma.original) & 0xffff;
        this.regs[VDP_REG.DMA_SOURCE_LOW] = sourceWords & 0xff;
        this.regs[VDP_REG.DMA_SOURCE_MID] = (sourceWords >> 8) & 0xff;
      } else {
        this.regs[VDP_REG.DMA_SOURCE_LOW] = dma.copySource & 0xff;
        this.regs[VDP_REG.DMA_SOURCE_MID] = (dma.copySource >> 8) & 0xff;
      }
      this.regs[VDP_REG.DMA_LENGTH_LOW] = 0;
      this.regs[VDP_REG.DMA_LENGTH_HIGH] = 0;
      this.activeDma = null;
    }
  }

  private applyDmaFillUnits(
    dma: NonNullable<GenesisVdp["activeDma"]>,
    units: number,
  ): void {
    const autoInc = dma.autoInc;
    const access = dma.access & 0x0f;
    if (access === VDP_ACCESS.VRAM_WRITE) {
      for (let i = 0; i < units; i++) {
        this.vram[this.addr & ADDRESS_MASK_16] = dma.fillByte;
        this.addr = (this.addr + autoInc) & ADDRESS_MASK_16;
      }
    } else if (access === VDP_ACCESS.CRAM_WRITE) {
      const packed = packCramWord(dma.fillWord) & 0x1ff;
      for (let i = 0; i < units; i++) {
        this.cram[(this.addr >> 1) & 0x3f] = packed;
        this.addr = (this.addr + autoInc) & ADDRESS_MASK_16;
      }
    } else if (access === VDP_ACCESS.VSRAM_WRITE) {
      const value = dma.fillWord & 0xffff;
      for (let i = 0; i < units; i++) {
        this.vsram[((this.addr >> 1) & 0x3f) % VDP_VSRAM_WORDS] = value;
        this.addr = (this.addr + autoInc) & ADDRESS_MASK_16;
      }
    }
  }

  private applyDmaCopyUnits(
    dma: NonNullable<GenesisVdp["activeDma"]>,
    units: number,
  ): void {
    let source = dma.copySource;
    const autoInc = dma.autoInc;
    for (let i = 0; i < units; i++) {
      const byte = this.vram[source & ADDRESS_MASK_16] ?? 0;
      this.vram[this.addr & ADDRESS_MASK_16] = byte;
      source = (source + 1) & ADDRESS_MASK_16;
      this.addr = (this.addr + autoInc) & ADDRESS_MASK_16;
    }
    dma.copySource = source;
  }

  private startDmaFill(lastWriteWord: number): void {
    const lengthRaw = ((this.regs[VDP_REG.DMA_LENGTH_HIGH] << 8) | this.regs[VDP_REG.DMA_LENGTH_LOW]) & 0xffff;
    const length = lengthRaw === 0 ? 0x10000 : lengthRaw;
    this.activeDma = {
      kind: "fill",
      remaining: length,
      original: length,
      unitAcc: 0,
      autoInc: this.regs[VDP_REG.AUTO_INCREMENT],
      access: this.code & 0x0f,
      fillByte: (lastWriteWord >> 8) & 0xff,
      fillWord: lastWriteWord & 0xffff,
      copySource: 0,
    };
    this.dma.fillOps++;
    this.dma.wordsTransferred += length;
  }

  private startDmaCopy(length: number): void {
    const source = ((this.regs[VDP_REG.DMA_SOURCE_MID] << 8) | this.regs[VDP_REG.DMA_SOURCE_LOW]) & 0xffff;
    this.activeDma = {
      kind: "copy",
      remaining: length,
      original: length,
      unitAcc: 0,
      autoInc: this.regs[VDP_REG.AUTO_INCREMENT],
      access: this.code & 0x0f,
      fillByte: 0,
      fillWord: 0,
      copySource: source,
    };
    this.dma.copyOps++;
    this.dma.wordsTransferred += length;
  }

  private performDma68k(length: number): void {
    if (!this.readBus16) return;
    // 68k→VDP DMA блокирует CPU на время передачи (GPGX m68k.cycles = dma_endCycles).
    const dma68kType = (this.code & 0x06) !== 0 ? 0 : 1;
    const rate = this.dmaUnitsPerLine("68k", dma68kType);
    const stall = Math.max(1, Math.ceil((length * 3420) / (rate * 7)));
    this.cpuStallCycles += stall;
    this.dmaBusyUntilCycle = Math.max(this.dmaBusyUntilCycle, this.cycles + stall);
    const high = this.regs[VDP_REG.DMA_SOURCE_HIGH] & 0x7f;
    let source = (((high << 17) | (((this.regs[VDP_REG.DMA_SOURCE_MID] << 8) | this.regs[VDP_REG.DMA_SOURCE_LOW]) << 1)) >>> 0) & ADDRESS_MASK;
    let words = 0;
    for (let i = 0; i < length; i++) {
      const data = this.readBus16(source & ADDRESS_MASK) & 0xffff;
      this.dmaBusWrite(data);
      source = (((high << 17) | ((source + 2) & 0x1ffff)) >>> 0) & ADDRESS_MASK;
      words++;
    }
    this.dma.transfers++;
    this.dma.wordsTransferred += words;
    const updatedSource = (source >> 1) & 0xffff;
    this.regs[VDP_REG.DMA_SOURCE_LOW] = updatedSource & 0xff;
    this.regs[VDP_REG.DMA_SOURCE_MID] = (updatedSource >> 8) & 0xff;
    this.regs[VDP_REG.DMA_LENGTH_LOW] = 0;
    this.regs[VDP_REG.DMA_LENGTH_HIGH] = 0;
  }

  private dmaBusWrite(word: number): void {
    this.busWrite(word & 0xffff);
  }

  // ---------------------------------------------------------------------------
  // Низкоуровневый доступ к VRAM (16-битные слова big-endian)
  // ---------------------------------------------------------------------------

  readVramWord(address: number): number {
    const even = address & 0xfffe;
    const word = ((this.vram[even] ?? 0) << 8) | (this.vram[(even + 1) & ADDRESS_MASK_16] ?? 0);
    if ((address & 1) !== 0) return ((word & 0xff) << 8) | ((word >> 8) & 0xff);
    return word & 0xffff;
  }

  writeVramWord(address: number, word: number): void {
    const even = address & 0xfffe;
    const w = word & 0xffff;
    if ((address & 1) !== 0) {
      this.vram[even] = w & 0xff;
      this.vram[(even + 1) & ADDRESS_MASK_16] = (w >> 8) & 0xff;
    } else {
      this.vram[even] = (w >> 8) & 0xff;
      this.vram[(even + 1) & ADDRESS_MASK_16] = w & 0xff;
    }
  }

  // ---------------------------------------------------------------------------
  // H/V-счётчики и статус
  // ---------------------------------------------------------------------------

  private currentHCounter(): number {
    return Math.min(0xff, Math.floor((this.cyclesIntoLine * 0x100) / this.cyclesPerLine)) & 0xff;
  }

  private currentVCounter(): number {
    let v = this.line;
    const vcMax = this.vcMaxValue();
    if (v > vcMax) v -= this.linesPerFrame;
    return v & 0xff;
  }

  private vcMaxValue(): number {
    const pal = this.region === "pal";
    if (this.v30) return pal ? 0x10a : 0x106;
    return pal ? 0x102 : 0xea;
  }

  private inHBlank(): boolean {
    const hblankStart = Math.max(0, this.cyclesPerLine - Math.max(1, Math.floor(this.cyclesPerLine / 4)));
    return this.cyclesIntoLine >= hblankStart;
  }

  // ---------------------------------------------------------------------------
  // SAT / спрайты
  // ---------------------------------------------------------------------------

  private satBase(): number {
    return (this.regs[VDP_REG.SPRITE_TABLE] & 0x7f) << 9;
  }

  private maxSpritesPerLine(): number {
    return this.h40 ? 20 : 16;
  }

  private maxSpriteEntries(): number {
    return this.h40 ? 80 : 64;
  }

  /** Разбор SAT-цепочки для строки (0-based) с учётом лимитов. */
  readSpriteLine(line: number): SpriteLine {
    const sprites: ObjectInfo[] = [];
    const base = this.satBase();
    const maxPerLine = this.maxSpritesPerLine();
    const maxEntries = this.maxSpriteEntries();
    let index = 0;
    let overflow = false;
    for (let parsed = 0; parsed < maxEntries; parsed++) {
      const entryAddr = (base + index * 8) & ADDRESS_MASK_16;
      const yWord = this.readVramWord(entryAddr);
      const sizeByte = this.vram[(entryAddr + 2) & ADDRESS_MASK_16] ?? 0;
      const linkByte = (this.vram[(entryAddr + 3) & ADDRESS_MASK_16] ?? 0) & 0x7f;
      const attr = this.readVramWord((entryAddr + 4) & ADDRESS_MASK_16);
      const xWord = this.readVramWord((entryAddr + 6) & ADDRESS_MASK_16);
      const rawY = yWord & 0x1ff;
      const heightTiles = (sizeByte & 3) + 1;
      const widthTiles = ((sizeByte >> 2) & 3) + 1;
      const height = heightTiles * 8;
      const width = widthTiles * 8;
      const row = line + 128 - rawY;
      if (row >= 0 && row < height) {
        if (sprites.length === maxPerLine) {
          overflow = true;
          break;
        }
        sprites.push({
          xRaw: xWord & 0x1ff,
          x: (xWord & 0x1ff) - 128,
          row,
          width,
          height,
          sizeByte,
          attr,
          baseTile: attr & 0x7ff,
          palette: (attr >> 13) & 3,
          priority: (attr & 0x8000) !== 0,
          hflip: (attr & 0x0800) !== 0,
          vflip: (attr & 0x1000) !== 0,
        });
      }
      if (linkByte === 0 || linkByte >= maxEntries) break;
      index = linkByte;
    }
    return { sprites, overflow };
  }

  private evaluateSpriteLine(line: number): EvaluatedLineSprites {
    const spriteLine = this.readSpriteLine(line);
    const sprites = spriteLine.sprites;
    let overflow = spriteLine.overflow;
    if (sprites.length < 2) {
      return { sprites, overflow, collision: false };
    }
    const width = this.activeWidth;
    // Проверка коллизии: два разных спрайта с непрозрачными пикселями в одной точке.
    const coverage = new Uint8Array(width);
    let collision = false;
    let masked = false;
    let anyPositiveX = false;
    let pixelCount = 0;
    const maxPixels = width;
    for (const sprite of sprites) {
      if (sprite.xRaw !== 0) anyPositiveX = true;
      else if (anyPositiveX) masked = true;
      let drawWidth = sprite.width;
      pixelCount += sprite.width;
      if (pixelCount > maxPixels) {
        overflow = true;
        drawWidth -= pixelCount - maxPixels;
      }
      const drawPixels = Math.max(0, Math.floor(drawWidth / 8)) * 8;
      if (drawPixels > 0 && !masked) {
        for (let sx = 0; sx < drawPixels; sx++) {
          const screenX = sprite.x + sx;
          if (screenX < 0 || screenX >= width) continue;
          let px = sx;
          let py = sprite.row;
          if (sprite.hflip) px = sprite.width - 1 - px;
          if (sprite.vflip) py = sprite.height - 1 - py;
          const tileCol = px >> 3;
          const tileRow = py >> 3;
          const heightTiles = sprite.height >> 3;
          const tileIndex = (sprite.baseTile + tileCol * heightTiles + tileRow) & 0x7ff;
          const color = this.tilePixel(tileIndex, px & 7, py & 7);
          if (color !== 0) {
            if (coverage[screenX]) {
              collision = true;
            } else {
              coverage[screenX] = 1;
            }
          }
        }
      }
      if (pixelCount >= maxPixels) break;
    }
    return { sprites, overflow, collision };
  }

  // ---------------------------------------------------------------------------
  // Суммарное состояние
  // ---------------------------------------------------------------------------

  getVramBase64(): string {
    return bytesToBase64(this.vram);
  }

  getCramBase64(): string {
    const bytes = new Uint8Array(VDP_CRAM_COLORS * 2);
    for (let i = 0; i < VDP_CRAM_COLORS; i++) {
      const c = this.cram[i];
      bytes[i * 2] = (c >> 8) & 0xff;
      bytes[i * 2 + 1] = c & 0xff;
    }
    return bytesToBase64(bytes);
  }

  getVsramBase64(): string {
    const bytes = new Uint8Array(VDP_VSRAM_WORDS * 2);
    for (let i = 0; i < VDP_VSRAM_WORDS; i++) {
      const value = this.vsram[i] & 0xffff;
      bytes[i * 2] = (value >> 8) & 0xff;
      bytes[i * 2 + 1] = value & 0xff;
    }
    return bytesToBase64(bytes);
  }

  summary(): VdpStateSummary {
    return {
      region: this.region,
      frame: this.frame,
      line: this.line,
      cycles: this.cycles,
      cyclesIntoLine: this.cyclesIntoLine,
      cyclesPerLine: this.cyclesPerLine,
      cyclesPerFrame: this.cyclesPerFrame,
      linesPerFrame: this.linesPerFrame,
      hCounter: this.currentHCounter(),
      vCounter: this.currentVCounter(),
      activeWidth: this.activeWidth,
      activeHeight: this.activeHeight,
      h40: this.h40,
      v30: this.v30,
      status: this.currentStatusWord(),
      registers: Array.from(this.regs),
      dma: { ...this.dma },
      interrupts: { ...this.interrupts },
      flags: {
        vblankActive: this.vblankActive,
        vblankPending: this.vblankPending,
        hblankPending: this.hblankPending,
        dmaFillPending: this.dmaFillPending,
        spriteOverflow: this.spriteOverflowFlag,
        spriteCollision: this.spriteCollisionFlag,
        displayEnabled: this.displayEnabled,
        shadowHighlight: this.shadowHighlight,
      },
    };
  }

  /** Этап 12.1: снимок состояния VDP (`vdp-state` v1) для Runtime/Canvas и отладки. */
  toStateSnapshot(options: VdpStateSnapshotOptions = {}): VdpStateSnapshot {
    const summary = this.summary();
    return {
      schemaVersion: 1,
      format: "vdp-state",
      region: this.region,
      frame: this.frame,
      line: this.line,
      cycles: this.cycles,
      cyclesIntoLine: this.cyclesIntoLine,
      cyclesPerLine: this.cyclesPerLine,
      cyclesPerFrame: this.cyclesPerFrame,
      linesPerFrame: this.linesPerFrame,
      hCounter: summary.hCounter,
      vCounter: summary.vCounter,
      hIntCounter: this.hIntCounter & 0xff,
      oddFrame: this.oddFrame,
      status: summary.status,
      registers: summary.registers,
      vramBase64: this.getVramBase64(),
      cramBase64: this.getCramBase64(),
      vsramBase64: this.getVsramBase64(),
      dma: { ...this.dma },
      interrupts: { ...this.interrupts },
      flags: { ...summary.flags },
      activeWidth: this.activeWidth as 256 | 320,
      activeHeight: this.activeHeight as 224 | 240,
      h40: this.h40,
      v30: this.v30,
      paletteCycles: (options.paletteCycles ?? []).map((cycle) => ({ ...cycle })),
    };
  }

  /** Этап 12.1: восстановление состояния из валидированного снимка `vdp-state` v1. */
  loadStateSnapshot(input: VdpStateSnapshot): void {
    const snapshot = parseVdpStateSnapshot(input);
    if (snapshot.region !== this.region) {
      throw new Error(`Cannot load VDP snapshot for region '${snapshot.region}' into '${this.region}' VDP`);
    }
    if (snapshot.cyclesPerFrame !== this.cyclesPerFrame) {
      throw new Error(
        `Cannot load VDP snapshot with cyclesPerFrame ${snapshot.cyclesPerFrame} into VDP with ${this.cyclesPerFrame}`,
      );
    }
    const vram = base64ToBytes(snapshot.vramBase64, VDP_STATE_VRAM_BYTES, "vramBase64");
    const cramBytes = base64ToBytes(snapshot.cramBase64, VDP_STATE_CRAM_BYTES, "cramBase64");
    const vsramBytes = base64ToBytes(snapshot.vsramBase64, VDP_STATE_VSRAM_WORDS * 2, "vsramBase64");
    this.vram.set(vram);
    this.cram.fill(0);
    for (let i = 0; i < VDP_CRAM_COLORS; i++) {
      this.cram[i] = ((cramBytes[i * 2] << 8) | cramBytes[i * 2 + 1]) & 0x1ff;
    }
    this.vsram.fill(0);
    for (let i = 0; i < VDP_STATE_VSRAM_WORDS; i++) {
      this.vsram[i] = ((vsramBytes[i * 2] << 8) | vsramBytes[i * 2 + 1]) & 0xffff;
    }
    this.regs.set(snapshot.registers);
    this.modeRegisterWritten = (this.regs[VDP_REG.MODE2] ?? 0) !== 0;
    this.frameOutputWidth = this.modeRegisterWritten ? this.activeWidth : VDP_H32_WIDTH;
    this.frameOutputHeight = this.modeRegisterWritten ? this.activeHeight : 192;
    this.cycles = snapshot.cycles;
    this.frame = snapshot.frame;
    this.line = snapshot.line;
    this.totalLines = snapshot.frame * this.linesPerFrame + snapshot.line;
    this.cyclesIntoLine = snapshot.cyclesIntoLine;
    this.dma = {
      transfers: snapshot.dma.transfers,
      fillOps: snapshot.dma.fillOps,
      copyOps: snapshot.dma.copyOps,
      wordsTransferred: snapshot.dma.wordsTransferred,
    };
    this.interrupts = {
      vblankCount: snapshot.interrupts.vblankCount,
      hblankCount: snapshot.interrupts.hblankCount,
    };
    this.vblankActive = snapshot.flags.vblankActive;
    this.vblankPending = snapshot.flags.vblankPending;
    this.hblankPending = snapshot.flags.hblankPending;
    this.dmaFillPending = snapshot.flags.dmaFillPending;
    this.spriteOverflowFlag = snapshot.flags.spriteOverflow;
    this.spriteCollisionFlag = snapshot.flags.spriteCollision;
    this.hIntCounter = snapshot.hIntCounter;
    this.oddFrame = snapshot.oddFrame;
    this.addr = 0;
    this.code = 0;
    this.controlPending = false;
    this.addrLatch = 0;
    this.pendingIrqLevel = 0;
  }

  /** Доступ к пикселю тайла 4bpp (8x8, big-endian rows, color 0 = прозрачный). */
  tilePixel(tileIndex: number, px: number, py: number): number {
    const tileAddress = ((tileIndex & 0x7ff) * 32 + (py & 7) * 4) & 0xffff;
    const byte = this.vram[tileAddress + ((px >> 1) & 3)] ?? 0;
    return (px & 1) === 0 ? (byte >> 4) & 0x0f : byte & 0x0f;
  }

  // ---------------------------------------------------------------------------
  // Растеризация
  // ---------------------------------------------------------------------------

  /**
   * Детерминированная растеризация кадра из текущего состояния VDP.
   * Размер = активная область (320/256 × 224/240), RGBA8.
   * Опции 12.1: палитровые циклы применяются к копии CRAM (исходная CRAM не меняется).
   */
  renderFrame(frameNumber = this.frame, options: VdpRenderOptions = {}): VdpRenderedFrame {
    const width = options.width ?? this.activeWidth;
    const height = options.height ?? this.activeHeight;
    const rgba = new Uint8Array(width * height * 4);
    const colorTables = options.colorSpace === "rgb565" ? COLOR_LUT_RGB565 : COLOR_LUT;
    const renderColorComponent = (color: number, intensity: 0 | 1 | 2): [number, number, number] => {
      const offset = (color & 0x1ff) * 3;
      const table = colorTables[intensity];
      return [table[offset], table[offset + 1], table[offset + 2]];
    };
    const displayEnabled = this.displayEnabled;
    const shadowHighlight = this.shadowHighlight;
    const backdrop = this.regs[VDP_REG.BACKGROUND_COLOR] & 0x3f;
    const paletteCycles = options.paletteCycles ?? [];
    const paletteOverride = options.paletteOverride;
    let cram: Uint16Array = this.cram;
    if (paletteOverride !== undefined && paletteOverride.length > 0) {
      const copy = new Uint16Array(this.cram);
      const lineCount = Math.min(4, paletteOverride.length);
      for (let line = 0; line < lineCount; line++) {
        const colors = paletteOverride[line];
        if (!colors) continue;
        const colorCount = Math.min(16, colors.length);
        for (let i = 0; i < colorCount; i++) {
          copy[line * 16 + i] = (colors[i] ?? 0) & 0x1ff;
        }
      }
      cram = copy;
    }
    if (paletteCycles.length > 0) {
      cram = applyCramPaletteCycles(cram, paletteCycles, Math.max(0, options.timeMs ?? 0));
    }
    // Регистр 0, бит 2: без него CRAM ограничена 1 битом на канал (маска 0x49, как в GPGX color_update_m5).
    const paletteMask = (this.regs[VDP_REG.MODE1] & 0x04) !== 0 ? 0x1ff : 0x49;
    if (!displayEnabled) {
      const [r, g, b] = renderColorComponent(cram[backdrop] & paletteMask, 1);
      for (let i = 0; i < width * height; i++) {
        rgba[i * 4] = r;
        rgba[i * 4 + 1] = g;
        rgba[i * 4 + 2] = b;
        rgba[i * 4 + 3] = 255;
      }
      return {
        width,
        height,
        rgba,
        displayEnabled: false,
        shadowHighlight,
        h40: this.h40,
        activeWidth: width,
        activeHeight: height,
        spriteOverflow: false,
        spriteCollision: false,
        frame: frameNumber,
      };
    }

    let frameOverflow = false;
    let frameCollision = false;

    // Слой A (window/plane A) и B на текущей строке.
    const layerA: LayerPixel[] = new Array(width);
    const layerB: LayerPixel[] = new Array(width);
    const spriteColor = new Uint8Array(width);
    const spritePalette = new Uint8Array(width);
    const spritePriority = new Uint8Array(width);
    const covered = new Uint8Array(width);

    const planeABase = (this.regs[VDP_REG.PLANE_A] & 0x38) << 10;
    const planeBBase = (this.regs[VDP_REG.PLANE_B] & 0x07) << 13;
    const windowBase = (this.regs[VDP_REG.WINDOW] & 0x3e) << 10;
    const hscrollBase = (this.regs[VDP_REG.HSCROLL_TABLE] & 0x3f) << 10;
    const hscrollMask = [0x00, 0x07, 0xf8, 0xff][this.regs[VDP_REG.MODE3] & 0x03];
    const verticalScrollPerColumn = (this.regs[VDP_REG.MODE3] & 0x04) !== 0;
    const planeACols = this.planeAColumns;
    const planeARows = this.planeARows;
    const planeBCols = this.planeBColumns;
    const planeBRows = this.planeBRows;
    const planeAWidthMask = planeACols * 8 - 1;
    const planeAHeightMask = planeARows * 8 - 1;
    const planeBWidthMask = planeBCols * 8 - 1;
    const planeBHeightMask = planeBRows * 8 - 1;
    const windowRowStride = this.h40 ? 128 : 64;

    for (let line = 0; line < height; line++) {
      // --- Plane A / window geometry ---
      const splitY = (this.regs[VDP_REG.WINDOW_Y] & 0x1f) * 8;
      const down = (this.regs[VDP_REG.WINDOW_Y] >> 7) & 1;
      const windowFullLine = down === (line >= splitY ? 1 : 0);
      let planeAStart = 0;
      let planeAEnd = width;
      let windowStart = 0;
      let windowEnd = 0;
      if (windowFullLine) {
        windowStart = 0;
        windowEnd = width;
        planeAStart = 0;
        planeAEnd = 0;
      } else {
        const hp = this.regs[VDP_REG.WINDOW_X] & 0x1f;
        const hf = (this.regs[VDP_REG.WINDOW_X] >> 7) & 1;
        const swTiles16 = width >> 4;
        if (hp === 0) {
          planeAStart = 0;
          planeAEnd = width;
          windowStart = 0;
          windowEnd = 0;
        } else if (hp > swTiles16) {
          windowStart = 0;
          windowEnd = width;
          planeAStart = 0;
          planeAEnd = 0;
        } else if (hf === 0) {
          windowStart = 0;
          windowEnd = hp * 16;
          planeAStart = hp * 16;
          planeAEnd = width;
        } else {
          windowStart = hp * 16;
          windowEnd = width;
          planeAStart = 0;
          planeAEnd = hp * 16;
        }
      }
      if (planeAEnd > width) planeAEnd = width;
      if (windowEnd > width) windowEnd = width;

      // --- HScroll текущей строки ---
      const hsLine = line & hscrollMask;
      const hsA = this.readVramWord((hscrollBase + hsLine * 4) & 0xffff);
      const hsB = this.readVramWord((hscrollBase + hsLine * 4 + 2) & 0xffff);
      const scrollA = hsA & planeAWidthMask;
      const scrollB = hsB & planeBWidthMask;

      // --- Plane B (фон) ---
      for (let x = 0; x < width; x++) {
        const worldX = (x - scrollB) & planeBWidthMask;
        const vscroll = verticalScrollPerColumn
          ? this.vsram[(((x >> 4) << 1) + 1) % VDP_VSRAM_WORDS]
          : this.vsram[1];
        const worldY = (line + vscroll) & planeBHeightMask;
        const pixel = this.fetchPlanePixel(planeBBase, planeBCols, worldX, worldY, 0);
        layerB[x] = pixel;
      }

      // --- Plane A + окно ---
      for (let x = 0; x < width; x++) {
        let pixel: LayerPixel = EMPTY_PIXEL;
        if (x >= windowStart && x < windowEnd) {
          pixel = this.fetchWindowPixel(windowBase, windowRowStride, x, line);
        } else if (x >= planeAStart && x < planeAEnd) {
          const worldX = (x - scrollA) & planeAWidthMask;
          const vscroll = verticalScrollPerColumn
            ? this.vsram[((x >> 4) << 1) % VDP_VSRAM_WORDS]
            : this.vsram[0];
          const worldY = (line + vscroll) & planeAHeightMask;
          pixel = this.fetchPlanePixel(planeABase, planeACols, worldX, worldY, 1);
        }
        layerA[x] = pixel;
      }

      // --- Спрайты ---
      spriteColor.fill(0);
      spritePalette.fill(0);
      spritePriority.fill(0);
      covered.fill(0);
      let lineOverflow = false;
      const spriteLine = this.drawSpriteLine(line, width, spriteColor, spritePalette, spritePriority, covered);
      if (spriteLine.overflow) lineOverflow = true;
      if (spriteLine.collision) frameCollision = true;
      if (lineOverflow) frameOverflow = true;

      // --- Компоновка линии ---
      const rowOffset = line * width * 4;
      const blankLeft = (this.regs[VDP_REG.MODE1] & 0x20) !== 0;
      for (let x = 0; x < width; x++) {
        const dst = rowOffset + x * 4;
        if (blankLeft && x < 8) {
          const [r, g, b] = renderColorComponent(cram[backdrop] & paletteMask, 1);
          rgba[dst] = r;
          rgba[dst + 1] = g;
          rgba[dst + 2] = b;
          rgba[dst + 3] = 255;
          continue;
        }
        const a = layerA[x] ?? EMPTY_PIXEL;
        const b = layerB[x] ?? EMPTY_PIXEL;
        // В компоновке учитываются прозрачные пиксели (S/H) и приоритеты слоёв.

        // Выбор фона (Plane A/Window + Plane B) по приоритетам.
        let bgPixel: LayerPixel;
        const aOpaque = a.color !== 0;
        const bOpaque = b.color !== 0;
        if (a.priority) {
          bgPixel = aOpaque ? a : bOpaque ? b : EMPTY_PIXEL;
        } else if (b.priority) {
          bgPixel = bOpaque ? b : aOpaque ? a : EMPTY_PIXEL;
        } else {
          bgPixel = aOpaque ? a : bOpaque ? b : EMPTY_PIXEL;
        }
        const bgOpaque = bgPixel.color !== 0;

        const sColor = spriteColor[x] ?? 0;
        const sPalette = spritePalette[x] ?? 0;
        const sPriority = (spritePriority[x] ?? 0) !== 0;

        let colorIndex = backdrop;
        let intensity: 0 | 1 | 2 = 1;

        if (!shadowHighlight) {
          const bgSelected = bgOpaque ? bgPixel : null;
          if (sColor !== 0) {
            if (sPriority) {
              colorIndex = sPalette * 16 + sColor;
            } else if (bgSelected && bgSelected.priority) {
              colorIndex = bgSelected.palette * 16 + bgSelected.color;
            } else {
              colorIndex = sPalette * 16 + sColor;
            }
          } else if (bgSelected) {
            colorIndex = bgSelected.palette * 16 + bgSelected.color;
          } else {
            colorIndex = backdrop;
          }
          intensity = 1;
        } else {
          // Shadow/Highlight: точный порт merge-LUT GPGX (make_lut_bg_ste + make_lut_bgobj_ste).
          const aByte = (a.priority ? 0x40 : 0) | ((a.palette & 3) << 4) | (a.color & 0x0f);
          const bByte = (b.priority ? 0x40 : 0) | ((b.palette & 3) << 4) | (b.color & 0x0f);
          const bgByte = makeLutBgSte(bByte, aByte);
          const spriteByte =
            sColor !== 0 ? 0x80 | (sPriority ? 0x40 : 0) | ((sPalette & 3) << 4) | (sColor & 0x0f) : 0;
          const mergedByte = makeLutBgObjSte(bgByte, spriteByte);
          colorIndex = (mergedByte & 0x0f) === 0 ? backdrop : mergedByte & 0x3f;
          intensity = (mergedByte & 0x80) !== 0 ? 2 : (mergedByte & 0x40) !== 0 ? 1 : 0;
        }

        const [r, g, bl] = renderColorComponent(cram[colorIndex & 0x3f] & paletteMask, intensity);
        rgba[dst] = r;
        rgba[dst + 1] = g;
        rgba[dst + 2] = bl;
        rgba[dst + 3] = 255;
      }
    }

    return {
      width,
      height,
      rgba,
      displayEnabled: true,
      shadowHighlight,
      h40: this.h40,
      activeWidth: width,
      activeHeight: height,
      spriteOverflow: frameOverflow,
      spriteCollision: frameCollision,
      frame: frameNumber,
    };
  }

  private fetchPlanePixel(
    tableBase: number,
    columns: number,
    worldX: number,
    worldY: number,
    _plane: 0 | 1,
  ): LayerPixel {
    const tileCol = worldX >> 3;
    const tileRow = worldY >> 3;
    const address = (tableBase + ((tileRow * columns + tileCol) * 2)) & 0xffff;
    return this.decodeTilemapWord(this.readVramWord(address), worldX & 7, worldY & 7);
  }

  private fetchWindowPixel(windowBase: number, rowStride: number, x: number, y: number): LayerPixel {
    const tileCol = x >> 3;
    const tileRow = y >> 3;
    const address = (windowBase + tileRow * rowStride + tileCol * 2) & 0xffff;
    return this.decodeTilemapWord(this.readVramWord(address), x & 7, y & 7);
  }

  private decodeTilemapWord(word: number, px: number, py: number): LayerPixel {
    const tileIndex = word & 0x7ff;
    const hflip = (word & 0x0800) !== 0;
    const vflip = (word & 0x1000) !== 0;
    const palette = (word >> 13) & 3;
    const priority = (word & 0x8000) !== 0;
    const sx = hflip ? 7 - (px & 7) : px & 7;
    const sy = vflip ? 7 - (py & 7) : py & 7;
    const color = this.tilePixel(tileIndex, sx, sy);
    return { color, palette, priority };
  }

  private drawSpriteLine(
    line: number,
    width: number,
    outColor: Uint8Array,
    outPalette: Uint8Array,
    outPriority: Uint8Array,
    covered: Uint8Array,
  ): { overflow: boolean; collision: boolean } {
    const { sprites, overflow: overflowCount } = this.readSpriteLine(line);
    let overflow = overflowCount;
    let collision = false;
    let masked = false;
    let anyPositiveX = false;
    let pixelCount = 0;
    const maxPixels = width;
    for (const sprite of sprites) {
      let drawWidth = sprite.width;
      pixelCount += sprite.width;
      if (sprite.xRaw !== 0) anyPositiveX = true;
      else if (anyPositiveX) masked = true;
      if (pixelCount > maxPixels) {
        overflow = true;
        drawWidth -= pixelCount - maxPixels;
      }
      const drawPixels = Math.max(0, Math.floor(drawWidth / 8)) * 8;
      if (drawPixels > 0 && !masked) {
        for (let sx = 0; sx < drawPixels; sx++) {
          const screenX = sprite.x + sx;
          if (screenX < 0 || screenX >= width) continue;
          let px = sx;
          let py = sprite.row;
          if (sprite.hflip) px = sprite.width - 1 - px;
          if (sprite.vflip) py = sprite.height - 1 - py;
          const tileCol = px >> 3;
          const tileRow = py >> 3;
          const heightTiles = sprite.height >> 3;
          const tileIndex = (sprite.baseTile + tileCol * heightTiles + tileRow) & 0x7ff;
          const color = this.tilePixel(tileIndex, px & 7, py & 7);
          if (color === 0) continue;
          if (covered[screenX]) {
            collision = true;
            // Ранний спрайт в цепочке остаётся сверху.
            continue;
          }
          covered[screenX] = 1;
          outColor[screenX] = color;
          outPalette[screenX] = sprite.palette;
          outPriority[screenX] = sprite.priority ? 1 : 0;
        }
      }
      if (pixelCount >= maxPixels) break;
    }
    return { overflow, collision };
  }
}

/** Растеризация кадра из переданного VDP. */
export function renderVdpFrame(
  vdp: GenesisVdp,
  frameNumber?: number,
  options: VdpRenderOptions = {},
): VdpRenderedFrame {
  return vdp.renderFrame(frameNumber, options);
}

/** Этап 12.1: снимок VDP в формат `vdp-state` v1. */
export function snapshotVdpState(vdp: GenesisVdp, options: VdpStateSnapshotOptions = {}): VdpStateSnapshot {
  return vdp.toStateSnapshot(options);
}

/** Этап 12.1: новый VDP из валидированного снимка `vdp-state` v1. */
export function createVdpFromSnapshot(input: VdpStateSnapshot): GenesisVdp {
  const snapshot = parseVdpStateSnapshot(input);
  const vdp = new GenesisVdp({ region: snapshot.region, cyclesPerFrame: snapshot.cyclesPerFrame });
  vdp.loadStateSnapshot(snapshot);
  return vdp;
}

/** Этап 12.1: рендер кадра из снимка `vdp-state` или живого VDP (с палитровыми циклами). */
export function renderVdpState(
  state: GenesisVdp | VdpStateSnapshot,
  options: DrawVdpOptions = {},
): VdpRenderedFrame {
  if (state instanceof GenesisVdp) {
    return state.renderFrame(options.frameNumber ?? state.frame, {
      ...(options.timeMs !== undefined ? { timeMs: options.timeMs } : {}),
      ...(options.paletteCycles !== undefined ? { paletteCycles: options.paletteCycles } : {}),
    });
  }
  const snapshot = parseVdpStateSnapshot(state);
  const vdp = createVdpFromSnapshot(snapshot);
  return vdp.renderFrame(options.frameNumber ?? snapshot.frame, {
    ...(options.timeMs !== undefined ? { timeMs: options.timeMs } : {}),
    paletteCycles: options.paletteCycles ?? snapshot.paletteCycles,
  });
}

/** Этап 12.1: RGBA-кадр → ImageData-совместимый буфер с целочисленным nearest-neighbor масштабом. */
export function renderVdpFrameToImageData(frame: VdpRenderedFrame, scale = 1): VdpFrameImageData {
  if (!Number.isInteger(scale) || scale < 1 || scale > 8) {
    throw new Error("VDP canvas scale must be an integer in 1..8");
  }
  const expected = frame.width * frame.height * 4;
  if (frame.rgba.length !== expected) {
    throw new Error(`VDP frame RGBA length ${frame.rgba.length} does not match ${frame.width}x${frame.height}`);
  }
  if (scale === 1) {
    return {
      width: frame.width,
      height: frame.height,
      data: new Uint8ClampedArray(frame.rgba),
    };
  }
  const width = frame.width * scale;
  const height = frame.height * scale;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    const sy = Math.floor(y / scale);
    for (let x = 0; x < width; x++) {
      const sx = Math.floor(x / scale);
      const src = (sy * frame.width + sx) * 4;
      const dst = (y * width + x) * 4;
      data[dst] = frame.rgba[src];
      data[dst + 1] = frame.rgba[src + 1];
      data[dst + 2] = frame.rgba[src + 2];
      data[dst + 3] = frame.rgba[src + 3];
    }
  }
  return { width, height, data };
}

/** Этап 12.1: Canvas 2D backend — вывод готового кадра VDP через `putImageData`. */
export function drawVdpFrameToCanvas(
  ctx: VdpCanvas2D,
  frame: VdpRenderedFrame,
  options: { dx?: number; dy?: number; scale?: number } = {},
): void {
  const dx = options.dx ?? 0;
  const dy = options.dy ?? 0;
  if (!Number.isInteger(dx) || !Number.isInteger(dy)) {
    throw new Error("VDP canvas dx/dy must be integers");
  }
  const rendered = renderVdpFrameToImageData(frame, options.scale ?? 1);
  // putImageData принимает только настоящий ImageData: берём его у ctx
  // (createImageData) и копируем пиксели, а не plain-объект из renderVdpFrameToImageData.
  const imageData = ctx.createImageData(rendered.width, rendered.height);
  imageData.data.set(rendered.data);
  if (ctx.imageSmoothingEnabled !== undefined) ctx.imageSmoothingEnabled = false;
  ctx.putImageData(imageData, dx, dy);
}

/**
 * Этап 12.1: Canvas 2D backend — рендер из VRAM/CRAM/регистров (живой VDP или
 * снимок `vdp-state`) с палитровыми циклами и целочисленным масштабом.
 */
export function drawVdpStateToCanvas(
  ctx: VdpCanvas2D,
  state: GenesisVdp | VdpStateSnapshot,
  options: DrawVdpOptions = {},
): VdpRenderedFrame {
  const frame = renderVdpState(state, options);
  drawVdpFrameToCanvas(ctx, frame, {
    ...(options.dx !== undefined ? { dx: options.dx } : {}),
    ...(options.dy !== undefined ? { dy: options.dy } : {}),
    ...(options.scale !== undefined ? { scale: options.scale } : {}),
  });
  return frame;
}

// -----------------------------------------------------------------------------
// Base64 (без Node-зависимостей, детерминированно)
// -----------------------------------------------------------------------------

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export function bytesToBase64(bytes: Uint8Array): string {
  // Собираем кусками и склеиваем один раз: наивный `out +=` на сотнях тысяч
  // символов держит в V8 дерево cons-строк (~12 МиБ на 320×224 кадр), из-за
  // чего захват всех кадров корпуса упирался в heap (TD-151).
  const CHUNK_CHARS = 16384;
  const parts: string[] = [];
  let chunk = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i] ?? 0;
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    chunk += BASE64_ALPHABET[b0 >> 2];
    chunk += BASE64_ALPHABET[((b0 & 3) << 4) | (b1 >> 4)];
    chunk += i + 1 < bytes.length ? BASE64_ALPHABET[((b1 & 15) << 2) | (b2 >> 6)] : "=";
    chunk += i + 2 < bytes.length ? BASE64_ALPHABET[b2 & 63] : "=";
    if (chunk.length >= CHUNK_CHARS) {
      parts.push(chunk);
      chunk = "";
    }
  }
  if (chunk.length > 0) parts.push(chunk);
  return parts.join("");
}

const BASE64_DECODE: Int16Array = (() => {
  const table = new Int16Array(128).fill(-1);
  for (let i = 0; i < BASE64_ALPHABET.length; i++) table[BASE64_ALPHABET.charCodeAt(i)] = i;
  return table;
})();

/** Декодирование base64 без Node-зависимостей с проверкой ожидаемой длины. */
export function base64ToBytes(text: string, expectedLength: number, label = "base64"): Uint8Array {
  const expectedChars = Math.ceil(expectedLength / 3) * 4;
  if (typeof text !== "string" || text.length !== expectedChars || !/^[A-Za-z0-9+/]*={0,2}$/.test(text)) {
    throw new Error(`${label} must be base64 of exactly ${expectedLength} byte(s)`);
  }
  const padding = text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0;
  const out = new Uint8Array((text.length / 4) * 3 - padding);
  let outIndex = 0;
  for (let i = 0; i < text.length; i += 4) {
    const c0 = BASE64_DECODE[text.charCodeAt(i)] ?? -1;
    const c1 = BASE64_DECODE[text.charCodeAt(i + 1)] ?? -1;
    const c2 = text[i + 2] === "=" ? 0 : (BASE64_DECODE[text.charCodeAt(i + 2)] ?? -1);
    const c3 = text[i + 3] === "=" ? 0 : (BASE64_DECODE[text.charCodeAt(i + 3)] ?? -1);
    if (c0 < 0 || c1 < 0 || c2 < 0 || c3 < 0) {
      throw new Error(`${label} contains invalid base64 characters`);
    }
    const triple = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    if (outIndex < out.length) out[outIndex++] = (triple >> 16) & 0xff;
    if (outIndex < out.length) out[outIndex++] = (triple >> 8) & 0xff;
    if (outIndex < out.length) out[outIndex++] = triple & 0xff;
  }
  if (out.length !== expectedLength) {
    throw new Error(`${label} decoded to ${out.length} byte(s), expected ${expectedLength}`);
  }
  return out;
}
