// Этап 16.3: контракты графики и уровней ремейка — конфиг извлечения
// `remake.graphics` (тайлсеты/метатайлы/палитры/карты миссий и спрайты из VDP-кадра
// встроенного эмулятора) и JSON-ассеты тайлсета/манифест тайлсетов.
// Модуль браузерно-безопасен (только zod): его импортируют Node-экстрактор,
// Builder и тесты.

import { z } from "zod";

export const REMAKE_GRAPHICS_SCHEMA_VERSION = 1 as const;
export const TILESETS_FORMAT = "tilesets" as const;

const identifierSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "must contain only letters, digits, '.', '_' or '-'");

const hexAddressSchema = z.string().regex(/^0x[0-9a-fA-F]{1,8}$/, "expected hex address like 0x0F000");
const hexColorSchema = z.string().regex(/^#[0-9a-fA-F]{6}$/, "expected #RRGGBB color");

const base64Schema = z
  .string()
  .min(1)
  .max(4_000_000)
  .regex(/^[A-Za-z0-9+/]*={0,2}$/, "expected base64 data");

const inputButtonSchema = z.enum(["a", "b", "c", "start", "up", "down", "left", "right"]);

export const remakeGraphicsInputEventSchema = z
  .object({
    frame: z.number().int().min(0).max(60_000),
    buttons: z.array(inputButtonSchema).max(8),
  })
  .strict();

const levelScrollConfigSchema = z
  .object({
    factorX: z.number().min(-16).max(16).default(1),
    factorY: z.number().min(-16).max(16).default(1),
    autoX: z.number().min(-4096).max(4096).default(0),
    autoY: z.number().min(-4096).max(4096).default(0),
    wrapX: z.boolean().default(false),
    wrapY: z.boolean().default(false),
  })
  .strict();

export const vdpLevelLayerConfigSchema = z
  .object({
    id: identifierSchema,
    role: z.enum(["background", "foreground", "hud"]).default("background"),
    /** Плоскость VDP: A (по умолчанию 0xC000) или B (0xE000). */
    plane: z.enum(["a", "b"]),
    /** Явный адрес nametable в VRAM (по умолчанию по plane). */
    planeAddress: hexAddressSchema.optional(),
    /** Размер nametable в тайлах (не более 64×32 для H32/V32). */
    width: z.number().int().min(1).max(64),
    height: z.number().int().min(1).max(32),
    offsetX: z.number().int().min(-512).max(512).default(0),
    offsetY: z.number().int().min(-512).max(512).default(0),
    pixelOffsetX: z.number().int().min(-64).max(64).optional(),
    pixelOffsetY: z.number().int().min(-64).max(64).optional(),
    tileBase: z.number().int().min(0).max(2047).optional(),
    transparentColor0: z.boolean().default(false),
    skipZeroCells: z.boolean().default(false),
    scroll: levelScrollConfigSchema.default({}),
  })
  .strict();

export const vdpLevelMetatilesConfigSchema = z
  .object({
    widthTiles: z.number().int().min(1).max(8),
    heightTiles: z.number().int().min(1).max(8),
    plane: z.enum(["a", "b"]).default("a"),
    planeAddress: hexAddressSchema.optional(),
    offsetX: z.number().int().min(-512).max(512).default(0),
    offsetY: z.number().int().min(-512).max(512).default(0),
    width: z.number().int().min(1).max(64).optional(),
    height: z.number().int().min(1).max(32).optional(),
  })
  .strict();

export const vdpLevelConfigSchema = z
  .object({
    source: z.literal("vdp"),
    frame: z.number().int().min(1).max(60_000),
    region: z.enum(["ntsc", "pal"]).default("ntsc"),
    /** Использовать сценарий ввода из `remake.screens.events` (для кадров после меню). */
    useScreensInput: z.boolean().default(false),
    events: z.array(remakeGraphicsInputEventSchema).max(256).optional(),
    title: z.string().min(1).max(120).optional(),
    tiles: z
      .object({
        tileStart: z.number().int().min(0).max(2047).default(0),
        tileCount: z.number().int().min(1).max(2048),
      })
      .strict(),
    paletteLines: z.array(z.number().int().min(0).max(3)).min(1).max(4),
    layers: z.array(vdpLevelLayerConfigSchema).min(1).max(8),
    collision: z
      .object({
        solidTiles: z.array(z.number().int().min(0).max(2047)).max(2048).optional(),
        layer: identifierSchema.optional(),
      })
      .strict()
      .optional(),
    metatiles: vdpLevelMetatilesConfigSchema.optional(),
    spawn: z.object({ x: z.number().int().min(0).max(4096), y: z.number().int().min(0).max(4096) }).strict().optional(),
    preview: z
      .object({
        width: z.number().int().min(8).max(1024).default(320),
        height: z.number().int().min(8).max(1024).default(224),
      })
      .strict()
      .optional(),
  })
  .strict();

export const vdpSpriteFrameConfigSchema = z
  .object({
    id: identifierSchema,
    /** Индекс записи SAT (0..79) в VRAM кадра (`satAddress + index*8`). */
    satIndex: z.number().int().min(0).max(79).optional(),
    /** Явный тайл-квадрат, если кадр не из SAT. */
    tile: z.number().int().min(0).max(2047).optional(),
    widthTiles: z.number().int().min(1).max(4).optional(),
    heightTiles: z.number().int().min(1).max(4).optional(),
    paletteLine: z.number().int().min(0).max(3).optional(),
    hflip: z.boolean().optional(),
    vflip: z.boolean().optional(),
    originX: z.number().int().min(-1024).max(1024).optional(),
    originY: z.number().int().min(-1024).max(1024).optional(),
  })
  .strict()
  .superRefine((frame, ctx) => {
    if (frame.satIndex === undefined) {
      if (frame.tile === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["tile"],
          message: "frame requires either satIndex or explicit tile",
        });
      }
      if (frame.widthTiles === undefined || frame.heightTiles === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["widthTiles"],
          message: "explicit tile frame requires widthTiles and heightTiles",
        });
      }
    }
  });

export const vdpSpriteAnimationConfigSchema = z
  .object({
    loop: z.boolean().default(true),
    frames: z
      .array(
        z
          .object({
            frame: identifierSchema,
            durationMs: z.number().positive().max(600_000).default(100),
          })
          .strict(),
      )
      .min(1)
      .max(128),
  })
  .strict();

export const vdpSpriteConfigSchema = z
  .object({
    source: z.literal("vdp"),
    frame: z.number().int().min(1).max(60_000),
    region: z.enum(["ntsc", "pal"]).default("ntsc"),
    useScreensInput: z.boolean().default(false),
    events: z.array(remakeGraphicsInputEventSchema).max(256).optional(),
    /** Байтовый адрес таблицы SAT в VRAM (Dune: 0x0F000). */
    satAddress: hexAddressSchema.default("0x0F000"),
    frames: z.array(vdpSpriteFrameConfigSchema).min(1).max(64),
    animations: z.record(identifierSchema, vdpSpriteAnimationConfigSchema).optional(),
    origin: z.object({ x: z.number().int().min(-1024).max(1024), y: z.number().int().min(-1024).max(1024) }).strict().optional(),
    hitbox: z
      .object({
        x: z.number().int(),
        y: z.number().int(),
        width: z.number().int().min(1).max(1024),
        height: z.number().int().min(1).max(1024),
      })
      .strict()
      .optional(),
    atlasWidth: z.number().int().min(8).max(8192).default(256),
  })
  .strict()
  .superRefine((sprite, ctx) => {
    const ids = new Set<string>();
    sprite.frames.forEach((frame, index) => {
      if (ids.has(frame.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["frames", index, "id"],
          message: `duplicate frame id '${frame.id}'`,
        });
      }
      ids.add(frame.id);
    });
    for (const [name, animation] of Object.entries(sprite.animations ?? {})) {
      animation.frames.forEach((entry, index) => {
        if (!ids.has(entry.frame)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["animations", name, "frames", index, "frame"],
            message: `animation frame '${entry.frame}' is not declared in frames[]`,
          });
        }
      });
    }
  });

export const remakeGraphicsConfigSchema = z
  .object({
    levels: z.record(identifierSchema, vdpLevelConfigSchema).optional(),
    sprites: z.record(identifierSchema, vdpSpriteConfigSchema).optional(),
  })
  .strict()
  .superRefine((config, ctx) => {
    const levelNames = Object.keys(config.levels ?? {});
    const spriteNames = Object.keys(config.sprites ?? {});
    if (levelNames.length > 32) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["levels"],
        message: "at most 32 levels per extraction config",
      });
    }
    if (spriteNames.length > 64) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["sprites"],
        message: "at most 64 sprites per extraction config",
      });
    }
  });

export const tilesetMetatilesSchema = z
  .object({
    widthTiles: z.number().int().min(1).max(8),
    heightTiles: z.number().int().min(1).max(8),
    count: z.number().int().min(1).max(4096),
    /** Слова тайлов метатайла (tilemap-слова VDP), row-major. */
    words: z.array(z.number().int().min(0).max(0xffff)).min(1).max(4096 * 8 * 8),
  })
  .strict()
  .superRefine((metatiles, ctx) => {
    const expected = metatiles.count * metatiles.widthTiles * metatiles.heightTiles;
    if (metatiles.words.length !== expected) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["words"],
        message: `metatiles words length ${metatiles.words.length} does not match count*widthTiles*heightTiles (${expected})`,
      });
    }
  });

function base64DecodedLength(value: string): number {
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  return (value.length * 3) / 4 - padding;
}

export const tilesetAssetSchema = z
  .object({
    schemaVersion: z.literal(REMAKE_GRAPHICS_SCHEMA_VERSION),
    id: identifierSchema,
    tileWidth: z.number().int().min(1).max(64).default(8),
    tileHeight: z.number().int().min(1).max(64).default(8),
    tileCount: z.number().int().positive().max(4096),
    /** 4bpp тайлы Genesis (по умолчанию 32 байта/тайл) в base64. */
    tilesBase64: base64Schema,
    paletteLines: z.array(z.array(hexColorSchema).min(1).max(16)).min(1).max(4),
    metatiles: tilesetMetatilesSchema.optional(),
  })
  .strict()
  .superRefine((tileset, ctx) => {
    if (tileset.tileWidth % 2 !== 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["tileWidth"],
        message: "tileWidth must be even (4bpp nibbles per byte)",
      });
    }
    const expectedBytes = (tileset.tileWidth / 2) * tileset.tileHeight * tileset.tileCount;
    if (base64DecodedLength(tileset.tilesBase64) !== expectedBytes) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["tilesBase64"],
        message: `tilesBase64 has ${base64DecodedLength(tileset.tilesBase64)} bytes, expected ${expectedBytes}`,
      });
    }
  });

export const tilesetManifestEntrySchema = z
  .object({
    id: identifierSchema,
    asset: z.string().min(1).max(512),
    tileWidth: z.number().int().min(1).max(64),
    tileHeight: z.number().int().min(1).max(64),
    tileCount: z.number().int().positive().max(4096),
    hasMetatiles: z.boolean().default(false),
    sha256: z.string().regex(/^[0-9a-f]{64}$/, "expected lowercase hex sha256"),
  })
  .strict();

export const tilesetManifestSchema = z
  .object({
    schemaVersion: z.literal(REMAKE_GRAPHICS_SCHEMA_VERSION),
    format: z.literal(TILESETS_FORMAT),
    game: identifierSchema,
    tilesets: z.array(tilesetManifestEntrySchema).max(64),
    warnings: z.array(z.string().max(512)).max(256).default([]),
  })
  .strict()
  .superRefine((manifest, ctx) => {
    const seen = new Set<string>();
    manifest.tilesets.forEach((entry, index) => {
      if (seen.has(entry.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["tilesets", index, "id"],
          message: `duplicate tileset id '${entry.id}'`,
        });
      }
      seen.add(entry.id);
      if (
        entry.asset.includes("\\") ||
        entry.asset.includes("\0") ||
        entry.asset.startsWith("/") ||
        entry.asset.split("/").some((segment) => segment === ".." || segment === ".")
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["tilesets", index, "asset"],
          message: `unsafe tileset asset path '${entry.asset}'`,
        });
      }
    });
  });

export type RemakeGraphicsInputEvent = z.output<typeof remakeGraphicsInputEventSchema>;
export type VdpLevelLayerConfig = z.output<typeof vdpLevelLayerConfigSchema>;
export type VdpLevelMetatilesConfig = z.output<typeof vdpLevelMetatilesConfigSchema>;
export type VdpLevelConfig = z.output<typeof vdpLevelConfigSchema>;
export type VdpSpriteFrameConfig = z.output<typeof vdpSpriteFrameConfigSchema>;
export type VdpSpriteAnimationConfig = z.output<typeof vdpSpriteAnimationConfigSchema>;
export type VdpSpriteConfig = z.output<typeof vdpSpriteConfigSchema>;
export type RemakeGraphicsConfig = z.output<typeof remakeGraphicsConfigSchema>;
export type TilesetMetatiles = z.output<typeof tilesetMetatilesSchema>;
export type TilesetAsset = z.output<typeof tilesetAssetSchema>;
export type TilesetManifestEntry = z.output<typeof tilesetManifestEntrySchema>;
export type TilesetManifest = z.output<typeof tilesetManifestSchema>;

export function validateRemakeGraphicsConfig(input: unknown): RemakeGraphicsConfig {
  return remakeGraphicsConfigSchema.parse(input);
}

export function parseRemakeGraphicsConfig(input: unknown): RemakeGraphicsConfig {
  return remakeGraphicsConfigSchema.parse(input);
}

export function parseTilesetAsset(input: unknown): TilesetAsset {
  return tilesetAssetSchema.parse(input);
}

export function parseTilesetAssetJson(text: string): TilesetAsset {
  return parseTilesetAsset(JSON.parse(text));
}

export function validateTilesetManifest(input: unknown): TilesetManifest {
  return tilesetManifestSchema.parse(input);
}

export function parseTilesetManifestJson(text: string): TilesetManifest {
  return validateTilesetManifest(JSON.parse(text));
}
