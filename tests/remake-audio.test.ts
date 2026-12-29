// Этап 16.4: звук ремейка — треки/SFX из sound-map, привязка к сценам/событиям,
// правка через слой bindings Studio и воспроизведение событий GameRuntime.

import { afterEach, describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";
import {
  parseRemakeAudioConfig,
  parseRemakeAudioManifestJson,
  validateRemakeAudioConfig,
} from "@ai-gen-reverser/contracts/remake-audio.js";
import { validateSoundBank } from "@ai-gen-reverser/contracts/sound-bank.js";
import {
  parseLevel,
  parseRemakePack,
  type RemakePack,
} from "@ai-gen-reverser/contracts/remake-pack.js";
import { buildBasePackFromRemakePack } from "@ai-gen-reverser/contracts/base-pack.js";
import {
  assembleRemakePack,
} from "@ai-gen-reverser/builder/remake-assemble.js";
import { exportRemakePack } from "@ai-gen-reverser/builder/remake-export.js";
import { extractRemakeAudio } from "@ai-gen-reverser/extractor/core/remake-audio.js";
import { analyzeRomSoundMap } from "@ai-gen-reverser/extractor/core/sound-map.js";
import {
  GameRuntime,
  type GameSliceDefinition,
} from "@ai-gen-reverser/runtime/remake/game-runtime.js";
import { createPresentationBindings } from "@ai-gen-reverser/runtime/remake/presentation-bindings.js";
import {
  INPUT_B,
  INPUT_START,
} from "@ai-gen-reverser/runtime/remake/input.js";
import { createGenericSlice } from "@ai-gen-reverser/studio/games/generic.js";
import { applyStudioEdit, StudioEditError } from "@ai-gen-reverser/studio/studio-edit.js";
import { applyStudioProjectPreview } from "@ai-gen-reverser/studio/studio-preview.js";
import { openStudioProject } from "@ai-gen-reverser/studio/project-session.js";
import { loadStudioWorkspace, saveStudioProject } from "@ai-gen-reverser/studio/studio-workspace.js";
import { renderStudioPage } from "@ai-gen-reverser/studio/studio-render.js";
import { buildSyntheticRemakeFixture } from "./helpers/remake-fixture.js";
import { DUNE_PATH, makeTmpWorkspace } from "./helpers/fixture-rom.js";
import {
  setupSyntheticWorkspace,
  writeExtracted,
} from "./helpers/synthetic-remake-workspace.js";

let ws: ReturnType<typeof makeTmpWorkspace> | null = null;

afterEach(() => {
  ws?.cleanup();
  ws = null;
});

// --- Синтетический ROM для звукового экстрактора (как в tests/sound-map.test.ts) ---
const ROM_SIZE = 0x10000;

function moveByteImmToAbs(value: number, address: number): number[] {
  return [0x13fc, value & 0xff, (address >> 16) & 0xffff, address & 0xffff];
}
function moveWordImmToAbs(value: number, address: number): number[] {
  return [0x33fc, value & 0xffff, (address >> 16) & 0xffff, address & 0xffff];
}
function leaAbs(address: number): number[] {
  return [0x41f9, (address >>> 16) & 0xffff, address & 0xffff];
}
const SHORT_DELAY_WORDS = [0x323c, 0x0400, 0x51c9, 0xfffe];

function makeRomWithWords(words: number[]): Buffer {
  const rom = Buffer.alloc(ROM_SIZE);
  rom.writeUInt32BE(0x00fffffc, 0);
  rom.writeUInt32BE(0x200, 4);
  rom.write("SEGA GENESIS    ", 0x100, 16, "ascii");
  rom.write("(C)TEST 2026.DEC", 0x110, 16, "ascii");
  rom.write("TEST ROM (DOMESTIC)".padEnd(48), 0x120, 48, "ascii");
  rom.write("TEST ROM (OVERSEAS)".padEnd(48), 0x150, 48, "ascii");
  rom.write("GM 00000000-00", 0x180, 14, "ascii");
  rom.writeUInt32BE(0, 0x1a0);
  rom.writeUInt32BE(0xffff, 0x1a4);
  rom.writeUInt32BE(0xff0000, 0x1a8);
  rom.writeUInt32BE(0xffffff, 0x1ac);
  rom.write("JUE", 0x1f0, 3, "ascii");
  for (let i = 0; i < words.length; i++) rom.writeUInt16BE(words[i]! & 0xffff, 0x200 + i * 2);
  return rom;
}

function buildSongBank(rom: Buffer, base: number, tracks: number[][]): void {
  const header = Buffer.alloc(1 + tracks.length * 2);
  header[0] = tracks.length;
  let trackOffset = 2 + header.length;
  for (let i = 0; i < tracks.length; i++) {
    header.writeUInt16LE(trackOffset, 1 + i * 2);
    trackOffset += tracks[i]!.length;
  }
  rom.writeUInt16LE(2, base);
  header.copy(rom, base + 2);
  let cursor = base + 2 + header.length;
  for (const track of tracks) {
    Buffer.from(track).copy(rom, cursor);
    cursor += track.length;
  }
}

function buildSyntheticAudioRom(): Buffer {
  const z80Program = [
    0xf3, 0x31, 0x00, 0x1b, 0x21, 0x00, 0xe0, 0x06, 0x10, 0x7e, 0x23, 0x10, 0xfc, 0x21, 0x00, 0xd0,
    0x06, 0x10, 0x7e, 0x23, 0x10, 0xfc, 0x18, 0xfe,
  ];
  const words: number[] = [];
  words.push(...moveWordImmToAbs(0x0100, 0xa11200));
  words.push(...moveWordImmToAbs(0x0100, 0xa11100));
  words.push(...SHORT_DELAY_WORDS);
  for (let i = 0; i < z80Program.length; i++) {
    words.push(...moveByteImmToAbs(z80Program[i]!, 0xa00000 + i));
  }
  for (const address of [0x5000, 0x5100, 0x5200, 0x6000, 0x6800]) words.push(...leaAbs(address));
  words.push(...moveWordImmToAbs(0x0000, 0xa11100));
  words.push(...moveWordImmToAbs(0x0000, 0xa11200));
  words.push(...SHORT_DELAY_WORDS);
  words.push(...moveWordImmToAbs(0x0100, 0xa11200));
  words.push(0x60fe);
  const rom = makeRomWithWords(words);

  Buffer.from([0xf3, 0xed, 0x56, 0x31, 0x20, 0x1b, 0xc3, 0xc3, 0x08]).copy(rom, 0x3000);
  Buffer.from([0x21, 0x00, 0x40, 0x32, 0x00, 0x40, 0x21, 0x11, 0x7f, 0x32, 0x11, 0x7f]).copy(
    rom,
    0x3020,
  );

  // FM patch table: 6 записей (0..5), чтобы program change 5 существовал.
  const fmCount = 6;
  const fmRecordSize = 0x27;
  const fmFirstOffset = fmCount * 2;
  for (let i = 0; i < fmCount; i++) {
    rom.writeUInt16LE(fmFirstOffset + i * fmRecordSize, 0x5000 + i * 2);
  }
  for (let i = 0; i < fmCount; i++) {
    const record = 0x5000 + fmFirstOffset + i * fmRecordSize;
    rom[record] = 0;
    rom[record + 1] = 0x3f;
    rom[record + 3] = 0x30;
  }
  // PSG table: 1 инструмент.
  rom.writeUInt16LE(2, 0x5100);
  Buffer.from([0x10, 0x00, 0x05, 0xfe, 0xff, 0x00]).copy(rom, 0x5102);
  // DAC table: 1 сэмпл.
  rom.writeUInt8(0x45, 0x5200);
  rom.writeUInt32LE(0x0c, 0x5201);
  rom.writeUInt32LE(0x10, 0x5206);
  for (let i = 0; i < 0x10; i++) rom[0x520c + i] = 0x80 + i;

  const musicTrack = [0x68, 0x50, 0x61, 0x05, 0x86, 0xc6, 0x3c, 0x83, 0xc3, 0x3e, 0x40, 0x60];
  const sfxTrack = [0x68, 0x50, 0x61, 0x05, 0x86, 0xc6, 0x3c, 0x6d, 0x83, 0x60];
  buildSongBank(rom, 0x6000, [musicTrack]);
  buildSongBank(rom, 0x6800, [sfxTrack]);
  return rom;
}

const SYNTH_SOUNDS = {
  patches: {
    bank: {
      fmTableAddress: "0x5000",
      psgTableAddress: "0x5100",
      pcmTableAddress: "0x5200",
    },
  },
  music: {
    legacyTheme: { title: "Legacy", bankAddress: "0x6000", songId: 0, durationTicks: 3072, patches: "bank" },
  },
} as const;

describe("этап 16.4: контракты remake.audio", () => {
  it("валидирует конфиг/манифест и отклоняет некорректные ссылки", () => {
    const config = parseRemakeAudioConfig({
      soundMap: { trace: false, maxSongs: 8 },
      tracks: { combat: { song: "song_0x0F6363_12", title: "Combat", patches: "mission" } },
      sfx: { hit: { song: "song_0x0F6363_25", patches: "mission" } },
      scenes: { hud: { music: "combat" } },
      cues: { hit: "hit" },
      bindings: [{ id: "binding:sound-swap", kind: "sound", targetId: "track:combat", sourceId: "track:combat" }],
    });
    expect(config.tracks.combat?.song).toBe("song_0x0F6363_12");
    expect(validateRemakeAudioConfig({ tracks: { x: { song: "not-a-song" } } }).success).toBe(false);
    expect(() =>
      parseRemakeAudioConfig({
        tracks: { x: { song: "song_0x0F6363_1" } },
        sfx: { x: { song: "song_0x0F6363_20" } },
      }),
    ).toThrow(/both tracks and sfx/);
    expect(() =>
      parseRemakeAudioConfig({
        tracks: { a: { song: "song_0x0F6363_1" } },
        sfx: { hit: { song: "song_0x0F6363_25" } },
        bindings: [{ id: "binding:x", kind: "sound", targetId: "track:a", sourceId: "sfx:hit" }],
      }),
    ).toThrow(/must map track/);
    expect(() =>
      parseRemakeAudioConfig({
        tracks: { a: { song: "song_0x0F6363_1" } },
        bindings: [{ id: "binding:x", kind: "sprite", targetId: "sprite:a", sourceId: "sprite:b" }],
      }),
    ).toThrow(/only kind 'sound'/);
  });
});

describe("этап 16.4: извлечение звука из sound-map", () => {
  it("строит SoundBank/MIDI и манифест из sound-map с привязкой к сценам/событиям", () => {
    const rom = buildSyntheticAudioRom();
    ws = makeTmpWorkspace();
    const outputDir = path.join(ws.root, "extracted", "dune", "sounds");
    const config = {
      soundMap: { trace: false, maxSongs: 8, maxPatchTables: 8 },
      tracks: {
        theme: { song: "song_0x006000_0", title: "Theme", patches: "bank", durationTicks: 3072 },
      },
      sfx: {
        beep: { song: "song_0x006800_0", title: "Beep", patches: "bank", durationTicks: 120 },
      },
      scenes: { title: { music: "theme" }, hud: { music: "legacyTheme" } },
      cues: { start: "beep", shot: "beep" },
      bindings: [
        { id: "binding:sound-theme", kind: "sound", targetId: "track:theme", sourceId: "track:legacyTheme" },
      ],
    };
    const result = extractRemakeAudio(rom, {
      game: "dune",
      config,
      outputDir,
      soundsConfig: SYNTH_SOUNDS as never,
    });
    expect(result.manifest.tracks).toHaveLength(1);
    expect(result.manifest.tracks[0]).toMatchObject({
      id: "theme",
      song: "song_0x006000_0",
      bankAddress: "0x006000",
      songIdNumber: 0,
      loop: true,
    });
    expect(result.manifest.tracks[0]!.midiPath).toBe("sounds/theme.mid");
    expect(fs.existsSync(path.join(outputDir, "theme.mid"))).toBe(true);
    expect(result.manifest.sfx[0]).toMatchObject({
      id: "beep",
      song: "song_0x006800_0",
      frameClock: true,
    });
    expect(result.manifest.scenes).toEqual({
      title: { music: "theme" },
      hud: { music: "legacyTheme" },
    });
    expect(result.manifest.cues).toEqual({ start: "beep", shot: "beep" });
    expect(result.manifest.bindings?.[0]).toMatchObject({
      id: "binding:sound-theme",
      targetId: "track:theme",
      sourceId: "track:legacyTheme",
    });
    expect(parseRemakeAudioManifestJson(fs.readFileSync(result.manifestPath, "utf-8"))).toEqual(
      result.manifest,
    );
    const bank = JSON.parse(fs.readFileSync(result.soundBankPath, "utf-8")) as unknown;
    const checked = validateSoundBank(bank);
    expect(checked.success).toBe(true);
    if (checked.success) {
      expect(checked.bank.songs.map((song) => song.id)).toEqual(["legacyTheme", "theme", "beep"]);
      expect(checked.bank.patchSets.map((set) => set.id)).toEqual(["bank"]);
    }
  });

  it("отклоняет неизвестные/неверные по типу песни, сцены, cues и bindings", () => {
    const rom = buildSyntheticAudioRom();
    ws = makeTmpWorkspace();
    const outputDir = path.join(ws.root, "extracted", "dune", "sounds");
    const extract = (config: Record<string, unknown>) =>
      extractRemakeAudio(rom, {
        game: "dune",
        config,
        outputDir,
        soundsConfig: SYNTH_SOUNDS as never,
      });
    expect(() =>
      extract({
        soundMap: { trace: false },
        tracks: { bad: { song: "song_0x006000_9", patches: "bank" } },
      }),
    ).toThrow(/not found in report/);
    expect(() =>
      extract({
        soundMap: { trace: false },
        tracks: { wrong: { song: "song_0x006800_0", patches: "bank" } },
      }),
    ).toThrow(/has kind 'sfx', expected 'music'/);
    expect(() =>
      extract({
        soundMap: { trace: false },
        tracks: { theme: { song: "song_0x006000_0", patches: "bank" } },
        scenes: { title: { music: "missing" } },
      }),
    ).toThrow(/title: track 'missing'/);
    expect(() =>
      extract({
        soundMap: { trace: false },
        sfx: { beep: { song: "song_0x006800_0", patches: "bank" } },
        cues: { start: "missing" },
      }),
    ).toThrow(/cues.start/);
    expect(() =>
      extract({
        soundMap: { trace: false },
        tracks: { theme: { song: "song_0x006000_0", patches: "bank" } },
        bindings: [
          { id: "binding:bad", kind: "sound", targetId: "track:missing", sourceId: "track:missing" },
        ],
      }),
    ).toThrow(/bindings/);
    expect(() =>
      extractRemakeAudio(rom, {
        game: "dune",
        config: { soundMap: { trace: false }, tracks: { theme: { song: "song_0x006000_0" } } },
        outputDir,
      }),
    ).toThrow(/requires sounds\.patches/);
    expect(() =>
      extract({
        soundMap: { trace: false },
        tracks: {
          a_b: { song: "song_0x006000_0", patches: "bank" },
          aB: { song: "song_0x006000_0", patches: "bank" },
        },
      }),
    ).toThrow(/same MIDI file/);
  });

  it.skipIf(!fs.existsSync(DUNE_PATH))(
    "Dune: боевые треки и SFX из sound-map извлекаются и привязываются к сценам",
    () => {
      const rom = fs.readFileSync(DUNE_PATH);
      const duneConfig = JSON.parse(
        fs.readFileSync(path.resolve("workspace/games-configs/dune.json"), "utf-8"),
      ) as {
        sounds: Record<string, unknown>;
        remake: { audio: unknown };
      };
      ws = makeTmpWorkspace();
      const outputDir = path.join(ws.root, "extracted", "dune", "sounds");
      // Отчёт sound-map считается один раз для скорости: тот же снимок передаётся экстрактору.
      const report = analyzeRomSoundMap(rom, { trace: false, maxSongs: 256, maxPatchTables: 32 }).report;
      const result = extractRemakeAudio(rom, {
        game: "dune",
        config: duneConfig.remake.audio,
        outputDir,
        soundsConfig: duneConfig.sounds as never,
        soundMap: report,
      });
      expect(result.manifest.tracks.map((track) => track.id)).toEqual([
        "missionTheme",
        "combatTheme",
        "victoryTheme",
        "defeatTheme",
      ]);
      expect(result.manifest.sfx).toHaveLength(8);
      expect(result.manifest.scenes.hud).toEqual({ music: "combatTheme" });
      expect(result.manifest.cues).toEqual({
        start: "sfxConfirm",
        shot: "sfxAttack",
        hit: "sfxHit",
        enemyDown: "sfxExplosion",
        victory: "sfxUnitReady",
        defeat: "sfxCancel",
      });
      expect(result.midiPaths).toHaveLength(4);
      const bank = JSON.parse(fs.readFileSync(result.soundBankPath, "utf-8")) as {
        songs: Array<{ id: string; kind: string }>;
      };
      expect(bank.songs.some((song) => song.id === "mainTheme" && song.kind === "music")).toBe(true);
      expect(bank.songs.some((song) => song.id === "combatTheme" && song.kind === "music")).toBe(true);
      expect(bank.songs.some((song) => song.id === "sfxAttack" && song.kind === "sfx")).toBe(true);
    },
    120_000,
  );
});

function writeSyntheticAudioExtraction(root: string): void {
  const soundBank = {
    schemaVersion: 2,
    game: "dune",
    patchSets: [{ id: "main", patches: [] }],
    songs: [
      { id: "newTrack", title: "New Track", kind: "music", patchSet: "main", durationSeconds: 1, loop: true },
      { id: "altTrack", title: "Alt Track", kind: "music", patchSet: "main", durationSeconds: 1, loop: true },
      { id: "newSfx", kind: "sfx", patchSet: "main", durationSeconds: 0.5, loop: false },
    ],
    warnings: [],
  };
  writeExtracted(root, "dune/sounds/sound_bank.json", JSON.stringify(soundBank));
  writeExtracted(root, "dune/sounds/new_track.mid", Buffer.from("MThd-new-track"));
  writeExtracted(root, "dune/sounds/alt_track.mid", Buffer.from("MThd-alt-track"));
  writeExtracted(
    root,
    "dune/sounds/remake_audio.json",
    JSON.stringify({
      schemaVersion: 1,
      format: "remake-audio",
      game: "dune",
      soundMap: { driver: "GEMS", songCount: 3, musicSongCount: 2, sfxSongCount: 1 },
      tracks: [
        {
          id: "newTrack",
          title: "New Track",
          song: "song_0x0F6363_1",
          bankAddress: "0x0F6363",
          songIdNumber: 1,
          durationTicks: 3072,
          durationSeconds: 1,
          loop: true,
          midiPath: "sounds/new_track.mid",
        },
        {
          id: "altTrack",
          title: "Alt Track",
          song: "song_0x0F6363_2",
          bankAddress: "0x0F6363",
          songIdNumber: 2,
          durationTicks: 3072,
          durationSeconds: 1,
          loop: true,
          midiPath: "sounds/alt_track.mid",
        },
      ],
      sfx: [
        {
          id: "newSfx",
          song: "song_0x0F6363_20",
          bankAddress: "0x0F6363",
          songIdNumber: 20,
          durationTicks: 120,
          durationSeconds: 0.5,
          frameClock: true,
          loop: false,
        },
      ],
      scenes: { title: { music: "newTrack" }, mission: { music: "altTrack" } },
      cues: { start: "newSfx" },
      bindings: [
        { id: "binding:sound-swap", kind: "sound", targetId: "track:newTrack", sourceId: "track:altTrack" },
      ],
      warnings: [],
    }),
  );
}

describe("этап 16.4: Builder, Runtime и bindings", () => {
  it("экспортирует звук из манифеста в pack.audio, сцены, cues и bindings", async () => {
    const synthetic = await setupSyntheticWorkspace("dune", { withNative: false });
    ws = synthetic.ws;
    writeSyntheticAudioExtraction(ws.root);
    const exported = await exportRemakePack({ workspaceRoot: ws.root, game: "dune" });
    const pack = exported.pack;
    expect(pack.audio.tracks.find((track) => track.id === "newTrack")).toMatchObject({
      format: "midi",
      durationSeconds: 1,
      loop: true,
    });
    expect(pack.audio.tracks.find((track) => track.id === "altTrack")?.format).toBe("midi");
    expect(pack.audio.sfx.some((event) => event.id === "newSfx")).toBe(true);
    expect(pack.audio.soundBank).toBe("assets/sounds/sound_bank.json");
    expect(pack.audio.cues).toEqual({ start: "newSfx" });
    expect(pack.scenes.find((scene) => scene.id === "title")?.music).toBe("newTrack");
    expect(pack.scenes.find((scene) => scene.id === "mission")?.music).toBe("altTrack");
    expect(pack.bindings).toEqual([
      expect.objectContaining({
        id: "binding:sound-swap",
        kind: "sound",
        targetId: "track:newTrack",
        sourceId: "track:altTrack",
      }),
    ]);
    expect(exported.basePack.markup.bindings.some((b) => b.id === "binding:sound-swap")).toBe(true);

    const levelAssets = new Map();
    for (const level of pack.levels) {
      const levelAbs = path.join(exported.absoluteRemakeDir, ...level.asset.split("/"));
      levelAssets.set(level.id, parseLevel(JSON.parse(fs.readFileSync(levelAbs, "utf-8"))));
    }
    const slice = createGenericSlice({ pack, gameplay: null, levelAssets });
    expect(slice.audio).toMatchObject({
      titleMusic: "newTrack",
      levelMusic: "altTrack",
      startSfx: "newSfx",
    });
  });

  it("Builder: предупреждает о битом/чужом манифесте и фильтрует неизвестные ссылки", async () => {
    const synthetic = await setupSyntheticWorkspace("dune", { withNative: false });
    ws = synthetic.ws;
    const manifestAbs = path.join(ws.root, "extracted", "dune", "sounds", "remake_audio.json");

    writeSyntheticAudioExtraction(ws.root);
    fs.writeFileSync(manifestAbs, "{broken", "utf-8");
    const broken = await exportRemakePack({ workspaceRoot: ws.root, game: "dune" });
    expect(broken.warnings.some((warning) => warning.includes("sounds.remake_audio: invalid manifest"))).toBe(
      true,
    );
    expect(broken.pack.audio.tracks.some((track) => track.id === "newTrack")).toBe(false);

    writeSyntheticAudioExtraction(ws.root);
    const manifest = JSON.parse(fs.readFileSync(manifestAbs, "utf-8")) as Record<string, unknown>;
    fs.writeFileSync(manifestAbs, JSON.stringify({ ...manifest, game: "other" }), "utf-8");
    const foreign = await exportRemakePack({ workspaceRoot: ws.root, game: "dune" });
    expect(foreign.warnings.some((warning) => warning.includes("does not match game"))).toBe(true);
    expect(foreign.pack.audio.tracks.some((track) => track.id === "newTrack")).toBe(false);

    fs.writeFileSync(
      manifestAbs,
      JSON.stringify({
        ...manifest,
        scenes: {
          title: { music: "newTrack" },
          ghost: { music: "newTrack" },
          mission: { music: "missingTrack" },
        },
        cues: { start: "newSfx", shot: "missingSfx" },
        bindings: [
          ...((manifest.bindings as unknown[]) ?? []),
          {
            id: "binding:bad",
            kind: "sound",
            targetId: "track:newTrack",
            sourceId: "track:missing",
          },
        ],
      }),
      "utf-8",
    );
    const filtered = await exportRemakePack({ workspaceRoot: ws.root, game: "dune" });
    expect(filtered.pack.scenes.find((scene) => scene.id === "title")?.music).toBe("newTrack");
    expect(filtered.pack.audio.cues).toEqual({ start: "newSfx" });
    expect(filtered.pack.bindings?.map((binding) => binding.id)).toEqual(["binding:sound-swap"]);
    for (const fragment of [
      "scene 'ghost' not found",
      "scene 'mission' references unknown track 'missingTrack'",
      "cue 'shot' references unknown sfx 'missingSfx'",
      "binding 'binding:bad' references unknown audio",
    ]) {
      expect(filtered.warnings.some((warning) => warning.includes(fragment))).toBe(true);
    }
  });

  it("generic-адаптер переносит музыку всех сцен и cues в GameSliceAudio", () => {
    const fixture = buildSyntheticRemakeFixture();
    const background = fixture.pack.scenes[0]!.background;
    const audioAsset = fixture.pack.assets.find((asset) => asset.path.endsWith(".mid"))!.path;
    const track = (id: string) => ({ id, asset: audioAsset, format: "midi" as const });
    const withAudio = parseRemakePack({
      ...fixture.pack,
      audio: {
        tracks: [
          track("mainTheme"),
          track("title"),
          track("menu"),
          track("select"),
          track("briefing"),
          track("hud"),
          track("victory"),
          track("defeat"),
        ],
        sfx: [
          { id: "start", asset: audioAsset, format: "soundbank" },
          { id: "shot", asset: audioAsset, format: "soundbank" },
          { id: "hit", asset: audioAsset, format: "soundbank" },
          { id: "down", asset: audioAsset, format: "soundbank" },
          { id: "win", asset: audioAsset, format: "soundbank" },
          { id: "lose", asset: audioAsset, format: "soundbank" },
        ],
        patches: [],
        cues: { start: "start", shot: "shot", hit: "hit", enemyDown: "down", victory: "win", defeat: "lose" },
      },
      scenes: [
        { id: "title", kind: "title", background, music: "title", sprites: [] },
        { id: "menu", kind: "menu", background, music: "menu", sprites: [] },
        { id: "select", kind: "select", background, music: "select", options: [{ id: "a", label: "A" }], sprites: [] },
        { id: "briefing", kind: "briefing", background, music: "briefing", sprites: [] },
        { id: "hud", kind: "hud", background, music: "hud", sprites: [] },
        { id: "victory", kind: "victory", background, music: "victory", sprites: [] },
        { id: "defeat", kind: "defeat", background, music: "defeat", sprites: [] },
        ...fixture.pack.scenes.filter((scene) => scene.kind === "level"),
      ],
    });
    const slice = createGenericSlice({ pack: withAudio, gameplay: null });
    expect(slice.audio).toMatchObject({
      titleMusic: "title",
      menuMusic: "menu",
      selectMusic: "select",
      briefingMusic: "briefing",
      levelMusic: "hud",
      victoryMusic: "victory",
      defeatMusic: "defeat",
      startSfx: "start",
      shotSfx: "shot",
      hitSfx: "hit",
      enemyDownSfx: "down",
      victorySfx: "win",
      defeatSfx: "lose",
    });
  });

  it("Studio: правка звука через слой bindings видна в сборке и валидирует ссылки", async () => {
    const synthetic = await setupSyntheticWorkspace("dune", { withNative: false });
    ws = synthetic.ws;
    writeSyntheticAudioExtraction(ws.root);
    const exported = await exportRemakePack({ workspaceRoot: ws.root, game: "dune" });
    const base = exported.basePack;
    const pack = exported.pack;
    const assets = new Map<string, Buffer>();
    for (const asset of base.assets) {
      const abs = path.join(exported.absoluteBaseDir, ...asset.path.split("/"));
      if (fs.existsSync(abs)) assets.set(asset.path, fs.readFileSync(abs));
    }
    expect(
      createPresentationBindings(pack.bindings).resolveTrackId("newTrack"),
    ).toBe("altTrack");

    const edited = applyStudioEdit({
      base,
      pack,
      assets,
      edit: {
        type: "binding-set",
        bindingId: "binding:sound-swap",
        kind: "sound",
        targetId: "track:newTrack",
        sourceId: "track:newTrack",
        description: "<b>x</b>",
      },
    });
    expect(edited.layerId).toBe("layer:studio-bindings");
    expect(edited.layerKind).toBe("bindings");
    expect(edited.project.layers.find((layer) => layer.id === "layer:studio-bindings")?.kind).toBe(
      "bindings",
    );
    const preview = applyStudioProjectPreview({ base, project: edited.project, baseAssets: assets });
    expect(createPresentationBindings(preview.pack.bindings).resolveTrackId("newTrack")).toBe("newTrack");
    const assembled = assembleRemakePack({
      base,
      project: edited.project,
      baseDirAbs: exported.absoluteBaseDir,
    });
    expect(
      assembled.pack.bindings?.find((binding) => binding.id === "binding:sound-swap")?.sourceId,
    ).toBe("track:newTrack");
    const assembledPack: RemakePack = assembled.pack;

    // Новая привязка SFX создаётся тем же слоем.
    const added = applyStudioEdit({
      base,
      project: edited.project,
      pack: preview.pack,
      assets,
      edit: {
        type: "binding-set",
        bindingId: "binding:sfx-swap",
        kind: "sound",
        targetId: "sfx:newSfx",
        sourceId: "sfx:newSfx",
      },
    });
    const afterAdd = assembleRemakePack({
      base,
      project: added.project,
      baseDirAbs: exported.absoluteBaseDir,
    });
    expect(afterAdd.pack.bindings?.some((binding) => binding.id === "binding:sfx-swap")).toBe(true);

    const removed = applyStudioEdit({
      base,
      project: edited.project,
      pack,
      assets,
      edit: { type: "binding-remove", bindingId: "binding:sound-swap" },
    });
    const afterRemove = assembleRemakePack({
      base,
      project: removed.project,
      baseDirAbs: exported.absoluteBaseDir,
    });
    expect(afterRemove.pack.bindings).toBeUndefined();
    const removePreview = applyStudioProjectPreview({
      base,
      project: removed.project,
      baseAssets: assets,
    });
    expect(removePreview.pack.bindings).toBeUndefined();

    expect(() =>
      applyStudioEdit({
        base,
        pack: assembledPack,
        assets,
        edit: {
          type: "binding-set",
          bindingId: "binding:bad",
          kind: "sound",
          targetId: "track:newTrack",
          sourceId: "track:missing",
        },
      }),
    ).toThrow(StudioEditError);
    expect(() =>
      applyStudioEdit({
        base,
        pack,
        assets,
        edit: { type: "binding-remove", bindingId: "binding:missing" },
      }),
    ).toThrow(/Unknown binding/);

    // UI редактора звука показывает формы только звуковых привязок и экранирует описание.
    const session = openStudioProject(base, edited.project);
    session.addLayer({
      id: "layer:extra-sprite-bindings",
      kind: "bindings",
      name: "Sprite binding for filter test",
      changes: [
        {
          id: "change:sprite-binding",
          targetId: "binding:sprite-hint",
          op: "set",
          binding: {
            kind: "sprite",
            targetId: "sprite:missile",
            sourceId: "sprite:explosion",
            description: "<i>sprite</i>",
          },
        },
      ],
    });
    await saveStudioProject(path.join(ws.root, "extracted"), "dune", session.project);
    const workspace = await loadStudioWorkspace(path.join(ws.root, "extracted"), "dune");
    expect(workspace.snapshot.tree.data.sound.bindings.map((binding) => binding.id)).toEqual([
      "binding:sound-swap",
    ]);
    const html = renderStudioPage({ snapshot: workspace.snapshot });
    expect(html).toContain('data-edit-type="binding-set"');
    expect(html).toContain('data-edit-type="binding-remove"');
    expect(html).toContain("binding:sound-swap");
    expect(html).toContain("&lt;b&gt;x&lt;/b&gt;");
    expect(html).not.toContain("<b>x</b>");

    // binding-set принимает только звуковые привязки.
    expect(() =>
      applyStudioEdit({
        base,
        pack,
        assets,
        edit: {
          type: "binding-set",
          bindingId: "binding:bad-kind",
          kind: "sprite",
          targetId: "sprite:missile",
          sourceId: "sprite:explosion",
        } as never,
      }),
    ).toThrow();
  });

  it("Runtime: музыка фаз и SFX-cues из pack.audio привязываются к событиям", () => {
    const baseDefinition: GameSliceDefinition = {
      game: "x",
      title: "X",
      viewport: { width: 320, height: 224 },
      screenFlow: {
        start: "title",
        steps: [
          { phase: "title", sceneId: "title", accept: "menu" },
          { phase: "menu", sceneId: "menu", accept: "select" },
          { phase: "select", sceneId: "select", accept: "briefing" },
          { phase: "briefing", sceneId: "briefing", accept: "hud" },
          { phase: "hud", sceneId: "hud" },
        ],
      },
      screenOptions: [{ id: "a", label: "A" }],
      entities: { hero: { id: "hero", faction: "player" } },
      initialEntities: [{ id: "p", type: "hero", x: 16, y: 16 }],
      playerType: "hero",
      rules: { victory: "reachGoal", defeat: ["playerDead"] },
      audio: {
        titleMusic: "t",
        menuMusic: "m",
        selectMusic: "s",
        briefingMusic: "b",
        levelMusic: "l",
        victoryMusic: "v",
        defeatMusic: "d",
        startSfx: "st",
        victorySfx: "vs",
        defeatSfx: "ds",
        shotSfx: "sh",
        hitSfx: "h",
        enemyDownSfx: "e",
      },
    };
    const runtime = new GameRuntime(baseDefinition);
    const musicIds = (events: ReturnType<GameRuntime["step"]>["events"]) =>
      events.filter((event) => event.type === "music").map((event) => event.id);
    const sfxIds = (events: ReturnType<GameRuntime["step"]>["events"]) =>
      events.filter((event) => event.type === "sfx").map((event) => event.id);

    expect(musicIds(runtime.boot())).toEqual(["t"]);
    let last = runtime.step(1 / 60, INPUT_START);
    expect(last.phase).toBe("menu");
    expect(musicIds(last.events)).toEqual(["m"]);
    last = runtime.step(1 / 60, 0);
    last = runtime.step(1 / 60, INPUT_START);
    expect(last.phase).toBe("select");
    expect(musicIds(last.events)).toEqual(["s"]);
    last = runtime.step(1 / 60, 0);
    last = runtime.step(1 / 60, INPUT_START);
    expect(last.phase).toBe("briefing");
    expect(musicIds(last.events)).toEqual(["b"]);
    last = runtime.step(1 / 60, 0);
    last = runtime.step(1 / 60, INPUT_START);
    expect(last.phase).toBe("level");
    expect(musicIds(last.events)).toEqual(["l"]);
    expect(sfxIds(last.events)).toEqual(["st"]);

    // Победа (surviveMs): событие victory + victorySfx + victoryMusic.
    const victoryRuntime = new GameRuntime({
      ...baseDefinition,
      screenFlow: undefined,
      rules: { victory: "surviveMs", defeat: ["playerDead"], missionMs: 10 },
    });
    victoryRuntime.boot();
    victoryRuntime.startMission();
    const victoryStep = victoryRuntime.step(0.02, 0);
    expect(victoryStep.phase).toBe("victory");
    expect(musicIds(victoryStep.events)).toEqual(["v"]);
    expect(sfxIds(victoryStep.events)).toEqual(["vs"]);

    // Поражение по таймауту: defeatSfx + defeatMusic.
    const defeatRuntime = new GameRuntime({
      ...baseDefinition,
      screenFlow: undefined,
      rules: { victory: "reachGoal", defeat: ["timeout"], missionMs: 10 },
    });
    defeatRuntime.boot();
    defeatRuntime.startMission();
    const defeatStep = defeatRuntime.step(0.02, 0);
    expect(defeatStep.phase).toBe("gameOver");
    expect(musicIds(defeatStep.events)).toEqual(["d"]);
    expect(sfxIds(defeatStep.events)).toEqual(["ds"]);

    // Возврат по B с фазы выбора — музыка меню/титула.
    const backRuntime = new GameRuntime(baseDefinition);
    backRuntime.boot();
    backRuntime.step(1 / 60, INPUT_START);
    backRuntime.step(1 / 60, 0);
    backRuntime.step(1 / 60, INPUT_START);
    const backStep = backRuntime.step(1 / 60, INPUT_B);
    expect(backStep.phase).toBe("menu");
    expect(musicIds(backStep.events)).toEqual(["m"]);
  });

  it("Studio preview применяет Project-слой bindings поверх Base Pack", () => {
    const fixture = buildSyntheticRemakeFixture();
    const basePack = parseRemakePack(fixture.pack);
    const audioAsset = basePack.assets[0]!.path;
    const withAudio = parseRemakePack({
      ...fixture.pack,
      audio: {
        ...fixture.pack.audio,
        tracks: [
          ...fixture.pack.audio.tracks,
          { id: "trackA", asset: audioAsset, format: "midi" },
          { id: "trackB", asset: audioAsset, format: "midi" },
        ],
        sfx: [
          ...fixture.pack.audio.sfx,
          { id: "sfxA", asset: audioAsset, format: "soundbank" },
          { id: "sfxB", asset: audioAsset, format: "soundbank" },
        ],
      },
    });
    const base = buildBasePackFromRemakePack(withAudio);
    const assets = new Map<string, Buffer>();
    for (const [relPath, bytes] of fixture.assets) assets.set(relPath, Buffer.from(bytes));
    const edited = applyStudioEdit({
      base,
      pack: withAudio,
      assets,
      edit: {
        type: "binding-set",
        bindingId: "binding:svc",
        kind: "sound",
        targetId: "track:trackA",
        sourceId: "track:trackB",
      },
    });
    const preview = applyStudioProjectPreview({ base, project: edited.project, baseAssets: assets });
    expect(preview.pack.bindings).toEqual([
      expect.objectContaining({ id: "binding:svc", sourceId: "track:trackB" }),
    ]);
    expect(preview.warnings.some((warning) => warning.includes("not applied"))).toBe(false);
  });
});
