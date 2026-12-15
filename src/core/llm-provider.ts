import OpenAI from "openai";
import { LLMConfig, Message, Tool } from "../types/index.js";
import { messageBus } from "./message-bus.js";

export interface LLMResponse {
  content: string;
  toolCalls?: Array<{
    id: string;
    name: string;
    arguments: Record<string, unknown>;
  }>;
  finishReason: string;
}

export class OpenAIProvider {
  private client: OpenAI;
  private model: string;

  constructor(config: LLMConfig) {
    this.client = new OpenAI({ apiKey: config.apiKey });
    this.model = config.model;
  }

  async chat(messages: Message[], tools?: Tool[]): Promise<LLMResponse> {
    messageBus.log("OpenAI", "debug", "Sending request", {
      messageCount: messages.length,
      toolsCount: tools?.length || 0,
    });

    const openaiTools = tools?.map((tool) => ({
      type: "function" as const,
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      },
    }));

    const response = await this.client.chat.completions.create({
      model: this.model,
      messages: messages as OpenAI.ChatCompletionMessageParam[],
      tools: openaiTools,
    });

    const choice = response.choices[0];
    const message = choice.message;

    return {
      content: message.content || "",
      toolCalls: message.tool_calls?.map((tc) => ({
        id: tc.id,
        name: tc.function.name,
        arguments: JSON.parse(tc.function.arguments),
      })),
      finishReason: choice.finish_reason || "stop",
    };
  }
}

export function createLLMProvider(config: LLMConfig): OpenAIProvider {
  return new OpenAIProvider(config);
}
