import { describe, expect, it, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { spawnSync } from "child_process";
import {
  GENERATED_RULES_FORMAT,
  GeneratedRulesValidationError,
  computeGeneratedRulesHash,
  parseGeneratedRulesJson,
  stringifyGeneratedRules,
  validateGeneratedRules,
} from "@ai-gen-reverser/contracts/generated-rules.js";
import {
  GENERATED_RULES_DEFAULT_MAX_TABLES,
  GeneratedRulesError,
  generateRules,
} from "@ai-gen-reverser/extractor/core/generated-rules.js";
import { liftM68kProgram } from "@ai-gen-reverser/extractor/core/ir-lift.js";
import { makeTmpWorkspace } from "./helpers/fixture-rom.js";

const repoRoot = process.cwd();
const distEntry = path.join(repoRoot, "dist", "index.js");

let ws: ReturnType<typeof makeTmpWorkspace>;
let prevWorkspace: string | undefined;

function makeRom(): Buffer {
  const rom = Buffer.alloc(0x2000);
  rom.writeUInt32BE(0x00fffffc, 0);
  rom.writeUInt32BE(0x00000200, 4);
  const put = (address: number, words: number[]): void => {
    for (let i = 0; i < words.length; i++) rom.writeUInt16BE(words[i] & 0xffff, address + i * 2);
  };
  // main loop: jsr readControllerInput; jsr updatePlayerPosition; jsr updateEnemyAi; bra.s main
  put(0x200, [0x4eb9, 0x0000, 0x0300, 0x4eb9, 0x0000, 0x0400, 0x4eb9, 0x0000, 0x0500]);
  const loopBack = 0x200 - (0x212 + 2);
  put(0x212, [0x6000 | (loopBack & 0xff)]);
  // readControllerInput: move.b 0xA10003.l, d0; andi.b #0x0f, d0; rts
  put(0x300, [0x1039, 0x00a1, 0x0003, 0x0200, 0x000f, 0x4e75]);
  // updatePlayerPosition: addq.w #1, 0xff0010; rts
  put(0x400, [0x5279, 0x00ff, 0x0010, 0x4e75]);
  // updateEnemyAi: addq.w #1, 0xff0012; rts
  put(0x500, [0x5279, 0x00ff, 0x0012, 0x4e75]);
  // table at 0x1000: 4 records x 2 u16 (record stride 4)
  const rows: Array<[number, number]> = [
    [1, 2],
    [3, 4],
    [5, 6],
    [7, 8],
  ];
  rows.forEach(([first, second], index) => {
    rom.writeUInt16BE(first, 0x1000 + index * 4);
    rom.writeUInt16BE(second, 0x1000 + index * 4 + 2);
  });
  rom.write("HELLO\0", 0x1100, "ascii");
  return rom;
}

const MARKUP = {
  functions: [
    { id: "function:0x000200", name: "mainLoop", address: "0x000200", evidence: ["markup:test"] },
    { id: "function:0x000300", name: "readControllerInput", address: "0x000300", evidence: ["markup:test"] },
    { id: "function:0x000400", name: "updatePlayerPosition", address: "0x000400", evidence: ["markup:test"] },
    { id: "function:0x000500", name: "updateEnemyAi", address: "0x000500", evidence: ["markup:test"] },
  ],
  entities: [
    { id: "entity:hero", name: "Hero", kind: "player", gameplayType: "hero", confidence: "medium", evidence: ["trace:hero"] },
    { id: "entity:foe", name: "Raider", kind: "enemy", gameplayType: "foe", confidence: "medium", evidence: ["trace:foe"] },
    { id: "entity:orb", name: "Orb", kind: "item", gameplayType: "orb", confidence: "low", evidence: ["trace:orb"] },
  ],
  bindings: [],
};

const DATA_MAP = {
  tables: [
    {
      id: "table_0x1000",
      address: 0x1000,
      hexAddress: "0x001000",
      endAddress: 0x1010,
      hexEndAddress: "0x001010",
      byteLength: 16,
      elementSize: 2,
      elementCount: 4,
      recordStride: 4,
      role: "record-table",
      encoding: "u16be",
      valuesPreview: [],
      valueStats: { min: 1, max: 8, distinct: 8, zeroCount: 0, inRomPointerCount: 0 },
      readPattern: { runtimeReads: 4, distinctAddresses: 4, accessSizes: [2], observedStride: 4, readSites: 1 },
      references: [],
      evidence: ["synthetic:table-reference"],
      confidence: "high",
    },
  ],
  texts: [
    {
      id: "text_0x1100",
      address: 0x1100,
      hexAddress: "0x001100",
      byteLength: 6,
      rawLength: 5,
      encoding: "ascii",
      text: "HELLO",
      nullTerminated: true,
      runtimeReads: 0,
      references: [],
      evidence: ["synthetic:text-reference"],
      confidence: "medium",
    },
  ],
  rules: [
    {
      id: "rule_3000_2",
      value: 3000,
      signedValue: 3000,
      hexValue: "0x0BB8",
      size: 2,
      role: "threshold",
      occurrenceCount: 1,
      readContextCount: 1,
      functionCount: 1,
      occurrences: [
        {
          functionKey: "updateTimer",
          instructionAddress: 0x400,
          hexInstructionAddress: "0x000400",
          mnemonic: "cmpi.w",
          role: "threshold",
          size: 2,
          value: 3000,
          signedValue: 3000,
          memoryContext: "runtime-read",
          pairedInstructionAddress: null,
          evidence: ["synthetic:timer-threshold"],
        },
      ],
      evidence: ["synthetic:timer-rule"],
      confidence: "medium",
    },
  ],
};

const CONFIG = {
  id: "synthetic",
  graphics: { sprites: { hero: {}, foe: {}, orb: {} } },
};

beforeEach(() => {
  ws = makeTmpWorkspace();
  prevWorkspace = process.env.WORKSPACE_PATH;
  process.env.WORKSPACE_PATH = ws.root;
});

afterEach(() => {
  ws.cleanup();
  if (prevWorkspace === undefined) delete process.env.WORKSPACE_PATH;
  else process.env.WORKSPACE_PATH = prevWorkspace;
});

describe("generated-rules: автогенерация правил и данных без адаптеров (Этап 14.3)", () => {
  it("генерирует сущности, размещения, правила, таблицы, константы, entry points и проходит валидацию", () => {
    const rom = makeRom();
    const lifted = liftM68kProgram(rom, {
      game: "synthetic",
      markup: MARKUP,
      linkOptions: { discoverRamCode: false },
    });
    const options = {
      game: "synthetic",
      config: CONFIG,
      markup: MARKUP,
      dataMap: DATA_MAP,
      lifted,
    } as const;
    const report = generateRules(rom, options);
    const again = generateRules(rom, options);
    expect(stringifyGeneratedRules(report)).toBe(stringifyGeneratedRules(again));

    expect(report.format).toBe(GENERATED_RULES_FORMAT);
    expect(report.game).toBe("synthetic");
    expect(report.rom.size).toBe(rom.length);
    expect(report.contentHash).toBe(computeGeneratedRulesHash(report));
    expect(parseGeneratedRulesJson(stringifyGeneratedRules(report)).contentHash).toBe(report.contentHash);
    expect(validateGeneratedRules(report).valid).toBe(true);

    // Источники.
    expect(report.sources.markup).toMatchObject({ provided: true, entities: 3, functions: 4 });
    expect(report.sources.lifted).toMatchObject({ provided: true });
    expect(report.sources.dataMap).toMatchObject({ provided: true, tables: 1, texts: 1, rules: 1 });
    expect(report.sources.config.provided).toBe(true);

    // Сущности и правила из разметки.
    const gameplay = report.gameplay;
    expect(Object.keys(gameplay.entities).sort()).toEqual(["foe", "hero", "orb"]);
    expect(gameplay.entities.hero).toMatchObject({ faction: "player", sprite: "hero", width: 16, height: 16 });
    expect(gameplay.entities.foe).toMatchObject({ faction: "enemy", sprite: "foe" });
    expect(gameplay.entities.orb.stats.collectible).toBe(1);
    expect(gameplay.rules).toMatchObject({
      player: "hero",
      victoryCondition: "defeat all enemies",
      defeatCondition: "player dead or timeout",
    });
    expect(gameplay.initialState.variables.missionMs).toBe(3000);
    expect(gameplay.initialState.entities.map((item) => item.id)).toEqual([
      "player",
      "foe-1",
      "foe-2",
    ]);
    expect(gameplay.initialState.entities[0]).toMatchObject({ id: "player", type: "hero", x: 48, y: 112 });
    expect(gameplay.initialState.entities[1]).toMatchObject({ type: "foe", x: 220, y: 112 });
    expect(gameplay.initialState.entities[2]).toMatchObject({ type: "foe", x: 264, y: 144 });

    // Таблица прочитана из ROM (строки реальные), поле значения — из data-map.
    expect(gameplay.tables).toHaveLength(1);
    expect(report.summary.tables).toBeLessThanOrEqual(GENERATED_RULES_DEFAULT_MAX_TABLES);
    const table = gameplay.tables[0]!;
    expect(table.id).toBe("table_0x1000");
    expect(table.address).toBe("0x001000");
    expect(table).toMatchObject({ entrySize: 4, count: 4 });
    expect(table.fields).toEqual([
      { name: "value0", offset: 0, type: "u16" },
      { name: "value1", offset: 2, type: "u16" },
    ]);
    expect(table.rows).toEqual([
      { value0: 1, value1: 2 },
      { value0: 3, value1: 4 },
      { value0: 5, value1: 6 },
      { value0: 7, value1: 8 },
    ]);

    // Числовые правила/константы и entry points.
    expect(gameplay.constants.threshold_3000).toBe(3000);
    expect(gameplay.entryPoints.map((entry) => entry.name)).toEqual(
      expect.arrayContaining(["input", "movement", "ai", "loop"]),
    );
    expect(gameplay.entryPoints.every((entry) => /^0x[0-9A-F]{6}$/.test(entry.address ?? ""))).toBe(true);

    // Правила с evidence/confidence и подсистемы из lifted.
    const ruleKinds = report.rules.map((rule) => rule.kind);
    expect(ruleKinds).toEqual(expect.arrayContaining(["entity", "player", "victory", "defeat", "mission", "spawn", "subsystem"]));
    const subsystemRules = report.rules.filter((rule) => rule.kind === "subsystem").map((rule) => rule.subsystem);
    expect(subsystemRules).toEqual(expect.arrayContaining(["input", "movement", "ai"]));
    for (const item of [...report.rules, ...report.data]) {
      expect(item.evidence.length).toBeGreaterThan(0);
      expect(["high", "medium", "low"]).toContain(item.confidence);
    }
    expect(report.data.some((item) => item.kind === "text" && item.name === "text_0x1100")).toBe(true);
    expect(report.summary).toMatchObject({
      rules: report.rules.length,
      data: report.data.length,
      entities: 3,
      placements: 3,
      tables: 1,
      entryPoints: gameplay.entryPoints.length,
      texts: 1,
      warnings: report.warnings.length,
    });

    // В отчёте нет ROM-путей/байтов ROM и Dune-специфики.
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain("romPath");
    expect(serialized).not.toContain("workspace/roms");
    expect(serialized).not.toContain("Dune");
    expect(serialized).not.toContain("missionSelect");
  });

  it("ручные gameplay/config накладываются поверх автогенерации как явные патчи", () => {
    const rom = makeRom();
    const manual = {
      schemaVersion: 1,
      game: "synthetic",
      entities: {
        hero: { id: "hero", name: "Patched Hero", sprite: "hero", faction: "player", stats: { hp: 9 }, speed: 77, width: 12, height: 12 },
        orb: { id: "orb", name: "Orb", sprite: "orb", faction: "neutral", stats: { collectible: 1 } },
      },
      initialState: {
        entities: [
          { id: "player", type: "hero", x: 10, y: 20, stats: {} },
          { id: "orb-1", type: "orb", x: 100, y: 50, stats: {} },
        ],
        variables: { missionMs: 5000 },
      },
      rules: {
        player: "hero",
        victoryCondition: "collect all items",
        defeatCondition: "player dead",
      },
      tables: [],
      constants: { customGoal: 12 },
      entryPoints: [{ name: "custom-entry", address: "0x000202", description: "manual" }],
      warnings: [],
    };
    const report = generateRules(rom, {
      game: "synthetic",
      markup: MARKUP,
      dataMap: DATA_MAP,
      gameplay: manual,
    });
    expect(report.gameplay.entities.hero).toMatchObject({
      name: "Patched Hero",
      speed: 77,
      width: 12,
      height: 12,
      stats: { hp: 9 },
    });
    expect(report.gameplay.initialState.entities.map((item) => item.id)).toEqual(["player", "orb-1"]);
    expect(report.gameplay.initialState.variables.missionMs).toBe(5000);
    expect(report.gameplay.rules).toMatchObject({
      player: "hero",
      victoryCondition: "collect all items",
      defeatCondition: "player dead",
    });
    expect(report.gameplay.constants).toMatchObject({ customGoal: 12 });
    expect(report.gameplay.initialState.variables.missionMs).toBe(5000);
    expect(report.rules.find((rule) => rule.kind === "mission")?.parameters.missionMs).toBe(5000);
    expect(report.gameplay.entryPoints.map((entry) => entry.name)).toEqual(
      expect.arrayContaining(["custom-entry", "input", "movement"]),
    );
    const victoryRule = report.rules.find((rule) => rule.kind === "victory")!;
    expect(victoryRule).toMatchObject({
      confidence: "high",
      parameters: { condition: "collectAll", phrase: "collect all items" },
    });
    expect(victoryRule.evidence).toContain("gameplay:rules.victoryCondition");
    const defeatRule = report.rules.find((rule) => rule.kind === "defeat")!;
    expect(defeatRule.parameters.timeout).toBe(false);
    expect(report.sources.manualGameplay).toMatchObject({
      provided: true,
      entities: 2,
      placements: 2,
      entryPoints: 1,
    });
  });

  it("без разметки и конфига создаёт минимальный валидный fallback и не зависит от id игры", () => {
    const rom = makeRom();
    const a = generateRules(rom, { game: "alpha-game", dataMap: DATA_MAP });
    const b = generateRules(rom, { game: "beta-game", dataMap: DATA_MAP });
    expect(Object.keys(a.gameplay.entities)).toEqual(["player"]);
    expect(a.gameplay.entities.player).toMatchObject({ faction: "player" });
    expect(a.gameplay.rules).toMatchObject({
      player: "player",
      victoryCondition: "reach goal",
      defeatCondition: "player dead or timeout",
    });
    expect(a.gameplay.initialState.variables.missionMs).toBe(3000);
    expect(a.warnings.some((warning) => warning.includes("fallback"))).toBe(true);
    expect(a.gameplay.initialState.entities).toEqual([
      { id: "player", type: "player", x: 48, y: 112, stats: {} },
    ]);
    expect(a.rules.find((rule) => rule.kind === "player")).toMatchObject({
      confidence: "low",
      parameters: { entity: "player", manual: false },
    });
    // id игры меняет только game/provenance.gameplayHash, а не структуру правил/данных.
    const { provenance: _aProvenance, ...aGameplay } = a.gameplay;
    const { provenance: _bProvenance, ...bGameplay } = b.gameplay;
    expect({ ...aGameplay, game: "x" }).toEqual({ ...bGameplay, game: "x" });
    expect(a.rules.map((rule) => [rule.kind, rule.subsystem])).toEqual(
      b.rules.map((rule) => [rule.kind, rule.subsystem]),
    );
  });

  it("повторная генерация с собственным gameplay.json идемпотентна, а ручная правка применяется как патч", () => {
    const rom = makeRom();
    const options = {
      game: "synthetic",
      config: CONFIG,
      markup: MARKUP,
      dataMap: DATA_MAP,
    } as const;
    const first = generateRules(rom, options);
    expect(first.gameplay.provenance).toMatchObject({ format: "generated-rules", generatorVersion: "0.1.0" });
    expect(first.gameplay.provenance?.gameplayHash).toMatch(/^[0-9a-f]{64}$/);
    expect(first.sources.manualGameplay.provided).toBe(false);

    // Возврат собственного нетронутого автогенерата не меняет отчёт/хеш и не плодит _2.
    const second = generateRules(rom, { ...options, gameplay: first.gameplay });
    expect(stringifyGeneratedRules(second)).toBe(stringifyGeneratedRules(first));
    expect(second.sources.manualGameplay.provided).toBe(false);
    expect(Object.keys(second.gameplay.constants).filter((name) => /_2$/.test(name))).toEqual([]);
    expect(second.gameplay.entryPoints.map((entry) => entry.name).filter((name) => /_2$/.test(name))).toEqual([]);
    expect(second.summary.highConfidence).toBe(first.summary.highConfidence);

    // Ручная правка автогенерата ломает gameplayHash → применяется как патч с high confidence.
    const edited = {
      ...first.gameplay,
      entities: {
        ...first.gameplay.entities,
        hero: { ...first.gameplay.entities.hero, speed: 123 },
      },
    };
    const patched = generateRules(rom, { ...options, gameplay: edited });
    expect(patched.sources.manualGameplay.provided).toBe(true);
    expect(patched.gameplay.entities.hero.speed).toBe(123);
    expect(patched.rules.find((rule) => rule.id === "rule:entity:hero")?.confidence).toBe("high");
    expect(Object.keys(patched.gameplay.constants).filter((name) => /_2$/.test(name))).toEqual([]);
  });

  it("валидатор отвергает подделанный contentHash, дубли id и неверную сводку", () => {
    const report = generateRules(makeRom(), { game: "synthetic", dataMap: DATA_MAP });
    const badHash = { ...report, contentHash: "0".repeat(64) };
    expect(validateGeneratedRules(badHash).valid).toBe(false);
    expect(() => parseGeneratedRulesJson(JSON.stringify(badHash))).toThrow(GeneratedRulesValidationError);

    const duplicate = {
      ...report,
      rules: [report.rules[0]!, report.rules[0]!],
    };
    const duplicateCheck = validateGeneratedRules(duplicate);
    expect(duplicateCheck.valid).toBe(false);
    if (!duplicateCheck.valid) expect(duplicateCheck.errors.join(" ")).toContain("duplicate id");

    const wrongSummary = { ...report, summary: { ...report.summary, rules: report.summary.rules + 1 } };
    expect(validateGeneratedRules(wrongSummary).valid).toBe(false);

    expect(() =>
      generateRules(makeRom(), {
        game: "bad id!",
      }),
    ).toThrow(GeneratedRulesError);
    expect(() =>
      generateRules(new Uint8Array(16), { game: "synthetic" }),
    ).toThrow(GeneratedRulesError);
    expect(() =>
      generateRules(makeRom(), { game: "synthetic", gameplay: { schemaVersion: 2 } }),
    ).toThrow(GeneratedRulesError);
    expect(() =>
      generateRules(makeRom(), { game: "synthetic", codeMap: { functions: "nope" } }),
    ).toThrow(/codeMap input/);
    expect(() =>
      generateRules(makeRom(), { game: "synthetic", dataMap: { tables: [] } }),
    ).toThrow(/dataMap input/);
  });

  it("лимиты ограничивают авто-данные и дают предупреждения, длинные ручные строки не ломают отчёт", () => {
    const twoRulesMap = {
      ...DATA_MAP,
      rules: [
        DATA_MAP.rules[0],
        {
          ...DATA_MAP.rules[0],
          id: "rule_555_2",
          value: 555,
          signedValue: 555,
          hexValue: "0x022B",
          occurrences: [{ ...DATA_MAP.rules[0].occurrences[0], value: 555, signedValue: 555 }],
        },
      ],
    };
    const report = generateRules(makeRom(), {
      game: "synthetic",
      markup: MARKUP,
      dataMap: twoRulesMap,
      limits: {
        maxEntities: 2,
        maxConstants: 1,
        maxEntryPoints: 1,
        maxTableRows: 2,
        maxTables: 1,
      },
    });
    expect(Object.keys(report.gameplay.entities)).toHaveLength(2);
    expect(report.gameplay.constants.threshold_555).toBe(555);
    expect(Object.keys(report.gameplay.constants)).toHaveLength(1);
    expect(report.gameplay.entryPoints.length).toBeLessThanOrEqual(1);
    expect(report.gameplay.tables[0]?.count).toBe(2);
    expect(report.warnings.some((warning) => warning.includes("entity limit 2"))).toBe(true);
    expect(report.warnings.some((warning) => warning.includes("constant limit 1"))).toBe(true);

    const longPhrase = `collect ${"all items ".repeat(100)}`;
    const long = generateRules(makeRom(), {
      game: "synthetic",
      dataMap: DATA_MAP,
      gameplay: {
        schemaVersion: 1,
        game: "synthetic",
        entities: { player: { id: "player", faction: "player", stats: { hp: 1 } } },
        initialState: { entities: [{ id: "player", type: "player", x: 1, y: 2, stats: {} }], variables: {} },
        rules: { player: "player", victoryCondition: longPhrase, defeatCondition: longPhrase },
        tables: [],
        constants: {},
        entryPoints: [],
        warnings: [],
      },
    });
    const victoryRule = long.rules.find((rule) => rule.kind === "victory")!;
    expect((victoryRule.parameters.phrase as string).length).toBeLessThanOrEqual(500);
    expect(victoryRule.description.length).toBeLessThanOrEqual(512);
    expect(long.gameplay.rules.victoryCondition!.length).toBeLessThanOrEqual(500);
  });
});

describe("CLI: generate-rules (Этап 14.3)", () => {
  it("пишет generated-rules.json и gameplay.json в workspace/extracted, соблюдает path-guard", () => {
    const rom = makeRom();
    fs.writeFileSync(ws.romPath, rom);
    fs.mkdirSync(path.join(ws.root, "inputs"), { recursive: true });
    const markupPath = path.join(ws.root, "inputs", "markup.json");
    const dataMapPath = path.join(ws.root, "inputs", "data-map.json");
    fs.writeFileSync(markupPath, JSON.stringify(MARKUP), "utf8");
    fs.writeFileSync(
      dataMapPath,
      JSON.stringify({ ...DATA_MAP, format: "data-map", schemaVersion: 1 }),
      "utf8",
    );

    const run = spawnSync(
      process.execPath,
      [
        distEntry,
        "generate-rules",
        ws.romPath,
        "--id",
        "cli-game",
        "--markup",
        markupPath,
        "--data-map",
        dataMapPath,
      ],
      {
        cwd: repoRoot,
        env: { ...process.env, WORKSPACE_PATH: ws.root },
        encoding: "utf-8",
      },
    );
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain("Generated rules saved: workspace/extracted/cli-game/gameplay/generated-rules.json");
    expect(run.stdout).toContain("Generated gameplay saved: workspace/extracted/cli-game/gameplay/gameplay.json");
    const reportPath = path.join(ws.root, "extracted", "cli-game", "gameplay", "generated-rules.json");
    const gameplayPath = path.join(ws.root, "extracted", "cli-game", "gameplay", "gameplay.json");
    const report = parseGeneratedRulesJson(fs.readFileSync(reportPath, "utf-8"));
    expect(report.game).toBe("cli-game");
    expect(Object.keys(report.gameplay.entities)).toEqual(["foe", "hero", "orb"]);
    expect(JSON.parse(fs.readFileSync(gameplayPath, "utf-8"))).toEqual(report.gameplay);

    // Повторный CLI-запуск с тем же входом даёт тот же отчёт.
    const again = spawnSync(
      process.execPath,
      [distEntry, "generate-rules", ws.romPath, "--id", "cli-game", "--markup", markupPath, "--data-map", dataMapPath],
      { cwd: repoRoot, env: { ...process.env, WORKSPACE_PATH: ws.root }, encoding: "utf-8" },
    );
    expect(again.status).toBe(0);
    expect(fs.readFileSync(reportPath, "utf-8")).toBe(stringifyGeneratedRules(report));

    // Выход за пределы extracted запрещён.
    const escape = spawnSync(
      process.execPath,
      [distEntry, "generate-rules", ws.romPath, "outside.json", "--id", "cli-game"],
      { cwd: repoRoot, env: { ...process.env, WORKSPACE_PATH: ws.root }, encoding: "utf-8" },
    );
    expect(escape.status).toBe(1);
    expect(escape.stderr).toMatch(/Generate rules failed/);

    // Нельзя перезаписать отчёт именем gameplay.json.
    const clash = spawnSync(
      process.execPath,
      [distEntry, "generate-rules", ws.romPath, "extracted/cli-game/gameplay/gameplay.json", "--id", "cli-game"],
      { cwd: repoRoot, env: { ...process.env, WORKSPACE_PATH: ws.root }, encoding: "utf-8" },
    );
    expect(clash.status).toBe(1);
    expect(clash.stderr).toMatch(/must not be gameplay\.json/);

    // Вход вне workspace запрещён.
    const outside = spawnSync(
      process.execPath,
      [distEntry, "generate-rules", "roms/../outside.rom", "--id", "cli-game"],
      { cwd: repoRoot, env: { ...process.env, WORKSPACE_PATH: ws.root }, encoding: "utf-8" },
    );
    expect(outside.status).toBe(1);
  });
});
