// Этап 17.5: диспетчер game-функций native/open/override поверх Base Pack.
// Модуль браузерно-безопасен (только zod + чистый TS): карта функций, политика
// публикуемой remake-сборки (все игровые функции open, override поверх open) и
// локального режима (native разрешён только как локальный оракул точного ядра).

import { z } from "zod";
import { compareHexAddress, parseBasePack, type BasePackFunction } from "./base-pack.js";
import type { RemakeOverride } from "./remake-pack.js";

export const FUNCTION_DISPATCH_FORMAT = "function-dispatch" as const;
export const FUNCTION_DISPATCH_SCHEMA_VERSION = 1 as const;
export const FUNCTION_DISPATCH_MODES = ["local-oracle", "published-remake"] as const;
export type FunctionDispatchMode = (typeof FUNCTION_DISPATCH_MODES)[number];

const implementationSchema = z.enum(["native", "open", "override", "unresolved"]);

export const functionDispatchEntrySchema = z
  .object({
    id: z.string().min(1).max(192),
    key: z.string().min(1).max(128),
    name: z.string().min(1),
    address: z.string().min(1),
    endAddress: z.string().min(1).optional(),
    requestedImplementation: implementationSchema,
    implementation: implementationSchema,
    openLogicId: z.string().min(1).max(192).optional(),
    openLogicAsset: z.string().min(1).max(512).optional(),
    coreImplementation: z.enum(["native", "interpretive", "fallback"]).optional(),
    coreArtifact: z.string().min(1).max(512).optional(),
    overrideId: z.string().min(1).max(192).optional(),
    asset: z.string().min(1).max(512).optional(),
  })
  .strict();
export type FunctionDispatchEntry = z.output<typeof functionDispatchEntrySchema>;

export const functionDispatchSummarySchema = z
  .object({
    total: z.number().int().min(0),
    native: z.number().int().min(0),
    open: z.number().int().min(0),
    override: z.number().int().min(0),
    unresolved: z.number().int().min(0),
  })
  .strict();
export type FunctionDispatchSummary = z.output<typeof functionDispatchSummarySchema>;

export const functionDispatchPlanSchema = z
  .object({
    schemaVersion: z.literal(FUNCTION_DISPATCH_SCHEMA_VERSION),
    format: z.literal(FUNCTION_DISPATCH_FORMAT),
    mode: z.enum(FUNCTION_DISPATCH_MODES),
    ok: z.boolean(),
    entries: z.array(functionDispatchEntrySchema).max(10_000),
    summary: functionDispatchSummarySchema,
    violations: z.array(z.string().min(1).max(512)).max(2048),
  })
  .strict()
  .superRefine((plan, ctx) => {
    const summary = { total: plan.entries.length, native: 0, open: 0, override: 0, unresolved: 0 };
    for (const entry of plan.entries) summary[entry.implementation] += 1;
    for (const key of ["total", "native", "open", "override", "unresolved"] as const) {
      if (plan.summary[key] !== summary[key]) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["summary", key],
          message: `summary.${key} ${plan.summary[key]} does not match entries (${summary[key]})`,
        });
      }
    }
    if (plan.ok !== (plan.violations.length === 0)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["ok"],
        message: "ok must equal absence of violations",
      });
    }
    if (plan.ok) {
      plan.entries.forEach((entry, index) => {
        const base = ["entries", index];
        const issue = (message: string) =>
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: [...base, "implementation"], message });
        if (entry.implementation === "unresolved") {
          issue("ok plan must not contain unresolved functions");
          return;
        }
        if (entry.implementation === "open") {
          if (entry.openLogicId === undefined || entry.openLogicAsset === undefined) {
            issue("open function requires openLogicId and openLogicAsset");
          }
          return;
        }
        if (entry.implementation === "override") {
          if (entry.overrideId === undefined || entry.asset === undefined) {
            issue("override function requires overrideId and asset");
          }
          if (plan.mode === "published-remake" && entry.requestedImplementation !== "open") {
            issue("published-remake allows override only over an open base function");
          }
          return;
        }
        if (plan.mode === "published-remake") {
          issue("published-remake must not contain native functions");
          return;
        }
        if (entry.coreArtifact === undefined) {
          issue("native function requires coreArtifact");
        }
      });
    }
  });
export type FunctionDispatchPlan = z.output<typeof functionDispatchPlanSchema>;

export class FunctionDispatchValidationError extends Error {
  readonly issues: string[];
  constructor(issues: string[]) {
    super(`Invalid function-dispatch plan: ${issues.join("; ")}`);
    this.name = "FunctionDispatchValidationError";
    this.issues = issues;
  }
}

export function validateFunctionDispatchPlan(input: unknown): FunctionDispatchPlan {
  const parsed = functionDispatchPlanSchema.safeParse(input);
  if (!parsed.success) {
    throw new FunctionDispatchValidationError(
      parsed.error.issues.map((issue) => {
        const path = issue.path.length > 0 ? issue.path.join(".") : "(root)";
        return `${path}: ${issue.message}`;
      }),
    );
  }
  return parsed.data;
}

export interface ResolveFunctionDispatchOptions {
  mode?: FunctionDispatchMode;
  /** Overrides из итогового RemakePack (Project → Builder), если есть. */
  overrides?: readonly RemakeOverride[];
}

function truncateViolation(message: string): string {
  return message.length > 512 ? `${message.slice(0, 511)}…` : message;
}

/**
 * Строит детерминированную карту диспетчера функций и проверяет политику:
 * `local-oracle` — native разрешён (точное ядро = локальный оракул), open/override — свои;
 * `published-remake` — все игровые функции обязаны быть `open`, override допустим только
 * поверх open-функции; native/unresolved запрещены (точное ядро в публикацию не входит).
 */
export function resolveFunctionDispatchPlan(
  input: unknown,
  options: ResolveFunctionDispatchOptions = {},
): FunctionDispatchPlan {
  const pack = parseBasePack(input);
  // Fail-closed по умолчанию: без явного режима считаем сборку публикуемой.
  const mode: FunctionDispatchMode = options.mode ?? "published-remake";
  const overrides = options.overrides ?? pack.remake.overrides ?? [];
  const openById = new Map(pack.openLogic.functions.map((fn) => [fn.id, fn]));
  const coreById = new Map(pack.core.functions.map((fn) => [fn.id, fn]));
  const violations: string[] = [];
  const entries: FunctionDispatchEntry[] = [];

  const sorted = [...pack.markup.functions].sort(
    (a, b) => compareHexAddress(a.address, b.address) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  // Override привязывается по точному id/targetId; сопоставление по имени/адресу
  // допустимо только при единственном кандидате (иначе — нарушение, без привязки
  // одной записи к нескольким функциям).
  const overridesByFunction = new Map<string, RemakeOverride>();
  for (const candidate of overrides) {
    const identity = sorted.find((fn) => fn.id === candidate.id || fn.id === candidate.targetId);
    if (identity !== undefined) {
      const existing = overridesByFunction.get(identity.id);
      if (existing !== undefined && existing.id !== candidate.id) {
        violations.push(
          truncateViolation(
            `function '${identity.id}' has multiple project overrides ('${existing.id}', '${candidate.id}')`,
          ),
        );
      } else {
        overridesByFunction.set(identity.id, candidate);
      }
      continue;
    }
    // Приоритет fallback: уникальный адрес, затем уникальное имя.
    const byAddress = sorted.filter(
      (fn) => compareHexAddress(candidate.address, fn.address) === 0,
    );
    let fallback: BasePackFunction[] = [];
    if (byAddress.length === 1) {
      fallback = byAddress;
    } else if (byAddress.length > 1) {
      violations.push(
        truncateViolation(
          `override '${candidate.id}' is ambiguous: matches ${byAddress.length} functions by address`,
        ),
      );
      continue;
    } else {
      const byName = sorted.filter((fn) => candidate.name === fn.name);
      if (byName.length === 1) {
        fallback = byName;
      } else if (byName.length > 1) {
        violations.push(
          truncateViolation(
            `override '${candidate.id}' is ambiguous: matches ${byName.length} functions by name`,
          ),
        );
        continue;
      }
    }
    if (fallback.length === 1) overridesByFunction.set(fallback[0]!.id, candidate);
  }
  for (const fn of sorted) {
    const override = overridesByFunction.get(fn.id);
    const open = fn.openLogicId !== undefined ? openById.get(fn.openLogicId) : undefined;
    const core = coreById.get(fn.id);
    const requested = fn.implementation;
    let implementation: FunctionDispatchEntry["implementation"] = requested;
    let overrideId: string | undefined;
    let overrideAsset: string | undefined;

    if (override !== undefined) {
      implementation = "override";
      overrideId = override.id;
      overrideAsset = override.asset;
    } else if (implementation === "open") {
      if (fn.openLogicId === undefined || open === undefined) {
        violations.push(
          truncateViolation(
            `function '${fn.id}' (${fn.name}) is open but has no openLogic entry/asset`,
          ),
        );
      }
    } else if (implementation === "override") {
      violations.push(
        truncateViolation(
          `function '${fn.id}' (${fn.name}) is override but has no matching project override record`,
        ),
      );
    } else if (implementation === "native") {
      if (core === undefined) {
        violations.push(
          truncateViolation(
            `function '${fn.id}' (${fn.name}) is native but has no exact-core function`,
          ),
        );
      } else if (pack.core.artifact === undefined && core.artifact === undefined) {
        violations.push(
          truncateViolation(
            `function '${fn.id}' (${fn.name}) is native but exact-core artifact is missing`,
          ),
        );
      }
    } else if (implementation === "unresolved") {
      violations.push(
        truncateViolation(`function '${fn.id}' (${fn.name}) has unresolved implementation`),
      );
    }

    if (mode === "published-remake") {
      if (override !== undefined) {
        if (requested !== "open") {
          violations.push(
            truncateViolation(
              `function '${fn.id}' (${fn.name}): override over ${requested} is not allowed in published remake (base function must be open)`,
            ),
          );
        }
      } else if (implementation === "native") {
        violations.push(
          truncateViolation(
            `function '${fn.id}' (${fn.name}): native exact-core is local-only and not allowed in published remake (must be open)`,
          ),
        );
      } else if (implementation !== "open" && implementation !== "unresolved") {
        violations.push(
          truncateViolation(
            `function '${fn.id}' (${fn.name}): ${implementation} is not allowed in published remake (must be open)`,
          ),
        );
      }
    }

    const entry: FunctionDispatchEntry = {
      id: fn.id,
      key: fn.key,
      name: fn.name,
      address: fn.address,
      ...(fn.endAddress !== undefined ? { endAddress: fn.endAddress } : {}),
      requestedImplementation: requested,
      implementation,
      ...(fn.openLogicId !== undefined ? { openLogicId: fn.openLogicId } : {}),
      ...(open !== undefined ? { openLogicAsset: open.asset } : {}),
      ...(core !== undefined && core.implementation !== undefined
        ? { coreImplementation: core.implementation }
        : {}),
      ...(core !== undefined && (core.artifact ?? pack.core.artifact) !== undefined
        ? { coreArtifact: core.artifact ?? pack.core.artifact! }
        : {}),
      ...(overrideId !== undefined ? { overrideId } : {}),
      ...(overrideAsset !== undefined ? { asset: overrideAsset } : {}),
    };
    entries.push(entry);
  }

  const summary: FunctionDispatchSummary = {
    total: entries.length,
    native: 0,
    open: 0,
    override: 0,
    unresolved: 0,
  };
  for (const entry of entries) summary[entry.implementation] += 1;
  return validateFunctionDispatchPlan({
    schemaVersion: FUNCTION_DISPATCH_SCHEMA_VERSION,
    format: FUNCTION_DISPATCH_FORMAT,
    mode,
    ok: violations.length === 0,
    entries,
    summary,
    violations: violations.slice(0, 2048),
  });
}
