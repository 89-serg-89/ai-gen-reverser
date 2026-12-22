import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { PNG } from "pngjs";
import { AssetHunterAgent } from "@ai-gen-reverser/extractor/agents/asset-hunter-agent.js";
import { sharedContext } from "@ai-gen-reverser/extractor/core/shared-context.js";
import { DUNE_PATH, REPO_WORKSPACE } from "./helpers/fixture-rom.js";

let prev: string | undefined;

beforeEach(() => {
  prev = process.env.WORKSPACE_PATH;
  process.env.WORKSPACE_PATH = REPO_WORKSPACE;
  sharedContext.reset();
});

afterEach(() => {
  sharedContext.reset();
  prev === undefined ? delete process.env.WORKSPACE_PATH : (process.env.WORKSPACE_PATH = prev);
});

describe.skipIf(!fs.existsSync(DUNE_PATH))("AssetHunterAgent на dune.gen", () => {
  it("извлекает заглавный экран Dune 320x224 и palette.json", async () => {
    const result = await new AssetHunterAgent().hunt(DUNE_PATH);
    expect(result.game).toBe("dune");
    expect(result.titleScreenPath).toBe("extracted/dune/graphics/title_screen.png");
    expect(result.palettePath).toBe("extracted/dune/graphics/palette.json");

    const pngPath = path.join(REPO_WORKSPACE, "extracted", "dune", "graphics", "title_screen.png");
    const palettePath = path.join(REPO_WORKSPACE, "extracted", "dune", "graphics", "palette.json");
    expect(fs.existsSync(pngPath)).toBe(true);
    expect(fs.existsSync(palettePath)).toBe(true);

    const pngBytes = fs.readFileSync(pngPath);
    const png = PNG.sync.read(pngBytes);
    expect(png.width).toBe(320);
    expect(png.height).toBe(224);
    expect(crypto.createHash("sha256").update(pngBytes).digest("hex")).toBe(
      "f0a2f3f21ae5d17fc0086f4cd9cf3f63d20c8dfd4df0c02ae4964063f5643760",
    );
    let nonBlack = 0;
    for (let i = 0; i < png.data.length; i += 4) {
      if (png.data[i] !== 0 || png.data[i + 1] !== 0 || png.data[i + 2] !== 0) nonBlack++;
    }
    expect(nonBlack).toBeGreaterThan(5000);
    const px = (x: number, y: number) => {
      const o = (y * png.width + x) * 4;
      return [png.data[o], png.data[o + 1], png.data[o + 2]];
    };
    // Выборка пикселей (offsetX/позиционирование слоёв и палитра 0 color 1)
    expect(px(160, 112)).toEqual([255, 219, 146]);
    expect(px(240, 100)).toEqual([73, 36, 0]);
    expect(px(0, 0)).toEqual([0, 0, 0]);

    const palette = JSON.parse(fs.readFileSync(palettePath, "utf-8"));
    expect(palette.colorCount).toBe(64);
    expect(palette.palettes).toHaveLength(4);
    expect(palette.palettes[0].colors[1].hex).toBe("#FFDB92");
  });
});
