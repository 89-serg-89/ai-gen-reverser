import * as fs from "fs/promises";
import * as path from "path";
import { getWorkspaceRoot, isInside, resolveRealPath } from "@ai-gen-reverser/contracts/node/path-guard.js";
import { Tool, ToolResult } from "@ai-gen-reverser/contracts/types.js";
import { messageBus } from "../core/message-bus.js";

export class WorkspaceTool implements Tool {
  name = "workspace";
  description =
    "Работа с файлами в workspace: чтение из extracted/roms, запись/создание/удаление только в workspace/extracted";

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
    const workspaceRoot = getWorkspaceRoot();
    const extractedRoot = path.join(workspaceRoot, "extracted");
    const romsRoot = path.join(workspaceRoot, "roms");
    const fullPath = path.resolve(workspaceRoot, filePath);

    if (!isInside(workspaceRoot, fullPath)) {
      return { toolCallId: "", success: false, error: `Path escapes workspace: ${filePath}` };
    }

    const writable = action === "write" || action === "mkdir" || action === "delete";
    const allowedRoots = writable ? [extractedRoot] : [extractedRoot, romsRoot];
    const normalize = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);

    try {
      const realPath = await resolveRealPath(fullPath);
      const realAllowedRoots = await Promise.all(allowedRoots.map((root) => resolveRealPath(root)));
      if (!realAllowedRoots.some((root) => isInside(normalize(root), normalize(realPath)))) {
        return {
          toolCallId: "",
          success: false,
          error:
            action === "read" || action === "list"
              ? `Read is allowed only inside workspace/extracted or workspace/roms: ${filePath}`
              : `Write/delete is allowed only inside workspace/extracted: ${filePath}`,
        };
      }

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
          if (path.resolve(fullPath) === path.resolve(extractedRoot)) {
            return { toolCallId: "", success: false, error: "Refusing to delete workspace/extracted root" };
          }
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
