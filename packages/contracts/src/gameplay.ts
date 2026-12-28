// Этап 7.5: данные игры для исполняемой модели и рантайма ремейка.
// Браузерно-безопасный модуль (zod + Uint8Array): схемы конфига/ассета, извлечение таблиц из ROM.

import { z } from "zod";

const identifierSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "must contain only letters, digits, '.', '_' or '-'");

const addressNumberSchema = z.number().int().min(0).max(0xffffff);

export function parseGameplayAddress(value: unknown, label = "address"): number {
  if (typeof value === "number") {
    if (!Number.isInteger(value) || value < 0 || value > 0xffffff) {
      throw new Error(`${label} must be an integer in 0..0xFFFFFF`);
    }
    return value;
  }
  if (typeof value === "string") {
    const text = value.trim();
    if (/^0x[0-9a-fA-F]{1,6}$/.test(text)) return Number.parseInt(text.slice(2), 16);
    if (/^\d+$/.test(text)) {
      const parsed = Number(text);
      if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 0xffffff) return parsed;
    }
  }
  throw new Error(`${label} must be a 24-bit address (hex string like 0x000200 or number)`);
}

const configAddressSchema = z.union([addressNumberSchema, z.string()]).superRefine((value, ctx) => {
  try {
    parseGameplayAddress(value);
  } catch (error) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: error instanceof Error ? error.message : String(error),
    });
  }
});

export const dataTableFieldTypeSchema = z.enum(["u8", "i8", "u16", "i16", "u32", "i32"]);
export type DataTableFieldType = z.infer<typeof dataTableFieldTypeSchema>;

const fieldSize: Record<DataTableFieldType, number> = {
  u8: 1,
  i8: 1,
  u16: 2,
  i16: 2,
  u32: 4,
  i32: 4,
};

export const dataTableFieldConfigSchema = z.object({
  name: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "field name must be a simple identifier"),
  offset: z.number().int().min(0).max(255),
  type: dataTableFieldTypeSchema,
});

export const dataTableConfigSchema = z
  .object({
    address: configAddressSchema,
    entrySize: z.number().int().min(1).max(256),
    count: z.number().int().min(1).max(4096),
    fields: z.array(dataTableFieldConfigSchema).min(1).max(64),
  })
  .superRefine((table, ctx) => {
    const names = new Set<string>();
    table.fields.forEach((field, index) => {
      if (names.has(field.name)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["fields", index, "name"],
          message: `duplicate field name '${field.name}'`,
        });
      }
      names.add(field.name);
      if (field.offset + fieldSize[field.type] > table.entrySize) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["fields", index],
          message: `field '${field.name}' (${field.type} at offset ${field.offset}) exceeds entrySize ${table.entrySize}`,
        });
      }
    });
  });

export const logicEntryPointConfigSchema = z
  .object({
    function: z.string().min(1).max(128).optional(),
    address: configAddressSchema.optional(),
    description: z.string().min(1).max(2000).optional(),
  })
  .superRefine((entry, ctx) => {
    if (entry.function === undefined && entry.address === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "entry point requires 'function' or 'address'",
      });
    }
  });

export const logicDataConfigSchema = z.object({
  tables: z.record(z.string().min(1).max(128), dataTableConfigSchema).optional(),
  constants: z.record(z.string().min(1).max(128), z.number().finite()).optional(),
  entryPoints: z.record(z.string().min(1).max(128), logicEntryPointConfigSchema).optional(),
});

export const gameplayEntityConfigSchema = z.object({
  name: z.string().min(1).max(128).optional(),
  sprite: z.string().min(1).max(128).optional(),
  faction: z.enum(["player", "enemy", "neutral"]).optional(),
  stats: z.record(z.string().min(1).max(64), z.number().finite()).optional(),
  speed: z.number().finite().optional(),
  attackRange: z.number().finite().min(0).optional(),
  width: z.number().int().min(1).max(1024).optional(),
  height: z.number().int().min(1).max(1024).optional(),
});

export const gameplayEntityPlacementConfigSchema = z.object({
  id: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "invalid entity placement id")
    .optional(),
  type: z.string().min(1).max(128),
  x: z.number().finite(),
  y: z.number().finite(),
  stats: z.record(z.string().min(1).max(64), z.number().finite()).optional(),
});

export const gameplayInitialStateConfigSchema = z.object({
  level: z.string().min(1).max(128).optional(),
  entities: z.array(gameplayEntityPlacementConfigSchema).max(1024).optional(),
  variables: z.record(z.string().min(1).max(128), z.number().finite()).optional(),
});

export const gameplayRulesConfigSchema = z.object({
  player: z.string().min(1).max(128).optional(),
  damageFormula: z.string().min(1).max(500).optional(),
  victoryCondition: z.string().min(1).max(500).optional(),
  defeatCondition: z.string().min(1).max(500).optional(),
});

export const gameplayConfigSchema = z.object({
  entities: z.record(z.string().min(1).max(128), gameplayEntityConfigSchema).optional(),
  initialState: gameplayInitialStateConfigSchema.optional(),
  rules: gameplayRulesConfigSchema.optional(),
});

export type ValidatedGameplayConfig = z.output<typeof gameplayConfigSchema>;
export type ValidatedLogicDataConfig = z.output<typeof logicDataConfigSchema>;

export function validateGameplayConfig(value: unknown): ValidatedGameplayConfig {
  const result = gameplayConfigSchema.safeParse(value);
  if (!result.success) {
    throw new Error(
      `Invalid GameplayConfig: ${result.error.issues
        .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
        .join("; ")}`,
    );
  }
  return result.data;
}

export function validateLogicDataConfig(value: unknown): ValidatedLogicDataConfig {
  const result = logicDataConfigSchema.safeParse(value);
  if (!result.success) {
    throw new Error(
      `Invalid LogicDataConfig: ${result.error.issues
        .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
        .join("; ")}`,
    );
  }
  return result.data;
}

export interface ExtractedDataField {
  name: string;
  offset: number;
  type: DataTableFieldType;
}

export interface ExtractedDataTable {
  id: string;
  address: string;
  entrySize: number;
  count: number;
  fields: ExtractedDataField[];
  rows: Array<Record<string, number>>;
}

function readSigned(rom: Uint8Array, offset: number, bytes: 1 | 2 | 4): number {
  let value = 0;
  for (let i = 0; i < bytes; i++) value = ((value << 8) | rom[offset + i]) >>> 0;
  if (bytes === 1) return (value << 24) >> 24;
  if (bytes === 2) return (value << 16) >> 16;
  return value | 0;
}

function readUnsigned(rom: Uint8Array, offset: number, bytes: 1 | 2 | 4): number {
  let value = 0;
  for (let i = 0; i < bytes; i++) value = ((value << 8) | rom[offset + i]) >>> 0;
  return value;
}

/** Извлекает таблицу данных из ROM по описанию DataTableConfig. */
export function extractDataTable(rom: Uint8Array, id: string, config: unknown): ExtractedDataTable {
  if (!identifierSchema.safeParse(id).success) {
    throw new Error(`Invalid data table id '${id}'`);
  }
  const parsed = dataTableConfigSchema.safeParse(config);
  if (!parsed.success) {
    throw new Error(
      `Invalid table '${id}': ${parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
        .join("; ")}`,
    );
  }
  const table = parsed.data;
  const base = parseGameplayAddress(table.address, `table '${id}' address`);
  const total = table.entrySize * table.count;
  if (base + total > rom.length) {
    throw new Error(
      `Table '${id}' range 0x${base.toString(16)}..0x${(base + total).toString(16)} exceeds ROM size ${rom.length}`,
    );
  }
  const rows: Array<Record<string, number>> = [];
  for (let row = 0; row < table.count; row++) {
    const rowOffset = base + row * table.entrySize;
    const values: Record<string, number> = {};
    for (const field of table.fields) {
      const fieldOffset = rowOffset + field.offset;
      if (field.type === "u8") values[field.name] = readUnsigned(rom, fieldOffset, 1);
      else if (field.type === "i8") values[field.name] = readSigned(rom, fieldOffset, 1);
      else if (field.type === "u16") values[field.name] = readUnsigned(rom, fieldOffset, 2);
      else if (field.type === "i16") values[field.name] = readSigned(rom, fieldOffset, 2);
      else if (field.type === "u32") values[field.name] = readUnsigned(rom, fieldOffset, 4);
      else values[field.name] = readSigned(rom, fieldOffset, 4);
    }
    rows.push(values);
  }
  return {
    id,
    address: `0x${base.toString(16).toUpperCase().padStart(6, "0")}`,
    entrySize: table.entrySize,
    count: table.count,
    fields: table.fields.map((field) => ({ name: field.name, offset: field.offset, type: field.type })),
    rows,
  };
}

export interface GameplayEntity {
  id: string;
  name?: string;
  sprite?: string;
  faction: "player" | "enemy" | "neutral";
  stats: Record<string, number>;
  speed?: number;
  attackRange?: number;
  width?: number;
  height?: number;
}

export interface GameplayEntityPlacement {
  id?: string;
  type: string;
  x: number;
  y: number;
  stats: Record<string, number>;
}

export interface GameplayEntryPoint {
  name: string;
  function?: string;
  address?: string;
  description?: string;
}

export interface GameplayAssetRules {
  player?: string;
  damageFormula?: string;
  victoryCondition?: string;
  defeatCondition?: string;
}

/** Этап 14.3: происхождение автогенерированного gameplay.json (для идемпотентного повтора). */
export const gameplayProvenanceSchema = z
  .object({
    format: z.literal("generated-rules"),
    generatorVersion: z.string().min(1).max(64),
    gameplayHash: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();
export type GameplayProvenance = z.output<typeof gameplayProvenanceSchema>;

/** Этап 7.5: валидируемый JSON-ассет данных игры (extracted/<game>/gameplay/gameplay.json). */
export interface GameplayAsset {
  schemaVersion: 1;
  game: string;
  entities: Record<string, GameplayEntity>;
  initialState: {
    level?: string;
    entities: GameplayEntityPlacement[];
    variables: Record<string, number>;
  };
  /** Этап 7.6: строковые правила игры из gameplay.rules (условия победы/поражения/игрок). */
  rules: GameplayAssetRules;
  tables: ExtractedDataTable[];
  constants: Record<string, number>;
  entryPoints: GameplayEntryPoint[];
  warnings: string[];
  /** Этап 14.3: метка автогенерации; не влияет на Runtime, используется генератором для идемпотентности. */
  provenance?: GameplayProvenance;
}

function formatAddress(value: number): string {
  return `0x${(value >>> 0).toString(16).toUpperCase().padStart(6, "0")}`;
}

const gameplayEntityAssetSchema = z.object({
  id: z.string().min(1),
  name: z.string().optional(),
  sprite: z.string().optional(),
  faction: z.enum(["player", "enemy", "neutral"]),
  stats: z.record(z.string(), z.number()),
  speed: z.number().optional(),
  attackRange: z.number().optional(),
  width: z.number().int().optional(),
  height: z.number().int().optional(),
});

const gameplayTableAssetSchema = z.object({
  id: z.string().min(1),
  address: z.string().regex(/^0x[0-9A-Fa-f]{1,8}$/),
  entrySize: z.number().int().positive(),
  count: z.number().int().positive(),
  fields: z.array(
    z.object({
      name: z.string().min(1),
      offset: z.number().int().nonnegative(),
      type: dataTableFieldTypeSchema,
    }),
  ),
  rows: z.array(z.record(z.string(), z.number())),
});

export const gameplayAssetSchema = z.object({
  schemaVersion: z.literal(1),
  game: identifierSchema,
  entities: z.record(z.string(), gameplayEntityAssetSchema),
  initialState: z.object({
    level: z.string().optional(),
    entities: z.array(
      z.object({
        id: z.string().optional(),
        type: z.string().min(1),
        x: z.number(),
        y: z.number(),
        stats: z.record(z.string(), z.number()),
      }),
    ),
    variables: z.record(z.string(), z.number()),
  }),
  rules: z
    .object({
      player: z.string().min(1).optional(),
      damageFormula: z.string().min(1).optional(),
      victoryCondition: z.string().min(1).optional(),
      defeatCondition: z.string().min(1).optional(),
    })
    .default({}),
  tables: z.array(gameplayTableAssetSchema),
  constants: z.record(z.string(), z.number()),
  entryPoints: z.array(
    z.object({
      name: z.string().min(1),
      function: z.string().optional(),
      address: z.string().optional(),
      description: z.string().optional(),
    }),
  ),
  warnings: z.array(z.string()),
  provenance: gameplayProvenanceSchema.optional(),
});

export interface BuildGameplayAssetInput {
  game: string;
  /** ROM нужен только если в logic.data.tables заданы таблицы. */
  rom?: Uint8Array;
  gameplay?: unknown;
  logicData?: unknown;
  warnings?: string[];
}

/** Собирает ассет gameplay.json из секций конфига gameplay/logic.data и ROM. */
export function buildGameplayAsset(input: BuildGameplayAssetInput): GameplayAsset {
  const gameParsed = identifierSchema.safeParse(input.game);
  if (!gameParsed.success) throw new Error(`Invalid game id '${input.game}'`);
  const gameplay = input.gameplay !== undefined ? validateGameplayConfig(input.gameplay) : {};
  const logicData = input.logicData !== undefined ? validateLogicDataConfig(input.logicData) : {};
  const warnings: string[] = [...(input.warnings ?? [])];

  const entities: Record<string, GameplayEntity> = {};
  for (const [id, config] of Object.entries(gameplay.entities ?? {})) {
    if (!identifierSchema.safeParse(id).success) {
      warnings.push(`gameplay.entities '${id}': invalid entity type id; skipped`);
      continue;
    }
    entities[id] = {
      id,
      faction: config.faction ?? "neutral",
      stats: { ...(config.stats ?? {}) },
      ...(config.name !== undefined ? { name: config.name } : {}),
      ...(config.sprite !== undefined ? { sprite: config.sprite } : {}),
      ...(config.speed !== undefined ? { speed: config.speed } : {}),
      ...(config.attackRange !== undefined ? { attackRange: config.attackRange } : {}),
      ...(config.width !== undefined ? { width: config.width } : {}),
      ...(config.height !== undefined ? { height: config.height } : {}),
    };
  }

  const placements: GameplayEntityPlacement[] = [];
  const initial = gameplay.initialState ?? {};
  for (const [index, placement] of (initial.entities ?? []).entries()) {
    if (Object.keys(entities).length > 0 && !Object.hasOwn(entities, placement.type)) {
      warnings.push(
        `gameplay.initialState.entities[${index}]: unknown entity type '${placement.type}' (not declared in gameplay.entities)`,
      );
    }
    placements.push({
      ...(placement.id !== undefined ? { id: placement.id } : {}),
      type: placement.type,
      x: placement.x,
      y: placement.y,
      stats: { ...(placement.stats ?? {}) },
    });
  }

  const tables: ExtractedDataTable[] = [];
  for (const [id, tableConfig] of Object.entries(logicData.tables ?? {})) {
    if (!input.rom) {
      throw new Error(`logic.data.tables '${id}': ROM bytes are required to extract data tables`);
    }
    tables.push(extractDataTable(input.rom, id, tableConfig));
  }

  const entryPoints: GameplayEntryPoint[] = [];
  for (const [name, entry] of Object.entries(logicData.entryPoints ?? {})) {
    entryPoints.push({
      name,
      ...(entry.function !== undefined ? { function: entry.function } : {}),
      ...(entry.address !== undefined
        ? { address: typeof entry.address === "number" ? formatAddress(entry.address) : entry.address }
        : {}),
      ...(entry.description !== undefined ? { description: entry.description } : {}),
    });
  }

  return {
    schemaVersion: 1,
    game: input.game,
    entities,
    initialState: {
      ...(initial.level !== undefined ? { level: initial.level } : {}),
      entities: placements,
      variables: { ...(initial.variables ?? {}) },
    },
    rules: {
      ...(gameplay.rules?.player !== undefined ? { player: gameplay.rules.player } : {}),
      ...(gameplay.rules?.damageFormula !== undefined ? { damageFormula: gameplay.rules.damageFormula } : {}),
      ...(gameplay.rules?.victoryCondition !== undefined
        ? { victoryCondition: gameplay.rules.victoryCondition }
        : {}),
      ...(gameplay.rules?.defeatCondition !== undefined
        ? { defeatCondition: gameplay.rules.defeatCondition }
        : {}),
    },
    tables,
    constants: { ...(logicData.constants ?? {}) },
    entryPoints,
    warnings,
  };
}

const gameIdSchema = z.string().min(1);

export function validateGameplayAsset(input: unknown): GameplayAsset {
  const parsed = gameplayAssetSchema.safeParse(input);
  if (!parsed.success) {
    throw new Error(
      `Invalid GameplayAsset: ${parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
        .join("; ")}`,
    );
  }
  if (!gameIdSchema.safeParse(parsed.data.game).success) {
    throw new Error("Invalid GameplayAsset: game id");
  }
  return parsed.data as GameplayAsset;
}

export function parseGameplayAssetJson(text: string): GameplayAsset {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(
      `Invalid GameplayAsset JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return validateGameplayAsset(parsed);
}
