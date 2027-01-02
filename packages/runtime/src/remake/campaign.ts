// Этап 18.1: кампания на открытой логике — все миссии game-model по домам,
// прогресс (открытие следующих миссий, финал дома), сохранение/загрузка через
// `remake-save-state` v1 (engine: "open-logic"). Модуль браузерно-безопасен и
// детерминирован: состояние зависит только от модели, маски ввода и прогресса.

import type { GameModel } from "@ai-gen-reverser/contracts/game-model.js";
import type {
  OpenLogicHud,
  OpenLogicInitialState,
  OpenLogicOrder,
  OpenLogicPhase,
  OpenLogicProductionEntry,
  OpenLogicState,
} from "@ai-gen-reverser/contracts/open-logic.js";
import {
  parseRemakeCampaignSaveState,
  REMAKE_SAVE_STATE_ENGINE_OPEN_LOGIC,
  REMAKE_SAVE_STATE_FORMAT,
  REMAKE_SAVE_STATE_MAX_FRAME,
  REMAKE_SAVE_STATE_MAX_TIME_MS,
  REMAKE_SAVE_STATE_SCHEMA_VERSION,
  validateCampaignProgress,
  validateRemakeCampaignSaveState,
  type CampaignHouseProgress,
  type CampaignProgress,
  type RemakeCampaignSaveState,
} from "@ai-gen-reverser/contracts/remake-save-state.js";
import { INPUT_A, INPUT_B, INPUT_C, INPUT_START } from "./input.js";
import { listOpenMissionGroups, OpenLogicSession } from "./open-logic.js";
import { OPEN_LOGIC_FRAME_MS, type OpenLogicEntity } from "./open-logic-sim.js";
import type { GamePhase, GameRuntimeSnapshot } from "./game-runtime.js";

const CONFIRM_BITS = INPUT_A | INPUT_START | INPUT_C;

export type CampaignPhase = OpenLogicPhase | "finale";
export type CampaignSfxCue = "select" | "move" | "confirm" | "cancel" | "victory" | "defeat";

export type CampaignEvent =
  | { type: "phase"; phase: CampaignPhase; previous: CampaignPhase | "boot" }
  | { type: "sfx"; cue: CampaignSfxCue }
  | {
      type: "missionComplete";
      missionId: string;
      houseId: string;
      unlockedMissionId: string | null;
      finale: boolean;
    }
  | { type: "missionFailed"; missionId: string; houseId: string }
  | { type: "finale"; houseId: string };

export interface OpenLogicCampaignOptions {
  model: GameModel;
  viewport?: { width: number; height: number };
  rules?: "auto" | "manual";
  /** Восстановленный прогресс (из save state или прошлой сессии). */
  progress?: CampaignProgress;
  /** Начальное состояние сессии (для тестов/сценарного старта). */
  initialState?: OpenLogicInitialState;
}

export interface OpenLogicCampaignStepResult {
  phase: CampaignPhase;
  previousPhase: CampaignPhase;
  frame: number;
  timeMs: number;
  missionTimeMs: number;
  events: CampaignEvent[];
  outcome?: "victory" | "defeat";
  finale: boolean;
}

export interface CampaignHudState {
  phase: CampaignPhase;
  title: string;
  missionName: string;
  lines: string[];
  prompt: string;
}

export interface CampaignMissionStatus {
  houseId: string;
  houseLabel: string;
  missionId: string;
  name: string;
  index: number;
  unlocked: boolean;
  completed: boolean;
}

export interface OpenLogicCampaignSnapshot {
  game: string;
  phase: CampaignPhase;
  gamePhase: GamePhase;
  frame: number;
  timeMs: number;
  missionTimeMs: number;
  camera: { x: number; y: number };
  playerId: string | null;
  variables: Record<string, number>;
  resources: Record<string, number>;
  entities: OpenLogicEntity[];
  enemiesLeft: number;
  collectiblesLeft: number;
  missionId: string | null;
  houseId: string | null;
  houseLabel: string | null;
  optionIndex: number;
  missionIndex: number;
  selectedEntityId: string | null;
  hud: OpenLogicHud;
  progress: CampaignProgress;
  finale: boolean;
  finaleHouseId: string | null;
  openLogicState: OpenLogicState;
}

function cloneNumberRecord(record: Record<string, number>): Record<string, number> {
  const copy: Record<string, number> = {};
  for (const key of Object.keys(record)) {
    Object.defineProperty(copy, key, {
      value: record[key]!,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return copy;
}

function cloneProgress(progress: CampaignProgress): CampaignProgress {
  const houses: Record<string, CampaignHouseProgress> = {};
  for (const [houseId, house] of Object.entries(progress.houses)) {
    Object.defineProperty(houses, houseId, {
      value: {
        houseId: house.houseId,
        completedMissions: [...house.completedMissions],
        unlockedMissionIndex: house.unlockedMissionIndex,
        finaleReached: house.finaleReached,
      },
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return { houses };
}

/** Начальный прогресс: в каждом доме открыта только первая миссия. */
export function createInitialCampaignProgress(model: GameModel): CampaignProgress {
  const houses: Record<string, CampaignHouseProgress> = {};
  for (const group of listOpenMissionGroups(model)) {
    Object.defineProperty(houses, group.id, {
      value: {
        houseId: group.id,
        completedMissions: [],
        unlockedMissionIndex: 0,
        finaleReached: false,
      },
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return { houses };
}

/**
 * Приводит прогресс к текущей модели: валидирует форму, добавляет новые дома,
 * отбрасывает неизвестные/несуществующие миссии и восстанавливает инварианты
 * (открытые миссии — префикс, пройденная последняя миссия — финал).
 */
export function normalizeCampaignProgress(
  model: GameModel,
  input?: CampaignProgress | null,
): CampaignProgress {
  const validated = input === undefined || input === null ? null : validateCampaignProgress(input);
  const result: CampaignProgress = { houses: {} };
  for (const group of listOpenMissionGroups(model)) {
    const missionIds = group.missions.map((mission) => mission.id);
    const missionIndexById = new Map(missionIds.map((id, index) => [id, index]));
    const existing =
      validated && Object.hasOwn(validated.houses, group.id) ? validated.houses[group.id] : undefined;
    const completed: string[] = [];
    if (existing) {
      for (const missionId of existing.completedMissions) {
        if (missionIndexById.has(missionId) && !completed.includes(missionId)) completed.push(missionId);
      }
    }
    let unlocked = existing
      ? Math.max(0, Math.min(missionIds.length - 1, Math.trunc(existing.unlockedMissionIndex)))
      : 0;
    let maxCompletedIndex = -1;
    for (const missionId of completed) {
      const index = missionIndexById.get(missionId)!;
      if (index > maxCompletedIndex) maxCompletedIndex = index;
    }
    if (maxCompletedIndex >= 0) {
      unlocked = Math.max(unlocked, Math.min(maxCompletedIndex + 1, missionIds.length - 1));
    }
    const finaleReached =
      (existing?.finaleReached ?? false) ||
      (missionIds.length > 0 && completed.includes(missionIds[missionIds.length - 1]!));
    Object.defineProperty(result.houses, group.id, {
      value: {
        houseId: group.id,
        completedMissions: completed,
        unlockedMissionIndex: unlocked,
        finaleReached,
      },
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return result;
}

/** Плоский список всех миссий кампании со статусом прогресса. */
export function listCampaignMissions(
  model: GameModel,
  progress: CampaignProgress,
): CampaignMissionStatus[] {
  const result: CampaignMissionStatus[] = [];
  for (const group of listOpenMissionGroups(model)) {
    const house = Object.hasOwn(progress.houses, group.id) ? progress.houses[group.id] : undefined;
    for (const [position, mission] of group.missions.entries()) {
      result.push({
        houseId: group.id,
        houseLabel: group.label,
        missionId: mission.id,
        name: mission.name,
        index: position,
        unlocked: house ? position <= house.unlockedMissionIndex : position === 0,
        completed: house ? house.completedMissions.includes(mission.id) : false,
      });
    }
  }
  return result;
}

function sanitizeLine(text: string, maxLength = 256): string {
  const normalized = text.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  if (normalized.length === 0) return "-";
  if (normalized.length <= maxLength) return normalized;
  return `${normalized.slice(0, Math.max(1, maxLength - 1))}…`;
}

function mapGamePhase(phase: CampaignPhase): GamePhase {
  if (phase === "defeat") return "gameOver";
  if (phase === "finale") return "victory";
  return phase;
}

/** Кампания поверх `OpenLogicSession`: прогресс, переходы между миссиями, финал, save/load. */
export class OpenLogicCampaign {
  readonly model: GameModel;
  readonly viewport: { width: number; height: number };
  readonly rules: "auto" | "manual";
  private progress: CampaignProgress;
  private session: OpenLogicSession;
  private frame = 0;
  private timeMs = 0;
  private previousInputMask = 0;
  private finale = false;
  private finaleHouseId: string | null = null;

  constructor(model: GameModel, options: Omit<OpenLogicCampaignOptions, "model"> = {}) {
    this.model = model;
    this.viewport = options.viewport ?? { width: 320, height: 224 };
    this.rules = options.rules === "manual" ? "manual" : "auto";
    this.progress = normalizeCampaignProgress(model, options.progress ?? null);
    this.session = this.createSession(options.initialState, 0);
  }

  private createSession(
    initialState: OpenLogicCampaignOptions["initialState"],
    previousInputMask: number,
  ): OpenLogicSession {
    return new OpenLogicSession(this.model, {
      viewport: this.viewport,
      rules: this.rules,
      ...(initialState !== undefined ? { initialState } : {}),
      previousInputMask,
      isMissionAvailable: (selection) => this.isMissionAvailable(selection),
    });
  }

  private isMissionAvailable(selection: { optionIndex: number; missionIndex: number; missionId: string }): boolean {
    const groups = listOpenMissionGroups(this.model);
    if (groups.length === 0) return false;
    const group = groups[selection.optionIndex];
    if (!group) return false;
    const house = Object.hasOwn(this.progress.houses, group.id)
      ? this.progress.houses[group.id]
      : undefined;
    return house ? selection.missionIndex <= house.unlockedMissionIndex : selection.missionIndex === 0;
  }

  private currentSelection():
    | {
        groupId: string;
        groupLabel: string;
        optionIndex: number;
        missionIndex: number;
        missionId: string;
        total: number;
      }
    | null {
    const groups = listOpenMissionGroups(this.model);
    if (groups.length === 0) return null;
    const optionIndex = Math.min(Math.max(0, this.session.optionIndex), groups.length - 1);
    const group = groups[optionIndex]!;
    const missionId = this.session.missionId;
    if (missionId === null) return null;
    const missionIndex = group.missions.findIndex((mission) => mission.id === missionId);
    if (missionIndex < 0) return null;
    return {
      groupId: group.id,
      groupLabel: group.label,
      optionIndex,
      missionIndex,
      missionId,
      total: group.missions.length,
    };
  }

  private ensureHouseProgress(houseId: string): CampaignHouseProgress {
    let house = Object.hasOwn(this.progress.houses, houseId)
      ? this.progress.houses[houseId]
      : undefined;
    if (!house) {
      house = {
        houseId,
        completedMissions: [],
        unlockedMissionIndex: 0,
        finaleReached: false,
      };
      Object.defineProperty(this.progress.houses, houseId, {
        value: house,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    return house;
  }

  private recordVictory(info: {
    groupId: string;
    missionIndex: number;
    missionId: string;
    total: number;
  }): { unlockedMissionId: string | null; finale: boolean } {
    const house = this.ensureHouseProgress(info.groupId);
    if (!house.completedMissions.includes(info.missionId)) {
      house.completedMissions.push(info.missionId);
    }
    const groups = listOpenMissionGroups(this.model);
    const group = groups.find((entry) => entry.id === info.groupId);
    const isFinalMission = group
      ? info.missionIndex + 1 >= group.missions.length
      : info.missionIndex + 1 >= info.total;
    let unlockedMissionId: string | null = null;
    if (group && !isFinalMission) {
      const nextIndex = info.missionIndex + 1;
      house.unlockedMissionIndex = Math.max(house.unlockedMissionIndex, nextIndex);
      unlockedMissionId = group.missions[nextIndex]?.id ?? null;
    } else {
      house.unlockedMissionIndex = Math.max(
        house.unlockedMissionIndex,
        Math.max(0, info.total - 1),
      );
      if (isFinalMission) house.finaleReached = true;
    }
    return { unlockedMissionId, finale: isFinalMission };
  }

  get phase(): CampaignPhase {
    return this.finale ? "finale" : this.session.phase;
  }

  get missionId(): string | null {
    return this.session.missionId;
  }

  get isFinale(): boolean {
    return this.finale;
  }

  get finaleHouse(): string | null {
    return this.finaleHouseId;
  }

  get progressView(): CampaignProgress {
    return cloneProgress(this.progress);
  }

  get entities(): readonly OpenLogicEntity[] {
    return this.session.entities;
  }

  /** Все миссии кампании со статусами (открыта/пройдена). */
  missions(): CampaignMissionStatus[] {
    return listCampaignMissions(this.model, this.progress);
  }

  /** Копия состояния открытой логики (без zod-валидации). */
  stateView(): OpenLogicState {
    return this.session.stateCopy();
  }

  /** Приказ сущности игрока в текущей миссии кампании (как `OpenLogicSession.issueOrder`). */
  issueOrder(entityId: string, order: OpenLogicOrder): boolean {
    return this.session.issueOrder(entityId, order);
  }

  /** Постановка производства/постройки в текущей миссии кампании. */
  startProduction(producerId: string, typeId: string): OpenLogicProductionEntry | null {
    return this.session.startProduction(producerId, typeId);
  }

  /** Снимок для рендера/отладки. */
  snapshot(): OpenLogicCampaignSnapshot {
    const state = this.session.stateCopy();
    const info = this.currentSelection();
    const mission = state.missionId !== null && Object.hasOwn(this.model.missions, state.missionId)
      ? this.model.missions[state.missionId]
      : undefined;
    const entities = [...this.session.entities];
    const player = entities.find(
      (entity) =>
        entity.alive &&
        entity.faction === "player" &&
        (mission?.playerUnitType === undefined || entity.type === mission.playerUnitType),
    ) ?? entities.find((entity) => entity.alive && entity.faction === "player");
    return {
      game: this.model.game,
      phase: this.phase,
      gamePhase: mapGamePhase(this.phase),
      frame: this.frame,
      timeMs: this.timeMs,
      missionTimeMs: state.missionTimeMs,
      camera: { x: state.camera.x, y: state.camera.y },
      playerId: player?.id ?? null,
      variables: cloneNumberRecord(state.variables),
      resources: cloneNumberRecord(state.resources),
      entities,
      enemiesLeft: entities.filter((entity) => entity.alive && entity.faction === "enemy").length,
      collectiblesLeft: 0,
      missionId: state.missionId,
      houseId: info?.groupId ?? null,
      houseLabel: info?.groupLabel ?? null,
      optionIndex: state.optionIndex,
      missionIndex: state.missionIndex,
      selectedEntityId: state.selectedEntityId,
      hud: state.hud,
      progress: cloneProgress(this.progress),
      finale: this.finale,
      finaleHouseId: this.finaleHouseId,
      openLogicState: state,
    };
  }

  /** Снимок в форме `GameRuntimeSnapshot` для отладочного API/харнесса. */
  gameSnapshot(): GameRuntimeSnapshot {
    const snapshot = this.snapshot();
    return {
      game: snapshot.game,
      phase: snapshot.gamePhase,
      frame: snapshot.frame,
      timeMs: snapshot.timeMs,
      missionTimeMs: snapshot.missionTimeMs,
      camera: snapshot.camera,
      playerId: snapshot.playerId,
      variables: snapshot.variables,
      entities: snapshot.entities.map((entity) => ({
        id: entity.id,
        type: entity.type,
        faction: entity.faction,
        x: entity.x,
        y: entity.y,
        hp: entity.hp,
        maxHp: entity.maxHp ?? Math.max(1, entity.hp),
        alive: entity.alive,
      })),
      projectiles: [],
      enemiesLeft: snapshot.enemiesLeft,
      collectiblesLeft: snapshot.collectiblesLeft,
    };
  }

  /** HUD/подсказки кампании для текущей фазы. */
  hud(): CampaignHudState {
    if (this.finale) {
      const info = this.currentSelection();
      const house = this.finaleHouseId;
      const houseProgress =
        house !== null && Object.hasOwn(this.progress.houses, house)
          ? this.progress.houses[house]
          : undefined;
      const groups = listOpenMissionGroups(this.model);
      const finaleGroup =
        house !== null ? groups.find((entry) => entry.id === house) : undefined;
      const label = info?.groupLabel ?? finaleGroup?.label ?? house ?? this.model.game;
      const total =
        info?.total ?? finaleGroup?.missions.length ?? houseProgress?.completedMissions.length ?? 0;
      const completed = houseProgress?.completedMissions.length ?? 0;
      return {
        phase: "finale",
        title: this.model.game,
        missionName: label,
        lines: [
          sanitizeLine(`Campaign complete: ${label}`),
          sanitizeLine(`Missions: ${completed}/${total}`),
        ],
        prompt: "A / Start / C — в главное меню",
      };
    }
    const state = this.session.stateCopy();
    const info = this.currentSelection();
    const lines = state.hud.lines.map((line) => sanitizeLine(line));
    if ((state.phase === "select" || state.phase === "menu") && info) {
      const house = Object.hasOwn(this.progress.houses, info.groupId)
        ? this.progress.houses[info.groupId]
        : undefined;
      const done = house?.completedMissions.includes(info.missionId) ?? false;
      lines.push(
        sanitizeLine(
          `House: ${info.groupLabel} · Mission ${info.missionIndex + 1}/${info.total}${
            done ? " [x]" : ""
          }`,
        ),
      );
    }
    let prompt: string;
    switch (state.phase) {
      case "title":
        prompt = "A / Start / C — меню";
        break;
      case "menu":
        prompt = "A / Start / C — выбор дома · B — назад";
        break;
      case "select":
        prompt = "Стрелки — дом/миссия · A / Start / C — подтвердить · B — назад";
        break;
      case "briefing":
        prompt = "A / Start / C — начать миссию · B — назад";
        break;
      case "level":
        prompt = "Стрелки — курсор · A — выбор · B — снять · C — цикл · A+B — приказ · Start — пауза";
        break;
      case "pause":
        prompt = "Start — продолжить · B — в главное меню";
        break;
      case "victory": {
        const last = info ? info.missionIndex >= info.total - 1 : false;
        prompt = last
          ? "A / Start / C — финал · B — в главное меню"
          : "A / Start / C — следующая миссия · B — в главное меню";
        break;
      }
      case "defeat":
        prompt = "A / Start / C — повторить миссию · B — в главное меню";
        break;
    }
    return {
      phase: state.phase,
      title: state.hud.title,
      missionName: state.hud.missionName,
      lines: lines.slice(0, 64),
      prompt,
    };
  }

  /** Начальные события (фаза title/boot) для аудио/отладки. */
  boot(): CampaignEvent[] {
    return [{ type: "phase", phase: this.phase, previous: "boot" }];
  }

  private createTitleSession(previousInputMask: number): OpenLogicSession {
    return this.createSession(
      { phase: "title", optionIndex: 0, missionIndex: 0 },
      previousInputMask,
    );
  }

  /** Один кадр кампании (маска ввода 8 бит, фронт нажатия). */
  step(inputMask: number): OpenLogicCampaignStepResult {
    const mask = inputMask & 0xff;
    const pressed = mask & ~this.previousInputMask;
    this.previousInputMask = mask;
    this.frame = Math.min(REMAKE_SAVE_STATE_MAX_FRAME, this.frame + 1);
    this.timeMs = Math.min(
      REMAKE_SAVE_STATE_MAX_TIME_MS,
      Math.max(this.timeMs, Math.round(this.frame * OPEN_LOGIC_FRAME_MS)),
    );
    const previousPhase = this.phase;
    const events: CampaignEvent[] = [];
    let outcome: "victory" | "defeat" | undefined;

    if (this.finale) {
      if ((pressed & CONFIRM_BITS) !== 0 || (pressed & INPUT_B) !== 0) {
        const cue: CampaignSfxCue =
          (pressed & INPUT_B) !== 0 && (pressed & CONFIRM_BITS) === 0 ? "cancel" : "confirm";
        this.finale = false;
        this.finaleHouseId = null;
        this.session = this.createTitleSession(mask);
        events.push({ type: "phase", phase: this.phase, previous: previousPhase });
        events.push({ type: "sfx", cue });
      }
      return this.stepResult(previousPhase, events, outcome);
    }

    const currentPhase = this.session.phase;
    if (currentPhase === "victory") {
      if ((pressed & CONFIRM_BITS) !== 0) {
        const info = this.currentSelection();
        if (info && info.missionIndex >= info.total - 1) {
          this.finale = true;
          this.finaleHouseId = info.groupId;
          this.ensureHouseProgress(info.groupId).finaleReached = true;
          events.push({ type: "finale", houseId: info.groupId });
          events.push({ type: "phase", phase: "finale", previous: previousPhase });
          events.push({ type: "sfx", cue: "confirm" });
        } else if (info) {
          this.session = this.createSession(
            {
              phase: "briefing",
              optionIndex: info.optionIndex,
              missionIndex: info.missionIndex + 1,
            },
            mask,
          );
          events.push({ type: "phase", phase: this.phase, previous: previousPhase });
          events.push({ type: "sfx", cue: "confirm" });
        }
      } else if ((pressed & INPUT_B) !== 0) {
        this.session = this.createTitleSession(mask);
        events.push({ type: "phase", phase: this.phase, previous: previousPhase });
        events.push({ type: "sfx", cue: "cancel" });
      }
      return this.stepResult(previousPhase, events, outcome);
    }

    if (currentPhase === "defeat") {
      if ((pressed & CONFIRM_BITS) !== 0) {
        const info = this.currentSelection();
        this.session = this.createSession(
          {
            phase: "briefing",
            optionIndex: info?.optionIndex ?? 0,
            missionIndex: info?.missionIndex ?? 0,
          },
          mask,
        );
        events.push({ type: "phase", phase: this.phase, previous: previousPhase });
        events.push({ type: "sfx", cue: "confirm" });
      } else if ((pressed & INPUT_B) !== 0) {
        this.session = this.createTitleSession(mask);
        events.push({ type: "phase", phase: this.phase, previous: previousPhase });
        events.push({ type: "sfx", cue: "cancel" });
      }
      return this.stepResult(previousPhase, events, outcome);
    }

    if (currentPhase === "pause" && (pressed & INPUT_B) !== 0) {
      this.session = this.createTitleSession(mask);
      events.push({ type: "phase", phase: this.phase, previous: previousPhase });
      events.push({ type: "sfx", cue: "cancel" });
      return this.stepResult(previousPhase, events, outcome);
    }

    const stepped = this.session.step(mask);
    if (stepped.sfx !== undefined) events.push({ type: "sfx", cue: stepped.sfx });
    if (stepped.phaseChanged) {
      events.push({ type: "phase", phase: this.session.phase, previous: previousPhase });
    }
    if (stepped.outcome !== undefined) {
      outcome = stepped.outcome;
      const info = this.currentSelection();
      if (info) {
        if (outcome === "victory") {
          const recorded = this.recordVictory(info);
          events.push({
            type: "missionComplete",
            missionId: info.missionId,
            houseId: info.groupId,
            unlockedMissionId: recorded.unlockedMissionId,
            finale: recorded.finale,
          });
          events.push({ type: "sfx", cue: "victory" });
        } else {
          events.push({ type: "missionFailed", missionId: info.missionId, houseId: info.groupId });
          events.push({ type: "sfx", cue: "defeat" });
        }
      }
    }
    return this.stepResult(previousPhase, events, outcome);
  }

  private stepResult(
    previousPhase: CampaignPhase,
    events: CampaignEvent[],
    outcome: "victory" | "defeat" | undefined,
  ): OpenLogicCampaignStepResult {
    return {
      phase: this.phase,
      previousPhase,
      frame: this.frame,
      timeMs: this.timeMs,
      missionTimeMs: this.session.missionTimeMs,
      events,
      ...(outcome !== undefined ? { outcome } : {}),
      finale: this.finale,
    };
  }

  /** Сброс кампании к заглавному экрану и пустому прогрессу. */
  reset(): CampaignEvent[] {
    this.progress = createInitialCampaignProgress(this.model);
    this.finale = false;
    this.finaleHouseId = null;
    this.frame = 0;
    this.timeMs = 0;
    this.previousInputMask = 0;
    this.session = this.createTitleSession(0);
    return [{ type: "phase", phase: this.phase, previous: "boot" }];
  }

  /** Снимок `remake-save-state` v1 (engine: "open-logic") с прогрессом и сессией. */
  saveState(): RemakeCampaignSaveState {
    const session = this.session.exportSessionState();
    return validateRemakeCampaignSaveState({
      schemaVersion: REMAKE_SAVE_STATE_SCHEMA_VERSION,
      format: REMAKE_SAVE_STATE_FORMAT,
      engine: REMAKE_SAVE_STATE_ENGINE_OPEN_LOGIC,
      game: this.model.game,
      frame: this.frame,
      timeMs: this.timeMs,
      // В фазах victory/defeat/finale кампания обрабатывает подтверждение сама и не
      // вызывает session.step(), поэтому в сессии мог остаться устаревший
      // previousInputMask; для фронта нажатия после загрузки авторитетен счётчик кампании.
      session: { ...session, previousInputMask: this.previousInputMask },
      progress: cloneProgress(this.progress),
      finale: this.finale,
      finaleHouseId: this.finaleHouseId,
    });
  }

  /** Загрузка `remake-save-state` v1 (engine: "open-logic"); валидирует игру/прогресс/сессию. */
  loadState(input: unknown): void {
    const save = parseRemakeCampaignSaveState(input);
    if (save.game !== this.model.game) {
      throw new Error(`Save state game '${save.game}' does not match '${this.model.game}'`);
    }
    const progress = normalizeCampaignProgress(this.model, save.progress);
    if (save.finale) {
      const houseId = save.finaleHouseId;
      const house =
        houseId !== null && Object.hasOwn(progress.houses, houseId)
          ? progress.houses[houseId]
          : undefined;
      if (!house || !house.finaleReached) {
        throw new Error(`Save state finale house '${save.finaleHouseId ?? ""}' is not valid`);
      }
      const groups = listOpenMissionGroups(this.model);
      const finaleGroup =
        groups.length > 0 ? groups[save.session.state.optionIndex % groups.length] : undefined;
      if (!finaleGroup || finaleGroup.id !== houseId) {
        throw new Error(
          `Save state finale house '${houseId}' does not match session house '${finaleGroup?.id ?? ""}'`,
        );
      }
      const lastMission = finaleGroup.missions[finaleGroup.missions.length - 1];
      if (!lastMission || save.session.state.missionId !== lastMission.id) {
        throw new Error(
          `Save state finale requires the last mission '${lastMission?.id ?? ""}' of house '${houseId}'`,
        );
      }
    }
    const savedState = save.session.state;
    if (savedState.missionId !== null) {
      const groups = listOpenMissionGroups(this.model);
      const group = groups[savedState.optionIndex % groups.length];
      if (!group) throw new Error("Save state option index is out of range");
      const missionId = group.missions[savedState.missionIndex]?.id;
      if (missionId !== savedState.missionId) {
        throw new Error(
          `Save state mission '${savedState.missionId}' does not match option ${savedState.optionIndex} / mission ${savedState.missionIndex}`,
        );
      }
      const house = progress.houses[group.id];
      if (!house || savedState.missionIndex > house.unlockedMissionIndex) {
        throw new Error(`Save state mission '${savedState.missionId}' is locked in progress`);
      }
    }
    // Сначала импортируем сессию (она валидирует состояние до мутации), затем
    // применяем прогресс/финал: отклонённый сейв не оставляет частичных изменений.
    this.session.importSessionState(save.session);
    this.progress = progress;
    this.frame = save.frame;
    this.timeMs = save.timeMs;
    this.previousInputMask = save.session.previousInputMask;
    this.finale = save.finale;
    this.finaleHouseId = save.finale ? save.finaleHouseId : null;
  }
}
