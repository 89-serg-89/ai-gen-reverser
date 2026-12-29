import { describe, expect, it } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { spawnSync } from "child_process";
import {
  DEFAULT_GAME_BUDGET_LIMITS,
  GAME_BUDGETS_CONFIG_FORMAT,
  GAME_USAGE_FORMAT,
  computeGameBudgetEntryHash,
  createDefaultGameBudgetsConfig,
  createEmptyGameUsage,
  formatMicrosUsd,
  parseGameBudgetsConfigJson,
  parseGameBudgetsReportJson,
  parseGameUsageJson,
  stringifyGameBudgetsReport,
  stringifyGameUsage,
  usdToMicros,
  validateGameBudgetsConfig,
  validateGameBudgetsReport,
  validateGameUsage,
  type GameBudgetsConfig,
  type GameBudgetsReport,
  type GameUsage,
} from "@ai-gen-reverser/contracts/game-budgets.js";
import {
  addGameUsageRecord,
  aggregateGameUsage,
  buildGameBudgetsReport,
  discoverGameBudgetTargets,
  measureGameOutputSize,
  resolveGameBudgetLimits,
  runGameBudgets,
} from "@ai-gen-reverser/extractor/core/game-budgets.js";
import { makeTmpWorkspace } from "./helpers/fixture-rom.js";

const repoRoot = process.cwd();
const distEntry = path.join(repoRoot, "dist", "index.js");

function makeWorkspace() {
  const ws = makeTmpWorkspace();
  fs.mkdirSync(path.join(ws.root, "extracted"), { recursive: true });
  return ws;
}

function writeExtractedFile(root: string, relative: string, content: string | Buffer): void {
  const target = path.join(root, "extracted", ...relative.split("/"));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

function runCli(ws: ReturnType<typeof makeTmpWorkspace>, args: string[]) {
  return spawnSync(process.execPath, [distEntry, "game-budgets", ...args], {
    cwd: repoRoot,
    env: { ...process.env, WORKSPACE_PATH: ws.root, OPENAI_API_KEY: "" },
    encoding: "utf-8",
    timeout: 120000,
  });
}

const config: GameBudgetsConfig = {
  schemaVersion: 1,
  format: GAME_BUDGETS_CONFIG_FORMAT,
  default: { maxDurationMs: 1_000, maxOutputBytes: 1_000, maxAiCostMicros: 100_000 },
  games: [
    { game: "dune", maxDurationMs: 2_000, maxAiCostMicros: 500_000 },
    { game: "sonic", maxOutputBytes: 10 },
  ],
};

describe("game-budgets contract", () => {
  it("converts USD to integer micro-dollars deterministically and rejects bad input", () => {
    expect(usdToMicros("0")).toBe(0);
    expect(usdToMicros("0.42")).toBe(420_000);
    expect(usdToMicros("1.000001")).toBe(1_000_001);
    expect(usdToMicros(2.5)).toBe(2_500_000);
    expect(formatMicrosUsd(420_000)).toBe("$0.42");
    expect(formatMicrosUsd(1_000_001)).toBe("$1.000001");
    expect(formatMicrosUsd(50)).toBe("$0.00005");
    expect(() => usdToMicros("-1")).toThrow();
    expect(() => usdToMicros("0.1234567")).toThrow();
    expect(() => usdToMicros("1e3")).toThrow();
  });

  it("validates config, usage and report invariants", () => {
    expect(parseGameBudgetsConfigJson(JSON.stringify(config))).toEqual(config);
    expect(createDefaultGameBudgetsConfig().default).toEqual(DEFAULT_GAME_BUDGET_LIMITS);
    expect(() =>
      validateGameBudgetsConfig({
        ...config,
        games: [{ game: "dune", maxDurationMs: 1 }, { game: "dune", maxOutputBytes: 2 }],
      }),
    ).toThrow(/duplicate/);
    expect(() => validateGameBudgetsConfig({ ...config, games: [{ game: "dune" }] })).toThrow();
    expect(() => validateGameBudgetsConfig({ ...config, extra: true })).toThrow();

    const usage = createEmptyGameUsage();
    expect(usage.format).toBe(GAME_USAGE_FORMAT);
    const added = addGameUsageRecord(usage, {
      game: "dune",
      source: "manual",
      durationMs: 100,
      aiRequests: 2,
      aiPromptTokens: 10,
      aiCompletionTokens: 20,
      aiCostMicros: 30,
    });
    expect(parseGameUsageJson(stringifyGameUsage(added.usage))).toEqual(added.usage);
    expect(() =>
      validateGameUsage({ ...usage, records: [{ ...added.usage.records[0]!, game: "Bad Slug" }] }),
    ).toThrow();
    expect(() =>
      validateGameUsage({ ...usage, records: [{ ...added.usage.records[0]!, durationMs: -1 }] }),
    ).toThrow();

    const report = buildGameBudgetsReport({
      config,
      usage: added.usage,
      outputBytesByGame: new Map([["dune", 500]]),
    });
    expect(parseGameBudgetsReportJson(stringifyGameBudgetsReport(report))).toEqual(report);
    expect(() =>
      validateGameBudgetsReport({
        ...report,
        entries: [{ ...report.entries[0]!, status: "exceeded" }],
      }),
    ).toThrow();
    expect(() =>
      validateGameBudgetsReport({
        ...report,
        entries: [{ ...report.entries[0]!, contentHash: "0".repeat(64) }],
      }),
    ).toThrow();
    expect(() =>
      validateGameBudgetsReport({
        ...report,
        summary: { ...report.summary, total: 2 },
      }),
    ).toThrow();
  });
});

describe("game-budgets engine", () => {
  it("merges per-game limits and aggregates usage records", () => {
    expect(resolveGameBudgetLimits(config, "dune")).toEqual({
      maxDurationMs: 2_000,
      maxOutputBytes: 1_000,
      maxAiCostMicros: 500_000,
    });
    expect(resolveGameBudgetLimits(config, "sonic")).toEqual({
      maxDurationMs: 1_000,
      maxOutputBytes: 10,
      maxAiCostMicros: 100_000,
    });
    expect(resolveGameBudgetLimits(config, "other")).toEqual(config.default);

    let usage = createEmptyGameUsage();
    usage = addGameUsageRecord(usage, {
      game: "sonic",
      source: "manual",
      durationMs: 300,
      aiRequests: 1,
      aiPromptTokens: 5,
      aiCompletionTokens: 7,
      aiCostMicros: 40,
    }).usage;
    usage = addGameUsageRecord(usage, {
      game: "sonic",
      source: "other",
      durationMs: 900,
      aiRequests: 2,
      aiPromptTokens: 11,
      aiCompletionTokens: 13,
      aiCostMicros: 60,
    }).usage;
    const totals = aggregateGameUsage(usage).get("sonic")!;
    expect(totals).toEqual({
      durationMs: 1_200,
      aiCostMicros: 100,
      aiRequests: 3,
      aiPromptTokens: 16,
      aiCompletionTokens: 20,
      records: 2,
    });

    const fullUsage: GameUsage = {
      schemaVersion: 1,
      format: GAME_USAGE_FORMAT,
      records: Array.from({ length: 100_000 }, () => ({
        game: "dune",
        source: "manual" as const,
        durationMs: 0,
        aiRequests: 0,
        aiPromptTokens: 0,
        aiCompletionTokens: 0,
        aiCostMicros: 0,
      })),
    };
    expect(() =>
      addGameUsageRecord(fullUsage, {
        game: "dune",
        source: "manual",
        durationMs: 1,
        aiRequests: 0,
        aiPromptTokens: 0,
        aiCompletionTokens: 0,
        aiCostMicros: 0,
      }),
    ).toThrow(/full/);
  });

  it("reports within/exceeded for time, size and AI cost with deterministic hashes", () => {
    const usage: GameUsage = {
      schemaVersion: 1,
      format: GAME_USAGE_FORMAT,
      records: [
        {
          game: "dune",
          source: "process-all",
          durationMs: 2_001,
          aiRequests: 1,
          aiPromptTokens: 1,
          aiCompletionTokens: 1,
          aiCostMicros: 500_001,
        },
        {
          game: "sonic",
          source: "manual",
          durationMs: 0,
          aiRequests: 0,
          aiPromptTokens: 0,
          aiCompletionTokens: 0,
          aiCostMicros: 0,
        },
      ],
    };
    const report = buildGameBudgetsReport({
      config,
      usage,
      outputBytesByGame: new Map([
        ["sonic", 11],
        ["dune", 1_001],
      ]),
    });
    expect(report.entries.map((entry) => entry.game)).toEqual(["dune", "sonic"]);
    expect(report.entries[0]!.violations.map((item) => item.metric)).toEqual(["time", "size", "ai-cost"]);
    expect(report.entries[0]!.status).toBe("exceeded");
    expect(report.entries[1]!.violations.map((item) => item.metric)).toEqual(["size"]);
    expect(report.summary).toMatchObject({
      total: 2,
      within: 0,
      exceeded: 2,
      violations: { time: 1, size: 2, aiCost: 1 },
    });
    expect(report.summary.totals).toMatchObject({
      durationMs: 2_001,
      outputBytes: 1_012,
      aiCostMicros: 500_001,
    });
    expect(report.entries[0]!.contentHash).toBe(
      computeGameBudgetEntryHash({
        game: report.entries[0]!.game,
        limits: report.entries[0]!.limits,
        usage: report.entries[0]!.usage,
        status: report.entries[0]!.status,
        violations: report.entries[0]!.violations,
      }),
    );
    const again = buildGameBudgetsReport({
      config,
      usage,
      outputBytesByGame: new Map([
        ["dune", 1_001],
        ["sonic", 11],
      ]),
    });
    expect(stringifyGameBudgetsReport(again)).toBe(stringifyGameBudgetsReport(report));
    const manyWarnings = buildGameBudgetsReport({
      config,
      usage,
      outputBytesByGame: new Map([["dune", 0]]),
      warnings: Array.from({ length: 300 }, (_, index) => `warning ${index}`),
    });
    expect(manyWarnings.warnings).toHaveLength(256);
  });

  it("measures regular files safely, skips symlinks and discovers game targets", async () => {
    const ws = makeWorkspace();
    try {
      writeExtractedFile(ws.root, "dune/manifest.json", "{}");
      writeExtractedFile(ws.root, "dune/remake/pack.json", "12345");
      writeExtractedFile(ws.root, "dune/core/a.bin", Buffer.alloc(7));
      writeExtractedFile(ws.root, "sonic/core/b.bin", Buffer.alloc(3));
      writeExtractedFile(ws.root, "queue/report.json", "{}");
      fs.mkdirSync(path.join(ws.root, "extracted", "notes"), { recursive: true });
      fs.writeFileSync(path.join(ws.root, "extracted", "notes", "readme.txt"), "ignored");

      const measured = await measureGameOutputSize(ws.root, "dune");
      expect(measured.bytes).toBe(2 + 5 + 7);
      expect(measured.files).toBe(3);

      const usage = createEmptyGameUsage();
      usage.records.push({
        game: "ghost",
        source: "manual",
        durationMs: 1,
        aiRequests: 0,
        aiPromptTokens: 0,
        aiCompletionTokens: 0,
        aiCostMicros: 0,
      });
      expect(await discoverGameBudgetTargets(ws.root, usage)).toEqual(["dune", "ghost", "sonic"]);
      expect(await discoverGameBudgetTargets(ws.root, usage, ["sonic", "dune", "sonic"])).toEqual([
        "dune",
        "sonic",
      ]);
      await expect(discoverGameBudgetTargets(ws.root, usage, ["Bad Slug"])).rejects.toThrow(/invalid game slug/);

      const result = await runGameBudgets({ workspaceRoot: ws.root, config, usage });
      expect(result.report.entries.map((entry) => entry.game)).toEqual(["dune", "ghost", "sonic"]);
      expect(result.report.entries.find((entry) => entry.game === "ghost")!.usage.outputBytes).toBe(0);
    } finally {
      ws.cleanup();
    }
  });

  it("does not follow a file symlink when measuring output size", async () => {
    const ws = makeWorkspace();
    try {
      writeExtractedFile(ws.root, "dune/manifest.json", "");
      writeExtractedFile(ws.root, "dune/real.bin", Buffer.alloc(4));
      const outside = path.join(ws.root, "outside.bin");
      fs.writeFileSync(outside, Buffer.alloc(100));
      try {
        fs.symlinkSync(outside, path.join(ws.root, "extracted", "dune", "link.bin"), "file");
      } catch {
        return; // Windows без прав на symlink — кейс покрыт на POSIX/CI
      }
      const measured = await measureGameOutputSize(ws.root, "dune");
      expect(measured.bytes).toBe(4);
      expect(measured.linksSkipped).toBe(1);
      const result = await runGameBudgets({ workspaceRoot: ws.root, config, usage: createEmptyGameUsage() });
      expect(result.report.warnings.some((warning) => warning.includes("symlink"))).toBe(true);
    } finally {
      ws.cleanup();
    }
  });
});

describe("game-budgets CLI", () => {
  it("records usage, evaluates budgets, writes report and gates with --strict", () => {
    const ws = makeWorkspace();
    try {
      writeExtractedFile(ws.root, "dune/manifest.json", "{}");
      writeExtractedFile(ws.root, "dune/remake/pack.json", "0123456789");
      const budgetsConfig = {
        schemaVersion: 1,
        format: "game-budgets-config",
        default: { maxDurationMs: 100, maxOutputBytes: 100, maxAiCostMicros: 1_000 },
        games: [{ game: "dune", maxDurationMs: 500, maxOutputBytes: 10, maxAiCostMicros: 400_000 }],
      };
      fs.writeFileSync(path.join(ws.root, "budgets.json"), JSON.stringify(budgetsConfig, null, 2));

      const rec = runCli(ws, [
        "record",
        "dune",
        "--duration-ms",
        "750",
        "--ai-cost-usd",
        "0.42",
        "--ai-requests",
        "2",
        "--prompt-tokens",
        "100",
        "--completion-tokens",
        "50",
        "--source",
        "manual",
      ]);
      expect(rec.status).toBe(0);
      expect(rec.stdout).toContain("Usage recorded for dune");
      const usageRaw = fs.readFileSync(path.join(ws.root, "extracted", "telemetry", "usage.json"), "utf8");
      const usage = parseGameUsageJson(usageRaw);
      expect(usage.records).toHaveLength(1);
      expect(usage.records[0]).toMatchObject({ game: "dune", durationMs: 750, aiCostMicros: 420_000 });

      const dry = runCli(ws, ["dune", "--config", "budgets.json"]);
      expect(dry.status).toBe(0);
      const reportPath = path.join(ws.root, "extracted", "budgets", "report.json");
      const report = parseGameBudgetsReportJson(fs.readFileSync(reportPath, "utf8"));
      expect(report.entries).toHaveLength(1);
      expect(report.entries[0]!.violations.map((item) => item.metric)).toEqual(["time", "size", "ai-cost"]);

      const strict = runCli(ws, ["dune", "--config", "budgets.json", "--strict", "--output", "extracted/budgets/strict.json"]);
      expect(strict.status).toBe(1);
      expect(fs.existsSync(path.join(ws.root, "extracted", "budgets", "strict.json"))).toBe(true);

      const withinConfig = {
        ...budgetsConfig,
        default: { maxDurationMs: 5_000, maxOutputBytes: 5_000, maxAiCostMicros: 1_000_000 },
        games: [],
      };
      fs.writeFileSync(path.join(ws.root, "within.json"), JSON.stringify(withinConfig));
      const ok = runCli(ws, ["dune", "--config", "within.json", "--strict"]);
      expect(ok.status).toBe(0);
      expect(ok.stdout).toContain("within 1, exceeded 0");
    } finally {
      ws.cleanup();
    }
  });

  it("rejects unsafe paths, bad options and mismatched files", () => {
    const ws = makeWorkspace();
    const outsideFile = path.join(ws.root, "..", `${path.basename(ws.root)}-outside-budgets.json`);
    try {
      fs.writeFileSync(outsideFile, "{}");
      expect(runCli(ws, ["dune", "--config", "../outside-budgets.json"]).status).toBe(1);
      expect(runCli(ws, ["dune", "--output", "../outside.json"]).status).toBe(1);
      expect(runCli(ws, ["dune", "--output", "extracted/report.txt"]).status).toBe(1);
      expect(runCli(ws, ["dune", "--unknown"]).status).toBe(1);
      expect(runCli(ws, ["record", "dune"]).status).toBe(1);
      expect(runCli(ws, ["record", "Bad Slug", "--duration-ms", "1"]).status).toBe(1);
      expect(runCli(ws, ["record", "dune", "--ai-cost-usd", "abc"]).status).toBe(1);
      expect(runCli(ws, ["record", "dune", "--duration-ms", "1", "--source", "bogus"]).status).toBe(1);

      fs.writeFileSync(path.join(ws.root, "bad.json"), "{broken");
      expect(runCli(ws, ["dune", "--config", "bad.json"]).status).toBe(1);
      expect(runCli(ws, ["dune", "--config", "missing.json"]).status).toBe(1);
      expect(runCli(ws, ["dune", "--usage", "missing-usage.json"]).status).toBe(1);

      const same = runCli(ws, [
        "record",
        "dune",
        "--duration-ms",
        "1",
        "--usage",
        "extracted/budgets/same.json",
      ]);
      expect(same.status).toBe(0);
      const collision = runCli(ws, ["dune", "--usage", "extracted/budgets/same.json", "--output", "extracted/budgets/same.json"]);
      expect(collision.status).toBe(1);
      expect(collision.stderr).toContain("must point to different files");

      const workspaceUsage = path.join(ws.root, "usage.json");
      fs.writeFileSync(workspaceUsage, stringifyGameUsage(createEmptyGameUsage()));
      const outsideExtracted = runCli(ws, ["dune", "--usage", "usage.json"]);
      expect(outsideExtracted.status).toBe(1);
      expect(outsideExtracted.stderr).toContain("inside workspace/extracted");
      expect(runCli(ws, ["record", "dune", "--duration-ms", "1", "--duration-ms", "2"]).status).toBe(1);
    } finally {
      fs.rmSync(outsideFile, { force: true });
      ws.cleanup();
    }
  });

  it("resolves cwd-relative workspace/<file> config paths when that file exists", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "agr-budget-cwd-"));
    try {
      const root = path.join(base, "workspace");
      fs.mkdirSync(path.join(root, "extracted", "dune"), { recursive: true });
      fs.writeFileSync(path.join(root, "extracted", "dune", "manifest.json"), "{}");
      fs.writeFileSync(
        path.join(root, "budgets.json"),
        JSON.stringify({
          schemaVersion: 1,
          format: "game-budgets-config",
          default: { maxDurationMs: 10, maxOutputBytes: 10, maxAiCostMicros: 10 },
          games: [],
        }),
      );
      const result = spawnSync(
        process.execPath,
        [distEntry, "game-budgets", "dune", "--config", "workspace/budgets.json", "--strict"],
        {
          cwd: base,
          env: { ...process.env, WORKSPACE_PATH: root, OPENAI_API_KEY: "" },
          encoding: "utf-8",
          timeout: 120000,
        },
      );
      expect(result.stderr).not.toContain("file not found");
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("within 1, exceeded 0");
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});
