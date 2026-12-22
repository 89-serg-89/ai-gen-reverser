import { Agent, Message, Tool, ToolCall, ToolResult } from "@ai-gen-reverser/contracts/types.js";
import { LLMProvider, LLMResponse } from "./llm-provider.js";
import { messageBus } from "./message-bus.js";
import { hasJsonObject } from "./llm-json.js";
import type { StructuredOutput } from "./structured-output.js";

function serializeToolResult(data: unknown): string {
  if (data === undefined) return "{}";
  const serialized = JSON.stringify(data);
  return serialized === undefined ? "{}" : serialized;
}

/** Проверяет, что ответ модели уже содержит JSON-объект (в т.ч. с текстом вокруг/fence). */
function isJsonObjectContent(content: string): boolean {
  return hasJsonObject(content);
}

export class BaseAgent implements Agent {
  name: string;
  systemPrompt: string;
  tools: Tool[];
  private llm: LLMProvider;
  private messages: Message[] = [];
  private maxIterations: number;
  /**
   * Если задано, агент просит финальный JSON-ответ по схеме (structured output).
   * Схема никогда не комбинируется с tools: провайдеры, которые молча игнорируют tools
   * при json_schema, не ломают tool-calling; при необходимости схема запрашивается
   * отдельным финальным вызовом без tools.
   */
  structuredOutput?: StructuredOutput;

  constructor(
    name: string,
    systemPrompt: string,
    tools: Tool[],
    llm: LLMProvider,
    maxIterations = 20,
    structuredOutput?: StructuredOutput,
  ) {
    this.name = name;
    this.systemPrompt = systemPrompt;
    this.tools = tools;
    this.llm = llm;
    this.maxIterations = maxIterations;
    this.structuredOutput = structuredOutput;
  }

  async run(task: string): Promise<string> {
    messageBus.log(this.name, "info", `Starting task: ${task}`);

    this.messages = [
      { role: "system", content: this.systemPrompt },
      { role: "user", content: task },
    ];

    let iterations = 0;

    while (iterations < this.maxIterations) {
      iterations++;

      // response_format не отправляется вместе с tools: часть OpenAI-совместимых
      // провайдеров молча игнорирует tools при json_schema. Если tools есть, схема
      // запрашивается только на финальном шаге отдельным вызовом без инструментов.
      const withTools = this.tools.length > 0;
      const response: LLMResponse = await this.llm.chat(
        this.messages,
        this.tools,
        this.structuredOutput && !withTools ? { responseFormat: this.structuredOutput } : undefined,
      );
      const toolCalls = response.toolCalls ?? [];

      if (response.content || toolCalls.length > 0) {
        const assistantMessage: Message = {
          role: "assistant",
          content: response.content ?? "",
        };
        if (toolCalls.length > 0) {
          assistantMessage.toolCalls = toolCalls;
        }
        this.messages.push(assistantMessage);
      }

      if (toolCalls.length === 0) {
        let content = response.content;
        if (this.structuredOutput && withTools && !isJsonObjectContent(content)) {
          // Финальный шаг: просим схему без tools, чтобы провайдер вернул JSON по схеме,
          // но не терял tool-calling на предыдущих итерациях. При ошибке/пустом ответе
          // сохраняем исходный ответ ассистента.
          const originalContent = content;
          try {
            const finalResponse: LLMResponse = await this.llm.chat(this.messages, [], {
              responseFormat: this.structuredOutput,
            });
            if (finalResponse.content && finalResponse.content.trim().length > 0) {
              content = finalResponse.content;
            } else {
              content = originalContent;
              messageBus.log(
                this.name,
                "warn",
                `Structured output call returned no content (finishReason: ${finalResponse.finishReason}); keeping original response`,
              );
            }
          } catch (error) {
            content = originalContent;
            messageBus.log(
              this.name,
              "warn",
              `Structured output call failed (${error instanceof Error ? error.message : String(error)}); keeping original response`,
            );
          }
        }
        if (!content) {
          messageBus.log(
            this.name,
            "warn",
            `Task completed without content (finishReason: ${response.finishReason})`,
          );
        }
        messageBus.log(this.name, "info", `Task completed after ${iterations} iterations`);
        return content;
      }

      for (const toolCall of toolCalls) {
        let result: ToolResult;
        if (toolCall.parseError) {
          result = {
            toolCallId: toolCall.id,
            success: false,
            error: `Invalid tool arguments JSON: ${toolCall.parseError}`,
          };
          messageBus.log(this.name, "warn", result.error ?? "Invalid tool arguments");
        } else {
          result = await this.executeTool(toolCall);
        }
        result = { ...result, toolCallId: toolCall.id };

        this.messages.push({
          role: "tool",
          content: result.success
            ? serializeToolResult(result.data)
            : `Error: ${result.error ?? "Unknown tool error"}`,
          toolCallId: toolCall.id,
        });
      }
    }

    throw new Error(`Agent ${this.name} exceeded max iterations (${this.maxIterations})`);
  }

  private async executeTool(toolCall: ToolCall): Promise<ToolResult> {
    const tool = this.tools.find((t) => t.name === toolCall.name);

    if (!tool) {
      messageBus.log(this.name, "warn", `Tool not found: ${toolCall.name}`);
      return {
        toolCallId: toolCall.id,
        success: false,
        error: `Tool '${toolCall.name}' not found`,
      };
    }

    messageBus.log(this.name, "debug", `Executing tool: ${toolCall.name}`, toolCall.arguments);

    try {
      const result = await tool.execute(toolCall.arguments);
      messageBus.log(this.name, "debug", `Tool ${toolCall.name} completed`, result);
      return { ...result, toolCallId: toolCall.id };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      messageBus.log(this.name, "error", `Tool ${toolCall.name} failed: ${errorMessage}`);
      return {
        toolCallId: toolCall.id,
        success: false,
        error: errorMessage,
      };
    }
  }

  getMessages(): Message[] {
    return [...this.messages];
  }

  clearHistory(): void {
    this.messages = [];
  }
}
