// Этап 7.6: детерминированный скриптованный демо-сценарий вертикального среза Dune.
// Фиксированная последовательность масок ввода: title → menu → mission → победа.

import { INPUT_A, INPUT_RIGHT, INPUT_START } from "@ai-gen-reverser/runtime/remake/input.js";
import type { GameReplaySegment } from "@ai-gen-reverser/runtime/remake/game-runtime.js";

/** Демо-реплей: пропустить boot/title, открыть меню, начать миссию и двигаться вправо с огнём. */
export const DUNE_DEMO_SCRIPT: readonly GameReplaySegment[] = [
  { frames: 2, input: 0 },
  { frames: 1, input: INPUT_START },
  { frames: 1, input: 0 },
  { frames: 1, input: INPUT_START },
  { frames: 2, input: 0 },
  { frames: 300, input: INPUT_RIGHT | INPUT_A },
];
