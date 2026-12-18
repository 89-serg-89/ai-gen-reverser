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
