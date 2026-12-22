import { LLMProvider } from "../core/llm-provider.js";
import { messageBus } from "../core/message-bus.js";
import {
  LogicAnalyzerAgent,
  LogicAnalyzerOptions,
  LogicAnalysisSource,
  AnalyzedLogicFunction,
} from "./logic-analyzer-agent.js";
import type { DisassemblerLike } from "../tools/logic-converter-tool.js";
import type { CallGraph } from "../core/call-graph.js";

export interface TeamLeadOptions {
  llm?: LLMProvider;
  /** Причина, по которой LLM-провайдер недоступен (без секретов). */
  llmUnavailableReason?: string;
  /** Подмена дизассемблера для тестов. */
  disassembler?: DisassemblerLike;
}

export interface TeamLeadOptionsForRun {
  /** Проанализировать только одну ключевую функцию. */
  functionKey?: string;
}

export interface TeamLeadResult {
  game: string;
  source: LogicAnalysisSource;
  functions: AnalyzedLogicFunction[];
  callGraph?: CallGraph;
  /** Этап 7.5: путь к JSON исполняемой модели логики. */
  programPath?: string;
}

/**
 * Итеративный пайплайн Этапа 5.2: TeamLead получает план ключевых функций
 * (конфиг / LLM / сигнатуры) и по очереди запускает LogicAnalyzerAgent для каждой.
 */
export class TeamLeadAgent {
  name = "TeamLead";
  private logger = messageBus;
  private analyzerOptions: LogicAnalyzerOptions;

  constructor(options: TeamLeadOptions = {}) {
    this.analyzerOptions = {
      llm: options.llm,
      llmUnavailableReason: options.llmUnavailableReason,
      disassembler: options.disassembler,
    };
  }

  /** Совместимость с интерфейсом Agent: task = путь к ROM. */
  async run(task: string): Promise<string> {
    const result = await this.analyzeLogic(task.trim());
    return JSON.stringify(result);
  }

  async analyzeLogic(romPath: string, options: TeamLeadOptionsForRun = {}): Promise<TeamLeadResult> {
    this.logger.log(this.name, "info", `Starting iterative logic analysis: ${romPath}`);
    const analyzer = new LogicAnalyzerAgent(this.analyzerOptions);
    const plan = await analyzer.plan(romPath, { functionKey: options.functionKey });
    const keys = Object.keys(plan.functions);
    for (let index = 0; index < keys.length; index++) {
      this.logger.log(
        this.name,
        "info",
        `Planning function '${keys[index]}' (${index + 1}/${keys.length}) via LogicAnalyzerAgent`,
      );
    }

    // Один вызов analyze() на весь план: LogicAnalyzerAgent сначала конвертирует все функции
    // в память и только затем атомарно пишет файлы/регистрирует ассеты (без «теневых» .ts при ошибке N-й функции).
    const analyzed = await analyzer.analyze(romPath, { functionKey: options.functionKey, plan });
    const functions: AnalyzedLogicFunction[] = analyzed.functions;

    const result: TeamLeadResult = {
      game: plan.game,
      source: plan.source,
      functions,
      ...(analyzed.callGraph ? { callGraph: analyzed.callGraph } : {}),
      ...(analyzed.programPath ? { programPath: analyzed.programPath } : {}),
    };
    this.logger.log(
      this.name,
      "info",
      `Iterative logic analysis completed: ${functions.length} function(s) (${plan.source})`,
    );
    return result;
  }
}
