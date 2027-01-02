// Этап 17.2: извлечение реальных таблиц/миссий/скриптов/текстов в game-model
// через data-map и трассы сценариев ввода (evidence/confidence).

import { afterEach, describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";
import {
  GAME_MODEL_EXTRACTION_FORMAT,
  GAME_MODEL_EXTRACTION_SCHEMA_VERSION,
  parseGameModelExtractionConfig,
  parseGameModelExtractionReportJson,
  validateGameModelExtractionConfig,
  validateGameModelExtractionReport,
} from "@ai-gen-reverser/contracts/game-model-extraction.js";
import { evaluateGameModelMission, parseGameModelJson } from "@ai-gen-reverser/contracts/game-model.js";
import { exportRemakePack } from "@ai-gen-reverser/builder/remake-export.js";
import { extractGameModel } from "@ai-gen-reverser/extractor/core/game-model-extract.js";
import { parseGenesisScenario } from "@ai-gen-reverser/extractor/core/scenario-genesis.js";
import { DUNE_PATH, REPO_WORKSPACE, makeTmpWorkspace } from "./helpers/fixture-rom.js";
import { setupSyntheticWorkspace, writeExtracted } from "./helpers/synthetic-remake-workspace.js";

let workspace: ReturnType<typeof makeTmpWorkspace> | null = null;

afterEach(() => {
  workspace?.cleanup();
  workspace = null;
});

const ROM_SIZE = 0x10000;
const DIRECTORY = 0x1000;
const HOUSE_NAME = 0x1800;
const PROFILE_NAME = 0x1810;
const SCENARIO_NAME = 0x1820;
const HOUSE_DATA = 0x2000;
const PROFILE_DATA = 0x2200;
const SCENARIO_DATA = 0x2600;
const SCENARIO_END = 0x2800;
const MISSION_TEXTS = 0x3000;

function writeCString(rom: Buffer, offset: number, value: string): void {
  Buffer.from(value, "latin1").copy(rom, offset);
  rom[offset + value.length] = 0;
}

/** Синтетический ROM: файловый каталог, HOUSE/PROFILE INI, сценарий и тексты миссии. */
function buildGameDataRom(): Buffer {
  const rom = Buffer.alloc(ROM_SIZE);
  rom.writeUInt32BE(0x00fffffc, 0);
  rom.writeUInt32BE(0x00000200, 4);
  rom.write("SEGA GENESIS    ", 0x100, 16, "ascii");
  rom.write("(C)TEST 2026.DEC", 0x110, 16, "ascii");
  rom.write("TEST ROM (DOMESTIC)".padEnd(48), 0x120, 48, "ascii");
  rom.write("TEST ROM (OVERSEAS)".padEnd(48), 0x150, 48, "ascii");
  rom.write("GM 00000000-00", 0x180, 14, "ascii");
  rom.writeUInt32BE(0, 0x1a0);
  rom.writeUInt32BE(ROM_SIZE - 1, 0x1a4);
  rom.writeUInt32BE(0x00ff0000, 0x1a8);
  rom.writeUInt32BE(0x00ffffff, 0x1ac);
  // move.w $1000.l,d0; move.w $2200.l,d0; bra.s -14 -> бесконечное чтение каталога/таблицы.
  Buffer.from("30390000100030390000220060f2", "hex").copy(rom, 0x200);

  writeCString(rom, HOUSE_NAME, "HOUSE.INI");
  writeCString(rom, PROFILE_NAME, "PROFILE.INI");
  writeCString(rom, SCENARIO_NAME, "SCENA001.INI");
  const entries: Array<[number, number]> = [
    [HOUSE_NAME, HOUSE_DATA],
    [PROFILE_NAME, PROFILE_DATA],
    [SCENARIO_NAME, SCENARIO_DATA],
    [0, 0],
  ];
  entries.forEach(([namePtr, dataPtr], index) => {
    rom.writeUInt32BE(namePtr, DIRECTORY + index * 8);
    rom.writeUInt32BE(dataPtr, DIRECTORY + index * 8 + 4);
  });

  const houseIni = ["[Atreides]", "Special=Infantry", "Recharge=60", ""].join("\r\n");
  const profileIni = [
    "[CONSTRUCT]",
    "Soldier= 100, 20, 50, 1, 0, 10, 20, 4",
    "Barracks= 300, 40, 400, 2, 2, 0, 100, 16",
    "[COMBAT]",
    "Soldier= 2, 3, 45, 5",
    "[RANKING]",
    "Recruit=100",
    "",
  ].join("\r\n");
  Buffer.from(houseIni, "latin1").copy(rom, HOUSE_DATA);
  Buffer.from(profileIni, "latin1").copy(rom, PROFILE_DATA);
  Buffer.from("scenario-script-bytes", "latin1").copy(rom, SCENARIO_DATA);
  let textOffset = MISSION_TEXTS;
  for (const text of [
    "Produce 250 credits for the house.",
    "Well done, commander!",
    "You have lost this region.",
    "Build a refinery near the spice field.",
  ]) {
    writeCString(rom, textOffset, text);
    textOffset += text.length + 1;
  }
  return rom;
}

function syntheticConfig(): Record<string, unknown> {
  return {
    dataMap: false,
    scenarios: [{ id: "idle", frames: 2, region: "ntsc", maxMemoryRecords: 20_000 }],
    files: {
      directoryAddress: "0x1000",
      endAddress: "0x2800",
      maxEntries: 8,
    },
    tables: [
      {
        id: "construct",
        file: "PROFILE.INI",
        section: "CONSTRUCT",
        role: "construct",
        columns: {
          cost: 0,
          buildTimeTicks: 1,
          hp: 2,
          armor: 3,
          techLevel: 4,
          weaponCode: 5,
          power: 6,
          size: 7,
        },
      },
      {
        id: "combat",
        file: "PROFILE.INI",
        section: "COMBAT",
        role: "combat",
        columns: { range: 0, damage: 1, reloadTicks: 2, speed: 3 },
      },
      {
        id: "ranking",
        file: "PROFILE.INI",
        section: "RANKING",
        role: "ranking",
        columns: { threshold: 0 },
      },
      {
        id: "house",
        file: "HOUSE.INI",
        section: "Atreides",
        mode: "key-value",
        role: "houses",
      },
    ],
    entities: {
      defaultFaction: "player",
      defaultKind: "unit",
      costResource: "credits",
      overrides: {
        Barracks: { kind: "building" },
      },
    },
    resources: {
      credits: { name: "Credits", initial: 100, max: 10000 },
    },
    maps: {
      arena: {
        width: 4,
        height: 4,
        defaultTerrain: "sand",
        terrain: {
          sand: { name: "Sand", passable: true, buildable: true },
          rock: { name: "Rock", passable: false },
        },
        zones: [{ id: "start", kind: "start", x: 0, y: 0, width: 2, height: 2 }],
      },
    },
    missions: {
      houses: [
        {
          id: "atreides",
          label: "House Atreides",
          filePrefix: "SCENA",
          textRange: { start: "0x3000", end: "0x3200" },
        },
      ],
      mapId: "arena",
      quotaKeyword: "credits",
      quotaResource: "credits",
    },
    scenes: { title: "title", hud: "hud" },
    scriptPatterns: ["*.EMC", "*.INI"],
  };
}

describe("game-model extraction: config (17.2)", () => {
  it("validates remake.gameModel config and defaults", () => {
    const parsed = parseGameModelExtractionConfig(syntheticConfig());
    expect(parsed.scenarios[0]?.region).toBe("ntsc");
    expect(parsed.entities?.buildTimeMsPerTick).toBe(1000);
    expect(parsed.scriptPatterns).toEqual(["*.EMC", "*.INI"]);
    expect(parsed.missions?.houses[0]?.roles).toEqual(["briefing", "victory", "defeat", "hint"]);
  });

  it("rejects malformed configs (events, columns, files, maps, patterns)", () => {
    const badEvents = syntheticConfig();
    badEvents.scenarios = [
      {
        id: "bad",
        frames: 10,
        events: [
          { frame: 5, buttons: ["start"] },
          { frame: 5, buttons: ["a"] },
        ],
      },
    ];
    expect(validateGameModelExtractionConfig(badEvents).success).toBe(false);

    const missingColumns = syntheticConfig();
    (missingColumns.tables as Array<Record<string, unknown>>)[0]!.columns = {};
    expect(() => parseGameModelExtractionConfig(missingColumns)).toThrow(/columns/);

    const duplicateTables = syntheticConfig();
    (duplicateTables.tables as Array<Record<string, unknown>>).push({
      id: "construct",
      file: "PROFILE.INI",
      section: "CONSTRUCT",
      role: "construct",
      columns: { hp: 2 },
    });
    expect(() => parseGameModelExtractionConfig(duplicateTables)).toThrow(/duplicate table id/);

    const missingFiles = syntheticConfig();
    delete missingFiles.files;
    expect(() => parseGameModelExtractionConfig(missingFiles)).toThrow(/files/);

    const badMap = syntheticConfig();
    (badMap.maps as Record<string, Record<string, unknown>>).arena!.cells = ["sand"];
    expect(() => parseGameModelExtractionConfig(badMap)).toThrow(/cells/);

    const badPattern = syntheticConfig();
    badPattern.scriptPatterns = ["*.EMC", "no-star"];
    expect(validateGameModelExtractionConfig(badPattern).success).toBe(false);

    const badRange = syntheticConfig();
    ((badRange.missions as Record<string, unknown>).houses as Array<Record<string, unknown>>)[0]!.textRange = {
      start: "0x3200",
      end: "0x3000",
    };
    expect(() => parseGameModelExtractionConfig(badRange)).toThrow(/textRange/);

    const scenarioBudget = syntheticConfig();
    scenarioBudget.scenarios = Array.from({ length: 16 }, (_, index) => ({
      id: `s${index}`,
      frames: 10,
      maxSteps: 20_000_000,
    }));
    expect(() => parseGameModelExtractionConfig(scenarioBudget)).toThrow(/total scenario step budget/);

    const fuzzBudget = syntheticConfig();
    fuzzBudget.dataMap = { fuzz: { iterations: 32, maxStepsPerRun: 5_000_000 } };
    expect(() => parseGameModelExtractionConfig(fuzzBudget)).toThrow(/data-map fuzz step budget/);

    const badOverrideResource = syntheticConfig();
    (
      (badOverrideResource.entities as Record<string, unknown>)
        .overrides as Record<string, Record<string, unknown>>
    ).Barracks!.incomePerSecond = { gold: 5 };
    expect(() => parseGameModelExtractionConfig(badOverrideResource)).toThrow(
      /resource 'gold' is not declared/,
    );

    const validScenarioFormat = syntheticConfig();
    (
      (validScenarioFormat.entities as Record<string, unknown>)
        .overrides as Record<string, Record<string, unknown>>
    ).Barracks!.storage = { credits: 50 };
    ((validScenarioFormat.missions as Record<string, unknown>).scenarioFormat = {
      kind: "genesis-scenario-v1",
      unitTypes: [null, null, null, null, "soldier"],
      structureTypes: ["barracks"],
      houseFactions: ["enemy", "enemy"],
      victoryIgnoredBuildings: ["barracks"],
    });
    const parsedFormat = parseGameModelExtractionConfig(validScenarioFormat);
    expect(parsedFormat.missions?.scenarioFormat).toMatchObject({
      kind: "genesis-scenario-v1",
      spawnTimeMsPerUnit: 1000,
      repeatMaxWaves: 64,
    });
    const tooManyStorageKeys = syntheticConfig();
    (
      (tooManyStorageKeys.entities as Record<string, unknown>)
        .overrides as Record<string, Record<string, unknown>>
    ).Barracks!.storage = Object.fromEntries(
      Array.from({ length: 65 }, (_, index) => [`r${index}`, 1]),
    );
    expect(() => parseGameModelExtractionConfig(tooManyStorageKeys)).toThrow(
      /resource 'r0' is not declared/,
    );
    const declaredTooManyStorage = syntheticConfig();
    declaredTooManyStorage.resources = Object.fromEntries(
      Array.from({ length: 65 }, (_, index) => [`r${index}`, { initial: 0 }]),
    );
    (
      (declaredTooManyStorage.entities as Record<string, unknown>)
        .overrides as Record<string, Record<string, unknown>>
    ).Barracks!.storage = Object.fromEntries(
      Array.from({ length: 65 }, (_, index) => [`r${index}`, 1]),
    );
    expect(() => parseGameModelExtractionConfig(declaredTooManyStorage)).toThrow(
      /storage declares more than 64 entries/,
    );
    const emptyFormat = syntheticConfig();
    ((emptyFormat.missions as Record<string, unknown>).scenarioFormat = {
      kind: "genesis-scenario-v1",
      unitTypes: [],
      structureTypes: ["barracks"],
      houseFactions: ["enemy"],
    });
    expect(validateGameModelExtractionConfig(emptyFormat).success).toBe(false);
  });
});

function buildGenesisScenarioBytes(): Buffer {
  const bytes: number[] = [];
  const u8 = (value: number) => bytes.push(value & 0xff);
  const u16 = (value: number) => {
    bytes.push((value >> 8) & 0xff, value & 0xff);
  };
  const record = (group: number, key: number, value: number) => {
    u8(group);
    u8(key);
    u16(value);
  };
  for (let key = 0; key <= 2; key++) {
    const text = Buffer.from(["LOSE", "WIN", "BRF"][key]!, "latin1");
    u8(0);
    u8(key);
    u16(text.length);
    bytes.push(...text);
  }
  const basicValues = [0, 0, 0, 0, 4, 6]; // keys 3..8: loseFlags=4, winFlags=6
  for (let index = 0; index < basicValues.length; index++) {
    record(0, index + 3, basicValues[index]!);
  }
  record(1, 0x53, 1);
  record(1, 0x42, 1);
  u16(65); // bloom list
  for (const [key, value] of [
    [0x51, 250],
    [0x43, 80],
    [0x42, 0x48],
    [0x4d, 5],
  ] as const) {
    record(3, key, value);
  }
  for (const [key, value] of [
    [0x51, 0],
    [0x43, 0],
    [0x42, 0x43],
    [0x4d, 5],
  ] as const) {
    record(2, key, value);
  }
  // UNITS: player soldier at (1,1), enemy soldier at (2,2)
  u8(8);
  u8(1);
  for (const value of [1, 4, 256, 65, 0, 3]) u16(value);
  u8(8);
  u8(2);
  for (const value of [0, 4, 256, 130, 0, 3]) u16(value);
  // STRUCTURES ID: player barracks at (1,2)
  u8(9);
  u8(0x49);
  for (const value of [10, 1, 8, 256, 129]) u16(value);
  // GEN: enemy barracks at (2,1)
  u8(9);
  u8(0x47);
  for (const value of [66, 0, 8]) u16(value);
  // REINFORCEMENTS: enemy soldier from enemy base in 2s, repeat '+'
  u8(10);
  u8(1);
  u16(0);
  u16(4);
  u16(6);
  u8(2);
  u8(0x2b);
  u8(0xff);
  u8(0xff);
  return Buffer.from(bytes);
}

describe("game-model extraction: genesis-scenario-v1 (20.3)", () => {
  it("декодирует размещения/спавны/кредиты/флаги и учитывает faction/ресурсы миссии", () => {
    workspace = makeTmpWorkspace();
    const rom = buildGameDataRom();
    const scenario = buildGenesisScenarioBytes();
    rom.fill(0, SCENARIO_DATA, SCENARIO_END);
    scenario.copy(rom, SCENARIO_DATA);
    const config = syntheticConfig();
    (config.files as Record<string, unknown>).fileEnds = {
      "SCENA001.INI": `0x${(SCENARIO_DATA + scenario.length).toString(16).padStart(6, "0")}`,
    };
    (
      (config.entities as Record<string, unknown>)
        .overrides as Record<string, Record<string, unknown>>
    ).Barracks!.storage = { credits: 50 };
    (config.missions as Record<string, unknown>).scenarioFormat = {
      kind: "genesis-scenario-v1",
      unitTypes: [null, null, null, null, "soldier"],
      structureTypes: Array.from({ length: 9 }, (_, index) => (index === 8 ? "barracks" : null)),
      victoryIgnoredBuildings: [],
      houseFactions: ["enemy", "enemy"],
      spawnTimeMsPerUnit: 1000,
      repeatMaxWaves: 1,
    };
    const result = extractGameModel(rom, {
      game: "dune",
      config,
      outputDir: path.join(workspace.root, "extracted", "dune", "game-model"),
    });
    const { model, report } = result;
    expect(report.warnings).toEqual([]);
    const mission = model.missions.atreides_mission1!;
    expect(mission.resources).toEqual({ credits: 80 });
    expect(mission.placements).toEqual(
      expect.arrayContaining([
        { id: "unit_1", type: "soldier", faction: "player", cell: { x: 1, y: 1 } },
        { id: "unit_2", type: "soldier", faction: "enemy", cell: { x: 2, y: 2 } },
        { id: "structure_10", type: "barracks", faction: "player", cell: { x: 1, y: 2 } },
        { id: "map_0", type: "barracks", faction: "enemy", cell: { x: 2, y: 1 } },
      ]),
    );
    expect(mission.spawns).toEqual([
      {
        id: "reinforcement_1",
        trigger: { kind: "time", atMs: 2000 },
        units: [
          {
            unitType: "soldier",
            faction: "enemy",
            count: 1,
            cell: { x: 2, y: 1 },
            delayMs: 0,
          },
        ],
        buildings: [],
        repeat: { everyMs: 2000, maxWaves: 1 },
      },
    ]);
    expect(mission.objectives[0]!.condition).toEqual({
      kind: "resourceAtLeast",
      resource: "credits",
      amount: 250,
    });
    expect(report.missions[0]).toMatchObject({
      objectiveConditionKind: "resourceAtLeast",
      quotaAmount: 250,
      startingCredits: 80,
      placements: 4,
      spawns: 1,
      loseFlags: 4,
      winFlags: 6,
    });
    expect(model.buildings.barracks?.storage).toEqual({ credits: 50 });
    const entities = mission.placements.map((placement) => ({
      id: placement.id,
      type: placement.type,
      kind: "building" as const,
      faction: placement.faction!,
      alive: true,
      built: false,
    }));
    // В синтетике soldier — unit, а не building: для оценки миссии важен только kind.
    expect(
      evaluateGameModelMission(model, "atreides_mission1", {
        resources: { credits: 80 },
        entities,
      }).status,
    ).toBe("pending");
    expect(
      evaluateGameModelMission(model, "atreides_mission1", {
        resources: { credits: 250 },
        entities,
      }).status,
    ).toBe("victory");
    expect(
      evaluateGameModelMission(model, "atreides_mission1", {
        resources: { credits: 80 },
        entities: entities.map((entity) =>
          entity.faction === "player" && entity.kind === "building"
            ? { ...entity, alive: false }
            : entity,
        ),
      }).status,
    ).toBe("defeat");
  });
});

describe("game-model extraction: synthetic ROM (17.2)", () => {
  it("extracts tables, entities, missions, scripts and texts with evidence/confidence", () => {
    workspace = makeTmpWorkspace();
    const rom = buildGameDataRom();
    const outputDir = path.join(workspace.root, "extracted", "dune", "game-model");
    const result = extractGameModel(rom, {
      game: "dune",
      config: syntheticConfig(),
      outputDir,
    });
    const { model, report } = result;

    expect(model.game).toBe("dune");
    expect(Object.keys(model.resources)).toEqual(["credits"]);
    expect(model.units.soldier).toMatchObject({
      name: "Soldier",
      faction: "player",
      hp: 50,
      speed: 5,
      attackRange: 2,
      cost: { credits: 100 },
      buildTimeMs: 20_000,
      stats: { armor: 1, techLevel: 0, weaponCode: 10, power: 20, size: 4, range: 2, damage: 3, reloadTicks: 45, speed: 5 },
    });
    expect(model.buildings.barracks).toMatchObject({
      name: "Barracks",
      hp: 400,
      footprint: { width: 1, height: 1 },
      cost: { credits: 300 },
      buildTimeMs: 40_000,
      stats: { armor: 2, techLevel: 2, weaponCode: 0, power: 100, size: 16 },
    });
    expect(model.missions.atreides_mission1).toMatchObject({
      name: "House Atreides: Mission 1",
      mapId: "arena",
      objectives: [
        {
          id: "primary",
          condition: { kind: "resourceAtLeast", resource: "credits", amount: 250 },
        },
      ],
      victory: { mode: "all", conditions: [{ kind: "objectiveComplete", objectiveId: "primary" }] },
    });

    expect(report.format).toBe(GAME_MODEL_EXTRACTION_FORMAT);
    expect(report.schemaVersion).toBe(GAME_MODEL_EXTRACTION_SCHEMA_VERSION);
    expect(report.dataMap.enabled).toBe(false);
    expect(report.scenarios[0]).toMatchObject({ id: "idle", frames: 2 });
    expect(report.tables.map((table) => table.id)).toEqual(["construct", "combat", "ranking", "house"]);
    expect(report.tables[0]!.rows.map((row) => row.key)).toEqual(["Soldier", "Barracks"]);
    expect(report.tables[0]!.confidence).toBe("high");
    expect(report.tables[0]!.evidence.some((item) => item.kind === "trace")).toBe(true);
    expect(report.tables[0]!.evidence.some((item) => item.kind === "file-directory")).toBe(true);
    expect(report.entities).toHaveLength(2);
    expect(report.entities[0]!.evidence.some((item) => item.kind === "trace")).toBe(true);
    expect(report.texts).toHaveLength(4);
    expect(report.texts[0]).toMatchObject({
      missionId: "atreides_mission1",
      role: "briefing",
      runtimeReads: 0,
      confidence: "medium",
      evidence: [
        { kind: "text-scan", ref: "text:atreides@0x003000" },
      ],
    });
    expect(report.missions[0]).toMatchObject({
      id: "atreides_mission1",
      house: "atreides",
      index: 1,
      scenarioFile: "SCENA001.INI",
      objectiveConditionKind: "resourceAtLeast",
      quotaAmount: 250,
    });
    expect(report.missions[0]!.textIds).toHaveLength(4);
    const scenarioScript = report.scripts.find((script) => script.file === "SCENA001.INI");
    expect(scenarioScript).toMatchObject({ kind: "scenario", missionId: "atreides_mission1" });
    expect(report.missions[0]!.scriptIds).toEqual([scenarioScript!.id]);
    expect(report.summary).toMatchObject({
      tables: 4,
      entities: 2,
      texts: 4,
      missions: 1,
      scripts: 3,
    });
    expect(report.summary.highConfidence + report.summary.mediumConfidence + report.summary.lowConfidence).toBe(
      report.summary.tables +
        report.summary.entities +
        report.summary.texts +
        report.summary.missions +
        report.summary.scripts,
    );

    const reportFromDisk = parseGameModelExtractionReportJson(fs.readFileSync(result.reportPath, "utf-8"));
    expect(reportFromDisk).toEqual(report);
    expect(validateGameModelExtractionReport(reportFromDisk).success).toBe(true);
    const modelFromDisk = parseGameModelJson(fs.readFileSync(result.modelPath, "utf-8"));
    expect(modelFromDisk).toEqual(model);

    const secondDir = path.join(workspace.root, "extracted", "dune", "game-model-2");
    const second = extractGameModel(rom, { game: "dune", config: syntheticConfig(), outputDir: secondDir });
    expect(second.model).toEqual(model);
    expect(second.report).toEqual(report);
  });

  it("reports missing sections/files and skips invalid entity rows with warnings", () => {
    workspace = makeTmpWorkspace();
    const rom = buildGameDataRom();
    const config = syntheticConfig();
    (config.tables as Array<Record<string, unknown>>).push({
      id: "missing",
      file: "PROFILE.INI",
      section: "NO_SUCH_SECTION",
      columns: { value: 0 },
    });
    expect(() =>
      extractGameModel(rom, {
        game: "dune",
        config,
        outputDir: path.join(workspace!.root, "extracted", "dune", "bad"),
      }),
    ).toThrow(/section 'NO_SUCH_SECTION' not found/);

    const missingFile = syntheticConfig();
    (missingFile.tables as Array<Record<string, unknown>>)[0]!.file = "OTHER.INI";
    expect(() =>
      extractGameModel(rom, {
        game: "dune",
        config: missingFile,
        outputDir: path.join(workspace!.root, "extracted", "dune", "bad2"),
      }),
    ).toThrow(/unknown ROM file 'OTHER.INI'/);

    const noHp = syntheticConfig();
    (noHp.tables as Array<Record<string, unknown>>).push({
      id: "construct_extra",
      file: "PROFILE.INI",
      section: "RANKING",
      role: "construct",
      columns: { value: 0 },
    });
    // Строка construct-таблицы без hp пропускается с warning, остальные сущности остаются.
    const result = extractGameModel(rom, {
      game: "dune",
      config: noHp,
      outputDir: path.join(workspace!.root, "extracted", "dune", "ok"),
    });
    expect(result.model.units.soldier).toBeDefined();
    expect(result.model.units.recruit).toBeUndefined();
    expect(result.model.buildings.barracks).toBeDefined();
    expect(result.report.warnings).toContain("entity 'Recruit': missing or invalid hp; row skipped");
  });

  it("validates directory boundaries, builds a fallback mission and rejects unknown startMission", () => {
    workspace = makeTmpWorkspace();
    const rom = buildGameDataRom();
    const overlap = syntheticConfig();
    (overlap.files as Record<string, unknown>).fileEnds = { "HOUSE.INI": "0x2300" };
    expect(() =>
      extractGameModel(rom, {
        game: "dune",
        config: overlap,
        outputDir: path.join(workspace!.root, "extracted", "dune", "overlap"),
      }),
    ).toThrow(/overlaps next file/);

    const duplicatePointer = Buffer.from(rom);
    duplicatePointer.writeUInt32BE(HOUSE_DATA, DIRECTORY + 8 + 4);
    expect(() =>
      extractGameModel(duplicatePointer, {
        game: "dune",
        config: syntheticConfig(),
        outputDir: path.join(workspace!.root, "extracted", "dune", "dup"),
      }),
    ).toThrow(/duplicate data pointer/);

    const fallback = syntheticConfig();
    delete fallback.missions;
    const fallbackResult = extractGameModel(rom, {
      game: "dune",
      config: fallback,
      outputDir: path.join(workspace!.root, "extracted", "dune", "fallback"),
    });
    expect(fallbackResult.model.missions.mission1).toBeDefined();
    expect(fallbackResult.report.missions[0]).toMatchObject({
      id: "mission1",
      confidence: "low",
      evidence: [{ kind: "config", ref: "remake.gameModel.missions" }],
    });

    const badStart = syntheticConfig();
    badStart.startMission = "missing_mission";
    expect(() =>
      extractGameModel(rom, {
        game: "dune",
        config: badStart,
        outputDir: path.join(workspace!.root, "extracted", "dune", "bad-start"),
      }),
    ).toThrow(/startMission 'missing_mission'/);
  });

  it("Builder exports the extracted game_model.json into the Remake Pack", async () => {
    workspace = makeTmpWorkspace();
    const extracted = await setupSyntheticWorkspace("dune", { withNative: false });
    try {
      const rom = buildGameDataRom();
      const outputDir = path.join(extracted.ws.root, "extracted", "dune", "game-model");
      const result = extractGameModel(rom, { game: "dune", config: syntheticConfig(), outputDir });
      writeExtracted(extracted.ws.root, "dune/game-model/game_model.json", fs.readFileSync(result.modelPath));
      const exported = await exportRemakePack({ workspaceRoot: extracted.ws.root, game: "dune" });
      expect(exported.pack.gameModel).toBe("assets/game-model/game_model.json");
      expect(exported.pack.assets.find((asset) => asset.path === "assets/game-model/game_model.json")).toMatchObject({
        kind: "game-model",
        mediaType: "application/json",
      });
    } finally {
      extracted.ws.cleanup();
    }
  });
});

describe("genesis-scenario decoder: negatives and limits (20.3)", () => {
  const valid = buildGenesisScenarioBytes();

  it("отклоняет обрезанные/хвостовые/неизвестные записи и превышение лимитов", () => {
    expect(() => parseGenesisScenario(valid.subarray(0, valid.length - 1))).toThrow(
      /unexpected end of data/,
    );
    expect(() => parseGenesisScenario(valid.subarray(0, valid.length - 2))).toThrow(
      /0xffff is missing/,
    );
    expect(() => parseGenesisScenario(Buffer.concat([valid, Buffer.from([0])]))).toThrow(
      /unexpected trailing bytes/,
    );
    const badMarker = Buffer.from(valid);
    badMarker[88] = 0x7f;
    expect(() => parseGenesisScenario(badMarker)).toThrow(/unknown record marker 0x7f/);
    const badSubtype = Buffer.from(valid);
    badSubtype[117] = 0x50;
    expect(() => parseGenesisScenario(badSubtype)).toThrow(/unknown section 9 subtype 0x50/);
    const badHouseField = Buffer.from(valid);
    badHouseField[57] = 0x5a;
    expect(() => parseGenesisScenario(badHouseField)).toThrow(/unknown house field 0x5a/);
    const longString = Buffer.from(valid);
    longString.writeUInt16BE(257, 2);
    expect(() => parseGenesisScenario(longString)).toThrow(/invalid string length/);
    const hugeBloomList = Buffer.from(valid);
    hugeBloomList.writeUInt16BE(4097, 52);
    expect(() => parseGenesisScenario(hugeBloomList)).toThrow(/bloom list length 4097 exceeds limit/);
    const manyRecords = Buffer.alloc(46 + 8193 * 4 + 2);
    valid.copy(manyRecords, 0, 0, 46);
    for (let index = 0; index < 8193; index++) {
      const offset = 46 + index * 4;
      manyRecords[offset] = 1;
      manyRecords[offset + 1] = 0x53;
      manyRecords.writeUInt16BE(1, offset + 2);
    }
    manyRecords.writeUInt16BE(0xffff, 46 + 8193 * 4);
    expect(() => parseGenesisScenario(manyRecords)).toThrow(/too many records/);
    const fakeTail = Buffer.from(valid.subarray(0, valid.length - 2));
    fakeTail[fakeTail.length - 2] = 0xff;
    fakeTail[fakeTail.length - 1] = 0xff;
    expect(() => parseGenesisScenario(fakeTail)).toThrow(/0xffff is missing/);
  });

  it("ограничивает предупреждения сценария 64 на миссию и группирует условия при >16 типах зданий", () => {
    workspace = makeTmpWorkspace();
    const rom = buildGameDataRom();
    const config = syntheticConfig();
    const unitsBuffer = Buffer.alloc(46 + 100 * 14 + 2);
    valid.copy(unitsBuffer, 0, 0, 46);
    for (let index = 0; index < 100; index++) {
      const offset = 46 + index * 14;
      unitsBuffer[offset] = 8;
      unitsBuffer[offset + 1] = index + 1;
      unitsBuffer.writeUInt16BE(1, offset + 2);
      unitsBuffer.writeUInt16BE(99, offset + 4); // unknown unit type
      unitsBuffer.writeUInt16BE(256, offset + 6);
      unitsBuffer.writeUInt16BE(65, offset + 8);
      unitsBuffer.writeUInt16BE(0, offset + 10);
      unitsBuffer.writeUInt16BE(3, offset + 12);
    }
    unitsBuffer.writeUInt16BE(0xffff, unitsBuffer.length - 2);
    rom.fill(0, SCENARIO_DATA, SCENARIO_END);
    unitsBuffer.copy(rom, SCENARIO_DATA);
    (config.files as Record<string, unknown>).fileEnds = {
      "SCENA001.INI": `0x${(SCENARIO_DATA + unitsBuffer.length).toString(16).padStart(6, "0")}`,
    };
    (config.missions as Record<string, unknown>).scenarioFormat = {
      kind: "genesis-scenario-v1",
      unitTypes: [null, null, null, null, "soldier"],
      structureTypes: ["barracks"],
      houseFactions: ["enemy", "enemy"],
    };
    const capped = extractGameModel(rom, {
      game: "dune",
      config,
      outputDir: path.join(workspace.root, "extracted", "dune", "capped-warnings"),
    });
    const scenarioWarnings = capped.report.warnings.filter((warning) =>
      warning.startsWith("missions: scenario 'SCENA001.INI':"),
    );
    expect(scenarioWarnings).toHaveLength(64);
    expect(scenarioWarnings.some((warning) => warning.includes("human house is not declared"))).toBe(
      true,
    );

    const romMany = buildGameDataRom();
    const rows = Array.from({ length: 20 }, (_, index) => `B${index}= 100, 16, 100, 1, 0, 0, 50, 2`);
    const profileIni = [
      "[CONSTRUCT]",
      ...rows,
      "[COMBAT]",
      "Soldier= 2, 3, 45, 5",
      "[RANKING]",
      "Recruit=100",
      "",
    ].join("\r\n");
    Buffer.from(profileIni, "latin1").copy(romMany, PROFILE_DATA);
    romMany[PROFILE_DATA + profileIni.length] = 0;
    romMany.fill(0, SCENARIO_DATA, SCENARIO_END);
    valid.copy(romMany, SCENARIO_DATA);
    const manyConfig = syntheticConfig();
    const overrides = (manyConfig.entities as Record<string, unknown>).overrides as Record<
      string,
      Record<string, unknown>
    >;
    for (let index = 0; index < 20; index++) {
      overrides[`B${index}`] = { kind: "building", id: `b${index}` };
    }
    (manyConfig.files as Record<string, unknown>).fileEnds = {
      "SCENA001.INI": `0x${(SCENARIO_DATA + valid.length).toString(16).padStart(6, "0")}`,
    };
    (manyConfig.missions as Record<string, unknown>).scenarioFormat = {
      kind: "genesis-scenario-v1",
      unitTypes: [null, null, null, null, null],
      structureTypes: Array.from({ length: 9 }, (_, index) => (index === 8 ? "b0" : null)),
      houseFactions: ["enemy", "enemy"],
    };
    const many = extractGameModel(romMany, {
      game: "dune",
      config: manyConfig,
      outputDir: path.join(workspace.root, "extracted", "dune", "many-buildings"),
    });
    expect(many.report.warnings).toEqual([]);
    expect(Object.keys(many.model.buildings).length).toBeGreaterThan(16);
    expect(many.model.missions.atreides_mission1?.placements.some((placement) => placement.type === "b0")).toBe(
      true,
    );
  });

  it("предупреждает о неизвестном repeat-флаге и падает в text-fallback при битом сценарии", () => {
    const unknownRepeat = Buffer.from(valid);
    unknownRepeat[145] = 0x7f;
    const parsed = parseGenesisScenario(unknownRepeat);
    expect(parsed.warnings).toContain("reinforcement 1: unknown repeat flag 0x7f");
    expect(parsed.reinforcements[0]?.repeat).toBe(false);

    workspace = makeTmpWorkspace();
    const rom = buildGameDataRom();
    Buffer.from("not-a-genesis-scenario", "latin1").copy(rom, SCENARIO_DATA);
    const config = syntheticConfig();
    (config.missions as Record<string, unknown>).scenarioFormat = {
      kind: "genesis-scenario-v1",
      unitTypes: [null, null, null, null, "soldier"],
      structureTypes: ["barracks"],
      houseFactions: ["enemy", "enemy"],
    };
    const result = extractGameModel(rom, {
      game: "dune",
      config,
      outputDir: path.join(workspace.root, "extracted", "dune", "game-model"),
    });
    expect(
      result.report.warnings.some((warning) =>
        warning.startsWith("missions: scenario 'SCENA001.INI':"),
      ),
    ).toBe(true);
    expect(result.model.missions.atreides_mission1?.placements).toEqual([]);
    expect(result.model.missions.atreides_mission1?.spawns).toEqual([]);
    expect(result.report.missions[0]).toMatchObject({
      objectiveConditionKind: "resourceAtLeast",
      quotaAmount: 250,
    });
  });

  it("предупреждает о доме вне houseFactions, неподдерживаемой локации и позиции вне карты", () => {
    workspace = makeTmpWorkspace();
    const rom = buildGameDataRom();
    const scenario = buildGenesisScenarioBytes();
    scenario.writeUInt16BE(3, 90); // house of unit 1 outside houseFactions (length 1)
    scenario.writeUInt16BE(4, 142); // unsupported reinforcement location
    scenario.writeUInt16BE(0x0fff, 130); // GEN position outside 4x4 map
    rom.fill(0, SCENARIO_DATA, SCENARIO_END);
    scenario.copy(rom, SCENARIO_DATA);
    const config = syntheticConfig();
    (config.files as Record<string, unknown>).fileEnds = {
      "SCENA001.INI": `0x${(SCENARIO_DATA + scenario.length).toString(16).padStart(6, "0")}`,
    };
    (config.missions as Record<string, unknown>).scenarioFormat = {
      kind: "genesis-scenario-v1",
      unitTypes: [null, null, null, null, "soldier"],
      structureTypes: Array.from({ length: 9 }, (_, index) => (index === 8 ? "barracks" : null)),
      houseFactions: ["enemy"],
    };
    const result = extractGameModel(rom, {
      game: "dune",
      config,
      outputDir: path.join(workspace.root, "extracted", "dune", "game-model"),
    });
    const warnings = result.report.warnings.join("\n");
    expect(warnings).toContain("house 3 is outside houseFactions");
    expect(warnings).toContain("unsupported location 4");
    expect(warnings).toContain("is outside map 4x4");
    expect(result.model.missions.atreides_mission1?.placements).toHaveLength(3);
    expect(result.model.missions.atreides_mission1?.spawns).toEqual([]);
  });
});

describe.skipIf(!fs.existsSync(DUNE_PATH))("game-model extraction: Dune (реальный ROM)", () => {
  it("извлекает реальные таблицы юнитов/зданий, 27 миссий, скрипты и тексты целей с evidence/confidence", () => {
    workspace = makeTmpWorkspace();
    const rom = fs.readFileSync(DUNE_PATH);
    const config = JSON.parse(
      fs.readFileSync(path.join(REPO_WORKSPACE, "games-configs", "dune.json"), "utf-8"),
    ) as { remake: { gameModel: unknown } };
    const result = extractGameModel(rom, {
      game: "dune",
      config: config.remake.gameModel,
      outputDir: path.join(workspace.root, "extracted", "dune", "game-model"),
    });
    const { model, report } = result;

    expect(Object.keys(model.units)).toHaveLength(27);
    expect(Object.keys(model.buildings)).toHaveLength(19);
    expect(Object.keys(model.missions)).toHaveLength(27);
    expect(model.units.infantry).toMatchObject({
      sprite: "unit_infantry",
      hp: 50,
      cost: { credits: 100 },
      attackRange: 2,
      speed: 5,
      stats: { armor: 1, damage: 3, reloadTicks: 45, size: 4 },
    });
    expect(model.buildings.barracks).toMatchObject({
      hp: 300,
      cost: { credits: 300 },
      stats: { armor: 2, power: 100, size: 18 },
    });
    expect(model.units.sandworm).toMatchObject({ faction: "neutral" });
    expect(model.units.carryall?.movement).toBe("air");
    expect(model.missions.atreides_mission1?.objectives[0]).toMatchObject({
      title: expect.stringContaining("Mentat"),
      condition: { kind: "resourceAtLeast", resource: "credits", amount: 1000 },
    });
    expect(model.startMission).toBe("atreides_mission1");
    expect(model.scenes).toMatchObject({ title: "title", select: "house-select", hud: "hud" });

    expect(report.texts).toHaveLength(108);
    expect(report.missions).toHaveLength(27);
    expect(report.scripts).toHaveLength(37);
    expect(report.scripts.map((script) => script.file)).toEqual(
      expect.arrayContaining(["BUILD.EMC", "PLAYER.EMC", "TEAM.EMC", "UNIT.EMC", "SCENA001.INI", "SCENH009.INI"]),
    );
    expect(report.scripts.find((script) => script.file === "UNIT.EMC")).toMatchObject({
      kind: "emc",
      byteLength: 19_116,
    });
    expect(report.tables.find((table) => table.id === "construct")?.rows).toHaveLength(46);
    expect(report.tables.find((table) => table.id === "combat")?.rows).toHaveLength(27);
    expect(report.tables.find((table) => table.id === "ranking")?.rows).toHaveLength(9);
    expect(report.dataMap).toMatchObject({ enabled: true });
    expect(report.dataMap.tables).toBeGreaterThan(100);
    expect(report.summary).toMatchObject({
      tables: 6,
      entities: 46,
      texts: 108,
      missions: 27,
      scripts: 37,
      mediumConfidence: 0,
      lowConfidence: 0,
    });
    expect(report.summary.highConfidence).toBe(224);
    expect(report.scenarios[0]).toMatchObject({ id: "boot", region: "ntsc", truncated: false });
    expect(report.texts[0]!.evidence.some((item) => item.kind === "data-map")).toBe(true);
    expect(report.texts[0]!.evidence.some((item) => item.kind === "trace")).toBe(true);
    expect(report.entities[0]!.evidence.some((item) => item.kind === "trace")).toBe(true);
    expect(report.warnings).toEqual([]);
    // Отчёт не содержит локальных путей/имени ROM.
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain("workspace");
    expect(serialized).not.toContain("Dune - The Battle");
    expect(parseGameModelJson(fs.readFileSync(result.modelPath, "utf-8"))).toEqual(model);
  });
});
