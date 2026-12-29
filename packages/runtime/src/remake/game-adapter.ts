// Этап 8.4: контракт внедряемого игрового адаптера.
// Runtime — общий движок; адаптеры игры подключаются на этапе сборки (virtual:remake-game).

import type { GameModel } from "@ai-gen-reverser/contracts/game-model.js";
import type { GameplayAsset } from "@ai-gen-reverser/contracts/gameplay.js";
import type { LevelAsset, RemakePack } from "@ai-gen-reverser/contracts/remake-pack.js";
import type { GameReplaySegment, GameSliceDefinition } from "./game-runtime.js";

export interface GameAdapterContext {
  pack: RemakePack;
  gameplay?: GameplayAsset | null;
  /** Этап 17.1: data-driven игровая модель (если пак её содержит). */
  gameModel?: GameModel | null;
  levelAssets?: ReadonlyMap<string, LevelAsset>;
}

export interface RemakeGameModule {
  createGameSlice(context: GameAdapterContext): GameSliceDefinition;
  createGameDemoScript(game: string, pack?: RemakePack): readonly GameReplaySegment[];
}
