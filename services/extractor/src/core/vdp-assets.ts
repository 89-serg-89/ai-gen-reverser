// Этап 10.2: извлечение графики/спрайтов/анимаций/уровней/сцен из VDP-трассы.
// Работает по состоянию VDP (VRAM/CRAM/VSRAM/SAT/регистры) на границах кадров,
// поэтому не зависит от форматов сжатия: к этому моменту игра уже распаковала
// данные в VRAM. Детерминирован: один и тот же HardwareTrace даёт один отчёт.

import * as crypto from "crypto";
import { PNG } from "pngjs";
import { z } from "zod";
import { canonicalJson, sha256Hex } from "@ai-gen-reverser/contracts/content-hash.js";
import { hardwareTraceSourceSchema, type HardwareTrace } from "./hardware-trace.js";
import { runM68kEmulator, type EmulatorInputFrame } from "./m68k-emulator.js";
import { cyclesPerFrameForRegion } from "@ai-gen-reverser/runtime/core/genesis-region.js";
import { GenesisVdp, VDP_REG, bytesToBase64, vdpColorToRgb, type VdpRegion } from "./vdp.js";

export const VDP_ASSETS_SCHEMA_VERSION = 1 as const;
export const VDP_ASSETS_FORMAT = "vdp-assets" as const;
export const VDP_ASSETS_SOURCE_VERSION = "0.1.0";
export const DEFAULT_VDP_ASSETS_FRAMES = 120;
export const MAX_VDP_ASSETS_FRAMES = 600;
export const MAX_VDP_ASSETS_ANALYSIS_FRAMES = MAX_VDP_ASSETS_FRAMES + 1;
export const DEFAULT_VDP_ASSETS_MAX_SCENES = 64;
export const MAX_VDP_ASSETS_MAX_SCENES = 512;
export const DEFAULT_VDP_ASSETS_MAX_SPRITE_FRAMES = 256;
export const MAX_VDP_ASSETS_MAX_SPRITE_FRAMES = 2048;
export const DEFAULT_VDP_ASSETS_MAX_ANIMATIONS = 64;
export const MAX_VDP_ASSETS_MAX_ANIMATIONS = 512;
export const DEFAULT_VDP_ASSETS_MAX_LEVELS = 64;
export const MAX_VDP_ASSETS_MAX_LEVELS = 256;
export const DEFAULT_VDP_ASSETS_MAX_ANIMATION_FRAMES = 16;
export const MAX_VDP_ASSETS_MAX_ANIMATION_FRAMES = 64;
export const DEFAULT_VDP_ASSETS_SHEET_WIDTH = 256;
export const MAX_VDP_ASSETS_SHEET_WIDTH = 2048;
export const MAX_VDP_ASSETS_STEPS = 50_000_000;
const MAX_VRAM_RANGES = 16384;

const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/, "expected lowercase sha256 hex");
const base64Schema = z.string().regex(/^[A-Za-z0-9+/]*={0,2}$/, "expected base64");
const nonNegativeInt = z.number().int().min(0);
const positiveInt = z.number().int().positive();
const uint8 = z.number().int().min(0).max(255);

function sha256Bytes(bytes: Uint8Array): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function formatIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const where = issue.path.length > 0 ? issue.path.join(".") : "(root)";
    return `${where}: ${issue.message}`;
  });
}

export class VdpAssetsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VdpAssetsError";
  }
}

// ---------------------------------------------------------------------------
// Схемы отчёта
// ---------------------------------------------------------------------------

export const vdpPaletteColorSchema = z
  .object({
    cram: z.number().int().min(0).max(0x1ff),
    rgb: z.tuple([uint8, uint8, uint8]),
    hex: z.string().regex(/^#[0-9a-f]{6}$/),
  })
  .strict();

export const vdpPaletteSchema = z
  .object({
    id: z.string().min(1),
    paletteLine: z.number().int().min(0).max(3),
    colors: z.array(vdpPaletteColorSchema).length(16),
    sha256: sha256Schema,
    firstFrame: nonNegativeInt,
    lastFrame: nonNegativeInt,
    sceneIds: z.array(z.string().min(1)).min(1),
  })
  .strict();

export const vdpTileSchema = z
  .object({
    sourceIndex: z.number().int().min(0).max(0x7ff),
    sha256: sha256Schema,
    dataBase64: base64Schema,
  })
  .strict();

export const vdpTilesetSchema = z
  .object({
    id: z.literal("tileset"),
    tileCount: nonNegativeInt,
    tiles: z.array(vdpTileSchema),
  })
  .strict();

export const vdpPlaneSummarySchema = z
  .object({
    plane: z.enum(["A", "B"]),
    baseAddress: z.number().int().min(0).max(0xffff),
    columns: z.number().int().min(32).max(128),
    rows: z.number().int().min(32).max(128),
    wordsBase64: base64Schema,
    nameTableSha256: sha256Schema,
    nonZeroEntries: nonNegativeInt,
    distinctTiles: nonNegativeInt,
    levelId: z.string().min(1).optional(),
  })
  .strict();

export const vdpScrollSummarySchema = z
  .object({
    hscroll: z
      .object({
        changed: z.boolean(),
        minA: nonNegativeInt,
        maxA: nonNegativeInt,
        minB: nonNegativeInt,
        maxB: nonNegativeInt,
      })
      .strict(),
    vscroll: z
      .object({
        changed: z.boolean(),
        minA: nonNegativeInt,
        maxA: nonNegativeInt,
        minB: nonNegativeInt,
        maxB: nonNegativeInt,
      })
      .strict(),
  })
  .strict();

export const vdpSceneSpriteSchema = z
  .object({
    slot: z.number().int().min(0).max(79),
    spriteId: z.string().min(1),
    x: z.number().int(),
    y: z.number().int(),
    widthTiles: z.number().int().min(1).max(4),
    heightTiles: z.number().int().min(1).max(4),
    paletteLine: z.number().int().min(0).max(3),
    hflip: z.boolean(),
    vflip: z.boolean(),
    priority: z.boolean(),
  })
  .strict();

export const vdpSceneSchema = z
  .object({
    id: z.string().min(1),
    startFrame: nonNegativeInt,
    endFrame: nonNegativeInt,
    frameCount: positiveInt,
    representativeFrame: nonNegativeInt,
    kind: z.enum(["static", "dynamic", "scrolling"]),
    width: z.number().int().min(256).max(320),
    height: z.number().int().min(224).max(240),
    h40: z.boolean(),
    v30: z.boolean(),
    shadowHighlight: z.boolean(),
    background: z.number().int().min(0).max(63),
    layout: z
      .object({
        planeABase: z.number().int().min(0).max(0xffff),
        planeBBase: z.number().int().min(0).max(0xffff),
        planeColumns: z.number().int().min(32).max(128),
        planeRows: z.number().int().min(32).max(128),
        windowBase: z.number().int().min(0).max(0xffff),
        spriteBase: z.number().int().min(0).max(0xffff),
        hscrollBase: z.number().int().min(0).max(0xffff),
        hscrollMode: z.number().int().min(0).max(3),
        vscrollMode: z.enum(["full", "per-column"]),
      })
      .strict(),
    palettes: z
      .array(
        z
          .object({
            line: z.number().int().min(0).max(3),
            paletteId: z.string().min(1),
          })
          .strict(),
      )
      .length(4),
    planes: z.array(vdpPlaneSummarySchema).length(2),
    sprites: z.array(vdpSceneSpriteSchema),
    frameDigests: z
      .object({
        static: z.boolean(),
        uniqueFrameCount: positiveInt,
        firstFrameSha256: sha256Schema,
        lastFrameSha256: sha256Schema,
        representativeFrameSha256: sha256Schema,
        uniquePaletteCount: positiveInt,
      })
      .strict(),
    scrollObserved: vdpScrollSummarySchema,
    image: z.string().min(1),
  })
  .strict();

export const vdpLevelSchema = z
  .object({
    id: z.string().min(1),
    sceneId: z.string().min(1),
    plane: z.enum(["A", "B"]),
    baseAddress: z.number().int().min(0).max(0xffff),
    columns: z.number().int().min(32).max(128),
    rows: z.number().int().min(32).max(128),
    widthPixels: positiveInt,
    heightPixels: positiveInt,
    oversized: z.boolean(),
    scrollChanged: z.boolean(),
    scrollable: z.boolean(),
    nameTableSha256: sha256Schema,
    wordsBase64: base64Schema,
    nonZeroEntries: nonNegativeInt,
    distinctTiles: nonNegativeInt,
  })
  .strict();

export const vdpSpriteFrameSchema = z
  .object({
    id: z.string().min(1),
    width: z.number().int().min(8).max(32),
    height: z.number().int().min(8).max(32),
    widthTiles: z.number().int().min(1).max(4),
    heightTiles: z.number().int().min(1).max(4),
    paletteLine: z.number().int().min(0).max(3),
    hflip: z.boolean(),
    vflip: z.boolean(),
    priority: z.boolean(),
    x: z.number().int(),
    y: z.number().int(),
    firstFrame: nonNegativeInt,
    lastFrame: nonNegativeInt,
    observations: positiveInt,
    rgbaSha256: sha256Schema,
    tiles: z.array(z.number().int().min(0).max(0x7ff)).min(1).max(16),
    tileDataBase64: base64Schema,
  })
  .strict();

export const vdpSpriteSheetSchema = z
  .object({
    image: z.string().min(1),
    width: positiveInt,
    height: positiveInt,
    frames: z.array(
      z
        .object({
          spriteId: z.string().min(1),
          x: nonNegativeInt,
          y: nonNegativeInt,
          width: z.number().int().min(8).max(32),
          height: z.number().int().min(8).max(32),
        })
        .strict(),
    ),
  })
  .strict();

export const vdpAnimationSchema = z
  .object({
    id: z.string().min(1),
    slot: z.number().int().min(0).max(79),
    startFrame: nonNegativeInt,
    endFrame: nonNegativeInt,
    frameCount: positiveInt,
    loop: z.boolean(),
    repetitions: z.number().int().min(1).max(100000),
    frames: z
      .array(
        z
          .object({
            spriteId: z.string().min(1),
            durationFrames: positiveInt,
          })
          .strict(),
      )
      .min(2)
      .max(MAX_VDP_ASSETS_MAX_ANIMATION_FRAMES),
  })
  .strict();

export const vdpAssetArtifactSchema = z
  .object({
    kind: z.enum(["scene", "sprite-sheet"]),
    path: z.string().min(1),
    width: positiveInt,
    height: positiveInt,
    sha256: sha256Schema,
    sceneId: z.string().min(1).optional(),
  })
  .strict();

export const vdpAssetsSummarySchema = z
  .object({
    frames: positiveInt,
    displayEnabledFrames: nonNegativeInt,
    displayDisabledFrames: nonNegativeInt,
    scenes: nonNegativeInt,
    staticScenes: nonNegativeInt,
    dynamicScenes: nonNegativeInt,
    scrollingScenes: nonNegativeInt,
    palettes: nonNegativeInt,
    tiles: nonNegativeInt,
    spriteFrames: nonNegativeInt,
    animations: nonNegativeInt,
    levels: nonNegativeInt,
    artifacts: nonNegativeInt,
  })
  .strict();

export const vdpAssetsReportSchema = z
  .object({
    schemaVersion: z.literal(VDP_ASSETS_SCHEMA_VERSION),
    format: z.literal(VDP_ASSETS_FORMAT),
    source: hardwareTraceSourceSchema,
    rom: z.object({ size: positiveInt, sha256: sha256Schema }).strict(),
    config: z
      .object({
        mode: z.enum(["emulator", "trace"]),
        framesRequested: nonNegativeInt,
        analyzedFrames: positiveInt,
        firstFrame: nonNegativeInt,
        lastFrame: nonNegativeInt,
        region: z.enum(["ntsc", "pal"]),
        maxScenes: z.number().int().min(1).max(MAX_VDP_ASSETS_MAX_SCENES),
        maxSpriteFrames: z.number().int().min(1).max(MAX_VDP_ASSETS_MAX_SPRITE_FRAMES),
        maxAnimations: z.number().int().min(0).max(MAX_VDP_ASSETS_MAX_ANIMATIONS),
        maxLevels: z.number().int().min(0).max(MAX_VDP_ASSETS_MAX_LEVELS),
        maxAnimationFrames: z.number().int().min(2).max(MAX_VDP_ASSETS_MAX_ANIMATION_FRAMES),
        sheetWidth: z.number().int().min(64).max(MAX_VDP_ASSETS_SHEET_WIDTH),
      })
      .strict(),
    summary: vdpAssetsSummarySchema,
    palettes: z.array(vdpPaletteSchema),
    tileset: vdpTilesetSchema,
    scenes: z.array(vdpSceneSchema),
    levels: z.array(vdpLevelSchema),
    sprites: z.array(vdpSpriteFrameSchema),
    spriteSheet: vdpSpriteSheetSchema,
    animations: z.array(vdpAnimationSchema),
    artifacts: z.array(vdpAssetArtifactSchema),
    warnings: z.array(z.string()),
  })
  .strict();

export type VdpAssetsReport = z.infer<typeof vdpAssetsReportSchema>;
export type VdpPalette = z.infer<typeof vdpPaletteSchema>;
export type VdpTile = z.infer<typeof vdpTileSchema>;
export type VdpScene = z.infer<typeof vdpSceneSchema>;
export type VdpLevel = z.infer<typeof vdpLevelSchema>;
export type VdpSpriteFrame = z.infer<typeof vdpSpriteFrameSchema>;
export type VdpAnimation = z.infer<typeof vdpAnimationSchema>;
export type VdpAssetArtifact = z.infer<typeof vdpAssetArtifactSchema>;

export type VdpAssetsValidationResult =
  | { success: true; report: VdpAssetsReport }
  | { success: false; errors: string[] };

export class VdpAssetsValidationError extends Error {
  readonly errors: string[];
  constructor(errors: string[]) {
    super(`Invalid vdp-assets report: ${errors.join("; ")}`);
    this.name = "VdpAssetsValidationError";
    this.errors = errors;
  }
}

function decodeBase64(value: string): Buffer {
  return Buffer.from(value, "base64");
}

export function validateVdpAssetsReport(input: unknown): VdpAssetsValidationResult {
  const parsed = vdpAssetsReportSchema.safeParse(input);
  if (!parsed.success) return { success: false, errors: formatIssues(parsed.error) };
  const report = parsed.data as VdpAssetsReport;
  const errors: string[] = [];
  const issue = (path: string, message: string): void => {
    errors.push(`${path}: ${message}`);
  };

  const { summary, config } = report;
  if (summary.frames !== config.analyzedFrames) {
    issue("summary.frames", `expected analyzedFrames ${config.analyzedFrames}, got ${summary.frames}`);
  }
  if (config.firstFrame > config.lastFrame) issue("config.firstFrame", "must be <= lastFrame");
  if (summary.displayEnabledFrames + summary.displayDisabledFrames !== summary.frames) {
    issue("summary.displayEnabledFrames", "display-enabled + display-disabled frames must equal frames");
  }
  if (summary.scenes !== report.scenes.length) issue("summary.scenes", "must equal scenes.length");
  if (summary.palettes !== report.palettes.length) issue("summary.palettes", "must equal palettes.length");
  if (summary.tiles !== report.tileset.tiles.length) issue("summary.tiles", "must equal tileset.tiles.length");
  if (summary.tiles !== report.tileset.tileCount) issue("tileset.tileCount", "must equal tileset.tiles.length");
  if (summary.spriteFrames !== report.sprites.length) issue("summary.spriteFrames", "must equal sprites.length");
  if (summary.animations !== report.animations.length) issue("summary.animations", "must equal animations.length");
  if (summary.levels !== report.levels.length) issue("summary.levels", "must equal levels.length");
  if (summary.artifacts !== report.artifacts.length) issue("summary.artifacts", "must equal artifacts.length");

  const staticScenes = report.scenes.filter((scene) => scene.kind === "static").length;
  const dynamicScenes = report.scenes.filter((scene) => scene.kind === "dynamic").length;
  const scrollingScenes = report.scenes.filter((scene) => scene.kind === "scrolling").length;
  if (summary.staticScenes !== staticScenes) issue("summary.staticScenes", "must equal static scenes");
  if (summary.dynamicScenes !== dynamicScenes) issue("summary.dynamicScenes", "must equal dynamic scenes");
  if (summary.scrollingScenes !== scrollingScenes) issue("summary.scrollingScenes", "must equal scrolling scenes");

  const paletteIds = new Set<string>();
  report.palettes.forEach((palette, index) => {
    if (paletteIds.has(palette.id)) issue(`palettes[${index}].id`, `duplicate palette id ${palette.id}`);
    paletteIds.add(palette.id);
    if (palette.lastFrame < palette.firstFrame) issue(`palettes[${index}].lastFrame`, "must be >= firstFrame");
    const bytes = new Uint8Array(32);
    palette.colors.forEach((color, colorIndex) => {
      bytes[colorIndex * 2] = color.cram & 0xff;
      bytes[colorIndex * 2 + 1] = (color.cram >>> 8) & 0xff;
      const [r, g, b] = vdpColorToRgb(color.cram);
      if (color.rgb[0] !== r || color.rgb[1] !== g || color.rgb[2] !== b) {
        issue(`palettes[${index}].colors[${colorIndex}].rgb`, "does not match cram color");
      }
      const hex = `#${color.rgb.map((value) => value.toString(16).padStart(2, "0")).join("")}`;
      if (color.hex !== hex) issue(`palettes[${index}].colors[${colorIndex}].hex`, "does not match rgb");
    });
    if (sha256Bytes(bytes) !== palette.sha256) issue(`palettes[${index}].sha256`, "does not match colors");
    if (palette.sha256 !== undefined && palette.id !== `palette_${palette.paletteLine}_${palette.sha256.slice(0, 8)}`) {
      issue(`palettes[${index}].id`, "must be palette_<line>_<sha8>");
    }
  });

  const tileIndices = new Set<number>();
  let previousTile = -1;
  report.tileset.tiles.forEach((tile, index) => {
    if (tile.sourceIndex <= previousTile) {
      issue(`tileset.tiles[${index}].sourceIndex`, "tiles must be sorted by unique sourceIndex");
    }
    previousTile = tile.sourceIndex;
    tileIndices.add(tile.sourceIndex);
    const bytes = decodeBase64(tile.dataBase64);
    if (bytes.length !== 32) issue(`tileset.tiles[${index}].dataBase64`, "decoded length must be 32 bytes");
    if (sha256Bytes(bytes) !== tile.sha256) issue(`tileset.tiles[${index}].sha256`, "does not match dataBase64");
  });

  const sceneIds = new Set<string>();
  const artifactByPath = new Map<string, VdpAssetArtifact>();
  report.artifacts.forEach((artifact, index) => {
    if (artifact.path.includes("\\") || artifact.path.startsWith("/") || artifact.path.split("/").includes("..")) {
      issue(`artifacts[${index}].path`, "must be a safe relative path");
    }
    if (artifactByPath.has(artifact.path)) issue(`artifacts[${index}].path`, "duplicate artifact path");
    artifactByPath.set(artifact.path, artifact);
  });

  const levelIds = new Set<string>();
  const planeIds = new Set<string>();
  report.levels.forEach((level, index) => {
    const key = `${level.sceneId}:${level.plane}`;
    if (planeIds.has(key)) issue(`levels[${index}]`, `duplicate level for ${key}`);
    planeIds.add(key);
    if (levelIds.has(level.id)) issue(`levels[${index}].id`, `duplicate level id ${level.id}`);
    levelIds.add(level.id);
    const bytes = decodeBase64(level.wordsBase64);
    if (bytes.length !== level.columns * level.rows * 2) {
      issue(`levels[${index}].wordsBase64`, "decoded length must be columns*rows*2");
    }
    if (sha256Bytes(bytes) !== level.nameTableSha256) {
      issue(`levels[${index}].nameTableSha256`, "does not match wordsBase64");
    }
    if (level.widthPixels !== level.columns * 8 || level.heightPixels !== level.rows * 8) {
      issue(`levels[${index}]`, "widthPixels/heightPixels must be columns/rows * 8");
    }
    if (level.scrollable !== (level.oversized || level.scrollChanged)) {
      issue(`levels[${index}].scrollable`, "must equal oversized || scrollChanged");
    }
  });

  let previousSceneEnd = -1;
  report.scenes.forEach((scene, index) => {
    if (sceneIds.has(scene.id)) issue(`scenes[${index}].id`, `duplicate scene id ${scene.id}`);
    sceneIds.add(scene.id);
    if (scene.endFrame < scene.startFrame) issue(`scenes[${index}].endFrame`, "must be >= startFrame");
    if (scene.frameCount !== scene.endFrame - scene.startFrame + 1) {
      issue(`scenes[${index}].frameCount`, "must equal endFrame - startFrame + 1");
    }
    if (scene.startFrame <= previousSceneEnd) {
      issue(`scenes[${index}].startFrame`, "scenes must be chronological and non-overlapping");
    }
    previousSceneEnd = scene.endFrame;
    if (scene.endFrame < config.firstFrame || scene.endFrame > config.lastFrame) {
      issue(`scenes[${index}].endFrame`, "must be within config.firstFrame..config.lastFrame");
    }
    if (scene.startFrame < config.firstFrame) {
      issue(`scenes[${index}].startFrame`, "must be >= config.firstFrame");
    }
    if (scene.representativeFrame < scene.startFrame || scene.representativeFrame > scene.endFrame) {
      issue(`scenes[${index}].representativeFrame`, "must be within scene frames");
    }
    const expectedWidth = scene.h40 ? 320 : 256;
    const expectedHeight = scene.v30 ? 240 : 224;
    if (scene.width !== expectedWidth || scene.height !== expectedHeight) {
      issue(`scenes[${index}]`, "width/height do not match video mode");
    }
    const lines = new Set<number>();
    for (const [paletteIndex, paletteRef] of scene.palettes.entries()) {
      if (paletteRef.line !== paletteIndex) issue(`scenes[${index}].palettes[${paletteIndex}].line`, "must equal index");
      if (lines.has(paletteRef.line)) issue(`scenes[${index}].palettes[${paletteIndex}].line`, "duplicate line");
      lines.add(paletteRef.line);
      if (!paletteIds.has(paletteRef.paletteId)) {
        issue(`scenes[${index}].palettes[${paletteIndex}].paletteId`, "unknown palette id");
      }
    }
    const planes = new Set<string>();
    for (const [planeIndex, plane] of scene.planes.entries()) {
      if (planeIndex === 0 && plane.plane !== "A") issue(`scenes[${index}].planes[0].plane`, "must be A");
      if (planeIndex === 1 && plane.plane !== "B") issue(`scenes[${index}].planes[1].plane`, "must be B");
      if (planes.has(plane.plane)) issue(`scenes[${index}].planes[${planeIndex}].plane`, "duplicate plane");
      planes.add(plane.plane);
      const bytes = decodeBase64(plane.wordsBase64);
      if (bytes.length !== plane.columns * plane.rows * 2) {
        issue(`scenes[${index}].planes[${planeIndex}].wordsBase64`, "decoded length must be columns*rows*2");
      }
      if (sha256Bytes(bytes) !== plane.nameTableSha256) {
        issue(`scenes[${index}].planes[${planeIndex}].nameTableSha256`, "does not match wordsBase64");
      }
      const expectedBase = plane.plane === "A" ? scene.layout.planeABase : scene.layout.planeBBase;
      if (plane.baseAddress !== expectedBase) {
        issue(`scenes[${index}].planes[${planeIndex}].baseAddress`, "does not match layout base");
      }
      if (plane.columns !== scene.layout.planeColumns || plane.rows !== scene.layout.planeRows) {
        issue(`scenes[${index}].planes[${planeIndex}]`, "dimensions do not match layout");
      }
      let nonZero = 0;
      const distinct = new Set<number>();
      for (let offset = 0; offset + 1 < bytes.length; offset += 2) {
        const word = (bytes[offset] << 8) | bytes[offset + 1];
        if (word !== 0) nonZero++;
        distinct.add(word & 0x7ff);
      }
      if (plane.nonZeroEntries !== nonZero) issue(`scenes[${index}].planes[${planeIndex}].nonZeroEntries`, "mismatch");
      if (plane.distinctTiles !== distinct.size) issue(`scenes[${index}].planes[${planeIndex}].distinctTiles`, "mismatch");
      for (const tileIndex of distinct) {
        if (!tileIndices.has(tileIndex)) {
          issue(`scenes[${index}].planes[${planeIndex}]`, `tile ${tileIndex} is missing from tileset`);
        }
      }
      if (plane.levelId !== undefined) {
        const level = report.levels.find((candidate) => candidate.id === plane.levelId);
        if (!level) issue(`scenes[${index}].planes[${planeIndex}].levelId`, "unknown level id");
        else if (level.sceneId !== scene.id || level.plane !== plane.plane) {
          issue(`scenes[${index}].planes[${planeIndex}].levelId`, "level belongs to another scene/plane");
        }
      }
    }

    for (const [spriteIndex, sprite] of scene.sprites.entries()) {
      if (!report.sprites.some((frame) => frame.id === sprite.spriteId)) {
        issue(`scenes[${index}].sprites[${spriteIndex}].spriteId`, "unknown sprite id");
      }
    }

    const digests = scene.frameDigests;
    if (digests.static !== (digests.uniqueFrameCount === 1)) {
      issue(`scenes[${index}].frameDigests.static`, "must equal uniqueFrameCount === 1");
    }
    if (scene.kind === "static" && digests.uniqueFrameCount !== 1) {
      issue(`scenes[${index}].kind`, "static scene must have one unique frame");
    }
    if (scene.kind === "dynamic" && digests.uniqueFrameCount === 1) {
      issue(`scenes[${index}].kind`, "dynamic scene must have more than one unique frame");
    }
    if (scene.kind === "scrolling") {
      const scrolled = scene.scrollObserved.hscroll.changed || scene.scrollObserved.vscroll.changed;
      if (!scrolled) issue(`scenes[${index}].kind`, "scrolling scene requires changed scroll");
    }
    const artifact = artifactByPath.get(scene.image);
    if (!artifact) issue(`scenes[${index}].image`, "missing scene artifact");
    else if (artifact.kind !== "scene" || artifact.sceneId !== scene.id) {
      issue(`scenes[${index}].image`, "artifact must be scene image for this scene");
    }
  });

  const spriteIds = new Set<string>();
  report.sprites.forEach((sprite, index) => {
    if (spriteIds.has(sprite.id)) issue(`sprites[${index}].id`, `duplicate sprite id ${sprite.id}`);
    spriteIds.add(sprite.id);
    if (sprite.width !== sprite.widthTiles * 8 || sprite.height !== sprite.heightTiles * 8) {
      issue(`sprites[${index}]`, "width/height must be widthTiles/heightTiles * 8");
    }
    if (sprite.lastFrame < sprite.firstFrame) issue(`sprites[${index}].lastFrame`, "must be >= firstFrame");
    if (sprite.tiles.length !== sprite.widthTiles * sprite.heightTiles) {
      issue(`sprites[${index}].tiles`, "length must equal widthTiles*heightTiles");
    }
    const bytes = decodeBase64(sprite.tileDataBase64);
    if (bytes.length !== sprite.widthTiles * sprite.heightTiles * 32) {
      issue(`sprites[${index}].tileDataBase64`, "decoded length must be widthTiles*heightTiles*32");
    }
  });

  const sheetArtifact = artifactByPath.get(report.spriteSheet.image);
  if (!sheetArtifact) issue("spriteSheet.image", "missing sprite-sheet artifact");
  else if (sheetArtifact.kind !== "sprite-sheet") issue("spriteSheet.image", "artifact must be sprite-sheet");
  const sheetIds = new Set<string>();
  report.spriteSheet.frames.forEach((frame, index) => {
    if (!spriteIds.has(frame.spriteId)) issue(`spriteSheet.frames[${index}].spriteId`, "unknown sprite id");
    if (sheetIds.has(frame.spriteId)) issue(`spriteSheet.frames[${index}].spriteId`, "duplicate sheet frame");
    sheetIds.add(frame.spriteId);
    if (frame.x + frame.width > report.spriteSheet.width || frame.y + frame.height > report.spriteSheet.height) {
      issue(`spriteSheet.frames[${index}]`, "frame rectangle exceeds sheet bounds");
    }
  });
  if (sheetIds.size !== report.sprites.length) {
    issue("spriteSheet.frames", "must contain every sprite frame exactly once");
  }
  if (report.sprites.length === 0 && report.spriteSheet.frames.length !== 0) {
    issue("spriteSheet.frames", "must be empty when there are no sprites");
  }

  const animationIds = new Set<string>();
  report.animations.forEach((animation, index) => {
    if (animationIds.has(animation.id)) issue(`animations[${index}].id`, `duplicate animation id ${animation.id}`);
    animationIds.add(animation.id);
    if (animation.endFrame < animation.startFrame) issue(`animations[${index}].endFrame`, "must be >= startFrame");
    let sum = 0;
    animation.frames.forEach((frame, frameIndex) => {
      if (!spriteIds.has(frame.spriteId)) {
        issue(`animations[${index}].frames[${frameIndex}].spriteId`, "unknown sprite id");
      }
      if (frameIndex > 0 && animation.frames[frameIndex - 1].spriteId === frame.spriteId) {
        issue(`animations[${index}].frames[${frameIndex}]`, "adjacent animation frames must differ");
      }
      sum += frame.durationFrames;
    });
    if (animation.frameCount !== sum * animation.repetitions) {
      issue(`animations[${index}].frameCount`, "must equal sum(durationFrames) * repetitions");
    }
    if (animation.endFrame - animation.startFrame + 1 !== animation.frameCount) {
      issue(`animations[${index}].frameCount`, "must equal endFrame - startFrame + 1");
    }
    if (animation.loop && animation.repetitions < 2) {
      issue(`animations[${index}].repetitions`, "loop animation requires at least 2 repetitions");
    }
    if (!animation.loop && animation.repetitions !== 1) {
      issue(`animations[${index}].repetitions`, "non-loop animation must have 1 repetition");
    }
    if (animation.endFrame > config.lastFrame) {
      issue(`animations[${index}].endFrame`, "must be <= config.lastFrame");
    }
  });

  if (artifactByPath.size !== report.artifacts.length) {
    issue("artifacts", "artifact paths must be unique");
  }
  return errors.length === 0 ? { success: true, report } : { success: false, errors };
}

export function parseVdpAssetsReport(input: unknown): VdpAssetsReport {
  const result = validateVdpAssetsReport(input);
  if (!result.success) throw new VdpAssetsValidationError(result.errors);
  return result.report;
}

export function parseVdpAssetsReportJson(text: string): VdpAssetsReport {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new VdpAssetsValidationError([
      `JSON parse error: ${error instanceof Error ? error.message : String(error)}`,
    ]);
  }
  return parseVdpAssetsReport(parsed);
}

export function stringifyVdpAssetsReport(report: VdpAssetsReport, pretty = true): string {
  const validated = parseVdpAssetsReport(report);
  return pretty ? `${JSON.stringify(validated, null, 2)}\n` : JSON.stringify(validated);
}

export function computeVdpAssetsReportHash(report: VdpAssetsReport): string {
  return sha256Hex(canonicalJson(report));
}

// ---------------------------------------------------------------------------
// Опции
// ---------------------------------------------------------------------------

export interface VdpAssetsOptions {
  maxScenes?: number;
  maxSpriteFrames?: number;
  maxAnimations?: number;
  maxLevels?: number;
  maxAnimationFrames?: number;
  maxFrames?: number;
  sheetWidth?: number;
}

export interface VdpAssetsRomOptions extends VdpAssetsOptions {
  frames?: number;
  region?: VdpRegion;
  inputFrames?: EmulatorInputFrame[];
  maxSteps?: number;
  cyclesPerFrame?: number;
}

export interface ResolvedVdpAssetsOptions {
  maxScenes: number;
  maxSpriteFrames: number;
  maxAnimations: number;
  maxLevels: number;
  maxAnimationFrames: number;
  maxFrames: number;
  sheetWidth: number;
}

function intInRange(value: number | undefined, fallback: number, min: number, max: number, label: string): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new VdpAssetsError(`${label} must be an integer in ${min}..${max}`);
  }
  return value;
}

function resolveAssetOptions(options: VdpAssetsOptions = {}): ResolvedVdpAssetsOptions {
  return {
    maxScenes: intInRange(options.maxScenes, DEFAULT_VDP_ASSETS_MAX_SCENES, 1, MAX_VDP_ASSETS_MAX_SCENES, "maxScenes"),
    maxSpriteFrames: intInRange(
      options.maxSpriteFrames,
      DEFAULT_VDP_ASSETS_MAX_SPRITE_FRAMES,
      1,
      MAX_VDP_ASSETS_MAX_SPRITE_FRAMES,
      "maxSpriteFrames",
    ),
    maxAnimations: intInRange(
      options.maxAnimations,
      DEFAULT_VDP_ASSETS_MAX_ANIMATIONS,
      0,
      MAX_VDP_ASSETS_MAX_ANIMATIONS,
      "maxAnimations",
    ),
    maxLevels: intInRange(options.maxLevels, DEFAULT_VDP_ASSETS_MAX_LEVELS, 0, MAX_VDP_ASSETS_MAX_LEVELS, "maxLevels"),
    maxAnimationFrames: intInRange(
      options.maxAnimationFrames,
      DEFAULT_VDP_ASSETS_MAX_ANIMATION_FRAMES,
      2,
      MAX_VDP_ASSETS_MAX_ANIMATION_FRAMES,
      "maxAnimationFrames",
    ),
    maxFrames: intInRange(options.maxFrames, MAX_VDP_ASSETS_ANALYSIS_FRAMES, 1, MAX_VDP_ASSETS_ANALYSIS_FRAMES, "maxFrames"),
    sheetWidth: intInRange(options.sheetWidth, DEFAULT_VDP_ASSETS_SHEET_WIDTH, 64, MAX_VDP_ASSETS_SHEET_WIDTH, "sheetWidth"),
  };
}

// ---------------------------------------------------------------------------
// Реконструкция состояний VDP из HardwareTrace
// ---------------------------------------------------------------------------

export interface VdpTraceFrameState {
  frame: number;
  vdp: GenesisVdp;
}

/**
 * Восстанавливает состояние VDP на каждый кадр из дельт HardwareTrace.
 * Требует, чтобы трасса содержала регистры VDP и байты изменённых диапазонов VRAM.
 */
export function reconstructVdpTraceFrames(
  trace: HardwareTrace,
  options: { maxFrames?: number } = {},
): VdpTraceFrameState[] {
  const maxFrames = intInRange(options.maxFrames, MAX_VDP_ASSETS_ANALYSIS_FRAMES, 1, MAX_VDP_ASSETS_ANALYSIS_FRAMES, "maxFrames");
  if (trace.vdpDeltas.length === 0) {
    throw new VdpAssetsError("VDP trace has no vdpDeltas to analyze");
  }
  if (trace.vdpDeltas.some((delta) => delta.registers === undefined)) {
    throw new VdpAssetsError(
      "VDP trace has no VDP register deltas; use an ai-gen-reverser emulator HardwareTrace (oracle traces only carry VRAM)",
    );
  }
  for (const [index, delta] of trace.vdpDeltas.entries()) {
    if (delta.vram.rangesTruncated) {
      throw new VdpAssetsError(
        `VDP trace delta #${index} has truncated VRAM ranges; increase maxVdpDeltaRanges`,
      );
    }
    for (const range of delta.vram.ranges) {
      if (range.dataBase64 === undefined) {
        throw new VdpAssetsError(
          "VDP trace has no VRAM delta bytes; build the trace with includeVdpDeltaData: true",
        );
      }
      const decoded = decodeBase64(range.dataBase64);
      if (decoded.length !== range.length) {
        throw new VdpAssetsError(
          `VDP trace delta #${index} VRAM range ${range.offset}+${range.length} has ${decoded.length} decoded byte(s)`,
        );
      }
    }
  }
  const region: VdpRegion = trace.config.region === "pal" ? "pal" : "ntsc";
  const vram = new Uint8Array(0x10000);
  const cram = new Uint16Array(64);
  const vsram = new Uint16Array(64);
  const regs = new Uint8Array(24);
  const frames: VdpTraceFrameState[] = [];
  let currentFrame: number | null = null;
  const flush = (): void => {
    if (currentFrame === null) return;
    const vdp = new GenesisVdp({
      region,
      ...(trace.config.cyclesPerFrame !== undefined ? { cyclesPerFrame: trace.config.cyclesPerFrame } : {}),
    });
    vdp.regs.set(regs);
    vdp.vram.set(vram);
    vdp.cram.set(cram);
    vdp.vsram.set(vsram);
    frames.push({ frame: currentFrame, vdp });
  };
  for (const delta of trace.vdpDeltas) {
    if (delta.frame >= maxFrames) break;
    if (currentFrame !== null && delta.frame !== currentFrame) {
      flush();
    }
    currentFrame = delta.frame;
    for (const register of delta.registers ?? []) regs[register.index] = register.value & 0xff;
    for (const range of delta.vram.ranges) {
      const bytes = decodeBase64(range.dataBase64 ?? "");
      vram.set(bytes, range.offset);
    }
    for (const change of delta.cram?.changes ?? []) cram[change.index] = change.value & 0x1ff;
    for (const change of delta.vsram?.changes ?? []) vsram[change.index] = change.value & 0xffff;
  }
  flush();
  return frames;
}

// ---------------------------------------------------------------------------
// Низкоуровневые помощники VDP
// ---------------------------------------------------------------------------

function getPlaneDimensions(regs: Uint8Array): { columns: number; rows: number } {
  const h = regs[VDP_REG.TILEMAP_SIZE] & 3;
  const v = (regs[VDP_REG.TILEMAP_SIZE] >> 4) & 3;
  return {
    columns: h === 0 ? 32 : h === 1 ? 64 : h === 3 ? 128 : 32,
    rows: v === 0 ? 32 : v === 1 ? 64 : v === 2 ? 96 : 128,
  };
}

function planeABase(regs: Uint8Array): number {
  return (regs[VDP_REG.PLANE_A] & 0x38) << 10;
}

function planeBBase(regs: Uint8Array): number {
  return (regs[VDP_REG.PLANE_B] & 0x07) << 13;
}

function windowBase(regs: Uint8Array): number {
  return (regs[VDP_REG.WINDOW] & 0x3e) << 10;
}

function spriteBase(regs: Uint8Array): number {
  return (regs[VDP_REG.SPRITE_TABLE] & 0x7f) << 9;
}

function hscrollBase(regs: Uint8Array): number {
  return (regs[VDP_REG.HSCROLL_TABLE] & 0x3f) << 10;
}

function readVramWord(vram: Uint8Array, address: number): number {
  const high = vram[address & 0xffff] ?? 0;
  const low = vram[(address + 1) & 0xffff] ?? 0;
  return (high << 8) | low;
}

function readVramBytesWrapped(vram: Uint8Array, base: number, length: number): Uint8Array {
  const out = new Uint8Array(length);
  let offset = base & 0xffff;
  let written = 0;
  while (written < length) {
    const chunk = Math.min(length - written, 0x10000 - offset);
    out.set(vram.subarray(offset, offset + chunk), written);
    written += chunk;
    offset = (offset + chunk) & 0xffff;
  }
  return out;
}

function bytesFromWords(words: Uint16Array): Uint8Array {
  const bytes = new Uint8Array(words.length * 2);
  for (let index = 0; index < words.length; index++) {
    bytes[index * 2] = (words[index] >>> 8) & 0xff;
    bytes[index * 2 + 1] = words[index] & 0xff;
  }
  return bytes;
}

function readPlaneWords(vdp: GenesisVdp, plane: "A" | "B"): { words: Uint16Array; columns: number; rows: number; base: number } {
  const { columns, rows } = getPlaneDimensions(vdp.regs);
  const base = plane === "A" ? planeABase(vdp.regs) : planeBBase(vdp.regs);
  const bytes = readVramBytesWrapped(vdp.vram, base, columns * rows * 2);
  const words = new Uint16Array(columns * rows);
  for (let index = 0; index < words.length; index++) {
    words[index] = (bytes[index * 2] << 8) | bytes[index * 2 + 1];
  }
  return { words, columns, rows, base };
}

function computeSceneSignature(vdp: GenesisVdp): string {
  const hash = crypto.createHash("sha256");
  const regs = vdp.regs;
  const header = Buffer.alloc(16);
  header[0] = vdp.displayEnabled ? 1 : 0;
  header[1] = vdp.h40 ? 1 : 0;
  header[2] = vdp.v30 ? 1 : 0;
  header[3] = regs[VDP_REG.MODE3] & 0x07;
  header.writeUInt16BE(planeABase(regs), 4);
  header.writeUInt16BE(planeBBase(regs), 6);
  header.writeUInt8(regs[VDP_REG.TILEMAP_SIZE] & 0xff, 8);
  header.writeUInt16BE(hscrollBase(regs), 10);
  header.writeUInt8(regs[VDP_REG.HSCROLL_TABLE] & 0xff, 12);
  hash.update(header);
  const { columns, rows } = getPlaneDimensions(regs);
  const tableBytes = columns * rows * 2;
  hash.update(readVramBytesWrapped(vdp.vram, planeABase(regs), tableBytes));
  hash.update(readVramBytesWrapped(vdp.vram, planeBBase(regs), tableBytes));
  return hash.digest("hex");
}

interface FrameScroll {
  hA: [number, number];
  hB: [number, number];
  vA: [number, number];
  vB: [number, number];
}

function computeFrameScroll(vdp: GenesisVdp): FrameScroll {
  const { columns, rows } = getPlaneDimensions(vdp.regs);
  const widthMask = columns * 8 - 1;
  const heightMask = rows * 8 - 1;
  const base = hscrollBase(vdp.regs);
  const hscrollMask = [0x00, 0x07, 0xf8, 0xff][vdp.regs[VDP_REG.MODE3] & 0x03];
  const hA: [number, number] = [Number.MAX_SAFE_INTEGER, -1];
  const hB: [number, number] = [Number.MAX_SAFE_INTEGER, -1];
  const extend = (range: [number, number], value: number): void => {
    if (value < range[0]) range[0] = value;
    if (value > range[1]) range[1] = value;
  };
  for (let line = 0; line < vdp.activeHeight; line++) {
    const hsLine = line & hscrollMask;
    const address = (base + hsLine * 4) & 0xffff;
    extend(hA, readVramWord(vdp.vram, address) & widthMask);
    extend(hB, readVramWord(vdp.vram, (address + 2) & 0xffff) & widthMask);
  }
  const vA: [number, number] = [Number.MAX_SAFE_INTEGER, -1];
  const vB: [number, number] = [Number.MAX_SAFE_INTEGER, -1];
  const perColumn = (vdp.regs[VDP_REG.MODE3] & 0x04) !== 0;
  if (perColumn) {
    const columnsCount = Math.ceil(vdp.activeWidth / 16);
    for (let column = 0; column < columnsCount; column++) {
      const idxA = ((column << 1) % 40) & 0xffff;
      const idxB = (((column << 1) + 1) % 40) & 0xffff;
      extend(vA, (vdp.vsram[idxA] ?? 0) & heightMask);
      extend(vB, (vdp.vsram[idxB] ?? 0) & heightMask);
    }
  } else {
    extend(vA, (vdp.vsram[0] ?? 0) & heightMask);
    extend(vB, (vdp.vsram[1] ?? 0) & heightMask);
  }
  return { hA, hB, vA, vB };
}

interface FrameInfo {
  renderSha256: string;
  sceneSignature: string;
  cramSha256: string;
  scroll: FrameScroll;
  displayEnabled: boolean;
  width: number;
  height: number;
}

function computeFrameInfo(state: VdpTraceFrameState): FrameInfo {
  const rendered = state.vdp.renderFrame(state.frame);
  const cramBytes = new Uint8Array(64 * 2);
  for (let index = 0; index < 64; index++) {
    cramBytes[index * 2] = state.vdp.cram[index] & 0xff;
    cramBytes[index * 2 + 1] = (state.vdp.cram[index] >>> 8) & 0xff;
  }
  return {
    renderSha256: sha256Bytes(rendered.rgba),
    sceneSignature: computeSceneSignature(state.vdp),
    cramSha256: sha256Bytes(cramBytes),
    scroll: computeFrameScroll(state.vdp),
    displayEnabled: rendered.displayEnabled,
    width: rendered.width,
    height: rendered.height,
  };
}

// ---------------------------------------------------------------------------
// Спрайты (SAT) и анимации
// ---------------------------------------------------------------------------

export interface ParsedSatEntry {
  slot: number;
  x: number;
  y: number;
  widthTiles: number;
  heightTiles: number;
  tileIndex: number;
  paletteLine: number;
  hflip: boolean;
  vflip: boolean;
  priority: boolean;
  link: number;
  rawX: number;
  rawY: number;
}

/** Разбирает активную цепочку SAT из VRAM и возвращает видимые на экране записи. */
export function parseVisibleSatEntries(vdp: GenesisVdp): ParsedSatEntry[] {
  const base = spriteBase(vdp.regs);
  const visited = new Set<number>();
  const entries: ParsedSatEntry[] = [];
  let index = 0;
  for (let parsed = 0; parsed < 80; parsed++) {
    if (visited.has(index)) break;
    visited.add(index);
    const address = (base + index * 8) & 0xffff;
    const rawY = readVramWord(vdp.vram, address) & 0x1ff;
    const sizeByte = vdp.vram[(address + 2) & 0xffff] ?? 0;
    const link = (vdp.vram[(address + 3) & 0xffff] ?? 0) & 0x7f;
    const attr = readVramWord(vdp.vram, (address + 4) & 0xffff);
    const rawX = readVramWord(vdp.vram, (address + 6) & 0xffff) & 0x1ff;
    const widthTiles = ((sizeByte >> 2) & 3) + 1;
    const heightTiles = (sizeByte & 3) + 1;
    const x = rawX - 128;
    const y = rawY - 128;
    const visible =
      rawX !== 0 &&
      rawY !== 0 &&
      x + widthTiles * 8 > 0 &&
      x < vdp.activeWidth &&
      y + heightTiles * 8 > 0 &&
      y < vdp.activeHeight;
    if (visible) {
      entries.push({
        slot: index,
        x,
        y,
        widthTiles,
        heightTiles,
        tileIndex: attr & 0x7ff,
        paletteLine: (attr >> 13) & 3,
        hflip: (attr & 0x0800) !== 0,
        vflip: (attr & 0x1000) !== 0,
        priority: (attr & 0x8000) !== 0,
        link,
        rawX,
        rawY,
      });
    }
    if (link === 0 || link >= 80) break;
    index = link;
  }
  return entries;
}

interface ComposedSprite {
  width: number;
  height: number;
  rgba: Uint8Array;
  tiles: number[];
  tileBytes: Uint8Array;
}

function composeSprite(entry: ParsedSatEntry, vdp: GenesisVdp): ComposedSprite {
  const width = entry.widthTiles * 8;
  const height = entry.heightTiles * 8;
  const rgba = new Uint8Array(width * height * 4);
  const tiles: number[] = [];
  const tileBytes = new Uint8Array(entry.widthTiles * entry.heightTiles * 32);
  const paletteBase = entry.paletteLine * 16;
  for (let col = 0; col < entry.widthTiles; col++) {
    for (let row = 0; row < entry.heightTiles; row++) {
      const tileNumber = (entry.tileIndex + col * entry.heightTiles + row) & 0x7ff;
      tiles.push(tileNumber);
      const tileOffset = tileNumber * 32;
      tileBytes.set(vdp.vram.subarray(tileOffset, tileOffset + 32), (col * entry.heightTiles + row) * 32);
      for (let py = 0; py < 8; py++) {
        for (let px = 0; px < 8; px++) {
          const byte = vdp.vram[tileOffset + py * 4 + (px >> 1)] ?? 0;
          const color = (px & 1) === 0 ? (byte >> 4) & 0x0f : byte & 0x0f;
          if (color === 0) continue;
          const rgb = vdpColorToRgb(vdp.cram[paletteBase + color] & 0x1ff);
          const imageX = col * 8 + px;
          const imageY = row * 8 + py;
          const outX = entry.hflip ? width - 1 - imageX : imageX;
          const outY = entry.vflip ? height - 1 - imageY : imageY;
          const out = (outY * width + outX) * 4;
          rgba[out] = rgb[0];
          rgba[out + 1] = rgb[1];
          rgba[out + 2] = rgb[2];
          rgba[out + 3] = 255;
        }
      }
    }
  }
  return { width, height, rgba, tiles, tileBytes };
}

function spriteVisualKey(composed: ComposedSprite): string {
  return `${composed.width}x${composed.height}:${sha256Bytes(composed.rgba)}`;
}

interface InternalSpriteFrame {
  id: string;
  width: number;
  height: number;
  widthTiles: number;
  heightTiles: number;
  paletteLine: number;
  hflip: boolean;
  vflip: boolean;
  priority: boolean;
  x: number;
  y: number;
  firstFrame: number;
  lastFrame: number;
  observations: number;
  rgbaSha256: string;
  tiles: number[];
  tileDataBase64: string;
  rgba: Uint8Array;
}

interface AnimationRun {
  spriteId: string;
  durationFrames: number;
}

interface TrackState {
  slot: number;
  startFrame: number;
  lastFrame: number;
  runs: AnimationRun[];
}

interface SpriteTrackingResult {
  sprites: InternalSpriteFrame[];
  animations: VdpAnimation[];
  lookupFrame(entry: ParsedSatEntry, vdp: GenesisVdp): string | null;
}

function buildAnimationRuns(
  slot: number,
  startFrame: number,
  runs: AnimationRun[],
  maxAnimationFrames: number,
  warnings: Set<string>,
): Omit<VdpAnimation, "id"> | null {
  const n = runs.length;
  if (n < 2) return null;
  let loop = false;
  let prefix = 0;
  let period = 0;
  let repetitions = 1;
  for (let s = 0; s <= n - 2 && !loop; s++) {
    const remaining = n - s;
    for (let p = 1; p * 2 <= remaining; p++) {
      if (remaining % p !== 0) continue;
      let ok = true;
      for (let i = s + p; i < n; i++) {
        const current = runs[i];
        const expected = runs[s + ((i - s) % p)];
        if (
          current.spriteId !== expected.spriteId ||
          current.durationFrames !== expected.durationFrames
        ) {
          ok = false;
          break;
        }
      }
      if (ok) {
        loop = true;
        prefix = s;
        period = p;
        repetitions = remaining / p;
        break;
      }
    }
  }
  let animationRuns: AnimationRun[];
  let animationStartFrame = startFrame;
  if (loop) {
    animationRuns = runs.slice(prefix, prefix + period);
    for (let i = 0; i < prefix; i++) animationStartFrame += runs[i].durationFrames;
  } else {
    animationRuns = runs;
  }
  if (animationRuns.length > maxAnimationFrames) {
    animationRuns = animationRuns.slice(0, maxAnimationFrames);
    loop = false;
    repetitions = 1;
    warnings.add(`animation for SAT slot ${slot} truncated to ${maxAnimationFrames} key frame(s)`);
  }
  if (animationRuns.length < 2) return null;
  const cycleFrames = animationRuns.reduce((sum, run) => sum + run.durationFrames, 0);
  const frameCount = cycleFrames * repetitions;
  return {
    slot,
    startFrame: animationStartFrame,
    endFrame: animationStartFrame + frameCount - 1,
    frameCount,
    loop,
    repetitions,
    frames: animationRuns.map((run) => ({
      spriteId: run.spriteId,
      durationFrames: run.durationFrames,
    })),
  };
}

function trackSprites(
  frames: VdpTraceFrameState[],
  infos: FrameInfo[],
  options: ResolvedVdpAssetsOptions,
  warnings: Set<string>,
): SpriteTrackingResult {
  const spriteMap = new Map<string, InternalSpriteFrame>();
  const sprites: InternalSpriteFrame[] = [];
  const candidates: Array<{ slot: number; startFrame: number; runs: AnimationRun[] }> = [];
  const tracks = new Map<number, TrackState>();
  let spriteCapWarned = false;
  let animationCapWarned = false;

  const internSprite = (entry: ParsedSatEntry, vdp: GenesisVdp, frame: number): InternalSpriteFrame | null => {
    const composed = composeSprite(entry, vdp);
    const rgbaSha256 = sha256Bytes(composed.rgba);
    const key = `${composed.width}x${composed.height}:${rgbaSha256}`;
    const existing = spriteMap.get(key);
    if (existing) {
      existing.lastFrame = Math.max(existing.lastFrame, frame);
      existing.observations++;
      return existing;
    }
    if (sprites.length >= options.maxSpriteFrames) {
      if (!spriteCapWarned) {
        warnings.add(`sprite frames truncated to ${options.maxSpriteFrames} unique frame(s)`);
        spriteCapWarned = true;
      }
      return null;
    }
    const sprite: InternalSpriteFrame = {
      id: `sprite_${String(sprites.length + 1).padStart(4, "0")}`,
      width: composed.width,
      height: composed.height,
      widthTiles: entry.widthTiles,
      heightTiles: entry.heightTiles,
      paletteLine: entry.paletteLine,
      hflip: entry.hflip,
      vflip: entry.vflip,
      priority: entry.priority,
      x: entry.x,
      y: entry.y,
      firstFrame: frame,
      lastFrame: frame,
      observations: 1,
      rgbaSha256,
      tiles: composed.tiles,
      tileDataBase64: bytesToBase64(composed.tileBytes),
      rgba: composed.rgba,
    };
    spriteMap.set(key, sprite);
    sprites.push(sprite);
    return sprite;
  };

  const finalizeTrack = (track: TrackState): void => {
    if (track.runs.length >= 2) {
      candidates.push({ slot: track.slot, startFrame: track.startFrame, runs: track.runs });
    }
  };

  for (let frameIndex = 0; frameIndex < frames.length; frameIndex++) {
    const state = frames[frameIndex];
    const info = infos[frameIndex];
    if (!info.displayEnabled) {
      for (const track of tracks.values()) finalizeTrack(track);
      tracks.clear();
      continue;
    }
    const entries = parseVisibleSatEntries(state.vdp);
    const observed = new Map<number, { entry: ParsedSatEntry; sprite: InternalSpriteFrame }>();
    for (const entry of entries) {
      const sprite = internSprite(entry, state.vdp, state.frame);
      if (sprite) observed.set(entry.slot, { entry, sprite });
    }
    // Трекинг ведём по слотам SAT, чтобы отделить движение от смены кадра анимации.
    for (const [slot, track] of [...tracks.entries()]) {
      if (!observed.has(slot)) {
        finalizeTrack(track);
        tracks.delete(slot);
      }
    }
    for (const [slot, { sprite }] of observed) {
      let track = tracks.get(slot);
      if (track && track.lastFrame !== state.frame - 1) {
        finalizeTrack(track);
        tracks.delete(slot);
        track = undefined;
      }
      if (!track) {
        track = {
          slot,
          startFrame: state.frame,
          lastFrame: state.frame,
          runs: [{ spriteId: sprite.id, durationFrames: 1 }],
        };
        tracks.set(slot, track);
      } else {
        track.lastFrame = state.frame;
        const last = track.runs[track.runs.length - 1];
        if (last.spriteId === sprite.id) last.durationFrames++;
        else track.runs.push({ spriteId: sprite.id, durationFrames: 1 });
      }
    }
  }
  for (const track of tracks.values()) finalizeTrack(track);

  candidates.sort((a, b) => a.startFrame - b.startFrame || a.slot - b.slot);
  const animations: VdpAnimation[] = [];
  for (const candidate of candidates) {
    const built = buildAnimationRuns(
      candidate.slot,
      candidate.startFrame,
      candidate.runs,
      options.maxAnimationFrames,
      warnings,
    );
    if (!built) continue;
    if (animations.length >= options.maxAnimations) {
      if (!animationCapWarned) {
        warnings.add(`animations truncated to ${options.maxAnimations}`);
        animationCapWarned = true;
      }
      break;
    }
    animations.push({ id: `anim_${String(animations.length + 1).padStart(3, "0")}`, ...built });
  }

  const lookupFrame = (entry: ParsedSatEntry, vdp: GenesisVdp): string | null => {
    const composed = composeSprite(entry, vdp);
    return spriteMap.get(spriteVisualKey(composed))?.id ?? null;
  };

  return { sprites, animations, lookupFrame };
}

// ---------------------------------------------------------------------------
// Рендер PNG-артефактов
// ---------------------------------------------------------------------------

function encodePngRgba(width: number, height: number, rgba: Uint8Array): Buffer {
  if (rgba.length !== width * height * 4) {
    throw new VdpAssetsError(`PNG RGBA buffer has ${rgba.length} bytes, expected ${width * height * 4}`);
  }
  const png = new PNG({ width, height });
  png.data = Buffer.from(rgba);
  return PNG.sync.write(png);
}

export interface VdpAssetFile {
  path: string;
  kind: "scene" | "sprite-sheet";
  width: number;
  height: number;
  png: Buffer;
  sha256: string;
  sceneId?: string;
}

export interface VdpAssetAnalysis {
  report: VdpAssetsReport;
  files: VdpAssetFile[];
}

function hexColor(rgb: [number, number, number]): string {
  return `#${rgb.map((value) => value.toString(16).padStart(2, "0")).join("")}`;
}

// ---------------------------------------------------------------------------
// Основной анализ трассы
// ---------------------------------------------------------------------------

interface SceneSegment {
  startIndex: number;
  endIndex: number;
}

function extractScenes(
  frames: VdpTraceFrameState[],
  infos: FrameInfo[],
  options: ResolvedVdpAssetsOptions,
  warnings: Set<string>,
  tracking: SpriteTrackingResult,
): { scenes: VdpScene[]; levels: VdpLevel[]; files: VdpAssetFile[]; tiles: VdpTile[]; palettes: VdpPalette[] } {
  const segments: SceneSegment[] = [];
  let current: SceneSegment | null = null;
  for (let index = 0; index < frames.length; index++) {
    const info = infos[index];
    if (!info.displayEnabled) {
      if (current) {
        segments.push(current);
        current = null;
      }
      continue;
    }
    if (current && infos[current.endIndex].sceneSignature === info.sceneSignature) {
      current.endIndex = index;
    } else {
      if (current) segments.push(current);
      current = { startIndex: index, endIndex: index };
    }
  }
  if (current) segments.push(current);
  let keptSegments = segments;
  if (segments.length > options.maxScenes) {
    warnings.add(`scenes truncated to ${options.maxScenes} of ${segments.length} segment(s)`);
    keptSegments = segments.slice(0, options.maxScenes);
  }

  const palettes: VdpPalette[] = [];
  const paletteByKey = new Map<string, VdpPalette>();
  const tileByIndex = new Map<number, VdpTile>();
  const levels: VdpLevel[] = [];
  const scenes: VdpScene[] = [];
  const files: VdpAssetFile[] = [];
  let levelCapWarned = false;

  for (const segment of keptSegments) {
    const sceneId = `scene_${String(scenes.length + 1).padStart(3, "0")}`;
    const segmentFrames = frames.slice(segment.startIndex, segment.endIndex + 1);
    const segmentInfos = infos.slice(segment.startIndex, segment.endIndex + 1);
    const digestCounts = new Map<string, number>();
    for (const info of segmentInfos) {
      digestCounts.set(info.renderSha256, (digestCounts.get(info.renderSha256) ?? 0) + 1);
    }
    let bestDigest = "";
    let bestCount = 0;
    for (const [digest, count] of digestCounts) {
      if (count > bestCount) {
        bestDigest = digest;
        bestCount = count;
      }
    }
    let representativeOffset = segmentInfos.length - 1;
    if (bestCount >= 2) {
      const offset = segmentInfos.findIndex((info) => info.renderSha256 === bestDigest);
      if (offset >= 0) representativeOffset = offset;
    }
    const representativeIndex = segment.startIndex + representativeOffset;
    const representative = frames[representativeIndex].frame;
    const vdp = frames[representativeIndex].vdp;

    const palettesRef: VdpScene["palettes"] = [];
    for (let line = 0; line < 4; line++) {
      const bytes = new Uint8Array(32);
      const colors: VdpPalette["colors"] = [];
      for (let colorIndex = 0; colorIndex < 16; colorIndex++) {
        const cram = vdp.cram[line * 16 + colorIndex] & 0x1ff;
        bytes[colorIndex * 2] = cram & 0xff;
        bytes[colorIndex * 2 + 1] = (cram >>> 8) & 0xff;
        const rgb = vdpColorToRgb(cram);
        colors.push({ cram, rgb: [rgb[0], rgb[1], rgb[2]], hex: hexColor(rgb) });
      }
      const sha256 = sha256Bytes(bytes);
      const paletteId = `palette_${line}_${sha256.slice(0, 8)}`;
      let palette: VdpPalette | undefined = paletteByKey.get(paletteId);
      if (!palette) {
        palette = {
          id: paletteId,
          paletteLine: line,
          colors,
          sha256,
          firstFrame: segmentFrames[0].frame,
          lastFrame: segmentFrames[segmentFrames.length - 1].frame,
          sceneIds: [sceneId],
        };
        paletteByKey.set(paletteId, palette);
        palettes.push(palette);
      } else {
        palette.firstFrame = Math.min(palette.firstFrame, segmentFrames[0].frame);
        palette.lastFrame = Math.max(palette.lastFrame, segmentFrames[segmentFrames.length - 1].frame);
        if (!palette.sceneIds.includes(sceneId)) palette.sceneIds.push(sceneId);
      }
      palettesRef.push({ line, paletteId });
    }

    const scroll = {
      hscroll: {
        changed: false,
        minA: Number.MAX_SAFE_INTEGER,
        maxA: -1,
        minB: Number.MAX_SAFE_INTEGER,
        maxB: -1,
      },
      vscroll: {
        changed: false,
        minA: Number.MAX_SAFE_INTEGER,
        maxA: -1,
        minB: Number.MAX_SAFE_INTEGER,
        maxB: -1,
      },
    };
    for (const info of segmentInfos) {
      const s = info.scroll;
      scroll.hscroll.minA = Math.min(scroll.hscroll.minA, s.hA[0]);
      scroll.hscroll.maxA = Math.max(scroll.hscroll.maxA, s.hA[1]);
      scroll.hscroll.minB = Math.min(scroll.hscroll.minB, s.hB[0]);
      scroll.hscroll.maxB = Math.max(scroll.hscroll.maxB, s.hB[1]);
      scroll.vscroll.minA = Math.min(scroll.vscroll.minA, s.vA[0]);
      scroll.vscroll.maxA = Math.max(scroll.vscroll.maxA, s.vA[1]);
      scroll.vscroll.minB = Math.min(scroll.vscroll.minB, s.vB[0]);
      scroll.vscroll.maxB = Math.max(scroll.vscroll.maxB, s.vB[1]);
    }
    scroll.hscroll.changed = scroll.hscroll.minA !== scroll.hscroll.maxA || scroll.hscroll.minB !== scroll.hscroll.maxB;
    scroll.vscroll.changed = scroll.vscroll.minA !== scroll.vscroll.maxA || scroll.vscroll.minB !== scroll.vscroll.maxB;

    const { columns, rows } = getPlaneDimensions(vdp.regs);
    const planes: VdpScene["planes"] = [];
    for (const planeName of ["A", "B"] as const) {
      const { words, base } = readPlaneWords(vdp, planeName);
      let nonZeroEntries = 0;
      const distinctTiles = new Set<number>();
      for (const word of words) {
        if (word !== 0) nonZeroEntries++;
        distinctTiles.add(word & 0x7ff);
      }
      for (const tileIndex of distinctTiles) {
        const tileOffset = tileIndex * 32;
        const bytes = new Uint8Array(vdp.vram.subarray(tileOffset, tileOffset + 32));
        const sha256 = sha256Bytes(bytes);
        const existing = tileByIndex.get(tileIndex);
        if (!existing) {
          tileByIndex.set(tileIndex, {
            sourceIndex: tileIndex,
            sha256,
            dataBase64: bytesToBase64(bytes),
          });
        } else if (existing.sha256 !== sha256) {
          warnings.add(`VRAM tile ${tileIndex} content changed across scenes; tileset keeps the first version`);
        }
      }
      const wordsBytes = bytesFromWords(words);
      const nameTableSha256 = sha256Bytes(wordsBytes);
      const visibleColumns = Math.ceil(vdp.activeWidth / 8);
      const visibleRows = Math.ceil(vdp.activeHeight / 8);
      const oversized = columns > visibleColumns || rows > visibleRows;
      const scrollChanged = scroll.hscroll.changed || scroll.vscroll.changed;
      let levelId: string | undefined;
      if (nonZeroEntries > 0 && (oversized || scrollChanged)) {
        if (levels.length < options.maxLevels) {
          levelId = `level_${String(levels.length + 1).padStart(3, "0")}`;
          levels.push({
            id: levelId,
            sceneId,
            plane: planeName,
            baseAddress: base,
            columns,
            rows,
            widthPixels: columns * 8,
            heightPixels: rows * 8,
            oversized,
            scrollChanged,
            scrollable: oversized || scrollChanged,
            nameTableSha256,
            wordsBase64: bytesToBase64(wordsBytes),
            nonZeroEntries,
            distinctTiles: distinctTiles.size,
          });
        } else if (!levelCapWarned) {
          warnings.add(`levels truncated to ${options.maxLevels}`);
          levelCapWarned = true;
        }
      }
      planes.push({
        plane: planeName,
        baseAddress: base,
        columns,
        rows,
        wordsBase64: bytesToBase64(wordsBytes),
        nameTableSha256,
        nonZeroEntries,
        distinctTiles: distinctTiles.size,
        ...(levelId !== undefined ? { levelId } : {}),
      });
    }

    const sceneSprites: VdpScene["sprites"] = [];
    if (infos[representativeIndex].displayEnabled) {
      const entries = parseVisibleSatEntries(vdp);
      for (const entry of entries) {
        const spriteId = tracking.lookupFrame(entry, vdp);
        if (!spriteId) continue;
        sceneSprites.push({
          slot: entry.slot,
          spriteId,
          x: entry.x,
          y: entry.y,
          widthTiles: entry.widthTiles,
          heightTiles: entry.heightTiles,
          paletteLine: entry.paletteLine,
          hflip: entry.hflip,
          vflip: entry.vflip,
          priority: entry.priority,
        });
      }
    }

    const uniqueFrameCount = digestCounts.size;
    const uniquePaletteCount = new Set(segmentInfos.map((info) => info.cramSha256)).size;
    const kind: VdpScene["kind"] =
      scroll.hscroll.changed || scroll.vscroll.changed
        ? "scrolling"
        : uniqueFrameCount > 1
          ? "dynamic"
          : "static";
    const scene: VdpScene = {
      id: sceneId,
      startFrame: segmentFrames[0].frame,
      endFrame: segmentFrames[segmentFrames.length - 1].frame,
      frameCount: segmentFrames.length,
      representativeFrame: representative,
      kind,
      width: vdp.activeWidth,
      height: vdp.activeHeight,
      h40: vdp.h40,
      v30: vdp.v30,
      shadowHighlight: vdp.shadowHighlight,
      background: vdp.regs[VDP_REG.BACKGROUND_COLOR] & 0x3f,
      layout: {
        planeABase: planeABase(vdp.regs),
        planeBBase: planeBBase(vdp.regs),
        planeColumns: columns,
        planeRows: rows,
        windowBase: windowBase(vdp.regs),
        spriteBase: spriteBase(vdp.regs),
        hscrollBase: hscrollBase(vdp.regs),
        hscrollMode: vdp.regs[VDP_REG.MODE3] & 3,
        vscrollMode: (vdp.regs[VDP_REG.MODE3] & 4) !== 0 ? "per-column" : "full",
      },
      palettes: palettesRef,
      planes,
      sprites: sceneSprites,
      frameDigests: {
        static: uniqueFrameCount === 1,
        uniqueFrameCount,
        firstFrameSha256: segmentInfos[0].renderSha256,
        lastFrameSha256: segmentInfos[segmentInfos.length - 1].renderSha256,
        representativeFrameSha256: infos[representativeIndex].renderSha256,
        uniquePaletteCount,
      },
      scrollObserved: scroll,
      image: `scenes/${sceneId}.png`,
    };

    const rendered = vdp.renderFrame(representative);
    if (sha256Bytes(rendered.rgba) !== infos[representativeIndex].renderSha256) {
      throw new VdpAssetsError(`internal: rendered digest mismatch for ${sceneId}`);
    }
    const png = encodePngRgba(rendered.width, rendered.height, rendered.rgba);
    files.push({
      path: scene.image,
      kind: "scene",
      width: rendered.width,
      height: rendered.height,
      png,
      sha256: sha256Bytes(png),
      sceneId,
    });
    scenes.push(scene);
  }
  const tiles = [...tileByIndex.values()].sort((a, b) => a.sourceIndex - b.sourceIndex);
  return { scenes, levels, files, tiles, palettes };
}

// ---------------------------------------------------------------------------
// Сборка спрайт-листа и отчёта
// ---------------------------------------------------------------------------

function buildSpriteSheet(
  sprites: InternalSpriteFrame[],
  sheetWidthOption: number,
  warnings: Set<string>,
): { spriteSheet: VdpAssetsReport["spriteSheet"]; file: VdpAssetFile } {
  const ordered = [...sprites];
  if (ordered.length === 0) {
    const width = 1;
    const height = 1;
    const png = encodePngRgba(width, height, new Uint8Array(4));
    return {
      spriteSheet: { image: "sprites/sheet.png", width, height, frames: [] },
      file: {
        path: "sprites/sheet.png",
        kind: "sprite-sheet",
        width,
        height,
        png,
        sha256: sha256Bytes(png),
      },
    };
  }
  const maxFrameWidth = Math.max(...ordered.map((sprite) => sprite.width));
  const width = Math.max(sheetWidthOption, maxFrameWidth);
  if (width > sheetWidthOption) {
    warnings.add(`sprite sheet widened to ${width}px for frame width ${maxFrameWidth}px`);
  }
  const placements: Array<{ sprite: InternalSpriteFrame; x: number; y: number }> = [];
  let cursorX = 0;
  let cursorY = 0;
  let rowHeight = 0;
  for (const sprite of ordered) {
    if (cursorX + sprite.width > width) {
      cursorX = 0;
      cursorY += rowHeight;
      rowHeight = 0;
    }
    placements.push({ sprite, x: cursorX, y: cursorY });
    cursorX += sprite.width;
    rowHeight = Math.max(rowHeight, sprite.height);
  }
  const height = Math.max(1, cursorY + rowHeight);
  const canvas = new Uint8Array(width * height * 4);
  for (const placement of placements) {
    for (let y = 0; y < placement.sprite.height; y++) {
      const srcOffset = y * placement.sprite.width * 4;
      const dstOffset = ((placement.y + y) * width + placement.x) * 4;
      canvas.set(placement.sprite.rgba.subarray(srcOffset, srcOffset + placement.sprite.width * 4), dstOffset);
    }
  }
  const png = encodePngRgba(width, height, canvas);
  return {
    spriteSheet: {
      image: "sprites/sheet.png",
      width,
      height,
      frames: placements.map((placement) => ({
        spriteId: placement.sprite.id,
        x: placement.x,
        y: placement.y,
        width: placement.sprite.width,
        height: placement.sprite.height,
      })),
    },
    file: {
      path: "sprites/sheet.png",
      kind: "sprite-sheet",
      width,
      height,
      png,
      sha256: sha256Bytes(png),
    },
  };
}

function buildReportFromTrace(
  trace: HardwareTrace,
  options: ResolvedVdpAssetsOptions,
  mode: "emulator" | "trace",
  framesRequested: number,
  frames: VdpTraceFrameState[],
  infos: FrameInfo[],
  warnings: Set<string>,
): VdpAssetAnalysis {
  const tracking = trackSprites(frames, infos, options, warnings);
  const { scenes, levels, files: sceneFiles, tiles, palettes } = extractScenes(
    frames,
    infos,
    options,
    warnings,
    tracking,
  );
  const { spriteSheet, file: sheetFile } = buildSpriteSheet(tracking.sprites, options.sheetWidth, warnings);
  const files = [...sceneFiles, sheetFile];
  const artifacts: VdpAssetArtifact[] = files.map((file) => ({
    kind: file.kind,
    path: file.path,
    width: file.width,
    height: file.height,
    sha256: file.sha256,
    ...(file.sceneId !== undefined ? { sceneId: file.sceneId } : {}),
  }));
  const warningsList = [...warnings];
  const report: VdpAssetsReport = {
    schemaVersion: VDP_ASSETS_SCHEMA_VERSION,
    format: VDP_ASSETS_FORMAT,
    source: trace.source,
    rom: { size: trace.rom.size, sha256: trace.rom.sha256 },
    config: {
      mode,
      framesRequested,
      analyzedFrames: frames.length,
      firstFrame: frames[0].frame,
      lastFrame: frames[frames.length - 1].frame,
      region: trace.config.region === "pal" ? "pal" : "ntsc",
      maxScenes: options.maxScenes,
      maxSpriteFrames: options.maxSpriteFrames,
      maxAnimations: options.maxAnimations,
      maxLevels: options.maxLevels,
      maxAnimationFrames: options.maxAnimationFrames,
      sheetWidth: options.sheetWidth,
    },
    summary: {
      frames: frames.length,
      displayEnabledFrames: infos.filter((info) => info.displayEnabled).length,
      displayDisabledFrames: infos.filter((info) => !info.displayEnabled).length,
      scenes: scenes.length,
      staticScenes: scenes.filter((scene) => scene.kind === "static").length,
      dynamicScenes: scenes.filter((scene) => scene.kind === "dynamic").length,
      scrollingScenes: scenes.filter((scene) => scene.kind === "scrolling").length,
      palettes: palettes.length,
      tiles: tiles.length,
      spriteFrames: tracking.sprites.length,
      animations: tracking.animations.length,
      levels: levels.length,
      artifacts: artifacts.length,
    },
    palettes,
    tileset: {
      id: "tileset",
      tileCount: tiles.length,
      tiles,
    },
    scenes,
    levels,
    sprites: tracking.sprites.map((sprite) => ({
      id: sprite.id,
      width: sprite.width,
      height: sprite.height,
      widthTiles: sprite.widthTiles,
      heightTiles: sprite.heightTiles,
      paletteLine: sprite.paletteLine,
      hflip: sprite.hflip,
      vflip: sprite.vflip,
      priority: sprite.priority,
      x: sprite.x,
      y: sprite.y,
      firstFrame: sprite.firstFrame,
      lastFrame: sprite.lastFrame,
      observations: sprite.observations,
      rgbaSha256: sprite.rgbaSha256,
      tiles: sprite.tiles,
      tileDataBase64: sprite.tileDataBase64,
    })),
    spriteSheet,
    animations: tracking.animations,
    artifacts,
    warnings: warningsList,
  };
  return { report, files };
}

/**
 * Анализирует готовую VDP-трассу (HardwareTrace) и извлекает сцены, палитры,
 * тайлсет, спрайт-кадры, анимации и уровни в виде валидируемого отчёта + PNG.
 */
export function analyzeVdpTraceAssets(
  trace: HardwareTrace,
  options: VdpAssetsOptions & { mode?: "emulator" | "trace"; framesRequested?: number } = {},
): VdpAssetAnalysis {
  const resolved = resolveAssetOptions(options);
  const warnings = new Set<string>(trace.warnings);
  const maxDeltaFrame = Math.max(...trace.vdpDeltas.map((delta) => delta.frame));
  if (maxDeltaFrame >= resolved.maxFrames) {
    warnings.add(`trace frames truncated to ${resolved.maxFrames} (maxDeltaFrame=${maxDeltaFrame})`);
  }
  const frames = reconstructVdpTraceFrames(trace, { maxFrames: resolved.maxFrames });
  if (frames.length === 0) {
    throw new VdpAssetsError("VDP trace has no frames within the analysis frame limit");
  }
  const infos = frames.map((state) => computeFrameInfo(state));
  const framesRequested = options.framesRequested ?? trace.config.frames;
  const mode = options.mode ?? "trace";
  const analysis = buildReportFromTrace(trace, resolved, mode, framesRequested, frames, infos, warnings);
  const validation = validateVdpAssetsReport(analysis.report);
  if (!validation.success) {
    throw new VdpAssetsError(`internal vdp-assets report validation failed: ${validation.errors.join("; ")}`);
  }
  return analysis;
}

/**
 * Прогоняет ROM в эмуляторе с HardwareTrace (включая байты VRAM-дельт) и извлекает
 * VDP-ассеты без опоры на форматы сжатия и games-configs.
 */
export function extractVdpAssetsFromRom(rom: Uint8Array, options: VdpAssetsRomOptions = {}): VdpAssetAnalysis {
  if (rom.length === 0) throw new VdpAssetsError("ROM is empty");
  const frames = intInRange(options.frames, DEFAULT_VDP_ASSETS_FRAMES, 1, MAX_VDP_ASSETS_FRAMES, "frames");
  const region: VdpRegion = options.region ?? "ntsc";
  if (region !== "ntsc" && region !== "pal") throw new VdpAssetsError("region must be 'ntsc' or 'pal'");
  const cyclesPerFrame = options.cyclesPerFrame ?? cyclesPerFrameForRegion(region);
  if (!Number.isInteger(cyclesPerFrame) || cyclesPerFrame < 1) {
    throw new VdpAssetsError("cyclesPerFrame must be a positive integer");
  }
  const defaultMaxSteps = Math.min(MAX_VDP_ASSETS_STEPS, Math.max(1_000_000, frames * 500_000));
  const maxSteps = options.maxSteps ?? defaultMaxSteps;
  if (!Number.isInteger(maxSteps) || maxSteps < 1 || maxSteps > MAX_VDP_ASSETS_STEPS) {
    throw new VdpAssetsError(`maxSteps must be an integer in 1..${MAX_VDP_ASSETS_STEPS}`);
  }
  const resolved = resolveAssetOptions(options);
  const result = runM68kEmulator(rom, {
    maxFrames: frames,
    exceptionMode: "vector",
    vdpRegion: region,
    cyclesPerFrame,
    maxSteps,
    traceLimit: 0,
    maxRecordedWrites: 0,
    ...(options.inputFrames !== undefined ? { inputFrames: options.inputFrames } : {}),
    hardwareTrace: {
      includeVdpDeltaData: true,
      includeRamData: false,
      ramSnapshots: [],
      maxVdpDeltaRanges: MAX_VRAM_RANGES,
    },
  });
  if (!result.hardwareTrace) {
    throw new VdpAssetsError("emulator did not produce a HardwareTrace");
  }
  const warnings = new Set<string>();
  for (const warning of result.hardwareTrace.warnings) {
    if (!/^memoryWrites truncated to /.test(warning)) warnings.add(warning);
  }
  const states = reconstructVdpTraceFrames(result.hardwareTrace, { maxFrames: resolved.maxFrames });
  const infos = states.map((state) => computeFrameInfo(state));
  const analysis = buildReportFromTrace(
    result.hardwareTrace,
    resolved,
    "emulator",
    frames,
    states,
    infos,
    warnings,
  );
  const validation = validateVdpAssetsReport(analysis.report);
  if (!validation.success) {
    throw new VdpAssetsError(`internal vdp-assets report validation failed: ${validation.errors.join("; ")}`);
  }
  return analysis;
}
