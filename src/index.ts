#!/usr/bin/env node
import { config } from "dotenv";
import { messageBus } from "./core/message-bus.js";
import { sharedContext } from "./core/shared-context.js";
import { LLMProvider } from "./core/llm-provider.js";
import { RomInspectorAgent } from "./agents/rom-inspector-agent.js";

// Загружаем .env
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
  node dist/index.js extract-palette ./workspace/roms/dune.gen 0x1A0000 32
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

  // Создаём LLM провайдер
  const llm = LLMProvider.create({
    provider: (process.env.LLM_PROVIDER || "openai") as any,
    apiKey: process.env.OPENAI_API_KEY || process.env.ANTHROPIC_API_KEY,
    baseUrl: process.env.OLLAMA_BASE_URL,
    model: process.env.LLM_MODEL || "gpt-4o",
  });

  switch (command) {
    case "inspect": {
      messageBus.log("Main", "info", "Running ROM inspection...");
      const inspector = new RomInspectorAgent(llm);
      const result = await inspector.inspect(romPath);
      console.log(result);
      break;
    }

    case "extract-graphics": {
      messageBus.log("Main", "info", "Running graphics extraction...");
      // TODO: запустить AssetHunterAgent
      console.log("Graphics extraction - coming soon");
      break;
    }

    case "extract-sounds": {
      messageBus.log("Main", "info", "Running sound extraction...");
      // TODO: запустить AssetHunterAgent для звуков
      console.log("Sound extraction - coming soon");
      break;
    }

    case "analyze-logic": {
      messageBus.log("Main", "info", "Running logic analysis...");
      // TODO: запустить LogicAnalyzerAgent
      console.log("Logic analysis - coming soon");
      break;
    }

    case "full-reverse": {
      messageBus.log("Main", "info", "Running full reverse engineering pipeline...");
      // TODO: запустить ReverserTeamLead
      console.log("Full pipeline - coming soon");
      break;
    }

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
