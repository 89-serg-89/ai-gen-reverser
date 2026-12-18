// Этап 6.6: детерминированный межфункциональный граф вызовов M68k (без LLM).
// Используется LogicAnalyzerAgent/TeamLeadAgent/FullReverseAgent для именованных JSR/BSR-целей
// и сводки вызовов в манифесте/отчёте.

import { M68kInstruction, resolveDirectTransferTarget } from "./m68k.js";

/** Прямой вызов/хвостовой переход из окна инструкций функции. */
export interface M68kCallSite {
  instructionAddress: number;
  targetAddress: number;
  /** Базовая мнемоника: "jsr" | "bsr" (kind="call") или "jmp" (kind="tail"). */
  mnemonic: string;
  kind: "call" | "tail";
}

export interface CallGraphFunctionInput {
  /** Уникальный ключ функции (для LogicAnalyzerAgent совпадает с именем TS-функции). */
  key: string;
  name?: string;
  address: number;
  endAddress: number;
  calls: M68kCallSite[];
}

export interface CallGraphNode {
  key: string;
  name: string;
  address: string;
  endAddress: string;
  /** Уникальные разрешённые цели вызовов (ключи функций) в порядке появления. */
  calls: string[];
  /** Уникальные разрешённые вызывающие функции (ключи) в порядке появления. */
  callers: string[];
}

export interface CallGraphEdge {
  from: string;
  fromAddress: string;
  instructionAddress: string;
  to: string | null;
  toAddress: string;
  mnemonic: string;
  kind: "call" | "tail";
}

export interface CallGraph {
  nodes: CallGraphNode[];
  edges: CallGraphEdge[];
  /** Уникальные адреса целей, не попавших ни в одну известную функцию (по возрастанию). */
  unresolvedTargets: string[];
  /** Сильно связные компоненты с циклом/самовызовом: массивы ключей функций. */
  cycles: string[][];
}

function hexAddress(value: number, width = 6): string {
  return `0x${(value >>> 0).toString(16).toUpperCase().padStart(width, "0")}`;
}

function uniquePush(list: string[], value: string): void {
  if (!list.includes(value)) list.push(value);
}

/**
 * Извлекает прямые JSR/BSR-вызовы и JMP-хвостовые переходы из инструкций окна.
 * Косвенные вызовы (`jsr (a0)`, `jmp d16(a0, d0.w*4)`, jump-таблицы) пропускаются:
 * их статическая цель неизвестна.
 */
export function extractM68kCallSites(instructions: M68kInstruction[]): M68kCallSite[] {
  const sites: M68kCallSite[] = [];
  for (const inst of instructions) {
    const base = inst.mnemonic.split(".")[0].toLowerCase();
    if (base !== "jsr" && base !== "bsr" && base !== "jmp") continue;
    const target = resolveDirectTransferTarget(inst);
    if (target === null) continue;
    sites.push({
      instructionAddress: inst.address,
      targetAddress: target,
      mnemonic: base,
      kind: base === "jmp" ? "tail" : "call",
    });
  }
  return sites;
}

/**
 * Строит детерминированный граф вызовов между известными функциями.
 * Цель вызова разрешается в функцию, если совпадает с её стартом или попадает
 * в диапазон [address, endAddress) (при перекрытии окон — минимальный диапазон).
 * Внутрифункциональные `jmp` (цель в диапазоне той же функции) не считаются
 * хвостовым вызовом и не создают рёбер/ложных самовызовов. Нераспознанные цели
 * попадают в unresolvedTargets.
 */
export function buildCallGraph(functions: CallGraphFunctionInput[]): CallGraph {
  const sorted = [...functions].sort((a, b) => a.address - b.address || a.key.localeCompare(b.key));

  const seenKeys = new Set<string>();
  for (const fn of sorted) {
    if (seenKeys.has(fn.key)) {
      throw new Error(`Duplicate call graph function key '${fn.key}'`);
    }
    seenKeys.add(fn.key);
  }

  const exactStart = new Map<number, CallGraphFunctionInput>();
  for (const fn of sorted) {
    const start = fn.address >>> 0;
    const previous = exactStart.get(start);
    if (previous) {
      throw new Error(
        `Duplicate call graph function start address ${hexAddress(start)} for '${previous.key}' and '${fn.key}'`,
      );
    }
    exactStart.set(start, fn);
  }

  const resolveTarget = (targetAddress: number): CallGraphFunctionInput | null => {
    const target = targetAddress >>> 0;
    const exact = exactStart.get(target);
    if (exact) return exact;
    // Перекрывающиеся окна: выбираем функцию с минимальным покрывающим диапазоном,
    // при равной длине — первую в детерминированном порядке sorted.
    let best: CallGraphFunctionInput | null = null;
    let bestSpan = Number.POSITIVE_INFINITY;
    for (const fn of sorted) {
      const start = fn.address >>> 0;
      const end = fn.endAddress >>> 0;
      if (target >= start && target < end) {
        const span = end - start;
        if (span < bestSpan) {
          best = fn;
          bestSpan = span;
        }
      }
    }
    return best;
  };

  const callsByNode = new Map<string, string[]>();
  const callersByNode = new Map<string, string[]>();
  for (const fn of sorted) {
    callsByNode.set(fn.key, []);
    callersByNode.set(fn.key, []);
  }

  const edges: CallGraphEdge[] = [];
  const unresolved = new Set<number>();

  for (const fn of sorted) {
    for (const site of fn.calls) {
      const target = resolveTarget(site.targetAddress);
      // jmp на локальный ярлык внутри этой же функции — внутрифункциональный переход,
      // а не межфункциональное tail-ребро (не должен давать self-edge/ложный цикл).
      if (site.kind === "tail" && target === fn) continue;
      if (!target) unresolved.add(site.targetAddress >>> 0);
      const edge: CallGraphEdge = {
        from: fn.key,
        fromAddress: hexAddress(fn.address),
        instructionAddress: hexAddress(site.instructionAddress),
        to: target ? target.key : null,
        toAddress: hexAddress(site.targetAddress),
        mnemonic: site.mnemonic,
        kind: site.kind,
      };
      edges.push(edge);
      if (target) {
        uniquePush(callsByNode.get(fn.key)!, target.key);
        uniquePush(callersByNode.get(target.key)!, fn.key);
      }
    }
  }

  const nodes: CallGraphNode[] = sorted.map((fn) => ({
    key: fn.key,
    name: fn.name ?? fn.key,
    address: hexAddress(fn.address),
    endAddress: hexAddress(fn.endAddress),
    calls: callsByNode.get(fn.key) ?? [],
    callers: callersByNode.get(fn.key) ?? [],
  }));

  return {
    nodes,
    edges,
    unresolvedTargets: [...unresolved].sort((a, b) => a - b).map((address) => hexAddress(address)),
    cycles: findCallCycles(nodes, edges),
  };
}

/**
 * Находит циклы вызовов (сильно связные компоненты с размером > 1 или самовызовом)
 * алгоритмом Тарьяна. Порядок результата детерминирован порядком узлов/рёбер.
 */
function findCallCycles(nodes: CallGraphNode[], edges: CallGraphEdge[]): string[][] {
  const adjacency = new Map<string, string[]>();
  for (const node of nodes) adjacency.set(node.key, []);
  const selfLoops = new Set<string>();
  for (const edge of edges) {
    if (!edge.to) continue;
    if (edge.to === edge.from) selfLoops.add(edge.from);
    else uniquePush(adjacency.get(edge.from)!, edge.to);
  }

  let index = 0;
  const indices = new Map<string, number>();
  const lowLinks = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const components: string[][] = [];

  const strongConnect = (key: string): void => {
    indices.set(key, index);
    lowLinks.set(key, index);
    index++;
    stack.push(key);
    onStack.add(key);

    for (const next of adjacency.get(key) ?? []) {
      if (!indices.has(next)) {
        strongConnect(next);
        lowLinks.set(key, Math.min(lowLinks.get(key)!, lowLinks.get(next)!));
      } else if (onStack.has(next)) {
        lowLinks.set(key, Math.min(lowLinks.get(key)!, indices.get(next)!));
      }
    }

    if (lowLinks.get(key) === indices.get(key)) {
      const component: string[] = [];
      while (true) {
        const member = stack.pop()!;
        onStack.delete(member);
        component.push(member);
        if (member === key) break;
      }
      if (component.length > 1 || selfLoops.has(key)) {
        components.push(component);
      }
    }
  };

  for (const node of nodes) {
    if (!indices.has(node.key)) strongConnect(node.key);
  }

  const order = new Map(nodes.map((node, position) => [node.key, position]));
  const sortedComponents = components.map((component) =>
    component.sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0)),
  );
  sortedComponents.sort((a, b) => (order.get(a[0]) ?? 0) - (order.get(b[0]) ?? 0));
  return sortedComponents;
}

/** Короткая сводка графа для CLI/логов. */
export function callGraphSummary(graph: CallGraph): string {
  const parts = [
    `${graph.edges.length} edge(s)`,
    `${graph.nodes.length} function(s)`,
    `${graph.unresolvedTargets.length} unresolved target(s)`,
  ];
  if (graph.cycles.length > 0) parts.push(`${graph.cycles.length} cycle(s)`);
  return parts.join(", ");
}
