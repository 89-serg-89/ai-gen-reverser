import { describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { spawnSync } from "child_process";
import {
  MIGRATION_ORDER,
  computeSubsystemMigrationHash,
  parseSubsystemMigrationJson,
  type MigrationFunction,
  type MigrationRunSummary,
  type MigrationStage,
  type SubsystemMigrationReport,
} from "@ai-gen-reverser/contracts/subsystem-migration.js";
import { liftM68kProgram } from "@ai-gen-reverser/extractor/core/ir-lift.js";
import type { LiftedProgram } from "@ai-gen-reverser/contracts/lifted-program.js";
import {
  SemanticRetellingValidationError,
  buildSemanticRetellingManifest,
  computeSemanticCoverageHash,
  computeSemanticRetellingHash,
  parseSemanticCoverageJson,
  parseSemanticRetelling,
  parseSemanticRetellingJson,
  stringifySemanticCoverage,
  stringifySemanticRetelling,
  validateSemanticCoverage,
  validateSemanticRetelling,
  type SemanticCoverageReport,
  type SemanticRetellingManifest,
} from "@ai-gen-reverser/contracts/semantic-coverage.js";
import {
  SemanticCoverageError,
  computeSemanticCoverage,
  hasCoverageGrowth,
} from "@ai-gen-reverser/extractor/core/semantic-coverage.js";
import { makeTmpWorkspace } from "./helpers/fixture-rom.js";

const repoRoot = process.cwd();
const distEntry = path.join(repoRoot, "dist", "index.js");

function makeRom(write: (ctx: { put: (address: number, words: number[]) => void }) => void): Buffer {
  const rom = Buffer.alloc(0x2000);
  rom.writeUInt32BE(0x00fffffc, 0);
  rom.writeUInt32BE(0x00000200, 4);
  const put = (address: number, words: number[]): void => {
    for (let i = 0; i < words.length; i++) rom.writeUInt16BE(words[i] & 0xffff, address + i * 2);
  };
  write({ put });
  return rom;
}

function syntheticRom(): Buffer {
  return makeRom(({ put }) => {
    // 0x200: jsr 0x300; jsr 0x400; jsr 0x500; rts
    put(0x200, [0x4eb9, 0x0000, 0x0300, 0x4eb9, 0x0000, 0x0400, 0x4eb9, 0x0000, 0x0500, 0x4e75]);
    // 0x300: move.b 0xA10003, d0; rts — input
    put(0x300, [0x1039, 0x00a1, 0x0003, 0x4e75]);
    // 0x400: move.w #0x1234, 0xFF0010; rts — movement
    put(0x400, [0x33fc, 0x1234, 0x00ff, 0x0010, 0x4e75]);
    // 0x500: move.w 0xC00004, d1; rts — video
    put(0x500, [0x3239, 0x00c0, 0x0004, 0x4e75]);
  });
}

const markup = {
  functions: [
    { address: "0x000300", name: "readControllerInput", evidence: ["test"] },
    { address: "0x000400", name: "updatePlayerPosition", evidence: ["test"] },
    { address: "0x000500", name: "readVdpStatus", evidence: ["test"] },
  ],
  bindings: [{ address: "0x00FF0010", sizeBytes: 2, role: "player", name: "playerPosX", evidence: ["test"] }],
};

function makeLifted(game = "synthetic"): { rom: Buffer; lifted: LiftedProgram } {
  const rom = syntheticRom();
  const lifted = liftM68kProgram(rom, {
    game,
    markup,
    linkOptions: { discoverRamCode: false },
  });
  return { rom, lifted };
}

function fakeRunSummary(): MigrationRunSummary {
  return {
    frames: 2,
    steps: 10,
    cycles: 100,
    stopReason: "frame-limit",
    halted: false,
    finalFrameSha256: "a".repeat(64),
    framesDigestSha256: "b".repeat(64),
    finalRamSha256: "c".repeat(64),
    ramDigestSha256: "d".repeat(64),
    finalStateSha256: "e".repeat(64),
    audioSha256: null,
  };
}

function makeMigrationReport(
  lifted: LiftedProgram,
  selected?: Set<string>,
  game = "synthetic",
): SubsystemMigrationReport {
  const bySubsystem = new Map<string, typeof lifted.functions>();
  for (const subsystem of MIGRATION_ORDER) bySubsystem.set(subsystem, []);
  for (const fn of lifted.functions) {
    if (!(MIGRATION_ORDER as readonly string[]).includes(fn.subsystem)) continue;
    if (selected !== undefined && !selected.has(fn.id)) continue;
    bySubsystem.get(fn.subsystem)!.push(fn);
  }
  const stages: MigrationStage[] = MIGRATION_ORDER.map((subsystem, order) => {
    const fns = bySubsystem.get(subsystem)!;
    if (fns.length === 0) {
      return { order, subsystem, status: "empty", functions: [], reason: "no functions" };
    }
    const migrated: MigrationFunction[] = fns.map((fn) => ({
      id: fn.id,
      key: fn.key,
      name: fn.name,
      entryAddress: fn.entryAddress,
      hexAddress: fn.hexAddress,
      instructionCount: fn.instructionCount,
      liftedSourceSha256: fn.sourceSha256,
      steppedSourceSha256: "f".repeat(64),
    }));
    const summary = fakeRunSummary();
    return {
      order,
      subsystem,
      status: "migrated",
      functions: migrated,
      verification: {
        matches: true,
        expected: summary,
        actual: summary,
        coverage: {
          functions: migrated.length,
          exercisedFunctions: migrated.length,
          missingFunctionIds: [],
          executedInstructions: 100,
        },
      },
    };
  });
  const migratedCount = stages.filter((stage) => stage.status === "migrated").length;
  const emptyCount = stages.filter((stage) => stage.status === "empty").length;
  const functionsMigrated = stages.reduce((sum, stage) => sum + stage.functions.length, 0);
  const draft: Omit<SubsystemMigrationReport, "contentHash"> = {
    schemaVersion: 1,
    format: "subsystem-migration",
    generator: "ai-gen-reverser/subsystem-migration",
    generatorVersion: "0.1.0",
    game,
    rom: { size: lifted.rom.size, sha256: lifted.rom.sha256 },
    liftedProgramHash: lifted.contentHash,
    linkedHash: lifted.source.linkedHash,
    verification: {
      frames: 2,
      region: "ntsc",
      inputMasksSha256: "1".repeat(64),
      audio: false,
      fallback: false,
      requireCoverage: true,
    },
    order: [...MIGRATION_ORDER],
    stages,
    summary: {
      subsystems: 7,
      migrated: migratedCount,
      failed: 0,
      pending: 0,
      empty: emptyCount,
      functionsTotal: functionsMigrated,
      functionsMigrated,
      functionsFailed: 0,
      functionsPending: 0,
      functionsOutsideOrder: 0,
      verifiedFrames: 2,
    },
    warnings: [],
  };
  return parseSubsystemMigrationJson(
    JSON.stringify({ ...draft, contentHash: computeSubsystemMigrationHash(draft) }),
  );
}

const SAMPLE_HASH = "a".repeat(64);

describe("semantic-coverage (этап 14.4): метрика доли пересказанного кода", () => {
  it("без источников даёт 0%, считает знаменатель по lifted-program и детерминирован", () => {
    const { lifted } = makeLifted();
    const report = computeSemanticCoverage({ lifted });
    const again = computeSemanticCoverage({ lifted });

    expect(stringifySemanticCoverage(report)).toBe(stringifySemanticCoverage(again));
    expect(report.format).toBe("semantic-coverage");
    expect(report.version).toBe("0.1.0");
    expect(report.game).toBe("synthetic");
    expect(report.contentHash).toBe(computeSemanticCoverageHash(report));
    expect(parseSemanticCoverageJson(stringifySemanticCoverage(report)).contentHash).toBe(report.contentHash);

    expect(report.summary.functions).toBe(lifted.functions.length);
    expect(report.summary.instructions).toBe(lifted.summary.instructions);
    expect(report.summary.retoldFunctions).toBe(0);
    expect(report.summary.retoldInstructions).toBe(0);
    expect(report.summary.share).toBe(0);
    expect(report.summary.complete).toBe(false);
    expect(report.functions.every((fn) => fn.status === "native" && fn.kinds.length === 0)).toBe(true);
    expect(report.subsystems.map((s) => s.subsystem)).toEqual(["input", "movement", "video"]);
    expect(report.sources.migration).toBeNull();
    expect(report.sources.retellings).toBeNull();
    expect(report.history).toHaveLength(1);
    expect(report.history[0]!.growth).toEqual({
      fromVersion: null,
      deltaTotalFunctions: 0,
      deltaRetoldFunctions: 0,
      deltaTotalInstructions: 0,
      deltaRetoldInstructions: 0,
      deltaShare: 0,
    });
    expect(report.warnings.some((warning) => warning.includes("no retelling sources"))).toBe(true);
    expect(hasCoverageGrowth(report, report)).toBe(true);
  });

  it("считает долю по инструкциям из migration и semantic-retelling, объединяет свидетельства", () => {
    const { lifted } = makeLifted();
    const inputFn = lifted.functions.find((fn) => fn.entryAddress === 0x300)!;
    const movementFn = lifted.functions.find((fn) => fn.entryAddress === 0x400)!;
    const migration = makeMigrationReport(lifted, new Set([inputFn.id]));

    const manifest = buildSemanticRetellingManifest({
      game: "synthetic",
      functions: [
        {
          name: movementFn.name,
          kind: "manual",
          sourceSha256: "b".repeat(64),
          description: "high-level movement",
          evidence: ["unit-test"],
        },
        {
          functionId: inputFn.id,
          kind: "override",
          sourceSha256: "c".repeat(64),
        },
      ],
    });
    const report = computeSemanticCoverage({
      lifted,
      migration,
      retellings: manifest,
      version: "0.2.0",
    });

    const retold = report.functions.filter((fn) => fn.status === "retold");
    expect(retold.map((fn) => fn.id)).toEqual(
      [inputFn.id, movementFn.id].sort(
        (a, b) =>
          lifted.functions.find((fn) => fn.id === a)!.entryAddress -
          lifted.functions.find((fn) => fn.id === b)!.entryAddress,
      ),
    );
    const inputCoverage = report.functions.find((fn) => fn.id === inputFn.id)!;
    expect(inputCoverage.kinds).toEqual(["migration", "override"]);
    expect(inputCoverage.evidence).toContain(`retellings:override:${"c".repeat(64)}`);
    expect(inputCoverage.evidence).toContain("migration:subsystem:input");
    expect(inputCoverage.evidence).toContain(`migration:stepped:${"f".repeat(64)}`);

    const movementCoverage = report.functions.find((fn) => fn.id === movementFn.id)!;
    expect(movementCoverage.kinds).toEqual(["manual"]);
    expect(movementCoverage.evidence).toContain("retellings:evidence:unit-test");

    const retoldInstructions = inputFn.instructionCount + movementFn.instructionCount;
    expect(report.summary.retoldFunctions).toBe(2);
    expect(report.summary.retoldInstructions).toBe(retoldInstructions);
    expect(report.summary.share).toBe(
      Math.round((retoldInstructions / lifted.summary.instructions) * 1_000_000) / 1_000_000,
    );
    expect(report.summary.remainingInstructions).toBe(lifted.summary.instructions - retoldInstructions);
    expect(report.sources.migration).toMatchObject({ hash: migration.contentHash, migratedStages: 1, migratedFunctions: 1 });
    expect(report.sources.retellings).toMatchObject({ hash: manifest.contentHash, entries: 2 });
    expect(report.subsystems.find((s) => s.subsystem === "input")).toMatchObject({
      functions: 2,
      retoldFunctions: 1,
      complete: false,
    });
    expect(report.subsystems.find((s) => s.subsystem === "movement")).toMatchObject({
      functions: 1,
      retoldFunctions: 1,
      complete: true,
    });
    expect(report.subsystems.find((s) => s.subsystem === "video")).toMatchObject({
      functions: 1,
      retoldFunctions: 0,
      complete: false,
    });
    expect(validateSemanticCoverage(report).valid).toBe(true);
  });

  it("Dune как эталон: при пересказе всех функций доходит до 100% (complete) и растёт от версии к версии", () => {
    const { lifted } = makeLifted("dune");
    const allManual = buildSemanticRetellingManifest({
      game: "dune",
      functions: lifted.functions.map((fn, index) => ({
        functionId: fn.id,
        kind: "generated",
        sourceSha256: index.toString(16).padStart(64, "0"),
      })),
    });

    const v1 = computeSemanticCoverage({ lifted, version: "0.1.0" });
    expect(v1.summary.share).toBe(0);

    const partial = buildSemanticRetellingManifest({
      game: "dune",
      functions: [
        {
          entryAddress: lifted.functions.find((fn) => fn.subsystem === "input")!.entryAddress,
          kind: "manual",
          sourceSha256: SAMPLE_HASH,
        },
      ],
    });
    const v2 = computeSemanticCoverage({ lifted, retellings: partial, version: "0.2.0", previous: v1 });
    expect(v2.history.map((entry) => entry.version)).toEqual(["0.1.0", "0.2.0"]);
    expect(v2.summary.previousVersion).toBe("0.1.0");
    expect(v2.summary.growth.fromVersion).toBe("0.1.0");
    expect(v2.summary.growth.deltaRetoldFunctions).toBe(1);
    expect(v2.summary.growth.deltaShare).toBeGreaterThan(0);
    expect(v2.summary.complete).toBe(false);

    // Та же версия 0.2.0 пересчитывается идемпотентно (заменяет последний снимок).
    const v2Again = computeSemanticCoverage({ lifted, retellings: partial, version: "0.2.0", previous: v2 });
    expect(stringifySemanticCoverage(v2Again)).toBe(stringifySemanticCoverage(v2));

    const v3 = computeSemanticCoverage({ lifted, retellings: allManual, version: "1.0.0", previous: v2 });
    expect(v3.history.map((entry) => entry.version)).toEqual(["0.1.0", "0.2.0", "1.0.0"]);
    expect(v3.summary.share).toBe(1);
    expect(v3.summary.retoldFunctions).toBe(lifted.functions.length);
    expect(v3.summary.retoldInstructions).toBe(lifted.summary.instructions);
    expect(v3.summary.complete).toBe(true);
    expect(v3.summary.completeSubsystems).toBe(v3.summary.subsystems);
    expect(v3.subsystems.every((s) => s.complete && s.share === 1)).toBe(true);
    expect(v3.summary.growth.fromVersion).toBe("0.2.0");
    expect(v3.summary.growth.deltaShare).toBe(
      Math.round((v3.summary.share - v2.summary.share) * 1_000_000) / 1_000_000,
    );
    expect(hasCoverageGrowth(v2, v3)).toBe(true);
    expect(parseSemanticCoverageJson(stringifySemanticCoverage(v3)).summary.complete).toBe(true);

    // Более старая метка в середине истории не перезаписывается.
    expect(() =>
      computeSemanticCoverage({ lifted, retellings: allManual, version: "0.1.0", previous: v3 }),
    ).toThrow(SemanticCoverageError);
    expect(() => computeSemanticCoverage({ lifted, version: "bad version!" })).toThrow(SemanticCoverageError);
    expect(() => computeSemanticCoverage({ lifted, version: "1".repeat(65) })).toThrow(/at most 64/);
    expect(() => computeSemanticCoverage({ lifted, game: "a".repeat(129) })).toThrow(/at most 128/);
  });

  it("отвергает несогласованные источники и ошибки манифеста пересказа", () => {
    const { lifted } = makeLifted();
    const manifest = buildSemanticRetellingManifest({
      game: "synthetic",
      functions: [
        { functionId: lifted.functions[0]!.id, kind: "manual", sourceSha256: SAMPLE_HASH },
      ],
    });
    expect(() => computeSemanticCoverage({ lifted, retellings: { ...manifest, contentHash: "0".repeat(64) } })).toThrow(
      SemanticRetellingValidationError,
    );
    expect(() =>
      computeSemanticCoverage({
        lifted,
        retellings: buildSemanticRetellingManifest({
          game: "synthetic",
          functions: [{ functionId: "function:0x999999", kind: "manual", sourceSha256: SAMPLE_HASH }],
        }),
      }),
    ).toThrow(/unknown functionId/);
    expect(() =>
      computeSemanticCoverage({
        lifted,
        retellings: buildSemanticRetellingManifest({
          game: "synthetic",
          functions: [
            { functionId: lifted.functions[0]!.id, kind: "manual", sourceSha256: SAMPLE_HASH },
            { entryAddress: lifted.functions[0]!.entryAddress, kind: "override", sourceSha256: "b".repeat(64) },
          ],
        }),
      }),
    ).toThrow(/duplicate retelling/);
    expect(() =>
      computeSemanticCoverage({
        lifted,
        retellings: buildSemanticRetellingManifest({
          game: "synthetic",
          functions: [
            { name: lifted.functions[0]!.name, kind: "manual", sourceSha256: SAMPLE_HASH },
            { entryAddress: lifted.functions[0]!.entryAddress, kind: "override", sourceSha256: "b".repeat(64) },
          ],
        }),
      }),
    ).toThrow(/duplicate retelling/);
    expect(() =>
      computeSemanticCoverage({
        lifted,
        retellings: buildSemanticRetellingManifest({
          game: "other-game",
          functions: [{ functionId: lifted.functions[0]!.id, kind: "manual", sourceSha256: SAMPLE_HASH }],
        }),
      }),
    ).toThrow(/does not match/);

    const migration = makeMigrationReport(lifted, new Set([lifted.functions[0]!.id]));
    const tamperedMigration = JSON.parse(JSON.stringify(migration)) as SubsystemMigrationReport;
    tamperedMigration.liftedProgramHash = "0".repeat(64);
    const withHash = {
      ...tamperedMigration,
      contentHash: computeSubsystemMigrationHash(tamperedMigration),
    };
    expect(() => computeSemanticCoverage({ lifted, migration: withHash })).toThrow(/liftedProgramHash/);

    const wrongRom = JSON.parse(JSON.stringify(migration)) as SubsystemMigrationReport;
    wrongRom.rom.sha256 = "1".repeat(64);
    const wrongRomReport = { ...wrongRom, contentHash: computeSubsystemMigrationHash(wrongRom) };
    expect(() => computeSemanticCoverage({ lifted, migration: wrongRomReport })).toThrow(/ROM metadata/);
  });

  it("валидатор ловит подделку contentHash, сводки, истории и видов пересказа", () => {
    const { lifted } = makeLifted();
    const manifest = buildSemanticRetellingManifest({
      game: "synthetic",
      functions: [{ functionId: lifted.functions[0]!.id, kind: "manual", sourceSha256: SAMPLE_HASH }],
    });
    const report = computeSemanticCoverage({ lifted, retellings: manifest, version: "0.1.0" });
    const withHash = (draft: Omit<SemanticCoverageReport, "contentHash">) => ({
      ...draft,
      contentHash: computeSemanticCoverageHash(draft),
    });

    expect(validateSemanticCoverage({ ...report, contentHash: "0".repeat(64) }).valid).toBe(false);

    const badSummary = JSON.parse(JSON.stringify(report)) as SemanticCoverageReport;
    badSummary.summary.share = 1;
    const badSummaryResult = validateSemanticCoverage(withHash(badSummary));
    expect(badSummaryResult.valid).toBe(false);
    if (!badSummaryResult.valid) {
      expect(badSummaryResult.errors.some((issue) => issue.includes("summary.share"))).toBe(true);
    }

    const badStatus = JSON.parse(JSON.stringify(report)) as SemanticCoverageReport;
    const nativeFn = badStatus.functions.find((fn) => fn.status === "native")!;
    nativeFn.status = "retold";
    expect(validateSemanticCoverage(withHash(badStatus)).valid).toBe(false);

    const badSources = JSON.parse(JSON.stringify(report)) as SemanticCoverageReport;
    badSources.sources.retellings = null;
    expect(validateSemanticCoverage(withHash(badSources)).valid).toBe(false);

    const badGrowth = JSON.parse(JSON.stringify(report)) as SemanticCoverageReport;
    badGrowth.history[0]!.growth.deltaRetoldInstructions = 5;
    expect(validateSemanticCoverage(withHash(badGrowth)).valid).toBe(false);

    const history = computeSemanticCoverage({
      lifted,
      retellings: manifest,
      version: "0.2.0",
      previous: report,
    });
    const badHistory = JSON.parse(JSON.stringify(history)) as SemanticCoverageReport;
    badHistory.history[1]!.growth.deltaRetoldFunctions = 99;
    const badHistoryResult = validateSemanticCoverage(withHash(badHistory));
    expect(badHistoryResult.valid).toBe(false);
    if (!badHistoryResult.valid) {
      expect(badHistoryResult.errors.some((issue) => issue.includes("deltaRetoldFunctions"))).toBe(true);
    }

    const duplicateVersion = JSON.parse(JSON.stringify(history)) as SemanticCoverageReport;
    duplicateVersion.history[1]!.version = duplicateVersion.history[0]!.version;
    duplicateVersion.version = duplicateVersion.history[1]!.version;
    expect(validateSemanticCoverage(withHash(duplicateVersion)).valid).toBe(false);
  });

  it("валидирует и парсит манифест semantic-retelling", () => {
    const manifest = buildSemanticRetellingManifest({
      game: "synthetic",
      functions: [
        { entryAddress: 0x300, kind: "manual", sourceSha256: SAMPLE_HASH, description: "input" },
        { functionId: "function:0x000400", kind: "override", sourceSha256: "b".repeat(64), evidence: ["ok"] },
      ],
    });
    expect(manifest.contentHash).toBe(computeSemanticRetellingHash(manifest));
    expect(parseSemanticRetellingJson(stringifySemanticRetelling(manifest)).functions).toHaveLength(2);
    expect(validateSemanticRetelling(manifest).valid).toBe(true);

    expect(() =>
      parseSemanticRetelling({
        schemaVersion: 1,
        format: "semantic-retelling",
        functions: [{ kind: "manual", sourceSha256: SAMPLE_HASH }],
        contentHash: SAMPLE_HASH,
      }),
    ).toThrow(SemanticRetellingValidationError);
    expect(() =>
      parseSemanticRetelling({
        schemaVersion: 1,
        format: "semantic-retelling",
        functions: [{ entryAddress: 0x301, kind: "manual", sourceSha256: SAMPLE_HASH }],
        contentHash: SAMPLE_HASH,
      }),
    ).toThrow(SemanticRetellingValidationError);
    expect(() =>
      parseSemanticRetelling({
        schemaVersion: 1,
        format: "semantic-retelling",
        functions: [{ functionId: "function:0x000400", entryAddress: 0x300, kind: "manual", sourceSha256: SAMPLE_HASH }],
        contentHash: SAMPLE_HASH,
      }),
    ).toThrow(SemanticRetellingValidationError);
    expect(() =>
      parseSemanticRetelling({
        schemaVersion: 1,
        format: "semantic-retelling",
        functions: [
          { functionId: "function:0x000300", kind: "manual", sourceSha256: SAMPLE_HASH },
          { functionId: "function:0x000300", kind: "override", sourceSha256: "b".repeat(64) },
        ],
        contentHash: SAMPLE_HASH,
      }),
    ).toThrow(/duplicate functionId/);
    expect(() => parseSemanticRetellingJson("{not json")).toThrow(SemanticRetellingValidationError);
    expect(() => parseSemanticRetelling({ ...manifest, contentHash: "0".repeat(64) })).toThrow(/contentHash/);
  });

  it("CLI semantic-coverage: пишет отчёт по lifted-program, растит историю версий, соблюдает path-guard", () => {
    const ws = makeTmpWorkspace();
    try {
      const { rom, lifted } = makeLifted("test");
      fs.writeFileSync(ws.romPath, rom);
      const liftedPath = path.join(ws.root, "extracted", "test", "lifted", "lifted-program.json");
      fs.mkdirSync(path.dirname(liftedPath), { recursive: true });
      fs.writeFileSync(liftedPath, JSON.stringify(lifted, null, 2));

      const inputFn = lifted.functions.find((fn) => fn.subsystem === "input")!;
      const partialPath = path.join(ws.root, "retellings-partial.json");
      const partialManifest = buildSemanticRetellingManifest({
        game: "test",
        functions: [{ functionId: inputFn.id, kind: "manual", sourceSha256: SAMPLE_HASH }],
      });
      fs.writeFileSync(partialPath, stringifySemanticRetelling(partialManifest));

      const fullPath = path.join(ws.root, "retellings-full.json");
      const fullManifest: SemanticRetellingManifest = buildSemanticRetellingManifest({
        game: "test",
        functions: lifted.functions.map((fn, index) => ({
          functionId: fn.id,
          kind: "generated",
          sourceSha256: index.toString(16).padStart(64, "0"),
        })),
      });
      fs.writeFileSync(fullPath, stringifySemanticRetelling(fullManifest));

      const env = { ...process.env, WORKSPACE_PATH: ws.root, OPENAI_API_KEY: "" };
      const runCli = (args: string[]) =>
        spawnSync(process.execPath, [distEntry, "semantic-coverage", ...args], {
          cwd: repoRoot,
          env,
          encoding: "utf-8",
        });

      const first = runCli([ws.romPath, "--retellings", partialPath, "--version", "0.1.0"]);
      expect(first.status, first.stderr).toBe(0);
      expect(first.stdout).toContain("Semantic coverage saved: workspace/extracted/test/analysis/semantic-coverage.json");
      const outPath = path.join(ws.root, "extracted", "test", "analysis", "semantic-coverage.json");
      const report1 = parseSemanticCoverageJson(fs.readFileSync(outPath, "utf-8"));
      expect(report1.summary.retoldFunctions).toBe(1);
      expect(report1.summary.complete).toBe(false);
      expect(report1.history).toHaveLength(1);

      const second = runCli([ws.romPath, "--retellings", fullPath, "--version", "1.0.0"]);
      expect(second.status, second.stderr).toBe(0);
      const report2 = parseSemanticCoverageJson(fs.readFileSync(outPath, "utf-8"));
      expect(report2.summary.complete).toBe(true);
      expect(report2.summary.share).toBe(1);
      expect(report2.history.map((entry) => entry.version)).toEqual(["0.1.0", "1.0.0"]);
      expect(report2.summary.growth.fromVersion).toBe("0.1.0");
      expect(report2.summary.growth.deltaShare).toBeGreaterThan(0);

      const third = runCli([ws.romPath, "--retellings", fullPath, "--version", "1.0.0"]);
      expect(third.status, third.stderr).toBe(0);
      expect(parseSemanticCoverageJson(fs.readFileSync(outPath, "utf-8")).history).toHaveLength(2);

      const reset = runCli([ws.romPath, "--retellings", fullPath, "--version", "1.0.0", "--reset-history"]);
      expect(reset.status, reset.stderr).toBe(0);
      const reportReset = parseSemanticCoverageJson(fs.readFileSync(outPath, "utf-8"));
      expect(reportReset.history).toHaveLength(1);
      expect(reportReset.summary.previousVersion).toBeNull();
      expect(reportReset.summary.complete).toBe(true);

      const escaped = runCli([ws.romPath, "--output", path.join(ws.root, "..", "escape.json")]);
      expect(escaped.status).toBe(1);
      expect(escaped.stderr).toContain("Semantic coverage failed");
      expect(fs.existsSync(path.join(ws.root, "..", "escape.json"))).toBe(false);

      const conflict = runCli([ws.romPath, "--reset-history", "--previous", outPath]);
      expect(conflict.status).toBe(1);
      expect(conflict.stderr).toContain("--reset-history cannot be combined with --previous");

      const badVersion = runCli([ws.romPath, "--version", "bad version"]);
      expect(badVersion.status).toBe(1);
    } finally {
      ws.cleanup();
    }
  });
});
