import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as path from "path";
import {
  LogicAnalyzerAgent,
  extractLogicJsonObject,
  isMeaningfulLogicName,
  validateLogicFunctionsConfig,
} from "@ai-gen-reverser/extractor/agents/logic-analyzer-agent.js";
import { TeamLeadAgent } from "@ai-gen-reverser/extractor/agents/team-lead-agent.js";
import { RomInspectorAgent } from "@ai-gen-reverser/extractor/agents/rom-inspector-agent.js";
import { sharedContext } from "@ai-gen-reverser/extractor/core/shared-context.js";
import { LLMProvider, LLMResponse } from "@ai-gen-reverser/extractor/core/llm-provider.js";
import { Message, Tool } from "@ai-gen-reverser/contracts/types.js";
import { makeTmpWorkspace } from "./helpers/fixture-rom.js";

let ws: ReturnType<typeof makeTmpWorkspace>;
let prev: string | undefined;

beforeEach(() => {
  ws = makeTmpWorkspace();
  prev = process.env.WORKSPACE_PATH;
  process.env.WORKSPACE_PATH = ws.root;
  sharedContext.reset();
});

afterEach(() => {
  ws.cleanup();
  sharedContext.reset();
  prev === undefined ? delete process.env.WORKSPACE_PATH : (process.env.WORKSPACE_PATH = prev);
});

function r2Line(address: number, bytes: string, asm: string): string {
  return `0x${address.toString(16).padStart(8, "0")}      ${bytes}  ${asm}`;
}

function controllerDisasm(base: number): string {
  return [
    r2Line(base, "103900a10003", "move.b 0xa10003.l, d0"),
    r2Line(base + 6, "0200003f", "andi.b 0x3f, d0"),
    r2Line(base + 10, "4e75", "rts"),
  ].join("\n");
}

function vblankDisasm(base: number): string {
  return [
    r2Line(base, "0839000300c00004", "btst 0x3, 0xc00004.l"),
    r2Line(base + 8, `67${((base - (base + 8) - 2) & 0xff).toString(16).padStart(2, "0")}`, `beq.s 0x${base.toString(16).padStart(8, "0")}`),
    r2Line(base + 10, "4e75", "rts"),
  ].join("\n");
}

function combatDisasm(base: number): string {
  return [
    r2Line(base, "4e56fff0", "link a6, -0x10"),
    r2Line(base + 4, "32280010", "move.w 0x10(a0), d1"),
    r2Line(base + 8, "c2fc000a", "mulu.w 0xa, d1"),
    r2Line(base + 12, "32280014", "move.w 0x14(a0), d1"),
    r2Line(base + 16, "92780012", "sub.w 0x12(a0), d1"),
    r2Line(base + 20, "4e5e", "unlk a6"),
    r2Line(base + 22, "4e75", "rts"),
  ].join("\n");
}

function fakeDisassembler(byAddress: Record<number, string>) {
  const calls: Record<string, unknown>[] = [];
  return {
    calls,
    async execute(args: Record<string, unknown>) {
      const address = Number(args.startAddress);
      calls.push({ ...args });
      const disassembly = byAddress[address];
      if (disassembly === undefined) {
        return {
          toolCallId: "",
          success: false,
          error: `no disassembly at 0x${address.toString(16)}`,
        };
      }
      return {
        toolCallId: "",
        success: true,
        data: { disassembly, startAddress: `0x${address.toString(16)}`, instructionCount: args.instructionCount },
      };
    },
  };
}

function writeGameConfig(config: Record<string, unknown>): void {
  const configDir = path.join(ws.root, "games-configs");
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, "test-game.json"), JSON.stringify(config));
}

function writeLogicConfig(functions: Record<string, unknown>): void {
  writeGameConfig({
    id: "test-game",
    name: "Test Game",
    romFile: "test.gen",
    soundDriver: "GEMS",
    knownCompression: [],
    logic: { functions },
  });
}

function prepareSignatureRom(): void {
  const rom = fs.readFileSync(ws.romPath);
  rom.writeUInt16BE(0x4e75, 0x400);
  Buffer.from("103900a10003", "hex").copy(rom, 0x402);
  fs.writeFileSync(ws.romPath, rom);
}

describe("LogicAnalyzerAgent: детерминированный пайплайн из конфига", () => {
  it("анализирует logic.functions, переименовывает функцию, пишет TS с комментариями и ассет", async () => {
    writeLogicConfig({
      readJoystickInput: {
        address: "0x200",
        instructionCount: 3,
        description: "Читает контроллер 1 через порт 0xA10003.",
      },
    });
    const disassembler = fakeDisassembler({ 0x200: controllerDisasm(0x200) });
    const result = await new LogicAnalyzerAgent({ disassembler }).analyze(ws.romPath);

    expect(result.game).toBe("test-game");
    expect(result.source).toBe("config");
    expect(result.functions).toHaveLength(1);
    expect(result.functions[0]).toMatchObject({
      key: "readJoystickInput",
      name: "readJoystickInput",
      address: "0x000200",
      endAddress: "0x00020C",
      instructionCount: 3,
      filePath: "extracted/test-game/logic/read_joystick_input.ts",
      signatures: ["controller-read"],
      description: "Читает контроллер 1 через порт 0xA10003.",
    });
    expect(result.functions[0].warnings).toEqual([]);

    const file = path.join(ws.root, result.functions[0].filePath);
    expect(fs.existsSync(file)).toBe(true);
    const source = fs.readFileSync(file, "utf-8");
    expect(source).toContain("export function readJoystickInput(memory: M68kMemory): void");
    expect(source).toContain("// Description: Читает контроллер 1 через порт 0xA10003.");
    expect(source).toContain("// Note: Detected signature controller-read (high):");

    const assets = sharedContext.getExtractedAssets();
    expect(assets).toHaveLength(1);
    expect(assets[0]).toMatchObject({
      type: "logic",
      format: "typescript",
      path: "extracted/test-game/logic/read_joystick_input.ts",
    });
    expect(assets[0].metadata).toMatchObject({
      kind: "function",
      name: "readJoystickInput",
      address: "0x000200",
      source: "config",
    });

    expect(disassembler.calls).toHaveLength(1);
    expect(disassembler.calls[0]).toMatchObject({ startAddress: 0x200, instructionCount: 3 });
  });

  it("строит граф вызовов, разрешает JSR-цели в имена и аннотирует их в TS", async () => {
    writeLogicConfig({
      mainLoop: { address: "0x300", instructionCount: 3 },
      readJoystickInput: { address: "0x400", instructionCount: 3 },
    });
    const mainLoopDisasm = [
      r2Line(0x300, "4eb900000400", "jsr 0x00000400.l"),
      r2Line(0x306, "4eb900000900", "jsr 0x00000900.l"),
      r2Line(0x30c, "4e75", "rts"),
    ].join("\n");
    const disassembler = fakeDisassembler({
      0x300: mainLoopDisasm,
      0x400: controllerDisasm(0x400),
    });
    const result = await new LogicAnalyzerAgent({ disassembler }).analyze(ws.romPath);

    expect(result.callGraph).toBeDefined();
    expect(result.callGraph?.nodes.map((node) => node.key)).toEqual(["mainLoop", "readJoystickInput"]);
    expect(result.callGraph?.edges).toEqual([
      {
        from: "mainLoop",
        fromAddress: "0x000300",
        instructionAddress: "0x000300",
        to: "readJoystickInput",
        toAddress: "0x000400",
        mnemonic: "jsr",
        kind: "call",
      },
      {
        from: "mainLoop",
        fromAddress: "0x000300",
        instructionAddress: "0x000306",
        to: null,
        toAddress: "0x000900",
        mnemonic: "jsr",
        kind: "call",
      },
    ]);
    expect(result.callGraph?.unresolvedTargets).toEqual(["0x000900"]);
    expect(result.callGraph?.cycles).toEqual([]);

    const mainLoopFile = path.join(ws.root, "extracted/test-game/logic/main_loop.ts");
    const mainLoopSource = fs.readFileSync(mainLoopFile, "utf-8");
    expect(mainLoopSource).toContain("// jsr -> readJoystickInput (0x000400)");
    expect((mainLoopSource.match(/\/\/ jsr ->/g) ?? []).length).toBe(1);
    expect(mainLoopSource).toContain("sp = (sp - 4) >>> 0;");
    expect(mainLoopSource).toContain("pc = _target;");

    const readSource = fs.readFileSync(
      path.join(ws.root, "extracted/test-game/logic/read_joystick_input.ts"),
      "utf-8",
    );
    expect(readSource).not.toContain("// jsr ->");
  });

  it("извлекает только запрошенную функцию по functionKey и отклоняет неизвестный ключ", async () => {
    writeLogicConfig({
      readJoystickInput: { address: "0x200", instructionCount: 3 },
      waitForVBlank: { address: "0x300", instructionCount: 3 },
    });
    const disassembler = fakeDisassembler({
      0x200: controllerDisasm(0x200),
      0x300: vblankDisasm(0x300),
    });
    const agent = new LogicAnalyzerAgent({ disassembler });
    const result = await agent.analyze(ws.romPath, { functionKey: "waitForVBlank" });
    expect(result.functions.map((f) => f.name)).toEqual(["waitForVBlank"]);
    expect(fs.existsSync(path.join(ws.root, "extracted/test-game/logic/wait_for_vblank.ts"))).toBe(true);
    expect(fs.existsSync(path.join(ws.root, "extracted/test-game/logic/read_joystick_input.ts"))).toBe(false);

    await expect(agent.analyze(ws.romPath, { functionKey: "unknownFunction" })).rejects.toThrow(
      /logic\.functions\.unknownFunction/,
    );
  });

  it("валидирует logic.functions схемой до конвертации и не создаёт файлов", async () => {
    writeLogicConfig({ readJoystickInput: { address: "zzz" } });
    const agent = new LogicAnalyzerAgent({ disassembler: fakeDisassembler({}) });
    await expect(agent.analyze(ws.romPath)).rejects.toThrow(
      /Invalid logic\.functions.*Invalid LogicFunctionsConfig/i,
    );
    expect(fs.existsSync(path.join(ws.root, "extracted", "test-game", "logic"))).toBe(false);
    expect(sharedContext.getExtractedAssets()).toHaveLength(0);

    sharedContext.reset();
    writeLogicConfig({ sub_0200: { address: "0x200" } });
    await expect(agent.analyze(ws.romPath)).rejects.toThrow(/meaningful function name/i);
    expect(fs.existsSync(path.join(ws.root, "extracted", "test-game", "logic"))).toBe(false);
  });

  it("отклоняет коллизию snake_case-ключей и не оставляет частичных файлов при ошибке", async () => {
    writeLogicConfig({
      readJoystickInput: { address: "0x200", instructionCount: 3 },
      read_joystick_input: { address: "0x300", instructionCount: 3 },
    });
    const agent = new LogicAnalyzerAgent({ disassembler: fakeDisassembler({}) });
    await expect(agent.analyze(ws.romPath)).rejects.toThrow(
      /TypeScript file 'read_joystick_input\.ts'/,
    );
    expect(fs.existsSync(path.join(ws.root, "extracted", "test-game", "logic"))).toBe(false);

    sharedContext.reset();
    writeLogicConfig({
      readJoystickInput: { address: "0x200", instructionCount: 3 },
      waitForVBlank: { address: "0x300", instructionCount: 3 },
    });
    const failing = new LogicAnalyzerAgent({
      disassembler: fakeDisassembler({ 0x200: controllerDisasm(0x200) }),
    });
    await expect(failing.analyze(ws.romPath)).rejects.toThrow(
      /Failed to analyze logic function 'waitForVBlank'/,
    );
    expect(fs.existsSync(path.join(ws.root, "extracted", "test-game", "logic"))).toBe(false);
    expect(sharedContext.getExtractedAssets()).toHaveLength(0);
  });

  it("откат записи сохраняет существовавшие до запуска файлы и не оставляет временных", async () => {
    writeLogicConfig({
      readJoystickInput: { address: "0x200", instructionCount: 3 },
      waitForVBlank: { address: "0x300", instructionCount: 3 },
    });
    const logicDir = path.join(ws.root, "extracted", "test-game", "logic");
    fs.mkdirSync(logicDir, { recursive: true });
    const firstFile = path.join(logicDir, "read_joystick_input.ts");
    fs.writeFileSync(firstFile, "OLD CONTENT", "utf-8");
    // Второй путь занимает директория — запись/чтение снимка упадёт после записи первого файла.
    fs.mkdirSync(path.join(logicDir, "wait_for_vblank.ts"), { recursive: true });

    const agent = new LogicAnalyzerAgent({
      disassembler: fakeDisassembler({
        0x200: controllerDisasm(0x200),
        0x300: vblankDisasm(0x300),
      }),
    });
    await expect(agent.analyze(ws.romPath)).rejects.toThrow(/Failed to write logic files/);
    expect(fs.readFileSync(firstFile, "utf-8")).toBe("OLD CONTENT");
    expect(fs.readdirSync(logicDir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    expect(sharedContext.getExtractedAssets()).toHaveLength(0);
  });

  it("игнорирует несоответствующий ROM gameConfig в sharedContext", async () => {
    writeLogicConfig({ readJoystickInput: { address: "0x200", instructionCount: 3 } });
    const otherRom = path.join(ws.root, "roms", "other.gen");
    fs.copyFileSync(ws.romPath, otherRom);
    await new RomInspectorAgent().inspect(otherRom);
    sharedContext.setGameConfig({
      id: "test-game",
      name: "Test Game",
      romFile: "test.gen",
      soundDriver: "GEMS",
      knownCompression: [],
      logic: { functions: { readJoystickInput: { address: "0x200", instructionCount: 3 } } },
    });
    const agent = new LogicAnalyzerAgent({
      disassembler: fakeDisassembler({}),
      llmUnavailableReason: "OPENAI_API_KEY is not set",
    });
    await expect(agent.analyze(otherRom)).rejects.toThrow(/logic\.functions.*OPENAI_API_KEY is not set/);
    expect(fs.existsSync(path.join(ws.root, "extracted", "test-rom-domestic", "logic"))).toBe(false);
  });
});

describe("LogicAnalyzerAgent: LLM-поиск и авто-именование", () => {
  it("повторяет попытку с feedback после невалидного ответа и именует функции осмысленно", async () => {
    prepareSignatureRom();
    const prompts: string[] = [];
    const responses = [
      "{}",
      JSON.stringify({
        functions: {
          readJoystickInput: {
            address: "0x402",
            instructionCount: 3,
            description: "Читает состояние джойстика.",
          },
          calculateCombat: {
            address: "0x500",
            instructionCount: 7,
            description: "Считает урон по полям структуры юнита.",
          },
        },
      }),
    ];
    let call = 0;
    const llm: LLMProvider = {
      async chat(messages: Message[], _tools?: Tool[]): Promise<LLMResponse> {
        prompts.push(messages[messages.length - 1].content);
        return { content: responses[Math.min(call++, responses.length - 1)], finishReason: "stop" };
      },
    };
    const disassembler = fakeDisassembler({
      0x402: controllerDisasm(0x402),
      0x500: combatDisasm(0x500),
    });
    const result = await new LogicAnalyzerAgent({ llm, disassembler }).analyze(ws.romPath);

    expect(result.game).toBe("test-rom-domestic");
    expect(result.source).toBe("llm");
    expect(result.functions.map((f) => f.name).sort()).toEqual(["calculateCombat", "readJoystickInput"]);
    expect(fs.existsSync(path.join(ws.root, "extracted/test-rom-domestic/logic/read_joystick_input.ts"))).toBe(true);
    expect(fs.existsSync(path.join(ws.root, "extracted/test-rom-domestic/logic/calculate_combat.ts"))).toBe(true);
    const combatSource = fs.readFileSync(
      path.join(ws.root, "extracted/test-rom-domestic/logic/calculate_combat.ts"),
      "utf-8",
    );
    expect(combatSource).toContain("export function calculateCombat(memory: M68kMemory): void");
    expect(combatSource).toContain("// Description: Считает урон по полям структуры юнита.");
    expect(combatSource).toContain("Detected signature math");

    expect(call).toBe(2);
    expect(prompts[0]).toMatch(/0x000402/);
    expect(prompts[0]).toMatch(/0xA10003/);
    expect(prompts[1]).toMatch(/не прошёл валидацию/i);
    expect(prompts[1]).toMatch(/Invalid LogicFunctionsConfig/i);
  });

  it("отклоняет placeholder-имя sub_<addr> и повторяет попытку", async () => {
    prepareSignatureRom();
    const prompts: string[] = [];
    const responses = [
      JSON.stringify({ functions: { sub_0402: { address: "0x402", instructionCount: 3 } } }),
      JSON.stringify({
        functions: { readJoystickInput: { address: "0x402", instructionCount: 3 } },
      }),
    ];
    let call = 0;
    const llm: LLMProvider = {
      async chat(messages: Message[]): Promise<LLMResponse> {
        prompts.push(messages[messages.length - 1].content);
        return { content: responses[Math.min(call++, responses.length - 1)], finishReason: "stop" };
      },
    };
    const result = await new LogicAnalyzerAgent({
      llm,
      disassembler: fakeDisassembler({ 0x402: controllerDisasm(0x402) }),
    }).analyze(ws.romPath);
    expect(result.source).toBe("llm");
    expect(result.functions[0].name).toBe("readJoystickInput");
    expect(call).toBe(2);
    expect(prompts[1]).toMatch(/meaningful function name|Invalid LogicFunctionsConfig/i);
  });

  it("повторяет попытку, если кандидат LLM не дизассемблируется", async () => {
    prepareSignatureRom();
    const prompts: string[] = [];
    const responses = [
      JSON.stringify({
        functions: { readJoystickInput: { address: "0x900", instructionCount: 3 } },
      }),
      JSON.stringify({
        functions: { readJoystickInput: { address: "0x402", instructionCount: 3 } },
      }),
    ];
    let call = 0;
    const llm: LLMProvider = {
      async chat(messages: Message[]): Promise<LLMResponse> {
        prompts.push(messages[messages.length - 1].content);
        return { content: responses[Math.min(call++, responses.length - 1)], finishReason: "stop" };
      },
    };
    const result = await new LogicAnalyzerAgent({
      llm,
      disassembler: fakeDisassembler({ 0x402: controllerDisasm(0x402) }),
    }).analyze(ws.romPath);
    expect(result.functions[0].address).toBe("0x000402");
    expect(call).toBe(2);
    expect(prompts[1]).toMatch(/failed validation/i);
  });

  it("фильтрует лишние функции при запрошенном functionKey и проверяет его наличие", async () => {
    prepareSignatureRom();
    const prompts: string[] = [];
    const llm: LLMProvider = {
      async chat(messages: Message[]): Promise<LLMResponse> {
        prompts.push(messages[messages.length - 1].content);
        return {
          content: JSON.stringify({
            functions: {
              readJoystickInput: { address: "0x402", instructionCount: 3 },
              waitForVBlank: { address: "0x500", instructionCount: 3 },
            },
          }),
          finishReason: "stop",
        };
      },
    };
    const result = await new LogicAnalyzerAgent({
      llm,
      disassembler: fakeDisassembler({
        0x402: controllerDisasm(0x402),
        0x500: vblankDisasm(0x500),
      }),
    }).analyze(ws.romPath, { functionKey: "readJoystickInput" });
    expect(result.functions.map((f) => f.name)).toEqual(["readJoystickInput"]);
    expect(fs.existsSync(path.join(ws.root, "extracted/test-rom-domestic/logic/wait_for_vblank.ts"))).toBe(false);
    expect(prompts[0]).toMatch(/Requested function key: readJoystickInput/);

    let missingCalls = 0;
    const countingMissing: LLMProvider = {
      async chat(): Promise<LLMResponse> {
        missingCalls++;
        return {
          content: JSON.stringify({
            functions: { waitForVBlank: { address: "0x500", instructionCount: 3 } },
          }),
          finishReason: "stop",
        };
      },
    };
    await expect(
      new LogicAnalyzerAgent({
        llm: countingMissing,
        disassembler: fakeDisassembler({ 0x500: vblankDisasm(0x500) }),
      }).analyze(ws.romPath, { functionKey: "readJoystickInput" }),
    ).rejects.toThrow(/does not define requested function 'readJoystickInput'/);
    expect(missingCalls).toBe(2);
  });

  it("LLM вызывает инструменты: disassemble использует инжектированный дизассемблер, outputPath запрещён", async () => {
    prepareSignatureRom();
    const toolMessages: string[] = [];
    let llmTools: Tool[] | undefined;
    let call = 0;
    const llm: LLMProvider = {
      async chat(messages: Message[], tools?: Tool[]): Promise<LLMResponse> {
        if (call === 0) {
          call++;
          llmTools = tools;
          return {
            content: "",
            finishReason: "tool_calls",
            toolCalls: [
              {
                id: "call-1",
                name: "disassemble",
                arguments: { romPath: ws.romPath, startAddress: 0x402, instructionCount: 3 },
              },
              {
                id: "call-2",
                name: "translate_m68k_function",
                arguments: {
                  romPath: ws.romPath,
                  address: "0x402",
                  instructionCount: 3,
                  outputPath: "extracted/test-rom-domestic/logic/evil.ts",
                },
              },
            ],
          };
        }
        for (const message of messages) {
          if (message.role === "tool") toolMessages.push(message.content);
        }
        call++;
        return {
          content: JSON.stringify({
            functions: { readJoystickInput: { address: "0x402", instructionCount: 3 } },
          }),
          finishReason: "stop",
        };
      },
    };
    const disassembler = fakeDisassembler({ 0x402: controllerDisasm(0x402) });
    const result = await new LogicAnalyzerAgent({ llm, disassembler }).analyze(ws.romPath);
    expect(result.source).toBe("llm");
    expect(result.functions[0].name).toBe("readJoystickInput");

    const toolNames = (llmTools ?? []).map((tool) => tool.name);
    expect(toolNames).toContain("disassemble");
    expect(toolNames).toContain("translate_m68k_function");
    const translateTool = (llmTools ?? []).find((tool) => tool.name === "translate_m68k_function");
    expect(JSON.stringify(translateTool?.parameters ?? {})).not.toContain("outputPath");
    // disassemble вызвал именно инжектированный fake-дизассемблер (без реального r2).
    expect(disassembler.calls.some((args) => args.startAddress === 0x402)).toBe(true);
    // outputPath отклонён на этапе discovery — файл не создан.
    expect(fs.existsSync(path.join(ws.root, "extracted/test-rom-domestic/logic/evil.ts"))).toBe(false);
    expect(toolMessages.join("\n")).toMatch(/outputPath is not allowed during LLM discovery/);
  });

  it("повторяет попытку при коллизии snake_case-имён в ответе LLM", async () => {
    prepareSignatureRom();
    const prompts: string[] = [];
    const responses = [
      JSON.stringify({
        functions: {
          readJoystickInput: { address: "0x402", instructionCount: 3 },
          read_joystick_input: { address: "0x402", instructionCount: 3 },
        },
      }),
      JSON.stringify({
        functions: { readJoystickInput: { address: "0x402", instructionCount: 3 } },
      }),
    ];
    let call = 0;
    const llm: LLMProvider = {
      async chat(messages: Message[]): Promise<LLMResponse> {
        prompts.push(messages[messages.length - 1].content);
        return { content: responses[Math.min(call++, responses.length - 1)], finishReason: "stop" };
      },
    };
    const result = await new LogicAnalyzerAgent({
      llm,
      disassembler: fakeDisassembler({ 0x402: controllerDisasm(0x402) }),
    }).analyze(ws.romPath);
    expect(result.functions.map((f) => f.name)).toEqual(["readJoystickInput"]);
    expect(call).toBe(2);
    expect(prompts[1]).toMatch(/TypeScript file 'read_joystick_input\.ts'/);
  });

  it("после двух невалидных ответов бросает ошибку и ничего не пишет", async () => {
    let calls = 0;
    const llm: LLMProvider = {
      async chat(): Promise<LLMResponse> {
        calls++;
        return { content: '{"functions":{}}', finishReason: "stop" };
      },
    };
    await expect(
      new LogicAnalyzerAgent({
        llm,
        disassembler: fakeDisassembler({}),
      }).analyze(ws.romPath),
    ).rejects.toThrow(/LLM failed to return a valid LogicFunctionsConfig/i);
    expect(calls).toBe(2);
    expect(fs.existsSync(path.join(ws.root, "extracted", "test-rom-domestic", "logic"))).toBe(false);
    expect(sharedContext.getExtractedAssets()).toHaveLength(0);
  });
});

describe("LogicAnalyzerAgent: детерминированный поиск по сигнатурам ROM (без LLM)", () => {
  it("находит readJoystickInput сканом портов, дизассемблирует и сохраняет TS", async () => {
    prepareSignatureRom();
    const disassembler = fakeDisassembler({ 0x402: controllerDisasm(0x402) });
    const agent = new LogicAnalyzerAgent({
      disassembler,
      llmUnavailableReason: "OPENAI_API_KEY is not set",
    });
    const result = await agent.analyze(ws.romPath);
    expect(result.source).toBe("signatures");
    expect(result.functions).toHaveLength(1);
    expect(result.functions[0]).toMatchObject({
      name: "readJoystickInput",
      address: "0x000402",
      filePath: "extracted/test-rom-domestic/logic/read_joystick_input.ts",
      signatures: ["controller-read"],
    });
    expect(result.functions[0].description).toMatch(/Automatically detected by ROM signature scan/);
    expect(fs.existsSync(path.join(ws.root, result.functions[0].filePath))).toBe(true);
    expect(disassembler.calls).toHaveLength(2);

    const p = await agent.plan(ws.romPath);
    expect(p.source).toBe("signatures");
    expect(Object.keys(p.functions)).toEqual(["readJoystickInput"]);
  });

  it("без сигнатур в ROM и без LLM/конфига бросает понятную ошибку", async () => {
    const agent = new LogicAnalyzerAgent({
      disassembler: fakeDisassembler({}),
      llmUnavailableReason: "OPENAI_API_KEY is not set",
    });
    await expect(agent.analyze(ws.romPath)).rejects.toThrow(
      /no logic\.functions.*OPENAI_API_KEY is not set.*signature scan/s,
    );
    expect(fs.existsSync(path.join(ws.root, "extracted", "test-rom-domestic", "logic"))).toBe(false);

    prepareSignatureRom();
    const withSignature = new LogicAnalyzerAgent({
      disassembler: fakeDisassembler({ 0x402: controllerDisasm(0x402) }),
      llmUnavailableReason: "OPENAI_API_KEY is not set",
    });
    await expect(withSignature.analyze(ws.romPath, { functionKey: "calculateCombat" })).rejects.toThrow(
      /not found by ROM signature scan.*readJoystickInput/,
    );
  });
});

describe("TeamLeadAgent: итеративный пайплайн", () => {
  it("из конфига запускает LogicAnalyzerAgent для каждой ключевой функции", async () => {
    writeLogicConfig({
      readJoystickInput: { address: "0x200", instructionCount: 3 },
      waitForVBlank: { address: "0x300", instructionCount: 3 },
    });
    const disassembler = fakeDisassembler({
      0x200: controllerDisasm(0x200),
      0x300: vblankDisasm(0x300),
    });
    const result = await new TeamLeadAgent({ disassembler }).analyzeLogic(ws.romPath);
    expect(result.game).toBe("test-game");
    expect(result.source).toBe("config");
    expect(result.functions.map((f) => f.name)).toEqual(["readJoystickInput", "waitForVBlank"]);
    expect(fs.existsSync(path.join(ws.root, "extracted/test-game/logic/read_joystick_input.ts"))).toBe(true);
    expect(fs.existsSync(path.join(ws.root, "extracted/test-game/logic/wait_for_vblank.ts"))).toBe(true);
    expect(disassembler.calls.map((call) => call.startAddress)).toEqual([0x200, 0x300]);

    const single = await new TeamLeadAgent({ disassembler }).analyzeLogic(ws.romPath, {
      functionKey: "waitForVBlank",
    });
    expect(single.functions.map((f) => f.name)).toEqual(["waitForVBlank"]);
  });

  it("при ошибке на второй функции не оставляет файлов и ассетов (атомарность TeamLead)", async () => {
    writeLogicConfig({
      readJoystickInput: { address: "0x200", instructionCount: 3 },
      waitForVBlank: { address: "0x300", instructionCount: 3 },
    });
    const disassembler = fakeDisassembler({ 0x200: controllerDisasm(0x200) });
    await expect(new TeamLeadAgent({ disassembler }).analyzeLogic(ws.romPath)).rejects.toThrow(
      /Failed to analyze logic function 'waitForVBlank'/,
    );
    expect(fs.existsSync(path.join(ws.root, "extracted", "test-game", "logic"))).toBe(false);
    expect(sharedContext.getExtractedAssets()).toHaveLength(0);
  });

  it("LLM-план ищется один раз на весь итеративный прогон", async () => {
    prepareSignatureRom();
    let llmCalls = 0;
    const llm: LLMProvider = {
      async chat(): Promise<LLMResponse> {
        llmCalls++;
        return {
          content: JSON.stringify({
            functions: {
              readJoystickInput: { address: "0x402", instructionCount: 3 },
              calculateCombat: { address: "0x500", instructionCount: 7 },
            },
          }),
          finishReason: "stop",
        };
      },
    };
    const disassembler = fakeDisassembler({
      0x402: controllerDisasm(0x402),
      0x500: combatDisasm(0x500),
    });
    const result = await new TeamLeadAgent({ llm, disassembler }).analyzeLogic(ws.romPath);
    expect(result.source).toBe("llm");
    expect(result.functions.map((f) => f.name).sort()).toEqual(["calculateCombat", "readJoystickInput"]);
    expect(llmCalls).toBe(1);
  });
});

describe("LogicAnalyzerAgent: валидация и утилиты", () => {
  it("validateLogicFunctionsConfig проверяет схему, имена и instructionCount", () => {
    const parsed = validateLogicFunctionsConfig({
      functions: {
        readJoystickInput: { address: "0x400", instructionCount: 40, description: "Input" },
      },
    });
    expect(parsed.readJoystickInput.address).toBe("0x400");
    expect(parsed.readJoystickInput.instructionCount).toBe(40);

    const invalidCases: unknown[] = [
      null,
      {},
      { functions: {} },
      { functions: { readJoystickInput: {} } },
      { functions: { readJoystickInput: { address: "zzz" } } },
      { functions: { readJoystickInput: { address: "0x400", instructionCount: 0 } } },
      { functions: { readJoystickInput: { address: "0x400", instructionCount: 1001 } } },
      { functions: { readJoystickInput: { address: "0x400", description: "" } } },
      { functions: { "bad-name": { address: "0x400" } } },
      { functions: { sub_4000: { address: "0x400" } } },
      { functions: { class: { address: "0x400" } } },
      { functions: { constructor: { address: "0x400" } } },
      { functions: { prototype: { address: "0x400" } } },
      JSON.parse('{"functions":{"__proto__":{"address":"0x400"}}}'),
      {
        functions: {
          readJoystickInput: { address: "0x400" },
          read_joystick_input: { address: "0x400" },
        },
      },
      {
        functions: {
          readJoystickInput: { address: "0x400" },
          readJoystickInputV2: { address: 1024 },
        },
      },
    ];
    for (const value of invalidCases) {
      expect(() => validateLogicFunctionsConfig(value)).toThrow(/Invalid LogicFunctionsConfig/i);
    }
    expect(isMeaningfulLogicName("calculateCombat")).toBe(true);
    expect(isMeaningfulLogicName("sub_4000")).toBe(false);
    expect(isMeaningfulLogicName("1bad")).toBe(false);
    expect(isMeaningfulLogicName("__proto__")).toBe(false);
    expect(isMeaningfulLogicName("constructor")).toBe(false);
    expect(isMeaningfulLogicName("prototype")).toBe(false);
  });

  it("extractLogicJsonObject извлекает объект из разметки", () => {
    expect(extractLogicJsonObject('```json\n{"functions":{}}\n```')).toEqual({ functions: {} });
    expect(() => extractLogicJsonObject("no json")).toThrow(/does not contain a JSON object/i);
  });
});
