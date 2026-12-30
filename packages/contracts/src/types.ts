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

/** Этап 7.2: явное описание SAT-подобной записи спрайта (для Dune/кастомных форматов). */
export interface SpriteEntryDefinitionConfig {
  /** Индекс первого тайла в декодированном tileset (column-major: up->down->left->right). */
  tile: number | string;
  widthTiles?: number;
  heightTiles?: number;
  x?: number;
  y?: number;
  paletteLine?: number;
  hflip?: boolean;
  vflip?: boolean;
  priority?: boolean;
  link?: number;
}

export type SpriteSourceConfig =
  | {
      type: "sat";
      /** Смещение таблицы SAT в ROM (8 байт на запись, big-endian 68k-порядок). */
      address: string | number;
      /** Число записей при чтении без обхода link-цепочки (1..80). */
      count?: number;
      /** Идти по link-цепочке от записи 0 (по умолчанию true). */
      followLinks?: boolean;
    }
  | {
      type: "definitions";
      entries: SpriteEntryDefinitionConfig[];
    };

export interface SpriteAnimationFrameConfig {
  /** Индекс записи (SAT index или позиция в definitions.entries). */
  index: number;
  durationMs?: number;
}

export interface SpriteAnimationConfig {
  loop?: boolean;
  frames: SpriteAnimationFrameConfig[];
}

/** Этап 7.2: описание спрайта/спрайт-листа в graphics.sprites.<name>. */
export interface SpriteConfig {
  tiles: TileSourceConfig;
  paletteSegments: PaletteSegmentConfig[];
  source: SpriteSourceConfig;
  /** Анимации; по умолчанию создаётся 'default' из всех кадров. */
  animations?: Record<string, SpriteAnimationConfig>;
  defaultFrameDurationMs?: number;
  /** Точка привязки кадра (по умолчанию 0,0 — левый верхний угол). */
  origin?: { x?: number; y?: number };
  hitbox?: { x: number; y: number; width: number; height: number };
  /** Максимальная ширина атласа в пикселях (по умолчанию 256). */
  atlasWidth?: number;
}

export interface GameGraphicsConfig {
  titleScreen?: TitleScreenConfig;
  /** Этап 7.2: именованные спрайт-атласы и анимации. */
  sprites?: Record<string, SpriteConfig>;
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
  /** Ключ набора патчей sounds.patches (FM/PSG/PCM), используемого треком. */
  patches?: string;
}

/** Этап 7.4: банк FM/PSG/PCM-патчей GEMS (таблицы-смещения в ROM). */
export interface SoundPatchBankConfig {
  /** Таблица FM/PSG/DAC-инструментов (GEMS patch table: offset-таблица + 0x27-записи). */
  fmTableAddress: string | number;
  /** Таблица PSG-инструментов (offset-таблица + 0x20-записи). */
  psgTableAddress?: string | number;
  /** Таблица DAC/PCM-сэмплов (12-байтные записи + 8-bit PCM). */
  pcmTableAddress?: string | number;
}

/** Этап 7.4: SFX/60Hz effect-clock трек из GEMS-банка песен. */
export interface SoundSfxConfig {
  title?: string;
  bankAddress: string | number;
  songId: number;
  /** Длительность в тиках/кадрах (по умолчанию 600; для 0x6D — кадры 60Hz). */
  durationTicks?: number;
  patches?: string;
  loop?: boolean;
}

export interface GameSoundConfig {
  /** Z80-драйвер, который 68k-код копирует в Z80 RAM (0xA00000-0xA01FFF). */
  z80Driver?: SoundDriverImageConfig;
  /** Именованные музыкальные треки для MidiConverterTool (ключ — имя трека). */
  music?: Record<string, MusicTrackConfig>;
  /** Этап 7.4: именованные наборы патчей (FM/PSG/PCM) для SoundBank. */
  patches?: Record<string, SoundPatchBankConfig>;
  /** Этап 7.4: SFX и 60Hz effect-clock треки. */
  sfx?: Record<string, SoundSfxConfig>;
}

export interface LogicFunctionConfig {
  /** Адрес начала функции в ROM (hex-строка или число). */
  address: string | number;
  /** Сколько инструкций дизассемблировать (1..1000, по умолчанию 100). */
  instructionCount?: number;
  /** Пояснение/комментарий к функции (попадает в шапку сгенерированного TS). */
  description?: string;
}

/** Этап 7.5: поле записи таблицы данных ROM (число со знаком/без знака). */
export type DataTableFieldType = "u8" | "i8" | "u16" | "i16" | "u32" | "i32";

export interface DataTableFieldConfig {
  name: string;
  /** Смещение поля внутри записи в байтах. */
  offset: number;
  type: DataTableFieldType;
}

/** Этап 7.5: описание бинарной таблицы данных игры в ROM. */
export interface DataTableConfig {
  address: string | number;
  /** Размер одной записи в байтах (1..256). */
  entrySize: number;
  /** Число записей (1..4096). */
  count: number;
  fields: DataTableFieldConfig[];
}

export interface LogicEntryPointConfig {
  /** Ключ функции из logic.functions. */
  function?: string;
  /** Альтернативный адрес входа (hex-строка/число). */
  address?: string | number;
  description?: string;
}

/** Этап 7.5: данные логики (таблицы, константы, точки входа). */
export interface LogicDataConfig {
  tables?: Record<string, DataTableConfig>;
  constants?: Record<string, number>;
  entryPoints?: Record<string, LogicEntryPointConfig>;
}

export interface GameLogicConfig {
  /** Именованные ключевые функции логики (ключ — имя TS-функции). */
  functions?: Record<string, LogicFunctionConfig>;
  /** Этап 7.5: таблицы/константы/точки входа для исполняемой модели и GameplayAnalyzerAgent. */
  data?: LogicDataConfig;
}

/** Этап 7.5: описание типа сущности игрового слоя (статы/спрайт/фракция). */
export interface GameplayEntityConfig {
  name?: string;
  sprite?: string;
  faction?: "player" | "enemy" | "neutral";
  stats?: Record<string, number>;
  speed?: number;
  attackRange?: number;
  width?: number;
  height?: number;
}

export interface GameplayEntityPlacementConfig {
  id?: string;
  type: string;
  x: number;
  y: number;
  stats?: Record<string, number>;
}

export interface GameplayInitialStateConfig {
  level?: string;
  entities?: GameplayEntityPlacementConfig[];
  variables?: Record<string, number>;
}

export interface GameplayRulesConfig {
  player?: string;
  damageFormula?: string;
  victoryCondition?: string;
  defeatCondition?: string;
}

/** Этап 7.5: секция gameplay конфига игры — сущности, начальное состояние, правила. */
export interface GameplayConfig {
  entities?: Record<string, GameplayEntityConfig>;
  initialState?: GameplayInitialStateConfig;
  rules?: GameplayRulesConfig;
}

/** Этап 7.2: размещение анимированного спрайта на сцене ремейка. */
export interface RemakeSceneSpriteConfig {
  /** id сцены пака (по умолчанию title/первая сцена). */
  sceneId?: string;
  /** Ключ graphics.sprites / id спрайта в паке. */
  sprite: string;
  animation?: string;
  x: number;
  y: number;
  layer?: "back" | "front";
  zIndex?: number;
  hflip?: boolean;
  vflip?: boolean;
  playing?: boolean;
}

/** Этап 7.3: метатайлы слоя (plane-слова — индексы метатайлов, разворачиваются в сетку тайлов). */
export interface LevelMetatileConfig {
  widthTiles: number;
  heightTiles: number;
  /** Поток определений метатайлов (word-сетка widthTiles*heightTiles на метатайл, как plane). */
  address: string | number;
  format?: GraphicDataFormat;
  count?: number;
}

export interface LevelLayerConfig {
  id: string;
  role?: "background" | "foreground" | "hud";
  plane: PlaneConfig;
  metatiles?: LevelMetatileConfig;
  scroll?: {
    factorX?: number;
    factorY?: number;
    autoX?: number;
    autoY?: number;
    wrapX?: boolean;
    wrapY?: boolean;
  };
}

export interface LevelCollisionConfig {
  layer?: string;
  /** Индексы твёрдых тайлов (после вычитания tileBase); без списка твёрдым считается любой ненулевой tile. */
  solidTiles?: number[];
  treatEmptyAsSolid?: boolean;
}

export interface LevelPaletteCycleConfig {
  paletteLine: number;
  start: number;
  end: number;
  speedMs?: number;
  reverse?: boolean;
}

export interface LevelHudFontConfig {
  /** Код первого символа (по умолчанию 32 — пробел). */
  firstChar?: number;
  /** Индекс тайла для первого символа; для символа c — tileOffset + (c - firstChar). */
  tileOffset?: number;
  /** Явная таблица: таблица[code - firstChar] = индекс тайла или null (пропуск). */
  table?: Array<number | null>;
  /** Шаг между символами в тайлах (по умолчанию 1). */
  advanceTiles?: number;
  /** Высота строки в тайлах (по умолчанию 1). */
  lineHeightTiles?: number;
}

export interface LevelHudTextConfig {
  text: string;
  /** Экранные координаты в тайлах (левый верхний угол). */
  x: number;
  y: number;
  paletteLine?: number;
}

export interface LevelHudConfig {
  /** Размер HUD-слоя в тайлах (по умолчанию 40x28). */
  widthTiles?: number;
  heightTiles?: number;
  font: LevelHudFontConfig;
  texts?: LevelHudTextConfig[];
  id?: string;
}

/** Этап 7.3: описание тайлового уровня в levels.<name>. */
export interface LevelConfig {
  sceneId?: string;
  title?: string;
  music?: string;
  tiles: TileSourceConfig;
  paletteSegments: PaletteSegmentConfig[];
  layers: LevelLayerConfig[];
  collision?: LevelCollisionConfig;
  paletteCycles?: LevelPaletteCycleConfig[];
  hud?: LevelHudConfig;
  spawn?: { x: number; y: number };
  /** Размер HUD/превью по умолчанию в тайлах (40x28). */
  viewport?: { widthTiles?: number; heightTiles?: number };
}

export interface GameLevelsConfig {
  [name: string]: LevelConfig;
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
  /** Этап 7.2: спрайты, размещаемые на сценах пака. */
  sceneSprites?: RemakeSceneSpriteConfig[];
  /** Этап 12.4: сцена `native` (точная копия) в паке при наличии exact-core. */
  native?: GameNativeSceneConfig;
  /** Этап 16.1: захват потока экранов встроенным эмулятором. */
  screens?: GameRemakeScreensConfig;
  /** Этап 16.2: извлечение строк и шрифта игры (тексты + глифы + размещения на сценах). */
  texts?: GameRemakeTextsConfig;
  /** Этап 16.3: графика и уровни (тайлсеты/метатайлы/палитры/карты миссий и спрайты из VDP). */
  graphics?: import("./remake-graphics.js").RemakeGraphicsConfig;
  /** Этап 16.4: треки/SFX из sound-map, привязка к сценам/событиям и bindings. */
  audio?: import("./remake-audio.js").RemakeAudioConfig;
  /** Этап 17.2: извлечение data-driven игровой модели (таблицы/миссии/скрипты/тексты). */
  gameModel?: import("./game-model-extraction.js").GameModelExtractionConfig;
  /** Этап 17.3: скриптовые сценарии открытых функций (меню/миссии, ввод/выделение, камера, HUD). */
  openLogic?: import("./open-logic.js").OpenLogicConfig;
}

/** Этап 16.2: источник шрифта игры (ROM-тайлы или VRAM-тайлы из кадра эмулятора). */
export interface GameRemakeTextsFontConfig {
  source: "rom" | "vdp";
  address?: string | number;
  frame?: number;
  region?: "ntsc" | "pal";
  tileBase?: string | number;
  firstChar?: number;
  glyphCount?: number;
  width?: number;
  height?: number;
  bitDepth?: 1 | 4;
  advance?: number;
  lineHeight?: number;
  paletteLine?: number;
  palette?: string[];
}

export interface GameRemakeTextsConfig {
  font: GameRemakeTextsFontConfig;
  strings?: {
    minLength?: number;
    maxLength?: number;
    maxStrings?: number;
    includeAddresses?: string[];
  };
  overlays?: Array<{
    sceneId: string;
    textAddress: string;
    x: number;
    y: number;
    uppercase?: boolean;
    wrapWidth?: number;
    clear?: { x: number; y: number; width: number; height: number; color: string };
    description?: string;
  }>;
}

/** Этап 16.1: событие ввода скрипта захвата экранов. */
export interface GameRemakeScreenInputEvent {
  frame: number;
  buttons: Array<"up" | "down" | "left" | "right" | "a" | "b" | "c" | "start">;
}

/** Этап 16.1: описание одного экрана потока. */
export interface GameRemakeScreenCaptureConfig {
  id: string;
  kind: "title" | "menu" | "select" | "briefing" | "hud" | "victory" | "defeat";
  frame: number;
  title?: string;
  options?: Array<{ id: string; label: string }>;
  reference?: { frame: number; minMatchRatio?: number };
}

/** Этап 16.1: конфиг захвата потока экранов (сцены-кадры + переходы). */
export interface GameRemakeScreensConfig {
  frames: number;
  region?: "ntsc" | "pal";
  events?: GameRemakeScreenInputEvent[];
  captures: GameRemakeScreenCaptureConfig[];
}

/** Этап 12.4: настройки автосцены `native` (точная копия ROM в браузерном рантайме). */
export interface GameNativeSceneConfig {
  /** Создавать сцену native при наличии exact-core (по умолчанию true). */
  enabled?: boolean;
  /** id сцены (по умолчанию "native"). */
  sceneId?: string;
  title?: string;
  region?: "ntsc" | "pal";
  controller?: "3-button" | "6-button";
  /** Режим исключений CPU для браузерной сессии точной копии ("halt" по умолчанию). */
  exceptionMode?: "halt" | "vector";
  entryAddress?: number;
  maxFrames?: number;
  captureAudio?: boolean;
}

/** Этап 20.2: сценарий ввода для корпусного прогона/паспорта (явный патч конфига игры). */
export interface GameCorpusConfig {
  input?: {
    schemaVersion: 1;
    events: Array<{
      frame: number;
      buttons: Array<
        "b" | "y" | "select" | "start" | "up" | "down" | "left" | "right" | "a" | "x" | "l" | "r"
      >;
    }>;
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
  /** Этап 7.3: именованные тайловые уровни (слои, коллизии, палитровые циклы, HUD). */
  levels?: GameLevelsConfig;
  /** Этап 7.5: данные игрового слоя (сущности/статы/начальное состояние/правила). */
  gameplay?: GameplayConfig;
  /** Этап 7.1: параметры экспорта Remake Pack и браузерного ремейка. */
  remake?: GameRemakeConfig;
  /** Этап 20.2: явный сценарий ввода для корпусного прогона и паспорта качества. */
  corpus?: GameCorpusConfig;
  notes?: string;
}
