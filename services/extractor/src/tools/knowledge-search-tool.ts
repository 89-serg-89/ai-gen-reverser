import { Tool, ToolResult } from "@ai-gen-reverser/contracts/types.js";
import {
  formatKnowledgeMatches,
  searchKnowledge,
  type KnowledgeSearchOptions,
} from "../core/knowledge.js";

export interface KnowledgeSearchToolOptions {
  /** Переопределить корень базы знаний (для тестов). */
  rootDir?: string;
}

/** Инструмент RAG: поиск релевантных секций в локальной документации `knowledge/`. */
export class KnowledgeSearchTool implements Tool {
  name = "search_knowledge";
  description =
    "Ищет релевантные разделы в локальной базе знаний knowledge/ (карта памяти Genesis, VDP, звуковые драйверы GEMS/SMPS, сжатие, шаблоны M68k-логики, перевод M68k→TS). Возвращает найденные секции с путями и текстом.";
  parameters = {
    type: "object",
    properties: {
      query: {
        type: "string",
        description: "Поисковый запрос по теме (например, 'VDP контрольный порт палитра CRAM' или 'GEMS музыкальный банк').",
      },
      maxResults: {
        type: "number",
        description: "Максимум секций (1..20, по умолчанию 5).",
      },
      maxChars: {
        type: "number",
        description: "Максимум символов в отформатированном тексте (1..100000, по умолчанию 3000).",
      },
    },
    required: ["query"],
  };
  private rootDir?: string;

  constructor(options: KnowledgeSearchToolOptions = {}) {
    this.rootDir = options.rootDir;
  }

  async execute(args: Record<string, unknown>): Promise<ToolResult> {
    const query = args.query;
    if (typeof query !== "string" || query.trim().length === 0) {
      return { toolCallId: "", success: false, error: "query is required and must be a non-empty string" };
    }

    const options: KnowledgeSearchOptions = {};
    if (this.rootDir) options.rootDir = this.rootDir;
    if (typeof args.maxResults === "number") options.maxResults = args.maxResults;

    try {
      const result = searchKnowledge(query, options);
      const maxChars = typeof args.maxChars === "number" ? args.maxChars : undefined;
      const formatted = formatKnowledgeMatches(result.matches, maxChars);
      return {
        toolCallId: "",
        success: true,
        data: {
          query: result.query,
          terms: result.terms,
          totalChunks: result.totalChunks,
          matches: result.matches.map((match) => ({
            path: match.path,
            title: match.title,
            heading: match.heading,
            score: match.score,
          })),
          text: formatted.text,
          truncated: formatted.truncated,
          ...(result.matches.length === 0
            ? { note: "No matching sections in knowledge/. Try different keywords (English or Russian)." }
            : {}),
        },
      };
    } catch (error) {
      return {
        toolCallId: "",
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
}
