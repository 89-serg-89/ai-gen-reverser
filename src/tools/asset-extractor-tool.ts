import * as fs from "fs";
import { Tool, ToolResult } from "../types";
import { messageBus } from "../core/message-bus.js";

export class AssetExtractorTool implements Tool {
  name = "extract_bytes";
  description =
    "Извлекает сырые байты из ROM файла по указанному диапазону адресов. Может сохранить в файл или вернуть hex-представление.";

  parameters = {
    type: "object",
    properties: {
      romPath: {
        type: "string",
        description: "Путь к ROM файлу",
      },
      startAddress: {
        type: "number",
        description: "Начальный адрес (в десятичном формате)",
      },
      length: {
        type: "number",
        description: "Количество байт для извлечения",
      },
      outputPath: {
        type: "string",
        description: "Путь для сохранения извлечённых байт (опционально)",
      },
    },
    required: ["romPath", "startAddress", "length"],
  };

  async execute(args: Record<string, unknown>): Promise<ToolResult> {
    const romPath = args.romPath as string;
    const startAddress = args.startAddress as number;
    const length = args.length as number;
    const outputPath = args.outputPath as string;

    try {
      const buffer = fs.readFileSync(romPath);

      if (startAddress < 0 || startAddress >= buffer.length) {
        return {
          toolCallId: "",
          success: false,
          error: `Start address 0x${startAddress.toString(16)} is out of bounds (ROM size: ${buffer.length} bytes)`,
        };
      }

      const endAddress = Math.min(startAddress + length, buffer.length);
      const extractedBytes = buffer.subarray(startAddress, endAddress);

      let savedPath = null;
      if (outputPath) {
        fs.writeFileSync(outputPath, extractedBytes);
        savedPath = outputPath;
        messageBus.log("AssetExtractorTool", "info", `Saved ${extractedBytes.length} bytes to ${outputPath}`);
      }

      return {
        toolCallId: "",
        success: true,
        data: {
          startAddress: startAddress,
          startAddressHex: "0x" + startAddress.toString(16),
          endAddress: endAddress,
          endAddressHex: "0x" + endAddress.toString(16),
          length: extractedBytes.length,
          hexPreview: extractedBytes.subarray(0, 64).toString("hex"),
          savedPath: savedPath,
        },
      };
    } catch (error) {
      return {
        toolCallId: "",
        success: false,
        error: `Extraction failed: ${error}`,
      };
    }
  }
}
