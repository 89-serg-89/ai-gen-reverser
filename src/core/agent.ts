import { Agent, Message, Tool, ToolCall, ToolResult } from "../types/index.js";
import { OpenAIProvider, LLMResponse } from "./llm-provider.js";
import { messageBus } from "./message-bus.js";

export class BaseAgent implements Agent {
  name: string;
  systemPrompt: string;
  tools: Tool[];
  private llm: OpenAIProvider;
  private messages: Message[] = [];

  constructor(name: string, systemPrompt: string, tools: Tool[], llm: OpenAIProvider) {
    this.name = name;
    this.systemPrompt = systemPrompt;
    this.tools = tools;
    this.llm = llm;
  }

  async run(task: string): Promise<string> {
    messageBus.log(this.name, "info", `Starting task: ${task}`);

    this.messages = [
      { role: "system", content: this.systemPrompt },
      { role: "user", content: task },
    ];

    let iterations = 0;
    const maxIterations = 20;

    while (iterations < maxIterations) {
      iterations++;

      const response: LLMResponse = await this.llm.chat(this.messages, this.tools);

      if (response.content) {
        this.messages.push({
          role: "assistant",
          content: response.content,
          toolCalls: response.toolCalls,
        });
      }

      if (!response.toolCalls || response.toolCalls.length === 0) {
        messageBus.log(this.name, "info", `Task completed after ${iterations} iterations`);
        return response.content;
      }

      for (const toolCall of response.toolCalls) {
        const result = await this.executeTool(toolCall);

        this.messages.push({
          role: "tool",
          content: result.success ? JSON.stringify(result.data) : `Error: ${result.error}`,
          toolCallId: toolCall.id,
        });
      }
    }

    throw new Error(`Agent ${this.name} exceeded max iterations (${maxIterations})`);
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
      return result;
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
