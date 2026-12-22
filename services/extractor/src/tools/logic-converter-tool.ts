import * as fs from "fs";
import * as path from "path";
import { Tool, ToolResult } from "@ai-gen-reverser/contracts/types.js";
import { messageBus } from "../core/message-bus.js";
import { parseAddress } from "../core/gfx.js";
import {
  DEFAULT_LOGIC_INSTRUCTION_COUNT,
  MAX_LOGIC_INSTRUCTION_COUNT,
  M68kCallTarget,
  buildM68kCodeImage,
  convertM68kToTypeScript,
  isValidTsIdentifier,
} from "../core/m68k.js";
import { analyzeM68kDisassembly, logicAnalysisComments } from "../core/logic.js";
import { extractM68kCallSites, type M68kCallSite } from "../core/call-graph.js";
import { DisassemblerTool } from "./disassembler-tool.js";
import { resolveExistingInsideWorkspace, resolveExtractedOutputPath } from "@ai-gen-reverser/contracts/node/path-guard.js";

function hexAddress(value: number, width = 6): string {
  return `0x${(value >>> 0).toString(16).toUpperCase().padStart(width, "0")}`;
}

/** Минимальный контракт дизассемблера для подмены в тестах. */
export interface DisassemblerLike {
  execute(args: Record<string, unknown>): Promise<ToolResult>;
}

export class LogicConverterTool implements Tool {
  name = "translate_m68k_function";
  description =
    "Детерминированно дизассемблирует функцию Motorola 68000 из ROM Sega Genesis (radare2) и переводит её в TypeScript-модуль с комментариями (state machine по адресам инструкций). Результат может быть сохранён только внутри workspace/extracted.";

  parameters = {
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
      callTargets: {
        type: "array",
        description:
          "Необязательная карта известных целей прямых JSR/BSR/JMP ({ address, name }) для именованных комментариев вызовов в TS",
        items: {
          type: "object",
          properties: {
            address: { type: ["string", "number"], description: "Адрес цели (hex-строка 0x... или число)" },
            name: { type: "string", description: "Имя TS-функции (валидный идентификатор)" },
          },
          required: ["address", "name"],
        },
      },
      outputPath: {
        type: "string",
        description: "Куда сохранить .ts (относительно workspace, только внутри extracted/)",
      },
    },
    required: ["romPath", "address"],
  };

  constructor(private readonly disassembler: DisassemblerLike = new DisassemblerTool()) {}

  async execute(args: Record<string, unknown>): Promise<ToolResult> {
    const fail = (error: string): ToolResult => ({ toolCallId: "", success: false, error });
    const romPath = args.romPath;
    const outputPath = args.outputPath;

    if (typeof romPath !== "string" || romPath.trim().length === 0) return fail("romPath is required");

    let absRom: string;
    try {
      absRom = await resolveExistingInsideWorkspace(romPath, "ROM path");
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }

    let address: number;
    try {
      address = parseAddress(args.address, "address");
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }

    let instructionCount = DEFAULT_LOGIC_INSTRUCTION_COUNT;
    if (args.instructionCount !== undefined) {
      instructionCount = Number(args.instructionCount);
      if (
        !Number.isInteger(instructionCount) ||
        instructionCount < 1 ||
        instructionCount > MAX_LOGIC_INSTRUCTION_COUNT
      ) {
        return fail(`instructionCount must be an integer in 1..${MAX_LOGIC_INSTRUCTION_COUNT}`);
      }
    }

    let functionName: string | undefined;
    if (args.name !== undefined) {
      if (typeof args.name !== "string" || !isValidTsIdentifier(args.name.trim())) {
        return fail("name must be a valid TypeScript identifier (letters, digits, _, $) and not a reserved word");
      }
      functionName = args.name.trim();
    }

    let description: string | undefined;
    if (args.description !== undefined) {
      if (typeof args.description !== "string" || args.description.trim().length === 0) {
        return fail("description must be a non-empty string");
      }
      if (args.description.length > 2000) {
        return fail("description must be at most 2000 characters");
      }
      description = args.description.trim();
    }

    let callTargets: M68kCallTarget[] | undefined;
    if (args.callTargets !== undefined) {
      if (!Array.isArray(args.callTargets)) {
        return fail("callTargets must be an array of { address, name }");
      }
      const normalized: M68kCallTarget[] = [];
      for (const rawTarget of args.callTargets) {
        if (!rawTarget || typeof rawTarget !== "object" || Array.isArray(rawTarget)) {
          return fail("callTargets must be an array of { address, name }");
        }
        const target = rawTarget as Record<string, unknown>;
        let targetAddress: number;
        try {
          targetAddress = parseAddress(target.address, "callTargets.address");
        } catch (error) {
          return fail(
            `Invalid callTargets.address: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        if (typeof target.name !== "string" || !isValidTsIdentifier(target.name.trim())) {
          return fail("callTargets.name must be a valid TypeScript identifier");
        }
        normalized.push({ address: targetAddress, name: target.name.trim() });
      }
      callTargets = normalized;
    }

    let absOut: string | null = null;
    if (outputPath !== undefined) {
      if (typeof outputPath !== "string" || outputPath.length === 0) return fail("outputPath must be a string");
      try {
        absOut = await resolveExtractedOutputPath(outputPath);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return fail(message.startsWith("outputPath ") ? message : `Invalid outputPath: ${message}`);
      }
    }

    let romSize: number;
    try {
      romSize = fs.statSync(absRom).size;
    } catch {
      return fail(`ROM not found: ${absRom}`);
    }
    if (address >= romSize) {
      return fail(`address ${hexAddress(address)} out of bounds (ROM size: ${romSize} bytes)`);
    }

    try {
      const disassemblyResult = await this.disassembler.execute({
        romPath: absRom,
        startAddress: address,
        instructionCount,
      });
      if (!disassemblyResult.success) {
        return fail(disassemblyResult.error ?? "Disassembly failed");
      }
      const disassembly = (disassemblyResult.data as { disassembly?: unknown } | undefined)?.disassembly;
      if (typeof disassembly !== "string" || disassembly.trim().length === 0) {
        return fail("Disassembler returned empty output");
      }

      const analysis = analyzeM68kDisassembly(disassembly);
      const analysisComments = [
        ...logicAnalysisComments(analysis),
        ...analysis.warnings.map((warning) => `Analysis warning: ${warning}`),
      ];
      const converted = convertM68kToTypeScript({
        disassembly,
        functionName,
        instructionCount,
        source: path.basename(absRom),
        description,
        comments: analysisComments,
        callTargets,
      });
      const calls: M68kCallSite[] = extractM68kCallSites(converted.instructions);
      const codeImage = buildM68kCodeImage(converted.instructions);

      let savedPath: string | null = null;
      if (absOut) {
        fs.mkdirSync(path.dirname(absOut), { recursive: true });
        fs.writeFileSync(absOut, converted.typescript, "utf-8");
        savedPath = absOut;
        messageBus.log("LogicConverterTool", "info", `TypeScript function saved: ${absOut}`);
      }

      return {
        toolCallId: "",
        success: true,
        data: {
          savedPath,
          name: converted.name,
          address: hexAddress(converted.startAddress),
          endAddress: hexAddress(converted.endAddress),
          instructionCount: converted.instructionCount,
          typescript: converted.typescript,
          warnings: converted.warnings,
          codeHex: codeImage.codeHex,
          analysisWarnings: analysis.warnings,
          signatures: analysis.signatures.map((signature) => signature.kind),
          suggestedName: analysis.suggestedName,
          calls,
        },
      };
    } catch (error) {
      return fail(`Logic conversion failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
