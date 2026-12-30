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

export const OPEN_LOGIC_SUBSYSTEMS = ["menu-flow", "input-selection", "camera-map", "hud"] as const;
export type OpenLogicSubsystem = (typeof OPEN_LOGIC_SUBSYSTEMS)[number];

export const OPEN_LOGIC_BUTTONS = ["up", "down", "left", "right", "a", "b", "c", "start"] as const;
export type OpenLogicButton = (typeof OPEN_LOGIC_BUTTONS)[number];

export const OPEN_LOGIC_OBJECTIVE_STATUSES = ["pending", "complete", "failed"] as const;
export type OpenLogicObjectiveStatus = (typeof OPEN_LOGIC_OBJECTIVE_STATUSES)[number];

const identifierSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "must contain only letters, digits, '.', '_' or '-'");

const textSchema = z.string().min(1).max(160);
const lineSchema = z.string().min(1).max(256);
const coordinateSchema = z.number().int().min(0).max(OPEN_LOGIC_MAX_COORDINATE);
const nonNegativeInt = z.number().int().min(0);

const resourceValueSchema = z.number().int().min(-1_000_000_000).max(1_000_000_000);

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
    missionTimeMs: nonNegativeInt,
    hud: openLogicHudSchema,
  })
  .strict();
export type OpenLogicState = z.output<typeof openLogicStateSchema>;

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
    missionTimeMs: nonNegativeInt.optional(),
    hud: openLogicHudExpectationSchema.optional(),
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
    missionTimeMs: nonNegativeInt.optional(),
    resources: resourcesRecordSchema.optional(),
  })
  .strict();
export type OpenLogicInitialState = z.output<typeof openLogicInitialStateSchema>;

const viewportSchema = z
  .object({
    width: z.number().int().min(8).max(1024),
    height: z.number().int().min(8).max(1024),
  })
  .strict();

export const openLogicScenarioConfigSchema = z
  .object({
    id: identifierSchema,
    frames: z.number().int().min(1).max(OPEN_LOGIC_MAX_FRAMES),
    region: z.enum(["ntsc", "pal"]).default("ntsc"),
    viewport: viewportSchema.default({ width: 320, height: 224 }),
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

export function validateOpenLogicReport(input: unknown): OpenLogicReport {
  const parsed = openLogicReportSchema.safeParse(input);
  if (!parsed.success) throw new OpenLogicValidationError(formatIssues(parsed.error));
  return parsed.data;
}
