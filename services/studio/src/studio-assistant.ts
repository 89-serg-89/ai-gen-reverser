// Этап 13.6: ИИ-ассистент Studio. Работает только с Base Pack, разметкой,
// Project-слоями и SDK (без ROM/диска/сети), предлагает детерминированные
// правки и подтверждает каждую изменение headless-прогоном.

import { z } from "zod";
import type { BasePack } from "@ai-gen-reverser/contracts/base-pack.js";
import { checkProjectBase } from "@ai-gen-reverser/contracts/project.js";
import type {
  Project,
  ProjectHookChange,
  ProjectLayer,
  ProjectProvenance,
} from "@ai-gen-reverser/contracts/project.js";
import { sortProjectLayers } from "@ai-gen-reverser/contracts/project.js";
import {
  MOD_HOOK_POINTS,
  MOD_HOOK_REGISTRY,
  isAllowedModHookKind,
  isSupportedModHookPoint,
  type ModHookPoint,
} from "@ai-gen-reverser/contracts/mods.js";
import { sha256Hex } from "@ai-gen-reverser/contracts/content-hash.js";
import { studioEditSchema, applyStudioEdit, type StudioEdit } from "./studio-edit.js";
import {
  StudioProjectSession,
  createStudioProject,
  openStudioProject,
} from "./project-session.js";
import { applyStudioProjectPreview } from "./studio-preview.js";
import {
  DEFAULT_STUDIO_HEADLESS_FRAMES,
  STUDIO_ASSISTANT_HEADLESS_FRAME_BUDGET,
  compileStudioHookHandler,
  runStudioHeadless,
  type StudioHeadlessReport,
} from "./studio-headless.js";

export const STUDIO_ASSISTANT_MAX_ACTIONS = 32;
export const STUDIO_ASSISTANT_MAX_PROMPT_CHARS = 4000;
export const STUDIO_ASSISTANT_MAX_HANDLER_BYTES = 8192;

export class StudioAssistantError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "StudioAssistantError";
    this.status = status;
  }
}

export interface StudioAssistantResponseSchema {
  name: string;
  schema: Record<string, unknown>;
  strict?: boolean;
}

export interface StudioAssistantModelInput {
  system: string;
  prompt: string;
  context: StudioAssistantContext;
  responseSchema: StudioAssistantResponseSchema;
}

export interface StudioAssistantModel {
  complete(input: StudioAssistantModelInput): Promise<string>;
}

export interface StudioAssistantContext {
  schemaVersion: 1;
  scope: "base-pack+markup+sdk";
  game: string;
  title?: string;
  baseContentHash: string;
  basePack: {
    quality: { grade: string; gaps: string[] };
    scenes: Array<Record<string, unknown>>;
    palettes: Array<{ id: string; lines: string[][] }>;
    sprites: Array<Record<string, unknown>>;
    levels: Array<Record<string, unknown>>;
    audio: {
      tracks: Array<Record<string, unknown>>;
      sfx: Array<Record<string, unknown>>;
      bindings: Array<Record<string, unknown>>;
      patches: Array<Record<string, unknown>>;
    };
    assets: Array<Record<string, unknown>>;
    logic: { functions: Array<Record<string, unknown>> };
  };
  markup: {
    entities: Array<Record<string, unknown>>;
    functions: Array<Record<string, unknown>>;
    bindings: Array<Record<string, unknown>>;
    events: Array<Record<string, unknown>>;
    hooks: Array<Record<string, unknown>>;
  };
  sdk: {
    hookPoints: Array<{ point: string; kinds: readonly string[]; description: string }>;
    maxActions: number;
    maxHandlerBytes: number;
    hookHandlerRules: string[];
  };
  project: {
    id: string;
    contentHash: string;
    layers: Array<Record<string, unknown>>;
  } | null;
}

const MAX_CONTEXT_ITEMS = 200;

function take<T>(items: readonly T[], limit = MAX_CONTEXT_ITEMS): T[] {
  return items.slice(0, limit);
}

function parseJsonBuffer(
  assets: ReadonlyMap<string, Buffer> | undefined,
  assetPath: string,
): Record<string, unknown> | null {
  if (!assets) return null;
  const buffer = assets.get(assetPath);
  if (!buffer) return null;
  try {
    const parsed: unknown = JSON.parse(buffer.toString("utf-8"));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function arrayOfRecords(value: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (item): item is Record<string, unknown> =>
      item !== null && typeof item === "object" && !Array.isArray(item),
  );
}

/** Строит ограниченный контекст только из Base Pack, разметки и SDK. */
export function buildStudioAssistantContext(input: {
  game: string;
  base: BasePack;
  project?: Project | null;
  baseAssets?: ReadonlyMap<string, Buffer>;
}): StudioAssistantContext {
  const { base, project } = input;
  const remake = base.remake;

  const palettes = take(remake.palettes).map((palette) => ({
    id: palette.id,
    lines: palette.lines.map((line) => [...line]),
  }));

  const sprites = take(remake.sprites).map((sprite) => {
    const atlas = parseJsonBuffer(input.baseAssets, sprite.metadata);
    const frames = arrayOfRecords(atlas?.frames).map((frame) => ({
      id: frame.id,
      x: frame.x,
      y: frame.y,
      width: frame.width,
      height: frame.height,
    }));
    const animations = atlas?.animations;
    return {
      id: sprite.id,
      asset: sprite.asset,
      metadata: sprite.metadata,
      paletteId: sprite.paletteId,
      width: sprite.width,
      height: sprite.height,
      animations: sprite.animations,
      frames: take(frames, 64),
      atlasAnimations:
        animations !== null && typeof animations === "object" && !Array.isArray(animations)
          ? Object.keys(animations as Record<string, unknown>)
          : [],
    };
  });

  const levels = take(remake.levels).map((level) => {
    const doc = parseJsonBuffer(input.baseAssets, level.asset);
    const layers = arrayOfRecords(doc?.layers).map((layer) => ({
      id: layer.id,
      role: layer.role,
      width: layer.width,
      height: layer.height,
    }));
    return {
      id: level.id,
      title: level.title,
      asset: level.asset,
      sceneId: level.sceneId,
      widthTiles: doc?.widthTiles,
      heightTiles: doc?.heightTiles,
      paletteLines: Array.isArray(doc?.paletteLines) ? doc?.paletteLines : undefined,
      layers,
      spawn: doc?.spawn,
    };
  });

  return {
    schemaVersion: 1,
    scope: "base-pack+markup+sdk",
    game: input.game,
    ...(base.title !== undefined ? { title: base.title } : {}),
    baseContentHash: base.contentHash,
    basePack: {
      quality: {
        grade: base.quality.grade,
        gaps: take(base.quality.gaps, 50),
      },
      scenes: take(remake.scenes).map((scene) => ({
        id: scene.id,
        kind: scene.kind,
        title: scene.title,
        levelId: scene.levelId,
        paletteId: scene.paletteId,
        music: scene.music,
        spriteCount: scene.sprites.length,
      })),
      palettes,
      sprites,
      levels,
      audio: {
        tracks: take(remake.audio.tracks).map((track) => ({
          id: track.id,
          title: track.title,
          format: track.format,
          durationSeconds: track.durationSeconds,
          loop: track.loop,
        })),
        sfx: take(remake.audio.sfx).map((entry) => ({ id: entry.id, format: entry.format })),
        patches: take(remake.audio.patches).map((entry) => ({ id: entry.id, format: entry.format })),
        bindings: take(remake.bindings ?? []).map((binding) => ({
          id: binding.id,
          kind: binding.kind,
          targetId: binding.targetId,
          sourceId: binding.sourceId,
          description: binding.description,
        })),
      },
      assets: take(base.assets.filter((asset) => asset.kind !== "core")).map((asset) => ({
        id: asset.id,
        path: asset.path,
        kind: asset.kind,
        mediaType: asset.mediaType,
        bytes: asset.bytes,
      })),
      logic: {
        functions: take(base.openLogic?.functions ?? []).map((fn) => ({
          id: fn.id,
          name: fn.name,
          address: fn.address,
          asset: fn.asset,
        })),
      },
    },
    markup: {
      entities: take(base.markup.entities).map((entity) => ({
        id: entity.id,
        name: entity.name,
        kind: entity.kind,
        gameplayType: entity.gameplayType,
        spriteId: entity.spriteId,
        address: entity.address,
        sizeBytes: entity.sizeBytes,
        description: entity.description,
        source: entity.source,
        confidence: entity.confidence,
        fields: take(entity.fields, 64),
      })),
      functions: take(base.markup.functions).map((fn) => ({
        id: fn.id,
        key: fn.key,
        name: fn.name,
        address: fn.address,
        endAddress: fn.endAddress,
        implementation: fn.implementation,
        openLogicId: fn.openLogicId,
        signature: fn.signature,
        description: fn.description,
        contract: fn.contract,
      })),
      bindings: take(base.markup.bindings).map((binding) => ({
        id: binding.id,
        name: binding.name,
        kind: binding.kind,
        targetId: binding.targetId,
        sourceId: binding.sourceId,
        address: binding.address,
        role: binding.role,
        access: binding.access,
        description: binding.description,
      })),
      events: take(base.markup.events).map((event) => ({
        id: event.id,
        name: event.name,
        kind: event.kind,
        targetId: event.targetId,
        address: event.address,
        description: event.description,
      })),
      hooks: take(base.markup.hooks).map((hook) => ({
        id: hook.id,
        name: hook.name,
        point: hook.point,
        kind: hook.kind,
        targetId: hook.targetId,
        signature: hook.signature,
        description: hook.description,
      })),
    },
    sdk: {
      hookPoints: MOD_HOOK_POINTS.map((point) => ({
        point,
        kinds: MOD_HOOK_REGISTRY[point].kinds,
        description: MOD_HOOK_REGISTRY[point].description,
      })),
      maxActions: STUDIO_ASSISTANT_MAX_ACTIONS,
      maxHandlerBytes: STUDIO_ASSISTANT_MAX_HANDLER_BYTES,
      hookHandlerRules: [
        "handler is a single JavaScript function expression: (ctx) => { ... } or function (ctx) { ... }",
        "no imports, require, eval, Function, process, globalThis, window, document, fetch, timers or storage",
        "use only ctx.state/ctx.entities/ctx.events and documented mutation methods (ctx.updateEntity, ctx.setEntityStat, ctx.setVariable, ctx.setAmount, ctx.setInputMask)",
      ],
    },
    project: project
      ? {
          id: project.id,
          contentHash: project.contentHash,
          layers: project.layers.map((layer) => ({
            id: layer.id,
            kind: layer.kind,
            name: layer.name,
            enabled: layer.enabled,
            provenance: layer.provenance.source,
            targets: [
              ...new Set(
                sortProjectLayers([layer]).flatMap((entry) =>
                  entry.changes.map((change) => change.targetId),
                ),
              ),
            ],
          })),
        }
      : null,
  };
}

export const STUDIO_ASSISTANT_SYSTEM_PROMPT = `Ты — ИИ-ассистент Studio для Sega Genesis remake.
Ты видишь ТОЛЬКО Base Pack, разметку изменяемости (markup) и Mod SDK v0. У тебя нет доступа к ROM, файловой системе, сети или произвольному коду.

Верни строго JSON-объект вида:
{"message": "краткое объяснение на русском", "actions": [ ... ]}

Допустимые действия (только они):
1) {"kind":"edit","edit": <StudioEdit>,"rationale":"..."}
   StudioEdit — один из типов:
   - {"type":"palette-color","paletteId":"...","line":0,"index":1,"color":"#RRGGBB"}
   - {"type":"level-palette-color","levelId":"...","line":0,"index":1,"color":"#RRGGBB"}
   - {"type":"level-cell","levelId":"...","layerIndex":0,"x":0,"y":0,"word":1}
   - {"type":"level-tile-pixel","levelId":"...","tileIndex":0,"x":0,"y":0,"colorIndex":1}
   - {"type":"level-spawn","levelId":"...","x":0,"y":0}
   - {"type":"sprite-properties","spriteId":"...","properties":{"paletteId":"...","width":16,"height":16,"animations":["idle"]}}
   - {"type":"sprite-frame","spriteId":"...","frameId":"...","x":0,"y":0,"width":16,"height":16,"originX":8,"originY":8}
   - {"type":"sprite-animation-duration","spriteId":"...","animation":"...","frameIndex":0,"durationMs":100}
   - {"type":"track-title","trackId":"...","title":"..."}
   - {"type":"track-loop","trackId":"...","loop":true}
   - {"type":"track-duration","trackId":"...","durationSeconds":12.5}
   - {"type":"binding-set","bindingId":"binding:...","kind":"sound","targetId":"track:...","sourceId":"track:...","description":"..."}
   - {"type":"binding-remove","bindingId":"binding:..."}
   - {"type":"text-value","textId":"...","text":"..."}
   (типы logic-* с произвольным кодом/override ассистенту недоступны)
2) {"kind":"hook-set","name":"boostMove","point":"<из sdk.hookPoints>","hookKind":"before|after","handler":"(ctx) => { ... }","id":"hook:boost-move","description":"...","targetId":"...","rationale":"..."}
   point и hookKind должны быть разрешены в sdk.hookPoints (replace запрещён).
   handler — одно JavaScript-выражение-функция без import/export/require/eval/глобалов и без TS-аннотаций; используй только ctx API.
   id необязателен; если задан — формат hook:<name>.
3) {"kind":"hook-remove","id":"hook:...","rationale":"..."}

Правила:
- Используй только ID из контекста (палитры, спрайты, уровни, треки, хуки).
- Не предлагай больше ${STUDIO_ASSISTANT_MAX_ACTIONS} действий; лучше 1–5 точных изменений.
- Каждое действие будет применено и подтверждено детерминированным headless-прогоном; если правка ломает пак или прогон — она отклоняется.
- Не придумывай пути файлов, адреса ROM и внешние URL.`;

export const STUDIO_ASSISTANT_RESPONSE_SCHEMA: StudioAssistantResponseSchema = {
  name: "studio_assistant_proposal",
  strict: false,
  schema: {
    type: "object",
    properties: {
      message: { type: "string", minLength: 1, maxLength: 4000 },
      actions: {
        type: "array",
        maxItems: STUDIO_ASSISTANT_MAX_ACTIONS,
        items: {
          type: "object",
          properties: {
            kind: { type: "string", enum: ["edit", "hook-set", "hook-remove"] },
            rationale: { type: "string", maxLength: 500 },
            edit: {
              type: "object",
              properties: {
                type: {
                  type: "string",
                  enum: [
                    "palette-color",
                    "sprite-properties",
                    "sprite-frame",
                    "sprite-animation-duration",
                    "level-cell",
                    "level-tile-pixel",
                    "level-palette-color",
                    "level-spawn",
                    "track-title",
                    "track-loop",
                    "track-duration",
                    "binding-set",
                    "binding-remove",
                    "text-value",
                  ],
                },
              },
              required: ["type"],
            },
            id: { type: "string", maxLength: 192 },
            name: { type: "string", maxLength: 128 },
            point: { type: "string", maxLength: 192 },
            hookKind: { type: "string", enum: ["before", "after"] },
            handler: { type: "string", maxLength: STUDIO_ASSISTANT_MAX_HANDLER_BYTES },
            targetId: { type: "string", maxLength: 192 },
            description: { type: "string", maxLength: 512 },
          },
          required: ["kind"],
          additionalProperties: false,
        },
      },
    },
    required: ["message", "actions"],
    additionalProperties: false,
  },
};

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
const stableHookIdSchema = z
  .string()
  .min(6)
  .max(192)
  .regex(/^hook:[A-Za-z0-9][A-Za-z0-9._-]*$/, "hook id must match hook:<name>");

const rationaleSchema = z.string().min(1).max(500).optional();

/**
 * Явный allowlist типов StudioEdit для LLM-ассистента: только правки данных
 * редакторов (без logic-override-set/remove с произвольным исполняемым кодом).
 */
export const STUDIO_ASSISTANT_EDIT_TYPES = [
  "palette-color",
  "sprite-properties",
  "sprite-frame",
  "sprite-animation-duration",
  "level-cell",
  "level-tile-pixel",
  "level-palette-color",
  "level-spawn",
  "track-title",
  "track-loop",
  "track-duration",
  "text-value",
  "binding-set",
  "binding-remove",
] as const;

export function isAssistantAllowedStudioEdit(edit: Pick<StudioEdit, "type">): boolean {
  return (STUDIO_ASSISTANT_EDIT_TYPES as readonly string[]).includes(edit.type);
}

const assistantStudioEditSchema = studioEditSchema.refine(
  (edit) => isAssistantAllowedStudioEdit(edit),
  {
    message:
      "edit type is not allowed for assistant (logic overrides require manual Studio/API edit)",
  },
);

export const studioAssistantProposalSchema = z.object({
  message: z.string().min(1).max(4000),
  actions: z
    .array(
      z.discriminatedUnion("kind", [
        z.object({
          kind: z.literal("edit"),
          edit: assistantStudioEditSchema,
          rationale: rationaleSchema,
        }),
        z.object({
          kind: z.literal("hook-set"),
          id: stableHookIdSchema.optional(),
          name: identifierSchema,
          point: z.string().min(1).max(192),
          hookKind: z.enum(["before", "after", "replace"]),
          handler: z.string().min(1).max(STUDIO_ASSISTANT_MAX_HANDLER_BYTES),
          targetId: stableIdSchema.optional(),
          description: z.string().min(1).max(512).optional(),
          rationale: rationaleSchema,
        }),
        z.object({
          kind: z.literal("hook-remove"),
          id: stableIdSchema,
          rationale: rationaleSchema,
        }),
      ]),
    )
    .max(STUDIO_ASSISTANT_MAX_ACTIONS),
});

export type StudioAssistantProposal = z.infer<typeof studioAssistantProposalSchema>;
export type StudioAssistantAction = StudioAssistantProposal["actions"][number];

function formatZodIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.length > 0 ? issue.path.join(".") : "(root)"}: ${issue.message}`)
    .join("; ");
}

function stripJsonFence(text: string): string {
  const trimmed = text.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  if (fenced) return fenced[1]!.trim();
  const first = trimmed.indexOf("{");
  const last = trimmed.lastIndexOf("}");
  if (first >= 0 && last > first) return trimmed.slice(first, last + 1);
  return trimmed;
}

/** Парсит и валидирует zod-ответ LLM. */
export function parseStudioAssistantProposal(raw: string): StudioAssistantProposal {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripJsonFence(raw));
  } catch (error) {
    throw new StudioAssistantError(
      422,
      `Assistant response is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const result = studioAssistantProposalSchema.safeParse(parsed);
  if (!result.success) {
    throw new StudioAssistantError(
      422,
      `Assistant response does not match proposal schema: ${formatZodIssues(result.error)}`,
    );
  }
  return result.data;
}

function assistantProvenance(base: BasePack): ProjectProvenance {
  return {
    source: "llm",
    tool: "studio-assistant",
    toolVersion: "0.1.0",
    baseContentHash: base.contentHash,
  };
}

function shortHash(text: string): string {
  return sha256Hex(text).slice(0, 16);
}

const ASSISTANT_HOOK_LAYER_ID = "layer:studio-hooks";

function deriveHookId(name: string): string {
  return `hook:${name}`;
}

/**
 * Статическая проверка сгенерированного SDK-обработчика: только чистая
 * JS-функция без импортов/глобалов, компилируемая в изолированном VM-контексте.
 */
export function validateAssistantHookHandler(source: string): string {
  const trimmed = source.trim();
  if (trimmed.length === 0) throw new Error("hook handler is empty");
  if (Buffer.byteLength(trimmed, "utf-8") > STUDIO_ASSISTANT_MAX_HANDLER_BYTES) {
    throw new Error(`hook handler exceeds ${STUDIO_ASSISTANT_MAX_HANDLER_BYTES} bytes`);
  }
  const forbidden =
    /\b(?:import|require|eval|Function|process|globalThis|window|document|fetch|XMLHttpRequest|WebSocket|localStorage|sessionStorage|navigator|setTimeout|setInterval|setImmediate|Buffer|Deno|Bun|constructor)\b/;
  const match = forbidden.exec(trimmed);
  if (match) {
    throw new Error(`hook handler uses forbidden identifier '${match[0]}'`);
  }
  if (/\bimport\b|\brequire\s*\(/.test(trimmed)) {
    throw new Error("hook handler must not import or require modules");
  }
  compileStudioHookHandler(trimmed);
  return trimmed;
}

function applyHookSetAction(
  base: BasePack,
  project: Project | null,
  action: Extract<StudioAssistantAction, { kind: "hook-set" }>,
): { project: Project; hookId: string } {
  if (!isSupportedModHookPoint(action.point)) {
    throw new Error(
      `hook point '${action.point}' is not in SDK allowlist (${MOD_HOOK_POINTS.join(", ")})`,
    );
  }
  const point = action.point as ModHookPoint;
  if (!isAllowedModHookKind(point, action.hookKind)) {
    throw new Error(
      `hook kind '${action.hookKind}' is not allowed for point '${action.point}' (allowed: ${MOD_HOOK_REGISTRY[point].kinds.join(", ")})`,
    );
  }
  const handler = validateAssistantHookHandler(action.handler);
  const hookId = action.id ?? deriveHookId(action.name);
  if (!stableHookIdSchema.safeParse(hookId).success) {
    throw new Error(`derived hook id '${hookId}' is invalid; provide explicit id 'hook:<name>'`);
  }
  const session =
    project === null
      ? createStudioProject(base, {
          id: `project-${base.game}`,
          name: `${base.title ?? base.game} Studio project`,
          provenance: assistantProvenance(base),
        })
      : openStudioProject(base, project);
  const existing = session.layer(ASSISTANT_HOOK_LAYER_ID);
  if (existing && existing.kind !== "hooks") {
    throw new Error(`layer '${ASSISTANT_HOOK_LAYER_ID}' has kind '${existing.kind}', expected 'hooks'`);
  }
  const change: ProjectHookChange = {
    id: `change:assistant-hook-${shortHash(`${hookId}:set`)}`,
    targetId: hookId,
    op: "set",
    hook: {
      name: action.name,
      point: action.point,
      kind: action.hookKind,
      handler,
      ...(action.targetId !== undefined ? { targetId: action.targetId } : {}),
      ...(action.description !== undefined ? { description: action.description } : {}),
    },
  };
  const changes = [
    ...((existing?.changes ?? []) as ProjectHookChange[]).filter((entry) => entry.targetId !== hookId),
    change,
  ];
  if (existing) {
    session.updateLayer(ASSISTANT_HOOK_LAYER_ID, {
      changes: changes as ProjectLayer["changes"],
      provenance: assistantProvenance(base),
    });
  } else {
    session.addLayer({
      id: ASSISTANT_HOOK_LAYER_ID,
      kind: "hooks",
      name: "Studio SDK hooks",
      changes: changes as Extract<ProjectLayer, { kind: "hooks" }>["changes"],
      provenance: assistantProvenance(base),
    });
  }
  const plan = session.plan();
  if (!plan.ok) {
    const detail = plan.unresolved
      .map((conflict) => `${conflict.kind}:${conflict.targetId}`)
      .join(", ");
    throw new Error(`hook change creates unresolved project conflicts: ${detail}`);
  }
  return { project: session.project, hookId };
}

function knownHookIds(base: BasePack, project: Project | null): Set<string> {
  const ids = new Set(base.markup.hooks.map((hook) => hook.id));
  if (project) {
    for (const layer of sortProjectLayers(project.layers.filter((entry) => entry.enabled))) {
      if (layer.kind !== "hooks") continue;
      for (const change of layer.changes) {
        ids.add(change.targetId);
      }
    }
  }
  return ids;
}

function applyHookRemoveAction(
  base: BasePack,
  project: Project | null,
  action: Extract<StudioAssistantAction, { kind: "hook-remove" }>,
): { project: Project; hookId: string } {
  const ids = knownHookIds(base, project);
  if (!ids.has(action.id)) {
    throw new Error(`hook '${action.id}' is not present in Base Pack markup or Project hooks`);
  }
  const session =
    project === null
      ? createStudioProject(base, {
          id: `project-${base.game}`,
          name: `${base.title ?? base.game} Studio project`,
          provenance: assistantProvenance(base),
        })
      : openStudioProject(base, project);
  const existing = session.layer(ASSISTANT_HOOK_LAYER_ID);
  if (existing && existing.kind !== "hooks") {
    throw new Error(`layer '${ASSISTANT_HOOK_LAYER_ID}' has kind '${existing.kind}', expected 'hooks'`);
  }
  const change: ProjectHookChange = {
    id: `change:assistant-hook-${shortHash(`${action.id}:remove`)}`,
    targetId: action.id,
    op: "remove",
  };
  const changes = [
    ...((existing?.changes ?? []) as ProjectHookChange[]).filter((entry) => entry.targetId !== action.id),
    change,
  ];
  if (existing) {
    session.updateLayer(ASSISTANT_HOOK_LAYER_ID, {
      changes: changes as ProjectLayer["changes"],
      provenance: assistantProvenance(base),
    });
  } else {
    session.addLayer({
      id: ASSISTANT_HOOK_LAYER_ID,
      kind: "hooks",
      name: "Studio SDK hooks",
      changes: changes as Extract<ProjectLayer, { kind: "hooks" }>["changes"],
      provenance: assistantProvenance(base),
    });
  }
  const plan = session.plan();
  if (!plan.ok) {
    const detail = plan.unresolved
      .map((conflict) => `${conflict.kind}:${conflict.targetId}`)
      .join(", ");
    throw new Error(`hook change creates unresolved project conflicts: ${detail}`);
  }
  return { project: session.project, hookId: action.id };
}

export interface StudioAssistantHeadlessSummary {
  ok: boolean;
  digest: string;
  framesRun: number;
  finalPhase: string;
  deterministic: boolean;
  hooks: StudioHeadlessReport["hooks"];
  error?: string;
}

export interface StudioAssistantActionOutcome {
  index: number;
  kind: StudioAssistantAction["kind"];
  status: "accepted" | "rejected";
  rationale?: string;
  reason?: string;
  edit?: StudioEdit;
  hookId?: string;
  headless?: {
    before: StudioAssistantHeadlessSummary;
    after: StudioAssistantHeadlessSummary;
    confirmed: boolean;
  };
}

export interface StudioAssistantResult {
  ok: true;
  message: string;
  accepted: number;
  rejected: number;
  actions: StudioAssistantActionOutcome[];
  project: Project | null;
  baselineHeadless: StudioHeadlessReport;
  finalHeadless: StudioHeadlessReport;
}

export interface RunStudioAssistantInput {
  game: string;
  base: BasePack;
  project?: Project | null;
  baseAssets: ReadonlyMap<string, Buffer>;
  prompt: string;
  model: StudioAssistantModel;
  maxFrames?: number;
  maxActions?: number;
}

function summarizeHeadless(report: StudioHeadlessReport): StudioAssistantHeadlessSummary {
  return {
    ok: report.ok,
    digest: report.digest,
    framesRun: report.framesRun,
    finalPhase: report.finalPhase,
    deterministic: report.deterministic,
    hooks: report.hooks,
    ...(report.error !== undefined ? { error: report.error } : {}),
  };
}

/**
 * Запрашивает у модели предложение, применяет действия по одному и сохраняет
 * только те, что прошли валидацию Project и подтверждены headless-прогоном.
 */
export async function runStudioAssistant(
  input: RunStudioAssistantInput,
): Promise<StudioAssistantResult> {
  const prompt = input.prompt.trim();
  if (prompt.length === 0) {
    throw new StudioAssistantError(400, "Assistant prompt is empty");
  }
  if (prompt.length > STUDIO_ASSISTANT_MAX_PROMPT_CHARS) {
    throw new StudioAssistantError(
      400,
      `Assistant prompt exceeds ${STUDIO_ASSISTANT_MAX_PROMPT_CHARS} characters`,
    );
  }
  const maxActions = input.maxActions ?? STUDIO_ASSISTANT_MAX_ACTIONS;
  if (!Number.isInteger(maxActions) || maxActions < 1 || maxActions > STUDIO_ASSISTANT_MAX_ACTIONS) {
    throw new StudioAssistantError(400, `maxActions must be 1..${STUDIO_ASSISTANT_MAX_ACTIONS}`);
  }
  if (input.project && !checkProjectBase(input.project, input.base).compatible) {
    throw new StudioAssistantError(
      409,
      "Project is not compatible with the current Base Pack (rebase required)",
    );
  }

  const context = buildStudioAssistantContext({
    game: input.game,
    base: input.base,
    project: input.project ?? null,
    baseAssets: input.baseAssets,
  });

  let raw: string;
  try {
    raw = await input.model.complete({
      system: STUDIO_ASSISTANT_SYSTEM_PROMPT,
      prompt,
      context,
      responseSchema: STUDIO_ASSISTANT_RESPONSE_SCHEMA,
    });
  } catch (error) {
    if (error instanceof StudioAssistantError) throw error;
    throw new StudioAssistantError(
      502,
      `Assistant model failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const proposal = parseStudioAssistantProposal(raw);
  if (proposal.actions.length > maxActions) {
    throw new StudioAssistantError(
      422,
      `Assistant proposed ${proposal.actions.length} actions, limit is ${maxActions}`,
    );
  }

  const baselineHeadless = runStudioHeadless({
    game: input.game,
    base: input.base,
    project: input.project ?? null,
    baseAssets: input.baseAssets,
    ...(input.maxFrames !== undefined ? { maxFrames: input.maxFrames } : {}),
    verifyDeterminism: true,
  });
  if (!baselineHeadless.ok) {
    throw new StudioAssistantError(
      409,
      `Current Project fails headless baseline: ${baselineHeadless.error ?? "unknown error"}`,
    );
  }

  let headlessFramesSpent = baselineHeadless.framesRun * 2;
  let currentProject: Project | null = input.project ?? null;
  let currentHeadless = baselineHeadless;
  let initialPreview;
  try {
    initialPreview = applyStudioProjectPreview({
      base: input.base,
      project: currentProject,
      baseAssets: input.baseAssets,
    });
  } catch (error) {
    throw new StudioAssistantError(
      409,
      `Current Project preview is invalid: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  let currentPack = initialPreview.pack;
  let currentAssets = initialPreview.assets;

  const outcomes: StudioAssistantActionOutcome[] = [];
  for (let index = 0; index < proposal.actions.length; index++) {
    const action = proposal.actions[index]!;
    const beforeHeadless = currentHeadless;
    const baseOutcome = {
      index,
      kind: action.kind,
      ...(action.rationale !== undefined ? { rationale: action.rationale } : {}),
    };
    const frameLimit = input.maxFrames ?? DEFAULT_STUDIO_HEADLESS_FRAMES;
    const perRunCap = Math.floor(
      (STUDIO_ASSISTANT_HEADLESS_FRAME_BUDGET - headlessFramesSpent) / 2,
    );
    if (perRunCap < 1) {
      outcomes.push({
        ...baseOutcome,
        status: "rejected",
        reason: `headless confirmation budget exceeded (${STUDIO_ASSISTANT_HEADLESS_FRAME_BUDGET} frames)`,
      });
      continue;
    }
    const candidateMaxFrames = Math.max(1, Math.min(frameLimit, perRunCap));
    let candidateProject: Project;
    let hookId: string | undefined;
    try {
      if (action.kind === "edit") {
        if (!isAssistantAllowedStudioEdit(action.edit)) {
          throw new Error(
            `edit type '${action.edit.type}' is not allowed for assistant (manual Studio/API only)`,
          );
        }
        const result = applyStudioEdit({
          base: input.base,
          project: currentProject,
          edit: action.edit,
          pack: currentPack,
          assets: currentAssets,
          baseAssets: input.baseAssets,
          provenance: assistantProvenance(input.base),
        });
        candidateProject = result.project;
      } else if (action.kind === "hook-set") {
        const result = applyHookSetAction(input.base, currentProject, action);
        candidateProject = result.project;
        hookId = result.hookId;
      } else {
        const result = applyHookRemoveAction(input.base, currentProject, action);
        candidateProject = result.project;
        hookId = result.hookId;
      }
    } catch (error) {
      outcomes.push({
        ...baseOutcome,
        status: "rejected",
        reason: error instanceof Error ? error.message : String(error),
      });
      continue;
    }

    const candidateHeadless = runStudioHeadless({
      game: input.game,
      base: input.base,
      project: candidateProject,
      baseAssets: input.baseAssets,
      maxFrames: candidateMaxFrames,
      verifyDeterminism: true,
    });
    headlessFramesSpent += candidateHeadless.framesRun * 2;
    if (!candidateHeadless.ok) {
      outcomes.push({
        ...baseOutcome,
        status: "rejected",
        reason: `headless confirmation failed: ${candidateHeadless.error ?? "unknown error"}`,
        ...(hookId !== undefined ? { hookId } : {}),
        ...(action.kind === "edit" ? { edit: action.edit } : {}),
        headless: {
          before: summarizeHeadless(beforeHeadless),
          after: summarizeHeadless(candidateHeadless),
          confirmed: false,
        },
      });
      continue;
    }

    let nextPreview;
    try {
      nextPreview = applyStudioProjectPreview({
        base: input.base,
        project: candidateProject,
        baseAssets: input.baseAssets,
      });
    } catch (error) {
      outcomes.push({
        ...baseOutcome,
        status: "rejected",
        reason: `preview failed after headless run: ${error instanceof Error ? error.message : String(error)}`,
        ...(hookId !== undefined ? { hookId } : {}),
        headless: {
          before: summarizeHeadless(beforeHeadless),
          after: summarizeHeadless(candidateHeadless),
          confirmed: false,
        },
      });
      continue;
    }

    currentProject = candidateProject;
    currentHeadless = candidateHeadless;
    currentPack = nextPreview.pack;
    currentAssets = nextPreview.assets;
    outcomes.push({
      ...baseOutcome,
      status: "accepted",
      ...(hookId !== undefined ? { hookId } : {}),
      ...(action.kind === "edit" ? { edit: action.edit } : {}),
      headless: {
        before: summarizeHeadless(beforeHeadless),
        after: summarizeHeadless(candidateHeadless),
        confirmed: true,
      },
    });
  }

  const accepted = outcomes.filter((entry) => entry.status === "accepted").length;
  return {
    ok: true,
    message: proposal.message,
    accepted,
    rejected: outcomes.length - accepted,
    actions: outcomes,
    project: currentProject,
    baselineHeadless,
    finalHeadless: currentHeadless,
  };
}
