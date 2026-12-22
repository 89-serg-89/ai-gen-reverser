import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { RomInspectorAgent } from "@ai-gen-reverser/extractor/agents/rom-inspector-agent.js";
import { sharedContext } from "@ai-gen-reverser/extractor/core/shared-context.js";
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

describe("RomInspectorAgent: детерминированный inspect", () => {
  it("пишет header.md в extracted/<game>, обновляет sharedContext и использует game-config", async () => {
    const configDir = path.join(ws.root, "games-configs");
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(
      path.join(configDir, "test.json"),
      JSON.stringify({
        id: "test-game",
        name: "Test Game",
        romFile: "test.gen",
        soundDriver: "custom",
        knownCompression: [],
      }),
    );

    const agent = new RomInspectorAgent();
    const report = await agent.inspect(ws.romPath);

    const reportPath = path.join(ws.root, "extracted", "test-game", "header.md");
    expect(fs.existsSync(reportPath)).toBe(true);
    const saved = fs.readFileSync(reportPath, "utf-8");
    expect(saved).toBe(report);
    expect(saved).toContain("TEST ROM (DOMESTIC)");
    expect(saved).toContain("| Checksum (stored) | 0x0CE6 |");
    expect(saved).toContain("| Region | JUE |");

    const context = sharedContext.getContext();
    expect(context.currentGame).toBe("test-game");
    expect(context.romInfo?.name).toBe("TEST ROM (DOMESTIC)");
    expect(context.gameConfig?.id).toBe("test-game");
  });

  it("без конфига игры выбирает slug из названия ROM", async () => {
    const report = await new RomInspectorAgent().inspect(ws.romPath);
    expect(report).toContain("**Game:** test-rom-domestic");
    expect(fs.existsSync(path.join(ws.root, "extracted", "test-rom-domestic", "header.md"))).toBe(true);
    expect(sharedContext.getContext().currentGame).toBe("test-rom-domestic");
    expect(sharedContext.getContext().gameConfig).toBeUndefined();
  });

  it("бросает ошибку, если ROM не распарсился", async () => {
    fs.writeFileSync(ws.romPath, Buffer.alloc(0x10));
    await expect(new RomInspectorAgent().inspect(ws.romPath)).rejects.toThrow(/Failed to parse ROM header/);
    expect(fs.existsSync(path.join(ws.root, "extracted"))).toBe(false);
  });
});
