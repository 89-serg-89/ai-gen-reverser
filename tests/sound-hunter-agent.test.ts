import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as path from "path";
import {
  SoundHunterAgent,
  extractMusicJsonObject,
  toSnakeCase,
  validateMusicTracksConfig,
} from "@ai-gen-reverser/extractor/agents/sound-hunter-agent.js";
import { AssetHunterAgent } from "@ai-gen-reverser/extractor/agents/asset-hunter-agent.js";
import { RomInspectorAgent } from "@ai-gen-reverser/extractor/agents/rom-inspector-agent.js";
import { sharedContext } from "@ai-gen-reverser/extractor/core/shared-context.js";
import { LLMProvider, LLMResponse } from "@ai-gen-reverser/extractor/core/llm-provider.js";
import { Message, Tool } from "@ai-gen-reverser/contracts/types.js";
import { DUNE_PATH, REPO_WORKSPACE, makeTmpWorkspace } from "./helpers/fixture-rom.js";

let ws: ReturnType<typeof makeTmpWorkspace>;
let prev: string | undefined;

beforeEach(() => {
  ws = makeTmpWorkspace();
  prev = process.env.WORKSPACE_PATH;
  process.env.WORKSPACE_PATH = ws.root;
  sharedContext.reset();
});

afterEach(() => {
  ws.cleanup();
  sharedContext.reset();
  prev === undefined ? delete process.env.WORKSPACE_PATH : (process.env.WORKSPACE_PATH = prev);
});

function syntheticTrack(): Buffer {
  return Buffer.from([
    0x68, 0x50, // tempo = 0x50
    0x61, 0x05, // instrument 5
    0x86, 0xc6, 0x3c, // gate 6, delay 6, note 0x3c (pitch 72)
    0x83, 0xc3, 0x3e, 0x40, // gate 3, delay 3, notes 0x3e, 0x40
    0x60, // stop
  ]);
}

function buildSongBank(rom: Buffer, base: number, songs: Buffer[][]): void {
  const songCount = songs.length;
  const table: number[] = [];
  const parts: Buffer[] = [];
  let offset = songCount * 2;

  for (const tracks of songs) {
    const headerOffset = offset;
    table.push(headerOffset);
    const header = Buffer.alloc(1 + tracks.length * 2);
    header[0] = tracks.length;
    let trackOffset = headerOffset + header.length;
    for (let i = 0; i < tracks.length; i++) {
      header.writeUInt16LE(trackOffset, 1 + i * 2);
      trackOffset += tracks[i].length;
    }
    parts.push(header, ...tracks);
    offset += header.length + tracks.reduce((sum, track) => sum + track.length, 0);
  }

  for (let i = 0; i < table.length; i++) rom.writeUInt16LE(table[i], base + i * 2);
  let cursor = base + songCount * 2;
  for (const part of parts) {
    part.copy(rom, cursor);
    cursor += part.length;
  }
}

function prepareMusicRom(): void {
  const rom = fs.readFileSync(ws.romPath);
  buildSongBank(rom, 0x8000, [[syntheticTrack()]]);
  buildSongBank(rom, 0x8100, [[syntheticTrack()]]);
  fs.writeFileSync(ws.romPath, rom);
}

function writeGameConfig(config: Record<string, unknown>): void {
  const configDir = path.join(ws.root, "games-configs");
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, "test-game.json"), JSON.stringify(config));
}

function prepareSoundFixture(): void {
  prepareMusicRom();
  writeGameConfig({
    id: "test-game",
    name: "Test Game",
    romFile: "test.gen",
    soundDriver: "GEMS",
    knownCompression: [],
    sounds: {
      music: {
        mainTheme: { title: "Test Main Theme", bankAddress: "0x8000", songId: 0, durationTicks: 100 },
        missionTheme: { bankAddress: "0x8100", songId: 0, durationTicks: 100 },
      },
    },
  });
}

describe("SoundHunterAgent: детерминированный пайплайн", () => {
  it("извлекает все треки sounds.music в MIDI и регистрирует ассеты", async () => {
    prepareSoundFixture();
    const result = await new SoundHunterAgent().huntSounds(ws.romPath);

    expect(result.game).toBe("test-game");
    expect(result.source).toBe("config");
    expect(result.tracks).toHaveLength(2);
    expect(result.tracks.map((t) => t.key)).toEqual(["mainTheme", "missionTheme"]);
    expect(result.tracks[0]).toMatchObject({
      title: "Test Main Theme",
      bankAddress: "0x008000",
      songId: 0,
      midiPath: "extracted/test-game/sounds/main_theme.mid",
      trackCount: 1,
      noteCount: 3,
    });
    expect(result.tracks[1].midiPath).toBe("extracted/test-game/sounds/mission_theme.mid");

    for (const track of result.tracks) {
      const file = path.join(ws.root, track.midiPath);
      expect(fs.existsSync(file)).toBe(true);
      const midi = fs.readFileSync(file);
      expect(midi.subarray(0, 4).toString("ascii")).toBe("MThd");
    }

    const assets = sharedContext.getExtractedAssets();
    expect(assets).toHaveLength(2);
    expect(assets.every((a) => a.type === "sound" && a.format === "midi")).toBe(true);
    expect(assets.map((a) => a.path)).toEqual(result.tracks.map((t) => t.midiPath));
  });

  it("извлекает только запрошенный trackKey и доступен через AssetHunterAgent.huntSounds", async () => {
    prepareSoundFixture();
    const result = await new AssetHunterAgent().huntSounds(ws.romPath, { trackKey: "missionTheme" });

    expect(result.tracks).toHaveLength(1);
    expect(result.tracks[0].key).toBe("missionTheme");
    expect(fs.existsSync(path.join(ws.root, "extracted/test-game/sounds/mission_theme.mid"))).toBe(true);
    expect(fs.existsSync(path.join(ws.root, "extracted/test-game/sounds/main_theme.mid"))).toBe(false);

    await expect(
      new SoundHunterAgent().huntSounds(ws.romPath, { trackKey: "unknownTrack" }),
    ).rejects.toThrow(/sounds\.music\.unknownTrack/);
  });

  it("без sounds.music и LLM бросает понятную ошибку, ничего не создавая", async () => {
    await expect(
      new SoundHunterAgent({ llmUnavailableReason: "OPENAI_API_KEY is not set" }).huntSounds(ws.romPath),
    ).rejects.toThrow(/sounds\.music.*OPENAI_API_KEY is not set/);
    expect(fs.existsSync(path.join(ws.root, "extracted", "test-rom-domestic", "sounds"))).toBe(false);
  });

  it("валидирует sounds.music из конфига схемой до конвертации и не создаёт файлов", async () => {
    prepareMusicRom();
    writeGameConfig({
      id: "test-game",
      name: "Test Game",
      romFile: "test.gen",
      soundDriver: "GEMS",
      knownCompression: [],
      sounds: {
        music: {
          mainTheme: { bankAddress: "zzz", songId: 0 },
        },
      },
    });
    await expect(new SoundHunterAgent().huntSounds(ws.romPath)).rejects.toThrow(
      /Invalid sounds\.music.*Invalid MusicTracksConfig/i,
    );
    expect(fs.existsSync(path.join(ws.root, "extracted", "test-game", "sounds"))).toBe(false);
    expect(sharedContext.getExtractedAssets()).toHaveLength(0);
  });

  it("отклоняет коллизию snake_case-ключей без частичной записи", async () => {
    prepareSoundFixture();
    const configPath = path.join(ws.root, "games-configs", "test-game.json");
    const config = JSON.parse(fs.readFileSync(configPath, "utf-8"));
    config.sounds.music.main_theme = { bankAddress: "0x8100", songId: 0, durationTicks: 100 };
    fs.writeFileSync(configPath, JSON.stringify(config));

    await expect(new SoundHunterAgent().huntSounds(ws.romPath)).rejects.toThrow(/same MIDI file 'main_theme\.mid'/);
    expect(fs.existsSync(path.join(ws.root, "extracted", "test-game", "sounds"))).toBe(false);
    expect(sharedContext.getExtractedAssets()).toHaveLength(0);
  });

  it("не оставляет частичных файлов и ассетов при ошибке на втором треке", async () => {
    prepareMusicRom();
    writeGameConfig({
      id: "test-game",
      name: "Test Game",
      romFile: "test.gen",
      soundDriver: "GEMS",
      knownCompression: [],
      sounds: {
        music: {
          mainTheme: { bankAddress: "0x8000", songId: 0, durationTicks: 100 },
          brokenTheme: { bankAddress: "0x9000", songId: 0, durationTicks: 100 },
        },
      },
    });
    await expect(new SoundHunterAgent().huntSounds(ws.romPath)).rejects.toThrow(
      /Failed to convert sound track 'brokenTheme'/,
    );
    expect(fs.existsSync(path.join(ws.root, "extracted", "test-game", "sounds"))).toBe(false);
    expect(sharedContext.getExtractedAssets()).toHaveLength(0);
  });

  it("защищается от прототипных ключей trackKey", async () => {
    prepareSoundFixture();
    for (const key of ["toString", "constructor", "__proto__"]) {
      await expect(new SoundHunterAgent().huntSounds(ws.romPath, { trackKey: key })).rejects.toThrow(
        /sounds\.music/,
      );
    }
  });

  it("игнорирует несоответствующий ROM gameConfig в sharedContext", async () => {
    prepareSoundFixture();
    const otherRom = path.join(ws.root, "roms", "other.gen");
    fs.copyFileSync(ws.romPath, otherRom);
    await new RomInspectorAgent().inspect(otherRom);

    sharedContext.setGameConfig({
      id: "test-game",
      name: "Test Game",
      romFile: "test.gen",
      soundDriver: "GEMS",
      knownCompression: [],
      sounds: {
        music: { mainTheme: { bankAddress: "0x8000", songId: 0, durationTicks: 100 } },
      },
    });
    await expect(new SoundHunterAgent().huntSounds(otherRom)).rejects.toThrow(/sounds\.music/);
    expect(fs.existsSync(path.join(ws.root, "extracted", "test-rom-domestic", "sounds"))).toBe(false);
  });
});

describe("SoundHunterAgent: LLM-ветка", () => {
  it("валидный ответ после невалидного извлекает MIDI, невалидный повторяется с feedback", async () => {
    prepareMusicRom();
    const prompts: string[] = [];
    const responses = [
      "{}",
      JSON.stringify({
        tracks: {
          mainTheme: { title: "Found Theme", bankAddress: "0x8000", songId: 0, durationTicks: 100 },
        },
      }),
    ];
    let call = 0;
    const llm: LLMProvider = {
      async chat(messages: Message[], _tools?: Tool[]): Promise<LLMResponse> {
        prompts.push(messages[messages.length - 1].content);
        return { content: responses[Math.min(call++, responses.length - 1)], finishReason: "stop" };
      },
    };

    const result = await new SoundHunterAgent({ llm }).huntSounds(ws.romPath);
    expect(result.game).toBe("test-rom-domestic");
    expect(result.source).toBe("llm");
    expect(result.tracks).toHaveLength(1);
    expect(result.tracks[0]).toMatchObject({
      key: "mainTheme",
      midiPath: "extracted/test-rom-domestic/sounds/main_theme.mid",
      trackCount: 1,
      noteCount: 3,
    });
    expect(call).toBe(2);
    expect(prompts[1]).toMatch(/не прошёл валидацию/i);
    expect(fs.existsSync(path.join(ws.root, result.tracks[0].midiPath))).toBe(true);
  });

  it("повторяет попытку, если найденный LLM банк не парсится как песня", async () => {
    prepareMusicRom();
    const prompts: string[] = [];
    const responses = [
      JSON.stringify({
        tracks: { mainTheme: { bankAddress: "0x9000", songId: 0, durationTicks: 100 } },
      }),
      JSON.stringify({
        tracks: { mainTheme: { bankAddress: "0x8000", songId: 0, durationTicks: 100 } },
      }),
    ];
    let call = 0;
    const llm: LLMProvider = {
      async chat(messages: Message[]): Promise<LLMResponse> {
        prompts.push(messages[messages.length - 1].content);
        return { content: responses[Math.min(call++, responses.length - 1)], finishReason: "stop" };
      },
    };

    const result = await new SoundHunterAgent({ llm }).huntSounds(ws.romPath, { trackKey: "mainTheme" });
    expect(result.source).toBe("llm");
    expect(result.tracks[0].bankAddress).toBe("0x008000");
    expect(call).toBe(2);
    expect(prompts[1]).toMatch(/failed validation/i);
    expect(prompts[0]).toMatch(/Requested track key: mainTheme/);
  });

  it("повторяет попытку, если LLM вернул валидно парсящийся, но бессодержательный банк", async () => {
    prepareMusicRom();
    const rom = fs.readFileSync(ws.romPath);
    // Банк парсится без исключений: 1 трек, wait 3 тика, stop, но 0 нот.
    buildSongBank(rom, 0x8200, [[Buffer.from([0xc3, 0x63, 0x60])]]);
    fs.writeFileSync(ws.romPath, rom);

    const prompts: string[] = [];
    const responses = [
      JSON.stringify({
        tracks: { mainTheme: { bankAddress: "0x8200", songId: 0, durationTicks: 100 } },
      }),
      JSON.stringify({
        tracks: { mainTheme: { bankAddress: "0x8000", songId: 0, durationTicks: 100 } },
      }),
    ];
    let call = 0;
    const llm: LLMProvider = {
      async chat(messages: Message[]): Promise<LLMResponse> {
        prompts.push(messages[messages.length - 1].content);
        return { content: responses[Math.min(call++, responses.length - 1)], finishReason: "stop" };
      },
    };

    const result = await new SoundHunterAgent({ llm }).huntSounds(ws.romPath);
    expect(result.source).toBe("llm");
    expect(result.tracks[0].bankAddress).toBe("0x008000");
    expect(result.tracks[0].noteCount).toBe(3);
    expect(call).toBe(2);
    expect(prompts[1]).toMatch(/failed validation.*no notes/i);
  });

  it("фильтрует лишние ключи LLM-ответа, когда запрошен trackKey", async () => {
    prepareMusicRom();
    const llm: LLMProvider = {
      async chat(): Promise<LLMResponse> {
        return {
          content: JSON.stringify({
            tracks: {
              mainTheme: { bankAddress: "0x8000", songId: 0, durationTicks: 100 },
              extraTheme: { bankAddress: "0x8100", songId: 0, durationTicks: 100 },
            },
          }),
          finishReason: "stop",
        };
      },
    };
    const result = await new SoundHunterAgent({ llm }).huntSounds(ws.romPath, { trackKey: "mainTheme" });
    expect(result.tracks.map((t) => t.key)).toEqual(["mainTheme"]);
    expect(fs.existsSync(path.join(ws.root, "extracted", "test-rom-domestic", "sounds", "extra_theme.mid"))).toBe(
      false,
    );
  });

  it("после двух невалидных ответов бросает понятную ошибку", async () => {
    prepareMusicRom();
    let calls = 0;
    const llm: LLMProvider = {
      async chat(): Promise<LLMResponse> {
        calls++;
        return { content: '{"tracks":{}}', finishReason: "stop" };
      },
    };
    await expect(new SoundHunterAgent({ llm }).huntSounds(ws.romPath)).rejects.toThrow(
      /LLM failed to return a valid MusicTracksConfig/i,
    );
    expect(calls).toBe(2);
    expect(fs.existsSync(path.join(ws.root, "extracted", "test-rom-domestic", "sounds"))).toBe(false);
  });
});

describe("SoundHunterAgent: валидация и утилиты", () => {
  it("validateMusicTracksConfig проверяет схему и непустой список треков", () => {
    const parsed = validateMusicTracksConfig({
      tracks: { mainTheme: { bankAddress: "0x8000", songId: 0, title: "Theme", durationTicks: 100 } },
    });
    expect(parsed.mainTheme.bankAddress).toBe("0x8000");
    expect(parsed.mainTheme.songId).toBe(0);

    const invalidCases: unknown[] = [
      null,
      {},
      { tracks: {} },
      { tracks: { mainTheme: {} } },
      { tracks: { mainTheme: { bankAddress: "zzz", songId: 0 } } },
      { tracks: { mainTheme: { bankAddress: "0x8000", songId: -1 } } },
      { tracks: { mainTheme: { bankAddress: "0x8000", songId: 0, durationTicks: 0 } } },
      { tracks: { mainTheme: { bankAddress: "0x8000", songId: 0, title: "" } } },
    ];
    for (const value of invalidCases) {
      expect(() => validateMusicTracksConfig(value)).toThrow(/Invalid MusicTracksConfig/i);
    }
  });

  it("extractMusicJsonObject и toSnakeCase обрабатывают разметку и ключи", () => {
    expect(extractMusicJsonObject('```json\n{"tracks":{"a":{}}}\n```')).toEqual({ tracks: { a: {} } });
    expect(extractMusicJsonObject('Ответ: {"tracks":{}} готово')).toEqual({ tracks: {} });
    expect(() => extractMusicJsonObject("no json")).toThrow(/does not contain a JSON object/i);
    expect(() => extractMusicJsonObject('{"tracks": }')).toThrow(/invalid JSON/i);
    expect(toSnakeCase("mainTheme")).toBe("main_theme");
    expect(toSnakeCase("Mission Theme 2")).toBe("mission_theme_2");
  });
});

describe.skipIf(!fs.existsSync(DUNE_PATH))("SoundHunterAgent на dune.gen", () => {
  beforeEach(() => {
    process.env.WORKSPACE_PATH = REPO_WORKSPACE;
    sharedContext.reset();
  });

  it("по конфигу dune.json извлекает mainTheme (6 треков, 1026 нот)", async () => {
    const result = await new SoundHunterAgent().huntSounds(DUNE_PATH);
    expect(result.game).toBe("dune");
    expect(result.source).toBe("config");
    expect(result.tracks).toHaveLength(1);
    expect(result.tracks[0]).toMatchObject({
      key: "mainTheme",
      midiPath: "extracted/dune/sounds/main_theme.mid",
      trackCount: 6,
      noteCount: 1026,
      tempoEventCount: 9,
    });
    expect(result.tracks[0].durationSeconds).toBeCloseTo(75.43, 2);
    expect(fs.existsSync(path.join(REPO_WORKSPACE, "extracted/dune/sounds/main_theme.mid"))).toBe(true);
  });
});
