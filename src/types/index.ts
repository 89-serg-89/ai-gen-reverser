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

export type GraphicDataFormat =
  | "none"
  | "dune-lzss"
  | "dune-lzss-list"
  | "kosinski"
  | "nemesis"
  | "enigma";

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
  /** Базовый индекс тайлов в tilemap (индексы >= tileBase берутся из tiles как index - tileBase). */
  tileBase?: number;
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

export type SoundDriverKind = "GEMS" | "SMPS" | "custom";

export interface SoundDriverImageConfig {
  /** Смещение Z80-образа драйвера в ROM (не путать с Z80 RAM 0xA00000). */
  address: string | number;
  /**
   * Размер Z80-образа в байтах (0x20..0x2000, размер Z80 RAM). Для сжатого
   * драйвера это верхняя граница распакованного образа и входного потока;
   * в ROM поток занимает меньше байт (см. driver.json: image.romSize).
   */
  size?: number;
  /** Формат сжатия образа в ROM; "kosinski" включает строгое Kosinski-декодирование. */
  compression?: "kosinski";
}

export interface MusicTrackConfig {
  /** Название трека (используется как имя MIDI-трека; необязательно). */
  title?: string;
  /** Смещение банка GEMS-песен в ROM (24-bit указатель драйвера). */
  bankAddress: string | number;
  /** Номер песни в банке (индекс в таблице смещений). */
  songId: number;
  /** Сколько тиков драйвера экспортировать (по умолчанию 3072). */
  durationTicks?: number;
}

export interface GameSoundConfig {
  /** Z80-драйвер, который 68k-код копирует в Z80 RAM (0xA00000-0xA01FFF). */
  z80Driver?: SoundDriverImageConfig;
  /** Именованные музыкальные треки для MidiConverterTool (ключ — имя трека). */
  music?: Record<string, MusicTrackConfig>;
}

export interface LogicFunctionConfig {
  /** Адрес начала функции в ROM (hex-строка или число). */
  address: string | number;
  /** Сколько инструкций дизассемблировать (1..1000, по умолчанию 100). */
  instructionCount?: number;
  /** Пояснение/комментарий к функции (попадает в шапку сгенерированного TS). */
  description?: string;
}

export interface GameLogicConfig {
  /** Именованные ключевые функции логики (ключ — имя TS-функции). */
  functions?: Record<string, LogicFunctionConfig>;
}

export interface GameRemakeConfig {
  /** Название ремейка (по умолчанию name из конфига игры). */
  title?: string;
  /** Ключ трека из sounds.music для заглавного экрана (по умолчанию первый извлечённый трек). */
  titleMusic?: string;
  /** Виртуальный экран ремейка в пикселях (по умолчанию 320x224). */
  viewport?: {
    width?: number;
    height?: number;
  };
}

export interface GameConfig {
  id: string;
  name: string;
  romFile: string;
  soundDriver: SoundDriverKind;
  knownCompression: string[];
  knownAddresses?: Record<string, string>;
  graphics?: GameGraphicsConfig;
  sounds?: GameSoundConfig;
  logic?: GameLogicConfig;
  /** Этап 7.1: параметры экспорта Remake Pack и браузерного ремейка. */
  remake?: GameRemakeConfig;
  notes?: string;
}
