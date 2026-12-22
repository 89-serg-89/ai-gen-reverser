// ??????????? ???? ????? ??????? (???????????? full-report ? Extractor).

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
