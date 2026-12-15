import { exec } from "child_process";
import { promisify } from "util";
import { Tool, ToolResult } from "../types";
import { messageBus } from "../core/message-bus.js";

const execAsync = promisify(exec);

export class DisassemblerTool implements Tool {
  name = "disassemble";
  description =
    "Дизассемблирует Motorola 68000 код из ROM файла используя radare2. Возвращает ассемблерные инструкции в указанном диапазоне адресов.";

  parameters = {
    type: "object",
    properties: {
      romPath: {
        type: "string",
        description: "Путь к ROM файлу",
      },
      startAddress: {
        type: "number",
        description: "Начальный адрес для дизассемблирования (в десятичном формате)",
      },
      instructionCount: {
        type: "number",
        description: "Количество инструкций для дизассемблирования",
      },
    },
    required: ["romPath", "startAddress", "instructionCount"],
  };

  async execute(args: Record<string, unknown>): Promise<ToolResult> {
    const romPath = args.romPath as string;
    const startAddress = args.startAddress as number;
    const instructionCount = args.instructionCount as number;

    try {
      // Radare2 command:
      // r2 -q -e asm.arch=m68k -e asm.bits=16 -c "s ADDRESS; pd COUNT" file
      const startHex = "0x" + startAddress.toString(16);
      const command = `r2 -q -e asm.arch=m68k -e asm.bits=16 -c "s ${startHex}; pd ${instructionCount}" "${romPath}"`;

      messageBus.log("DisassemblerTool", "debug", `Executing: ${command}`);

      const { stdout, stderr } = await execAsync(command, {
        timeout: 30000,
        maxBuffer: 10 * 1024 * 1024,
      });

      if (stderr) {
        messageBus.log("DisassemblerTool", "warn", `radare2 stderr: ${stderr}`);
      }

      return {
        toolCallId: "",
        success: true,
        data: {
          disassembly: stdout,
          startAddress: startHex,
          instructionCount: instructionCount,
        },
      };
    } catch (error) {
      return {
        toolCallId: "",
        success: false,
        error: `Disassembly failed: ${error}`,
      };
    }
  }
}
