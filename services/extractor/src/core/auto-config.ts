// Этап 10.5: автогенерация autoconfig с evidence/confidence и diff с ручным конфигом.
// Композиция уже существующих авторазборщиков (code-map, data-map, sound-map, vdp-assets):
// никаких ручных адресов, LLM или новых эвристик распознавания — только сборка черновика
// конфига игры, доказательств и сравнение с ручным `workspace/games-configs/<game>.json`.

import { z } from "zod";
import { canonicalJson, sha256Hex } from "@ai-gen-reverser/contracts/content-hash.js";
import {
  analyzeRomCodeMap,
  type CodeMapOptions,
  type CodeMapReport,
} from "./code-map.js";
import {
  analyzeRomDataMap,
  type DataMapOptions,
  type DataMapReport,
  type DataMapSummary,
  type DataMapTableCandidate,
  type DataTableEncoding,
} from "./data-map.js";
import {
  analyzeRomSoundMap,
  type SoundMapOptions,
  type SoundMapReport,
  type SoundMapSummary,
  type SoundMapSongCandidate,
  type SoundMapPatchTableCandidate,
} from "./sound-map.js";
import {
  extractVdpAssetsFromRom,
  type VdpAssetsReport,
  type VdpAssetsRomOptions,
} from "./vdp-assets.js";

export const AUTO_CONFIG_SCHEMA_VERSION = 1 as const;
export const AUTO_CONFIG_FORMAT = "autoconfig" as const;
export const AUTO_CONFIG_SOURCE_VERSION = "0.1.0";
/** Для полного покрытия GEMS-песен (Dune: 160 статических кандидатов) по умолчанию берём максимум sound-map. */
export const DEFAULT_AUTO_CONFIG_MAX_SONGS = 256;
export const DEFAULT_AUTO_CONFIG_MAX_DIFF_ENTRIES = 64;
export const MAX_AUTO_CONFIG_MAX_DIFF_ENTRIES = 10_000;

const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/, "expected lowercase sha256 hex");
const hexAddressSchema = z.string().regex(/^0x[0-9A-F]{6}$/, "expected 0x + 6 uppercase hex digits");
const nonNegativeInt = z.number().int().min(0);
const positiveInt = z.number().int().positive();
const confidenceSchema = z.enum(["high", "medium", "low"]);
const sectionStatusSchema = z.enum(["derived", "partial", "not-derived"]);

export type AutoConfigConfidence = z.infer<typeof confidenceSchema>;
export type AutoConfigSectionStatus = z.infer<typeof sectionStatusSchema>;

export class AutoConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AutoConfigError";
  }
}

// ---------------------------------------------------------------------------
// Заголовок ROM и вспомогательные функции
// ---------------------------------------------------------------------------

interface RomHeaderSummary {
  consoleName: string;
  domesticName: string;
  overseasName: string;
  title: string;
  region: string;
}

function readAscii(rom: Uint8Array, start: number, end: number): string {
  const slice = rom.subarray(start, Math.min(end, rom.length));
  let text = "";
  for (const byte of slice) {
    if (byte === 0) break;
    text += byte >= 0x20 && byte <= 0x7e ? String.fromCharCode(byte) : " ";
  }
  return text.trim();
}

function readRomHeader(rom: Uint8Array): RomHeaderSummary | null {
  if (rom.length < 0x200) return null;
  const consoleName = readAscii(rom, 0x100, 0x110);
  const domesticName = readAscii(rom, 0x120, 0x150);
  const overseasName = readAscii(rom, 0x150, 0x180);
  return {
    consoleName,
    domesticName,
    overseasName,
    title: domesticName || overseasName || "Unknown ROM",
    region: readAscii(rom, 0x1f0, 0x1f3),
  };
}

function hexAddress(value: number, width = 6): string {
  return `0x${(value >>> 0).toString(16).toUpperCase().padStart(width, "0")}`;
}

function trimText(value: string, max = 240): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

function limitEvidence(values: readonly string[], max = 6): string[] {
  return values.slice(0, max).map((value) => trimText(value));
}

function worstConfidence(values: readonly AutoConfigConfidence[]): AutoConfigConfidence {
  if (values.includes("low")) return "low";
  if (values.includes("medium")) return "medium";
  return "high";
}

// ---------------------------------------------------------------------------
// Схемы отчёта
// ---------------------------------------------------------------------------

const evidenceEntrySchema = z
  .object({
    path: z.string().min(1).max(300),
    confidence: confidenceSchema,
    evidence: z.array(z.string().min(1)).min(1),
  })
  .strict();

const sectionSchema = z
  .object({
    name: z.string().min(1).max(64),
    status: sectionStatusSchema,
    confidence: confidenceSchema,
    evidence: z.array(z.string().min(1)).min(1),
  })
  .strict();

const codeMapConfigSchema = z
  .object({
    maxFunctions: positiveInt,
    maxInstructions: positiveInt,
    maxInstructionsPerFunction: positiveInt,
    maxJumpTableEntries: positiveInt,
    fuzz: z
      .object({
        iterations: nonNegativeInt,
        frames: nonNegativeInt,
        seed: nonNegativeInt,
        maxStepsPerRun: positiveInt,
        region: z.enum(["ntsc", "pal"]),
      })
      .strict(),
  })
  .strict();

const dataMapConfigSchema = z
  .object({
    maxTables: positiveInt,
    maxTexts: positiveInt,
    maxRules: positiveInt,
    minTextLength: positiveInt,
    maxTableSpanBytes: positiveInt,
    maxStaticTableElements: positiveInt,
    fuzz: z
      .object({
        iterations: nonNegativeInt,
        frames: nonNegativeInt,
        seed: nonNegativeInt,
        maxStepsPerRun: positiveInt,
        region: z.enum(["ntsc", "pal"]),
        maxMemoryRecords: positiveInt,
      })
      .strict(),
  })
  .strict();

const soundMapConfigSchema = z
  .object({
    frames: positiveInt,
    region: z.enum(["ntsc", "pal"]),
    cyclesPerFrame: positiveInt,
    maxSteps: positiveInt,
    audioSampleRate: positiveInt,
    maxSongs: positiveInt,
    maxPatchTables: positiveInt,
    musicDurationTicks: positiveInt,
    sfxDurationTicks: positiveInt,
    maxTraceAddresses: positiveInt,
    trace: z.boolean(),
  })
  .strict();

const vdpAssetsConfigSchema = z
  .object({
    mode: z.enum(["emulator", "trace"]),
    framesRequested: nonNegativeInt,
    analyzedFrames: positiveInt,
    firstFrame: nonNegativeInt,
    lastFrame: nonNegativeInt,
    region: z.enum(["ntsc", "pal"]),
    maxScenes: positiveInt,
    maxSpriteFrames: positiveInt,
    maxAnimations: nonNegativeInt,
    maxLevels: nonNegativeInt,
    maxAnimationFrames: positiveInt,
    sheetWidth: positiveInt,
  })
  .strict();

const draftSceneSchema = z
  .object({
    id: z.string().min(1),
    kind: z.enum(["static", "dynamic", "scrolling"]),
    startFrame: nonNegativeInt,
    endFrame: nonNegativeInt,
    frameCount: positiveInt,
    width: positiveInt,
    height: positiveInt,
  })
  .strict();

const draftSpriteSchema = z
  .object({
    id: z.string().min(1),
    width: positiveInt,
    height: positiveInt,
    observations: positiveInt,
  })
  .strict();

const draftAnimationSchema = z
  .object({
    id: z.string().min(1),
    slot: nonNegativeInt,
    frameCount: positiveInt,
    loop: z.boolean(),
    repetitions: positiveInt,
  })
  .strict();

const draftLevelSchema = z
  .object({
    id: z.string().min(1),
    sceneId: z.string().min(1),
    plane: z.enum(["A", "B"]),
    columns: positiveInt,
    rows: positiveInt,
    scrollable: z.boolean(),
  })
  .strict();

const draftDriverSchema = z
  .object({
    address: hexAddressSchema,
    size: positiveInt.optional(),
    compression: z.literal("kosinski").optional(),
  })
  .strict();

const draftSongSchema = z
  .object({
    bankAddress: hexAddressSchema,
    songId: nonNegativeInt,
    durationTicks: positiveInt,
  })
  .strict();

const draftPatchTableSchema = z
  .object({
    id: z.string().min(1),
    kind: z.enum(["fm", "psg", "dac"]),
    address: hexAddressSchema,
    recordCount: nonNegativeInt,
  })
  .strict();

const draftFunctionSchema = z
  .object({
    address: hexAddressSchema,
    instructionCount: positiveInt,
  })
  .strict();

const draftTableFieldSchema = z
  .object({
    name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
    offset: nonNegativeInt,
    type: z.enum(["u8", "i8", "u16", "i16", "u32", "i32"]),
  })
  .strict();

const draftTableSchema = z
  .object({
    address: hexAddressSchema,
    entrySize: z.number().int().min(1).max(256),
    count: z.number().int().min(1).max(4096),
    fields: z.array(draftTableFieldSchema).min(1).max(64),
  })
  .strict();

export const autoConfigDraftSchema = z
  .object({
    id: z.string().min(1).max(128),
    name: z.string().min(1).max(500),
    soundDriver: z.enum(["GEMS", "SMPS", "custom"]).optional(),
    knownCompression: z.array(z.string().min(1).max(64)).max(32),
    graphics: z
      .object({
        vdp: z
          .object({
            scenes: z.array(draftSceneSchema),
            sprites: z.array(draftSpriteSchema),
            animations: z.array(draftAnimationSchema),
            levels: z.array(draftLevelSchema),
          })
          .strict(),
      })
      .strict()
      .optional(),
    sounds: z
      .object({
        z80Driver: draftDriverSchema.optional(),
        music: z.record(z.string().min(1).max(128), draftSongSchema).optional(),
        sfx: z.record(z.string().min(1).max(128), draftSongSchema).optional(),
        patchTables: z.array(draftPatchTableSchema).optional(),
      })
      .strict()
      .optional(),
    logic: z
      .object({
        functions: z.record(z.string().min(1).max(128), draftFunctionSchema).optional(),
        data: z
          .object({
            tables: z.record(z.string().min(1).max(128), draftTableSchema).optional(),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export type AutoConfigDraft = z.infer<typeof autoConfigDraftSchema>;

const codeMapCoverageSchema = z
  .object({
    functionCount: nonNegativeInt,
    instructionCount: nonNegativeInt,
    directCallCount: nonNegativeInt,
    indirectCallCount: nonNegativeInt,
    resolvedIndirectCallCount: nonNegativeInt,
    jumpTableCount: nonNegativeInt,
    dataReferenceCount: nonNegativeInt,
    fuzzExecutedInstructions: nonNegativeInt,
    fuzzExecutedRomInstructions: nonNegativeInt,
    fuzzCoveredStaticInstructions: nonNegativeInt,
    fuzzDiscoveredEntryPoints: nonNegativeInt,
    functionsReachedByFuzz: nonNegativeInt,
    functionCoverageRatio: z.number().min(0).max(1),
  })
  .strict();

const textSampleSchema = z
  .object({
    id: z.string().min(1),
    text: z.string(),
    confidence: confidenceSchema,
  })
  .strict();

const ruleSampleSchema = z
  .object({
    id: z.string().min(1),
    hexValue: z.string().min(1),
    role: z.enum(["threshold", "mask", "modifier", "constant"]),
    confidence: confidenceSchema,
  })
  .strict();

const soundDriverSampleSchema = z
  .object({
    driver: z.enum(["GEMS", "SMPS", "custom", "unknown"]),
    confidence: confidenceSchema,
    romAddress: hexAddressSchema.nullable(),
    size: positiveInt.nullable(),
    compression: z.literal("kosinski").nullable(),
  })
  .strict();

const autoConfigSourcesSchema = z
  .object({
    codeMap: z
      .object({
        functions: nonNegativeInt,
        entryPoints: nonNegativeInt,
        directCalls: nonNegativeInt,
        indirectCalls: nonNegativeInt,
        jumpTables: nonNegativeInt,
        dataReferences: nonNegativeInt,
        unresolvedTargets: nonNegativeInt,
        generatedFunctions: nonNegativeInt,
        coverage: codeMapCoverageSchema,
      })
      .strict(),
    dataMap: z
      .object({
        tableCount: nonNegativeInt,
        textCount: nonNegativeInt,
        ruleCount: nonNegativeInt,
        runtimeRomReads: nonNegativeInt,
        runtimeRomReadAddresses: nonNegativeInt,
        generatedTables: nonNegativeInt,
        skippedTables: nonNegativeInt,
        textSamples: z.array(textSampleSchema),
        ruleSamples: z.array(ruleSampleSchema),
      })
      .strict(),
    soundMap: z
      .object({
        driver: soundDriverSampleSchema,
        songCount: nonNegativeInt,
        musicSongCount: nonNegativeInt,
        sfxSongCount: nonNegativeInt,
        patchTableCount: nonNegativeInt,
        fmTableCount: nonNegativeInt,
        psgTableCount: nonNegativeInt,
        dacTableCount: nonNegativeInt,
        trace: z.boolean(),
        generatedSongs: nonNegativeInt,
        generatedPatchTables: nonNegativeInt,
      })
      .strict(),
    vdpAssets: z
      .object({
        analyzedFrames: positiveInt,
        region: z.enum(["ntsc", "pal"]),
        summary: z
          .object({
            frames: positiveInt,
            displayEnabledFrames: nonNegativeInt,
            displayDisabledFrames: nonNegativeInt,
            scenes: nonNegativeInt,
            staticScenes: nonNegativeInt,
            dynamicScenes: nonNegativeInt,
            scrollingScenes: nonNegativeInt,
            palettes: nonNegativeInt,
            tiles: nonNegativeInt,
            spriteFrames: nonNegativeInt,
            animations: nonNegativeInt,
            levels: nonNegativeInt,
            artifacts: nonNegativeInt,
          })
          .strict(),
      })
      .strict(),
  })
  .strict();

export type AutoConfigSources = z.infer<typeof autoConfigSourcesSchema>;

const diffEntrySchema = z
  .object({
    key: z.string().min(1),
    status: z.enum(["match", "mismatch", "auto-only", "manual-only"]),
    auto: z.unknown().optional(),
    manual: z.unknown().optional(),
    note: z.string().min(1).max(1000).optional(),
    confidence: confidenceSchema.optional(),
  })
  .strict();

export type AutoConfigDiffEntry = z.infer<typeof diffEntrySchema>;

const diffGroupSchema = z
  .object({
    matched: z.array(diffEntrySchema),
    mismatched: z.array(diffEntrySchema),
    autoOnly: z.array(diffEntrySchema),
    manualOnly: z.array(diffEntrySchema),
    autoOnlyCount: nonNegativeInt,
    manualOnlyCount: nonNegativeInt,
    truncated: z.boolean(),
  })
  .strict();

const diffSectionGapSchema = z
  .object({
    path: z.string().min(1).max(300),
    reason: z.string().min(1).max(1000),
  })
  .strict();

export const autoConfigDiffSchema = z
  .object({
    manual: z
      .object({
        id: z.string().optional(),
        name: z.string().optional(),
        soundDriver: z.string().optional(),
        sections: z.array(z.string().min(1)),
      })
      .strict(),
    summary: z
      .object({
        matchedFields: nonNegativeInt,
        mismatchedFields: nonNegativeInt,
        autoOnlyFields: nonNegativeInt,
        manualOnlyFields: nonNegativeInt,
        matchedEntries: nonNegativeInt,
        mismatchedEntries: nonNegativeInt,
        autoOnlyEntries: nonNegativeInt,
        manualOnlyEntries: nonNegativeInt,
        truncated: z.boolean(),
        matchRatio: z.number().min(0).max(1),
      })
      .strict(),
    groups: z
      .object({
        fields: diffGroupSchema,
        songs: diffGroupSchema,
        patchTables: diffGroupSchema,
        functions: diffGroupSchema,
        tables: diffGroupSchema,
      })
      .strict(),
    manualOnlySections: z.array(diffSectionGapSchema),
    warnings: z.array(z.string().min(1)),
  })
  .strict();

export type AutoConfigDiff = z.infer<typeof autoConfigDiffSchema>;

const summarySchema = z
  .object({
    evidenceCount: nonNegativeInt,
    sections: nonNegativeInt,
    derivedSections: nonNegativeInt,
    partialSections: nonNegativeInt,
    notDerivedSections: nonNegativeInt,
    generatedFunctions: nonNegativeInt,
    generatedTables: nonNegativeInt,
    generatedSongs: nonNegativeInt,
    generatedPatchTables: nonNegativeInt,
    vdpScenes: nonNegativeInt,
    vdpSprites: nonNegativeInt,
    vdpAnimations: nonNegativeInt,
    vdpLevels: nonNegativeInt,
    hasDiff: z.boolean(),
  })
  .strict();

export type AutoConfigSummary = z.infer<typeof summarySchema>;

export const autoConfigReportSchema = z
  .object({
    schemaVersion: z.literal(AUTO_CONFIG_SCHEMA_VERSION),
    format: z.literal(AUTO_CONFIG_FORMAT),
    source: z.object({ engine: z.string().min(1), version: z.string().min(1) }).strict(),
    rom: z.object({ size: positiveInt, sha256: sha256Schema }).strict(),
    config: z
      .object({
        codeMap: codeMapConfigSchema,
        dataMap: dataMapConfigSchema,
        soundMap: soundMapConfigSchema,
        vdpAssets: vdpAssetsConfigSchema,
      })
      .strict(),
    confidence: confidenceSchema,
    evidence: z.array(evidenceEntrySchema),
    sections: z.array(sectionSchema),
    draft: autoConfigDraftSchema,
    sources: autoConfigSourcesSchema,
    summary: summarySchema,
    diff: autoConfigDiffSchema.optional(),
    warnings: z.array(z.string().min(1)),
  })
  .strict();

export type AutoConfigReport = z.infer<typeof autoConfigReportSchema>;

// ---------------------------------------------------------------------------
// Опции и запуск авторазбора
// ---------------------------------------------------------------------------

export interface AutoConfigLimits {
  /** Максимум сгенерированных функций в черновике (code-map всё равно вернёт все). */
  maxDraftFunctions?: number;
  maxDraftTables?: number;
  maxDiffEntries?: number;
}

export interface AutoConfigOptions {
  /** Slug игры; по умолчанию `rom_<sha8>`. */
  id?: string;
  /** Название игры; по умолчанию из заголовка ROM. */
  name?: string;
  codeMap?: CodeMapOptions;
  dataMap?: DataMapOptions;
  soundMap?: SoundMapOptions;
  vdpAssets?: VdpAssetsRomOptions;
  /** Ручной конфиг игры (объект JSON) для diff. */
  manualConfig?: unknown;
  limits?: AutoConfigLimits;
}

function resolveLimits(limits: AutoConfigLimits | undefined): Required<AutoConfigLimits> {
  const maxDraftFunctions = limits?.maxDraftFunctions ?? 100_000;
  const maxDraftTables = limits?.maxDraftTables ?? 4096;
  const maxDiffEntries = limits?.maxDiffEntries ?? DEFAULT_AUTO_CONFIG_MAX_DIFF_ENTRIES;
  if (!Number.isInteger(maxDraftFunctions) || maxDraftFunctions < 1 || maxDraftFunctions > 100_000) {
    throw new AutoConfigError("limits.maxDraftFunctions must be an integer in 1..100000");
  }
  if (!Number.isInteger(maxDraftTables) || maxDraftTables < 0 || maxDraftTables > 4096) {
    throw new AutoConfigError("limits.maxDraftTables must be an integer in 0..4096");
  }
  if (
    !Number.isInteger(maxDiffEntries) ||
    maxDiffEntries < 1 ||
    maxDiffEntries > MAX_AUTO_CONFIG_MAX_DIFF_ENTRIES
  ) {
    throw new AutoConfigError(`limits.maxDiffEntries must be an integer in 1..${MAX_AUTO_CONFIG_MAX_DIFF_ENTRIES}`);
  }
  return { maxDraftFunctions, maxDraftTables, maxDiffEntries };
}

function resolveIdentity(
  rom: Uint8Array,
  sha256: string,
  header: RomHeaderSummary | null,
  options: AutoConfigOptions,
): { id: string; name: string; idEvidence: string; nameEvidence: string; nameConfidence: AutoConfigConfidence } {
  const id = options.id ?? `rom_${sha256.slice(0, 8)}`;
  if (!IDENTIFIER.test(id) || id.length > 128) {
    throw new AutoConfigError(
      "id must match /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/ (simple slug without spaces)",
    );
  }
  const name = options.name ?? header?.title ?? "Unknown ROM";
  if (name.trim().length === 0 || name.length > 500) {
    throw new AutoConfigError("name must be a non-empty string up to 500 characters");
  }
  return {
    id,
    name,
    idEvidence: options.id !== undefined ? "id provided by caller" : `id derived from ROM sha256 ${sha256.slice(0, 8)}`,
    nameEvidence:
      options.name !== undefined
        ? "name provided by caller"
        : header && header.title !== "Unknown ROM"
          ? `ROM header title (0x120..0x14F / 0x150..0x17F): ${trimText(header.title, 120)}`
          : "ROM header title is empty; fallback name used",
    nameConfidence: options.name !== undefined ? "high" : header && header.title !== "Unknown ROM" ? "medium" : "low",
  };
}

function tableEncodingForSize(size: 1 | 2 | 4): DataTableEncoding {
  return size === 1 ? "u8" : size === 2 ? "u16be" : "u32be";
}

function tableRepresentable(table: DataMapTableCandidate): boolean {
  if (table.elementSize !== 1 && table.elementSize !== 2 && table.elementSize !== 4) return false;
  if (table.encoding !== tableEncodingForSize(table.elementSize)) return false;
  if (table.recordStride !== table.elementSize) return false;
  if (table.recordStride < 1 || table.recordStride > 256) return false;
  if (table.elementCount < 1 || table.elementCount > 4096) return false;
  return true;
}

function functionConfidence(fn: CodeMapReport["functions"][number]): AutoConfigConfidence {
  const candidates = fn.nameCandidates;
  if (candidates.some((candidate) => candidate.confidence === "high")) return "high";
  if (candidates.some((candidate) => candidate.confidence === "medium")) return "medium";
  return "low";
}

function functionEvidence(fn: CodeMapReport["functions"][number]): string[] {
  const lines: string[] = [];
  if (fn.nameCandidates.length > 0) {
    for (const candidate of fn.nameCandidates.slice(0, 3)) {
      lines.push(`${candidate.name} (${candidate.confidence}): ${candidate.evidence[0] ?? "name candidate"}`);
    }
  } else {
    lines.push("no name candidates; function boundaries from code-map");
  }
  lines.push(
    `${fn.hexAddress}..${fn.hexEndAddress}, ${fn.instructionCount} instruction(s), sources: ${fn.entrySources.join("+")}${
      fn.reachedByFuzz ? ", reached by fuzz" : ""
    }`,
  );
  return limitEvidence(lines, 5);
}

export interface AutoConfigDetailedAnalysis {
  report: AutoConfigReport;
  codeMap: CodeMapReport;
  dataMap: DataMapReport;
  soundMap: SoundMapReport;
  vdpAssets: VdpAssetsReport;
}

function buildAutoConfigSync(rom: Uint8Array, options: AutoConfigOptions): AutoConfigDetailedAnalysis {
  if (!(rom instanceof Uint8Array) || rom.length < 0x200) {
    throw new AutoConfigError("ROM must be at least 0x200 bytes (Genesis header)");
  }
  const limits = resolveLimits(options.limits);
  const sha256 = sha256Hex(rom);
  const header = readRomHeader(rom);
  const identity = resolveIdentity(rom, sha256, header, options);

  const codeMap = analyzeRomCodeMap(rom, options.codeMap ?? {});
  const dataMap = analyzeRomDataMap(rom, options.dataMap ?? {});
  const soundOptions: SoundMapOptions = {
    ...options.soundMap,
    trace: options.soundMap?.trace ?? false,
    maxSongs: options.soundMap?.maxSongs ?? DEFAULT_AUTO_CONFIG_MAX_SONGS,
  };
  const soundAnalysis = analyzeRomSoundMap(rom, soundOptions);
  const soundMap = soundAnalysis.report;
  const vdpAnalysis = extractVdpAssetsFromRom(rom, options.vdpAssets ?? {});
  const vdpAssets = vdpAnalysis.report;

  const evidence: AutoConfigReport["evidence"] = [];
  const addEvidence = (path: string, confidence: AutoConfigConfidence, lines: readonly string[]): void => {
    const cleaned = lines.map((line) => line.trim()).filter((line) => line.length > 0);
    evidence.push({
      path,
      confidence,
      evidence: limitEvidence(cleaned.length > 0 ? cleaned : [`${path} derived`]),
    });
  };

  addEvidence("id", "high", [identity.idEvidence]);
  addEvidence("name", identity.nameConfidence, [identity.nameEvidence]);

  const draft: AutoConfigDraft = {
    id: identity.id,
    name: identity.name,
    knownCompression: [],
  };

  // -------------------------------------------------------------------------
  // Звук: водитель, песни, таблицы патчей
  // -------------------------------------------------------------------------
  const soundEvidenceLines: string[] = [];
  const driverInfo = soundMap.driver;
  if (driverInfo.driver !== "unknown") {
    draft.soundDriver = driverInfo.driver;
    addEvidence("soundDriver", driverInfo.confidence, [
      `sound-map driver: ${driverInfo.driver} (${driverInfo.confidence}, mode ${driverInfo.mode})`,
      ...driverInfo.evidence,
    ]);
    soundEvidenceLines.push(`soundDriver: ${driverInfo.driver} (${driverInfo.confidence})`);
  } else {
    soundEvidenceLines.push("soundDriver: not derived (unknown driver)");
  }

  const draftSounds: NonNullable<AutoConfigDraft["sounds"]> = {};
  if (driverInfo.romAddress !== null) {
    const driver: NonNullable<AutoConfigDraft["sounds"]>["z80Driver"] = {
      address: hexAddress(driverInfo.romAddress),
      ...(driverInfo.size !== null && driverInfo.size > 0 ? { size: driverInfo.size } : {}),
      ...(driverInfo.compression === "kosinski" ? { compression: "kosinski" as const } : {}),
    };
    draftSounds.z80Driver = driver;
    addEvidence("sounds.z80Driver", driverInfo.confidence, [
      `sound-map driver image at ${hexAddress(driverInfo.romAddress)}${
        driverInfo.size !== null ? `, ${driverInfo.size} byte(s)` : ""
      }${driverInfo.compression ? `, ${driverInfo.compression}` : ""}`,
      ...driverInfo.evidence,
    ]);
    soundEvidenceLines.push(
      `z80Driver: ${driver.address}${driver.size !== undefined ? ` (${driver.size} bytes)` : ""}`,
    );
  }

  const music: Record<string, NonNullable<NonNullable<AutoConfigDraft["sounds"]>["music"]>[string]> = {};
  const sfx: Record<string, NonNullable<NonNullable<AutoConfigDraft["sounds"]>["sfx"]>[string]> = {};
  const songEvidence: string[] = [];
  for (const song of soundMap.songs) {
    const entry = {
      bankAddress: hexAddress(song.bankAddress),
      songId: song.songId,
      durationTicks: Math.max(1, song.durationTicks),
    };
    if (song.kind === "music") music[song.id] = entry;
    else sfx[song.id] = entry;
    addEvidence(`sounds.${song.kind}.${song.id}`, song.confidence, [
      `${song.kind} ${song.id}: bank ${entry.bankAddress}, song ${song.songId}, ${song.trackCount} track(s), ${song.noteCount} note(s), ${entry.durationTicks} tick(s)`,
      ...song.evidence,
      ...song.references.slice(0, 2).map((ref) => `${ref.kind}: ${ref.evidence}`),
    ]);
  }
  if (Object.keys(music).length > 0) draftSounds.music = music;
  if (Object.keys(sfx).length > 0) draftSounds.sfx = sfx;
  if (Object.keys(music).length + Object.keys(sfx).length > 0) {
    songEvidence.push(
      `songs: ${soundMap.songs.length} candidate(s) (music ${Object.keys(music).length}, sfx ${Object.keys(sfx).length})`,
    );
  }

  const patchTables: NonNullable<AutoConfigDraft["sounds"]>["patchTables"] = [];
  for (const table of soundMap.patchTables) {
    patchTables.push({
      id: table.id,
      kind: table.kind,
      address: hexAddress(table.address),
      recordCount: table.recordCount,
    });
    addEvidence(`sounds.patchTables.${table.id}`, table.confidence, [
      `${table.kind} patch table at ${hexAddress(table.address)}, ${table.recordCount} record(s)`,
      ...table.evidence,
      ...table.references.slice(0, 2).map((ref) => `${ref.kind}: ${ref.evidence}`),
    ]);
  }
  if (patchTables.length > 0) draftSounds.patchTables = patchTables;

  if (Object.keys(draftSounds).length > 0) draft.sounds = draftSounds;
  if (patchTables.length > 0) {
    soundEvidenceLines.push(
      `patchTables: ${patchTables.length} (FM ${patchTables.filter((t) => t.kind === "fm").length}, PSG ${
        patchTables.filter((t) => t.kind === "psg").length
      }, DAC ${patchTables.filter((t) => t.kind === "dac").length})`,
    );
  }
  if (soundMap.summary.artifactCount > 0) {
    soundEvidenceLines.push(
      `sound-map artifacts: ${soundMap.summary.artifactCount} (MIDI ${soundMap.summary.midiArtifactCount}, WAV ${soundMap.summary.wavArtifactCount}) not embedded; run sound-map for files`,
    );
  }

  // -------------------------------------------------------------------------
  // Логика и данные
  // -------------------------------------------------------------------------
  const functions: Record<string, { address: string; instructionCount: number }> = {};
  let generatedFunctions = 0;
  for (const fn of codeMap.functions) {
    if (generatedFunctions >= limits.maxDraftFunctions) break;
    if (fn.instructionCount < 1) continue;
    functions[fn.key] = {
      address: fn.hexAddress,
      instructionCount: fn.instructionCount,
    };
    addEvidence(`logic.functions.${fn.key}`, functionConfidence(fn), functionEvidence(fn));
    generatedFunctions++;
  }

  const tables: Record<
    string,
    { address: string; entrySize: number; count: number; fields: Array<{ name: string; offset: number; type: "u8" | "u16" | "u32" }> }
  > = {};
  let generatedTables = 0;
  let skippedTables = 0;
  for (const table of dataMap.tables) {
    if (!tableRepresentable(table) || generatedTables >= limits.maxDraftTables) {
      skippedTables++;
      continue;
    }
    const type = table.elementSize === 1 ? "u8" : table.elementSize === 2 ? "u16" : "u32";
    tables[table.id] = {
      address: hexAddress(table.address),
      entrySize: table.recordStride,
      count: table.elementCount,
      fields: [{ name: "value", offset: 0, type }],
    };
    addEvidence(`logic.data.tables.${table.id}`, table.confidence, [
      `${table.role} ${table.elementCount} x ${table.elementSize} byte(s) (stride ${table.recordStride}) at ${table.hexAddress}`,
      ...table.evidence,
      ...table.references.slice(0, 2).map((ref) => `${ref.kind}: ${ref.evidence}`),
    ]);
    generatedTables++;
  }

  const draftLogic: NonNullable<AutoConfigDraft["logic"]> = {};
  if (Object.keys(functions).length > 0) draftLogic.functions = functions;
  if (Object.keys(tables).length > 0) draftLogic.data = { tables };
  if (Object.keys(draftLogic).length > 0) draft.logic = draftLogic;

  // -------------------------------------------------------------------------
  // Графика: VDP-состояние без декодеров (не ROM-адреса сжатых блобов)
  // -------------------------------------------------------------------------
  const vdp = vdpAssets;
  draft.graphics = {
    vdp: {
      scenes: vdp.scenes.map((scene) => ({
        id: scene.id,
        kind: scene.kind,
        startFrame: scene.startFrame,
        endFrame: scene.endFrame,
        frameCount: scene.frameCount,
        width: scene.width,
        height: scene.height,
      })),
      sprites: vdp.sprites.map((sprite) => ({
        id: sprite.id,
        width: sprite.width,
        height: sprite.height,
        observations: sprite.observations,
      })),
      animations: vdp.animations.map((animation) => ({
        id: animation.id,
        slot: animation.slot,
        frameCount: animation.frameCount,
        loop: animation.loop,
        repetitions: animation.repetitions,
      })),
      levels: vdp.levels.map((level) => ({
        id: level.id,
        sceneId: level.sceneId,
        plane: level.plane,
        columns: level.columns,
        rows: level.rows,
        scrollable: level.scrollable,
      })),
    },
  };
  for (const scene of vdp.scenes) {
    addEvidence(`graphics.vdp.scenes.${scene.id}`, "medium", [
      `${scene.kind} scene, frames ${scene.startFrame}..${scene.endFrame} (${scene.frameCount}), ${scene.width}x${scene.height}`,
      `VDP state reconstruction; representative frame ${scene.representativeFrame}`,
    ]);
  }
  for (const sprite of vdp.sprites) {
    addEvidence(`graphics.vdp.sprites.${sprite.id}`, "medium", [
      `SAT sprite frame ${sprite.width}x${sprite.height}, ${sprite.observations} observation(s), frames ${sprite.firstFrame}..${sprite.lastFrame}`,
    ]);
  }
  for (const animation of vdp.animations) {
    addEvidence(`graphics.vdp.animations.${animation.id}`, "medium", [
      `SAT slot ${animation.slot}, ${animation.frameCount} frame(s), loop ${animation.loop}, repetitions ${animation.repetitions}`,
    ]);
  }
  for (const level of vdp.levels) {
    addEvidence(`graphics.vdp.levels.${level.id}`, "medium", [
      `plane ${level.plane} ${level.columns}x${level.rows}${
        level.scrollable ? ", scrollable" : ""
      }, scene ${level.sceneId}`,
    ]);
  }

  // -------------------------------------------------------------------------
  // Секции и итоговая уверенность
  // -------------------------------------------------------------------------
  const sections: AutoConfigReport["sections"] = [
    {
      name: "identity",
      status: "derived",
      confidence: identity.nameConfidence,
      evidence: [identity.idEvidence, identity.nameEvidence],
    },
    {
      name: "sound",
      status: driverInfo.driver === "unknown" ? "partial" : Object.keys(draftSounds).length > 0 ? "partial" : "not-derived",
      confidence: driverInfo.driver === "unknown" ? "low" : driverInfo.confidence,
      evidence: limitEvidence(
        soundEvidenceLines.length > 0
          ? soundEvidenceLines
          : ["sound-map did not derive driver, songs or patch tables"],
      ),
    },
    {
      name: "logic",
      status: Object.keys(functions).length > 0 ? "derived" : "not-derived",
      confidence: Object.keys(functions).length > 0 ? "medium" : "low",
      evidence: [
        `code-map: ${codeMap.functions.length} function(s), ${codeMap.entryPoints.length} entry point(s), generated ${generatedFunctions}`,
      ],
    },
    {
      name: "data",
      status: generatedTables > 0 ? "derived" : dataMap.tables.length > 0 ? "partial" : "not-derived",
      confidence: generatedTables > 0 ? "medium" : "low",
      evidence: limitEvidence([
        `data-map: tables ${dataMap.summary.tableCount}, texts ${dataMap.summary.textCount}, rules ${dataMap.summary.ruleCount}`,
        `generated tables ${generatedTables}${skippedTables > 0 ? `, skipped ${skippedTables} (non-simple layout)` : ""}`,
        "texts/rules stay in data-map report; only simple stride==elementSize tables become GameConfig tables",
      ]),
    },
    {
      name: "graphics",
      status: "partial",
      confidence: vdp.warnings.length > 0 ? "medium" : "medium",
      evidence: limitEvidence([
        `vdp-assets: scenes ${vdp.summary.scenes}, sprites ${vdp.summary.spriteFrames}, animations ${vdp.summary.animations}, levels ${vdp.summary.levels}`,
        "VDP state produces decoded assets without compression formats; compressed ROM source addresses are not inferred",
        ...vdp.warnings.slice(0, 2),
      ]),
    },
    {
      name: "compression",
      status: "not-derived",
      confidence: "low",
      evidence: ["knownCompression is not inferred: autoconfig uses VDP assets that need no decompression format"],
    },
    {
      name: "gameplay",
      status: "not-derived",
      confidence: "low",
      evidence: ["gameplay entities/rules/initial state require semantic modeling or manual config"],
    },
  ];

  const overallConfidence = worstConfidence(
    sections
      .filter((section) => section.status !== "not-derived")
      .map((section) => section.confidence),
  );

  const warnings: string[] = [
    ...codeMap.warnings.map((warning) => `code-map: ${warning}`),
    ...dataMap.warnings.map((warning) => `data-map: ${warning}`),
    ...soundMap.warnings.map((warning) => `sound-map: ${warning}`),
    ...vdp.warnings.map((warning) => `vdp-assets: ${warning}`),
  ];
  if (patchTables.length > 0) {
    warnings.push(
      "autoconfig lists patch tables flat (sounds.patchTables); grouping tables into named sounds.patches sets is not guessed",
    );
  }
  if (soundMap.summary.songCount > 0 && soundOptions.trace === false) {
    warnings.push(
      "sound trace disabled: sound-map songs/tables rely on static code-map references (confidence medium); enable sound trace for stronger evidence",
    );
  }

  const sources: AutoConfigSources = {
    codeMap: {
      functions: codeMap.functions.length,
      entryPoints: codeMap.entryPoints.length,
      directCalls: codeMap.directCalls.length,
      indirectCalls: codeMap.indirectCalls.length,
      jumpTables: codeMap.jumpTables.length,
      dataReferences: codeMap.dataReferences.length,
      unresolvedTargets: codeMap.unresolvedTargets.length,
      generatedFunctions,
      coverage: codeMap.coverage,
    },
    dataMap: {
      tableCount: dataMap.summary.tableCount,
      textCount: dataMap.summary.textCount,
      ruleCount: dataMap.summary.ruleCount,
      runtimeRomReads: dataMap.summary.runtimeRomReads,
      runtimeRomReadAddresses: dataMap.summary.runtimeRomReadAddresses,
      generatedTables,
      skippedTables,
      textSamples: dataMap.texts.slice(0, 5).map((text) => ({
        id: text.id,
        text: text.text,
        confidence: text.confidence,
      })),
      ruleSamples: dataMap.rules.slice(0, 5).map((rule) => ({
        id: rule.id,
        hexValue: rule.hexValue,
        role: rule.role,
        confidence: rule.confidence,
      })),
    },
    soundMap: {
      driver: {
        driver: driverInfo.driver,
        confidence: driverInfo.confidence,
        romAddress: driverInfo.romAddress !== null ? driverInfo.hexRomAddress : null,
        size: driverInfo.size,
        compression: driverInfo.compression ?? null,
      },
      songCount: soundMap.summary.songCount,
      musicSongCount: soundMap.summary.musicSongCount,
      sfxSongCount: soundMap.summary.sfxSongCount,
      patchTableCount: soundMap.summary.patchTableCount,
      fmTableCount: soundMap.summary.fmTableCount,
      psgTableCount: soundMap.summary.psgTableCount,
      dacTableCount: soundMap.summary.dacTableCount,
      trace: soundMap.config.trace,
      generatedSongs: Object.keys(music).length + Object.keys(sfx).length,
      generatedPatchTables: patchTables.length,
    },
    vdpAssets: {
      analyzedFrames: vdp.config.analyzedFrames,
      region: vdp.config.region,
      summary: vdp.summary,
    },
  };

  const baseReport: AutoConfigReport = {
    schemaVersion: AUTO_CONFIG_SCHEMA_VERSION,
    format: AUTO_CONFIG_FORMAT,
    source: { engine: "ai-gen-reverser", version: AUTO_CONFIG_SOURCE_VERSION },
    rom: { size: rom.length, sha256 },
    config: {
      codeMap: codeMap.config,
      dataMap: dataMap.config,
      soundMap: soundMap.config,
      vdpAssets: vdp.config,
    },
    confidence: overallConfidence,
    evidence,
    sections,
    draft,
    sources,
    summary: {
      evidenceCount: evidence.length,
      sections: sections.length,
      derivedSections: sections.filter((section) => section.status === "derived").length,
      partialSections: sections.filter((section) => section.status === "partial").length,
      notDerivedSections: sections.filter((section) => section.status === "not-derived").length,
      generatedFunctions,
      generatedTables,
      generatedSongs: Object.keys(music).length + Object.keys(sfx).length,
      generatedPatchTables: patchTables.length,
      vdpScenes: vdp.scenes.length,
      vdpSprites: vdp.sprites.length,
      vdpAnimations: vdp.animations.length,
      vdpLevels: vdp.levels.length,
      hasDiff: false,
    },
    warnings,
  };

  let report: AutoConfigReport = baseReport;
  if (options.manualConfig !== undefined) {
    const diff = diffAutoConfigWithManualConfig(report, options.manualConfig, {
      maxEntries: limits.maxDiffEntries,
    });
    report = {
      ...report,
      summary: { ...report.summary, hasDiff: true },
      diff,
      warnings: [...report.warnings, ...diff.warnings],
    };
  }
  return { report, codeMap, dataMap, soundMap, vdpAssets };
}

function validateBuiltAutoConfig(analysis: AutoConfigDetailedAnalysis): AutoConfigDetailedAnalysis {
  const validation = validateAutoConfigReport(analysis.report);
  if (!validation.success) {
    throw new AutoConfigError(`internal autoconfig report validation failed: ${validation.errors.join("; ")}`);
  }
  return analysis;
}

/** Синхронно строит отчёт `autoconfig` v1: черновик конфига + evidence/confidence (+ diff). */
export function analyzeRomAutoConfig(
  rom: Uint8Array,
  options: AutoConfigOptions = {},
): AutoConfigReport {
  return validateBuiltAutoConfig(buildAutoConfigSync(rom, options)).report;
}

/** То же, что `analyzeRomAutoConfig`, но вместе со всеми вложенными отчётами авторазборщиков (без повторного прогона). */
export function analyzeRomAutoConfigDetailed(
  rom: Uint8Array,
  options: AutoConfigOptions = {},
): AutoConfigDetailedAnalysis {
  return validateBuiltAutoConfig(buildAutoConfigSync(rom, options));
}

// ---------------------------------------------------------------------------
// Diff с ручным конфигом
// ---------------------------------------------------------------------------

interface ManualSong {
  key: string;
  kind: "music" | "sfx";
  bankAddress: number;
  songId: number;
  durationTicks?: number;
}

interface ManualPatchAddress {
  key: string;
  kind: "fm" | "psg" | "dac";
  address: number;
  patchKey: string;
}

interface ManualFunction {
  key: string;
  address: number;
  instructionCount?: number;
}

interface ManualTable {
  key: string;
  address: number;
  entrySize?: number;
  count?: number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseAddressNumber(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isInteger(value) && value >= 0 && value <= 0xffffff ? value : null;
  }
  if (typeof value === "string") {
    const text = value.trim();
    if (/^0x[0-9a-fA-F]+$/.test(text)) {
      const parsed = Number.parseInt(text.slice(2), 16);
      return Number.isInteger(parsed) && parsed >= 0 && parsed <= 0xffffff ? parsed : null;
    }
    if (/^\d+$/.test(text)) {
      const parsed = Number(text);
      return Number.isInteger(parsed) && parsed >= 0 && parsed <= 0xffffff ? parsed : null;
    }
  }
  return null;
}

function recordOf(value: unknown): Record<string, unknown> {
  return isPlainRecord(value) ? value : {};
}

function groupFrom(
  matched: AutoConfigDiffEntry[],
  mismatched: AutoConfigDiffEntry[],
  autoOnly: AutoConfigDiffEntry[],
  manualOnly: AutoConfigDiffEntry[],
  limit: number,
): AutoConfigDiff["groups"]["fields"] {
  return {
    matched,
    mismatched,
    autoOnly: autoOnly.slice(0, limit),
    manualOnly: manualOnly.slice(0, limit),
    autoOnlyCount: autoOnly.length,
    manualOnlyCount: manualOnly.length,
    truncated: autoOnly.length > limit || manualOnly.length > limit,
  };
}

function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

interface ManualConfigDiffOptions {
  maxEntries?: number;
}

/**
 * Сравнивает сгенерированный autoconfig с ручным конфигом игры.
 * Адреса нормализуются (hex-строки/числа), песни и таблицы патчей — по естественным ключам
 * (bank+songId, kind+address), функции/таблицы данных — по адресу.
 */
export function diffAutoConfigWithManualConfig(
  report: AutoConfigReport,
  manualConfig: unknown,
  options: ManualConfigDiffOptions = {},
): AutoConfigDiff {
  if (!isPlainRecord(manualConfig)) {
    throw new AutoConfigError("manual config must be a JSON object");
  }
  const limit = options.maxEntries ?? DEFAULT_AUTO_CONFIG_MAX_DIFF_ENTRIES;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_AUTO_CONFIG_MAX_DIFF_ENTRIES) {
    throw new AutoConfigError(`maxEntries must be an integer in 1..${MAX_AUTO_CONFIG_MAX_DIFF_ENTRIES}`);
  }
  const manual = manualConfig;
  const draft = report.draft;
  const warnings: string[] = [];
  const confidenceByPath = new Map(report.evidence.map((entry) => [entry.path, entry.confidence]));

  const fieldMatched: AutoConfigDiffEntry[] = [];
  const fieldMismatched: AutoConfigDiffEntry[] = [];
  const fieldAutoOnly: AutoConfigDiffEntry[] = [];
  const fieldManualOnly: AutoConfigDiffEntry[] = [];

  const compareField = (
    key: string,
    autoValue: unknown,
    manualValue: unknown,
    options?: { equal?: boolean; autoPreview?: unknown; manualPreview?: unknown; note?: string },
  ): void => {
    const equal = options?.equal ?? Object.is(autoValue, manualValue);
    const entry: AutoConfigDiffEntry = {
      key,
      status: equal ? "match" : "mismatch",
      auto: options?.autoPreview !== undefined ? options.autoPreview : autoValue,
      manual: options?.manualPreview !== undefined ? options.manualPreview : manualValue,
      ...(options?.note ? { note: options.note } : {}),
      ...(confidenceByPath.get(key) ? { confidence: confidenceByPath.get(key) } : {}),
    };
    (equal ? fieldMatched : fieldMismatched).push(entry);
  };

  if (typeof manual.id === "string") compareField("id", draft.id, manual.id);
  if (typeof manual.name === "string") compareField("name", draft.name, manual.name);
  if (typeof manual.soundDriver === "string") {
    if (draft.soundDriver === undefined) {
      fieldManualOnly.push({
        key: "soundDriver",
        status: "manual-only",
        manual: manual.soundDriver,
        note: "sound driver was not derived from ROM",
      });
    } else {
      compareField("soundDriver", draft.soundDriver, manual.soundDriver);
    }
  }
  if (manual.knownCompression !== undefined) {
    fieldManualOnly.push({
      key: "knownCompression",
      status: "manual-only",
      manual: manual.knownCompression,
      note: "compression formats are not auto-derived; VDP extraction path needs no decoders",
    });
  }

  const manualSounds = recordOf(manual.sounds);
  const manualDriver = recordOf(manualSounds.z80Driver);
  const autoDriver = draft.sounds?.z80Driver;
  if (Object.keys(manualDriver).length > 0) {
    if (!autoDriver) {
      fieldManualOnly.push({
        key: "sounds.z80Driver",
        status: "manual-only",
        manual: manualDriver,
        note: "driver image was not derived from ROM",
      });
    } else {
      const manualAddress = parseAddressNumber(manualDriver.address);
      if (manualAddress === null) {
        warnings.push("manual sounds.z80Driver.address is not a valid 24-bit address; skipped");
      } else {
        compareField("sounds.z80Driver.address", autoDriver.address, hexAddress(manualAddress), {
          autoPreview: autoDriver.address,
          manualPreview: hexAddress(manualAddress),
          equal: parseAddressNumber(autoDriver.address) === manualAddress,
        });
      }
      if (manualDriver.size !== undefined) {
        const manualSize = numberOrUndefined(manualDriver.size);
        if (manualSize === undefined || !Number.isInteger(manualSize)) {
          warnings.push("manual sounds.z80Driver.size is not an integer; skipped");
        } else if (autoDriver.size === undefined) {
          fieldManualOnly.push({
            key: "sounds.z80Driver.size",
            status: "manual-only",
            manual: manualSize,
            note: "driver size was not derived from ROM",
          });
        } else {
          compareField("sounds.z80Driver.size", autoDriver.size, manualSize);
        }
      }
      if (manualDriver.compression !== undefined) {
        if (autoDriver.compression === undefined) {
          fieldManualOnly.push({
            key: "sounds.z80Driver.compression",
            status: "manual-only",
            manual: manualDriver.compression,
            note: "driver compression was not derived from ROM",
          });
        } else {
          compareField("sounds.z80Driver.compression", autoDriver.compression, manualDriver.compression);
        }
      }
    }
  }

  // --- Песни ---------------------------------------------------------------
  const autoSongs: ManualSong[] = [];
  for (const [key, song] of Object.entries(draft.sounds?.music ?? {})) {
    const bank = parseAddressNumber(song.bankAddress);
    if (bank === null) continue;
    autoSongs.push({ key, kind: "music", bankAddress: bank, songId: song.songId, durationTicks: song.durationTicks });
  }
  for (const [key, song] of Object.entries(draft.sounds?.sfx ?? {})) {
    const bank = parseAddressNumber(song.bankAddress);
    if (bank === null) continue;
    autoSongs.push({ key, kind: "sfx", bankAddress: bank, songId: song.songId, durationTicks: song.durationTicks });
  }
  const manualSongs: ManualSong[] = [];
  for (const kind of ["music", "sfx"] as const) {
    const section = recordOf(manualSounds[kind]);
    for (const [key, raw] of Object.entries(section)) {
      if (!isPlainRecord(raw)) continue;
      const bank = parseAddressNumber(raw.bankAddress);
      const songId = numberOrUndefined(raw.songId);
      if (bank === null || songId === undefined || !Number.isInteger(songId) || songId < 0) {
        warnings.push(`manual sounds.${kind}.${key} has invalid bankAddress/songId; skipped`);
        continue;
      }
      manualSongs.push({
        key,
        kind,
        bankAddress: bank,
        songId,
        ...(typeof raw.durationTicks === "number" && Number.isInteger(raw.durationTicks)
          ? { durationTicks: raw.durationTicks }
          : {}),
      });
    }
  }
  const autoSongByKey = new Map(
    autoSongs.map((song) => [`${hexAddress(song.bankAddress)}:${song.songId}`, song]),
  );
  const manualSongByKey = new Map(
    manualSongs.map((song) => [`${hexAddress(song.bankAddress)}:${song.songId}`, song]),
  );
  const songMatched: AutoConfigDiffEntry[] = [];
  const songMismatched: AutoConfigDiffEntry[] = [];
  const songAutoOnly: AutoConfigDiffEntry[] = [];
  const songManualOnly: AutoConfigDiffEntry[] = [];
  for (const key of [...new Set([...autoSongByKey.keys(), ...manualSongByKey.keys()])].sort()) {
    const autoSong = autoSongByKey.get(key);
    const manualSong = manualSongByKey.get(key);
    const parseKey = (item: ManualSong) => `${hexAddress(item.bankAddress)}:${item.songId}`;
    if (autoSong && manualSong) {
      const notes: string[] = [];
      let equal = true;
      if (autoSong.kind !== manualSong.kind) {
        equal = false;
        notes.push(`kind auto=${autoSong.kind}, manual=${manualSong.kind}`);
      }
      if (
        manualSong.durationTicks !== undefined &&
        autoSong.durationTicks !== undefined &&
        autoSong.durationTicks !== manualSong.durationTicks
      ) {
        equal = false;
        notes.push(`durationTicks auto=${autoSong.durationTicks}, manual=${manualSong.durationTicks}`);
      }
      (equal ? songMatched : songMismatched).push({
        key,
        status: equal ? "match" : "mismatch",
        auto: {
          key: autoSong.key,
          kind: autoSong.kind,
          bankAddress: hexAddress(autoSong.bankAddress),
          songId: autoSong.songId,
          durationTicks: autoSong.durationTicks,
        },
        manual: {
          key: manualSong.key,
          kind: manualSong.kind,
          bankAddress: hexAddress(manualSong.bankAddress),
          songId: manualSong.songId,
          ...(manualSong.durationTicks !== undefined ? { durationTicks: manualSong.durationTicks } : {}),
        },
        ...(notes.length > 0 ? { note: notes.join("; ") } : {}),
        ...(confidenceByPath.get(`sounds.${autoSong.kind}.${autoSong.key}`)
          ? { confidence: confidenceByPath.get(`sounds.${autoSong.kind}.${autoSong.key}`)! }
          : {}),
      });
    } else if (autoSong) {
      songAutoOnly.push({
        key,
        status: "auto-only",
        auto: {
          key: autoSong.key,
          kind: autoSong.kind,
          bankAddress: hexAddress(autoSong.bankAddress),
          songId: autoSong.songId,
          durationTicks: autoSong.durationTicks,
        },
        note: "candidate found by autoconfig but not listed manually",
      });
    } else if (manualSong) {
      songManualOnly.push({
        key: parseKey(manualSong),
        status: "manual-only",
        manual: {
          key: manualSong.key,
          kind: manualSong.kind,
          bankAddress: hexAddress(manualSong.bankAddress),
          songId: manualSong.songId,
          ...(manualSong.durationTicks !== undefined ? { durationTicks: manualSong.durationTicks } : {}),
        },
        note: "manual song not found by autoconfig",
      });
    }
  }

  // --- Таблицы патчей ------------------------------------------------------
  const autoPatch: ManualPatchAddress[] = [];
  for (const table of draft.sounds?.patchTables ?? []) {
    const address = parseAddressNumber(table.address);
    if (address === null) continue;
    autoPatch.push({ key: `${table.kind}:${hexAddress(address)}`, kind: table.kind, address, patchKey: table.id });
  }
  const manualPatch: ManualPatchAddress[] = [];
  const manualPatches = recordOf(manualSounds.patches);
  for (const [patchKey, raw] of Object.entries(manualPatches)) {
    if (!isPlainRecord(raw)) continue;
    const fields: Array<[string, "fm" | "psg" | "dac"]> = [
      ["fmTableAddress", "fm"],
      ["psgTableAddress", "psg"],
      ["pcmTableAddress", "dac"],
    ];
    for (const [field, kind] of fields) {
      if (raw[field] === undefined) continue;
      const address = parseAddressNumber(raw[field]);
      if (address === null) {
        warnings.push(`manual sounds.patches.${patchKey}.${field} is not a valid 24-bit address; skipped`);
        continue;
      }
      const key = `${kind}:${hexAddress(address)}`;
      if (!manualPatch.some((item) => item.key === key)) {
        manualPatch.push({ key, kind, address, patchKey });
      }
    }
  }
  const autoPatchByKey = new Map(autoPatch.map((item) => [item.key, item]));
  const manualPatchByKey = new Map(manualPatch.map((item) => [item.key, item]));
  const patchMatched: AutoConfigDiffEntry[] = [];
  const patchMismatched: AutoConfigDiffEntry[] = [];
  const patchAutoOnly: AutoConfigDiffEntry[] = [];
  const patchManualOnly: AutoConfigDiffEntry[] = [];
  for (const key of [...new Set([...autoPatchByKey.keys(), ...manualPatchByKey.keys()])].sort()) {
    const autoItem = autoPatchByKey.get(key);
    const manualItem = manualPatchByKey.get(key);
    if (autoItem && manualItem) {
      const table = (draft.sounds?.patchTables ?? []).find((item) => item.id === autoItem.patchKey);
      patchMatched.push({
        key,
        status: "match",
        auto: { kind: autoItem.kind, address: hexAddress(autoItem.address), id: autoItem.patchKey, recordCount: table?.recordCount },
        manual: { kind: manualItem.kind, address: hexAddress(manualItem.address), patchKey: manualItem.patchKey },
        ...(confidenceByPath.get(`sounds.patchTables.${autoItem.patchKey}`)
          ? { confidence: confidenceByPath.get(`sounds.patchTables.${autoItem.patchKey}`)! }
          : {}),
      });
    } else if (autoItem) {
      patchAutoOnly.push({
        key,
        status: "auto-only",
        auto: { kind: autoItem.kind, address: hexAddress(autoItem.address), id: autoItem.patchKey },
        note: "patch table candidate found by autoconfig but not listed manually",
      });
    } else if (manualItem) {
      patchManualOnly.push({
        key,
        status: "manual-only",
        manual: { kind: manualItem.kind, address: hexAddress(manualItem.address), patchKey: manualItem.patchKey },
        note: "manual patch table not found by autoconfig",
      });
    }
  }

  // --- Функции -------------------------------------------------------------
  const autoFunctions: ManualFunction[] = [];
  for (const [key, fn] of Object.entries(draft.logic?.functions ?? {})) {
    const address = parseAddressNumber(fn.address);
    if (address === null) continue;
    autoFunctions.push({ key, address, instructionCount: fn.instructionCount });
  }
  const manualFunctions: ManualFunction[] = [];
  const manualLogicFunctions = recordOf(recordOf(manual.logic).functions);
  for (const [key, raw] of Object.entries(manualLogicFunctions)) {
    if (!isPlainRecord(raw)) continue;
    const address = parseAddressNumber(raw.address);
    if (address === null) {
      warnings.push(`manual logic.functions.${key}.address is not a valid 24-bit address; skipped`);
      continue;
    }
    const instructionCount = numberOrUndefined(raw.instructionCount);
    manualFunctions.push({
      key,
      address,
      ...(instructionCount !== undefined && Number.isInteger(instructionCount)
        ? { instructionCount }
        : {}),
    });
  }
  const autoFnByAddr = new Map(autoFunctions.map((fn) => [fn.address, fn]));
  const manualFnByAddr = new Map(manualFunctions.map((fn) => [fn.address, fn]));
  const fnMatched: AutoConfigDiffEntry[] = [];
  const fnMismatched: AutoConfigDiffEntry[] = [];
  const fnAutoOnly: AutoConfigDiffEntry[] = [];
  const fnManualOnly: AutoConfigDiffEntry[] = [];
  for (const address of [...new Set([...autoFnByAddr.keys(), ...manualFnByAddr.keys()])].sort((a, b) => a - b)) {
    const autoFn = autoFnByAddr.get(address);
    const manualFn = manualFnByAddr.get(address);
    if (autoFn && manualFn) {
      const notes: string[] = [];
      let equal = true;
      if (
        manualFn.instructionCount !== undefined &&
        autoFn.instructionCount !== manualFn.instructionCount
      ) {
        equal = false;
        notes.push(
          `instructionCount auto=${autoFn.instructionCount}, manual=${manualFn.instructionCount}`,
        );
      }
      if (autoFn.key !== manualFn.key) {
        notes.push(`name auto=${autoFn.key}, manual=${manualFn.key} (name heuristic differs)`);
      }
      (equal ? fnMatched : fnMismatched).push({
        key: hexAddress(address),
        status: equal ? "match" : "mismatch",
        auto: { key: autoFn.key, address: hexAddress(address), instructionCount: autoFn.instructionCount },
        manual: {
          key: manualFn.key,
          address: hexAddress(address),
          ...(manualFn.instructionCount !== undefined ? { instructionCount: manualFn.instructionCount } : {}),
        },
        ...(notes.length > 0 ? { note: notes.join("; ") } : {}),
        ...(confidenceByPath.get(`logic.functions.${autoFn.key}`)
          ? { confidence: confidenceByPath.get(`logic.functions.${autoFn.key}`)! }
          : {}),
      });
    } else if (autoFn) {
      fnAutoOnly.push({
        key: hexAddress(address),
        status: "auto-only",
        auto: { key: autoFn.key, address: hexAddress(address), instructionCount: autoFn.instructionCount },
        note: "function found by code-map but not listed manually",
      });
    } else if (manualFn) {
      fnManualOnly.push({
        key: hexAddress(address),
        status: "manual-only",
        manual: {
          key: manualFn.key,
          address: hexAddress(address),
          ...(manualFn.instructionCount !== undefined ? { instructionCount: manualFn.instructionCount } : {}),
        },
        note: "manual function address not found by code-map",
      });
    }
  }

  // --- Таблицы данных ------------------------------------------------------
  const autoTables: ManualTable[] = [];
  for (const [key, table] of Object.entries(draft.logic?.data?.tables ?? {})) {
    const address = parseAddressNumber(table.address);
    if (address === null) continue;
    autoTables.push({ key, address, entrySize: table.entrySize, count: table.count });
  }
  const manualTables: ManualTable[] = [];
  const manualLogicData = recordOf(recordOf(manual.logic).data);
  const manualTableRecord = recordOf(manualLogicData.tables);
  for (const [key, raw] of Object.entries(manualTableRecord)) {
    if (!isPlainRecord(raw)) continue;
    const address = parseAddressNumber(raw.address);
    if (address === null) {
      warnings.push(`manual logic.data.tables.${key}.address is not a valid 24-bit address; skipped`);
      continue;
    }
    const entrySize = numberOrUndefined(raw.entrySize);
    const count = numberOrUndefined(raw.count);
    manualTables.push({
      key,
      address,
      ...(entrySize !== undefined && Number.isInteger(entrySize) ? { entrySize } : {}),
      ...(count !== undefined && Number.isInteger(count) ? { count } : {}),
    });
  }
  const autoTableByAddr = new Map(autoTables.map((table) => [table.address, table]));
  const manualTableByAddr = new Map(manualTables.map((table) => [table.address, table]));
  const tableMatched: AutoConfigDiffEntry[] = [];
  const tableMismatched: AutoConfigDiffEntry[] = [];
  const tableAutoOnly: AutoConfigDiffEntry[] = [];
  const tableManualOnly: AutoConfigDiffEntry[] = [];
  for (const address of [...new Set([...autoTableByAddr.keys(), ...manualTableByAddr.keys()])].sort((a, b) => a - b)) {
    const autoTable = autoTableByAddr.get(address);
    const manualTable = manualTableByAddr.get(address);
    if (autoTable && manualTable) {
      const notes: string[] = [];
      let equal = true;
      if (manualTable.entrySize !== undefined && autoTable.entrySize !== manualTable.entrySize) {
        equal = false;
        notes.push(`entrySize auto=${autoTable.entrySize}, manual=${manualTable.entrySize}`);
      }
      if (manualTable.count !== undefined && autoTable.count !== manualTable.count) {
        equal = false;
        notes.push(`count auto=${autoTable.count}, manual=${manualTable.count}`);
      }
      (equal ? tableMatched : tableMismatched).push({
        key: hexAddress(address),
        status: equal ? "match" : "mismatch",
        auto: { key: autoTable.key, address: hexAddress(address), entrySize: autoTable.entrySize, count: autoTable.count },
        manual: {
          key: manualTable.key,
          address: hexAddress(address),
          ...(manualTable.entrySize !== undefined ? { entrySize: manualTable.entrySize } : {}),
          ...(manualTable.count !== undefined ? { count: manualTable.count } : {}),
        },
        ...(notes.length > 0 ? { note: notes.join("; ") } : {}),
        ...(confidenceByPath.get(`logic.data.tables.${autoTable.key}`)
          ? { confidence: confidenceByPath.get(`logic.data.tables.${autoTable.key}`)! }
          : {}),
      });
    } else if (autoTable) {
      tableAutoOnly.push({
        key: hexAddress(address),
        status: "auto-only",
        auto: { key: autoTable.key, address: hexAddress(address), entrySize: autoTable.entrySize, count: autoTable.count },
        note: "table found by data-map but not listed manually",
      });
    } else if (manualTable) {
      tableManualOnly.push({
        key: hexAddress(address),
        status: "manual-only",
        manual: {
          key: manualTable.key,
          address: hexAddress(address),
          ...(manualTable.entrySize !== undefined ? { entrySize: manualTable.entrySize } : {}),
          ...(manualTable.count !== undefined ? { count: manualTable.count } : {}),
        },
        note: "manual table not found by autoconfig (non-simple layout or absent in data-map)",
      });
    }
  }

  // --- Ручные секции, которые autoconfig не выводит -------------------------
  const manualOnlySections: AutoConfigDiff["manualOnlySections"] = [];
  const gap = (path: string, reason: string): void => {
    manualOnlySections.push({ path, reason });
  };
  const manualGraphics = recordOf(manual.graphics);
  if (manual.graphics !== undefined) {
    if (isPlainRecord(manualGraphics.titleScreen)) {
      gap(
        "graphics.titleScreen",
        "compressed ROM source addresses/formats are not inferred; autoconfig exposes VDP scenes instead",
      );
    }
    if (isPlainRecord(manualGraphics.sprites)) {
      gap(
        "graphics.sprites",
        "sprite tile/palette ROM addresses are not inferred; autoconfig exposes VDP sprite frames/animations instead",
      );
    }
    for (const key of Object.keys(manualGraphics)) {
      if (key !== "titleScreen" && key !== "sprites") {
        gap(`graphics.${key}`, "manual graphics section is not mapped by autoconfig");
      }
    }
  }
  if (manual.levels !== undefined) {
    gap("levels", "compressed/encoded tilemap and metatile source addresses are not inferred by autoconfig");
  }
  if (manual.gameplay !== undefined) {
    gap("gameplay", "entities, initial state and rules require semantic modeling or manual config");
  }
  if (manual.remake !== undefined) {
    gap("remake", "remake presentation settings are manual");
  }
  if (manual.knownAddresses !== undefined) {
    gap("knownAddresses", "named manual ROM addresses are not inferred");
  }
  if (manualLogicData.entryPoints !== undefined) {
    gap("logic.data.entryPoints", "semantic entry point names are not inferred by autoconfig");
  }
  if (manualLogicData.constants !== undefined) {
    gap("logic.data.constants", "manual constants are not generated by autoconfig");
  }
  if (manual.notes !== undefined) {
    gap("notes", "free-form manual notes");
  }

  const allGroups = [
    { matched: songMatched, mismatched: songMismatched, autoOnly: songAutoOnly, manualOnly: songManualOnly },
    { matched: patchMatched, mismatched: patchMismatched, autoOnly: patchAutoOnly, manualOnly: patchManualOnly },
    { matched: fnMatched, mismatched: fnMismatched, autoOnly: fnAutoOnly, manualOnly: fnManualOnly },
    { matched: tableMatched, mismatched: tableMismatched, autoOnly: tableAutoOnly, manualOnly: tableManualOnly },
  ];
  const matchedEntries = allGroups.reduce((sum, group) => sum + group.matched.length, 0);
  const mismatchedEntries = allGroups.reduce((sum, group) => sum + group.mismatched.length, 0);
  const autoOnlyEntries = allGroups.reduce((sum, group) => sum + group.autoOnly.length, 0);
  const manualOnlyEntries = allGroups.reduce((sum, group) => sum + group.manualOnly.length, 0);
  const comparableEntries = matchedEntries + mismatchedEntries + manualOnlyEntries;
  const matchRatio = comparableEntries === 0 ? 0 : Number((matchedEntries / comparableEntries).toFixed(6));

  return {
    manual: {
      ...(typeof manual.id === "string" ? { id: manual.id } : {}),
      ...(typeof manual.name === "string" ? { name: manual.name } : {}),
      ...(typeof manual.soundDriver === "string" ? { soundDriver: manual.soundDriver } : {}),
      sections: Object.keys(manual).sort(),
    },
    summary: {
      matchedFields: fieldMatched.length,
      mismatchedFields: fieldMismatched.length,
      autoOnlyFields: fieldAutoOnly.length,
      manualOnlyFields: fieldManualOnly.length,
      matchedEntries,
      mismatchedEntries,
      autoOnlyEntries,
      manualOnlyEntries,
      truncated: allGroups.some(
        (group) => group.autoOnly.length > limit || group.manualOnly.length > limit,
      ),
      matchRatio,
    },
    groups: {
      fields: groupFrom(fieldMatched, fieldMismatched, fieldAutoOnly, fieldManualOnly, limit),
      songs: groupFrom(songMatched, songMismatched, songAutoOnly, songManualOnly, limit),
      patchTables: groupFrom(patchMatched, patchMismatched, patchAutoOnly, patchManualOnly, limit),
      functions: groupFrom(fnMatched, fnMismatched, fnAutoOnly, fnManualOnly, limit),
      tables: groupFrom(tableMatched, tableMismatched, tableAutoOnly, tableManualOnly, limit),
    },
    manualOnlySections,
    warnings,
  };
}

// ---------------------------------------------------------------------------
// Валидация / сериализация / хэш
// ---------------------------------------------------------------------------

function formatIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const where = issue.path.length > 0 ? issue.path.join(".") : "(root)";
    return `${where}: ${issue.message}`;
  });
}

export class AutoConfigValidationError extends Error {
  readonly errors: string[];
  constructor(errors: string[]) {
    super(`Invalid autoconfig report: ${errors.join("; ")}`);
    this.name = "AutoConfigValidationError";
    this.errors = errors;
  }
}

export type AutoConfigValidationResult =
  | { success: true; report: AutoConfigReport }
  | { success: false; errors: string[] };

export function validateAutoConfigReport(value: unknown): AutoConfigValidationResult {
  const parsed = autoConfigReportSchema.safeParse(value);
  if (!parsed.success) return { success: false, errors: formatIssues(parsed.error) };
  const report = parsed.data as AutoConfigReport;
  const errors: string[] = [];
  const issue = (path: string, message: string): void => {
    errors.push(`${path}: ${message}`);
  };

  const evidencePaths = new Set<string>();
  for (const [index, entry] of report.evidence.entries()) {
    if (evidencePaths.has(entry.path)) issue(`evidence[${index}].path`, `duplicate evidence path ${entry.path}`);
    evidencePaths.add(entry.path);
  }
  const sectionNames = new Set<string>();
  for (const [index, section] of report.sections.entries()) {
    if (sectionNames.has(section.name)) issue(`sections[${index}].name`, `duplicate section ${section.name}`);
    sectionNames.add(section.name);
  }

  const { draft, summary, sources, config, rom } = report;
  if (draft.id !== draft.id.trim()) issue("draft.id", "must not have surrounding whitespace");
  if (draft.name !== draft.name.trim()) issue("draft.name", "must not have surrounding whitespace");

  const music = draft.sounds?.music ?? {};
  const sfx = draft.sounds?.sfx ?? {};
  const songKeys = new Set<string>();
  for (const [kind, map] of [
    ["music", music],
    ["sfx", sfx],
  ] as const) {
    for (const [key, song] of Object.entries(map)) {
      if (songKeys.has(key)) issue(`draft.sounds.${kind}.${key}`, "duplicate song key across music/sfx");
      songKeys.add(key);
      const bank = parseAddressNumber(song.bankAddress);
      if (bank === null || bank >= rom.size) {
        issue(`draft.sounds.${kind}.${key}.bankAddress`, "must point inside ROM");
      }
      if (song.songId > 0xffff) issue(`draft.sounds.${kind}.${key}.songId`, "must be <= 65535");
    }
  }
  if (draft.sounds?.z80Driver) {
    const address = parseAddressNumber(draft.sounds.z80Driver.address);
    if (address === null || address >= rom.size) {
      issue("draft.sounds.z80Driver.address", "must point inside ROM");
    } else if (
      draft.sounds.z80Driver.size !== undefined &&
      address + draft.sounds.z80Driver.size > rom.size
    ) {
      issue("draft.sounds.z80Driver.size", "driver image exceeds ROM size");
    }
  }
  const patchIds = new Set<string>();
  for (const [index, table] of (draft.sounds?.patchTables ?? []).entries()) {
    if (patchIds.has(table.id)) issue(`draft.sounds.patchTables[${index}].id`, `duplicate patch table id ${table.id}`);
    patchIds.add(table.id);
    const address = parseAddressNumber(table.address);
    if (address === null || address >= rom.size) {
      issue(`draft.sounds.patchTables[${index}].address`, "must point inside ROM");
    }
  }
  for (const [key, fn] of Object.entries(draft.logic?.functions ?? {})) {
    const address = parseAddressNumber(fn.address);
    if (address === null || address >= rom.size) {
      issue(`draft.logic.functions.${key}.address`, "must point inside ROM");
    }
  }
  for (const [key, table] of Object.entries(draft.logic?.data?.tables ?? {})) {
    const address = parseAddressNumber(table.address);
    if (address === null || address >= rom.size) {
      issue(`draft.logic.data.tables.${key}.address`, "must point inside ROM");
      continue;
    }
    if (address + table.entrySize * table.count > rom.size) {
      issue(`draft.logic.data.tables.${key}`, "table exceeds ROM size");
    }
    const fieldNames = new Set<string>();
    const fieldSizes: Record<string, number> = { u8: 1, i8: 1, u16: 2, i16: 2, u32: 4, i32: 4 };
    for (const [fieldIndex, field] of table.fields.entries()) {
      if (fieldNames.has(field.name)) {
        issue(`draft.logic.data.tables.${key}.fields[${fieldIndex}].name`, "duplicate field name");
      }
      fieldNames.add(field.name);
      if (field.offset + fieldSizes[field.type]! > table.entrySize) {
        issue(`draft.logic.data.tables.${key}.fields[${fieldIndex}]`, "field exceeds entrySize");
      }
    }
  }

  // Согласованность summary с содержимым.
  const checks: Array<[boolean, string, string]> = [
    [summary.evidenceCount === report.evidence.length, "summary.evidenceCount", "must equal evidence.length"],
    [summary.sections === report.sections.length, "summary.sections", "must equal sections.length"],
    [
      summary.derivedSections === report.sections.filter((section) => section.status === "derived").length,
      "summary.derivedSections",
      "must equal derived sections",
    ],
    [
      summary.partialSections === report.sections.filter((section) => section.status === "partial").length,
      "summary.partialSections",
      "must equal partial sections",
    ],
    [
      summary.notDerivedSections === report.sections.filter((section) => section.status === "not-derived").length,
      "summary.notDerivedSections",
      "must equal not-derived sections",
    ],
    [
      summary.generatedFunctions === Object.keys(draft.logic?.functions ?? {}).length,
      "summary.generatedFunctions",
      "must equal draft.logic.functions keys",
    ],
    [
      summary.generatedTables === Object.keys(draft.logic?.data?.tables ?? {}).length,
      "summary.generatedTables",
      "must equal draft.logic.data.tables keys",
    ],
    [
      summary.generatedSongs === Object.keys(music).length + Object.keys(sfx).length,
      "summary.generatedSongs",
      "must equal draft songs",
    ],
    [
      summary.generatedPatchTables === (draft.sounds?.patchTables ?? []).length,
      "summary.generatedPatchTables",
      "must equal draft.sounds.patchTables",
    ],
    [
      summary.vdpScenes === (draft.graphics?.vdp?.scenes ?? []).length,
      "summary.vdpScenes",
      "must equal draft.graphics.vdp.scenes",
    ],
    [
      summary.vdpSprites === (draft.graphics?.vdp?.sprites ?? []).length,
      "summary.vdpSprites",
      "must equal draft.graphics.vdp.sprites",
    ],
    [
      summary.vdpAnimations === (draft.graphics?.vdp?.animations ?? []).length,
      "summary.vdpAnimations",
      "must equal draft.graphics.vdp.animations",
    ],
    [
      summary.vdpLevels === (draft.graphics?.vdp?.levels ?? []).length,
      "summary.vdpLevels",
      "must equal draft.graphics.vdp.levels",
    ],
    [summary.hasDiff === (report.diff !== undefined), "summary.hasDiff", "must match presence of diff"],
    [
      sources.codeMap.generatedFunctions === Object.keys(draft.logic?.functions ?? {}).length,
      "sources.codeMap.generatedFunctions",
      "must equal draft functions",
    ],
    [
      sources.dataMap.generatedTables === Object.keys(draft.logic?.data?.tables ?? {}).length,
      "sources.dataMap.generatedTables",
      "must equal draft tables",
    ],
    [
      sources.soundMap.generatedSongs === Object.keys(music).length + Object.keys(sfx).length,
      "sources.soundMap.generatedSongs",
      "must equal draft songs",
    ],
    [
      sources.soundMap.generatedPatchTables === (draft.sounds?.patchTables ?? []).length,
      "sources.soundMap.generatedPatchTables",
      "must equal draft patch tables",
    ],
    [
      sources.soundMap.driver.romAddress === null ||
        draft.sounds?.z80Driver === undefined ||
        sources.soundMap.driver.romAddress === draft.sounds.z80Driver.address,
      "sources.soundMap.driver.romAddress",
      "must match draft.sounds.z80Driver.address when both are present",
    ],
  ];
  for (const [ok, path, message] of checks) {
    if (!ok) issue(path, message);
  }

  // Конфиг должен соответствовать ROM и режимам, записанным в config.
  if (config.codeMap.fuzz.iterations === 0 && sources.codeMap.coverage.fuzzExecutedInstructions !== 0) {
    issue("config.codeMap.fuzz.iterations", "fuzz disabled but fuzzExecutedInstructions is non-zero");
  }

  if (report.diff) {
    const diff = report.diff;
    const groupKeys = ["fields", "songs", "patchTables", "functions", "tables"] as const;
    let matchedEntries = 0;
    let mismatchedEntries = 0;
    let autoOnlyEntries = 0;
    let manualOnlyEntries = 0;
    for (const name of groupKeys) {
      const group = diff.groups[name];
      for (const [bucketName, bucket] of [
        ["matched", group.matched],
        ["mismatched", group.mismatched],
        ["autoOnly", group.autoOnly],
        ["manualOnly", group.manualOnly],
      ] as const) {
        for (const [index, entry] of bucket.entries()) {
          if (entry.status !== (bucketName === "matched" ? "match" : bucketName === "mismatched" ? "mismatch" : bucketName === "autoOnly" ? "auto-only" : "manual-only")) {
            issue(`diff.groups.${name}.${bucketName}[${index}].status`, "does not match bucket");
          }
        }
      }
      if (group.autoOnlyCount < group.autoOnly.length) {
        issue(`diff.groups.${name}.autoOnlyCount`, "must be >= autoOnly.length");
      }
      if (group.manualOnlyCount < group.manualOnly.length) {
        issue(`diff.groups.${name}.manualOnlyCount`, "must be >= manualOnly.length");
      }
      if (group.truncated !== (group.autoOnlyCount > group.autoOnly.length || group.manualOnlyCount > group.manualOnly.length)) {
        issue(`diff.groups.${name}.truncated`, "must match truncated lists");
      }
      if (name !== "fields") {
        matchedEntries += group.matched.length;
        mismatchedEntries += group.mismatched.length;
        autoOnlyEntries += group.autoOnlyCount;
        manualOnlyEntries += group.manualOnlyCount;
      }
    }
    if (diff.summary.matchedFields !== diff.groups.fields.matched.length) {
      issue("diff.summary.matchedFields", "must equal fields.matched.length");
    }
    if (diff.summary.mismatchedFields !== diff.groups.fields.mismatched.length) {
      issue("diff.summary.mismatchedFields", "must equal fields.mismatched.length");
    }
    if (diff.summary.autoOnlyFields !== diff.groups.fields.autoOnlyCount) {
      issue("diff.summary.autoOnlyFields", "must equal fields.autoOnlyCount");
    }
    if (diff.summary.manualOnlyFields !== diff.groups.fields.manualOnlyCount) {
      issue("diff.summary.manualOnlyFields", "must equal fields.manualOnlyCount");
    }
    if (diff.summary.matchedEntries !== matchedEntries) {
      issue("diff.summary.matchedEntries", "must equal matched entries across groups");
    }
    if (diff.summary.mismatchedEntries !== mismatchedEntries) {
      issue("diff.summary.mismatchedEntries", "must equal mismatched entries across groups");
    }
    if (diff.summary.autoOnlyEntries !== autoOnlyEntries) {
      issue("diff.summary.autoOnlyEntries", "must equal autoOnlyCount across groups");
    }
    if (diff.summary.manualOnlyEntries !== manualOnlyEntries) {
      issue("diff.summary.manualOnlyEntries", "must equal manualOnlyCount across groups");
    }
    const anyTruncated = groupKeys.some((name) => diff.groups[name].truncated);
    if (diff.summary.truncated !== anyTruncated) {
      issue("diff.summary.truncated", "must match truncated flag of groups");
    }
  }

  if (errors.length > 0) return { success: false, errors };
  return { success: true, report };
}

export function parseAutoConfigReport(value: unknown): AutoConfigReport {
  const result = validateAutoConfigReport(value);
  if (!result.success) throw new AutoConfigValidationError(result.errors);
  return result.report;
}

export function parseAutoConfigReportJson(json: string): AutoConfigReport {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch (error) {
    throw new AutoConfigValidationError([
      `JSON parse error: ${error instanceof Error ? error.message : String(error)}`,
    ]);
  }
  return parseAutoConfigReport(value);
}

export function stringifyAutoConfigReport(report: AutoConfigReport, pretty = true): string {
  return JSON.stringify(report, null, pretty ? 2 : 0);
}

export function computeAutoConfigHash(report: AutoConfigReport): string {
  return sha256Hex(canonicalJson(report));
}

export type {
  CodeMapOptions,
  DataMapOptions,
  DataMapReport,
  DataMapSummary,
  SoundMapOptions,
  SoundMapPatchTableCandidate,
  SoundMapReport,
  SoundMapSongCandidate,
  SoundMapSummary,
  VdpAssetsReport,
  VdpAssetsRomOptions,
};
