// Этап 15.1: очередь «обработать всё» — обход ROM, кэш по хэшу, параллельность,
// продолжаемость после прерывания и режимы exact («только точная копия») / remake («с ремейком»).
// Движок не запускает дочерние процессы сам: исполнение задачи и проверка выходов
// внедряются зависимостями (в CLI — дочерние процессы CLI, в тестах — заглушки).

import type { Stats } from "fs";
import * as fs from "fs/promises";
import * as path from "path";
import { sha256Hex } from "@ai-gen-reverser/contracts/content-hash.js";
import {
  PROCESS_QUEUE_MAX_JOBS,
  PROCESS_QUEUE_MAX_ROM_BYTES,
  PROCESS_QUEUE_MODES,
  PROCESS_QUEUE_PIPELINE_VERSION,
  PROCESS_QUEUE_SOURCE_VERSION,
  createEmptyProcessQueueCache,
  isSafeProcessQueueEntryPath,
  processQueueCacheKey,
  summarizeProcessQueueEntries,
  validateProcessQueueCache,
  validateProcessQueueReport,
  type ProcessQueueCache,
  type ProcessQueueCacheRecord,
  type ProcessQueueEntryReport,
  type ProcessQueueMode,
  type ProcessQueueReport,
  type ProcessQueueStatus,
} from "@ai-gen-reverser/contracts/process-queue.js";
import { compareNames } from "./game-identity.js";

export const PROCESS_QUEUE_ROM_EXTENSIONS = [".gen", ".bin", ".md", ".smd"] as const;

export class ProcessQueueError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProcessQueueError";
  }
}

export interface ProcessQueueInputEntry {
  /** Идентификатор записи в отчёте: путь ROM относительно workspace (POSIX). */
  id: string;
  romPath: string;
  /** Байты ROM; отсутствует при ошибке чтения/размера (loadError). */
  rom?: Uint8Array;
  loadError?: string;
}

export interface ProcessQueueRunContext {
  mode: ProcessQueueMode;
  cacheKey: string;
  game: string;
  input: ProcessQueueInputEntry;
  signal?: AbortSignal;
}

export interface ProcessQueueTaskResult {
  game: string;
  outputs: string[];
}

export interface ProcessQueueDependencies {
  /** Определяет slug игры (каталог extracted/<game>/) до запуска задачи. */
  resolveGame(entry: ProcessQueueInputEntry): string | Promise<string>;
  /** Выполняет обработку одного ROM в заданном режиме. */
  runTask(entry: ProcessQueueInputEntry, context: ProcessQueueRunContext): Promise<ProcessQueueTaskResult>;
  /** Проверяет, что выходы из кэш-записи ещё существуют (кэш по хэшу не доверяет мёртвым файлам). */
  isCacheOutputValid(record: ProcessQueueCacheRecord): boolean | Promise<boolean>;
  /** Вызывается после каждой завершённой задачи (для атомарной записи состояния/кэша). */
  onProgress?(snapshot: { report: ProcessQueueReport; cache: ProcessQueueCache }): void | Promise<void>;
}

export interface ProcessQueueOptions {
  mode: ProcessQueueMode;
  jobs?: number;
  force?: boolean;
  dryRun?: boolean;
  entries: readonly ProcessQueueInputEntry[];
  cache?: ProcessQueueCache;
  signal?: AbortSignal;
}

export interface ProcessQueueResult {
  report: ProcessQueueReport;
  cache: ProcessQueueCache;
}

interface PreparedEntry {
  input: ProcessQueueInputEntry;
  rom: { size: number; sha256: string };
  cacheKey: string;
  game: string | null;
  preError: string | null;
  status: ProcessQueueStatus;
  error: string | null;
  outputs: string[];
}

interface QueueJob {
  cacheKey: string;
  game: string;
  entries: PreparedEntry[];
}

const ZERO_SHA256 = "0".repeat(64);

function isInsideDir(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function normalizeErrorText(error: unknown, redactions: readonly string[] = []): string {
  let text = errorMessage(error);
  for (const redaction of redactions) {
    if (redaction.length > 0) text = text.split(redaction).join("workspace");
  }
  text = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ").trim();
  if (text.length === 0) text = "unknown error";
  return text.length > 1024 ? `${text.slice(0, 1021)}...` : text;
}

function normalizeInputEntryId(entry: ProcessQueueInputEntry): string {
  return typeof entry.id === "string" ? entry.id : String(entry.id);
}

export interface DiscoverProcessQueueOptions {
  workspaceRoot: string;
  /** Сканировать workspace/roms рекурсивно (по умолчанию true). */
  scan?: boolean;
  /** Явные пути ROM (относительно cwd или абсолютные; обязаны быть внутри workspace). */
  romPaths?: readonly string[];
  maxRomBytes?: number;
}

function toPosixRelative(root: string, absolute: string): string {
  return path.relative(root, absolute).split(path.sep).join("/");
}

async function collectScannedRoms(workspaceRoot: string, realWorkspace: string): Promise<{ absPath: string; id: string }[]> {
  const romsRoot = path.join(workspaceRoot, "roms");
  try {
    const rootStat = await fs.lstat(romsRoot);
    if (rootStat.isSymbolicLink()) throw new ProcessQueueError("workspace/roms must not be a symlink");
  } catch (error) {
    if (error instanceof ProcessQueueError) throw error;
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return [];
  }
  let stat: Stats;
  try {
    stat = await fs.stat(romsRoot);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  if (!stat.isDirectory()) return [];
  const realRomsRoot = await fs.realpath(romsRoot);
  if (!isInsideDir(realWorkspace, realRomsRoot)) {
    throw new ProcessQueueError("workspace/roms escapes workspace via symlink");
  }
  const found: { absPath: string; id: string }[] = [];
  const walk = async (dir: string): Promise<void> => {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => compareNames(a.name, b.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      const extension = path.extname(entry.name).toLowerCase();
      if (!(PROCESS_QUEUE_ROM_EXTENSIONS as readonly string[]).includes(extension)) continue;
      const realFull = await fs.realpath(full);
      if (!isInsideDir(realWorkspace, realFull)) continue;
      found.push({ absPath: realFull, id: toPosixRelative(realWorkspace, realFull) });
    }
  };
  await walk(realRomsRoot);
  return found;
}

async function collectExplicitRoms(
  workspaceRoot: string,
  realWorkspace: string,
  romPaths: readonly string[],
): Promise<{ absPath: string; id: string }[]> {
  const found: { absPath: string; id: string }[] = [];
  for (const raw of romPaths) {
    if (typeof raw !== "string" || raw.trim().length === 0) {
      throw new ProcessQueueError("ROM path must be a non-empty path inside workspace");
    }
    const lexical = path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(process.cwd(), raw);
    let realPath: string;
    try {
      realPath = await fs.realpath(lexical);
    } catch (error) {
      throw new ProcessQueueError(`ROM path not found: ${raw} (${errorMessage(error)})`);
    }
    if (!isInsideDir(realWorkspace, realPath)) {
      throw new ProcessQueueError(`ROM path must be inside workspace: ${raw}`);
    }
    const stat = await fs.stat(realPath);
    if (!stat.isFile()) throw new ProcessQueueError(`ROM path is not a file: ${raw}`);
    found.push({ absPath: realPath, id: toPosixRelative(realWorkspace, realPath) });
  }
  return found;
}

/**
 * Собирает входы очереди: сканирует workspace/roms (отсортировано детерминированно,
 * без symlink-детей) и/или явные ROM; читает байты и фиксирует ошибки чтения/размера
 * как loadError, не роняя весь обход.
 */
export async function discoverProcessQueueInputs(
  options: DiscoverProcessQueueOptions,
): Promise<ProcessQueueInputEntry[]> {
  const workspaceRoot = path.resolve(options.workspaceRoot);
  let realWorkspace: string;
  try {
    realWorkspace = await fs.realpath(workspaceRoot);
  } catch (error) {
    throw new ProcessQueueError(`workspace not found: ${workspaceRoot} (${errorMessage(error)})`);
  }
  const maxRomBytes = options.maxRomBytes ?? PROCESS_QUEUE_MAX_ROM_BYTES;
  if (!Number.isInteger(maxRomBytes) || maxRomBytes <= 0) {
    throw new ProcessQueueError("maxRomBytes must be a positive integer");
  }
  const byAbsPath = new Map<string, { absPath: string; id: string }>();
  const add = (items: readonly { absPath: string; id: string }[]): void => {
    for (const item of items) {
      if (!byAbsPath.has(item.absPath)) byAbsPath.set(item.absPath, item);
    }
  };
  if (options.scan !== false) {
    add(await collectScannedRoms(workspaceRoot, realWorkspace));
  }
  if (options.romPaths && options.romPaths.length > 0) {
    add(await collectExplicitRoms(workspaceRoot, realWorkspace, options.romPaths));
  }
  const items = [...byAbsPath.values()].sort((a, b) => compareNames(a.id, b.id));
  const inputs: ProcessQueueInputEntry[] = [];
  for (const item of items) {
    try {
      const stat = await fs.stat(item.absPath);
      if (stat.size > maxRomBytes) {
        inputs.push({
          id: item.id,
          romPath: item.id,
          loadError: `ROM file is too large: ${stat.size} bytes (max ${maxRomBytes})`,
        });
        continue;
      }
      if (stat.size === 0) {
        inputs.push({ id: item.id, romPath: item.id, loadError: "ROM file is empty" });
        continue;
      }
      const bytes = await fs.readFile(item.absPath);
      inputs.push({ id: item.id, romPath: item.id, rom: new Uint8Array(bytes) });
    } catch (error) {
      inputs.push({
        id: item.id,
        romPath: item.id,
        loadError: normalizeErrorText(error, [realWorkspace, workspaceRoot]),
      });
    }
  }
  return inputs;
}

function buildReportFromPrepared(
  prepared: readonly PreparedEntry[],
  config: { mode: ProcessQueueMode; jobs: number; force: boolean; dryRun: boolean },
): ProcessQueueReport {
  const entries: ProcessQueueEntryReport[] = prepared.map((entry) => ({
    id: entry.input.id,
    mode: config.mode,
    cacheKey: entry.cacheKey,
    rom: { size: entry.rom.size, sha256: entry.rom.sha256 },
    game: entry.game,
    status: entry.status,
    error: entry.error,
    outputs: [...entry.outputs],
  }));
  return {
    schemaVersion: 1,
    format: "process-queue",
    source: { engine: "ai-gen-reverser", version: PROCESS_QUEUE_SOURCE_VERSION },
    config: { ...config },
    entries,
    summary: summarizeProcessQueueEntries(entries),
  };
}

function buildCacheFromMap(records: ReadonlyMap<string, ProcessQueueCacheRecord>): ProcessQueueCache {
  return {
    schemaVersion: 1,
    format: "process-queue-cache",
    source: { engine: "ai-gen-reverser", version: PROCESS_QUEUE_SOURCE_VERSION },
    pipelineVersion: PROCESS_QUEUE_PIPELINE_VERSION,
    records: [...records.values()]
      .map((record) => ({ ...record, outputs: [...record.outputs] }))
      .sort((a, b) => compareNames(a.cacheKey, b.cacheKey)),
  };
}

/**
 * Выполняет очередь: дедупликация по хэшу, кэш успешных результатов (с проверкой
 * существования выходов), пул из `jobs` параллельных задач, остановка по AbortSignal
 * с сохранением незавершённых как `pending` (повторный запуск продолжит с них).
 */
export async function runProcessQueue(
  options: ProcessQueueOptions,
  deps: ProcessQueueDependencies,
): Promise<ProcessQueueResult> {
  if (!(PROCESS_QUEUE_MODES as readonly string[]).includes(options.mode)) {
    throw new ProcessQueueError(`unsupported mode: ${String(options.mode)}`);
  }
  const jobs = options.jobs ?? 1;
  if (!Number.isInteger(jobs) || jobs < 1 || jobs > PROCESS_QUEUE_MAX_JOBS) {
    throw new ProcessQueueError(`jobs must be an integer in 1..${PROCESS_QUEUE_MAX_JOBS}`);
  }
  if (!Array.isArray(options.entries)) throw new ProcessQueueError("entries must be an array");
  if (typeof deps.resolveGame !== "function" || typeof deps.runTask !== "function" || typeof deps.isCacheOutputValid !== "function") {
    throw new ProcessQueueError("queue dependencies resolveGame/runTask/isCacheOutputValid are required");
  }
  if (options.cache !== undefined) validateProcessQueueCache(options.cache);
  const mode = options.mode;
  const force = options.force === true;
  const dryRun = options.dryRun === true;
  const signal = options.signal;
  const existingCache =
    options.cache !== undefined && options.cache.pipelineVersion === PROCESS_QUEUE_PIPELINE_VERSION
      ? options.cache
      : createEmptyProcessQueueCache();
  const cacheRecords = new Map<string, ProcessQueueCacheRecord>(
    existingCache.records.map((record) => [record.cacheKey, { ...record, outputs: [...record.outputs] }]),
  );

  const seenIds = new Set<string>();
  const prepared: PreparedEntry[] = [];
  for (const entry of options.entries) {
    const id = normalizeInputEntryId(entry);
    if (id.length === 0) throw new ProcessQueueError("entry id must be non-empty");
    if (!isSafeProcessQueueEntryPath(id)) throw new ProcessQueueError(`entry id is not a safe workspace-relative path: ${id}`);
    if (seenIds.has(id)) throw new ProcessQueueError(`duplicate entry id: ${id}`);
    seenIds.add(id);
    if (typeof entry.romPath !== "string" || entry.romPath.length === 0) {
      throw new ProcessQueueError(`entry '${id}' requires romPath`);
    }
    if (!isSafeProcessQueueEntryPath(entry.romPath)) {
      throw new ProcessQueueError(`entry '${id}' has unsafe romPath: ${entry.romPath}`);
    }
    if (entry.loadError === undefined) {
      if (!(entry.rom instanceof Uint8Array)) {
        throw new ProcessQueueError(`entry '${id}' requires rom bytes or loadError`);
      }
      const sha256 = sha256Hex(entry.rom);
      const rom = { size: entry.rom.byteLength, sha256 };
      let game: string | null = null;
      let preError: string | null = null;
      let cacheKey: string;
      try {
        const resolved = await deps.resolveGame(entry);
        if (typeof resolved !== "string" || resolved.length === 0) {
          throw new ProcessQueueError("resolveGame returned an empty game id");
        }
        game = resolved;
        cacheKey = processQueueCacheKey(sha256, mode, game);
      } catch (error) {
        preError = normalizeErrorText(error);
        game = null;
        cacheKey = processQueueCacheKey(sha256, mode, "unresolved");
      }
      prepared.push({
        input: entry,
        rom,
        cacheKey,
        game,
        preError,
        status: "pending",
        error: null,
        outputs: [],
      });
    } else {
      const rom = { size: 0, sha256: ZERO_SHA256 };
      prepared.push({
        input: entry,
        rom,
        cacheKey: processQueueCacheKey(ZERO_SHA256, mode, "unresolved"),
        game: null,
        preError: normalizeErrorText(entry.loadError),
        status: "pending",
        error: null,
        outputs: [],
      });
    }
  }

  // Конфликт разных ROM на один каталог extracted/<game>/: первый по порядку входа
  // получает каталог, остальные помечаются failed, чтобы параллельная запись не портила выходы.
  const claimedByGame = new Map<string, PreparedEntry>();
  for (const entry of prepared) {
    if (entry.preError !== null || entry.game === null) continue;
    const existing = claimedByGame.get(entry.game);
    if (existing && existing.cacheKey !== entry.cacheKey) {
      entry.preError = `game id collision: '${entry.game}' is already claimed by '${existing.input.id}'`;
      continue;
    }
    if (!existing) claimedByGame.set(entry.game, entry);
  }
  for (const entry of prepared) {
    if (entry.preError !== null) {
      entry.status = "failed";
      entry.error = entry.preError.slice(0, 1024);
    }
  }

  const jobsByKey = new Map<string, QueueJob>();
  const jobList: QueueJob[] = [];
  for (const entry of prepared) {
    if (entry.preError !== null || entry.game === null) continue;
    let job = jobsByKey.get(entry.cacheKey);
    if (!job) {
      job = { cacheKey: entry.cacheKey, game: entry.game, entries: [] };
      jobsByKey.set(entry.cacheKey, job);
      jobList.push(job);
    }
    job.entries.push(entry);
  }

  const reportConfig = { mode, jobs, force, dryRun };
  let lastPersist: Promise<void> = Promise.resolve();
  const persist = (): Promise<void> => {
    if (!deps.onProgress) return Promise.resolve();
    const snapshot = {
      report: buildReportFromPrepared(prepared, reportConfig),
      cache: buildCacheFromMap(cacheRecords),
    };
    lastPersist = lastPersist.then(() => deps.onProgress!(snapshot));
    return lastPersist;
  };

  const markPending = (job: QueueJob): void => {
    for (const entry of job.entries) {
      entry.status = "pending";
      entry.error = null;
      entry.outputs = [];
    }
  };
  const markSuccess = (job: QueueJob, status: "done" | "cached", outputs: readonly string[]): void => {
    for (const [index, entry] of job.entries.entries()) {
      entry.game = job.game;
      entry.error = null;
      entry.outputs = [...outputs];
      entry.status = status === "cached" ? "cached" : index === 0 ? "done" : "duplicate";
    }
  };
  const markFailed = (job: QueueJob, error: string): void => {
    for (const entry of job.entries) {
      entry.error = error.slice(0, 1024);
      entry.outputs = [];
      entry.status = "failed";
    }
  };

  const executeJob = async (job: QueueJob): Promise<void> => {
    if (signal?.aborted) {
      markPending(job);
      await persist();
      return;
    }
    try {
      const cached = cacheRecords.get(job.cacheKey);
      if (!force && cached && cached.game === job.game) {
        const valid = await deps.isCacheOutputValid({ ...cached, outputs: [...cached.outputs] });
        if (valid) {
          markSuccess(job, "cached", cached.outputs);
          await persist();
          return;
        }
      }
      if (dryRun) {
        markPending(job);
        await persist();
        return;
      }
      if (signal?.aborted) {
        markPending(job);
        await persist();
        return;
      }
      const result = await deps.runTask(job.entries[0]!.input, {
        mode,
        cacheKey: job.cacheKey,
        game: job.game,
        input: job.entries[0]!.input,
        ...(signal !== undefined ? { signal } : {}),
      });
      if (result === null || typeof result !== "object" || result.game !== job.game) {
        throw new ProcessQueueError(
          `task returned game '${result && typeof result === "object" ? String(result.game) : String(result)}', expected '${job.game}'`,
        );
      }
      if (!Array.isArray(result.outputs) || result.outputs.length === 0) {
        throw new ProcessQueueError("task returned no output artifacts");
      }
      const outputs = [...new Set(result.outputs)];
      for (const output of outputs) {
        if (
          typeof output !== "string" ||
          output.length === 0 ||
          output.length > 512 ||
          output.includes("\\") ||
          output.includes("\0") ||
          !output.startsWith(`extracted/${job.game}/`) ||
          output.split("/").some((segment) => segment.length === 0 || segment === "." || segment === "..")
        ) {
          throw new ProcessQueueError(`task returned invalid output path: ${String(output)}`);
        }
      }
      markSuccess(job, "done", outputs);
      cacheRecords.set(job.cacheKey, {
        cacheKey: job.cacheKey,
        romSha256: job.entries[0]!.rom.sha256,
        mode,
        game: job.game,
        outputs: [...outputs],
      });
      await persist();
    } catch (error) {
      cacheRecords.delete(job.cacheKey);
      if (signal?.aborted) {
        markPending(job);
      } else {
        markFailed(job, normalizeErrorText(error));
      }
      await persist();
    }
  };

  let nextJob = 0;
  let fatalError: unknown = null;
  const workerCount = Math.min(jobs, jobList.length);
  const workers: Promise<void>[] = [];
  for (let worker = 0; worker < workerCount; worker++) {
    workers.push(
      (async () => {
        try {
          while (fatalError === null && !signal?.aborted) {
            const index = nextJob++;
            if (index >= jobList.length) return;
            await executeJob(jobList[index]!);
          }
        } catch (error) {
          if (fatalError === null) fatalError = error;
        }
      })(),
    );
  }
  await Promise.all(workers);
  if (fatalError !== null) throw fatalError;

  const report = validateProcessQueueReport(buildReportFromPrepared(prepared, reportConfig));
  const cache = validateProcessQueueCache(buildCacheFromMap(cacheRecords));
  return { report, cache };
}
