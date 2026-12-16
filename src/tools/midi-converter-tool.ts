import * as fs from "fs";
import * as path from "path";
import { Tool, ToolResult } from "../types/index.js";
import { messageBus } from "../core/message-bus.js";
import { parseAddress } from "../core/gfx.js";
import {
  DEFAULT_MIDI_DURATION_TICKS,
  convertGemsSongToMidi,
} from "../core/midi.js";
import {
  getWorkspaceRoot,
  isInside,
  resolveExistingInsideWorkspace,
  resolveInsideWorkspace,
  resolveRealPath,
} from "./path-guard.js";

function hexAddress(value: number, width = 6): string {
  return `0x${value.toString(16).toUpperCase().padStart(width, "0")}`;
}

export class MidiConverterTool implements Tool {
  name = "convert_to_midi";
  description =
    "Конвертирует песню из GEMS-подобного музыкального банка Sega Genesis ROM (формат Dune: таблица песен → заголовок треков → поток событий) в стандартный MIDI-файл (SMF format 1). Темп, инструменты, ноты и зацикливания треков учитываются; результат сохраняется только внутри workspace/extracted.";

  parameters = {
    type: "object",
    properties: {
      romPath: { type: "string", description: "Путь к ROM внутри workspace" },
      bankAddress: {
        type: ["string", "number"],
        description: "Смещение музыкального банка в ROM (hex-строка 0x... или число)",
      },
      songId: { type: "number", description: "Номер песни в банке (индекс в таблице смещений)" },
      durationTicks: {
        type: "number",
        description: `Сколько тиков драйвера экспортировать (по умолчанию ${DEFAULT_MIDI_DURATION_TICKS})`,
      },
      title: { type: "string", description: "Название MIDI-трека (необязательно)" },
      outputPath: {
        type: "string",
        description: "Куда сохранить .mid (относительно workspace, только внутри extracted/)",
      },
    },
    required: ["romPath", "bankAddress", "songId"],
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

    let bankAddress: number;
    try {
      bankAddress = parseAddress(args.bankAddress, "bankAddress");
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }

    const songId = Number(args.songId);
    if (!Number.isInteger(songId) || songId < 0) {
      return fail("songId must be a non-negative integer");
    }

    let durationTicks = DEFAULT_MIDI_DURATION_TICKS;
    if (args.durationTicks !== undefined) {
      durationTicks = Number(args.durationTicks);
      if (!Number.isInteger(durationTicks) || durationTicks < 1 || durationTicks > 1_000_000) {
        return fail("durationTicks must be an integer in 1..1000000");
      }
    }

    let title: string | undefined;
    if (args.title !== undefined) {
      if (typeof args.title !== "string") return fail("title must be a string");
      if (args.title.length > 256) return fail("title must be at most 256 characters");
      title = args.title;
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
      const { midi, song } = convertGemsSongToMidi(rom, {
        bankAddress,
        songId,
        durationTicks,
        title,
      });

      let savedPath: string | null = null;
      if (absOut) {
        fs.mkdirSync(path.dirname(absOut), { recursive: true });
        fs.writeFileSync(absOut, midi);
        savedPath = absOut;
        messageBus.log("MidiConverterTool", "info", `MIDI saved: ${absOut}`);
      }

      return {
        toolCallId: "",
        success: true,
        data: {
          savedPath,
          midiSize: midi.length,
          bankAddress: hexAddress(bankAddress),
          songId,
          headerAddress: hexAddress(song.headerAddress),
          trackCount: song.trackCount,
          noteCount: song.noteCount,
          tempoEventCount: song.tempoEvents.length,
          durationTicks: song.durationTicks,
          durationSeconds: song.durationSeconds,
          tracks: song.tracks.map((track) => ({
            index: track.index,
            address: track.startAddressHex,
            noteCount: track.notes.length,
            programChangeCount: track.programChanges.length,
            stoppedAtTick: track.stoppedAtTick ?? null,
            usesFrameClock: track.usesFrameClock,
          })),
        },
      };
    } catch (error) {
      return fail(`MIDI conversion failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
