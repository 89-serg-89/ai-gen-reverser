import { execFile } from "child_process";
import { promisify } from "util";
import { Tool, ToolResult } from "@ai-gen-reverser/contracts/types.js";
import { commandPolicy } from "./command-policy.js";
import { getAppRoot } from "@ai-gen-reverser/contracts/node/path-guard.js";

const execFileAsync = promisify(execFile);
const GIT_OPTS = { timeout: 30000, maxBuffer: 10 * 1024 * 1024 };

export class GitTool implements Tool {
  name = "git";
  description =
    "Выполняет read-only git-операции (status, log, diff) в корне репозитория. workspace/extracted не версионируется (производные данных ROM)";

  parameters = {
    type: "object",
    properties: {
      action: { type: "string", enum: ["status", "log", "diff"], description: "Git действие" },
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

  async execute(args: Record<string, unknown>): Promise<ToolResult> {
    const action = args.action as string;
    const cwd = getAppRoot();

    try {
      await this.ensureRepo(cwd);

      switch (action) {
        case "status":
          return { toolCallId: "", success: true, data: { status: await this.git(["status", "--porcelain"], cwd) } };
        case "log":
          return { toolCallId: "", success: true, data: { log: await this.git(["log", "--oneline", "-10"], cwd) } };
        case "diff":
          return { toolCallId: "", success: true, data: { diff: await this.git(["diff", "--stat"], cwd) } };
        case "add":
        case "commit":
          return {
            toolCallId: "",
            success: false,
            error:
              "workspace/extracted не версионируется: извлечённые данные — производные от лицензированного ROM. Коммит не выполняется.",
          };
        default:
          return { toolCallId: "", success: false, error: `Unknown action: ${action}` };
      }
    } catch (error) {
      const e = error as Error;
      return { toolCallId: "", success: false, error: e.message || String(error) };
    }
  }
}
