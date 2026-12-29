import { describe, it, expect, afterEach } from "vitest";
import * as fs from "fs";
import * as path from "path";
import {
  GAME_MODEL_FORMAT,
  GAME_MODEL_SCHEMA_VERSION,
  createInitialGameModelContext,
  evaluateGameModelCondition,
  evaluateGameModelMission,
  evaluateGameModelObjectives,
  evaluateGameModelSpawnTrigger,
  listGameModelSceneIds,
  gameModelConditionSchema,
  parseGameModel,
  parseGameModelJson,
  resolveGameModelScenes,
  validateGameModel,
  type GameModel,
  type GameModelCondition,
} from "@ai-gen-reverser/contracts/game-model.js";
import { parseRemakePack } from "@ai-gen-reverser/contracts/remake-pack.js";
import { buildBasePackFromRemakePack } from "@ai-gen-reverser/contracts/base-pack.js";
import {
  createGenericSlice,
  deriveGameRulesFromGameModel,
  selectGameModelMission,
} from "@ai-gen-reverser/studio/games/generic.js";
import { runStudioHeadless } from "@ai-gen-reverser/studio/studio-headless.js";
import { exportRemakePack } from "@ai-gen-reverser/builder/remake-export.js";
import { buildSyntheticRemakeFixture } from "./helpers/remake-fixture.js";
import {
  setupSyntheticWorkspace,
  writeExtracted,
  type SyntheticWorkspace,
} from "./helpers/synthetic-remake-workspace.js";

function baseModel(game = "dune"): Record<string, unknown> {
  return {
    schemaVersion: GAME_MODEL_SCHEMA_VERSION,
    format: GAME_MODEL_FORMAT,
    game,
    maps: {
      arena: {
        name: "Arena",
        width: 4,
        height: 4,
        cellWidth: 8,
        cellHeight: 8,
        terrain: {
          sand: { name: "Sand", passable: true, buildable: true, movementCost: 1 },
          rock: { name: "Rock", passable: false, buildable: false, movementCost: 1 },
        },
        cells: [
          "sand", "sand", "sand", "sand",
          "sand", "rock", "sand", "sand",
          "sand", "sand", "sand", "sand",
          "sand", "sand", "sand", "sand",
        ],
        zones: [
          { id: "base", kind: "start", x: 0, y: 0, width: 2, height: 2 },
          { id: "goal", kind: "goal", x: 2, y: 2, width: 2, height: 2 },
          { id: "spawn", kind: "spawn", x: 3, y: 3, width: 1, height: 1 },
          { id: "spice-field", kind: "resource", resource: "spice", x: 2, y: 0, width: 1, height: 1 },
        ],
      },
    },
    resources: {
      spice: { name: "Spice", initial: 100, max: 500, color: "#d9a441" },
      power: { name: "Power", initial: 0, max: 100 },
    },
    economy: { buildQueueMax: 4 },
    units: {
      hero: {
        name: "Hero",
        sprite: "missile",
        animation: "idle",
        faction: "player",
        hp: 3,
        stats: { damage: 1, fireCooldownMs: 120 },
        speed: 60,
        attackRange: 80,
        width: 16,
        height: 16,
        cost: { spice: 20 },
        buildTimeMs: 1000,
        tags: ["infantry"],
      },
      raider: {
        name: "Raider",
        sprite: "explosion",
        faction: "enemy",
        hp: 2,
        stats: { contactDamage: 1 },
        speed: 30,
        width: 16,
        height: 16,
        requires: ["factory"],
      },
    },
    buildings: {
      factory: {
        name: "Factory",
        sprite: "explosion",
        faction: "player",
        hp: 20,
        footprint: { width: 1, height: 1 },
        cost: { spice: 50, power: 10 },
        buildTimeMs: 2000,
        produces: ["hero"],
        storage: { spice: 100 },
        incomePerSecond: { spice: 0.5 },
      },
    },
    missions: {
      mission1: {
        name: "Mission 1",
        mapId: "arena",
        playerUnitType: "hero",
        placements: [
          { id: "hero-1", type: "hero", cell: { x: 1, y: 1 }, stats: { hp: 4 } },
          { id: "factory-1", type: "factory", cell: { x: 2, y: 2 } },
          { id: "raider-1", type: "raider", zoneId: "spawn" },
        ],
        variables: { missionMs: 600000, enemyChase: 1 },
        objectives: [
          {
            id: "destroy",
            title: "Destroy raiders",
            kind: "primary",
            condition: { kind: "entityDefeated", faction: "enemy", entityType: "raider", count: 1 },
          },
          {
            id: "harvest",
            title: "Harvest spice",
            kind: "bonus",
            condition: { kind: "resourceCollected", resource: "spice", amount: 50 },
            failCondition: { kind: "entityDefeated", faction: "player", entityType: "hero", count: 1 },
          },
        ],
        victory: { mode: "all", conditions: [{ kind: "objectiveComplete", objectiveId: "destroy" }] },
        defeat: {
          mode: "any",
          conditions: [
            { kind: "entityDefeated", faction: "player", entityType: "hero", count: 1 },
            { kind: "timeElapsed", ms: 600000 },
          ],
        },
        spawns: [
          {
            id: "wave-1",
            trigger: { kind: "time", atMs: 1000 },
            units: [{ unitType: "raider", count: 2, zoneId: "spawn" }],
            repeat: { everyMs: 5000, maxWaves: 2 },
          },
          {
            id: "reinforce",
            trigger: {
              kind: "condition",
              condition: { kind: "objectiveComplete", objectiveId: "destroy" },
            },
            buildings: [{ buildingType: "factory", count: 1, cell: { x: 0, y: 3 } }],
          },
          {
            id: "manual-wave",
            trigger: { kind: "manual" },
            units: [{ unitType: "hero", count: 1, x: 4, y: 4 }],
          },
        ],
        scenes: { hud: "hud-mission" },
      },
      mission2: {
        name: "Mission 2",
        mapId: "arena",
        placements: [{ type: "hero", x: 16, y: 16 }],
        victory: { conditions: [{ kind: "entityInZone", zoneId: "goal", faction: "player" }] },
        defeat: { conditions: [{ kind: "timeElapsed", ms: 90000 }] },
      },
    },
    startMission: "mission1",
    scenes: {
      title: "title",
      menu: "title",
      hud: "mission",
      victory: "mission",
      defeat: "mission",
    },
    warnings: [],
  };
}

function model(): GameModel {
  return parseGameModel(baseModel());
}

describe("game-model: contract schema (17.1)", () => {
  it("parses a full general model with defaults and round-trips JSON", () => {
    const parsed = model();
    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.format).toBe("game-model");
    expect(parsed.economy.buildQueueMax).toBe(4);
    expect(parsed.maps.arena!.zones.find((zone) => zone.id === "base")).toMatchObject({
      kind: "start",
      width: 2,
    });
    expect(parsed.missions.mission1!.spawns[0]!.units[0]!.count).toBe(2);
    expect(parsed.missions.mission2!.victory.mode).toBe("all");
    expect(parsed.missions.mission2!.defeat.mode).toBe("all");
    expect(parsed.maps.arena!.terrain.rock).toMatchObject({ passable: false, buildable: false });
    expect(parseGameModelJson(JSON.stringify(parsed))).toEqual(parsed);
    expect(gameModelConditionSchema.parse({ kind: "entitiesBuilt" })).toEqual({
      kind: "entitiesBuilt",
      entityKind: "any",
      count: 1,
    });
    expect(gameModelConditionSchema.parse({ kind: "entityDefeated" })).toEqual({
      kind: "entityDefeated",
      count: 1,
    });
  });

  it("rejects broken JSON and root-shape errors", () => {
    expect(() => parseGameModelJson("{broken")).toThrow(/Invalid game model JSON/);
    const result = validateGameModel({ ...baseModel(), schemaVersion: 2 });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.errors.join("; ")).toMatch(/schemaVersion/);
    const wrongFormat = validateGameModel({ ...baseModel(), format: "other" });
    expect(wrongFormat.success).toBe(false);
    const emptyMissions = validateGameModel({ ...baseModel(), missions: {} });
    expect(emptyMissions.success).toBe(false);
    if (!emptyMissions.success) expect(emptyMissions.errors.join("; ")).toMatch(/at least one mission/);
  });

  it("validates map dimensions, terrain, zone bounds and duplicate zones", () => {
    const badCells = baseModel();
    (badCells.maps as Record<string, Record<string, unknown>>).arena!.cells = ["sand"];
    let result = validateGameModel(badCells);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.errors.join("; ")).toMatch(/does not match width\*height/);

    const unknownTerrain = baseModel();
    ((unknownTerrain.maps as Record<string, Record<string, unknown>>).arena!.cells as string[])[0] = "lava";
    result = validateGameModel(unknownTerrain);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.errors.join("; ")).toMatch(/terrain 'lava'/);

    const badZone = baseModel();
    ((badZone.maps as Record<string, Record<string, unknown>>).arena!.zones as Array<Record<string, unknown>>)[1] = {
      id: "goal",
      x: 3,
      y: 3,
      width: 2,
      height: 2,
    };
    result = validateGameModel(badZone);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.errors.join("; ")).toMatch(/exceeds map bounds/);

    const duplicateZone = baseModel();
    ((duplicateZone.maps as Record<string, Record<string, unknown>>).arena!.zones as Array<Record<string, unknown>>).push({
      id: "base",
      x: 0,
      y: 0,
      width: 1,
      height: 1,
    });
    result = validateGameModel(duplicateZone);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.errors.join("; ")).toMatch(/duplicate zone id 'base'/);
  });

  it("validates resources, economy, unit/building types and references", () => {
    const badResource = baseModel();
    (badResource.resources as Record<string, Record<string, unknown>>).spice!.max = 10;
    let result = validateGameModel(badResource);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.errors.join("; ")).toMatch(/max 10 must be >= initial/);

    const collision = baseModel();
    (collision.buildings as Record<string, unknown>).hero = {
      faction: "player",
      hp: 5,
      footprint: { width: 1, height: 1 },
    };
    result = validateGameModel(collision);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.errors.join("; ")).toMatch(/declared in both units and buildings/);

    const unknownCost = baseModel();
    (unknownCost.units as Record<string, Record<string, unknown>>).hero!.cost = { gold: 10 };
    result = validateGameModel(unknownCost);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.errors.join("; ")).toMatch(/resource 'gold'/);

    const unknownZoneResource = baseModel();
    const zones = (unknownZoneResource.maps as Record<string, Record<string, unknown>>).arena!.zones as Array<
      Record<string, unknown>
    >;
    zones[3]!.resource = "water";
    result = validateGameModel(unknownZoneResource);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.errors.join("; ")).toMatch(/resource 'water'/);

    const badProduces = baseModel();
    (badProduces.buildings as Record<string, Record<string, unknown>>).factory!.produces = ["ghost"];
    result = validateGameModel(badProduces);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.errors.join("; ")).toMatch(/produces references unknown type 'ghost'/);

    const badStorage = baseModel();
    (badStorage.buildings as Record<string, Record<string, unknown>>).factory!.storage = { water: 10 };
    result = validateGameModel(badStorage);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.errors.join("; ")).toMatch(/resource 'water'/);

    const badIncome = baseModel();
    (badIncome.buildings as Record<string, Record<string, unknown>>).factory!.incomePerSecond = {
      power: 1,
      plasma: 1,
    };
    result = validateGameModel(badIncome);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.errors.join("; ")).toMatch(/resource 'plasma'/);
  });

  it("validates mission placements, objectives, conditions, spawns and scene references", () => {
    const unknownMap = baseModel();
    (unknownMap.missions as Record<string, Record<string, unknown>>).mission1!.mapId = "moon";
    let result = validateGameModel(unknownMap);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.errors.join("; ")).toMatch(/map 'moon'/);

    const badPlacementType = baseModel();
    ((badPlacementType.missions as Record<string, Record<string, unknown>>).mission1!.placements as Array<
      Record<string, unknown>
    >)[0]!.type = "ghost";
    result = validateGameModel(badPlacementType);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.errors.join("; ")).toMatch(/type 'ghost'/);

    const duplicatePlacement = baseModel();
    ((duplicatePlacement.missions as Record<string, Record<string, unknown>>).mission1!.placements as Array<
      Record<string, unknown>
    >)[1]!.id = "hero-1";
    result = validateGameModel(duplicatePlacement);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.errors.join("; ")).toMatch(/duplicate placement id 'hero-1'/);

    const noPosition = baseModel();
    delete ((noPosition.missions as Record<string, Record<string, unknown>>).mission1!.placements as Array<
      Record<string, unknown>
    >)[0]!.cell;
    result = validateGameModel(noPosition);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.errors.join("; ")).toMatch(/exactly one positioning form/);

    const twoPositions = baseModel();
    ((twoPositions.missions as Record<string, Record<string, unknown>>).mission1!.placements as Array<
      Record<string, unknown>
    >)[0]!.x = 8;
    ((twoPositions.missions as Record<string, Record<string, unknown>>).mission1!.placements as Array<
      Record<string, unknown>
    >)[0]!.y = 8;
    result = validateGameModel(twoPositions);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.errors.join("; ")).toMatch(/exactly one positioning form/);

    const outOfBoundsCell = baseModel();
    ((outOfBoundsCell.missions as Record<string, Record<string, unknown>>).mission1!.placements as Array<
      Record<string, unknown>
    >)[0]!.cell = { x: 9, y: 9 };
    result = validateGameModel(outOfBoundsCell);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.errors.join("; ")).toMatch(/outside map/);

    const edgePixel = baseModel();
    const edgePlacement = ((edgePixel.missions as Record<string, Record<string, unknown>>).mission1!
      .placements as Array<Record<string, unknown>>)[0]!;
    delete edgePlacement.cell;
    edgePlacement.x = 32;
    edgePlacement.y = 32;
    result = validateGameModel(edgePixel);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.errors.join("; ")).toMatch(/outside map pixel bounds/);

    const unknownZone = baseModel();
    ((unknownZone.missions as Record<string, Record<string, unknown>>).mission1!.placements as Array<
      Record<string, unknown>
    >)[2]!.zoneId = "moon";
    result = validateGameModel(unknownZone);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.errors.join("; ")).toMatch(/zone 'moon'/);

    const unknownEntityRef = baseModel();
    ((unknownEntityRef.missions as Record<string, Record<string, unknown>>).mission1!.objectives as Array<
      Record<string, unknown>
    >)[0]!.condition = { kind: "entityDefeated", entityType: "ghost" };
    result = validateGameModel(unknownEntityRef);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.errors.join("; ")).toMatch(/unknown entity type 'ghost'/);

    const unknownPlacementRef = baseModel();
    ((unknownPlacementRef.missions as Record<string, Record<string, unknown>>).mission1!.victory as Record<
      string,
      unknown
    >).conditions = [{ kind: "entityAlive", placementId: "ghost" }];
    result = validateGameModel(unknownPlacementRef);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.errors.join("; ")).toMatch(/placement 'ghost'/);

    const unknownObjectiveRef = baseModel();
    ((unknownObjectiveRef.missions as Record<string, Record<string, unknown>>).mission1!.victory as Record<
      string,
      unknown
    >).conditions = [{ kind: "objectiveComplete", objectiveId: "ghost" }];
    result = validateGameModel(unknownObjectiveRef);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.errors.join("; ")).toMatch(/objective 'ghost'/);

    const forwardObjectiveRef = baseModel();
    const objectives = (forwardObjectiveRef.missions as Record<string, Record<string, unknown>>).mission1!
      .objectives as Array<Record<string, unknown>>;
    objectives[0]!.condition = { kind: "objectiveComplete", objectiveId: "harvest" };
    result = validateGameModel(forwardObjectiveRef);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.errors.join("; ")).toMatch(/must be declared earlier/);

    const duplicateObjective = baseModel();
    const dupObjectives = (duplicateObjective.missions as Record<string, Record<string, unknown>>).mission1!
      .objectives as Array<Record<string, unknown>>;
    dupObjectives[1]!.id = "destroy";
    result = validateGameModel(duplicateObjective);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.errors.join("; ")).toMatch(/duplicate objective id 'destroy'/);

    const unknownResourceRef = baseModel();
    ((unknownResourceRef.missions as Record<string, Record<string, unknown>>).mission1!.objectives as Array<
      Record<string, unknown>
    >)[1]!.condition = { kind: "resourceAtLeast", resource: "water", amount: 1 };
    result = validateGameModel(unknownResourceRef);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.errors.join("; ")).toMatch(/resource 'water'/);

    const unknownBuiltType = baseModel();
    ((unknownBuiltType.missions as Record<string, Record<string, unknown>>).mission1!.victory as Record<
      string,
      unknown
    >).conditions = [{ kind: "entitiesBuilt", entityType: "ghost" }];
    result = validateGameModel(unknownBuiltType);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.errors.join("; ")).toMatch(/unknown entity type 'ghost'/);

    const badSpawnUnit = baseModel();
    (((badSpawnUnit.missions as Record<string, Record<string, unknown>>).mission1!.spawns as Array<
      Record<string, unknown>
    >)[0]!.units as Array<Record<string, unknown>>)[0]!.unitType = "ghost";
    result = validateGameModel(badSpawnUnit);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.errors.join("; ")).toMatch(/unit 'ghost'/);

    const badSpawnBuilding = baseModel();
    (((badSpawnBuilding.missions as Record<string, Record<string, unknown>>).mission1!.spawns as Array<
      Record<string, unknown>
    >)[1]!.buildings as Array<Record<string, unknown>>)[0]!.buildingType = "tower";
    result = validateGameModel(badSpawnBuilding);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.errors.join("; ")).toMatch(/building 'tower'/);

    const emptySpawn = baseModel();
    (((emptySpawn.missions as Record<string, Record<string, unknown>>).mission1!.spawns as Array<
      Record<string, unknown>
    >)[2]!.units as Array<Record<string, unknown>>).length = 0;
    result = validateGameModel(emptySpawn);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.errors.join("; ")).toMatch(/at least one unit or building/);

    const duplicateSpawn = baseModel();
    (((duplicateSpawn.missions as Record<string, Record<string, unknown>>).mission1!.spawns as Array<
      Record<string, unknown>
    >)[1]!.id) = "wave-1";
    result = validateGameModel(duplicateSpawn);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.errors.join("; ")).toMatch(/duplicate spawn id 'wave-1'/);

    const manySpawns = baseModel();
    const spawns = (manySpawns.missions as Record<string, Record<string, unknown>>).mission1!
      .spawns as Array<Record<string, unknown>>;
    spawns.push({
      id: "big-wave",
      trigger: { kind: "manual" },
      units: Array.from({ length: 17 }, () => ({
        unitType: "raider",
        count: 256,
        zoneId: "spawn",
      })),
    });
    result = validateGameModel(manySpawns);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.errors.join("; ")).toMatch(/more than 4096 units/);

    const manyBuildings = baseModel();
    const buildingSpawns = (manyBuildings.missions as Record<string, Record<string, unknown>>).mission1!
      .spawns as Array<Record<string, unknown>>;
    buildingSpawns.push({
      id: "big-buildings",
      trigger: { kind: "manual" },
      buildings: Array.from({ length: 9 }, () => ({
        buildingType: "factory",
        count: 64,
        cell: { x: 0, y: 3 },
      })),
    });
    result = validateGameModel(manyBuildings);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.errors.join("; ")).toMatch(/more than 512 buildings/);

    const unknownStart = baseModel();
    unknownStart.startMission = "mission9";
    result = validateGameModel(unknownStart);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.errors.join("; ")).toMatch(/mission 'mission9'/);

    const unknownSceneResource = baseModel();
    ((unknownSceneResource.missions as Record<string, Record<string, unknown>>).mission1!.objectives as Array<
      Record<string, unknown>
    >)[0]!.condition = { kind: "entityInZone", zoneId: "moon" };
    result = validateGameModel(unknownSceneResource);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.errors.join("; ")).toMatch(/zone 'moon'/);
  });

  it("preflights very deep raw conditions without stack overflow and enforces key/size limits", () => {
    const deep = baseModel();
    let condition: Record<string, unknown> = { kind: "timeElapsed", ms: 1 };
    for (let i = 0; i < 2000; i++) condition = { kind: "not", condition };
    ((deep.missions as Record<string, Record<string, unknown>>).mission1!.victory as Record<string, unknown>)
      .conditions = [condition];
    const deepResult = validateGameModel(deep);
    expect(deepResult.success).toBe(false);
    if (!deepResult.success) expect(deepResult.errors.join("; ")).toMatch(/nesting exceeds maximum depth 8/);
    expect(() => parseGameModel(deep)).toThrow(/nesting exceeds maximum depth 8/);

    const tooManyStats = baseModel();
    const stats: Record<string, number> = {};
    for (let i = 0; i < 65; i++) stats[`stat${i}`] = i;
    (tooManyStats.units as Record<string, Record<string, unknown>>).hero!.stats = stats;
    const statsResult = validateGameModel(tooManyStats);
    expect(statsResult.success).toBe(false);
    if (!statsResult.success) expect(statsResult.errors.join("; ")).toMatch(/more than 64 entries/);

    expect(() => parseGameModelJson(JSON.stringify({ big: "x".repeat(2_000_001) }))).toThrow(
      /exceeds 2000000 bytes/,
    );
  });

  it("uses own-property lookups for missions and evaluation maps", () => {
    const parsed = model();
    expect(() => resolveGameModelScenes(parsed, "toString")).toThrow(/Unknown mission/);
    expect(() => evaluateGameModelMission(parsed, "constructor")).toThrow(/Unknown mission/);
    expect(() => createInitialGameModelContext(parsed, "toString")).toThrow(/Unknown mission/);
    expect(
      evaluateGameModelCondition(
        { kind: "resourceAtLeast", resource: "toString", amount: 1 },
        { resources: {} },
        parsed,
        parsed.missions.mission1!,
      ),
    ).toBe(false);
    expect(
      evaluateGameModelCondition(
        { kind: "variable", name: "constructor", op: "==", value: 0 },
        { variables: {} },
        parsed,
        parsed.missions.mission1!,
      ),
    ).toBe(true);
    expect(
      evaluateGameModelCondition(
        { kind: "objectiveComplete", objectiveId: "toString" },
        { objectives: {} },
        parsed,
        parsed.missions.mission1!,
      ),
    ).toBe(false);
  });

  it("rejects condition trees deeper than 8 or with more than 128 nodes", () => {
    const deep = baseModel();
    let condition: GameModelCondition = { kind: "timeElapsed", ms: 1 };
    for (let i = 0; i < 9; i++) condition = { kind: "not", condition };
    ((deep.missions as Record<string, Record<string, unknown>>).mission1!.victory as Record<string, unknown>)
      .conditions = [condition];
    const depthResult = validateGameModel(deep);
    expect(depthResult.success).toBe(false);
    if (!depthResult.success) expect(depthResult.errors.join("; ")).toMatch(/nesting exceeds maximum depth 8/);

    const wide = baseModel();
    const leaves: GameModelCondition[] = Array.from({ length: 16 }, () => ({
      kind: "timeElapsed",
      ms: 1,
    }));
    const tree: GameModelCondition = {
      kind: "allOf",
      conditions: Array.from({ length: 16 }, () => ({ kind: "anyOf", conditions: leaves })),
    };
    ((wide.missions as Record<string, Record<string, unknown>>).mission1!.victory as Record<string, unknown>)
      .conditions = [tree];
    const wideResult = validateGameModel(wide);
    expect(wideResult.success).toBe(false);
    if (!wideResult.success) expect(wideResult.errors.join("; ")).toMatch(/exceeds maximum of 128 nodes/);
  });
});

describe("game-model: deterministic condition/objective/mission evaluation (17.1)", () => {
  const parsed = model();
  const mission = parsed.missions.mission1!;
  const context = createInitialGameModelContext(parsed);

  it("evaluates every condition kind without game-specific branching", () => {
    const allConditions: Array<[GameModelCondition, boolean]> = [
      [{ kind: "entityDefeated", faction: "enemy", entityType: "raider", count: 1 }, false],
      [{ kind: "entityAlive", faction: "player", entityType: "hero", atLeast: 1 }, true],
      [{ kind: "entityAlive", placementId: "hero-1", atLeast: 1 }, true],
      [{ kind: "entityInZone", zoneId: "base", faction: "player", atLeast: 1 }, true],
      [{ kind: "entityInZone", zoneId: "goal", faction: "player", entityType: "hero", atLeast: 1 }, false],
      [{ kind: "resourceAtLeast", resource: "spice", amount: 100 }, true],
      [{ kind: "resourceAtLeast", resource: "spice", amount: 101 }, false],
      [{ kind: "resourceCollected", resource: "spice", amount: 1 }, false],
      [{ kind: "entitiesBuilt", entityKind: "building", entityType: "factory", count: 1 }, true],
      [{ kind: "entitiesBuilt", entityKind: "unit", count: 1 }, false],
      [{ kind: "entitiesBuilt", entityKind: "any", count: 1 }, true],
      [{ kind: "timeElapsed", ms: 999 }, true],
      [{ kind: "timeElapsed", ms: 1001 }, false],
      [{ kind: "variable", name: "score", op: "==", value: 5 }, true],
      [{ kind: "not", condition: { kind: "variable", name: "score", op: "!=", value: 5 } }, true],
      [
        {
          kind: "allOf",
          conditions: [
            { kind: "timeElapsed", ms: 1000 },
            { kind: "entityAlive", faction: "player", atLeast: 1 },
          ],
        },
        true,
      ],
      [
        {
          kind: "anyOf",
          conditions: [
            { kind: "timeElapsed", ms: 10_000_000 },
            { kind: "entityAlive", faction: "player", atLeast: 1 },
          ],
        },
        true,
      ],
    ];
    const evalContext = {
      elapsedMs: 1000,
      variables: { score: 5 },
      resources: { spice: 100 },
      collectedResources: { spice: 0 },
      objectives: {},
      entities: [
        {
          id: "hero-1",
          type: "hero",
          kind: "unit" as const,
          faction: "player" as const,
          alive: true,
          built: false,
          x: 8,
          y: 8,
        },
        {
          id: "factory-1",
          type: "factory",
          kind: "building" as const,
          faction: "player" as const,
          alive: true,
          built: true,
          x: 16,
          y: 16,
        },
        {
          id: "raider-1",
          type: "raider",
          kind: "unit" as const,
          faction: "enemy" as const,
          alive: true,
          built: false,
          zoneId: "spawn",
        },
      ],
    };
    for (const [condition, expected] of allConditions) {
      expect(evaluateGameModelCondition(condition, evalContext, parsed, mission), JSON.stringify(condition)).toBe(expected);
    }
    expect(evalContext.resources.spice).toBe(100);

    const variableCases: Array<["==" | "!=" | "<" | "<=" | ">" | ">=", number, boolean]> = [
      ["==", 5, true],
      ["==", 4, false],
      ["!=", 4, true],
      ["<", 6, true],
      ["<", 5, false],
      ["<=", 5, true],
      [">", 4, true],
      [">", 5, false],
      [">=", 5, true],
    ];
    for (const [op, value, expected] of variableCases) {
      expect(
        evaluateGameModelCondition(
          { kind: "variable", name: "score", op, value },
          evalContext,
          parsed,
          mission,
        ),
        `score ${op} ${value}`,
      ).toBe(expected);
    }
    expect(
      evaluateGameModelCondition(
        { kind: "objectiveFailed", objectiveId: "harvest" },
        { objectives: { harvest: "failed" } },
        parsed,
        mission,
      ),
    ).toBe(true);
    expect(
      evaluateGameModelCondition(
        { kind: "objectiveFailed", objectiveId: "harvest" },
        { objectives: { harvest: "complete" } },
        parsed,
        mission,
      ),
    ).toBe(false);
    expect(
      evaluateGameModelCondition(
        { kind: "entityInZone", zoneId: "spawn", faction: "enemy", atLeast: 1 },
        {
          entities: [
            {
              type: "raider",
              kind: "unit",
              faction: "enemy",
              alive: true,
              zoneId: "spawn",
            },
          ],
        },
        parsed,
        mission,
      ),
    ).toBe(true);
  });

  it("computes objective statuses and victory/defeat with defeat precedence", () => {
    const initial = evaluateGameModelMission(parsed, "mission1", context);
    expect(initial.status).toBe("pending");
    expect(initial.objectives).toEqual({ destroy: "pending", harvest: "pending" });

    const entities = [
      { id: "hero-1", type: "hero", kind: "unit" as const, faction: "player" as const, alive: true, x: 8, y: 8 },
      { id: "raider-1", type: "raider", kind: "unit" as const, faction: "enemy" as const, alive: false, x: 24, y: 24 },
    ];
    const won = evaluateGameModelMission(parsed, "mission1", {
      ...context,
      collectedResources: { spice: 60 },
      entities,
    });
    expect(won.objectives).toEqual({ destroy: "complete", harvest: "complete" });
    expect(won.victory).toBe(true);
    expect(won.defeat).toBe(false);
    expect(won.status).toBe("victory");

    const lostHero = evaluateGameModelMission(
      parsed,
      "mission1",
      { ...context, entities: [entities[0]!, { ...entities[1]!, alive: true }] },
    );
    expect(lostHero.objectives.harvest).toBe("pending");
    const deadHero = evaluateGameModelMission(parsed, "mission1", {
      ...context,
      entities: [
        { id: "hero-1", type: "hero", kind: "unit", faction: "player", alive: false, x: 8, y: 8 },
        entities[1]!,
      ],
    });
    expect(deadHero.objectives.harvest).toBe("failed");
    expect(deadHero.defeat).toBe(true);
    expect(deadHero.status).toBe("defeat");

    const timeout = evaluateGameModelMission(parsed, "mission1", {
      ...context,
      elapsedMs: 600000,
      entities,
    });
    expect(timeout.defeat).toBe(true);
    expect(timeout.victory).toBe(true);
    expect(timeout.status).toBe("defeat");

    const statuses = evaluateGameModelObjectives(parsed, mission, {
      ...context,
      entities,
    });
    expect(statuses).toEqual({ destroy: "complete", harvest: "pending" });

    expect(
      evaluateGameModelCondition(
        { kind: "resourceAtLeast", resource: "spice", amount: 1 },
        {},
        parsed,
        mission,
      ),
    ).toBe(false);
    expect(
      evaluateGameModelCondition(
        { kind: "variable", name: "missing", op: "==", value: 0 },
        {},
        parsed,
        mission,
      ),
    ).toBe(true);
    expect(createInitialGameModelContext(parsed, "mission1")).toMatchObject({
      variables: { missionMs: 600000, enemyChase: 1 },
      objectives: { destroy: "pending", harvest: "pending" },
      resources: { spice: 100, power: 0 },
    });
    expect(() => createInitialGameModelContext(parsed, "nope")).toThrow(/Unknown mission/);
  });

  it("evaluates spawn triggers and scene cooperation helpers", () => {
    expect(evaluateGameModelSpawnTrigger(mission.spawns[0]!.trigger, { elapsedMs: 999 }, parsed, mission)).toBe(false);
    expect(evaluateGameModelSpawnTrigger(mission.spawns[0]!.trigger, { elapsedMs: 1000 }, parsed, mission)).toBe(true);
    expect(evaluateGameModelSpawnTrigger(mission.spawns[1]!.trigger, { objectives: {} }, parsed, mission)).toBe(false);
    expect(
      evaluateGameModelSpawnTrigger(
        mission.spawns[1]!.trigger,
        { objectives: { destroy: "complete" } },
        parsed,
        mission,
      ),
    ).toBe(true);
    expect(evaluateGameModelSpawnTrigger(mission.spawns[2]!.trigger, { elapsedMs: 1e9 }, parsed, mission)).toBe(false);

    expect(resolveGameModelScenes(parsed, "mission1")).toMatchObject({
      title: "title",
      hud: "hud-mission",
      victory: "mission",
    });
    expect(resolveGameModelScenes(parsed, "mission2").hud).toBe("mission");
    expect(listGameModelSceneIds(parsed)).toEqual(["hud-mission", "mission", "title"]);
    expect(() => resolveGameModelScenes(parsed, "nope")).toThrow(/Unknown mission/);
  });

  it("derives generic GameSlice rules and model scenes from the model", () => {
    const rules = deriveGameRulesFromGameModel(parsed, mission);
    expect(rules).toMatchObject({
      victory: "defeatEnemies",
      defeat: ["playerDead", "timeout"],
      missionMs: 600000,
      enemyChase: true,
    });
    const mission2 = parsed.missions.mission2!;
    const rules2 = deriveGameRulesFromGameModel(parsed, mission2);
    expect(rules2).toMatchObject({
      victory: "reachGoal",
      defeat: ["timeout"],
      missionMs: 90000,
      goal: { x: 16, y: 16, width: 16, height: 16 },
    });
    const negatedModel = parseGameModel({
      ...baseModel(),
      startMission: "negated",
      missions: {
        negated: {
          mapId: "arena",
          placements: [{ type: "hero", cell: { x: 1, y: 1 } }],
          victory: { conditions: [{ kind: "not", condition: { kind: "timeElapsed", ms: 1 } }] },
          defeat: { conditions: [{ kind: "not", condition: { kind: "timeElapsed", ms: 1 } }] },
        },
      },
    });
    const negatedRules = deriveGameRulesFromGameModel(negatedModel, negatedModel.missions.negated!);
    // `not` не разворачивается в противоположное условие совместимого маппинга.
    expect(negatedRules.defeat).toEqual(["playerDead"]);
    expect(negatedRules.missionMs).toBeUndefined();

    const anyOfModel = parseGameModel({
      ...baseModel(),
      startMission: "mixed",
      missions: {
        mixed: {
          mapId: "arena",
          placements: [{ type: "hero", cell: { x: 1, y: 1 } }],
          victory: {
            mode: "any",
            conditions: [
              { kind: "entityInZone", zoneId: "goal", faction: "player" },
              { kind: "timeElapsed", ms: 5000 },
            ],
          },
          defeat: { conditions: [{ kind: "timeElapsed", ms: 100 }] },
        },
      },
    });
    expect(deriveGameRulesFromGameModel(anyOfModel, anyOfModel.missions.mixed!).victory).toBe("reachGoal");
    const rawNoStart = baseModel();
    delete rawNoStart.startMission;
    const parsedNoStart = parseGameModel(rawNoStart);
    expect(selectGameModelMission(parsedNoStart)?.missionId).toBe("mission1");

    const fixture = buildSyntheticRemakeFixture();
    const pack = parseRemakePack({
      ...fixture.pack,
      scenes: [
        ...fixture.pack.scenes,
        {
          id: "hud-mission",
          kind: "hud",
          title: "Mission HUD",
          background: fixture.pack.scenes[0]!.background,
        },
      ],
      gameModel: "assets/game-model/game_model.json",
      assets: [
        ...fixture.pack.assets,
        {
          path: "assets/game-model/game_model.json",
          kind: "game-model",
          mediaType: "application/json",
        },
      ],
    });
    const slice = createGenericSlice({
      pack,
      gameplay: null,
      gameModel: parsed,
      levelAssets: new Map(),
    });
    expect(slice.entities.hero).toMatchObject({
      faction: "player",
      sprite: "missile",
      animation: "idle",
      width: 16,
      height: 16,
      speed: 60,
      attackRange: 80,
      stats: { hp: 3, damage: 1, fireCooldownMs: 120 },
    });
    expect(slice.entities.factory).toMatchObject({ width: 8, height: 8, stats: { hp: 20 } });
    expect(slice.initialEntities).toEqual([
      { id: "hero-1", type: "hero", x: 8, y: 8, stats: { hp: 4 } },
      { id: "factory-1", type: "factory", x: 16, y: 16 },
      { id: "raider-1", type: "raider", x: 28, y: 28 },
    ]);
    expect(slice.playerType).toBe("hero");
    expect(slice.labels).toEqual({ missionName: "Mission 1" });
    expect(slice.hudSceneId).toBe("hud-mission");
    expect(slice.rules).toMatchObject({
      victory: "defeatEnemies",
      defeat: ["playerDead", "timeout"],
      missionMs: 600000,
    });
    expect(slice.initialVariables).toEqual({ missionMs: 600000, enemyChase: 1 });
  });
});

describe("game-model: pack/builder wiring (17.1)", () => {
  let ws: SyntheticWorkspace | null = null;
  afterEach(() => {
    ws?.ws.cleanup();
    ws = null;
  });

  it("Studio headless uses pack.gameModel like browser main.ts", () => {
    const fixture = buildSyntheticRemakeFixture();
    const model = baseModel("dune");
    const withModelPack = parseRemakePack({
      ...fixture.pack,
      gameModel: "assets/game-model/game_model.json",
      assets: [
        ...fixture.pack.assets,
        {
          path: "assets/game-model/game_model.json",
          kind: "game-model",
          mediaType: "application/json",
        },
      ],
    });
    const assets = new Map<string, Buffer>();
    for (const [assetPath, bytes] of fixture.assets) {
      assets.set(assetPath, Buffer.from(bytes));
    }
    assets.set("assets/game-model/game_model.json", Buffer.from(JSON.stringify(model)));
    const baseWithModel = buildBasePackFromRemakePack(withModelPack);
    const baseWithoutModel = buildBasePackFromRemakePack(fixture.pack);

    const without = runStudioHeadless({
      game: "dune",
      base: baseWithoutModel,
      project: null,
      baseAssets: assets,
      maxFrames: 80,
    });
    const withModel = runStudioHeadless({
      game: "dune",
      base: baseWithModel,
      project: null,
      baseAssets: assets,
      maxFrames: 80,
    });
    expect(without.ok, without.error).toBe(true);
    expect(withModel.ok, withModel.error).toBe(true);
    expect(withModel.deterministic).toBe(true);
    expect(withModel.digest).not.toBe(without.digest);

    const foreignAssets = new Map(assets);
    foreignAssets.set(
      "assets/game-model/game_model.json",
      Buffer.from(JSON.stringify(baseModel("other"))),
    );
    const foreign = runStudioHeadless({
      game: "dune",
      base: baseWithModel,
      project: null,
      baseAssets: foreignAssets,
      maxFrames: 20,
    });
    expect(foreign.ok).toBe(false);
    expect(foreign.error).toMatch(/does not match pack game/);

    const missingAssets = new Map(assets);
    missingAssets.delete("assets/game-model/game_model.json");
    const missing = runStudioHeadless({
      game: "dune",
      base: baseWithModel,
      project: null,
      baseAssets: missingAssets,
      maxFrames: 20,
    });
    expect(missing.ok).toBe(false);
    expect(missing.error).toMatch(/game model asset .* is missing/);
  });

  it("pack validation requires the gameModel asset to be declared", () => {
    const fixture = buildSyntheticRemakeFixture();
    expect(() =>
      parseRemakePack({ ...fixture.pack, gameModel: "assets/game-model/game_model.json" }),
    ).toThrow(/not declared in assets/);
    const pack = parseRemakePack({
      ...fixture.pack,
      gameModel: "assets/game-model/game_model.json",
      assets: [
        ...fixture.pack.assets,
        { path: "assets/game-model/game_model.json", kind: "game-model", mediaType: "application/json" },
      ],
    });
    expect(pack.gameModel).toBe("assets/game-model/game_model.json");
  });

  it("Builder exports extracted game-model asset and skips invalid/foreign models", async () => {
    const synthetic = await setupSyntheticWorkspace("dune", { withNative: false });
    ws = synthetic;
    writeExtracted(ws.ws.root, "dune/game-model/game_model.json", JSON.stringify(baseModel("dune")));
    const exported = await exportRemakePack({ workspaceRoot: ws.ws.root, game: "dune" });
    expect(exported.pack.gameModel).toBe("assets/game-model/game_model.json");
    expect(exported.pack.assets.find((asset) => asset.path === "assets/game-model/game_model.json")).toMatchObject({
      kind: "game-model",
      mediaType: "application/json",
    });
    expect(exported.basePack.assets.some((asset) => asset.path === "assets/game-model/game_model.json")).toBe(true);
    const exportedModelPath = path.join(
      exported.absoluteRemakeDir,
      "assets",
      "game-model",
      "game_model.json",
    );
    expect(fs.existsSync(exportedModelPath)).toBe(true);
    expect(parseGameModelJson(fs.readFileSync(exportedModelPath, "utf-8")).game).toBe("dune");

    writeExtracted(ws.ws.root, "dune/game-model/game_model.json", JSON.stringify(baseModel("other")));
    const foreign = await exportRemakePack({ workspaceRoot: ws.ws.root, game: "dune" });
    expect(foreign.pack.gameModel).toBeUndefined();
    expect(foreign.warnings.some((warning) => warning.includes("does not match game"))).toBe(true);

    writeExtracted(ws.ws.root, "dune/game-model/game_model.json", "{broken");
    const broken = await exportRemakePack({ workspaceRoot: ws.ws.root, game: "dune" });
    expect(broken.pack.gameModel).toBeUndefined();
    expect(broken.warnings.some((warning) => warning.includes("invalid game_model.json"))).toBe(true);

    writeExtracted(
      ws.ws.root,
      "dune/game-model/game_model.json",
      JSON.stringify({ ...baseModel("dune"), warnings: ["x".repeat(2_000_001)] }),
    );
    const oversized = await exportRemakePack({ workspaceRoot: ws.ws.root, game: "dune" });
    expect(oversized.pack.gameModel).toBeUndefined();
    expect(oversized.warnings.some((warning) => warning.includes("exceeds 2000000 bytes"))).toBe(true);

    const structurallyInvalid = { ...baseModel("dune"), missions: {} };
    writeExtracted(
      ws.ws.root,
      "dune/game-model/game_model.json",
      JSON.stringify(structurallyInvalid),
    );
    const invalid = await exportRemakePack({ workspaceRoot: ws.ws.root, game: "dune" });
    expect(invalid.pack.gameModel).toBeUndefined();
    expect(invalid.warnings.some((warning) => warning.includes("invalid game_model.json"))).toBe(true);
  });
});
