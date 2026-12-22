import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { PNG } from "pngjs";
import { AssetHunterAgent } from "@ai-gen-reverser/extractor/agents/asset-hunter-agent.js";
import { sharedContext } from "@ai-gen-reverser/extractor/core/shared-context.js";
import { makeTmpWorkspace } from "./helpers/fixture-rom.js";
import {
  loadGoldenCompression,
  type CompressionGoldenSet,
} from "./helpers/compression-golden.js";

const golden = loadGoldenCompression();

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

/**
 * Не-Dune игра без LLM/r2: синтетический ROM с реальными сжатыми ассетами Sonic 1
 * (Nemesis XOR / Kosinski / Enigma) и конфигом, описанным только адресами/форматами.
 */
function prepareNonDuneRom(
  gameId: string,
  tilesOffset: number,
  tilesFormat: "nemesis" | "kosinski",
  assets: CompressionGoldenSet,
): void {
  const rom = fs.readFileSync(ws.romPath);
  assets.nemesis.compressed.copy(rom, 0x4000);
  assets.kosinski.compressed.copy(rom, 0x5000);
  assets.enigma.compressed.copy(rom, 0x6000);
  // Минимальная CRAM-палитра (4 линии по 16 цветов), не зависящая от конкретной игры.
  for (let i = 0; i < 64; i++) {
    const color = i % 16 === 1 ? 0x000e : i % 16 === 2 ? 0x00e0 : 0;
    rom.writeUInt16BE(color, 0x7000 + i * 2);
  }
  fs.writeFileSync(ws.romPath, rom);

  const configDir = path.join(ws.root, "games-configs");
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(
    path.join(configDir, `${gameId}.json`),
    JSON.stringify({
      id: gameId,
      name: "Sonic-like test game",
      romFile: "test.gen",
      soundDriver: "SMPS",
      knownCompression: ["kosinski", "nemesis", "enigma"],
      graphics: {
        titleScreen: {
          tiles: { address: `0x${tilesOffset.toString(16)}`, format: tilesFormat },
          planes: [
            {
              address: "0x6000",
              format: "enigma",
              width: 32,
              height: 41,
              offsetX: 0,
              offsetY: 0,
            },
          ],
          paletteSegments: [{ address: "0x7000", paletteCount: 4 }],
          viewport: { widthTiles: 4, heightTiles: 4 },
        },
      },
    }),
  );
}

describe("Универсальность экстракторов: не-Dune игра (Sonic 1 golden assets, без LLM/r2)", () => {
  it.skipIf(!golden)("извлекает заглавный экран с Nemesis XOR тайлами и Enigma-планом", async () => {
    prepareNonDuneRom("sonic-like-nemesis", 0x4000, "nemesis", golden!);

    const result = await new AssetHunterAgent().hunt(ws.romPath);
    expect(result.game).toBe("sonic-like-nemesis");
    expect(result.titleScreenPath).toBe("extracted/sonic-like-nemesis/graphics/title_screen.png");

    const pngPath = path.join(ws.root, result.titleScreenPath);
    const png = PNG.sync.read(fs.readFileSync(pngPath));
    expect(png.width).toBe(32);
    expect(png.height).toBe(32);

    const paletteJson = JSON.parse(fs.readFileSync(path.join(ws.root, result.palettePath), "utf-8"));
    expect(paletteJson.colorCount).toBe(64);
    expect(paletteJson.palettes).toHaveLength(4);
  });

  it.skipIf(!golden)("извлекает заглавный экран с Kosinski-тайлами и тем же Enigma-планом", async () => {
    prepareNonDuneRom("sonic-like-kosinski", 0x5000, "kosinski", golden!);

    const result = await new AssetHunterAgent().hunt(ws.romPath);
    expect(result.game).toBe("sonic-like-kosinski");
    expect(fs.existsSync(path.join(ws.root, result.titleScreenPath))).toBe(true);
    const png = PNG.sync.read(fs.readFileSync(path.join(ws.root, result.titleScreenPath)));
    expect(png.width).toBe(32);
    expect(png.height).toBe(32);
  });

  it("рендерит offset-плоскость с tileBase: рамка и пустые ячейки прозрачны", async () => {
    const rom = fs.readFileSync(ws.romPath);
    const tiles = Buffer.alloc(32 * 3);
    tiles.fill(0x11, 0, 32);
    tiles.fill(0x22, 32, 64);
    tiles.fill(0x33, 64, 96);
    tiles.copy(rom, 0x4000);
    // plane 3x1: index2 -> tile0, word0 -> пусто, index3 -> tile1
    [0x0002, 0x0000, 0x0003].forEach((w, i) => rom.writeUInt16BE(w, 0x5000 + i * 2));
    const pal = [0x0000, 0x000e, 0x00e0, 0x0e00];
    pal.forEach((w, i) => rom.writeUInt16BE(w, 0x6000 + i * 2));
    fs.writeFileSync(ws.romPath, rom);

    const configDir = path.join(ws.root, "games-configs");
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(
      path.join(configDir, "sonic-like-tilebase.json"),
      JSON.stringify({
        id: "sonic-like-tilebase",
        name: "Sonic-like tileBase test",
        romFile: "test.gen",
        soundDriver: "SMPS",
        knownCompression: ["kosinski", "nemesis", "enigma"],
        graphics: {
          titleScreen: {
            tiles: { address: "0x4000", format: "none", count: 3 },
            planes: [
              {
                address: "0x5000",
                format: "none",
                width: 3,
                height: 1,
                offsetX: -1,
                offsetY: -1,
                tileBase: 2,
              },
            ],
            paletteSegments: [{ address: "0x6000", paletteCount: 1 }],
            viewport: { widthTiles: 5, heightTiles: 2 },
          },
        },
      }),
    );

    const result = await new AssetHunterAgent().hunt(ws.romPath);
    const png = PNG.sync.read(fs.readFileSync(path.join(ws.root, result.titleScreenPath)));
    const px = (x: number, y: number) => Array.from(png.data.subarray((y * png.width + x) * 4, (y * png.width + x) * 4 + 4));
    expect(px(0, 0)).toEqual([0, 0, 0, 0]); // ряд вне плоскости
    expect(px(0, 8)).toEqual([0, 0, 0, 0]); // tx0 вне плоскости
    expect(px(8, 8)).toEqual([255, 0, 0, 255]); // tile0 (index 2 - base 2)
    expect(px(16, 8)).toEqual([0, 0, 0, 0]); // word 0 — пусто
    expect(px(24, 8)).toEqual([0, 255, 0, 255]); // tile1 (index 3 - base 2)
    expect(px(32, 8)).toEqual([0, 0, 0, 0]); // tx4 вне плоскости
  });
});
