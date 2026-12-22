// Этап 7.3: извлечение тайловых уровней Genesis (plane-тайлмапы, метатайлы,
// коллизии, палитровые циклы, HUD/шрифты) в JSON + PNG-превью внутри workspace/extracted.

import * as fs from "fs";
import * as path from "path";
import { PNG } from "pngjs";
import { z } from "zod";
import { Tool, ToolResult, LevelConfig } from "@ai-gen-reverser/contracts/types.js";
import { messageBus } from "../core/message-bus.js";
import { parseAddress } from "../core/gfx.js";
import { buildLevelFromConfig } from "../core/levels.js";
import {
  getWorkspaceRoot,
  isInside,
  resolveExistingInsideWorkspace,
  resolveInsideWorkspace,
  resolveRealPath,
} from "@ai-gen-reverser/contracts/node/path-guard.js";

const addressSchema = z.union([
  z.number().int().min(0).max(0xffffffff),
  z
    .string()
    .refine((value) => {
      try {
        parseAddress(value);
        return true;
      } catch {
        return false;
      }
    }, "must be a number or hex string (e.g. 0x1A0000) within 0..0xFFFFFFFF"),
]);

const formatSchema = z.enum(["none", "dune-lzss", "dune-lzss-list", "kosinski", "nemesis", "enigma"]);

const tileSourceSchema = z.object({
  address: addressSchema,
  format: formatSchema.optional(),
  count: z.number().int().min(1).optional(),
});

const paletteSegmentSchema = z
  .object({
    address: addressSchema,
    paletteCount: z.number().int().min(1).max(4).optional(),
    colorCount: z.number().int().min(1).max(256).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.paletteCount !== undefined && value.colorCount !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "specify either paletteCount or colorCount, not both",
      });
    }
  });

const identifierSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "must contain only letters, digits, '.', '_' or '-'");

const planeSchema = z.object({
  address: addressSchema,
  format: formatSchema.optional(),
  width: z.number().int().min(1).max(512),
  height: z.number().int().min(1).max(512).optional(),
  offsetX: z.number().int().optional(),
  offsetY: z.number().int().optional(),
  tileBase: z.number().int().min(0).max(0x7ff).optional(),
  transparentColor0: z.boolean().optional(),
});

const metatileSchema = z.object({
  widthTiles: z.number().int().min(1).max(8),
  heightTiles: z.number().int().min(1).max(8),
  address: addressSchema,
  format: formatSchema.optional(),
  count: z.number().int().min(1).optional(),
});

const scrollSchema = z.object({
  factorX: z.number().min(-16).max(16).optional(),
  factorY: z.number().min(-16).max(16).optional(),
  autoX: z.number().min(-4096).max(4096).optional(),
  autoY: z.number().min(-4096).max(4096).optional(),
  wrapX: z.boolean().optional(),
  wrapY: z.boolean().optional(),
});

const layerSchema = z.object({
  id: identifierSchema,
  role: z.enum(["background", "foreground", "hud"]).optional(),
  plane: planeSchema,
  metatiles: metatileSchema.optional(),
  scroll: scrollSchema.optional(),
});

const collisionSchema = z.object({
  layer: identifierSchema.optional(),
  solidTiles: z.array(z.number().int().min(0).max(0x7ff)).optional(),
  treatEmptyAsSolid: z.boolean().optional(),
});

const paletteCycleSchema = z.object({
  paletteLine: z.number().int().min(0).max(3),
  start: z.number().int().min(1).max(15),
  end: z.number().int().min(1).max(15),
  speedMs: z.number().positive().max(60000).optional(),
  reverse: z.boolean().optional(),
});

const hudFontSchema = z.object({
  firstChar: z.number().int().min(0).max(0xffff).optional(),
  tileOffset: z.number().int().min(0).max(4095).optional(),
  table: z.array(z.number().int().min(0).max(4095).nullable()).max(4096).optional(),
  advanceTiles: z.number().int().min(1).max(16).optional(),
  lineHeightTiles: z.number().int().min(1).max(16).optional(),
});

const hudSchema = z.object({
  widthTiles: z.number().int().min(1).max(128).optional(),
  heightTiles: z.number().int().min(1).max(128).optional(),
  font: hudFontSchema,
  texts: z
    .array(
      z.object({
        text: z.string().max(256),
        x: z.number().int().min(0),
        y: z.number().int().min(0),
        paletteLine: z.number().int().min(0).max(3).optional(),
      }),
    )
    .max(32)
    .optional(),
  id: identifierSchema.optional(),
});

export const levelConfigSchema = z.object({
  sceneId: identifierSchema.optional(),
  title: z.string().min(1).max(128).optional(),
  music: identifierSchema.optional(),
  tiles: tileSourceSchema,
  paletteSegments: z.array(paletteSegmentSchema).min(1).max(16),
  layers: z.array(layerSchema).min(1).max(16),
  collision: collisionSchema.optional(),
  paletteCycles: z.array(paletteCycleSchema).max(16).optional(),
  hud: hudSchema.optional(),
  spawn: z
    .object({
      x: z.number().int().min(0),
      y: z.number().int().min(0),
    })
    .optional(),
  viewport: z
    .object({
      widthTiles: z.number().int().min(1).max(128).optional(),
      heightTiles: z.number().int().min(1).max(128).optional(),
    })
    .optional(),
});

export const levelConfigsSchema = z.record(identifierSchema, levelConfigSchema);

export function validateLevelConfigs(value: unknown): Record<string, LevelConfig> {
  const result = levelConfigsSchema.safeParse(value);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid levels config: ${details}`);
  }
  return result.data as unknown as Record<string, LevelConfig>;
}

export function validateLevelConfig(value: unknown, name = "level"): LevelConfig {
  const result = levelConfigSchema.safeParse(value);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid level config '${name}': ${details}`);
  }
  return result.data as unknown as LevelConfig;
}

export interface ExtractedLevelInfo {
  name: string;
  jsonPath: string;
  pngPath: string;
  width: number;
  height: number;
  layerCount: number;
  tileCount: number;
  hasCollision: boolean;
  paletteCycles: number;
  spawn?: { x: number; y: number };
}

async function resolveExtractedDir(outputDir: string): Promise<string> {
  const extractedRoot = path.join(getWorkspaceRoot(), "extracted");
  const workspaceRelative = path.isAbsolute(outputDir)
    ? outputDir
    : path.resolve(getWorkspaceRoot(), outputDir);
  const cwdRelative = resolveInsideWorkspace(outputDir);
  const candidate = isInside(extractedRoot, workspaceRelative) ? workspaceRelative : cwdRelative;
  if (!candidate || !isInside(extractedRoot, candidate)) {
    throw new Error(`outputDir must be inside workspace/extracted: ${outputDir}`);
  }
  const realRoot = await resolveRealPath(extractedRoot);
  const realDir = await resolveRealPath(candidate);
  if (!isInside(realRoot, realDir)) {
    throw new Error(`outputDir escapes workspace/extracted via symlink: ${outputDir}`);
  }
  return candidate;
}

function frameToPng(width: number, height: number, rgba: Uint8Array): Buffer {
  if (rgba.length !== width * height * 4) {
    throw new Error("Preview frame RGBA buffer has unexpected length");
  }
  const png = new PNG({ width, height });
  png.data.set(rgba);
  return PNG.sync.write(png);
}

export class LevelExtractorTool implements Tool {
  name = "extract_levels";
  description =
    "Извлекает тайловые уровни Genesis (plane-тайлмапы, метатайлы, коллизии, палитровые циклы, HUD/шрифты) в JSON-ассет уровня и PNG-превью внутри workspace/extracted.";

  parameters = {
    type: "object",
    properties: {
      romPath: { type: "string", description: "Путь к ROM внутри workspace" },
      level: { type: "string", description: "Имя одного уровня из levels (иначе все)" },
      levels: { type: "object", description: "Карта levels из конфига игры" },
      outputDir: {
        type: "string",
        description: "Каталог вывода внутри workspace/extracted (по умолчанию extracted/<game>/levels)",
      },
      game: { type: "string", description: "id игры для outputDir по умолчанию" },
      viewport: {
        type: "object",
        description: "Размер превью-кадра в пикселях (по умолчанию 320x224)",
      },
    },
    required: ["romPath", "levels"],
  };

  async execute(args: Record<string, unknown>): Promise<ToolResult> {
    const fail = (error: string): ToolResult => ({ toolCallId: "", success: false, error });
    const romPath = args.romPath;
    if (typeof romPath !== "string" || romPath.length === 0) return fail("romPath is required");

    let absRom: string;
    try {
      absRom = await resolveExistingInsideWorkspace(romPath, "ROM path");
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }

    let configs: Record<string, LevelConfig>;
    try {
      configs = validateLevelConfigs(args.levels);
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }

    const requestedLevel = typeof args.level === "string" && args.level.length > 0 ? args.level : undefined;
    if (requestedLevel !== undefined && !Object.hasOwn(configs, requestedLevel)) {
      return fail(
        `Level '${requestedLevel}' is not defined in levels (available: ${Object.keys(configs).join(", ") || "none"})`,
      );
    }
    const names = requestedLevel !== undefined ? [requestedLevel] : Object.keys(configs);
    if (names.length === 0) return fail("levels config is empty");

    let outputDir: string;
    try {
      const defaultDir =
        typeof args.game === "string" && args.game.length > 0
          ? `extracted/${args.game}/levels`
          : "extracted/levels";
      outputDir = await resolveExtractedDir(
        typeof args.outputDir === "string" && args.outputDir.length > 0 ? args.outputDir : defaultDir,
      );
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }

    let previewViewport: { width: number; height: number } = { width: 320, height: 224 };
    if (args.viewport !== undefined) {
      const raw = args.viewport as Record<string, unknown>;
      const width = Number(raw.width);
      const height = Number(raw.height);
      if (!Number.isInteger(width) || width < 8 || width > 1024 || !Number.isInteger(height) || height < 8 || height > 1024) {
        return fail("viewport.width/height must be integers in 8..1024");
      }
      previewViewport = { width, height };
    }

    try {
      const rom = fs.readFileSync(absRom);
      const saved: ExtractedLevelInfo[] = [];
      for (const name of names) {
        const built = buildLevelFromConfig(rom, name, configs[name], { previewViewport });
        const jsonAbs = path.join(outputDir, `${name}.json`);
        const pngAbs = path.join(outputDir, `${name}.png`);
        fs.mkdirSync(outputDir, { recursive: true });
        fs.writeFileSync(jsonAbs, `${JSON.stringify(built.metadata, null, 2)}\n`, "utf-8");
        if (built.frame) {
          fs.writeFileSync(pngAbs, frameToPng(built.frame.width, built.frame.height, built.frame.data));
        }
        const workspaceRelative = (abs: string) =>
          path.relative(getWorkspaceRoot(), abs).split(path.sep).join("/");
        const info: ExtractedLevelInfo = {
          name,
          jsonPath: workspaceRelative(jsonAbs),
          pngPath: workspaceRelative(pngAbs),
          width: built.metadata.widthTiles * built.metadata.tileWidth,
          height: built.metadata.heightTiles * built.metadata.tileHeight,
          layerCount: built.metadata.layers.length,
          tileCount: built.metadata.tileCount,
          hasCollision: built.metadata.collision !== undefined,
          paletteCycles: built.metadata.paletteCycles.length,
          ...(built.metadata.spawn ? { spawn: built.metadata.spawn } : {}),
        };
        saved.push(info);
        messageBus.log(
          "LevelExtractorTool",
          "info",
          `Extracted level '${name}': ${info.width}x${info.height}px, ${info.layerCount} layer(s), ${info.tileCount} tile(s)`,
        );
      }
      return {
        toolCallId: "",
        success: true,
        data: {
          levels: saved,
          savedPath: saved[0]?.jsonPath ?? null,
          previewPath: saved[0]?.pngPath ?? null,
        },
      };
    } catch (error) {
      return fail(`Level extraction failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
