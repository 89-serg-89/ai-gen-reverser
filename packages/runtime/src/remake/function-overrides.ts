// Этап 13.3: Runtime-реестр overrides функций игры.
// Браузерно-безопасен: разрешает замену по ID/имени/адресу, проверяет
// наблюдения трасс против контракта (входы/выходы/регистры/память).

import {
  matchFunctionTarget,
  summarizeFunctionContract,
  verifyOverrideTraces,
  type OverrideTraceSample,
  type OverrideTraceVerification,
} from "@ai-gen-reverser/contracts/function-contracts.js";
import type { RemakeOverride } from "@ai-gen-reverser/contracts/remake-pack.js";

export interface FunctionOverrideRegistryOptions {
  warnings?: string[];
}

export interface FunctionOverrideSummaryEntry {
  id: string;
  targetId: string;
  name: string;
  address: string;
  asset: string;
  contract: Record<string, unknown>;
}

export interface FunctionOverrideSummary {
  count: number;
  entries: FunctionOverrideSummaryEntry[];
  verifiedTraces: number;
}

/**
 * Реестр действующих замен функций пака: `resolve` ищет по стабильному ID,
 * имени, ключу или адресу (в т.ч. `function:<...>`).
 */
export class FunctionOverrideRegistry {
  private readonly overrides: RemakeOverride[];
  private readonly warnings: string[];
  private verifiedTraces = 0;
  private readonly traceResults: Array<{
    targetId: string;
    ok: boolean;
    issues: string[];
    warnings: string[];
  }> = [];

  constructor(overrides: readonly RemakeOverride[] | undefined, options: FunctionOverrideRegistryOptions = {}) {
    this.overrides = (overrides ?? []).map((entry) => ({
      ...entry,
      contract: {
        ...entry.contract,
        inputs: [...entry.contract.inputs],
        outputs: [...entry.contract.outputs],
        registers: {
          inputs: [...entry.contract.registers.inputs],
          outputs: [...entry.contract.registers.outputs],
          preserved: [...entry.contract.registers.preserved],
        },
        memory: {
          reads: entry.contract.memory.reads.map((range) => ({ ...range })),
          writes: entry.contract.memory.writes.map((range) => ({ ...range })),
        },
      },
    }));
    this.warnings = options.warnings ?? [];
  }

  resolve(target: string | undefined): RemakeOverride | undefined {
    if (typeof target !== "string" || target.length === 0) return undefined;
    return this.overrides.find((entry) => matchFunctionTarget(entry, target));
  }

  getByName(name: string): RemakeOverride | undefined {
    return this.resolve(name);
  }

  getByAddress(address: string): RemakeOverride | undefined {
    return this.resolve(address);
  }

  getByTargetId(targetId: string): RemakeOverride | undefined {
    return this.overrides.find((entry) => entry.targetId === targetId || entry.id === targetId);
  }

  has(target: string): boolean {
    return this.resolve(target) !== undefined;
  }

  list(): RemakeOverride[] {
    return this.overrides.map((entry) => ({
      ...entry,
      contract: {
        ...entry.contract,
        inputs: [...entry.contract.inputs],
        outputs: [...entry.contract.outputs],
        registers: {
          inputs: [...entry.contract.registers.inputs],
          outputs: [...entry.contract.registers.outputs],
          preserved: [...entry.contract.registers.preserved],
        },
        memory: {
          reads: entry.contract.memory.reads.map((range) => ({ ...range })),
          writes: entry.contract.memory.writes.map((range) => ({ ...range })),
        },
      },
    }));
  }

  /**
   * Проверяет наблюдения трассы против контракта замены и запоминает результат
   * для отладочного состояния. Возвращает результат или undefined для неизвестной цели.
   */
  verifyTrace(target: string, samples: readonly OverrideTraceSample[]): OverrideTraceVerification | undefined {
    const entry = this.resolve(target);
    if (!entry) return undefined;
    const verification = verifyOverrideTraces(entry.contract, samples);
    this.verifiedTraces++;
    this.traceResults.push({
      targetId: entry.targetId,
      ok: verification.ok,
      issues: [...verification.issues],
      warnings: [...verification.warnings],
    });
    for (const warning of verification.warnings) {
      this.warnings.push(`override '${entry.targetId}': ${warning}`);
    }
    return verification;
  }

  traceState(): Array<{ targetId: string; ok: boolean; issues: string[]; warnings: string[] }> {
    return this.traceResults.map((result) => ({
      ...result,
      issues: [...result.issues],
      warnings: [...result.warnings],
    }));
  }

  summary(): FunctionOverrideSummary {
    return {
      count: this.overrides.length,
      entries: this.overrides.map((entry) => ({
        id: entry.id,
        targetId: entry.targetId,
        name: entry.name,
        address: entry.address,
        asset: entry.asset,
        contract: summarizeFunctionContract(entry.contract),
      })),
      verifiedTraces: this.verifiedTraces,
    };
  }

  warningsList(): string[] {
    return [...this.warnings];
  }
}

export function createFunctionOverrides(
  overrides: readonly RemakeOverride[] | undefined,
  options: FunctionOverrideRegistryOptions = {},
): FunctionOverrideRegistry {
  return new FunctionOverrideRegistry(overrides, options);
}
