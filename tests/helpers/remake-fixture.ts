// Этап 7.7: синтетическая фикстура Remake Pack для headless-валидации и регрессий.
// Не содержит реальных ROM/ассетов: PNG/уровень/логика/SoundBank генерируются детерминированно.

import * as crypto from "crypto";
import { PNG } from "pngjs";
import {
  parseLevel,
  parseRemakePack,
  REMAKE_PACK_SCHEMA_VERSION,
  type LevelAsset,
  type RemakePack,
  type SpriteAtlas,
} from "@ai-gen-reverser/contracts/remake-pack.js";
import { buildGameplayAsset, type GameplayAsset } from "@ai-gen-reverser/contracts/gameplay.js";
import { INPUT_A, INPUT_RIGHT, INPUT_START } from "@ai-gen-reverser/runtime/remake/input.js";
import type { GameReplaySegment } from "@ai-gen-reverser/runtime/remake/game-runtime.js";

export const SYNTHETIC_DEMO_SCRIPT: readonly GameReplaySegment[] = [
  { frames: 2, input: 0 },
  { frames: 1, input: INPUT_START },
  { frames: 1, input: 0 },
  { frames: 1, input: INPUT_START },
  { frames: 2, input: 0 },
  { frames: 300, input: INPUT_RIGHT | INPUT_A },
];

export const SYNTHETIC_PROGRAM = {
  schemaVersion: 1,
  game: "dune",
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
};

export interface SyntheticRemakeFixture {
  pack: RemakePack;
  packJson: string;
  assets: Map<string, Uint8Array>;
  assetDataUrls: Record<string, string>;
  gameplay: GameplayAsset;
  level: LevelAsset;
}

function rgba(r: number, g: number, b: number, a = 255): [number, number, number, number] {
  return [r & 0xff, g & 0xff, b & 0xff, a & 0xff];
}

function encodePng(
  width: number,
  height: number,
  pixel: (x: number, y: number) => [number, number, number, number],
): Buffer {
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b, a] = pixel(x, y);
      const offset = (y * width + x) * 4;
      png.data[offset] = r;
      png.data[offset + 1] = g;
      png.data[offset + 2] = b;
      png.data[offset + 3] = a;
    }
  }
  return PNG.sync.write(png);
}

function makeTitlePng(): Buffer {
  return encodePng(320, 224, (x, y) => {
    if (x % 40 === 0 || y % 40 === 0) return rgba(20, 44, 80);
    if ((x * 7 + y * 13) % 97 === 0) return rgba(230, 220, 150);
    const shade = Math.floor((y / 224) * 48);
    return rgba(8 + shade, 16 + Math.floor(shade / 2), 40 + shade);
  });
}

function makeAtlasPng(): Buffer {
  // 32x16: два кадра 16x16; прозрачный фон и цветные блоки.
  return encodePng(32, 16, (x, y) => {
    const localX = x % 16;
    const localY = y;
    if (localX < 2 || localX >= 14 || localY < 2 || localY >= 14) return rgba(0, 0, 0, 0);
    if (localX < 4 || localY < 4) return rgba(255, 255, 255);
    const second = x >= 16;
    return second ? rgba(255, 150, 40) : rgba(80, 220, 255);
  });
}

function makeAtlasMetadata(name: string): SpriteAtlas {
  return {
    schemaVersion: 1,
    name,
    image: "assets/sprites/units.png",
    imageWidth: 32,
    imageHeight: 16,
    frames: [
      {
        id: "idle0",
        x: 0,
        y: 0,
        width: 16,
        height: 16,
        originX: 8,
        originY: 8,
        hitbox: { x: 2, y: 2, width: 12, height: 12 },
      },
      {
        id: "idle1",
        x: 16,
        y: 0,
        width: 16,
        height: 16,
        originX: 8,
        originY: 8,
        hitbox: { x: 2, y: 2, width: 12, height: 12 },
      },
    ],
    animations: {
      idle: {
        loop: true,
        frames: [
          { frame: "idle0", durationMs: 100 },
          { frame: "idle1", durationMs: 100 },
        ],
      },
    },
  };
}

function makeLevel(): LevelAsset {
  const widthTiles = 40;
  const heightTiles = 28;
  const tileBytes = new Uint8Array(2 * 32);
  for (let i = 0; i < 32; i++) {
    tileBytes[i] = (i * 3 + 1) & 0x0f;
    tileBytes[32 + i] = (i * 5 + 7) & 0x0f;
  }
  const words: number[] = [];
  for (let y = 0; y < heightTiles; y++) {
    for (let x = 0; x < widthTiles; x++) {
      words.push((x + y) % 3 === 0 ? 1 : 0);
    }
  }
  const solid = Array.from({ length: widthTiles * heightTiles }, (_, index) => {
    const x = index % widthTiles;
    const y = Math.floor(index / widthTiles);
    return x === 0 || y === 0 || x === widthTiles - 1 || y === heightTiles - 1;
  });
  const palette = [
    "#000000",
    "#142850",
    "#27496d",
    "#0c7b93",
    "#00a8cc",
    "#ffd369",
    "#ff8c42",
    "#ff4e50",
    "#d7263d",
    "#3ddc97",
    "#9fe8ff",
    "#f4f7fb",
    "#b388eb",
    "#7c4dff",
    "#8d99ae",
    "#ffffff",
  ];
  return parseLevel({
    schemaVersion: 1,
    id: "arena",
    title: "Synthetic Arena",
    widthTiles,
    heightTiles,
    tileWidth: 8,
    tileHeight: 8,
    tileCount: 2,
    tilesBase64: Buffer.from(tileBytes).toString("base64"),
    paletteLines: [palette],
    layers: [
      {
        id: "bg",
        role: "background",
        width: widthTiles,
        height: heightTiles,
        words,
      },
    ],
    collision: {
      width: widthTiles,
      height: heightTiles,
      tileWidth: 8,
      tileHeight: 8,
      solid,
    },
    paletteCycles: [],
    spawn: { x: 48, y: 112 },
  });
}

function makeGameplay(): GameplayAsset {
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
    logicData: {
      entryPoints: {
        input: { function: "readInput", description: "Controller input entry" },
      },
    },
  });
}

function makeSoundBankJson(): string {
  return JSON.stringify({
    schemaVersion: 2,
    game: "dune",
    patchSets: [
      {
        id: "main",
        patches: [{ index: 0, kind: "dac", mode: 0 }],
        warnings: [],
      },
    ],
    songs: [
      {
        id: "mainTheme",
        title: "Synthetic Theme",
        kind: "music",
        patchSet: "main",
        durationSeconds: 1,
        loop: true,
        notes: [
          {
            track: 0,
            startSeconds: 0,
            endSeconds: 0.5,
            pitch: 69,
            velocity: 100,
            instrument: 0,
            frameClock: false,
          },
        ],
      },
      {
        id: "missionSelect",
        kind: "sfx",
        patchSet: "main",
        durationSeconds: 0.25,
        loop: false,
        notes: [],
      },
      {
        id: "titleCue",
        kind: "sfx",
        patchSet: "main",
        durationSeconds: 0.25,
        loop: false,
        notes: [],
      },
    ],
    warnings: [],
  });
}

function sha256(bytes: Uint8Array): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function toDataUrl(mediaType: string, bytes: Uint8Array): string {
  return `data:${mediaType};base64,${Buffer.from(bytes).toString("base64")}`;
}

/** Собирает детерминированный синтетический Remake Pack + байты/data URL ассетов. */
export function buildSyntheticRemakeFixture(): SyntheticRemakeFixture {
  const gameplay = makeGameplay();
  const level = makeLevel();

  const files: Array<{
    path: string;
    kind: import("@ai-gen-reverser/contracts/remake-pack.js").RemakeAsset["kind"];
    mediaType: import("@ai-gen-reverser/contracts/remake-pack.js").RemakeAsset["mediaType"];
    bytes: Uint8Array;
  }> = [
    { path: "assets/graphics/title.png", kind: "title-screen", mediaType: "image/png", bytes: makeTitlePng() },
    { path: "assets/graphics/palette.json", kind: "palette", mediaType: "application/json", bytes: Buffer.from(JSON.stringify({ colors: ["#000000", "#ffffff"] })) },
    { path: "assets/levels/arena.json", kind: "level", mediaType: "application/json", bytes: Buffer.from(JSON.stringify(level)) },
    { path: "assets/sprites/units.png", kind: "sprite-atlas", mediaType: "image/png", bytes: makeAtlasPng() },
    { path: "assets/sprites/missile.json", kind: "sprite-atlas", mediaType: "application/json", bytes: Buffer.from(JSON.stringify(makeAtlasMetadata("missile"))) },
    { path: "assets/sprites/explosion.json", kind: "sprite-atlas", mediaType: "application/json", bytes: Buffer.from(JSON.stringify(makeAtlasMetadata("explosion"))) },
    { path: "assets/gameplay/gameplay.json", kind: "gameplay", mediaType: "application/json", bytes: Buffer.from(JSON.stringify(gameplay)) },
    { path: "assets/logic/program.json", kind: "logic", mediaType: "application/json", bytes: Buffer.from(JSON.stringify(SYNTHETIC_PROGRAM)) },
    { path: "assets/sounds/sound_bank.json", kind: "audio", mediaType: "application/json", bytes: Buffer.from(makeSoundBankJson()) },
    { path: "assets/sounds/main_theme.mid", kind: "midi", mediaType: "audio/midi", bytes: Buffer.from("MThd-synthetic-midi") },
  ];

  const assets = new Map<string, Uint8Array>();
  for (const file of files) assets.set(file.path, file.bytes);

  const pack = parseRemakePack({
    schemaVersion: REMAKE_PACK_SCHEMA_VERSION,
    game: "dune",
    title: "Dune Synthetic Remake",
    viewport: { width: 320, height: 224 },
    palettes: [
      {
        id: "title",
        lines: [
          [
            "#000000",
            "#ffffff",
            "#ff8c42",
            "#3ddc97",
          ],
        ],
      },
    ],
    sprites: [
      {
        id: "missile",
        asset: "assets/sprites/units.png",
        metadata: "assets/sprites/missile.json",
        width: 32,
        height: 16,
        animations: ["idle"],
      },
      {
        id: "explosion",
        asset: "assets/sprites/units.png",
        metadata: "assets/sprites/explosion.json",
        width: 32,
        height: 16,
        animations: ["idle"],
      },
    ],
    scenes: [
      {
        id: "title",
        kind: "title",
        title: "Dune Synthetic Remake",
        background: {
          type: "image",
          asset: "assets/graphics/title.png",
          width: 320,
          height: 224,
        },
        paletteId: "title",
        music: "mainTheme",
        sprites: [
          {
            spriteId: "missile",
            animation: "idle",
            x: 80,
            y: 60,
            layer: "front",
            zIndex: 1,
            hflip: false,
            vflip: false,
            playing: true,
          },
        ],
      },
      {
        id: "mission",
        kind: "level",
        title: "Synthetic Arena",
        levelId: "arena",
        music: "mainTheme",
        sprites: [],
      },
    ],
    levels: [
      {
        id: "arena",
        sceneId: "mission",
        title: "Synthetic Arena",
        width: 320,
        height: 224,
        asset: "assets/levels/arena.json",
      },
    ],
    audio: {
      tracks: [
        {
          id: "mainTheme",
          title: "Synthetic Theme",
          asset: "assets/sounds/main_theme.mid",
          format: "midi",
          durationSeconds: 1,
        },
      ],
      sfx: [
        { id: "missionSelect", asset: "assets/sounds/sound_bank.json", format: "soundbank" },
        { id: "titleCue", asset: "assets/sounds/sound_bank.json", format: "soundbank" },
      ],
      patches: [],
      soundBank: "assets/sounds/sound_bank.json",
    },
    logic: {
      functions: [],
      program: "assets/logic/program.json",
      gameplay: "assets/gameplay/gameplay.json",
    },
    assets: files.map((file) => ({
      path: file.path,
      kind: file.kind,
      mediaType: file.mediaType,
      bytes: file.bytes.length,
      sha256: sha256(file.bytes),
    })),
    warnings: [],
  });

  const assetDataUrls: Record<string, string> = {};
  for (const file of files) assetDataUrls[file.path] = toDataUrl(file.mediaType, file.bytes);

  return {
    pack,
    packJson: JSON.stringify(pack, null, 2),
    assets,
    assetDataUrls,
    gameplay,
    level,
  };
}
