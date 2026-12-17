import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { execFileSync, spawnSync } from "child_process";
import { makeTmpWorkspace, hasRadare2, ENTRY_POINT } from "./helpers/fixture-rom.js";

const repoRoot = process.cwd();
const distEntry = path.join(repoRoot, "dist", "index.js");
const tscBin = path.join(repoRoot, "node_modules", "typescript", "bin", "tsc");

let ws: ReturnType<typeof makeTmpWorkspace>;
let prev: string | undefined;

function syntheticTrack(): Buffer {
  return Buffer.from([
    0x68, 0x50, 0x61, 0x05, 0x86, 0xc6, 0x3c, 0x83, 0xc3, 0x3e, 0x40, 0x60,
  ]);
}

beforeAll(() => {
  execFileSync(process.execPath, [tscBin, "-p", "tsconfig.json"], { cwd: repoRoot, stdio: "pipe" });
});

beforeEach(() => {
  ws = makeTmpWorkspace();
  prev = process.env.WORKSPACE_PATH;
  process.env.WORKSPACE_PATH = ws.root;

  const rom = fs.readFileSync(ws.romPath);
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
  fs.writeFileSync(ws.romPath, rom);

  const configDir = path.join(ws.root, "games-configs");
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(
    path.join(configDir, "test-game.json"),
    JSON.stringify({
      id: "test-game",
      name: "Test Game",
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
    }),
  );
});

afterEach(() => {
  ws.cleanup();
  prev === undefined ? delete process.env.WORKSPACE_PATH : (process.env.WORKSPACE_PATH = prev);
});

describe("CLI smoke: full-reverse", () => {
  it("без конфига и LLM завершается кодом 1, но сохраняет report.md с ошибками секций", () => {
    fs.rmSync(path.join(ws.root, "games-configs", "test-game.json"));
    const run = spawnSync(process.execPath, [distEntry, "full-reverse", ws.romPath], {
      cwd: repoRoot,
      env: { ...process.env, WORKSPACE_PATH: ws.root, OPENAI_API_KEY: "" },
      encoding: "utf-8",
    });
    expect(run.status).toBe(1);
    expect(run.stdout).toContain("Report: workspace/extracted/test-rom-domestic/report.md");
    expect(run.stdout).toContain("Manifest: workspace/extracted/test-rom-domestic/manifest.json");
    expect(run.stderr).toContain("Full reverse completed with errors");
    const reportPath = path.join(ws.root, "extracted", "test-rom-domestic", "report.md");
    expect(fs.existsSync(reportPath)).toBe(true);
    const report = fs.readFileSync(reportPath, "utf-8");
    expect(report).toContain("- **Pipeline status:** incomplete");
    expect(report).toContain("| Graphics | failed |");
    expect(report).toContain("| Logic | failed |");
  });
});

describe.skipIf(!hasRadare2())("CLI smoke: full-reverse + r2 (фикстура)", () => {
  it("извлекает графику, звук и логику и сохраняет report.md + manifest.json", () => {
    const run = spawnSync(process.execPath, [distEntry, "full-reverse", ws.romPath], {
      cwd: repoRoot,
      env: { ...process.env, WORKSPACE_PATH: ws.root, OPENAI_API_KEY: "" },
      encoding: "utf-8",
    });
    expect(run.status).toBe(0);
    expect(run.stderr).toBe("");
    expect(run.stdout).toContain("Title screen: workspace/extracted/test-game/graphics/title_screen.png");
    expect(run.stdout).toContain("Palette: workspace/extracted/test-game/graphics/palette.json");
    expect(run.stdout).toContain("Sound driver: GEMS (high confidence)");
    expect(run.stdout).toContain("MIDI saved: workspace/extracted/test-game/sounds/main_theme.mid");
    expect(run.stdout).toContain("Logic saved: workspace/extracted/test-game/logic/main_entry.ts");
    expect(run.stdout).toContain("Function mainEntry: 3 instructions");
    expect(run.stdout).toContain("Report: workspace/extracted/test-game/report.md");
    expect(run.stdout).toContain("Manifest: workspace/extracted/test-game/manifest.json");
    expect(run.stdout).toContain("Full reverse (ok):");

    const base = path.join(ws.root, "extracted", "test-game");
    for (const rel of [
      "header.md",
      "report.md",
      "manifest.json",
      "graphics/title_screen.png",
      "graphics/palette.json",
      "sounds/driver.json",
      "sounds/main_theme.mid",
      "logic/main_entry.ts",
    ]) {
      expect(fs.existsSync(path.join(base, rel))).toBe(true);
    }

    const manifest = JSON.parse(fs.readFileSync(path.join(base, "manifest.json"), "utf-8"));
    expect(manifest.ok).toBe(true);
    expect(manifest.game).toBe("test-game");
    expect(manifest.graphics.status).toBe("ok");
    expect(manifest.sound.status).toBe("ok");
    expect(manifest.sound.tracks[0].key).toBe("mainTheme");
    expect(manifest.logic.status).toBe("ok");
    expect(manifest.logic.functions[0].name).toBe("mainEntry");
    expect(manifest.assets).toHaveLength(5);

    const report = fs.readFileSync(path.join(base, "report.md"), "utf-8");
    expect(report).toContain("# Full Reverse Report — TEST ROM (DOMESTIC)");
    expect(report).toContain("| Graphics | ok | 1 plane(s), 1 palette segment(s) |");
    expect(report).toContain("| Sound | ok | GEMS, 1 track(s) |");
    expect(report).toContain("| Logic | ok | config source, 1 function(s) |");
    expect(report).toContain("`extracted/test-game/logic/main_entry.ts`");
  });
});
