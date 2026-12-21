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
});

afterEach(() => {
  ws.cleanup();
  prev === undefined ? delete process.env.WORKSPACE_PATH : (process.env.WORKSPACE_PATH = prev);
});

describe("CLI smoke: inspect", () => {
  it("создаёт header.md по фикстуре ROM без LLM", () => {
    const run = spawnSync(process.execPath, [distEntry, "inspect", ws.romPath], {
      cwd: repoRoot,
      env: { ...process.env, WORKSPACE_PATH: ws.root },
      encoding: "utf-8",
    });
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("# ROM Header Report — TEST ROM (DOMESTIC)");
    const reportPath = path.join(ws.root, "extracted", "test-rom-domestic", "header.md");
    expect(fs.existsSync(reportPath)).toBe(true);
    expect(fs.readFileSync(reportPath, "utf-8")).toContain("| Checksum valid | yes |");
  });

  it("analyze-function требует адрес и сообщает о неизвестной команде", () => {
    const missingAddress = spawnSync(process.execPath, [distEntry, "analyze-function", ws.romPath], {
      cwd: repoRoot,
      env: { ...process.env, WORKSPACE_PATH: ws.root },
      encoding: "utf-8",
    });
    expect(missingAddress.status).toBe(1);
    expect(missingAddress.stderr).toMatch(/address is required/);

    const unknown = spawnSync(process.execPath, [distEntry, "nope", ws.romPath], {
      cwd: repoRoot,
      encoding: "utf-8",
    });
    expect(unknown.status).toBe(1);
    expect(unknown.stderr).toMatch(/Unknown command/);
  });

  it("emulate запускает M68k-эмулятор на фикстуре ROM (Этап 6.3)", () => {
    const run = spawnSync(process.execPath, [distEntry, "emulate", ws.romPath], {
      cwd: repoRoot,
      env: { ...process.env, WORKSPACE_PATH: ws.root },
      encoding: "utf-8",
    });
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("Emulator halted: returned at 0x000204");
    expect(run.stdout).toContain("Steps: 3");
    expect(run.stdout).toContain("D0-D7: 0x00000000");
    expect(run.stdout).toContain("Flags: C=0 V=0 Z=1 N=0 X=0");

    const missing = spawnSync(process.execPath, [distEntry, "emulate"], {
      cwd: repoRoot,
      env: { ...process.env, WORKSPACE_PATH: ws.root },
      encoding: "utf-8",
    });
    expect(missing.status).toBe(1);
    expect(missing.stderr).toMatch(/ROM path is required/);
  });

  it("web валидирует порт и не требует ROM", () => {
    const badPort = spawnSync(process.execPath, [distEntry, "web", "70000"], {
      cwd: repoRoot,
      env: { ...process.env, WORKSPACE_PATH: ws.root },
      encoding: "utf-8",
    });
    expect(badPort.status).toBe(1);
    expect(badPort.stderr).toMatch(/port must be an integer in 1\.\.65535/);
  });

  it("remake экспортирует Remake Pack из extracted без ROM (Этап 7.1)", () => {
    const gameRoot = path.join(ws.root, "extracted", "testgame");
    fs.mkdirSync(path.join(gameRoot, "graphics"), { recursive: true });
    fs.writeFileSync(
      path.join(gameRoot, "graphics", "palette.json"),
      JSON.stringify({ palettes: [{ colors: [{ hex: "#000000" }] }] }),
    );
    const png = Buffer.alloc(24);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
    png.write("IHDR", 12, 4, "ascii");
    png.writeUInt32BE(320, 16);
    png.writeUInt32BE(224, 20);
    fs.writeFileSync(path.join(gameRoot, "graphics", "title_screen.png"), png);
    fs.writeFileSync(
      path.join(gameRoot, "manifest.json"),
      JSON.stringify({
        schemaVersion: 1,
        game: "testgame",
        graphics: {
          status: "ok",
          titleScreenPath: "extracted/testgame/graphics/title_screen.png",
          palettePath: "extracted/testgame/graphics/palette.json",
        },
        sound: { status: "ok", tracks: [] },
        logic: { status: "ok", functions: [] },
        assets: [],
        warnings: [],
      }),
    );

    const run = spawnSync(process.execPath, [distEntry, "remake", "testgame"], {
      cwd: repoRoot,
      env: { ...process.env, WORKSPACE_PATH: ws.root },
      encoding: "utf-8",
    });
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("Remake pack: workspace/extracted/testgame/remake/pack.json");
    expect(run.stdout).toContain("Scenes: 1 (title:title)");
    expect(run.stdout).toContain("Remake export completed");
    const packPath = path.join(gameRoot, "remake", "pack.json");
    expect(fs.existsSync(packPath)).toBe(true);
    const pack = JSON.parse(fs.readFileSync(packPath, "utf-8"));
    expect(pack.schemaVersion).toBe(1);
    expect(pack.scenes[0].background.asset).toBe("assets/graphics/title_screen.png");
    expect(fs.existsSync(path.join(gameRoot, "remake", "assets", "graphics", "title_screen.png"))).toBe(true);

    const missing = spawnSync(process.execPath, [distEntry, "remake", "nope"], {
      cwd: repoRoot,
      env: { ...process.env, WORKSPACE_PATH: ws.root },
      encoding: "utf-8",
    });
    expect(missing.status).toBe(1);
    expect(missing.stderr).toMatch(/Remake export failed/);
  });

  it("extract-sprites извлекает PNG-атлас и JSON по graphics.sprites конфига (Этап 7.2)", () => {
    const rom = fs.readFileSync(ws.romPath);
    // 4 тайла: tile0 color1, tile1 color3, tile2 color4, tile3 color5.
    const tiles = Buffer.alloc(4 * 32);
    tiles.fill(0x11, 0, 32);
    tiles.fill(0x33, 32, 64);
    tiles.fill(0x44, 64, 96);
    tiles.fill(0x55, 96, 128);
    tiles.copy(rom, 0x4000);
    // Палитра: line0 color1=red, line1 color1=white.
    for (let i = 0; i < 32; i++) rom.writeUInt16BE(0, 0x5000 + i * 2);
    rom.writeUInt16BE(0x000e, 0x5000 + 2);
    rom.writeUInt16BE(0x0eee, 0x5000 + (16 + 1) * 2);
    // SAT: две записи, entry0 1x1 tile0, entry1 1x2 tile2 (tiles 2,3), link 0.
    rom.writeUInt16BE(128, 0x6000);
    rom.writeUInt16BE(0x0001, 0x6002);
    rom.writeUInt16BE(0x0000, 0x6004);
    rom.writeUInt16BE(128, 0x6006);
    rom.writeUInt16BE(128 + 16, 0x6008);
    rom.writeUInt16BE((0x01 << 8) | 0x00, 0x600a);
    rom.writeUInt16BE(0x2002, 0x600c);
    rom.writeUInt16BE(128 + 24, 0x600e);
    fs.writeFileSync(ws.romPath, rom);

    const configDir = path.join(ws.root, "games-configs");
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(
      path.join(configDir, "sprite-test.json"),
      JSON.stringify({
        id: "sprite-test",
        name: "Sprite CLI Test",
        romFile: "test.gen",
        soundDriver: "GEMS",
        knownCompression: ["none"],
        graphics: {
          sprites: {
            unit: {
              tiles: { address: "0x4000", format: "none", count: 4 },
              paletteSegments: [{ address: "0x5000", paletteCount: 2 }],
              source: { type: "sat", address: "0x6000", count: 2 },
              animations: {
                idle: { frames: [{ index: 0, durationMs: 100 }, { index: 1, durationMs: 200 }] },
              },
            },
          },
        },
      }),
    );

    const run = spawnSync(process.execPath, [distEntry, "extract-sprites", ws.romPath, "unit"], {
      cwd: repoRoot,
      env: { ...process.env, WORKSPACE_PATH: ws.root },
      encoding: "utf-8",
    });
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain("Sprite atlas saved: workspace/extracted/sprite-test/graphics/sprites/unit.png");
    expect(run.stdout).toContain("Sprite metadata: workspace/extracted/sprite-test/graphics/sprites/unit.json");
    expect(run.stdout).toContain("animations: idle");
    const pngPath = path.join(ws.root, "extracted", "sprite-test", "graphics", "sprites", "unit.png");
    const jsonPath = path.join(ws.root, "extracted", "sprite-test", "graphics", "sprites", "unit.json");
    expect(fs.existsSync(pngPath)).toBe(true);
    expect(fs.existsSync(jsonPath)).toBe(true);
    const meta = JSON.parse(fs.readFileSync(jsonPath, "utf-8"));
    expect(meta.frames).toHaveLength(2);
    expect(meta.animations.idle.frames[1].durationMs).toBe(200);

    fs.rmSync(path.join(configDir, "sprite-test.json"));
    const missingConfig = spawnSync(process.execPath, [distEntry, "extract-sprites", ws.romPath], {
      cwd: repoRoot,
      env: { ...process.env, WORKSPACE_PATH: ws.root },
      encoding: "utf-8",
    });
    // Без конфига у игры нет graphics.sprites -> понятная ошибка.
    expect(missingConfig.status).toBe(1);
    expect(missingConfig.stderr).toMatch(/graphics\.sprites is not defined/);
  });

  it("extract-levels извлекает JSON + PNG-превью уровня по levels конфига (Этап 7.3)", () => {
    const rom = fs.readFileSync(ws.romPath);
    const tiles = Buffer.alloc(2 * 32);
    tiles.fill(0x11, 0, 32);
    tiles.fill(0x22, 32, 64);
    tiles.copy(rom, 0x4000);
    for (let i = 0; i < 32; i++) rom.writeUInt16BE(0, 0x5000 + i * 2);
    rom.writeUInt16BE(0x000e, 0x5000 + 2);
    rom.writeUInt16BE(0x00e0, 0x5000 + 4);
    // Plane 2x2: tile0, tile1, tile1, tile0.
    for (const [index, word] of [0, 1, 1, 0].entries()) {
      rom.writeUInt16BE(word, 0x6000 + index * 2);
    }
    fs.writeFileSync(ws.romPath, rom);

    const configDir = path.join(ws.root, "games-configs");
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(
      path.join(configDir, "level-test.json"),
      JSON.stringify({
        id: "level-test",
        name: "Level CLI Test",
        romFile: "test.gen",
        soundDriver: "GEMS",
        knownCompression: ["none"],
        levels: {
          room: {
            sceneId: "room_scene",
            title: "Room",
            tiles: { address: "0x4000", format: "none", count: 2 },
            paletteSegments: [{ address: "0x5000", paletteCount: 1 }],
            layers: [
              { id: "background", plane: { address: "0x6000", format: "none", width: 2, height: 2 } },
            ],
            collision: { layer: "background" },
          },
        },
      }),
    );

    const run = spawnSync(process.execPath, [distEntry, "extract-levels", ws.romPath, "room"], {
      cwd: repoRoot,
      env: { ...process.env, WORKSPACE_PATH: ws.root },
      encoding: "utf-8",
    });
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain("Level saved: workspace/extracted/level-test/levels/room.json");
    expect(run.stdout).toContain("Level preview: workspace/extracted/level-test/levels/room.png");
    expect(run.stdout).toContain("Level 'room': 16x16px, 1 layer(s), 2 tile(s), collision: yes, palette cycles: 0");
    const jsonPath = path.join(ws.root, "extracted", "level-test", "levels", "room.json");
    const pngPath = path.join(ws.root, "extracted", "level-test", "levels", "room.png");
    expect(fs.existsSync(jsonPath)).toBe(true);
    expect(fs.existsSync(pngPath)).toBe(true);
    const level = JSON.parse(fs.readFileSync(jsonPath, "utf-8"));
    expect(level.id).toBe("room");
    expect(level.collision.solid).toEqual([false, true, true, false]);

    fs.rmSync(path.join(configDir, "level-test.json"));
    const missingConfig = spawnSync(process.execPath, [distEntry, "extract-levels", ws.romPath], {
      cwd: repoRoot,
      env: { ...process.env, WORKSPACE_PATH: ws.root },
      encoding: "utf-8",
    });
    expect(missingConfig.status).toBe(1);
    expect(missingConfig.stderr).toMatch(/levels is not defined/);
  });

  it("search-knowledge ищет по базе знаний без ROM и требует запрос", () => {
    const found = spawnSync(process.execPath, [distEntry, "search-knowledge", "GEMS", "music", "bank"], {
      cwd: repoRoot,
      env: { ...process.env, WORKSPACE_PATH: ws.root },
      encoding: "utf-8",
    });
    expect(found.status).toBe(0);
    expect(found.stdout).toContain("knowledge/sound-drivers.md");

    const missing = spawnSync(process.execPath, [distEntry, "search-knowledge"], {
      cwd: repoRoot,
      env: { ...process.env, WORKSPACE_PATH: ws.root },
      encoding: "utf-8",
    });
    expect(missing.status).toBe(1);
    expect(missing.stderr).toMatch(/search query is required/);
  });
});
