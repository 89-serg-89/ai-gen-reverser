// Этап 12.5: корпусный прогон ROM через браузерный рантайм точной копии (headless).
// Для каждой записи компилируется linked-ядро (m68k-linked-core) и исполняется тем же
// WASM-ядром/headless-сессией, что и в браузере, без DOM/Canvas; классификация стадий
// (starts/menu/gameplay/failed) переиспользует corpus-классификатор и входные скрипты.

import { z } from "zod";
import { sha256Hex } from "@ai-gen-reverser/contracts/content-hash.js";
import { compileLinkedCore } from "../core/m68k-linked-core.js";
import {
  runNativeHeadless,
  type NativeHeadlessAudioDigest,
} from "@ai-gen-reverser/runtime/remake/native-headless.js";
import {
  DEFAULT_CORPUS_FRAMES,
  DEFAULT_CORPUS_THRESHOLDS,
  M68K_STOP_REASONS,
  MAX_CORPUS_FRAMES,
  classifyCorpusRun,
  type CorpusClassificationThresholds,
  type CorpusEntry,
  type CorpusEvidence,
  type CorpusFailure,
  type CorpusFrameDigest,
  type CorpusKind,
  type CorpusMilestones,
} from "./corpus.js";
import {
  buildOracleInputMaskTable,
  parseOracleInputScript,
  type OracleInputScript,
} from "./oracle-input.js";

export const BROWSER_CORPUS_REPORT_SCHEMA_VERSION = 1 as const;
export const BROWSER_CORPUS_REPORT_FORMAT = "browser-corpus" as const;
export const BROWSER_CORPUS_SOURCE_VERSION = "0.1.0" as const;

export interface BrowserCorpusBudgets {
  maxStartupMs: number;
  maxFrameMs: number;
}

export const DEFAULT_BROWSER_CORPUS_BUDGETS: BrowserCorpusBudgets = {
  maxStartupMs: 2000,
  maxFrameMs: 1000 / 60,
};

export interface BrowserCorpusDependencies {
  compileLinkedCore?: typeof compileLinkedCore;
  runNativeHeadless?: typeof runNativeHeadless;
}

export interface BrowserCorpusRunOptions {
  entries: CorpusEntry[];
  frames?: number;
  region?: "ntsc" | "pal";
  thresholds?: Partial<CorpusClassificationThresholds>;
  budgets?: Partial<BrowserCorpusBudgets>;
  captureAudio?: boolean;
  /** Замерять timing/fps (по умолчанию true; для детерминированных тестов можно false). */
  measure?: boolean;
  now?: () => number;
}

export interface BrowserCorpusEntryPerformance {
  startupMs: number;
  runMs: number;
  totalMs: number;
  msPerFrame: number;
  fps: number;
  budgets: {
    maxStartupMs: number;
    maxFrameMs: number;
    startupOk: boolean;
    frameOk: boolean;
    withinBudget: boolean;
  };
}

export interface BrowserCorpusEntryReport {
  id: string;
  title?: string;
  kind: CorpusKind;
  rom: { size: number; sha256: string; path?: string };
  config: { frames: number; region: "ntsc" | "pal" };
  input: OracleInputScript;
  browser: {
    framesRun: number;
    steps: number;
    cycles: number;
    halted: boolean;
    stopReason: string;
    interrupts: number;
    exceptions: number;
    audio?: NativeHeadlessAudioDigest;
  } | null;
  frames: CorpusFrameDigest[];
  milestones: CorpusMilestones;
  evidence: CorpusEvidence;
  failure: CorpusFailure | null;
  performance?: BrowserCorpusEntryPerformance;
  warnings: string[];
}

export interface BrowserCorpusReport {
  schemaVersion: 1;
  format: "browser-corpus";
  source: { tool: "ai-gen-reverser"; version: string };
  config: {
    frames: number;
    region: "ntsc" | "pal";
    thresholds: CorpusClassificationThresholds;
    budgets: BrowserCorpusBudgets;
    measured: boolean;
  };
  summary: {
    total: number;
    byKind: Record<CorpusKind, number>;
    started: number;
    menu: number;
    gameplay: number;
    failed: number;
    measured: number;
    withinBudget: number;
  };
  entries: BrowserCorpusEntryReport[];
  warnings: string[];
}

const sha256Pattern = /^[0-9a-f]{64}$/;
const entryIdPattern = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function roundMetric(value: number, digits = 3): number {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** digits;
  const rounded = Math.round(value * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function resolveBudgets(overrides: Partial<BrowserCorpusBudgets> = {}): BrowserCorpusBudgets {
  const resolved = { ...DEFAULT_BROWSER_CORPUS_BUDGETS, ...overrides };
  if (!Number.isFinite(resolved.maxStartupMs) || resolved.maxStartupMs <= 0) {
    throw new Error("browser corpus maxStartupMs must be a positive number");
  }
  if (!Number.isFinite(resolved.maxFrameMs) || resolved.maxFrameMs <= 0) {
    throw new Error("browser corpus maxFrameMs must be a positive number");
  }
  return resolved;
}

const M68K_STOP_REASON_SET: ReadonlySet<string> = new Set(M68K_STOP_REASONS);

/** RetroPad-маска (oracle-input) → 12-битная маска InputState браузерного рантайма. */
function retropadMaskToInputMask(retropadMask: number): number {
  let mask = 0;
  if (retropadMask & (1 << 4)) mask |= 0x0001; // up
  if (retropadMask & (1 << 5)) mask |= 0x0002; // down
  if (retropadMask & (1 << 6)) mask |= 0x0004; // left
  if (retropadMask & (1 << 7)) mask |= 0x0008; // right
  if (retropadMask & (1 << 8)) mask |= 0x0010; // a
  if (retropadMask & (1 << 0)) mask |= 0x0020; // b
  if (retropadMask & (1 << 3)) mask |= 0x0080; // start
  if (retropadMask & (1 << 9)) mask |= 0x0100; // x
  if (retropadMask & (1 << 1)) mask |= 0x0200; // y
  if (retropadMask & (1 << 10)) mask |= 0x0400; // l → z
  if (retropadMask & (1 << 11)) mask |= 0x0800; // r → mode
  return mask;
}

function toCorpusStopReason(halted: boolean, reason: string): string {
  if (!halted) return "frame-limit";
  if (M68K_STOP_REASON_SET.has(reason)) return reason;
  // out-of-range/indirect-bounds/halted от compiled-ядра — эквивалент неподдержанного кода.
  return "unsupported-opcode";
}

function failedEntry(
  entry: CorpusEntry,
  config: { frames: number; region: "ntsc" | "pal" },
  input: OracleInputScript,
  failure: CorpusFailure,
  warnings: string[],
): BrowserCorpusEntryReport {
  return {
    id: entry.id,
    ...(entry.title !== undefined ? { title: entry.title } : {}),
    kind: entry.kind,
    rom: {
      size: entry.rom ? entry.rom.length : 0,
      sha256: entry.rom ? sha256Hex(entry.rom) : "0".repeat(64),
      ...(entry.romPath !== undefined ? { path: entry.romPath } : {}),
    },
    config,
    input,
    browser: null,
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

export async function runBrowserCorpus(
  options: BrowserCorpusRunOptions,
  deps: BrowserCorpusDependencies = {},
): Promise<BrowserCorpusReport> {
  if (!Array.isArray(options.entries) || options.entries.length === 0) {
    throw new Error("browser corpus requires at least one entry");
  }
  const defaultFrames = options.frames ?? DEFAULT_CORPUS_FRAMES;
  if (!Number.isInteger(defaultFrames) || defaultFrames < 1 || defaultFrames > MAX_CORPUS_FRAMES) {
    throw new Error(`frames must be an integer in 1..${MAX_CORPUS_FRAMES}`);
  }
  const defaultRegion = options.region ?? "ntsc";
  if (defaultRegion !== "ntsc" && defaultRegion !== "pal") {
    throw new Error("region must be 'ntsc' or 'pal'");
  }
  const thresholds: CorpusClassificationThresholds = {
    ...DEFAULT_CORPUS_THRESHOLDS,
    ...(options.thresholds ?? {}),
  };
  for (const [key, value] of Object.entries(thresholds)) {
    if (!Number.isInteger(value) || value < 1) {
      throw new Error(`${key} must be a positive integer`);
    }
  }
  const budgets = resolveBudgets(options.budgets ?? {});
  const measure = options.measure !== false;
  const now = options.now ?? (() => performance.now());
  const compile = deps.compileLinkedCore ?? compileLinkedCore;
  const runHeadless = deps.runNativeHeadless ?? runNativeHeadless;

  const entries: BrowserCorpusEntryReport[] = [];
  const topWarnings: string[] = [];
  const seenIds = new Set<string>();
  for (const entry of options.entries) {
    if (!entryIdPattern.test(entry.id)) throw new Error(`invalid corpus entry id: ${entry.id}`);
    if (seenIds.has(entry.id)) throw new Error(`duplicate corpus entry id: ${entry.id}`);
    seenIds.add(entry.id);
    if (entry.kind !== "synthetic" && entry.kind !== "homebrew" && entry.kind !== "local") {
      throw new Error(`browser corpus entry ${entry.id}: invalid kind '${String(entry.kind)}'`);
    }
    if (
      entry.title !== undefined &&
      (typeof entry.title !== "string" || entry.title.trim().length === 0)
    ) {
      throw new Error(`browser corpus entry ${entry.id}: title must be a non-empty string`);
    }
  }

  for (const entry of options.entries) {
    const frames = entry.frames ?? defaultFrames;
    if (!Number.isInteger(frames) || frames < 1 || frames > MAX_CORPUS_FRAMES) {
      throw new Error(
        `browser corpus entry ${entry.id}: frames must be an integer in 1..${MAX_CORPUS_FRAMES}`,
      );
    }
    const region = entry.region ?? defaultRegion;
    if (region !== "ntsc" && region !== "pal") {
      throw new Error(`browser corpus entry ${entry.id}: region must be 'ntsc' or 'pal'`);
    }
    const input = parseOracleInputScript(entry.input ?? { schemaVersion: 1, events: [] }, frames);
    const config = { frames, region } as const;
    const warnings: string[] = [];
    if (entry.loadError !== undefined) {
      warnings.push(`failed to read ROM: ${entry.loadError}`);
      entries.push(
        failedEntry(entry, config, input, { category: "read-error", detail: entry.loadError }, warnings),
      );
      continue;
    }
    if (!(entry.rom instanceof Uint8Array) || entry.rom.length === 0) {
      const detail = "ROM bytes are missing or empty";
      entries.push(
        failedEntry(entry, config, input, { category: "read-error", detail }, [detail]),
      );
      continue;
    }

    let compiled: ReturnType<typeof compileLinkedCore>;
    try {
      compiled = compile(entry.rom, {});
    } catch (error) {
      const detail = `compile failed: ${errorMessage(error)}`;
      warnings.push(detail);
      entries.push(
        failedEntry(entry, config, input, { category: "emulator-error", detail }, warnings),
      );
      continue;
    }

    const inputMasks = Array.from(
      buildOracleInputMaskTable(input, frames),
      retropadMaskToInputMask,
    );
    const startedAt = measure ? now() : 0;
    let headless: ReturnType<typeof runNativeHeadless>;
    try {
      headless = runHeadless({
        rom: entry.rom,
        wasm: compiled.wasm,
        frames,
        region,
        captureAudio: options.captureAudio === true,
        inputMasks,
        digest: "all",
        ...(measure ? { now } : {}),
      });
    } catch (error) {
      const detail = errorMessage(error);
      warnings.push(`browser runtime error: ${detail}`);
      entries.push(
        failedEntry(entry, config, input, { category: "emulator-error", detail }, warnings),
      );
      continue;
    }
    const measuredTotal = measure ? roundMetric(now() - startedAt) : 0;
    const frameDigests: CorpusFrameDigest[] = headless.digests.map((digest) => ({
      frame: digest.frame,
      width: digest.width,
      height: digest.height,
      sha256: digest.sha256,
      displayEnabled: digest.displayEnabled,
    }));
    const corpusStopReason = toCorpusStopReason(headless.halted, headless.stopReason);
    const classification = classifyCorpusRun({
      frameDigests,
      input,
      stopReason: corpusStopReason as never,
      halted: headless.halted,
      frames: headless.framesRun,
      steps: headless.steps,
      thresholds,
    });
    let performance: BrowserCorpusEntryPerformance | undefined;
    if (measure) {
      const timing = headless.timing;
      const startupMs = timing ? timing.createMs : roundMetric(measuredTotal);
      const runMs = timing ? timing.runMs : roundMetric(measuredTotal);
      const totalMs = timing ? timing.totalMs : roundMetric(measuredTotal);
      const msPerFrame = timing ? timing.msPerFrame : roundMetric(totalMs / Math.max(1, headless.framesRun));
      const fps = msPerFrame > 0 ? roundMetric(1000 / msPerFrame) : 0;
      const startupOk = startupMs <= budgets.maxStartupMs;
      const frameOk = msPerFrame <= budgets.maxFrameMs;
      performance = {
        startupMs,
        runMs,
        totalMs,
        msPerFrame,
        fps,
        budgets: {
          maxStartupMs: budgets.maxStartupMs,
          maxFrameMs: budgets.maxFrameMs,
          startupOk,
          frameOk,
          withinBudget: startupOk && frameOk,
        },
      };
      if (!startupOk) {
        warnings.push(
          `budget: startup ${startupMs}ms > ${budgets.maxStartupMs}ms`,
        );
      }
      if (!frameOk) {
        warnings.push(
          `budget: frame ${msPerFrame}ms > ${roundMetric(budgets.maxFrameMs)}ms (${fps} fps)`,
        );
      }
    }

    entries.push({
      id: entry.id,
      ...(entry.title !== undefined ? { title: entry.title } : {}),
      kind: entry.kind,
      rom: {
        size: entry.rom.length,
        sha256: sha256Hex(entry.rom),
        ...(entry.romPath !== undefined ? { path: entry.romPath } : {}),
      },
      config,
      input,
      browser: {
        framesRun: headless.framesRun,
        steps: headless.steps,
        cycles: headless.cycles,
        halted: headless.halted,
        stopReason: headless.stopReason,
        interrupts: headless.interrupts,
        exceptions: headless.exceptions,
        ...(headless.audio ? { audio: headless.audio } : {}),
      },
      frames: frameDigests,
      milestones: classification.milestones,
      evidence: classification.evidence,
      failure: classification.failure,
      ...(performance ? { performance } : {}),
      warnings,
    });
  }

  const byKind: Record<CorpusKind, number> = { synthetic: 0, homebrew: 0, local: 0 };
  let started = 0;
  let menu = 0;
  let gameplay = 0;
  let failed = 0;
  let measured = 0;
  let withinBudget = 0;
  for (const entry of entries) {
    byKind[entry.kind]++;
    if (entry.milestones.starts) started++;
    if (entry.milestones.menu) menu++;
    if (entry.milestones.gameplay) gameplay++;
    if (entry.milestones.highest === "failed") failed++;
    if (entry.performance) {
      measured++;
      if (entry.performance.budgets.withinBudget) withinBudget++;
    }
  }
  for (const entry of entries) {
    for (const warning of entry.warnings) topWarnings.push(`${entry.id}: ${warning}`);
  }
  return {
    schemaVersion: BROWSER_CORPUS_REPORT_SCHEMA_VERSION,
    format: BROWSER_CORPUS_REPORT_FORMAT,
    source: { tool: "ai-gen-reverser", version: BROWSER_CORPUS_SOURCE_VERSION },
    config: {
      frames: defaultFrames,
      region: defaultRegion,
      thresholds,
      budgets,
      measured: measure,
    },
    summary: {
      total: entries.length,
      byKind,
      started,
      menu,
      gameplay,
      failed,
      measured,
      withinBudget,
    },
    entries,
    warnings: topWarnings,
  };
}

// ---------------------------------------------------------------------------
// zod-валидация отчёта
// ---------------------------------------------------------------------------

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
    highest: z.enum(["failed", "starts", "menu", "gameplay"]),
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
    category: z.enum([
      "read-error",
      "emulator-error",
      "fatal-stop",
      "step-limit",
      "no-display",
      "no-menu",
      "no-gameplay",
    ]),
    detail: z.string(),
  })
  .strict();

const inputSchema = z
  .object({
    schemaVersion: z.literal(1),
    events: z.array(
      z
        .object({
          frame: z.number().int().nonnegative(),
          buttons: z.array(
            z.enum(["b", "y", "select", "start", "up", "down", "left", "right", "a", "x", "l", "r"]),
          ),
        })
        .strict(),
    ),
  })
  .strict();

const audioSchema = z
  .object({
    samples: z.number().int().nonnegative(),
    bytes: z.number().int().nonnegative(),
    sha256: z.string().regex(sha256Pattern),
    rms: z.number().nonnegative(),
  })
  .strict();

const performanceSchema = z
  .object({
    startupMs: z.number().nonnegative(),
    runMs: z.number().nonnegative(),
    totalMs: z.number().nonnegative(),
    msPerFrame: z.number().nonnegative(),
    fps: z.number().nonnegative(),
    budgets: z
      .object({
        maxStartupMs: z.number().positive(),
        maxFrameMs: z.number().positive(),
        startupOk: z.boolean(),
        frameOk: z.boolean(),
        withinBudget: z.boolean(),
      })
      .strict(),
  })
  .strict();

const entrySchema = z
  .object({
    id: z.string().regex(entryIdPattern),
    title: z.string().min(1).optional(),
    kind: z.enum(["synthetic", "homebrew", "local"]),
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
      })
      .strict(),
    input: inputSchema,
    browser: z
      .object({
        framesRun: z.number().int().nonnegative(),
        steps: z.number().int().nonnegative(),
        cycles: z.number().int().nonnegative(),
        halted: z.boolean(),
        stopReason: z.string().min(1),
        interrupts: z.number().int().nonnegative(),
        exceptions: z.number().int().nonnegative(),
        audio: audioSchema.optional(),
      })
      .strict()
      .nullable(),
    frames: z.array(frameDigestSchema),
    milestones: milestonesSchema,
    evidence: evidenceSchema,
    failure: failureSchema.nullable(),
    performance: performanceSchema.optional(),
    warnings: z.array(z.string()),
  })
  .strict();

const reportSchema = z
  .object({
    schemaVersion: z.literal(BROWSER_CORPUS_REPORT_SCHEMA_VERSION),
    format: z.literal(BROWSER_CORPUS_REPORT_FORMAT),
    source: z.object({ tool: z.literal("ai-gen-reverser"), version: z.string().min(1) }).strict(),
    config: z
      .object({
        frames: z.number().int().min(1).max(MAX_CORPUS_FRAMES),
        region: z.enum(["ntsc", "pal"]),
        thresholds: z
          .object({
            stableFrames: z.number().int().positive(),
            dynamicFrames: z.number().int().positive(),
            inputResponseFrames: z.number().int().positive(),
          })
          .strict(),
        budgets: z
          .object({
            maxStartupMs: z.number().positive(),
            maxFrameMs: z.number().positive(),
          })
          .strict(),
        measured: z.boolean(),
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
        measured: z.number().int().nonnegative(),
        withinBudget: z.number().int().nonnegative(),
      })
      .strict(),
    entries: z.array(entrySchema),
    warnings: z.array(z.string()),
  })
  .strict()
  .superRefine((report, ctx) => {
    if (report.summary.total !== report.entries.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["summary", "total"],
        message: "summary.total must match entries.length",
      });
    }
    const byKind: Record<CorpusKind, number> = { synthetic: 0, homebrew: 0, local: 0 };
    let started = 0;
    let menu = 0;
    let gameplay = 0;
    let failed = 0;
    let measured = 0;
    let withinBudget = 0;
    for (const entry of report.entries) {
      byKind[entry.kind]++;
      if (entry.milestones.starts) started++;
      if (entry.milestones.menu) menu++;
      if (entry.milestones.gameplay) gameplay++;
      if (entry.milestones.highest === "failed") failed++;
      if (entry.performance) {
        measured++;
        if (entry.performance.budgets.withinBudget) withinBudget++;
      }
    }
    const expected = { byKind, started, menu, gameplay, failed, measured, withinBudget };
    for (const [key, value] of Object.entries(expected)) {
      if (key === "byKind") {
        for (const kind of ["synthetic", "homebrew", "local"] as const) {
          if (report.summary.byKind[kind] !== byKind[kind]) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["summary", "byKind", kind],
              message: `summary.byKind.${kind} must match entries`,
            });
          }
        }
      } else if ((report.summary as Record<string, unknown>)[key] !== value) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["summary", key],
          message: `summary.${key} must match entries`,
        });
      }
    }
  });

export class BrowserCorpusReportValidationError extends Error {
  readonly errors: string[];
  constructor(errors: string[]) {
    super(`Invalid browser corpus report: ${errors.join("; ")}`);
    this.name = "BrowserCorpusReportValidationError";
    this.errors = errors;
  }
}

export function validateBrowserCorpusReport(
  value: unknown,
): { success: true; report: BrowserCorpusReport } | { success: false; errors: string[] } {
  const parsed = reportSchema.safeParse(value);
  if (parsed.success) return { success: true, report: parsed.data as BrowserCorpusReport };
  return {
    success: false,
    errors: parsed.error.issues.map((issue) => {
      const where = issue.path.length > 0 ? issue.path.join(".") : "(root)";
      return `${where}: ${issue.message}`;
    }),
  };
}

export function parseBrowserCorpusReport(value: unknown): BrowserCorpusReport {
  const result = validateBrowserCorpusReport(value);
  if (!result.success) throw new BrowserCorpusReportValidationError(result.errors);
  return result.report;
}

export function parseBrowserCorpusReportJson(text: string): BrowserCorpusReport {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new BrowserCorpusReportValidationError([`invalid JSON: ${errorMessage(error)}`]);
  }
  return parseBrowserCorpusReport(parsed);
}

export function stringifyBrowserCorpusReport(report: BrowserCorpusReport): string {
  return `${JSON.stringify(parseBrowserCorpusReport(report), null, 2)}\n`;
}
