// Этап 16.1: детерминированный захват потока экранов ROM встроенным эмулятором.
// Скрипт ввода и кадры-сцены задаются конфигом игры (remake.screens); на выходе —
// PNG-кадры и манифест screen-flow v1, который Builder превращает в реальные сцены пака.

import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { PNG } from "pngjs";
import {
  SCREEN_FLOW_FORMAT,
  SCREEN_FLOW_SCHEMA_VERSION,
  validateScreenFlowConfig,
  validateScreenFlowManifest,
  type ScreenFlowButton,
  type ScreenFlowCaptureManifest,
  type ScreenFlowManifest,
} from "@ai-gen-reverser/contracts/screen-flow.js";
import { INPUT_BIT } from "@ai-gen-reverser/runtime/remake/input.js";
import { cyclesPerFrameForRegion } from "@ai-gen-reverser/runtime/core/genesis-region.js";
import { runM68kEmulator, type EmulatorInputFrame } from "./m68k-emulator.js";
import type { VdpRegion } from "./vdp.js";

export interface ExtractScreenFlowOptions {
  game: string;
  config: unknown;
  /** Абсолютный путь каталога extracted/<game>/graphics/screens (внутри workspace/extracted). */
  outputDir: string;
}

export interface ExtractScreenFlowResult {
  manifest: ScreenFlowManifest;
  manifestPath: string;
}

function buttonsToMask(buttons: readonly ScreenFlowButton[]): number {
  let mask = 0;
  for (const button of buttons) mask |= INPUT_BIT[button];
  return mask;
}

function buildInputFrames(
  frames: number,
  events: ReadonlyArray<{ frame: number; buttons: readonly ScreenFlowButton[] }>,
): EmulatorInputFrame[] {
  const inputFrames: EmulatorInputFrame[] = Array.from({ length: frames }, () => ({
    controller1: { inputMask: 0, type: "3-button" as const },
  }));
  let eventIndex = 0;
  let currentMask = 0;
  for (let frame = 0; frame < frames; frame++) {
    while (eventIndex < events.length && events[eventIndex]!.frame === frame) {
      currentMask = buttonsToMask(events[eventIndex]!.buttons);
      eventIndex++;
    }
    inputFrames[frame] = { controller1: { inputMask: currentMask, type: "3-button" } };
  }
  return inputFrames;
}

/**
 * Прогоняет ROM с заданным вводом до последнего кадра захвата и сохраняет выбранные
 * кадры-экраны как PNG. Детерминировано: один и тот же ROM/конфиг даёт те же байты.
 */
export function extractScreenFlow(rom: Uint8Array, options: ExtractScreenFlowOptions): ExtractScreenFlowResult {
  if (!(rom instanceof Uint8Array) || rom.length < 8) {
    throw new Error("screen-flow: ROM must be a non-empty Uint8Array");
  }
  const config = validateScreenFlowConfig(options.config);
  const region: VdpRegion = config.region;
  const cyclesPerFrame = cyclesPerFrameForRegion(region);
  const inputFrames = buildInputFrames(config.frames, config.events);
  const captureFrames = [...new Set(config.captures.map((capture) => capture.frame))].sort((a, b) => a - b);

  const result = runM68kEmulator(rom, {
    maxSteps: 1_000_000_000,
    maxFrames: config.frames,
    vdpRegion: region,
    cyclesPerFrame,
    exceptionMode: "vector",
    inputFrames,
    captureVdpFrames: captureFrames,
    traceLimit: 0,
  });
  if (result.stopReason !== "frame-limit") {
    throw new Error(
      `screen-flow: emulator stopped early (${result.stopReason}) at step ${result.steps}, pc=0x${result.registers.pc.toString(16)}`,
    );
  }
  const framesByNumber = new Map((result.vdpFrames ?? []).map((frame) => [frame.frame, frame]));
  fs.mkdirSync(options.outputDir, { recursive: true });

  const captures: ScreenFlowCaptureManifest[] = [];
  for (const capture of config.captures) {
    const frame = framesByNumber.get(capture.frame);
    if (!frame) {
      throw new Error(
        `screen-flow: capture '${capture.id}' frame ${capture.frame} was not rendered (emulator stop: ${result.stopReason})`,
      );
    }
    const rgba = Buffer.from(frame.rgbaBase64, "base64");
    if (rgba.length !== frame.width * frame.height * 4) {
      throw new Error(`screen-flow: capture '${capture.id}' has inconsistent RGBA buffer`);
    }
    const png = new PNG({ width: frame.width, height: frame.height });
    png.data = rgba;
    const pngBytes = PNG.sync.write(png, { colorType: 6 });
    const asset = `graphics/screens/${capture.id}.png`;
    fs.writeFileSync(path.join(options.outputDir, `${capture.id}.png`), pngBytes);
    captures.push({
      id: capture.id,
      kind: capture.kind,
      frame: capture.frame,
      width: frame.width,
      height: frame.height,
      sha256: crypto.createHash("sha256").update(rgba).digest("hex"),
      asset,
      ...(capture.title !== undefined ? { title: capture.title } : {}),
      ...(capture.options !== undefined
        ? { options: capture.options.map((option) => ({ id: option.id, label: option.label })) }
        : {}),
      ...(capture.reference !== undefined
        ? {
            reference: {
              frame: capture.reference.frame,
              minMatchRatio: capture.reference.minMatchRatio,
            },
          }
        : {}),
    });
  }

  const manifest = validateScreenFlowManifest({
    schemaVersion: SCREEN_FLOW_SCHEMA_VERSION,
    format: SCREEN_FLOW_FORMAT,
    game: options.game,
    region,
    frames: config.frames,
    cyclesPerFrame,
    events: config.events.map((event) => ({ frame: event.frame, buttons: [...event.buttons] })),
    captures,
    warnings: [],
  });
  const manifestPath = path.join(options.outputDir, "screens.json");
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  return { manifest, manifestPath };
}
