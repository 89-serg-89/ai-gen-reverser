// Этап 7.1: экспорт Remake Pack из уже извлечённых ассетов (workspace/extracted/<game>).
// Node-only модуль; браузерный рантайм его не импортирует.

import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { z } from "zod";
import type { GameConfig } from "../types/index.js";
import {
  DEFAULT_REMAKE_VIEWPORT,
  REMAKE_PACK_SCHEMA_VERSION,
  isSafeRemakeAssetPath,
  parseRemakePack,
  remakeCallGraphSchema,
  type RemakeAsset,
  type RemakeAudio,
  type RemakeLogic,
  type RemakePack,
  type RemakePalette,
  type RemakeScene,
} from "./remake-pack.js";
import { getWorkspaceRoot, isInside, resolveRealPath } from "../tools/path-guard.js";

export interface RemakeExportOptions {
  /** id игры (каталог workspace/extracted/<game>); при отсутствии выбирается единственная игра с manifest.json. */
  game?: string;
  /** Корень workspace (по умолчанию getWorkspaceRoot()). */
  workspaceRoot?: string;
}

export interface RemakeExportResult {
  game: string;
  pack: RemakePack;
  /** Путь к pack.json относительно workspace (POSIX-разделители). */
  packPath: string;
  /** Каталог пака относительно workspace (POSIX-разделители). */
  remakeDir: string;
  /** Абсолютный путь к каталогу пака. */
  absoluteRemakeDir: string;
  /** Абсолютный путь к pack.json. */
  absolutePackPath: string;
  warnings: string[];
}

const identifierPattern = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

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
    candidates.sort((a, b) => a.localeCompare(b));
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

  const remakeDirRel = `extracted/${game}/remake`;
  const remakeDirAbs = path.join(workspaceRoot, ...remakeDirRel.split("/"));
  const packRel = `${remakeDirRel}/pack.json`;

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

  const copyAsset = async (
    sourcePath: string,
    category: "graphics" | "sounds" | "logic" | "levels" | "sprites" | "tilesets" | "other",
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
    const targetAbs = path.join(remakeDirAbs, ...relAssetPath.split("/"));
    if (!isInside(remakeDirAbs, targetAbs)) {
      throw new Error(`Refusing to write asset outside remake dir: ${relAssetPath}`);
    }
    const safeTarget = await resolveSafeOutputPath(targetAbs);
    if (!isInside(remakeDirAbs, safeTarget)) {
      throw new Error(`Refusing to write asset outside remake dir: ${relAssetPath}`);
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
        });
      }
    }
  } else {
    warnings.push("graphics.titleScreen: title screen asset is missing; scenes[] is empty");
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
    tilesets: [],
    sprites: [],
    scenes,
    levels: [],
    audio,
    logic,
    assets,
    warnings: [...warnings],
  };
  const pack = parseRemakePack(packInput);

  const safePackPath = await resolveSafeOutputPath(path.join(remakeDirAbs, "pack.json"));
  if (!isInside(remakeDirAbs, safePackPath)) {
    throw new Error(`Refusing to write pack outside remake dir: ${packRel}`);
  }
  fs.mkdirSync(path.dirname(safePackPath), { recursive: true });
  fs.writeFileSync(safePackPath, `${JSON.stringify(pack, null, 2)}\n`, "utf-8");

  return {
    game,
    pack,
    packPath: packRel,
    remakeDir: remakeDirRel,
    absoluteRemakeDir: remakeDirAbs,
    absolutePackPath: safePackPath,
    warnings,
  };
}
