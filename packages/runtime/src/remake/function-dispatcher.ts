// Этап 17.5: runtime-диспетчер игровых функций native/open/override.
// Модуль браузерно-безопасен (без Node-builtins/DOM): принимает план
// `function-dispatch` v1 и вызывает реализацию выбранной категории.
// `native` доступен только в режиме `local-oracle` (локальный оракул точного ядра);
// в `published-remake` все игровые функции — `open` (override поверх open).

import {
  validateFunctionDispatchPlan,
  type FunctionDispatchEntry,
  type FunctionDispatchMode,
  type FunctionDispatchPlan,
} from "@ai-gen-reverser/contracts/function-dispatch.js";

export type FunctionDispatchHandler = (...args: readonly unknown[]) => unknown;

export interface NativeFunctionProvider {
  invoke(functionId: string, args: readonly unknown[]): unknown;
}

export interface FunctionDispatcherHandlers {
  /** Обработчики open-функций: ключ — стабильный id функции или openLogicId. */
  open?: Record<string, FunctionDispatchHandler>;
  /** Обработчики override: ключ — overrideId или стабильный id функции. */
  override?: Record<string, FunctionDispatchHandler>;
  /** Обработчики native (только local-oracle). */
  native?: Record<string, FunctionDispatchHandler>;
}

export class FunctionDispatchError extends Error {
  readonly functionId: string;
  constructor(functionId: string, message: string) {
    super(message);
    this.name = "FunctionDispatchError";
    this.functionId = functionId;
  }
}

function ownHandler(
  handlers: Record<string, FunctionDispatchHandler> | undefined,
  key: string | undefined,
): FunctionDispatchHandler | undefined {
  if (handlers === undefined || key === undefined || !Object.hasOwn(handlers, key)) {
    return undefined;
  }
  const handler = handlers[key];
  return typeof handler === "function" ? handler : undefined;
}

export interface FunctionDispatcherOptions {
  handlers?: FunctionDispatcherHandlers;
  nativeProvider?: NativeFunctionProvider;
}

export class GameFunctionDispatcher {
  readonly plan: FunctionDispatchPlan;
  private readonly handlers: FunctionDispatcherHandlers;
  private readonly nativeProvider: NativeFunctionProvider | undefined;
  private readonly byId: Map<string, FunctionDispatchEntry>;

  constructor(planInput: unknown, options: FunctionDispatcherOptions = {}) {
    const plan = validateFunctionDispatchPlan(planInput);
    if (!plan.ok) {
      throw new FunctionDispatchError(
        plan.entries[0]?.id ?? "(plan)",
        `Function dispatch plan is invalid (${plan.violations.join("; ")})`,
      );
    }
    this.plan = plan;
    this.handlers = options.handlers ?? {};
    this.nativeProvider = options.nativeProvider;
    this.byId = new Map(plan.entries.map((entry) => [entry.id, entry]));
  }

  get mode(): FunctionDispatchMode {
    return this.plan.mode;
  }

  get entries(): readonly FunctionDispatchEntry[] {
    return this.plan.entries;
  }

  resolve(functionId: string): FunctionDispatchEntry | undefined {
    return this.byId.get(functionId);
  }

  invoke(functionId: string, ...args: readonly unknown[]): unknown {
    const entry = this.byId.get(functionId);
    if (!entry) {
      throw new FunctionDispatchError(functionId, `Unknown game function '${functionId}'`);
    }
    if (entry.implementation === "native") {
      if (this.plan.mode !== "local-oracle") {
        throw new FunctionDispatchError(
          functionId,
          `Native function '${functionId}' is not available in ${this.plan.mode} dispatch`,
        );
      }
      const handler = ownHandler(this.handlers.native, entry.id);
      if (handler !== undefined) return handler(...args);
      if (this.nativeProvider !== undefined) {
        return this.nativeProvider.invoke(entry.id, args);
      }
      throw new FunctionDispatchError(
        functionId,
        `Missing native handler/provider for '${functionId}'`,
      );
    }
    if (entry.implementation === "open") {
      const handler =
        ownHandler(this.handlers.open, entry.id) ??
        ownHandler(this.handlers.open, entry.openLogicId);
      if (handler === undefined) {
        throw new FunctionDispatchError(
          functionId,
          `Missing open handler for '${functionId}'`,
        );
      }
      return handler(...args);
    }
    if (entry.implementation === "override") {
      const handler =
        ownHandler(this.handlers.override, entry.overrideId) ??
        ownHandler(this.handlers.override, entry.id) ??
        ownHandler(this.handlers.override, functionId);
      if (handler === undefined) {
        throw new FunctionDispatchError(
          functionId,
          `Missing override handler for '${functionId}'`,
        );
      }
      return handler(...args);
    }
    throw new FunctionDispatchError(
      functionId,
      `Function '${functionId}' has unresolved implementation`,
    );
  }
}

export function createFunctionDispatcher(
  plan: unknown,
  options: FunctionDispatcherOptions = {},
): GameFunctionDispatcher {
  return new GameFunctionDispatcher(plan, options);
}
