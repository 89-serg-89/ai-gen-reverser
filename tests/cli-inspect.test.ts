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
