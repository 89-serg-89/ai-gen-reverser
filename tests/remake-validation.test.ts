// Этап 7.7: дифференциальная валидация и регрессии браузерного ремейка.
// Headless-прогон реального IIFE-бандла в node:vm (DOM/Canvas/Image/RAF моки),
// сравнение с записанной трассой эталона, golden-скриншотами и аудио-событиями,
// аудит пака (ROM/сеть/бюджеты), сверка логики с M68k-эмулятором.

import { describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";
import {
  auditRemakePack,
  compareReplayTraces,
  computeReplayTraceHash,
  findExternalUrlReferences,
  formatGameEvent,
  recordGameReplay,
  summarizeGameEvents,
  REPLAY_TRACE_SCHEMA_VERSION,
} from "@ai-gen-reverser/runtime/core/remake-validation.js";
import {
  parseLogicProgramJson,
  parseRemakePackJson,
} from "@ai-gen-reverser/contracts/remake-pack.js";
import { GameRuntime, type GameEvent } from "@ai-gen-reverser/runtime/remake/game-runtime.js";
import { createDuneSlice } from "@ai-gen-reverser/runtime/games/dune/index.js";
import {
  buildSyntheticRemakeFixture,
  SYNTHETIC_DEMO_SCRIPT,
  SYNTHETIC_PROGRAM,
} from "./helpers/remake-fixture.js";
import { startHeadlessRemake } from "./helpers/headless-remake.js";
import { SYNTHETIC_REMAKE_GOLDEN } from "./helpers/remake-golden.js";
import { RemakeLogicRuntime } from "@ai-gen-reverser/runtime/core/remake-logic.js";
import { GameLogicBridge } from "@ai-gen-reverser/runtime/remake/logic-bridge.js";
import { runM68kEmulator } from "@ai-gen-reverser/runtime/core/m68k-emulator.js";
import { INPUT_A, INPUT_RIGHT } from "@ai-gen-reverser/runtime/remake/input.js";
import { REPO_WORKSPACE } from "./helpers/fixture-rom.js";

function referenceTrace() {
  const fixture = buildSyntheticRemakeFixture();
  const slice = createDuneSlice({
    pack: fixture.pack,
    gameplay: fixture.gameplay,
    levelAssets: new Map([[fixture.level.id, fixture.level]]),
  });
  const runtime = new GameRuntime(slice);
  const trace = recordGameReplay(runtime, SYNTHETIC_DEMO_SCRIPT, { stopOnTerminal: true });
  return { fixture, runtime, trace };
}

function tinyRom(codeHex: string, size = 0x400): Buffer {
  const rom = Buffer.alloc(size);
  Buffer.from(codeHex, "hex").copy(rom, 0x200);
  return rom;
}

describe("Этап 7.7: запись/сравнение трасс реплея", () => {
  it("recordGameReplay детерминирован, hash воспроизводим, формат событий стабилен", () => {
    const fixture = buildSyntheticRemakeFixture();
    const slice = createDuneSlice({
      pack: fixture.pack,
      gameplay: fixture.gameplay,
      levelAssets: new Map([[fixture.level.id, fixture.level]]),
    });
    const first = recordGameReplay(new GameRuntime(slice), SYNTHETIC_DEMO_SCRIPT, {
      stopOnTerminal: true,
    });
    const second = recordGameReplay(new GameRuntime(slice), SYNTHETIC_DEMO_SCRIPT, {
      stopOnTerminal: true,
    });
    expect(first.schemaVersion).toBe(REPLAY_TRACE_SCHEMA_VERSION);
    expect(first.game).toBe("dune");
    expect(first.stoppedEarly).toBe(true);
    expect(first.steps).toBe(SYNTHETIC_REMAKE_GOLDEN.steps);
    expect(first.frames).toHaveLength(SYNTHETIC_REMAKE_GOLDEN.steps);
    expect(first.hash).toBe(SYNTHETIC_REMAKE_GOLDEN.traceHash);
    expect(first.eventSummary).toEqual(SYNTHETIC_REMAKE_GOLDEN.eventSummary);
    expect(first.finalSnapshot.phase).toBe("victory");
    expect(first.finalSnapshot.enemiesLeft).toBe(0);

    const comparison = compareReplayTraces(first, second);
    expect(comparison.equal).toBe(true);
    expect(comparison.hashEqual).toBe(true);
    expect(comparison.differences).toEqual([]);

    // Сериализация/десериализация не меняет hash.
    const restored = JSON.parse(JSON.stringify(first)) as typeof first;
    expect(computeReplayTraceHash(restored)).toBe(first.hash);
    expect(compareReplayTraces(first, restored).equal).toBe(true);

    // Отличающийся ввод ловится сравнением трасс.
    const other = recordGameReplay(new GameRuntime(slice), [
      { frames: 2, input: 0 },
      { frames: 1, input: INPUT_RIGHT },
      { frames: 1, input: INPUT_RIGHT | INPUT_A },
      { frames: 40, input: INPUT_RIGHT | INPUT_A },
    ]);
    const diff = compareReplayTraces(first, other);
    expect(diff.equal).toBe(false);
    expect(diff.hashEqual).toBe(false);
    expect(diff.differences.length).toBeGreaterThan(0);
    expect(diff.differences[0].path).toMatch(/steps|frames|script/);

    // Лимит различий соблюдается.
    const limited = compareReplayTraces(first, other, { maxDifferences: 3 });
    expect(limited.differences).toHaveLength(3);

    // Формат/сводка событий.
    const sample: GameEvent[] = [
      { type: "music", id: "theme" },
      { type: "sfx", id: "shot" },
      { type: "phase", phase: "title", previous: "boot" },
      { type: "victory", condition: "defeatEnemies" },
      { type: "defeat", reason: "timeout" },
      { type: "shot", entityId: "player" },
      { type: "entityDefeated", entityId: "raider", faction: "enemy" },
    ];
    expect(sample.map(formatGameEvent)).toEqual([
      "music:theme",
      "sfx:shot",
      "phase:boot>title",
      "victory:defeatEnemies",
      "defeat:timeout",
      "shot:player",
      "defeated:raider:enemy",
    ]);
    expect(Object.keys(summarizeGameEvents(sample))).toEqual(
      [...Object.keys(summarizeGameEvents(sample))].sort(),
    );
    expect(summarizeGameEvents(sample)["music:theme"]).toBe(1);
  });
});

describe("Этап 7.7: аудит Remake Pack (ROM/сеть/бюджеты)", () => {
  it("принимает синтетический пак и считает размеры", () => {
    const fixture = buildSyntheticRemakeFixture();
    const audit = auditRemakePack(fixture.pack, fixture.assets);
    expect(audit.ok).toBe(true);
    expect(audit.errors).toEqual([]);
    expect(audit.warnings).toEqual([]);
    expect(audit.stats.packJsonBytes).toBe(SYNTHETIC_REMAKE_GOLDEN.packJsonBytes);
    expect(audit.stats.declaredAssetCount).toBe(10);
    expect(audit.stats.presentAssetCount).toBe(10);
    expect(audit.stats.totalAssetBytes).toBe(SYNTHETIC_REMAKE_GOLDEN.totalAssetBytes);
    expect(audit.stats.missingAssets).toEqual([]);
    expect(audit.stats.assets.map((asset) => asset.path)).toContain("assets/levels/arena.json");
  });

  it("ловит отсутствующие ассеты, ROM-сигнатуры, внешние URL и ROM-поля", () => {
    const fixture = buildSyntheticRemakeFixture();
    const missing = new Map(fixture.assets);
    missing.delete("assets/levels/arena.json");
    const missingAudit = auditRemakePack(fixture.pack, missing);
    expect(missingAudit.ok).toBe(false);
    expect(missingAudit.stats.missingAssets).toEqual(["assets/levels/arena.json"]);
    expect(missingAudit.errors.join("\n")).toMatch(/missing from bundle/);

    const withRom = new Map(fixture.assets);
    withRom.set("assets/graphics/palette.json", Buffer.from("SEGA GENESIS header"));
    const romAudit = auditRemakePack(fixture.pack, withRom);
    expect(romAudit.ok).toBe(false);
    expect(romAudit.errors.join("\n")).toMatch(/ROM signature 'SEGA GENESIS'/);

    const withUrl = new Map(fixture.assets);
    withUrl.set(
      "assets/logic/program.json",
      Buffer.from(JSON.stringify({ ...SYNTHETIC_PROGRAM, warnings: ["see https://example.com/x"] })),
    );
    const urlAudit = auditRemakePack(fixture.pack, withUrl);
    expect(urlAudit.ok).toBe(false);
    expect(urlAudit.errors.join("\n")).toMatch(/external URL reference 'https:\/\/example.com\/x'/);

    const unicodeUrl = new Map(fixture.assets);
    unicodeUrl.set(
      "assets/gameplay/gameplay.json",
      Buffer.from('{"url":"http://evil.test/a"}'),
    );
    expect(auditRemakePack(fixture.pack, unicodeUrl).errors.join("\n")).toMatch(/evil\.test/);

    const withRomPath = {
      ...fixture.pack,
      romPath: "roms/dune/game.gen",
    } as unknown as typeof fixture.pack;
    const pathAudit = auditRemakePack(withRomPath, fixture.assets);
    expect(pathAudit.ok).toBe(false);
    expect(pathAudit.errors.join("\n")).toMatch(/ROM path/);

    // Лишний ассет в хранилище — только warning.
    const extra = new Map(fixture.assets);
    extra.set("assets/extra.bin", Buffer.from("unused"));
    const extraAudit = auditRemakePack(fixture.pack, extra);
    expect(extraAudit.ok).toBe(true);
    expect(extraAudit.warnings.join("\n")).toMatch(/undeclared asset 'assets\/extra\.bin'/);

    // Внешние URL в самом JSON пака.
    const packWithUrl = {
      ...fixture.pack,
      warnings: ["https://example.org/remake"],
    } as unknown as typeof fixture.pack;
    expect(auditRemakePack(packWithUrl, fixture.assets).errors.join("\n")).toMatch(
      /pack JSON contains external URL/,
    );
  });

  it("соблюдает настраиваемые бюджеты размеров", () => {
    const fixture = buildSyntheticRemakeFixture();
    const tooSmall = auditRemakePack(fixture.pack, fixture.assets, {
      budgets: {
        maxPackJsonBytes: 100,
        maxTotalAssetBytes: 100,
        maxAssetBytes: 100,
      },
    });
    expect(tooSmall.ok).toBe(false);
    const errors = tooSmall.errors.join("\n");
    expect(errors).toMatch(/pack\.json is .* exceeds budget 100/);
    expect(errors).toMatch(/asset 'assets\/graphics\/title\.png'.*exceeds per-asset budget 100/);
    expect(errors).toMatch(/total asset size .* exceeds budget 100/);
    expect(auditRemakePack(fixture.pack, fixture.assets, { budgets: { maxPackJsonBytes: 10 } }).ok).toBe(false);
    expect(() =>
      auditRemakePack(fixture.pack, fixture.assets, { budgets: { maxPackJsonBytes: 0 } }),
    ).toThrow(/budget/);
  });
});

describe("Этап 7.7: headless-прогон браузерного рантайма (синтетический срез)", () => {
  it("исполняет IIFE-бандл в VM, проходит демо до победы и совпадает с эталонной трассой/скриншотами", async () => {
    const { fixture, trace } = referenceTrace();
    const startedAt = performance.now();
    const headless = await startHeadlessRemake({
      bundle: { pack: fixture.pack, assets: fixture.assetDataUrls },
      search: "?demo=1",
    });
    const bootMs = performance.now() - startedAt;
    try {
      // Бюджет загрузки/сборки в CI с запасом.
      expect(bootMs).toBeLessThan(30000);
      expect(headless.getError()).toBe("");
      expect(headless.pendingFrames()).toBe(1);
      expect(headless.warnings.join("\n")).toMatch(/WebAudio недоступен/);
      expect(headless.requests.fetches).toEqual([]);
      expect(headless.requests.images.length).toBeGreaterThan(0);
      expect(headless.requests.images.every((url) => url.startsWith("data:image/png;base64,"))).toBe(
        true,
      );

      // В бандле нет внешних URL; размер бандла в разумном бюджете.
      expect(findExternalUrlReferences(headless.code)).toEqual([]);
      expect(headless.code.length).toBeLessThan(1_000_000);

      const runStartedAt = performance.now();
      const run = headless.runUntilTerminal({ maxFrames: 400 });
      expect(performance.now() - runStartedAt).toBeLessThan(30000);
      expect(run.reachedTerminal).toBe(true);
      expect(run.finalSnapshot.phase).toBe("victory");
      expect(run.fixedSteps).toBe(SYNTHETIC_REMAKE_GOLDEN.steps);
      expect(run.frames).toHaveLength(SYNTHETIC_REMAKE_GOLDEN.steps);
      // Один fixed-step на кадр (детерминированный delta 1/60 c).
      expect(run.frames.every((frame, index) => frame.fixedSteps === index + 1)).toBe(true);
      expect(run.traceFrames).toEqual(trace.frames);
      expect(run.events).toEqual(trace.events);
      expect(run.finalSnapshot).toEqual(trace.finalSnapshot);
      expect(summarizeGameEvents(run.events)).toEqual(SYNTHETIC_REMAKE_GOLDEN.eventSummary);
      expect(run.screenshots).toEqual(SYNTHETIC_REMAKE_GOLDEN.screenshots);
      expect(run.screenshots.map((shot) => shot.phase)).toEqual(["title", "menu", "level", "victory"]);
      expect(run.screenshots.every((shot) => /^[0-9a-f]{16}$/.test(shot.hash))).toBe(true);
      // Скриншот заглавного экрана отличается от кадра уровня (реально рисуются разные сцены).
      expect(run.screenshots[0].hash).not.toBe(run.screenshots[2].hash);

      const status = headless.getStatus();
      expect(status).toContain("Phase: victory (demo)");
      expect(status).toContain("Enemies: 0");
      expect(status).toContain("Logic:");
      expect(status).toContain("Audio: mainTheme");
      expect(status).toContain("Fixed steps: 58");

      const logicState = JSON.parse(JSON.stringify(headless.debug().getLogicState())) as {
        calls: number;
        lastStopReason: string | null;
        inputEntry?: string;
      };
      expect(logicState.calls).toBeGreaterThan(0);
      expect(logicState.lastStopReason).toBe("returned");
      expect(logicState.inputEntry).toBe("readInput");

      const audioState = JSON.parse(JSON.stringify(headless.debug().getAudioState())) as {
        musicSongId: string | null;
        activeSfx: string[];
      };
      expect(audioState.musicSongId).toBe("mainTheme");
      expect(audioState.activeSfx).toEqual(expect.arrayContaining(["missionSelect", "titleCue"]));
    } finally {
      headless.dispose();
    }
  }, 90000);

  it("повторный headless-прогон того же бандла даёт идентичные события/состояние/скриншоты", async () => {
    const { fixture } = referenceTrace();
    const bundle = { pack: fixture.pack, assets: fixture.assetDataUrls };
    const first = await startHeadlessRemake({ bundle, search: "?demo=1" });
    const firstRun = first.runUntilTerminal({ maxFrames: 400 });
    first.dispose();
    const second = await startHeadlessRemake({
      bundle,
      code: first.code,
      search: "?demo=1",
    });
    const secondRun = second.runUntilTerminal({ maxFrames: 400 });
    second.dispose();
    expect(secondRun.reachedTerminal).toBe(true);
    expect(secondRun.traceFrames).toEqual(firstRun.traceFrames);
    expect(secondRun.events).toEqual(firstRun.events);
    expect(secondRun.finalSnapshot).toEqual(firstRun.finalSnapshot);
    expect(secondRun.screenshots).toEqual(firstRun.screenshots);
  }, 90000);

  it("без ?demo=1 рантайм остаётся на заглавном экране без внешних запросов", async () => {
    const { fixture } = referenceTrace();
    const headless = await startHeadlessRemake({
      bundle: { pack: fixture.pack, assets: fixture.assetDataUrls },
      search: "",
    });
    try {
      const run = headless.runUntilTerminal({ maxFrames: 6 });
      // Без демо-ввода и клавиатуры: boot → title; дальнейшие кадры остаются title.
      expect(run.reachedTerminal).toBe(false);
      expect(run.finalSnapshot.phase).toBe("title");
      expect(run.fixedSteps).toBe(6);
      expect(run.events.map(formatGameEvent)).toEqual(
        expect.arrayContaining(["phase:boot>title", "music:mainTheme"]),
      );
      expect(headless.requests.fetches).toEqual([]);
    } finally {
      headless.dispose();
    }
  }, 90000);
});

describe("Этап 7.7: дифференциальная сверка логики с M68k-эмулятором", () => {
  it("GameLogicBridge/RemakeLogicRuntime и runM68kEmulator дают одинаковые RAM/регистры/записи", () => {
    const program = parseLogicProgramJson(JSON.stringify(SYNTHETIC_PROGRAM));
    const masks = [0x00, INPUT_A, INPUT_RIGHT | INPUT_A, 0x55, 0xff];
    for (const mask of masks) {
      const runtime = new RemakeLogicRuntime(program);
      const bridge = new GameLogicBridge(runtime, [{ name: "input", function: "readInput" }]);
      const bridged = bridge.applyInput(mask);
      expect(bridged?.stopReason).toBe("returned");
      expect(bridged!.registers.d[0] & 0xff).toBe(mask);
      expect(runtime.memory.readRam8(0xff0010)).toBe(mask);
      expect(bridge.state().calls).toBe(1);

      const emulated = runM68kEmulator(tinyRom(SYNTHETIC_PROGRAM.functions[0].codeHex), {
        entryPoint: 0x200,
        maxSteps: 20,
        inputFrames: [{ controller1: mask }],
      });
      expect(emulated.stopReason).toBe("returned");
      expect(emulated.registers.d[0] & 0xff).toBe(bridged!.registers.d[0] & 0xff);
      expect(emulated.registers.a[7]).toBe(bridged!.registers.a[7]);
      expect(emulated.memoryWrites.map((write) => [write.address, write.size, write.value])).toEqual(
        runtime.cpu.memoryWrites.map((write) => [write.address, write.size, write.value]),
      );
    }
  });
});

describe.skipIf(!fs.existsSync(path.join(REPO_WORKSPACE, "extracted", "dune", "remake", "pack.json")))(
  "Этап 7.7: реальный Dune-пак (опционально, при наличии workspace/extracted)",
  () => {
    it("проходит аудит, бюджеты и headless-демо без сети; состояние детерминировано", async () => {
      const packPath = path.join(REPO_WORKSPACE, "extracted", "dune", "remake", "pack.json");
      const packDir = path.dirname(packPath);
      const pack = parseRemakePackJson(fs.readFileSync(packPath, "utf-8"));
      const assetDataUrls: Record<string, string> = {};
      const rawAssets = new Map<string, Uint8Array>();
      for (const asset of pack.assets) {
        const absolute = path.join(packDir, ...asset.path.split("/"));
        if (!fs.existsSync(absolute)) continue;
        const bytes = fs.readFileSync(absolute);
        rawAssets.set(asset.path, bytes);
        assetDataUrls[asset.path] = `data:${asset.mediaType};base64,${bytes.toString("base64")}`;
      }
      const audit = auditRemakePack(pack, rawAssets);
      expect(audit.ok, audit.errors.join("\n")).toBe(true);

      const headless = await startHeadlessRemake({
        bundle: { pack, assets: assetDataUrls },
        search: "?demo=1",
        maxBootTurns: 2000,
      });
      try {
        expect(findExternalUrlReferences(headless.code)).toEqual([]);
        const run = headless.runUntilTerminal({ maxFrames: 600 });
        expect(run.reachedTerminal).toBe(true);
        expect(["victory", "gameOver"]).toContain(run.finalSnapshot.phase);
        expect(headless.requests.fetches).toEqual([]);
        expect(headless.requests.images.every((url) => url.startsWith("data:image/png;base64,"))).toBe(
          true,
        );
        // Размер встроенного бандла: реальный пак ~0.7 МБ ассетов + рантайм.
        expect(headless.code.length).toBeLessThan(3_000_000);

        const second = await startHeadlessRemake({
          bundle: { pack, assets: assetDataUrls },
          code: headless.code,
          search: "?demo=1",
          maxBootTurns: 2000,
        });
        try {
          const secondRun = second.runUntilTerminal({ maxFrames: 600 });
          expect(secondRun.finalSnapshot).toEqual(run.finalSnapshot);
          expect(secondRun.events).toEqual(run.events);
          expect(secondRun.screenshots).toEqual(run.screenshots);
        } finally {
          second.dispose();
        }
      } finally {
        headless.dispose();
      }
    }, 120000);
  },
);
