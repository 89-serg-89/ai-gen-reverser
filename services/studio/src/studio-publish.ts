// Этап 13.7: контракт внедряемого сервиса публикации/экспорта проекта Studio.
// Studio не импортирует Builder (граница монорепозитория): сборку web-релиза и
// запись project-export.json выполняет внедрённый из CLI-слоя сервис.
// Этап 15.4: публикация по умолчанию — проект-ремейк (remake-project) без
// производных ROM; сборка из своего ROM (own-rom-build) запрашивается явно.

import type { LegalBuildDeclaration } from "@ai-gen-reverser/contracts/legal-contour.js";

export const STUDIO_PUBLISH_MODES = ["remake-project", "own-rom-build"] as const;
export type StudioPublishMode = (typeof STUDIO_PUBLISH_MODES)[number];

export interface StudioPublishRequest {
  game: string;
  workspaceRoot: string;
  extractedRoot: string;
  /** Этап 15.4: правовой режим web-сборки (по умолчанию remake-project). */
  mode?: StudioPublishMode;
}

export interface StudioPublishBuildOutcome {
  game: string;
  /** Путь к итоговому pack.json относительно workspace (POSIX). */
  packPath: string;
  /** Путь к base.json относительно workspace (POSIX). */
  basePath: string;
  /** Путь к project.json относительно workspace (POSIX), если проект хранится в файле. */
  projectPath?: string;
  /** Каталог web-сборки относительно workspace (POSIX). */
  outputDir: string;
  /** Путь к index.html относительно workspace (POSIX). */
  indexPath: string;
  /** Путь к runtime.js относительно workspace (POSIX). */
  runtimePath: string;
  /** Путь к build.json относительно workspace (POSIX). */
  manifestPath: string;
  /** Манифест web-сборки (build.json). */
  manifest: Record<string, unknown>;
  /** Этап 15.4: декларация правового контура сборки (если доступна). */
  legal?: LegalBuildDeclaration;
  warnings: string[];
}

export interface StudioProjectExportOutcome {
  game: string;
  /** Путь к экспортированному JSON относительно workspace (POSIX). */
  exportPath: string;
  /** Путь к экспортированному JSON относительно каталога игры (для /raw/<game>/...), если внутри игры. */
  relativePath?: string;
  bytes: number;
  sha256: string;
  layers: number;
  changes: number;
  projectContentHash: string;
  warnings: string[];
}

export interface StudioPublishService {
  build(request: StudioPublishRequest): Promise<StudioPublishBuildOutcome>;
  exportProject(request: StudioPublishRequest): Promise<StudioProjectExportOutcome>;
}
