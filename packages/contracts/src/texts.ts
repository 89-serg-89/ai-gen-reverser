// Этап 16.2: контракты текстов и шрифта игры — конфиг/манифест извлечения,
// JSON-ассет шрифта (глифы 4bpp + палитра) и валидация перед Builder/Runtime/Studio.
// Модуль браузерно-безопасен (только zod + чистый TS).

import { z } from "zod";

export const TEXTS_SCHEMA_VERSION = 1 as const;
export const TEXTS_FORMAT = "texts" as const;
export const TEXTS_MAX_STRINGS = 2048;
export const TEXTS_MAX_TEXT_LENGTH = 2048;
export const TEXTS_MAX_OVERLAYS = 64;
export const TEXTS_MAX_OVERLAYS_PER_SCENE = 32;
export const TEXTS_MAX_STRING_SCAN_BYTES = 8 * 1024 * 1024;
export const TEXTS_FONT_ASSET_PATH = "texts/font.json" as const;

const identifierSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "must contain only letters, digits, '.', '_' or '-'");

const hexAddressSchema = z.string().regex(/^0x[0-9a-fA-F]{1,6}$/, "expected hex address like 0x0173FC");
const hexColorSchema = z.string().regex(/^#[0-9a-fA-F]{6}$/, "expected #RRGGBB color");

const addressOrNumberSchema = z
  .union([
    z.number().int().min(0).max(0x7fffff),
    z.string().regex(/^0x[0-9a-fA-F]{1,6}$/, "expected hex value like 0x0480"),
  ])
  .transform((value) => (typeof value === "number" ? value : Number.parseInt(value.slice(2), 16)));

const tileIndexOrHexSchema = z
  .union([
    z.number().int().min(0).max(0x7ff),
    z.string().regex(/^0x[0-9a-fA-F]{1,4}$/, "expected hex tile index like 0x0480"),
  ])
  .transform((value) => (typeof value === "number" ? value : Number.parseInt(value.slice(2), 16)));

/** Число байт канонического 4bpp-глифа (2 пикселя на байт, ширина чётная). */
export function fontGlyphByteLength(width: number, height: number): number {
  return Math.ceil((width * height) / 2);
}

const fontMetadataShape = {
  id: identifierSchema,
  width: z.number().int().min(2).max(32).refine((value) => value % 2 === 0, "width must be even"),
  height: z.number().int().min(1).max(32),
  firstChar: z.number().int().min(0).max(0xffff),
  glyphCount: z.number().int().min(1).max(256),
  advance: z.number().int().min(1).max(64),
  lineHeight: z.number().int().min(1).max(64),
};

/** Метаданные шрифта в паке/манифесте (без байтов глифов). */
export const remakeFontMetadataSchema = z.object(fontMetadataShape).strict();

// Не используем Node Buffer в браузерно-безопасном контракте: длина base64 считается арифметически.
const BufferLike = {
  byteLength(base64: string): number {
    if (base64.length % 4 !== 0) throw new Error("invalid base64 length");
    const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
    return (base64.length / 4) * 3 - padding;
  },
};

/** Версионируемый JSON-ассет шрифта игры: 4bpp-тайлы глифов + 16-цветная палитра. */
export const remakeFontAssetSchema = z
  .object({
    schemaVersion: z.literal(1),
    ...fontMetadataShape,
    palette: z.array(hexColorSchema).length(16),
    tilesBase64: z
      .string()
      .min(1)
      .max(200_000)
      .regex(/^[A-Za-z0-9+/]*={0,2}$/, "expected base64 data"),
  })
  .strict()
  .superRefine((font, ctx) => {
    if (font.firstChar + font.glyphCount > 0x10000) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["glyphCount"],
        message: "firstChar + glyphCount exceeds Unicode BMP range",
      });
    }
    let encodedLength = 0;
    try {
      encodedLength = BufferLike.byteLength(font.tilesBase64);
    } catch {
      encodedLength = -1;
    }
    const expected = font.glyphCount * fontGlyphByteLength(font.width, font.height);
    if (encodedLength !== expected) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["tilesBase64"],
        message: `tilesBase64 must contain ${expected} byte(s) for ${font.glyphCount} glyph(s), got ${encodedLength}`,
      });
    }
  });

export type RemakeFontMetadata = z.output<typeof remakeFontMetadataSchema>;
export type RemakeFontAsset = z.output<typeof remakeFontAssetSchema>;

export class FontAssetValidationError extends Error {
  readonly issues: string[];
  constructor(issues: string[]) {
    super(`Invalid font asset: ${issues.join("; ")}`);
    this.name = "FontAssetValidationError";
    this.issues = issues;
  }
}

function formatIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const path = issue.path.length > 0 ? issue.path.join(".") : "(root)";
    return `${path}: ${issue.message}`;
  });
}

export function validateRemakeFontAsset(input: unknown):
  | { success: true; font: RemakeFontAsset }
  | { success: false; errors: string[] } {
  const parsed = remakeFontAssetSchema.safeParse(input);
  if (parsed.success) return { success: true, font: parsed.data };
  return { success: false, errors: formatIssues(parsed.error) };
}

export function parseRemakeFontAsset(input: unknown): RemakeFontAsset {
  const result = validateRemakeFontAsset(input);
  if (!result.success) throw new FontAssetValidationError(result.errors);
  return result.font;
}

export function parseRemakeFontAssetJson(text: string): RemakeFontAsset {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new FontAssetValidationError([
      `JSON parse error: ${error instanceof Error ? error.message : String(error)}`,
    ]);
  }
  return parseRemakeFontAsset(parsed);
}

// ---------------------------------------------------------------------------
// Конфиг извлечения (`workspace/games-configs/<game>.json` → remake.texts)
// ---------------------------------------------------------------------------

export const textFontSourceConfigSchema = z
  .object({
    source: z.enum(["rom", "vdp"]),
    /** Для source="rom": адрес таблицы глифов в ROM. */
    address: addressOrNumberSchema.optional(),
    /** Для source="vdp": номер кадра эмулятора, когда шрифт уже загружен в VRAM. */
    frame: z.number().int().min(0).max(60_000).optional(),
    /** Для source="vdp": регион таймингов эмулятора (по умолчанию ntsc). */
    region: z.enum(["ntsc", "pal"]).optional(),
    /** Для source="vdp": индекс первого тайла шрифта в VRAM. */
    tileBase: tileIndexOrHexSchema.optional(),
    firstChar: z.number().int().min(0).max(0xffff).default(32),
    glyphCount: z.number().int().min(1).max(256).default(95),
    width: z.number().int().min(2).max(32).refine((value) => value % 2 === 0, "width must be even").default(8),
    height: z.number().int().min(1).max(32).default(8),
    /** Для source="rom": 1bpp или 4bpp тайлы. Для source="vdp" всегда 4bpp. */
    bitDepth: z.union([z.literal(1), z.literal(4)]).default(4),
    advance: z.number().int().min(1).max(64).optional(),
    lineHeight: z.number().int().min(1).max(64).optional(),
    /** Для source="vdp": палитровая линия CRAM (0..3), из которой берутся цвета глифов. */
    paletteLine: z.number().int().min(0).max(3).default(0),
    /** Для source="rom" (и как override для vdp): 16 цветов палитры шрифта. */
    palette: z.array(hexColorSchema).length(16).optional(),
  })
  .strict()
  .superRefine((font, ctx) => {
    if (font.firstChar + font.glyphCount > 0x10000) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["glyphCount"],
        message: "firstChar + glyphCount exceeds Unicode BMP range",
      });
    }
    if (font.source === "rom") {
      if (font.address === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["address"],
          message: "font.source='rom' requires address",
        });
      }
    } else {
      if (font.frame === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["frame"],
          message: "font.source='vdp' requires frame",
        });
      }
      if (font.tileBase === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["tileBase"],
          message: "font.source='vdp' requires tileBase",
        });
      }
      if (font.width !== 8 || font.height !== 8) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["width"],
          message: "font.source='vdp' supports 8x8 VDP tiles only",
        });
      }
      if (font.tileBase !== undefined && font.tileBase + font.glyphCount > 0x800) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["glyphCount"],
          message: "tileBase + glyphCount exceeds VDP VRAM tile range (2048)",
        });
      }
    }
  });

export const textStringsConfigSchema = z
  .object({
    /** Минимальная длина строки при сканировании ROM (null-terminated ASCII). */
    minLength: z.number().int().min(1).max(64).default(4),
    /** Максимальная длина одной строки. */
    maxLength: z.number().int().min(1).max(TEXTS_MAX_TEXT_LENGTH).default(512),
    /** Максимум строк в таблице texts. */
    maxStrings: z.number().int().min(1).max(TEXTS_MAX_STRINGS).default(512),
    /** Дополнительные адреса строк, которые нужно включить в таблицу даже вне эвристик. */
    includeAddresses: z.array(hexAddressSchema).max(64).optional(),
  })
  .strict();

export const textClearRectSchema = z
  .object({
    x: z.number().int().min(-4096).max(4096),
    y: z.number().int().min(-4096).max(4096),
    width: z.number().int().min(1).max(4096),
    height: z.number().int().min(1).max(4096),
    color: hexColorSchema,
  })
  .strict();

export const textOverlayConfigSchema = z
  .object({
    sceneId: identifierSchema,
    textAddress: hexAddressSchema,
    x: z.number().int().min(-4096).max(4096),
    y: z.number().int().min(-4096).max(4096),
    uppercase: z.boolean().default(false),
    wrapWidth: z.number().int().min(8).max(4096).optional(),
    clear: textClearRectSchema.optional(),
    description: z.string().min(1).max(256).optional(),
  })
  .strict();

export const textExtractConfigSchema = z
  .object({
    font: textFontSourceConfigSchema,
    strings: textStringsConfigSchema.default({}),
    overlays: z.array(textOverlayConfigSchema).max(TEXTS_MAX_OVERLAYS).default([]),
  })
  .strict();

export type TextFontSourceConfig = z.output<typeof textFontSourceConfigSchema>;
export type TextStringsConfig = z.output<typeof textStringsConfigSchema>;
export type TextClearRect = z.output<typeof textClearRectSchema>;
export type TextOverlayConfig = z.output<typeof textOverlayConfigSchema>;
export type TextExtractConfig = z.output<typeof textExtractConfigSchema>;

// ---------------------------------------------------------------------------
// Манифест извлечения (`extracted/<game>/texts/texts.json`)
// ---------------------------------------------------------------------------

export const textsManifestStringSchema = z
  .object({
    id: identifierSchema,
    address: hexAddressSchema,
    text: z.string().max(TEXTS_MAX_TEXT_LENGTH),
  })
  .strict();

export const textsManifestOverlaySchema = z
  .object({
    sceneId: identifierSchema,
    textId: identifierSchema,
    x: z.number().int().min(-4096).max(4096),
    y: z.number().int().min(-4096).max(4096),
    uppercase: z.boolean().default(false),
    wrapWidth: z.number().int().min(8).max(4096).optional(),
    clear: textClearRectSchema.optional(),
    description: z.string().min(1).max(256).optional(),
  })
  .strict();

export const textsManifestSchema = z
  .object({
    schemaVersion: z.literal(TEXTS_SCHEMA_VERSION),
    format: z.literal(TEXTS_FORMAT),
    game: identifierSchema,
    font: remakeFontMetadataSchema.extend({ asset: z.literal(TEXTS_FONT_ASSET_PATH) }).strict(),
    strings: z.array(textsManifestStringSchema).max(TEXTS_MAX_STRINGS),
    overlays: z.array(textsManifestOverlaySchema).max(TEXTS_MAX_OVERLAYS).default([]),
    warnings: z.array(z.string().max(512)).max(64).default([]),
  })
  .strict()
  .superRefine((manifest, ctx) => {
    if (manifest.font.firstChar + manifest.font.glyphCount > 0x10000) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["font", "glyphCount"],
        message: "firstChar + glyphCount exceeds Unicode BMP range",
      });
    }
    const ids = new Set<string>();
    const addresses = new Set<string>();
    for (const [index, entry] of manifest.strings.entries()) {
      if (ids.has(entry.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["strings", index, "id"],
          message: `duplicate string id '${entry.id}'`,
        });
      }
      ids.add(entry.id);
      const address = entry.address.toLowerCase();
      if (addresses.has(address)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["strings", index, "address"],
          message: `duplicate string address '${entry.address}'`,
        });
      }
      addresses.add(address);
    }
    const overlayKeys = new Set<string>();
    const overlaysByScene = new Map<string, number>();
    for (const [index, overlay] of manifest.overlays.entries()) {
      if (!ids.has(overlay.textId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["overlays", index, "textId"],
          message: `overlay references unknown text '${overlay.textId}'`,
        });
      }
      const key = `${overlay.sceneId}|${overlay.textId}|${overlay.x}|${overlay.y}`;
      if (overlayKeys.has(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["overlays", index],
          message: "duplicate overlay placement",
        });
      }
      overlayKeys.add(key);
      const sceneCount = (overlaysByScene.get(overlay.sceneId) ?? 0) + 1;
      overlaysByScene.set(overlay.sceneId, sceneCount);
      if (sceneCount > TEXTS_MAX_OVERLAYS_PER_SCENE) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["overlays", index, "sceneId"],
          message: `scene '${overlay.sceneId}' has more than ${TEXTS_MAX_OVERLAYS_PER_SCENE} text overlays`,
        });
      }
    }
  });

export type TextsManifestString = z.output<typeof textsManifestStringSchema>;
export type TextsManifestOverlay = z.output<typeof textsManifestOverlaySchema>;
export type TextsManifest = z.output<typeof textsManifestSchema>;

export class TextsValidationError extends Error {
  readonly issues: string[];
  constructor(issues: string[]) {
    super(`Invalid texts contract: ${issues.join("; ")}`);
    this.name = "TextsValidationError";
    this.issues = issues;
  }
}

export function validateTextExtractConfig(input: unknown): TextExtractConfig {
  const parsed = textExtractConfigSchema.safeParse(input);
  if (!parsed.success) throw new TextsValidationError(formatIssues(parsed.error));
  return parsed.data;
}

export function validateTextsManifest(input: unknown): TextsManifest {
  const parsed = textsManifestSchema.safeParse(input);
  if (!parsed.success) throw new TextsValidationError(formatIssues(parsed.error));
  return parsed.data;
}

export function parseTextsManifestJson(text: string): TextsManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new TextsValidationError([
      `JSON parse error: ${error instanceof Error ? error.message : String(error)}`,
    ]);
  }
  return validateTextsManifest(parsed);
}
