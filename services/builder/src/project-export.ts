// Этап 13.7: экспорт Project (JSON-слои) отдельно от Base Pack.
// Пишет versioned JSON-документ `project-export` v1 в workspace/extracted/<game>/remake/project-export.json
// (или явный --output внутри workspace/extracted): только слои/политику/происхождение,
// без байтов базовых ассетов, ROM-образа и base.json.

import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { parseBasePack, type BasePack } from "@ai-gen-reverser/contracts/base-pack.js";
import {
  buildProjectExport,
  parseProjectExportJson,
  stringifyProjectExport,
  type ProjectExport,
} from "@ai-gen-reverser/contracts/project-export.js";
import {
  checkProjectBase,
  createProjectForBase,
  parseProject,
  parseProjectJson,
  type Project,
} from "@ai-gen-reverser/contracts/project.js";
import { getWorkspaceRoot, isInside, resolveRealPath } from "@ai-gen-reverser/contracts/node/path-guard.js";

export interface ProjectExportOptions {
  /** id игры (каталог workspace/extracted/<game>); без него выбирается игра с project.json/base. */
  game?: string;
  /** Корень workspace (по умолчанию getWorkspaceRoot()). */
  workspaceRoot?: string;
  /** Явный путь к JSON проекта (абсолютный или относительно workspaceRoot). */
  projectPath?: string;
  /** Путь результата (абсолютный или относительно workspaceRoot); только внутри workspace/extracted. */
  outputPath?: string;
}

export interface ProjectExportResult {
  game: string;
  /** Экспортированные JSON-слои (без базы). */
  exported: ProjectExport;
  project: Project;
  /** Путь к экспорту относительно workspace (POSIX). */
  exportPath: string;
  /** Абсолютный путь к экспорту. */
  absoluteExportPath: string;
  bytes: number;
  sha256: string;
  layers: number;
  changes: number;
  warnings: string[];
}

const identifierPattern = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function sha256(buffer: Buffer): string {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function toPosix(pathValue: string): string {
  return pathValue.split(path.sep).join("/");
}

async function resolveGameDir(
  extractedRoot: string,
  requested: string | undefined,
): Promise<{ game: string; gameDirAbs: string }> {
  let game = requested?.trim();
  if (game !== undefined && game.length > 0) {
    if (!identifierPattern.test(game)) {
      throw new Error(`Invalid game id: '${requested}' (letters, digits, '.', '_' or '-' only)`);
    }
  } else {
    const candidates: string[] = [];
    if (fs.existsSync(extractedRoot)) {
      for (const entry of fs.readdirSync(extractedRoot, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
        const dir = path.join(extractedRoot, entry.name);
        if (
          fs.existsSync(path.join(dir, "remake", "project.json")) ||
          fs.existsSync(path.join(dir, "remake", "base", "base.json"))
        ) {
          candidates.push(entry.name);
        }
      }
    }
    candidates.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    if (candidates.length === 0) {
      throw new Error(
        "No extracted game with remake/project.json or base pack found; run full-reverse/remake first or pass game id.",
      );
    }
    if (candidates.length > 1) {
      throw new Error(
        `Multiple extracted games found (${candidates.join(", ")}); specify game id, e.g. 'export-project ${candidates[0]}'.`,
      );
    }
    game = candidates[0];
  }

  const gameDirAbs = path.resolve(extractedRoot, game);
  if (!isInside(extractedRoot, gameDirAbs) || gameDirAbs === extractedRoot) {
    throw new Error(`Game directory escapes workspace/extracted: ${game}`);
  }
  if (!fs.existsSync(gameDirAbs) || !fs.statSync(gameDirAbs).isDirectory()) {
    throw new Error(`Extracted game directory not found: workspace/extracted/${game}`);
  }
  const realExtracted = await resolveRealPath(extractedRoot);
  const realGame = await resolveRealPath(gameDirAbs);
  if (!isInside(realExtracted, realGame) || realGame === realExtracted) {
    throw new Error(`Game directory escapes workspace/extracted via symlink: ${game}`);
  }
  return { game, gameDirAbs };
}

/**
 * Экспортирует Project (JSON-слои) отдельно от Base Pack.
 * База не копируется и не изменяется; в документ попадает только ссылка `base` (game/contentHash).
 * Если дефолтный project.json отсутствует, но есть base.json, экспортируется пустой проект для этой базы.
 */
export async function exportProject(options: ProjectExportOptions = {}): Promise<ProjectExportResult> {
  const workspaceRoot = path.resolve(options.workspaceRoot ?? getWorkspaceRoot());
  const extractedRootAbs = path.join(workspaceRoot, "extracted");
  const { game, gameDirAbs } = await resolveGameDir(extractedRootAbs, options.game);
  const warnings: string[] = [];

  const basePathAbs = path.join(gameDirAbs, "remake", "base", "base.json");
  let base: BasePack | undefined;
  if (fs.existsSync(basePathAbs) && fs.statSync(basePathAbs).isFile()) {
    try {
      const realBase = await resolveRealPath(basePathAbs);
      if (!isInside(await resolveRealPath(extractedRootAbs), realBase)) {
        warnings.push("remake/base/base.json escapes workspace/extracted via symlink; base reference skipped");
      } else {
        base = parseBasePack(JSON.parse(fs.readFileSync(basePathAbs, "utf-8")));
      }
    } catch (error) {
      warnings.push(
        `remake/base/base.json is invalid (${error instanceof Error ? error.message : String(error)}); base reference skipped`,
      );
    }
  }

  let project: Project;
  if (options.projectPath !== undefined) {
    if (typeof options.projectPath !== "string" || options.projectPath.trim().length === 0) {
      throw new Error("Project path is required");
    }
    const candidate = path.isAbsolute(options.projectPath)
      ? path.resolve(options.projectPath)
      : path.resolve(workspaceRoot, options.projectPath);
    if (candidate === workspaceRoot || !isInside(workspaceRoot, candidate)) {
      throw new Error(`Project path must be inside workspace: ${options.projectPath}`);
    }
    if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) {
      throw new Error(`Project file not found: ${options.projectPath}`);
    }
    const realWorkspace = await resolveRealPath(workspaceRoot);
    const realProject = await resolveRealPath(candidate);
    if (!isInside(realWorkspace, realProject) || realProject === realWorkspace) {
      throw new Error(`Project path escapes workspace via symlink: ${options.projectPath}`);
    }
    project = parseProjectJson(fs.readFileSync(candidate, "utf-8"));
  } else {
    const defaultProjectAbs = path.join(gameDirAbs, "remake", "project.json");
    if (fs.existsSync(defaultProjectAbs) && fs.statSync(defaultProjectAbs).isFile()) {
      const realProject = await resolveRealPath(defaultProjectAbs);
      if (!isInside(await resolveRealPath(extractedRootAbs), realProject)) {
        throw new Error("Project file escapes workspace/extracted via symlink: remake/project.json");
      }
      project = parseProjectJson(fs.readFileSync(defaultProjectAbs, "utf-8"));
    } else if (base !== undefined) {
      project = createProjectForBase(base, {
        id: `project-${game}`,
        name: `${base.title ?? game} Project`,
        provenance: {
          source: "extractor",
          tool: "export-project",
          baseContentHash: base.contentHash,
        },
      });
      warnings.push(
        "remake/project.json not found; exported an empty project for the current base pack",
      );
    } else {
      throw new Error(
        `Project not found for '${game}': expected extracted/${game}/remake/project.json (or base base.json)`,
      );
    }
  }

  if (project.game !== game) {
    throw new Error(`Project '${project.id}' belongs to game '${project.game}', expected '${game}'`);
  }
  if (base !== undefined && !checkProjectBase(project, base).compatible) {
    warnings.push(
      `Project targets base ${project.base.contentHash.slice(0, 12)} but current base is ${base.contentHash.slice(0, 12)}; exported layers unchanged (rebase required before build)`,
    );
  }

  const exported = buildProjectExport(parseProject(project));
  const exportBuffer = Buffer.from(stringifyProjectExport(exported), "utf-8");

  const defaultOutputAbs = path.join(gameDirAbs, "remake", "project-export.json");
  const outputAbs =
    options.outputPath === undefined
      ? defaultOutputAbs
      : path.isAbsolute(options.outputPath)
        ? path.resolve(options.outputPath)
        : path.resolve(workspaceRoot, options.outputPath);
  if (outputAbs === extractedRootAbs || !isInside(extractedRootAbs, outputAbs)) {
    throw new Error(`Project export output must be inside workspace/extracted: ${options.outputPath ?? outputAbs}`);
  }
  const realExtractedRoot = await resolveRealPath(extractedRootAbs);
  const realOutput = await resolveRealPath(outputAbs);
  if (!isInside(realExtractedRoot, realOutput) || realOutput === realExtractedRoot) {
    throw new Error(
      `Refusing to write project export through symlink outside workspace/extracted: ${options.outputPath ?? outputAbs}`,
    );
  }
  if (!isInside(gameDirAbs, outputAbs) && options.outputPath === undefined) {
    throw new Error(`Refusing to write project export outside game directory: ${outputAbs}`);
  }
  // Защита от перезаписи производных артефактов сборки/базы (лексически и через realpath/symlink).
  const canonicalExisting = (candidate: string): string => {
    const resolved = path.resolve(candidate);
    try {
      // .native раскрывает 8.3-короткие имена (RUNNER~1 → runneradmin), как и async resolveRealPath.
      return fs.existsSync(resolved) ? fs.realpathSync.native(resolved) : resolved;
    } catch {
      return resolved;
    }
  };
  const protectedRelativePaths = [
    ["remake", "project.json"],
    ["remake", "pack.json"],
    ["remake", "base", "base.json"],
    ["manifest.json"],
    ["report.md"],
  ];
  const protectedPaths = new Set<string>();
  const protectedBaseDirs: string[] = [];
  const gameDirVariants = new Set([path.resolve(gameDirAbs), canonicalExisting(gameDirAbs)]);
  for (const baseDir of gameDirVariants) {
    for (const segments of protectedRelativePaths) {
      const candidate = path.join(baseDir, ...segments);
      protectedPaths.add(path.resolve(candidate));
      protectedPaths.add(canonicalExisting(candidate));
    }
    const baseDirCandidate = path.join(baseDir, "remake", "base");
    protectedBaseDirs.push(path.resolve(baseDirCandidate), canonicalExisting(baseDirCandidate));
  }
  const outputVariants = [path.resolve(outputAbs), path.resolve(realOutput)];
  if (
    outputVariants.some(
      (candidate) =>
        protectedPaths.has(candidate) ||
        protectedBaseDirs.some(
          (dir) => candidate === dir || isInside(dir, candidate),
        ),
    )
  ) {
    throw new Error(`Refusing to overwrite protected file with project export: ${options.outputPath ?? outputAbs}`);
  }

  fs.mkdirSync(path.dirname(outputAbs), { recursive: true });
  fs.writeFileSync(outputAbs, exportBuffer);
  // Защита от подмены содержимого/формата: читаем записанный файл тем же парсером.
  parseProjectExportJson(fs.readFileSync(outputAbs, "utf-8"));

  const activeLayers = exported.project.layers.filter((layer) => layer.enabled);
  return {
    game,
    exported,
    project: exported.project,
    exportPath: toPosix(path.relative(workspaceRoot, outputAbs)),
    absoluteExportPath: outputAbs,
    bytes: exportBuffer.length,
    sha256: sha256(exportBuffer),
    layers: activeLayers.length,
    changes: activeLayers.reduce((sum, layer) => sum + layer.changes.length, 0),
    warnings,
  };
}
