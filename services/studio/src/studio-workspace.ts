// Этап 13.4: модель Studio UI для игры в workspace/extracted/<game>.
// Читает Base Pack, Project, ассеты и производные артефакты, строит дерево
// сцен/ассетов/данных, инспектор сущностей, timeline трасс, панель конфликтов
// и регрессий. Никаких ROM-инструментов и записи в Base Pack.

import * as crypto from "crypto";
import * as fs from "fs/promises";
import * as path from "path";
import { isInside } from "@ai-gen-reverser/contracts/node/path-guard.js";
import {
  buildBasePackFromRemakePack,
  parseBasePack,
  type BasePack,
} from "@ai-gen-reverser/contracts/base-pack.js";
import {
  checkProjectBase,
  parseProject,
  parseProjectJson,
  resolveProjectPlan,
  type Project,
  type ProjectPlan,
} from "@ai-gen-reverser/contracts/project.js";
import {
  parseLevel,
  parseRemakePack,
  parseSpriteAtlas,
  type LevelAsset,
  type RemakePack,
} from "@ai-gen-reverser/contracts/remake-pack.js";
import { validateGameplayAsset } from "@ai-gen-reverser/contracts/gameplay.js";
import { parseGameModelJson, type GameModel } from "@ai-gen-reverser/contracts/game-model.js";
import {
  INPUT_BIT,
  INPUT_BUTTONS,
  type InputButton,
} from "@ai-gen-reverser/runtime/remake/input.js";
import { GameRuntime } from "@ai-gen-reverser/runtime/remake/game-runtime.js";
import { renderLevelFrame } from "@ai-gen-reverser/runtime/remake/level-renderer.js";
import { rasterizeRemakeText } from "@ai-gen-reverser/runtime/remake/font-renderer.js";
import { parseRemakeFontAssetJson } from "@ai-gen-reverser/contracts/texts.js";
import { createGameSlice, createGameDemoScript } from "./games/index.js";
import { auditRemakePack, formatGameEvent } from "./validation.js";
import { applyStudioProjectPreview } from "./studio-preview.js";
import { encodePngRgba } from "./png.js";

export const STUDIO_SNAPSHOT_SCHEMA_VERSION = 1 as const;

export class StudioWorkspaceError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "StudioWorkspaceError";
    this.status = status;
  }
}

export interface StudioTreeScene {
  id: string;
  kind: string;
  title?: string;
  levelId?: string;
  paletteId?: string;
  music?: string;
  spriteCount: number;
  backgroundAsset?: string;
}

export interface StudioAssetItem {
  id: string | null;
  path: string;
  kind: string;
  mediaType: string;
  bytes?: number;
  sha256?: string;
  url: string;
}

export interface StudioPaletteItem {
  id: string;
  lines: string[][];
  previewUrl: string;
}

export interface StudioFontItem {
  id: string;
  asset: string;
  width: number;
  height: number;
  firstChar: number;
  glyphCount: number;
  advance: number;
  lineHeight: number;
}

export interface StudioTextItem {
  id: string;
  address?: string;
  text: string;
  previewUrl: string;
}

export interface StudioSpriteFrameView {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  originX: number;
  originY: number;
  hitbox?: { x: number; y: number; width: number; height: number };
  paletteLine?: number;
  priority?: boolean;
}

export interface StudioSpriteAnimationView {
  loop: boolean;
  frames: Array<{ frame: string; durationMs: number }>;
}

export interface StudioSpriteItem {
  id: string;
  asset: string;
  metadata: string;
  imageUrl: string;
  width: number;
  height: number;
  animations: string[];
  paletteId?: string;
  atlas: {
    image?: string;
    imageWidth: number;
    imageHeight: number;
    frames: StudioSpriteFrameView[];
    animations: Record<string, StudioSpriteAnimationView>;
  } | null;
  warnings: string[];
}

export interface StudioLevelLayerView {
  id: string;
  role: string;
  width: number;
  height: number;
  offsetX: number;
  offsetY: number;
  tileBase?: number;
  skipZeroCells: boolean;
  transparentColor0: boolean;
  scroll: {
    factorX: number;
    factorY: number;
    autoX: number;
    autoY: number;
    wrapX: boolean;
    wrapY: boolean;
  };
  words?: number[];
}

export interface StudioLevelItem {
  id: string;
  title?: string;
  sceneId?: string;
  width: number;
  height: number;
  asset: string;
  tileWidth: number;
  tileHeight: number;
  widthTiles: number;
  heightTiles: number;
  tileCount: number;
  paletteLines: string[][];
  layers: StudioLevelLayerView[];
  paletteCycles: Array<{
    paletteLine: number;
    start: number;
    end: number;
    speedMs: number;
    reverse: boolean;
  }>;
  spawn?: { x: number; y: number };
  collision?: { width: number; height: number; tileWidth: number; tileHeight: number; solidCount: number };
  previewUrl: string;
}

export interface StudioAudioTrackItem {
  id: string;
  title?: string;
  asset: string;
  format: string;
  durationSeconds?: number;
  loop?: boolean;
  url: string;
}

export interface StudioAudioEventItem {
  id: string;
  asset: string;
  format?: string;
  url: string;
}

export interface StudioBindingItem {
  id: string;
  kind: import("@ai-gen-reverser/contracts/remake-pack.js").RemakeBinding["kind"];
  targetId: string;
  sourceId: string;
  description?: string;
}

export interface StudioSoundItem {
  tracks: StudioAudioTrackItem[];
  sfx: StudioAudioEventItem[];
  patches: StudioAudioEventItem[];
  bindings: StudioBindingItem[];
  soundBank?: { asset: string; url: string };
}

export interface StudioGameplaySummary {
  entities: Array<{
    id: string;
    name?: string;
    sprite?: string;
    faction: string;
    stats: Record<string, number>;
    speed?: number;
    attackRange?: number;
    width?: number;
    height?: number;
  }>;
  placements: Array<{
    id?: string;
    type: string;
    x: number;
    y: number;
    stats: Record<string, number>;
  }>;
  rules: Record<string, unknown>;
  tables: Array<{
    id: string;
    address: string;
    entrySize: number;
    count: number;
    fieldCount: number;
    rowCount: number;
  }>;
  constants: Record<string, number>;
  entryPoints: Array<{
    name: string;
    function?: string;
    address?: string;
    description?: string;
  }>;
  variables: Record<string, number>;
  warnings: string[];
}

export interface StudioLogicFunctionItem {
  id?: string;
  key?: string;
  name: string;
  address?: string;
  endAddress?: string;
  implementation?: string;
  description?: string;
  asset?: string;
  contract?: unknown;
}

export interface StudioLogicScenarioItem {
  id: string;
  frames: number;
  rules: string;
  checkpointCount: number;
  checkpoints: string[];
}

export interface StudioLogicConditionItem {
  kind: string;
  value?: number;
}

export interface StudioLogicScriptActionItem {
  index: number;
  kind: string;
  summary: string;
  value?: string | number;
}

export interface StudioLogicScriptItem {
  id: string;
  triggerKind: string;
  atMs?: number;
  repeat?: { everyMs: number; maxRuns: number };
  actions: StudioLogicScriptActionItem[];
}

export interface StudioLogicMissionItem {
  id: string;
  name?: string;
  variables: Record<string, number>;
  objectives: Array<{
    id: string;
    title?: string;
    kind: string;
    conditionKind: string;
    amount?: number;
  }>;
  victoryConditions: StudioLogicConditionItem[];
  defeatConditions: StudioLogicConditionItem[];
  scripts: StudioLogicScriptItem[];
}

export interface StudioLogicItem {
  modelAsset?: string;
  scenarios: StudioLogicScenarioItem[];
  missions: StudioLogicMissionItem[];
  resources: Array<{ id: string; initial: number; max?: number }>;
  units: Array<{
    id: string;
    name?: string;
    hp: number;
    speed: number;
    attackRange?: number;
    damage?: number;
    armor?: number;
    reloadTicks?: number;
    buildTimeMs: number;
    cost: Record<string, number>;
  }>;
  buildings: Array<{
    id: string;
    name?: string;
    hp: number;
    buildTimeMs: number;
    cost: Record<string, number>;
    incomePerSecond?: Record<string, number>;
    storage?: Record<string, number>;
  }>;
  openFunctions: Array<{
    id: string;
    name: string;
    address?: string;
    asset: string;
    signature?: string;
  }>;
  overrides: Array<{ id: string; targetId: string; name: string; asset: string }>;
}

export interface StudioEntityView {
  id: string;
  name?: string;
  kind: string;
  gameplayType?: string;
  spriteId?: string;
  resolvedSpriteId?: string;
  address?: string;
  sizeBytes?: number;
  description?: string;
  source?: string;
  confidence?: string;
  evidence: string[];
  fields: Array<{
    name: string;
    offset: number;
    size: number;
    type: string;
    description?: string;
  }>;
  stats: Record<string, number>;
  speed?: number;
  attackRange?: number;
  width?: number;
  height?: number;
  placements: Array<{ id?: string; x: number; y: number; stats: Record<string, number> }>;
  sceneRefs: Array<{
    sceneId: string;
    spriteId: string;
    animation?: string;
    x: number;
    y: number;
  }>;
  bindings: Array<{
    id: string;
    kind: string;
    targetId?: string;
    sourceId?: string;
    role?: string;
    access?: string;
    address?: string;
    endAddress?: string;
    description?: string;
  }>;
}

export interface StudioTraceSegment {
  index: number;
  startFrame: number;
  endFrame: number;
  frames: number;
  input: number;
  buttons: string[];
}

export interface StudioTraceEntry {
  id: string;
  kind: string;
  description?: string;
  steps?: number;
  totalFrames: number;
  hash: string;
  game?: string;
  segments: StudioTraceSegment[];
}

export interface StudioRuntimeTimeline {
  script: StudioTraceSegment[];
  totalFrames: number;
  stoppedEarly: boolean;
  finalPhase: string;
  milestones: Array<{ frame: number; kind: "event" | "phase"; label: string }>;
}

export interface StudioTimeline {
  traces: StudioTraceEntry[];
  runtime: StudioRuntimeTimeline | null;
  events: Array<{
    id: string;
    name: string;
    kind: string;
    targetId?: string;
    address?: string;
    description?: string;
  }>;
  hooks: Array<{
    id: string;
    name: string;
    point: string;
    kind: string;
    targetId?: string;
    eventId?: string;
    signature?: string;
    description?: string;
  }>;
}

export interface StudioConflictView {
  id: string;
  kind: string;
  targetId: string;
  layerIds: string[];
  changeIds: string[];
  resolution: string;
  winnerLayerId?: string;
  resolutionId?: string;
}

export interface StudioConflicts {
  hasProject: boolean;
  projectId: string | null;
  onConflict: string;
  ok: boolean;
  /** Совместимость project.json с текущей Base Pack по contentHash/игре. */
  baseCompatible: boolean;
  baseErrors: string[];
  layers: Array<{
    id: string;
    kind: string;
    version: string;
    order: number;
    changes: number;
    enabled: boolean;
  }>;
  conflicts: StudioConflictView[];
  unresolved: StudioConflictView[];
  skipped: Array<{
    layerId: string;
    layerKind: string;
    changeId: string;
    targetId: string;
    supersededBy?: string;
  }>;
}

export interface StudioRegressionEntry {
  id: string;
  area: "project" | "plan" | "quality" | "pack" | "build" | "manifest";
  status: "pass" | "fail" | "warn" | "skip";
  detail: string;
}

export interface StudioWebBuildInfo {
  present: boolean;
  url: string;
  withinBudget?: boolean;
  violations: string[];
  packSha256?: string;
  runtimeBytes?: number;
  indexBytes?: number;
}

export interface StudioWorkspaceSnapshot {
  schemaVersion: typeof STUDIO_SNAPSHOT_SCHEMA_VERSION;
  game: string;
  title?: string;
  revision: string;
  baseContentHash: string;
  projectContentHash: string | null;
  baseDirRel: string;
  tree: {
    scenes: StudioTreeScene[];
    assets: StudioAssetItem[];
    data: {
      palettes: StudioPaletteItem[];
      fonts: StudioFontItem[];
      texts: StudioTextItem[];
      sprites: StudioSpriteItem[];
      levels: StudioLevelItem[];
      sound: StudioSoundItem;
      gameplay: StudioGameplaySummary | null;
      logic: StudioLogicFunctionItem[];
    };
  };
  entities: StudioEntityView[];
  logic: StudioLogicItem;
  timeline: StudioTimeline;
  conflicts: StudioConflicts;
  regressions: StudioRegressionEntry[];
  quality: {
    grade: string;
    score?: number;
    checks: Array<{ id: string; name: string; status: string; detail?: string }>;
    gaps: string[];
    notes: string[];
  };
  preview: {
    web: StudioWebBuildInfo;
    paletteUrls: Record<string, string>;
    levelUrls: Record<string, string>;
    frameFiles: string[];
    hotReload: {
      pollUrl: string;
      stateUrl: string;
      editUrl: string;
      intervalMs: number;
    };
  };
  warnings: string[];
  assetsData: {
    projectLoaded: boolean;
    projectId?: string;
    webBuildPresent: boolean;
  };
}

export interface StudioWorkspace {
  game: string;
  base: BasePack;
  project: Project | null;
  projectError: string | null;
  /** Байты базовых ассетов (assets/...) без core-артефактов. */
  baseAssets: Map<string, Buffer>;
  previewPack: RemakePack;
  previewAssets: Map<string, Buffer>;
  snapshot: StudioWorkspaceSnapshot;
}

function encodeRelPath(relPath: string): string {
  return relPath
    .split("/")
    .filter((part) => part.length > 0)
    .map((part) => encodeURIComponent(part))
    .join("/");
}

function rawAssetUrl(game: string, baseDirRel: string, assetPath: string): string {
  return `/raw/${encodeURIComponent(game)}/${encodeRelPath(`${baseDirRel}/${assetPath}`)}`;
}

function isSafeRelPath(value: string): boolean {
  if (typeof value !== "string" || value.length === 0 || value.length > 1024) return false;
  if (value.startsWith("/") || value.includes("\\") || value.includes("\0")) return false;
  return value.split("/").every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

function hashString(text: string): string {
  return crypto.createHash("sha256").update(text).digest("hex");
}

function revisionValue(input: {
  baseContentHash: string;
  projectContentHash: string | null;
  projectInvalid: boolean;
  web: {
    present: boolean;
    packSha256: string | null;
    mtimeMs: number | null;
    size: number | null;
  };
}): string {
  return hashString(
    JSON.stringify({
      base: input.baseContentHash,
      project: input.projectContentHash,
      projectError: input.projectInvalid,
      web: input.web,
    }),
  );
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** Безопасно разрешает каталог игры внутри extractedRoot (lexical + realpath). */
export async function resolveStudioGameDir(extractedRoot: string, game: string): Promise<string> {
  const rootAbs = path.resolve(extractedRoot);
  const candidate = path.resolve(rootAbs, game);
  if (candidate === rootAbs || !isInside(rootAbs, candidate)) {
    throw new StudioWorkspaceError(403, "Forbidden game path");
  }
  let realRoot: string;
  try {
    realRoot = await fs.realpath(rootAbs);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new StudioWorkspaceError(404, "Extracted directory not found");
    }
    throw error;
  }
  let realCandidate: string;
  try {
    realCandidate = await fs.realpath(candidate);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw new StudioWorkspaceError(404, `Game '${game}' not found`);
    }
    throw error;
  }
  if (realCandidate === realRoot || !isInside(realRoot, realCandidate)) {
    throw new StudioWorkspaceError(403, "Forbidden game path");
  }
  const stat = await fs.stat(realCandidate);
  if (!stat.isDirectory()) throw new StudioWorkspaceError(404, `Game '${game}' is not a directory`);
  return realCandidate;
}

async function readAssetFile(
  baseDirAbs: string,
  realBaseDir: string,
  relPath: string,
  warnings: string[],
): Promise<Buffer | null> {
  if (!isSafeRelPath(relPath)) {
    warnings.push(`asset path is unsafe and skipped: ${relPath}`);
    return null;
  }
  const abs = path.resolve(baseDirAbs, ...relPath.split("/"));
  if (abs === baseDirAbs || !isInside(baseDirAbs, abs)) {
    warnings.push(`asset path escapes base dir and skipped: ${relPath}`);
    return null;
  }
  try {
    const real = await fs.realpath(abs);
    if (real === realBaseDir || !isInside(realBaseDir, real)) {
      warnings.push(`asset path escapes base dir via symlink and skipped: ${relPath}`);
      return null;
    }
    const stat = await fs.stat(real);
    if (!stat.isFile()) {
      warnings.push(`asset is not a file and skipped: ${relPath}`);
      return null;
    }
    return await fs.readFile(real);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      warnings.push(`asset is missing: ${relPath}`);
      return null;
    }
    throw error;
  }
}

async function readOptionalText(abs: string): Promise<string | null> {
  try {
    return await fs.readFile(abs, "utf-8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
}

async function walkPngFiles(root: string, limit = 500): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    if (out.length >= limit) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (out.length >= limit) return;
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".png")) {
        out.push(path.relative(root, full).split(path.sep).join("/"));
      }
    }
  };
  await walk(root);
  return out.sort();
}

function decodeButtons(mask: number): string[] {
  const buttons: string[] = [];
  for (const button of INPUT_BUTTONS) {
    if ((mask & INPUT_BIT[button as InputButton]) !== 0) buttons.push(button);
  }
  return buttons;
}

function buildSegments(
  script: ReadonlyArray<{ frames: number; input?: number }>,
): { segments: StudioTraceSegment[]; totalFrames: number } {
  const segments: StudioTraceSegment[] = [];
  let frame = 0;
  script.forEach((segment, index) => {
    const frames = Math.max(0, Math.trunc(segment.frames));
    const input = (segment.input ?? 0) & 0xfff;
    segments.push({
      index,
      startFrame: frame + 1,
      endFrame: frame + frames,
      frames,
      input,
      buttons: decodeButtons(input),
    });
    frame += frames;
  });
  return { segments, totalFrames: frame };
}

function buildRuntimeTimeline(
  game: string,
  pack: RemakePack,
  gameplay: ReturnType<typeof validateGameplayAsset> | null,
  gameModel: GameModel | null,
  levelAssets: ReadonlyMap<string, LevelAsset>,
  warnings: string[],
): StudioRuntimeTimeline | null {
  try {
    const slice = createGameSlice({
      pack,
      gameplay,
      gameModel,
      levelAssets,
    });
    const scriptInput = createGameDemoScript(game, pack);
    const { segments, totalFrames } = buildSegments(scriptInput);
    const runtime = new GameRuntime(slice);
    const milestones: Array<{ frame: number; kind: "event" | "phase"; label: string }> = [];
    let stoppedEarly = false;
    let framesRun = 0;
    const cap = Math.min(totalFrames, 1200);
    outer: for (const segment of scriptInput) {
      const frames = Math.max(0, Math.trunc(segment.frames));
      const input = segment.input ?? 0;
      for (let i = 0; i < frames; i++) {
        if (framesRun >= cap) break outer;
        const result = runtime.step(1 / 60, input);
        framesRun++;
        for (const event of result.events) {
          if (event.type === "shot") continue; // слишком много однотипных событий выстрела
          milestones.push({
            frame: result.frame,
            kind: event.type === "phase" ? "phase" : "event",
            label: formatGameEvent(event),
          });
        }
        if (runtime.phase === "victory" || runtime.phase === "gameOver") {
          stoppedEarly = framesRun < totalFrames;
          break outer;
        }
      }
    }
    if (milestones.length > 200) milestones.length = 200;
    return {
      script: segments,
      totalFrames: framesRun,
      stoppedEarly,
      finalPhase: runtime.phase,
      milestones,
    };
  } catch (error) {
    warnings.push(
      `runtime timeline skipped: ${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  }
}

function buildLogicItem(
  base: BasePack,
  pack: RemakePack,
  model: GameModel | null,
): StudioLogicItem {
  const scenarios: StudioLogicScenarioItem[] = base.openLogic.scenarios.map((scenario) => ({
    id: scenario.id,
    frames: scenario.frames,
    rules: scenario.rules,
    checkpointCount: scenario.checkpoints.length,
    checkpoints: scenario.checkpoints.map(
      (checkpoint) => checkpoint.id ?? `frame:${checkpoint.frame}`,
    ),
  }));
  const conditionValue = (condition: { kind: string }): number | undefined => {
    const raw = condition as unknown as Record<string, unknown>;
    switch (condition.kind) {
      case "entityDefeated":
      case "entitiesBuilt":
        return typeof raw.count === "number" ? raw.count : undefined;
      case "entityAlive":
      case "entityInZone":
        return typeof raw.atLeast === "number" ? raw.atLeast : undefined;
      case "resourceAtLeast":
      case "resourceCollected":
        return typeof raw.amount === "number" ? raw.amount : undefined;
      case "timeElapsed":
        return typeof raw.ms === "number" ? raw.ms : undefined;
      case "variable":
        return typeof raw.value === "number" ? raw.value : undefined;
      default:
        return undefined;
    }
  };
  const missions: StudioLogicMissionItem[] = model
    ? Object.entries(model.missions).map(([id, mission]) => ({
        id,
        ...(mission.name !== undefined ? { name: mission.name } : {}),
        variables: { ...mission.variables },
        objectives: mission.objectives.map((objective) => ({
          id: objective.id,
          ...(objective.title !== undefined ? { title: objective.title } : {}),
          kind: objective.kind,
          conditionKind: objective.condition.kind,
          ...(objective.condition.kind === "resourceAtLeast" ||
          objective.condition.kind === "resourceCollected"
            ? { amount: objective.condition.amount }
            : {}),
        })),
        victoryConditions: mission.victory.conditions.map((condition) => ({
          kind: condition.kind,
          ...(conditionValue(condition) !== undefined
            ? { value: conditionValue(condition) }
            : {}),
        })),
        defeatConditions: mission.defeat.conditions.map((condition) => ({
          kind: condition.kind,
          ...(conditionValue(condition) !== undefined
            ? { value: conditionValue(condition) }
            : {}),
        })),
        scripts: mission.scripts.map((script) => {
          const trigger = script.trigger;
          return {
            id: script.id,
            triggerKind: trigger.kind,
            ...(trigger.kind === "time" ? { atMs: trigger.atMs } : {}),
            ...(script.repeat !== undefined
              ? { repeat: { everyMs: script.repeat.everyMs, maxRuns: script.repeat.maxRuns } }
              : {}),
            actions: script.actions.map((action, index) => {
              const raw = action as unknown as Record<string, unknown>;
              const value =
                action.kind === "setVariable"
                  ? (raw.value as number)
                  : action.kind === "addResource" || action.kind === "collectResource"
                    ? (raw.amount as number)
                    : action.kind === "message"
                      ? (raw.text as string)
                      : action.kind === "finishMission"
                        ? (raw.outcome as string)
                        : undefined;
              return {
                index,
                kind: action.kind,
                summary: JSON.stringify(action),
                ...(value !== undefined ? { value } : {}),
              };
            }),
          };
        }),
      }))
    : [];
  return {
    ...(pack.gameModel !== undefined ? { modelAsset: pack.gameModel } : {}),
    scenarios,
    missions,
    resources: model
      ? Object.entries(model.resources).map(([id, resource]) => ({
          id,
          initial: resource.initial,
          ...(resource.max !== undefined ? { max: resource.max } : {}),
        }))
      : [],
    units: model
      ? Object.entries(model.units).map(([id, unit]) => ({
          id,
          ...(unit.name !== undefined ? { name: unit.name } : {}),
          hp: unit.hp,
          speed: unit.speed,
          ...(unit.attackRange !== undefined ? { attackRange: unit.attackRange } : {}),
          ...(unit.stats.damage !== undefined ? { damage: unit.stats.damage } : {}),
          ...(unit.stats.armor !== undefined ? { armor: unit.stats.armor } : {}),
          ...(unit.stats.reloadTicks !== undefined
            ? { reloadTicks: unit.stats.reloadTicks }
            : {}),
          buildTimeMs: unit.buildTimeMs,
          cost: { ...unit.cost },
        }))
      : [],
    buildings: model
      ? Object.entries(model.buildings).map(([id, building]) => ({
          id,
          ...(building.name !== undefined ? { name: building.name } : {}),
          hp: building.hp,
          buildTimeMs: building.buildTimeMs,
          cost: { ...building.cost },
          ...(building.incomePerSecond !== undefined
            ? { incomePerSecond: { ...building.incomePerSecond } }
            : {}),
          ...(building.storage !== undefined ? { storage: { ...building.storage } } : {}),
        }))
      : [],
    openFunctions: base.openLogic.functions.map((fn) => ({
      id: fn.id,
      name: fn.name,
      ...(fn.address !== undefined ? { address: fn.address } : {}),
      asset: fn.asset,
      ...(fn.signature !== undefined ? { signature: fn.signature } : {}),
    })),
    overrides: (pack.overrides ?? []).map((entry) => ({
      id: entry.id,
      targetId: entry.targetId,
      name: entry.name,
      asset: entry.asset,
    })),
  };
}

function summarizeGameplay(gameplay: unknown): StudioGameplaySummary | null {
  if (!gameplay || typeof gameplay !== "object") return null;
  let parsed: ReturnType<typeof validateGameplayAsset>;
  try {
    parsed = validateGameplayAsset(gameplay);
  } catch {
    return null;
  }
  const entities = Object.entries(parsed.entities).map(([id, entity]) => ({
    id,
    ...(entity.name !== undefined ? { name: entity.name } : {}),
    ...(entity.sprite !== undefined ? { sprite: entity.sprite } : {}),
    faction: entity.faction,
    stats: { ...entity.stats },
    ...(entity.speed !== undefined ? { speed: entity.speed } : {}),
    ...(entity.attackRange !== undefined ? { attackRange: entity.attackRange } : {}),
    ...(entity.width !== undefined ? { width: entity.width } : {}),
    ...(entity.height !== undefined ? { height: entity.height } : {}),
  }));
  return {
    entities,
    placements: parsed.initialState.entities.map((placement) => ({
      ...(placement.id !== undefined ? { id: placement.id } : {}),
      type: placement.type,
      x: placement.x,
      y: placement.y,
      stats: { ...placement.stats },
    })),
    rules: { ...parsed.rules },
    tables: parsed.tables.map((table) => ({
      id: table.id,
      address: table.address,
      entrySize: table.entrySize,
      count: table.count,
      fieldCount: table.fields.length,
      rowCount: table.rows.length,
    })),
    constants: { ...parsed.constants },
    entryPoints: parsed.entryPoints.map((entry) => ({ ...entry })),
    variables: { ...parsed.initialState.variables },
    warnings: [...parsed.warnings],
  };
}

function buildEntityViews(
  base: BasePack,
  pack: RemakePack,
  gameplay: ReturnType<typeof validateGameplayAsset> | null,
): StudioEntityView[] {
  const gameplayEntities = gameplay?.entities ?? {};
  const placements = gameplay?.initialState.entities ?? [];
  type EntityBindingRecord = {
    id: string;
    kind: string;
    targetId?: string;
    sourceId?: string;
    role?: string;
    access?: string;
    address?: string;
    endAddress?: string;
    description?: string;
  };
  const bindingsForEntities: EntityBindingRecord[] = [
    ...base.markup.bindings.map((binding) => ({
      id: binding.id,
      kind: binding.kind,
      ...(binding.targetId !== undefined ? { targetId: binding.targetId } : {}),
      ...(binding.sourceId !== undefined ? { sourceId: binding.sourceId } : {}),
      ...(binding.role !== undefined ? { role: binding.role } : {}),
      ...(binding.access !== undefined ? { access: binding.access } : {}),
      ...(binding.address !== undefined ? { address: binding.address } : {}),
      ...(binding.endAddress !== undefined ? { endAddress: binding.endAddress } : {}),
      ...(binding.description !== undefined ? { description: binding.description } : {}),
    })),
    ...(pack.bindings ?? []).map((binding) => ({
      id: binding.id,
      kind: binding.kind,
      ...(binding.targetId !== undefined ? { targetId: binding.targetId } : {}),
      ...(binding.sourceId !== undefined ? { sourceId: binding.sourceId } : {}),
      ...(binding.address !== undefined ? { address: binding.address } : {}),
      ...(binding.description !== undefined ? { description: binding.description } : {}),
    })),
  ];
  const uniqueBindings = new Map<string, EntityBindingRecord>();
  for (const binding of bindingsForEntities) uniqueBindings.set(binding.id, binding);
  const allBindings = [...uniqueBindings.values()];

  const spriteBindingMap = new Map<string, string>();
  const entityBindingMap = new Map<string, string>();
  for (const binding of allBindings) {
    if (binding.kind === "sprite" && binding.targetId && binding.sourceId) {
      if (binding.targetId.startsWith("sprite:") && binding.sourceId.startsWith("sprite:")) {
        spriteBindingMap.set(binding.targetId.slice("sprite:".length), binding.sourceId.slice("sprite:".length));
      }
    }
    if (binding.kind === "entity" && binding.targetId && binding.sourceId) {
      if (binding.targetId.startsWith("entity:") && binding.sourceId.startsWith("sprite:")) {
        entityBindingMap.set(binding.targetId.slice("entity:".length), binding.sourceId.slice("sprite:".length));
      }
    }
  }

  const views: StudioEntityView[] = [];
  const seen = new Set<string>();
  for (const entity of base.markup.entities) {
    seen.add(entity.id);
    const typeKey = entity.gameplayType ?? entity.name ?? entity.id.slice(entity.id.indexOf(":") + 1);
    const def = gameplayEntities[typeKey];
    const spriteId = entity.spriteId ?? def?.sprite;
    const byEntity = entityBindingMap.get(entity.id.slice(entity.id.indexOf(":") + 1));
    const resolvedSpriteId = byEntity ?? (spriteId ? spriteBindingMap.get(spriteId) ?? spriteId : undefined);
    const entityPlacements = placements
      .filter((placement) => placement.type === typeKey)
      .map((placement) => ({
        ...(placement.id !== undefined ? { id: placement.id } : {}),
        x: placement.x,
        y: placement.y,
        stats: { ...placement.stats },
      }));
    const sceneRefs: StudioEntityView["sceneRefs"] = [];
    for (const scene of pack.scenes) {
      for (const sprite of scene.sprites) {
        if (sprite.spriteId === spriteId || sprite.spriteId === resolvedSpriteId) {
          sceneRefs.push({
            sceneId: scene.id,
            spriteId: sprite.spriteId,
            ...(sprite.animation !== undefined ? { animation: sprite.animation } : {}),
            x: sprite.x,
            y: sprite.y,
          });
        }
      }
    }
    views.push({
      id: entity.id,
      ...(entity.name !== undefined ? { name: entity.name } : {}),
      kind: entity.kind,
      gameplayType: typeKey,
      ...(spriteId !== undefined ? { spriteId } : {}),
      ...(resolvedSpriteId !== undefined ? { resolvedSpriteId } : {}),
      ...(entity.address !== undefined ? { address: entity.address } : {}),
      ...(entity.sizeBytes !== undefined ? { sizeBytes: entity.sizeBytes } : {}),
      ...(entity.description !== undefined ? { description: entity.description } : {}),
      ...(entity.source !== undefined ? { source: entity.source } : {}),
      ...(entity.confidence !== undefined ? { confidence: entity.confidence } : {}),
      evidence: [...(entity.evidence ?? [])],
      fields: entity.fields.map((field) => ({
        name: field.name,
        offset: field.offset,
        size: field.size,
        type: field.type,
        ...(field.description !== undefined ? { description: field.description } : {}),
      })),
      stats: { ...(def?.stats ?? {}) },
      ...(def?.speed !== undefined ? { speed: def.speed } : {}),
      ...(def?.attackRange !== undefined ? { attackRange: def.attackRange } : {}),
      ...(def?.width !== undefined ? { width: def.width } : {}),
      ...(def?.height !== undefined ? { height: def.height } : {}),
      placements: entityPlacements,
      sceneRefs,
      bindings: allBindings
        .filter(
          (binding) =>
            binding.targetId === entity.id ||
            binding.targetId === `entity:${typeKey}` ||
            (binding.kind === "memory" && binding.targetId === entity.id),
        )
        .map((binding) => ({
          id: binding.id,
          kind: binding.kind,
          ...(binding.targetId !== undefined ? { targetId: binding.targetId } : {}),
          ...(binding.sourceId !== undefined ? { sourceId: binding.sourceId } : {}),
          ...(binding.role !== undefined ? { role: binding.role } : {}),
          ...(binding.access !== undefined ? { access: binding.access } : {}),
          ...(binding.address !== undefined ? { address: binding.address } : {}),
          ...(binding.endAddress !== undefined ? { endAddress: binding.endAddress } : {}),
          ...(binding.description !== undefined ? { description: binding.description } : {}),
        })),
    });
  }

  // Fallback: если разметка ещё без сущностей, показываем сущности gameplay.
  for (const [id, def] of Object.entries(gameplayEntities)) {
    const stableId = `entity:${id}`;
    if (seen.has(stableId)) continue;
    const spriteId = def.sprite;
    const resolvedSpriteId = spriteId ? spriteBindingMap.get(spriteId) ?? spriteId : undefined;
    views.push({
      id: stableId,
      name: def.name ?? id,
      kind: def.faction,
      gameplayType: id,
      ...(spriteId !== undefined ? { spriteId } : {}),
      ...(resolvedSpriteId !== undefined ? { resolvedSpriteId } : {}),
      evidence: [],
      fields: [],
      stats: { ...def.stats },
      ...(def.speed !== undefined ? { speed: def.speed } : {}),
      ...(def.attackRange !== undefined ? { attackRange: def.attackRange } : {}),
      ...(def.width !== undefined ? { width: def.width } : {}),
      ...(def.height !== undefined ? { height: def.height } : {}),
      placements: placements
        .filter((placement) => placement.type === id)
        .map((placement) => ({
          ...(placement.id !== undefined ? { id: placement.id } : {}),
          x: placement.x,
          y: placement.y,
          stats: { ...placement.stats },
        })),
      sceneRefs: pack.scenes.flatMap((scene) =>
        scene.sprites
          .filter((sprite) => sprite.spriteId === spriteId || sprite.spriteId === resolvedSpriteId)
          .map((sprite) => ({
            sceneId: scene.id,
            spriteId: sprite.spriteId,
            ...(sprite.animation !== undefined ? { animation: sprite.animation } : {}),
            x: sprite.x,
            y: sprite.y,
          })),
      ),
      bindings: allBindings
        .filter((binding) => binding.targetId === stableId || binding.targetId === `entity:${id}`)
        .map((binding) => ({
          id: binding.id,
          kind: binding.kind,
          ...(binding.targetId !== undefined ? { targetId: binding.targetId } : {}),
          ...(binding.sourceId !== undefined ? { sourceId: binding.sourceId } : {}),
          ...(binding.role !== undefined ? { role: binding.role } : {}),
          ...(binding.access !== undefined ? { access: binding.access } : {}),
          ...(binding.address !== undefined ? { address: binding.address } : {}),
          ...(binding.endAddress !== undefined ? { endAddress: binding.endAddress } : {}),
          ...(binding.description !== undefined ? { description: binding.description } : {}),
        })),
    });
  }
  return views;
}

async function loadBaseAssets(
  base: BasePack,
  baseDirAbs: string,
  realBaseDir: string,
  warnings: string[],
): Promise<Map<string, Buffer>> {
  const assets = new Map<string, Buffer>();
  for (const asset of base.assets) {
    if (asset.kind === "core") continue; // артефакт точного ядра не нужен Studio preview
    const bytes = await readAssetFile(baseDirAbs, realBaseDir, asset.path, warnings);
    if (bytes) assets.set(asset.path, bytes);
  }
  return assets;
}

function safeJsonParse(text: string | null): unknown {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function buildConflictView(conflicts: ProjectPlan): StudioConflicts {
  const mapConflict = (conflict: ProjectPlan["conflicts"][number]): StudioConflictView => ({
    id: conflict.id,
    kind: conflict.kind,
    targetId: conflict.targetId,
    layerIds: [...conflict.layerIds],
    changeIds: [...conflict.changeIds],
    resolution: conflict.resolution,
    ...(conflict.winnerLayerId !== undefined ? { winnerLayerId: conflict.winnerLayerId } : {}),
    ...(conflict.resolutionId !== undefined ? { resolutionId: conflict.resolutionId } : {}),
  });
  return {
    hasProject: false,
    projectId: null,
    onConflict: "error",
    ok: conflicts.ok,
    baseCompatible: true,
    baseErrors: [],
    layers: conflicts.layers.map((layer) => ({ ...layer, enabled: true })),
    conflicts: conflicts.conflicts.map(mapConflict),
    unresolved: conflicts.unresolved.map(mapConflict),
    skipped: conflicts.skipped.map((entry) => ({
      layerId: entry.layerId,
      layerKind: entry.layerKind,
      changeId: entry.changeId,
      targetId: entry.targetId,
      ...(entry.supersededBy !== undefined ? { supersededBy: entry.supersededBy } : {}),
    })),
  };
}

async function buildRegressions(params: {
  base: BasePack;
  project: Project | null;
  projectError: string | null;
  projectCompatible: boolean;
  projectCompatibilityErrors: string[];
  planOk: boolean;
  unresolvedCount: number;
  previewPack: RemakePack;
  previewAssets: ReadonlyMap<string, Buffer>;
  previewWarnings: string[];
  webBuild: StudioWebBuildInfo;
  manifest: Record<string, unknown> | null;
}): Promise<StudioRegressionEntry[]> {
  const regressions: StudioRegressionEntry[] = [];
  if (params.projectError) {
    regressions.push({
      id: "project:parse",
      area: "project",
      status: "fail",
      detail: params.projectError,
    });
  } else if (!params.project) {
    regressions.push({
      id: "project:open",
      area: "project",
      status: "skip",
      detail: "Project is not opened; base pack is used as-is",
    });
  } else if (!params.projectCompatible) {
    regressions.push({
      id: "project:open",
      area: "project",
      status: "fail",
      detail: `Project '${params.project.id}' cannot be opened on this base (rebase required): ${params.projectCompatibilityErrors.join("; ")}`,
    });
  } else {
    regressions.push({
      id: "project:open",
      area: "project",
      status: "pass",
      detail: `Project '${params.project.id}' matches base ${params.base.contentHash.slice(0, 12)}`,
    });
  }
  regressions.push({
    id: "plan:layer-conflicts",
    area: "plan",
    status: params.planOk ? "pass" : "fail",
    detail: params.planOk
      ? "Project plan has no unresolved conflicts"
      : `${params.unresolvedCount} unresolved conflict(s)`,
  });
  for (const check of params.base.quality.checks) {
    regressions.push({
      id: `quality:${check.id}`,
      area: "quality",
      status:
        check.status === "pass"
          ? "pass"
          : check.status === "fail"
            ? "fail"
            : check.status === "skip"
              ? "skip"
              : "warn",
      detail: `${check.name}${check.detail ? ` — ${check.detail}` : ""}`,
    });
  }
  try {
    const audit = auditRemakePack(params.previewPack, new Map(params.previewAssets));
    regressions.push({
      id: "pack:audit",
      area: "pack",
      status: audit.ok ? "pass" : "fail",
      detail: audit.ok
        ? `Pack audit ok: ${audit.stats.presentAssetCount} asset(s), ${audit.stats.totalAssetBytes} bytes`
        : audit.errors.slice(0, 3).join("; "),
    });
    for (const [index, warning] of audit.warnings.slice(0, 5).entries()) {
      regressions.push({
        id: `pack:audit-warning:${index}`,
        area: "pack",
        status: "warn",
        detail: warning,
      });
    }
  } catch (error) {
    regressions.push({
      id: "pack:audit",
      area: "pack",
      status: "fail",
      detail: `Pack audit failed: ${error instanceof Error ? error.message : String(error)}`,
    });
  }
  for (const [index, warning] of params.previewWarnings.slice(0, 10).entries()) {
    regressions.push({
      id: `preview:warning:${index}`,
      area: "pack",
      status: "warn",
      detail: warning,
    });
  }
  const manifestOk = params.manifest?.ok;
  if (manifestOk === false) {
    regressions.push({
      id: "manifest:status",
      area: "manifest",
      status: "fail",
      detail: "manifest.json reports ok=false",
    });
  }
  if (!params.webBuild.present) {
    regressions.push({
      id: "build:web",
      area: "build",
      status: "skip",
      detail: "Static remake web build is not present",
    });
  } else if (params.webBuild.withinBudget === false) {
    regressions.push({
      id: "build:web-budget",
      area: "build",
      status: "fail",
      detail: params.webBuild.violations.join("; ") || "Web build exceeds budgets",
    });
  } else {
    regressions.push({
      id: "build:web",
      area: "build",
      status: "pass",
      detail: "Static remake web build is present",
    });
  }
  return regressions;
}

/**
 * Загружает Studio-модель игры: базу, проект, предпросмотр и снимок для UI.
 */
export async function loadStudioWorkspace(
  extractedRoot: string,
  game: string,
): Promise<StudioWorkspace> {
  const gameDirAbs = await resolveStudioGameDir(extractedRoot, game);
  const warnings: string[] = [];

  const basePath = path.join(gameDirAbs, "remake", "base", "base.json");
  let base: BasePack | null = null;
  let baseDirAbs = path.join(gameDirAbs, "remake", "base");
  let baseDirRel = "remake/base";
  const baseText = await readOptionalText(basePath);
  if (baseText) {
    try {
      base = parseBasePack(JSON.parse(baseText));
    } catch (error) {
      throw new StudioWorkspaceError(
        422,
        `Base Pack is invalid: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  } else {
    const packPath = path.join(gameDirAbs, "remake", "pack.json");
    const packText = await readOptionalText(packPath);
    if (!packText) {
      throw new StudioWorkspaceError(
        404,
        `Base Pack not found for '${game}' (expected remake/base/base.json or remake/pack.json)`,
      );
    }
    try {
      const pack = parseRemakePack(JSON.parse(packText));
      base = buildBasePackFromRemakePack(pack);
      baseDirAbs = path.join(gameDirAbs, "remake");
      baseDirRel = "remake";
      warnings.push("remake/base/base.json is missing; Base Pack was derived from remake/pack.json");
    } catch (error) {
      throw new StudioWorkspaceError(
        422,
        `Base Pack / Remake Pack is invalid: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  const realBaseDir = await fs.realpath(baseDirAbs).catch(() => baseDirAbs);
  const baseAssets = await loadBaseAssets(base, baseDirAbs, realBaseDir, warnings);

  let project: Project | null = null;
  let projectError: string | null = null;
  const projectPath = path.join(gameDirAbs, "remake", "project.json");
  const projectText = await readOptionalText(projectPath);
  if (projectText) {
    try {
      project = parseProjectJson(projectText);
    } catch (error) {
      projectError = error instanceof Error ? error.message : String(error);
      warnings.push(`remake/project.json is invalid: ${projectError}`);
    }
  }

  const projectCompatibility = project ? checkProjectBase(project, base) : null;

  let previewPack: RemakePack;
  let previewAssets: Map<string, Buffer>;
  let previewWarnings: string[] = [];
  if (project && projectCompatibility?.compatible) {
    try {
      const preview = applyStudioProjectPreview({ base, project, baseAssets });
      previewPack = preview.pack;
      previewAssets = preview.assets;
      previewWarnings = preview.warnings;
      warnings.push(...preview.warnings);
    } catch (error) {
      warnings.push(
        `project preview failed: ${error instanceof Error ? error.message : String(error)}; showing base pack`,
      );
      previewPack = parseRemakePack(cloneJson(base.remake));
      previewAssets = new Map(baseAssets);
    }
  } else {
    if (project && projectCompatibility && !projectCompatibility.compatible) {
      warnings.push(
        `Project '${project.id}' is not compatible with base ${base.contentHash.slice(0, 12)} (rebase required); preview shows base pack`,
      );
    }
    previewPack = parseRemakePack(cloneJson(base.remake));
    previewAssets = new Map(baseAssets);
  }

  // Gameplay и уровни.
  let gameplay: ReturnType<typeof validateGameplayAsset> | null = null;
  if (previewPack.logic.gameplay) {
    const buffer = previewAssets.get(previewPack.logic.gameplay);
    if (buffer) {
      try {
        gameplay = validateGameplayAsset(JSON.parse(buffer.toString("utf-8")));
      } catch (error) {
        warnings.push(
          `gameplay asset '${previewPack.logic.gameplay}' is invalid: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    } else {
      warnings.push(`gameplay asset is missing: ${previewPack.logic.gameplay}`);
    }
  }
  let gameModel: GameModel | null = null;
  if (previewPack.gameModel) {
    const buffer = previewAssets.get(previewPack.gameModel);
    if (buffer) {
      try {
        const parsedModel = parseGameModelJson(buffer.toString("utf-8"));
        if (parsedModel.game !== previewPack.game) {
          warnings.push(
            `game model '${parsedModel.game}' does not match pack game '${previewPack.game}'`,
          );
        } else {
          gameModel = parsedModel;
        }
      } catch (error) {
        warnings.push(
          `game model asset '${previewPack.gameModel}' is invalid: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    } else {
      warnings.push(`game model asset is missing: ${previewPack.gameModel}`);
    }
  }
  const levelAssets = new Map<string, LevelAsset>();

  // Веб-сборка и manifest.
  const webIndexPath = path.join(gameDirAbs, "remake", "web", "index.html");
  const webBuildPath = path.join(gameDirAbs, "remake", "web", "build.json");
  const webBuildRaw = safeJsonParse(await readOptionalText(webBuildPath));
  const webStats = await fs
    .stat(webIndexPath)
    .catch(() => null);
  const webBuildRecord =
    webBuildRaw && typeof webBuildRaw === "object" && !Array.isArray(webBuildRaw)
      ? (webBuildRaw as Record<string, unknown>)
      : null;
  const budgets =
    webBuildRecord?.budgets && typeof webBuildRecord.budgets === "object"
      ? (webBuildRecord.budgets as Record<string, unknown>)
      : null;
  const violations = Array.isArray(budgets?.violations)
    ? budgets.violations.filter((item): item is string => typeof item === "string")
    : [];
  const webBuild: StudioWebBuildInfo = {
    present: webStats?.isFile() === true,
    url: `/remake/${encodeURIComponent(game)}/`,
    withinBudget: typeof budgets?.withinBudget === "boolean" ? budgets.withinBudget : undefined,
    violations,
    ...(typeof webBuildRecord?.packSha256 === "string"
      ? { packSha256: webBuildRecord.packSha256 }
      : {}),
    ...(budgets?.actual &&
    typeof budgets.actual === "object" &&
    typeof (budgets.actual as Record<string, unknown>).runtimeBytes === "number"
      ? { runtimeBytes: (budgets.actual as Record<string, number>).runtimeBytes }
      : {}),
    ...(budgets?.actual &&
    typeof budgets.actual === "object" &&
    typeof (budgets.actual as Record<string, unknown>).indexBytes === "number"
      ? { indexBytes: (budgets.actual as Record<string, number>).indexBytes }
      : {}),
  };
  const manifestRaw = safeJsonParse(
    await readOptionalText(path.join(gameDirAbs, "manifest.json")),
  );
  const manifest =
    manifestRaw && typeof manifestRaw === "object" && !Array.isArray(manifestRaw)
      ? (manifestRaw as Record<string, unknown>)
      : null;

  const revision = revisionValue({
    baseContentHash: base.contentHash,
    projectContentHash: project?.contentHash ?? null,
    projectInvalid: projectError !== null,
    web: {
      present: webBuild.present,
      packSha256: webBuild.packSha256 ?? null,
      mtimeMs: webStats?.mtimeMs ?? null,
      size: webStats?.size ?? null,
    },
  });

  // Дерево: сцены/ассеты/данные.
  const scenes: StudioTreeScene[] = previewPack.scenes.map((scene) => ({
    id: scene.id,
    kind: scene.kind,
    ...(scene.title !== undefined ? { title: scene.title } : {}),
    ...(scene.levelId !== undefined ? { levelId: scene.levelId } : {}),
    ...(scene.paletteId !== undefined ? { paletteId: scene.paletteId } : {}),
    ...(scene.music !== undefined ? { music: scene.music } : {}),
    spriteCount: scene.sprites.length,
    ...(scene.background?.asset !== undefined ? { backgroundAsset: scene.background.asset } : {}),
  }));

  const baseAssetByPath = new Map(base.assets.map((asset) => [asset.path, asset]));
  const assets: StudioAssetItem[] = previewPack.assets.map((asset) => {
    const baseAsset = baseAssetByPath.get(asset.path);
    return {
      id: baseAsset?.id ?? null,
      path: asset.path,
      kind: asset.kind,
      mediaType: asset.mediaType,
      ...(asset.bytes !== undefined ? { bytes: asset.bytes } : {}),
      ...(asset.sha256 !== undefined ? { sha256: asset.sha256 } : {}),
      url: rawAssetUrl(game, baseDirRel, asset.path),
    };
  });

  const palettes: StudioPaletteItem[] = previewPack.palettes.map((palette) => ({
    id: palette.id,
    lines: palette.lines.map((line) => [...line]),
    previewUrl: `/studio/${encodeURIComponent(game)}/preview/palette/${encodeURIComponent(palette.id)}.png?rev=${revision}`,
  }));

  const fonts: StudioFontItem[] = (previewPack.fonts ?? []).map((font) => ({
    id: font.id,
    asset: font.asset,
    width: font.width,
    height: font.height,
    firstChar: font.firstChar,
    glyphCount: font.glyphCount,
    advance: font.advance,
    lineHeight: font.lineHeight,
  }));
  const texts: StudioTextItem[] = (previewPack.texts ?? []).map((entry) => ({
    id: entry.id,
    ...(entry.address !== undefined ? { address: entry.address } : {}),
    text: entry.text,
    previewUrl: `/studio/${encodeURIComponent(game)}/preview/text/${encodeURIComponent(entry.id)}.png?rev=${revision}`,
  }));

  const sprites: StudioSpriteItem[] = previewPack.sprites.map((sprite) => {
    const spriteWarnings: string[] = [];
    let atlas: StudioSpriteItem["atlas"] = null;
    const metadataBuffer = previewAssets.get(sprite.metadata);
    if (!metadataBuffer) {
      spriteWarnings.push(`sprite metadata is missing: ${sprite.metadata}`);
    } else {
      try {
        const parsed = parseSpriteAtlas(JSON.parse(metadataBuffer.toString("utf-8")));
        atlas = {
          ...(parsed.image !== undefined ? { image: parsed.image } : {}),
          imageWidth: parsed.imageWidth,
          imageHeight: parsed.imageHeight,
          frames: parsed.frames.map((frame) => ({
            id: frame.id,
            x: frame.x,
            y: frame.y,
            width: frame.width,
            height: frame.height,
            originX: frame.originX,
            originY: frame.originY,
            ...(frame.hitbox !== undefined ? { hitbox: { ...frame.hitbox } } : {}),
            ...(frame.paletteLine !== undefined ? { paletteLine: frame.paletteLine } : {}),
            ...(frame.priority !== undefined ? { priority: frame.priority } : {}),
          })),
          animations: Object.fromEntries(
            Object.entries(parsed.animations).map(([name, animation]) => [
              name,
              {
                loop: animation.loop,
                frames: animation.frames.map((entry) => ({
                  frame: entry.frame,
                  durationMs: entry.durationMs,
                })),
              },
            ]),
          ),
        };
      } catch (error) {
        spriteWarnings.push(
          `sprite metadata '${sprite.metadata}' is invalid: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    return {
      id: sprite.id,
      asset: sprite.asset,
      metadata: sprite.metadata,
      imageUrl: rawAssetUrl(game, baseDirRel, sprite.asset),
      width: sprite.width,
      height: sprite.height,
      animations: [...sprite.animations],
      ...(sprite.paletteId !== undefined ? { paletteId: sprite.paletteId } : {}),
      atlas,
      warnings: spriteWarnings,
    };
  });

  const levels: StudioLevelItem[] = [];
  for (const entry of previewPack.levels) {
    const buffer = previewAssets.get(entry.asset);
    if (!buffer) {
      warnings.push(`level '${entry.id}' asset is missing: ${entry.asset}`);
      continue;
    }
    let level: LevelAsset;
    try {
      level = parseLevel(JSON.parse(buffer.toString("utf-8")));
    } catch (error) {
      warnings.push(
        `level '${entry.id}' asset is invalid: ${error instanceof Error ? error.message : String(error)}`,
      );
      continue;
    }
    levelAssets.set(level.id, level);
    const totalWords = level.layers.reduce((sum, layer) => sum + layer.width * layer.height, 0);
    const includeWords = totalWords <= 50000;
    levels.push({
      id: entry.id,
      ...(entry.title !== undefined ? { title: entry.title } : {}),
      ...(entry.sceneId !== undefined ? { sceneId: entry.sceneId } : {}),
      width: entry.width,
      height: entry.height,
      asset: entry.asset,
      tileWidth: level.tileWidth,
      tileHeight: level.tileHeight,
      widthTiles: level.widthTiles,
      heightTiles: level.heightTiles,
      tileCount: level.tileCount,
      paletteLines: level.paletteLines.map((line) => [...line]),
      layers: level.layers.map((layer) => ({
        id: layer.id,
        role: layer.role,
        width: layer.width,
        height: layer.height,
        offsetX: layer.offsetX,
        offsetY: layer.offsetY,
        ...(layer.tileBase !== undefined ? { tileBase: layer.tileBase } : {}),
        skipZeroCells: layer.skipZeroCells,
        transparentColor0: layer.transparentColor0,
        scroll: { ...layer.scroll },
        ...(includeWords ? { words: [...layer.words] } : {}),
      })),
      paletteCycles: level.paletteCycles.map((cycle) => ({ ...cycle })),
      ...(level.spawn !== undefined ? { spawn: { ...level.spawn } } : {}),
      ...(level.collision !== undefined
        ? {
            collision: {
              width: level.collision.width,
              height: level.collision.height,
              tileWidth: level.collision.tileWidth,
              tileHeight: level.collision.tileHeight,
              solidCount: level.collision.solid.filter(Boolean).length,
            },
          }
        : {}),
      previewUrl: `/studio/${encodeURIComponent(game)}/preview/level/${encodeURIComponent(entry.id)}.png?rev=${revision}`,
    });
  }

  const sound: StudioSoundItem = {
    tracks: previewPack.audio.tracks.map((track) => ({
      id: track.id,
      ...(track.title !== undefined ? { title: track.title } : {}),
      asset: track.asset,
      format: track.format,
      ...(track.durationSeconds !== undefined ? { durationSeconds: track.durationSeconds } : {}),
      ...(track.loop !== undefined ? { loop: track.loop } : {}),
      url: rawAssetUrl(game, baseDirRel, track.asset),
    })),
    sfx: previewPack.audio.sfx.map((event) => ({
      id: event.id,
      asset: event.asset,
      ...(event.format !== undefined ? { format: event.format } : {}),
      url: rawAssetUrl(game, baseDirRel, event.asset),
    })),
    patches: previewPack.audio.patches.map((event) => ({
      id: event.id,
      asset: event.asset,
      ...(event.format !== undefined ? { format: event.format } : {}),
      url: rawAssetUrl(game, baseDirRel, event.asset),
    })),
    bindings: (previewPack.bindings ?? [])
      .filter((binding) => binding.kind === "sound")
      .map((binding) => ({
        id: binding.id,
        kind: binding.kind,
        targetId: binding.targetId,
        sourceId: binding.sourceId,
        ...(binding.description !== undefined ? { description: binding.description } : {}),
      })),
    ...(previewPack.audio.soundBank !== undefined
      ? {
          soundBank: {
            asset: previewPack.audio.soundBank,
            url: rawAssetUrl(game, baseDirRel, previewPack.audio.soundBank),
          },
        }
      : {}),
  };

  const programFunctions: StudioLogicFunctionItem[] = [];
  if (previewPack.logic.program) {
    const programBuffer = previewAssets.get(previewPack.logic.program);
    if (programBuffer) {
      const programRaw = safeJsonParse(programBuffer.toString("utf-8"));
      const rawFunctions =
        programRaw && typeof programRaw === "object" && !Array.isArray(programRaw)
          ? (programRaw as Record<string, unknown>).functions
          : null;
      if (Array.isArray(rawFunctions)) {
        for (const rawFn of rawFunctions) {
          if (!rawFn || typeof rawFn !== "object" || Array.isArray(rawFn)) continue;
          const fn = rawFn as Record<string, unknown>;
          if (typeof fn.name !== "string" || fn.name.length === 0) continue;
          programFunctions.push({
            name: fn.name,
            ...(typeof fn.address === "string" ? { address: fn.address } : {}),
            ...(typeof fn.endAddress === "string" ? { endAddress: fn.endAddress } : {}),
            implementation: "program",
            ...(typeof fn.description === "string" ? { description: fn.description } : {}),
          });
        }
      }
    }
  }
  const logic: StudioLogicFunctionItem[] = [
    ...base.markup.functions.map((fn) => ({
      id: fn.id,
      key: fn.key,
      name: fn.name,
      address: fn.address,
      ...(fn.endAddress !== undefined ? { endAddress: fn.endAddress } : {}),
      ...(fn.implementation !== undefined ? { implementation: fn.implementation } : {}),
      ...(fn.description !== undefined ? { description: fn.description } : {}),
      ...(fn.contract !== undefined ? { contract: fn.contract } : {}),
    })),
    ...previewPack.logic.functions
      .filter((fn) => !base.markup.functions.some((markupFn) => markupFn.name === fn.name))
      .map((fn) => ({
        name: fn.name,
        address: fn.address,
        endAddress: fn.endAddress,
        asset: fn.asset,
        ...(fn.description !== undefined ? { description: fn.description } : {}),
      })),
    ...programFunctions.filter(
      (fn) =>
        !base.markup.functions.some((markupFn) => markupFn.name === fn.name) &&
        !previewPack.logic.functions.some((logicFn) => logicFn.name === fn.name),
    ),
  ];

  const gameplaySummary = summarizeGameplay(gameplay);
  const entities = buildEntityViews(base, previewPack, gameplay);

  // Timeline: трассы Base Pack + демо-прогон Runtime + размеченные события/хуки.
  const traces: StudioTraceEntry[] = base.traces.map((trace) => {
    const script = trace.script ?? [];
    const { segments, totalFrames } = buildSegments(script);
    return {
      id: trace.id,
      kind: trace.kind,
      ...(trace.description !== undefined ? { description: trace.description } : {}),
      ...(trace.steps !== undefined ? { steps: trace.steps } : {}),
      totalFrames,
      hash: trace.hash,
      ...(trace.game !== undefined ? { game: trace.game } : {}),
      segments,
    };
  });
  const runtimeTimeline = buildRuntimeTimeline(game, previewPack, gameplay, gameModel, levelAssets, warnings);
  const timeline: StudioTimeline = {
    traces,
    runtime: runtimeTimeline,
    events: base.markup.events.map((event) => ({
      id: event.id,
      name: event.name,
      kind: event.kind,
      ...(event.targetId !== undefined ? { targetId: event.targetId } : {}),
      ...(event.address !== undefined ? { address: event.address } : {}),
      ...(event.description !== undefined ? { description: event.description } : {}),
    })),
    hooks: base.markup.hooks.map((hook) => ({
      id: hook.id,
      name: hook.name,
      point: hook.point,
      kind: hook.kind,
      ...(hook.targetId !== undefined ? { targetId: hook.targetId } : {}),
      ...(hook.eventId !== undefined ? { eventId: hook.eventId } : {}),
      ...(hook.signature !== undefined ? { signature: hook.signature } : {}),
      ...(hook.description !== undefined ? { description: hook.description } : {}),
    })),
  };

  // Конфликты проекта (без пересоздания проекта — проверяем привязку к базе).
  let conflicts: StudioConflicts;
  if (project) {
    try {
      const plan = resolveProjectPlan(project);
      conflicts = {
        ...buildConflictView(plan),
        ok: plan.ok && projectCompatibility?.compatible === true,
        hasProject: true,
        projectId: project.id,
        onConflict: project.conflictPolicy.onConflict,
        baseCompatible: projectCompatibility?.compatible === true,
        baseErrors: [...(projectCompatibility?.errors ?? [])],
        layers: project.layers.map((layer) => ({
          id: layer.id,
          kind: layer.kind,
          version: layer.version,
          order: layer.order,
          changes: layer.changes.length,
          enabled: layer.enabled,
        })),
      };
    } catch (error) {
      warnings.push(
        `project conflict analysis failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      conflicts = {
        hasProject: true,
        projectId: project.id,
        onConflict: project.conflictPolicy.onConflict,
        ok: false,
        baseCompatible: projectCompatibility?.compatible === true,
        baseErrors: [...(projectCompatibility?.errors ?? [])],
        layers: project.layers.map((layer) => ({
          id: layer.id,
          kind: layer.kind,
          version: layer.version,
          order: layer.order,
          changes: layer.changes.length,
          enabled: layer.enabled,
        })),
        conflicts: [],
        unresolved: [],
        skipped: [],
      };
    }
  } else {
    conflicts = {
      hasProject: false,
      projectId: null,
      onConflict: "error",
      ok: true,
      baseCompatible: true,
      baseErrors: [],
      layers: [],
      conflicts: [],
      unresolved: [],
      skipped: [],
    };
  }

  const frameFiles = await walkPngFiles(gameDirAbs);
  const regressions = await buildRegressions({
    base,
    project,
    projectError,
    projectCompatible: projectCompatibility?.compatible === true,
    projectCompatibilityErrors: projectCompatibility?.errors ?? [],
    planOk: conflicts.ok,
    unresolvedCount: conflicts.unresolved.length,
    previewPack,
    previewAssets,
    previewWarnings,
    webBuild,
    manifest,
  });

  const snapshot: StudioWorkspaceSnapshot = {
    schemaVersion: STUDIO_SNAPSHOT_SCHEMA_VERSION,
    game,
    ...(base.title !== undefined ? { title: base.title } : previewPack.title !== undefined ? { title: previewPack.title } : {}),
    revision,
    baseContentHash: base.contentHash,
    projectContentHash: project?.contentHash ?? null,
    baseDirRel,
    tree: {
      scenes,
      assets,
      data: {
        palettes,
        fonts,
        texts,
        sprites,
        levels,
        sound,
        gameplay: gameplaySummary,
        logic,
      },
    },
    entities,
    logic: buildLogicItem(base, previewPack, gameModel),
    timeline,
    conflicts,
    regressions,
    quality: {
      grade: base.quality.grade,
      ...(base.quality.score !== undefined ? { score: base.quality.score } : {}),
      checks: base.quality.checks.map((check) => ({
        id: check.id,
        name: check.name,
        status: check.status,
        ...(check.detail !== undefined ? { detail: check.detail } : {}),
      })),
      gaps: [...base.quality.gaps],
      notes: [...base.quality.notes],
    },
    preview: {
      web: webBuild,
      paletteUrls: Object.fromEntries(palettes.map((palette) => [palette.id, palette.previewUrl])),
      levelUrls: Object.fromEntries(levels.map((level) => [level.id, level.previewUrl])),
      frameFiles,
      hotReload: {
        pollUrl: `/studio/${encodeURIComponent(game)}/api/revision`,
        stateUrl: `/studio/${encodeURIComponent(game)}/api/state`,
        editUrl: `/studio/${encodeURIComponent(game)}/api/edit`,
        intervalMs: 1000,
      },
    },
    warnings: [...new Set(warnings)],
    assetsData: {
      projectLoaded: project !== null,
      ...(project ? { projectId: project.id } : {}),
      webBuildPresent: webBuild.present,
    },
  };

  return {
    game,
    base,
    project,
    projectError,
    baseAssets,
    previewPack,
    previewAssets,
    snapshot,
  };
}

export interface StudioRevisionInfo {
  game: string;
  revision: string;
  baseContentHash: string;
  projectContentHash: string | null;
  projectInvalid: boolean;
  webBuildPresent: boolean;
}

/** Лёгкий расчёт revision для hot reload (без построения полного снимка/рендера). */
export async function readStudioRevision(
  extractedRoot: string,
  game: string,
): Promise<StudioRevisionInfo> {
  const gameDirAbs = await resolveStudioGameDir(extractedRoot, game);
  const basePath = path.join(gameDirAbs, "remake", "base", "base.json");
  const baseText = await readOptionalText(basePath);
  let baseContentHash: string;
  if (baseText) {
    let base: BasePack;
    try {
      base = parseBasePack(JSON.parse(baseText));
    } catch (error) {
      throw new StudioWorkspaceError(
        422,
        `Base Pack is invalid: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    baseContentHash = base.contentHash;
  } else {
    const packText = await readOptionalText(path.join(gameDirAbs, "remake", "pack.json"));
    if (!packText) {
      throw new StudioWorkspaceError(
        404,
        `Base Pack not found for '${game}' (expected remake/base/base.json or remake/pack.json)`,
      );
    }
    try {
      const pack = parseRemakePack(JSON.parse(packText));
      baseContentHash = buildBasePackFromRemakePack(pack).contentHash;
    } catch (error) {
      throw new StudioWorkspaceError(
        422,
        `Base Pack / Remake Pack is invalid: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  let projectContentHash: string | null = null;
  let projectInvalid = false;
  const projectText = await readOptionalText(path.join(gameDirAbs, "remake", "project.json"));
  if (projectText) {
    try {
      const parsed = parseProjectJson(projectText);
      projectContentHash = parsed.contentHash;
    } catch {
      projectInvalid = true;
    }
  }

  const webBuildPath = path.join(gameDirAbs, "remake", "web", "build.json");
  const webIndexPath = path.join(gameDirAbs, "remake", "web", "index.html");
  const webBuildRaw = safeJsonParse(await readOptionalText(webBuildPath));
  const webStats = await fs.stat(webIndexPath).catch(() => null);
  const packSha256 =
    webBuildRaw &&
    typeof webBuildRaw === "object" &&
    !Array.isArray(webBuildRaw) &&
    typeof (webBuildRaw as Record<string, unknown>).packSha256 === "string"
      ? ((webBuildRaw as Record<string, unknown>).packSha256 as string)
      : null;
  const present = webStats?.isFile() === true;
  const revision = revisionValue({
    baseContentHash,
    projectContentHash,
    projectInvalid,
    web: {
      present,
      packSha256,
      mtimeMs: webStats?.mtimeMs ?? null,
      size: webStats?.size ?? null,
    },
  });
  return {
    game,
    revision,
    baseContentHash,
    projectContentHash,
    projectInvalid,
    webBuildPresent: present,
  };
}

/** Сохраняет Project в extracted/<game>/remake/project.json с проверками пути/symlink. */
export async function saveStudioProject(
  extractedRoot: string,
  game: string,
  project: Project,
): Promise<string> {
  const validated = parseProject(project);
  const gameDirAbs = await resolveStudioGameDir(extractedRoot, game);
  const remakeDirAbs = path.join(gameDirAbs, "remake");
  await fs.mkdir(remakeDirAbs, { recursive: true });
  const realRemakeDir = await fs.realpath(remakeDirAbs);
  if (realRemakeDir !== gameDirAbs && !isInside(gameDirAbs, realRemakeDir)) {
    throw new StudioWorkspaceError(403, "remake directory escapes game directory via symlink");
  }
  const target = path.join(realRemakeDir, "project.json");
  try {
    const realTarget = await fs.realpath(target);
    if (!isInside(realRemakeDir, realTarget)) {
      throw new StudioWorkspaceError(403, "project.json escapes game directory via symlink");
    }
  } catch (error) {
    if (error instanceof StudioWorkspaceError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") throw error;
  }
  const serialized = `${JSON.stringify(validated, null, 2)}\n`;
  const tempPath = `${target}.tmp-${process.pid}-${Date.now()}`;
  await fs.writeFile(tempPath, serialized, "utf-8");
  await fs.rename(tempPath, target);
  return target;
}

/** Рендерит PNG предпросмотра уровня из текущего previewPack/previewAssets. */
export async function renderStudioLevelPreviewPng(
  workspace: StudioWorkspace,
  levelId: string,
  timeMs = 0,
): Promise<Buffer> {
  const entry = workspace.previewPack.levels.find((level) => level.id === levelId);
  if (!entry) throw new StudioWorkspaceError(404, `Level '${levelId}' not found`);
  const buffer = workspace.previewAssets.get(entry.asset);
  if (!buffer) throw new StudioWorkspaceError(404, `Level asset '${entry.asset}' not found`);
  let level: LevelAsset;
  try {
    level = parseLevel(JSON.parse(buffer.toString("utf-8")));
  } catch (error) {
    throw new StudioWorkspaceError(
      422,
      `Level asset '${entry.asset}' is invalid: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const width = Math.max(1, Math.min(1024, level.widthTiles * level.tileWidth));
  const height = Math.max(1, Math.min(1024, level.heightTiles * level.tileHeight));
  try {
    const frame = renderLevelFrame(level, {
      viewport: { width, height },
      timeMs,
    });
    return encodePngRgba(frame.width, frame.height, frame.data);
  } catch (error) {
    throw new StudioWorkspaceError(
      422,
      `Level preview failed for '${levelId}': ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** Рендерит PNG-превью строки texts[] шрифтом игры (для редактора текстов). */
export async function renderStudioTextPreviewPng(
  workspace: StudioWorkspace,
  textId: string,
): Promise<Buffer> {
  const entry = (workspace.previewPack.texts ?? []).find((item) => item.id === textId);
  if (!entry) throw new StudioWorkspaceError(404, `Text '${textId}' not found`);
  const overlay = workspace.previewPack.scenes
    .flatMap((scene) => scene.texts ?? [])
    .find((candidate) => candidate.textId === textId);
  const requestedFontId = overlay?.fontId;
  const fontEntry =
    (requestedFontId !== undefined
      ? (workspace.previewPack.fonts ?? []).find((font) => font.id === requestedFontId)
      : undefined) ?? (workspace.previewPack.fonts ?? [])[0];
  if (!fontEntry) throw new StudioWorkspaceError(404, `Font for text '${textId}' not found`);
  const buffer = workspace.previewAssets.get(fontEntry.asset);
  if (!buffer) {
    throw new StudioWorkspaceError(404, `Font asset '${fontEntry.asset}' not found`);
  }
  let fontAsset;
  try {
    fontAsset = parseRemakeFontAssetJson(buffer.toString("utf-8"));
  } catch (error) {
    throw new StudioWorkspaceError(
      422,
      `Font asset '${fontEntry.asset}' is invalid: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  try {
    // Ограничиваем размер PNG-превью: длинный текст обрезается и переносится по ширине.
    const previewText = entry.text.length > 256 ? `${entry.text.slice(0, 255)}…` : entry.text;
    const rendered = rasterizeRemakeText(fontAsset, previewText, {
      background: overlay?.clear?.color ?? "#000000",
      padding: 4,
      wrapWidth: 512,
      ...(overlay?.uppercase ? { uppercase: true } : {}),
    });
    return encodePngRgba(rendered.width, rendered.height, rendered.data);
  } catch (error) {
    throw new StudioWorkspaceError(
      422,
      `Text preview failed for '${textId}': ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** Рендерит PNG-полосу свотчей палитры (для редактора палитр). */
export async function renderStudioPalettePreviewPng(
  workspace: StudioWorkspace,
  paletteId: string,
): Promise<Buffer> {
  const palette = workspace.previewPack.palettes.find((entry) => entry.id === paletteId);
  if (!palette) throw new StudioWorkspaceError(404, `Palette '${paletteId}' not found`);
  const swatch = 16;
  const maxLine = palette.lines.reduce((max, line) => Math.max(max, line.length), 0);
  const width = Math.max(1, maxLine * swatch);
  const height = Math.max(1, palette.lines.length * swatch);
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const dst = (y * width + x) * 4;
      const line = palette.lines[Math.floor(y / swatch)];
      const color = line?.[Math.floor(x / swatch)];
      if (!color) {
        data[dst + 3] = 255;
        continue;
      }
      const red = Number.parseInt(color.slice(1, 3), 16);
      const green = Number.parseInt(color.slice(3, 5), 16);
      const blue = Number.parseInt(color.slice(5, 7), 16);
      data[dst] = Number.isFinite(red) ? red : 0;
      data[dst + 1] = Number.isFinite(green) ? green : 0;
      data[dst + 2] = Number.isFinite(blue) ? blue : 0;
      data[dst + 3] = 255;
    }
  }
  return encodePngRgba(width, height, data);
}

export { formatGameEvent };
