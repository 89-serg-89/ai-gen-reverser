import { exec } from "child_process";
import { promisify } from "util";
import { Tool, ToolResult } from "../types";
import { messageBus } from "../core/message-bus.js";

const execAsync = promisify(exec);

export class GitTool implements Tool {
  name = "git";
  description = "Выполняет git-операции (commit, status, log, add) для версионирования извлечённых данных";

  parameters = {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["commit", "status", "log", "add", "diff"],
        description: "Git действие",
      },
      message: {
        type: "string",
        description: "Сообщение коммита (для action=commit)",
      },
      files: {
        type: "array",
        items: { type: "string" },
        description: "Список файлов (для action=add)",
      },
    },
    required: ["action"],
  };

  async execute(args: Record<string, unknown>): Promise<ToolResult> {
    const action = args.action as string;
    const message = args.message as string;
    const files = args.files as string[];
    const cwd = "/app";

    try {
      switch (action) {
        case "status": {
          const { stdout } = await execAsync("git status --porcelain", { cwd });
          return { toolCallId: "", success: true, data: { status: stdout } };
        }

        case "log": {
          const { stdout } = await execAsync("git log --oneline -10", { cwd });
          return { toolCallId: "", success: true, data: { log: stdout } };
        }

        case "add": {
          const filesStr = files?.join(" ") || ".";
          await execAsync(`git add ${filesStr}`, { cwd });
          return { toolCallId: "", success: true, data: { added: files } };
        }

        case "commit": {
          if (!message) {
            return { toolCallId: "", success: false, error: "Commit message is required" };
          }
          await execAsync("git add .", { cwd });
          const { stdout } = await execAsync(`git commit -m "${message}"`, { cwd });
          messageBus.log("GitTool", "info", `Committed: ${message}`);
          return { toolCallId: "", success: true, data: { committed: true, message } };
        }

        case "diff": {
          const { stdout } = await execAsync("git diff --stat", { cwd });
          return { toolCallId: "", success: true, data: { diff: stdout } };
        }

        default:
          return { toolCallId: "", success: false, error: `Unknown action: ${action}` };
      }
    } catch (error) {
      return { toolCallId: "", success: false, error: String(error) };
    }
  }
}
