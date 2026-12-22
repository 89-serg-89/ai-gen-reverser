import { describe, it, expect, vi } from "vitest";
import {
  createOptionalLLM,
  isStructuredOutputUnsupportedError,
  OpenAIProvider,
  parseToolArguments,
  toOpenAIMessages,
  toOpenAIResponseFormat,
} from "@ai-gen-reverser/extractor/core/llm-provider.js";
import {
  LOGIC_FUNCTIONS_STRUCTURED_OUTPUT,
  MUSIC_TRACKS_STRUCTURED_OUTPUT,
  TITLE_SCREEN_STRUCTURED_OUTPUT,
} from "@ai-gen-reverser/extractor/core/structured-output.js";
import { Message, Tool } from "@ai-gen-reverser/contracts/types.js";
import { validateLogicFunctionsConfig } from "@ai-gen-reverser/extractor/agents/logic-analyzer-agent.js";
import { validateMusicTracksConfig } from "@ai-gen-reverser/extractor/agents/sound-hunter-agent.js";
import { validateSceneConfig } from "@ai-gen-reverser/extractor/agents/asset-hunter-agent.js";

describe("toOpenAIMessages", () => {
  it("сериализует assistant toolCalls в tool_calls с JSON-строкой аргументов", () => {
    const messages: Message[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "usr" },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "c1", name: "parse", arguments: { romPath: "roms/a.gen" } }],
      },
      { role: "tool", content: '{"ok":true}', toolCallId: "c1" },
    ];
    expect(toOpenAIMessages(messages)).toEqual([
      { role: "system", content: "sys" },
      { role: "user", content: "usr" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "c1",
            type: "function",
            function: { name: "parse", arguments: '{"romPath":"roms/a.gen"}' },
          },
        ],
      },
      { role: "tool", tool_call_id: "c1", content: '{"ok":true}' },
    ]);
  });

  it("не добавляет tool_calls, если их нет", () => {
    const mapped = toOpenAIMessages([{ role: "assistant", content: "hello" }]);
    expect(mapped).toEqual([{ role: "assistant", content: "hello" }]);
    expect(mapped[0]).not.toHaveProperty("tool_calls");
  });

  it("сохраняет исходную строку невалидных аргументов", () => {
    const mapped = toOpenAIMessages([
      {
        role: "assistant",
        content: "",
        toolCalls: [
          { id: "c1", name: "parse", arguments: {}, rawArguments: "{bad", parseError: "bad json" },
        ],
      },
    ]);
    expect((mapped[0] as any).tool_calls[0].function.arguments).toBe("{bad");
  });
});

describe("parseToolArguments", () => {
  it("парсит валидный объект и пустую строку", () => {
    expect(parseToolArguments('{"a":1}')).toEqual({ arguments: { a: 1 } });
    expect(parseToolArguments("")).toEqual({ arguments: {} });
    expect(parseToolArguments("   ")).toEqual({ arguments: {} });
  });

  it("не бросает исключение на невалидный JSON и не-объект", () => {
    const broken = parseToolArguments("{oops");
    expect(broken.arguments).toEqual({});
    expect(broken.rawArguments).toBe("{oops");
    expect(broken.parseError).toBeTruthy();

    const array = parseToolArguments("[1,2]");
    expect(array.parseError).toMatch(/JSON object/);
  });
});

describe("createOptionalLLM", () => {
  it("различает отсутствие ключа и успешное создание провайдера", () => {
    const missing = createOptionalLLM({});
    expect(missing.provider).toBeUndefined();
    expect(missing.reason).toMatch(/OPENAI_API_KEY is not set/);

    const blank = createOptionalLLM({ OPENAI_API_KEY: "   " });
    expect(blank.provider).toBeUndefined();
    expect(blank.reason).toMatch(/OPENAI_API_KEY is not set/);

    const ok = createOptionalLLM({ OPENAI_API_KEY: "sk-test", OPENAI_MODEL: "gpt-4o-mini" });
    expect(ok.provider).toBeDefined();
    expect(ok.reason).toBeUndefined();
  });

  it("возвращает причину, если провайдер не удалось инициализировать", () => {
    const result = createOptionalLLM({
      OPENAI_API_KEY: "sk-test",
      OPENAI_BASE_URL: "not a valid url with spaces",
    });
    // OpenAI SDK либо создаёт клиент, либо бросает ошибку; в обоих случаях контракт консистентен.
    if (result.provider) expect(result.reason).toBeUndefined();
    else expect(result.reason).toMatch(/initialization failed/i);
  });
});

describe("structured output helpers", () => {
  it("строит response_format и распознаёт ошибку неподдерживаемой схемы", () => {
    expect(toOpenAIResponseFormat(LOGIC_FUNCTIONS_STRUCTURED_OUTPUT)).toEqual({
      type: "json_schema",
      json_schema: {
        name: "logic_functions_config",
        schema: LOGIC_FUNCTIONS_STRUCTURED_OUTPUT.schema,
        strict: false,
      },
    });

    expect(isStructuredOutputUnsupportedError({ status: 400, message: "response_format is not supported" })).toBe(true);
    expect(isStructuredOutputUnsupportedError({ statusCode: 422, message: "json_schema unsupported" })).toBe(true);
    expect(isStructuredOutputUnsupportedError({ status: 400, message: "bad model name" })).toBe(false);
    expect(isStructuredOutputUnsupportedError({ status: 500, message: "response_format unsupported" })).toBe(false);
    expect(isStructuredOutputUnsupportedError("response_format")).toBe(false);
    // нестандартные формулировки провайдеров / пробелы/дефисы в названии параметра
    expect(isStructuredOutputUnsupportedError({ status: 400, message: "response format is not available" })).toBe(true);
    expect(isStructuredOutputUnsupportedError({ status: 422, message: "json schema is not supported" })).toBe(true);
    expect(
      isStructuredOutputUnsupportedError({ status: 400, message: "Invalid parameter: tools are not supported with this feature" }),
    ).toBe(true);
    expect(isStructuredOutputUnsupportedError({ status: 400, message: "tools must be an array" })).toBe(false);
  });

  it("имена схем уникальны и соответствуют формату OpenAI", () => {
    const names = [
      LOGIC_FUNCTIONS_STRUCTURED_OUTPUT.name,
      MUSIC_TRACKS_STRUCTURED_OUTPUT.name,
      TITLE_SCREEN_STRUCTURED_OUTPUT.name,
    ];
    expect(new Set(names).size).toBe(names.length);
    for (const name of names) expect(name).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
  });

  it("JSON Schema согласован с zod-схемами: непустые объекты, лимиты ключей, взаимоисключающие поля", () => {
    const logicProps = (LOGIC_FUNCTIONS_STRUCTURED_OUTPUT.schema.properties as any).functions;
    expect(logicProps.minProperties).toBe(1);
    expect(logicProps.propertyNames.maxLength).toBe(64);
    expect(logicProps.propertyNames.minLength).toBe(1);
    const logicNamePattern = new RegExp(logicProps.propertyNames.pattern);
    expect(logicNamePattern.test("readJoystickInput")).toBe(true);
    expect(logicNamePattern.test("sub_4000")).toBe(false);
    expect(logicNamePattern.test("1bad")).toBe(false);
    expect(logicNamePattern.test("x".repeat(64))).toBe(true);
    expect(logicProps.propertyNames.maxLength).toBe(64);

    const musicProps = (MUSIC_TRACKS_STRUCTURED_OUTPUT.schema.properties as any).tracks;
    expect(musicProps.minProperties).toBe(1);
    expect(musicProps.propertyNames).toMatchObject({ minLength: 1, maxLength: 64 });

    const titleProps = TITLE_SCREEN_STRUCTURED_OUTPUT.schema.properties as any;
    expect(titleProps.paletteSegments.items.not).toEqual({ required: ["paletteCount", "colorCount"] });

    // Ответы, валидные по JSON Schema, принимаются zod-валидаторами.
    expect(
      validateLogicFunctionsConfig({ functions: { readJoystickInput: { address: "0x400", instructionCount: 10 } } }),
    ).toHaveProperty("readJoystickInput");
    expect(validateMusicTracksConfig({ tracks: { mainTheme: { bankAddress: "0x0CF970", songId: 0 } } })).toHaveProperty(
      "mainTheme",
    );
    expect(
      validateSceneConfig({
        tiles: { address: "0x100" },
        planes: [{ address: "0x200", width: 1 }],
        paletteSegments: [{ address: "0x300" }],
      }),
    ).toHaveProperty("tiles");
    expect(() =>
      validateSceneConfig({
        tiles: { address: "0x100" },
        planes: [{ address: "0x200", width: 1 }],
        paletteSegments: [{ address: "0x300", paletteCount: 1, colorCount: 16 }],
      }),
    ).toThrow(/paletteCount or colorCount/);
  });
});

describe("OpenAIProvider", () => {
  it("бросает понятную ошибку без API-ключа", () => {
    expect(() => new OpenAIProvider({ provider: "openai", model: "gpt-4o" })).toThrow(/OPENAI_API_KEY/);
  });

  it("маппит сообщения, не передаёт пустой tools и безопасно парсит аргументы", async () => {
    const create = vi.fn().mockResolvedValue({
      choices: [
        {
          finish_reason: "tool_calls",
          message: {
            content: null,
            tool_calls: [
              { id: "ok", function: { name: "parse", arguments: '{"x":1}' } },
              { id: "bad", function: { name: "parse", arguments: "{broken" } },
            ],
          },
        },
      ],
    });
    const fakeClient = { chat: { completions: { create } } };
    const provider = new OpenAIProvider(
      { provider: "openai", model: "gpt-4o", baseURL: "http://localhost:11434/v1" },
      fakeClient as any,
    );

    const messages: Message[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "usr" },
      { role: "assistant", content: "hi", toolCalls: [{ id: "prev", name: "t", arguments: { a: 1 } }] },
      { role: "tool", content: "res", toolCallId: "prev" },
    ];
    const response = await provider.chat(messages, []);

    const params = create.mock.calls[0][0];
    expect(params.tools).toBeUndefined();
    expect(params.messages[2]).toEqual({
      role: "assistant",
      content: "hi",
      tool_calls: [{ id: "prev", type: "function", function: { name: "t", arguments: '{"a":1}' } }],
    });
    expect(params.messages[3]).toEqual({ role: "tool", tool_call_id: "prev", content: "res" });
    expect(response.toolCalls?.[0]).toMatchObject({ id: "ok", name: "parse", arguments: { x: 1 } });
    expect(response.toolCalls?.[1].parseError).toBeTruthy();
    expect(response.toolCalls?.[1].rawArguments).toBe("{broken");
  });

  it("передаёт response_format json_schema при structured output и не дублирует ключ без него", async () => {
    const create = vi.fn().mockResolvedValue({
      choices: [{ finish_reason: "stop", message: { content: '{"tracks":{}}' } }],
    });
    const provider = new OpenAIProvider(
      { provider: "openai", model: "gpt-4o" },
      { chat: { completions: { create } } } as any,
    );

    const spec = MUSIC_TRACKS_STRUCTURED_OUTPUT;
    await provider.chat([{ role: "user", content: "hi" }], [], { responseFormat: spec });

    const params = create.mock.calls[0][0];
    expect(params.response_format).toEqual({
      type: "json_schema",
      json_schema: { name: spec.name, schema: spec.schema, strict: false },
    });

    await provider.chat([{ role: "user", content: "hi" }]);
    expect(create.mock.calls[1][0]).not.toHaveProperty("response_format");
  });

  it("повторяет запрос без response_format, если провайдер не поддерживает json_schema, и запоминает это", async () => {
    const unsupported = Object.assign(
      new Error("Invalid parameter: 'response_format' of type 'json_schema' is not supported with this model."),
      { status: 400 },
    );
    const okResponse = { choices: [{ finish_reason: "stop", message: { content: "{}" } }] };
    const create = vi
      .fn()
      .mockRejectedValueOnce(unsupported)
      .mockResolvedValueOnce(okResponse)
      .mockResolvedValueOnce(okResponse);
    const provider = new OpenAIProvider(
      { provider: "openai", model: "local-model" },
      { chat: { completions: { create } } } as any,
    );

    const first = await provider.chat([{ role: "user", content: "hi" }], [], {
      responseFormat: TITLE_SCREEN_STRUCTURED_OUTPUT,
    });
    expect(first.content).toBe("{}");
    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[0][0].response_format).toBeDefined();
    expect(create.mock.calls[1][0]).not.toHaveProperty("response_format");

    // Следующий вызов сразу идёт без схемы — без повторного отказа провайдера.
    await provider.chat([{ role: "user", content: "again" }], [], {
      responseFormat: TITLE_SCREEN_STRUCTURED_OUTPUT,
    });
    expect(create).toHaveBeenCalledTimes(3);
    expect(create.mock.calls[2][0]).not.toHaveProperty("response_format");
  });

  it("не повторяет запрос при ошибках, не связанных с structured output", async () => {
    const create = vi.fn().mockRejectedValue(Object.assign(new Error("Internal server error"), { status: 500 }));
    const provider = new OpenAIProvider(
      { provider: "openai", model: "gpt-4o" },
      { chat: { completions: { create } } } as any,
    );

    await expect(
      provider.chat([{ role: "user", content: "hi" }], [], { responseFormat: LOGIC_FUNCTIONS_STRUCTURED_OUTPUT }),
    ).rejects.toThrow(/Internal server error/);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("передаёт tools при непустом массиве и бросает ошибку при пустом ответе", async () => {
    const create = vi.fn().mockResolvedValue({ choices: [] });
    const provider = new OpenAIProvider(
      { provider: "openai", model: "gpt-4o" },
      { chat: { completions: { create } } } as any,
    );
    const tool: Tool = {
      name: "t",
      description: "desc",
      parameters: { type: "object", properties: {} },
      execute: async () => ({ toolCallId: "", success: true }),
    };

    await expect(provider.chat([{ role: "user", content: "hi" }], [tool])).rejects.toThrow(/empty response/);
    const params = create.mock.calls[0][0];
    expect(params.tools).toEqual([
      { type: "function", function: { name: "t", description: "desc", parameters: { type: "object", properties: {} } } },
    ]);
  });
});
