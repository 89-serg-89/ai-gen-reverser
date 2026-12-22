import OpenAI from "openai";
import { LLMConfig, Message, Tool, ToolCall } from "@ai-gen-reverser/contracts/types.js";
import { messageBus } from "./message-bus.js";
import type { StructuredOutput } from "./structured-output.js";

export interface LLMResponse {
  content: string;
  toolCalls?: ToolCall[];
  finishReason: string;
}

export interface ChatOptions {
  /** Запросить финальный ответ в виде JSON по схеме (OpenAI response_format json_schema). */
  responseFormat?: StructuredOutput;
}

export interface LLMProvider {
  chat(messages: Message[], tools?: Tool[], options?: ChatOptions): Promise<LLMResponse>;
}

/** Строит OpenAI response_format для structured output. */
export function toOpenAIResponseFormat(
  spec: StructuredOutput,
): OpenAI.ChatCompletionCreateParamsNonStreaming["response_format"] {
  return {
    type: "json_schema",
    json_schema: {
      name: spec.name,
      schema: spec.schema,
      strict: spec.strict ?? false,
    },
  };
}

/**
 * Определяет ошибку провайдера, который не поддерживает response_format/json_schema
 * (Ollama и другие OpenAI-совместимые API): в этом случае запрос повторяется без схемы.
 */
export function isStructuredOutputUnsupportedError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { status?: unknown; statusCode?: unknown; message?: unknown; error?: { message?: unknown } };
  const status = typeof candidate.status === "number"
    ? candidate.status
    : typeof candidate.statusCode === "number"
      ? candidate.statusCode
      : undefined;
  if (status !== 400 && status !== 404 && status !== 422) return false;
  const messageParts = [
    typeof candidate.message === "string" ? candidate.message : "",
    typeof candidate.error?.message === "string" ? candidate.error.message : "",
  ];
  const text = messageParts.join(" ");
  if (/response[\s_-]*format|json[\s_-]*schema|structured[\s_-]*output|json[\s_-]*mode/i.test(text)) {
    return true;
  }
  // Некоторые OpenAI-совместимые провайдеры отвечают общим «invalid parameter»/«not supported»
  // про комбинацию tools + response_format, не называя саму схему.
  if (status === 400 || status === 422) {
    if (/\btools?\b/i.test(text) && /(?:invalid|unsupported|not supported|does not support|unknown)/i.test(text)) {
      return true;
    }
  }
  return false;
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
  /** После первого отказа провайдера от json_schema больше не отправляем response_format. */
  private structuredOutputUnsupported = false;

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

  async chat(messages: Message[], tools?: Tool[], options?: ChatOptions): Promise<LLMResponse> {
    const responseFormat =
      options?.responseFormat && !this.structuredOutputUnsupported
        ? toOpenAIResponseFormat(options.responseFormat)
        : undefined;

    messageBus.log("OpenAI", "debug", "Sending request", {
      messageCount: messages.length,
      toolsCount: tools?.length || 0,
      responseFormat: options?.responseFormat?.name,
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
    if (responseFormat) {
      params.response_format = responseFormat;
    }

    let response: OpenAI.ChatCompletion;
    try {
      response = await this.client.chat.completions.create(params);
    } catch (error) {
      if (!responseFormat || !isStructuredOutputUnsupportedError(error)) {
        throw error;
      }
      this.structuredOutputUnsupported = true;
      messageBus.log(
        "OpenAI",
        "warn",
        `Provider does not support response_format json_schema (${options?.responseFormat?.name}); retrying without structured output`,
      );
      const { response_format: _omitted, ...fallbackParams } = params;
      response = await this.client.chat.completions.create(fallbackParams);
    }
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
