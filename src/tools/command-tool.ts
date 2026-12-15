import { exec } from "child_process";
import { promisify } from "util";
import { Tool, ToolResult } from "../types/";
import { messageBus } from "../core/message-bus.js";
import { commandPolicy } from "./command-policy.js";

const execAsync = promisify(exec);

export class CommandTool implements Tool {
  name = "execute_command";
  description =
    "Безопасно выполняет CLI команду в изолированном окружении. Команда должна быть в белом списке (r2, git, cat, ls и т.д.)";

  parameters = {
    type: "object",
    properties: {
      command: {
        type: "string",
        description: 'Команда для выполнения (например, "r2", "git", "cat")',
      },
      args: {
        type: "array",
        items: { type: "string" },
        description: "Аргументы команды",
      },
      cwd: {
        type: "string",
        description: "Рабочая директория (по умолчанию /app)",
      },
    },
    required: ["command", "args"],
  };

  async execute(args: Record<string, unknown>): Promise<ToolResult> {
    const command = args.command as string;
    const commandArgs = args.args as string[];
    const cwd = (args.cwd as string) || "/app";

    if (!commandPolicy.isAllowed(command, commandArgs)) {
      return {
        toolCallId: "",
        success: false,
        error: `Command '${command}' is not allowed by security policy`,
      };
    }

    const fullCommand = `${command} ${commandArgs.join(" ")}`;
    messageBus.log("CommandTool", "debug", `Executing: ${fullCommand}`);

    try {
      const { stdout, stderr } = await execAsync(fullCommand, {
        cwd,
        timeout: 30000,
        maxBuffer: 10 * 1024 * 1024,
      });

      return {
        toolCallId: "",
        success: true,
        data: {
          stdout: stdout.trim(),
          stderr: stderr.trim(),
          exitCode: 0,
        },
      };
    } catch (error) {
      const execError = error as any;
      return {
        toolCallId: "",
        success: false,
        error: execError.message || "Command execution failed",
        data: {
          stdout: execError.stdout || "",
          stderr: execError.stderr || "",
          exitCode: execError.code,
        },
      };
    }
  }
}
