// Этап 15.4: движок правового контура.
// Сканирует workspace/extracted/<game>/ и workspace/roms/ без symlink-обхода,
// классифицирует артефакты (local-only / publishable), проверяет декларации
// `remake/web/build.json` (проект-ремейк / сборка из своего ROM) и строит
// валидированный отчёт `legal-contour` v1.

import type { Stats } from "fs";
import * as fs from "fs/promises";
import * as path from "path";
import {
  LEGAL_CONTOUR_GENERATOR,
  LEGAL_CONTOUR_MAX_CATEGORIES,
  LEGAL_CONTOUR_MAX_GAMES,
  LEGAL_CONTOUR_MAX_PUBLICATIONS,
  LEGAL_CONTOUR_MAX_VIOLATIONS,
  LEGAL_CONTOUR_MAX_WARNINGS,
  LEGAL_CONTOUR_FORMAT,
  LEGAL_CONTOUR_SCHEMA_VERSION,
  LEGAL_LOCAL_ONLY_NOTICE,
  LEGAL_REMAKE_PROJECT_NOTICE,
  computeLegalContourReportHash,
  legalBuildDeclarationSchema,
  validateLegalBuildDeclaration,
  validateLegalContourReport,
  type LegalArtifactCategory,
  type LegalBuildDeclaration,
  type LegalContourGameReport,
  type LegalContourPublication,
  type LegalContourReport,
  type LegalStorageScope,
} from "@ai-gen-reverser/contracts/legal-contour.js";

export const LEGAL_CONTOUR_MAX_TREE_DEPTH = 32;
export const LEGAL_CONTOUR_MAX_TREE_ENTRIES = 200_000;
export const LEGAL_CONTOUR_MAX_BUILD_MANIFEST_BYTES = 1024 * 1024;
const GAME_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const ROM_EXTENSIONS = /\.(?:gen|bin|md|smd)$/i;

/** Убирает управляющие символы и ограничивает длину текста нарушения/предупреждения. */
function sanitizeContourText(value: string, maxLength: number): string {
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return (cleaned.length > 0 ? cleaned : "invalid").slice(0, maxLength);
}

export class LegalContourError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LegalContourError";
  }
}

export interface LegalArtifactClassification {
  category: LegalArtifactCategory;
  scope: LegalStorageScope;
}

/**
 * Классификация файла extracted/<game>/ по пути (без чтения содержимого).
 * Всё, кроме web-сборки с publishable-декларацией, — local-only производные ROM.
 */
export function classifyExtractedGameArtifact(relativePath: string): LegalArtifactClassification {
  const normalized = relativePath.split("\\").join("/");
  if (normalized === "remake/web" || normalized.startsWith("remake/web/")) {
    return { category: "web-build", scope: "local-only" };
  }
  if (normalized === "remake/base" || normalized.startsWith("remake/base/")) {
    return { category: "remake-base", scope: "local-only" };
  }
  if (normalized === "core" || normalized.startsWith("core/")) {
    return { category: "exact-core", scope: "local-only" };
  }
  if (normalized === "remake/project-export.json") {
    return { category: "project-export", scope: "local-only" };
  }
  if (
    normalized === "remake/project.json" ||
    normalized === "remake/pack.json" ||
    normalized.startsWith("remake/assets/")
  ) {
    return { category: "remake-pack", scope: "local-only" };
  }
  if (normalized.startsWith("remake/")) {
    return { category: "remake-pack", scope: "local-only" };
  }
  if (normalized.length > 0) return { category: "extracted", scope: "local-only" };
  return { category: "other", scope: "local-only" };
}

function compareCodePoints(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

async function lstatOrNull(target: string): Promise<Stats | null> {
  try {
    return await fs.lstat(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function pushWarning(warnings: string[], message: string): void {
  if (warnings.length < LEGAL_CONTOUR_MAX_WARNINGS && !warnings.includes(message)) {
    warnings.push(message);
  }
}

interface TreeScanEntry {
  relativePath: string;
  bytes: number;
}

async function scanTree(
  rootAbs: string,
  options: { maxEntries: number; maxDepth: number },
): Promise<{ entries: TreeScanEntry[]; linksSkipped: number; truncated: boolean }> {
  const entries: TreeScanEntry[] = [];
  let linksSkipped = 0;
  let truncated = false;
  let visitedEntries = 0;
  const stack: Array<{ dir: string; prefix: string; depth: number }> = [
    { dir: rootAbs, prefix: "", depth: 0 },
  ];
  while (stack.length > 0) {
    const { dir, prefix, depth } = stack.pop()!;
    if (depth > options.maxDepth) {
      truncated = true;
      continue;
    }
    const children = await fs.readdir(dir, { withFileTypes: true });
    children.sort((a, b) => compareCodePoints(a.name, b.name));
    for (const child of children) {
      if (visitedEntries >= options.maxEntries) {
        truncated = true;
        break;
      }
      visitedEntries += 1;
      const abs = path.join(dir, child.name);
      const rel = prefix.length > 0 ? `${prefix}/${child.name}` : child.name;
      const stat = await lstatOrNull(abs);
      if (stat === null) continue;
      if (stat.isSymbolicLink()) {
        linksSkipped += 1;
        continue;
      }
      if (stat.isDirectory()) {
        stack.push({ dir: abs, prefix: rel, depth: depth + 1 });
      } else if (stat.isFile()) {
        entries.push({ relativePath: rel, bytes: stat.size });
      }
    }
    if (visitedEntries >= options.maxEntries) {
      truncated = true;
      break;
    }
  }
  entries.sort((a, b) => compareCodePoints(a.relativePath, b.relativePath));
  return { entries, linksSkipped, truncated };
}

function formatZodError(error: unknown): string {
  if (error && typeof error === "object" && "issues" in error) {
    const issues = (error as { issues?: Array<{ path?: PropertyKey[]; message?: string }> }).issues;
    if (Array.isArray(issues) && issues.length > 0) {
      return sanitizeContourText(
        issues
          .slice(0, 3)
          .map((issue) => {
            const where = (issue.path ?? []).map(String).join(".");
            return `${where || "(root)"}: ${issue.message ?? "invalid"}`;
          })
          .join("; "),
        400,
      );
    }
  }
  return sanitizeContourText(error instanceof Error ? error.message : String(error), 400);
}

async function inspectWebBuild(
  game: string,
  gameDirAbs: string,
  warnings: string[],
): Promise<{ publication: LegalContourPublication | null; webScope: LegalStorageScope }> {
  const remakeDirAbs = path.join(gameDirAbs, "remake");
  const publicationPath = `extracted/${game}/remake/web`;
  const remakeStat = await lstatOrNull(remakeDirAbs);
  if (remakeStat !== null && (remakeStat.isSymbolicLink() || !remakeStat.isDirectory())) {
    return {
      publication: {
        kind: "web-build",
        path: publicationPath,
        publication: "local-build",
        scope: "local-only",
        containsRomDerivatives: true,
        containsRomImage: false,
        containsRecompiledCore: false,
        nativeScenes: 0,
        ownRomAttestation: false,
        violations: ["remake directory must be a real directory, not a symlink or file"],
      },
      webScope: "local-only",
    };
  }
  const webDirAbs = path.join(remakeDirAbs, "web");
  const webStat = await lstatOrNull(webDirAbs);
  if (webStat === null) return { publication: null, webScope: "local-only" };
  if (webStat.isSymbolicLink() || !webStat.isDirectory()) {
    return {
      publication: {
        kind: "web-build",
        path: publicationPath,
        publication: "local-build",
        scope: "local-only",
        containsRomDerivatives: true,
        containsRomImage: false,
        containsRecompiledCore: false,
        nativeScenes: 0,
        ownRomAttestation: false,
        violations: ["remake/web must be a real directory, not a symlink or file"],
      },
      webScope: "local-only",
    };
  }
  const buildPathAbs = path.join(webDirAbs, "build.json");
  const buildStat = await lstatOrNull(buildPathAbs);
  if (buildStat === null) {
    return {
      publication: {
        kind: "web-build",
        path: publicationPath,
        publication: "local-build",
        scope: "local-only",
        containsRomDerivatives: false,
        containsRomImage: false,
        containsRecompiledCore: false,
        nativeScenes: 0,
        ownRomAttestation: false,
        violations: ["remake/web/build.json is missing; web build cannot be classified"],
      },
      webScope: "local-only",
    };
  }
  if (buildStat.isSymbolicLink() || !buildStat.isFile()) {
    return {
      publication: {
        kind: "web-build",
        path: publicationPath,
        publication: "local-build",
        scope: "local-only",
        containsRomDerivatives: true,
        containsRomImage: false,
        containsRecompiledCore: false,
        nativeScenes: 0,
        ownRomAttestation: false,
        violations: ["remake/web/build.json must be a real file, not a symlink"],
      },
      webScope: "local-only",
    };
  }
  if (buildStat.size > LEGAL_CONTOUR_MAX_BUILD_MANIFEST_BYTES) {
    return {
      publication: {
        kind: "web-build",
        path: publicationPath,
        publication: "local-build",
        scope: "local-only",
        containsRomDerivatives: true,
        containsRomImage: false,
        containsRecompiledCore: false,
        nativeScenes: 0,
        ownRomAttestation: false,
        violations: ["remake/web/build.json exceeds the size limit"],
      },
      webScope: "local-only",
    };
  }
  let manifest: Record<string, unknown>;
  try {
    const parsed = JSON.parse(await fs.readFile(buildPathAbs, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("expected object");
    }
    manifest = parsed as Record<string, unknown>;
  } catch (error) {
    return {
      publication: {
        kind: "web-build",
        path: publicationPath,
        publication: "local-build",
        scope: "local-only",
        containsRomDerivatives: false,
        containsRomImage: false,
        containsRecompiledCore: false,
        nativeScenes: 0,
        ownRomAttestation: false,
        violations: [
          sanitizeContourText(
            `remake/web/build.json is invalid: ${error instanceof Error ? error.message : String(error)}`,
            500,
          ),
        ],
      },
      webScope: "local-only",
    };
  }
  const embedded =
    manifest.embedded && typeof manifest.embedded === "object" && !Array.isArray(manifest.embedded)
      ? (manifest.embedded as Record<string, unknown>)
      : undefined;
  const baseCore =
    embedded?.baseCore && typeof embedded.baseCore === "object" && !Array.isArray(embedded.baseCore)
      ? (embedded.baseCore as Record<string, unknown>)
      : undefined;
  const baseCoreAssets = typeof baseCore?.assets === "number" && Number.isFinite(baseCore.assets) ? baseCore.assets : 0;
  const hasBaseCore = baseCoreAssets > 0;
  const rawLegal = manifest.legal;
  if (rawLegal === undefined) {
    if (hasBaseCore) {
      return {
        publication: {
          kind: "web-build",
          path: publicationPath,
          publication: "local-build",
          scope: "local-only",
          containsRomDerivatives: true,
          containsRomImage: true,
          containsRecompiledCore: true,
          nativeScenes: 1,
          ownRomAttestation: false,
          violations: [
            "web build embeds base-core/ROM derivatives without a legal declaration; rebuild with publication=own-rom-build (own ROM) or remake-project",
          ],
        },
        webScope: "local-only",
      };
    }
    pushWarning(
      warnings,
      `extracted/${game}/remake/web/build.json has no legal declaration; treated as publishable remake-project (legacy build)`,
    );
    return {
      publication: {
        kind: "web-build",
        path: publicationPath,
        publication: "remake-project",
        scope: "publishable",
        containsRomDerivatives: false,
        containsRomImage: false,
        containsRecompiledCore: false,
        nativeScenes: 0,
        ownRomAttestation: false,
        violations: [],
      },
      webScope: "publishable",
    };
  }
  const parsedLegal = legalBuildDeclarationSchema.safeParse(rawLegal);
  if (!parsedLegal.success) {
    return {
      publication: {
        kind: "web-build",
        path: publicationPath,
        publication: "local-build",
        scope: "local-only",
        containsRomDerivatives: hasBaseCore,
        containsRomImage: hasBaseCore,
        containsRecompiledCore: hasBaseCore,
        nativeScenes: hasBaseCore ? 1 : 0,
        ownRomAttestation: false,
        violations: [`web build legal declaration is invalid: ${formatZodError(parsedLegal.error)}`],
      },
      webScope: "local-only",
    };
  }
  const violations: string[] = [];
  let declaration: LegalBuildDeclaration;
  try {
    declaration = validateLegalBuildDeclaration(parsedLegal.data);
  } catch (error) {
    violations.push(`web build legal declaration is inconsistent: ${formatZodError(error)}`);
    declaration = parsedLegal.data;
  }
  if (hasBaseCore && declaration.publication === "remake-project") {
    violations.push("web build declares remake-project but embeds base-core/ROM derivatives");
  }
  if (hasBaseCore && !declaration.containsRomDerivatives) {
    violations.push("web build embeds base-core assets but legal declaration says containsRomDerivatives=false");
  }
  if (!hasBaseCore && (declaration.containsRomImage || declaration.containsRecompiledCore)) {
    violations.push("web build legal declaration claims ROM derivatives, but no base-core assets are embedded");
  }
  if (hasBaseCore && declaration.nativeScenes === 0) {
    violations.push("web build embeds base-core assets but legal declaration reports nativeScenes=0");
  }
  if (!hasBaseCore && declaration.nativeScenes > 0) {
    violations.push("web build legal declaration reports native scenes but no base-core assets are embedded");
  }
  if (declaration.scope === "local-only" && declaration.publication !== "local-build") {
    violations.push("publishable publication mode cannot have local-only scope");
  }
  if (
    declaration.scope === "publishable" &&
    declaration.containsRomDerivatives &&
    declaration.publication !== "own-rom-build"
  ) {
    violations.push("publishable build with ROM derivatives requires own-rom-build attestation");
  }
  if (declaration.publication === "own-rom-build" && declaration.ownRomAttestation?.declared !== true) {
    violations.push("own-rom-build requires explicit ownRomAttestation");
  }
  return {
    publication: {
      kind: "web-build",
      path: publicationPath,
      publication: declaration.publication,
      scope: declaration.scope,
      containsRomDerivatives: declaration.containsRomDerivatives,
      containsRomImage: declaration.containsRomImage,
      containsRecompiledCore: declaration.containsRecompiledCore,
      nativeScenes: declaration.nativeScenes,
      ownRomAttestation: declaration.ownRomAttestation?.declared === true,
      violations: violations.slice(0, 16).map((message) => sanitizeContourText(message, 500)),
    },
    webScope: declaration.scope,
  };
}

async function scanRoms(
  workspaceRootReal: string,
  warnings: string[],
): Promise<LegalContourReport["roms"]> {
  const romsPath = path.join(workspaceRootReal, "roms");
  const stat = await lstatOrNull(romsPath);
  if (stat === null) return { path: "workspace/roms", scope: "local-only", files: 0, bytes: 0 };
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new LegalContourError("workspace/roms must be a real directory");
  }
  const romsReal = await fs.realpath(romsPath);
  if (!isInside(workspaceRootReal, romsReal)) {
    throw new LegalContourError("workspace/roms escapes workspace via symlink");
  }
  const scan = await scanTree(romsReal, {
    maxEntries: LEGAL_CONTOUR_MAX_TREE_ENTRIES,
    maxDepth: LEGAL_CONTOUR_MAX_TREE_DEPTH,
  });
  if (scan.linksSkipped > 0) {
    pushWarning(warnings, `workspace/roms: skipped ${scan.linksSkipped} symlink entr${scan.linksSkipped === 1 ? "y" : "ies"}`);
  }
  if (scan.truncated) pushWarning(warnings, "workspace/roms: scan truncated by entry/depth limit");
  const romEntries = scan.entries.filter((entry) => ROM_EXTENSIONS.test(entry.relativePath));
  return {
    path: "workspace/roms",
    scope: "local-only",
    files: romEntries.length,
    bytes: romEntries.reduce((sum, entry) => sum + entry.bytes, 0),
  };
}

async function discoverGames(
  workspaceRootReal: string,
  requested: readonly string[] | undefined,
): Promise<{ games: string[]; extractedReal: string | null }> {
  const extractedPath = path.join(workspaceRootReal, "extracted");
  const extractedStat = await lstatOrNull(extractedPath);
  if (extractedStat === null) {
    if (requested && requested.length > 0) {
      throw new LegalContourError("workspace/extracted does not exist");
    }
    return { games: [], extractedReal: null };
  }
  if (extractedStat.isSymbolicLink() || !extractedStat.isDirectory()) {
    throw new LegalContourError("workspace/extracted must be a real directory");
  }
  const extractedReal = await fs.realpath(extractedPath);
  if (!isInside(workspaceRootReal, extractedReal)) {
    throw new LegalContourError("workspace/extracted escapes workspace via symlink");
  }
  let games: string[];
  if (requested && requested.length > 0) {
    const unique = new Set<string>();
    for (const raw of requested) {
      const game = raw.trim();
      if (!GAME_ID_PATTERN.test(game)) throw new LegalContourError(`invalid game id: ${raw}`);
      unique.add(game);
    }
    games = [...unique].sort(compareCodePoints);
    for (const game of games) {
      const dir = path.join(extractedReal, game);
      const stat = await lstatOrNull(dir);
      if (stat === null) throw new LegalContourError(`extracted/${game} not found`);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new LegalContourError(`extracted/${game} must be a real directory`);
      }
      const realDir = await fs.realpath(dir);
      if (!isInside(extractedReal, realDir) || realDir === extractedReal) {
        throw new LegalContourError(`extracted/${game} escapes extracted via symlink`);
      }
    }
  } else {
    const entries = await fs.readdir(extractedReal, { withFileTypes: true });
    entries.sort((a, b) => compareCodePoints(a.name, b.name));
    games = [];
    for (const entry of entries) {
      const name = entry.name;
      if (name.startsWith(".") || !GAME_ID_PATTERN.test(name)) continue;
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
      const dir = path.join(extractedReal, name);
      const stat = await lstatOrNull(dir);
      if (stat === null || stat.isSymbolicLink() || !stat.isDirectory()) continue;
      let realDir: string;
      try {
        realDir = await fs.realpath(dir);
      } catch {
        continue;
      }
      if (!isInside(extractedReal, realDir) || realDir === extractedReal) continue;
      let isGame = false;
      for (const [marker, kind] of [
        ["manifest.json", "file"],
        ["remake", "dir"],
        ["core", "dir"],
      ] as const) {
        const markerStat = await lstatOrNull(path.join(realDir, marker));
        if (
          markerStat !== null &&
          !markerStat.isSymbolicLink() &&
          (kind === "file" ? markerStat.isFile() : markerStat.isDirectory())
        ) {
          isGame = true;
          break;
        }
      }
      if (isGame) games.push(name);
    }
  }
  if (games.length > LEGAL_CONTOUR_MAX_GAMES) {
    throw new LegalContourError(`too many games (max ${LEGAL_CONTOUR_MAX_GAMES})`);
  }
  return { games, extractedReal };
}

function buildReport(input: {
  roms: LegalContourReport["roms"];
  games: LegalContourGameReport[];
  warnings: string[];
}): LegalContourReport {
  const games = input.games.map((game) => ({
    ...game,
    publications: game.publications.map((publication) => ({
      ...publication,
      violations: publication.violations.slice(0, 16).map((message) => sanitizeContourText(message, 500)),
    })),
    violations: game.violations
      .slice(0, LEGAL_CONTOUR_MAX_VIOLATIONS)
      .map((message) => sanitizeContourText(message, 500)),
    warnings: game.warnings
      .slice(0, LEGAL_CONTOUR_MAX_WARNINGS)
      .map((message) => sanitizeContourText(message, 500)),
  }));

  let files = 0;
  let localOnlyFiles = 0;
  let publishableFiles = 0;
  let publications = 0;
  let localOnlyPublications = 0;
  let publishablePublications = 0;
  let violations = 0;
  for (const game of games) {
    files += game.artifacts.total;
    localOnlyFiles += game.artifacts.localOnlyFiles;
    publishableFiles += game.artifacts.publishableFiles;
    for (const publication of game.publications) {
      publications += 1;
      if (publication.scope === "local-only") localOnlyPublications += 1;
      else publishablePublications += 1;
      violations += publication.violations.length;
    }
    violations += game.violations.length;
  }
  const withoutHash: Omit<LegalContourReport, "contentHash"> = {
    format: LEGAL_CONTOUR_FORMAT,
    schemaVersion: LEGAL_CONTOUR_SCHEMA_VERSION,
    generator: LEGAL_CONTOUR_GENERATOR,
    roms: input.roms,
    games,
    summary: {
      games: games.length,
      files,
      localOnlyFiles,
      publishableFiles,
      publications,
      localOnlyPublications,
      publishablePublications,
      violations,
    },
    ok: violations === 0,
    warnings: input.warnings
      .slice(0, LEGAL_CONTOUR_MAX_WARNINGS)
      .map((message) => sanitizeContourText(message, 500)),
  };
  const report: LegalContourReport = {
    ...withoutHash,
    contentHash: computeLegalContourReportHash(withoutHash),
  };
  const validation = validateLegalContourReport(report);
  if (!validation.success) {
    throw new LegalContourError(`internal legal contour report validation failed: ${validation.errors.join("; ")}`);
  }
  return validation.report;
}

export interface RunLegalContourOptions {
  workspaceRoot: string;
  games?: readonly string[];
}

export interface RunLegalContourResult {
  report: LegalContourReport;
  games: string[];
}

/** Строит валидированный отчёт правового контура по workspace (без записи файлов). */
export async function runLegalContour(options: RunLegalContourOptions): Promise<RunLegalContourResult> {
  const workspaceReal = await fs.realpath(options.workspaceRoot);
  const warnings: string[] = [];
  const roms = await scanRoms(workspaceReal, warnings);
  const { games, extractedReal } = await discoverGames(workspaceReal, options.games);
  const gameReports: LegalContourGameReport[] = [];
  for (const game of games) {
    const gameDirAbs = path.join(extractedReal!, game);
    const gameWarnings: string[] = [];
    const { publication, webScope } = await inspectWebBuild(game, gameDirAbs, gameWarnings);
    const scan = await scanTree(gameDirAbs, {
      maxEntries: LEGAL_CONTOUR_MAX_TREE_ENTRIES,
      maxDepth: LEGAL_CONTOUR_MAX_TREE_DEPTH,
    });
    if (scan.linksSkipped > 0) {
      pushWarning(
        gameWarnings,
        `extracted/${game}: skipped ${scan.linksSkipped} symlink entr${scan.linksSkipped === 1 ? "y" : "ies"}`,
      );
    }
    if (scan.truncated) {
      pushWarning(gameWarnings, `extracted/${game}: scan truncated by entry/depth limit`);
    }
    const categories = new Map<string, { category: LegalArtifactCategory; scope: LegalStorageScope; files: number; bytes: number }>();
    let localOnlyFiles = 0;
    let localOnlyBytes = 0;
    let publishableFiles = 0;
    let publishableBytes = 0;
    for (const entry of scan.entries) {
      const base = classifyExtractedGameArtifact(entry.relativePath);
      const scope: LegalStorageScope =
        base.category === "web-build" ? webScope : base.scope;
      const key = `${base.category}:${scope}`;
      const bucket = categories.get(key) ?? {
        category: base.category,
        scope,
        files: 0,
        bytes: 0,
      };
      bucket.files += 1;
      bucket.bytes += entry.bytes;
      categories.set(key, bucket);
      if (scope === "publishable") {
        publishableFiles += 1;
        publishableBytes += entry.bytes;
      } else {
        localOnlyFiles += 1;
        localOnlyBytes += entry.bytes;
      }
    }
    const publications = publication ? [publication] : [];
    const violations: string[] = [];
    for (const item of publications) {
      for (const violation of item.violations) {
        if (violations.length < LEGAL_CONTOUR_MAX_VIOLATIONS && !violations.includes(violation)) {
          violations.push(violation);
        }
      }
    }
    const categorySummaries = [...categories.values()]
      .sort((a, b) =>
        a.category === b.category
          ? compareCodePoints(a.scope, b.scope)
          : compareCodePoints(a.category, b.category),
      )
      .slice(0, LEGAL_CONTOUR_MAX_CATEGORIES);
    if (categories.size > LEGAL_CONTOUR_MAX_CATEGORIES) {
      pushWarning(gameWarnings, `extracted/${game}: category summary truncated`);
    }
    gameReports.push({
      game,
      artifacts: {
        total: scan.entries.length,
        localOnlyFiles,
        localOnlyBytes,
        publishableFiles,
        publishableBytes,
      },
      categories: categorySummaries,
      publications: publications.slice(0, LEGAL_CONTOUR_MAX_PUBLICATIONS),
      violations,
      warnings: gameWarnings.slice(0, LEGAL_CONTOUR_MAX_WARNINGS),
    });
  }
  for (const game of gameReports) {
    for (const warning of game.warnings) pushWarning(warnings, `extracted/${game.game}: ${warning.replace(/^extracted\/[^:]+:\s*/, "")}`);
  }
  const report = buildReport({ roms, games: gameReports, warnings });
  return { report, games };
}

export {
  LEGAL_LOCAL_ONLY_NOTICE,
  LEGAL_REMAKE_PROJECT_NOTICE,
};
