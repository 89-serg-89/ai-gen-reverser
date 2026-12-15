import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { WorkspaceTool } from "../src/tools/workspace-tool.js";
import { makeTmpWorkspace } from "./helpers/fixture-rom.js";

const tool = new WorkspaceTool();
let ws: ReturnType<typeof makeTmpWorkspace>;
let prev: string | undefined;
beforeEach(() => {
  ws = makeTmpWorkspace();
  prev = process.env.WORKSPACE_PATH;
  process.env.WORKSPACE_PATH = ws.root;
});
afterEach(() => {
  ws.cleanup();
  prev === undefined ? delete process.env.WORKSPACE_PATH : (process.env.WORKSPACE_PATH = prev);
});

describe("WorkspaceTool", () => {
  it("пишет и читает внутри workspace", async () => {
    expect((await tool.execute({ action: "write", path: "extracted/a.txt", content: "ok" })).success).toBe(true);
    const res = await tool.execute({ action: "read", path: "extracted/a.txt" });
    expect((res.data as any).content).toBe("ok");
  });
  it("запрещает побег через ../", async () => {
    const res = await tool.execute({ action: "write", path: "../evil.txt", content: "x" });
    expect(res.success).toBe(false);
    expect(fs.existsSync(path.join(ws.root, "..", "evil.txt"))).toBe(false);
  });
  it("запрещает абсолютный путь вне workspace", async () => {
    expect((await tool.execute({ action: "read", path: "/etc/passwd" })).success).toBe(false);
  });
});
