import { RomInfo, ExtractedAsset, GameConfig } from "@ai-gen-reverser/contracts/types.js";

export interface SharedContext {
  romPath: string;
  romInfo?: RomInfo;
  extractedAssets: ExtractedAsset[];
  currentGame: string;
  gameConfig?: GameConfig;
}

export class SharedContextManager {
  private context: SharedContext;

  constructor() {
    this.context = {
      romPath: "",
      extractedAssets: [],
      currentGame: "",
    };
  }

  setRomPath(path: string): void {
    this.context.romPath = path;
  }

  setRomInfo(info: RomInfo): void {
    this.context.romInfo = info;
  }

  addExtractedAsset(asset: ExtractedAsset): void {
    this.context.extractedAssets.push(asset);
  }

  setCurrentGame(game: string): void {
    this.context.currentGame = game;
  }

  /** Устанавливает конфиг игры; undefined очищает конфиг (ROM без games-config). */
  setGameConfig(config?: GameConfig): void {
    this.context.gameConfig = config;
  }

  clearGameConfig(): void {
    delete this.context.gameConfig;
  }

  getContext(): SharedContext {
    return { ...this.context, extractedAssets: [...this.context.extractedAssets] };
  }

  getRomPath(): string {
    return this.context.romPath;
  }

  getRomInfo(): RomInfo | undefined {
    return this.context.romInfo;
  }

  getExtractedAssets(): ExtractedAsset[] {
    return [...this.context.extractedAssets];
  }

  reset(): void {
    this.context = {
      romPath: "",
      extractedAssets: [],
      currentGame: "",
    };
  }
}

export const sharedContext = new SharedContextManager();
