// Этап 17.1: контракт data-driven игровой модели (общий, без ветвлений по id игры).
// Модуль браузерно-безопасен (только zod): карта/сетка, юниты и здания,
// ресурсы/экономика, цели миссии, победа/поражение, спавн/волны, кооперация сцен.
// Схемы + детерминированная оценка условий/целей/исхода миссии.

import { z } from "zod";

export const GAME_MODEL_SCHEMA_VERSION = 1 as const;
export const GAME_MODEL_FORMAT = "game-model" as const;
export const GAME_MODEL_MAX_JSON_BYTES = 2_000_000;
export const GAME_MODEL_MAX_CONDITION_DEPTH = 8;
export const GAME_MODEL_MAX_CONDITION_NODES = 128;

const identifierSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "must contain only letters, digits, '.', '_' or '-'");

const statKeySchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z][A-Za-z0-9_]*$/, "stat name must be an identifier");

const finiteNumberSchema = z.number().finite();

export const gameModelFactionSchema = z.enum(["player", "enemy", "neutral"]);
export type GameModelFaction = z.output<typeof gameModelFactionSchema>;

const hexColorSchema = z.string().regex(/^#[0-9a-fA-F]{6}$/, "expected #RRGGBB color");

function boundedRecord<T extends z.ZodTypeAny>(
  keySchema: z.ZodTypeAny,
  valueSchema: T,
  maxKeys: number,
  label: string,
): z.ZodRecord<z.ZodString, T> {
  return z.record(keySchema, valueSchema).superRefine((record, ctx) => {
    if (Object.keys(record).length > maxKeys) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `${label} declares more than ${maxKeys} entries`,
      });
    }
  }) as unknown as z.ZodRecord<z.ZodString, T>;
}

const costSchema = boundedRecord(
  identifierSchema,
  z.number().int().min(0).max(1_000_000_000),
  64,
  "cost",
);
export type GameModelCost = z.output<typeof costSchema>;

const statsSchema = boundedRecord(statKeySchema, finiteNumberSchema, 64, "stats");
export type GameModelStats = z.output<typeof statsSchema>;

/** Тайл/тип местности сетки карты. */
export const gameModelTerrainSchema = z
  .object({
    name: z.string().min(1).max(120).optional(),
    passable: z.boolean().default(true),
    buildable: z.boolean().default(false),
    movementCost: z.number().finite().min(0.01).max(1000).default(1),
  })
  .strict();
export type GameModelTerrain = z.output<typeof gameModelTerrainSchema>;

/** Именованная прямоугольная зона карты (в клетках сетки). */
export const gameModelZoneSchema = z
  .object({
    id: identifierSchema,
    name: z.string().min(1).max(120).optional(),
    kind: z.enum(["start", "goal", "spawn", "resource", "custom"]).default("custom"),
    x: z.number().int().min(0).max(255),
    y: z.number().int().min(0).max(255),
    width: z.number().int().min(1).max(256),
    height: z.number().int().min(1).max(256),
    /** Для kind === "resource": id ресурса из resources. */
    resource: identifierSchema.optional(),
  })
  .strict();
export type GameModelZone = z.output<typeof gameModelZoneSchema>;

/** Карта/сетка: тайлы местности, клетки row-major и зоны. */
export const gameModelMapSchema = z
  .object({
    name: z.string().min(1).max(120).optional(),
    width: z.number().int().min(1).max(256),
    height: z.number().int().min(1).max(256),
    cellWidth: z.number().int().min(1).max(1024).default(8),
    cellHeight: z.number().int().min(1).max(1024).default(8),
    terrain: boundedRecord(identifierSchema, gameModelTerrainSchema, 64, "terrain"),
    /** Terrain id для каждой клетки, row-major; длина = width * height. */
    cells: z.array(identifierSchema).min(1).max(65_536),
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
    }
    const expected = map.width * map.height;
    if (map.cells.length !== expected) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["cells"],
        message: `cells length ${map.cells.length} does not match width*height (${expected})`,
      });
    }
    const terrainSet = new Set(terrainIds);
    map.cells.forEach((cell, index) => {
      if (!terrainSet.has(cell)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["cells", index],
          message: `terrain '${cell}' is not declared in terrain`,
        });
      }
    });
    const zoneIds = new Set<string>();
    map.zones.forEach((zone, index) => {
      if (zoneIds.has(zone.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["zones", index, "id"],
          message: `duplicate zone id '${zone.id}'`,
        });
      }
      zoneIds.add(zone.id);
      if (zone.x + zone.width > map.width || zone.y + zone.height > map.height) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["zones", index],
          message: `zone '${zone.id}' exceeds map bounds ${map.width}x${map.height}`,
        });
      }
    });
  });
export type GameModelMap = z.output<typeof gameModelMapSchema>;

/** Ресурс экономики: начальный запас и (опционально) предел хранения. */
export const gameModelResourceSchema = z
  .object({
    name: z.string().min(1).max(120).optional(),
    initial: z.number().int().min(0).max(1_000_000_000),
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
export type GameModelResource = z.output<typeof gameModelResourceSchema>;

export const gameModelEconomySchema = z
  .object({
    buildQueueMax: z.number().int().min(1).max(64).default(8),
  })
  .strict();
export type GameModelEconomy = z.output<typeof gameModelEconomySchema>;

/** Тип юнита. */
export const gameModelUnitTypeSchema = z
  .object({
    name: z.string().min(1).max(120).optional(),
    sprite: identifierSchema.optional(),
    animation: identifierSchema.optional(),
    faction: gameModelFactionSchema,
    hp: z.number().int().min(1).max(1_000_000_000),
    stats: statsSchema.default({}),
    speed: z.number().finite().min(0).max(1_000_000).default(0),
    attackRange: z.number().finite().min(0).max(100_000).optional(),
    width: z.number().int().min(1).max(1024).default(16),
    height: z.number().int().min(1).max(1024).default(16),
    movement: z.enum(["ground", "air", "static"]).default("ground"),
    cost: costSchema.default({}),
    buildTimeMs: z.number().int().min(0).max(10_000_000).default(0),
    /** id типов (units/buildings), которые может производить юнит. */
    produces: z.array(identifierSchema).max(32).optional(),
    /** id типов (units/buildings), требуемые для производства/постройки. */
    requires: z.array(identifierSchema).max(32).optional(),
    tags: z.array(identifierSchema).max(16).optional(),
  })
  .strict();
export type GameModelUnitType = z.output<typeof gameModelUnitTypeSchema>;

/** Тип здания: добавляет footprint в клетках, хранение и доход по ресурсам. */
export const gameModelBuildingTypeSchema = z
  .object({
    name: z.string().min(1).max(120).optional(),
    sprite: identifierSchema.optional(),
    animation: identifierSchema.optional(),
    faction: gameModelFactionSchema,
    hp: z.number().int().min(1).max(1_000_000_000),
    stats: statsSchema.default({}),
    footprint: z
      .object({
        width: z.number().int().min(1).max(32),
        height: z.number().int().min(1).max(32),
      })
      .strict(),
    cost: costSchema.default({}),
    buildTimeMs: z.number().int().min(0).max(10_000_000).default(0),
    /** id типов (units/buildings), которые может производить здание. */
    produces: z.array(identifierSchema).max(32).optional(),
    requires: z.array(identifierSchema).max(32).optional(),
    /** Прирост предела хранения ресурса (id ресурса -> +ёмкость). */
    storage: boundedRecord(
      identifierSchema,
      z.number().int().min(0).max(1_000_000_000),
      64,
      "storage",
    ).optional(),
    /** Пассивный доход ресурса в секунду. */
    incomePerSecond: boundedRecord(
      identifierSchema,
      z.number().finite().min(0).max(1_000_000),
      64,
      "incomePerSecond",
    ).optional(),
    tags: z.array(identifierSchema).max(16).optional(),
  })
  .strict();
export type GameModelBuildingType = z.output<typeof gameModelBuildingTypeSchema>;

/** Условие модели (рекурсивное, детерминированно оценивается по снимку состояния). */
export type GameModelCondition =
  | {
      kind: "entityDefeated";
      faction?: GameModelFaction;
      entityType?: string;
      count: number;
    }
  | {
      kind: "entityAlive";
      faction?: GameModelFaction;
      entityType?: string;
      placementId?: string;
      atLeast: number;
    }
  | {
      kind: "entityInZone";
      zoneId: string;
      faction?: GameModelFaction;
      entityType?: string;
      atLeast: number;
    }
  | { kind: "resourceAtLeast"; resource: string; amount: number }
  | { kind: "resourceCollected"; resource: string; amount: number }
  | {
      kind: "entitiesBuilt";
      entityType?: string;
      entityKind?: "unit" | "building" | "any";
      faction?: GameModelFaction;
      count: number;
    }
  | { kind: "timeElapsed"; ms: number }
  | {
      kind: "variable";
      name: string;
      op: "==" | "!=" | "<" | "<=" | ">" | ">=";
      value: number;
    }
  | { kind: "objectiveComplete"; objectiveId: string }
  | { kind: "objectiveFailed"; objectiveId: string }
  | { kind: "allOf"; conditions: GameModelCondition[] }
  | { kind: "anyOf"; conditions: GameModelCondition[] }
  | { kind: "not"; condition: GameModelCondition };

const comparisonOpSchema = z.enum(["==", "!=", "<", "<=", ">", ">="]);

export const gameModelConditionSchema: z.ZodType<GameModelCondition, z.ZodTypeDef, unknown> = z.lazy(() =>
  z.discriminatedUnion("kind", [
    z
      .object({
        kind: z.literal("entityDefeated"),
        faction: gameModelFactionSchema.optional(),
        entityType: identifierSchema.optional(),
        count: z.number().int().min(1).max(100_000).default(1),
      })
      .strict(),
    z
      .object({
        kind: z.literal("entityAlive"),
        faction: gameModelFactionSchema.optional(),
        entityType: identifierSchema.optional(),
        placementId: identifierSchema.optional(),
        atLeast: z.number().int().min(1).max(100_000).default(1),
      })
      .strict(),
    z
      .object({
        kind: z.literal("entityInZone"),
        zoneId: identifierSchema,
        faction: gameModelFactionSchema.optional(),
        entityType: identifierSchema.optional(),
        atLeast: z.number().int().min(1).max(100_000).default(1),
      })
      .strict(),
    z
      .object({
        kind: z.literal("resourceAtLeast"),
        resource: identifierSchema,
        amount: z.number().finite().min(0).max(1_000_000_000),
      })
      .strict(),
    z
      .object({
        kind: z.literal("resourceCollected"),
        resource: identifierSchema,
        amount: z.number().finite().min(0).max(1_000_000_000),
      })
      .strict(),
    z
      .object({
        kind: z.literal("entitiesBuilt"),
        entityType: identifierSchema.optional(),
        entityKind: z.enum(["unit", "building", "any"]).default("any"),
        faction: gameModelFactionSchema.optional(),
        count: z.number().int().min(1).max(100_000).default(1),
      })
      .strict(),
    z
      .object({
        kind: z.literal("timeElapsed"),
        ms: z.number().int().min(0).max(1_000_000_000),
      })
      .strict(),
    z
      .object({
        kind: z.literal("variable"),
        name: identifierSchema,
        op: comparisonOpSchema,
        value: finiteNumberSchema,
      })
      .strict(),
    z
      .object({
        kind: z.literal("objectiveComplete"),
        objectiveId: identifierSchema,
      })
      .strict(),
    z
      .object({
        kind: z.literal("objectiveFailed"),
        objectiveId: identifierSchema,
      })
      .strict(),
    z
      .object({
        kind: z.literal("allOf"),
        conditions: z.array(gameModelConditionSchema).min(1).max(16),
      })
      .strict(),
    z
      .object({
        kind: z.literal("anyOf"),
        conditions: z.array(gameModelConditionSchema).min(1).max(16),
      })
      .strict(),
    z.object({ kind: z.literal("not"), condition: gameModelConditionSchema }).strict(),
  ]),
);

export type GameModelObjectiveStatus = "pending" | "complete" | "failed";
export type GameModelObjectiveKind = "primary" | "bonus";

export const gameModelObjectiveSchema = z
  .object({
    id: identifierSchema,
    title: z.string().min(1).max(160).optional(),
    description: z.string().min(1).max(1000).optional(),
    kind: z.enum(["primary", "bonus"]).default("primary"),
    condition: gameModelConditionSchema,
    failCondition: gameModelConditionSchema.optional(),
  })
  .strict();
export type GameModelObjective = z.output<typeof gameModelObjectiveSchema>;

/** Размещение сущности на карте: пиксели (x,y), клетка или зона. */
export const gameModelPlacementSchema = z
  .object({
    id: identifierSchema.optional(),
    type: identifierSchema,
    /** Переопределение фракции экземпляра (по умолчанию — фракция типа). */
    faction: gameModelFactionSchema.optional(),
    x: z.number().finite().min(0).max(1_000_000).optional(),
    y: z.number().finite().min(0).max(1_000_000).optional(),
    cell: z
      .object({
        x: z.number().int().min(0).max(255),
        y: z.number().int().min(0).max(255),
      })
      .strict()
      .optional(),
    zoneId: identifierSchema.optional(),
    stats: statsSchema.optional(),
  })
  .strict()
  .superRefine((placement, ctx) => {
    const hasXY = placement.x !== undefined || placement.y !== undefined;
    const forms = (hasXY ? 1 : 0) + (placement.cell ? 1 : 0) + (placement.zoneId ? 1 : 0);
    if (forms !== 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "placement requires exactly one positioning form: x+y, cell or zoneId",
      });
    }
    if ((placement.x === undefined) !== (placement.y === undefined)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "placement x and y must be specified together",
      });
    }
  });
export type GameModelPlacement = z.output<typeof gameModelPlacementSchema>;

export const gameModelSpawnTriggerSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("time"),
      atMs: z.number().int().min(0).max(1_000_000_000),
    })
    .strict(),
  z
    .object({
      kind: z.literal("condition"),
      condition: gameModelConditionSchema,
    })
    .strict(),
  z.object({ kind: z.literal("manual") }).strict(),
]);
export type GameModelSpawnTrigger = z.output<typeof gameModelSpawnTriggerSchema>;

const spawnUnitSchema = z
  .object({
    unitType: identifierSchema,
    faction: gameModelFactionSchema.optional(),
    count: z.number().int().min(1).max(256).default(1),
    x: z.number().finite().min(0).max(1_000_000).optional(),
    y: z.number().finite().min(0).max(1_000_000).optional(),
    cell: z
      .object({
        x: z.number().int().min(0).max(255),
        y: z.number().int().min(0).max(255),
      })
      .strict()
      .optional(),
    zoneId: identifierSchema.optional(),
    delayMs: z.number().int().min(0).max(10_000_000).default(0),
  })
  .strict()
  .superRefine((entry, ctx) => {
    const hasXY = entry.x !== undefined || entry.y !== undefined;
    const forms = (hasXY ? 1 : 0) + (entry.cell ? 1 : 0) + (entry.zoneId ? 1 : 0);
    if (forms !== 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "spawn entry requires exactly one positioning form: x+y, cell or zoneId",
      });
    }
    if ((entry.x === undefined) !== (entry.y === undefined)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "spawn entry x and y must be specified together",
      });
    }
  });
export type GameModelSpawnUnit = z.output<typeof spawnUnitSchema>;

const spawnBuildingSchema = z
  .object({
    buildingType: identifierSchema,
    faction: gameModelFactionSchema.optional(),
    count: z.number().int().min(1).max(64).default(1),
    x: z.number().finite().min(0).max(1_000_000).optional(),
    y: z.number().finite().min(0).max(1_000_000).optional(),
    cell: z
      .object({
        x: z.number().int().min(0).max(255),
        y: z.number().int().min(0).max(255),
      })
      .strict()
      .optional(),
    zoneId: identifierSchema.optional(),
    delayMs: z.number().int().min(0).max(10_000_000).default(0),
  })
  .strict()
  .superRefine((entry, ctx) => {
    const hasXY = entry.x !== undefined || entry.y !== undefined;
    const forms = (hasXY ? 1 : 0) + (entry.cell ? 1 : 0) + (entry.zoneId ? 1 : 0);
    if (forms !== 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "spawn entry requires exactly one positioning form: x+y, cell or zoneId",
      });
    }
    if ((entry.x === undefined) !== (entry.y === undefined)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "spawn entry x and y must be specified together",
      });
    }
  });
export type GameModelSpawnBuilding = z.output<typeof spawnBuildingSchema>;

export const gameModelSpawnSchema = z
  .object({
    id: identifierSchema,
    trigger: gameModelSpawnTriggerSchema,
    units: z.array(spawnUnitSchema).max(64).default([]),
    buildings: z.array(spawnBuildingSchema).max(32).default([]),
    repeat: z
      .object({
        everyMs: z.number().int().min(1).max(10_000_000),
        maxWaves: z.number().int().min(1).max(1000),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((spawn, ctx) => {
    if (spawn.units.length === 0 && spawn.buildings.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "spawn requires at least one unit or building entry",
      });
    }
    const totalUnits = spawn.units.reduce((sum, entry) => sum + entry.count, 0);
    const totalBuildings = spawn.buildings.reduce((sum, entry) => sum + entry.count, 0);
    if (totalUnits > 1024 || totalBuildings > 256) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "spawn wave exceeds count limits (units 1024, buildings 256)",
      });
    }
  });
export type GameModelSpawn = z.output<typeof gameModelSpawnSchema>;

export const gameModelOutcomeSchema = z
  .object({
    mode: z.enum(["all", "any"]).default("all"),
    conditions: z.array(gameModelConditionSchema).min(1).max(16),
  })
  .strict();
export type GameModelOutcome = z.output<typeof gameModelOutcomeSchema>;

export const GAME_MODEL_MAX_MISSION_SCRIPTS = 64;
export const GAME_MODEL_MAX_SCRIPT_ACTIONS = 16;

/** Действие скрипта миссии: переменная, ресурс/сбор, спавн волны, сообщение или конец миссии. */
export const gameModelScriptActionSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("setVariable"),
      name: identifierSchema,
      op: z.enum(["set", "add", "sub"]).default("set"),
      value: finiteNumberSchema.min(-1_000_000_000).max(1_000_000_000),
    })
    .strict(),
  z
    .object({
      kind: z.literal("addResource"),
      resource: identifierSchema,
      amount: z.number().int().min(-1_000_000_000).max(1_000_000_000),
    })
    .strict(),
  z
    .object({
      kind: z.literal("collectResource"),
      resource: identifierSchema,
      amount: z.number().int().min(1).max(1_000_000_000),
    })
    .strict(),
  z
    .object({
      kind: z.literal("spawn"),
      spawnId: identifierSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("message"),
      text: z.string().min(1).max(256),
    })
    .strict(),
  z
    .object({
      kind: z.literal("finishMission"),
      outcome: z.enum(["victory", "defeat"]),
    })
    .strict(),
]);
export type GameModelScriptAction = z.output<typeof gameModelScriptActionSchema>;

/** Скрипт миссии 17.5: триггер (time/condition/manual), опциональный повтор и действия. */
export const gameModelMissionScriptSchema = z
  .object({
    id: identifierSchema,
    trigger: gameModelSpawnTriggerSchema,
    repeat: z
      .object({
        everyMs: z.number().int().min(1).max(10_000_000),
        maxRuns: z.number().int().min(1).max(1000),
      })
      .strict()
      .optional(),
    actions: z.array(gameModelScriptActionSchema).min(1).max(GAME_MODEL_MAX_SCRIPT_ACTIONS),
  })
  .strict();
export type GameModelMissionScript = z.output<typeof gameModelMissionScriptSchema>;

/** Кооперация сцен: какие сцены пака обслуживают фазы модели/миссии. */
export const gameModelSceneCooperationSchema = z
  .object({
    title: identifierSchema.optional(),
    menu: identifierSchema.optional(),
    select: identifierSchema.optional(),
    briefing: identifierSchema.optional(),
    hud: identifierSchema.optional(),
    level: identifierSchema.optional(),
    victory: identifierSchema.optional(),
    defeat: identifierSchema.optional(),
  })
  .strict();
export type GameModelSceneCooperation = z.output<typeof gameModelSceneCooperationSchema>;

export const gameModelMissionSchema = z
  .object({
    name: z.string().min(1).max(160).optional(),
    mapId: identifierSchema,
    playerUnitType: identifierSchema.optional(),
    placements: z.array(gameModelPlacementSchema).max(1024).default([]),
    /** Переопределение стартовых ресурсов миссии поверх `model.resources.<id>.initial`. */
    resources: boundedRecord(
      identifierSchema,
      z.number().finite().min(0).max(1_000_000_000),
      128,
      "resources",
    ).optional(),
    variables: boundedRecord(identifierSchema, finiteNumberSchema, 128, "variables").default({}),
    objectives: z.array(gameModelObjectiveSchema).max(64).default([]),
    victory: gameModelOutcomeSchema,
    defeat: gameModelOutcomeSchema,
    spawns: z.array(gameModelSpawnSchema).max(64).default([]),
    /** Этап 17.5: скрипты миссии (триггеры времени/условий/ручные и действия). */
    scripts: z.array(gameModelMissionScriptSchema).max(GAME_MODEL_MAX_MISSION_SCRIPTS).default([]),
    scenes: gameModelSceneCooperationSchema.optional(),
  })
  .strict();
export type GameModelMission = z.output<typeof gameModelMissionSchema>;

export const gameModelSchema = z
  .object({
    schemaVersion: z.literal(GAME_MODEL_SCHEMA_VERSION),
    format: z.literal(GAME_MODEL_FORMAT),
    game: identifierSchema,
    maps: boundedRecord(identifierSchema, gameModelMapSchema, 32, "maps"),
    resources: boundedRecord(identifierSchema, gameModelResourceSchema, 128, "resources").default({}),
    economy: gameModelEconomySchema.default({}),
    units: boundedRecord(identifierSchema, gameModelUnitTypeSchema, 512, "units").default({}),
    buildings: boundedRecord(identifierSchema, gameModelBuildingTypeSchema, 256, "buildings").default({}),
    missions: boundedRecord(identifierSchema, gameModelMissionSchema, 64, "missions"),
    startMission: identifierSchema.optional(),
    scenes: gameModelSceneCooperationSchema.default({}),
    warnings: z.array(z.string().min(1).max(1024)).max(256).default([]),
  })
  .strict()
  .superRefine((model, ctx) => {
    const add = (path: Array<string | number>, message: string) => {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path, message });
    };
    const resourceIds = new Set(Object.keys(model.resources));
    const unitIds = new Set(Object.keys(model.units));
    const buildingIds = new Set(Object.keys(model.buildings));
    const mapIds = new Set(Object.keys(model.maps));
    const missionIds = new Set(Object.keys(model.missions));

    if (mapIds.size === 0) add(["maps"], "at least one map is required");
    if (mapIds.size > 32) add(["maps"], "no more than 32 maps are allowed");
    if (missionIds.size === 0) add(["missions"], "at least one mission is required");
    if (missionIds.size > 64) add(["missions"], "no more than 64 missions are allowed");
    if (resourceIds.size > 128) add(["resources"], "no more than 128 resources are allowed");
    if (unitIds.size > 512) add(["units"], "no more than 512 unit types are allowed");
    if (buildingIds.size > 256) add(["buildings"], "no more than 256 building types are allowed");
    if (model.startMission !== undefined && !missionIds.has(model.startMission)) {
      add(["startMission"], `mission '${model.startMission}' is not declared in missions`);
    }

    for (const id of unitIds) {
      if (buildingIds.has(id)) {
        add(["buildings", id], `type id '${id}' is declared in both units and buildings`);
      }
    }
    const typeIds = new Set<string>([...unitIds, ...buildingIds]);

    for (const [mapId, map] of Object.entries(model.maps)) {
      map.zones.forEach((zone, index) => {
        if (zone.resource !== undefined && !resourceIds.has(zone.resource)) {
          add(
            ["maps", mapId, "zones", index, "resource"],
            `resource '${zone.resource}' is not declared in resources`,
          );
        }
      });
    }

    const validateCostMap = (
      cost: Record<string, number>,
      path: Array<string | number>,
      label: string,
    ) => {
      for (const resourceId of Object.keys(cost)) {
        if (!resourceIds.has(resourceId)) {
          add([...path, resourceId], `${label}: resource '${resourceId}' is not declared in resources`);
        }
      }
    };

    for (const [id, unit] of Object.entries(model.units)) {
      validateCostMap(unit.cost, ["units", id, "cost"], `unit '${id}' cost`);
      for (const [index, produced] of (unit.produces ?? []).entries()) {
        if (!typeIds.has(produced)) {
          add(
            ["units", id, "produces", index],
            `produces references unknown type '${produced}'`,
          );
        }
      }
      for (const [index, required] of (unit.requires ?? []).entries()) {
        if (!typeIds.has(required)) {
          add(
            ["units", id, "requires", index],
            `requires references unknown type '${required}'`,
          );
        }
      }
    }
    for (const [id, building] of Object.entries(model.buildings)) {
      validateCostMap(building.cost, ["buildings", id, "cost"], `building '${id}' cost`);
      if (building.storage) {
        validateCostMap(building.storage, ["buildings", id, "storage"], `building '${id}' storage`);
      }
      if (building.incomePerSecond) {
        validateCostMap(
          building.incomePerSecond,
          ["buildings", id, "incomePerSecond"],
          `building '${id}' incomePerSecond`,
        );
      }
      for (const [index, produced] of (building.produces ?? []).entries()) {
        if (!typeIds.has(produced)) {
          add(
            ["buildings", id, "produces", index],
            `produces references unknown type '${produced}'`,
          );
        }
      }
      for (const [index, required] of (building.requires ?? []).entries()) {
        if (!typeIds.has(required)) {
          add(
            ["buildings", id, "requires", index],
            `requires references unknown type '${required}'`,
          );
        }
      }
    }

    const visitCondition = (
      condition: GameModelCondition,
      path: Array<string | number>,
      info: {
        map: GameModelMap;
        placementIds: Set<string>;
        objectiveIndex: Record<string, number>;
        objectiveLimit?: number;
        objectiveLabel: string;
      },
      depth: number,
      stats: { nodes: number },
    ): void => {
      stats.nodes += 1;
      if (depth > GAME_MODEL_MAX_CONDITION_DEPTH) {
        add(path, `condition nesting exceeds maximum depth ${GAME_MODEL_MAX_CONDITION_DEPTH}`);
        return;
      }
      if (stats.nodes > GAME_MODEL_MAX_CONDITION_NODES) {
        add(path, `condition tree exceeds maximum of ${GAME_MODEL_MAX_CONDITION_NODES} nodes`);
        return;
      }
      switch (condition.kind) {
        case "entityDefeated":
          if (condition.entityType !== undefined && !typeIds.has(condition.entityType)) {
            add([...path, "entityType"], `unknown entity type '${condition.entityType}'`);
          }
          return;
        case "entityAlive":
          if (condition.entityType !== undefined && !typeIds.has(condition.entityType)) {
            add([...path, "entityType"], `unknown entity type '${condition.entityType}'`);
          }
          if (condition.placementId !== undefined && !info.placementIds.has(condition.placementId)) {
            add([...path, "placementId"], `placement '${condition.placementId}' is not declared in mission placements`);
          }
          return;
        case "entityInZone": {
          const zoneIds = new Set(info.map.zones.map((zone) => zone.id));
          if (!zoneIds.has(condition.zoneId)) {
            add([...path, "zoneId"], `zone '${condition.zoneId}' is not declared in map zones`);
          }
          if (condition.entityType !== undefined && !typeIds.has(condition.entityType)) {
            add([...path, "entityType"], `unknown entity type '${condition.entityType}'`);
          }
          return;
        }
        case "resourceAtLeast":
        case "resourceCollected":
          if (!resourceIds.has(condition.resource)) {
            add([...path, "resource"], `resource '${condition.resource}' is not declared in resources`);
          }
          return;
        case "entitiesBuilt":
          if (condition.entityType !== undefined && !typeIds.has(condition.entityType)) {
            add([...path, "entityType"], `unknown entity type '${condition.entityType}'`);
          }
          return;
        case "timeElapsed":
        case "variable":
          return;
        case "objectiveComplete":
        case "objectiveFailed": {
          const referenced = info.objectiveIndex[condition.objectiveId];
          if (referenced === undefined) {
            add(
              [...path, "objectiveId"],
              `objective '${condition.objectiveId}' is not declared in mission objectives`,
            );
          } else if (
            info.objectiveLimit !== undefined &&
            referenced >= info.objectiveLimit
          ) {
            add(
              [...path, "objectiveId"],
              `objective '${condition.objectiveId}' must be declared earlier than ${info.objectiveLabel}`,
            );
          }
          return;
        }
        case "allOf":
        case "anyOf":
          condition.conditions.forEach((child, index) => {
            visitCondition(child, [...path, "conditions", index], info, depth + 1, stats);
          });
          return;
        case "not":
          visitCondition(condition.condition, [...path, "condition"], info, depth + 1, stats);
          return;
      }
    };

    const placementPositionValid = (
      placement: {
        x?: number;
        y?: number;
        cell?: { x: number; y: number };
        zoneId?: string;
      },
      map: GameModelMap,
      path: Array<string | number>,
    ): void => {
      const zoneIds = new Set(map.zones.map((zone) => zone.id));
      if (placement.zoneId !== undefined && !zoneIds.has(placement.zoneId)) {
        add([...path, "zoneId"], `zone '${placement.zoneId}' is not declared in map`);
      }
      if (placement.cell) {
        if (placement.cell.x >= map.width || placement.cell.y >= map.height) {
          add([...path, "cell"], `cell (${placement.cell.x},${placement.cell.y}) is outside map ${map.width}x${map.height}`);
        }
      }
      if (placement.x !== undefined && placement.y !== undefined) {
        if (placement.x >= map.width * map.cellWidth || placement.y >= map.height * map.cellHeight) {
          add([...path], `position (${placement.x},${placement.y}) is outside map pixel bounds`);
        }
      }
    };

    for (const [missionId, mission] of Object.entries(model.missions)) {
      const map = Object.hasOwn(model.maps, mission.mapId)
        ? model.maps[mission.mapId]
        : undefined;
      if (!map) {
        add(["missions", missionId, "mapId"], `map '${mission.mapId}' is not declared in maps`);
        continue;
      }
      if (mission.playerUnitType !== undefined && !unitIds.has(mission.playerUnitType)) {
        add(
          ["missions", missionId, "playerUnitType"],
          `unit '${mission.playerUnitType}' is not declared in units`,
        );
      }
      if (mission.resources !== undefined) {
        for (const resourceId of Object.keys(mission.resources)) {
          if (!resourceIds.has(resourceId)) {
            add(
              ["missions", missionId, "resources", resourceId],
              `resource '${resourceId}' is not declared in resources`,
            );
          }
        }
      }
      const placementIds = new Set<string>();
      mission.placements.forEach((placement, index) => {
        const path = ["missions", missionId, "placements", index];
        if (!typeIds.has(placement.type)) {
          add([...path, "type"], `type '${placement.type}' is not declared in units/buildings`);
        }
        if (placement.id !== undefined) {
          if (placementIds.has(placement.id)) {
            add([...path, "id"], `duplicate placement id '${placement.id}'`);
          }
          placementIds.add(placement.id);
        }
        placementPositionValid(placement, map, path);
      });

      const objectiveIndex: Record<string, number> = {};
      mission.objectives.forEach((objective, index) => {
        if (objectiveIndex[objective.id] !== undefined) {
          add(
            ["missions", missionId, "objectives", index, "id"],
            `duplicate objective id '${objective.id}'`,
          );
        } else {
          objectiveIndex[objective.id] = index;
        }
      });
      mission.objectives.forEach((objective, index) => {
        const path = ["missions", missionId, "objectives", index];
        const info = {
          map,
          placementIds,
          objectiveIndex,
          objectiveLimit: index,
          objectiveLabel: `objective '${objective.id}'`,
        };
        visitCondition(objective.condition, [...path, "condition"], info, 0, { nodes: 0 });
        if (objective.failCondition) {
          visitCondition(objective.failCondition, [...path, "failCondition"], info, 0, { nodes: 0 });
        }
      });

      const outcomeInfo = { map, placementIds, objectiveIndex, objectiveLabel: "outcome" };
      mission.victory.conditions.forEach((condition, index) => {
        visitCondition(
          condition,
          ["missions", missionId, "victory", "conditions", index],
          outcomeInfo,
          0,
          { nodes: 0 },
        );
      });
      mission.defeat.conditions.forEach((condition, index) => {
        visitCondition(
          condition,
          ["missions", missionId, "defeat", "conditions", index],
          outcomeInfo,
          0,
          { nodes: 0 },
        );
      });

      const spawnIds = new Set<string>();
      let totalSpawnUnits = 0;
      let totalSpawnBuildings = 0;
      for (const spawn of mission.spawns) {
        for (const unit of spawn.units) totalSpawnUnits += unit.count;
        for (const building of spawn.buildings) totalSpawnBuildings += building.count;
      }
      if (totalSpawnUnits > 4096) {
        add(["missions", missionId, "spawns"], "mission spawns declare more than 4096 units in total");
      }
      if (totalSpawnBuildings > 512) {
        add(["missions", missionId, "spawns"], "mission spawns declare more than 512 buildings in total");
      }
      mission.spawns.forEach((spawn, index) => {
        const path = ["missions", missionId, "spawns", index];
        if (spawnIds.has(spawn.id)) {
          add([...path, "id"], `duplicate spawn id '${spawn.id}'`);
        }
        spawnIds.add(spawn.id);
        if (spawn.trigger.kind === "condition") {
          visitCondition(spawn.trigger.condition, [...path, "trigger", "condition"], outcomeInfo, 0, {
            nodes: 0,
          });
        }
        spawn.units.forEach((entry, entryIndex) => {
          const entryPath = [...path, "units", entryIndex];
          if (!unitIds.has(entry.unitType)) {
            add([...entryPath, "unitType"], `unit '${entry.unitType}' is not declared in units`);
          }
          placementPositionValid(entry, map, entryPath);
        });
        spawn.buildings.forEach((entry, entryIndex) => {
          const entryPath = [...path, "buildings", entryIndex];
          if (!buildingIds.has(entry.buildingType)) {
            add([...entryPath, "buildingType"], `building '${entry.buildingType}' is not declared in buildings`);
          }
          placementPositionValid(entry, map, entryPath);
        });
      });

      const scriptIds = new Set<string>();
      mission.scripts.forEach((script, index) => {
        const path = ["missions", missionId, "scripts", index];
        if (scriptIds.has(script.id)) {
          add([...path, "id"], `duplicate script id '${script.id}'`);
        }
        scriptIds.add(script.id);
        if (script.trigger.kind === "condition") {
          visitCondition(script.trigger.condition, [...path, "trigger", "condition"], outcomeInfo, 0, {
            nodes: 0,
          });
        }
        script.actions.forEach((action, actionIndex) => {
          const actionPath = [...path, "actions", actionIndex];
          if (action.kind === "spawn" && !spawnIds.has(action.spawnId)) {
            add([...actionPath, "spawnId"], `spawn '${action.spawnId}' is not declared in mission spawns`);
          }
          if (
            (action.kind === "addResource" || action.kind === "collectResource") &&
            !resourceIds.has(action.resource)
          ) {
            add(
              [...actionPath, "resource"],
              `resource '${action.resource}' is not declared in resources`,
            );
          }
        });
      });
    }
  });

export type GameModel = z.output<typeof gameModelSchema>;
export type GameModelDocument = GameModel;

export interface GameModelValidationFailure {
  success: false;
  errors: string[];
}

export type GameModelValidationResult =
  | { success: true; model: GameModel }
  | GameModelValidationFailure;

function formatZodIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const path = issue.path.length > 0 ? issue.path.join(".") : "(root)";
    return `${path}: ${issue.message}`;
  });
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Структурный preflight до рекурсивного zod-разбора: глубина/узлы условий
 * проверяются итеративно, чтобы глубокая вложенность не вызвала переполнение стека.
 */
function preflightGameModel(input: unknown): string[] {
  const errors: string[] = [];
  if (!isPlainRecord(input) || !isPlainRecord(input.missions)) return errors;
  const inspectCondition = (value: unknown, label: string) => {
    if (value === undefined) return;
    const stack: Array<{ value: unknown; depth: number }> = [{ value, depth: 0 }];
    let nodes = 0;
    while (stack.length > 0) {
      const current = stack.pop()!;
      nodes += 1;
      if (nodes > GAME_MODEL_MAX_CONDITION_NODES) {
        errors.push(`${label}: condition tree exceeds maximum of ${GAME_MODEL_MAX_CONDITION_NODES} nodes`);
        return;
      }
      if (current.depth > GAME_MODEL_MAX_CONDITION_DEPTH) {
        errors.push(`${label}: condition nesting exceeds maximum depth ${GAME_MODEL_MAX_CONDITION_DEPTH}`);
        return;
      }
      const node = current.value;
      if (!isPlainRecord(node)) continue;
      if ((node.kind === "allOf" || node.kind === "anyOf") && Array.isArray(node.conditions)) {
        for (const child of node.conditions) {
          stack.push({ value: child, depth: current.depth + 1 });
        }
      } else if (node.kind === "not" && Object.hasOwn(node, "condition")) {
        stack.push({ value: node.condition, depth: current.depth + 1 });
      }
    }
  };
  for (const [missionId, mission] of Object.entries(input.missions)) {
    if (!isPlainRecord(mission)) continue;
    if (Array.isArray(mission.objectives)) {
      mission.objectives.forEach((objective, index) => {
        if (!isPlainRecord(objective)) return;
        inspectCondition(
          objective.condition,
          `missions.${missionId}.objectives[${index}].condition`,
        );
        inspectCondition(
          objective.failCondition,
          `missions.${missionId}.objectives[${index}].failCondition`,
        );
      });
    }
    for (const key of ["victory", "defeat"] as const) {
      const outcome = mission[key];
      if (!isPlainRecord(outcome) || !Array.isArray(outcome.conditions)) continue;
      outcome.conditions.forEach((condition, index) =>
        inspectCondition(condition, `missions.${missionId}.${key}.conditions[${index}]`),
      );
    }
    if (Array.isArray(mission.spawns)) {
      mission.spawns.forEach((spawn, index) => {
        if (!isPlainRecord(spawn) || !isPlainRecord(spawn.trigger)) return;
        if (spawn.trigger.kind === "condition") {
          inspectCondition(
            spawn.trigger.condition,
            `missions.${missionId}.spawns[${index}].trigger.condition`,
          );
        }
      });
    }
    if (Array.isArray(mission.scripts)) {
      mission.scripts.forEach((script, index) => {
        if (!isPlainRecord(script) || !isPlainRecord(script.trigger)) return;
        if (script.trigger.kind === "condition") {
          inspectCondition(
            script.trigger.condition,
            `missions.${missionId}.scripts[${index}].trigger.condition`,
          );
        }
      });
    }
  }
  return errors;
}

export function validateGameModel(input: unknown): GameModelValidationResult {
  const preflightErrors = preflightGameModel(input);
  if (preflightErrors.length > 0) return { success: false, errors: preflightErrors };
  const result = gameModelSchema.safeParse(input);
  if (result.success) return { success: true, model: result.data as GameModel };
  return { success: false, errors: formatZodIssues(result.error) };
}

export function parseGameModel(input: unknown): GameModel {
  const preflightErrors = preflightGameModel(input);
  if (preflightErrors.length > 0) {
    throw new Error(`Invalid game model: ${preflightErrors.join("; ")}`);
  }
  const result = gameModelSchema.safeParse(input);
  if (result.success) return result.data as GameModel;
  throw new Error(`Invalid game model: ${formatZodIssues(result.error).join("; ")}`);
}

export function parseGameModelJson(text: string): GameModel {
  if (typeof text !== "string") throw new Error("Invalid game model JSON: expected text");
  if (text.length > GAME_MODEL_MAX_JSON_BYTES || new TextEncoder().encode(text).length > GAME_MODEL_MAX_JSON_BYTES) {
    throw new Error(
      `Invalid game model JSON: document exceeds ${GAME_MODEL_MAX_JSON_BYTES} bytes`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(
      `Invalid game model JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return parseGameModel(parsed);
}

/** Слияние сцен модели и миссии (миссия переопределяет фазы модели). */
export function resolveGameModelScenes(
  model: GameModel,
  missionId?: string,
): GameModelSceneCooperation {
  const mission =
    missionId !== undefined && Object.hasOwn(model.missions, missionId)
      ? model.missions[missionId]
      : undefined;
  if (missionId !== undefined && !mission) {
    throw new Error(`Unknown mission '${missionId}' in game model '${model.game}'`);
  }
  const merged: GameModelSceneCooperation = { ...model.scenes };
  for (const [phase, sceneId] of Object.entries(mission?.scenes ?? {})) {
    if (sceneId !== undefined) {
      merged[phase as keyof GameModelSceneCooperation] = sceneId;
    }
  }
  return merged;
}

/** Все ссылки на сцены пака из модели (для проверки/кооперации сцен). */
export function listGameModelSceneIds(model: GameModel): string[] {
  const ids = new Set<string>();
  for (const sceneId of Object.values(model.scenes)) if (sceneId) ids.add(sceneId);
  for (const mission of Object.values(model.missions)) {
    for (const sceneId of Object.values(mission.scenes ?? {})) if (sceneId) ids.add(sceneId);
  }
  return [...ids].sort();
}

export interface GameModelEntitySnapshot {
  id?: string;
  type: string;
  kind: "unit" | "building";
  faction: GameModelFaction;
  alive: boolean;
  /** true — сущность была произведена/построена в ходе миссии (не начальное размещение). */
  built?: boolean;
  /** Пиксельные координаты (левый верхний угол) для проверки entityInZone. */
  x?: number;
  y?: number;
  /** Либо явная зона пребывания сущности. */
  zoneId?: string;
}

export interface GameModelEvaluationContext {
  elapsedMs?: number;
  variables?: Record<string, number>;
  resources?: Record<string, number>;
  collectedResources?: Record<string, number>;
  entities?: GameModelEntitySnapshot[];
  objectives?: Record<string, GameModelObjectiveStatus>;
}

export interface GameModelMissionEvaluation {
  missionId: string;
  objectives: Record<string, GameModelObjectiveStatus>;
  victory: boolean;
  defeat: boolean;
  status: "pending" | "victory" | "defeat";
  victoryConditions: boolean[];
  defeatConditions: boolean[];
}

function compareNumbers(op: "==" | "!=" | "<" | "<=" | ">" | ">=", left: number, right: number): boolean {
  switch (op) {
    case "==":
      return left === right;
    case "!=":
      return left !== right;
    case "<":
      return left < right;
    case "<=":
      return left <= right;
    case ">":
      return left > right;
    case ">=":
      return left >= right;
  }
}

function entityInZone(
  entity: GameModelEntitySnapshot,
  zone: GameModelZone,
  map: GameModelMap,
): boolean {
  if (entity.zoneId !== undefined) return entity.zoneId === zone.id;
  if (entity.x === undefined || entity.y === undefined) return false;
  if (!Number.isFinite(entity.x) || !Number.isFinite(entity.y)) return false;
  const cellX = Math.floor(entity.x / map.cellWidth);
  const cellY = Math.floor(entity.y / map.cellHeight);
  return (
    cellX >= zone.x &&
    cellX < zone.x + zone.width &&
    cellY >= zone.y &&
    cellY < zone.y + zone.height
  );
}

/**
 * Детерминированная оценка условия модели по снимку состояния.
 * Отсутствующие счётчики/переменные считаются нулевыми; objectives — из context.objectives.
 */
export function evaluateGameModelCondition(
  condition: GameModelCondition,
  context: GameModelEvaluationContext,
  model: GameModel,
  mission: GameModelMission,
): boolean {
  const map = Object.hasOwn(model.maps, mission.mapId) ? model.maps[mission.mapId] : undefined;
  const entities = context.entities ?? [];
  const ownNumber = (record: Record<string, number> | undefined, key: string): number =>
    record !== undefined && Object.hasOwn(record, key) ? record[key]! : 0;
  const ownStatus = (key: string): GameModelObjectiveStatus | undefined =>
    context.objectives !== undefined && Object.hasOwn(context.objectives, key)
      ? context.objectives[key]
      : undefined;
  switch (condition.kind) {
    case "entityDefeated": {
      const count = entities.filter(
        (entity) =>
          !entity.alive &&
          (condition.faction === undefined || entity.faction === condition.faction) &&
          (condition.entityType === undefined || entity.type === condition.entityType),
      ).length;
      return count >= condition.count;
    }
    case "entityAlive": {
      const count = entities.filter(
        (entity) =>
          entity.alive &&
          (condition.faction === undefined || entity.faction === condition.faction) &&
          (condition.entityType === undefined || entity.type === condition.entityType) &&
          (condition.placementId === undefined || entity.id === condition.placementId),
      ).length;
      return count >= condition.atLeast;
    }
    case "entityInZone": {
      const zone = map?.zones.find((candidate) => candidate.id === condition.zoneId);
      if (!map || !zone) return false;
      const count = entities.filter(
        (entity) =>
          entity.alive &&
          (condition.faction === undefined || entity.faction === condition.faction) &&
          (condition.entityType === undefined || entity.type === condition.entityType) &&
          entityInZone(entity, zone, map),
      ).length;
      return count >= condition.atLeast;
    }
    case "resourceAtLeast":
      return ownNumber(context.resources, condition.resource) >= condition.amount;
    case "resourceCollected":
      return ownNumber(context.collectedResources, condition.resource) >= condition.amount;
    case "entitiesBuilt": {
      const count = entities.filter(
        (entity) =>
          entity.built === true &&
          (condition.entityType === undefined || entity.type === condition.entityType) &&
          (condition.entityKind === "any" || entity.kind === condition.entityKind) &&
          (condition.faction === undefined || entity.faction === condition.faction),
      ).length;
      return count >= condition.count;
    }
    case "timeElapsed":
      return (context.elapsedMs ?? 0) >= condition.ms;
    case "variable": {
      const value = ownNumber(context.variables, condition.name);
      return compareNumbers(condition.op, value, condition.value);
    }
    case "objectiveComplete":
      return ownStatus(condition.objectiveId) === "complete";
    case "objectiveFailed":
      return ownStatus(condition.objectiveId) === "failed";
    case "allOf":
      return condition.conditions.every((child) =>
        evaluateGameModelCondition(child, context, model, mission),
      );
    case "anyOf":
      return condition.conditions.some((child) =>
        evaluateGameModelCondition(child, context, model, mission),
      );
    case "not":
      return !evaluateGameModelCondition(condition.condition, context, model, mission);
  }
}

/** Последовательно вычисляет статусы целей миссии (условия целей могут ссылаться только на предыдущие). */
export function evaluateGameModelObjectives(
  model: GameModel,
  mission: GameModelMission,
  context: GameModelEvaluationContext,
): Record<string, GameModelObjectiveStatus> {
  const statuses: Record<string, GameModelObjectiveStatus> = { ...(context.objectives ?? {}) };
  for (const objective of mission.objectives) {
    const evalContext = { ...context, objectives: statuses };
    if (
      objective.failCondition !== undefined &&
      evaluateGameModelCondition(objective.failCondition, evalContext, model, mission)
    ) {
      statuses[objective.id] = "failed";
    } else if (evaluateGameModelCondition(objective.condition, evalContext, model, mission)) {
      statuses[objective.id] = "complete";
    } else if (statuses[objective.id] !== "failed") {
      statuses[objective.id] = "pending";
    }
  }
  return statuses;
}

/** Проверяет условие спавна/волны; manual-триггер всегда false (запускается вызывающим кодом). */
export function evaluateGameModelSpawnTrigger(
  trigger: GameModelSpawnTrigger,
  context: GameModelEvaluationContext,
  model: GameModel,
  mission: GameModelMission,
): boolean {
  if (trigger.kind === "manual") return false;
  if (trigger.kind === "time") return (context.elapsedMs ?? 0) >= trigger.atMs;
  return evaluateGameModelCondition(trigger.condition, context, model, mission);
}

/** Оценка миссии: цели, победа/поражение (поражение приоритетнее победы). */
export function evaluateGameModelMission(
  model: GameModel,
  missionId: string,
  context: GameModelEvaluationContext = {},
): GameModelMissionEvaluation {
  const mission = Object.hasOwn(model.missions, missionId)
    ? model.missions[missionId]
    : undefined;
  if (!mission) {
    throw new Error(`Unknown mission '${missionId}' in game model '${model.game}'`);
  }
  const objectives = evaluateGameModelObjectives(model, mission, context);
  const evalContext: GameModelEvaluationContext = { ...context, objectives };
  const victoryConditions = mission.victory.conditions.map((condition) =>
    evaluateGameModelCondition(condition, evalContext, model, mission),
  );
  const defeatConditions = mission.defeat.conditions.map((condition) =>
    evaluateGameModelCondition(condition, evalContext, model, mission),
  );
  const victory =
    mission.victory.mode === "all"
      ? victoryConditions.every(Boolean)
      : victoryConditions.some(Boolean);
  const defeat =
    mission.defeat.mode === "all"
      ? defeatConditions.every(Boolean)
      : defeatConditions.some(Boolean);
  const status = defeat ? "defeat" : victory ? "victory" : "pending";
  return {
    missionId,
    objectives,
    victory,
    defeat,
    status,
    victoryConditions,
    defeatConditions,
  };
}

/**
 * Начальный контекст оценки: ресурсы из initial, пустые objectives (отсутствующий
 * статус = pending). Если передан missionId — переменные миссии и все её цели pending.
 */
export function createInitialGameModelContext(
  model: GameModel,
  missionId?: string,
): GameModelEvaluationContext {
  let variables: Record<string, number> = {};
  let objectives: Record<string, GameModelObjectiveStatus> = {};
  let missionResources: Record<string, number> | undefined;
  if (missionId !== undefined) {
    const mission = Object.hasOwn(model.missions, missionId)
      ? model.missions[missionId]
      : undefined;
    if (!mission) {
      throw new Error(`Unknown mission '${missionId}' in game model '${model.game}'`);
    }
    variables = { ...mission.variables };
    objectives = Object.fromEntries(mission.objectives.map((objective) => [objective.id, "pending"]));
    missionResources = mission.resources;
  }
  const resources: Record<string, number> = {};
  for (const [id, resource] of Object.entries(model.resources)) {
    resources[id] =
      missionResources !== undefined && Object.hasOwn(missionResources, id)
        ? missionResources[id]!
        : resource.initial;
  }
  return {
    elapsedMs: 0,
    variables,
    resources,
    collectedResources: {},
    entities: [],
    objectives,
  };
}


