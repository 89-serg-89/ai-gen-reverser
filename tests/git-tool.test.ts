import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { execFileSync } from "child_process";
import { GitTool } from "../src/tools/git-tool.js";

const tool = new GitTool();
let appRoot: string;
let prevApp: string | undefined;
let prevWs: string | undefined;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf-8" }).trim();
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

describe("GitTool", () => {
  it("коммитит только явно переданные файлы внутри workspace/extracted", async () => {
    git(appRoot, "init", "-q");
    git(appRoot, "config", "user.email", "test@example.com");
    git(appRoot, "config", "user.name", "Test");
    git(appRoot, "config", "commit.gpgsign", "false");

    fs.writeFileSync(path.join(appRoot, "workspace", "extracted", "game", "header.md"), "# header\n");
    fs.writeFileSync(path.join(appRoot, "other.txt"), "do not commit\n");

    const message = 'step 2: header - "test"; echo';
    const res = await tool.execute({
      action: "commit",
      message,
      files: ["extracted/game/header.md"],
    });
    expect(res.success).toBe(true);

    expect(git(appRoot, "log", "-1", "--format=%s")).toBe(message);
    expect(git(appRoot, "log", "-1", "--name-only", "--format=")).toContain(
      "workspace/extracted/game/header.md",
    );
    const status = git(appRoot, "status", "--porcelain");
    expect(status).toContain("?? other.txt");
    expect(status).not.toContain("header.md");

    const logRes = await tool.execute({ action: "log" });
    expect(logRes.success).toBe(true);
    const statusRes = await tool.execute({ action: "status" });
    expect(statusRes.success).toBe(true);
    const diffRes = await tool.execute({ action: "diff" });
    expect(diffRes.success).toBe(true);
  });

  it("требует явные файлы и запрещает пути вне extracted", async () => {
    git(appRoot, "init", "-q");
    fs.writeFileSync(path.join(appRoot, "workspace", "roms", "rom.gen"), "x");
    fs.writeFileSync(path.join(appRoot, "workspace", "extracted", "game", "header.md"), "# header\n");

    const noFiles = await tool.execute({ action: "add" });
    expect(noFiles.success).toBe(false);
    expect(noFiles.error).toMatch(/files/i);

    const addCommitNoFiles = await tool.execute({ action: "commit", message: "test" });
    expect(addCommitNoFiles.success).toBe(false);

    const outside = await tool.execute({ action: "add", files: ["roms/rom.gen"] });
    expect(outside.success).toBe(false);
    expect(outside.error).toMatch(/workspace\/extracted/);

    const traversal = await tool.execute({ action: "add", files: ["extracted/../roms/rom.gen"] });
    expect(traversal.success).toBe(false);
  });

  it("возвращает понятную ошибку при отсутствии git-репозитория", async () => {
    const res = await tool.execute({ action: "status" });
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/Not a git repository/);
  });
});
