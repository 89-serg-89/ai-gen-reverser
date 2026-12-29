import { describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { spawnSync } from "child_process";
import {
  CONTRACT_DESCRIPTORS,
  CONTRACT_REGISTRY_VERSION,
  CONTRACT_VERSION_POLICY,
  contractRegistryFingerprint,
  detectContractDocument,
  getContractDescriptor,
  getContractDescriptorByFormat,
} from "@ai-gen-reverser/contracts/contract-versions.js";
import {
  summarizeContractMigrationEntries,
  validateContractMigrationsReport,
  type ContractMigrationsReport,
} from "@ai-gen-reverser/contracts/contract-migrations.js";
import {
  applyContractMigrations,
  runContractMigrations,
  validateContractDocument,
  type ContractMigration,
} from "@ai-gen-reverser/extractor/core/contract-migrations.js";
import { makeTmpWorkspace } from "./helpers/fixture-rom.js";

const repoRoot = process.cwd();
const distEntry = path.join(repoRoot, "dist", "index.js");

function makeWorkspace() {
  const ws = makeTmpWorkspace();
  fs.mkdirSync(path.join(ws.root, "extracted"), { recursive: true });
  return ws;
}

function writeExtracted(root: string, relative: string, content: string): string {
  const target = path.join(root, "extracted", ...relative.split("/"));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, "utf8");
  return target;
}

function runCli(ws: ReturnType<typeof makeTmpWorkspace>, args: string[]) {
  return spawnSync(process.execPath, [distEntry, "migrate-contracts", ...args], {
    cwd: repoRoot,
    env: { ...process.env, WORKSPACE_PATH: ws.root, OPENAI_API_KEY: "" },
    encoding: "utf-8",
    timeout: 120000,
  });
}

const legacyBudgetConfig = {
  schemaVersion: 0,
  format: "game-budgets-config",
  default: { maxDurationMs: 100, maxOutputBytes: 200, maxAiCostMicros: 300 },
};

const budgetConfigMigration: ContractMigration = {
  contractId: "game-budgets-config",
  fromVersion: 0,
  toVersion: 1,
  description: "add empty games overrides list",
  migrate(document) {
    return { ...document, schemaVersion: 1, games: [] };
  },
};

describe("contract version registry", () => {
  it("has unique ids/formats and a deterministic fingerprint", () => {
    const ids = new Set<string>();
    const formats = new Set<string>();
    for (const descriptor of CONTRACT_DESCRIPTORS) {
      expect(ids.has(descriptor.id)).toBe(false);
      ids.add(descriptor.id);
      if (descriptor.format !== null) {
        expect(formats.has(descriptor.format)).toBe(false);
        formats.add(descriptor.format);
      }
      expect(descriptor.supportedVersions).toContain(descriptor.currentVersion);
      expect(descriptor.supportedVersions.every((version) => version <= descriptor.currentVersion)).toBe(true);
    }
    expect(CONTRACT_REGISTRY_VERSION).toBe(1);
    expect(CONTRACT_VERSION_POLICY).toMatchObject({
      forwardOnly: true,
      requireContinuousChain: true,
      allowFutureVersions: false,
    });
    expect(contractRegistryFingerprint()).toMatch(/^[0-9a-f]{64}$/);
    expect(contractRegistryFingerprint()).toBe(contractRegistryFingerprint());
    expect(getContractDescriptor("quality-passport")?.currentVersion).toBe(1);
    expect(getContractDescriptorByFormat("exact-core")?.id).toBe("exact-core");
    expect(getContractDescriptorByFormat("game-budgets")?.id).toBe("game-budgets");
  });

  it("detects format, path hints, versions and unknown documents", () => {
    expect(detectContractDocument({ format: "exact-core", schemaVersion: 1 }).status).toBe("current");
    expect(detectContractDocument({ format: "exact-core", schemaVersion: 2 })).toMatchObject({
      status: "unsupported-future",
      schemaVersion: 2,
      detectedBy: "format",
    });
    expect(detectContractDocument({ format: "exact-core", schemaVersion: 0 }).status).toBe("unsupported-old");
    expect(detectContractDocument({ format: "exact-core" }).status).toBe("unversioned");
    expect(detectContractDocument({ format: "unknown-format", schemaVersion: 1 }).status).toBe("unknown-format");
    expect(detectContractDocument({ schemaVersion: 2 }, { relativePath: "extracted/dune/remake/base/base.json" })).toMatchObject({
      status: "current",
      detectedBy: "path-hint",
    });
    expect(detectContractDocument({ schemaVersion: 0 }, { relativePath: "extracted/dune/remake/pack.json" })).toMatchObject({
      status: "unsupported-old",
    });
    expect(detectContractDocument({ format: "something-else", schemaVersion: 1 }, { relativePath: "extracted/dune/remake/pack.json" }).status).toBe(
      "unknown-format",
    );
    expect(detectContractDocument({ format: "project-export", schemaVersion: 1 }, { relativePath: "extracted/dune/project-export.json" }).descriptor?.id).toBe(
      "project-export",
    );
    expect(detectContractDocument({ format: "exact-core", schemaVersion: 1 }, { contractId: "base-pack" }).status).toBe(
      "unknown-format",
    );
    expect(detectContractDocument({ format: "exact-core", schemaVersion: 1 }, { contractId: "exact-core" }).detectedBy).toBe(
      "explicit",
    );
    expect(detectContractDocument(null).status).toBe("unknown-format");
  });
});

describe("contract migration engine", () => {
  it("handles current documents, multi-step chains, failures and validation", () => {
    const currentInput = { format: "exact-core", schemaVersion: 1 };
    const current = applyContractMigrations(currentInput);
    expect(current).toMatchObject({ ok: true, migrated: false, fromVersion: 1, toVersion: 1 });
    if (current.ok) {
      expect(current.document).not.toBe(currentInput);
      expect(current.document).toEqual(currentInput);
    }

    const chain: ContractMigration[] = [
      {
        contractId: "base-pack",
        fromVersion: 0,
        toVersion: 1,
        description: "step 1",
        migrate(doc) {
          return { ...doc, schemaVersion: 1, step1: true };
        },
      },
      {
        contractId: "base-pack",
        fromVersion: 1,
        toVersion: 2,
        description: "step 2",
        migrate(doc) {
          return { ...doc, schemaVersion: 2, step2: true };
        },
      },
    ];
    const migrated = applyContractMigrations(
      { schemaVersion: 0, game: "dune" },
      { contractId: "base-pack", migrations: chain, validate: false },
    );
    expect(migrated).toMatchObject({
      ok: true,
      migrated: true,
      fromVersion: 0,
      toVersion: 2,
      document: { schemaVersion: 2, game: "dune", step1: true, step2: true },
    });
    if (migrated.ok) {
      expect(migrated.steps.map((step) => step.description)).toEqual(["step 1", "step 2"]);
    }

    expect(applyContractMigrations({ schemaVersion: 0 }, { contractId: "base-pack", migrations: [] })).toMatchObject({
      ok: false,
      code: "unsupported-old",
    });
    expect(
      applyContractMigrations(
        { schemaVersion: 0 },
        {
          contractId: "base-pack",
          migrations: [{ ...chain[0]!, toVersion: 3 }],
          validate: false,
        },
      ),
    ).toMatchObject({ ok: false, code: "invalid-chain" });
    expect(
      applyContractMigrations(
        { schemaVersion: 1 },
        {
          contractId: "base-pack",
          migrations: [
            {
              contractId: "base-pack",
              fromVersion: 1,
              toVersion: 2,
              description: "bad version",
              migrate: (doc) => ({ ...doc }),
            },
          ],
          validate: false,
        },
      ),
    ).toMatchObject({ ok: false, code: "migration-failed" });
    expect(
      applyContractMigrations(
        { schemaVersion: 1 },
        {
          contractId: "base-pack",
          migrations: [
            {
              contractId: "base-pack",
              fromVersion: 1,
              toVersion: 2,
              description: "throws",
              migrate() {
                throw new Error("boom in migration");
              },
            },
          ],
          validate: false,
        },
      ),
    ).toMatchObject({ ok: false, code: "migration-failed" });
    expect(applyContractMigrations({ format: "exact-core", schemaVersion: 9 })).toMatchObject({
      ok: false,
      code: "unsupported-future",
    });
    expect(applyContractMigrations({ format: "exact-core" })).toMatchObject({ ok: false, code: "unversioned" });
    expect(applyContractMigrations({ format: "nope", schemaVersion: 1 })).toMatchObject({
      ok: false,
      code: "unknown-format",
    });
    const cyclic: Record<string, unknown> = { format: "exact-core", schemaVersion: 1 };
    cyclic.self = cyclic;
    expect(applyContractMigrations(cyclic)).toMatchObject({ ok: false, code: "invalid-result" });

    // С непустой цепочкой, но невалидным результатом валидатор контракта отклоняет документ.
    const invalidResult = applyContractMigrations(legacyBudgetConfig, {
      contractId: "game-budgets-config",
      migrations: [
        {
          ...budgetConfigMigration,
          migrate: (doc) => ({ ...doc, schemaVersion: 1, games: [{ game: "Bad Slug" }] }),
        },
      ],
    });
    expect(invalidResult).toMatchObject({ ok: false, code: "invalid-result" });
    const validResult = applyContractMigrations(legacyBudgetConfig, {
      contractId: "game-budgets-config",
      migrations: [budgetConfigMigration],
    });
    expect(validResult).toMatchObject({ ok: true, migrated: true, toVersion: 1 });
  });

  it("scans extracted JSON, classifies versions and reports without modifying files by default", async () => {
    const ws = makeWorkspace();
    try {
      const packPath = writeExtracted(ws.root, "dune/remake/pack.json", JSON.stringify({ schemaVersion: 1, game: "dune" }));
      const basePath = writeExtracted(ws.root, "dune/remake/base/base.json", JSON.stringify({ schemaVersion: 99 }));
      const legacyPath = writeExtracted(ws.root, "dune/budgets.json", JSON.stringify(legacyBudgetConfig));
      writeExtracted(ws.root, "dune/unknown.json", JSON.stringify({ format: "not-a-contract", schemaVersion: 1 }));
      writeExtracted(ws.root, "dune/not-json.txt", "hello");
      writeExtracted(ws.root, "broken/remake/pack.json", "{not json");
      writeExtracted(ws.root, "other/remake/pack.json", "{not json");

      const dry = await runContractMigrations({ workspaceRoot: ws.root, game: "dune" });
      expect(dry.report.entries.map((entry) => entry.path)).toEqual([
        "extracted/dune/budgets.json",
        "extracted/dune/remake/base/base.json",
        "extracted/dune/remake/pack.json",
      ]);
      expect(dry.report.summary).toMatchObject({ scanned: 3, current: 1, migratable: 0, unsupported: 2 });
      expect(dry.report.entries.find((entry) => entry.path.endsWith("pack.json"))?.status).toBe("current");
      expect(dry.report.entries.find((entry) => entry.path.endsWith("base.json"))?.error).toContain("future");
      expect(dry.hasUnresolved).toBe(true);
      expect(fs.readFileSync(packPath, "utf8")).toContain('"schemaVersion":1');
      expect(fs.readFileSync(basePath, "utf8")).toContain("99");
      expect(fs.readFileSync(legacyPath, "utf8")).toContain('"schemaVersion":0');

      const failedMigration = await runContractMigrations({
        workspaceRoot: ws.root,
        game: "dune",
        migrations: [
          {
            ...budgetConfigMigration,
            migrate: (doc) => ({ ...doc, schemaVersion: 1, games: [{ game: "Bad Slug" }] }),
          },
        ],
      });
      expect(failedMigration.report.entries.find((entry) => entry.path === "extracted/dune/budgets.json")?.status).toBe(
        "invalid",
      );

      const written = await runContractMigrations({
        workspaceRoot: ws.root,
        game: "dune",
        write: true,
        migrations: [budgetConfigMigration],
      });
      expect(written.report.summary).toMatchObject({ migrated: 1, unsupported: 1, current: 1 });
      const migratedEntry = written.report.entries.find((entry) => entry.path === "extracted/dune/budgets.json")!;
      expect(migratedEntry.status).toBe("migrated");
      expect(migratedEntry.steps).toHaveLength(1);
      expect(JSON.parse(fs.readFileSync(legacyPath, "utf8"))).toMatchObject({ schemaVersion: 1, games: [] });
      validateContractDocument("game-budgets-config", JSON.parse(fs.readFileSync(legacyPath, "utf8")));

      writeExtracted(ws.root, "empty/remake/pack.json", "");
      writeExtracted(ws.root, "array/remake/pack.json", "[]");
      const oversizedPath = writeExtracted(ws.root, "big/remake/base/base.json", "{");
      fs.truncateSync(oversizedPath, 16 * 1024 * 1024 + 1);
      const special = await runContractMigrations({ workspaceRoot: ws.root });
      expect(special.report.summary.invalid).toBe(4);
      expect(special.report.summary.skipped).toBe(1);
      expect(special.report.entries.find((entry) => entry.path === "extracted/empty/remake/pack.json")?.status).toBe(
        "invalid",
      );
      expect(special.report.entries.find((entry) => entry.path === "extracted/array/remake/pack.json")?.status).toBe(
        "invalid",
      );
      expect(special.report.entries.find((entry) => entry.path === "extracted/big/remake/base/base.json")?.status).toBe(
        "skipped",
      );

      const all = await runContractMigrations({ workspaceRoot: ws.root });
      expect(all.report.summary.invalid).toBe(4);
      expect(all.report.summary.skipped).toBe(1);
      expect(all.report.summary.migrated).toBe(0);
    } finally {
      ws.cleanup();
    }
  });

  it("rejects symlinked extracted roots and invalid game filters", async () => {
    const ws = makeWorkspace();
    try {
      await expect(runContractMigrations({ workspaceRoot: ws.root, game: "Bad Slug" })).rejects.toThrow(/invalid game slug/);
      await expect(runContractMigrations({ workspaceRoot: ws.root, game: "missing" })).rejects.toThrow(/does not exist/);
      writeExtracted(ws.root, "dune/remake/pack.json", JSON.stringify({ schemaVersion: 1 }));
      fs.symlinkSync(ws.root, path.join(ws.root, "extracted", "linked"), "junction");
      const result = await runContractMigrations({ workspaceRoot: ws.root });
      expect(result.report.entries.map((entry) => entry.path)).toEqual(["extracted/dune/remake/pack.json"]);
      expect(result.report.warnings.some((warning) => warning.includes("symlink"))).toBe(true);
    } finally {
      ws.cleanup();
    }
  });

  it("validates contract-migrations report invariants", () => {
    const report: ContractMigrationsReport = {
      schemaVersion: 1,
      format: "contract-migrations",
      source: { engine: "ai-gen-reverser", version: "0.1.0" },
      registryVersion: CONTRACT_REGISTRY_VERSION,
      registryFingerprint: contractRegistryFingerprint(),
      mode: { write: false },
      entries: [
        {
          path: "extracted/dune/remake/pack.json",
          contractId: "remake-pack",
          format: null,
          fromVersion: 1,
          toVersion: 1,
          status: "current",
          steps: [],
          error: null,
        },
      ],
      summary: { scanned: 1, current: 1, migratable: 0, migrated: 0, unsupported: 0, invalid: 0, skipped: 0 },
      warnings: [],
    };
    expect(validateContractMigrationsReport(report)).toEqual(report);
    expect(summarizeContractMigrationEntries(report.entries)).toEqual(report.summary);
    expect(() => validateContractMigrationsReport({ ...report, summary: { ...report.summary, current: 2 } })).toThrow();
    expect(() =>
      validateContractMigrationsReport({
        ...report,
        entries: [
          report.entries[0]!,
          { ...report.entries[0]!, path: "extracted/dune/a.json" },
        ],
      }),
    ).toThrow(/sorted/);
    expect(() =>
      validateContractMigrationsReport({
        ...report,
        entries: [{ ...report.entries[0]!, error: "bad" }],
      }),
    ).toThrow();
    expect(() =>
      validateContractMigrationsReport({
        ...report,
        registryVersion: CONTRACT_REGISTRY_VERSION + 1,
      }),
    ).toThrow(/registryVersion/);
    expect(() =>
      validateContractMigrationsReport({
        ...report,
        registryFingerprint: "b".repeat(64),
      }),
    ).toThrow(/registryFingerprint/);
    expect(() =>
      validateContractMigrationsReport({
        ...report,
        mode: { write: true },
        entries: [{ ...report.entries[0]!, status: "would-migrate", toVersion: 2 }],
        summary: { scanned: 1, current: 0, migratable: 1, migrated: 0, unsupported: 0, invalid: 0, skipped: 0 },
      }),
    ).toThrow();
    expect(() =>
      validateContractMigrationsReport({
        ...report,
        entries: [{ ...report.entries[0]!, fromVersion: null, toVersion: 1 }],
      }),
    ).toThrow(/toVersion/);
    expect(() =>
      validateContractMigrationsReport({
        ...report,
        entries: [{ ...report.entries[0]!, contractId: "no-such-contract" }],
      }),
    ).toThrow(/unknown contract/);
    expect(() =>
      validateContractMigrationsReport({
        ...report,
        entries: [{ ...report.entries[0]!, toVersion: 999, fromVersion: 999 }],
      }),
    ).toThrow(/expected current version/);
    expect(() =>
      validateContractMigrationsReport({
        ...report,
        entries: [{ ...report.entries[0]!, contractId: null }],
      }),
    ).toThrow(/contractId/);
  });
});

describe("migrate-contracts CLI", () => {
  it("writes report, isolates --game, excludes its own report and gates with --check", () => {
    const ws = makeWorkspace();
    try {
      writeExtracted(ws.root, "dune/remake/pack.json", JSON.stringify({ schemaVersion: 1, game: "dune" }));
      writeExtracted(ws.root, "other/remake/base/base.json", JSON.stringify({ schemaVersion: 99 }));

      const ok = runCli(ws, ["--game", "dune", "--check"]);
      expect(ok.status).toBe(0);
      const reportPath = path.join(ws.root, "extracted", "contracts", "migrations.json");
      const report = validateContractMigrationsReport(JSON.parse(fs.readFileSync(reportPath, "utf8")));
      expect(report.mode).toEqual({ write: false });
      expect(report.entries.map((entry) => entry.path)).toEqual(["extracted/dune/remake/pack.json"]);
      expect(report.registryVersion).toBe(CONTRACT_REGISTRY_VERSION);
      expect(report.registryFingerprint).toBe(contractRegistryFingerprint());

      const again = runCli(ws, ["--game", "dune", "--check"]);
      expect(again.status).toBe(0);
      const after = validateContractMigrationsReport(JSON.parse(fs.readFileSync(reportPath, "utf8")));
      expect(after.entries.map((entry) => entry.path)).toEqual(["extracted/dune/remake/pack.json"]);

      const failed = runCli(ws, ["--check"]);
      expect(failed.status).toBe(1);
      expect(failed.stderr).toContain("check failed");
      const full = validateContractMigrationsReport(JSON.parse(fs.readFileSync(reportPath, "utf8")));
      expect(full.entries.map((entry) => entry.path)).toEqual([
        "extracted/dune/remake/pack.json",
        "extracted/other/remake/base/base.json",
      ]);
      expect(full.summary.unsupported).toBe(1);

      const nonCheck = runCli(ws, []);
      expect(nonCheck.status).toBe(0);
    } finally {
      ws.cleanup();
    }
  });

  it("rejects unsafe output paths, bad options and symlink targets", () => {
    const ws = makeWorkspace();
    try {
      expect(runCli(ws, ["--output", "../outside.json"]).status).toBe(1);
      expect(runCli(ws, ["--output", "extracted/report.txt"]).status).toBe(1);
      expect(runCli(ws, ["--game", "Bad Slug"]).status).toBe(1);
      expect(runCli(ws, ["--game"]).status).toBe(1);
      expect(runCli(ws, ["--unknown"]).status).toBe(1);
      expect(runCli(ws, ["unexpected"]).status).toBe(1);
      expect(runCli(ws, ["--game", "missing"]).status).toBe(1);

      writeExtracted(ws.root, "dune/remake/pack.json", JSON.stringify({ schemaVersion: 1 }));
      const outside = path.join(ws.root, "outside-report.json");
      fs.writeFileSync(outside, "do not touch");
      const reportPath = path.join(ws.root, "extracted", "contracts", "migrations.json");
      fs.mkdirSync(path.dirname(reportPath), { recursive: true });
      try {
        fs.symlinkSync(outside, reportPath, "file");
      } catch {
        return;
      }
      const result = runCli(ws, []);
      expect(result.status).toBe(1);
      expect(fs.readFileSync(outside, "utf8")).toBe("do not touch");
    } finally {
      ws.cleanup();
    }
  });
});
