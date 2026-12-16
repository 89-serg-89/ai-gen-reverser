import * as fs from "fs";
import * as path from "path";
import { SoundDriverKind, Tool, ToolResult } from "../types/index.js";
import { messageBus } from "../core/message-bus.js";
import {
  Z80_RAM_BASE,
  Z80_RAM_END,
  detectSoundDriver,
} from "../core/sound.js";
import { parseAddress } from "../core/gfx.js";
import {
  getWorkspaceRoot,
  isInside,
  resolveExistingInsideWorkspace,
  resolveInsideWorkspace,
  resolveRealPath,
} from "./path-guard.js";

function parseHint(value: unknown): SoundDriverKind | undefined {
  if (value === undefined) return undefined;
  if (value === "GEMS" || value === "SMPS" || value === "custom") return value;
  throw new Error(`driverHint must be one of GEMS, SMPS, custom (got ${String(value)})`);
}

export class SoundDriverDetectorTool implements Tool {
  name = "detect_sound_driver";
  description =
    "Определяет звуковой драйвер Sega Genesis (GEMS/SMPS/custom) в ROM: находит Z80-образ драйвера (по заголовку DI/IM1/LD SP/JP или 68k-копировщику в Z80 RAM 0xA00000), анализирует сигнатуры и обращения к YM2612/PSG. Может сохранить отчёт JSON внутрь workspace/extracted.";

  parameters = {
    type: "object",
    properties: {
      romPath: { type: "string", description: "Путь к ROM внутри workspace" },
      address: {
        type: ["string", "number"],
        description:
          "Явное смещение Z80-образа драйвера в ROM (hex-строка 0x... или число). Не путать с адресом Z80 RAM 0xA00000.",
      },
      size: { type: "number", description: "Размер Z80-образа драйвера в байтах (1..0x2000)" },
      driverHint: {
        type: "string",
        enum: ["GEMS", "SMPS", "custom"],
        description: "Подсказка из game config (soundDriver); проверяется по ROM-сигнатурам",
      },
      outputPath: {
        type: "string",
        description: "Куда сохранить JSON-отчёт (относительно workspace, только внутри extracted/)",
      },
    },
    required: ["romPath"],
  };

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

    let address: number | undefined;
    try {
      if (args.address !== undefined) address = parseAddress(args.address, "address");
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }

    let size: number | undefined;
    if (args.size !== undefined) {
      size = Number(args.size);
      if (!Number.isInteger(size)) return fail("size must be an integer");
    }

    let hint: SoundDriverKind | undefined;
    try {
      hint = parseHint(args.driverHint);
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }

    let absOut: string | null = null;
    if (outputPath !== undefined) {
      if (typeof outputPath !== "string" || outputPath.length === 0) return fail("outputPath must be a string");
      try {
        const extractedRoot = path.join(getWorkspaceRoot(), "extracted");
        const workspaceRelative = path.isAbsolute(outputPath)
          ? outputPath
          : path.resolve(getWorkspaceRoot(), outputPath);
        const cwdRelative = resolveInsideWorkspace(outputPath);
        const candidate = isInside(extractedRoot, workspaceRelative) ? workspaceRelative : cwdRelative;
        if (!candidate || !isInside(extractedRoot, candidate)) {
          return fail(`outputPath must be inside workspace/extracted: ${outputPath}`);
        }
        const realRoot = await resolveRealPath(extractedRoot);
        const realOut = await resolveRealPath(candidate);
        if (!isInside(realRoot, realOut)) {
          return fail(`outputPath escapes workspace/extracted via symlink: ${outputPath}`);
        }
        absOut = candidate;
      } catch (error) {
        return fail(`Invalid outputPath: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    try {
      const rom = fs.readFileSync(absRom);
      const detection = detectSoundDriver(rom, { address, size, hint });

      const document = {
        source: {
          romFile: path.basename(absRom),
          z80RamWindow: `0x${Z80_RAM_BASE.toString(16).toUpperCase()}-0x${Z80_RAM_END.toString(16).toUpperCase()}`,
          mode: detection.mode,
          address: address === undefined ? null : `0x${address.toString(16).toUpperCase().padStart(6, "0")}`,
          size: size ?? null,
        },
        driver: detection.driver,
        confidence: detection.confidence,
        image:
          detection.romAddress === undefined
            ? null
            : {
                romAddress: detection.romAddressHex,
                size: detection.size,
                entryOffset:
                  detection.entryOffset === undefined
                    ? null
                    : `0x${detection.entryOffset.toString(16).toUpperCase().padStart(4, "0")}`,
                stackPointer:
                  detection.stackPointer === undefined
                    ? null
                    : `0x${detection.stackPointer.toString(16).toUpperCase().padStart(4, "0")}`,
              },
        evidence: detection.evidence,
        candidates: detection.candidates,
      };

      let savedPath: string | null = null;
      if (absOut) {
        fs.mkdirSync(path.dirname(absOut), { recursive: true });
        fs.writeFileSync(absOut, `${JSON.stringify(document, null, 2)}\n`, "utf-8");
        savedPath = absOut;
        messageBus.log("SoundDriverDetectorTool", "info", `Sound driver report saved: ${absOut}`);
      }

      return {
        toolCallId: "",
        success: true,
        data: {
          driver: detection.driver,
          confidence: detection.confidence,
          mode: detection.mode,
          romAddress: detection.romAddressHex ?? null,
          size: detection.size ?? null,
          entryOffset: detection.entryOffset ?? null,
          stackPointer: detection.stackPointer ?? null,
          evidence: detection.evidence,
          candidateCount: detection.candidates.length,
          savedPath,
        },
      };
    } catch (error) {
      return fail(`Sound driver detection failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
