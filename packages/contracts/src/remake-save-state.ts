// Этап 12.3: браузерно-безопасный снимок состояния игрового рантайма ремейка
// (save state v1). Полное состояние GameRuntime: фаза, время, камера, переменные,
// сущности и снаряды — для сохранения/загрузки без переигрывания с начала.

import { z } from "zod";

export const REMAKE_SAVE_STATE_SCHEMA_VERSION = 1 as const;
export const REMAKE_SAVE_STATE_FORMAT = "remake-save-state" as const;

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
    frame: nonNegativeInt,
    timeMs: nonNegativeNumber,
    phaseTimeMs: nonNegativeNumber,
    missionTimeMs: nonNegativeNumber,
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
