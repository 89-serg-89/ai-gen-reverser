// Этап 14.4: метрика «доля пересказанного кода» по игре (`semantic-coverage` v1)
// и версионируемая история роста. Детерминированно объединяет lifted-program
// (знаменатель — все функции и их инструкции), подтверждённые migrated-функции
// subsystem-migration и явный манифест семантического пересказа `semantic-retelling`.

import {
  LIFTED_SUBSYSTEMS,
  parseLiftedProgram,
  type LiftedFunction,
  type LiftedProgram,
  type LiftedSubsystemId,
} from "@ai-gen-reverser/contracts/lifted-program.js";
import { parseSubsystemMigration, type SubsystemMigrationReport } from "@ai-gen-reverser/contracts/subsystem-migration.js";
import {
  SEMANTIC_COVERAGE_FORMAT,
  SEMANTIC_COVERAGE_GENERATOR,
  SEMANTIC_COVERAGE_GENERATOR_VERSION,
  SEMANTIC_COVERAGE_KINDS,
  SEMANTIC_COVERAGE_SCHEMA_VERSION,
  computeSemanticCoverageHash,
  parseSemanticCoverage,
  parseSemanticRetelling,
  roundCoverageShare,
  roundShareValue,
  type CoverageFunction,
  type CoverageGrowth,
  type CoverageHistoryEntry,
  type CoverageSources,
  type CoverageSubsystem,
  type SemanticCoverageDraft,
  type SemanticCoverageKind,
  type SemanticCoverageReport,
  type SemanticRetellingManifest,
} from "@ai-gen-reverser/contracts/semantic-coverage.js";

export const DEFAULT_SEMANTIC_COVERAGE_VERSION = "0.1.0";

export class SemanticCoverageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SemanticCoverageError";
  }
}

export interface ComputeSemanticCoverageOptions {
  /** Отчёт `lifted-program` v1 (объект или JSON-строка). */
  lifted: LiftedProgram | unknown;
  /** Отчёт `subsystem-migration` v1 (учитываются только `migrated` стадии). */
  migration?: SubsystemMigrationReport | unknown;
  /** Манифест `semantic-retelling` v1. */
  retellings?: SemanticRetellingManifest | unknown;
  /** Переопределение game id (иначе из lifted). */
  game?: string;
  /** Метка версии (по умолчанию — версия предыдущего отчёта или 0.1.0). */
  version?: string;
  /** Предыдущий отчёт `semantic-coverage` v1 для истории роста. */
  previous?: SemanticCoverageReport | unknown;
}

interface FunctionRetelling {
  kinds: Set<SemanticCoverageKind>;
  evidence: Set<string>;
}

const VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;
const GAME_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function hexAddress6(value: number): string {
  return `0x${value.toString(16).toUpperCase().padStart(6, "0")}`;
}

function functionIdFor(address: number): string {
  return `function:${hexAddress6(address)}`;
}

function assertGameId(game: string | undefined, label: string): void {
  if (game !== undefined && !GAME_ID_PATTERN.test(game)) {
    throw new SemanticCoverageError(`${label} must match ^[A-Za-z0-9][A-Za-z0-9._-]*$`);
  }
}

function stageWarnings(migration: SubsystemMigrationReport): string[] {
  const warnings: string[] = [];
  for (const stage of migration.stages) {
    if (stage.status === "failed" || stage.status === "pending") {
      warnings.push(`migration stage '${stage.subsystem}' is ${stage.status}`);
    }
  }
  return warnings;
}

function buildGrowth(
  current: { functions: number; retoldFunctions: number; instructions: number; retoldInstructions: number; share: number },
  previous: CoverageHistoryEntry | null,
): CoverageGrowth {
  if (previous === null) {
    return {
      fromVersion: null,
      deltaTotalFunctions: 0,
      deltaRetoldFunctions: 0,
      deltaTotalInstructions: 0,
      deltaRetoldInstructions: 0,
      deltaShare: 0,
    };
  }
  return {
    fromVersion: previous.version,
    deltaTotalFunctions: current.functions - previous.functions,
    deltaRetoldFunctions: current.retoldFunctions - previous.retoldFunctions,
    deltaTotalInstructions: current.instructions - previous.instructions,
    deltaRetoldInstructions: current.retoldInstructions - previous.retoldInstructions,
    deltaShare: roundShareValue(current.share - previous.share),
  };
}

function resolveRetellingTarget(
  entry: SemanticRetellingManifest["functions"][number],
  index: number,
  lifted: LiftedProgram,
  byId: Map<string, LiftedFunction>,
  byAddress: Map<number, LiftedFunction>,
  byName: Map<string, LiftedFunction[]>,
): LiftedFunction {
  let matched: LiftedFunction | undefined;
  const setMatch = (candidate: LiftedFunction, selector: string): void => {
    if (matched !== undefined && matched.id !== candidate.id) {
      throw new SemanticCoverageError(
        `retellings entry ${index}: selectors disagree (${selector} matches ${candidate.id}, previous ${matched.id})`,
      );
    }
    matched = candidate;
  };

  if (entry.functionId !== undefined) {
    const fn = byId.get(entry.functionId);
    if (!fn) throw new SemanticCoverageError(`retellings entry ${index}: unknown functionId '${entry.functionId}'`);
    setMatch(fn, "functionId");
  }
  if (entry.entryAddress !== undefined) {
    const fn = byAddress.get(entry.entryAddress);
    if (!fn) {
      throw new SemanticCoverageError(
        `retellings entry ${index}: unknown entryAddress ${hexAddress6(entry.entryAddress)}`,
      );
    }
    setMatch(fn, "entryAddress");
  }
  if (entry.name !== undefined) {
    const candidates = byName.get(entry.name) ?? [];
    if (candidates.length === 0) {
      throw new SemanticCoverageError(`retellings entry ${index}: unknown function name '${entry.name}'`);
    }
    if (candidates.length > 1) {
      throw new SemanticCoverageError(
        `retellings entry ${index}: function name '${entry.name}' is ambiguous (${candidates.length} matches)`,
      );
    }
    setMatch(candidates[0]!, "name");
  }
  if (matched === undefined) {
    throw new SemanticCoverageError(`retellings entry ${index}: no function selector for '${lifted.game ?? "game"}'`);
  }
  return matched;
}

export function computeSemanticCoverage(options: ComputeSemanticCoverageOptions): SemanticCoverageReport {
  const lifted = parseLiftedProgram(options.lifted);
  const game = options.game ?? lifted.game;
  assertGameId(game, "game");
  if (options.game !== undefined && lifted.game !== undefined && options.game !== lifted.game) {
    throw new SemanticCoverageError(`game '${options.game}' does not match lifted-program game '${lifted.game}'`);
  }

  const migration =
    options.migration !== undefined ? parseSubsystemMigration(options.migration) : undefined;
  if (migration !== undefined) {
    if (migration.liftedProgramHash !== lifted.contentHash) {
      throw new SemanticCoverageError(
        `migration liftedProgramHash ${migration.liftedProgramHash} does not match lifted-program contentHash ${lifted.contentHash}`,
      );
    }
    if (migration.rom.size !== lifted.rom.size || migration.rom.sha256 !== lifted.rom.sha256) {
      throw new SemanticCoverageError("migration ROM metadata does not match lifted-program ROM metadata");
    }
    if (migration.game !== undefined && game !== undefined && migration.game !== game) {
      throw new SemanticCoverageError(`migration game '${migration.game}' does not match '${game}'`);
    }
  }

  const retellings = options.retellings !== undefined ? parseSemanticRetelling(options.retellings) : undefined;
  if (retellings !== undefined) {
    if (retellings.game !== undefined && game !== undefined && retellings.game !== game) {
      throw new SemanticCoverageError(`retellings game '${retellings.game}' does not match '${game}'`);
    }
  }

  const previous = options.previous !== undefined ? parseSemanticCoverage(options.previous) : undefined;
  if (previous !== undefined) {
    if (previous.game !== undefined && game !== undefined && previous.game !== game) {
      throw new SemanticCoverageError(`previous report game '${previous.game}' does not match '${game}'`);
    }
  }

  const version = options.version ?? previous?.version ?? DEFAULT_SEMANTIC_COVERAGE_VERSION;
  if (!VERSION_PATTERN.test(version)) {
    throw new SemanticCoverageError("version must match ^[A-Za-z0-9][A-Za-z0-9._+-]*$");
  }
  if (previous !== undefined) {
    const existingIndex = previous.history.findIndex((entry) => entry.version === version);
    if (existingIndex >= 0 && existingIndex !== previous.history.length - 1) {
      throw new SemanticCoverageError(
        `version '${version}' already exists in history before '${previous.version}'; use a new version label`,
      );
    }
  }

  const byId = new Map<string, LiftedFunction>();
  const byAddress = new Map<number, LiftedFunction>();
  const byName = new Map<string, LiftedFunction[]>();
  for (const fn of lifted.functions) {
    byId.set(fn.id, fn);
    byAddress.set(fn.entryAddress, fn);
    const names = byName.get(fn.name) ?? [];
    names.push(fn);
    byName.set(fn.name, names);
  }

  const retold = new Map<string, FunctionRetelling>();
  const ensureEntry = (id: string): FunctionRetelling => {
    let entry = retold.get(id);
    if (!entry) {
      entry = { kinds: new Set(), evidence: new Set() };
      retold.set(id, entry);
    }
    return entry;
  };

  let migratedStages = 0;
  let migratedFunctions = 0;
  if (migration !== undefined) {
    for (const stage of migration.stages) {
      if (stage.status !== "migrated") continue;
      migratedStages++;
      for (const migrated of stage.functions) {
        const liftedFunction = byId.get(migrated.id);
        if (!liftedFunction) {
          throw new SemanticCoverageError(
            `migration stage '${stage.subsystem}' references unknown function '${migrated.id}'`,
          );
        }
        if (
          liftedFunction.key !== migrated.key ||
          liftedFunction.entryAddress !== migrated.entryAddress ||
          liftedFunction.hexAddress !== migrated.hexAddress ||
          liftedFunction.instructionCount !== migrated.instructionCount ||
          liftedFunction.name !== migrated.name ||
          liftedFunction.sourceSha256 !== migrated.liftedSourceSha256
        ) {
          throw new SemanticCoverageError(
            `migration stage '${stage.subsystem}' metadata for '${migrated.id}' does not match lifted-program`,
          );
        }
        const entry = ensureEntry(liftedFunction.id);
        entry.kinds.add("migration");
        entry.evidence.add(`migration:subsystem:${stage.subsystem}`);
        entry.evidence.add(`migration:stepped:${migrated.steppedSourceSha256}`);
        migratedFunctions++;
      }
    }
  }

  if (retellings !== undefined) {
    retellings.functions.forEach((item, index) => {
      const liftedFunction = resolveRetellingTarget(item, index, lifted, byId, byAddress, byName);
      const entry = ensureEntry(liftedFunction.id);
      if (entry.evidence.has(`retellings:${item.kind}:${item.sourceSha256}`)) {
        throw new SemanticCoverageError(
          `retellings entry ${index}: duplicate retelling for function '${liftedFunction.id}'`,
        );
      }
      for (const evidence of entry.evidence) {
        if (evidence.startsWith("retellings:")) {
          throw new SemanticCoverageError(
            `retellings entry ${index}: duplicate retelling for function '${liftedFunction.id}'`,
          );
        }
      }
      entry.kinds.add(item.kind);
      entry.evidence.add(`retellings:${item.kind}:${item.sourceSha256}`);
      for (const note of item.evidence ?? []) entry.evidence.add(`retellings:evidence:${note}`);
    });
  }

  const functions: CoverageFunction[] = [];
  const subsystemStats = new Map<
    LiftedSubsystemId,
    { functions: number; retoldFunctions: number; instructions: number; retoldInstructions: number }
  >();
  for (const subsystem of LIFTED_SUBSYSTEMS) {
    subsystemStats.set(subsystem, { functions: 0, retoldFunctions: 0, instructions: 0, retoldInstructions: 0 });
  }

  let totalInstructions = 0;
  let retoldInstructions = 0;
  for (const fn of lifted.functions) {
    const entry = retold.get(fn.id);
    const kinds = entry
      ? SEMANTIC_COVERAGE_KINDS.filter((kind) => entry.kinds.has(kind))
      : [];
    const evidence = entry ? [...entry.evidence].sort() : [];
    const status = kinds.length > 0 ? "retold" : "native";
    functions.push({
      id: fn.id,
      name: fn.name,
      entryAddress: fn.entryAddress,
      hexAddress: fn.hexAddress,
      subsystem: fn.subsystem,
      instructionCount: fn.instructionCount,
      status,
      kinds,
      evidence,
    });
    const stats = subsystemStats.get(fn.subsystem)!;
    stats.functions++;
    stats.instructions += fn.instructionCount;
    totalInstructions += fn.instructionCount;
    if (status === "retold") {
      stats.retoldFunctions++;
      stats.retoldInstructions += fn.instructionCount;
      retoldInstructions += fn.instructionCount;
    }
  }

  const subsystems: CoverageSubsystem[] = [];
  for (const subsystem of LIFTED_SUBSYSTEMS) {
    const stats = subsystemStats.get(subsystem)!;
    if (stats.functions === 0) continue;
    subsystems.push({
      subsystem,
      functions: stats.functions,
      retoldFunctions: stats.retoldFunctions,
      instructions: stats.instructions,
      retoldInstructions: stats.retoldInstructions,
      share: roundCoverageShare(stats.retoldInstructions, stats.instructions),
      complete: stats.retoldFunctions === stats.functions,
    });
  }

  const totalFunctions = lifted.functions.length;
  const retoldFunctions = functions.filter((fn) => fn.status === "retold").length;
  const share = roundCoverageShare(retoldInstructions, totalInstructions);

  const sources: CoverageSources = {
    lifted: {
      hash: lifted.contentHash,
      functions: totalFunctions,
      instructions: totalInstructions,
    },
    migration:
      migration !== undefined
        ? {
            hash: migration.contentHash,
            migratedStages,
            migratedFunctions,
          }
        : null,
    retellings:
      retellings !== undefined
        ? {
            hash: retellings.contentHash,
            entries: retellings.functions.length,
          }
        : null,
  };

  const snapshot = {
    sources: {
      liftedHash: lifted.contentHash,
      migrationHash: migration?.contentHash ?? null,
      retellingsHash: retellings?.contentHash ?? null,
    },
    functions: totalFunctions,
    retoldFunctions,
    instructions: totalInstructions,
    retoldInstructions,
    share,
  };

  const history: CoverageHistoryEntry[] = previous !== undefined ? [...previous.history] : [];
  if (previous !== undefined) {
    const last = history[history.length - 1]!;
    if (last.version === version) {
      history[history.length - 1] = {
        version,
        ...snapshot,
        growth: buildGrowth({ ...snapshot }, history[history.length - 2] ?? null),
      };
    } else {
      history.push({
        version,
        ...snapshot,
        growth: buildGrowth({ ...snapshot }, last),
      });
    }
  } else {
    history.push({
      version,
      ...snapshot,
      growth: buildGrowth({ ...snapshot }, null),
    });
  }
  const latest = history[history.length - 1]!;

  const warnings: string[] = [];
  if (migration !== undefined) warnings.push(...stageWarnings(migration));
  if (migration === undefined && retellings === undefined) {
    warnings.push("no retelling sources provided; coverage is 0");
  }
  if (retellings === undefined) {
    warnings.push("no semantic-retelling manifest provided");
  }
  if (migration === undefined) {
    warnings.push("no subsystem-migration report provided");
  }

  const complete = retoldFunctions === totalFunctions && share === 1;
  const completeSubsystems = subsystems.filter((subsystem) => subsystem.complete).length;

  const draft: SemanticCoverageDraft = {
    schemaVersion: SEMANTIC_COVERAGE_SCHEMA_VERSION,
    format: SEMANTIC_COVERAGE_FORMAT,
    generator: SEMANTIC_COVERAGE_GENERATOR,
    generatorVersion: SEMANTIC_COVERAGE_GENERATOR_VERSION,
    ...(game !== undefined ? { game } : {}),
    version,
    rom: { size: lifted.rom.size, sha256: lifted.rom.sha256 },
    sources,
    functions,
    subsystems,
    history,
    summary: {
      functions: totalFunctions,
      retoldFunctions,
      remainingFunctions: totalFunctions - retoldFunctions,
      instructions: totalInstructions,
      retoldInstructions,
      remainingInstructions: totalInstructions - retoldInstructions,
      share,
      complete,
      subsystems: subsystems.length,
      completeSubsystems,
      historyEntries: history.length,
      currentVersion: version,
      previousVersion: latest.growth.fromVersion,
      growth: latest.growth,
      warnings: warnings.length,
    },
    warnings,
  };

  return parseSemanticCoverage({
    ...draft,
    contentHash: computeSemanticCoverageHash(draft),
  });
}

/**
 * Каноническое сравнение двух версий метрики (для проверки «роста от версии к версии»
 * в тестах/CLI/отчётах): true, если retold-доля/инструкции не уменьшились.
 */
export function hasCoverageGrowth(
  previous: Pick<SemanticCoverageReport, "summary">,
  current: Pick<SemanticCoverageReport, "summary">,
): boolean {
  return (
    current.summary.share >= previous.summary.share &&
    current.summary.retoldInstructions >= previous.summary.retoldInstructions
  );
}
