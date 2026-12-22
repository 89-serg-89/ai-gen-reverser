// Детерминированный конвертер дизассемблированного кода Motorola 68000 (вывод r2) в TypeScript.
// Этап 5.1: фундамент извлечения игровой логики (без LLM).

export type M68kSize = "b" | "w" | "l";

export interface M68kInstruction {
  address: number;
  bytes: string;
  /** Мнемоника как в r2, в нижнем регистре (например, "move.w", "bne.s"). */
  mnemonic: string;
  operands: string[];
  operandText: string;
  /** Исходная строка дизассемблера. */
  raw: string;
}

export type M68kRegister =
  | { kind: "d"; index: number }
  | { kind: "a"; index: number }
  | { kind: "special"; name: "pc" | "sr" | "ccr" | "usp" | "ssp" };

export type M68kOperand =
  | { kind: "dreg"; index: number }
  | { kind: "areg"; index: number }
  | { kind: "special"; name: "pc" | "sr" | "ccr" | "usp" | "ssp" }
  | { kind: "imm"; value: number }
  | { kind: "abs"; address: number }
  | { kind: "ind"; reg: number }
  | { kind: "postinc"; reg: number }
  | { kind: "predec"; reg: number }
  | { kind: "disp"; disp: number; reg: number }
  | { kind: "pcrel"; disp: number; absolute: boolean }
  | {
      kind: "indexed";
      disp: number;
      base: { kind: "a"; reg: number } | { kind: "pc" };
      index: { kind: "d" | "a"; index: number } | null;
      indexSize: "w" | "l";
      scale: number;
      /** Для base=pc: true, если disp — уже абсолютный адрес (синтаксис r2/Capstone `$target(pc,...)`). */
      pcDispAbsolute: boolean;
    }
  | { kind: "unknown"; raw: string };

/** Именованная цель прямого вызова/перехода для аннотаций `// jsr -> name (0x...)`. */
export interface M68kCallTarget {
  address: number;
  name: string;
}

export interface ConvertM68kOptions {
  disassembly: string;
  /** Имя итоговой TS-функции; по умолчанию sub_<hex адреса>. */
  functionName?: string;
  /** Ограничение числа инструкций (если дизассемблер вернул больше). */
  instructionCount?: number;
  /** Имя ROM-файла/источника для шапки комментария. */
  source?: string;
  /** Пояснение назначения функции (добавляется в шапку TS отдельными // комментариями). */
  description?: string;
  /** Дополнительные комментарии-аннотации (сигнатуры/наблюдения) для шапки TS. */
  comments?: string[];
  /** Карта известных адресов целей прямых JSR/BSR/JMP -> имена TS-функций (для имён вызовов). */
  callTargets?: M68kCallTarget[];
}

export interface ConvertedM68kFunction {
  name: string;
  startAddress: number;
  endAddress: number;
  instructionCount: number;
  typescript: string;
  instructions: M68kInstruction[];
  warnings: string[];
}

export const DEFAULT_LOGIC_INSTRUCTION_COUNT = 100;
export const MAX_LOGIC_INSTRUCTION_COUNT = 1000;

const TS_KEYWORDS = new Set([
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "debugger",
  "default",
  "delete",
  "do",
  "else",
  "enum",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "function",
  "if",
  "import",
  "in",
  "instanceof",
  "new",
  "null",
  "return",
  "super",
  "switch",
  "this",
  "throw",
  "true",
  "try",
  "typeof",
  "var",
  "void",
  "while",
  "with",
  "yield",
  "let",
  "static",
  "implements",
  "interface",
  "package",
  "private",
  "protected",
  "public",
]);

const FORBIDDEN_IDENTIFIERS = new Set(["__proto__", "constructor", "prototype"]);

export function isValidTsIdentifier(name: string): boolean {
  return (
    /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) &&
    !TS_KEYWORDS.has(name) &&
    !FORBIDDEN_IDENTIFIERS.has(name) &&
    name.length <= 128
  );
}

export function defaultFunctionName(address: number): string {
  return `sub_${(address >>> 0).toString(16).toUpperCase().padStart(4, "0")}`;
}

function hexAddress(value: number, width = 6): string {
  return `0x${(value >>> 0).toString(16).toUpperCase().padStart(width, "0")}`;
}

function formatImmediate(value: number): string {
  if (value < 0) return `(-0x${Math.abs(value).toString(16).toUpperCase()})`;
  return `0x${value.toString(16).toUpperCase()}`;
}

/** Делит операнды M68k по запятым верхнего уровня (не внутри скобок). */
export function splitM68kOperands(text: string): string[] {
  const result: string[] = [];
  let depth = 0;
  let current = "";
  for (const ch of text) {
    if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    if (ch === "," && depth === 0) {
      if (current.trim()) result.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim()) result.push(current.trim());
  return result;
}

/** Разбирает hex/dec/$-число M68k (включая -0x10 и суффикс .w/.l у абсолютного адреса). */
export function parseM68kNumber(token: string): number | null {
  let text = token.trim();
  if (!text) return null;
  let sign = 1;
  if (text.startsWith("-")) {
    sign = -1;
    text = text.slice(1).trim();
  } else if (text.startsWith("+")) {
    text = text.slice(1).trim();
  }
  // r2 может печатать абсолютный адрес как 0x1234.w / 0x1234.l, а ветви как 0x4000
  text = text.replace(/\.(w|l|s)$/i, "");
  let value: number;
  if (/^0x[0-9a-f]+$/i.test(text)) value = parseInt(text.slice(2), 16);
  else if (/^\$[0-9a-f]+$/i.test(text)) value = parseInt(text.slice(1), 16);
  else if (/^[0-9a-f]+h$/i.test(text)) value = parseInt(text.slice(0, -1), 16);
  else if (/^\d+$/.test(text)) value = parseInt(text, 10);
  else return null;
  if (!Number.isFinite(value)) return null;
  return sign * value;
}

export function parseM68kRegister(token: string): M68kRegister | null {
  const text = token.trim().toLowerCase();
  if (/^d[0-7]$/.test(text)) return { kind: "d", index: Number(text[1]) };
  if (/^a[0-7]$/.test(text)) return { kind: "a", index: Number(text[1]) };
  if (text === "sp") return { kind: "a", index: 7 };
  if (text === "pc") return { kind: "special", name: "pc" };
  if (text === "sr") return { kind: "special", name: "sr" };
  if (text === "ccr") return { kind: "special", name: "ccr" };
  if (text === "usp") return { kind: "special", name: "usp" };
  if (text === "ssp") return { kind: "special", name: "ssp" };
  // Некоторые версии/профили r2 используют r0..r15 вместо d0..d7/a0..a7.
  if (/^r(?:[0-9]|1[0-5])$/.test(text)) {
    const index = Number(text.slice(1));
    return index < 8 ? { kind: "d", index } : { kind: "a", index: index - 8 };
  }
  return null;
}

function parseIndexRegister(
  token: string,
): { index: { kind: "d" | "a"; index: number }; size: "w" | "l"; scale: number } | null {
  let text = token.trim().toLowerCase();
  let scale = 1;
  const scaleMatch = /\*(\d+)$/.exec(text);
  if (scaleMatch) {
    const parsedScale = Number(scaleMatch[1]);
    if (parsedScale !== 1 && parsedScale !== 2 && parsedScale !== 4 && parsedScale !== 8) return null;
    scale = parsedScale;
    text = text.slice(0, scaleMatch.index).trim();
  }
  let size: "w" | "l" = "w";
  if (/\.w$/.test(text)) {
    size = "w";
    text = text.slice(0, -2);
  } else if (/\.l$/.test(text)) {
    size = "l";
    text = text.slice(0, -2);
  }
  const reg = parseM68kRegister(text);
  if (!reg || (reg.kind !== "d" && reg.kind !== "a")) return null;
  return { index: { kind: reg.kind, index: reg.index }, size, scale };
}

/** Разбирает эффективный адрес/операнд M68k в структуру. */
export function parseM68kOperand(raw: string): M68kOperand {
  const text = raw.trim();
  if (!text) return { kind: "unknown", raw };

  if (text.startsWith("#")) {
    const value = parseM68kNumber(text.slice(1));
    return value === null ? { kind: "unknown", raw: text } : { kind: "imm", value };
  }

  const reg = parseM68kRegister(text);
  if (reg) {
    if (reg.kind === "d") return { kind: "dreg", index: reg.index };
    if (reg.kind === "a") return { kind: "areg", index: reg.index };
    return { kind: "special", name: reg.name };
  }

  // (An)+ и -(An)
  const postinc = /^\(\s*([^()]+)\s*\)\s*\+$/.exec(text);
  if (postinc) {
    const inner = parseM68kRegister(postinc[1]);
    if (inner?.kind === "a") return { kind: "postinc", reg: inner.index };
    return { kind: "unknown", raw: text };
  }
  const predec = /^-\s*\(\s*([^()]+)\s*\)$/.exec(text);
  if (predec) {
    const inner = parseM68kRegister(predec[1]);
    if (inner?.kind === "a") return { kind: "predec", reg: inner.index };
    return { kind: "unknown", raw: text };
  }

  // 0x10(a0), 0x10(a0,d0.w), (0x10,a0), (a0,d0.w*4), (d16,pc)
  const paren = /^(.*?)\(([^()]+)\)$/.exec(text);
  if (paren) {
    const prefix = paren[1].trim();
    const innerParts = splitM68kOperands(paren[2]);
    let offset: number | null = null;
    let offsetFromPrefix = false;
    if (prefix) {
      offset = parseM68kNumber(prefix);
      if (offset === null) return { kind: "unknown", raw: text };
      offsetFromPrefix = true;
    }

    let base: { kind: "a"; reg: number } | { kind: "pc" } | null = null;
    let index: { index: { kind: "d" | "a"; index: number }; size: "w" | "l"; scale: number } | null = null;
    let disp = offset ?? 0;

    for (const part of innerParts) {
      const partReg = parseM68kRegister(part);
      if (partReg) {
        if (partReg.kind === "a") {
          if (base) return { kind: "unknown", raw: text };
          base = { kind: "a", reg: partReg.index };
        } else if (partReg.kind === "special" && partReg.name === "pc") {
          if (base) return { kind: "unknown", raw: text };
          base = { kind: "pc" };
        } else if (partReg.kind === "d") {
          if (index) return { kind: "unknown", raw: text };
          index = { index: { kind: "d", index: partReg.index }, size: "w", scale: 1 };
        } else {
          return { kind: "unknown", raw: text };
        }
        continue;
      }
      const parsedIndex = parseIndexRegister(part);
      if (parsedIndex) {
        if (index) return { kind: "unknown", raw: text };
        index = parsedIndex;
        continue;
      }
      const number = parseM68kNumber(part);
      if (number !== null && offset === null) {
        disp = number;
        offset = number;
        continue;
      }
      return { kind: "unknown", raw: text };
    }

    if (!base) {
      if (innerParts.length === 1 && !index) {
        // (0x...) — косвенная абсолютная адресация не типична для 68000; не поддерживаем.
        return { kind: "unknown", raw: text };
      }
      return { kind: "unknown", raw: text };
    }
    if (base.kind === "a" && !index) {
      return disp === 0 && offset === null
        ? { kind: "ind", reg: base.reg }
        : { kind: "disp", disp, reg: base.reg };
    }
    if (base.kind === "pc" && !index) return { kind: "pcrel", disp, absolute: offsetFromPrefix };
    return {
      kind: "indexed",
      disp,
      base,
      index: index ? index.index : null,
      indexSize: index ? index.size : "w",
      scale: index ? index.scale : 1,
      pcDispAbsolute: base.kind === "pc" && offsetFromPrefix,
    };
  }

  const abs = parseM68kNumber(text);
  if (abs !== null) return { kind: "abs", address: abs >>> 0 };

  return { kind: "unknown", raw: text };
}

/**
 * Разбирает операнд-источник, где числовой литерал может быть непосредственным значением.
 * Плагин r2 m68k (Capstone) печатает immediate без `#` (например, `moveq 0x0, d0`),
 * а абсолютные адреса — с суффиксом `.w`/`.l` (`move.w 0x8004, 0xc00004.w`).
 * Поэтому голое число без суффикса в позиции источника трактуется как immediate.
 */
function parseM68kSourceOperand(raw: string): M68kOperand {
  const text = raw.trim();
  if (!text.startsWith("#") && !/\.(w|l)$/i.test(text)) {
    const value = parseM68kNumber(text);
    if (value !== null) return { kind: "imm", value };
  }
  return parseM68kOperand(text);
}

export interface M68kCodeImage {
  startAddress: number;
  endAddress: number;
  /** Непрерывный образ окна инструкций (big-endian байты) в hex; пропуски/`..` заполняются нулями с warning. */
  codeHex: string;
  warnings: string[];
}

function encodeHexBytes(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
  return out;
}

/**
 * Этап 7.5: собирает образ кода окна инструкций (для исполняемой модели Remake Pack).
 * Возвращает только байты окна функции (не ROM целиком).
 */
export function buildM68kCodeImage(instructions: M68kInstruction[]): M68kCodeImage {
  if (instructions.length === 0) {
    throw new Error("Cannot build M68k code image from an empty instruction list");
  }
  const startAddress = instructions[0].address >>> 0;
  const last = instructions[instructions.length - 1];
  const endAddress = (last.address + Math.max(2, Math.ceil(last.bytes.length / 2))) >>> 0;
  if (endAddress < startAddress || endAddress - startAddress > 4 * 1024 * 1024) {
    throw new Error("Invalid M68k code image range");
  }
  const image = new Uint8Array(endAddress - startAddress);
  const warnings: string[] = [];
  for (const inst of instructions) {
    const raw = inst.bytes;
    if (raw.includes(".")) {
      warnings.push(
        `Incomplete bytes '${raw}' at ${inst.address >>> 0 ? `0x${(inst.address >>> 0).toString(16).toUpperCase()}` : "0x0"} filled with zeros`,
      );
    }
    const cleaned = raw.replace(/[^0-9a-fA-F]/g, "");
    if (cleaned.length % 2 !== 0) {
      warnings.push(
        `Odd hex byte string '${raw}' at 0x${(inst.address >>> 0).toString(16).toUpperCase()} skipped`,
      );
      continue;
    }
    const offset = inst.address - startAddress;
    if (offset < 0 || offset + cleaned.length / 2 > image.length) continue;
    for (let i = 0; i < cleaned.length / 2; i++) {
      image[offset + i] = Number.parseInt(cleaned.slice(i * 2, i * 2 + 2), 16);
    }
  }
  return {
    startAddress,
    endAddress,
    codeHex: encodeHexBytes(image),
    warnings,
  };
}

/** Чистый парсер вывода `r2 ... pd N` (m68k, scr.color=0). */
export function parseM68kDisassembly(disassembly: string): M68kInstruction[] {
  const instructions: M68kInstruction[] = [];
  for (const rawLine of disassembly.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    // Формат r2: "0x00000200      4e71          nop"
    // Колонка байт может содержать "..", если r2 обрезал длинную инструкцию.
    const match = /^0x([0-9a-fA-F]+)\s+([0-9a-fA-F.]+)\s+(.+)$/.exec(line);
    if (!match) continue;
    let asmText = match[3].trim();
    const comment = asmText.indexOf(";");
    if (comment >= 0) asmText = asmText.slice(0, comment).trim();
    if (!asmText) continue;
    const parts = /^(\S+)(?:\s+(.*))?$/.exec(asmText);
    if (!parts) continue;
    const mnemonic = parts[1].toLowerCase();
    const operandText = (parts[2] ?? "").trim();
    instructions.push({
      address: parseInt(match[1], 16) >>> 0,
      bytes: match[2].toLowerCase(),
      mnemonic,
      operands: splitM68kOperands(operandText),
      operandText,
      raw: line,
    });
  }
  return instructions;
}

interface InstructionParts {
  base: string;
  suffix?: string;
  size?: M68kSize;
}

function parseMnemonic(mnemonic: string): InstructionParts {
  const [base, suffix] = mnemonic.toLowerCase().split(".");
  const size = suffix === "b" || suffix === "w" || suffix === "l" ? suffix : undefined;
  return { base, suffix, size };
}

function conditionExpression(cc: string): string | null {
  switch (cc) {
    case "hi":
      return "(flags.c === 0 && flags.z === 0)";
    case "ls":
      return "(flags.c === 1 || flags.z === 1)";
    case "cc":
    case "hs":
      return "flags.c === 0";
    case "cs":
    case "lo":
      return "flags.c === 1";
    case "ne":
      return "flags.z === 0";
    case "eq":
      return "flags.z === 1";
    case "vc":
      return "flags.v === 0";
    case "vs":
      return "flags.v === 1";
    case "pl":
      return "flags.n === 0";
    case "mi":
      return "flags.n === 1";
    case "ge":
      return "flags.n === flags.v";
    case "lt":
      return "flags.n !== flags.v";
    case "gt":
      return "(flags.z === 0 && flags.n === flags.v)";
    case "le":
      return "(flags.z === 1 || flags.n !== flags.v)";
    case "t":
      return "true";
    case "f":
    case "ra":
      return "false";
    default:
      return null;
  }
}

function sizeInBytes(size: M68kSize): number {
  return size === "b" ? 1 : size === "w" ? 2 : 4;
}

function readFunctionName(size: M68kSize): string {
  return size === "b" ? "read8" : size === "w" ? "read16" : "read32";
}

function writeFunctionName(size: M68kSize): string {
  return size === "b" ? "write8" : size === "w" ? "write16" : "write32";
}

interface OperandReadPlan {
  before: string[];
  expr: string;
  after: string[];
}

interface OperandWritePlan {
  before: string[];
  statement: string;
  after: string[];
}

interface TranslateContext {
  inst: M68kInstruction;
  nextAddress: number;
  warnings: string[];
  callTargets?: Map<number, string>;
}

interface TranslatedInstruction {
  statements: string[];
  /** Инструкция сама завершает функцию (rts/rte/stop/...). */
  terminal?: boolean;
  /** Инструкция сама выставляет pc (ветви/jmp/jsr). */
  setsPc?: boolean;
}

function regName(kind: "d" | "a", index: number): string {
  if (kind === "a" && index === 7) return "sp";
  return `${kind}${index}`;
}

function eaExpression(ctx: TranslateContext, op: M68kOperand): { before: string[]; expr: string; after: string[] } | null {
  switch (op.kind) {
    case "abs":
      return { before: [], expr: hexAddress(op.address), after: [] };
    case "ind":
      return { before: [], expr: regName("a", op.reg), after: [] };
    case "postinc":
      return {
        before: [],
        expr: regName("a", op.reg),
        after: [`${regName("a", op.reg)} = (${regName("a", op.reg)} + 4) >>> 0;`],
      };
    case "predec":
      return {
        before: [`${regName("a", op.reg)} = (${regName("a", op.reg)} - 4) >>> 0;`],
        expr: regName("a", op.reg),
        after: [],
      };
    case "disp":
      return {
        before: [],
        expr: `((${regName("a", op.reg)} + ${formatImmediate(op.disp)}) >>> 0)`,
        after: [],
      };
    case "pcrel": {
      const target = op.absolute ? op.disp : ctx.inst.address + 2 + op.disp;
      return { before: [], expr: hexAddress(target >>> 0), after: [] };
    }
    case "indexed": {
      const baseIsPc = op.base.kind === "pc";
      let baseExpr: string;
      if (op.base.kind === "pc") {
        baseExpr = hexAddress((op.pcDispAbsolute ? op.disp : ctx.inst.address + 2 + op.disp) >>> 0);
      } else {
        baseExpr = regName("a", op.base.reg);
      }
      const parts = [baseExpr];
      if (!baseIsPc && op.disp !== 0) parts.push(formatImmediate(op.disp));
      if (op.index) {
        const idx = regName(op.index.kind, op.index.index);
        const idxExpr = op.indexSize === "w" ? `_signExtend(${idx} & 0xffff, 16)` : idx;
        const scaled = op.scale === 1 ? idxExpr : `(${idxExpr} * ${op.scale})`;
        parts.push(scaled);
      }
      return { before: [], expr: `((${parts.join(" + ")}) >>> 0)`, after: [] };
    }
    default:
      return null;
  }
}

function planRead(ctx: TranslateContext, op: M68kOperand, size: M68kSize): OperandReadPlan | null {
  switch (op.kind) {
    case "dreg":
      return { before: [], expr: `d${op.index}`, after: [] };
    case "areg":
      return { before: [], expr: regName("a", op.index), after: [] };
    case "imm":
      return { before: [], expr: formatImmediate(op.value), after: [] };
    case "special":
      if (op.name === "ccr") return { before: [], expr: "_getCCR()", after: [] };
      if (op.name === "sr") return { before: [], expr: "(sr & 0xff00) | _getCCR()", after: [] };
      if (op.name === "pc") return { before: [], expr: hexAddress(ctx.inst.address), after: [] };
      return null;
    case "abs":
      return { before: [], expr: `${readFunctionName(size)}(${hexAddress(op.address)})`, after: [] };
    case "ind":
      return { before: [], expr: `${readFunctionName(size)}(${regName("a", op.reg)})`, after: [] };
    case "postinc": {
      const reg = regName("a", op.reg);
      return {
        before: [],
        expr: `${readFunctionName(size)}(${reg})`,
        after: [`${reg} = (${reg} + ${sizeInBytes(size)}) >>> 0;`],
      };
    }
    case "predec": {
      const reg = regName("a", op.reg);
      return {
        before: [`${reg} = (${reg} - ${sizeInBytes(size)}) >>> 0;`],
        expr: `${readFunctionName(size)}(${reg})`,
        after: [],
      };
    }
    case "disp":
      return {
        before: [],
        expr: `${readFunctionName(size)}(((${regName("a", op.reg)} + ${formatImmediate(op.disp)}) >>> 0))`,
        after: [],
      };
    case "pcrel": {
      const target = op.absolute ? op.disp : ctx.inst.address + 2 + op.disp;
      return { before: [], expr: `${readFunctionName(size)}(${hexAddress(target >>> 0)})`, after: [] };
    }
    case "indexed": {
      const ea = eaExpression(ctx, op);
      if (!ea) return null;
      return { before: ea.before, expr: `${readFunctionName(size)}(${ea.expr})`, after: ea.after };
    }
    default:
      return null;
  }
}

function planWrite(ctx: TranslateContext, op: M68kOperand, size: M68kSize): OperandWritePlan | null {
  const value = "_v";
  switch (op.kind) {
    case "dreg":
      return {
        before: [],
        statement: `d${op.index} = _writeD(d${op.index}, ${value}, "${size}");`,
        after: [],
      };
    case "areg":
      return {
        before: [],
        statement: `${regName("a", op.index)} = _writeA(${value}, "${size}");`,
        after: [],
      };
    case "special":
      if (op.name === "ccr") {
        return {
          before: [],
          statement: `sr = (sr & 0xff00) | (${value} & 0x1f); _setCCR(${value});`,
          after: [],
        };
      }
      if (op.name === "sr") {
        return { before: [], statement: `sr = ${value} & 0xffff; _setCCR(${value});`, after: [] };
      }
      return null;
    case "abs":
      return {
        before: [],
        statement: `${writeFunctionName(size)}(${hexAddress(op.address)}, ${value});`,
        after: [],
      };
    case "ind":
      return {
        before: [],
        statement: `${writeFunctionName(size)}(${regName("a", op.reg)}, ${value});`,
        after: [],
      };
    case "postinc": {
      const reg = regName("a", op.reg);
      return {
        before: [],
        statement: `${writeFunctionName(size)}(${reg}, ${value});`,
        after: [`${reg} = (${reg} + ${sizeInBytes(size)}) >>> 0;`],
      };
    }
    case "predec": {
      const reg = regName("a", op.reg);
      return {
        before: [`${reg} = (${reg} - ${sizeInBytes(size)}) >>> 0;`],
        statement: `${writeFunctionName(size)}(${reg}, ${value});`,
        after: [],
      };
    }
    case "disp":
      return {
        before: [],
        statement: `${writeFunctionName(size)}(((${regName("a", op.reg)} + ${formatImmediate(op.disp)}) >>> 0), ${value});`,
        after: [],
      };
    case "pcrel": {
      const target = op.absolute ? op.disp : ctx.inst.address + 2 + op.disp;
      return { before: [], statement: `${writeFunctionName(size)}(${hexAddress(target >>> 0)}, ${value});`, after: [] };
    }
    case "indexed": {
      const ea = eaExpression(ctx, op);
      if (!ea) return null;
      return {
        before: ea.before,
        statement: `${writeFunctionName(size)}(${ea.expr}, ${value});`,
        after: ea.after,
      };
    }
    default:
      return null;
  }
}

interface OperandReadWritePlan {
  before: string[];
  readExpr: string;
  afterRead: string[];
  writeBefore: string[];
  writeStatement: string;
  writeAfter: string[];
}

/**
 * План чтения и записи одного alterable-операнда для RMW-инструкций
 * (ADD/SUB/AND/OR/EOR/NOT/NEG/сдвиги/BIT/TAS).
 * Для (An)+/-(An) эффективный адрес вычисляется один раз до чтения:
 * инкремент/декремент регистра выполняется ровно один раз (после записи для (An)+,
 * до чтения для -(An)), а запись идёт по исходному эффективному адресу.
 */
function planReadWrite(ctx: TranslateContext, op: M68kOperand, size: M68kSize): OperandReadWritePlan | null {
  if (op.kind === "postinc") {
    const reg = regName("a", op.reg);
    return {
      before: [`const _ea = (${reg}) >>> 0;`],
      readExpr: `${readFunctionName(size)}(_ea)`,
      afterRead: [`${reg} = (${reg} + ${sizeInBytes(size)}) >>> 0;`],
      writeBefore: [],
      writeStatement: `${writeFunctionName(size)}(_ea, _v);`,
      writeAfter: [],
    };
  }
  if (op.kind === "predec") {
    const reg = regName("a", op.reg);
    const bytes = sizeInBytes(size);
    return {
      before: [`${reg} = (${reg} - ${bytes}) >>> 0;`, `const _ea = (${reg}) >>> 0;`],
      readExpr: `${readFunctionName(size)}(_ea)`,
      afterRead: [],
      writeBefore: [],
      writeStatement: `${writeFunctionName(size)}(_ea, _v);`,
      writeAfter: [],
    };
  }
  const read = planRead(ctx, op, size);
  const write = planWrite(ctx, op, size);
  if (!read || !write) return null;
  return {
    before: read.before,
    readExpr: read.expr,
    afterRead: read.after,
    writeBefore: write.before,
    writeStatement: write.statement,
    writeAfter: write.after,
  };
}

function parseBranchTarget(raw: string): number | null {
  const parsed = parseM68kOperand(raw);
  if (parsed.kind === "abs") return parsed.address;
  if (parsed.kind === "imm") return parsed.value >>> 0;
  return null;
}

/**
 * Абсолютный адрес цели прямого перехода/вызова (BRA/BSR/JMP/JSR) или null
 * для косвенных форм (`jsr (a0)`, `jmp d16(a0, d0.w*4)`, jump-таблицы).
 */
export function resolveDirectTransferTarget(inst: M68kInstruction): number | null {
  const base = parseMnemonic(inst.mnemonic).base;
  if (base !== "jsr" && base !== "bsr" && base !== "jmp" && base !== "bra") return null;
  if (inst.operands.length !== 1) return null;
  const op = parseM68kOperand(inst.operands[0]);
  if (op.kind === "abs") return op.address >>> 0;
  if (op.kind === "imm") return op.value >>> 0;
  if (op.kind === "pcrel") {
    return (op.absolute ? op.disp : inst.address + 2 + op.disp) >>> 0;
  }
  return null;
}

/** Имя цели прямого вызова/перехода из карты, если адрес известен (с санитизацией для комментария). */
function namedTransferComment(ctx: TranslateContext, mnemonic: string, target: number | null): string | null {
  if (target === null || !ctx.callTargets) return null;
  const name = ctx.callTargets.get(target >>> 0);
  if (!name) return null;
  const safeName = name.replace(/[^A-Za-z0-9_$]/g, "_");
  if (!safeName) return null;
  return `// ${mnemonic} -> ${safeName} (${hexAddress(target)})`;
}

function unsupported(ctx: TranslateContext): TranslatedInstruction {
  const inst = ctx.inst;
  ctx.warnings.push(`Unsupported instruction '${inst.mnemonic}' at ${hexAddress(inst.address)}`);
  const asm = `${inst.mnemonic}${inst.operandText ? " " + inst.operandText : ""}`;
  return { statements: [`// TODO(unsupported): ${asm.replace(/\*\//g, "* /")}`] };
}

function emitMove(ctx: TranslateContext, size: M68kSize, isAddressMove: boolean): TranslatedInstruction | null {
  if (ctx.inst.operands.length !== 2) return null;
  const src = parseM68kSourceOperand(ctx.inst.operands[0]);
  const dst = parseM68kOperand(ctx.inst.operands[1]);
  const read = planRead(ctx, src, size);
  const write = planWrite(ctx, dst, size);
  if (!read || !write) return null;

  const statements: string[] = [];
  statements.push(...read.before);
  statements.push(`const _v = ${read.expr};`);
  statements.push(...read.after);
  statements.push(...write.before);
  statements.push(write.statement);
  statements.push(...write.after);

  const dstIsSpecial = dst.kind === "special";
  const moveToAddress = isAddressMove || dst.kind === "areg";
  if (!moveToAddress && !dstIsSpecial) {
    statements.push(`_setLogicFlags(_v, "${size}");`);
  }
  return { statements };
}

function emitAddSub(
  ctx: TranslateContext,
  kind: "add" | "sub",
  size: M68kSize,
  withExtend = false,
): TranslatedInstruction | null {
  if (ctx.inst.operands.length !== 2) return null;
  const src = parseM68kSourceOperand(ctx.inst.operands[0]);
  const dst = parseM68kOperand(ctx.inst.operands[1]);
  const srcRead = planRead(ctx, src, size);
  if (!srcRead) return null;

  const statements: string[] = [];
  statements.push(...srcRead.before);
  statements.push(`const _s = ${srcRead.expr};`);
  statements.push(...srcRead.after);

  if (dst.kind === "areg") {
    if (withExtend) return null;
    const srcExpr = size === "w" ? `_signExtend(_s & 0xffff, 16)` : "_s";
    const reg = regName("a", dst.index);
    const op = kind === "add" ? "+" : "-";
    statements.push(`${reg} = (${reg} ${op} (${srcExpr})) >>> 0;`);
    return { statements };
  }

  const dstPlan = planReadWrite(ctx, dst, size);
  if (!dstPlan) return null;

  statements.push(...dstPlan.before);
  statements.push(`const _d = ${dstPlan.readExpr};`);
  statements.push(...dstPlan.afterRead);
  if (kind === "add") {
    statements.push(
      withExtend
        ? `const _v = _setAddFlags(_d, _s, "${size}", flags.x, true);`
        : `const _v = _setAddFlags(_d, _s, "${size}");`,
    );
  } else {
    statements.push(
      withExtend
        ? `const _v = _setSubFlags(_d, _s, "${size}", true, flags.x, true);`
        : `const _v = _setSubFlags(_d, _s, "${size}");`,
    );
  }
  statements.push(...dstPlan.writeBefore);
  statements.push(dstPlan.writeStatement);
  statements.push(...dstPlan.writeAfter);
  return { statements };
}

function emitImmediateArithmetic(
  ctx: TranslateContext,
  kind: "add" | "sub",
  size: M68kSize,
): TranslatedInstruction | null {
  if (ctx.inst.operands.length !== 2) return null;
  const src = parseM68kSourceOperand(ctx.inst.operands[0]);
  const dst = parseM68kOperand(ctx.inst.operands[1]);
  if (src.kind !== "imm") return null;
  const srcRead = planRead(ctx, src, size);
  if (!srcRead) return null;

  if (dst.kind === "areg") {
    const imm = formatImmediate(src.value);
    const reg = regName("a", dst.index);
    const op = kind === "add" ? "+" : "-";
    return { statements: [`${reg} = (${reg} ${op} ${imm}) >>> 0;`] };
  }
  const dstPlan = planReadWrite(ctx, dst, size);
  if (!dstPlan) return null;
  const helper = kind === "add" ? "_setAddFlags" : "_setSubFlags";
  const statements = [
    ...dstPlan.before,
    `const _d = ${dstPlan.readExpr};`,
    ...dstPlan.afterRead,
    `const _v = ${helper}(_d, ${srcRead.expr}, "${size}");`,
    ...dstPlan.writeBefore,
    dstPlan.writeStatement,
    ...dstPlan.writeAfter,
  ];
  return { statements };
}

function emitLogic(ctx: TranslateContext, kind: "and" | "or" | "eor", size: M68kSize): TranslatedInstruction | null {
  if (ctx.inst.operands.length !== 2) return null;
  const src = parseM68kSourceOperand(ctx.inst.operands[0]);
  const dst = parseM68kOperand(ctx.inst.operands[1]);
  const srcRead = planRead(ctx, src, size);
  if (!srcRead) return null;

  // ANDI/ORI/EORI -> CCR/SR
  if (dst.kind === "special" && (dst.name === "ccr" || dst.name === "sr")) {
    if (src.kind !== "imm") return null;
    const imm = formatImmediate(src.value);
    const jsOp = kind === "and" ? "&" : kind === "or" ? "|" : "^";
    if (dst.name === "ccr") {
      return { statements: [`_setCCR(_getCCR() ${jsOp} ${imm}); sr = (sr & 0xff00) | _getCCR();`] };
    }
    return { statements: [`sr = (sr ${jsOp} ${imm}) & 0xffff; _setCCR(sr);`] };
  }

  const dstPlan = planReadWrite(ctx, dst, size);
  if (!dstPlan) return null;
  const jsOp = kind === "and" ? "&" : kind === "or" ? "|" : "^";
  const statements = [
    ...srcRead.before,
    `const _s = ${srcRead.expr};`,
    ...srcRead.after,
    ...dstPlan.before,
    `const _d = ${dstPlan.readExpr};`,
    ...dstPlan.afterRead,
    `const _v = _setLogicFlags(_d ${jsOp} _s, "${size}");`,
    ...dstPlan.writeBefore,
    dstPlan.writeStatement,
    ...dstPlan.writeAfter,
  ];
  return { statements };
}

function emitCompare(ctx: TranslateContext, size: M68kSize): TranslatedInstruction | null {
  if (ctx.inst.operands.length !== 2) return null;
  const src = parseM68kSourceOperand(ctx.inst.operands[0]);
  const dst = parseM68kOperand(ctx.inst.operands[1]);
  if (dst.kind === "areg") {
    const srcRead = planRead(ctx, src, size);
    if (!srcRead) return null;
    const srcExpr = size === "w" ? `_signExtend(${srcRead.expr} & 0xffff, 16)` : srcRead.expr;
    return {
      statements: [
        ...srcRead.before,
        `const _s = ${srcExpr};`,
        ...srcRead.after,
        `_setSubFlags(${regName("a", dst.index)}, _s, "l", false);`,
      ],
    };
  }
  const srcRead = planRead(ctx, src, size);
  const dstRead = planRead(ctx, dst, size);
  if (!srcRead || !dstRead) return null;
  return {
    statements: [
      ...srcRead.before,
      `const _s = ${srcRead.expr};`,
      ...srcRead.after,
      ...dstRead.before,
      `const _d = ${dstRead.expr};`,
      ...dstRead.after,
      `_setSubFlags(_d, _s, "${size}", false);`,
    ],
  };
}

function emitShift(ctx: TranslateContext, kind: string, size: M68kSize): TranslatedInstruction | null {
  if (ctx.inst.operands.length === 0) return null;
  const countOperand = ctx.inst.operands.length === 2 ? parseM68kSourceOperand(ctx.inst.operands[0]) : null;
  const dst = parseM68kOperand(ctx.inst.operands[ctx.inst.operands.length - 1]);
  let countExpr = "1";
  if (countOperand) {
    if (countOperand.kind === "imm") countExpr = formatImmediate(countOperand.value);
    else if (countOperand.kind === "dreg") countExpr = `d${countOperand.index}`;
    else return null;
  }
  const dstPlan = planReadWrite(ctx, dst, size);
  if (!dstPlan) return null;
  return {
    statements: [
      ...dstPlan.before,
      `const _d = ${dstPlan.readExpr};`,
      ...dstPlan.afterRead,
      `const _v = _shift("${kind}", _d, ${countExpr}, "${size}");`,
      ...dstPlan.writeBefore,
      dstPlan.writeStatement,
      ...dstPlan.writeAfter,
    ],
  };
}

function emitBitOp(ctx: TranslateContext, kind: "btst" | "bchg" | "bclr" | "bset"): TranslatedInstruction | null {
  if (ctx.inst.operands.length !== 2) return null;
  const bitOp = parseM68kSourceOperand(ctx.inst.operands[0]);
  const dst = parseM68kOperand(ctx.inst.operands[1]);
  let bitRead: OperandReadPlan | null;
  if (bitOp.kind === "imm") bitRead = { before: [], expr: formatImmediate(bitOp.value), after: [] };
  else if (bitOp.kind === "dreg") bitRead = { before: [], expr: `d${bitOp.index}`, after: [] };
  else return null;

  const statements: string[] = [];
  statements.push(...bitRead.before);
  statements.push(`const _bit = ${bitRead.expr};`);
  statements.push(...bitRead.after);

  if (dst.kind === "dreg") {
    const reg = `d${dst.index}`;
    statements.push(`flags.z = ((${reg} >>> (_bit & 31)) & 1) === 0 ? 1 : 0;`);
    if (kind === "bchg") statements.push(`${reg} = (${reg} ^ (1 << (_bit & 31))) >>> 0;`);
    if (kind === "bclr") statements.push(`${reg} = (${reg} & ~(1 << (_bit & 31))) >>> 0;`);
    if (kind === "bset") statements.push(`${reg} = (${reg} | (1 << (_bit & 31))) >>> 0;`);
    return { statements };
  }

  const dstPlan = planReadWrite(ctx, dst, "b");
  if (!dstPlan) return null;
  statements.push(...dstPlan.before);
  statements.push(`const _d = ${dstPlan.readExpr};`);
  statements.push(...dstPlan.afterRead);
  statements.push(`const _mask = (1 << (_bit & 7)) & 0xff;`);
  statements.push(`flags.z = (_d & _mask) === 0 ? 1 : 0;`);
  if (kind === "btst") return { statements };
  if (kind === "bchg") statements.push(`const _v = _d ^ _mask;`);
  if (kind === "bclr") statements.push(`const _v = _d & ~_mask & 0xff;`);
  if (kind === "bset") statements.push(`const _v = _d | _mask;`);
  statements.push(...dstPlan.writeBefore);
  statements.push(dstPlan.writeStatement);
  statements.push(...dstPlan.writeAfter);
  return { statements };
}

function expandRegisterList(text: string): string[] | null {
  const regs: string[] = [];
  const addReg = (name: string): boolean => {
    // В сгенерированном TS регистр a7 называется sp.
    const normalized = name === "a7" ? "sp" : name;
    if (regs.includes(normalized)) return false;
    regs.push(normalized);
    return true;
  };
  const parts = text.split("/").map((part) => part.trim().toLowerCase());
  if (parts.length === 0) return null;
  for (const part of parts) {
    const range = /^([da])([0-7])\s*-\s*([da])([0-7])$/.exec(part);
    if (range) {
      if (range[1] !== range[3]) return null;
      const start = Number(range[2]);
      const end = Number(range[4]);
      if (start > end) return null;
      for (let i = start; i <= end; i++) {
        if (!addReg(`${range[1]}${i}`)) return null;
      }
      continue;
    }
    const single = /^(?:([da])([0-7])|sp)$/.exec(part);
    if (single) {
      const name = part === "sp" ? "sp" : `${single[1]}${single[2]}`;
      if (!addReg(name)) return null;
      continue;
    }
    return null;
  }
  return regs.length > 0 ? regs : null;
}

function emitMovem(ctx: TranslateContext, size: M68kSize): TranslatedInstruction | null {
  if (ctx.inst.operands.length !== 2) return null;
  const first = ctx.inst.operands[0];
  const second = ctx.inst.operands[1];
  const firstRegs = expandRegisterList(first);
  const secondRegs = expandRegisterList(second);
  const byteSize = size === "b" ? 2 : sizeInBytes(size);
  const loadFn = size === "w" ? "read16" : "read32";
  const storeFn = size === "w" ? "write16" : "write32";

  // MOVEM.L d0-d7/a0-a6, -(sp) / (a0) ... (store registers to memory)
  if (firstRegs && !secondRegs) {
    const mem = parseM68kOperand(second);
    const statements: string[] = [];
    const valueFor = (reg: string): string => (size === "w" ? `(${reg} & 0xffff)` : `(${reg} >>> 0)`);

    if (mem.kind === "predec") {
      const base = regName("a", mem.reg);
      const ordered = [...firstRegs].reverse();
      for (const reg of ordered) {
        statements.push(`${base} = (${base} - ${byteSize}) >>> 0;`);
        statements.push(`${storeFn}(${base}, ${valueFor(reg)});`);
      }
      return { statements };
    }

    if (mem.kind === "ind") {
      const base = regName("a", mem.reg);
      statements.push(`const _base = ${base};`);
      firstRegs.forEach((reg, i) => {
        statements.push(`${storeFn}((_base + ${i * byteSize}) >>> 0, ${valueFor(reg)});`);
      });
      return { statements };
    }
    if (mem.kind === "postinc") {
      const base = regName("a", mem.reg);
      firstRegs.forEach((reg, i) => {
        statements.push(`${storeFn}((${base} + ${i * byteSize}) >>> 0, ${valueFor(reg)});`);
      });
      statements.push(`${base} = (${base} + ${firstRegs.length * byteSize}) >>> 0;`);
      return { statements };
    }
    const ea = eaExpression(ctx, mem);
    if (!ea) return null;
    statements.push(...ea.before);
    statements.push(`const _base = ${ea.expr};`);
    firstRegs.forEach((reg, i) => {
      statements.push(`${storeFn}((_base + ${i * byteSize}) >>> 0, ${valueFor(reg)});`);
    });
    statements.push(...ea.after);
    return { statements };
  }

  // MOVEM.L (sp)+, d0-d7/a0-a6 / (a0), reglist (load registers from memory)
  if (!firstRegs && secondRegs) {
    const mem = parseM68kOperand(first);
    const statements: string[] = [];
    const loadInto = (reg: string, expr: string): string[] => {
      // MOVEM.W при загрузке в регистр знаково расширяет слово до 32 бит.
      const valueExpr =
        size === "w" ? `_signExtend((${expr}) & 0xffff, 16) >>> 0` : `(${expr}) >>> 0`;
      if (/^d[0-7]$/.test(reg)) return [`${reg} = _writeD(${reg}, ${valueExpr}, "l");`];
      if (reg === "sp" || /^a[0-7]$/.test(reg)) return [`${reg} = _writeA(${valueExpr}, "l");`];
      return [];
    };

    if (mem.kind === "postinc") {
      const base = regName("a", mem.reg);
      for (const reg of secondRegs) {
        statements.push(`const _${reg} = ${loadFn}(${base});`);
        statements.push(...loadInto(reg, `_${reg}`));
        statements.push(`${base} = (${base} + ${byteSize}) >>> 0;`);
      }
      return { statements };
    }
    if (mem.kind === "predec") return null;
    if (mem.kind === "ind") {
      const base = regName("a", mem.reg);
      statements.push(`const _base = ${base};`);
      secondRegs.forEach((reg, i) => {
        statements.push(`const _${reg} = ${loadFn}((_base + ${i * byteSize}) >>> 0);`);
        statements.push(...loadInto(reg, `_${reg}`));
      });
      return { statements };
    }
    const ea = eaExpression(ctx, mem);
    if (!ea) return null;
    statements.push(...ea.before);
    statements.push(`const _base = ${ea.expr};`);
    secondRegs.forEach((reg, i) => {
      statements.push(`const _${reg} = ${loadFn}((_base + ${i * byteSize}) >>> 0);`);
      statements.push(...loadInto(reg, `_${reg}`));
    });
    statements.push(...ea.after);
    return { statements };
  }

  return null;
}

function translateInstruction(ctx: TranslateContext): TranslatedInstruction {
  const inst = ctx.inst;
  const { base, suffix, size: explicitSize } = parseMnemonic(inst.mnemonic);
  const linearSize: M68kSize = explicitSize ?? "w";
  const longSize: M68kSize = explicitSize ?? "l";

  switch (base) {
    case "nop":
      return { statements: ["// nop"] };
    case "rts":
      return {
        statements: ["// return from subroutine (return address is restored by the M68k stack)", "return;"],
        terminal: true,
      };
    case "rte":
    case "rtr":
    case "trap":
    case "stop":
      return { statements: [`// ${inst.mnemonic}${inst.operandText ? " " + inst.operandText : ""}`, "return;"], terminal: true };
    case "illegal":
      return { statements: ["// illegal instruction", "return;"], terminal: true };
    case "reset":
      return { statements: ["// reset external devices"], terminal: false };
    case "move":
      return emitMove(ctx, linearSize, false) ?? unsupported(ctx);
    case "movea":
      return emitMove(ctx, longSize, true) ?? unsupported(ctx);
    case "moveq": {
      if (inst.operands.length !== 2) return unsupported(ctx);
      const imm = parseM68kSourceOperand(inst.operands[0]);
      const dst = parseM68kOperand(inst.operands[1]);
      if (imm.kind !== "imm" || dst.kind !== "dreg") return unsupported(ctx);
      return {
        statements: [
          `const _v = _signExtend(${formatImmediate(imm.value)} & 0xff, 8) >>> 0;`,
          `d${dst.index} = _v;`,
          `_setLogicFlags(_v, "l");`,
        ],
      };
    }
    case "lea": {
      if (inst.operands.length !== 2) return unsupported(ctx);
      const src = parseM68kOperand(inst.operands[0]);
      const dst = parseM68kOperand(inst.operands[1]);
      if (dst.kind !== "areg") return unsupported(ctx);
      const ea = eaExpression(ctx, src);
      if (!ea) return unsupported(ctx);
      return {
        statements: [
          ...ea.before,
          `${regName("a", dst.index)} = (${ea.expr}) >>> 0;`,
          ...ea.after,
        ],
      };
    }
    case "pea": {
      if (inst.operands.length !== 1) return unsupported(ctx);
      const src = parseM68kOperand(inst.operands[0]);
      const ea = eaExpression(ctx, src);
      if (!ea) return unsupported(ctx);
      return {
        statements: [
          ...ea.before,
          `const _ea = (${ea.expr}) >>> 0;`,
          ...ea.after,
          "sp = (sp - 4) >>> 0;",
          "write32(sp, _ea);",
        ],
      };
    }
    case "add":
      return emitAddSub(ctx, "add", linearSize) ?? unsupported(ctx);
    case "addx":
      return emitAddSub(ctx, "add", linearSize, true) ?? unsupported(ctx);
    case "adda":
      return emitAddSub(ctx, "add", longSize) ?? unsupported(ctx);
    case "sub":
      return emitAddSub(ctx, "sub", linearSize) ?? unsupported(ctx);
    case "subx":
      return emitAddSub(ctx, "sub", linearSize, true) ?? unsupported(ctx);
    case "suba":
      return emitAddSub(ctx, "sub", longSize) ?? unsupported(ctx);
    case "addq":
      return emitImmediateArithmetic(ctx, "add", longSize) ?? unsupported(ctx);
    case "subq":
      return emitImmediateArithmetic(ctx, "sub", longSize) ?? unsupported(ctx);
    case "addi":
      return emitImmediateArithmetic(ctx, "add", linearSize) ?? unsupported(ctx);
    case "subi":
      return emitImmediateArithmetic(ctx, "sub", linearSize) ?? unsupported(ctx);
    case "and":
    case "andi":
      return emitLogic(ctx, "and", linearSize) ?? unsupported(ctx);
    case "or":
    case "ori":
      return emitLogic(ctx, "or", linearSize) ?? unsupported(ctx);
    case "eor":
    case "eori":
      return emitLogic(ctx, "eor", linearSize) ?? unsupported(ctx);
    case "cmp":
      return emitCompare(ctx, linearSize) ?? unsupported(ctx);
    case "cmpa":
      return emitCompare(ctx, longSize) ?? unsupported(ctx);
    case "cmpi": {
      if (inst.operands.length !== 2) return unsupported(ctx);
      const src = parseM68kSourceOperand(inst.operands[0]);
      const dst = parseM68kOperand(inst.operands[1]);
      if (src.kind !== "imm") return unsupported(ctx);
      const dstRead = planRead(ctx, dst, linearSize);
      if (!dstRead) return unsupported(ctx);
      return {
        statements: [
          ...dstRead.before,
          `const _d = ${dstRead.expr};`,
          ...dstRead.after,
          `_setSubFlags(_d, ${formatImmediate(src.value)}, "${linearSize}", false);`,
        ],
      };
    }
    case "clr": {
      if (inst.operands.length !== 1) return unsupported(ctx);
      const dst = parseM68kOperand(inst.operands[0]);
      const write = planWrite(ctx, dst, linearSize);
      if (!write) return unsupported(ctx);
      return {
        statements: [
          "const _v = 0;",
          ...write.before,
          write.statement,
          ...write.after,
          "flags.n = 0; flags.z = 1; flags.v = 0; flags.c = 0;",
        ],
      };
    }
    case "tst": {
      if (inst.operands.length !== 1) return unsupported(ctx);
      const dst = parseM68kOperand(inst.operands[0]);
      const read = planRead(ctx, dst, linearSize);
      if (!read) return unsupported(ctx);
      return {
        statements: [
          ...read.before,
          `const _d = ${read.expr};`,
          ...read.after,
          `_setLogicFlags(_d, "${linearSize}");`,
        ],
      };
    }
    case "not": {
      if (inst.operands.length !== 1) return unsupported(ctx);
      const dst = parseM68kOperand(inst.operands[0]);
      const plan = planReadWrite(ctx, dst, linearSize);
      if (!plan) return unsupported(ctx);
      return {
        statements: [
          ...plan.before,
          `const _d = ${plan.readExpr};`,
          ...plan.afterRead,
          `const _v = _setLogicFlags(~_d, "${linearSize}");`,
          ...plan.writeBefore,
          plan.writeStatement,
          ...plan.writeAfter,
        ],
      };
    }
    case "neg": {
      if (inst.operands.length !== 1) return unsupported(ctx);
      const dst = parseM68kOperand(inst.operands[0]);
      const plan = planReadWrite(ctx, dst, linearSize);
      if (!plan) return unsupported(ctx);
      return {
        statements: [
          ...plan.before,
          `const _d = ${plan.readExpr};`,
          ...plan.afterRead,
          `const _v = _setSubFlags(0, _d, "${linearSize}");`,
          ...plan.writeBefore,
          plan.writeStatement,
          ...plan.writeAfter,
        ],
      };
    }
    case "swap": {
      if (inst.operands.length !== 1) return unsupported(ctx);
      const dst = parseM68kOperand(inst.operands[0]);
      if (dst.kind !== "dreg") return unsupported(ctx);
      const reg = `d${dst.index}`;
      return {
        statements: [
          `const _v = (((${reg} & 0xffff) << 16) | ((${reg} >>> 16) & 0xffff)) >>> 0;`,
          `${reg} = _v;`,
          `_setLogicFlags(_v, "l");`,
        ],
      };
    }
    case "ext": {
      if (inst.operands.length !== 1) return unsupported(ctx);
      const dst = parseM68kOperand(inst.operands[0]);
      if (dst.kind !== "dreg") return unsupported(ctx);
      const reg = `d${dst.index}`;
      const targetSize: M68kSize = suffix === "l" ? "l" : "w";
      if (targetSize === "w") {
        return {
          statements: [
            `const _v = _signExtend(${reg} & 0xff, 8);`,
            `${reg} = _writeD(${reg}, _v, "w");`,
            `_setLogicFlags(_v, "w");`,
          ],
        };
      }
      return {
        statements: [
          `const _v = _signExtend(${reg} & 0xffff, 16) >>> 0;`,
          `${reg} = _v;`,
          `_setLogicFlags(_v, "l");`,
        ],
      };
    }
    case "exg": {
      if (inst.operands.length !== 2) return unsupported(ctx);
      const a = parseM68kOperand(inst.operands[0]);
      const b = parseM68kOperand(inst.operands[1]);
      const regNameOf = (op: M68kOperand): string | null => {
        if (op.kind === "dreg") return `d${op.index}`;
        if (op.kind === "areg") return regName("a", op.index);
        return null;
      };
      const ra = regNameOf(a);
      const rb = regNameOf(b);
      if (!ra || !rb) return unsupported(ctx);
      return {
        statements: [`const _tmp = ${ra};`, `${ra} = ${rb};`, `${rb} = _tmp;`],
      };
    }
    case "mulu":
    case "muls": {
      if (inst.operands.length !== 2) return unsupported(ctx);
      const src = parseM68kSourceOperand(inst.operands[0]);
      const dst = parseM68kOperand(inst.operands[1]);
      if (dst.kind !== "dreg") return unsupported(ctx);
      const srcRead = planRead(ctx, src, "w");
      if (!srcRead) return unsupported(ctx);
      const reg = `d${dst.index}`;
      const statements = [
        ...srcRead.before,
        `const _s = ${srcRead.expr};`,
        ...srcRead.after,
        ...(base === "mulu"
          ? [`const _v = (((${reg} & 0xffff) * (_s & 0xffff)) >>> 0);`]
          : [`const _v = (Math.imul(_signExtend(${reg} & 0xffff, 16), _signExtend(_s & 0xffff, 16)) >>> 0);`]),
        `${reg} = _v;`,
        `_setLogicFlags(_v, "l");`,
      ];
      return { statements };
    }
    case "divu":
    case "divs": {
      if (inst.operands.length !== 2) return unsupported(ctx);
      const src = parseM68kSourceOperand(inst.operands[0]);
      const dst = parseM68kOperand(inst.operands[1]);
      if (dst.kind !== "dreg") return unsupported(ctx);
      const srcRead = planRead(ctx, src, "w");
      if (!srcRead) return unsupported(ctx);
      const reg = `d${dst.index}`;
      const statements = [...srcRead.before, `const _s = ${srcRead.expr};`, ...srcRead.after];
      if (base === "divu") {
        statements.push(
          "const _divisor = _s & 0xffff;",
          "if (_divisor === 0) { return; }",
          `const _quot = Math.floor((${reg} >>> 0) / _divisor);`,
          "if (_quot > 0xffff) { flags.v = 1; flags.c = 0; } else {",
          `  const _rem = (${reg} >>> 0) % _divisor;`,
          `  ${reg} = (((_rem & 0xffff) << 16) | (_quot & 0xffff)) >>> 0;`,
          `  flags.v = 0; flags.c = 0; flags.n = (_quot >>> 15) & 1; flags.z = (_quot & 0xffff) === 0 ? 1 : 0;`,
          "}",
        );
      } else {
        statements.push(
          "const _divisor = _signExtend(_s & 0xffff, 16);",
          "if (_divisor === 0) { return; }",
          `const _dividend = ${reg} | 0;`,
          "const _quot = Math.trunc(_dividend / _divisor);",
          "if (_quot < -32768 || _quot > 32767) { flags.v = 1; flags.c = 0; } else {",
          "  const _rem = _dividend % _divisor;",
          `  ${reg} = (((_rem & 0xffff) << 16) | (_quot & 0xffff)) >>> 0;`,
          "  flags.v = 0; flags.c = 0; flags.n = ((_quot & 0xffff) >>> 15) & 1; flags.z = (_quot & 0xffff) === 0 ? 1 : 0;",
          "}",
        );
      }
      return { statements };
    }
    case "btst":
    case "bchg":
    case "bclr":
    case "bset": {
      const result = emitBitOp(ctx, base as "btst" | "bchg" | "bclr" | "bset");
      return result ?? unsupported(ctx);
    }
    case "lsl":
    case "lsr":
    case "asl":
    case "asr":
    case "rol":
    case "ror":
      return emitShift(ctx, base, linearSize) ?? unsupported(ctx);
    case "movem":
      return emitMovem(ctx, longSize) ?? unsupported(ctx);
    case "link": {
      if (inst.operands.length !== 2) return unsupported(ctx);
      const dst = parseM68kOperand(inst.operands[0]);
      const disp = parseM68kSourceOperand(inst.operands[1]);
      if (dst.kind !== "areg" || disp.kind !== "imm") return unsupported(ctx);
      const reg = regName("a", dst.index);
      const signedDisp = ((disp.value & 0xffff) << 16) >> 16;
      return {
        statements: [
          "sp = (sp - 4) >>> 0;",
          `write32(sp, ${reg});`,
          `${reg} = sp;`,
          `sp = (sp + ${formatImmediate(signedDisp)}) >>> 0;`,
        ],
      };
    }
    case "unlk": {
      if (inst.operands.length !== 1) return unsupported(ctx);
      const dst = parseM68kOperand(inst.operands[0]);
      if (dst.kind !== "areg") return unsupported(ctx);
      const reg = regName("a", dst.index);
      return {
        statements: [
          `sp = ${reg};`,
          `${reg} = read32(sp);`,
          "sp = (sp + 4) >>> 0;",
        ],
      };
    }
    case "tas": {
      if (inst.operands.length !== 1) return unsupported(ctx);
      const dst = parseM68kOperand(inst.operands[0]);
      const plan = planReadWrite(ctx, dst, "b");
      if (!plan) return unsupported(ctx);
      return {
        statements: [
          ...plan.before,
          `const _d = ${plan.readExpr};`,
          ...plan.afterRead,
          `_setLogicFlags(_d, "b");`,
          `const _v = _d | 0x80;`,
          ...plan.writeBefore,
          plan.writeStatement,
          ...plan.writeAfter,
        ],
      };
    }
    case "bra":
    case "bsr": {
      if (inst.operands.length !== 1) return unsupported(ctx);
      const target = parseBranchTarget(inst.operands[0]);
      if (target === null) return unsupported(ctx);
      const transferTarget = base === "bra" ? resolveDirectTransferTarget(inst) : target;
      const comment = namedTransferComment(ctx, base, transferTarget);
      if (base === "bra") {
        return {
          statements: [...(comment ? [comment] : []), `pc = ${hexAddress(target)};`],
          setsPc: true,
        };
      }
      return {
        statements: [
          ...(comment ? [comment] : []),
          "sp = (sp - 4) >>> 0;",
          `write32(sp, ${hexAddress(ctx.nextAddress)});`,
          `pc = ${hexAddress(target)};`,
        ],
        setsPc: true,
      };
    }
    case "jmp":
    case "jsr": {
      if (inst.operands.length !== 1) return unsupported(ctx);
      const targetOp = parseM68kOperand(inst.operands[0]);
      // Для JMP/JSR/LEA/PEA эффективный адрес не разыменовывается.
      const ea = eaExpression(ctx, targetOp);
      if (!ea) return unsupported(ctx);
      const comment = namedTransferComment(ctx, base, resolveDirectTransferTarget(inst));
      const statements = [
        ...(comment ? [comment] : []),
        ...ea.before,
        `const _target = (${ea.expr}) >>> 0;`,
        ...ea.after,
      ];
      if (base === "jsr") {
        statements.push("sp = (sp - 4) >>> 0;", `write32(sp, ${hexAddress(ctx.nextAddress)});`);
      }
      statements.push("pc = _target;");
      return { statements, setsPc: true };
    }
    default:
      break;
  }

  // Условные ветви Bcc и DBcc.
  if (/^b[a-z]{1,2}$/.test(base) && base !== "bsr") {
    const cc = base.slice(1);
    const cond = conditionExpression(cc);
    if (cond && inst.operands.length === 1) {
      const target = parseBranchTarget(inst.operands[0]);
      if (target !== null) {
        return {
          statements: [
            `if (${cond}) { pc = ${hexAddress(target)}; } else { pc = ${hexAddress(ctx.nextAddress)}; }`,
          ],
          setsPc: true,
        };
      }
    }
  }

  if (/^db/.test(base) && inst.operands.length === 2) {
    const cc = base.slice(2);
    const cond = conditionExpression(cc);
    const reg = parseM68kOperand(inst.operands[0]);
    const target = parseBranchTarget(inst.operands[1]);
    if (cond && reg.kind === "dreg" && target !== null) {
      const r = `d${reg.index}`;
      const branchCond = cond === "false" ? "true" : `!(${cond})`;
      return {
        statements: [
          `${r} = ((${r} & 0xffff0000) | ((${r} - 1) & 0xffff)) >>> 0;`,
          `if ((${r} & 0xffff) !== 0xffff && ${branchCond}) { pc = ${hexAddress(target)}; } else { pc = ${hexAddress(ctx.nextAddress)}; }`,
        ],
        setsPc: true,
      };
    }
  }

  return unsupported(ctx);
}

function pushCommentLines(lines: string[], label: string, text: string): void {
  const normalized = text.replace(/[\r\n]+/g, "\n").trim();
  if (!normalized) return;
  for (const rawLine of normalized.split("\n")) {
    const line = rawLine.trim().slice(0, 400);
    if (line) lines.push(`// ${label}: ${line}`);
  }
}

function generateTypeScript(
  name: string,
  instructions: M68kInstruction[],
  startAddress: number,
  endAddress: number,
  source: string | undefined,
  description?: string,
  comments?: string[],
  warnings: string[] = [],
  callTargets?: Map<number, string>,
): string {
  const lines: string[] = [];
  lines.push("// Auto-generated by AI Genesis Reverser (Stage 5.2: LogicAnalyzerAgent / LogicConverterTool).");
  lines.push("// Deterministic Motorola 68000 -> TypeScript translation; review before reuse.");
  if (source) lines.push(`// Source: ${source.replace(/[\r\n]/g, " ")}`);
  lines.push(`// Function: ${name}`);
  lines.push(`// Address range: ${hexAddress(startAddress)}..${hexAddress(endAddress)} (${instructions.length} instructions)`);
  if (description) pushCommentLines(lines, "Description", description);
  if (comments) {
    for (const comment of comments) pushCommentLines(lines, "Note", comment);
  }
  lines.push("");
  lines.push("export interface M68kMemory {");
  lines.push("  read8(address: number): number;");
  lines.push("  read16(address: number): number;");
  lines.push("  read32(address: number): number;");
  lines.push("  write8(address: number, value: number): void;");
  lines.push("  write16(address: number, value: number): void;");
  lines.push("  write32(address: number, value: number): void;");
  lines.push("}");
  lines.push("");
  lines.push('export type M68kSize = "b" | "w" | "l";');
  lines.push("");
  lines.push(`export function ${name}(memory: M68kMemory): void {`);
  lines.push("  let d0 = 0, d1 = 0, d2 = 0, d3 = 0, d4 = 0, d5 = 0, d6 = 0, d7 = 0;");
  lines.push("  let a0 = 0, a1 = 0, a2 = 0, a3 = 0, a4 = 0, a5 = 0, a6 = 0, sp = 0;");
  lines.push("  let sr = 0x2700;");
  lines.push("  const flags = { n: 0, z: 0, v: 0, c: 0, x: 0 };");
  lines.push(`  let pc = ${hexAddress(startAddress)};`);
  lines.push("");
  lines.push("  const read8 = (address: number): number => memory.read8(address & 0xffffff) & 0xff;");
  lines.push("  const read16 = (address: number): number => memory.read16(address & 0xffffff) & 0xffff;");
  lines.push("  const read32 = (address: number): number => memory.read32(address & 0xffffff) >>> 0;");
  lines.push("  const write8 = (address: number, value: number): void => { memory.write8(address & 0xffffff, value & 0xff); };");
  lines.push("  const write16 = (address: number, value: number): void => { memory.write16(address & 0xffffff, value & 0xffff); };");
  lines.push("  const write32 = (address: number, value: number): void => { memory.write32(address & 0xffffff, value & 0xffffffff); };");
  lines.push('  const _mask = (size: M68kSize): number => (size === "b" ? 0xff : size === "w" ? 0xffff : 0xffffffff);');
  lines.push('  const _bits = (size: M68kSize): number => (size === "b" ? 8 : size === "w" ? 16 : 32);');
  lines.push("  const _signExtend = (value: number, bits: number): number => {");
  lines.push("    const shift = 32 - bits;");
  lines.push("    return (value << shift) >> shift;");
  lines.push("  };");
  lines.push("  const _writeD = (old: number, value: number, size: M68kSize): number => {");
  lines.push("    const mask = _mask(size);");
  lines.push('    if (size === "l") return (value & 0xffffffff) >>> 0;');
  lines.push("    return ((old & ~mask) | (value & mask)) >>> 0;");
  lines.push("  };");
  lines.push("  const _writeA = (value: number, size: M68kSize): number => {");
  lines.push('    if (size === "w") return _signExtend(value & 0xffff, 16) >>> 0;');
  lines.push("    return value >>> 0;");
  lines.push("  };");
  lines.push("  const _setLogicFlags = (value: number, size: M68kSize): number => {");
  lines.push("    const masked = (value & _mask(size)) >>> 0;");
  lines.push("    flags.n = (masked >>> (_bits(size) - 1)) & 1;");
  lines.push("    flags.z = masked === 0 ? 1 : 0;");
  lines.push("    flags.v = 0;");
  lines.push("    flags.c = 0;");
  lines.push("    return masked;");
  lines.push("  };");
  lines.push("  const _setAddFlags = (dest: number, src: number, size: M68kSize, carryIn = 0, preserveZ = false): number => {");
  lines.push("    const bits = _bits(size);");
  lines.push("    const mask = _mask(size);");
  lines.push("    const a = (dest & mask) >>> 0;");
  lines.push("    const b = (src & mask) >>> 0;");
  lines.push("    const carry = carryIn & 1;");
  lines.push("    const full = a + b + carry;");
  lines.push("    const result = (full & mask) >>> 0;");
  lines.push("    flags.n = (result >>> (bits - 1)) & 1;");
  lines.push("    flags.z = result === 0 ? (preserveZ ? flags.z : 1) : 0;");
  lines.push("    flags.c = full > mask ? 1 : 0;");
  lines.push("    flags.v = _signExtend(a, bits) + _signExtend(b, bits) + carry !== _signExtend(result, bits) ? 1 : 0;");
  lines.push("    flags.x = flags.c;");
  lines.push("    return result;");
  lines.push("  };");
  lines.push("  const _setSubFlags = (dest: number, src: number, size: M68kSize, affectX = true, borrowIn = 0, preserveZ = false): number => {");
  lines.push("    const bits = _bits(size);");
  lines.push("    const mask = _mask(size);");
  lines.push("    const a = (dest & mask) >>> 0;");
  lines.push("    const b = (src & mask) >>> 0;");
  lines.push("    const borrow = borrowIn & 1;");
  lines.push("    const full = a - b - borrow;");
  lines.push("    const result = (full & mask) >>> 0;");
  lines.push("    flags.n = (result >>> (bits - 1)) & 1;");
  lines.push("    flags.z = result === 0 ? (preserveZ ? flags.z : 1) : 0;");
  lines.push("    flags.c = full < 0 ? 1 : 0;");
  lines.push("    flags.v = _signExtend(a, bits) - _signExtend(b, bits) - borrow !== _signExtend(result, bits) ? 1 : 0;");
  lines.push("    if (affectX) flags.x = flags.c;");
  lines.push("    return result;");
  lines.push("  };");
  lines.push("  const _getCCR = (): number =>");
  lines.push("    (flags.c & 1) | ((flags.v & 1) << 1) | ((flags.z & 1) << 2) | ((flags.n & 1) << 3) | ((flags.x & 1) << 4);");
  lines.push("  const _setCCR = (value: number): void => {");
  lines.push("    flags.c = value & 1;");
  lines.push("    flags.v = (value >> 1) & 1;");
  lines.push("    flags.z = (value >> 2) & 1;");
  lines.push("    flags.n = (value >> 3) & 1;");
  lines.push("    flags.x = (value >> 4) & 1;");
  lines.push("  };");
  lines.push("  const _shift = (kind: string, value: number, count: number, size: M68kSize): number => {");
  lines.push("    const bits = _bits(size);");
  lines.push("    const mask = _mask(size);");
  lines.push("    let v = (value & mask) >>> 0;");
  lines.push("    const shifts = count & 63;");
  lines.push("    if (shifts === 0) return v;");
  lines.push("    let carry = 0;");
  lines.push("    let lastOut = flags.x;");
  lines.push("    for (let i = 0; i < shifts; i++) {");
  lines.push('      if (kind === "lsl" || kind === "asl") {');
  lines.push("        const out = (v >>> (bits - 1)) & 1;");
  lines.push("        v = (v << 1) & mask;");
  lines.push("        carry = out;");
  lines.push("        lastOut = out;");
  lines.push('      } else if (kind === "lsr") {');
  lines.push("        const out = v & 1;");
  lines.push("        v = (v >>> 1) & mask;");
  lines.push("        carry = out;");
  lines.push("        lastOut = out;");
  lines.push('      } else if (kind === "asr") {');
  lines.push("        const out = v & 1;");
  lines.push("        v = (_signExtend(v, bits) >> 1) & mask;");
  lines.push("        carry = out;");
  lines.push("        lastOut = out;");
  lines.push('      } else if (kind === "rol") {');
  lines.push("        const out = (v >>> (bits - 1)) & 1;");
  lines.push("        v = ((v << 1) | out) & mask;");
  lines.push("        carry = out;");
  lines.push('      } else if (kind === "ror") {');
  lines.push("        const out = v & 1;");
  lines.push("        v = ((v >>> 1) | (out << (bits - 1))) & mask;");
  lines.push("        carry = out;");
  lines.push("      }");
  lines.push("    }");
  lines.push("    flags.c = carry;");
  lines.push("    flags.v = 0;");
  lines.push('    if (kind === "lsl" || kind === "asl" || kind === "lsr" || kind === "asr") flags.x = lastOut;');
  lines.push("    flags.n = (v >>> (bits - 1)) & 1;");
  lines.push("    flags.z = v === 0 ? 1 : 0;");
  lines.push("    return v >>> 0;");
  lines.push("  };");
  lines.push("");
  lines.push("  while (true) {");
  lines.push("    switch (pc) {");

  instructions.forEach((inst, index) => {
    const nextAddress =
      index + 1 < instructions.length
        ? instructions[index + 1].address
        : inst.address + Math.max(2, Math.ceil(inst.bytes.length / 2));
    const ctx: TranslateContext = { inst, nextAddress, warnings: [], callTargets };
    const translated = translateInstruction(ctx);
    warnings.push(...ctx.warnings);
    lines.push(`      case ${hexAddress(inst.address)}: {`);
    lines.push(`        // ${inst.raw}`);
    for (const statement of translated.statements) {
      lines.push(`        ${statement}`);
    }
    if (!translated.terminal && !translated.setsPc) {
      lines.push(`        pc = ${hexAddress(nextAddress)};`);
    }
    if (!translated.terminal) {
      lines.push("        break;");
    }
    lines.push("      }");
  });

  lines.push("      default: {");
  lines.push("        return;");
  lines.push("      }");
  lines.push("    }");
  lines.push("  }");
  lines.push("}");
  lines.push("");
  return lines.join("\n");
}

/**
 * Детерминированно конвертирует дизассемблированный фрагмент M68k в валидный TypeScript-модуль.
 * Выход — state machine по адресам инструкций (switch(pc)), поэтому переходы/циклы сохраняются.
 */
export function convertM68kToTypeScript(options: ConvertM68kOptions): ConvertedM68kFunction {
  const all = parseM68kDisassembly(options.disassembly);
  if (all.length === 0) {
    throw new Error("Disassembly contains no M68k instructions (expected radare2 'pd' output)");
  }
  const limit = options.instructionCount ?? all.length;
  if (!Number.isInteger(limit) || limit < 1) {
    throw new Error("instructionCount must be a positive integer");
  }
  const instructions = all.slice(0, limit);

  const startAddress = instructions[0].address;
  const last = instructions[instructions.length - 1];
  const endAddress = last.address + Math.max(2, Math.ceil(last.bytes.length / 2));

  const name = options.functionName?.trim() || defaultFunctionName(startAddress);
  if (!isValidTsIdentifier(name)) {
    throw new Error(
      `Invalid function name '${name}': must be a valid TypeScript identifier (letters, digits, _, $) and not a reserved word`,
    );
  }

  const callTargets = new Map<number, string>();
  if (options.callTargets) {
    for (const target of options.callTargets) {
      if (!Number.isInteger(target.address) || typeof target.name !== "string") continue;
      const nameCandidate = target.name.trim();
      if (!nameCandidate) continue;
      callTargets.set(target.address >>> 0, nameCandidate);
    }
  }

  // Предупреждения собираются напрямую из translateInstruction (не парсингом готового TS,
  // чтобы комментарии description/comments не давали ложных срабатываний).
  const warnings: string[] = [];
  const typescript = generateTypeScript(
    name,
    instructions,
    startAddress,
    endAddress,
    options.source,
    options.description,
    options.comments,
    warnings,
    callTargets.size > 0 ? callTargets : undefined,
  );

  return {
    name,
    startAddress,
    endAddress,
    instructionCount: instructions.length,
    typescript,
    instructions,
    warnings,
  };
}

/** Проверяет, что исходный TS-код можно использовать как имя файла (snake_case). */
export function logicFunctionFileName(name: string): string {
  return `${name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/[^a-zA-Z0-9]+/g, "_").replace(/^_+|_+$/g, "").toLowerCase() || "function"}.ts`;
}
