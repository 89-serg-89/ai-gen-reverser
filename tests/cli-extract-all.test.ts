import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { spawnSync } from "child_process";
import { makeTmpWorkspace, hasRadare2, ENTRY_POINT } from "./helpers/fixture-rom.js";
import { parseLiftedProgramJson } from "@ai-gen-reverser/contracts/lifted-program.js";
import { parseGeneratedRulesJson } from "@ai-gen-reverser/contracts/generated-rules.js";

const repoRoot = process.cwd();
const distEntry = path.join(repoRoot, "dist", "index.js");

let ws: ReturnType<typeof makeTmpWorkspace>;
let prev: string | undefined;

function syntheticTrack(): Buffer {
  return Buffer.from([
    0x68, 0x50, 0x61, 0x05, 0x86, 0xc6, 0x3c, 0x83, 0xc3, 0x3e, 0x40, 0x60,
  ]);
}


beforeEach(() => {
  ws = makeTmpWorkspace();
  prev = process.env.WORKSPACE_PATH;
  process.env.WORKSPACE_PATH = ws.root;

  const rom = fs.readFileSync(ws.romPath);
  // Заглавный экран: 2 тайла, plane 2x2, палитра.
  const tiles = Buffer.alloc(64);
  for (let y = 0; y < 8; y++) {
    tiles[y * 4] = 0x11;
    tiles[y * 4 + 1] = 0x11;
  }
  tiles.fill(0x22, 32, 64);
  tiles.copy(rom, 0x4000);
  rom.writeUInt16BE(0x0000, 0x5000);
  rom.writeUInt16BE(0x0001, 0x5002);
  rom.writeUInt16BE(0x0000, 0x5004);
  rom.writeUInt16BE(0x0001, 0x5006);
  rom.writeUInt16BE(0x0000, 0x6000);
  rom.writeUInt16BE(0x000e, 0x6002);
  // Синтетический GEMS Z80-драйвер и 68k-копировщик.
  Buffer.from([0xf3, 0xed, 0x56, 0x31, 0x20, 0x1b, 0xc3, 0xc3, 0x08]).copy(rom, 0x7000);
  Buffer.from([0x21, 0x00, 0x40, 0x32, 0x00, 0x40, 0x21, 0x11, 0x7f]).copy(rom, 0x7020);
  Buffer.from([0x41, 0xf9, 0x00, 0x00, 0x70, 0x00, 0x43, 0xf9, 0x00, 0x00, 0x71, 0x00]).copy(rom, 0x1200);
  Buffer.from([0x43, 0xf9, 0x00, 0xa0, 0x00, 0x00]).copy(rom, 0x120c);
  // Банк песни в 0x8000.
  rom.writeUInt16LE(2, 0x8000);
  rom.writeUInt8(1, 0x8002);
  rom.writeUInt16LE(5, 0x8003);
  syntheticTrack().copy(rom, 0x8005);
  // Спрайт: 1 тайл в 0x9000, палитра в 0x9100, SAT в 0x9200.
  const spriteTiles = Buffer.alloc(32);
  spriteTiles.fill(0x11);
  spriteTiles.copy(rom, 0x9000);
  rom.writeUInt16BE(0x0000, 0x9100);
  rom.writeUInt16BE(0x000e, 0x9102);
  rom.writeUInt16BE(128, 0x9200);
  rom.writeUInt16BE(0x0000, 0x9202);
  rom.writeUInt16BE(0x0000, 0x9204);
  rom.writeUInt16BE(128, 0x9206);
  fs.writeFileSync(ws.romPath, rom);

  const configDir = path.join(ws.root, "games-configs");
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(
    path.join(configDir, "test-all.json"),
    JSON.stringify({
      id: "test-all",
      name: "Test All",
      romFile: "test.gen",
      soundDriver: "GEMS",
      knownCompression: [],
      sounds: {
        z80Driver: { address: "0x7000", size: 256 },
        music: {
          mainTheme: { title: "Test Theme", bankAddress: "0x8000", songId: 0, durationTicks: 100 },
        },
      },
      graphics: {
        titleScreen: {
          tiles: { address: "0x4000", format: "none", count: 2 },
          planes: [{ address: "0x5000", format: "none", width: 2, height: 2 }],
          paletteSegments: [{ address: "0x6000", paletteCount: 1 }],
          viewport: { widthTiles: 2, heightTiles: 2 },
        },
        sprites: {
          unit: {
            tiles: { address: "0x9000", format: "none", count: 1 },
            paletteSegments: [{ address: "0x9100", paletteCount: 1 }],
            source: {
              type: "definitions",
              entries: [{ tile: 0, widthTiles: 1, heightTiles: 1, paletteLine: 0 }],
            },
            animations: { idle: { frames: [{ index: 0, durationMs: 100 }] } },
          },
        },
      },
      logic: {
        functions: {
          mainEntry: {
            address: `0x${ENTRY_POINT.toString(16)}`,
            instructionCount: 3,
            description: "Точка входа тестовой фикстуры.",
          },
        },
      },
      remake: {
        sceneSprites: [
          { sprite: "unit", animation: "idle", x: 10, y: 20, layer: "front", zIndex: 1, playing: true },
        ],
      },
    }),
  );
});

afterEach(() => {
  ws.cleanup();
  prev === undefined ? delete process.env.WORKSPACE_PATH : (process.env.WORKSPACE_PATH = prev);
});

describe("CLI smoke: extract-all / play", () => {
  it("extract-all требует ROM, а play сообщает об отсутствии извлечённой игры", () => {
    const noRom = spawnSync(process.execPath, [distEntry, "extract-all"], {
      cwd: repoRoot,
      env: { ...process.env, WORKSPACE_PATH: ws.root, OPENAI_API_KEY: "" },
      encoding: "utf-8",
    });
    expect(noRom.status).toBe(1);
    expect(noRom.stderr).toMatch(/ROM path is required/);

    const playMissing = spawnSync(process.execPath, [distEntry, "play", "nope"], {
      cwd: repoRoot,
      env: { ...process.env, WORKSPACE_PATH: ws.root },
      encoding: "utf-8",
    });
    expect(playMissing.status).toBe(1);
    expect(playMissing.stderr).toMatch(/Play failed/);
  });

  it("extract-all продолжает спрайты и экспорт пака при недоступной опциональной логике (без r2) и завершается кодом 0", () => {
    const run = spawnSync(process.execPath, [distEntry, "extract-all", ws.romPath], {
      cwd: repoRoot,
      env: { ...process.env, WORKSPACE_PATH: ws.root, OPENAI_API_KEY: "" },
      encoding: "utf-8",
    });
    expect(run.status, run.stderr).toBe(0);
    expect(run.stderr).toContain("Full reverse optional sections incomplete");
    expect(run.stderr).not.toContain("Extract all completed with errors");
    expect(run.stdout).toContain("Extract all completed");
    expect(run.stdout).toContain("Title screen: workspace/extracted/test-all/graphics/title_screen.png");
    expect(run.stdout).toContain("Sprite atlas saved: workspace/extracted/test-all/graphics/sprites/unit.png");
    expect(run.stdout).toContain("Remake pack: workspace/extracted/test-all/remake/pack.json");

    const base = path.join(ws.root, "extracted", "test-all");
    expect(fs.existsSync(path.join(base, "graphics", "sprites", "unit.png"))).toBe(true);
    expect(fs.existsSync(path.join(base, "remake", "pack.json"))).toBe(true);
    expect(run.stdout).toContain("Native core manifest: workspace/extracted/test-all/core/native-core.json");
    const coreManifest = JSON.parse(fs.readFileSync(path.join(base, "core", "native-core.json"), "utf-8"));
    expect(coreManifest.functions.length).toBeGreaterThanOrEqual(1);
    expect(coreManifest.functions[0].entryAddress).toBe(ENTRY_POINT);
    expect(fs.existsSync(path.join(base, "core", coreManifest.functions[0].wasmFile))).toBe(true);
    expect(run.stdout).toContain("Lifted program saved: workspace/extracted/test-all/lifted/lifted-program.json");
    expect(run.stdout).toContain("Generated rules saved: workspace/extracted/test-all/gameplay/generated-rules.json");
    const generatedReportPath = path.join(base, "gameplay", "generated-rules.json");
    const generatedGameplayPath = path.join(base, "gameplay", "gameplay.json");
    expect(fs.existsSync(generatedReportPath)).toBe(true);
    expect(fs.existsSync(generatedGameplayPath)).toBe(true);
    const generated = parseGeneratedRulesJson(fs.readFileSync(generatedReportPath, "utf-8"));
    expect(generated.game).toBe("test-all");
    expect(generated.gameplay.entities.player.faction).toBe("player");
    expect(generated.rules.some((rule) => rule.kind === "subsystem")).toBe(true);
    expect(JSON.parse(fs.readFileSync(generatedGameplayPath, "utf-8"))).toEqual(generated.gameplay);
    const firstGeneratedJson = fs.readFileSync(generatedReportPath, "utf-8");
    const repeat = spawnSync(process.execPath, [distEntry, "extract-all", ws.romPath], {
      cwd: repoRoot,
      env: { ...process.env, WORKSPACE_PATH: ws.root, OPENAI_API_KEY: "" },
      encoding: "utf-8",
    });
    expect(repeat.status, repeat.stderr).toBe(0);
    expect(repeat.stderr).toContain("Full reverse optional sections incomplete");
    // Повторный extract-all идемпотентен: собственный автогенерат не становится ручным патчем.
    expect(fs.readFileSync(generatedReportPath, "utf-8")).toBe(firstGeneratedJson);
    expect(fs.readFileSync(generatedGameplayPath, "utf-8")).toBe(JSON.stringify(generated.gameplay, null, 2) + "\n");
    const liftedPath = path.join(base, "lifted", "lifted-program.json");
    expect(fs.existsSync(liftedPath)).toBe(true);
    const lifted = parseLiftedProgramJson(fs.readFileSync(liftedPath, "utf-8"));
    expect(lifted.source.functionCount).toBeGreaterThanOrEqual(1);
    expect(lifted.sources.markup).toBe(true);
    for (const file of lifted.files) {
      expect(fs.existsSync(path.join(path.dirname(liftedPath), file.path))).toBe(true);
    }
    const pack = JSON.parse(fs.readFileSync(path.join(base, "remake", "pack.json"), "utf-8"));
    expect(pack.sprites).toHaveLength(1);
    expect(pack.scenes[0].sprites).toHaveLength(1);
  });

  it("extract-all возвращает код 1 при отказе обязательной графики (заглавный экран)", () => {
    const configPath = path.join(ws.root, "games-configs", "test-all.json");
    const config = JSON.parse(fs.readFileSync(configPath, "utf-8")) as {
      graphics: { titleScreen: { tiles: { address: string } } };
    };
    config.graphics.titleScreen.tiles.address = "0x7F000";
    fs.writeFileSync(configPath, JSON.stringify(config));
    const run = spawnSync(process.execPath, [distEntry, "extract-all", ws.romPath], {
      cwd: repoRoot,
      env: { ...process.env, WORKSPACE_PATH: ws.root, OPENAI_API_KEY: "" },
      encoding: "utf-8",
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("Full reverse graphics failed");
    expect(run.stderr).toContain("Extract all completed with errors");
  });
});

describe.skipIf(!hasRadare2())("CLI smoke: extract-all + r2 (фикстура)", () => {
  it("одной командой извлекает графику, спрайты, звук, логику и экспортирует Remake Pack", () => {
    const run = spawnSync(process.execPath, [distEntry, "extract-all", ws.romPath], {
      cwd: repoRoot,
      env: { ...process.env, WORKSPACE_PATH: ws.root, OPENAI_API_KEY: "" },
      encoding: "utf-8",
    });
    expect(run.status, run.stderr).toBe(0);
    expect(run.stderr).toBe("");
    expect(run.stdout).toContain("Title screen: workspace/extracted/test-all/graphics/title_screen.png");
    expect(run.stdout).toContain("Sound driver: GEMS (high confidence)");
    expect(run.stdout).toContain("MIDI saved: workspace/extracted/test-all/sounds/main_theme.mid");
    expect(run.stdout).toContain("Logic saved: workspace/extracted/test-all/logic/main_entry.ts");
    expect(run.stdout).toContain("Sprite atlas saved: workspace/extracted/test-all/graphics/sprites/unit.png");
    expect(run.stdout).toContain("Sprite metadata: workspace/extracted/test-all/graphics/sprites/unit.json");
    expect(run.stdout).toContain("Remake pack: workspace/extracted/test-all/remake/pack.json");
    expect(run.stdout).toContain("Extract all completed");

    const base = path.join(ws.root, "extracted", "test-all");
    for (const rel of [
      "header.md",
      "report.md",
      "manifest.json",
      "graphics/title_screen.png",
      "graphics/palette.json",
      "graphics/sprites/unit.png",
      "graphics/sprites/unit.json",
      "sounds/driver.json",
      "sounds/main_theme.mid",
      "logic/main_entry.ts",
      "remake/pack.json",
      "remake/assets/sprites/unit.png",
      "remake/assets/sprites/unit.json",
    ]) {
      expect(fs.existsSync(path.join(base, rel)), rel).toBe(true);
    }

    const pack = JSON.parse(fs.readFileSync(path.join(base, "remake", "pack.json"), "utf-8"));
    expect(pack.schemaVersion).toBe(1);
    expect(pack.game).toBe("test-all");
    expect(pack.sprites).toHaveLength(1);
    expect(pack.sprites[0].id).toBe("unit");
    expect(pack.scenes[0].sprites).toHaveLength(1);
    expect(pack.scenes[0].sprites[0].spriteId).toBe("unit");
  });
});
