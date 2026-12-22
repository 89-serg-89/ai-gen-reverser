// Этап 8.6: контракт модов/хуков (SDK v0) — безопасный реестр точек хуков
// и секция `mods` Remake Pack. Модуль браузерно-безопасен (только zod + чистый TS):
// разметка хуков переносится из Base Pack + Project в пак, а исполняемые обработчики
// компилируются в бандл на этапе сборки (на runtime не выполняется eval).

import { z } from "zod";

// Локальная копия stableIdSchema (не импортируем base-pack: избегаем цикла base-pack ↔ remake-pack ↔ mods).
const stableIdSchema = z
  .string()
  .min(3)
  .max(192)
  .regex(
    /^[a-z][a-z0-9-]*(?::[A-Za-z0-9][A-Za-z0-9._-]*)+$/,
    "expected stable id '<kind>:<value>'",
  );

export const MOD_HOOK_KINDS = ["before", "after", "replace"] as const;
export const modHookKindSchema = z.enum(MOD_HOOK_KINDS);
export type ModHookKind = z.infer<typeof modHookKindSchema>;

/**
 * Белый список точек хуков SDK v0. Точка описывает момент вызова и допустимые виды:
 * `before` — можно управляемо изменить вход/параметры, `after` — только чтение.
 * Вид `replace` в SDK v0 запрещён для всех точек (безопасность: замены функций — этап 13).
 */
export const MOD_HOOK_REGISTRY = {
  "input:before": {
    kinds: ["before"],
    description: "Перед обработкой ввода кадра; можно изменить маску ввода.",
  },
  "frame:before": {
    kinds: ["before"],
    description: "Перед симуляцией игрового кадра; можно менять параметры сущностей/переменные.",
  },
  "frame:after": {
    kinds: ["after"],
    description: "После симуляции игрового кадра; только чтение состояния и событий.",
  },
  "entity:spawn": {
    kinds: ["after"],
    description: "После появления сущности в миссии.",
  },
  "entity:damage:before": {
    kinds: ["before"],
    description: "Перед нанесением урона сущности; можно изменить величину урона.",
  },
  "entity:damage:after": {
    kinds: ["after"],
    description: "После нанесения урона сущности.",
  },
  "entity:defeated": {
    kinds: ["after"],
    description: "После уничтожения сущности.",
  },
  "phase:enter": {
    kinds: ["after"],
    description: "После перехода игры в новую фазу.",
  },
} as const satisfies Record<string, { readonly kinds: readonly ModHookKind[]; readonly description: string }>;

export type ModHookPoint = keyof typeof MOD_HOOK_REGISTRY;

export const MOD_HOOK_POINTS = Object.keys(MOD_HOOK_REGISTRY) as ModHookPoint[];

export function isSupportedModHookPoint(value: unknown): value is ModHookPoint {
  return typeof value === "string" && Object.hasOwn(MOD_HOOK_REGISTRY, value);
}

export function isAllowedModHookKind(point: ModHookPoint, kind: ModHookKind): boolean {
  if (!isSupportedModHookPoint(point)) return false;
  return (MOD_HOOK_REGISTRY[point].kinds as readonly ModHookKind[]).includes(kind);
}

const identifierSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "must contain only letters, digits, '.', '_' or '-'");

const assetPathSchema = z
  .string()
  .min(1)
  .max(512)
  .refine((value) => isSafeAssetPath(value), "must be a safe relative POSIX asset path");

function isSafeAssetPath(value: string): boolean {
  if (typeof value !== "string" || value.length === 0 || value.length > 512) return false;
  if (value.includes("\\") || value.includes("\0")) return false;
  if (value.startsWith("/") || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value)) return false;
  const segments = value.split("/");
  return segments.every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

/**
 * Разметка хука в Remake Pack: JSON-описание точки/вида и исходник обработчика
 * (`handler`) либо путь к текстовому ассету пака (`asset`). Сам runtime не исполняет
 * строки из пака — код компилируется в модуль сборки (`virtual:remake-mods`).
 * Точка намеренно не ограничена enum в схеме пака: неподдерживаемые точки/виды
 * отклоняются безопасной регистрацией SDK с предупреждением (пак остаётся читаемым).
 */
export const remakeModHookSchema = z
  .object({
    id: stableIdSchema,
    name: identifierSchema,
    point: z.string().min(1).max(192),
    kind: modHookKindSchema.default("before"),
    targetId: stableIdSchema.optional(),
    signature: z.string().min(1).max(256).optional(),
    description: z.string().min(1).max(512).optional(),
    handler: z.string().min(1).optional(),
    asset: assetPathSchema.optional(),
  })
  .superRefine((hook, ctx) => {
    if (hook.handler === undefined && hook.asset === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["handler"],
        message: "mod hook requires handler source or asset",
      });
    }
  });

export const remakeModsSchema = z.object({
  hooks: z.array(remakeModHookSchema).default([]),
  warnings: z.array(z.string()).default([]),
});

export type RemakeModHook = z.output<typeof remakeModHookSchema>;
export type RemakeMods = z.output<typeof remakeModsSchema>;
