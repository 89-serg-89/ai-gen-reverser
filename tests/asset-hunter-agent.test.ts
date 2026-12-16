import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { PNG } from "pngjs";
import { AssetHunterAgent } from "../src/agents/asset-hunter-agent.js";
import { sharedContext } from "../src/core/shared-context.js";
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

function prepareGraphicsFixture(): void {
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
    await expect(new AssetHunterAgent().hunt(ws.romPath)).rejects.toThrow(/graphics\.titleScreen/);
    expect(fs.existsSync(path.join(ws.root, "extracted", "test-rom-domestic", "graphics"))).toBe(false);
  });
});
