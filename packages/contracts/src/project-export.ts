// Этап 13.7: экспортируемый проект (JSON-слои) отдельно от Base Pack.
// Документ содержит только Project (слои/политику конфликтов/происхождение),
// без байтов базовых ассетов, ROM-образа и самой Base Pack.

import { z } from "zod";
import { BASE_PACK_SCHEMA_VERSION } from "./base-pack.js";
import { CONTENT_HASH_PATTERN } from "./content-hash.js";
import { parseProject, type Project } from "./project.js";

export const PROJECT_EXPORT_FORMAT = "project-export" as const;
export const PROJECT_EXPORT_SCHEMA_VERSION = 1 as const;

export interface ProjectExport {
  format: typeof PROJECT_EXPORT_FORMAT;
  schemaVersion: typeof PROJECT_EXPORT_SCHEMA_VERSION;
  /** Игра, к которой относятся слои проекта. */
  game: string;
  /** Ссылка на базу, поверх которой применяется проект (только идентификатор, без ассетов). */
  base: Project["base"];
  /** Явно фиксирует: байты базы и ROM-образ в экспорт не входят. */
  includes: {
    baseAssets: false;
    romImage: false;
  };
  /** Полный Project с JSON-слоями (assets/data/bindings/hooks/overrides/patches/new). */
  project: Project;
}

export interface ProjectExportValidationSuccess {
  success: true;
  exported: ProjectExport;
}

export interface ProjectExportValidationFailure {
  success: false;
  errors: string[];
}

export type ProjectExportValidationResult =
  | ProjectExportValidationSuccess
  | ProjectExportValidationFailure;

export class ProjectExportValidationError extends Error {
  readonly issues: string[];

  constructor(issues: string[]) {
    super(`Invalid project export: ${issues.join("; ")}`);
    this.name = "ProjectExportValidationError";
    this.issues = issues;
  }
}

const exportedBaseReferenceSchema = z
  .object({
    schemaVersion: z.literal(BASE_PACK_SCHEMA_VERSION),
    game: z.string().min(1).max(128),
    contentHash: z.string().regex(CONTENT_HASH_PATTERN, "expected lowercase hex sha256 contentHash"),
    title: z.string().min(1).optional(),
  })
  .strict();

const projectExportEnvelopeSchema = z
  .object({
    format: z.literal(PROJECT_EXPORT_FORMAT),
    schemaVersion: z.literal(PROJECT_EXPORT_SCHEMA_VERSION),
    game: z.string().min(1).max(128),
    base: exportedBaseReferenceSchema,
    includes: z
      .object({
        baseAssets: z.literal(false),
        romImage: z.literal(false),
      })
      .strict(),
    project: z.unknown(),
  })
  .strict();

/** Строит экспортируемый документ из валидного Project. */
export function buildProjectExport(project: Project): ProjectExport {
  return {
    format: PROJECT_EXPORT_FORMAT,
    schemaVersion: PROJECT_EXPORT_SCHEMA_VERSION,
    game: project.game,
    base: {
      schemaVersion: project.base.schemaVersion,
      game: project.base.game,
      contentHash: project.base.contentHash,
      ...(project.base.title !== undefined ? { title: project.base.title } : {}),
    },
    includes: { baseAssets: false, romImage: false },
    project,
  };
}

/** Валидирует экспортированный проект: оболочку, вложенный Project и согласованность ссылки на базу. */
export function validateProjectExport(input: unknown): ProjectExportValidationResult {
  const parsed = projectExportEnvelopeSchema.safeParse(input);
  if (!parsed.success) {
    return {
      success: false,
      errors: parsed.error.issues.map((issue) => {
        const path = issue.path.length > 0 ? issue.path.join(".") : "(root)";
        return `${path}: ${issue.message}`;
      }),
    };
  }
  const errors: string[] = [];
  let project: Project;
  try {
    project = parseProject(parsed.data.project);
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
    return { success: false, errors };
  }
  const base: Record<string, unknown> = parsed.data.base;
  if (base.game !== project.base.game || base.game !== project.game) {
    errors.push(
      `base.game: expected '${project.game}', got '${String(base.game)}'`,
    );
  }
  if (base.contentHash !== project.base.contentHash) {
    errors.push("base.contentHash: does not match project.base.contentHash");
  }
  if (base.schemaVersion !== project.base.schemaVersion) {
    errors.push("base.schemaVersion: does not match project.base.schemaVersion");
  }
  if (base.title !== project.base.title) {
    errors.push("base.title: does not match project.base.title");
  }
  if (parsed.data.game !== project.game) {
    errors.push(`game: expected '${project.game}', got '${parsed.data.game}'`);
  }
  if (errors.length > 0) return { success: false, errors };
  return {
    success: true,
    exported: {
      format: PROJECT_EXPORT_FORMAT,
      schemaVersion: PROJECT_EXPORT_SCHEMA_VERSION,
      game: project.game,
      base: {
        schemaVersion: project.base.schemaVersion,
        game: project.base.game,
        contentHash: project.base.contentHash,
        ...(project.base.title !== undefined ? { title: project.base.title } : {}),
      },
      includes: { baseAssets: false, romImage: false },
      project,
    },
  };
}

export function parseProjectExport(input: unknown): ProjectExport {
  const result = validateProjectExport(input);
  if (!result.success) throw new ProjectExportValidationError(result.errors);
  return result.exported;
}

export function parseProjectExportJson(text: string): ProjectExport {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new ProjectExportValidationError([
      `JSON parse error: ${error instanceof Error ? error.message : String(error)}`,
    ]);
  }
  return parseProjectExport(parsed);
}

/** Детерминированная сериализация экспортированного проекта (2 пробела + завершающий перевод строки). */
export function stringifyProjectExport(exported: ProjectExport): string {
  return `${JSON.stringify(parseProjectExport(exported), null, 2)}\n`;
}
