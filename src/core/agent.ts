import type { ZodTypeAny } from "zod";
import { LLMProvider } from "./llm-provider.js";
import { SharedContext } from "./shared-context.js";
import { MessageBus } from "./message-bus.js";
import type { Message, AgentResult } from "../types";

export abstract class BaseAgent {
  protected llm: LLMProvider;
  protected name: string;
  protected systemPrompt: string;
  protected context?: SharedContext;
  protected messageBus?: MessageBus;

  constructor(name: string, llm: LLMProvider, systemPrompt: string, context?: SharedContext, messageBus?: MessageBus) {
    this.name = name;
    this.llm = llm;
    this.systemPrompt = systemPrompt;
    this.context = context;
    this.messageBus = messageBus;
  }

  abstract execute(input: any): Promise<AgentResult>;

  protected async callLLM(userMessage: string): Promise<string> {
    console.log(`[${this.name}] Запрос к LLM...`);
    return this.llm.chat([
      { role: "system", content: this.systemPrompt },
      { role: "user", content: userMessage },
    ]);
  }

  protected async callLLMJson(userMessage: string, schema: ZodTypeAny, name: string): Promise<string> {
    console.log(`[${this.name}] Запрос к LLM (json)...`);
    return this.llm.chatJSON(
      [
        { role: "system", content: this.systemPrompt },
        { role: "user", content: userMessage },
      ],
      { schema, name },
    );
  }

  /**
   * Отправить сообщение другому агенту
   */
  protected sendMessage(to: string, type: "request" | "response" | "feedback", payload: any): void {
    if (this.messageBus) {
      this.messageBus.send(this.name, to, type, payload);
    }
  }

  /**
   * Получить сообщения от другого агента
   */
  protected getMessagesFrom(from: string, type?: "request" | "response" | "feedback") {
    if (this.messageBus) {
      return this.messageBus.getMessagesFor(this.name, type).filter((m) => m.from === from);
    }
    return [];
  }
}
