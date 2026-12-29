// Этап 16.1: конфиг и манифест захвата потока экранов (титул → меню → выбор → брифинг → HUD → победа/поражение).
// Модуль браузерно-безопасен (только zod): его импортируют Extractor (захват) и Builder (сборка сцен пака).

import { z } from "zod";
import { REMAKE_SCREEN_PHASES } from "./remake-pack.js";

export const SCREEN_FLOW_SCHEMA_VERSION = 1 as const;
export const SCREEN_FLOW_FORMAT = "screen-flow" as const;
export const SCREEN_FLOW_MAX_FRAMES = 60_000;
export const SCREEN_FLOW_MAX_EVENTS = 512;
export const SCREEN_FLOW_MAX_CAPTURES = 16;

const identifierSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "must contain only letters, digits, '.', '_' or '-'");

const nonNegativeInt = z.number().int().min(0);

export const SCREEN_FLOW_BUTTONS = ["up", "down", "left", "right", "a", "b", "c", "start"] as const;
export type ScreenFlowButton = (typeof SCREEN_FLOW_BUTTONS)[number];

const screenFlowButtonSchema = z.enum(SCREEN_FLOW_BUTTONS);

export const screenFlowInputEventSchema = z
  .object({
    frame: nonNegativeInt.max(SCREEN_FLOW_MAX_FRAMES - 1),
    buttons: z.array(screenFlowButtonSchema).max(8),
  })
  .strict();

export const screenFlowOptionSchema = z
  .object({
    id: identifierSchema,
    label: z.string().min(1).max(120),
  })
  .strict();

export const screenFlowReferenceSchema = z
  .object({
    frame: nonNegativeInt.max(SCREEN_FLOW_MAX_FRAMES - 1),
    minMatchRatio: z.number().min(0).max(1).default(0.99),
  })
  .strict();

export const screenFlowCaptureConfigSchema = z
  .object({
    id: identifierSchema,
    kind: z.enum(REMAKE_SCREEN_PHASES),
    frame: nonNegativeInt.max(SCREEN_FLOW_MAX_FRAMES - 1),
    title: z.string().min(1).max(128).optional(),
    options: z.array(screenFlowOptionSchema).min(1).max(16).optional(),
    /** Кадр оракула для сверки (dev-only; в продукт попадает только метадата). */
    reference: screenFlowReferenceSchema.optional(),
  })
  .strict();

export const screenFlowConfigSchema = z
  .object({
    frames: z.number().int().min(1).max(SCREEN_FLOW_MAX_FRAMES),
    region: z.enum(["ntsc", "pal"]).default("ntsc"),
    events: z.array(screenFlowInputEventSchema).max(SCREEN_FLOW_MAX_EVENTS).default([]),
    captures: z.array(screenFlowCaptureConfigSchema).min(1).max(SCREEN_FLOW_MAX_CAPTURES),
  })
  .strict()
  .superRefine((value, ctx) => {
    let previousFrame = -1;
    for (const [index, event] of value.events.entries()) {
      if (event.frame <= previousFrame) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["events", index, "frame"],
          message: "events must have strictly increasing unique frames",
        });
      }
      if (event.frame >= value.frames) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["events", index, "frame"],
          message: `event frame must be in 0..${value.frames - 1}`,
        });
      }
      if (new Set(event.buttons).size !== event.buttons.length) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["events", index, "buttons"],
          message: "buttons must not contain duplicates",
        });
      }
      previousFrame = event.frame;
    }
    const ids = new Set<string>();
    const frames = new Set<number>();
    const phases = new Set<string>();
    for (const [index, capture] of value.captures.entries()) {
      if (ids.has(capture.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["captures", index, "id"],
          message: `duplicate capture id '${capture.id}'`,
        });
      }
      ids.add(capture.id);
      if (frames.has(capture.frame)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["captures", index, "frame"],
          message: `duplicate capture frame ${capture.frame}`,
        });
      }
      frames.add(capture.frame);
      if (phases.has(capture.kind)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["captures", index, "kind"],
          message: `duplicate screen phase '${capture.kind}'`,
        });
      }
      phases.add(capture.kind);
      if (capture.frame >= value.frames) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["captures", index, "frame"],
          message: `capture frame must be in 0..${value.frames - 1}`,
        });
      }
      if (capture.reference && capture.reference.frame >= value.frames) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["captures", index, "reference", "frame"],
          message: `reference frame must be in 0..${value.frames - 1}`,
        });
      }
      if (capture.options) {
        if (capture.kind !== "select") {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["captures", index, "options"],
            message: "options are only allowed on captures with kind 'select'",
          });
        }
        const optionIds = new Set<string>();
        for (const [optionIndex, option] of capture.options.entries()) {
          if (optionIds.has(option.id)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["captures", index, "options", optionIndex, "id"],
              message: `duplicate option id '${option.id}'`,
            });
          }
          optionIds.add(option.id);
        }
      }
    }
  });

export const screenFlowCaptureManifestSchema = z
  .object({
    id: identifierSchema,
    kind: z.enum(REMAKE_SCREEN_PHASES),
    frame: nonNegativeInt,
    width: z.number().int().min(8).max(1024),
    height: z.number().int().min(8).max(1024),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    asset: z
      .string()
      .min(1)
      .max(512)
      .regex(/^graphics\/screens\/[A-Za-z0-9][A-Za-z0-9._-]*\.png$/, "asset must be graphics/screens/<id>.png"),
    title: z.string().min(1).max(128).optional(),
    options: z.array(screenFlowOptionSchema).min(1).max(16).optional(),
    reference: screenFlowReferenceSchema.optional(),
  })
  .strict();

export const screenFlowManifestSchema = z
  .object({
    schemaVersion: z.literal(SCREEN_FLOW_SCHEMA_VERSION),
    format: z.literal(SCREEN_FLOW_FORMAT),
    game: identifierSchema,
    region: z.enum(["ntsc", "pal"]),
    frames: z.number().int().min(1).max(SCREEN_FLOW_MAX_FRAMES),
    cyclesPerFrame: z.number().int().min(1),
    events: z.array(screenFlowInputEventSchema).max(SCREEN_FLOW_MAX_EVENTS),
    captures: z.array(screenFlowCaptureManifestSchema).min(1).max(SCREEN_FLOW_MAX_CAPTURES),
    warnings: z.array(z.string().max(512)).max(64),
  })
  .strict()
  .superRefine((value, ctx) => {
    let previousFrame = -1;
    for (const [index, event] of value.events.entries()) {
      if (event.frame <= previousFrame) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["events", index, "frame"],
          message: "events must have strictly increasing unique frames",
        });
      }
      if (event.frame >= value.frames) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["events", index, "frame"],
          message: `event frame must be in 0..${value.frames - 1}`,
        });
      }
      if (new Set(event.buttons).size !== event.buttons.length) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["events", index, "buttons"],
          message: "buttons must not contain duplicates",
        });
      }
      previousFrame = event.frame;
    }
    const ids = new Set<string>();
    const frames = new Set<number>();
    const phases = new Set<string>();
    for (const [index, capture] of value.captures.entries()) {
      if (ids.has(capture.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["captures", index, "id"],
          message: `duplicate capture id '${capture.id}'`,
        });
      }
      ids.add(capture.id);
      if (frames.has(capture.frame)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["captures", index, "frame"],
          message: `duplicate capture frame ${capture.frame}`,
        });
      }
      frames.add(capture.frame);
      if (phases.has(capture.kind)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["captures", index, "kind"],
          message: `duplicate screen phase '${capture.kind}'`,
        });
      }
      phases.add(capture.kind);
      if (capture.frame >= value.frames) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["captures", index, "frame"],
          message: `capture frame must be in 0..${value.frames - 1}`,
        });
      }
      if (capture.reference && capture.reference.frame >= value.frames) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["captures", index, "reference", "frame"],
          message: `reference frame must be in 0..${value.frames - 1}`,
        });
      }
      if (capture.asset !== `graphics/screens/${capture.id}.png`) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["captures", index, "asset"],
          message: "asset path must match graphics/screens/<id>.png",
        });
      }
      if (capture.options) {
        if (capture.kind !== "select") {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["captures", index, "options"],
            message: "options are only allowed on captures with kind 'select'",
          });
        }
        const optionIds = new Set<string>();
        for (const [optionIndex, option] of capture.options.entries()) {
          if (optionIds.has(option.id)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["captures", index, "options", optionIndex, "id"],
              message: `duplicate option id '${option.id}'`,
            });
          }
          optionIds.add(option.id);
        }
      }
    }
  });

export type ScreenFlowInputEvent = z.output<typeof screenFlowInputEventSchema>;
export type ScreenFlowOption = z.output<typeof screenFlowOptionSchema>;
export type ScreenFlowReference = z.output<typeof screenFlowReferenceSchema>;
export type ScreenFlowCaptureConfig = z.output<typeof screenFlowCaptureConfigSchema>;
export type ScreenFlowConfig = z.output<typeof screenFlowConfigSchema>;
export type ScreenFlowCaptureManifest = z.output<typeof screenFlowCaptureManifestSchema>;
export type ScreenFlowManifest = z.output<typeof screenFlowManifestSchema>;

export class ScreenFlowValidationError extends Error {
  readonly issues: string[];
  constructor(issues: string[]) {
    super(`Invalid screen-flow: ${issues.join("; ")}`);
    this.name = "ScreenFlowValidationError";
    this.issues = issues;
  }
}

function formatIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const path = issue.path.length > 0 ? issue.path.join(".") : "(root)";
    return `${path}: ${issue.message}`;
  });
}

export function validateScreenFlowConfig(input: unknown): ScreenFlowConfig {
  const parsed = screenFlowConfigSchema.safeParse(input);
  if (!parsed.success) throw new ScreenFlowValidationError(formatIssues(parsed.error));
  return parsed.data;
}

export function validateScreenFlowManifest(input: unknown): ScreenFlowManifest {
  const parsed = screenFlowManifestSchema.safeParse(input);
  if (!parsed.success) throw new ScreenFlowValidationError(formatIssues(parsed.error));
  return parsed.data;
}

export function parseScreenFlowManifestJson(text: string): ScreenFlowManifest {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new ScreenFlowValidationError([
      `JSON parse error: ${error instanceof Error ? error.message : String(error)}`,
    ]);
  }
  return validateScreenFlowManifest(raw);
}
