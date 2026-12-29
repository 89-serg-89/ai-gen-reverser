import { describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { PNG } from "pngjs";
import { makeTmpWorkspace, buildFixtureRom, DUNE_PATH, removeDirQuietly } from "./helpers/fixture-rom.js";
import {
  parseScreenFlowManifestJson,
  validateScreenFlowConfig,
  validateScreenFlowManifest,
} from "@ai-gen-reverser/contracts/screen-flow.js";
import {
  parseRemakePack,
  parseRemakePackJson,
  REMAKE_PACK_SCHEMA_VERSION,
  type RemakePack,
} from "@ai-gen-reverser/contracts/remake-pack.js";
import { extractScreenFlow } from "@ai-gen-reverser/extractor/core/screen-flow.js";
import { exportRemakePack } from "@ai-gen-reverser/builder/remake-export.js";
import { createGenericSlice } from "@ai-gen-reverser/studio/games/generic.js";
import { createGameDemoScript } from "@ai-gen-reverser/studio/games/index.js";
import {
  GameRuntime,
  replayInputAt,
  type GameSliceDefinition,
} from "@ai-gen-reverser/runtime/remake/game-runtime.js";
import { INPUT_A, INPUT_B, INPUT_LEFT, INPUT_RIGHT, INPUT_START } from "@ai-gen-reverser/runtime/remake/input.js";
import { compareVdpFrames } from "@ai-gen-reverser/extractor/oracle/vdp-golden.js";
import { isOracleAvailable, runOracle } from "@ai-gen-reverser/extractor/oracle/headless-oracle.js";
import { parseRemakeSaveState } from "@ai-gen-reverser/contracts/remake-save-state.js";

function solidPng(width = 320, height = 224, color: [number, number, number] = [16, 32, 48]): Buffer {
  const png = new PNG({ width, height });
  for (let offset = 0; offset < png.data.length; offset += 4) {
    png.data[offset] = color[0];
    png.data[offset + 1] = color[1];
    png.data[offset + 2] = color[2];
    png.data[offset + 3] = 255;
  }
  return PNG.sync.write(png);
}

function writeJson(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2), "utf-8");
}

function flowDefinition(overrides: Partial<GameSliceDefinition> = {}): GameSliceDefinition {
  return {
    game: "dune",
    title: "Flow Test",
    viewport: { width: 320, height: 224 },
    entities: {},
    initialEntities: [],
    rules: { victory: "surviveMs", defeat: ["timeout"], missionMs: 50 },
    titleSceneId: "title",
    menuSceneId: "menu",
    selectSceneId: "house-select",
    briefingSceneId: "briefing",
    hudSceneId: "hud",
    victorySceneId: "victory",
    defeatSceneId: "defeat",
    screenFlow: {
      start: "title",
      steps: [
        { phase: "title", sceneId: "title", accept: "menu" },
        { phase: "menu", sceneId: "menu", accept: "house-select", back: "title" },
        { phase: "select", sceneId: "house-select", accept: "briefing", back: "menu" },
        { phase: "briefing", sceneId: "briefing", accept: "hud", back: "house-select" },
        { phase: "hud", sceneId: "hud", back: "briefing" },
        { phase: "victory", sceneId: "victory", accept: "hud", back: "title" },
        { phase: "defeat", sceneId: "defeat", accept: "hud", back: "title" },
      ],
    },
    screenOptions: [
      { id: "atreides", label: "Atreides" },
      { id: "ordos", label: "Ordos" },
      { id: "harkonnen", label: "Harkonnen" },
    ],
    ...overrides,
  };
}

describe("этап 16.1: поток экранов (screen-flow)", () => {
  it("валидирует конфиг и манифест screen-flow, отклоняя дубли/выход за кадры", () => {
    const config = validateScreenFlowConfig({
      frames: 10,
      events: [{ frame: 2, buttons: ["start"] }],
      captures: [{ id: "menu", kind: "menu", frame: 5 }],
    });
    expect(config.region).toBe("ntsc");
    expect(() =>
      validateScreenFlowConfig({
        frames: 10,
        events: [
          { frame: 2, buttons: ["start"] },
          { frame: 2, buttons: ["a"] },
        ],
        captures: [{ id: "menu", kind: "menu", frame: 5 }],
      }),
    ).toThrow(/strictly increasing/);
    expect(() =>
      validateScreenFlowConfig({
        frames: 10,
        captures: [{ id: "menu", kind: "menu", frame: 10 }],
      }),
    ).toThrow(/capture frame must be/);
    expect(() =>
      validateScreenFlowConfig({
        frames: 10,
        captures: [
          { id: "same", kind: "menu", frame: 1 },
          { id: "same", kind: "select", frame: 2 },
        ],
      }),
    ).toThrow(/duplicate capture id/);
    expect(() =>
      validateScreenFlowConfig({
        frames: 10,
        captures: [{ id: "menu", kind: "menu", frame: 5, reference: { frame: 10 } }],
      }),
    ).toThrow(/reference frame must be/);
    expect(() =>
      validateScreenFlowManifest({
        schemaVersion: 1,
        format: "screen-flow",
        game: "dune",
        region: "ntsc",
        frames: 10,
        cyclesPerFrame: 128006,
        events: [],
        captures: [
          {
            id: "menu",
            kind: "menu",
            frame: 1,
            width: 320,
            height: 224,
            sha256: "a".repeat(64),
            asset: "graphics/screens/menu.png",
            options: [{ id: "start", label: "Start" }],
          },
        ],
        warnings: [],
      }),
    ).toThrow(/options are only allowed/);
    expect(() =>
      validateScreenFlowManifest({
        schemaVersion: 1,
        format: "screen-flow",
        game: "dune",
        region: "ntsc",
        frames: 10,
        cyclesPerFrame: 128006,
        events: [
          { frame: 1, buttons: ["start"] },
          { frame: 1, buttons: ["a"] },
        ],
        captures: [
          {
            id: "house-select",
            kind: "select",
            frame: 1,
            width: 320,
            height: 224,
            sha256: "a".repeat(64),
            asset: "graphics/screens/house-select.png",
            options: [
              { id: "same", label: "A" },
              { id: "same", label: "B" },
            ],
          },
        ],
        warnings: [],
      }),
    ).toThrow(/strictly increasing|duplicate option id/);
    expect(() =>
      validateScreenFlowManifest({
        schemaVersion: 1,
        format: "screen-flow",
        game: "dune",
        region: "ntsc",
        frames: 10,
        cyclesPerFrame: 128006,
        events: [],
        captures: [
          {
            id: "menu",
            kind: "menu",
            frame: 1,
            width: 320,
            height: 224,
            sha256: "a".repeat(64),
            asset: "graphics/screens/other.png",
          },
        ],
        warnings: [],
      }),
    ).toThrow(/asset path must match/);
  });

  it("захватывает кадры встроенным эмулятором детерминированно и пишет PNG+манифест", () => {
    const ws = makeTmpWorkspace();
    try {
      const rom = buildFixtureRom();
      // Бесконечный BRA.S на месте reset-кода: эмулятор доходит до frame-limit и рисует кадры.
      Buffer.from([0x60, 0xfe]).copy(rom, 0x200);
      const outputDir = path.join(ws.root, "screens-a");
      const config = {
        frames: 4,
        events: [{ frame: 1, buttons: ["start"] }],
        captures: [
          { id: "title", kind: "title", frame: 1 },
          { id: "menu", kind: "menu", frame: 3, reference: { frame: 3, minMatchRatio: 0.99 } },
        ],
      };
      const first = extractScreenFlow(rom, { game: "dune", config, outputDir });
      const second = extractScreenFlow(rom, { game: "dune", config, outputDir: path.join(ws.root, "screens-b") });
      expect(first.manifest.format).toBe("screen-flow");
      expect(first.manifest.captures.map((capture) => capture.id)).toEqual(["title", "menu"]);
      expect(first.manifest.captures[1]!.reference).toEqual({ frame: 3, minMatchRatio: 0.99 });
      expect(first.manifest.captures[0]!.width).toBeGreaterThan(0);
      expect(first.manifest.captures[0]!.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(fs.existsSync(path.join(outputDir, "title.png"))).toBe(true);
      expect(fs.existsSync(path.join(outputDir, "menu.png"))).toBe(true);
      expect(parseScreenFlowManifestJson(fs.readFileSync(first.manifestPath, "utf-8"))).toEqual(first.manifest);
      // Детерминизм: повторный запуск даёт те же хеши кадров.
      expect(second.manifest.captures.map((capture) => capture.sha256)).toEqual(
        first.manifest.captures.map((capture) => capture.sha256),
      );
    } finally {
      ws.cleanup();
    }
  });

  it("Builder переносит screens.json в реальные сцены пака с screenFlow и options", async () => {
    const ws = makeTmpWorkspace();
    try {
      const game = "dune";
      const gameRoot = path.join(ws.root, "extracted", game);
      fs.mkdirSync(path.join(gameRoot, "graphics", "screens"), { recursive: true });
      fs.writeFileSync(path.join(gameRoot, "graphics", "title_screen.png"), solidPng(320, 224, [1, 2, 3]));
      writeJson(path.join(gameRoot, "graphics", "palette.json"), {
        palettes: [{ colors: [{ hex: "#000000" }, { hex: "#ffffff" }] }],
      });
      writeJson(path.join(gameRoot, "manifest.json"), {
        schemaVersion: 1,
        game,
        ok: true,
        header: { name: "DUNE FLOW", domesticName: "DUNE FLOW" },
        graphics: {
          status: "ok",
          titleScreenPath: `extracted/${game}/graphics/title_screen.png`,
          palettePath: `extracted/${game}/graphics/palette.json`,
          viewport: { widthTiles: 40, heightTiles: 28 },
        },
        sound: { status: "ok", tracks: [] },
        logic: { status: "ok", functions: [] },
        assets: [],
        warnings: [],
      });
      const captures = [
        { id: "menu", kind: "menu", frame: 10, title: "Main menu", color: [20, 30, 40] },
        { id: "house-select", kind: "select", frame: 20, title: "Select", options: [{ id: "atreides", label: "Atreides" }, { id: "ordos", label: "Ordos" }], color: [30, 40, 50] },
        { id: "briefing", kind: "briefing", frame: 30, title: "Briefing", color: [40, 50, 60] },
        { id: "hud", kind: "hud", frame: 40, title: "HUD", color: [50, 60, 70] },
        { id: "victory", kind: "victory", frame: 50, title: "Victory", color: [60, 70, 80] },
        { id: "defeat", kind: "defeat", frame: 60, title: "Defeat", color: [70, 80, 90] },
      ] as const;
      const manifestCaptures = captures.map((capture) => {
        const png = solidPng(320, 224, [...capture.color] as [number, number, number]);
        fs.writeFileSync(path.join(gameRoot, "graphics", "screens", `${capture.id}.png`), png);
        return {
          id: capture.id,
          kind: capture.kind,
          frame: capture.frame,
          width: 320,
          height: 224,
          sha256: "b".repeat(64),
          asset: `graphics/screens/${capture.id}.png`,
          ...(capture.title ? { title: capture.title } : {}),
          ...("options" in capture ? { options: capture.options } : {}),
          reference: { frame: capture.frame, minMatchRatio: 0.99 },
        };
      });
      const screenManifest = {
        schemaVersion: 1,
        format: "screen-flow",
        game,
        region: "ntsc",
        frames: 61,
        cyclesPerFrame: 128006,
        events: [],
        captures: manifestCaptures,
        warnings: [],
      };
      writeJson(path.join(gameRoot, "graphics", "screens", "screens.json"), screenManifest);

      const exported = await exportRemakePack({ workspaceRoot: ws.root, game });
      const pack = exported.pack;
      expect(pack.scenes.map((scene) => `${scene.kind}:${scene.id}`)).toEqual([
        "title:title",
        "menu:menu",
        "select:house-select",
        "briefing:briefing",
        "hud:hud",
        "victory:victory",
        "defeat:defeat",
      ]);
      expect(pack.screenFlow).toBeDefined();
      expect(pack.screenFlow!.steps.map((step) => [step.phase, step.accept, step.back])).toEqual([
        ["title", "menu", undefined],
        ["menu", "house-select", "title"],
        ["select", "briefing", "menu"],
        ["briefing", "hud", "house-select"],
        ["hud", undefined, "briefing"],
        ["victory", "hud", "title"],
        ["defeat", "hud", "title"],
      ]);
      const selectScene = pack.scenes.find((scene) => scene.kind === "select")!;
      expect(selectScene.options?.map((option) => option.id)).toEqual(["atreides", "ordos"]);
      expect(selectScene.capture?.reference).toEqual({ frame: 20, minMatchRatio: 0.99 });
      expect(pack.assets.some((asset) => asset.kind === "screen")).toBe(true);

      const slice = createGenericSlice({ pack });
      expect(slice.selectSceneId).toBe("house-select");
      expect(slice.briefingSceneId).toBe("briefing");
      expect(slice.hudSceneId).toBe("hud");
      expect(slice.victorySceneId).toBe("victory");
      expect(slice.defeatSceneId).toBe("defeat");
      expect(slice.screenOptions).toEqual([
        { id: "atreides", label: "Atreides" },
        { id: "ordos", label: "Ordos" },
      ]);
      // demo-скрипт добавляет нажатия для select+briefing, чтобы дойти до уровня.
      const demo = createGameDemoScript(game, pack);
      const runtime = new GameRuntime(slice);
      runtime.boot();
      for (let frame = 0; frame < 80; frame++) {
        runtime.step(1 / 60, replayInputAt(demo, frame));
      }
      expect(runtime.phase).toBe("level");

      // Негативная ветка: чужой game в screens.json → warning и без сцен/flow.
      writeJson(path.join(gameRoot, "graphics", "screens", "screens.json"), {
        ...screenManifest,
        game: "other-game",
      });
      const mismatched = await exportRemakePack({ workspaceRoot: ws.root, game });
      expect(mismatched.warnings.some((warning) => warning.includes("does not match 'dune'"))).toBe(true);
      expect(mismatched.pack.screenFlow).toBeUndefined();
      expect(mismatched.pack.scenes.some((scene) => scene.kind === "select")).toBe(false);
      // Битый JSON screens.json → warning и деградация без падения экспорта.
      fs.writeFileSync(path.join(gameRoot, "graphics", "screens", "screens.json"), "{not json", "utf-8");
      const broken = await exportRemakePack({ workspaceRoot: ws.root, game });
      expect(broken.warnings.some((warning) => warning.includes("invalid screen-flow manifest"))).toBe(true);
      expect(broken.pack.screenFlow).toBeUndefined();
    } finally {
      ws.cleanup();
    }
  });

  it("Runtime проходит title → menu → select → briefing → level → victory/defeat и сохраняет выбор", () => {
    const runtime = new GameRuntime(flowDefinition());
    expect(runtime.boot().some((event) => event.type === "phase" && event.phase === "title")).toBe(true);
    runtime.step(1 / 60, INPUT_START);
    expect(runtime.phase).toBe("menu");
    runtime.step(1 / 60, 0);
    runtime.step(1 / 60, INPUT_START);
    expect(runtime.phase).toBe("select");
    expect(runtime.selectedOptionId).toBe("atreides");
    runtime.step(1 / 60, INPUT_RIGHT);
    expect(runtime.selectedOptionId).toBe("ordos");
    expect(runtime.hud().lines).toContain("▶ Ordos");
    runtime.step(1 / 60, INPUT_LEFT);
    runtime.step(1 / 60, 0);
    runtime.step(1 / 60, INPUT_LEFT);
    expect(runtime.selectedOptionId).toBe("harkonnen");
    // Сохранение/загрузка выбора.
    const state = parseRemakeSaveState(runtime.saveState());
    expect(state.phase).toBe("select");
    expect(state.selectedOptionIndex).toBe(2);
    const restored = new GameRuntime(flowDefinition());
    restored.loadState(state);
    expect(restored.selectedOptionId).toBe("harkonnen");
    // Подтверждение выбора → брифинг → HUD/level.
    runtime.step(1 / 60, 0);
    runtime.step(1 / 60, INPUT_A);
    expect(runtime.phase).toBe("briefing");
    runtime.step(1 / 60, 0);
    runtime.step(1 / 60, INPUT_START);
    expect(runtime.phase).toBe("level");
    // Победа по таймеру выживания (missionMs=50) и переход на сцену victory.
    for (let index = 0; index < 5; index++) runtime.step(1 / 60, 0);
    expect(runtime.phase).toBe("victory");
    runtime.step(1 / 60, 0);
    runtime.step(1 / 60, INPUT_START); // accept → повтор миссии (hud)
    expect(runtime.phase).toBe("level");
    // B с уровня не предусмотрен flow; B на victory ведёт на title.
    for (let index = 0; index < 5; index++) runtime.step(1 / 60, 0);
    expect(runtime.phase).toBe("victory");
    runtime.step(1 / 60, 0);
    runtime.step(1 / 60, INPUT_B);
    expect(runtime.phase).toBe("title");
    // B-переходы потока: title → menu → select → (B) menu → select → briefing → (B) select.
    runtime.step(1 / 60, 0);
    runtime.step(1 / 60, INPUT_START);
    expect(runtime.phase).toBe("menu");
    runtime.step(1 / 60, 0);
    runtime.step(1 / 60, INPUT_START);
    expect(runtime.phase).toBe("select");
    runtime.step(1 / 60, 0);
    runtime.step(1 / 60, INPUT_B);
    expect(runtime.phase).toBe("menu");
    runtime.step(1 / 60, 0);
    runtime.step(1 / 60, INPUT_START);
    runtime.step(1 / 60, 0);
    runtime.step(1 / 60, INPUT_START);
    expect(runtime.phase).toBe("briefing");
    runtime.step(1 / 60, 0);
    runtime.step(1 / 60, INPUT_B);
    expect(runtime.phase).toBe("select");
    // Поражение по timeout: gameOver → (B) title по screenFlow.
    const defeatRuntime = new GameRuntime(
      flowDefinition({
        rules: {
          victory: "reachGoal",
          defeat: ["timeout"],
          missionMs: 50,
          goal: { x: 300, y: 200, width: 8, height: 8 },
        },
      }),
    );
    defeatRuntime.boot();
    defeatRuntime.step(1 / 60, INPUT_START);
    defeatRuntime.step(1 / 60, 0);
    defeatRuntime.step(1 / 60, INPUT_START);
    defeatRuntime.step(1 / 60, 0);
    defeatRuntime.step(1 / 60, INPUT_A);
    defeatRuntime.step(1 / 60, 0);
    defeatRuntime.step(1 / 60, INPUT_START);
    expect(defeatRuntime.phase).toBe("level");
    for (let index = 0; index < 5; index++) defeatRuntime.step(1 / 60, 0);
    expect(defeatRuntime.phase).toBe("gameOver");
    defeatRuntime.step(1 / 60, 0);
    defeatRuntime.step(1 / 60, INPUT_B);
    expect(defeatRuntime.phase).toBe("title");
  });

  it("поток экранов валидирует сцены и переходы в Remake Pack", () => {
    const base = {
      schemaVersion: REMAKE_PACK_SCHEMA_VERSION,
      game: "dune",
      assets: [
        { path: "assets/graphics/title.png", kind: "title-screen", mediaType: "image/png" },
        { path: "assets/graphics/menu.png", kind: "screen", mediaType: "image/png" },
      ],
      scenes: [
        { id: "title", kind: "title", background: { type: "image", asset: "assets/graphics/title.png", width: 320, height: 224 } },
        { id: "menu", kind: "menu", background: { type: "image", asset: "assets/graphics/menu.png", width: 320, height: 224 } },
      ],
    };
    const valid = parseRemakePackJson(
      JSON.stringify({
        ...base,
        screenFlow: {
          start: "title",
          steps: [
            { phase: "title", sceneId: "title", accept: "menu" },
            { phase: "menu", sceneId: "menu", back: "title" },
          ],
        },
      }),
    );
    expect(valid.screenFlow?.steps).toHaveLength(2);
    expect(() =>
      parseRemakePackJson(
        JSON.stringify({
          ...base,
          screenFlow: { start: "menu", steps: [{ phase: "title", sceneId: "title" }] },
        }),
      ),
    ).toThrow(/screenFlow/);
    expect(() =>
      parseRemakePackJson(
        JSON.stringify({
          ...base,
          screenFlow: {
            start: "title",
            steps: [{ phase: "title", sceneId: "title", accept: "menu" }],
          },
        }),
      ),
    ).toThrow(/accept/);
    expect(() =>
      parseRemakePackJson(
        JSON.stringify({
          ...base,
          scenes: [
            ...base.scenes,
            {
              id: "menu2",
              kind: "select",
              options: [{ id: "a", label: "A" }],
              background: { type: "image", asset: "assets/graphics/menu.png", width: 320, height: 224 },
            },
          ],
          screenFlow: {
            start: "title",
            steps: [{ phase: "title", sceneId: "title" }],
          },
        }),
      ),
    ).not.toThrow();
    expect(() =>
      parseRemakePack({
        ...base,
        scenes: [
          {
            id: "bad",
            kind: "briefing",
            options: [{ id: "a", label: "A" }],
            background: { type: "image", asset: "assets/graphics/menu.png", width: 320, height: 224 },
          },
        ],
      }),
    ).toThrow(/options are only allowed/);
  });
});

const duneConfig = (() => {
  try {
    const config = JSON.parse(
      fs.readFileSync(path.resolve(process.cwd(), "workspace/games-configs/dune.json"), "utf-8"),
    ) as { remake?: { screens?: unknown } };
    return config.remake?.screens;
  } catch {
    return undefined;
  }
})();

// Тяжёлый локальный прогон (встроенный эмулятор 6000 кадров + оракул 6000 кадров, ~40 с):
// включается явно, чтобы не создавать CPU-нагрузку в общем `npm test` (TD-64).
const runDuneScreenFlow = process.env.RUN_DUNE_SCREEN_FLOW === "1";

describe.skipIf(
  !runDuneScreenFlow || !fs.existsSync(DUNE_PATH) || !isOracleAvailable() || duneConfig === undefined,
)(
  "этап 16.1: Dune screen-flow (локально, RUN_DUNE_SCREEN_FLOW=1, ROM+оракул)",
  () => {
    it(
      "реальные сцены Dune совпадают с эталоном по кадрам (3-битные RGB/alpha)",
      async () => {
        const ws = makeTmpWorkspace();
        try {
          const rom = fs.readFileSync(DUNE_PATH);
          const outputDir = path.join(ws.root, "dune-screens");
          const extracted = extractScreenFlow(rom, { game: "dune", config: duneConfig, outputDir });
          expect(extracted.manifest.captures.map((capture) => capture.kind)).toEqual([
            "menu",
            "select",
            "briefing",
            "hud",
            "victory",
            "defeat",
          ]);
          const oracleFrames = extracted.manifest.captures
            .map((capture) => capture.reference?.frame)
            .filter((frame): frame is number => frame !== undefined);
          const oracle = await runOracle({
            rom,
            frames: 6000,
            input: {
              schemaVersion: 1,
              events: ((duneConfig as { events?: Array<{ frame: number; buttons: string[] }> }).events ?? []).map(
                (event) => ({
                  frame: event.frame,
                  buttons: event.buttons.map((button) => (button === "c" ? "a" : button)),
                }),
              ),
            },
            capturePngFrames: oracleFrames,
            snapshotFrames: [],
            includeFrameDigests: false,
          });
          const oracleByFrame = new Map(
            oracle.captures.map((capture) => [capture.frame, PNG.sync.read(Buffer.from(capture.pngBase64, "base64"))]),
          );
          for (const capture of extracted.manifest.captures) {
            const reference = capture.reference;
            if (!reference) continue;
            const oraclePng = oracleByFrame.get(reference.frame);
            expect(oraclePng, `oracle frame ${reference.frame}`).toBeDefined();
            const extractedPng = PNG.sync.read(
              fs.readFileSync(path.join(outputDir, `${capture.id}.png`)),
            );
            const comparison = compareVdpFrames(
              { width: oraclePng!.width, height: oraclePng!.height, rgba: oraclePng!.data },
              { width: extractedPng.width, height: extractedPng.height, rgba: extractedPng.data },
              { minMatchRatio: reference.minMatchRatio },
            );
            expect(
              comparison.passed,
              `${capture.id}: matchRatio=${comparison.matchRatio} < ${reference.minMatchRatio}`,
            ).toBe(true);
          }
        } finally {
          removeDirQuietly(ws.root);
        }
      },
      120_000,
    );
  },
);
