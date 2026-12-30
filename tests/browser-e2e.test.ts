// Этап 15.0a: E2E-обвязка продукта в настоящем браузере (dev-only Playwright Chromium).
// Запускается отдельным гейтом `npm run test:e2e`; без установленного браузера тесты пропускаются.
// Все сценарии — на синтетической фикстуре (без реального ROM/ассетов Dune).

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { spawnSync } from "child_process";
import { PNG } from "pngjs";
import { validateOpenLogicScenario } from "@ai-gen-reverser/contracts/open-logic.js";
import { runNativeHeadless } from "@ai-gen-reverser/runtime/index.js";
import { buildRemakeWeb } from "@ai-gen-reverser/builder/remake-build.js";
import {
  buildSyntheticCampaignModel,
  setupSyntheticWorkspace,
  type SyntheticWorkspace,
} from "./helpers/synthetic-remake-workspace.js";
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

async function postJson(
  url: string,
  body: unknown,
): Promise<{ status: number; body: Record<string, any> }> {
  expect(new URL(url).hostname).toBe("127.0.0.1");
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  expect(response.headers.get("content-type"), url).toContain("application/json");
  return { status: response.status, body: (await response.json()) as Record<string, any> };
}

async function fetchPng(url: string): Promise<PNG> {
  expect(new URL(url).hostname).toBe("127.0.0.1");
  const response = await fetch(url);
  expect(response.status, url).toBe(200);
  expect(response.headers.get("content-type")).toContain("image/png");
  return PNG.sync.read(Buffer.from(await response.arrayBuffer()));
}

function countRgb(png: PNG, r: number, g: number, b: number): number {
  let count = 0;
  for (let offset = 0; offset < png.data.length; offset += 4) {
    if (png.data[offset] === r && png.data[offset + 1] === g && png.data[offset + 2] === b) count++;
  }
  return count;
}

function countChangedPixels(before: PNG, after: PNG): number {
  expect(after.width).toBe(before.width);
  expect(after.height).toBe(before.height);
  let changed = 0;
  for (let offset = 0; offset < before.data.length; offset += 4) {
    if (
      before.data[offset] !== after.data[offset] ||
      before.data[offset + 1] !== after.data[offset + 1] ||
      before.data[offset + 2] !== after.data[offset + 2]
    ) {
      changed++;
    }
  }
  return changed;
}

async function submitStudioForm(
  page: Awaited<ReturnType<typeof openBrowserPage>>["page"],
  editUrl: string,
  form: ReturnType<Awaited<ReturnType<typeof openBrowserPage>>["page"]["locator"]>,
): Promise<Record<string, any>> {
  const responsePromise = page.waitForResponse(
    (response) =>
      response.url() === editUrl && response.request().method() === "POST",
    { timeout: 30000 },
  );
  // DOM-клик: в длинной панели логики Playwright-клик может перекрываться
  // sticky-элементами при скролле; кнопка всё равно шлёт реальный submit-обработчик.
  await form
    .locator('button[type="submit"]')
    .evaluate((button) => (button as HTMLButtonElement).click());
  const response = await responsePromise;
  expect(response.status()).toBe(200);
  return (await response.json()) as Record<string, any>;
}

async function setColorInput(
  form: ReturnType<Awaited<ReturnType<typeof openBrowserPage>>["page"]["locator"]>,
  value: string,
): Promise<void> {
  await form.locator('input[name="color"]').evaluate((node, next) => {
    const input = node as HTMLInputElement;
    input.value = next;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }, value);
}

async function waitCampaignPhase(
  page: Awaited<ReturnType<typeof openBrowserPage>>["page"],
  phase: string,
): Promise<void> {
  await page.waitForFunction(
    (expected) => window.__remakeDebug.getCampaignState()?.phase === expected,
    phase,
    { timeout: 15000 },
  );
}

async function waitCampaignSteps(
  page: Awaited<ReturnType<typeof openBrowserPage>>["page"],
  delta: number,
): Promise<void> {
  const current = await page.evaluate(() => window.__remakeDebug.getFixedSteps());
  await page.waitForFunction(
    ({ start, steps }) => window.__remakeDebug.getFixedSteps() >= start + steps,
    { start: current, steps: delta },
    { timeout: 10000 },
  );
}

async function confirmCampaignPhase(
  page: Awaited<ReturnType<typeof openBrowserPage>>["page"],
  nextPhase: string,
): Promise<void> {
  await page.keyboard.down("Enter");
  await waitCampaignPhase(page, nextPhase);
  await page.keyboard.up("Enter");
  // Отпускание кнопки должно попасть хотя бы в один фиксированный шаг,
  // иначе следующий Enter не даст фронта нажатия.
  await waitCampaignSteps(page, 2);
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

  describe("Этап 18.2: сквозная кампания в настоящем браузере без ROM/точного ядра", () => {
    let campaignWs: SyntheticWorkspace;
    let campaignBuild: Awaited<ReturnType<typeof buildRemakeWeb>>;
    let campaignApp: Awaited<ReturnType<typeof startStaticServer>>;
    let campaignPack: Record<string, any>;

    beforeAll(async () => {
      campaignWs = await setupSyntheticWorkspace("dune", {
        withNative: false,
        gameModel: buildSyntheticCampaignModel("dune"),
      });
      campaignBuild = await buildRemakeWeb({
        workspaceRoot: campaignWs.ws.root,
        game: "dune",
        publication: "remake-project",
      });
      campaignPack = JSON.parse(
        fs.readFileSync(path.join(campaignWs.ws.root, campaignBuild.packPath), "utf-8"),
      ) as Record<string, any>;
      campaignApp = await startStaticServer({ rootDir: campaignBuild.absoluteOutputDir });
    }, 120000);

    afterAll(async () => {
      await campaignApp?.close();
      campaignWs?.ws.cleanup();
    });

    it("сборка кампании publishable без ROM/точного ядра, в бюджетах и без предупреждений", () => {
      expect(campaignPack.gameModel).toBe("assets/game-model/game_model.json");
      expect(
        (campaignPack.scenes as Array<{ kind: string }>).some((scene) => scene.kind === "native"),
      ).toBe(false);
      expect(campaignBuild.manifest.legal).toMatchObject({
        publication: "remake-project",
        scope: "publishable",
        containsRomDerivatives: false,
        containsRomImage: false,
        containsRecompiledCore: false,
        nativeScenes: 0,
      });
      expect(campaignBuild.manifest.embedded.baseCore).toBeUndefined();
      expect(campaignBuild.manifest.functionDispatch).toMatchObject({
        mode: "published-remake",
        ok: true,
      });
      expect(campaignBuild.manifest.functionDispatch.summary).toMatchObject({
        native: 0,
        override: 0,
        unresolved: 0,
      });
      expect(campaignBuild.manifest.budgets.violations).toEqual([]);
      expect(campaignBuild.manifest.budgets.withinBudget).toBe(true);
      expect(campaignBuild.manifest.budgets.actual.runtimeBytes).toBeLessThanOrEqual(
        campaignBuild.manifest.budgets.limits.maxRuntimeBytes,
      );
      expect(campaignBuild.manifest.budgets.actual.embeddedDataUrlBytes).toBeLessThanOrEqual(
        campaignBuild.manifest.budgets.limits.maxEmbeddedDataUrlBytes,
      );
      expect(campaignBuild.manifest.budgets.actual.runtimeBytes).toBe(
        campaignBuild.manifest.runtime.bytes,
      );
      expect(campaignBuild.manifest.budgets.actual.indexBytes).toBe(
        campaignBuild.manifest.index.bytes,
      );
      expect(campaignBuild.manifest.warnings).toEqual([]);
      expect(campaignBuild.warnings).toEqual([]);
    });

    it("проходит титул → меню → все миссии дома → финал клавиатурой, save/load кампании, ноль ошибок/предупреждений", async () => {
      const session = await openBrowserPage(browser);
      try {
        const page = session.page;
        page.setDefaultTimeout(30000);
        await page.goto(`${campaignApp.url}/`, { waitUntil: "load" });
        await waitForRemakeReady(page);
        const initial = await getRemakeDebugState(page);
        expect(initial.present).toBe(true);
        expect(initial.error).toBe("");
        expect(initial.phase).toBe("title");
        const initialCampaign = initial.campaignState as Record<string, any>;
        expect(initialCampaign.phase).toBe("title");
        expect(initialCampaign.missionId).toBe("alpha_mission1");
        expect(initialCampaign.houseId).toBe("alpha");
        expect(initialCampaign.progress.houses.alpha).toMatchObject({
          completedMissions: [],
          unlockedMissionIndex: 0,
          finaleReached: false,
        });
        const missions = initial.campaignMissions as Array<Record<string, any>>;
        expect(missions.map((mission) => mission.missionId)).toEqual([
          "alpha_mission1",
          "alpha_mission2",
          "beta_mission1",
        ]);
        expect(
          missions.filter((mission) => mission.unlocked).map((mission) => mission.missionId),
        ).toEqual(["alpha_mission1", "beta_mission1"]);
        expectNonEmptyCanvas(await getCanvasDigest(page));

        // title → menu → select → briefing.
        await confirmCampaignPhase(page, "menu");
        await confirmCampaignPhase(page, "select");
        expect((await getRemakeDebugState(page)).campaignState).toMatchObject({
          phase: "select",
          missionId: "alpha_mission1",
          houseId: "alpha",
        });
        // Закрытая миссия alpha_mission2 недоступна стрелками.
        await page.keyboard.down("ArrowDown");
        await waitCampaignSteps(page, 2);
        await page.keyboard.up("ArrowDown");
        await waitCampaignSteps(page, 2);
        expect(((await getRemakeDebugState(page)).campaignState as Record<string, any>).missionId).toBe(
          "alpha_mission1",
        );
        await confirmCampaignPhase(page, "briefing");
        expect((await getRemakeDebugState(page)).campaignState).toMatchObject({
          phase: "briefing",
          missionId: "alpha_mission1",
        });

        // Миссия 1: briefing → level → victory; подтверждение ведёт в брифинг миссии 2.
        await confirmCampaignPhase(page, "victory");
        let campaignState = (await getRemakeDebugState(page)).campaignState as Record<string, any>;
        expect(campaignState).toMatchObject({ phase: "victory", missionId: "alpha_mission1" });
        expect(campaignState.progress.houses.alpha).toMatchObject({
          completedMissions: ["alpha_mission1"],
          unlockedMissionIndex: 1,
          finaleReached: false,
        });
        await confirmCampaignPhase(page, "briefing");
        campaignState = (await getRemakeDebugState(page)).campaignState as Record<string, any>;
        expect(campaignState).toMatchObject({
          phase: "briefing",
          missionId: "alpha_mission2",
          houseId: "alpha",
        });

        // Миссия 2 (последняя в доме): victory → finale.
        await confirmCampaignPhase(page, "victory");
        campaignState = (await getRemakeDebugState(page)).campaignState as Record<string, any>;
        expect(campaignState).toMatchObject({ phase: "victory", missionId: "alpha_mission2" });
        expect(campaignState.progress.houses.alpha).toMatchObject({
          completedMissions: ["alpha_mission1", "alpha_mission2"],
          finaleReached: true,
        });
        await confirmCampaignPhase(page, "finale");
        campaignState = (await getRemakeDebugState(page)).campaignState as Record<string, any>;
        expect(campaignState).toMatchObject({
          phase: "finale",
          finale: true,
          finaleHouseId: "alpha",
        });
        const finaleState = await getRemakeDebugState(page);
        expect(finaleState.campaignHud).toMatchObject({
          phase: "finale",
          lines: ["Campaign complete: House Alpha", "Missions: 2/2"],
        });
        expect(String(finaleState.status)).toContain("Phase: finale");
        // События прошли титул → меню → выбор → брифинг → уровень → победа → финал.
        const events = (await getRemakeDebugState(page)).events as Array<Record<string, any>>;
        const eventPhases = new Set(
          events.filter((event) => event.type === "phase").map((event) => String(event.phase)),
        );
        for (const phase of ["title", "menu", "select", "briefing", "level", "victory", "finale"]) {
          expect(eventPhases.has(phase), `phase event ${phase}`).toBe(true);
        }
        expect(
          events
            .filter((event) => event.type === "missionComplete")
            .map((event) => event.missionId),
        ).toEqual(["alpha_mission1", "alpha_mission2"]);
        expect(events).toContainEqual({ type: "finale", houseId: "alpha" });
        expectNonEmptyCanvas(await getCanvasDigest(page));

        // Save/load кампании в браузере: open-logic save state и контракт ошибок загрузки.
        const saved = await page.evaluate(() => window.__remakeDebug.saveState());
        expect(saved).toMatchObject({
          schemaVersion: 1,
          format: "remake-save-state",
          engine: "open-logic",
          game: "dune",
          finale: true,
          finaleHouseId: "alpha",
        });
        const loadResult = await page.evaluate((state) => {
          const foreign = window.__remakeDebug.loadState({ ...state, game: "other-game" });
          const foreignError = window.__remakeDebug.getLastLoadError();
          const ok = window.__remakeDebug.loadState(state);
          return {
            foreign,
            foreignError,
            ok,
            lastError: window.__remakeDebug.getLastLoadError(),
            state: window.__remakeDebug.getCampaignState(),
          };
        }, saved);
        expect(loadResult.foreign).toBe(false);
        expect(String(loadResult.foreignError)).toMatch(/does not match/);
        expect(loadResult.ok).toBe(true);
        expect(loadResult.lastError).toBeNull();
        expect(loadResult.state).toMatchObject({ phase: "finale", finaleHouseId: "alpha" });

        // Выход из финала в титул сохраняет прогресс дома.
        await confirmCampaignPhase(page, "title");
        campaignState = (await getRemakeDebugState(page)).campaignState as Record<string, any>;
        expect(campaignState.phase).toBe("title");
        expect(campaignState.progress.houses.alpha).toMatchObject({
          completedMissions: ["alpha_mission1", "alpha_mission2"],
          finaleReached: true,
        });

        // Второй дом независим: его первая миссия открыта, вторая (закрытая) отсутствует.
        const betaMissions = (campaignState.progress.houses.beta as Record<string, any>)
          .completedMissions;
        expect(betaMissions).toEqual([]);
        expect(
          (await getRemakeDebugState(page)).campaignProgress as Record<string, any>,
        ).toMatchObject({
          houses: {
            beta: { completedMissions: [], unlockedMissionIndex: 0, finaleReached: false },
          },
        });
        const report = session.snapshotReport();
        expectCleanReport(report);
        expect(report.consoleWarnings).toEqual([]);
      } finally {
        await session.close();
      }
    }, 120000);
  });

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
        // Этап 16.2: строка texts из редактора текстов Studio → publish → видна на Canvas.
        await session.page.waitForSelector("#editor-texts form[data-edit-type='text-value']", {
          state: "attached",
        });
        const textForm = session.page.locator(
          "#editor-texts form[data-edit-type='text-value'][data-text-id='text_0x0e0000']",
        );
        await textForm.locator('textarea[name="text"]').fill("DUNE DUNE");
        await textForm.locator('button[type="submit"]').click();
        await session.page.waitForFunction(
          () => {
            const node = document.querySelector("[data-studio-status]");
            return Boolean(node && String(node.textContent).includes("layer:studio-text"));
          },
          undefined,
          { timeout: 15000 },
        );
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
        const modeSelect = session.page.locator('form[data-publish-form] select[name="mode"]');
        expect(await modeSelect.locator("option").count()).toBe(2);
        await modeSelect.selectOption("own-rom-build");
        await session.page.locator('form[data-publish-form] button[type="submit"]').click();
        const publishResponse = await publishResponsePromise;
        expect(publishResponse.status()).toBe(200);
        const publishBody = (await publishResponse.json()) as Record<string, any>;
        expect(publishBody.ok).toBe(true);
        expect(publishBody.published).toBe(true);
        expect(publishBody.output?.url).toBe("/remake/dune/");
        expect(publishBody.output?.legal).toMatchObject({
          publication: "own-rom-build",
          scope: "publishable",
        });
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
        // Текст «DUNE DUNE» (9 символов × 8px advance) занимает x=16..87, y=100..107; пиксель (60,104) белый.
        const textPixel = await session.page.evaluate(() => {
          const canvas = document.getElementById("screen") as HTMLCanvasElement;
          const context = canvas.getContext("2d")!;
          return Array.from(context.getImageData(60, 104, 1, 1).data);
        });
        expect(textPixel).toEqual([255, 255, 255, 255]);
        expectCleanReport(session.snapshotReport());
      } finally {
        await session.close();
      }
    }, 120000);
  });

  describe("Этап 19.1: один проект Studio — графика + тексты + логика → предпросмотр → publish → игра", () => {
    const game = "dune";
    const scenarioId = "mission1-auto-victory";
    let projectWs: SyntheticWorkspace;
    let projectServer: Awaited<ReturnType<typeof startStudioServer>>;

    beforeAll(async () => {
      projectWs = await setupSyntheticWorkspace(game, {
        withNative: false,
        gameModel: buildSyntheticCampaignModel(game),
        openLogic: {
          scenarios: [
            validateOpenLogicScenario({
              id: scenarioId,
              frames: 2,
              rules: "auto",
              initialState: { phase: "level" },
              events: [],
              checkpoints: [
                {
                  id: "victory",
                  frame: 1,
                  checkFrame: false,
                  expected: {
                    phase: "victory",
                    missionId: "alpha_mission1",
                    hud: {
                      objectives: [
                        { id: "primary", title: "Mission 1 goal", status: "complete" },
                      ],
                    },
                  },
                },
              ],
            }),
          ],
        },
      });
      projectServer = await startStudioServer({
        workspaceRoot: projectWs.ws.root,
        extractedRoot: path.join(projectWs.ws.root, "extracted"),
        publishService: true,
      });
    }, 120000);

    afterAll(async () => {
      await projectServer?.close();
      projectWs?.ws.cleanup();
    });

    it("правит графику, текст и логику в одном проекте, показывает предпросмотр и публикует играемую изменённую игру", async () => {
      const session = await openBrowserPage(browser);
      try {
        const page = session.page;
        page.setDefaultTimeout(60000);
        await page.goto(`${projectServer.url}/studio/${game}/`, { waitUntil: "load" });
        await page.waitForSelector("[data-studio-root]");
        const revisionBefore = await page.evaluate(() =>
          document.querySelector("[data-studio-root]")?.getAttribute("data-current-revision"),
        );
        expect(revisionBefore).toBeTruthy();

        // Базовая линия предпросмотра: сценарий логики проходит (цель достигнута сразу),
        // текст «DUNE» и палитра уровня ещё без правок.
        const textPreviewUrl = `${projectServer.url}/studio/${game}/preview/text/text_0x0e0000.png`;
        const levelPreviewUrl = `${projectServer.url}/studio/${game}/preview/level/arena.png`;
        const textPreviewBefore = await fetchPng(textPreviewUrl);
        const levelPreviewBefore = await fetchPng(levelPreviewUrl);
        expect(countRgb(levelPreviewBefore, 255, 0, 255)).toBe(0);
        const baselineRegression = await postJson(
          `${projectServer.url}/studio/${game}/api/logic-regression`,
          {},
        );
        expect(baselineRegression.status).toBe(200);
        expect(baselineRegression.body.report).toMatchObject({ ok: true, regressions: 0 });
        expect(baselineRegression.body.report.scenarios[0]).toMatchObject({
          id: scenarioId,
          status: "unchanged",
        });

        // 1. Тексты: «DUNE» → «DUNE DUNE», предпросмотр PNG расширяется.
        const textForm = page.locator(
          `#editor-texts form[data-edit-type="text-value"][data-text-id="text_0x0e0000"]`,
        );
        const editUrl = `${projectServer.url}/studio/${game}/api/edit`;
        await textForm.locator('textarea[name="text"]').fill("DUNE DUNE");
        const textEdit = await submitStudioForm(page, editUrl, textForm);
        expect(textEdit.ok).toBe(true);
        expect(textEdit.layerId).toBe("layer:studio-text");
        const textPreviewAfter = await fetchPng(textPreviewUrl);
        expect(textPreviewAfter.width).toBeGreaterThan(textPreviewBefore.width);

        // 2. Графика: цвет палитры уровня (index 1) → #ff00ff, предпросмотр уровня меняется.
        const paletteForm = page.locator(
          `#editor-levels form[data-edit-type="level-palette-color"][data-level-id="arena"][data-line="0"][data-index="1"]`,
        );
        await setColorInput(paletteForm, "#ff00ff");
        const graphicsEdit = await submitStudioForm(page, editUrl, paletteForm);
        expect(graphicsEdit.ok).toBe(true);
        expect(graphicsEdit.layerId).toBe("layer:studio-level");
        const levelPreviewAfter = await fetchPng(levelPreviewUrl);
        const changedPixels = countChangedPixels(levelPreviewBefore, levelPreviewAfter);
        expect(changedPixels).toBeGreaterThan(100);
        expect(countRgb(levelPreviewAfter, 255, 0, 255)).toBeGreaterThan(100);

        // 3. Логика: цель миссии `resourceAtLeast credits` 10 → 50; предпросмотр-регрессия
        // ловит поломку сценария победы до публикации (было pass → стало fail).
        const logicForm = page.locator(
          `#panel-logic form[data-edit-type="logic-objective-amount"][data-mission-id="alpha_mission1"][data-objective-id="primary"]`,
        );
        await logicForm.locator('input[name="amount"]').fill("50");
        const logicEdit = await submitStudioForm(page, editUrl, logicForm);
        expect(logicEdit.ok).toBe(true);
        expect(logicEdit.layerKind).toBe("patches");
        expect(logicEdit.layerId).toBe("layer:studio-logic-patch");
        expect(logicEdit.logicRegression).toMatchObject({ ok: false, regressions: 1 });
        expect(logicEdit.logicRegression.scenarios[0]).toMatchObject({
          id: scenarioId,
          status: "regression",
          beforePassed: true,
          afterPassed: false,
        });
        const regression = await postJson(
          `${projectServer.url}/studio/${game}/api/logic-regression`,
          {},
        );
        expect(regression.status).toBe(200);
        expect(regression.body.report).toMatchObject({ ok: false, regressions: 1 });
        expect(regression.body.report.scenarios[0]).toMatchObject({
          id: scenarioId,
          status: "regression",
        });
        const regressionCheckpoint = regression.body.report.scenarios[0].checkpoints[0];
        expect(regressionCheckpoint.changed).toBe(true);
        expect(regressionCheckpoint.afterMismatches.length).toBeGreaterThan(0);
        await page.waitForFunction(
          (id) => {
            const node = document.querySelector("[data-logic-regression-result]");
            return Boolean(node && String(node.textContent).includes(id) && String(node.textContent).includes("regression"));
          },
          scenarioId,
          { timeout: 15000 },
        );

        // Снимок Studio видит все три измерения в одном проекте до публикации.
        const stateResponse = await fetch(`${projectServer.url}/studio/${game}/api/state`);
        expect(stateResponse.status).toBe(200);
        const snapshot = (await stateResponse.json()) as Record<string, any>;
        expect(snapshot.revision).not.toBe(revisionBefore);
        expect(
          (snapshot.tree.data.texts as Array<{ id: string; text: string }>).find(
            (entry) => entry.id === "text_0x0e0000",
          )?.text,
        ).toBe("DUNE DUNE");
        expect(snapshot.tree.data.levels[0].paletteLines[0][1]).toBe("#ff00ff");
        expect(snapshot.logic.missions[0].objectives[0]).toMatchObject({
          id: "primary",
          amount: 50,
        });
        expect(snapshot.logic.scenarios.map((entry: { id: string }) => entry.id)).toContain(
          scenarioId,
        );
        expect(snapshot.conflicts.layers.map((layer: { kind: string }) => layer.kind)).toEqual(
          expect.arrayContaining(["data", "patches"]),
        );
        expect(snapshot.regressions.find((entry: { id: string }) => entry.id === "plan:layer-conflicts"))
          .toMatchObject({ status: "pass" });
        expect(snapshot.regressions.find((entry: { id: string }) => entry.id === "pack:audit"))
          .toMatchObject({ status: "pass" });

        // Публикация одной кнопкой: правовой режим по умолчанию `remake-project`.
        const publishPromise = page.waitForResponse(
          (response) =>
            response.url() === `${projectServer.url}/studio/${game}/api/publish` &&
            response.request().method() === "POST",
          { timeout: 90000 },
        );
        const modeSelect = page.locator('form[data-publish-form] select[name="mode"]');
        expect(await modeSelect.inputValue()).toBe("remake-project");
        // DOM-клик по той же причине, что и в submitStudioForm (sticky-перекрытие при скролле Playwright).
        await page
          .locator('form[data-publish-form] button[type="submit"]')
          .evaluate((button) => (button as HTMLButtonElement).click());
        const publishResponse = await publishPromise;
        expect(publishResponse.status()).toBe(200);
        const publishBody = (await publishResponse.json()) as Record<string, any>;
        expect(publishBody.ok).toBe(true);
        expect(publishBody.published).toBe(true);
        expect(publishBody.output.url).toBe(`/remake/${game}/`);
        expect(publishBody.output.legal).toMatchObject({
          publication: "remake-project",
          scope: "publishable",
        });
        expect(publishBody.manifest.budgets.withinBudget).toBe(true);
        expect(publishBody.manifest.budgets.violations).toEqual([]);
        expect(publishBody.manifest.warnings).toEqual([]);
        await page.waitForFunction(
          (url) => {
            const node = document.querySelector("[data-publish-result]");
            return Boolean(node && String(node.textContent).includes(url));
          },
          `/remake/${game}/`,
          { timeout: 30000 },
        );
        expectCleanReport(session.snapshotReport());

        // Изменённая игра играется: открываем опубликованную сборку в том же браузере.
        await page.goto(`${projectServer.url}/remake/${game}/`, { waitUntil: "load" });
        await waitForRemakeReady(page);
        const initial = await getRemakeDebugState(page);
        expect(initial.error).toBe("");
        expect(initial.phase).toBe("title");

        // Текст: «DUNE DUNE» — второй «D» (индекс 5) занимает x=56..63, y=100..107.
        // Читаем через копию с willReadFrequently, чтобы Chromium не писал предупреждение Canvas2D.
        const textPixel = await page.evaluate(() => {
          const source = document.getElementById("screen") as HTMLCanvasElement;
          const copy = document.createElement("canvas");
          copy.width = source.width;
          copy.height = source.height;
          const context = copy.getContext("2d", { willReadFrequently: true })!;
          context.drawImage(source, 0, 0);
          return Array.from(context.getImageData(60, 104, 1, 1).data);
        });
        expect(textPixel).toEqual([255, 255, 255, 255]);

        // Проходим титул → меню → выбор → брифинг → уровень клавиатурой.
        await confirmCampaignPhase(page, "menu");
        await confirmCampaignPhase(page, "select");
        await confirmCampaignPhase(page, "briefing");
        await confirmCampaignPhase(page, "level");
        await waitCampaignSteps(page, 6);

        // Логика: с amount=50 (credits=10) цель не выполнена — кампания остаётся в уровне,
        // а не уходит в победу на первом кадре; HUD показывает pending-цель.
        const campaignState = await page.evaluate(() => window.__remakeDebug.getCampaignState());
        expect(campaignState).toMatchObject({
          phase: "level",
          missionId: "alpha_mission1",
          houseId: "alpha",
        });
        expect(campaignState.progress.houses.alpha).toMatchObject({
          completedMissions: [],
          unlockedMissionIndex: 0,
          finaleReached: false,
        });
        const openLogicState = await page.evaluate(() => window.__remakeDebug.getOpenLogicState());
        expect(openLogicState.hud.objectives).toContainEqual({
          id: "primary",
          title: "Mission 1 goal",
          status: "pending",
        });
        const campaignHud = await page.evaluate(() => window.__remakeDebug.getCampaignHud());
        expect(campaignHud.lines).toContain("[ ] Mission 1 goal");

        // Графика: изменённый цвет палитры уровня виден на Canvas уровня.
        const magentaPixels = await page.evaluate(() => {
          const source = document.getElementById("screen") as HTMLCanvasElement;
          const copy = document.createElement("canvas");
          copy.width = source.width;
          copy.height = source.height;
          const context = copy.getContext("2d", { willReadFrequently: true })!;
          context.drawImage(source, 0, 0);
          const data = context.getImageData(0, 0, copy.width, copy.height).data;
          let count = 0;
          for (let offset = 0; offset < data.length; offset += 4) {
            if (
              data[offset] === 255 &&
              data[offset + 1] === 0 &&
              data[offset + 2] === 255 &&
              data[offset + 3] === 255
            ) {
              count++;
            }
          }
          return count;
        });
        expect(magentaPixels).toBeGreaterThan(100);

        // Игра играется: ввод клавиатуры двигает курсор открытой логики.
        const cursorBefore = (await page.evaluate(() =>
          window.__remakeDebug.getOpenLogicState(),
        )) as { cursor: { x: number; y: number } };
        await page.keyboard.down("ArrowRight");
        await waitCampaignSteps(page, 2);
        await page.keyboard.up("ArrowRight");
        await waitCampaignSteps(page, 2);
        const cursorAfter = (await page.evaluate(() =>
          window.__remakeDebug.getOpenLogicState(),
        )) as { cursor: { x: number; y: number } };
        expect(
          cursorAfter.cursor.x !== cursorBefore.cursor.x ||
            cursorAfter.cursor.y !== cursorBefore.cursor.y,
        ).toBe(true);

        const report = session.snapshotReport();
        expectCleanReport(report);
        expect(report.consoleWarnings).toEqual([]);
      } finally {
        await session.close();
      }
    }, 180000);
  });

  describe("Этап 19.2: пользовательские сценарии правок без кода", () => {
    const game = "dune";

    describe("спрайты, палитры и тайлы", () => {
      let graphicsWs: SyntheticWorkspace;
      let graphicsServer: Awaited<ReturnType<typeof startStudioServer>>;

      beforeAll(async () => {
        graphicsWs = await setupSyntheticWorkspace(game, { withNative: false });
        graphicsServer = await startStudioServer({
          workspaceRoot: graphicsWs.ws.root,
          extractedRoot: path.join(graphicsWs.ws.root, "extracted"),
          publishService: true,
        });
      }, 120000);

      afterAll(async () => {
        await graphicsServer?.close();
        graphicsWs?.ws.cleanup();
      });

      it("правит кадр спрайта, палитру и тайлы через Studio UI, проверяет предпросмотр и публикует игру", async () => {
        const session = await openBrowserPage(browser);
        try {
          const page = session.page;
          page.setDefaultTimeout(60000);
          await page.goto(`${graphicsServer.url}/studio/${game}/`, { waitUntil: "load" });
          await page.waitForSelector("[data-studio-root]");
          const revisionBefore = await page.evaluate(() =>
            document.querySelector("[data-studio-root]")?.getAttribute("data-current-revision"),
          );
          expect(revisionBefore).toBeTruthy();

          const editUrl = `${graphicsServer.url}/studio/${game}/api/edit`;
          const palettePreviewUrl = `${graphicsServer.url}/studio/${game}/preview/palette/title.png`;
          const levelPreviewUrl = `${graphicsServer.url}/studio/${game}/preview/level/arena.png`;
          const palettePreviewBefore = await fetchPng(palettePreviewUrl);
          const levelPreviewBefore = await fetchPng(levelPreviewUrl);
          expect(countRgb(palettePreviewBefore, 0, 255, 0)).toBe(0);
          expect(countRgb(levelPreviewBefore, 255, 0, 255)).toBe(0);

          // 1. Спрайт: сдвиг origin обоих кадров missile с 8 на 0 (слой assets).
          await page.waitForSelector("#editor-sprites form[data-edit-type='sprite-frame']", {
            state: "attached",
          });
          await page.evaluate(() => {
            for (const details of Array.from(document.querySelectorAll("#editor-sprites details"))) {
              (details as HTMLDetailsElement).open = true;
            }
          });
          for (const frameId of ["idle0", "idle1"]) {
            const form = page.locator(
              `#sprite-missile form[data-edit-type="sprite-frame"][data-frame-id="${frameId}"]`,
            );
            await form.locator('input[name="originX"]').fill("0");
            await form.locator('input[name="originY"]').fill("0");
            const edit = await submitStudioForm(page, editUrl, form);
            expect(edit.ok).toBe(true);
            expect(edit.layerKind).toBe("assets");
          }

          // 2. Палитра сцены: title[0][1] #ffffff → #00ff00 (слой data), PNG-предпросмотр меняется.
          const paletteForm = page.locator(
            '#editor-palettes form[data-edit-type="palette-color"][data-palette-id="title"][data-line="0"][data-index="1"]',
          );
          await setColorInput(paletteForm, "#00ff00");
          const paletteEdit = await submitStudioForm(page, editUrl, paletteForm);
          expect(paletteEdit).toMatchObject({
            ok: true,
            layerKind: "data",
            layerId: "layer:studio-palette",
          });
          const palettePreviewAfter = await fetchPng(palettePreviewUrl);
          expect(countRgb(palettePreviewAfter, 0, 255, 0)).toBeGreaterThan(0);

          // 3. Тайл уровня: палитра уровня (index 2 → #ff00ff) и пиксель тайла 0
          // (цвет 2) делают правку видимой в PNG-предпросмотре и опубликованной игре.
          const levelPaletteForm = page.locator(
            '#editor-levels form[data-edit-type="level-palette-color"][data-level-id="arena"][data-line="0"][data-index="2"]',
          );
          await setColorInput(levelPaletteForm, "#ff00ff");
          const levelPaletteEdit = await submitStudioForm(page, editUrl, levelPaletteForm);
          expect(levelPaletteEdit).toMatchObject({
            ok: true,
            layerKind: "data",
            layerId: "layer:studio-level",
          });

          const tilePixelForm = page.locator(
            '#editor-levels form[data-edit-type="level-tile-pixel"][data-level-id="arena"]',
          );
          await tilePixelForm.locator('input[name="tileIndex"]').fill("0");
          await tilePixelForm.locator('input[name="x"]').fill("0");
          await tilePixelForm.locator('input[name="y"]').fill("0");
          await tilePixelForm.locator('input[name="colorIndex"]').fill("2");
          const tilePixelEdit = await submitStudioForm(page, editUrl, tilePixelForm);
          expect(tilePixelEdit).toMatchObject({
            ok: true,
            layerKind: "data",
            layerId: "layer:studio-level",
          });
          const levelAfterTilePixel = await fetchPng(levelPreviewUrl);
          expect(countRgb(levelAfterTilePixel, 255, 0, 255)).toBeGreaterThan(100);

          // 4. Карта уровня: ячейка (1,1) слоя 0 word 0 → 1 меняет предпросмотр уровня.
          const cellForm = page.locator(
            '#editor-levels form[data-edit-type="level-cell"][data-level-id="arena"]',
          );
          await cellForm.locator('select[name="layerIndex"]').selectOption("0");
          await cellForm.locator('input[name="x"]').fill("1");
          await cellForm.locator('input[name="y"]').fill("1");
          await cellForm.locator('input[name="word"]').fill("1");
          const cellEdit = await submitStudioForm(page, editUrl, cellForm);
          expect(cellEdit).toMatchObject({
            ok: true,
            layerKind: "data",
            layerId: "layer:studio-level",
          });
          const levelAfterCell = await fetchPng(levelPreviewUrl);
          expect(countChangedPixels(levelAfterTilePixel, levelAfterCell)).toBeGreaterThan(0);

          // Снимок Studio показывает все правки в слоях assets + data без конфликтов.
          const stateResponse = await fetch(`${graphicsServer.url}/studio/${game}/api/state`);
          expect(stateResponse.status).toBe(200);
          const snapshot = (await stateResponse.json()) as Record<string, any>;
          expect(snapshot.revision).not.toBe(revisionBefore);
          const titlePalette = snapshot.tree.data.palettes.find(
            (entry: { id: string }) => entry.id === "title",
          );
          expect(titlePalette.lines[0][1]).toBe("#00ff00");
          const arenaLevel = snapshot.tree.data.levels.find(
            (entry: { id: string }) => entry.id === "arena",
          );
          expect(arenaLevel.paletteLines[0][2]).toBe("#ff00ff");
          expect(arenaLevel.layers[0].words[1 * 40 + 1]).toBe(1);
          const missile = snapshot.tree.data.sprites.find(
            (entry: { id: string }) => entry.id === "missile",
          );
          expect(
            missile.atlas.frames.map((frame: { originX: number; originY: number }) => [
              frame.originX,
              frame.originY,
            ]),
          ).toEqual([
            [0, 0],
            [0, 0],
          ]);
          expect(snapshot.conflicts.layers.map((layer: { kind: string }) => layer.kind)).toEqual(
            expect.arrayContaining(["assets", "data"]),
          );
          expect(
            snapshot.regressions.find((entry: { id: string }) => entry.id === "plan:layer-conflicts"),
          ).toMatchObject({ status: "pass" });
          expect(
            snapshot.regressions.find((entry: { id: string }) => entry.id === "pack:audit"),
          ).toMatchObject({ status: "pass" });

          // Публикация одной кнопкой (режим по умолчанию remake-project).
          const publishPromise = page.waitForResponse(
            (response) =>
              response.url() === `${graphicsServer.url}/studio/${game}/api/publish` &&
              response.request().method() === "POST",
            { timeout: 90000 },
          );
          expect(
            await page.locator('form[data-publish-form] select[name="mode"]').inputValue(),
          ).toBe("remake-project");
          await page
            .locator('form[data-publish-form] button[type="submit"]')
            .evaluate((button) => (button as HTMLButtonElement).click());
          const publishResponse = await publishPromise;
          expect(publishResponse.status()).toBe(200);
          const publishBody = (await publishResponse.json()) as Record<string, any>;
          expect(publishBody.ok).toBe(true);
          expect(publishBody.published).toBe(true);
          expect(publishBody.output.url).toBe(`/remake/${game}/`);
          expect(publishBody.output.legal).toMatchObject({
            publication: "remake-project",
            scope: "publishable",
          });
          expect(publishBody.manifest.budgets.withinBudget).toBe(true);
          expect(publishBody.manifest.budgets.violations).toEqual([]);
          expect(publishBody.manifest.warnings).toEqual([]);

          // Опубликованный пак содержит изменённую палитру сцены.
          const builtPack = JSON.parse(
            fs.readFileSync(
              path.join(graphicsWs.ws.root, "extracted", game, "remake", "pack.json"),
              "utf-8",
            ),
          ) as Record<string, any>;
          expect(
            builtPack.palettes.find((entry: { id: string }) => entry.id === "title").lines[0][1],
          ).toBe("#00ff00");

          // Изменённая игра играется: открываем опубликованную сборку в том же браузере.
          await page.goto(`${graphicsServer.url}/remake/${game}/`, { waitUntil: "load" });
          await waitForRemakeReady(page);
          const initial = await getRemakeDebugState(page);
          expect(initial.error).toBe("");
          expect(initial.phase).toBe("title");

          // Спрайт: после сдвига origin с 8 на 0 missile рисуется в (80,60), а не (72,52).
          const spritePixels = await page.evaluate(() => {
            const source = document.getElementById("screen") as HTMLCanvasElement;
            const copy = document.createElement("canvas");
            copy.width = source.width;
            copy.height = source.height;
            const context = copy.getContext("2d", { willReadFrequently: true })!;
            context.drawImage(source, 0, 0);
            const sample = (x: number, y: number) => Array.from(context.getImageData(x, y, 1, 1).data);
            return { oldTopLeft: sample(76, 56), newInner: sample(89, 69) };
          });
          const spriteColors = [
            [80, 220, 255, 255],
            [255, 150, 40, 255],
          ];
          expect(spriteColors).not.toContainEqual(spritePixels.oldTopLeft);
          expect(spriteColors).toContainEqual(spritePixels.newInner);

          // Титул → меню → уровень клавиатурой в generic GameRuntime.
          await page.keyboard.down("Enter");
          await page.waitForFunction(
            () => window.__remakeDebug.getSnapshot().phase === "menu",
            undefined,
            { timeout: 10000 },
          );
          await page.keyboard.up("Enter");
          await page.waitForFunction(
            (steps) => window.__remakeDebug.getFixedSteps() >= steps + 2,
            await page.evaluate(() => window.__remakeDebug.getFixedSteps()),
            { timeout: 10000 },
          );
          await page.keyboard.down("Enter");
          await page.waitForFunction(
            () => window.__remakeDebug.getSnapshot().phase === "level",
            undefined,
            { timeout: 10000 },
          );
          await page.keyboard.up("Enter");
          await page.waitForFunction(
            (steps) => window.__remakeDebug.getFixedSteps() >= steps + 4,
            await page.evaluate(() => window.__remakeDebug.getFixedSteps()),
            { timeout: 10000 },
          );

          // Тайл: на уровне виден цвет #ff00ff (пиксель (0,0) тайла 0 в ячейках фона).
          const magentaPixels = await page.evaluate(() => {
            const source = document.getElementById("screen") as HTMLCanvasElement;
            const copy = document.createElement("canvas");
            copy.width = source.width;
            copy.height = source.height;
            const context = copy.getContext("2d", { willReadFrequently: true })!;
            context.drawImage(source, 0, 0);
            const data = context.getImageData(0, 0, copy.width, copy.height).data;
            let count = 0;
            for (let offset = 0; offset < data.length; offset += 4) {
              if (
                data[offset] === 255 &&
                data[offset + 1] === 0 &&
                data[offset + 2] === 255 &&
                data[offset + 3] === 255
              ) {
                count++;
              }
            }
            return count;
          });
          expect(magentaPixels).toBeGreaterThan(100);

          const report = session.snapshotReport();
          expectCleanReport(report);
          expect(report.consoleWarnings).toEqual([]);
        } finally {
          await session.close();
        }
      }, 180000);
    });

    describe("правила и скрипты логики", () => {
      const scenarioId = "mission1-auto-victory";
      let logicWs: SyntheticWorkspace;
      let logicServer: Awaited<ReturnType<typeof startStudioServer>>;

      beforeAll(async () => {
        logicWs = await setupSyntheticWorkspace(game, {
          withNative: false,
          gameModel: buildSyntheticCampaignModel(game, {
            missionScripts: {
              alpha_mission1: [
                {
                  id: "opening",
                  trigger: { kind: "time", atMs: 0 },
                  actions: [
                    { kind: "setVariable", name: "stage", op: "set", value: 1 },
                    { kind: "message", text: "Welcome commander" },
                  ],
                },
              ],
            },
          }),
          openLogic: {
            scenarios: [
              validateOpenLogicScenario({
                id: scenarioId,
                frames: 2,
                rules: "auto",
                initialState: { phase: "level" },
                events: [],
                checkpoints: [
                  {
                    id: "victory",
                    frame: 1,
                    checkFrame: false,
                    expected: {
                      phase: "victory",
                      missionId: "alpha_mission1",
                      hud: {
                        objectives: [
                          { id: "primary", title: "Mission 1 goal", status: "complete" },
                        ],
                      },
                    },
                  },
                ],
              }),
            ],
          },
        });
        logicServer = await startStudioServer({
          workspaceRoot: logicWs.ws.root,
          extractedRoot: path.join(logicWs.ws.root, "extracted"),
          publishService: true,
        });
      }, 120000);

      afterAll(async () => {
        await logicServer?.close();
        logicWs?.ws.cleanup();
      });

      it("правит правило поражения и скрипт миссии без кода, видит регрессию и публикует игру с новым поведением", async () => {
        const session = await openBrowserPage(browser);
        try {
          const page = session.page;
          page.setDefaultTimeout(60000);
          await page.goto(`${logicServer.url}/studio/${game}/`, { waitUntil: "load" });
          await page.waitForSelector("[data-studio-root]");
          const revisionBefore = await page.evaluate(() =>
            document.querySelector("[data-studio-root]")?.getAttribute("data-current-revision"),
          );
          expect(revisionBefore).toBeTruthy();
          const editUrl = `${logicServer.url}/studio/${game}/api/edit`;

          const baselineRegression = await postJson(
            `${logicServer.url}/studio/${game}/api/logic-regression`,
            {},
          );
          expect(baselineRegression.status).toBe(200);
          expect(baselineRegression.body.report).toMatchObject({ ok: true, regressions: 0 });
          expect(baselineRegression.body.report.scenarios[0]).toMatchObject({
            id: scenarioId,
            status: "unchanged",
          });

          // 1. Правило поражения: timeElapsed 600000 → 2 мс (слой patches с unified diff).
          const ruleForm = page.locator(
            '#panel-logic form[data-edit-type="logic-condition-number"][data-mission-id="alpha_mission1"][data-outcome="defeat"][data-condition-kind="timeElapsed"]',
          );
          await ruleForm.locator('input[name="value"]').fill("2");
          const ruleEdit = await submitStudioForm(page, editUrl, ruleForm);
          expect(ruleEdit).toMatchObject({
            ok: true,
            layerKind: "patches",
            layerId: "layer:studio-logic-patch",
          });
          expect(ruleEdit.logicRegression).toMatchObject({ ok: false, regressions: 1 });
          expect(ruleEdit.logicRegression.scenarios[0]).toMatchObject({
            id: scenarioId,
            status: "regression",
            beforePassed: true,
            afterPassed: false,
          });
          expect(
            ruleEdit.logicRegression.scenarios[0].checkpoints[0].afterMismatches.length,
          ).toBeGreaterThan(0);

          // 2. Скрипт миссии: значение setVariable 1 → 7 и текст message → «Edited script line».
          const scriptValueForm = page.locator(
            '#panel-logic form[data-edit-type="logic-script-value"][data-mission-id="alpha_mission1"][data-script-id="opening"][data-action-index="0"][data-field="value"]',
          );
          await scriptValueForm.locator('input[name="value"]').fill("7");
          const scriptValueEdit = await submitStudioForm(page, editUrl, scriptValueForm);
          expect(scriptValueEdit).toMatchObject({
            ok: true,
            layerKind: "patches",
            layerId: "layer:studio-logic-patch",
          });
          expect(scriptValueEdit.logicRegression).toMatchObject({ ok: false });
          expect(scriptValueEdit.logicRegression.scenarios[0]).toMatchObject({
            id: scenarioId,
            afterPassed: false,
          });

          const scriptMessageForm = page.locator(
            '#panel-logic form[data-edit-type="logic-script-value"][data-mission-id="alpha_mission1"][data-script-id="opening"][data-action-index="1"][data-field="text"]',
          );
          await scriptMessageForm.locator('input[name="value"]').fill("Edited script line");
          const scriptMessageEdit = await submitStudioForm(page, editUrl, scriptMessageForm);
          expect(scriptMessageEdit).toMatchObject({
            ok: true,
            layerKind: "patches",
            layerId: "layer:studio-logic-patch",
          });
          expect(scriptMessageEdit.logicRegression).toMatchObject({ ok: false });

          const stateResponse = await fetch(`${logicServer.url}/studio/${game}/api/state`);
          expect(stateResponse.status).toBe(200);
          const snapshot = (await stateResponse.json()) as Record<string, any>;
          expect(snapshot.revision).not.toBe(revisionBefore);
          const mission = snapshot.logic.missions.find(
            (entry: { id: string }) => entry.id === "alpha_mission1",
          );
          expect(mission.defeatConditions).toContainEqual({ kind: "timeElapsed", value: 2 });
          expect(mission.scripts[0]).toMatchObject({
            id: "opening",
            triggerKind: "time",
            atMs: 0,
          });
          expect(mission.scripts[0].actions[0]).toMatchObject({ kind: "setVariable", value: 7 });
          expect(mission.scripts[0].actions[1]).toMatchObject({
            kind: "message",
            value: "Edited script line",
          });
          expect(snapshot.conflicts.layers.map((layer: { kind: string }) => layer.kind)).toEqual(
            expect.arrayContaining(["patches"]),
          );
          expect(
            snapshot.regressions.find((entry: { id: string }) => entry.id === "plan:layer-conflicts"),
          ).toMatchObject({ status: "pass" });
          expect(
            snapshot.regressions.find((entry: { id: string }) => entry.id === "pack:audit"),
          ).toMatchObject({ status: "pass" });

          // Публикация одной кнопкой (режим по умолчанию remake-project).
          const publishPromise = page.waitForResponse(
            (response) =>
              response.url() === `${logicServer.url}/studio/${game}/api/publish` &&
              response.request().method() === "POST",
            { timeout: 90000 },
          );
          expect(
            await page.locator('form[data-publish-form] select[name="mode"]').inputValue(),
          ).toBe("remake-project");
          await page
            .locator('form[data-publish-form] button[type="submit"]')
            .evaluate((button) => (button as HTMLButtonElement).click());
          const publishResponse = await publishPromise;
          expect(publishResponse.status()).toBe(200);
          const publishBody = (await publishResponse.json()) as Record<string, any>;
          expect(publishBody.ok).toBe(true);
          expect(publishBody.published).toBe(true);
          expect(publishBody.output.url).toBe(`/remake/${game}/`);
          expect(publishBody.output.legal).toMatchObject({
            publication: "remake-project",
            scope: "publishable",
          });
          expect(publishBody.manifest.budgets.withinBudget).toBe(true);
          expect(publishBody.manifest.budgets.violations).toEqual([]);
          expect(publishBody.manifest.warnings).toEqual([]);

          // Изменённая игра: правило поражения срабатывает на первом кадре уровня,
          // а скрипт успевает изменить переменную и сообщение.
          await page.goto(`${logicServer.url}/remake/${game}/`, { waitUntil: "load" });
          await waitForRemakeReady(page);
          const initial = await getRemakeDebugState(page);
          expect(initial.error).toBe("");
          expect(initial.phase).toBe("title");
          await confirmCampaignPhase(page, "menu");
          await confirmCampaignPhase(page, "select");
          await confirmCampaignPhase(page, "briefing");
          await confirmCampaignPhase(page, "defeat");
          const openState = (await page.evaluate(() =>
            window.__remakeDebug.getOpenLogicState(),
          )) as Record<string, any>;
          expect(openState).toMatchObject({
            phase: "defeat",
            missionId: "alpha_mission1",
            variables: { stage: 7 },
          });
          expect(openState.messages).toContain("Edited script line");
          const campaignState = (await page.evaluate(() =>
            window.__remakeDebug.getCampaignState(),
          )) as Record<string, any>;
          expect(campaignState).toMatchObject({
            phase: "defeat",
            missionId: "alpha_mission1",
            houseId: "alpha",
          });
          expect(campaignState.progress.houses.alpha).toMatchObject({
            completedMissions: [],
            unlockedMissionIndex: 0,
            finaleReached: false,
          });

          const report = session.snapshotReport();
          expectCleanReport(report);
          expect(report.consoleWarnings).toEqual([]);
        } finally {
          await session.close();
        }
      }, 180000);
    });
  });
});
