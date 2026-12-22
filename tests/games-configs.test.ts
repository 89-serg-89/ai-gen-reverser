import { describe, it, expect } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { validateSceneConfig } from "@ai-gen-reverser/extractor/agents/asset-hunter-agent.js";
import { validateSpriteConfigs } from "@ai-gen-reverser/extractor/tools/sprite-extractor-tool.js";
import { validateLevelConfigs } from "@ai-gen-reverser/extractor/tools/level-extractor-tool.js";
import { parseAddress } from "@ai-gen-reverser/extractor/core/gfx.js";
import { REPO_WORKSPACE } from "./helpers/fixture-rom.js";

const CONFIG_DIR = path.join(REPO_WORKSPACE, "games-configs");

describe("workspace/games-configs: валидация конфигов игр", () => {
  const files = fs.readdirSync(CONFIG_DIR).filter((name) => name.endsWith(".json"));

  it("находит конфиги игр", () => {
    expect(files.length).toBeGreaterThan(0);
  });

  for (const file of files) {
    it(`${file}: graphics.titleScreen и sounds.z80Driver валидны`, () => {
      const raw = JSON.parse(fs.readFileSync(path.join(CONFIG_DIR, file), "utf-8")) as Record<string, unknown>;
      expect(typeof raw.id).toBe("string");
      expect(typeof raw.romFile).toBe("string");
      expect((raw.romFile as string).length).toBeGreaterThan(0);
      expect(["GEMS", "SMPS", "custom"]).toContain(raw.soundDriver);

      const graphics = raw.graphics as Record<string, unknown> | undefined;
      if (graphics?.titleScreen !== undefined) {
        expect(() => validateSceneConfig(graphics.titleScreen)).not.toThrow();
      }
      if (graphics?.sprites !== undefined) {
        expect(() => validateSpriteConfigs(graphics.sprites)).not.toThrow();
      }
      if (raw.levels !== undefined) {
        expect(() => validateLevelConfigs(raw.levels)).not.toThrow();
      }

      const sounds = raw.sounds as Record<string, unknown> | undefined;
      const driver = sounds?.z80Driver as Record<string, unknown> | undefined;
      if (driver !== undefined) {
        const address = parseAddress(driver.address, "sounds.z80Driver.address");
        expect(address).toBeGreaterThanOrEqual(0);
        if (driver.size !== undefined) {
          expect(Number.isInteger(driver.size)).toBe(true);
          expect(driver.size as number).toBeGreaterThanOrEqual(0x20);
          expect(driver.size as number).toBeLessThanOrEqual(0x2000);
        }
        if (driver.compression !== undefined) {
          expect(driver.compression).toBe("kosinski");
        }
      }
    });
  }
});
