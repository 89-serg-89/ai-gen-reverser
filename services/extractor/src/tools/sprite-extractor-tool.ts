// Этап 7.2: извлечение спрайтов Genesis (SAT/definitions) в PNG-атлас + JSON.

import * as fs from "fs";
import * as path from "path";
import { z } from "zod";
import { Tool, ToolResult, SpriteConfig } from "@ai-gen-reverser/contracts/types.js";
import { messageBus } from "../core/message-bus.js";
import { parseAddress } from "../core/gfx.js";
import { buildSpriteAtlasFromConfig } from "../core/sprites.js";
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
    paletteCount: z.number().int().min(1).max(16).optional(),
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

const entryDefinitionSchema = z.object({
  tile: addressSchema,
  widthTiles: z.number().int().min(1).max(4).optional(),
  heightTiles: z.number().int().min(1).max(4).optional(),
  x: z.number().int().optional(),
  y: z.number().int().optional(),
  paletteLine: z.number().int().min(0).max(3).optional(),
  hflip: z.boolean().optional(),
  vflip: z.boolean().optional(),
  priority: z.boolean().optional(),
  link: z.number().int().min(0).max(0x7f).optional(),
});

const sourceSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("sat"),
    address: addressSchema,
    count: z.number().int().min(1).max(80).optional(),
    followLinks: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("definitions"),
    entries: z.array(entryDefinitionSchema).min(1),
  }),
]);

const animationSchema = z.object({
  loop: z.boolean().optional(),
  frames: z
    .array(
      z.object({
        index: z.number().int().min(0).max(79),
        durationMs: z.number().positive().max(600000).optional(),
      }),
    )
    .min(1),
});

export const spriteConfigSchema = z.object({
  tiles: tileSourceSchema,
  paletteSegments: z.array(paletteSegmentSchema).min(1),
  source: sourceSchema,
  animations: z.record(identifierSchema, animationSchema).optional(),
  defaultFrameDurationMs: z.number().positive().max(600000).optional(),
  origin: z
    .object({
      x: z.number().int().optional(),
      y: z.number().int().optional(),
    })
    .optional(),
  hitbox: z
    .object({
      x: z.number().int(),
      y: z.number().int(),
      width: z.number().int().positive(),
      height: z.number().int().positive(),
    })
    .optional(),
  atlasWidth: z.number().int().min(8).max(4096).optional(),
});

export const spriteConfigsSchema = z.record(identifierSchema, spriteConfigSchema);

export function validateSpriteConfigs(value: unknown): Record<string, SpriteConfig> {
  const result = spriteConfigsSchema.safeParse(value);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid graphics.sprites config: ${details}`);
  }
  return result.data as unknown as Record<string, SpriteConfig>;
}

export function validateSpriteConfig(value: unknown, name = "sprite"): SpriteConfig {
  const result = spriteConfigSchema.safeParse(value);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid sprite config '${name}': ${details}`);
  }
  return result.data as unknown as SpriteConfig;
}

export interface ExtractedSpriteInfo {
  name: string;
  pngPath: string;
  metadataPath: string;
  width: number;
  height: number;
  frameCount: number;
  animations: string[];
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

export class SpriteExtractorTool implements Tool {
  name = "extract_sprites";
  description =
    "Декодирует спрайты Genesis (SAT-записи или явные definitions, 4bpp тайлы, палитровые линии, flips, приоритет) в PNG-атлас + JSON (frames/origin/hitbox/animations) внутри workspace/extracted.";

  parameters = {
    type: "object",
    properties: {
      romPath: { type: "string", description: "Путь к ROM внутри workspace" },
      sprite: { type: "string", description: "Имя одного спрайта из sprites (иначе все)" },
      sprites: { type: "object", description: "Карта graphics.sprites из конфига игры" },
      outputDir: {
        type: "string",
        description: "Каталог вывода внутри workspace/extracted (по умолчанию extracted/<game>/graphics/sprites)",
      },
      game: { type: "string", description: "id игры для outputDir по умолчанию" },
    },
    required: ["romPath", "sprites"],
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

    let configs: Record<string, SpriteConfig>;
    try {
      configs = validateSpriteConfigs(args.sprites);
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }

    const requestedSprite = typeof args.sprite === "string" && args.sprite.length > 0 ? args.sprite : undefined;
    if (requestedSprite !== undefined) {
      if (!Object.hasOwn(configs, requestedSprite)) {
        return fail(
          `Sprite '${requestedSprite}' is not defined in graphics.sprites (available: ${Object.keys(configs).join(", ") || "none"})`,
        );
      }
    }
    const names = requestedSprite !== undefined ? [requestedSprite] : Object.keys(configs);
    if (names.length === 0) return fail("sprites config is empty");

    let outputDir: string;
    try {
      const defaultDir =
        typeof args.game === "string" && args.game.length > 0
          ? `extracted/${args.game}/graphics/sprites`
          : "extracted/sprites";
      outputDir = await resolveExtractedDir(
        typeof args.outputDir === "string" && args.outputDir.length > 0 ? args.outputDir : defaultDir,
      );
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }

    try {
      const rom = fs.readFileSync(absRom);
      const saved: ExtractedSpriteInfo[] = [];
      for (const name of names) {
        const sourceName = requestedSprite !== undefined && typeof requestedSprite === "string" ? requestedSprite : name;
        const built = buildSpriteAtlasFromConfig(rom, sourceName, configs[name]);
        const pngAbs = path.join(outputDir, `${name}.png`);
        const jsonAbs = path.join(outputDir, `${name}.json`);
        fs.mkdirSync(outputDir, { recursive: true });
        fs.writeFileSync(pngAbs, built.png);
        fs.writeFileSync(jsonAbs, `${JSON.stringify(built.metadata, null, 2)}\n`, "utf-8");
        const workspaceRelative = (abs: string) =>
          path.relative(getWorkspaceRoot(), abs).split(path.sep).join("/");
        const info: ExtractedSpriteInfo = {
          name,
          pngPath: workspaceRelative(pngAbs),
          metadataPath: workspaceRelative(jsonAbs),
          width: built.metadata.imageWidth,
          height: built.metadata.imageHeight,
          frameCount: built.metadata.frames.length,
          animations: Object.keys(built.metadata.animations),
        };
        saved.push(info);
        messageBus.log(
          "SpriteExtractorTool",
          "info",
          `Extracted sprite '${name}': ${info.width}x${info.height}, ${info.frameCount} frame(s), ${info.animations.length} animation(s)`,
        );
      }
      return {
        toolCallId: "",
        success: true,
        data: {
          sprites: saved,
          savedPath: saved[0]?.pngPath ?? null,
          metadataPath: saved[0]?.metadataPath ?? null,
        },
      };
    } catch (error) {
      return fail(`Sprite extraction failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
