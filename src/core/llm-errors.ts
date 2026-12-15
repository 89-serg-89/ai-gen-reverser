import type { AgentErrorCode } from "../types";

export class LLMError extends Error {
  constructor(
    message: string,
    readonly code: AgentErrorCode,
    readonly details?: {
      model?: string;
      provider?: string;
      finishReason?: string | null;
      maxTokens?: number;
      usage?: unknown;
      status?: number;
    },
  ) {
    super(message);
    this.name = "LLMError";
  }
}
