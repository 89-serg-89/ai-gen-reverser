import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { spawnSync } from "child_process";
import {
  PROCESS_QUEUE_MAX_JOBS,
  PROCESS_QUEUE_PIPELINE_VERSION,
  createEmptyProcessQueueCache,
  parseProcessQueueCacheJson,
  parseProcessQueueReportJson,
  processQueueCacheKey,
  stringifyProcessQueueCache,
  stringifyProcessQueueReport,
  validateProcessQueueCache,
  validateProcessQueueReport,
  type ProcessQueueCache,
  type ProcessQueueCacheRecord,
} from "@ai-gen-reverser/contracts/process-queue.js";
import {
  ProcessQueueError,
  discoverProcessQueueInputs,
  runProcessQueue,
  type ProcessQueueInputEntry,
  type ProcessQueueRunContext,
} from "@ai-gen-reverser/extractor/core/process-queue.js";
import { romHeaderName, resolveGameIdentityForRom } from "@ai-gen-reverser/extractor/core/game-identity.js";
import { ENTRY_POINT, hasRadare2, makeTmpWorkspace, removeDirQuietly } from "./helpers/fixture-rom.js";

const repoRoot = process.cwd();
const distEntry = path.join(repoRoot, "dist", "index.js");

function bytes(...values: number[]): Uint8Array {
  return Uint8Array.from(values);
}

function input(id: string, rom: Uint8Array): ProcessQueueInputEntry {
  return { id, romPath: id, rom };
}

function outputsFor(game: string): string[] {
  return [`extracted/${game}/core/exact-core.json`];
}

function sha256(bytes: Uint8Array): string {
  return crypto.createHash("sha256").update(Buffer.from(bytes)).digest("hex");
}

function cacheRecord(rom: Uint8Array, game: string): ProcessQueueCacheRecord {
  const sha = sha256(rom);
  return {
    cacheKey: processQueueCacheKey(sha, "exact", game),
    romSha256: sha,
    mode: "exact",
    game,
    outputs: outputsFor(game),
  };
}

function prepareExtractAllWorkspace(ws: ReturnType<typeof makeTmpWorkspace>): void {
  const rom = fs.readFileSync(ws.romPath);
  const tiles = Buffer.alloc(64);
  for (let y = 0; y < 8; y++) {
    tiles[y * 4] = 0x11;
    tiles[y * 4 + 1] = 0x11;
  }
  tiles.fill(0x22, 32, 64);
  tiles.copy(rom, 0x4000);
  rom.writeUInt16BE(0x0000, 0x5000);
  rom.writeUInt16BE(0x0001, 0x5002);
  rom.writeUInt16BE(0x0000, 0x5004);
  rom.writeUInt16BE(0x0001, 0x5006);
  rom.writeUInt16BE(0x0000, 0x6000);
  rom.writeUInt16BE(0x000e, 0x6002);
  Buffer.from([0xf3, 0xed, 0x56, 0x31, 0x20, 0x1b, 0xc3, 0xc3, 0x08]).copy(rom, 0x7000);
  Buffer.from([0x21, 0x00, 0x40, 0x32, 0x00, 0x40, 0x21, 0x11, 0x7f]).copy(rom, 0x7020);
  Buffer.from([0x41, 0xf9, 0x00, 0x00, 0x70, 0x00, 0x43, 0xf9, 0x00, 0x00, 0x71, 0x00]).copy(rom, 0x1200);
  Buffer.from([0x43, 0xf9, 0x00, 0xa0, 0x00, 0x00]).copy(rom, 0x120c);
  rom.writeUInt16LE(2, 0x8000);
  rom.writeUInt8(1, 0x8002);
  rom.writeUInt16LE(5, 0x8003);
  Buffer.from([
    0x68, 0x50, 0x61, 0x05, 0x86, 0xc6, 0x3c, 0x83, 0xc3, 0x3e, 0x40, 0x60,
  ]).copy(rom, 0x8005);
  fs.writeFileSync(ws.romPath, rom);
  const configDir = path.join(ws.root, "games-configs");
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(
    path.join(configDir, "test-all.json"),
    JSON.stringify({
      id: "test-all",
      name: "Test All",
      romFile: "test.gen",
      soundDriver: "GEMS",
      knownCompression: [],
      sounds: {
        z80Driver: { address: "0x7000", size: 256 },
        music: {
          mainTheme: { title: "Test Theme", bankAddress: "0x8000", songId: 0, durationTicks: 100 },
        },
      },
      graphics: {
        titleScreen: {
          tiles: { address: "0x4000", format: "none", count: 2 },
          planes: [{ address: "0x5000", format: "none", width: 2, height: 2 }],
          paletteSegments: [{ address: "0x6000", paletteCount: 1 }],
          viewport: { widthTiles: 2, heightTiles: 2 },
        },
      },
      logic: {
        functions: {
          mainEntry: {
            address: `0x${ENTRY_POINT.toString(16)}`,
            instructionCount: 3,
            description: "Entry point of the test program.",
          },
        },
      },
    }),
  );
}

describe("process-queue contract", () => {
  it("builds stable cache keys per mode/game/hash and validates report/cache invariants", () => {
    const sha = "a".repeat(64);
    const key = processQueueCacheKey(sha, "exact", "game-a");
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(key).toBe(processQueueCacheKey(sha, "exact", "game-a"));
    expect(key).not.toBe(processQueueCacheKey(sha, "remake", "game-a"));
    expect(key).not.toBe(processQueueCacheKey(sha, "exact", "game-b"));
    expect(key).not.toBe(processQueueCacheKey(sha, "exact", "game-a", 2));
    expect(() => processQueueCacheKey("bad", "exact", "game-a")).toThrow();
    expect(() => processQueueCacheKey(sha, "exact", "Bad Game")).toThrow();
    expect(() => processQueueCacheKey(sha, "exact", "game-a", 0)).toThrow();

    const report = {
      schemaVersion: 1,
      format: "process-queue",
      source: { engine: "ai-gen-reverser", version: "0.1.0" },
      config: { mode: "exact", jobs: 2, force: false, dryRun: false },
      entries: [
        {
          id: "roms/a.gen",
          mode: "exact",
          cacheKey: processQueueCacheKey(sha, "exact", "game-a"),
          rom: { size: 4, sha256: sha },
          game: "game-a",
          status: "done",
          error: null,
          outputs: ["extracted/game-a/core/exact-core.json"],
        },
      ],
      summary: { total: 1, done: 1, cached: 0, duplicate: 0, failed: 0, pending: 0 },
    };
    const parsed = parseProcessQueueReportJson(stringifyProcessQueueReport(validateProcessQueueReport(report)));
    expect(parsed).toEqual(report);
    expect(() =>
      validateProcessQueueReport({ ...report, summary: { ...report.summary, done: 0, cached: 1 } }),
    ).toThrow(/summary/);
    expect(() =>
      validateProcessQueueReport({
        ...report,
        entries: [{ ...report.entries[0], outputs: ["extracted/other/core/exact-core.json"] }],
      }),
    ).toThrow(/output/);
    expect(() =>
      validateProcessQueueReport({
        ...report,
        entries: [{ ...report.entries[0], cacheKey: "b".repeat(64) }],
      }),
    ).toThrow(/cacheKey/);

    const cache = createEmptyProcessQueueCache();
    expect(cache.pipelineVersion).toBe(PROCESS_QUEUE_PIPELINE_VERSION);
    const record = cacheRecord(bytes(1, 2, 3), "game-a");
    const withRecord: ProcessQueueCache = { ...cache, records: [record] };
    expect(parseProcessQueueCacheJson(stringifyProcessQueueCache(withRecord))).toEqual(withRecord);
    expect(() =>
      validateProcessQueueCache({ ...withRecord, records: [record, { ...record }] }),
    ).toThrow(/strictly sorted/);
    expect(() => validateProcessQueueCache({ ...withRecord, pipelineVersion: 0 })).toThrow();
    // Кэш прежней версии конвейера валиден как документ (ключи считаются с его pipelineVersion).
    const oldSha = sha256(bytes(9, 9));
    const oldCache: ProcessQueueCache = {
      ...cache,
      pipelineVersion: 999,
      records: [
        {
          cacheKey: processQueueCacheKey(oldSha, "exact", "old-game", 999),
          romSha256: oldSha,
          mode: "exact",
          game: "old-game",
          outputs: ["extracted/old-game/core/exact-core.json"],
        },
      ],
    };
    expect(parseProcessQueueCacheJson(stringifyProcessQueueCache(oldCache)).pipelineVersion).toBe(999);
  });
});

describe("runProcessQueue engine", () => {
  it("runs tasks in parallel up to jobs, dedupes identical ROMs and reuses cache by hash", async () => {
    const entries = [input("roms/a.gen", bytes(1, 2, 3)), input("roms/b.gen", bytes(4, 5)), input("roms/a-copy.gen", bytes(1, 2, 3))];
    let active = 0;
    let maxActive = 0;
    let calls = 0;
    const deps = {
      resolveGame: (entry: ProcessQueueInputEntry) => (entry.rom![0] === 1 ? "game-a" : "game-b"),
      runTask: async (_entry: ProcessQueueInputEntry, ctx: ProcessQueueRunContext) => {
        calls += 1;
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 25));
        active -= 1;
        return { game: ctx.game, outputs: outputsFor(ctx.game) };
      },
      isCacheOutputValid: async () => true,
    };

    const first = await runProcessQueue({ mode: "exact", jobs: 2, entries }, deps);
    expect(maxActive).toBe(2);
    expect(calls).toBe(2);
    expect(first.report.summary).toEqual({ total: 3, done: 2, cached: 0, duplicate: 1, failed: 0, pending: 0 });
    expect(first.report.entries.map((entry) => entry.status)).toEqual(["done", "done", "duplicate"]);
    expect(first.report.entries[2]!.game).toBe("game-a");
    expect(validateProcessQueueReport(first.report)).toEqual(first.report);
    expect(first.cache.records).toHaveLength(2);

    const second = await runProcessQueue({ mode: "exact", jobs: 2, entries, cache: first.cache }, deps);
    expect(calls).toBe(2);
    expect(second.report.summary).toEqual({ total: 3, done: 0, cached: 3, duplicate: 0, failed: 0, pending: 0 });

    const forced = await runProcessQueue({ mode: "exact", jobs: 2, force: true, entries, cache: first.cache }, deps);
    expect(calls).toBe(4);
    expect(forced.report.summary.done).toBe(2);
    expect(forced.report.summary.duplicate).toBe(1);
  });

  it("treats stale cache outputs as misses, does not cache failures, and retries them on next run", async () => {
    const entries = [input("roms/a.gen", bytes(1)), input("roms/b.gen", bytes(2))];
    const runCalls: string[] = [];
    let bShouldFail = true;
    const deps = {
      resolveGame: (entry: ProcessQueueInputEntry) => (entry.id.includes("/a") ? "game-a" : "game-b"),
      runTask: async (_entry: ProcessQueueInputEntry, ctx: ProcessQueueRunContext) => {
        runCalls.push(ctx.game);
        if (ctx.game === "game-b" && bShouldFail) throw new Error("boom " + "x".repeat(1200));
        return { game: ctx.game, outputs: outputsFor(ctx.game) };
      },
      isCacheOutputValid: async (record: ProcessQueueCacheRecord) => record.game === "game-a",
    };
    const first = await runProcessQueue({ mode: "exact", jobs: 1, entries }, deps);
    expect(first.report.entries[0]!.status).toBe("done");
    expect(first.report.entries[1]!.status).toBe("failed");
    expect(first.report.entries[1]!.error!.length).toBeLessThanOrEqual(1024);
    expect(first.report.entries[1]!.error).toContain("boom");
    expect(first.cache.records.map((record) => record.game)).toEqual(["game-a"]);

    bShouldFail = false;
    const second = await runProcessQueue({ mode: "exact", jobs: 2, entries, cache: first.cache }, deps);
    expect(second.report.entries[0]!.status).toBe("cached");
    expect(second.report.entries[1]!.status).toBe("done");
    expect(runCalls).toEqual(["game-a", "game-b", "game-b"]);
  });

  it("dry-run marks cached entries and leaves uncached ones pending without running tasks", async () => {
    const rom = bytes(7, 7);
    const entries = [input("roms/a.gen", rom), input("roms/b.gen", bytes(8))];
    const cached = cacheRecord(rom, "game-a");
    const cache: ProcessQueueCache = { ...createEmptyProcessQueueCache(), records: [cached] };
    let calls = 0;
    const deps = {
      resolveGame: (entry: ProcessQueueInputEntry) => (entry.id.includes("/a") ? "game-a" : "game-b"),
      runTask: async (_entry: ProcessQueueInputEntry, ctx: ProcessQueueRunContext) => {
        calls += 1;
        return { game: ctx.game, outputs: outputsFor(ctx.game) };
      },
      isCacheOutputValid: async () => true,
    };
    const dry = await runProcessQueue({ mode: "exact", jobs: 2, dryRun: true, entries, cache }, deps);
    expect(calls).toBe(0);
    expect(dry.report.entries.map((entry) => entry.status)).toEqual(["cached", "pending"]);
    expect(dry.report.config.dryRun).toBe(true);

    const forced = await runProcessQueue({ mode: "exact", jobs: 2, dryRun: true, force: true, entries, cache }, deps);
    expect(forced.report.entries.map((entry) => entry.status)).toEqual(["pending", "pending"]);
    expect(forced.cache.records).toHaveLength(1);
  });

  it("stops scheduling after abort, keeps unfinished entries pending, and resumes from cache", async () => {
    const entries = [input("roms/a.gen", bytes(1)), input("roms/b.gen", bytes(2)), input("roms/c.gen", bytes(3))];
    const controller = new AbortController();
    const firstCalls: string[] = [];
    const deps = {
      resolveGame: (entry: ProcessQueueInputEntry) => `game-${entry.id.slice(-5, -4)}`,
      runTask: async (_entry: ProcessQueueInputEntry, ctx: ProcessQueueRunContext) => {
        firstCalls.push(ctx.game);
        return { game: ctx.game, outputs: outputsFor(ctx.game) };
      },
      isCacheOutputValid: async () => true,
      onProgress: () => {
        if (!controller.signal.aborted) controller.abort();
      },
    };
    const interrupted = await runProcessQueue({ mode: "exact", jobs: 1, entries, signal: controller.signal }, deps);
    expect(firstCalls).toEqual(["game-a"]);
    expect(interrupted.report.summary).toEqual({ total: 3, done: 1, cached: 0, duplicate: 0, failed: 0, pending: 2 });
    expect(interrupted.cache.records).toHaveLength(1);
    expect(validateProcessQueueReport(interrupted.report)).toEqual(interrupted.report);

    const resumedCalls: string[] = [];
    const resumed = await runProcessQueue(
      { mode: "exact", jobs: 2, entries, cache: interrupted.cache },
      {
        ...deps,
        runTask: async (_entry, ctx) => {
          resumedCalls.push(ctx.game);
          return { game: ctx.game, outputs: outputsFor(ctx.game) };
        },
        onProgress: undefined,
      },
    );
    expect(resumed.report.summary).toEqual({ total: 3, done: 2, cached: 1, duplicate: 0, failed: 0, pending: 0 });
    expect(firstCalls).toEqual(["game-a"]);
    expect(resumedCalls.sort()).toEqual(["game-b", "game-c"]);
  });

  it("marks a second different ROM claiming the same game id as failed collision, and reports load errors", async () => {
    const entries: ProcessQueueInputEntry[] = [
      input("roms/a.gen", bytes(1)),
      input("roms/b.gen", bytes(2)),
      { id: "roms/bad.gen", romPath: "roms/bad.gen", loadError: "ROM file is empty" },
    ];
    const ran: string[] = [];
    const result = await runProcessQueue(
      { mode: "exact", jobs: 2, entries },
      {
        resolveGame: () => "same-game",
        runTask: async (entry, ctx) => {
          ran.push(entry.id);
          return { game: ctx.game, outputs: outputsFor(ctx.game) };
        },
        isCacheOutputValid: async () => true,
      },
    );
    expect(ran).toEqual(["roms/a.gen"]);
    expect(result.report.entries[0]!.status).toBe("done");
    expect(result.report.entries[1]!.status).toBe("failed");
    expect(result.report.entries[1]!.error).toContain("game id collision");
    expect(result.report.entries[2]!.status).toBe("failed");
    expect(result.report.entries[2]!.error).toContain("empty");
    expect(result.report.entries[2]!.rom).toEqual({ size: 0, sha256: "0".repeat(64) });
    expect(result.report.entries[2]!.game).toBeNull();
  });

  it("ignores a cache written by another pipeline version instead of failing", async () => {
    const rom = bytes(1, 2);
    const sha = sha256(rom);
    const oldCache: ProcessQueueCache = {
      ...createEmptyProcessQueueCache(),
      pipelineVersion: PROCESS_QUEUE_PIPELINE_VERSION + 1,
      records: [
        {
          cacheKey: processQueueCacheKey(sha, "exact", "game-a", PROCESS_QUEUE_PIPELINE_VERSION + 1),
          romSha256: sha,
          mode: "exact",
          game: "game-a",
          outputs: outputsFor("game-a"),
        },
      ],
    };
    let calls = 0;
    const result = await runProcessQueue(
      { mode: "exact", entries: [input("roms/a.gen", rom)], cache: oldCache },
      {
        resolveGame: () => "game-a",
        runTask: async (_entry, ctx) => {
          calls += 1;
          return { game: ctx.game, outputs: outputsFor(ctx.game) };
        },
        isCacheOutputValid: async () => true,
      },
    );
    expect(calls).toBe(1);
    expect(result.report.entries[0]!.status).toBe("done");
    expect(result.cache.pipelineVersion).toBe(PROCESS_QUEUE_PIPELINE_VERSION);
    expect(result.cache.records[0]!.cacheKey).toBe(processQueueCacheKey(sha, "exact", "game-a"));
  });

  it("rejects invalid options and duplicate entry ids without running tasks", async () => {
    const deps = {
      resolveGame: () => "game-a",
      runTask: async () => ({ game: "game-a", outputs: outputsFor("game-a") }),
      isCacheOutputValid: async () => true,
    };
    await expect(runProcessQueue({ mode: "exact", jobs: 0, entries: [] }, deps)).rejects.toBeInstanceOf(ProcessQueueError);
    await expect(runProcessQueue({ mode: "exact", jobs: PROCESS_QUEUE_MAX_JOBS + 1, entries: [] }, deps)).rejects.toThrow(
      /jobs/,
    );
    await expect(
      runProcessQueue({ mode: "exact", entries: [input("roms/a.gen", bytes(1)), input("roms/a.gen", bytes(2))] }, deps),
    ).rejects.toThrow(/duplicate entry id/);
    let called = 0;
    const trackingDeps = { ...deps, runTask: async () => { called += 1; return { game: "game-a", outputs: outputsFor("game-a") }; } };
    await expect(
      runProcessQueue({ mode: "exact", entries: [{ id: "../escape.gen", romPath: "../escape.gen", rom: bytes(1) }] }, trackingDeps),
    ).rejects.toThrow(/safe workspace-relative path/);
    await expect(
      runProcessQueue({ mode: "exact", entries: [{ id: "roms/a.gen", romPath: "roms\\a.gen", rom: bytes(1) }] }, trackingDeps),
    ).rejects.toThrow(/unsafe romPath/);
    expect(called).toBe(0);
  });
});

describe("game-identity", () => {
  it("decodes the ROM header name with the same 7-bit ASCII rules as RomParserTool and resolves slug", async () => {
    const rom = new Uint8Array(0x200).fill(0x20);
    const name = "TEST \u00c9 ROM";
    for (let index = 0; index < name.length; index++) {
      const code = name.charCodeAt(index);
      rom[0x120 + index] = code === 0x00c9 ? 0xc9 : code & 0x7f;
    }
    expect(romHeaderName(rom)).toBe("TEST I ROM");
    const maskedZero = new Uint8Array(0x200).fill(0x20);
    maskedZero[0x120] = 0x41;
    maskedZero[0x121] = 0x80;
    maskedZero[0x122] = 0x42;
    expect(romHeaderName(maskedZero)).toBe("AB");
    const identity = await resolveGameIdentityForRom({
      romBytes: rom,
      absRomPath: "/tmp/roms/whatever.gen",
      workspaceRoot: "/tmp/nonexistent-workspace",
      configEntries: [],
    });
    expect(identity.game).toBe("test-i-rom");
  });
});

describe("discoverProcessQueueInputs", () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "agr-queue-"));
    fs.mkdirSync(path.join(root, "roms", "nested"), { recursive: true });
  });
  afterEach(() => {
    removeDirQuietly(root);
  });

  it("scans deterministically with extension filter, explicit paths, and load errors", async () => {
    fs.writeFileSync(path.join(root, "roms", "b.BIN"), Buffer.from([2]));
    fs.writeFileSync(path.join(root, "roms", "nested", "a.gen"), Buffer.from([1, 1]));
    fs.writeFileSync(path.join(root, "roms", "ignored.txt"), Buffer.from([9]));
    fs.writeFileSync(path.join(root, "roms", "empty.smd"), Buffer.alloc(0));
    fs.writeFileSync(path.join(root, "extra.md"), Buffer.from([3, 3, 3]));

    const scanned = await discoverProcessQueueInputs({ workspaceRoot: root, romPaths: [path.join(root, "extra.md")] });
    expect(scanned.map((entry) => entry.id)).toEqual([
      "extra.md",
      "roms/b.BIN",
      "roms/empty.smd",
      "roms/nested/a.gen",
    ]);
    expect(scanned.find((entry) => entry.id === "roms/empty.smd")?.loadError).toContain("empty");
    expect(scanned.find((entry) => entry.id === "extra.md")?.rom).toEqual(Uint8Array.from([3, 3, 3]));

    const limited = await discoverProcessQueueInputs({
      workspaceRoot: root,
      scan: false,
      romPaths: [path.join(root, "roms/nested/a.gen")],
      maxRomBytes: 1,
    });
    expect(limited).toHaveLength(1);
    expect(limited[0]!.loadError).toContain("too large");
  });

  it("rejects explicit paths outside workspace or missing, and returns empty when nothing found", async () => {
    await expect(discoverProcessQueueInputs({ workspaceRoot: root, romPaths: ["../outside.gen"] })).rejects.toThrow(
      /inside workspace|not found/,
    );
    await expect(discoverProcessQueueInputs({ workspaceRoot: root, romPaths: ["missing.gen"] })).rejects.toThrow(/not found/);
    expect(await discoverProcessQueueInputs({ workspaceRoot: root, scan: false })).toEqual([]);
  });

  it("rejects a symlinked workspace/roms root inside workspace", async () => {
    const realRoms = path.join(root, "real-roms");
    fs.mkdirSync(realRoms, { recursive: true });
    fs.writeFileSync(path.join(realRoms, "x.gen"), Buffer.from([1]));
    fs.rmSync(path.join(root, "roms"), { recursive: true, force: true });
    try {
      fs.symlinkSync(realRoms, path.join(root, "roms"), process.platform === "win32" ? "junction" : "dir");
    } catch {
      return;
    }
    await expect(discoverProcessQueueInputs({ workspaceRoot: root })).rejects.toThrow(/must not be a symlink/);
  });
});

describe("CLI process-all", () => {
  let ws: ReturnType<typeof makeTmpWorkspace>;
  let prev: string | undefined;

  beforeEach(() => {
    ws = makeTmpWorkspace();
    prev = process.env.WORKSPACE_PATH;
    process.env.WORKSPACE_PATH = ws.root;
  });

  afterEach(() => {
    ws.cleanup();
    prev === undefined ? delete process.env.WORKSPACE_PATH : (process.env.WORKSPACE_PATH = prev);
  });

  function runCli(args: string[]) {
    return spawnSync(process.execPath, [distEntry, "process-all", ...args], {
      cwd: repoRoot,
      env: { ...process.env, WORKSPACE_PATH: ws.root, OPENAI_API_KEY: "" },
      encoding: "utf-8",
      timeout: 120000,
    });
  }

  it(
    "builds exact core for a ROM, caches by hash on rerun, invalidates missing outputs and supports force/dry-run",
    () => {
      const reportRel = "extracted/queue/report.json";
      const cacheRel = "extracted/queue/cache.json";
      const first = runCli(["--mode", "exact", "--jobs", "2", "--no-scan", "--rom", ws.romPath]);
      expect(first.status, first.stderr).toBe(0);
      expect(first.stdout).toContain("done 1");
      const reportPath = path.join(ws.root, reportRel);
      const report = parseProcessQueueReportJson(fs.readFileSync(reportPath, "utf-8"));
      expect(report.config).toEqual({ mode: "exact", jobs: 2, force: false, dryRun: false });
      expect(report.entries).toHaveLength(1);
      expect(report.entries[0]!.status).toBe("done");
      expect(report.entries[0]!.game).toBe("test-rom-domestic");
      expect(report.entries[0]!.outputs).toEqual([
        "extracted/test-rom-domestic/core/exact-core.json",
        "extracted/test-rom-domestic/core/linked-core.json",
        "extracted/test-rom-domestic/core/program.linked.json",
        "extracted/test-rom-domestic/core/program.linked.ts",
        "extracted/test-rom-domestic/core/program.linked.wasm",
        "extracted/test-rom-domestic/core/program.linked.rom",
      ]);
      for (const output of report.entries[0]!.outputs) {
        expect(fs.existsSync(path.join(ws.root, output))).toBe(true);
      }
      const cache = parseProcessQueueCacheJson(fs.readFileSync(path.join(ws.root, cacheRel), "utf-8"));
      expect(cache.records).toHaveLength(1);
      expect(cache.pipelineVersion).toBe(PROCESS_QUEUE_PIPELINE_VERSION);

      const second = runCli(["--mode", "exact", "--no-scan", "--rom", ws.romPath]);
      expect(second.status, second.stderr).toBe(0);
      expect(second.stdout).toContain("cached 1");
      const secondReport = parseProcessQueueReportJson(fs.readFileSync(reportPath, "utf-8"));
      expect(secondReport.entries[0]!.status).toBe("cached");

      fs.rmSync(path.join(ws.root, "extracted/test-rom-domestic/core/program.linked.wasm"));
      const invalidated = runCli(["--mode", "exact", "--no-scan", "--rom", ws.romPath]);
      expect(invalidated.status, invalidated.stderr).toBe(0);
      expect(invalidated.stdout).toContain("done 1");
      expect(fs.existsSync(path.join(ws.root, "extracted/test-rom-domestic/core/program.linked.wasm"))).toBe(true);

      const dry = runCli(["--mode", "exact", "--no-scan", "--rom", ws.romPath, "--dry-run", "--force"]);
      expect(dry.status, dry.stderr).toBe(0);
      const dryReport = parseProcessQueueReportJson(fs.readFileSync(reportPath, "utf-8"));
      expect(dryReport.entries[0]!.status).toBe("pending");
      expect(dryReport.config.dryRun).toBe(true);
    },
    120000,
  );

  it("invalidates cache when outputs belong to another ROM of the same game or core manifests are corrupted", () => {
    const original = fs.readFileSync(ws.romPath);
    const first = runCli(["--mode", "exact", "--no-scan", "--rom", ws.romPath]);
    expect(first.status, first.stderr).toBe(0);
    expect(first.stdout).toContain("done 1");

    const modified = Buffer.from(original);
    modified[0x300] = (modified[0x300]! ^ 0xff) & 0xff;
    fs.writeFileSync(ws.romPath, modified);
    const other = runCli(["--mode", "exact", "--no-scan", "--rom", ws.romPath]);
    expect(other.status, other.stderr).toBe(0);
    expect(other.stdout).toContain("done 1");
    expect(other.stdout).toContain("test-rom-domestic");

    // Возврат к исходному ROM: outputs/ за тем же game уже перезаписаны другим ROM.
    fs.writeFileSync(ws.romPath, original);
    const restored = runCli(["--mode", "exact", "--no-scan", "--rom", ws.romPath]);
    expect(restored.status, restored.stderr).toBe(0);
    expect(restored.stdout).toContain("done 1");

    const cached = runCli(["--mode", "exact", "--no-scan", "--rom", ws.romPath]);
    expect(cached.status, cached.stderr).toBe(0);
    expect(cached.stdout).toContain("cached 1");

    fs.writeFileSync(path.join(ws.root, "extracted/test-rom-domestic/core/linked-core.json"), "{}");
    const corrupted = runCli(["--mode", "exact", "--no-scan", "--rom", ws.romPath]);
    expect(corrupted.status, corrupted.stderr).toBe(0);
    expect(corrupted.stdout).toContain("done 1");
  });

  it("shows empty errors and path-guard failures with exit code 1", () => {
    const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), "agr-queue-empty-"));
    try {
      fs.mkdirSync(path.join(emptyDir, "roms"), { recursive: true });
      const none = spawnSync(process.execPath, [distEntry, "process-all"], {
        cwd: repoRoot,
        env: { ...process.env, WORKSPACE_PATH: emptyDir, OPENAI_API_KEY: "" },
        encoding: "utf-8",
      });
      expect(none.status).toBe(1);
      expect(none.stderr).toContain("no ROM files found");
    } finally {
      removeDirQuietly(emptyDir);
    }
    const bad = runCli(["--no-scan", "--rom", path.join(ws.root, "..", "outside.gen")]);
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain("Process queue failed");
    const badOption = runCli(["--unknown"]);
    expect(badOption.status).toBe(1);
    expect(badOption.stderr).toContain("unknown option");
  });

  it("ignores a cache from an older pipeline version with a warning instead of failing", () => {
    const romSha = sha256(fs.readFileSync(ws.romPath));
    const oldVersion = PROCESS_QUEUE_PIPELINE_VERSION + 7;
    const oldCache: ProcessQueueCache = {
      schemaVersion: 1,
      format: "process-queue-cache",
      source: { engine: "ai-gen-reverser", version: "0.0.1" },
      pipelineVersion: oldVersion,
      records: [
        {
          cacheKey: processQueueCacheKey(romSha, "exact", "test-rom-domestic", oldVersion),
          romSha256: romSha,
          mode: "exact",
          game: "test-rom-domestic",
          outputs: ["extracted/test-rom-domestic/core/exact-core.json"],
        },
      ],
    };
    const cachePath = path.join(ws.root, "extracted/queue/cache.json");
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    fs.writeFileSync(cachePath, stringifyProcessQueueCache(oldCache));

    const run = runCli(["--mode", "exact", "--no-scan", "--rom", ws.romPath]);
    expect(run.status, run.stderr).toBe(0);
    expect(run.stderr).toContain("differs from");
    expect(run.stdout).toContain("done 1");
    const updated = parseProcessQueueCacheJson(fs.readFileSync(cachePath, "utf-8"));
    expect(updated.pipelineVersion).toBe(PROCESS_QUEUE_PIPELINE_VERSION);
    expect(updated.records[0]!.cacheKey).toBe(processQueueCacheKey(romSha, "exact", "test-rom-domestic"));
  });

  it("supports custom output/cache paths and rejects bad paths or corrupt cache", () => {
    const custom = runCli([
      "--mode",
      "exact",
      "--no-scan",
      "--rom",
      ws.romPath,
      "--output",
      "extracted/queue/custom-report.json",
      "--cache",
      "extracted/queue/custom-cache.json",
    ]);
    expect(custom.status, custom.stderr).toBe(0);
    expect(fs.existsSync(path.join(ws.root, "extracted/queue/custom-report.json"))).toBe(true);
    expect(fs.existsSync(path.join(ws.root, "extracted/queue/custom-cache.json"))).toBe(true);
    expect(fs.existsSync(path.join(ws.root, "extracted/queue/report.json"))).toBe(false);

    const samePath = runCli([
      "--mode",
      "exact",
      "--dry-run",
      "--no-scan",
      "--rom",
      ws.romPath,
      "--output",
      "extracted/queue/same.json",
      "--cache",
      path.join(ws.root, "extracted/queue/same.json"),
    ]);
    expect(samePath.status).toBe(1);
    expect(samePath.stderr).toContain("must point to different files");

    const nonJson = runCli(["--dry-run", "--output", "extracted/queue/report.txt"]);
    expect(nonJson.status).toBe(1);
    expect(nonJson.stderr).toContain("must end with .json");

    const dirTarget = path.join(ws.root, "extracted/queue/dir-cache.json");
    fs.mkdirSync(dirTarget, { recursive: true });
    const dirRun = runCli(["--dry-run", "--cache", "extracted/queue/dir-cache.json"]);
    expect(dirRun.status).toBe(1);
    expect(dirRun.stderr).toContain("regular file");

    const brokenCache = path.join(ws.root, "extracted/queue/broken-cache.json");
    fs.mkdirSync(path.dirname(brokenCache), { recursive: true });
    fs.writeFileSync(brokenCache, "{not json");
    const broken = runCli(["--dry-run", "--cache", "extracted/queue/broken-cache.json"]);
    expect(broken.status).toBe(1);
    expect(broken.stderr).toContain("Process queue failed");
  });

  it.skipIf(!hasRadare2())(
    "runs --mode remake (extract-all), keeps cache separate from exact, and invalidates missing core artifacts",
    () => {
      prepareExtractAllWorkspace(ws);
      const exact = runCli(["--mode", "exact", "--no-scan", "--rom", ws.romPath]);
      expect(exact.status, exact.stderr).toBe(0);

      const remake = runCli(["--mode", "remake", "--no-scan", "--rom", ws.romPath]);
      expect(remake.status, remake.stderr).toBe(0);
      expect(remake.stdout).toContain("done 1");
      const reportPath = path.join(ws.root, "extracted/queue/report.json");
      const report = parseProcessQueueReportJson(fs.readFileSync(reportPath, "utf-8"));
      expect(report.config.mode).toBe("remake");
      expect(report.entries[0]!.status).toBe("done");
      expect(report.entries[0]!.game).toBe("test-all");
      expect(report.entries[0]!.outputs).toContain("extracted/test-all/remake/pack.json");
      expect(fs.existsSync(path.join(ws.root, "extracted/test-all/remake/pack.json"))).toBe(true);
      const cache = parseProcessQueueCacheJson(
        fs.readFileSync(path.join(ws.root, "extracted/queue/cache.json"), "utf-8"),
      );
      expect(cache.records).toHaveLength(2);

      const again = runCli(["--mode", "remake", "--no-scan", "--rom", ws.romPath]);
      expect(again.status, again.stderr).toBe(0);
      expect(again.stdout).toContain("cached 1");

      fs.rmSync(path.join(ws.root, "extracted/test-all/core/program.linked.wasm"));
      const invalid = runCli(["--mode", "remake", "--no-scan", "--rom", ws.romPath]);
      expect(invalid.status, invalid.stderr).toBe(0);
      expect(invalid.stdout).toContain("done 1");
      expect(fs.existsSync(path.join(ws.root, "extracted/test-all/core/program.linked.wasm"))).toBe(true);
    },
    180000,
  );
});
