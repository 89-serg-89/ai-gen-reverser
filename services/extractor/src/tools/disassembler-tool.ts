import { execFile } from "child_process";
import { promisify } from "util";
import * as fs from "fs";
import { Tool, ToolResult } from "@ai-gen-reverser/contracts/types.js";
import { messageBus } from "../core/message-bus.js";
import { resolveExistingInsideWorkspace } from "@ai-gen-reverser/contracts/node/path-guard.js";
import { commandPolicy } from "./command-policy.js";

const execFileAsync = promisify(execFile);
const MAX_INSTRUCTIONS = 10000;

export class DisassemblerTool implements Tool {
  name = "disassemble";
  description =
    "Дизассемблирует Motorola 68000 код из ROM через radare2. ROM должен быть внутри workspace. Возвращает N инструкций с указанного адреса.";

  parameters = {
    type: "object",
    properties: {
      romPath: { type: "string", description: "Путь к ROM внутри workspace" },
      startAddress: { type: "number", description: "Начальный адрес (десятичное число)" },
      instructionCount: { type: "number", description: "Количество инструкций (1–10000)" },
    },
    required: ["romPath", "startAddress", "instructionCount"],
  };

  async execute(args: Record<string, unknown>): Promise<ToolResult> {
    const romPath = args.romPath as string;
    const startAddress = Number(args.startAddress);
    const instructionCount = Number(args.instructionCount);
    const fail = (error: string): ToolResult => ({ toolCallId: "", success: false, error });

    let absPath: string;
    try {
      absPath = await resolveExistingInsideWorkspace(romPath, "ROM path");
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }
    if (!Number.isInteger(startAddress) || startAddress < 0) return fail("startAddress must be a non-negative integer");
    if (!Number.isInteger(instructionCount) || instructionCount < 1 || instructionCount > MAX_INSTRUCTIONS) {
      return fail(`instructionCount must be an integer in 1..${MAX_INSTRUCTIONS}`);
    }

    let fileSize: number;
    try {
      fileSize = fs.statSync(absPath).size;
    } catch {
      return fail(`ROM not found: ${absPath}`);
    }
    if (startAddress >= fileSize) {
      return fail(`startAddress 0x${startAddress.toString(16)} out of bounds (ROM size: ${fileSize} bytes)`);
    }

    const startHex = "0x" + startAddress.toString(16);
    // execFile без shell: аргументы не интерполируются, инъекции невозможны.
    // m68k-плагин r2 32-битный; scr.color=0 — чистый текст без ANSI для LLM.
    const r2args = [
      "-q",
      "-a",
      "m68k",
      "-b",
      "32",
      "-e",
      "asm.cpu=68000",
      "-e",
      "scr.color=0",
      "-e",
      "scr.utf8=false",
      // Без этого r2 6+ рисует ветви ASCII-графикой (|, ,=<), и строки с ветвями
      // перестают начинаться с адреса — парсер M68k их теряет.
      "-e",
      "asm.lines=false",
      // Полные байты длинных инструкций (иначе r2 обрезает колонку и ставит "..").
      "-e",
      "asm.nbytes=16",
      // Не подменять immediates именами флагов/секций (например 0x100 -> section.header).
      "-e",
      "asm.sub.names=false",
      "-c",
      `s ${startHex}; pd ${instructionCount}`,
      absPath,
    ];

    if (!commandPolicy.isAllowed("r2", r2args)) return fail("r2 invocation blocked by security policy");
    messageBus.log("DisassemblerTool", "debug", `r2 ${r2args.join(" ")}`);

    try {
      const { stdout, stderr } = await execFileAsync("r2", r2args, { timeout: 30000, maxBuffer: 10 * 1024 * 1024 });
      // r2 при загрузке Genesis ROM печатает в stderr информационный баннер (INFO: ...).
      // Логируем только реальные ошибки/предупреждения, чтобы не засорять CLI stderr.
      const meaningfulStderr = stderr
        .split(/\r?\n/)
        .filter((line) => line.trim().length > 0 && !/^INFO:/i.test(line.trim()))
        .join("\n");
      if (meaningfulStderr) messageBus.log("DisassemblerTool", "warn", `radare2 stderr: ${meaningfulStderr}`);
      return {
        toolCallId: "",
        success: true,
        data: { disassembly: stdout, startAddress: startHex, instructionCount, romPath: absPath },
      };
    } catch (error) {
      const e = error as NodeJS.ErrnoException;
      if (e.code === "ENOENT")
        return fail("radare2 (r2) не найден. Запускайте в Docker-образе проекта или установите radare2.");
      return fail(`Disassembly failed: ${e.message}`);
    }
  }
}
