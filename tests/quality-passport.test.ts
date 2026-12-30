import { beforeAll, describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { spawnSync } from "child_process";
import {
  QUALITY_PASSPORT_SOURCE_VERSION,
  computeQualityPassportEntryHash,
  createEmptyQualityPassportArtifacts,
  parseQualityPassportReportJson,
  stringifyQualityPassportReport,
  validateQualityPassportReport,
  type QualityPassportArtifacts,
  type QualityPassportEntry,
  type QualityPassportReport,
} from "@ai-gen-reverser/contracts/quality-passport.js";
import {
  DEFAULT_QUALITY_PASSPORT_FRAMES,
  buildQualityPassportEntry,
  buildQualityPassportReport,
  classifyQualityErrorCause,
  decideQualityPassportRerun,
  normalizeQualityErrorText,
  qualityCauseAction,
  qualityPassportEvidenceFromCorpus,
  runQualityPassport,
  type QualityPassportRunOptions,
} from "@ai-gen-reverser/extractor/core/quality-passport.js";
import { collectQualityPassportArtifacts } from "@ai-gen-reverser/extractor/core/quality-passport-artifacts.js";
import { slugifyGameName } from "@ai-gen-reverser/extractor/core/game-identity.js";
import {
  buildSyntheticCorpusEntries,
  runCorpus,
  type CorpusEntryReport,
} from "@ai-gen-reverser/extractor/oracle/corpus.js";
import { makeTmpWorkspace } from "./helpers/fixture-rom.js";

const repoRoot = process.cwd();
const distEntry = path.join(repoRoot, "dist", "index.js");

function fullArtifacts(): QualityPassportArtifacts {
  return {
    core: {
      exactCore: true,
      linkedCore: true,
      wasm: true,
      romImage: true,
      coherent: true,
      functions: 12,
      error: null,
    },
    remake: { present: true, valid: true, scenes: 2, levels: 1, assets: 5, functions: 3, error: null },
    lifted: { present: true, valid: true, functions: 12, error: null },
    generatedRules: { present: true, valid: true, error: null },
    markup: { present: true, valid: true, error: null },
    semanticCoverage: { present: true, valid: true, complete: true, share: 1, error: null },
    equivalence: {
      present: true,
      valid: true,
      fullyEquivalent: true,
      framesMatched: 60,
      framesCompared: 60,
      ramMatched: 1,
      ramCompared: 1,
      audioMatched: 1,
      audioCompared: 1,
      error: null,
    },
  };
}

function noVerificationArtifacts(): QualityPassportArtifacts {
  const artifacts = fullArtifacts();
  artifacts.equivalence = createEmptyQualityPassportArtifacts().equivalence;
  return artifacts;
}

function entryFor(
  corpus: CorpusEntryReport,
  id: string,
  game: string | null,
  artifacts: QualityPassportArtifacts,
  extra: { pipelineError?: string | null; warnings?: string[] } = {},
): QualityPassportEntry {
  return buildQualityPassportEntry({
    id,
    ...(corpus.title !== undefined ? { title: corpus.title } : {}),
    kind: corpus.kind,
    game,
    rom: {
      size: corpus.rom.size,
      sha256: corpus.rom.sha256,
      ...(corpus.rom.path !== undefined ? { path: corpus.rom.path } : {}),
    },
    warnings: extra.warnings ?? corpus.warnings,
    evidence: qualityPassportEvidenceFromCorpus(corpus, artifacts),
    pipelineError: extra.pipelineError ?? null,
  });
}

const reportConfig = {
  frames: 30,
  region: "ntsc" as const,
  compareOracle: false,
  toolFingerprint: "test-tool",
  fingerprint: "a".repeat(64),
};

describe("quality-passport contract and engine", () => {
  let corpusById: Map<string, CorpusEntryReport>;

  beforeAll(async () => {
    const entries = buildSyntheticCorpusEntries({ frames: 30 });
    const report = await runCorpus({ entries, frames: 30, region: "ntsc" });
    corpusById = new Map(report.entries.map((entry) => [entry.id, entry]));
  });

  it("assigns A/B/C/D grades from corpus and extraction evidence with deterministic checks", () => {
    const gameplay = corpusById.get("synthetic-menu-gameplay")!;
    const menuOnly = corpusById.get("synthetic-menu-only")!;
    const fatal = corpusById.get("synthetic-fatal-stop")!;
    const bootOnly = corpusById.get("synthetic-boot-only")!;

    const a = entryFor(gameplay, "game-a", "game-a", fullArtifacts());
    expect(a.grade).toBe("A");
    expect(a.score).toBe(100);
    expect(a.causes).toEqual([]);
    expect(a.checks.every((check) => check.status === "pass")).toBe(true);
    expect(a.capabilities).toMatchObject({
      starts: true,
      menu: true,
      gameplay: true,
      exactCore: true,
      remakePack: true,
      semanticCoverage: true,
      verifiedExactCopy: true,
    });

    const noVerification = fullArtifacts();
    noVerification.equivalence = createEmptyQualityPassportArtifacts().equivalence;
    const b1 = entryFor(gameplay, "game-b1", "game-b1", noVerification);
    expect(b1.grade).toBe("B");
    expect(b1.score).toBe(75);
    expect(b1.causes.map((cause) => cause.id)).toEqual(["oracle.unverified"]);
    expect(b1.checks.find((check) => check.id === "verification.exact-copy")?.status).toBe("skip");

    const incompleteSemantic = fullArtifacts();
    incompleteSemantic.semanticCoverage = {
      present: true,
      valid: true,
      complete: false,
      share: 0.5,
      error: null,
    };
    const b2 = entryFor(gameplay, "game-b2", "game-b2", incompleteSemantic);
    expect(b2.grade).toBe("B");
    expect(b2.causes.map((cause) => cause.id)).toEqual(["semantic.coverage-incomplete"]);

    const noRemake = fullArtifacts();
    noRemake.remake = createEmptyQualityPassportArtifacts().remake;
    const c1 = entryFor(gameplay, "game-c1", "game-c1", noRemake);
    expect(c1.grade).toBe("C");
    expect(c1.causes.map((cause) => cause.id)).toEqual(["remake.missing"]);

    const c2 = entryFor(menuOnly, "game-c2", "game-c2", fullArtifacts());
    expect(c2.grade).toBe("C");
    expect(c2.causes.map((cause) => cause.id)).toEqual(["corpus.no-gameplay"]);

    const d1 = entryFor(fatal, "game-d1", "game-d1", fullArtifacts());
    expect(d1.grade).toBe("D");
    expect(d1.score).toBe(0);
    expect(d1.causes.map((cause) => cause.id)).toEqual(["corpus.fatal-stop.stop"]);

    const d2 = entryFor(bootOnly, "game-d2", "game-d2", fullArtifacts());
    expect(d2.grade).toBe("D");
    expect(d2.causes.map((cause) => cause.id)).toEqual(["corpus.no-display"]);

    // Оракул ИЛИ equivalence: расхождение эмулятора с оракулом снимается валидным equivalence точного ядра.
    const divergentOracle: CorpusEntryReport = {
      ...gameplay,
      id: "game-oracle-divergent",
      oracle: {
        engine: "gpgx",
        id: "genesis_plus_gx",
        libraryVersion: "0.15.3",
        framesRequested: 30,
        framesCompared: 30,
        framesMatched: 29,
        firstDivergenceFrame: 5,
        ramSnapshots: 1,
        ramFirstDivergentFrame: 0,
        ramDifferingBytes: 4,
        audioEqual: false,
        audioFirstDivergingFrame: 0,
        pcmRmsOracle: 0.1,
        pcmRmsEmulator: 0.1,
        pcmMaxAbsDelta: 0.01,
        pcmBestLagSamples: 0,
        cacheHit: false,
        cacheWritten: false,
        cacheKey: "0".repeat(64),
      },
    };
    const equivalenceWins = entryFor(divergentOracle, "game-eq", "game-eq", fullArtifacts());
    expect(equivalenceWins.grade).toBe("A");
    expect(equivalenceWins.causes).toEqual([]);
    const oracleOnly = fullArtifacts();
    oracleOnly.equivalence = createEmptyQualityPassportArtifacts().equivalence;
    const oracleWinsEntry = entryFor(
      {
        ...gameplay,
        id: "game-oracle-ok",
        oracle: {
          ...divergentOracle.oracle!,
          framesMatched: 30,
          ramDifferingBytes: 0,
          audioEqual: true,
          firstDivergenceFrame: null,
          ramFirstDivergentFrame: null,
          audioFirstDivergingFrame: null,
        },
      },
      "game-oracle-ok",
      "game-oracle-ok",
      oracleOnly,
    );
    expect(oracleWinsEntry.grade).toBe("A");
    expect(oracleWinsEntry.causes).toEqual([]);

    // Корректность contentHash и round-trip сериализации.
    const { contentHash, ...entryWithoutHash } = a;
    expect(contentHash).toBe(computeQualityPassportEntryHash(entryWithoutHash));
    const report = buildQualityPassportReport({
      entries: [a],
      ...reportConfig,
      reason: "initial",
      previousReport: null,
    });
    const roundTrip = parseQualityPassportReportJson(stringifyQualityPassportReport(report));
    expect(roundTrip).toEqual(report);
    expect(roundTrip.entries[0]!.grade).toBe("A");
  });

  it("clusters one cause across many games and orders the improvement queue by impact", () => {
    const gameplay = corpusById.get("synthetic-menu-gameplay")!;
    const fatal = corpusById.get("synthetic-fatal-stop")!;
    const noVerification = fullArtifacts();
    noVerification.equivalence = createEmptyQualityPassportArtifacts().equivalence;

    const entries = [
      entryFor(fatal, "fatal-a", "fatal-a", fullArtifacts()),
      entryFor(fatal, "fatal-b", "fatal-b", fullArtifacts()),
      entryFor(gameplay, "game-b", "game-b", noVerification),
    ];
    const report = buildQualityPassportReport({
      entries,
      ...reportConfig,
      reason: "initial",
      previousReport: null,
    });
    expect(report.summary.byGrade).toEqual({ A: 0, B: 1, C: 0, D: 2 });
    const fatalCluster = report.clusters.find((cluster) => cluster.id === "corpus.fatal-stop.stop")!;
    expect(fatalCluster.entryCount).toBe(2);
    expect(fatalCluster.entries).toEqual(["fatal-a", "fatal-b"]);
    expect(fatalCluster.grades).toEqual({ A: 0, B: 0, C: 0, D: 2 });
    const unverifiedCluster = report.clusters.find((cluster) => cluster.id === "oracle.unverified")!;
    expect(unverifiedCluster.entryCount).toBe(1);

    // Одна причина — две игры: она выше в очереди, чем причина с одной игрой.
    expect(report.queue[0]!.causeId).toBe("corpus.fatal-stop.stop");
    expect(report.queue[0]!.affectedEntries).toEqual(["fatal-a", "fatal-b"]);
    expect(report.queue[0]!.improvingEntries).toBe(2);
    expect(report.queue[0]!.potentialBestGrade).toBe("A");
    expect(report.queue[0]!.expectedChanges).toEqual([
      { entryId: "fatal-a", game: "fatal-a", from: "D", to: "A" },
      { entryId: "fatal-b", game: "fatal-b", from: "D", to: "A" },
    ]);
    const unverifiedQueue = report.queue.find((item) => item.causeId === "oracle.unverified")!;
    expect(unverifiedQueue.improvingEntries).toBe(1);
    expect(unverifiedQueue.expectedChanges).toEqual([
      { entryId: "game-b", game: "game-b", from: "B", to: "A" },
    ]);
    expect(report.queue.map((item) => item.rank)).toEqual(report.queue.map((_, index) => index + 1));
    expect(report.queue[0]!.action).toBe(qualityCauseAction("corpus.fatal-stop.stop", "corpus"));
  });

  it("keeps pipeline errors in clusters without letting them gate a passing passport", () => {
    const gameplay = corpusById.get("synthetic-menu-gameplay")!;
    const entryA = entryFor(gameplay, "game-a", "game-a", fullArtifacts(), {
      pipelineError: "radare2 is not installed",
    });
    const entryB = entryFor(gameplay, "game-b", "game-b", fullArtifacts(), {
      pipelineError: "spawn r2 ENOENT: radare2 not found",
    });
    expect(entryA.grade).toBe("A");
    expect(entryA.causes.map((cause) => cause.id)).toEqual(["tool.r2-missing"]);
    expect(entryB.causes.map((cause) => cause.id)).toEqual(["tool.r2-missing"]);

    const report = buildQualityPassportReport({
      entries: [entryA, entryB],
      ...reportConfig,
      reason: "initial",
      previousReport: null,
    });
    const cluster = report.clusters.find((item) => item.id === "tool.r2-missing")!;
    expect(cluster.entryCount).toBe(2);
    expect(cluster.entries).toEqual(["game-a", "game-b"]);
    const queue = report.queue.find((item) => item.causeId === "tool.r2-missing")!;
    expect(queue.improvingEntries).toBe(0);
    expect(queue.affectedEntries).toEqual(["game-a", "game-b"]);
  });

  it("truncates long corpus failure details and pipeline errors to contract limits instead of failing validation", () => {
    const fatal = corpusById.get("synthetic-fatal-stop")!;
    const longCorpus: CorpusEntryReport = {
      ...fatal,
      id: "long-error",
      failure: { category: "fatal-stop", detail: `illegal ${"x".repeat(900)}` },
    };
    const entry = buildQualityPassportEntry({
      id: "long-error",
      kind: "local",
      game: "long-game",
      rom: fatal.rom,
      warnings: [`warning ${"w".repeat(1200)}`],
      evidence: qualityPassportEvidenceFromCorpus(longCorpus, fullArtifacts()),
      pipelineError: `pipeline failed ${"y".repeat(1000)}`,
    });
    expect(entry.grade).toBe("D");
    expect(entry.evidence.corpus.failure!.detail.length).toBeLessThanOrEqual(1024);
    for (const check of entry.checks) {
      if (check.detail !== undefined) expect(check.detail.length).toBeLessThanOrEqual(512);
    }
    for (const gap of entry.gaps) expect(gap.length).toBeLessThanOrEqual(1024);
    for (const warning of entry.warnings) expect(warning.length).toBeLessThanOrEqual(1024);
    const report = buildQualityPassportReport({
      entries: [entry],
      ...reportConfig,
      reason: "initial",
      previousReport: null,
    });
    expect(report.entries[0]!.grade).toBe("D");
    expect(() => validateQualityPassportReport(report)).not.toThrow();
    expect(slugifyGameName("A-very-long-game-name-".repeat(12)).length).toBeLessThanOrEqual(128);
  });

  it("normalizes raw errors to stable cause ids independent of paths, addresses and numbers", () => {
    const a = classifyQualityErrorCause("other", "Error at C:\\work\\workspace\\roms\\a.gen: bad 0x1234 at line 42");
    const b = classifyQualityErrorCause("other", "Error at /tmp/other/b.gen: bad 0xabcd at line 7");
    expect(a.id).toBe(b.id);
    expect(a.id).toMatch(/^other\.[a-z0-9-]+\.[0-9a-f]{8}$/);
    const normalizedWin = normalizeQualityErrorText("Failed 0x12 at C:\\x\\y.gen line 99");
    const normalizedUnix = normalizeQualityErrorText("Failed 0x99 at /z/w.gen line 1");
    expect(normalizedWin).toBe(normalizedUnix);
    expect(normalizedWin).not.toContain("C:");
    expect(normalizedWin).toContain("<path>");
    expect(classifyQualityErrorCause("io", "ROM file is empty").id).toBe("io.empty-rom");
    expect(classifyQualityErrorCause("emulator", "Permission denied").id).toBe("io.permission-denied");

    // Windows-пути с пробелами/прямым слэшем, file://, UNC и Unix-пути с пробелами не утекают.
    const pathCases = [
      "failed opening C:\\Users\\John Doe\\secret.rom at /tmp while reading",
      "failed C:/Users/John Doe/secret.rom: no such file",
      "failed file:///C:/Users/John Doe/secret.rom open",
      "failed \\\\server\\share\\secret.rom reading",
      "failed /home/john doe/secret.rom while reading",
      "failed C:\\Program Files (x86)\\Secret\\rom.gen error",
      "failed opening C:\\Users\\John Doe\\My for review\\secret.rom while reading",
      "failed opening C:\\Users\\John Doe\\In Progress\\secret.rom failed",
    ];
    for (const raw of pathCases) {
      const cause = classifyQualityErrorCause("other", raw);
      for (const forbidden of ["John Doe", "john doe", "secret.rom", "secret", "/tmp", "server", "share", "home", "x86"]) {
        expect(cause.detail.toLowerCase(), `${raw} -> detail`).not.toContain(forbidden.toLowerCase());
        expect(cause.title.toLowerCase(), `${raw} -> title`).not.toContain(forbidden.toLowerCase());
        expect(cause.id, `${raw} -> id`).not.toContain(forbidden.toLowerCase());
      }
      expect(normalizeQualityErrorText(raw)).not.toContain("secret");
    }
    expect(normalizeQualityErrorText("C:\\Users\\John Doe\\a.gen /tmp/x")).not.toContain("doe");
  });

  it("rejects oversized/overcomplex reports quickly with bounded validation issues (DoS preflight)", () => {
    const giant = { entries: Array.from({ length: 100_000 }, () => 0) };
    const started = Date.now();
    let caught: unknown;
    try {
      validateQualityPassportReport(giant);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    const issues = (caught as { issues?: string[] }).issues ?? [];
    expect(issues.length).toBeLessThanOrEqual(2);
    expect((caught as Error).message.length).toBeLessThan(2000);
    expect((caught as Error).message).toMatch(/entries|array|at most|exceeds/);
    expect(Date.now() - started).toBeLessThan(2000);

    const startedJson = Date.now();
    expect(() =>
      parseQualityPassportReportJson(JSON.stringify({ schemaVersion: 1, entries: Array(50_000).fill(0) })),
    ).toThrow(/entries|array|at most|exceeds/);
    expect(Date.now() - startedJson).toBeLessThan(2000);

    // Слишком много ключей capabilities/metrics отклоняется до zod.
    const gameplay = corpusById.get("synthetic-menu-gameplay")!;
    const report = buildQualityPassportReport({
      entries: [entryFor(gameplay, "game-a", "game-a", fullArtifacts())],
      ...reportConfig,
      reason: "initial",
      previousReport: null,
    });
    const fat = JSON.parse(JSON.stringify(report)) as Record<string, any>;
    fat.entries[0].capabilities = Object.fromEntries(
      Array.from({ length: 1000 }, (_, index) => [`cap${index}`, true]),
    );
    expect(() => validateQualityPassportReport(fat)).toThrow(/capabilities: must have at most/);

    // Много кластеров с невалидными элементами под общим лимитом узлов: отказ до zod, быстро.
    const clustered = {
      clusters: Array.from({ length: 390 }, () => ({ entries: Array.from({ length: 5000 }, () => 0) })),
    };
    const startedClusters = Date.now();
    let clusterError: unknown;
    try {
      validateQualityPassportReport(clustered);
    } catch (error) {
      clusterError = error;
    }
    expect(clusterError).toBeInstanceOf(Error);
    expect((clusterError as Error).message).toMatch(/expected string|total entries links/);
    expect((clusterError as Error).message.length).toBeLessThan(2000);
    expect(Date.now() - startedClusters).toBeLessThan(1500);

    // Гигантская строка в enum-поле не раздувает message/ issues (formatZodIssues режет длину).
    const hugeEnum = JSON.parse(JSON.stringify(report)) as Record<string, any>;
    hugeEnum.entries[0].grade = "A".repeat(50_000);
    let enumError: unknown;
    try {
      validateQualityPassportReport(hugeEnum);
    } catch (error) {
      enumError = error;
    }
    expect(enumError).toBeInstanceOf(Error);
    expect((enumError as Error).message.length).toBeLessThan(15_000);
    const enumIssues = (enumError as { issues?: string[] }).issues ?? [];
    expect(enumIssues.every((issue) => issue.length <= 520)).toBe(true);
  });

  it("rejects tampered content hashes, summaries, clusters, queue ranks and history", () => {
    const gameplay = corpusById.get("synthetic-menu-gameplay")!;
    const fatal = corpusById.get("synthetic-fatal-stop")!;
    const valid = buildQualityPassportReport({
      entries: [
        entryFor(gameplay, "game-a", "game-a", fullArtifacts()),
        entryFor(fatal, "game-b", "game-b", fullArtifacts()),
      ],
      ...reportConfig,
      reason: "initial",
      previousReport: null,
    });
    const clone = (): Record<string, any> => JSON.parse(JSON.stringify(valid)) as Record<string, any>;

    const badHash = clone();
    badHash.entries[0].score = 99;
    expect(() => validateQualityPassportReport(badHash)).toThrow(/contentHash/);

    const badSummary = clone();
    badSummary.summary.byGrade.A = 9;
    expect(() => validateQualityPassportReport(badSummary)).toThrow(/summary/);

    const badCluster = clone();
    badCluster.clusters[0].entryCount += 1;
    expect(() => validateQualityPassportReport(badCluster)).toThrow(/entryCount/);

    const badQueue = clone();
    badQueue.queue[0].rank = 2;
    expect(() => validateQualityPassportReport(badQueue)).toThrow(/rank/);

    const badQueueCoverage = clone();
    badQueueCoverage.queue = [];
    badQueueCoverage.summary.queueItems = 0;
    expect(() => validateQualityPassportReport(badQueueCoverage)).toThrow(/every open cause cluster/);

    const badHistory = clone();
    badHistory.rerun.history[0].openCauses = [];
    expect(() => validateQualityPassportReport(badHistory)).toThrow(/openCauses/);

    const badHistoryEntries = clone();
    badHistoryEntries.rerun.history[0].entries[0].grade = "D";
    expect(() => validateQualityPassportReport(badHistoryEntries)).toThrow(/history/);

    // Валидатор проверяет score по грейду даже при пересчитанном contentHash.
    const multi = buildQualityPassportReport({
      entries: [
        entryFor(fatal, "fatal-a", "fatal-a", fullArtifacts()),
        entryFor(fatal, "fatal-b", "fatal-b", fullArtifacts()),
        entryFor(gameplay, "game-b", "game-b", noVerificationArtifacts()),
      ],
      ...reportConfig,
      reason: "initial",
      previousReport: null,
    });
    const multiClone = (): Record<string, any> => JSON.parse(JSON.stringify(multi)) as Record<string, any>;

    const badScore = multiClone();
    badScore.entries[2].score = 1;
    const { contentHash: _oldHash, ...withoutHash } = badScore.entries[2] as Record<string, any>;
    badScore.entries[2].contentHash = computeQualityPassportEntryHash(withoutHash as never);
    expect(() => validateQualityPassportReport(badScore)).toThrow(/score must equal/);

    const badPotential = multiClone();
    badPotential.queue[0].potentialBestGrade = "C";
    expect(() => validateQualityPassportReport(badPotential)).toThrow(/potentialBestGrade/);

    const badOrder = multiClone();
    badOrder.queue = [badOrder.queue[1], badOrder.queue[0]];
    badOrder.queue.forEach((item: Record<string, any>, index: number) => {
      item.rank = index + 1;
    });
    expect(() => validateQualityPassportReport(badOrder)).toThrow(/queue must be sorted/);

    const badDetail = multiClone();
    badDetail.clusters[0].detail = "tampered detail";
    expect(() => validateQualityPassportReport(badDetail)).toThrow(/detail/);

    const badChange = multiClone();
    badChange.queue[0].expectedChanges[0].to = "D";
    expect(() => validateQualityPassportReport(badChange)).toThrow(/potential grade must be better/);
  });

  it("reruns only on fingerprint/improvement changes and records history, gains and resolved causes", async () => {
    const gameplay = corpusById.get("synthetic-menu-gameplay")!;
    const makeCorpusReport = (entries: Array<{ id: string }>): any => ({
      schemaVersion: 1,
      format: "rom-corpus",
      source: { tool: "ai-gen-reverser", version: "0.1.0" },
      config: {
        defaultFrames: 30,
        region: "ntsc",
        oracleComparison: false,
        thresholds: { stableFrames: 4, dynamicFrames: 4, inputResponseFrames: 3 },
        artifactsDirectory: null,
      },
      summary: {
        total: entries.length,
        byKind: { synthetic: 0, homebrew: 0, local: entries.length },
        started: entries.length,
        menu: entries.length,
        gameplay: entries.length,
        failed: 0,
        oracleCompared: 0,
        oracleFramesMatched: 0,
        oracleAudioEqual: 0,
      },
      entries: entries.map((entry) => ({ ...gameplay, id: entry.id, kind: "local" as const })),
      warnings: [],
    });

    let artifactsMode: "unverified" | "verified" = "unverified";
    let lastCorpusEntries: Array<{ id: string; input?: unknown }> = [];
    const deps = {
      runCorpus: (async (options: { entries: Array<{ id: string; input?: unknown }> }) => {
        lastCorpusEntries = options.entries;
        return makeCorpusReport(options.entries);
      }) as unknown as typeof runCorpus,
      collectArtifacts: () => {
        const artifacts = fullArtifacts();
        if (artifactsMode === "unverified") {
          artifacts.equivalence = createEmptyQualityPassportArtifacts().equivalence;
        }
        return artifacts;
      },
    };
    const baseOptions: QualityPassportRunOptions = {
      entries: [{ id: "rom-a", title: "Game A", kind: "local", rom: new Uint8Array([1, 2, 3]), game: "game-a" }],
      frames: 30,
      region: "ntsc",
    };
    expect(decideQualityPassportRerun(null, { fingerprint: "f".repeat(64) })).toEqual({
      rerun: true,
      reason: "initial",
    });

    const first = await runQualityPassport(baseOptions, deps);
    expect(first.rerun).toBe(true);
    expect(first.reason).toBe("initial");
    expect(first.report.entries[0]!.grade).toBe("B");
    expect(first.report.rerun.history).toHaveLength(1);
    expect(first.report.rerun.changes).toBeNull();
    expect(first.report.rerun.history[0]!.summary).toEqual({
      total: 1,
      byGrade: { A: 0, B: 1, C: 0, D: 0 },
      openCauses: 1,
    });

    const cached = await runQualityPassport({ ...baseOptions, previousReport: first.report }, deps);
    expect(cached.rerun).toBe(false);
    expect(cached.reason).toBe("cache");
    expect(cached.report).toBe(first.report);

    // Явный сценарий ввода из конфига игры входит в digest и передаётся в corpus.
    const corpusInput = { schemaVersion: 1, events: [{ frame: 10, buttons: ["start"] }] };
    const withInput = await runQualityPassport(
      {
        ...baseOptions,
        entries: [{ ...baseOptions.entries[0]!, input: corpusInput }],
        previousReport: first.report,
      },
      deps,
    );
    expect(withInput.rerun).toBe(true);
    expect(withInput.reason).toBe("fingerprint-changed");
    expect(lastCorpusEntries[0]!.input).toEqual(corpusInput);

    // Тот же вход — кэш без перепрогона.
    const sameInput = await runQualityPassport(
      {
        ...baseOptions,
        entries: [{ ...baseOptions.entries[0]!, input: corpusInput }],
        previousReport: withInput.report,
      },
      deps,
    );
    expect(sameInput.rerun).toBe(false);
    expect(sameInput.reason).toBe("cache");

    // Граница окна: frame = frames-1 применяется, frame = frames отбрасывается.
    const lastFrameInput = { schemaVersion: 1, events: [{ frame: 29, buttons: ["start"] }] };
    const boundaryKept = await runQualityPassport(
      {
        ...baseOptions,
        entries: [{ ...baseOptions.entries[0]!, input: lastFrameInput }],
        previousReport: sameInput.report,
      },
      deps,
    );
    expect(boundaryKept.rerun).toBe(true);
    expect(lastCorpusEntries[0]!.input).toEqual(lastFrameInput);

    const lateInput = { schemaVersion: 1, events: [{ frame: 30, buttons: ["start"] }] };
    const boundaryDropped = await runQualityPassport(
      {
        ...baseOptions,
        entries: [{ ...baseOptions.entries[0]!, input: lateInput }],
        previousReport: boundaryKept.report,
      },
      deps,
    );
    expect(boundaryDropped.rerun).toBe(true);
    expect(lastCorpusEntries[0]!.input).toEqual({ schemaVersion: 1, events: [] });
    // Эффективный вход (после обрезки) определяет digest: разные события вне окна
    // дают одинаковый fingerprint и кэш.
    const lateInputOther = { schemaVersion: 1, events: [{ frame: 50, buttons: ["start"] }] };
    const lateCached = await runQualityPassport(
      {
        ...baseOptions,
        entries: [{ ...baseOptions.entries[0]!, input: lateInputOther }],
        previousReport: boundaryDropped.report,
      },
      deps,
    );
    expect(lateCached.rerun).toBe(false);
    expect(lateCached.reason).toBe("cache");
    await expect(
      runQualityPassport(
        {
          ...baseOptions,
          entries: [
            {
              ...baseOptions.entries[0]!,
              input: { schemaVersion: 1, events: [{ frame: 10, buttons: ["not-a-button"] }] },
            },
          ],
          previousReport: boundaryDropped.report,
        },
        deps,
      ),
    ).rejects.toThrow(/corpus\.input/);
    await expect(
      runQualityPassport(
        {
          ...baseOptions,
          entries: [
            {
              ...baseOptions.entries[0]!,
              input: {
                schemaVersion: 1,
                events: Array.from({ length: 4097 }, (_, frame) => ({ frame, buttons: [] })),
              },
            },
          ],
          previousReport: boundaryDropped.report,
        },
        deps,
      ),
    ).rejects.toThrow(/exceeds 4096 events/);

    // Изменение состава/содержимого корпуса без флагов инвалидирует кэш.
    const secondEntry = { id: "rom-b", title: "Game B", kind: "local" as const, rom: new Uint8Array([4, 5]), game: "game-b" };
    const added = await runQualityPassport(
      { ...baseOptions, entries: [...baseOptions.entries, secondEntry], previousReport: first.report },
      deps,
    );
    expect(added.rerun).toBe(true);
    expect(added.reason).toBe("fingerprint-changed");
    expect(added.report.summary.total).toBe(2);
    expect(added.report.rerun.changes).toMatchObject({
      fromRun: 1,
      addedEntries: ["rom-b"],
      removedEntries: [],
      byGradeDelta: { A: 0, B: 1, C: 0, D: 0 },
    });
    const changedBytes = await runQualityPassport(
      {
        ...baseOptions,
        entries: [{ ...baseOptions.entries[0]!, rom: new Uint8Array([9, 9, 9]) }],
        previousReport: first.report,
      },
      deps,
    );
    expect(changedBytes.rerun).toBe(true);
    expect(changedBytes.reason).toBe("fingerprint-changed");
    const removed = await runQualityPassport(
      { ...baseOptions, entries: [secondEntry], previousReport: added.report },
      deps,
    );
    expect(removed.rerun).toBe(true);
    expect(removed.report.summary.total).toBe(1);
    expect(removed.report.rerun.changes).toMatchObject({
      addedEntries: [],
      removedEntries: ["rom-a"],
    });

    // Битый previousReport отклоняется до обращения к его полям.
    await expect(
      runQualityPassport({ ...baseOptions, previousReport: { broken: true } as unknown as QualityPassportReport }, deps),
    ).rejects.toThrow(/previousReport is invalid/);

    artifactsMode = "verified";
    const improved = await runQualityPassport(
      {
        ...baseOptions,
        toolFingerprint: "tool-v2",
        improvement: "verified exact core against the oracle",
        previousReport: first.report,
      },
      deps,
    );
    expect(improved.rerun).toBe(true);
    expect(improved.reason).toBe("fingerprint-changed");
    expect(improved.report.entries[0]!.grade).toBe("A");
    expect(improved.report.rerun.history).toHaveLength(2);
    expect(improved.report.rerun.changes).toMatchObject({
      fromRun: 1,
      gradeImproved: [{ entryId: "rom-a", game: "game-a", from: "B", to: "A" }],
      gradeRegressed: [],
      addedEntries: [],
      removedEntries: [],
      resolvedCauses: ["oracle.unverified"],
      newCauses: [],
      stillOpenCauses: [],
      byGradeDelta: { A: 1, B: -1, C: 0, D: 0 },
    });

    const repeated = await runQualityPassport(
      {
        ...baseOptions,
        toolFingerprint: "tool-v2",
        improvement: "verified exact core against the oracle",
        previousReport: improved.report,
      },
      deps,
    );
    expect(repeated.rerun).toBe(false);
    expect(repeated.reason).toBe("cache");

    const improvementOnly = await runQualityPassport(
      {
        ...baseOptions,
        toolFingerprint: "tool-v2",
        improvement: "another improvement label",
        previousReport: improved.report,
      },
      deps,
    );
    expect(improvementOnly.rerun).toBe(true);
    expect(improvementOnly.reason).toBe("improvement");
    expect(improvementOnly.report.rerun.history).toHaveLength(3);
    expect(improvementOnly.report.rerun.changes).toMatchObject({
      fromRun: 2,
      gradeImproved: [],
      gradeRegressed: [],
      resolvedCauses: [],
      newCauses: [],
      stillOpenCauses: [],
      byGradeDelta: { A: 0, B: 0, C: 0, D: 0 },
    });

    const forced = await runQualityPassport(
      { ...baseOptions, toolFingerprint: "tool-v2", forceRerun: true, previousReport: improvementOnly.report },
      deps,
    );
    expect(forced.rerun).toBe(true);
    expect(forced.reason).toBe("force-rerun");
    expect(forced.report.rerun.history).toHaveLength(4);
  });

  it("defaults quality-passport corpus runs to 240 frames so real titles reach the menu", async () => {
    let seenFrames: number | undefined;
    const report = await runQualityPassport(
      { entries: [{ id: "rom-a", kind: "local", rom: new Uint8Array([1, 2, 3]), game: "game-a" }] },
      {
        runCorpus: (async (options: { frames: number }) => {
          seenFrames = options.frames;
          return {
            schemaVersion: 1,
            format: "rom-corpus",
            source: { tool: "ai-gen-reverser", version: "0.1.0" },
            config: {
              defaultFrames: options.frames,
              region: "ntsc",
              oracleComparison: false,
              thresholds: { stableFrames: 4, dynamicFrames: 4, inputResponseFrames: 3 },
              artifactsDirectory: null,
            },
            summary: {
              total: 1,
              byKind: { synthetic: 0, homebrew: 0, local: 1 },
              started: 1,
              menu: 1,
              gameplay: 1,
              failed: 0,
              oracleCompared: 0,
              oracleFramesMatched: 0,
              oracleAudioEqual: 0,
            },
            entries: [{ ...corpusById.get("synthetic-menu-gameplay")!, id: "rom-a" }],
            warnings: [],
          };
        }) as unknown as typeof runCorpus,
        collectArtifacts: () => fullArtifacts(),
      },
    );
    expect(seenFrames).toBe(DEFAULT_QUALITY_PASSPORT_FRAMES);
    expect(DEFAULT_QUALITY_PASSPORT_FRAMES).toBe(240);
    expect(report.report.config.frames).toBe(240);
  });
});

describe("quality-passport artifact collector", () => {
  it("returns empty artifacts for missing/invalid game dirs and safely rejects invalid JSON or symlinks", async () => {
    const ws = makeTmpWorkspace();
    try {
      expect((await collectQualityPassportArtifacts({ workspaceRoot: ws.root, game: "missing-game" })).core.exactCore).toBe(false);
      await expect(collectQualityPassportArtifacts({ workspaceRoot: ws.root, game: "../escape" })).rejects.toThrow(/slug/);

      const gameDir = path.join(ws.root, "extracted", "game-a");
      fs.mkdirSync(path.join(gameDir, "remake"), { recursive: true });
      fs.mkdirSync(path.join(gameDir, "core"), { recursive: true });
      fs.writeFileSync(path.join(gameDir, "remake", "pack.json"), "{not json");
      fs.writeFileSync(path.join(gameDir, "core", "exact-core.json"), "{}");
      const artifacts = await collectQualityPassportArtifacts({ workspaceRoot: ws.root, game: "game-a", romSha256: "a".repeat(64) });
      expect(artifacts.remake.present).toBe(true);
      expect(artifacts.remake.valid).toBe(false);
      expect(artifacts.remake.error).toMatch(/JSON|json/i);

      // Гигантский массив в артефакте отклоняется дешёвой предпроверкой до zod-парсера.
      fs.writeFileSync(
        path.join(gameDir, "remake", "pack.json"),
        JSON.stringify({ blob: Array.from({ length: 30_000 }, () => 0) }),
      );
      const huge = await collectQualityPassportArtifacts({ workspaceRoot: ws.root, game: "game-a" });
      expect(huge.remake.present).toBe(true);
      expect(huge.remake.valid).toBe(false);
      expect(huge.remake.error).toMatch(/array exceeds|artifact JSON/);

      // Глубокая вложенность при валидном размере отклоняется до zod-парсеров.
      let deep: unknown = 0;
      for (let depth = 0; depth < 50; depth++) deep = [deep];
      fs.writeFileSync(path.join(gameDir, "remake", "pack.json"), JSON.stringify(deep));
      const deepResult = await collectQualityPassportArtifacts({ workspaceRoot: ws.root, game: "game-a" });
      expect(deepResult.remake.present).toBe(true);
      expect(deepResult.remake.valid).toBe(false);
      expect(deepResult.remake.error).toMatch(/nesting exceeds 48/);

      // Валидный по размеру реальный lifted-program.json бывает 20–40 МиБ: лимит 64 МиБ
      // не отбрасывает такой JSON как «слишком большой» (ошибка уже не про размер).
      fs.writeFileSync(
        path.join(gameDir, "remake", "pack.json"),
        `${JSON.stringify({ schemaVersion: 1 })}${" ".repeat(17 * 1024 * 1024)}`,
      );
      const large = await collectQualityPassportArtifacts({ workspaceRoot: ws.root, game: "game-a" });
      expect(large.remake.present).toBe(true);
      expect(large.remake.valid).toBe(false);
      expect(large.remake.error).not.toMatch(/exceeds \d+ bytes/);

      // Сверх лимита файл отклоняется по размеру до чтения (разреженный файл дешёв).
      fs.writeFileSync(path.join(gameDir, "remake", "pack.json"), "{}");
      fs.truncateSync(path.join(gameDir, "remake", "pack.json"), 64 * 1024 * 1024 + 1);
      const tooLarge = await collectQualityPassportArtifacts({ workspaceRoot: ws.root, game: "game-a" });
      expect(tooLarge.remake.present).toBe(true);
      expect(tooLarge.remake.valid).toBe(false);
      expect(tooLarge.remake.error).toMatch(/exceeds 67108864 bytes/);
      fs.writeFileSync(path.join(gameDir, "remake", "pack.json"), "{not json");

      // Каталог вместо файла/пустой файл не читаются как JSON.
      fs.rmSync(path.join(gameDir, "gameplay"), { recursive: true, force: true });
      fs.mkdirSync(path.join(gameDir, "gameplay", "generated-rules.json"), { recursive: true });
      const dirArtifact = await collectQualityPassportArtifacts({ workspaceRoot: ws.root, game: "game-a" });
      expect(dirArtifact.generatedRules.present).toBe(true);
      expect(dirArtifact.generatedRules.valid).toBe(false);
      expect(dirArtifact.generatedRules.error).toMatch(/not a regular file/);
      fs.rmSync(path.join(gameDir, "gameplay"), { recursive: true, force: true });
      expect(artifacts.core.exactCore).toBe(false);
      expect(artifacts.core.error).not.toBeNull();
      expect(artifacts.core.error).not.toContain(ws.root);
      expect(artifacts.semanticCoverage.present).toBe(false);
      expect(artifacts.equivalence.present).toBe(false);

      // Symlink outside extracted/<game> не читается.
      const outsideDir = path.join(ws.root, "outside");
      fs.mkdirSync(outsideDir, { recursive: true });
      fs.writeFileSync(path.join(outsideDir, "pack.json"), JSON.stringify({ ok: true }));
      fs.rmSync(path.join(gameDir, "remake", "pack.json"));
      try {
        fs.symlinkSync(path.join(outsideDir, "pack.json"), path.join(gameDir, "remake", "pack.json"), "file");
      } catch {
        return; // Windows без прав на symlink
      }
      const symlinked = await collectQualityPassportArtifacts({ workspaceRoot: ws.root, game: "game-a" });
      expect(symlinked.remake.present).toBe(true);
      expect(symlinked.remake.valid).toBe(false);
      expect(symlinked.remake.error).toMatch(/symlink/i);
    } finally {
      ws.cleanup();
    }
  });
});

describe("CLI quality-passport", () => {
  function makeCorpusWorkspace() {
    const ws = makeTmpWorkspace();
    fs.rmSync(path.join(ws.root, "roms", "test.gen"), { force: true });
    const synthetic = buildSyntheticCorpusEntries({ frames: 30 });
    const byId = new Map(synthetic.map((entry) => [entry.id, entry]));
    return { ws, byId };
  }

  function writeRom(ws: ReturnType<typeof makeTmpWorkspace>, name: string, bytes: Uint8Array): void {
    fs.writeFileSync(path.join(ws.root, "roms", name), Buffer.from(bytes));
  }

  function runCli(ws: ReturnType<typeof makeTmpWorkspace>, args: string[]) {
    return spawnSync(process.execPath, [distEntry, "quality-passport", ...args], {
      cwd: repoRoot,
      env: { ...process.env, WORKSPACE_PATH: ws.root, OPENAI_API_KEY: "" },
      encoding: "utf-8",
      timeout: 120000,
    });
  }

  it(
    "writes passports, clusters causes, caches identical reruns, and records improvement rerun history",
    () => {
      const { ws, byId } = makeCorpusWorkspace();
      try {
        const bootOnly = byId.get("synthetic-boot-only")!.rom!;
        writeRom(ws, "boot-a.gen", bootOnly);
        writeRom(ws, "boot-b.gen", bootOnly);

        const first = runCli(ws, ["--frames", "8"]);
        expect(first.status, first.stderr).toBe(0);
        expect(first.stdout).toContain("A 0, B 0, C 0, D 2");
        const reportPath = path.join(ws.root, "extracted", "corpus", "passport.json");
        const firstReport = parseQualityPassportReportJson(fs.readFileSync(reportPath, "utf-8"));
        expect(firstReport.summary.total).toBe(2);
        expect(firstReport.summary.byGrade).toEqual({ A: 0, B: 0, C: 0, D: 2 });
        expect(firstReport.rerun.reason).toBe("initial");
        expect(firstReport.rerun.history).toHaveLength(1);
        expect(firstReport.rerun.changes).toBeNull();
        const noDisplay = firstReport.clusters.find((cluster) => cluster.id === "corpus.no-display")!;
        expect(noDisplay.entryCount).toBe(2);
        expect(noDisplay.entries).toEqual(["roms-boot-a.gen", "roms-boot-b.gen"]);
        expect(firstReport.queue[0]!.causeId).toBe("corpus.no-display");
        expect(firstReport.queue[0]!.improvingEntries).toBe(2);
        expect(firstReport.queue[0]!.expectedChanges.map((change) => [change.from, change.to])).toEqual([
          ["D", "C"],
          ["D", "C"],
        ]);

        const cached = runCli(ws, ["--frames", "8"]);
        expect(cached.status, cached.stderr).toBe(0);
        expect(cached.stdout).toContain("cached");
        const cachedReport = parseQualityPassportReportJson(fs.readFileSync(reportPath, "utf-8"));
        expect(cachedReport.rerun.history).toHaveLength(1);

        // Добавление ROM в корпус без флагов автоматически перепрогоняет паспорт.
        writeRom(ws, "boot-c.gen", bootOnly);
        const added = runCli(ws, ["--frames", "8"]);
        expect(added.status, added.stderr).toBe(0);
        expect(added.stdout).toContain("A 0, B 0, C 0, D 3");
        expect(added.stdout).toContain("fingerprint-changed");
        const addedReport = parseQualityPassportReportJson(fs.readFileSync(reportPath, "utf-8"));
        expect(addedReport.rerun.history).toHaveLength(2);
        expect(addedReport.rerun.changes).toMatchObject({
          fromRun: 1,
          addedEntries: ["roms-boot-c.gen"],
          removedEntries: [],
          byGradeDelta: { A: 0, B: 0, C: 0, D: 1 },
        });
        fs.rmSync(path.join(ws.root, "roms", "boot-c.gen"));

        const menuGameplay = byId.get("synthetic-menu-gameplay")!.rom!;
        writeRom(ws, "boot-a.gen", menuGameplay);
        writeRom(ws, "boot-b.gen", menuGameplay);
        const improved = runCli(ws, [
          "--frames",
          "8",
          "--improvement",
          "fix-no-display",
          "--tool-fingerprint",
          "tool-v2",
        ]);
        expect(improved.status, improved.stderr).toBe(0);
        expect(improved.stdout).toContain("A 0, B 0, C 2, D 0");
        expect(improved.stdout).toContain("fingerprint-changed");
        expect(improved.stdout).toContain('improvement "fix-no-display"');
        const improvedReport = parseQualityPassportReportJson(fs.readFileSync(reportPath, "utf-8"));
        expect(improvedReport.rerun.history).toHaveLength(3);
        expect(improvedReport.summary.byGrade).toEqual({ A: 0, B: 0, C: 2, D: 0 });
        expect(improvedReport.rerun.changes).toMatchObject({
          fromRun: 2,
          resolvedCauses: ["corpus.no-display"],
          gradeImproved: [
            { entryId: "roms-boot-a.gen", game: "boot-a", from: "D", to: "C" },
            { entryId: "roms-boot-b.gen", game: "boot-b", from: "D", to: "C" },
          ],
          removedEntries: ["roms-boot-c.gen"],
          byGradeDelta: { A: 0, B: 0, C: 2, D: -3 },
        });
        expect(improvedReport.rerun.changes!.newCauses).toEqual(["corpus.no-gameplay"]);
        expect(improvedReport.clusters.some((cluster) => cluster.id === "core.missing")).toBe(true);
      } finally {
        ws.cleanup();
      }
    },
    120000,
  );

  it("validates options, missing ROMs and output paths with exit code 1", () => {
    const ws = makeTmpWorkspace();
    try {
      fs.rmSync(path.join(ws.root, "roms", "test.gen"), { force: true });
      const none = runCli(ws, []);
      expect(none.status).toBe(1);
      expect(none.stderr).toContain("no ROM files found");

      installRom(ws, "x.gen");

      // Длинный путь ROM не ломает лимит id (<=128) и --rom/--no-scan/--output работают.
      const longName = `${"a".repeat(150)}.gen`;
      const longRom = path.join(ws.root, "roms", longName);
      fs.writeFileSync(longRom, fs.readFileSync(path.join(ws.root, "roms", "x.gen")));
      const longRun = runCli(ws, [
        "--frames",
        "1",
        "--no-scan",
        "--rom",
        longRom,
        "--output",
        "extracted/corpus/custom-passport.json",
      ]);
      expect(longRun.status, longRun.stderr).toBe(0);
      const longReport = parseQualityPassportReportJson(
        fs.readFileSync(path.join(ws.root, "extracted", "corpus", "custom-passport.json"), "utf-8"),
      );
      expect(longReport.entries).toHaveLength(1);
      expect(longReport.entries[0]!.id.length).toBeLessThanOrEqual(128);
      expect(longReport.entries[0]!.game!.length).toBeLessThanOrEqual(128);

      // Битый существующий отчёт и выход из workspace/extracted дают exit 1.
      const brokenPath = path.join(ws.root, "extracted", "corpus", "broken-passport.json");
      fs.writeFileSync(brokenPath, "{not json");
      const broken = runCli(ws, ["--frames", "1", "--no-scan", "--rom", longRom, "--output", "extracted/corpus/broken-passport.json"]);
      expect(broken.status).toBe(1);
      expect(broken.stderr).toContain("existing passport report is invalid");
      const escape = runCli(ws, ["--frames", "1", "--output", "extracted/../outside.json"]);
      expect(escape.status).toBe(1);

      // Управляющие символы/ANSI в --improvement и --tool-fingerprint отклоняются.
      const ansi = runCli(ws, ["--frames", "1", "--no-scan", "--rom", longRom, "--improvement", "\u001b[31mred\nlabel"]);
      expect(ansi.status).toBe(1);
      expect(ansi.stderr).toMatch(/control characters/);
      const badFingerprint = runCli(ws, ["--frames", "1", "--no-scan", "--rom", longRom, "--tool-fingerprint", "v1\n2"]);
      expect(badFingerprint.status).toBe(1);
      expect(badFingerprint.stderr).toMatch(/control characters/);
    } finally {
      ws.cleanup();
    }
  });
});

function installRom(ws: ReturnType<typeof makeTmpWorkspace>, name: string): void {
  const synthetic = buildSyntheticCorpusEntries({ frames: 2 });
  const rom = synthetic.find((entry) => entry.id === "synthetic-boot-only")!.rom!;
  fs.writeFileSync(path.join(ws.root, "roms", name), Buffer.from(rom));
}


