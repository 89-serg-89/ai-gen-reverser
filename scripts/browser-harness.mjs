// Этап 15.0a: dev-only обвязка E2E в настоящем браузере (Playwright Chromium).
// Используется тестами (`npm run test:e2e`) и будущими dev-инструментами верификации;
// в продукт/Remake Pack/браузерную сборку не входит.

import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);

export const REPO_ROOT = repoRoot;
export const WORKSPACE_BROWSERS_DIR = path.join(repoRoot, "workspace", "browsers");

/** Та же CSP, что у Studio для `/remake/<game>/` (см. services/studio/src/server.ts). */
export const REMAKE_CSP =
  "default-src 'none'; script-src 'self' 'wasm-unsafe-eval' blob:; style-src 'unsafe-inline'; img-src data:; media-src data: blob:; connect-src data:; frame-ancestors 'self'; base-uri 'none'; form-action 'none'";

const STATIC_CONTENT_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".wasm": "application/wasm",
  ".mid": "audio/midi",
  ".wav": "audio/wav",
};

let playwrightCore = null;

/**
 * Выбирает gitignored workspace/browsers, если там уже есть установленный Chromium;
 * иначе оставляет стандартный кэш Playwright (удобно для локальной разработки).
 * Явный PLAYWRIGHT_BROWSERS_PATH всегда приоритетнее.
 */
function selectBrowsersPath() {
  if (process.env.PLAYWRIGHT_BROWSERS_PATH) return process.env.PLAYWRIGHT_BROWSERS_PATH;
  try {
    const entries = fs.readdirSync(WORKSPACE_BROWSERS_DIR);
    if (entries.some((name) => name.startsWith("chromium"))) return WORKSPACE_BROWSERS_DIR;
  } catch {
    // каталога ещё нет
  }
  return undefined;
}

/** Проверяет доступность Playwright и исполняемого файла Chromium (без запуска браузера). */
export function detectBrowser() {
  const selected = selectBrowsersPath();
  if (selected && !process.env.PLAYWRIGHT_BROWSERS_PATH) {
    process.env.PLAYWRIGHT_BROWSERS_PATH = selected;
  }
  try {
    if (!playwrightCore) playwrightCore = require("playwright-core");
    const executablePath = playwrightCore.chromium.executablePath();
    const available =
      typeof executablePath === "string" &&
      executablePath.length > 0 &&
      fs.existsSync(executablePath);
    return {
      available,
      executablePath: typeof executablePath === "string" ? executablePath : null,
      browsersPath:
        process.env.PLAYWRIGHT_BROWSERS_PATH ??
        (selected === undefined ? null : selected),
      reason: available
        ? "ok"
        : `Chromium executable not found: ${String(executablePath)} (run 'npm run e2e:install')`,
    };
  } catch (error) {
    return {
      available: false,
      executablePath: null,
      browsersPath: process.env.PLAYWRIGHT_BROWSERS_PATH ?? null,
      reason: `playwright-core is not installed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/** Запускает headless Chromium. */
export async function launchBrowser(options = {}) {
  const info = detectBrowser();
  if (!info.available) throw new Error(info.reason);
  if (!playwrightCore) playwrightCore = require("playwright-core");
  return playwrightCore.chromium.launch({
    headless: options.headless !== false,
    // E2E проверяет продукт без пользовательского жеста: авто-политика Chromium
    // не должна давать ложное предупреждение о приостановленном AudioContext.
    // Явно зафиксировано в knowledge/browser-testing.md: реальное автовоспроизведение
    // звука до жеста пользователя в продукте вне периметра этого гейта.
    args: ["--autoplay-policy=no-user-gesture-required", ...(options.args ?? [])],
  });
}

function createReport() {
  return {
    consoleErrors: [],
    consoleWarnings: [],
    pageErrors: [],
    unhandledRejections: [],
    securityPolicyViolations: [],
    failedRequests: [],
    abortedRequests: [],
    requests: [],
  };
}

/**
 * Открывает страницу с единым сбором отчёта: ошибки консоли, необработанные исключения,
 * unhandledrejection, CSP-нарушения, сетевые ошибки и список запросов.
 */
export async function openBrowserPage(browser, options = {}) {
  const context = await browser.newContext({
    viewport: options.viewport ?? { width: 1024, height: 768 },
    deviceScaleFactor: 1,
  });
  const page = await context.newPage();
  const report = createReport();

  await page.exposeFunction("__browserE2ERecord", (kind, payload) => {
    if (kind === "unhandledRejection") report.unhandledRejections.push(String(payload));
    else if (kind === "securityPolicyViolation") {
      report.securityPolicyViolations.push(payload);
    }
  });
  await page.addInitScript(() => {
    window.addEventListener("unhandledrejection", (event) => {
      let reason;
      try {
        const value = event.reason;
        reason =
          value && typeof value === "object" && ("stack" in value || "message" in value)
            ? String(value.stack ?? value.message)
            : String(value);
      } catch {
        reason = "unhandledrejection";
      }
      window.__browserE2ERecord?.("unhandledRejection", reason);
    });
    window.addEventListener("securitypolicyviolation", (event) => {
      window.__browserE2ERecord?.("securityPolicyViolation", {
        violatedDirective: event.violatedDirective,
        effectiveDirective: event.effectiveDirective,
        blockedURI: event.blockedURI,
        sourceFile: event.sourceFile,
        lineNumber: event.lineNumber,
        columnNumber: event.columnNumber,
      });
    });
  });

  page.on("console", (message) => {
    if (message.type() === "error") {
      const location = message.location();
      const suffix =
        location && location.url
          ? ` (${location.url}:${location.lineNumber ?? 0}:${location.columnNumber ?? 0})`
          : "";
      report.consoleErrors.push(`${message.text()}${suffix}`);
    } else if (message.type() === "warning") {
      report.consoleWarnings.push(message.text());
    }
  });
  page.on("pageerror", (error) => {
    report.pageErrors.push(String(error?.stack ?? error));
  });
  page.on("requestfailed", (request) => {
    const failure = request.failure();
    const text = `${request.method()} ${request.url()} — ${failure?.errorText ?? "failed"}`;
    // ERR_ABORTED — штатная отмена запроса (например, hot reload меняет src картинки),
    // а не недоступный ресурс.
    if ((failure?.errorText ?? "").includes("ERR_ABORTED")) report.abortedRequests.push(text);
    else report.failedRequests.push(text);
  });
  page.on("request", (request) => {
    report.requests.push({ method: request.method(), url: request.url() });
  });

  return {
    context,
    page,
    report,
    snapshotReport() {
      return {
        consoleErrors: [...report.consoleErrors],
        consoleWarnings: [...report.consoleWarnings],
        pageErrors: [...report.pageErrors],
        unhandledRejections: [...report.unhandledRejections],
        securityPolicyViolations: [...report.securityPolicyViolations],
        failedRequests: [...report.failedRequests],
        abortedRequests: [...report.abortedRequests],
        requests: [...report.requests],
      };
    },
    close: () => context.close(),
  };
}

/** Ждёт появления `window.__remakeDebug`. */
export async function waitForRemakeDebug(page, timeout = 15000) {
  await page.waitForFunction(() => Boolean(window.__remakeDebug), undefined, { timeout });
}

/** Ждёт, пока рантайм ремейка завершит boot (или headless-режим). */
export async function waitForRemakeReady(page, timeout = 15000) {
  await page.waitForFunction(
    () => {
      const debug = window.__remakeDebug;
      if (!debug) return false;
      if (typeof debug.isHeadless === "function" && debug.isHeadless()) return true;
      const status = typeof debug.getStatus === "function" ? String(debug.getStatus() ?? "") : "";
      if (status.includes("Загрузка пака")) return false;
      const error = typeof debug.getError === "function" ? String(debug.getError() ?? "") : "";
      const snapshot = typeof debug.getSnapshot === "function" ? debug.getSnapshot() : null;
      return Boolean(snapshot) || Boolean(error);
    },
    undefined,
    { timeout },
  );
}

/** Снимок `__remakeDebug.*` + статуса/ошибки рантайма (сериализуется из браузера). */
export async function getRemakeDebugState(page) {
  return page.evaluate(() => {
    const debug = window.__remakeDebug;
    if (!debug) return { present: false };
    const call = (name, fallback = null) => {
      try {
        return typeof debug[name] === "function" ? debug[name]() : fallback;
      } catch (error) {
        return { error: String(error) };
      }
    };
    return {
      present: true,
      version: debug.version ?? null,
      demoMode: debug.demoMode ?? null,
      isHeadless: call("isHeadless", false),
      mode: call("getMode"),
      headlessReport: call("getHeadlessReport"),
      nativeState: call("getNativeState"),
      snapshot: call("getSnapshot"),
      phase: call("getPhase"),
      status: call("getStatus", ""),
      error: call("getError", ""),
      fixedSteps: call("getFixedSteps"),
      events: call("getEvents", []),
      audioState: call("getAudioState"),
      modsState: call("getModsState"),
      bindingsState: call("getBindingsState"),
      overridesState: call("getOverridesState"),
      campaignState: call("getCampaignState"),
      campaignProgress: call("getCampaignProgress"),
      campaignMissions: call("getCampaignMissions"),
      campaignHud: call("getCampaignHud"),
      openLogicState: call("getOpenLogicState"),
      lastLoadError: call("getLastLoadError"),
    };
  });
}

/**
 * Дайджест Canvas 2D: размеры, число непустых пикселей, число цветов и FNV-1a 64 по RGBA.
 * Возвращает только метаданные/дайджест (без байтов реальных ассетов).
 */
export async function getCanvasDigest(page, selector = "#screen") {
  return page.evaluate((canvasSelector) => {
    const canvas = document.querySelector(canvasSelector);
    if (!canvas) return { found: false };
    const width = canvas.width;
    const height = canvas.height;
    let data;
    try {
      const context = canvas.getContext("2d");
      if (!context) return { found: true, width, height, error: "Canvas 2D unavailable" };
      // Чтение через копию с willReadFrequently: дайджест не вызывает у Canvas
      // продукта предупреждение Chromium о множественных getImageData.
      const copy = document.createElement("canvas");
      copy.width = width;
      copy.height = height;
      const copyContext = copy.getContext("2d", { willReadFrequently: true });
      if (!copyContext) return { found: true, width, height, error: "Canvas 2D unavailable" };
      copyContext.drawImage(canvas, 0, 0);
      data = copyContext.getImageData(0, 0, width, height).data;
    } catch (error) {
      return { found: true, width, height, error: String(error) };
    }
    let hash = 0xcbf29ce484222325n;
    let nonBlack = 0;
    let nonTransparent = 0;
    const colors = new Set();
    for (let offset = 0; offset < data.length; offset += 4) {
      const r = data[offset];
      const g = data[offset + 1];
      const b = data[offset + 2];
      const a = data[offset + 3];
      if (a > 0) nonTransparent++;
      if (a > 0 && (r !== 0 || g !== 0 || b !== 0)) nonBlack++;
      if (colors.size < 512) colors.add((r << 16) | (g << 8) | b);
      for (let i = 0; i < 4; i++) {
        hash ^= BigInt(data[offset + i]);
        hash = BigInt.asUintN(64, hash * 0x100000001b3n);
      }
    }
    return {
      found: true,
      width,
      height,
      nonBlack,
      nonTransparent,
      distinctColors: colors.size,
      fnv1a64: hash.toString(16).padStart(16, "0"),
    };
  }, selector);
}

/** PNG-скриншот элемента (в памяти; для синтетической фикстуры). */
export async function takeElementScreenshot(page, selector = "#screen") {
  return page.locator(selector).screenshot({ type: "png" });
}

/** Статический localhost-сервер для собранного артефакта (например, dist/web). */
export async function startStaticServer(options) {
  const rootDir = path.resolve(options.rootDir);
  const csp = options.csp ?? REMAKE_CSP;
  const server = http.createServer((req, res) => {
    try {
      if (!req.url) {
        res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Bad Request");
        return;
      }
      const pathname = decodeURIComponent(new URL(req.url, "http://127.0.0.1").pathname);
      const relative = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
      const target = path.resolve(rootDir, ...relative.split("/"));
      const rel = path.relative(rootDir, target);
      if (rel.startsWith("..") || path.isAbsolute(rel)) {
        res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Forbidden");
        return;
      }
      let stat;
      try {
        stat = fs.statSync(target);
      } catch {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Not Found");
        return;
      }
      if (!stat.isFile()) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Not Found");
        return;
      }
      const ext = path.extname(target).toLowerCase();
      const headers = {
        "Content-Type": STATIC_CONTENT_TYPES[ext] ?? "application/octet-stream",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      };
      if (ext === ".html") headers["Content-Security-Policy"] = csp;
      res.writeHead(200, headers);
      fs.createReadStream(target).pipe(res);
    } catch (error) {
      res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(error instanceof Error ? error.message : String(error));
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    server,
    host: "127.0.0.1",
    port,
    url: `http://127.0.0.1:${port}`,
    rootDir,
    close: () => new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
  };
}

/** Serve-сервис публикации/экспорта поверх собранного Builder (как CLI `web`/`build-remake --serve`). */
export async function createDefaultPublishService() {
  const buildPath = path.join(repoRoot, "services", "builder", "dist", "remake-build.js");
  const exportPath = path.join(repoRoot, "services", "builder", "dist", "project-export.js");
  if (!fs.existsSync(buildPath) || !fs.existsSync(exportPath)) {
    throw new Error("Builder dist is missing; run 'npm run build' first");
  }
  const { buildRemakeWeb } = await import(pathToFileURL(buildPath).href);
  const { exportProject } = await import(pathToFileURL(exportPath).href);
  const rel = (root, abs) => path.relative(root, abs).split(path.sep).join("/");
  return {
    async build(request) {
      const result = await buildRemakeWeb({
        game: request.game,
        workspaceRoot: request.workspaceRoot,
        publication: request.mode ?? "remake-project",
      });
      return {
        game: result.game,
        packPath: result.packPath,
        basePath: result.basePath,
        ...(result.projectPath !== undefined ? { projectPath: result.projectPath } : {}),
        outputDir: result.outputDir,
        indexPath: rel(request.workspaceRoot, result.absoluteIndexPath),
        runtimePath: rel(request.workspaceRoot, result.absoluteRuntimePath),
        manifestPath: rel(request.workspaceRoot, result.absoluteManifestPath),
        manifest: result.manifest,
        legal: result.manifest.legal,
        warnings: result.warnings,
      };
    },
    async exportProject(request) {
      const result = await exportProject({
        game: request.game,
        workspaceRoot: request.workspaceRoot,
      });
      const gameDir = path.join(request.workspaceRoot, "extracted", request.game);
      const relativePath = rel(gameDir, result.absoluteExportPath);
      return {
        game: result.game,
        exportPath: result.exportPath,
        ...(!relativePath.startsWith("..") ? { relativePath } : {}),
        bytes: result.bytes,
        sha256: result.sha256,
        layers: result.layers,
        changes: result.changes,
        projectContentHash: result.project.contentHash,
        warnings: result.warnings,
      };
    },
  };
}

/** HTTP-сервер Studio на эфемерном порту localhost (с опциональным сервисом публикации). */
export async function startStudioServer(options) {
  const serverPath = path.join(repoRoot, "services", "studio", "dist", "server.js");
  if (!fs.existsSync(serverPath)) {
    throw new Error("Studio dist is missing; run 'npm run build' first");
  }
  const { startWebServer } = await import(pathToFileURL(serverPath).href);
  let publishService;
  if (options.publishService === true) publishService = await createDefaultPublishService();
  else if (options.publishService && typeof options.publishService === "object") {
    publishService = options.publishService;
  }
  const { publishService: _ignored, ...rest } = options;
  const handle = await startWebServer({
    host: "127.0.0.1",
    port: 0,
    ...rest,
    ...(publishService !== undefined ? { publishService } : {}),
  });
  return handle;
}
