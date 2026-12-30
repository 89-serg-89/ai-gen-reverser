// Синтетический workspace для браузерных E2E/MCP-проверок (этапы 15.0a/15.0b/18.2/19.1/19.2).
// Без реальных ROM и ассетов Dune: всё строится из tests/helpers/remake-fixture.ts.

import * as fs from "fs";
import * as path from "path";
import type { BasePack } from "@ai-gen-reverser/contracts/base-pack.js";
import {
  GAME_MODEL_FORMAT,
  GAME_MODEL_SCHEMA_VERSION,
  parseGameModel,
  type GameModel,
  type GameModelMissionScript,
} from "@ai-gen-reverser/contracts/game-model.js";
import {
  validateOpenLogicConfig,
  type OpenLogicConfig,
} from "@ai-gen-reverser/contracts/open-logic.js";
import { compileLinkedCore } from "@ai-gen-reverser/extractor/core/m68k-linked-core.js";
import { buildExactCoreArtifact } from "@ai-gen-reverser/extractor/core/exact-core.js";
import { exportRemakePack } from "@ai-gen-reverser/builder/remake-export.js";
import { buildSyntheticRemakeFixture } from "./remake-fixture.js";
import { makeTmpWorkspace } from "./fixture-rom.js";

export interface SyntheticWorkspace {
  ws: ReturnType<typeof makeTmpWorkspace>;
  base: BasePack;
  rom: Buffer;
  wasm: Uint8Array;
}

/** Синтетический ROM: настраивает VDP, красный backdrop и крутится в бесконечном BRA. */
export function buildScreenRom(): Buffer {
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

export function writeExtracted(wsRoot: string, relPath: string, content: string | Buffer): void {
  const full = path.join(wsRoot, "extracted", ...relPath.split("/"));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

/**
 * Синтетическая data-driven модель для браузерного E2E кампании (этап 18.2):
 * два дома (alpha — 2 миссии, beta — 1 миссия), стартовые ресурсы сразу
 * удовлетворяют цели миссии, поэтому каждая миссия завершается на первом кадре
 * уровня — сценарий проверяет поток кампании, а не механику боя.
 */
export interface SyntheticCampaignModelOptions {
  /** Этап 19.2: скрипты миссий (ключ — id миссии) для E2E правок правил/скриптов. */
  missionScripts?: Record<string, GameModelMissionScript[]>;
}

export function buildSyntheticCampaignModel(
  game = "dune",
  options: SyntheticCampaignModelOptions = {},
): GameModel {
  const width = 12;
  const height = 8;
  const cells = Array.from({ length: width * height }, () => "sand");
  const missions: Record<string, unknown> = {};
  const houses = [
    { id: "alpha", label: "House Alpha", missions: 2 },
    { id: "beta", label: "House Beta", missions: 1 },
  ];
  for (const house of houses) {
    for (let index = 1; index <= house.missions; index++) {
      const missionId = `${house.id}_mission${index}`;
      const missionScripts = options.missionScripts?.[missionId];
      missions[missionId] = {
        name: `${house.label}: Mission ${index}`,
        mapId: "arena",
        playerUnitType: "hero",
        placements: [
          { id: "hero", type: "hero", cell: { x: 1, y: 1 } },
          { id: "foe", type: "foe", cell: { x: 6, y: 1 } },
        ],
        variables: { missionMs: 600000 },
        objectives: [
          {
            id: "primary",
            title: `Mission ${index} goal`,
            kind: "primary",
            condition: { kind: "resourceAtLeast", resource: "credits", amount: 10 },
          },
        ],
        victory: { mode: "all", conditions: [{ kind: "objectiveComplete", objectiveId: "primary" }] },
        defeat: {
          mode: "any",
          conditions: [
            { kind: "entityDefeated", faction: "player", count: 1 },
            { kind: "timeElapsed", ms: 600000 },
          ],
        },
        spawns: [],
        ...(missionScripts !== undefined ? { scripts: missionScripts } : {}),
      };
    }
  }
  return parseGameModel({
    schemaVersion: GAME_MODEL_SCHEMA_VERSION,
    format: GAME_MODEL_FORMAT,
    game,
    maps: {
      arena: {
        name: "Arena",
        width,
        height,
        cellWidth: 8,
        cellHeight: 8,
        terrain: {
          sand: { name: "Sand", passable: true, buildable: true, movementCost: 1 },
        },
        cells,
        zones: [{ id: "base", kind: "start", x: 0, y: 0, width: 2, height: 2 }],
      },
    },
    resources: {
      credits: { name: "Credits", initial: 10, max: 1000000 },
    },
    economy: { buildQueueMax: 2 },
    units: {
      hero: {
        name: "Hero",
        faction: "player",
        hp: 50,
        stats: { damage: 5, armor: 1, reloadTicks: 30 },
        speed: 40,
        attackRange: 2,
        width: 8,
        height: 8,
        cost: { credits: 5 },
        buildTimeMs: 1000,
      },
      foe: {
        name: "Foe",
        faction: "enemy",
        hp: 30,
        stats: { damage: 4, armor: 0, reloadTicks: 30 },
        speed: 30,
        attackRange: 2,
        width: 8,
        height: 8,
        cost: { credits: 5 },
        buildTimeMs: 1000,
      },
    },
    buildings: {},
    missions,
    startMission: "alpha_mission1",
    scenes: {
      title: "title",
      menu: "title",
      select: "title",
      briefing: "title",
      hud: "mission",
      victory: "title",
      defeat: "title",
    },
    warnings: [],
  });
}

/**
 * Собирает synthetic extracted/<game>/: графика, палитра, спрайты, уровень, gameplay,
 * манифест, games-configs и (опционально) game-model/core/exact-core, затем exportRemakePack.
 */
export async function setupSyntheticWorkspace(
  game: string,
  options: {
    withNative: boolean;
    gameModel?: GameModel;
    /** Этап 19.1: сценарии `remake.openLogic` для проверки предпросмотра/регрессии логики. */
    openLogic?: OpenLogicConfig;
  },
): Promise<SyntheticWorkspace> {
  const openLogic =
    options.openLogic !== undefined ? validateOpenLogicConfig(options.openLogic) : undefined;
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
  // Этап 16.2: синтетические текст и шрифт игры (глифы A-Z как белые 8x8 блоки).
  const fontPalette = ["#000000", "#ffffff", ...Array.from({ length: 14 }, () => "#ffffff")];
  const glyphBytes = Buffer.alloc(26 * 32, 0xff);
  writeExtracted(
    ws.root,
    `${game}/texts/font.json`,
    JSON.stringify({
      schemaVersion: 1,
      id: "font",
      width: 8,
      height: 8,
      firstChar: 65,
      glyphCount: 26,
      advance: 8,
      lineHeight: 8,
      palette: fontPalette,
      tilesBase64: glyphBytes.toString("base64"),
    }),
  );
  writeExtracted(
    ws.root,
    `${game}/texts/texts.json`,
    JSON.stringify({
      schemaVersion: 1,
      format: "texts",
      game,
      font: {
        id: "font",
        asset: "texts/font.json",
        width: 8,
        height: 8,
        firstChar: 65,
        glyphCount: 26,
        advance: 8,
        lineHeight: 8,
      },
      strings: [{ id: "text_0x0e0000", address: "0x0E0000", text: "DUNE" }],
      overlays: [
        {
          sceneId: "title",
          textId: "text_0x0e0000",
          x: 16,
          y: 100,
          uppercase: false,
          clear: { x: 14, y: 98, width: 140, height: 12, color: "#000000" },
        },
      ],
      warnings: [],
    }),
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
  if (options.gameModel !== undefined) {
    writeExtracted(ws.root, `${game}/game-model/game_model.json`, JSON.stringify(options.gameModel));
  }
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
        ...(openLogic !== undefined ? { openLogic } : {}),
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
