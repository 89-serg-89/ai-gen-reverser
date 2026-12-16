import * as path from "path";
import { Tool, TitleScreenConfig, RomInfo } from "../types/index.js";
import { messageBus } from "../core/message-bus.js";
import { sharedContext } from "../core/shared-context.js";
import { LLMProvider } from "../core/llm-provider.js";
import { BaseAgent } from "../core/agent.js";
import { RomInspectorAgent } from "./rom-inspector-agent.js";
import { DisassemblerTool } from "../tools/disassembler-tool.js";
import { AssetExtractorTool } from "../tools/asset-extractor-tool.js";
import { PaletteExtractorTool } from "../tools/palette-extractor-tool.js";
import { TileDecoderTool } from "../tools/tile-decoder-tool.js";
import { WorkspaceTool } from "../tools/workspace-tool.js";

export interface EntryPointAnalysis {
  entryPoint: number;
  instructionCount: number;
  disassemblyAvailable: boolean;
  vdpReferenceCount: number;
  vdpReferences: string[];
  candidateDataAddresses: string[];
}

export interface TitleScreenExtractionResult {
  game: string;
  palettePath: string;
  titleScreenPath: string;
  entryAnalysis: EntryPointAnalysis;
  scene: TitleScreenConfig;
}

export interface AssetHunterOptions {
  llm?: LLMProvider;
}

const VDP_ADDRESS = /0xc0000[0-9a-f]/i;
const ROM_ABS_ADDRESS = /\b0x0{0,2}([0-9a-f]{5,6})\b/gi;

export const ASSET_HUNTER_SYSTEM_PROMPT = `Ты — AssetHunterAgent в системе AI Genesis Reverser.
Твоя задача — найти в ROM Sega Genesis ресурсы заглавного экрана: тайлы, tilemap-слои (plane A/B) и палитры.

Карта памяти Genesis:
- VDP data port 0xC00000, control port 0xC00004
- Tilemap layers (nametable) хранятся в VRAM; 16-bit запись: bits 0-10 tile index, 11 hflip, 12 vflip, 13-14 palette line, 15 priority
- Палитра CRAM: 64 цвета, слово 0000 BBB0 GGG0 RRR0
- Тайлы 4bpp: 8x8, 32 байта, 2 пикселя в байте (старший ниббл — левый пиксель)

Ты можешь дизассемблировать ROM (r2), читать сырые байты, извлекать палитры и рендерить PNG.
Ищи ссылки на VDP, вызовы загрузки тайлов/палитр, таблицы сцен, сжатые потоки (Dune LZSS).
В финальном ответе верни ТОЛЬКО JSON-объект TitleScreenConfig:
{
  "tiles": { "address": "0x...", "format": "none|dune-lzss|dune-lzss-list", "count": 0 },
  "planes": [{ "address": "0x...", "format": "none|dune-lzss|dune-lzss-list", "width": 128, "height": 32, "offsetX": 0, "offsetY": 0, "transparentColor0": true }],
  "paletteSegments": [{ "address": "0x...", "paletteCount": 1 }],
  "viewport": { "widthTiles": 40, "heightTiles": 28 }
}
Порядок planes: сначала фон (plane B), затем передний план (plane A).`;

export class AssetHunterAgent {
  name = "AssetHunter";
  systemPrompt = ASSET_HUNTER_SYSTEM_PROMPT;
  tools: Tool[];
  private llm?: LLMProvider;
  private disassembler = new DisassemblerTool();
  private extractor = new AssetExtractorTool();
  private paletteTool = new PaletteExtractorTool();
  private tileDecoder = new TileDecoderTool();
  private workspace = new WorkspaceTool();

  constructor(options: AssetHunterOptions = {}) {
    this.llm = options.llm;
    this.tools = [
      this.disassembler,
      this.extractor,
      this.paletteTool,
      this.tileDecoder,
      this.workspace,
    ];
  }

  /** Совместимость с интерфейсом Agent: task = путь к ROM. */
  async run(task: string): Promise<string> {
    const result = await this.hunt(task.trim());
    return JSON.stringify(result);
  }

  async hunt(romPath: string): Promise<TitleScreenExtractionResult> {
    messageBus.log(this.name, "info", `Hunting title screen assets: ${romPath}`);

    const existing = sharedContext.getContext();
    const sameRom =
      existing.romPath.length > 0 && path.resolve(existing.romPath) === path.resolve(romPath) && existing.romInfo;
    if (!sameRom) {
      await new RomInspectorAgent().inspect(romPath);
    }

    const context = sharedContext.getContext();
    const info = context.romInfo;
    if (!info) throw new Error("ROM info is missing in shared context; run RomInspectorAgent first");
    const game = context.currentGame;
    if (!game) throw new Error("Current game is not resolved; run RomInspectorAgent first");

    const entryAnalysis = await this.analyzeEntryPoint(romPath, info);

    let scene = context.gameConfig?.graphics?.titleScreen;
    if (!scene) {
      if (!this.llm) {
        throw new Error(
          `Game '${game}' has no graphics.titleScreen in games-configs and no LLM provider is configured. ` +
            "Добавьте секцию graphics.titleScreen в workspace/games-configs/<game>.json или настройте OPENAI_API_KEY.",
        );
      }
      scene = await this.discoverTitleScreenWithLLM(romPath, info, game, entryAnalysis);
    }

    const palettePath = `extracted/${game}/graphics/palette.json`;
    const titleScreenPath = `extracted/${game}/graphics/title_screen.png`;

    const paletteResult = await this.paletteTool.execute({
      romPath,
      segments: scene.paletteSegments,
      outputPath: palettePath,
    });
    if (!paletteResult.success) {
      throw new Error(`Failed to extract palette: ${paletteResult.error ?? "unknown error"}`);
    }

    const tileResult = await this.tileDecoder.execute({
      romPath,
      outputPath: titleScreenPath,
      palettePath,
      tiles: scene.tiles,
      planes: scene.planes,
      viewport: scene.viewport,
    });
    if (!tileResult.success) {
      throw new Error(`Failed to decode title screen: ${tileResult.error ?? "unknown error"}`);
    }

    sharedContext.addExtractedAsset({
      type: "graphic",
      format: "json",
      path: palettePath,
      metadata: { kind: "palette" },
    });
    sharedContext.addExtractedAsset({
      type: "graphic",
      format: "png",
      path: titleScreenPath,
      metadata: { kind: "title_screen", ...(tileResult.data as Record<string, unknown>) },
    });

    const result: TitleScreenExtractionResult = {
      game,
      palettePath,
      titleScreenPath,
      entryAnalysis,
      scene,
    };
    messageBus.log(this.name, "info", `Title screen extracted: workspace/${titleScreenPath}`);
    return result;
  }

  /** Дизассемблирует первые 500 инструкций от entry point и собирает ссылки на VDP/ROM-данные. */
  async analyzeEntryPoint(romPath: string, info: RomInfo, instructionCount = 500): Promise<EntryPointAnalysis> {
    const empty: EntryPointAnalysis = {
      entryPoint: info.entryPoint,
      instructionCount,
      disassemblyAvailable: false,
      vdpReferenceCount: 0,
      vdpReferences: [],
      candidateDataAddresses: [],
    };

    const res = await this.disassembler.execute({
      romPath,
      startAddress: info.entryPoint,
      instructionCount,
    });
    if (!res.success || !res.data) {
      messageBus.log(this.name, "warn", `Disassembler unavailable for entry analysis: ${res.error ?? "unknown error"}`);
      return empty;
    }

    const disassembly = String((res.data as { disassembly?: unknown }).disassembly ?? "");
    const lines = disassembly.split(/\r?\n/).filter((line) => line.trim().length > 0);
    const vdpRefs: string[] = [];
    const dataAddresses = new Set<string>();

    for (const line of lines) {
      const vdpMatch = line.match(VDP_ADDRESS);
      if (vdpMatch) {
        vdpRefs.push(vdpMatch[0].toLowerCase());
        continue;
      }
      // Абсолютные ссылки на ROM (например "lea.l 0xb293e.l" или "move.l 0xc7c72.l").
      const leaMatch = /\b0x0{0,2}([0-9a-f]{5,6})\b/i.exec(line);
      if (leaMatch) {
        const addr = parseInt(leaMatch[1], 16);
        if (addr >= 0x200 && addr < info.fileSize) {
          dataAddresses.add(`0x${addr.toString(16).padStart(6, "0")}`);
        }
      }
    }

    // Дополнительный проход по общему regex (для адресов без префикса 0x0).
    ROM_ABS_ADDRESS.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = ROM_ABS_ADDRESS.exec(disassembly)) !== null) {
      const addr = parseInt(match[1], 16);
      if (addr >= 0x200 && addr < info.fileSize) {
        dataAddresses.add(`0x${addr.toString(16).padStart(6, "0")}`);
      }
    }

    return {
      entryPoint: info.entryPoint,
      instructionCount,
      disassemblyAvailable: true,
      vdpReferenceCount: vdpRefs.length,
      vdpReferences: [...new Set(vdpRefs)],
      candidateDataAddresses: [...dataAddresses].slice(0, 64),
    };
  }

  private async discoverTitleScreenWithLLM(
    romPath: string,
    info: RomInfo,
    game: string,
    analysis: EntryPointAnalysis,
  ): Promise<TitleScreenConfig> {
    if (!this.llm) throw new Error("LLM provider is not configured");

    const prompt = [
      `ROM path (inside workspace): ${romPath}`,
      `Game: ${game}`,
      `ROM: ${info.name}, size=${info.fileSize} bytes, entry point=0x${info.entryPoint.toString(16)}`,
      `Header: reset PC=0x${info.entryPoint.toString(16)}, SSP=0x${info.initialStackPointer.toString(16)}`,
      `Entry analysis (first ${analysis.instructionCount} instructions):`,
      `- disassembly available: ${analysis.disassemblyAvailable}`,
      `- VDP references: ${analysis.vdpReferences.join(", ") || "none"}`,
      `- candidate ROM addresses: ${analysis.candidateDataAddresses.slice(0, 40).join(", ") || "none"}`,
      "",
      "Найди ресурсы заглавного экрана, при необходимости проверь через инструменты палитры/байты/дизассемблер.",
      "Верни только JSON TitleScreenConfig без пояснений.",
    ].join("\n");

    const agent = new BaseAgent("AssetHunterLLM", ASSET_HUNTER_SYSTEM_PROMPT, this.tools, this.llm, 12);
    const response = await agent.run(prompt);
    const json = this.extractJsonObject(response);
    const parsed = this.validateSceneConfig(json);
    return parsed;
  }

  private extractJsonObject(text: string): unknown {
    const trimmed = text.trim();
    const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
    const candidate = fenced ? fenced[1].trim() : trimmed;
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start < 0 || end <= start) throw new Error("LLM response does not contain a JSON object");
    try {
      return JSON.parse(candidate.slice(start, end + 1));
    } catch (error) {
      throw new Error(`LLM returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private validateSceneConfig(value: unknown): TitleScreenConfig {
    if (!value || typeof value !== "object") throw new Error("LLM scene config must be an object");
    const raw = value as Record<string, unknown>;
    if (!raw.tiles || typeof raw.tiles !== "object") throw new Error("LLM scene config is missing tiles");
    if (!Array.isArray(raw.planes) || raw.planes.length === 0) {
      throw new Error("LLM scene config is missing planes");
    }
    if (!Array.isArray(raw.paletteSegments) || raw.paletteSegments.length === 0) {
      throw new Error("LLM scene config is missing paletteSegments");
    }
    return raw as unknown as TitleScreenConfig;
  }
}
