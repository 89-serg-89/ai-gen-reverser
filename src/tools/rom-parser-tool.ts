import * as fs from "fs";
import { Tool, ToolResult, RomInfo } from "../types";
import { messageBus } from "../core/message-bus.js";

export class RomParserTool implements Tool {
  name = "parse_rom_header";
  description =
    "Парсит заголовок Sega Genesis ROM (адреса 0x100-0x1AC) и извлекает метаданные игры: название, copyright, адреса ROM/RAM, контрольную сумму";

  parameters = {
    type: "object",
    properties: {
      romPath: {
        type: "string",
        description: "Путь к ROM файлу (.gen)",
      },
    },
    required: ["romPath"],
  };

  async execute(args: Record<string, unknown>): Promise<ToolResult> {
    const romPath = args.romPath as string;

    try {
      const buffer = fs.readFileSync(romPath);
      const romInfo = this.parseHeader(buffer);

      messageBus.log("RomParserTool", "info", `ROM header parsed: ${romInfo.name}`, {
        checksum: romInfo.checksum,
        isValid: romInfo.isValid,
      });

      return {
        toolCallId: "",
        success: true,
        data: romInfo,
      };
    } catch (error) {
      return {
        toolCallId: "",
        success: false,
        error: `Failed to parse ROM: ${error}`,
      };
    }
  }

  private parseHeader(buffer: Buffer): RomInfo {
    // Sega Genesis ROM Header format
    // https://segaretro.org/ROM_header

    const consoleName = buffer.subarray(0x100, 0x110).toString("ascii").replace(/\0/g, "").trim();
    const copyright = buffer.subarray(0x110, 0x120).toString("ascii").replace(/\0/g, "").trim();
    const domesticName = buffer.subarray(0x120, 0x150).toString("ascii").replace(/\0/g, "").trim();
    const overseasName = buffer.subarray(0x150, 0x180).toString("ascii").replace(/\0/g, "").trim();
    const productType = buffer.subarray(0x180, 0x18c).toString("ascii").replace(/\0/g, "").trim();

    // Контрольная сумма (big-endian на 0x18E)
    const checksum = buffer.readUInt16BE(0x18e);

    // Адреса ROM и RAM
    const romStart = buffer.readUInt32BE(0x1a0);
    const romEnd = buffer.readUInt32BE(0x1a4);
    const ramStart = buffer.readUInt32BE(0x1a8);
    const ramEnd = buffer.readUInt32BE(0x1ac);

    // Вычисляем контрольную сумму (сумма всех 16-битных слов после заголовка)
    let calculatedChecksum = 0;
    for (let i = 0x200; i < buffer.length; i += 2) {
      if (i + 1 < buffer.length) {
        calculatedChecksum += buffer.readUInt16BE(i);
      }
    }
    calculatedChecksum = calculatedChecksum & 0xffff;

    return {
      name: domesticName || overseasName,
      copyright: copyright,
      consoleName: consoleName,
      domesticName: domesticName,
      overseasName: overseasName,
      productType: productType,
      romStart: romStart,
      romEnd: romEnd,
      ramStart: ramStart,
      ramEnd: ramEnd,
      checksum: checksum,
      calculatedChecksum: calculatedChecksum,
      isValid: checksum === calculatedChecksum,
    };
  }
}
