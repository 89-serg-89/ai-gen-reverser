import * as path from "path";
import { messageBus } from "../core/message-bus.js";
import { getWorkspaceRoot, getAppRoot, isInside } from "@ai-gen-reverser/contracts/node/path-guard.js";

export interface CommandPolicy {
  isAllowed(command: string, args: string[], cwd?: string): boolean;
}

// Флаги r2, за которыми идёт значение (не путь)
const R2_VALUE_FLAGS = new Set(["-e", "-a", "-b", "-B", "-m", "-k", "-p", "-F"]);
const NUMERIC = /^(0x[0-9a-f]+|\d+)$/i;
// r2-команды, дающие выход в shell ("!", "`"), открывающие файл ("o ...") или запускающие скрипт ("."/" . script")
const R2_DANGEROUS_PAYLOAD = /[!`\r\n]|(^|;)\s*o[a-z]*(\s|$)|(^|;)\s*\./i;

const GIT_SUBCOMMANDS = new Set(["status", "log", "add", "commit", "diff", "rev-parse"]);
const GIT_FORBIDDEN_FLAGS = [/^--output/, /^--ext-diff$/, /^--textconv$/, /^--git-dir=/, /^--work-tree=/];

const FIND_DANGEROUS_FLAGS = new Set([
  "-exec",
  "-execdir",
  "-ok",
  "-okdir",
  "-delete",
  "-fprint",
  "-fprint0",
  "-fprintf",
  "-fls",
]);
const FIND_VALUE_FLAGS = new Set([
  "-name",
  "-iname",
  "-path",
  "-ipath",
  "-wholename",
  "-iwholename",
  "-regex",
  "-iregex",
  "-type",
  "-size",
  "-mtime",
  "-atime",
  "-ctime",
  "-mmin",
  "-amin",
  "-cmin",
  "-newer",
  "-perm",
  "-user",
  "-group",
  "-maxdepth",
  "-mindepth",
  "-printf",
  "-regextype",
  "-links",
  "-inum",
]);

const PATH_MUTATION_COMMANDS = new Set(["rm", "mv", "cp", "mkdir"]);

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
  ]);

  private allowedRoots(): string[] {
    const app = getAppRoot();
    return [getWorkspaceRoot(), path.join(app, "knowledge"), path.join(app, "src"), path.join(app, "dist")];
  }

  private extractedRoot(): string {
    return path.join(getWorkspaceRoot(), "extracted");
  }

  private pathAllowed(arg: string, cwd: string, roots: string[]): boolean {
    // На POSIX Windows-путь с диском/UNC не является абсолютным для path.resolve — отклоняем явно.
    // Важно: path.win32.isAbsolute("/tmp/x") === true, поэтому проверяем именно drive/UNC формат.
    const isWindowsDriveOrUnc = /^[A-Za-z]:[\\/]/.test(arg) || /^\\\\/.test(arg);
    if (isWindowsDriveOrUnc && process.platform !== "win32") return false;
    const abs = path.resolve(cwd, arg); // нормализует ".." и bare-relative пути
    return roots.some((r) => isInside(r, abs));
  }

  isAllowed(command: string, args: string[], cwd: string = process.cwd()): boolean {
    const base = command.split(/[\\/]/).pop() || command;
    const deny = (reason: string): boolean => {
      messageBus.log("CommandPolicy", "warn", reason);
      return false;
    };

    if (!this.allowedCommands.has(base)) return deny(`Command not in whitelist: ${command}`);
    const cwdAbs = path.resolve(cwd);
    if (!isInside(getAppRoot(), cwdAbs) && !isInside(getWorkspaceRoot(), cwdAbs)) {
      return deny(`cwd outside app/workspace roots: ${cwd}`);
    }
    for (const arg of args) {
      if (typeof arg !== "string") return deny("Non-string argument");
    }

    const isR2 = base === "r2" || base === "radare2";
    if (isR2) return this.r2Allowed(args, cwdAbs, deny);
    if (base === "git") return this.gitAllowed(args, cwdAbs, deny);
    if (base === "find") return this.findAllowed(args, cwdAbs, deny);

    const roots = this.allowedRoots();

    // echo ничего не читает с диска; без shell его аргументы безопасны
    if (base === "echo") return true;

    if (PATH_MUTATION_COMMANDS.has(base)) {
      const extracted = this.extractedRoot();
      for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (arg.startsWith("--target-directory")) return deny(`Option not allowed: ${arg}`);
        if (arg.startsWith("-")) continue;
        if (!this.pathAllowed(arg, cwdAbs, [extracted])) {
          return deny(`Path outside workspace/extracted not allowed for ${base}: ${arg}`);
        }
      }
      return true;
    }

    if (base === "grep") return this.grepAllowed(args, cwdAbs, roots, deny);
    if (base === "head" || base === "tail") return this.headTailAllowed(args, cwdAbs, roots, deny);
    if (base === "hexdump") return this.hexdumpAllowed(args, cwdAbs, roots, deny);
    if (base === "xxd") return this.xxdAllowed(args, cwdAbs, roots, deny);
    if (base === "wc") {
      for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (arg === "--files0-from" || arg.startsWith("--files0-from=")) {
          return deny(`wc option not allowed: ${arg}`);
        }
        if (arg.startsWith("-")) continue;
        if (!this.pathAllowed(arg, cwdAbs, roots)) return deny(`Path not allowed: ${arg}`);
      }
      return true;
    }

    // cat, ls, file, md5sum, sha256sum и т.п.: все не-флаги — пути
    for (const arg of args) {
      if (arg.startsWith("-")) continue;
      if (!this.pathAllowed(arg, cwdAbs, roots)) return deny(`Path not allowed: ${arg}`);
    }
    return true;
  }

  private r2Allowed(
    args: string[],
    cwd: string,
    deny: (reason: string) => boolean,
  ): boolean {
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      // Флаг записи -w (в т.ч. комбинированный)
      if (/^-[a-z]*w[a-z]*$/i.test(arg)) return deny(`r2 write mode is not allowed: ${arg}`);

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
    }
    return true;
  }

  private gitAllowed(
    args: string[],
    cwd: string,
    deny: (reason: string) => boolean,
  ): boolean {
    if (args.length === 0) return deny("git subcommand is required");
    const sub = args[0];
    if (!GIT_SUBCOMMANDS.has(sub)) return deny(`git subcommand not allowed: ${sub}`);
    for (const arg of args) {
      if (GIT_FORBIDDEN_FLAGS.some((re) => re.test(arg))) return deny(`git flag not allowed: ${arg}`);
    }

    const extracted = this.extractedRoot();
    const allowExtractedPath = (arg: string): boolean => this.pathAllowed(arg, cwd, [extracted]);
    const isFlag = (arg: string): boolean => arg.startsWith("-");

    if (sub === "rev-parse") {
      const allowed = new Set(["--is-inside-work-tree", "--show-toplevel", "--git-dir"]);
      for (const arg of args.slice(1)) {
        if (!allowed.has(arg)) return deny(`git rev-parse argument not allowed: ${arg}`);
      }
      return true;
    }

    if (sub === "status" || sub === "diff") {
      let afterDashDash = false;
      for (const arg of args.slice(1)) {
        if (arg === "--") {
          afterDashDash = true;
          continue;
        }
        if (!afterDashDash && isFlag(arg)) continue;
        if (!allowExtractedPath(arg)) return deny(`git path outside workspace/extracted: ${arg}`);
      }
      return true;
    }

    if (sub === "log") {
      let afterDashDash = false;
      for (const arg of args.slice(1)) {
        if (arg === "--") {
          afterDashDash = true;
          continue;
        }
        if (!afterDashDash && isFlag(arg)) continue;
        if (afterDashDash) {
          if (!allowExtractedPath(arg)) return deny(`git path outside workspace/extracted: ${arg}`);
        } else if (!/^[A-Za-z0-9._~^@{}/-]+$/.test(arg)) {
          return deny(`git log argument not allowed: ${arg}`);
        }
      }
      return true;
    }

    if (sub === "add") {
      let hasPath = false;
      for (const arg of args.slice(1)) {
        if (arg === "--") continue;
        if (arg === "-A" || arg === "--all" || arg === "-u" || arg === "--update") {
          return deny(`git add option not allowed: ${arg}`);
        }
        if (isFlag(arg)) continue;
        hasPath = true;
        if (!allowExtractedPath(arg)) return deny(`git add path outside workspace/extracted: ${arg}`);
      }
      return hasPath ? true : deny("git add requires explicit paths");
    }

    // commit
    let sawMessage = false;
    for (let i = 1; i < args.length; i++) {
      const arg = args[i];
      if (arg === "-m" || arg === "--message") {
        const message = args[++i];
        if (message === undefined) return deny("git commit -m requires a message");
        sawMessage = true;
        continue;
      }
      if (arg.startsWith("--message=")) {
        sawMessage = true;
        continue;
      }
      if (arg === "--") continue;
      if (isFlag(arg)) return deny(`git commit flag not allowed: ${arg}`);
      if (!allowExtractedPath(arg)) return deny(`git commit path outside workspace/extracted: ${arg}`);
    }
    return sawMessage ? true : deny("git commit requires -m <message>");
  }

  private findAllowed(
    args: string[],
    cwd: string,
    deny: (reason: string) => boolean,
  ): boolean {
    const roots = this.allowedRoots();
    const firstIsFlag = args.length === 0 || args[0].startsWith("-");
    if (firstIsFlag) {
      if (!this.pathAllowed(".", cwd, roots)) return deny(`find start path not allowed: ${cwd}`);
    } else if (!this.pathAllowed(args[0], cwd, roots)) {
      return deny(`find start path not allowed: ${args[0]}`);
    }

    for (let i = 1; i < args.length; i++) {
      const arg = args[i];
      if (FIND_DANGEROUS_FLAGS.has(arg)) return deny(`find flag not allowed: ${arg}`);
      if (FIND_VALUE_FLAGS.has(arg)) {
        i++; // пропускаем значение выражения
        continue;
      }
      if (arg.startsWith("-")) continue;
      // дополнительные стартовые пути до первого выражения
      if (!this.pathAllowed(arg, cwd, roots)) return deny(`find path not allowed: ${arg}`);
    }
    return true;
  }

  private grepAllowed(
    args: string[],
    cwd: string,
    roots: string[],
    deny: (reason: string) => boolean,
  ): boolean {
    const valueFlags = new Set([
      "-e",
      "--regexp",
      "-f",
      "--file",
      "-m",
      "--max-count",
      "-A",
      "-B",
      "-C",
      "--include",
      "--exclude",
      "--exclude-dir",
      "--binary-files",
      "--label",
    ]);
    let patternProvided = false;
    const validatePatternFile = (value: string | undefined): boolean => {
      if (value === undefined) return deny("grep -f/--file requires a path");
      if (!this.pathAllowed(value, cwd, roots)) return deny(`Path not allowed: ${value}`);
      return true;
    };

    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (arg === "--") continue;
      if (arg === "-f" || arg === "--file") {
        if (!validatePatternFile(args[++i])) return false;
        continue;
      }
      if (arg.startsWith("--file=")) {
        if (!validatePatternFile(arg.slice("--file=".length))) return false;
        continue;
      }
      if (/^-f./.test(arg)) {
        if (!validatePatternFile(arg.slice(2))) return false;
        continue;
      }
      if (arg.startsWith("-")) {
        if (valueFlags.has(arg)) i++;
        continue;
      }
      if (!patternProvided) {
        patternProvided = true;
        continue;
      }
      if (!this.pathAllowed(arg, cwd, roots)) return deny(`Path not allowed: ${arg}`);
    }
    return true;
  }

  private headTailAllowed(
    args: string[],
    cwd: string,
    roots: string[],
    deny: (reason: string) => boolean,
  ): boolean {
    const valueFlags = new Set(["-n", "-c", "--lines", "--bytes"]);
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (arg.startsWith("-")) {
        if (valueFlags.has(arg)) i++;
        continue;
      }
      if (!this.pathAllowed(arg, cwd, roots)) return deny(`Path not allowed: ${arg}`);
    }
    return true;
  }

  private hexdumpAllowed(
    args: string[],
    cwd: string,
    roots: string[],
    deny: (reason: string) => boolean,
  ): boolean {
    const valueFlags = new Set(["-s", "-n", "-e", "-l", "-c", "-g", "-o"]);
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (arg.startsWith("-")) {
        if (valueFlags.has(arg)) i++;
        continue;
      }
      if (!this.pathAllowed(arg, cwd, roots)) return deny(`Path not allowed: ${arg}`);
    }
    return true;
  }

  private xxdAllowed(
    args: string[],
    cwd: string,
    roots: string[],
    deny: (reason: string) => boolean,
  ): boolean {
    const valueFlags = new Set([
      "-l",
      "-s",
      "-c",
      "-g",
      "-o",
      "-n",
      "-cols",
      "-len",
      "-seek",
      "-groupsize",
      "-name",
    ]);
    const positional: string[] = [];
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (arg.startsWith("-")) {
        if (valueFlags.has(arg)) i++;
        continue;
      }
      positional.push(arg);
    }
    if (positional.length > 2) return deny("xxd accepts at most input and output paths");
    if (positional[0] && !this.pathAllowed(positional[0], cwd, roots)) {
      return deny(`Path not allowed: ${positional[0]}`);
    }
    if (positional[1] && !this.pathAllowed(positional[1], cwd, [this.extractedRoot()])) {
      return deny(`xxd output path outside workspace/extracted: ${positional[1]}`);
    }
    return true;
  }
}

export const commandPolicy = new WhitelistCommandPolicy();
