import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { execFileSync, spawnSync } from "child_process";
import { makeTmpWorkspace } from "./helpers/fixture-rom.js";

const repoRoot = process.cwd();
const distEntry = path.join(repoRoot, "dist", "index.js");
const tscBin = path.join(repoRoot, "node_modules", "typescript", "bin", "tsc");

let ws: ReturnType<typeof makeTmpWorkspace>;
let prev: string | undefined;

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
  // Синтетический GEMS Z80-драйвер 0x7000..0x7100 и 68k-копировщик в 0x1200.
  Buffer.from([0xf3, 0xed, 0x56, 0x31, 0x20, 0x1b, 0xc3, 0xc3, 0x08]).copy(rom, 0x7000);
  Buffer.from([0x21, 0x00, 0x40, 0x32, 0x00, 0x40, 0x21, 0x11, 0x7f]).copy(rom, 0x7020);
  Buffer.from([0x41, 0xf9, 0x00, 0x00, 0x70, 0x00, 0x43, 0xf9, 0x00, 0x00, 0x71, 0x00]).copy(rom, 0x1200);
  Buffer.from([0x43, 0xf9, 0x00, 0xa0, 0x00, 0x00]).copy(rom, 0x120c);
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
      },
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
});

afterEach(() => {
  ws.cleanup();
  prev === undefined ? delete process.env.WORKSPACE_PATH : (process.env.WORKSPACE_PATH = prev);
});

describe("CLI smoke: extract-graphics / extract-palette", () => {
  it("extract-graphics создаёт title_screen.png и palette.json без LLM", () => {
    const run = spawnSync(process.execPath, [distEntry, "extract-graphics", ws.romPath], {
      cwd: repoRoot,
      env: { ...process.env, WORKSPACE_PATH: ws.root },
      encoding: "utf-8",
    });
    expect(run.status).toBe(0);
    expect(fs.existsSync(path.join(ws.root, "extracted", "test-game", "graphics", "title_screen.png"))).toBe(true);
    expect(fs.existsSync(path.join(ws.root, "extracted", "test-game", "graphics", "palette.json"))).toBe(true);
  });

  it("extract-palette сохраняет JSON по указанному цвету", () => {
    const run = spawnSync(process.execPath, [distEntry, "extract-palette", ws.romPath, "0x6000", "16"], {
      cwd: repoRoot,
      env: { ...process.env, WORKSPACE_PATH: ws.root },
      encoding: "utf-8",
    });
    expect(run.status).toBe(0);
    const paletteFile = path.join(ws.root, "extracted", "test-game", "graphics", "palette.json");
    expect(fs.existsSync(paletteFile)).toBe(true);
    expect(JSON.parse(fs.readFileSync(paletteFile, "utf-8")).colorCount).toBe(16);

    const fromConfig = spawnSync(process.execPath, [distEntry, "extract-palette", ws.romPath], {
      cwd: repoRoot,
      env: { ...process.env, WORKSPACE_PATH: ws.root },
      encoding: "utf-8",
    });
    expect(fromConfig.status).toBe(0);
    const fromConfigJson = JSON.parse(fs.readFileSync(paletteFile, "utf-8"));
    expect(fromConfigJson.colorCount).toBe(16);
    expect(fromConfigJson.source.segments).toEqual([{ address: "0x006000", colorCount: 16 }]);

    fs.rmSync(path.join(ws.root, "games-configs", "test-game.json"));
    const missingConfig = spawnSync(process.execPath, [distEntry, "extract-palette", ws.romPath], {
      cwd: repoRoot,
      env: { ...process.env, WORKSPACE_PATH: ws.root },
      encoding: "utf-8",
    });
    expect(missingConfig.status).toBe(1);
    expect(missingConfig.stderr).toContain("paletteSegments");
  });

  it("extract-palette поддерживает outputPath (6-й аргумент) и нормализует путь в выводе", () => {
    const run = spawnSync(
      process.execPath,
      [distEntry, "extract-palette", ws.romPath, "0x6000", "16", "extracted/custom/palette.json"],
      {
        cwd: repoRoot,
        env: { ...process.env, WORKSPACE_PATH: ws.root },
        encoding: "utf-8",
      },
    );
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("Palette saved: workspace/extracted/custom/palette.json");
    expect(fs.existsSync(path.join(ws.root, "extracted", "custom", "palette.json"))).toBe(true);
  });

  it("extract-palette отклоняет нечисловой colorCount и outputPath вне extracted", () => {
    const badCount = spawnSync(process.execPath, [distEntry, "extract-palette", ws.romPath, "0x6000", "abc"], {
      cwd: repoRoot,
      env: { ...process.env, WORKSPACE_PATH: ws.root },
      encoding: "utf-8",
    });
    expect(badCount.status).toBe(1);
    expect(badCount.stderr).toMatch(/colorCount/i);

    const badOutput = spawnSync(
      process.execPath,
      [distEntry, "extract-palette", ws.romPath, "0x6000", "16", "roms/palette.json"],
      {
        cwd: repoRoot,
        env: { ...process.env, WORKSPACE_PATH: ws.root },
        encoding: "utf-8",
      },
    );
    expect(badOutput.status).toBe(1);
    expect(fs.existsSync(path.join(ws.root, "roms", "palette.json"))).toBe(false);
  });

  it("extract-sounds детектирует GEMS из game config и сохраняет driver.json", () => {
    const run = spawnSync(process.execPath, [distEntry, "extract-sounds", ws.romPath], {
      cwd: repoRoot,
      env: { ...process.env, WORKSPACE_PATH: ws.root },
      encoding: "utf-8",
    });
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("Sound driver: GEMS");
    expect(run.stdout).toContain("Driver image: 0x007000 (256 bytes");
    expect(run.stdout).toContain("workspace/extracted/test-game/sounds/driver.json");
    const reportPath = path.join(ws.root, "extracted", "test-game", "sounds", "driver.json");
    expect(fs.existsSync(reportPath)).toBe(true);
    const report = JSON.parse(fs.readFileSync(reportPath, "utf-8"));
    expect(report.driver).toBe("GEMS");
    expect(report.image.romAddress).toBe("0x007000");
    expect(report.image.stackPointer).toBe("0x1B20");
  });

  it("extract-sounds без конфига находит драйвер авто-детекцией и падает, если драйвера нет", () => {
    fs.rmSync(path.join(ws.root, "games-configs", "test-game.json"));
    const auto = spawnSync(process.execPath, [distEntry, "extract-sounds", ws.romPath], {
      cwd: repoRoot,
      env: { ...process.env, WORKSPACE_PATH: ws.root },
      encoding: "utf-8",
    });
    expect(auto.status).toBe(0);
    expect(auto.stdout).toContain("Sound driver: GEMS");
    expect(fs.existsSync(path.join(ws.root, "extracted", "test-rom-domestic", "sounds", "driver.json"))).toBe(true);

    const rom = fs.readFileSync(ws.romPath);
    rom.fill(0, 0x7000, 0x7100);
    fs.writeFileSync(ws.romPath, rom);
    const missing = spawnSync(process.execPath, [distEntry, "extract-sounds", ws.romPath], {
      cwd: repoRoot,
      env: { ...process.env, WORKSPACE_PATH: ws.root },
      encoding: "utf-8",
    });
    expect(missing.status).toBe(1);
    expect(missing.stderr).toMatch(/sound driver not detected/i);
  });

  it("extract-graphics без конфига и без LLM завершается кодом 1 с понятным сообщением", () => {
    fs.rmSync(path.join(ws.root, "games-configs", "test-game.json"));
    const run = spawnSync(process.execPath, [distEntry, "extract-graphics", ws.romPath], {
      cwd: repoRoot,
      env: { ...process.env, WORKSPACE_PATH: ws.root, OPENAI_API_KEY: "" },
      encoding: "utf-8",
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toMatch(/graphics\.titleScreen/);
    expect(fs.existsSync(path.join(ws.root, "extracted", "test-rom-domestic", "graphics"))).toBe(false);
  });

  it("extract-midi конвертирует трек из sounds.music конфига в main_theme.mid", () => {
    const rom = fs.readFileSync(ws.romPath);
    const track = Buffer.from([
      0x68, 0x50, 0x61, 0x05, 0x86, 0xc6, 0x3c, 0x83, 0xc3, 0x3e, 0x40, 0x60,
    ]);
    // bank 0x8000: table -> header (1 track) -> track data
    rom.writeUInt16LE(2, 0x8000);
    rom.writeUInt8(1, 0x8002);
    rom.writeUInt16LE(5, 0x8003);
    track.copy(rom, 0x8005);
    fs.writeFileSync(ws.romPath, rom);

    const configPath = path.join(ws.root, "games-configs", "test-game.json");
    const config = JSON.parse(fs.readFileSync(configPath, "utf-8"));
    config.sounds.music = {
      mainTheme: { title: "Test Main Theme", bankAddress: "0x8000", songId: 0, durationTicks: 100 },
    };
    fs.writeFileSync(configPath, JSON.stringify(config));

    const run = spawnSync(process.execPath, [distEntry, "extract-midi", ws.romPath], {
      cwd: repoRoot,
      env: { ...process.env, WORKSPACE_PATH: ws.root },
      encoding: "utf-8",
    });
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("workspace/extracted/test-game/sounds/main_theme.mid");
    expect(run.stdout).toContain("1 tracks, 3 notes");
    const midiPath = path.join(ws.root, "extracted", "test-game", "sounds", "main_theme.mid");
    expect(fs.existsSync(midiPath)).toBe(true);
    const midi = fs.readFileSync(midiPath);
    expect(midi.subarray(0, 4).toString("ascii")).toBe("MThd");
    expect(midi.subarray(14, 18).toString("ascii")).toBe("MTrk");

    const missing = spawnSync(process.execPath, [distEntry, "extract-midi", ws.romPath, "unknownTrack"], {
      cwd: repoRoot,
      env: { ...process.env, WORKSPACE_PATH: ws.root },
      encoding: "utf-8",
    });
    expect(missing.status).toBe(1);
    expect(missing.stderr).toMatch(/sounds\.music\.unknownTrack/);
  });

  it("extract-music извлекает все треки sounds.music через SoundHunterAgent", () => {
    const rom = fs.readFileSync(ws.romPath);
    const track = Buffer.from([
      0x68, 0x50, 0x61, 0x05, 0x86, 0xc6, 0x3c, 0x83, 0xc3, 0x3e, 0x40, 0x60,
    ]);
    rom.writeUInt16LE(2, 0x8000);
    rom.writeUInt8(1, 0x8002);
    rom.writeUInt16LE(5, 0x8003);
    track.copy(rom, 0x8005);
    fs.writeFileSync(ws.romPath, rom);

    const configPath = path.join(ws.root, "games-configs", "test-game.json");
    const config = JSON.parse(fs.readFileSync(configPath, "utf-8"));
    config.sounds.music = {
      mainTheme: { title: "Test Main Theme", bankAddress: "0x8000", songId: 0, durationTicks: 100 },
      missionTheme: { bankAddress: "0x8000", songId: 0, durationTicks: 100 },
    };
    fs.writeFileSync(configPath, JSON.stringify(config));

    const run = spawnSync(process.execPath, [distEntry, "extract-music", ws.romPath], {
      cwd: repoRoot,
      env: { ...process.env, WORKSPACE_PATH: ws.root, OPENAI_API_KEY: "" },
      encoding: "utf-8",
    });
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("MIDI saved: workspace/extracted/test-game/sounds/main_theme.mid");
    expect(run.stdout).toContain("MIDI saved: workspace/extracted/test-game/sounds/mission_theme.mid");
    expect(run.stdout).toContain("Track 'mainTheme': 1 tracks, 3 notes");
    expect(run.stdout).toContain("source: config");
    expect(fs.existsSync(path.join(ws.root, "extracted", "test-game", "sounds", "main_theme.mid"))).toBe(true);
    expect(fs.existsSync(path.join(ws.root, "extracted", "test-game", "sounds", "mission_theme.mid"))).toBe(true);

    const single = spawnSync(process.execPath, [distEntry, "extract-music", ws.romPath, "mainTheme"], {
      cwd: repoRoot,
      env: { ...process.env, WORKSPACE_PATH: ws.root, OPENAI_API_KEY: "" },
      encoding: "utf-8",
    });
    expect(single.status).toBe(0);
    expect(single.stdout).not.toContain("mission_theme.mid");

    const missing = spawnSync(process.execPath, [distEntry, "extract-music", ws.romPath, "unknownTrack"], {
      cwd: repoRoot,
      env: { ...process.env, WORKSPACE_PATH: ws.root, OPENAI_API_KEY: "" },
      encoding: "utf-8",
    });
    expect(missing.status).toBe(1);
    expect(missing.stderr).toMatch(/sounds\.music\.unknownTrack/);
  });

  it("extract-music без sounds.music и без LLM завершается кодом 1 с понятным сообщением", () => {
    const run = spawnSync(process.execPath, [distEntry, "extract-music", ws.romPath], {
      cwd: repoRoot,
      env: { ...process.env, WORKSPACE_PATH: ws.root, OPENAI_API_KEY: "" },
      encoding: "utf-8",
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toMatch(/sounds\.music/);
    expect(run.stderr).toMatch(/Music extraction failed/i);
    expect(fs.existsSync(path.join(ws.root, "extracted", "test-game", "sounds"))).toBe(false);
  });
});
