// Этап 15.0a: E2E-обвязка продукта в настоящем браузере (dev-only Playwright Chromium).
// Запускается отдельным гейтом `npm run test:e2e`; без установленного браузера тесты пропускаются.
// Все сценарии — на синтетической фикстуре (без реального ROM/ассетов Dune).

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { spawnSync } from "child_process";
import { PNG } from "pngjs";
import type { BasePack } from "@ai-gen-reverser/contracts/base-pack.js";
import { compileLinkedCore } from "@ai-gen-reverser/extractor/core/m68k-linked-core.js";
import { buildExactCoreArtifact } from "@ai-gen-reverser/extractor/core/exact-core.js";
import { runNativeHeadless } from "@ai-gen-reverser/runtime/index.js";
import { buildRemakeWeb } from "@ai-gen-reverser/builder/remake-build.js";
import { exportRemakePack } from "@ai-gen-reverser/builder/remake-export.js";
import { buildSyntheticRemakeFixture } from "./helpers/remake-fixture.js";
import { makeTmpWorkspace } from "./helpers/fixture-rom.js";
import {
  detectBrowser,
  getCanvasDigest,
  getRemakeDebugState,
  launchBrowser,
  openBrowserPage,
  startStaticServer,
  startStudioServer,
  takeElementScreenshot,
  waitForRemakeDebug,
  waitForRemakeReady,
} from "../scripts/browser-harness.mjs";

declare global {
  interface Window {
    __remakeDebug: any;
    __browserE2ERecord?: (kind: string, payload: unknown) => void;
  }
}

const repoRoot = process.cwd();
const browserInfo = detectBrowser();

/** Синтетический ROM: настраивает VDP, красный backdrop и крутится в бесконечном BRA. */
function buildScreenRom(): Buffer {
  const rom = Buffer.alloc(0x1000);
  const writeLong = (offset: number, value: number): void => {
    rom.writeUInt32BE(value >>> 0, offset);
  };
  const writeWords = (offset: number, words: number[]): void => {
    for (let i = 0; i < words.length; i++) rom.writeUInt16BE(words[i]! & 0xffff, offset + i * 2);
  };
  writeLong(0, 0x00fffffc);
  writeLong(4, 0x00000200);
  writeWords(0x200, [
    0x46fc, 0x2000,
    0x33fc, 0x8004, 0x00c0, 0x0004,
    0x33fc, 0x8104, 0x00c0, 0x0004,
    0x33fc, 0x8c81, 0x00c0, 0x0004,
    0x33fc, 0x8700, 0x00c0, 0x0004,
    0x33fc, 0x8407, 0x00c0, 0x0004,
    0x33fc, 0x8f02, 0x00c0, 0x0004,
    0x23fc, 0xc000, 0x0000, 0x00c0, 0x0004,
    0x33fc, 0x000e, 0x00c0, 0x0000,
    0x33fc, 0x8144, 0x00c0, 0x0004,
    0x60fe,
  ]);
  return rom;
}

interface SyntheticWorkspace {
  ws: ReturnType<typeof makeTmpWorkspace>;
  base: BasePack;
  rom: Buffer;
  wasm: Uint8Array;
}

function writeExtracted(wsRoot: string, relPath: string, content: string | Buffer): void {
  const full = path.join(wsRoot, "extracted", ...relPath.split("/"));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

async function setupSyntheticWorkspace(
  game: string,
  options: { withNative: boolean },
): Promise<SyntheticWorkspace> {
  const ws = makeTmpWorkspace();
  const fixture = buildSyntheticRemakeFixture();

  // Синтетическая фикстура в формате extracted/<game>/: exportRemakePack собирает из неё
  // Base Pack v2 с заглавным экраном, спрайтами, уровнем, gameplay и (опционально) native-сценой.
  writeExtracted(
    ws.root,
    `${game}/graphics/title_screen.png`,
    Buffer.from(fixture.assets.get("assets/graphics/title.png")!),
  );
  writeExtracted(
    ws.root,
    `${game}/graphics/palette.json`,
    JSON.stringify({
      palettes: fixture.pack.palettes[0]!.lines.map((line) => ({
        colors: line.map((hex) => ({ hex })),
      })),
    }),
  );
  writeExtracted(
    ws.root,
    `${game}/graphics/sprites/units.png`,
    Buffer.from(fixture.assets.get("assets/sprites/units.png")!),
  );
  for (const spriteId of ["missile", "explosion"]) {
    const atlas = JSON.parse(
      Buffer.from(fixture.assets.get(`assets/sprites/${spriteId}.json`)!).toString("utf-8"),
    ) as Record<string, unknown>;
    atlas.image = "units.png";
    writeExtracted(ws.root, `${game}/graphics/sprites/${spriteId}.json`, JSON.stringify(atlas));
  }
  writeExtracted(
    ws.root,
    `${game}/levels/arena.json`,
    Buffer.from(fixture.assets.get("assets/levels/arena.json")!),
  );
  writeExtracted(
    ws.root,
    `${game}/gameplay/gameplay.json`,
    Buffer.from(fixture.assets.get("assets/gameplay/gameplay.json")!),
  );
  writeExtracted(
    ws.root,
    `${game}/manifest.json`,
    JSON.stringify({
      schemaVersion: 1,
      game,
      ok: true,
      header: { name: "DUNE SYNTHETIC" },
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
  fs.mkdirSync(path.join(ws.root, "games-configs"), { recursive: true });
  fs.writeFileSync(
    path.join(ws.root, "games-configs", `${game}.json`),
    JSON.stringify({
      id: game,
      name: "Dune Synthetic Remake",
      remake: {
        title: "Dune Synthetic Remake",
        sceneSprites: [
          {
            sceneId: "title",
            sprite: "missile",
            animation: "idle",
            x: 80,
            y: 60,
            layer: "front",
            zIndex: 1,
            playing: true,
          },
        ],
      },
      levels: {
        arena: { sceneId: "mission", title: "Synthetic Arena" },
      },
    }),
  );

  let rom: Buffer = Buffer.alloc(0);
  let wasm = new Uint8Array(0);
  if (options.withNative) {
    rom = buildScreenRom();
    const compiled = compileLinkedCore(new Uint8Array(rom), { discoverRamCode: false });
    const exact = buildExactCoreArtifact(compiled, { rom: new Uint8Array(rom) });
    const coreDir = path.join(ws.root, "extracted", game, "core");
    fs.mkdirSync(coreDir, { recursive: true });
    for (const file of compiled.files) {
      const bytes =
        typeof file.content === "string" ? Buffer.from(file.content, "utf-8") : Buffer.from(file.content);
      const target = path.join(coreDir, ...file.path.split("/"));
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, bytes);
    }
    fs.writeFileSync(path.join(coreDir, "linked-core.json"), compiled.manifestJson, "utf-8");
    fs.writeFileSync(path.join(coreDir, "exact-core.json"), exact.manifestJson, "utf-8");
    if (exact.romImage) {
      fs.writeFileSync(path.join(coreDir, exact.romImage.file), Buffer.from(exact.romImage.content));
    }
    wasm = new Uint8Array(compiled.wasm);
  }

  const exported = await exportRemakePack({ workspaceRoot: ws.root, game });
  writeExtracted(ws.root, `${game}/remake/project.json`, `${JSON.stringify(exported.project, null, 2)}\n`);
  const base = exported.basePack;
  return { ws, base, rom, wasm };
}

function expectCleanReport(report: ReturnType<Awaited<ReturnType<typeof openBrowserPage>>["snapshotReport"]>): void {
  expect(report.consoleErrors).toEqual([]);
  expect(report.pageErrors).toEqual([]);
  expect(report.unhandledRejections).toEqual([]);
  expect(report.securityPolicyViolations).toEqual([]);
  expect(report.failedRequests).toEqual([]);
  for (const request of report.requests) {
    if (/^https?:/i.test(request.url)) {
      expect(new URL(request.url).hostname, `external request ${request.url}`).toBe("127.0.0.1");
    }
  }
}

function expectNonEmptyCanvas(
  digest: Awaited<ReturnType<typeof getCanvasDigest>>,
  minDistinctColors = 4,
): void {
  expect(digest.found).toBe(true);
  expect(digest.error).toBeUndefined();
  expect(digest.width).toBe(320);
  expect(digest.height).toBe(224);
  expect(digest.nonBlack ?? 0).toBeGreaterThan(1000);
  expect(digest.distinctColors ?? 0).toBeGreaterThanOrEqual(minDistinctColors);
  expect(digest.fnv1a64).toMatch(/^[0-9a-f]{16}$/);
}

describe.skipIf(!browserInfo.available)("Этап 15.0a: E2E продукта в настоящем браузере", () => {
  let browser: Awaited<ReturnType<typeof launchBrowser>>;
  let runtime: SyntheticWorkspace;
  let studio: Awaited<ReturnType<typeof startStudioServer>>;
  let staticApp: Awaited<ReturnType<typeof startStaticServer>>;
  let nodeHeadless: ReturnType<typeof runNativeHeadless>;

  beforeAll(async () => {
    browser = await launchBrowser();
    runtime = await setupSyntheticWorkspace("dune", { withNative: true });
    await buildRemakeWeb({ workspaceRoot: runtime.ws.root, game: "dune" });
    studio = await startStudioServer({
      workspaceRoot: runtime.ws.root,
      extractedRoot: path.join(runtime.ws.root, "extracted"),
      publishService: true,
    });
    const distWeb = path.join(runtime.ws.root, "dist-web");
    const buildScript = spawnSync(process.execPath, [path.join(repoRoot, "scripts", "build-web.mjs"), "dune"], {
      cwd: repoRoot,
      env: { ...process.env, WORKSPACE_PATH: runtime.ws.root, REMAKE_OUT_DIR: distWeb },
      encoding: "utf-8",
    });
    expect(buildScript.status, `${buildScript.stdout}\n${buildScript.stderr}`).toBe(0);
    staticApp = await startStaticServer({ rootDir: distWeb });
    nodeHeadless = runNativeHeadless({
      rom: new Uint8Array(runtime.rom),
      wasm: runtime.wasm,
      frames: 3,
      region: "ntsc",
      controller: "3-button",
      exceptionMode: "halt",
      digest: "none",
      captureAudio: false,
    });
  }, 240000);

  afterAll(async () => {
    await staticApp?.close();
    await studio?.close();
    await browser?.close();
    runtime?.ws.cleanup();
  });

  it("собранный remake/web и dist/web поднимаются без ошибок/CSP и рисуют непустой канвас", async () => {
    const session = await openBrowserPage(browser);
    try {
      session.page.setDefaultTimeout(30000);
      await session.page.goto(`${studio.url}/remake/dune/`, { waitUntil: "load" });
      await waitForRemakeReady(session.page);
      const state = await getRemakeDebugState(session.page);
      expect(state.present).toBe(true);
      expect(state.error).toBe("");
      expect(state.mode).toBe("remake");
      expect(state.phase).toBe("title");
      expect(String(state.status)).toContain("Phase: title");
      await session.page.waitForFunction(
        () => window.__remakeDebug.getSnapshot().frame >= 2,
        undefined,
        { timeout: 10000 },
      );
      const digest = await getCanvasDigest(session.page);
      expectNonEmptyCanvas(digest);
      const png = PNG.sync.read(await takeElementScreenshot(session.page));
      expect(png.width).toBeGreaterThanOrEqual(320);
      expect(png.height).toBeGreaterThanOrEqual(224);
      let nonBlackPng = 0;
      for (let offset = 0; offset < png.data.length; offset += 4) {
        if (png.data[offset] || png.data[offset + 1] || png.data[offset + 2]) nonBlackPng++;
      }
      expect(nonBlackPng).toBeGreaterThan(1000);
      expectCleanReport(session.snapshotReport());

      // Артефакт, собранный scripts/build-web.mjs (dist/web-оболочка) на синтетической фикстуре.
      await session.page.goto(`${staticApp.url}/`, { waitUntil: "load" });
      await waitForRemakeReady(session.page);
      const distState = await getRemakeDebugState(session.page);
      expect(distState.present).toBe(true);
      expect(distState.error).toBe("");
      expect(distState.phase).toBe("title");
      expectNonEmptyCanvas(await getCanvasDigest(session.page));
      expectCleanReport(session.snapshotReport());
    } finally {
      await session.close();
    }
  }, 60000);

  it("?headless=1&frames=N в реальном браузере даёт тот же дайджест, что runNativeHeadless в Node", async () => {
    const session = await openBrowserPage(browser);
    try {
      session.page.setDefaultTimeout(30000);
      await session.page.goto(`${studio.url}/remake/dune/?headless=1&frames=3`, {
        waitUntil: "load",
      });
      await waitForRemakeDebug(session.page);
      await waitForRemakeReady(session.page);
      const state = await getRemakeDebugState(session.page);
      expect(state.isHeadless).toBe(true);
      expect(state.mode).toBe("fidelity");
      const report = state.headlessReport as Record<string, any>;
      expect(report.error).toBeUndefined();
      // Перекрёстная сверка: браузер исполняет то же WASM-ядро на браузерной HLE,
      // Node-эталон считается независимо через runNativeHeadless.
      expect(report.framesRun).toBe(nodeHeadless.framesRun);
      expect(report.steps).toBe(nodeHeadless.steps);
      expect(report.cycles).toBe(nodeHeadless.cycles);
      expect(report.halted).toBe(nodeHeadless.halted);
      expect(report.stopReason).toBe(nodeHeadless.stopReason);
      expect(report.interrupts).toBe(nodeHeadless.interrupts);
      expect(report.exceptions).toBe(nodeHeadless.exceptions);
      expect(report.final).toEqual(nodeHeadless.final);
      expect(report.final.sha256).toBe(nodeHeadless.final?.sha256);
      expect(String(state.status)).toContain("Headless: dune");
      expectCleanReport(session.snapshotReport());
    } finally {
      await session.close();
    }
  }, 60000);

  it("?mode=fidelity и кнопка переключают режимы, Canvas показывает кадр точной копии", async () => {
    const session = await openBrowserPage(browser);
    try {
      session.page.setDefaultTimeout(30000);
      await session.page.goto(`${studio.url}/remake/dune/?mode=fidelity`, { waitUntil: "load" });
      await waitForRemakeReady(session.page);
      await session.page.waitForFunction(
        () => {
          const state = window.__remakeDebug.getNativeState();
          return state && !state.halted && state.frame >= 2;
        },
        undefined,
        { timeout: 15000 },
      );
      const fidelity = await getRemakeDebugState(session.page);
      expect(fidelity.error).toBe("");
      expect(fidelity.mode).toBe("fidelity");
      expect(fidelity.nativeState).toMatchObject({ halted: false });
      expect(String(fidelity.status)).toContain("Mode: fidelity");
      const pixel = await session.page.evaluate(() => {
        const canvas = document.getElementById("screen") as HTMLCanvasElement;
        return Array.from(canvas.getContext("2d")!.getImageData(0, 0, 1, 1).data);
      });
      expect(pixel).toEqual([239, 0, 0, 255]);
      expectNonEmptyCanvas(await getCanvasDigest(session.page), 1);

      await session.page.locator("#mode-button").click();
      await session.page.waitForFunction(() => window.__remakeDebug.getMode() === "remake", undefined, {
        timeout: 10000,
      });
      expect(await session.page.locator("#mode-button").textContent()).toBe("Режим: Ремейк");
      await session.page.locator("#mode-button").click();
      await session.page.waitForFunction(() => window.__remakeDebug.getMode() === "fidelity", undefined, {
        timeout: 10000,
      });
      expect(await session.page.locator("#mode-button").textContent()).toBe("Режим: Точная копия");
      expectCleanReport(session.snapshotReport());
    } finally {
      await session.close();
    }
  }, 60000);

  it("ввод клавиатурой, save/load состояния GameRuntime и ?demo=1 работают в браузере", async () => {
    const session = await openBrowserPage(browser);
    try {
      session.page.setDefaultTimeout(30000);
      await session.page.goto(`${studio.url}/remake/dune/`, { waitUntil: "load" });
      await waitForRemakeReady(session.page);
      // title → menu → level: два нажатия Start с отпусканием между ними.
      await session.page.keyboard.down("Enter");
      await session.page.waitForFunction(
        () => window.__remakeDebug.getSnapshot().phase === "menu",
        undefined,
        { timeout: 10000 },
      );
      await session.page.keyboard.up("Enter");
      await session.page.waitForFunction(
        (steps) => window.__remakeDebug.getFixedSteps() >= steps + 2,
        await session.page.evaluate(() => window.__remakeDebug.getFixedSteps()),
        { timeout: 10000 },
      );
      await session.page.keyboard.down("Enter");
      await session.page.waitForFunction(
        () => window.__remakeDebug.getSnapshot().phase === "level",
        undefined,
        { timeout: 10000 },
      );
      await session.page.keyboard.up("Enter");
      const beforeInput = await getRemakeDebugState(session.page);
      const snapshotBefore = beforeInput.snapshot as Record<string, any>;
      expect(snapshotBefore.phase).toBe("level");
      const playerId = snapshotBefore.playerId as string;
      const xBefore = (
        snapshotBefore.entities as Array<{ id: string; x: number }>
      ).find((entity) => entity.id === playerId)?.x;
      expect(typeof xBefore).toBe("number");

      await session.page.keyboard.down("ArrowRight");
      await session.page.waitForFunction(
        ({ id, x }) => {
          const snapshot = window.__remakeDebug.getSnapshot();
          const player = snapshot.entities.find((entity: { id: string; x: number }) => entity.id === id);
          return Boolean(player && player.x > x + 4);
        },
        { id: playerId, x: xBefore! },
        { timeout: 10000 },
      );
      expect(String((await getRemakeDebugState(session.page)).status)).toContain("Input: right");
      await session.page.keyboard.up("ArrowRight");

      const savedJson = await session.page.evaluate(() =>
        JSON.stringify(window.__remakeDebug.saveState()),
      );
      const saved = JSON.parse(savedJson) as Record<string, any>;
      expect(saved.format).toBe("remake-save-state");
      await session.page.keyboard.down("ArrowRight");
      await session.page.waitForFunction(
        ({ id, x }) => {
          const snapshot = window.__remakeDebug.getSnapshot();
          const player = snapshot.entities.find((entity: { id: string; x: number }) => entity.id === id);
          return Boolean(player && player.x > x + 6);
        },
        { id: playerId, x: (saved.entities as Array<{ id: string; x: number }>).find((e) => e.id === playerId)!.x },
        { timeout: 10000 },
      );
      await session.page.keyboard.up("ArrowRight");
      const restored = await session.page.evaluate((json) => {
        const ok = window.__remakeDebug.loadState(JSON.parse(json));
        return {
          ok,
          roundtrip: window.__remakeDebug.saveState(),
          snapshot: window.__remakeDebug.getSnapshot(),
        };
      }, savedJson);
      expect(restored.ok).toBe(true);
      expect(restored.roundtrip).toEqual(saved);
      expect(restored.snapshot.phase).toBe("level");
      expectCleanReport(session.snapshotReport());

      // ?demo=1: демо-скрипт сам нажимает Start и переходит в уровень.
      await session.page.goto(`${studio.url}/remake/dune/?demo=1`, { waitUntil: "load" });
      await waitForRemakeReady(session.page);
      const demo = await getRemakeDebugState(session.page);
      expect(demo.demoMode).toBe(true);
      expect(String(demo.status)).toContain("(demo)");
      await session.page.waitForFunction(
        () => window.__remakeDebug.getSnapshot().phase === "level",
        undefined,
        { timeout: 10000 },
      );
      expectCleanReport(session.snapshotReport());
    } finally {
      await session.close();
    }
  }, 90000);

  describe("сквозной сценарий Studio: правка → revision → POST publish → /remake/ в том же браузере", () => {
    let studioWs: SyntheticWorkspace;
    let studioServer: Awaited<ReturnType<typeof startStudioServer>>;

    beforeAll(async () => {
      studioWs = await setupSyntheticWorkspace("dune", { withNative: false });
      studioServer = await startStudioServer({
        workspaceRoot: studioWs.ws.root,
        extractedRoot: path.join(studioWs.ws.root, "extracted"),
        publishService: true,
      });
    }, 120000);

    afterAll(async () => {
      await studioServer?.close();
      studioWs?.ws.cleanup();
    });

    it("правит кадр спрайта в Studio UI, публикует и показывает изменение на Canvas /remake/dune/", async () => {
      const session = await openBrowserPage(browser);
      try {
        session.page.setDefaultTimeout(60000);
        await session.page.goto(`${studioServer.url}/studio/dune/`, { waitUntil: "load" });
        await session.page.waitForSelector("[data-studio-root]");
        const revisionBefore = await session.page.evaluate(
          () => document.querySelector("[data-studio-root]")?.getAttribute("data-current-revision"),
        );
        expect(revisionBefore).toBeTruthy();
        await session.page.waitForSelector("#editor-sprites form[data-edit-type='sprite-frame']", {
          state: "attached",
        });
        await session.page.evaluate(() => {
          for (const details of Array.from(document.querySelectorAll("#editor-sprites details"))) {
            (details as HTMLDetailsElement).open = true;
          }
        });

        // Редактируем оба кадра спрайта missile: сдвиг origin на 8px виден на заглавном экране.
        for (const frameId of ["idle0", "idle1"]) {
          const form = session.page.locator(
            `#sprite-missile form[data-edit-type="sprite-frame"][data-frame-id="${frameId}"]`,
          );
          await form.locator('input[name="originX"]').fill("0");
          await form.locator('input[name="originY"]').fill("0");
          const status = session.page.locator("[data-studio-status]").first();
          await form.locator('button[type="submit"]').click();
          await session.page.waitForFunction(
            () => {
              const node = document.querySelector("[data-studio-status]");
              return Boolean(node && String(node.textContent).startsWith("Сохранено:"));
            },
            undefined,
            { timeout: 15000 },
          );
          void status;
        }
        const revisionResponse = await fetch(`${studioServer.url}/studio/dune/api/revision`);
        expect(revisionResponse.status).toBe(200);
        const revisionAfter = (await revisionResponse.json()) as { revision: string };
        expect(revisionAfter.revision).not.toBe(revisionBefore);

        const publishResponsePromise = session.page.waitForResponse(
          (response) =>
            response.url() === `${studioServer.url}/studio/dune/api/publish` &&
            response.request().method() === "POST",
          { timeout: 90000 },
        );
        await session.page.locator('form[data-publish-form] button[type="submit"]').click();
        const publishResponse = await publishResponsePromise;
        expect(publishResponse.status()).toBe(200);
        const publishBody = (await publishResponse.json()) as Record<string, any>;
        expect(publishBody.ok).toBe(true);
        expect(publishBody.published).toBe(true);
        expect(publishBody.output?.url).toBe("/remake/dune/");
        await session.page.waitForFunction(
          () => {
            const node = document.querySelector("[data-publish-result]");
            return Boolean(node && String(node.textContent).includes("/remake/dune/"));
          },
          undefined,
          { timeout: 30000 },
        );
        expectCleanReport(session.snapshotReport());

        // Открываем опубликованную сборку в том же браузере и видим сдвиг спрайта.
        await session.page.goto(`${studioServer.url}/remake/dune/`, { waitUntil: "load" });
        await waitForRemakeReady(session.page);
        const state = await getRemakeDebugState(session.page);
        expect(state.error).toBe("");
        expect(state.phase).toBe("title");
        expectNonEmptyCanvas(await getCanvasDigest(session.page));
        const pixels = await session.page.evaluate(() => {
          const canvas = document.getElementById("screen") as HTMLCanvasElement;
          const context = canvas.getContext("2d")!;
          const sample = (x: number, y: number) => Array.from(context.getImageData(x, y, 1, 1).data);
          // Кадр 16x16: внутренний цветной блок — локальные (4..13, 4..13).
          // После сдвига origin с 8 на 0 спрайт рисуется в (80,60), а не в (72,52).
          return { oldTopLeft: sample(76, 56), newInner: sample(89, 69) };
        });
        const spriteColors = [
          [80, 220, 255, 255],
          [255, 150, 40, 255],
        ];
        expect(spriteColors).not.toContainEqual(pixels.oldTopLeft);
        expect(spriteColors).toContainEqual(pixels.newInner);
        expectCleanReport(session.snapshotReport());
      } finally {
        await session.close();
      }
    }, 120000);
  });
});
