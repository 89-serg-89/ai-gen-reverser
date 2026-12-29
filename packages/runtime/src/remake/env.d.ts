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
    pack?: import("@ai-gen-reverser/contracts/remake-pack.js").RemakePack,
  ): readonly import("./game-runtime.js").GameReplaySegment[];
}

// Этап 8.6: сгенерированный сборщиком модуль SDK v0 (хуки из pack.mods).
declare module "virtual:remake-mods" {
  export function createRemakeMods(options: {
    pack: import("@ai-gen-reverser/contracts/remake-pack.js").RemakePack;
    assets: import("./pack-loader.js").RemakeAssetStore;
  }): import("./game-hooks.js").GameModsRuntime;
}
