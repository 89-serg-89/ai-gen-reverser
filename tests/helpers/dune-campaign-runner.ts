// Этап 20.3: детерминированный локальный прогон кампании Dune на реальной
// извлечённой game-model (три дома × 9 миссий → финал) через OpenLogicCampaign.
// Автоигрок не читает скрытых данных: использует только модель, состояние и
// публичные приказы кампании (issueOrder/startProduction/step).

import type { GameModel, GameModelCondition } from "@ai-gen-reverser/contracts/game-model.js";
import { OpenLogicCampaign } from "@ai-gen-reverser/runtime/remake/campaign.js";
import { listOpenMissionGroups } from "@ai-gen-reverser/runtime/remake/open-logic.js";
import { INPUT_C, INPUT_RIGHT } from "@ai-gen-reverser/runtime/remake/input.js";

// Эвристики локального автоигрока под Dune: тип зданий, не считаемых условием
// «нет построек» (совпадает с Dune-конфигом `victoryIgnoredBuildings`), интервал
// приказов/производства (30 кадров), радиус обороны базы (16 клеток), лимиты армии
// (10 в квотных миссиях, 20 в боевых) и производимый тип юнита (`launcher`).
const IGNORED_BUILDING_TYPES = new Set([
  "concrete",
  "concrete4",
  "wall",
  "turret",
  "r-turret",
]);
const COMMAND_INTERVAL = 30;
const DEFENSE_RADIUS_CELLS = 16;
const DEFAULT_MAX_FRAMES_PER_MISSION = 100_000;
const AUTOPLAYER_UNIT_TYPE = "launcher";
const QUOTA_MAX_UNITS = 10;
const COMBAT_MAX_UNITS = 20;

export interface DuneCampaignMissionResult {
  missionId: string;
  frames: number;
}

export interface DuneCampaignHouseResult {
  houseId: string;
  missions: DuneCampaignMissionResult[];
  finaleReached: boolean;
  finaleHouseId: string | null;
}

export interface DuneCampaignRunOptions {
  maxFramesPerMission?: number;
}

function tap(campaign: OpenLogicCampaign, mask: number): void {
  campaign.step(mask);
  campaign.step(0);
}

function conditionMentionsResourceAtLeast(condition: GameModelCondition): boolean {
  if (condition.kind === "resourceAtLeast") return true;
  if (condition.kind === "allOf" || condition.kind === "anyOf") {
    return condition.conditions.some(conditionMentionsResourceAtLeast);
  }
  return false;
}

function mapCellSize(model: GameModel, missionId: string): { width: number; height: number } {
  const mission = model.missions[missionId];
  const map = mission ? model.maps[mission.mapId] : undefined;
  return {
    width: map?.cellWidth ?? 8,
    height: map?.cellHeight ?? 8,
  };
}

function playMission(
  model: GameModel,
  campaign: OpenLogicCampaign,
  missionId: string,
  maxFrames: number,
): number {
  const mission = model.missions[missionId];
  if (!mission) throw new Error(`unknown mission '${missionId}'`);
  const quotaMode = mission.objectives.some((objective) =>
    conditionMentionsResourceAtLeast(objective.condition),
  );
  const cell = mapCellSize(model, missionId);
  const refineryCost = model.buildings.refinery?.cost?.credits ?? 400;
  const unitType = AUTOPLAYER_UNIT_TYPE;
  const unitCost = model.units[unitType]?.cost?.credits ?? 450;
  const maxUnits = quotaMode ? QUOTA_MAX_UNITS : COMBAT_MAX_UNITS;
  let frame = 0;
  let lastCommandFrame = -COMMAND_INTERVAL;
  let lastProductionFrame = -COMMAND_INTERVAL;
  while (campaign.phase === "level" && frame < maxFrames) {
    if (frame - lastCommandFrame >= COMMAND_INTERVAL) {
      lastCommandFrame = frame;
      const state = campaign.stateView();
      const snapshot = campaign.snapshot();
      const entities = snapshot.entities;
      const playerBuildings = entities.filter(
        (entity) => entity.alive && entity.faction === "player" && entity.kind === "building",
      );
      const playerUnits = entities.filter(
        (entity) =>
          entity.alive &&
          entity.faction === "player" &&
          entity.kind === "unit" &&
          (model.units[entity.type]?.stats?.damage ?? 0) > 0,
      );
      const enemyBuildings = entities.filter(
        (entity) =>
          entity.alive &&
          entity.faction === "enemy" &&
          entity.kind === "building" &&
          !IGNORED_BUILDING_TYPES.has(entity.type),
      );
      const enemyUnits = entities.filter(
        (entity) => entity.alive && entity.faction === "enemy" && entity.kind === "unit",
      );

      if (frame - lastProductionFrame >= COMMAND_INTERVAL) {
        lastProductionFrame = frame;
        const producer = playerBuildings[0];
        if (producer) {
          const production = state.production;
          const hasRefinery = playerBuildings.some((entity) => entity.type === "refinery");
          const pendingRefinery = production.some((entry) => entry.type === "refinery");
          let creditsLeft = state.resources.credits ?? 0;
          let queueLength = production.length;
          let pendingUnits = production.filter((entry) => entry.kind === "unit").length;
          const hasRefineryProducer = model.buildings.refinery !== undefined;
          if (
            hasRefineryProducer &&
            !hasRefinery &&
            !pendingRefinery &&
            creditsLeft >= refineryCost &&
            queueLength < 8
          ) {
            if (campaign.startProduction(producer.id, "refinery")) {
              creditsLeft -= refineryCost;
              queueLength += 1;
            }
          }
          while (
            playerUnits.length + pendingUnits < maxUnits &&
            creditsLeft >= unitCost &&
            queueLength < 8
          ) {
            if (!campaign.startProduction(producer.id, unitType)) break;
            creditsLeft -= unitCost;
            queueLength += 1;
            pendingUnits += 1;
          }
        }
      }

      const anchor = playerBuildings[0] ?? playerUnits[0];
      let targets: typeof enemyUnits = [];
      if (enemyUnits.length > 0) {
        if (quotaMode) {
          targets = enemyUnits;
        } else if (anchor) {
          const range = DEFENSE_RADIUS_CELLS * cell.width;
          targets = enemyUnits.filter(
            (target) => Math.hypot(target.x - anchor.x, target.y - anchor.y) <= range,
          );
        }
      } else if (!quotaMode) {
        targets = enemyBuildings;
      }
      if (targets.length > 0 && anchor) {
        let focus = targets[0]!;
        let bestScore = Number.NEGATIVE_INFINITY;
        let bestDistance = Number.POSITIVE_INFINITY;
        for (const target of targets) {
          const definition = model.units[target.type];
          const score =
            ((definition?.stats?.damage ?? 0) * 1000) /
            Math.max(1, definition?.stats?.reloadTicks ?? 60);
          const distance = (target.x - anchor.x) ** 2 + (target.y - anchor.y) ** 2;
          if (
            score > bestScore + 1e-9 ||
            (Math.abs(score - bestScore) <= 1e-9 && distance < bestDistance)
          ) {
            bestScore = score;
            bestDistance = distance;
            focus = target;
          }
        }
        for (const unit of playerUnits) {
          const current = state.entities?.find((entity) => entity.id === unit.id)?.order;
          if (current && current.kind === "attack" && current.targetId === focus.id) continue;
          campaign.issueOrder(unit.id, { kind: "attack", targetId: focus.id });
        }
      }
    }
    const step = campaign.step(0);
    frame += 1;
    if (step.phase === "victory" || step.phase === "defeat") break;
  }
  const state = campaign.stateView();
  if (campaign.phase === "victory") return frame;
  throw new Error(
    `Dune campaign autoplayer failed on '${missionId}': phase=${campaign.phase} frame=${frame} credits=${state.resources.credits ?? 0}`,
  );
}

/** Прогоняет кампанию одного дома (title → menu → select → 9 миссий → finale). */
export function runDuneHouseCampaign(
  model: GameModel,
  houseId: string,
  options: DuneCampaignRunOptions = {},
): DuneCampaignHouseResult {
  const groups = listOpenMissionGroups(model);
  const houseIndex = groups.findIndex((group) => group.id === houseId);
  if (houseIndex < 0) throw new Error(`unknown house '${houseId}'`);
  const maxFrames = options.maxFramesPerMission ?? DEFAULT_MAX_FRAMES_PER_MISSION;
  const campaign = new OpenLogicCampaign(model);
  tap(campaign, INPUT_C); // title -> menu
  tap(campaign, INPUT_C); // menu -> select
  for (let index = 0; index < houseIndex; index++) tap(campaign, INPUT_RIGHT);
  const selected = campaign.snapshot();
  if (selected.optionIndex !== houseIndex || selected.houseId !== houseId) {
    throw new Error(
      `failed to select house '${houseId}': optionIndex=${selected.optionIndex} houseId=${selected.houseId ?? "null"}`,
    );
  }
  tap(campaign, INPUT_C); // select -> briefing
  campaign.step(INPUT_C); // briefing -> level
  campaign.step(0);
  const missions: DuneCampaignMissionResult[] = [];
  const totalMissions = groups[houseIndex]?.missions.length ?? 0;
  if (totalMissions === 0) throw new Error(`house '${houseId}' has no missions`);
  while (missions.length < totalMissions) {
    const missionId = campaign.missionId;
    if (!missionId || !missionId.startsWith(`${houseId}_mission`)) {
      throw new Error(`unexpected mission '${missionId ?? "null"}' in house '${houseId}'`);
    }
    const frames = playMission(model, campaign, missionId, maxFrames);
    missions.push({ missionId, frames });
    tap(campaign, INPUT_C); // victory -> next briefing / finale
    if (campaign.phase === "finale") {
      return {
        houseId,
        missions,
        finaleReached: campaign.finaleHouse === houseId,
        finaleHouseId: campaign.finaleHouse,
      };
    }
    if (campaign.phase !== "briefing") {
      throw new Error(`unexpected phase '${campaign.phase}' after mission '${missionId}'`);
    }
    tap(campaign, INPUT_C); // briefing -> level
    const nextPhase: string = campaign.phase;
    if (nextPhase !== "level") {
      throw new Error(`failed to enter next mission after '${missionId}': phase=${nextPhase}`);
    }
  }
  throw new Error(`house '${houseId}' exhausted missions without reaching finale`);
}
