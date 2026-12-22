import * as fs from "fs";
import { Tool, ToolResult, RomInfo } from "@ai-gen-reverser/contracts/types.js";
import { messageBus } from "../core/message-bus.js";
import { resolveExistingInsideWorkspace } from "@ai-gen-reverser/contracts/node/path-guard.js";

const HEADER_END = 0x200; // заголовок Genesis включает region (0x1F0–0x1F3) и заканчивается на 0x1FF

export class RomParserTool implements Tool {
  name = "parse_rom_header";
  description =
    "Парсит заголовок Sega Genesis ROM (0x100–0x1FF): название, copyright, ROM/RAM адреса, region, чексумма, точка входа. ROM должен лежать внутри workspace.";

  parameters = {
    type: "object",
    properties: {
      romPath: { type: "string", description: "Путь к ROM (.gen) внутри workspace" },
    },
    required: ["romPath"],
  };

  async execute(args: Record<string, unknown>): Promise<ToolResult> {
    const romPath = args.romPath as string;
    let absPath: string;
    try {
      absPath = await resolveExistingInsideWorkspace(romPath, "ROM path");
    } catch (error) {
      return {
        toolCallId: "",
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }

    try {
      const buffer = fs.readFileSync(absPath);
      if (buffer.length < HEADER_END) {
        return {
          toolCallId: "",
          success: false,
          error: `File too small for a Genesis header: ${buffer.length} bytes (need >= ${HEADER_END})`,
        };
      }
      const romInfo = this.parseHeader(buffer);
      messageBus.log("RomParserTool", "info", `ROM header parsed: ${romInfo.name}`, {
        checksum: romInfo.checksum,
        isValid: romInfo.isValid,
      });
      return { toolCallId: "", success: true, data: romInfo };
    } catch (error) {
      return { toolCallId: "", success: false, error: `Failed to parse ROM: ${error}` };
    }
  }

  private parseHeader(buffer: Buffer): RomInfo {
    // Формат: https://segaretro.org/ROM_header
    const ascii = (s: number, e: number) => buffer.subarray(s, e).toString("ascii").replace(/\0/g, "").trim();

    const consoleName = ascii(0x100, 0x110);
    const copyright = ascii(0x110, 0x120);
    const domesticName = ascii(0x120, 0x150);
    const overseasName = ascii(0x150, 0x180);
    const productType = ascii(0x180, 0x18e);
    const region = ascii(0x1f0, 0x1f3);

    const checksum = buffer.readUInt16BE(0x18e);
    const calculatedChecksum = this.calculateChecksum(buffer);

    const romStart = buffer.readUInt32BE(0x1a0);
    const romEnd = buffer.readUInt32BE(0x1a4);
    const ramStart = buffer.readUInt32BE(0x1a8);
    const ramEnd = buffer.readUInt32BE(0x1ac);

    const initialStackPointer = buffer.readUInt32BE(0x0);
    const entryPoint = buffer.readUInt32BE(0x4);

    const warnings: string[] = [];
    if (!consoleName.toUpperCase().includes("SEGA"))
      warnings.push("Console name не содержит SEGA — возможно, это не Genesis ROM");
    if (!region) warnings.push("Region не указан в заголовке");
    if (checksum !== calculatedChecksum)
      warnings.push(
        `Checksum mismatch: stored 0x${checksum.toString(16)}, calculated 0x${calculatedChecksum.toString(16)}`,
      );
    if (entryPoint % 2 !== 0) warnings.push("Точка входа нечётная — M68k требует выравнивание по 2");
    if (entryPoint >= buffer.length) warnings.push("Точка входа за пределами ROM");
    if (romEnd !== buffer.length - 1) warnings.push("ROM end из заголовка не совпадает с размером файла");

    return {
      name: domesticName || overseasName,
      copyright,
      consoleName,
      domesticName,
      overseasName,
      productType,
      region,
      romStart,
      romEnd,
      ramStart,
      ramEnd,
      checksum,
      calculatedChecksum,
      isValid: checksum === calculatedChecksum,
      fileSize: buffer.length,
      entryPoint,
      initialStackPointer,
      warnings,
    };
  }

  /** Сумма 16-битных BE-слов от 0x200 до конца; нечётный хвостовой байт — старший байт слова */
  private calculateChecksum(buffer: Buffer): number {
    let sum = 0;
    let i = 0x200;
    for (; i + 1 < buffer.length; i += 2) sum += buffer.readUInt16BE(i);
    if (i < buffer.length) sum += buffer[i] << 8;
    return sum & 0xffff;
  }
}
