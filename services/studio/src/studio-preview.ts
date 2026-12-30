// Этап 13.4: живой предпросмотр Studio — проекция данных/ассетов Project поверх Base Pack.
// Это не финальная сборка (её делает Builder через assembleRemakePack): Studio применяет
// поддерживаемые редакторами слои (assets replace/remove, data set/patch/delete и patches
// открытой логики) к копии base.remake и байтам базовых ассетов, чтобы UI и hot reload
// видели правки без пересборки.

import * as crypto from "crypto";
import {
  parseBasePack,
  type BasePack,
} from "@ai-gen-reverser/contracts/base-pack.js";
import {
  isReservedProjectDataKey,
  sortProjectLayers,
  type Project,
  type ProjectAssetChange,
  type ProjectBindingChange,
  type ProjectDataChange,
  type ProjectLayer,
  type ProjectOverrideChange,
  type ProjectPatchChange,
} from "@ai-gen-reverser/contracts/project.js";
import {
  applyPatchToSource,
  patchExportsFunction,
  ProjectPatchError,
  resolvePatchTarget,
} from "@ai-gen-reverser/contracts/project-patches.js";
import {
  inferFunctionContractFromSource,
  normalizeFunctionContract,
} from "@ai-gen-reverser/contracts/function-contracts.js";
import {
  parseLevel,
  parseRemakePack,
  type RemakeBinding,
  type RemakePack,
} from "@ai-gen-reverser/contracts/remake-pack.js";
import type { LevelAsset } from "@ai-gen-reverser/contracts/remake-pack.js";

export interface StudioPreviewInput {
  base: BasePack;
  project?: Project | null;
  /** Байты базовых ассетов по относительным путям (assets/...). */
  baseAssets: ReadonlyMap<string, Buffer>;
}

export interface StudioPreviewResult {
  pack: RemakePack;
  /** Итоговые байты ассетов: база + замены/удаления слоёв assets. */
  assets: Map<string, Buffer>;
  warnings: string[];
}

export class StudioPreviewError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StudioPreviewError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function parseDataPath(dataPath: string): Array<string | number> {
  if (dataPath.includes("\\") || dataPath.includes("\0")) {
    throw new StudioPreviewError(`data path '${dataPath}' must not contain backslashes or NUL`);
  }
  if (dataPath.length === 0) return [];
  const normalized = dataPath.replace(/\[(\d+)\]/g, ".$1");
  const segments = normalized
    .split(".")
    .filter((segment) => segment.length > 0)
    .map((segment) => (/^\d+$/.test(segment) ? Number(segment) : segment));
  for (const segment of segments) {
    if (typeof segment === "string" && isReservedProjectDataKey(segment)) {
      throw new StudioPreviewError(`data path '${dataPath}' uses reserved segment '${segment}'`);
    }
  }
  return segments;
}

function formatDataPath(segments: Array<string | number>): string {
  if (segments.length === 0) return "(root)";
  return segments
    .map((segment, index) =>
      typeof segment === "number" ? `[${segment}]` : index === 0 ? segment : `.${segment}`,
    )
    .join("");
}

function deepMerge(current: unknown, patch: unknown): unknown {
  if (!isRecord(current) || !isRecord(patch)) return cloneJson(patch);
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(current)) {
    if (isReservedProjectDataKey(key)) throw new StudioPreviewError(`reserved data key '${key}'`);
    out[key] = value;
  }
  for (const [key, value] of Object.entries(patch)) {
    if (isReservedProjectDataKey(key)) throw new StudioPreviewError(`reserved data key '${key}'`);
    out[key] = Object.hasOwn(out, key) ? deepMerge(out[key], value) : cloneJson(value);
  }
  return out;
}

function getAtPath(root: unknown, segments: Array<string | number>): unknown {
  let current: unknown = root;
  for (const segment of segments) {
    if (current === null || typeof current !== "object") {
      throw new StudioPreviewError(`path '${formatDataPath(segments)}' does not exist`);
    }
    if (Array.isArray(current)) {
      if (typeof segment !== "number" || segment < 0 || segment >= current.length) {
        throw new StudioPreviewError(`path '${formatDataPath(segments)}' does not exist (array index)`);
      }
      current = current[segment];
    } else {
      if (!Object.hasOwn(current as Record<string, unknown>, String(segment))) {
        throw new StudioPreviewError(`path '${formatDataPath(segments)}' does not exist`);
      }
      current = (current as Record<string, unknown>)[String(segment)];
    }
  }
  return current;
}

function setAtPath(root: unknown, segments: Array<string | number>, value: unknown): unknown {
  if (segments.length === 0) return cloneJson(value);
  if (root === null || typeof root !== "object") {
    throw new StudioPreviewError(`cannot set '${formatDataPath(segments)}': parent is not an object/array`);
  }
  let current = root as Record<string | number, unknown> | unknown[];
  for (let index = 0; index < segments.length - 1; index++) {
    const segment = segments[index]!;
    if (typeof segment === "string" && isReservedProjectDataKey(segment)) {
      throw new StudioPreviewError(`data path uses reserved segment '${segment}'`);
    }
    const next = segments[index + 1]!;
    const container = current as Record<string | number, unknown>;
    const existing = Object.hasOwn(container, segment) ? container[segment] : undefined;
    let child = existing;
    if (child === null || typeof child !== "object") {
      child = typeof next === "number" ? [] : {};
      container[segment] = child;
    }
    current = child as Record<string | number, unknown> | unknown[];
  }
  const last = segments[segments.length - 1]!;
  if (typeof last === "string" && isReservedProjectDataKey(last)) {
    throw new StudioPreviewError(`data path uses reserved segment '${last}'`);
  }
  (current as Record<string | number, unknown>)[last] = cloneJson(value);
  return root;
}

function patchAtPath(root: unknown, segments: Array<string | number>, value: unknown): unknown {
  if (segments.length === 0) return deepMerge(root, value);
  if (root === null || typeof root !== "object") {
    throw new StudioPreviewError(`cannot patch '${formatDataPath(segments)}': parent is not an object/array`);
  }
  let parent: unknown = root;
  for (let index = 0; index < segments.length - 1; index++) {
    parent = getAtPath(parent, [segments[index]!]);
  }
  if (parent === null || typeof parent !== "object") {
    throw new StudioPreviewError(`cannot patch '${formatDataPath(segments)}': parent is not an object/array`);
  }
  const container = parent as Record<string | number, unknown>;
  const last = segments[segments.length - 1]!;
  if (typeof last === "string" && isReservedProjectDataKey(last)) {
    throw new StudioPreviewError(`data path uses reserved segment '${last}'`);
  }
  const hasExisting = Object.hasOwn(container, last);
  container[last] = hasExisting ? deepMerge(container[last], value) : cloneJson(value);
  return root;
}

function deleteAtPath(root: unknown, segments: Array<string | number>): unknown {
  if (segments.length === 0) {
    throw new StudioPreviewError("cannot delete target root");
  }
  let parent: unknown = root;
  for (let index = 0; index < segments.length - 1; index++) {
    parent = getAtPath(parent, [segments[index]!]);
  }
  if (parent === null || typeof parent !== "object") {
    throw new StudioPreviewError(`cannot delete '${formatDataPath(segments)}': parent is not an object/array`);
  }
  const container = parent as Record<string | number, unknown>;
  const last = segments[segments.length - 1]!;
  if (typeof last === "string" && isReservedProjectDataKey(last)) {
    throw new StudioPreviewError(`data path uses reserved segment '${last}'`);
  }
  if (Array.isArray(parent)) {
    if (typeof last !== "number" || last < 0 || last >= parent.length) {
      throw new StudioPreviewError(`cannot delete '${formatDataPath(segments)}': array index out of range`);
    }
    parent.splice(last, 1);
  } else {
    if (!Object.hasOwn(container, last)) {
      throw new StudioPreviewError(`cannot delete '${formatDataPath(segments)}': path does not exist`);
    }
    delete container[last];
  }
  return root;
}

function applyAssetChange(
  change: ProjectAssetChange,
  base: BasePack,
  assets: Map<string, Buffer>,
  warnings: string[],
  renamedAssets: Map<string, string>,
): void {
  const baseAsset = base.assets.find((asset) => asset.id === change.targetId);
  if (!baseAsset) {
    throw new StudioPreviewError(`Unknown asset target '${change.targetId}' (change '${change.id}')`);
  }
  if (change.op === "remove") {
    assets.delete(baseAsset.path);
    return;
  }
  const replacement = change.asset;
  const newPath = replacement.path ?? baseAsset.path;
  const dataBase64 = replacement.dataBase64;
  if (dataBase64 !== undefined && !/^[A-Za-z0-9+/]+={0,2}$/.test(dataBase64)) {
    throw new StudioPreviewError(`Asset replacement '${change.id}' has invalid base64 content`);
  }
  if (dataBase64 !== undefined) {
    if (newPath !== baseAsset.path) assets.delete(baseAsset.path);
    assets.set(newPath, Buffer.from(dataBase64, "base64"));
  } else if (newPath !== baseAsset.path) {
    const existing = assets.get(baseAsset.path);
    assets.delete(baseAsset.path);
    if (existing) assets.set(newPath, existing);
  }
  if (newPath !== baseAsset.path) {
    renamedAssets.set(baseAsset.path, newPath);
    warnings.push(`preview: asset rename '${baseAsset.path}' -> '${newPath}' is applied partially (preview only)`);
  }
}

function applyDataChange(
  change: ProjectDataChange,
  pack: RemakePack,
  assets: Map<string, Buffer>,
  warnings: string[],
): void {
  const separator = change.targetId.indexOf(":");
  const kind = separator >= 0 ? change.targetId.slice(0, separator) : "";
  const value = separator >= 0 ? change.targetId.slice(separator + 1) : change.targetId;
  const segments = change.path !== undefined ? parseDataPath(change.path) : [];

  const applyToRoot = (root: unknown, commit: (next: unknown) => void): void => {
    if (change.op === "set") {
      if (segments.length === 0) {
        commit(cloneJson(change.value));
        return;
      }
      if (root === null || root === undefined || typeof root !== "object") {
        const container: unknown = typeof segments[0] === "number" ? [] : {};
        commit(setAtPath(container, segments, change.value));
        return;
      }
      applyAtPath(root, segments, change.value, "set");
      commit(root);
      return;
    }
    if (change.op === "patch") {
      if (segments.length === 0) {
        commit(deepMerge(root, change.value));
        return;
      }
      if (root === null || root === undefined || typeof root !== "object") {
        const container: unknown = typeof segments[0] === "number" ? [] : {};
        commit(patchAtPath(container, segments, change.value));
        return;
      }
      applyAtPath(root, segments, change.value, "patch");
      commit(root);
      return;
    }
    if (segments.length === 0) {
      throw new StudioPreviewError(`Data delete for '${change.targetId}' requires a path`);
    }
    commit(deleteAtPath(root, segments));
  };

  const applyAtPath = (
    root: unknown,
    path: Array<string | number>,
    changeValue: unknown,
    op: "set" | "patch",
  ): void => {
    if (op === "set") setAtPath(root, path, changeValue);
    else patchAtPath(root, path, changeValue);
  };

  switch (kind) {
    case "palette": {
      const index = pack.palettes.findIndex((item) => item.id === value);
      if (index < 0) throw new StudioPreviewError(`Unknown palette target '${change.targetId}'`);
      applyToRoot(pack.palettes[index], (next) => {
        pack.palettes[index] = next as RemakePack["palettes"][number];
      });
      return;
    }
    case "text": {
      // Этап 16.2: текст таблицы texts (targetId text:<id>).
      const list = pack.texts;
      const index = list ? list.findIndex((item) => item.id === value) : -1;
      if (!list || index < 0) throw new StudioPreviewError(`Unknown text target '${change.targetId}'`);
      applyToRoot(list[index], (next) => {
        list[index] = next as NonNullable<RemakePack["texts"]>[number];
      });
      return;
    }
    case "font": {
      const list = pack.fonts;
      const index = list ? list.findIndex((item) => item.id === value) : -1;
      if (!list || index < 0) throw new StudioPreviewError(`Unknown font target '${change.targetId}'`);
      applyToRoot(list[index], (next) => {
        list[index] = next as NonNullable<RemakePack["fonts"]>[number];
      });
      return;
    }
    case "scene": {
      const index = pack.scenes.findIndex((item) => item.id === value);
      if (index < 0) throw new StudioPreviewError(`Unknown scene target '${change.targetId}'`);
      applyToRoot(pack.scenes[index], (next) => {
        pack.scenes[index] = next as RemakePack["scenes"][number];
      });
      return;
    }
    case "sprite": {
      const index = pack.sprites.findIndex((item) => item.id === value);
      if (index < 0) throw new StudioPreviewError(`Unknown sprite target '${change.targetId}'`);
      applyToRoot(pack.sprites[index], (next) => {
        pack.sprites[index] = next as RemakePack["sprites"][number];
      });
      return;
    }
    case "tileset": {
      const index = pack.tilesets.findIndex((item) => item.id === value);
      if (index < 0) throw new StudioPreviewError(`Unknown tileset target '${change.targetId}'`);
      applyToRoot(pack.tilesets[index], (next) => {
        pack.tilesets[index] = next as RemakePack["tilesets"][number];
      });
      return;
    }
    case "track": {
      const index = pack.audio.tracks.findIndex((item) => item.id === value);
      if (index < 0) throw new StudioPreviewError(`Unknown track target '${change.targetId}'`);
      applyToRoot(pack.audio.tracks[index], (next) => {
        pack.audio.tracks[index] = next as RemakePack["audio"]["tracks"][number];
      });
      return;
    }
    case "sfx": {
      const index = pack.audio.sfx.findIndex((item) => item.id === value);
      if (index < 0) throw new StudioPreviewError(`Unknown sfx target '${change.targetId}'`);
      applyToRoot(pack.audio.sfx[index], (next) => {
        pack.audio.sfx[index] = next as RemakePack["audio"]["sfx"][number];
      });
      return;
    }
    case "patch": {
      const index = pack.audio.patches.findIndex((item) => item.id === value);
      if (index < 0) throw new StudioPreviewError(`Unknown patch target '${change.targetId}'`);
      applyToRoot(pack.audio.patches[index], (next) => {
        pack.audio.patches[index] = next as RemakePack["audio"]["patches"][number];
      });
      return;
    }
    case "level": {
      const level = pack.levels.find((item) => item.id === value);
      if (!level) throw new StudioPreviewError(`Unknown level target '${change.targetId}'`);
      const buffer = assets.get(level.asset);
      if (!buffer) {
        throw new StudioPreviewError(
          `Level '${level.id}' asset '${level.asset}' is missing in preview assets`,
        );
      }
      let doc: unknown;
      try {
        doc = JSON.parse(buffer.toString("utf-8"));
      } catch (error) {
        throw new StudioPreviewError(
          `Level asset '${level.asset}' is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      applyToRoot(doc, (next) => {
        doc = next;
      });
      const parsedLevel: LevelAsset = parseLevel(doc);
      assets.set(level.asset, Buffer.from(`${JSON.stringify(parsedLevel, null, 2)}\n`, "utf-8"));
      return;
    }
    default:
      warnings.push(
        `preview: data change '${change.id}' for target '${change.targetId}' is not supported by Studio preview`,
      );
  }
}

function applyBindingChange(change: ProjectBindingChange, pack: RemakePack): void {
  const bindings = pack.bindings ?? [];
  if (change.op === "set") {
    const binding = change.binding;
    if (binding.sourceId === undefined) {
      throw new StudioPreviewError(
        `Binding '${change.targetId}': sourceId is required for runtime binding`,
      );
    }
    const next = {
      id: change.targetId,
      kind: binding.kind,
      targetId: binding.targetId,
      sourceId: binding.sourceId,
      ...(binding.address !== undefined ? { address: binding.address } : {}),
      ...(binding.description !== undefined ? { description: binding.description } : {}),
    };
    const index = bindings.findIndex((entry) => entry.id === change.targetId);
    if (index >= 0) bindings[index] = next as RemakeBinding;
    else bindings.push(next as RemakeBinding);
    pack.bindings = bindings;
    return;
  }
  pack.bindings = bindings.filter((entry) => entry.id !== change.targetId);
  if (pack.bindings.length === 0) delete pack.bindings;
}

function applyPatchChange(
  change: ProjectPatchChange,
  base: BasePack,
  pack: RemakePack,
  assets: Map<string, Buffer>,
  renamedAssets: Map<string, string>,
): void {
  const baseAsset = base.assets.find((asset) => asset.id === change.targetId);
  let assetPath: string;
  let functionName: string | undefined;
  if (baseAsset !== undefined) {
    assetPath = renamedAssets.get(baseAsset.path) ?? baseAsset.path;
  } else {
    const target = resolvePatchTarget(base, change.targetId, {
      ...(change.name !== undefined ? { name: change.name } : {}),
      ...(change.address !== undefined ? { address: change.address } : {}),
    });
    if (target === undefined) {
      const packFn = pack.logic.functions.find(
        (fn) =>
          fn.name === change.targetId ||
          fn.name === change.targetId.replace(/^(?:function|open):/, ""),
      );
      if (packFn === undefined) {
        throw new StudioPreviewError(`Unknown patch target '${change.targetId}' (change '${change.id}')`);
      }
      assetPath = renamedAssets.get(packFn.asset) ?? packFn.asset;
      functionName = packFn.name;
    } else {
      assetPath = renamedAssets.get(target.assetPath) ?? target.assetPath;
      if (target.kind === "function") functionName = target.functionName;
    }
  }
  const current = assets.get(assetPath);
  if (current === undefined) {
    throw new StudioPreviewError(`Patch target asset '${assetPath}' is missing in preview assets`);
  }
  let patched: string;
  try {
    patched = applyPatchToSource(current.toString("utf-8"), change);
  } catch (error) {
    if (error instanceof ProjectPatchError) throw new StudioPreviewError(error.message);
    throw error;
  }
  if (
    functionName !== undefined &&
    change.format !== "text" &&
    !patchExportsFunction(patched, functionName)
  ) {
    throw new StudioPreviewError(
      `Patch '${change.id}' for '${functionName}' does not export function '${functionName}'`,
    );
  }
  const buffer = Buffer.from(patched, "utf-8");
  assets.set(assetPath, buffer);
  const packAsset =
    pack.assets.find((asset) => asset.path === assetPath) ??
    pack.assets.find((asset) => asset.path === base.assets.find((entry) => entry.id === change.targetId)?.path);
  if (packAsset !== undefined) {
    packAsset.bytes = buffer.length;
    packAsset.sha256 = crypto.createHash("sha256").update(buffer).digest("hex");
  }
}

function refreshPreviewAssetMetadata(pack: RemakePack, assetPath: string, buffer: Buffer): void {
  const packAsset = pack.assets.find((asset) => asset.path === assetPath);
  if (packAsset !== undefined) {
    packAsset.bytes = buffer.length;
    packAsset.sha256 = crypto.createHash("sha256").update(buffer).digest("hex");
  }
}

function applyOverrideChange(
  change: ProjectOverrideChange,
  base: BasePack,
  pack: RemakePack,
  assets: Map<string, Buffer>,
  baseAssets: ReadonlyMap<string, Buffer>,
  renamedAssets: Map<string, string>,
): void {
  const overrides = pack.overrides ? [...pack.overrides] : [];
  if (change.op === "remove") {
    const before = overrides.length;
    const remaining = overrides.filter(
      (entry) =>
        entry.id !== change.targetId &&
        entry.targetId !== change.targetId &&
        entry.name !== change.targetId.replace(/^(?:function|open):/, ""),
    );
    pack.overrides = remaining;
    if (pack.overrides.length === 0) delete pack.overrides;
    if (remaining.length === before) {
      // Слой мог содержать только remove на базе без замены — это не ошибка предпросмотра.
      return;
    }
    const removed = overrides.find(
      (entry) =>
        entry.id === change.targetId ||
        entry.targetId === change.targetId ||
        entry.name === change.targetId.replace(/^(?:function|open):/, ""),
    );
    if (removed !== undefined) {
      const baseAsset = base.assets.find((asset) => asset.path === removed.asset);
      const basePath =
        baseAsset?.path ??
        [...renamedAssets.entries()].find(([, renamed]) => renamed === removed.asset)?.[0] ??
        removed.asset;
      const currentPath = renamedAssets.get(basePath) ?? basePath;
      const originalBytes = baseAssets.get(basePath);
      if (originalBytes !== undefined) {
        const restored = Buffer.from(originalBytes);
        assets.set(currentPath, restored);
        refreshPreviewAssetMetadata(pack, currentPath, restored);
      }
    }
    return;
  }

  const payload = change.override;
  const target = resolvePatchTarget(base, change.targetId, {
    ...(payload.name !== undefined ? { name: payload.name } : {}),
    ...(payload.address !== undefined ? { address: payload.address } : {}),
  });
  const markupFn = base.markup.functions.find(
    (fn) =>
      fn.id === change.targetId ||
      (payload.name !== undefined && fn.name === payload.name) ||
      (payload.address !== undefined && fn.address.toLowerCase() === payload.address.toLowerCase()),
  );
  const openFn = base.openLogic.functions.find(
    (fn) =>
      fn.id === change.targetId ||
      fn.id === markupFn?.openLogicId ||
      fn.functionId === markupFn?.id ||
      (payload.name !== undefined && fn.name === payload.name),
  );
  const assetPathBase =
    target?.kind === "function" ? target.assetPath : openFn?.asset;
  if (assetPathBase === undefined) {
    throw new StudioPreviewError(
      `Unknown override target '${change.targetId}' (change '${change.id}')`,
    );
  }
  const assetPath = renamedAssets.get(assetPathBase) ?? assetPathBase;
  const functionName =
    target?.kind === "function"
      ? target.functionName
      : (openFn?.name ?? markupFn?.name ?? payload.name ?? change.targetId.replace(/^(?:function|open):/, ""));
  const address = payload.address ?? markupFn?.address ?? openFn?.address;
  if (address === undefined) {
    throw new StudioPreviewError(
      `Override target '${change.targetId}' has no function address in base pack`,
    );
  }
  const source = payload.code ?? assets.get(assetPath)?.toString("utf-8");
  if (source === undefined) {
    throw new StudioPreviewError(`Override target asset '${assetPath}' is missing in preview assets`);
  }
  if (payload.code !== undefined && !patchExportsFunction(source, functionName)) {
    throw new StudioPreviewError(
      `Override '${change.id}' does not export function '${functionName}'`,
    );
  }
  const buffer = Buffer.from(source, "utf-8");
  assets.set(assetPath, buffer);
  refreshPreviewAssetMetadata(pack, assetPath, buffer);
  let contractSource = payload.contract;
  if (contractSource === undefined) {
    if (markupFn?.contract !== undefined) {
      contractSource = markupFn.contract;
    } else {
      const baseSource = baseAssets.get(assetPath)?.toString("utf-8") ?? source;
      contractSource = inferFunctionContractFromSource(baseSource, functionName, markupFn?.signature);
    }
  }
  const contract = normalizeFunctionContract(contractSource ?? {});
  const entry = {
    id: change.targetId,
    targetId: change.targetId,
    name: functionName,
    address,
    asset: assetPath,
    contract,
    ...(payload.signature !== undefined ? { signature: payload.signature } : {}),
    ...(payload.description !== undefined ? { description: payload.description } : {}),
  };
  const index = overrides.findIndex(
    (candidate) => candidate.id === entry.id || candidate.targetId === entry.targetId,
  );
  if (index >= 0) overrides[index] = entry;
  else overrides.push(entry);
  pack.overrides = overrides;
}

/**
 * Проецирует Project на Base Pack для предпросмотра Studio.
 * Неизменяемая база не мутируется: pack/assets — копии.
 */
export function applyStudioProjectPreview(input: StudioPreviewInput): StudioPreviewResult {
  const base = parseBasePack(input.base);
  const pack: RemakePack = parseRemakePack(cloneJson(base.remake));
  const assets = new Map<string, Buffer>();
  for (const [assetPath, bytes] of input.baseAssets) assets.set(assetPath, Buffer.from(bytes));
  const warnings: string[] = [];
  if (!input.project) {
    return { pack, assets, warnings };
  }

  const renamedAssets = new Map<string, string>();
  const layers: ProjectLayer[] = sortProjectLayers(
    input.project.layers.filter((layer) => layer.enabled),
  );
  for (const layer of layers) {
    if (
      layer.kind !== "assets" &&
      layer.kind !== "data" &&
      layer.kind !== "bindings" &&
      layer.kind !== "overrides" &&
      layer.kind !== "patches" &&
      layer.changes.length > 0
    ) {
      warnings.push(
        `preview: layer '${layer.id}' (${layer.kind}) is not applied by Studio preview; final assembly applies it`,
      );
    }
  }
  for (const layer of layers) {
    if (layer.kind === "assets") {
      for (const change of layer.changes) {
        applyAssetChange(change, base, assets, warnings, renamedAssets);
      }
    }
  }
  for (const layer of layers) {
    if (layer.kind === "data") {
      for (const change of layer.changes) {
        applyDataChange(change, pack, assets, warnings);
      }
    }
  }
  for (const layer of layers) {
    if (layer.kind === "bindings") {
      for (const change of layer.changes) applyBindingChange(change as ProjectBindingChange, pack);
    }
  }
  for (const layer of layers) {
    if (layer.kind === "overrides") {
      for (const change of layer.changes) {
        applyOverrideChange(
          change as ProjectOverrideChange,
          base,
          pack,
          assets,
          input.baseAssets,
          renamedAssets,
        );
      }
    }
  }
  for (const layer of layers) {
    if (layer.kind === "patches") {
      for (const change of layer.changes) {
        applyPatchChange(change as ProjectPatchChange, base, pack, assets, renamedAssets);
      }
    }
  }

  return { pack: parseRemakePack(pack), assets, warnings };
}
