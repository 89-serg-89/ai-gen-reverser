// Этап 8.4: контракт внедряемого игрового адаптера.
// Runtime — общий движок; адаптеры игры подключаются на этапе сборки (virtual:remake-game).

import type { GameplayAsset } from "@ai-gen-reverser/contracts/gameplay.js";
import type { LevelAsset, RemakePack } from "@ai-gen-reverser/contracts/remake-pack.js";
import type { GameReplaySegment, GameSliceDefinition } from "./game-runtime.js";

export interface GameAdapterContext {
  pack: RemakePack;
  gameplay?: GameplayAsset | null;
  levelAssets?: ReadonlyMap<string, LevelAsset>;
}

export interface RemakeGameModule {
  createGameSlice(context: GameAdapterContext): GameSliceDefinition;
  createGameDemoScript(game: string, pack?: RemakePack): readonly GameReplaySegment[];
}
