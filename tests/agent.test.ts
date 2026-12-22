import { describe, it, expect } from "vitest";
import { BaseAgent } from "@ai-gen-reverser/extractor/core/agent.js";
import { toOpenAIMessages, LLMProvider, LLMResponse, ChatOptions } from "@ai-gen-reverser/extractor/core/llm-provider.js";
import { Message, Tool, ToolCall } from "@ai-gen-reverser/contracts/types.js";

class FakeLLM implements LLMProvider {
  requests: Message[][] = [];
  options: Array<ChatOptions | undefined> = [];
  toolsLog: Array<Tool[] | undefined> = [];
  constructor(private responses: LLMResponse[]) {}

  async chat(messages: Message[], tools?: Tool[], options?: ChatOptions): Promise<LLMResponse> {
    this.requests.push(messages.map((m) => ({ ...m, toolCalls: m.toolCalls ? [...m.toolCalls] : undefined })));
    this.toolsLog.push(tools);
    this.options.push(options);
    // Имитация провайдера, который молча игнорирует tools при json_schema:
    // агент не должен отправлять такую комбинацию.
    if (options?.responseFormat && (tools?.length ?? 0) > 0) {
      throw new Error("Provider ignored tools because json_schema was requested");
    }
    const response = this.responses.shift();
    if (!response) throw new Error("No fake response left");
    return response;
  }
}

function makeTool(name: string, execute: Tool["execute"]): Tool {
  return { name, description: name, parameters: { type: "object", properties: {} }, execute };
}

describe("BaseAgent: agent-цикл и формат сообщений", () => {
  it("добавляет assistant с tool_calls даже при пустом content и затем tool-сообщения", async () => {
    const llm = new FakeLLM([
      {
        content: "",
        finishReason: "tool_calls",
        toolCalls: [{ id: "call_1", name: "echo", arguments: { value: "hi" } }],
      },
      { content: "done", finishReason: "stop" },
    ]);
    const tool = makeTool("echo", async (args) => ({
      toolCallId: "",
      success: true,
      data: { echoed: args.value },
    }));
    const agent = new BaseAgent("Test", "system", [tool], llm);

    const result = await agent.run("task");
    expect(result).toBe("done");

    const secondRequest = llm.requests[1];
    expect(secondRequest.map((m) => m.role)).toEqual(["system", "user", "assistant", "tool"]);
    expect(secondRequest[2].content).toBe("");
    expect(secondRequest[2].toolCalls?.[0].id).toBe("call_1");
    expect(secondRequest[3].toolCallId).toBe("call_1");
    expect(secondRequest[3].content).toBe('{"echoed":"hi"}');

    const openai = toOpenAIMessages(secondRequest);
    expect(openai[2]).toMatchObject({
      role: "assistant",
      content: null,
      tool_calls: [
        { id: "call_1", type: "function", function: { name: "echo", arguments: '{"value":"hi"}' } },
      ],
    });
    expect(openai[3]).toEqual({ role: "tool", tool_call_id: "call_1", content: '{"echoed":"hi"}' });
  });

  it("выполняет несколько tool calls за итерацию и сохраняет их порядок", async () => {
    const llm = new FakeLLM([
      {
        content: "calling two",
        finishReason: "tool_calls",
        toolCalls: [
          { id: "call_a", name: "first", arguments: {} },
          { id: "call_b", name: "second", arguments: {} },
        ],
      },
      { content: "all done", finishReason: "stop" },
    ]);
    const calls: string[] = [];
    const tools = [
      makeTool("first", async () => {
        calls.push("first");
        return { toolCallId: "", success: true, data: 1 };
      }),
      makeTool("second", async () => {
        calls.push("second");
        return { toolCallId: "", success: true, data: undefined };
      }),
    ];
    const agent = new BaseAgent("Test", "system", tools, llm);

    expect(await agent.run("task")).toBe("all done");
    expect(calls).toEqual(["first", "second"]);
    const messages = agent.getMessages();
    expect(messages.map((m) => m.role)).toEqual([
      "system",
      "user",
      "assistant",
      "tool",
      "tool",
      "assistant",
    ]);
    expect(messages[4].content).toBe("{}");
    expect(messages[4].toolCallId).toBe("call_b");
  });

  it("возвращает ошибку инструменту при исключении и неизвестном инструменте", async () => {
    const llm = new FakeLLM([
      {
        content: "",
        finishReason: "tool_calls",
        toolCalls: [
          { id: "c1", name: "missing", arguments: {} },
          { id: "c2", name: "boom", arguments: {} },
        ],
      },
      { content: "recovered", finishReason: "stop" },
    ]);
    const boom = makeTool("boom", async () => {
      throw new Error("kaput");
    });
    const agent = new BaseAgent("Test", "system", [boom], llm);

    expect(await agent.run("task")).toBe("recovered");
    const toolMessages = agent.getMessages().filter((m) => m.role === "tool");
    expect(toolMessages[0].content).toContain("not found");
    expect(toolMessages[1].content).toContain("kaput");
  });

  it("не роняет цикл на невалидном JSON аргументов и возвращает ошибку инструменту", async () => {
    const llm = new FakeLLM([
      {
        content: "",
        finishReason: "tool_calls",
        toolCalls: [
          {
            id: "bad",
            name: "echo",
            arguments: {},
            rawArguments: "{broken",
            parseError: "Unexpected end of JSON input",
          } as ToolCall,
        ],
      },
      { content: "fixed", finishReason: "stop" },
    ]);
    const tool = makeTool("echo", async () => ({ toolCallId: "", success: true, data: "should not run" }));
    const agent = new BaseAgent("Test", "system", [tool], llm);

    expect(await agent.run("task")).toBe("fixed");
    const toolMessage = agent.getMessages().find((m) => m.role === "tool");
    expect(toolMessage?.content).toMatch(/Invalid tool arguments JSON/);
    expect(llm.requests[1][2].toolCalls?.[0].rawArguments).toBe("{broken");
  });

  it("бросает ошибку при превышении maxIterations", async () => {
    const llm = new FakeLLM([
      { content: "", finishReason: "tool_calls", toolCalls: [{ id: "1", name: "echo", arguments: {} }] },
      { content: "", finishReason: "tool_calls", toolCalls: [{ id: "2", name: "echo", arguments: {} }] },
    ]);
    const tool = makeTool("echo", async () => ({ toolCallId: "", success: true, data: "ok" }));
    const agent = new BaseAgent("Test", "system", [tool], llm, 2);

    await expect(agent.run("task")).rejects.toThrow(/max iterations/i);
  });

  it("не комбинирует structured output с tools и запрашивает схему финальным вызовом без tools", async () => {
    const llm = new FakeLLM([
      {
        content: "",
        finishReason: "tool_calls",
        toolCalls: [{ id: "c1", name: "echo", arguments: {} }],
      },
      { content: "готово, но без JSON", finishReason: "stop" },
      { content: '{"ok":true}', finishReason: "stop" },
    ]);
    const tool = makeTool("echo", async () => ({ toolCallId: "", success: true, data: "ok" }));
    const spec = {
      name: "test_config",
      strict: false,
      schema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
    };
    const agent = new BaseAgent("Test", "system", [tool], llm, 20, spec);

    expect(await agent.run("task")).toBe('{"ok":true}');
    expect(llm.toolsLog.map((tools) => tools?.length ?? 0)).toEqual([1, 1, 0]);
    expect(llm.options).toEqual([undefined, undefined, { responseFormat: spec }]);
    // Финальный schema-запрос видит предыдущий ответ ассистента и не содержит tool-вызовов.
    expect(llm.requests[2].at(-1)).toMatchObject({ role: "assistant", content: "готово, но без JSON" });

    const plainLlm = new FakeLLM([{ content: "plain", finishReason: "stop" }]);
    const plainAgent = new BaseAgent("Test", "system", [], plainLlm);
    await plainAgent.run("task");
    expect(plainLlm.options).toEqual([undefined]);
  });

  it("с structured output без tools передаёт responseFormat сразу, а готовый JSON с tools не перезапрашивает", async () => {
    const spec = {
      name: "test_config",
      strict: false,
      schema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
    };
    const directLlm = new FakeLLM([{ content: '{"ok":true}', finishReason: "stop" }]);
    const directAgent = new BaseAgent("Test", "system", [], directLlm, 20, spec);
    expect(await directAgent.run("task")).toBe('{"ok":true}');
    expect(directLlm.options).toEqual([{ responseFormat: spec }]);
    expect(directLlm.toolsLog[0]).toEqual([]);

    const jsonLlm = new FakeLLM([
      {
        content: "",
        finishReason: "tool_calls",
        toolCalls: [{ id: "c1", name: "echo", arguments: {} }],
      },
      { content: '```json\n{"ok":true}\n```', finishReason: "stop" },
    ]);
    const tool = makeTool("echo", async () => ({ toolCallId: "", success: true, data: "ok" }));
    const jsonAgent = new BaseAgent("Test", "system", [tool], jsonLlm, 20, spec);
    expect(await jsonAgent.run("task")).toBe('```json\n{"ok":true}\n```');
    expect(jsonLlm.options).toEqual([undefined, undefined]);
  });

  it("не делает лишний schema-вызов, если JSON-объект окружён текстом или fenced-блоком в тексте", async () => {
    const spec = {
      name: "test_config",
      strict: false,
      schema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
    };
    const tool = makeTool("echo", async () => ({ toolCallId: "", success: true, data: "ok" }));
    for (const finalContent of [
      'Вот конфиг: {"ok":true} — готово',
      'Готово:\n```json\n{"ok":true}\n```\nКонец',
    ]) {
      const llm = new FakeLLM([
        { content: "", finishReason: "tool_calls", toolCalls: [{ id: "c1", name: "echo", arguments: {} }] },
        { content: finalContent, finishReason: "stop" },
      ]);
      const agent = new BaseAgent("Test", "system", [tool], llm, 20, spec);
      expect(await agent.run("task")).toBe(finalContent);
      expect(llm.options).toEqual([undefined, undefined]);
    }
  });

  it("сохраняет исходный ответ, если финальный schema-вызов вернул пустой контент или бросил исключение", async () => {
    const spec = {
      name: "test_config",
      strict: false,
      schema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
    };
    const tool = makeTool("echo", async () => ({ toolCallId: "", success: true, data: "ok" }));

    const emptyLlm = new FakeLLM([
      { content: "", finishReason: "tool_calls", toolCalls: [{ id: "c1", name: "echo", arguments: {} }] },
      { content: "готово, но без JSON", finishReason: "stop" },
      { content: "", finishReason: "stop" },
    ]);
    const emptyAgent = new BaseAgent("Test", "system", [tool], emptyLlm, 20, spec);
    expect(await emptyAgent.run("task")).toBe("готово, но без JSON");
    expect(emptyLlm.options).toEqual([undefined, undefined, { responseFormat: spec }]);

    const failingLlm: LLMProvider = {
      async chat(messages: Message[], _tools?: Tool[], options?: ChatOptions): Promise<LLMResponse> {
        if (options?.responseFormat) throw new Error("response_format not supported");
        if (messages.some((m) => m.role === "tool")) {
          return { content: "готово, но без JSON", finishReason: "stop" };
        }
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [{ id: "c1", name: "echo", arguments: {} }],
        };
      },
    };
    const agent = new BaseAgent("Test", "system", [tool], failingLlm, 20, spec);
    expect(await agent.run("task")).toBe("готово, но без JSON");
  });

  it("сбрасывает историю между run()", async () => {
    const llm = new FakeLLM([
      { content: "first", finishReason: "stop" },
      { content: "second", finishReason: "stop" },
    ]);
    const agent = new BaseAgent("Test", "system", [], llm);
    await agent.run("task 1");
    await agent.run("task 2");
    expect(llm.requests[1].map((m) => m.content)).toEqual(["system", "task 2"]);
  });
});
