import * as fs from "fs";
import * as path from "path";
import { Tool, ToolResult } from "@ai-gen-reverser/contracts/types.js";
import { messageBus } from "../core/message-bus.js";
import {
  getWorkspaceRoot,
  isInside,
  resolveExistingInsideWorkspace,
  resolveInsideWorkspace,
  resolveRealPath,
} from "@ai-gen-reverser/contracts/node/path-guard.js";

const MAX_EXTRACT = 4 * 1024 * 1024; // 4 MB за вызов
const BASE64_LIMIT = 1024; // base64 в ответ только для маленьких кусков (токены LLM)

export class AssetExtractorTool implements Tool {
  name = "extract_bytes";
  description =
    "Извлекает сырые байты из ROM (внутри workspace). Возвращает hex-превью 64 байта, base64 для кусков ≤1024 байт и/или сохраняет в файл внутри workspace.";

  parameters = {
    type: "object",
    properties: {
      romPath: { type: "string", description: "Путь к ROM внутри workspace" },
      startAddress: { type: "number", description: "Начальный адрес (десятичное число)" },
      length: { type: "number", description: "Количество байт (1–4194304)" },
      outputPath: { type: "string", description: "Куда сохранить (внутри workspace, опционально)" },
    },
    required: ["romPath", "startAddress", "length"],
  };

  async execute(args: Record<string, unknown>): Promise<ToolResult> {
    const romPath = args.romPath as string;
    const startAddress = Number(args.startAddress);
    const length = Number(args.length);
    const outputPath = args.outputPath as string | undefined;
    const fail = (error: string): ToolResult => ({ toolCallId: "", success: false, error });

    let absRom: string;
    try {
      absRom = await resolveExistingInsideWorkspace(romPath, "ROM path");
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }
    if (!Number.isInteger(startAddress) || startAddress < 0) return fail("startAddress must be a non-negative integer");
    if (!Number.isInteger(length) || length < 1 || length > MAX_EXTRACT)
      return fail(`length must be an integer in 1..${MAX_EXTRACT}`);

    let absOut: string | null = null;
    if (outputPath !== undefined) {
      absOut = resolveInsideWorkspace(outputPath);
      const extractedRoot = path.join(getWorkspaceRoot(), "extracted");
      if (!absOut || !isInside(extractedRoot, absOut)) {
        return fail(`outputPath must be inside workspace/extracted: ${outputPath}`);
      }
      try {
        const realExtractedRoot = await resolveRealPath(extractedRoot);
        const realOut = await resolveRealPath(absOut);
        if (!isInside(realExtractedRoot, realOut)) {
          return fail(`outputPath escapes workspace/extracted via symlink: ${outputPath}`);
        }
      } catch (error) {
        return fail(`Invalid outputPath: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    try {
      const buffer = fs.readFileSync(absRom);
      if (startAddress >= buffer.length) {
        return fail(`Start address 0x${startAddress.toString(16)} out of bounds (ROM size: ${buffer.length} bytes)`);
      }
      const endAddress = Math.min(startAddress + length, buffer.length);
      const bytes = buffer.subarray(startAddress, endAddress);
      const truncated = bytes.length < length;

      let savedPath: string | null = null;
      if (absOut) {
        fs.mkdirSync(path.dirname(absOut), { recursive: true });
        fs.writeFileSync(absOut, bytes);
        savedPath = absOut;
        messageBus.log("AssetExtractorTool", "info", `Saved ${bytes.length} bytes to ${absOut}`);
      }

      return {
        toolCallId: "",
        success: true,
        data: {
          startAddress,
          startAddressHex: "0x" + startAddress.toString(16),
          endAddress,
          endAddressHex: "0x" + endAddress.toString(16),
          length: bytes.length,
          requestedLength: length,
          truncated,
          hexPreview: bytes.subarray(0, 64).toString("hex"),
          base64: bytes.length <= BASE64_LIMIT ? bytes.toString("base64") : undefined,
          savedPath,
        },
      };
    } catch (error) {
      return fail(`Extraction failed: ${error}`);
    }
  }
}
