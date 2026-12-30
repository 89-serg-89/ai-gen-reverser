// Этап 15.2: безопасный сбор артефактов extracted/<game>/ для паспорта качества.
// Только чтение обычных файлов внутри extracted/<game>/ (realpath + запрет symlink),
// ограничение размера JSON и sanitизация текстов ошибок без абсолютных путей.

import type { Stats } from "fs";
import { constants as fsConstants } from "fs";
import * as fs from "fs/promises";
import * as path from "path";
import { isSafeExactCoreFilePath, parseExactCoreArtifact } from "@ai-gen-reverser/contracts/exact-core.js";
import { parseGeneratedRules } from "@ai-gen-reverser/contracts/generated-rules.js";
import { parseLiftedProgram } from "@ai-gen-reverser/contracts/lifted-program.js";
import { parseMutabilityMarkupReport } from "@ai-gen-reverser/contracts/mutability-markup.js";
import {
  createEmptyQualityPassportArtifacts,
  type QualityPassportArtifacts,
} from "@ai-gen-reverser/contracts/quality-passport.js";
import { parseRemakePack } from "@ai-gen-reverser/contracts/remake-pack.js";
import { parseSemanticCoverage } from "@ai-gen-reverser/contracts/semantic-coverage.js";
import { parseLinkedCoreManifest } from "./m68k-linked-core.js";
import { redactQualityPaths } from "./quality-passport-sanitize.js";
import { parseEquivalenceReport } from "../oracle/differential-equivalence.js";

// Реальные lifted-program.json для ROM масштаба Dune/Sonic достигают 20–40 МиБ;
// лимит ограничивает чтение сверху (64 МиБ), не отбрасывая валидные артефакты.
export const QUALITY_PASSPORT_MAX_ARTIFACT_BYTES = 64 * 1024 * 1024;
export const QUALITY_PASSPORT_MAX_ARTIFACT_ARRAY = 25_000;
export const QUALITY_PASSPORT_MAX_ARTIFACT_NODES = 500_000;
export const QUALITY_PASSPORT_MAX_ARTIFACT_DEPTH = 48;
const GAME_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,127}$/;

function openNoFollowFlags(): number {
  return fsConstants.O_RDONLY | (process.platform !== "win32" ? (fsConstants.O_NOFOLLOW ?? 0) : 0);
}

/**
 * Дешёвая предпроверка сложности JSON артефакта до zod-парсеров контрактов:
 * отклоняет гигантские массивы/деревья, не давая zod 3 накопить миллионы issues.
 */
function artifactJsonComplexityIssue(value: unknown): string | null {
  const stack: Array<{ value: unknown; depth: number }> = [{ value, depth: 0 }];
  let visited = 1;
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current.depth > QUALITY_PASSPORT_MAX_ARTIFACT_DEPTH) {
      return `artifact JSON nesting exceeds ${QUALITY_PASSPORT_MAX_ARTIFACT_DEPTH} levels`;
    }
    const item = current.value;
    if (item === null || typeof item !== "object") continue;
    if (Array.isArray(item)) {
      if (item.length > QUALITY_PASSPORT_MAX_ARTIFACT_ARRAY) {
        return `artifact JSON array exceeds ${QUALITY_PASSPORT_MAX_ARTIFACT_ARRAY} elements`;
      }
      visited += item.length;
      if (visited > QUALITY_PASSPORT_MAX_ARTIFACT_NODES) {
        return `artifact JSON exceeds ${QUALITY_PASSPORT_MAX_ARTIFACT_NODES} nodes`;
      }
      for (let index = item.length - 1; index >= 0; index--) {
        stack.push({ value: item[index], depth: current.depth + 1 });
      }
    } else {
      const record = item as Record<string, unknown>;
      const keys = Object.keys(record);
      visited += keys.length;
      if (visited > QUALITY_PASSPORT_MAX_ARTIFACT_NODES) {
        return `artifact JSON exceeds ${QUALITY_PASSPORT_MAX_ARTIFACT_NODES} nodes`;
      }
      for (let index = keys.length - 1; index >= 0; index--) {
        const key = keys[index]!;
        stack.push({ value: record[key], depth: current.depth + 1 });
      }
    }
  }
  return null;
}

/** Проверяет, что ни один компонент относительного пути не symlink и не выходит за gameDirReal. */
async function checkPathComponents(gameDirReal: string, relativePath: string): Promise<string | null> {
  const segments = relativePath.split("/");
  let current = gameDirReal;
  for (let index = 0; index < segments.length; index++) {
    current = path.join(current, segments[index]!);
    let stat: Stats;
    try {
      stat = await fs.lstat(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return `${relativePath} is missing`;
      return `${relativePath} is not accessible`;
    }
    if (stat.isSymbolicLink()) return `${relativePath} must not use a symlink`;
    if (index < segments.length - 1) {
      if (!stat.isDirectory()) return `${relativePath} has a non-directory parent`;
    } else if (!stat.isFile()) {
      return `${relativePath} is not a regular file`;
    }
    let real: string;
    try {
      real = await fs.realpath(current);
    } catch {
      return `${relativePath} is not accessible`;
    }
    if (!isInside(gameDirReal, real)) return `${relativePath} escapes extracted/<game> via symlink`;
  }
  return null;
}

export interface CollectQualityPassportArtifactsOptions {
  workspaceRoot: string;
  game: string;
  /** Если задан — core/equivalence/semantic-coverage сверяются с хэшем ROM. */
  romSha256?: string;
}

function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function sanitizeError(error: unknown, roots: readonly string[]): string {
  let text = error instanceof Error ? error.message : String(error);
  for (const root of roots) {
    if (root.length > 0) text = text.split(root).join("workspace");
    const normalized = root.replace(/\\/g, "/");
    if (normalized.length > 0) text = text.split(normalized).join("workspace");
  }
  text = redactQualityPaths(text);
  text = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  if (text.length === 0) text = "unknown error";
  return text.length > 512 ? text.slice(0, 512) : text;
}

type JsonReadResult =
  | { kind: "missing" }
  | { kind: "invalid"; error: string }
  | { kind: "ok"; value: unknown };

async function readJsonSafe(gameDirReal: string, relativePath: string, roots: readonly string[]): Promise<JsonReadResult> {
  const filePath = path.join(gameDirReal, ...relativePath.split("/"));
  let stat: Stats;
  try {
    stat = await fs.lstat(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" };
    return { kind: "invalid", error: sanitizeError(error, roots) };
  }
  if (stat.isSymbolicLink()) return { kind: "invalid", error: `${relativePath} must not be a symlink` };
  if (!stat.isFile()) return { kind: "invalid", error: `${relativePath} is not a regular file` };
  if (stat.size > QUALITY_PASSPORT_MAX_ARTIFACT_BYTES) {
    return { kind: "invalid", error: `${relativePath} exceeds ${QUALITY_PASSPORT_MAX_ARTIFACT_BYTES} bytes` };
  }
  if (stat.size === 0) return { kind: "invalid", error: `${relativePath} is empty` };
  const componentIssue = await checkPathComponents(gameDirReal, relativePath);
  if (componentIssue !== null) return { kind: "invalid", error: componentIssue };
  let realFile: string;
  try {
    realFile = await fs.realpath(filePath);
  } catch (error) {
    return { kind: "invalid", error: sanitizeError(error, roots) };
  }
  if (!isInside(gameDirReal, realFile)) {
    return { kind: "invalid", error: `${relativePath} escapes extracted/<game> via symlink` };
  }
  // O_NOFOLLOW (POSIX) + повторная сверка inode/realpath после открытия закрывают окно
  // между проверкой и чтением; на Windows O_NOFOLLOW не применяется, но dev/ino и lstat
  // после открытия ловят подмену файла/каталога на symlink.
  try {
    const handle = await fs.open(realFile, openNoFollowFlags());
    try {
      const opened = await handle.stat();
      if (!opened.isFile()) return { kind: "invalid", error: `${relativePath} is not a regular file` };
      if (opened.size > QUALITY_PASSPORT_MAX_ARTIFACT_BYTES) {
        return { kind: "invalid", error: `${relativePath} exceeds ${QUALITY_PASSPORT_MAX_ARTIFACT_BYTES} bytes` };
      }
      if (opened.size === 0) return { kind: "invalid", error: `${relativePath} is empty` };
      const after = await fs.lstat(filePath);
      if (after.isSymbolicLink() || !after.isFile() || after.dev !== opened.dev || after.ino !== opened.ino) {
        return { kind: "invalid", error: `${relativePath} changed during read` };
      }
      const afterReal = await fs.realpath(filePath);
      if (!isInside(gameDirReal, afterReal)) {
        return { kind: "invalid", error: `${relativePath} escapes extracted/<game> via symlink` };
      }
      let parsed: unknown;
      {
        // Текст отпускается до обхода дерева: без двойного удержания строки (до 64 МиБ)
        // и объекта одновременно.
        const text = await handle.readFile({ encoding: "utf8" });
        try {
          parsed = JSON.parse(text) as unknown;
        } catch (error) {
          return { kind: "invalid", error: sanitizeError(error, roots) };
        }
      }
      const complexityIssue = artifactJsonComplexityIssue(parsed);
      if (complexityIssue !== null) return { kind: "invalid", error: complexityIssue };
      return { kind: "ok", value: parsed };
    } finally {
      await handle.close();
    }
  } catch (error) {
    return { kind: "invalid", error: sanitizeError(error, roots) };
  }
}

async function isSafeNonEmptyFile(gameDirReal: string, relativePath: string): Promise<boolean> {
  const filePath = path.join(gameDirReal, ...relativePath.split("/"));
  try {
    if ((await checkPathComponents(gameDirReal, relativePath)) !== null) return false;
    const stat = await fs.lstat(filePath);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size === 0) return false;
    const realFile = await fs.realpath(filePath);
    if (!isInside(gameDirReal, realFile)) return false;
    const handle = await fs.open(realFile, openNoFollowFlags());
    try {
      const opened = await handle.stat();
      if (!opened.isFile() || opened.size === 0) return false;
      const after = await fs.lstat(filePath);
      if (after.isSymbolicLink() || !after.isFile() || after.dev !== opened.dev || after.ino !== opened.ino) {
        return false;
      }
      return isInside(gameDirReal, await fs.realpath(filePath));
    } finally {
      await handle.close();
    }
  } catch {
    return false;
  }
}

/**
 * Читает артефакты extracted/<game>/ (core, remake pack, lifted, rules, markup,
 * semantic-coverage, equivalence). Никогда не выходит за extracted/<game>/ и
 * не следует symlink; любые ошибки отражаются в полях error/valid.
 */
export async function collectQualityPassportArtifacts(
  options: CollectQualityPassportArtifactsOptions,
): Promise<QualityPassportArtifacts> {
  const artifacts = createEmptyQualityPassportArtifacts();
  if (typeof options.game !== "string" || !GAME_SLUG_PATTERN.test(options.game)) {
    throw new Error("game must be a valid game slug");
  }
  const workspaceRoot = path.resolve(options.workspaceRoot);
  let realWorkspace: string;
  try {
    realWorkspace = await fs.realpath(workspaceRoot);
  } catch {
    return artifacts;
  }
  const extractedDir = path.join(workspaceRoot, "extracted");
  let realExtracted: string;
  try {
    const stat = await fs.lstat(extractedDir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return artifacts;
    realExtracted = await fs.realpath(extractedDir);
  } catch {
    return artifacts;
  }
  if (!isInside(realWorkspace, realExtracted)) return artifacts;
  const gameDir = path.join(extractedDir, options.game);
  try {
    const stat = await fs.lstat(gameDir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return artifacts;
  } catch {
    return artifacts;
  }
  let realGameDir: string;
  try {
    realGameDir = await fs.realpath(gameDir);
  } catch {
    return artifacts;
  }
  if (!isInside(realExtracted, realGameDir)) return artifacts;
  const roots = [workspaceRoot, realWorkspace, extractedDir, realExtracted, gameDir, realGameDir];

  // --- core ---
  const exactRead = await readJsonSafe(realGameDir, "core/exact-core.json", roots);
  const linkedRead = await readJsonSafe(realGameDir, "core/linked-core.json", roots);
  const coreErrors: string[] = [];
  let exact: ReturnType<typeof parseExactCoreArtifact> | null = null;
  let linked: ReturnType<typeof parseLinkedCoreManifest> | null = null;
  if (exactRead.kind === "invalid") coreErrors.push(exactRead.error);
  else if (exactRead.kind === "ok") {
    try {
      exact = parseExactCoreArtifact(exactRead.value);
    } catch (error) {
      coreErrors.push(sanitizeError(error, roots));
    }
  }
  if (linkedRead.kind === "invalid") coreErrors.push(linkedRead.error);
  else if (linkedRead.kind === "ok") {
    try {
      linked = parseLinkedCoreManifest(linkedRead.value);
    } catch (error) {
      coreErrors.push(sanitizeError(error, roots));
    }
  }
  if (linked !== null && typeof options.romSha256 === "string" && linked.rom.sha256 !== options.romSha256) {
    coreErrors.push("linked-core.json belongs to another ROM");
  }
  // Имена файлов ядра берутся из манифестов (files.wasm.file / files.romImage.file),
  // а не захардкожены; путь обязан быть безопасным относительным POSIX-путём внутри core/.
  const linkedWasmPath = linked?.files.wasm.file;
  if (linked !== null && !isSafeExactCoreFilePath(linkedWasmPath)) {
    coreErrors.push("linked-core.json references an unsafe WASM file path");
  }
  const exactRomImagePath = exact?.files.romImage?.file;
  if (exact?.files.romImage !== undefined && !isSafeExactCoreFilePath(exactRomImagePath)) {
    coreErrors.push("exact-core.json references an unsafe romImage file path");
  }
  artifacts.core = {
    exactCore: exact !== null,
    linkedCore: linked !== null,
    wasm:
      linked !== null &&
      isSafeExactCoreFilePath(linkedWasmPath) &&
      (await isSafeNonEmptyFile(realGameDir, `core/${linkedWasmPath}`)),
    romImage:
      exact !== null &&
      exact.files.romImage !== undefined &&
      isSafeExactCoreFilePath(exactRomImagePath) &&
      (await isSafeNonEmptyFile(realGameDir, `core/${exactRomImagePath}`)),
    coherent: exact !== null && linked !== null && exact.linkedCore.contentHash === linked.contentHash,
    functions: exact?.functions.length ?? linked?.counts.functions ?? 0,
    error: coreErrors.length > 0 ? coreErrors.join("; ").slice(0, 512) : null,
  };

  // --- remake pack ---
  const packRead = await readJsonSafe(realGameDir, "remake/pack.json", roots);
  if (packRead.kind === "missing") {
    artifacts.remake = { present: false, valid: false, scenes: 0, levels: 0, assets: 0, functions: 0, error: null };
  } else if (packRead.kind === "invalid") {
    artifacts.remake = { present: true, valid: false, scenes: 0, levels: 0, assets: 0, functions: 0, error: packRead.error };
  } else {
    try {
      const pack = parseRemakePack(packRead.value);
      artifacts.remake = {
        present: true,
        valid: true,
        scenes: pack.scenes.length,
        levels: pack.levels.length,
        assets: pack.assets.length,
        functions: pack.logic.functions.length,
        error: null,
      };
    } catch (error) {
      artifacts.remake = {
        present: true,
        valid: false,
        scenes: 0,
        levels: 0,
        assets: 0,
        functions: 0,
        error: sanitizeError(error, roots),
      };
    }
  }

  // --- lifted program ---
  const liftedRead = await readJsonSafe(realGameDir, "lifted/lifted-program.json", roots);
  if (liftedRead.kind === "missing") {
    artifacts.lifted = { present: false, valid: false, functions: 0, error: null };
  } else if (liftedRead.kind === "invalid") {
    artifacts.lifted = { present: true, valid: false, functions: 0, error: liftedRead.error };
  } else {
    try {
      const lifted = parseLiftedProgram(liftedRead.value);
      artifacts.lifted = { present: true, valid: true, functions: lifted.summary.functions, error: null };
    } catch (error) {
      artifacts.lifted = { present: true, valid: false, functions: 0, error: sanitizeError(error, roots) };
    }
  }

  // --- generated rules ---
  const rulesRead = await readJsonSafe(realGameDir, "gameplay/generated-rules.json", roots);
  if (rulesRead.kind === "missing") {
    artifacts.generatedRules = { present: false, valid: false, error: null };
  } else if (rulesRead.kind === "invalid") {
    artifacts.generatedRules = { present: true, valid: false, error: rulesRead.error };
  } else {
    try {
      parseGeneratedRules(rulesRead.value);
      artifacts.generatedRules = { present: true, valid: true, error: null };
    } catch (error) {
      artifacts.generatedRules = { present: true, valid: false, error: sanitizeError(error, roots) };
    }
  }

  // --- mutability markup ---
  const markupRead = await readJsonSafe(realGameDir, "analysis/mutability_markup.json", roots);
  if (markupRead.kind === "missing") {
    artifacts.markup = { present: false, valid: false, error: null };
  } else if (markupRead.kind === "invalid") {
    artifacts.markup = { present: true, valid: false, error: markupRead.error };
  } else {
    try {
      parseMutabilityMarkupReport(markupRead.value);
      artifacts.markup = { present: true, valid: true, error: null };
    } catch (error) {
      artifacts.markup = { present: true, valid: false, error: sanitizeError(error, roots) };
    }
  }

  // --- semantic coverage ---
  const coverageRead = await readJsonSafe(realGameDir, "analysis/semantic-coverage.json", roots);
  if (coverageRead.kind === "missing") {
    artifacts.semanticCoverage = { present: false, valid: false, complete: false, share: null, error: null };
  } else if (coverageRead.kind === "invalid") {
    artifacts.semanticCoverage = { present: true, valid: false, complete: false, share: null, error: coverageRead.error };
  } else {
    try {
      const coverage = parseSemanticCoverage(coverageRead.value);
      if (typeof options.romSha256 === "string" && coverage.rom.sha256 !== options.romSha256) {
        artifacts.semanticCoverage = {
          present: true,
          valid: false,
          complete: false,
          share: null,
          error: "semantic-coverage.json belongs to another ROM",
        };
      } else {
        artifacts.semanticCoverage = {
          present: true,
          valid: true,
          complete: coverage.summary.complete,
          share: coverage.summary.share,
          error: null,
        };
      }
    } catch (error) {
      artifacts.semanticCoverage = {
        present: true,
        valid: false,
        complete: false,
        share: null,
        error: sanitizeError(error, roots),
      };
    }
  }

  // --- equivalence report ---
  const equivalenceRead = await readJsonSafe(realGameDir, "analysis/equivalence.json", roots);
  if (equivalenceRead.kind === "missing") {
    artifacts.equivalence = createEmptyQualityPassportArtifacts().equivalence;
  } else if (equivalenceRead.kind === "invalid") {
    artifacts.equivalence = {
      ...createEmptyQualityPassportArtifacts().equivalence,
      present: true,
      error: equivalenceRead.error,
    };
  } else {
    try {
      const equivalence = parseEquivalenceReport(equivalenceRead.value);
      if (typeof options.romSha256 === "string" && equivalence.rom.sha256 !== options.romSha256) {
        artifacts.equivalence = {
          ...createEmptyQualityPassportArtifacts().equivalence,
          present: true,
          error: "equivalence.json belongs to another ROM",
        };
      } else {
        artifacts.equivalence = {
          present: true,
          valid: true,
          fullyEquivalent: equivalence.summary.fullyEquivalent,
          framesMatched: equivalence.summary.framesMatched,
          framesCompared: equivalence.summary.framesCompared,
          ramMatched: equivalence.summary.ramSnapshotsMatched,
          ramCompared: equivalence.summary.ramSnapshotsCompared,
          audioMatched: equivalence.summary.audioEqual,
          audioCompared: equivalence.summary.audioCompared,
          error: null,
        };
      }
    } catch (error) {
      artifacts.equivalence = {
        ...createEmptyQualityPassportArtifacts().equivalence,
        present: true,
        error: sanitizeError(error, roots),
      };
    }
  }

  return artifacts;
}
