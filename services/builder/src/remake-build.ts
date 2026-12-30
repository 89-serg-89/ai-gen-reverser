// Этап 7.8: сборка статического браузерного ремейка для публикации и предпросмотра.
// Node-only модуль: экспортирует Remake Pack, встраивает пак и ассеты (data URL)
// в один IIFE-бандл runtime.js и пишет самодостаточный каталог
// workspace/extracted/<game>/remake/web/{index.html, runtime.js, build.json}.
// Готовый каталог открывается по file:// или раздаётся статическим сервером без Node/ROM/сети.

import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";
import { build as viteBuild } from "vite";
import { exportRemakePack } from "./remake-export.js";
import { createRemakeModsVitePlugin } from "./remake-mods-bundle.js";
import type { RemakeAsset, RemakePack } from "@ai-gen-reverser/contracts/remake-pack.js";
import type { BasePack } from "@ai-gen-reverser/contracts/base-pack.js";
import {
  EXACT_CORE_ROM_FILE,
  parseExactCoreArtifactJson,
} from "@ai-gen-reverser/contracts/exact-core.js";
import {
  LEGAL_BUILD_PUBLICATIONS,
  evaluateLegalBuildDeclaration,
  validateLegalBuildDeclaration,
  type LegalBuildDeclaration,
  type LegalBuildPublication,
} from "@ai-gen-reverser/contracts/legal-contour.js";
import {
  resolveFunctionDispatchPlan,
  type FunctionDispatchMode,
  type FunctionDispatchSummary,
} from "@ai-gen-reverser/contracts/function-dispatch.js";
import { getWorkspaceRoot, isInside, resolveRealPath } from "@ai-gen-reverser/contracts/node/path-guard.js";

/** Этап 12.5: бюджеты размера статической web-сборки (например, `remake/web/`). */
export interface RemakeWebBudgets {
  maxRuntimeBytes: number;
  maxIndexBytes: number;
  maxEmbeddedDataUrlBytes: number;
  maxBaseCoreDataUrlBytes: number;
}

export const DEFAULT_REMAKE_WEB_BUDGETS: RemakeWebBudgets = {
  // 12 МиБ: оболочка рантайма + встроенные base-only WASM/ROM-образ для local-build
  // (публикуемая remake-project-сборка без ядра остаётся ~1–2 МБ).
  maxRuntimeBytes: 12 * 1024 * 1024,
  maxIndexBytes: 64 * 1024,
  // Оболочка + экраны/ассеты + base-core (WASM 4.13 МБ + ROM 1 МБ + JSON) в base64.
  maxEmbeddedDataUrlBytes: 10 * 1024 * 1024,
  maxBaseCoreDataUrlBytes: 8 * 1024 * 1024,
};

export function resolveRemakeWebBudgets(overrides: Partial<RemakeWebBudgets> = {}): RemakeWebBudgets {
  const resolved = { ...DEFAULT_REMAKE_WEB_BUDGETS, ...overrides };
  for (const [key, value] of Object.entries(resolved)) {
    if (!Number.isInteger(value) || value < 1) {
      throw new Error(`Remake web budget ${key} must be a positive integer`);
    }
  }
  return resolved;
}

export interface RemakeWebBudgetReport {
  limits: RemakeWebBudgets;
  actual: {
    runtimeBytes: number;
    indexBytes: number;
    embeddedDataUrlBytes: number;
    baseCoreDataUrlBytes: number;
  };
  withinBudget: boolean;
  violations: string[];
}

export function evaluateRemakeWebBudgets(
  limits: RemakeWebBudgets,
  actual: RemakeWebBudgetReport["actual"],
): RemakeWebBudgetReport {
  const violations: string[] = [];
  if (actual.runtimeBytes > limits.maxRuntimeBytes) {
    violations.push(`runtime.js ${actual.runtimeBytes} > ${limits.maxRuntimeBytes} bytes`);
  }
  if (actual.indexBytes > limits.maxIndexBytes) {
    violations.push(`index.html ${actual.indexBytes} > ${limits.maxIndexBytes} bytes`);
  }
  if (actual.embeddedDataUrlBytes > limits.maxEmbeddedDataUrlBytes) {
    violations.push(
      `embedded data URLs ${actual.embeddedDataUrlBytes} > ${limits.maxEmbeddedDataUrlBytes} bytes`,
    );
  }
  if (actual.baseCoreDataUrlBytes > limits.maxBaseCoreDataUrlBytes) {
    violations.push(
      `base core data URLs ${actual.baseCoreDataUrlBytes} > ${limits.maxBaseCoreDataUrlBytes} bytes`,
    );
  }
  return { limits, actual, withinBudget: violations.length === 0, violations };
}

export interface RemakeBundleInput {
  pack: unknown;
  assets: Record<string, string>;
}

export interface RemakeWebBuildFile {
  file: string;
  bytes: number;
  sha256: string;
}

export interface RemakeWebBuildManifest {
  schemaVersion: 1;
  game: string;
  title?: string;
  /** Путь к pack.json относительно каталога remake/. */
  pack: string;
  packSha256: string;
  /** Этап 8.5: Base Pack v2 (файл относительно remake/) и его хеш. */
  base: {
    file: string;
    contentHash: string;
    sha256: string;
  };
  /** Этап 8.5: Project, применённый при сборке «Base + Project». */
  project: {
    contentHash: string;
    sha256?: string;
    source?: string;
    layers: number;
    appliedChanges: number;
    skippedChanges: number;
  };
  /** Встроенный в runtime.js пак и ассеты (data URL). */
  embedded: {
    assets: number;
    assetBytes: number;
    dataUrlBytes: number;
    /** Этап 12.4: base-only ассеты точного ядра (ROM-образ/артефакты), встроенные для native-сцен. */
    baseCore?: {
      assets: number;
      assetBytes: number;
      dataUrlBytes: number;
    };
  };
  index: RemakeWebBuildFile;
  runtime: RemakeWebBuildFile;
  /** Этап 12.5: бюджеты размера сборки (лимиты/фактические значения/нарушения). */
  budgets: RemakeWebBudgetReport;
  /** Этап 15.4: правовой контур сборки (local-only / remake-project / own-rom-build). */
  legal: LegalBuildDeclaration;
  /** Этап 17.5: диспетчер функций (native/open/override) и политика сборки. */
  functionDispatch: {
    mode: FunctionDispatchMode;
    ok: boolean;
    summary: FunctionDispatchSummary;
    violations: string[];
  };
  warnings: string[];
}

export interface RemakeBuildOptions {
  /** id игры (workspace/extracted/<game>); без него берётся единственная извлечённая игра. */
  game?: string;
  /** Корень workspace (по умолчанию getWorkspaceRoot()). */
  workspaceRoot?: string;
  /** Готовый Project для сборки «Base + Project» (приоритетнее projectPath). */
  project?: unknown;
  /** Путь к JSON-файлу Project. */
  projectPath?: string;
  /** Доп. предупреждения экспорта пака (необязательно). */
  warnings?: string[];
  /** Этап 12.5: переопределение бюджетов размера сборки. */
  budgets?: Partial<RemakeWebBudgets>;
  /**
   * Этап 15.4: правовой режим сборки.
   * `local-build` (по умолчанию) — только локально (может встраивать exact-core/ROM-образ);
   * `remake-project` — публикуемый проект-ремейк без native-сцен/ROM-образа/ядра;
   * `own-rom-build` — публикуемая пользовательская сборка из своего ROM (явная декларация).
   */
  publication?: LegalBuildPublication;
}

export interface RemakeBuildResult {
  game: string;
  /** Путь к pack.json относительно workspace (POSIX). */
  packPath: string;
  /** Путь к Base Pack относительно workspace (POSIX). */
  basePath: string;
  /** Путь к JSON проекта относительно workspace (если проект хранится в файле). */
  projectPath?: string;
  /** Каталог пака относительно workspace (POSIX). */
  remakeDir: string;
  /** Каталог статической сборки относительно workspace (POSIX). */
  outputDir: string;
  absoluteOutputDir: string;
  absoluteIndexPath: string;
  absoluteRuntimePath: string;
  absoluteManifestPath: string;
  manifest: RemakeWebBuildManifest;
  warnings: string[];
}

function sha256(buffer: Buffer): string {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function toPosixRelative(fromDir: string, target: string): string {
  return path.relative(fromDir, target).split(path.sep).join("/");
}

/** Корень репозитория приложения (из services/builder/src или dist — на три уровня выше). */
export function resolveRemakeAppRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
}

/** Читает ассеты пака из каталога remake/ и превращает в data URL для встраивания. */
export function collectRemakeBundleAssets(
  pack: RemakePack,
  remakeDirAbs: string,
): { assets: Record<string, string>; assetBytes: number; dataUrlBytes: number } {
  const assets: Record<string, string> = {};
  let assetBytes = 0;
  let dataUrlBytes = 0;
  for (const asset of pack.assets as RemakeAsset[]) {
    if (asset.path.includes("\\") || asset.path.includes("..") || path.isAbsolute(asset.path)) {
      throw new Error(`Unsafe asset path in pack: ${asset.path}`);
    }
    const abs = path.resolve(remakeDirAbs, ...asset.path.split("/"));
    if (!isInside(remakeDirAbs, abs) || abs === remakeDirAbs) {
      throw new Error(`Asset path escapes remake directory: ${asset.path}`);
    }
    let bytes: Buffer;
    try {
      bytes = fs.readFileSync(abs);
    } catch {
      throw new Error(`Remake pack asset is missing: ${asset.path}`);
    }
    assetBytes += bytes.length;
    const dataUrl = `data:${asset.mediaType};base64,${bytes.toString("base64")}`;
    dataUrlBytes += dataUrl.length;
    assets[asset.path] = dataUrl;
  }
  return { assets, assetBytes, dataUrlBytes };
}

function readBaseCoreAsset(baseDirAbs: string, assetPath: string): Buffer {
  if (assetPath.includes("\\") || assetPath.includes("..") || path.isAbsolute(assetPath)) {
    throw new Error(`Unsafe base core asset path: ${assetPath}`);
  }
  const abs = path.resolve(baseDirAbs, ...assetPath.split("/"));
  if (!isInside(baseDirAbs, abs) || abs === baseDirAbs) {
    throw new Error(`Base core asset path escapes base directory: ${assetPath}`);
  }
  try {
    return fs.readFileSync(abs);
  } catch {
    throw new Error(`Base core asset is missing: ${assetPath}`);
  }
}

/**
 * Этап 12.5: собирает base-only ассеты точного ядра (`kind: "core"`) из каталога Base Pack
 * в data URL для встраивания в runtime.js (native-сцены исполняют ядро из встроенных ассетов).
 * Встраиваются только файлы, реально нужные браузерному рантайму (манифест `exact-core.json`,
 * `linked-core.json` для проверки SHA-256, WASM-ядро и ROM-образ) — тяжёлые `program.linked.{json,ts}`
 * остаются локальными в Base Pack и не раздувают `runtime.js`.
 */
export function collectBaseCoreBundleAssets(
  base: BasePack,
  baseDirAbs: string,
): { assets: Record<string, string>; assetBytes: number; dataUrlBytes: number } {
  const assets: Record<string, string> = {};
  let assetBytes = 0;
  let dataUrlBytes = 0;
  const coreAssets = base.assets.filter((asset) => asset.kind === "core");
  let required: Set<string> | null = null;
  const manifestAsset = coreAssets.find((asset) => asset.path.split("/").pop() === "exact-core.json");
  if (manifestAsset) {
    const manifestBytes = readBaseCoreAsset(baseDirAbs, manifestAsset.path);
    let manifest: ReturnType<typeof parseExactCoreArtifactJson>;
    try {
      manifest = parseExactCoreArtifactJson(new TextDecoder().decode(manifestBytes));
    } catch (error) {
      throw new Error(
        `Invalid exact-core manifest in base: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const slash = manifestAsset.path.lastIndexOf("/");
    const dir = slash < 0 ? "" : manifestAsset.path.slice(0, slash + 1);
    required = new Set<string>([manifestAsset.path, `${dir}${manifest.linkedCore.manifest.file}`]);
    required.add(`${dir}${manifest.files.wasm.file}`);
    if (manifest.files.romImage) required.add(`${dir}${manifest.files.romImage.file}`);
  }
  for (const asset of coreAssets) {
    if (required !== null && !required.has(asset.path)) continue;
    const bytes = readBaseCoreAsset(baseDirAbs, asset.path);
    assetBytes += bytes.length;
    const dataUrl = `data:${asset.mediaType};base64,${bytes.toString("base64")}`;
    dataUrlBytes += dataUrl.length;
    assets[asset.path] = dataUrl;
  }
  return { assets, assetBytes, dataUrlBytes };
}

/** Собирает IIFE-бандл браузерного рантайма (in-memory) с встроенным паком и ассетами. */
export async function bundleRemakeRuntime(bundle: RemakeBundleInput): Promise<string> {
  const appRoot = resolveRemakeAppRoot();
  const virtualId = "virtual:remake-bundle";
  const virtualGameId = "virtual:remake-game";
  const plugin = {
    name: "remake-build-virtual-bundle",
    resolveId(id: string) {
      if (id === virtualId) return `\0${virtualId}`;
      // Этап 8.4: адаптеры игры принадлежат Studio и внедряются в бандл на сборке.
      if (id === virtualGameId) {
        return path.resolve(appRoot, "services", "studio", "src", "games", "index.ts");
      }
      return null;
    },
    load(id: string) {
      if (id === `\0${virtualId}`) {
        return `export const bundle = ${JSON.stringify(bundle)};`;
      }
      return null;
    },
  };
  const result = (await viteBuild({
    configFile: false,
    root: appRoot,
    logLevel: "silent",
    plugins: [plugin, createRemakeModsVitePlugin(bundle, { repoRoot: appRoot })],
    build: {
      write: false,
      target: "es2022",
      sourcemap: false,
      lib: {
        entry: path.resolve(appRoot, "packages/runtime/src/remake/main.ts"),
        name: "RemakeRuntime",
        formats: ["iife"],
        fileName: () => "runtime.js",
      },
    },
  })) as unknown as
    | { output: Array<{ type: string; code?: string; isEntry?: boolean }> }
    | Array<{ output: Array<{ type: string; code?: string; isEntry?: boolean }> }>;
  const outputs = Array.isArray(result) ? result : [result];
  const chunks = outputs.flatMap((output) => output.output).filter((item) => item.type === "chunk");
  const entry = chunks.find((item) => item.isEntry) ?? chunks[0];
  if (!entry || typeof entry.code !== "string") {
    throw new Error("Vite did not produce a remake runtime chunk");
  }
  return entry.code;
}

/** Подставляет тег скрипта в HTML-шаблон рантайма (src/remake/index.html). */
export function buildRemakeIndexHtml(template: string): string {
  if (!template.includes("<!-- RUNTIME_SCRIPT -->")) {
    throw new Error("Remake index.html template is missing <!-- RUNTIME_SCRIPT --> marker");
  }
  return template.replace("<!-- RUNTIME_SCRIPT -->", '<script src="./runtime.js"></script>');
}

/**
 * Экспортирует Remake Pack и собирает самодостаточную статическую сборку рантайма
 * в workspace/extracted/<game>/remake/web/ (index.html, runtime.js, build.json).
 * ROM, r2 и LLM не требуются.
 */
export async function buildRemakeWeb(options: RemakeBuildOptions = {}): Promise<RemakeBuildResult> {
  const publication = options.publication ?? "local-build";
  if (!(LEGAL_BUILD_PUBLICATIONS as readonly string[]).includes(publication)) {
    throw new Error(`Unknown remake web publication mode: ${String(publication)}`);
  }
  const workspaceRoot = path.resolve(options.workspaceRoot ?? getWorkspaceRoot());
  const exported = await exportRemakePack({
    ...(options.game !== undefined ? { game: options.game } : {}),
    workspaceRoot,
    ...(options.project !== undefined ? { project: options.project } : {}),
    ...(options.projectPath !== undefined ? { projectPath: options.projectPath } : {}),
  });
  const { game, pack } = exported;
  const warnings = [...exported.warnings, ...(options.warnings ?? [])];
  const budgetLimits = resolveRemakeWebBudgets(options.budgets ?? {});

  const extractedRootAbs = path.join(workspaceRoot, "extracted");
  const remakeDirAbs = exported.absoluteRemakeDir;
  const outputDirAbs = path.join(remakeDirAbs, "web");
  if (!isInside(remakeDirAbs, outputDirAbs) || outputDirAbs === remakeDirAbs) {
    throw new Error(`Refusing to write remake web build outside remake dir: ${outputDirAbs}`);
  }
  const realExtracted = await resolveRealPath(extractedRootAbs);
  const realOutput = await resolveRealPath(outputDirAbs);
  if (!isInside(realExtracted, realOutput)) {
    throw new Error(`Refusing to write remake web build through symlink outside extracted: ${outputDirAbs}`);
  }

  const collected = collectRemakeBundleAssets(pack, remakeDirAbs);
  // Этап 12.4: base-only ядро/ROM встраиваются только если в паке есть native-сцена.
  const hasNativeScene = pack.scenes.some((scene) => scene.kind === "native");
  // Этап 15.4: публикуемый проект-ремейк не встраивает производное ядро/ROM-образ.
  const baseCore =
    hasNativeScene && publication !== "remake-project"
      ? collectBaseCoreBundleAssets(exported.basePack, exported.absoluteBaseDir)
      : { assets: {} as Record<string, string>, assetBytes: 0, dataUrlBytes: 0 };
  const embeddedBaseCoreAssets = Object.keys(baseCore.assets).length;
  const containsRomImage = Object.keys(baseCore.assets).some(
    (assetPath) => assetPath === EXACT_CORE_ROM_FILE || assetPath.endsWith(`/${EXACT_CORE_ROM_FILE}`),
  );
  const legalEvaluation = evaluateLegalBuildDeclaration({
    publication,
    hasNativeScene,
    baseCoreAssets: embeddedBaseCoreAssets,
    containsRomImage,
  });
  if (legalEvaluation.violations.length > 0) {
    throw new Error(`Legal contour violation: ${legalEvaluation.violations.join("; ")}`);
  }
  const legal = validateLegalBuildDeclaration(legalEvaluation.declaration);
  // Этап 17.5: в публикуемой remake-сборке все игровые функции — open (override поверх open);
  // exact-core/native допустим только локально (local-build/own-rom-build, локальный оракул).
  const dispatchMode: FunctionDispatchMode =
    publication === "remake-project" ? "published-remake" : "local-oracle";
  const dispatchPlan = resolveFunctionDispatchPlan(exported.basePack, {
    mode: dispatchMode,
    overrides: pack.overrides ?? [],
  });
  if (publication === "remake-project" && dispatchPlan.violations.length > 0) {
    throw new Error(`Function dispatch violation: ${dispatchPlan.violations.join("; ")}`);
  }
  for (const violation of dispatchPlan.violations) {
    warnings.push(`Function dispatch: ${violation}`);
  }
  const bundle = { pack, assets: { ...collected.assets, ...baseCore.assets } };
  const runtimeCode = await bundleRemakeRuntime(bundle);

  const templatePath = path.resolve(resolveRemakeAppRoot(), "packages", "runtime", "src", "remake", "index.html");
  const template = fs.readFileSync(templatePath, "utf8");
  const html = buildRemakeIndexHtml(template);

  const runtimeBuffer = Buffer.from(runtimeCode, "utf8");
  const htmlBuffer = Buffer.from(html, "utf8");
  const packBuffer = fs.readFileSync(exported.absolutePackPath);
  const baseBuffer = fs.readFileSync(exported.absoluteBasePath);
  const projectBuffer =
    exported.absoluteProjectPath !== undefined && fs.existsSync(exported.absoluteProjectPath)
      ? fs.readFileSync(exported.absoluteProjectPath)
      : undefined;
  const budgetReport = evaluateRemakeWebBudgets(budgetLimits, {
    runtimeBytes: runtimeBuffer.length,
    indexBytes: htmlBuffer.length,
    embeddedDataUrlBytes: collected.dataUrlBytes + baseCore.dataUrlBytes,
    baseCoreDataUrlBytes: baseCore.dataUrlBytes,
  });
  for (const violation of budgetReport.violations) {
    warnings.push(`Web build budget exceeded: ${violation}`);
  }

  const manifest: RemakeWebBuildManifest = {
    schemaVersion: 1,
    game,
    ...(pack.title !== undefined ? { title: pack.title } : {}),
    pack: "pack.json",
    packSha256: sha256(packBuffer),
    base: {
      file: "base/base.json",
      contentHash: exported.basePack.contentHash,
      sha256: sha256(baseBuffer),
    },
    project: {
      contentHash: exported.project.contentHash,
      ...(projectBuffer !== undefined ? { sha256: sha256(projectBuffer) } : {}),
      ...(exported.projectPath !== undefined ? { source: exported.projectPath } : {}),
      layers: exported.project.layers.length,
      appliedChanges: exported.assembly.appliedChanges,
      skippedChanges: exported.assembly.skippedChanges,
    },
    embedded: {
      assets: pack.assets.length,
      assetBytes: collected.assetBytes,
      dataUrlBytes: collected.dataUrlBytes,
      ...(Object.keys(baseCore.assets).length > 0
        ? {
            baseCore: {
              assets: Object.keys(baseCore.assets).length,
              assetBytes: baseCore.assetBytes,
              dataUrlBytes: baseCore.dataUrlBytes,
            },
          }
        : {}),
    },
    index: {
      file: "index.html",
      bytes: htmlBuffer.length,
      sha256: sha256(htmlBuffer),
    },
    runtime: {
      file: "runtime.js",
      bytes: runtimeBuffer.length,
      sha256: sha256(runtimeBuffer),
    },
    budgets: budgetReport,
    legal,
    functionDispatch: {
      mode: dispatchMode,
      ok: dispatchPlan.ok,
      summary: dispatchPlan.summary,
      violations: dispatchPlan.violations,
    },
    warnings,
  };
  const manifestBuffer = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8");

  fs.mkdirSync(outputDirAbs, { recursive: true });
  const indexPath = path.join(outputDirAbs, "index.html");
  const runtimePath = path.join(outputDirAbs, "runtime.js");
  const manifestPath = path.join(outputDirAbs, "build.json");
  fs.writeFileSync(runtimePath, runtimeBuffer);
  fs.writeFileSync(indexPath, htmlBuffer);
  fs.writeFileSync(manifestPath, manifestBuffer);

  return {
    game,
    packPath: exported.packPath,
    basePath: exported.basePath,
    ...(exported.projectPath !== undefined ? { projectPath: exported.projectPath } : {}),
    remakeDir: exported.remakeDir,
    outputDir: toPosixRelative(workspaceRoot, outputDirAbs),
    absoluteOutputDir: outputDirAbs,
    absoluteIndexPath: indexPath,
    absoluteRuntimePath: runtimePath,
    absoluteManifestPath: manifestPath,
    manifest,
    warnings,
  };
}
