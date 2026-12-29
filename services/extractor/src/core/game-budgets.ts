// Этап 15.3: движок бюджетов на игру (время, размер выходов, стоимость ИИ).
// Чистая оценка лимитов + безопасное измерение размера extracted/<game>/ без symlink-обхода.

import type { Stats } from "fs";
import * as fs from "fs/promises";
import * as path from "path";
import {
  DEFAULT_GAME_BUDGET_LIMITS,
  GAME_BUDGETS_MAX_WARNINGS,
  GAME_USAGE_MAX_RECORDS,
  type GameBudgetEntry,
  type GameBudgetLimits,
  type GameBudgetOverride,
  type GameBudgetsConfig,
  type GameBudgetsReport,
  type GameBudgetUsage,
  type GameBudgetViolation,
  type GameUsage,
  type GameUsageRecord,
  computeGameBudgetEntryHash,
  formatMicrosUsd,
  validateGameBudgetsReport,
  validateGameUsage,
  GAME_BUDGETS_SOURCE_ENGINE,
  GAME_BUDGETS_SOURCE_VERSION,
} from "@ai-gen-reverser/contracts/game-budgets.js";

export const GAME_BUDGET_MAX_TREE_DEPTH = 32;
export const GAME_BUDGET_MAX_TREE_ENTRIES = 200_000;
const GAME_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,127}$/;

export class GameBudgetMeasurementError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GameBudgetMeasurementError";
  }
}

function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function compareCodePoints(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Применяет дефолтные лимиты и переопределение игры (без мутации конфига). */
export function resolveGameBudgetLimits(config: GameBudgetsConfig, game: string): GameBudgetLimits {
  const override = config.games.find((item) => item.game === game);
  return mergeBudgetLimits(config.default, override);
}

export function mergeBudgetLimits(defaults: GameBudgetLimits, override?: GameBudgetOverride): GameBudgetLimits {
  return {
    maxDurationMs: override?.maxDurationMs ?? defaults.maxDurationMs,
    maxOutputBytes: override?.maxOutputBytes ?? defaults.maxOutputBytes,
    maxAiCostMicros: override?.maxAiCostMicros ?? defaults.maxAiCostMicros,
  };
}

export interface GameUsageTotals {
  durationMs: number;
  aiCostMicros: number;
  aiRequests: number;
  aiPromptTokens: number;
  aiCompletionTokens: number;
  records: number;
}

/** Суммирует журнал использования по играм (порядок не важен, результат — Map). */
export function aggregateGameUsage(usage: GameUsage): Map<string, GameUsageTotals> {
  const totals = new Map<string, GameUsageTotals>();
  for (const record of usage.records) {
    const current = totals.get(record.game) ?? {
      durationMs: 0,
      aiCostMicros: 0,
      aiRequests: 0,
      aiPromptTokens: 0,
      aiCompletionTokens: 0,
      records: 0,
    };
    current.durationMs += record.durationMs;
    current.aiCostMicros += record.aiCostMicros;
    current.aiRequests += record.aiRequests;
    current.aiPromptTokens += record.aiPromptTokens;
    current.aiCompletionTokens += record.aiCompletionTokens;
    current.records += 1;
    totals.set(record.game, current);
  }
  return totals;
}

export interface GameUsageAddResult {
  usage: GameUsage;
  warnings: string[];
}

/** Добавляет запись в журнал (с валидацией и лимитом записей); возвращает новый объект. */
export function addGameUsageRecord(usage: GameUsage, record: GameUsageRecord): GameUsageAddResult {
  const current = validateGameUsage(usage);
  if (current.records.length >= GAME_USAGE_MAX_RECORDS) {
    throw new GameBudgetMeasurementError(
      `game usage journal is full (max ${GAME_USAGE_MAX_RECORDS} records); archive or reset the usage file`,
    );
  }
  const candidate: GameUsage = {
    ...current,
    records: [...current.records, record],
  };
  return { usage: validateGameUsage(candidate), warnings: [] };
}

export interface MeasureGameOutputResult {
  bytes: number;
  files: number;
  linksSkipped: number;
}

async function lstatOrNull(target: string): Promise<Stats | null> {
  try {
    return await fs.lstat(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Безопасно измеряет суммарный размер обычных файлов в extracted/<game>/ (symlink не обходятся). */
export async function measureGameOutputSize(workspaceRoot: string, game: string): Promise<MeasureGameOutputResult> {
  if (!GAME_SLUG_PATTERN.test(game)) throw new GameBudgetMeasurementError(`invalid game slug: ${game}`);
  const workspaceReal = await fs.realpath(workspaceRoot);
  const extractedPath = path.join(workspaceReal, "extracted");
  const extractedStat = await lstatOrNull(extractedPath);
  if (extractedStat === null) return { bytes: 0, files: 0, linksSkipped: 0 };
  if (extractedStat.isSymbolicLink() || !extractedStat.isDirectory()) {
    throw new GameBudgetMeasurementError("workspace/extracted must be a real directory");
  }
  const extractedReal = await fs.realpath(extractedPath);
  if (!isInside(workspaceReal, extractedReal)) {
    throw new GameBudgetMeasurementError("workspace/extracted escapes workspace via symlink");
  }
  const gamePath = path.join(extractedReal, game);
  const gameStat = await lstatOrNull(gamePath);
  if (gameStat === null) return { bytes: 0, files: 0, linksSkipped: 0 };
  if (gameStat.isSymbolicLink() || !gameStat.isDirectory()) {
    throw new GameBudgetMeasurementError(`extracted/${game} must be a real directory`);
  }
  const gameReal = await fs.realpath(gamePath);
  if (!isInside(extractedReal, gameReal)) {
    throw new GameBudgetMeasurementError(`extracted/${game} escapes extracted via symlink`);
  }

  let bytes = 0;
  let files = 0;
  let linksSkipped = 0;
  let seenEntries = 0;
  const stack: Array<{ dir: string; depth: number }> = [{ dir: gameReal, depth: 0 }];
  while (stack.length > 0) {
    const { dir, depth } = stack.pop()!;
    let names: string[];
    try {
      names = await fs.readdir(dir);
    } catch {
      throw new GameBudgetMeasurementError(`extracted/${game} contains an unreadable directory`);
    }
    names.sort(compareCodePoints);
    for (const name of names) {
      seenEntries += 1;
      if (seenEntries > GAME_BUDGET_MAX_TREE_ENTRIES) {
        throw new GameBudgetMeasurementError(
          `extracted/${game} exceeds ${GAME_BUDGET_MAX_TREE_ENTRIES} filesystem entries`,
        );
      }
      const child = path.join(dir, name);
      let stat: Stats;
      try {
        stat = await fs.lstat(child);
      } catch {
        throw new GameBudgetMeasurementError(`extracted/${game} contains an unreadable entry`);
      }
      if (stat.isSymbolicLink()) {
        linksSkipped += 1;
        continue;
      }
      if (stat.isDirectory()) {
        if (depth + 1 > GAME_BUDGET_MAX_TREE_DEPTH) {
          throw new GameBudgetMeasurementError(`extracted/${game} exceeds nesting depth ${GAME_BUDGET_MAX_TREE_DEPTH}`);
        }
        stack.push({ dir: child, depth: depth + 1 });
      } else if (stat.isFile()) {
        files += 1;
        bytes += stat.size;
      }
    }
  }
  return { bytes, files, linksSkipped };
}

async function hasGameArtifacts(gameDir: string): Promise<boolean> {
  const manifest = await lstatOrNull(path.join(gameDir, "manifest.json"));
  if (manifest !== null && !manifest.isSymbolicLink() && manifest.isFile()) return true;
  for (const child of ["remake", "core"]) {
    const stat = await lstatOrNull(path.join(gameDir, child));
    if (stat !== null && !stat.isSymbolicLink() && stat.isDirectory()) return true;
  }
  return false;
}

/**
 * Определяет игры для отчёта: явный список, иначе игры из журнала использования +
 * каталоги extracted/<slug>/ с признаками артефактов (manifest.json/remake/core).
 */
export async function discoverGameBudgetTargets(
  workspaceRoot: string,
  usage: GameUsage,
  explicitGames?: readonly string[],
): Promise<string[]> {
  if (explicitGames !== undefined && explicitGames.length > 0) {
    const unique = new Set<string>();
    for (const game of explicitGames) {
      if (!GAME_SLUG_PATTERN.test(game)) throw new GameBudgetMeasurementError(`invalid game slug: ${game}`);
      unique.add(game);
    }
    return [...unique].sort(compareCodePoints);
  }
  const targets = new Set<string>();
  for (const game of aggregateGameUsage(usage).keys()) targets.add(game);
  const workspaceReal = await fs.realpath(workspaceRoot);
  const extractedPath = path.join(workspaceReal, "extracted");
  const extractedStat = await lstatOrNull(extractedPath);
  if (extractedStat !== null) {
    if (extractedStat.isSymbolicLink() || !extractedStat.isDirectory()) {
      throw new GameBudgetMeasurementError("workspace/extracted must be a real directory");
    }
    const extractedReal = await fs.realpath(extractedPath);
    if (!isInside(workspaceReal, extractedReal)) {
      throw new GameBudgetMeasurementError("workspace/extracted escapes workspace via symlink");
    }
    const names = (await fs.readdir(extractedReal)).sort(compareCodePoints);
    for (const name of names) {
      if (!GAME_SLUG_PATTERN.test(name)) continue;
      const child = path.join(extractedReal, name);
      const stat = await lstatOrNull(child);
      if (stat === null || stat.isSymbolicLink() || !stat.isDirectory()) continue;
      const real = await fs.realpath(child);
      if (!isInside(extractedReal, real)) continue;
      if (await hasGameArtifacts(real)) targets.add(name);
    }
  }
  return [...targets].sort(compareCodePoints);
}

export function evaluateGameBudget(input: {
  game: string;
  limits: GameBudgetLimits;
  usage: GameBudgetUsage;
}): GameBudgetEntry {
  if (!GAME_SLUG_PATTERN.test(input.game)) throw new GameBudgetMeasurementError(`invalid game slug: ${input.game}`);
  const violations: GameBudgetViolation[] = [];
  if (input.usage.durationMs > input.limits.maxDurationMs) {
    violations.push({
      metric: "time",
      unit: "ms",
      limit: input.limits.maxDurationMs,
      actual: input.usage.durationMs,
    });
  }
  if (input.usage.outputBytes > input.limits.maxOutputBytes) {
    violations.push({
      metric: "size",
      unit: "bytes",
      limit: input.limits.maxOutputBytes,
      actual: input.usage.outputBytes,
    });
  }
  if (input.usage.aiCostMicros > input.limits.maxAiCostMicros) {
    violations.push({
      metric: "ai-cost",
      unit: "micro-usd",
      limit: input.limits.maxAiCostMicros,
      actual: input.usage.aiCostMicros,
    });
  }
  const withoutHash: Omit<GameBudgetEntry, "contentHash"> = {
    game: input.game,
    limits: { ...input.limits },
    usage: { ...input.usage },
    status: violations.length > 0 ? "exceeded" : "within",
    violations,
  };
  return { ...withoutHash, contentHash: computeGameBudgetEntryHash(withoutHash) };
}

export interface BuildGameBudgetsReportInput {
  config: GameBudgetsConfig;
  usage: GameUsage;
  /** Размер выходов по каждой целевой игре (включая нулевые). */
  outputBytesByGame: ReadonlyMap<string, number>;
  warnings?: readonly string[];
}

/** Чистая сборка отчёта: лимиты + агрегированный журнал + измеренный размер. */
export function buildGameBudgetsReport(input: BuildGameBudgetsReportInput): GameBudgetsReport {
  const totalsByGame = aggregateGameUsage(input.usage);
  const games = [...input.outputBytesByGame.keys()].sort(compareCodePoints);
  const entries: GameBudgetEntry[] = [];
  for (const game of games) {
    const totals = totalsByGame.get(game);
    const usage: GameBudgetUsage = {
      durationMs: totals?.durationMs ?? 0,
      outputBytes: input.outputBytesByGame.get(game) ?? 0,
      aiCostMicros: totals?.aiCostMicros ?? 0,
      aiRequests: totals?.aiRequests ?? 0,
      aiPromptTokens: totals?.aiPromptTokens ?? 0,
      aiCompletionTokens: totals?.aiCompletionTokens ?? 0,
    };
    entries.push(
      evaluateGameBudget({
        game,
        limits: resolveGameBudgetLimits(input.config, game),
        usage,
      }),
    );
  }
  const totals = {
    durationMs: 0,
    outputBytes: 0,
    aiCostMicros: 0,
    aiRequests: 0,
    aiPromptTokens: 0,
    aiCompletionTokens: 0,
  };
  const violationCounts = { time: 0, size: 0, aiCost: 0 };
  let within = 0;
  let exceeded = 0;
  for (const entry of entries) {
    if (entry.status === "within") within += 1;
    else exceeded += 1;
    totals.durationMs += entry.usage.durationMs;
    totals.outputBytes += entry.usage.outputBytes;
    totals.aiCostMicros += entry.usage.aiCostMicros;
    totals.aiRequests += entry.usage.aiRequests;
    totals.aiPromptTokens += entry.usage.aiPromptTokens;
    totals.aiCompletionTokens += entry.usage.aiCompletionTokens;
    for (const violation of entry.violations) {
      if (violation.metric === "time") violationCounts.time += 1;
      else if (violation.metric === "size") violationCounts.size += 1;
      else violationCounts.aiCost += 1;
    }
  }
  const report: GameBudgetsReport = {
    schemaVersion: 1,
    format: "game-budgets",
    source: { engine: GAME_BUDGETS_SOURCE_ENGINE, version: GAME_BUDGETS_SOURCE_VERSION },
    entries,
    summary: {
      total: entries.length,
      within,
      exceeded,
      totals,
      violations: violationCounts,
    },
    warnings: [...(input.warnings ?? [])].slice(0, GAME_BUDGETS_MAX_WARNINGS),
  };
  return validateGameBudgetsReport(report);
}

export interface RunGameBudgetsOptions {
  workspaceRoot: string;
  config: GameBudgetsConfig;
  usage: GameUsage;
  games?: readonly string[];
}

export interface RunGameBudgetsResult {
  report: GameBudgetsReport;
  targets: string[];
  linksSkipped: Record<string, number>;
}

/** Измеряет extracted/<game>/ и строит валидированный отчёт (без записи файлов). */
export async function runGameBudgets(options: RunGameBudgetsOptions): Promise<RunGameBudgetsResult> {
  const targets = await discoverGameBudgetTargets(options.workspaceRoot, options.usage, options.games);
  const outputBytesByGame = new Map<string, number>();
  const linksSkipped: Record<string, number> = {};
  const warnings: string[] = [];
  for (const game of targets) {
    const measured = await measureGameOutputSize(options.workspaceRoot, game);
    outputBytesByGame.set(game, measured.bytes);
    linksSkipped[game] = measured.linksSkipped;
    if (measured.linksSkipped > 0) {
      warnings.push(`extracted/${game}: skipped ${measured.linksSkipped} symlink entry(ies) when measuring size`);
    }
  }
  const report = buildGameBudgetsReport({
    config: options.config,
    usage: options.usage,
    outputBytesByGame,
    warnings,
  });
  return { report, targets, linksSkipped };
}

export { formatMicrosUsd, DEFAULT_GAME_BUDGET_LIMITS };
