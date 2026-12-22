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
import { PALETTE_SIZE, parseAddress, parseCramBuffer } from "../core/gfx.js";

export interface PaletteSegmentInput {
  address: string | number;
  paletteCount?: number;
  colorCount?: number;
}

interface ParsedSegment {
  address: number;
  colorCount: number;
}

function parseSegments(args: Record<string, unknown>): ParsedSegment[] {
  const rawSegments = args.segments;
  if (rawSegments !== undefined) {
    if (!Array.isArray(rawSegments) || rawSegments.length === 0) {
      throw new Error("segments must be a non-empty array");
    }
    return rawSegments.map((raw, i) => {
      if (!raw || typeof raw !== "object") throw new Error(`segments[${i}] must be an object`);
      const segment = raw as Record<string, unknown>;
      const address = parseAddress(segment.address, `segments[${i}].address`);
      if (segment.paletteCount !== undefined && segment.colorCount !== undefined) {
        throw new Error(`segments[${i}] must specify either paletteCount or colorCount, not both`);
      }
      let colorCount = PALETTE_SIZE;
      if (segment.paletteCount !== undefined) {
        const count = Number(segment.paletteCount);
        if (!Number.isInteger(count) || count < 1 || count > 16) {
          throw new Error(`segments[${i}].paletteCount must be an integer in 1..16`);
        }
        colorCount = count * PALETTE_SIZE;
      } else if (segment.colorCount !== undefined) {
        colorCount = Number(segment.colorCount);
      }
      if (!Number.isInteger(colorCount) || colorCount < 1 || colorCount > 256) {
        throw new Error(`segments[${i}].colorCount must be an integer in 1..256`);
      }
      return { address, colorCount };
    });
  }

  if (args.address === undefined) throw new Error("address (or segments) is required");
  if (args.paletteCount !== undefined && args.colorCount !== undefined) {
    throw new Error("Specify either paletteCount or colorCount, not both");
  }
  const address = parseAddress(args.address, "address");
  let colorCount = args.colorCount === undefined ? PALETTE_SIZE : Number(args.colorCount);
  if (args.paletteCount !== undefined) {
    const count = Number(args.paletteCount);
    if (!Number.isInteger(count) || count < 1 || count > 16) {
      throw new Error("paletteCount must be an integer in 1..16");
    }
    colorCount = count * PALETTE_SIZE;
  }
  if (!Number.isInteger(colorCount) || colorCount < 1 || colorCount > 256) {
    throw new Error("colorCount must be an integer in 1..256");
  }
  return [{ address, colorCount }];
}

export class PaletteExtractorTool implements Tool {
  name = "extract_palette";
  description =
    "Извлекает 4bpp палитру Genesis (CRAM: BGR 4-bit -> RGB 8-bit) из ROM по смещению в файле. Поддерживает несколько сегментов (segments) и сохраняет JSON внутрь workspace/extracted.";

  parameters = {
    type: "object",
    properties: {
      romPath: { type: "string", description: "Путь к ROM внутри workspace" },
      address: {
        type: ["string", "number"],
        description: "Смещение палитры в ROM (hex-строка 0x... или число). Не используется, если задан segments.",
      },
      colorCount: { type: "number", description: "Всего цветов (по умолчанию 16; палитры по 16 цветов)" },
      paletteCount: { type: "number", description: "Число 16-цветных линий (альтернатива colorCount)" },
      segments: {
        type: "array",
        description: "Несколько палитровых сегментов, склеиваемых в один JSON",
        items: {
          type: "object",
          properties: {
            address: { type: ["string", "number"] },
            paletteCount: { type: "number" },
            colorCount: { type: "number" },
          },
          required: ["address"],
        },
      },
      outputPath: {
        type: "string",
        description: "Куда сохранить JSON (относительно workspace, только внутри extracted/)",
      },
    },
    required: ["romPath"],
  };

  async execute(args: Record<string, unknown>): Promise<ToolResult> {
    const romPath = args.romPath as string;
    const outputPath = args.outputPath as string | undefined;
    const fail = (error: string): ToolResult => ({ toolCallId: "", success: false, error });

    let absRom: string;
    try {
      absRom = await resolveExistingInsideWorkspace(romPath, "ROM path");
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }

    let segments: ParsedSegment[];
    try {
      segments = parseSegments(args);
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }

    let absOut: string | null = null;
    if (outputPath !== undefined) {
      if (typeof outputPath !== "string" || outputPath.length === 0) return fail("outputPath must be a string");
      const extractedRoot = path.join(getWorkspaceRoot(), "extracted");
      const workspaceRelative = path.isAbsolute(outputPath)
        ? outputPath
        : path.resolve(getWorkspaceRoot(), outputPath);
      const cwdRelative = resolveInsideWorkspace(outputPath);
      const candidate = isInside(extractedRoot, workspaceRelative) ? workspaceRelative : cwdRelative;
      if (!candidate || !isInside(extractedRoot, candidate)) {
        return fail(`outputPath must be inside workspace/extracted: ${outputPath}`);
      }
      absOut = candidate;
      try {
        const realRoot = await resolveRealPath(extractedRoot);
        const realOut = await resolveRealPath(absOut);
        if (!isInside(realRoot, realOut)) {
          return fail(`outputPath escapes workspace/extracted via symlink: ${outputPath}`);
        }
      } catch (error) {
        return fail(`Invalid outputPath: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    try {
      const rom = fs.readFileSync(absRom);
      const chunks: Buffer[] = [];
      for (const segment of segments) {
        const bytes = segment.colorCount * 2;
        if (segment.address < 0 || segment.address + bytes > rom.length) {
          return fail(
            `Palette segment 0x${segment.address.toString(16)} (${segment.colorCount} colors) out of bounds (ROM size: ${rom.length} bytes)`,
          );
        }
        chunks.push(rom.subarray(segment.address, segment.address + bytes));
      }
      const palette = parseCramBuffer(Buffer.concat(chunks), PALETTE_SIZE);
      const document = {
        source: {
          segments: segments.map((s) => ({
            address: `0x${s.address.toString(16).toUpperCase().padStart(6, "0")}`,
            colorCount: s.colorCount,
          })),
          colorCount: palette.colorCount,
        },
        ...palette,
      };

      let savedPath: string | null = null;
      if (absOut) {
        fs.mkdirSync(path.dirname(absOut), { recursive: true });
        fs.writeFileSync(absOut, `${JSON.stringify(document, null, 2)}\n`, "utf-8");
        savedPath = absOut;
        messageBus.log("PaletteExtractorTool", "info", `Palette saved: ${absOut}`);
      }

      return {
        toolCallId: "",
        success: true,
        data: {
          colorCount: palette.colorCount,
          paletteCount: palette.palettes.length,
          palettes: palette.palettes,
          savedPath,
        },
      };
    } catch (error) {
      return fail(`Palette extraction failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
