import OpenAI from "openai";
import { LLMConfig, Message, Tool, ToolCall } from "../types/index.js";
import { messageBus } from "./message-bus.js";

export interface LLMResponse {
  content: string;
  toolCalls?: ToolCall[];
  finishReason: string;
}

export interface LLMProvider {
  chat(messages: Message[], tools?: Tool[]): Promise<LLMResponse>;
}

/** Преобразует внутренние сообщения в формат OpenAI Chat Completions API. */
export function toOpenAIMessages(messages: Message[]): OpenAI.ChatCompletionMessageParam[] {
  return messages.map((message): OpenAI.ChatCompletionMessageParam => {
    if (message.role === "assistant") {
      const toolCalls = message.toolCalls?.length
        ? message.toolCalls.map((tc) => ({
            id: tc.id,
            type: "function" as const,
            function: {
              name: tc.name,
              arguments:
                tc.parseError && tc.rawArguments !== undefined
                  ? tc.rawArguments
                  : JSON.stringify(tc.arguments ?? {}),
            },
          }))
        : undefined;

      if (toolCalls) {
        return {
          role: "assistant",
          content: message.content || null,
          tool_calls: toolCalls,
        };
      }
      return { role: "assistant", content: message.content };
    }

    if (message.role === "tool") {
      return {
        role: "tool",
        tool_call_id: message.toolCallId ?? "",
        content: message.content ?? "",
      };
    }

    if (message.role === "system") {
      return { role: "system", content: message.content };
    }

    return { role: "user", content: message.content };
  });
}

/** Безопасно парсит JSON-аргументы tool call; не бросает исключений. */
export function parseToolArguments(raw: string | null | undefined): {
  arguments: Record<string, unknown>;
  rawArguments?: string;
  parseError?: string;
} {
  const text = raw ?? "";
  if (!text.trim()) return { arguments: {} };

  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {
        arguments: {},
        rawArguments: text,
        parseError: "Tool arguments must be a JSON object",
      };
    }
    return { arguments: parsed as Record<string, unknown> };
  } catch (error) {
    return {
      arguments: {},
      rawArguments: text,
      parseError: error instanceof Error ? error.message : String(error),
    };
  }
}

export class OpenAIProvider implements LLMProvider {
  private client: OpenAI;
  private model: string;

  constructor(config: LLMConfig, client?: OpenAI) {
    if (client) {
      this.client = client;
    } else {
      if (!config.apiKey || !config.apiKey.trim()) {
        throw new Error(
          "OPENAI_API_KEY is not set. Добавьте ключ в .env (см. .env.example) или используйте детерминированные команды без LLM.",
        );
      }
      this.client = new OpenAI({
        apiKey: config.apiKey,
        ...(config.baseURL ? { baseURL: config.baseURL } : {}),
      });
    }
    this.model = config.model;
  }

  async chat(messages: Message[], tools?: Tool[]): Promise<LLMResponse> {
    messageBus.log("OpenAI", "debug", "Sending request", {
      messageCount: messages.length,
      toolsCount: tools?.length || 0,
    });

    const openaiTools = (tools ?? []).map((tool) => ({
      type: "function" as const,
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      },
    }));

    const params: OpenAI.ChatCompletionCreateParamsNonStreaming = {
      model: this.model,
      messages: toOpenAIMessages(messages),
    };
    if (openaiTools.length > 0) {
      params.tools = openaiTools;
    }

    const response = await this.client.chat.completions.create(params);
    const choice = response.choices?.[0];
    if (!choice?.message) {
      throw new Error("LLM returned an empty response (no choices)");
    }
    const message = choice.message;

    return {
      content: message.content || "",
      toolCalls: message.tool_calls?.map((tc) => {
        const parsed = parseToolArguments(tc.function.arguments);
        return {
          id: tc.id,
          name: tc.function.name,
          ...parsed,
        };
      }),
      finishReason: choice.finish_reason || "stop",
    };
  }
}

export function createLLMProvider(config: LLMConfig): OpenAIProvider {
  return new OpenAIProvider(config);
}

export interface OptionalLLMResult {
  provider?: LLMProvider;
  /** Причина, по которой провайдер не создан (без секретов). */
  reason?: string;
}

/** Создаёт OpenAI-провайдер из переменных окружения, если ключ задан. */
export function createOptionalLLM(env: NodeJS.ProcessEnv = process.env): OptionalLLMResult {
  const apiKey = env.OPENAI_API_KEY;
  const model = env.OPENAI_MODEL || "gpt-4o";
  if (!apiKey || !apiKey.trim()) {
    return { reason: "OPENAI_API_KEY is not set" };
  }
  try {
    const provider = createLLMProvider({
      provider: "openai",
      apiKey,
      model,
      ...(env.OPENAI_BASE_URL ? { baseURL: env.OPENAI_BASE_URL } : {}),
    });
    return { provider };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { reason: `OpenAI provider initialization failed: ${message}` };
  }
}
