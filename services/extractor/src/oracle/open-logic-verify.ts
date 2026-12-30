// Этап 17.3: сверка скриптовых сценариев открытых функций с эталоном.
// Состояние открытых функций проверяется по checkpoint-ожиданиям (runtime/open-logic),
// кадры сверяются с headless-оракулом (dev-only, Genesis Plus GX) и встроенным эмулятором.

import { PNG } from "pngjs";
import { parseGameModel, type GameModel } from "@ai-gen-reverser/contracts/game-model.js";
import {
  OPEN_LOGIC_FORMAT,
  OPEN_LOGIC_SCHEMA_VERSION,
  validateOpenLogicReport,
  validateOpenLogicScenario,
  type OpenLogicReport,
  type OpenLogicCheckpointReport,
} from "@ai-gen-reverser/contracts/open-logic.js";
import {
  buttonsMask,
  runOpenLogicScenario,
} from "@ai-gen-reverser/runtime/remake/open-logic.js";
import { cyclesPerFrameForRegion } from "@ai-gen-reverser/runtime/core/genesis-region.js";
import { runM68kEmulator, type EmulatorInputFrame } from "../core/m68k-emulator.js";
import type { VdpRegion } from "../core/vdp.js";
import { runOracle } from "./headless-oracle.js";
import { compareVdpFrames } from "./vdp-golden.js";

export interface VerifyOpenLogicScenarioOptions {
  rom: Uint8Array;
  model: GameModel;
  scenario: unknown;
}

function buildInputFrames(
  frames: number,
  events: ReadonlyArray<{ frame: number; buttons: readonly string[] }>,
): EmulatorInputFrame[] {
  const inputFrames: EmulatorInputFrame[] = Array.from({ length: frames }, () => ({
    controller1: { inputMask: 0, type: "3-button" as const },
  }));
  let eventIndex = 0;
  let currentMask = 0;
  for (let frame = 0; frame < frames; frame++) {
    while (eventIndex < events.length && events[eventIndex]!.frame === frame) {
      currentMask = buttonsMask(events[eventIndex]!.buttons);
      eventIndex++;
    }
    inputFrames[frame] = { controller1: { inputMask: currentMask, type: "3-button" } };
  }
  return inputFrames;
}

/** Маппинг кнопок сценария в RetroPad (как в screen-flow-сверке Dune). */
function toOracleEvents(
  events: ReadonlyArray<{ frame: number; buttons: readonly string[] }>,
): Array<{ frame: number; buttons: string[] }> {
  return events.map((event) => ({
    frame: event.frame,
    buttons: event.buttons.map((button) => (button === "c" ? "a" : button)),
  }));
}

const MAX_ORACLE_FRAME_DIMENSION = 1024;

function decodePngRgba(pngBytes: Buffer): { width: number; height: number; rgba: Uint8Array } {
  const decoded = PNG.sync.read(pngBytes);
  if (
    decoded.width < 8 ||
    decoded.height < 8 ||
    decoded.width > MAX_ORACLE_FRAME_DIMENSION ||
    decoded.height > MAX_ORACLE_FRAME_DIMENSION
  ) {
    throw new Error(
      `oracle frame dimensions ${decoded.width}x${decoded.height} are outside 8..${MAX_ORACLE_FRAME_DIMENSION}`,
    );
  }
  return { width: decoded.width, height: decoded.height, rgba: decoded.data };
}

/**
 * Прогоняет один скриптовый сценарий: состояние открытой логики по checkpoint,
 * кадры встроенного эмулятора против оракула. Детерминировано.
 */
export async function verifyOpenLogicScenario(
  options: VerifyOpenLogicScenarioOptions,
): Promise<OpenLogicReport> {
  const scenario = validateOpenLogicScenario(options.scenario);
  const model = parseGameModel(options.model);
  const baseReport = runOpenLogicScenario(model, scenario);
  const frameCheckpoints = scenario.checkpoints.filter((checkpoint) => checkpoint.checkFrame);
  const warnings: string[] = [...baseReport.warnings];

  if (frameCheckpoints.length === 0) {
    return validateOpenLogicReport(baseReport);
  }

  const region: VdpRegion = scenario.region;
  const captureFrames = frameCheckpoints.map((checkpoint) => checkpoint.frame);
  const inputFrames = buildInputFrames(scenario.frames, scenario.events);
  const emulator = runM68kEmulator(options.rom, {
    maxSteps: 1_000_000_000,
    maxFrames: scenario.frames,
    vdpRegion: region,
    cyclesPerFrame: cyclesPerFrameForRegion(region),
    exceptionMode: "vector",
    inputFrames,
    captureVdpFrames: captureFrames,
    traceLimit: 0,
  });
  if (emulator.stopReason !== "frame-limit") {
    warnings.push(
      `emulator stopped early (${emulator.stopReason}) at step ${emulator.steps}, pc=0x${emulator.registers.pc.toString(16)}`,
    );
  }
  const emulatorFrames = new Map(
    (emulator.vdpFrames ?? []).map((frame) => [frame.frame, frame]),
  );
  const oracle = await runOracle({
    rom: options.rom,
    frames: scenario.frames,
    input: {
      schemaVersion: 1,
      events: toOracleEvents(scenario.events),
    },
    capturePngFrames: captureFrames,
    snapshotFrames: [],
    includeFrameDigests: false,
  });
  const oracleFrames = new Map(oracle.captures.map((capture) => [capture.frame, capture]));

  const checkpoints: OpenLogicCheckpointReport[] = baseReport.checkpoints.map(
    (checkpointReport) => {
      const checkpoint = scenario.checkpoints.find(
        (candidate) => candidate.frame === checkpointReport.frame,
      );
      if (!checkpoint || !checkpoint.checkFrame) return checkpointReport;
      const rendered = emulatorFrames.get(checkpoint.frame);
      const reference = oracleFrames.get(checkpoint.frame);
      if (!rendered || !reference) {
        return {
          ...checkpointReport,
          frameCheck: {
            compared: true,
            passed: false,
            minMatchRatio: checkpoint.minMatchRatio,
            error: "frame was not captured by emulator or oracle",
          },
        };
      }
      const rendering = Buffer.from(rendered.rgbaBase64, "base64");
      let comparison;
      try {
        comparison = compareVdpFrames(
          decodePngRgba(Buffer.from(reference.pngBase64, "base64")),
          { width: rendered.width, height: rendered.height, rgba: rendering },
          { minMatchRatio: checkpoint.minMatchRatio },
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          ...checkpointReport,
          frameCheck: {
            compared: true,
            passed: false,
            minMatchRatio: checkpoint.minMatchRatio,
            error: message.length > 512 ? `${message.slice(0, 511)}…` : message,
          },
        };
      }
      return {
        ...checkpointReport,
        frameCheck: {
          compared: true,
          passed: comparison.passed,
          minMatchRatio: checkpoint.minMatchRatio,
          matchRatio: comparison.matchRatio,
          width: rendered.width,
          height: rendered.height,
        },
      };
    },
  );
  const passed = checkpoints.every(
    (checkpoint) => checkpoint.statePassed && checkpoint.frameCheck.passed,
  );
  return validateOpenLogicReport({
    schemaVersion: OPEN_LOGIC_SCHEMA_VERSION,
    format: OPEN_LOGIC_FORMAT,
    game: model.game,
    scenarioId: scenario.id,
    passed,
    checkpoints,
    warnings,
  });
}
