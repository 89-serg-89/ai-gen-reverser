// Этап 5.2: детерминированные сигнатуры игровой логики Genesis (без LLM).
// Используется LogicConverterTool/LogicAnalyzerAgent для комментариев, авто-имён и подсказок LLM.

import {
  M68kInstruction,
  M68kOperand,
  parseM68kDisassembly,
  parseM68kOperand,
} from "./m68k.js";

export type LogicSignatureKind =
  | "controller-read"
  | "vblank-wait"
  | "main-loop"
  | "jump-table"
  | "math"
  | "struct-access";

export interface LogicSignature {
  kind: LogicSignatureKind;
  evidence: string[];
  confidence: "high" | "medium" | "low";
}

export interface LogicFunctionAnalysis {
  signatures: LogicSignature[];
  suggestedName: string | null;
  referencedPorts: string[];
  backwardBranches: number;
  callCount: number;
  warnings: string[];
}

export interface RomSignatureCandidate {
  address: number;
  signatures: LogicSignatureKind[];
  ports: string[];
  referenceAddresses: number[];
}

function hexAddress(value: number, width = 6): string {
  return `0x${(value >>> 0).toString(16).toUpperCase().padStart(width, "0")}`;
}

function hexPort(value: number): string {
  return `0x${(value >>> 0).toString(16).toUpperCase().padStart(6, "0")}`;
}

export function isControllerPortAddress(address: number): boolean {
  return address >= 0xa10000 && address <= 0xa1001f;
}

export function isVdpPortAddress(address: number): boolean {
  return address >= 0xc00000 && address <= 0xc0001f;
}

function operandNumericValues(op: M68kOperand): number[] {
  if (op.kind === "abs") return [op.address];
  if (op.kind === "imm") return [op.value >>> 0];
  return [];
}

/** Извлекает числовые адреса/константы из операндов инструкции. */
function instructionNumericValues(inst: M68kInstruction): number[] {
  const values: number[] = [];
  for (const raw of inst.operands) {
    const op = parseM68kOperand(raw);
    values.push(...operandNumericValues(op));
  }
  return values;
}

function branchTarget(inst: M68kInstruction): number | null {
  const base = inst.mnemonic.split(".")[0].toLowerCase();
  const isDbcc = /^db[a-z]{1,2}$/.test(base);
  const isBranch = /^(b[a-z]{1,2}|bra)$/.test(base);
  if ((!isDbcc && !isBranch) || base === "bsr") return null;
  if (inst.operands.length === 0) return null;
  // DBcc has register first and target second.
  const targetRaw = isDbcc ? inst.operands[1] : inst.operands[0];
  if (!targetRaw) return null;
  const op = parseM68kOperand(targetRaw);
  if (op.kind === "abs") return op.address;
  if (op.kind === "imm") return op.value >>> 0;
  return null;
}

function isMnemonic(inst: M68kInstruction, names: string[]): boolean {
  const base = inst.mnemonic.split(".")[0].toLowerCase();
  return names.includes(base);
}

function firstEvidence(inst: M68kInstruction): string {
  return `${hexAddress(inst.address)}: ${inst.mnemonic}${inst.operandText ? " " + inst.operandText : ""}`;
}

/**
 * Анализирует дизассемблированный фрагмент M68k и выделяет типовые сигнатуры Genesis:
 * чтение портов контроллера, ожидание VBlank (опрос 0xC00004), главный цикл,
 * jump-таблицы, арифметику (умножение/деление) и доступ к полям структур.
 */
export function analyzeM68kInstructions(instructions: M68kInstruction[]): LogicFunctionAnalysis {
  const warnings: string[] = [];
  const signatures: LogicSignature[] = [];
  const referencedPorts = new Set<string>();
  const portEvidence = new Map<number, string[]>();

  let backwardBranches = 0;
  let callCount = 0;
  let jumpTableEvidence: string[] = [];
  let mathEvidence: string[] = [];
  let structEvidence: string[] = [];
  const structOffsets = new Set<string>();
  let hasVdpStatusRead = false;
  let vdpPollMnemonic = false;
  let hasMulDiv = false;
  let hasAddSub = false;

  for (const inst of instructions) {
    const base = inst.mnemonic.split(".")[0].toLowerCase();

    if (base === "jsr" || base === "bsr") callCount++;
    if (base === "jmp" && inst.operands.length > 0) {
      const target = parseM68kOperand(inst.operands[0]);
      if (target.kind === "ind" || target.kind === "indexed") {
        jumpTableEvidence.push(firstEvidence(inst));
      }
    }
    if (/^db/.test(base) || /^b[a-z]{1,3}$/.test(base)) {
      const target = branchTarget(inst);
      if (target !== null && target < inst.address) backwardBranches++;
    }
    if (base === "mulu" || base === "muls" || base === "divu" || base === "divs") {
      hasMulDiv = true;
      mathEvidence.push(firstEvidence(inst));
    }
    if (base === "add" || base === "adda" || base === "addi" || base === "addq" || base === "sub" || base === "suba" || base === "subi" || base === "subq") {
      hasAddSub = true;
    }

    // Поля структур: d16(An)/indexed с ненулевым смещением.
    for (const raw of inst.operands) {
      const op = parseM68kOperand(raw);
      if (op.kind === "disp" && op.disp !== 0) {
        const key = `${op.reg}:${op.disp}`;
        if (!structOffsets.has(key)) {
          structOffsets.add(key);
          structEvidence.push(`${firstEvidence(inst)} (offset ${hexAddress(op.disp & 0xffffffff, 2)})`);
        }
      } else if (op.kind === "indexed" && op.disp !== 0) {
        const key = `indexed:${op.disp}`;
        if (!structOffsets.has(key)) {
          structOffsets.add(key);
          structEvidence.push(`${firstEvidence(inst)} (indexed offset ${hexAddress(op.disp & 0xffffffff, 2)})`);
        }
      }
    }

    for (const value of instructionNumericValues(inst)) {
      if (isControllerPortAddress(value)) {
        const port = hexPort(value);
        referencedPorts.add(port);
        const list = portEvidence.get(value) ?? [];
        list.push(firstEvidence(inst));
        portEvidence.set(value, list);
      }
      if (isVdpPortAddress(value)) {
        const port = hexPort(value);
        referencedPorts.add(port);
        if ((value & 0x1f) === 4) {
          hasVdpStatusRead = true;
          if (/^(btst|tst|cmp|cmpi|and|andi|or|ori|move)$/.test(base)) vdpPollMnemonic = true;
          const list = portEvidence.get(value) ?? [];
          list.push(firstEvidence(inst));
          portEvidence.set(value, list);
        }
      }
    }
  }

  if (portEvidence.size > 0) {
    const controllerPorts = [...portEvidence.keys()].filter(isControllerPortAddress).sort((a, b) => a - b);
    if (controllerPorts.length > 0) {
      const evidence: string[] = [];
      for (const port of controllerPorts) {
        evidence.push(...(portEvidence.get(port) ?? []).slice(0, 2));
      }
      signatures.push({
        kind: "controller-read",
        evidence,
        confidence: controllerPorts.some((port) => port === 0xa10003 || port === 0xa10005 || port === 0xa10007)
          ? "high"
          : "medium",
      });
    }
  }

  const hasControllerSignature = signatures.some((s) => s.kind === "controller-read");
  const hasVblank = hasVdpStatusRead && backwardBranches > 0;
  if (hasVblank) {
    const evidence = (portEvidence.get(0xc00004) ?? []).slice(0, 3);
    signatures.push({
      kind: "vblank-wait",
      evidence,
      confidence: vdpPollMnemonic ? "high" : "medium",
    });
  }

  if (backwardBranches > 0 && callCount > 0) {
    signatures.push({
      kind: "main-loop",
      evidence: [
        `backward branches: ${backwardBranches}`,
        `subroutine calls: ${callCount}`,
        ...(hasVblank ? ["polls VDP status 0xC00004"] : []),
      ],
      confidence: callCount >= 2 || hasVblank ? "high" : "medium",
    });
  }

  if (jumpTableEvidence.length > 0) {
    signatures.push({
      kind: "jump-table",
      evidence: jumpTableEvidence.slice(0, 3),
      confidence: "medium",
    });
  }

  if (hasMulDiv) {
    signatures.push({
      kind: "math",
      evidence: mathEvidence.slice(0, 3),
      confidence: "medium",
    });
  }

  if (structOffsets.size >= 2) {
    signatures.push({
      kind: "struct-access",
      evidence: structEvidence.slice(0, 4),
      confidence: structOffsets.size >= 3 ? "high" : "medium",
    });
  }

  let suggestedName: string | null = null;
  if (hasControllerSignature) suggestedName = "readJoystickInput";
  else if (hasVblank) suggestedName = "waitForVBlank";
  else if (backwardBranches > 0 && callCount > 0) suggestedName = "mainLoop";
  else if (jumpTableEvidence.length > 0) suggestedName = "dispatchJumpTable";
  else if (hasMulDiv && structOffsets.size >= 2) suggestedName = "calculateCombat";
  else if (structOffsets.size >= 2 && hasAddSub) suggestedName = "updateUnitPosition";

  if (hasVdpStatusRead && backwardBranches === 0) {
    warnings.push("VDP status port 0xC00004 referenced without a backward branch; VBlank wait loop not detected");
  }

  return {
    signatures,
    suggestedName,
    referencedPorts: [...referencedPorts].sort(),
    backwardBranches,
    callCount,
    warnings,
  };
}

export function analyzeM68kDisassembly(disassembly: string): LogicFunctionAnalysis {
  return analyzeM68kInstructions(parseM68kDisassembly(disassembly));
}

/** Формирует строки-комментарии для шапки TS по результатам анализа сигнатур. */
export function logicAnalysisComments(analysis: LogicFunctionAnalysis): string[] {
  const comments: string[] = [];
  for (const signature of analysis.signatures) {
    const evidence = signature.evidence.slice(0, 3).join("; ");
    comments.push(`Detected signature ${signature.kind} (${signature.confidence})${evidence ? `: ${evidence}` : ""}`);
  }
  return comments;
}

const SIGNATURE_PORTS: Array<{ address: number; signature: "controller-read" | "vblank-wait" }> = [
  { address: 0xa10002, signature: "controller-read" },
  { address: 0xa10003, signature: "controller-read" },
  { address: 0xa10004, signature: "controller-read" },
  { address: 0xa10005, signature: "controller-read" },
  { address: 0xa10006, signature: "controller-read" },
  { address: 0xa10007, signature: "controller-read" },
  { address: 0xa10009, signature: "controller-read" },
  { address: 0xc00004, signature: "vblank-wait" },
];

/**
 * Эвристически находит старт функции перед ссылкой на порт:
 * ближайший LINK A6 (4E56) или RTS/RTE (4E75/4E73) с пропуском padding/nop.
 */
function findFunctionStartHeuristic(rom: Buffer, referenceOffset: number, window = 512): number | null {
  const min = Math.max(0, referenceOffset - window);
  for (let pos = (referenceOffset - 2) & ~1; pos >= min; pos -= 2) {
    const word = rom.readUInt16BE(pos);
    if (word === 0x4e56) return pos;
    if (word === 0x4e75 || word === 0x4e73) {
      let start = pos + 2;
      let steps = 0;
      while (start < referenceOffset && steps < 8 && start + 1 < rom.length) {
        const next = rom.readUInt16BE(start);
        if (next === 0x0000 || next === 0x4e71) {
          start += 2;
          steps++;
          continue;
        }
        break;
      }
      if (start < referenceOffset && start + 1 < rom.length) return start;
    }
  }
  return null;
}

/**
 * Сканирует сырой ROM на абсолютные 32-битные ссылки к I/O-портам (контроллеры/VDP)
 * и возвращает кандидаты функций для последующего дизассемблирования (LogicAnalyzerAgent).
 * Это эвристика для подсказок LLM/детерминированного поиска, не гарантия границ функции.
 */
export function scanRomForSignatureCandidates(rom: Buffer, options: { maxCandidates?: number; window?: number } = {}): RomSignatureCandidate[] {
  const maxCandidates = options.maxCandidates ?? 32;
  const window = options.window ?? 512;
  const grouped = new Map<number, { signatures: Set<LogicSignatureKind>; ports: Set<string>; refs: Set<number> }>();

  for (const target of SIGNATURE_PORTS) {
    const pattern = Buffer.alloc(4);
    pattern.writeUInt32BE(target.address, 0);
    let from = 0;
    while (from <= rom.length - 4) {
      const index = rom.indexOf(pattern, from);
      if (index < 0) break;
      from = index + 1;
      if (index % 2 !== 0 || index < 2) continue;
      const start = findFunctionStartHeuristic(rom, index, window);
      if (start === null) continue;
      const entry = grouped.get(start) ?? {
        signatures: new Set<LogicSignatureKind>(),
        ports: new Set<string>(),
        refs: new Set<number>(),
      };
      entry.signatures.add(target.signature);
      entry.ports.add(hexPort(target.address));
      entry.refs.add(index);
      grouped.set(start, entry);
    }
  }

  return [...grouped.entries()]
    .sort(([a], [b]) => a - b)
    .slice(0, maxCandidates)
    .map(([address, entry]) => ({
      address,
      signatures: [...entry.signatures].sort(),
      ports: [...entry.ports].sort(),
      referenceAddresses: [...entry.refs].sort((a, b) => a - b),
    }));
}
