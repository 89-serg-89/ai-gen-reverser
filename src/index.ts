#!/usr/bin/env node
import { config } from "dotenv";
import { messageBus } from "./core/message-bus.js";
import { sharedContext } from "./core/shared-context.js";
import { createLLMProvider } from "./core/llm-provider.js";
import { RomInspectorAgent } from "./agents/rom-inspector-agent.js";

config();

const command = process.argv[2];
const romPath = process.argv[3];

function printUsage(): void {
  console.log(`
AI Genesis Reverser - Sega Genesis ROM Reverse Engineering System

Usage:
  node dist/index.js inspect <rom-path>
  node dist/index.js extract-graphics <rom-path>
  node dist/index.js extract-sounds <rom-path>
  node dist/index.js analyze-logic <rom-path>
  node dist/index.js full-reverse <rom-path>
  node dist/index.js extract-palette <rom-path> <address> <count>
  node dist/index.js analyze-function <rom-path> <address> <instructions>

Examples:
  node dist/index.js inspect ./workspace/roms/dune.gen
  node dist/index.js full-reverse ./workspace/roms/dune.gen
`);
}

async function main(): Promise<void> {
  messageBus.log("Main", "info", `AI Genesis Reverser started. Command: ${command}`);

  if (!command || command === "help" || command === "--help") {
    printUsage();
    process.exit(0);
  }

  if (!romPath) {
    console.error("Error: ROM path is required");
    printUsage();
    process.exit(1);
  }

  sharedContext.setRomPath(romPath);

  const llm = createLLMProvider({
    provider: "openai",
    apiKey: process.env.OPENAI_API_KEY,
    model: process.env.OPENAI_MODEL || "gpt-4o",
  });

  switch (command) {
    case "inspect": {
      messageBus.log("Main", "info", "Running ROM inspection...");
      const inspector = new RomInspectorAgent(llm);
      const result = await inspector.inspect(romPath);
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
    default:
      console.error(`Unknown command: ${command}`);
      printUsage();
      process.exit(1);
  }

  messageBus.log("Main", "info", "Pipeline completed");
}

main().catch((error) => {
  console.error("Fatal error:", error);
  process.exit(1);
});
