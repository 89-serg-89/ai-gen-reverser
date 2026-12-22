/**
 * Structured Outputs (json_schema) для ответов LLM.
 *
 * Схемы описывают финальный JSON-ответ агентов в формате OpenAI `response_format: { type: "json_schema" }`.
 * Валидация по-прежнему выполняется zod-схемами агентов — structured output повышает надёжность,
 * но не заменяет проверку.
 */

export interface StructuredOutput {
  /** Имя схемы (латиница, цифры, _ и -, до 64 символов). */
  name: string;
  /** JSON Schema объекта ответа. */
  schema: Record<string, unknown>;
  /** Строгий режим OpenAI (все свойства required + additionalProperties: false). */
  strict?: boolean;
}

const addressJsonSchema = {
  anyOf: [
    { type: "integer", minimum: 0, maximum: 4294967295 },
    { type: "string" },
  ],
};

/** Ответ LogicAnalyzerAgent: { functions: { <name>: { address, instructionCount?, description? } } }. */
export const LOGIC_FUNCTIONS_STRUCTURED_OUTPUT: StructuredOutput = {
  name: "logic_functions_config",
  strict: false,
  schema: {
    type: "object",
    properties: {
      functions: {
        type: "object",
        minProperties: 1,
        propertyNames: {
          type: "string",
          minLength: 1,
          maxLength: 64,
          pattern: "^(?!sub_[0-9a-fA-F]+$)[A-Za-z_$][A-Za-z0-9_$]*$",
        },
        description: "Ключи — осмысленные имена функций camelCase (валидный TS-идентификатор, не sub_<addr>).",
        additionalProperties: {
          type: "object",
          properties: {
            address: { ...addressJsonSchema, description: "Адрес начала функции в ROM (hex 0x... или число)." },
            instructionCount: { type: "integer", minimum: 1, maximum: 1000 },
            description: { type: "string", minLength: 1, maxLength: 2000 },
          },
          required: ["address"],
          additionalProperties: false,
        },
      },
    },
    required: ["functions"],
    additionalProperties: false,
  },
};

/** Ответ SoundHunterAgent: { tracks: { <key>: { title?, bankAddress, songId, durationTicks? } } }. */
export const MUSIC_TRACKS_STRUCTURED_OUTPUT: StructuredOutput = {
  name: "music_tracks_config",
  strict: false,
  schema: {
    type: "object",
    properties: {
      tracks: {
        type: "object",
        minProperties: 1,
        propertyNames: { type: "string", minLength: 1, maxLength: 64 },
        description: "Ключи — camelCase-имена треков (mainTheme, missionTheme и т.п.).",
        additionalProperties: {
          type: "object",
          properties: {
            title: { type: "string", minLength: 1, maxLength: 256 },
            bankAddress: { ...addressJsonSchema, description: "24-bit смещение банка GEMS-песен в ROM." },
            songId: { type: "integer", minimum: 0 },
            durationTicks: { type: "integer", minimum: 1, maximum: 1000000 },
          },
          required: ["bankAddress", "songId"],
          additionalProperties: false,
        },
      },
    },
    required: ["tracks"],
    additionalProperties: false,
  },
};

const graphicFormatJsonSchema = {
  type: "string",
  enum: ["none", "dune-lzss", "dune-lzss-list", "kosinski", "nemesis", "enigma"],
};

/** Ответ AssetHunterAgent: TitleScreenConfig. */
export const TITLE_SCREEN_STRUCTURED_OUTPUT: StructuredOutput = {
  name: "title_screen_config",
  strict: false,
  schema: {
    type: "object",
    properties: {
      tiles: {
        type: "object",
        properties: {
          address: addressJsonSchema,
          format: graphicFormatJsonSchema,
          count: { type: "integer", minimum: 1 },
        },
        required: ["address"],
        additionalProperties: false,
      },
      planes: {
        type: "array",
        minItems: 1,
        description: "Сначала фон (plane B), затем передний план (plane A).",
        items: {
          type: "object",
          properties: {
            address: addressJsonSchema,
            format: graphicFormatJsonSchema,
            width: { type: "integer", minimum: 1, maximum: 512 },
            height: { type: "integer", minimum: 1, maximum: 512 },
            offsetX: { type: "integer" },
            offsetY: { type: "integer" },
            tileBase: { type: "integer", minimum: 0, maximum: 2047 },
            transparentColor0: { type: "boolean" },
          },
          required: ["address", "width"],
          additionalProperties: false,
        },
      },
      paletteSegments: {
        type: "array",
        minItems: 1,
        items: {
          type: "object",
          properties: {
            address: addressJsonSchema,
            paletteCount: { type: "integer", minimum: 1, maximum: 16 },
            colorCount: { type: "integer", minimum: 1, maximum: 256 },
          },
          required: ["address"],
          not: { required: ["paletteCount", "colorCount"] },
          additionalProperties: false,
        },
      },
      viewport: {
        type: "object",
        properties: {
          widthTiles: { type: "integer", minimum: 1, maximum: 128 },
          heightTiles: { type: "integer", minimum: 1, maximum: 128 },
        },
        additionalProperties: false,
      },
    },
    required: ["tiles", "planes", "paletteSegments"],
    additionalProperties: false,
  },
};
