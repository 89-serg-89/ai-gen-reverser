import * as fs from "fs/promises";
import * as path from "path";
import { GameConfig, RomInfo } from "@ai-gen-reverser/contracts/types.js";
import { WorkspaceTool } from "../tools/workspace-tool.js";
import { RomParserTool } from "../tools/rom-parser-tool.js";
import { getWorkspaceRoot, resolveInsideWorkspace } from "@ai-gen-reverser/contracts/node/path-guard.js";
import { messageBus } from "../core/message-bus.js";
import { sharedContext } from "../core/shared-context.js";
import { renderHeaderMarkdown } from "../core/report-renderer.js";

export function slugifyGameName(value: string): string {
  const slug = value
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "game";
}

function normalizePathForMatch(value: string): string {
  return value.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
}

async function loadGameConfigs(workspaceRoot: string): Promise<GameConfig[]> {
  const configDir = path.join(workspaceRoot, "games-configs");
  try {
    const entries = await fs.readdir(configDir, { withFileTypes: true });
    const configs: GameConfig[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      try {
        const raw = await fs.readFile(path.join(configDir, entry.name), "utf-8");
        const parsed = JSON.parse(raw) as Partial<GameConfig>;
        if (typeof parsed.id === "string" && typeof parsed.romFile === "string") {
          configs.push(parsed as GameConfig);
        }
      } catch {
        messageBus.log("RomInspector", "warn", `Не удалось прочитать конфиг игры: ${entry.name}`);
      }
    }
    return configs;
  } catch {
    return [];
  }
}

export function configMatchesRom(config: GameConfig, workspaceRoot: string, absRomPath: string): boolean {
  const romsRoot = path.join(workspaceRoot, "roms");
  const candidates = [
    path.relative(workspaceRoot, absRomPath),
    path.relative(romsRoot, absRomPath),
    path.basename(absRomPath),
  ].map(normalizePathForMatch);
  const romFile = normalizePathForMatch(config.romFile);
  return candidates.some((candidate) => candidate === romFile || candidate.endsWith(`/${romFile}`));
}

export function findMatchingConfig(
  configs: GameConfig[],
  workspaceRoot: string,
  absRomPath: string,
): GameConfig | undefined {
  return configs.find((config) => configMatchesRom(config, workspaceRoot, absRomPath));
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
    const configs = await loadGameConfigs(workspaceRoot);
    const gameConfig = findMatchingConfig(configs, workspaceRoot, absRomPath);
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
