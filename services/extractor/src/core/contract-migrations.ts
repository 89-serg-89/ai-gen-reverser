// Этап 15.3: проверка версий контрактов и цепочечные миграции документов.
// Движок не доверяет путям/JSON: читает только обычные файлы внутри workspace/extracted,
// не следует symlink, пишет атомарно (temp+rename) после повторной проверки цели.

import { randomUUID } from "crypto";
import * as fs from "fs/promises";
import * as path from "path";
import {
  CONTRACT_REGISTRY_VERSION,
  CONTRACT_VERSION_STATUSES,
  contractRegistryFingerprint,
  detectContractDocument,
  findContractDescriptorByPathHint,
  type ContractDescriptor,
} from "@ai-gen-reverser/contracts/contract-versions.js";
import {
  CONTRACT_MIGRATIONS_FORMAT,
  CONTRACT_MIGRATIONS_SCHEMA_VERSION,
  CONTRACT_MIGRATIONS_SOURCE_ENGINE,
  CONTRACT_MIGRATIONS_SOURCE_VERSION,
  summarizeContractMigrationEntries,
  validateContractMigrationsReport,
  type ContractMigrationEntry,
  type ContractMigrationStep,
  type ContractMigrationsReport,
} from "@ai-gen-reverser/contracts/contract-migrations.js";
import { parseBasePack } from "@ai-gen-reverser/contracts/base-pack.js";
import { parseExactCoreArtifact } from "@ai-gen-reverser/contracts/exact-core.js";
import { parseGeneratedRules } from "@ai-gen-reverser/contracts/generated-rules.js";
import { validateGameplayAsset } from "@ai-gen-reverser/contracts/gameplay.js";
import { parseLiftedProgram } from "@ai-gen-reverser/contracts/lifted-program.js";
import { parseMutabilityMarkupReport } from "@ai-gen-reverser/contracts/mutability-markup.js";
import { parseProject } from "@ai-gen-reverser/contracts/project.js";
import { parseProjectExport } from "@ai-gen-reverser/contracts/project-export.js";
import {
  validateProcessQueueCache,
  validateProcessQueueReport,
} from "@ai-gen-reverser/contracts/process-queue.js";
import { validateQualityPassportReport } from "@ai-gen-reverser/contracts/quality-passport.js";
import { parseLevel, parseRemakePack } from "@ai-gen-reverser/contracts/remake-pack.js";
import { parseRemakeSaveStateDocument } from "@ai-gen-reverser/contracts/remake-save-state.js";
import {
  parseSemanticCoverage,
  parseSemanticRetelling,
} from "@ai-gen-reverser/contracts/semantic-coverage.js";
import { parseSoundBank } from "@ai-gen-reverser/contracts/sound-bank.js";
import { parseSubsystemMigration } from "@ai-gen-reverser/contracts/subsystem-migration.js";
import { parseVdpStateSnapshot } from "@ai-gen-reverser/contracts/vdp-state.js";
import {
  validateGameBudgetsConfig,
  validateGameBudgetsReport,
  validateGameUsage,
} from "@ai-gen-reverser/contracts/game-budgets.js";
import { redactQualityPaths } from "./quality-passport-sanitize.js";

export const CONTRACT_MIGRATION_MAX_JSON_BYTES = 16 * 1024 * 1024;
export const CONTRACT_MIGRATION_MAX_TOTAL_JSON_BYTES = 128 * 1024 * 1024;
export const CONTRACT_MIGRATION_MAX_FILES = 20_000;
export const CONTRACT_MIGRATION_MAX_ENTRIES = 200_000;
export const CONTRACT_MIGRATION_MAX_DEPTH = 16;

export class ContractMigrationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ContractMigrationError";
  }
}

export interface ContractMigration {
  contractId: string;
  fromVersion: number;
  toVersion: number;
  description: string;
  migrate(document: Record<string, unknown>): Record<string, unknown>;
}

/**
 * Зарегистрированные миграции версий. На 15.3 все контракты находятся в первых
 * поддерживаемых версиях, поэтому список пуст; движок уже исполняет цепочки
 * fromVersion→toVersion, а новые миграции добавляются сюда при изменении схем.
 */
export const CONTRACT_MIGRATIONS: readonly ContractMigration[] = [];

export type ApplyContractMigrationsResult =
  | {
      ok: true;
      document: Record<string, unknown>;
      descriptor: ContractDescriptor;
      fromVersion: number;
      toVersion: number;
      migrated: boolean;
      steps: ContractMigrationStep[];
    }
  | {
      ok: false;
      code:
        | "unknown-format"
        | "unversioned"
        | "unsupported-future"
        | "unsupported-old"
        | "no-migration-path"
        | "invalid-chain"
        | "migration-failed"
        | "invalid-result";
      error: string;
      descriptor: ContractDescriptor | null;
    };

function sanitizeMessage(error: unknown): string {
  let text = error instanceof Error ? error.message : String(error);
  text = redactQualityPaths(text);
  text = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  if (text.length === 0) text = "unknown error";
  return text.length > 512 ? text.slice(0, 512) : text;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function cloneJsonDocument(document: Record<string, unknown>): Record<string, unknown> | null {
  try {
    return JSON.parse(JSON.stringify(document)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function migrationPath(
  descriptor: ContractDescriptor,
  fromVersion: number,
  migrations: readonly ContractMigration[],
): { ok: true; steps: ContractMigration[] } | { ok: false; code: "no-migration-path" | "invalid-chain"; error: string } {
  const steps: ContractMigration[] = [];
  const visited = new Set<number>([fromVersion]);
  let version = fromVersion;
  while (version < descriptor.currentVersion) {
    const candidates = migrations
      .filter((item) => item.contractId === descriptor.id && item.fromVersion === version)
      .sort((a, b) => a.toVersion - b.toVersion || (a.description < b.description ? -1 : a.description > b.description ? 1 : 0));
    if (candidates.length === 0) {
      return {
        ok: false,
        code: "no-migration-path",
        error: `no migration for ${descriptor.id} from v${version} (current v${descriptor.currentVersion})`,
      };
    }
    const next = candidates[0]!;
    if (!Number.isInteger(next.toVersion) || next.toVersion <= version || next.toVersion > descriptor.currentVersion) {
      return { ok: false, code: "invalid-chain", error: `invalid migration target v${next.toVersion} from v${version}` };
    }
    if (visited.has(next.toVersion)) {
      return { ok: false, code: "invalid-chain", error: `migration cycle at v${next.toVersion}` };
    }
    visited.add(next.toVersion);
    steps.push(next);
    version = next.toVersion;
  }
  if (version !== descriptor.currentVersion) {
    return { ok: false, code: "invalid-chain", error: `migration chain ends at v${version}` };
  }
  return { ok: true, steps };
}

/** Поднимает документ по цепочке миграций до текущей версии контракта (чистая функция). */
export function applyContractMigrations(
  input: unknown,
  options: {
    contractId?: string;
    relativePath?: string;
    migrations?: readonly ContractMigration[];
    validate?: boolean;
  } = {},
): ApplyContractMigrationsResult {
  const detection = detectContractDocument(input, {
    ...(options.contractId !== undefined ? { contractId: options.contractId } : {}),
    ...(options.relativePath !== undefined ? { relativePath: options.relativePath } : {}),
  });
  const descriptor = detection.descriptor;
  if (descriptor === null) {
    return {
      ok: false,
      code: "unknown-format",
      error: "document format is not registered",
      descriptor: null,
    };
  }
  const status = detection.status;
  if (!(CONTRACT_VERSION_STATUSES as readonly string[]).includes(status)) {
    return { ok: false, code: "unknown-format", error: "document version status is unknown", descriptor };
  }
  if (status === "unversioned") {
    return { ok: false, code: "unversioned", error: "document has no valid integer schemaVersion", descriptor };
  }
  if (status === "unsupported-future") {
    return {
      ok: false,
      code: "unsupported-future",
      error: `unsupported future version ${detection.schemaVersion} (current ${descriptor.currentVersion})`,
      descriptor,
    };
  }
  if (!isPlainRecord(input)) {
    return { ok: false, code: "invalid-result", error: "document root is not an object", descriptor };
  }
  if (status === "current") {
    const cloned = cloneJsonDocument(input);
    if (cloned === null) {
      return { ok: false, code: "invalid-result", error: "document is not JSON-serializable", descriptor };
    }
    return {
      ok: true,
      document: cloned,
      descriptor,
      fromVersion: descriptor.currentVersion,
      toVersion: descriptor.currentVersion,
      migrated: false,
      steps: [],
    };
  }
  const fromVersion = detection.schemaVersion!;
  const migrations = options.migrations ?? CONTRACT_MIGRATIONS;
  const chain = migrationPath(descriptor, fromVersion, migrations);
  if (!chain.ok) {
    if (status === "unsupported-old" && chain.code === "no-migration-path") {
      return {
        ok: false,
        code: "unsupported-old",
        error: `unsupported old version ${detection.schemaVersion} (current ${descriptor.currentVersion})`,
        descriptor,
      };
    }
    return { ...chain, descriptor };
  }
  const cloned = cloneJsonDocument(input);
  if (cloned === null) {
    return { ok: false, code: "invalid-result", error: "document is not JSON-serializable", descriptor };
  }
  let document = cloned;
  const steps: ContractMigrationStep[] = [];
  try {
    for (const migration of chain.steps) {
      const next = migration.migrate(document);
      if (!isPlainRecord(next)) {
        return {
          ok: false,
          code: "migration-failed",
          error: `migration ${migration.fromVersion}->${migration.toVersion} did not return an object`,
          descriptor,
        };
      }
      document = next;
      if (document.schemaVersion !== migration.toVersion) {
        return {
          ok: false,
          code: "migration-failed",
          error: `migration ${migration.fromVersion}->${migration.toVersion} must set schemaVersion=${migration.toVersion}`,
          descriptor,
        };
      }
      steps.push({
        fromVersion: migration.fromVersion,
        toVersion: migration.toVersion,
        description: migration.description,
      });
    }
  } catch (error) {
    return { ok: false, code: "migration-failed", error: sanitizeMessage(error), descriptor };
  }
  if (options.validate !== false) {
    try {
      validateContractDocument(descriptor.id, document);
    } catch (error) {
      return { ok: false, code: "invalid-result", error: sanitizeMessage(error), descriptor };
    }
  }
  return {
    ok: true,
    document,
    descriptor,
    fromVersion,
    toVersion: descriptor.currentVersion,
    migrated: true,
    steps,
  };
}

/** Валидаторы текущих версий для основных контрактов (для migrated-документов). */
const CONTRACT_VALIDATORS: Record<string, (input: unknown) => unknown> = {
  "remake-pack": (input) => parseRemakePack(input),
  "sound-bank": (input) => parseSoundBank(input),
  "base-pack": (input) => parseBasePack(input),
  project: (input) => parseProject(input),
  "project-export": (input) => parseProjectExport(input),
  "exact-core": (input) => parseExactCoreArtifact(input),
  "lifted-program": (input) => parseLiftedProgram(input),
  "subsystem-migration": (input) => parseSubsystemMigration(input),
  "generated-rules": (input) => parseGeneratedRules(input),
  gameplay: (input) => validateGameplayAsset(input),
  level: (input) => parseLevel(input),
  "mutability-markup": (input) => parseMutabilityMarkupReport(input),
  "semantic-coverage": (input) => parseSemanticCoverage(input),
  "semantic-retelling": (input) => parseSemanticRetelling(input),
  "quality-passport": (input) => validateQualityPassportReport(input),
  "process-queue": (input) => validateProcessQueueReport(input),
  "process-queue-cache": (input) => validateProcessQueueCache(input),
  "game-budgets-config": (input) => validateGameBudgetsConfig(input),
  "game-usage": (input) => validateGameUsage(input),
  "game-budgets": (input) => validateGameBudgetsReport(input),
  "vdp-state": (input) => parseVdpStateSnapshot(input),
  "remake-save-state": (input) => parseRemakeSaveStateDocument(input),
};

/** Валидирует документ текущей версии по известному контракту (если валидатор есть). */
export function validateContractDocument(contractId: string, input: unknown): void {
  if (!Object.hasOwn(CONTRACT_VALIDATORS, contractId)) return;
  const validator = CONTRACT_VALIDATORS[contractId];
  if (validator === undefined) return;
  validator(input);
}

export function hasContractDocumentValidator(contractId: string): boolean {
  return Object.hasOwn(CONTRACT_VALIDATORS, contractId);
}

interface ScanOptions {
  workspaceRoot: string;
  game?: string;
  write?: boolean;
  migrations?: readonly ContractMigration[];
  /** Пути относительно workspace, которые не нужно сканировать (например, сам отчёт). */
  exclude?: readonly string[];
}

interface ScannedFile {
  abs: string;
  rel: string;
  text: string;
  parsed: unknown;
}

function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function compareCodePoints(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

async function writeMigratedJson(abs: string, workspaceReal: string, extractedReal: string, content: string): Promise<void> {
  const before = await fs.lstat(abs);
  if (before.isSymbolicLink() || !before.isFile()) throw new Error("target is not a regular file");
  const real = await fs.realpath(abs);
  if (!isInside(extractedReal, real) || !isInside(workspaceReal, real)) {
    throw new Error("target escapes extracted via symlink");
  }
  const tmp = path.join(
    path.dirname(abs),
    `.${path.basename(abs)}.tmp-${process.pid}-${randomUUID()}`,
  );
  try {
    await fs.writeFile(tmp, content, { encoding: "utf8", flag: "wx" });
    const beforeRename = await fs.realpath(abs);
    const parentReal = await fs.realpath(path.dirname(abs));
    if (
      !isInside(extractedReal, beforeRename) ||
      !isInside(workspaceReal, beforeRename) ||
      !isInside(extractedReal, parentReal) ||
      !isInside(workspaceReal, parentReal)
    ) {
      throw new Error("target escapes extracted via symlink");
    }
    await fs.rename(tmp, abs);
  } catch (error) {
    await fs.rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function scanJsonFiles(
  workspaceReal: string,
  scanRootReal: string,
  warnings: string[],
  exclude: ReadonlySet<string>,
): Promise<{ files: ScannedFile[]; skipped: ContractMigrationEntry[]; oversized: Array<{ abs: string; rel: string; size: number }> }> {
  const files: ScannedFile[] = [];
  const skipped: ContractMigrationEntry[] = [];
  const oversized: Array<{ abs: string; rel: string; size: number }> = [];
  let seenFiles = 0;
  let seenEntries = 0;
  let totalJsonBytes = 0;
  const stack: Array<{ dir: string; depth: number }> = [{ dir: scanRootReal, depth: 0 }];
  while (stack.length > 0) {
    const { dir, depth } = stack.pop()!;
    let names: string[];
    try {
      names = (await fs.readdir(dir)).sort(compareCodePoints);
    } catch {
      throw new ContractMigrationError("extracted contains an unreadable directory");
    }
    for (const name of names) {
      seenEntries += 1;
      if (seenEntries > CONTRACT_MIGRATION_MAX_ENTRIES) {
        throw new ContractMigrationError(
          `extracted exceeds ${CONTRACT_MIGRATION_MAX_ENTRIES} filesystem entries`,
        );
      }
      const abs = path.join(dir, name);
      let stat;
      try {
        stat = await fs.lstat(abs);
      } catch {
        throw new ContractMigrationError("extracted contains an unreadable entry");
      }
      if (stat.isSymbolicLink()) {
        const rel = path.relative(workspaceReal, abs).split(path.sep).join("/");
        warnings.push(`skipped symlink entry in extracted: ${sanitizeMessage(rel)}`);
        continue;
      }
      if (stat.isDirectory()) {
        if (depth + 1 > CONTRACT_MIGRATION_MAX_DEPTH) {
          throw new ContractMigrationError(`extracted exceeds nesting depth ${CONTRACT_MIGRATION_MAX_DEPTH}`);
        }
        stack.push({ dir: abs, depth: depth + 1 });
        continue;
      }
      if (!stat.isFile() || !name.toLowerCase().endsWith(".json")) continue;
      seenFiles += 1;
      if (seenFiles > CONTRACT_MIGRATION_MAX_FILES) {
        throw new ContractMigrationError(`extracted contains more than ${CONTRACT_MIGRATION_MAX_FILES} JSON files`);
      }
      const rel = path.relative(workspaceReal, abs).split(path.sep).join("/");
      if (!/^extracted\//.test(rel) || exclude.has(rel)) continue;
      if (stat.size > CONTRACT_MIGRATION_MAX_JSON_BYTES) {
        oversized.push({ abs, rel, size: stat.size });
        continue;
      }
      totalJsonBytes += stat.size;
      if (totalJsonBytes > CONTRACT_MIGRATION_MAX_TOTAL_JSON_BYTES) {
        throw new ContractMigrationError(
          `extracted JSON scan exceeds ${CONTRACT_MIGRATION_MAX_TOTAL_JSON_BYTES} bytes`,
        );
      }
      if (stat.size === 0) {
        const hinted = findContractDescriptorByPathHint(rel);
        if (hinted !== undefined) {
          skipped.push({
            path: rel,
            contractId: hinted.descriptor.id,
            format: hinted.descriptor.format,
            fromVersion: null,
            toVersion: null,
            status: "invalid",
            steps: [],
            error: "file is empty",
          });
        }
        continue;
      }
      let text: string;
      try {
        text = await fs.readFile(abs, "utf8");
      } catch {
        throw new ContractMigrationError("extracted contains an unreadable JSON file");
      }
      const real = await fs.realpath(abs);
      if (!isInside(scanRootReal, real) || !isInside(workspaceReal, real)) {
        warnings.push(`skipped JSON file escaping extracted: ${rel}`);
        continue;
      }
      files.push({ abs, rel, text, parsed: null });
    }
  }
  files.sort((a, b) => compareCodePoints(a.rel, b.rel));
  return { files, skipped, oversized };
}

export interface RunContractMigrationsResult {
  report: ContractMigrationsReport;
  hasUnresolved: boolean;
}

/**
 * Сканирует JSON-документы в extracted/ (или extracted/<game>/), классифицирует версии,
 * при `write: true` применяет цепочки миграций и перезаписывает файлы атомарно.
 */
export async function runContractMigrations(options: ScanOptions): Promise<RunContractMigrationsResult> {
  const workspaceReal = await fs.realpath(options.workspaceRoot);
  let scanRootReal: string;
  const extractedPath = path.join(workspaceReal, "extracted");
  const extractedStat = await fs.lstat(extractedPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (extractedStat === null) {
    const entries: ContractMigrationEntry[] = [];
    return {
      report: finalizeReport(entries, [], Boolean(options.write)),
      hasUnresolved: false,
    };
  }
  if (extractedStat.isSymbolicLink() || !extractedStat.isDirectory()) {
    throw new ContractMigrationError("workspace/extracted must be a real directory");
  }
  const extractedReal = await fs.realpath(extractedPath);
  if (!isInside(workspaceReal, extractedReal)) {
    throw new ContractMigrationError("workspace/extracted escapes workspace via symlink");
  }
  if (options.game !== undefined) {
    if (!/^[a-z0-9][a-z0-9-]{0,127}$/.test(options.game)) {
      throw new ContractMigrationError(`invalid game slug: ${options.game}`);
    }
    const gamePath = path.join(extractedReal, options.game);
    const gameStat = await fs.lstat(gamePath).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (gameStat === null) throw new ContractMigrationError(`extracted/${options.game} does not exist`);
    if (gameStat.isSymbolicLink() || !gameStat.isDirectory()) {
      throw new ContractMigrationError(`extracted/${options.game} must be a real directory`);
    }
    scanRootReal = await fs.realpath(gamePath);
    if (!isInside(extractedReal, scanRootReal)) {
      throw new ContractMigrationError(`extracted/${options.game} escapes extracted via symlink`);
    }
  } else {
    scanRootReal = extractedReal;
  }

  const warnings: string[] = [];
  const exclude = new Set<string>(options.exclude ?? []);
  const scan = await scanJsonFiles(workspaceReal, scanRootReal, warnings, exclude);
  const entries: ContractMigrationEntry[] = [...scan.skipped];

  const makeEntry = (
    partial: Omit<ContractMigrationEntry, "steps" | "error" | "toVersion" | "format" | "contractId" | "fromVersion"> &
      Partial<Pick<ContractMigrationEntry, "steps" | "error" | "toVersion" | "format" | "contractId" | "fromVersion">>,
  ): ContractMigrationEntry => ({
    ...partial,
    contractId: partial.contractId ?? null,
    format: partial.format ?? null,
    fromVersion: partial.fromVersion ?? null,
    toVersion: partial.toVersion ?? null,
    steps: partial.steps ?? [],
    error: partial.error ?? null,
  });

  for (const oversized of scan.oversized) {
    const hinted = findContractDescriptorByPathHint(oversized.rel);
    if (hinted === undefined) continue;
    entries.push(
      makeEntry({
        path: oversized.rel,
        contractId: hinted.descriptor.id,
        format: hinted.descriptor.format,
        status: "skipped",
        error: `file exceeds ${CONTRACT_MIGRATION_MAX_JSON_BYTES} bytes`,
      }),
    );
  }

  for (const file of scan.files) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(file.text) as unknown;
    } catch (error) {
      const hinted = findContractDescriptorByPathHint(file.rel);
      if (hinted !== undefined) {
        entries.push(
          makeEntry({
            path: file.rel,
            contractId: hinted.descriptor.id,
            format: hinted.descriptor.format,
            status: "invalid",
            error: `invalid JSON: ${sanitizeMessage(error)}`,
          }),
        );
      }
      continue;
    }
    if (!isPlainRecord(parsed)) {
      const hinted = findContractDescriptorByPathHint(file.rel);
      if (hinted !== undefined) {
        entries.push(
          makeEntry({
            path: file.rel,
            contractId: hinted.descriptor.id,
            format: hinted.descriptor.format,
            status: "invalid",
            error: "document root must be a JSON object",
          }),
        );
      }
      continue;
    }
    const detection = detectContractDocument(parsed, { relativePath: file.rel });
    if (detection.descriptor === null) continue;
    const descriptor = detection.descriptor;
    const base = {
      path: file.rel,
      contractId: descriptor.id,
      format: descriptor.format,
      fromVersion: detection.schemaVersion,
      toVersion: descriptor.currentVersion,
    };
    const result = applyContractMigrations(parsed, {
      contractId: descriptor.id,
      relativePath: file.rel,
      ...(options.migrations !== undefined ? { migrations: options.migrations } : {}),
    });
    if (!result.ok) {
      const status =
        result.code === "migration-failed" || result.code === "invalid-result" || result.code === "invalid-chain"
          ? "invalid"
          : "unsupported";
      entries.push(makeEntry({ ...base, status, error: sanitizeMessage(result.error) }));
      continue;
    }
    if (!result.migrated) {
      entries.push(
        makeEntry({
          ...base,
          fromVersion: result.fromVersion,
          toVersion: result.toVersion,
          status: "current",
        }),
      );
      continue;
    }
    if (!hasContractDocumentValidator(descriptor.id)) {
      warnings.push(`no validator registered for ${descriptor.id}; migrated document was not schema-validated`);
    }
    const nextText = `${JSON.stringify(result.document, null, 2)}\n`;
    if (options.write === true) {
      try {
        await writeMigratedJson(file.abs, workspaceReal, extractedReal, nextText);
        entries.push(
          makeEntry({
            ...base,
            fromVersion: result.fromVersion,
            toVersion: result.toVersion,
            status: "migrated",
            steps: result.steps,
          }),
        );
      } catch (error) {
        entries.push(
          makeEntry({
            ...base,
            status: "invalid",
            error: `migration write failed: ${sanitizeMessage(error)}`,
          }),
        );
      }
    } else {
      entries.push(
        makeEntry({
          ...base,
          fromVersion: result.fromVersion,
          toVersion: result.toVersion,
          status: "would-migrate",
          steps: result.steps,
        }),
      );
    }
  }

  entries.sort((a, b) => compareCodePoints(a.path, b.path));
  const report = finalizeReport(entries, warnings, Boolean(options.write));
  const hasUnresolved = entries.some(
    (entry) => entry.status === "unsupported" || entry.status === "invalid" || entry.status === "skipped",
  );
  return { report, hasUnresolved };
}

function finalizeReport(
  entries: ContractMigrationEntry[],
  warnings: string[],
  write: boolean,
): ContractMigrationsReport {
  const summary = summarizeContractMigrationEntries(entries);
  const report: ContractMigrationsReport = {
    schemaVersion: CONTRACT_MIGRATIONS_SCHEMA_VERSION,
    format: CONTRACT_MIGRATIONS_FORMAT,
    source: { engine: CONTRACT_MIGRATIONS_SOURCE_ENGINE, version: CONTRACT_MIGRATIONS_SOURCE_VERSION },
    registryVersion: CONTRACT_REGISTRY_VERSION,
    registryFingerprint: contractRegistryFingerprint(),
    mode: { write },
    entries,
    summary,
    warnings: warnings.slice(0, 256),
  };
  return validateContractMigrationsReport(report);
}
