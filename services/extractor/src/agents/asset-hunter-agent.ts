import * as path from "path";
import { z } from "zod";
import { Tool, TitleScreenConfig, RomInfo } from "@ai-gen-reverser/contracts/types.js";
import { messageBus } from "../core/message-bus.js";
import { sharedContext } from "../core/shared-context.js";
import { LLMProvider } from "../core/llm-provider.js";
import { BaseAgent } from "../core/agent.js";
import { parseAddress } from "../core/gfx.js";
import { extractJsonObject } from "../core/llm-json.js";
import { TITLE_SCREEN_STRUCTURED_OUTPUT } from "../core/structured-output.js";
import { buildKnowledgePromptSection } from "../core/knowledge.js";
import { RomInspectorAgent, configMatchesRom, slugifyGameName } from "./rom-inspector-agent.js";
import { SoundHunterAgent, SoundExtractionResult, SoundHuntOptions } from "./sound-hunter-agent.js";
import { DisassemblerTool } from "../tools/disassembler-tool.js";
import { AssetExtractorTool } from "../tools/asset-extractor-tool.js";
import { PaletteExtractorTool } from "../tools/palette-extractor-tool.js";
import { TileDecoderTool } from "../tools/tile-decoder-tool.js";
import { KnowledgeSearchTool } from "../tools/knowledge-search-tool.js";
import { WorkspaceTool } from "../tools/workspace-tool.js";
import { getWorkspaceRoot, resolveInsideWorkspace } from "@ai-gen-reverser/contracts/node/path-guard.js";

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
  /** Причина, по которой LLM-провайдер недоступен (без секретов). */
  llmUnavailableReason?: string;
}

const addressSchema = z.union([
  z.number().int().min(0).max(0xffffffff),
  z
    .string()
    .refine((value) => {
      try {
        parseAddress(value);
        return true;
      } catch {
        return false;
      }
    }, "must be a number or hex string (e.g. 0x1A0000) within 0..0xFFFFFFFF"),
]);

const formatSchema = z.enum(["none", "dune-lzss", "dune-lzss-list", "kosinski", "nemesis", "enigma"]);

const paletteSegmentSchema = z
  .object({
    address: addressSchema,
    paletteCount: z.number().int().min(1).max(16).optional(),
    colorCount: z.number().int().min(1).max(256).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.paletteCount !== undefined && value.colorCount !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "specify either paletteCount or colorCount, not both",
      });
    }
  });

export const titleScreenConfigSchema = z.object({
  tiles: z.object({
    address: addressSchema,
    format: formatSchema.optional(),
    count: z.number().int().min(1).optional(),
  }),
  planes: z
    .array(
      z.object({
        address: addressSchema,
        format: formatSchema.optional(),
        width: z.number().int().min(1).max(512),
        height: z.number().int().min(1).max(512).optional(),
        offsetX: z.number().int().optional(),
        offsetY: z.number().int().optional(),
        tileBase: z.number().int().min(0).max(0x7ff).optional(),
        transparentColor0: z.boolean().optional(),
      }),
    )
    .min(1),
  paletteSegments: z.array(paletteSegmentSchema).min(1),
  viewport: z
    .object({
      widthTiles: z.number().int().min(1).max(128).optional(),
      heightTiles: z.number().int().min(1).max(128).optional(),
    })
    .optional(),
});

export function validateSceneConfig(value: unknown): TitleScreenConfig {
  const result = titleScreenConfigSchema.safeParse(value);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid TitleScreenConfig: ${details}`);
  }
  return result.data as TitleScreenConfig;
}

export { extractJsonObject } from "../core/llm-json.js";

const VDP_ADDRESS_PATTERN = /0xc0000[0-9a-f]/gi;
const ROM_ABS_ADDRESS_PATTERN = /\b0x0{0,2}([0-9a-f]{5,6})\b/gi;

/** Чистый парсер вывода r2 (m68k): ссылки на VDP и кандидаты адресов ROM-данных. */
export function parseDisassemblyAnalysis(
  disassembly: string,
  info: Pick<RomInfo, "entryPoint" | "fileSize">,
  instructionCount = 500,
): EntryPointAnalysis {
  const lines = disassembly.split(/\r?\n/).filter((line) => line.trim().length > 0);
  const vdpRefs: string[] = [];
  const operandLines: string[] = [];
  for (const line of lines) {
    vdpRefs.push(...(line.match(VDP_ADDRESS_PATTERN) ?? []).map((value) => value.toLowerCase()));
    // Отбрасываем адрес инструкции в начале строки r2 ("0x000200  4e71  nop"),
    // оставляя операнды (например "lea.l 0xb293e.l").
    operandLines.push(line.replace(/^\s*0x[0-9a-f]+\s+/i, ""));
  }

  const dataAddresses = new Set<string>();
  const regex = new RegExp(ROM_ABS_ADDRESS_PATTERN.source, ROM_ABS_ADDRESS_PATTERN.flags);
  let match: RegExpExecArray | null;
  while ((match = regex.exec(operandLines.join("\n"))) !== null) {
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

function emptyEntryPointAnalysis(
  info: Pick<RomInfo, "entryPoint">,
  instructionCount = 500,
): EntryPointAnalysis {
  return {
    entryPoint: info.entryPoint,
    instructionCount,
    disassemblyAvailable: false,
    vdpReferenceCount: 0,
    vdpReferences: [],
    candidateDataAddresses: [],
  };
}

export const ASSET_HUNTER_SYSTEM_PROMPT = `Ты — AssetHunterAgent в системе AI Genesis Reverser.
Твоя задача — найти в ROM Sega Genesis ресурсы заглавного экрана: тайлы, tilemap-слои (plane A/B) и палитры.

Карта памяти Genesis:
- VDP data port 0xC00000, control port 0xC00004
- Tilemap layers (nametable) хранятся в VRAM; 16-bit запись: bits 0-10 tile index, 11 hflip, 12 vflip, 13-14 palette line, 15 priority
- Палитра CRAM: 64 цвета, слово 0000 BBB0 GGG0 RRR0
- Тайлы 4bpp: 8x8, 32 байта, 2 пикселя в байте (старший ниббл — левый пиксель)

Ты можешь дизассемблировать ROM (r2), читать сырые байты, извлекать палитры, рендерить PNG и искать справку по VDP/палитрам/сжатию в базе знаний (search_knowledge).
Ищи ссылки на VDP, вызовы загрузки тайлов/палитр, таблицы сцен, сжатые потоки (Dune LZSS, Kosinski, Nemesis, Enigma).
Форматы: none (сырые данные), dune-lzss / dune-lzss-list (Dune), kosinski (LZSS, общие данные/тайлы), nemesis (сжатые 4bpp тайлы с заголовком числа тайлов), enigma (словарное сжатие 16-битных слов, big-endian).
В финальном ответе верни ТОЛЬКО JSON-объект TitleScreenConfig:
{
  "tiles": { "address": "0x...", "format": "none|dune-lzss|dune-lzss-list|kosinski|nemesis|enigma", "count": 0 },
  "planes": [{ "address": "0x...", "format": "none|dune-lzss|dune-lzss-list|kosinski|nemesis|enigma", "width": 128, "height": 32, "offsetX": 0, "offsetY": 0, "tileBase": 0, "transparentColor0": true }],
  "paletteSegments": [{ "address": "0x...", "paletteCount": 1 }],
  "viewport": { "widthTiles": 40, "heightTiles": 28 }
}
Порядок planes: сначала фон (plane B), затем передний план (plane A).
Если tilemap использует ненулевую базу индексов тайлов (например, Sonic 1: индекс 0x200+),
укажи "tileBase": 512: индекс тайла = (word & 0x7FF) - tileBase. При заданном tileBase
ячейки вне плоскости и word == 0 прозрачны, а индекс ниже tileBase — ошибка конфига.`;

export class AssetHunterAgent {
  name = "AssetHunter";
  systemPrompt = ASSET_HUNTER_SYSTEM_PROMPT;
  tools: Tool[];
  private llm?: LLMProvider;
  private llmUnavailableReason?: string;
  private disassembler = new DisassemblerTool();
  private extractor = new AssetExtractorTool();
  private paletteTool = new PaletteExtractorTool();
  private tileDecoder = new TileDecoderTool();
  private knowledgeTool = new KnowledgeSearchTool();
  private workspace = new WorkspaceTool();

  constructor(options: AssetHunterOptions = {}) {
    this.llm = options.llm;
    this.llmUnavailableReason = options.llmUnavailableReason;
    this.tools = [
      this.disassembler,
      this.extractor,
      this.paletteTool,
      this.tileDecoder,
      this.knowledgeTool,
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

    const workspaceRoot = getWorkspaceRoot();
    const absRomPath = resolveInsideWorkspace(romPath) ?? path.resolve(romPath);
    let scene = context.gameConfig?.graphics?.titleScreen;
    if (scene && context.gameConfig) {
      const config = context.gameConfig;
      const matches =
        configMatchesRom(config, workspaceRoot, absRomPath) && slugifyGameName(config.id) === game;
      if (!matches) {
        messageBus.log(
          this.name,
          "warn",
          `Ignoring gameConfig '${config.id}' in shared context: it does not match ROM '${romPath}' / game '${game}'`,
        );
        scene = undefined;
      }
    }

    let entryAnalysis: EntryPointAnalysis;
    if (scene) {
      // Детерминированный путь по конфигу не зависит от r2: анализ точки входа не запускаем.
      entryAnalysis = emptyEntryPointAnalysis(info);
    } else {
      if (!this.llm) {
        const reason = this.llmUnavailableReason ? ` (${this.llmUnavailableReason})` : "";
        throw new Error(
          `Game '${game}' has no graphics.titleScreen in games-configs and no LLM provider is configured${reason}. ` +
            "Добавьте секцию graphics.titleScreen в workspace/games-configs/<game>.json или настройте OPENAI_API_KEY.",
        );
      }
      entryAnalysis = await this.analyzeEntryPoint(romPath, info);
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

  /** Этап 4.3: извлечение музыкальных треков (конфиг sounds.music или LLM-поиск) через SoundHunterAgent. */
  async huntSounds(romPath: string, options: SoundHuntOptions = {}): Promise<SoundExtractionResult> {
    const hunter = new SoundHunterAgent({ llm: this.llm, llmUnavailableReason: this.llmUnavailableReason });
    return hunter.huntSounds(romPath, options);
  }

  /** Дизассемблирует первые 500 инструкций от entry point и собирает ссылки на VDP/ROM-данные. */
  async analyzeEntryPoint(romPath: string, info: RomInfo, instructionCount = 500): Promise<EntryPointAnalysis> {
    const res = await this.disassembler.execute({
      romPath,
      startAddress: info.entryPoint,
      instructionCount,
    });
    if (!res.success || !res.data) {
      messageBus.log(this.name, "warn", `Disassembler unavailable for entry analysis: ${res.error ?? "unknown error"}`);
      return emptyEntryPointAnalysis(info, instructionCount);
    }

    const disassembly = String((res.data as { disassembly?: unknown }).disassembly ?? "");
    return parseDisassemblyAnalysis(disassembly, info, instructionCount);
  }

  private async discoverTitleScreenWithLLM(
    romPath: string,
    info: RomInfo,
    game: string,
    analysis: EntryPointAnalysis,
  ): Promise<TitleScreenConfig> {
    if (!this.llm) throw new Error("LLM provider is not configured");

    const basePrompt = [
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
    const knowledgeSection = buildKnowledgePromptSection(
      `Genesis VDP palette CRAM tiles 4bpp tilemap plane title screen graphics compression Dune LZSS Kosinski Nemesis Enigma ${game}`,
      { maxChars: 2500 },
    );
    const promptWithKnowledge = knowledgeSection ? `${basePrompt}\n\n${knowledgeSection}` : basePrompt;

    const maxAttempts = 2;
    let prompt = promptWithKnowledge;
    let lastError = "unknown error";
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const agent = new BaseAgent(
        "AssetHunterLLM",
        ASSET_HUNTER_SYSTEM_PROMPT,
        this.tools,
        this.llm,
        12,
        TITLE_SCREEN_STRUCTURED_OUTPUT,
      );
      const response = await agent.run(prompt);
      try {
        const json = extractJsonObject(response);
        return validateSceneConfig(json);
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
        if (attempt < maxAttempts) {
          messageBus.log(
            this.name,
            "warn",
            `LLM scene config is invalid (attempt ${attempt}/${maxAttempts}): ${lastError}. Retrying with feedback.`,
          );
          prompt = `${promptWithKnowledge}\n\nПредыдущий ответ не прошёл валидацию: ${lastError}\nИсправь JSON и верни только корректный TitleScreenConfig.`;
        }
      }
    }
    throw new Error(`LLM failed to return a valid TitleScreenConfig: ${lastError}`);
  }
}
