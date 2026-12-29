// Этап 8.4 / 14.3: реестр адаптеров игры. После 14.3 адаптеров под конкретную игру нет:
// любой пак собирается обобщённым createGenericSlice из автогенерированных правил и данных
// (gameplay.json / generated-rules.json) и Remake Pack. Ветвлений по id игры нет.

import type { GameReplaySegment, GameSliceDefinition } from "@ai-gen-reverser/runtime/remake/game-runtime.js";
import type { GameAdapterContext } from "@ai-gen-reverser/runtime/remake/game-adapter.js";
import type { RemakePack } from "@ai-gen-reverser/contracts/remake-pack.js";
import { createGenericSlice } from "./generic.js";

export type { GameAdapterContext };

const GENERIC_DEMO_SCRIPT: readonly GameReplaySegment[] = [
  { frames: 2, input: 0 },
  { frames: 1, input: 0x80 },
  { frames: 1, input: 0 },
  { frames: 1, input: 0x80 },
  { frames: 2, input: 0 },
  { frames: 300, input: 0x38 },
];

/** Единый адаптер для всех игр: только сгенерированные данные и контракт Remake Pack. */
export function createGameSlice(context: GameAdapterContext): GameSliceDefinition {
  return createGenericSlice(context);
}

/** Этап 16.1: demo-скрипт проходит дополнительные экраны выбора/брифинга, если они есть в потоке пака. */
export function createGameDemoScript(_game: string, pack?: RemakePack): readonly GameReplaySegment[] {
  const extraSteps = pack?.screenFlow
    ? pack.screenFlow.steps.filter((step) => step.phase === "select" || step.phase === "briefing").length
    : 0;
  if (extraSteps === 0) return GENERIC_DEMO_SCRIPT;
  const segments: GameReplaySegment[] = [
    { frames: 2, input: 0 },
    { frames: 1, input: 0x80 },
    { frames: 1, input: 0 },
    { frames: 1, input: 0x80 },
    { frames: 2, input: 0 },
  ];
  for (let index = 0; index < extraSteps; index++) {
    segments.push({ frames: 1, input: 0x80 }, { frames: 2, input: 0 });
  }
  segments.push({ frames: 300, input: 0x38 });
  return segments;
}
