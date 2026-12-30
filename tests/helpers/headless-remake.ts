// Этап 7.7: headless-прогон браузерного рантайма (аналог Playwright без браузера):
// собирает реальный IIFE-бандл src/remake/main.ts через Vite (виртуальный пак),
// исполняет его в node:vm с детерминированными DOM/Canvas2D/Image/RAF моками,
// растеризует Canvas 2D в RGBA и позволяет сравнивать скриншоты/трассы/события.
// Сам тестовый helper может использовать Node/pngjs; рантайм остаётся браузерным.

import * as vm from "vm";
import { build } from "vite";
import { PNG } from "pngjs";
import * as path from "path";
import {
  fnv1a64Hex,
  type ReplayTraceFrame,
} from "@ai-gen-reverser/studio/validation.js";
import type {
  GameEvent,
  GamePhase,
  GameRuntimeSnapshot,
} from "@ai-gen-reverser/runtime/remake/game-runtime.js";
import { createRemakeModsVitePlugin } from "@ai-gen-reverser/builder/remake-mods-bundle.js";

export interface RemakeBundleInput {
  pack: unknown;
  assets: Record<string, string>;
}

const bundleCache = new Map<string, Promise<string>>();

/** Собирает IIFE-бандл рантайма (in-memory) с встроенным виртуальным паком. */
export async function buildRemakeRuntimeCode(bundle: RemakeBundleInput): Promise<string> {
  const cacheKey = JSON.stringify(bundle);
  const cached = bundleCache.get(cacheKey);
  if (cached) return cached;
  const promise = (async () => {
    const repoRoot = path.resolve(process.cwd());
    const virtualId = "virtual:remake-bundle";
    const virtualGameId = "virtual:remake-game";
    const plugin = {
      name: "headless-remake-virtual-bundle",
      resolveId(id: string) {
        if (id === virtualId) return `\0${virtualId}`;
        // Этап 8.4: адаптеры игры принадлежат Studio и внедряются в бандл на сборке.
        if (id === virtualGameId) {
          return path.resolve(repoRoot, "services", "studio", "src", "games", "index.ts");
        }
        return null;
      },
      load(id: string) {
        if (id === `\0${virtualId}`) {
          return `export const bundle = ${JSON.stringify(bundle)};`;
        }
        return null;
      },
    };
    const result = (await build({
      configFile: false,
      root: repoRoot,
      logLevel: "silent",
      plugins: [plugin, createRemakeModsVitePlugin(bundle, { repoRoot })],
      build: {
        write: false,
        target: "es2022",
        sourcemap: false,
        lib: {
          entry: path.resolve(repoRoot, "packages/runtime/src/remake/main.ts"),
          name: "RemakeRuntime",
          formats: ["iife"],
          fileName: () => "runtime.js",
        },
      },
    })) as unknown as
      | { output: Array<{ type: string; code?: string; isEntry?: boolean }> }
      | Array<{ output: Array<{ type: string; code?: string; isEntry?: boolean }> }>;
    const outputs = Array.isArray(result) ? result : [result];
    const chunks = outputs.flatMap((output) => output.output).filter((item) => item.type === "chunk");
    const entry = chunks.find((item) => item.isEntry) ?? chunks[0];
    if (!entry || typeof entry.code !== "string") {
      throw new Error("Vite did not produce a runtime chunk");
    }
    return entry.code;
  })();
  bundleCache.set(cacheKey, promise);
  return promise;
}

function parseColor(value: string): [number, number, number, number] {
  const text = value.trim().toLowerCase();
  let match = /^#([0-9a-f]{3})$/.exec(text);
  if (match) {
    const [r, g, b] = match[1].split("");
    return [parseInt(r + r, 16), parseInt(g + g, 16), parseInt(b + b, 16), 255];
  }
  match = /^#([0-9a-f]{6})$/.exec(text);
  if (match) {
    return [
      parseInt(match[1].slice(0, 2), 16),
      parseInt(match[1].slice(2, 4), 16),
      parseInt(match[1].slice(4, 6), 16),
      255,
    ];
  }
  match = /^rgba?\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)(?:\s*,\s*([0-9.]+))?\s*\)$/.exec(text);
  if (match) {
    const alpha = match[4] === undefined ? 1 : Number.parseFloat(match[4]);
    return [
      Math.max(0, Math.min(255, Math.round(Number.parseFloat(match[1])))),
      Math.max(0, Math.min(255, Math.round(Number.parseFloat(match[2])))),
      Math.max(0, Math.min(255, Math.round(Number.parseFloat(match[3])))),
      Math.max(0, Math.min(255, Math.round(alpha * 255))),
    ];
  }
  return [0, 0, 0, 255];
}

function blendPixel(
  target: Uint8Array | Uint8ClampedArray,
  offset: number,
  sr: number,
  sg: number,
  sb: number,
  sa: number,
): void {
  if (sa <= 0) return;
  if (sa >= 255) {
    target[offset] = sr;
    target[offset + 1] = sg;
    target[offset + 2] = sb;
    target[offset + 3] = 255;
    return;
  }
  const srcA = sa / 255;
  const dstA = target[offset + 3] / 255;
  const outA = srcA + dstA * (1 - srcA);
  if (outA <= 0) {
    target[offset] = 0;
    target[offset + 1] = 0;
    target[offset + 2] = 0;
    target[offset + 3] = 0;
    return;
  }
  target[offset] = Math.round((sr * srcA + target[offset] * dstA * (1 - srcA)) / outA);
  target[offset + 1] = Math.round((sg * srcA + target[offset + 1] * dstA * (1 - srcA)) / outA);
  target[offset + 2] = Math.round((sb * srcA + target[offset + 2] * dstA * (1 - srcA)) / outA);
  target[offset + 3] = Math.round(outA * 255);
}

interface PixelSource {
  width: number;
  height: number;
  data: Uint8Array | Uint8ClampedArray;
}

interface Matrix {
  a: number;
  b: number;
  c: number;
  d: number;
  e: number;
  f: number;
}

class FakeContext2D {
  imageSmoothingEnabled = false;
  fillStyle = "#000000";
  private matrix: Matrix = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
  private stack: Matrix[] = [];
  constructor(private readonly canvas: FakeCanvas) {}

  save(): void {
    this.stack.push({ ...this.matrix });
  }

  restore(): void {
    const next = this.stack.pop();
    if (next) this.matrix = next;
  }

  translate(dx: number, dy: number): void {
    this.matrix.e += this.matrix.a * dx + this.matrix.c * dy;
    this.matrix.f += this.matrix.b * dx + this.matrix.d * dy;
  }

  scale(sx: number, sy: number): void {
    this.matrix.a *= sx;
    this.matrix.b *= sx;
    this.matrix.c *= sy;
    this.matrix.d *= sy;
  }

  fillRect(x: number, y: number, width: number, height: number): void {
    const color = parseColor(this.fillStyle);
    const x0 = Math.max(0, Math.floor(Math.min(x, x + width)));
    const y0 = Math.max(0, Math.floor(Math.min(y, y + height)));
    const x1 = Math.min(this.canvas.width, Math.ceil(Math.max(x, x + width)));
    const y1 = Math.min(this.canvas.height, Math.ceil(Math.max(y, y + height)));
    for (let py = y0; py < y1; py++) {
      for (let px = x0; px < x1; px++) {
        const offset = (py * this.canvas.width + px) * 4;
        blendPixel(this.canvas.data, offset, color[0], color[1], color[2], color[3]);
      }
    }
  }

  createImageData(width: number, height: number): { width: number; height: number; data: Uint8ClampedArray } {
    return { width, height, data: new Uint8ClampedArray(width * height * 4) };
  }

  putImageData(imageData: { width: number; height: number; data: Uint8ClampedArray }, dx: number, dy: number): void {
    for (let y = 0; y < imageData.height; y++) {
      const targetY = dy + y;
      if (targetY < 0 || targetY >= this.canvas.height) continue;
      for (let x = 0; x < imageData.width; x++) {
        const targetX = dx + x;
        if (targetX < 0 || targetX >= this.canvas.width) continue;
        const srcOffset = (y * imageData.width + x) * 4;
        const dstOffset = (targetY * this.canvas.width + targetX) * 4;
        this.canvas.data[dstOffset] = imageData.data[srcOffset];
        this.canvas.data[dstOffset + 1] = imageData.data[srcOffset + 1];
        this.canvas.data[dstOffset + 2] = imageData.data[srcOffset + 2];
        this.canvas.data[dstOffset + 3] = imageData.data[srcOffset + 3];
      }
    }
  }

  drawImage(image: PixelSource, ...args: number[]): void {
    if (!image || typeof image.width !== "number" || typeof image.height !== "number") return;
    let sx = 0;
    let sy = 0;
    let sw = image.width;
    let sh = image.height;
    let dx = 0;
    let dy = 0;
    let dw = sw;
    let dh = sh;
    if (args.length === 2) {
      [dx, dy] = args;
    } else if (args.length === 4) {
      [dx, dy, dw, dh] = args;
    } else if (args.length === 8) {
      [sx, sy, sw, sh, dx, dy, dw, dh] = args;
    } else {
      return;
    }
    if (sw <= 0 || sh <= 0 || dw === 0 || dh === 0) return;
    const m = this.matrix;
    if (m.b !== 0 || m.c !== 0 || m.a === 0 || m.d === 0) return;
    const xA = m.a * dx + m.e;
    const xB = m.a * (dx + dw) + m.e;
    const yA = m.d * dy + m.f;
    const yB = m.d * (dy + dh) + m.f;
    const px0 = Math.max(0, Math.floor(Math.min(xA, xB)));
    const px1 = Math.min(this.canvas.width, Math.ceil(Math.max(xA, xB)));
    const py0 = Math.max(0, Math.floor(Math.min(yA, yB)));
    const py1 = Math.min(this.canvas.height, Math.ceil(Math.max(yA, yB)));
    for (let py = py0; py < py1; py++) {
      const localY = (py + 0.5 - m.f) / m.d - dy;
      const v = localY / dh;
      if (v < 0 || v >= 1) continue;
      const sourceY = Math.min(sh - 1, Math.max(0, Math.floor(sy + v * sh)));
      for (let px = px0; px < px1; px++) {
        const localX = (px + 0.5 - m.e) / m.a - dx;
        const u = localX / dw;
        if (u < 0 || u >= 1) continue;
        const sourceX = Math.min(sw - 1, Math.max(0, Math.floor(sx + u * sw)));
        const srcOffset = (sourceY * image.width + sourceX) * 4;
        const alpha = image.data[srcOffset + 3];
        if (alpha <= 0) continue;
        const dstOffset = (py * this.canvas.width + px) * 4;
        blendPixel(
          this.canvas.data,
          dstOffset,
          image.data[srcOffset],
          image.data[srcOffset + 1],
          image.data[srcOffset + 2],
          alpha,
        );
      }
    }
  }
}

export class FakeCanvas implements PixelSource {
  private _width: number;
  private _height: number;
  data: Uint8Array;
  style: Record<string, string> = {};
  readonly context: FakeContext2D;

  constructor(width = 300, height = 150) {
    this._width = width;
    this._height = height;
    this.data = new Uint8Array(width * height * 4);
    this.context = new FakeContext2D(this);
  }

  get width(): number {
    return this._width;
  }

  set width(value: number) {
    this.resize(value, this._height);
  }

  get height(): number {
    return this._height;
  }

  set height(value: number) {
    this.resize(this._width, value);
  }

  resize(width: number, height: number): void {
    this._width = Math.max(0, Math.floor(width));
    this._height = Math.max(0, Math.floor(height));
    this.data = new Uint8Array(this._width * this._height * 4);
  }

  getContext(type: string): FakeContext2D | null {
    return type === "2d" ? this.context : null;
  }

  pixelHash(): string {
    return fnv1a64Hex(Buffer.from(this.data).toString("binary"));
  }

  toPng(): Buffer {
    const png = new PNG({ width: this.width, height: this.height });
    png.data = Buffer.from(this.data);
    return PNG.sync.write(png);
  }
}

export class FakeImage implements PixelSource {
  width = 0;
  height = 0;
  data: Uint8Array = new Uint8Array(0);
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  decoding = "async";
  complete = false;
  private _src = "";

  constructor(
    private readonly onRequest: (src: string) => void,
    private readonly onDecoded: (src: string, image: PixelSource) => void,
  ) {}

  get src(): string {
    return this._src;
  }

  set src(value: string) {
    this._src = value;
    this.onRequest(value);
    const match = /^data:image\/png;base64,(.*)$/s.exec(value);
    if (!match) {
      this.complete = false;
      queueMicrotask(() => this.onerror?.());
      return;
    }
    try {
      const png = PNG.sync.read(Buffer.from(match[1], "base64"));
      this.width = png.width;
      this.height = png.height;
      this.data = new Uint8Array(png.data.buffer, png.data.byteOffset, png.data.byteLength);
      this.complete = true;
      this.onDecoded(value, this);
      queueMicrotask(() => this.onload?.());
    } catch {
      this.complete = false;
      queueMicrotask(() => this.onerror?.());
    }
  }
}

interface FakeElement {
  style: Record<string, string>;
  textContent: string;
  addEventListener: (type: string, listener: (event: unknown) => void) => void;
}

function makeElement(textContent = ""): FakeElement {
  return {
    style: {},
    textContent,
    addEventListener: () => undefined,
  };
}

export interface RemakeDebugSnapshot {
  version: number;
  demoMode: boolean;
  getMode?: () => "remake" | "fidelity";
  setMode?: (mode: string) => boolean;
  isHeadless?: () => boolean;
  getHeadlessReport?: () => Record<string, unknown> | null;
  getNativeState?: () => Record<string, unknown>;
  getSnapshot(): GameRuntimeSnapshot;
  getPhase(): GamePhase;
  getEvents(): GameEvent[];
  getStatus(): string;
  getError(): string;
  getFixedSteps(): number;
  saveState?: () => unknown;
  loadState?: (input: unknown) => boolean;
  getLastLoadError?(): string | null;
  getLogicState(): Record<string, unknown> | null;
  getAudioState(): Record<string, unknown> | null;
  getModsState(): Record<string, unknown> | null;
  getBindingsState?(): Record<string, unknown> | null;
  getOverridesState?(): Record<string, unknown> | null;
  /** Этап 18.1: отладочный доступ к кампании на открытой логике. */
  getCampaignState?(): Record<string, unknown> | null;
  getCampaignProgress?(): Record<string, unknown> | null;
  getCampaignMissions?(): Array<Record<string, unknown>> | null;
  getOpenLogicState?(): Record<string, unknown> | null;
}

export interface HeadlessFrameRecord {
  tick: number;
  fixedSteps: number;
  phase: GamePhase;
  snapshot: GameRuntimeSnapshot;
  status: string;
  /** Хэш пикселей кадра (считается на смене фазы/в терминальной фазе для бюджета времени). */
  screenshotHash?: string;
}

export interface HeadlessRemake {
  code: string;
  canvas: FakeCanvas;
  readonly requests: { images: string[]; fetches: string[] };
  readonly warnings: string[];
  /** Колбэки, запланированные через requestAnimationFrame (для проверки/остановки). */
  pendingFrames(): number;
  now(): number;
  tick(deltaMs?: number): void;
  debug(): RemakeDebugSnapshot;
  getSnapshot(): GameRuntimeSnapshot;
  getEvents(): GameEvent[];
  getStatus(): string;
  getError(): string;
  getFixedSteps(): number;
  screenshotHash(): string;
  screenshotPng(): Buffer;
  /** Прогоняет фиксированные кадры до terminal-фазы или лимита, записывая трассу/скриншоты. */
  runUntilTerminal(options?: { maxFrames?: number; deltaMs?: number }): {
    frames: HeadlessFrameRecord[];
    traceFrames: ReplayTraceFrame[];
    events: GameEvent[];
    finalSnapshot: GameRuntimeSnapshot;
    screenshots: Array<{ tick: number; phase: GamePhase; hash: string }>;
    reachedTerminal: boolean;
    fixedSteps: number;
  };
  /** Освобождает таймеры/колбэки. */
  dispose(): void;
}

export interface StartHeadlessOptions {
  bundle: RemakeBundleInput;
  code?: string;
  search?: string;
  maxBootTurns?: number;
}

async function waitForBoot(
  context: vm.Context,
  rafQueue: Map<number, (time: number) => void>,
  errorElement: FakeElement,
  maxTurns: number,
): Promise<void> {
  for (let turn = 0; turn < maxTurns; turn++) {
    const state = vm.runInContext(
      "({ debug: typeof globalThis.__remakeDebug, headless: globalThis.__remakeDebug?.isHeadless?.() === true, error: globalThis.document.getElementById('error').textContent, status: globalThis.document.getElementById('status').textContent })",
      context,
    ) as { debug: string; headless: boolean; error: string; status: string };
    if (state.debug !== "undefined" && (rafQueue.size > 0 || state.headless)) return;
    if (state.error || errorElement.textContent) {
      throw new Error(`Headless runtime error: ${state.error || errorElement.textContent}`);
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error("Headless runtime boot timed out");
}

async function flushMicrotasks(turns = 4): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

export async function startHeadlessRemake(options: StartHeadlessOptions): Promise<HeadlessRemake> {
  const code = options.code ?? (await buildRemakeRuntimeCode(options.bundle));
  const search = options.search ?? "";
  const requests = { images: [] as string[], fetches: [] as string[] };
  const warnings: string[] = [];
  const elements = new Map<string, FakeElement>();
  const screen = new FakeCanvas(320, 224);
  elements.set("screen", screen as unknown as FakeElement);
  elements.set("status", makeElement("Загрузка пака..."));
  elements.set("heading", makeElement("Remake Runtime"));
  elements.set("error", makeElement(""));
  elements.set("audio-button", makeElement("🔇 Включить звук"));
  elements.set("mode-button", makeElement("Режим: Ремейк"));
  const errorElement = elements.get("error")!;
  const rafQueue = new Map<number, (time: number) => void>();
  let rafId = 0;
  let nowMs = 0;
  const windowListeners = new Map<string, Array<(event: unknown) => void>>();

  const sandbox: Record<string, unknown> = {
    console: {
      log: (...args: unknown[]) => warnings.push(`log: ${args.map(String).join(" ")}`),
      warn: (...args: unknown[]) => warnings.push(args.map(String).join(" ")),
      error: (...args: unknown[]) => warnings.push(`error: ${args.map(String).join(" ")}`),
    },
    document: {
      title: "",
      getElementById: (id: string) => elements.get(id) ?? null,
      createElement: (tag: string) => {
        if (tag === "canvas") return new FakeCanvas(300, 150);
        return makeElement();
      },
    },
    location: { search },
    navigator: { getGamepads: () => [] },
    performance: { now: () => nowMs },
    requestAnimationFrame: (callback: (time: number) => void) => {
      const id = ++rafId;
      rafQueue.set(id, callback);
      return id;
    },
    cancelAnimationFrame: (id: number) => {
      rafQueue.delete(id);
    },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    queueMicrotask,
    TextDecoder,
    TextEncoder,
    WebAssembly,
    URLSearchParams,
    atob: (value: string) => Buffer.from(value, "base64").toString("binary"),
    btoa: (value: string) => Buffer.from(value, "binary").toString("base64"),
    fetch: async (url: string) => {
      requests.fetches.push(String(url));
      throw new Error(`Headless runtime must not fetch network resources: ${String(url)}`);
    },
    Image: class extends FakeImage {
      constructor() {
        super(
          (src) => requests.images.push(src),
          () => undefined,
        );
      }
    },
  };

  // window === globalThis внутри vm-контекста.
  const context = vm.createContext(sandbox);
  vm.runInContext("globalThis.window = globalThis; globalThis.self = globalThis;", context);
  sandbox.window = sandbox;
  // addEventListener/removeEventListener для window (main.ts/attachKeyboardInput).
  vm.runInContext(
    `(() => {
      const listeners = new Map();
      globalThis.addEventListener = (type, listener) => {
        const list = listeners.get(type) ?? [];
        list.push(listener);
        listeners.set(type, list);
      };
      globalThis.removeEventListener = (type, listener) => {
        const list = listeners.get(type) ?? [];
        listeners.set(type, list.filter((entry) => entry !== listener));
      };
      globalThis.__dispatchWindowEvent = (type, event) => {
        for (const listener of listeners.get(type) ?? []) listener(event);
      };
      globalThis.innerWidth = 1280;
      globalThis.innerHeight = 800;
    })();`,
    context,
  );

  try {
    vm.runInContext(code, context, { filename: "runtime.js" });
    await flushMicrotasks(2);
    await waitForBoot(context, rafQueue, errorElement, options.maxBootTurns ?? 400);
  } catch (error) {
    throw error instanceof Error ? error : new Error(String(error));
  }

  const readDebug = (): RemakeDebugSnapshot =>
    vm.runInContext("globalThis.__remakeDebug", context) as RemakeDebugSnapshot;
  const jsonClone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

  const debug = (): RemakeDebugSnapshot => readDebug();
  const getSnapshot = (): GameRuntimeSnapshot => jsonClone(readDebug().getSnapshot());
  const getEvents = (): GameEvent[] => jsonClone(readDebug().getEvents());
  const getStatus = (): string => String(readDebug().getStatus());
  const getError = (): string => String(readDebug().getError());
  const getFixedSteps = (): number => Number(readDebug().getFixedSteps());

  const tick = (deltaMs = 1000 / 60): void => {
    nowMs += deltaMs;
    const callbacks = [...rafQueue.values()];
    rafQueue.clear();
    for (const callback of callbacks) callback(nowMs);
  };

  const screenshotHash = (): string => screen.pixelHash();
  const screenshotPng = (): Buffer => screen.toPng();

  const runUntilTerminal = (
    runOptions: { maxFrames?: number; deltaMs?: number } = {},
  ): ReturnType<HeadlessRemake["runUntilTerminal"]> => {
    const maxFrames = runOptions.maxFrames ?? 1200;
    const deltaMs = runOptions.deltaMs ?? 1000 / 60;
    const frames: HeadlessFrameRecord[] = [];
    const traceFrames: ReplayTraceFrame[] = [];
    const screenshots: Array<{ tick: number; phase: GamePhase; hash: string }> = [];
    let previousPhase: GamePhase | null = null;
    let previousEventCount = 0;
    let reachedTerminal = false;
    for (let tickIndex = 1; tickIndex <= maxFrames; tickIndex++) {
      tick(deltaMs);
      const snapshot = getSnapshot();
      const fixedSteps = getFixedSteps();
      const status = getStatus();
      const phaseChanged = snapshot.phase !== previousPhase;
      const terminal = snapshot.phase === "victory" || snapshot.phase === "gameOver";
      const hash = phaseChanged || terminal ? screenshotHash() : undefined;
      frames.push({
        tick: tickIndex,
        fixedSteps,
        phase: snapshot.phase,
        snapshot,
        status,
        ...(hash !== undefined ? { screenshotHash: hash } : {}),
      });
      const allEvents = getEvents();
      const newEvents = allEvents.slice(previousEventCount);
      previousEventCount = allEvents.length;
      // В headless-режиме демо-шаг совпадает с одним fixed-шагом на кадр.
      if (fixedSteps > traceFrames.length) {
        traceFrames.push({
          step: fixedSteps,
          events: newEvents,
          snapshot,
        });
      }
      if (phaseChanged) {
        screenshots.push({ tick: tickIndex, phase: snapshot.phase, hash: hash! });
        previousPhase = snapshot.phase;
      }
      if (terminal) {
        reachedTerminal = true;
        break;
      }
    }
    const lastShot = screenshots[screenshots.length - 1];
    if (!lastShot || lastShot.tick !== frames.length) {
      screenshots.push({ tick: frames.length, phase: getSnapshot().phase, hash: screenshotHash() });
    }
    return {
      frames,
      traceFrames,
      events: getEvents(),
      finalSnapshot: getSnapshot(),
      screenshots,
      reachedTerminal,
      fixedSteps: getFixedSteps(),
    };
  };

  return {
    code,
    canvas: screen,
    requests,
    warnings,
    pendingFrames: () => rafQueue.size,
    now: () => nowMs,
    tick,
    debug,
    getSnapshot,
    getEvents,
    getStatus,
    getError,
    getFixedSteps,
    screenshotHash,
    screenshotPng,
    runUntilTerminal,
    dispose: () => {
      rafQueue.clear();
    },
  };
}
