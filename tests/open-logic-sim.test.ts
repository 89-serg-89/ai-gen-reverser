import { describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";
import {
  GAME_MODEL_FORMAT,
  GAME_MODEL_SCHEMA_VERSION,
  parseGameModel,
  parseGameModelJson,
  validateGameModel,
  type GameModel,
} from "@ai-gen-reverser/contracts/game-model.js";
import {
  OPEN_LOGIC_MAX_ENTITIES,
  OpenLogicValidationError,
  validateOpenLogicConfig,
  validateOpenLogicOrder,
  validateOpenLogicScenario,
} from "@ai-gen-reverser/contracts/open-logic.js";
import {
  OpenLogicSession,
  advanceOpenMovement,
  canOpenStartProduction,
  computeOpenDamage,
  computeOpenPassiveIncome,
  computeOpenStorageBonus,
  evaluateOpenStateExpectation,
  findOpenAttackTarget,
  findOpenPlacementCell,
  issueOpenOrder,
  planOpenEnemyAi,
  planOpenPath,
  resolveOpenCombatTick,
  runOpenLogicScenario,
} from "@ai-gen-reverser/runtime/remake/open-logic.js";
import {
  INPUT_A,
  INPUT_B,
  INPUT_C,
  INPUT_START,
} from "@ai-gen-reverser/runtime/remake/input.js";
import { DUNE_PATH } from "./helpers/fixture-rom.js";
import { isOracleAvailable } from "@ai-gen-reverser/extractor/oracle/headless-oracle.js";
import { verifyOpenLogicScenario } from "@ai-gen-reverser/extractor/oracle/open-logic-verify.js";

function makeSimModel(overrides: { mapCells?: string[]; spawns?: unknown[]; resources?: unknown } = {}): GameModel {
  const width = 12;
  const height = 8;
  const cells = overrides.mapCells ?? Array.from({ length: width * height }, () => "sand");
  return parseGameModel({
    schemaVersion: GAME_MODEL_SCHEMA_VERSION,
    format: GAME_MODEL_FORMAT,
    game: "simtest",
    maps: {
      arena: {
        name: "Arena",
        width,
        height,
        cellWidth: 8,
        cellHeight: 8,
        terrain: {
          sand: { name: "Sand", passable: true, buildable: true, movementCost: 1 },
          rough: { name: "Rough", passable: true, buildable: false, movementCost: 2 },
          rock: { name: "Rock", passable: false, buildable: false, movementCost: 1 },
        },
        cells,
        zones: [
          { id: "base", kind: "start", x: 0, y: 0, width: 3, height: 3 },
          { id: "spawn", kind: "spawn", x: 8, y: 5, width: 2, height: 2 },
        ],
      },
    },
    resources: overrides.resources ?? {
      credits: { name: "Credits", initial: 500, max: 1000 },
      power: { name: "Power", initial: 50, max: 100 },
    },
    economy: { buildQueueMax: 2 },
    units: {
      infantry: {
        name: "Infantry",
        sprite: "unit_infantry",
        faction: "player",
        hp: 30,
        stats: { damage: 10, armor: 2, reloadTicks: 30 },
        speed: 40,
        attackRange: 2,
        width: 8,
        height: 8,
        cost: { credits: 50 },
        buildTimeMs: 500,
      },
      scout: {
        name: "Scout",
        faction: "player",
        hp: 10,
        stats: { armor: 1 },
        speed: 40,
        width: 8,
        height: 8,
        movement: "air",
        cost: { credits: 30 },
        buildTimeMs: 100,
      },
      raider: {
        name: "Raider",
        sprite: "unit_raider",
        faction: "enemy",
        hp: 25,
        stats: { damage: 6, armor: 1, reloadTicks: 30 },
        speed: 30,
        attackRange: 2,
        width: 8,
        height: 8,
        cost: { credits: 40 },
        buildTimeMs: 100,
      },
      heavy: {
        name: "Heavy",
        faction: "player",
        hp: 60,
        stats: { damage: 12, armor: 4, reloadTicks: 20 },
        speed: 20,
        attackRange: 3,
        width: 8,
        height: 8,
        cost: { credits: 150, power: 10 },
        buildTimeMs: 200,
        requires: ["refinery"],
      },
    },
    buildings: {
      barracks: {
        name: "Barracks",
        faction: "player",
        hp: 100,
        stats: { armor: 2 },
        footprint: { width: 1, height: 1 },
        cost: { credits: 100 },
        buildTimeMs: 500,
        produces: ["infantry", "scout", "heavy", "refinery"],
      },
      refinery: {
        name: "Refinery",
        faction: "player",
        hp: 120,
        stats: { armor: 3 },
        footprint: { width: 2, height: 2 },
        cost: { credits: 200 },
        buildTimeMs: 1000,
        produces: ["infantry"],
        requires: ["barracks"],
        incomePerSecond: { credits: 2 },
      },
    },
    missions: {
      mission1: {
        name: "Mission 1",
        mapId: "arena",
        playerUnitType: "infantry",
        placements: [
          { id: "hero", type: "infantry", cell: { x: 1, y: 1 } },
          { id: "enemy-1", type: "raider", cell: { x: 7, y: 1 } },
          { id: "barracks-1", type: "barracks", cell: { x: 2, y: 5 } },
        ],
        variables: { missionMs: 60000 },
        objectives: [
          {
            id: "built",
            title: "Build an infantry",
            kind: "primary",
            condition: { kind: "entitiesBuilt", entityType: "heavy", entityKind: "unit", faction: "player", count: 1 },
          },
        ],
        victory: { conditions: [{ kind: "objectiveComplete", objectiveId: "built" }] },
        defeat: { mode: "any", conditions: [{ kind: "entityDefeated", faction: "player", count: 1 }] },
        spawns: (overrides.spawns ?? []) as never,
      },
    },
    startMission: "mission1",
    scenes: {},
    warnings: [],
  });
}

function entityById(session: OpenLogicSession, id: string) {
  return session.state.entities.find((entity) => entity.id === id);
}

describe("этап 17.4: контракт приказов и сущностей", () => {
  it("валидирует приказы move/attack/hold/stop и отклоняет лишние поля", () => {
    expect(validateOpenLogicOrder({ kind: "move", x: 10, y: 20 })).toEqual({ kind: "move", x: 10, y: 20 });
    expect(validateOpenLogicOrder({ kind: "attack", targetId: "enemy-1" })).toEqual({
      kind: "attack",
      targetId: "enemy-1",
    });
    expect(validateOpenLogicOrder({ kind: "hold" })).toEqual({ kind: "hold" });
    expect(validateOpenLogicOrder({ kind: "stop" })).toEqual({ kind: "stop" });
    expect(() => validateOpenLogicOrder({ kind: "move", x: 1 })).toThrow(/move order requires/);
    expect(() => validateOpenLogicOrder({ kind: "move", x: 1, y: 2, targetId: "x" })).toThrow(/must not have targetId/);
    expect(() => validateOpenLogicOrder({ kind: "attack" })).toThrow(/attack order requires/);
    expect(() => validateOpenLogicOrder({ kind: "attack", targetId: "x", x: 1 })).toThrow(/must not have x\/y/);
    expect(() => validateOpenLogicOrder({ kind: "hold", x: 1 })).toThrow(/must not have/);
    expect(() => validateOpenLogicOrder({ kind: "wait" })).toThrow();
  });

  it("валидирует initialState.entities/production и новые лимиты", () => {
    const scenario = validateOpenLogicScenario({
      id: "sim",
      frames: 10,
      initialState: {
        phase: "level",
        entities: [
          { id: "a", type: "infantry", cell: { x: 1, y: 1 }, order: { kind: "move", x: 16, y: 8 } },
          { type: "raider", x: 80, y: 8, hp: 5 },
        ],
        production: [{ producerId: "barracks-1", type: "infantry" }],
      },
      checkpoints: [
        {
          frame: 1,
          expected: {
            entityCount: 2,
            entities: [{ id: "a", alive: true, order: { kind: "move", x: 16, y: 8 } }],
            production: [],
            spawns: {},
            collectedResources: { credits: 0 },
          },
        },
      ],
    });
    expect(scenario.initialState?.entities).toHaveLength(2);
    expect(() =>
      validateOpenLogicScenario({
        id: "bad",
        frames: 5,
        initialState: { entities: [{ type: "infantry", cell: { x: 1, y: 1 }, x: 1 }] },
        checkpoints: [{ frame: 1, expected: {} }],
      }),
    ).toThrow(/exactly one positioning form/);
    expect(() =>
      validateOpenLogicScenario({
        id: "bad2",
        frames: 5,
        initialState: { entities: [{ type: "infantry", x: 1 }] },
        checkpoints: [{ frame: 1, expected: {} }],
      }),
    ).toThrow(/x and y must be specified together/);
    const tooMany = Array.from({ length: OPEN_LOGIC_MAX_ENTITIES + 1 }, (_, index) => ({
      type: "infantry",
      cell: { x: index % 12, y: Math.floor(index / 12) },
    }));
    expect(() =>
      validateOpenLogicScenario({
        id: "many",
        frames: 5,
        initialState: { entities: tooMany },
        checkpoints: [{ frame: 1, expected: {} }],
      }),
    ).toThrow();
    expect(() =>
      validateOpenLogicScenario({
        id: "negative",
        frames: 5,
        checkpoints: [{ frame: 1, expected: { collectedResources: { credits: -1 } } }],
      }),
    ).toThrow(/non-negative/);
  });
});

describe("этап 17.4: движение, приказы, бой, экономика и ИИ (чистые функции)", () => {
  it("планирует путь в обход препятствий и сообщает недостижимость", () => {
    const width = 12;
    const height = 8;
    const cells = Array.from({ length: width * height }, (_, index) => {
      const x = index % width;
      const y = Math.floor(index / width);
      if (x === 3 && y < 7) return "rock";
      return "sand";
    });
    const model = makeSimModel({ mapCells: cells });
    const map = model.maps.arena!;
    const pathResult = planOpenPath(map, { x: 1, y: 1 }, { x: 5, y: 1 });
    expect(pathResult).not.toBeNull();
    expect(pathResult!.cells.at(-1)).toEqual({ x: 5, y: 1 });
    expect(pathResult!.cells.some((cell) => cell.x === 3 && cell.y < 7)).toBe(false);
    expect(pathResult!.cells).toContainEqual({ x: 3, y: 7 });
    expect(pathResult!.cost).toBeGreaterThan(4);
    expect(planOpenPath(map, { x: 1, y: 1 }, { x: 1, y: 1 })).toEqual({ cells: [], cost: 0 });
    expect(planOpenPath(map, { x: 1, y: 1 }, { x: 3, y: 1 })).toBeNull();
    expect(planOpenPath(map, { x: 1, y: 1 }, { x: 99, y: 1 })).toBeNull();
    expect(planOpenPath(undefined, { x: 0, y: 0 }, { x: 1, y: 1 })).toBeNull();
    expect(planOpenPath(map, { x: 1, y: 1 }, { x: 5, y: 1 }, 1)).toBeNull();
    // Детерминированность.
    expect(planOpenPath(map, { x: 1, y: 1 }, { x: 5, y: 1 })).toEqual(pathResult);
  });

  it("двигает с учётом скорости, местности и воздуха", () => {
    const cells = Array.from({ length: 12 * 8 }, (_, index) => {
      const x = index % 12;
      return x >= 2 && x <= 3 ? "rough" : "sand";
    });
    const model = makeSimModel({ mapCells: cells });
    const map = model.maps.arena!;
    const infantry = {
      id: "u",
      type: "infantry",
      kind: "unit" as const,
      faction: "player" as const,
      x: 0,
      y: 0,
      width: 8,
      height: 8,
      alive: true,
      hp: 30,
    };
    const dt = 1000 / 6;
    expect(advanceOpenMovement(infantry, { x: 40, y: 0 }, map, dt, model)).toEqual({
      x: 6.667,
      y: 0,
      arrived: false,
    });
    const roughInfantry = { ...infantry, x: 16, y: 0 };
    expect(advanceOpenMovement(roughInfantry, { x: 100, y: 0 }, map, dt, model).x).toBe(19.333);
    expect(advanceOpenMovement(infantry, { x: 5, y: 0 }, map, dt, model)).toEqual({
      x: 5,
      y: 0,
      arrived: true,
    });
    const scout = { ...infantry, type: "scout", x: 16, y: 0 };
    expect(advanceOpenMovement(scout, { x: 100, y: 0 }, map, dt, model).x).toBeCloseTo(22.667, 3);
    const building = { ...infantry, type: "barracks", kind: "building" as const };
    expect(advanceOpenMovement(building, { x: 100, y: 0 }, map, dt, model)).toEqual({
      x: 0,
      y: 0,
      arrived: false,
    });
    expect(advanceOpenMovement(infantry, { x: 100, y: 0 }, undefined, dt, model).x).toBe(0);
  });

  it("нормализует приказы и отклоняет недопустимые", () => {
    const model = makeSimModel();
    const map = model.maps.arena!;
    const mission = model.missions.mission1!;
    const entities = new OpenLogicSession(model, { initialState: { phase: "level" } }).entities;
    const hero = entities.find((entity) => entity.id === "hero")!;
    const enemy = entities.find((entity) => entity.id === "enemy-1")!;
    const barracks = entities.find((entity) => entity.id === "barracks-1")!;
    expect(issueOpenOrder({ kind: "move", x: 9999, y: 9999 }, hero, entities, map, model)).toEqual({
      kind: "move",
      x: map.width * map.cellWidth,
      y: map.height * map.cellHeight,
    });
    expect(issueOpenOrder({ kind: "move", x: 8, y: 8 }, barracks, entities, map, model)).toBeNull();
    expect(issueOpenOrder({ kind: "attack", targetId: hero.id }, hero, entities, map, model)).toBeNull();
    expect(issueOpenOrder({ kind: "attack", targetId: "missing" }, hero, entities, map, model)).toBeNull();
    expect(issueOpenOrder({ kind: "attack", targetId: enemy.id }, hero, entities, map, model)).toEqual({
      kind: "attack",
      targetId: enemy.id,
    });
    expect(issueOpenOrder({ kind: "hold" }, hero, entities, map, model)).toEqual({ kind: "hold" });
    expect(issueOpenOrder({ kind: "move", x: 8, y: 8 }, { ...hero, alive: false }, entities, map, model)).toBeNull();

    const cells = Array.from({ length: 12 * 8 }, (_, index) => {
      const x = index % 12;
      return x === 2 ? "rock" : "sand";
    });
    const blocked = makeSimModel({ mapCells: cells });
    const blockedSession = new OpenLogicSession(blocked, { initialState: { phase: "level" } });
    expect(
      blockedSession.issueOrder("hero", { kind: "move", x: 24, y: 8 }),
    ).toBe(false);
    expect(mission.placements).toHaveLength(3);
  });

  it("считает урон, выбирает цель и разрешает тик боя", () => {
    const model = makeSimModel();
    const map = model.maps.arena!;
    const session = new OpenLogicSession(model, { initialState: { phase: "level" } });
    const entities = session.entities;
    const hero = entities.find((entity) => entity.id === "hero")!;
    const enemy = entities.find((entity) => entity.id === "enemy-1")!;
    expect(computeOpenDamage(hero, enemy, model)).toBe(9);
    expect(computeOpenDamage(hero, { ...enemy, type: "barracks", kind: "building" }, model)).toBe(8);
    expect(computeOpenDamage({ ...hero, type: "scout" }, enemy, model)).toBe(0);
    const armoredModel = makeSimModel();
    armoredModel.buildings.barracks!.stats.armor = 100;
    expect(
      computeOpenDamage(hero, { ...enemy, type: "barracks", kind: "building" }, armoredModel),
    ).toBe(1);
    const near = { ...enemy, x: 24, y: 8 };
    const far = { ...enemy, x: 60, y: 8 };
    const distant = { ...enemy, id: "enemy-0", x: 56, y: 8 };
    const neutralNear = { ...near, id: "neutral-1", faction: "neutral" as const };
    expect(findOpenAttackTarget([neutralNear], hero, model, map)).toBeNull();
    expect(findOpenAttackTarget([far, neutralNear], hero, model, map)).toBe(far.id);
    expect(findOpenAttackTarget([far, distant, near], hero, model, map)).toBe(near.id);
    const tieA = { ...far, id: "enemy-a", x: 40, y: 8 };
    const tieB = { ...far, id: "enemy-b", x: 40, y: 8 };
    expect(findOpenAttackTarget([tieB, tieA], hero, model, map)).toBe("enemy-a");
    const hit = resolveOpenCombatTick(hero, near, model, map, 17);
    expect(hit.attacked).toBe(true);
    expect(hit.damage).toBe(9);
    expect(hit.target.hp).toBe(16);
    expect(hit.target.alive).toBe(true);
    expect(hit.attacker.cooldownMs).toBe(500);
    const cooling = resolveOpenCombatTick(hit.attacker, hit.target, model, map, 17);
    expect(cooling.attacked).toBe(false);
    expect(cooling.attacker.cooldownMs).toBe(483);
    const kill = resolveOpenCombatTick(hero, { ...near, hp: 5 }, model, map, 17);
    expect(kill.attacked).toBe(true);
    expect(kill.killed).toBe(true);
    expect(kill.target.alive).toBe(false);
    expect(kill.target.hp).toBe(0);
    const outOfRange = resolveOpenCombatTick(hero, far, model, map, 17);
    expect(outOfRange.attacked).toBe(false);
    expect(outOfRange.target.hp).toBe(far.hp);
    const fastModel = makeSimModel();
    fastModel.units.infantry!.stats.reloadTicks = 0;
    const fastHero = { ...hero, type: "infantry", cooldownMs: 0 };
    const fastHit = resolveOpenCombatTick(fastHero, { ...near, hp: 25 }, fastModel, map, 17);
    expect(fastHit.attacked).toBe(true);
    expect(fastHit.attacker.cooldownMs).toBe(0);
    const clampedModel = makeSimModel();
    clampedModel.units.infantry!.stats.reloadTicks = 1e12;
    const clampedHit = resolveOpenCombatTick(hero, { ...near, hp: 25 }, clampedModel, map, 17);
    expect(clampedHit.attacker.cooldownMs).toBe(10_000_000);
  });

  it("проверяет доход, производство и размещение", () => {
    const model = makeSimModel();
    const map = model.maps.arena!;
    const session = new OpenLogicSession(model, { initialState: { phase: "level" } });
    const entities = session.entities;
    const barracks = entities.find((entity) => entity.id === "barracks-1")!;
    const hero = entities.find((entity) => entity.id === "hero")!;
    const refinery = { ...barracks, id: "refinery-1", type: "refinery", width: 16, height: 16 };
    expect(computeOpenPassiveIncome(model, [...entities, refinery])).toEqual({ credits: 2 });
    const storageModel = makeSimModel();
    storageModel.buildings.refinery!.storage = { credits: 100 };
    expect(computeOpenStorageBonus(storageModel, [refinery])).toEqual({ credits: 100 });
    expect(computeOpenStorageBonus(storageModel, [])).toEqual({});
    const specialModel = makeSimModel({
      resources: {
        credits: { name: "Credits", initial: 500, max: 1000 },
        power: { name: "Power", initial: 50, max: 100 },
        constructor: { name: "Constructor", initial: 10, max: 100 },
      },
    });
    specialModel.buildings.refinery!.incomePerSecond = { constructor: 2 };
    specialModel.buildings.refinery!.storage = { constructor: 10 };
    specialModel.units.infantry!.cost = { constructor: 5 };
    expect(computeOpenPassiveIncome(specialModel, [refinery])).toEqual({ constructor: 2 });
    expect(computeOpenStorageBonus(specialModel, [refinery])).toEqual({ constructor: 10 });
    expect(
      canOpenStartProduction(
        barracks,
        "infantry",
        [barracks],
        specialModel,
        {},
        0,
      ).reason,
    ).toContain("insufficient resource 'constructor'");
    expect(
      canOpenStartProduction(
        refinery,
        "heavy",
        [refinery],
        model,
        { credits: 500, power: 50 },
        0,
      ).reason,
    ).toContain("cannot build this type");
    expect(
      canOpenStartProduction(barracks, "infantry", entities, model, { credits: 500, power: 50 }, 0),
    ).toEqual({
      ok: true,
      kind: "unit",
      cost: { credits: 50 },
      buildTimeMs: 500,
    });
    expect(
      canOpenStartProduction(barracks, "heavy", [...entities, refinery], model, { credits: 500, power: 50 }, 0),
    ).toMatchObject({ ok: true });
    expect(
      canOpenStartProduction(barracks, "heavy", [barracks], model, { credits: 500, power: 50 }, 0).reason,
    ).toContain("refinery");
    expect(
      canOpenStartProduction(barracks, "infantry", entities, model, { credits: 10, power: 50 }, 0).reason,
    ).toContain("credits");
    expect(
      canOpenStartProduction(barracks, "infantry", entities, model, { credits: 500, power: 50 }, 2).reason,
    ).toContain("queue");
    expect(
      canOpenStartProduction(hero, "infantry", entities, model, { credits: 500, power: 50 }, 0).reason,
    ).toContain("production list");

    const roughCells = Array.from({ length: 12 * 8 }, (_, index) => {
      const x = index % 12;
      const y = Math.floor(index / 12);
      return x >= 5 && x <= 6 && y >= 5 && y <= 6 ? "rough" : "sand";
    });
    const roughModel = makeSimModel({ mapCells: roughCells });
    const roughMap = roughModel.maps.arena!;
    expect(
      findOpenPlacementCell(roughMap, [], 2, 2, { x: 5, y: 5 }, { buildable: true }),
    ).toEqual({ x: 5, y: 3 });
    expect(findOpenPlacementCell(roughMap, [], 2, 2, { x: 5, y: 5 })).toEqual({ x: 5, y: 5 });
    const occupied = entities.concat({ ...barracks, id: "blocker", x: 0, y: 0, width: 96, height: 24 });
    expect(findOpenPlacementCell(map, occupied, 2, 2, { x: 0, y: 0 })).toEqual({ x: 0, y: 3 });
    expect(findOpenPlacementCell(map, [], 20, 20, { x: 0, y: 0 })).toBeNull();
    expect(findOpenPlacementCell(undefined, [], 1, 1, { x: 0, y: 0 })).toBeNull();
  });

  it("планирует ИИ противника", () => {
    const model = makeSimModel();
    const session = new OpenLogicSession(model, { initialState: { phase: "level" } });
    const entities = session.entities;
    const hero = entities.find((entity) => entity.id === "hero")!;
    const enemy = entities.find((entity) => entity.id === "enemy-1")!;
    expect(planOpenEnemyAi(enemy, entities, model)).toEqual({ kind: "attack", targetId: "hero" });
    expect(planOpenEnemyAi(hero, entities, model)).toEqual({ kind: "hold" });
    expect(planOpenEnemyAi({ ...enemy, faction: "neutral" }, entities, model)).toEqual({ kind: "hold" });
    expect(planOpenEnemyAi({ ...enemy, type: "barracks", kind: "building" }, entities, model)).toEqual({
      kind: "hold",
    });
    expect(planOpenEnemyAi(enemy, [{ ...enemy }], model)).toEqual({ kind: "hold" });
  });
});

describe("этап 17.4: пошаговая симуляция в сессии", () => {
  it("ведёт приказы move/attack/hold/stop и комбо-ввод A+B / B+C", () => {
    const model = makeSimModel();
    // Враг не должен мешать проверке приказов в этом тесте.
    model.units.raider!.speed = 0;
    const session = new OpenLogicSession(model, {
      initialState: { phase: "level", selectedEntityId: "hero", cursor: { x: 16, y: 8 } },
    });
    expect(session.issueOrder("enemy-1", { kind: "hold" })).toBe(false);
    expect(session.issueOrder("missing", { kind: "hold" })).toBe(false);
    expect(session.issueOrder("hero", { kind: "move", x: 16, y: 8 })).toBe(true);
    expect(entityById(session, "hero")?.order).toEqual({ kind: "move", x: 16, y: 8 });
    for (let i = 0; i < 20; i++) session.step(0);
    expect(entityById(session, "hero")?.order).toBeNull();
    expect(entityById(session, "hero")?.x).toBe(16);

    // Выбор курсором + комбо A+B по врагу — приказ атаки.
    session.step(INPUT_B);
    session.step(0);
    expect(session.state.selectedEntityId).toBeNull();
    session.step(INPUT_A);
    session.step(0);
    expect(session.state.selectedEntityId).toBe("hero");
    const enemy = entityById(session, "enemy-1")!;
    const cursorToEnemy = {
      x: Math.floor(enemy.x / 8) * 8,
      y: Math.floor(enemy.y / 8) * 8,
    };
    const attackSession = new OpenLogicSession(model, {
      initialState: {
        phase: "level",
        selectedEntityId: "hero",
        cursor: { x: cursorToEnemy.x, y: cursorToEnemy.y },
      },
    });
    attackSession.step(INPUT_A | INPUT_B);
    attackSession.step(0);
    expect(entityById(attackSession, "hero")?.order).toEqual({ kind: "attack", targetId: "enemy-1" });

    const moveSession = new OpenLogicSession(model, {
      initialState: { phase: "level", selectedEntityId: "hero", cursor: { x: 16, y: 16 } },
    });
    moveSession.step(INPUT_A | INPUT_B);
    moveSession.step(0);
    expect(entityById(moveSession, "hero")?.order).toEqual({ kind: "move", x: 16, y: 16 });

    const holdSession = new OpenLogicSession(model, {
      initialState: { phase: "level", selectedEntityId: "hero" },
    });
    holdSession.issueOrder("hero", { kind: "move", x: 40, y: 8 });
    holdSession.step(INPUT_B | INPUT_C);
    holdSession.step(0);
    expect(entityById(holdSession, "hero")?.order).toEqual({ kind: "hold" });
    expect(holdSession.orderSelected("stop")).toBe(true);
    expect(entityById(holdSession, "hero")?.order).toEqual({ kind: "stop" });
    expect(holdSession.orderSelected("move", { x: 24, y: 8 })).toBe(true);
    expect(holdSession.orderSelected("attack", "enemy-1")).toBe(true);
    expect(holdSession.orderSelected("attack", 123 as never)).toBe(false);

    // hold/stop реально останавливают движение.
    const stopSession = new OpenLogicSession(model, { initialState: { phase: "level" } });
    expect(stopSession.issueOrder("hero", { kind: "move", x: 40, y: 8 })).toBe(true);
    for (let i = 0; i < 20; i++) stopSession.step(0);
    const movingX = entityById(stopSession, "hero")!.x;
    expect(movingX).toBeGreaterThan(8);
    expect(stopSession.issueOrder("hero", { kind: "hold" })).toBe(true);
    for (let i = 0; i < 20; i++) stopSession.step(0);
    expect(entityById(stopSession, "hero")!.x).toBe(movingX);
    expect(stopSession.issueOrder("hero", { kind: "move", x: 40, y: 8 })).toBe(true);
    for (let i = 0; i < 10; i++) stopSession.step(0);
    const beforeStop = entityById(stopSession, "hero")!.x;
    expect(stopSession.issueOrder("hero", { kind: "stop" })).toBe(true);
    for (let i = 0; i < 20; i++) stopSession.step(0);
    expect(entityById(stopSession, "hero")!.x).toBe(beforeStop);
  });

  it("применяет начальные приказы/производство и ведёт сценарий по checkpoint", () => {
    const model = makeSimModel();
    const scenario = {
      id: "step",
      frames: 90,
      initialState: {
        phase: "level",
        resources: { credits: 500 },
        entities: [
          { id: "hero", type: "infantry", cell: { x: 1, y: 1 }, order: { kind: "move", x: 40, y: 8 } },
          { id: "yard", type: "barracks", cell: { x: 2, y: 5 } },
          { id: "enemy-1", type: "raider", cell: { x: 9, y: 1 } },
        ],
        production: [{ producerId: "yard", type: "infantry" }],
      },
      checkpoints: [
        {
          id: "start",
          frame: 0,
          expected: {
            phase: "level",
            resources: { credits: 450 },
            entityCount: 3,
            entities: [{ id: "hero", order: { kind: "move", x: 40, y: 8 }, alive: true }],
            production: [
              {
                id: "prod_1",
                producerId: "yard",
                type: "infantry",
                kind: "unit",
                progressMs: 17,
                buildTimeMs: 500,
              },
            ],
          },
        },
        { id: "mid", frame: 30, expected: { entityCount: 4, production: [] } },
        {
          id: "end",
          frame: 89,
          expected: {
            resources: { credits: 450 },
            entities: [{ id: "hero", order: null, x: 40, y: 8 }],
          },
        },
      ],
    };
    const report = runOpenLogicScenario(model, scenario);
    expect(report.passed, JSON.stringify(report.checkpoints.map((c) => c.mismatches))).toBe(true);
    expect(report.checkpoints[2]!.mismatches).toEqual([]);
    const failing = runOpenLogicScenario(model, {
      ...scenario,
      checkpoints: [{ frame: 0, expected: { entities: [{ id: "brand-new", alive: true }] } }],
    });
    expect(failing.checkpoints[0]!.mismatches).toEqual([
      'entities.brand-new: expected {"id":"brand-new","alive":true}, got null',
    ]);
  });

  it("ведёт бой, кулдаун, гибель цели и снятие выделения", () => {
    const model = makeSimModel();
    model.units.raider!.speed = 0;
    const session = new OpenLogicSession(model, {
      initialState: { phase: "level", selectedEntityId: "enemy-1" },
    });
    expect(session.issueOrder("hero", { kind: "attack", targetId: "enemy-1" })).toBe(true);
    for (let i = 0; i < 80; i++) session.step(0);
    // Герой подошёл на дистанцию 2 клеток (16 px) и атаковал.
    const enemyAfter = entityById(session, "enemy-1")!;
    expect(enemyAfter.hp).toBeLessThan(25);
    const hpAfterFirst = enemyAfter.hp;
    for (let i = 0; i < 10; i++) session.step(0);
    const enemyHitAgain = entityById(session, "enemy-1")!;
    expect(enemyHitAgain.hp).toBe(hpAfterFirst);
    for (let i = 0; i < 35; i++) session.step(0);
    expect(entityById(session, "enemy-1")!.hp).toBeLessThan(hpAfterFirst);
    // Добиваем: одна атака 9 урона.
    for (let i = 0; i < 300 && entityById(session, "enemy-1")!.alive; i++) session.step(0);
    const dead = entityById(session, "enemy-1")!;
    expect(dead.alive).toBe(false);
    expect(dead.hp).toBe(0);
    expect(dead.order).toBeNull();
    expect(entityById(session, "hero")?.order).toBeNull();
    expect(session.state.selectedEntityId).toBeNull();
  });

  it("авто-атака без приказа и отмена очереди при гибели производителя", () => {
    const model = makeSimModel();
    model.units.raider!.speed = 0;
    const auto = new OpenLogicSession(model, {
      initialState: {
        phase: "level",
        entities: [
          { id: "hero", type: "infantry", cell: { x: 2, y: 1 } },
          { id: "enemy-1", type: "raider", cell: { x: 3, y: 1 } },
        ],
      },
    });
    auto.step(0);
    expect(entityById(auto, "enemy-1")!.hp).toBe(16);
    expect(entityById(auto, "hero")!.hp).toBe(26);
    // Без приказа юниты не двигаются.
    const heroX = entityById(auto, "hero")!.x;
    const enemyX = entityById(auto, "enemy-1")!.x;
    for (let i = 0; i < 5; i++) auto.step(0);
    expect(entityById(auto, "hero")!.x).toBe(heroX);
    expect(entityById(auto, "enemy-1")!.x).toBe(enemyX);

    const producerModel = makeSimModel();
    producerModel.units.raider!.speed = 0;
    const dying = new OpenLogicSession(producerModel, {
      rules: "manual",
      initialState: {
        phase: "level",
        entities: [
          { id: "barracks-1", type: "barracks", cell: { x: 4, y: 1 }, hp: 1 },
          { id: "enemy-1", type: "raider", cell: { x: 5, y: 1 }, faction: "enemy" },
        ],
      },
    });
    expect(dying.startProduction("barracks-1", "infantry")).not.toBeNull();
    dying.step(0);
    dying.step(0);
    expect(entityById(dying, "barracks-1")?.alive).toBe(false);
    expect(dying.state.production).toEqual([]);
  });

  it("начисляет доход, строит здания/юнитов и учитывает requires/produces/очередь", () => {
    const model = makeSimModel();
    model.units.raider!.speed = 0;
    const session = new OpenLogicSession(model, {
      rules: "manual",
      initialState: {
        phase: "level",
        entities: [
          { id: "hero", type: "infantry", cell: { x: 0, y: 0 } },
          { id: "barracks-1", type: "barracks", cell: { x: 2, y: 5 } },
          { id: "refinery-1", type: "refinery", cell: { x: 5, y: 5 } },
        ],
      },
    });
    for (let i = 0; i < 60; i++) session.step(0);
    expect(session.state.resources.credits).toBe(502);
    expect(session.state.collectedResources).toEqual({});

    // Здание с footprint 2x2: стоимость 200, 1000 мс.
    const started = session.startProduction("barracks-1", "refinery");
    expect(started).toMatchObject({ id: "prod_1", type: "refinery", kind: "building", progressMs: 0, buildTimeMs: 1000 });
    expect(session.state.resources.credits).toBe(302);
    expect(session.startProduction("barracks-1", "heavy")).not.toBeNull();
    expect(session.state.resources.credits).toBe(152);
    expect(session.state.resources.power).toBe(40);
    // Очередь заполнена (buildQueueMax = 2).
    expect(session.startProduction("barracks-1", "infantry")).toBeNull();
    expect(session.startProduction("missing", "infantry")).toBeNull();
    // Проверяем завершение: refinery строится на buildable клетке, built = true.
    for (let i = 0; i < 70; i++) session.step(0);
    const builtEntities = session.state.entities.filter((entity) => entity.built);
    expect(builtEntities.map((entity) => `${entity.kind}:${entity.type}`).sort()).toEqual([
      "building:refinery",
      "unit:heavy",
    ]);
    // heavy требует barracks — он есть.
    expect(session.state.production).toEqual([]);
    // HUD видит построенное в цели entitiesBuilt.
    expect(session.state.hud.objectives.find((objective) => objective.id === "built")?.status).toBe(
      "complete",
    );
    // Ресурс-лимит max=1000: доход не превышает предел.
    const capped = new OpenLogicSession(model, {
      initialState: {
        phase: "level",
        resources: { credits: 990 },
        entities: [{ id: "refinery-1", type: "refinery", cell: { x: 5, y: 5 } }],
      },
    });
    for (let i = 0; i < 600; i++) capped.step(0);
    expect(capped.state.resources.credits).toBe(1000);
  });

  it("ИИ противника преследует и атакует игрока", () => {
    const model = makeSimModel();
    const session = new OpenLogicSession(model, {
      initialState: {
        phase: "level",
        entities: [
          { id: "hero", type: "infantry", cell: { x: 2, y: 1 } },
          { id: "enemy-1", type: "raider", cell: { x: 8, y: 1 } },
        ],
      },
    });
    // До сближения враг получает приказ атаки от ИИ.
    session.step(0);
    expect(entityById(session, "enemy-1")?.order).toEqual({ kind: "attack", targetId: "hero" });
    for (let i = 0; i < 200; i++) session.step(0);
    expect(entityById(session, "hero")!.hp).toBeLessThan(30);
    expect(entityById(session, "enemy-1")!.x).toBeLessThan(64);
  });

  it("спавнит волны по time/condition/manual и соблюдает repeat/maxWaves", () => {
    const model = makeSimModel({
      spawns: [
        {
          id: "wave-time",
          trigger: { kind: "time", atMs: 100 },
          repeat: { everyMs: 200, maxWaves: 2 },
          units: [{ unitType: "raider", count: 1, cell: { x: 9, y: 1 } }],
        },
        {
          id: "wave-cond",
          trigger: { kind: "condition", condition: { kind: "resourceAtLeast", resource: "credits", amount: 500 } },
          units: [{ unitType: "raider", count: 1, zoneId: "spawn" }],
        },
        {
          id: "wave-manual",
          trigger: { kind: "manual" },
          repeat: { everyMs: 100, maxWaves: 2 },
          buildings: [{ buildingType: "barracks", count: 1, cell: { x: 0, y: 6 } }],
        },
      ],
    });
    model.units.raider!.speed = 0;
    const session = new OpenLogicSession(model, {
      initialState: {
        phase: "level",
        entities: [
          { id: "hero", type: "infantry", cell: { x: 1, y: 1 } },
          { id: "barracks-1", type: "barracks", cell: { x: 0, y: 0 } },
        ],
      },
    });
    // Условие resourceAtLeast credits>=500 истинно сразу — condition-волна срабатывает на 1-м кадре.
    session.step(0);
    expect(session.state.spawns["wave-cond"]).toEqual({ waves: 1, nextMs: null });
    expect(session.state.spawns["wave-time"]).toBeUndefined();
    expect(session.state.spawns["wave-manual"]).toBeUndefined();
    const spawnedCond = session.state.entities.find((entity) => entity.type === "raider" && entity.id.includes("spawn"));
    expect(spawnedCond).toBeDefined();
    expect(spawnedCond!.built).toBe(false);
    expect(spawnedCond!.faction).toBe("enemy");
    // Зона 2×2: спавн от центра зоны (клетка 9,6 → пиксели 72,48).
    expect(spawnedCond!.x).toBe(72);
    expect(spawnedCond!.y).toBe(48);
    // Время: 100 мс ≈ 6 кадров.
    for (let i = 0; i < 10; i++) session.step(0);
    expect(session.state.spawns["wave-time"]).toEqual({ waves: 1, nextMs: 300 });
    expect(session.state.entities.filter((entity) => entity.id.startsWith("raider_spawn_")).length).toBe(2);
    // Повтор через 200 мс (≈12 кадров).
    for (let i = 0; i < 20; i++) session.step(0);
    expect(session.state.spawns["wave-time"]).toEqual({ waves: 2, nextMs: null });
    expect(session.state.entities.filter((entity) => entity.id.startsWith("raider_spawn_")).length).toBe(3);
    for (let i = 0; i < 40; i++) session.step(0);
    expect(session.state.entities.filter((entity) => entity.id.startsWith("raider_spawn_")).length).toBe(3);
    // Ручная волна не срабатывает сама; каждая волна — отдельный triggerSpawn (repeat.maxWaves=2).
    expect(session.state.entities.some((entity) => entity.type === "barracks" && entity.id.startsWith("barracks_spawn_"))).toBe(false);
    expect(session.triggerSpawn("wave-manual")).toBe(true);
    expect(session.state.spawns["wave-manual"]).toEqual({ waves: 1, nextMs: null });
    expect(session.state.entities.filter((entity) => entity.id.startsWith("barracks_spawn_")).length).toBe(1);
    for (let i = 0; i < 20; i++) session.step(0);
    expect(session.state.spawns["wave-manual"]).toEqual({ waves: 1, nextMs: null });
    expect(session.triggerSpawn("wave-manual")).toBe(true);
    expect(session.triggerSpawn("wave-manual")).toBe(false);
    expect(session.triggerSpawn("missing")).toBe(false);
    expect(session.state.spawns["wave-manual"]).toEqual({ waves: 2, nextMs: null });
    expect(session.state.entities.filter((entity) => entity.id.startsWith("barracks_spawn_")).length).toBe(2);
  });

  it("сверяет частичные ожидания новых полей состояния", () => {
    const session = new OpenLogicSession(makeSimModel(), { initialState: { phase: "level" } });
    const state = session.state;
    expect(
      evaluateOpenStateExpectation(state, {
        entityCount: 3,
        entities: [{ id: "hero", alive: true, hp: 30 }],
        spawns: {},
        collectedResources: {},
      }),
    ).toEqual([]);
    const mismatches = evaluateOpenStateExpectation(state, {
      entityCount: 2,
      entities: [{ id: "hero", hp: 1, x: 999 }, { id: "missing" }],
      spawns: { s: { waves: 1, nextMs: null } },
      collectedResources: { credits: 5 },
    });
    expect(mismatches.some((item) => item.startsWith("entityCount:"))).toBe(true);
    expect(mismatches.some((item) => item.startsWith("entities.hero.hp:"))).toBe(true);
    expect(mismatches.some((item) => item.startsWith("entities.hero.x:"))).toBe(true);
    expect(mismatches.some((item) => item.startsWith("entities.missing:"))).toBe(true);
    expect(mismatches.some((item) => item.startsWith("spawns:"))).toBe(true);
    expect(mismatches.some((item) => item.startsWith("collectedResources.credits:"))).toBe(true);
  });

  it("валидирует initialState/viewport при прямом вызове и вмещает крупные здания", () => {
    expect(
      () =>
        new OpenLogicSession(makeSimModel(), {
          viewport: { width: 4, height: 4 } as never,
        }),
    ).toThrow(OpenLogicValidationError);
    expect(
      () =>
        new OpenLogicSession(makeSimModel(), {
          initialState: {
            entities: [{ type: "infantry", x: 1, y: 2, cell: { x: 0, y: 0 } }],
          } as never,
        }),
    ).toThrow(OpenLogicValidationError);
    const big = parseGameModel({
      schemaVersion: GAME_MODEL_SCHEMA_VERSION,
      format: GAME_MODEL_FORMAT,
      game: "big",
      maps: {
        arena: {
          width: 32,
          height: 32,
          cellWidth: 1024,
          cellHeight: 1024,
          terrain: { sand: { passable: true, buildable: true, movementCost: 1 } },
          cells: Array.from({ length: 32 * 32 }, () => "sand"),
          zones: [],
        },
      },
      resources: {},
      economy: { buildQueueMax: 8 },
      units: {},
      buildings: {
        fort: {
          faction: "player",
          hp: 10,
          stats: {},
          footprint: { width: 32, height: 32 },
          cost: {},
          buildTimeMs: 0,
        },
      },
      missions: {
        m1: {
          mapId: "arena",
          placements: [{ id: "fort-1", type: "fort", cell: { x: 0, y: 0 } }],
          variables: {},
          objectives: [],
          victory: { conditions: [{ kind: "timeElapsed", ms: 1 }] },
          defeat: { conditions: [{ kind: "timeElapsed", ms: 1 }] },
          spawns: [],
        },
      },
      startMission: "m1",
      scenes: {},
      warnings: [],
    });
    const session = new OpenLogicSession(big, { initialState: { phase: "level" } });
    expect(session.state.entities[0]!.width).toBe(32_768);
    expect(session.state.entities[0]!.height).toBe(32_768);
    expect(() => session.snapshot()).not.toThrow();
  });

  it("предупреждает при усечении placements до лимита сущностей", () => {
    const base = makeSimModel();
    const width = 12;
    const height = 8;
    const placements = Array.from({ length: OPEN_LOGIC_MAX_ENTITIES + 5 }, (_, index) => ({
      id: `p_${index}`,
      type: "infantry",
      cell: { x: index % width, y: Math.floor(index / width) % height },
    }));
    const model = parseGameModel({
      ...base,
      missions: {
        ...base.missions,
        mission1: { ...base.missions.mission1!, placements },
      },
    });
    const report = runOpenLogicScenario(model, {
      id: "many",
      frames: 2,
      checkpoints: [{ frame: 1, expected: { entityCount: OPEN_LOGIC_MAX_ENTITIES } }],
    });
    expect(report.passed).toBe(true);
    expect(report.warnings[0]).toContain("only first 256");
    const withInitialEntities = runOpenLogicScenario(model, {
      id: "many-initial",
      frames: 2,
      initialState: { entities: [{ type: "infantry", cell: { x: 0, y: 1 } }] },
      checkpoints: [{ frame: 1, expected: { entityCount: 1 } }],
    });
    expect(withInitialEntities.passed).toBe(true);
    expect(withInitialEntities.warnings).toEqual([]);
    // Схема принимает nextMs > 1e9 (atMs 1e9 + repeat).
    expect(
      validateOpenLogicScenario({
        id: "next-ms",
        frames: 2,
        checkpoints: [
          { frame: 1, expected: { spawns: { far: { waves: 1, nextMs: 5_000_000_000 } } } },
        ],
      }).checkpoints[0]!.expected.spawns?.far?.nextMs,
    ).toBe(5_000_000_000);
  });
});

const runDuneOpenLogic = process.env.RUN_DUNE_OPEN_LOGIC === "1";

describe("этап 17.4: Dune-сценарий геймплея", () => {
  it("Dune-конфиг задаёт dune-gameplay и извлечённая модель проходит его без оракула", () => {
    const config = JSON.parse(fs.readFileSync(path.resolve("workspace/games-configs/dune.json"), "utf-8")) as {
      remake: { openLogic?: unknown };
    };
    const openLogic = validateOpenLogicConfig(config.remake.openLogic);
    const scenario = openLogic.scenarios.find((candidate) => candidate.id === "dune-gameplay");
    expect(scenario).toBeDefined();
    const modelPath = path.resolve("workspace/extracted/dune/game-model/game_model.json");
    if (!fs.existsSync(modelPath)) return;
    const model = parseGameModelJson(fs.readFileSync(modelPath, "utf-8"));
    const report = runOpenLogicScenario(model, scenario!);
    expect(report.passed, JSON.stringify(report.checkpoints.map((c) => c.mismatches))).toBe(true);
    expect(report.warnings).toEqual([]);
  });
});

describe.skipIf(!runDuneOpenLogic || !fs.existsSync(DUNE_PATH) || !isOracleAvailable())(
  "этап 17.4: Dune gameplay — сверка с оракулом (локально, RUN_DUNE_OPEN_LOGIC=1, ROM+оракул)",
  () => {
    it(
      "кадры и состояние dune-gameplay совпадают с эталоном по checkpoint",
      async () => {
        const config = JSON.parse(fs.readFileSync(path.resolve("workspace/games-configs/dune.json"), "utf-8")) as {
          remake: { openLogic?: unknown };
        };
        const scenario = validateOpenLogicConfig(config.remake.openLogic).scenarios.find(
          (candidate) => candidate.id === "dune-gameplay",
        )!;
        const modelPath = path.resolve("workspace/extracted/dune/game-model/game_model.json");
        const model = fs.existsSync(modelPath)
          ? parseGameModelJson(fs.readFileSync(modelPath, "utf-8"))
          : makeSimModel();
        const report = await verifyOpenLogicScenario({
          rom: fs.readFileSync(DUNE_PATH),
          model,
          scenario,
        });
        expect(
          report.passed,
          JSON.stringify(
            report.checkpoints.map((c) => ({
              frame: c.frame,
              mismatches: c.mismatches,
              frameCheck: c.frameCheck,
            })),
          ),
        ).toBe(true);
        const compared = report.checkpoints.filter((checkpoint) => checkpoint.id !== "enter");
        expect(compared.length).toBe(2);
        expect(compared.every((checkpoint) => checkpoint.frameCheck.compared && checkpoint.frameCheck.passed)).toBe(
          true,
        );
        expect(report.checkpoints.find((checkpoint) => checkpoint.id === "enter")?.frameCheck.compared).toBe(
          false,
        );
      },
      180_000,
    );
  },
);

function makeRulesModel(): GameModel {
  const base = makeSimModel();
  const mission = base.missions.mission1!;
  return parseGameModel({
    ...base,
    missions: {
      ...base.missions,
      mission1: {
        ...mission,
        spawns: [
          {
            id: "wave1",
            trigger: { kind: "manual" },
            repeat: { everyMs: 1000, maxWaves: 2 },
            units: [{ unitType: "raider", count: 1, cell: { x: 9, y: 1 } }],
          },
        ],
        scripts: [
          {
            id: "s-time",
            trigger: { kind: "time", atMs: 100 },
            repeat: { everyMs: 100, maxRuns: 2 },
            actions: [
              { kind: "setVariable", name: "stage", op: "set", value: 1 },
              { kind: "message", text: "Go" },
              { kind: "collectResource", resource: "credits", amount: 25 },
              { kind: "spawn", spawnId: "wave1" },
            ],
          },
          {
            id: "s-cond",
            trigger: {
              kind: "condition",
              condition: { kind: "variable", name: "stage", op: ">=", value: 1 },
            },
            actions: [
              { kind: "addResource", resource: "credits", amount: -5 },
              { kind: "message", text: "spent" },
            ],
          },
          {
            id: "s-manual",
            trigger: { kind: "manual" },
            repeat: { everyMs: 100, maxRuns: 2 },
            actions: [{ kind: "setVariable", name: "counter", op: "add", value: 1 }],
          },
        ],
      },
    },
  });
}

describe("этап 17.5: скрипты миссий и правила победы/поражения", () => {
  it("валидирует скрипты миссии (дубли id, неизвестные spawn/resource)", () => {
    const base = makeSimModel();
    const mission = base.missions.mission1!;
    const rawWithScripts = (scripts: unknown[]) => ({
      ...base,
      missions: { ...base.missions, mission1: { ...mission, scripts } },
    });
    const withScripts = (scripts: unknown[]) => parseGameModel(rawWithScripts(scripts));
    expect(
      withScripts([
        { id: "s1", trigger: { kind: "manual" }, actions: [{ kind: "setVariable", name: "x", value: 1 }] },
      ]).missions.mission1!.scripts,
    ).toEqual([
      {
        id: "s1",
        trigger: { kind: "manual" },
        actions: [{ kind: "setVariable", name: "x", op: "set", value: 1 }],
      },
    ]);
    const duplicate = validateGameModel(
      rawWithScripts([
        { id: "s1", trigger: { kind: "manual" }, actions: [{ kind: "message", text: "a" }] },
        { id: "s1", trigger: { kind: "manual" }, actions: [{ kind: "message", text: "b" }] },
      ]),
    );
    expect(duplicate.success).toBe(false);
    expect(!duplicate.success && duplicate.errors.join(" ")).toContain("duplicate script id 's1'");
    const badSpawn = validateGameModel(
      rawWithScripts([
        { id: "s2", trigger: { kind: "manual" }, actions: [{ kind: "spawn", spawnId: "missing" }] },
      ]),
    );
    expect(badSpawn.success).toBe(false);
    expect(!badSpawn.success && badSpawn.errors.join(" ")).toContain("spawn 'missing'");
    const badResource = validateGameModel(
      rawWithScripts([
        { id: "s3", trigger: { kind: "manual" }, actions: [{ kind: "collectResource", resource: "gold", amount: 1 }] },
      ]),
    );
    expect(badResource.success).toBe(false);
    expect(!badResource.success && badResource.errors.join(" ")).toContain("resource 'gold'");
  });

  it("исполняет time/condition/manual скрипты, repeat, setVariable/resource/message/spawn", () => {
    const model = makeRulesModel();
    const session = new OpenLogicSession(model, {
      rules: "manual",
      initialState: {
        phase: "level",
        entities: [{ id: "hero", type: "infantry", cell: { x: 0, y: 0 } }],
      },
    });
    for (let i = 0; i < 6; i++) session.step(0);
    let state = session.state;
    expect(state.missionTimeMs).toBe(102);
    expect(state.variables).toEqual({ missionMs: 60000, stage: 1 });
    expect(state.resources.credits).toBe(520);
    expect(state.collectedResources).toEqual({ credits: 25 });
    expect(state.messages).toEqual(["Go", "spent"]);
    expect(state.scripts).toEqual({
      "s-time": { runs: 1, nextMs: 200 },
      "s-cond": { runs: 1, nextMs: null },
    });
    expect(state.spawns).toEqual({ wave1: { waves: 1, nextMs: null } });
    expect(state.entities.some((entity) => entity.type === "raider")).toBe(true);
    expect(state.hud.lines).toContain("Msg: Go");
    expect(state.hud.lines).toContain("Msg: spent");

    expect(session.triggerScript("s-manual")).toBe(true);
    expect(session.triggerScript("s-manual")).toBe(true);
    expect(session.triggerScript("s-manual")).toBe(false);
    expect(session.triggerScript("missing")).toBe(false);
    expect(session.triggerScript("s-time")).toBe(false);
    expect(session.state.variables.counter).toBe(2);

    const notInLevel = new OpenLogicSession(model, {
      rules: "manual",
      initialState: { phase: "title" },
    });
    expect(notInLevel.triggerScript("s-manual")).toBe(false);
    expect(notInLevel.state.variables.counter).toBeUndefined();

    const initial = new OpenLogicSession(model, {
      rules: "manual",
      initialState: {
        phase: "level",
        variables: { stage: 1, extra: 2 },
        collectedResources: { credits: 7 },
        entities: [{ id: "hero", type: "infantry", cell: { x: 0, y: 0 } }],
      },
    });
    expect(initial.state.variables).toEqual({ missionMs: 60000, stage: 1, extra: 2 });
    expect(initial.state.collectedResources).toEqual({ credits: 7 });
    initial.step(0);
    expect(initial.state.collectedResources).toEqual({ credits: 7 });
    expect(initial.state.variables.counter).toBeUndefined();

    for (let i = 0; i < 6; i++) session.step(0);
    state = session.state;
    expect(state.missionTimeMs).toBe(204);
    expect(state.resources.credits).toBe(545);
    expect(state.collectedResources).toEqual({ credits: 50 });
    expect(state.messages).toEqual(["Go", "spent", "Go"]);
    expect(state.scripts["s-time"]).toEqual({ runs: 2, nextMs: null });
    expect(state.scripts["s-cond"]).toEqual({ runs: 1, nextMs: null });
    expect(state.spawns.wave1).toEqual({ waves: 2, nextMs: null });

    // Сценарный отчёт сверяет variables/messages/scripts как часть состояния.
    const report = runOpenLogicScenario(model, {
      id: "scripts",
      frames: 8,
      rules: "manual",
      initialState: {
        phase: "level",
        entities: [{ id: "hero", type: "infantry", cell: { x: 0, y: 0 } }],
      },
      checkpoints: [
        {
          frame: 7,
          expected: {
            phase: "level",
            variables: { stage: 1 },
            collectedResources: { credits: 25 },
            messages: ["Go", "spent"],
            scripts: {
              "s-time": { runs: 1, nextMs: 200 },
              "s-cond": { runs: 1, nextMs: null },
            },
          },
        },
      ],
    });
    expect(report.passed, JSON.stringify(report.checkpoints[0]!.mismatches)).toBe(true);
  });

  it("автоматически завершает миссию по victory/defeat правилам с приоритетом поражения", () => {
    const base = makeSimModel();
    const mission = base.missions.mission1!;
    const model = parseGameModel({
      ...base,
      missions: {
        ...base.missions,
        mission1: {
          ...mission,
          victory: { mode: "all", conditions: [{ kind: "resourceAtLeast", resource: "credits", amount: 500 }] },
          defeat: { mode: "any", conditions: [{ kind: "timeElapsed", ms: 0 }] },
        },
      },
    });
    const victoryModel = parseGameModel({
      ...base,
      missions: {
        ...base.missions,
        mission1: {
          ...mission,
          victory: { mode: "all", conditions: [{ kind: "resourceAtLeast", resource: "credits", amount: 500 }] },
          defeat: { mode: "any", conditions: [{ kind: "timeElapsed", ms: 1_000_000 }] },
        },
      },
    });
    const victory = new OpenLogicSession(victoryModel, {
      initialState: {
        phase: "level",
        entities: [{ id: "hero", type: "infantry", cell: { x: 0, y: 0 } }],
      },
    });
    const event = victory.step(0);
    expect(event.outcome).toBe("victory");
    expect(victory.state.phase).toBe("victory");
    const defeat = new OpenLogicSession(model, {
      initialState: {
        phase: "level",
        entities: [{ id: "hero", type: "infantry", cell: { x: 0, y: 0 } }],
      },
    });
    const defeatEvent = defeat.step(0);
    expect(defeatEvent.outcome).toBe("defeat");
    expect(defeat.state.phase).toBe("defeat");
    // В ручном режиме правил фаза остаётся level.
    const manual = new OpenLogicSession(victoryModel, {
      rules: "manual",
      initialState: {
        phase: "level",
        entities: [{ id: "hero", type: "infantry", cell: { x: 0, y: 0 } }],
      },
    });
    manual.step(0);
    expect(manual.state.phase).toBe("level");
    // Скрипт finishMission завершает миссию в том же кадре.
    const finishModel = parseGameModel({
      ...base,
      missions: {
        ...base.missions,
        mission1: {
          ...mission,
          victory: { mode: "all", conditions: [{ kind: "timeElapsed", ms: 1_000_000 }] },
          defeat: { mode: "any", conditions: [{ kind: "timeElapsed", ms: 1_000_000 }] },
          scripts: [
            {
              id: "finish",
              trigger: { kind: "time", atMs: 0 },
              actions: [
                { kind: "message", text: "before" },
                { kind: "finishMission", outcome: "victory" },
                { kind: "message", text: "after" },
              ],
            },
            {
              id: "later",
              trigger: { kind: "time", atMs: 0 },
              actions: [{ kind: "message", text: "next-script" }],
            },
          ],
        },
      },
    });
    const finish = new OpenLogicSession(finishModel, { initialState: { phase: "level" } });
    const finishEvent = finish.step(0);
    expect(finishEvent.outcome).toBe("victory");
    expect(finish.state.phase).toBe("victory");
    expect(finish.state.messages).toEqual(["before"]);
  });

  it("Dune-конфиг задаёт сценарии правил dune-victory/dune-defeat и модель проходит их без оракула", () => {
    const config = JSON.parse(fs.readFileSync(path.resolve("workspace/games-configs/dune.json"), "utf-8")) as {
      remake: { openLogic?: unknown };
    };
    const openLogic = validateOpenLogicConfig(config.remake.openLogic);
    const modelPath = path.resolve("workspace/extracted/dune/game-model/game_model.json");
    if (!fs.existsSync(modelPath)) return;
    const model = parseGameModelJson(fs.readFileSync(modelPath, "utf-8"));
    for (const [id, phase] of [
      ["dune-victory", "victory"],
      ["dune-defeat", "defeat"],
    ] as const) {
      const scenario = openLogic.scenarios.find((candidate) => candidate.id === id);
      expect(scenario).toBeDefined();
      const report = runOpenLogicScenario(model, scenario!);
      expect(report.passed, JSON.stringify(report.checkpoints.map((c) => c.mismatches))).toBe(true);
      expect(report.checkpoints[0]!.state.phase).toBe(phase);
    }
  });
});

describe.skipIf(!runDuneOpenLogic || !fs.existsSync(DUNE_PATH) || !isOracleAvailable())(
  "этап 17.5: Dune-правила — сверка с оракулом (локально, RUN_DUNE_OPEN_LOGIC=1)",
  () => {
    it(
      "dune-victory и dune-defeat совпадают с эталоном по checkpoint и кадру",
      async () => {
        const config = JSON.parse(fs.readFileSync(path.resolve("workspace/games-configs/dune.json"), "utf-8")) as {
          remake: { openLogic?: unknown };
        };
        const scenarios = validateOpenLogicConfig(config.remake.openLogic).scenarios;
        const modelPath = path.resolve("workspace/extracted/dune/game-model/game_model.json");
        const model = fs.existsSync(modelPath)
          ? parseGameModelJson(fs.readFileSync(modelPath, "utf-8"))
          : makeSimModel();
        for (const id of ["dune-victory", "dune-defeat"]) {
          const scenario = scenarios.find((candidate) => candidate.id === id)!;
          const report = await verifyOpenLogicScenario({
            rom: fs.readFileSync(DUNE_PATH),
            model,
            scenario,
          });
          expect(report.passed, `${id}: ${JSON.stringify(report.checkpoints[0])}`).toBe(true);
          expect(report.checkpoints[0]!.frameCheck.compared).toBe(true);
        }
      },
      120_000,
    );
  },
);
