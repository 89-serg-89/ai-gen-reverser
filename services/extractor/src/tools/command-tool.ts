import { execFile } from "child_process";
import { promisify } from "util";
import { Tool, ToolResult } from "@ai-gen-reverser/contracts/types.js";
import { messageBus } from "../core/message-bus.js";
import { commandPolicy } from "./command-policy.js";

const execFileAsync = promisify(execFile);

export interface CommandToolOptions {
  timeoutMs?: number;
}

export class CommandTool implements Tool {
  private timeoutMs: number;
  name = "execute_command";
  description =
    "Безопасно выполняет CLI-команду из белого списка (r2, git, cat, ls...). Без shell: аргументы передаются напрямую. r2 — только для файлов внутри workspace.";

  constructor(options: CommandToolOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? 30000;
  }

  parameters = {
    type: "object",
    properties: {
      command: { type: "string", description: 'Команда ("r2", "git", "cat"...)' },
      args: { type: "array", items: { type: "string" }, description: "Аргументы команды" },
      cwd: { type: "string", description: "Рабочая директория внутри /app (по умолчанию cwd процесса)" },
    },
    required: ["command", "args"],
  };

  async execute(args: Record<string, unknown>): Promise<ToolResult> {
    const command = args.command as string;
    const commandArgs = (args.args as string[]) ?? [];
    const cwd = (args.cwd as string) || process.cwd();

    if (!commandPolicy.isAllowed(command, commandArgs, cwd)) {
      return { toolCallId: "", success: false, error: `Command '${command}' is not allowed by security policy` };
    }

    messageBus.log("CommandTool", "debug", `Executing: ${command} ${commandArgs.join(" ")}`);
    try {
      // execFile: без shell, ";" и "$()" в аргументах безвредны
      const { stdout, stderr } = await execFileAsync(command, commandArgs, {
        cwd,
        timeout: this.timeoutMs,
        maxBuffer: 10 * 1024 * 1024,
      });
      return { toolCallId: "", success: true, data: { stdout: stdout.trim(), stderr: stderr.trim(), exitCode: 0 } };
    } catch (error) {
      const e = error as any;
      return {
        toolCallId: "",
        success: false,
        error: e.message || "Command execution failed",
        data: { stdout: e.stdout || "", stderr: e.stderr || "", exitCode: e.code ?? null },
      };
    }
  }
}
