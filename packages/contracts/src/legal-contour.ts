// Этап 15.4: правовой контур (ROM и производные — только локально; публикуется
// проект-ремейк или пользовательская сборка из своего ROM).
// Браузерно-безопасный модуль: zod-схемы, классификация и чистые проверки
// декларации сборки/отчёта `legal-contour` v1, без Node-builtins.

import { z } from "zod";
import { CONTENT_HASH_PATTERN, canonicalJson, sha256Hex } from "./content-hash.js";

export const LEGAL_CONTOUR_FORMAT = "legal-contour" as const;
export const LEGAL_CONTOUR_SCHEMA_VERSION = 1 as const;
export const LEGAL_CONTOUR_GENERATOR = "ai-gen-reverser/legal-contour" as const;

export const LEGAL_CONTOUR_MAX_GAMES = 10_000;
export const LEGAL_CONTOUR_MAX_PUBLICATIONS = 32;
export const LEGAL_CONTOUR_MAX_CATEGORIES = 16;
export const LEGAL_CONTOUR_MAX_VIOLATIONS = 64;
export const LEGAL_CONTOUR_MAX_WARNINGS = 64;
export const LEGAL_CONTOUR_MAX_REPORT_JSON_CHARS = 32 * 1024 * 1024;

export const LEGAL_STORAGE_SCOPES = ["local-only", "publishable"] as const;
export type LegalStorageScope = (typeof LEGAL_STORAGE_SCOPES)[number];

export const LEGAL_ARTIFACT_CATEGORIES = [
  "extracted",
  "remake-base",
  "exact-core",
  "remake-pack",
  "project-export",
  "web-build",
  "other",
] as const;
export type LegalArtifactCategory = (typeof LEGAL_ARTIFACT_CATEGORIES)[number];

export const LEGAL_BUILD_PUBLICATIONS = ["local-build", "remake-project", "own-rom-build"] as const;
export type LegalBuildPublication = (typeof LEGAL_BUILD_PUBLICATIONS)[number];

export const LEGAL_LOCAL_ONLY_NOTICE =
  "Локальная сборка: ROM и производные (Base Pack, точное ядро, ROM-образ, рекомпилированный код) хранятся только локально и не публикуются.";
export const LEGAL_REMAKE_PROJECT_NOTICE =
  "Публикуемая сборка проекта-ремейка: без ROM-образа, точного ядра и рекомпилированного кода.";
export const LEGAL_OWN_ROM_ATTESTATION =
  "Сборка содержит производные моего собственного ROM и публикуется как пользовательская сборка из своего ROM.";

export class LegalContourValidationError extends Error {
  readonly issues: string[];

  constructor(issues: string[]) {
    super(`Invalid legal contour document: ${issues.join("; ")}`);
    this.name = "LegalContourValidationError";
    this.issues = issues;
  }
}

const noticeSchema = z.string().min(1).max(400);
const violationTextSchema = z.string().min(1).max(512);
const gameSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/, "invalid game id");
const relativePathSchema = z
  .string()
  .min(1)
  .max(512)
  .refine(
    (value) =>
      !value.includes("\\") &&
      !value.includes("\0") &&
      !/^[a-zA-Z]:/.test(value) &&
      !value.startsWith("/") &&
      !/[\u0000-\u001f\u007f]/.test(value) &&
      value.split("/").every((segment) => segment.length > 0 && segment !== "." && segment !== ".."),
    "expected safe relative POSIX path",
  );

const legalOwnRomAttestationSchema = z
  .object({
    declared: z.literal(true),
    statement: z.literal(LEGAL_OWN_ROM_ATTESTATION),
  })
  .strict();

export const legalBuildDeclarationSchema = z
  .object({
    publication: z.enum(LEGAL_BUILD_PUBLICATIONS),
    scope: z.enum(LEGAL_STORAGE_SCOPES),
    containsRomDerivatives: z.boolean(),
    containsRomImage: z.boolean(),
    containsRecompiledCore: z.boolean(),
    nativeScenes: z.number().int().min(0).max(1024),
    notice: noticeSchema,
    ownRomAttestation: legalOwnRomAttestationSchema.optional(),
  })
  .strict();

export type LegalBuildDeclaration = z.output<typeof legalBuildDeclarationSchema>;
export type LegalOwnRomAttestation = z.output<typeof legalOwnRomAttestationSchema>;

export interface EvaluateLegalBuildInput {
  publication: LegalBuildPublication;
  hasNativeScene: boolean;
  /** Сколько base-only core-ассетов (WASM/ROM-образ/манифесты) реально встроено в сборку. */
  baseCoreAssets: number;
  /** Встроен ли ROM-образ `program.linked.rom`. */
  containsRomImage: boolean;
}

export interface EvaluateLegalBuildResult {
  declaration: LegalBuildDeclaration;
  violations: string[];
}

/**
 * Чистая юридическая классификация web-сборки. `remake-project` не может содержать
 * native-сцены/exact-core/ROM-образ; `own-rom-build` — явная пользовательская сборка
 * из своего ROM с зафиксированной декларацией; `local-build` — только локально.
 */
export function evaluateLegalBuildDeclaration(input: EvaluateLegalBuildInput): EvaluateLegalBuildResult {
  const violations: string[] = [];
  const hasCore = input.baseCoreAssets > 0 || input.hasNativeScene;
  const publication = input.publication;
  let scope: LegalStorageScope;
  let notice: string;
  if (publication === "remake-project") {
    scope = "publishable";
    notice = LEGAL_REMAKE_PROJECT_NOTICE;
    if (input.hasNativeScene) {
      violations.push(
        "remake-project publication cannot contain native scenes or exact-core (disable remake.native or use own-rom-build)",
      );
    }
    if (input.baseCoreAssets > 0) {
      violations.push(
        "remake-project publication cannot embed base core assets (recompiled code or ROM image)",
      );
    }
  } else if (publication === "own-rom-build") {
    scope = "publishable";
    notice = LEGAL_OWN_ROM_ATTESTATION;
  } else {
    scope = "local-only";
    notice = LEGAL_LOCAL_ONLY_NOTICE;
  }
  const declaration: LegalBuildDeclaration = {
    publication,
    scope,
    // own-rom-build всегда attestation о производных собственного ROM, даже если native-сцена не встроена.
    containsRomDerivatives: hasCore || publication === "own-rom-build",
    containsRomImage: hasCore && input.containsRomImage,
    containsRecompiledCore: hasCore,
    nativeScenes: input.hasNativeScene ? 1 : 0,
    notice,
    ...(publication === "own-rom-build"
      ? { ownRomAttestation: { declared: true as const, statement: LEGAL_OWN_ROM_ATTESTATION } }
      : {}),
  };
  return { declaration, violations };
}

export function validateLegalBuildDeclaration(input: unknown): LegalBuildDeclaration {
  const parsed = legalBuildDeclarationSchema.safeParse(input);
  if (!parsed.success) {
    throw new LegalContourValidationError(
      parsed.error.issues.map((issue) => {
        const path = issue.path.length > 0 ? issue.path.join(".") : "(root)";
        return `${path}: ${issue.message}`;
      }),
    );
  }
  const declaration = parsed.data;
  const issues: string[] = [];
  if (declaration.publication === "local-build" && declaration.scope !== "local-only") {
    issues.push("publication local-build requires scope local-only");
  }
  if (declaration.publication !== "local-build" && declaration.scope !== "publishable") {
    issues.push(`publication ${declaration.publication} requires scope publishable`);
  }
  if (declaration.publication === "own-rom-build" && declaration.ownRomAttestation === undefined) {
    issues.push("publication own-rom-build requires ownRomAttestation");
  }
  if (declaration.publication !== "own-rom-build" && declaration.ownRomAttestation !== undefined) {
    issues.push("ownRomAttestation is only allowed for publication own-rom-build");
  }
  if (declaration.publication === "remake-project" && declaration.containsRomDerivatives) {
    issues.push("publication remake-project cannot contain ROM derivatives");
  }
  if (!declaration.containsRomDerivatives && (declaration.containsRomImage || declaration.containsRecompiledCore)) {
    issues.push("containsRomImage/containsRecompiledCore require containsRomDerivatives");
  }
  if (declaration.nativeScenes > 0 && !declaration.containsRomDerivatives) {
    issues.push("nativeScenes require containsRomDerivatives");
  }
  if (declaration.publication === "remake-project" && declaration.nativeScenes > 0) {
    issues.push("publication remake-project cannot contain native scenes");
  }
  if (issues.length > 0) throw new LegalContourValidationError(issues);
  return declaration;
}

const artifactTotalsSchema = z
  .object({
    total: z.number().int().min(0),
    localOnlyFiles: z.number().int().min(0),
    localOnlyBytes: z.number().int().min(0),
    publishableFiles: z.number().int().min(0),
    publishableBytes: z.number().int().min(0),
  })
  .strict();

const categorySummarySchema = z
  .object({
    category: z.enum(LEGAL_ARTIFACT_CATEGORIES),
    scope: z.enum(LEGAL_STORAGE_SCOPES),
    files: z.number().int().min(0),
    bytes: z.number().int().min(0),
  })
  .strict();

const publicationSchema = z
  .object({
    kind: z.literal("web-build"),
    path: relativePathSchema,
    publication: z.enum(LEGAL_BUILD_PUBLICATIONS),
    scope: z.enum(LEGAL_STORAGE_SCOPES),
    containsRomDerivatives: z.boolean(),
    containsRomImage: z.boolean(),
    containsRecompiledCore: z.boolean(),
    nativeScenes: z.number().int().min(0).max(1024),
    ownRomAttestation: z.boolean(),
    violations: z.array(violationTextSchema).max(16),
  })
  .strict();
export type LegalContourPublication = z.output<typeof publicationSchema>;

const gameReportSchema = z
  .object({
    game: gameSchema,
    artifacts: artifactTotalsSchema,
    categories: z.array(categorySummarySchema).max(LEGAL_CONTOUR_MAX_CATEGORIES),
    publications: z.array(publicationSchema).max(LEGAL_CONTOUR_MAX_PUBLICATIONS),
    violations: z.array(violationTextSchema).max(LEGAL_CONTOUR_MAX_VIOLATIONS),
    warnings: z.array(violationTextSchema).max(LEGAL_CONTOUR_MAX_WARNINGS),
  })
  .strict();
export type LegalContourGameReport = z.output<typeof gameReportSchema>;

export const legalContourReportSchema = z
  .object({
    format: z.literal(LEGAL_CONTOUR_FORMAT),
    schemaVersion: z.literal(LEGAL_CONTOUR_SCHEMA_VERSION),
    generator: z.literal(LEGAL_CONTOUR_GENERATOR),
    roms: z
      .object({
        path: z.literal("workspace/roms"),
        scope: z.literal("local-only"),
        files: z.number().int().min(0),
        bytes: z.number().int().min(0),
      })
      .strict(),
    games: z.array(gameReportSchema).max(LEGAL_CONTOUR_MAX_GAMES),
    summary: z
      .object({
        games: z.number().int().min(0),
        files: z.number().int().min(0),
        localOnlyFiles: z.number().int().min(0),
        publishableFiles: z.number().int().min(0),
        publications: z.number().int().min(0),
        localOnlyPublications: z.number().int().min(0),
        publishablePublications: z.number().int().min(0),
        violations: z.number().int().min(0),
      })
      .strict(),
    ok: z.boolean(),
    warnings: z.array(violationTextSchema).max(LEGAL_CONTOUR_MAX_WARNINGS),
    contentHash: z.string().regex(CONTENT_HASH_PATTERN, "expected lowercase hex sha256 contentHash"),
  })
  .strict();

export type LegalContourReport = z.output<typeof legalContourReportSchema>;

export function computeLegalContourReportHash(
  report: Omit<LegalContourReport, "contentHash"> | LegalContourReport,
): string {
  const { contentHash: _ignored, ...rest } = report as LegalContourReport;
  return sha256Hex(canonicalJson(rest));
}

export interface LegalContourValidationSuccess {
  success: true;
  report: LegalContourReport;
}

export interface LegalContourValidationFailure {
  success: false;
  errors: string[];
}

export type LegalContourValidationResult =
  | LegalContourValidationSuccess
  | LegalContourValidationFailure;

function formatIssues(issues: readonly { path: readonly PropertyKey[]; message: string }[]): string[] {
  return issues.slice(0, 25).map((issue) => {
    const path = issue.path.length > 0 ? issue.path.join(".") : "(root)";
    return `${path}: ${issue.message}`;
  });
}

export function validateLegalContourReport(input: unknown): LegalContourValidationResult {
  const parsed = legalContourReportSchema.safeParse(input);
  if (!parsed.success) return { success: false, errors: formatIssues(parsed.error.issues) };
  const report = parsed.data;
  const errors: string[] = [];
  const expectedHash = computeLegalContourReportHash(report);
  if (report.contentHash !== expectedHash) {
    errors.push("contentHash: does not match canonical document content");
  }
  let files = 0;
  let localOnlyFiles = 0;
  let publishableFiles = 0;
  let publications = 0;
  let localOnlyPublications = 0;
  let publishablePublications = 0;
  let violations = 0;
  for (const game of report.games) {
    files += game.artifacts.total;
    localOnlyFiles += game.artifacts.localOnlyFiles;
    publishableFiles += game.artifacts.publishableFiles;
    if (game.artifacts.localOnlyFiles + game.artifacts.publishableFiles !== game.artifacts.total) {
      errors.push(`games.${game.game}.artifacts: scope file counts do not sum to total`);
    }
    const categoryFiles = game.categories.reduce((sum, entry) => sum + entry.files, 0);
    if (categoryFiles !== game.artifacts.total) {
      errors.push(`games.${game.game}.categories: file counts do not sum to artifacts.total`);
    }
    for (const publication of game.publications) {
      publications += 1;
      if (publication.scope === "local-only") localOnlyPublications += 1;
      else publishablePublications += 1;
      violations += publication.violations.length;
    }
    violations += game.violations.length;
  }
  const summary = report.summary;
  if (summary.games !== report.games.length) errors.push("summary.games: mismatch");
  if (summary.files !== files) errors.push("summary.files: mismatch");
  if (summary.localOnlyFiles !== localOnlyFiles) errors.push("summary.localOnlyFiles: mismatch");
  if (summary.publishableFiles !== publishableFiles) errors.push("summary.publishableFiles: mismatch");
  if (summary.publications !== publications) errors.push("summary.publications: mismatch");
  if (summary.localOnlyPublications !== localOnlyPublications) {
    errors.push("summary.localOnlyPublications: mismatch");
  }
  if (summary.publishablePublications !== publishablePublications) {
    errors.push("summary.publishablePublications: mismatch");
  }
  if (summary.violations !== violations) errors.push("summary.violations: mismatch");
  if (report.ok !== (violations === 0)) errors.push("ok: must reflect absence of violations");
  if (errors.length > 0) return { success: false, errors };
  return { success: true, report };
}

export function parseLegalContourReport(input: unknown): LegalContourReport {
  const result = validateLegalContourReport(input);
  if (!result.success) throw new LegalContourValidationError(result.errors);
  return result.report;
}

export function parseLegalContourReportJson(text: string): LegalContourReport {
  if (typeof text !== "string") {
    throw new LegalContourValidationError(["expected JSON text string"]);
  }
  if (text.length > LEGAL_CONTOUR_MAX_REPORT_JSON_CHARS) {
    throw new LegalContourValidationError([
      `JSON document exceeds maximum size of ${LEGAL_CONTOUR_MAX_REPORT_JSON_CHARS} characters`,
    ]);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new LegalContourValidationError([
      `JSON parse error: ${error instanceof Error ? error.message : String(error)}`,
    ]);
  }
  return parseLegalContourReport(parsed);
}

export function stringifyLegalContourReport(report: LegalContourReport): string {
  return `${JSON.stringify(parseLegalContourReport(report), null, 2)}\n`;
}
