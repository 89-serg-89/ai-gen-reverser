// Этап 12.5: корпусный прогон ROM через браузерный рантайм (headless exact-core),
// отчёт browser-corpus, бюджеты старта/fps и CLI `corpus --browser`.

import { describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { spawnSync } from "child_process";
import {
  buildSyntheticCorpusEntries,
  runCorpus,
} from "@ai-gen-reverser/extractor/oracle/corpus.js";
import {
  DEFAULT_BROWSER_CORPUS_BUDGETS,
  parseBrowserCorpusReport,
  parseBrowserCorpusReportJson,
  runBrowserCorpus,
  stringifyBrowserCorpusReport,
  validateBrowserCorpusReport,
} from "@ai-gen-reverser/extractor/oracle/browser-corpus.js";
import { makeTmpWorkspace, removeDirQuietly } from "./helpers/fixture-rom.js";

const repoRoot = process.cwd();
const distEntry = path.join(repoRoot, "dist", "index.js");

describe("Этап 12.5: runBrowserCorpus — корпус в браузерном рантайме (headless)", () => {
  it("проходит синтетический корпус boot → menu → gameplay и валидирует отчёт", async () => {
    const entries = buildSyntheticCorpusEntries({ frames: 30 });
    const report = await runBrowserCorpus({ entries, measure: false });
    expect(validateBrowserCorpusReport(report).success).toBe(true);
    expect(report.schemaVersion).toBe(1);
    expect(report.format).toBe("browser-corpus");
    expect(report.config.measured).toBe(false);
    expect(report.summary).toMatchObject({
      total: 4,
      byKind: { synthetic: 4, homebrew: 0, local: 0 },
      started: 3,
      menu: 2,
      gameplay: 1,
      failed: 1,
      measured: 0,
      withinBudget: 0,
    });
    const gameplay = report.entries.find((entry) => entry.id === "synthetic-menu-gameplay")!;
    expect(gameplay.milestones).toEqual({
      starts: true,
      menu: true,
      gameplay: true,
      highest: "gameplay",
    });
    expect(gameplay.failure).toBeNull();
    expect(gameplay.browser).toMatchObject({ framesRun: 30, halted: false, stopReason: "frame-limit" });
    expect(gameplay.browser!.steps).toBeGreaterThan(0);
    expect(gameplay.frames).toHaveLength(30);
    expect(gameplay.frames[0]!.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(gameplay.performance).toBeUndefined();
    const fatal = report.entries.find((entry) => entry.id === "synthetic-fatal-stop")!;
    expect(fatal.browser).toMatchObject({ halted: true, stopReason: "stop" });
    expect(fatal.failure?.category).toBe("fatal-stop");
    const menuOnly = report.entries.find((entry) => entry.id === "synthetic-menu-only")!;
    expect(menuOnly.failure?.category).toBe("no-gameplay");

    // Детерминизм и JSON round-trip.
    const again = await runBrowserCorpus({
      entries: buildSyntheticCorpusEntries({ frames: 30 }),
      measure: false,
    });
    expect(again).toEqual(report);
    const json = stringifyBrowserCorpusReport(report);
    expect(parseBrowserCorpusReportJson(json)).toEqual(report);
    const tampered = JSON.parse(json) as typeof report;
    tampered.summary.gameplay = 4;
    const invalid = validateBrowserCorpusReport(tampered);
    expect(invalid.success).toBe(false);
    if (!invalid.success) expect(invalid.errors.join("\n")).toContain("summary.gameplay");
  }, 60000);

  it("совпадает с эмулятором по классификации на синтетике", async () => {
    const browser = await runBrowserCorpus({
      entries: buildSyntheticCorpusEntries({ frames: 16 }),
      measure: false,
    });
    const emulator = await runCorpus({
      entries: buildSyntheticCorpusEntries({ frames: 16 }),
    });
    expect(browser.entries.map((e) => [e.id, e.milestones.highest])).toEqual(
      emulator.entries.map((e) => [e.id, e.milestones.highest]),
    );
    for (const entry of browser.entries) {
      const reference = emulator.entries.find((candidate) => candidate.id === entry.id)!;
      expect(entry.milestones).toEqual(reference.milestones);
      expect(entry.failure).toEqual(reference.failure);
    }
  }, 60000);

  it("замеряет startup/fps и бюджет, отдаёт PCM-дайджест при captureAudio", async () => {
    const entries = buildSyntheticCorpusEntries({ frames: 16, programs: ["menu-only"] });
    let counter = 0;
    const report = await runBrowserCorpus({
      entries,
      now: () => {
        counter += 5;
        return counter;
      },
      captureAudio: true,
    });
    expect(report.config.measured).toBe(true);
    expect(report.summary.measured).toBe(1);
    expect(report.summary.withinBudget).toBe(1);
    const entry = report.entries[0]!;
    expect(entry.performance).toMatchObject({
      budgets: {
        maxStartupMs: DEFAULT_BROWSER_CORPUS_BUDGETS.maxStartupMs,
        maxFrameMs: DEFAULT_BROWSER_CORPUS_BUDGETS.maxFrameMs,
        startupOk: true,
        frameOk: true,
        withinBudget: true,
      },
    });
    expect(entry.performance!.fps).toBeGreaterThan(0);
    expect(entry.browser?.audio).toBeDefined();
    expect(entry.browser!.audio!.samples).toBeGreaterThan(0);
    expect(entry.browser!.audio!.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(validateBrowserCorpusReport(report).success).toBe(true);

    // Тесные бюджеты: обе проверки проваливаются, предупреждения агрегируются в отчёт.
    const tight = await runBrowserCorpus({
      entries,
      budgets: { maxStartupMs: 0.0001, maxFrameMs: 0.0001 },
      now: () => {
        counter += 5;
        return counter;
      },
    });
    expect(tight.summary.measured).toBe(1);
    expect(tight.summary.withinBudget).toBe(0);
    const tightEntry = tight.entries[0]!;
    expect(tightEntry.performance?.budgets).toMatchObject({
      maxStartupMs: 0.0001,
      maxFrameMs: 0.0001,
      startupOk: false,
      frameOk: false,
      withinBudget: false,
    });
    expect(tightEntry.warnings.some((w) => w.startsWith("budget: startup"))).toBe(true);
    expect(tightEntry.warnings.some((w) => w.startsWith("budget: frame"))).toBe(true);
    expect(
      tight.warnings.some((w) => w.startsWith(`${tightEntry.id}: budget: startup`)),
    ).toBe(true);
    expect(validateBrowserCorpusReport(tight).success).toBe(true);
  }, 60000);

  it("фиксирует read-error и валидирует опции корпуса", async () => {
    const report = await runBrowserCorpus({
      entries: [{ id: "broken", kind: "local", loadError: "ENOENT" }],
      measure: false,
    });
    const entry = report.entries[0]!;
    expect(entry.browser).toBeNull();
    expect(entry.failure).toMatchObject({ category: "read-error", detail: "ENOENT" });
    expect(entry.warnings.some((warning) => warning.includes("failed to read ROM"))).toBe(true);

    const emptyRom = await runBrowserCorpus({
      entries: [{ id: "empty", kind: "local", rom: new Uint8Array() }],
      measure: false,
    });
    expect(emptyRom.entries[0]!.failure?.category).toBe("read-error");

    await expect(runBrowserCorpus({ entries: [] })).rejects.toThrow(/at least one entry/);
    const entries = buildSyntheticCorpusEntries({ frames: 4, programs: ["boot-only"] });
    await expect(runBrowserCorpus({ entries, frames: 0 })).rejects.toThrow(/frames/);
    await expect(
      runBrowserCorpus({ entries, region: "bad" as never }),
    ).rejects.toThrow(/region/);
    await expect(
      runBrowserCorpus({ entries, budgets: { maxStartupMs: 0 } }),
    ).rejects.toThrow(/maxStartupMs/);
    await expect(
      runBrowserCorpus({ entries, budgets: { maxFrameMs: -1 } }),
    ).rejects.toThrow(/maxFrameMs/);
    await expect(
      runBrowserCorpus({ entries: [{ ...entries[0]!, id: "bad id" }] }),
    ).rejects.toThrow(/invalid corpus entry id/);
    await expect(
      runBrowserCorpus({ entries: [entries[0]!, entries[0]!] }),
    ).rejects.toThrow(/duplicate corpus entry id/);
    await expect(
      runBrowserCorpus({ entries: [{ ...entries[0]!, kind: "bad" as never }] }),
    ).rejects.toThrow(/invalid kind/);
    await expect(
      runBrowserCorpus({ entries: [{ ...entries[0]!, title: "   " }] }),
    ).rejects.toThrow(/title must be a non-empty string/);

    // Ошибки компиляции и рантайма записи не роняют корпус.
    const compileFailed = await runBrowserCorpus(
      { entries, measure: false },
      {
        compileLinkedCore: () => {
          throw new Error("compile boom");
        },
      } as never,
    );
    expect(compileFailed.entries[0]!.browser).toBeNull();
    expect(compileFailed.entries[0]!.failure).toMatchObject({
      category: "emulator-error",
      detail: "compile failed: compile boom",
    });
    expect(compileFailed.warnings.some((w) => w.includes("compile boom"))).toBe(true);
    const runtimeFailed = await runBrowserCorpus(
      { entries, measure: false },
      {
        runNativeHeadless: () => {
          throw new Error("runtime boom");
        },
      } as never,
    );
    expect(runtimeFailed.entries[0]!.browser).toBeNull();
    expect(runtimeFailed.entries[0]!.failure).toMatchObject({
      category: "emulator-error",
      detail: "runtime boom",
    });
    expect(runtimeFailed.entries[0]!.warnings).toContain("browser runtime error: runtime boom");
  }, 30000);
});

describe("CLI corpus --browser (12.5)", () => {
  it("прогоняет синтетический корпус в браузерном рантайме и сохраняет отчёт", () => {
    const ws = makeTmpWorkspace();
    try {
      const run = spawnSync(
        process.execPath,
        [
          distEntry,
          "corpus",
          "--browser",
          "--frames",
          "16",
          "--output",
          "extracted/corpus/browser-report.json",
        ],
        {
          cwd: repoRoot,
          env: { ...process.env, WORKSPACE_PATH: ws.root },
          encoding: "utf8",
        },
      );
      expect(run.status, run.stderr).toBe(0);
      expect(run.stdout).toContain("Browser corpus: 4 ROM(s) — 4 synthetic, 0 homebrew, 0 local");
      expect(run.stdout).toContain("Milestones: starts 3/4, menu 2/4, gameplay 1/4, failed 1");
      expect(run.stdout).toContain("Budgets: within budget");
      expect(run.stdout).toContain("Corpus report saved: workspace/extracted/corpus/browser-report.json");
      const reportPath = path.join(ws.root, "extracted", "corpus", "browser-report.json");
      const report = parseBrowserCorpusReportJson(fs.readFileSync(reportPath, "utf8"));
      expect(report.config.measured).toBe(true);
      expect(report.summary.gameplay).toBe(1);

      // Кастомные тесные бюджеты через CLI: обе проверки проваливаются, отчёт/вывод отражают это.
      const tight = spawnSync(
        process.execPath,
        [
          distEntry,
          "corpus",
          "--browser",
          "--frames",
          "16",
          "--max-startup-ms",
          "0.0001",
          "--max-frame-ms",
          "0.0001",
          "--output",
          "extracted/corpus/browser-tight.json",
        ],
        { cwd: repoRoot, env: { ...process.env, WORKSPACE_PATH: ws.root }, encoding: "utf8" },
      );
      expect(tight.status, tight.stderr).toBe(0);
      expect(tight.stdout).toContain("Budgets: within budget 0/4");
      const tightReport = parseBrowserCorpusReportJson(
        fs.readFileSync(path.join(ws.root, "extracted", "corpus", "browser-tight.json"), "utf8"),
      );
      expect(tightReport.config.budgets).toEqual({ maxStartupMs: 0.0001, maxFrameMs: 0.0001 });
      expect(tightReport.summary.withinBudget).toBe(0);
      expect(tightReport.warnings.some((warning) => warning.includes("budget: startup"))).toBe(
        true,
      );

      const forbidden = spawnSync(
        process.execPath,
        [distEntry, "corpus", "--browser", "--oracle"],
        { cwd: repoRoot, env: { ...process.env, WORKSPACE_PATH: ws.root }, encoding: "utf8" },
      );
      expect(forbidden.status).toBe(1);
      expect(forbidden.stderr).toContain("--browser cannot be combined with --oracle");
      const audioWithoutBrowser = spawnSync(
        process.execPath,
        [distEntry, "corpus", "--audio"],
        { cwd: repoRoot, env: { ...process.env, WORKSPACE_PATH: ws.root }, encoding: "utf8" },
      );
      expect(audioWithoutBrowser.status).toBe(1);
      expect(audioWithoutBrowser.stderr).toContain("require --browser");
      const noCache = spawnSync(
        process.execPath,
        [distEntry, "corpus", "--browser", "--no-cache"],
        { cwd: repoRoot, env: { ...process.env, WORKSPACE_PATH: ws.root }, encoding: "utf8" },
      );
      expect(noCache.status).toBe(1);
      expect(noCache.stderr).toContain("--browser does not use --no-cache");
    } finally {
      removeDirQuietly(ws.root);
    }
  }, 60000);
});
