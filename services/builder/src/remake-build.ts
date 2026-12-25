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
import { getWorkspaceRoot, isInside, resolveRealPath } from "@ai-gen-reverser/contracts/node/path-guard.js";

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

/**
 * Этап 12.4: собирает base-only ассеты точного ядра (`kind: "core"`) из каталога Base Pack
 * в data URL для встраивания в runtime.js (native-сцены исполняют ядро из встроенных ассетов).
 */
export function collectBaseCoreBundleAssets(
  base: BasePack,
  baseDirAbs: string,
): { assets: Record<string, string>; assetBytes: number; dataUrlBytes: number } {
  const assets: Record<string, string> = {};
  let assetBytes = 0;
  let dataUrlBytes = 0;
  for (const asset of base.assets) {
    if (asset.kind !== "core") continue;
    if (asset.path.includes("\\") || asset.path.includes("..") || path.isAbsolute(asset.path)) {
      throw new Error(`Unsafe base core asset path: ${asset.path}`);
    }
    const abs = path.resolve(baseDirAbs, ...asset.path.split("/"));
    if (!isInside(baseDirAbs, abs) || abs === baseDirAbs) {
      throw new Error(`Base core asset path escapes base directory: ${asset.path}`);
    }
    let bytes: Buffer;
    try {
      bytes = fs.readFileSync(abs);
    } catch {
      throw new Error(`Base core asset is missing: ${asset.path}`);
    }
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
  const workspaceRoot = path.resolve(options.workspaceRoot ?? getWorkspaceRoot());
  const exported = await exportRemakePack({
    ...(options.game !== undefined ? { game: options.game } : {}),
    workspaceRoot,
    ...(options.project !== undefined ? { project: options.project } : {}),
    ...(options.projectPath !== undefined ? { projectPath: options.projectPath } : {}),
  });
  const { game, pack } = exported;
  const warnings = [...exported.warnings, ...(options.warnings ?? [])];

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
  const baseCore = hasNativeScene
    ? collectBaseCoreBundleAssets(exported.basePack, exported.absoluteBaseDir)
    : { assets: {} as Record<string, string>, assetBytes: 0, dataUrlBytes: 0 };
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
