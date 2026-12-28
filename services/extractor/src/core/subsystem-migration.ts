// Этап 14.2: «удушающая» миграция подсистем (strangler fig) с проверкой по точному ядру.
// Порядок: input → movement → ai → combat → hud → menu → map. На каждом шаге функции
// очередной подсистемы из lifted-program исполняются пошаговыми TS-функциями (тот же
// эмиттер семантики, что у точного TS-бэкенда) вместо скомпилированного WASM-ядра;
// прогон на HLE сверяется с эталонным прогоном точного ядра (VDP-кадры, RAM, регистры,
// такты, остановка, опционально PCM). При первом расхождении миграция останавливается,
// последующие подсистемы остаются pending.

import { createRequire } from "node:module";
import * as vm from "node:vm";
import type * as TypeScript from "typescript";
import { canonicalJson, sha256Hex } from "@ai-gen-reverser/contracts/content-hash.js";
import {
  parseLiftedProgram,
  type LiftedFunction,
  type LiftedProgram,
  type LiftedSubsystemId,
} from "@ai-gen-reverser/contracts/lifted-program.js";
import {
  MIGRATION_MAX_FRAMES,
  MIGRATION_ORDER,
  SUBSYSTEM_MIGRATION_FORMAT,
  SUBSYSTEM_MIGRATION_GENERATOR,
  SUBSYSTEM_MIGRATION_GENERATOR_VERSION,
  SUBSYSTEM_MIGRATION_SCHEMA_VERSION,
  computeSubsystemMigrationHash,
  parseSubsystemMigration,
  type MigrationCoverage,
  type MigrationDivergence,
  type MigrationFunction,
  type MigrationRunSummary,
  type MigrationStage,
  type MigrationStageStatus,
  type MigrationSubsystemId,
  type SubsystemMigrationReport,
} from "@ai-gen-reverser/contracts/subsystem-migration.js";
import {
  M68K_TS_RUNTIME_HELPERS,
  M68kTsBodyEmitter,
} from "./m68k-ts-backend.js";
import type { M68kCoreIndirectCheck, M68kCoreProgram } from "./m68k-ir.js";
import {
  linkM68kProgram,
  parseM68kLinkedProgram,
  type M68kLinkedFunction,
  type M68kLinkedProgram,
  type M68kLinkProgramOptions,
} from "./m68k-linked-program.js";
import {
  createM68kHleCoreFromWasm,
  runM68kHle,
  type M68kHleCore,
  type M68kHleCoreState,
  type M68kHleMemory,
  type M68kHleRunResult,
} from "./m68k-hle-runtime.js";
import { emitM68kCoreWasm, loadM68kWasmModule } from "./m68k-wasm-backend.js";

export const DEFAULT_MIGRATION_FRAMES = 60;
export const MIGRATION_MAX_FRAMES_ALLOWED = MIGRATION_MAX_FRAMES;

export class SubsystemMigrationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SubsystemMigrationError";
  }
}

export interface MigrateSubsystemsOptions {
  rom: Uint8Array;
  /** Отчёт `lifted-program` v1 (объект или JSON-строка). */
  lifted: LiftedProgram | unknown;
  /** Готовая связанная программа `m68k-linked-program`; иначе ROM линкуется. */
  linked?: M68kLinkedProgram | unknown;
  linkOptions?: M68kLinkProgramOptions;
  /** Переопределение game id (иначе из lifted-program). */
  game?: string;
  /** Кадры проверочного прогона (1..600, по умолчанию 60). */
  frames?: number;
  region?: "ntsc" | "pal";
  /** 12-битные маски ввода по кадрам; отсутствующие = 0. */
  inputMasks?: readonly number[];
  /** Захватывать и сравнивать PCM (sample-based HLE-модель). */
  audio?: boolean;
  /** Лимит инструкций на прогон. */
  maxSteps?: number;
  /** Запасная динамическая интерпретация (по умолчанию выключена). */
  fallback?: boolean;
  /** Требовать исполнения каждой функции подсистемы (по умолчанию true). */
  requireCoverage?: boolean;
}

type SteppedFunction = (memory: M68kHleMemory, state: M68kHleCoreState) => void;

interface PreparedFunction {
  lifted: LiftedFunction;
  linked: M68kLinkedFunction;
  invoke: SteppedFunction;
  steppedSourceSha256: string;
  metadata: MigrationFunction;
}

interface ActiveEntry {
  functionId: string;
  subsystem: MigrationSubsystemId;
  invoke: SteppedFunction;
}

interface ActiveTable {
  byPc: Map<number, ActiveEntry>;
}

interface WrapperStats {
  executedInstructionsByFunction: Map<string, number>;
}

export interface MigrationRunDigest {
  frames: number;
  steps: number;
  cycles: number;
  stopReason: string;
  halted: boolean;
  frameFrames: number[];
  frameDigests: string[];
  frameHashes: string[];
  framesDigestSha256: string;
  finalFrameSha256: string | null;
  ramFrames: number[];
  ramDigests: string[];
  ramHashes: string[];
  ramDigestSha256: string;
  finalRamSha256: string | null;
  finalStateSha256: string;
  audioSha256: string | null;
  interrupts: number;
  exceptions: number;
  interruptsSha256: string;
  exceptionsSha256: string;
  registers: {
    pc: number;
    sr: number;
    usp: number;
    ssp: number;
    d: number[];
    a: number[];
  };
}

function hexAddress(value: number): string {
  return `0x${(value >>> 0).toString(16).toUpperCase().padStart(6, "0")}`;
}

function isMigrationSubsystem(subsystem: LiftedSubsystemId): subsystem is MigrationSubsystemId {
  return (MIGRATION_ORDER as readonly string[]).includes(subsystem);
}

function buildIndirectChecks(linked: M68kLinkedProgram): M68kCoreIndirectCheck[] {
  return linked.indirectSites.map((site) => ({
    instructionAddress: site.instructionAddress,
    check: site.check,
    bounds: site.bounds.map((range) => ({ ...range })),
    resolvedTargets: [...site.resolvedTargets],
  }));
}

function buildCoreProgram(linked: M68kLinkedProgram): M68kCoreProgram {
  const instructions = linked.functions
    .flatMap((fn) => fn.instructions)
    .sort((a, b) => a.address - b.address);
  return {
    schemaVersion: linked.schemaVersion,
    format: linked.format,
    generator: linked.generator,
    generatorVersion: linked.generatorVersion,
    entryAddress: linked.entryAddress,
    instructions,
    contentHash: linked.contentHash,
  };
}

function createExactCore(linked: M68kLinkedProgram, indirectChecks: M68kCoreIndirectCheck[]): M68kHleCore {
  const wasm = emitM68kCoreWasm(buildCoreProgram(linked), { indirectChecks });
  return createM68kHleCoreFromWasm(loadM68kWasmModule(wasm));
}

function buildMigrationRuntimeSource(): string {
  const helpers = M68K_TS_RUNTIME_HELPERS.replace(/^function /gm, "export function ");
  return `export interface M68kCoreMemory {
  read8(address: number): number;
  read16(address: number): number;
  read32(address: number): number;
  write8(address: number, value: number): void;
  write16(address: number, value: number): void;
  write32(address: number, value: number): void;
}

export interface M68kCoreState {
  d: number[];
  a: number[];
  sr: number;
  pc: number;
  usp: number;
  ssp: number;
  steps: number;
  cycles: number;
  refreshCycles: number;
  halted: boolean;
  stopReason: string | null;
}

${helpers}`;
}

function steppedIdentifier(name: string): string {
  return `migrated_${name}`;
}

function emitSteppedFunctionSource(
  fn: LiftedFunction,
  linkedFn: M68kLinkedFunction,
  indirectChecks: M68kCoreIndirectCheck[],
): string {
  const emitter = new M68kTsBodyEmitter({ indirectChecks });
  const lines: string[] = [];
  lines.push(
    `// Stepped migration function ${fn.id} (${fn.name}) @ ${fn.hexAddress} subsystem ${fn.subsystem}`,
  );
  lines.push(`export function ${steppedIdentifier(fn.name)}(memory: M68kCoreMemory, state: M68kCoreState): void {`);
  lines.push("  switch (state.pc & 0xffffff) {");
  for (const inst of linkedFn.instructions) {
    // В исполняемый исходник попадают только валидированные числа/перечисления
    // (никакого текста инструкции из JSON — он недоверенный).
    lines.push(
      `    case 0x${inst.address.toString(16).padStart(6, "0")}: { // ${inst.kind}`,
    );
    lines.push("      state.steps++;");
    lines.push(
      "      if (state.cycles >= state.refreshCycles) { state.refreshCycles = state.cycles + 128; state.cycles += 2; }",
    );
    lines.push(`      state.pc = 0x${inst.nextAddress.toString(16).padStart(6, "0")};`);
    for (const bodyLine of emitter.emitBody(inst, { linear: true })) {
      lines.push(`      ${bodyLine}`);
    }
    lines.push("      return;");
    lines.push("    }");
  }
  lines.push("    default:");
  lines.push("      return;");
  lines.push("  }");
  lines.push("}");
  return lines.join("\n");
}

let cachedTypeScript: typeof TypeScript | undefined;

/** Ленивая загрузка компилятора: не удлиняет старт CLI для команд без миграции. */
function loadTypeScript(): typeof TypeScript {
  if (!cachedTypeScript) {
    const require = createRequire(import.meta.url);
    cachedTypeScript = require("typescript") as typeof TypeScript;
  }
  return cachedTypeScript;
}

function compileGeneratedModule(source: string): Record<string, unknown> {
  const ts = loadTypeScript();
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      strict: true,
    },
    reportDiagnostics: true,
  });
  const errors = (transpiled.diagnostics ?? []).filter(
    (diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error,
  );
  if (errors.length > 0) {
    const messages = errors.map((diagnostic) =>
      ts.flattenDiagnosticMessageText(diagnostic.messageText, "; "),
    );
    throw new SubsystemMigrationError(`Generated migration module is invalid: ${messages.join("; ")}`);
  }
  const exportsObject: Record<string, unknown> = {};
  const moduleObject = { exports: exportsObject };
  // Код генерируется детерминированно из IR без интерполяции недоверенных строк;
  // для защиты от инъекции/бесконечной инициализации исполняем в изолированном
  // vm-контексте без codegen и с таймаутом.
  vm.runInNewContext(
    transpiled.outputText,
    { exports: exportsObject, module: moduleObject },
    {
      filename: "subsystem-migration-generated.js",
      timeout: 5000,
      contextCodeGeneration: { strings: false, wasm: false },
    },
  );
  return exportsObject;
}

function prepareFunctions(
  lifted: LiftedProgram,
  linked: M68kLinkedProgram,
  indirectChecks: M68kCoreIndirectCheck[],
): Map<string, PreparedFunction> {
  const linkedById = new Map<string, M68kLinkedFunction>();
  for (const fn of linked.functions) linkedById.set(fn.id, fn);

  const prepared = new Map<string, PreparedFunction>();
  const functionSources: string[] = [];
  const seenPc = new Map<number, string>();

  for (const fn of lifted.functions) {
    if (!isMigrationSubsystem(fn.subsystem)) continue;
    const linkedFn = linkedById.get(fn.key);
    if (!linkedFn) {
      throw new SubsystemMigrationError(
        `Linked program has no function '${fn.key}' for lifted function '${fn.id}'`,
      );
    }
    if (
      linkedFn.entryAddress !== fn.entryAddress ||
      linkedFn.endAddress !== fn.endAddress ||
      linkedFn.instructions.length !== fn.instructionCount
    ) {
      throw new SubsystemMigrationError(
        `Lifted function '${fn.id}' does not match linked function '${fn.key}'`,
      );
    }
    for (const inst of linkedFn.instructions) {
      const owner = seenPc.get(inst.address);
      if (owner !== undefined && owner !== fn.id) {
        throw new SubsystemMigrationError(
          `Overlapping instructions at ${hexAddress(inst.address)} between '${owner}' and '${fn.id}'`,
        );
      }
      seenPc.set(inst.address, fn.id);
    }
    const steppedSource = emitSteppedFunctionSource(fn, linkedFn, indirectChecks);
    const steppedSourceSha256 = sha256Hex(steppedSource);
    const metadata: MigrationFunction = {
      id: fn.id,
      key: fn.key,
      name: fn.name,
      entryAddress: fn.entryAddress,
      hexAddress: fn.hexAddress,
      instructionCount: fn.instructionCount,
      liftedSourceSha256: fn.sourceSha256,
      steppedSourceSha256,
    };
    functionSources.push(steppedSource);
    prepared.set(fn.id, {
      lifted: fn,
      linked: linkedFn,
      invoke: (() => {
        throw new Error("not compiled");
      }) as SteppedFunction,
      steppedSourceSha256,
      metadata,
    });
  }

  if (prepared.size > 0) {
    const moduleSource = `${buildMigrationRuntimeSource()}\n\n${functionSources.join("\n\n")}\n`;
    const exportsObject = compileGeneratedModule(moduleSource);
    for (const entry of prepared.values()) {
      const identifier = steppedIdentifier(entry.lifted.name);
      const fn = exportsObject[identifier];
      if (typeof fn !== "function") {
        throw new SubsystemMigrationError(`Generated module has no stepped function '${identifier}'`);
      }
      entry.invoke = fn as SteppedFunction;
    }
  }
  return prepared;
}

function createMigratedCore(
  exactCore: M68kHleCore,
  active: ActiveTable,
  stats: WrapperStats,
): M68kHleCore {
  return {
    run(memory, state, options = {}) {
      const maxSteps = options.maxSteps ?? 1_000_000;
      while (!state.halted && state.steps < maxSteps) {
        const pc = state.pc & 0xffffff;
        const entry = active.byPc.get(pc);
        if (!entry) {
          return exactCore.run(memory, state, options);
        }
        state.halted = false;
        state.stopReason = null;
        const stepsBefore = state.steps;
        try {
          entry.invoke(memory, state);
        } catch (error) {
          const fault = error as { name?: unknown; reason?: unknown } | null;
          if (fault && typeof fault === "object" && fault.name === "M68kCoreFault") {
            state.halted = true;
            state.stopReason = typeof fault.reason === "string" ? fault.reason : "fault";
            return state;
          }
          throw error;
        }
        const executed = state.steps - stepsBefore;
        if (executed <= 0) {
          throw new SubsystemMigrationError(
            `Stepped migrated function '${entry.functionId}' did not advance state.steps at ${hexAddress(pc)}`,
          );
        }
        const previous = stats.executedInstructionsByFunction.get(entry.functionId) ?? 0;
        stats.executedInstructionsByFunction.set(entry.functionId, previous + executed);
      }
      return state;
    },
  };
}

function buildActiveTable(
  activeFunctions: PreparedFunction[],
): ActiveTable {
  const byPc = new Map<number, ActiveEntry>();
  for (const prepared of activeFunctions) {
    for (const inst of prepared.linked.instructions) {
      byPc.set(inst.address, {
        functionId: prepared.lifted.id,
        subsystem: prepared.lifted.subsystem as MigrationSubsystemId,
        invoke: prepared.invoke,
      });
    }
  }
  return { byPc };
}

export function digestM68kHleRun(result: M68kHleRunResult): MigrationRunDigest {
  const frameFrames: number[] = [];
  const frameDigests: string[] = [];
  const frameHashes: string[] = [];
  for (const frame of result.vdpFrames) {
    const bytes = Buffer.from(frame.rgbaBase64, "base64");
    const hash = sha256Hex(bytes);
    const digest = [
      frame.frame,
      `${frame.width}x${frame.height}`,
      frame.displayEnabled ? 1 : 0,
      frame.shadowHighlight ? 1 : 0,
      frame.h40 ? 1 : 0,
      frame.spriteOverflow ? 1 : 0,
      frame.spriteCollision ? 1 : 0,
      hash,
    ].join(":");
    frameFrames.push(frame.frame);
    frameDigests.push(digest);
    frameHashes.push(hash);
  }
  const ramSnapshots = [...result.ramSnapshots].sort((a, b) => a.frame - b.frame);
  const ramFrames: number[] = [];
  const ramDigests: string[] = [];
  const ramHashes: string[] = [];
  for (const snapshot of ramSnapshots) {
    ramFrames.push(snapshot.frame);
    ramDigests.push(`${snapshot.frame}:${snapshot.sha256}`);
    ramHashes.push(snapshot.sha256);
  }
  const registers = {
    pc: result.registers.pc >>> 0,
    sr: result.registers.sr & 0xffff,
    usp: result.registers.usp >>> 0,
    ssp: result.registers.ssp >>> 0,
    d: result.registers.d.map((value) => value >>> 0),
    a: result.registers.a.map((value) => value >>> 0),
  };
  return {
    frames: result.frames,
    steps: result.steps,
    cycles: result.cycles,
    stopReason: result.stopReason,
    halted: result.halted,
    frameFrames,
    frameDigests,
    frameHashes,
    framesDigestSha256: sha256Hex(frameDigests.join("\n")),
    finalFrameSha256: frameHashes.length > 0 ? frameHashes[frameHashes.length - 1]! : null,
    ramFrames,
    ramDigests,
    ramHashes,
    ramDigestSha256: sha256Hex(ramDigests.join("\n")),
    finalRamSha256: ramHashes.length > 0 ? ramHashes[ramHashes.length - 1]! : null,
    finalStateSha256: sha256Hex(canonicalJson(registers)),
    audioSha256: result.audio?.sha256 ?? null,
    interrupts: result.interrupts.length,
    exceptions: result.exceptions.length,
    interruptsSha256: sha256Hex(
      canonicalJson(
        result.interrupts.map((record) => [
          record.step,
          record.frame,
          record.cycle,
          record.level,
          record.vector,
          record.fromPc,
          record.fromSr,
        ]),
      ),
    ),
    exceptionsSha256: sha256Hex(
      canonicalJson(
        result.exceptions.map((record) => [
          record.step,
          record.frame,
          record.cycle,
          record.vector,
          record.kind,
          record.framePc,
          record.fromPc,
          record.fromSr,
        ]),
      ),
    ),
    registers,
  };
}

export function summarizeMigrationRun(digest: MigrationRunDigest): MigrationRunSummary {
  return {
    frames: digest.frames,
    steps: digest.steps,
    cycles: digest.cycles,
    stopReason: digest.stopReason,
    halted: digest.halted,
    finalFrameSha256: digest.finalFrameSha256,
    framesDigestSha256: digest.framesDigestSha256,
    finalRamSha256: digest.finalRamSha256,
    ramDigestSha256: digest.ramDigestSha256,
    finalStateSha256: digest.finalStateSha256,
    audioSha256: digest.audioSha256,
  };
}

export function compareMigrationRuns(
  expected: MigrationRunDigest,
  actual: MigrationRunDigest,
): MigrationDivergence | null {
  if (
    expected.halted !== actual.halted ||
    expected.stopReason !== actual.stopReason ||
    expected.frames !== actual.frames
  ) {
    return {
      kind: "halt",
      detail: "run stop/frames mismatch",
      expected: `frames=${expected.frames} stop=${expected.stopReason} halted=${expected.halted}`,
      actual: `frames=${actual.frames} stop=${actual.stopReason} halted=${actual.halted}`,
    };
  }
  if (expected.frameDigests.length !== actual.frameDigests.length) {
    const frame = Math.min(expected.frameDigests.length, actual.frameDigests.length);
    return {
      kind: "frame",
      frame,
      detail: "captured VDP frame count mismatch",
      expected: String(expected.frameDigests.length),
      actual: String(actual.frameDigests.length),
    };
  }
  for (let i = 0; i < expected.frameDigests.length; i++) {
    if (expected.frameDigests[i] !== actual.frameDigests[i]) {
      return {
        kind: "frame",
        frame: expected.frameFrames[i] ?? i,
        detail: "VDP frame digest mismatch",
        expected: expected.frameDigests[i]!,
        actual: actual.frameDigests[i]!,
      };
    }
  }
  if (expected.ramDigests.length !== actual.ramDigests.length) {
    const frame = Math.min(expected.ramDigests.length, actual.ramDigests.length);
    return {
      kind: "ram",
      frame,
      detail: "captured RAM snapshot count mismatch",
      expected: String(expected.ramDigests.length),
      actual: String(actual.ramDigests.length),
    };
  }
  for (let i = 0; i < expected.ramDigests.length; i++) {
    if (expected.ramDigests[i] !== actual.ramDigests[i]) {
      return {
        kind: "ram",
        frame: expected.ramFrames[i] ?? i,
        detail: "RAM snapshot hash mismatch",
        expected: expected.ramDigests[i]!,
        actual: actual.ramDigests[i]!,
      };
    }
  }
  if (expected.audioSha256 !== actual.audioSha256) {
    return {
      kind: "audio",
      detail: "captured PCM mismatch",
      ...(expected.audioSha256 !== null ? { expected: expected.audioSha256 } : { expected: "none" }),
      ...(actual.audioSha256 !== null ? { actual: actual.audioSha256 } : { actual: "none" }),
    };
  }
  if (expected.steps !== actual.steps || expected.cycles !== actual.cycles) {
    return {
      kind: "state",
      detail: "steps/cycles mismatch",
      expected: `steps=${expected.steps} cycles=${expected.cycles}`,
      actual: `steps=${actual.steps} cycles=${actual.cycles}`,
    };
  }
  const keys = ["pc", "sr", "usp", "ssp"] as const;
  for (const key of keys) {
    if (expected.registers[key] !== actual.registers[key]) {
      return {
        kind: "state",
        detail: `register ${key} mismatch`,
        expected: `0x${expected.registers[key].toString(16)}`,
        actual: `0x${actual.registers[key].toString(16)}`,
      };
    }
  }
  for (let i = 0; i < 8; i++) {
    if (expected.registers.d[i] !== actual.registers.d[i]) {
      return {
        kind: "state",
        detail: `register d${i} mismatch`,
        expected: `0x${(expected.registers.d[i] ?? 0).toString(16)}`,
        actual: `0x${(actual.registers.d[i] ?? 0).toString(16)}`,
      };
    }
    if (expected.registers.a[i] !== actual.registers.a[i]) {
      return {
        kind: "state",
        detail: `register a${i} mismatch`,
        expected: `0x${(expected.registers.a[i] ?? 0).toString(16)}`,
        actual: `0x${(actual.registers.a[i] ?? 0).toString(16)}`,
      };
    }
  }
  if (expected.finalStateSha256 !== actual.finalStateSha256) {
    return {
      kind: "state",
      detail: "final register state mismatch",
      expected: expected.finalStateSha256,
      actual: actual.finalStateSha256,
    };
  }
  if (expected.interrupts !== actual.interrupts || expected.exceptions !== actual.exceptions) {
    return {
      kind: "state",
      detail: "interrupt/exception count mismatch",
      expected: `interrupts=${expected.interrupts} exceptions=${expected.exceptions}`,
      actual: `interrupts=${actual.interrupts} exceptions=${actual.exceptions}`,
    };
  }
  if (expected.interruptsSha256 !== actual.interruptsSha256) {
    return {
      kind: "state",
      detail: "interrupt delivery sequence mismatch",
      expected: expected.interruptsSha256,
      actual: actual.interruptsSha256,
    };
  }
  if (expected.exceptionsSha256 !== actual.exceptionsSha256) {
    return {
      kind: "state",
      detail: "exception delivery sequence mismatch",
      expected: expected.exceptionsSha256,
      actual: actual.exceptionsSha256,
    };
  }
  return null;
}

function normalizeInputMasks(
  inputMasks: readonly number[] | undefined,
  frames: number,
  warnings: string[],
): number[] {
  const normalized: number[] = new Array(frames).fill(0);
  if (inputMasks === undefined) return normalized;
  if (!Array.isArray(inputMasks)) {
    throw new SubsystemMigrationError("inputMasks must be an array of 12-bit integers");
  }
  const limit = Math.min(inputMasks.length, frames);
  for (let i = 0; i < limit; i++) {
    const mask = inputMasks[i];
    if (typeof mask !== "number" || !Number.isInteger(mask) || mask < 0 || mask > 0x0fff) {
      throw new SubsystemMigrationError(`inputMasks[${i}] must be an integer in 0..0xfff`);
    }
    normalized[i] = mask;
  }
  if (inputMasks.length < frames) {
    warnings.push(`inputMasks has ${inputMasks.length} entries; missing frames default to 0`);
  } else if (inputMasks.length > frames) {
    warnings.push(`inputMasks has ${inputMasks.length} entries; entries after frame ${frames} are ignored`);
  }
  return normalized;
}

function failureReason(divergence: MigrationDivergence | null, missing: readonly string[]): string {
  const parts: string[] = [];
  if (divergence) {
    const where = divergence.frame !== undefined ? ` at frame ${divergence.frame}` : "";
    parts.push(`verification mismatch (${divergence.kind}${where}): ${divergence.detail}`);
  }
  if (missing.length > 0) {
    parts.push(`not exercised: ${missing.join(", ")}`);
  }
  return parts.join("; ").slice(0, 1024);
}

export function migrateSubsystems(options: MigrateSubsystemsOptions): SubsystemMigrationReport {
  if (!(options.rom instanceof Uint8Array) || options.rom.length < 8) {
    throw new SubsystemMigrationError("migrateSubsystems requires ROM bytes");
  }
  const rom = options.rom;
  let liftedInput: unknown = options.lifted;
  if (typeof liftedInput === "string") {
    try {
      liftedInput = JSON.parse(liftedInput) as unknown;
    } catch (error) {
      throw new SubsystemMigrationError(
        `lifted-program JSON parse error: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  const lifted = parseLiftedProgram(liftedInput);
  if (lifted.rom.size !== rom.length || lifted.rom.sha256 !== sha256Hex(rom)) {
    throw new SubsystemMigrationError("lifted-program was built for a different ROM");
  }

  const frames = options.frames ?? DEFAULT_MIGRATION_FRAMES;
  if (!Number.isInteger(frames) || frames < 1 || frames > MIGRATION_MAX_FRAMES) {
    throw new SubsystemMigrationError(`frames must be an integer in 1..${MIGRATION_MAX_FRAMES}`);
  }
  const region = options.region ?? "ntsc";
  if (region !== "ntsc" && region !== "pal") {
    throw new SubsystemMigrationError("region must be 'ntsc' or 'pal'");
  }
  const audio = options.audio === true;
  const fallback = options.fallback === true;
  const requireCoverage = options.requireCoverage !== false;
  const warnings: string[] = [];
  if (!requireCoverage) warnings.push("coverage requirement is disabled: unexercised functions are allowed");
  if (fallback) warnings.push("dynamic fallback interpreter is enabled during migration verification");
  const inputMasks = normalizeInputMasks(options.inputMasks, frames, warnings);
  const inputMasksSha256 = sha256Hex(canonicalJson(inputMasks));

  const maxSteps = options.maxSteps ?? Math.min(20_000_000, Math.max(100_000, frames * 250_000));
  if (!Number.isInteger(maxSteps) || maxSteps < 1) {
    throw new SubsystemMigrationError("maxSteps must be a positive integer");
  }

  const linked =
    options.linked !== undefined
      ? parseM68kLinkedProgram(options.linked)
      : linkM68kProgram(rom, options.linkOptions ?? {});
  if (linked.contentHash !== lifted.source.linkedHash) {
    throw new SubsystemMigrationError("linked program contentHash does not match lifted-program source.linkedHash");
  }

  const indirectChecks = buildIndirectChecks(linked);
  const exactCore = createExactCore(linked, indirectChecks);
  const prepared = prepareFunctions(lifted, linked, indirectChecks);
  const ramCodeRanges = linked.functions
    .filter((fn) => fn.region === "ram")
    .map((fn) => ({ startAddress: fn.entryAddress, endAddress: fn.endAddress }));
  const captureFrames = Array.from({ length: frames }, (_, index) => index);
  const inputFrames = inputMasks.map((mask) => ({
    controller1: { inputMask: mask, type: "3-button" as const },
  }));
  const runOptions = {
    maxFrames: frames,
    maxSteps,
    region,
    captureAudio: audio,
    fallback,
    inputFrames,
    captureVdpFrames: captureFrames,
    captureRamFrames: captureFrames,
    ramCodeRanges,
  };

  let baselineDigest: MigrationRunDigest;
  try {
    baselineDigest = digestM68kHleRun(runM68kHle(rom, exactCore, runOptions));
  } catch (error) {
    throw new SubsystemMigrationError(
      `baseline exact-core run failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const stages: MigrationStage[] = [];
  const activeFunctions: PreparedFunction[] = [];
  let failedSubsystem: MigrationSubsystemId | null = null;

  for (let order = 0; order < MIGRATION_ORDER.length; order++) {
    const subsystem = MIGRATION_ORDER[order]!;
    const stageFunctions = [...prepared.values()]
      .filter((entry) => entry.lifted.subsystem === subsystem)
      .sort((a, b) => a.lifted.entryAddress - b.lifted.entryAddress);
    const metadata = stageFunctions.map((entry) => entry.metadata);
    if (stageFunctions.length === 0) {
      stages.push({
        order,
        subsystem,
        status: "empty",
        functions: [],
        reason: "no lifted functions classified into this subsystem",
      });
      continue;
    }
    if (failedSubsystem !== null) {
      stages.push({
        order,
        subsystem,
        status: "pending",
        functions: metadata,
        reason: `blocked by failed subsystem '${failedSubsystem}'`,
      });
      continue;
    }

    const candidateActive = [...activeFunctions, ...stageFunctions];
    const activeTable = buildActiveTable(candidateActive);
    const stats: WrapperStats = { executedInstructionsByFunction: new Map() };
    const core = createMigratedCore(exactCore, activeTable, stats);
    let actualDigest: MigrationRunDigest;
    try {
      actualDigest = digestM68kHleRun(runM68kHle(rom, core, runOptions));
    } catch (error) {
      const message = `migrated run failed: ${error instanceof Error ? error.message : String(error)}`.slice(0, 1024);
      failedSubsystem = subsystem;
      stages.push({
        order,
        subsystem,
        status: "failed",
        functions: metadata,
        error: message,
        reason: message,
      });
      continue;
    }
    const divergence = compareMigrationRuns(baselineDigest, actualDigest);
    const missingFunctionIds = stageFunctions
      .filter((entry) => (stats.executedInstructionsByFunction.get(entry.lifted.id) ?? 0) === 0)
      .map((entry) => entry.lifted.id)
      .sort();
    const exercisedFunctions = stageFunctions.length - missingFunctionIds.length;
    const executedInstructions = stageFunctions.reduce(
      (sum, entry) => sum + (stats.executedInstructionsByFunction.get(entry.lifted.id) ?? 0),
      0,
    );
    const coverage: MigrationCoverage = {
      functions: stageFunctions.length,
      exercisedFunctions,
      missingFunctionIds,
      executedInstructions,
    };
    const matches = divergence === null;
    const coverageOk = !requireCoverage || missingFunctionIds.length === 0;
    const status: MigrationStageStatus = matches && coverageOk ? "migrated" : "failed";
    const verification = {
      matches,
      expected: summarizeMigrationRun(baselineDigest),
      actual: summarizeMigrationRun(actualDigest),
      ...(divergence !== null ? { divergence } : {}),
      coverage,
    };
    if (status === "migrated") {
      activeFunctions.push(...stageFunctions);
      stages.push({ order, subsystem, status, functions: metadata, verification });
      if (missingFunctionIds.length > 0) {
        warnings.push(`stage '${subsystem}' migrated with unexercised functions: ${missingFunctionIds.join(", ")}`);
      }
    } else {
      failedSubsystem = subsystem;
      const reason = failureReason(divergence, missingFunctionIds);
      stages.push({
        order,
        subsystem,
        status,
        functions: metadata,
        verification,
        reason,
      });
    }
  }

  const outsideOrder = lifted.functions.filter((fn) => !isMigrationSubsystem(fn.subsystem)).length;
  const countStatus = (status: MigrationStageStatus): number =>
    stages.filter((stage) => stage.status === status).length;
  const countFunctions = (status: MigrationStageStatus): number =>
    stages
      .filter((stage) => stage.status === status)
      .reduce((sum, stage) => sum + stage.functions.length, 0);
  const draft: Omit<SubsystemMigrationReport, "contentHash"> = {
    schemaVersion: SUBSYSTEM_MIGRATION_SCHEMA_VERSION,
    format: SUBSYSTEM_MIGRATION_FORMAT,
    generator: SUBSYSTEM_MIGRATION_GENERATOR,
    generatorVersion: SUBSYSTEM_MIGRATION_GENERATOR_VERSION,
    ...(options.game !== undefined
      ? { game: options.game }
      : lifted.game !== undefined
        ? { game: lifted.game }
        : {}),
    rom: { size: rom.length, sha256: sha256Hex(rom) },
    liftedProgramHash: lifted.contentHash,
    linkedHash: linked.contentHash,
    verification: {
      frames,
      region,
      inputMasksSha256,
      audio,
      fallback,
      requireCoverage,
    },
    order: [...MIGRATION_ORDER],
    stages,
    summary: {
      subsystems: stages.length,
      migrated: countStatus("migrated"),
      failed: countStatus("failed"),
      pending: countStatus("pending"),
      empty: countStatus("empty"),
      functionsTotal: stages.reduce((sum, stage) => sum + stage.functions.length, 0),
      functionsMigrated: countFunctions("migrated"),
      functionsFailed: countFunctions("failed"),
      functionsPending: countFunctions("pending"),
      functionsOutsideOrder: outsideOrder,
      verifiedFrames: frames,
    },
    warnings,
  };
  return parseSubsystemMigration({
    ...draft,
    contentHash: computeSubsystemMigrationHash(draft),
  });
}
