import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as path from "path";
import { commandPolicy } from "@ai-gen-reverser/extractor/tools/command-policy.js";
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

  it("проверяет bare-relative пути: .env и src нельзя читать/удалять", () => {
    expect(commandPolicy.isAllowed("cat", [".env"])).toBe(false);
    expect(commandPolicy.isAllowed("rm", ["-rf", "src"])).toBe(false);
    expect(commandPolicy.isAllowed("rm", ["-rf", "workspace"])).toBe(false);
  });

  it("отклоняет Windows-абсолютные пути", () => {
    expect(commandPolicy.isAllowed("cat", ["C:\\Windows\\win.ini"])).toBe(false);
    expect(commandPolicy.isAllowed("r2", ["-q", "C:\\Windows\\win.ini"])).toBe(false);
  });

  it("на POSIX разрешает POSIX-абсолютный путь внутри workspace", () => {
    if (process.platform === "win32") return;
    expect(commandPolicy.isAllowed("cat", [ws.romPath])).toBe(true);
    expect(commandPolicy.isAllowed("r2", ["-q", ws.romPath])).toBe(true);
  });

  it("не разрешает node (в т.ч. node -e)", () => {
    expect(commandPolicy.isAllowed("node", ["-e", "console.log(1)"])).toBe(false);
  });

  it("запрещает опасные флаги find и разрешает безопасный find внутри workspace", () => {
    expect(commandPolicy.isAllowed("find", [".", "-name", "*.gen"], ws.root)).toBe(true);
    expect(commandPolicy.isAllowed("find", [".", "-delete"], ws.root)).toBe(false);
    expect(commandPolicy.isAllowed("find", [".", "-exec", "cat", "/etc/passwd", ";"], ws.root)).toBe(false);
    expect(commandPolicy.isAllowed("find", [".", "-execdir", "sh", "-c", "id", ";"], ws.root)).toBe(false);
  });

  it("разрешает rm/mv/cp только внутри workspace/extracted", () => {
    expect(commandPolicy.isAllowed("rm", ["-f", "extracted/tmp.bin"], ws.root)).toBe(true);
    expect(commandPolicy.isAllowed("cp", ["roms/test.gen", "extracted/x.gen"], ws.root)).toBe(false);
    expect(commandPolicy.isAllowed("mv", ["extracted/a", "roms/b"], ws.root)).toBe(false);
  });

  it("ограничивает git подкоманды, флаги и пути", () => {
    expect(commandPolicy.isAllowed("git", ["push"], ws.root)).toBe(false);
    expect(commandPolicy.isAllowed("git", ["-c", "core.pager=cat", "status"], ws.root)).toBe(false);
    expect(commandPolicy.isAllowed("git", ["add", "-A"], ws.root)).toBe(false);
    expect(commandPolicy.isAllowed("git", ["add", ".env"], ws.root)).toBe(false);
    expect(commandPolicy.isAllowed("git", ["add", "extracted/a.md"], ws.root)).toBe(true);
    expect(commandPolicy.isAllowed("git", ["commit", "extracted/a.md"], ws.root)).toBe(false);
    expect(commandPolicy.isAllowed("git", ["commit", "-m", "msg", "extracted/a.md"], ws.root)).toBe(true);
  });

  it("расширенные запреты r2 payload: перевод строки, dot-команда, -w", () => {
    expect(commandPolicy.isAllowed("r2", ["-q", "-c", "s 0x200\n!sh", ws.romPath])).toBe(false);
    expect(commandPolicy.isAllowed("r2", ["-q", "-c", "s 0x200; . script.r2", ws.romPath])).toBe(false);
    expect(commandPolicy.isAllowed("r2", ["-w", ws.romPath])).toBe(false);
    expect(commandPolicy.isAllowed("r2", ["-qw", ws.romPath])).toBe(false);
  });

  it("валидирует путь файла шаблонов grep -f/--file", () => {
    expect(commandPolicy.isAllowed("grep", ["-f", "/etc/passwd", "x", ws.romPath])).toBe(false);
    expect(commandPolicy.isAllowed("grep", ["--file=/etc/passwd", "x", ws.romPath])).toBe(false);
    expect(commandPolicy.isAllowed("grep", ["-f/etc/passwd", "x", ws.romPath])).toBe(false);
    expect(commandPolicy.isAllowed("grep", ["-f", ws.romPath, "x", ws.romPath])).toBe(true);
  });

  it("разрешает xxd запись только в workspace/extracted", () => {
    expect(commandPolicy.isAllowed("xxd", [ws.romPath], ws.root)).toBe(true);
    expect(commandPolicy.isAllowed("xxd", [ws.romPath, "extracted/dump.hex"], ws.root)).toBe(true);
    expect(commandPolicy.isAllowed("xxd", [ws.romPath, "roms/out.hex"], ws.root)).toBe(false);
    expect(commandPolicy.isAllowed("xxd", [ws.romPath, "src/out.hex"], process.cwd())).toBe(false);
  });
});
