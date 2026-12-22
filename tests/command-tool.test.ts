import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { execFileSync } from "child_process";
import { CommandTool } from "@ai-gen-reverser/extractor/tools/command-tool.js";
import { removeDirQuietly } from "./helpers/fixture-rom.js";

let appRoot: string;
let prevApp: string | undefined;
let prevWs: string | undefined;

beforeEach(() => {
  appRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agr-cmd-"));
  fs.mkdirSync(path.join(appRoot, "workspace", "extracted"), { recursive: true });
  prevApp = process.env.APP_ROOT;
  prevWs = process.env.WORKSPACE_PATH;
  process.env.APP_ROOT = appRoot;
  process.env.WORKSPACE_PATH = path.join(appRoot, "workspace");
});

afterEach(() => {
  removeDirQuietly(appRoot);
  prevApp === undefined ? delete process.env.APP_ROOT : (process.env.APP_ROOT = prevApp);
  prevWs === undefined ? delete process.env.WORKSPACE_PATH : (process.env.WORKSPACE_PATH = prevWs);
});

describe("CommandTool", () => {
  it("реально выполняет разрешённую команду и возвращает stdout", async () => {
    execFileSync("git", ["init", "-q"], { cwd: appRoot });
    const tool = new CommandTool();
    const res = await tool.execute({
      command: "git",
      args: ["status", "--porcelain"],
      cwd: appRoot,
    });
    expect(res.success).toBe(true);
    expect(res.data).toMatchObject({ stdout: "", exitCode: 0 });
  });

  it("возвращает ошибку при ненулевом exit code", async () => {
    const tool = new CommandTool();
    const res = await tool.execute({
      command: "git",
      args: ["status", "--porcelain"],
      cwd: appRoot,
    });
    expect(res.success).toBe(false);
    expect(res.error).toBeTruthy();
    expect((res.data as any)?.exitCode).toBe(128);
  });

  it("отклоняет команду, запрещённую политикой, до запуска процесса", async () => {
    const tool = new CommandTool();
    const res = await tool.execute({ command: "node", args: ["-e", "1+1"], cwd: appRoot });
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/security policy/);
  });

  it("прерывает выполнение по таймауту", async () => {
    execFileSync("git", ["init", "-q"], { cwd: appRoot });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: appRoot });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: appRoot });
    execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: appRoot });

    const file = path.join(appRoot, "workspace", "extracted", "slow.txt");
    fs.writeFileSync(file, "slow\n");
    execFileSync("git", ["add", "--", "workspace/extracted/slow.txt"], { cwd: appRoot });

    // Хук ждёт release-файл: позволяет убить команду по таймауту и затем корректно завершить хук.
    const releasePath = path.join(appRoot, "release.txt");
    const releaseInSh = releasePath.replace(/\\/g, "/");
    const hookPath = path.join(appRoot, ".git", "hooks", "pre-commit");
    fs.writeFileSync(
      hookPath,
      `#!/bin/sh\nwhile [ ! -f "${releaseInSh}" ]; do sleep 0.05; done\n`,
      { mode: 0o755 },
    );
    if (process.platform !== "win32") fs.chmodSync(hookPath, 0o755);

    const tool = new CommandTool({ timeoutMs: 150 });
    const started = Date.now();
    const res = await tool.execute({
      command: "git",
      args: ["commit", "-m", "slow", "--", "workspace/extracted/slow.txt"],
      cwd: appRoot,
    });
    expect(res.success).toBe(false);
    expect(res.error).toBeTruthy();
    expect(Date.now() - started).toBeLessThan(5000);

    fs.writeFileSync(releasePath, "release\n");
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }, 10000);
});
