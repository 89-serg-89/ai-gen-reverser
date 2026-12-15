import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as path from "path";
import { commandPolicy } from "../src/tools/command-policy.js";
import { makeTmpWorkspace } from "./helpers/fixture-rom.js";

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

describe("WhitelistCommandPolicy: r2 только внутри workspace", () => {
  const r2base = ["-q", "-a", "m68k", "-b", "32", "-e", "scr.color=0", "-c", "s 0x200; pd 3"];

  it("разрешает r2 на файле в workspace (абсолютный путь)", () => {
    expect(commandPolicy.isAllowed("r2", [...r2base, ws.romPath])).toBe(true);
  });
  it("разрешает r2 с относительным путём при cwd=workspace", () => {
    expect(commandPolicy.isAllowed("r2", [...r2base, "roms/test.gen"], ws.root)).toBe(true);
  });
  it("запрещает r2 вне workspace", () => {
    expect(commandPolicy.isAllowed("r2", [...r2base, "/etc/passwd"])).toBe(false);
  });
  it("запрещает побег через ..", () => {
    expect(commandPolicy.isAllowed("r2", [...r2base, path.join(ws.root, "..", "secret.bin")])).toBe(false);
  });
  it.each(["!cat /etc/passwd", "s 0x200; !sh", "o /etc/passwd; pd 5"])(
    "запрещает опасный payload -c: %s",
    (payload) => {
      expect(commandPolicy.isAllowed("r2", ["-q", "-c", payload, ws.romPath])).toBe(false);
    },
  );
  it("запрещает опасный payload в комбинированном -qc", () => {
    expect(commandPolicy.isAllowed("r2", ["-qc", "!sh", ws.romPath])).toBe(false);
  });
});

describe("WhitelistCommandPolicy: общее", () => {
  it("отклоняет команды вне белого списка", () => {
    expect(commandPolicy.isAllowed("curl", ["http://evil"])).toBe(false);
  });
  it("разрешает cat в knowledge", () => {
    expect(commandPolicy.isAllowed("cat", ["./knowledge/genesis-memory-map.md"])).toBe(true);
  });
  it("запрещает cat /etc/passwd", () => {
    expect(commandPolicy.isAllowed("cat", ["/etc/passwd"])).toBe(false);
  });
  it("не принимает сообщение git -m за путь", () => {
    expect(commandPolicy.isAllowed("git", ["commit", "-m", "./step 1: tools/tests"])).toBe(true);
  });
  it("запрещает cwd вне корня приложения", () => {
    expect(commandPolicy.isAllowed("ls", [], "/etc")).toBe(false);
  });
});
