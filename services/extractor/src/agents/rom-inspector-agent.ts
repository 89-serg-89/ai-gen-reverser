import * as path from "path";
import { GameConfig, RomInfo } from "@ai-gen-reverser/contracts/types.js";
import { WorkspaceTool } from "../tools/workspace-tool.js";
import { RomParserTool } from "../tools/rom-parser-tool.js";
import { getWorkspaceRoot, resolveInsideWorkspace } from "@ai-gen-reverser/contracts/node/path-guard.js";
import { messageBus } from "../core/message-bus.js";
import { sharedContext } from "../core/shared-context.js";
import { renderHeaderMarkdown } from "../core/report-renderer.js";
import {
  configMatchesRom,
  findMatchingConfig,
  findMatchingConfigEntry,
  loadGameConfigEntries,
  slugifyGameName,
  type GameConfigEntry,
} from "../core/game-identity.js";

export { configMatchesRom, findMatchingConfig, slugifyGameName };

async function loadGameConfigs(workspaceRoot: string): Promise<GameConfigEntry[]> {
  return loadGameConfigEntries(workspaceRoot, (file) => {
    messageBus.log("RomInspector", "warn", `Не удалось прочитать конфиг игры: ${file}`);
  });
}

export class RomInspectorAgent {
  name = "RomInspector";
  private parser = new RomParserTool();
  private workspace = new WorkspaceTool();

  async inspect(romPath: string): Promise<string> {
    messageBus.log(this.name, "info", `Inspecting ROM: ${romPath}`);

    const parsed = await this.parser.execute({ romPath });
    if (!parsed.success || !parsed.data) {
      throw new Error(`Failed to parse ROM header: ${parsed.error ?? "unknown error"}`);
    }
    const info = parsed.data as RomInfo;

    const workspaceRoot = getWorkspaceRoot();
    const absRomPath = resolveInsideWorkspace(romPath) ?? path.resolve(romPath);
    const entry = findMatchingConfigEntry(await loadGameConfigs(workspaceRoot), workspaceRoot, absRomPath);
    const gameConfig = entry?.config;
    const game = gameConfig
      ? slugifyGameName(gameConfig.id)
      : slugifyGameName(info.name || path.basename(absRomPath, path.extname(absRomPath)));

    const relativeRomPath = path.relative(workspaceRoot, absRomPath).split(path.sep).join("/");
    const report = renderHeaderMarkdown(info, { game, romPath: relativeRomPath });
    const relativeReportPath = `extracted/${game}/header.md`;

    const writeResult = await this.workspace.execute({
      action: "write",
      path: relativeReportPath,
      content: report,
    });
    if (!writeResult.success) {
      throw new Error(`Failed to save header report: ${writeResult.error ?? "unknown error"}`);
    }

    sharedContext.setRomPath(romPath);
    sharedContext.setRomInfo(info);
    sharedContext.setCurrentGame(game);
    // Всегда обновляем/очищаем конфиг, чтобы не остался config от предыдущего ROM в том же процессе.
    sharedContext.setGameConfig(gameConfig);

    messageBus.log(this.name, "info", `Header report saved: workspace/${relativeReportPath}`);

    return report;
  }
}
