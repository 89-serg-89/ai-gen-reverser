import { execFile } from "child_process";
import { promisify } from "util";
import * as path from "path";
import { Tool, ToolResult } from "../types/index.js";
import { messageBus } from "../core/message-bus.js";
import { commandPolicy } from "./command-policy.js";
import { getAppRoot, getWorkspaceRoot, isInside } from "./path-guard.js";

const execFileAsync = promisify(execFile);
const GIT_OPTS = { timeout: 30000, maxBuffer: 10 * 1024 * 1024 };

export class GitTool implements Tool {
  name = "git";
  description =
    "Выполняет git-операции (commit, status, log, add, diff) только для извлечённых данных в workspace/extracted";

  parameters = {
    type: "object",
    properties: {
      action: { type: "string", enum: ["commit", "status", "log", "add", "diff"], description: "Git действие" },
      message: { type: "string", description: "Сообщение коммита (для action=commit)" },
      files: {
        type: "array",
        items: { type: "string" },
        description: "Пути внутри workspace (для add/commit), например extracted/<game>/header.md",
      },
    },
    required: ["action"],
  };

  private async git(argv: string[], cwd: string): Promise<string> {
    if (!commandPolicy.isAllowed("git", argv, cwd)) {
      throw new Error(`git ${argv.join(" ")} blocked by security policy`);
    }
    const { stdout } = await execFileAsync("git", argv, { cwd, ...GIT_OPTS });
    return stdout.trim();
  }

  private async ensureRepo(cwd: string): Promise<void> {
    try {
      const { stdout } = await execFileAsync("git", ["rev-parse", "--is-inside-work-tree"], {
        cwd,
        ...GIT_OPTS,
      });
      if (stdout.trim() !== "true") throw new Error("not inside git work tree");
    } catch {
      throw new Error(
        `Not a git repository at ${cwd}. На хосте запускайте из корня репозитория; в Docker смонтируйте .git в /app/.git (см. README).`,
      );
    }
  }

  /** Валидирует файлы внутри workspace/extracted и возвращает пути относительно APP_ROOT для git. */
  private toGitPaths(files: string[]): string[] {
    const workspaceRoot = getWorkspaceRoot();
    const extractedRoot = path.join(workspaceRoot, "extracted");
    const appRoot = getAppRoot();

    if (files.length === 0) throw new Error("Explicit files inside workspace/extracted are required");

    return files.map((file) => {
      const abs = path.resolve(workspaceRoot, file);
      if (!isInside(extractedRoot, abs)) {
        throw new Error(`Path must be inside workspace/extracted: ${file}`);
      }
      const rel = path.relative(appRoot, abs);
      if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
        throw new Error(`Path cannot be expressed relative to app root: ${file}`);
      }
      return rel.split(path.sep).join("/");
    });
  }

  async execute(args: Record<string, unknown>): Promise<ToolResult> {
    const action = args.action as string;
    const message = args.message as string;
    const files = (args.files as string[]) ?? [];
    const cwd = getAppRoot();

    try {
      await this.ensureRepo(cwd);

      switch (action) {
        case "status":
          return { toolCallId: "", success: true, data: { status: await this.git(["status", "--porcelain"], cwd) } };
        case "log":
          return { toolCallId: "", success: true, data: { log: await this.git(["log", "--oneline", "-10"], cwd) } };
        case "add": {
          const targets = this.toGitPaths(files);
          await this.git(["add", "--", ...targets], cwd); // "--" — имена файлов не станут флагами
          return { toolCallId: "", success: true, data: { added: files } };
        }
        case "commit": {
          if (!message) return { toolCallId: "", success: false, error: "Commit message is required" };
          const targets = this.toGitPaths(files);
          await this.git(["add", "--", ...targets], cwd);
          const output = await this.git(["commit", "-m", message, "--", ...targets], cwd);
          messageBus.log("GitTool", "info", `Committed: ${message}`);
          return { toolCallId: "", success: true, data: { committed: true, message, files, output } };
        }
        case "diff":
          return { toolCallId: "", success: true, data: { diff: await this.git(["diff", "--stat"], cwd) } };
        default:
          return { toolCallId: "", success: false, error: `Unknown action: ${action}` };
      }
    } catch (error) {
      const e = error as Error;
      return { toolCallId: "", success: false, error: e.message || String(error) };
    }
  }
}
