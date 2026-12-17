#!/usr/bin/env node
import * as path from "path";
import { config } from "dotenv";
import { messageBus } from "./core/message-bus.js";
import { sharedContext } from "./core/shared-context.js";
import { RomInspectorAgent } from "./agents/rom-inspector-agent.js";
import { AssetHunterAgent } from "./agents/asset-hunter-agent.js";
import { PaletteExtractorTool } from "./tools/palette-extractor-tool.js";
import { SoundDriverDetectorTool } from "./tools/sound-driver-detector-tool.js";
import { MidiConverterTool } from "./tools/midi-converter-tool.js";
import { SoundHunterAgent } from "./agents/sound-hunter-agent.js";
import { createOptionalLLM } from "./core/llm-provider.js";
import { getWorkspaceRoot } from "./tools/path-guard.js";
import { toSnakeCase } from "./core/text.js";

config();

const command = process.argv[2];
const romPath = process.argv[3];

const KNOWN_COMMANDS = new Set([
  "inspect",
  "extract-graphics",
  "extract-sounds",
  "extract-midi",
  "extract-music",
  "analyze-logic",
  "full-reverse",
  "extract-palette",
  "analyze-function",
]);

function printUsage(): void {
  console.log(`
AI Genesis Reverser - Sega Genesis ROM Reverse Engineering System

Usage:
  node dist/index.js inspect <rom-path>
  node dist/index.js extract-graphics <rom-path>
  node dist/index.js extract-palette <rom-path> [address colorCount] [outputPath]
    (без address — segments из graphics.titleScreen.paletteSegments в games-configs/<game>.json)
  node dist/index.js extract-sounds <rom-path>
    (Этап 4.1: детекция Z80-драйвера GEMS/SMPS/custom)
  node dist/index.js extract-midi <rom-path> [track-name] [output-path]
    (Этап 4.2: MIDI из sounds.music.<track-name> конфига; по умолчанию mainTheme -> main_theme.mid)
  node dist/index.js extract-music <rom-path> [track-name]
    (Этап 4.3: SoundHunterAgent — все треки sounds.music или LLM-поиск банка/трека)
  node dist/index.js analyze-logic <rom-path>         (planned)
  node dist/index.js full-reverse <rom-path>          (planned)
  node dist/index.js analyze-function                 (not implemented)

Examples:
  node dist/index.js inspect "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen"
  node dist/index.js extract-graphics "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen"
  node dist/index.js extract-palette "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen"
  node dist/index.js extract-palette "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" 0x0A6D98 16
  node dist/index.js extract-sounds "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen"
  node dist/index.js extract-midi "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen"
  node dist/index.js extract-music "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen"
`);
}

function optionalLLM(): { llm?: ReturnType<typeof createOptionalLLM>["provider"]; reason?: string } {
  const result = createOptionalLLM();
  if (result.reason) {
    messageBus.log("Main", "info", `LLM unavailable: ${result.reason}`);
  }
  return { llm: result.provider, reason: result.reason };
}

function formatWorkspacePath(absOrRelative: string): string {
  const absolute = path.isAbsolute(absOrRelative) ? absOrRelative : path.resolve(getWorkspaceRoot(), absOrRelative);
  return path.relative(getWorkspaceRoot(), absolute).split(path.sep).join("/");
}

async function main(): Promise<void> {
  messageBus.log("Main", "info", `AI Genesis Reverser started. Command: ${command}`);

  if (!command || command === "help" || command === "--help") {
    printUsage();
    process.exit(0);
  }

  if (!KNOWN_COMMANDS.has(command)) {
    console.error(`Unknown command: ${command}`);
    printUsage();
    process.exit(1);
  }

  if (command === "analyze-function") {
    console.error(`Command '${command}' is not implemented yet (planned for later ROADMAP stages).`);
    process.exit(1);
  }

  if (!romPath) {
    console.error("Error: ROM path is required");
    printUsage();
    process.exit(1);
  }

  sharedContext.setRomPath(romPath);

  switch (command) {
    case "inspect": {
      messageBus.log("Main", "info", "Running ROM inspection...");
      const inspector = new RomInspectorAgent();
      const result = await inspector.inspect(romPath);
      console.log(result);
      break;
    }
    case "extract-palette": {
      const addressArg = process.argv[4];
      const colorCount = process.argv[5] ? Number(process.argv[5]) : 16;
      messageBus.log("Main", "info", "Running palette extraction...");
      await new RomInspectorAgent().inspect(romPath);
      const context = sharedContext.getContext();
      const game = context.currentGame;
      const outputPath = process.argv[6] ?? `extracted/${game}/graphics/palette.json`;
      const tool = new PaletteExtractorTool();

      let args: Record<string, unknown>;
      if (addressArg) {
        args = { romPath, address: addressArg, colorCount, outputPath };
      } else {
        const segments = context.gameConfig?.graphics?.titleScreen?.paletteSegments;
        if (!segments || segments.length === 0) {
          console.error(
            `Error: palette address is required, or define graphics.titleScreen.paletteSegments in workspace/games-configs/<game>.json (game '${game}')`,
          );
          printUsage();
          process.exit(1);
        }
        args = { romPath, segments, outputPath };
      }

      const result = await tool.execute(args);
      if (!result.success) {
        console.error(`Palette extraction failed: ${result.error}`);
        process.exit(1);
      }
      const savedPath = (result.data as { savedPath?: string | null } | undefined)?.savedPath ?? outputPath;
      console.log(`Palette saved: workspace/${formatWorkspacePath(savedPath)}`);
      break;
    }
    case "extract-graphics": {
      messageBus.log("Main", "info", "Running graphics extraction...");
      const inspector = new RomInspectorAgent();
      await inspector.inspect(romPath);
      const { llm, reason } = optionalLLM();
      const hunter = new AssetHunterAgent({ llm, llmUnavailableReason: reason });
      const result = await hunter.hunt(romPath);
      console.log(`Title screen: workspace/${result.titleScreenPath}`);
      console.log(`Palette: workspace/${result.palettePath}`);
      break;
    }
    case "extract-sounds": {
      messageBus.log("Main", "info", "Running sound driver detection...");
      await new RomInspectorAgent().inspect(romPath);
      const context = sharedContext.getContext();
      const game = context.currentGame;
      const outputPath = `extracted/${game}/sounds/driver.json`;
      const driverConfig = context.gameConfig?.sounds?.z80Driver;
      const args: Record<string, unknown> = {
        romPath,
        outputPath,
        driverHint: context.gameConfig?.soundDriver,
      };
      if (driverConfig?.address !== undefined) args.address = driverConfig.address;
      if (driverConfig?.size !== undefined) args.size = driverConfig.size;

      const result = await new SoundDriverDetectorTool().execute(args);
      if (!result.success) {
        console.error(`Sound driver detection failed: ${result.error}`);
        process.exit(1);
      }
      const data = result.data as {
        driver: string;
        confidence: string;
        hint?: string | null;
        hintConflict?: boolean;
        romAddress?: string | null;
        size?: number | null;
        entryOffset?: number | null;
        stackPointer?: number | null;
        savedPath?: string | null;
      };
      if (data.driver === "unknown") {
        console.error(
          "Error: sound driver not detected. Add sounds.z80Driver { address, size } to workspace/games-configs/<game>.json " +
            "or check Z80 driver image in ROM.",
        );
        process.exit(1);
      }
      const conflictNote = data.hintConflict ? `, config hint '${data.hint}' conflicts with ROM` : "";
      console.log(`Sound driver: ${data.driver} (${data.confidence} confidence${conflictNote})`);
      if (data.romAddress) {
        const entry =
          typeof data.entryOffset === "number"
            ? `, entry 0x${data.entryOffset.toString(16).toUpperCase().padStart(4, "0")}`
            : "";
        const sp =
          typeof data.stackPointer === "number"
            ? `, SP 0x${data.stackPointer.toString(16).toUpperCase().padStart(4, "0")}`
            : "";
        console.log(`Driver image: ${data.romAddress} (${data.size} bytes${entry}${sp})`);
      }
      const savedPath = data.savedPath ?? outputPath;
      console.log(`Driver report: workspace/${formatWorkspacePath(savedPath)}`);
      break;
    }
    case "extract-midi": {
      messageBus.log("Main", "info", "Running MIDI conversion...");
      await new RomInspectorAgent().inspect(romPath);
      const context = sharedContext.getContext();
      const game = context.currentGame;
      const trackKey = process.argv[4] ?? "mainTheme";
      const music = context.gameConfig?.sounds?.music;
      const trackConfig = music?.[trackKey];
      if (!trackConfig) {
        console.error(
          `Error: sound track '${trackKey}' is not defined. Add sounds.music.${trackKey} { bankAddress, songId, durationTicks? } to workspace/games-configs/<game>.json (game '${game}').`,
        );
        process.exit(1);
      }
      const outputPath =
        process.argv[5] ??
        `extracted/${game}/sounds/${toSnakeCase(trackKey) || "track"}.mid`;
      const result = await new MidiConverterTool().execute({
        romPath,
        bankAddress: trackConfig.bankAddress,
        songId: trackConfig.songId,
        durationTicks: trackConfig.durationTicks,
        title: trackConfig.title,
        outputPath,
      });
      if (!result.success) {
        console.error(`MIDI conversion failed: ${result.error}`);
        process.exit(1);
      }
      const data = result.data as {
        savedPath?: string | null;
        songId: number;
        trackCount: number;
        noteCount: number;
        durationSeconds: number;
        tempoEventCount: number;
      };
      const savedPath = data.savedPath ?? outputPath;
      console.log(`MIDI saved: workspace/${formatWorkspacePath(savedPath)}`);
      console.log(
        `Song ${data.songId}: ${data.trackCount} tracks, ${data.noteCount} notes, ${data.durationSeconds}s (${data.tempoEventCount} tempo events)`,
      );
      break;
    }
    case "extract-music": {
      messageBus.log("Main", "info", "Running sound hunting (music extraction)...");
      await new RomInspectorAgent().inspect(romPath);
      const { llm, reason } = optionalLLM();
      const trackKey = process.argv[4];
      try {
        const hunter = new SoundHunterAgent({ llm, llmUnavailableReason: reason });
        const result = await hunter.huntSounds(romPath, { trackKey });
        for (const track of result.tracks) {
          console.log(`MIDI saved: workspace/${formatWorkspacePath(track.midiPath)}`);
          console.log(
            `Track '${track.key}': ${track.trackCount} tracks, ${track.noteCount} notes, ${track.durationSeconds}s (${track.tempoEventCount} tempo events, source: ${result.source})`,
          );
        }
      } catch (error) {
        console.error(`Music extraction failed: ${error instanceof Error ? error.message : String(error)}`);
        process.exit(1);
      }
      break;
    }
    case "analyze-logic":
      messageBus.log("Main", "info", "Running logic analysis...");
      console.log("Logic analysis - coming soon");
      break;
    case "full-reverse":
      messageBus.log("Main", "info", "Running full reverse engineering pipeline...");
      console.log("Full pipeline - coming soon");
      break;
  }

  messageBus.log("Main", "info", "Pipeline completed");
}

main().catch((error) => {
  console.error("Fatal error:", error);
  process.exit(1);
});
