import { Agent, Message, Tool, ToolCall, ToolResult } from "../types/index.js";
import { LLMProvider, LLMResponse } from "./llm-provider.js";
import { messageBus } from "./message-bus.js";
import type { StructuredOutput } from "./structured-output.js";

function serializeToolResult(data: unknown): string {
  if (data === undefined) return "{}";
  const serialized = JSON.stringify(data);
  return serialized === undefined ? "{}" : serialized;
}

export class BaseAgent implements Agent {
  name: string;
  systemPrompt: string;
  tools: Tool[];
  private llm: LLMProvider;
  private messages: Message[] = [];
  private maxIterations: number;
  /** Если задано, каждый chat-запрос просит финальный JSON-ответ по схеме (structured output). */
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

      const response: LLMResponse = await this.llm.chat(
        this.messages,
        this.tools,
        this.structuredOutput ? { responseFormat: this.structuredOutput } : undefined,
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
        if (!response.content) {
          messageBus.log(
            this.name,
            "warn",
            `Task completed without content (finishReason: ${response.finishReason})`,
          );
        }
        messageBus.log(this.name, "info", `Task completed after ${iterations} iterations`);
        return response.content;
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
