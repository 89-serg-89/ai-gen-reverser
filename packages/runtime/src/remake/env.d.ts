// Виртуальные модули, подставляемые сборщиком:
// встроенный pack + data URL ассетов и внедряемые игровые адаптеры.
declare module "virtual:remake-bundle" {
  export interface RemakeBundle {
    pack: unknown | null;
    assets: Record<string, string>;
  }
  export const bundle: RemakeBundle;
}

declare module "virtual:remake-game" {
  export function createGameSlice(
    context: import("./game-adapter.js").GameAdapterContext,
  ): import("./game-runtime.js").GameSliceDefinition;
  export function createGameDemoScript(
    game: string,
  ): readonly import("./game-runtime.js").GameReplaySegment[];
}
