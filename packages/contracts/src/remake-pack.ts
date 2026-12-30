// Этап 7.1: контракт данных ремейка (Remake Pack).
// Модуль браузерно-безопасен (только zod): его импортирует и Node-экспортёр, и рантайм в браузере.

import { z } from "zod";
import { remakeModsSchema } from "./mods.js";
import {
  remakeFontMetadataSchema,
  textClearRectSchema,
  TEXTS_MAX_STRINGS,
  TEXTS_MAX_TEXT_LENGTH,
} from "./texts.js";
import {
  functionContractSchema,
  matchFunctionTarget,
} from "./function-contracts.js";

export const REMAKE_PACK_SCHEMA_VERSION = 1 as const;
export const DEFAULT_REMAKE_VIEWPORT = { width: 320, height: 224 } as const;

/** Стабильный ID вида `<kind>:<value>` (как в Base Pack/Project). */
const stableIdPattern = /^[a-z][a-z0-9-]*(?::[A-Za-z0-9][A-Za-z0-9._-]*)+$/;
const stableIdSchema = z
  .string()
  .min(3)
  .max(192)
  .regex(stableIdPattern, "expected stable id '<kind>:<value>'");
const hexAddressSchema = z.string().regex(/^0x[0-9a-fA-F]{1,8}$/, "expected hex address like 0x000200");

/**
 * Этап 13.2: слой bindings — действующие привязки представления/звука.
 * Меняют только отображение и воспроизводимый звук; логика/состояние игры не меняются.
 */
export const REMAKE_BINDING_KINDS = ["entity", "sprite", "scene", "palette", "sound"] as const;
export const remakeBindingSchema = z.object({
  id: stableIdSchema,
  kind: z.enum(REMAKE_BINDING_KINDS),
  targetId: stableIdSchema,
  sourceId: stableIdSchema,
  address: hexAddressSchema.optional(),
  description: z.string().min(1).max(512).optional(),
});
export type RemakeBinding = z.output<typeof remakeBindingSchema>;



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
  if (value.includes("\\") || value.includes("\0") || value.includes(":")) return false;
  if (value.startsWith("/") || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value)) return false;
  const segments = value.split("/");
  return segments.every((segment) => {
    if (segment.length === 0 || segment === "." || segment === "..") return false;
    if (/[. ]$/.test(segment)) return false;
    if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(segment)) return false;
    return true;
  });
}

const assetPathSchema = z
  .string()
  .min(1)
  .max(512)
  .refine(isSafeRemakeAssetPath, "must be a safe relative POSIX asset path");

/**
 * Этап 13.3: действующая замена функции игры (из слоя Project `overrides`).
 * Запись связывает стабильную цель/имя/адрес, заменяющий ассет и контракт
 * (входы/выходы/регистры/память), проверенный при сборке.
 */
export const remakeOverrideSchema = z.object({
  id: stableIdSchema,
  targetId: stableIdSchema,
  name: z.string().min(1).max(128),
  address: hexAddressSchema,
  asset: assetPathSchema,
  signature: z.string().min(1).max(256).optional(),
  contract: functionContractSchema,
  description: z.string().min(1).max(512).optional(),
});
export type RemakeOverride = z.output<typeof remakeOverrideSchema>;

const assetKindSchema = z.enum([
  "title-screen",
  "screen",
  "font",
  "palette",
  "midi",
  "logic",
  "tileset",
  "sprite-atlas",
  "level",
  "audio",
  "gameplay",
  "game-model",
  "core",
  "other",
]);

const assetMediaTypeSchema = z.enum([
  "image/png",
  "application/json",
  "audio/midi",
  "audio/wav",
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

export const remakeSceneSpriteSchema = z.object({
  /** Необязательное имя экземпляра для отладки/связи с логикой. */
  id: identifierSchema.optional(),
  spriteId: identifierSchema,
  /** Имя анимации из атласа; по умолчанию первая анимация атласа. */
  animation: identifierSchema.optional(),
  /** Экранные координаты точки привязки (origin кадра). */
  x: z.number().int(),
  y: z.number().int(),
  /** Слой относительно фона: back рисуется под фоном, front — поверх. */
  layer: z.enum(["back", "front"]).default("front"),
  /** Порядок внутри слоя (меньше — раньше/ниже). */
  zIndex: z.number().int().default(0),
  hflip: z.boolean().default(false),
  vflip: z.boolean().default(false),
  /** Проигрывать ли анимацию (false — статичный кадр). */
  playing: z.boolean().default(true),
});

export const remakeNativeSceneSchema = z.object({
  /** Путь к манифесту exact-core в base-only ассетах (например `assets/core/exact-core.json`). */
  artifact: assetPathSchema,
  /** Регион исполнения точного ядра (тайминг кадров). */
  region: z.enum(["ntsc", "pal"]).default("ntsc"),
  /** Тип подключаемого геймпада 1 (для TH-протокола). */
  controller: z.enum(["3-button", "6-button"]).default("3-button"),
  /** Режим исключений CPU: halt (по умолчанию) или доставка по таблице векторов. */
  exceptionMode: z.enum(["halt", "vector"]).default("halt"),
  /** Переопределение точки входа (по умолчанию reset-вектор ROM); адрес должен быть чётным. */
  entryAddress: z
    .number()
    .int()
    .min(2)
    .max(0xffffff)
    .refine((value) => value % 2 === 0, "entryAddress must be even")
    .optional(),
  /** Остановить сессию после N исполненных кадров (по умолчанию без ограничения). */
  maxFrames: z.number().int().min(1).max(1_000_000).optional(),
  /** Захватывать PCM звукового железа (по умолчанию да). */
  captureAudio: z.boolean().default(true),
});

export const REMAKE_SCREEN_PHASES = [
  "title",
  "menu",
  "select",
  "briefing",
  "hud",
  "victory",
  "defeat",
] as const;
export type RemakeScreenPhase = (typeof REMAKE_SCREEN_PHASES)[number];

export const remakeScreenOptionSchema = z
  .object({
    id: identifierSchema,
    label: z.string().min(1).max(120),
  })
  .strict();

export const remakeScreenCaptureSchema = z
  .object({
    source: z.literal("emulator").default("emulator"),
    frame: z.number().int().min(0).max(1_000_000),
    width: z.number().int().min(8).max(1024),
    height: z.number().int().min(8).max(1024),
    sha256: z.string().regex(/^[0-9a-f]{64}$/, "expected lowercase hex sha256"),
    reference: z
      .object({
        frame: z.number().int().min(0).max(1_000_000),
        minMatchRatio: z.number().min(0).max(1),
      })
      .strict()
      .optional(),
  })
  .strict();

export const remakeScreenFlowStepSchema = z
  .object({
    phase: z.enum(REMAKE_SCREEN_PHASES),
    sceneId: identifierSchema,
    accept: identifierSchema.optional(),
    back: identifierSchema.optional(),
  })
  .strict();

export const remakeScreenFlowSchema = z
  .object({
    start: identifierSchema,
    steps: z.array(remakeScreenFlowStepSchema).min(1).max(16),
  })
  .strict();

/** Этап 16.2: шрифт игры в паке — метаданные + JSON-ассет глифов. */
export const remakeFontSchema = z
  .object({
    ...remakeFontMetadataSchema.shape,
    asset: assetPathSchema,
  })
  .strict();

/** Этап 16.2: строка текста (ID, исходный адрес ROM и редактируемый текст). */
export const remakeTextSchema = z
  .object({
    id: identifierSchema,
    address: hexAddressSchema.optional(),
    text: z.string().max(TEXTS_MAX_TEXT_LENGTH),
  })
  .strict();

/** Этап 16.2: размещение строки texts[] на сцене шрифтом игры. */
export const remakeSceneTextSchema = z
  .object({
    textId: identifierSchema,
    fontId: identifierSchema.optional(),
    x: z.number().int().min(-4096).max(4096),
    y: z.number().int().min(-4096).max(4096),
    uppercase: z.boolean().default(false),
    wrapWidth: z.number().int().min(8).max(4096).optional(),
    clear: textClearRectSchema.optional(),
  })
  .strict();

export const remakeSceneSchema = z
  .object({
    id: identifierSchema,
    kind: z.enum(["title", "menu", "select", "briefing", "hud", "victory", "defeat", "level", "cutscene", "native"]),
    title: z.string().min(1).optional(),
    /** Фоновая картинка сцены; у level-сцены может отсутствовать, если задан levelId. */
    background: remakeSceneBackgroundSchema.optional(),
    /** Этап 7.3: id тайлового уровня из levels[], отрисовываемого рантаймом. */
    levelId: identifierSchema.optional(),
    paletteId: identifierSchema.optional(),
    /** id трека из audio.tracks, который играет в сцене. */
    music: identifierSchema.optional(),
    /** Этап 16.1: варианты выбора на экране select (подписи и стабильные id). */
    options: z.array(remakeScreenOptionSchema).min(1).max(16).optional(),
    /** Этап 16.2: текстовые строки из texts[] поверх фона сцены шрифтом игры. */
    texts: z.array(remakeSceneTextSchema).max(32).optional(),
    /** Этап 16.1: кадр-источник и хеш, по которому сцена сверена с эталоном. */
    capture: remakeScreenCaptureSchema.optional(),
    /** Этап 7.2: анимированные спрайты сцены. */
    sprites: z.array(remakeSceneSpriteSchema).default([]),
    /** Этап 12.4: сцена точной копии — исполнение скомпилированного ядра на HLE-железе. */
    native: remakeNativeSceneSchema.optional(),
  })
  .superRefine((scene, ctx) => {
    if (scene.kind === "native") {
      if (!scene.native) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["native"],
          message: "native scene requires a 'native' configuration",
        });
      }
      if (scene.background || scene.levelId || scene.sprites.length > 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["kind"],
          message: "native scene cannot declare background, levelId or sprites",
        });
      }
      if (scene.options || scene.capture || (scene.texts && scene.texts.length > 0)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["kind"],
          message: "native scene cannot declare options, capture metadata or text overlays",
        });
      }
    } else if (scene.native) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["native"],
        message: "only scenes with kind 'native' may declare a 'native' configuration",
      });
    }
    if (scene.options && scene.kind !== "select") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["options"],
        message: "options are only allowed on 'select' scenes",
      });
    }
  });

export const remakeTilesetSchema = z.object({
  id: identifierSchema,
  asset: assetPathSchema,
  tileWidth: z.number().int().min(1).max(64),
  tileHeight: z.number().int().min(1).max(64),
  tileCount: z.number().int().positive(),
  paletteId: identifierSchema.optional(),
});

/** Этап 7.2: запись спрайта в паке — ссылки на PNG-атлас и JSON-метаданные. */
export const remakeSpriteSchema = z.object({
  id: identifierSchema,
  asset: assetPathSchema,
  metadata: assetPathSchema,
  width: z.number().int().min(1).max(8192),
  height: z.number().int().min(1).max(8192),
  /** Список анимаций атласа для проверки ссылок из сцен. */
  animations: z.array(identifierSchema).default([]),
  paletteId: identifierSchema.optional(),
});

/** Этап 7.2: hitbox кадра в локальных пикселях кадра. */
export const spriteHitboxSchema = z.object({
  x: z.number().int(),
  y: z.number().int(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
});

/** Этап 7.2: кадр спрайт-атласа (координаты в PNG-атласе). */
export const spriteAtlasFrameSchema = z.object({
  id: identifierSchema,
  x: z.number().int().nonnegative(),
  y: z.number().int().nonnegative(),
  width: z.number().int().min(1).max(1024),
  height: z.number().int().min(1).max(1024),
  originX: z.number().int().default(0),
  originY: z.number().int().default(0),
  hitbox: spriteHitboxSchema.optional(),
  paletteLine: z.number().int().min(0).max(3).optional(),
  priority: z.boolean().optional(),
});

export const spriteAnimationFrameSchema = z.object({
  frame: identifierSchema,
  durationMs: z.number().positive().max(600000).default(100),
});

export const spriteAnimationSchema = z.object({
  loop: z.boolean().default(true),
  frames: z.array(spriteAnimationFrameSchema).min(1),
});

/** Этап 7.2: версионируемый JSON-формат спрайт-атласа (PNG + JSON). */
export const spriteAtlasSchema = z
  .object({
    schemaVersion: z.literal(1),
    name: identifierSchema,
    image: z.string().min(1).max(512).optional(),
    imageWidth: z.number().int().min(1).max(8192),
    imageHeight: z.number().int().min(1).max(8192),
    frames: z.array(spriteAtlasFrameSchema).min(1),
    animations: z.record(identifierSchema, spriteAnimationSchema),
  })
  .superRefine((atlas, ctx) => {
    const issues: string[] = [];
    assertUniqueIds(
      atlas.frames.map((frame) => frame.id),
      "frame id",
      issues,
      "frames",
    );
    const frameIds = new Set(atlas.frames.map((frame) => frame.id));
    atlas.frames.forEach((frame, index) => {
      if (frame.x + frame.width > atlas.imageWidth || frame.y + frame.height > atlas.imageHeight) {
        issues.push(`frames[${index}]: frame '${frame.id}' exceeds atlas image bounds`);
      }
    });
    const animationNames = Object.keys(atlas.animations);
    if (animationNames.length === 0) issues.push("animations: at least one animation is required");
    for (const [animationName, animation] of Object.entries(atlas.animations)) {
      animation.frames.forEach((entry, index) => {
        if (!frameIds.has(entry.frame)) {
          issues.push(
            `animations.${animationName}.frames[${index}]: frame '${entry.frame}' is not declared in frames[]`,
          );
        }
      });
    }
    for (const issue of issues) {
      const [issuePath, ...rest] = issue.split(": ");
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: issuePath ? issuePath.split(".") : [],
        message: rest.join(": ") || issue,
      });
    }
  });

/** Этап 7.3: запись уровня в паке (метаданные + ссылка на JSON-ассет уровня). */
export const remakeLevelSchema = z.object({
  id: identifierSchema,
  sceneId: identifierSchema.optional(),
  title: z.string().min(1).optional(),
  /** Размер уровня в пикселях. */
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  /** JSON-ассет уровня (формат levelSchema: тайлы, слои, коллизии, палитровые циклы). */
  asset: assetPathSchema,
});

/** Этап 7.3: параметры прокрутки слоя уровня. */
export const levelScrollSchema = z.object({
  /** Множитель позиции камеры по X/Y (параллакс: 0 — слой неподвижен, 1 — мир). */
  factorX: z.number().min(-16).max(16).default(1),
  factorY: z.number().min(-16).max(16).default(1),
  /** Автоматическая прокрутка в пикселях в секунду. */
  autoX: z.number().min(-4096).max(4096).default(0),
  autoY: z.number().min(-4096).max(4096).default(0),
  /** Зацикливать слой по X/Y (бесконечный тайлмап). */
  wrapX: z.boolean().default(true),
  wrapY: z.boolean().default(false),
});

/** Этап 7.3: тайловый слой уровня (plane A/B, фон/передний план/HUD). */
export const levelLayerSchema = z.object({
  id: identifierSchema,
  role: z.enum(["background", "foreground", "hud"]).default("background"),
  width: z.number().int().min(1).max(512),
  height: z.number().int().min(1).max(512),
  /** 16-битные слова tilemap (BE-порядок полей Genesis VDP: tile/palette/flips/priority). */
  words: z.array(z.number().int().min(0).max(0xffff)),
  offsetX: z.number().int().default(0),
  offsetY: z.number().int().default(0),
  tileBase: z.number().int().min(0).max(0x7ff).optional(),
  /** Этап 16.3: пиксельный сдвиг слоя (остаток VDP scroll, -64..64 px). */
  pixelOffsetX: z.number().int().min(-64).max(64).optional(),
  pixelOffsetY: z.number().int().min(-64).max(64).optional(),
  transparentColor0: z.boolean().default(false),
  /** Не рисовать ячейки с word == 0 (удобно для HUD/оверлеев). */
  skipZeroCells: z.boolean().default(false),
  scroll: levelScrollSchema.default({}),
});

/** Этап 7.3: карта коллизий уровня (сетка ячеек). */
export const levelCollisionSchema = z.object({
  width: z.number().int().min(1).max(512),
  height: z.number().int().min(1).max(512),
  tileWidth: z.number().int().min(1).max(64).default(8),
  tileHeight: z.number().int().min(1).max(64).default(8),
  /** Построчно (row-major): true — ячейка непроходима. */
  solid: z.array(z.boolean()),
});

/** Этап 7.3: палитровый цикл (вращение цветов линии CRAM с шагом speedMs). */
export const paletteCycleSchema = z.object({
  paletteLine: z.number().int().min(0).max(3),
  start: z.number().int().min(1).max(15),
  end: z.number().int().min(1).max(15),
  speedMs: z.number().positive().max(60000).default(100),
  reverse: z.boolean().default(false),
});

const base64Schema = z
  .string()
  .min(1)
  .max(4_000_000)
  .regex(/^[A-Za-z0-9+/]*={0,2}$/, "expected base64 data");

/** Этап 7.3: версионируемый JSON-формат тайлового уровня (PNG-превью опционально рядом). */
export const levelSchema = z
  .object({
    schemaVersion: z.literal(1),
    id: identifierSchema,
    title: z.string().min(1).optional(),
    widthTiles: z.number().int().min(1).max(512),
    heightTiles: z.number().int().min(1).max(512),
    tileWidth: z.number().int().min(1).max(64).default(8),
    tileHeight: z.number().int().min(1).max(64).default(8),
    tileCount: z.number().int().positive().max(4096),
    /** 4bpp тайлы Genesis (32 байта/тайл) в base64. */
    tilesBase64: base64Schema,
    /** Палитровые линии уровня (hex-цвета, до 4 линий по 16 цветов). */
    paletteLines: z.array(z.array(hexColorSchema).min(1).max(16)).min(1).max(4),
    layers: z.array(levelLayerSchema).min(1).max(32),
    collision: levelCollisionSchema.optional(),
    paletteCycles: z.array(paletteCycleSchema).default([]),
    spawn: z
      .object({
        x: z.number().int(),
        y: z.number().int(),
      })
      .optional(),
  })
  .superRefine((level, ctx) => {
    const issues: string[] = [];
    assertUniqueIds(
      level.layers.map((layer) => layer.id),
      "layer id",
      issues,
      "layers",
    );
    level.layers.forEach((layer, index) => {
      if (layer.words.length !== layer.width * layer.height) {
        issues.push(
          `layers[${index}]: words length ${layer.words.length} does not match width*height (${layer.width * layer.height})`,
        );
      }
    });
    if (level.collision) {
      const expected = level.collision.width * level.collision.height;
      if (level.collision.solid.length !== expected) {
        issues.push(
          `collision: solid length ${level.collision.solid.length} does not match width*height (${expected})`,
        );
      }
    }
    level.paletteCycles.forEach((cycle, index) => {
      if (cycle.paletteLine >= level.paletteLines.length) {
        issues.push(
          `paletteCycles[${index}].paletteLine: palette line ${cycle.paletteLine} is not declared in paletteLines[]`,
        );
      }
      if (cycle.start > cycle.end) {
        issues.push(`paletteCycles[${index}]: start ${cycle.start} must be <= end ${cycle.end}`);
      }
      const line = level.paletteLines[cycle.paletteLine];
      if (line && cycle.end >= line.length) {
        issues.push(
          `paletteCycles[${index}]: end ${cycle.end} exceeds palette line length ${line.length}`,
        );
      }
    });
    for (const issue of issues) {
      const [issuePath, ...rest] = issue.split(": ");
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: issuePath ? issuePath.split(".") : [],
        message: rest.join(": ") || issue,
      });
    }
  });

export const remakeAudioTrackSchema = z.object({
  id: identifierSchema,
  title: z.string().min(1).optional(),
  asset: assetPathSchema,
  format: z.enum(["midi", "wav", "soundbank"]),
  durationSeconds: z.number().nonnegative().optional(),
  loop: z.boolean().optional(),
});

export const remakeAudioEventSchema = z.object({
  id: identifierSchema,
  asset: assetPathSchema,
  format: z.string().min(1).optional(),
});

export const remakeAudioCueIdSchema = identifierSchema;

export const remakeAudioCuesSchema = z
  .object({
    start: identifierSchema.optional(),
    shot: identifierSchema.optional(),
    hit: identifierSchema.optional(),
    enemyDown: identifierSchema.optional(),
    victory: identifierSchema.optional(),
    defeat: identifierSchema.optional(),
  })
  .strict();
export type RemakeAudioCues = z.output<typeof remakeAudioCuesSchema>;

export const remakeAudioSchema = z.object({
  tracks: z.array(remakeAudioTrackSchema).default([]),
  sfx: z.array(remakeAudioEventSchema).default([]),
  patches: z.array(remakeAudioEventSchema).default([]),
  /** Этап 7.4: JSON SoundBank (патчи, ноты, SFX, PCM) для браузерного синтезатора. */
  soundBank: assetPathSchema.optional(),
  /** Этап 16.4: привязка SFX-событий игрового рантайма к sfx[] из sound-map. */
  cues: remakeAudioCuesSchema.optional(),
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

/** Этап 7.5: функция исполняемой модели логики (извлечённый код функции в hex, не ROM целиком). */
export const remakeLogicProgramFunctionSchema = z.object({
  key: identifierSchema,
  name: z.string().min(1),
  address: z.string().min(1),
  endAddress: z.string().min(1),
  instructionCount: z.number().int().nonnegative(),
  /** Байты инструкций в hex (порядок big-endian, как в ROM), только для окна функции. */
  codeHex: z.string().regex(/^([0-9a-fA-F]{2})*$/, "expected even-length hex bytes"),
});

export const remakeLogicProgramSchema = z
  .object({
    schemaVersion: z.literal(1),
    game: identifierSchema,
    functions: z.array(remakeLogicProgramFunctionSchema).min(1),
    /** Цели прямых JSR/BSR/JMP вне проанализированных окон (неразрешённые). */
    unresolvedTargets: z.array(z.string()).default([]),
    warnings: z.array(z.string()).default([]),
  })
  .superRefine((program, ctx) => {
    const issues: string[] = [];
    assertUniqueIds(
      program.functions.map((fn) => fn.key),
      "function key",
      issues,
      "functions",
    );
    const seenAddresses = new Map<number, string>();
    program.functions.forEach((fn, index) => {
      const start = Number.parseInt(fn.address, 16);
      const end = Number.parseInt(fn.endAddress, 16);
      if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) {
        issues.push(`functions[${index}]: invalid address range ${fn.address}..${fn.endAddress}`);
        return;
      }
      const codeBytes = fn.codeHex.length / 2;
      if (codeBytes <= 0) issues.push(`functions[${index}]: codeHex must not be empty`);
      if (codeBytes > 0 && codeBytes !== end - start) {
        issues.push(
          `functions[${index}]: codeHex has ${codeBytes} byte(s), expected ${end - start} for ${fn.address}..${fn.endAddress}`,
        );
      }
      if (start % 2 !== 0) issues.push(`functions[${index}]: function address must be even`);
      const previous = seenAddresses.get(start);
      if (previous) {
        issues.push(`functions[${index}]: overlaps function '${previous}' at ${fn.address}`);
      } else {
        seenAddresses.set(start, fn.key);
      }
    });
    for (const issue of issues) {
      const [issuePath, ...rest] = issue.split(": ");
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: issuePath ? issuePath.split(".") : [],
        message: rest.join(": ") || issue,
      });
    }
  });

export const remakeLogicSchema = z.object({
  functions: z.array(remakeLogicFunctionSchema).default([]),
  callGraph: remakeCallGraphSchema.optional(),
  /** Этап 7.5: JSON-ассет исполняемой модели логики (окна кода функций + ключи). */
  program: assetPathSchema.optional(),
  /** Этап 7.5: JSON-ассет данных игры (сущности, таблицы, начальное состояние, константы). */
  gameplay: assetPathSchema.optional(),
});

const remakePackBaseSchema = z.object({
  schemaVersion: z.literal(REMAKE_PACK_SCHEMA_VERSION),
  game: identifierSchema,
  title: z.string().min(1).optional(),
  viewport: remakeViewportSchema.default({ ...DEFAULT_REMAKE_VIEWPORT }),
  palettes: z.array(remakePaletteSchema).default([]),
  /** Этап 16.2: шрифты игры (глифы в JSON-ассетах). */
  fonts: z.array(remakeFontSchema).max(16).optional(),
  /** Этап 16.2: редактируемая таблица строк (ID + исходный адрес + текст). */
  texts: z.array(remakeTextSchema).max(TEXTS_MAX_STRINGS).optional(),
  tilesets: z.array(remakeTilesetSchema).default([]),
  sprites: z.array(remakeSpriteSchema).default([]),
  scenes: z.array(remakeSceneSchema).default([]),
  /** Этап 16.1: поток экранов пака (sceneId-переходы по accept/back). */
  screenFlow: remakeScreenFlowSchema.optional(),
  levels: z.array(remakeLevelSchema).default([]),
  audio: remakeAudioSchema.default({}),
  logic: remakeLogicSchema.default({}),
  /** Этап 17.1: JSON-ассет data-driven игровой модели (карта/сетка, юниты/здания, экономика, миссии, цели, спавны, сцены). */
  gameModel: assetPathSchema.optional(),
  /** Этап 8.6: разметка хуков SDK v0 (Base Pack + Project hooks), компилируемая на сборке. */
  mods: remakeModsSchema.optional(),
  /** Этап 13.2: действующие привязки представления/звука (из markups/project bindings). */
  bindings: z.array(remakeBindingSchema).optional(),
  /** Этап 13.3: действующие замены функций (из слоя Project overrides). */
  overrides: z.array(remakeOverrideSchema).optional(),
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
  if (pack.fonts) {
    assertUniqueIds(pack.fonts.map((font) => font.id), "font id", issues, "fonts");
    pack.fonts.forEach((font, index) => {
      if (font.firstChar + font.glyphCount > 0x10000) {
        issues.push(`fonts[${index}].glyphCount: firstChar + glyphCount exceeds Unicode BMP range`);
      }
    });
  }
  if (pack.texts) {
    assertUniqueIds(pack.texts.map((text) => text.id), "text id", issues, "texts");
  }
  assertUniqueIds(pack.scenes.map((scene) => scene.id), "scene id", issues, "scenes");
  assertUniqueIds(pack.tilesets.map((tileset) => tileset.id), "tileset id", issues, "tilesets");
  assertUniqueIds(pack.sprites.map((sprite) => sprite.id), "sprite id", issues, "sprites");
  assertUniqueIds(pack.levels.map((level) => level.id), "level id", issues, "levels");
  assertUniqueIds(pack.audio.tracks.map((track) => track.id), "audio track id", issues, "audio.tracks");
  assertUniqueIds(pack.audio.sfx.map((event) => event.id), "audio sfx id", issues, "audio.sfx");
  assertUniqueIds(pack.audio.patches.map((event) => event.id), "audio patch id", issues, "audio.patches");

  const assetPaths = new Set(pack.assets.map((asset) => asset.path));
  const fontIds = new Set((pack.fonts ?? []).map((font) => font.id));
  const textIds = new Set((pack.texts ?? []).map((text) => text.id));
  const paletteIds = new Set(pack.palettes.map((palette) => palette.id));
  const trackIds = new Set(pack.audio.tracks.map((track) => track.id));
  const sfxIds = new Set(pack.audio.sfx.map((event) => event.id));
  const sceneIds = new Set(pack.scenes.map((scene) => scene.id));
  const spriteIds = new Set(pack.sprites.map((sprite) => sprite.id));
  const spriteById = new Map(pack.sprites.map((sprite) => [sprite.id, sprite]));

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
  const levelIds = new Set(pack.levels.map((level) => level.id));
  pack.scenes.forEach((scene, index) => {
    if (scene.kind === "native") {
      if (scene.native && !isSafeRemakeAssetPath(scene.native.artifact)) {
        issues.push(`scenes[${index}].native.artifact: unsafe path '${scene.native.artifact}'`);
      }
    } else if (!scene.background && !scene.levelId) {
      issues.push(`scenes[${index}]: either background or levelId is required`);
    }
    if (scene.background) requireAsset(scene.background.asset, `scenes[${index}].background.asset`);
    if (scene.levelId !== undefined && !levelIds.has(scene.levelId)) {
      issues.push(`scenes[${index}].levelId: level '${scene.levelId}' is not declared in levels[]`);
    }
    requirePalette(scene.paletteId, `scenes[${index}].paletteId`);
    if (scene.music !== undefined && !trackIds.has(scene.music)) {
      issues.push(`scenes[${index}].music: audio track '${scene.music}' is not declared in audio.tracks[]`);
    }
    if (scene.texts) {
      scene.texts.forEach((overlay, overlayIndex) => {
        if (!textIds.has(overlay.textId)) {
          issues.push(
            `scenes[${index}].texts[${overlayIndex}].textId: text '${overlay.textId}' is not declared in texts[]`,
          );
        }
        if (overlay.fontId !== undefined) {
          if (!fontIds.has(overlay.fontId)) {
            issues.push(
              `scenes[${index}].texts[${overlayIndex}].fontId: font '${overlay.fontId}' is not declared in fonts[]`,
            );
          }
        } else if ((pack.fonts ?? []).length === 0) {
          issues.push(
            `scenes[${index}].texts[${overlayIndex}].fontId: scene texts require a font in fonts[]`,
          );
        }
      });
    }
    if (scene.options) {
      assertUniqueIds(
        scene.options.map((option) => option.id),
        "option id",
        issues,
        `scenes[${index}].options`,
      );
    }
    scene.sprites.forEach((sceneSprite, spriteIndex) => {
      const sprite = spriteById.get(sceneSprite.spriteId);
      if (!sprite) {
        issues.push(
          `scenes[${index}].sprites[${spriteIndex}].spriteId: sprite '${sceneSprite.spriteId}' is not declared in sprites[]`,
        );
        return;
      }
      if (
        sceneSprite.animation !== undefined &&
        !sprite.animations.includes(sceneSprite.animation)
      ) {
        issues.push(
          `scenes[${index}].sprites[${spriteIndex}].animation: animation '${sceneSprite.animation}' is not declared in sprite '${sceneSprite.spriteId}'`,
        );
      }
    });
  });
  if (pack.screenFlow) {
    const sceneById = new Map(pack.scenes.map((scene) => [scene.id, scene]));
    const flowSceneIds = new Set(pack.screenFlow.steps.map((step) => step.sceneId));
    const flowPhases = new Set<string>();
    assertUniqueIds(
      pack.screenFlow.steps.map((step) => step.sceneId),
      "screenFlow sceneId",
      issues,
      "screenFlow.steps",
    );
    if (!flowSceneIds.has(pack.screenFlow.start)) {
      issues.push(`screenFlow.start: scene '${pack.screenFlow.start}' is not a step of screenFlow`);
    }
    pack.screenFlow.steps.forEach((step, index) => {
      const label = `screenFlow.steps[${index}]`;
      if (flowPhases.has(step.phase)) {
        issues.push(`${label}.phase: duplicate phase '${step.phase}'`);
      }
      flowPhases.add(step.phase);
      const scene = sceneById.get(step.sceneId);
      if (!scene) {
        issues.push(`${label}.sceneId: scene '${step.sceneId}' is not declared in scenes[]`);
      } else if (scene.kind !== step.phase) {
        issues.push(
          `${label}.sceneId: scene '${step.sceneId}' has kind '${scene.kind}', expected '${step.phase}'`,
        );
      }
      if (step.accept !== undefined && !flowSceneIds.has(step.accept)) {
        issues.push(`${label}.accept: scene '${step.accept}' is not a step of screenFlow`);
      }
      if (step.back !== undefined && !flowSceneIds.has(step.back)) {
        issues.push(`${label}.back: scene '${step.back}' is not a step of screenFlow`);
      }
    });
    const startStep = pack.screenFlow.steps.find((step) => step.sceneId === pack.screenFlow!.start);
    if (startStep && startStep.phase !== "title") {
      issues.push(`screenFlow.start: flow must start at a 'title' scene, got '${startStep.phase}'`);
    }
  }
  (pack.fonts ?? []).forEach((font, index) => {
    requireAsset(font.asset, `fonts[${index}].asset`);
  });
  pack.tilesets.forEach((tileset, index) => {
    requireAsset(tileset.asset, `tilesets[${index}].asset`);
    requirePalette(tileset.paletteId, `tilesets[${index}].paletteId`);
  });
  pack.sprites.forEach((sprite, index) => {
    requireAsset(sprite.asset, `sprites[${index}].asset`);
    requireAsset(sprite.metadata, `sprites[${index}].metadata`);
    requirePalette(sprite.paletteId, `sprites[${index}].paletteId`);
  });
  pack.levels.forEach((level, index) => {
    requireAsset(level.asset, `levels[${index}].asset`);
    if (level.sceneId !== undefined) {
      const scene = pack.scenes.find((candidate) => candidate.id === level.sceneId);
      if (!scene) {
        issues.push(`levels[${index}].sceneId: scene '${level.sceneId}' is not declared in scenes[]`);
      } else if (scene.levelId !== level.id) {
        issues.push(`levels[${index}].sceneId: scene '${level.sceneId}' does not reference level '${level.id}'`);
      }
    }
  });
  pack.audio.tracks.forEach((track, index) => requireAsset(track.asset, `audio.tracks[${index}].asset`));
  pack.audio.sfx.forEach((event, index) => requireAsset(event.asset, `audio.sfx[${index}].asset`));
  pack.audio.patches.forEach((event, index) => requireAsset(event.asset, `audio.patches[${index}].asset`));
  requireAsset(pack.audio.soundBank, "audio.soundBank");
  if (pack.audio.cues) {
    for (const [cue, sfxId] of Object.entries(pack.audio.cues)) {
      if (sfxId !== undefined && !sfxIds.has(sfxId)) {
        issues.push(`audio.cues.${cue}: sfx '${sfxId}' is not declared in audio.sfx[]`);
      }
    }
  }
  pack.logic.functions.forEach((fn, index) => requireAsset(fn.asset, `logic.functions[${index}].asset`));
  requireAsset(pack.logic.program, "logic.program");
  requireAsset(pack.logic.gameplay, "logic.gameplay");
  requireAsset(pack.gameModel, "gameModel");

  // Этап 13.3: overrides проверяются по ассетам и функциям пакета.
  if (pack.overrides) {
    assertUniqueIds(pack.overrides.map((entry) => entry.id), "override id", issues, "overrides");
    const overrideTargets = new Set<string>();
    pack.overrides.forEach((entry, index) => {
      const label = `overrides[${index}]`;
      requireAsset(entry.asset, `${label}.asset`);
      const matches = pack.logic.functions.filter(
        (fn) => matchFunctionTarget(fn, entry.targetId) || matchFunctionTarget(fn, entry.name),
      );
      if (matches.length === 0) {
        issues.push(
          `${label}.targetId: function '${entry.targetId}' is not declared in logic.functions[]`,
        );
      } else if (!matches.some((fn) => matchFunctionTarget(fn, entry.address))) {
        issues.push(`${label}.address: address '${entry.address}' does not match function '${entry.targetId}'`);
      }
      const key = `${entry.name.toLowerCase()}|${entry.address.toLowerCase()}`;
      if (overrideTargets.has(key)) {
        issues.push(`${label}.targetId: duplicate override for function '${entry.name}' at ${entry.address}`);
      }
      overrideTargets.add(key);
    });
  }

  if (pack.mods) {
    assertUniqueIds(pack.mods.hooks.map((hook) => hook.id), "mod hook id", issues, "mods.hooks");
    pack.mods.hooks.forEach((hook, index) => {
      requireAsset(hook.asset, `mods.hooks[${index}].asset`);
    });
  }

  // Этап 13.2: действующие bindings проверяются по ресурсам пака (границы ссылок явные).
  if (pack.bindings) {
    assertUniqueIds(pack.bindings.map((binding) => binding.id), "binding id", issues, "bindings");
    const prefixValue = (id: string): { prefix: string; value: string } => {
      const separator = id.indexOf(":");
      return { prefix: id.slice(0, separator), value: id.slice(separator + 1) };
    };
    pack.bindings.forEach((binding, index) => {
      const target = prefixValue(binding.targetId);
      const source = prefixValue(binding.sourceId);
      const label = `bindings[${index}]`;
      switch (binding.kind) {
        case "entity":
          if (target.prefix !== "entity") {
            issues.push(`${label}.targetId: entity binding requires targetId 'entity:<type|id>'`);
          }
          if (source.prefix !== "sprite" || !spriteIds.has(source.value)) {
            issues.push(`${label}.sourceId: sprite '${source.value}' is not declared in sprites[]`);
          }
          break;
        case "sprite":
          if (target.prefix !== "sprite" || !spriteIds.has(target.value)) {
            issues.push(`${label}.targetId: sprite '${target.value}' is not declared in sprites[]`);
          }
          if (source.prefix !== "sprite" || !spriteIds.has(source.value)) {
            issues.push(`${label}.sourceId: sprite '${source.value}' is not declared in sprites[]`);
          }
          break;
        case "scene":
          if (target.prefix !== "scene" || !sceneIds.has(target.value)) {
            issues.push(`${label}.targetId: scene '${target.value}' is not declared in scenes[]`);
          }
          if (source.prefix !== "scene" || !sceneIds.has(source.value)) {
            issues.push(`${label}.sourceId: scene '${source.value}' is not declared in scenes[]`);
          }
          break;
        case "palette":
          if (target.prefix !== "palette" || (target.value !== "vdp" && !paletteIds.has(target.value))) {
            issues.push(`${label}.targetId: palette '${target.value}' is neither 'vdp' nor declared in palettes[]`);
          }
          if (source.prefix !== "palette" || !paletteIds.has(source.value)) {
            issues.push(`${label}.sourceId: palette '${source.value}' is not declared in palettes[]`);
          }
          break;
        case "sound":
          if (
            target.prefix === "track" &&
            source.prefix === "track" &&
            trackIds.has(target.value) &&
            trackIds.has(source.value)
          ) {
            break;
          }
          if (
            target.prefix === "sfx" &&
            source.prefix === "sfx" &&
            sfxIds.has(target.value) &&
            sfxIds.has(source.value)
          ) {
            break;
          }
          issues.push(
            `${label}: sound binding requires 'track:<id>' → 'track:<id>' or 'sfx:<id>' → 'sfx:<id>' declared in audio`,
          );
          break;
      }
    });
  }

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
export type RemakeFont = z.infer<typeof remakeFontSchema>;
export type RemakeText = z.infer<typeof remakeTextSchema>;
export type RemakeSceneText = z.infer<typeof remakeSceneTextSchema>;
export type RemakeViewport = z.infer<typeof remakeViewportSchema>;
export type RemakeScene = z.infer<typeof remakeSceneSchema>;
export type RemakeScreenOption = z.infer<typeof remakeScreenOptionSchema>;
export type RemakeScreenCapture = z.infer<typeof remakeScreenCaptureSchema>;
export type RemakeScreenFlowStep = z.infer<typeof remakeScreenFlowStepSchema>;
export type RemakeScreenFlow = z.infer<typeof remakeScreenFlowSchema>;
export type RemakeNativeScene = z.infer<typeof remakeNativeSceneSchema>;
export type RemakeTileset = z.infer<typeof remakeTilesetSchema>;
export type RemakeSprite = z.infer<typeof remakeSpriteSchema>;
export type RemakeSceneSprite = z.infer<typeof remakeSceneSpriteSchema>;
export type SpriteHitbox = z.infer<typeof spriteHitboxSchema>;
export type SpriteAtlasFrame = z.infer<typeof spriteAtlasFrameSchema>;
export type SpriteAnimationFrame = z.infer<typeof spriteAnimationFrameSchema>;
export type SpriteAnimation = z.infer<typeof spriteAnimationSchema>;
export type SpriteAtlas = z.infer<typeof spriteAtlasSchema>;
export type RemakeLevel = z.infer<typeof remakeLevelSchema>;
export type LevelScroll = z.infer<typeof levelScrollSchema>;
export type LevelLayer = z.infer<typeof levelLayerSchema>;
export type LevelCollision = z.infer<typeof levelCollisionSchema>;
export type PaletteCycle = z.infer<typeof paletteCycleSchema>;
export type LevelAsset = z.output<typeof levelSchema>;
export type RemakeAudioTrack = z.infer<typeof remakeAudioTrackSchema>;
export type RemakeAudio = z.infer<typeof remakeAudioSchema>;
export type RemakeLogicFunction = z.infer<typeof remakeLogicFunctionSchema>;
export type RemakeCallGraph = z.infer<typeof remakeCallGraphSchema>;
export type RemakeLogicProgramFunction = z.infer<typeof remakeLogicProgramFunctionSchema>;
export type RemakeLogicProgram = z.output<typeof remakeLogicProgramSchema>;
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

export type SpriteAtlasValidationResult =
  | { success: true; atlas: SpriteAtlas }
  | { success: false; errors: string[] };

/** Валидирует JSON-документ спрайт-атласа (формат Этапа 7.2). */
export function validateSpriteAtlas(input: unknown): SpriteAtlasValidationResult {
  const result = spriteAtlasSchema.safeParse(input);
  if (result.success) {
    return { success: true, atlas: result.data as unknown as SpriteAtlas };
  }
  return { success: false, errors: formatZodIssues(result.error) };
}

export function parseSpriteAtlas(input: unknown): SpriteAtlas {
  const result = spriteAtlasSchema.safeParse(input);
  if (!result.success) throw new RemakePackValidationError(formatZodIssues(result.error));
  return result.data as unknown as SpriteAtlas;
}

export function parseSpriteAtlasJson(text: string): SpriteAtlas {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new RemakePackValidationError([
      `JSON parse error: ${error instanceof Error ? error.message : String(error)}`,
    ]);
  }
  return parseSpriteAtlas(parsed);
}

export type LevelValidationResult =
  | { success: true; level: LevelAsset }
  | { success: false; errors: string[] };

/** Валидирует JSON-документ уровня (формат Этапа 7.3). */
export function validateLevel(input: unknown): LevelValidationResult {
  const result = levelSchema.safeParse(input);
  if (result.success) {
    return { success: true, level: result.data as unknown as LevelAsset };
  }
  return { success: false, errors: formatZodIssues(result.error) };
}

export function parseLevel(input: unknown): LevelAsset {
  const result = levelSchema.safeParse(input);
  if (!result.success) throw new RemakePackValidationError(formatZodIssues(result.error));
  return result.data as unknown as LevelAsset;
}

export function parseLevelJson(text: string): LevelAsset {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new RemakePackValidationError([
      `JSON parse error: ${error instanceof Error ? error.message : String(error)}`,
    ]);
  }
  return parseLevel(parsed);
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

export type LogicProgramValidationResult =
  | { success: true; program: RemakeLogicProgram }
  | { success: false; errors: string[] };

/** Валидирует JSON-документ исполняемой программы логики (Этап 7.5). */
export function validateLogicProgram(input: unknown): LogicProgramValidationResult {
  const result = remakeLogicProgramSchema.safeParse(input);
  if (result.success) {
    return { success: true, program: result.data as unknown as RemakeLogicProgram };
  }
  return { success: false, errors: formatZodIssues(result.error) };
}

export function parseLogicProgram(input: unknown): RemakeLogicProgram {
  const result = remakeLogicProgramSchema.safeParse(input);
  if (!result.success) throw new RemakePackValidationError(formatZodIssues(result.error));
  return result.data as unknown as RemakeLogicProgram;
}

export function parseLogicProgramJson(text: string): RemakeLogicProgram {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new RemakePackValidationError([
      `JSON parse error: ${error instanceof Error ? error.message : String(error)}`,
    ]);
  }
  return parseLogicProgram(parsed);
}
