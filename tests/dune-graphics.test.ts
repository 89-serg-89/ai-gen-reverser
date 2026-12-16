import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { PNG } from "pngjs";
import { AssetHunterAgent } from "../src/agents/asset-hunter-agent.js";
import { sharedContext } from "../src/core/shared-context.js";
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

    const png = PNG.sync.read(fs.readFileSync(pngPath));
    expect(png.width).toBe(320);
    expect(png.height).toBe(224);
    let nonBlack = 0;
    for (let i = 0; i < png.data.length; i += 4) {
      if (png.data[i] !== 0 || png.data[i + 1] !== 0 || png.data[i + 2] !== 0) nonBlack++;
    }
    expect(nonBlack).toBeGreaterThan(5000);

    const palette = JSON.parse(fs.readFileSync(palettePath, "utf-8"));
    expect(palette.colorCount).toBe(64);
    expect(palette.palettes).toHaveLength(4);
    expect(palette.palettes[0].colors[1].hex).toBe("#FFDB92");
  });
});
