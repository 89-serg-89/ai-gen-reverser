import * as fs from "fs";
import * as path from "path";
import { z } from "zod";
import { Tool, MusicTrackConfig, RomInfo, GameConfig } from "../types/index.js";
import { messageBus } from "../core/message-bus.js";
import { sharedContext } from "../core/shared-context.js";
import { LLMProvider } from "../core/llm-provider.js";
import { BaseAgent } from "../core/agent.js";
import { parseAddress } from "../core/gfx.js";
import { DEFAULT_MIDI_DURATION_TICKS, convertGemsSongToMidi } from "../core/midi.js";
import { RomInspectorAgent, configMatchesRom, slugifyGameName } from "./rom-inspector-agent.js";
import { DisassemblerTool } from "../tools/disassembler-tool.js";
import { AssetExtractorTool } from "../tools/asset-extractor-tool.js";
import { SoundDriverDetectorTool } from "../tools/sound-driver-detector-tool.js";
import { MidiConverterTool } from "../tools/midi-converter-tool.js";
import { WorkspaceTool } from "../tools/workspace-tool.js";
import {
  getWorkspaceRoot,
  resolveExistingInsideWorkspace,
  resolveInsideWorkspace,
} from "../tools/path-guard.js";

export interface SoundHuntOptions {
  /** Извлечь только один трек из sounds.music (по ключу). */
  trackKey?: string;
}

export interface SoundHunterOptions {
  llm?: LLMProvider;
  /** Причина, по которой LLM-провайдер недоступен (без секретов). */
  llmUnavailableReason?: string;
}

export interface ExtractedMusicTrack {
  key: string;
  title?: string;
  bankAddress: string;
  songId: number;
  durationTicks: number;
  midiPath: string;
  midiSize: number;
  trackCount: number;
  noteCount: number;
  tempoEventCount: number;
  durationSeconds: number;
}

export interface SoundExtractionResult {
  game: string;
  /** Откуда взята конфигурация треков: детерминированно из game-config или найдена LLM. */
  source: "config" | "llm";
  tracks: ExtractedMusicTrack[];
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
    }, "must be a number or hex string (e.g. 0x0CF970) within 0..0xFFFFFFFF"),
]);

const musicTrackSchema = z.object({
  title: z.string().min(1).max(256).optional(),
  bankAddress: addressSchema,
  songId: z.number().int().min(0),
  durationTicks: z.number().int().min(1).max(1_000_000).optional(),
});

export const musicTracksConfigSchema = z
  .object({
    tracks: z.record(z.string().min(1).max(64), musicTrackSchema),
  })
  .superRefine((value, ctx) => {
    if (Object.keys(value.tracks).length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["tracks"],
        message: "at least one music track is required",
      });
    }
  });

/** Валидирует ответ LLM/конфиг со списком музыкальных треков. */
export function validateMusicTracksConfig(value: unknown): Record<string, MusicTrackConfig> {
  const result = musicTracksConfigSchema.safeParse(value);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid MusicTracksConfig: ${details}`);
  }
  return result.data.tracks as Record<string, MusicTrackConfig>;
}

export function extractMusicJsonObject(text: string): unknown {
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

export function toSnakeCase(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase();
}

export const SOUND_HUNTER_SYSTEM_PROMPT = `Ты — SoundHunterAgent в системе AI Genesis Reverser.
Твоя задача — найти в ROM Sega Genesis музыкальные треки (банк песен и номер песни) и вернуть конфигурацию для MidiConverterTool.

Формат музыкальных банков GEMS-подобных драйверов (Dune):
- Банк начинается с таблицы 16-битных little-endian смещений заголовков песен (относительно начала банка).
- Заголовок песни: u8 trackCount (1..16), затем trackCount × u16 смещений треков (относительно начала банка).
- Трек — поток событий: 0x00..0x5F нота, 0x60..0x7F команды, 0x80..0xBF VLQ gate, 0xC0..0xFF VLQ delay.
- 68k-код передаёт Z80-драйверу 24-битные указатели на банки; команда 0x10 загружает/играет песню (songId).
- Команда 0x68 задаёт темп; треки с 60Hz effect-clock (команда 0x6D) для MIDI не поддерживаются.

Ты можешь дизассемблировать ROM (r2), читать сырые байты, детектировать Z80-драйвер и проверять кандидатов через convert_to_midi.
Обязательно проверь кандидата инструментом convert_to_midi (без outputPath) перед финальным ответом: bankAddress и songId должны успешно парситься.

В финальном ответе верни ТОЛЬКО JSON-объект:
{
  "tracks": {
    "mainTheme": {
      "title": "Game Main Theme",
      "bankAddress": "0x0CF970",
      "songId": 0,
      "durationTicks": 3072
    }
  }
}
Ключи треков — camelCase (mainTheme, missionTheme и т.п.); durationTicks необязателен (по умолчанию ${DEFAULT_MIDI_DURATION_TICKS}).`;

export class SoundHunterAgent {
  name = "SoundHunter";
  systemPrompt = SOUND_HUNTER_SYSTEM_PROMPT;
  tools: Tool[];
  private llm?: LLMProvider;
  private llmUnavailableReason?: string;
  private disassembler = new DisassemblerTool();
  private extractor = new AssetExtractorTool();
  private driverDetector = new SoundDriverDetectorTool();
  private midiTool = new MidiConverterTool();
  private workspace = new WorkspaceTool();

  constructor(options: SoundHunterOptions = {}) {
    this.llm = options.llm;
    this.llmUnavailableReason = options.llmUnavailableReason;
    this.tools = [
      this.disassembler,
      this.extractor,
      this.driverDetector,
      this.midiTool,
      this.workspace,
    ];
  }

  /** Совместимость с интерфейсом Agent: task = путь к ROM. */
  async run(task: string): Promise<string> {
    const result = await this.huntSounds(task.trim());
    return JSON.stringify(result);
  }

  async huntSounds(romPath: string, options: SoundHuntOptions = {}): Promise<SoundExtractionResult> {
    messageBus.log(this.name, "info", `Hunting music tracks: ${romPath}`);

    const existing = sharedContext.getContext();
    const sameRom =
      existing.romPath.length > 0 &&
      path.resolve(existing.romPath) === path.resolve(romPath) &&
      existing.romInfo;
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
    let gameConfig: GameConfig | undefined = context.gameConfig;
    let configuredTracks = gameConfig?.sounds?.music;
    if (gameConfig) {
      const matches =
        configMatchesRom(gameConfig, workspaceRoot, absRomPath) && slugifyGameName(gameConfig.id) === game;
      if (!matches) {
        messageBus.log(
          this.name,
          "warn",
          `Ignoring gameConfig '${gameConfig.id}' in shared context: it does not match ROM '${romPath}' / game '${game}'`,
        );
        gameConfig = undefined;
        configuredTracks = undefined;
      }
    }

    const trackKey = options.trackKey?.trim() || undefined;
    let entries: Record<string, MusicTrackConfig>;
    let source: "config" | "llm";

    if (configuredTracks && Object.keys(configuredTracks).length > 0) {
      if (trackKey && !(trackKey in configuredTracks)) {
        throw new Error(
          `Sound track '${trackKey}' is not defined. Add sounds.music.${trackKey} { bankAddress, songId, durationTicks? } to workspace/games-configs/<game>.json (game '${game}').`,
        );
      }
      entries = trackKey ? { [trackKey]: configuredTracks[trackKey] } : { ...configuredTracks };
      source = "config";
    } else {
      if (!this.llm) {
        const reason = this.llmUnavailableReason ? ` (${this.llmUnavailableReason})` : "";
        throw new Error(
          `Game '${game}' has no sounds.music in games-configs and no LLM provider is configured${reason}. ` +
            "Добавьте секцию sounds.music в workspace/games-configs/<game>.json или настройте OPENAI_API_KEY.",
        );
      }
      entries = await this.discoverMusicWithLLM(romPath, info, game, gameConfig, trackKey);
      source = "llm";
    }

    const tracks = await this.convertTracks(romPath, game, entries);
    const result: SoundExtractionResult = { game, source, tracks };
    messageBus.log(
      this.name,
      "info",
      `Music extracted (${source}): ${tracks.length} track(s): ${tracks.map((track) => track.midiPath).join(", ")}`,
    );
    return result;
  }

  private async convertTracks(
    romPath: string,
    game: string,
    entries: Record<string, MusicTrackConfig>,
  ): Promise<ExtractedMusicTrack[]> {
    const workspaceRoot = getWorkspaceRoot();
    const results: ExtractedMusicTrack[] = [];
    const usedFiles = new Map<string, string>();

    for (const [key, track] of Object.entries(entries)) {
      const fileKey = toSnakeCase(key) || "track";
      const previousKey = usedFiles.get(fileKey);
      if (previousKey) {
        throw new Error(`Sound tracks '${previousKey}' and '${key}' map to the same MIDI file '${fileKey}.mid'`);
      }
      usedFiles.set(fileKey, key);

      const outputPath = `extracted/${game}/sounds/${fileKey}.mid`;
      const durationTicks = track.durationTicks ?? DEFAULT_MIDI_DURATION_TICKS;
      const toolResult = await this.midiTool.execute({
        romPath,
        bankAddress: track.bankAddress,
        songId: track.songId,
        durationTicks,
        title: track.title,
        outputPath,
      });
      if (!toolResult.success) {
        throw new Error(`Failed to convert sound track '${key}': ${toolResult.error ?? "unknown error"}`);
      }
      const data = toolResult.data as {
        savedPath?: string | null;
        midiSize: number;
        bankAddress: string;
        songId: number;
        trackCount: number;
        noteCount: number;
        tempoEventCount: number;
        durationTicks: number;
        durationSeconds: number;
      };
      const savedAbs = data.savedPath ?? path.join(workspaceRoot, outputPath);
      const midiPath = path.relative(workspaceRoot, savedAbs).split(path.sep).join("/");

      results.push({
        key,
        title: track.title,
        bankAddress: data.bankAddress,
        songId: data.songId,
        durationTicks: data.durationTicks,
        midiPath,
        midiSize: data.midiSize,
        trackCount: data.trackCount,
        noteCount: data.noteCount,
        tempoEventCount: data.tempoEventCount,
        durationSeconds: data.durationSeconds,
      });

      sharedContext.addExtractedAsset({
        type: "sound",
        format: "midi",
        path: midiPath,
        metadata: {
          kind: "music",
          key,
          bankAddress: data.bankAddress,
          songId: data.songId,
          trackCount: data.trackCount,
          noteCount: data.noteCount,
          durationSeconds: data.durationSeconds,
        },
      });
    }

    return results;
  }

  private async discoverMusicWithLLM(
    romPath: string,
    info: RomInfo,
    game: string,
    gameConfig: GameConfig | undefined,
    trackKey: string | undefined,
  ): Promise<Record<string, MusicTrackConfig>> {
    if (!this.llm) throw new Error("LLM provider is not configured");

    const absRomPath = await resolveExistingInsideWorkspace(romPath, "ROM path");
    const rom = fs.readFileSync(absRomPath);

    const driverConfig = gameConfig?.sounds?.z80Driver;
    const knownAddresses = gameConfig?.knownAddresses
      ? Object.entries(gameConfig.knownAddresses)
          .filter(([name]) => /sound|music|bank/i.test(name))
          .map(([name, address]) => `${name}=${address}`)
      : [];

    const basePrompt = [
      `ROM path (inside workspace): ${romPath}`,
      `Game: ${game}`,
      `ROM: ${info.name}, size=${info.fileSize} bytes, entry point=0x${info.entryPoint.toString(16)}`,
      `Sound driver: ${gameConfig?.soundDriver ?? "unknown"}`,
      `Configured Z80 driver: ${
        driverConfig
          ? `${String(driverConfig.address)}${driverConfig.size ? ` (${driverConfig.size} bytes)` : ""}`
          : "not configured"
      }`,
      `Sound-related known addresses: ${knownAddresses.join(", ") || "none"}`,
      ...(trackKey ? [`Requested track key: ${trackKey}`] : []),
      "",
      "Найди музыкальный банк и номер песни (songId), проверь кандидата через convert_to_midi без outputPath.",
      trackKey
        ? `Верни JSON MusicTracksConfig с ключом "${trackKey}" в tracks.`
        : "Верни JSON MusicTracksConfig (минимум один трек, основной — mainTheme) без пояснений.",
    ].join("\n");

    const maxAttempts = 2;
    let prompt = basePrompt;
    let lastError = "unknown error";
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const agent = new BaseAgent("SoundHunterLLM", SOUND_HUNTER_SYSTEM_PROMPT, this.tools, this.llm, 16);
      const response = await agent.run(prompt);
      try {
        const json = extractMusicJsonObject(response);
        let tracks = validateMusicTracksConfig(json);
        if (trackKey) {
          if (!(trackKey in tracks)) {
            throw new Error(`LLM response does not define requested track '${trackKey}'`);
          }
          tracks = { [trackKey]: tracks[trackKey] };
        }
        for (const [key, track] of Object.entries(tracks)) {
          try {
            convertGemsSongToMidi(rom, {
              bankAddress: parseAddress(track.bankAddress, `tracks.${key}.bankAddress`),
              songId: track.songId,
              durationTicks: track.durationTicks ?? DEFAULT_MIDI_DURATION_TICKS,
              title: track.title,
            });
          } catch (error) {
            throw new Error(
              `track '${key}' failed validation: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
        return tracks;
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
        if (attempt < maxAttempts) {
          messageBus.log(
            this.name,
            "warn",
            `LLM music config is invalid (attempt ${attempt}/${maxAttempts}): ${lastError}. Retrying with feedback.`,
          );
          prompt = `${basePrompt}\n\nПредыдущий ответ не прошёл валидацию: ${lastError}\nИсправь JSON и верни только корректный MusicTracksConfig.`;
        }
      }
    }
    throw new Error(`LLM failed to return a valid MusicTracksConfig: ${lastError}`);
  }
}
