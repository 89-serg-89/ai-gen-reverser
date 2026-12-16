#!/usr/bin/env node
import { config } from "dotenv";
import { messageBus } from "./core/message-bus.js";
import { sharedContext } from "./core/shared-context.js";
import { RomInspectorAgent } from "./agents/rom-inspector-agent.js";

config();

const command = process.argv[2];
const romPath = process.argv[3];

const KNOWN_COMMANDS = new Set([
  "inspect",
  "extract-graphics",
  "extract-sounds",
  "analyze-logic",
  "full-reverse",
  "extract-palette",
  "analyze-function",
]);

function printUsage(): void {
  console.log(`
AI Genesis Reverser - Sega Genesis ROM Reverse Engineering System

Usage:
  node dist/index.js inspect <rom-path> [--commit]
  node dist/index.js extract-graphics <rom-path>      (planned)
  node dist/index.js extract-sounds <rom-path>        (planned)
  node dist/index.js analyze-logic <rom-path>         (planned)
  node dist/index.js full-reverse <rom-path>          (planned)
  node dist/index.js extract-palette                  (not implemented)
  node dist/index.js analyze-function                 (not implemented)

Examples:
  node dist/index.js inspect "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen"
  node dist/index.js inspect ./workspace/roms/test.gen --commit
`);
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

  if (command === "extract-palette" || command === "analyze-function") {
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
      const result = await inspector.inspect(romPath, { commit: process.argv.includes("--commit") });
      console.log(result);
      break;
    }
    case "extract-graphics":
      messageBus.log("Main", "info", "Running graphics extraction...");
      console.log("Graphics extraction - coming soon");
      break;
    case "extract-sounds":
      messageBus.log("Main", "info", "Running sound extraction...");
      console.log("Sound extraction - coming soon");
      break;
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
