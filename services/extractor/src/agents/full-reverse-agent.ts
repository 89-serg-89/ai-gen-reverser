import * as fs from "fs";
import * as path from "path";
import { ExtractedAsset } from "@ai-gen-reverser/contracts/types.js";
import { messageBus } from "../core/message-bus.js";
import { sharedContext } from "../core/shared-context.js";
import { LLMProvider } from "../core/llm-provider.js";
import {
  FullReverseGraphicsSection,
  FullReverseManifest,
  FullReverseMusicTrack,
  FullReverseSoundDriver,
  FullReverseSoundSection,
  renderFullReportMarkdown,
} from "@ai-gen-reverser/contracts/full-report.js";
import { RomInspectorAgent } from "./rom-inspector-agent.js";
import { AssetHunterAgent } from "./asset-hunter-agent.js";
import { SoundHunterAgent } from "./sound-hunter-agent.js";
import { TeamLeadAgent } from "./team-lead-agent.js";
import { SoundDriverDetectorTool } from "../tools/sound-driver-detector-tool.js";
import type { DisassemblerLike } from "../tools/logic-converter-tool.js";
import {
  getWorkspaceRoot,
  resolveExtractedOutputPath,
  resolveInsideWorkspace,
} from "@ai-gen-reverser/contracts/node/path-guard.js";

export interface FullReverseOptions {
  llm?: LLMProvider;
  /** Причина, по которой LLM-провайдер недоступен (без секретов). */
  llmUnavailableReason?: string;
  /** Подмена дизассемблера для тестов. */
  disassembler?: DisassemblerLike;
}

export interface FullReverseResult {
  manifest: FullReverseManifest;
  /** Путь к Markdown-отчёту относительно workspace. */
  reportPath: string;
  /** Путь к JSON-манифесту относительно workspace. */
  manifestPath: string;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function toWorkspaceRelative(workspaceRoot: string, filePath: string): string {
  const absolute = path.isAbsolute(filePath) ? filePath : path.resolve(workspaceRoot, filePath);
  return path.relative(workspaceRoot, absolute).split(path.sep).join("/");
}

/**
 * Этап 5.3: единый пайплайн full-reverse.
 * Запускает инспекцию ROM, извлечение графики (AssetHunterAgent), звука (детектор Z80-драйвера +
 * SoundHunterAgent) и логики (TeamLeadAgent/LogicAnalyzerAgent), затем сводит результаты
 * в детерминированные extracted/<game>/manifest.json и extracted/<game>/report.md.
 * Секции выполняются независимо: ошибка одной не прерывает остальные, но отражается в отчёте
 * и делает manifest.ok = false.
 */
export class FullReverseAgent {
  name = "FullReverse";
  private logger = messageBus;
  private llm?: LLMProvider;
  private llmUnavailableReason?: string;
  private disassembler?: DisassemblerLike;

  constructor(options: FullReverseOptions = {}) {
    this.llm = options.llm;
    this.llmUnavailableReason = options.llmUnavailableReason;
    this.disassembler = options.disassembler;
  }

  /** Совместимость с интерфейсом Agent: task = путь к ROM. */
  async run(task: string): Promise<string> {
    const result = await this.reverse(task.trim());
    return JSON.stringify(result);
  }

  async reverse(romPath: string): Promise<FullReverseResult> {
    this.logger.log(this.name, "info", `Starting full reverse pipeline: ${romPath}`);

    await new RomInspectorAgent().inspect(romPath);
    const context = sharedContext.getContext();
    const info = context.romInfo;
    if (!info) throw new Error("ROM info is missing in shared context; run RomInspectorAgent first");
    const game = context.currentGame;
    if (!game) throw new Error("Current game is not resolved; run RomInspectorAgent first");

    const workspaceRoot = getWorkspaceRoot();
    const absRomPath = resolveInsideWorkspace(romPath) ?? path.resolve(romPath);
    const relativeRomPath = toWorkspaceRelative(workspaceRoot, absRomPath);
    const warnings: string[] = [];
    const assets: ExtractedAsset[] = [];

    // 1. Графика (заглавный экран).
    const graphics = await this.runGraphics(romPath, workspaceRoot, assets, warnings);

    // 2. Звук: детекция драйвера + музыкальные треки.
    const sound = await this.runSound(romPath, game, workspaceRoot, context.gameConfig, assets, warnings);

    // 3. Логика: ключевые функции → TypeScript.
    const logic = await this.runLogic(romPath, workspaceRoot, assets, warnings);

    const ok =
      graphics.status === "ok" &&
      sound.status === "ok" &&
      logic.status === "ok";

    const manifest: FullReverseManifest = {
      schemaVersion: 1,
      game,
      romPath: relativeRomPath,
      ok,
      header: info,
      graphics,
      sound,
      logic,
      assets,
      warnings,
    };

    const basePath = `extracted/${game}`;
    const reportPath = `${basePath}/report.md`;
    const manifestPath = `${basePath}/manifest.json`;
    const absReport = await resolveExtractedOutputPath(reportPath);
    const absManifest = await resolveExtractedOutputPath(manifestPath);
    const report = renderFullReportMarkdown(manifest);

    fs.mkdirSync(path.dirname(absReport), { recursive: true });
    fs.mkdirSync(path.dirname(absManifest), { recursive: true });
    fs.writeFileSync(absManifest, `${JSON.stringify(manifest, null, 2)}\n`, "utf-8");
    fs.writeFileSync(absReport, report, "utf-8");
    this.logger.log(this.name, "info", `Full reverse report saved: ${absReport}`);
    this.logger.log(this.name, "info", `Full reverse manifest saved: ${absManifest}`);

    return { manifest, reportPath, manifestPath };
  }

  private async runGraphics(
    romPath: string,
    workspaceRoot: string,
    assets: ExtractedAsset[],
    warnings: string[],
  ): Promise<FullReverseGraphicsSection> {
    this.logger.log(this.name, "info", "Full reverse: extracting graphics");
    try {
      const hunter = new AssetHunterAgent({
        llm: this.llm,
        llmUnavailableReason: this.llmUnavailableReason,
      });
      const result = await hunter.hunt(romPath);
      const titleScreenPath = toWorkspaceRelative(workspaceRoot, result.titleScreenPath);
      const palettePath = toWorkspaceRelative(workspaceRoot, result.palettePath);

      assets.push({
        type: "graphic",
        format: "json",
        path: palettePath,
        metadata: { kind: "palette" },
      });
      assets.push({
        type: "graphic",
        format: "png",
        path: titleScreenPath,
        metadata: { kind: "title_screen" },
      });

      const section: FullReverseGraphicsSection = {
        status: "ok",
        titleScreenPath,
        palettePath,
        planeCount: result.scene.planes.length,
        paletteSegmentCount: result.scene.paletteSegments.length,
      };
      if (result.scene.viewport) section.viewport = { ...result.scene.viewport };
      return section;
    } catch (error) {
      const message = errorMessage(error);
      warnings.push(`Graphics: ${message}`);
      this.logger.log(this.name, "warn", `Full reverse graphics failed: ${message}`);
      return { status: "failed", error: message };
    }
  }

  private async runSound(
    romPath: string,
    game: string,
    workspaceRoot: string,
    gameConfig: ReturnType<typeof sharedContext.getContext>["gameConfig"],
    assets: ExtractedAsset[],
    warnings: string[],
  ): Promise<FullReverseSoundSection> {
    this.logger.log(this.name, "info", "Full reverse: detecting sound driver");
    let driver: FullReverseSoundDriver | undefined;
    let driverError: string | undefined;

    try {
      const outputPath = `extracted/${game}/sounds/driver.json`;
      const driverConfig = gameConfig?.sounds?.z80Driver;
      const args: Record<string, unknown> = {
        romPath,
        outputPath,
        driverHint: gameConfig?.soundDriver,
      };
      if (driverConfig?.address !== undefined) args.address = driverConfig.address;
      if (driverConfig?.size !== undefined) args.size = driverConfig.size;
      if (driverConfig?.compression !== undefined) args.compression = driverConfig.compression;

      const result = await new SoundDriverDetectorTool().execute(args);
      if (!result.success) {
        driverError = result.error ?? "sound driver detection failed";
      } else {
        const data = result.data as {
          driver: string;
          confidence: string;
          hint: string | null;
          hintConflict: boolean;
          mode: string;
          romAddress: string | null;
          size: number | null;
          romSize?: number | null;
          compression?: string | null;
          decompressedSize?: number | null;
          sizeSource?: string | null;
          entryOffset: number | null;
          stackPointer: number | null;
          savedPath: string | null;
        };
        if (data.driver === "unknown") {
          driverError =
            "sound driver not detected. Add sounds.z80Driver { address, size } to workspace/games-configs/<game>.json " +
            "or check Z80 driver image in ROM.";
        } else {
          driver = {
            driver: data.driver,
            confidence: data.confidence,
            hint: data.hint ?? null,
            hintConflict: data.hintConflict ?? false,
            mode: data.mode,
            romAddress: data.romAddress ?? null,
            size: data.size ?? null,
            romSize: data.romSize ?? null,
            compression: data.compression ?? null,
            decompressedSize: data.decompressedSize ?? null,
            sizeSource: data.sizeSource ?? null,
            entryOffset: data.entryOffset ?? null,
            stackPointer: data.stackPointer ?? null,
          };
          if (data.savedPath) driver.savedPath = toWorkspaceRelative(workspaceRoot, data.savedPath);
          assets.push({
            type: "sound",
            format: "json",
            path: driver.savedPath ?? toWorkspaceRelative(workspaceRoot, outputPath),
            metadata: {
              kind: "driver",
              driver: driver.driver,
              confidence: driver.confidence,
            },
          });
        }
      }
    } catch (error) {
      driverError = errorMessage(error);
    }
    if (driverError) {
      warnings.push(`Sound driver: ${driverError}`);
      this.logger.log(this.name, "warn", `Full reverse sound driver failed: ${driverError}`);
    }

    this.logger.log(this.name, "info", "Full reverse: extracting music");
    let musicSource: "config" | "llm" | undefined;
    let tracks: FullReverseMusicTrack[] | undefined;
    let musicError: string | undefined;

    try {
      const hunter = new SoundHunterAgent({
        llm: this.llm,
        llmUnavailableReason: this.llmUnavailableReason,
      });
      const result = await hunter.huntSounds(romPath);
      musicSource = result.source;
      tracks = result.tracks.map((track) => ({
        key: track.key,
        ...(track.title !== undefined ? { title: track.title } : {}),
        bankAddress: track.bankAddress,
        songId: track.songId,
        durationTicks: track.durationTicks,
        midiPath: toWorkspaceRelative(workspaceRoot, track.midiPath),
        midiSize: track.midiSize,
        trackCount: track.trackCount,
        noteCount: track.noteCount,
        tempoEventCount: track.tempoEventCount,
        durationSeconds: track.durationSeconds,
      }));
      for (const track of tracks) {
        assets.push({
          type: "sound",
          format: "midi",
          path: track.midiPath,
          metadata: {
            kind: "music",
            key: track.key,
            bankAddress: track.bankAddress,
            songId: track.songId,
            trackCount: track.trackCount,
            noteCount: track.noteCount,
            durationSeconds: track.durationSeconds,
          },
        });
      }
    } catch (error) {
      musicError = errorMessage(error);
      warnings.push(`Sound music: ${musicError}`);
      this.logger.log(this.name, "warn", `Full reverse music failed: ${musicError}`);
    }

    const failedCount = (driverError ? 1 : 0) + (musicError ? 1 : 0);
    const status = failedCount === 0 ? "ok" : failedCount === 2 ? "failed" : "partial";
    const section: FullReverseSoundSection = { status };
    if (driver) section.driver = driver;
    if (driverError) section.driverError = driverError;
    if (musicSource) section.musicSource = musicSource;
    if (tracks) section.tracks = tracks;
    if (musicError) section.musicError = musicError;
    return section;
  }

  private async runLogic(
    romPath: string,
    workspaceRoot: string,
    assets: ExtractedAsset[],
    warnings: string[],
  ): Promise<FullReverseManifest["logic"]> {
    this.logger.log(this.name, "info", "Full reverse: analyzing logic");
    try {
      const lead = new TeamLeadAgent({
        llm: this.llm,
        llmUnavailableReason: this.llmUnavailableReason,
        disassembler: this.disassembler,
      });
      const result = await lead.analyzeLogic(romPath);
      const functions = result.functions.map((fn) => {
        const filePath = toWorkspaceRelative(workspaceRoot, fn.filePath);
        return {
          key: fn.key,
          name: fn.name,
          address: fn.address,
          endAddress: fn.endAddress,
          instructionCount: fn.instructionCount,
          filePath,
          warnings: [...fn.warnings],
          signatures: [...fn.signatures],
          ...(fn.description !== undefined ? { description: fn.description } : {}),
        };
      });

      for (const fn of functions) {
        assets.push({
          type: "logic",
          format: "typescript",
          path: fn.filePath,
          metadata: {
            kind: "function",
            name: fn.name,
            address: fn.address,
            endAddress: fn.endAddress,
            instructionCount: fn.instructionCount,
            signatures: fn.signatures,
            source: result.source,
          },
        });
      }

      return {
        status: "ok",
        source: result.source,
        functions,
        ...(result.callGraph ? { callGraph: result.callGraph } : {}),
      };
    } catch (error) {
      const message = errorMessage(error);
      warnings.push(`Logic: ${message}`);
      this.logger.log(this.name, "warn", `Full reverse logic failed: ${message}`);
      return { status: "failed", error: message };
    }
  }
}
