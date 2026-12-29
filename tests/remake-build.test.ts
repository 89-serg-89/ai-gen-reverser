// Этап 7.8: сборка статического браузерного ремейка для публикации, предпросмотр
// через web-просмотрщик и CLI smoke build-remake/export-remake-pack.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { spawnSync } from "child_process";
import { PNG } from "pngjs";
import { makeTmpWorkspace } from "./helpers/fixture-rom.js";
import {
  buildRemakeWeb,
  collectBaseCoreBundleAssets,
  evaluateRemakeWebBudgets,
  resolveRemakeWebBudgets,
} from "@ai-gen-reverser/builder/remake-build.js";
import { findExternalUrlReferences } from "@ai-gen-reverser/studio/validation.js";
import { parseRemakePackJson } from "@ai-gen-reverser/contracts/remake-pack.js";
import { startWebServer } from "@ai-gen-reverser/studio/server.js";
import { startHeadlessRemake } from "./helpers/headless-remake.js";

const repoRoot = process.cwd();
const distEntry = path.join(repoRoot, "dist", "index.js");

let ws: ReturnType<typeof makeTmpWorkspace>;

function makeTitlePng(width = 320, height = 224): Buffer {
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const offset = (y * width + x) * 4;
      png.data[offset] = (x * 3) & 0xff;
      png.data[offset + 1] = (y * 5) & 0xff;
      png.data[offset + 2] = ((x + y) * 2) & 0xff;
      png.data[offset + 3] = 255;
    }
  }
  return PNG.sync.write(png);
}

/** Пишет минимальную извлечённую игру (manifest + заглавный экран + палитра) в workspace. */
function writeExtractedGame(game = "testgame"): string {
  const gameRoot = path.join(ws.root, "extracted", game);
  fs.mkdirSync(path.join(gameRoot, "graphics"), { recursive: true });
  fs.writeFileSync(
    path.join(gameRoot, "graphics", "palette.json"),
    JSON.stringify({
      palettes: [{ colors: [{ hex: "#000000" }, { hex: "#ffffff" }, { hex: "#ff8c42" }] }],
    }),
  );
  fs.writeFileSync(path.join(gameRoot, "graphics", "title_screen.png"), makeTitlePng());
  fs.writeFileSync(
    path.join(gameRoot, "manifest.json"),
    JSON.stringify({
      schemaVersion: 1,
      game,
      ok: true,
      header: { name: "BUILD TEST" },
      graphics: {
        status: "ok",
        titleScreenPath: `extracted/${game}/graphics/title_screen.png`,
        palettePath: `extracted/${game}/graphics/palette.json`,
      },
      sound: { status: "ok", tracks: [] },
      logic: { status: "ok", functions: [] },
      assets: [],
      warnings: [],
    }),
  );
  return gameRoot;
}

beforeEach(() => {
  ws = makeTmpWorkspace();
});

afterEach(() => {
  ws.cleanup();
});

describe("Этап 7.8: статическая сборка Remake Pack (buildRemakeWeb)", () => {
  it("собирает extracted/<game>/remake/web/{index.html,runtime.js,build.json} с встроенным паком", async () => {
    const gameRoot = writeExtractedGame();
    const result = await buildRemakeWeb({ workspaceRoot: ws.root, game: "testgame" });

    expect(result.game).toBe("testgame");
    expect(result.packPath).toBe("extracted/testgame/remake/pack.json");
    expect(result.remakeDir).toBe("extracted/testgame/remake");
    expect(result.outputDir).toBe("extracted/testgame/remake/web");
    expect(result.absoluteIndexPath).toBe(path.join(gameRoot, "remake", "web", "index.html"));
    expect(fs.existsSync(result.absoluteIndexPath)).toBe(true);
    expect(fs.existsSync(result.absoluteRuntimePath)).toBe(true);
    expect(fs.existsSync(result.absoluteManifestPath)).toBe(true);

    const html = fs.readFileSync(result.absoluteIndexPath, "utf-8");
    const runtime = fs.readFileSync(result.absoluteRuntimePath, "utf-8");
    const packBytes = fs.readFileSync(path.join(gameRoot, "remake", "pack.json"));
    const buildManifest = JSON.parse(fs.readFileSync(result.absoluteManifestPath, "utf-8"));

    expect(html).toContain('<script src="./runtime.js"></script>');
    expect(html).not.toContain("http://");
    expect(html).not.toContain("https://");
    expect(findExternalUrlReferences(runtime)).toEqual([]);
    expect(runtime).toContain("data:image/png;base64,");
    expect(runtime).toContain("data:application/json;base64,");
    // В собранный рантайм встроен пак, но не ROM.
    expect(runtime).toContain("testgame");
    expect(findExternalUrlReferences(packBytes.toString("utf-8"))).toEqual([]);

    expect(buildManifest.schemaVersion).toBe(1);
    expect(buildManifest.game).toBe("testgame");
    expect(buildManifest.pack).toBe("pack.json");
    expect(buildManifest.packSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(buildManifest.embedded.assets).toBe(2);
    expect(buildManifest.index.file).toBe("index.html");
    expect(buildManifest.index.bytes).toBe(Buffer.byteLength(html, "utf-8"));
    expect(buildManifest.runtime.file).toBe("runtime.js");
    expect(buildManifest.runtime.bytes).toBe(Buffer.byteLength(runtime, "utf-8"));
    expect(buildManifest.warnings).toEqual([]);
    // Этап 12.5: отчёт о бюджетах размера в build.json (лимиты/факт/в пределах).
    expect(buildManifest.budgets.withinBudget).toBe(true);
    expect(buildManifest.budgets.violations).toEqual([]);
    expect(buildManifest.budgets.limits.maxRuntimeBytes).toBe(12 * 1024 * 1024);
    expect(buildManifest.budgets.limits.maxEmbeddedDataUrlBytes).toBe(10 * 1024 * 1024);
    expect(buildManifest.budgets.limits.maxBaseCoreDataUrlBytes).toBe(8 * 1024 * 1024);
    expect(buildManifest.budgets.actual.runtimeBytes).toBe(buildManifest.runtime.bytes);
    expect(buildManifest.budgets.actual.indexBytes).toBe(buildManifest.index.bytes);
    expect(buildManifest.budgets.actual.embeddedDataUrlBytes).toBe(
      buildManifest.embedded.dataUrlBytes,
    );
    expect(buildManifest.budgets.actual.baseCoreDataUrlBytes).toBe(0);
    // Манифест сборки согласован с результатом API.
    expect(result.manifest).toEqual(buildManifest);

    // Повторная сборка детерминирована по содержимому.
    const second = await buildRemakeWeb({ workspaceRoot: ws.root, game: "testgame" });
    expect(second.manifest.runtime.sha256).toBe(result.manifest.runtime.sha256);
    expect(second.manifest.index.sha256).toBe(result.manifest.index.sha256);
    expect(second.manifest.packSha256).toBe(result.manifest.packSha256);
  }, 60000);

  it("сообщает о превышении бюджетов размера в build.json и warnings", async () => {
    writeExtractedGame();
    const result = await buildRemakeWeb({
      workspaceRoot: ws.root,
      game: "testgame",
      budgets: { maxRuntimeBytes: 1024, maxIndexBytes: 16 },
    });
    expect(result.manifest.budgets.withinBudget).toBe(false);
    expect(result.manifest.budgets.violations.some((v) => v.includes("runtime.js"))).toBe(true);
    expect(result.manifest.budgets.violations.some((v) => v.includes("index.html"))).toBe(true);
    expect(result.manifest.warnings.some((w) => w.includes("Web build budget exceeded"))).toBe(true);
    expect(result.warnings.some((w) => w.includes("Web build budget exceeded"))).toBe(true);
    expect(() =>
      resolveRemakeWebBudgets({ maxRuntimeBytes: 0 }),
    ).toThrow(/budget maxRuntimeBytes/);
    const extraBudgets = evaluateRemakeWebBudgets(
      resolveRemakeWebBudgets({ maxEmbeddedDataUrlBytes: 1, maxBaseCoreDataUrlBytes: 1 }),
      {
        runtimeBytes: 0,
        indexBytes: 0,
        embeddedDataUrlBytes: 2,
        baseCoreDataUrlBytes: 3,
      },
    );
    expect(extraBudgets.withinBudget).toBe(false);
    expect(extraBudgets.violations.some((v) => v.includes("embedded data URLs"))).toBe(true);
    expect(extraBudgets.violations.some((v) => v.includes("base core data URLs"))).toBe(true);

    // Битый exact-core.json в base отклоняется явной ошибкой.
    const badBaseDir = path.join(ws.root, "extracted", "badbase");
    fs.mkdirSync(path.join(badBaseDir, "assets", "core"), { recursive: true });
    fs.writeFileSync(path.join(badBaseDir, "assets", "core", "exact-core.json"), "{not json");
    expect(() =>
      collectBaseCoreBundleAssets(
        {
          assets: [
            {
              id: "asset:core:exact",
              kind: "core",
              path: "assets/core/exact-core.json",
              mediaType: "application/json",
              contentHash: "0".repeat(64),
            },
          ],
        } as never,
        badBaseDir,
      ),
    ).toThrow(/Invalid exact-core manifest/);
  }, 60000);

  it("собранный статический бандл исполняется headless и показывает заглавный экран без сети", async () => {
    const gameRoot = writeExtractedGame();
    const result = await buildRemakeWeb({ workspaceRoot: ws.root, game: "testgame" });
    const code = fs.readFileSync(result.absoluteRuntimePath, "utf-8");
    const pack = parseRemakePackJson(fs.readFileSync(path.join(gameRoot, "remake", "pack.json"), "utf-8"));

    const headless = await startHeadlessRemake({
      bundle: { pack, assets: {} },
      code,
      search: "",
    });
    try {
      expect(headless.getError()).toBe("");
      const run = headless.runUntilTerminal({ maxFrames: 5 });
      expect(run.finalSnapshot.phase).toBe("title");
      expect(run.events.map((event) => event.type)).toContain("phase");
      expect(headless.requests.fetches).toEqual([]);
      expect(headless.requests.images.length).toBeGreaterThan(0);
      expect(headless.requests.images.every((url) => url.startsWith("data:image/png;base64,"))).toBe(
        true,
      );
      expect(headless.getStatus()).toContain("Game: testgame");
      expect(headless.getStatus()).toContain("Phase: title");
    } finally {
      headless.dispose();
    }
  }, 90000);
});

describe("Этап 7.8: web-просмотрщик и предпросмотр ремейка", () => {
  it("отдаёт статическую сборку по /remake/<game>/ и ссылается на неё из каталога игры", async () => {
    const gameRoot = writeExtractedGame();
    const result = await buildRemakeWeb({ workspaceRoot: ws.root, game: "testgame" });

    // Игра без web-сборки, но с паком — подсказка build-remake.
    const otherRoot = path.join(ws.root, "extracted", "other");
    fs.mkdirSync(path.join(otherRoot, "remake"), { recursive: true });
    fs.writeFileSync(path.join(otherRoot, "remake", "pack.json"), "{}");

    const handle = await startWebServer({
      extractedRoot: path.join(ws.root, "extracted"),
      host: "127.0.0.1",
      port: 0,
    });
    try {
      const home = await fetch(`${handle.url}/`);
      const homeText = await home.text();
      expect(home.status).toBe(200);
      expect(homeText).toContain("remake web");
      expect(homeText).toContain("remake pack");

      const game = await fetch(`${handle.url}/game/testgame/`);
      const gameText = await game.text();
      expect(game.status).toBe(200);
      expect(gameText).toContain('href="/remake/testgame/"');
      expect(gameText).toContain("Открыть ремейк");

      const other = await fetch(`${handle.url}/game/other/`);
      const otherText = await other.text();
      expect(other.status).toBe(200);
      expect(otherText).toContain("build-remake other");
      expect(otherText).not.toContain('href="/remake/other/"');

      const remake = await fetch(`${handle.url}/remake/testgame/`);
      const remakeHtml = await remake.text();
      expect(remake.status).toBe(200);
      expect(remake.headers.get("content-type")).toContain("text/html");
      expect(remake.headers.get("content-security-policy")).toContain(
        "script-src 'self' 'wasm-unsafe-eval' blob:",
      );
      expect(remake.headers.get("content-security-policy")).toContain("connect-src data:");
      expect(remakeHtml).toBe(fs.readFileSync(result.absoluteIndexPath, "utf-8"));

      const runtime = await fetch(`${handle.url}/remake/testgame/runtime.js`);
      expect(runtime.status).toBe(200);
      expect(runtime.headers.get("content-type")).toContain("text/javascript");
      expect(await runtime.text()).toBe(fs.readFileSync(result.absoluteRuntimePath, "utf-8"));

      const buildJson = await fetch(`${handle.url}/remake/testgame/build.json`);
      expect(buildJson.status).toBe(200);
      expect(buildJson.headers.get("content-type")).toContain("application/json");
      expect((await buildJson.json()).game).toBe("testgame");

      const missing = await fetch(`${handle.url}/remake/missing/`);
      expect(missing.status).toBe(404);
      expect(await missing.text()).toContain("Remake build not found");

      const secret = await fetch(`${handle.url}/remake/testgame/secret.txt`);
      expect(secret.status).toBe(404);

      const traversal = await fetch(`${handle.url}/remake/testgame/..%2f..%2froms/test.gen`);
      expect(traversal.status).toBe(400);
      expect(await traversal.text()).not.toContain("SEGA GENESIS");
    } finally {
      await handle.close();
    }
  }, 60000);
});

describe("CLI smoke: build-remake / export-remake-pack", () => {
  it("build-remake собирает публикационный каталог и валидирует опции", () => {
    writeExtractedGame("testgame");
    const run = spawnSync(process.execPath, [distEntry, "build-remake", "testgame"], {
      cwd: repoRoot,
      env: { ...process.env, WORKSPACE_PATH: ws.root },
      encoding: "utf-8",
    });
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain("Remake pack: workspace/extracted/testgame/remake/pack.json");
    expect(run.stdout).toContain("Remake web build: workspace/extracted/testgame/remake/web/index.html");
    expect(run.stdout).toContain("Remake runtime: workspace/extracted/testgame/remake/web/runtime.js");
    expect(run.stdout).toContain("Remake build manifest: workspace/extracted/testgame/remake/web/build.json");
    expect(run.stdout).toContain("Remake web build completed");

    const webDir = path.join(ws.root, "extracted", "testgame", "remake", "web");
    for (const file of ["index.html", "runtime.js", "build.json"]) {
      expect(fs.existsSync(path.join(webDir, file)), file).toBe(true);
    }

    const alias = spawnSync(process.execPath, [distEntry, "export-remake-pack", "testgame"], {
      cwd: repoRoot,
      env: { ...process.env, WORKSPACE_PATH: ws.root },
      encoding: "utf-8",
    });
    expect(alias.status, alias.stderr).toBe(0);
    expect(alias.stdout).toContain("Remake export completed");

    const badPort = spawnSync(process.execPath, [distEntry, "build-remake", "testgame", "--port", "0"], {
      cwd: repoRoot,
      env: { ...process.env, WORKSPACE_PATH: ws.root },
      encoding: "utf-8",
    });
    expect(badPort.status).toBe(1);
    expect(badPort.stderr).toMatch(/--port must be an integer in 1\.\.65535/);

    const badFlag = spawnSync(process.execPath, [distEntry, "build-remake", "testgame", "--nope"], {
      cwd: repoRoot,
      env: { ...process.env, WORKSPACE_PATH: ws.root },
      encoding: "utf-8",
    });
    expect(badFlag.status).toBe(1);
    expect(badFlag.stderr).toMatch(/unknown option --nope/);

    const missing = spawnSync(process.execPath, [distEntry, "build-remake", "nope"], {
      cwd: repoRoot,
      env: { ...process.env, WORKSPACE_PATH: ws.root },
      encoding: "utf-8",
    });
    expect(missing.status).toBe(1);
    expect(missing.stderr).toMatch(/Remake build failed/);
  }, 90000);
});
