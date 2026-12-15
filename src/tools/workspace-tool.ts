import * as fs from "fs/promises";
import * as path from "path";
import { getWorkspaceRoot, isInside } from "./path-guard.js";
import { Tool, ToolResult } from "../types/index.js";
import { messageBus } from "../core/message-bus.js";

export class WorkspaceTool implements Tool {
  name = "workspace";
  description = "Работа с файлами в workspace (чтение, запись, создание директорий, список файлов)";

  parameters = {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["read", "write", "mkdir", "list", "delete"],
        description: "Действие с файлом",
      },
      path: {
        type: "string",
        description: "Путь к файлу относительно workspace",
      },
      content: {
        type: "string",
        description: "Содержимое для записи (только для action=write)",
      },
    },
    required: ["action", "path"],
  };

  async execute(args: Record<string, unknown>): Promise<ToolResult> {
    const action = args.action as string;
    const filePath = args.path as string;
    const fileContent = args.content as string;
    const basePath = getWorkspaceRoot();
    const fullPath = path.resolve(basePath, filePath);
    if (!isInside(basePath, fullPath)) {
      return { toolCallId: "", success: false, error: `Path escapes workspace: ${filePath}` };
    }

    try {
      switch (action) {
        case "read": {
          const data = await fs.readFile(fullPath, "utf-8");
          return { toolCallId: "", success: true, data: { content: data, path: filePath } };
        }

        case "write": {
          await fs.mkdir(path.dirname(fullPath), { recursive: true });
          await fs.writeFile(fullPath, fileContent, "utf-8");
          messageBus.log("WorkspaceTool", "info", `File written: ${filePath}`);
          return { toolCallId: "", success: true, data: { path: filePath } };
        }

        case "mkdir": {
          await fs.mkdir(fullPath, { recursive: true });
          return { toolCallId: "", success: true, data: { path: filePath } };
        }

        case "list": {
          const files = await fs.readdir(fullPath);
          return { toolCallId: "", success: true, data: { files, path: filePath } };
        }

        case "delete": {
          await fs.rm(fullPath, { recursive: true, force: true });
          return { toolCallId: "", success: true, data: { deleted: filePath } };
        }

        default:
          return { toolCallId: "", success: false, error: `Unknown action: ${action}` };
      }
    } catch (error) {
      return { toolCallId: "", success: false, error: String(error) };
    }
  }
}
