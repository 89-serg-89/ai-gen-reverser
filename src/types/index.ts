// Базовые типы для AI Genesis Reverser

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface ToolResult {
  toolCallId: string;
  success: boolean;
  data?: unknown;
  error?: string;
}

export interface Message {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  toolCalls?: ToolCall[];
  toolCallId?: string;
}

export interface Tool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  execute: (args: Record<string, unknown>) => Promise<ToolResult>;
}

export interface Agent {
  name: string;
  systemPrompt: string;
  tools: Tool[];
  run: (task: string) => Promise<string>;
}

export interface LLMConfig {
  provider: "openai" | "anthropic" | "ollama";
  apiKey?: string;
  baseUrl?: string;
  model: string;
}

export interface RomInfo {
  name: string;
  copyright: string;
  consoleName: string;
  domesticName: string;
  overseasName: string;
  productType: string;
  romStart: number;
  romEnd: number;
  ramStart: number;
  ramEnd: number;
  checksum: number;
  calculatedChecksum: number;
  isValid: boolean;
}

export interface ExtractedAsset {
  type: "graphic" | "sound" | "logic";
  format: string;
  path: string;
  metadata: Record<string, unknown>;
}

export interface GameConfig {
  id: string;
  name: string;
  romFile: string;
  soundDriver: "GEMS" | "SMPS" | "custom";
  knownCompression: string[];
  knownAddresses?: Record<string, number>;
}
