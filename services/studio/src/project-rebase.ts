// Этап 13.5: перебазирование Project на новую версию Base Pack.
// Проект хранит только contentHash старой базы, поэтому для перепривязки целей
// (function/open/asset) и проверки патчей передаётся previousBase и каталог
// ассетов новой базы. Патчи переприменяются к открытой логике новой базы
// (unified diff с поиском сдвинутых хунков), несовместимости собираются в отчёт
// и не теряются молча.

import * as fs from "fs";
import * as path from "path";
import {
  parseBasePack,
  type BasePack,
  type BasePackAsset,
} from "@ai-gen-reverser/contracts/base-pack.js";
import {
  resolveProjectPlan,
  parseProject,
  parseProjectJson,
  sealProject,
  sortProjectLayers,
  type Project,
  type ProjectAssetChange,
  type ProjectBindingChange,
  type ProjectChange,
  type ProjectDataChange,
  type ProjectHookChange,
  type ProjectLayer,
  type ProjectLayerKind,
  type ProjectNewChange,
  type ProjectOverrideChange,
  type ProjectPatchChange,
} from "@ai-gen-reverser/contracts/project.js";
import {
  patchExportsFunction,
  ProjectPatchError,
  rebasePatchToSource,
  resolvePatchTarget,
  type PatchTarget,
} from "@ai-gen-reverser/contracts/project-patches.js";
import {
  checkFunctionContractCompatibility,
  inferFunctionContractFromSource,
  matchFunctionTarget,
  normalizeFunctionContract,
  type FunctionContract,
} from "@ai-gen-reverser/contracts/function-contracts.js";

export type ProjectRebaseConflictCode =
  | "missing-target"
  | "patch-conflict"
  | "invalid-patch"
  | "contract-mismatch"
  | "layer-conflict";

export interface ProjectRebaseConflict {
  layerId: string;
  layerKind: ProjectLayerKind;
  changeId?: string;
  targetId?: string;
  code: ProjectRebaseConflictCode;
  message: string;
}

export interface ProjectRebaseRemap {
  layerId: string;
  layerKind: ProjectLayerKind;
  changeId: string;
  from: string;
  to: string;
  reason: string;
}

export interface ProjectRebasePatchOutcome {
  layerId: string;
  changeId: string;
  targetId: string;
  status: "reapplied" | "applied" | "skipped" | "conflict";
  target?: string;
  message?: string;
}

export interface ProjectRebaseReport {
  fromBaseHash: string;
  toBaseHash: string;
  game: string;
  unchanged: boolean;
  ok: boolean;
  layers: number;
  changes: number;
  remappedTargets: ProjectRebaseRemap[];
  patches: ProjectRebasePatchOutcome[];
  conflicts: ProjectRebaseConflict[];
  warnings: string[];
}

export interface RebaseProjectOptions {
  /** Предыдущая Base Pack (нужна для переноса целей при смене ID/имени/адреса). */
  previousBase?: BasePack;
  /** Каталог ассетов новой Base Pack (remake/base) для проверки/переприменения патчей. */
  newBaseDirAbs?: string;
  /**
   * Поведение при конфликтах: "error" (по умолчанию) — ProjectRebaseError,
   * "keep" — вернуть проект с новой привязкой к базе и конфликтами в отчёте/предупреждениях.
   */
  onConflict?: "error" | "keep";
}

export interface ProjectRebaseResult {
  project: Project;
  report: ProjectRebaseReport;
}

export class ProjectRebaseError extends Error {
  readonly report?: ProjectRebaseReport;

  constructor(message: string, report?: ProjectRebaseReport) {
    super(message);
    this.name = "ProjectRebaseError";
    this.report = report;
  }
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function isInsideDir(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative.length > 0 && !relative.startsWith("..") && !path.isAbsolute(relative);
}

function isSafeAssetPath(assetPath: string): boolean {
  if (assetPath.length === 0 || assetPath.includes("\\") || assetPath.includes("\0")) return false;
  if (assetPath.startsWith("/")) return false;
  return assetPath
    .split("/")
    .every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

const MAX_TEXT_ASSET_BYTES = 8 * 1024 * 1024;

/** Чтение текстовых ассетов новой Base Pack с защитой от traversal/symlink. */
class BaseAssetTextReader {
  private readonly rootAbs: string | undefined;
  private readonly realRoot: string | null;

  constructor(rootAbs: string | undefined) {
    this.rootAbs = rootAbs !== undefined ? path.resolve(rootAbs) : undefined;
    this.realRoot =
      this.rootAbs !== undefined && fs.existsSync(this.rootAbs) ? fs.realpathSync.native(this.rootAbs) : null;
  }

  get directoryUsable(): boolean {
    return this.rootAbs !== undefined && this.realRoot !== null;
  }

  read(assetPath: string): string | undefined {
    if (this.rootAbs === undefined || this.realRoot === null) return undefined;
    if (!isSafeAssetPath(assetPath)) return undefined;
    const abs = path.resolve(this.rootAbs, ...assetPath.split("/"));
    if (!isInsideDir(this.rootAbs, abs)) return undefined;
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return undefined;
    if (fs.statSync(abs).size > MAX_TEXT_ASSET_BYTES) return undefined;
    const real = fs.realpathSync.native(abs);
    if (!isInsideDir(this.realRoot, real)) return undefined;
    return fs.readFileSync(real, "utf-8");
  }
}

interface TargetResolution {
  target: PatchTarget;
  remap?: { from: string; to: string; reason: string };
}

function targetAddress(target: PatchTarget): string | undefined {
  return target.kind === "function" ? target.address : undefined;
}

function targetFunctionName(target: PatchTarget): string | undefined {
  return target.kind === "function" ? target.functionName : undefined;
}

function resolveTargetForRebase(
  newBase: BasePack,
  oldBase: BasePack | undefined,
  targetId: string,
  hint: { name?: string; address?: string } = {},
): TargetResolution | undefined {
  const direct = resolvePatchTarget(newBase, targetId, hint);
  if (direct !== undefined) return { target: direct };
  if (oldBase === undefined) return undefined;
  const oldTarget = resolvePatchTarget(oldBase, targetId, hint);
  if (oldTarget === undefined) return undefined;

  if (oldTarget.kind === "function") {
    const name = oldTarget.functionName;
    const oldAddress = oldTarget.address;
    const byAddress = (candidate: { address?: string }): boolean =>
      oldAddress !== undefined && candidate.address !== undefined && matchFunctionTarget(candidate, oldAddress);
    const markup =
      newBase.markup.functions.find((fn) => fn.name === name || fn.key === name) ??
      newBase.markup.functions.find(byAddress);
    const open =
      newBase.openLogic.functions.find((fn) => fn.name === name || fn.id === oldTarget.openLogicId) ??
      newBase.openLogic.functions.find(byAddress);
    const logicFn =
      newBase.remake.logic.functions.find((fn) => fn.name === name) ??
      newBase.remake.logic.functions.find(byAddress);
    let candidateId: string | undefined;
    if (targetId.startsWith("open:") && open !== undefined) candidateId = open.id;
    else if (markup !== undefined) candidateId = markup.id;
    else if (open !== undefined) candidateId = open.id;
    else if (logicFn !== undefined) candidateId = `function:${logicFn.address}`;
    if (candidateId !== undefined) {
      const resolved = resolvePatchTarget(newBase, candidateId);
      if (resolved !== undefined) {
        const newName = targetFunctionName(resolved);
        const newAddress = targetAddress(resolved);
        const reason =
          newName !== name
            ? "name"
            : newAddress !== undefined && oldAddress !== undefined && newAddress !== oldAddress
              ? "address"
              : "identity";
        return {
          target: resolved,
          ...(candidateId !== targetId
            ? { remap: { from: targetId, to: candidateId, reason } }
            : {}),
        };
      }
    }
    return undefined;
  }

  const oldAsset = oldBase.assets.find((asset) => asset.id === oldTarget.assetId);
  const newAsset =
    newBase.assets.find((asset) => asset.id === targetId) ??
    newBase.assets.find((asset) => asset.path === (oldAsset?.path ?? oldTarget.assetPath));
  if (newAsset === undefined) return undefined;
  const resolved = resolvePatchTarget(newBase, newAsset.id);
  if (resolved === undefined) return undefined;
  return {
    target: resolved,
    ...(newAsset.id !== targetId
      ? { remap: { from: targetId, to: newAsset.id, reason: "path" } }
      : {}),
  };
}

function resolveAssetTargetForRebase(
  newBase: BasePack,
  oldBase: BasePack | undefined,
  targetId: string,
): { asset: BasePackAsset; remap?: { from: string; to: string; reason: string } } | undefined {
  const direct = newBase.assets.find((asset) => asset.id === targetId);
  if (direct !== undefined) return { asset: direct };
  if (oldBase === undefined) return undefined;
  const oldAsset = oldBase.assets.find((asset) => asset.id === targetId);
  if (oldAsset === undefined) return undefined;
  const byPath = newBase.assets.find((asset) => asset.path === oldAsset.path);
  if (byPath !== undefined) {
    return { asset: byPath, remap: { from: targetId, to: byPath.id, reason: "path" } };
  }
  return undefined;
}

function findGameplayAssetPath(base: BasePack): string | undefined {
  const declared = base.remake.logic.gameplay;
  if (declared !== undefined) return declared;
  const asset = base.assets.find(
    (entry) => entry.kind === "gameplay" || entry.path.endsWith("/gameplay.json"),
  );
  if (asset !== undefined) return asset.path;
  const remakeAsset = base.remake.assets.find(
    (entry) => entry.kind === "gameplay" || entry.path.endsWith("/gameplay.json"),
  );
  return remakeAsset?.path;
}

function readGameplayDoc(
  base: BasePack,
  reader: BaseAssetTextReader,
  cache: Map<string, Record<string, unknown> | null>,
): Record<string, unknown> | undefined {
  const gameplayPath = findGameplayAssetPath(base);
  if (gameplayPath === undefined) return undefined;
  if (cache.has(gameplayPath)) return cache.get(gameplayPath) ?? undefined;
  const text = reader.read(gameplayPath);
  if (text === undefined) {
    cache.set(gameplayPath, null);
    return undefined;
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    const doc =
      parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    cache.set(gameplayPath, doc);
    return doc ?? undefined;
  } catch {
    cache.set(gameplayPath, null);
    return undefined;
  }
}

function gameplayHasEntity(doc: Record<string, unknown> | undefined, key: string): boolean | undefined {
  if (doc === undefined) return undefined;
  const entities = doc.entities;
  if (entities === null || typeof entities !== "object" || Array.isArray(entities)) return undefined;
  return Object.hasOwn(entities, key);
}

function gameplayHasDataTarget(doc: Record<string, unknown> | undefined, value: string): boolean | undefined {
  if (doc === undefined) return undefined;
  if (Array.isArray(doc.tables)) {
    const found = doc.tables.some(
      (table) =>
        table !== null &&
        typeof table === "object" &&
        ((table as Record<string, unknown>).id === value ||
          (table as Record<string, unknown>).name === value ||
          (table as Record<string, unknown>).key === value),
    );
    if (found) return true;
  }
  return Object.hasOwn(doc, value);
}

function resolveDataTargetForRebase(
  newBase: BasePack,
  oldBase: BasePack | undefined,
  targetId: string,
  reader: BaseAssetTextReader,
  gameplayCache: Map<string, Record<string, unknown> | null>,
): { resolvedId: string; remap?: { from: string; to: string; reason: string } } | undefined {
  const directAsset = newBase.assets.find((asset) => asset.id === targetId);
  if (directAsset !== undefined) return { resolvedId: targetId };
  if (oldBase !== undefined) {
    const oldAsset = oldBase.assets.find((asset) => asset.id === targetId);
    if (oldAsset !== undefined) {
      const byPath = newBase.assets.find((asset) => asset.path === oldAsset.path);
      if (byPath !== undefined) {
        return {
          resolvedId: byPath.id,
          ...(byPath.id !== targetId
            ? { remap: { from: targetId, to: byPath.id, reason: "path" } }
            : {}),
        };
      }
    }
  }

  const separator = targetId.indexOf(":");
  const kind = separator >= 0 ? targetId.slice(0, separator) : "";
  const value = separator >= 0 ? targetId.slice(separator + 1) : targetId;
  const pack = newBase.remake;
  const existsInList = (items: ReadonlyArray<{ id: string }>): boolean =>
    items.some((item) => item.id === value);

  switch (kind) {
    case "scene":
      return existsInList(pack.scenes) ? { resolvedId: targetId } : undefined;
    case "level":
      return existsInList(pack.levels) ? { resolvedId: targetId } : undefined;
    case "sprite":
      return existsInList(pack.sprites) ? { resolvedId: targetId } : undefined;
    case "palette":
      return existsInList(pack.palettes) ? { resolvedId: targetId } : undefined;
    case "text":
      return (pack.texts ?? []).some((text) => text.id === value)
        ? { resolvedId: targetId }
        : undefined;
    case "font":
      return (pack.fonts ?? []).some((font) => font.id === value)
        ? { resolvedId: targetId }
        : undefined;
    case "tileset":
      return existsInList(pack.tilesets) ? { resolvedId: targetId } : undefined;
    case "track":
      return existsInList(pack.audio.tracks) ? { resolvedId: targetId } : undefined;
    case "sfx":
      return existsInList(pack.audio.sfx) ? { resolvedId: targetId } : undefined;
    case "patch":
      return existsInList(pack.audio.patches) ? { resolvedId: targetId } : undefined;
    case "function":
    case "open": {
      const resolved = resolveTargetForRebase(newBase, oldBase, targetId);
      if (resolved === undefined) return undefined;
      return resolved.remap !== undefined
        ? { resolvedId: resolved.remap.to, remap: resolved.remap }
        : { resolvedId: targetId };
    }
    case "entity": {
      const declared = newBase.markup.entities.find(
        (entity) => entity.id === targetId || entity.id === `entity:${value}`,
      );
      const entityKey = declared?.gameplayType ?? declared?.name ?? value;
      const gameplayPath = findGameplayAssetPath(newBase);
      if (gameplayPath === undefined) {
        // Разметка без gameplay-ассета: Builder не сможет разрешить entity.
        return undefined;
      }
      const doc = readGameplayDoc(newBase, reader, gameplayCache);
      const found = gameplayHasEntity(doc, entityKey) ?? gameplayHasEntity(doc, value);
      if (found === true) return { resolvedId: targetId };
      if (found === undefined && !reader.directoryUsable) return { resolvedId: targetId };
      return undefined;
    }
    case "data": {
      if (findGameplayAssetPath(newBase) === undefined) return undefined;
      const doc = readGameplayDoc(newBase, reader, gameplayCache);
      const found = gameplayHasDataTarget(doc, value);
      if (found === true) return { resolvedId: targetId };
      if (found === undefined && !reader.directoryUsable) return { resolvedId: targetId };
      return undefined;
    }
    default:
      return undefined;
  }
}

function validateBindingPayload(
  newBase: BasePack,
  payload: Extract<ProjectBindingChange, { op: "set" }>["binding"],
): string | undefined {
  const pack = newBase.remake;
  const hasSprite = (id: string): boolean => id.startsWith("sprite:") && pack.sprites.some((s) => s.id === id.slice(7));
  const hasScene = (id: string): boolean => id.startsWith("scene:") && pack.scenes.some((s) => s.id === id.slice(6));
  const hasPalette = (id: string): boolean => id.startsWith("palette:") && pack.palettes.some((p) => p.id === id.slice(8));
  const hasTrack = (id: string): boolean => id.startsWith("track:") && pack.audio.tracks.some((t) => t.id === id.slice(6));
  const hasSfx = (id: string): boolean => id.startsWith("sfx:") && pack.audio.sfx.some((s) => s.id === id.slice(4));
  switch (payload.kind) {
    case "entity":
      if (!payload.targetId.startsWith("entity:")) return `entity target requires 'entity:<type|id>', got '${payload.targetId}'`;
      if (payload.sourceId === undefined || !hasSprite(payload.sourceId)) {
        return `unknown sprite source '${payload.sourceId ?? "(missing)"}'`;
      }
      return undefined;
    case "sprite":
      if (!hasSprite(payload.targetId)) return `unknown sprite target '${payload.targetId}'`;
      if (payload.sourceId === undefined || !hasSprite(payload.sourceId)) {
        return `unknown sprite source '${payload.sourceId ?? "(missing)"}'`;
      }
      return undefined;
    case "scene":
      if (!hasScene(payload.targetId)) return `unknown scene target '${payload.targetId}'`;
      if (payload.sourceId === undefined || !hasScene(payload.sourceId)) {
        return `unknown scene source '${payload.sourceId ?? "(missing)"}'`;
      }
      return undefined;
    case "palette":
      if (payload.targetId !== "palette:vdp" && !hasPalette(payload.targetId)) {
        return `unknown palette target '${payload.targetId}'`;
      }
      if (payload.sourceId === undefined || !hasPalette(payload.sourceId)) {
        return `unknown palette source '${payload.sourceId ?? "(missing)"}'`;
      }
      return undefined;
    case "sound": {
      const trackPair =
        payload.sourceId !== undefined && hasTrack(payload.targetId) && hasTrack(payload.sourceId);
      const sfxPair =
        payload.sourceId !== undefined && hasSfx(payload.targetId) && hasSfx(payload.sourceId);
      if (!trackPair && !sfxPair) {
        return `sound binding requires declared track:<id>→track:<id> or sfx:<id>→sfx:<id> ('${payload.targetId}' → '${payload.sourceId ?? "(missing)"}')`;
      }
      return undefined;
    }
    default:
      return undefined;
  }
}

function emptyReport(fromBaseHash: string, toBaseHash: string, game: string): ProjectRebaseReport {
  return {
    fromBaseHash,
    toBaseHash,
    game,
    unchanged: fromBaseHash === toBaseHash,
    ok: fromBaseHash === toBaseHash,
    layers: 0,
    changes: 0,
    remappedTargets: [],
    patches: [],
    conflicts: [],
    warnings: [],
  };
}

function parsePreviousBase(
  options: RebaseProjectOptions,
  project: Project,
  warnings: string[],
): BasePack | undefined {
  if (options.previousBase === undefined) return undefined;
  let parsed: BasePack;
  try {
    parsed = parseBasePack(options.previousBase);
  } catch (error) {
    warnings.push(
      `previousBase is invalid (${error instanceof Error ? error.message : String(error)}); target remapping uses the new base only`,
    );
    return undefined;
  }
  if (parsed.contentHash !== project.base.contentHash) {
    warnings.push(
      `previousBase contentHash ${parsed.contentHash} does not match project base ${project.base.contentHash}; target remapping uses the new base only`,
    );
    return undefined;
  }
  if (parsed.game !== project.game) {
    warnings.push(
      `previousBase belongs to game '${parsed.game}', expected '${project.game}'; target remapping uses the new base only`,
    );
    return undefined;
  }
  return parsed;
}

/**
 * Детальный результат перебазирования: проект всегда получает новую привязку к
 * Base Pack, конфликты остаются в слоях и перечислены в report.conflicts.
 */
export function rebaseProjectToBaseDetailed(
  projectInput: Project | string | unknown,
  newBaseInput: BasePack | unknown,
  options: RebaseProjectOptions = {},
): ProjectRebaseResult {
  const project = typeof projectInput === "string" ? parseProjectJson(projectInput) : parseProject(projectInput);
  const parsedBase = parseBasePack(newBaseInput);

  if (parsedBase.game !== project.game) {
    const report = emptyReport(project.base.contentHash, parsedBase.contentHash, parsedBase.game);
    throw new ProjectRebaseError(
      `Cannot rebase project '${project.id}' from game '${project.game}' onto base game '${parsedBase.game}'`,
      report,
    );
  }

  if (parsedBase.contentHash === project.base.contentHash) {
    const report = emptyReport(project.base.contentHash, parsedBase.contentHash, parsedBase.game);
    report.layers = project.layers.length;
    report.changes = project.layers.reduce((sum, layer) => sum + layer.changes.length, 0);
    return { project: cloneJson(project), report };
  }

  const warnings: string[] = [];
  const oldBase = parsePreviousBase(options, project, warnings);
  const reader = new BaseAssetTextReader(options.newBaseDirAbs);
  if (options.newBaseDirAbs !== undefined && !reader.directoryUsable) {
    warnings.push(`new base asset directory does not exist: ${options.newBaseDirAbs}`);
  }

  const conflicts: ProjectRebaseConflict[] = [];
  const remappedTargets: ProjectRebaseRemap[] = [];
  const patchOutcomes: ProjectRebasePatchOutcome[] = [];
  const layerOrder = project.layers.map((layer) => layer.id);
  const updatedChangesByLayer = new Map<string, ProjectChange[]>();
  const patchValidationSkippedWarned = new Set<string>();
  const sourceOverrides = new Map<string, string>();
  const assetPathOverrides = new Map<string, string>();
  const effectiveAssetPath = (assetPath: string): string =>
    assetPathOverrides.get(assetPath) ?? assetPath;
  const gameplayCache = new Map<string, Record<string, unknown> | null>();

  // Ассеты, создаваемые слоем new (включая override/hook, ссылающиеся на них).
  const newAssetPaths = new Set<string>();
  const newAssetSources = new Map<string, string>();
  for (const candidateLayer of project.layers) {
    if (!candidateLayer.enabled || candidateLayer.kind !== "new") continue;
    for (const rawChange of candidateLayer.changes) {
      const newChange = rawChange as ProjectNewChange;
      if (newChange.item.type !== "asset") continue;
      const assetPathValue = newChange.item.definition.path;
      const mediaType = newChange.item.definition.mediaType;
      const dataBase64 = newChange.item.definition.dataBase64;
      if (typeof assetPathValue !== "string") continue;
      newAssetPaths.add(assetPathValue);
      if (
        typeof dataBase64 === "string" &&
        typeof mediaType === "string" &&
        (mediaType.startsWith("text/") || assetPathValue.endsWith(".ts"))
      ) {
        try {
          newAssetSources.set(assetPathValue, Buffer.from(dataBase64, "base64").toString("utf-8"));
        } catch {
          // Некорректный base64 отловит финальная валидация/сборка.
        }
      }
    }
  }

  const readSource = (assetPathValue: string): string | undefined =>
    sourceOverrides.get(assetPathValue) ??
    newAssetSources.get(assetPathValue) ??
    reader.read(assetPathValue);

  const plan = resolveProjectPlan(project);
  const appliedKeys = new Set(plan.applied.map((entry) => `${entry.layerId}|${entry.changeId}`));

  const recordConflict = (
    layer: ProjectLayer,
    changeId: string | undefined,
    targetId: string | undefined,
    code: ProjectRebaseConflictCode,
    message: string,
  ): void => {
    conflicts.push({
      layerId: layer.id,
      layerKind: layer.kind,
      ...(changeId !== undefined ? { changeId } : {}),
      ...(targetId !== undefined ? { targetId } : {}),
      code,
      message,
    });
  };

  const recordRemap = (
    layer: ProjectLayer,
    changeId: string,
    remap: { from: string; to: string; reason: string },
  ): void => {
    remappedTargets.push({
      layerId: layer.id,
      layerKind: layer.kind,
      changeId,
      from: remap.from,
      to: remap.to,
      reason: remap.reason,
    });
  };

  const resolveAssetReference = (
    ref: string,
    allowNewAssets = false,
  ): { path: string; remap?: { from: string; to: string; reason: string } } | undefined => {
    const mapped = assetPathOverrides.get(ref);
    if (mapped !== undefined) {
      return mapped !== ref
        ? { path: mapped, remap: { from: ref, to: mapped, reason: "asset" } }
        : { path: ref };
    }
    if (parsedBase.assets.some((asset) => asset.path === ref)) return { path: ref };
    if (allowNewAssets && newAssetPaths.has(ref)) return { path: ref };
    if (oldBase !== undefined) {
      const oldAsset = oldBase.assets.find((asset) => asset.path === ref);
      if (oldAsset !== undefined) {
        const newAsset =
          parsedBase.assets.find((asset) => asset.id === oldAsset.id) ??
          parsedBase.assets.find((asset) => asset.path === oldAsset.path);
        if (newAsset !== undefined) {
          return newAsset.path !== ref
            ? { path: newAsset.path, remap: { from: ref, to: newAsset.path, reason: "asset" } }
            : { path: ref };
        }
      }
    }
    return undefined;
  };

  const sortedLayers = sortProjectLayers(project.layers);
  for (const layer of sortedLayers) {
    const nextChanges: ProjectChange[] = [];
    for (const rawChange of layer.changes) {
      const change = rawChange as ProjectChange;
      const active = layer.enabled && appliedKeys.has(`${layer.id}|${change.id}`);
      switch (layer.kind) {
        case "patches": {
          const patchChange = change as ProjectPatchChange;
          const resolved = resolveTargetForRebase(parsedBase, oldBase, patchChange.targetId, {
            ...(patchChange.name !== undefined ? { name: patchChange.name } : {}),
            ...(patchChange.address !== undefined ? { address: patchChange.address } : {}),
          });
          if (resolved === undefined) {
            if (active) {
              recordConflict(
                layer,
                patchChange.id,
                patchChange.targetId,
                "missing-target",
                `patch target '${patchChange.targetId}' is not present in the new base`,
              );
              patchOutcomes.push({
                layerId: layer.id,
                changeId: patchChange.id,
                targetId: patchChange.targetId,
                status: "conflict",
                message: "missing target",
              });
            }
            nextChanges.push(patchChange);
            continue;
          }
          if (resolved.remap !== undefined) recordRemap(layer, patchChange.id, resolved.remap);
          const newTargetId = resolved.remap?.to ?? patchChange.targetId;
          const target = resolved.target;
          const updated: ProjectPatchChange = {
            ...patchChange,
            targetId: newTargetId,
            ...(patchChange.name !== undefined && targetFunctionName(target) !== undefined
              ? { name: targetFunctionName(target)! }
              : {}),
            ...(patchChange.address !== undefined && targetAddress(target) !== undefined
              ? { address: targetAddress(target)! }
              : {}),
          };
          if (!active) {
            nextChanges.push(updated);
            continue;
          }
          if (!reader.directoryUsable) {
            if (!patchValidationSkippedWarned.has(layer.id)) {
              patchValidationSkippedWarned.add(layer.id);
              warnings.push(
                `patch layer '${layer.id}' was not re-applied during rebase: newBaseDirAbs is not provided or the directory is unavailable`,
              );
            }
            patchOutcomes.push({
              layerId: layer.id,
              changeId: updated.id,
              targetId: updated.targetId,
              status: "skipped",
              message: "source files of the new base are unavailable",
            });
            nextChanges.push(updated);
            continue;
          }
          const targetAssetPath = effectiveAssetPath(target.assetPath);
          const source = readSource(targetAssetPath);
          if (source === undefined) {
            const message = `patch target asset '${targetAssetPath}' is missing in the new base directory`;
            recordConflict(layer, updated.id, updated.targetId, "missing-target", message);
            patchOutcomes.push({
              layerId: layer.id,
              changeId: updated.id,
              targetId: updated.targetId,
              status: "conflict",
              message,
            });
            nextChanges.push(updated);
            continue;
          }
          let patched: string;
          let patchedText = updated.patch;
          let relocated = false;
          try {
            const rebasedPatch = rebasePatchToSource(source, updated);
            patched = rebasedPatch.text;
            patchedText = rebasedPatch.patch;
            relocated = rebasedPatch.relocated;
          } catch (error) {
            const message =
              error instanceof ProjectPatchError ? error.message : error instanceof Error ? error.message : String(error);
            recordConflict(layer, updated.id, updated.targetId, "patch-conflict", message);
            patchOutcomes.push({
              layerId: layer.id,
              changeId: updated.id,
              targetId: updated.targetId,
              status: "conflict",
              message,
            });
            nextChanges.push(updated);
            continue;
          }
          if (
            target.kind === "function" &&
            updated.format !== "text" &&
            !patchExportsFunction(patched, target.functionName)
          ) {
            const message = `patch result does not export function '${target.functionName}'`;
            recordConflict(layer, updated.id, updated.targetId, "invalid-patch", message);
            patchOutcomes.push({
              layerId: layer.id,
              changeId: updated.id,
              targetId: updated.targetId,
              status: "conflict",
              message,
            });
            nextChanges.push(updated);
            continue;
          }
          sourceOverrides.set(targetAssetPath, patched);
          patchOutcomes.push({
            layerId: layer.id,
            changeId: updated.id,
            targetId: updated.targetId,
            status: updated.format === "diff" ? "reapplied" : "applied",
            ...(relocated ? { message: "relocated hunks" } : {}),
          });
          nextChanges.push(patchedText === updated.patch ? updated : { ...updated, patch: patchedText });
          continue;
        }

        case "overrides": {
          const overrideChange = change as ProjectOverrideChange;
          if (overrideChange.op === "remove") {
            const resolved = resolveTargetForRebase(parsedBase, oldBase, overrideChange.targetId);
            if (resolved === undefined) {
              if (active) {
                warnings.push(
                  `overrides: remove '${overrideChange.targetId}' (layer '${layer.id}') has no target in the new base`,
                );
              }
              nextChanges.push(overrideChange);
              continue;
            }
            if (resolved.remap !== undefined) recordRemap(layer, overrideChange.id, resolved.remap);
            nextChanges.push({
              ...overrideChange,
              targetId: resolved.remap?.to ?? overrideChange.targetId,
            });
            continue;
          }
          const payload = overrideChange.override;
          const resolved = resolveTargetForRebase(parsedBase, oldBase, overrideChange.targetId, {
            ...(payload.name !== undefined ? { name: payload.name } : {}),
            ...(payload.address !== undefined ? { address: payload.address } : {}),
          });
          if (resolved === undefined) {
            if (active) {
              recordConflict(
                layer,
                overrideChange.id,
                overrideChange.targetId,
                "missing-target",
                `override target '${overrideChange.targetId}' is not present in the new base`,
              );
            }
            nextChanges.push(overrideChange);
            continue;
          }
          if (resolved.remap !== undefined) recordRemap(layer, overrideChange.id, resolved.remap);
          const target = resolved.target;
          const newTargetId = resolved.remap?.to ?? overrideChange.targetId;
          const newName = targetFunctionName(target);
          const newAddress = targetAddress(target);
          const updatedPayload = {
            ...payload,
            ...(payload.name !== undefined && newName !== undefined ? { name: newName } : {}),
            ...(payload.address !== undefined && newAddress !== undefined ? { address: newAddress } : {}),
          };
          let overrideAssetPath = payload.asset;
          if (payload.asset !== undefined) {
            const assetRef = resolveAssetReference(payload.asset);
            if (assetRef === undefined) {
              if (active) {
                recordConflict(
                  layer,
                  overrideChange.id,
                  newTargetId,
                  "missing-target",
                  `override '${overrideChange.id}' references unknown asset '${payload.asset}' in the new base`,
                );
              }
            } else {
              if (assetRef.remap !== undefined) recordRemap(layer, overrideChange.id, assetRef.remap);
              updatedPayload.asset = assetRef.path;
              overrideAssetPath = assetRef.path;
            }
          }
          const updatedOverride: ProjectOverrideChange = {
            ...overrideChange,
            targetId: newTargetId,
            override: updatedPayload,
          };
          if (active) {
            const markupFn = parsedBase.markup.functions.find(
              (fn) =>
                fn.id === newTargetId ||
                (newName !== undefined && fn.name === newName) ||
                matchFunctionTarget(fn, newTargetId),
            );
            let baseContractRaw: unknown = markupFn?.contract;
            const targetAssetPath = effectiveAssetPath(target.assetPath);
            const baseSource = readSource(targetAssetPath);
            if (baseContractRaw === undefined && baseSource !== undefined && newName !== undefined) {
              const inferred = inferFunctionContractFromSource(baseSource, newName, markupFn?.signature);
              if (inferred !== undefined) baseContractRaw = inferred;
            }
            const baseContract: FunctionContract | undefined =
              baseContractRaw !== undefined ? normalizeFunctionContract(baseContractRaw) : undefined;
            const overrideContract = normalizeFunctionContract(
              payload.contract ?? baseContractRaw ?? {},
            );
            const overrideSource =
              payload.code ??
              (overrideAssetPath !== undefined ? readSource(overrideAssetPath) : undefined);
            if (baseContract !== undefined) {
              const compatibility = checkFunctionContractCompatibility(baseContract, overrideContract, {
                functionName: newName,
                ...(overrideSource !== undefined ? { source: overrideSource } : {}),
                ...(payload.signature !== undefined ? { signature: payload.signature } : {}),
              });
              if (!compatibility.ok) {
                recordConflict(
                  layer,
                  overrideChange.id,
                  newTargetId,
                  "contract-mismatch",
                  compatibility.issues.join("; "),
                );
              }
              for (const warning of compatibility.warnings) {
                warnings.push(`overrides: ${overrideChange.id}: ${warning}`);
              }
            }
            if (payload.code !== undefined) {
              sourceOverrides.set(targetAssetPath, payload.code);
            } else if (overrideSource !== undefined) {
              sourceOverrides.set(targetAssetPath, overrideSource);
            }
          }
          nextChanges.push(updatedOverride);
          continue;
        }

        case "data": {
          const dataChange = change as ProjectDataChange;
          const resolved = resolveDataTargetForRebase(
            parsedBase,
            oldBase,
            dataChange.targetId,
            reader,
            gameplayCache,
          );
          if (resolved === undefined) {
            if (active) {
              recordConflict(
                layer,
                dataChange.id,
                dataChange.targetId,
                "missing-target",
                `data target '${dataChange.targetId}' is not present in the new base`,
              );
            }
            nextChanges.push(dataChange);
            continue;
          }
          if (resolved.remap !== undefined) recordRemap(layer, dataChange.id, resolved.remap);
          nextChanges.push({
            ...dataChange,
            targetId: resolved.resolvedId,
          } as ProjectDataChange);
          continue;
        }

        case "assets": {
          const assetChange = change as ProjectAssetChange;
          const resolved = resolveAssetTargetForRebase(parsedBase, oldBase, assetChange.targetId);
          if (resolved === undefined) {
            if (active) {
              recordConflict(
                layer,
                assetChange.id,
                assetChange.targetId,
                "missing-target",
                `asset target '${assetChange.targetId}' is not present in the new base`,
              );
            }
            nextChanges.push(assetChange);
            continue;
          }
          if (resolved.remap !== undefined) recordRemap(layer, assetChange.id, resolved.remap);
          const updated: ProjectAssetChange = {
            ...assetChange,
            targetId: resolved.remap?.to ?? assetChange.targetId,
          };
          const oldPath = resolved.asset.path;
          const newPath = updated.op === "replace" ? updated.asset.path ?? oldPath : oldPath;
          if (active && updated.op === "replace" && newPath !== oldPath) {
            assetPathOverrides.set(oldPath, newPath);
          }
          if (
            active &&
            updated.op === "replace" &&
            (resolved.asset.kind === "logic" || resolved.asset.mediaType.startsWith("text/"))
          ) {
            try {
              if (updated.asset.dataBase64 !== undefined) {
                sourceOverrides.set(
                  newPath,
                  Buffer.from(updated.asset.dataBase64, "base64").toString("utf-8"),
                );
              } else if (newPath !== oldPath) {
                const existingSource = reader.read(oldPath);
                if (existingSource !== undefined) sourceOverrides.set(newPath, existingSource);
              }
            } catch {
              // base64 валидируется схемой Project; сюда попадаем только при повреждении.
            }
          }
          nextChanges.push(updated);
          continue;
        }

        case "bindings": {
          const bindingChange = change as ProjectBindingChange;
          if (active && bindingChange.op === "set") {
            const issue = validateBindingPayload(parsedBase, bindingChange.binding);
            if (issue !== undefined) {
              recordConflict(
                layer,
                bindingChange.id,
                bindingChange.targetId,
                "missing-target",
                `binding '${bindingChange.targetId}': ${issue}`,
              );
            }
          }
          nextChanges.push(bindingChange);
          continue;
        }

        case "hooks": {
          const hookChange = change as ProjectHookChange;
          let updatedHook: ProjectHookChange = hookChange;
          if (active && hookChange.op === "set" && hookChange.hook.asset !== undefined) {
            const assetRef = resolveAssetReference(hookChange.hook.asset, true);
            if (assetRef === undefined) {
              recordConflict(
                layer,
                hookChange.id,
                hookChange.targetId,
                "missing-target",
                `hook '${hookChange.targetId}' references unknown asset '${hookChange.hook.asset}' in the new base`,
              );
            } else {
              if (assetRef.remap !== undefined) recordRemap(layer, hookChange.id, assetRef.remap);
              if (assetRef.path !== hookChange.hook.asset) {
                updatedHook = {
                  ...hookChange,
                  hook: { ...hookChange.hook, asset: assetRef.path },
                };
              }
            }
          }
          nextChanges.push(updatedHook);
          continue;
        }

        case "new":
        default:
          nextChanges.push(change);
          continue;
      }
    }
    updatedChangesByLayer.set(layer.id, nextChanges);
  }

  // Порядок слоёв в проекте сохраняется; меняются только цели/контент изменений.
  const updatedLayers: ProjectLayer[] = project.layers.map((layer) => {
    const changes = updatedChangesByLayer.get(layer.id);
    if (changes === undefined) return layer;
    return { ...layer, changes } as unknown as ProjectLayer;
  });

  // Явные разрешения конфликтов ссылаются на targetId: при переносе цели
  // обновляем и resolution, иначе проект станет невалидным после remap.
  const updatedResolutions: typeof project.conflictPolicy.resolutions = [];
  for (const resolution of project.conflictPolicy.resolutions) {
    const matches = remappedTargets.filter(
      (remap) =>
        remap.layerId === resolution.layerId &&
        remap.from === resolution.targetId &&
        (resolution.kind === undefined || resolution.kind === remap.layerKind),
    );
    const distinctTargets = [...new Set(matches.map((match) => match.to))];
    if (distinctTargets.length > 1) {
      const resolutionLayer = project.layers.find((layer) => layer.id === resolution.layerId);
      conflicts.push({
        layerId: resolution.layerId,
        layerKind: resolution.kind ?? resolutionLayer?.kind ?? "new",
        targetId: resolution.targetId,
        code: "layer-conflict",
        message: `conflict resolution '${resolution.id}' is ambiguous after target remapping (${distinctTargets.join(", ")}); resolution was dropped`,
      });
      continue;
    }
    const match = matches[0];
    if (match === undefined || match.to === resolution.targetId) {
      updatedResolutions.push(resolution);
      continue;
    }
    warnings.push(
      `conflict resolution '${resolution.id}' target '${resolution.targetId}' -> '${match.to}' (layer '${resolution.layerId}')`,
    );
    updatedResolutions.push({ ...resolution, targetId: match.to });
  }
  const updatedConflictPolicy = {
    ...project.conflictPolicy,
    resolutions: updatedResolutions,
  };
  const baseReference = {
    schemaVersion: parsedBase.schemaVersion,
    game: parsedBase.game,
    contentHash: parsedBase.contentHash,
    ...(parsedBase.title !== undefined ? { title: parsedBase.title } : {}),
  };
  const rebaseNotice = `Rebased from base ${project.base.contentHash} to ${parsedBase.contentHash}`;
  const candidate = sealProject({
    ...project,
    base: baseReference,
    layers: updatedLayers,
    conflictPolicy: updatedConflictPolicy,
    warnings: [...project.warnings, ...warnings, rebaseNotice],
  });

  // После remap цели могли слиться в один конфликт слоёв — пересчитываем план
  // и отражаем новые неразрешённые конфликты в отчёте.
  const originalConflictKeys = new Set(
    plan.conflicts.map((conflict) => `${conflict.kind}|${conflict.targetId}`),
  );
  const rebasedPlan = resolveProjectPlan(candidate);
  for (const unresolved of rebasedPlan.unresolved) {
    const key = `${unresolved.kind}|${unresolved.targetId}`;
    if (originalConflictKeys.has(key)) {
      warnings.push(
        `Pre-existing unresolved layer conflict '${unresolved.id}' remains after rebase (${unresolved.layerIds.join(" vs ")})`,
      );
      continue;
    }
    const layerId = unresolved.layerIds[0] ?? "unknown";
    conflicts.push({
      layerId,
      layerKind: unresolved.kind,
      ...(unresolved.changeIds[0] !== undefined ? { changeId: unresolved.changeIds[0] } : {}),
      targetId: unresolved.targetId,
      code: "layer-conflict",
      message: `unresolved layer conflict '${unresolved.id}' after target remapping (${unresolved.layerIds.join(" vs ")})`,
    });
  }
  for (const conflict of rebasedPlan.conflicts) {
    const key = `${conflict.kind}|${conflict.targetId}`;
    if (!originalConflictKeys.has(key) && conflict.resolution !== "unresolved") {
      warnings.push(
        `Rebase introduced layer conflict '${conflict.id}' resolved by ${conflict.resolution} (winner '${conflict.winnerLayerId ?? "none"}')`,
      );
    }
  }
  const conflictSummary =
    conflicts.length > 0
      ? `Rebase conflicts: ${conflicts.length} (${conflicts
          .map((conflict) => `${conflict.layerId}${conflict.changeId ? `/${conflict.changeId}` : ""}: ${conflict.code}`)
          .join("; ")})`
      : undefined;
  const reportWarnings = [...warnings, rebaseNotice, ...(conflictSummary !== undefined ? [conflictSummary] : [])];
  const rebased = sealProject({
    ...candidate,
    warnings: [...project.warnings, ...reportWarnings],
  });

  const report: ProjectRebaseReport = {
    fromBaseHash: project.base.contentHash,
    toBaseHash: parsedBase.contentHash,
    game: parsedBase.game,
    unchanged: false,
    ok: conflicts.length === 0,
    layers: updatedLayers.length,
    changes: updatedLayers.reduce((sum, layer) => sum + layer.changes.length, 0),
    remappedTargets,
    patches: patchOutcomes,
    conflicts,
    warnings: reportWarnings,
  };

  // Проверка сохранности порядка слоёв: map по исходному порядку не должен терять id.
  if (layerOrder.length !== updatedLayers.length) {
    throw new Error("Internal rebase error: layer list changed");
  }

  return { project: rebased, report };
}

/**
 * Перебазирует проект на новую версию Base Pack (та же игра).
 * По умолчанию бросает ProjectRebaseError при конфликтах; onConflict: "keep"
 * возвращает проект с новой привязкой и списком конфликтов в warnings.
 */
export function rebaseProjectToBase(
  projectInput: Project | string | unknown,
  newBase: BasePack | unknown,
  options: RebaseProjectOptions = {},
): Project {
  const result = rebaseProjectToBaseDetailed(projectInput, newBase, options);
  if (!result.report.ok && options.onConflict !== "keep") {
    const details = result.report.conflicts
      .map((conflict) => {
        const where = conflict.changeId !== undefined ? `${conflict.layerId}/${conflict.changeId}` : conflict.layerId;
        return `${where}: ${conflict.message}`;
      })
      .join("; ");
    throw new ProjectRebaseError(
      `Cannot rebase project '${result.project.id}' from base ${result.report.fromBaseHash} to ${result.report.toBaseHash}: ${details}`,
      result.report,
    );
  }
  return result.project;
}
