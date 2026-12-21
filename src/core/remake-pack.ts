// Этап 7.1: контракт данных ремейка (Remake Pack).
// Модуль браузерно-безопасен (только zod): его импортирует и Node-экспортёр, и рантайм в браузере.

import { z } from "zod";

export const REMAKE_PACK_SCHEMA_VERSION = 1 as const;
export const DEFAULT_REMAKE_VIEWPORT = { width: 320, height: 224 } as const;

/** Простой идентификатор для сцен/палитр/треков/функций (без пробелов и спецсимволов). */
const identifierSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "must contain only letters, digits, '.', '_' or '-'");

const hexColorSchema = z.string().regex(/^#[0-9a-fA-F]{6}$/, "expected #RRGGBB color");

/** Относительный POSIX-путь ассета внутри пака: без абсолютных путей, схем, '..' и обратных слэшей. */
export function isSafeRemakeAssetPath(value: string): boolean {
  if (typeof value !== "string" || value.length === 0 || value.length > 512) return false;
  if (value.includes("\\") || value.includes("\0")) return false;
  if (value.startsWith("/") || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value)) return false;
  const segments = value.split("/");
  return segments.every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

const assetPathSchema = z
  .string()
  .min(1)
  .max(512)
  .refine(isSafeRemakeAssetPath, "must be a safe relative POSIX asset path");

const assetKindSchema = z.enum([
  "title-screen",
  "palette",
  "midi",
  "logic",
  "tileset",
  "sprite-atlas",
  "level",
  "audio",
  "other",
]);

const assetMediaTypeSchema = z.enum([
  "image/png",
  "application/json",
  "audio/midi",
  "text/plain",
  "application/octet-stream",
]);

export const remakeAssetSchema = z.object({
  path: assetPathSchema,
  kind: assetKindSchema,
  mediaType: assetMediaTypeSchema,
  bytes: z.number().int().nonnegative().optional(),
  sha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/, "expected lowercase hex sha256")
    .optional(),
});

export const remakePaletteSchema = z.object({
  id: identifierSchema,
  lines: z.array(z.array(hexColorSchema).min(1).max(16)).min(1),
});

export const remakeViewportSchema = z.object({
  width: z.number().int().min(8).max(1024).default(DEFAULT_REMAKE_VIEWPORT.width),
  height: z.number().int().min(8).max(1024).default(DEFAULT_REMAKE_VIEWPORT.height),
});

export const remakeSceneBackgroundSchema = z.object({
  type: z.literal("image"),
  asset: assetPathSchema,
  width: z.number().int().min(1).max(4096),
  height: z.number().int().min(1).max(4096),
});

export const remakeSceneSchema = z.object({
  id: identifierSchema,
  kind: z.enum(["title", "menu", "level", "cutscene"]),
  title: z.string().min(1).optional(),
  background: remakeSceneBackgroundSchema,
  paletteId: identifierSchema.optional(),
  /** id трека из audio.tracks, который играет в сцене. */
  music: identifierSchema.optional(),
});

export const remakeTilesetSchema = z.object({
  id: identifierSchema,
  asset: assetPathSchema,
  tileWidth: z.number().int().min(1).max(64),
  tileHeight: z.number().int().min(1).max(64),
  tileCount: z.number().int().positive(),
  paletteId: identifierSchema.optional(),
});

export const remakeSpriteSchema = z.object({
  id: identifierSchema,
  asset: assetPathSchema,
  frameWidth: z.number().int().min(1).max(512),
  frameHeight: z.number().int().min(1).max(512),
  frames: z.number().int().positive(),
  paletteId: identifierSchema.optional(),
});

export const remakeLevelSchema = z.object({
  id: identifierSchema,
  sceneId: identifierSchema.optional(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  asset: assetPathSchema.optional(),
});

export const remakeAudioTrackSchema = z.object({
  id: identifierSchema,
  title: z.string().min(1).optional(),
  asset: assetPathSchema,
  format: z.enum(["midi"]),
  durationSeconds: z.number().nonnegative().optional(),
  loop: z.boolean().optional(),
});

export const remakeAudioEventSchema = z.object({
  id: identifierSchema,
  asset: assetPathSchema,
  format: z.string().min(1).optional(),
});

export const remakeAudioSchema = z.object({
  tracks: z.array(remakeAudioTrackSchema).default([]),
  sfx: z.array(remakeAudioEventSchema).default([]),
  patches: z.array(remakeAudioEventSchema).default([]),
});

export const remakeLogicFunctionSchema = z.object({
  name: z.string().min(1),
  address: z.string().min(1),
  endAddress: z.string().min(1),
  instructionCount: z.number().int().nonnegative().optional(),
  asset: assetPathSchema,
  description: z.string().optional(),
  signatures: z.array(z.string()).default([]),
  warnings: z.array(z.string()).default([]),
});

export const remakeCallGraphNodeSchema = z.object({
  key: z.string().min(1),
  name: z.string().min(1),
  address: z.string().min(1),
  endAddress: z.string().min(1),
  calls: z.array(z.string()).default([]),
  callers: z.array(z.string()).default([]),
});

export const remakeCallGraphEdgeSchema = z.object({
  from: z.string().min(1),
  fromAddress: z.string().min(1),
  instructionAddress: z.string().min(1),
  to: z.string().nullable(),
  toAddress: z.string().min(1),
  mnemonic: z.string().min(1),
  kind: z.enum(["call", "tail"]),
});

export const remakeCallGraphSchema = z.object({
  nodes: z.array(remakeCallGraphNodeSchema).default([]),
  edges: z.array(remakeCallGraphEdgeSchema).default([]),
  unresolvedTargets: z.array(z.string()).default([]),
  cycles: z.array(z.array(z.string())).default([]),
});

export const remakeLogicSchema = z.object({
  functions: z.array(remakeLogicFunctionSchema).default([]),
  callGraph: remakeCallGraphSchema.optional(),
});

const remakePackBaseSchema = z.object({
  schemaVersion: z.literal(REMAKE_PACK_SCHEMA_VERSION),
  game: identifierSchema,
  title: z.string().min(1).optional(),
  viewport: remakeViewportSchema.default({ ...DEFAULT_REMAKE_VIEWPORT }),
  palettes: z.array(remakePaletteSchema).default([]),
  tilesets: z.array(remakeTilesetSchema).default([]),
  sprites: z.array(remakeSpriteSchema).default([]),
  scenes: z.array(remakeSceneSchema).default([]),
  levels: z.array(remakeLevelSchema).default([]),
  audio: remakeAudioSchema.default({}),
  logic: remakeLogicSchema.default({}),
  assets: z.array(remakeAssetSchema).default([]),
  warnings: z.array(z.string()).default([]),
});

function assertUniqueIds(
  values: string[],
  label: string,
  issues: string[],
  pathPrefix: string,
): void {
  const seen = new Set<string>();
  values.forEach((value, index) => {
    if (seen.has(value)) issues.push(`${pathPrefix}[${index}]: duplicate ${label} '${value}'`);
    seen.add(value);
  });
}

/** Полная схема Remake Pack + проверка перекрёстных ссылок между секциями. */
export const remakePackSchema = remakePackBaseSchema.superRefine((pack, ctx) => {
  const issues: string[] = [];
  assertUniqueIds(pack.assets.map((asset) => asset.path), "asset path", issues, "assets");
  assertUniqueIds(pack.palettes.map((palette) => palette.id), "palette id", issues, "palettes");
  assertUniqueIds(pack.scenes.map((scene) => scene.id), "scene id", issues, "scenes");
  assertUniqueIds(pack.tilesets.map((tileset) => tileset.id), "tileset id", issues, "tilesets");
  assertUniqueIds(pack.sprites.map((sprite) => sprite.id), "sprite id", issues, "sprites");
  assertUniqueIds(pack.levels.map((level) => level.id), "level id", issues, "levels");
  assertUniqueIds(pack.audio.tracks.map((track) => track.id), "audio track id", issues, "audio.tracks");
  assertUniqueIds(pack.audio.sfx.map((event) => event.id), "audio sfx id", issues, "audio.sfx");

  const assetPaths = new Set(pack.assets.map((asset) => asset.path));
  const paletteIds = new Set(pack.palettes.map((palette) => palette.id));
  const trackIds = new Set(pack.audio.tracks.map((track) => track.id));

  const requireAsset = (assetPath: string | undefined, label: string) => {
    if (assetPath !== undefined && !assetPaths.has(assetPath)) {
      issues.push(`${label}: asset '${assetPath}' is not declared in assets[]`);
    }
  };
  const requirePalette = (paletteId: string | undefined, label: string) => {
    if (paletteId !== undefined && !paletteIds.has(paletteId)) {
      issues.push(`${label}: palette '${paletteId}' is not declared in palettes[]`);
    }
  };

  for (const asset of pack.assets) {
    if (!isSafeRemakeAssetPath(asset.path)) issues.push(`assets[]: unsafe path '${asset.path}'`);
  }
  pack.scenes.forEach((scene, index) => {
    requireAsset(scene.background.asset, `scenes[${index}].background.asset`);
    requirePalette(scene.paletteId, `scenes[${index}].paletteId`);
    if (scene.music !== undefined && !trackIds.has(scene.music)) {
      issues.push(`scenes[${index}].music: audio track '${scene.music}' is not declared in audio.tracks[]`);
    }
  });
  pack.tilesets.forEach((tileset, index) => {
    requireAsset(tileset.asset, `tilesets[${index}].asset`);
    requirePalette(tileset.paletteId, `tilesets[${index}].paletteId`);
  });
  pack.sprites.forEach((sprite, index) => {
    requireAsset(sprite.asset, `sprites[${index}].asset`);
    requirePalette(sprite.paletteId, `sprites[${index}].paletteId`);
  });
  pack.levels.forEach((level, index) => {
    requireAsset(level.asset, `levels[${index}].asset`);
    if (level.sceneId !== undefined && !pack.scenes.some((scene) => scene.id === level.sceneId)) {
      issues.push(`levels[${index}].sceneId: scene '${level.sceneId}' is not declared in scenes[]`);
    }
  });
  pack.audio.tracks.forEach((track, index) => requireAsset(track.asset, `audio.tracks[${index}].asset`));
  pack.audio.sfx.forEach((event, index) => requireAsset(event.asset, `audio.sfx[${index}].asset`));
  pack.audio.patches.forEach((event, index) => requireAsset(event.asset, `audio.patches[${index}].asset`));
  pack.logic.functions.forEach((fn, index) => requireAsset(fn.asset, `logic.functions[${index}].asset`));

  for (const issue of issues) {
    const [path, ...rest] = issue.split(": ");
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: path ? path.split(".") : [],
      message: rest.join(": ") || issue,
    });
  }
}).brand<"RemakePack">();

export type RemakeAsset = z.infer<typeof remakeAssetSchema>;
export type RemakePalette = z.infer<typeof remakePaletteSchema>;
export type RemakeViewport = z.infer<typeof remakeViewportSchema>;
export type RemakeScene = z.infer<typeof remakeSceneSchema>;
export type RemakeTileset = z.infer<typeof remakeTilesetSchema>;
export type RemakeSprite = z.infer<typeof remakeSpriteSchema>;
export type RemakeLevel = z.infer<typeof remakeLevelSchema>;
export type RemakeAudioTrack = z.infer<typeof remakeAudioTrackSchema>;
export type RemakeAudio = z.infer<typeof remakeAudioSchema>;
export type RemakeLogicFunction = z.infer<typeof remakeLogicFunctionSchema>;
export type RemakeCallGraph = z.infer<typeof remakeCallGraphSchema>;
export type RemakeLogic = z.infer<typeof remakeLogicSchema>;

/** Тип Remake Pack (результат zod-валидации со всеми default-полями). */
export type RemakePack = z.output<typeof remakePackBaseSchema>;

export interface RemakePackValidationSuccess {
  success: true;
  pack: RemakePack;
}

export interface RemakePackValidationFailure {
  success: false;
  errors: string[];
}

export type RemakePackValidationResult = RemakePackValidationSuccess | RemakePackValidationFailure;

export class RemakePackValidationError extends Error {
  readonly issues: string[];

  constructor(issues: string[]) {
    super(`Invalid remake pack: ${issues.join("; ")}`);
    this.name = "RemakePackValidationError";
    this.issues = issues;
  }
}

function formatZodIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const path = issue.path.length > 0 ? issue.path.join(".") : "(root)";
    return `${path}: ${issue.message}`;
  });
}

export function validateRemakePack(input: unknown): RemakePackValidationResult {
  const result = remakePackSchema.safeParse(input);
  if (result.success) {
    return { success: true, pack: result.data as unknown as RemakePack };
  }
  return { success: false, errors: formatZodIssues(result.error) };
}

/** Валидирует и возвращает Remake Pack; при ошибке бросает RemakePackValidationError. */
export function parseRemakePack(input: unknown): RemakePack {
  const result = validateRemakePack(input);
  if (!result.success) throw new RemakePackValidationError(result.errors);
  return result.pack;
}

/** Разбирает JSON-строку пака (с понятной ошибкой синтаксиса/схемы). */
export function parseRemakePackJson(text: string): RemakePack {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new RemakePackValidationError([
      `JSON parse error: ${error instanceof Error ? error.message : String(error)}`,
    ]);
  }
  return parseRemakePack(parsed);
}
