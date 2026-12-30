// Этап 13.4: редакторы Studio (палитры/спрайты/уровни/звук) как слои Project.
// База неизменяема: каждая правка создаёт/обновляет change в слое Project и
// пересчитывает contentHash через StudioProjectSession.

import * as crypto from "crypto";
import { z } from "zod";
import {
  parseSpriteAtlas,
  type RemakePack,
  type SpriteAtlas,
} from "@ai-gen-reverser/contracts/remake-pack.js";
import type { BasePack } from "@ai-gen-reverser/contracts/base-pack.js";
import {
  parseLevel,
  type LevelAsset,
} from "@ai-gen-reverser/contracts/remake-pack.js";
import {
  GAME_MODEL_MAX_JSON_BYTES,
  validateGameModel,
  type GameModel,
} from "@ai-gen-reverser/contracts/game-model.js";
import {
  patchExportsFunction,
  createUnifiedDiff,
  resolvePatchTarget,
} from "@ai-gen-reverser/contracts/project-patches.js";
import {
  inferFunctionContractFromSource,
  normalizeFunctionContract,
} from "@ai-gen-reverser/contracts/function-contracts.js";
import type {
  Project,
  ProjectAssetChange,
  ProjectBindingChange,
  ProjectDataChange,
  ProjectLayer,
  ProjectOverrideChange,
  ProjectPatchChange,
  ProjectProvenance,
} from "@ai-gen-reverser/contracts/project.js";
import {
  StudioProjectSession,
  createStudioProject,
  openStudioProject,
} from "./project-session.js";
import { applyStudioProjectPreview } from "./studio-preview.js";

const hexColorSchema = z.string().regex(/^#[0-9a-fA-F]{6}$/, "expected #RRGGBB color");
const identifierSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "invalid identifier");
const stableIdSchema = z
  .string()
  .min(3)
  .max(192)
  .regex(/^[a-z][a-z0-9-]*(?::[A-Za-z0-9][A-Za-z0-9._-]*)+$/, "expected stable id '<kind>:<value>'");
const intSchema = z.number().int();

const spritePropertiesSchema = z.object({
  paletteId: identifierSchema.nullable().optional(),
  width: z.number().int().min(1).max(8192).optional(),
  height: z.number().int().min(1).max(8192).optional(),
  animations: z.array(identifierSchema).max(128).optional(),
});

export const studioEditSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("palette-color"),
    paletteId: identifierSchema,
    line: intSchema.min(0).max(15),
    index: intSchema.min(0).max(15),
    color: hexColorSchema,
  }),
  z.object({
    type: z.literal("sprite-properties"),
    spriteId: identifierSchema,
    properties: spritePropertiesSchema,
  }),
  z.object({
    type: z.literal("sprite-frame"),
    spriteId: identifierSchema,
    frameId: identifierSchema,
    x: intSchema.min(0).max(8192),
    y: intSchema.min(0).max(8192),
    width: z.number().int().min(1).max(1024),
    height: z.number().int().min(1).max(1024),
    originX: intSchema.min(-4096).max(4096),
    originY: intSchema.min(-4096).max(4096),
  }),
  z.object({
    type: z.literal("sprite-animation-duration"),
    spriteId: identifierSchema,
    animation: identifierSchema,
    frameIndex: intSchema.min(0).max(1024),
    durationMs: z.number().positive().max(600000),
  }),
  z.object({
    type: z.literal("level-cell"),
    levelId: identifierSchema,
    layerIndex: intSchema.min(0).max(31),
    x: intSchema.min(0).max(511),
    y: intSchema.min(0).max(511),
    word: intSchema.min(0).max(0xffff),
  }),
  z.object({
    type: z.literal("level-tile-pixel"),
    levelId: identifierSchema,
    tileIndex: intSchema.min(0).max(4095),
    x: intSchema.min(0).max(63),
    y: intSchema.min(0).max(63),
    colorIndex: intSchema.min(0).max(15),
  }),
  z.object({
    type: z.literal("level-palette-color"),
    levelId: identifierSchema,
    line: intSchema.min(0).max(3),
    index: intSchema.min(0).max(15),
    color: hexColorSchema,
  }),
  z.object({
    type: z.literal("level-spawn"),
    levelId: identifierSchema,
    x: intSchema.min(-4096).max(8192),
    y: intSchema.min(-4096).max(8192),
  }),
  z.object({
    type: z.literal("track-title"),
    trackId: identifierSchema,
    title: z.string().min(1).max(160).nullable(),
  }),
  z.object({
    type: z.literal("track-loop"),
    trackId: identifierSchema,
    loop: z.boolean().nullable(),
  }),
  z.object({
    type: z.literal("track-duration"),
    trackId: identifierSchema,
    durationSeconds: z.number().nonnegative().max(86400).nullable(),
  }),
  z.object({
    type: z.literal("text-value"),
    textId: identifierSchema,
    text: z.string().max(2048),
  }),
  z.object({
    type: z.literal("binding-set"),
    bindingId: stableIdSchema,
    kind: z.literal("sound"),
    targetId: stableIdSchema,
    sourceId: stableIdSchema,
    description: z.string().min(1).max(512).optional(),
  }),
  z.object({
    type: z.literal("binding-remove"),
    bindingId: stableIdSchema,
  }),
  // Этап 17.6: структурированные правки игровой модели (логики) без ручного
  // редактирования сгенерированного кода; сохраняются как diff-патч в слое patches.
  z.object({
    type: z.literal("logic-mission-variable"),
    missionId: identifierSchema,
    name: identifierSchema,
    value: z.number().finite().min(-1_000_000_000).max(1_000_000_000).nullable(),
  }),
  z.object({
    type: z.literal("logic-objective-amount"),
    missionId: identifierSchema,
    objectiveId: identifierSchema,
    amount: z.number().finite().min(0).max(1_000_000_000),
  }),
  z.object({
    type: z.literal("logic-condition-number"),
    missionId: identifierSchema,
    outcome: z.enum(["victory", "defeat"]),
    conditionKind: z.enum([
      "entityDefeated",
      "entityAlive",
      "entityInZone",
      "resourceAtLeast",
      "resourceCollected",
      "entitiesBuilt",
      "timeElapsed",
      "variable",
    ]),
    value: z.number().finite().min(-1_000_000_000).max(1_000_000_000),
  }),
  z.object({
    type: z.literal("logic-resource"),
    resourceId: identifierSchema,
    field: z.enum(["initial", "max"]),
    value: z.number().int().min(0).max(1_000_000_000).nullable(),
  }),
  z.object({
    type: z.literal("logic-type-stat"),
    kind: z.enum(["unit", "building"]),
    typeId: identifierSchema,
    field: z.enum([
      "hp",
      "speed",
      "attackRange",
      "buildTimeMs",
      "damage",
      "armor",
      "reloadTicks",
      "cost",
      "incomePerSecond",
      "storage",
    ]),
    resource: identifierSchema.optional(),
    value: z.number().finite().min(-1_000_000_000).max(1_000_000_000).nullable(),
  }),
  z.object({
    type: z.literal("logic-script-value"),
    missionId: identifierSchema,
    scriptId: identifierSchema,
    actionIndex: intSchema.min(0).max(15),
    field: z.enum(["value", "amount", "text", "atMs", "everyMs", "maxRuns"]),
    value: z.union([
      z.number().finite().min(-1_000_000_000).max(1_000_000_000),
      z.string().min(1).max(256),
    ]),
  }),
  // Этап 17.6: overrides — замена открытой функции проекта своей реализацией
  // (не редактирование сгенерированного ассета: код хранится в слое overrides).
  z.object({
    type: z.literal("logic-override-set"),
    targetId: stableIdSchema,
    name: identifierSchema.optional(),
    address: z.string().regex(/^0x[0-9a-fA-F]{1,8}$/, "expected hex address").optional(),
    code: z.string().min(1).max(20_000),
    signature: z.string().min(1).max(256).optional(),
    description: z.string().min(1).max(512).optional(),
  }),
  z.object({
    type: z.literal("logic-override-remove"),
    targetId: stableIdSchema,
  }),
]);

export type StudioEdit = z.infer<typeof studioEditSchema>;

export interface ApplyStudioEditInput {
  base: BasePack;
  project?: Project | null;
  edit: StudioEdit;
  /** Текущее состояние предпросмотра (pack + байты ассетов). */
  pack: RemakePack;
  assets: ReadonlyMap<string, Buffer>;
  /** Этап 17.6: чистые байты Base Pack (для diff-патчей логики и сухого прогона). */
  baseAssets?: ReadonlyMap<string, Buffer>;
  /** Этап 13.6: происхождение правки (например, llm/studio-assistant для ассистента). */
  provenance?: ProjectProvenance;
}

export interface ApplyStudioEditResult {
  project: Project;
  layerId: string;
  layerKind: "data" | "assets" | "bindings" | "patches" | "overrides";
  changeId: string;
  createdProject: boolean;
  createdLayer: boolean;
}

export class StudioEditError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StudioEditError";
  }
}

export function parseStudioEdit(input: unknown): StudioEdit {
  const parsed = studioEditSchema.safeParse(input);
  if (!parsed.success) {
    const issues = parsed.error.issues.map(
      (issue) => `${issue.path.length > 0 ? issue.path.join(".") : "(root)"}: ${issue.message}`,
    );
    throw new StudioEditError(`Invalid Studio edit: ${issues.join("; ")}`);
  }
  return parsed.data;
}

function shortHash(input: string): string {
  return crypto.createHash("sha256").update(input).digest("hex").slice(0, 16);
}

function changeId(kind: string, targetId: string, path?: string): string {
  return `change:studio-${kind}-${shortHash(path ? `${targetId}:${path}` : targetId)}`;
}

function layerIdFor(
  kind: "data" | "assets" | "bindings" | "patches" | "overrides",
  area: string,
): string {
  if (kind === "patches") return "layer:studio-logic-patch";
  if (kind === "overrides") return "layer:studio-logic-override";
  return `layer:studio-${kind === "assets" ? "assets" : area}`;
}

const LAYER_NAMES: Record<string, string> = {
  palette: "Studio palettes",
  sprite: "Studio sprites",
  level: "Studio levels",
  sound: "Studio sound",
  text: "Studio texts",
  bindings: "Studio bindings",
  assets: "Studio assets",
  logic: "Studio logic",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function findAssetByPath(base: BasePack, assetPath: string) {
  return base.assets.find((asset) => asset.path === assetPath);
}

function readJsonAsset(assets: ReadonlyMap<string, Buffer>, assetPath: string): unknown {
  const buffer = assets.get(assetPath);
  if (!buffer) throw new StudioEditError(`Asset '${assetPath}' is missing`);
  try {
    return JSON.parse(buffer.toString("utf-8"));
  } catch (error) {
    throw new StudioEditError(
      `Asset '${assetPath}' is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function makeAssetReplacementChange(
  base: BasePack,
  assetPath: string,
  doc: unknown,
): ProjectAssetChange {
  const asset = findAssetByPath(base, assetPath);
  if (!asset) throw new StudioEditError(`Asset '${assetPath}' is not declared in base assets`);
  const buffer = Buffer.from(`${JSON.stringify(doc, null, 2)}\n`, "utf-8");
  return {
    id: changeId("assets", asset.id, assetPath),
    targetId: asset.id,
    op: "replace",
    asset: {
      path: asset.path,
      kind: asset.kind,
      mediaType: asset.mediaType,
      bytes: buffer.length,
      sha256: crypto.createHash("sha256").update(buffer).digest("hex"),
      dataBase64: buffer.toString("base64"),
    },
  };
}

interface EditPlan {
  area: "palette" | "sprite" | "level" | "sound" | "text" | "bindings" | "assets" | "logic";
  layerKind: "data" | "assets" | "bindings" | "patches" | "overrides";
  changes: Array<
    | ProjectDataChange
    | ProjectAssetChange
    | ProjectBindingChange
    | ProjectPatchChange
    | ProjectOverrideChange
  >;
  /** Изменения, которые нужно убрать из слоя (откат правки к базе). */
  removedChangeIds?: string[];
}

function loadLevel(
  pack: RemakePack,
  assets: ReadonlyMap<string, Buffer>,
  levelId: string,
): { level: LevelAsset; assetPath: string } {
  const entry = pack.levels.find((item) => item.id === levelId);
  if (!entry) throw new StudioEditError(`Unknown level '${levelId}'`);
  const doc = readJsonAsset(assets, entry.asset);
  let level: LevelAsset;
  try {
    level = parseLevel(doc);
  } catch (error) {
    throw new StudioEditError(
      `Level asset '${entry.asset}' is invalid: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return { level, assetPath: entry.asset };
}

function planSpriteAtlasEdit(
  input: ApplyStudioEditInput,
  edit: Extract<StudioEdit, { type: "sprite-frame" | "sprite-animation-duration" }>,
): EditPlan {
  const sprite = input.pack.sprites.find((item) => item.id === edit.spriteId);
  if (!sprite) throw new StudioEditError(`Unknown sprite '${edit.spriteId}'`);
  const doc = readJsonAsset(input.assets, sprite.metadata);
  let atlas: SpriteAtlas;
  try {
    atlas = parseSpriteAtlas(doc);
  } catch (error) {
    throw new StudioEditError(
      `Sprite metadata '${sprite.metadata}' is invalid: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (edit.type === "sprite-frame") {
    const frame = atlas.frames.find((item) => item.id === edit.frameId);
    if (!frame) throw new StudioEditError(`Unknown sprite frame '${edit.frameId}' in '${edit.spriteId}'`);
    if (edit.x + edit.width > atlas.imageWidth || edit.y + edit.height > atlas.imageHeight) {
      throw new StudioEditError(
        `Frame '${edit.frameId}' exceeds atlas bounds ${atlas.imageWidth}x${atlas.imageHeight}`,
      );
    }
    frame.x = edit.x;
    frame.y = edit.y;
    frame.width = edit.width;
    frame.height = edit.height;
    frame.originX = edit.originX;
    frame.originY = edit.originY;
  } else {
    const animation = atlas.animations[edit.animation];
    if (!animation) throw new StudioEditError(`Unknown animation '${edit.animation}' in '${edit.spriteId}'`);
    const frame = animation.frames[edit.frameIndex];
    if (!frame) {
      throw new StudioEditError(
        `Animation '${edit.animation}' has no frame index ${edit.frameIndex}`,
      );
    }
    frame.durationMs = edit.durationMs;
  }
  let validated: SpriteAtlas;
  try {
    validated = parseSpriteAtlas(atlas);
  } catch (error) {
    throw new StudioEditError(
      `Sprite metadata '${sprite.metadata}' is invalid after edit: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return {
    area: "assets",
    layerKind: "assets",
    changes: [makeAssetReplacementChange(input.base, sprite.metadata, validated)],
  };
}

type JsonObject = Record<string, unknown>;

function isJsonObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function requireJsonObject(value: unknown, label: string): JsonObject {
  if (!isJsonObject(value)) throw new StudioEditError(`${label} must be an object`);
  return value;
}

function requireNumber(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new StudioEditError(`${label} must be a finite number`);
  }
  return value;
}

interface LogicEditState {
  doc: JsonObject;
  assetPath: string;
  assetId: string;
  baseText: string;
}

function loadLogicDocument(input: ApplyStudioEditInput): LogicEditState {
  const pack = input.pack;
  if (!pack.gameModel) {
    throw new StudioEditError("Game model is not available (pack.gameModel is missing)");
  }
  const assetPath = pack.gameModel;
  const asset = input.base.assets.find((entry) => entry.path === assetPath);
  if (!asset) {
    throw new StudioEditError(`Game model asset '${assetPath}' is not declared in base assets`);
  }
  const current = input.assets.get(assetPath);
  if (!current) {
    throw new StudioEditError(`Game model asset '${assetPath}' is missing in preview assets`);
  }
  if (current.length > GAME_MODEL_MAX_JSON_BYTES) {
    throw new StudioEditError(
      `Game model asset '${assetPath}' exceeds ${GAME_MODEL_MAX_JSON_BYTES} bytes`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(current.toString("utf-8"));
  } catch (error) {
    throw new StudioEditError(
      `Game model asset '${assetPath}' is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const doc = requireJsonObject(parsed, `Game model asset '${assetPath}'`);
  const before = validateGameModel(doc);
  if (!before.success) {
    throw new StudioEditError(
      `Game model is invalid before edit: ${before.errors.slice(0, 5).join("; ")}`,
    );
  }
  const baseBuffer = input.baseAssets?.get(assetPath);
  if (!baseBuffer) {
    throw new StudioEditError(
      "Logic edit requires baseAssets of the Base Pack (clean base asset bytes)",
    );
  }
  if (baseBuffer.length > GAME_MODEL_MAX_JSON_BYTES) {
    throw new StudioEditError(
      `Base game model asset '${assetPath}' exceeds ${GAME_MODEL_MAX_JSON_BYTES} bytes`,
    );
  }
  return { doc, assetPath, assetId: asset.id, baseText: baseBuffer.toString("utf-8") };
}

function finalizeLogicPlan(state: LogicEditState, input: ApplyStudioEditInput): EditPlan {
  const validation = validateGameModel(state.doc);
  if (!validation.success) {
    throw new StudioEditError(
      `Logic edit produces an invalid game model: ${validation.errors.slice(0, 5).join("; ")}`,
    );
  }
  const nextText = `${JSON.stringify(state.doc, null, 2)}\n`;
  if (nextText.length > GAME_MODEL_MAX_JSON_BYTES) {
    throw new StudioEditError(
      `Logic edit game model exceeds ${GAME_MODEL_MAX_JSON_BYTES} bytes`,
    );
  }
  const targetChangeId = changeId("logic", state.assetId);
  const layerId = layerIdFor("patches", "logic");
  const existingStudioChange = input.project?.layers
    .find((layer) => layer.id === layerId && layer.kind === "patches")
    ?.changes.find((change) => change.id === targetChangeId);
  const patch = createUnifiedDiff(state.baseText, nextText);
  if (patch.length === 0) {
    // Возврат поля к значению базы (или удаление добавленной Studio переменной)
    // не ошибка: откатываем только собственную change слоя patches, не трогая
    // чужие/ручные change на том же ассете.
    if (existingStudioChange !== undefined) {
      return {
        area: "logic",
        layerKind: "patches",
        changes: [],
        removedChangeIds: [targetChangeId],
      };
    }
    throw new StudioEditError("Logic edit does not change the game model");
  }
  if (patch.length > GAME_MODEL_MAX_JSON_BYTES * 2) {
    throw new StudioEditError("Logic edit diff is too large");
  }
  return {
    area: "logic",
    layerKind: "patches",
    changes: [
      {
        id: targetChangeId,
        targetId: state.assetId,
        format: "diff",
        patch,
      },
    ],
  };
}

function missionObject(doc: JsonObject, missionId: string): JsonObject {
  const missions = requireJsonObject(doc.missions, "game model missions");
  const mission = missions[missionId];
  if (!isJsonObject(mission)) throw new StudioEditError(`Unknown mission '${missionId}'`);
  return mission;
}

const CONDITION_NUMBER_FIELD: Record<string, string> = {
  entityDefeated: "count",
  entityAlive: "atLeast",
  entityInZone: "atLeast",
  resourceAtLeast: "amount",
  resourceCollected: "amount",
  entitiesBuilt: "count",
  timeElapsed: "ms",
  variable: "value",
};

function planLogicModelEdit(input: ApplyStudioEditInput, edit: StudioEdit): EditPlan {
  if (
    edit.type !== "logic-mission-variable" &&
    edit.type !== "logic-objective-amount" &&
    edit.type !== "logic-condition-number" &&
    edit.type !== "logic-resource" &&
    edit.type !== "logic-type-stat" &&
    edit.type !== "logic-script-value"
  ) {
    throw new StudioEditError(`Unsupported logic edit '${edit.type}'`);
  }
  const state = loadLogicDocument(input);
  const doc = state.doc;
  switch (edit.type) {
    case "logic-mission-variable": {
      const mission = missionObject(doc, edit.missionId);
      const existing = mission.variables;
      if (edit.value === null) {
        if (!isJsonObject(existing) || !Object.hasOwn(existing, edit.name)) {
          throw new StudioEditError(
            `Mission '${edit.missionId}' has no variable '${edit.name}'`,
          );
        }
        delete existing[edit.name];
      } else {
        const variables = isJsonObject(existing) ? existing : {};
        variables[edit.name] = edit.value;
        mission.variables = variables;
      }
      return finalizeLogicPlan(state, input);
    }
    case "logic-objective-amount": {
      const mission = missionObject(doc, edit.missionId);
      if (!Array.isArray(mission.objectives)) {
        throw new StudioEditError(`Mission '${edit.missionId}' has no objectives`);
      }
      const objective = mission.objectives.find(
        (entry): entry is JsonObject => isJsonObject(entry) && entry.id === edit.objectiveId,
      );
      if (!objective) {
        throw new StudioEditError(
          `Mission '${edit.missionId}' has no objective '${edit.objectiveId}'`,
        );
      }
      const condition = objective.condition;
      if (
        !isJsonObject(condition) ||
        (condition.kind !== "resourceAtLeast" && condition.kind !== "resourceCollected")
      ) {
        throw new StudioEditError(
          `Objective '${edit.objectiveId}' condition does not have a resource amount`,
        );
      }
      condition.amount = edit.amount;
      return finalizeLogicPlan(state, input);
    }
    case "logic-condition-number": {
      const mission = missionObject(doc, edit.missionId);
      const outcome = requireJsonObject(
        mission[edit.outcome],
        `Mission '${edit.missionId}' ${edit.outcome}`,
      );
      if (!Array.isArray(outcome.conditions)) {
        throw new StudioEditError(`Mission '${edit.missionId}' ${edit.outcome} has no conditions`);
      }
      const condition = outcome.conditions.find(
        (entry): entry is JsonObject =>
          isJsonObject(entry) && entry.kind === edit.conditionKind,
      );
      if (!condition) {
        throw new StudioEditError(
          `Mission '${edit.missionId}' ${edit.outcome} has no '${edit.conditionKind}' condition`,
        );
      }
      const field = CONDITION_NUMBER_FIELD[edit.conditionKind]!;
      condition[field] = edit.value;
      return finalizeLogicPlan(state, input);
    }
    case "logic-resource": {
      const resources = requireJsonObject(doc.resources, "game model resources");
      const resource = resources[edit.resourceId];
      if (!isJsonObject(resource)) {
        throw new StudioEditError(`Unknown resource '${edit.resourceId}'`);
      }
      if (edit.field === "initial") {
        if (edit.value === null) {
          throw new StudioEditError("Resource 'initial' cannot be deleted");
        }
        resource.initial = edit.value;
      } else if (edit.value === null) {
        delete resource.max;
      } else {
        resource.max = edit.value;
      }
      return finalizeLogicPlan(state, input);
    }
    case "logic-type-stat": {
      const collectionKey = edit.kind === "unit" ? "units" : "buildings";
      const collection = requireJsonObject(doc[collectionKey], `game model ${collectionKey}`);
      const entry = collection[edit.typeId];
      if (!isJsonObject(entry)) {
        throw new StudioEditError(`Unknown ${edit.kind} type '${edit.typeId}'`);
      }
      if (edit.field === "hp") {
        if (edit.value === null) throw new StudioEditError("Type 'hp' cannot be deleted");
        entry.hp = edit.value;
      } else if (edit.field === "speed") {
        if (edit.kind !== "unit") throw new StudioEditError("'speed' is only supported for units");
        if (edit.value === null) throw new StudioEditError("Unit 'speed' cannot be deleted");
        entry.speed = edit.value;
      } else if (edit.field === "attackRange") {
        if (edit.kind !== "unit") {
          throw new StudioEditError("'attackRange' is only supported for units");
        }
        if (edit.value === null) delete entry.attackRange;
        else entry.attackRange = edit.value;
      } else if (edit.field === "buildTimeMs") {
        if (edit.value === null) throw new StudioEditError("'buildTimeMs' cannot be deleted");
        entry.buildTimeMs = edit.value;
      } else if (
        edit.field === "damage" ||
        edit.field === "armor" ||
        edit.field === "reloadTicks"
      ) {
        const stats = isJsonObject(entry.stats) ? entry.stats : {};
        if (edit.value === null) {
          if (!Object.hasOwn(stats, edit.field)) {
            throw new StudioEditError(
              `${edit.kind} '${edit.typeId}' has no stat '${edit.field}'`,
            );
          }
          delete stats[edit.field];
        } else {
          stats[edit.field] = edit.value;
        }
        entry.stats = stats;
      } else if (
        edit.field === "cost" ||
        edit.field === "incomePerSecond" ||
        edit.field === "storage"
      ) {
        if (edit.field !== "cost" && edit.kind !== "building") {
          throw new StudioEditError(`'${edit.field}' is only supported for buildings`);
        }
        const resource = edit.resource;
        if (resource === undefined) {
          throw new StudioEditError(`'${edit.field}' edit requires resource id`);
        }
        const rawRecord = entry[edit.field];
        const record: JsonObject = isJsonObject(rawRecord) ? rawRecord : {};
        if (edit.value === null) {
          if (!Object.hasOwn(record, resource)) {
            throw new StudioEditError(
              `${edit.kind} '${edit.typeId}' has no '${edit.field}' entry for '${resource}'`,
            );
          }
          delete record[resource];
        } else {
          record[resource] = edit.value;
        }
        entry[edit.field] = record;
      }
      return finalizeLogicPlan(state, input);
    }
    case "logic-script-value": {
      const mission = missionObject(doc, edit.missionId);
      if (!Array.isArray(mission.scripts)) {
        throw new StudioEditError(`Mission '${edit.missionId}' has no scripts`);
      }
      const script = mission.scripts.find(
        (entry): entry is JsonObject => isJsonObject(entry) && entry.id === edit.scriptId,
      );
      if (!script) {
        throw new StudioEditError(`Mission '${edit.missionId}' has no script '${edit.scriptId}'`);
      }
      if (edit.field === "atMs") {
        const trigger = requireJsonObject(script.trigger, `Script '${edit.scriptId}' trigger`);
        if (trigger.kind !== "time") {
          throw new StudioEditError(`Script '${edit.scriptId}' trigger is not time-based`);
        }
        trigger.atMs = requireNumber(edit.value, "atMs");
        return finalizeLogicPlan(state, input);
      }
      if (edit.field === "everyMs" || edit.field === "maxRuns") {
        const repeat = script.repeat;
        if (!isJsonObject(repeat)) {
          throw new StudioEditError(`Script '${edit.scriptId}' has no repeat block`);
        }
        repeat[edit.field] = requireNumber(edit.value, edit.field);
        return finalizeLogicPlan(state, input);
      }
      if (!Array.isArray(script.actions)) {
        throw new StudioEditError(`Script '${edit.scriptId}' has no actions`);
      }
      const action = script.actions[edit.actionIndex];
      if (!isJsonObject(action)) {
        throw new StudioEditError(
          `Script '${edit.scriptId}' has no action index ${edit.actionIndex}`,
        );
      }
      if (edit.field === "value") {
        if (action.kind !== "setVariable") {
          throw new StudioEditError(`Action ${edit.actionIndex} is not setVariable`);
        }
        action.value = requireNumber(edit.value, "value");
      } else if (edit.field === "amount") {
        if (action.kind !== "addResource" && action.kind !== "collectResource") {
          throw new StudioEditError(
            `Action ${edit.actionIndex} does not accept amount (kind '${String(action.kind)}')`,
          );
        }
        action.amount = requireNumber(edit.value, "amount");
      } else {
        if (action.kind !== "message") {
          throw new StudioEditError(`Action ${edit.actionIndex} is not message`);
        }
        if (typeof edit.value !== "string" || edit.value.length === 0) {
          throw new StudioEditError("message text must be a non-empty string");
        }
        action.text = edit.value;
      }
      return finalizeLogicPlan(state, input);
    }
    default: {
      const exhaustive: never = edit;
      throw new StudioEditError(`Unsupported logic edit: ${JSON.stringify(exhaustive)}`);
    }
  }
}

function planLogicOverrideEdit(
  input: ApplyStudioEditInput,
  edit: Extract<StudioEdit, { type: "logic-override-set" | "logic-override-remove" }>,
): EditPlan {
  if (edit.type === "logic-override-remove") {
    // Удаляем только change собственного Studio-слоя; ручные/импортированные
    // overrides-слои не трогаем.
    const studioLayer = input.project?.layers.find(
      (layer) => layer.id === layerIdFor("overrides", "logic"),
    );
    const existing =
      studioLayer !== undefined && studioLayer.kind === "overrides"
        ? studioLayer.changes.find(
            (change) =>
              change.id === changeId("override", edit.targetId) ||
              change.targetId === edit.targetId,
          )
        : undefined;
    if (!existing) {
      throw new StudioEditError(`Unknown override '${edit.targetId}'`);
    }
    return {
      area: "logic",
      layerKind: "overrides",
      changes: [],
      removedChangeIds: [...new Set([changeId("override", edit.targetId), existing.id])],
    };
  }
  const target = resolvePatchTarget(input.base, edit.targetId, {
    ...(edit.name !== undefined ? { name: edit.name } : {}),
    ...(edit.address !== undefined ? { address: edit.address } : {}),
  });
  if (!target || target.kind !== "function") {
    throw new StudioEditError(`Unknown override target '${edit.targetId}'`);
  }
  if (!patchExportsFunction(edit.code, target.functionName)) {
    throw new StudioEditError(
      `Override code does not export function '${target.functionName}'`,
    );
  }
  const markupFn = input.base.markup.functions.find(
    (fn) =>
      fn.id === target.functionId ||
      fn.openLogicId === target.openLogicId ||
      fn.name === target.functionName,
  );
  const openFn = input.base.openLogic.functions.find(
    (fn) => fn.id === target.openLogicId || fn.asset === target.assetPath,
  );
  const sourceAssets = input.baseAssets ?? input.assets;
  const baseSource = sourceAssets.get(target.assetPath)?.toString("utf-8");
  const inferredContract =
    baseSource !== undefined
      ? inferFunctionContractFromSource(
          baseSource,
          target.functionName,
          markupFn?.signature ?? openFn?.signature,
        )
      : undefined;
  const contract = normalizeFunctionContract(markupFn?.contract ?? inferredContract ?? {});
  const address = edit.address ?? markupFn?.address ?? openFn?.address ?? target.address;
  const signature = edit.signature ?? markupFn?.signature ?? openFn?.signature;
  return {
    area: "logic",
    layerKind: "overrides",
    changes: [
      {
        id: changeId("override", edit.targetId),
        targetId: edit.targetId,
        op: "replace",
        override: {
          code: edit.code,
          name: target.functionName,
          ...(address !== undefined ? { address } : {}),
          ...(signature !== undefined ? { signature } : {}),
          ...(edit.description !== undefined ? { description: edit.description } : {}),
          contract,
          traces: [],
        },
      },
    ],
  };
}

function planEdit(input: ApplyStudioEditInput): EditPlan {
  const { edit, base, pack, assets } = input;
  switch (edit.type) {
    case "palette-color": {
      const palette = pack.palettes.find((item) => item.id === edit.paletteId);
      if (!palette) throw new StudioEditError(`Unknown palette '${edit.paletteId}'`);
      if (edit.line >= palette.lines.length) {
        throw new StudioEditError(`Palette '${edit.paletteId}' has no line ${edit.line}`);
      }
      const line = palette.lines[edit.line]!;
      if (edit.index >= line.length) {
        throw new StudioEditError(
          `Palette line ${edit.line} of '${edit.paletteId}' has length ${line.length}, index ${edit.index} is out of range`,
        );
      }
      const path = `lines.${edit.line}.${edit.index}`;
      return {
        area: "palette",
        layerKind: "data",
        changes: [
          {
            id: changeId("palette", `palette:${edit.paletteId}`, path),
            targetId: `palette:${edit.paletteId}`,
            op: "set",
            path,
            value: edit.color,
          },
        ],
      };
    }
    case "sprite-properties": {
      const sprite = pack.sprites.find((item) => item.id === edit.spriteId);
      if (!sprite) throw new StudioEditError(`Unknown sprite '${edit.spriteId}'`);
      const props = edit.properties;
      const changes: ProjectDataChange[] = [];
      const targetId = `sprite:${edit.spriteId}`;
      if (props.paletteId !== undefined) {
        changes.push(
          props.paletteId === null
            ? {
                id: changeId("sprite", targetId, "paletteId"),
                targetId,
                op: "delete",
                path: "paletteId",
              }
            : {
                id: changeId("sprite", targetId, "paletteId"),
                targetId,
                op: "set",
                path: "paletteId",
                value: props.paletteId,
              },
        );
      }
      if (props.width !== undefined && props.width !== sprite.width) {
        changes.push({
          id: changeId("sprite", targetId, "width"),
          targetId,
          op: "set",
          path: "width",
          value: props.width,
        });
      }
      if (props.height !== undefined && props.height !== sprite.height) {
        changes.push({
          id: changeId("sprite", targetId, "height"),
          targetId,
          op: "set",
          path: "height",
          value: props.height,
        });
      }
      if (props.animations !== undefined) {
        changes.push({
          id: changeId("sprite", targetId, "animations"),
          targetId,
          op: "set",
          path: "animations",
          value: [...props.animations],
        });
      }
      if (changes.length === 0) {
        throw new StudioEditError("sprite-properties has no effective changes");
      }
      return { area: "sprite", layerKind: "data", changes };
    }
    case "sprite-frame":
    case "sprite-animation-duration":
      return planSpriteAtlasEdit(input, edit);
    case "level-cell": {
      const { level, assetPath } = loadLevel(pack, assets, edit.levelId);
      const layer = level.layers[edit.layerIndex];
      if (!layer) {
        throw new StudioEditError(
          `Level '${edit.levelId}' has no layer index ${edit.layerIndex}`,
        );
      }
      if (edit.x >= layer.width || edit.y >= layer.height) {
        throw new StudioEditError(
          `Cell (${edit.x},${edit.y}) is outside layer '${layer.id}' (${layer.width}x${layer.height})`,
        );
      }
      const path = `layers.${edit.layerIndex}.words.${edit.y * layer.width + edit.x}`;
      return {
        area: "level",
        layerKind: "data",
        changes: [
          {
            id: changeId("level", `level:${edit.levelId}`, path),
            targetId: `level:${edit.levelId}`,
            op: "set",
            path,
            value: edit.word,
          },
        ],
      };
    }
    case "level-tile-pixel": {
      const { level } = loadLevel(pack, assets, edit.levelId);
      if (edit.tileIndex >= level.tileCount) {
        throw new StudioEditError(
          `Level '${edit.levelId}' has no tile index ${edit.tileIndex} (tileCount ${level.tileCount})`,
        );
      }
      if (edit.x >= level.tileWidth || edit.y >= level.tileHeight) {
        throw new StudioEditError(
          `Pixel (${edit.x},${edit.y}) is outside tile ${level.tileWidth}x${level.tileHeight}`,
        );
      }
      if (level.tileWidth % 2 !== 0) {
        throw new StudioEditError(`Level '${edit.levelId}' tileWidth ${level.tileWidth} must be even (4bpp)`);
      }
      const minPaletteLength = Math.min(...level.paletteLines.map((line) => line.length));
      if (edit.colorIndex >= minPaletteLength) {
        throw new StudioEditError(
          `Level '${edit.levelId}' palette line has length ${minPaletteLength}, colorIndex ${edit.colorIndex} is out of range`,
        );
      }
      const bytes = Buffer.from(level.tilesBase64, "base64");
      const bytesPerRow = level.tileWidth / 2;
      const bytesPerTile = bytesPerRow * level.tileHeight;
      const byteIndex = edit.tileIndex * bytesPerTile + edit.y * bytesPerRow + (edit.x >> 1);
      if (byteIndex >= bytes.length) {
        throw new StudioEditError(
          `Level '${edit.levelId}' tile data is shorter than tileCount (${bytes.length} bytes)`,
        );
      }
      const current = bytes[byteIndex]!;
      bytes[byteIndex] =
        (edit.x & 1) === 0
          ? (current & 0x0f) | ((edit.colorIndex & 0x0f) << 4)
          : (current & 0xf0) | (edit.colorIndex & 0x0f);
      return {
        area: "level",
        layerKind: "data",
        changes: [
          {
            id: changeId("level", `level:${edit.levelId}`, "tilesBase64"),
            targetId: `level:${edit.levelId}`,
            op: "set",
            path: "tilesBase64",
            value: bytes.toString("base64"),
          },
        ],
      };
    }
    case "level-palette-color": {
      const { level } = loadLevel(pack, assets, edit.levelId);
      if (edit.line >= level.paletteLines.length) {
        throw new StudioEditError(`Level '${edit.levelId}' has no palette line ${edit.line}`);
      }
      const line = level.paletteLines[edit.line]!;
      if (edit.index >= line.length) {
        throw new StudioEditError(
          `Level palette line ${edit.line} has length ${line.length}, index ${edit.index} is out of range`,
        );
      }
      const path = `paletteLines.${edit.line}.${edit.index}`;
      return {
        area: "level",
        layerKind: "data",
        changes: [
          {
            id: changeId("level", `level:${edit.levelId}`, path),
            targetId: `level:${edit.levelId}`,
            op: "set",
            path,
            value: edit.color,
          },
        ],
      };
    }
    case "level-spawn": {
      loadLevel(pack, assets, edit.levelId);
      return {
        area: "level",
        layerKind: "data",
        changes: [
          {
            id: changeId("level", `level:${edit.levelId}`, "spawn"),
            targetId: `level:${edit.levelId}`,
            op: "patch",
            value: { spawn: { x: edit.x, y: edit.y } },
          },
        ],
      };
    }
    case "track-title":
    case "track-loop":
    case "track-duration": {
      const track = pack.audio.tracks.find((item) => item.id === edit.trackId);
      if (!track) throw new StudioEditError(`Unknown audio track '${edit.trackId}'`);
      if (edit.type === "track-title") {
        return {
          area: "sound",
          layerKind: "data",
          changes: [
            edit.title === null
              ? {
                  id: changeId("sound", `track:${edit.trackId}`, "title"),
                  targetId: `track:${edit.trackId}`,
                  op: "delete",
                  path: "title",
                }
              : {
                  id: changeId("sound", `track:${edit.trackId}`, "title"),
                  targetId: `track:${edit.trackId}`,
                  op: "set",
                  path: "title",
                  value: edit.title,
                },
          ],
        };
      }
      if (edit.type === "track-loop") {
        return {
          area: "sound",
          layerKind: "data",
          changes: [
            edit.loop === null
              ? {
                  id: changeId("sound", `track:${edit.trackId}`, "loop"),
                  targetId: `track:${edit.trackId}`,
                  op: "delete",
                  path: "loop",
                }
              : {
                  id: changeId("sound", `track:${edit.trackId}`, "loop"),
                  targetId: `track:${edit.trackId}`,
                  op: "set",
                  path: "loop",
                  value: edit.loop,
                },
          ],
        };
      }
      return {
        area: "sound",
        layerKind: "data",
        changes: [
          edit.durationSeconds === null
            ? {
                id: changeId("sound", `track:${edit.trackId}`, "durationSeconds"),
                targetId: `track:${edit.trackId}`,
                op: "delete",
                path: "durationSeconds",
              }
            : {
                id: changeId("sound", `track:${edit.trackId}`, "durationSeconds"),
                targetId: `track:${edit.trackId}`,
                op: "set",
                path: "durationSeconds",
                value: edit.durationSeconds,
              },
        ],
      };
    }
    case "text-value": {
      // Этап 16.2: правка строки texts[] слоем data (targetId text:<id>).
      const entry = (pack.texts ?? []).find((item) => item.id === edit.textId);
      if (!entry) throw new StudioEditError(`Unknown text '${edit.textId}'`);
      const targetId = `text:${edit.textId}`;
      return {
        area: "text",
        layerKind: "data",
        changes: [
          {
            id: changeId("text", targetId, "text"),
            targetId,
            op: "set",
            path: "text",
            value: edit.text,
          },
        ],
      };
    }
    case "binding-set": {
      const existing = (pack.bindings ?? []).find((binding) => binding.id === edit.bindingId);
      return {
        area: "bindings",
        layerKind: "bindings",
        changes: [
          {
            id: changeId("bindings", edit.bindingId),
            targetId: edit.bindingId,
            op: "set",
            binding: {
              kind: edit.kind,
              targetId: edit.targetId,
              sourceId: edit.sourceId,
              ...(edit.description !== undefined ? { description: edit.description } : {}),
              ...(existing?.address !== undefined ? { address: existing.address } : {}),
            },
          },
        ],
      };
    }
    case "binding-remove": {
      if (!(pack.bindings ?? []).some((binding) => binding.id === edit.bindingId)) {
        throw new StudioEditError(`Unknown binding '${edit.bindingId}'`);
      }
      return {
        area: "bindings",
        layerKind: "bindings",
        changes: [
          {
            id: changeId("bindings", edit.bindingId),
            targetId: edit.bindingId,
            op: "remove",
          },
        ],
      };
    }
    case "logic-mission-variable":
    case "logic-objective-amount":
    case "logic-condition-number":
    case "logic-resource":
    case "logic-type-stat":
    case "logic-script-value":
      return planLogicModelEdit(input, edit);
    case "logic-override-set":
    case "logic-override-remove":
      return planLogicOverrideEdit(input, edit);
    default: {
      const exhaustive: never = edit;
      throw new StudioEditError(`Unsupported edit: ${JSON.stringify(exhaustive)}`);
    }
  }
}

function createSession(base: BasePack, provenance?: ProjectProvenance): StudioProjectSession {
  return createStudioProject(base, {
    id: `project-${base.game}`,
    name: `${base.title ?? base.game} Studio project`,
    provenance: provenance ?? {
      source: "manual",
      tool: "studio",
      toolVersion: "0.1.0",
      baseContentHash: base.contentHash,
    },
  });
}

/** Применяет правку Studio к Project (создаёт/обновляет слой и change). */
export function applyStudioEdit(input: ApplyStudioEditInput): ApplyStudioEditResult {
  const edit = parseStudioEdit(input.edit);
  const normalized = { ...input, edit };
  const plan = planEdit(normalized);

  const createdProject = input.project === null || input.project === undefined;
  const session = createdProject
    ? createSession(input.base, input.provenance)
    : openStudioProject(input.base, input.project);

  const layerId = layerIdFor(plan.layerKind, plan.area === "assets" ? "assets" : plan.area);
  const existing = session.layer(layerId);
  const createdLayer = existing === undefined;
  if (existing) {
    if (existing.kind !== plan.layerKind) {
      throw new StudioEditError(
        `Layer '${layerId}' has kind '${existing.kind}', expected '${plan.layerKind}'`,
      );
    }
    const removedIds = new Set(plan.removedChangeIds ?? []);
    const changes: Array<
      | ProjectDataChange
      | ProjectAssetChange
      | ProjectBindingChange
      | ProjectPatchChange
      | ProjectOverrideChange
    > = [...existing.changes].filter((change) => !removedIds.has(change.id));
    for (const planned of plan.changes) {
      const index = changes.findIndex((change) => change.id === planned.id);
      if (index >= 0) changes[index] = planned;
      else changes.push(planned);
    }
    if (changes.length === 0 && plan.changes.length === 0) {
      session.removeLayer(layerId);
    } else {
      session.updateLayer(layerId, {
        changes: changes as ProjectLayer["changes"],
        ...(input.provenance !== undefined ? { provenance: input.provenance } : {}),
      });
    }
  } else {
    if (plan.changes.length === 0) {
      throw new StudioEditError(`Nothing to apply for '${edit.type}'`);
    }
    session.addLayer({
      id: layerId,
      kind: plan.layerKind,
      name: LAYER_NAMES[plan.layerKind === "assets" ? "assets" : plan.area] ?? "Studio edits",
      changes: plan.changes as ProjectLayer["changes"],
      ...(input.provenance !== undefined ? { provenance: input.provenance } : {}),
    } as Parameters<StudioProjectSession["addLayer"]>[0]);
  }

  const project = session.project;
  // Проверяем, что план слоёв остаётся разрешимым (конфликтов внутри одного слоя нет).
  const planResult = session.plan();
  if (!planResult.ok) {
    const detail = planResult.unresolved
      .map((conflict) => `${conflict.kind}:${conflict.targetId} (${conflict.layerIds.join(" vs ")})`)
      .join(", ");
    throw new StudioEditError(`Studio edit creates unresolved project conflicts: ${detail}`);
  }

  // Сухой прогон предпросмотра/валидации пака: правка не должна сохраняться, если
  // она ломает Remake Pack (неизвестная палитра/анимация, битый уровень/атлас,
  // некорректная игровая модель/override и т.п.).
  try {
    const preview = applyStudioProjectPreview({
      base: input.base,
      project,
      baseAssets: input.baseAssets ?? input.assets,
    });
    if (plan.area === "logic" && plan.layerKind === "patches" && preview.pack.gameModel) {
      const modelBuffer = preview.assets.get(preview.pack.gameModel);
      if (!modelBuffer) {
        throw new Error(`game model asset '${preview.pack.gameModel}' is missing in preview`);
      }
      if (modelBuffer.length > GAME_MODEL_MAX_JSON_BYTES) {
        throw new Error(
          `game model asset '${preview.pack.gameModel}' exceeds ${GAME_MODEL_MAX_JSON_BYTES} bytes`,
        );
      }
      const modelValidation = validateGameModel(
        JSON.parse(modelBuffer.toString("utf-8")) as unknown,
      );
      if (!modelValidation.success) {
        throw new Error(
          `game model is invalid: ${modelValidation.errors.slice(0, 5).join("; ")}`,
        );
      }
    }
  } catch (error) {
    throw new StudioEditError(
      `Studio edit produces an invalid Remake Pack/preview: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  return {
    project,
    layerId,
    layerKind: plan.layerKind,
    changeId: plan.changes[0]?.id ?? plan.removedChangeIds?.[0] ?? "",
    createdProject,
    createdLayer,
  };
}

/** Идентификатор слоя, который редактирует данная правка (для UI). */
export function studioEditLayerId(edit: StudioEdit): string {
  switch (edit.type) {
    case "palette-color":
      return layerIdFor("data", "palette");
    case "sprite-properties":
      return layerIdFor("data", "sprite");
    case "sprite-frame":
    case "sprite-animation-duration":
      return layerIdFor("assets", "assets");
    case "level-cell":
    case "level-tile-pixel":
    case "level-palette-color":
    case "level-spawn":
      return layerIdFor("data", "level");
    case "track-title":
    case "track-loop":
    case "track-duration":
      return layerIdFor("data", "sound");
    case "text-value":
      return layerIdFor("data", "text");
    case "binding-set":
    case "binding-remove":
      return layerIdFor("bindings", "bindings");
    case "logic-mission-variable":
    case "logic-objective-amount":
    case "logic-condition-number":
    case "logic-resource":
    case "logic-type-stat":
    case "logic-script-value":
      return layerIdFor("patches", "logic");
    case "logic-override-set":
    case "logic-override-remove":
      return layerIdFor("overrides", "logic");
  }
}
