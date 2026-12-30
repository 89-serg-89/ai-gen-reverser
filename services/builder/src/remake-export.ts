// Этап 7.1: экспорт Remake Pack из уже извлечённых ассетов (workspace/extracted/<game>).
// Node-only модуль; браузерный рантайм его не импортирует.

import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { z } from "zod";
import type { GameConfig } from "@ai-gen-reverser/contracts/types.js";
import {
  buildBasePackFromRemakePack,
  normalizeRomAddress,
  parseBasePack,
  sealBasePackMarkup,
  type BasePack,
} from "@ai-gen-reverser/contracts/base-pack.js";
import { parseMutabilityMarkupReport } from "@ai-gen-reverser/contracts/mutability-markup.js";
import {
  isSafeExactCoreFilePath,
  parseExactCoreArtifactJson,
  type ExactCoreFileRef,
} from "@ai-gen-reverser/contracts/exact-core.js";
import { parseScreenFlowManifestJson, type ScreenFlowCaptureManifest } from "@ai-gen-reverser/contracts/screen-flow.js";
import {
  parseRemakeFontAssetJson,
  parseTextsManifestJson,
  type TextsManifestOverlay,
} from "@ai-gen-reverser/contracts/texts.js";
import {
  parseTilesetAssetJson,
  parseTilesetManifestJson,
} from "@ai-gen-reverser/contracts/remake-graphics.js";
import {
  parseRemakeAudioManifestJson,
  splitRemakeAudioId,
} from "@ai-gen-reverser/contracts/remake-audio.js";
import {
  checkProjectBase,
  createProjectForBase,
  parseProject,
  parseProjectJson,
  type Project,
} from "@ai-gen-reverser/contracts/project.js";
import {
  rebaseProjectToBaseDetailed,
} from "@ai-gen-reverser/studio/project-session.js";
import { assembleRemakePack, type RemakeAssemblyReport } from "./remake-assemble.js";
import {
  DEFAULT_REMAKE_VIEWPORT,
  REMAKE_PACK_SCHEMA_VERSION,
  isSafeRemakeAssetPath,
  parseLevel,
  parseLogicProgram,
  parseRemakePack,
  parseSpriteAtlas,
  remakeCallGraphSchema,
  type LevelAsset,
  type RemakeAsset,
  type RemakeAudio,
  type RemakeAudioCues,
  type RemakeBinding,
  type RemakeFont,
  type RemakeLevel,
  type RemakeLogic,
  type RemakePack,
  type RemakePalette,
  type RemakeScene,
  type RemakeText,
  type RemakeSceneSprite,
  type RemakeSprite,
  type RemakeTileset,
  type SpriteAtlas,
} from "@ai-gen-reverser/contracts/remake-pack.js";
import { validateSoundBank } from "@ai-gen-reverser/contracts/sound-bank.js";
import { validateGameplayAsset } from "@ai-gen-reverser/contracts/gameplay.js";
import {
  GAME_MODEL_MAX_JSON_BYTES,
  validateGameModel,
} from "@ai-gen-reverser/contracts/game-model.js";
import { validateOpenLogicConfig } from "@ai-gen-reverser/contracts/open-logic.js";
import { getWorkspaceRoot, isInside, resolveRealPath } from "@ai-gen-reverser/contracts/node/path-guard.js";

export interface RemakeExportOptions {
  /** id игры (каталог workspace/extracted/<game>); при отсутствии выбирается единственная игра с manifest.json. */
  game?: string;
  /** Корень workspace (по умолчанию getWorkspaceRoot()). */
  workspaceRoot?: string;
  /** Готовый Project (объект) для сборки «Base + Project»; приоритетнее projectPath и дефолтного project.json. */
  project?: Project | unknown;
  /** Путь к JSON-файлу Project (абсолютный или относительно workspaceRoot). */
  projectPath?: string;
}

export interface RemakeExportResult {
  game: string;
  /** Итоговый Remake Pack, собранный из Base Pack + Project. */
  pack: RemakePack;
  /** Неизменяемая Base Pack v2 (первый Base Pack — извлечённая база). */
  basePack: BasePack;
  /** Применённый Project (дефолтный, из файла или переданный явно). */
  project: Project;
  /** Путь к итоговому pack.json относительно workspace (POSIX-разделители). */
  packPath: string;
  /** Путь к base.json (Base Pack v2) относительно workspace. */
  basePath: string;
  /** Каталог Base Pack относительно workspace (байты базовых ассетов). */
  baseDir: string;
  /** Путь к JSON проекта относительно workspace (или абсолютный, если проект вне workspace). */
  projectPath?: string;
  /** Каталог пака относительно workspace (POSIX-разделители). */
  remakeDir: string;
  /** Абсолютный путь к каталогу пака. */
  absoluteRemakeDir: string;
  /** Абсолютный путь к pack.json. */
  absolutePackPath: string;
  /** Абсолютный путь к base.json. */
  absoluteBasePath: string;
  /** Абсолютный путь к каталогу Base Pack. */
  absoluteBaseDir: string;
  /** Абсолютный путь к файлу проекта (если проект хранится в файле). */
  absoluteProjectPath?: string;
  /** Отчёт применения слоёв Project. */
  assembly: RemakeAssemblyReport;
  warnings: string[];
}

const identifierPattern = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
type RemakeScreenFlow = NonNullable<RemakePack["screenFlow"]>;

const manifestSchema = z
  .object({
    schemaVersion: z.number().optional(),
    game: z.string().optional(),
    header: z
      .object({
        name: z.string().optional(),
        domesticName: z.string().optional(),
        overseasName: z.string().optional(),
      })
      .passthrough()
      .optional(),
    graphics: z
      .object({
        status: z.string().optional(),
        titleScreenPath: z.string().optional(),
        palettePath: z.string().optional(),
        viewport: z
          .object({
            widthTiles: z.number().optional(),
            heightTiles: z.number().optional(),
          })
          .passthrough()
          .optional(),
      })
      .passthrough()
      .optional(),
    sound: z
      .object({
        tracks: z
          .array(
            z
              .object({
                key: z.string(),
                title: z.string().optional(),
                midiPath: z.string(),
                durationSeconds: z.number().optional(),
              })
              .passthrough(),
          )
          .optional(),
      })
      .passthrough()
      .optional(),
    logic: z
      .object({
        functions: z
          .array(
            z
              .object({
                key: z.string().optional(),
                name: z.string(),
                address: z.string(),
                endAddress: z.string(),
                instructionCount: z.number().optional(),
                filePath: z.string(),
                warnings: z.array(z.string()).optional(),
                signatures: z.array(z.string()).optional(),
                description: z.string().optional(),
              })
              .passthrough(),
          )
          .optional(),
        callGraph: z.unknown().optional(),
      })
      .passthrough()
      .optional(),
    warnings: z.array(z.string()).optional(),
  })
  .passthrough();

const paletteJsonSchema = z
  .object({
    palettes: z.array(
      z
        .object({
          colors: z.array(
            z
              .object({
                hex: z.string().regex(/^#[0-9a-fA-F]{6}$/),
              })
              .passthrough(),
          ),
        })
        .passthrough(),
    ),
  })
  .passthrough();

function sha256(buffer: Buffer): string {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function safeFileName(filePath: string): string {
  const base = path.basename(filePath).replace(/[^A-Za-z0-9._-]/g, "_");
  return base.length > 0 && base !== "." && base !== ".." ? base : "asset.bin";
}

interface PngSize {
  width: number;
  height: number;
}

function readPngSize(buffer: Buffer): PngSize | null {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (buffer.length < 24 || signature.some((byte, index) => buffer[index] !== byte)) return null;
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) return null;
  return { width, height };
}

function normalizeViewportSize(value: unknown, fallback: number): number {
  const num = typeof value === "number" ? value : Number.NaN;
  if (!Number.isInteger(num) || num < 8 || num > 1024) return fallback;
  return num;
}

async function resolveGame(
  extractedRoot: string,
  requested: string | undefined,
): Promise<{ game: string; manifestPath: string; manifest: z.infer<typeof manifestSchema> }> {
  let game = requested?.trim();
  if (game !== undefined && game.length > 0) {
    if (!identifierPattern.test(game)) {
      throw new Error(`Invalid game id: '${requested}' (letters, digits, '.', '_' or '-' only)`);
    }
  } else {
    const candidates: string[] = [];
    if (fs.existsSync(extractedRoot)) {
      for (const entry of fs.readdirSync(extractedRoot, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
        if (fs.existsSync(path.join(extractedRoot, entry.name, "manifest.json"))) {
          candidates.push(entry.name);
        }
      }
    }
    candidates.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    if (candidates.length === 0) {
      throw new Error(
        "No extracted game with manifest.json found; run full-reverse first or pass game id.",
      );
    }
    if (candidates.length > 1) {
      throw new Error(
        `Multiple extracted games found (${candidates.join(", ")}); specify game id, e.g. 'remake ${candidates[0]}'.`,
      );
    }
    game = candidates[0];
  }

  const gameDir = path.resolve(extractedRoot, game);
  if (!isInside(extractedRoot, gameDir) || gameDir === extractedRoot) {
    throw new Error(`Game directory escapes workspace/extracted: ${game}`);
  }
  const manifestAbs = path.join(gameDir, "manifest.json");
  if (!fs.existsSync(manifestAbs)) {
    throw new Error(
      `Extracted manifest not found: extracted/${game}/manifest.json (run full-reverse for '${game}' first)`,
    );
  }
  const realExtracted = await resolveRealPath(extractedRoot);
  const realGame = await resolveRealPath(gameDir);
  const realManifest = await resolveRealPath(manifestAbs);
  if (!isInside(realExtracted, realGame) || !isInside(realGame, realManifest)) {
    throw new Error(`Extracted game path escapes workspace/extracted via symlink: ${game}`);
  }

  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(manifestAbs, "utf-8"));
  } catch (error) {
    throw new Error(`Failed to parse manifest.json for '${game}': ${error instanceof Error ? error.message : String(error)}`);
  }
  const parsed = manifestSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`Invalid manifest.json for '${game}': ${parsed.error.issues[0]?.message ?? "schema mismatch"}`);
  }
  return { game, manifestPath: manifestAbs, manifest: parsed.data };
}

function readGameConfig(workspaceRoot: string, game: string): GameConfig | null {
  const configPath = path.join(workspaceRoot, "games-configs", `${game}.json`);
  if (!fs.existsSync(configPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, "utf-8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as GameConfig;
  } catch {
    return null;
  }
}

/**
 * Экспортирует версионируемый Remake Pack из уже извлечённых ассетов игры:
 * pack.json + копии ассетов в workspace/extracted/<game>/remake/assets/.
 * ROM, r2 и LLM не требуются; пути из manifest проверяются на выход за пределы extracted/<game>.
 */
export async function exportRemakePack(options: RemakeExportOptions = {}): Promise<RemakeExportResult> {
  const workspaceRoot = path.resolve(options.workspaceRoot ?? getWorkspaceRoot());
  const extractedRoot = path.join(workspaceRoot, "extracted");
  const { game, manifest } = await resolveGame(extractedRoot, options.game);
  const gameDirAbs = path.join(extractedRoot, game);
  const extractedRootAbs = extractedRoot;
  const realExtractedRoot = await resolveRealPath(extractedRootAbs);
  const config = readGameConfig(workspaceRoot, game);

  const warnings: string[] = [...(manifest.warnings ?? [])];
  const assets: RemakeAsset[] = [];
  const usedAssetPaths = new Set<string>();

  // Этап 13.1: разметка изменяемости Extractor (analysis/mutability_markup.json)
  // переносится в Base Pack.markup как дополнение к открытой логике/ядру.
  let markupExtras: unknown;
  {
    const markupReportAbs = path.join(gameDirAbs, "analysis", "mutability_markup.json");
    if (fs.existsSync(markupReportAbs) && fs.statSync(markupReportAbs).isFile()) {
      try {
        const realReport = await resolveRealPath(markupReportAbs);
        if (!isInside(realExtractedRoot, realReport)) {
          warnings.push("analysis.mutability_markup: symlink escapes workspace/extracted; skipped");
        } else {
          const report = parseMutabilityMarkupReport(
            JSON.parse(fs.readFileSync(markupReportAbs, "utf-8")) as unknown,
          );
          markupExtras = sealBasePackMarkup(report.markup);
        }
      } catch (error) {
        warnings.push(
          `analysis.mutability_markup: invalid mutability-markup report (${error instanceof Error ? error.message : String(error)}); skipped`,
        );
      }
    }
  }

  const remakeDirRel = `extracted/${game}/remake`;
  const remakeDirAbs = path.join(workspaceRoot, ...remakeDirRel.split("/"));
  const packRel = `${remakeDirRel}/pack.json`;
  // Этап 8.5: базовые ассеты хранятся отдельно от итоговых (assembled) ассетов,
  // чтобы правки Project не изменяли неизменяемую Base Pack.
  const baseDirRel = `${remakeDirRel}/base`;
  const baseDirAbs = path.join(remakeDirAbs, "base");
  const basePackRel = `${baseDirRel}/base.json`;
  const defaultProjectRel = `${remakeDirRel}/project.json`;
  const defaultProjectAbs = path.join(remakeDirAbs, "project.json");

  /** Проверка цели записи внутри extracted/ для переданного workspaceRoot (лексически и через realpath). */
  const resolveSafeOutputPath = async (candidateAbs: string): Promise<string> => {
    if (candidateAbs === extractedRootAbs || !isInside(extractedRootAbs, candidateAbs)) {
      throw new Error(`Refusing to write outside workspace/extracted: ${candidateAbs}`);
    }
    const realRoot = await resolveRealPath(extractedRootAbs);
    const realCandidate = await resolveRealPath(candidateAbs);
    if (!isInside(realRoot, realCandidate)) {
      throw new Error(`Refusing to write through symlink escaping workspace/extracted: ${candidateAbs}`);
    }
    return candidateAbs;
  };

  const readExtractedSource = async (sourcePath: string, label: string): Promise<Buffer | null> => {
    const candidate = path.isAbsolute(sourcePath)
      ? path.resolve(sourcePath)
      : path.resolve(workspaceRoot, sourcePath);
    if (!isInside(gameDirAbs, candidate)) {
      warnings.push(`${label}: path escapes extracted/${game} and was skipped: ${sourcePath}`);
      return null;
    }
    if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) {
      warnings.push(`${label}: file not found and was skipped: ${sourcePath}`);
      return null;
    }
    const realCandidate = await resolveRealPath(candidate);
    if (!isInside(realExtractedRoot, realCandidate)) {
      warnings.push(`${label}: symlink escapes workspace/extracted and was skipped: ${sourcePath}`);
      return null;
    }
    return fs.readFileSync(realCandidate);
  };

  // Этап 13.5: сохраняем метаданные и байты предыдущей Base Pack до очистки —
  // они нужны для перебазирования сохранённого проекта (перенос целей по
  // имени/адресу) и должны пережить неудачный auto-rebase для повторного запуска.
  let previousBasePack: BasePack | undefined;
  let previousBaseBytes: Buffer | undefined;
  {
    const previousBasePath = path.join(baseDirAbs, "base.json");
    if (fs.existsSync(previousBasePath) && fs.statSync(previousBasePath).isFile()) {
      const raw = fs.readFileSync(previousBasePath);
      try {
        previousBasePack = parseBasePack(JSON.parse(raw.toString("utf-8")));
        previousBaseBytes = raw;
      } catch {
        previousBasePack = undefined;
        previousBaseBytes = undefined;
      }
    }
  }

  // Очищаем каталог Base Pack от прошлых производных ассетов (с symlink-проверкой).
  if (fs.existsSync(baseDirAbs)) {
    const realExtracted = await resolveRealPath(extractedRootAbs);
    const realRemakeDir = await resolveRealPath(remakeDirAbs);
    const realBaseDir = await resolveRealPath(baseDirAbs);
    if (
      !isInside(realExtracted, realRemakeDir) ||
      !isInside(realRemakeDir, realBaseDir) ||
      realBaseDir === realRemakeDir
    ) {
      throw new Error(`Refusing to clean base pack directory outside remake dir: ${baseDirAbs}`);
    }
    fs.rmSync(baseDirAbs, { recursive: true, force: true });
  }
  // Старая base.json остаётся на диске до успешного перебазирования проекта:
  // при конфликте auto-rebase повторный экспорт снова увидит previousBase.
  if (previousBaseBytes !== undefined) {
    fs.mkdirSync(baseDirAbs, { recursive: true });
    fs.writeFileSync(path.join(baseDirAbs, "base.json"), previousBaseBytes);
  }

  const copyAsset = async (
    sourcePath: string,
    category:
      | "graphics"
      | "sounds"
      | "logic"
      | "levels"
      | "sprites"
      | "tilesets"
      | "gameplay"
      | "game-model"
      | "texts"
      | "other",
    kind: RemakeAsset["kind"],
    mediaType: RemakeAsset["mediaType"],
    label: string,
    preferredName?: string,
  ): Promise<RemakeAsset | null> => {
    const buffer = await readExtractedSource(sourcePath, label);
    if (!buffer) return null;
    const fileName = safeFileName(preferredName ?? sourcePath);
    const relAssetPath = `assets/${category}/${fileName}`;
    if (!isSafeRemakeAssetPath(relAssetPath)) {
      warnings.push(`${label}: could not derive a safe asset path from '${sourcePath}'`);
      return null;
    }
    if (usedAssetPaths.has(relAssetPath)) {
      warnings.push(`${label}: duplicate asset path '${relAssetPath}' skipped`);
      return null;
    }
    const targetAbs = path.join(baseDirAbs, ...relAssetPath.split("/"));
    if (!isInside(baseDirAbs, targetAbs)) {
      throw new Error(`Refusing to write base asset outside base dir: ${relAssetPath}`);
    }
    const safeTarget = await resolveSafeOutputPath(targetAbs);
    if (!isInside(baseDirAbs, safeTarget)) {
      throw new Error(`Refusing to write base asset outside base dir: ${relAssetPath}`);
    }
    fs.mkdirSync(path.dirname(safeTarget), { recursive: true });
    fs.writeFileSync(safeTarget, buffer);
    usedAssetPaths.add(relAssetPath);
    const asset: RemakeAsset = {
      path: relAssetPath,
      kind,
      mediaType,
      bytes: buffer.length,
      sha256: sha256(buffer),
    };
    assets.push(asset);
    return asset;
  };

  // 1. Палитра (если извлечена).
  const palettes: RemakePalette[] = [];
  const paletteSource = manifest.graphics?.palettePath;
  if (paletteSource) {
    const paletteBuffer = await readExtractedSource(paletteSource, "graphics.palette");
    if (paletteBuffer) {
      try {
        const parsedPalette = paletteJsonSchema.parse(JSON.parse(paletteBuffer.toString("utf-8")));
        const lines = parsedPalette.palettes
          .map((line) => line.colors.map((color) => color.hex))
          .filter((line) => line.length > 0);
        if (lines.length > 0) {
          const copied = await copyAsset(
            paletteSource,
            "graphics",
            "palette",
            "application/json",
            "graphics.palette",
          );
          if (copied) palettes.push({ id: "title", lines });
        } else {
          warnings.push("graphics.palette: palette.json has no colors");
        }
      } catch (error) {
        warnings.push(
          `graphics.palette: invalid palette.json (${error instanceof Error ? error.message : String(error)})`,
        );
      }
    }
  } else if (manifest.graphics?.status === "ok") {
    warnings.push("graphics.palette: palettePath is missing in manifest.json");
  }

  // 2. Заглавный экран.
  const scenes: RemakeScene[] = [];
  const viewportWidth = normalizeViewportSize(config?.remake?.viewport?.width, DEFAULT_REMAKE_VIEWPORT.width);
  const viewportHeight = normalizeViewportSize(config?.remake?.viewport?.height, DEFAULT_REMAKE_VIEWPORT.height);
  const manifestViewport = manifest.graphics?.viewport;
  const manifestWidth =
    manifestViewport?.widthTiles !== undefined
      ? manifestViewport.widthTiles * 8
      : DEFAULT_REMAKE_VIEWPORT.width;
  const manifestHeight =
    manifestViewport?.heightTiles !== undefined
      ? manifestViewport.heightTiles * 8
      : DEFAULT_REMAKE_VIEWPORT.height;

  const titleSource = manifest.graphics?.titleScreenPath;
  if (titleSource) {
    const titleBuffer = await readExtractedSource(titleSource, "graphics.titleScreen");
    if (titleBuffer) {
      const pngSize = readPngSize(titleBuffer);
      if (!pngSize) warnings.push("graphics.titleScreen: file is not a valid PNG, dimensions fallback used");
      const backgroundSize = pngSize ?? { width: manifestWidth, height: manifestHeight };
      const copied = await copyAsset(
        titleSource,
        "graphics",
        "title-screen",
        "image/png",
        "graphics.titleScreen",
      );
      if (copied) {
        scenes.push({
          id: "title",
          kind: "title",
          title: config?.remake?.title ?? config?.name ?? manifest.header?.domesticName ?? manifest.header?.name ?? game,
          background: {
            type: "image",
            asset: copied.path,
            width: normalizeViewportSize(backgroundSize.width, manifestWidth),
            height: normalizeViewportSize(backgroundSize.height, manifestHeight),
          },
          ...(palettes.length > 0 ? { paletteId: palettes[0].id } : {}),
          sprites: [],
        });
      }
    }
  } else {
    warnings.push("graphics.titleScreen: title screen asset is missing; scenes[] is empty");
  }

  // 2.5. Этап 16.1: поток экранов (screens.json) — реальные кадры-сцены пака с переходами.
  let screenFlow: RemakeScreenFlow | undefined;
  const screensManifestRel = `extracted/${game}/graphics/screens/screens.json`;
  if (fs.existsSync(path.join(gameDirAbs, "graphics", "screens", "screens.json"))) {
    const screensBuffer = await readExtractedSource(screensManifestRel, "graphics.screens");
    if (screensBuffer) {
      try {
        const screenManifest = parseScreenFlowManifestJson(screensBuffer.toString("utf-8"));
        if (screenManifest.game !== game) {
          warnings.push(
            `graphics.screens: manifest game '${screenManifest.game}' does not match '${game}'; skipped`,
          );
        } else {
          const screenById = new Map<string, ScreenFlowCaptureManifest>();
          for (const capture of screenManifest.captures) {
            if (screenById.has(capture.id)) {
              warnings.push(`graphics.screens: duplicate capture '${capture.id}' skipped`);
              continue;
            }
            const existing = scenes.find((scene) => scene.id === capture.id);
            if (existing && existing.kind !== capture.kind) {
              warnings.push(
                `graphics.screens: scene '${capture.id}' already exists with kind '${existing.kind}' (expected '${capture.kind}'); capture skipped`,
              );
              continue;
            }
            const copied = await copyAsset(
              `extracted/${game}/${capture.asset}`,
              "graphics",
              "screen",
              "image/png",
              `screen.${capture.id}`,
              `${capture.id}.png`,
            );
            if (!copied) continue;
            screenById.set(capture.id, capture);
            const sceneBackground = {
              type: "image" as const,
              asset: copied.path,
              width: capture.width,
              height: capture.height,
            };
            const captureMeta = {
              source: "emulator" as const,
              frame: capture.frame,
              width: capture.width,
              height: capture.height,
              sha256: capture.sha256,
              ...(capture.reference !== undefined
                ? {
                    reference: {
                      frame: capture.reference.frame,
                      minMatchRatio: capture.reference.minMatchRatio,
                    },
                  }
                : {}),
            };
            if (existing) {
              existing.background = sceneBackground;
              existing.capture = captureMeta;
              if (capture.title !== undefined) existing.title = capture.title;
              if (capture.options !== undefined) existing.options = capture.options;
              if (existing.paletteId === undefined && palettes.length > 0) existing.paletteId = palettes[0].id;
            } else {
              scenes.push({
                id: capture.id,
                kind: capture.kind,
                title: capture.title ?? capture.id,
                background: sceneBackground,
                ...(palettes.length > 0 ? { paletteId: palettes[0].id } : {}),
                ...(capture.options !== undefined ? { options: capture.options } : {}),
                capture: captureMeta,
                sprites: [],
              });
            }
          }
          // Канонический поток: title → menu → select → briefing → hud; финалы ведут обратно.
          const phaseOrder = ["title", "menu", "select", "briefing", "hud"] as const;
          const sceneByPhase = new Map<string, RemakeScene>();
          for (const phase of [...phaseOrder, "victory", "defeat"] as const) {
            const scene = scenes.find((candidate) => candidate.kind === phase);
            if (scene) sceneByPhase.set(phase, scene);
          }
          const chain = phaseOrder
            .map((phase) => sceneByPhase.get(phase))
            .filter((scene): scene is RemakeScene => scene !== undefined);
          const titleScene = sceneByPhase.get("title");
          const hudScene = sceneByPhase.get("hud");
          if (titleScene && screenById.size > 0) {
            const steps: RemakeScreenFlow["steps"] = chain.map((scene, index) => ({
              phase: scene.kind as RemakeScreenFlow["steps"][number]["phase"],
              sceneId: scene.id,
              ...(index + 1 < chain.length ? { accept: chain[index + 1]!.id } : {}),
              ...(index > 0 ? { back: chain[index - 1]!.id } : {}),
            }));
            for (const finalPhase of ["victory", "defeat"] as const) {
              const finalScene = sceneByPhase.get(finalPhase);
              if (!finalScene) continue;
              steps.push({
                phase: finalPhase,
                sceneId: finalScene.id,
                ...(hudScene ? { accept: hudScene.id } : {}),
                back: titleScene.id,
              });
            }
            screenFlow = { start: titleScene.id, steps };
          }
        }
      } catch (error) {
        warnings.push(
          `graphics.screens: invalid screen-flow manifest (${error instanceof Error ? error.message : String(error)}); skipped`,
        );
      }
    }
  }

  // 2.6. Этап 16.2: тексты и шрифт игры (texts.json + font.json) → pack.texts/fonts и оверлеи сцен.
  const fonts: RemakeFont[] = [];
  const texts: RemakeText[] = [];
  const pendingTextOverlays: TextsManifestOverlay[] = [];
  const textsManifestRel = `extracted/${game}/texts/texts.json`;
  if (fs.existsSync(path.join(gameDirAbs, "texts", "texts.json"))) {
    const textsBuffer = await readExtractedSource(textsManifestRel, "texts.manifest");
    if (textsBuffer) {
      try {
        const manifest = parseTextsManifestJson(textsBuffer.toString("utf-8"));
        if (manifest.game !== game) {
          warnings.push(
            `texts: manifest game '${manifest.game}' does not match game '${game}'; skipped`,
          );
        } else {
          const fontRel = `extracted/${game}/${manifest.font.asset}`;
          const fontBuffer = await readExtractedSource(fontRel, "texts.font");
          if (!fontBuffer) {
            warnings.push(`texts: font asset '${manifest.font.asset}' is missing; skipped`);
          } else {
            const fontAsset = parseRemakeFontAssetJson(fontBuffer.toString("utf-8"));
            if (fontAsset.id !== manifest.font.id) {
              throw new Error(
                `font asset id '${fontAsset.id}' does not match manifest font id '${manifest.font.id}'`,
              );
            }
            for (const field of [
              "width",
              "height",
              "firstChar",
              "glyphCount",
              "advance",
              "lineHeight",
            ] as const) {
              if (fontAsset[field] !== manifest.font[field]) {
                throw new Error(
                  `font asset ${field} ${fontAsset[field]} does not match manifest ${manifest.font[field]}`,
                );
              }
            }
            const copied = await copyAsset(
              fontRel,
              "texts",
              "font",
              "application/json",
              "texts.font",
              "font.json",
            );
            if (copied) {
              fonts.push({
                id: manifest.font.id,
                asset: copied.path,
                width: manifest.font.width,
                height: manifest.font.height,
                firstChar: manifest.font.firstChar,
                glyphCount: manifest.font.glyphCount,
                advance: manifest.font.advance,
                lineHeight: manifest.font.lineHeight,
              });
              for (const entry of manifest.strings) {
                texts.push({
                  id: entry.id,
                  address: entry.address,
                  text: entry.text,
                });
              }
              for (const overlay of manifest.overlays) {
                pendingTextOverlays.push(overlay);
              }
              for (const warning of manifest.warnings) warnings.push(`texts: ${warning}`);
            }
          }
        }
      } catch (error) {
        warnings.push(
          `texts: invalid texts manifest or font asset (${error instanceof Error ? error.message : String(error)}); skipped`,
        );
      }
    }
  }

  // 3. Музыкальные треки (MIDI).
  const audio: RemakeAudio = { tracks: [], sfx: [], patches: [] };
  const manifestTracks = manifest.sound?.tracks ?? [];
  for (const track of manifestTracks) {
    if (!identifierPattern.test(track.key)) {
      warnings.push(`sound.track '${track.key}': invalid track id and was skipped`);
      continue;
    }
    const copied = await copyAsset(
      track.midiPath,
      "sounds",
      "midi",
      "audio/midi",
      `sound.track.${track.key}`,
    );
    if (!copied) continue;
    audio.tracks.push({
      id: track.key,
      ...(track.title ? { title: track.title } : {}),
      asset: copied.path,
      format: "midi",
      ...(typeof track.durationSeconds === "number" ? { durationSeconds: track.durationSeconds } : {}),
    });
  }

  // Этап 7.4: SoundBank JSON (FM/PSG/PCM-патчи, ноты, SFX) для браузерного синтезатора.
  {
    const soundBankRel = `extracted/${game}/sounds/sound_bank.json`;
    const soundBankExists = fs.existsSync(path.join(gameDirAbs, "sounds", "sound_bank.json"));
    const soundBankBuffer = soundBankExists
      ? await readExtractedSource(soundBankRel, "sounds.sound_bank")
      : null;
    if (soundBankBuffer) {
      let parsedJson: unknown;
      let valid = false;
      try {
        parsedJson = JSON.parse(soundBankBuffer.toString("utf-8"));
        const checked = validateSoundBank(parsedJson);
        if (checked.success) {
          valid = true;
          audio.soundBank = "assets/sounds/sound_bank.json";
          for (const song of checked.bank.songs) {
            if (song.kind === "sfx") {
              audio.sfx.push({ id: song.id, asset: "assets/sounds/sound_bank.json", format: "soundbank" });
            }
          }
          for (const patchSet of checked.bank.patchSets) {
            audio.patches.push({ id: patchSet.id, asset: "assets/sounds/sound_bank.json", format: "soundbank" });
          }
        } else {
          warnings.push(`sounds.sound_bank: invalid SoundBank (${checked.errors.join("; ")})`);
        }
      } catch (error) {
        warnings.push(
          `sounds.sound_bank: failed to parse JSON (${error instanceof Error ? error.message : String(error)})`,
        );
      }
      if (valid) {
        const copied = await copyAsset(
          soundBankRel,
          "sounds",
          "audio",
          "application/json",
          "sounds.sound_bank",
        );
        if (!copied) {
          delete audio.soundBank;
          audio.sfx = audio.sfx.filter((event) => event.format !== "soundbank");
          audio.patches = audio.patches.filter((event) => event.format !== "soundbank");
        }
      }
    }
  }

  // Этап 16.4: звук из sound-map (sounds/remake_audio.json) — треки/SFX, привязка к сценам/событиям, bindings.
  let pendingAudioScenes: Record<string, { music: string }> = {};
  let pendingAudioCues: RemakeAudioCues | undefined;
  const pendingAudioBindings: RemakeBinding[] = [];
  {
    const audioManifestRel = `extracted/${game}/sounds/remake_audio.json`;
    if (fs.existsSync(path.join(gameDirAbs, "sounds", "remake_audio.json"))) {
      const audioManifestBuffer = await readExtractedSource(audioManifestRel, "sounds.remake_audio");
      if (audioManifestBuffer) {
        try {
          const manifestAudio = parseRemakeAudioManifestJson(audioManifestBuffer.toString("utf-8"));
          if (manifestAudio.game !== game) {
            warnings.push(
              `sounds.remake_audio: manifest game '${manifestAudio.game}' does not match game '${game}'; skipped`,
            );
          } else {
            for (const track of manifestAudio.tracks) {
              if (audio.tracks.some((candidate) => candidate.id === track.id)) {
                warnings.push(`sounds.remake_audio: track '${track.id}' already exported; skipped`);
                continue;
              }
              let exported = false;
              if (track.midiPath !== undefined && isSafeRemakeAssetPath(track.midiPath)) {
                const copied = await copyAsset(
                  `extracted/${game}/${track.midiPath}`,
                  "sounds",
                  "midi",
                  "audio/midi",
                  `sound.remake_audio.track.${track.id}`,
                  track.midiPath.split("/").pop(),
                );
                if (copied) {
                  audio.tracks.push({
                    id: track.id,
                    ...(track.title !== undefined ? { title: track.title } : {}),
                    asset: copied.path,
                    format: "midi",
                    durationSeconds: track.durationSeconds,
                    loop: track.loop,
                  });
                  exported = true;
                }
              }
              if (!exported && audio.soundBank) {
                audio.tracks.push({
                  id: track.id,
                  ...(track.title !== undefined ? { title: track.title } : {}),
                  asset: audio.soundBank,
                  format: "soundbank",
                  durationSeconds: track.durationSeconds,
                  loop: track.loop,
                });
                exported = true;
              }
              if (!exported) {
                warnings.push(`sounds.remake_audio: track '${track.id}' has no MIDI and no SoundBank; skipped`);
              }
              for (const warning of track.warnings) {
                warnings.push(`sounds.remake_audio.${track.id}: ${warning}`);
              }
            }
            for (const sfx of manifestAudio.sfx) {
              const existingSfx = audio.sfx.find((candidate) => candidate.id === sfx.id);
              if (existingSfx) {
                // Обычный путь: SFX уже экспортирован из того же SoundBank — не шумим warning'ом.
                if (existingSfx.asset !== audio.soundBank || existingSfx.format !== "soundbank") {
                  warnings.push(`sounds.remake_audio: sfx '${sfx.id}' already exported; skipped`);
                }
                continue;
              }
              if (!audio.soundBank) {
                warnings.push(`sounds.remake_audio: sfx '${sfx.id}' requires a SoundBank; skipped`);
                continue;
              }
              audio.sfx.push({ id: sfx.id, asset: audio.soundBank, format: "soundbank" });
            }
            pendingAudioScenes = manifestAudio.scenes;
            pendingAudioCues = manifestAudio.cues;
            for (const binding of manifestAudio.bindings ?? []) {
              const [targetPrefix, targetId] = splitRemakeAudioId(binding.targetId);
              const [sourcePrefix, sourceId] = splitRemakeAudioId(binding.sourceId);
              const tracks = audio.tracks.some((track) => track.id === targetId);
              const sfxTarget = audio.sfx.some((event) => event.id === targetId);
              const tracksSource = audio.tracks.some((track) => track.id === sourceId);
              const sfxSource = audio.sfx.some((event) => event.id === sourceId);
              const valid =
                (targetPrefix === "track" && sourcePrefix === "track" && tracks && tracksSource) ||
                (targetPrefix === "sfx" && sourcePrefix === "sfx" && sfxTarget && sfxSource);
              if (valid) pendingAudioBindings.push({ ...binding });
              else {
                warnings.push(
                  `sounds.remake_audio: binding '${binding.id}' references unknown audio; skipped`,
                );
              }
            }
            for (const warning of manifestAudio.warnings) warnings.push(`sounds.remake_audio: ${warning}`);
          }
        } catch (error) {
          warnings.push(
            `sounds.remake_audio: invalid manifest (${error instanceof Error ? error.message : String(error)}); skipped`,
          );
        }
      }
    }
  }

  // Привязка музыки к заглавному экрану.
  if (scenes.length > 0 && audio.tracks.length > 0) {
    const requestedMusic = config?.remake?.titleMusic;
    let musicId: string | undefined;
    if (requestedMusic && audio.tracks.some((track) => track.id === requestedMusic)) {
      musicId = requestedMusic;
    } else if (requestedMusic) {
      warnings.push(`remake.titleMusic '${requestedMusic}' not found in extracted tracks; using first track`);
    }
    musicId = musicId ?? audio.tracks[0].id;
    scenes[0].music = musicId;
  }

  // 3.5. Спрайт-атласы (Этап 7.2): extracted/<game>/graphics/sprites/<name>.{png,json}
  //      и размещения спрайтов на сценах из remake.sceneSprites.
  const sprites: RemakeSprite[] = [];
  const spriteAtlases = new Map<string, SpriteAtlas>();
  const spritesDirAbs = path.join(gameDirAbs, "graphics", "sprites");
  const configuredSpriteNames =
    config?.graphics?.sprites && typeof config.graphics.sprites === "object"
      ? Object.keys(config.graphics.sprites)
      : [];
  const discoveredSpriteNames: string[] = [];
  if (fs.existsSync(spritesDirAbs) && fs.statSync(spritesDirAbs).isDirectory()) {
    try {
      for (const entry of fs.readdirSync(spritesDirAbs, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
        discoveredSpriteNames.push(entry.name.slice(0, -".json".length));
      }
    } catch {
      // Нерегулярный/недоступный каталог — просто пропускаем сканирование.
    }
    discoveredSpriteNames.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  }
  const spriteNames = [...new Set([...configuredSpriteNames, ...discoveredSpriteNames])];
  for (const spriteName of spriteNames) {
    if (!identifierPattern.test(spriteName)) {
      warnings.push(`graphics.sprites '${spriteName}': invalid sprite id and was skipped`);
      continue;
    }
    const metadataRel = `extracted/${game}/graphics/sprites/${spriteName}.json`;
    const metadataBuffer = await readExtractedSource(metadataRel, `sprite '${spriteName}' metadata`);
    if (!metadataBuffer) {
      if (configuredSpriteNames.includes(spriteName)) {
        warnings.push(
          `graphics.sprites '${spriteName}': atlas metadata not found (run extract-sprites first); sprite skipped`,
        );
      }
      continue;
    }
    let atlas: SpriteAtlas;
    try {
      atlas = parseSpriteAtlas(JSON.parse(metadataBuffer.toString("utf-8")));
    } catch (error) {
      warnings.push(
        `sprite '${spriteName}': invalid atlas metadata (${error instanceof Error ? error.message : String(error)}); skipped`,
      );
      continue;
    }
    if (atlas.name !== spriteName) {
      warnings.push(
        `sprite '${spriteName}': atlas metadata name '${atlas.name}' does not match file name; skipped`,
      );
      continue;
    }
    const imageRelName = atlas.image ?? `${spriteName}.png`;
    if (imageRelName.includes("/") || imageRelName.includes("\\") || !isSafeRemakeAssetPath(imageRelName)) {
      warnings.push(`sprite '${spriteName}': unsafe atlas image reference '${imageRelName}'; skipped`);
      continue;
    }
    const imageRel = `extracted/${game}/graphics/sprites/${imageRelName}`;
    const copiedPng = await copyAsset(
      imageRel,
      "sprites",
      "sprite-atlas",
      "image/png",
      `sprite.${spriteName}.image`,
      `${spriteName}.png`,
    );
    if (!copiedPng) {
      warnings.push(`sprite '${spriteName}': atlas PNG not found; sprite skipped`);
      continue;
    }
    const copiedJson = await copyAsset(
      metadataRel,
      "sprites",
      "sprite-atlas",
      "application/json",
      `sprite.${spriteName}.metadata`,
      `${spriteName}.json`,
    );
    if (!copiedJson) continue;
    spriteAtlases.set(spriteName, atlas);
    sprites.push({
      id: spriteName,
      asset: copiedPng.path,
      metadata: copiedJson.path,
      width: atlas.imageWidth,
      height: atlas.imageHeight,
      animations: Object.keys(atlas.animations),
    });
  }

  // 3.55. Этап 16.3: тайлсеты/метатайлы из extracted/<game>/graphics/tilesets/
  //       (tilesets.json + <id>.json) → pack.tilesets и палитры tileset_<id>.
  const tilesets: RemakeTileset[] = [];
  const tilesetsManifestRel = `extracted/${game}/graphics/tilesets/tilesets.json`;
  if (fs.existsSync(path.join(gameDirAbs, "graphics", "tilesets", "tilesets.json"))) {
    const tilesetsBuffer = await readExtractedSource(tilesetsManifestRel, "graphics.tilesets");
    if (tilesetsBuffer) {
      try {
        const tilesetManifest = parseTilesetManifestJson(tilesetsBuffer.toString("utf-8"));
        if (tilesetManifest.game !== game) {
          warnings.push(
            `graphics.tilesets: manifest game '${tilesetManifest.game}' does not match game '${game}'; skipped`,
          );
        } else {
          for (const entry of tilesetManifest.tilesets) {
            if (!identifierPattern.test(entry.id)) {
              warnings.push(`graphics.tilesets '${entry.id}': invalid tileset id; skipped`);
              continue;
            }
            if (!isSafeRemakeAssetPath(entry.asset)) {
              warnings.push(`graphics.tilesets '${entry.id}': unsafe asset path '${entry.asset}'; skipped`);
              continue;
            }
            const tilesetRel = `extracted/${game}/${entry.asset}`;
            const tilesetBuffer = await readExtractedSource(tilesetRel, `tileset '${entry.id}'`);
            if (!tilesetBuffer) {
              warnings.push(`graphics.tilesets '${entry.id}': asset '${entry.asset}' is missing; skipped`);
              continue;
            }
            if (crypto.createHash("sha256").update(tilesetBuffer).digest("hex") !== entry.sha256) {
              warnings.push(`graphics.tilesets '${entry.id}': sha256 mismatch; skipped`);
              continue;
            }
            let tilesetAsset;
            try {
              tilesetAsset = parseTilesetAssetJson(tilesetBuffer.toString("utf-8"));
            } catch (error) {
              warnings.push(
                `graphics.tilesets '${entry.id}': invalid tileset asset (${error instanceof Error ? error.message : String(error)}); skipped`,
              );
              continue;
            }
            if (tilesetAsset.id !== entry.id) {
              warnings.push(`graphics.tilesets '${entry.id}': asset id '${tilesetAsset.id}' mismatch; skipped`);
              continue;
            }
            if (
              tilesetAsset.tileWidth !== entry.tileWidth ||
              tilesetAsset.tileHeight !== entry.tileHeight ||
              tilesetAsset.tileCount !== entry.tileCount ||
              (tilesetAsset.metatiles !== undefined) !== entry.hasMetatiles
            ) {
              warnings.push(`graphics.tilesets '${entry.id}': metadata mismatch with manifest; skipped`);
              continue;
            }
            const copied = await copyAsset(
              tilesetRel,
              "tilesets",
              "tileset",
              "application/json",
              `tileset.${entry.id}`,
              `${entry.id}.json`,
            );
            if (!copied) continue;
            const paletteId = `tileset_${entry.id}`;
            if (!palettes.some((palette) => palette.id === paletteId)) {
              palettes.push({ id: paletteId, lines: tilesetAsset.paletteLines.map((line) => [...line]) });
            }
            tilesets.push({
              id: entry.id,
              asset: copied.path,
              tileWidth: tilesetAsset.tileWidth,
              tileHeight: tilesetAsset.tileHeight,
              tileCount: tilesetAsset.tileCount,
              paletteId,
            });
          }
          for (const warning of tilesetManifest.warnings) warnings.push(`graphics.tilesets: ${warning}`);
        }
      } catch (error) {
        warnings.push(
          `graphics.tilesets: invalid tileset manifest (${error instanceof Error ? error.message : String(error)}); skipped`,
        );
      }
    }
  }

  // 3.6. Тайловые уровни (Этап 7.3): extracted/<game>/levels/<name>.{json,png}
  //      и сцены kind="level" из levels.<name>, плюс палитра уровня в palettes[].
  const levels: RemakeLevel[] = [];
  const levelsDirAbs = path.join(gameDirAbs, "levels");
  const configuredLevels =
    config?.levels && typeof config.levels === "object" ? config.levels : undefined;
  const configuredLevelNames = configuredLevels ? Object.keys(configuredLevels) : [];
  const discoveredLevelNames: string[] = [];
  if (fs.existsSync(levelsDirAbs) && fs.statSync(levelsDirAbs).isDirectory()) {
    try {
      for (const entry of fs.readdirSync(levelsDirAbs, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
        discoveredLevelNames.push(entry.name.slice(0, -".json".length));
      }
    } catch {
      // Нерегулярный/недоступный каталог — пропускаем сканирование.
    }
    discoveredLevelNames.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  }
  const levelNames = [...new Set([...configuredLevelNames, ...discoveredLevelNames])];
  for (const levelName of levelNames) {
    if (!identifierPattern.test(levelName)) {
      warnings.push(`levels '${levelName}': invalid level id and was skipped`);
      continue;
    }
    const metadataRel = `extracted/${game}/levels/${levelName}.json`;
    const metadataBuffer = await readExtractedSource(metadataRel, `level '${levelName}' metadata`);
    if (!metadataBuffer) {
      if (configuredLevelNames.includes(levelName)) {
        warnings.push(
          `levels '${levelName}': level metadata not found (run extract-levels first); level skipped`,
        );
      }
      continue;
    }
    let levelAsset: LevelAsset;
    try {
      levelAsset = parseLevel(JSON.parse(metadataBuffer.toString("utf-8")));
    } catch (error) {
      warnings.push(
        `level '${levelName}': invalid level metadata (${error instanceof Error ? error.message : String(error)}); skipped`,
      );
      continue;
    }
    if (levelAsset.id !== levelName) {
      warnings.push(
        `level '${levelName}': metadata id '${levelAsset.id}' does not match file name; skipped`,
      );
      continue;
    }
    const copiedJson = await copyAsset(
      metadataRel,
      "levels",
      "level",
      "application/json",
      `level.${levelName}.metadata`,
      `${levelName}.json`,
    );
    if (!copiedJson) continue;

    const previewRel = `extracted/${game}/levels/${levelName}.png`;
    if (fs.existsSync(path.join(gameDirAbs, "levels", `${levelName}.png`))) {
      await copyAsset(
        previewRel,
        "levels",
        "level",
        "image/png",
        `level.${levelName}.preview`,
        `${levelName}.png`,
      );
    }

    const levelConfig = configuredLevels?.[levelName];
    const paletteId = `level_${levelName}`;
    if (!palettes.some((palette) => palette.id === paletteId)) {
      palettes.push({ id: paletteId, lines: levelAsset.paletteLines });
    }

    let sceneIdForLevel: string | undefined;
    const requestedSceneId = levelConfig?.sceneId ?? paletteId;
    const requestedSceneTitle = levelConfig?.title ?? levelAsset.title ?? levelName;
    if (!identifierPattern.test(requestedSceneId)) {
      warnings.push(
        `levels '${levelName}': invalid sceneId '${requestedSceneId}'; level scene was not created`,
      );
    } else {
      const existingScene = scenes.find((scene) => scene.id === requestedSceneId);
      if (existingScene) {
        if (existingScene.levelId === levelName) {
          sceneIdForLevel = requestedSceneId;
        } else {
          warnings.push(
            `levels '${levelName}': scene id '${requestedSceneId}' already exists; level scene was not created`,
          );
        }
      } else {
        const scene: RemakeScene = {
          id: requestedSceneId,
          kind: "level",
          title: requestedSceneTitle,
          levelId: levelName,
          paletteId,
          sprites: [],
        };
        const requestedMusic = levelConfig?.music;
        if (requestedMusic !== undefined) {
          if (audio.tracks.some((track) => track.id === requestedMusic)) {
            scene.music = requestedMusic;
          } else {
            warnings.push(
              `levels '${levelName}': music '${requestedMusic}' not found in extracted tracks; ignored`,
            );
          }
        }
        scenes.push(scene);
        sceneIdForLevel = requestedSceneId;
      }
    }

    levels.push({
      id: levelName,
      ...(sceneIdForLevel !== undefined ? { sceneId: sceneIdForLevel } : {}),
      title: requestedSceneTitle,
      width: levelAsset.widthTiles * levelAsset.tileWidth,
      height: levelAsset.heightTiles * levelAsset.tileHeight,
      asset: copiedJson.path,
    });
  }

  const sceneSpritePlacements = config?.remake?.sceneSprites;
  if (sceneSpritePlacements !== undefined) {
    if (!Array.isArray(sceneSpritePlacements)) {
      warnings.push("remake.sceneSprites: expected an array; ignored");
    } else {
      for (let index = 0; index < sceneSpritePlacements.length; index++) {
        const raw = sceneSpritePlacements[index] as unknown as Record<string, unknown> | null;
        const label = `remake.sceneSprites[${index}]`;
        if (!raw || typeof raw !== "object") {
          warnings.push(`${label}: expected an object; ignored`);
          continue;
        }
        const targetScene =
          raw.sceneId !== undefined
            ? scenes.find((scene) => scene.id === raw.sceneId)
            : scenes[0];
        if (!targetScene) {
          warnings.push(`${label}: target scene '${String(raw.sceneId ?? "(default)")}' not found; ignored`);
          continue;
        }
        const spriteId = raw.sprite;
        if (typeof spriteId !== "string" || !spriteAtlases.has(spriteId)) {
          warnings.push(`${label}: sprite '${String(spriteId)}' not available in pack; ignored`);
          continue;
        }
        const atlas = spriteAtlases.get(spriteId)!;
        let animation: string | undefined;
        if (raw.animation !== undefined) {
          if (typeof raw.animation !== "string" || !Object.hasOwn(atlas.animations, raw.animation)) {
            warnings.push(
              `${label}: animation '${String(raw.animation)}' not found in sprite '${spriteId}'; ignored`,
            );
            continue;
          }
          animation = raw.animation;
        }
        if (typeof raw.x !== "number" || !Number.isInteger(raw.x) || typeof raw.y !== "number" || !Number.isInteger(raw.y)) {
          warnings.push(`${label}: x/y must be integers; ignored`);
          continue;
        }
        if (raw.layer !== undefined && raw.layer !== "back" && raw.layer !== "front") {
          warnings.push(`${label}: layer must be 'back' or 'front'; ignored`);
          continue;
        }
        if (raw.zIndex !== undefined && (typeof raw.zIndex !== "number" || !Number.isInteger(raw.zIndex))) {
          warnings.push(`${label}: zIndex must be an integer; ignored`);
          continue;
        }
        const placement: RemakeSceneSprite = {
          spriteId,
          ...(animation !== undefined ? { animation } : {}),
          x: raw.x,
          y: raw.y,
          layer: raw.layer === "back" ? "back" : "front",
          zIndex: typeof raw.zIndex === "number" ? raw.zIndex : 0,
          hflip: raw.hflip === true,
          vflip: raw.vflip === true,
          playing: raw.playing !== false,
        };
        targetScene.sprites.push(placement);
      }
    }
  }

  // 4. Логика (TS-функции) и граф вызовов.
  const logic: RemakeLogic = { functions: [] };
  const manifestFunctions = manifest.logic?.functions ?? [];
  for (const fn of manifestFunctions) {
    const copied = await copyAsset(
      fn.filePath,
      "logic",
      "logic",
      "text/plain",
      `logic.function.${fn.name}`,
    );
    if (!copied) continue;
    logic.functions.push({
      name: fn.name,
      address: fn.address,
      endAddress: fn.endAddress,
      ...(typeof fn.instructionCount === "number" ? { instructionCount: fn.instructionCount } : {}),
      asset: copied.path,
      ...(fn.description ? { description: fn.description } : {}),
      signatures: fn.signatures ?? [],
      warnings: fn.warnings ?? [],
    });
  }
  if (manifest.logic?.callGraph !== undefined) {
    const graphResult = remakeCallGraphSchema.safeParse(manifest.logic.callGraph);
    if (graphResult.success) {
      logic.callGraph = graphResult.data;
    } else {
      warnings.push("logic.callGraph: manifest callGraph does not match remake pack schema and was skipped");
    }
  }

  // Этап 7.5: исполняемая модель логики (окна кода функций) → assets/logic/program.json.
  {
    const programRel = `extracted/${game}/logic/program.json`;
    if (fs.existsSync(path.join(gameDirAbs, "logic", "program.json"))) {
      const programBuffer = await readExtractedSource(programRel, "logic.program");
      if (programBuffer) {
        try {
          const program = parseLogicProgram(JSON.parse(programBuffer.toString("utf-8")));
          if (program.game !== game) {
            warnings.push(
              `logic.program: program.game '${program.game}' does not match game '${game}'; skipped`,
            );
          } else {
            const copied = await copyAsset(
              programRel,
              "logic",
              "logic",
              "application/json",
              "logic.program",
              "program.json",
            );
            if (copied) logic.program = copied.path;
            for (const warning of program.warnings) warnings.push(`logic.program: ${warning}`);
            for (const target of program.unresolvedTargets) {
              warnings.push(`logic.program: unresolved target ${target}`);
            }
          }
        } catch (error) {
          warnings.push(
            `logic.program: invalid program.json (${error instanceof Error ? error.message : String(error)}); skipped`,
          );
        }
      }
    }
  }

  // Этап 7.5: данные игры (сущности/таблицы/начальное состояние) → assets/gameplay/gameplay.json.
  {
    const gameplayRel = `extracted/${game}/gameplay/gameplay.json`;
    if (fs.existsSync(path.join(gameDirAbs, "gameplay", "gameplay.json"))) {
      const gameplayBuffer = await readExtractedSource(gameplayRel, "gameplay.data");
      if (gameplayBuffer) {
        try {
          const gameplayAsset = validateGameplayAsset(JSON.parse(gameplayBuffer.toString("utf-8")));
          if (gameplayAsset.game !== game) {
            warnings.push(
              `gameplay.data: gameplay.game '${gameplayAsset.game}' does not match game '${game}'; skipped`,
            );
          } else {
            const copied = await copyAsset(
              gameplayRel,
              "gameplay",
              "gameplay",
              "application/json",
              "gameplay.data",
              "gameplay.json",
            );
            if (copied) logic.gameplay = copied.path;
          }
        } catch (error) {
          warnings.push(
            `gameplay.data: invalid gameplay.json (${error instanceof Error ? error.message : String(error)}); skipped`,
          );
        }
      }
    }
  }

  // Этап 17.1: data-driven игровая модель (если извлечена) → assets/game-model/game_model.json.
  let gameModelPath: string | undefined;
  {
    const gameModelRel = `extracted/${game}/game-model/game_model.json`;
    if (fs.existsSync(path.join(gameDirAbs, "game-model", "game_model.json"))) {
      const gameModelBuffer = await readExtractedSource(gameModelRel, "gameModel.data");
      if (gameModelBuffer) {
        try {
          if (gameModelBuffer.length > GAME_MODEL_MAX_JSON_BYTES) {
            warnings.push(
              `gameModel.data: game_model.json exceeds ${GAME_MODEL_MAX_JSON_BYTES} bytes; skipped`,
            );
          } else {
            const modelResult = validateGameModel(JSON.parse(gameModelBuffer.toString("utf-8")));
            if (!modelResult.success) {
              warnings.push(
                `gameModel.data: invalid game_model.json (${modelResult.errors.join("; ")}); skipped`,
              );
            } else if (modelResult.model.game !== game) {
              warnings.push(
                `gameModel.data: game_model.game '${modelResult.model.game}' does not match game '${game}'; skipped`,
              );
            } else {
              const copied = await copyAsset(
                gameModelRel,
                "game-model",
                "game-model",
                "application/json",
                "gameModel.data",
                "game_model.json",
              );
              if (copied) gameModelPath = copied.path;
            }
          }
        } catch (error) {
          warnings.push(
            `gameModel.data: invalid game_model.json (${error instanceof Error ? error.message : String(error)}); skipped`,
          );
        }
      }
    }
  }

  // Этап 11.5: артефакт «точное ядро» (exact-core v1) из extracted/<game>/core/
  // переносится в Base Pack локально (под assets/core/), не попадая в git.
  let baseCoreOption: Record<string, unknown> | undefined;
  const extraBaseAssets: Array<{
    path: string;
    kind: "core";
    mediaType: "application/json" | "text/plain" | "application/octet-stream";
    bytes: number;
    sha256: string;
  }> = [];
  const exactCoreSourceAbs = path.join(gameDirAbs, "core", "exact-core.json");
  if (fs.existsSync(exactCoreSourceAbs)) {
    try {
      const exactCoreBuffer = await readExtractedSource(
        `extracted/${game}/core/exact-core.json`,
        "core.exactCore",
      );
      if (exactCoreBuffer) {
        const exactCore = parseExactCoreArtifactJson(exactCoreBuffer.toString("utf-8"));
        const coreDirAbs = path.join(gameDirAbs, "core");
        const realCoreDir = await resolveRealPath(coreDirAbs);
        type CoreMediaType = "application/json" | "text/plain" | "application/octet-stream";
        const fileInputs: Array<{ file: string; mediaType: CoreMediaType }> = [
          { file: "exact-core.json", mediaType: "application/json" },
          { file: exactCore.linkedCore.manifest.file, mediaType: "application/json" },
          { file: exactCore.files.linkedIr.file, mediaType: "application/json" },
          { file: exactCore.files.typescript.file, mediaType: "text/plain" },
          { file: exactCore.files.wasm.file, mediaType: "application/octet-stream" },
        ];
        if (exactCore.files.romImage) {
          fileInputs.push({
            file: exactCore.files.romImage.file,
            mediaType: "application/octet-stream",
          });
        }
        const refs = new Map<string, ExactCoreFileRef>([
          [exactCore.linkedCore.manifest.file, exactCore.linkedCore.manifest],
          [exactCore.files.linkedIr.file, exactCore.files.linkedIr],
          [exactCore.files.typescript.file, exactCore.files.typescript],
          [exactCore.files.wasm.file, exactCore.files.wasm],
        ]);
        if (exactCore.files.romImage) {
          refs.set(exactCore.files.romImage.file, exactCore.files.romImage);
        }
        const filesToWrite = new Map<
          string,
          { mediaType: CoreMediaType; buffer: Buffer }
        >();
        for (const input of fileInputs) {
          if (!isSafeExactCoreFilePath(input.file)) {
            throw new Error(`unsafe core artifact file path '${input.file}'`);
          }
          const assetPath = `assets/core/${input.file}`;
          if (!isSafeRemakeAssetPath(assetPath)) {
            throw new Error(`unsafe base asset path '${assetPath}'`);
          }
          if (filesToWrite.has(assetPath)) {
            throw new Error(`duplicate core artifact file '${input.file}'`);
          }
          let buffer: Buffer;
          const ref = refs.get(input.file);
          if (ref === undefined) {
            buffer = exactCoreBuffer;
          } else {
            const sourceAbs = path.resolve(coreDirAbs, ...input.file.split("/"));
            if (!isInside(coreDirAbs, sourceAbs) || sourceAbs === coreDirAbs) {
              throw new Error(`core artifact file escapes core directory: ${input.file}`);
            }
            if (!fs.existsSync(sourceAbs) || !fs.statSync(sourceAbs).isFile()) {
              throw new Error(`core artifact file is missing: ${input.file}`);
            }
            const realSource = await resolveRealPath(sourceAbs);
            if (!isInside(realCoreDir, realSource) || realSource === realCoreDir) {
              throw new Error(`core artifact file escapes core directory via symlink: ${input.file}`);
            }
            buffer = fs.readFileSync(realSource);
            if (buffer.length !== ref.bytes) {
              throw new Error(
                `core artifact file '${input.file}' size mismatch (expected ${ref.bytes}, got ${buffer.length})`,
              );
            }
            if (sha256(buffer) !== ref.sha256) {
              throw new Error(`core artifact file '${input.file}' sha256 mismatch`);
            }
          }
          filesToWrite.set(assetPath, { mediaType: input.mediaType, buffer });
        }
        for (const [assetPath, entry] of filesToWrite) {
          const targetAbs = path.resolve(baseDirAbs, ...assetPath.split("/"));
          if (!isInside(baseDirAbs, targetAbs)) {
            throw new Error(`Refusing to write base core artifact outside base dir: ${assetPath}`);
          }
          fs.mkdirSync(path.dirname(targetAbs), { recursive: true });
          const safeTarget = await resolveSafeOutputPath(targetAbs);
          if (!isInside(baseDirAbs, safeTarget)) {
            throw new Error(`Refusing to write base core artifact outside base dir: ${assetPath}`);
          }
          fs.writeFileSync(safeTarget, entry.buffer);
          extraBaseAssets.push({
            path: assetPath,
            kind: "core",
            mediaType: entry.mediaType,
            bytes: entry.buffer.length,
            sha256: sha256(entry.buffer),
          });
        }
        baseCoreOption = {
          mode: "recompiled",
          artifact: "assets/core/exact-core.json",
          functions: exactCore.functions.map((fn) => ({
            id: fn.id,
            name: fn.name,
            address: normalizeRomAddress(fn.entryAddress),
            endAddress: normalizeRomAddress(fn.endAddress),
            implementation: fn.implementation,
          })),
          memory: { ramBytes: 65536 },
          warnings: [...exactCore.warnings],
        };

        // Этап 12.4: сцена native (точная копия) в паке при наличии exact-core.
        // Артефакт остаётся base-only; рантайм получает его из встроенных base-ассетов сборки.
        const nativeConfig = config?.remake?.native;
        if (nativeConfig?.enabled !== false && exactCore.files.romImage) {
          const requestedNativeSceneId = nativeConfig?.sceneId ?? "native";
          if (!identifierPattern.test(requestedNativeSceneId)) {
            warnings.push(
              `remake.native.sceneId '${requestedNativeSceneId}': invalid scene id; native scene was not created`,
            );
          } else if (scenes.some((scene) => scene.id === requestedNativeSceneId)) {
            warnings.push(
              `remake.native.sceneId '${requestedNativeSceneId}': scene already exists; native scene was not created`,
            );
          } else {
            const nativeTitle =
              nativeConfig?.title ??
              config?.remake?.title ??
              config?.name ??
              manifest.header?.domesticName ??
              manifest.header?.name ??
              game;
            scenes.push({
              id: requestedNativeSceneId,
              kind: "native",
              title: nativeTitle,
              native: {
                artifact: "assets/core/exact-core.json",
                region: nativeConfig?.region ?? "ntsc",
                controller: nativeConfig?.controller ?? "3-button",
                exceptionMode: nativeConfig?.exceptionMode ?? "halt",
                ...(nativeConfig?.entryAddress !== undefined
                  ? { entryAddress: nativeConfig.entryAddress }
                  : {}),
                ...(nativeConfig?.maxFrames !== undefined ? { maxFrames: nativeConfig.maxFrames } : {}),
                captureAudio: nativeConfig?.captureAudio !== false,
              },
              sprites: [],
            });
          }
        }
      }
    } catch (error) {
      // Откатываем уже записанные base-only файлы, чтобы не оставлять мусор без ссылок в base.json.
      for (const asset of extraBaseAssets) {
        const targetAbs = path.resolve(baseDirAbs, ...asset.path.split("/"));
        if (isInside(baseDirAbs, targetAbs)) {
          try {
            fs.rmSync(targetAbs, { force: true });
          } catch {
            // best-effort очистка
          }
        }
      }
      try {
        const coreOutDir = path.join(baseDirAbs, "assets", "core");
        if (fs.existsSync(coreOutDir)) fs.rmdirSync(coreOutDir);
      } catch {
        // каталог может быть непустым/отсутствовать
      }
      extraBaseAssets.length = 0;
      baseCoreOption = undefined;
      warnings.push(
        `core.exactCore: invalid exact-core artifact (${error instanceof Error ? error.message : String(error)}); skipped`,
      );
    }
  }

  // Этап 16.4: привязка треков/SFX из sound-map к сценам и событиям (после создания всех сцен).
  for (const [sceneId, entry] of Object.entries(pendingAudioScenes)) {
    const scene = scenes.find((candidate) => candidate.id === sceneId);
    if (!scene) {
      warnings.push(`sounds.remake_audio: scene '${sceneId}' not found; music binding skipped`);
      continue;
    }
    if (scene.kind === "native") {
      warnings.push(`sounds.remake_audio: scene '${sceneId}' is native; music binding skipped`);
      continue;
    }
    if (!audio.tracks.some((track) => track.id === entry.music)) {
      warnings.push(
        `sounds.remake_audio: scene '${sceneId}' references unknown track '${entry.music}'; skipped`,
      );
      continue;
    }
    scene.music = entry.music;
  }
  if (pendingAudioCues !== undefined) {
    const cues: RemakeAudioCues = {};
    for (const [cue, sfxId] of Object.entries(pendingAudioCues)) {
      if (sfxId === undefined) continue;
      if (!audio.sfx.some((event) => event.id === sfxId)) {
        warnings.push(`sounds.remake_audio: cue '${cue}' references unknown sfx '${sfxId}'; skipped`);
        continue;
      }
      cues[cue as keyof RemakeAudioCues] = sfxId;
    }
    if (Object.keys(cues).length > 0) audio.cues = cues;
  }

  // Этап 16.2: оверлеи текста применяются после создания всех сцен (включая уровни/native).
  for (const overlay of pendingTextOverlays) {
    const scene = scenes.find((candidate) => candidate.id === overlay.sceneId);
    if (!scene) {
      warnings.push(
        `texts: overlay scene '${overlay.sceneId}' not found in pack scenes; overlay skipped`,
      );
      continue;
    }
    if (scene.kind === "native") {
      warnings.push(
        `texts: overlay scene '${overlay.sceneId}' is a native scene; overlay skipped`,
      );
      continue;
    }
    scene.texts = scene.texts ?? [];
    scene.texts.push({
      textId: overlay.textId,
      x: overlay.x,
      y: overlay.y,
      uppercase: overlay.uppercase,
      ...(overlay.wrapWidth !== undefined ? { wrapWidth: overlay.wrapWidth } : {}),
      ...(overlay.clear !== undefined ? { clear: { ...overlay.clear } } : {}),
    });
  }

  const packInput: RemakePack = {
    schemaVersion: REMAKE_PACK_SCHEMA_VERSION,
    game,
    ...(config?.remake?.title || config?.name
      ? { title: config?.remake?.title ?? config?.name }
      : manifest.header?.domesticName
        ? { title: manifest.header.domesticName }
        : {}),
    viewport: { width: viewportWidth, height: viewportHeight },
    palettes,
    ...(fonts.length > 0 ? { fonts } : {}),
    ...(texts.length > 0 ? { texts } : {}),
    tilesets,
    sprites,
    scenes,
    ...(screenFlow !== undefined ? { screenFlow } : {}),
    levels,
    audio,
    logic,
    ...(gameModelPath !== undefined ? { gameModel: gameModelPath } : {}),
    ...(pendingAudioBindings.length > 0 ? { bindings: pendingAudioBindings } : {}),
    assets,
    warnings: [...warnings],
  };
  const extractedPack = parseRemakePack(packInput);

  // Этап 17.6: сценарии открытой логики из конфига игры становятся частью Base Pack
  // (неизменяемая база), чтобы Studio/регрессия работали без чтения games-configs.
  let openLogicScenarios: unknown[] | undefined;
  if (config?.remake?.openLogic !== undefined) {
    try {
      openLogicScenarios = validateOpenLogicConfig(config.remake.openLogic).scenarios;
    } catch (error) {
      warnings.push(
        `remake.openLogic: invalid (${error instanceof Error ? error.message : String(error)}); skipped`,
      );
    }
  }

  // Этап 8.5: текущий извлечённый Remake Pack становится первым Base Pack v2.
  // Этап 11.5: точное ядро и его ассеты добавляются в неизменяемую базу локально.
  const basePack = buildBasePackFromRemakePack(extractedPack, {
    ...(baseCoreOption !== undefined ? { core: baseCoreOption } : {}),
    ...(markupExtras !== undefined ? { markupExtras } : {}),
    ...(extraBaseAssets.length > 0 ? { extraAssets: extraBaseAssets } : {}),
    ...(openLogicScenarios !== undefined ? { openLogicScenarios } : {}),
  });
  const safeBasePath = await resolveSafeOutputPath(path.join(baseDirAbs, "base.json"));
  if (!isInside(baseDirAbs, safeBasePath)) {
    throw new Error(`Refusing to write base pack outside base dir: ${basePackRel}`);
  }

  // Project: явный объект/файл либо дефолтный extracted/<game>/remake/project.json.
  if (options.project !== undefined && options.projectPath !== undefined) {
    throw new Error("Pass either project or projectPath, not both");
  }
  let project: Project;
  let absoluteProjectPath: string | undefined;
  let projectPathForResult: string | undefined;
  if (options.project !== undefined) {
    project = parseProject(options.project);
    const compatibility = checkProjectBase(project, basePack);
    if (!compatibility.compatible) {
      throw new Error(`Project is incompatible with current base: ${compatibility.errors.join("; ")}`);
    }
  } else if (options.projectPath !== undefined) {
    absoluteProjectPath = path.isAbsolute(options.projectPath)
      ? path.resolve(options.projectPath)
      : path.resolve(workspaceRoot, options.projectPath);
    if (!fs.existsSync(absoluteProjectPath) || !fs.statSync(absoluteProjectPath).isFile()) {
      throw new Error(`Project file not found: ${options.projectPath}`);
    }
    const projectText = fs.readFileSync(absoluteProjectPath, "utf-8");
    project = parseProjectJson(projectText);
    const compatibility = checkProjectBase(project, basePack);
    if (!compatibility.compatible) {
      throw new Error(
        `Project '${absoluteProjectPath}' is incompatible with current base: ${compatibility.errors.join("; ")}`,
      );
    }
    projectPathForResult = isInside(workspaceRoot, absoluteProjectPath)
      ? path.relative(workspaceRoot, absoluteProjectPath).split(path.sep).join("/")
      : absoluteProjectPath;
  } else {
    absoluteProjectPath = defaultProjectAbs;
    projectPathForResult = defaultProjectRel;
    if (fs.existsSync(defaultProjectAbs) && fs.statSync(defaultProjectAbs).isFile()) {
      const projectText = fs.readFileSync(defaultProjectAbs, "utf-8");
      const existing = parseProjectJson(projectText);
      const compatibility = checkProjectBase(existing, basePack);
      if (compatibility.compatible) {
        project = existing;
      } else if (!compatibility.gameMatches) {
        throw new Error(
          `Project '${defaultProjectRel}' belongs to another game: ${compatibility.errors.join("; ")}`,
        );
      } else {
        // Переизвлечение изменило базу: автоматически перебазируем сохранённый проект
        // на новую открытую логику/цели с отчётом о конфликтах.
        const rebased = rebaseProjectToBaseDetailed(existing, basePack, {
          ...(previousBasePack !== undefined ? { previousBase: previousBasePack } : {}),
          newBaseDirAbs: baseDirAbs,
        });
        if (!rebased.report.ok) {
          const details = rebased.report.conflicts
            .map((conflict) => `${conflict.layerId}${conflict.changeId ? `/${conflict.changeId}` : ""}: ${conflict.message}`)
            .join("; ");
          throw new Error(
            `Project '${defaultProjectRel}' cannot be rebased from base ${existing.base.contentHash} to ${basePack.contentHash}: ${details}`,
          );
        }
        project = rebased.project;
        warnings.push(
          `Project '${defaultProjectRel}' was rebased from base ${existing.base.contentHash} to ${basePack.contentHash}`,
        );
        for (const remap of rebased.report.remappedTargets) {
          warnings.push(
            `Project '${defaultProjectRel}' rebased target '${remap.from}' -> '${remap.to}' (${remap.reason})`,
          );
        }
        for (const patchOutcome of rebased.report.patches) {
          if (patchOutcome.status === "reapplied" || patchOutcome.status === "applied") {
            warnings.push(
              `Project '${defaultProjectRel}' patch '${patchOutcome.changeId}' ${patchOutcome.status} on '${patchOutcome.targetId}'`,
            );
          }
        }
        for (const warning of rebased.report.warnings) {
          if (warning.startsWith("Rebased from base ")) continue;
          warnings.push(`Project '${defaultProjectRel}' rebase: ${warning}`);
        }
      }
    } else {
      project = createProjectForBase(basePack, {
        id: `project-${game}`,
        name: `${basePack.title ?? game} Project`,
        provenance: {
          source: "extractor",
          tool: "remake-export",
          baseContentHash: basePack.contentHash,
        },
      });
    }
    const safeProjectPath = await resolveSafeOutputPath(defaultProjectAbs);
    if (!isInside(remakeDirAbs, safeProjectPath)) {
      throw new Error(`Refusing to write project outside remake dir: ${defaultProjectRel}`);
    }
    fs.mkdirSync(path.dirname(safeProjectPath), { recursive: true });
    fs.writeFileSync(safeProjectPath, `${JSON.stringify(project, null, 2)}\n`, "utf-8");
  }

  // Сборка «Base + Project» → итоговый Remake Pack и байты ассетов.
  const assembly = assembleRemakePack({
    base: basePack,
    project,
    baseDirAbs,
  });

  // Новая base.json записывается только после успешного перебазирования и сборки:
  // до этого на диске остаётся предыдущая база (retry после конфликта).
  fs.mkdirSync(path.dirname(safeBasePath), { recursive: true });
  fs.writeFileSync(safeBasePath, `${JSON.stringify(basePack, null, 2)}\n`, "utf-8");

  // Итоговые ассеты пишутся в remake/assets (отдельно от base/assets).
  const finalAssetsDir = path.join(remakeDirAbs, "assets");
  if (fs.existsSync(finalAssetsDir)) {
    const realExtracted = await resolveRealPath(extractedRootAbs);
    const realRemakeDir = await resolveRealPath(remakeDirAbs);
    const realAssetsDir = await resolveRealPath(finalAssetsDir);
    if (!isInside(realExtracted, realRemakeDir) || !isInside(realRemakeDir, realAssetsDir) || realAssetsDir === realRemakeDir) {
      throw new Error(`Refusing to clean assets directory outside remake dir: ${finalAssetsDir}`);
    }
    fs.rmSync(finalAssetsDir, { recursive: true, force: true });
  }
  for (const [relAssetPath, buffer] of assembly.files) {
    if (!isSafeRemakeAssetPath(relAssetPath)) {
      throw new Error(`Assembled asset has unsafe path: ${relAssetPath}`);
    }
    const targetAbs = path.join(remakeDirAbs, ...relAssetPath.split("/"));
    if (!isInside(finalAssetsDir, targetAbs)) {
      throw new Error(`Refusing to write assembled asset outside remake/assets: ${relAssetPath}`);
    }
    const safeTarget = await resolveSafeOutputPath(targetAbs);
    if (!isInside(finalAssetsDir, safeTarget)) {
      throw new Error(`Refusing to write assembled asset outside remake/assets: ${relAssetPath}`);
    }
    fs.mkdirSync(path.dirname(safeTarget), { recursive: true });
    fs.writeFileSync(safeTarget, buffer);
  }

  const safePackPath = await resolveSafeOutputPath(path.join(remakeDirAbs, "pack.json"));
  if (!isInside(remakeDirAbs, safePackPath)) {
    throw new Error(`Refusing to write pack outside remake dir: ${packRel}`);
  }
  fs.mkdirSync(path.dirname(safePackPath), { recursive: true });
  fs.writeFileSync(safePackPath, `${JSON.stringify(assembly.pack, null, 2)}\n`, "utf-8");

  const allWarnings = [...warnings, ...assembly.report.warnings];
  return {
    game,
    pack: assembly.pack,
    basePack,
    project,
    packPath: packRel,
    basePath: basePackRel,
    baseDir: baseDirRel,
    ...(projectPathForResult !== undefined ? { projectPath: projectPathForResult } : {}),
    remakeDir: remakeDirRel,
    absoluteRemakeDir: remakeDirAbs,
    absolutePackPath: safePackPath,
    absoluteBasePath: safeBasePath,
    absoluteBaseDir: baseDirAbs,
    ...(absoluteProjectPath !== undefined ? { absoluteProjectPath } : {}),
    assembly: assembly.report,
    warnings: allWarnings,
  };
}
