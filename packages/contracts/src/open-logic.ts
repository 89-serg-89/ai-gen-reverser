// Этап 17.3: открытые функции игровой логики (поток меню/миссий, ввод и выделение,
// камера/карта, HUD) и скриптовые сценарии сверки с эталоном (кадры/состояние).
// Модуль браузерно-безопасен (только zod): его импортируют Runtime, Extractor и тесты.

import { z } from "zod";

export const OPEN_LOGIC_FORMAT = "open-logic" as const;
export const OPEN_LOGIC_SCHEMA_VERSION = 1 as const;

export const OPEN_LOGIC_MAX_FRAMES = 60_000;
export const OPEN_LOGIC_MAX_EVENTS = 512;
export const OPEN_LOGIC_MAX_CHECKPOINTS = 64;
export const OPEN_LOGIC_MAX_SCENARIOS = 16;
export const OPEN_LOGIC_MAX_COORDINATE = 1_000_000;
export const OPEN_LOGIC_MAX_RESOURCES = 128;
export const OPEN_LOGIC_MAX_ENTITIES = 256;
export const OPEN_LOGIC_MAX_PRODUCTION = 256;
export const OPEN_LOGIC_MAX_SPAWNS = 64;
export const OPEN_LOGIC_MAX_COOLDOWN_MS = 10_000_000;
export const OPEN_LOGIC_MAX_NEXT_SPAWN_MS = 10_000_000_000;
export const OPEN_LOGIC_MAX_MISSION_SCRIPTS = 64;
export const OPEN_LOGIC_MAX_MESSAGES = 32;
export const OPEN_LOGIC_MAX_VARIABLES = 128;
export const OPEN_LOGIC_MAX_VARIABLE_VALUE = 1_000_000_000;
/** Верхняя граница времени миссии в снимках/состоянии (≈31.7 года). */
export const OPEN_LOGIC_MAX_MISSION_TIME_MS = 1_000_000_000_000;

export const OPEN_LOGIC_PHASES = [
  "title",
  "menu",
  "select",
  "briefing",
  "level",
  "pause",
  "victory",
  "defeat",
] as const;
export type OpenLogicPhase = (typeof OPEN_LOGIC_PHASES)[number];

export const OPEN_LOGIC_SUBSYSTEMS = [
  "menu-flow",
  "input-selection",
  "camera-map",
  "hud",
  "movement-orders",
  "combat",
  "economy-build",
  "enemy-ai",
  "mission-scripts",
] as const;
export type OpenLogicSubsystem = (typeof OPEN_LOGIC_SUBSYSTEMS)[number];

export const OPEN_LOGIC_BUTTONS = ["up", "down", "left", "right", "a", "b", "c", "start"] as const;
export type OpenLogicButton = (typeof OPEN_LOGIC_BUTTONS)[number];

export const OPEN_LOGIC_OBJECTIVE_STATUSES = ["pending", "complete", "failed"] as const;
export type OpenLogicObjectiveStatus = (typeof OPEN_LOGIC_OBJECTIVE_STATUSES)[number];

export const OPEN_LOGIC_ORDER_KINDS = ["move", "attack", "hold", "stop"] as const;
export type OpenLogicOrderKind = (typeof OPEN_LOGIC_ORDER_KINDS)[number];

export const identifierSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "must contain only letters, digits, '.', '_' or '-'");

const textSchema = z.string().min(1).max(160);
const lineSchema = z.string().min(1).max(256);
const coordinateSchema = z.number().int().min(0).max(OPEN_LOGIC_MAX_COORDINATE);
const entityCoordinateSchema = z.number().finite().min(0).max(OPEN_LOGIC_MAX_COORDINATE);
const nonNegativeInt = z.number().int().min(0);

const resourceValueSchema = z.number().int().min(-1_000_000_000).max(1_000_000_000);
const variableValueSchema = z
  .number()
  .finite()
  .min(-OPEN_LOGIC_MAX_VARIABLE_VALUE)
  .max(OPEN_LOGIC_MAX_VARIABLE_VALUE);

const resourcesRecordSchema = z
  .record(identifierSchema, resourceValueSchema)
  .superRefine((resources, ctx) => {
    if (Object.keys(resources).length > OPEN_LOGIC_MAX_RESOURCES) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `resources declares more than ${OPEN_LOGIC_MAX_RESOURCES} entries`,
      });
    }
  });

const variablesRecordSchema = z
  .record(identifierSchema, variableValueSchema)
  .superRefine((variables, ctx) => {
    if (Object.keys(variables).length > OPEN_LOGIC_MAX_VARIABLES) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `variables declares more than ${OPEN_LOGIC_MAX_VARIABLES} entries`,
      });
    }
  });

const messagesSchema = z.array(lineSchema).max(OPEN_LOGIC_MAX_MESSAGES);

export const openLogicPointSchema = z
  .object({
    x: coordinateSchema,
    y: coordinateSchema,
  })
  .strict();
export type OpenLogicPoint = z.output<typeof openLogicPointSchema>;

export const openLogicButtonSchema = z.enum(OPEN_LOGIC_BUTTONS);

export const openLogicInputEventSchema = z
  .object({
    frame: nonNegativeInt.max(OPEN_LOGIC_MAX_FRAMES - 1),
    buttons: z.array(openLogicButtonSchema).max(8),
  })
  .strict();

export const openLogicResourceHudSchema = z
  .object({
    id: identifierSchema,
    label: z.string().min(1).max(120),
    value: z.number().int().min(-1_000_000_000).max(1_000_000_000),
    max: z.number().int().min(0).max(1_000_000_000).optional(),
  })
  .strict();

export const openLogicObjectiveHudSchema = z
  .object({
    id: identifierSchema,
    title: z.string().min(1).max(512).optional(),
    status: z.enum(OPEN_LOGIC_OBJECTIVE_STATUSES),
  })
  .strict();

export const openLogicHudSchema = z
  .object({
    title: textSchema,
    missionName: textSchema,
    selectedLabel: textSchema.nullable(),
    resources: z.array(openLogicResourceHudSchema).max(128),
    objectives: z.array(openLogicObjectiveHudSchema).max(64),
    lines: z.array(lineSchema).max(64),
  })
  .strict();
export type OpenLogicHud = z.output<typeof openLogicHudSchema>;

/** Приказ сущности: движение в точку, атака цели, удержание или стоп. */
export const openLogicOrderSchema = z
  .object({
    kind: z.enum(OPEN_LOGIC_ORDER_KINDS),
    x: entityCoordinateSchema.optional(),
    y: entityCoordinateSchema.optional(),
    targetId: identifierSchema.optional(),
  })
  .strict()
  .superRefine((order, ctx) => {
    if (order.kind === "move") {
      if (order.x === undefined || order.y === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [],
          message: "move order requires x and y",
        });
      }
      if (order.targetId !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["targetId"],
          message: "move order must not have targetId",
        });
      }
    } else if (order.kind === "attack") {
      if (order.targetId === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["targetId"],
          message: "attack order requires targetId",
        });
      }
      if (order.x !== undefined || order.y !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [],
          message: "attack order must not have x/y",
        });
      }
    } else if (
      order.x !== undefined ||
      order.y !== undefined ||
      order.targetId !== undefined
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [],
        message: `${order.kind} order must not have x, y or targetId`,
      });
    }
  });
export type OpenLogicOrder = z.output<typeof openLogicOrderSchema>;

export const openLogicEntityStateSchema = z
  .object({
    id: identifierSchema,
    type: identifierSchema,
    kind: z.enum(["unit", "building"]),
    name: textSchema.optional(),
    faction: z.enum(["player", "enemy", "neutral"]),
    x: entityCoordinateSchema,
    y: entityCoordinateSchema,
    width: z.number().int().min(1).max(32_768),
    height: z.number().int().min(1).max(32_768),
    alive: z.boolean(),
    hp: z.number().int().min(0).max(1_000_000_000),
    maxHp: z.number().int().min(1).max(1_000_000_000),
    /** Произведена/построена в ходе миссии (для условия entitiesBuilt). */
    built: z.boolean().default(false),
    order: openLogicOrderSchema.nullable().default(null),
    cooldownMs: z.number().int().min(0).max(OPEN_LOGIC_MAX_COOLDOWN_MS).default(0),
  })
  .strict()
  .superRefine((entity, ctx) => {
    if (entity.hp > entity.maxHp) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["hp"],
        message: `hp ${entity.hp} must not exceed maxHp ${entity.maxHp}`,
      });
    }
    if (entity.alive !== (entity.hp > 0)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["alive"],
        message: "alive must equal hp > 0",
      });
    }
  });
export type OpenLogicEntityState = z.output<typeof openLogicEntityStateSchema>;

export const openLogicProductionEntrySchema = z
  .object({
    id: identifierSchema,
    producerId: identifierSchema,
    type: identifierSchema,
    kind: z.enum(["unit", "building"]),
    progressMs: nonNegativeInt.max(10_000_000),
    buildTimeMs: nonNegativeInt.max(10_000_000),
  })
  .strict();
export type OpenLogicProductionEntry = z.output<typeof openLogicProductionEntrySchema>;

export const openLogicSpawnStateSchema = z
  .object({
    waves: nonNegativeInt.max(1000),
    nextMs: nonNegativeInt.max(OPEN_LOGIC_MAX_NEXT_SPAWN_MS).nullable(),
  })
  .strict();
export type OpenLogicSpawnState = z.output<typeof openLogicSpawnStateSchema>;

const spawnStatesRecordSchema = z
  .record(identifierSchema, openLogicSpawnStateSchema)
  .superRefine((record, ctx) => {
    if (Object.keys(record).length > OPEN_LOGIC_MAX_SPAWNS) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `spawns declares more than ${OPEN_LOGIC_MAX_SPAWNS} entries`,
      });
    }
  });

export const openLogicScriptStateSchema = z
  .object({
    runs: nonNegativeInt.max(1000),
    nextMs: nonNegativeInt.max(OPEN_LOGIC_MAX_NEXT_SPAWN_MS).nullable(),
  })
  .strict();
export type OpenLogicScriptState = z.output<typeof openLogicScriptStateSchema>;

const scriptStatesRecordSchema = z
  .record(identifierSchema, openLogicScriptStateSchema)
  .superRefine((record, ctx) => {
    if (Object.keys(record).length > OPEN_LOGIC_MAX_MISSION_SCRIPTS) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `scripts declares more than ${OPEN_LOGIC_MAX_MISSION_SCRIPTS} entries`,
      });
    }
  });

const nonNegativeResourcesRecordSchema = z
  .record(identifierSchema, resourceValueSchema)
  .superRefine((resources, ctx) => {
    if (Object.keys(resources).length > OPEN_LOGIC_MAX_RESOURCES) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `collectedResources declares more than ${OPEN_LOGIC_MAX_RESOURCES} entries`,
      });
    }
    for (const [id, value] of Object.entries(resources)) {
      if (value < 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [id],
          message: "collected resource must be non-negative",
        });
      }
    }
  });

export const openLogicInitialEntitySchema = z
  .object({
    id: identifierSchema.optional(),
    type: identifierSchema,
    x: entityCoordinateSchema.optional(),
    y: entityCoordinateSchema.optional(),
    cell: z
      .object({
        x: z.number().int().min(0).max(255),
        y: z.number().int().min(0).max(255),
      })
      .strict()
      .optional(),
    hp: z.number().int().min(1).max(1_000_000_000).optional(),
    /** Переопределение фракции для сценарных сущностей (по умолчанию из модели). */
    faction: z.enum(["player", "enemy", "neutral"]).optional(),
    order: openLogicOrderSchema.optional(),
  })
  .strict()
  .superRefine((entity, ctx) => {
    const hasXY = entity.x !== undefined || entity.y !== undefined;
    const forms = (hasXY ? 1 : 0) + (entity.cell ? 1 : 0);
    if (forms !== 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [],
        message: "initial entity requires exactly one positioning form: x+y or cell",
      });
    }
    if ((entity.x === undefined) !== (entity.y === undefined)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [],
        message: "initial entity x and y must be specified together",
      });
    }
  });
export type OpenLogicInitialEntity = z.output<typeof openLogicInitialEntitySchema>;

export const openLogicInitialProductionSchema = z
  .object({
    producerId: identifierSchema,
    type: identifierSchema,
  })
  .strict();
export type OpenLogicInitialProduction = z.output<typeof openLogicInitialProductionSchema>;

export const openLogicEntityExpectationSchema = z
  .object({
    id: identifierSchema,
    type: identifierSchema.optional(),
    kind: z.enum(["unit", "building"]).optional(),
    faction: z.enum(["player", "enemy", "neutral"]).optional(),
    alive: z.boolean().optional(),
    hp: z.number().int().min(0).max(1_000_000_000).optional(),
    x: entityCoordinateSchema.optional(),
    y: entityCoordinateSchema.optional(),
    built: z.boolean().optional(),
    order: openLogicOrderSchema.nullable().optional(),
    cooldownMs: z.number().int().min(0).max(OPEN_LOGIC_MAX_COOLDOWN_MS).optional(),
  })
  .strict();
export type OpenLogicEntityExpectation = z.output<typeof openLogicEntityExpectationSchema>;

export const openLogicStateSchema = z
  .object({
    phase: z.enum(OPEN_LOGIC_PHASES),
    optionIndex: nonNegativeInt.max(63),
    missionIndex: nonNegativeInt.max(63),
    missionId: identifierSchema.nullable(),
    selectedEntityId: identifierSchema.nullable(),
    cursor: openLogicPointSchema,
    camera: openLogicPointSchema,
    resources: resourcesRecordSchema,
    missionTimeMs: nonNegativeInt.max(OPEN_LOGIC_MAX_MISSION_TIME_MS),
    hud: openLogicHudSchema,
    entities: z.array(openLogicEntityStateSchema).max(OPEN_LOGIC_MAX_ENTITIES).default([]),
    production: z.array(openLogicProductionEntrySchema).max(OPEN_LOGIC_MAX_PRODUCTION).default([]),
    spawns: spawnStatesRecordSchema.default({}),
    collectedResources: nonNegativeResourcesRecordSchema.default({}),
    /** Этап 17.5: переменные миссии (из mission.variables и скриптов setVariable). */
    variables: variablesRecordSchema.default({}),
    /** Этап 17.5: сообщения скриптов миссии (последние до 32). */
    messages: messagesSchema.default([]),
    /** Этап 17.5: состояние выполнения скриптов миссии по id. */
    scripts: scriptStatesRecordSchema.default({}),
  })
  .strict();
export type OpenLogicState = z.output<typeof openLogicStateSchema>;

/**
 * Этап 18.1: полное сериализуемое состояние `OpenLogicSession` для save/load
 * (`remake-save-state` в режиме open-logic). Помимо `OpenLogicState` хранит
 * внутренние счётчики и накопители, чтобы продолжение после загрузки было
 * детерминированным (пути/кэш пересчитываются заново).
 */
export const openLogicSessionMaxSeq = 1_000_000_000;
export const openLogicSessionStateSchema = z
  .object({
    rules: z.enum(["auto", "manual"]),
    state: openLogicStateSchema,
    previousInputMask: z.number().int().min(0).max(0xff),
    levelFrame: nonNegativeInt.max(1_000_000_000),
    nextProductionSeq: z.number().int().min(1).max(openLogicSessionMaxSeq),
    nextBuiltSeq: z.number().int().min(1).max(openLogicSessionMaxSeq),
    nextSpawnSeq: z.number().int().min(1).max(openLogicSessionMaxSeq),
    incomeAccumulators: z
      .record(identifierSchema, z.number().int().min(0).max(Number.MAX_SAFE_INTEGER))
      .superRefine((accumulators, ctx) => {
        if (Object.keys(accumulators).length > OPEN_LOGIC_MAX_RESOURCES) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `incomeAccumulators declares more than ${OPEN_LOGIC_MAX_RESOURCES} entries`,
          });
        }
      }),
  })
  .strict();
export type OpenLogicSessionState = z.output<typeof openLogicSessionStateSchema>;

const openLogicPointExpectationSchema = openLogicPointSchema.partial().strict();

const openLogicHudExpectationSchema = z
  .object({
    title: textSchema.optional(),
    missionName: textSchema.optional(),
    selectedLabel: textSchema.nullable().optional(),
    resources: z.array(openLogicResourceHudSchema).max(128).optional(),
    objectives: z.array(openLogicObjectiveHudSchema).max(64).optional(),
    lines: z.array(lineSchema).max(64).optional(),
  })
  .strict();

export const openLogicStateExpectationSchema = z
  .object({
    phase: z.enum(OPEN_LOGIC_PHASES).optional(),
    optionIndex: nonNegativeInt.max(63).optional(),
    missionIndex: nonNegativeInt.max(63).optional(),
    missionId: identifierSchema.nullable().optional(),
    selectedEntityId: identifierSchema.nullable().optional(),
    cursor: openLogicPointExpectationSchema.optional(),
    camera: openLogicPointExpectationSchema.optional(),
    resources: resourcesRecordSchema.optional(),
    missionTimeMs: nonNegativeInt.max(OPEN_LOGIC_MAX_MISSION_TIME_MS).optional(),
    hud: openLogicHudExpectationSchema.optional(),
    entities: z.array(openLogicEntityExpectationSchema).max(OPEN_LOGIC_MAX_ENTITIES).optional(),
    entityCount: nonNegativeInt.max(OPEN_LOGIC_MAX_ENTITIES).optional(),
    production: z.array(openLogicProductionEntrySchema).max(OPEN_LOGIC_MAX_PRODUCTION).optional(),
    spawns: spawnStatesRecordSchema.optional(),
    collectedResources: nonNegativeResourcesRecordSchema.optional(),
    variables: variablesRecordSchema.optional(),
    messages: messagesSchema.optional(),
    scripts: scriptStatesRecordSchema.optional(),
  })
  .strict();
export type OpenLogicStateExpectation = z.output<typeof openLogicStateExpectationSchema>;

export const openLogicCheckpointSchema = z
  .object({
    id: identifierSchema.optional(),
    frame: nonNegativeInt.max(OPEN_LOGIC_MAX_FRAMES - 1),
    expected: openLogicStateExpectationSchema,
    /** Сверять кадр checkpoint с эталоном (оракулом); по умолчанию true. */
    checkFrame: z.boolean().default(true),
    /** Порог совпадения кадров 0..1 (по умолчанию 0.99). */
    minMatchRatio: z.number().min(0).max(1).default(0.99),
  })
  .strict();
export type OpenLogicCheckpoint = z.output<typeof openLogicCheckpointSchema>;

export const openLogicInitialStateSchema = z
  .object({
    phase: z.enum(OPEN_LOGIC_PHASES).optional(),
    optionIndex: nonNegativeInt.max(63).optional(),
    missionIndex: nonNegativeInt.max(63).optional(),
    cursor: openLogicPointSchema.optional(),
    selectedEntityId: identifierSchema.nullable().optional(),
    missionTimeMs: nonNegativeInt.max(OPEN_LOGIC_MAX_MISSION_TIME_MS).optional(),
    resources: resourcesRecordSchema.optional(),
    variables: variablesRecordSchema.optional(),
    collectedResources: nonNegativeResourcesRecordSchema.optional(),
    entities: z.array(openLogicInitialEntitySchema).max(OPEN_LOGIC_MAX_ENTITIES).optional(),
    production: z.array(openLogicInitialProductionSchema).max(OPEN_LOGIC_MAX_PRODUCTION).optional(),
  })
  .strict();
export type OpenLogicInitialState = z.output<typeof openLogicInitialStateSchema>;

export const openLogicViewportSchema = z
  .object({
    width: z.number().int().min(8).max(1024),
    height: z.number().int().min(8).max(1024),
  })
  .strict();
const viewportSchema = openLogicViewportSchema;

export const openLogicScenarioConfigSchema = z
  .object({
    id: identifierSchema,
    frames: z.number().int().min(1).max(OPEN_LOGIC_MAX_FRAMES),
    region: z.enum(["ntsc", "pal"]).default("ntsc"),
    viewport: viewportSchema.default({ width: 320, height: 224 }),
    /** Этап 17.5: авто-проверка victory/defeat в level (auto) или только finishMission/скрипты (manual). */
    rules: z.enum(["auto", "manual"]).default("auto"),
    initialState: openLogicInitialStateSchema.optional(),
    events: z.array(openLogicInputEventSchema).max(OPEN_LOGIC_MAX_EVENTS).default([]),
    checkpoints: z.array(openLogicCheckpointSchema).min(1).max(OPEN_LOGIC_MAX_CHECKPOINTS),
  })
  .strict()
  .superRefine((scenario, ctx) => {
    let previousEventFrame = -1;
    scenario.events.forEach((event, index) => {
      if (event.frame >= scenario.frames) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["events", index, "frame"],
          message: `event frame must be in 0..${scenario.frames - 1}`,
        });
      }
      if (event.frame <= previousEventFrame) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["events", index, "frame"],
          message: "events must have strictly increasing unique frames",
        });
      }
      if (new Set(event.buttons).size !== event.buttons.length) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["events", index, "buttons"],
          message: "buttons must not contain duplicates",
        });
      }
      previousEventFrame = event.frame;
    });
    const ids = new Set<string>();
    const frames = new Set<number>();
    scenario.checkpoints.forEach((checkpoint, index) => {
      if (checkpoint.id !== undefined) {
        if (ids.has(checkpoint.id)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["checkpoints", index, "id"],
            message: `duplicate checkpoint id '${checkpoint.id}'`,
          });
        }
        ids.add(checkpoint.id);
      }
      if (frames.has(checkpoint.frame)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["checkpoints", index, "frame"],
          message: `duplicate checkpoint frame ${checkpoint.frame}`,
        });
      }
      frames.add(checkpoint.frame);
      if (checkpoint.frame >= scenario.frames) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["checkpoints", index, "frame"],
          message: `checkpoint frame must be in 0..${scenario.frames - 1}`,
        });
      }
    });
  });
export type OpenLogicScenarioConfig = z.output<typeof openLogicScenarioConfigSchema>;

export const openLogicConfigSchema = z
  .object({
    scenarios: z.array(openLogicScenarioConfigSchema).min(1).max(OPEN_LOGIC_MAX_SCENARIOS),
  })
  .strict()
  .superRefine((config, ctx) => {
    const ids = new Set<string>();
    config.scenarios.forEach((scenario, index) => {
      if (ids.has(scenario.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["scenarios", index, "id"],
          message: `duplicate scenario id '${scenario.id}'`,
        });
      }
      ids.add(scenario.id);
    });
  });
export type OpenLogicConfig = z.output<typeof openLogicConfigSchema>;

export const openLogicFrameCheckSchema = z
  .object({
    compared: z.boolean(),
    passed: z.boolean(),
    minMatchRatio: z.number().min(0).max(1),
    matchRatio: z.number().min(0).max(1).optional(),
    width: z.number().int().min(1).max(4096).optional(),
    height: z.number().int().min(1).max(4096).optional(),
    error: z.string().min(1).max(512).optional(),
  })
  .strict();
export type OpenLogicFrameCheck = z.output<typeof openLogicFrameCheckSchema>;

export const openLogicCheckpointReportSchema = z
  .object({
    id: identifierSchema.optional(),
    frame: nonNegativeInt,
    state: openLogicStateSchema,
    statePassed: z.boolean(),
    mismatches: z.array(z.string().min(1).max(512)).max(64),
    frameCheck: openLogicFrameCheckSchema,
  })
  .strict();
export type OpenLogicCheckpointReport = z.output<typeof openLogicCheckpointReportSchema>;

export const openLogicReportSchema = z
  .object({
    schemaVersion: z.literal(OPEN_LOGIC_SCHEMA_VERSION),
    format: z.literal(OPEN_LOGIC_FORMAT),
    game: identifierSchema,
    scenarioId: identifierSchema,
    passed: z.boolean(),
    checkpoints: z.array(openLogicCheckpointReportSchema).min(1).max(OPEN_LOGIC_MAX_CHECKPOINTS),
    warnings: z.array(z.string().min(1).max(512)).max(64),
  })
  .strict()
  .superRefine((report, ctx) => {
    const frames = new Set<number>();
    for (const [index, checkpoint] of report.checkpoints.entries()) {
      if (frames.has(checkpoint.frame)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["checkpoints", index, "frame"],
          message: `duplicate checkpoint frame ${checkpoint.frame}`,
        });
      }
      frames.add(checkpoint.frame);
      if (checkpoint.statePassed !== (checkpoint.mismatches.length === 0)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["checkpoints", index, "statePassed"],
          message: "statePassed must match absence of mismatches",
        });
      }
    }
    const expected = report.checkpoints.every(
      (checkpoint) => checkpoint.statePassed && checkpoint.frameCheck.passed,
    );
    if (report.passed !== expected) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["passed"],
        message: "passed must equal all checkpoint state and frame checks",
      });
    }
  });
export type OpenLogicReport = z.output<typeof openLogicReportSchema>;

export class OpenLogicValidationError extends Error {
  readonly issues: string[];
  constructor(issues: string[]) {
    super(`Invalid open-logic document: ${issues.join("; ")}`);
    this.name = "OpenLogicValidationError";
    this.issues = issues;
  }
}

function formatIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const path = issue.path.length > 0 ? issue.path.join(".") : "(root)";
    return `${path}: ${issue.message}`;
  });
}

export function validateOpenLogicConfig(input: unknown): OpenLogicConfig {
  const parsed = openLogicConfigSchema.safeParse(input);
  if (!parsed.success) throw new OpenLogicValidationError(formatIssues(parsed.error));
  return parsed.data;
}

export function validateOpenLogicScenario(input: unknown): OpenLogicScenarioConfig {
  const parsed = openLogicScenarioConfigSchema.safeParse(input);
  if (!parsed.success) throw new OpenLogicValidationError(formatIssues(parsed.error));
  return parsed.data;
}

export function validateOpenLogicState(input: unknown): OpenLogicState {
  const parsed = openLogicStateSchema.safeParse(input);
  if (!parsed.success) throw new OpenLogicValidationError(formatIssues(parsed.error));
  return parsed.data;
}

export function validateOpenLogicSessionState(input: unknown): OpenLogicSessionState {
  const parsed = openLogicSessionStateSchema.safeParse(input);
  if (!parsed.success) throw new OpenLogicValidationError(formatIssues(parsed.error));
  return parsed.data;
}

export function validateOpenLogicOrder(input: unknown): OpenLogicOrder {
  const parsed = openLogicOrderSchema.safeParse(input);
  if (!parsed.success) throw new OpenLogicValidationError(formatIssues(parsed.error));
  return parsed.data;
}

export function validateOpenLogicInitialState(input: unknown): OpenLogicInitialState {
  const parsed = openLogicInitialStateSchema.safeParse(input);
  if (!parsed.success) throw new OpenLogicValidationError(formatIssues(parsed.error));
  return parsed.data;
}

export function validateOpenLogicViewport(input: unknown): { width: number; height: number } {
  const parsed = openLogicViewportSchema.safeParse(input);
  if (!parsed.success) throw new OpenLogicValidationError(formatIssues(parsed.error));
  return parsed.data;
}

export function validateOpenLogicReport(input: unknown): OpenLogicReport {
  const parsed = openLogicReportSchema.safeParse(input);
  if (!parsed.success) throw new OpenLogicValidationError(formatIssues(parsed.error));
  return parsed.data;
}
