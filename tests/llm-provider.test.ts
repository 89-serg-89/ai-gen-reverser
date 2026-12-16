import { describe, it, expect, vi } from "vitest";
import {
  createOptionalLLM,
  OpenAIProvider,
  parseToolArguments,
  toOpenAIMessages,
} from "../src/core/llm-provider.js";
import { Message, Tool } from "../src/types/index.js";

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
