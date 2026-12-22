import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { WorkspaceTool } from "@ai-gen-reverser/extractor/tools/workspace-tool.js";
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
  it("пишет и читает внутри workspace/extracted", async () => {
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

  it("поддерживает mkdir, list и delete внутри extracted", async () => {
    expect((await tool.execute({ action: "mkdir", path: "extracted/sub" })).success).toBe(true);
    expect((await tool.execute({ action: "write", path: "extracted/sub/a.txt", content: "x" })).success).toBe(true);
    const listed = await tool.execute({ action: "list", path: "extracted/sub" });
    expect(listed.success).toBe(true);
    expect((listed.data as any).files).toContain("a.txt");

    const deleted = await tool.execute({ action: "delete", path: "extracted/sub/a.txt" });
    expect(deleted.success).toBe(true);
    expect(fs.existsSync(path.join(ws.root, "extracted", "sub", "a.txt"))).toBe(false);
  });

  it("разрешает чтение roms, но запрещает запись/удаление в roms и games-configs", async () => {
    const readRom = await tool.execute({ action: "read", path: "roms/test.gen" });
    expect(readRom.success).toBe(true);

    const writeRom = await tool.execute({ action: "write", path: "roms/test.gen", content: "bad" });
    expect(writeRom.success).toBe(false);
    const deleteRom = await tool.execute({ action: "delete", path: "roms/test.gen" });
    expect(deleteRom.success).toBe(false);
    expect(fs.existsSync(ws.romPath)).toBe(true);

    fs.mkdirSync(path.join(ws.root, "games-configs"), { recursive: true });
    fs.writeFileSync(path.join(ws.root, "games-configs", "x.json"), "{}");
    const writeConfig = await tool.execute({ action: "write", path: "games-configs/x.json", content: "bad" });
    expect(writeConfig.success).toBe(false);
    const mkdirConfig = await tool.execute({ action: "mkdir", path: "games-configs/new" });
    expect(mkdirConfig.success).toBe(false);
  });

  it("не даёт удалить корень extracted", async () => {
    expect((await tool.execute({ action: "mkdir", path: "extracted" })).success).toBe(true);
    const res = await tool.execute({ action: "delete", path: "extracted" });
    expect(res.success).toBe(false);
  });

  it("разрешает запись, когда WORKSPACE_PATH содержит symlink/junction (8.3-имя tmpdir)", async () => {
    // Регрессия: realpath кандидата разворачивает короткое имя/симлинк,
    // а allowedRoots оставались лексическими — path.relative давал "..".
    const linkParent = fs.mkdtempSync(path.join(os.tmpdir(), "agr-link-"));
    const linkedRoot = path.join(linkParent, "ws-link");
    try {
      fs.symlinkSync(ws.root, linkedRoot, process.platform === "win32" ? "junction" : "dir");
      process.env.WORKSPACE_PATH = linkedRoot;

      const write = await tool.execute({ action: "write", path: "extracted/via-link.txt", content: "ok" });
      expect(write.success).toBe(true);
      const read = await tool.execute({ action: "read", path: "extracted/via-link.txt" });
      expect(read.success).toBe(true);
      expect((read.data as any).content).toBe("ok");
      // escape через ../../ всё ещё запрещён
      const escape = await tool.execute({ action: "write", path: "../evil.txt", content: "x" });
      expect(escape.success).toBe(false);
    } finally {
      fs.rmSync(linkParent, { recursive: true, force: true });
    }
  });

  it("защищает от symlink-escape за пределы workspace при записи", async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "agr-outside-"));
    try {
      fs.mkdirSync(path.join(ws.root, "extracted"), { recursive: true });
      const link = path.join(ws.root, "extracted", "escape");
      fs.symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");

      const res = await tool.execute({ action: "write", path: "extracted/escape/evil.txt", content: "x" });
      expect(res.success).toBe(false);
      expect(fs.existsSync(path.join(outside, "evil.txt"))).toBe(false);

      const writeDirectlyOutside = await tool.execute({
        action: "write",
        path: path.join(outside, "evil2.txt"),
        content: "x",
      });
      expect(writeDirectlyOutside.success).toBe(false);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});
