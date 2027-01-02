// Этап 17.2: извлечение data-driven игровой модели из таблиц/файлов ROM
// (`remake.gameModel`): конфиг извлечения и отчёт с evidence/confidence.
// Модуль браузерно-безопасен (только zod).

import { z } from "zod";
import {
  gameModelFactionSchema,
  gameModelSceneCooperationSchema,
  gameModelTerrainSchema,
  gameModelZoneSchema,
} from "./game-model.js";

export const GAME_MODEL_EXTRACTION_FORMAT = "game-model-extraction" as const;
export const GAME_MODEL_EXTRACTION_SCHEMA_VERSION = 1 as const;

const identifierSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "must contain only letters, digits, '.', '_' or '-'");

const hexAddressSchema = z.string().regex(/^0x[0-9a-fA-F]{1,8}$/, "expected hex address like 0x000200");
const hexColorSchema = z.string().regex(/^#[0-9a-fA-F]{6}$/, "expected #RRGGBB color");
const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/);

const evidenceKindSchema = z.enum([
  "rom-bytes",
  "data-map",
  "trace",
  "file-directory",
  "config",
  "text-scan",
]);

export const gameModelExtractionEvidenceSchema = z
  .object({
    kind: evidenceKindSchema,
    ref: z.string().min(1).max(512),
    detail: z.string().min(1).max(512).optional(),
  })
  .strict();
export type GameModelExtractionEvidence = z.output<typeof gameModelExtractionEvidenceSchema>;

export const gameModelExtractionConfidenceSchema = z.enum(["high", "medium", "low"]);
export type GameModelExtractionConfidence = z.output<typeof gameModelExtractionConfidenceSchema>;

const inputButtonSchema = z.enum(["a", "b", "c", "start", "up", "down", "left", "right"]);

const inputEventSchema = z
  .object({
    frame: z.number().int().min(0).max(60_000),
    buttons: z.array(inputButtonSchema).max(8),
  })
  .strict();

const scenarioConfigSchema = z
  .object({
    id: identifierSchema,
    frames: z.number().int().min(1).max(60_000),
    region: z.enum(["ntsc", "pal"]).default("ntsc"),
    maxSteps: z.number().int().min(1).max(500_000_000).optional(),
    maxMemoryRecords: z.number().int().min(1).max(2_000_000).default(500_000),
    events: z.array(inputEventSchema).max(256).default([]),
  })
  .strict()
  .superRefine((scenario, ctx) => {
    let previous = -1;
    scenario.events.forEach((event, index) => {
      if (event.frame >= scenario.frames) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["events", index, "frame"],
          message: `event frame ${event.frame} must be less than frames (${scenario.frames})`,
        });
      }
      if (event.frame <= previous) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["events", index, "frame"],
          message: "event frames must be strictly increasing",
        });
      }
      previous = event.frame;
    });
  });
export type GameModelExtractionScenarioConfig = z.output<typeof scenarioConfigSchema>;

const dataMapFuzzConfigSchema = z
  .object({
    iterations: z.number().int().min(1).max(32).optional(),
    frames: z.number().int().min(1).max(120).optional(),
    seed: z.number().int().min(0).max(0xffffffff).optional(),
    maxStepsPerRun: z.number().int().min(1).max(5_000_000).optional(),
    region: z.enum(["ntsc", "pal"]).optional(),
    maxMemoryRecords: z.number().int().min(1).max(200_000).optional(),
  })
  .strict();

const dataMapOptionsSchema = z
  .object({
    maxTables: z.number().int().min(1).max(1024).optional(),
    maxTexts: z.number().int().min(1).max(2048).optional(),
    maxRules: z.number().int().min(1).max(2048).optional(),
    minTextLength: z.number().int().min(1).max(64).optional(),
    maxTableSpanBytes: z.number().int().min(1).max(65_536).optional(),
    maxStaticTableElements: z.number().int().min(1).max(4096).optional(),
    fuzz: z.union([z.boolean(), dataMapFuzzConfigSchema]).optional(),
  })
  .strict()
  .superRefine((options, ctx) => {
    if (options.fuzz === undefined || typeof options.fuzz === "boolean") return;
    const iterations = options.fuzz.iterations ?? 2;
    const steps = options.fuzz.maxStepsPerRun ?? 120_000;
    const records = options.fuzz.maxMemoryRecords ?? 20_000;
    if (iterations * steps > 100_000_000) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["fuzz"],
        message: "total data-map fuzz step budget exceeds 100000000",
      });
    }
    if (iterations * records > 2_000_000) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["fuzz"],
        message: "total data-map fuzz memory budget exceeds 2000000",
      });
    }
  });

const filesConfigSchema = z
  .object({
    directoryAddress: hexAddressSchema,
    endAddress: hexAddressSchema.optional(),
    maxEntries: z.number().int().min(1).max(2048).default(256),
    fileEnds: z.record(z.string().min(1).max(128), hexAddressSchema).optional(),
  })
  .strict()
  .superRefine((files, ctx) => {
    if (files.fileEnds !== undefined && Object.keys(files.fileEnds).length > 512) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["fileEnds"],
        message: "fileEnds declares more than 512 entries",
      });
    }
  });

const fieldNameSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z][A-Za-z0-9_]*$/, "column name must be an identifier");

const tableConfigSchema = z
  .object({
    id: identifierSchema,
    file: z.string().min(1).max(128),
    section: z.string().min(1).max(64),
    mode: z.enum(["columns", "key-value"]).default("columns"),
    role: z.enum(["construct", "combat", "ranking", "houses", "aux"]).default("aux"),
    columns: z.record(fieldNameSchema, z.number().int().min(0).max(63)).optional(),
  })
  .strict()
  .superRefine((table, ctx) => {
    if (table.mode === "columns") {
      const columns = table.columns ?? {};
      if (Object.keys(columns).length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["columns"],
          message: "columns mode requires a non-empty columns map",
        });
      }
    }
  });

function boundedNumberRecord(
  valueSchema: z.ZodTypeAny,
  label: string,
  maxKeys = 64,
): z.ZodType<Record<string, number>> {
  return z.record(identifierSchema, valueSchema).superRefine((record, ctx) => {
    if (Object.keys(record).length > maxKeys) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `${label} declares more than ${maxKeys} entries`,
      });
    }
  }) as z.ZodType<Record<string, number>>;
}

const entityOverrideSchema = z
  .object({
    id: identifierSchema.optional(),
    name: z.string().min(1).max(120).optional(),
    kind: z.enum(["unit", "building"]).optional(),
    sprite: identifierSchema.optional(),
    animation: identifierSchema.optional(),
    faction: gameModelFactionSchema.optional(),
    movement: z.enum(["ground", "air", "static"]).optional(),
    width: z.number().int().min(1).max(1024).optional(),
    height: z.number().int().min(1).max(1024).optional(),
    footprint: z
      .object({
        width: z.number().int().min(1).max(32),
        height: z.number().int().min(1).max(32),
      })
      .strict()
      .optional(),
    costResource: identifierSchema.optional(),
    buildTimeMsPerTick: z.number().finite().min(0).max(100_000).optional(),
    tags: z.array(identifierSchema).max(16).optional(),
    requires: z.array(identifierSchema).max(32).optional(),
    produces: z.array(identifierSchema).max(32).optional(),
    storage: boundedNumberRecord(
      z.number().int().min(0).max(1_000_000_000),
      "storage",
    ).optional(),
    incomePerSecond: boundedNumberRecord(
      z.number().finite().min(0).max(1_000_000),
      "incomePerSecond",
    ).optional(),
  })
  .strict();

const entitiesConfigSchema = z
  .object({
    defaultFaction: gameModelFactionSchema.default("player"),
    defaultKind: z.enum(["unit", "building"]).default("unit"),
    costResource: identifierSchema.default("credits"),
    buildTimeMsPerTick: z.number().finite().min(0).max(100_000).default(1000),
    speedScale: z.number().finite().min(0).max(100_000).default(1),
    overrides: z.record(z.string().min(1).max(128), entityOverrideSchema).default({}),
    ignoreRows: z.array(z.string().min(1).max(128)).max(512).default([]),
  })
  .strict();

const resourceConfigSchema = z
  .object({
    name: z.string().min(1).max(120).optional(),
    initial: z.number().int().min(0).max(1_000_000_000).default(0),
    max: z.number().int().min(0).max(1_000_000_000).optional(),
    color: hexColorSchema.optional(),
  })
  .strict()
  .superRefine((resource, ctx) => {
    if (resource.max !== undefined && resource.max < resource.initial) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["max"],
        message: `max ${resource.max} must be >= initial ${resource.initial}`,
      });
    }
  });

const mapConfigSchema = z
  .object({
    name: z.string().min(1).max(120).optional(),
    width: z.number().int().min(1).max(256),
    height: z.number().int().min(1).max(256),
    cellWidth: z.number().int().min(1).max(1024).default(8),
    cellHeight: z.number().int().min(1).max(1024).default(8),
    defaultTerrain: identifierSchema.optional(),
    terrain: z.record(identifierSchema, gameModelTerrainSchema),
    cells: z.array(identifierSchema).max(65_536).optional(),
    zones: z.array(gameModelZoneSchema).max(64).default([]),
  })
  .strict()
  .superRefine((map, ctx) => {
    const terrainIds = Object.keys(map.terrain);
    if (terrainIds.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["terrain"],
        message: "map requires at least one terrain type",
      });
      return;
    }
    if (terrainIds.length > 64) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["terrain"],
        message: "map declares more than 64 terrain types",
      });
      return;
    }
    const expected = map.width * map.height;
    if (map.cells !== undefined && map.cells.length !== expected) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["cells"],
        message: `cells length ${map.cells.length} does not match width*height (${expected})`,
      });
    }
    if (map.cells === undefined) {
      if (map.defaultTerrain === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["defaultTerrain"],
          message: "defaultTerrain is required when cells are not provided",
        });
      } else if (!Object.hasOwn(map.terrain, map.defaultTerrain)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["defaultTerrain"],
          message: `defaultTerrain '${map.defaultTerrain}' is not declared in terrain`,
        });
      }
    }
  });

const missionHouseSchema = z
  .object({
    id: identifierSchema,
    label: z.string().min(1).max(80),
    filePrefix: z.string().min(1).max(32).regex(/^[A-Za-z0-9._-]+$/, "invalid file prefix"),
    textRange: z.object({ start: hexAddressSchema, end: hexAddressSchema }).strict(),
    roles: z
      .array(z.string().min(1).max(32).regex(/^[A-Za-z][A-Za-z0-9_-]*$/, "invalid role name"))
      .min(1)
      .max(8)
      .default(["briefing", "victory", "defeat", "hint"]),
  })
  .strict()
  .superRefine((house, ctx) => {
    const start = Number.parseInt(house.textRange.start, 16);
    const end = Number.parseInt(house.textRange.end, 16);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["textRange"],
        message: "textRange end must be greater than start",
      });
    }
    const seen = new Set<string>();
    house.roles.forEach((role, index) => {
      if (seen.has(role)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["roles", index],
          message: `duplicate role '${role}'`,
        });
      }
      seen.add(role);
    });
  });

const scenarioFormatConfigSchema = z
  .object({
    kind: z.literal("genesis-scenario-v1"),
    unitTypes: z.array(identifierSchema.nullable()).min(1).max(256),
    structureTypes: z.array(identifierSchema.nullable()).min(1).max(256),
    victoryIgnoredBuildings: z.array(identifierSchema).max(256).default([]),
    houseFactions: z.array(gameModelFactionSchema).min(1).max(8),
    spawnTimeMsPerUnit: z.number().int().min(1).max(60_000).default(1000),
    repeatMaxWaves: z.number().int().min(1).max(1000).default(64),
  })
  .strict();

const missionPlanSchema = z
  .object({
    houses: z.array(missionHouseSchema).min(1).max(8),
    mapId: identifierSchema,
    missionDurationMs: z.number().int().min(1).max(1_000_000_000).default(600_000),
    quotaKeyword: z.string().min(1).max(32).default("credits"),
    quotaResource: identifierSchema.default("credits"),
    minTextLength: z.number().int().min(1).max(512).default(4),
    scenarioFormat: scenarioFormatConfigSchema.optional(),
  })
  .strict()
  .superRefine((plan, ctx) => {
    const ids = new Set<string>();
    plan.houses.forEach((house, index) => {
      if (ids.has(house.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["houses", index, "id"],
          message: `duplicate house id '${house.id}'`,
        });
      }
      ids.add(house.id);
    });
  });

const scriptPatternSchema = z
  .string()
  .min(1)
  .max(64)
  .refine((pattern) => pattern.split("*").length === 2, "pattern must contain exactly one '*'");

/** Конфиг `remake.gameModel` из workspace/games-configs/<game>.json. */
export const gameModelExtractionConfigSchema = z
  .object({
    dataMap: z.union([z.literal(false), dataMapOptionsSchema]).optional(),
    scenarios: z.array(scenarioConfigSchema).max(16).default([]),
    files: filesConfigSchema.optional(),
    tables: z.array(tableConfigSchema).max(32).default([]),
    entities: entitiesConfigSchema.optional(),
    resources: z.record(identifierSchema, resourceConfigSchema).default({}),
    economy: z
      .object({ buildQueueMax: z.number().int().min(1).max(64).default(8) })
      .strict()
      .optional(),
    maps: z.record(identifierSchema, mapConfigSchema).refine(
      (maps) => Object.keys(maps).length >= 1 && Object.keys(maps).length <= 8,
      "maps must declare 1..8 entries",
    ),
    missions: missionPlanSchema.optional(),
    scenes: gameModelSceneCooperationSchema.optional(),
    startMission: identifierSchema.optional(),
    scriptPatterns: z.array(scriptPatternSchema).max(16).default(["*.EMC", "SCEN*.INI"]),
  })
  .strict()
  .superRefine((config, ctx) => {
    const overrides = config.entities?.overrides ?? {};
    if (Object.keys(overrides).length > 512) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["entities", "overrides"],
        message: "entities.overrides declares more than 512 entries",
      });
    }
    const resourceIds = new Set(Object.keys(config.resources));
    for (const [row, override] of Object.entries(overrides)) {
      for (const [field, record] of [
        ["storage", override.storage],
        ["incomePerSecond", override.incomePerSecond],
      ] as const) {
        if (record === undefined) continue;
        for (const resourceId of Object.keys(record)) {
          if (!resourceIds.has(resourceId)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["entities", "overrides", row, field, resourceId],
              message: `resource '${resourceId}' is not declared in resources`,
            });
          }
        }
      }
    }
    if (config.missions !== undefined) {
      if (!Object.hasOwn(config.maps, config.missions.mapId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["missions", "mapId"],
          message: `map '${config.missions.mapId}' is not declared in maps`,
        });
      }
      if (!resourceIds.has(config.missions.quotaResource) && config.missions.quotaResource !== "credits") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["missions", "quotaResource"],
          message: `quotaResource '${config.missions.quotaResource}' is not declared in resources`,
        });
      }
    }
    if (config.startMission !== undefined && config.startMission.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["startMission"],
        message: "startMission must not be empty",
      });
    }
    const tableIds = new Set<string>();
    config.tables.forEach((table, index) => {
      if (tableIds.has(table.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["tables", index, "id"],
          message: `duplicate table id '${table.id}'`,
        });
      }
      tableIds.add(table.id);
    });
    if (config.tables.length > 0 && config.files === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["files"],
        message: "tables require files directory configuration",
      });
    }
    if (config.missions !== undefined && config.files === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["files"],
        message: "missions require files directory configuration",
      });
    }
    if (config.scenarios.length > 0) {
      const ids = new Set<string>();
      let totalSteps = 0;
      let totalRecords = 0;
      config.scenarios.forEach((scenario, index) => {
        if (ids.has(scenario.id)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["scenarios", index, "id"],
            message: `duplicate scenario id '${scenario.id}'`,
          });
        }
        ids.add(scenario.id);
        totalSteps +=
          scenario.maxSteps ??
          Math.min(50_000_000, Math.max(2_000_000, scenario.frames * 300_000));
        totalRecords += scenario.maxMemoryRecords;
      });
      if (totalSteps > 200_000_000) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["scenarios"],
          message: "total scenario step budget exceeds 200000000",
        });
      }
      if (totalRecords > 4_000_000) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["scenarios"],
          message: "total scenario memory budget exceeds 4000000",
        });
      }
    }
  });
export type GameModelExtractionConfig = z.output<typeof gameModelExtractionConfigSchema>;

const extractedTableRowSchema = z
  .object({
    key: z.string().min(1).max(128),
    lineAddress: hexAddressSchema,
    values: z.record(
      z.string().min(1).max(64),
      z.union([z.number().finite(), z.string().max(256)]),
    ),
  })
  .strict();
export type GameModelExtractedTableRow = z.output<typeof extractedTableRowSchema>;

const extractedTableSchema = z
  .object({
    id: identifierSchema,
    file: z.string().min(1).max(128).optional(),
    section: z.string().min(1).max(64).optional(),
    address: hexAddressSchema,
    byteLength: z.number().int().min(1).max(16_000_000),
    rows: z.array(extractedTableRowSchema).max(2048),
    evidence: z.array(gameModelExtractionEvidenceSchema).min(1).max(64),
    confidence: gameModelExtractionConfidenceSchema,
  })
  .strict();
export type GameModelExtractedTable = z.output<typeof extractedTableSchema>;

const extractedEntitySchema = z
  .object({
    id: identifierSchema,
    kind: z.enum(["unit", "building"]),
    name: z.string().min(1).max(120),
    rowKey: z.string().min(1).max(128),
    tableId: identifierSchema,
    combatTableId: identifierSchema.optional(),
    stats: z.record(z.string().min(1).max(64), z.number().finite()),
    cost: z.record(identifierSchema, z.number().int().min(0).max(1_000_000_000)),
    evidence: z.array(gameModelExtractionEvidenceSchema).min(1).max(64),
    confidence: gameModelExtractionConfidenceSchema,
  })
  .strict();
export type GameModelExtractedEntity = z.output<typeof extractedEntitySchema>;

const extractedTextSchema = z
  .object({
    id: identifierSchema,
    missionId: identifierSchema.optional(),
    role: z.string().min(1).max(32).optional(),
    address: hexAddressSchema,
    byteLength: z.number().int().min(1).max(4096),
    text: z.string().min(1).max(4096),
    dataMapId: identifierSchema.optional(),
    runtimeReads: z.number().int().min(0),
    evidence: z.array(gameModelExtractionEvidenceSchema).min(1).max(64),
    confidence: gameModelExtractionConfidenceSchema,
  })
  .strict();
export type GameModelExtractedText = z.output<typeof extractedTextSchema>;

const extractedMissionSchema = z
  .object({
    id: identifierSchema,
    name: z.string().min(1).max(160),
    house: identifierSchema,
    index: z.number().int().min(1).max(999),
    mapId: identifierSchema,
    scenarioFile: z.string().min(1).max(128),
    scenarioAddress: hexAddressSchema,
    scenarioBytes: z.number().int().min(1).max(16_000_000),
    scenarioSha256: sha256Schema,
    objectiveId: identifierSchema,
    objectiveConditionKind: z.enum([
      "resourceAtLeast",
      "entityDefeated",
      "structuresDestroyed",
      "resourceOrStructures",
    ]),
    quotaAmount: z.number().int().min(0).max(1_000_000_000).optional(),
    startingCredits: z.number().int().min(0).max(1_000_000_000).optional(),
    placements: z.number().int().min(0).max(1024).optional(),
    spawns: z.number().int().min(0).max(64).optional(),
    loseFlags: z.number().int().min(0).max(65_535).optional(),
    winFlags: z.number().int().min(0).max(65_535).optional(),
    textIds: z.array(identifierSchema).max(16),
    scriptIds: z.array(identifierSchema).max(16),
    evidence: z.array(gameModelExtractionEvidenceSchema).min(1).max(64),
    confidence: gameModelExtractionConfidenceSchema,
  })
  .strict();
export type GameModelExtractedMission = z.output<typeof extractedMissionSchema>;

const extractedScriptSchema = z
  .object({
    id: identifierSchema,
    file: z.string().min(1).max(128),
    kind: z.enum(["emc", "scenario", "ini", "other"]),
    address: hexAddressSchema,
    byteLength: z.number().int().min(1).max(16_000_000),
    sha256: sha256Schema,
    missionId: identifierSchema.optional(),
    evidence: z.array(gameModelExtractionEvidenceSchema).min(1).max(64),
    confidence: gameModelExtractionConfidenceSchema,
  })
  .strict();
export type GameModelExtractedScript = z.output<typeof extractedScriptSchema>;

const scenarioSummarySchema = z
  .object({
    id: identifierSchema,
    frames: z.number().int().min(1).max(60_000),
    region: z.enum(["ntsc", "pal"]),
    stopReason: z.string().min(1).max(64),
    steps: z.number().int().min(0),
    traceReads: z.number().int().min(0),
    uniqueAddresses: z.number().int().min(0),
    truncated: z.boolean(),
  })
  .strict();

const dataMapSummarySchema = z
  .object({
    enabled: z.boolean(),
    tables: z.number().int().min(0),
    texts: z.number().int().min(0),
    rules: z.number().int().min(0),
    runtimeReads: z.number().int().min(0),
    readSites: z.number().int().min(0),
  })
  .strict();

export const gameModelExtractionReportSchema = z
  .object({
    schemaVersion: z.literal(GAME_MODEL_EXTRACTION_SCHEMA_VERSION),
    format: z.literal(GAME_MODEL_EXTRACTION_FORMAT),
    game: identifierSchema,
    rom: z
      .object({
        size: z.number().int().min(1).max(16_000_000),
        sha256: sha256Schema,
      })
      .strict(),
    dataMap: dataMapSummarySchema,
    scenarios: z.array(scenarioSummarySchema).max(16),
    tables: z.array(extractedTableSchema).max(64),
    entities: z.array(extractedEntitySchema).max(768),
    texts: z.array(extractedTextSchema).max(1024),
    missions: z.array(extractedMissionSchema).max(64),
    scripts: z.array(extractedScriptSchema).max(512),
    summary: z
      .object({
        tables: z.number().int().min(0),
        entities: z.number().int().min(0),
        texts: z.number().int().min(0),
        missions: z.number().int().min(0),
        scripts: z.number().int().min(0),
        highConfidence: z.number().int().min(0),
        mediumConfidence: z.number().int().min(0),
        lowConfidence: z.number().int().min(0),
      })
      .strict(),
    warnings: z.array(z.string().min(1).max(1024)).max(256),
  })
  .strict()
  .superRefine((report, ctx) => {
    const checkUnique = (items: Array<{ id: string }>, path: string, label: string) => {
      const seen = new Set<string>();
      items.forEach((item, index) => {
        if (seen.has(item.id)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [path, index, "id"],
            message: `duplicate ${label} id '${item.id}'`,
          });
        }
        seen.add(item.id);
      });
    };
    checkUnique(report.tables, "tables", "table");
    checkUnique(report.entities, "entities", "entity");
    checkUnique(report.texts, "texts", "text");
    checkUnique(report.missions, "missions", "mission");
    checkUnique(report.scripts, "scripts", "script");
    checkUnique(report.scenarios, "scenarios", "scenario");

    if (report.summary.tables !== report.tables.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["summary", "tables"], message: "summary.tables mismatch" });
    }
    if (report.summary.entities !== report.entities.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["summary", "entities"], message: "summary.entities mismatch" });
    }
    if (report.summary.texts !== report.texts.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["summary", "texts"], message: "summary.texts mismatch" });
    }
    if (report.summary.missions !== report.missions.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["summary", "missions"], message: "summary.missions mismatch" });
    }
    if (report.summary.scripts !== report.scripts.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["summary", "scripts"], message: "summary.scripts mismatch" });
    }
    const counts = { high: 0, medium: 0, low: 0 };
    for (const item of [
      ...report.tables,
      ...report.entities,
      ...report.texts,
      ...report.missions,
      ...report.scripts,
    ]) {
      counts[item.confidence] += 1;
    }
    if (report.summary.highConfidence !== counts.high) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["summary", "highConfidence"],
        message: "summary.highConfidence mismatch",
      });
    }
    if (report.summary.mediumConfidence !== counts.medium) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["summary", "mediumConfidence"],
        message: "summary.mediumConfidence mismatch",
      });
    }
    if (report.summary.lowConfidence !== counts.low) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["summary", "lowConfidence"],
        message: "summary.lowConfidence mismatch",
      });
    }
    const missionIds = new Set(report.missions.map((mission) => mission.id));
    const scriptIds = new Set(report.scripts.map((script) => script.id));
    const textIds = new Set(report.texts.map((text) => text.id));
    for (const [index, mission] of report.missions.entries()) {
      for (const [textIndex, textId] of mission.textIds.entries()) {
        if (!textIds.has(textId)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["missions", index, "textIds", textIndex],
            message: `unknown text id '${textId}'`,
          });
        }
      }
      for (const [scriptIndex, scriptId] of mission.scriptIds.entries()) {
        if (!scriptIds.has(scriptId)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["missions", index, "scriptIds", scriptIndex],
            message: `unknown script id '${scriptId}'`,
          });
        }
      }
    }
    for (const [index, text] of report.texts.entries()) {
      if (text.missionId !== undefined && !missionIds.has(text.missionId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["texts", index, "missionId"],
          message: `unknown mission id '${text.missionId}'`,
        });
      }
    }
    for (const [index, script] of report.scripts.entries()) {
      if (script.missionId !== undefined && !missionIds.has(script.missionId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["scripts", index, "missionId"],
          message: `unknown mission id '${script.missionId}'`,
        });
      }
    }
  });
export type GameModelExtractionReport = z.output<typeof gameModelExtractionReportSchema>;

export interface GameModelExtractionValidationFailure {
  success: false;
  errors: string[];
}

function formatZodIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const path = issue.path.length > 0 ? issue.path.join(".") : "(root)";
    return `${path}: ${issue.message}`;
  });
}

export type GameModelExtractionConfigResult =
  | { success: true; config: GameModelExtractionConfig }
  | GameModelExtractionValidationFailure;

export function validateGameModelExtractionConfig(value: unknown): GameModelExtractionConfigResult {
  const parsed = gameModelExtractionConfigSchema.safeParse(value);
  if (parsed.success) return { success: true, config: parsed.data };
  return { success: false, errors: formatZodIssues(parsed.error) };
}

export function parseGameModelExtractionConfig(value: unknown): GameModelExtractionConfig {
  const result = validateGameModelExtractionConfig(value);
  if (!result.success) {
    throw new Error(`Invalid remake.gameModel config: ${result.errors.join("; ")}`);
  }
  return result.config;
}

export function validateGameModelExtractionReport(
  value: unknown,
): ReturnType<typeof gameModelExtractionReportSchema.safeParse> {
  return gameModelExtractionReportSchema.safeParse(value);
}

export function parseGameModelExtractionReport(value: unknown): GameModelExtractionReport {
  const parsed = gameModelExtractionReportSchema.safeParse(value);
  if (!parsed.success) {
    throw new Error(`Invalid game-model extraction report: ${formatZodIssues(parsed.error).join("; ")}`);
  }
  return parsed.data;
}

export function parseGameModelExtractionReportJson(json: string): GameModelExtractionReport {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch (error) {
    throw new Error(`Invalid game-model extraction report JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  return parseGameModelExtractionReport(raw);
}

