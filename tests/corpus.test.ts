import { describe, expect, it } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { spawnSync } from "child_process";
import { PNG } from "pngjs";
import {
  CORPUS_REPORT_FORMAT,
  CORPUS_REPORT_SCHEMA_VERSION,
  CorpusManifestValidationError,
  CorpusReportValidationError,
  buildSyntheticCorpusEntries,
  classifyCorpusRun,
  computeCorpusReportHash,
  corpusEntryFromManifest,
  parseCorpusManifest,
  parseCorpusReport,
  parseCorpusReportJson,
  runCorpus,
  validateCorpusManifest,
  validateCorpusReport,
  type CorpusEntry,
  type CorpusFrameDigest,
  type CorpusReport,
} from "@ai-gen-reverser/extractor/oracle/corpus.js";
import { isOracleAvailable } from "@ai-gen-reverser/extractor/oracle/headless-oracle.js";
import type { OracleButton } from "@ai-gen-reverser/extractor/oracle/oracle-input.js";
import type { GameCorpusConfig } from "@ai-gen-reverser/contracts/types.js";
import { parseHardwareTraceJson } from "@ai-gen-reverser/extractor/core/hardware-trace.js";
import type { DifferentialBenchReport } from "@ai-gen-reverser/extractor/oracle/differential-bench.js";
import { DUNE_PATH, SONIC_PATH, makeTmpWorkspace, removeDirQuietly } from "./helpers/fixture-rom.js";

// Дрейф-стража: набор кнопок GameCorpusConfig в contracts совпадает с ORACLE_RETROPAD_BUTTONS.
type CorpusConfigButton = NonNullable<
  NonNullable<GameCorpusConfig["input"]>["events"][number]
>["buttons"][number];
const _corpusButtonDriftCheck: [Exclude<CorpusConfigButton, OracleButton>, Exclude<OracleButton, CorpusConfigButton>] extends [
  never,
  never,
]
  ? true
  : never = true;
void _corpusButtonDriftCheck;

const repoRoot = process.cwd();
const distEntry = path.join(repoRoot, "dist", "index.js");
const oracleAvailable = isOracleAvailable();
const duneAvailable = oracleAvailable && fs.existsSync(DUNE_PATH);
const sonicAvailable = fs.existsSync(SONIC_PATH);

function makeTempDir(prefix = "agr-corpus-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function digest(frame: number, sha: string, displayEnabled = true): CorpusFrameDigest {
  return { frame, width: 320, height: 224, sha256: sha.repeat(64).slice(0, 64), displayEnabled };
}

function inputScript(events: Array<{ frame: number; buttons: OracleButton[] }>) {
  return { schemaVersion: 1, events } as const;
}

function fakeDifferentialReport(overrides: Partial<DifferentialBenchReport> = {}): DifferentialBenchReport {
  const base = {
    schemaVersion: 1,
    format: "differential-bench",
    source: { tool: "ai-gen-reverser", version: "0.1.0" },
    oracle: {
      id: "genesis-plus-gx",
      engine: "Genesis Plus GX",
      packageVersion: "0.15.3",
      libraryVersion: "v1.7.4",
      apiVersion: 1,
      wasmSha256: "a".repeat(64),
      glueSha256: "b".repeat(64),
    },
    rom: { size: 4, sha256: "c".repeat(64) },
    config: {
      frames: 4,
      region: "ntsc",
      cyclesPerFrame: 127856,
      snapshotFrames: [3],
      audioSampleRate: 44100,
      inputEvents: 0,
    },
    emulator: { stopReason: "frame-limit", halted: false, frames: 4, steps: 100, cycles: 1000, capturedFrames: 4 },
    frames: {
      requested: 4,
      compared: 4,
      matched: 3,
      firstDivergence: {
        frame: 0,
        match: false,
        oracle: { width: 320, height: 224, sha256: "d".repeat(64) },
        emulator: { width: 256, height: 192, sha256: "e".repeat(64) },
      },
      entries: [],
    },
    ram: {
      snapshots: [],
      firstDivergentFrame: null,
      totalDifferingBytes: 0,
    },
    audio: {
      oracle: { sampleRate: 44100, channels: 2, frames: 100, bytes: 400, sha256: "f".repeat(64) },
      emulator: { sampleRate: 44100, channels: 2, frames: 100, bytes: 400, sha256: "0".repeat(64) },
      equal: true,
      firstDivergingFrame: null,
      frames: [],
      pcm: {
        comparedFrames: 100,
        differingSampleFrames: 0,
        firstDifferingSample: null,
        maxAbsDelta: 10,
        meanAbsDelta: 0,
        rmsOracle: 1.2345678,
        rmsEmulator: 0.5,
        rmsDelta: 0,
        peakOracle: 100,
        peakEmulator: 50,
        alignment: {
          maxLagSamples: 2048,
          bestLagSamples: 0,
          correlation: 1,
          windowStartSample: 0,
          windowFrames: 100,
          alignedComparedFrames: 100,
          alignedDifferingSampleFrames: 0,
          alignedMeanAbsDelta: 0,
          alignedMaxAbsDelta: 0,
        },
      },
    },
    cache: { enabled: true, hit: false, written: true, key: "1".repeat(64) },
    warnings: ["oracle warning"],
  };
  return { ...base, ...overrides } as DifferentialBenchReport;
}

function findEntry(report: CorpusReport, id: string) {
  const entry = report.entries.find((item) => item.id === id);
  if (!entry) throw new Error(`entry ${id} not found`);
  return entry;
}

describe("corpus classification (9.7)", () => {
  it("classifies starts-only when display never turns on", () => {
    const result = classifyCorpusRun({
      frameDigests: [digest(0, "a", false), digest(1, "a", false), digest(2, "a", false)],
      input: inputScript([]),
      stopReason: "frame-limit",
      halted: false,
      frames: 3,
      steps: 100,
    });
    expect(result.milestones).toEqual({ starts: true, menu: false, gameplay: false, highest: "starts" });
    expect(result.failure).toEqual({ category: "no-display", detail: "no visible VDP frame (display disabled)" });
    expect(result.evidence.startsFrame).toBe(0);
    expect(result.evidence.visibleFrames).toBe(0);
  });

  it("detects a stable static menu and no gameplay without dynamics", () => {
    const result = classifyCorpusRun({
      frameDigests: Array.from({ length: 8 }, (_, frame) => digest(frame, "b")),
      input: inputScript([{ frame: 4, buttons: ["a"] }]),
      stopReason: "frame-limit",
      halted: false,
      frames: 8,
      steps: 100,
    });
    expect(result.milestones).toEqual({ starts: true, menu: true, gameplay: false, highest: "menu" });
    expect(result.evidence.menuFrame).toBe(0);
    expect(result.evidence.menuMode).toBe("static");
    expect(result.evidence.stableRunFrames).toBe(8);
    expect(result.failure?.category).toBe("no-gameplay");
  });

  it("detects gameplay as sustained dynamics after an input event", () => {
    const hashes = ["a", "a", "a", "a", "a", "b", "c", "d", "e", "f", "g", "h"];
    const result = classifyCorpusRun({
      frameDigests: hashes.map((hash, frame) => digest(frame, hash)),
      input: inputScript([{ frame: 5, buttons: ["a"] }]),
      stopReason: "frame-limit",
      halted: false,
      frames: 12,
      steps: 100,
    });
    expect(result.milestones).toEqual({ starts: true, menu: true, gameplay: true, highest: "gameplay" });
    expect(result.evidence.menuFrame).toBe(0);
    expect(result.evidence.gameplayFrame).toBe(5);
    expect(result.evidence.dynamicFrames).toBe(7);
    expect(result.failure).toBeNull();
  });

  it("detects input-response menu when there is no static screen", () => {
    const hashes = ["a", "a", "b", "c", "d", "e", "f"];
    const result = classifyCorpusRun({
      frameDigests: hashes.map((hash, frame) => digest(frame, hash)),
      input: inputScript([{ frame: 2, buttons: ["a"] }]),
      stopReason: "frame-limit",
      halted: false,
      frames: 7,
      steps: 100,
    });
    expect(result.milestones.gameplay).toBe(true);
    expect(result.evidence.menuFrame).toBe(2);
    expect(result.evidence.menuMode).toBe("input-response");
    expect(result.evidence.gameplayFrame).toBe(2);
  });

  it("does not count dynamics as gameplay when no input event caused them", () => {
    const hashes = ["a", "a", "a", "a", "b", "c", "d", "e", "f"];
    const result = classifyCorpusRun({
      frameDigests: hashes.map((hash, frame) => digest(frame, hash)),
      input: inputScript([]),
      stopReason: "frame-limit",
      halted: false,
      frames: 9,
      steps: 100,
    });
    expect(result.milestones.highest).toBe("menu");
    expect(result.evidence.menuMode).toBe("static");
    expect(result.evidence.gameplayFrame).toBeNull();
  });

  it("treats an input event at frame 0 as a change and opens the gameplay window", () => {
    const result = classifyCorpusRun({
      frameDigests: ["a", "b", "c", "d", "e"].map((hash, frame) => digest(frame, hash)),
      input: inputScript([{ frame: 0, buttons: ["a"] }]),
      stopReason: "frame-limit",
      halted: false,
      frames: 5,
      steps: 100,
      thresholds: { stableFrames: 1, dynamicFrames: 3, inputResponseFrames: 3 },
    });
    expect(result.evidence.inputChangeFrames).toEqual([0]);
    expect(result.milestones).toEqual({ starts: true, menu: true, gameplay: true, highest: "gameplay" });
    expect(result.evidence.gameplayFrame).toBe(1);
  });

  it("does not treat an initial empty buttons event as input", () => {
    const result = classifyCorpusRun({
      frameDigests: ["a", "a", "a", "a", "b", "c", "d", "e", "f"].map((hash, frame) => digest(frame, hash)),
      input: inputScript([{ frame: 4, buttons: [] }]),
      stopReason: "frame-limit",
      halted: false,
      frames: 9,
      steps: 100,
    });
    expect(result.evidence.inputChangeFrames).toEqual([]);
    expect(result.milestones.highest).toBe("menu");
    expect(result.milestones.gameplay).toBe(false);
  });

  it("classifies fatal stops and step limits as failed", () => {
    const fatal = classifyCorpusRun({
      frameDigests: [],
      input: inputScript([]),
      stopReason: "illegal",
      halted: true,
      frames: 0,
      steps: 1,
    });
    expect(fatal.milestones).toEqual({ starts: false, menu: false, gameplay: false, highest: "failed" });
    expect(fatal.failure).toEqual({ category: "fatal-stop", detail: "illegal" });

    const stepLimit = classifyCorpusRun({
      frameDigests: [],
      input: inputScript([]),
      stopReason: "step-limit",
      halted: false,
      frames: 0,
      steps: 500,
    });
    expect(stepLimit.failure?.category).toBe("step-limit");
  });

  it("validates threshold options", () => {
    expect(() =>
      classifyCorpusRun({
        frameDigests: [],
        input: inputScript([]),
        stopReason: "frame-limit",
        halted: false,
        frames: 1,
        steps: 1,
        thresholds: { stableFrames: 0 },
      }),
    ).toThrow(/stableFrames must be a positive integer/);
  });
});

describe("corpus manifest and synthetic entries (9.7)", () => {
  it("validates manifests and resolves entries", () => {
    const manifest = {
      schemaVersion: 1,
      entries: [
        { id: "syn", kind: "synthetic", synthetic: "menu-only", frames: 12 },
        { id: "local-a", kind: "local", romPath: "roms/a.gen", compareOracle: true },
        { id: "home-b", kind: "homebrew", romPath: "roms/home/b.md", region: "pal", input: inputScript([]) },
      ],
    };
    const parsed = parseCorpusManifest(manifest);
    expect(parsed.entries).toHaveLength(3);
    const synthetic = corpusEntryFromManifest(parsed.entries[0]);
    expect(synthetic.kind).toBe("synthetic");
    expect(synthetic.rom?.length).toBe(0x10000);
    const file = corpusEntryFromManifest(parsed.entries[1]);
    expect(file.romPath).toBe("roms/a.gen");
    expect(file.compareOracle).toBe(true);

    expect(() => parseCorpusManifest({ schemaVersion: 2, entries: [] })).toThrow(CorpusManifestValidationError);
    const duplicate = validateCorpusManifest({
      schemaVersion: 1,
      entries: [
        { id: "dup", kind: "synthetic", synthetic: "boot-only" },
        { id: "dup", kind: "synthetic", synthetic: "menu-only" },
      ],
    });
    expect(duplicate.success).toBe(false);
    if (!duplicate.success) expect(duplicate.errors.join("\n")).toContain("duplicate entry id dup");

    const badSynthetic = validateCorpusManifest({
      schemaVersion: 1,
      entries: [{ id: "bad", kind: "synthetic", synthetic: "boot-only", romPath: "roms/x.gen" }],
    });
    expect(badSynthetic.success).toBe(false);

    const badLocal = validateCorpusManifest({
      schemaVersion: 1,
      entries: [{ id: "bad", kind: "local" }],
    });
    expect(badLocal.success).toBe(false);
    const escaping = validateCorpusManifest({
      schemaVersion: 1,
      entries: [{ id: "bad", kind: "local", romPath: "../outside.gen" }],
    });
    expect(escaping.success).toBe(false);
  });

  it("builds deterministic synthetic ROM programs", () => {
    const a = buildSyntheticCorpusEntries({ frames: 24 });
    const b = buildSyntheticCorpusEntries({ frames: 24 });
    expect(a).toHaveLength(4);
    expect(a.map((entry) => entry.id)).toEqual([
      "synthetic-boot-only",
      "synthetic-menu-only",
      "synthetic-menu-gameplay",
      "synthetic-fatal-stop",
    ]);
    for (let index = 0; index < a.length; index++) {
      expect(Buffer.from(a[index].rom!)).toEqual(Buffer.from(b[index].rom!));
    }
    expect(() => buildSyntheticCorpusEntries({ frames: 1, programs: ["menu-gameplay"] })).toThrow(/at least 2 frames/);
    const singleFrame = buildSyntheticCorpusEntries({ frames: 1 });
    expect(singleFrame.map((entry) => entry.id)).toEqual([
      "synthetic-boot-only",
      "synthetic-menu-only",
      "synthetic-fatal-stop",
    ]);
  });
});

describe("corpus runner (9.7)", () => {
  it("runs the synthetic corpus through boot → menu → gameplay and validates the report", async () => {
    const entries = buildSyntheticCorpusEntries({ frames: 24 });
    const report = await runCorpus({ entries });
    expect(report.schemaVersion).toBe(CORPUS_REPORT_SCHEMA_VERSION);
    expect(report.format).toBe(CORPUS_REPORT_FORMAT);
    expect(report.summary).toEqual({
      total: 4,
      byKind: { synthetic: 4, homebrew: 0, local: 0 },
      started: 3,
      menu: 2,
      gameplay: 1,
      failed: 1,
      oracleCompared: 0,
      oracleFramesMatched: 0,
      oracleAudioEqual: 0,
    });
    const gameplay = findEntry(report, "synthetic-menu-gameplay");
    expect(gameplay.milestones).toEqual({ starts: true, menu: true, gameplay: true, highest: "gameplay" });
    expect(gameplay.failure).toBeNull();
    expect(gameplay.evidence.menuMode).toBe("static");
    expect(gameplay.evidence.gameplayFrame).not.toBeNull();
    expect(gameplay.emulator?.stopReason).toBe("frame-limit");

    const bootOnly = findEntry(report, "synthetic-boot-only");
    expect(bootOnly.milestones.highest).toBe("starts");
    expect(bootOnly.failure?.category).toBe("no-display");
    expect(findEntry(report, "synthetic-menu-only").failure?.category).toBe("no-gameplay");
    const fatal = findEntry(report, "synthetic-fatal-stop");
    expect(fatal.milestones.highest).toBe("failed");
    expect(fatal.failure).toEqual({ category: "fatal-stop", detail: "stop" });

    // Валидация/round-trip и детерминизм.
    expect(validateCorpusReport(report)).toEqual({ success: true, report });
    const roundTrip = parseCorpusReportJson(JSON.stringify(report));
    expect(roundTrip).toEqual(report);
    expect(() => parseCorpusReportJson("{bad")).toThrow(CorpusReportValidationError);
    const second = await runCorpus({ entries });
    expect(second).toEqual(report);
    expect(computeCorpusReportHash(second)).toBe(computeCorpusReportHash(report));
  });

  it("reports read errors per entry without aborting the corpus", async () => {
    const report = await runCorpus({
      entries: [
        { id: "missing", kind: "local", romPath: "roms/missing.gen", loadError: "ENOENT: no such file", frames: 4 },
        { id: "empty", kind: "homebrew", romPath: "roms/empty.gen", frames: 4 },
        ...buildSyntheticCorpusEntries({ frames: 4, programs: ["menu-only"] }),
      ],
    });
    expect(report.summary.total).toBe(3);
    expect(report.summary.failed).toBe(2);
    const missing = findEntry(report, "missing");
    expect(missing.emulator).toBeNull();
    expect(missing.failure).toEqual({ category: "read-error", detail: "ENOENT: no such file" });
    expect(missing.milestones.highest).toBe("failed");
    expect(findEntry(report, "empty").failure?.category).toBe("read-error");
    expect(validateCorpusReport(report).success).toBe(true);
  });

  it("reports emulator errors per entry without aborting the corpus", async () => {
    const report = await runCorpus(
      { entries: buildSyntheticCorpusEntries({ frames: 4, programs: ["boot-only"] }) },
      { runEmulator: () => { throw new Error("cpu boom"); } },
    );
    const entry = findEntry(report, "synthetic-boot-only");
    expect(entry.emulator).toBeNull();
    expect(entry.milestones.highest).toBe("failed");
    expect(entry.failure).toEqual({ category: "emulator-error", detail: "cpu boom" });
    expect(entry.warnings.join("\n")).toContain("cpu boom");
    expect(validateCorpusReport(report).success).toBe(true);
  });

  it("rejects invalid report tampering", async () => {
    const report = await runCorpus({ entries: buildSyntheticCorpusEntries({ frames: 12 }) });
    const tampered = JSON.parse(JSON.stringify(report)) as CorpusReport;
    tampered.summary.gameplay = 4;
    const result = validateCorpusReport(tampered);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.errors.join("\n")).toContain("summary.gameplay");

    const nonMonotonic = JSON.parse(JSON.stringify(report)) as CorpusReport;
    nonMonotonic.entries[0].milestones = { starts: false, menu: true, gameplay: false, highest: "menu" };
    const result2 = validateCorpusReport(nonMonotonic);
    expect(result2.success).toBe(false);
    if (!result2.success) expect(result2.errors.join("\n")).toContain("monotonic");

    const badFailure = JSON.parse(JSON.stringify(report)) as CorpusReport;
    badFailure.entries[1].failure = { category: "read-error", detail: "x" };
    const result3 = validateCorpusReport(badFailure);
    expect(result3.success).toBe(false);
    if (!result3.success) expect(result3.errors.join("\n")).toContain("read-error requires emulator null");

    const badFrames = JSON.parse(JSON.stringify(report)) as CorpusReport;
    const frames = badFrames.entries[1].frames;
    [frames[0], frames[1]] = [frames[1], frames[0]];
    const result4 = validateCorpusReport(badFrames);
    expect(result4.success).toBe(false);
    if (!result4.success) expect(result4.errors.join("\n")).toContain("frames must be strictly increasing");

    const duplicateIds = JSON.parse(JSON.stringify(report)) as CorpusReport;
    duplicateIds.entries[1].id = duplicateIds.entries[0].id;
    const result5 = validateCorpusReport(duplicateIds);
    expect(result5.success).toBe(false);
    if (!result5.success) expect(result5.errors.join("\n")).toContain("duplicate entry id");
  });

  it("adds oracle comparison summary via injected differential bench", async () => {
    let captured: Record<string, unknown> | undefined;
    const entries = buildSyntheticCorpusEntries({ frames: 8, programs: ["menu-only"] });
    const report = await runCorpus(
      { entries, compareOracle: true, useCache: false, cacheDir: "traces/custom", snapshotFrames: [7] },
      {
        runDifferentialBench: async (options) => {
          captured = options as unknown as Record<string, unknown>;
          return fakeDifferentialReport({ config: { ...fakeDifferentialReport().config, frames: 8 } });
        },
      },
    );
    expect(captured).toMatchObject({
      frames: 8,
      region: "ntsc",
      useCache: false,
      cacheDir: "traces/custom",
      snapshotFrames: [7],
    });
    expect((captured?.input as { events: unknown[] }).events).toEqual([]);
    const entry = findEntry(report, "synthetic-menu-only");
    expect(entry.oracle).toEqual({
      engine: "Genesis Plus GX",
      id: "genesis-plus-gx",
      libraryVersion: "v1.7.4",
      framesRequested: 4,
      framesCompared: 4,
      framesMatched: 3,
      firstDivergenceFrame: 0,
      ramSnapshots: 0,
      ramFirstDivergentFrame: null,
      ramDifferingBytes: 0,
      audioEqual: true,
      audioFirstDivergingFrame: null,
      pcmRmsOracle: 1.234568,
      pcmRmsEmulator: 0.5,
      pcmMaxAbsDelta: 10,
      pcmBestLagSamples: 0,
      cacheHit: false,
      cacheWritten: true,
      cacheKey: "1".repeat(64),
    });
    expect(entry.warnings).toContain("oracle warning");
    expect(report.summary.oracleCompared).toBe(1);
    expect(report.summary.oracleFramesMatched).toBe(3);
    expect(report.summary.oracleAudioEqual).toBe(1);
    expect(validateCorpusReport(report).success).toBe(true);

    const failing = await runCorpus(
      { entries: buildSyntheticCorpusEntries({ frames: 4, programs: ["menu-only"] }), compareOracle: true },
      { runDifferentialBench: async () => { throw new Error("boom"); } },
    );
    expect(findEntry(failing, "synthetic-menu-only").oracle).toBeUndefined();
    expect(failing.warnings.join("\n")).toContain("boom");
    const unavailable = await runCorpus(
      { entries: buildSyntheticCorpusEntries({ frames: 4, programs: ["menu-only"] }), compareOracle: true },
      { isOracleAvailable: () => false },
    );
    expect(unavailable.warnings.join("\n")).toContain("oracle is not installed");
  });

  it("warns when artifacts.oracle is requested without oracle comparison", async () => {
    const dir = makeTempDir();
    try {
      const report = await runCorpus({
        entries: buildSyntheticCorpusEntries({ frames: 4, programs: ["menu-only"] }),
        artifacts: { dir, label: "extracted/test-corpus", oracle: true },
      });
      expect(report.warnings.join("\n")).toContain("artifacts.oracle is ignored");
      expect(findEntry(report, "synthetic-menu-only").artifacts?.some((item) => item.role === "oracle-frame")).not.toBe(
        true,
      );
    } finally {
      removeDirQuietly(dir);
    }
  });

  it("writes emulator trace and milestone frames as artifacts", async () => {
    const dir = makeTempDir();
    try {
      const report = await runCorpus({
        entries: buildSyntheticCorpusEntries({ frames: 16, programs: ["menu-gameplay"] }),
        artifacts: { dir, label: "extracted/test-corpus", trace: true },
      });
      const entry = findEntry(report, "synthetic-menu-gameplay");
      expect(report.config.artifactsDirectory).toBe("extracted/test-corpus");
      expect(entry.artifacts?.map((item) => item.role)).toContain("emulator-trace");
      expect(entry.artifacts?.some((item) => item.role === "emulator-frame" && item.engine === "emulator")).toBe(true);
      for (const artifact of entry.artifacts ?? []) {
        expect(artifact.file.startsWith(`extracted/test-corpus/${entry.id}/`)).toBe(true);
        expect(artifact.sha256).toMatch(/^[0-9a-f]{64}$/);
        const fileName = path.basename(artifact.file);
        const filePath = path.join(dir, entry.id, fileName);
        expect(fs.existsSync(filePath)).toBe(true);
        const bytes = fs.readFileSync(filePath);
        expect(bytes.length).toBe(artifact.bytes);
        if (artifact.role === "emulator-trace") {
          const trace = parseHardwareTraceJson(bytes.toString("utf8"));
          expect(trace.format).toBe("hardware-trace");
        }
        if (artifact.role === "emulator-frame") {
          expect(bytes.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
          const png = PNG.sync.read(bytes);
          expect(png.width).toBeGreaterThan(0);
        }
      }
    } finally {
      removeDirQuietly(dir);
    }
  });

  it("writes oracle reference frames and differential report via injected oracle", async () => {
    const dir = makeTempDir();
    try {
      const png = new PNG({ width: 2, height: 2 });
      png.data.fill(255);
      const pngBase64 = PNG.sync.write(png).toString("base64");
      const report = await runCorpus(
        {
          entries: buildSyntheticCorpusEntries({ frames: 6, programs: ["menu-only"] }),
          compareOracle: true,
          artifacts: { dir, label: "extracted/oracle-artifacts", trace: false, oracle: true },
        },
        {
          runDifferentialBench: async () => fakeDifferentialReport(),
          runOracle: async () =>
            ({
              captures: [{ frame: 0, width: 2, height: 2, sha256: "a".repeat(64), pngBase64 }],
              frames: { requested: 6, digests: [] },
            }) as never,
        },
      );
      const entry = findEntry(report, "synthetic-menu-only");
      const roles = (entry.artifacts ?? []).map((item) => item.role);
      expect(roles).toContain("differential-report");
      expect(roles).toContain("oracle-frame");
      const oracleFrame = entry.artifacts?.find((item) => item.role === "oracle-frame");
      expect(oracleFrame).toMatchObject({ frame: 0, engine: "oracle" });
      const diffFile = path.join(dir, entry.id, "differential-bench.json");
      expect(fs.existsSync(diffFile)).toBe(true);
      expect(JSON.parse(fs.readFileSync(diffFile, "utf8")).format).toBe("differential-bench");
    } finally {
      removeDirQuietly(dir);
    }
  });

  it("rejects invalid options", async () => {
    await expect(runCorpus({ entries: [] })).rejects.toThrow(/at least one entry/);
    await expect(
      runCorpus({ entries: buildSyntheticCorpusEntries({ frames: 4 }), frames: 0 }),
    ).rejects.toThrow(/frames must be an integer/);
    await expect(
      runCorpus({ entries: buildSyntheticCorpusEntries({ frames: 4 }), region: "secam" as never }),
    ).rejects.toThrow(/region must be/);
    await expect(
      runCorpus({
        entries: [
          { id: "dup", kind: "synthetic", rom: buildSyntheticCorpusEntries({ frames: 4 })[0].rom, frames: 4 },
          { id: "dup", kind: "synthetic", rom: buildSyntheticCorpusEntries({ frames: 4 })[0].rom, frames: 4 },
        ],
      }),
    ).rejects.toThrow(/duplicate corpus entry id/);
    await expect(
      runCorpus({
        entries: [{ id: "bad id!", kind: "synthetic", rom: buildSyntheticCorpusEntries({ frames: 4 })[0].rom, frames: 4 }],
      }),
    ).rejects.toThrow(/invalid corpus entry id/);
  });

  it.skipIf(!duneAvailable)("runs local Dune with oracle comparison", async () => {
    const rom = fs.readFileSync(DUNE_PATH);
    const entry: CorpusEntry = {
      id: "dune-local",
      title: "Dune local",
      kind: "local",
      romPath: "roms/dune/Dune - The Battle for Arrakis (USA).gen",
      rom,
      frames: 4,
      compareOracle: true,
    };
    const report = await runCorpus({ entries: [entry], useCache: true });
    expect(validateCorpusReport(report).success).toBe(true);
    const dune = findEntry(report, "dune-local");
    expect(dune.rom.size).toBe(rom.length);
    expect(dune.emulator?.stopReason).toBe("frame-limit");
    expect(dune.oracle).toBeDefined();
    expect(dune.oracle?.framesCompared).toBe(4);
    expect(dune.warnings.length).toBeGreaterThan(0);
  });

  it.skipIf(!sonicAvailable)("runs 600 frames of Sonic with Start input without heap blow-up", async () => {
    const rom = fs.readFileSync(SONIC_PATH);
    const report = await runCorpus({
      entries: [
        {
          id: "sonic-local",
          kind: "local",
          rom,
          frames: 600,
          input: inputScript([
            { frame: 540, buttons: ["start"] },
            { frame: 545, buttons: [] },
          ]),
        },
      ],
    });
    expect(validateCorpusReport(report).success).toBe(true);
    const sonic = findEntry(report, "sonic-local");
    expect(sonic.emulator?.stopReason).toBe("frame-limit");
    expect(sonic.emulator?.frames).toBe(600);
    expect(sonic.frames).toHaveLength(600);
    expect(sonic.milestones.highest).toBe("gameplay");
    expect(sonic.evidence.inputChangeFrames).toEqual([540, 545]);
    expect(sonic.warnings.join("\n")).not.toMatch(/Input parity/);
  });
});

describe("CLI corpus (9.7)", () => {
  it("runs synthetic corpus, saves report and artifacts", () => {
    const ws = makeTmpWorkspace();
    try {
      const run = spawnSync(
        process.execPath,
        [
          distEntry,
          "corpus",
          "--frames",
          "16",
          "--output",
          "extracted/corpus/report.json",
          "--artifacts",
          "extracted/corpus/artifacts",
          "--trace",
        ],
        {
          cwd: repoRoot,
          env: { ...process.env, WORKSPACE_PATH: ws.root },
          encoding: "utf8",
        },
      );
      expect(run.status, run.stderr).toBe(0);
      expect(run.stdout).toContain("Corpus: 4 ROM(s) — 4 synthetic, 0 homebrew, 0 local");
      expect(run.stdout).toContain("Milestones: starts 3/4, menu 2/4, gameplay 1/4, failed 1");
      expect(run.stdout).toContain("Corpus report saved: workspace/extracted/corpus/report.json");
      expect(run.stdout).toContain("Corpus artifacts: workspace/extracted/corpus/artifacts");
      const reportPath = path.join(ws.root, "extracted", "corpus", "report.json");
      expect(fs.existsSync(reportPath)).toBe(true);
      const report = parseCorpusReportJson(fs.readFileSync(reportPath, "utf8"));
      expect(report.summary.gameplay).toBe(1);
      expect(report.config.artifactsDirectory).toBe("extracted/corpus/artifacts");
      const gameplayEntry = findEntry(report, "synthetic-menu-gameplay");
      expect(gameplayEntry.artifacts?.some((artifact) => artifact.role === "emulator-trace")).toBe(true);
    } finally {
      removeDirQuietly(ws.root);
    }
  });

  it("loads manifest and local ROM entries", () => {
    const ws = makeTmpWorkspace();
    try {
      // Фикстура: nop; moveq #0,d0; rts → ранний returned (fatal-stop).
      fs.writeFileSync(path.join(ws.root, "manifest.json"), JSON.stringify({
        schemaVersion: 1,
        entries: [{ id: "custom-menu", kind: "synthetic", synthetic: "menu-only", frames: 8 }],
      }));
      const manifestRun = spawnSync(
        process.execPath,
        [
          distEntry,
          "corpus",
          "--no-synthetic",
          "--manifest",
          "manifest.json",
          "--output",
          "extracted/manifest-report.json",
        ],
        { cwd: repoRoot, env: { ...process.env, WORKSPACE_PATH: ws.root }, encoding: "utf8" },
      );
      expect(manifestRun.status, manifestRun.stderr).toBe(0);
      expect(manifestRun.stdout).toContain("Corpus: 1 ROM(s) — 1 synthetic, 0 homebrew, 0 local");
      const manifestReport = parseCorpusReportJson(
        fs.readFileSync(path.join(ws.root, "extracted", "manifest-report.json"), "utf8"),
      );
      expect(findEntry(manifestReport, "custom-menu").milestones.highest).toBe("menu");

      const localRun = spawnSync(
        process.execPath,
        [
          distEntry,
          "corpus",
          "--no-synthetic",
          "--include-local",
          "--frames",
          "4",
          "--output",
          "extracted/local-report.json",
        ],
        { cwd: repoRoot, env: { ...process.env, WORKSPACE_PATH: ws.root }, encoding: "utf8" },
      );
      expect(localRun.status, localRun.stderr).toBe(0);
      expect(localRun.stdout).toContain("Corpus: 1 ROM(s) — 0 synthetic, 0 homebrew, 1 local");
      const localReport = parseCorpusReportJson(
        fs.readFileSync(path.join(ws.root, "extracted", "local-report.json"), "utf8"),
      );
      const localEntry = localReport.entries[0];
      expect(localEntry.id).toBe("local-roms-test");
      expect(localEntry.rom.path).toBe("roms/test.gen");
      expect(localEntry.milestones.highest).toBe("failed");
      expect(localEntry.failure?.category).toBe("fatal-stop");
      expect(validateCorpusReport(localReport).success).toBe(true);
    } finally {
      removeDirQuietly(ws.root);
    }
  });

  it("validates CLI options and paths", () => {
    const ws = makeTmpWorkspace();
    try {
      const env = { ...process.env, WORKSPACE_PATH: ws.root };
      const badFrames = spawnSync(process.execPath, [distEntry, "corpus", "--frames", "0"], {
        cwd: repoRoot,
        env,
        encoding: "utf8",
      });
      expect(badFrames.status).toBe(1);
      expect(badFrames.stderr).toContain("--frames must be an integer in 1..600");

      const traceNoArtifacts = spawnSync(process.execPath, [distEntry, "corpus", "--trace"], {
        cwd: repoRoot,
        env,
        encoding: "utf8",
      });
      expect(traceNoArtifacts.status).toBe(1);
      expect(traceNoArtifacts.stderr).toContain("--trace requires --artifacts");

      const oracleFramesNoOracle = spawnSync(
        process.execPath,
        [distEntry, "corpus", "--oracle-frames", "--artifacts", "extracted/x"],
        { cwd: repoRoot, env, encoding: "utf8" },
      );
      expect(oracleFramesNoOracle.status).toBe(1);
      expect(oracleFramesNoOracle.stderr).toContain("--oracle-frames requires --oracle");

      const emptySelection = spawnSync(process.execPath, [distEntry, "corpus", "--no-synthetic"], {
        cwd: repoRoot,
        env,
        encoding: "utf8",
      });
      expect(emptySelection.status).toBe(1);
      expect(emptySelection.stderr).toContain("no corpus entries selected");

      const badOutput = spawnSync(
        process.execPath,
        [distEntry, "corpus", "--frames", "4", "--output", "outside.txt"],
        { cwd: repoRoot, env, encoding: "utf8" },
      );
      expect(badOutput.status).toBe(1);
      expect(badOutput.stderr).toContain("outputPath must be inside workspace/extracted");

      const unknown = spawnSync(process.execPath, [distEntry, "corpus", "--nope"], {
        cwd: repoRoot,
        env,
        encoding: "utf8",
      });
      expect(unknown.status).toBe(1);
      expect(unknown.stderr).toContain("unknown option --nope");

      const badCacheDir = spawnSync(
        process.execPath,
        [distEntry, "corpus", "--frames", "4", "--cache-dir", "outside-traces"],
        { cwd: repoRoot, env, encoding: "utf8" },
      );
      expect(badCacheDir.status).toBe(1);
      expect(badCacheDir.stderr).toContain("cacheDir must be inside workspace/traces");
    } finally {
      removeDirQuietly(ws.root);
    }
  });
});
