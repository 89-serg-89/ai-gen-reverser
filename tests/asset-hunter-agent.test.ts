import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { PNG } from "pngjs";
import {
  AssetHunterAgent,
  extractJsonObject,
  parseDisassemblyAnalysis,
  validateSceneConfig,
} from "@ai-gen-reverser/extractor/agents/asset-hunter-agent.js";
import { RomInspectorAgent } from "@ai-gen-reverser/extractor/agents/rom-inspector-agent.js";
import { sharedContext } from "@ai-gen-reverser/extractor/core/shared-context.js";
import { LLMProvider, LLMResponse } from "@ai-gen-reverser/extractor/core/llm-provider.js";
import { Message, Tool } from "@ai-gen-reverser/contracts/types.js";
import { makeTmpWorkspace } from "./helpers/fixture-rom.js";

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

function prepareGraphicsData(): void {
  const rom = fs.readFileSync(ws.romPath);
  const tiles = Buffer.alloc(64);
  for (let y = 0; y < 8; y++) {
    tiles[y * 4] = 0x11;
    tiles[y * 4 + 1] = 0x11;
  }
  tiles.fill(0x22, 32, 64);
  tiles.copy(rom, 0x4000);
  const plane = [0x0000, 0x0001, 0x0000, 0x0001];
  plane.forEach((w, i) => rom.writeUInt16BE(w, 0x5000 + i * 2));
  const palette = [0x0000, 0x000e, 0x00e0];
  palette.forEach((w, i) => rom.writeUInt16BE(w, 0x6000 + i * 2));
  fs.writeFileSync(ws.romPath, rom);
}

function prepareGraphicsFixture(): void {
  prepareGraphicsData();

  const configDir = path.join(ws.root, "games-configs");
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(
    path.join(configDir, "test-game.json"),
    JSON.stringify({
      id: "test-game",
      name: "Test Game",
      romFile: "test.gen",
      soundDriver: "custom",
      knownCompression: [],
      graphics: {
        titleScreen: {
          tiles: { address: "0x4000", format: "none", count: 2 },
          planes: [{ address: "0x5000", format: "none", width: 2, height: 2 }],
          paletteSegments: [{ address: "0x6000", paletteCount: 1 }],
          viewport: { widthTiles: 2, heightTiles: 2 },
        },
      },
    }),
  );
}

describe("AssetHunterAgent: детерминированный пайплайн", () => {
  it("находит заглавный экран по game-config: inspirer → palette.json + title_screen.png", async () => {
    prepareGraphicsFixture();
    const result = await new AssetHunterAgent().hunt(ws.romPath);

    expect(result.game).toBe("test-game");
    expect(result.entryAnalysis.entryPoint).toBe(0x200);
    expect(result.titleScreenPath).toBe("extracted/test-game/graphics/title_screen.png");
    expect(result.palettePath).toBe("extracted/test-game/graphics/palette.json");

    const paletteFile = path.join(ws.root, result.palettePath);
    const pngFile = path.join(ws.root, result.titleScreenPath);
    expect(fs.existsSync(paletteFile)).toBe(true);
    expect(fs.existsSync(pngFile)).toBe(true);

    const paletteJson = JSON.parse(fs.readFileSync(paletteFile, "utf-8"));
    expect(paletteJson.colorCount).toBe(16);
    expect(paletteJson.palettes[0].colors[1].hex).toBe("#FF0000");

    const png = PNG.sync.read(fs.readFileSync(pngFile));
    expect(png.width).toBe(16);
    expect(png.height).toBe(16);

    const assets = sharedContext.getExtractedAssets();
    expect(assets).toHaveLength(2);
    expect(assets.map((a) => a.path)).toEqual([result.palettePath, result.titleScreenPath]);
  });

  it("без graphics.titleScreen и LLM бросает понятную ошибку, ничего не создавая", async () => {
    await expect(
      new AssetHunterAgent({ llmUnavailableReason: "OPENAI_API_KEY is not set" }).hunt(ws.romPath),
    ).rejects.toThrow(/graphics\.titleScreen.*OPENAI_API_KEY is not set/);
    expect(fs.existsSync(path.join(ws.root, "extracted", "test-rom-domestic", "graphics"))).toBe(false);
  });

  it("очищает gameConfig при инспекции другого ROM и не использует чужой конфиг", async () => {
    prepareGraphicsFixture();
    const otherRom = path.join(ws.root, "roms", "other.gen");
    fs.copyFileSync(ws.romPath, otherRom);

    const inspector = new RomInspectorAgent();
    await inspector.inspect(ws.romPath);
    expect(sharedContext.getContext().gameConfig?.id).toBe("test-game");

    await inspector.inspect(otherRom);
    expect(sharedContext.getContext().gameConfig).toBeUndefined();
    expect(sharedContext.getContext().currentGame).toBe("test-rom-domestic");

    await expect(new AssetHunterAgent().hunt(otherRom)).rejects.toThrow(/graphics\.titleScreen/);
    expect(fs.existsSync(path.join(ws.root, "extracted", "test-rom-domestic", "graphics"))).toBe(false);
  });

  it("игнорирует несоответствующий ROM gameConfig в sharedContext", async () => {
    prepareGraphicsFixture();
    const otherRom = path.join(ws.root, "roms", "other.gen");
    fs.copyFileSync(ws.romPath, otherRom);
    await new RomInspectorAgent().inspect(otherRom);

    const staleConfig = {
      id: "test-game",
      name: "Test Game",
      romFile: "test.gen",
      soundDriver: "custom" as const,
      knownCompression: [],
      graphics: {
        titleScreen: {
          tiles: { address: "0x4000", format: "none" as const, count: 2 },
          planes: [{ address: "0x5000", format: "none" as const, width: 2, height: 2 }],
          paletteSegments: [{ address: "0x6000", paletteCount: 1 }],
          viewport: { widthTiles: 2, heightTiles: 2 },
        },
      },
    };
    sharedContext.setGameConfig(staleConfig);
    await expect(new AssetHunterAgent().hunt(otherRom)).rejects.toThrow(/graphics\.titleScreen/);
    expect(fs.existsSync(path.join(ws.root, "extracted", "test-rom-domestic", "graphics"))).toBe(false);
  });
});

describe("AssetHunterAgent: разбор вывода r2 и LLM-ветка", () => {
  it("parseDisassemblyAnalysis собирает VDP-ссылки и кандидатов ROM-адресов", () => {
    const disassembly = [
      "0x000200  4e71  nop",
      "0x000202  33fc 0000 8004  move.w #$8004, 0xc00004",
      "0x00020a  41fa 0000  lea.l 0xb293e.l, a0",
      "0x000210  207c 0000  movea.l 0xc7c72.l, a0",
      "0x000216  4eb9 0000  jsr 0x000400",
      "0x00021c  6000  bra 0x000500",
    ].join("\n");
    const analysis = parseDisassemblyAnalysis(disassembly, { entryPoint: 0x200, fileSize: 0x100000 }, 10);
    expect(analysis.disassemblyAvailable).toBe(true);
    expect(analysis.instructionCount).toBe(10);
    expect(analysis.vdpReferenceCount).toBe(1);
    expect(analysis.vdpReferences).toEqual(["0xc00004"]);
    expect(analysis.candidateDataAddresses).toEqual(["0x0b293e", "0x0c7c72", "0x000400", "0x000500"]);
  });

  it("extractJsonObject извлекает JSON из markdown-блока и текста, отклоняет мусор", () => {
    expect(extractJsonObject('```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(extractJsonObject('Вот конфиг: {"a":{"b":2}} — готово')).toEqual({ a: { b: 2 } });
    expect(() => extractJsonObject("no json here")).toThrow(/does not contain a JSON object/i);
    expect(() => extractJsonObject('{"broken": }')).toThrow(/invalid JSON/i);
  });

  it("validateSceneConfig проверяет типы, диапазоны и конфликт paletteCount/colorCount", () => {
    const valid = {
      tiles: { address: "0x4000", format: "none", count: 2 },
      planes: [{ address: "0x5000", width: 2, height: 2, offsetX: 0, offsetY: -1, transparentColor0: true }],
      paletteSegments: [{ address: 0x6000, paletteCount: 1 }],
      viewport: { widthTiles: 40, heightTiles: 28 },
    };
    const parsed = validateSceneConfig(valid);
    expect(parsed.tiles.address).toBe("0x4000");
    expect(parsed.paletteSegments[0].address).toBe(0x6000);

    const withTileBase = validateSceneConfig({
      ...valid,
      planes: [{ address: "0x5000", width: 34, height: 22, offsetX: 3, offsetY: 3, tileBase: 512 }],
    });
    expect(withTileBase.planes[0].tileBase).toBe(512);
    for (const tileBase of [-1, 2048, 1.5]) {
      expect(() =>
        validateSceneConfig({ ...valid, planes: [{ address: "0x5000", width: 2, tileBase }] }),
      ).toThrow(/Invalid TitleScreenConfig/i);
    }

    const invalidCases: unknown[] = [
      null,
      {},
      { ...valid, tiles: { address: "0x4000", count: 0 } },
      { ...valid, tiles: { address: "not-an-address" } },
      { ...valid, planes: [] },
      { ...valid, planes: [{ address: "0x5000", format: "lz4", width: 2 }] },
      { ...valid, planes: [{ address: "0x5000", width: 0 }] },
      { ...valid, paletteSegments: [] },
      { ...valid, paletteSegments: [{ address: "0x6000", paletteCount: 1, colorCount: 16 }] },
      { ...valid, viewport: { widthTiles: 999 } },
    ];
    for (const value of invalidCases) {
      expect(() => validateSceneConfig(value)).toThrow(/Invalid TitleScreenConfig/i);
    }
  });

  it("LLM-ветка: валидный ответ извлекает экран, невалидный повторяется с feedback", async () => {
    prepareGraphicsData();
    const scene = {
      tiles: { address: "0x4000", format: "none", count: 2 },
      planes: [{ address: "0x5000", format: "none", width: 2, height: 2 }],
      paletteSegments: [{ address: "0x6000", paletteCount: 1 }],
      viewport: { widthTiles: 2, heightTiles: 2 },
    };
    const prompts: string[] = [];
    const responses = ["{}", JSON.stringify(scene)];
    let call = 0;
    const llm: LLMProvider = {
      async chat(messages: Message[], _tools?: Tool[]): Promise<LLMResponse> {
        prompts.push(messages[messages.length - 1].content);
        return { content: responses[Math.min(call++, responses.length - 1)], finishReason: "stop" };
      },
    };

    const result = await new AssetHunterAgent({ llm }).hunt(ws.romPath);
    expect(result.game).toBe("test-rom-domestic");
    expect(call).toBe(2);
    expect(prompts[1]).toMatch(/не прошёл валидацию/i);
    const pngPath = path.join(ws.root, result.titleScreenPath);
    expect(fs.existsSync(pngPath)).toBe(true);
    const png = PNG.sync.read(fs.readFileSync(pngPath));
    expect(png.width).toBe(16);
    expect(png.height).toBe(16);
  });

  it("LLM-ветка: после двух невалидных ответов бросает понятную ошибку", async () => {
    prepareGraphicsData();
    let calls = 0;
    const llm: LLMProvider = {
      async chat(): Promise<LLMResponse> {
        calls++;
        return { content: '{"tiles":{}}', finishReason: "stop" };
      },
    };
    await expect(new AssetHunterAgent({ llm }).hunt(ws.romPath)).rejects.toThrow(
      /LLM failed to return a valid TitleScreenConfig/i,
    );
    expect(calls).toBe(2);
    expect(fs.existsSync(path.join(ws.root, "extracted", "test-rom-domestic", "graphics"))).toBe(false);
  });
});
