import * as path from "path";
import { messageBus } from "../core/message-bus.js";
import { getWorkspaceRoot, getAppRoot, isInside } from "./path-guard.js";

export interface CommandPolicy {
  isAllowed(command: string, args: string[], cwd?: string): boolean;
}

// Флаги r2, за которыми идёт значение (не путь)
const R2_VALUE_FLAGS = new Set(["-e", "-a", "-b", "-B", "-m", "-k", "-p", "-F"]);
const NUMERIC = /^(0x[0-9a-f]+|\d+)$/i;
// r2-команды, дающие выход в shell ("!", "`") или открывающие произвольный файл ("o ...")
const R2_DANGEROUS_PAYLOAD = /[!`]|(^|;)\s*o[a-z]*(\s|$)/i;

export class WhitelistCommandPolicy implements CommandPolicy {
  private allowedCommands = new Set([
    "r2",
    "radare2",
    "git",
    "cat",
    "ls",
    "file",
    "hexdump",
    "xxd",
    "md5sum",
    "sha256sum",
    "wc",
    "head",
    "tail",
    "grep",
    "find",
    "mkdir",
    "cp",
    "mv",
    "rm",
    "echo",
    "node",
  ]);

  private allowedRoots(): string[] {
    const app = getAppRoot();
    return [getWorkspaceRoot(), path.join(app, "knowledge"), path.join(app, "src"), path.join(app, "dist")];
  }

  private pathAllowed(arg: string, cwd: string, roots: string[]): boolean {
    const abs = path.resolve(cwd, arg); // нормализует ".."
    return roots.some((r) => isInside(r, abs));
  }

  isAllowed(command: string, args: string[], cwd: string = process.cwd()): boolean {
    const base = command.split("/").pop() || command;
    const deny = (reason: string): boolean => {
      messageBus.log("CommandPolicy", "warn", reason);
      return false;
    };

    if (!this.allowedCommands.has(base)) return deny(`Command not in whitelist: ${command}`);
    const cwdAbs = path.resolve(cwd);
    if (!isInside(getAppRoot(), cwdAbs) && !isInside(getWorkspaceRoot(), cwdAbs)) {
      return deny(`cwd outside app/workspace roots: ${cwd}`);
    }

    const isR2 = base === "r2" || base === "radare2";
    const roots = this.allowedRoots();

    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (typeof arg !== "string") return deny("Non-string argument");

      if (isR2) {
        // -c / комбинированный флаг вида -qc: следующий аргумент — команды r2
        if (arg === "-c" || /^-[a-z]+c$/i.test(arg)) {
          const payload = args[++i] ?? "";
          if (R2_DANGEROUS_PAYLOAD.test(payload)) return deny(`Dangerous r2 command payload: ${payload}`);
          continue;
        }
        // -i/-I: скрипт r2 — только внутри workspace
        if (arg === "-i" || arg === "-I") {
          const script = args[++i] ?? "";
          if (!this.pathAllowed(script, cwd, [getWorkspaceRoot()]))
            return deny(`r2 script outside workspace: ${script}`);
          continue;
        }
        if (R2_VALUE_FLAGS.has(arg)) {
          i++;
          continue;
        }
        if (arg.startsWith("-")) continue;
        if (NUMERIC.test(arg)) continue;
        // файловый операнд r2 — ТОЛЬКО workspace (ROADMAP, этап 1)
        if (!this.pathAllowed(arg, cwd, [getWorkspaceRoot()])) return deny(`r2 file outside workspace: ${arg}`);
        continue;
      }

      // git: значение -m — текст сообщения, не путь
      if (base === "git" && args[i - 1] === "-m") continue;

      if (arg.startsWith("/") || arg.startsWith("./") || arg.startsWith("../")) {
        if (!this.pathAllowed(arg, cwd, roots)) return deny(`Path not allowed: ${arg}`);
      }
    }
    return true;
  }
}

export const commandPolicy = new WhitelistCommandPolicy();
