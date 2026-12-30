#!/usr/bin/env node
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { execFile } from "child_process";
import { fileURLToPath, pathToFileURL } from "url";
import { config } from "dotenv";
import { messageBus } from "@ai-gen-reverser/extractor/core/message-bus.js";
import { sharedContext } from "@ai-gen-reverser/extractor/core/shared-context.js";
import { RomInspectorAgent } from "@ai-gen-reverser/extractor/agents/rom-inspector-agent.js";
import { AssetHunterAgent } from "@ai-gen-reverser/extractor/agents/asset-hunter-agent.js";
import { PaletteExtractorTool } from "@ai-gen-reverser/extractor/tools/palette-extractor-tool.js";
import { SpriteExtractorTool } from "@ai-gen-reverser/extractor/tools/sprite-extractor-tool.js";
import { LevelExtractorTool } from "@ai-gen-reverser/extractor/tools/level-extractor-tool.js";
import { SoundDriverDetectorTool } from "@ai-gen-reverser/extractor/tools/sound-driver-detector-tool.js";
import { MidiConverterTool } from "@ai-gen-reverser/extractor/tools/midi-converter-tool.js";
import { SoundHunterAgent } from "@ai-gen-reverser/extractor/agents/sound-hunter-agent.js";
import { LogicConverterTool } from "@ai-gen-reverser/extractor/tools/logic-converter-tool.js";
import { EmulatorStateTool } from "@ai-gen-reverser/extractor/tools/emulator-state-tool.js";
import { TeamLeadAgent } from "@ai-gen-reverser/extractor/agents/team-lead-agent.js";
import { FullReverseAgent, type FullReverseResult } from "@ai-gen-reverser/extractor/agents/full-reverse-agent.js";
import { createOptionalLLM } from "@ai-gen-reverser/extractor/core/llm-provider.js";
import { formatKnowledgeMatches, searchKnowledge } from "@ai-gen-reverser/extractor/core/knowledge.js";
import { getWorkspaceRoot, isInside, resolveExistingInsideWorkspace, resolveExtractedOutputPath } from "@ai-gen-reverser/contracts/node/path-guard.js";
import { parseBasePack } from "@ai-gen-reverser/contracts/base-pack.js";
import { parseExactCoreArtifactJson } from "@ai-gen-reverser/contracts/exact-core.js";
import { parseRemakePackJson } from "@ai-gen-reverser/contracts/remake-pack.js";
import { parseProjectJson } from "@ai-gen-reverser/contracts/project.js";
import { rebaseProjectToBaseDetailed } from "@ai-gen-reverser/studio/project-session.js";
import { toSnakeCase } from "@ai-gen-reverser/extractor/core/text.js";
import { parseAddress } from "@ai-gen-reverser/extractor/core/gfx.js";
import { buildSoundBankFromConfig, renderSoundBankSongToWav } from "@ai-gen-reverser/extractor/core/audio-extract.js";
import { DEFAULT_SYNTH_SAMPLE_RATE, encodeWavPcm16 } from "@ai-gen-reverser/runtime/core/audio-synth.js";
import { defaultFunctionName, logicFunctionFileName, MAX_LOGIC_INSTRUCTION_COUNT } from "@ai-gen-reverser/extractor/core/m68k.js";
import { startWebServer } from "@ai-gen-reverser/studio/server.js";
import type { StudioAssistantModel } from "@ai-gen-reverser/studio/studio-assistant.js";
import { callGraphSummary } from "@ai-gen-reverser/extractor/core/call-graph.js";
import { exportRemakePack, type RemakeExportResult } from "@ai-gen-reverser/builder/remake-export.js";
import { buildRemakeWeb } from "@ai-gen-reverser/builder/remake-build.js";
import { exportProject } from "@ai-gen-reverser/builder/project-export.js";
import type { StudioPublishService } from "@ai-gen-reverser/studio/studio-publish.js";
import { GameplayAnalyzerAgent } from "@ai-gen-reverser/extractor/agents/gameplay-analyzer-agent.js";
import { DataTableTool } from "@ai-gen-reverser/extractor/tools/data-table-tool.js";
import { validateLogicDataConfig } from "@ai-gen-reverser/contracts/gameplay.js";
import {
  ORACLE_DEFAULT_FRAMES,
  getOracleInstallationStatus,
  isOracleAvailable,
  runOracle,
} from "@ai-gen-reverser/extractor/oracle/headless-oracle.js";
import {
  DEFAULT_DIFFERENTIAL_FRAMES,
  resolveOracleCacheDir,
  runDifferentialBench,
  type DifferentialBenchReport,
} from "@ai-gen-reverser/extractor/oracle/differential-bench.js";
import {
  DEFAULT_EQUIVALENCE_FRAMES,
  MAX_EQUIVALENCE_FRAMES,
  MAX_EQUIVALENCE_FUZZ_SCENARIOS,
  MAX_EQUIVALENCE_MAX_STEPS,
  runEquivalenceBench,
  type EquivalenceScriptInput,
} from "@ai-gen-reverser/extractor/oracle/differential-equivalence.js";
import {
  buildSyntheticCorpusEntries,
  corpusEntryFromManifest,
  parseCorpusManifest,
  runCorpus,
  type CorpusEntry,
} from "@ai-gen-reverser/extractor/oracle/corpus.js";
import {
  runBrowserCorpus,
  stringifyBrowserCorpusReport,
} from "@ai-gen-reverser/extractor/oracle/browser-corpus.js";
import {
  DEFAULT_VDP_GOLDEN_FRAMES,
  MAX_VDP_GOLDEN_FRAMES,
  runVdpGoldenComparison,
  type VdpGoldenReport,
} from "@ai-gen-reverser/extractor/oracle/vdp-golden.js";
import { analyzeRomCodeMap } from "@ai-gen-reverser/extractor/core/code-map.js";
import { analyzeRomDataMap } from "@ai-gen-reverser/extractor/core/data-map.js";
import { analyzeRomMutabilityMarkup } from "@ai-gen-reverser/extractor/core/mutability-markup.js";
import { liftM68kProgram } from "@ai-gen-reverser/extractor/core/ir-lift.js";
import { migrateSubsystems } from "@ai-gen-reverser/extractor/core/subsystem-migration.js";
import { generateRules, isGeneratedGameplayAsset } from "@ai-gen-reverser/extractor/core/generated-rules.js";
import { extractScreenFlow } from "@ai-gen-reverser/extractor/core/screen-flow.js";
import { extractTexts } from "@ai-gen-reverser/extractor/core/texts.js";
import { extractRemakeGraphics } from "@ai-gen-reverser/extractor/core/remake-graphics.js";
import { extractRemakeAudio } from "@ai-gen-reverser/extractor/core/remake-audio.js";
import { extractGameModel } from "@ai-gen-reverser/extractor/core/game-model-extract.js";
import { parseM68kLinkedProgramJson, type M68kLinkedProgram } from "@ai-gen-reverser/extractor/core/m68k-linked-program.js";
import { parseLiftedProgram, type LiftedProgram } from "@ai-gen-reverser/contracts/lifted-program.js";
import { stringifySubsystemMigration } from "@ai-gen-reverser/contracts/subsystem-migration.js";
import { computeSemanticCoverage } from "@ai-gen-reverser/extractor/core/semantic-coverage.js";
import {
  parseSemanticCoverageJson,
  stringifySemanticCoverage,
} from "@ai-gen-reverser/contracts/semantic-coverage.js";
import {
  PROCESS_QUEUE_MAX_JOBS,
  PROCESS_QUEUE_PIPELINE_VERSION,
  createEmptyProcessQueueCache,
  parseProcessQueueCacheJson,
  parseProcessQueueReportJson,
  stringifyProcessQueueCache,
  stringifyProcessQueueReport,
  type ProcessQueueCache,
  type ProcessQueueCacheRecord,
  type ProcessQueueMode,
  type ProcessQueueReport,
} from "@ai-gen-reverser/contracts/process-queue.js";
import {
  parseQualityPassportReportJson,
  stringifyQualityPassportReport,
  type QualityPassportReport,
} from "@ai-gen-reverser/contracts/quality-passport.js";
import {
  discoverProcessQueueInputs,
  runProcessQueue,
  type ProcessQueueInputEntry,
} from "@ai-gen-reverser/extractor/core/process-queue.js";
import {
  runQualityPassport,
  type QualityPassportRunEntry,
} from "@ai-gen-reverser/extractor/core/quality-passport.js";
import { redactQualityPaths } from "@ai-gen-reverser/extractor/core/quality-passport-sanitize.js";
import {
  GAME_USAGE_SOURCES,
  createDefaultGameBudgetsConfig,
  createEmptyGameUsage,
  formatMicrosUsd,
  parseGameBudgetsConfigJson,
  parseGameUsageJson,
  stringifyGameBudgetsReport,
  stringifyGameUsage,
  usdToMicros,
  type GameBudgetsConfig,
  type GameUsage,
  type GameUsageRecord,
  type GameUsageSource,
} from "@ai-gen-reverser/contracts/game-budgets.js";
import { addGameUsageRecord, runGameBudgets } from "@ai-gen-reverser/extractor/core/game-budgets.js";
import { runContractMigrations } from "@ai-gen-reverser/extractor/core/contract-migrations.js";
import { stringifyContractMigrationsReport } from "@ai-gen-reverser/contracts/contract-migrations.js";
import { runLegalContour } from "@ai-gen-reverser/extractor/core/legal-contour.js";
import { stringifyLegalContourReport } from "@ai-gen-reverser/contracts/legal-contour.js";
import {
  loadGameConfigEntries,
  resolveGameIdentityForRom,
} from "@ai-gen-reverser/extractor/core/game-identity.js";
import { analyzeRomSoundMap } from "@ai-gen-reverser/extractor/core/sound-map.js";
import { analyzeRomAutoConfig } from "@ai-gen-reverser/extractor/core/auto-config.js";
import {
  runCorpusMetrics,
  stringifyCorpusMetricsReport,
  type CorpusMetricsEntry,
  type CorpusMetricsKind,
} from "@ai-gen-reverser/extractor/core/corpus-metrics.js";
import { analyzeVdpTraceAssets, extractVdpAssetsFromRom } from "@ai-gen-reverser/extractor/core/vdp-assets.js";
import { slugifyGameName } from "@ai-gen-reverser/extractor/agents/rom-inspector-agent.js";
import { PNG } from "pngjs";
import { runM68kEmulator } from "@ai-gen-reverser/extractor/core/m68k-emulator.js";
import {
  compileNativeCore,
  type NativeCoreCompileResult,
  type NativeCoreFunctionRequest,
} from "@ai-gen-reverser/extractor/core/m68k-native-core.js";
import {
  compileLinkedCore,
  parseLinkedCoreManifestJson,
  type LinkedCoreCompileResult,
} from "@ai-gen-reverser/extractor/core/m68k-linked-core.js";
import { buildExactCoreArtifact } from "@ai-gen-reverser/extractor/core/exact-core.js";
import { loadM68kWasmModule } from "@ai-gen-reverser/extractor/core/m68k-wasm-backend.js";
import { createM68kHleCoreFromWasm, runM68kHle } from "@ai-gen-reverser/extractor/core/m68k-hle-runtime.js";
import { type M68kLinkProgramOptions } from "@ai-gen-reverser/extractor/core/m68k-linked-program.js";
import { MAX_IR_INSTRUCTION_COUNT } from "@ai-gen-reverser/extractor/core/m68k-ir.js";
import { parseHardwareTraceJson, stringifyHardwareTrace } from "@ai-gen-reverser/extractor/core/hardware-trace.js";
import * as crypto from "crypto";
import type { VdpRegion } from "@ai-gen-reverser/extractor/core/vdp.js";
import { renderAdvancedHelp, renderBasicHelp } from "./cli-commands.js";

config();

const command = process.argv[2];
const romPath = process.argv[3];

const KNOWN_COMMANDS = new Set([
  "inspect",
  "extract-graphics",
  "extract-sprites",
  "extract-levels",
  "extract-sounds",
  "extract-midi",
  "extract-music",
  "extract-audio",
  "analyze-logic",
  "analyze-gameplay",
  "extract-data-table",
  "full-reverse",
  "extract-all",
  "process-all",
  "quality-passport",
  "game-budgets",
  "migrate-contracts",
  "legal-contour",
  "extract-palette",
  "analyze-function",
  "search-knowledge",
  "oracle",
  "emulate",
  "hardware-trace",
  "diff-bench",
  "equivalence",
  "corpus",
  "code-map",
  "data-map",
  "mutability-markup",
  "lift-ir",
  "migrate-subsystems",
  "generate-rules",
  "semantic-coverage",
  "sound-map",
  "autoconfig",
  "corpus-metrics",
  "recompile",
  "extract-vdp-assets",
  "render-vdp",
  "vdp-golden",
  "render-audio",
  "web",
  "remake",
  "export-remake-pack",
  "export-project",
  "rebase-project",
  "build-remake",
  "play",
]);

function printUsage(advanced = false): void {
  console.log(advanced ? renderAdvancedHelp() : renderBasicHelp());
}

function optionalLLM(): { llm?: ReturnType<typeof createOptionalLLM>["provider"]; reason?: string } {
  const result = createOptionalLLM();
  if (result.reason) {
    messageBus.log("Main", "info", `LLM unavailable: ${result.reason}`);
  }
  return { llm: result.provider, reason: result.reason };
}

/** Этап 13.6: адаптер LLM-провайдера Extractor для ИИ-ассистента Studio (LLM остаётся только в Extractor). */
function createStudioAssistantModel(): StudioAssistantModel | undefined {
  const provider = optionalLLM().llm;
  if (!provider) return undefined;
  return {
    async complete(input) {
      const response = await provider.chat(
        [
          { role: "system", content: input.system },
          {
            role: "user",
            content: JSON.stringify({ prompt: input.prompt, context: input.context }),
          },
        ],
        undefined,
        {
          responseFormat: {
            name: input.responseSchema.name,
            schema: input.responseSchema.schema,
            ...(input.responseSchema.strict !== undefined
              ? { strict: input.responseSchema.strict }
              : {}),
          },
        },
      );
      return response.content;
    },
  };
}

/** Этап 13.7: адаптер Builder для публикации/экспорта проекта Studio (Studio не импортирует Builder). */
function createStudioPublishService(): StudioPublishService {
  // Публикация и экспорт пишут в один каталог remake/: операции сериализуются,
  // чтобы параллельные запросы не перезаписывали файлы друг друга.
  let queue: Promise<unknown> = Promise.resolve();
  const serialize = <T>(task: () => Promise<T>): Promise<T> => {
    const run = queue.then(task, task);
    queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
  const assertExtractedRoot = (request: Parameters<StudioPublishService["build"]>[0]): void => {
    const expected = path.resolve(request.workspaceRoot, "extracted");
    if (path.resolve(request.extractedRoot) !== expected) {
      throw new Error(
        `Studio extractedRoot does not match workspaceRoot/extracted (${expected})`,
      );
    }
  };
  return {
    build(request) {
      return serialize(async () => {
        assertExtractedRoot(request);
        const result = await buildRemakeWeb({
          game: request.game,
          workspaceRoot: request.workspaceRoot,
          publication: request.mode ?? "remake-project",
        });
        const relative = (abs: string): string =>
          path.relative(request.workspaceRoot, abs).split(path.sep).join("/");
        return {
          game: result.game,
          packPath: result.packPath,
          basePath: result.basePath,
          ...(result.projectPath !== undefined ? { projectPath: result.projectPath } : {}),
          outputDir: result.outputDir,
          indexPath: relative(result.absoluteIndexPath),
          runtimePath: relative(result.absoluteRuntimePath),
          manifestPath: relative(result.absoluteManifestPath),
          manifest: result.manifest as unknown as Record<string, unknown>,
          legal: result.manifest.legal,
          warnings: result.warnings,
        };
      });
    },
    exportProject(request) {
      return serialize(async () => {
        assertExtractedRoot(request);
        const result = await exportProject({
          game: request.game,
          workspaceRoot: request.workspaceRoot,
        });
        const gameDirAbs = path.join(request.workspaceRoot, "extracted", request.game);
        const relativePath = isInside(gameDirAbs, result.absoluteExportPath)
          ? path.relative(gameDirAbs, result.absoluteExportPath).split(path.sep).join("/")
          : undefined;
        return {
          game: result.game,
          exportPath: result.exportPath,
          ...(relativePath !== undefined ? { relativePath } : {}),
          bytes: result.bytes,
          sha256: result.sha256,
          layers: result.layers,
          changes: result.changes,
          projectContentHash: result.project.contentHash,
          warnings: result.warnings,
        };
      });
    },
  };
}

/** Канонизирует существующих предков пути (Windows short names 8.3, symlink/junction). */
function canonicalizePathSync(target: string): string {
  const tail: string[] = [];
  let current = target;
  while (true) {
    try {
      return path.join(fs.realpathSync.native(current), ...tail.reverse());
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return target;
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

function formatWorkspacePath(absOrRelative: string): string {
  const workspaceRoot = canonicalizePathSync(getWorkspaceRoot());
  const absolute = path.isAbsolute(absOrRelative) ? absOrRelative : path.resolve(getWorkspaceRoot(), absOrRelative);
  const canonical = canonicalizePathSync(absolute);
  return path.relative(workspaceRoot, canonical).split(path.sep).join("/");
}

async function writeNativeCoreAot(
  rom: Uint8Array,
  requests: NativeCoreFunctionRequest[],
  rawOutputDir: string,
  context: string,
): Promise<{ result: NativeCoreCompileResult; absDir: string }> {
  const absDir = await resolveExtractedOutputPath(rawOutputDir);
  const result = compileNativeCore(rom, requests);
  fs.mkdirSync(absDir, { recursive: true });
  const realDir = await fs.promises.realpath(absDir);
  for (const file of result.files) {
    const target = path.join(realDir, ...file.path.split("/"));
    const rel = path.relative(realDir, target);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(`Native core artifact escapes output directory: ${file.path}`);
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, typeof file.content === "string" ? file.content : Buffer.from(file.content));
  }
  const manifestPath = path.join(realDir, "native-core.json");
  fs.writeFileSync(manifestPath, result.manifestJson, "utf8");
  console.log(
    `Native core (${context}): ${result.manifest.functions.length} function(s), ${result.manifest.functions.reduce((sum, fn) => sum + fn.typescriptBytes + fn.wasmBytes, 0)} artifact byte(s)`,
  );
  for (const fn of result.manifest.functions) {
    console.log(
      `  ${fn.name ?? fn.id}: 0x${fn.entryAddress.toString(16).padStart(6, "0")}, ${fn.instructionCount} instruction(s), ts ${fn.typescriptBytes} B, wasm ${fn.wasmBytes} B`,
    );
  }
  console.log(`Native core manifest: workspace/${formatWorkspacePath(manifestPath)}`);
  for (const warning of result.manifest.warnings) console.log(`Warning: ${warning}`);
  return { result, absDir };
}

/** Этап 14.1: запись отчёта lifted-program и сгенерированных TS-файлов в workspace/extracted/. */
async function writeLiftedProgramArtifact(
  report: LiftedProgram,
  rawOutputPath: string,
): Promise<{ reportAbs: string; filePaths: string[] }> {
  const reportAbs = await resolveExtractedOutputPath(rawOutputPath);
  if (!/\.json$/i.test(reportAbs)) throw new Error("lifted-program output path must end with .json");
  const outDir = path.dirname(reportAbs);
  fs.mkdirSync(outDir, { recursive: true });
  const resolvedRoot = fs.realpathSync.native(outDir);
  const filePaths: string[] = [];
  for (const file of report.files) {
    const target = path.resolve(resolvedRoot, file.path);
    if (target !== resolvedRoot && !target.startsWith(`${resolvedRoot}${path.sep}`)) {
      throw new Error(`Lifted TS file path escapes output directory: ${file.path}`);
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, file.content, "utf8");
    filePaths.push(target);
  }
  fs.writeFileSync(reportAbs, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  return { reportAbs, filePaths };
}

async function writeLinkedCoreAot(
  rom: Uint8Array,
  options: M68kLinkProgramOptions,
  rawOutputDir: string,
  context: string,
): Promise<LinkedCoreCompileResult> {
  const absDir = await resolveExtractedOutputPath(rawOutputDir);
  const result = compileLinkedCore(rom, options);
  fs.mkdirSync(absDir, { recursive: true });
  const realDir = await fs.promises.realpath(absDir);
  for (const file of result.files) {
    const target = path.join(realDir, ...file.path.split("/"));
    const rel = path.relative(realDir, target);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(`Linked core artifact escapes output directory: ${file.path}`);
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, typeof file.content === "string" ? file.content : Buffer.from(file.content));
  }
  const manifestPath = path.join(realDir, "linked-core.json");
  fs.writeFileSync(manifestPath, result.manifestJson, "utf8");
  // Этап 11.5: компактный артефакт точного ядра с картой функций (берётся в Base Pack).
  const exactCore = buildExactCoreArtifact(result, { rom });
  const exactCorePath = path.join(realDir, "exact-core.json");
  fs.writeFileSync(exactCorePath, exactCore.manifestJson, "utf8");
  if (exactCore.romImage) {
    const romImagePath = path.join(realDir, ...exactCore.romImage.file.split("/"));
    const relRom = path.relative(realDir, romImagePath);
    if (relRom.startsWith("..") || path.isAbsolute(relRom)) {
      throw new Error(`Exact core ROM image escapes output directory: ${exactCore.romImage.file}`);
    }
    fs.writeFileSync(romImagePath, Buffer.from(exactCore.romImage.content));
  }
  const counts = result.manifest.counts;
  console.log(
    `Linked core (${context}): ${counts.functions} function(s), ${counts.instructions} instruction(s), ${counts.jumpTables} jump table(s), ${counts.indirectSites} indirect site(s), ${counts.dataSegments} data segment(s), ${counts.ramFunctions} RAM function(s)`,
  );
  console.log(
    `  artifacts: ts ${result.manifest.files.typescript.bytes} B, wasm ${result.manifest.files.wasm.bytes} B`,
  );
  console.log(`Linked core manifest: workspace/${formatWorkspacePath(manifestPath)}`);
  for (const warning of result.manifest.warnings) console.log(`Warning: ${warning}`);
  return result;
}

function printSpriteExtraction(data: {
  sprites: Array<{
    name: string;
    pngPath: string;
    metadataPath: string;
    width: number;
    height: number;
    frameCount: number;
    animations: string[];
  }>;
}): void {
  for (const sprite of data.sprites) {
    console.log(`Sprite atlas saved: workspace/${formatWorkspacePath(sprite.pngPath)}`);
    console.log(`Sprite metadata: workspace/${formatWorkspacePath(sprite.metadataPath)}`);
    console.log(
      `Sprite '${sprite.name}': ${sprite.width}x${sprite.height}, ${sprite.frameCount} frame(s), animations: ${sprite.animations.join(", ")}`,
    );
  }
}

function printLevelExtraction(data: {
  levels: Array<{
    name: string;
    jsonPath: string;
    pngPath: string;
    width: number;
    height: number;
    layerCount: number;
    tileCount: number;
    hasCollision: boolean;
    paletteCycles: number;
  }>;
}): void {
  for (const level of data.levels) {
    console.log(`Level saved: workspace/${formatWorkspacePath(level.jsonPath)}`);
    console.log(`Level preview: workspace/${formatWorkspacePath(level.pngPath)}`);
    console.log(
      `Level '${level.name}': ${level.width}x${level.height}px, ${level.layerCount} layer(s), ${level.tileCount} tile(s), collision: ${
        level.hasCollision ? "yes" : "no"
      }, palette cycles: ${level.paletteCycles}`,
    );
  }
}

function printRemakeExport(result: RemakeExportResult): void {
  const pack = result.pack;
  console.log(`Remake pack: workspace/${formatWorkspacePath(result.absolutePackPath)}`);
  console.log(`Base pack: workspace/${formatWorkspacePath(result.absoluteBasePath)}`);
  if (result.absoluteProjectPath !== undefined) {
    console.log(
      `Project: workspace/${formatWorkspacePath(result.absoluteProjectPath)} (${result.project.layers.length} layer(s), applied ${result.assembly.appliedChanges} change(s))`,
    );
  }
  console.log(`Game: ${result.game}`);
  console.log(
    `Scenes: ${pack.scenes.length}${
      pack.scenes.length > 0 ? ` (${pack.scenes.map((scene) => `${scene.id}:${scene.kind}`).join(", ")})` : ""
    }`,
  );
  console.log(
    `Palettes: ${pack.palettes.length}, sprites: ${pack.sprites.length}, levels: ${pack.levels.length}, audio tracks: ${pack.audio.tracks.length}, logic functions: ${pack.logic.functions.length}`,
  );
  console.log(`Assets: ${pack.assets.length}`);
  for (const warning of result.warnings) console.log(`Warning: ${warning}`);
}

function printFullReverseOutput(result: FullReverseResult): void {
  const manifest = result.manifest;

  if (manifest.graphics.status === "ok") {
    if (manifest.graphics.titleScreenPath) {
      console.log(`Title screen: workspace/${formatWorkspacePath(manifest.graphics.titleScreenPath)}`);
    }
    if (manifest.graphics.palettePath) {
      console.log(`Palette: workspace/${formatWorkspacePath(manifest.graphics.palettePath)}`);
    }
  } else if (manifest.graphics.error) {
    console.error(`Graphics failed: ${manifest.graphics.error}`);
  }

  if (manifest.sound.driver) {
    const conflictNote = manifest.sound.driver.hintConflict
      ? `, config hint '${manifest.sound.driver.hint}' conflicts with ROM`
      : "";
    console.log(
      `Sound driver: ${manifest.sound.driver.driver} (${manifest.sound.driver.confidence} confidence${conflictNote})`,
    );
    if (manifest.sound.driver.savedPath) {
      console.log(`Driver report: workspace/${formatWorkspacePath(manifest.sound.driver.savedPath)}`);
    }
  } else if (manifest.sound.driverError) {
    console.error(`Sound driver failed: ${manifest.sound.driverError}`);
  }

  if (manifest.sound.tracks && manifest.sound.tracks.length > 0) {
    for (const track of manifest.sound.tracks) {
      console.log(`MIDI saved: workspace/${formatWorkspacePath(track.midiPath)}`);
      console.log(
        `Track '${track.key}': ${track.trackCount} tracks, ${track.noteCount} notes, ${track.durationSeconds}s (${track.tempoEventCount} tempo events, source: ${manifest.sound.musicSource})`,
      );
    }
  } else if (manifest.sound.musicError) {
    console.error(`Music extraction failed: ${manifest.sound.musicError}`);
  }

  if (manifest.logic.functions) {
    for (const fn of manifest.logic.functions) {
      console.log(`Logic saved: workspace/${formatWorkspacePath(fn.filePath)}`);
      const signatures = fn.signatures.length > 0 ? `, signatures: ${fn.signatures.join(", ")}` : "";
      console.log(
        `Function ${fn.name}: ${fn.instructionCount} instructions (${fn.address}..${fn.endAddress}${signatures})`,
      );
      if (fn.description) console.log(`Description: ${fn.description}`);
      if (fn.warnings.length > 0) console.log(`Warnings (${fn.warnings.length}): ${fn.warnings.join("; ")}`);
    }
    console.log(`Logic analysis (${manifest.logic.source}): ${manifest.logic.functions.length} function(s)`);
    if (manifest.logic.callGraph) {
      console.log(`Call graph: ${callGraphSummary(manifest.logic.callGraph)}`);
    }
  } else if (manifest.logic.error) {
    console.error(`Logic analysis failed: ${manifest.logic.error}`);
  }

  console.log(`Report: workspace/${formatWorkspacePath(result.reportPath)}`);
  console.log(`Manifest: workspace/${formatWorkspacePath(result.manifestPath)}`);
}

function openInBrowser(targetPath: string): Promise<void> {
  let command: string;
  let args: string[];
  if (process.platform === "win32") {
    command = "cmd";
    args = ["/c", "start", "", targetPath];
  } else if (process.platform === "darwin") {
    command = "open";
    args = [targetPath];
  } else {
    command = "xdg-open";
    args = [targetPath];
  }
  return new Promise((resolve, reject) => {
    execFile(command, args, { windowsHide: true, timeout: 10000 }, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

function runBuildWebScript(repoRoot: string, game: string): Promise<{ code: number; stdout: string; stderr: string }> {
  const buildScript = path.join(repoRoot, "scripts", "build-web.mjs");
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [buildScript, game],
      { cwd: repoRoot, env: process.env, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
        resolve({ code, stdout, stderr });
      },
    );
  });
}

async function resolveQueueJsonPath(rawPath: string, label: string): Promise<string> {
  if (typeof rawPath !== "string" || rawPath.trim().length === 0) throw new Error(`${label} must be a non-empty path`);
  const trimmed = rawPath.trim();
  const abs = await resolveExtractedOutputPath(trimmed);
  if (!/\.json$/i.test(abs)) throw new Error(`${label} must end with .json: ${trimmed}`);
  try {
    const stat = await fs.promises.lstat(abs);
    if (stat.isSymbolicLink()) throw new Error(`${label} must not be a symlink: ${trimmed}`);
    if (!stat.isFile()) throw new Error(`${label} must be a regular file: ${trimmed}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return abs;
}

function canonicalizeQueuePath(target: string): string {
  const canonical = canonicalizePathSync(path.resolve(target));
  return process.platform === "win32" ? canonical.toLowerCase() : canonical;
}

async function writeFileAtomic(targetAbs: string, content: string): Promise<void> {
  await fs.promises.mkdir(path.dirname(targetAbs), { recursive: true });
  try {
    const stat = await fs.promises.lstat(targetAbs);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error(`refusing to overwrite non-regular file: ${path.basename(targetAbs)}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const tmp = path.join(
    path.dirname(targetAbs),
    `.${path.basename(targetAbs)}.tmp-${process.pid}-${crypto.randomUUID()}`,
  );
  try {
    await fs.promises.writeFile(tmp, content, { encoding: "utf8", flag: "wx" });
    await fs.promises.rename(tmp, targetAbs);
  } catch (error) {
    await fs.promises.rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
}

function runQueueChild(
  args: string[],
  signal?: AbortSignal,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = execFile(
      process.execPath,
      [fileURLToPath(import.meta.url), ...args],
      { cwd: process.cwd(), env: process.env, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        if (signal) signal.removeEventListener("abort", onAbort);
        const rawCode = error ? (error as NodeJS.ErrnoException & { code?: unknown }).code : 0;
        const code = error ? (typeof rawCode === "number" ? rawCode : 1) : 0;
        resolve({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
      },
    );
    const onAbort = (): void => {
      try {
        child.kill();
      } catch {
        // процесс уже завершился
      }
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

function sanitizeQueueMessage(message: string, workspaceRoot: string): string {
  let text = message;
  const redactions = new Set<string>([
    workspaceRoot,
    canonicalizePathSync(workspaceRoot),
    process.cwd(),
    canonicalizePathSync(process.cwd()),
  ]);
  for (const root of [...redactions].sort((a, b) => b.length - a.length)) {
    if (typeof root === "string" && root.length > 0) text = text.split(root).join("workspace");
  }
  text = redactQualityPaths(text);
  text = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ").trim();
  if (text.length === 0) text = "unknown error";
  return text.length > 1024 ? `${text.slice(0, 1021)}...` : text;
}

function queueChildFailure(
  context: string,
  result: { code: number; stdout: string; stderr: string },
  workspaceRoot: string,
): string {
  const combined = result.stderr.trim().length > 0 ? result.stderr.trim() : result.stdout.trim();
  const tail = combined
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .slice(-4)
    .join(" | ")
    .slice(-800);
  return sanitizeQueueMessage(`${context} exited with code ${result.code}${tail ? `: ${tail}` : ""}`, workspaceRoot);
}

async function assertQueueOutputFiles(outputs: readonly string[]): Promise<void> {
  for (const output of outputs) {
    const abs = await resolveExtractedOutputPath(output);
    let stat: fs.Stats;
    try {
      stat = await fs.promises.lstat(abs);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error(`expected output is missing: ${output}`);
      throw error;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error(`expected output is not a regular file: ${output}`);
  }
}

function defaultQueueJobs(): number {
  const available = typeof os.availableParallelism === "function" ? os.availableParallelism() : os.cpus().length;
  return Math.max(1, Math.min(4, Math.max(1, available - 1)));
}

async function runProcessAllCommand(): Promise<void> {
  try {
    const args = process.argv.slice(3);
    let mode: ProcessQueueMode = "remake";
    let jobsArg: number | undefined;
    let scan = true;
    let force = false;
    let dryRun = false;
    let outputPath: string | undefined;
    let cachePath: string | undefined;
    const romArgs: string[] = [];
    for (let index = 0; index < args.length; index++) {
      const arg = args[index]!;
      if (arg === "--no-scan") {
        scan = false;
      } else if (arg === "--force") {
        force = true;
      } else if (arg === "--dry-run") {
        dryRun = true;
      } else if (arg === "--mode" || arg === "--jobs" || arg === "--rom" || arg === "--output" || arg === "--cache") {
        const value = args[++index];
        if (value === undefined || value.trim().length === 0) throw new Error(`${arg} requires a non-empty value`);
        const trimmed = value.trim();
        if (arg === "--mode") {
          if (trimmed !== "exact" && trimmed !== "remake") throw new Error("--mode must be 'exact' or 'remake'");
          mode = trimmed;
        } else if (arg === "--jobs") {
          if (!/^\d+$/.test(trimmed) || Number(trimmed) < 1 || Number(trimmed) > PROCESS_QUEUE_MAX_JOBS) {
            throw new Error(`--jobs must be an integer in 1..${PROCESS_QUEUE_MAX_JOBS}`);
          }
          jobsArg = Number(trimmed);
        } else if (arg === "--rom") {
          romArgs.push(trimmed);
        } else if (arg === "--output") {
          if (outputPath !== undefined) throw new Error("--output specified more than once");
          outputPath = trimmed;
        } else {
          if (cachePath !== undefined) throw new Error("--cache specified more than once");
          cachePath = trimmed;
        }
      } else if (arg.startsWith("--")) {
        throw new Error(`unknown option ${arg}`);
      } else {
        throw new Error(`unexpected argument ${arg}`);
      }
    }

    const workspaceRoot = getWorkspaceRoot();
    const jobs = jobsArg ?? defaultQueueJobs();
    const inputs = await discoverProcessQueueInputs({ workspaceRoot, scan, romPaths: romArgs });
    if (inputs.length === 0) {
      throw new Error("no ROM files found (put ROMs in workspace/roms or pass --rom <path>)");
    }
    const cacheAbs = await resolveQueueJsonPath(cachePath ?? "extracted/queue/cache.json", "cache path");
    const reportAbs = await resolveQueueJsonPath(outputPath ?? "extracted/queue/report.json", "output path");
    if (canonicalizeQueuePath(cacheAbs) === canonicalizeQueuePath(reportAbs)) {
      throw new Error("--output and --cache must point to different files");
    }

    let cache: ProcessQueueCache = createEmptyProcessQueueCache();
    let cacheRaw: string | undefined;
    try {
      cacheRaw = await fs.promises.readFile(cacheAbs, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (cacheRaw !== undefined) {
      const loadedCache = parseProcessQueueCacheJson(cacheRaw);
      if (loadedCache.pipelineVersion !== PROCESS_QUEUE_PIPELINE_VERSION) {
        console.warn(
          `Process queue: cache pipelineVersion ${loadedCache.pipelineVersion} differs from ${PROCESS_QUEUE_PIPELINE_VERSION}; ignoring old cache`,
        );
        cache = createEmptyProcessQueueCache();
      } else {
        cache = loadedCache;
      }
    }

    const configEntries = await loadGameConfigEntries(workspaceRoot);
    const persist = async (snapshot: { report: ProcessQueueReport; cache: ProcessQueueCache }): Promise<void> => {
      await writeFileAtomic(cacheAbs, stringifyProcessQueueCache(snapshot.cache));
      await writeFileAtomic(reportAbs, stringifyProcessQueueReport(snapshot.report));
    };

    const controller = new AbortController();
    const onSignal = (): void => {
      if (controller.signal.aborted) return;
      console.error("Process queue: interrupt received; stopping and terminating running tasks (rerun to continue)");
      controller.abort();
    };
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
    let result;
    try {
      result = await runProcessQueue(
        {
          mode,
          jobs,
          force,
          dryRun,
          entries: inputs,
          cache,
          signal: controller.signal,
        },
        {
          resolveGame: async (entry: ProcessQueueInputEntry): Promise<string> => {
            if (!entry.rom) throw new Error("ROM bytes are unavailable");
            const absRom = path.join(workspaceRoot, ...entry.romPath.split("/"));
            const identity = await resolveGameIdentityForRom({
              romBytes: entry.rom,
              absRomPath: absRom,
              workspaceRoot,
              configEntries,
            });
            return identity.game;
          },
          runTask: async (entry, ctx) => {
            let absRom: string;
            try {
              absRom = await resolveExistingInsideWorkspace(
                path.join(workspaceRoot, ...entry.romPath.split("/")),
                "ROM path",
              );
            } catch (error) {
              throw new Error(
                sanitizeQueueMessage(error instanceof Error ? error.message : String(error), workspaceRoot),
              );
            }
            const outputPrefix = `extracted/${ctx.game}`;
            const coreOutputs = [
              `${outputPrefix}/core/exact-core.json`,
              `${outputPrefix}/core/linked-core.json`,
              `${outputPrefix}/core/program.linked.json`,
              `${outputPrefix}/core/program.linked.ts`,
              `${outputPrefix}/core/program.linked.wasm`,
              `${outputPrefix}/core/program.linked.rom`,
            ];
            if (ctx.mode === "exact") {
              const child = await runQueueChild(
                ["recompile", absRom, "--link", "--output", `${outputPrefix}/core`],
                ctx.signal,
              );
              if (child.code !== 0) throw new Error(queueChildFailure("recompile --link", child, workspaceRoot));
              await assertQueueOutputFiles(coreOutputs);
              return { game: ctx.game, outputs: coreOutputs };
            }
            const child = await runQueueChild(["extract-all", absRom], ctx.signal);
            if (child.code !== 0) throw new Error(queueChildFailure("extract-all", child, workspaceRoot));
            const outputs = [
              ...coreOutputs,
              `${outputPrefix}/remake/pack.json`,
              `${outputPrefix}/manifest.json`,
              `${outputPrefix}/lifted/lifted-program.json`,
              `${outputPrefix}/gameplay/generated-rules.json`,
              `${outputPrefix}/analysis/mutability_markup.json`,
            ];
            await assertQueueOutputFiles(outputs);
            return { game: ctx.game, outputs };
          },
          isCacheOutputValid: async (record: ProcessQueueCacheRecord): Promise<boolean> => {
            try {
              for (const output of record.outputs) {
                const abs = await resolveExtractedOutputPath(output);
                const stat = await fs.promises.lstat(abs);
                if (stat.isSymbolicLink() || !stat.isFile()) return false;
              }
              const linkedOutput = record.outputs.find((output) => output.endsWith("/core/linked-core.json"));
              const exactOutput = record.outputs.find((output) => output.endsWith("/core/exact-core.json"));
              if (linkedOutput === undefined || exactOutput === undefined) return false;
              const linked = parseLinkedCoreManifestJson(
                await fs.promises.readFile(await resolveExtractedOutputPath(linkedOutput), "utf8"),
              );
              if (linked.rom.sha256 !== record.romSha256) return false;
              const exact = parseExactCoreArtifactJson(
                await fs.promises.readFile(await resolveExtractedOutputPath(exactOutput), "utf8"),
              );
              if (exact.linkedCore.contentHash !== linked.contentHash) return false;
              if (exact.files.romImage?.sha256 !== record.romSha256) return false;
              if (record.mode === "remake") {
                const packOutput = record.outputs.find((output) => output.endsWith("/remake/pack.json"));
                if (packOutput === undefined) return false;
                const pack = parseRemakePackJson(
                  await fs.promises.readFile(await resolveExtractedOutputPath(packOutput), "utf8"),
                );
                if (pack.game !== record.game) return false;
                for (const asset of pack.assets) {
                  const assetAbs = await resolveExtractedOutputPath(`extracted/${record.game}/remake/${asset.path}`);
                  const stat = await fs.promises.lstat(assetAbs);
                  if (stat.isSymbolicLink() || !stat.isFile()) return false;
                }
              }
              return true;
            } catch {
              return false;
            }
          },
          onProgress: persist,
        },
      );
    } finally {
      process.removeListener("SIGINT", onSignal);
      process.removeListener("SIGTERM", onSignal);
    }
    await persist(result);

    const summary = result.report.summary;
    console.log(
      `Process queue (${mode}${dryRun ? ", dry-run" : ""}, jobs=${jobs}): total ${summary.total}, done ${summary.done}, cached ${summary.cached}, duplicate ${summary.duplicate}, failed ${summary.failed}, pending ${summary.pending}`,
    );
    for (const entry of result.report.entries) {
      const target = entry.game ? ` -> ${entry.game}` : "";
      if (entry.status === "failed") console.log(`  FAILED ${entry.id}${target}: ${entry.error}`);
      else console.log(`  ${entry.status.toUpperCase()} ${entry.id}${target}`);
    }
    console.log(`Queue report: workspace/${formatWorkspacePath(reportAbs)}`);
    console.log(`Queue cache: workspace/${formatWorkspacePath(cacheAbs)}`);
    if (summary.failed > 0 || (!dryRun && summary.pending > 0)) {
      console.error(
        `Process queue completed with errors${summary.pending > 0 && !dryRun ? " (interrupted; rerun to continue)" : ""}`,
      );
      process.exitCode = 1;
    }
  } catch (error) {
    console.error(
      `Process queue failed: ${sanitizeQueueMessage(
        error instanceof Error ? error.message : String(error),
        getWorkspaceRoot(),
      )}`,
    );
    process.exitCode = 1;
  }
}

const QUALITY_PASSPORT_MAX_REPORT_BYTES = 32 * 1024 * 1024;
const QUALITY_PASSPORT_MAX_QUEUE_REPORT_BYTES = 16 * 1024 * 1024;
const QUALITY_PASSPORT_MAX_ENTRY_ID = 128;

async function readRegularFileWithLimit(
  absPath: string,
  maxBytes: number,
  label: string,
  rootDir?: string,
): Promise<string | null> {
  let lstat: fs.Stats;
  try {
    lstat = await fs.promises.lstat(absPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  if (lstat.isSymbolicLink() || !lstat.isFile()) throw new Error(`${label} must be a regular file`);
  if (lstat.size > maxBytes) throw new Error(`${label} is too large`);
  let realRoot: string | null = null;
  if (rootDir !== undefined) {
    realRoot = await fs.promises.realpath(rootDir);
    const realBefore = await fs.promises.realpath(absPath);
    if (!isInside(realRoot, realBefore)) throw new Error(`${label} escapes allowed directory`);
  }
  const openFlags =
    fs.constants.O_RDONLY | (process.platform !== "win32" ? (fs.constants.O_NOFOLLOW ?? 0) : 0);
  const handle = await fs.promises.open(absPath, openFlags);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error(`${label} must be a regular file`);
    if (stat.size > maxBytes) throw new Error(`${label} is too large`);
    const after = await fs.promises.lstat(absPath);
    if (after.isSymbolicLink() || !after.isFile() || after.dev !== stat.dev || after.ino !== stat.ino) {
      throw new Error(`${label} changed during read`);
    }
    if (realRoot !== null) {
      const realAfter = await fs.promises.realpath(absPath);
      if (!isInside(realRoot, realAfter)) throw new Error(`${label} escapes allowed directory`);
    }
    return await handle.readFile({ encoding: "utf8" });
  } finally {
    await handle.close();
  }
}

async function loadQueueFailureMap(workspaceRoot: string): Promise<Map<string, string>> {
  const failures = new Map<string, string>();
  let reportPath: string;
  try {
    reportPath = await resolveExtractedOutputPath("extracted/queue/report.json");
  } catch {
    return failures;
  }
  let raw: string | null;
  try {
    raw = await readRegularFileWithLimit(
      reportPath,
      QUALITY_PASSPORT_MAX_QUEUE_REPORT_BYTES,
      "queue report",
      path.join(workspaceRoot, "extracted"),
    );
  } catch {
    console.warn("Quality passport: queue report is invalid; pipeline errors are not attached");
    return failures;
  }
  if (raw === null) return failures;
  try {
    const parsed = parseProcessQueueReportJson(raw);
    for (const entry of parsed.entries) {
      if (entry.status === "failed" && entry.game !== null && entry.error !== null) {
        const safeError = sanitizeQueueMessage(entry.error, workspaceRoot);
        if (!failures.has(entry.game)) failures.set(entry.game, safeError);
      }
    }
  } catch {
    console.warn("Quality passport: queue report is invalid; pipeline errors are not attached");
  }
  return failures;
}

function makeQualityPassportEntryId(relativeRomPath: string, used: Set<string>): string {
  const cleaned = relativeRomPath
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[^A-Za-z0-9]+/, "")
    .replace(/[^A-Za-z0-9]+$/, "");
  const rawBase = cleaned.length > 0 ? cleaned : "rom";
  const base =
    rawBase.length > 112
      ? rawBase.slice(0, 112).replace(/[^A-Za-z0-9]+$/, "") || "rom"
      : rawBase;
  let candidate = base;
  let suffix = 2;
  while (used.has(candidate)) {
    const tail = `-${suffix++}`;
    const stem = base.slice(0, QUALITY_PASSPORT_MAX_ENTRY_ID - tail.length).replace(/[^A-Za-z0-9]+$/, "") || "rom";
    candidate = `${stem}${tail}`;
  }
  used.add(candidate);
  return candidate;
}

async function runQualityPassportCommand(): Promise<void> {
  try {
    const args = process.argv.slice(3);
    let scan = true;
    let frames: number | undefined;
    let region: "ntsc" | "pal" = "ntsc";
    let compareOracle = false;
    let outputPath: string | undefined;
    let toolFingerprint: string | undefined;
    let improvement: string | undefined;
    let forceRerun = false;
    const romArgs: string[] = [];
    for (let index = 0; index < args.length; index++) {
      const arg = args[index]!;
      if (arg === "--no-scan") {
        scan = false;
      } else if (arg === "--oracle") {
        compareOracle = true;
      } else if (arg === "--force-rerun") {
        forceRerun = true;
      } else if (
        arg === "--rom" ||
        arg === "--frames" ||
        arg === "--region" ||
        arg === "--output" ||
        arg === "--tool-fingerprint" ||
        arg === "--improvement"
      ) {
        const value = args[++index];
        if (value === undefined || value.trim().length === 0) throw new Error(`${arg} requires a non-empty value`);
        const trimmed = value.trim();
        if (arg === "--rom") romArgs.push(trimmed);
        else if (arg === "--frames") {
          if (!/^\d+$/.test(trimmed) || Number(trimmed) < 1 || Number(trimmed) > 600) {
            throw new Error("--frames must be an integer in 1..600");
          }
          frames = Number(trimmed);
        } else if (arg === "--region") {
          if (trimmed !== "ntsc" && trimmed !== "pal") throw new Error("--region must be 'ntsc' or 'pal'");
          region = trimmed;
        } else if (arg === "--output") {
          if (outputPath !== undefined) throw new Error("--output specified more than once");
          outputPath = trimmed;
        } else if (arg === "--tool-fingerprint") {
          if (toolFingerprint !== undefined) throw new Error("--tool-fingerprint specified more than once");
          if (trimmed.length > 128) throw new Error("--tool-fingerprint must be at most 128 characters");
          toolFingerprint = trimmed;
        } else {
          if (improvement !== undefined) throw new Error("--improvement specified more than once");
          if (trimmed.length > 128) throw new Error("--improvement must be at most 128 characters");
          improvement = trimmed;
        }
      } else if (arg.startsWith("--")) {
        throw new Error(`unknown option ${arg}`);
      } else {
        throw new Error(`unexpected argument ${arg}`);
      }
    }
    if (compareOracle && !isOracleAvailable()) {
      throw new Error("oracle is not installed (run npm run oracle:install) — required for --oracle");
    }
    const workspaceRoot = getWorkspaceRoot();
    const inputs = await discoverProcessQueueInputs({ workspaceRoot, scan, romPaths: romArgs });
    if (inputs.length === 0) {
      throw new Error("no ROM files found (put ROMs in workspace/roms or pass --rom <path>)");
    }
    const outputAbs = await resolveQueueJsonPath(outputPath ?? "extracted/corpus/passport.json", "output path");

    let previousReport: QualityPassportReport | null = null;
    let previousRaw: string | null = null;
    try {
      previousRaw = await readRegularFileWithLimit(
        outputAbs,
        QUALITY_PASSPORT_MAX_REPORT_BYTES,
        "existing passport report",
        path.join(workspaceRoot, "extracted"),
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") previousRaw = null;
      else if (error instanceof Error && /too large/i.test(error.message)) {
        throw new Error("existing passport report is too large (max 32 MiB); move it aside or remove it to rebuild history");
      } else throw error;
    }
    if (previousRaw !== null) {
      try {
        previousReport = parseQualityPassportReportJson(previousRaw);
      } catch (error) {
        throw new Error(
          `existing passport report is invalid: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    const configEntries = await loadGameConfigEntries(workspaceRoot);
    const queueFailures = await loadQueueFailureMap(workspaceRoot);
    const usedIds = new Set<string>();
    const entries: QualityPassportRunEntry[] = [];
    for (const input of inputs) {
      const id = makeQualityPassportEntryId(input.id, usedIds);
      let game: string | null = null;
      let pipelineError: string | null = null;
      let corpusInput: unknown;
      if (input.rom !== undefined && input.loadError === undefined) {
        const absRom = path.join(workspaceRoot, ...input.romPath.split("/"));
        const identity = await resolveGameIdentityForRom({
          romBytes: input.rom,
          absRomPath: absRom,
          workspaceRoot,
          configEntries,
        });
        game = identity.game;
        pipelineError = queueFailures.get(game) ?? null;
        corpusInput = identity.config?.corpus?.input;
      }
      entries.push({
        id,
        title: game ?? path.basename(input.id),
        kind: "local",
        romPath: input.romPath,
        ...(input.rom !== undefined ? { rom: input.rom } : {}),
        ...(input.loadError !== undefined ? { loadError: input.loadError } : {}),
        game,
        pipelineError,
        ...(corpusInput !== undefined ? { input: corpusInput } : {}),
      });
    }

    const result = await runQualityPassport({
      workspaceRoot,
      entries,
      ...(frames !== undefined ? { frames } : {}),
      region,
      compareOracle,
      ...(toolFingerprint !== undefined ? { toolFingerprint } : {}),
      ...(improvement !== undefined ? { improvement } : {}),
      ...(forceRerun ? { forceRerun: true } : {}),
      previousReport,
    });
    const report = result.report;
    const summary = report.summary;
    if (!result.rerun) {
      console.log(
        `Quality passport: cached (fingerprint ${result.fingerprint.slice(0, 12)}, last run #${report.rerun.history[report.rerun.history.length - 1]!.run}); pass --improvement <label> or --tool-fingerprint <label> after an improvement to rerun`,
      );
      console.log(
        `Grades: total ${summary.total} — A ${summary.byGrade.A}, B ${summary.byGrade.B}, C ${summary.byGrade.C}, D ${summary.byGrade.D}; average score ${summary.averageScore}; open causes ${summary.openCauses}, queue ${summary.queueItems}`,
      );
      console.log(`Passport: workspace/${formatWorkspacePath(outputAbs)}`);
      return;
    }
    await writeFileAtomic(outputAbs, stringifyQualityPassportReport(report));
    const latest = report.rerun.history[report.rerun.history.length - 1]!;
    console.log(
      `Quality passport: ${summary.total} ROM(s) — A ${summary.byGrade.A}, B ${summary.byGrade.B}, C ${summary.byGrade.C}, D ${summary.byGrade.D}; average score ${summary.averageScore}; open causes ${summary.openCauses}, queue ${summary.queueItems}`,
    );
    console.log(
      `Rerun #${latest.run}: ${report.rerun.reason} (fingerprint ${report.rerun.fingerprint.slice(0, 12)}${report.rerun.improvement ? `, improvement "${report.rerun.improvement}"` : ""})`,
    );
    for (const entry of report.entries) {
      const causes = entry.causes.length > 0 ? `; causes: ${entry.causes.map((cause) => cause.id).join(", ")}` : "";
      console.log(`  [${entry.grade}] ${entry.id}${entry.game ? ` (${entry.game})` : ""}: score ${entry.score}${causes}`);
    }
    for (const item of report.queue.slice(0, 10)) {
      console.log(
        `  QUEUE #${item.rank} ${item.causeId}: affected ${item.affectedEntries.length}, improving ${item.improvingEntries}, potential best ${item.potentialBestGrade} — ${item.action}`,
      );
    }
    if (report.queue.length > 10) console.log(`  ... and ${report.queue.length - 10} more queue item(s)`);
    if (report.rerun.changes) {
      const changes = report.rerun.changes;
      console.log(
        `Changes vs run #${changes.fromRun}: improved ${changes.gradeImproved.length}, regressed ${changes.gradeRegressed.length}, resolved causes ${changes.resolvedCauses.length}, new causes ${changes.newCauses.length}`,
      );
    }
    for (const warning of report.warnings) console.log(`Warning: ${warning}`);
    console.log(`Passport: workspace/${formatWorkspacePath(outputAbs)}`);
  } catch (error) {
    console.error(
      `Quality passport failed: ${sanitizeQueueMessage(
        error instanceof Error ? error.message : String(error),
        getWorkspaceRoot(),
      )}`,
    );
    process.exitCode = 1;
  }
}

const GAME_BUDGETS_MAX_INPUT_BYTES = 16 * 1024 * 1024;
const GAME_BUDGETS_MAX_USAGE_BYTES = 64 * 1024 * 1024;

function parseNonNegativeIntOption(arg: string, value: string): number {
  if (!/^\d+$/.test(value)) throw new Error(`${arg} must be a non-negative integer`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) throw new Error(`${arg} is out of range`);
  return parsed;
}

async function resolveWorkspaceJsonInput(
  rawPath: string,
  label: string,
  workspaceRoot: string,
): Promise<{ abs: string; text: string | null }> {
  if (typeof rawPath !== "string" || rawPath.trim().length === 0) throw new Error(`${label} must be a non-empty path`);
  const trimmed = rawPath.trim();
  const workspaceAbs = path.resolve(workspaceRoot, trimmed);
  const cwdAbs = path.resolve(trimmed);
  const candidates: string[] = [];
  if (isInside(workspaceRoot, workspaceAbs)) candidates.push(workspaceAbs);
  if (isInside(workspaceRoot, cwdAbs) && !candidates.includes(cwdAbs)) candidates.push(cwdAbs);
  if (candidates.length === 0) throw new Error(`${label} must be inside workspace: ${trimmed}`);
  // При неоднозначности (`workspace/budgets.json` из родителя workspace) предпочитаем существующий файл.
  let chosen = candidates[0]!;
  for (const candidate of candidates) {
    try {
      await fs.promises.lstat(candidate);
      chosen = candidate;
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  if (!/\.json$/i.test(chosen)) throw new Error(`${label} must end with .json: ${trimmed}`);
  const text = await readRegularFileWithLimit(chosen, GAME_BUDGETS_MAX_INPUT_BYTES, label, workspaceRoot);
  return { abs: chosen, text };
}

async function resolveExtractedJsonInput(
  rawPath: string,
  label: string,
  workspaceRoot: string,
  maxBytes: number = GAME_BUDGETS_MAX_INPUT_BYTES,
): Promise<{ abs: string; text: string }> {
  const abs = await resolveQueueJsonPath(rawPath, label);
  const text = await readRegularFileWithLimit(
    abs,
    maxBytes,
    label,
    path.join(workspaceRoot, "extracted"),
  );
  if (text === null) throw new Error(`${label} file not found: ${rawPath}`);
  return { abs, text };
}

async function runGameBudgetsCommand(): Promise<void> {
  try {
    const args = process.argv.slice(3);
    if (args[0] === "record") {
      const game = args[1];
      if (game === undefined || game.startsWith("--")) throw new Error("record mode requires <game> slug");
      if (!/^[a-z0-9][a-z0-9-]{0,127}$/.test(game)) throw new Error("game must be a lowercase slug");
      let durationMs: number | undefined;
      let aiCostMicros = 0;
      let aiRequests = 0;
      let aiPromptTokens = 0;
      let aiCompletionTokens = 0;
      let source: GameUsageSource = "manual";
      let usagePath: string | undefined;
      let hasAiMetric = false;
      const seenFlags = new Set<string>();
      for (let index = 2; index < args.length; index++) {
        const arg = args[index]!;
        if (
          arg === "--duration-ms" ||
          arg === "--ai-cost-usd" ||
          arg === "--ai-requests" ||
          arg === "--prompt-tokens" ||
          arg === "--completion-tokens" ||
          arg === "--source" ||
          arg === "--usage"
        ) {
          if (seenFlags.has(arg)) throw new Error(`${arg} specified more than once`);
          seenFlags.add(arg);
          const value = args[++index];
          if (value === undefined || value.trim().length === 0) throw new Error(`${arg} requires a non-empty value`);
          const trimmed = value.trim();
          if (arg === "--duration-ms") durationMs = parseNonNegativeIntOption(arg, trimmed);
          else if (arg === "--ai-cost-usd") {
            aiCostMicros = usdToMicros(trimmed);
            hasAiMetric = true;
          } else if (arg === "--ai-requests") {
            aiRequests = parseNonNegativeIntOption(arg, trimmed);
            hasAiMetric = true;
          } else if (arg === "--prompt-tokens") {
            aiPromptTokens = parseNonNegativeIntOption(arg, trimmed);
            hasAiMetric = true;
          } else if (arg === "--completion-tokens") {
            aiCompletionTokens = parseNonNegativeIntOption(arg, trimmed);
            hasAiMetric = true;
          } else if (arg === "--source") {
            if (!(GAME_USAGE_SOURCES as readonly string[]).includes(trimmed)) {
              throw new Error(`--source must be one of: ${GAME_USAGE_SOURCES.join(", ")}`);
            }
            source = trimmed as GameUsageSource;
          } else {
            if (usagePath !== undefined) throw new Error("--usage specified more than once");
            usagePath = trimmed;
          }
        } else if (arg.startsWith("--")) {
          throw new Error(`unknown option ${arg}`);
        } else {
          throw new Error(`unexpected argument ${arg}`);
        }
      }
      if (durationMs === undefined && !hasAiMetric) {
        throw new Error("record requires --duration-ms and/or an AI usage option");
      }
      const workspaceRoot = getWorkspaceRoot();
      const usageAbs = await resolveQueueJsonPath(
        usagePath ?? "extracted/telemetry/usage.json",
        "usage path",
      );
      let usage: GameUsage = createEmptyGameUsage();
      const existing = await readRegularFileWithLimit(
        usageAbs,
        GAME_BUDGETS_MAX_USAGE_BYTES,
        "usage journal",
        path.join(workspaceRoot, "extracted"),
      );
      if (existing !== null) {
        try {
          usage = parseGameUsageJson(existing);
        } catch (error) {
          throw new Error(
            `existing usage journal is invalid: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      const record: GameUsageRecord = {
        game,
        source,
        durationMs: durationMs ?? 0,
        aiRequests,
        aiPromptTokens,
        aiCompletionTokens,
        aiCostMicros,
      };
      const added = addGameUsageRecord(usage, record);
      await writeFileAtomic(usageAbs, stringifyGameUsage(added.usage));
      console.log(
        `Usage recorded for ${game}: time ${record.durationMs} ms, AI ${formatMicrosUsd(record.aiCostMicros)} (${record.aiRequests} request(s), ${record.aiPromptTokens + record.aiCompletionTokens} token(s)), source ${record.source}`,
      );
      console.log(`Usage journal: workspace/${formatWorkspacePath(usageAbs)} (${added.usage.records.length} record(s))`);
      return;
    }

    let configPath: string | undefined;
    let usagePath: string | undefined;
    let outputPath: string | undefined;
    let strict = false;
    const games: string[] = [];
    for (let index = 0; index < args.length; index++) {
      const arg = args[index]!;
      if (arg === "--strict") {
        strict = true;
      } else if (arg === "--config" || arg === "--usage" || arg === "--output") {
        const value = args[++index];
        if (value === undefined || value.trim().length === 0) throw new Error(`${arg} requires a non-empty value`);
        const trimmed = value.trim();
        if (arg === "--config") {
          if (configPath !== undefined) throw new Error("--config specified more than once");
          configPath = trimmed;
        } else if (arg === "--usage") {
          if (usagePath !== undefined) throw new Error("--usage specified more than once");
          usagePath = trimmed;
        } else {
          if (outputPath !== undefined) throw new Error("--output specified more than once");
          outputPath = trimmed;
        }
      } else if (arg.startsWith("--")) {
        throw new Error(`unknown option ${arg}`);
      } else {
        games.push(arg);
      }
    }
    const workspaceRoot = getWorkspaceRoot();
    let config: GameBudgetsConfig = createDefaultGameBudgetsConfig();
    let configAbs: string | null = null;
    if (configPath !== undefined) {
      const loaded = await resolveWorkspaceJsonInput(configPath, "budget config", workspaceRoot);
      if (loaded.text === null) throw new Error(`budget config file not found: ${configPath}`);
      configAbs = loaded.abs;
      try {
        config = parseGameBudgetsConfigJson(loaded.text);
      } catch (error) {
        throw new Error(`budget config is invalid: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    let usageAbs: string;
    let usage: GameUsage = createEmptyGameUsage();
    if (usagePath !== undefined) {
      const loaded = await resolveExtractedJsonInput(
        usagePath,
        "usage journal",
        workspaceRoot,
        GAME_BUDGETS_MAX_USAGE_BYTES,
      );
      usageAbs = loaded.abs;
      try {
        usage = parseGameUsageJson(loaded.text);
      } catch (error) {
        throw new Error(`usage journal is invalid: ${error instanceof Error ? error.message : String(error)}`);
      }
    } else {
      usageAbs = await resolveQueueJsonPath("extracted/telemetry/usage.json", "usage path");
      const existing = await readRegularFileWithLimit(
        usageAbs,
        GAME_BUDGETS_MAX_USAGE_BYTES,
        "usage journal",
        path.join(workspaceRoot, "extracted"),
      );
      if (existing !== null) {
        try {
          usage = parseGameUsageJson(existing);
        } catch (error) {
          throw new Error(`usage journal is invalid: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
    const outputAbs = await resolveQueueJsonPath(outputPath ?? "extracted/budgets/report.json", "output path");
    const canonicalOut = canonicalizeQueuePath(outputAbs);
    if (canonicalOut === canonicalizeQueuePath(usageAbs)) {
      throw new Error("--output and --usage must point to different files");
    }
    if (configAbs !== null && canonicalOut === canonicalizeQueuePath(configAbs)) {
      throw new Error("--output and --config must point to different files");
    }
    const result = await runGameBudgets({
      workspaceRoot,
      config,
      usage,
      ...(games.length > 0 ? { games } : {}),
    });
    await writeFileAtomic(outputAbs, stringifyGameBudgetsReport(result.report));
    const summary = result.report.summary;
    console.log(
      `Game budgets: ${summary.total} game(s) — within ${summary.within}, exceeded ${summary.exceeded}; time ${summary.totals.durationMs} ms, size ${summary.totals.outputBytes} bytes, AI ${formatMicrosUsd(summary.totals.aiCostMicros)}`,
    );
    for (const entry of result.report.entries) {
      const limits = `time<=${entry.limits.maxDurationMs}ms size<=${entry.limits.maxOutputBytes}B ai<=${formatMicrosUsd(entry.limits.maxAiCostMicros)}`;
      const usageText = `time ${entry.usage.durationMs}ms, size ${entry.usage.outputBytes}B, AI ${formatMicrosUsd(entry.usage.aiCostMicros)}`;
      if (entry.violations.length > 0) {
        console.log(
          `  [${entry.status}] ${entry.game}: ${usageText}; limits ${limits}; violations: ${entry.violations.map((item) => item.metric).join(", ")}`,
        );
      } else {
        console.log(`  [${entry.status}] ${entry.game}: ${usageText}; limits ${limits}`);
      }
    }
    for (const warning of result.report.warnings) console.log(`Warning: ${warning}`);
    console.log(`Budgets report: workspace/${formatWorkspacePath(outputAbs)}`);
    if (strict && summary.exceeded > 0) {
      console.error(`Game budgets exceeded for ${summary.exceeded} game(s)`);
      process.exitCode = 1;
    }
  } catch (error) {
    console.error(
      `Game budgets failed: ${sanitizeQueueMessage(
        error instanceof Error ? error.message : String(error),
        getWorkspaceRoot(),
      )}`,
    );
    process.exitCode = 1;
  }
}

async function runMigrateContractsCommand(): Promise<void> {
  try {
    const args = process.argv.slice(3);
    let game: string | undefined;
    let write = false;
    let check = false;
    let outputPath: string | undefined;
    for (let index = 0; index < args.length; index++) {
      const arg = args[index]!;
      if (arg === "--write") write = true;
      else if (arg === "--check") check = true;
      else if (arg === "--game" || arg === "--output") {
        const value = args[++index];
        if (value === undefined || value.trim().length === 0) throw new Error(`${arg} requires a non-empty value`);
        const trimmed = value.trim();
        if (arg === "--game") {
          if (game !== undefined) throw new Error("--game specified more than once");
          game = trimmed;
        } else {
          if (outputPath !== undefined) throw new Error("--output specified more than once");
          outputPath = trimmed;
        }
      } else if (arg.startsWith("--")) {
        throw new Error(`unknown option ${arg}`);
      } else {
        throw new Error(`unexpected argument ${arg}`);
      }
    }
    const workspaceRoot = getWorkspaceRoot();
    const outputAbs = await resolveQueueJsonPath(
      outputPath ?? "extracted/contracts/migrations.json",
      "output path",
    );
    const exclude = [formatWorkspacePath(outputAbs)];
    const result = await runContractMigrations({
      workspaceRoot,
      ...(game !== undefined ? { game } : {}),
      write,
      exclude,
    });
    await writeFileAtomic(outputAbs, stringifyContractMigrationsReport(result.report));
    const summary = result.report.summary;
    console.log(
      `Contract migrations (${write ? "write" : "dry-run"}): scanned ${summary.scanned} — current ${summary.current}, ${write ? "migrated" : "would-migrate"} ${write ? summary.migrated : summary.migratable}, unsupported ${summary.unsupported}, invalid ${summary.invalid}, skipped ${summary.skipped}`,
    );
    for (const entry of result.report.entries) {
      if (entry.status === "current") continue;
      const version =
        entry.fromVersion !== null || entry.toVersion !== null
          ? ` v${entry.fromVersion ?? "?"} -> v${entry.toVersion ?? "?"}`
          : "";
      console.log(
        `  [${entry.status}] ${entry.path}${entry.contractId ? ` (${entry.contractId}${version})` : ""}${entry.error ? `: ${entry.error}` : ""}`,
      );
    }
    for (const warning of result.report.warnings) console.log(`Warning: ${warning}`);
    console.log(`Contract migrations report: workspace/${formatWorkspacePath(outputAbs)}`);
    const unresolved = result.hasUnresolved || (!write && summary.migratable > 0);
    if (check && unresolved) {
      console.error("Contract migration check failed: outdated or unsupported documents remain");
      process.exitCode = 1;
    }
  } catch (error) {
    console.error(
      `Contract migrations failed: ${sanitizeQueueMessage(
        error instanceof Error ? error.message : String(error),
        getWorkspaceRoot(),
      )}`,
    );
    process.exitCode = 1;
  }
}

async function runLegalContourCommand(): Promise<void> {
  try {
    const args = process.argv.slice(3);
    const games: string[] = [];
    let outputPath: string | undefined;
    for (let index = 0; index < args.length; index++) {
      const arg = args[index]!;
      if (arg === "--output") {
        const value = args[++index];
        if (value === undefined || value.trim().length === 0) {
          throw new Error("--output requires a non-empty value");
        }
        if (outputPath !== undefined) throw new Error("--output specified more than once");
        outputPath = value.trim();
      } else if (arg.startsWith("--")) {
        throw new Error(`unknown option ${arg}`);
      } else {
        games.push(arg.trim());
      }
    }
    const workspaceRoot = getWorkspaceRoot();
    const outputAbs = await resolveQueueJsonPath(
      outputPath ?? "extracted/legal/report.json",
      "output path",
    );
    const result = await runLegalContour({
      workspaceRoot,
      ...(games.length > 0 ? { games } : {}),
    });
    const report = result.report;
    await writeFileAtomic(outputAbs, stringifyLegalContourReport(report));
    console.log(
      `Legal contour: ${report.games.length} game(s), ${report.summary.files} file(s) — local-only ${report.summary.localOnlyFiles}, publishable ${report.summary.publishableFiles}, publications ${report.summary.publications} (publishable ${report.summary.publishablePublications}), violations ${report.summary.violations}`,
    );
    for (const game of report.games) {
      console.log(
        `  ${game.game}: ${game.artifacts.total} file(s) (local-only ${game.artifacts.localOnlyFiles}, publishable ${game.artifacts.publishableFiles}), publications ${game.publications.length}, violations ${game.violations.length}`,
      );
      for (const publication of game.publications) {
        console.log(
          `    [${publication.publication}] ${publication.path} — ${publication.scope}${publication.ownRomAttestation ? " (own ROM attestation)" : ""}${publication.violations.length > 0 ? `, ${publication.violations.length} violation(s)` : ""}`,
        );
      }
      for (const violation of game.violations) {
        console.log(`    Violation: ${violation}`);
      }
    }
    for (const warning of report.warnings) console.log(`Warning: ${warning}`);
    console.log(`Legal contour report: workspace/${formatWorkspacePath(outputAbs)}`);
    if (!report.ok) {
      console.error(`Legal contour check failed: ${report.summary.violations} violation(s)`);
      process.exitCode = 1;
    }
  } catch (error) {
    console.error(
      `Legal contour failed: ${sanitizeQueueMessage(
        error instanceof Error ? error.message : String(error),
        getWorkspaceRoot(),
      )}`,
    );
    process.exitCode = 1;
  }
}

async function main(): Promise<void> {
  messageBus.log("Main", "info", `AI Genesis Reverser started. Command: ${command}`);

  if (!command || command === "help" || command === "--help") {
    printUsage(process.argv.slice(3).includes("--advanced"));
    process.exit(0);
  }

  if (!KNOWN_COMMANDS.has(command)) {
    console.error(`Unknown command: ${command}`);
    printUsage();
    process.exit(1);
  }

  if (command === "process-all") {
    await runProcessAllCommand();
    return;
  }

  if (command === "quality-passport") {
    await runQualityPassportCommand();
    return;
  }

  if (command === "game-budgets") {
    await runGameBudgetsCommand();
    return;
  }

  if (command === "migrate-contracts") {
    await runMigrateContractsCommand();
    return;
  }

  if (command === "legal-contour") {
    await runLegalContourCommand();
    return;
  }

  if (command === "search-knowledge") {
    const query = process.argv.slice(3).join(" ").trim();
    if (!query) {
      console.error("Error: search query is required");
      printUsage();
      process.exit(1);
    }
    const result = searchKnowledge(query);
    if (result.matches.length === 0) {
      console.log(`No knowledge sections found for query: ${query}`);
      process.exit(0);
    }
    for (const match of result.matches) {
      console.log(`${match.path} — ${match.heading} (score ${match.score})`);
    }
    console.log("");
    console.log(formatKnowledgeMatches(result.matches, 6000).text);
    process.exit(0);
  }

  if (command === "corpus") {
    try {
      const args = process.argv.slice(3);
      let frames: number | undefined;
      let region: "ntsc" | "pal" = "ntsc";
      let includeSynthetic = true;
      let includeLocal = false;
      let manifestPath: string | undefined;
      let compareOracle = false;
      let useCache = true;
      let cacheDir: string | undefined;
      let outputPath: string | undefined;
      let artifactsPath: string | undefined;
      let trace = false;
      let oracleFrames = false;
      let browser = false;
      let browserAudio = false;
      let maxStartupMs: number | undefined;
      let maxFrameMs: number | undefined;
      const romArgs: string[] = [];
      for (let index = 0; index < args.length; index++) {
        const arg = args[index];
        if (arg === "--no-synthetic") {
          includeSynthetic = false;
        } else if (arg === "--include-local") {
          includeLocal = true;
        } else if (arg === "--oracle") {
          compareOracle = true;
        } else if (arg === "--no-cache") {
          useCache = false;
        } else if (arg === "--trace") {
          trace = true;
        } else if (arg === "--oracle-frames") {
          oracleFrames = true;
        } else if (arg === "--browser") {
          browser = true;
        } else if (arg === "--audio") {
          browserAudio = true;
        } else if (
          arg === "--frames" ||
          arg === "--region" ||
          arg === "--rom" ||
          arg === "--manifest" ||
          arg === "--cache-dir" ||
          arg === "--output" ||
          arg === "--artifacts" ||
          arg === "--max-startup-ms" ||
          arg === "--max-frame-ms"
        ) {
          const value = args[++index];
          if (value === undefined || value.trim().length === 0) {
            throw new Error(`${arg} requires a non-empty value`);
          }
          const trimmed = value.trim();
          if (arg === "--frames") {
            if (!/^\d+$/.test(trimmed) || Number(trimmed) < 1 || Number(trimmed) > 600) {
              throw new Error("--frames must be an integer in 1..600");
            }
            frames = Number(trimmed);
          } else if (arg === "--region") {
            if (trimmed !== "ntsc" && trimmed !== "pal") throw new Error("--region must be 'ntsc' or 'pal'");
            region = trimmed;
          } else if (arg === "--rom") {
            romArgs.push(trimmed);
          } else if (arg === "--manifest") {
            manifestPath = trimmed;
          } else if (arg === "--cache-dir") {
            cacheDir = trimmed;
          } else if (arg === "--output") {
            outputPath = trimmed;
          } else if (arg === "--artifacts") {
            artifactsPath = trimmed;
          } else if (arg === "--max-startup-ms" || arg === "--max-frame-ms") {
            const numeric = Number(trimmed);
            if (!Number.isFinite(numeric) || numeric <= 0) {
              throw new Error(`${arg} must be a positive number`);
            }
            if (arg === "--max-startup-ms") maxStartupMs = numeric;
            else maxFrameMs = numeric;
          }
        } else if (arg.startsWith("--")) {
          throw new Error(`unknown option ${arg}`);
        } else {
          throw new Error(`unexpected argument ${arg}`);
        }
      }
      if (!browser && (browserAudio || maxStartupMs !== undefined || maxFrameMs !== undefined)) {
        throw new Error("--audio, --max-startup-ms and --max-frame-ms require --browser");
      }
      if (browser) {
        if (compareOracle) throw new Error("--browser cannot be combined with --oracle");
        if (trace) throw new Error("--browser does not support --trace");
        if (oracleFrames) throw new Error("--browser does not support --oracle-frames");
        if (!useCache) throw new Error("--browser does not use --no-cache");
        if (cacheDir !== undefined) throw new Error("--browser does not use --cache-dir");
        if (artifactsPath !== undefined) throw new Error("--browser does not support --artifacts");
      }
      if (trace && artifactsPath === undefined) throw new Error("--trace requires --artifacts <dir>");
      if (oracleFrames && !compareOracle) throw new Error("--oracle-frames requires --oracle");
      if (oracleFrames && artifactsPath === undefined) throw new Error("--oracle-frames requires --artifacts <dir>");
      if (cacheDir !== undefined) {
        await resolveOracleCacheDir(cacheDir, getWorkspaceRoot());
      }
      if (compareOracle && !isOracleAvailable()) {
        throw new Error("oracle is not installed (run npm run oracle:install) — required for --oracle");
      }
      let absOutput: string | null = null;
      if (outputPath !== undefined) {
        absOutput = await resolveExtractedOutputPath(outputPath);
        if (!/\.json$/i.test(absOutput)) throw new Error("--output must end with .json");
      }
      let absArtifacts: string | null = null;
      if (artifactsPath !== undefined) {
        absArtifacts = await resolveExtractedOutputPath(artifactsPath);
      }
      const entries: CorpusEntry[] = [];
      const ids = new Set<string>();
      const resolveWorkspaceInputPath = async (value: string, label: string): Promise<string> => {
        if (path.isAbsolute(value)) return resolveExistingInsideWorkspace(value, label);
        try {
          return await resolveExistingInsideWorkspace(value, label);
        } catch {
          const workspaceCandidate = path.resolve(getWorkspaceRoot(), value);
          return await resolveExistingInsideWorkspace(workspaceCandidate, label);
        }
      };
      const makeUniqueId = (baseValue: string): string => {
        const cleaned = baseValue.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[^A-Za-z0-9]+/, "").replace(/[^A-Za-z0-9]+$/, "");
        const base = cleaned.length > 0 ? cleaned : "rom";
        let candidate = base;
        let suffix = 2;
        while (ids.has(candidate)) candidate = `${base}-${suffix++}`;
        ids.add(candidate);
        return candidate;
      };
      if (manifestPath !== undefined) {
        const absManifest = await resolveWorkspaceInputPath(manifestPath, "--manifest");
        let parsedManifest: unknown;
        try {
          parsedManifest = JSON.parse(fs.readFileSync(absManifest, "utf8"));
        } catch (error) {
          throw new Error(`failed to parse --manifest JSON: ${error instanceof Error ? error.message : String(error)}`);
        }
        const manifest = parseCorpusManifest(parsedManifest);
        for (const manifestEntry of manifest.entries) {
          if (ids.has(manifestEntry.id)) throw new Error(`duplicate corpus entry id: ${manifestEntry.id}`);
          ids.add(manifestEntry.id);
          const baseEntry = corpusEntryFromManifest(manifestEntry);
          if (baseEntry.kind === "synthetic") {
            entries.push(baseEntry);
            continue;
          }
          let rom: Uint8Array | undefined;
          let loadError: string | undefined;
          try {
            const absRom = await resolveExistingInsideWorkspace(
              path.resolve(getWorkspaceRoot(), baseEntry.romPath ?? ""),
              "ROM path",
            );
            rom = fs.readFileSync(absRom);
          } catch (error) {
            loadError = error instanceof Error ? error.message : String(error);
          }
          entries.push({ ...baseEntry, ...(rom !== undefined ? { rom } : {}), ...(loadError !== undefined ? { loadError } : {}) });
        }
      }
      if (includeLocal) {
        const romExt = /\.(gen|bin|md|smd)$/i;
        const walk = (dir: string): string[] => {
          if (!fs.existsSync(dir)) return [];
          const found: string[] = [];
          const children = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
          for (const child of children) {
            if (child.name.startsWith(".")) continue;
            const full = path.join(dir, child.name);
            if (child.isDirectory()) found.push(...walk(full));
            else if (child.isFile() && romExt.test(child.name)) found.push(full);
          }
          return found;
        };
        for (const full of walk(path.join(getWorkspaceRoot(), "roms"))) {
          const rel = formatWorkspacePath(full);
          const id = makeUniqueId(`local-${rel.replace(/\.[^.]+$/, "")}`);
          let rom: Uint8Array | undefined;
          let loadError: string | undefined;
          try {
            const absRom = await resolveExistingInsideWorkspace(full, "ROM path");
            rom = fs.readFileSync(absRom);
          } catch (error) {
            loadError = error instanceof Error ? error.message : String(error);
          }
          entries.push({
            id,
            kind: "local",
            romPath: rel,
            ...(rom !== undefined ? { rom } : {}),
            ...(loadError !== undefined ? { loadError } : {}),
          });
        }
      }
      for (const romArg of romArgs) {
        const absRom = await resolveWorkspaceInputPath(romArg, "ROM path");
        const rel = formatWorkspacePath(absRom);
        const id = makeUniqueId(`rom-${path.basename(rel).replace(/\.[^.]+$/, "")}`);
        let rom: Uint8Array | undefined;
        let loadError: string | undefined;
        try {
          rom = fs.readFileSync(absRom);
        } catch (error) {
          loadError = error instanceof Error ? error.message : String(error);
        }
        entries.push({
          id,
          kind: "local",
          romPath: rel,
          ...(rom !== undefined ? { rom } : {}),
          ...(loadError !== undefined ? { loadError } : {}),
        });
      }
      if (includeSynthetic) {
        for (const synthetic of buildSyntheticCorpusEntries(frames !== undefined ? { frames } : {})) {
          if (ids.has(synthetic.id)) throw new Error(`duplicate corpus entry id: ${synthetic.id}`);
          ids.add(synthetic.id);
          entries.push(synthetic);
        }
      }
      if (entries.length === 0) throw new Error("no corpus entries selected");
      if (browser) {
        const report = await runBrowserCorpus({
          entries,
          ...(frames !== undefined ? { frames } : {}),
          region,
          captureAudio: browserAudio,
          ...(maxStartupMs !== undefined || maxFrameMs !== undefined
            ? {
                budgets: {
                  ...(maxStartupMs !== undefined ? { maxStartupMs } : {}),
                  ...(maxFrameMs !== undefined ? { maxFrameMs } : {}),
                },
              }
            : {}),
        });
        console.log(
          `Browser corpus: ${report.summary.total} ROM(s) — ${report.summary.byKind.synthetic} synthetic, ${report.summary.byKind.homebrew} homebrew, ${report.summary.byKind.local} local`,
        );
        console.log(
          `Milestones: starts ${report.summary.started}/${report.summary.total}, menu ${report.summary.menu}/${report.summary.total}, gameplay ${report.summary.gameplay}/${report.summary.total}, failed ${report.summary.failed}`,
        );
        console.log(
          `Budgets: within budget ${report.summary.withinBudget}/${report.summary.measured} (startup <= ${report.config.budgets.maxStartupMs}ms, frame <= ${Math.round(report.config.budgets.maxFrameMs * 100) / 100}ms)`,
        );
        for (const entry of report.entries) {
          const failure = entry.failure ? ` (${entry.failure.category}: ${entry.failure.detail})` : "";
          const perf = entry.performance
            ? `; startup ${entry.performance.startupMs}ms, ${entry.performance.msPerFrame}ms/frame, ${entry.performance.fps} fps${entry.performance.budgets.withinBudget ? "" : " [budget exceeded]"}`
            : "";
          console.log(`  [${entry.kind}] ${entry.id}: ${entry.milestones.highest}${failure}${perf}`);
        }
        for (const warning of report.warnings) console.log(`Warning: ${warning}`);
        if (absOutput) {
          fs.mkdirSync(path.dirname(absOutput), { recursive: true });
          fs.writeFileSync(absOutput, stringifyBrowserCorpusReport(report), "utf8");
          console.log(`Corpus report saved: workspace/${formatWorkspacePath(absOutput)}`);
        }
        return;
      }
      const report = await runCorpus({
        entries,
        ...(frames !== undefined ? { frames } : {}),
        region,
        compareOracle,
        useCache,
        ...(cacheDir !== undefined ? { cacheDir } : {}),
        ...(absArtifacts !== null
          ? {
              artifacts: {
                dir: absArtifacts,
                label: formatWorkspacePath(absArtifacts),
                trace,
                oracle: oracleFrames,
              },
            }
          : {}),
      });
      console.log(
        `Corpus: ${report.summary.total} ROM(s) — ${report.summary.byKind.synthetic} synthetic, ${report.summary.byKind.homebrew} homebrew, ${report.summary.byKind.local} local`,
      );
      console.log(
        `Milestones: starts ${report.summary.started}/${report.summary.total}, menu ${report.summary.menu}/${report.summary.total}, gameplay ${report.summary.gameplay}/${report.summary.total}, failed ${report.summary.failed}`,
      );
      if (report.summary.oracleCompared > 0) {
        console.log(
          `Oracle: compared ${report.summary.oracleCompared} ROM(s), frames matched ${report.summary.oracleFramesMatched}, audio equal ${report.summary.oracleAudioEqual}`,
        );
      }
      for (const entry of report.entries) {
        const failure = entry.failure ? ` (${entry.failure.category}: ${entry.failure.detail})` : "";
        const oracle = entry.oracle
          ? `; oracle frames ${entry.oracle.framesMatched}/${entry.oracle.framesCompared}, first divergence ${entry.oracle.firstDivergenceFrame ?? "none"}`
          : "";
        console.log(`  [${entry.kind}] ${entry.id}: ${entry.milestones.highest}${failure}${oracle}`);
      }
      for (const warning of report.warnings) console.log(`Warning: ${warning}`);
      if (absOutput) {
        fs.mkdirSync(path.dirname(absOutput), { recursive: true });
        fs.writeFileSync(absOutput, `${JSON.stringify(report, null, 2)}\n`, "utf8");
        console.log(`Corpus report saved: workspace/${formatWorkspacePath(absOutput)}`);
      }
      if (absArtifacts) {
        console.log(`Corpus artifacts: workspace/${formatWorkspacePath(absArtifacts)}`);
      }
    } catch (error) {
      console.error(`Corpus run failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    }
    return;
  }

  if (command === "corpus-metrics") {
    try {
      const args = process.argv.slice(3);
      let frames: number | undefined;
      let region: "ntsc" | "pal" = "ntsc";
      let includeSynthetic = true;
      let includeLocal = false;
      let manifestPath: string | undefined;
      let outputPath: string | undefined;
      let noFuzz = false;
      let iterations: number | undefined;
      let fuzzFrames: number | undefined;
      let seed: number | undefined;
      let fuzzMaxSteps: number | undefined;
      let soundTrace = false;
      let soundFrames: number | undefined;
      let maxSongs: number | undefined;
      let maxPatchTables: number | undefined;
      const romArgs: string[] = [];
      const requireValue = (arg: string, value: string | undefined): string => {
        if (value === undefined || value.trim().length === 0) throw new Error(`${arg} requires a non-empty value`);
        return value.trim();
      };
      const parseNonNegativeInt = (arg: string, value: string): number => {
        if (!/^\d+$/.test(value)) throw new Error(`${arg} must be a non-negative integer`);
        return Number(value);
      };
      for (let index = 0; index < args.length; index++) {
        const arg = args[index]!;
        if (arg === "--no-synthetic") includeSynthetic = false;
        else if (arg === "--include-local") includeLocal = true;
        else if (arg === "--no-fuzz") noFuzz = true;
        else if (arg === "--sound-trace") soundTrace = true;
        else if (
          arg === "--frames" ||
          arg === "--region" ||
          arg === "--rom" ||
          arg === "--manifest" ||
          arg === "--iterations" ||
          arg === "--fuzz-frames" ||
          arg === "--seed" ||
          arg === "--fuzz-max-steps" ||
          arg === "--sound-frames" ||
          arg === "--max-songs" ||
          arg === "--max-patch-tables" ||
          arg === "--output"
        ) {
          const value = requireValue(arg, args[++index]);
          if (arg === "--frames") frames = parseNonNegativeInt(arg, value);
          else if (arg === "--region") {
            if (value !== "ntsc" && value !== "pal") throw new Error("--region must be 'ntsc' or 'pal'");
            region = value;
          } else if (arg === "--rom") romArgs.push(value);
          else if (arg === "--manifest") manifestPath = value;
          else if (arg === "--iterations") iterations = parseNonNegativeInt(arg, value);
          else if (arg === "--fuzz-frames") fuzzFrames = parseNonNegativeInt(arg, value);
          else if (arg === "--seed") seed = parseNonNegativeInt(arg, value);
          else if (arg === "--fuzz-max-steps") fuzzMaxSteps = parseNonNegativeInt(arg, value);
          else if (arg === "--sound-frames") soundFrames = parseNonNegativeInt(arg, value);
          else if (arg === "--max-songs") maxSongs = parseNonNegativeInt(arg, value);
          else if (arg === "--max-patch-tables") maxPatchTables = parseNonNegativeInt(arg, value);
          else outputPath = value;
        } else if (arg.startsWith("--")) {
          throw new Error(`unknown option ${arg}`);
        } else {
          throw new Error(`unexpected argument ${arg}`);
        }
      }
      const hasFuzzOnlyOption =
        iterations !== undefined || fuzzFrames !== undefined || seed !== undefined || fuzzMaxSteps !== undefined;
      if (noFuzz && hasFuzzOnlyOption) {
        throw new Error(
          "--no-fuzz cannot be combined with fuzz options (--iterations/--fuzz-frames/--seed/--fuzz-max-steps)",
        );
      }
      const traceOnly = soundFrames !== undefined || maxSongs !== undefined || maxPatchTables !== undefined;
      if (!soundTrace && traceOnly) {
        throw new Error("--sound-frames/--max-songs/--max-patch-tables require --sound-trace");
      }
      const rawOutput = outputPath ?? path.join("extracted", "corpus", "metrics.json");
      const absOutput = await resolveExtractedOutputPath(rawOutput);
      if (!/\.json$/i.test(absOutput)) throw new Error("--output must end with .json");

      const entries: CorpusMetricsEntry[] = [];
      const ids = new Set<string>();
      const addEntry = (entry: CorpusMetricsEntry): void => {
        if (ids.has(entry.id)) throw new Error(`duplicate corpus metrics entry id: ${entry.id}`);
        ids.add(entry.id);
        entries.push(entry);
      };
      const resolveWorkspaceInputPath = async (value: string, label: string): Promise<string> => {
        if (path.isAbsolute(value)) return resolveExistingInsideWorkspace(value, label);
        try {
          return await resolveExistingInsideWorkspace(value, label);
        } catch {
          const workspaceCandidate = path.resolve(getWorkspaceRoot(), value);
          return await resolveExistingInsideWorkspace(workspaceCandidate, label);
        }
      };
      const makeUniqueId = (baseValue: string): string => {
        const cleaned = baseValue
          .replace(/[^A-Za-z0-9._-]+/g, "-")
          .replace(/^[^A-Za-z0-9]+/, "")
          .replace(/[^A-Za-z0-9]+$/, "");
        const base = cleaned.length > 0 ? cleaned : "rom";
        let candidate = base;
        let suffix = 2;
        while (ids.has(candidate)) candidate = `${base}-${suffix++}`;
        return candidate;
      };
      if (manifestPath !== undefined) {
        const absManifest = await resolveWorkspaceInputPath(manifestPath, "--manifest");
        let parsedManifest: unknown;
        try {
          parsedManifest = JSON.parse(fs.readFileSync(absManifest, "utf8"));
        } catch (error) {
          throw new Error(`failed to parse --manifest JSON: ${error instanceof Error ? error.message : String(error)}`);
        }
        const manifest = parseCorpusManifest(parsedManifest);
        for (const manifestEntry of manifest.entries) {
          if (ids.has(manifestEntry.id)) throw new Error(`duplicate corpus metrics entry id: ${manifestEntry.id}`);
          const baseEntry = corpusEntryFromManifest(manifestEntry);
          if (baseEntry.kind === "synthetic") {
            addEntry({
              id: baseEntry.id,
              ...(baseEntry.title !== undefined ? { title: baseEntry.title } : {}),
              kind: "synthetic",
              ...(baseEntry.rom !== undefined ? { rom: baseEntry.rom } : {}),
            });
            continue;
          }
          const kind = baseEntry.kind as CorpusMetricsKind;
          try {
            const absRom = await resolveExistingInsideWorkspace(
              path.resolve(getWorkspaceRoot(), baseEntry.romPath ?? ""),
              "ROM path",
            );
            const rom = fs.readFileSync(absRom);
            addEntry({
              id: baseEntry.id,
              ...(baseEntry.title !== undefined ? { title: baseEntry.title } : {}),
              kind,
              ...(baseEntry.romPath !== undefined ? { romPath: baseEntry.romPath } : {}),
              rom,
            });
          } catch (error) {
            addEntry({
              id: baseEntry.id,
              ...(baseEntry.title !== undefined ? { title: baseEntry.title } : {}),
              kind,
              ...(baseEntry.romPath !== undefined ? { romPath: baseEntry.romPath } : {}),
              loadError: error instanceof Error ? error.message : String(error),
            });
          }
        }
      }
      if (includeLocal) {
        const romExt = /\.(gen|bin|md|smd)$/i;
        const walk = (dir: string): string[] => {
          if (!fs.existsSync(dir)) return [];
          const found: string[] = [];
          const children = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
          for (const child of children) {
            if (child.name.startsWith(".")) continue;
            const full = path.join(dir, child.name);
            if (child.isDirectory()) found.push(...walk(full));
            else if (child.isFile() && romExt.test(child.name)) found.push(full);
          }
          return found;
        };
        for (const full of walk(path.join(getWorkspaceRoot(), "roms"))) {
          const rel = formatWorkspacePath(full);
          const id = makeUniqueId(`local-${rel.replace(/\.[^.]+$/, "")}`);
          try {
            const absRom = await resolveExistingInsideWorkspace(full, "ROM path");
            const rom = fs.readFileSync(absRom);
            addEntry({ id, kind: "local", romPath: rel, rom });
          } catch (error) {
            addEntry({
              id,
              kind: "local",
              romPath: rel,
              loadError: error instanceof Error ? error.message : String(error),
            });
          }
        }
      }
      for (const romArg of romArgs) {
        const absRom = await resolveWorkspaceInputPath(romArg, "ROM path");
        const rel = formatWorkspacePath(absRom);
        const id = makeUniqueId(`rom-${path.basename(rel).replace(/\.[^.]+$/, "")}`);
        try {
          const rom = fs.readFileSync(absRom);
          addEntry({ id, kind: "local", romPath: rel, rom });
        } catch (error) {
          addEntry({
            id,
            kind: "local",
            romPath: rel,
            loadError: error instanceof Error ? error.message : String(error),
          });
        }
      }
      if (includeSynthetic) {
        // Синтетика здесь только источник ROM-байтов; кадры/ввод записи не используются,
        // поэтому frames команды (VDP) не передаём (иначе frames=1 падает на menu-gameplay).
        for (const synthetic of buildSyntheticCorpusEntries()) {
          addEntry({
            id: synthetic.id,
            ...(synthetic.title !== undefined ? { title: synthetic.title } : {}),
            kind: "synthetic",
            ...(synthetic.rom !== undefined ? { rom: synthetic.rom } : {}),
          });
        }
      }
      if (entries.length === 0) throw new Error("no corpus metrics entries selected");
      const fuzzOptions = noFuzz
        ? false
        : {
            ...(iterations !== undefined ? { iterations } : {}),
            ...(fuzzFrames !== undefined ? { frames: fuzzFrames } : {}),
            ...(seed !== undefined ? { seed } : {}),
            ...(fuzzMaxSteps !== undefined ? { maxStepsPerRun: fuzzMaxSteps } : {}),
          };
      const report = await runCorpusMetrics({
        entries,
        ...(frames !== undefined ? { frames } : {}),
        region,
        fuzz: fuzzOptions,
        soundTrace,
        ...(soundFrames !== undefined ? { soundFrames } : {}),
        ...(maxSongs !== undefined ? { maxSongs } : {}),
        ...(maxPatchTables !== undefined ? { maxPatchTables } : {}),
      });

      fs.mkdirSync(path.dirname(absOutput), { recursive: true });
      fs.writeFileSync(absOutput, stringifyCorpusMetricsReport(report), "utf8");

      const s = report.summary;
      console.log(
        `Corpus metrics: ${s.total} ROM(s) — analyzed ${s.analyzed}, failed ${s.failed} (synthetic ${s.byKind.synthetic}, homebrew ${s.byKind.homebrew}, local ${s.byKind.local})`,
      );
      console.log(
        `Code: functions ${s.code.functionCount}, instructions ${s.code.instructionCount}, code bytes ${s.code.codeBytes}, fuzz instruction coverage ${(s.code.instructionCoverageRatio * 100).toFixed(1)}%, function coverage ${(s.code.functionCoverageRatio * 100).toFixed(1)}%`,
      );
      console.log(
        `Data: tables ${s.data.tableCount}, texts ${s.data.textCount}, rules ${s.data.ruleCount}, parsed ${s.data.parsedDataBytes}/${s.data.nonCodeBytes} non-code bytes (data share ${(s.data.dataShareRatio * 100).toFixed(1)}%, accounted ${(s.data.accountedByteRatio * 100).toFixed(1)}%)`,
      );
      console.log(
        `Sound: driver known in ${s.sound.driverKnownEntries}/${s.analyzed}, songs ${s.sound.songCount}, patch tables ${s.sound.patchTableCount}; Graphics: scenes ${s.graphics.scenes}, sprites ${s.graphics.spriteFrames}, animations ${s.graphics.animations}, levels ${s.graphics.levels}`,
      );
      console.log(
        `AutoConfig: sections derived ${s.autoconfig.derivedSections}/partial ${s.autoconfig.partialSections}/not-derived ${s.autoconfig.notDerivedSections}`,
      );
      console.log(
        `Gaps: ${s.gaps.uniqueGapCount} unique, total ${s.gaps.totalCount}, entries with gaps ${s.gaps.entriesWithGaps}; top: ${
          report.gaps
            .slice(0, 6)
            .map((gap) => `${gap.code} (${gap.entryCount} ROM, ${gap.count})`)
            .join(", ") || "none"
        }`,
      );
      for (const warning of report.warnings) console.log(`Warning: ${warning}`);
      console.log(`Corpus metrics saved: workspace/${formatWorkspacePath(absOutput)}`);
    } catch (error) {
      console.error(`Corpus metrics failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    }
    return;
  }

  if (command === "code-map") {
    try {
      const args = process.argv.slice(3);
      let romArg: string | undefined;
      let outputPath: string | undefined;
      let noFuzz = false;
      let iterations: number | undefined;
      let frames: number | undefined;
      let seed: number | undefined;
      let maxSteps: number | undefined;
      let maxFunctions: number | undefined;
      let region: "ntsc" | "pal" = "ntsc";
      for (let index = 0; index < args.length; index++) {
        const arg = args[index];
        if (arg === "--no-fuzz") {
          noFuzz = true;
        } else if (
          arg === "--iterations" ||
          arg === "--frames" ||
          arg === "--seed" ||
          arg === "--max-steps" ||
          arg === "--max-functions" ||
          arg === "--region"
        ) {
          const value = args[++index];
          if (value === undefined || value.trim().length === 0) {
            throw new Error(`${arg} requires a non-empty value`);
          }
          const trimmed = value.trim();
          if (arg === "--region") {
            if (trimmed !== "ntsc" && trimmed !== "pal") throw new Error("--region must be 'ntsc' or 'pal'");
            region = trimmed;
          } else if (!/^\d+$/.test(trimmed)) {
            throw new Error(`${arg} must be a non-negative integer`);
          } else if (arg === "--iterations") iterations = Number(trimmed);
          else if (arg === "--frames") frames = Number(trimmed);
          else if (arg === "--seed") seed = Number(trimmed);
          else if (arg === "--max-steps") maxSteps = Number(trimmed);
          else if (arg === "--max-functions") maxFunctions = Number(trimmed);
        } else if (arg.startsWith("--")) {
          throw new Error(`unknown option ${arg}`);
        } else if (romArg === undefined) {
          romArg = arg;
        } else if (outputPath === undefined) {
          outputPath = arg;
        } else {
          throw new Error(`unexpected argument ${arg}`);
        }
      }
      if (romArg === undefined) throw new Error("ROM path is required");
      const absRom = await resolveExistingInsideWorkspace(romArg, "ROM path");
      const rom = fs.readFileSync(absRom);
      const defaultGame = slugifyGameName(path.basename(absRom, path.extname(absRom)));
      const rawOutput = outputPath ?? path.join("extracted", defaultGame, "analysis", "code_map.json");
      const absOutput = await resolveExtractedOutputPath(rawOutput);
      if (!/\.json$/i.test(absOutput)) throw new Error("output path must end with .json");
      const report = analyzeRomCodeMap(rom, {
        ...(maxFunctions !== undefined ? { maxFunctions } : {}),
        fuzz: noFuzz
          ? false
          : {
              ...(iterations !== undefined ? { iterations } : {}),
              ...(frames !== undefined ? { frames } : {}),
              ...(seed !== undefined ? { seed } : {}),
              ...(maxSteps !== undefined ? { maxStepsPerRun: maxSteps } : {}),
              region,
            },
      });
      fs.mkdirSync(path.dirname(absOutput), { recursive: true });
      fs.writeFileSync(absOutput, `${JSON.stringify(report, null, 2)}\n`, "utf8");
      const codeVectorCount = report.vectors.filter((vector) => vector.isCodeTarget).length;
      console.log(`Code map saved: workspace/${formatWorkspacePath(absOutput)}`);
      console.log(
        `Vectors: ${report.vectors.length} (${codeVectorCount} code target(s)), entry points: ${report.entryPoints.length}`,
      );
      console.log(
        `Functions: ${report.coverage.functionCount}, instructions: ${report.coverage.instructionCount}, direct calls: ${report.coverage.directCallCount}, indirect calls: ${report.coverage.indirectCallCount} (resolved ${report.coverage.resolvedIndirectCallCount}), jump tables: ${report.coverage.jumpTableCount}, data refs: ${report.coverage.dataReferenceCount}`,
      );
      console.log(
        report.fuzz.enabled
          ? `Fuzz: ${report.fuzz.runs.length} run(s), frames ${report.fuzz.frames}, seed ${report.fuzz.seed}, executed instructions ${report.coverage.fuzzExecutedInstructions}, discovered entry points ${report.coverage.fuzzDiscoveredEntryPoints}, functions reached ${report.coverage.functionsReachedByFuzz}/${report.coverage.functionCount}`
          : "Fuzz: disabled",
      );
      for (const fn of report.functions) {
        const names = fn.nameCandidates
          .map((candidate) => `${candidate.name} (${candidate.confidence})`)
          .join(", ");
        console.log(
          `  ${fn.key}: ${fn.hexAddress}..${fn.hexEndAddress}, ${fn.instructionCount} instr, sources: ${fn.entrySources.join("+")}${
            names ? `, names: ${names}` : ""
          }`,
        );
      }
      for (const warning of report.warnings) console.log(`Warning: ${warning}`);
    } catch (error) {
      console.error(`Code map failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    }
    return;
  }

  if (command === "mutability-markup") {
    try {
      const args = process.argv.slice(3);
      let romArg: string | undefined;
      let outputPath: string | undefined;
      let gameConfigPath: string | undefined;
      let gameplayPath: string | undefined;
      let id: string | undefined;
      let name: string | undefined;
      let noTrace = false;
      let iterations: number | undefined;
      let frames: number | undefined;
      let seed: number | undefined;
      let maxSteps: number | undefined;
      let maxTraceRecords: number | undefined;
      let maxFunctions: number | undefined;
      let maxBindings: number | undefined;
      let maxEvents: number | undefined;
      let maxHooks: number | undefined;
      let region: "ntsc" | "pal" = "ntsc";
      let regionSpecified = false;
      const valueOptions = new Set([
        "--game-config",
        "--gameplay",
        "--id",
        "--name",
        "--iterations",
        "--frames",
        "--seed",
        "--max-steps",
        "--max-trace-records",
        "--max-functions",
        "--max-bindings",
        "--max-events",
        "--max-hooks",
        "--region",
      ]);
      const intOptions = new Set([
        "--iterations",
        "--frames",
        "--seed",
        "--max-steps",
        "--max-trace-records",
        "--max-functions",
        "--max-bindings",
        "--max-events",
        "--max-hooks",
      ]);
      for (let index = 0; index < args.length; index++) {
        const arg = args[index];
        if (arg === "--no-trace") {
          noTrace = true;
        } else if (valueOptions.has(arg)) {
          const value = args[++index];
          if (value === undefined || value.trim().length === 0) {
            throw new Error(`${arg} requires a non-empty value`);
          }
          const trimmed = value.trim();
          if (arg === "--game-config") gameConfigPath = trimmed;
          else if (arg === "--gameplay") gameplayPath = trimmed;
          else if (arg === "--id") id = trimmed;
          else if (arg === "--name") name = trimmed;
          else if (arg === "--region") {
            if (trimmed !== "ntsc" && trimmed !== "pal") throw new Error("--region must be 'ntsc' or 'pal'");
            region = trimmed;
            regionSpecified = true;
          } else if (intOptions.has(arg)) {
            if (!/^\d+$/.test(trimmed)) throw new Error(`${arg} must be a non-negative integer`);
            const parsed = Number(trimmed);
            if (arg === "--iterations") iterations = parsed;
            else if (arg === "--frames") frames = parsed;
            else if (arg === "--seed") seed = parsed;
            else if (arg === "--max-steps") maxSteps = parsed;
            else if (arg === "--max-trace-records") maxTraceRecords = parsed;
            else if (arg === "--max-functions") maxFunctions = parsed;
            else if (arg === "--max-bindings") maxBindings = parsed;
            else if (arg === "--max-events") maxEvents = parsed;
            else if (arg === "--max-hooks") maxHooks = parsed;
          }
        } else if (arg.startsWith("--")) {
          throw new Error(`unknown option ${arg}`);
        } else if (romArg === undefined) {
          romArg = arg;
        } else if (outputPath === undefined) {
          outputPath = arg;
        } else {
          throw new Error(`unexpected argument ${arg}`);
        }
      }
      if (romArg === undefined) throw new Error("ROM path is required");
      if (id !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id)) {
        throw new Error("--id must be a simple identifier");
      }
      const absRom = await resolveExistingInsideWorkspace(romArg, "ROM path");
      const defaultGame = slugifyGameName(path.basename(absRom, path.extname(absRom)));
      const rawOutput = outputPath ?? path.join("extracted", defaultGame, "analysis", "mutability_markup.json");
      const absOutput = await resolveExtractedOutputPath(rawOutput);
      if (!/\.json$/i.test(absOutput)) throw new Error("output path must end with .json");
      const hasTraceOnlyOption =
        iterations !== undefined ||
        frames !== undefined ||
        seed !== undefined ||
        maxSteps !== undefined ||
        maxTraceRecords !== undefined ||
        regionSpecified;
      if (noTrace && hasTraceOnlyOption) {
        throw new Error(
          "--no-trace cannot be combined with trace options (--iterations/--frames/--seed/--max-steps/--max-trace-records/--region)",
        );
      }
      let config: unknown;
      if (gameConfigPath !== undefined) {
        const absConfig = await resolveExistingInsideWorkspace(gameConfigPath, "game config path");
        config = JSON.parse(fs.readFileSync(absConfig, "utf-8")) as unknown;
      }
      let gameplayAsset: unknown;
      if (gameplayPath !== undefined) {
        const absGameplay = await resolveExistingInsideWorkspace(gameplayPath, "gameplay path");
        gameplayAsset = JSON.parse(fs.readFileSync(absGameplay, "utf-8")) as unknown;
      }
      const report = analyzeRomMutabilityMarkup(fs.readFileSync(absRom), {
        ...(id !== undefined ? { id } : {}),
        ...(name !== undefined ? { name } : {}),
        ...(config !== undefined ? { config } : {}),
        ...(gameplayAsset !== undefined ? { gameplay: gameplayAsset } : {}),
        trace: noTrace
          ? false
          : {
              ...(iterations !== undefined ? { iterations } : {}),
              ...(frames !== undefined ? { frames } : {}),
              ...(seed !== undefined ? { seed } : {}),
              ...(maxSteps !== undefined ? { maxStepsPerRun: maxSteps } : {}),
              ...(maxTraceRecords !== undefined ? { maxMemoryRecords: maxTraceRecords } : {}),
              region,
            },
        limits: {
          ...(maxFunctions !== undefined ? { maxFunctions } : {}),
          ...(maxBindings !== undefined ? { maxBindings } : {}),
          ...(maxEvents !== undefined ? { maxEvents } : {}),
          ...(maxHooks !== undefined ? { maxHooks } : {}),
        },
      });
      fs.mkdirSync(path.dirname(absOutput), { recursive: true });
      fs.writeFileSync(absOutput, `${JSON.stringify(report, null, 2)}\n`, "utf8");
      console.log(`Mutability markup saved: workspace/${formatWorkspacePath(absOutput)}`);
      console.log(
        `Mode: ${report.mode}, entities: ${report.summary.entities}, functions: ${report.summary.functions} (named ${report.summary.namedFunctions}, trace-reached ${report.summary.traceReachedFunctions}), memory bindings: ${report.summary.memoryBindings}/${report.summary.bindings}, events: ${report.summary.events}, hooks: ${report.summary.hooks}`,
      );
      console.log(
        report.sources.trace.enabled
          ? `Trace: ${report.sources.trace.runs.length} run(s), frames ${report.sources.trace.frames}, RAM reads ${report.sources.trace.ramReads}, writes ${report.sources.trace.ramWrites}, unique addresses ${report.sources.trace.uniqueRamAddresses}, truncated runs ${report.sources.trace.truncatedRuns}`
          : "Trace: disabled",
      );
      for (const warning of report.warnings) console.log(`Warning: ${warning}`);
    } catch (error) {
      console.error(`Mutability markup failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    }
    return;
  }

  if (command === "lift-ir") {
    try {
      const args = process.argv.slice(3);
      let romArg: string | undefined;
      let outputPath: string | undefined;
      let gameConfigPath: string | undefined;
      let gameplayPath: string | undefined;
      let markupPath: string | undefined;
      let codeMapPath: string | undefined;
      let linkedPath: string | undefined;
      let id: string | undefined;
      let maxFunctions: number | undefined;
      let noRamDiscovery = false;
      const valueOptions = new Set([
        "--game-config",
        "--gameplay",
        "--markup",
        "--code-map",
        "--linked",
        "--id",
        "--max-functions",
      ]);
      for (let index = 0; index < args.length; index++) {
        const arg = args[index];
        if (arg === "--no-ram-discovery") {
          noRamDiscovery = true;
        } else if (valueOptions.has(arg)) {
          const value = args[++index];
          if (value === undefined || value.trim().length === 0) {
            throw new Error(`${arg} requires a non-empty value`);
          }
          const trimmed = value.trim();
          if (arg === "--game-config") gameConfigPath = trimmed;
          else if (arg === "--gameplay") gameplayPath = trimmed;
          else if (arg === "--markup") markupPath = trimmed;
          else if (arg === "--code-map") codeMapPath = trimmed;
          else if (arg === "--linked") linkedPath = trimmed;
          else if (arg === "--id") id = trimmed;
          else if (arg === "--max-functions") {
            if (!/^\d+$/.test(trimmed)) throw new Error("--max-functions must be a positive integer");
            maxFunctions = Number(trimmed);
            if (maxFunctions < 1 || maxFunctions > 100_000) {
              throw new Error("--max-functions must be an integer in 1..100000");
            }
          }
        } else if (arg.startsWith("--")) {
          throw new Error(`unknown option ${arg}`);
        } else if (romArg === undefined) {
          romArg = arg;
        } else if (outputPath === undefined) {
          outputPath = arg;
        } else {
          throw new Error(`unexpected argument ${arg}`);
        }
      }
      if (romArg === undefined) throw new Error("ROM path is required");
      if (id !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id)) {
        throw new Error("--id must be a simple identifier");
      }
      const absRom = await resolveExistingInsideWorkspace(romArg, "ROM path");
      const defaultGame = id ?? slugifyGameName(path.basename(absRom, path.extname(absRom)));
      const rawOutput = outputPath ?? path.join("extracted", defaultGame, "lifted", "lifted-program.json");
      const readWorkspaceJson = async (rawPath: string, label: string): Promise<unknown> => {
        const abs = await resolveExistingInsideWorkspace(rawPath, label);
        return JSON.parse(fs.readFileSync(abs, "utf-8")) as unknown;
      };
      let config: unknown;
      if (gameConfigPath !== undefined) config = await readWorkspaceJson(gameConfigPath, "game config path");
      let gameplay: unknown;
      if (gameplayPath !== undefined) gameplay = await readWorkspaceJson(gameplayPath, "gameplay path");
      let markup: unknown;
      if (markupPath !== undefined) markup = await readWorkspaceJson(markupPath, "markup path");
      let codeMap: unknown;
      if (codeMapPath !== undefined) codeMap = await readWorkspaceJson(codeMapPath, "code-map path");
      let linked: M68kLinkedProgram | undefined;
      if (linkedPath !== undefined) {
        const abs = await resolveExistingInsideWorkspace(linkedPath, "linked program path");
        linked = parseM68kLinkedProgramJson(fs.readFileSync(abs, "utf-8"));
      }
      const report = liftM68kProgram(fs.readFileSync(absRom), {
        game: defaultGame,
        ...(config !== undefined ? { config } : {}),
        ...(gameplay !== undefined ? { gameplay } : {}),
        ...(markup !== undefined ? { markup } : {}),
        ...(codeMap !== undefined ? { codeMap } : {}),
        ...(linked !== undefined ? { linked } : {}),
        ...(linked === undefined && noRamDiscovery ? { linkOptions: { discoverRamCode: false } } : {}),
        ...(maxFunctions !== undefined ? { maxFunctions } : {}),
      });
      const written = await writeLiftedProgramArtifact(report, rawOutput);
      console.log(`Lifted program saved: workspace/${formatWorkspacePath(written.reportAbs)}`);
      console.log(
        `Subsystems: ${report.summary.subsystems} (${report.subsystems.map((s) => `${s.id}:${s.functionIds.length}`).join(", ")}), functions: ${report.summary.functions}, annotations: ${report.summary.annotations} (functions ${report.summary.annotatedFunctions}), lifted lines: ${report.summary.liftedLines}, unresolved calls: ${report.summary.unresolvedCalls}`,
      );
      console.log(
        `Files: ${report.files.map((file) => `${file.path} (${file.bytes} B)`).join(", ")}`,
      );
      for (const warning of report.warnings) console.log(`Warning: ${warning}`);
    } catch (error) {
      console.error(`Lift IR failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    }
    return;
  }

  if (command === "migrate-subsystems") {
    try {
      const args = process.argv.slice(3);
      let romArg: string | undefined;
      let liftedArg: string | undefined;
      let linkedPath: string | undefined;
      let outputPath: string | undefined;
      let id: string | undefined;
      let frames = 60;
      let region: "ntsc" | "pal" = "ntsc";
      let inputMasksPath: string | undefined;
      let audio = false;
      let maxSteps: number | undefined;
      let noRamDiscovery = false;
      let fallback = false;
      let skipCoverage = false;
      const valueOptions = new Set([
        "--linked",
        "--output",
        "--id",
        "--frames",
        "--region",
        "--input-masks",
        "--max-steps",
      ]);
      for (let index = 0; index < args.length; index++) {
        const arg = args[index]!;
        if (arg === "--audio") {
          audio = true;
        } else if (arg === "--no-ram-discovery") {
          noRamDiscovery = true;
        } else if (arg === "--fallback") {
          fallback = true;
        } else if (arg === "--skip-coverage") {
          skipCoverage = true;
        } else if (valueOptions.has(arg)) {
          const value = args[++index];
          if (value === undefined || value.trim().length === 0) {
            throw new Error(`${arg} requires a non-empty value`);
          }
          const trimmed = value.trim();
          if (arg === "--linked") linkedPath = trimmed;
          else if (arg === "--output") outputPath = trimmed;
          else if (arg === "--id") id = trimmed;
          else if (arg === "--region") {
            if (trimmed !== "ntsc" && trimmed !== "pal") throw new Error("--region must be 'ntsc' or 'pal'");
            region = trimmed;
          } else if (arg === "--input-masks") inputMasksPath = trimmed;
          else if (arg === "--frames") {
            if (!/^\d+$/.test(trimmed)) throw new Error("--frames must be a positive integer");
            frames = Number(trimmed);
            if (frames < 1 || frames > 600) throw new Error("--frames must be an integer in 1..600");
          } else if (arg === "--max-steps") {
            if (!/^\d+$/.test(trimmed)) throw new Error("--max-steps must be a positive integer");
            maxSteps = Number(trimmed);
            if (maxSteps < 1 || maxSteps > 100_000_000) {
              throw new Error("--max-steps must be an integer in 1..100000000");
            }
          }
        } else if (arg.startsWith("--")) {
          throw new Error(`unknown option ${arg}`);
        } else if (romArg === undefined) {
          romArg = arg;
        } else if (liftedArg === undefined) {
          liftedArg = arg;
        } else {
          throw new Error(`unexpected argument ${arg}`);
        }
      }
      if (romArg === undefined) throw new Error("ROM path is required");
      if (id !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id)) {
        throw new Error("--id must be a simple identifier");
      }
      if (linkedPath !== undefined && noRamDiscovery) {
        throw new Error("--no-ram-discovery is only used when linking the ROM (without --linked)");
      }
      const absRom = await resolveExistingInsideWorkspace(romArg, "ROM path");
      const rom = fs.readFileSync(absRom);
      const defaultGame = id ?? slugifyGameName(path.basename(absRom, path.extname(absRom)));
      const rawLiftedPath =
        liftedArg ?? path.join("extracted", defaultGame, "lifted", "lifted-program.json");
      const absLifted = await resolveExistingInsideWorkspace(rawLiftedPath, "lifted program path");
      let lifted: LiftedProgram;
      try {
        lifted = parseLiftedProgram(JSON.parse(fs.readFileSync(absLifted, "utf-8")) as unknown);
      } catch (error) {
        throw new Error(
          `lifted program is invalid: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      let linked: unknown;
      if (linkedPath !== undefined) {
        const absLinked = await resolveExistingInsideWorkspace(linkedPath, "linked program path");
        linked = parseM68kLinkedProgramJson(fs.readFileSync(absLinked, "utf-8"));
      }
      let inputMasks: number[] | undefined;
      if (inputMasksPath !== undefined) {
        const absMasks = await resolveExistingInsideWorkspace(inputMasksPath, "input masks path");
        let parsed: unknown;
        try {
          parsed = JSON.parse(fs.readFileSync(absMasks, "utf-8")) as unknown;
        } catch (error) {
          throw new Error(
            `input masks JSON parse error: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        if (!Array.isArray(parsed) || parsed.some((value) => typeof value !== "number")) {
          throw new Error("input masks file must contain a JSON array of integers");
        }
        inputMasks = parsed as number[];
      }
      const game = id ?? lifted.game ?? defaultGame;
      const report = migrateSubsystems({
        rom,
        lifted,
        ...(linked !== undefined ? { linked } : { linkOptions: noRamDiscovery ? { discoverRamCode: false } : {} }),
        game,
        frames,
        region,
        ...(inputMasks !== undefined ? { inputMasks } : {}),
        audio,
        ...(maxSteps !== undefined ? { maxSteps } : {}),
        fallback,
        requireCoverage: !skipCoverage,
      });
      const rawOutput =
        outputPath ?? path.join("extracted", game, "lifted", "subsystem-migration.json");
      const absOutput = await resolveExtractedOutputPath(rawOutput);
      if (!/\.json$/i.test(absOutput)) throw new Error("migration output path must end with .json");
      fs.mkdirSync(path.dirname(absOutput), { recursive: true });
      fs.writeFileSync(absOutput, stringifySubsystemMigration(report), "utf8");
      console.log(`Subsystem migration saved: workspace/${formatWorkspacePath(absOutput)}`);
      console.log(
        `Stages: ${report.stages.map((stage) => `${stage.subsystem}:${stage.status}(${stage.functions.length})`).join(", ")}`,
      );
      console.log(
        `Migration: migrated ${report.summary.migrated}/${report.summary.subsystems} stage(s), failed ${report.summary.failed}, pending ${report.summary.pending}, empty ${report.summary.empty}; functions migrated ${report.summary.functionsMigrated}/${report.summary.functionsTotal} (outside order ${report.summary.functionsOutsideOrder}), verified frames ${report.summary.verifiedFrames}`,
      );
      for (const stage of report.stages) {
        if (stage.status === "failed") {
          console.log(`Failed stage ${stage.subsystem}: ${stage.reason ?? stage.error ?? "verification failed"}`);
        }
      }
      for (const warning of report.warnings) console.log(`Warning: ${warning}`);
    } catch (error) {
      console.error(`Migrate subsystems failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    }
    return;
  }

  if (command === "recompile") {
    try {
      const args = process.argv.slice(3);
      let romArg: string | undefined;
      let addressArg: string | undefined;
      let countArg: string | undefined;
      let outputDir: string | undefined;
      let fromCodeMap = false;
      let linkProgram = false;
      let noRamDiscovery = false;
      let maxFunctions: number | undefined;
      let runFrames: number | undefined;
      let runRegion: "ntsc" | "pal" = "ntsc";
      let regionSpecified = false;
      let runVector = false;
      let noFallback = false;
      for (let index = 0; index < args.length; index++) {
        const arg = args[index];
        if (arg === "--from-code-map") {
          fromCodeMap = true;
        } else if (arg === "--link") {
          linkProgram = true;
        } else if (arg === "--no-ram-discovery") {
          noRamDiscovery = true;
        } else if (arg === "--vector") {
          runVector = true;
        } else if (arg === "--no-fallback") {
          noFallback = true;
        } else if (arg === "--run") {
          const value = args[++index];
          if (value === undefined || !/^\d+$/.test(value.trim())) {
            throw new Error("--run requires an integer frame count in 1..600");
          }
          runFrames = Number(value.trim());
          if (runFrames < 1 || runFrames > 600) throw new Error("--run requires an integer frame count in 1..600");
        } else if (arg === "--region") {
          const value = args[++index];
          if (value === undefined || (value.trim() !== "ntsc" && value.trim() !== "pal")) {
            throw new Error("--region must be 'ntsc' or 'pal'");
          }
          runRegion = value.trim() as "ntsc" | "pal";
          regionSpecified = true;
        } else if (arg === "--output") {
          const value = args[++index];
          if (value === undefined || value.trim().length === 0) throw new Error("--output requires a non-empty path");
          outputDir = value.trim();
        } else if (arg === "--max-functions") {
          const value = args[++index];
          if (value === undefined || !/^\d+$/.test(value.trim())) {
            throw new Error("--max-functions must be an integer in 1..2048");
          }
          maxFunctions = Number(value.trim());
          if (maxFunctions < 1 || maxFunctions > 2048) throw new Error("--max-functions must be an integer in 1..2048");
        } else if (arg.startsWith("--")) {
          throw new Error(`unknown option ${arg}`);
        } else if (romArg === undefined) romArg = arg;
        else if (addressArg === undefined) addressArg = arg;
        else if (countArg === undefined) countArg = arg;
        else throw new Error(`unexpected argument ${arg}`);
      }
      if (romArg === undefined) throw new Error("ROM path is required");
      const absRom = await resolveExistingInsideWorkspace(romArg, "ROM path");
      const rom = fs.readFileSync(absRom);
      const defaultGame = slugifyGameName(path.basename(absRom, path.extname(absRom)));
      const rawOutputDir = outputDir ?? path.join("extracted", defaultGame, "core");
      if (linkProgram) {
        if (fromCodeMap || addressArg !== undefined || countArg !== undefined) {
          throw new Error("address/instruction-count/--from-code-map are not used with --link");
        }
        if (runFrames === undefined && regionSpecified) {
          throw new Error("--region is only used with --run");
        }
        if (runFrames === undefined && runVector) {
          throw new Error("--vector is only used with --run");
        }
        if (runFrames === undefined && noFallback) {
          throw new Error("--no-fallback is only used with --run");
        }
        const linkOptions: M68kLinkProgramOptions = {
          ...(maxFunctions !== undefined ? { maxFunctions } : {}),
          ...(noRamDiscovery ? { discoverRamCode: false } : {}),
        };
        const linked = await writeLinkedCoreAot(rom, linkOptions, rawOutputDir, "recompile --link");
        if (runFrames !== undefined) {
          const hleCore = createM68kHleCoreFromWasm(loadM68kWasmModule(linked.wasm));
          const runResult = runM68kHle(rom, hleCore, {
            maxFrames: runFrames,
            maxSteps: Math.min(20_000_000, Math.max(100_000, runFrames * 250_000)),
            region: runRegion,
            sentinelReturn: false,
            exceptionMode: runVector ? "vector" : "halt",
            fallback: !noFallback,
            ramCodeRanges: linked.linked.functions
              .filter((fn) => fn.region === "ram")
              .map((fn) => ({ startAddress: fn.entryAddress, endAddress: fn.endAddress })),
          });
          const lastInterrupt = runResult.interrupts.at(-1);
          console.log(
            `HLE run: ${runResult.frames} frame(s), ${runResult.steps} step(s), ${runResult.cycles} cycle(s), stop=${runResult.stopReason}, halted=${runResult.halted}, interrupts=${runResult.interrupts.length}${lastInterrupt ? ` (last level ${lastInterrupt.level}, vector ${lastInterrupt.vector})` : ""}, exceptions=${runResult.exceptions.length}, region=${runRegion}`,
          );
          console.log(
            `HLE state: pc=0x${runResult.registers.pc.toString(16).padStart(6, "0")}, sr=0x${runResult.registers.sr.toString(16).padStart(4, "0")}, d0=0x${(runResult.registers.d[0] ?? 0).toString(16)}`,
          );
          console.log(
            `HLE fallback: used=${runResult.fallback.used}, instructions=${runResult.fallback.instructions}, reasons=${runResult.fallback.reasons.join("+") || "none"}, selfModifiedRam=${runResult.fallback.selfModifiedRam}`,
          );
          for (const warning of runResult.warnings) console.log(`Warning: ${warning}`);
        }
        return;
      }
      if (runFrames !== undefined) {
        throw new Error("--run is only used with --link");
      }
      if (regionSpecified) {
        throw new Error("--region is only used with --run");
      }
      if (noRamDiscovery) {
        throw new Error("--no-ram-discovery is only used with --link");
      }
      if (runVector) {
        throw new Error("--vector is only used with --link --run");
      }
      if (noFallback) {
        throw new Error("--no-fallback is only used with --link --run");
      }
      if (maxFunctions === undefined) maxFunctions = 16;
      let requests: NativeCoreFunctionRequest[];
      if (fromCodeMap) {
        if (addressArg !== undefined || countArg !== undefined) {
          throw new Error("address/instruction-count are not used with --from-code-map");
        }
        const map = analyzeRomCodeMap(rom, { fuzz: false, maxFunctions: Math.max(maxFunctions, 1) });
        requests = map.functions.slice(0, maxFunctions).map((fn, index) => ({
          id: `function:${fn.key ?? index}`,
          name: fn.nameCandidates[0]?.name ?? `sub_${fn.hexAddress.slice(2).toLowerCase()}`,
          address: parseAddress(fn.hexAddress, `functions[${index}].hexAddress`),
          instructionCount: Math.min(MAX_IR_INSTRUCTION_COUNT, Math.max(1, fn.instructionCount)),
        }));
        if (requests.length === 0) throw new Error("code-map returned no functions to compile");
      } else {
        let address: number;
        if (addressArg !== undefined) {
          address = parseAddress(addressArg, "address");
        } else {
          if (rom.length < 8) throw new Error("ROM is too small to read reset vector; pass address explicitly");
          address = (((rom[4] << 24) | (rom[5] << 16) | (rom[6] << 8) | rom[7]) >>> 0) >>> 0;
        }
        if (address < 2 || (address & 1) !== 0) {
          throw new Error("address must be an even 32-bit address >= 2");
        }
        if (address >= rom.length) {
          throw new Error(`address 0x${address.toString(16)} is outside ROM (${rom.length} bytes)`);
        }
        let instructionCount = 128;
        if (countArg !== undefined) {
          if (!/^\d+$/.test(countArg.trim())) throw new Error("instruction-count must be an integer");
          instructionCount = Number(countArg.trim());
          if (instructionCount < 1 || instructionCount > MAX_IR_INSTRUCTION_COUNT) {
            throw new Error(`instruction-count must be an integer in 1..${MAX_IR_INSTRUCTION_COUNT}`);
          }
        }
        requests = [
          {
            id: `entry:${address.toString(16).padStart(6, "0")}`,
            name: `sub_${address.toString(16).padStart(4, "0")}`,
            address,
            instructionCount,
          },
        ];
      }
      await writeNativeCoreAot(rom, requests, rawOutputDir, "recompile");
    } catch (error) {
      console.error(`Recompile failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    }
    return;
  }

  if (command === "equivalence") {
    try {
      const args = process.argv.slice(3);
      let romArg: string | undefined;
      let framesArg: string | undefined;
      let outputPath: string | undefined;
      const inputFiles: string[] = [];
      let noAudio = false;
      let noFuzz = false;
      let fuzzScenarios: number | undefined;
      let seed: number | undefined;
      let region: "ntsc" | "pal" = "ntsc";
      let maxSteps: number | undefined;
      let snapshotFrames: number[] | undefined;
      for (let index = 0; index < args.length; index++) {
        const arg = args[index];
        if (arg === "--no-audio") {
          noAudio = true;
        } else if (arg === "--no-fuzz") {
          noFuzz = true;
        } else if (arg === "--input") {
          const value = args[++index];
          if (value === undefined || value.trim().length === 0) throw new Error("--input requires a file path");
          inputFiles.push(value.trim());
        } else if (arg === "--output") {
          const value = args[++index];
          if (value === undefined || value.trim().length === 0) throw new Error("--output requires a non-empty path");
          outputPath = value.trim();
        } else if (arg === "--fuzz") {
          const value = args[++index];
          if (value === undefined || !/^\d+$/.test(value.trim())) {
            throw new Error(`--fuzz must be an integer in 1..${MAX_EQUIVALENCE_FUZZ_SCENARIOS}`);
          }
          fuzzScenarios = Number(value.trim());
          if (fuzzScenarios < 1 || fuzzScenarios > MAX_EQUIVALENCE_FUZZ_SCENARIOS) {
            throw new Error(`--fuzz must be an integer in 1..${MAX_EQUIVALENCE_FUZZ_SCENARIOS}`);
          }
        } else if (arg === "--seed") {
          const value = args[++index];
          if (value === undefined || !/^\d+$/.test(value.trim())) {
            throw new Error("--seed must be an integer in 0..4294967295");
          }
          seed = Number(value.trim());
          if (seed > 0xffffffff) throw new Error("--seed must be an integer in 0..4294967295");
        } else if (arg === "--max-steps") {
          const value = args[++index];
          if (value === undefined || !/^\d+$/.test(value.trim())) {
            throw new Error(`--max-steps must be an integer in 1..${MAX_EQUIVALENCE_MAX_STEPS}`);
          }
          maxSteps = Number(value.trim());
          if (maxSteps < 1 || maxSteps > MAX_EQUIVALENCE_MAX_STEPS) {
            throw new Error(`--max-steps must be an integer in 1..${MAX_EQUIVALENCE_MAX_STEPS}`);
          }
        } else if (arg === "--region") {
          const value = args[++index];
          if (value === undefined || (value.trim() !== "ntsc" && value.trim() !== "pal")) {
            throw new Error("--region must be 'ntsc' or 'pal'");
          }
          region = value.trim() as "ntsc" | "pal";
        } else if (arg === "--snapshot") {
          const value = args[++index];
          if (value === undefined || value.trim().length === 0) {
            throw new Error("--snapshot requires a comma-separated list of frame numbers");
          }
          const parts = value.trim().split(",");
          const parsed: number[] = [];
          for (const part of parts) {
            if (!/^\d+$/.test(part.trim())) {
              throw new Error("--snapshot requires a comma-separated list of frame numbers");
            }
            parsed.push(Number(part.trim()));
          }
          snapshotFrames = parsed;
        } else if (arg.startsWith("--")) {
          throw new Error(`unknown option ${arg}`);
        } else if (romArg === undefined) {
          romArg = arg;
        } else if (framesArg === undefined) {
          framesArg = arg;
        } else {
          throw new Error(`unexpected argument ${arg}`);
        }
      }
      if (romArg === undefined) throw new Error("ROM path is required");
      if (framesArg !== undefined && !/^\d+$/.test(framesArg.trim())) {
        throw new Error(`frames must be an integer in 1..${MAX_EQUIVALENCE_FRAMES}`);
      }
      const frames = framesArg === undefined ? DEFAULT_EQUIVALENCE_FRAMES : Number(framesArg.trim());
      if (!Number.isInteger(frames) || frames < 1 || frames > MAX_EQUIVALENCE_FRAMES) {
        throw new Error(`frames must be an integer in 1..${MAX_EQUIVALENCE_FRAMES}`);
      }
      if (noFuzz && (fuzzScenarios !== undefined || seed !== undefined)) {
        throw new Error("--fuzz/--seed are not used with --no-fuzz");
      }
      const absRom = await resolveExistingInsideWorkspace(romArg, "ROM path");
      const rom = fs.readFileSync(absRom);
      const scripts: EquivalenceScriptInput[] = [];
      for (const [index, file] of inputFiles.entries()) {
        const absInput = await resolveExistingInsideWorkspace(file, "input path");
        let parsedInput: unknown;
        try {
          parsedInput = JSON.parse(fs.readFileSync(absInput, "utf8"));
        } catch (error) {
          throw new Error(
            `Failed to read input script ${file}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        const safeName =
          path
            .basename(absInput, path.extname(absInput))
            .replace(/[^A-Za-z0-9._-]+/g, "_")
            .replace(/^_+|_+$/g, "")
            .slice(0, 60) || "input";
        scripts.push({ id: `script-${index + 1}-${safeName}`, input: parsedInput });
      }
      const defaultGame = slugifyGameName(path.basename(absRom, path.extname(absRom)));
      const rawOutput = outputPath ?? path.join("extracted", defaultGame, "analysis", "equivalence.json");
      const absOutput = await resolveExtractedOutputPath(rawOutput);
      if (!/\.json$/i.test(absOutput)) throw new Error("output path must end with .json");
      const report = await runEquivalenceBench({
        rom,
        frames,
        region,
        scripts,
        fuzz: noFuzz
          ? false
          : {
              ...(fuzzScenarios !== undefined ? { scenarios: fuzzScenarios } : {}),
              ...(seed !== undefined ? { seed } : {}),
            },
        ...(snapshotFrames !== undefined ? { snapshotFrames } : {}),
        includeAudio: !noAudio,
        ...(maxSteps !== undefined ? { maxSteps } : {}),
      });
      fs.mkdirSync(path.dirname(absOutput), { recursive: true });
      fs.writeFileSync(absOutput, `${JSON.stringify(report, null, 2)}\n`, "utf8");
      const summary = report.summary;
      console.log(`Equivalence report saved: workspace/${formatWorkspacePath(absOutput)}`);
      console.log(
        `Scenarios: ${summary.scenarios} (equivalent ${summary.equivalent}, partial ${summary.partial}, divergent ${summary.divergent}); frames ${summary.framesMatched}/${summary.framesCompared} (${(summary.frameMatchRatio * 100).toFixed(2)}%), RAM ${summary.ramSnapshotsMatched}/${summary.ramSnapshotsCompared} (${(summary.ramMatchRatio * 100).toFixed(2)}%), audio ${summary.audioEqual}/${summary.audioCompared}, fallback ${summary.fallbackScenarios} scenario(s)/${summary.fallbackInstructions} instruction(s)`,
      );
      for (const scenario of report.scenarios) {
        console.log(
          `  ${scenario.id} [${scenario.kind}${scenario.seed !== null ? ` seed=${scenario.seed}` : ""}]: ${scenario.verdict}, frames ${scenario.frames.matched}/${scenario.frames.compared}, RAM ${scenario.ram.matched}/${scenario.ram.compared}, stop=${scenario.execution.stopReason}${scenario.mismatches.length > 0 ? `, mismatches: ${scenario.mismatches.join(",")}` : ""}`,
        );
      }
      for (const warning of report.warnings) console.log(`Warning: ${warning}`);
    } catch (error) {
      console.error(`Equivalence failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    }
    return;
  }

  if (command === "data-map") {
    try {
      const args = process.argv.slice(3);
      let romArg: string | undefined;
      let outputPath: string | undefined;
      let noFuzz = false;
      let iterations: number | undefined;
      let frames: number | undefined;
      let seed: number | undefined;
      let maxSteps: number | undefined;
      let maxTables: number | undefined;
      let maxTexts: number | undefined;
      let maxRules: number | undefined;
      let minTextLength: number | undefined;
      let region: "ntsc" | "pal" = "ntsc";
      const intOptions = new Set([
        "--iterations",
        "--frames",
        "--seed",
        "--max-steps",
        "--max-tables",
        "--max-texts",
        "--max-rules",
        "--min-text-length",
      ]);
      for (let index = 0; index < args.length; index++) {
        const arg = args[index];
        if (arg === "--no-fuzz") {
          noFuzz = true;
        } else if (arg === "--region" || intOptions.has(arg)) {
          const value = args[++index];
          if (value === undefined || value.trim().length === 0) {
            throw new Error(`${arg} requires a non-empty value`);
          }
          const trimmed = value.trim();
          if (arg === "--region") {
            if (trimmed !== "ntsc" && trimmed !== "pal") {
              throw new Error("--region must be 'ntsc' or 'pal'");
            }
            region = trimmed;
          } else {
            if (!/^\d+$/.test(trimmed)) {
              throw new Error(`${arg} must be a non-negative integer`);
            }
            const parsed = Number(trimmed);
            if (arg === "--iterations") iterations = parsed;
            else if (arg === "--frames") frames = parsed;
            else if (arg === "--seed") seed = parsed;
            else if (arg === "--max-steps") maxSteps = parsed;
            else if (arg === "--max-tables") maxTables = parsed;
            else if (arg === "--max-texts") maxTexts = parsed;
            else if (arg === "--max-rules") maxRules = parsed;
            else if (arg === "--min-text-length") minTextLength = parsed;
          }
        } else if (arg.startsWith("--")) {
          throw new Error(`unknown option ${arg}`);
        } else if (romArg === undefined) {
          romArg = arg;
        } else if (outputPath === undefined) {
          outputPath = arg;
        } else {
          throw new Error(`unexpected argument ${arg}`);
        }
      }
      if (romArg === undefined) throw new Error("ROM path is required");
      const absRom = await resolveExistingInsideWorkspace(romArg, "ROM path");
      const defaultGame = slugifyGameName(path.basename(absRom, path.extname(absRom)));
      const rawOutput = outputPath ?? path.join("extracted", defaultGame, "analysis", "data_map.json");
      const absOutput = await resolveExtractedOutputPath(rawOutput);
      if (!/\.json$/i.test(absOutput)) throw new Error("output path must end with .json");
      const rom = fs.readFileSync(absRom);
      const hasFuzzOnlyOption =
        iterations !== undefined ||
        frames !== undefined ||
        seed !== undefined ||
        maxSteps !== undefined;
      if (noFuzz && (hasFuzzOnlyOption || region !== "ntsc")) {
        throw new Error("--no-fuzz cannot be combined with fuzz options (--iterations/--frames/--seed/--max-steps/--region)");
      }
      const report = analyzeRomDataMap(rom, {
        ...(maxTables !== undefined ? { maxTables } : {}),
        ...(maxTexts !== undefined ? { maxTexts } : {}),
        ...(maxRules !== undefined ? { maxRules } : {}),
        ...(minTextLength !== undefined ? { minTextLength } : {}),
        fuzz: noFuzz
          ? false
          : {
              ...(iterations !== undefined ? { iterations } : {}),
              ...(frames !== undefined ? { frames } : {}),
              ...(seed !== undefined ? { seed } : {}),
              ...(maxSteps !== undefined ? { maxStepsPerRun: maxSteps } : {}),
              region,
            },
      });
      fs.mkdirSync(path.dirname(absOutput), { recursive: true });
      fs.writeFileSync(absOutput, `${JSON.stringify(report, null, 2)}\n`, "utf8");
      console.log(`Data map saved: workspace/${formatWorkspacePath(absOutput)}`);
      console.log(
        `Tables: ${report.summary.tableCount} (data ${report.summary.dataTableCount}, record ${report.summary.recordTableCount}, pointer ${report.summary.pointerTableCount}, lookup ${report.summary.lookupTableCount}), texts: ${report.summary.textCount}, rules: ${report.summary.ruleCount} (read-context ${report.summary.ruleReadContextCount})`,
      );
      console.log(
        `Reads: ${report.summary.runtimeRomReads} runtime ROM read(s), ${report.summary.runtimeRomReadAddresses} address(es), ${report.summary.runtimeRomReadSites} site(s)`,
      );
      console.log(
        report.fuzz.enabled
          ? `Fuzz: ${report.fuzz.runs.length} run(s), frames ${report.fuzz.frames}, seed ${report.fuzz.seed}, max records ${report.fuzz.maxMemoryRecords}`
          : "Fuzz: disabled",
      );
      for (const table of report.tables) {
        console.log(
          `  ${table.id}: ${table.hexAddress}..${table.hexEndAddress}, ${table.elementCount} x ${table.elementSize} (stride ${table.recordStride}), ${table.role}, reads ${table.readPattern.runtimeReads}, refs ${table.references.length}, confidence ${table.confidence}`,
        );
      }
      for (const text of report.texts) {
        console.log(
          `  ${text.id}: ${text.hexAddress}, ${JSON.stringify(text.text)}, confidence ${text.confidence}`,
        );
      }
      for (const rule of report.rules) {
        console.log(
          `  ${rule.id}: ${rule.hexValue} (${rule.signedValue}), ${rule.role}, occurrences ${rule.occurrenceCount}, read-context ${rule.readContextCount}, confidence ${rule.confidence}`,
        );
      }
      for (const warning of report.warnings) console.log(`Warning: ${warning}`);
    } catch (error) {
      console.error(`Data map failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    }
    return;
  }

  if (command === "generate-rules") {
    try {
      const args = process.argv.slice(3);
      let romArg: string | undefined;
      let outputPath: string | undefined;
      let gameConfigPath: string | undefined;
      let gameplayPath: string | undefined;
      let markupPath: string | undefined;
      let liftedPath: string | undefined;
      let codeMapPath: string | undefined;
      let dataMapPath: string | undefined;
      let id: string | undefined;
      let maxTables: number | undefined;
      let maxConstants: number | undefined;
      let maxEntities: number | undefined;
      let maxEntryPoints: number | undefined;
      const valueOptions = new Set([
        "--game-config",
        "--gameplay",
        "--markup",
        "--lifted",
        "--code-map",
        "--data-map",
        "--id",
        "--max-tables",
        "--max-constants",
        "--max-entities",
        "--max-entry-points",
      ]);
      const parsePositiveInt = (raw: string, label: string): number => {
        const value = Number(raw);
        if (!Number.isInteger(value) || value < 1) throw new Error(`${label} must be a positive integer`);
        return value;
      };
      for (let i = 0; i < args.length; i++) {
        const arg = args[i]!;
        if (arg.startsWith("--")) {
          if (!valueOptions.has(arg)) throw new Error(`unknown option ${arg}`);
          const value = args[i + 1];
          if (value === undefined || value.startsWith("--")) throw new Error(`option ${arg} requires a value`);
          i++;
          if (arg === "--game-config") gameConfigPath = value;
          else if (arg === "--gameplay") gameplayPath = value;
          else if (arg === "--markup") markupPath = value;
          else if (arg === "--lifted") liftedPath = value;
          else if (arg === "--code-map") codeMapPath = value;
          else if (arg === "--data-map") dataMapPath = value;
          else if (arg === "--id") id = value;
          else if (arg === "--max-tables") maxTables = parsePositiveInt(value, "--max-tables");
          else if (arg === "--max-constants") maxConstants = parsePositiveInt(value, "--max-constants");
          else if (arg === "--max-entities") maxEntities = parsePositiveInt(value, "--max-entities");
          else if (arg === "--max-entry-points") maxEntryPoints = parsePositiveInt(value, "--max-entry-points");
        } else if (romArg === undefined) {
          romArg = arg;
        } else if (outputPath === undefined) {
          outputPath = arg;
        } else {
          throw new Error(`unexpected argument ${arg}`);
        }
      }
      if (!romArg) throw new Error("ROM path is required");
      if (id !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id)) {
        throw new Error("--id must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$");
      }
      const absRom = await resolveExistingInsideWorkspace(romArg, "ROM path");
      const rom = fs.readFileSync(absRom);
      const defaultGame = id ?? slugifyGameName(path.basename(absRom, path.extname(absRom)));
      const readWorkspaceJson = async (rawPath: string | undefined, label: string): Promise<unknown> => {
        if (rawPath === undefined) return undefined;
        const abs = await resolveExistingInsideWorkspace(rawPath, label);
        try {
          return JSON.parse(fs.readFileSync(abs, "utf-8")) as unknown;
        } catch (error) {
          throw new Error(`${label} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
        }
      };
      const [config, gameplay, markup, lifted, codeMap, dataMap] = await Promise.all([
        readWorkspaceJson(gameConfigPath, "game config path"),
        readWorkspaceJson(gameplayPath, "gameplay path"),
        readWorkspaceJson(markupPath, "markup path"),
        readWorkspaceJson(liftedPath, "lifted path"),
        readWorkspaceJson(codeMapPath, "code-map path"),
        readWorkspaceJson(dataMapPath, "data-map path"),
      ]);
      const rawOutput =
        outputPath ?? path.join("extracted", defaultGame, "gameplay", "generated-rules.json");
      const absOutput = await resolveExtractedOutputPath(rawOutput);
      if (!/\.json$/i.test(absOutput)) throw new Error("generate-rules output path must end with .json");
      if (path.basename(absOutput).toLowerCase() === "gameplay.json") {
        throw new Error("generate-rules output path must not be gameplay.json; choose a report file name");
      }
      const rawGameplayOutput = path.join(path.dirname(rawOutput), "gameplay.json");
      const absGameplayOutput = await resolveExtractedOutputPath(rawGameplayOutput);
      if (!/\.json$/i.test(absGameplayOutput)) {
        throw new Error("generated gameplay output path must end with .json");
      }
      const report = generateRules(rom, {
        game: defaultGame,
        ...(config !== undefined ? { config } : {}),
        ...(gameplay !== undefined ? { gameplay } : {}),
        ...(markup !== undefined ? { markup } : {}),
        ...(lifted !== undefined ? { lifted } : {}),
        ...(codeMap !== undefined ? { codeMap } : {}),
        ...(dataMap !== undefined ? { dataMap } : {}),
        limits: {
          ...(maxTables !== undefined ? { maxTables } : {}),
          ...(maxConstants !== undefined ? { maxConstants } : {}),
          ...(maxEntities !== undefined ? { maxEntities } : {}),
          ...(maxEntryPoints !== undefined ? { maxEntryPoints } : {}),
        },
      });
      fs.mkdirSync(path.dirname(absOutput), { recursive: true });
      fs.writeFileSync(absOutput, `${JSON.stringify(report, null, 2)}\n`, "utf8");
      fs.mkdirSync(path.dirname(absGameplayOutput), { recursive: true });
      fs.writeFileSync(absGameplayOutput, `${JSON.stringify(report.gameplay, null, 2)}\n`, "utf8");
      console.log(`Generated rules saved: workspace/${formatWorkspacePath(absOutput)}`);
      console.log(`Generated gameplay saved: workspace/${formatWorkspacePath(absGameplayOutput)}`);
      console.log(
        `Rules: ${report.summary.rules}, data: ${report.summary.data} (entities ${report.summary.entities}, placements ${report.summary.placements}, tables ${report.summary.tables}, constants ${report.summary.constants}, entry points ${report.summary.entryPoints}), confidence H/M/L ${report.summary.highConfidence}/${report.summary.mediumConfidence}/${report.summary.lowConfidence}`,
      );
      for (const warning of report.warnings) console.log(`Warning: ${warning}`);
    } catch (error) {
      console.error(`Generate rules failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    }
    return;
  }

  if (command === "semantic-coverage") {
    try {
      const args = process.argv.slice(3);
      let romArg: string | undefined;
      let liftedArg: string | undefined;
      let migrationPath: string | undefined;
      let retellingsPath: string | undefined;
      let previousPath: string | undefined;
      let outputPath: string | undefined;
      let id: string | undefined;
      let version: string | undefined;
      let resetHistory = false;
      const valueOptions = new Set([
        "--migration",
        "--retellings",
        "--previous",
        "--output",
        "--id",
        "--version",
      ]);
      for (let index = 0; index < args.length; index++) {
        const arg = args[index]!;
        if (arg === "--reset-history") {
          resetHistory = true;
        } else if (arg.startsWith("--")) {
          if (!valueOptions.has(arg)) throw new Error(`unknown option ${arg}`);
          const value = args[index + 1];
          if (value === undefined || value.startsWith("--")) throw new Error(`option ${arg} requires a value`);
          index++;
          if (arg === "--migration") migrationPath = value;
          else if (arg === "--retellings") retellingsPath = value;
          else if (arg === "--previous") previousPath = value;
          else if (arg === "--output") outputPath = value;
          else if (arg === "--id") id = value;
          else if (arg === "--version") version = value;
        } else if (romArg === undefined) {
          romArg = arg;
        } else if (liftedArg === undefined) {
          liftedArg = arg;
        } else {
          throw new Error(`unexpected argument ${arg}`);
        }
      }
      if (romArg === undefined) throw new Error("ROM path is required");
      if (id !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id)) {
        throw new Error("--id must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$");
      }
      if (version !== undefined) {
        if (version.length > 64) throw new Error("--version must be at most 64 characters");
        if (!/^[A-Za-z0-9][A-Za-z0-9._+-]*$/.test(version)) {
          throw new Error("--version must match ^[A-Za-z0-9][A-Za-z0-9._+-]*$");
        }
      }
      if (resetHistory && previousPath !== undefined) {
        throw new Error("--reset-history cannot be combined with --previous");
      }
      const absRom = await resolveExistingInsideWorkspace(romArg, "ROM path");
      const rom = fs.readFileSync(absRom);
      const defaultGame = id ?? slugifyGameName(path.basename(absRom, path.extname(absRom)));
      const resolveInputPath = async (value: string, label: string): Promise<string> => {
        if (path.isAbsolute(value)) return resolveExistingInsideWorkspace(value, label);
        try {
          return await resolveExistingInsideWorkspace(value, label);
        } catch {
          return await resolveExistingInsideWorkspace(path.resolve(getWorkspaceRoot(), value), label);
        }
      };
      const rawLiftedPath =
        liftedArg ?? path.join("extracted", defaultGame, "lifted", "lifted-program.json");
      const absLifted = await resolveInputPath(rawLiftedPath, "lifted program path");
      let lifted: LiftedProgram;
      try {
        lifted = parseLiftedProgram(JSON.parse(fs.readFileSync(absLifted, "utf-8")) as unknown);
      } catch (error) {
        throw new Error(`lifted program is invalid: ${error instanceof Error ? error.message : String(error)}`);
      }
      const romSha = crypto.createHash("sha256").update(rom).digest("hex");
      if (lifted.rom.size !== rom.length || lifted.rom.sha256 !== romSha) {
        throw new Error("ROM does not match lifted-program rom metadata");
      }
      const game = id ?? lifted.game ?? defaultGame;
      const readWorkspaceJson = async (rawPath: string | undefined, label: string): Promise<unknown> => {
        if (rawPath === undefined) return undefined;
        const abs = await resolveInputPath(rawPath, label);
        try {
          return JSON.parse(fs.readFileSync(abs, "utf-8")) as unknown;
        } catch (error) {
          throw new Error(`${label} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
        }
      };
      const [migrationRaw, retellingsRaw] = await Promise.all([
        readWorkspaceJson(migrationPath, "migration path"),
        readWorkspaceJson(retellingsPath, "retellings path"),
      ]);
      const migration = migrationRaw;
      const retellings = retellingsRaw;
      const rawOutput =
        outputPath ?? path.join("extracted", game, "analysis", "semantic-coverage.json");
      const absOutput = await resolveExtractedOutputPath(rawOutput);
      if (!/\.json$/i.test(absOutput)) throw new Error("semantic-coverage output path must end with .json");
      let previous: ReturnType<typeof parseSemanticCoverageJson> | undefined;
      if (!resetHistory) {
        if (previousPath !== undefined) {
          const absPrevious = await resolveInputPath(previousPath, "previous coverage path");
          try {
            previous = parseSemanticCoverageJson(fs.readFileSync(absPrevious, "utf-8"));
          } catch (error) {
            throw new Error(`previous semantic-coverage report is invalid: ${error instanceof Error ? error.message : String(error)}`);
          }
        } else if (fs.existsSync(absOutput)) {
          try {
            previous = parseSemanticCoverageJson(fs.readFileSync(absOutput, "utf-8"));
          } catch (error) {
            throw new Error(
              `existing semantic-coverage report is invalid: ${error instanceof Error ? error.message : String(error)} (use --reset-history to ignore it)`,
            );
          }
        }
      }
      const report = computeSemanticCoverage({
        lifted,
        game,
        ...(migration !== undefined ? { migration } : {}),
        ...(retellings !== undefined ? { retellings } : {}),
        ...(previous !== undefined ? { previous } : {}),
        ...(version !== undefined ? { version } : {}),
      });
      fs.mkdirSync(path.dirname(absOutput), { recursive: true });
      fs.writeFileSync(absOutput, stringifySemanticCoverage(report), "utf8");
      console.log(`Semantic coverage saved: workspace/${formatWorkspacePath(absOutput)}`);
      const percent = (report.summary.share * 100).toFixed(2);
      console.log(
        `Semantic coverage v${report.version}: retold ${report.summary.retoldFunctions}/${report.summary.functions} functions, ${report.summary.retoldInstructions}/${report.summary.instructions} instructions, share ${percent}%${report.summary.complete ? " (complete)" : ""}`,
      );
      console.log(
        `Growth: ${report.summary.previousVersion ?? "baseline"} -> ${report.summary.currentVersion}, delta share ${report.summary.growth.deltaShare >= 0 ? "+" : ""}${report.summary.growth.deltaShare}, delta retold instructions ${report.summary.growth.deltaRetoldInstructions >= 0 ? "+" : ""}${report.summary.growth.deltaRetoldInstructions}; history ${report.summary.historyEntries}`,
      );
      for (const warning of report.warnings) console.log(`Warning: ${warning}`);
    } catch (error) {
      console.error(`Semantic coverage failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    }
    return;
  }

  if (command === "sound-map") {
    try {
      const args = process.argv.slice(3);
      let romArg: string | undefined;
      let outputPath: string | undefined;
      let frames: number | undefined;
      let maxSteps: number | undefined;
      let maxSongs: number | undefined;
      let maxPatchTables: number | undefined;
      let musicTicks: number | undefined;
      let sfxTicks: number | undefined;
      let sampleRate: number | undefined;
      let maxTraceAddresses: number | undefined;
      let region: "ntsc" | "pal" = "ntsc";
      let noTrace = false;
      const intOptions = new Set([
        "--frames",
        "--max-steps",
        "--max-songs",
        "--max-patch-tables",
        "--music-ticks",
        "--sfx-ticks",
        "--sample-rate",
        "--max-trace-addresses",
      ]);
      for (let index = 0; index < args.length; index++) {
        const arg = args[index];
        if (arg === "--no-trace") {
          noTrace = true;
        } else if (arg === "--region" || intOptions.has(arg)) {
          const value = args[++index];
          if (value === undefined || value.trim().length === 0) {
            throw new Error(`${arg} requires a non-empty value`);
          }
          const trimmed = value.trim();
          if (arg === "--region") {
            if (trimmed !== "ntsc" && trimmed !== "pal") {
              throw new Error("--region must be 'ntsc' or 'pal'");
            }
            region = trimmed;
          } else {
            if (!/^\d+$/.test(trimmed)) {
              throw new Error(`${arg} must be a non-negative integer`);
            }
            const parsed = Number(trimmed);
            if (arg === "--frames") frames = parsed;
            else if (arg === "--max-steps") maxSteps = parsed;
            else if (arg === "--max-songs") maxSongs = parsed;
            else if (arg === "--max-patch-tables") maxPatchTables = parsed;
            else if (arg === "--music-ticks") musicTicks = parsed;
            else if (arg === "--sfx-ticks") sfxTicks = parsed;
            else if (arg === "--sample-rate") sampleRate = parsed;
            else if (arg === "--max-trace-addresses") maxTraceAddresses = parsed;
          }
        } else if (arg.startsWith("--")) {
          throw new Error(`unknown option ${arg}`);
        } else if (romArg === undefined) {
          romArg = arg;
        } else if (outputPath === undefined) {
          outputPath = arg;
        } else {
          throw new Error(`unexpected argument ${arg}`);
        }
      }
      if (romArg === undefined) throw new Error("ROM path is required");
      const hasTraceOnlyOption =
        frames !== undefined ||
        maxSteps !== undefined ||
        sampleRate !== undefined ||
        maxTraceAddresses !== undefined ||
        region !== "ntsc";
      if (noTrace && hasTraceOnlyOption) {
        throw new Error(
          "--no-trace cannot be combined with trace options (--frames/--max-steps/--sample-rate/--max-trace-addresses/--region)",
        );
      }
      const absRom = await resolveExistingInsideWorkspace(romArg, "ROM path");
      const rom = fs.readFileSync(absRom);
      const analysis = analyzeRomSoundMap(rom, {
        ...(frames !== undefined ? { frames } : {}),
        ...(maxSteps !== undefined ? { maxSteps } : {}),
        ...(maxSongs !== undefined ? { maxSongs } : {}),
        ...(maxPatchTables !== undefined ? { maxPatchTables } : {}),
        ...(musicTicks !== undefined ? { musicDurationTicks: musicTicks } : {}),
        ...(sfxTicks !== undefined ? { sfxDurationTicks: sfxTicks } : {}),
        ...(sampleRate !== undefined ? { audioSampleRate: sampleRate } : {}),
        ...(maxTraceAddresses !== undefined ? { maxTraceAddresses } : {}),
        ...(region !== "ntsc" ? { region } : {}),
        ...(noTrace ? { trace: false } : {}),
      });
      const defaultGame = slugifyGameName(path.basename(absRom, path.extname(absRom)));
      const rawOutput = outputPath ?? path.join("extracted", defaultGame, "sounds", "sound_map.json");
      const absOutput = await resolveExtractedOutputPath(rawOutput);
      if (!/\.json$/i.test(absOutput)) throw new Error("output path must end with .json");
      fs.mkdirSync(path.dirname(absOutput), { recursive: true });
      for (const artifact of analysis.artifacts) {
        const target = path.join(path.dirname(absOutput), ...artifact.path.split("/"));
        const absTarget = await resolveExtractedOutputPath(target);
        fs.mkdirSync(path.dirname(absTarget), { recursive: true });
        fs.writeFileSync(absTarget, artifact.bytes);
      }
      fs.writeFileSync(absOutput, `${JSON.stringify(analysis.report, null, 2)}\n`, "utf8");
      const { report } = analysis;
      console.log(`Sound map saved: workspace/${formatWorkspacePath(absOutput)}`);
      console.log(
        `Driver: ${report.driver.driver} (${report.driver.confidence})${report.driver.hexRomAddress ? `, image ${report.driver.hexRomAddress}` : ""}`,
      );
      console.log(
        `Trace: frames ${report.trace.frames}, stop ${report.trace.stopReason}, Z80 ROM reads ${report.trace.z80RomReads} (${report.trace.uniqueRomReadAddresses} address(es)), YM writes ${report.trace.ymRegisterWrites}, PSG writes ${report.trace.psgWrites}, audio ${report.audio.silent ? "silent" : `peak ${report.audio.peak}`}`,
      );
      console.log(
        `Songs: ${report.summary.songCount} (music ${report.summary.musicSongCount}, sfx ${report.summary.sfxSongCount}), patch tables: ${report.summary.patchTableCount} (FM ${report.summary.fmTableCount}, PSG ${report.summary.psgTableCount}, DAC ${report.summary.dacTableCount}, DAC samples ${report.summary.dacSampleCount})`,
      );
      console.log(
        `Artifacts: ${report.summary.artifactCount} (MIDI ${report.summary.midiArtifactCount}, WAV ${report.summary.wavArtifactCount})`,
      );
      for (const song of report.songs) {
        console.log(
          `  ${song.id}: ${song.kind}, bank ${song.hexBankAddress}, tracks ${song.trackCount}, notes ${song.noteCount}, ${song.durationTicks} tick(s), confidence ${song.confidence}${song.midiArtifact ? ` -> ${song.midiArtifact}` : ""}`,
        );
      }
      for (const table of report.patchTables) {
        console.log(
          `  ${table.id}: ${table.kind}, ${table.recordCount} record(s), confidence ${table.confidence}`,
        );
      }
      for (const warning of report.warnings) console.log(`Warning: ${warning}`);
    } catch (error) {
      console.error(`Sound map failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    }
    return;
  }

  if (command === "autoconfig") {
    try {
      const args = process.argv.slice(3);
      let romArg: string | undefined;
      let outputPath: string | undefined;
      let manualPath: string | undefined;
      let id: string | undefined;
      let name: string | undefined;
      let region: "ntsc" | "pal" = "ntsc";
      let regionSet = false;
      let noFuzz = false;
      let soundTrace = false;
      let noTrace = false;
      let frames: number | undefined;
      let soundFrames: number | undefined;
      let iterations: number | undefined;
      let fuzzFrames: number | undefined;
      let seed: number | undefined;
      let fuzzMaxSteps: number | undefined;
      let maxFunctions: number | undefined;
      let maxTables: number | undefined;
      let maxTexts: number | undefined;
      let maxRules: number | undefined;
      let maxSongs: number | undefined;
      let maxPatchTables: number | undefined;
      let musicTicks: number | undefined;
      let sfxTicks: number | undefined;
      let sampleRate: number | undefined;
      let maxTraceAddresses: number | undefined;
      let maxScenes: number | undefined;
      let maxSpriteFrames: number | undefined;
      let maxAnimations: number | undefined;
      let maxLevels: number | undefined;
      let maxAnimationFrames: number | undefined;
      let sheetWidth: number | undefined;
      let vdpMaxSteps: number | undefined;
      let maxDiffEntries: number | undefined;
      const valueOptions = new Set([
        "--manual",
        "--id",
        "--name",
        "--region",
        "--frames",
        "--sound-frames",
        "--iterations",
        "--fuzz-frames",
        "--seed",
        "--fuzz-max-steps",
        "--max-functions",
        "--max-tables",
        "--max-texts",
        "--max-rules",
        "--max-songs",
        "--max-patch-tables",
        "--music-ticks",
        "--sfx-ticks",
        "--sample-rate",
        "--max-trace-addresses",
        "--max-scenes",
        "--max-sprite-frames",
        "--max-animations",
        "--max-levels",
        "--max-animation-frames",
        "--sheet-width",
        "--vdp-max-steps",
        "--max-diff-entries",
      ]);
      const stringOptions = new Set(["--manual", "--id", "--name", "--region"]);
      for (let index = 0; index < args.length; index++) {
        const arg = args[index];
        if (arg === "--no-fuzz") {
          noFuzz = true;
        } else if (arg === "--sound-trace") {
          soundTrace = true;
        } else if (arg === "--no-trace") {
          noTrace = true;
        } else if (valueOptions.has(arg)) {
          const value = args[++index];
          if (value === undefined || value.trim().length === 0) {
            throw new Error(`${arg} requires a non-empty value`);
          }
          const trimmed = value.trim();
          if (arg === "--manual") manualPath = trimmed;
          else if (arg === "--id") id = trimmed;
          else if (arg === "--name") name = trimmed;
          else if (arg === "--region") {
            if (trimmed !== "ntsc" && trimmed !== "pal") throw new Error("--region must be 'ntsc' or 'pal'");
            region = trimmed;
            regionSet = true;
          } else {
            if (!stringOptions.has(arg) && !/^\d+$/.test(trimmed)) {
              throw new Error(`${arg} must be a non-negative integer`);
            }
            const parsed = Number(trimmed);
            if (arg === "--frames") frames = parsed;
            else if (arg === "--sound-frames") soundFrames = parsed;
            else if (arg === "--iterations") iterations = parsed;
            else if (arg === "--fuzz-frames") fuzzFrames = parsed;
            else if (arg === "--seed") seed = parsed;
            else if (arg === "--fuzz-max-steps") fuzzMaxSteps = parsed;
            else if (arg === "--max-functions") maxFunctions = parsed;
            else if (arg === "--max-tables") maxTables = parsed;
            else if (arg === "--max-texts") maxTexts = parsed;
            else if (arg === "--max-rules") maxRules = parsed;
            else if (arg === "--max-songs") maxSongs = parsed;
            else if (arg === "--max-patch-tables") maxPatchTables = parsed;
            else if (arg === "--music-ticks") musicTicks = parsed;
            else if (arg === "--sfx-ticks") sfxTicks = parsed;
            else if (arg === "--sample-rate") sampleRate = parsed;
            else if (arg === "--max-trace-addresses") maxTraceAddresses = parsed;
            else if (arg === "--max-scenes") maxScenes = parsed;
            else if (arg === "--max-sprite-frames") maxSpriteFrames = parsed;
            else if (arg === "--max-animations") maxAnimations = parsed;
            else if (arg === "--max-levels") maxLevels = parsed;
            else if (arg === "--max-animation-frames") maxAnimationFrames = parsed;
            else if (arg === "--sheet-width") sheetWidth = parsed;
            else if (arg === "--vdp-max-steps") vdpMaxSteps = parsed;
            else if (arg === "--max-diff-entries") maxDiffEntries = parsed;
          }
        } else if (arg.startsWith("--")) {
          throw new Error(`unknown option ${arg}`);
        } else if (romArg === undefined) {
          romArg = arg;
        } else if (outputPath === undefined) {
          outputPath = arg;
        } else {
          throw new Error(`unexpected argument ${arg}`);
        }
      }
      if (romArg === undefined) throw new Error("ROM path is required");
      if (soundTrace && noTrace) throw new Error("--sound-trace cannot be combined with --no-trace");
      const hasFuzzOnlyOption =
        iterations !== undefined ||
        fuzzFrames !== undefined ||
        seed !== undefined ||
        fuzzMaxSteps !== undefined;
      if (noFuzz && hasFuzzOnlyOption) {
        throw new Error(
          "--no-fuzz cannot be combined with fuzz options (--iterations/--fuzz-frames/--seed/--fuzz-max-steps)",
        );
      }
      const traceOnly =
        soundFrames !== undefined || sampleRate !== undefined || maxTraceAddresses !== undefined;
      if (!soundTrace && traceOnly) {
        throw new Error(
          "--sound-frames/--sample-rate/--max-trace-addresses require --sound-trace",
        );
      }
      if (noTrace && traceOnly) {
        throw new Error("--no-trace cannot be combined with --sound-frames/--sample-rate/--max-trace-addresses");
      }
      const resolvedRegion = regionSet ? region : undefined;
      const fuzzOptions = noFuzz
        ? undefined
        : {
            ...(iterations !== undefined ? { iterations } : { iterations: 2 }),
            ...(fuzzFrames !== undefined ? { frames: fuzzFrames } : { frames: 4 }),
            ...(seed !== undefined ? { seed } : {}),
            ...(fuzzMaxSteps !== undefined ? { maxStepsPerRun: fuzzMaxSteps } : {}),
            ...(resolvedRegion !== undefined ? { region: resolvedRegion } : {}),
          };
      let manualConfig: unknown;
      if (manualPath !== undefined) {
        const absManual = await resolveExistingInsideWorkspace(manualPath, "manual config path");
        try {
          manualConfig = JSON.parse(fs.readFileSync(absManual, "utf8")) as unknown;
        } catch (error) {
          throw new Error(
            `manual config JSON parse failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      const absRom = await resolveExistingInsideWorkspace(romArg, "ROM path");
      const rom = fs.readFileSync(absRom);
      const defaultGame = slugifyGameName(path.basename(absRom, path.extname(absRom)));
      const rawOutput = outputPath ?? path.join("extracted", defaultGame, "analysis", "autoconfig.json");
      const absOutput = await resolveExtractedOutputPath(rawOutput);
      if (!/\.json$/i.test(absOutput)) throw new Error("output path must end with .json");

      const report = analyzeRomAutoConfig(rom, {
        ...(id !== undefined ? { id } : {}),
        ...(name !== undefined ? { name } : {}),
        ...(manualConfig !== undefined ? { manualConfig } : {}),
        codeMap: {
          ...(maxFunctions !== undefined ? { maxFunctions } : {}),
          fuzz: noFuzz ? false : fuzzOptions,
        },
        dataMap: {
          ...(maxTables !== undefined ? { maxTables } : {}),
          ...(maxTexts !== undefined ? { maxTexts } : {}),
          ...(maxRules !== undefined ? { maxRules } : {}),
          fuzz: noFuzz ? false : fuzzOptions,
        },
        soundMap: {
          ...(resolvedRegion !== undefined ? { region: resolvedRegion } : {}),
          ...(soundTrace ? { trace: true } : {}),
          ...(soundFrames !== undefined ? { frames: soundFrames } : {}),
          ...(maxSongs !== undefined ? { maxSongs } : {}),
          ...(maxPatchTables !== undefined ? { maxPatchTables } : {}),
          ...(musicTicks !== undefined ? { musicDurationTicks: musicTicks } : {}),
          ...(sfxTicks !== undefined ? { sfxDurationTicks: sfxTicks } : {}),
          ...(sampleRate !== undefined ? { audioSampleRate: sampleRate } : {}),
          ...(maxTraceAddresses !== undefined ? { maxTraceAddresses } : {}),
        },
        vdpAssets: {
          ...(frames !== undefined ? { frames } : {}),
          ...(resolvedRegion !== undefined ? { region: resolvedRegion } : {}),
          ...(maxScenes !== undefined ? { maxScenes } : {}),
          ...(maxSpriteFrames !== undefined ? { maxSpriteFrames } : {}),
          ...(maxAnimations !== undefined ? { maxAnimations } : {}),
          ...(maxLevels !== undefined ? { maxLevels } : {}),
          ...(maxAnimationFrames !== undefined ? { maxAnimationFrames } : {}),
          ...(sheetWidth !== undefined ? { sheetWidth } : {}),
          ...(vdpMaxSteps !== undefined ? { maxSteps: vdpMaxSteps } : {}),
        },
        limits: {
          ...(maxFunctions !== undefined ? { maxDraftFunctions: maxFunctions } : {}),
          ...(maxDiffEntries !== undefined ? { maxDiffEntries } : {}),
        },
      });

      fs.mkdirSync(path.dirname(absOutput), { recursive: true });
      fs.writeFileSync(absOutput, `${JSON.stringify(report, null, 2)}\n`, "utf8");

      console.log(`Auto config saved: workspace/${formatWorkspacePath(absOutput)}`);
      console.log(`Identity: ${report.draft.id} — ${report.draft.name} (confidence ${report.confidence})`);
      console.log(
        `Driver: ${report.sources.soundMap.driver.driver} (${report.sources.soundMap.driver.confidence})${
          report.sources.soundMap.driver.romAddress ? `, image ${report.sources.soundMap.driver.romAddress}` : ""
        }`,
      );
      console.log(
        `Generated: functions ${report.summary.generatedFunctions}, tables ${report.summary.generatedTables}, songs ${report.summary.generatedSongs}, patch tables ${report.summary.generatedPatchTables}, VDP scenes ${report.summary.vdpScenes}/sprites ${report.summary.vdpSprites}/animations ${report.summary.vdpAnimations}/levels ${report.summary.vdpLevels}`,
      );
      console.log(
        `Evidence: ${report.evidence.length} field(s), sections derived ${report.summary.derivedSections}/partial ${report.summary.partialSections}/not-derived ${report.summary.notDerivedSections}`,
      );
      if (report.diff) {
        const d = report.diff.summary;
        console.log(
          `Diff: fields match ${d.matchedFields}/mismatch ${d.mismatchedFields}/auto-only ${d.autoOnlyFields}/manual-only ${d.manualOnlyFields}; entries match ${d.matchedEntries}/mismatch ${d.mismatchedEntries}/auto-only ${d.autoOnlyEntries}/manual-only ${d.manualOnlyEntries}; ratio ${d.matchRatio}`,
        );
        if (report.diff.manualOnlySections.length > 0) {
          console.log(
            `Diff manual-only sections: ${report.diff.manualOnlySections.map((gap) => gap.path).join(", ")}`,
          );
        }
      }
      for (const warning of report.warnings) console.log(`Warning: ${warning}`);
    } catch (error) {
      console.error(`Auto config failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    }
    return;
  }

  if (command === "extract-vdp-assets") {
    try {
      const args = process.argv.slice(3);
      let romArg: string | undefined;
      let outputPath: string | undefined;
      let frames: number | undefined;
      let maxSteps: number | undefined;
      let tracePath: string | undefined;
      let region: "ntsc" | "pal" = "ntsc";
      let regionSpecified = false;
      let maxScenes: number | undefined;
      let maxSpriteFrames: number | undefined;
      let maxAnimations: number | undefined;
      let maxLevels: number | undefined;
      let maxAnimationFrames: number | undefined;
      let sheetWidth: number | undefined;
      const intOptions = new Set([
        "--frames",
        "--max-steps",
        "--max-scenes",
        "--max-sprite-frames",
        "--max-animations",
        "--max-levels",
        "--max-animation-frames",
        "--sheet-width",
      ]);
      for (let index = 0; index < args.length; index++) {
        const arg = args[index];
        if (arg === "--region" || arg === "--trace" || intOptions.has(arg)) {
          const value = args[++index];
          if (value === undefined || value.trim().length === 0) {
            throw new Error(`${arg} requires a non-empty value`);
          }
          const trimmed = value.trim();
          if (arg === "--region") {
            if (trimmed !== "ntsc" && trimmed !== "pal") throw new Error("--region must be 'ntsc' or 'pal'");
            region = trimmed;
            regionSpecified = true;
          } else if (arg === "--trace") {
            tracePath = trimmed;
          } else {
            if (!/^\d+$/.test(trimmed)) throw new Error(`${arg} must be a non-negative integer`);
            const parsed = Number(trimmed);
            if (arg === "--frames") frames = parsed;
            else if (arg === "--max-steps") maxSteps = parsed;
            else if (arg === "--max-scenes") maxScenes = parsed;
            else if (arg === "--max-sprite-frames") maxSpriteFrames = parsed;
            else if (arg === "--max-animations") maxAnimations = parsed;
            else if (arg === "--max-levels") maxLevels = parsed;
            else if (arg === "--max-animation-frames") maxAnimationFrames = parsed;
            else if (arg === "--sheet-width") sheetWidth = parsed;
          }
        } else if (arg.startsWith("--")) {
          throw new Error(`unknown option ${arg}`);
        } else if (romArg === undefined) {
          romArg = arg;
        } else if (outputPath === undefined) {
          outputPath = arg;
        } else {
          throw new Error(`unexpected argument ${arg}`);
        }
      }
      if (romArg === undefined) throw new Error("ROM path is required");
      if (tracePath !== undefined && (frames !== undefined || maxSteps !== undefined)) {
        throw new Error("--frames/--max-steps cannot be used with --trace");
      }
      if (tracePath !== undefined && regionSpecified) {
        throw new Error("--region cannot be used with --trace");
      }
      const defaultGame = slugifyGameName(path.basename(romArg, path.extname(romArg)));
      const rawOutput = outputPath ?? path.join("extracted", defaultGame, "vdp", "vdp_assets.json");
      const absOutput = await resolveExtractedOutputPath(rawOutput);
      if (!/\.json$/i.test(absOutput)) throw new Error("output path must end with .json");
      const resolveWorkspaceInput = async (value: string, label: string): Promise<string> => {
        if (path.isAbsolute(value)) return resolveExistingInsideWorkspace(value, label);
        try {
          return await resolveExistingInsideWorkspace(value, label);
        } catch {
          const candidate = path.resolve(getWorkspaceRoot(), value);
          return await resolveExistingInsideWorkspace(candidate, label);
        }
      };
      const absRom = await resolveWorkspaceInput(romArg, "ROM path");
      const rom = fs.readFileSync(absRom);
      const assetOptions = {
        ...(maxScenes !== undefined ? { maxScenes } : {}),
        ...(maxSpriteFrames !== undefined ? { maxSpriteFrames } : {}),
        ...(maxAnimations !== undefined ? { maxAnimations } : {}),
        ...(maxLevels !== undefined ? { maxLevels } : {}),
        ...(maxAnimationFrames !== undefined ? { maxAnimationFrames } : {}),
        ...(sheetWidth !== undefined ? { sheetWidth } : {}),
      };
      let analysis;
      if (tracePath !== undefined) {
        const absTrace = await resolveWorkspaceInput(tracePath, "--trace");
        let trace;
        try {
          trace = parseHardwareTraceJson(fs.readFileSync(absTrace, "utf8"));
        } catch (error) {
          throw new Error(`invalid --trace HardwareTrace: ${error instanceof Error ? error.message : String(error)}`);
        }
        const romSha = crypto.createHash("sha256").update(rom).digest("hex");
        if (rom.length !== trace.rom.size || romSha !== trace.rom.sha256) {
          throw new Error("ROM does not match --trace (size or sha256 mismatch)");
        }
        analysis = analyzeVdpTraceAssets(trace, { ...assetOptions, mode: "trace" });
      } else {
        analysis = extractVdpAssetsFromRom(rom, {
          ...assetOptions,
          ...(frames !== undefined ? { frames } : {}),
          ...(maxSteps !== undefined ? { maxSteps } : {}),
          region,
        });
      }
      fs.mkdirSync(path.dirname(absOutput), { recursive: true });
      for (const file of analysis.files) {
        const target = path.join(path.dirname(absOutput), ...file.path.split("/"));
        const absTarget = await resolveExtractedOutputPath(target);
        fs.mkdirSync(path.dirname(absTarget), { recursive: true });
        fs.writeFileSync(absTarget, file.png);
      }
      fs.writeFileSync(absOutput, `${JSON.stringify(analysis.report, null, 2)}\n`, "utf8");
      const { report } = analysis;
      console.log(`VDP assets saved: workspace/${formatWorkspacePath(absOutput)}`);
      console.log(
        `Frames: ${report.summary.frames} (display ${report.summary.displayEnabledFrames}, blank ${report.summary.displayDisabledFrames})`,
      );
      console.log(
        `Scenes: ${report.summary.scenes}, palettes: ${report.summary.palettes}, tiles: ${report.summary.tiles}, sprite frames: ${report.summary.spriteFrames}, animations: ${report.summary.animations}, levels: ${report.summary.levels}, images: ${report.summary.artifacts}`,
      );
      for (const scene of report.scenes) {
        console.log(
          `  ${scene.id}: frames ${scene.startFrame}..${scene.endFrame}, ${scene.width}x${scene.height}, ${scene.kind}, representative ${scene.representativeFrame} -> ${scene.image}`,
        );
      }
      for (const animation of report.animations) {
        console.log(
          `  ${animation.id}: slot ${animation.slot}, frames ${animation.startFrame}..${animation.endFrame}, ${animation.frames.length} key frame(s), loop ${animation.loop}`,
        );
      }
      for (const warning of report.warnings) console.log(`Warning: ${warning}`);
    } catch (error) {
      console.error(`VDP assets failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    }
    return;
  }

  if (command === "oracle") {
    const args = process.argv.slice(3);
    let statusMode = false;
    let romArg: string | undefined;
    let framesArg: number | undefined;
    let captureFrames: number[] | undefined;
    let snapshotFrames: number[] | undefined;
    let includeMemoryData = false;
    let includeAudioWav = false;
    let captureTrace = false;
    let outputPath: string | undefined;
    let inputPath: string | undefined;

    const parseFrameList = (value: string, option: string): number[] => {
      if (value.trim().length === 0) throw new Error(`${option} requires a comma-separated list of frames`);
      return value.split(",").map((part) => {
        const trimmed = part.trim();
        if (!/^\d+$/.test(trimmed)) {
          throw new Error(`${option} expects non-negative integer frames (got '${part}')`);
        }
        return Number(trimmed);
      });
    };

    try {
      for (let index = 0; index < args.length; index++) {
        const arg = args[index];
        if (arg === "--status") {
          statusMode = true;
        } else if (arg === "--memory") {
          includeMemoryData = true;
        } else if (arg === "--wav") {
          includeAudioWav = true;
        } else if (arg === "--trace") {
          captureTrace = true;
        } else if (arg === "--capture" || arg === "--snapshot" || arg === "--output" || arg === "--input") {
          const value = args[++index];
          if (value === undefined || value.trim().length === 0) {
            throw new Error(`${arg} requires a non-empty value`);
          }
          if (arg === "--capture") captureFrames = parseFrameList(value, arg);
          else if (arg === "--snapshot") snapshotFrames = parseFrameList(value, arg);
          else if (arg === "--output") outputPath = value.trim();
          else inputPath = value.trim();
        } else if (arg.startsWith("--")) {
          throw new Error(`unknown option ${arg}`);
        } else if (romArg === undefined) {
          romArg = arg;
        } else if (framesArg === undefined) {
          if (!/^\d+$/.test(arg)) throw new Error(`frames must be a positive integer (got '${arg}')`);
          framesArg = Number(arg);
        } else {
          throw new Error(`unexpected argument ${arg}`);
        }
      }

      if (statusMode) {
        if (romArg !== undefined || framesArg !== undefined || outputPath !== undefined || inputPath !== undefined) {
          throw new Error("--status cannot be combined with ROM/frames/options");
        }
        const status = await getOracleInstallationStatus();
        console.log(`Oracle: ${status.pinned.engine} (${status.pinned.id})`);
        console.log(
          `Role: ${status.pinned.role}; included in product: ${status.pinned.includedInProduct ? "yes" : "no"}; dev-only: ${status.pinned.license.devOnly ? "yes" : "no"}`,
        );
        console.log(
          `License: ${status.pinned.license.name} [${status.pinned.license.id}] — non-commercial: ${status.pinned.license.nonCommercial ? "yes" : "no"}; bundled in product: ${status.pinned.license.bundledInProduct ? "yes" : "no"}`,
        );
        console.log(`Upstream: ${status.pinned.upstream.repository} @ ${status.pinned.upstream.commit}`);
        console.log(
          `Package pin: ${status.pinned.package.name}@${status.pinned.package.version} wasm sha256 ${status.pinned.package.wasmSha256} glue sha256 ${status.pinned.package.glueSha256}`,
        );
        console.log(
          `Core pin: ${status.pinned.core.libraryName} ${status.pinned.core.libraryVersion} (libretro API ${status.pinned.core.apiVersion})`,
        );
        if (status.available) {
          console.log(
            `Installed: package ${status.packageVersion}, wasm sha256 ${status.wasmSha256}, glue sha256 ${status.glueSha256}`,
          );
          console.log(`Pin: ${status.pinValid ? "ok" : "MISMATCH"}`);
          if (status.mismatches.length > 0) {
            for (const mismatch of status.mismatches) console.error(`Pin mismatch: ${mismatch}`);
            process.exit(1);
          }
        } else {
          console.log("Installed: no");
          console.error(status.error ?? "Oracle package is not installed");
          process.exit(1);
        }
        return;
      }

      if (!romArg) throw new Error("ROM path or --status is required");
      const absRom = await resolveExistingInsideWorkspace(romArg, "ROM path");
      const rom = fs.readFileSync(absRom);
      let input: unknown;
      if (inputPath) {
        const absInput = await resolveExistingInsideWorkspace(inputPath, "--input");
        try {
          input = JSON.parse(fs.readFileSync(absInput, "utf8"));
        } catch (error) {
          throw new Error(`failed to parse --input JSON: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      const result = await runOracle({
        rom,
        frames: framesArg ?? ORACLE_DEFAULT_FRAMES,
        ...(input !== undefined ? { input } : {}),
        ...(captureFrames !== undefined ? { capturePngFrames: captureFrames } : {}),
        ...(snapshotFrames !== undefined ? { snapshotFrames } : {}),
        includeMemoryData,
        includeAudioWav,
        ...(captureTrace ? { captureHardwareTrace: true } : {}),
      });
      console.log(
        `Oracle run: ${result.oracle.engine} ${result.oracle.observed.libraryVersion} (libretro API ${result.oracle.observed.apiVersion}, package ${result.oracle.package.name}@${result.oracle.observed.packageVersion})`,
      );
      console.log(
        `Oracle role: ${result.oracle.role}; license: ${result.oracle.license.name}; bundled in product: ${result.oracle.license.bundledInProduct ? "yes" : "no"}`,
      );
      console.log(`ROM: ${result.rom.size} bytes, sha256 ${result.rom.sha256}`);
      console.log(
        `Frames: ${result.frames.requested} @ ${result.av.timing.fps.toFixed(4)} fps (base ${result.av.geometry.baseWidth}x${result.av.geometry.baseHeight}, max ${result.av.geometry.maxWidth}x${result.av.geometry.maxHeight})`,
      );
      const preview = result.frames.digests.slice(-3);
      for (const digest of preview) {
        console.log(`Frame ${digest.frame}: ${digest.width}x${digest.height} sha256 ${digest.sha256}`);
      }
      if (result.frames.digests.length > preview.length && preview.length > 0) {
        console.log(`... ${result.frames.digests.length - preview.length} earlier frame digest(s) in JSON output`);
      }
      for (const capture of result.captures) {
        console.log(
          `Capture frame ${capture.frame}: ${capture.width}x${capture.height} PNG (${capture.pngBase64.length} base64 chars)`,
        );
      }
      for (const snapshot of result.snapshots) {
        console.log(
          `Snapshot frame ${snapshot.frame}: RAM ${snapshot.ram.size} bytes ${snapshot.ram.sha256 ?? "n/a"}, VRAM ${snapshot.vram.size} bytes ${snapshot.vram.sha256 ?? "n/a"}, state ${snapshot.state.size} bytes ${snapshot.state.sha256 ?? "n/a"}`,
        );
      }
      console.log(
        `Audio: ${result.audio.sampleRate} Hz, ${result.audio.frames} frame(s), ${result.audio.bytes} bytes, sha256 ${result.audio.sha256}${result.audio.wavBase64 ? `, WAV (${result.audio.wavBase64.length} base64 chars)` : ""}`,
      );
      if (result.input.events.length > 0) {
        console.log(`Input events: ${result.input.events.length}`);
      }
      if (result.hardwareTrace) {
        console.log(
          `Hardware trace: ${result.hardwareTrace.vdpDeltas.length} VDP delta(s), ${result.hardwareTrace.soundDeltas.length} sound delta(s), ${result.hardwareTrace.ramSnapshots.length} RAM snapshot(s), coverage ${result.hardwareTrace.codeCoverage.available ? `${result.hardwareTrace.codeCoverage.uniqueAddresses} address(es)` : "unavailable"}`,
        );
      }
      if (outputPath) {
        const absOutput = await resolveExtractedOutputPath(outputPath);
        fs.mkdirSync(path.dirname(absOutput), { recursive: true });
        fs.writeFileSync(absOutput, `${JSON.stringify(result, null, 2)}\n`, "utf8");
        console.log(`Oracle trace saved: workspace/${formatWorkspacePath(absOutput)}`);
      }
    } catch (error) {
      console.error(`Oracle failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    }
    return;
  }

  if (command === "web") {
    const portArg = process.argv[3];
    const hostArg = process.argv[4] ?? "127.0.0.1";
    let port = 3000;
    if (portArg !== undefined) {
      port = Number(portArg);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        console.error("Error: port must be an integer in 1..65535");
        printUsage();
        process.exit(1);
      }
    }
    try {
      const assistantModel = createStudioAssistantModel();
      const publishService = createStudioPublishService();
      const handle = await startWebServer({
        host: hostArg,
        port,
        publishService,
        ...(assistantModel !== undefined ? { assistantModel } : {}),
      });
      console.log(`Web viewer: ${handle.url}`);
      console.log(`Extracted root: workspace/${formatWorkspacePath(handle.extractedRoot)}`);
      console.log("Press Ctrl+C to stop.");
    } catch (error) {
      console.error(`Web viewer failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    }
    return;
  }

  if (command === "remake" || command === "export-remake-pack") {
    const args = process.argv.slice(3);
    let gameArg: string | undefined;
    let projectPath: string | undefined;
    for (let index = 0; index < args.length; index++) {
      const arg = args[index];
      if (arg === "--project") {
        const value = args[++index];
        if (value === undefined || value.trim().length === 0) {
          console.error("Error: --project requires a non-empty path");
          process.exit(1);
        }
        projectPath = value.trim();
      } else if (arg.startsWith("--")) {
        console.error(`Error: unknown option ${arg}`);
        process.exit(1);
      } else if (gameArg === undefined) {
        gameArg = arg.trim();
      } else {
        console.error(`Error: unexpected argument ${arg}`);
        process.exit(1);
      }
    }
    try {
      const result = await exportRemakePack({
        ...(gameArg ? { game: gameArg } : {}),
        ...(projectPath ? { projectPath } : {}),
      });
      printRemakeExport(result);
      console.log("Remake export completed");
    } catch (error) {
      console.error(`Remake export failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    }
    return;
  }

  if (command === "export-project") {
    const args = process.argv.slice(3);
    let gameArg: string | undefined;
    let projectPath: string | undefined;
    let outputPath: string | undefined;
    for (let index = 0; index < args.length; index++) {
      const arg = args[index];
      if (arg === "--project" || arg === "--output") {
        const value = args[++index];
        if (value === undefined || value.trim().length === 0) {
          console.error(`Error: ${arg} requires a non-empty path`);
          process.exit(1);
        }
        if (arg === "--project") projectPath = value.trim();
        else outputPath = value.trim();
      } else if (arg.startsWith("--")) {
        console.error(`Error: unknown option ${arg}`);
        process.exit(1);
      } else if (gameArg === undefined) {
        gameArg = arg.trim();
      } else {
        console.error(`Error: unexpected argument ${arg}`);
        process.exit(1);
      }
    }
    try {
      const result = await exportProject({
        ...(gameArg ? { game: gameArg } : {}),
        ...(projectPath ? { projectPath } : {}),
        ...(outputPath ? { outputPath } : {}),
      });
      console.log(`Project: ${result.project.id} (${result.game})`);
      console.log(`Project export: workspace/${formatWorkspacePath(result.absoluteExportPath)}`);
      console.log(
        `Project layers: ${result.layers} layer(s), ${result.changes} change(s), ${result.bytes} bytes, sha256 ${result.sha256}`,
      );
      for (const warning of result.warnings) console.log(`Warning: ${warning}`);
      console.log("Project export completed");
    } catch (error) {
      console.error(`Project export failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    }
    return;
  }

  if (command === "rebase-project") {
    const args = process.argv.slice(3);
    let gameArg: string | undefined;
    let projectPath: string | undefined;
    let dryRun = false;
    let allowConflicts = false;
    for (let index = 0; index < args.length; index++) {
      const arg = args[index];
      if (arg === "--dry-run") {
        dryRun = true;
      } else if (arg === "--allow-conflicts") {
        allowConflicts = true;
      } else if (arg === "--project") {
        const value = args[++index];
        if (value === undefined || value.trim().length === 0) {
          console.error("Error: --project requires a non-empty path");
          process.exit(1);
        }
        projectPath = value.trim();
      } else if (arg.startsWith("--")) {
        console.error(`Error: unknown option ${arg}`);
        process.exit(1);
      } else if (gameArg === undefined) {
        gameArg = arg.trim();
      } else {
        console.error(`Error: unexpected argument ${arg}`);
        process.exit(1);
      }
    }
    if (gameArg === undefined || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(gameArg)) {
      console.error("Error: rebase-project requires a valid <game> id");
      process.exit(1);
    }
    try {
      const workspaceRoot = getWorkspaceRoot();
      const extractedRoot = path.join(workspaceRoot, "extracted");
      const gameDir = path.resolve(extractedRoot, gameArg);
      if (gameDir === extractedRoot || !isInside(extractedRoot, gameDir)) {
        throw new Error(`game directory escapes workspace/extracted: ${gameArg}`);
      }
      const realExtracted = fs.existsSync(extractedRoot) ? fs.realpathSync.native(extractedRoot) : extractedRoot;
      if (!fs.existsSync(gameDir) || !fs.statSync(gameDir).isDirectory()) {
        throw new Error(`extracted game directory not found: extracted/${gameArg}`);
      }
      const realGameDir = fs.realpathSync.native(gameDir);
      if (!isInside(realExtracted, realGameDir)) {
        throw new Error(`game directory escapes workspace/extracted via symlink: ${gameArg}`);
      }
      const baseDirAbs = path.join(gameDir, "remake", "base");
      const basePathAbs = await resolveExistingInsideWorkspace(
        path.join(workspaceRoot, "extracted", gameArg, "remake", "base", "base.json"),
        "base pack",
      );
      if (!isInside(realGameDir, fs.realpathSync.native(basePathAbs))) {
        throw new Error(`base pack escapes game directory via symlink: ${basePathAbs}`);
      }
      const basePack = parseBasePack(JSON.parse(fs.readFileSync(basePathAbs, "utf-8")));

      const resolveProjectInput = (): string => {
        if (projectPath === undefined) {
          return path.join(workspaceRoot, "extracted", gameArg, "remake", "project.json");
        }
        if (path.isAbsolute(projectPath)) return projectPath;
        const fromWorkspace = path.resolve(workspaceRoot, projectPath);
        if (fs.existsSync(fromWorkspace)) return fromWorkspace;
        const fromCwd = path.resolve(process.cwd(), projectPath);
        if (fs.existsSync(fromCwd)) return fromCwd;
        return fromWorkspace;
      };
      const resolvedProjectAbs = await resolveExistingInsideWorkspace(
        resolveProjectInput(),
        projectPath !== undefined ? "--project" : "project",
      );
      if (!isInside(realGameDir, fs.realpathSync.native(resolvedProjectAbs))) {
        throw new Error(`project file escapes game directory via symlink: ${resolvedProjectAbs}`);
      }
      const project = parseProjectJson(fs.readFileSync(resolvedProjectAbs, "utf-8"));

      const result = rebaseProjectToBaseDetailed(project, basePack, {
        newBaseDirAbs: baseDirAbs,
        onConflict: "keep",
      });
      console.log(
        `Rebase: ${project.id} (${gameArg}) base ${result.report.fromBaseHash.slice(0, 12)} -> ${result.report.toBaseHash.slice(0, 12)}`,
      );
      if (result.report.unchanged) {
        console.log("Project already targets the current base; nothing to rebase.");
      }
      for (const remap of result.report.remappedTargets) {
        console.log(
          `Remapped: ${remap.layerId}/${remap.changeId} ${remap.from} -> ${remap.to} (${remap.reason})`,
        );
      }
      for (const patchOutcome of result.report.patches) {
        console.log(
          `Patch: ${patchOutcome.layerId}/${patchOutcome.changeId} ${patchOutcome.status}${patchOutcome.message ? ` (${patchOutcome.message})` : ""}`,
        );
      }
      for (const conflict of result.report.conflicts) {
        console.error(
          `Conflict: ${conflict.layerId}${conflict.changeId ? `/${conflict.changeId}` : ""} [${conflict.code}] ${conflict.message}`,
        );
      }
      for (const warning of result.report.warnings) console.log(`Warning: ${warning}`);
      if (!result.report.ok && !allowConflicts) {
        throw new Error(
          `rebase produced ${result.report.conflicts.length} conflict(s); fix the project or pass --allow-conflicts`,
        );
      }
      if (dryRun) {
        console.log("Rebase dry run completed (project file was not changed).");
      } else if (result.report.unchanged) {
        console.log("Rebase completed");
      } else {
        const targetRel = path.relative(workspaceRoot, resolvedProjectAbs).split(path.sep).join("/");
        await resolveExtractedOutputPath(resolvedProjectAbs);
        await writeFileAtomic(resolvedProjectAbs, `${JSON.stringify(result.project, null, 2)}\n`);
        console.log(`Project: workspace/${targetRel}`);
        console.log("Rebase completed");
      }
    } catch (error) {
      console.error(`Rebase project failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    }
    return;
  }

  if (command === "build-remake") {
    const args = process.argv.slice(3);
    let gameArg: string | undefined;
    let projectPath: string | undefined;
    let serve = false;
    let port = 3000;
    let host = "127.0.0.1";
    let publication: "local-build" | "remake-project" | "own-rom-build" = "local-build";
    let publicationFlag: string | undefined;
    const setPublication = (flag: string, value: typeof publication): void => {
      if (publicationFlag !== undefined) {
        throw new Error(`${publicationFlag} cannot be combined with ${flag}`);
      }
      publicationFlag = flag;
      publication = value;
    };
    for (let index = 0; index < args.length; index++) {
      const arg = args[index];
      if (arg === "--serve") {
        serve = true;
      } else if (arg === "--local" || arg === "--publish" || arg === "--own-rom") {
        try {
          if (arg === "--local") setPublication(arg, "local-build");
          else if (arg === "--publish") setPublication(arg, "remake-project");
          else setPublication(arg, "own-rom-build");
        } catch (error) {
          console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
          process.exit(1);
        }
      } else if (arg === "--project") {
        const value = args[++index];
        if (value === undefined || value.trim().length === 0) {
          console.error("Error: --project requires a non-empty path");
          process.exit(1);
        }
        projectPath = value.trim();
      } else if (arg === "--port") {
        const value = args[++index];
        port = Number(value);
        if (value === undefined || !Number.isInteger(port) || port < 1 || port > 65535) {
          console.error("Error: --port must be an integer in 1..65535");
          process.exit(1);
        }
      } else if (arg === "--host") {
        const value = args[++index];
        if (value === undefined || value.trim().length === 0) {
          console.error("Error: --host requires a non-empty value");
          process.exit(1);
        }
        host = value.trim();
      } else if (arg.startsWith("--")) {
        console.error(`Error: unknown option ${arg}`);
        process.exit(1);
      } else if (gameArg === undefined) {
        gameArg = arg.trim();
      } else {
        console.error(`Error: unexpected argument ${arg}`);
        process.exit(1);
      }
    }
    try {
      const result = await buildRemakeWeb({
        ...(gameArg ? { game: gameArg } : {}),
        ...(projectPath ? { projectPath } : {}),
        publication,
      });
      console.log(`Remake pack: workspace/${formatWorkspacePath(result.packPath)}`);
      console.log(`Base pack: workspace/${formatWorkspacePath(result.basePath)}`);
      console.log(`Remake web build: workspace/${formatWorkspacePath(result.absoluteIndexPath)}`);
      console.log(
        `Remake runtime: workspace/${formatWorkspacePath(result.absoluteRuntimePath)} (${result.manifest.runtime.bytes} bytes, ${result.manifest.embedded.assets} embedded asset(s))`,
      );
      console.log(`Remake build manifest: workspace/${formatWorkspacePath(result.absoluteManifestPath)}`);
      console.log(
        `Legal contour: ${result.manifest.legal.publication} (${result.manifest.legal.scope}) — ${result.manifest.legal.notice}`,
      );
      for (const warning of result.warnings) console.log(`Warning: ${warning}`);
      console.log("Remake web build completed");

      if (serve) {
        const assistantModel = createStudioAssistantModel();
        const publishService = createStudioPublishService();
        const handle = await startWebServer({
          host,
          port,
          publishService,
          ...(assistantModel !== undefined ? { assistantModel } : {}),
        });
        console.log(`Remake preview: ${handle.url}/remake/${encodeURIComponent(result.game)}/`);
        console.log(`Web viewer: ${handle.url}`);
        console.log("Press Ctrl+C to stop.");
        return;
      }
    } catch (error) {
      console.error(`Remake build failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    }
    return;
  }

  if (command === "play") {
    const playArgs = process.argv.slice(3);
    const noOpen = playArgs.includes("--no-open");
    const gameArg = playArgs.find((arg) => arg !== "--no-open")?.trim();
    let game: string;
    try {
      const exported = await exportRemakePack(gameArg ? { game: gameArg } : {});
      game = exported.game;
      console.log(`Remake pack: workspace/${formatWorkspacePath(exported.absolutePackPath)}`);
    } catch (error) {
      console.error(`Play failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    }

    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const build = await runBuildWebScript(repoRoot, game);
    if (build.stdout) process.stdout.write(build.stdout);
    if (build.stderr) process.stderr.write(build.stderr);
    if (build.code !== 0) {
      console.error("Browser build failed");
      process.exit(1);
    }

    const indexPath = path.join(repoRoot, "dist", "web", "index.html");
    if (!fs.existsSync(indexPath)) {
      console.error(`Browser build failed: ${indexPath} was not created`);
      process.exit(1);
    }
    console.log(`Remake runtime: ${path.relative(repoRoot, indexPath).split(path.sep).join("/")}`);
    const fileUrl = pathToFileURL(indexPath).href;
    if (noOpen || process.env.REMAKE_NO_OPEN === "1") {
      console.log(`Open in browser: ${fileUrl}`);
    } else {
      try {
        await openInBrowser(indexPath);
        console.log("Opened in browser.");
      } catch (error) {
        console.log(
          `Could not open browser automatically (${error instanceof Error ? error.message : String(error)}). Open manually: ${fileUrl}`,
        );
      }
    }
    return;
  }

  if (command === "vdp-golden" && !romPath) {
    console.error(
      "Usage: vdp-golden <rom-path> [frames] [--frame n] [--region ntsc|pal] [--input file] [--output path] [--min-match-ratio r]",
    );
    process.exit(1);
  }

  if (command === "diff-bench" && !romPath) {
    console.error(
      "Usage: diff-bench <rom-path> [frames] [--input file] [--snapshot a,b] [--region ntsc|pal] [--no-cache] [--cache-dir path] [--max-steps n] [--output path]",
    );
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
    case "extract-sprites": {
      messageBus.log("Main", "info", "Running sprite extraction...");
      await new RomInspectorAgent().inspect(romPath);
      const context = sharedContext.getContext();
      const game = context.currentGame;
      const spriteConfigs = context.gameConfig?.graphics?.sprites;
      if (!spriteConfigs || Object.keys(spriteConfigs).length === 0) {
        console.error(
          `Error: graphics.sprites is not defined in workspace/games-configs/${game}.json`,
        );
        process.exit(1);
      }
      const spriteName = process.argv[4];
      const toolArgs: Record<string, unknown> = {
        romPath,
        sprites: spriteConfigs,
        game,
      };
      if (spriteName) toolArgs.sprite = spriteName;
      const result = await new SpriteExtractorTool().execute(toolArgs);
      if (!result.success) {
        console.error(`Sprite extraction failed: ${result.error}`);
        process.exit(1);
      }
      printSpriteExtraction(result.data as Parameters<typeof printSpriteExtraction>[0]);
      break;
    }
    case "extract-levels": {
      messageBus.log("Main", "info", "Running level extraction...");
      await new RomInspectorAgent().inspect(romPath);
      const context = sharedContext.getContext();
      const game = context.currentGame;
      const levelConfigs = context.gameConfig?.levels;
      if (!levelConfigs || Object.keys(levelConfigs).length === 0) {
        console.error(`Error: levels is not defined in workspace/games-configs/${game}.json`);
        process.exit(1);
      }
      const levelName = process.argv[4];
      const toolArgs: Record<string, unknown> = {
        romPath,
        levels: levelConfigs,
        game,
      };
      if (levelName) toolArgs.level = levelName;
      const result = await new LevelExtractorTool().execute(toolArgs);
      if (!result.success) {
        console.error(`Level extraction failed: ${result.error}`);
        process.exit(1);
      }
      printLevelExtraction(result.data as Parameters<typeof printLevelExtraction>[0]);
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
      if (driverConfig?.compression !== undefined) args.compression = driverConfig.compression;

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
        romSize?: number | null;
        compression?: string | null;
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
        const compression =
          data.compression && typeof data.romSize === "number"
            ? `, ${data.compression} compressed ${data.romSize} bytes in ROM`
            : "";
        console.log(`Driver image: ${data.romAddress} (${data.size} bytes${compression}${entry}${sp})`);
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
        if (result.soundBankPath) {
          console.log(`SoundBank saved: workspace/${formatWorkspacePath(result.soundBankPath)}`);
          if (result.sfx) {
            for (const sfx of result.sfx) {
              console.log(
                `SFX '${sfx.key}': ${sfx.noteCount} notes, ${sfx.durationSeconds}s${sfx.frameClock ? " (60Hz frame clock)" : ""}`,
              );
            }
          }
        }
      } catch (error) {
        console.error(`Music extraction failed: ${error instanceof Error ? error.message : String(error)}`);
        process.exit(1);
      }
      break;
    }
    case "extract-audio": {
      messageBus.log("Main", "info", "Extracting SoundBank (patches/SFX) and rendering WAV...");
      await new RomInspectorAgent().inspect(romPath);
      const context = sharedContext.getContext();
      const game = context.currentGame;
      if (!game) {
        console.error("Error: current game is not resolved");
        process.exit(1);
      }
      const gameConfig = context.gameConfig;
      if (!gameConfig?.sounds?.patches || Object.keys(gameConfig.sounds.patches).length === 0) {
        console.error(
          `Error: game '${game}' has no sounds.patches in games-configs/<game>.json. Add sounds.patches.<set> { fmTableAddress, psgTableAddress?, pcmTableAddress? }.`,
        );
        process.exit(1);
      }
      const filterKey = process.argv[4];
      try {
        const absRom = await resolveExistingInsideWorkspace(romPath, "ROM path");
        const rom = fs.readFileSync(absRom);
        const musicKey =
          filterKey && gameConfig.sounds.music && Object.hasOwn(gameConfig.sounds.music, filterKey)
            ? filterKey
            : undefined;
        const sfxKey =
          filterKey && gameConfig.sounds.sfx && Object.hasOwn(gameConfig.sounds.sfx, filterKey)
            ? filterKey
            : undefined;
        if (filterKey && !musicKey && !sfxKey) {
          throw new Error(`Track or SFX '${filterKey}' is not defined in sounds.music/sounds.sfx`);
        }
        const built = buildSoundBankFromConfig({
          rom,
          game,
          sounds: gameConfig.sounds,
          musicKey,
          sfxKey,
          includeMusic: filterKey ? musicKey !== undefined : true,
          includeSfx: filterKey ? sfxKey !== undefined : true,
          parseAddress,
        });
        const bank = built.bank;
        const bankRel = `extracted/${game}/sounds/sound_bank.json`;
        const bankAbs = await resolveExtractedOutputPath(bankRel);
        fs.mkdirSync(path.dirname(bankAbs), { recursive: true });
        fs.writeFileSync(bankAbs, `${JSON.stringify(bank, null, 2)}\n`, "utf-8");
        console.log(`SoundBank saved: workspace/${formatWorkspacePath(bankAbs)}`);
        for (const warning of built.warnings) console.log(`Warning: ${warning}`);
        for (const patchSet of bank.patchSets) {
          const fm = patchSet.patches.filter((patch) => patch.kind === "fm").length;
          const psg = patchSet.patches.filter((patch) => patch.kind === "psg").length;
          const dac = patchSet.patches.filter((patch) => patch.kind === "dac").length;
          console.log(
            `Patch set '${patchSet.id}': ${patchSet.patches.length} patches (FM ${fm}, PSG ${psg}, DAC ${dac}), DAC samples: ${patchSet.dacSamples?.length ?? 0}`,
          );
        }
        for (const song of bank.songs) {
          const wavRel = `extracted/${game}/sounds/rendered/${toSnakeCase(song.id) || "song"}.wav`;
          const wavAbs = await resolveExtractedOutputPath(wavRel);
          fs.mkdirSync(path.dirname(wavAbs), { recursive: true });
          const rendered = renderSoundBankSongToWav(bank, song.id, { sampleRate: DEFAULT_SYNTH_SAMPLE_RATE });
          fs.writeFileSync(wavAbs, rendered.wav);
          sharedContext.addExtractedAsset({
            type: "sound",
            format: "wav",
            path: wavRel,
            metadata: {
              kind: song.kind,
              key: song.id,
              durationSeconds: song.durationSeconds,
              sampleRate: rendered.sampleRate,
              bytes: rendered.wav.length,
            },
          });
          console.log(
            `Song '${song.id}' (${song.kind}): ${song.notes.length} notes, ${song.durationSeconds}s, WAV ${rendered.wav.length} bytes -> workspace/${formatWorkspacePath(wavAbs)}`,
          );
        }
        sharedContext.addExtractedAsset({
          type: "sound",
          format: "soundbank",
          path: bankRel,
          metadata: {
            kind: "soundBank",
            patchSets: bank.patchSets.map((set) => set.id),
            songs: bank.songs.length,
          },
        });
      } catch (error) {
        console.error(`Audio extraction failed: ${error instanceof Error ? error.message : String(error)}`);
        process.exit(1);
      }
      break;
    }
    case "analyze-function": {
      messageBus.log("Main", "info", "Running M68k function analysis...");
      const addressArg = process.argv[4];
      if (!addressArg) {
        console.error("Error: function address is required");
        printUsage();
        process.exit(1);
      }
      let address: number;
      try {
        address = parseAddress(addressArg, "address");
      } catch (error) {
        console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
        process.exit(1);
      }
      let instructionCount: number | undefined;
      if (process.argv[5] !== undefined) {
        instructionCount = Number(process.argv[5]);
        if (
          !Number.isInteger(instructionCount) ||
          instructionCount < 1 ||
          instructionCount > MAX_LOGIC_INSTRUCTION_COUNT
        ) {
          console.error(`Error: instructionCount must be an integer in 1..${MAX_LOGIC_INSTRUCTION_COUNT}`);
          process.exit(1);
        }
      }

      await new RomInspectorAgent().inspect(romPath);
      const context = sharedContext.getContext();
      const game = context.currentGame;
      const functionName = defaultFunctionName(address);
      const outputPath =
        process.argv[6] ?? `extracted/${game}/logic/${logicFunctionFileName(functionName)}`;
      const toolArgs: Record<string, unknown> = {
        romPath,
        address,
        name: functionName,
        outputPath,
      };
      if (instructionCount !== undefined) toolArgs.instructionCount = instructionCount;

      const result = await new LogicConverterTool().execute(toolArgs);
      if (!result.success) {
        console.error(`Function analysis failed: ${result.error}`);
        process.exit(1);
      }
      const data = result.data as {
        savedPath?: string | null;
        name: string;
        address: string;
        endAddress: string;
        instructionCount: number;
        warnings: string[];
      };
      const savedPath = data.savedPath ?? outputPath;
      console.log(`TypeScript saved: workspace/${formatWorkspacePath(savedPath)}`);
      console.log(
        `Function ${data.name}: ${data.instructionCount} instructions (${data.address}..${data.endAddress})`,
      );
      if (data.warnings.length > 0) {
        console.log(`Warnings (${data.warnings.length}): ${data.warnings.join("; ")}`);
      }
      break;
    }
    case "analyze-logic": {
      messageBus.log("Main", "info", "Running logic analysis pipeline...");
      await new RomInspectorAgent().inspect(romPath);
      const { llm, reason } = optionalLLM();
      const functionKey = process.argv[4];
      try {
        const lead = new TeamLeadAgent({ llm, llmUnavailableReason: reason });
        const result = await lead.analyzeLogic(romPath, functionKey ? { functionKey } : {});
        for (const fn of result.functions) {
          console.log(`Logic saved: workspace/${formatWorkspacePath(fn.filePath)}`);
          const signatures = fn.signatures.length > 0 ? `, signatures: ${fn.signatures.join(", ")}` : "";
          console.log(
            `Function ${fn.name}: ${fn.instructionCount} instructions (${fn.address}..${fn.endAddress}${signatures})`,
          );
          if (fn.description) console.log(`Description: ${fn.description}`);
          if (fn.warnings.length > 0) console.log(`Warnings (${fn.warnings.length}): ${fn.warnings.join("; ")}`);
        }
        if (result.callGraph) {
          console.log(`Call graph: ${callGraphSummary(result.callGraph)}`);
          for (const edge of result.callGraph.edges) {
            console.log(
              `Call ${edge.from} -> ${edge.to ?? "unresolved"} (${edge.toAddress}) at ${edge.instructionAddress} [${edge.kind}]`,
            );
          }
          for (const target of result.callGraph.unresolvedTargets) {
            console.log(`Unresolved call target: ${target}`);
          }
        }
        if (result.programPath) {
          console.log(`Logic program: workspace/${formatWorkspacePath(result.programPath)}`);
        }
        console.log(`Logic analysis (${result.source}): ${result.functions.length} function(s)`);
      } catch (error) {
        console.error(`Logic analysis failed: ${error instanceof Error ? error.message : String(error)}`);
        process.exit(1);
      }
      break;
    }
    case "analyze-gameplay": {
      messageBus.log("Main", "info", "Analyzing gameplay data...");
      await new RomInspectorAgent().inspect(romPath);
      try {
        const result = await new GameplayAnalyzerAgent().analyze(romPath);
        console.log(`Gameplay data saved: workspace/${formatWorkspacePath(result.absolutePath)}`);
        console.log(`Game: ${result.game}`);
        console.log(
          `Entities: ${Object.keys(result.asset.entities).length}, placements: ${result.asset.initialState.entities.length}, tables: ${result.asset.tables.length}, constants: ${Object.keys(result.asset.constants).length}, entry points: ${result.asset.entryPoints.length}`,
        );
        for (const table of result.asset.tables) {
          console.log(`Table '${table.id}': ${table.count} row(s), ${table.fields.length} field(s) at ${table.address}`);
        }
        for (const warning of result.warnings) console.log(`Warning: ${warning}`);
      } catch (error) {
        console.error(`Gameplay analysis failed: ${error instanceof Error ? error.message : String(error)}`);
        process.exit(1);
      }
      break;
    }
    case "extract-data-table": {
      messageBus.log("Main", "info", "Extracting data tables...");
      await new RomInspectorAgent().inspect(romPath);
      const context = sharedContext.getContext();
      const game = context.currentGame;
      if (!game) {
        console.error("Error: current game is not resolved");
        process.exit(1);
      }
      const logicData = context.gameConfig?.logic?.data;
      if (!logicData?.tables || Object.keys(logicData.tables).length === 0) {
        console.error(`Error: logic.data.tables is not defined in workspace/games-configs/${game}.json`);
        process.exit(1);
      }
      const tableName = process.argv[4];
      let tables: Record<string, unknown>;
      try {
        tables = validateLogicDataConfig(logicData).tables ?? {};
      } catch (error) {
        console.error(`Invalid logic.data: ${error instanceof Error ? error.message : String(error)}`);
        process.exit(1);
      }
      if (tableName && !Object.hasOwn(tables, tableName)) {
        console.error(`Error: table '${tableName}' is not defined in logic.data.tables`);
        process.exit(1);
      }
      const outputPath = `extracted/${game}/logic/data_tables.json`;
      const result = await new DataTableTool().execute({
        romPath,
        game,
        tables,
        ...(tableName ? { id: tableName } : {}),
        outputPath,
      });
      if (!result.success) {
        console.error(`Data table extraction failed: ${result.error}`);
        process.exit(1);
      }
      const data = result.data as {
        tables: Array<{ id: string; count: number; fields: unknown[]; address: string }>;
        savedPath?: string | null;
      };
      for (const table of data.tables) {
        console.log(`Table '${table.id}': ${table.count} row(s), ${table.fields.length} field(s) at ${table.address}`);
      }
      if (data.savedPath) console.log(`Data tables saved: workspace/${formatWorkspacePath(data.savedPath)}`);
      break;
    }
    case "hardware-trace": {
      messageBus.log("Main", "info", "Running hardware trace...");
      try {
        if (!romPath) {
          console.error(
            "Usage: hardware-trace <rom-path> [frames] [output-path] [--region ntsc|pal] [--steps n] [--snapshot a,b] [--vdp-data] [--no-ram-data]",
          );
          process.exit(1);
        }
        const positionals: string[] = [];
        let region: VdpRegion = "ntsc";
        let maxSteps = 5_000_000;
        let includeVdpDeltaData = false;
        let includeRamData = true;
        const snapshotFrames: number[] = [];
        const rawArgs = process.argv.slice(4);
        for (let i = 0; i < rawArgs.length; i++) {
          const arg = rawArgs[i];
          if (arg === "--region") {
            const value = rawArgs[i + 1];
            if (value !== "ntsc" && value !== "pal") {
              console.error("--region must be 'ntsc' or 'pal'");
              process.exit(1);
            }
            region = value;
            i++;
          } else if (arg === "--steps") {
            const value = rawArgs[i + 1];
            if (value === undefined || !/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 50_000_000) {
              console.error("--steps must be an integer in 1..50000000");
              process.exit(1);
            }
            maxSteps = Number(value);
            i++;
          } else if (arg === "--snapshot") {
            const value = rawArgs[i + 1];
            if (value === undefined || value.trim().length === 0) {
              console.error("--snapshot requires a comma-separated list of frames");
              process.exit(1);
            }
            for (const part of value.split(",")) {
              const trimmed = part.trim();
              if (!/^\d+$/.test(trimmed)) {
                console.error(`--snapshot expects non-negative integer frames (got '${part}')`);
                process.exit(1);
              }
              snapshotFrames.push(Number(trimmed));
            }
            i++;
          } else if (arg === "--vdp-data") {
            includeVdpDeltaData = true;
          } else if (arg === "--no-ram-data") {
            includeRamData = false;
          } else if (arg.startsWith("--")) {
            console.error(`Unknown option: ${arg}`);
            process.exit(1);
          } else {
            positionals.push(arg);
          }
        }
        let frames = 60;
        if (positionals[0] !== undefined) {
          if (!/^\d+$/.test(positionals[0]) || Number(positionals[0]) < 1 || Number(positionals[0]) > 600) {
            console.error("frames must be an integer in 1..600");
            process.exit(1);
          }
          frames = Number(positionals[0]);
        }
        if (positionals.length > 2) {
          console.error(`Unexpected argument: ${positionals[2]}`);
          process.exit(1);
        }
        let absOutput: string | null = null;
        if (positionals[1] !== undefined) {
          absOutput = await resolveExtractedOutputPath(positionals[1]);
          if (!/\.json$/i.test(absOutput)) {
            console.error("output-path must end with .json");
            process.exit(1);
          }
        }
        for (const frame of snapshotFrames) {
          if (frame >= frames) {
            console.error(`--snapshot frame ${frame} is outside 0..${frames - 1}`);
            process.exit(1);
          }
        }
        const absRom = await resolveExistingInsideWorkspace(romPath, "ROM path");
        const rom = fs.readFileSync(absRom);
        const result = runM68kEmulator(rom, {
          exceptionMode: "vector",
          sentinelReturn: false,
          maxSteps,
          maxFrames: frames,
          traceLimit: 0,
          vdpRegion: region,
          hardwareTrace: {
            ...(snapshotFrames.length > 0
              ? { ramSnapshots: snapshotFrames.map((frame) => ({ atFrame: frame })) }
              : {}),
            includeRamData,
            includeVdpDeltaData,
          },
        });
        const trace = result.hardwareTrace;
        if (!trace) {
          console.error("Hardware trace was not produced");
          process.exit(1);
        }
        console.log(`Hardware trace: ${trace.source.engine} ${trace.source.version} (${trace.source.role})`);
        console.log(`ROM: ${trace.rom.size} bytes, sha256 ${trace.rom.sha256}`);
        console.log(
          `Run: ${trace.config.frames} frame(s), ${trace.config.steps ?? 0} step(s), ${trace.config.cycles ?? 0} cycle(s), stop ${trace.config.stopReason ?? "n/a"}`,
        );
        console.log(
          `Trace: ${trace.vdpDeltas.length} VDP delta(s), ${trace.soundDeltas.length} sound delta(s), ${trace.ramSnapshots.length} RAM snapshot(s), ${trace.input.changes.length} input change(s)`,
        );
        console.log(
          `Coverage: ${trace.codeCoverage.available ? `${trace.codeCoverage.uniqueAddresses} unique address(es), ${trace.codeCoverage.totalInstructions} instruction(s)${trace.codeCoverage.truncated ? " (truncated)" : ""}` : "unavailable"}`,
        );
        for (const warning of trace.warnings) console.log(`Warning: ${warning}`);
        if (absOutput) {
          fs.mkdirSync(path.dirname(absOutput), { recursive: true });
          fs.writeFileSync(absOutput, stringifyHardwareTrace(trace), "utf8");
          console.log(`Hardware trace saved: workspace/${formatWorkspacePath(absOutput)}`);
        }
      } catch (error) {
        console.error(`Hardware trace failed: ${error instanceof Error ? error.message : String(error)}`);
        process.exit(1);
      }
      break;
    }
    case "diff-bench": {
      messageBus.log("Main", "info", "Running differential bench...");
      try {
        const args = process.argv.slice(4);
        let frames: number | undefined;
        let inputPath: string | undefined;
        let snapshotFrames: number[] | undefined;
        let region: VdpRegion = "ntsc";
        let useCache = true;
        let cacheDir: string | undefined;
        let maxSteps: number | undefined;
        let outputPath: string | undefined;
        const parseSnapshotList = (value: string): number[] => {
          if (value.trim().length === 0) throw new Error("--snapshot requires a comma-separated list of frames");
          return value.split(",").map((part) => {
            const trimmed = part.trim();
            if (!/^\d+$/.test(trimmed)) {
              throw new Error(`--snapshot expects non-negative integer frames (got '${part}')`);
            }
            return Number(trimmed);
          });
        };
        for (let index = 0; index < args.length; index++) {
          const arg = args[index];
          if (arg === "--no-cache") {
            useCache = false;
          } else if (arg === "--input" || arg === "--snapshot" || arg === "--region" || arg === "--cache-dir" || arg === "--max-steps" || arg === "--output") {
            const value = args[++index];
            if (value === undefined || value.trim().length === 0) {
              throw new Error(`${arg} requires a non-empty value`);
            }
            const trimmed = value.trim();
            if (arg === "--input") inputPath = trimmed;
            else if (arg === "--snapshot") snapshotFrames = parseSnapshotList(trimmed);
            else if (arg === "--region") {
              if (trimmed !== "ntsc" && trimmed !== "pal") throw new Error("--region must be 'ntsc' or 'pal'");
              region = trimmed;
            } else if (arg === "--cache-dir") cacheDir = trimmed;
            else if (arg === "--max-steps") {
              if (!/^\d+$/.test(trimmed) || Number(trimmed) < 1 || Number(trimmed) > 50_000_000) {
                throw new Error("--max-steps must be an integer in 1..50000000");
              }
              maxSteps = Number(trimmed);
            } else outputPath = trimmed;
          } else if (arg.startsWith("--")) {
            throw new Error(`unknown option ${arg}`);
          } else if (frames === undefined) {
            if (!/^\d+$/.test(arg) || Number(arg) < 1 || Number(arg) > 600) {
              throw new Error("frames must be an integer in 1..600");
            }
            frames = Number(arg);
          } else {
            throw new Error(`unexpected argument ${arg}`);
          }
        }
        const absRom = await resolveExistingInsideWorkspace(romPath, "ROM path");
        const rom = fs.readFileSync(absRom);
        let input: unknown;
        if (inputPath) {
          const absInput = await resolveExistingInsideWorkspace(inputPath, "--input");
          try {
            input = JSON.parse(fs.readFileSync(absInput, "utf8"));
          } catch (error) {
            throw new Error(`failed to parse --input JSON: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
        let absOutput: string | null = null;
        if (outputPath !== undefined) {
          absOutput = await resolveExtractedOutputPath(outputPath);
          if (!/\.json$/i.test(absOutput)) throw new Error("--output must end with .json");
        }
        const report: DifferentialBenchReport = await runDifferentialBench({
          rom,
          frames: frames ?? DEFAULT_DIFFERENTIAL_FRAMES,
          ...(input !== undefined ? { input } : {}),
          ...(snapshotFrames !== undefined ? { snapshotFrames } : {}),
          region,
          ...(maxSteps !== undefined ? { maxSteps } : {}),
          useCache,
          ...(cacheDir !== undefined ? { cacheDir } : {}),
        });
        console.log(
          `Differential bench: ai-gen-reverser vs ${report.oracle.engine} (${report.oracle.id}, ${report.oracle.libraryVersion})`,
        );
        console.log(`ROM: ${report.rom.size} bytes, sha256 ${report.rom.sha256}`);
        console.log(
          `Frames: ${report.frames.requested} requested, ${report.frames.compared} compared, ${report.frames.matched} matched`,
        );
        const divergence = report.frames.firstDivergence;
        if (divergence) {
          const describeSide = (side: DifferentialBenchReport["frames"]["entries"][number]["oracle"]): string =>
            side ? `${side.width}x${side.height} sha256 ${side.sha256}` : "missing";
          console.log(
            `First diverging frame: ${divergence.frame} (oracle ${describeSide(divergence.oracle)}; emulator ${describeSide(divergence.emulator)})`,
          );
        } else {
          console.log("First diverging frame: none");
        }
        console.log(
          `Emulator: stop ${report.emulator.stopReason}, ${report.emulator.frames} frame(s), ${report.emulator.steps} step(s), ${report.emulator.cycles} cycle(s), ${report.emulator.capturedFrames} captured frame(s)`,
        );
        console.log(
          `RAM diff: ${report.ram.snapshots.length} snapshot(s), first divergent frame ${report.ram.firstDivergentFrame ?? "none"}, ${report.ram.totalDifferingBytes} differing byte(s)`,
        );
        for (const snapshot of report.ram.snapshots) {
          const rangesNote = snapshot.rangesTruncated ? ", ranges truncated" : "";
          const firstNote = snapshot.firstDifference !== null ? `, first at ${snapshot.firstDifference}` : "";
          console.log(
            `  Snapshot frame ${snapshot.frame}: ${snapshot.status}, ${snapshot.differingBytes} differing byte(s), ${snapshot.ranges.length} range(s)${firstNote}${rangesNote}`,
          );
        }
        console.log(
          `Audio: oracle ${report.audio.oracle.frames} sample(s) @ ${report.audio.oracle.sampleRate} Hz sha256 ${report.audio.oracle.sha256}; emulator ${report.audio.emulator.frames} sample(s) @ ${report.audio.emulator.sampleRate} Hz sha256 ${report.audio.emulator.sha256}; equal: ${report.audio.equal ? "yes" : "no"}`,
        );
        console.log(`Audio first diverging frame: ${report.audio.firstDivergingFrame ?? "none"}`);
        console.log(
          `PCM diff: compared ${report.audio.pcm.comparedFrames} frame(s), differing ${report.audio.pcm.differingSampleFrames}, max delta ${report.audio.pcm.maxAbsDelta}, RMS oracle ${report.audio.pcm.rmsOracle} / emulator ${report.audio.pcm.rmsEmulator}, best lag ${report.audio.pcm.alignment.bestLagSamples} sample(s) (correlation ${report.audio.pcm.alignment.correlation})`,
        );
        const cacheState = !report.cache.enabled
          ? "disabled"
          : report.cache.hit
            ? "hit"
            : report.cache.written
              ? "miss (written)"
              : "miss";
        console.log(
          `Oracle cache: ${cacheState}${report.cache.file ? ` ${report.cache.file}` : ""} (key ${report.cache.key})`,
        );
        for (const warning of report.warnings) console.log(`Warning: ${warning}`);
        if (absOutput) {
          fs.mkdirSync(path.dirname(absOutput), { recursive: true });
          fs.writeFileSync(absOutput, `${JSON.stringify(report, null, 2)}\n`, "utf8");
          console.log(`Differential report saved: workspace/${formatWorkspacePath(absOutput)}`);
        }
      } catch (error) {
        console.error(`Differential bench failed: ${error instanceof Error ? error.message : String(error)}`);
        process.exit(1);
      }
      break;
    }
    case "vdp-golden": {
      messageBus.log("Main", "info", "Running VDP golden comparison...");
      try {
        if (!romPath) {
          throw new Error(
            "Usage: vdp-golden <rom-path> [frames] [--frame n] [--region ntsc|pal] [--input file] [--output path] [--min-match-ratio r]",
          );
        }
        const args = process.argv.slice(4);
        let goldenFrames: number | undefined;
        let goldenFrame: number | undefined;
        let goldenRegion: VdpRegion = "ntsc";
        let inputPath: string | undefined;
        let outputPath: string | undefined;
        let minMatchRatio: number | undefined;
        for (let index = 0; index < args.length; index++) {
          const arg = args[index];
          if (
            arg === "--frame" ||
            arg === "--region" ||
            arg === "--input" ||
            arg === "--output" ||
            arg === "--min-match-ratio"
          ) {
            const value = args[++index];
            if (value === undefined || value.trim().length === 0) {
              throw new Error(`${arg} requires a non-empty value`);
            }
            const trimmed = value.trim();
            if (arg === "--frame") {
              if (!/^\d+$/.test(trimmed)) throw new Error("--frame must be a non-negative integer");
              goldenFrame = Number(trimmed);
            } else if (arg === "--region") {
              if (trimmed !== "ntsc" && trimmed !== "pal") throw new Error("--region must be 'ntsc' or 'pal'");
              goldenRegion = trimmed;
            } else if (arg === "--input") {
              inputPath = trimmed;
            } else if (arg === "--output") {
              outputPath = trimmed;
            } else {
              const ratio = Number(trimmed);
              if (!Number.isFinite(ratio) || ratio < 0 || ratio > 1) {
                throw new Error("--min-match-ratio must be a number in 0..1");
              }
              minMatchRatio = ratio;
            }
          } else if (arg.startsWith("--")) {
            throw new Error(`unknown option ${arg}`);
          } else if (goldenFrames === undefined) {
            if (!/^\d+$/.test(arg) || Number(arg) < 1 || Number(arg) > MAX_VDP_GOLDEN_FRAMES) {
              throw new Error(`frames must be an integer in 1..${MAX_VDP_GOLDEN_FRAMES}`);
            }
            goldenFrames = Number(arg);
          } else {
            throw new Error(`unexpected argument ${arg}`);
          }
        }
        const absRom = await resolveExistingInsideWorkspace(romPath, "ROM path");
        const rom = fs.readFileSync(absRom);
        let input: unknown;
        if (inputPath) {
          const absInput = await resolveExistingInsideWorkspace(inputPath, "--input");
          try {
            input = JSON.parse(fs.readFileSync(absInput, "utf8"));
          } catch (error) {
            throw new Error(`failed to parse --input JSON: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
        let absOutput: string | null = null;
        if (outputPath !== undefined) {
          absOutput = await resolveExtractedOutputPath(outputPath);
          if (!/\.json$/i.test(absOutput)) throw new Error("--output must end with .json");
        }
        const report: VdpGoldenReport = await runVdpGoldenComparison({
          rom,
          frames: goldenFrames ?? DEFAULT_VDP_GOLDEN_FRAMES,
          ...(goldenFrame !== undefined ? { frame: goldenFrame } : {}),
          ...(input !== undefined ? { input } : {}),
          region: goldenRegion,
          ...(minMatchRatio !== undefined ? { minMatchRatio } : {}),
        });
        const comparison = report.frames.comparison;
        console.log(
          `VDP golden: ai-gen-reverser runtime renderer vs ${report.oracle.engine} (${report.oracle.id}, ${report.oracle.observed.libraryVersion})`,
        );
        console.log(`ROM: ${report.rom.size} bytes, sha256 ${report.rom.sha256}`);
        console.log(
          `Frame: ${report.config.frame}/${report.config.frames} (${report.config.region}, ${report.config.cyclesPerFrame} cycles/frame)`,
        );
        console.log(
          `Oracle: ${report.frames.oracle.width}x${report.frames.oracle.height}, ${report.frames.oracle.opaquePixels} opaque pixel(s), sha256 ${report.frames.oracle.sha256}`,
        );
        console.log(
          `Renderer: ${report.frames.renderer.width}x${report.frames.renderer.height}, ${report.frames.renderer.opaquePixels} opaque pixel(s), sha256 ${report.frames.renderer.sha256} (stop ${report.renderer.stopReason}, ${report.renderer.frames} frame(s), ${report.renderer.steps} step(s))`,
        );
        console.log(
          `Comparison: sizes ${comparison.sizeMatch ? "match" : "differ"}, ${comparison.matchedPixels}/${comparison.comparedPixels} pixel(s) matched (${(comparison.matchRatio * 100).toFixed(3)}%), differing ${comparison.differingPixels} (color ${comparison.colorMismatchPixels}, alpha ${comparison.alphaMismatchPixels}), equal=${comparison.equal}, passed=${comparison.passed}`,
        );
        if (comparison.firstMismatch) {
          const first = comparison.firstMismatch;
          console.log(
            `First mismatch: (${first.x},${first.y}) oracle [${first.oracle.join(",")}] renderer [${first.renderer.join(",")}]`,
          );
        }
        for (const warning of report.warnings) console.log(`Warning: ${warning}`);
        if (absOutput) {
          fs.mkdirSync(path.dirname(absOutput), { recursive: true });
          fs.writeFileSync(absOutput, `${JSON.stringify(report, null, 2)}\n`, "utf8");
          console.log(`VDP golden report saved: workspace/${formatWorkspacePath(absOutput)}`);
        }
      } catch (error) {
        console.error(`VDP golden failed: ${error instanceof Error ? error.message : String(error)}`);
        process.exit(1);
      }
      break;
    }
    case "render-vdp": {
      messageBus.log("Main", "info", "Running VDP render...");
      try {
        if (!romPath) {
          console.error("Usage: render-vdp <rom-path> [frames] [output-path] [--region ntsc|pal]");
          process.exit(1);
        }
        const positionals: string[] = [];
        let region: VdpRegion = "ntsc";
        const rawArgs = process.argv.slice(4);
        for (let i = 0; i < rawArgs.length; i++) {
          const arg = rawArgs[i];
          if (arg === "--region") {
            const value = rawArgs[i + 1];
            if (value !== "ntsc" && value !== "pal") {
              console.error("--region must be 'ntsc' or 'pal'");
              process.exit(1);
            }
            region = value;
            i++;
          } else if (arg.startsWith("--")) {
            console.error(`Unknown option: ${arg}`);
            process.exit(1);
          } else {
            positionals.push(arg);
          }
        }
        let frames = 1;
        if (positionals[0] !== undefined) {
          if (!/^\d+$/.test(positionals[0]) || Number(positionals[0]) < 1 || Number(positionals[0]) > 600) {
            console.error("frames must be an integer in 1..600");
            process.exit(1);
          }
          frames = Number(positionals[0]);
        }
        let absOutput: string | null = null;
        if (positionals.length > 2) {
          console.error(`Unexpected argument: ${positionals[2]}`);
          process.exit(1);
        }
        if (positionals[1] !== undefined) {
          absOutput = await resolveExtractedOutputPath(positionals[1]);
          if (!/\.png$/i.test(absOutput)) {
            console.error("output-path must end with .png");
            process.exit(1);
          }
        }
        const absRom = await resolveExistingInsideWorkspace(romPath, "ROM path");
        const rom = fs.readFileSync(absRom);
        const maxSteps = Math.min(50_000_000, frames * 50000 + 1000);
        const result = runM68kEmulator(rom, {
          exceptionMode: "vector",
          sentinelReturn: false,
          maxSteps,
          maxFrames: frames,
          traceLimit: 0,
          vdpRegion: region,
          captureVdpFrames: [frames - 1],
        });
        const vdp = result.vdp;
        console.log(
          `VDP: ${vdp.region.toUpperCase()} ${vdp.activeWidth}x${vdp.activeHeight} (${vdp.h40 ? "H40" : "H32"}/${
            vdp.v30 ? "V30" : "V28"
          }), display ${vdp.flags.displayEnabled ? "on" : "off"}${
            vdp.flags.shadowHighlight ? ", shadow/highlight" : ""
          }, status ${vdp.status.toString(16).padStart(4, "0")}`,
        );
        console.log(
          `VDP timing: frame ${vdp.frame}, line ${vdp.line}/${vdp.linesPerFrame}, cycles ${vdp.cycles} (${vdp.cyclesPerLine}/line), V ${vdp.vCounter}, H ${vdp.hCounter}`,
        );
        console.log(
          `VDP DMA: transfers ${vdp.dma.transfers}, fills ${vdp.dma.fillOps}, copies ${vdp.dma.copyOps}, words ${vdp.dma.wordsTransferred}`,
        );
        console.log(
          `VDP interrupts: vblank ${vdp.interrupts.vblankCount}, hblank ${vdp.interrupts.hblankCount}; emulator stop: ${result.stopReason} after ${result.steps} step(s), ${result.frames} frame(s)`,
        );
        const frame = result.vdpFrames[0];
        if (!frame) {
          console.error(`No frame captured (stop: ${result.stopReason}, steps: ${result.steps})`);
          process.exit(1);
        }
        console.log(
          `Frame ${frame.frame}: ${frame.width}x${frame.height} RGBA, display ${frame.displayEnabled ? "on" : "off"}, sprite overflow ${
            frame.spriteOverflow ? 1 : 0
          }, collision ${frame.spriteCollision ? 1 : 0}`,
        );
        if (absOutput) {
          const rgba = Buffer.from(frame.rgbaBase64, "base64");
          const png = new PNG({ width: frame.width, height: frame.height });
          png.data = rgba;
          fs.mkdirSync(path.dirname(absOutput), { recursive: true });
          fs.writeFileSync(absOutput, PNG.sync.write(png));
          console.log(`VDP frame saved: workspace/${formatWorkspacePath(absOutput)}`);
        }
      } catch (error) {
        console.error(`VDP render failed: ${error instanceof Error ? error.message : String(error)}`);
        process.exit(1);
      }
      break;
    }
    case "render-audio": {
      messageBus.log("Main", "info", "Running audio render...");
      try {
        if (!romPath) {
          console.error(
            "Usage: render-audio <rom-path> [frames] [output-path] [--region ntsc|pal] [--sample-rate hz]",
          );
          process.exit(1);
        }
        const rawArgs = process.argv.slice(4);
        const positionals: string[] = [];
        let region: VdpRegion = "ntsc";
        let sampleRate = 44100;
        for (let i = 0; i < rawArgs.length; i++) {
          const arg = rawArgs[i];
          if (arg === "--region") {
            const value = rawArgs[i + 1];
            if (value !== "ntsc" && value !== "pal") {
              console.error("--region must be 'ntsc' or 'pal'");
              process.exit(1);
            }
            region = value;
            i++;
          } else if (arg === "--sample-rate") {
            const value = rawArgs[i + 1];
            if (!value || !/^\d+$/.test(value) || Number(value) < 1000 || Number(value) > 192000) {
              console.error("--sample-rate must be an integer in 1000..192000");
              process.exit(1);
            }
            sampleRate = Number(value);
            i++;
          } else if (arg.startsWith("--")) {
            console.error(`Unknown option: ${arg}`);
            process.exit(1);
          } else {
            positionals.push(arg);
          }
        }
        if (positionals.length > 2) {
          console.error(`Unexpected argument: ${positionals[2]}`);
          process.exit(1);
        }
        let frames = 60;
        if (positionals[0] !== undefined) {
          if (!/^\d+$/.test(positionals[0]) || Number(positionals[0]) < 1 || Number(positionals[0]) > 600) {
            console.error("frames must be an integer in 1..600");
            process.exit(1);
          }
          frames = Number(positionals[0]);
        }
        let absOutput: string | null = null;
        if (positionals[1] !== undefined) {
          absOutput = await resolveExtractedOutputPath(positionals[1]);
          if (!/\.wav$/i.test(absOutput)) {
            console.error("output-path must end with .wav");
            process.exit(1);
          }
        }
        const absRom = await resolveExistingInsideWorkspace(romPath, "ROM path");
        const rom = fs.readFileSync(absRom);
        const result = runM68kEmulator(rom, {
          exceptionMode: "vector",
          sentinelReturn: false,
          maxSteps: Math.min(100_000_000, frames * 60000 + 1000),
          maxFrames: frames,
          traceLimit: 0,
          vdpRegion: region,
          captureAudio: true,
          audioSampleRate: sampleRate,
        });
        const sound = result.sound;
        console.log(
          `Sound: Z80 ${sound.z80Reset ? "reset" : sound.busRequested ? "stopped" : "running"}, bank ${sound.bank}, Z80 steps ${sound.z80.steps}, YM2612 writes ${sound.ym.writes}, PSG writes ${sound.psg.writes}`,
        );
        console.log(
          `Emulator: ${result.stopReason} after ${result.frames} frame(s), ${result.steps} step(s), ${result.cycles} cycle(s)`,
        );
        const audio = result.audio;
        if (!audio || audio.frames === 0) {
          console.error(`No audio captured (stop: ${result.stopReason}, steps: ${result.steps})`);
          process.exit(1);
        }
        const bytes = Buffer.from(audio.pcmBase64, "base64");
        const pcm = new Int16Array(Math.floor(bytes.length / 2));
        for (let i = 0; i < pcm.length; i++) pcm[i] = bytes.readInt16LE(i * 2);
        let nonzero = 0;
        let peak = 0;
        let sumSquares = 0;
        for (let i = 0; i < pcm.length; i += 2) {
          const left = pcm[i] ?? 0;
          const right = pcm[i + 1] ?? 0;
          if (left !== 0 || right !== 0) nonzero++;
          const abs = Math.max(Math.abs(left), Math.abs(right));
          if (abs > peak) peak = abs;
          sumSquares += left * left + right * right;
        }
        const rms = pcm.length > 0 ? Math.sqrt(sumSquares / pcm.length) : 0;
        const wav = encodeWavPcm16(pcm, audio.sampleRate, 2);
        console.log(
          `Audio: ${audio.sampleRate} Hz stereo, ${audio.frames} sample frame(s), nonzero ${nonzero}, peak ${peak}, rms ${rms.toFixed(1)}`,
        );
        if (absOutput) {
          fs.mkdirSync(path.dirname(absOutput), { recursive: true });
          fs.writeFileSync(absOutput, Buffer.from(wav));
          console.log(`Audio WAV saved: workspace/${formatWorkspacePath(absOutput)}`);
        }
      } catch (error) {
        console.error(`Audio render failed: ${error instanceof Error ? error.message : String(error)}`);
        process.exit(1);
      }
      break;
    }
    case "emulate": {
      messageBus.log("Main", "info", "Running M68k emulator...");
      const toolArgs: Record<string, unknown> = { romPath };
      if (process.argv[4] !== undefined) toolArgs.address = process.argv[4];
      if (process.argv[5] !== undefined) toolArgs.maxSteps = process.argv[5];
      if (process.argv[6] !== undefined) toolArgs.outputPath = process.argv[6];

      const result = await new EmulatorStateTool().execute(toolArgs);
      if (!result.success) {
        console.error(`Emulation failed: ${result.error}`);
        process.exit(1);
      }
      const data = result.data as {
        entryPoint: string;
        steps: number;
        cycles: number;
        halted: boolean;
        stopReason: string;
        stopAddress: string;
        registers: {
          pc: string;
          sr: string;
          sp: string;
          d: string[];
          a: string[];
          flags: { c: boolean; v: boolean; z: boolean; n: boolean; x: boolean };
        };
        ioReads: Array<{ address: string; size: number; count: number }>;
        ioWrites: Array<{ address: string; size: number; count: number }>;
        trace: Array<{ step: number; address: string; opcode: string; instruction: string; cycles: number }>;
        warnings: string[];
        savedPath?: string | null;
      };
      console.log(
        `Emulator ${data.halted ? "halted" : "stopped"}: ${data.stopReason} at ${data.stopAddress} (entry ${data.entryPoint})`,
      );
      console.log(`Steps: ${data.steps}, cycles: ${data.cycles} (approximate)`);
      console.log(`PC: ${data.registers.pc}, SR: ${data.registers.sr}, SP: ${data.registers.sp}`);
      console.log(`D0-D7: ${data.registers.d.join(" ")}`);
      console.log(`A0-A7: ${data.registers.a.join(" ")}`);
      const f = data.registers.flags;
      console.log(
        `Flags: C=${f.c ? 1 : 0} V=${f.v ? 1 : 0} Z=${f.z ? 1 : 0} N=${f.n ? 1 : 0} X=${f.x ? 1 : 0}`,
      );
      if (data.ioReads.length > 0) {
        console.log(
          `I/O reads: ${data.ioReads.map((r) => `${r.address}[${r.size}]x${r.count}`).join(", ")}`,
        );
      }
      if (data.ioWrites.length > 0) {
        console.log(
          `I/O writes: ${data.ioWrites.map((r) => `${r.address}[${r.size}]x${r.count}`).join(", ")}`,
        );
      }
      if (data.trace.length > 0) {
        console.log(`Trace (last ${data.trace.length}):`);
        for (const entry of data.trace) {
          console.log(`  ${entry.step}. ${entry.address} ${entry.opcode}  ${entry.instruction} (${entry.cycles})`);
        }
      }
      for (const warning of data.warnings) console.log(`Warning: ${warning}`);
      if (data.savedPath) {
        console.log(`Emulator state saved: workspace/${formatWorkspacePath(data.savedPath)}`);
      }
      break;
    }
    case "full-reverse": {
      messageBus.log("Main", "info", "Running full reverse engineering pipeline...");
      const { llm, reason } = optionalLLM();
      try {
        const agent = new FullReverseAgent({ llm, llmUnavailableReason: reason });
        const result = await agent.reverse(romPath);
        const manifest = result.manifest;
        printFullReverseOutput(result);
        if (!manifest.ok) {
          console.error("Full reverse completed with errors; see report/manifest for details.");
          process.exit(1);
        }
        console.log(
          `Full reverse (ok): ${manifest.assets.length} asset(s), ${manifest.sound.tracks?.length ?? 0} track(s), ${
            manifest.logic.functions?.length ?? 0
          } function(s)`,
        );
      } catch (error) {
        console.error(`Full reverse failed: ${error instanceof Error ? error.message : String(error)}`);
        process.exit(1);
      }
      break;
    }
    case "extract-all": {
      messageBus.log("Main", "info", "Running extract-all pipeline...");
      const { llm, reason } = optionalLLM();
      let failed = false;
      let extractAllLinked: M68kLinkedProgram | undefined;
      let extractAllMarkup: unknown;
      let extractAllGameplay: unknown;
      let extractAllLifted: LiftedProgram | undefined;
      try {
        const agent = new FullReverseAgent({ llm, llmUnavailableReason: reason });
        const result = await agent.reverse(romPath);
        const manifest = result.manifest;
        printFullReverseOutput(result);
        if (manifest.graphics.status !== "ok") {
          // Графика (заглавный экран/палитра) — обязательная секция: без неё Remake Pack
          // может остаться без сцен, поэтому это ошибка конвейера, а не предупреждение.
          failed = true;
          console.error(
            `Full reverse graphics failed: ${manifest.graphics.error ?? "unknown error"}`,
          );
        }
        if (manifest.sound.status !== "ok" || manifest.logic.status !== "ok") {
          // Музыка/логика в full-reverse опциональны (например, SMPS без MIDI-экстрактора
          // или ROM без ручного logic.functions). Для extract-all это предупреждение, а не
          // ошибка: конвейер ремейка (ядро, markup, lifted, rules, pack) продолжает работу.
          console.warn(
            `Full reverse optional sections incomplete (sound: ${manifest.sound.status}, logic: ${manifest.logic.status}); continuing extract-all`,
          );
        }

        const game = manifest.game;
        // Этап 11.1: AOT-сборка M68k-ядра (IR + TS + WASM) на этапе сборки пака.
        try {
          const absRom = await resolveExistingInsideWorkspace(romPath, "ROM path");
          const rom = fs.readFileSync(absRom);
          const aotRequests: NativeCoreFunctionRequest[] = [];
          const seenIds = new Set<string>();
          for (const [index, fn] of (manifest.logic.functions ?? []).entries()) {
            let address: number;
            try {
              address = parseAddress(fn.address, `logic.functions[${index}].address`);
            } catch (error) {
              console.log(`Native core AOT: skipped '${fn.name}': ${error instanceof Error ? error.message : String(error)}`);
              continue;
            }
            if (address < 2 || (address & 1) !== 0) {
              console.log(`Native core AOT: skipped '${fn.name}': invalid even address 0x${address.toString(16)}`);
              continue;
            }
            if (address >= rom.length) {
              console.log(`Native core AOT: skipped '${fn.name}': address 0x${address.toString(16)} is outside ROM (${rom.length} bytes)`);
              continue;
            }
            let id = `function:${fn.key ?? index}`;
            while (seenIds.has(id)) id = `${id}_${index}`;
            seenIds.add(id);
            aotRequests.push({
              id,
              name: fn.name,
              address,
              instructionCount: Math.min(MAX_IR_INSTRUCTION_COUNT, Math.max(1, fn.instructionCount ?? 100)),
            });
          }
          if (aotRequests.length === 0 && rom.length >= 8) {
            const resetPc = (((rom[4] << 24) | (rom[5] << 16) | (rom[6] << 8) | rom[7]) >>> 0) >>> 0;
            if (resetPc >= 2 && (resetPc & 1) === 0 && resetPc < rom.length) {
              aotRequests.push({
                id: "entry:reset",
                name: "reset_entry",
                address: resetPc,
                instructionCount: 128,
              });
            }
          }
          if (aotRequests.length > 0) {
            await writeNativeCoreAot(rom, aotRequests, path.join("extracted", game, "core"), "extract-all");
          } else {
            console.log("Native core AOT: no functions/entry points to compile; skipped");
          }
        } catch (error) {
          failed = true;
          console.error(`Native core AOT failed: ${error instanceof Error ? error.message : String(error)}`);
        }

        // Этап 11.2: линковка всей программы (код/данные/RAM/jump-таблицы) и AOT общего ядра.
        try {
          const absRom = await resolveExistingInsideWorkspace(romPath, "ROM path");
          const rom = fs.readFileSync(absRom);
          const linkedResult = await writeLinkedCoreAot(rom, {}, path.join("extracted", game, "core"), "extract-all");
          extractAllLinked = linkedResult.linked;
        } catch (error) {
          failed = true;
          console.error(`Linked core AOT failed: ${error instanceof Error ? error.message : String(error)}`);
        }

        const context = sharedContext.getContext();
        const spriteConfigs = context.gameConfig?.graphics?.sprites;
        if (spriteConfigs && Object.keys(spriteConfigs).length > 0) {
          const spriteResult = await new SpriteExtractorTool().execute({
            romPath,
            sprites: spriteConfigs,
            game,
          });
          if (!spriteResult.success) {
            failed = true;
            console.error(`Sprites failed: ${spriteResult.error}`);
          } else {
            printSpriteExtraction(spriteResult.data as Parameters<typeof printSpriteExtraction>[0]);
          }
        } else {
          console.log("Sprites: graphics.sprites is not defined; skipped");
        }

        const levelConfigs = context.gameConfig?.levels;
        if (levelConfigs && Object.keys(levelConfigs).length > 0) {
          const levelResult = await new LevelExtractorTool().execute({
            romPath,
            levels: levelConfigs,
            game,
          });
          if (!levelResult.success) {
            failed = true;
            console.error(`Levels failed: ${levelResult.error}`);
          } else {
            printLevelExtraction(levelResult.data as Parameters<typeof printLevelExtraction>[0]);
          }
        } else {
          console.log("Levels: levels is not defined; skipped");
        }

        const gameplayConfig = context.gameConfig?.gameplay;
        const logicData = context.gameConfig?.logic?.data;
        const hasGameplay =
          (gameplayConfig !== undefined && Object.keys(gameplayConfig).length > 0) ||
          (logicData !== undefined && Object.keys(logicData).length > 0);
        if (hasGameplay) {
          try {
            const gameplayResult = await new GameplayAnalyzerAgent().analyze(romPath);
            extractAllGameplay = gameplayResult.asset;
            console.log(`Gameplay data saved: workspace/${formatWorkspacePath(gameplayResult.absolutePath)}`);
            console.log(
              `Gameplay: ${Object.keys(gameplayResult.asset.entities).length} entities, ${gameplayResult.asset.initialState.entities.length} placements, ${gameplayResult.asset.tables.length} table(s), ${gameplayResult.asset.entryPoints.length} entry point(s)`,
            );
            for (const warning of gameplayResult.warnings) console.log(`Warning: ${warning}`);
          } catch (error) {
            failed = true;
            console.error(`Gameplay failed: ${error instanceof Error ? error.message : String(error)}`);
          }
        } else {
          console.log("Gameplay: gameplay/logic.data is not defined; auto-generation will create gameplay.json");
        }

        // Этап 13.1: разметка изменяемости (сущности/функции/память/события/хуки)
        // из конфига, gameplay.json, карты кода и трасс; попадает в Base Pack.markup.
        try {
          const absRom = await resolveExistingInsideWorkspace(romPath, "ROM path");
          const rom = fs.readFileSync(absRom);
          const gameplayAbs = await resolveExtractedOutputPath(
            path.join("extracted", game, "gameplay", "gameplay.json"),
          );
          // Берём только ручной gameplay (из GameplayAnalyzerAgent этого прогона или
          // отредактированный вручную файл); собственный автогенерат не должен влиять
          // на markup/lifted/повторную генерацию (идемпотентность повторного extract-all).
          let gameplayAsset: unknown = extractAllGameplay;
          if (
            gameplayAsset === undefined &&
            fs.existsSync(gameplayAbs) &&
            fs.statSync(gameplayAbs).isFile()
          ) {
            try {
              const parsedGameplay = JSON.parse(fs.readFileSync(gameplayAbs, "utf-8")) as unknown;
              if (!isGeneratedGameplayAsset(parsedGameplay)) gameplayAsset = parsedGameplay;
            } catch (error) {
              console.error(
                `Mutability markup: gameplay.json parse failed: ${error instanceof Error ? error.message : String(error)}`,
              );
            }
          }
          extractAllGameplay = gameplayAsset;
          const report = analyzeRomMutabilityMarkup(rom, {
            id: game,
            ...(context.gameConfig !== undefined ? { config: context.gameConfig } : {}),
            ...(gameplayAsset !== undefined ? { gameplay: gameplayAsset } : {}),
          });
          extractAllMarkup = report;
          const absOutput = await resolveExtractedOutputPath(
            path.join("extracted", game, "analysis", "mutability_markup.json"),
          );
          fs.mkdirSync(path.dirname(absOutput), { recursive: true });
          fs.writeFileSync(absOutput, `${JSON.stringify(report, null, 2)}\n`, "utf8");
          console.log(
            `Mutability markup saved: workspace/${formatWorkspacePath(absOutput)} (mode ${report.mode}, functions ${report.summary.functions}, memory bindings ${report.summary.memoryBindings}, events ${report.summary.events}, hooks ${report.summary.hooks})`,
          );
        } catch (error) {
          failed = true;
          console.error(`Mutability markup failed: ${error instanceof Error ? error.message : String(error)}`);
        }

        // Этап 14.1: автоаннотация и подъём IR в читаемый TS по подсистемам.
        try {
          if (!extractAllLinked) throw new Error("linked M68k core is unavailable");
          const absRom = await resolveExistingInsideWorkspace(romPath, "ROM path");
          const rom = fs.readFileSync(absRom);
          const lifted = liftM68kProgram(rom, {
            game,
            linked: extractAllLinked,
            ...(context.gameConfig !== undefined ? { config: context.gameConfig } : {}),
            ...(extractAllGameplay !== undefined ? { gameplay: extractAllGameplay } : {}),
            ...(extractAllMarkup !== undefined ? { markup: extractAllMarkup } : {}),
          });
          const written = await writeLiftedProgramArtifact(
            lifted,
            path.join("extracted", game, "lifted", "lifted-program.json"),
          );
          extractAllLifted = lifted;
          console.log(
            `Lifted program saved: workspace/${formatWorkspacePath(written.reportAbs)} (subsystems ${lifted.summary.subsystems}, functions ${lifted.summary.functions}, annotations ${lifted.summary.annotations}, files ${lifted.files.length})`,
          );
        } catch (error) {
          failed = true;
          console.error(`Lift IR failed: ${error instanceof Error ? error.message : String(error)}`);
        }

        // Этап 14.3: автогенерация правил и данных без адаптеров под игру.
        // Ручные config/gameplay накладываются поверх как явные патчи.
        try {
          const absRom = await resolveExistingInsideWorkspace(romPath, "ROM path");
          const rom = fs.readFileSync(absRom);
          const generated = generateRules(rom, {
            game,
            ...(context.gameConfig !== undefined ? { config: context.gameConfig } : {}),
            ...(extractAllGameplay !== undefined ? { gameplay: extractAllGameplay } : {}),
            ...(extractAllMarkup !== undefined ? { markup: extractAllMarkup } : {}),
            ...(extractAllLifted !== undefined ? { lifted: extractAllLifted } : {}),
          });
          const reportPath = await resolveExtractedOutputPath(
            path.join("extracted", game, "gameplay", "generated-rules.json"),
          );
          const gameplayPath = await resolveExtractedOutputPath(
            path.join("extracted", game, "gameplay", "gameplay.json"),
          );
          fs.mkdirSync(path.dirname(reportPath), { recursive: true });
          fs.writeFileSync(reportPath, `${JSON.stringify(generated, null, 2)}\n`, "utf8");
          fs.writeFileSync(gameplayPath, `${JSON.stringify(generated.gameplay, null, 2)}\n`, "utf8");
          extractAllGameplay = generated.gameplay;
          console.log(`Generated rules saved: workspace/${formatWorkspacePath(reportPath)}`);
          console.log(
            `Generated gameplay: ${Object.keys(generated.gameplay.entities).length} entities, ${generated.gameplay.initialState.entities.length} placements, ${generated.gameplay.tables.length} table(s), ${generated.gameplay.constants ? Object.keys(generated.gameplay.constants).length : 0} constant(s), ${generated.gameplay.entryPoints.length} entry point(s), confidence H/M/L ${generated.summary.highConfidence}/${generated.summary.mediumConfidence}/${generated.summary.lowConfidence}`,
          );
          for (const warning of generated.warnings) console.log(`Warning: ${warning}`);
        } catch (error) {
          failed = true;
          console.error(`Generate rules failed: ${error instanceof Error ? error.message : String(error)}`);
        }

        // Этап 16.1: поток экранов (титул → меню → выбор → брифинг → HUD → победа/поражение)
        // из скрипта ввода и кадров-сцен конфига; PNG и манифест идут в Builder для сцен пака.
        const screensConfig = context.gameConfig?.remake?.screens;
        if (screensConfig) {
          try {
            const absRom = await resolveExistingInsideWorkspace(romPath, "ROM path");
            const rom = fs.readFileSync(absRom);
            const screensDir = await resolveExtractedOutputPath(
              path.join("extracted", game, "graphics", "screens"),
            );
            const screenResult = extractScreenFlow(rom, {
              game,
              config: screensConfig,
              outputDir: screensDir,
            });
            console.log(
              `Screen flow saved: workspace/${formatWorkspacePath(screenResult.manifestPath)} (${screenResult.manifest.captures.length} screen(s), ${screenResult.manifest.frames} frame(s))`,
            );
          } catch (error) {
            failed = true;
            console.error(`Screen flow failed: ${error instanceof Error ? error.message : String(error)}`);
          }
        } else {
          console.log("Screen flow: remake.screens is not defined; skipped");
        }

        // Этап 16.2: строки ROM + глифы шрифта игры в extracted/<game>/texts/
        // (texts.json + font.json); Builder переносит их в pack.texts/fonts и сцены.
        const textsConfig = context.gameConfig?.remake?.texts;
        if (textsConfig) {
          try {
            const absRom = await resolveExistingInsideWorkspace(romPath, "ROM path");
            const rom = fs.readFileSync(absRom);
            const textsDir = await resolveExtractedOutputPath(
              path.join("extracted", game, "texts"),
            );
            const textsResult = extractTexts(rom, {
              game,
              config: textsConfig,
              outputDir: textsDir,
            });
            console.log(
              `Texts saved: workspace/${formatWorkspacePath(textsResult.manifestPath)} (${textsResult.manifest.strings.length} string(s), font '${textsResult.manifest.font.id}' ${textsResult.manifest.font.width}x${textsResult.manifest.font.height}, ${textsResult.manifest.overlays.length} overlay(s))`,
            );
            for (const warning of textsResult.manifest.warnings) console.log(`Warning: ${warning}`);
          } catch (error) {
            failed = true;
            console.error(`Texts extraction failed: ${error instanceof Error ? error.message : String(error)}`);
          }
        } else {
          console.log("Texts: remake.texts is not defined; skipped");
        }

        // Этап 16.3: реальные тайлсеты/метатайлы/палитры/карты миссий и спрайты/анимации
        // из VDP-кадров (remake.graphics); Builder переносит их в pack.tilesets/levels/sprites.
        const remakeGraphicsConfig = context.gameConfig?.remake?.graphics;
        if (remakeGraphicsConfig) {
          try {
            const absRom = await resolveExistingInsideWorkspace(romPath, "ROM path");
            const rom = fs.readFileSync(absRom);
            const graphicsRoot = await resolveExtractedOutputPath(path.join("extracted", game));
            const screensRaw = context.gameConfig?.remake?.screens as
              | { region?: "ntsc" | "pal"; events?: ReadonlyArray<{ frame: number; buttons: readonly string[] }> }
              | undefined;
            const screensInput =
              screensRaw?.events !== undefined
                ? {
                    ...(screensRaw.region !== undefined ? { region: screensRaw.region } : {}),
                    events: screensRaw.events.map((event) => ({
                      frame: event.frame,
                      buttons: [...event.buttons],
                    })),
                  }
                : undefined;
            const graphicsResult = extractRemakeGraphics(rom, {
              game,
              config: remakeGraphicsConfig,
              outputRoot: graphicsRoot,
              ...(screensInput !== undefined ? { screensInput } : {}),
            });
            console.log(
              `Remake graphics saved: workspace/${formatWorkspacePath(graphicsResult.manifestPath)} (${graphicsResult.tilesets.length} tileset(s), ${graphicsResult.levelPaths.length} level(s), ${graphicsResult.spritePaths.length} sprite(s))`,
            );
            for (const warning of graphicsResult.manifest.warnings) console.log(`Warning: ${warning}`);
          } catch (error) {
            failed = true;
            console.error(`Remake graphics failed: ${error instanceof Error ? error.message : String(error)}`);
          }
        } else {
          console.log("Remake graphics: remake.graphics is not defined; skipped");
        }

        // Этап 16.4: боевые треки и SFX из sound-map (sounds/remake_audio.json + SoundBank/MIDI),
        // Builder переносит их в pack.audio.tracks/sfx/cues и привязки сцен/bindings.
        const remakeAudioConfig = context.gameConfig?.remake?.audio;
        if (remakeAudioConfig) {
          try {
            const absRom = await resolveExistingInsideWorkspace(romPath, "ROM path");
            const rom = fs.readFileSync(absRom);
            const soundsDir = await resolveExtractedOutputPath(
              path.join("extracted", game, "sounds"),
            );
            const audioResult = extractRemakeAudio(rom, {
              game,
              config: remakeAudioConfig,
              outputDir: soundsDir,
              ...(context.gameConfig?.sounds !== undefined
                ? { soundsConfig: context.gameConfig.sounds }
                : {}),
            });
            console.log(
              `Remake audio saved: workspace/${formatWorkspacePath(audioResult.manifestPath)} (${audioResult.manifest.tracks.length} track(s), ${audioResult.manifest.sfx.length} SFX, ${audioResult.midiPaths.length} MIDI)`,
            );
            for (const warning of audioResult.manifest.warnings) console.log(`Warning: ${warning}`);
          } catch (error) {
            failed = true;
            console.error(`Remake audio failed: ${error instanceof Error ? error.message : String(error)}`);
          }
        } else {
          console.log("Remake audio: remake.audio is not defined; skipped");
        }

        // Этап 17.2: data-driven игровая модель из таблиц/файлов ROM
        // (extracted/<game>/game-model/game_model.json + extraction.json); Builder переносит её в pack.
        const gameModelConfig = context.gameConfig?.remake?.gameModel;
        if (gameModelConfig) {
          try {
            const absRom = await resolveExistingInsideWorkspace(romPath, "ROM path");
            const rom = fs.readFileSync(absRom);
            const gameModelDir = await resolveExtractedOutputPath(
              path.join("extracted", game, "game-model"),
            );
            const gameModelResult = extractGameModel(rom, {
              game,
              config: gameModelConfig,
              outputDir: gameModelDir,
            });
            const model = gameModelResult.model;
            const summary = gameModelResult.report.summary;
            console.log(
              `Game model saved: workspace/${formatWorkspacePath(gameModelResult.modelPath)} (units ${Object.keys(model.units).length}, buildings ${Object.keys(model.buildings).length}, missions ${Object.keys(model.missions).length}, scripts ${summary.scripts}, confidence H/M/L ${summary.highConfidence}/${summary.mediumConfidence}/${summary.lowConfidence})`,
            );
            for (const warning of gameModelResult.report.warnings) console.log(`Warning: ${warning}`);
          } catch (error) {
            failed = true;
            console.error(`Game model extraction failed: ${error instanceof Error ? error.message : String(error)}`);
          }
        } else {
          console.log("Game model: remake.gameModel is not defined; skipped");
        }

        try {
          const remakeResult = await exportRemakePack({ game });
          printRemakeExport(remakeResult);
        } catch (error) {
          failed = true;
          console.error(`Remake export failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      } catch (error) {
        console.error(`Extract all failed: ${error instanceof Error ? error.message : String(error)}`);
        process.exit(1);
      }
      if (failed) {
        console.error("Extract all completed with errors; see report/manifest for details.");
        process.exit(1);
      }
      console.log("Extract all completed");
      break;
    }
  }

  messageBus.log("Main", "info", "Pipeline completed");
}

main().catch((error) => {
  console.error("Fatal error:", error);
  process.exit(1);
});
