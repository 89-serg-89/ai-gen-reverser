// Этап 9.7: корпусный прогон ROM — синтетика, homebrew и локально доступные игры.
// Для каждого ROM детерминированно исполняет N кадров через встроенный эмулятор
// (при необходимости — с тем же скриптом RetroPad, что и оракул), классифицирует
// достигнутые стадии (starts → menu → gameplay), опционально сверяет с dev-оракулом
// через дифференциальный стенд и сохраняет отчёт/артефакты (трассы, эталонные кадры).

import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { PNG } from "pngjs";
import { z } from "zod";
import { canonicalJson } from "@ai-gen-reverser/contracts/content-hash.js";
import {
  runM68kEmulator,
  type EmulatorInputFrame,
  type EmulatorOptions,
  type EmulatorResult,
  type EmulatorVdpFrame,
  type M68kStopReason,
} from "../core/m68k-emulator.js";
import { stringifyHardwareTrace, type HardwareTrace } from "../core/hardware-trace.js";
import {
  runDifferentialBench,
  retropadMaskToGenesisControllerByte,
  collectUnsupportedInputButtons,
  type DifferentialBenchReport,
} from "./differential-bench.js";
import {
  buildOracleInputMaskTable,
  buttonsToMask,
  parseOracleInputScript,
  type OracleButton,
  type OracleInputScript,
} from "./oracle-input.js";
import {
  isOracleAvailable,
  runOracle,
  type OracleRunResult,
} from "./headless-oracle.js";

export const CORPUS_REPORT_SCHEMA_VERSION = 1 as const;
export const CORPUS_REPORT_FORMAT = "rom-corpus" as const;
export const CORPUS_SOURCE_VERSION = "0.1.0" as const;
export const CORPUS_MANIFEST_SCHEMA_VERSION = 1 as const;

export const DEFAULT_CORPUS_FRAMES = 30;
export const MAX_CORPUS_FRAMES = 600;
export const DEFAULT_CORPUS_MAX_STEPS = 1_000_000;
export const MAX_CORPUS_STEPS = 50_000_000;
export const DEFAULT_CORPUS_STABLE_FRAMES = 4;
export const DEFAULT_CORPUS_DYNAMIC_FRAMES = 4;
export const DEFAULT_CORPUS_INPUT_RESPONSE_FRAMES = 3;
export const DEFAULT_CORPUS_STEPS_PER_FRAME = 200_000;

export const CORPUS_KINDS = ["synthetic", "homebrew", "local"] as const;
export type CorpusKind = (typeof CORPUS_KINDS)[number];

export const CORPUS_HIGHEST_LEVELS = ["failed", "starts", "menu", "gameplay"] as const;
export type CorpusHighestLevel = (typeof CORPUS_HIGHEST_LEVELS)[number];

export const CORPUS_FAILURE_CATEGORIES = [
  "read-error",
  "emulator-error",
  "fatal-stop",
  "step-limit",
  "no-display",
  "no-menu",
  "no-gameplay",
] as const;
export type CorpusFailureCategory = (typeof CORPUS_FAILURE_CATEGORIES)[number];

export const CORPUS_SYNTHETIC_IDS = [
  "boot-only",
  "menu-only",
  "menu-gameplay",
  "fatal-stop",
] as const;
export type SyntheticCorpusId = (typeof CORPUS_SYNTHETIC_IDS)[number];

export const M68K_STOP_REASONS: readonly M68kStopReason[] = [
  "returned",
  "step-limit",
  "cycle-limit",
  "frame-limit",
  "stop",
  "trap",
  "illegal",
  "line-a",
  "line-f",
  "unsupported-opcode",
  "division-by-zero",
  "address-error",
];

const FATAL_STOP_REASONS: ReadonlySet<M68kStopReason> = new Set([
  "returned",
  "stop",
  "trap",
  "illegal",
  "line-a",
  "line-f",
  "unsupported-opcode",
  "division-by-zero",
  "address-error",
]);

const sha256Pattern = /^[0-9a-f]{64}$/;
const entryIdPattern = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function sha256HexBytes(bytes: Uint8Array): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function roundMetric(value: number, digits = 6): number {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** digits;
  const rounded = Math.round(value * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatZodIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const where = issue.path.length > 0 ? issue.path.join(".") : "(root)";
    return `${where}: ${issue.message}`;
  });
}

// ---------------------------------------------------------------------------
// Синтетическая 68k-программа (минимальный эмиттер)
// ---------------------------------------------------------------------------

interface BranchFixup {
  offset: number;
  label: string;
}

class M68kCodeBuilder {
  readonly bytes: number[] = [];
  private readonly labels = new Map<string, number>();
  private readonly fixups: BranchFixup[] = [];

  emit(...values: number[]): this {
    for (const value of values) this.bytes.push(value & 0xff);
    return this;
  }

  emitWord(value: number): this {
    return this.emit((value >>> 8) & 0xff, value & 0xff);
  }

  emitLong(value: number): this {
    return this.emit(
      (value >>> 24) & 0xff,
      (value >>> 16) & 0xff,
      (value >>> 8) & 0xff,
      value & 0xff,
    );
  }

  label(name: string): this {
    if (this.labels.has(name)) throw new Error(`duplicate synthetic label ${name}`);
    this.labels.set(name, this.bytes.length);
    return this;
  }

  branchShort(opcode: 0x60 | 0x66 | 0x67, label: string): this {
    this.emit(opcode);
    this.fixups.push({ offset: this.bytes.length, label });
    this.emit(0);
    return this;
  }

  moveWordImmAbs(imm: number, address: number): this {
    this.emitWord(0x33fc).emitWord(imm).emitLong(address);
    return this;
  }

  moveLongImmAbs(imm: number, address: number): this {
    this.emitWord(0x23fc).emitLong(imm).emitLong(address);
    return this;
  }

  moveWordRegAbs(reg: number, address: number): this {
    this.emitWord(0x33c0 | (reg & 7)).emitLong(address);
    return this;
  }

  moveWordAbsD0(address: number): this {
    this.emitWord(0x3039).emitLong(address);
    return this;
  }

  moveByteAbsD0(address: number): this {
    this.emitWord(0x1039).emitLong(address);
    return this;
  }

  btstImmOnD0(bit: number): this {
    this.emitWord(0x0800).emitWord(bit & 0x1f);
    return this;
  }

  finish(): Uint8Array {
    for (const fixup of this.fixups) {
      const target = this.labels.get(fixup.label);
      if (target === undefined) throw new Error(`unknown synthetic label ${fixup.label}`);
      const after = fixup.offset + 1;
      const displacement = target - after;
      if (displacement < -128 || displacement > 127) {
        throw new Error(`synthetic branch to ${fixup.label} is out of short range (${displacement})`);
      }
      this.bytes[fixup.offset] = displacement & 0xff;
    }
    return Uint8Array.from(this.bytes);
  }
}

function configureVdp(builder: M68kCodeBuilder, backdropColor: number): void {
  builder
    // move.w #$2000,sr — supervisor mode
    .emitWord(0x46fc)
    .emitWord(0x2000)
    // reg1: mode 5 (display пока выключен)
    .moveWordImmAbs(0x8104, 0xc00004)
    // reg12: H40
    .moveWordImmAbs(0x8c81, 0xc00004)
    // reg7: backdrop = цвет 0
    .moveWordImmAbs(0x8700, 0xc00004)
    // CRAM[0] = backdropColor (CRAM write address 0)
    .moveLongImmAbs(0xc0000000, 0xc00004)
    .moveWordImmAbs(backdropColor, 0xc00000)
    // reg1: display on + mode 5 (без VInt)
    .moveWordImmAbs(0x8144, 0xc00004);
}

function waitForVBlank(builder: M68kCodeBuilder, labelPrefix: string): void {
  builder
    .label(`${labelPrefix}_wait`)
    .moveWordAbsD0(0xc00004)
    .btstImmOnD0(7)
    .branchShort(0x67, `${labelPrefix}_wait`);
}

function buildSyntheticRom(id: SyntheticCorpusId): Buffer {
  const rom = Buffer.alloc(0x10000);
  // Векторы: SSP и reset PC (0x200).
  rom.writeUInt32BE(0x00fffffc, 0);
  rom.writeUInt32BE(0x00000200, 4);
  rom.write("SEGA GENESIS    ", 0x100, 16, "ascii");
  rom.write("(C)SYNTHETIC 9.7", 0x110, 16, "ascii");

  const builder = new M68kCodeBuilder();
  if (id === "boot-only") {
    // display выключен, CPU крутится в бесконечном цикле.
    builder.emit(0x60, 0xfe);
  } else if (id === "fatal-stop") {
    // STOP #$2700 без включённых прерываний — немедленная остановка.
    builder.emitWord(0x4e72).emitWord(0x2700);
  } else if (id === "menu-only") {
    configureVdp(builder, 0x000e);
    builder.emit(0x60, 0xfe);
  } else if (id === "menu-gameplay") {
    configureVdp(builder, 0x000e);
    waitForVBlank(builder, "menu");
    // read controller 1 byte (active-low), B = bit 4 (виден при TH=1 в HLE-паде).
    builder.moveByteAbsD0(0xa10003).btstImmOnD0(4);
    // bit 4 == 0 (B нажата) → gameplay, иначе ждём следующий VBlank.
    builder.branchShort(0x67, "gameplay");
    builder
      .label("menu_clear")
      .moveWordAbsD0(0xc00004)
      .btstImmOnD0(7)
      .branchShort(0x66, "menu_clear")
      .branchShort(0x60, "menu_wait");
    builder.label("gameplay");
    // На каждом кадре меняем цвет 0 (checkerboard цветов 0xFFFF/0x0000).
    builder
      .label("toggle")
      .emitWord(0x4641) // not.w d1
      .moveLongImmAbs(0xc0000000, 0xc00004)
      .moveWordRegAbs(1, 0xc00000);
    builder
      .label("toggle_clear")
      .moveWordAbsD0(0xc00004)
      .btstImmOnD0(7)
      .branchShort(0x66, "toggle_clear");
    builder
      .label("toggle_wait")
      .moveWordAbsD0(0xc00004)
      .btstImmOnD0(7)
      .branchShort(0x67, "toggle_wait")
      .branchShort(0x60, "toggle");
  } else {
    throw new Error(`unknown synthetic corpus program ${id}`);
  }
  const code = builder.finish();
  if (code.length > rom.length - 0x200) throw new Error("synthetic ROM code is too large");
  Buffer.from(code).copy(rom, 0x200);
  return rom;
}

// ---------------------------------------------------------------------------
// Входные описания корпуса
// ---------------------------------------------------------------------------

export interface CorpusEntry {
  id: string;
  title?: string;
  kind: CorpusKind;
  /** Для synthetic не задаётся (ROM строится детерминированно). */
  romPath?: string;
  /** При ошибке чтения ROM (CLI) — запись попадает в отчёт как failed/read-error. */
  loadError?: string;
  rom?: Uint8Array;
  frames?: number;
  region?: "ntsc" | "pal";
  /** OracleInputScript (RetroPad) — тот же формат, что у оракула. */
  input?: unknown;
  maxSteps?: number;
  compareOracle?: boolean;
}

export interface CorpusManifestEntry {
  id: string;
  title?: string;
  kind: CorpusKind;
  synthetic?: SyntheticCorpusId;
  romPath?: string;
  frames?: number;
  region?: "ntsc" | "pal";
  input?: unknown;
  maxSteps?: number;
  compareOracle?: boolean;
}

export interface CorpusManifest {
  schemaVersion: 1;
  entries: CorpusManifestEntry[];
}

const corpusEntryIdSchema = z.string().min(1).regex(entryIdPattern, "must be a safe identifier");
const corpusSyntheticIdSchema = z.enum(CORPUS_SYNTHETIC_IDS);
const corpusInputSchema = z.unknown();
const corpusManifestEntrySchema = z
  .object({
    id: corpusEntryIdSchema,
    title: z.string().min(1).optional(),
    kind: z.enum(CORPUS_KINDS),
    synthetic: corpusSyntheticIdSchema.optional(),
    romPath: z.string().min(1).optional(),
    frames: z.number().int().min(1).max(MAX_CORPUS_FRAMES).optional(),
    region: z.enum(["ntsc", "pal"]).optional(),
    input: corpusInputSchema.optional(),
    maxSteps: z.number().int().min(1).max(MAX_CORPUS_STEPS).optional(),
    compareOracle: z.boolean().optional(),
  })
  .strict()
  .superRefine((entry, ctx) => {
    if (entry.kind === "synthetic") {
      if (entry.synthetic === undefined) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["synthetic"], message: "synthetic entry requires synthetic program id" });
      }
      if (entry.romPath !== undefined) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["romPath"], message: "synthetic entry must not set romPath" });
      }
    } else {
      if (entry.romPath === undefined) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["romPath"], message: `${entry.kind} entry requires romPath` });
      }
      if (entry.synthetic !== undefined) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["synthetic"], message: "only synthetic entry may set synthetic program id" });
      }
      if (entry.romPath !== undefined && (path.isAbsolute(entry.romPath) || /(^|[\\/])\.\.([\\/]|$)/.test(entry.romPath))) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["romPath"], message: "romPath must be a relative path inside workspace" });
      }
    }
  });

const corpusManifestSchema = z
  .object({
    schemaVersion: z.literal(CORPUS_MANIFEST_SCHEMA_VERSION),
    entries: z.array(corpusManifestEntrySchema),
  })
  .strict()
  .superRefine((manifest, ctx) => {
    const seen = new Set<string>();
    manifest.entries.forEach((entry, index) => {
      if (seen.has(entry.id)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["entries", index, "id"], message: `duplicate entry id ${entry.id}` });
      }
      seen.add(entry.id);
    });
  });

export class CorpusManifestValidationError extends Error {
  readonly errors: string[];
  constructor(errors: string[]) {
    super(`Invalid corpus manifest: ${errors.join("; ")}`);
    this.name = "CorpusManifestValidationError";
    this.errors = errors;
  }
}

export type CorpusManifestValidationResult =
  | { success: true; manifest: CorpusManifest }
  | { success: false; errors: string[] };

export function validateCorpusManifest(value: unknown): CorpusManifestValidationResult {
  const parsed = corpusManifestSchema.safeParse(value);
  if (parsed.success) return { success: true, manifest: parsed.data as CorpusManifest };
  return { success: false, errors: formatZodIssues(parsed.error) };
}

export function parseCorpusManifest(value: unknown): CorpusManifest {
  const result = validateCorpusManifest(value);
  if (!result.success) throw new CorpusManifestValidationError(result.errors);
  return result.manifest;
}

export interface SyntheticCorpusOptions {
  frames?: number;
  programs?: readonly SyntheticCorpusId[];
}

export function buildSyntheticCorpusEntries(options: SyntheticCorpusOptions = {}): CorpusEntry[] {
  const frames = options.frames ?? DEFAULT_CORPUS_FRAMES;
  if (!Number.isInteger(frames) || frames < 1 || frames > MAX_CORPUS_FRAMES) {
    throw new Error(`corpus frames must be an integer in 1..${MAX_CORPUS_FRAMES}`);
  }
  const explicitPrograms = options.programs !== undefined;
  const programs = (options.programs ?? CORPUS_SYNTHETIC_IDS).filter(
    (program) => explicitPrograms || frames >= 2 || program !== "menu-gameplay",
  );
  const inputFrame = Math.max(1, Math.min(frames - 1, Math.floor(frames / 3)));
  const entries: CorpusEntry[] = [];
  for (const program of programs) {
    if ((frames - 1) < 1 && program === "menu-gameplay") {
      throw new Error("synthetic menu-gameplay requires at least 2 frames");
    }
    entries.push({
      id: `synthetic-${program}`,
      title: `Synthetic ${program}`,
      kind: "synthetic",
      rom: buildSyntheticRom(program),
      frames,
      region: "ntsc",
      ...(program === "menu-gameplay"
        ? { input: { schemaVersion: 1, events: [{ frame: inputFrame, buttons: ["b"] }] } }
        : {}),
    });
  }
  return entries;
}

/** Разворачивает manifest-запись в CorpusEntry (ROM пока не читает — это делает вызывающий/CLI). */
export function corpusEntryFromManifest(entry: CorpusManifestEntry): CorpusEntry {
  if (entry.kind === "synthetic") {
    if (!entry.synthetic) throw new Error(`synthetic entry ${entry.id} has no synthetic program`);
    return {
      id: entry.id,
      title: entry.title ?? `Synthetic ${entry.synthetic}`,
      kind: "synthetic",
      rom: buildSyntheticRom(entry.synthetic),
      ...(entry.frames !== undefined ? { frames: entry.frames } : {}),
      ...(entry.region !== undefined ? { region: entry.region } : {}),
      ...(entry.input !== undefined ? { input: entry.input } : {}),
      ...(entry.maxSteps !== undefined ? { maxSteps: entry.maxSteps } : {}),
      ...(entry.compareOracle !== undefined ? { compareOracle: entry.compareOracle } : {}),
    };
  }
  return {
    id: entry.id,
    ...(entry.title !== undefined ? { title: entry.title } : {}),
    kind: entry.kind,
    ...(entry.romPath !== undefined ? { romPath: entry.romPath } : {}),
    ...(entry.frames !== undefined ? { frames: entry.frames } : {}),
    ...(entry.region !== undefined ? { region: entry.region } : {}),
    ...(entry.input !== undefined ? { input: entry.input } : {}),
    ...(entry.maxSteps !== undefined ? { maxSteps: entry.maxSteps } : {}),
    ...(entry.compareOracle !== undefined ? { compareOracle: entry.compareOracle } : {}),
  };
}

// ---------------------------------------------------------------------------
// Классификация стадий
// ---------------------------------------------------------------------------

export interface CorpusFrameDigest {
  frame: number;
  width: number;
  height: number;
  sha256: string;
  displayEnabled: boolean;
}

export interface CorpusClassificationThresholds {
  stableFrames: number;
  dynamicFrames: number;
  inputResponseFrames: number;
}

export const DEFAULT_CORPUS_THRESHOLDS: CorpusClassificationThresholds = {
  stableFrames: DEFAULT_CORPUS_STABLE_FRAMES,
  dynamicFrames: DEFAULT_CORPUS_DYNAMIC_FRAMES,
  inputResponseFrames: DEFAULT_CORPUS_INPUT_RESPONSE_FRAMES,
};

export interface CorpusMilestones {
  starts: boolean;
  menu: boolean;
  gameplay: boolean;
  highest: CorpusHighestLevel;
}

export interface CorpusEvidence {
  startsFrame: number | null;
  menuFrame: number | null;
  menuMode: "static" | "input-response" | null;
  stableRunFrames: number;
  gameplayFrame: number | null;
  dynamicFrames: number;
  inputChangeFrames: number[];
  visibleFrames: number;
}

export interface CorpusFailure {
  category: CorpusFailureCategory;
  detail: string;
}

export interface CorpusClassification {
  milestones: CorpusMilestones;
  evidence: CorpusEvidence;
  failure: CorpusFailure | null;
}

export interface CorpusClassificationInput {
  frameDigests: CorpusFrameDigest[];
  input: OracleInputScript;
  stopReason: M68kStopReason;
  halted: boolean;
  frames: number;
  steps: number;
  thresholds?: Partial<CorpusClassificationThresholds>;
}

function resolveThresholds(thresholds?: Partial<CorpusClassificationThresholds>): CorpusClassificationThresholds {
  const resolved = { ...DEFAULT_CORPUS_THRESHOLDS, ...(thresholds ?? {}) };
  for (const [key, value] of Object.entries(resolved)) {
    if (!Number.isInteger(value) || value < 1) {
      throw new Error(`${key} must be a positive integer`);
    }
  }
  return resolved;
}

function inputChangeFrames(input: OracleInputScript): number[] {
  const frames: number[] = [];
  // Начальное состояние — все кнопки отпущены; пустое первое событие не является вводом.
  let previousMask = 0;
  for (const event of input.events) {
    const mask = buttonsToMask(event.buttons);
    if (mask !== previousMask) frames.push(event.frame);
    previousMask = mask;
  }
  return frames;
}

export function classifyCorpusRun(input: CorpusClassificationInput): CorpusClassification {
  const thresholds = resolveThresholds(input.thresholds);
  const digests = [...input.frameDigests].sort((a, b) => a.frame - b.frame);
  const visible = digests.filter((digest) => digest.displayEnabled);
  const changes = inputChangeFrames(input.input);
  const fatalStop = FATAL_STOP_REASONS.has(input.stopReason);
  const starts = input.steps > 0 && input.frames >= 1 && !fatalStop;
  let menuFrame: number | null = null;
  let menuMode: "static" | "input-response" | null = null;
  let stableRunFrames = 0;
  let gameplayFrame: number | null = null;
  let dynamicFrames = 0;

  if (starts) {
    // 1) Стабильный видимый экран (меню/заглавный экран).
    let runStart: number | null = null;
    let runHash = "";
    let runLength = 0;
    for (const digest of visible) {
      if (
        runStart !== null &&
        digest.frame === runStart + runLength &&
        digest.sha256 === runHash
      ) {
        runLength++;
      } else {
        runStart = digest.frame;
        runHash = digest.sha256;
        runLength = 1;
      }
      if (runLength > stableRunFrames) stableRunFrames = runLength;
      if (menuFrame === null && runLength >= thresholds.stableFrames) {
        menuFrame = runStart;
        menuMode = "static";
      }
    }

    // 2) Реакция на ввод: смена видимого кадра после события RetroPad.
    //    Для события на кадре 0 нет предыдущего видимого кадра, поэтому
    //    input-response-меню требует события после хотя бы одного кадра.
    if (menuFrame === null) {
      for (const eventFrame of changes) {
        const before = [...visible].reverse().find((digest) => digest.frame < eventFrame);
        if (!before) continue;
        const changed = visible.find(
          (digest) =>
            digest.frame >= eventFrame &&
            digest.frame <= eventFrame + thresholds.inputResponseFrames &&
            digest.sha256 !== before.sha256,
        );
        if (changed) {
          menuFrame = changed.frame;
          menuMode = "input-response";
          break;
        }
      }
    }

    // 3) Геймплей: устойчивая динамика (>= dynamicFrames смен подряд) после меню
    //    и вскоре после события ввода.
    if (menuFrame !== null) {
      const inputWindow = (frame: number): boolean =>
        changes.some(
          (eventFrame) => frame >= eventFrame && frame <= eventFrame + thresholds.inputResponseFrames,
        );
      let previous: CorpusFrameDigest | null = null;
      let runStart: number | null = null;
      let run = 0;
      for (const digest of visible) {
        const differs =
          previous !== null &&
          digest.frame === previous.frame + 1 &&
          digest.sha256 !== previous.sha256;
        if (differs) {
          if (run === 0) runStart = digest.frame;
          run++;
          if (run > dynamicFrames) dynamicFrames = run;
          if (
            gameplayFrame === null &&
            run >= thresholds.dynamicFrames &&
            runStart !== null &&
            runStart >= menuFrame &&
            inputWindow(runStart)
          ) {
            gameplayFrame = runStart;
          }
        } else {
          run = 0;
          runStart = null;
        }
        previous = digest;
      }
    }
  }

  const menu = starts && menuFrame !== null;
  const gameplay = menu && gameplayFrame !== null;
  const highest: CorpusHighestLevel = gameplay ? "gameplay" : menu ? "menu" : starts ? "starts" : "failed";

  let failure: CorpusFailure | null = null;
  if (highest === "failed") {
    if (fatalStop) {
      failure = { category: "fatal-stop", detail: input.stopReason };
    } else if (
      input.stopReason === "step-limit" ||
      input.stopReason === "cycle-limit" ||
      input.frames === 0 ||
      input.steps === 0
    ) {
      failure = {
        category: "step-limit",
        detail: `did not reach first frame (stop ${input.stopReason}, frames ${input.frames}, steps ${input.steps})`,
      };
    } else {
      failure = { category: "fatal-stop", detail: `did not start (stop ${input.stopReason}, frames ${input.frames})` };
    }
  } else if (highest === "starts") {
    failure =
      visible.length === 0
        ? { category: "no-display", detail: "no visible VDP frame (display disabled)" }
        : { category: "no-menu", detail: "no stable visible screen or input response detected" };
  } else if (highest === "menu") {
    failure = {
      category: "no-gameplay",
      detail: "no sustained frame dynamics after menu/input",
    };
  }

  return {
    milestones: { starts, menu, gameplay, highest },
    evidence: {
      startsFrame: digests[0]?.frame ?? null,
      menuFrame,
      menuMode,
      stableRunFrames,
      gameplayFrame,
      dynamicFrames,
      inputChangeFrames: changes,
      visibleFrames: visible.length,
    },
    failure,
  };
}

// ---------------------------------------------------------------------------
// Отчёт и zod-валидация
// ---------------------------------------------------------------------------

export interface CorpusOracleSummary {
  engine: string;
  id: string;
  libraryVersion: string;
  framesRequested: number;
  framesCompared: number;
  framesMatched: number;
  firstDivergenceFrame: number | null;
  ramSnapshots: number;
  ramFirstDivergentFrame: number | null;
  ramDifferingBytes: number;
  audioEqual: boolean;
  audioFirstDivergingFrame: number | null;
  pcmRmsOracle: number;
  pcmRmsEmulator: number;
  pcmMaxAbsDelta: number;
  pcmBestLagSamples: number;
  cacheHit: boolean;
  cacheWritten: boolean;
  cacheKey: string;
}

export interface CorpusArtifact {
  role: "emulator-trace" | "oracle-trace" | "differential-report" | "emulator-frame" | "oracle-frame";
  file: string;
  bytes: number;
  sha256: string;
  frame?: number;
  engine?: "emulator" | "oracle";
}

export interface CorpusEntryReport {
  id: string;
  title?: string;
  kind: CorpusKind;
  rom: { size: number; sha256: string; path?: string };
  config: { frames: number; region: "ntsc" | "pal"; maxSteps: number };
  input: OracleInputScript;
  emulator: {
    stopReason: M68kStopReason;
    halted: boolean;
    frames: number;
    steps: number;
    cycles: number;
    capturedFrames: number;
  } | null;
  frames: CorpusFrameDigest[];
  milestones: CorpusMilestones;
  evidence: CorpusEvidence;
  failure: CorpusFailure | null;
  oracle?: CorpusOracleSummary;
  artifacts?: CorpusArtifact[];
  warnings: string[];
}

export interface CorpusReport {
  schemaVersion: 1;
  format: "rom-corpus";
  source: { tool: "ai-gen-reverser"; version: string };
  config: {
    defaultFrames: number;
    region: "ntsc" | "pal";
    oracleComparison: boolean;
    thresholds: CorpusClassificationThresholds;
    artifactsDirectory: string | null;
  };
  summary: {
    total: number;
    byKind: Record<CorpusKind, number>;
    started: number;
    menu: number;
    gameplay: number;
    failed: number;
    oracleCompared: number;
    oracleFramesMatched: number;
    oracleAudioEqual: number;
  };
  entries: CorpusEntryReport[];
  warnings: string[];
}

const frameDigestSchema = z
  .object({
    frame: z.number().int().nonnegative(),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    sha256: z.string().regex(sha256Pattern),
    displayEnabled: z.boolean(),
  })
  .strict();

const milestonesSchema = z
  .object({
    starts: z.boolean(),
    menu: z.boolean(),
    gameplay: z.boolean(),
    highest: z.enum(CORPUS_HIGHEST_LEVELS),
  })
  .strict();

const evidenceSchema = z
  .object({
    startsFrame: z.number().int().nonnegative().nullable(),
    menuFrame: z.number().int().nonnegative().nullable(),
    menuMode: z.enum(["static", "input-response"]).nullable(),
    stableRunFrames: z.number().int().nonnegative(),
    gameplayFrame: z.number().int().nonnegative().nullable(),
    dynamicFrames: z.number().int().nonnegative(),
    inputChangeFrames: z.array(z.number().int().nonnegative()),
    visibleFrames: z.number().int().nonnegative(),
  })
  .strict();

const failureSchema = z
  .object({
    category: z.enum(CORPUS_FAILURE_CATEGORIES),
    detail: z.string(),
  })
  .strict();

const oracleInputScriptStrictSchema = z
  .object({
    schemaVersion: z.literal(1),
    events: z.array(
      z
        .object({
          frame: z.number().int().nonnegative(),
          buttons: z.array(z.enum(["b", "y", "select", "start", "up", "down", "left", "right", "a", "x", "l", "r"])),
        })
        .strict(),
    ),
  })
  .strict();

const oracleSummarySchema = z
  .object({
    engine: z.string(),
    id: z.string(),
    libraryVersion: z.string(),
    framesRequested: z.number().int().positive(),
    framesCompared: z.number().int().nonnegative(),
    framesMatched: z.number().int().nonnegative(),
    firstDivergenceFrame: z.number().int().nonnegative().nullable(),
    ramSnapshots: z.number().int().nonnegative(),
    ramFirstDivergentFrame: z.number().int().nonnegative().nullable(),
    ramDifferingBytes: z.number().int().nonnegative(),
    audioEqual: z.boolean(),
    audioFirstDivergingFrame: z.number().int().nonnegative().nullable(),
    pcmRmsOracle: z.number(),
    pcmRmsEmulator: z.number(),
    pcmMaxAbsDelta: z.number().nonnegative(),
    pcmBestLagSamples: z.number().int(),
    cacheHit: z.boolean(),
    cacheWritten: z.boolean(),
    cacheKey: z.string().regex(sha256Pattern),
  })
  .strict();

const artifactSchema = z
  .object({
    role: z.enum(["emulator-trace", "oracle-trace", "differential-report", "emulator-frame", "oracle-frame"]),
    file: z.string().min(1),
    bytes: z.number().int().nonnegative(),
    sha256: z.string().regex(sha256Pattern),
    frame: z.number().int().nonnegative().optional(),
    engine: z.enum(["emulator", "oracle"]).optional(),
  })
  .strict();

const corpusEntryReportSchema = z
  .object({
    id: corpusEntryIdSchema,
    title: z.string().min(1).optional(),
    kind: z.enum(CORPUS_KINDS),
    rom: z
      .object({
        size: z.number().int().nonnegative(),
        sha256: z.string().regex(sha256Pattern),
        path: z.string().min(1).optional(),
      })
      .strict(),
    config: z
      .object({
        frames: z.number().int().min(1).max(MAX_CORPUS_FRAMES),
        region: z.enum(["ntsc", "pal"]),
        maxSteps: z.number().int().min(1).max(MAX_CORPUS_STEPS),
      })
      .strict(),
    input: oracleInputScriptStrictSchema,
    emulator: z
      .object({
        stopReason: z.enum(M68K_STOP_REASONS as [M68kStopReason, ...M68kStopReason[]]),
        halted: z.boolean(),
        frames: z.number().int().nonnegative(),
        steps: z.number().int().nonnegative(),
        cycles: z.number().int().nonnegative(),
        capturedFrames: z.number().int().nonnegative(),
      })
      .strict()
      .nullable(),
    frames: z.array(frameDigestSchema),
    milestones: milestonesSchema,
    evidence: evidenceSchema,
    failure: failureSchema.nullable(),
    oracle: oracleSummarySchema.optional(),
    artifacts: z.array(artifactSchema).optional(),
    warnings: z.array(z.string()),
  })
  .strict()
  .superRefine((entry, ctx) => {
    const { starts, menu, gameplay, highest } = entry.milestones;
    if ((menu && !starts) || (gameplay && !menu)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["milestones"], message: "milestones must be monotonic: starts >= menu >= gameplay" });
    }
    const expectedHighest: CorpusHighestLevel = gameplay ? "gameplay" : menu ? "menu" : starts ? "starts" : "failed";
    if (highest !== expectedHighest) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["milestones", "highest"], message: `highest must be ${expectedHighest}` });
    }
    if (gameplay && entry.failure !== null) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["failure"], message: "gameplay entry must not have failure" });
    }
    if (!gameplay && entry.failure === null && entry.emulator !== null) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["failure"], message: "entry below gameplay must describe failure/gap" });
    }
    for (let index = 1; index < entry.frames.length; index++) {
      if (entry.frames[index].frame <= entry.frames[index - 1].frame) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["frames", index, "frame"], message: "frames must be strictly increasing" });
      }
    }
    if (entry.emulator === null) {
      const category = entry.failure?.category;
      if (highest !== "failed" || (category !== "read-error" && category !== "emulator-error")) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["failure"], message: "missing emulator requires failed read-error/emulator-error" });
      }
      if (entry.frames.length > 0) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["frames"], message: "missing emulator cannot have frame digests" });
      }
    }
    if (entry.failure?.category === "read-error" && entry.emulator !== null) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["failure", "category"], message: "read-error requires emulator null" });
    }
    if (entry.failure?.category === "emulator-error" && entry.emulator !== null) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["failure", "category"], message: "emulator-error requires emulator null" });
    }
  });

const corpusReportSchema = z
  .object({
    schemaVersion: z.literal(CORPUS_REPORT_SCHEMA_VERSION),
    format: z.literal(CORPUS_REPORT_FORMAT),
    source: z
      .object({
        tool: z.literal("ai-gen-reverser"),
        version: z.string().min(1),
      })
      .strict(),
    config: z
      .object({
        defaultFrames: z.number().int().min(1).max(MAX_CORPUS_FRAMES),
        region: z.enum(["ntsc", "pal"]),
        oracleComparison: z.boolean(),
        thresholds: z
          .object({
            stableFrames: z.number().int().positive(),
            dynamicFrames: z.number().int().positive(),
            inputResponseFrames: z.number().int().positive(),
          })
          .strict(),
        artifactsDirectory: z.string().min(1).nullable(),
      })
      .strict(),
    summary: z
      .object({
        total: z.number().int().nonnegative(),
        byKind: z
          .object({
            synthetic: z.number().int().nonnegative(),
            homebrew: z.number().int().nonnegative(),
            local: z.number().int().nonnegative(),
          })
          .strict(),
        started: z.number().int().nonnegative(),
        menu: z.number().int().nonnegative(),
        gameplay: z.number().int().nonnegative(),
        failed: z.number().int().nonnegative(),
        oracleCompared: z.number().int().nonnegative(),
        oracleFramesMatched: z.number().int().nonnegative(),
        oracleAudioEqual: z.number().int().nonnegative(),
      })
      .strict(),
    entries: z.array(corpusEntryReportSchema),
    warnings: z.array(z.string()),
  })
  .strict()
  .superRefine((report, ctx) => {
    const ids = new Set<string>();
    report.entries.forEach((entry, index) => {
      if (ids.has(entry.id)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["entries", index, "id"], message: `duplicate entry id ${entry.id}` });
      }
      ids.add(entry.id);
    });
    const byKind: Record<CorpusKind, number> = { synthetic: 0, homebrew: 0, local: 0 };
    let started = 0;
    let menu = 0;
    let gameplay = 0;
    let failed = 0;
    let oracleCompared = 0;
    let oracleFramesMatched = 0;
    let oracleAudioEqual = 0;
    for (const entry of report.entries) {
      byKind[entry.kind]++;
      if (entry.milestones.starts) started++;
      if (entry.milestones.menu) menu++;
      if (entry.milestones.gameplay) gameplay++;
      if (entry.milestones.highest === "failed") failed++;
      if (entry.oracle) {
        oracleCompared++;
        oracleFramesMatched += entry.oracle.framesMatched;
        if (entry.oracle.audioEqual) oracleAudioEqual++;
      }
    }
    const summary = report.summary;
    if (summary.total !== report.entries.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["summary", "total"], message: "summary.total must match entries.length" });
    }
    for (const kind of CORPUS_KINDS) {
      if (summary.byKind[kind] !== byKind[kind]) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["summary", "byKind", kind], message: `byKind.${kind} must match entries` });
      }
    }
    const expected = { started, menu, gameplay, failed, oracleCompared, oracleFramesMatched, oracleAudioEqual };
    for (const [key, value] of Object.entries(expected)) {
      if (summary[key as keyof typeof expected] !== value) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["summary", key], message: `summary.${key} must match entries` });
      }
    }
  });

export class CorpusReportValidationError extends Error {
  readonly errors: string[];
  constructor(errors: string[]) {
    super(`Invalid corpus report: ${errors.join("; ")}`);
    this.name = "CorpusReportValidationError";
    this.errors = errors;
  }
}

export type CorpusReportValidationResult =
  | { success: true; report: CorpusReport }
  | { success: false; errors: string[] };

export function validateCorpusReport(value: unknown): CorpusReportValidationResult {
  const parsed = corpusReportSchema.safeParse(value);
  if (parsed.success) return { success: true, report: parsed.data as CorpusReport };
  return { success: false, errors: formatZodIssues(parsed.error) };
}

export function parseCorpusReport(value: unknown): CorpusReport {
  const result = validateCorpusReport(value);
  if (!result.success) throw new CorpusReportValidationError(result.errors);
  return result.report;
}

export function parseCorpusReportJson(text: string): CorpusReport {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new CorpusReportValidationError([`invalid JSON: ${errorMessage(error)}`]);
  }
  return parseCorpusReport(parsed);
}

// ---------------------------------------------------------------------------
// Прогон корпуса
// ---------------------------------------------------------------------------

export interface CorpusArtifactsOptions {
  /** Абсолютный каталог (CLI передаёт путь внутри workspace/extracted). */
  dir: string;
  /** Подпись каталога для отчёта (например `extracted/corpus`). */
  label?: string;
  /** Сохранять HardwareTrace эмулятора/оракула. */
  trace?: boolean;
  /** Дополнительно запустить оракул и сохранить эталонные кадры/трассу. */
  oracle?: boolean;
}

export interface CorpusRunOptions {
  entries: CorpusEntry[];
  frames?: number;
  region?: "ntsc" | "pal";
  maxSteps?: number;
  compareOracle?: boolean;
  useCache?: boolean;
  cacheDir?: string;
  snapshotFrames?: number[];
  thresholds?: Partial<CorpusClassificationThresholds>;
  artifacts?: CorpusArtifactsOptions;
}

export interface CorpusDependencies {
  runEmulator?: (rom: Uint8Array, options: EmulatorOptions) => EmulatorResult;
  runDifferentialBench?: typeof runDifferentialBench;
  runOracle?: typeof runOracle;
  isOracleAvailable?: () => boolean;
}

interface PreparedArtifact {
  role: CorpusArtifact["role"];
  file: string;
  bytes: Uint8Array;
  frame?: number;
  engine?: "emulator" | "oracle";
}

function pngFromFrame(frame: EmulatorVdpFrame): Buffer {
  const rgba = Buffer.from(frame.rgbaBase64, "base64");
  const png = new PNG({ width: frame.width, height: frame.height });
  png.data.set(rgba);
  return PNG.sync.write(png);
}

function mapFrameDigest(frame: EmulatorVdpFrame): CorpusFrameDigest {
  const rgba = Buffer.from(frame.rgbaBase64, "base64");
  return {
    frame: frame.frame,
    width: frame.width,
    height: frame.height,
    sha256: sha256HexBytes(rgba),
    displayEnabled: frame.displayEnabled,
  };
}

function summarizeOracleReport(report: DifferentialBenchReport): CorpusOracleSummary {
  return {
    engine: report.oracle.engine,
    id: report.oracle.id,
    libraryVersion: report.oracle.libraryVersion,
    framesRequested: report.frames.requested,
    framesCompared: report.frames.compared,
    framesMatched: report.frames.matched,
    firstDivergenceFrame: report.frames.firstDivergence?.frame ?? null,
    ramSnapshots: report.ram.snapshots.length,
    ramFirstDivergentFrame: report.ram.firstDivergentFrame,
    ramDifferingBytes: report.ram.totalDifferingBytes,
    audioEqual: report.audio.equal,
    audioFirstDivergingFrame: report.audio.firstDivergingFrame,
    pcmRmsOracle: roundMetric(report.audio.pcm.rmsOracle),
    pcmRmsEmulator: roundMetric(report.audio.pcm.rmsEmulator),
    pcmMaxAbsDelta: roundMetric(report.audio.pcm.maxAbsDelta),
    pcmBestLagSamples: report.audio.pcm.alignment.bestLagSamples,
    cacheHit: report.cache.hit,
    cacheWritten: report.cache.written,
    cacheKey: report.cache.key,
  };
}

function failedEntryReport(
  entry: CorpusEntry,
  config: { frames: number; region: "ntsc" | "pal"; maxSteps: number },
  input: OracleInputScript,
  failure: CorpusFailure,
  warnings: string[],
): CorpusEntryReport {
  return {
    id: entry.id,
    ...(entry.title !== undefined ? { title: entry.title } : {}),
    kind: entry.kind,
    rom: {
      size: entry.rom ? entry.rom.length : 0,
      sha256: entry.rom ? sha256HexBytes(entry.rom) : "0".repeat(64),
      ...(entry.romPath !== undefined ? { path: entry.romPath } : {}),
    },
    config,
    input,
    emulator: null,
    frames: [],
    milestones: { starts: false, menu: false, gameplay: false, highest: "failed" },
    evidence: {
      startsFrame: null,
      menuFrame: null,
      menuMode: null,
      stableRunFrames: 0,
      gameplayFrame: null,
      dynamicFrames: 0,
      inputChangeFrames: [],
      visibleFrames: 0,
    },
    failure,
    warnings,
  };
}

async function writeArtifacts(
  artifactsDir: string,
  entryId: string,
  artifacts: PreparedArtifact[],
  labelPrefix: string | null,
): Promise<CorpusArtifact[]> {
  const entryDir = path.join(artifactsDir, entryId);
  await fs.promises.mkdir(entryDir, { recursive: true });
  const result: CorpusArtifact[] = [];
  for (const artifact of artifacts) {
    const target = path.join(entryDir, artifact.file);
    if (!target.startsWith(entryDir + path.sep)) {
      throw new Error(`artifact path escapes entry directory: ${artifact.file}`);
    }
    await fs.promises.writeFile(target, artifact.bytes);
    result.push({
      role: artifact.role,
      file: labelPrefix ? `${labelPrefix}/${entryId}/${artifact.file}` : `${entryId}/${artifact.file}`,
      bytes: artifact.bytes.length,
      sha256: sha256HexBytes(artifact.bytes),
      ...(artifact.frame !== undefined ? { frame: artifact.frame } : {}),
      ...(artifact.engine !== undefined ? { engine: artifact.engine } : {}),
    });
  }
  return result;
}

function milestoneArtifactFrames(report: {
  evidence: CorpusEvidence;
  frames: CorpusFrameDigest[];
}): Array<{ role: string; frame: number }> {
  const roles: Array<{ role: string; frame: number | null }> = [
    { role: "starts", frame: report.evidence.startsFrame },
    { role: "menu", frame: report.evidence.menuFrame },
    { role: "gameplay", frame: report.evidence.gameplayFrame },
  ];
  const frames = report.frames;
  if (frames.length > 0) roles.push({ role: "last", frame: frames[frames.length - 1].frame });
  const seen = new Set<number>();
  const result: Array<{ role: string; frame: number }> = [];
  for (const item of roles) {
    if (item.frame === null || seen.has(item.frame)) continue;
    if (!frames.some((digest) => digest.frame === item.frame)) continue;
    seen.add(item.frame);
    result.push({ role: item.role, frame: item.frame });
  }
  return result;
}

export async function runCorpus(
  options: CorpusRunOptions,
  deps: CorpusDependencies = {},
): Promise<CorpusReport> {
  if (!Array.isArray(options.entries) || options.entries.length === 0) {
    throw new Error("corpus requires at least one entry");
  }
  const defaultFrames = options.frames ?? DEFAULT_CORPUS_FRAMES;
  if (!Number.isInteger(defaultFrames) || defaultFrames < 1 || defaultFrames > MAX_CORPUS_FRAMES) {
    throw new Error(`frames must be an integer in 1..${MAX_CORPUS_FRAMES}`);
  }
  const defaultRegion = options.region ?? "ntsc";
  if (defaultRegion !== "ntsc" && defaultRegion !== "pal") {
    throw new Error("region must be 'ntsc' or 'pal'");
  }
  if (options.maxSteps !== undefined && (!Number.isInteger(options.maxSteps) || options.maxSteps < 1 || options.maxSteps > MAX_CORPUS_STEPS)) {
    throw new Error(`maxSteps must be an integer in 1..${MAX_CORPUS_STEPS}`);
  }
  const thresholds = resolveThresholds(options.thresholds);
  const compareOracleDefault = options.compareOracle === true;
  const runEmulator = deps.runEmulator ?? runM68kEmulator;
  const runBench = deps.runDifferentialBench ?? runDifferentialBench;
  const runOracleDep = deps.runOracle ?? runOracle;
  const oracleCheck = deps.isOracleAvailable ?? isOracleAvailable;
  const artifacts = options.artifacts;
  if (artifacts) {
    if (!artifacts.dir || artifacts.dir.trim().length === 0) {
      throw new Error("artifacts.dir must be a non-empty path");
    }
    await fs.promises.mkdir(artifacts.dir, { recursive: true });
  }
  const seenIds = new Set<string>();
  for (const entry of options.entries) {
    if (!entryIdPattern.test(entry.id)) throw new Error(`invalid corpus entry id: ${entry.id}`);
    if (seenIds.has(entry.id)) throw new Error(`duplicate corpus entry id: ${entry.id}`);
    seenIds.add(entry.id);
  }

  const entries: CorpusEntryReport[] = [];
  const topWarnings: string[] = [];
  const anyCompareOracle =
    compareOracleDefault || options.entries.some((entry) => entry.compareOracle === true);
  if (artifacts?.oracle && !anyCompareOracle) {
    topWarnings.push("artifacts.oracle is ignored because oracle comparison is disabled (compareOracle=false)");
  }
  const artifactLabelPrefix = artifacts?.label ?? null;

  for (const entry of options.entries) {
    const frames = entry.frames ?? defaultFrames;
    if (!Number.isInteger(frames) || frames < 1 || frames > MAX_CORPUS_FRAMES) {
      throw new Error(`corpus entry ${entry.id}: frames must be an integer in 1..${MAX_CORPUS_FRAMES}`);
    }
    const region = entry.region ?? defaultRegion;
    if (region !== "ntsc" && region !== "pal") {
      throw new Error(`corpus entry ${entry.id}: region must be 'ntsc' or 'pal'`);
    }
    const maxSteps =
      entry.maxSteps ??
      options.maxSteps ??
      Math.min(MAX_CORPUS_STEPS, Math.max(DEFAULT_CORPUS_MAX_STEPS, frames * DEFAULT_CORPUS_STEPS_PER_FRAME));
    if (!Number.isInteger(maxSteps) || maxSteps < 1 || maxSteps > MAX_CORPUS_STEPS) {
      throw new Error(`corpus entry ${entry.id}: maxSteps must be an integer in 1..${MAX_CORPUS_STEPS}`);
    }
    const rawInput = entry.input ?? { schemaVersion: 1, events: [] };
    const input = parseOracleInputScript(rawInput, frames);
    const config = { frames, region, maxSteps } as const;

    if (entry.loadError !== undefined) {
      const warnings = [`failed to read ROM: ${entry.loadError}`];
      entries.push(failedEntryReport(entry, config, input, { category: "read-error", detail: entry.loadError }, warnings));
      continue;
    }
    if (!(entry.rom instanceof Uint8Array) || entry.rom.length === 0) {
      const detail = "ROM bytes are missing or empty";
      entries.push(failedEntryReport(entry, config, input, { category: "read-error", detail }, [detail]));
      continue;
    }

    const warnings: string[] = [];
    const unsupportedButtons = collectUnsupportedInputButtons(input);
    if (unsupportedButtons.length > 0) {
      warnings.push(
        `Input parity: RetroPad button(s) ${unsupportedButtons.join(", ")} are not representable in the emulator's 3-button controller byte and were ignored`,
      );
    }
    const inputMasks = buildOracleInputMaskTable(input, frames);
    const inputFrames: EmulatorInputFrame[] = Array.from({ length: frames }, (_, frame) => ({
      controller1: retropadMaskToGenesisControllerByte(inputMasks[frame]),
    }));
    const captureFrames = Array.from({ length: frames }, (_, frame) => frame);
    const wantTrace = artifacts?.trace === true;
    const emulatorOptions: EmulatorOptions = {
      maxFrames: frames,
      maxSteps,
      traceLimit: 0,
      exceptionMode: "vector",
      sentinelReturn: false,
      vdpRegion: region,
      captureVdpFrames: captureFrames,
      inputFrames,
      captureAudio: false,
      ...(wantTrace ? { hardwareTrace: true } : {}),
    };

    let emulatorResult: EmulatorResult;
    try {
      emulatorResult = runEmulator(entry.rom, emulatorOptions);
    } catch (error) {
      const detail = errorMessage(error);
      warnings.push(`emulator error: ${detail}`);
      entries.push(failedEntryReport(entry, config, input, { category: "emulator-error", detail }, warnings));
      continue;
    }
    warnings.push(...emulatorResult.warnings);
    const frameDigests = emulatorResult.vdpFrames.map(mapFrameDigest).sort((a, b) => a.frame - b.frame);
    const classification = classifyCorpusRun({
      frameDigests,
      input,
      stopReason: emulatorResult.stopReason,
      halted: emulatorResult.halted,
      frames: emulatorResult.frames,
      steps: emulatorResult.steps,
      thresholds,
    });

    const entryReport: CorpusEntryReport = {
      id: entry.id,
      ...(entry.title !== undefined ? { title: entry.title } : {}),
      kind: entry.kind,
      rom: {
        size: entry.rom.length,
        sha256: sha256HexBytes(entry.rom),
        ...(entry.romPath !== undefined ? { path: entry.romPath } : {}),
      },
      config,
      input,
      emulator: {
        stopReason: emulatorResult.stopReason,
        halted: emulatorResult.halted,
        frames: emulatorResult.frames,
        steps: emulatorResult.steps,
        cycles: emulatorResult.cycles,
        capturedFrames: emulatorResult.vdpFrames.length,
      },
      frames: frameDigests,
      milestones: classification.milestones,
      evidence: classification.evidence,
      failure: classification.failure,
      warnings,
    };

    const compareOracle = entry.compareOracle ?? compareOracleDefault;
    let differentialReport: DifferentialBenchReport | undefined;
    if (compareOracle) {
      if (deps.runDifferentialBench || oracleCheck()) {
        try {
          differentialReport = await runBench({
            rom: entry.rom,
            frames,
            input,
            region,
            maxSteps,
            useCache: options.useCache,
            ...(options.cacheDir !== undefined ? { cacheDir: options.cacheDir } : {}),
            ...(options.snapshotFrames !== undefined ? { snapshotFrames: options.snapshotFrames } : {}),
          });
          entryReport.oracle = summarizeOracleReport(differentialReport);
          warnings.push(...differentialReport.warnings);
        } catch (error) {
          const message = `Oracle comparison skipped for ${entry.id}: ${errorMessage(error)}`;
          warnings.push(message);
          topWarnings.push(message);
        }
      } else {
        const message = `Oracle comparison skipped for ${entry.id}: oracle is not installed`;
        warnings.push(message);
        topWarnings.push(message);
      }
    }

    if (artifacts) {
      const prepared: PreparedArtifact[] = [];
      const toolFrames = milestoneArtifactFrames(entryReport);
      const framesByNumber = new Map(emulatorResult.vdpFrames.map((frame) => [frame.frame, frame]));
      for (const item of toolFrames) {
        const frame = framesByNumber.get(item.frame);
        if (!frame) continue;
        prepared.push({
          role: "emulator-frame",
          file: `emulator-frame-${item.frame}.png`,
          bytes: pngFromFrame(frame),
          frame: item.frame,
          engine: "emulator",
        });
      }
      if (wantTrace && emulatorResult.hardwareTrace) {
        prepared.push({
          role: "emulator-trace",
          file: "emulator-trace.json",
          bytes: Buffer.from(`${stringifyHardwareTrace(emulatorResult.hardwareTrace)}\n`, "utf8"),
        });
      }
      if (compareOracle && differentialReport) {
        prepared.push({
          role: "differential-report",
          file: "differential-bench.json",
          bytes: Buffer.from(`${JSON.stringify(differentialReport, null, 2)}\n`, "utf8"),
        });
      }
      if (compareOracle && artifacts.oracle && (deps.runOracle || oracleCheck())) {
        try {
          const oracleFrames = toolFrames.map((item) => item.frame);
          const oracleResult = await runOracleDep({
            rom: entry.rom,
            frames,
            input,
            capturePngFrames: oracleFrames.length > 0 ? oracleFrames : [Math.min(frames - 1, 0)],
            snapshotFrames: [],
            includeFrameDigests: false,
            includeMemoryData: false,
            includeAudioWav: false,
            ...(wantTrace ? { captureHardwareTrace: true } : {}),
          });
          for (const capture of oracleResult.captures) {
            if (!oracleFrames.includes(capture.frame)) continue;
            prepared.push({
              role: "oracle-frame",
              file: `oracle-frame-${capture.frame}.png`,
              bytes: Buffer.from(capture.pngBase64, "base64"),
              frame: capture.frame,
              engine: "oracle",
            });
          }
          if (wantTrace && oracleResult.hardwareTrace) {
            prepared.push({
              role: "oracle-trace",
              file: "oracle-trace.json",
              bytes: Buffer.from(`${stringifyHardwareTrace(oracleResult.hardwareTrace)}\n`, "utf8"),
            });
          }
        } catch (error) {
          const message = `Oracle artifacts skipped for ${entry.id}: ${errorMessage(error)}`;
          warnings.push(message);
          topWarnings.push(message);
        }
      }
      if (prepared.length > 0) {
        try {
          entryReport.artifacts = await writeArtifacts(
            artifacts.dir,
            entry.id,
            prepared,
            artifactLabelPrefix,
          );
        } catch (error) {
          const message = `Artifacts failed for ${entry.id}: ${errorMessage(error)}`;
          warnings.push(message);
          topWarnings.push(message);
        }
      }
    }

    entries.push(entryReport);
  }

  const byKind: Record<CorpusKind, number> = { synthetic: 0, homebrew: 0, local: 0 };
  let started = 0;
  let menu = 0;
  let gameplay = 0;
  let failed = 0;
  let oracleCompared = 0;
  let oracleFramesMatched = 0;
  let oracleAudioEqual = 0;
  for (const entry of entries) {
    byKind[entry.kind]++;
    if (entry.milestones.starts) started++;
    if (entry.milestones.menu) menu++;
    if (entry.milestones.gameplay) gameplay++;
    if (entry.milestones.highest === "failed") failed++;
    if (entry.oracle) {
      oracleCompared++;
      oracleFramesMatched += entry.oracle.framesMatched;
      if (entry.oracle.audioEqual) oracleAudioEqual++;
    }
  }

  const report: CorpusReport = {
    schemaVersion: CORPUS_REPORT_SCHEMA_VERSION,
    format: CORPUS_REPORT_FORMAT,
    source: { tool: "ai-gen-reverser", version: CORPUS_SOURCE_VERSION },
    config: {
      defaultFrames,
      region: defaultRegion,
      oracleComparison: compareOracleDefault,
      thresholds,
      artifactsDirectory: artifacts ? artifacts.label ?? null : null,
    },
    summary: {
      total: entries.length,
      byKind,
      started,
      menu,
      gameplay,
      failed,
      oracleCompared,
      oracleFramesMatched,
      oracleAudioEqual,
    },
    entries,
    warnings: [...new Set(topWarnings)],
  };
  // Самопроверка собранного отчёта (ловит рассинхрон до записи).
  return parseCorpusReport(report);
}

// ---------------------------------------------------------------------------
// След для сравнения/дедупликации (без таймстемпов и абсолютных путей)
// ---------------------------------------------------------------------------

export function computeCorpusReportHash(report: CorpusReport): string {
  return sha256HexBytes(Buffer.from(canonicalJson(report), "utf8"));
}
