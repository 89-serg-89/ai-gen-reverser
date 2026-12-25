// Этап 8.5: сборка «Base + Project» → Remake Pack.
// Builder применяет слои Project (assets/data/bindings/hooks/overrides/patches/new)
// к неизменяемой Base Pack и формирует итоговый Remake Pack + байты ассетов.
// Node-only модуль (читает файлы базовых ассетов); браузерный рантайм его не импортирует.

import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import {
  parseBasePack,
  stableAssetId,
  type BasePack,
  type BasePackAsset,
} from "@ai-gen-reverser/contracts/base-pack.js";
import {
  checkProjectBase,
  isReservedProjectDataKey,
  parseProject,
  resolveProjectPlan,
  sortProjectLayers,
  type Project,
  type ProjectAssetChange,
  type ProjectAssetReplacement,
  type ProjectBindingChange,
  type ProjectDataChange,
  type ProjectHookChange,
  type ProjectLayer,
  type ProjectNewChange,
  type ProjectOverrideChange,
  type ProjectPatchChange,
  type ProjectPlan,
} from "@ai-gen-reverser/contracts/project.js";
import {
  isSafeRemakeAssetPath,
  parseRemakePack,
  REMAKE_BINDING_KINDS,
  type RemakeAsset,
  type RemakeBinding,
  type RemakeLogicFunction,
  type RemakeOverride,
  type RemakePack,
} from "@ai-gen-reverser/contracts/remake-pack.js";
import {
  checkFunctionContractCompatibility,
  inferFunctionContractFromSource,
  matchFunctionTarget,
  normalizeFunctionContract,
  verifyOverrideTraces,
  type FunctionContract,
} from "@ai-gen-reverser/contracts/function-contracts.js";
import type { RemakeModHook } from "@ai-gen-reverser/contracts/mods.js";
import { isInside } from "@ai-gen-reverser/contracts/node/path-guard.js";

export class RemakeAssemblyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RemakeAssemblyError";
  }
}

export interface AssembleRemakePackOptions {
  /** Неизменяемая Base Pack. */
  base: BasePack;
  /** Проект со слоями правок (необязателен: без него собирается сама база). */
  project?: Project | null;
  /** Каталог, относительно которого лежат пути base.remake.assets (обычно .../remake/base). */
  baseDirAbs: string;
}

export interface RemakeAssemblyReport {
  appliedChanges: number;
  skippedChanges: number;
  warnings: string[];
  /** Применённые привязки/хуки (для будущего SDK/Runtime; в Remake Pack v1 не входят). */
  markup: {
    bindings: Array<Record<string, unknown>>;
    hooks: Array<Record<string, unknown>>;
  };
  /** Этап 13.3: действующие override-записи с проверенными контрактами. */
  overrides: RemakeOverride[];
}

export interface AssembleRemakePackResult {
  pack: RemakePack;
  /** Итоговые байты ассетов по безопасным относительным путям pack.assets. */
  files: Map<string, Buffer>;
  plan: ProjectPlan;
  report: RemakeAssemblyReport;
}

interface AssetRecord {
  id: string;
  asset: RemakeAsset;
}

interface TargetAdapter {
  label: string;
  get(): unknown;
  replace(value: unknown): void;
  /** Сохраняет изменения, сделанные in-place (для JSON-ассетов). */
  commit?(): void;
}

function sha256(buffer: Buffer): string {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseDataPath(dataPath: string): Array<string | number> {
  if (dataPath.includes("\\") || dataPath.includes("\0")) {
    throw new RemakeAssemblyError(`data path '${dataPath}' must not contain backslashes or NUL`);
  }
  if (dataPath.length === 0) return [];
  const normalized = dataPath.replace(/\[(\d+)\]/g, ".$1");
  const segments = normalized
    .split(".")
    .filter((segment) => segment.length > 0)
    .map((segment) => (/^\d+$/.test(segment) ? Number(segment) : segment));
  for (const segment of segments) {
    if (typeof segment === "string" && isReservedProjectDataKey(segment)) {
      throw new RemakeAssemblyError(`data path '${dataPath}' uses reserved segment '${segment}'`);
    }
  }
  return segments;
}

function formatDataPath(segments: Array<string | number>): string {
  if (segments.length === 0) return "(root)";
  return segments
    .map((segment, index) => (typeof segment === "number" ? `[${segment}]` : index === 0 ? segment : `.${segment}`))
    .join("");
}

function deepMerge(current: unknown, patch: unknown): unknown {
  if (!isRecord(current) || !isRecord(patch)) return cloneJson(patch);
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(current)) {
    if (isReservedProjectDataKey(key)) {
      throw new RemakeAssemblyError(`reserved data key '${key}' is not allowed`);
    }
    out[key] = value;
  }
  for (const [key, value] of Object.entries(patch)) {
    if (isReservedProjectDataKey(key)) {
      throw new RemakeAssemblyError(`reserved data key '${key}' is not allowed`);
    }
    out[key] = Object.hasOwn(out, key) ? deepMerge(out[key], value) : cloneJson(value);
  }
  return out;
}

function setAtPath(root: unknown, segments: Array<string | number>, value: unknown): unknown {
  if (segments.length === 0) return cloneJson(value);
  if (root === null || typeof root !== "object") {
    throw new RemakeAssemblyError(
      `cannot set '${formatDataPath(segments)}': parent value is not an object/array`,
    );
  }
  let current = root as Record<string | number, unknown> | unknown[];
  for (let index = 0; index < segments.length - 1; index++) {
    const segment = segments[index];
    if (typeof segment === "string" && isReservedProjectDataKey(segment)) {
      throw new RemakeAssemblyError(`data path uses reserved segment '${segment}'`);
    }
    const next = segments[index + 1];
    const container = current as Record<string | number, unknown>;
    let child = Object.hasOwn(container, segment) ? container[segment] : undefined;
    if (child === null || typeof child !== "object") {
      child = typeof next === "number" ? [] : {};
      container[segment] = child;
    }
    current = child as Record<string | number, unknown> | unknown[];
  }
  const last = segments[segments.length - 1];
  if (typeof last === "string" && isReservedProjectDataKey(last)) {
    throw new RemakeAssemblyError(`data path uses reserved segment '${last}'`);
  }
  (current as Record<string | number, unknown>)[last] = cloneJson(value);
  return root;
}

function getAtPath(root: unknown, segments: Array<string | number>): unknown {
  let current: unknown = root;
  for (const segment of segments) {
    if (current === null || typeof current !== "object") {
      throw new RemakeAssemblyError(
        `path '${formatDataPath(segments)}' does not exist: parent is not an object/array`,
      );
    }
    if (Array.isArray(current)) {
      if (typeof segment !== "number" || segment < 0 || segment >= current.length) {
        throw new RemakeAssemblyError(`path '${formatDataPath(segments)}' does not exist (array index)`);
      }
      current = current[segment];
    } else {
      if (!Object.hasOwn(current as Record<string, unknown>, String(segment))) {
        throw new RemakeAssemblyError(`path '${formatDataPath(segments)}' does not exist`);
      }
      current = (current as Record<string, unknown>)[String(segment)];
    }
  }
  return current;
}

function patchAtPath(root: unknown, segments: Array<string | number>, value: unknown): unknown {
  if (segments.length === 0) return deepMerge(root, value);
  if (root === null || typeof root !== "object") {
    throw new RemakeAssemblyError(
      `cannot patch '${formatDataPath(segments)}': parent value is not an object/array`,
    );
  }
  let parent: unknown = root;
  for (let index = 0; index < segments.length - 1; index++) {
    parent = getAtPath(parent, [segments[index]]);
  }
  const last = segments[segments.length - 1];
  if (parent === null || typeof parent !== "object") {
    throw new RemakeAssemblyError(
      `cannot patch '${formatDataPath(segments)}': parent value is not an object/array`,
    );
  }
  const container = parent as Record<string | number, unknown>;
  if (typeof last === "string" && isReservedProjectDataKey(last)) {
    throw new RemakeAssemblyError(`data path uses reserved segment '${last}'`);
  }
  const hasExisting = Object.hasOwn(container, last);
  const existing = hasExisting ? container[last] : undefined;
  if (!hasExisting) {
    container[last] = cloneJson(value);
  } else {
    container[last] = deepMerge(existing, value);
  }
  return root;
}

function deleteAtPath(root: unknown, segments: Array<string | number>): unknown {
  if (segments.length === 0) {
    throw new RemakeAssemblyError("cannot delete target root; use set to replace it");
  }
  let parent: unknown = root;
  for (let index = 0; index < segments.length - 1; index++) {
    parent = getAtPath(parent, [segments[index]]);
  }
  const last = segments[segments.length - 1];
  if (parent === null || typeof parent !== "object") {
    throw new RemakeAssemblyError(
      `cannot delete '${formatDataPath(segments)}': parent value is not an object/array`,
    );
  }
  if (typeof last === "string" && isReservedProjectDataKey(last)) {
    throw new RemakeAssemblyError(`data path uses reserved segment '${last}'`);
  }
  if (Array.isArray(parent)) {
    if (typeof last !== "number" || last < 0 || last >= parent.length) {
      throw new RemakeAssemblyError(`cannot delete '${formatDataPath(segments)}': array index out of range`);
    }
    parent.splice(last, 1);
  } else {
    if (!Object.hasOwn(parent as Record<string, unknown>, String(last))) {
      throw new RemakeAssemblyError(`cannot delete '${formatDataPath(segments)}': path does not exist`);
    }
    delete (parent as Record<string, unknown>)[String(last)];
  }
  return root;
}

/** Заменяет строку-путь ассета во всех ссылках Remake Pack (для assets.replace с новым path). */
function replaceAssetPathReferences(pack: RemakePack, oldPath: string, newPath: string): void {
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (isRecord(value)) {
      for (const [key, entry] of Object.entries(value)) {
        if (typeof entry === "string" && entry === oldPath) value[key] = newPath;
        else visit(entry);
      }
    }
  };
  // assets[] обновляется отдельно; ссылки в секциях пака — здесь.
  const { assets: _assets, ...sections } = pack;
  visit(sections);
}

function referencesToAsset(pack: RemakePack, assetPath: string): string[] {
  const refs: string[] = [];
  const visit = (value: unknown, location: string): void => {
    if (typeof value === "string" && value === assetPath) {
      refs.push(location);
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((item, index) => visit(item, `${location}[${index}]`));
      return;
    }
    if (isRecord(value)) {
      for (const [key, entry] of Object.entries(value)) {
        visit(entry, location ? `${location}.${key}` : key);
      }
    }
  };
  const { assets: _assets, ...sections } = pack;
  visit(sections, "");
  return refs;
}

function decodeBase64(value: string, label: string): Buffer {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    throw new RemakeAssemblyError(`${label}: invalid base64 content`);
  }
  return Buffer.from(value, "base64");
}

function parseLogicFunctionName(targetId: string): string {
  return targetId.startsWith("function:") ? targetId.slice("function:".length) : targetId;
}

/**
 * Собирает итоговый Remake Pack из неизменяемой Base Pack и слоёв Project.
 * Детерминирован: порядок применения слоёв — канонический (assets → data → bindings →
 * hooks → overrides → patches → new), конфликты — через resolveProjectPlan.
 */
export function assembleRemakePack(options: AssembleRemakePackOptions): AssembleRemakePackResult {
  const base: BasePack = parseBasePack(options.base);
  const project = options.project ? parseProject(options.project) : null;
  if (project) {
    const compatibility = checkProjectBase(project, base);
    if (!compatibility.compatible) {
      throw new RemakeAssemblyError(
        `Project '${project.id}' is not compatible with base '${base.game}': ${compatibility.errors.join("; ")}`,
      );
    }
  }

  const plan = project
    ? resolveProjectPlan(project)
    : {
        layers: [],
        entries: [],
        applied: [],
        skipped: [],
        conflicts: [],
        unresolved: [],
        ok: true,
      };
  if (!plan.ok) {
    const detail = plan.unresolved
      .map((conflict) => `${conflict.kind}:${conflict.targetId} (${conflict.layerIds.join(" vs ")})`)
      .join(", ");
    throw new RemakeAssemblyError(`Project has unresolved layer conflicts: ${detail}`);
  }

  const pack = cloneJson(base.remake);
  const files = new Map<string, Buffer>();
  const assetList: AssetRecord[] = [];

  // Загружаем неизменяемые ассеты базы (лексическая + realpath-проверка symlink).
  const baseDirAbs = path.resolve(options.baseDirAbs);
  const realBaseDir = fs.existsSync(baseDirAbs) ? fs.realpathSync(baseDirAbs) : null;
  const readBaseAsset = (assetPath: string): Buffer => {
    if (!isSafeRemakeAssetPath(assetPath)) {
      throw new RemakeAssemblyError(`Base asset has unsafe path: ${assetPath}`);
    }
    const abs = path.resolve(baseDirAbs, ...assetPath.split("/"));
    if (!isInside(baseDirAbs, abs)) {
      throw new RemakeAssemblyError(`Base asset path escapes base directory: ${assetPath}`);
    }
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      throw new RemakeAssemblyError(`Base asset file is missing: ${assetPath}`);
    }
    if (!realBaseDir) {
      throw new RemakeAssemblyError(`Base directory does not exist: ${baseDirAbs}`);
    }
    const realAbs = fs.realpathSync(abs);
    if (!isInside(realBaseDir, realAbs)) {
      throw new RemakeAssemblyError(`Base asset escapes base directory via symlink: ${assetPath}`);
    }
    return fs.readFileSync(realAbs);
  };
  for (const baseAsset of base.assets as BasePackAsset[]) {
    const existing = pack.assets.find((asset) => asset.path === baseAsset.path);
    if (!existing) {
      // Этап 11.5: ассеты только Base Pack (например, артефакт точного ядра) проверяем на
      // наличие/безопасность, но в итоговый Remake Pack v1 не переносим.
      readBaseAsset(baseAsset.path);
      continue;
    }
    const buffer = readBaseAsset(baseAsset.path);
    assetList.push({
      id: baseAsset.id,
      asset: {
        path: existing.path,
        kind: existing.kind,
        mediaType: existing.mediaType,
        ...(existing.bytes !== undefined ? { bytes: existing.bytes } : {}),
        ...(existing.sha256 !== undefined ? { sha256: existing.sha256 } : {}),
      },
    });
    files.set(baseAsset.path, buffer);
  }
  // Ассеты remake, не попавшие в base.assets (не должно случаться после валидации), не теряем.
  for (const remakeAsset of pack.assets) {
    if (!assetList.some((record) => record.asset.path === remakeAsset.path)) {
      assetList.push({ id: stableAssetId(remakeAsset), asset: cloneJson(remakeAsset) });
      files.set(remakeAsset.path, readBaseAsset(remakeAsset.path));
    }
  }

  const warnings: string[] = [];
  const markupBindings = new Map<string, Record<string, unknown>>(
    base.markup.bindings.map((binding) => [binding.id, cloneJson(binding) as unknown as Record<string, unknown>]),
  );
  const markupHooks = new Map<string, Record<string, unknown>>(
    base.markup.hooks.map((hook) => [hook.id, cloneJson(hook) as unknown as Record<string, unknown>]),
  );

  const findAssetById = (id: string): AssetRecord | undefined => assetList.find((record) => record.id === id);
  const findAssetByPath = (assetPath: string): AssetRecord | undefined =>
    assetList.find((record) => record.asset.path === assetPath);

  const refreshAssetMetadata = (record: AssetRecord, buffer: Buffer): void => {
    record.asset.bytes = buffer.length;
    record.asset.sha256 = sha256(buffer);
  };

  const ensureAsset = (
    assetPath: string,
    kind: RemakeAsset["kind"],
    mediaType: RemakeAsset["mediaType"],
    buffer: Buffer,
  ): AssetRecord => {
    if (!isSafeRemakeAssetPath(assetPath)) {
      throw new RemakeAssemblyError(`Unsafe asset path '${assetPath}'`);
    }
    let record = findAssetByPath(assetPath);
    if (!record) {
      record = {
        id: stableAssetId({ kind, path: assetPath }),
        asset: { path: assetPath, kind, mediaType },
      };
      assetList.push(record);
    }
    files.set(assetPath, buffer);
    refreshAssetMetadata(record, buffer);
    return record;
  };

  const loadJsonAssetDoc = (record: AssetRecord): unknown => {
    const buffer = files.get(record.asset.path);
    if (!buffer) throw new RemakeAssemblyError(`Asset buffer missing: ${record.asset.path}`);
    try {
      return JSON.parse(buffer.toString("utf-8"));
    } catch (error) {
      throw new RemakeAssemblyError(
        `Asset '${record.asset.path}' is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };

  const commitJsonAssetDoc = (record: AssetRecord, doc: unknown): void => {
    const buffer = Buffer.from(`${JSON.stringify(doc, null, 2)}\n`, "utf-8");
    files.set(record.asset.path, buffer);
    refreshAssetMetadata(record, buffer);
  };

  const makeJsonAssetAdapter = (record: AssetRecord): TargetAdapter => {
    let doc = loadJsonAssetDoc(record);
    return {
      label: record.id,
      get: () => doc,
      replace: (value) => {
        doc = cloneJson(value);
        commitJsonAssetDoc(record, doc);
      },
      commit: () => {
        commitJsonAssetDoc(record, doc);
      },
    };
  };

  const makePackArrayAdapter = <T extends { id?: string }>(
    array: T[],
    id: string,
    label: string,
    idField: (item: T) => string = (item) => item.id ?? "",
  ): TargetAdapter => {
    const index = array.findIndex((item) => idField(item) === id);
    if (index < 0) throw new RemakeAssemblyError(`Unknown data target '${label}': not found`);
    const read = (): unknown => array[index];
    return {
      label,
      get: () => array[index],
      replace: (value) => {
        array[index] = cloneJson(value) as T;
      },
    };
  };

  const makePropertyAdapter = (
    parent: Record<string, unknown>,
    key: string,
    label: string,
    commit?: () => void,
  ): TargetAdapter => {
    if (!Object.hasOwn(parent, key)) {
      throw new RemakeAssemblyError(`Unknown data target '${label}': property not found`);
    }
    return {
      label,
      get: () => parent[key],
      replace: (value) => {
        parent[key] = cloneJson(value);
        commit?.();
      },
      ...(commit ? { commit } : {}),
    };
  };

  const makeLogicFunctionAdapter = (targetId: string): TargetAdapter => {
    const slug = parseLogicFunctionName(targetId);
    const markupFn = base.markup.functions.find(
      (fn) => fn.id === targetId || fn.key === slug,
    );
    const openFn = markupFn?.openLogicId
      ? base.openLogic.functions.find((fn) => fn.id === markupFn.openLogicId)
      : base.openLogic.functions.find((fn) => fn.functionId === markupFn?.id);
    const index = pack.logic.functions.findIndex(
      (fn) =>
        (markupFn && fn.name === markupFn.name) ||
        fn.name === slug ||
        (openFn && fn.asset === openFn.asset) ||
        (markupFn && fn.address.toLowerCase() === markupFn.address.toLowerCase()),
    );
    if (index >= 0) {
      return {
        label: targetId,
        get: () => pack.logic.functions[index],
        replace: (value) => {
          pack.logic.functions[index] = cloneJson(value) as RemakeLogicFunction;
        },
      };
    }
    throw new RemakeAssemblyError(`Unknown logic function target '${targetId}'`);
  };

  const resolveDataTarget = (targetId: string): TargetAdapter => {
    const assetRecord = findAssetById(targetId);
    if (assetRecord) return makeJsonAssetAdapter(assetRecord);

    const separator = targetId.indexOf(":");
    const kind = separator >= 0 ? targetId.slice(0, separator) : "";
    const value = separator >= 0 ? targetId.slice(separator + 1) : targetId;

    switch (kind) {
      case "scene":
        return makePackArrayAdapter(pack.scenes, value, targetId);
      case "level":
        return makePackArrayAdapter(pack.levels, value, targetId);
      case "sprite":
        return makePackArrayAdapter(pack.sprites, value, targetId);
      case "palette":
        return makePackArrayAdapter(pack.palettes, value, targetId);
      case "tileset":
        return makePackArrayAdapter(pack.tilesets, value, targetId);
      case "track":
        return makePackArrayAdapter(pack.audio.tracks, value, targetId);
      case "sfx":
        return makePackArrayAdapter(pack.audio.sfx, value, targetId);
      case "patch":
        return makePackArrayAdapter(pack.audio.patches, value, targetId);
      case "function":
        return makeLogicFunctionAdapter(targetId);
      case "open": {
        const openFn = base.openLogic.functions.find((fn) => fn.id === targetId);
        if (!openFn) throw new RemakeAssemblyError(`Unknown open logic target '${targetId}'`);
        const record = findAssetByPath(openFn.asset);
        if (!record) throw new RemakeAssemblyError(`Open logic asset not found: ${openFn.asset}`);
        return makeJsonAssetAdapter(record);
      }
      case "entity": {
        const declared = base.markup.entities.find((entity) => entity.id === targetId);
        const key = declared?.gameplayType ?? declared?.name ?? value;
        const gameplayRecord = assetList.find(
          (record) =>
            record.asset.kind === "gameplay" || record.asset.path.endsWith("/gameplay.json"),
        );
        if (!gameplayRecord) {
          throw new RemakeAssemblyError(`Cannot resolve '${targetId}': gameplay asset is missing`);
        }
        const doc = loadJsonAssetDoc(gameplayRecord);
        if (!isRecord(doc) || !isRecord(doc.entities) || !Object.hasOwn(doc.entities, key)) {
          throw new RemakeAssemblyError(`Unknown entity target '${targetId}': '${key}' not found in gameplay`);
        }
        return makePropertyAdapter(doc.entities, key, targetId, () =>
          commitJsonAssetDoc(gameplayRecord, doc),
        );
      }
      case "data": {
        const gameplayRecord = assetList.find(
          (record) =>
            record.asset.kind === "gameplay" || record.asset.path.endsWith("/gameplay.json"),
        );
        if (!gameplayRecord) {
          throw new RemakeAssemblyError(`Cannot resolve '${targetId}': gameplay asset is missing`);
        }
        const doc = loadJsonAssetDoc(gameplayRecord);
        if (!isRecord(doc)) {
          throw new RemakeAssemblyError(`Gameplay asset is not a JSON object`);
        }
        if (Array.isArray(doc.tables)) {
          const index = doc.tables.findIndex(
            (table) =>
              isRecord(table) &&
              (table.id === value || table.name === value || table.key === value),
          );
          if (index >= 0) {
            return {
              label: targetId,
              get: () => (doc.tables as unknown[])[index],
              replace: (next) => {
                (doc.tables as unknown[])[index] = cloneJson(next);
                commitJsonAssetDoc(gameplayRecord, doc);
              },
              commit: () => commitJsonAssetDoc(gameplayRecord, doc),
            };
          }
        }
        const gameplayValue = doc[value];
        if (gameplayValue !== undefined) {
          return makePropertyAdapter(doc, value, targetId, () =>
            commitJsonAssetDoc(gameplayRecord, doc),
          );
        }
        throw new RemakeAssemblyError(`Unknown data target '${targetId}'`);
      }
      default:
        throw new RemakeAssemblyError(`Unknown data target '${targetId}'`);
    }
  };

  const applyDataChange = (change: ProjectDataChange): void => {
    const adapter = resolveDataTarget(change.targetId);
    const segments = change.path !== undefined ? parseDataPath(change.path) : [];
    if (change.op === "set") {
      if (segments.length === 0) {
        adapter.replace(change.value);
        adapter.commit?.();
        return;
      }
      const root = adapter.get();
      if (root === null || root === undefined) {
        // Замена primitive-корня на объект — через replace.
        const container: unknown = typeof segments[0] === "number" ? [] : {};
        adapter.replace(setAtPath(container, segments, change.value));
        adapter.commit?.();
        return;
      }
      const next = setAtPath(root, segments, change.value);
      if (next !== root) adapter.replace(next);
      else adapter.commit?.();
      return;
    }
    if (change.op === "patch") {
      if (segments.length === 0) {
        const next = deepMerge(adapter.get(), change.value);
        adapter.replace(next);
        adapter.commit?.();
        return;
      }
      const root = adapter.get();
      if (root === null || root === undefined) {
        const container: unknown = typeof segments[0] === "number" ? [] : {};
        adapter.replace(patchAtPath(container, segments, change.value));
        adapter.commit?.();
        return;
      }
      const next = patchAtPath(root, segments, change.value);
      if (next !== root) adapter.replace(next);
      else adapter.commit?.();
      return;
    }
    // delete
    if (segments.length === 0) {
      throw new RemakeAssemblyError(`Data delete for '${change.targetId}' requires a path`);
    }
    const root = adapter.get();
    const next = deleteAtPath(root, segments);
    if (next !== root) adapter.replace(next);
    else adapter.commit?.();
  };

  const applyAssetChange = (change: ProjectAssetChange): void => {
    const record = findAssetById(change.targetId);
    if (!record) {
      throw new RemakeAssemblyError(
        `Unknown asset target '${change.targetId}' (assets layer change '${change.id}')`,
      );
    }
    if (change.op === "remove") {
      const refs = referencesToAsset(pack, record.asset.path);
      if (refs.length > 0) {
        throw new RemakeAssemblyError(
          `Cannot remove asset '${record.asset.path}': still referenced by ${refs.slice(0, 3).join(", ")}`,
        );
      }
      files.delete(record.asset.path);
      pack.assets = pack.assets.filter((asset) => asset.path !== record.asset.path);
      const index = assetList.indexOf(record);
      if (index >= 0) assetList.splice(index, 1);
      return;
    }

    const replacement: ProjectAssetReplacement = change.asset;
    const oldPath = record.asset.path;
    const newPath = replacement.path ?? oldPath;
    if (!isSafeRemakeAssetPath(newPath)) {
      throw new RemakeAssemblyError(`Asset replacement has unsafe path '${newPath}'`);
    }
    if (newPath !== oldPath && findAssetByPath(newPath)) {
      throw new RemakeAssemblyError(`Asset replacement path '${newPath}' is already used by another asset`);
    }
    let buffer: Buffer;
    if (replacement.dataBase64 !== undefined) {
      buffer = decodeBase64(replacement.dataBase64, `asset replacement '${change.id}'`);
    } else {
      const existing = files.get(oldPath);
      if (!existing) throw new RemakeAssemblyError(`Asset buffer missing: ${oldPath}`);
      buffer = existing;
    }
    if (replacement.bytes !== undefined && replacement.bytes !== buffer.length) {
      throw new RemakeAssemblyError(
        `Asset replacement '${change.id}' bytes mismatch: expected ${replacement.bytes}, got ${buffer.length}`,
      );
    }
    if (replacement.sha256 !== undefined && replacement.sha256 !== sha256(buffer)) {
      throw new RemakeAssemblyError(`Asset replacement '${change.id}' sha256 mismatch`);
    }
    if (newPath !== oldPath) {
      files.delete(oldPath);
      replaceAssetPathReferences(pack, oldPath, newPath);
    }
    record.asset = {
      ...record.asset,
      ...(replacement.kind !== undefined ? { kind: replacement.kind as RemakeAsset["kind"] } : {}),
      ...(replacement.mediaType !== undefined
        ? { mediaType: replacement.mediaType as RemakeAsset["mediaType"] }
        : {}),
      path: newPath,
    };
    files.set(newPath, buffer);
    refreshAssetMetadata(record, buffer);
  };

  const applyBindingChange = (change: ProjectBindingChange): void => {
    if (change.op === "set") {
      markupBindings.set(change.targetId, {
        id: change.targetId,
        kind: change.binding.kind,
        targetId: change.binding.targetId,
        ...(change.binding.sourceId !== undefined ? { sourceId: change.binding.sourceId } : {}),
        ...(change.binding.address !== undefined ? { address: change.binding.address } : {}),
        ...(change.binding.description !== undefined ? { description: change.binding.description } : {}),
      });
    } else {
      markupBindings.delete(change.targetId);
    }
  };

  const applyHookChange = (change: ProjectHookChange): void => {
    if (change.op === "set") {
      markupHooks.set(change.targetId, {
        id: change.targetId,
        name: change.hook.name,
        point: change.hook.point,
        kind: change.hook.kind,
        ...(change.hook.targetId !== undefined ? { targetId: change.hook.targetId } : {}),
        ...(change.hook.signature !== undefined ? { signature: change.hook.signature } : {}),
        ...(change.hook.description !== undefined ? { description: change.hook.description } : {}),
        ...(change.hook.handler !== undefined ? { handler: change.hook.handler } : {}),
        ...(change.hook.asset !== undefined ? { asset: change.hook.asset } : {}),
      });
    } else {
      markupHooks.delete(change.targetId);
    }
  };

  type OverridePayload = Extract<ProjectOverrideChange, { op: "replace" }>["override"];
  const overrideTargets = (targetId: string, payload?: OverridePayload): string[] => {
    const values = [targetId];
    if (payload?.name !== undefined) values.push(payload.name);
    if (payload?.address !== undefined) values.push(payload.address);
    return values;
  };

  const findMarkupFunction = (targetId: string, payload?: OverridePayload) =>
    base.markup.functions.find((fn) =>
      overrideTargets(targetId, payload).some((target) => matchFunctionTarget(fn, target)),
    );

  const resolveFunctionAssetPath = (targetId: string, payload?: OverridePayload): string => {
    const slug = parseLogicFunctionName(targetId);
    const markupFn = findMarkupFunction(targetId, payload);
    const openFn = markupFn?.openLogicId
      ? base.openLogic.functions.find((fn) => fn.id === markupFn.openLogicId)
      : base.openLogic.functions.find((fn) => fn.functionId === markupFn?.id);
    const logicFn = pack.logic.functions.find(
      (fn) =>
        overrideTargets(targetId, payload).some((target) => matchFunctionTarget(fn, target)) ||
        (markupFn && fn.name === markupFn.name) ||
        fn.name === slug ||
        (markupFn && fn.address.toLowerCase() === markupFn.address.toLowerCase()),
    );
    const assetPath = logicFn?.asset ?? openFn?.asset;
    if (!assetPath) {
      throw new RemakeAssemblyError(`Unknown logic function target '${targetId}'`);
    }
    return assetPath;
  };

  const ensureLogicFunctionEntry = (
    targetId: string,
    assetPath: string,
    description?: string,
    signatures?: string[],
    payload?: OverridePayload,
  ): RemakeLogicFunction | undefined => {
    const slug = parseLogicFunctionName(targetId);
    const markupFn = findMarkupFunction(targetId, payload);
    let entry = pack.logic.functions.find(
      (fn) =>
        matchFunctionTarget(fn, targetId) ||
        (payload?.name !== undefined && matchFunctionTarget(fn, payload.name)) ||
        (payload?.address !== undefined && matchFunctionTarget(fn, payload.address)) ||
        (markupFn && fn.name === markupFn.name) ||
        fn.name === slug ||
        (markupFn && fn.address.toLowerCase() === markupFn.address.toLowerCase()),
    );
    if (!entry) {
      if (!markupFn) {
        throw new RemakeAssemblyError(
          `Cannot apply override to '${targetId}': function is not described in base markup`,
        );
      }
      entry = {
        name: markupFn.name,
        address: markupFn.address,
        endAddress: markupFn.endAddress ?? markupFn.address,
        asset: assetPath,
        ...(description ?? markupFn.description
          ? { description: description ?? markupFn.description }
          : {}),
        signatures: signatures ?? [...(markupFn.signatures ?? [])],
        warnings: [],
      };
      pack.logic.functions.push(entry);
    } else {
      entry.asset = assetPath;
      if (description) entry.description = description;
      if (signatures) entry.signatures = [...signatures];
    }
    return entry;
  };

  const applyOverrideChange = (change: ProjectOverrideChange): void => {
    if (change.op === "remove") {
      const before = (pack.overrides ?? []).length;
      if (pack.overrides) {
        pack.overrides = pack.overrides.filter(
          (entry) =>
            entry.id !== change.targetId &&
            !matchFunctionTarget(entry, change.targetId) &&
            !matchFunctionTarget(entry, change.targetId.slice("function:".length)),
        );
        if (pack.overrides.length === 0) delete pack.overrides;
      }
      if ((pack.overrides?.length ?? 0) === before) {
        warnings.push(`overrides: remove for '${change.targetId}' has no effect on a base without overrides`);
      }
      return;
    }
    const payload = change.override;
    const markupFn = findMarkupFunction(change.targetId, payload);
    const existingLogicFn = pack.logic.functions.find(
      (fn) =>
        overrideTargets(change.targetId, payload).some((target) => matchFunctionTarget(fn, target)) ||
        (markupFn && fn.name === markupFn.name) ||
        (markupFn && fn.address.toLowerCase() === markupFn.address.toLowerCase()),
    );
    if (!markupFn && !existingLogicFn) {
      throw new RemakeAssemblyError(
        `Cannot apply override to '${change.targetId}': function is not described in base markup or logic`,
      );
    }
    const targetName =
      payload.name ?? markupFn?.name ?? existingLogicFn?.name ?? parseLogicFunctionName(change.targetId);
    const targetAddress = payload.address ?? markupFn?.address ?? existingLogicFn?.address;
    if (targetAddress === undefined) {
      throw new RemakeAssemblyError(
        `Cannot apply override to '${change.targetId}': function address is unknown`,
      );
    }

    const slug = parseLogicFunctionName(change.targetId);
    const openFn = markupFn?.openLogicId
      ? base.openLogic.functions.find((fn) => fn.id === markupFn.openLogicId)
      : base.openLogic.functions.find((fn) => fn.functionId === markupFn?.id);
    const baseAssetPath = existingLogicFn?.asset ?? openFn?.asset;
    const baseSource =
      baseAssetPath !== undefined ? files.get(baseAssetPath)?.toString("utf-8") : undefined;

    let assetPath: string;
    if (payload.asset !== undefined) {
      if (!isSafeRemakeAssetPath(payload.asset) || !findAssetByPath(payload.asset)) {
        throw new RemakeAssemblyError(
          `Override '${change.id}' references unknown asset '${payload.asset}'`,
        );
      }
      assetPath = payload.asset;
    } else {
      try {
        assetPath = resolveFunctionAssetPath(change.targetId, payload);
      } catch (error) {
        if (payload.code === undefined) throw error;
        // Функция есть в разметке базы, но у неё ещё нет открытой реализации — создаём TS-ассет.
        const fileBase = targetName.replace(/[^A-Za-z0-9._-]/g, "_");
        if (fileBase.length === 0) throw error;
        assetPath = `assets/logic/${fileBase}.ts`;
      }
    }
    if (payload.code !== undefined) {
      const existing = findAssetByPath(assetPath);
      ensureAsset(
        assetPath,
        existing?.asset.kind ?? "logic",
        existing?.asset.mediaType ?? "text/plain",
        Buffer.from(payload.code, "utf-8"),
      );
    } else if (!findAssetByPath(assetPath)) {
      throw new RemakeAssemblyError(`Override '${change.id}' asset is missing: ${assetPath}`);
    }
    const overrideSource = files.get(assetPath)?.toString("utf-8");

    // Этап 13.3: контракт базовой функции (явный из разметки или выведенный из
    // открытой реализации) и контракт override (или унаследованный от базы).
    let baseContractRaw: unknown = markupFn?.contract;
    if (baseContractRaw === undefined && baseSource !== undefined) {
      const inferred = inferFunctionContractFromSource(baseSource, targetName, markupFn?.signature);
      if (inferred !== undefined) baseContractRaw = inferred;
    }
    const baseContract: FunctionContract | undefined =
      baseContractRaw !== undefined ? normalizeFunctionContract(baseContractRaw) : undefined;
    const overrideContract = normalizeFunctionContract(payload.contract ?? baseContractRaw ?? {});
    if (payload.signature !== undefined && overrideContract.signature === undefined) {
      overrideContract.signature = payload.signature;
    }
    if (baseContract !== undefined) {
      const compatibility = checkFunctionContractCompatibility(baseContract, overrideContract, {
        functionName: targetName,
        ...(overrideSource !== undefined ? { source: overrideSource } : {}),
        ...(payload.signature !== undefined ? { signature: payload.signature } : {}),
      });
      if (!compatibility.ok) {
        throw new RemakeAssemblyError(
          `Override '${change.id}' for '${targetName}' is incompatible with base contract: ${compatibility.issues.join("; ")}`,
        );
      }
      for (const warning of compatibility.warnings) {
        warnings.push(`overrides: ${change.id}: ${warning}`);
      }
    } else if (overrideSource !== undefined) {
      // Даже без контракта базы проверяем, что код экспортирует нужную функцию.
      const compatibility = checkFunctionContractCompatibility({}, overrideContract, {
        functionName: targetName,
        source: overrideSource,
      });
      const relevant = compatibility.issues.filter((issue) => !issue.startsWith("missing base"));
      if (relevant.length > 0) {
        throw new RemakeAssemblyError(
          `Override '${change.id}' for '${targetName}' is invalid: ${relevant.join("; ")}`,
        );
      }
    }
    const traces = payload.traces ?? [];
    if (traces.length > 0) {
      const traceCheck = verifyOverrideTraces(overrideContract, traces);
      if (!traceCheck.ok) {
        throw new RemakeAssemblyError(
          `Override '${change.id}' for '${targetName}' failed trace check: ${traceCheck.issues.join("; ")}`,
        );
      }
      for (const warning of traceCheck.warnings) {
        warnings.push(`overrides: ${change.id}: ${warning}`);
      }
    }

    ensureLogicFunctionEntry(
      change.targetId,
      assetPath,
      payload.description,
      payload.signature ? [payload.signature] : undefined,
      payload,
    );
    const overrideEntry: RemakeOverride = {
      id: change.targetId,
      targetId: change.targetId,
      name: targetName,
      address: targetAddress,
      ...(payload.signature !== undefined ? { signature: payload.signature } : {}),
      asset: assetPath,
      contract: overrideContract,
      ...(payload.description !== undefined ? { description: payload.description } : {}),
    };
    const overrides = pack.overrides ?? [];
    const existingIndex = overrides.findIndex(
      (entry) =>
        entry.id === overrideEntry.id ||
        entry.targetId === overrideEntry.targetId ||
        (entry.name === overrideEntry.name &&
          entry.address.toLowerCase() === overrideEntry.address.toLowerCase()),
    );
    if (existingIndex >= 0) overrides[existingIndex] = overrideEntry;
    else overrides.push(overrideEntry);
    pack.overrides = overrides;
  };

  /**
   * Применение unified diff (hunks с @@ -a,b +c,d @@) к тексту.
   * Читает ровно old/new-счётчики хунка, сверяет контекст/удаляемые строки с оригиналом,
   * корректно обрабатывает завершающий перевод строки и однострочный/многохуковый diff.
   */
  const applyUnifiedDiff = (original: string, patch: string): string => {
    const sourceLines = original.split("\n");
    const patchLines = patch.split("\n");
    if (patchLines.length > 0 && patchLines[patchLines.length - 1] === "") patchLines.pop();
    const hunks: Array<{
      oldStart: number;
      oldCount: number;
      newCount: number;
      oldLines: string[];
      newLines: string[];
    }> = [];
    let index = 0;
    let seenHunk = false;
    while (index < patchLines.length) {
      const header = patchLines[index];
      if (header.startsWith("@@")) {
        seenHunk = true;
        const match = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/.exec(header);
        if (!match) throw new RemakeAssemblyError(`Invalid unified diff hunk header: ${header}`);
        const oldStart = Number(match[1]);
        const oldCount = match[2] !== undefined ? Number(match[2]) : 1;
        const newCount = match[4] !== undefined ? Number(match[4]) : 1;
        index++;
        const oldLines: string[] = [];
        const newLines: string[] = [];
        while (oldLines.length < oldCount || newLines.length < newCount) {
          if (index >= patchLines.length) {
            throw new RemakeAssemblyError(
              `Unified diff hunk is truncated at line ${oldStart}: expected ${oldCount}/${newCount} lines`,
            );
          }
          const line = patchLines[index++];
          if (line.startsWith("\\")) continue;
          if (line.length === 0) {
            // Некоторые редакторы опускают пробел у пустой контекстной строки.
            if (oldLines.length < oldCount) oldLines.push("");
            if (newLines.length < newCount) newLines.push("");
            continue;
          }
          const prefix = line[0];
          const content = line.slice(1);
          if (prefix === " ") {
            if (oldLines.length >= oldCount || newLines.length >= newCount) {
              throw new RemakeAssemblyError(`Unified diff hunk has extra context lines at line ${oldStart}`);
            }
            oldLines.push(content);
            newLines.push(content);
          } else if (prefix === "-") {
            if (oldLines.length >= oldCount) {
              throw new RemakeAssemblyError(`Unified diff hunk has extra removed lines at line ${oldStart}`);
            }
            oldLines.push(content);
          } else if (prefix === "+") {
            if (newLines.length >= newCount) {
              throw new RemakeAssemblyError(`Unified diff hunk has extra added lines at line ${oldStart}`);
            }
            newLines.push(content);
          } else {
            throw new RemakeAssemblyError(`Invalid unified diff line: ${line}`);
          }
        }
        while (index < patchLines.length && patchLines[index].startsWith("\\")) index++;
        hunks.push({ oldStart, oldCount, newCount, oldLines, newLines });
        continue;
      }
      if (header.startsWith("\\")) {
        index++;
        continue;
      }
      if (header === "" || (!seenHunk && (header.startsWith("---") || header.startsWith("+++") || header.startsWith("diff ") || header.startsWith("index ")))) {
        index++;
        continue;
      }
      if (seenHunk && (header.startsWith("---") || header.startsWith("+++") || header.startsWith("diff "))) {
        throw new RemakeAssemblyError("Multi-file unified diff is not supported");
      }
      if (seenHunk) {
        throw new RemakeAssemblyError(`Unexpected unified diff line outside hunk: ${header}`);
      }
      index++;
    }
    if (hunks.length === 0) throw new RemakeAssemblyError("Unified diff contains no hunks");
    let result = [...sourceLines];
    let offset = 0;
    for (const hunk of hunks) {
      const startIndex = hunk.oldStart === 0 ? 0 : hunk.oldStart - 1 + offset;
      if (startIndex < 0 || startIndex + hunk.oldCount > result.length) {
        throw new RemakeAssemblyError(`Unified diff hunk out of range at line ${hunk.oldStart}`);
      }
      for (let lineOffset = 0; lineOffset < hunk.oldCount; lineOffset++) {
        if (result[startIndex + lineOffset] !== hunk.oldLines[lineOffset]) {
          throw new RemakeAssemblyError(
            `Unified diff context mismatch at line ${hunk.oldStart + lineOffset}: expected ${JSON.stringify(hunk.oldLines[lineOffset])}, got ${JSON.stringify(result[startIndex + lineOffset])}`,
          );
        }
      }
      result.splice(startIndex, hunk.oldCount, ...hunk.newLines);
      offset += hunk.newLines.length - hunk.oldCount;
    }
    return result.join("\n");
  };

  const applyPatchChange = (change: ProjectPatchChange): void => {
    let assetPath: string;
    const directAsset = findAssetById(change.targetId);
    if (directAsset) assetPath = directAsset.asset.path;
    else assetPath = resolveFunctionAssetPath(change.targetId);
    const existing = findAssetByPath(assetPath);
    if (!existing) throw new RemakeAssemblyError(`Patch target asset is missing: ${assetPath}`);
    const current = files.get(assetPath);
    if (!current) throw new RemakeAssemblyError(`Patch target asset buffer is missing: ${assetPath}`);
    const original = current.toString("utf-8");
    const patched =
      change.format === "diff" ? applyUnifiedDiff(original, change.patch) : change.patch;
    ensureAsset(assetPath, existing.asset.kind, existing.asset.mediaType, Buffer.from(patched, "utf-8"));
  };

  const applyNewChange = (change: ProjectNewChange): void => {
    const definition = change.item.definition;
    const targetValue = change.targetId.includes(":")
      ? change.targetId.slice(change.targetId.indexOf(":") + 1)
      : change.targetId;
    switch (change.item.type) {
      case "asset": {
        const assetPath = definition.path;
        const mediaType = definition.mediaType;
        const dataBase64 = definition.dataBase64;
        if (typeof assetPath !== "string" || typeof mediaType !== "string" || typeof dataBase64 !== "string") {
          throw new RemakeAssemblyError(
            `New asset '${change.targetId}' requires definition.path, definition.mediaType and definition.dataBase64`,
          );
        }
        if (!isSafeRemakeAssetPath(assetPath)) {
          throw new RemakeAssemblyError(`New asset '${change.targetId}' has unsafe path '${assetPath}'`);
        }
        if (findAssetByPath(assetPath)) {
          throw new RemakeAssemblyError(`New asset path '${assetPath}' already exists`);
        }
        const buffer = decodeBase64(dataBase64, `new asset '${change.targetId}'`);
        const kind = typeof definition.kind === "string" ? definition.kind : "other";
        ensureAsset(assetPath, kind as RemakeAsset["kind"], mediaType as RemakeAsset["mediaType"], buffer);
        return;
      }
      case "scene": {
        const id = typeof definition.id === "string" ? definition.id : targetValue;
        const scene = { ...cloneJson(definition), id };
        pack.scenes.push(scene as unknown as RemakePack["scenes"][number]);
        return;
      }
      case "level": {
        const id = typeof definition.id === "string" ? definition.id : targetValue;
        pack.levels.push({ ...cloneJson(definition), id } as unknown as RemakePack["levels"][number]);
        return;
      }
      case "palette": {
        const id = typeof definition.id === "string" ? definition.id : targetValue;
        pack.palettes.push({ ...cloneJson(definition), id } as unknown as RemakePack["palettes"][number]);
        return;
      }
      case "sprite": {
        const id = typeof definition.id === "string" ? definition.id : targetValue;
        pack.sprites.push({ ...cloneJson(definition), id } as unknown as RemakePack["sprites"][number]);
        return;
      }
      case "function": {
        const fn = { ...cloneJson(definition) } as unknown as RemakeLogicFunction;
        if (!fn.name) fn.name = targetValue;
        if (!fn.address) fn.address = "0x000000";
        if (!fn.endAddress) fn.endAddress = fn.address;
        if (!Array.isArray(fn.signatures)) fn.signatures = [];
        if (!Array.isArray(fn.warnings)) fn.warnings = [];
        if (typeof fn.asset === "string" && !findAssetByPath(fn.asset)) {
          // Если функция задана кодом, создаём TS-ассет автоматически.
          if (typeof definition.code === "string") {
            ensureAsset(fn.asset, "logic", "text/plain", Buffer.from(definition.code, "utf-8"));
          } else {
            throw new RemakeAssemblyError(`New function '${change.targetId}' references missing asset '${fn.asset}'`);
          }
        }
        pack.logic.functions.push(fn);
        return;
      }
      case "data": {
        const op =
          definition.op === "set" || definition.op === "patch" || definition.op === "delete"
            ? definition.op
            : "set";
        if (
          typeof definition.targetId === "string" &&
          (op === "delete" || typeof definition.value !== "undefined")
        ) {
          const simulated = {
            id: change.id,
            targetId: definition.targetId,
            op,
            ...(typeof definition.path === "string" ? { path: definition.path } : {}),
            ...(op !== "delete" ? { value: definition.value } : {}),
          } as unknown as ProjectDataChange;
          applyDataChange(simulated);
          return;
        }
        warnings.push(
          `new item '${change.targetId}' (type 'data') has no targetId/value and was skipped in Remake Pack v1`,
        );
        return;
      }
      case "entity":
      case "hook":
      case "mechanic":
      case "other":
        warnings.push(
          `new item '${change.targetId}' (type '${change.item.type}') is kept in project markup and has no Remake Pack v1 representation`,
        );
        return;
    }
  };

  const appliedKeys = new Set(
    plan.applied.map((entry) => `${entry.layerId}|${entry.changeId}`),
  );
  let appliedChanges = 0;
  if (project) {
    const activeLayers = sortProjectLayers(project.layers.filter((layer) => layer.enabled));
    for (const layer of activeLayers) {
      for (const change of layer.changes) {
        if (!appliedKeys.has(`${layer.id}|${change.id}`)) continue;
        const layerKind: ProjectLayer["kind"] = layer.kind;
        switch (layerKind) {
          case "assets":
            applyAssetChange(change as ProjectAssetChange);
            break;
          case "data":
            applyDataChange(change as ProjectDataChange);
            break;
          case "bindings":
            applyBindingChange(change as ProjectBindingChange);
            break;
          case "hooks":
            applyHookChange(change as ProjectHookChange);
            break;
          case "overrides":
            applyOverrideChange(change as ProjectOverrideChange);
            break;
          case "patches":
            applyPatchChange(change as ProjectPatchChange);
            break;
          case "new":
            applyNewChange(change as ProjectNewChange);
            break;
        }
        appliedChanges++;
      }
    }
  }

  // Финальные ассеты: порядок как в assetList; байты всех заявленных ассетов должны существовать.
  pack.assets = assetList.map((record) => record.asset);
  for (const asset of pack.assets) {
    if (!files.has(asset.path)) {
      throw new RemakeAssemblyError(`Asset file was not materialized: ${asset.path}`);
    }
  }
  // Отбрасываем файлы, не входящие в итоговый pack.assets.
  const finalPaths = new Set(pack.assets.map((asset) => asset.path));
  for (const key of [...files.keys()]) {
    if (!finalPaths.has(key)) files.delete(key);
  }

  // Этап 8.6: разметка hooks (Base Pack + Project) попадает в pack.mods.hooks —
  // SDK v0 компилирует обработчики в бандл на сборке; runtime не выполняет eval.
  const modHooks: RemakeModHook[] = [];
  for (const [id, hook] of markupHooks) {
    const handler =
      typeof hook.handler === "string" && hook.handler.length > 0 ? hook.handler : undefined;
    const asset = typeof hook.asset === "string" ? hook.asset : undefined;
    if (handler === undefined && asset === undefined) {
      warnings.push(`hook '${id}' has no handler or asset and cannot be executed by SDK v0; skipped`);
      continue;
    }
    if (asset !== undefined && !findAssetByPath(asset)) {
      throw new RemakeAssemblyError(`Hook '${id}' references unknown asset '${asset}'`);
    }
    const rawKind = hook.kind;
    const kind: RemakeModHook["kind"] =
      rawKind === "after" || rawKind === "replace" || rawKind === "before" ? rawKind : "before";
    modHooks.push({
      id,
      name: typeof hook.name === "string" ? hook.name : "",
      point: typeof hook.point === "string" ? hook.point : "",
      kind,
      ...(typeof hook.targetId === "string" ? { targetId: hook.targetId } : {}),
      ...(typeof hook.signature === "string" ? { signature: hook.signature } : {}),
      ...(typeof hook.description === "string" ? { description: hook.description } : {}),
      ...(handler !== undefined ? { handler } : {}),
      ...(asset !== undefined ? { asset } : {}),
    });
  }
  if (modHooks.length > 0) {
    pack.mods = { hooks: modHooks, warnings: [] };
  } else if (pack.mods !== undefined) {
    delete pack.mods;
  }

  // Этап 13.2: действующие bindings из разметки (Base + Project) проецируются в
  // Remake Pack.bindings для Runtime: только поддерживаемые виды и с проверкой ссылок.
  // Метаданные-only привязки (без sourceId) и memory/logic/hud/other остаются в markup.
  const runtimeBindings: RemakeBinding[] = [];
  for (const [bindingId, raw] of markupBindings) {
    const kind = raw.kind;
    if (typeof kind !== "string" || !(REMAKE_BINDING_KINDS as readonly string[]).includes(kind)) {
      continue;
    }
    const targetId = raw.targetId;
    const sourceId = raw.sourceId;
    if (typeof targetId !== "string" || typeof sourceId !== "string") continue;
    const splitId = (id: string): { prefix: string; value: string } => {
      const separator = id.indexOf(":");
      return { prefix: id.slice(0, separator), value: id.slice(separator + 1) };
    };
    const target = splitId(targetId);
    const source = splitId(sourceId);
    const fail = (message: string): never => {
      throw new RemakeAssemblyError(`Binding '${bindingId}': ${message}`);
    };
    switch (kind) {
      case "entity": {
        if (target.prefix !== "entity") {
          fail(`entity target requires 'entity:<type|id>', got '${targetId}'`);
        }
        if (source.prefix !== "sprite" || !pack.sprites.some((sprite) => sprite.id === source.value)) {
          fail(`unknown sprite source '${sourceId}'`);
        }
        break;
      }
      case "sprite": {
        if (target.prefix !== "sprite" || !pack.sprites.some((sprite) => sprite.id === target.value)) {
          fail(`unknown sprite target '${targetId}'`);
        }
        if (source.prefix !== "sprite" || !pack.sprites.some((sprite) => sprite.id === source.value)) {
          fail(`unknown sprite source '${sourceId}'`);
        }
        break;
      }
      case "scene": {
        if (target.prefix !== "scene" || !pack.scenes.some((scene) => scene.id === target.value)) {
          fail(`unknown scene target '${targetId}'`);
        }
        if (source.prefix !== "scene" || !pack.scenes.some((scene) => scene.id === source.value)) {
          fail(`unknown scene source '${sourceId}'`);
        }
        break;
      }
      case "palette": {
        if (
          target.prefix !== "palette" ||
          (target.value !== "vdp" && !pack.palettes.some((palette) => palette.id === target.value))
        ) {
          fail(`unknown palette target '${targetId}'`);
        }
        if (source.prefix !== "palette" || !pack.palettes.some((palette) => palette.id === source.value)) {
          fail(`unknown palette source '${sourceId}'`);
        }
        break;
      }
      case "sound": {
        const trackPair =
          target.prefix === "track" &&
          source.prefix === "track" &&
          pack.audio.tracks.some((track) => track.id === target.value) &&
          pack.audio.tracks.some((track) => track.id === source.value);
        const sfxPair =
          target.prefix === "sfx" &&
          source.prefix === "sfx" &&
          pack.audio.sfx.some((event) => event.id === target.value) &&
          pack.audio.sfx.some((event) => event.id === source.value);
        if (!trackPair && !sfxPair) {
          fail(`sound binding requires declared track:<id>→track:<id> or sfx:<id>→sfx:<id> ('${targetId}' → '${sourceId}')`);
        }
        break;
      }
    }
    runtimeBindings.push({
      id: bindingId,
      kind: kind as RemakeBinding["kind"],
      targetId,
      sourceId,
      ...(typeof raw.address === "string"
        ? { address: raw.address as RemakeBinding["address"] }
        : {}),
      ...(typeof raw.description === "string" ? { description: raw.description } : {}),
    });
  }
  if (runtimeBindings.length > 0) {
    pack.bindings = runtimeBindings;
  } else if (pack.bindings !== undefined) {
    delete pack.bindings;
  }

  pack.warnings = [...pack.warnings, ...warnings];
  const validated = parseRemakePack(pack);

  return {
    pack: validated,
    files,
    plan,
    report: {
      appliedChanges,
      skippedChanges: plan.skipped.length,
      warnings,
      markup: {
        bindings: [...markupBindings.values()],
        hooks: [...markupHooks.values()],
      },
      overrides: validated.overrides ?? [],
    },
  };
}
