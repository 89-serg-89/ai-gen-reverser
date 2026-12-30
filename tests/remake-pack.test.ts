import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import {
  REMAKE_PACK_SCHEMA_VERSION,
  RemakePackValidationError,
  isSafeRemakeAssetPath,
  parseRemakePack,
  parseRemakePackJson,
  validateRemakePack,
} from "@ai-gen-reverser/contracts/remake-pack.js";
import { exportRemakePack } from "@ai-gen-reverser/builder/remake-export.js";
import {
  createMapAssetStore,
  findMissingPackAssets,
  loadRemakePack,
  resolveScene,
} from "@ai-gen-reverser/runtime/remake/pack-loader.js";
import { FixedStepLoop } from "@ai-gen-reverser/runtime/remake/game-loop.js";
import {
  INPUT_A,
  INPUT_DOWN,
  INPUT_LEFT,
  INPUT_RIGHT,
  INPUT_START,
  INPUT_UP,
  InputState,
  attachKeyboardInput,
  gamepadMask,
  keyboardCodeToButton,
} from "@ai-gen-reverser/runtime/remake/input.js";
import { computeIntegerScale, drawScene, type RemakeDrawContext } from "@ai-gen-reverser/runtime/remake/renderer.js";
import { makeTmpWorkspace } from "./helpers/fixture-rom.js";

function minimalPack(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: REMAKE_PACK_SCHEMA_VERSION,
    game: "dune",
    ...overrides,
  };
}

function fullPack(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return minimalPack({
    palettes: [{ id: "title", lines: [["#000000", "#FFFFFF"]] }],
    assets: [
      { path: "assets/graphics/title.png", kind: "title-screen", mediaType: "image/png" },
      { path: "assets/sounds/main.mid", kind: "midi", mediaType: "audio/midi" },
    ],
    scenes: [
      {
        id: "title",
        kind: "title",
        background: { type: "image", asset: "assets/graphics/title.png", width: 320, height: 224 },
        paletteId: "title",
        music: "mainTheme",
      },
    ],
    audio: {
      tracks: [
        { id: "mainTheme", asset: "assets/sounds/main.mid", format: "midi", durationSeconds: 12 },
      ],
    },
    ...overrides,
  });
}

function tinyPngHeader(width: number, height: number): Buffer {
  const buffer = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buffer, 0);
  buffer.writeUInt32BE(13, 8);
  buffer.write("IHDR", 12, 4, "ascii");
  buffer.writeUInt32BE(width, 16);
  buffer.writeUInt32BE(height, 20);
  return buffer;
}

function writeJson(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2), "utf-8");
}

function prepareExtractedGame(workspaceRoot: string, game = "dune", options: { withTitle?: boolean } = {}): void {
  const gameRoot = path.join(workspaceRoot, "extracted", game);
  fs.mkdirSync(path.join(gameRoot, "graphics"), { recursive: true });
  fs.mkdirSync(path.join(gameRoot, "sounds"), { recursive: true });
  fs.mkdirSync(path.join(gameRoot, "logic"), { recursive: true });

  writeJson(path.join(gameRoot, "graphics", "palette.json"), {
    colorCount: 32,
    palettes: [
      {
        index: 0,
        colors: [
          { index: 0, cram: "0x0000", rgb: [0, 0, 0], hex: "#000000" },
          { index: 1, cram: "0x0EEE", rgb: [255, 255, 255], hex: "#FFFFFF" },
        ],
      },
      {
        index: 1,
        colors: [{ index: 0, cram: "0x00E0", rgb: [255, 0, 0], hex: "#FF0000" }],
      },
    ],
  });
  if (options.withTitle !== false) {
    fs.writeFileSync(path.join(gameRoot, "graphics", "title_screen.png"), tinyPngHeader(320, 224));
  }
  fs.writeFileSync(path.join(gameRoot, "sounds", "main_theme.mid"), Buffer.from("MThd-test-midi"));
  fs.writeFileSync(path.join(gameRoot, "logic", "read_joystick_input.ts"), "export function readJoystickInput() {}\n");

  writeJson(path.join(workspaceRoot, "games-configs", `${game}.json`), {
    id: game,
    name: "Dune: The Battle for Arrakis",
    romFile: "dune/game.gen",
    soundDriver: "GEMS",
    knownCompression: ["dune-lzss"],
    remake: { title: "Dune Remake Test", titleMusic: "mainTheme" },
  });

  writeJson(path.join(gameRoot, "manifest.json"), {
    schemaVersion: 1,
    game,
    romPath: "roms/dune/game.gen",
    ok: true,
    header: { name: "DUNE TEST", domesticName: "DUNE TEST" },
    graphics: {
      status: "ok",
      titleScreenPath: `extracted/${game}/graphics/title_screen.png`,
      palettePath: `extracted/${game}/graphics/palette.json`,
      viewport: { widthTiles: 40, heightTiles: 28 },
    },
    sound: {
      status: "ok",
      tracks: [
        {
          key: "mainTheme",
          title: "Dune Main Theme",
          midiPath: `extracted/${game}/sounds/main_theme.mid`,
          durationSeconds: 75.43,
        },
      ],
    },
    logic: {
      status: "ok",
      source: "config",
      functions: [
        {
          key: "readJoystickInput",
          name: "readJoystickInput",
          address: "0x000EC0",
          endAddress: "0x000F44",
          instructionCount: 39,
          filePath: `extracted/${game}/logic/read_joystick_input.ts`,
          warnings: [],
          signatures: ["controller-read"],
          description: "Reads controllers",
        },
      ],
      callGraph: {
        nodes: [
          {
            key: "readJoystickInput",
            name: "readJoystickInput",
            address: "0x000EC0",
            endAddress: "0x000F44",
            calls: [],
            callers: [],
          },
        ],
        edges: [],
        unresolvedTargets: [],
        cycles: [],
      },
    },
    assets: [],
    warnings: ["manifest warning"],
  });
}

describe("remake-pack: zod-схема Remake Pack (Этап 7.1)", () => {
  it("принимает минимальный пак и заполняет default-поля", () => {
    const result = validateRemakePack(minimalPack());
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.pack.schemaVersion).toBe(1);
    expect(result.pack.viewport).toEqual({ width: 320, height: 224 });
    expect(result.pack.palettes).toEqual([]);
    expect(result.pack.scenes).toEqual([]);
    expect(result.pack.audio).toEqual({ tracks: [], sfx: [], patches: [] });
    expect(result.pack.logic.functions).toEqual([]);
    expect(result.pack.assets).toEqual([]);
    expect(result.pack.warnings).toEqual([]);
  });

  it("принимает полный валидный пак с перекрёстными ссылками", () => {
    const pack = parseRemakePack(fullPack({ viewport: { width: 400, height: 300 } }));
    expect(pack.title).toBeUndefined();
    expect(pack.scenes).toHaveLength(1);
    expect(pack.scenes[0].background!.asset).toBe("assets/graphics/title.png");
    expect(pack.scenes[0].music).toBe("mainTheme");
    expect(pack.palettes[0].lines[0]).toEqual(["#000000", "#FFFFFF"]);
    expect(pack.audio.tracks[0].durationSeconds).toBe(12);
  });

  it("отклоняет неверную версию, невалидные цвета и viewport", () => {
    expect(validateRemakePack(minimalPack({ schemaVersion: 2 })).success).toBe(false);
    expect(validateRemakePack(minimalPack({ schemaVersion: 1, game: "../dune" })).success).toBe(false);
    expect(
      validateRemakePack(minimalPack({ palettes: [{ id: "p", lines: [["red"]] }] })).success,
    ).toBe(false);
    expect(validateRemakePack(minimalPack({ viewport: { width: 4, height: 224 } })).success).toBe(false);
    expect(validateRemakePack(minimalPack({ viewport: { width: 320.5, height: 224 } })).success).toBe(false);
  });

  it("отклоняет небезопасные пути ассетов и абсолютные пути", () => {
    const unsafePaths = [
      "../rom.gen",
      "assets/../../rom.gen",
      "/etc/passwd",
      "C:/rom.gen",
      "http://example.com/a.png",
      "assets\\title.png",
      "assets//title.png",
      "assets/./title.png",
      "assets/title.png\0",
      "assets/a:b.png",
      "assets/CON",
      "assets/nul.png",
      "assets/COM1.txt",
      "assets/trailing.",
      "assets/trailing ",
    ];
    for (const unsafe of unsafePaths) {
      expect(isSafeRemakeAssetPath(unsafe), unsafe).toBe(false);
      const result = validateRemakePack(
        fullPack({
          assets: [{ path: unsafe, kind: "title-screen", mediaType: "image/png" }],
        }),
      );
      expect(result.success, unsafe).toBe(false);
    }
    expect(isSafeRemakeAssetPath("assets/graphics/title_screen.png")).toBe(true);
    expect(isSafeRemakeAssetPath("assets/console.png")).toBe(true);
  });

  it("проверяет перекрёстные ссылки: asset/palette/track и уникальность id", () => {
    const missingAsset = validateRemakePack(
      fullPack({
        scenes: [
          {
            id: "title",
            kind: "title",
            background: { type: "image", asset: "assets/graphics/missing.png", width: 320, height: 224 },
          },
        ],
      }),
    );
    expect(missingAsset.success).toBe(false);
    if (!missingAsset.success) {
      expect(missingAsset.errors.join("\n")).toMatch(/not declared in assets/);
    }

    const missingPalette = validateRemakePack(fullPack({ scenes: [{ ...(fullPack().scenes as any[])[0], paletteId: "nope" }] }));
    expect(missingPalette.success).toBe(false);

    const missingTrack = validateRemakePack(
      fullPack({ scenes: [{ ...(fullPack().scenes as any[])[0], music: "unknown" }] }),
    );
    expect(missingTrack.success).toBe(false);

    const duplicateScene = validateRemakePack(
      fullPack({
        scenes: [
          {
            id: "title",
            kind: "title",
            background: { type: "image", asset: "assets/graphics/title.png", width: 320, height: 224 },
          },
          {
            id: "title",
            kind: "menu",
            background: { type: "image", asset: "assets/graphics/title.png", width: 320, height: 224 },
          },
        ],
      }),
    );
    expect(duplicateScene.success).toBe(false);

    const duplicateAssets = validateRemakePack(fullPack({ assets: [...(fullPack().assets as any[]), ...(fullPack().assets as any[])] }));
    expect(duplicateAssets.success).toBe(false);
  });

  it("parseRemakePackJson сообщает о синтаксических и схемных ошибках", () => {
    expect(() => parseRemakePackJson("{not json")).toThrow(RemakePackValidationError);
    expect(() => parseRemakePackJson(JSON.stringify({ schemaVersion: 99 }))).toThrow(/Invalid remake pack/);
    const pack = parseRemakePackJson(JSON.stringify(minimalPack({ title: "Dune" })));
    expect(pack.title).toBe("Dune");
  });
});

describe("remake runtime: загрузчик пака и сцены", () => {
  it("хранилище ассетов и проверка полноты", () => {
    const pack = parseRemakePack(fullPack());
    const complete = createMapAssetStore({
      "assets/graphics/title.png": "data:image/png;base64,AA==",
      "assets/sounds/main.mid": "data:audio/midi;base64,AA==",
    });
    expect(findMissingPackAssets(pack, complete)).toEqual([]);
    expect(loadRemakePack(fullPack(), { expectedGame: "dune", assetStore: complete }).game).toBe("dune");
    expect(loadRemakePack(JSON.stringify(fullPack()), { assetStore: complete }).scenes).toHaveLength(1);

    const partial = createMapAssetStore({ "assets/graphics/title.png": "data:image/png;base64,AA==" });
    expect(findMissingPackAssets(pack, partial)).toEqual(["assets/sounds/main.mid"]);
    expect(() => loadRemakePack(fullPack(), { assetStore: partial })).toThrow(/missing assets/);
  });

  it("проверяет expectedGame и выбирает сцену", () => {
    const pack = parseRemakePack(
      fullPack({
        scenes: [
          {
            id: "level1",
            kind: "level",
            background: { type: "image", asset: "assets/graphics/title.png", width: 320, height: 224 },
          },
          {
            id: "title",
            kind: "title",
            background: { type: "image", asset: "assets/graphics/title.png", width: 320, height: 224 },
          },
        ],
      }),
    );
    expect(() => loadRemakePack(fullPack(), { expectedGame: "sonic" })).toThrow(/does not match expected/);
    expect(resolveScene(pack).id).toBe("title");
    expect(resolveScene(pack, "level1").id).toBe("level1");
    expect(() => resolveScene(pack, "nope")).toThrow(/Scene 'nope' not found/);
    const empty = parseRemakePack(minimalPack());
    expect(() => resolveScene(empty)).toThrow(/has no scenes/);
  });
});

describe("remake runtime: фиксированный шаг, ввод и рендер", () => {
  it("FixedStepLoop детерминированно выполняет фиксированные шаги и ограничивает кадр", () => {
    const loop = new FixedStepLoop();
    const updates: number[] = [];
    expect(loop.advance(0, () => updates.push(1))).toBe(0);
    expect(loop.advance(-1, () => updates.push(1))).toBe(0);
    expect(loop.advance(Number.NaN, () => updates.push(1))).toBe(0);
    expect(loop.advance(1 / 60, (dt) => updates.push(dt))).toBe(1);
    expect(updates).toHaveLength(1);
    expect(updates[0]).toBeCloseTo(1 / 60, 12);
    expect(loop.stepCount).toBe(1);
    expect(loop.time).toBeCloseTo(1 / 60, 12);

    // Слишком длинный кадр обрезается maxFrameSeconds (0.25 = 15 шагов).
    const clamped: number[] = [];
    expect(loop.advance(10, (dt) => clamped.push(dt))).toBe(15);
    expect(clamped).toHaveLength(15);
    expect(loop.stepCount).toBe(16);

    // Одинаковая последовательность delta даёт одинаковое состояние.
    const run = () => {
      const l = new FixedStepLoop();
      let count = 0;
      for (const delta of [0.016, 0.033, 0.01, 0.1, 0.004]) l.advance(delta, () => count++);
      return { count, time: l.time, remainder: l.remainder, steps: l.stepCount };
    };
    expect(run()).toEqual(run());
    loop.reset();
    expect(loop.stepCount).toBe(0);
    expect(loop.time).toBe(0);
  });

  it("FixedStepLoop валидирует параметры", () => {
    expect(() => new FixedStepLoop({ stepSeconds: 0 })).toThrow();
    expect(() => new FixedStepLoop({ stepSeconds: 1 / 60, maxFrameSeconds: 0.001 })).toThrow();
  });

  it("FixedStepLoop держит 60 Гц точной копии на 144-Гц мониторе и ограничивает догон", () => {
    // Как в main.ts: шаг 1/60, не больше 3 кадров догона за тик RAF.
    const loop = new FixedStepLoop({ stepSeconds: 1 / 60, maxFrameSeconds: (1 / 60) * 3 });
    let steps = 0;
    // 10 секунд на 144-Гц мониторе: 1440 тиков RAF, но 600 эмуляционных кадров.
    for (let tick = 0; tick < 1440; tick++) loop.advance(1 / 144, () => steps++);
    expect(steps).toBeGreaterThanOrEqual(599);
    expect(steps).toBeLessThanOrEqual(601);
    expect(steps).toBeLessThan(1440);

    // PAL: 50 Гц при 100-Гц тиках — 50 кадров за секунду.
    const pal = new FixedStepLoop({ stepSeconds: 1 / 50, maxFrameSeconds: (1 / 50) * 3 });
    let palSteps = 0;
    for (let tick = 0; tick < 100; tick++) pal.advance(0.01, () => palSteps++);
    expect(palSteps).toBeGreaterThanOrEqual(49);
    expect(palSteps).toBeLessThanOrEqual(51);

    // После долгой паузы (скрытая вкладка) догон ограничен тремя кадрами.
    let catchUp = 0;
    expect(loop.advance(10, () => catchUp++)).toBe(3);
  });

  it("InputState и маппинг клавиатуры/геймпада", () => {
    expect(keyboardCodeToButton("ArrowUp")).toBe("up");
    expect(keyboardCodeToButton("KeyW")).toBe("up");
    expect(keyboardCodeToButton("KeyZ")).toBe("a");
    expect(keyboardCodeToButton("KeyX")).toBe("b");
    expect(keyboardCodeToButton("KeyC")).toBe("c");
    expect(keyboardCodeToButton("Enter")).toBe("start");
    expect(keyboardCodeToButton("KeyQ")).toBeNull();

    const state = new InputState();
    state.set("left", true);
    state.set("a", true);
    expect(state.mask).toBe(INPUT_LEFT | INPUT_A);
    expect(state.isDown("a")).toBe(true);
    expect(state.pressedButtons()).toEqual(["left", "a"]);
    state.set("a", false);
    expect(state.mask).toBe(INPUT_LEFT);
    state.setMask(INPUT_UP | INPUT_RIGHT | INPUT_START);
    expect(state.pressedButtons()).toEqual(["up", "right", "start"]);
    state.clear();
    expect(state.mask).toBe(0);

    const pressed = new Set([0, 9, 12, 15]);
    const buttons = Array.from({ length: 16 }, (_, index) => ({ pressed: pressed.has(index) }));
    expect(gamepadMask({ buttons, axes: [0, 0] })).toBe(INPUT_A | INPUT_START | INPUT_UP | INPUT_RIGHT);
    expect(gamepadMask({ buttons: [], axes: [-1, 1] })).toBe(INPUT_LEFT | INPUT_DOWN);
    expect(gamepadMask(null)).toBe(0);
    expect(gamepadMask({ buttons: [], axes: [0, 0], connected: false })).toBe(0);
  });

  it("attachKeyboardInput подписывается и отписывается от событий", () => {
    const listeners = new Map<string, Array<(event: unknown) => void>>();
    const target = {
      addEventListener: (type: string, listener: (event: unknown) => void) => {
        listeners.set(type, [...(listeners.get(type) ?? []), listener]);
      },
      removeEventListener: (type: string, listener: (event: unknown) => void) => {
        listeners.set(type, (listeners.get(type) ?? []).filter((entry) => entry !== listener));
      },
    };
    const state = new InputState();
    const detach = attachKeyboardInput(target, state);
    const fire = (type: string, code: string) => {
      for (const listener of listeners.get(type) ?? []) listener({ code, preventDefault: () => undefined });
    };
    fire("keydown", "ArrowDown");
    fire("keydown", "KeyZ");
    expect(state.mask).toBe(INPUT_DOWN | INPUT_A);
    fire("keyup", "ArrowDown");
    expect(state.mask).toBe(INPUT_A);
    fire("keydown", "KeyQ");
    expect(state.mask).toBe(INPUT_A);
    detach();
    fire("keydown", "KeyX");
    expect(state.mask).toBe(INPUT_A);
  });

  it("computeIntegerScale и drawScene рисуют статическую сцену из пака", () => {
    expect(computeIntegerScale(320, 224, 1000, 800)).toEqual({ scale: 3, width: 960, height: 672 });
    expect(computeIntegerScale(320, 224, 100, 100)).toEqual({ scale: 1, width: 320, height: 224 });
    expect(computeIntegerScale(320, 224, 640, 448)).toEqual({ scale: 2, width: 640, height: 448 });
    expect(() => computeIntegerScale(0, 224, 100, 100)).toThrow();

    const pack = parseRemakePack(fullPack());
    const scene = resolveScene(pack);
    const calls: Array<{ op: string; args: unknown[] }> = [];
    const ctx: RemakeDrawContext = {
      imageSmoothingEnabled: true,
      fillStyle: "",
      fillRect: (...args) => calls.push({ op: "fillRect", args }),
      drawImage: (...args) => calls.push({ op: "drawImage", args }),
    };
    const fakeImage = { width: 320, height: 224 } as unknown as CanvasImageSource;
    const result = drawScene(ctx, pack, scene, (assetPath) =>
      assetPath === scene.background!.asset ? fakeImage : undefined,
    );
    expect(result).toEqual({ drawn: true });
    expect(ctx.imageSmoothingEnabled).toBe(false);
    expect(ctx.fillStyle).toBe("#000000");
    expect(calls[0]).toEqual({ op: "fillRect", args: [0, 0, 320, 224] });
    expect(calls[1]).toEqual({ op: "drawImage", args: [fakeImage, 0, 0, 320, 224] });

    const missing = drawScene(ctx, pack, scene, () => undefined);
    expect(missing).toEqual({ drawn: false, missingAsset: scene.background!.asset });
  });
});

describe("remake-export: экспорт Remake Pack из извлечённых ассетов", () => {
  let ws: ReturnType<typeof makeTmpWorkspace>;

  beforeEach(() => {
    ws = makeTmpWorkspace();
  });

  afterEach(() => {
    ws.cleanup();
  });

  it("собирает pack.json, копирует ассеты и не содержит ROM/romPath", async () => {
    prepareExtractedGame(ws.root);
    const result = await exportRemakePack({ workspaceRoot: ws.root, game: "dune" });

    expect(result.game).toBe("dune");
    expect(result.packPath).toBe("extracted/dune/remake/pack.json");
    expect(result.pack.schemaVersion).toBe(1);
    expect(result.pack.title).toBe("Dune Remake Test");
    expect(result.pack.viewport).toEqual({ width: 320, height: 224 });
    expect(result.pack.palettes).toEqual([
      { id: "title", lines: [["#000000", "#FFFFFF"], ["#FF0000"]] },
    ]);
    expect(result.pack.scenes).toEqual([
      {
        id: "title",
        kind: "title",
        title: "Dune Remake Test",
        background: {
          type: "image",
          asset: "assets/graphics/title_screen.png",
          width: 320,
          height: 224,
        },
        paletteId: "title",
        music: "mainTheme",
        sprites: [],
      },
    ]);
    expect(result.pack.audio.tracks).toEqual([
      {
        id: "mainTheme",
        title: "Dune Main Theme",
        asset: "assets/sounds/main_theme.mid",
        format: "midi",
        durationSeconds: 75.43,
      },
    ]);
    expect(result.pack.logic.functions).toHaveLength(1);
    expect(result.pack.logic.functions[0]).toMatchObject({
      name: "readJoystickInput",
      address: "0x000EC0",
      endAddress: "0x000F44",
      instructionCount: 39,
      asset: "assets/logic/read_joystick_input.ts",
      description: "Reads controllers",
      signatures: ["controller-read"],
    });
    expect(result.pack.logic.callGraph?.nodes).toHaveLength(1);
    expect(result.pack.warnings).toContain("manifest warning");

    const packAbsolute = path.join(ws.root, "extracted", "dune", "remake", "pack.json");
    expect(fs.existsSync(packAbsolute)).toBe(true);
    const packText = fs.readFileSync(packAbsolute, "utf-8");
    expect(packText).not.toContain("roms/dune/game.gen");
    expect(packText).not.toContain("romPath");
    expect(parseRemakePackJson(packText)).toEqual(result.pack);

    for (const asset of result.pack.assets) {
      const abs = path.join(result.absoluteRemakeDir, ...asset.path.split("/"));
      expect(fs.existsSync(abs), asset.path).toBe(true);
      const bytes = fs.readFileSync(abs);
      expect(asset.bytes).toBe(bytes.length);
      expect(asset.sha256).toBe(crypto.createHash("sha256").update(bytes).digest("hex"));
      expect(asset.path).toMatch(/^assets\//);
    }
    expect(result.pack.assets.map((asset) => asset.kind).sort()).toEqual(
      ["logic", "midi", "palette", "title-screen"].sort(),
    );
  });

  it("без game выбирает единственную извлечённую игру и сообщает о нескольких", async () => {
    prepareExtractedGame(ws.root, "dune");
    const auto = await exportRemakePack({ workspaceRoot: ws.root });
    expect(auto.game).toBe("dune");

    prepareExtractedGame(ws.root, "sonic");
    await expect(exportRemakePack({ workspaceRoot: ws.root })).rejects.toThrow(/Multiple extracted games/);
    await expect(exportRemakePack({ workspaceRoot: ws.root, game: "missing" })).rejects.toThrow(/manifest not found/);
    await expect(exportRemakePack({ workspaceRoot: ws.root, game: "../dune" })).rejects.toThrow(/Invalid game id/);
  });

  it("деградирует при отсутствующих/небезопасных ассетах с warnings", async () => {
    prepareExtractedGame(ws.root, "dune", { withTitle: false });
    const manifestPath = path.join(ws.root, "extracted", "dune", "manifest.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8"));
    manifest.graphics.titleScreenPath = "extracted/dune/graphics/title_screen.png";
    manifest.logic.functions[0].filePath = "../outside.ts";
    manifest.sound.tracks[0].midiPath = "extracted/dune/sounds/missing.mid";
    writeJson(manifestPath, manifest);

    const result = await exportRemakePack({ workspaceRoot: ws.root, game: "dune" });
    expect(result.pack.scenes).toEqual([]);
    expect(result.pack.logic.functions).toEqual([]);
    expect(result.pack.audio.tracks).toEqual([]);
    expect(result.pack.assets.map((asset) => asset.kind)).toEqual(["palette"]);
    expect(result.warnings.join("\n")).toMatch(/titleScreen.*not found/);
    expect(result.warnings.join("\n")).toMatch(/escapes extracted\/dune/);
    expect(result.warnings.join("\n")).toMatch(/midiPath|sound\.track/);
  });
});
