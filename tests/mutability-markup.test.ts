// Этап 13.1: разметка изменяемости в Extractor (mutability-markup v1) и её перенос в Base Pack.
import { describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { spawnSync } from "child_process";
import {
  analyzeRomMutabilityMarkup,
  computeMutabilityMarkupHash,
} from "@ai-gen-reverser/extractor/core/mutability-markup.js";
import {
  parseMutabilityMarkupReport,
  parseMutabilityMarkupReportJson,
  stringifyMutabilityMarkupReport,
  validateMutabilityMarkupReport,
} from "@ai-gen-reverser/contracts/mutability-markup.js";
import {
  buildBasePackFromRemakePack,
  parseBasePackJson,
  parseBasePack,
  sealBasePackMarkup,
  validateBasePack,
} from "@ai-gen-reverser/contracts/base-pack.js";
import { parseRemakePack } from "@ai-gen-reverser/contracts/remake-pack.js";
import { exportRemakePack } from "@ai-gen-reverser/builder/remake-export.js";
import { buildSyntheticRemakeFixture } from "./helpers/remake-fixture.js";
import { makeTmpWorkspace } from "./helpers/fixture-rom.js";

const repoRoot = process.cwd();
const distEntry = path.join(repoRoot, "dist", "index.js");

/** Синтетический ROM: чтение контроллера → RAM-запись, инкремент слова, запись константы, цикл. */
function buildMutabilityRom(): Buffer {
  const rom = Buffer.alloc(0x10000);
  rom.writeUInt32BE(0x00fffffc, 0x0); // initial SSP (стек в RAM)
  rom.writeUInt32BE(0x00000200, 0x4); // reset PC
  const code = [
    // move.b $00A10003.l,d0 (чтение controller1Data)
    0x1039, 0x00a1, 0x0003,
    // move.b d0,$00FF0010.l (запись в RAM)
    0x13c0, 0x00ff, 0x0010,
    // move.w $00FF0012.l,d1 / addq.w #1,d1 / move.w d1,$00FF0012.l
    0x3239, 0x00ff, 0x0012,
    0x5241,
    0x33c1, 0x00ff, 0x0012,
    // move.w #5,$00FF0020.l
    0x33fc, 0x0005, 0x00ff, 0x0020,
    // bra.s 0x200
    0x60dc,
  ];
  code.forEach((word, index) => rom.writeUInt16BE(word, 0x200 + index * 2));
  return rom;
}

const manualConfig = {
  id: "testgame",
  name: "Test Game",
  knownAddresses: {
    playerX: "0xFF0010",
    cameraX: "0xFF0020",
    hp: "0xFF0012",
    inventory: "0xFF0030",
  },
  logic: {
    functions: {
      readJoystickInput: {
        address: "0x000200",
        description: "Reads controller and updates input state",
      },
    },
    data: {
      entryPoints: {
        input: { function: "readJoystickInput", description: "Controller input" },
      },
      tables: {
        cameraTable: {
          address: "0x000800",
          entrySize: 2,
          count: 4,
          fields: [{ name: "value", offset: 0, type: "u16" }],
        },
      },
      constants: {
        inventoryAddress: 0xff0030,
      },
    },
  },
  gameplay: {
    entities: {
      missile: { name: "Missile", sprite: "missile", faction: "player", stats: { hp: 3 } },
      raider: { name: "Raider", sprite: "explosion", faction: "enemy", stats: { hp: 1 } },
    },
  },
};

describe("Этап 13.1: mutability-markup (Extractor)", () => {
  it("размечает сущности/функции/память/события/хуки из ручного конфига с трассой", () => {
    const rom = buildMutabilityRom();
    const report = analyzeRomMutabilityMarkup(rom, {
      config: manualConfig,
      trace: { iterations: 1, frames: 2, maxStepsPerRun: 3000, maxMemoryRecords: 5000 },
    });

    expect(report.schemaVersion).toBe(1);
    expect(report.format).toBe("mutability-markup");
    expect(report.game).toBe("testgame");
    expect(report.mode).toBe("mixed");
    expect(validateMutabilityMarkupReport(report)).toEqual({ success: true, report });

    const entityIds = report.markup.entities.map((entity) => entity.id);
    expect(entityIds).toContain("entity:missile");
    expect(entityIds).toContain("entity:raider");
    const missile = report.markup.entities.find((entity) => entity.id === "entity:missile")!;
    expect(missile).toMatchObject({
      kind: "player",
      gameplayType: "missile",
      spriteId: "missile",
      source: "config",
      confidence: "high",
    });
    expect(missile.evidence).toContain("stats:hp=3");

    const fn = report.markup.functions.find((entry) => entry.id === "function:readJoystickInput")!;
    expect(fn).toMatchObject({
      key: "readJoystickInput",
      address: "0x000200",
      endAddress: "0x000224",
      source: "config",
      confidence: "high",
      implementation: "unresolved",
    });
    expect(fn.description).toContain("Reads controller");
    expect(fn.evidence).toContain("config:logic.functions.readJoystickInput");
    expect(fn.evidence).toContain("code-map:function:sub_0200");

    const byRole = (role: string) =>
      report.markup.bindings.filter((binding) => binding.kind === "memory" && binding.role === role);
    expect(byRole("player").some((binding) => binding.address === "0xFF0010")).toBe(true);
    expect(byRole("camera").some((binding) => binding.address === "0xFF0020")).toBe(true);
    expect(byRole("hp").some((binding) => binding.address === "0xFF0012")).toBe(true);
    expect(byRole("inventory").some((binding) => binding.address === "0xFF0030")).toBe(true);
    expect(byRole("camera").some((binding) => binding.address === "0x000800")).toBe(true);

    const playerBinding = byRole("player").find((binding) => binding.address === "0xFF0010")!;
    expect(playerBinding.source).toBe("config");
    expect((playerBinding.evidence ?? []).some((item) => item.startsWith("trace:ram:"))).toBe(true);
    expect(playerBinding.access).toBe("write");
    const hpBinding = byRole("hp").find((binding) => binding.address === "0xFF0012")!;
    expect(hpBinding.access).toBe("read-write");
    expect(hpBinding.sizeBytes).toBeGreaterThanOrEqual(2);
    expect(
      report.markup.bindings.some((binding) =>
        (binding.evidence ?? []).some((item) => item.startsWith("config:logic.data.constants.inventoryAddress=")),
      ),
    ).toBe(true);

    const inputEvent = report.markup.events.find((event) => event.id === "event:input")!;
    expect(inputEvent).toMatchObject({
      name: "input",
      kind: "input",
      source: "config",
      confidence: "high",
      targetId: "function:readJoystickInput",
      address: "0x000200",
    });
    expect(inputEvent.evidence).toContain("config:logic.data.entryPoints.input");

    const hookPoints = report.markup.hooks.map((hook) => hook.point);
    expect(hookPoints).toContain("input:before");
    expect(hookPoints).toContain("entity:spawn");
    expect(hookPoints).toContain("entity:damage:before");
    expect(hookPoints).toContain("entity:damage:after");
    expect(hookPoints).toContain("entity:defeated");
    const inputHook = report.markup.hooks.find((hook) => hook.point === "input:before")!;
    expect(inputHook).toMatchObject({
      id: "hook:input-before",
      name: "inputBefore",
      kind: "before",
      targetId: "function:readJoystickInput",
      eventId: "event:input",
    });
    expect(inputHook.evidence).toContain("mod-hook-registry:input:before");

    expect(report.sources.trace.enabled).toBe(true);
    expect(report.sources.trace.runs).toHaveLength(1);
    expect(report.sources.trace.ramWrites).toBeGreaterThan(0);
    expect(report.summary.entities).toBe(report.markup.entities.length);
    expect(report.summary.memoryBindings).toBe(report.markup.bindings.length);

    // JSON round-trip и детерминизм.
    const roundTrip = parseMutabilityMarkupReportJson(stringifyMutabilityMarkupReport(report));
    expect(roundTrip).toEqual(report);
    const again = analyzeRomMutabilityMarkup(rom, {
      config: manualConfig,
      trace: { iterations: 1, frames: 2, maxStepsPerRun: 3000, maxMemoryRecords: 5000 },
    });
    expect(again).toEqual(report);
    expect(computeMutabilityMarkupHash(again)).toBe(computeMutabilityMarkupHash(report));
  });

  it("для неразобранной игры выводит функции и RAM-адреса по трассе без конфига", () => {
    const rom = buildMutabilityRom();
    const report = analyzeRomMutabilityMarkup(rom, {
      trace: { iterations: 2, frames: 2, maxStepsPerRun: 2500, maxMemoryRecords: 4000 },
    });
    expect(report.mode).toBe("trace");
    expect(report.game).toBeUndefined();
    expect(report.sources.config.provided).toBe(false);
    expect(report.summary.functions).toBeGreaterThanOrEqual(1);
    const fn = report.markup.functions.find((entry) => entry.address === "0x000200")!;
    expect(fn).toMatchObject({
      name: "readControllerInput",
      source: "trace",
      confidence: "high",
      implementation: "unresolved",
    });
    expect(fn.evidence).toContain("trace:fuzz-reached");
    expect(fn.evidence).toContain("code-map:name:readControllerInput:high");

    expect(report.summary.memoryBindings).toBeGreaterThan(0);
    const memory = report.markup.bindings.filter((binding) => binding.kind === "memory");
    expect(memory.length).toBe(report.summary.memoryBindings);
    expect(memory.every((binding) => binding.source === "trace")).toBe(true);
    expect(memory.some((binding) => (binding.evidence ?? []).some((item) => item.startsWith("trace:ram:")))).toBe(true);
    expect(memory.some((binding) => binding.role === "input")).toBe(true);
    expect(memory.some((binding) => binding.access === "read-write" || binding.access === "write")).toBe(true);

    const inputEvent = report.markup.events.find((event) => event.id === "event:input")!;
    expect(inputEvent).toMatchObject({
      kind: "input",
      source: "trace",
      targetId: fn.id,
    });
    expect(report.markup.hooks.map((hook) => hook.id)).toContain("hook:input-before");
    expect(validateMutabilityMarkupReport(report).success).toBe(true);
  });

  it("без трассы (--no-trace) работает статически и не требует конфига", () => {
    const rom = buildMutabilityRom();
    const report = analyzeRomMutabilityMarkup(rom, { trace: false });
    expect(report.mode).toBe("static");
    expect(report.sources.trace.enabled).toBe(false);
    expect(report.sources.trace.runs).toEqual([]);
    expect(report.summary.memoryBindings).toBe(0);
    const fn = report.markup.functions.find((entry) => entry.address === "0x000200")!;
    expect(fn.name).toBe("readControllerInput");
    expect(fn.source).toBe("code");
    expect(validateMutabilityMarkupReport(report).success).toBe(true);
  });

  it("переносит разметку в Base Pack.markup, сохраняя open-реализацию логики", () => {
    const rom = buildMutabilityRom();
    const report = analyzeRomMutabilityMarkup(rom, {
      config: manualConfig,
      trace: { iterations: 1, frames: 1, maxStepsPerRun: 1500, maxMemoryRecords: 2000 },
    });
    const fixture = buildSyntheticRemakeFixture();
    const logicAsset = {
      path: "assets/logic/read_joystick_input.ts",
      kind: "logic" as const,
      mediaType: "text/plain" as const,
      bytes: 42,
      sha256: "a".repeat(64),
    };
    const remake = parseRemakePack({
      ...fixture.pack,
      assets: [...fixture.pack.assets, logicAsset],
      logic: {
        ...fixture.pack.logic,
        functions: [
          {
            name: "readJoystickInput",
            address: "0x000200",
            endAddress: "0x000224",
            instructionCount: 7,
            asset: logicAsset.path,
            description: "Open TS reimplementation",
            signatures: ["controller-read"],
            warnings: [],
          },
        ],
      },
    });
    const base = buildBasePackFromRemakePack(remake, {
      markupExtras: sealBasePackMarkup(report.markup),
    });
    expect(validateBasePack(base)).toEqual({ success: true, pack: base });
    const fn = base.markup.functions.find((entry) => entry.id === "function:readJoystickInput")!;
    expect(fn).toMatchObject({
      implementation: "open",
      openLogicId: "open:readJoystickInput",
      name: "readJoystickInput",
      address: "0x000200",
    });
    expect(fn.evidence).toContain("config:logic.functions.readJoystickInput");
    expect(base.markup.entities.map((entity) => entity.id)).toEqual(
      expect.arrayContaining(["entity:missile", "entity:raider"]),
    );
    expect(base.markup.bindings.some((binding) => binding.role === "player")).toBe(true);
    expect(base.markup.events.some((event) => event.id === "event:input")).toBe(true);
    expect(base.markup.hooks.some((hook) => hook.point === "input:before")).toBe(true);

    const sealed = sealBasePackMarkup(report.markup);
    expect(sealed.events[0]!.contentHash).toMatch(/^[0-9a-f]{64}$/);
    expect(sealed.bindings.every((binding) => /^[0-9a-f]{64}$/.test(binding.contentHash))).toBe(true);
    // Base Pack с разметкой валиден после JSON round-trip.
    expect(parseBasePack(JSON.parse(JSON.stringify(base)))).toEqual(base);
  });

  it("сохраняет разметку через exportRemakePack из analysis/mutability_markup.json", async () => {
    const ws = makeTmpWorkspace();
    try {
      const rom = buildMutabilityRom();
      const report = analyzeRomMutabilityMarkup(rom, {
        id: "traceonly",
        trace: { iterations: 1, frames: 1, maxStepsPerRun: 1500, maxMemoryRecords: 2000 },
      });
      const gameDir = path.join(ws.root, "extracted", "traceonly");
      fs.mkdirSync(path.join(gameDir, "analysis"), { recursive: true });
      fs.writeFileSync(
        path.join(gameDir, "analysis", "mutability_markup.json"),
        stringifyMutabilityMarkupReport(report),
      );
      fs.writeFileSync(
        path.join(gameDir, "manifest.json"),
        JSON.stringify({
          schemaVersion: 1,
          game: "traceonly",
          ok: true,
          header: { name: "TRACE ONLY" },
          graphics: { status: "missing" },
          sound: { status: "missing", tracks: [] },
          logic: { status: "ok", functions: [] },
          warnings: [],
        }),
      );
      const exported = await exportRemakePack({ workspaceRoot: ws.root, game: "traceonly" });
      const base = parseBasePackJson(fs.readFileSync(exported.absoluteBasePath, "utf-8"));
      expect(base.markup.functions.length).toBeGreaterThan(0);
      expect(base.markup.bindings.length).toBeGreaterThan(0);
      expect(base.markup.bindings.some((binding) => binding.kind === "memory")).toBe(true);
      expect(base.markup.events.length).toBeGreaterThan(0);
      expect(base.markup.hooks.length).toBeGreaterThan(0);
      expect(exported.warnings.some((warning) => warning.includes("mutability_markup"))).toBe(false);
    } finally {
      ws.cleanup();
    }
  });

  it("CLI mutability-markup: сохраняет отчёт и проверяет опции/пути", () => {
    const ws = makeTmpWorkspace();
    try {
      const rom = buildMutabilityRom();
      fs.writeFileSync(ws.romPath, rom);
      const env = { ...process.env, WORKSPACE_PATH: ws.root };
      const run = spawnSync(
        process.execPath,
        [
          distEntry,
          "mutability-markup",
          ws.romPath,
          "extracted/test/analysis/mutability_markup.json",
          "--no-trace",
          "--id",
          "testgame",
        ],
        { cwd: repoRoot, env, encoding: "utf-8" },
      );
      expect(run.status, run.stderr).toBe(0);
      expect(run.stdout).toContain("Mutability markup saved:");
      expect(run.stdout).toContain("Mode: static");
      const output = path.join(ws.root, "extracted", "test", "analysis", "mutability_markup.json");
      expect(fs.existsSync(output)).toBe(true);
      const parsed = parseMutabilityMarkupReportJson(fs.readFileSync(output, "utf-8"));
      expect(parsed.game).toBe("testgame");
      expect(parsed.mode).toBe("static");

      const conflict = spawnSync(
        process.execPath,
        [distEntry, "mutability-markup", ws.romPath, "--no-trace", "--frames", "2"],
        { cwd: repoRoot, env, encoding: "utf-8" },
      );
      expect(conflict.status).toBe(1);
      expect(conflict.stderr).toMatch(/--no-trace cannot be combined/);

      const escape = spawnSync(
        process.execPath,
        [distEntry, "mutability-markup", ws.romPath, "../escape.json", "--no-trace"],
        { cwd: repoRoot, env, encoding: "utf-8" },
      );
      expect(escape.status).toBe(1);
      expect(escape.stderr).toMatch(/inside workspace\/extracted/);

      const missingRom = spawnSync(process.execPath, [distEntry, "mutability-markup"], {
        cwd: repoRoot,
        env,
        encoding: "utf-8",
      });
      expect(missingRom.status).toBe(1);
      expect(missingRom.stderr).toMatch(/ROM path is required/);
    } finally {
      ws.cleanup();
    }
  });
});
