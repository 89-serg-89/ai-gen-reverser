// Этап 12.3: браузерно-безопасный снимок состояния игрового рантайма ремейка
// (save state v1). Полное состояние GameRuntime: фаза, время, камера, переменные,
// сущности и снаряды — для сохранения/загрузки без переигрывания с начала.

import { z } from "zod";
import { identifierSchema, openLogicSessionStateSchema } from "./open-logic.js";

export const REMAKE_SAVE_STATE_SCHEMA_VERSION = 1 as const;
export const REMAKE_SAVE_STATE_FORMAT = "remake-save-state" as const;
export const REMAKE_SAVE_STATE_MAX_FRAME = 1_000_000_000;
export const REMAKE_SAVE_STATE_MAX_TIME_MS = 1_000_000_000_000;
/** Этап 18.1: движок open-logic (кампания) в том же формате `remake-save-state` v1. */
export const REMAKE_SAVE_STATE_ENGINE_OPEN_LOGIC = "open-logic" as const;

const nonNegativeInt = z.number().int().min(0);
const finiteNumber = z.number().finite();
const nonNegativeNumber = z.number().finite().min(0);

const gamePhaseSchema = z.enum([
  "boot",
  "title",
  "menu",
  "select",
  "briefing",
  "level",
  "pause",
  "gameOver",
  "victory",
]);
const factionSchema = z.enum(["player", "enemy", "neutral"]);
const defeatReasonSchema = z.enum(["playerDead", "timeout"]);
const reservedFieldKeys = new Set(["__proto__", "constructor", "prototype"]);
const fieldKeySchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "invalid field key")
  .refine((key) => !reservedFieldKeys.has(key), "reserved field key");
const statsSchema = z.record(fieldKeySchema, finiteNumber);

const entitySchema = z
  .object({
    id: z.string().min(1),
    type: z.string().min(1),
    name: z.string().optional(),
    sprite: z.string().optional(),
    animation: z.string().optional(),
    faction: factionSchema,
    x: finiteNumber,
    y: finiteNumber,
    width: z.number().finite().positive(),
    height: z.number().finite().positive(),
    speed: nonNegativeNumber,
    attackRange: nonNegativeNumber.optional(),
    stats: statsSchema,
    hp: nonNegativeNumber,
    maxHp: z.number().finite().positive(),
    alive: z.boolean(),
    hflip: z.boolean(),
    vflip: z.boolean(),
    zIndex: z.number().int(),
    animationMs: nonNegativeNumber,
    fireCooldownMs: finiteNumber,
    contactCooldownMs: finiteNumber,
    hitMs: nonNegativeNumber,
    aimX: finiteNumber,
    aimY: finiteNumber,
  })
  .strict();

const projectileSchema = z
  .object({
    id: z.string().min(1),
    ownerId: z.string().min(1),
    faction: factionSchema,
    x: finiteNumber,
    y: finiteNumber,
    vx: finiteNumber,
    vy: finiteNumber,
    radius: nonNegativeNumber,
    damage: nonNegativeNumber,
    ttlMs: finiteNumber,
    alive: z.boolean(),
  })
  .strict();

export const remakeSaveStateSchema = z
  .object({
    schemaVersion: z.literal(REMAKE_SAVE_STATE_SCHEMA_VERSION),
    format: z.literal(REMAKE_SAVE_STATE_FORMAT),
    game: z.string().min(1).max(128),
    phase: gamePhaseSchema,
    frame: nonNegativeInt.max(REMAKE_SAVE_STATE_MAX_FRAME),
    timeMs: nonNegativeNumber.max(REMAKE_SAVE_STATE_MAX_TIME_MS),
    phaseTimeMs: nonNegativeNumber.max(REMAKE_SAVE_STATE_MAX_TIME_MS),
    missionTimeMs: nonNegativeNumber.max(REMAKE_SAVE_STATE_MAX_TIME_MS),
    prevInputMask: nonNegativeInt.max(0xff),
    nextProjectileId: z.number().int().positive(),
    totalEnemiesAtStart: nonNegativeInt,
    totalCollectiblesAtStart: nonNegativeInt,
    defeatReason: defeatReasonSchema.nullable(),
    selectedOptionIndex: z.number().int().min(0).max(15).optional(),
    camera: z.object({ x: finiteNumber, y: finiteNumber }).strict(),
    playerId: z.string().min(1).nullable(),
    variables: statsSchema,
    entities: z.array(entitySchema),
    projectiles: z.array(projectileSchema),
  })
  .strict()
  .superRefine((value, ctx) => {
    const entityIds = new Set<string>();
    for (const [index, entity] of value.entities.entries()) {
      if (entityIds.has(entity.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["entities", index, "id"],
          message: `duplicate entity id '${entity.id}'`,
        });
      }
      entityIds.add(entity.id);
    }
    if (value.playerId !== null && !entityIds.has(value.playerId)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["playerId"],
        message: `playerId '${value.playerId}' is not present in entities`,
      });
    }
    const projectileIds = new Set<string>();
    for (const [index, projectile] of value.projectiles.entries()) {
      if (projectileIds.has(projectile.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["projectiles", index, "id"],
          message: `duplicate projectile id '${projectile.id}'`,
        });
      }
      projectileIds.add(projectile.id);
      if (!entityIds.has(projectile.ownerId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["projectiles", index, "ownerId"],
          message: `ownerId '${projectile.ownerId}' is not present in entities`,
        });
      }
    }
  });

export type RemakeSaveState = z.infer<typeof remakeSaveStateSchema>;

/** Этап 18.1: прогресс кампании по дому (открытые/пройденные миссии, финал). */
export const campaignHouseProgressSchema = z
  .object({
    houseId: identifierSchema,
    completedMissions: z.array(identifierSchema).max(64),
    unlockedMissionIndex: z.number().int().min(0).max(63),
    finaleReached: z.boolean(),
  })
  .strict()
  .superRefine((house, ctx) => {
    if (new Set(house.completedMissions).size !== house.completedMissions.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["completedMissions"],
        message: "completedMissions must not contain duplicates",
      });
    }
  });
export type CampaignHouseProgress = z.output<typeof campaignHouseProgressSchema>;

export const campaignProgressSchema = z
  .object({
    houses: z
      .record(identifierSchema, campaignHouseProgressSchema)
      .superRefine((houses, ctx) => {
        const keys = Object.keys(houses);
        if (keys.length > 64) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "campaign progress declares more than 64 houses",
          });
        }
        for (const key of keys) {
          if (houses[key]!.houseId !== key) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: [key, "houseId"],
              message: `houseId must equal its key '${key}'`,
            });
          }
        }
      }),
  })
  .strict();
export type CampaignProgress = z.output<typeof campaignProgressSchema>;

/** Этап 18.1: save state кампании на открытой логике (формат `remake-save-state` v1). */
export const remakeCampaignSaveStateSchema = z
  .object({
    schemaVersion: z.literal(REMAKE_SAVE_STATE_SCHEMA_VERSION),
    format: z.literal(REMAKE_SAVE_STATE_FORMAT),
    engine: z.literal(REMAKE_SAVE_STATE_ENGINE_OPEN_LOGIC),
    game: z.string().min(1).max(128),
    frame: nonNegativeInt.max(REMAKE_SAVE_STATE_MAX_FRAME),
    timeMs: nonNegativeNumber.max(REMAKE_SAVE_STATE_MAX_TIME_MS),
    session: openLogicSessionStateSchema,
    progress: campaignProgressSchema,
    finale: z.boolean(),
    finaleHouseId: identifierSchema.nullable(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.finale && value.session.state.phase !== "victory") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["session", "state", "phase"],
        message: "finale save state requires session phase 'victory'",
      });
    }
    if (value.finale) {
      if (value.finaleHouseId === null) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["finaleHouseId"],
          message: "finale requires finaleHouseId",
        });
      } else if (!Object.hasOwn(value.progress.houses, value.finaleHouseId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["finaleHouseId"],
          message: `finaleHouseId '${value.finaleHouseId}' is not present in progress.houses`,
        });
      } else if (!value.progress.houses[value.finaleHouseId]!.finaleReached) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["finaleHouseId"],
          message: `house '${value.finaleHouseId}' has not reached finale`,
        });
      }
    } else if (value.finaleHouseId !== null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["finaleHouseId"],
        message: "finaleHouseId must be null when finale is false",
      });
    }
  });
export type RemakeCampaignSaveState = z.output<typeof remakeCampaignSaveStateSchema>;

export type RemakeSaveStateDocument = RemakeSaveState | RemakeCampaignSaveState;

export class RemakeSaveStateValidationError extends Error {
  readonly issues: string[];
  constructor(issues: string[]) {
    super(`Invalid remake-save-state: ${issues.join("; ")}`);
    this.name = "RemakeSaveStateValidationError";
    this.issues = issues;
  }
}

export function validateRemakeSaveState(input: unknown): RemakeSaveState {
  const parsed = remakeSaveStateSchema.safeParse(input);
  if (!parsed.success) {
    throw new RemakeSaveStateValidationError(
      parsed.error.issues.map((issue) => {
        const where = issue.path.length > 0 ? issue.path.join(".") : "(root)";
        return `${where}: ${issue.message}`;
      }),
    );
  }
  return parsed.data;
}

export function parseRemakeSaveState(input: unknown): RemakeSaveState {
  return validateRemakeSaveState(input);
}

export function parseRemakeSaveStateJson(json: string): RemakeSaveState {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch (error) {
    throw new RemakeSaveStateValidationError([
      `JSON parse error: ${error instanceof Error ? error.message : String(error)}`,
    ]);
  }
  return validateRemakeSaveState(raw);
}

export function stringifyRemakeSaveState(state: RemakeSaveState): string {
  return `${JSON.stringify(validateRemakeSaveState(state), null, 2)}\n`;
}

function formatSaveStateIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const where = issue.path.length > 0 ? issue.path.join(".") : "(root)";
    return `${where}: ${issue.message}`;
  });
}

export function validateCampaignProgress(input: unknown): CampaignProgress {
  const parsed = campaignProgressSchema.safeParse(input);
  if (!parsed.success) throw new RemakeSaveStateValidationError(formatSaveStateIssues(parsed.error));
  return parsed.data;
}

/** Этап 18.1: валидация save state кампании на открытой логике. */
export function validateRemakeCampaignSaveState(input: unknown): RemakeCampaignSaveState {
  const parsed = remakeCampaignSaveStateSchema.safeParse(input);
  if (!parsed.success) throw new RemakeSaveStateValidationError(formatSaveStateIssues(parsed.error));
  return parsed.data;
}

export function parseRemakeCampaignSaveState(input: unknown): RemakeCampaignSaveState {
  return validateRemakeCampaignSaveState(input);
}

export function parseRemakeCampaignSaveStateJson(json: string): RemakeCampaignSaveState {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch (error) {
    throw new RemakeSaveStateValidationError([
      `JSON parse error: ${error instanceof Error ? error.message : String(error)}`,
    ]);
  }
  return validateRemakeCampaignSaveState(raw);
}

export function stringifyRemakeCampaignSaveState(state: RemakeCampaignSaveState): string {
  return `${JSON.stringify(validateRemakeCampaignSaveState(state), null, 2)}\n`;
}

/** Разбирает любой документ `remake-save-state` v1 (GameRuntime или кампания open-logic). */
export function parseRemakeSaveStateDocument(input: unknown): RemakeSaveStateDocument {
  if (
    typeof input === "object" &&
    input !== null &&
    (input as { engine?: unknown }).engine === REMAKE_SAVE_STATE_ENGINE_OPEN_LOGIC
  ) {
    return validateRemakeCampaignSaveState(input);
  }
  return validateRemakeSaveState(input);
}
