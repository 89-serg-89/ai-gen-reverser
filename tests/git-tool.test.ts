import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { execFileSync } from "child_process";
import { GitTool } from "@ai-gen-reverser/extractor/tools/git-tool.js";

const tool = new GitTool();
let appRoot: string;
let prevApp: string | undefined;
let prevWs: string | undefined;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).trim();
}

beforeEach(() => {
  appRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agr-git-"));
  fs.mkdirSync(path.join(appRoot, "workspace", "extracted", "game"), { recursive: true });
  fs.mkdirSync(path.join(appRoot, "workspace", "roms"), { recursive: true });
  prevApp = process.env.APP_ROOT;
  prevWs = process.env.WORKSPACE_PATH;
  process.env.APP_ROOT = appRoot;
  process.env.WORKSPACE_PATH = path.join(appRoot, "workspace");
});

afterEach(() => {
  fs.rmSync(appRoot, { recursive: true, force: true });
  prevApp === undefined ? delete process.env.APP_ROOT : (process.env.APP_ROOT = prevApp);
  prevWs === undefined ? delete process.env.WORKSPACE_PATH : (process.env.WORKSPACE_PATH = prevWs);
});

function initRepo(): void {
  git(appRoot, "init", "-q");
  git(appRoot, "config", "user.email", "test@example.com");
  git(appRoot, "config", "user.name", "Test");
  git(appRoot, "config", "commit.gpgsign", "false");
}

describe("GitTool", () => {
  it("выполняет read-only операции status/log/diff", async () => {
    initRepo();
    fs.writeFileSync(path.join(appRoot, "README.md"), "hello\n");
    git(appRoot, "add", "--", "README.md");
    git(appRoot, "commit", "-m", "initial");

    fs.writeFileSync(path.join(appRoot, "README.md"), "hello world\n");
    fs.writeFileSync(path.join(appRoot, "workspace", "extracted", "game", "header.md"), "# header\n");

    const statusRes = await tool.execute({ action: "status" });
    expect(statusRes.success).toBe(true);
    expect(String((statusRes.data as { status?: string } | undefined)?.status)).toContain("README.md");

    const logRes = await tool.execute({ action: "log" });
    expect(logRes.success).toBe(true);
    expect(String((logRes.data as { log?: string } | undefined)?.log)).toContain("initial");

    const diffRes = await tool.execute({ action: "diff" });
    expect(diffRes.success).toBe(true);
  });

  it("не коммитит и не добавляет извлечённые данные в git", async () => {
    initRepo();
    fs.writeFileSync(path.join(appRoot, "workspace", "extracted", "game", "header.md"), "# header\n");

    const add = await tool.execute({ action: "add", files: ["extracted/game/header.md"] });
    expect(add.success).toBe(false);
    expect(add.error).toMatch(/extracted/);

    const commit = await tool.execute({
      action: "commit",
      message: "should not commit",
      files: ["extracted/game/header.md"],
    });
    expect(commit.success).toBe(false);
    expect(commit.error).toMatch(/extracted/);

    expect(git(appRoot, "status", "--porcelain")).not.toContain("header.md");
    expect(() => git(appRoot, "rev-parse", "--verify", "HEAD")).toThrow();
  });

  it("возвращает понятную ошибку при отсутствии git-репозитория", async () => {
    const res = await tool.execute({ action: "status" });
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/Not a git repository/);
  });
});
