import { createHash } from "crypto";
import { describe, expect, it } from "vitest";
import { PNG } from "pngjs";
import { parseRemakePack } from "@ai-gen-reverser/contracts/remake-pack.js";
import { validateContractDocument } from "@ai-gen-reverser/extractor/core/contract-migrations.js";
import { buildSyntheticRemakeFixture } from "./helpers/remake-fixture.js";
import { startHeadlessRemake } from "./helpers/headless-remake.js";
import {
  GAME_MODEL_FORMAT,
  GAME_MODEL_SCHEMA_VERSION,
  parseGameModel,
  type GameModel,
} from "@ai-gen-reverser/contracts/game-model.js";
import {
  parseRemakeSaveState,
  parseRemakeCampaignSaveState,
  parseRemakeCampaignSaveStateJson,
  parseRemakeSaveStateDocument,
  RemakeSaveStateValidationError,
  stringifyRemakeCampaignSaveState,
  validateCampaignProgress,
  validateRemakeCampaignSaveState,
} from "@ai-gen-reverser/contracts/remake-save-state.js";
import { OpenLogicValidationError } from "@ai-gen-reverser/contracts/open-logic.js";
import { OpenLogicSession } from "@ai-gen-reverser/runtime/remake/open-logic.js";
import {
  OpenLogicCampaign,
  createInitialCampaignProgress,
  listCampaignMissions,
  normalizeCampaignProgress,
} from "@ai-gen-reverser/runtime/remake/campaign.js";
import { INPUT_A, INPUT_B, INPUT_C, INPUT_START } from "@ai-gen-reverser/runtime/remake/input.js";

function mapCells(width: number, height: number): string[] {
  return Array.from({ length: width * height }, () => "sand");
}

function makeCampaignModel(options: {
  game?: string;
  houses?: Array<{ id: string; label?: string; missions: number }>;
  immediateVictory?: boolean;
  missionPatches?: Record<string, Record<string, unknown>>;
} = {}): GameModel {
  const houses = options.houses ?? [
    { id: "alpha", label: "House Alpha", missions: 3 },
    { id: "beta", label: "House Beta", missions: 2 },
  ];
  const width = 12;
  const height = 8;
  const missions: Record<string, unknown> = {};
  for (const house of houses) {
    for (let index = 1; index <= house.missions; index++) {
      const missionId = `${house.id}_mission${index}`;
      const label = house.label ?? house.id;
      const base: Record<string, unknown> = {
        name: `${label}: Mission ${index}`,
        mapId: "arena",
        playerUnitType: "hero",
        placements: [
          { id: "hero", type: "hero", cell: { x: 1, y: 1 } },
          { id: "foe", type: "foe", cell: { x: 6, y: 1 } },
        ],
        variables: { missionMs: 600000 },
        objectives: [
          {
            id: "primary",
            title: `Mission ${index} goal`,
            kind: "primary",
            condition: { kind: "resourceAtLeast", resource: "credits", amount: options.immediateVictory === false ? 999999 : 10 },
          },
        ],
        victory: { mode: "all", conditions: [{ kind: "objectiveComplete", objectiveId: "primary" }] },
        defeat: {
          mode: "any",
          conditions: [
            { kind: "entityDefeated", faction: "player", count: 1 },
            { kind: "timeElapsed", ms: 600000 },
          ],
        },
        spawns: [],
      };
      missions[missionId] = { ...base, ...(options.missionPatches?.[missionId] ?? {}) };
    }
  }
  return parseGameModel({
    schemaVersion: GAME_MODEL_SCHEMA_VERSION,
    format: GAME_MODEL_FORMAT,
    game: options.game ?? "campaign-test",
    maps: {
      arena: {
        name: "Arena",
        width,
        height,
        cellWidth: 8,
        cellHeight: 8,
        terrain: {
          sand: { name: "Sand", passable: true, buildable: true, movementCost: 1 },
        },
        cells: mapCells(width, height),
        zones: [{ id: "base", kind: "start", x: 0, y: 0, width: 2, height: 2 }],
      },
    },
    resources: {
      credits: { name: "Credits", initial: options.immediateVictory === false ? 20 : 10, max: 1000000 },
    },
    economy: { buildQueueMax: 2 },
    units: {
      hero: {
        name: "Hero",
        faction: "player",
        hp: 50,
        stats: { damage: 5, armor: 1, reloadTicks: 30 },
        speed: 40,
        attackRange: 2,
        width: 8,
        height: 8,
        cost: { credits: 5 },
        buildTimeMs: 1000,
      },
      foe: {
        name: "Foe",
        faction: "enemy",
        hp: 30,
        stats: { damage: 4, armor: 0, reloadTicks: 30 },
        speed: 30,
        attackRange: 2,
        width: 8,
        height: 8,
        cost: { credits: 5 },
        buildTimeMs: 1000,
      },
    },
    buildings: {
      yard: {
        name: "Yard",
        faction: "player",
        hp: 100,
        stats: { armor: 2 },
        footprint: { width: 1, height: 1 },
        cost: { credits: 20 },
        buildTimeMs: 2000,
        produces: ["hero"],
      },
    },
    missions,
    startMission: `${houses[0]!.id}_mission1`,
    scenes: {
      title: "title",
      menu: "menu",
      select: "house-select",
      briefing: "briefing",
      hud: "hud",
      victory: "victory",
      defeat: "defeat",
    },
    warnings: [],
  });
}

function tap(campaign: OpenLogicCampaign, mask: number) {
  const press = campaign.step(mask);
  const release = campaign.step(0);
  return { press, release };
}

function enterMissionToLevel(campaign: OpenLogicCampaign) {
  // title → menu → select → briefing → level (последний кадр без release: следующий
  // step(0) отпускает кнопку и выполняет первый кадр симуляции уровня).
  tap(campaign, INPUT_C); // menu
  tap(campaign, INPUT_C); // select
  tap(campaign, INPUT_C); // briefing
  const press = campaign.step(INPUT_C); // level
  expect(press.phase).toBe("level");
  return press;
}

describe("Этап 18.1: кампания на открытой логике — миссии и прогресс", () => {
  it("группирует все миссии по домам и открывает только первые миссии", () => {
    const model = makeCampaignModel();
    const campaign = new OpenLogicCampaign(model);
    expect(campaign.phase).toBe("title");
    const missions = campaign.missions();
    expect(missions).toHaveLength(5);
    expect(missions.map((mission) => mission.missionId)).toEqual([
      "alpha_mission1",
      "alpha_mission2",
      "alpha_mission3",
      "beta_mission1",
      "beta_mission2",
    ]);
    expect(missions.filter((mission) => mission.unlocked).map((mission) => mission.missionId)).toEqual([
      "alpha_mission1",
      "beta_mission1",
    ]);
    expect(missions.every((mission) => !mission.completed)).toBe(true);
    expect(campaign.snapshot().missionId).toBe("alpha_mission1");
  });

  it("проходит все миссии дома, блокирует закрытые и доходит до финала", () => {
    const model = makeCampaignModel();
    const campaign = new OpenLogicCampaign(model);

    // title → menu
    tap(campaign, INPUT_START);
    expect(campaign.phase).toBe("menu");
    // menu → select
    tap(campaign, INPUT_A);
    expect(campaign.phase).toBe("select");
    expect(campaign.snapshot().missionId).toBe("alpha_mission1");

    // Закрытые миссии не выбираются: вниз/вверх остаются на первой.
    tap(campaign, 0x02 /* down */);
    expect(campaign.snapshot().missionId).toBe("alpha_mission1");
    tap(campaign, 0x01 /* up */);
    expect(campaign.snapshot().missionId).toBe("alpha_mission1");

    // select → briefing → level → первый кадр симуляции (release) выполняет цель → победа.
    tap(campaign, INPUT_C);
    expect(campaign.phase).toBe("briefing");
    const enterLevel = campaign.step(INPUT_C);
    expect(enterLevel.phase).toBe("level");
    const victoryStep = campaign.step(0);
    expect(victoryStep.phase).toBe("victory");
    expect(victoryStep.outcome).toBe("victory");
    const completeEvent = victoryStep.events.find((event) => event.type === "missionComplete");
    expect(completeEvent).toMatchObject({
      type: "missionComplete",
      missionId: "alpha_mission1",
      houseId: "alpha",
      unlockedMissionId: "alpha_mission2",
      finale: false,
    });
    let progress = campaign.progressView;
    expect(progress.houses.alpha?.completedMissions).toEqual(["alpha_mission1"]);
    expect(progress.houses.alpha?.unlockedMissionIndex).toBe(1);
    expect(progress.houses.beta?.unlockedMissionIndex).toBe(0);
    expect(campaign.missions().filter((mission) => mission.unlocked && mission.houseId === "alpha").map((mission) => mission.missionId)).toEqual([
      "alpha_mission1",
      "alpha_mission2",
    ]);

    // Подтверждение победы ведёт в брифинг следующей миссии (не перезапуск).
    tap(campaign, INPUT_C);
    expect(campaign.phase).toBe("briefing");
    expect(campaign.snapshot().missionId).toBe("alpha_mission2");
    // Миссия 2: briefing → level → победа на следующем кадре.
    const mission2 = tap(campaign, INPUT_C);
    expect(mission2.press.phase).toBe("level");
    expect(mission2.release.phase).toBe("victory");
    progress = campaign.progressView;
    expect(progress.houses.alpha?.completedMissions).toEqual([
      "alpha_mission1",
      "alpha_mission2",
    ]);
    expect(progress.houses.alpha?.unlockedMissionIndex).toBe(2);
    expect(progress.houses.alpha?.finaleReached).toBe(false);

    // Миссия 3 (последняя) → победа → подтверждение → финал.
    tap(campaign, INPUT_C);
    expect(campaign.phase).toBe("briefing");
    expect(campaign.snapshot().missionId).toBe("alpha_mission3");
    const mission3 = tap(campaign, INPUT_C);
    expect(mission3.press.phase).toBe("level");
    expect(mission3.release.phase).toBe("victory");
    expect(
      mission3.release.events.find((event) => event.type === "missionComplete"),
    ).toMatchObject({
      missionId: "alpha_mission3",
      houseId: "alpha",
      unlockedMissionId: null,
      finale: true,
    });
    progress = campaign.progressView;
    expect(progress.houses.alpha?.finaleReached).toBe(true);
    expect(progress.houses.alpha?.completedMissions).toHaveLength(3);

    const toFinale = tap(campaign, INPUT_C);
    expect(toFinale.press.phase).toBe("finale");
    expect(campaign.isFinale).toBe(true);
    expect(campaign.finaleHouse).toBe("alpha");
    expect(toFinale.press.events).toContainEqual({ type: "finale", houseId: "alpha" });
    expect(campaign.hud().lines[0]).toMatch(/Campaign complete: House Alpha/);
    expect(campaign.hud().lines[1]).toBe("Missions: 3/3");

    // Финал → подтверждение → заглавный экран; прогресс сохраняется.
    const exitFinale = tap(campaign, INPUT_C);
    expect(exitFinale.press.phase).toBe("title");
    expect(campaign.isFinale).toBe(false);
    expect(campaign.progressView.houses.alpha?.finaleReached).toBe(true);

    // Прогресс второго дома независим: открыта только первая миссия.
    const resumed = new OpenLogicCampaign(model, { progress: campaign.progressView });
    expect(resumed.progressView.houses.beta?.unlockedMissionIndex).toBe(0);
    expect(
      resumed
        .missions()
        .filter((mission) => mission.unlocked && mission.houseId === "beta")
        .map((mission) => mission.missionId),
    ).toEqual(["beta_mission1"]);
    expect(
      resumed
        .missions()
        .filter((mission) => mission.houseId === "alpha" && mission.completed)
        .map((mission) => mission.missionId),
    ).toEqual(["alpha_mission1", "alpha_mission2", "alpha_mission3"]);
  });

  it("переключение дома стрелками и выбор открытой миссии через select", () => {
    const model = makeCampaignModel();
    const progress = createInitialCampaignProgress(model);
    // Откроем alpha_mission2 для проверки выбора.
    progress.houses.alpha!.unlockedMissionIndex = 1;
    const campaign = new OpenLogicCampaign(model, { progress });
    tap(campaign, INPUT_C); // menu
    tap(campaign, INPUT_C); // select
    expect(campaign.snapshot().missionId).toBe("alpha_mission1");
    // down → alpha_mission2 (открыта), up обратно.
    tap(campaign, 0x02);
    expect(campaign.snapshot().missionId).toBe("alpha_mission2");
    tap(campaign, 0x02); // alpha_mission3 закрыта → остаёмся/цикл по открытым → alpha_mission1
    expect(campaign.snapshot().missionId).toBe("alpha_mission1");
    // right → beta (mission1); left → alpha.
    const rightPress = campaign.step(0x08);
    expect(rightPress.events.some((event) => event.type === "sfx" && event.cue === "move")).toBe(true);
    campaign.step(0);
    expect(campaign.snapshot().missionId).toBe("beta_mission1");
    expect(campaign.snapshot().houseId).toBe("beta");
    tap(campaign, 0x04); // left
    expect(campaign.snapshot().missionId).toBe("alpha_mission1");
  });

  it("поражение сохраняет прогресс, повтор запускает миссию, B возвращает в меню", () => {
    const model = makeCampaignModel({
      houses: [{ id: "solo", label: "Solo", missions: 1 }],
      missionPatches: {
        solo_mission1: {
          objectives: [
            {
              id: "primary",
              title: "Impossible",
              kind: "primary",
              condition: { kind: "resourceAtLeast", resource: "credits", amount: 999999 },
            },
          ],
          defeat: { mode: "any", conditions: [{ kind: "timeElapsed", ms: 0 }] },
        },
      },
    });
    const campaign = new OpenLogicCampaign(model);
    enterMissionToLevel(campaign);
    expect(campaign.phase).toBe("level");
    const defeatStep = campaign.step(0);
    expect(defeatStep.phase).toBe("defeat");
    expect(defeatStep.outcome).toBe("defeat");
    // Совместимый маппинг GameRuntime-снимка: defeat → gameOver, finale → victory.
    expect(campaign.gameSnapshot().phase).toBe("gameOver");
    expect(defeatStep.events.find((event) => event.type === "missionFailed")).toMatchObject({
      missionId: "solo_mission1",
      houseId: "solo",
    });
    expect(campaign.progressView.houses.solo?.completedMissions).toEqual([]);
    expect(campaign.progressView.houses.solo?.unlockedMissionIndex).toBe(0);
    expect(campaign.hud().prompt).toMatch(/повторить/);

    // Повтор → брифинг той же миссии (свежая сессия) → уровень → поражение.
    tap(campaign, INPUT_A);
    expect(campaign.phase).toBe("briefing");
    expect(campaign.snapshot().missionId).toBe("solo_mission1");
    const retryLevel = campaign.step(INPUT_C);
    expect(retryLevel.phase).toBe("level");
    expect(campaign.step(0).phase).toBe("defeat");
    // B → заглавный экран.
    const toTitle = tap(campaign, INPUT_B);
    expect(toTitle.press.phase).toBe("title");
    expect(campaign.progressView.houses.solo?.completedMissions).toEqual([]);
  });

  it("B на экранах победы и финала возвращает в меню с сохранением прогресса", () => {
    const two = makeCampaignModel({
      houses: [{ id: "solo", label: "Solo", missions: 2 }],
    });
    const campaign = new OpenLogicCampaign(two);
    enterMissionToLevel(campaign);
    campaign.step(0); // victory solo_mission1
    expect(campaign.phase).toBe("victory");
    const leaveVictory = tap(campaign, INPUT_B);
    expect(leaveVictory.press.phase).toBe("title");
    expect(campaign.progressView.houses.solo?.completedMissions).toEqual(["solo_mission1"]);
    expect(campaign.progressView.houses.solo?.unlockedMissionIndex).toBe(1);

    const one = makeCampaignModel({
      houses: [{ id: "solo", label: "Solo", missions: 1 }],
    });
    const finaleCampaign = new OpenLogicCampaign(one);
    enterMissionToLevel(finaleCampaign);
    finaleCampaign.step(0); // victory solo_mission1 (последняя)
    const toFinale = tap(finaleCampaign, INPUT_C);
    expect(toFinale.press.phase).toBe("finale");
    const leaveFinale = tap(finaleCampaign, INPUT_B);
    expect(leaveFinale.press.phase).toBe("title");
    expect(finaleCampaign.progressView.houses.solo?.finaleReached).toBe(true);
    expect(finaleCampaign.progressView.houses.solo?.completedMissions).toEqual(["solo_mission1"]);
  });

  it("reset сбрасывает прогресс, фазу и кадры кампании", () => {
    const model = makeCampaignModel({
      houses: [{ id: "solo", label: "Solo", missions: 2 }],
    });
    const campaign = new OpenLogicCampaign(model);
    enterMissionToLevel(campaign);
    campaign.step(0); // victory solo_mission1
    expect(campaign.progressView.houses.solo?.completedMissions).toEqual(["solo_mission1"]);
    const events = campaign.reset();
    expect(events).toEqual([{ type: "phase", phase: "title", previous: "boot" }]);
    expect(campaign.phase).toBe("title");
    expect(campaign.snapshot().frame).toBe(0);
    expect(campaign.progressView.houses.solo?.completedMissions).toEqual([]);
    expect(campaign.progressView.houses.solo?.unlockedMissionIndex).toBe(0);
    expect(campaign.progressView.houses.solo?.finaleReached).toBe(false);
    expect(campaign.missions().filter((mission) => mission.unlocked).map((mission) => mission.missionId)).toEqual([
      "solo_mission1",
    ]);
  });

  it("пауза: Start ставит паузу, B из паузы возвращает в меню (свежая сессия)", () => {
    const model = makeCampaignModel({
      houses: [{ id: "solo", label: "Solo", missions: 1 }],
      immediateVictory: false,
      missionPatches: {
        solo_mission1: {
          objectives: [
            {
              id: "primary",
              title: "Far",
              kind: "primary",
              condition: { kind: "resourceAtLeast", resource: "credits", amount: 999999 },
            },
          ],
        },
      },
    });
    const campaign = new OpenLogicCampaign(model);
    enterMissionToLevel(campaign);
    expect(campaign.phase).toBe("level");
    campaign.step(0);
    tap(campaign, INPUT_START);
    expect(campaign.phase).toBe("pause");
    const resume = tap(campaign, INPUT_START);
    expect(resume.press.phase).toBe("level");
    tap(campaign, INPUT_START);
    expect(campaign.phase).toBe("pause");
    const menu = tap(campaign, INPUT_B);
    expect(menu.press.phase).toBe("title");
  });
});

describe("Этап 18.1: save/load кампании (remake-save-state)", () => {
  function makeLongModel(): GameModel {
    return makeCampaignModel({
      houses: [{ id: "solo", label: "Solo", missions: 2 }],
      immediateVictory: false,
      missionPatches: {
        solo_mission1: {
          placements: [
            { id: "yard", type: "yard", cell: { x: 2, y: 2 } },
            { id: "hero", type: "hero", cell: { x: 1, y: 1 } },
            { id: "foe", type: "foe", cell: { x: 5, y: 1 } },
          ],
          variables: { pulses: 0, missionMs: 600000 },
          objectives: [
            {
              id: "primary",
              title: "Far",
              kind: "primary",
              condition: { kind: "resourceAtLeast", resource: "credits", amount: 999999 },
            },
          ],
          scripts: [
            {
              id: "pulse",
              trigger: { kind: "time", atMs: 500 },
              repeat: { everyMs: 500, maxRuns: 10 },
              actions: [{ kind: "setVariable", name: "pulses", op: "add", value: 1 }],
            },
          ],
        },
        solo_mission2: {
          scripts: [
            {
              id: "pulse",
              trigger: { kind: "time", atMs: 500 },
              repeat: { everyMs: 500, maxRuns: 10 },
              actions: [{ kind: "setVariable", name: "pulses", op: "add", value: 1 }],
            },
          ],
        },
      },
    });
  }

  it("сохраняет/загружает состояние сессии и прогресс детерминированно", () => {
    const model = makeLongModel();
    const campaign = new OpenLogicCampaign(model);
    enterMissionToLevel(campaign);
    // Запустим производство и отыграем немного, чтобы состояние стало нетривиальным.
    const stateWithYard = campaign.stateView();
    expect(stateWithYard.entities.some((entity) => entity.id === "yard")).toBe(true);
    // Прямой доступ к сессии для startProduction через публичный API кампании нет;
    // проверим save/load на движении/скриптах/прогрессе.
    for (let i = 0; i < 35; i++) campaign.step(0);
    const stateBefore = campaign.snapshot();
    expect(stateBefore.variables.pulses).toBeGreaterThanOrEqual(1);
    const saved = campaign.saveState();
    expect(saved.schemaVersion).toBe(1);
    expect(saved.format).toBe("remake-save-state");
    expect(saved.engine).toBe("open-logic");
    expect(saved.game).toBe("campaign-test");
    expect(saved.progress.houses.solo?.completedMissions).toEqual([]);
    expect(validateRemakeCampaignSaveState(saved)).toEqual(saved);
    const json = stringifyRemakeCampaignSaveState(saved);
    expect(parseRemakeCampaignSaveState(JSON.parse(json))).toEqual(saved);
    expect(parseRemakeCampaignSaveStateJson(json)).toEqual(saved);
    expect(parseRemakeSaveStateDocument(saved)).toEqual(saved);
    // Legacy-валидатор кампанийный save не принимает.
    expect(() => parseRemakeSaveState(saved)).toThrow(RemakeSaveStateValidationError);

    const restored = new OpenLogicCampaign(model);
    restored.loadState(saved);
    expect(restored.snapshot()).toEqual(campaign.snapshot());
    expect(restored.saveState()).toEqual(saved);

    // Продолжение после загрузки совпадает покадрово.
    for (let i = 0; i < 60; i++) {
      campaign.step(0);
      restored.step(0);
      expect(restored.snapshot()).toEqual(campaign.snapshot());
    }
    expect(restored.saveState()).toEqual(campaign.saveState());
  });

  it("сохраняет прогресс после победы и финал, загрузка восстанавливает переходы", () => {
    const model = makeCampaignModel({
      houses: [{ id: "solo", label: "Solo", missions: 2 }],
    });
    const campaign = new OpenLogicCampaign(model);
    enterMissionToLevel(campaign);
    campaign.step(0); // victory solo_mission1
    expect(campaign.phase).toBe("victory");
    const victorySave = campaign.saveState();
    expect(victorySave.progress.houses.solo?.completedMissions).toEqual(["solo_mission1"]);
    expect(victorySave.progress.houses.solo?.unlockedMissionIndex).toBe(1);

    const restored = new OpenLogicCampaign(model);
    restored.loadState(victorySave);
    expect(restored.phase).toBe("victory");
    expect(restored.snapshot().missionId).toBe("solo_mission1");
    // Подтверждение после загрузки ведёт на уже открытую вторую миссию.
    tap(restored, INPUT_C);
    expect(restored.phase).toBe("briefing");
    expect(restored.snapshot().missionId).toBe("solo_mission2");
    const secondMission = tap(restored, INPUT_C);
    expect(secondMission.press.phase).toBe("level");
    expect(secondMission.release.phase).toBe("victory");
    tap(restored, INPUT_C); // finale
    expect(restored.phase).toBe("finale");
    const finaleSave = restored.saveState();
    expect(finaleSave.finale).toBe(true);
    expect(finaleSave.finaleHouseId).toBe("solo");
    expect(finaleSave.progress.houses.solo?.finaleReached).toBe(true);

    const fromFinale = new OpenLogicCampaign(model);
    fromFinale.loadState(finaleSave);
    expect(fromFinale.phase).toBe("finale");
    expect(fromFinale.isFinale).toBe(true);
    expect(fromFinale.hud().lines[1]).toBe("Missions: 2/2");
    const exit = tap(fromFinale, INPUT_C);
    expect(exit.press.phase).toBe("title");
    expect(fromFinale.progressView.houses.solo?.finaleReached).toBe(true);
  });

  it("сверяет finaleHouseId/last mission с сессией и не помечает finale при реплее ранней миссии", () => {
    const model = makeCampaignModel({
      houses: [
        { id: "alpha", label: "House Alpha", missions: 2 },
        { id: "beta", label: "House Beta", missions: 1 },
      ],
    });
    const campaign = new OpenLogicCampaign(model);
    tap(campaign, INPUT_START);
    tap(campaign, INPUT_C); // menu -> select
    tap(campaign, INPUT_C); // select -> briefing mission 1
    tap(campaign, INPUT_C); // briefing -> level -> (release) victory
    expect(campaign.phase).toBe("victory");
    tap(campaign, INPUT_C); // victory -> briefing mission 2
    expect(campaign.missionId).toBe("alpha_mission2");
    tap(campaign, INPUT_C); // briefing -> level -> victory
    expect(campaign.phase).toBe("victory");
    const toFinale = tap(campaign, INPUT_C);
    expect(toFinale.press.phase).toBe("finale");
    const finaleSave = campaign.saveState();
    expect(finaleSave.finale).toBe(true);
    expect(finaleSave.finaleHouseId).toBe("alpha");

    // finaleHouseId чужого дома (даже с finaleReached в прогрессе) не совпадает с сессией alpha.
    const progress = campaign.progressView;
    progress.houses.beta = {
      houseId: "beta",
      completedMissions: ["beta_mission1"],
      unlockedMissionIndex: 0,
      finaleReached: true,
    };
    const mismatchedHouse = { ...finaleSave, finaleHouseId: "beta", progress };
    expect(() => new OpenLogicCampaign(model).loadState(mismatchedHouse)).toThrow(
      /does not match session house/,
    );

    // Финальный сейв на не-последней миссии дома отклоняется.
    const tamperedSession = {
      ...finaleSave,
      session: {
        ...finaleSave.session,
        state: {
          ...finaleSave.session.state,
          missionId: "alpha_mission1",
          missionIndex: 0,
        },
      },
    };
    expect(() => new OpenLogicCampaign(model).loadState(tamperedSession)).toThrow(
      /requires the last mission/,
    );

    // Fallback HUD финала: optionIndex вне диапазона групп (сворачивается в alpha)
    // даёт currentSelection() === null, но label/total берутся из дома финала.
    const wrappedIndex = {
      ...finaleSave,
      session: {
        ...finaleSave.session,
        state: { ...finaleSave.session.state, optionIndex: 2 },
      },
    };
    const loadedWrapped = new OpenLogicCampaign(model);
    loadedWrapped.loadState(wrappedIndex);
    expect(loadedWrapped.phase).toBe("finale");
    expect(loadedWrapped.hud().lines).toEqual([
      "Campaign complete: House Alpha",
      "Missions: 2/2",
    ]);

    // Реплей ранней миссии уже завершённого дома не помечается finale в событии.
    const replay = new OpenLogicCampaign(model, { progress: campaign.progressView });
    tap(replay, INPUT_START);
    tap(replay, INPUT_C);
    tap(replay, INPUT_C);
    expect(replay.snapshot().missionId).toBe("alpha_mission1");
    expect(replay.phase).toBe("briefing");
    expect(replay.step(INPUT_C).phase).toBe("level");
    const replayVictory = replay.step(0);
    expect(replayVictory.phase).toBe("victory");
    expect(
      replayVictory.events.find((event) => event.type === "missionComplete"),
    ).toMatchObject({
      missionId: "alpha_mission1",
      finale: false,
    });
  });

  it("сохраняет фронт нажатия кампании в victory/finale, даже если сессия не шагала на отпускании", () => {
    const model = makeCampaignModel({
      houses: [{ id: "solo", label: "Solo", missions: 1 }],
    });
    const campaign = new OpenLogicCampaign(model);
    tap(campaign, INPUT_C); // menu
    tap(campaign, INPUT_C); // select
    tap(campaign, INPUT_C); // briefing
    expect(campaign.step(INPUT_C).phase).toBe("level");
    // Кнопка остаётся удержанной: симуляция уровня завершает миссию в victory,
    // поэтому session.previousInputMask остаётся INPUT_C.
    expect(campaign.step(INPUT_C).phase).toBe("victory");
    expect(campaign.step(0).phase).toBe("victory");
    const toFinale = tap(campaign, INPUT_C);
    expect(toFinale.press.phase).toBe("finale");
    const saved = campaign.saveState();
    // Кампания уже отпустила кнопку (previousInputMask = 0), хотя сессия — нет.
    expect(saved.session.previousInputMask).toBe(0);
    const restored = new OpenLogicCampaign(model);
    restored.loadState(saved);
    expect(restored.phase).toBe("finale");
    expect(restored.step(INPUT_C).phase).toBe("title");
  });

  it("валидирует save state кампании и отклоняет чужую игру/невалидный прогресс/залоченную миссию", () => {
    const model = makeLongModel();
    const campaign = new OpenLogicCampaign(model);
    enterMissionToLevel(campaign);
    campaign.step(0);
    const saved = campaign.saveState();

    expect(() => parseRemakeCampaignSaveState({ ...saved, schemaVersion: 2 })).toThrow(
      RemakeSaveStateValidationError,
    );
    expect(() => parseRemakeCampaignSaveState({ ...saved, extra: true })).toThrow(
      RemakeSaveStateValidationError,
    );
    expect(() => parseRemakeCampaignSaveStateJson("{broken")).toThrow(/JSON parse error/);
    expect(() =>
      validateCampaignProgress({ houses: { solo: { houseId: "solo", completedMissions: ["a", "a"], unlockedMissionIndex: 0, finaleReached: false } } }),
    ).toThrow(/duplicates/);
    expect(() =>
      validateCampaignProgress({ houses: { solo: { houseId: "other", completedMissions: [], unlockedMissionIndex: 0, finaleReached: false } } }),
    ).toThrow(/houseId/);

    const otherGame = new OpenLogicCampaign(makeCampaignModel({ game: "other-game" }));
    expect(() => otherGame.loadState(saved)).toThrow(/does not match/);

    const tamperedFinale = { ...saved, finale: true, finaleHouseId: "solo" };
    expect(() => parseRemakeCampaignSaveState(tamperedFinale)).toThrow(/has not reached finale/);
    expect(() =>
      parseRemakeCampaignSaveState({ ...saved, finale: true, finaleHouseId: null }),
    ).toThrow(/finale requires finaleHouseId/);
    expect(() =>
      parseRemakeCampaignSaveState({ ...saved, finale: false, finaleHouseId: "solo" }),
    ).toThrow(/must be null/);
    expect(() =>
      parseRemakeCampaignSaveState({ ...saved, finale: true, finaleHouseId: "ghost" }),
    ).toThrow(/not present/);

    // Обратная совместимость: document-парсер и validator миграций принимают оба вида.
    const legacy = {
      schemaVersion: 1,
      format: "remake-save-state",
      game: "legacy-game",
      phase: "title",
      frame: 0,
      timeMs: 0,
      phaseTimeMs: 0,
      missionTimeMs: 0,
      prevInputMask: 0,
      nextProjectileId: 1,
      totalEnemiesAtStart: 0,
      totalCollectiblesAtStart: 0,
      defeatReason: null,
      camera: { x: 0, y: 0 },
      playerId: null,
      variables: {},
      entities: [],
      projectiles: [],
    };
    expect(parseRemakeSaveStateDocument(legacy)).toEqual(legacy);
    expect(() => validateContractDocument("remake-save-state", legacy)).not.toThrow();
    expect(() => validateContractDocument("remake-save-state", saved)).not.toThrow();

    const tamperedMission = {
      ...saved,
      session: {
        ...saved.session,
        state: { ...saved.session.state, missionId: "nope" },
      },
    };
    expect(() => new OpenLogicCampaign(model).loadState(tamperedMission)).toThrow(
      /not present|does not match/,
    );

    const tamperedLocked = {
      ...saved,
      session: {
        ...saved.session,
        state: {
          ...saved.session.state,
          missionId: "solo_mission2",
          missionIndex: 1,
        },
      },
    };
    expect(() => new OpenLogicCampaign(model).loadState(tamperedLocked)).toThrow(/locked|does not match/);

    // Неатомарная загрузка (P2 security): сейв, прошедший схему, но отклонённый
    // importSessionState, не меняет прогресс/состояние кампании.
    const target = new OpenLogicCampaign(model);
    enterMissionToLevel(target);
    target.step(0);
    const before = target.snapshot();
    const badRenderableSave = {
      ...saved,
      progress: {
        houses: {
          solo: {
            houseId: "solo",
            completedMissions: ["solo_mission1"],
            unlockedMissionIndex: 1,
            finaleReached: false,
          },
        },
      },
      session: {
        ...saved.session,
        state: {
          ...saved.session.state,
          entities: saved.session.state.entities.map((entity) => ({
            ...entity,
            type: "unknown_type",
          })),
        },
      },
    };
    expect(() => target.loadState(badRenderableSave)).toThrow(/unknown type/);
    expect(target.snapshot()).toEqual(before);
    expect(target.progressView.houses.solo?.completedMissions).toEqual([]);
    expect(target.progressView.houses.solo?.unlockedMissionIndex).toBe(0);

    // Верхние границы сейва/времени миссии (P2 security).
    expect(() =>
      parseRemakeCampaignSaveState({ ...saved, frame: 1_000_000_001 }),
    ).toThrow(RemakeSaveStateValidationError);
    expect(() =>
      parseRemakeCampaignSaveState({ ...saved, timeMs: 1_000_000_000_001 }),
    ).toThrow(RemakeSaveStateValidationError);
    const oversizedState = { ...saved.session.state, missionTimeMs: 1_000_000_000_001 };
    expect(() =>
      parseRemakeCampaignSaveState({
        ...saved,
        session: { ...saved.session, state: oversizedState },
      }),
    ).toThrow(RemakeSaveStateValidationError);

    // Финал допустим только поверх фазы victory сессии.
    expect(() =>
      parseRemakeCampaignSaveState({
        ...saved,
        finale: true,
        finaleHouseId: "solo",
        progress: {
          houses: {
            solo: {
              houseId: "solo",
              completedMissions: ["solo_mission1"],
              unlockedMissionIndex: 0,
              finaleReached: true,
            },
          },
        },
      }),
    ).toThrow(/requires session phase 'victory'/);

    // Граничные значения не ломают последующий saveState (клампы на инкременте).
    const boundarySave = {
      ...saved,
      frame: 1_000_000_000,
      timeMs: 1_000_000_000_000,
      session: {
        ...saved.session,
        levelFrame: 1_000_000_000,
        state: {
          ...saved.session.state,
          phase: "level" as const,
          missionTimeMs: 1_000_000_000_000,
        },
      },
    };
    const boundary = new OpenLogicCampaign(model);
    boundary.loadState(boundarySave);
    boundary.step(0);
    const boundarySaved = boundary.saveState();
    expect(boundarySaved.frame).toBe(1_000_000_000);
    expect(boundarySaved.timeMs).toBe(1_000_000_000_000);
    expect(boundarySaved.session.levelFrame).toBe(1_000_000_000);
    expect(boundarySaved.session.state.missionTimeMs).toBe(1_000_000_000_000);

    // Лимиты/ключи контракта: >64 домов, __proto__ и >128 накопителей отклоняются.
    const houses: Record<string, unknown> = {};
    for (let i = 0; i < 65; i++) {
      houses[`house_${i}`] = {
        houseId: `house_${i}`,
        completedMissions: [],
        unlockedMissionIndex: 0,
        finaleReached: false,
      };
    }
    expect(() => validateCampaignProgress({ houses })).toThrow(/more than 64 houses/);
    const protoProgress = JSON.parse(
      '{"houses":{"__proto__":{"houseId":"__proto__","completedMissions":[],"unlockedMissionIndex":0,"finaleReached":false}}}',
    );
    expect(() => validateCampaignProgress(protoProgress)).toThrow();
    const accumulators: Record<string, number> = {};
    for (let i = 0; i < 129; i++) accumulators[`resource_${i}`] = 1;
    expect(() =>
      parseRemakeCampaignSaveState({
        ...saved,
        session: { ...saved.session, incomeAccumulators: accumulators },
      }),
    ).toThrow(/more than 128/);
  });

  it("normalizeCampaignProgress чинит неизвестные/дублирующиеся данные и держит инварианты", () => {
    const model = makeCampaignModel();
    expect(() =>
      normalizeCampaignProgress(model, {
        houses: {
          alpha: {
            houseId: "alpha",
            completedMissions: ["alpha_mission1", "alpha_mission1"],
            unlockedMissionIndex: 0,
            finaleReached: false,
          },
        },
      }),
    ).toThrow(/duplicates/);
    const normalized = normalizeCampaignProgress(model, {
      houses: {
        alpha: {
          houseId: "alpha",
          completedMissions: ["alpha_mission1", "ghost_mission"],
          unlockedMissionIndex: 0,
          finaleReached: false,
        },
        beta: { houseId: "beta", completedMissions: [], unlockedMissionIndex: 50, finaleReached: false },
        unknown: { houseId: "unknown", completedMissions: [], unlockedMissionIndex: 0, finaleReached: false },
      },
    });
    expect(Object.keys(normalized.houses).sort()).toEqual(["alpha", "beta"]);
    expect(normalized.houses.alpha?.completedMissions).toEqual(["alpha_mission1"]);
    expect(normalized.houses.alpha?.unlockedMissionIndex).toBe(1);
    expect(normalized.houses.beta?.unlockedMissionIndex).toBe(1);
    const list = listCampaignMissions(model, normalized);
    expect(list.find((mission) => mission.missionId === "alpha_mission1")?.completed).toBe(true);
    expect(list.find((mission) => mission.missionId === "alpha_mission2")?.unlocked).toBe(true);
    expect(list.find((mission) => mission.missionId === "alpha_mission3")?.unlocked).toBe(false);
  });
});

describe("Этап 18.1: кампания в браузерном main.ts (headless-обвязка)", () => {
  it("бандл с game-model проходит кампанию через demo до финала, save state — open-logic", async () => {
    const fixture = buildSyntheticRemakeFixture();
    const model = makeCampaignModel({
      game: "dune",
      houses: [{ id: "alpha", label: "House Alpha", missions: 2 }],
    });
    const gameModelPath = "assets/game-model/game_model.json";
    const bytes = Buffer.from(JSON.stringify(model), "utf8");
    const pack = parseRemakePack({
      ...fixture.pack,
      gameModel: gameModelPath,
      assets: [
        ...fixture.pack.assets,
        {
          path: gameModelPath,
          kind: "game-model",
          mediaType: "application/json",
          bytes: bytes.length,
          sha256: createHash("sha256").update(bytes).digest("hex"),
        },
      ],
    });
    const assets = {
      ...fixture.assetDataUrls,
      [gameModelPath]: `data:application/json;base64,${bytes.toString("base64")}`,
    };
    const headless = await startHeadlessRemake({
      bundle: { pack, assets },
      search: "?demo=1",
      maxBootTurns: 1200,
    });
    try {
      expect(headless.getError()).toBe("");
      let campaignState: Record<string, any> | null = null;
      for (let i = 0; i < 800; i++) {
        headless.tick();
        const state = headless.debug().getCampaignState?.();
        if (state && state.phase === "finale") {
          campaignState = JSON.parse(JSON.stringify(state)) as Record<string, any>;
          break;
        }
      }
      expect(campaignState?.phase).toBe("finale");
      expect(campaignState?.finaleHouseId).toBe("alpha");
      expect(campaignState?.progress.houses.alpha.completedMissions).toEqual([
        "alpha_mission1",
        "alpha_mission2",
      ]);
      expect(campaignState?.progress.houses.alpha.finaleReached).toBe(true);
      const saved = JSON.parse(
        JSON.stringify(headless.debug().saveState?.()),
      ) as Record<string, any>;
      expect(saved.format).toBe("remake-save-state");
      expect(saved.engine).toBe("open-logic");
      expect(saved.finale).toBe(true);
      expect(saved.finaleHouseId).toBe("alpha");
      // Контракт loadState: false + getLastLoadError при ошибке, true при успехе (TD-50).
      expect(headless.debug().loadState?.({ ...saved, game: "other-game" })).toBe(false);
      expect(headless.debug().getLastLoadError?.()).toMatch(/does not match/);
      expect(headless.debug().loadState?.(saved)).toBe(true);
      expect(headless.debug().getLastLoadError?.()).toBeNull();
      expect(headless.getStatus()).toContain("Phase: finale");
      expect(headless.warnings.join("\n")).toMatch(/WebAudio недоступен/);
      // Совместимый снимок/фаза и отладочные аксессоры кампании.
      expect(headless.getSnapshot().phase).toBe("victory");
      expect(headless.debug().getPhase()).toBe("victory");
      const progress = headless.debug().getCampaignProgress?.() as
        | { houses?: Record<string, { finaleReached?: boolean }> }
        | undefined;
      expect(progress?.houses?.alpha?.finaleReached).toBe(true);
      const missions = headless.debug().getCampaignMissions?.() as
        | Array<{ missionId?: string; completed?: boolean }>
        | undefined;
      expect(missions?.map((mission) => mission.missionId)).toEqual([
        "alpha_mission1",
        "alpha_mission2",
      ]);
      expect(missions?.every((mission) => mission.completed === true)).toBe(true);
      const openLogicState = headless.debug().getOpenLogicState?.() as
        | { missionId?: string }
        | undefined;
      expect(openLogicState?.missionId).toBe("alpha_mission2");
      // Холст отрисован: есть непустые пиксели (не пустой PNG).
      const png = PNG.sync.read(headless.screenshotPng());
      let nonBlack = 0;
      for (let offset = 0; offset < png.data.length; offset += 4) {
        if (png.data[offset] || png.data[offset + 1] || png.data[offset + 2]) nonBlack++;
      }
      expect(nonBlack).toBeGreaterThan(1000);
    } finally {
      headless.dispose();
    }
  }, 90000);
});

describe("Этап 18.1: сериализация OpenLogicSession и доступность миссий", () => {
  function makeSessionModel(): GameModel {
    return makeCampaignModel({
      houses: [{ id: "solo", label: "Solo", missions: 1 }],
      immediateVictory: false,
      missionPatches: {
        solo_mission1: {
          placements: [
            { id: "yard", type: "yard", cell: { x: 2, y: 2 } },
            { id: "hero", type: "hero", cell: { x: 1, y: 1 } },
            { id: "foe", type: "foe", cell: { x: 5, y: 1 } },
          ],
          scripts: [
            {
              id: "pulse",
              trigger: { kind: "time", atMs: 500 },
              repeat: { everyMs: 500, maxRuns: 10 },
              actions: [{ kind: "setVariable", name: "pulses", op: "add", value: 1 }],
            },
          ],
        },
      },
    });
  }

  it("exportSessionState/importSessionState детерминированно продолжают симуляцию (производство, скрипты, бой)", () => {
    const model = makeSessionModel();
    const original = new OpenLogicSession(model, {
      initialState: { phase: "level", resources: { credits: 20 } },
    });
    const started = original.startProduction("yard", "hero");
    expect(started).not.toBeNull();
    for (let i = 0; i < 40; i++) original.step(0);
    const saved = original.exportSessionState();
    expect(saved.rules).toBe("auto");
    expect(saved.nextProductionSeq).toBeGreaterThanOrEqual(2);
    expect(saved.state.variables.pulses).toBeGreaterThanOrEqual(1);

    const restored = new OpenLogicSession(model, { initialState: { phase: "level" } });
    restored.importSessionState(saved);
    expect(restored.snapshot()).toEqual(original.snapshot());
    for (let i = 0; i < 120; i++) {
      original.step(0);
      restored.step(0);
      expect(restored.snapshot()).toEqual(original.snapshot());
    }
    expect(restored.exportSessionState()).toEqual(original.exportSessionState());
  });

  it("счётчики id закольцовываются на границе схемы снимка (P2 security)", () => {
    const model = makeSessionModel();
    const session = new OpenLogicSession(model, {
      initialState: { phase: "level", resources: { credits: 20 } },
    });
    const saved = session.exportSessionState();
    const atLimit = {
      ...saved,
      nextProductionSeq: 1_000_000_000,
      nextBuiltSeq: 1_000_000_000,
      nextSpawnSeq: 1_000_000_000,
    };
    session.importSessionState(atLimit);
    const entry = session.startProduction("yard", "hero");
    expect(entry?.id).toBe("prod_1000000000");
    // Завершение производства использует nextBuiltSeq=1e9 и закольцовывает счётчик.
    for (let i = 0; i < 70; i++) session.step(0);
    const exported = session.exportSessionState();
    expect(exported.nextProductionSeq).toBe(1);
    expect(exported.nextBuiltSeq).toBe(1);
    expect(exported.nextSpawnSeq).toBe(1_000_000_000);
    expect(exported.state.entities.some((entity) => entity.id === "hero_built_1000000000")).toBe(
      true,
    );
  });

  it("importSessionState отклоняет несовпадающие правила/миссию/типы и невалидную схему", () => {
    const model = makeSessionModel();
    const original = new OpenLogicSession(model, { initialState: { phase: "level" } });
    const saved = original.exportSessionState();

    const manual = new OpenLogicSession(model, { rules: "manual", initialState: { phase: "level" } });
    expect(() => manual.importSessionState(saved)).toThrow(/rules/);
    expect(() => original.importSessionState({ ...saved, previousInputMask: 999 })).toThrow(
      OpenLogicValidationError,
    );
    expect(() =>
      original.importSessionState({
        ...saved,
        state: { ...saved.state, missionId: "ghost_mission" },
      }),
    ).toThrow(/not present/);
    const multiModel = makeCampaignModel();
    const multiSession = new OpenLogicSession(multiModel);
    const multiSaved = multiSession.exportSessionState();
    expect(() =>
      new OpenLogicSession(multiModel).importSessionState({
        ...multiSaved,
        state: { ...multiSaved.state, missionId: "alpha_mission2" },
      }),
    ).toThrow(/does not match/);
    const badEntityState = {
      ...saved,
      state: {
        ...saved.state,
        entities: saved.state.entities.map((entity) => ({ ...entity, type: "ghost_type" })),
      },
    };
    expect(() => original.importSessionState(badEntityState)).toThrow(/unknown type/);
    expect(() =>
      original.importSessionState({ ...saved, incomeAccumulators: { ghost_resource: 1 } }),
    ).toThrow(/unknown resource/);
  });

  it("isMissionAvailable ограждает выбор закрытых миссий, сохраняя остальные переходы", () => {
    const model = makeCampaignModel();
    const session = new OpenLogicSession(model, {
      isMissionAvailable: (selection) => selection.missionId !== "alpha_mission2",
    });
    session.step(INPUT_C); // menu
    session.step(0);
    session.step(INPUT_C); // select
    session.step(0);
    // down → alpha_mission2 запрещена, доступные [mission1, mission3] → переходим на mission3.
    session.step(0x02);
    expect(session.missionId).toBe("alpha_mission3");
    session.step(0);
    // down ещё раз → цикл по доступным → возвращаемся на mission1.
    session.step(0x02);
    expect(session.missionId).toBe("alpha_mission1");
    session.step(0);
    // previousInputMask в опциях: удержание кнопки не срабатывает на новом экране.
    const held = new OpenLogicSession(model, { previousInputMask: INPUT_C, initialState: { phase: "title" } });
    held.step(INPUT_C);
    expect(held.phase).toBe("title");
  });
});
