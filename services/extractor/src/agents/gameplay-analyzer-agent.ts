import * as fs from "fs";
import * as path from "path";
import { messageBus } from "../core/message-bus.js";
import { sharedContext } from "../core/shared-context.js";
import {
  buildGameplayAsset,
  validateGameplayAsset,
  type GameplayAsset,
} from "@ai-gen-reverser/contracts/gameplay.js";
import {
  getWorkspaceRoot,
  resolveExistingInsideWorkspace,
  resolveExtractedOutputPath,
} from "@ai-gen-reverser/contracts/node/path-guard.js";
import { RomInspectorAgent, configMatchesRom, slugifyGameName } from "./rom-inspector-agent.js";

export interface GameplayAnalysisResult {
  game: string;
  filePath: string;
  absolutePath: string;
  asset: GameplayAsset;
  warnings: string[];
}

/**
 * Этап 7.5: агент данных игры — извлекает таблицы (logic.data.tables), сущности/статы
 * (gameplay.entities), начальное состояние и точки входа (gameplay/logic.data) в
 * extracted/<game>/gameplay/gameplay.json. Детерминированно, по конфигу игры (без LLM).
 */
export class GameplayAnalyzerAgent {
  name = "GameplayAnalyzer";
  systemPrompt =
    "Анализирует данные игры Sega Genesis (таблицы объектов, статы, стартовое состояние, точки входа) по конфигу игры и ROM.";

  async analyze(romPath: string): Promise<GameplayAnalysisResult> {
    messageBus.log(this.name, "info", `Analyzing game data: ${romPath}`);
    const context = await this.ensureContext(romPath);
    const { game, gameConfig } = context;

    const gameplay = gameConfig?.gameplay;
    const logicData = gameConfig?.logic?.data;
    if (
      (gameplay === undefined || Object.keys(gameplay).length === 0) &&
      (logicData === undefined || Object.keys(logicData).length === 0)
    ) {
      throw new Error(
        `Game '${game}' has no gameplay/logic.data sections in workspace/games-configs/${game}.json. ` +
          "Add gameplay.entities/initialState and/or logic.data.tables/constants/entryPoints.",
      );
    }

    let rom: Buffer | undefined;
    if (logicData?.tables && Object.keys(logicData.tables).length > 0) {
      const absRom = await resolveExistingInsideWorkspace(romPath, "ROM path");
      rom = fs.readFileSync(absRom);
    }

    const extraWarnings: string[] = [];
    const definedFunctions = gameConfig?.logic?.functions ?? {};
    if (logicData?.entryPoints) {
      for (const [name, entry] of Object.entries(logicData.entryPoints)) {
        if (
          entry.function !== undefined &&
          Object.keys(definedFunctions).length > 0 &&
          !Object.hasOwn(definedFunctions, entry.function)
        ) {
          extraWarnings.push(
            `logic.data.entryPoints.${name}: function '${entry.function}' is not declared in logic.functions`,
          );
        }
      }
    }

    const built = buildGameplayAsset({
      game,
      ...(rom ? { rom } : {}),
      ...(gameplay !== undefined ? { gameplay } : {}),
      ...(logicData !== undefined ? { logicData } : {}),
      warnings: extraWarnings,
    });
    const asset = validateGameplayAsset(built);

    const filePath = `extracted/${game}/gameplay/gameplay.json`;
    const absolutePath = await resolveExtractedOutputPath(filePath);
    fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
    fs.writeFileSync(absolutePath, `${JSON.stringify(asset, null, 2)}\n`, "utf-8");

    sharedContext.addExtractedAsset({
      type: "logic",
      format: "gameplay",
      path: filePath,
      metadata: {
        kind: "gameplay",
        entities: Object.keys(asset.entities).length,
        tables: asset.tables.length,
        entryPoints: asset.entryPoints.length,
      },
    });
    messageBus.log(this.name, "info", `Gameplay data saved: ${absolutePath}`);

    return {
      game,
      filePath,
      absolutePath,
      asset,
      warnings: asset.warnings,
    };
  }

  private async ensureContext(
    romPath: string,
  ): Promise<{ game: string; gameConfig: import("@ai-gen-reverser/contracts/types.js").GameConfig | undefined }> {
    const existing = sharedContext.getContext();
    const sameRom =
      existing.romPath.length > 0 && path.resolve(existing.romPath) === path.resolve(romPath) && existing.romInfo;
    if (!sameRom) {
      await new RomInspectorAgent().inspect(romPath);
    }
    const context = sharedContext.getContext();
    if (!context.romInfo) {
      throw new Error("ROM info is missing in shared context; run RomInspectorAgent first");
    }
    const game = context.currentGame;
    if (!game) throw new Error("Current game is not resolved; run RomInspectorAgent first");
    const workspaceRoot = getWorkspaceRoot();
    const absRomPath = path.resolve(romPath);
    let gameConfig = context.gameConfig;
    if (gameConfig) {
      const matches =
        configMatchesRom(gameConfig, workspaceRoot, absRomPath) && slugifyGameName(gameConfig.id) === game;
      if (!matches) gameConfig = undefined;
    }
    return { game, gameConfig };
  }
}
