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

describe.skipIf(!hasRadare2())("CLI smoke: analyze-function + r2 (фикстура)", () => {
  it("конвертирует функцию из фикстуры в extracted/<game>/logic/sub_0200.ts", () => {
    const run = spawnSync(
      process.execPath,
      [distEntry, "analyze-function", ws.romPath, `0x${ENTRY_POINT.toString(16)}`, "3"],
      { cwd: repoRoot, env: { ...process.env, WORKSPACE_PATH: ws.root }, encoding: "utf-8" },
    );
    expect(run.status).toBe(0);
    expect(run.stderr).toBe("");

    const outPath = path.join(ws.root, "extracted", "test-rom-domestic", "logic", "sub_0200.ts");
    expect(fs.existsSync(outPath)).toBe(true);
    const source = fs.readFileSync(outPath, "utf-8");
    expect(source).toContain("export function sub_0200(memory: M68kMemory): void");
    expect(source).toContain("case 0x000200:");
    expect(source).toContain("return;");
    expect(run.stdout).toMatch(/TypeScript saved:/);
    expect(run.stdout).toMatch(/Function sub_0200: 3 instructions/);
  });

  it("отклоняет outputPath вне workspace/extracted", () => {
    const run = spawnSync(
      process.execPath,
      [distEntry, "analyze-function", ws.romPath, "0x200", "3", "roms/evil.ts"],
      { cwd: repoRoot, env: { ...process.env, WORKSPACE_PATH: ws.root }, encoding: "utf-8" },
    );
    expect(run.status).toBe(1);
    expect(`${run.stdout}${run.stderr}`).toMatch(/extracted/);
    expect(fs.existsSync(path.join(ws.root, "roms", "evil.ts"))).toBe(false);
  });

  it("analyze-logic проходит TeamLead → LogicAnalyzerAgent по logic.functions конфига", () => {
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
        logic: {
          functions: {
            mainEntry: {
              address: "0x200",
              instructionCount: 3,
              description: "Точка входа тестовой фикстуры.",
            },
          },
        },
      }),
    );

    const run = spawnSync(process.execPath, [distEntry, "analyze-logic", ws.romPath], {
      cwd: repoRoot,
      env: { ...process.env, WORKSPACE_PATH: ws.root },
      encoding: "utf-8",
    });
    expect(run.status).toBe(0);
    const outPath = path.join(ws.root, "extracted", "test-game", "logic", "main_entry.ts");
    expect(fs.existsSync(outPath)).toBe(true);
    const source = fs.readFileSync(outPath, "utf-8");
    expect(source).toContain("export function mainEntry(memory: M68kMemory): void");
    expect(source).toContain("// Description: Точка входа тестовой фикстуры.");
    expect(run.stdout).toMatch(/Logic saved: workspace\/extracted\/test-game\/logic\/main_entry\.ts/);
    expect(run.stdout).toMatch(/Function mainEntry: 3 instructions/);
    expect(run.stdout).toMatch(/Logic analysis \(config\): 1 function\(s\)/);
  });
});
