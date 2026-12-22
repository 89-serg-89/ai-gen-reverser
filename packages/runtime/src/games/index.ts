// Этап 7.6: реестр адаптеров игр для браузерного вертикального среза.
// Браузерно-безопасно: только типы/данные, без Node/DOM-зависимостей.

import type { GameplayAsset } from "@ai-gen-reverser/contracts/gameplay.js";
import type { LevelAsset, RemakePack } from "@ai-gen-reverser/contracts/remake-pack.js";
import type { GameReplaySegment, GameSliceDefinition } from "../remake/game-runtime.js";
import { createDuneSlice } from "./dune/index.js";
import { DUNE_DEMO_SCRIPT } from "./dune/demo.js";
import { createGenericSlice } from "./generic.js";

export interface GameAdapterContext {
  pack: RemakePack;
  gameplay?: GameplayAsset | null;
  levelAssets?: ReadonlyMap<string, LevelAsset>;
}

/** Возвращает специализированный адаптер для известной игры либо обобщённый fallback. */
export function createGameSlice(context: GameAdapterContext): GameSliceDefinition {
  const game = context.pack.game.toLowerCase();
  if (game === "dune" || game.startsWith("dune-") || game.startsWith("dune_")) {
    return createDuneSlice(context);
  }
  return createGenericSlice(context);
}

/** Демо-скрипт для ?demo=1 (для неизвестных игр — простая последовательность старта/движения). */
export function createGameDemoScript(game: string): readonly GameReplaySegment[] {
  const id = game.toLowerCase();
  if (id === "dune" || id.startsWith("dune-") || id.startsWith("dune_")) {
    return DUNE_DEMO_SCRIPT;
  }
  return [
    { frames: 2, input: 0 },
    { frames: 1, input: 0x80 },
    { frames: 1, input: 0x80 },
    { frames: 120, input: 0x38 },
  ];
}
