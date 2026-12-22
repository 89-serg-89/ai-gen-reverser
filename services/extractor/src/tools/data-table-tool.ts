import * as fs from "fs";
import * as path from "path";
import { Tool, ToolResult } from "@ai-gen-reverser/contracts/types.js";
import { messageBus } from "../core/message-bus.js";
import {
  extractDataTable,
  type ExtractedDataTable,
} from "@ai-gen-reverser/contracts/gameplay.js";
import { resolveExistingInsideWorkspace, resolveExtractedOutputPath } from "@ai-gen-reverser/contracts/node/path-guard.js";

const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * Этап 7.5: детерминированное извлечение таблиц данных игры из ROM
 * (объекты/статы/константы по описанию logic.data.tables).
 */
export class DataTableTool implements Tool {
  name = "extract_data_table";
  description =
    "Извлекает бинарные таблицы данных игры из ROM по описанию { tables: { <id>: { address, entrySize, count, fields } } } и возвращает строки с типизированными полями (u8/i8/u16/i16/u32/i32). Может сохранить JSON только внутри workspace/extracted.";

  parameters = {
    type: "object",
    properties: {
      romPath: { type: "string", description: "Путь к ROM внутри workspace" },
      game: { type: "string", description: "id игры (каталог extracted/<game>)" },
      tables: {
        type: "object",
        description:
          "Карта таблиц: { <id>: { address, entrySize, count, fields: [{ name, offset, type }] } }",
      },
      id: {
        type: "string",
        description: "Необязательно: извлечь только одну таблицу по id",
      },
      outputPath: {
        type: "string",
        description: "Необязательно: путь сохранения JSON внутри extracted/",
      },
    },
    required: ["romPath", "tables"],
  };

  async execute(args: Record<string, unknown>): Promise<ToolResult> {
    const fail = (error: string): ToolResult => ({ toolCallId: "", success: false, error });
    const romPath = args.romPath;
    if (typeof romPath !== "string" || romPath.trim().length === 0) return fail("romPath is required");
    if (args.tables === undefined || args.tables === null || typeof args.tables !== "object" || Array.isArray(args.tables)) {
      return fail("tables must be an object mapping table id to config");
    }

    const game = typeof args.game === "string" && args.game.trim().length > 0 ? args.game.trim() : "game";
    if (!IDENTIFIER.test(game)) return fail(`Invalid game id: '${game}'`);

    let absRom: string;
    try {
      absRom = await resolveExistingInsideWorkspace(romPath, "ROM path");
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }

    let absOut: string | null = null;
    if (args.outputPath !== undefined) {
      if (typeof args.outputPath !== "string" || args.outputPath.length === 0) {
        return fail("outputPath must be a string");
      }
      try {
        absOut = await resolveExtractedOutputPath(args.outputPath);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return fail(message.startsWith("outputPath ") ? message : `Invalid outputPath: ${message}`);
      }
    }

    let rom: Buffer;
    try {
      rom = fs.readFileSync(absRom);
    } catch (error) {
      return fail(`ROM read failed: ${error instanceof Error ? error.message : String(error)}`);
    }

    const filterId = typeof args.id === "string" && args.id.trim().length > 0 ? args.id.trim() : undefined;
    const tableMap = args.tables as Record<string, unknown>;
    if (filterId !== undefined && !Object.hasOwn(tableMap, filterId)) {
      return fail(`Table '${filterId}' is not defined in tables`);
    }

    const tables: ExtractedDataTable[] = [];
    try {
      for (const [id, config] of Object.entries(tableMap)) {
        if (filterId !== undefined && id !== filterId) continue;
        tables.push(extractDataTable(rom, id, config));
      }
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }

    try {
      let savedPath: string | null = null;
      if (absOut) {
        fs.mkdirSync(path.dirname(absOut), { recursive: true });
        fs.writeFileSync(
          absOut,
          `${JSON.stringify({ schemaVersion: 1, game, tables }, null, 2)}\n`,
          "utf-8",
        );
        savedPath = absOut;
        messageBus.log("DataTableTool", "info", `Data tables saved: ${absOut}`);
      }
      return {
        toolCallId: "",
        success: true,
        data: { game, tables, savedPath },
      };
    } catch (error) {
      return fail(`Failed to save data tables: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
