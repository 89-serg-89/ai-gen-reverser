// Этап 17.6: регрессионный прогон открытой логики «до/после» по сценарию.
// Сравнивает отчёты open-logic для Base Pack (или прежнего Project) и для
// изменённого Project без оракула/ROM: детерминированно, только preview-байты.

import { canonicalJson, sha256Hex } from "@ai-gen-reverser/contracts/content-hash.js";
import type { BasePack } from "@ai-gen-reverser/contracts/base-pack.js";
import { parseGameModelJson, type GameModel } from "@ai-gen-reverser/contracts/game-model.js";
import type { Project } from "@ai-gen-reverser/contracts/project.js";
import type { OpenLogicReport } from "@ai-gen-reverser/contracts/open-logic.js";
import { runOpenLogicScenario } from "@ai-gen-reverser/runtime/remake/open-logic.js";
import { applyStudioProjectPreview } from "./studio-preview.js";

export const STUDIO_LOGIC_REGRESSION_FORMAT = "open-logic-regression" as const;
export const STUDIO_LOGIC_REGRESSION_SCHEMA_VERSION = 1 as const;
export const STUDIO_LOGIC_REGRESSION_MAX_SCENARIOS = 16;
export const STUDIO_LOGIC_REGRESSION_MAX_CHANGES = 64;
/** Общий бюджет кадров сценариев на один регрессионный прогон (защита от CPU-DoS). */
export const STUDIO_LOGIC_REGRESSION_MAX_TOTAL_FRAMES = 200_000;

export type StudioLogicRegressionStatus =
  | "unchanged"
  | "changed"
  | "regression"
  | "fixed"
  | "error";

export interface StudioLogicRegressionChange {
  path: string;
  before?: string;
  after?: string;
}

export interface StudioLogicRegressionCheckpoint {
  id?: string;
  frame: number;
  beforeDigest: string;
  afterDigest: string;
  changed: boolean;
  beforePassed: boolean;
  afterPassed: boolean;
  changes: StudioLogicRegressionChange[];
  afterMismatches: string[];
}

export interface StudioLogicRegressionScenario {
  id: string;
  status: StudioLogicRegressionStatus;
  beforePassed: boolean;
  afterPassed: boolean;
  changed: boolean;
  checkpoints: StudioLogicRegressionCheckpoint[];
  warnings: string[];
  error?: string;
}

export interface StudioLogicRegressionReport {
  schemaVersion: typeof STUDIO_LOGIC_REGRESSION_SCHEMA_VERSION;
  format: typeof STUDIO_LOGIC_REGRESSION_FORMAT;
  game: string;
  ok: boolean;
  regressions: number;
  changed: number;
  scenarios: StudioLogicRegressionScenario[];
  warnings: string[];
  error?: string;
}

export class StudioLogicRegressionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StudioLogicRegressionError";
  }
}

export interface StudioLogicRegressionInput {
  base: BasePack;
  baseAssets: ReadonlyMap<string, Buffer>;
  /** Состояние «до»: null/undefined — чистая база. */
  before?: Project | null;
  /** Состояние «после»: null/undefined — чистая база. */
  after?: Project | null;
  scenarioIds?: readonly string[];
}

function truncate(value: string, max = 160): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function summarizeValue(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  try {
    return truncate(JSON.stringify(value));
  } catch {
    return truncate(String(value));
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function diffJson(
  before: unknown,
  after: unknown,
  path: string,
  out: StudioLogicRegressionChange[],
): void {
  if (out.length >= STUDIO_LOGIC_REGRESSION_MAX_CHANGES) return;
  if (Object.is(before, after)) return;
  if (Array.isArray(before) && Array.isArray(after)) {
    const length = Math.max(before.length, after.length);
    for (let index = 0; index < length; index++) {
      if (out.length >= STUDIO_LOGIC_REGRESSION_MAX_CHANGES) return;
      diffJson(before[index], after[index], `${path}[${index}]`, out);
    }
    return;
  }
  if (isRecord(before) && isRecord(after)) {
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
    for (const key of keys) {
      if (out.length >= STUDIO_LOGIC_REGRESSION_MAX_CHANGES) return;
      diffJson(before[key], after[key], path.length > 0 ? `${path}.${key}` : key, out);
    }
    return;
  }
  if (JSON.stringify(before) === JSON.stringify(after)) return;
  const beforeSummary = summarizeValue(before);
  const afterSummary = summarizeValue(after);
  out.push({
    path,
    ...(beforeSummary !== undefined ? { before: beforeSummary } : {}),
    ...(afterSummary !== undefined ? { after: afterSummary } : {}),
  });
}

function loadModel(
  pack: { game: string; gameModel?: string },
  assets: ReadonlyMap<string, Buffer>,
): { model: GameModel | null; error?: string } {
  if (!pack.gameModel) return { model: null };
  const buffer = assets.get(pack.gameModel);
  if (!buffer) return { model: null, error: `game model asset '${pack.gameModel}' is missing` };
  try {
    const model = parseGameModelJson(buffer.toString("utf-8"));
    if (model.game !== pack.game) {
      return {
        model: null,
        error: `game model '${model.game}' does not match pack game '${pack.game}'`,
      };
    }
    return { model };
  } catch (error) {
    return {
      model: null,
      error: `game model asset '${pack.gameModel}' is invalid: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

function compareReports(
  scenarioId: string,
  before: OpenLogicReport,
  after: OpenLogicReport,
): StudioLogicRegressionScenario {
  const checkpoints: StudioLogicRegressionCheckpoint[] = [];
  let changed = false;
  const afterByFrame = new Map(after.checkpoints.map((checkpoint) => [checkpoint.frame, checkpoint]));
  for (const beforeCheckpoint of before.checkpoints) {
    const afterCheckpoint = afterByFrame.get(beforeCheckpoint.frame);
    if (!afterCheckpoint) {
      changed = true;
      checkpoints.push({
        ...(beforeCheckpoint.id !== undefined ? { id: beforeCheckpoint.id } : {}),
        frame: beforeCheckpoint.frame,
        beforeDigest: sha256Hex(canonicalJson(beforeCheckpoint.state)),
        afterDigest: "",
        changed: true,
        beforePassed: beforeCheckpoint.statePassed,
        afterPassed: false,
        changes: [{ path: "(checkpoint)", before: "present", after: "missing" }],
        afterMismatches: ["checkpoint is missing in after report"],
      });
      continue;
    }
    const beforeDigest = sha256Hex(canonicalJson(beforeCheckpoint.state));
    const afterDigest = sha256Hex(canonicalJson(afterCheckpoint.state));
    const checkpointChanged =
      beforeDigest !== afterDigest ||
      beforeCheckpoint.statePassed !== afterCheckpoint.statePassed ||
      JSON.stringify(beforeCheckpoint.mismatches) !== JSON.stringify(afterCheckpoint.mismatches);
    if (checkpointChanged) changed = true;
    const changes: StudioLogicRegressionChange[] = [];
    diffJson(beforeCheckpoint.state, afterCheckpoint.state, "", changes);
    if (changes.length === 0 && checkpointChanged) {
      changes.push({
        path: "statePassed/mismatches",
        before: `${beforeCheckpoint.statePassed}`,
        after: `${afterCheckpoint.statePassed}`,
      });
    }
    checkpoints.push({
      ...(afterCheckpoint.id !== undefined
        ? { id: afterCheckpoint.id }
        : beforeCheckpoint.id !== undefined
          ? { id: beforeCheckpoint.id }
          : {}),
      frame: afterCheckpoint.frame,
      beforeDigest,
      afterDigest,
      changed: checkpointChanged,
      beforePassed: beforeCheckpoint.statePassed,
      afterPassed: afterCheckpoint.statePassed,
      changes,
      afterMismatches: afterCheckpoint.mismatches,
    });
  }
  const beforePassed = before.passed;
  const afterPassed = after.passed;
  let status: StudioLogicRegressionStatus;
  if (beforePassed && !afterPassed) status = "regression";
  else if (!beforePassed && afterPassed) status = "fixed";
  else if (changed || beforePassed !== afterPassed) status = "changed";
  else status = "unchanged";
  return {
    id: scenarioId,
    status,
    beforePassed,
    afterPassed,
    changed,
    checkpoints,
    warnings: [...new Set([...before.warnings, ...after.warnings])],
  };
}

/**
 * Прогоняет сценарии открытой логики на состоянии «до» и «после» и сравнивает
 * состояния checkpoint. Ошибки валидации/прогона не бросаются наружу, а попадают
 * в отчёт (`status: "error"`/поле `error`), чтобы Studio мог показать регрессию.
 */
export function runStudioLogicRegression(
  input: StudioLogicRegressionInput,
): StudioLogicRegressionReport {
  const warnings: string[] = [];
  const scenarioIds =
    input.scenarioIds !== undefined ? [...new Set(input.scenarioIds)] : undefined;
  if (scenarioIds !== undefined) {
    if (scenarioIds.length > STUDIO_LOGIC_REGRESSION_MAX_SCENARIOS) {
      throw new StudioLogicRegressionError(
        `too many scenarioIds (max ${STUDIO_LOGIC_REGRESSION_MAX_SCENARIOS})`,
      );
    }
    for (const id of scenarioIds) {
      if (typeof id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id)) {
        throw new StudioLogicRegressionError(`invalid scenario id '${String(id)}'`);
      }
    }
  }
  const baseScenarios = input.base.openLogic.scenarios;
  const available = new Map(baseScenarios.map((scenario) => [scenario.id, scenario]));
  const selected = scenarioIds !== undefined ? scenarioIds : [...available.keys()];
  for (const id of selected) {
    if (!available.has(id)) {
      throw new StudioLogicRegressionError(`unknown open-logic scenario '${id}'`);
    }
  }
  if (selected.length === 0) {
    return {
      schemaVersion: STUDIO_LOGIC_REGRESSION_SCHEMA_VERSION,
      format: STUDIO_LOGIC_REGRESSION_FORMAT,
      game: input.base.game,
      ok: true,
      regressions: 0,
      changed: 0,
      scenarios: [],
      warnings: ["Base Pack has no open-logic scenarios (remake.openLogic was not exported)"],
    };
  }
  const totalFrames = selected.reduce(
    (sum, id) => sum + (available.get(id)?.frames ?? 0),
    0,
  );
  // Каждый сценарий прогоняется дважды (before + after), поэтому бюджет кадров
  // считается как 2 * сумма frames и ограничивает фактическую нагрузку запроса.
  if (totalFrames * 2 > STUDIO_LOGIC_REGRESSION_MAX_TOTAL_FRAMES) {
    throw new StudioLogicRegressionError(
      `scenario frame budget exceeded (${totalFrames * 2} > ${STUDIO_LOGIC_REGRESSION_MAX_TOTAL_FRAMES}, before+after)`,
    );
  }

  let beforePack;
  let beforeAssets: Map<string, Buffer>;
  let afterPack;
  let afterAssets: Map<string, Buffer>;
  try {
    const beforePreview = applyStudioProjectPreview({
      base: input.base,
      project: input.before ?? null,
      baseAssets: input.baseAssets,
    });
    beforePack = beforePreview.pack;
    beforeAssets = beforePreview.assets;
    const afterPreview = applyStudioProjectPreview({
      base: input.base,
      project: input.after ?? null,
      baseAssets: input.baseAssets,
    });
    afterPack = afterPreview.pack;
    afterAssets = afterPreview.assets;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      schemaVersion: STUDIO_LOGIC_REGRESSION_SCHEMA_VERSION,
      format: STUDIO_LOGIC_REGRESSION_FORMAT,
      game: input.base.game,
      ok: false,
      regressions: 0,
      changed: 0,
      scenarios: selected.map((id) => ({
        id,
        status: "error",
        beforePassed: false,
        afterPassed: false,
        changed: false,
        checkpoints: [],
        warnings: [],
        error: message,
      })),
      warnings,
      error: message,
    };
  }

  const beforeModelResult = loadModel(beforePack, beforeAssets);
  const afterModelResult = loadModel(afterPack, afterAssets);
  const modelError = afterModelResult.error ?? beforeModelResult.error;
  if (modelError !== undefined || !beforeModelResult.model || !afterModelResult.model) {
    const message = modelError ?? "game model is not available";
    return {
      schemaVersion: STUDIO_LOGIC_REGRESSION_SCHEMA_VERSION,
      format: STUDIO_LOGIC_REGRESSION_FORMAT,
      game: input.base.game,
      ok: false,
      regressions: 0,
      changed: 0,
      scenarios: selected.map((id) => ({
        id,
        status: "error",
        beforePassed: false,
        afterPassed: false,
        changed: false,
        checkpoints: [],
        warnings: [],
        error: message,
      })),
      warnings,
      error: message,
    };
  }
  const beforeModel = beforeModelResult.model;
  const afterModel = afterModelResult.model;

  const scenarios: StudioLogicRegressionScenario[] = [];
  for (const id of selected) {
    const scenario = available.get(id)!;
    let beforeReport: OpenLogicReport;
    let afterReport: OpenLogicReport;
    try {
      beforeReport = runOpenLogicScenario(beforeModel, scenario);
    } catch (error) {
      const message = `before run failed: ${error instanceof Error ? error.message : String(error)}`;
      scenarios.push({
        id,
        status: "error",
        beforePassed: false,
        afterPassed: false,
        changed: false,
        checkpoints: [],
        warnings: [],
        error: message,
      });
      continue;
    }
    try {
      afterReport = runOpenLogicScenario(afterModel, scenario);
    } catch (error) {
      scenarios.push({
        id,
        status: "error",
        beforePassed: beforeReport.passed,
        afterPassed: false,
        changed: true,
        checkpoints: [],
        warnings: [...beforeReport.warnings],
        error: `after run failed: ${error instanceof Error ? error.message : String(error)}`,
      });
      continue;
    }
    scenarios.push(compareReports(id, beforeReport, afterReport));
  }
  const regressions = scenarios.filter((scenario) => scenario.status === "regression").length;
  const changed = scenarios.filter((scenario) => scenario.changed).length;
  const ok = scenarios.every((scenario) => scenario.afterPassed && scenario.status !== "error");
  return {
    schemaVersion: STUDIO_LOGIC_REGRESSION_SCHEMA_VERSION,
    format: STUDIO_LOGIC_REGRESSION_FORMAT,
    game: input.base.game,
    ok,
    regressions,
    changed,
    scenarios,
    warnings,
  };
}
