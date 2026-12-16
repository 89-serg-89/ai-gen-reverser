// Базовые типы для AI Genesis Reverser

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  /** Исходная строка аргументов от LLM (сохраняется, если JSON не распарсился) */
  rawArguments?: string;
  /** Ошибка парсинга аргументов tool call */
  parseError?: string;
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
  provider: "openai";
  apiKey?: string;
  model: string;
  /** Для OpenAI-совместимых API (Ollama, локальные прокси и т.п.) */
  baseURL?: string;
}

export interface RomInfo {
  name: string;
  copyright: string;
  consoleName: string;
  domesticName: string;
  overseasName: string;
  productType: string;
  region: string;
  romStart: number;
  romEnd: number;
  ramStart: number;
  ramEnd: number;
  checksum: number;
  calculatedChecksum: number;
  isValid: boolean;
  fileSize: number;
  entryPoint: number; // reset PC из вектора 0x4
  initialStackPointer: number; // SSP из 0x0
  warnings: string[];
}

export interface ExtractedAsset {
  type: "graphic" | "sound" | "logic";
  format: string;
  path: string;
  metadata: Record<string, unknown>;
}

export type GraphicDataFormat = "none" | "dune-lzss" | "dune-lzss-list";

export interface TileSourceConfig {
  address: string | number;
  format?: GraphicDataFormat;
  count?: number;
}

export interface PlaneConfig {
  address: string | number;
  format?: GraphicDataFormat;
  width: number;
  height?: number;
  offsetX?: number;
  offsetY?: number;
  transparentColor0?: boolean;
}

export interface PaletteSegmentConfig {
  address: string | number;
  paletteCount?: number;
  colorCount?: number;
}

export interface TitleScreenConfig {
  tiles: TileSourceConfig;
  planes: PlaneConfig[];
  paletteSegments: PaletteSegmentConfig[];
  viewport?: {
    widthTiles?: number;
    heightTiles?: number;
  };
}

export interface GameGraphicsConfig {
  titleScreen?: TitleScreenConfig;
}

export interface GameConfig {
  id: string;
  name: string;
  romFile: string;
  soundDriver: "GEMS" | "SMPS" | "custom";
  knownCompression: string[];
  knownAddresses?: Record<string, string>;
  graphics?: GameGraphicsConfig;
  notes?: string;
}
