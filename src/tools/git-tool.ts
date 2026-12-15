import { execFile } from "child_process";
import { promisify } from "util";
import { Tool, ToolResult } from "../types/index.js";
import { messageBus } from "../core/message-bus.js";
import { commandPolicy } from "./command-policy.js";

const execFileAsync = promisify(execFile);
const GIT_OPTS = { timeout: 30000, maxBuffer: 10 * 1024 * 1024 };

export class GitTool implements Tool {
  name = "git";
  description = "Выполняет git-операции (commit, status, log, add, diff) для версионирования извлечённых данных";

  parameters = {
    type: "object",
    properties: {
      action: { type: "string", enum: ["commit", "status", "log", "add", "diff"], description: "Git действие" },
      message: { type: "string", description: "Сообщение коммита (для action=commit)" },
      files: { type: "array", items: { type: "string" }, description: "Список файлов (для action=add)" },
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

  async execute(args: Record<string, unknown>): Promise<ToolResult> {
    const action = args.action as string;
    const message = args.message as string;
    const files = (args.files as string[]) ?? [];
    const cwd = process.env.APP_ROOT || process.cwd(); // в Docker /app

    try {
      switch (action) {
        case "status":
          return { toolCallId: "", success: true, data: { status: await this.git(["status", "--porcelain"], cwd) } };
        case "log":
          return { toolCallId: "", success: true, data: { log: await this.git(["log", "--oneline", "-10"], cwd) } };
        case "add": {
          const targets = files.length ? files : ["."];
          await this.git(["add", "--", ...targets], cwd); // "--" — имена файлов не станут флагами
          return { toolCallId: "", success: true, data: { added: targets } };
        }
        case "commit": {
          if (!message) return { toolCallId: "", success: false, error: "Commit message is required" };
          await this.git(["add", "--", "."], cwd);
          const output = await this.git(["commit", "-m", message], cwd); // message — один argv, кавычки/;$() безвредны
          messageBus.log("GitTool", "info", `Committed: ${message}`);
          return { toolCallId: "", success: true, data: { committed: true, message, output } };
        }
        case "diff":
          return { toolCallId: "", success: true, data: { diff: await this.git(["diff", "--stat"], cwd) } };
        default:
          return { toolCallId: "", success: false, error: `Unknown action: ${action}` };
      }
    } catch (error) {
      return { toolCallId: "", success: false, error: String(error) };
    }
  }
}
