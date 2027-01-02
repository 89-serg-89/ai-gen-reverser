import { describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";
import {
  GAME_MODEL_FORMAT,
  GAME_MODEL_SCHEMA_VERSION,
  createInitialGameModelContext,
  parseGameModel,
  parseGameModelJson,
  type GameModel,
} from "@ai-gen-reverser/contracts/game-model.js";
import {
  OPEN_LOGIC_FORMAT,
  OPEN_LOGIC_SCHEMA_VERSION,
  OpenLogicValidationError,
  validateOpenLogicConfig,
  validateOpenLogicReport,
  validateOpenLogicScenario,
  type OpenLogicStateExpectation,
} from "@ai-gen-reverser/contracts/open-logic.js";
import {
  OPEN_LOGIC_FUNCTIONS,
  OpenLogicSession,
  buildOpenHud,
  buildMissionEntities,
  buttonsMask,
  computeOpenCamera,
  cycleOpenSelection,
  evaluateOpenStateExpectation,
  listOpenMissionGroups,
  moveOpenCursor,
  resolveOpenMissionSelection,
  runOpenLogicScenario,
  selectOpenEntityAt,
} from "@ai-gen-reverser/runtime/remake/open-logic.js";
import {
  INPUT_A,
  INPUT_B,
  INPUT_C,
  INPUT_DOWN,
  INPUT_LEFT,
  INPUT_RIGHT,
  INPUT_START,
  INPUT_UP,
} from "@ai-gen-reverser/runtime/remake/input.js";
import { DUNE_PATH } from "./helpers/fixture-rom.js";
import { isOracleAvailable } from "@ai-gen-reverser/extractor/oracle/headless-oracle.js";
import { verifyOpenLogicScenario } from "@ai-gen-reverser/extractor/oracle/open-logic-verify.js";

function makeModel(): GameModel {
  return parseGameModel({
    schemaVersion: GAME_MODEL_SCHEMA_VERSION,
    format: GAME_MODEL_FORMAT,
    game: "dune",
    maps: {
      arena: {
        name: "Arena",
        width: 64,
        height: 32,
        cellWidth: 8,
        cellHeight: 8,
        terrain: {
          sand: { name: "Sand", passable: true, buildable: true, movementCost: 1 },
          rock: { name: "Rock", passable: false, buildable: false, movementCost: 1 },
        },
        cells: Array.from({ length: 64 * 32 }, () => "sand"),
        zones: [
          { id: "base", kind: "start", x: 0, y: 0, width: 4, height: 4 },
          { id: "goal", kind: "goal", x: 50, y: 20, width: 4, height: 4 },
        ],
      },
      small: {
        name: "Small",
        width: 4,
        height: 4,
        cellWidth: 8,
        cellHeight: 8,
        terrain: { sand: { passable: true, buildable: true, movementCost: 1 } },
        cells: Array.from({ length: 4 * 4 }, () => "sand"),
      },
    },
    resources: {
      credits: { name: "Credits", initial: 100, max: 1000 },
      power: { name: "Power", initial: 10, max: 100 },
    },
    economy: { buildQueueMax: 4 },
    units: {
      infantry: {
        name: "Infantry",
        sprite: "unit_infantry",
        faction: "player",
        hp: 20,
        stats: { damage: 2 },
        speed: 16,
        width: 8,
        height: 8,
        cost: { credits: 50 },
        buildTimeMs: 1000,
      },
      raider: {
        name: "Raider",
        sprite: "unit_raider",
        faction: "enemy",
        hp: 10,
        stats: {},
        speed: 24,
        width: 8,
        height: 8,
        cost: { credits: 40 },
        buildTimeMs: 1000,
      },
    },
    buildings: {
      refinery: {
        name: "Refinery",
        sprite: "minimap",
        faction: "player",
        hp: 100,
        stats: {},
        footprint: { width: 2, height: 2 },
        cost: { credits: 300 },
        buildTimeMs: 5000,
      },
    },
    missions: {
      atreides_mission1: {
        name: "House Atreides: Mission 1",
        mapId: "arena",
        playerUnitType: "infantry",
        placements: [
          { id: "hero", type: "infantry", cell: { x: 1, y: 1 } },
          { id: "scout", type: "infantry", cell: { x: 5, y: 2 } },
          { id: "enemy-1", type: "raider", cell: { x: 10, y: 5 } },
          { id: "base-1", type: "refinery", cell: { x: 20, y: 10 } },
        ],
        variables: { missionMs: 60000 },
        objectives: [
          {
            id: "primary",
            title: "Reach 500 credits",
            kind: "primary",
            condition: { kind: "resourceAtLeast", resource: "credits", amount: 500 },
          },
        ],
        victory: { conditions: [{ kind: "objectiveComplete", objectiveId: "primary" }] },
        defeat: {
          mode: "any",
          conditions: [
            { kind: "entityDefeated", faction: "player", count: 1 },
            { kind: "timeElapsed", ms: 600000 },
          ],
        },
        spawns: [],
      },
      atreides_mission2: {
        name: "House Atreides: Mission 2",
        mapId: "arena",
        placements: [],
        variables: {},
        objectives: [],
        victory: { conditions: [{ kind: "timeElapsed", ms: 1000 }] },
        defeat: { conditions: [{ kind: "entityDefeated", faction: "player", count: 1 }] },
        spawns: [],
      },
      ordos_mission1: {
        name: "House Ordos: Mission 1",
        mapId: "small",
        placements: [],
        variables: {},
        objectives: [],
        victory: { conditions: [{ kind: "timeElapsed", ms: 1000 }] },
        defeat: { conditions: [{ kind: "entityDefeated", faction: "player", count: 1 }] },
        spawns: [],
      },
    },
    startMission: "atreides_mission1",
    scenes: {},
    warnings: [],
  });
}

function press(session: OpenLogicSession, mask: number): void {
  session.step(mask);
  session.step(0);
}

describe("этап 17.3: контракт open-logic", () => {
  it("валидирует конфиг сценариев и отклоняет дубли/выходы за границы", () => {
    const config = validateOpenLogicConfig({
      scenarios: [
        {
          id: "flow",
          frames: 30,
          events: [
            { frame: 1, buttons: ["start"] },
            { frame: 5, buttons: [] },
          ],
          checkpoints: [{ id: "menu", frame: 10, expected: { phase: "menu" } }],
        },
      ],
    });
    expect(config.scenarios[0]!.region).toBe("ntsc");
    expect(config.scenarios[0]!.viewport).toEqual({ width: 320, height: 224 });
    expect(config.scenarios[0]!.checkpoints[0]!.checkFrame).toBe(true);
    expect(config.scenarios[0]!.checkpoints[0]!.minMatchRatio).toBe(0.99);

    expect(() =>
      validateOpenLogicConfig({
        scenarios: [
          {
            id: "a",
            frames: 10,
            events: [
              { frame: 2, buttons: ["a"] },
              { frame: 2, buttons: ["b"] },
            ],
            checkpoints: [{ frame: 1, expected: {} }],
          },
        ],
      }),
    ).toThrow(/strictly increasing/);
    expect(() =>
      validateOpenLogicConfig({
        scenarios: [
          {
            id: "a",
            frames: 10,
            events: [{ frame: 2, buttons: ["a", "a"] }],
            checkpoints: [{ frame: 1, expected: {} }],
          },
        ],
      }),
    ).toThrow(/duplicates/);
    expect(() =>
      validateOpenLogicConfig({
        scenarios: [
          {
            id: "a",
            frames: 10,
            checkpoints: [
              { id: "x", frame: 1, expected: {} },
              { id: "x", frame: 2, expected: {} },
            ],
          },
        ],
      }),
    ).toThrow(/duplicate checkpoint id/);
    expect(() =>
      validateOpenLogicConfig({
        scenarios: [
          { id: "a", frames: 10, checkpoints: [{ frame: 1, expected: {} }] },
          { id: "a", frames: 10, checkpoints: [{ frame: 1, expected: {} }] },
        ],
      }),
    ).toThrow(/duplicate scenario id/);
    expect(() =>
      validateOpenLogicScenario({
        id: "a",
        frames: 10,
        checkpoints: [{ frame: 10, expected: {} }],
      }),
    ).toThrow(/checkpoint frame must be/);
    expect(() =>
      validateOpenLogicScenario({
        id: "a",
        frames: 10,
        events: [{ frame: 10, buttons: ["a"] }],
        checkpoints: [{ frame: 1, expected: {} }],
      }),
    ).toThrow(/event frame must be/);
    expect(() =>
      validateOpenLogicScenario({
        id: "a",
        frames: 10,
        initialState: { cursor: { x: -1, y: 0 } },
        checkpoints: [{ frame: 1, expected: {} }],
      }),
    ).toThrow(OpenLogicValidationError);
    expect(() =>
      validateOpenLogicScenario({
        id: "a",
        frames: 60_001,
        checkpoints: [{ frame: 1, expected: {} }],
      }),
    ).toThrow(OpenLogicValidationError);
    expect(() =>
      validateOpenLogicScenario({
        id: "a",
        frames: 10,
        viewport: { width: 4, height: 224 },
        checkpoints: [{ frame: 1, expected: {} }],
      }),
    ).toThrow(OpenLogicValidationError);
    expect(() =>
      validateOpenLogicScenario({
        id: "bad id!",
        frames: 10,
        checkpoints: [{ frame: 1, expected: {} }],
      }),
    ).toThrow(OpenLogicValidationError);
    const manyResources = Object.fromEntries(
      Array.from({ length: 129 }, (_, index) => [`r${index}`, index]),
    );
    expect(() =>
      validateOpenLogicScenario({
        id: "a",
        frames: 10,
        initialState: { resources: manyResources },
        checkpoints: [{ frame: 1, expected: {} }],
      }),
    ).toThrow(/more than 128/);
    expect(() =>
      validateOpenLogicScenario({
        id: "a",
        frames: 10,
        checkpoints: [{ frame: 1, expected: { resources: manyResources } }],
      }),
    ).toThrow(/more than 128/);
    // Координаты крупной карты (256 клеток × 1024 px) допустимы.
    expect(
      validateOpenLogicScenario({
        id: "big",
        frames: 10,
        initialState: { cursor: { x: 261_120, y: 261_120 } },
        checkpoints: [{ frame: 1, expected: { camera: { x: 261_824, y: 261_824 } } }],
      }).initialState?.cursor?.x,
    ).toBe(261_120);
  });

  it("проверяет согласованность отчёта: passed и statePassed", () => {
    const scenario = validateOpenLogicScenario({
      id: "state",
      frames: 5,
      checkpoints: [{ frame: 1, expected: { phase: "title" } }],
    });
    const report = runOpenLogicScenario(makeModel(), scenario);
    expect(report.schemaVersion).toBe(OPEN_LOGIC_SCHEMA_VERSION);
    expect(report.format).toBe(OPEN_LOGIC_FORMAT);
    expect(report.passed).toBe(true);
    expect(() =>
      validateOpenLogicReport({
        ...report,
        passed: false,
      }),
    ).toThrow(/passed must equal/);
    expect(() =>
      validateOpenLogicReport({
        ...report,
        checkpoints: [{ ...report.checkpoints[0]!, statePassed: false }],
        passed: false,
      }),
    ).toThrow(/statePassed must match/);
    expect(() =>
      validateOpenLogicReport({
        ...report,
        checkpoints: [
          report.checkpoints[0]!,
          { ...report.checkpoints[0]!, id: "dup" },
        ],
        passed: true,
      }),
    ).toThrow(/duplicate checkpoint frame/);
  });

  it("каталог открытых функций покрывает все подсистемы", () => {
    const subsystems = OPEN_LOGIC_FUNCTIONS.map((entry) => entry.subsystem).sort();
    expect(subsystems).toEqual([
      "camera-map",
      "combat",
      "combat",
      "combat",
      "economy-build",
      "economy-build",
      "economy-build",
      "economy-build",
      "economy-build",
      "enemy-ai",
      "enemy-ai",
      "hud",
      "input-selection",
      "input-selection",
      "input-selection",
      "menu-flow",
      "menu-flow",
      "menu-flow",
      "mission-scripts",
      "mission-scripts",
      "mission-scripts",
      "mission-scripts",
      "movement-orders",
      "movement-orders",
      "movement-orders",
      "movement-orders",
      "movement-orders",
    ]);
    expect(new Set(OPEN_LOGIC_FUNCTIONS.map((entry) => entry.id)).size).toBe(OPEN_LOGIC_FUNCTIONS.length);
  });
});

describe("этап 17.3: поток меню/миссий", () => {
  it("группирует миссии по домам и выбирает с заворачиванием", () => {
    const model = makeModel();
    const groups = listOpenMissionGroups(model);
    expect(groups.map((group) => [group.id, group.label, group.missions.map((m) => m.id)])).toEqual([
      ["atreides", "House Atreides", ["atreides_mission1", "atreides_mission2"]],
      ["ordos", "House Ordos", ["ordos_mission1"]],
    ]);
    expect(resolveOpenMissionSelection(model, 0, 1)).toMatchObject({
      optionId: "atreides",
      optionIndex: 0,
      missionIndex: 1,
      missionId: "atreides_mission2",
    });
    expect(resolveOpenMissionSelection(model, -1, 5)).toMatchObject({
      optionId: "ordos",
      optionIndex: 1,
      missionIndex: 0,
      missionId: "ordos_mission1",
    });
  });

  it("проходит title → menu → select → briefing → level ⇄ pause, кнопки по фронту", () => {
    const session = new OpenLogicSession(makeModel());
    expect(session.state.phase).toBe("title");
    session.step(INPUT_START);
    expect(session.state.phase).toBe("menu");
    // Удержание Start не повторяет переход.
    session.step(INPUT_START);
    expect(session.state.phase).toBe("menu");
    session.step(0);
    session.step(INPUT_START);
    expect(session.state.phase).toBe("select");
    expect(session.state.missionId).toBe("atreides_mission1");
    // right → другой дом, up/down → миссия внутри дома.
    session.step(INPUT_RIGHT);
    expect(session.state).toMatchObject({
      optionIndex: 1,
      missionIndex: 0,
      missionId: "ordos_mission1",
    });
    session.step(INPUT_LEFT);
    session.step(INPUT_DOWN);
    expect(session.state).toMatchObject({
      optionIndex: 0,
      missionIndex: 1,
      missionId: "atreides_mission2",
    });
    session.step(INPUT_UP);
    expect(session.state.missionId).toBe("atreides_mission1");
    session.step(0);
    session.step(INPUT_UP);
    expect(session.state.missionId).toBe("atreides_mission2");
    // B назад: select → menu → title.
    session.step(INPUT_B);
    expect(session.state.phase).toBe("menu");
    session.step(0);
    session.step(INPUT_START);
    expect(session.state.phase).toBe("select");
    // Подтверждение C (как в Dune) → briefing → level.
    session.step(INPUT_C);
    expect(session.state.phase).toBe("briefing");
    session.step(0);
    session.step(INPUT_B);
    expect(session.state.phase).toBe("select");
    session.step(0);
    session.step(INPUT_START);
    session.step(0);
    session.step(INPUT_A);
    expect(session.state.phase).toBe("level");
    expect(session.state.missionTimeMs).toBe(0);
    session.step(0);
    expect(session.state.missionTimeMs).toBe(17);
    session.step(INPUT_START);
    expect(session.state.phase).toBe("pause");
    const pausedAt = session.state.missionTimeMs;
    session.step(0);
    expect(session.state.missionTimeMs).toBe(pausedAt);
    session.step(INPUT_START);
    expect(session.state.phase).toBe("level");
    session.finishMission("victory");
    expect(session.state.phase).toBe("victory");
    session.step(0);
    session.step(INPUT_B);
    expect(session.state.phase).toBe("title");
  });

  it("pause B → title, finishMission вне level/pause — no-op, старт игнорирует неизвестные id", () => {
    const idle = new OpenLogicSession(makeModel());
    idle.finishMission("victory");
    expect(idle.state.phase).toBe("title");
    const pauseSession = new OpenLogicSession(makeModel(), { initialState: { phase: "level" } });
    press(pauseSession, INPUT_START);
    expect(pauseSession.state.phase).toBe("pause");
    press(pauseSession, INPUT_B);
    expect(pauseSession.state.phase).toBe("title");
    pauseSession.finishMission("defeat");
    expect(pauseSession.state.phase).toBe("title");
    const custom = new OpenLogicSession(makeModel(), {
      initialState: {
        phase: "level",
        selectedEntityId: "missing",
        resources: { unknown: 999, credits: 42 },
      },
    });
    expect(custom.state.selectedEntityId).toBeNull();
    expect(custom.state.resources).toEqual({ credits: 42, power: 10 });
    const copy = custom.state;
    copy.phase = "title";
    expect(custom.state.phase).toBe("level");
    const entities = custom.entities;
    expect(entities.length).toBeGreaterThan(0);
    (entities[0] as { id: string }).id = "mutated";
    expect(custom.entities[0]!.id).not.toBe("mutated");
  });

  it("Dune-конфиг задаёт сценарий openLogic, а извлечённая модель проходит его без оракула", () => {
    const config = JSON.parse(fs.readFileSync(path.resolve("workspace/games-configs/dune.json"), "utf-8")) as {
      remake: { openLogic?: unknown };
    };
    const openLogic = validateOpenLogicConfig(config.remake.openLogic);
    expect(openLogic.scenarios[0]!.id).toBe("dune-flow");
    const modelPath = path.resolve("workspace/extracted/dune/game-model/game_model.json");
    if (!fs.existsSync(modelPath)) return;
    const model = parseGameModelJson(fs.readFileSync(modelPath, "utf-8"));
    const report = runOpenLogicScenario(model, openLogic.scenarios[0]!);
    expect(report.passed, JSON.stringify(report.checkpoints.map((c) => c.mismatches))).toBe(true);
    expect(report.checkpoints.map((checkpoint) => checkpoint.state.phase)).toEqual([
      "menu",
      "select",
      "briefing",
      "level",
    ]);
  });

  it("учитывает resources миссии, faction размещений и faction спавна (20.3)", () => {
    const base = makeModel();
    const model = parseGameModel({
      ...base,
      missions: {
        ...base.missions,
        atreides_mission1: {
          ...base.missions.atreides_mission1!,
          resources: { credits: 40 },
          placements: [
            { id: "enemy-1", type: "infantry", faction: "enemy", cell: { x: 1, y: 1 } },
            { id: "hero", type: "infantry", faction: "player", cell: { x: 2, y: 1 } },
          ],
          spawns: [
            {
              id: "wave-1",
              trigger: { kind: "time", atMs: 0 },
              units: [
                { unitType: "infantry", faction: "enemy", count: 1, cell: { x: 3, y: 1 } },
              ],
              buildings: [],
            },
          ],
        },
      },
    });
    expect(createInitialGameModelContext(model, "atreides_mission1").resources).toMatchObject({
      credits: 40,
      power: 10,
    });
    const session = new OpenLogicSession(model, { initialState: { phase: "level" } });
    expect(session.state.resources).toMatchObject({ credits: 40, power: 10 });
    expect(session.entities.find((entity) => entity.id === "enemy-1")?.faction).toBe("enemy");
    expect(session.entities.find((entity) => entity.id === "hero")?.faction).toBe("player");
    session.step(0);
    expect(
      session.entities.filter((entity) => entity.kind === "unit" && entity.faction === "enemy"),
    ).toHaveLength(2);
    expect(() =>
      parseGameModel({
        ...base,
        missions: {
          ...base.missions,
          atreides_mission1: {
            ...base.missions.atreides_mission1!,
            resources: { gold: 1 },
          },
        },
      }),
    ).toThrow(/resource 'gold' is not declared/);
    const manyResources = Object.fromEntries(
      Array.from({ length: 129 }, (_, index) => [`r${index}`, { initial: 1 }]),
    );
    expect(() =>
      parseGameModel({
        ...base,
        resources: manyResources,
        missions: {
          ...base.missions,
          atreides_mission1: {
            ...base.missions.atreides_mission1!,
            resources: Object.fromEntries(
              Array.from({ length: 129 }, (_, index) => [`r${index}`, 1]),
            ),
          },
        },
      }),
    ).toThrow(/more than 128/);
  });
});

describe("этап 17.3: ввод, выделение, камера/карта", () => {
  it("перемещает курсор по клеткам и ограничивает картой", () => {
    const model = makeModel();
    const map = model.maps.arena;
    expect(moveOpenCursor({ x: 0, y: 0 }, 1, 1, map)).toEqual({ x: 8, y: 8 });
    expect(moveOpenCursor({ x: 0, y: 0 }, -1, -1, map)).toEqual({ x: 0, y: 0 });
    expect(moveOpenCursor({ x: 0, y: 0 }, 1000, 1000, map)).toEqual({ x: 63 * 8, y: 31 * 8 });
    expect(moveOpenCursor({ x: 8, y: 8 }, 1, 0, undefined)).toEqual({ x: 0, y: 0 });
  });

  it("выбирает сущность под курсором, циклит игроков и сбрасывает выделение", () => {
    const model = makeModel();
    const mission = model.missions.atreides_mission1!;
    const entities = buildMissionEntities(model, mission);
    expect(entities.map((entity) => [entity.id, entity.kind, entity.width, entity.height])).toEqual([
      ["hero", "unit", 8, 8],
      ["scout", "unit", 8, 8],
      ["enemy-1", "unit", 8, 8],
      ["base-1", "building", 16, 16],
    ]);
    expect(selectOpenEntityAt(entities, { x: 8, y: 8 }, model.maps.arena)).toBe("hero");
    expect(selectOpenEntityAt(entities, { x: 80, y: 40 }, model.maps.arena)).toBe("enemy-1");
    expect(selectOpenEntityAt(entities, { x: 160, y: 80 }, model.maps.arena)).toBe("base-1");
    expect(selectOpenEntityAt(entities, { x: 0, y: 0 }, model.maps.arena)).toBeNull();
    expect(cycleOpenSelection(entities, null)).toBe("hero");
    expect(cycleOpenSelection(entities, "hero")).toBe("scout");
    expect(cycleOpenSelection(entities, "scout")).toBe("hero");
    expect(cycleOpenSelection(entities, "enemy-1")).toBe("hero");
  });

  it("управляет курсором, выделением и камерой в фазе level", () => {
    const model = makeModel();
    // ИИ противника (17.4) двигает врага; для проверки выбора по курсору фиксируем его на месте.
    model.units.raider!.speed = 0;
    const session = new OpenLogicSession(model, { initialState: { phase: "level" } });
    expect(session.state.cursor).toEqual({ x: 0, y: 0 });
    expect(session.state.camera).toEqual({ x: 0, y: 0 });
    // Курсор на (1,1) → выбор hero, камера следует за героем (центр 12,12 → clamp 0).
    press(session, INPUT_RIGHT);
    press(session, INPUT_DOWN);
    expect(session.state.cursor).toEqual({ x: 8, y: 8 });
    press(session, INPUT_A);
    expect(session.state.selectedEntityId).toBe("hero");
    expect(session.state.hud.selectedLabel).toBe("Infantry HP 20");
    // Камера следует за выбранной сущностью (hero) и ограничена картой.
    for (let i = 0; i < 9; i++) press(session, INPUT_RIGHT);
    for (let i = 0; i < 4; i++) press(session, INPUT_DOWN);
    expect(session.state.cursor).toEqual({ x: 80, y: 40 });
    expect(session.state.camera).toEqual({ x: 0, y: 0 });
    // Выбор enemy по курсору (10,5) → камера центрируется на нём, clamp 0.
    press(session, INPUT_A);
    expect(session.state.selectedEntityId).toBe("enemy-1");
    // C циклит игроков.
    press(session, INPUT_C);
    expect(session.state.selectedEntityId).toBe("hero");
    press(session, INPUT_C);
    expect(session.state.selectedEntityId).toBe("scout");
    // B сбрасывает выделение; камера следует за игроком (hero по playerUnitType).
    press(session, INPUT_B);
    expect(session.state.selectedEntityId).toBeNull();
  });

  it("камера центрируется на цели и ограничивается размером карты", () => {
    const model = makeModel();
    const arena = model.maps.arena;
    expect(
      computeOpenCamera({ map: arena, viewport: { width: 320, height: 224 }, cursor: { x: 0, y: 0 } }),
    ).toEqual({ x: 0, y: 0 });
    expect(
      computeOpenCamera({
        map: arena,
        viewport: { width: 320, height: 224 },
        cursor: { x: 0, y: 0 },
        selected: {
          id: "u",
          type: "infantry",
          kind: "unit",
          faction: "player",
          x: 400,
          y: 160,
          width: 16,
          height: 16,
          alive: true,
          hp: 10,
        },
      }),
    ).toEqual({ x: 192, y: 32 });
    expect(
      computeOpenCamera({
        map: arena,
        viewport: { width: 320, height: 224 },
        cursor: { x: 0, y: 0 },
        selected: {
          id: "u",
          type: "infantry",
          kind: "unit",
          faction: "player",
          x: 1000,
          y: 1000,
          width: 16,
          height: 16,
          alive: true,
          hp: 10,
        },
      }),
    ).toEqual({ x: arena.width * arena.cellWidth - 320, y: arena.height * arena.cellHeight - 224 });
    expect(
      computeOpenCamera({
        map: model.maps.small,
        viewport: { width: 320, height: 224 },
        cursor: { x: 0, y: 0 },
      }),
    ).toEqual({ x: 0, y: 0 });
    expect(
      computeOpenCamera({ viewport: { width: 320, height: 224 }, cursor: { x: 0, y: 0 } }),
    ).toEqual({ x: 0, y: 0 });
    const bigMap = {
      width: 256,
      height: 256,
      cellWidth: 1024,
      cellHeight: 1024,
    } as GameModel["maps"][string];
    expect(moveOpenCursor({ x: 0, y: 0 }, 255, 255, bigMap)).toEqual({ x: 261_120, y: 261_120 });
    expect(
      computeOpenCamera({
        map: bigMap,
        viewport: { width: 320, height: 224 },
        cursor: { x: 261_120, y: 261_120 },
      }),
    ).toEqual({ x: 261_472, y: 261_520 });
    expect(buttonsMask(["constructor", "toString", "right"])).toBe(INPUT_RIGHT);
  });
});

describe("этап 17.3: HUD", () => {
  it("собирает ресурсы, цели game-model, выделение и таймер детерминированно", () => {
    const model = makeModel();
    const mission = model.missions.atreides_mission1!;
    const entities = buildMissionEntities(model, mission);
    const base = {
      optionIndex: 0,
      missionIndex: 0,
      selectedEntityId: "hero",
      resources: { credits: 100, power: 10 },
      missionTimeMs: 2500,
      entities,
      cursor: { x: 0, y: 0 },
    };
    const hud = buildOpenHud(model, mission, "atreides_mission1", "level", base);
    expect(hud.title).toBe("dune");
    expect(hud.missionName).toBe("House Atreides: Mission 1");
    expect(hud.selectedLabel).toBe("Infantry HP 20");
    expect(hud.resources).toEqual([
      { id: "credits", label: "Credits", value: 100, max: 1000 },
      { id: "power", label: "Power", value: 10, max: 100 },
    ]);
    expect(hud.objectives).toEqual([{ id: "primary", title: "Reach 500 credits", status: "pending" }]);
    expect(hud.lines).toContain("Time: 2s");
    expect(hud.lines).toContain("Selected: Infantry HP 20");
    expect(hud.lines).toContain("[ ] Reach 500 credits");
    const completed = buildOpenHud(model, mission, "atreides_mission1", "level", {
      ...base,
      resources: { credits: 500, power: 10 },
    });
    expect(completed.objectives[0]!.status).toBe("complete");
    expect(completed.lines).toContain("[x] Reach 500 credits");
    expect(JSON.stringify(completed)).toBe(
      JSON.stringify(buildOpenHud(model, mission, "atreides_mission1", "level", {
        ...base,
        resources: { credits: 500, power: 10 },
      })),
    );
  });

  it("экранирует управляющие символы и ограничивает длину строк HUD", () => {
    const model = makeModel();
    const mission = {
      ...model.missions.atreides_mission1!,
      name: `Bad\u0000name ${"x".repeat(400)}`,
      objectives: [
        {
          ...model.missions.atreides_mission1!.objectives[0]!,
          title: `Line\n${"y".repeat(600)}`,
        },
      ],
    };
    const hud = buildOpenHud(
      model,
      mission,
      "atreides_mission1",
      "level",
      {
        optionIndex: 0,
        missionIndex: 0,
        selectedEntityId: null,
        resources: { credits: 100, power: 10 },
        missionTimeMs: 0,
        entities: [],
        cursor: { x: 0, y: 0 },
      },
    );
    expect(hud.missionName).not.toContain("\u0000");
    expect(hud.missionName.length).toBeLessThanOrEqual(160);
    expect(hud.objectives[0]!.title!.length).toBeLessThanOrEqual(512);
    expect(hud.objectives[0]!.title).not.toContain("\n");
    for (const line of hud.lines) expect(line.length).toBeLessThanOrEqual(256);
  });
});

describe("этап 17.3: скриптовые сценарии и сверка состояния", () => {
  it("прогоняет сценарий, заполняет checkpoints и сообщает расхождения", () => {
    const model = makeModel();
    const scenario = {
      id: "flow",
      frames: 20,
      events: [
        { frame: 0, buttons: ["start"] },
        { frame: 2, buttons: [] },
        { frame: 4, buttons: ["start"] },
        { frame: 6, buttons: [] },
        { frame: 8, buttons: ["right"] },
        { frame: 10, buttons: [] },
        { frame: 12, buttons: ["start"] },
        { frame: 14, buttons: [] },
      ],
      checkpoints: [
        { id: "menu", frame: 1, expected: { phase: "menu" } },
        { id: "select", frame: 5, expected: { phase: "select", missionId: "atreides_mission1" } },
        { id: "other-house", frame: 9, expected: { phase: "select", missionId: "ordos_mission1" } },
        { id: "briefing", frame: 13, expected: { phase: "briefing", missionId: "ordos_mission1" } },
      ],
    };
    const report = runOpenLogicScenario(model, scenario);
    expect(report.passed).toBe(true);
    expect(report.checkpoints.map((checkpoint) => checkpoint.frame)).toEqual([1, 5, 9, 13]);
    expect(report.checkpoints.every((checkpoint) => checkpoint.frameCheck.compared === false)).toBe(true);

    const failing = runOpenLogicScenario(model, {
      ...scenario,
      checkpoints: [{ frame: 1, expected: { phase: "select", camera: { x: 5 } } }],
    });
    expect(failing.passed).toBe(false);
    expect(failing.checkpoints[0]!.statePassed).toBe(false);
    expect(failing.checkpoints[0]!.mismatches).toEqual([
      'phase: expected "select", got "menu"',
      "camera.x: expected 5, got 0",
    ]);
  });

  it("сверяет выборочные ожидания состояния", () => {
    const session = new OpenLogicSession(makeModel());
    const state = session.snapshot().state;
    const expectation: OpenLogicStateExpectation = {
      cursor: { x: 0 },
      camera: { y: 0 },
      hud: { missionName: "House Atreides: Mission 1", lines: ["anything"] },
    };
    expect(evaluateOpenStateExpectation(state, expectation).some((m) => m.startsWith("hud.lines"))).toBe(true);
    expect(evaluateOpenStateExpectation(state, { phase: "title", cursor: { x: 0, y: 0 } })).toEqual([]);
    expect(
      evaluateOpenStateExpectation(state, { resources: { constructor: 5 } as Record<string, number> }),
    ).toEqual(["resources.constructor: expected 5, got undefined"]);
    // Длинные ожидания не ломают валидацию отчёта: mismatch усечён до 512.
    const longLines = Array.from({ length: 64 }, () => "x".repeat(256));
    const longReport = runOpenLogicScenario(makeModel(), {
      id: "long-mismatch",
      frames: 2,
      checkpoints: [{ frame: 1, expected: { hud: { lines: longLines } } }],
    });
    expect(longReport.passed).toBe(false);
    const mismatch = longReport.checkpoints[0]!.mismatches[0]!;
    expect(mismatch.length).toBeLessThanOrEqual(512);
    expect(mismatch.startsWith("hud.lines: ")).toBe(true);
  });

  it("сценарий с level-шагами проверяет курсор, выделение, камеру и HUD", () => {
    const report = runOpenLogicScenario(makeModel(), {
      id: "level",
      frames: 12,
      initialState: { phase: "level" },
      events: [
        { frame: 0, buttons: ["right"] },
        { frame: 1, buttons: [] },
        { frame: 2, buttons: ["down"] },
        { frame: 3, buttons: [] },
        { frame: 4, buttons: ["a"] },
        { frame: 5, buttons: [] },
        { frame: 6, buttons: ["c"] },
        { frame: 7, buttons: [] },
      ],
      checkpoints: [
        {
          id: "selected",
          frame: 5,
          expected: {
            phase: "level",
            cursor: { x: 8, y: 8 },
            selectedEntityId: "hero",
            camera: { x: 0, y: 0 },
            hud: { selectedLabel: "Infantry HP 20" },
          },
        },
        {
          id: "cycled",
          frame: 7,
          expected: { selectedEntityId: "scout" },
        },
      ],
    });
    expect(report.passed).toBe(true);
  });
});

const runDuneOpenLogic = process.env.RUN_DUNE_OPEN_LOGIC === "1";

describe.skipIf(!runDuneOpenLogic || !fs.existsSync(DUNE_PATH) || !isOracleAvailable())(
  "этап 17.3: Dune openLogic — сверка с оракулом (локально, RUN_DUNE_OPEN_LOGIC=1, ROM+оракул)",
  () => {
    it(
      "кадры и состояние сценария dune-flow совпадают с эталоном",
      async () => {
        const config = JSON.parse(fs.readFileSync(path.resolve("workspace/games-configs/dune.json"), "utf-8")) as {
          remake: { openLogic?: unknown };
        };
        const scenario = validateOpenLogicConfig(config.remake.openLogic).scenarios[0]!;
        const modelPath = path.resolve("workspace/extracted/dune/game-model/game_model.json");
        const model = fs.existsSync(modelPath)
          ? parseGameModelJson(fs.readFileSync(modelPath, "utf-8"))
          : parseGameModel({
              schemaVersion: GAME_MODEL_SCHEMA_VERSION,
              format: GAME_MODEL_FORMAT,
              game: "dune",
              maps: {
                arrakis: {
                  width: 64,
                  height: 32,
                  cellWidth: 8,
                  cellHeight: 8,
                  terrain: { sand: { passable: true, buildable: true, movementCost: 1 } },
                  cells: Array.from({ length: 64 * 32 }, () => "sand"),
                  zones: [],
                },
              },
              resources: { credits: { name: "Credits", initial: 1000, max: 1000000 } },
              economy: { buildQueueMax: 8 },
              units: {
                infantry: {
                  faction: "player",
                  hp: 10,
                  stats: {},
                  speed: 8,
                  width: 8,
                  height: 8,
                  cost: { credits: 100 },
                  buildTimeMs: 1000,
                },
              },
              buildings: {},
              missions: {
                atreides_mission1: {
                  name: "House Atreides: Mission 1",
                  mapId: "arrakis",
                  placements: [],
                  variables: {},
                  objectives: [],
                  victory: { conditions: [{ kind: "timeElapsed", ms: 1000 }] },
                  defeat: { conditions: [{ kind: "entityDefeated", faction: "player", count: 1 }] },
                  spawns: [],
                },
              },
              startMission: "atreides_mission1",
              scenes: {},
              warnings: [],
            });
        const report = await verifyOpenLogicScenario({
          rom: fs.readFileSync(DUNE_PATH),
          model,
          scenario,
        });
        expect(report.passed, JSON.stringify(report.checkpoints.map((c) => ({
          frame: c.frame,
          mismatches: c.mismatches,
          frameCheck: c.frameCheck,
        })))).toBe(true);
        expect(report.checkpoints.every((checkpoint) => checkpoint.frameCheck.compared)).toBe(true);
      },
      180_000,
    );
  },
);
