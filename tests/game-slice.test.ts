import { describe, it, expect } from "vitest";
import * as fs from "fs";
import * as path from "path";
import {
  parseLevel,
  parseRemakePack,
  REMAKE_PACK_SCHEMA_VERSION,
  type LevelAsset,
  type RemakePack,
} from "@ai-gen-reverser/contracts/remake-pack.js";
import {
  buildGameplayAsset,
  parseGameplayAssetJson,
  validateGameplayConfig,
  type GameplayAsset,
} from "@ai-gen-reverser/contracts/gameplay.js";
import {
  GameRuntime,
  replayInputAt,
  replayLength,
  runGameReplay,
  type GameSliceDefinition,
} from "@ai-gen-reverser/runtime/remake/game-runtime.js";
import { createGameDemoScript, createGameSlice } from "@ai-gen-reverser/studio/games/index.js";
import { createGenericSlice } from "@ai-gen-reverser/studio/games/generic.js";
import {
  INPUT_A,
  INPUT_B,
  INPUT_DOWN,
  INPUT_LEFT,
  INPUT_RIGHT,
  INPUT_START,
  INPUT_UP,
} from "@ai-gen-reverser/runtime/remake/input.js";
import {
  drawRuntimeEntities,
  drawRuntimeProjectiles,
} from "@ai-gen-reverser/runtime/remake/entity-renderer.js";
import { drawHudOverlay } from "@ai-gen-reverser/runtime/remake/overlay.js";
import type { SpriteAtlas } from "@ai-gen-reverser/contracts/remake-pack.js";
import type { RemakeDrawContext } from "@ai-gen-reverser/runtime/remake/renderer.js";
import { RemakeLogicRuntime } from "@ai-gen-reverser/extractor/core/remake-logic.js";
import { parseLogicProgram } from "@ai-gen-reverser/contracts/remake-pack.js";
import { GameLogicBridge } from "@ai-gen-reverser/extractor/core/logic-bridge.js";
import { REPO_WORKSPACE } from "./helpers/fixture-rom.js";

function simpleDefinition(overrides: Partial<GameSliceDefinition> = {}): GameSliceDefinition {
  return {
    game: "test-game",
    title: "Test Game",
    viewport: { width: 320, height: 224 },
    entities: {
      hero: {
        id: "hero",
        sprite: "hero",
        faction: "player",
        speed: 60,
        width: 16,
        height: 16,
        stats: { hp: 3, damage: 1, fireCooldownMs: 100, projectileSpeed: 120 },
      },
      foe: {
        id: "foe",
        sprite: "foe",
        faction: "enemy",
        speed: 30,
        width: 16,
        height: 16,
        stats: { hp: 2 },
      },
    },
    playerType: "hero",
    initialEntities: [
      { id: "p", type: "hero", x: 20, y: 20 },
      { id: "e", type: "foe", x: 100, y: 20 },
    ],
    rules: { victory: "defeatEnemies", defeat: ["playerDead"] },
    audio: {
      titleMusic: "theme",
      menuMusic: "menuTheme",
      levelMusic: "missionTheme",
      startSfx: "start",
      shotSfx: "shot",
      hitSfx: "hit",
      enemyDownSfx: "boom",
      victorySfx: "win",
      defeatSfx: "lose",
    },
    ...overrides,
  };
}

function enterMission(runtime: GameRuntime): void {
  runtime.step(1 / 60, 0); // boot -> title
  runtime.step(1 / 60, INPUT_START); // title -> menu
  runtime.step(1 / 60, 0); // отпустить Start перед повторным нажатием
  runtime.step(1 / 60, INPUT_START); // menu -> level
}

function makeLevel(): LevelAsset {
  const words = Array.from({ length: 20 * 10 }, () => 0);
  const solid = Array.from({ length: 20 * 10 }, (_, index) => index % 20 === 10);
  return parseLevel({
    schemaVersion: 1,
    id: "room",
    title: "Test Room",
    widthTiles: 20,
    heightTiles: 10,
    tileWidth: 8,
    tileHeight: 8,
    tileCount: 1,
    tilesBase64: Buffer.alloc(32).toString("base64"),
    paletteLines: [["#000000", "#ffffff"]],
    layers: [{ id: "bg", role: "background", width: 20, height: 10, words }],
    collision: { width: 20, height: 10, tileWidth: 8, tileHeight: 8, solid },
  });
}

function dunePack(): RemakePack {
  return parseRemakePack({
    schemaVersion: REMAKE_PACK_SCHEMA_VERSION,
    game: "dune",
    title: "Dune Remake Test",
    viewport: { width: 320, height: 224 },
    assets: [
      { path: "assets/graphics/title.png", kind: "title-screen", mediaType: "image/png" },
      { path: "assets/sounds/main.mid", kind: "midi", mediaType: "audio/midi" },
      { path: "assets/sounds/sound_bank.json", kind: "audio", mediaType: "application/json" },
    ],
    audio: {
      tracks: [
        { id: "mainTheme", asset: "assets/sounds/main.mid", format: "midi" },
      ],
      sfx: [
        { id: "missionSelect", asset: "assets/sounds/sound_bank.json", format: "soundbank" },
        { id: "titleCue", asset: "assets/sounds/sound_bank.json", format: "soundbank" },
      ],
      patches: [],
      soundBank: "assets/sounds/sound_bank.json",
    },
    scenes: [
      {
        id: "title",
        kind: "title",
        title: "Dune Remake Test",
        background: { type: "image", asset: "assets/graphics/title.png", width: 320, height: 224 },
        music: "mainTheme",
        sprites: [],
      },
    ],
  });
}

function duneGameplay(overrides: Record<string, unknown> = {}): GameplayAsset {
  return buildGameplayAsset({
    game: "dune",
    gameplay: {
      entities: {
        missile: {
          name: "Missile",
          sprite: "missile",
          faction: "player",
          speed: 96,
          width: 16,
          height: 16,
          stats: {
            hp: 3,
            damage: 1,
            fireCooldownMs: 180,
            projectileSpeed: 240,
            projectileLifeMs: 1200,
          },
        },
        raider: {
          name: "Raider",
          sprite: "explosion",
          faction: "enemy",
          speed: 24,
          width: 16,
          height: 16,
          stats: { hp: 1, contactDamage: 1, contactCooldownMs: 800 },
        },
      },
      initialState: {
        entities: [
          { id: "player", type: "missile", x: 48, y: 112 },
          { id: "raider-1", type: "raider", x: 220, y: 112 },
          { id: "raider-2", type: "raider", x: 264, y: 112 },
        ],
        variables: { missionMs: 180000 },
      },
      rules: {
        player: "missile",
        victoryCondition: "defeat all enemies",
        defeatCondition: "player dead or timeout",
      },
    },
    ...overrides,
  });
}

describe("игровой слой ремейка: состояния, сущности, физика, правила (Этап 7.6)", () => {
  it("проходит конечный автомат boot → title → menu → level ⇄ pause → victory → рестарт", () => {
    const runtime = new GameRuntime(simpleDefinition());
    expect(runtime.phase).toBe("boot");
    expect(runtime.step(1 / 60, 0).events).toEqual(
      expect.arrayContaining([
        { type: "phase", phase: "title", previous: "boot" },
        { type: "music", id: "theme" },
      ]),
    );
    expect(runtime.phase).toBe("title");

    const toMenu = runtime.step(1 / 60, INPUT_START);
    expect(toMenu.phase).toBe("menu");
    expect(toMenu.events).toEqual(
      expect.arrayContaining([
        { type: "phase", phase: "menu", previous: "title" },
        { type: "music", id: "menuTheme" },
      ]),
    );
    expect(runtime.hud().lines.some((line) => line.includes("Targets: 1"))).toBe(true);

    runtime.step(1 / 60, 0); // отпустить Start
    const toLevel = runtime.step(1 / 60, INPUT_START);
    expect(toLevel.phase).toBe("level");
    expect(toLevel.events).toEqual(
      expect.arrayContaining([
        { type: "phase", phase: "level", previous: "menu" },
        { type: "sfx", id: "start" },
        { type: "music", id: "missionTheme" },
      ]),
    );
    expect(runtime.playerId).toBe("p");
    expect(runtime.getEnemyCount()).toBe(1);

    // Движение вправо/вниз с нормализацией диагонали и границами арены.
    runtime.step(1 / 60, INPUT_RIGHT | INPUT_DOWN);
    expect(runtime.player!.x).toBeGreaterThan(20);
    expect(runtime.player!.y).toBeGreaterThan(20);
    runtime.step(1 / 60, INPUT_LEFT | INPUT_UP);
    expect(runtime.player!.hflip).toBe(true);

    // Пауза замораживает время миссии и симуляцию.
    const beforePause = runtime.missionTimeMs;
    const paused = runtime.step(1 / 60, INPUT_START);
    expect(paused.phase).toBe("pause");
    runtime.step(1 / 60, INPUT_RIGHT);
    expect(runtime.missionTimeMs).toBe(beforePause);
    expect(runtime.phase).toBe("pause");
    runtime.step(1 / 60, 0); // отпустить Start
    const resumed = runtime.step(1 / 60, INPUT_START);
    expect(resumed.phase).toBe("level");
    expect(runtime.step(1 / 60, 0).missionTimeMs).toBeGreaterThan(beforePause);

    // Огонь и победа (2 попадания по hp=2).
    let events: string[] = [];
    for (let i = 0; i < 240 && runtime.phase === "level"; i++) {
      const result = runtime.step(1 / 60, INPUT_RIGHT | INPUT_A);
      events.push(...result.events.map((event) => event.type + (event.type === "sfx" ? `:${event.id}` : "")));
    }
    expect(runtime.phase).toBe("victory");
    expect(runtime.getEnemyCount()).toBe(0);
    expect(events).toContain("sfx:shot");
    expect(events).toContain("sfx:boom");
    expect(events).toContain("victory");
    expect(events).toContain("sfx:win");

    // Рестарт по A: сущности/время/снаряды сброшены (после отпускания A).
    runtime.step(1 / 60, 0);
    const restarted = runtime.step(1 / 60, INPUT_A);
    expect(restarted.phase).toBe("level");
    expect(runtime.getEnemyCount()).toBe(1);
    expect(runtime.player!.hp).toBe(3);
    expect(runtime.missionTimeMs).toBeLessThan(20);
    expect(runtime.projectiles).toHaveLength(0);

    // B из паузы возвращает на заглавный экран.
    runtime.step(1 / 60, INPUT_START);
    const back = runtime.step(1 / 60, INPUT_B);
    expect(back.phase).toBe("title");
    expect(back.events.some((event) => event.type === "music" && event.id === "theme")).toBe(true);
  });

  it("обрабатывает поражение, таймаут и остановку снаряда о твёрдые тайлы уровня", () => {
    const contact = new GameRuntime(
      simpleDefinition({
        entities: {
          hero: {
            id: "hero",
            faction: "player",
            width: 16,
            height: 16,
            stats: { hp: 1 },
          },
          foe: {
            id: "foe",
            faction: "enemy",
            width: 16,
            height: 16,
            stats: { hp: 5, contactDamage: 2 },
          },
        },
        initialEntities: [
          { id: "p", type: "hero", x: 40, y: 40 },
          { id: "e", type: "foe", x: 40, y: 40 },
        ],
      }),
    );
    enterMission(contact);
    const hit = contact.step(1 / 60, 0);
    expect(hit.phase).toBe("gameOver");
    expect(hit.events).toEqual(
      expect.arrayContaining([
        { type: "phase", phase: "gameOver", previous: "level" },
        { type: "defeat", reason: "playerDead" },
        { type: "sfx", id: "lose" },
      ]),
    );
    expect(contact.hud().lines.some((line) => line.includes("failed"))).toBe(true);
    // Рестарт после поражения и выход по B.
    expect(contact.step(1 / 60, INPUT_START).phase).toBe("level");
    expect(contact.player!.hp).toBe(1);
    // После рестарта враг снова вплотную — без ввода игрок снова гибнет, B из gameOver → title.
    expect(contact.step(1 / 60, 0).phase).toBe("gameOver");
    expect(contact.step(1 / 60, INPUT_B).phase).toBe("title");

    // Таймаут: enemyChase=false, missionMs=100 → gameOver с reason timeout.
    const timeout = new GameRuntime(
      simpleDefinition({
        rules: { victory: "defeatEnemies", defeat: ["timeout"], missionMs: 100 },
      }),
    );
    enterMission(timeout);
    let timeoutEvent = false;
    for (let i = 0; i < 20; i++) {
      const result = timeout.step(1 / 60, 0);
      if (result.events.some((event) => event.type === "defeat" && event.reason === "timeout")) {
        timeoutEvent = true;
        break;
      }
    }
    expect(timeout.phase).toBe("gameOver");
    expect(timeoutEvent).toBe(true);

    // Уровень: стена в колонке 10, снаряд/игрок не проходят сквозь неё, камера следует и clamp.
    const level = makeLevel();
    const blocked = new GameRuntime(
      simpleDefinition({
        level,
        viewport: { width: 64, height: 64 },
        initialEntities: [
          { id: "p", type: "hero", x: 72, y: 16 },
          { id: "e", type: "foe", x: 140, y: 16 },
        ],
        rules: { victory: "defeatEnemies", defeat: ["playerDead"] },
      }),
    );
    enterMission(blocked);
    for (let i = 0; i < 30; i++) blocked.step(1 / 60, INPUT_RIGHT);
    expect(blocked.player!.x).toBe(72);
    expect(blocked.camera.x).toBeGreaterThanOrEqual(0);
    expect(blocked.camera.x).toBeLessThanOrEqual(96);

    // Игрок правее стены: камера догоняет и упирается в maxX = 160-64 = 96.
    const camera = new GameRuntime(
      simpleDefinition({
        level,
        viewport: { width: 64, height: 64 },
        initialEntities: [
          { id: "p", type: "hero", x: 120, y: 16 },
          { id: "e", type: "foe", x: 152, y: 48 },
        ],
        rules: { victory: "defeatEnemies", defeat: ["playerDead"] },
      }),
    );
    enterMission(camera);
    for (let i = 0; i < 120; i++) camera.step(1 / 60, INPUT_RIGHT);
    expect(camera.camera.x).toBe(96);
  });

  it("детерминирован: одинаковый скрипт ввода даёт одинаковый снимок, replayInputAt/len работают", () => {
    const script = [
      { frames: 2, input: 0 },
      { frames: 1, input: INPUT_START },
      { frames: 1, input: 0 },
      { frames: 1, input: INPUT_START },
      { frames: 20, input: INPUT_RIGHT },
      { frames: 20, input: 0 },
    ];
    const a = new GameRuntime(simpleDefinition());
    const b = new GameRuntime(simpleDefinition());
    const ra = runGameReplay(a, script);
    const rb = runGameReplay(b, script);
    expect(ra.snapshot).toEqual(rb.snapshot);
    expect(ra.snapshot.phase).toBe("level");
    expect(ra.events.length).toBe(rb.events.length);
    expect(replayLength(script)).toBe(45);
    expect(replayInputAt(script, 0)).toBe(0);
    expect(replayInputAt(script, 2)).toBe(INPUT_START);
    expect(replayInputAt(script, 5)).toBe(INPUT_RIGHT);
    expect(replayInputAt(script, 25)).toBe(0);
    expect(replayInputAt(script, 44)).toBe(0);
    expect(replayInputAt(script, 45)).toBe(0);

    const different = new GameRuntime(simpleDefinition());
    runGameReplay(different, [{ frames: 3, input: 0 }, { frames: 40, input: INPUT_RIGHT | INPUT_A }]);
    expect(different.snapshot()).not.toEqual(a.snapshot());
  });

  it("поддерживает collectAll/reachGoal/surviveMs и врагов с дальним боем (обобщённые правила)", () => {
    const collectDef = simpleDefinition({
      entities: {
        hero: { id: "hero", faction: "player", speed: 80, width: 16, height: 16 },
        orb: {
          id: "orb",
          faction: "neutral",
          width: 16,
          height: 16,
          stats: { collectible: 1 },
        },
      },
      playerType: "hero",
      initialEntities: [
        { id: "p", type: "hero", x: 20, y: 20 },
        { id: "o", type: "orb", x: 40, y: 20 },
      ],
      rules: { victory: "collectAll", defeat: ["playerDead"] },
    });
    const collect = new GameRuntime(collectDef);
    enterMission(collect);
    for (let i = 0; i < 30 && collect.phase === "level"; i++) collect.step(1 / 60, INPUT_RIGHT);
    expect(collect.phase).toBe("victory");
    expect(collect.variables.collected).toBe(1);

    const goalDef = simpleDefinition({
      rules: {
        victory: "reachGoal",
        defeat: ["playerDead"],
        goal: { x: 60, y: 20, width: 16, height: 16 },
      },
    });
    const goal = new GameRuntime(goalDef);
    enterMission(goal);
    for (let i = 0; i < 60 && goal.phase === "level"; i++) goal.step(1 / 60, INPUT_RIGHT);
    expect(goal.phase).toBe("victory");

    const survive = new GameRuntime(
      simpleDefinition({
        rules: { victory: "surviveMs", defeat: ["timeout"], missionMs: 80 },
      }),
    );
    enterMission(survive);
    for (let i = 0; i < 10 && survive.phase === "level"; i++) survive.step(1 / 60, 0);
    expect(survive.phase).toBe("victory");

    // Враг стреляет, если attackRange/projectileSpeed/damage заданы; игрок может погибнуть.
    const shooter = new GameRuntime(
      simpleDefinition({
        entities: {
          hero: { id: "hero", faction: "player", width: 16, height: 16, stats: { hp: 1 } },
          turret: {
            id: "turret",
            faction: "enemy",
            width: 16,
            height: 16,
            attackRange: 120,
            stats: { hp: 2, damage: 1, projectileSpeed: 120, fireCooldownMs: 50 },
          },
        },
        playerType: "hero",
        initialEntities: [
          { id: "p", type: "hero", x: 20, y: 20 },
          { id: "t", type: "turret", x: 100, y: 20 },
        ],
      }),
    );
    enterMission(shooter);
    let sawEnemyShot = false;
    let sawPlayerDefeat = false;
    for (let i = 0; i < 120; i++) {
      const result = shooter.step(1 / 60, 0);
      if (result.events.some((event) => event.type === "shot" && event.entityId === "t")) {
        sawEnemyShot = true;
      }
      if (result.events.some((event) => event.type === "defeat" && event.reason === "playerDead")) {
        sawPlayerDefeat = true;
        break;
      }
    }
    expect(sawEnemyShot).toBe(true);
    expect(sawPlayerDefeat).toBe(true);
    expect(shooter.phase).toBe("gameOver");
  });
});

const DEMO_SCRIPT = [
  { frames: 2, input: 0 },
  { frames: 1, input: INPUT_START },
  { frames: 1, input: 0 },
  { frames: 1, input: INPUT_START },
  { frames: 2, input: 0 },
  { frames: 300, input: INPUT_RIGHT | INPUT_A },
] as const;

describe("обобщённый адаптер без привязки к игре (Этап 7.6 / 14.3)", () => {
  it("createGameSlice собирает срез из gameplay/пака для любого id и проходит демо-реплей до победы", () => {
    const pack = dunePack();
    const gameplay = parseGameplayAssetJson(JSON.stringify(duneGameplay()));
    const slice = createGameSlice({ pack, gameplay });
    expect(slice.game).toBe("dune");
    expect(slice.title).toBe("Dune Remake Test");
    expect(slice.playerType).toBe("missile");
    expect(slice.entities.missile.faction).toBe("player");
    expect(slice.entities.raider.faction).toBe("enemy");
    expect(slice.initialEntities.map((entity) => entity.id)).toEqual(["player", "raider-1", "raider-2"]);
    expect(slice.rules.victory).toBe("defeatEnemies");
    expect(slice.rules.defeat).toEqual(expect.arrayContaining(["playerDead", "timeout"]));
    expect(slice.audio).toMatchObject({ titleMusic: "mainTheme" });
    expect(slice.audio?.menuMusic).toBeUndefined();
    expect(slice.audio?.levelMusic).toBeUndefined();
    expect(slice.audio?.startSfx).toBeUndefined();
    expect(slice.audio?.victorySfx).toBeUndefined();
    // Никаких ветвлений по id игры: тот же набор правил/данных даёт тот же срез.
    expect(createGameSlice({ pack, gameplay }).playerType).toBe("missile");
    expect(createGameDemoScript("dune")).toBe(createGameDemoScript("other-game"));

    const runtime = new GameRuntime(slice);
    const result = runGameReplay(runtime, DEMO_SCRIPT, { stopOnTerminal: true });
    expect(result.snapshot.phase).toBe("victory");
    expect(result.stoppedEarly).toBe(true);
    expect(result.snapshot.enemiesLeft).toBe(0);
    expect(result.snapshot.entities.find((entity) => entity.id === "player")!.alive).toBe(true);
    const eventTypes = result.events.map((event) =>
      event.type === "sfx" || event.type === "music" ? `${event.type}:${event.id}` : event.type,
    );
    expect(eventTypes).toContain("music:mainTheme");
    expect(eventTypes.some((event) => event.startsWith("sfx:"))).toBe(false);
    expect(result.events.some((event) => event.type === "victory")).toBe(true);

    // Повторный прогон детерминирован.
    const second = runGameReplay(new GameRuntime(slice), DEMO_SCRIPT, { stopOnTerminal: true });
    expect(second.snapshot).toEqual(result.snapshot);
    expect(second.steps).toBe(result.steps);
  });

  it("обобщённый адаптер умеет проиграть при контакте и не подмешивает fallback-сущности", () => {
    const pack = dunePack();
    const withoutGameplay = createGameSlice({ pack, gameplay: null });
    expect(Object.keys(withoutGameplay.entities)).toEqual([]);
    expect(withoutGameplay.initialEntities).toEqual([]);

    // Кастомный gameplay: игрок с 1 hp и враг вплотную → поражение.
    const lethal = buildGameplayAsset({
      game: "dune",
      gameplay: {
        entities: {
          missile: {
            faction: "player",
            width: 16,
            height: 16,
            stats: { hp: 1, damage: 1, projectileSpeed: 120 },
          },
          raider: {
            faction: "enemy",
            width: 16,
            height: 16,
            stats: { hp: 1, contactDamage: 1 },
          },
        },
        initialState: {
          entities: [
            { id: "player", type: "missile", x: 40, y: 40 },
            { id: "raider", type: "raider", x: 40, y: 40 },
          ],
        },
        rules: { player: "missile" },
      },
    });
    const runtime = new GameRuntime(createGameSlice({ pack, gameplay: lethal }));
    enterMission(runtime);
    const result = runtime.step(1 / 60, 0);
    expect(result.phase).toBe("gameOver");
    expect(result.events).toEqual(
      expect.arrayContaining([{ type: "defeat", reason: "playerDead" }]),
    );
  });

  it("обобщённый адаптер выводит правила из gameplay.rules и подключает level-сцену", () => {
    const level = makeLevel();
    const pack = parseRemakePack({
      schemaVersion: REMAKE_PACK_SCHEMA_VERSION,
      game: "other-game",
      title: "Other Game",
      assets: [
        { path: "assets/graphics/title.png", kind: "title-screen", mediaType: "image/png" },
        { path: "assets/levels/room.json", kind: "level", mediaType: "application/json" },
      ],
      scenes: [
        {
          id: "title",
          kind: "title",
          background: { type: "image", asset: "assets/graphics/title.png", width: 320, height: 224 },
          music: "theme",
          sprites: [],
        },
        {
          id: "mission",
          kind: "level",
          levelId: "room",
          title: "Mission Room",
          music: "missionTheme",
          sprites: [],
        },
      ],
      levels: [
        {
          id: "room",
          sceneId: "mission",
          title: "Room",
          width: 160,
          height: 80,
          asset: "assets/levels/room.json",
        },
      ],
      audio: {
        tracks: [
          { id: "theme", asset: "assets/graphics/title.png", format: "midi" },
          { id: "missionTheme", asset: "assets/graphics/title.png", format: "midi" },
        ],
        sfx: [],
        patches: [],
      },
    });
    const gameplay = buildGameplayAsset({
      game: "other-game",
      gameplay: {
        entities: {
          hero: {
            name: "Hero",
            sprite: "hero",
            faction: "player",
            speed: 80,
            width: 16,
            height: 16,
            stats: { hp: 2 },
          },
          orb: { sprite: "orb", faction: "neutral", stats: { collectible: 1 } },
        },
        initialState: {
          entities: [
            { id: "p", type: "hero", x: 16, y: 16 },
            { id: "o", type: "orb", x: 48, y: 16 },
          ],
          variables: { missionMs: 5000 },
        },
        rules: {
          player: "hero",
          victoryCondition: "collect all orbs",
          defeatCondition: "player dead or timeout",
        },
      },
      logicData: {
        constants: { goalX: 100, goalY: 20, goalWidth: 16, goalHeight: 16 },
      },
    });
    const slice = createGenericSlice({
      pack,
      gameplay,
      levelAssets: new Map([["room", level]]),
    });
    expect(slice.level?.id).toBe("room");
    expect(slice.levelId).toBe("room");
    expect(slice.levelSceneId).toBe("mission");
    expect(slice.audio).toMatchObject({ titleMusic: "theme", levelMusic: "missionTheme" });
    expect(slice.rules.victory).toBe("collectAll");
    expect(slice.rules.defeat).toEqual(expect.arrayContaining(["playerDead", "timeout"]));
    expect(slice.rules.missionMs).toBe(5000);
    expect(slice.playerType).toBe("hero");

    const runtime = new GameRuntime(slice);
    enterMission(runtime);
    expect(runtime.level?.id).toBe("room");
    for (let i = 0; i < 60 && runtime.phase === "level"; i++) runtime.step(1 / 60, INPUT_RIGHT);
    expect(runtime.phase).toBe("victory");

    // reachGoal + surviveMs разбор строк.
    const reach = createGenericSlice({
      pack,
      gameplay: buildGameplayAsset({
        game: "other-game",
        gameplay: {
          entities: { hero: { faction: "player" } },
          initialState: { entities: [{ type: "hero", x: 0, y: 0 }] },
          rules: { victoryCondition: "reach goal", defeatCondition: "timeout 1s" },
        },
        logicData: { constants: { goalX: 100, goalY: 20, goalWidth: 16, goalHeight: 16 } },
      }),
      levelAssets: new Map([["room", level]]),
    });
    expect(reach.rules.victory).toBe("reachGoal");
    expect(reach.rules.goal).toEqual({ x: 100, y: 20, width: 16, height: 16 });
    expect(reach.rules.defeat).toEqual(["timeout"]);
    expect(reach.rules.missionMs).toBe(1000);
  });

  it("gameplay.json хранит rules, а конфиг dune.json валиден", () => {
    const asset = duneGameplay();
    expect(asset.rules).toMatchObject({
      player: "missile",
      victoryCondition: "defeat all enemies",
    });
    const parsed = parseGameplayAssetJson(JSON.stringify(asset));
    expect(parsed.rules.defeatCondition).toBe("player dead or timeout");
    // Старый ассет без rules читается с пустыми правилами.
    const old = { ...asset } as Record<string, unknown>;
    delete old.rules;
    expect(parseGameplayAssetJson(JSON.stringify(old)).rules).toEqual({});

    const configPath = path.join(REPO_WORKSPACE, "games-configs", "dune.json");
    const config = JSON.parse(fs.readFileSync(configPath, "utf-8")) as { gameplay?: unknown };
    expect(() => validateGameplayConfig(config.gameplay)).not.toThrow();
    const gameplay = buildGameplayAsset({
      game: "dune",
      gameplay: config.gameplay,
    });
    expect(gameplay.rules.player).toBe("missile");
    expect(gameplay.entities.missile.faction).toBe("player");
    expect(gameplay.initialState.entities.filter((entity) => entity.type === "raider")).toHaveLength(2);
  });
});

describe("рендер сущностей/HUD и мост логики (Этап 7.6)", () => {
  it("рисует сущности из атласов с камерой/flips и снаряды; HUD пишет строки", () => {
    const atlas: SpriteAtlas = {
      schemaVersion: 1,
      name: "hero",
      imageWidth: 16,
      imageHeight: 16,
      frames: [
        { id: "f0", x: 0, y: 0, width: 16, height: 16, originX: 8, originY: 8 },
      ],
      animations: { idle: { loop: true, frames: [{ frame: "f0", durationMs: 100 }] } },
    };
    const calls: Array<{ type: string; args: unknown[] }> = [];
    const ctx = {
      imageSmoothingEnabled: false,
      fillStyle: "",
      save: () => calls.push({ type: "save", args: [] }),
      restore: () => calls.push({ type: "restore", args: [] }),
      translate: (...args: number[]) => calls.push({ type: "translate", args }),
      scale: (...args: number[]) => calls.push({ type: "scale", args }),
      drawImage: (...args: unknown[]) => calls.push({ type: "drawImage", args }),
      fillRect: (...args: unknown[]) => calls.push({ type: "fillRect", args }),
      fillText: (...args: unknown[]) => calls.push({ type: "fillText", args }),
      font: "",
    } as unknown as RemakeDrawContext;
    const image = { fake: true } as unknown as CanvasImageSource;
    const runtime = new GameRuntime(
      simpleDefinition({
        initialEntities: [
          { id: "p", type: "hero", x: 50, y: 60 },
          { id: "e", type: "foe", x: 100, y: 20 },
        ],
      }),
    );
    enterMission(runtime);
    runtime.player!.hflip = true;
    runtime.entities.find((entity) => entity.id === "e")!.alive = false;
    const sources = {
      resolveAtlas: (id: string) => (id === "hero" ? atlas : undefined),
      resolveImage: (id: string) => (id === "hero" ? image : undefined),
    };
    const drawn = drawRuntimeEntities(ctx, runtime.entities, { x: 10, y: 20 }, sources);
    expect(drawn).toBe(1);
    expect(calls.some((call) => call.type === "translate" && call.args.join(",") === "40,40")).toBe(true);
    expect(calls.some((call) => call.type === "scale" && call.args.join(",") === "-1,1")).toBe(true);
    expect(calls.filter((call) => call.type === "drawImage")).toHaveLength(1);

    const projectileDrawn = drawRuntimeProjectiles(
      ctx,
      [
        {
          id: "p1",
          ownerId: "p",
          faction: "player",
          x: 30,
          y: 40,
          vx: 1,
          vy: 0,
          radius: 2,
          damage: 1,
          ttlMs: 100,
          alive: true,
        },
      ],
      { x: 10, y: 10 },
    );
    expect(projectileDrawn).toBe(1);
    expect(calls.some((call) => call.type === "fillRect" && call.args.join(",") === "18,28,4,4")).toBe(true);

    const fills: { style: string; x: number; y: number; w: number; h: number }[] = [];
    const overlayCtx = {
      fillStyle: "",
      fillRect(x: number, y: number, w: number, h: number) {
        fills.push({ style: overlayCtx.fillStyle, x, y, w, h });
      },
    };
    expect(
      drawHudOverlay(overlayCtx, {
        viewport: { width: 320, height: 224 },
        lines: ["HP: 3/3", "Targets: 2"],
        prompt: "A — fire",
      }),
    ).toBe(true);
    // Пиксельный шрифт рисует глифы через fillRect (а не fillText) — чётко при масштабе.
    expect(fills.length).toBeGreaterThan(30);
    expect(fills.some((call) => call.style === "rgba(0, 0, 0, 0.62)" && call.w === 320 && call.h > 1)).toBe(true);
    expect(fills.some((call) => call.style === "#9fe8ff")).toBe(true);
    expect(
      fills
        .filter((call) => call.style !== "rgba(0, 0, 0, 0.62)")
        .every((call) => call.w >= 1 && call.h === 1),
    ).toBe(true);
    expect(
      drawHudOverlay(
        { fillStyle: "", fillRect: () => {} },
        { viewport: { width: 320, height: 224 }, lines: ["x"] },
      ),
    ).toBe(true);
    expect(
      drawHudOverlay(
        {} as unknown as Parameters<typeof drawHudOverlay>[0],
        { viewport: { width: 320, height: 224 }, lines: ["x"] },
      ),
    ).toBe(false);
    expect(
      drawHudOverlay(
        { fillStyle: "", fillRect: () => {} },
        { viewport: { width: 320, height: 224 }, lines: [], prompt: "" },
      ),
    ).toBe(false);
  });

  it("мост логики передаёт ввод в entry point input и не падает без него", () => {
    const program = parseLogicProgram({
      schemaVersion: 1,
      game: "test-game",
      functions: [
        {
          key: "readInput",
          name: "readInput",
          address: "0x000200",
          endAddress: "0x00020e",
          instructionCount: 3,
          // move.b 0xa10003.l,d0; move.b d0,0xff0010.l; rts
          codeHex: "103900a1000313c000ff00104e75",
        },
      ],
      unresolvedTargets: [],
      warnings: [],
    });
    const runtime = new RemakeLogicRuntime(program);
    const bridge = new GameLogicBridge(runtime, [
      { name: "input", function: "readInput" },
      { name: "missing", function: "nope" },
    ]);
    expect(bridge.hasInputEntry()).toBe(true);
    expect(bridge.state().inputEntry).toBe("readInput");
    const result = bridge.applyInput(INPUT_RIGHT | INPUT_A);
    expect(result?.stopReason).toBe("returned");
    expect(runtime.memory.readRam8(0xff0010)).toBe(INPUT_RIGHT | INPUT_A);
    bridge.applyInput(INPUT_UP);
    expect(runtime.memory.readRam8(0xff0010)).toBe(INPUT_UP);
    const state = bridge.state();
    expect(state.calls).toBe(2);
    expect(state.lastStopReason).toBe("returned");
    expect(state.lastSteps).toBeGreaterThan(0);

    const empty = new GameLogicBridge(runtime, [{ name: "vblank", function: "nope" }]);
    expect(empty.hasInputEntry()).toBe(false);
    expect(empty.applyInput(1)).toBeNull();
    expect(empty.state().calls).toBe(0);
  });
});
