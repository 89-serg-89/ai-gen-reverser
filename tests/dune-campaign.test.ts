// Этап 20.3: реальные данные кампании Dune 27 миссий (размещения, спавны,
// стартовые кредиты, условия победы/поражения) и локальный прогон всех миссий
// трёх домов до финала на извлечённой модели.

import * as fs from "fs";
import * as path from "path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  evaluateGameModelMission,
  parseGameModelJson,
  type GameModel,
  type GameModelEntitySnapshot,
} from "@ai-gen-reverser/contracts/game-model.js";
import { extractGameModel } from "@ai-gen-reverser/extractor/core/game-model-extract.js";
import { DUNE_PATH, REPO_WORKSPACE, makeTmpWorkspace } from "./helpers/fixture-rom.js";
import { runDuneHouseCampaign } from "./helpers/dune-campaign-runner.js";

function missionEntitySnapshots(model: GameModel, missionId: string): GameModelEntitySnapshot[] {
  const mission = model.missions[missionId]!;
  return mission.placements.map((placement) => {
    const unit = model.units[placement.type];
    return {
      ...(placement.id !== undefined ? { id: placement.id } : {}),
      type: placement.type,
      kind: unit ? "unit" : "building",
      faction: placement.faction ?? unit?.faction ?? model.buildings[placement.type]!.faction,
      alive: true,
      built: false,
    };
  });
}

describe.skipIf(!fs.existsSync(DUNE_PATH))("Dune: реальные данные кампании и прогон 27 миссий (20.3)", () => {
  let workspace: ReturnType<typeof makeTmpWorkspace> | null = null;
  let model: GameModel;
  let reportWarnings: string[];
  let reportKinds: Record<string, number>;
  let reportMissions: Array<{
    id: string;
    placements?: number;
    spawns?: number;
    startingCredits?: number;
    quotaAmount?: number;
    winFlags?: number;
    loseFlags?: number;
    objectiveConditionKind: string;
  }>;

  beforeAll(() => {
    workspace = makeTmpWorkspace();
    const rom = fs.readFileSync(DUNE_PATH);
    const config = JSON.parse(
      fs.readFileSync(path.join(REPO_WORKSPACE, "games-configs", "dune.json"), "utf-8"),
    ) as { remake: { gameModel: unknown } };
    const outputDir = path.join(workspace.root, "extracted", "dune", "game-model");
    const result = extractGameModel(rom, {
      game: "dune",
      config: config.remake.gameModel,
      outputDir,
    });
    model = parseGameModelJson(fs.readFileSync(result.modelPath, "utf-8"));
    reportWarnings = result.report.warnings;
    reportMissions = result.report.missions;
    reportKinds = {};
    for (const mission of reportMissions) {
      reportKinds[mission.objectiveConditionKind] =
        (reportKinds[mission.objectiveConditionKind] ?? 0) + 1;
    }
  }, 180_000);

  afterAll(() => {
    workspace?.cleanup();
    workspace = null;
  });

  it("извлекает размещения, спавны, кредиты и условия победы/поражения для всех 27 миссий", () => {
    expect(reportWarnings).toEqual([]);
    expect(Object.keys(model.missions)).toHaveLength(27);
    expect(reportMissions).toHaveLength(27);
    expect(reportKinds).toEqual({
      resourceAtLeast: 3,
      resourceOrStructures: 3,
      structuresDestroyed: 21,
    });
    for (const mission of reportMissions) {
      expect(mission.placements, mission.id).toBeGreaterThan(0);
      expect(mission.startingCredits, mission.id).toBeGreaterThan(0);
      expect(mission.winFlags, mission.id).toBeGreaterThan(0);
      expect(mission.loseFlags, mission.id).toBeGreaterThan(0);
      expect(mission.spawns, mission.id).toBeGreaterThanOrEqual(0);
    }

    const m1 = model.missions.atreides_mission1!;
    expect(m1.resources).toEqual({ credits: 990 });
    expect(m1.placements).toHaveLength(19);
    expect(m1.spawns).toHaveLength(0);
    expect(m1.objectives[0]!.condition).toEqual({
      kind: "resourceAtLeast",
      resource: "credits",
      amount: 1000,
    });
    expect(m1.placements.find((placement) => placement.id === "structure_19")).toMatchObject({
      type: "const_yard",
      faction: "player",
      cell: { x: 8, y: 19 },
    });
    expect(m1.placements.find((placement) => placement.id === "unit_1")).toMatchObject({
      type: "soldier",
      faction: "enemy",
      cell: { x: 1, y: 1 },
    });
    expect(m1.placements.find((placement) => placement.id === "unit_9")).toMatchObject({
      type: "soldier",
      faction: "player",
    });

    const m2 = model.missions.atreides_mission2!;
    expect(m2.resources).toEqual({ credits: 1200 });
    expect(m2.placements).toHaveLength(24);
    expect(reportMissions.find((mission) => mission.id === "atreides_mission2")).toMatchObject({
      objectiveConditionKind: "resourceOrStructures",
      quotaAmount: 2700,
    });

    const m3 = model.missions.atreides_mission3!;
    expect(m3.placements).toHaveLength(29);
    expect(m3.placements.some((placement) => placement.faction === "neutral" && placement.type === "sandworm")).toBe(
      true,
    );
    expect(reportMissions.find((mission) => mission.id === "atreides_mission3")).toMatchObject({
      objectiveConditionKind: "structuresDestroyed",
    });

    const m4 = model.missions.atreides_mission4!;
    expect(m4.resources).toEqual({ credits: 1500 });
    expect(m4.placements).toHaveLength(87);
    expect(m4.spawns).toHaveLength(3);
    expect(m4.spawns[0]).toMatchObject({
      trigger: { kind: "time", atMs: 6000 },
      repeat: { everyMs: 6000, maxWaves: 1 },
      units: [{ unitType: "troopers", faction: "enemy", count: 1 }],
    });

    const m9 = model.missions.atreides_mission9!;
    expect(m9.resources).toEqual({ credits: 2500 });
    expect(m9.placements).toHaveLength(203);
    expect(m9.spawns).toHaveLength(11);

    expect(model.resources.credits?.initial).toBe(1000);
    expect(model.buildings.refinery).toMatchObject({
      buildTimeMs: 4000,
      incomePerSecond: { credits: 300 },
    });
  });

  it("условия победы/поражения вычисляются по реальным флагам сценария", () => {
    const mission1Entities = missionEntitySnapshots(model, "atreides_mission1");
    expect(
      evaluateGameModelMission(model, "atreides_mission1", {
        resources: { credits: 990 },
        entities: mission1Entities,
      }).status,
    ).toBe("pending");
    expect(
      evaluateGameModelMission(model, "atreides_mission1", {
        resources: { credits: 1000 },
        entities: mission1Entities,
      }).status,
    ).toBe("victory");
    expect(
      evaluateGameModelMission(model, "atreides_mission1", {
        resources: { credits: 990 },
        entities: mission1Entities.map((entity) =>
          entity.kind === "building" && entity.faction === "player"
            ? { ...entity, alive: false }
            : entity,
        ),
      }).status,
    ).toBe("defeat");

    const mission3Entities = missionEntitySnapshots(model, "atreides_mission3");
    expect(
      evaluateGameModelMission(model, "atreides_mission3", {
        resources: { credits: 0 },
        entities: mission3Entities,
      }).status,
    ).toBe("pending");
    expect(
      evaluateGameModelMission(model, "atreides_mission3", {
        resources: { credits: 0 },
        entities: mission3Entities.map((entity) =>
          entity.faction === "enemy" && entity.kind === "building"
            ? { ...entity, alive: false }
            : entity,
        ),
      }).status,
    ).toBe("victory");
  });

  it("проходит все 27 миссий трёх домов до финала детерминированным автоигроком", () => {
    const houseIds = ["atreides", "ordos", "harkonnen"];
    let totalFrames = 0;
    for (const houseId of houseIds) {
      const result = runDuneHouseCampaign(model, houseId);
      expect(result.missions.map((mission) => mission.missionId)).toEqual(
        Array.from({ length: 9 }, (_, index) => `${houseId}_mission${index + 1}`),
      );
      expect(result.finaleReached).toBe(true);
      expect(result.finaleHouseId).toBe(houseId);
      for (const mission of result.missions) {
        expect(mission.frames).toBeGreaterThan(0);
        expect(mission.frames).toBeLessThan(100_000);
        totalFrames += mission.frames;
      }
    }
    expect(totalFrames).toBeGreaterThan(0);
    expect(totalFrames).toBeLessThan(300_000);
  }, 180_000);
});
