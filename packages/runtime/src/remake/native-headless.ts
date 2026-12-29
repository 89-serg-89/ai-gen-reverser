// Этап 12.5: headless-прогон точной копии (exact-core WASM поверх HLE-железа) без DOM/Canvas.
// Используется headless-режимом браузерного рантайма, корпусным прогоном в браузере и бенчмарками.

import { sha256Hex } from "@ai-gen-reverser/contracts/content-hash.js";
import { NativeCoreSession, type NativeCoreSessionOptions } from "../core/native-core-session.js";
import { loadNativeCoreWasm } from "../core/native-core-wasm.js";
import type { VdpRenderedFrame } from "../core/vdp.js";

export interface NativeHeadlessFrameDigest {
  frame: number;
  width: number;
  height: number;
  /** SHA-256 RGBA-пикселей кадра (как в corpus frameDigests). */
  sha256: string;
  displayEnabled: boolean;
}

export interface NativeHeadlessTiming {
  /** Загрузка/инстанцирование WASM-ядра и создание сессии. */
  createMs: number;
  /** Исполнение кадров (без создания сессии). */
  runMs: number;
  totalMs: number;
  /** Среднее время кадра (`runMs / framesRun`, без startup). */
  msPerFrame: number;
  fps: number;
}

export interface NativeHeadlessAudioDigest {
  /** Число Int16-значений (stereo: 2 на сэмпл-кадр). */
  samples: number;
  bytes: number;
  sha256: string;
  rms: number;
}

export type NativeHeadlessDigestMode = "all" | "none" | readonly number[];

export interface NativeHeadlessOptions {
  rom: Uint8Array;
  wasm: Uint8Array;
  /** Число кадров (1..MAX_HEADLESS_FRAMES). */
  frames: number;
  region?: "ntsc" | "pal";
  controller?: "3-button" | "6-button";
  exceptionMode?: "halt" | "vector";
  entryPoint?: number;
  captureAudio?: boolean;
  initialInputMask?: number;
  maxStepsPerFrame?: number;
  /** Лимит кадров сессии (как `maxFrames` сцены); при достижении — halt `frame-limit`. */
  maxFrames?: number;
  /** 12-битные маски ввода по кадрам; отсутствующие берут `initialInputMask` (или 0). */
  inputMasks?: readonly number[];
  /** Этап 13.2: замещающие палитровые линии (bindings `palette:vdp`). */
  paletteOverride?: ReadonlyArray<ReadonlyArray<string>>;
  /**
   * Какие кадры хешировать: `"all"` (по умолчанию), `"none"` (только финальный)
   * или явные номера кадров.
   */
  digest?: NativeHeadlessDigestMode;
  /** Инъекция часов для замера startup/fps (без неё `timing` не заполняется). */
  now?: () => number;
}

export interface NativeHeadlessResult {
  framesRun: number;
  steps: number;
  cycles: number;
  halted: boolean;
  /** `frame-limit` — пройдено запрошенное число кадров; иначе причина остановки ядра. */
  stopReason: string;
  digests: NativeHeadlessFrameDigest[];
  final: NativeHeadlessFrameDigest | null;
  interrupts: number;
  exceptions: number;
  audio?: NativeHeadlessAudioDigest;
  timing?: NativeHeadlessTiming;
}

/**
 * Этап 12.5: предохранитель числа кадров синхронного headless-прогона (защита от
 * чрезмерно долгого удержания потока/stdio-сервера). Счётчики тактов и шагов сессии
 * непрерывные, поэтому с переполнением 32-битного счётчика WASM он не связан.
 */
export const MAX_HEADLESS_FRAMES = 28_000;

function roundMetric(value: number, digits = 3): number {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** digits;
  const rounded = Math.round(value * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function digestFrame(frame: number, rendered: VdpRenderedFrame): NativeHeadlessFrameDigest {
  return {
    frame,
    width: rendered.width,
    height: rendered.height,
    sha256: sha256Hex(rendered.rgba),
    displayEnabled: rendered.displayEnabled,
  };
}

function audioDigest(chunks: Int16Array[]): NativeHeadlessAudioDigest | undefined {
  let total = 0;
  for (const chunk of chunks) total += chunk.length;
  if (total === 0) return undefined;
  const merged = new Int16Array(total);
  let offset = 0;
  let sumSquares = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    for (let i = 0; i < chunk.length; i++) {
      const normalized = (chunk[i] ?? 0) / 32768;
      sumSquares += normalized * normalized;
    }
    offset += chunk.length;
  }
  const bytes = new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength);
  return {
    samples: merged.length,
    bytes: bytes.length,
    sha256: sha256Hex(bytes),
    rms: roundMetric(Math.sqrt(sumSquares / merged.length), 6),
  };
}

/**
 * Исполняет `frames` кадров точной копии без DOM/Canvas и возвращает детерминированные
 * дайджесты кадров/звука, итоговое состояние и (при переданных часах) timing.
 */
export function runNativeHeadless(options: NativeHeadlessOptions): NativeHeadlessResult {
  if (!(options.rom instanceof Uint8Array) || options.rom.length === 0) {
    throw new Error("Native headless run requires non-empty ROM bytes");
  }
  if (!(options.wasm instanceof Uint8Array) || options.wasm.length === 0) {
    throw new Error("Native headless run requires non-empty WASM bytes");
  }
  const frames = options.frames;
  if (!Number.isInteger(frames) || frames < 1 || frames > MAX_HEADLESS_FRAMES) {
    throw new Error(`Native headless frames must be an integer in 1..${MAX_HEADLESS_FRAMES}`);
  }
  if (options.inputMasks !== undefined) {
    if (!Array.isArray(options.inputMasks)) {
      throw new Error("Native headless inputMasks must be an array");
    }
    for (const mask of options.inputMasks) {
      if (mask === undefined) continue;
      if (!Number.isInteger(mask) || mask < 0 || mask > 0x0fff) {
        throw new Error("Native headless inputMasks entries must be 12-bit integers in 0..0xfff");
      }
    }
  }
  const digestMode = options.digest ?? "all";
  let digestAll = false;
  let digestSet: Set<number> | null = null;
  if (digestMode === "all") digestAll = true;
  else if (digestMode === "none") digestSet = null;
  else if (Array.isArray(digestMode)) {
    for (const frame of digestMode) {
      if (!Number.isInteger(frame) || frame < 0) {
        throw new Error("Native headless digest frame numbers must be non-negative integers");
      }
    }
    digestSet = new Set(digestMode);
  } else {
    throw new Error("Native headless digest must be 'all', 'none' or an array of frame numbers");
  }

  const now = options.now;
  const startedAt = now ? now() : 0;
  const core = loadNativeCoreWasm(options.wasm);
  const sessionOptions: NativeCoreSessionOptions = {
    ...(options.region !== undefined ? { region: options.region } : {}),
    ...(options.controller !== undefined ? { controller: options.controller } : {}),
    ...(options.exceptionMode !== undefined ? { exceptionMode: options.exceptionMode } : {}),
    ...(options.entryPoint !== undefined ? { entryPoint: options.entryPoint } : {}),
    ...(options.initialInputMask !== undefined
      ? { initialInputMask: options.initialInputMask }
      : {}),
    ...(options.maxStepsPerFrame !== undefined
      ? { maxStepsPerFrame: options.maxStepsPerFrame }
      : {}),
    ...(options.maxFrames !== undefined ? { maxFrames: options.maxFrames } : {}),
    ...(options.paletteOverride !== undefined ? { paletteOverride: options.paletteOverride } : {}),
    captureAudio: options.captureAudio === true,
  };
  const session = new NativeCoreSession(options.rom, core, sessionOptions);
  const createdAt = now ? now() : 0;

  const digests: NativeHeadlessFrameDigest[] = [];
  const audioChunks: Int16Array[] = [];
  let lastDigest: NativeHeadlessFrameDigest | null = null;
  let lastRendered: VdpRenderedFrame | null = null;
  let framesRun = 0;
  let halted = false;
  let stopReason = "frame-limit";
  let interrupts = 0;
  let exceptions = 0;

  for (let frameIndex = 0; frameIndex < frames; frameIndex++) {
    if (session.isHalted) {
      halted = true;
      stopReason = session.stopReason;
      break;
    }
    if (session.maxFrames !== undefined && session.frame >= session.maxFrames) {
      halted = true;
      stopReason = "frame-limit";
      break;
    }
    const mask = options.inputMasks?.[frameIndex] ?? options.initialInputMask ?? 0;
    const result = session.runFrame(mask);
    framesRun++;
    lastRendered = result.rendered;
    interrupts = result.interrupts.length;
    exceptions = result.exceptions.length;
    const wantDigest = digestAll || (digestSet !== null && digestSet.has(frameIndex));
    if (wantDigest) {
      lastDigest = digestFrame(frameIndex, result.rendered);
      digests.push(lastDigest);
    }
    if (options.captureAudio === true) {
      const pcm = session.takeCapturedAudio();
      if (pcm.length > 0) audioChunks.push(pcm);
    }
    if (result.halted) {
      halted = true;
      stopReason = result.stopReason;
      break;
    }
  }

  let final: NativeHeadlessFrameDigest | null = null;
  if (lastRendered !== null && framesRun > 0) {
    final =
      lastDigest !== null && lastDigest.frame === framesRun - 1
        ? lastDigest
        : digestFrame(framesRun - 1, lastRendered);
  }
  const result: NativeHeadlessResult = {
    framesRun,
    steps: session.steps,
    cycles: session.cycles,
    halted,
    stopReason,
    digests,
    final,
    interrupts,
    exceptions,
  };
  if (options.captureAudio === true) {
    const audio = audioDigest(audioChunks);
    if (audio) result.audio = audio;
  }
  if (now) {
    const endedAt = now();
    const createMs = roundMetric(createdAt - startedAt);
    const runMs = roundMetric(endedAt - createdAt);
    const totalMs = roundMetric(endedAt - startedAt);
    const msPerFrame = roundMetric(runMs / Math.max(1, framesRun));
    result.timing = {
      createMs,
      runMs,
      totalMs,
      msPerFrame,
      fps: msPerFrame > 0 ? roundMetric(1000 / msPerFrame) : 0,
    };
  }
  return result;
}
