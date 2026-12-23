import * as fs from "fs";
import * as path from "path";
import { z } from "zod";
import { Tool, LogicFunctionConfig, RomInfo, GameConfig } from "@ai-gen-reverser/contracts/types.js";
import { messageBus } from "../core/message-bus.js";
import { sharedContext } from "../core/shared-context.js";
import { LLMProvider } from "../core/llm-provider.js";
import { BaseAgent } from "../core/agent.js";
import { parseAddress } from "../core/gfx.js";
import {
  DEFAULT_LOGIC_INSTRUCTION_COUNT,
  MAX_LOGIC_INSTRUCTION_COUNT,
  isValidTsIdentifier,
  logicFunctionFileName,
} from "../core/m68k.js";
import { scanRomForSignatureCandidates } from "../core/logic.js";
import { buildCallGraph, type CallGraph, type M68kCallSite } from "../core/call-graph.js";
import { parseLogicProgram } from "@ai-gen-reverser/contracts/remake-pack.js";
import { extractJsonObject } from "../core/llm-json.js";
import { LOGIC_FUNCTIONS_STRUCTURED_OUTPUT } from "../core/structured-output.js";
import { buildKnowledgePromptSection } from "../core/knowledge.js";
import { toSnakeCase } from "../core/text.js";
import { RomInspectorAgent, configMatchesRom, slugifyGameName } from "./rom-inspector-agent.js";
import { DisassemblerTool } from "../tools/disassembler-tool.js";
import { AssetExtractorTool } from "../tools/asset-extractor-tool.js";
import { LogicConverterTool, type DisassemblerLike } from "../tools/logic-converter-tool.js";
import { EmulatorStateTool } from "../tools/emulator-state-tool.js";
import { KnowledgeSearchTool } from "../tools/knowledge-search-tool.js";
import { WorkspaceTool } from "../tools/workspace-tool.js";
import {
  getWorkspaceRoot,
  resolveExistingInsideWorkspace,
  resolveExtractedOutputPath,
  resolveInsideWorkspace,
} from "@ai-gen-reverser/contracts/node/path-guard.js";

export { extractJsonObject, toSnakeCase };

export type LogicAnalysisSource = "config" | "llm" | "signatures";

export interface LogicAnalyzerOptions {
  llm?: LLMProvider;
  /** Причина, по которой LLM-провайдер недоступен (без секретов). */
  llmUnavailableReason?: string;
  /** Подмена дизассемблера для тестов. */
  disassembler?: DisassemblerLike;
}

export interface LogicPlan {
  game: string;
  source: LogicAnalysisSource;
  functions: Record<string, LogicFunctionConfig>;
}

export interface LogicAnalyzeOptions {
  /** Проанализировать только одну функцию по ключу. */
  functionKey?: string;
  /** Готовый план (используется TeamLeadAgent, чтобы не запускать LLM-поиск повторно). */
  plan?: LogicPlan;
}

export interface AnalyzedLogicFunction {
  key: string;
  name: string;
  address: string;
  endAddress: string;
  instructionCount: number;
  filePath: string;
  warnings: string[];
  signatures: string[];
  description?: string;
}

export interface LogicAnalysisResult {
  game: string;
  source: LogicAnalysisSource;
  functions: AnalyzedLogicFunction[];
  /** Межфункциональный граф прямых вызовов между проанализированными функциями. */
  callGraph?: CallGraph;
  /** Этап 7.5: путь к JSON исполняемой модели логики (относительно workspace). */
  programPath?: string;
}

const addressSchema = z.union([
  z.number().int().min(0).max(0xffffffff),
  z
    .string()
    .refine((value) => {
      try {
        parseAddress(value);
        return true;
      } catch {
        return false;
      }
    }, "must be a number or hex string (e.g. 0x004000) within 0..0xFFFFFFFF"),
]);

const logicFunctionSchema = z.object({
  address: addressSchema,
  instructionCount: z.number().int().min(1).max(MAX_LOGIC_INSTRUCTION_COUNT).optional(),
  description: z.string().min(1).max(2000).optional(),
});

/** Осмысленное имя функции: валидный TS-идентификатор, не placeholder sub_<addr>. */
export function isMeaningfulLogicName(name: string): boolean {
  return isValidTsIdentifier(name) && !/^sub_[0-9a-f]+$/i.test(name);
}

export const logicFunctionsConfigSchema = z
  .object({
    functions: z.record(z.string().min(1).max(64), logicFunctionSchema),
  })
  .superRefine((value, ctx) => {
    const keys = Object.keys(value.functions);
    if (keys.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["functions"],
        message: "at least one logic function is required",
      });
    }
    const fileNames = new Map<string, string>();
    const addressOwners = new Map<number, string>();
    for (const key of keys) {
      let normalizedAddress: number | null = null;
      try {
        normalizedAddress = parseAddress(value.functions[key].address, "address");
      } catch {
        normalizedAddress = null;
      }
      if (normalizedAddress !== null) {
        const previousOwner = addressOwners.get(normalizedAddress);
        if (previousOwner) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["functions", key, "address"],
            message: `duplicate function address: '${previousOwner}' and '${key}' both start at ${value.functions[key].address}`,
          });
        } else {
          addressOwners.set(normalizedAddress, key);
        }
      }
      if (!isValidTsIdentifier(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["functions", key],
          message: "must be a valid TypeScript identifier (letters, digits, _, $), not a reserved word or forbidden property name (__proto__/constructor/prototype)",
        });
      } else if (!isMeaningfulLogicName(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["functions", key],
          message: "must be a meaningful function name (e.g. readJoystickInput), not a sub_<addr> placeholder",
        });
      } else {
        const fileName = logicFunctionFileName(key);
        const previousKey = fileNames.get(fileName);
        if (previousKey) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["functions", key],
            message: `collides with '${previousKey}': both map to TypeScript file '${fileName}'`,
          });
        } else {
          fileNames.set(fileName, key);
        }
      }
    }
  });

/** Валидирует ответ LLM/конфиг со списком ключевых функций логики. */
export function validateLogicFunctionsConfig(value: unknown): Record<string, LogicFunctionConfig> {
  const result = logicFunctionsConfigSchema.safeParse(value);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid LogicFunctionsConfig: ${details}`);
  }
  return result.data.functions as Record<string, LogicFunctionConfig>;
}

export function extractLogicJsonObject(text: string): unknown {
  return extractJsonObject(text);
}

function hexAddress(value: number, width = 6): string {
  return `0x${(value >>> 0).toString(16).toUpperCase().padStart(width, "0")}`;
}

export const LOGIC_ANALYZER_SYSTEM_PROMPT = `Ты — LogicAnalyzerAgent в системе AI Genesis Reverser.
Твоя задача — найти в ROM Sega Genesis ключевые функции игровой логики, осмысленно назвать их и вернуть конфигурацию для детерминированного перевода M68k -> TypeScript.

Типовые шаблоны Genesis (подробнее в knowledge/logic-patterns.md):
- Чтение джойстика: контроллеры 0xA10003 (data) / 0xA10005 / 0xA10007, управление направлением 0xA10002/0xA10004, битовые маски и сдвиги. Имя: readJoystickInput.
- Ожидание VBlank: опрос статуса VDP 0xC00004 (бит 3 = 0x0008) в цикле с обратной ветвью (btst/tst + bne/beq). Имя: waitForVBlank.
- Главный цикл: waitForVBlank + вызовы JSR/BSR update-функций + обратная ветвь цикла. Имя: mainLoop.
- Обновление юнитов/структур: доступ к полям d16(An)/indexed (x, y, hp, type, flags), add/sub, цикл по массиву. Имена: updateUnitPosition, updateUnits.
- Бой/урон: mulu/muls/divu/divs, вычитание защиты из атаки, clamp, запись hp. Имена: calculateCombat, calculateDamage.
- Диспетчеризация: jmp (a0) / jmp d16(a0, d0.w*4) по jump-таблице. Имя: dispatchState.

Ты можешь дизассемблировать ROM (disassemble), читать сырые байты (extract_bytes), искать справку в базе знаний (search_knowledge), проверять кандидата через translate_m68k_function (БЕЗ outputPath!) и запускать встроенный эмулятор (emulate_m68k, БЕЗ outputPath!) для проверки гипотез о поведении функции (регистры, флаги, обращения к VDP/контроллерам, звуковой подсистеме).
Обязательно проверь каждую возвращаемую функцию через translate_m68k_function без outputPath: адрес должен дизассемблироваться и переводиться без ошибок.
При сомнениях в семантике (какие регистры/память меняет функция, какие порты читает) запусти emulate_m68k с небольшим maxSteps и проверь регистры/ioReads/ioWrites/vdp/trace/sound; эмулятор поддерживает M68k, VDP (0xC00000..0xC0001F, DMA, прерывания), Z80/YM2612/SN76489/DAC и handshake 68k↔Z80 (A00000/A04000/A11100/A11200), звук и VDP-кадры доступны через captureVdpFrames/captureAudio/audioSampleRate/includeVdpMemory/includeSoundMemory, но такты приближённые и звук sample-based.

В финальном ответе верни ТОЛЬКО JSON-объект:
{
  "functions": {
    "readJoystickInput": {
      "address": "0x004000",
      "instructionCount": 40,
      "description": "Читает состояние контроллера 1 через порт 0xA10003 и собирает биты кнопок."
    }
  }
}
Ключи — осмысленные имена функций camelCase (валидный TS-идентификатор, не sub_<addr>).
instructionCount — целое 1..${MAX_LOGIC_INSTRUCTION_COUNT} (необязателен, по умолчанию ${DEFAULT_LOGIC_INSTRUCTION_COUNT}).
description — краткое пояснение механики на русском (необязателен).`;

export class LogicAnalyzerAgent {
  name = "LogicAnalyzer";
  systemPrompt = LOGIC_ANALYZER_SYSTEM_PROMPT;
  tools: Tool[];
  private llm?: LLMProvider;
  private llmUnavailableReason?: string;
  private disassembler: DisassemblerLike;
  private converter: LogicConverterTool;
  private extractor = new AssetExtractorTool();
  private workspace = new WorkspaceTool();
  private knowledgeTool = new KnowledgeSearchTool();

  constructor(options: LogicAnalyzerOptions = {}) {
    this.llm = options.llm;
    this.llmUnavailableReason = options.llmUnavailableReason;
    this.disassembler = options.disassembler ?? new DisassemblerTool();
    this.converter = new LogicConverterTool(this.disassembler);

    const disassembler = this.disassembler;
    const disassembleTool: Tool = {
      name: "disassemble",
      description:
        "Дизассемблирует Motorola 68000 код из ROM через radare2. ROM должен быть внутри workspace. Возвращает N инструкций с указанного адреса.",
      parameters: {
        type: "object",
        properties: {
          romPath: { type: "string", description: "Путь к ROM внутри workspace" },
          startAddress: { type: "number", description: "Начальный адрес (десятичное число)" },
          instructionCount: { type: "number", description: "Количество инструкций (1–10000)" },
        },
        required: ["romPath", "startAddress", "instructionCount"],
      },
      execute: (args) => disassembler.execute(args),
    };

    // Discovery-режим LLM: translate_m68k_function только проверяет кандидата и не пишет файлы.
    // outputPath намеренно отсутствует в схеме и отклоняется, если LLM его всё же передаст.
    const discoveryConverter: Tool = {
      name: "translate_m68k_function",
      description:
        "Детерминированно дизассемблирует функцию M68k и переводит её в TypeScript для проверки кандидата. На этапе поиска файлы не сохраняются (outputPath запрещён).",
      parameters: {
        type: "object",
        properties: {
          romPath: { type: "string", description: "Путь к ROM внутри workspace" },
          address: {
            type: ["string", "number"],
            description: "Адрес начала функции в ROM (hex-строка 0x... или число)",
          },
          instructionCount: {
            type: "number",
            description: `Количество инструкций для анализа (1..${MAX_LOGIC_INSTRUCTION_COUNT}, по умолчанию ${DEFAULT_LOGIC_INSTRUCTION_COUNT})`,
          },
          name: {
            type: "string",
            description: "Имя TS-функции (валидный идентификатор; по умолчанию sub_<hex адреса>)",
          },
          description: {
            type: "string",
            description: "Пояснение назначения функции (комментарий в шапке .ts)",
          },
        },
        required: ["romPath", "address"],
      },
      execute: (args) => {
        if (args.outputPath !== undefined) {
          return Promise.resolve({
            toolCallId: "",
            success: false,
            error: "outputPath is not allowed during LLM discovery; files are written only after validation",
          });
        }
        return this.converter.execute(args);
      },
    };

    // Discovery-режим: эмулятор только для проверки гипотез, файлы не пишутся (outputPath запрещён).
    const emulator = new EmulatorStateTool();
    const discoveryEmulator: Tool = {
      name: emulator.name,
      description: emulator.description,
      parameters: emulator.parameters,
      execute: (args) => {
        if (args.outputPath !== undefined) {
          return Promise.resolve({
            toolCallId: "",
            success: false,
            error: "outputPath is not allowed during LLM discovery; files are written only after validation",
          });
        }
        return emulator.execute(args);
      },
    };

    this.tools = [disassembleTool, this.extractor, discoveryConverter, this.knowledgeTool, discoveryEmulator, this.workspace];
  }

  /** Совместимость с интерфейсом Agent: task = путь к ROM. */
  async run(task: string): Promise<string> {
    const result = await this.analyze(task.trim());
    return JSON.stringify(result);
  }

  /**
   * Определяет список ключевых функций: из logic.functions конфига игры,
   * через LLM-поиск или детерминированный скан сигнатур ROM.
   */
  async plan(romPath: string, options: { functionKey?: string } = {}): Promise<LogicPlan> {
    const { info, game, gameConfig } = await this.ensureContext(romPath);
    const configured = gameConfig?.logic?.functions;
    const functionKey = options.functionKey?.trim() || undefined;

    if (configured && Object.keys(configured).length > 0) {
      let validated: Record<string, LogicFunctionConfig>;
      try {
        validated = validateLogicFunctionsConfig({ functions: configured });
      } catch (error) {
        throw new Error(
          `Invalid logic.functions for game '${game}': ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      if (functionKey && !Object.hasOwn(validated, functionKey)) {
        throw new Error(
          `Logic function '${functionKey}' is not defined. Add logic.functions.${functionKey} { address, instructionCount?, description? } to workspace/games-configs/<game>.json (game '${game}').`,
        );
      }
      return {
        game,
        source: "config",
        functions: functionKey ? { [functionKey]: validated[functionKey] } : validated,
      };
    }

    const absRom = await resolveExistingInsideWorkspace(romPath, "ROM path");
    const rom = fs.readFileSync(absRom);

    if (this.llm) {
      const functions = await this.discoverFunctionsWithLLM(romPath, info, game, gameConfig, rom, functionKey);
      return { game, source: "llm", functions };
    }

    const functions = await this.discoverFunctionsBySignatures(romPath, rom);
    if (functionKey) {
      if (!Object.hasOwn(functions, functionKey)) {
        const found = Object.keys(functions);
        throw new Error(
          `Logic function '${functionKey}' was not found by ROM signature scan. ` +
            `Add logic.functions.${functionKey} to workspace/games-configs/<game>.json or configure OPENAI_API_KEY` +
            `${found.length > 0 ? ` (signature candidates: ${found.join(", ")})` : ""}.`,
        );
      }
      return { game, source: "signatures", functions: { [functionKey]: functions[functionKey] } };
    }
    if (Object.keys(functions).length === 0) {
      const reason = this.llmUnavailableReason ? ` (${this.llmUnavailableReason})` : "";
      throw new Error(
        `Game '${game}' has no logic.functions in games-configs, no LLM provider is configured${reason}, ` +
          "and no key functions were found by ROM signature scan. " +
          "Добавьте секцию logic.functions в workspace/games-configs/<game>.json или настройте OPENAI_API_KEY.",
      );
    }
    return { game, source: "signatures", functions };
  }

  /** Анализирует функции (все из плана или одну по functionKey) и сохраняет TS в extracted/<game>/logic/. */
  async analyze(romPath: string, options: LogicAnalyzeOptions = {}): Promise<LogicAnalysisResult> {
    messageBus.log(this.name, "info", `Analyzing game logic: ${romPath}`);

    const { game } = await this.ensureContext(romPath);
    const functionKey = options.functionKey?.trim() || undefined;
    const plan = options.plan ?? (await this.plan(romPath, { functionKey }));

    if (plan.game !== game) {
      throw new Error(`Logic plan belongs to game '${plan.game}', but current game is '${game}'`);
    }

    let entries = plan.functions;
    if (functionKey) {
      if (!Object.hasOwn(entries, functionKey)) {
        throw new Error(`Logic function '${functionKey}' is missing from the logic plan`);
      }
      entries = { [functionKey]: entries[functionKey] };
    }
    if (Object.keys(entries).length === 0) {
      throw new Error(`Logic plan for game '${game}' contains no functions`);
    }

    const workspaceRoot = getWorkspaceRoot();

    interface PreparedFunction {
      key: string;
      entry: LogicFunctionConfig;
      outputPath: string;
      absOut: string;
      filePath: string;
    }

    const usedFiles = new Map<string, string>();
    const usedAddresses = new Map<number, string>();
    const prepared: PreparedFunction[] = [];

    // Сначала проверяем имена, коллизии файлов/адресов и outputPath, ничего не записывая.
    for (const [key, entry] of Object.entries(entries)) {
      if (!isMeaningfulLogicName(key)) {
        throw new Error(
          `Invalid logic function name '${key}': must be a meaningful TypeScript identifier (e.g. readJoystickInput)`,
        );
      }
      const normalizedAddress = parseAddress(entry.address, "address");
      const previousAddressOwner = usedAddresses.get(normalizedAddress);
      if (previousAddressOwner) {
        throw new Error(
          `Logic functions '${previousAddressOwner}' and '${key}' have the same address ${entry.address}`,
        );
      }
      usedAddresses.set(normalizedAddress, key);
      const fileName = logicFunctionFileName(key);
      const previousKey = usedFiles.get(fileName);
      if (previousKey) {
        throw new Error(
          `Logic functions '${previousKey}' and '${key}' map to the same TypeScript file '${fileName}'`,
        );
      }
      usedFiles.set(fileName, key);

      const outputPath = `extracted/${game}/logic/${fileName}`;
      let absOut: string;
      try {
        absOut = await resolveExtractedOutputPath(outputPath);
      } catch (error) {
        throw new Error(
          `Invalid output path for logic function '${key}': ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      prepared.push({
        key,
        entry,
        outputPath,
        absOut,
        filePath: path.relative(workspaceRoot, absOut).split(path.sep).join("/"),
      });
    }

    interface ConvertedFunction extends PreparedFunction {
      name: string;
      address: string;
      endAddress: string;
      instructionCount: number;
      typescript: string;
      codeHex: string;
      warnings: string[];
      signatures: string[];
      calls: M68kCallSite[];
    }

    // Карта «адрес цели -> имя TS-функции» для именованных комментариев JSR/BSR/JMP.
    const callTargets = prepared.map((item) => ({
      address: parseAddress(item.entry.address, "address"),
      name: item.key,
    }));

    // Конвертируем все функции в память до записи файлов (атомарность при ошибке на N-й функции).
    const converted: ConvertedFunction[] = [];
    for (const item of prepared) {
      const toolArgs: Record<string, unknown> = {
        romPath,
        address: item.entry.address,
        name: item.key,
        instructionCount: item.entry.instructionCount ?? DEFAULT_LOGIC_INSTRUCTION_COUNT,
        callTargets,
      };
      if (item.entry.description !== undefined) toolArgs.description = item.entry.description;

      const result = await this.converter.execute(toolArgs);
      if (!result.success) {
        throw new Error(
          `Failed to analyze logic function '${item.key}': ${result.error ?? "unknown error"}`,
        );
      }
      const data = result.data as {
        name: string;
        address: string;
        endAddress: string;
        instructionCount: number;
        typescript: string;
        codeHex?: string;
        warnings: string[];
        signatures?: string[];
        calls?: M68kCallSite[];
      };
      converted.push({
        ...item,
        name: data.name,
        address: data.address,
        endAddress: data.endAddress,
        instructionCount: data.instructionCount,
        typescript: data.typescript,
        codeHex: data.codeHex ?? "",
        warnings: data.warnings ?? [],
        signatures: data.signatures ?? [],
        calls: data.calls ?? [],
      });
    }

    const callGraph = buildCallGraph(
      converted.map((item) => ({
        key: item.key,
        name: item.name,
        address: parseAddress(item.address, "address"),
        endAddress: parseAddress(item.endAddress, "endAddress"),
        calls: item.calls,
      })),
    );

    // Запись через временный файл + rename; для отката храним снимок прежнего содержимого,
    // чтобы ошибка на N-й функции не удаляла существовавшие до запуска файлы.
    const written: Array<{ absOut: string; previous: Buffer | null }> = [];
    try {
      for (const item of converted) {
        fs.mkdirSync(path.dirname(item.absOut), { recursive: true });
        const previous = fs.existsSync(item.absOut) ? fs.readFileSync(item.absOut) : null;
        const tmpPath = `${item.absOut}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
        try {
          fs.writeFileSync(tmpPath, item.typescript, "utf-8");
          fs.renameSync(tmpPath, item.absOut);
        } catch (writeError) {
          try {
            fs.unlinkSync(tmpPath);
          } catch {
            // best-effort cleanup of temp file
          }
          throw writeError;
        }
        written.push({ absOut: item.absOut, previous });
        messageBus.log(this.name, "info", `Logic function saved: ${item.absOut}`);
      }
    } catch (error) {
      for (const entry of written.reverse()) {
        try {
          if (entry.previous !== null) fs.writeFileSync(entry.absOut, entry.previous);
          else fs.unlinkSync(entry.absOut);
        } catch {
          // best-effort rollback
        }
      }
      throw new Error(`Failed to write logic files: ${error instanceof Error ? error.message : String(error)}`);
    }

    // Этап 7.5: исполняемая модель логики (окна кода функций + метаданные) в logic/program.json.
    const programOutputPath = `extracted/${game}/logic/program.json`;
    const absProgramOut = await resolveExtractedOutputPath(programOutputPath);
    const program = parseLogicProgram({
      schemaVersion: 1,
      game,
      functions: converted.map((item) => ({
        key: item.key,
        name: item.name,
        address: item.address,
        endAddress: item.endAddress,
        instructionCount: item.instructionCount,
        codeHex: item.codeHex,
      })),
      warnings: converted.flatMap((item) => item.warnings.map((warning) => `${item.key}: ${warning}`)),
      unresolvedTargets: callGraph.unresolvedTargets,
    });
    fs.mkdirSync(path.dirname(absProgramOut), { recursive: true });
    fs.writeFileSync(absProgramOut, `${JSON.stringify(program, null, 2)}\n`, "utf-8");
    const programPath = path.relative(workspaceRoot, absProgramOut).split(path.sep).join("/");
    messageBus.log(this.name, "info", `Logic program saved: ${absProgramOut}`);

    const functions: AnalyzedLogicFunction[] = [];
    for (const item of converted) {
      functions.push({
        key: item.key,
        name: item.name,
        address: item.address,
        endAddress: item.endAddress,
        instructionCount: item.instructionCount,
        filePath: item.filePath,
        warnings: item.warnings,
        signatures: item.signatures,
        description: item.entry.description,
      });
      sharedContext.addExtractedAsset({
        type: "logic",
        format: "typescript",
        path: item.filePath,
        metadata: {
          kind: "function",
          name: item.name,
          address: item.address,
          endAddress: item.endAddress,
          instructionCount: item.instructionCount,
          signatures: item.signatures,
          source: plan.source,
        },
      });
    }

    const result: LogicAnalysisResult = { game, source: plan.source, functions, callGraph, programPath };
    messageBus.log(
      this.name,
      "info",
      `Logic analyzed (${plan.source}): ${functions.length} function(s): ${functions.map((f) => f.filePath).join(", ")}`,
    );
    return result;
  }

  private async ensureContext(
    romPath: string,
  ): Promise<{ info: RomInfo; game: string; gameConfig: GameConfig | undefined }> {
    const existing = sharedContext.getContext();
    const sameRom =
      existing.romPath.length > 0 && path.resolve(existing.romPath) === path.resolve(romPath) && existing.romInfo;
    if (!sameRom) {
      await new RomInspectorAgent().inspect(romPath);
    }

    const context = sharedContext.getContext();
    const info = context.romInfo;
    if (!info) throw new Error("ROM info is missing in shared context; run RomInspectorAgent first");
    const game = context.currentGame;
    if (!game) throw new Error("Current game is not resolved; run RomInspectorAgent first");

    const workspaceRoot = getWorkspaceRoot();
    const absRomPath = resolveInsideWorkspace(romPath) ?? path.resolve(romPath);
    let gameConfig: GameConfig | undefined = context.gameConfig;
    if (gameConfig) {
      const matches =
        configMatchesRom(gameConfig, workspaceRoot, absRomPath) && slugifyGameName(gameConfig.id) === game;
      if (!matches) {
        messageBus.log(
          this.name,
          "warn",
          `Ignoring gameConfig '${gameConfig.id}' in shared context: it does not match ROM '${romPath}' / game '${game}'`,
        );
        gameConfig = undefined;
      }
    }
    return { info, game, gameConfig };
  }

  private async discoverFunctionsBySignatures(
    romPath: string,
    rom: Buffer,
  ): Promise<Record<string, LogicFunctionConfig>> {
    const candidates = scanRomForSignatureCandidates(rom, { maxCandidates: 8 });
    // Null-prototype объект защищает от спец-ключей (__proto__/constructor), даже если имя придёт из эвристики.
    const functions: Record<string, LogicFunctionConfig> = Object.create(null);
    let lastError: string | null = null;

    for (const candidate of candidates) {
      const probeName = `sub_${candidate.address.toString(16).toUpperCase().padStart(4, "0")}`;
      const result = await this.converter.execute({
        romPath,
        address: candidate.address,
        instructionCount: DEFAULT_LOGIC_INSTRUCTION_COUNT,
        name: probeName,
      });
      if (!result.success) {
        lastError = result.error ?? "unknown error";
        continue;
      }
      const data = result.data as {
        suggestedName?: string | null;
        signatures?: string[];
      };
      const detected = new Set(data.signatures ?? []);
      const verified = candidate.signatures.some((signature) => detected.has(signature));
      if (!verified) continue;

      let baseName = data.suggestedName ?? null;
      if (!baseName) {
        if (candidate.signatures.includes("controller-read")) baseName = "readJoystickInput";
        else if (candidate.signatures.includes("vblank-wait")) baseName = "waitForVBlank";
      }
      if (!baseName || !isMeaningfulLogicName(baseName)) continue;

      let name = baseName;
      let counter = 2;
      while (Object.hasOwn(functions, name)) {
        name = `${baseName}${counter++}`;
      }

      const ports = candidate.ports.join(", ");
      functions[name] = {
        address: hexAddress(candidate.address),
        instructionCount: DEFAULT_LOGIC_INSTRUCTION_COUNT,
        description: `Automatically detected by ROM signature scan (${candidate.signatures.join(", ")}; ports: ${ports}).`,
      };
    }

    if (Object.keys(functions).length === 0 && lastError) {
      messageBus.log(
        this.name,
        "warn",
        `Signature candidate conversion failed: ${lastError}`,
      );
    }
    return functions;
  }

  private async discoverFunctionsWithLLM(
    romPath: string,
    info: RomInfo,
    game: string,
    gameConfig: GameConfig | undefined,
    rom: Buffer,
    functionKey: string | undefined,
  ): Promise<Record<string, LogicFunctionConfig>> {
    if (!this.llm) throw new Error("LLM provider is not configured");

    const candidates = scanRomForSignatureCandidates(rom);
    const candidateLines =
      candidates.length > 0
        ? candidates.map(
            (candidate) =>
              `  - ${hexAddress(candidate.address)}: signatures=${candidate.signatures.join(",")} ports=${candidate.ports.join(",")} refs=${candidate.referenceAddresses
                .map((ref) => hexAddress(ref))
                .join(",")}`,
          )
        : ["  (none)"];
    const knownAddresses = gameConfig?.knownAddresses
      ? Object.entries(gameConfig.knownAddresses).map(([name, address]) => `${name}=${address}`)
      : [];

    const knowledgeSection = buildKnowledgePromptSection(
      `Genesis 68000 logic patterns controller joystick 0xA10003 VBlank 0xC00004 main loop jump table unit struct combat m68k to TypeScript ${game}`,
      { maxChars: 2500 },
    );
    const basePrompt = [
      `ROM path (inside workspace): ${romPath}`,
      `Game: ${game}`,
      `ROM: ${info.name}, size=${info.fileSize} bytes, entry point=${hexAddress(info.entryPoint)}`,
      `Known addresses: ${knownAddresses.join(", ") || "none"}`,
      "Deterministic ROM signature scan candidates (heuristic function starts):",
      ...candidateLines,
      ...(functionKey ? [`Requested function key: ${functionKey}`] : []),
      "",
      "Найди ключевые функции логики (чтение джойстика, VBlank/главный цикл, обновление юнитов, бой и т.п.),",
      "дай им осмысленные camelCase-имена и описания, проверь кандидатов через translate_m68k_function без outputPath.",
      functionKey
        ? `Верни JSON LogicFunctionsConfig с ключом "${functionKey}" в functions.`
        : "Верни JSON LogicFunctionsConfig (минимум одна функция) без пояснений.",
      ...(knowledgeSection ? ["", knowledgeSection] : []),
    ].join("\n");

    const maxAttempts = 2;
    let prompt = basePrompt;
    let lastError = "unknown error";
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const agent = new BaseAgent(
        "LogicAnalyzerLLM",
        LOGIC_ANALYZER_SYSTEM_PROMPT,
        this.tools,
        this.llm,
        16,
        LOGIC_FUNCTIONS_STRUCTURED_OUTPUT,
      );
      const response = await agent.run(prompt);
      try {
        const json = extractJsonObject(response);
        let functions = validateLogicFunctionsConfig(json);
        if (functionKey) {
          if (!Object.hasOwn(functions, functionKey)) {
            throw new Error(`LLM response does not define requested function '${functionKey}'`);
          }
          functions = { [functionKey]: functions[functionKey] };
        }

        for (const [key, entry] of Object.entries(functions)) {
          const args: Record<string, unknown> = {
            romPath,
            address: entry.address,
            name: key,
            instructionCount: entry.instructionCount ?? DEFAULT_LOGIC_INSTRUCTION_COUNT,
          };
          if (entry.description !== undefined) args.description = entry.description;
          const result = await this.converter.execute(args);
          if (!result.success) {
            throw new Error(
              `function '${key}' failed validation: ${result.error ?? "unknown error"}`,
            );
          }
          const data = result.data as { instructionCount?: number; typescript?: string };
          if (!data.typescript || !data.typescript.includes(`export function ${key}(`)) {
            throw new Error(`function '${key}' failed validation: no generated TypeScript function`);
          }
        }
        return functions;
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
        if (attempt < maxAttempts) {
          messageBus.log(
            this.name,
            "warn",
            `LLM logic config is invalid (attempt ${attempt}/${maxAttempts}): ${lastError}. Retrying with feedback.`,
          );
          prompt = `${basePrompt}\n\nПредыдущий ответ не прошёл валидацию: ${lastError}\nИсправь JSON и верни только корректный LogicFunctionsConfig.`;
        }
      }
    }
    throw new Error(`LLM failed to return a valid LogicFunctionsConfig: ${lastError}`);
  }
}
