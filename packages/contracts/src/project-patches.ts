// Этап 13.5: применение патчей к открытой логике (TS/diff/text) и разрешение
// стабильных целей (function/open/asset). Модуль браузерно-безопасен: только
// чистые функции над BasePack/Project-схемами; используется Builder, Studio и
// перебазированием проекта.

import type { BasePack } from "./base-pack.js";
import type { ProjectPatchChange } from "./project.js";
import { findExportedFunctionParams, matchFunctionTarget } from "./function-contracts.js";

export class ProjectPatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProjectPatchError";
  }
}

export interface PatchTargetHint {
  name?: string;
  address?: string;
}

export type PatchTarget =
  | {
      kind: "function";
      assetPath: string;
      functionName: string;
      functionId?: string;
      openLogicId?: string;
      address?: string;
    }
  | {
      kind: "asset";
      assetPath: string;
      assetId: string;
    };

export interface UnifiedDiffOptions {
  /**
   * Если true (перебазирование), хунк при несовпадении контекста ищется в другом
   * месте файла (например, после сдвига строк в новой версии Base Pack).
   * По умолчанию false — строгая сборка по точному номеру строки.
   */
  relocate?: boolean;
}

export interface UnifiedDiffHunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  oldLines: string[];
  newLines: string[];
  /** Индекс строки заголовка `@@ ... @@` в исходном тексте patch (для переписывания). */
  headerLine?: number;
}

export interface AppliedUnifiedDiffHunk {
  /** 0-based позиция хунка в исходном тексте. */
  startIndex: number;
  /** Суммарный сдвиг строк до применения этого хунка. */
  deltaBefore: number;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  /** Хунк был найден поиском по контексту, а не по исходному номеру строки. */
  relocated: boolean;
}

export interface RebasedUnifiedDiff {
  text: string;
  patch: string;
  relocated: boolean;
  hunks: AppliedUnifiedDiffHunk[];
}

function uniqueStrings(values: Array<string | undefined>): string[] {
  const result: string[] = [];
  for (const value of values) {
    if (typeof value !== "string" || value.length === 0) continue;
    if (!result.includes(value)) result.push(value);
  }
  return result;
}

function targetCandidates(targetId: string, hint?: PatchTargetHint): string[] {
  const stripped: string[] = [targetId];
  for (const prefix of ["function:", "open:"]) {
    if (targetId.startsWith(prefix)) stripped.push(targetId.slice(prefix.length));
  }
  if (hint?.name) stripped.push(hint.name);
  if (hint?.address) stripped.push(hint.address);
  return uniqueStrings(stripped);
}

/**
 * Разрешает цель патча по стабильному ID:
 * - `function:<id|key|name|address>` / `function:<...>` из markup.functions;
 * - `open:<id|key|name>` из openLogic.functions (и связанной markup-функции);
 * - `asset:<...>` (стабильный ID ассета из base.assets).
 * Необязательные hint.name/hint.address позволяют уточнить цель при переименовании
 * или смене адреса в новой версии Base Pack.
 */
export function resolvePatchTarget(
  base: Pick<BasePack, "markup" | "openLogic" | "assets" | "remake">,
  targetId: string,
  hint: PatchTargetHint = {},
): PatchTarget | undefined {
  const candidates = targetCandidates(targetId, hint);
  const rawOpen = targetId.startsWith("open:") ? targetId.slice("open:".length) : undefined;

  const openFn =
    base.openLogic.functions.find((fn) => fn.id === targetId) ??
    base.openLogic.functions.find(
      (fn) =>
        fn.id === `open:${rawOpen ?? ""}` ||
        candidates.some(
          (candidate) =>
            fn.name === candidate ||
            fn.name.toLowerCase() === candidate.toLowerCase() ||
            fn.address === candidate ||
            fn.functionId === candidate ||
            fn.id === candidate,
        ),
    );

  const markupFn = base.markup.functions.find(
    (fn) =>
      fn.id === targetId ||
      (openFn !== undefined && (fn.openLogicId === openFn.id || fn.id === openFn.functionId)) ||
      candidates.some((candidate) => matchFunctionTarget(fn, candidate)),
  );

  const linkedOpen =
    openFn ??
    (markupFn?.openLogicId !== undefined
      ? base.openLogic.functions.find((fn) => fn.id === markupFn.openLogicId)
      : markupFn !== undefined
        ? base.openLogic.functions.find((fn) => fn.functionId === markupFn.id)
        : undefined);

  const logicFn = base.remake.logic.functions.find(
    (fn) =>
      (linkedOpen !== undefined && fn.asset === linkedOpen.asset) ||
      (markupFn !== undefined && fn.name === markupFn.name) ||
      candidates.some((candidate) => matchFunctionTarget(fn, candidate)),
  );

  const assetPath = linkedOpen?.asset ?? logicFn?.asset;
  if (assetPath !== undefined) {
    const functionName =
      linkedOpen?.name ??
      markupFn?.name ??
      logicFn?.name ??
      hint.name ??
      (targetId.startsWith("function:")
        ? targetId.slice("function:".length)
        : targetId.startsWith("open:")
          ? targetId.slice("open:".length)
          : targetId);
    return {
      kind: "function",
      assetPath,
      functionName,
      ...(markupFn?.id !== undefined ? { functionId: markupFn.id } : {}),
      ...(linkedOpen?.id !== undefined ? { openLogicId: linkedOpen.id } : {}),
      ...(linkedOpen?.address !== undefined
        ? { address: linkedOpen.address }
        : markupFn?.address !== undefined
          ? { address: markupFn.address }
          : logicFn?.address !== undefined
            ? { address: logicFn.address }
            : {}),
    };
  }

  const asset = base.assets.find((entry) => entry.id === targetId);
  if (asset !== undefined) {
    return { kind: "asset", assetPath: asset.path, assetId: asset.id };
  }
  // Ассет может присутствовать в remake.assets, но не в декларации base.assets.
  const remakeAsset = base.remake.assets.find((entry) => entry.path === targetId);
  if (remakeAsset !== undefined) {
    return { kind: "asset", assetPath: remakeAsset.path, assetId: targetId };
  }
  return undefined;
}

/**
 * Разбирает unified diff на хунки. Поддерживает hunk-заголовки
 * `@@ -a,b +c,d @@`, отсутствие счётчика (=1), маркеры `\ No newline...`.
 * Возвращает ошибки в сообщениях, совместимых с прежним парсером Builder.
 */
export function parseUnifiedDiff(patch: string): UnifiedDiffHunk[] {
  const patchLines = patch.split("\n");
  if (patchLines.length > 0 && patchLines[patchLines.length - 1] === "") patchLines.pop();
  const hunks: UnifiedDiffHunk[] = [];
  let index = 0;
  let seenHunk = false;
  while (index < patchLines.length) {
    const headerIndex = index;
    const header = patchLines[index];
    if (header.startsWith("@@")) {
      seenHunk = true;
      const match = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/.exec(header);
      if (!match) throw new ProjectPatchError(`Invalid unified diff hunk header: ${header}`);
      const oldStart = Number(match[1]);
      const oldCount = match[2] !== undefined ? Number(match[2]) : 1;
      const newStart = Number(match[3]);
      const newCount = match[4] !== undefined ? Number(match[4]) : 1;
      index++;
      const oldLines: string[] = [];
      const newLines: string[] = [];
      while (oldLines.length < oldCount || newLines.length < newCount) {
        if (index >= patchLines.length) {
          throw new ProjectPatchError(
            `Unified diff hunk is truncated at line ${oldStart}: expected ${oldCount}/${newCount} lines`,
          );
        }
        const line = patchLines[index++];
        if (line.startsWith("\\")) continue;
        if (line.length === 0) {
          // Некоторые редакторы опускают пробел у пустой контекстной строки.
          if (oldLines.length < oldCount) oldLines.push("");
          if (newLines.length < newCount) newLines.push("");
          continue;
        }
        const prefix = line[0];
        const content = line.slice(1);
        if (prefix === " ") {
          if (oldLines.length >= oldCount || newLines.length >= newCount) {
            throw new ProjectPatchError(`Unified diff hunk has extra context lines at line ${oldStart}`);
          }
          oldLines.push(content);
          newLines.push(content);
        } else if (prefix === "-") {
          if (oldLines.length >= oldCount) {
            throw new ProjectPatchError(`Unified diff hunk has extra removed lines at line ${oldStart}`);
          }
          oldLines.push(content);
        } else if (prefix === "+") {
          if (newLines.length >= newCount) {
            throw new ProjectPatchError(`Unified diff hunk has extra added lines at line ${oldStart}`);
          }
          newLines.push(content);
        } else {
          throw new ProjectPatchError(`Invalid unified diff line: ${line}`);
        }
      }
      while (index < patchLines.length && patchLines[index].startsWith("\\")) index++;
      hunks.push({ oldStart, oldCount, newStart, newCount, oldLines, newLines, headerLine: headerIndex });
      continue;
    }
    if (header.startsWith("\\")) {
      index++;
      continue;
    }
    if (
      header === "" ||
      (!seenHunk &&
        (header.startsWith("---") ||
          header.startsWith("+++") ||
          header.startsWith("diff ") ||
          header.startsWith("index ")))
    ) {
      index++;
      continue;
    }
    if (seenHunk && (header.startsWith("---") || header.startsWith("+++") || header.startsWith("diff "))) {
      throw new ProjectPatchError("Multi-file unified diff is not supported");
    }
    if (seenHunk) {
      throw new ProjectPatchError(`Unexpected unified diff line outside hunk: ${header}`);
    }
    index++;
  }
  if (hunks.length === 0) throw new ProjectPatchError("Unified diff contains no hunks");
  return hunks;
}

function linesMatchAt(lines: readonly string[], start: number, expected: readonly string[]): boolean {
  if (start < 0 || start + expected.length > lines.length) return false;
  for (let offset = 0; offset < expected.length; offset++) {
    if (lines[start + offset] !== expected[offset]) return false;
  }
  return true;
}

function findRelocatedStart(
  lines: readonly string[],
  expected: readonly string[],
  preferredStart: number,
): number | undefined {
  if (expected.length === 0) return undefined;
  let best: number | undefined;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (let start = 0; start + expected.length <= lines.length; start++) {
    if (!linesMatchAt(lines, start, expected)) continue;
    const distance = Math.abs(start - preferredStart);
    if (distance < bestDistance) {
      best = start;
      bestDistance = distance;
    }
  }
  return best;
}

/**
 * Применяет unified diff к тексту. В строгом режиме (по умолчанию) контекст и
 * номера строк должны точно совпадать; в режиме relocate допускается сдвиг
 * хунков (перебазирование на новую версию Base Pack).
 */
function applyUnifiedDiffDetailed(
  original: string,
  patch: string,
  options: UnifiedDiffOptions,
): { text: string; hunks: AppliedUnifiedDiffHunk[]; parsed: UnifiedDiffHunk[] } {
  const parsed = parseUnifiedDiff(patch);
  const result = [...original.split("\n")];
  let offset = 0;
  let baseShift = 0;
  const applied: AppliedUnifiedDiffHunk[] = [];
  for (const hunk of parsed) {
    if (hunk.oldCount === 0 && options.relocate) {
      throw new ProjectPatchError(
        `Unified diff insertion hunk at line ${hunk.oldStart} has no context and cannot be relocated`,
      );
    }
    // Для вставки без удаления (oldCount=0) `@@ -a,0 +b,n @@` означает вставку
    // ПОСЛЕ строки a, т.е. индекс a (а не a-1).
    const basePosition =
      hunk.oldCount === 0 ? hunk.oldStart : hunk.oldStart === 0 ? 0 : hunk.oldStart - 1;
    const expectedStart = basePosition + offset + baseShift;
    let startIndex = expectedStart;
    const inRange = startIndex >= 0 && startIndex + hunk.oldCount <= result.length;
    const matches =
      inRange &&
      (hunk.oldCount === 0
        ? true
        : hunk.oldLines.every((line, lineOffset) => result[startIndex + lineOffset] === line));
    let wasRelocated = false;
    if (!matches) {
      if (!options.relocate) {
        if (!inRange) {
          throw new ProjectPatchError(`Unified diff hunk out of range at line ${hunk.oldStart}`);
        }
        for (let lineOffset = 0; lineOffset < hunk.oldCount; lineOffset++) {
          if (result[startIndex + lineOffset] !== hunk.oldLines[lineOffset]) {
            throw new ProjectPatchError(
              `Unified diff context mismatch at line ${hunk.oldStart + lineOffset}: expected ${JSON.stringify(hunk.oldLines[lineOffset])}, got ${JSON.stringify(result[startIndex + lineOffset])}`,
            );
          }
        }
      }
      const relocated = findRelocatedStart(result, hunk.oldLines, expectedStart);
      if (relocated === undefined) {
        throw new ProjectPatchError(
          `Unified diff context mismatch: hunk at line ${hunk.oldStart} cannot be relocated`,
        );
      }
      startIndex = relocated;
      wasRelocated = true;
      const originalPosition = hunk.oldStart === 0 ? 0 : hunk.oldStart - 1 + offset;
      baseShift = startIndex - originalPosition;
    }
    const deltaBefore = offset;
    result.splice(startIndex, hunk.oldCount, ...hunk.newLines);
    offset += hunk.newLines.length - hunk.oldCount;
    applied.push({
      startIndex,
      deltaBefore,
      oldStart: hunk.oldStart,
      oldCount: hunk.oldCount,
      newStart: hunk.newStart,
      newCount: hunk.newCount,
      relocated: wasRelocated,
    });
  }
  return { text: result.join("\n"), hunks: applied, parsed };
}

export function applyUnifiedDiff(
  original: string,
  patch: string,
  options: UnifiedDiffOptions = {},
): string {
  return applyUnifiedDiffDetailed(original, patch, options).text;
}

/**
 * Строит простой unified diff (один хунк с общим префиксом/суффиксом) из исходного
 * и нового текста. Используется Studio для структурированных правок JSON-логики:
 * пользователь не редактирует сгенерированный код руками, а сборка применяет
 * обычный `format: "diff"` патч. Возвращает пустую строку, если тексты совпадают.
 */
export function createUnifiedDiff(
  original: string,
  updated: string,
  options: { context?: number } = {},
): string {
  if (original === updated) return "";
  const context =
    options.context !== undefined && Number.isFinite(options.context)
      ? Math.max(0, Math.min(16, Math.trunc(options.context)))
      : 3;
  const oldLines = original.split("\n");
  const newLines = updated.split("\n");
  let prefix = 0;
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  ) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++;
  }
  const start = Math.max(0, prefix - context);
  const oldEnd = Math.min(oldLines.length, oldLines.length - suffix + context);
  const newEnd = Math.min(newLines.length, newLines.length - suffix + context);
  const oldChunk = oldLines.slice(start, oldEnd);
  const newChunk = newLines.slice(start, newEnd);
  const oldCount = oldChunk.length;
  const newCount = newChunk.length;
  const header = `@@ -${start + 1},${oldCount} +${start + 1},${newCount} @@`;
  const body = [
    ...oldChunk.map((line) => `-${line}`),
    ...newChunk.map((line) => `+${line}`),
  ];
  return `${header}\n${body.join("\n")}\n`;
}

/**
 * Перебазирует unified diff на новый оригинал: ищет хунки в сдвинутом тексте и
 * переписывает их заголовки `@@ -a,b +c,d @@` под новые позиции, чтобы строгая
 * сборка на новой Base Pack применила патч без relocate.
 */
export function rebaseUnifiedDiff(original: string, patch: string): RebasedUnifiedDiff {
  const applied = applyUnifiedDiffDetailed(original, patch, { relocate: true });
  const patchLines = patch.split("\n");
  const relocated = applied.hunks.some((hunk) => hunk.relocated);
  applied.parsed.forEach((hunk, index) => {
    const appliedHunk = applied.hunks[index]!;
    if (hunk.headerLine === undefined) return;
    const rawHeader = patchLines[hunk.headerLine] ?? "";
    const match = /^(@@\s+-\d+(?:,\d+)?\s+\+\d+(?:,\d+)?\s+@@)(.*)$/.exec(rawHeader);
    const rest = match?.[2] ?? "";
    // strict-применение вычисляет startIndex = oldStart - 1 + deltaBefore,
    // поэтому oldStart должен быть позицией в тексте до предыдущих хунков,
    // а newStart — позицией в итоговом (промежуточном) тексте.
    const newOldStart = appliedHunk.startIndex - appliedHunk.deltaBefore + 1;
    const newNewStart = appliedHunk.startIndex + 1;
    const header = `@@ -${newOldStart},${hunk.oldCount} +${newNewStart},${hunk.newCount} @@${rest}`;
    patchLines[hunk.headerLine] = header;
  });
  return { text: applied.text, patch: patchLines.join("\n"), relocated, hunks: applied.hunks };
}

/**
 * Перебазирует патч изменения и возвращает новый patch-текст и итоговый результат.
 * Для diff заголовки хунков переписываются под новую открытую логику.
 */
export function rebasePatchToSource(
  original: string,
  change: Pick<ProjectPatchChange, "format" | "patch">,
): { text: string; patch: string; relocated: boolean } {
  if (change.format === "diff") {
    const rebased = rebaseUnifiedDiff(original, change.patch);
    return { text: rebased.text, patch: rebased.patch, relocated: rebased.relocated };
  }
  return { text: change.patch, patch: change.patch, relocated: false };
}

/** Возвращает итоговый текст патча (diff применяется к source, ts/text — замена). */
export function applyPatchToSource(
  source: string,
  change: Pick<ProjectPatchChange, "format" | "patch">,
  options: UnifiedDiffOptions = {},
): string {
  if (change.format === "diff") return applyUnifiedDiff(source, change.patch, options);
  return change.patch;
}

/** Проверяет, что пропатченный TS экспортирует целевую функцию. */
export function patchExportsFunction(source: string, functionName: string): boolean {
  return findExportedFunctionParams(source, functionName) !== undefined;
}
