// Этап 17.2: извлечение data-driven игровой модели из реальных таблиц ROM
// (INI-подобные файлы, файловый каталог ROM, тексты миссий) через `data-map`
// и трассы сценариев ввода. На выходе — `game-model` v1 (`game_model.json`) и
// отчёт `game-model-extraction` v1 (`extraction.json`) с evidence/confidence.
// Node-only модуль; браузерный рантайм его не импортирует.

import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import {
  GAME_MODEL_EXTRACTION_FORMAT,
  GAME_MODEL_EXTRACTION_SCHEMA_VERSION,
  parseGameModelExtractionConfig,
  parseGameModelExtractionReport,
  type GameModelExtractionConfidence,
  type GameModelExtractionConfig,
  type GameModelExtractionEvidence,
  type GameModelExtractionReport,
  type GameModelExtractedEntity,
  type GameModelExtractedMission,
  type GameModelExtractedScript,
  type GameModelExtractedTable,
  type GameModelExtractedTableRow,
  type GameModelExtractedText,
} from "@ai-gen-reverser/contracts/game-model-extraction.js";
import {
  GAME_MODEL_FORMAT,
  GAME_MODEL_SCHEMA_VERSION,
  parseGameModel,
  type GameModel,
  type GameModelCondition,
  type GameModelMap,
  type GameModelMission,
  type GameModelOutcome,
  type GameModelPlacement,
  type GameModelResource,
  type GameModelSpawn,
  type GameModelBuildingType,
  type GameModelUnitType,
} from "@ai-gen-reverser/contracts/game-model.js";
import { parseGenesisScenario } from "./scenario-genesis.js";
import { INPUT_BIT } from "@ai-gen-reverser/runtime/remake/input.js";
import { cyclesPerFrameForRegion } from "@ai-gen-reverser/runtime/core/genesis-region.js";
import {
  analyzeRomDataMap,
  type DataMapOptions,
  type DataMapReport,
  type DataMapTableCandidate,
  type DataMapTextCandidate,
} from "./data-map.js";
import { runM68kEmulator, type EmulatorInputFrame } from "./m68k-emulator.js";

export interface ExtractGameModelOptions {
  game: string;
  /** Конфиг `remake.gameModel` из workspace/games-configs/<game>.json. */
  config: unknown;
  /** Готовый отчёт data-map (для тестов/повторного использования); иначе считается по ROM. */
  dataMap?: DataMapReport;
  /** Каталог вывода extracted/<game>/game-model (проверяется CLI path-guard). */
  outputDir: string;
}

export interface ExtractGameModelResult {
  model: GameModel;
  report: GameModelExtractionReport;
  modelPath: string;
  reportPath: string;
}

interface RomFileEntry {
  name: string;
  address: number;
  byteLength: number;
  sha256: string;
  evidence: GameModelExtractionEvidence[];
  confidence: GameModelExtractionConfidence;
}

interface TraceObservation {
  count: number;
  firstSite: number | null;
  scenarios: Set<string>;
}

interface TraceData {
  observations: Map<number, TraceObservation>;
  sortedAddresses: number[];
  summaries: GameModelExtractionReport["scenarios"];
  warnings: string[];
}

interface ParsedIniSection {
  rows: Array<{ key: string; lineAddress: number; rawValue: string }>;
  headerAddress: number;
  byteLength: number;
}

const TEXT_SCAN_MAX_STRING = 4096;

function formatHex(address: number): string {
  return `0x${address.toString(16).toUpperCase().padStart(6, "0")}`;
}

function parseHexAddress(value: string, label: string): number {
  const parsed = Number.parseInt(value, 16);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 0xffffff) {
    throw new Error(`game-model: ${label} is outside 24-bit ROM address space`);
  }
  return parsed;
}

function truncateText(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, Math.max(0, max - 1))}…`;
}

function getOwn<T>(record: Record<string, T> | undefined, key: string): T | undefined {
  if (record === undefined || !Object.hasOwn(record, key)) return undefined;
  return record[key];
}

function sanitizeIdentifier(value: string, fallback: string): string {
  const normalized = value
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "_")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/[^a-z0-9]+$/g, "");
  return normalized.length > 0 ? normalized.slice(0, 64) : fallback;
}

function slugifyRowKey(value: string): string {
  return sanitizeIdentifier(value.replace(/^['"]+/, ""), "entity");
}

function titleCase(value: string): string {
  return value.length > 0 ? `${value[0]!.toUpperCase()}${value.slice(1)}` : value;
}

function uniqueIdentifier(base: string, used: Set<string>): string {
  const normalizedBase = base.slice(0, 64);
  if (!used.has(normalizedBase)) {
    used.add(normalizedBase);
    return normalizedBase;
  }
  for (let suffix = 2; suffix < 10_000; suffix++) {
    const suffixText = `_${suffix}`;
    const candidate = `${normalizedBase.slice(0, 64 - suffixText.length)}${suffixText}`;
    if (!used.has(candidate)) {
      used.add(candidate);
      return candidate;
    }
  }
  throw new Error(`game-model: could not allocate unique identifier for '${base}'`);
}

function addEvidence(
  target: GameModelExtractionEvidence[],
  evidence: GameModelExtractionEvidence,
): void {
  if (target.length >= 64) return;
  if (
    target.some(
      (existing) =>
        existing.kind === evidence.kind &&
        existing.ref === evidence.ref &&
        existing.detail === evidence.detail,
    )
  ) {
    return;
  }
  target.push(evidence);
}

function mergeEvidence(
  ...groups: GameModelExtractionEvidence[][]
): GameModelExtractionEvidence[] {
  const merged: GameModelExtractionEvidence[] = [];
  for (const group of groups) {
    for (const evidence of group) addEvidence(merged, evidence);
  }
  return merged;
}

function computeConfidence(evidence: GameModelExtractionEvidence[]): GameModelExtractionConfidence {
  const hasTrace = evidence.some((item) => item.kind === "trace");
  const hasDataMap = evidence.some((item) => item.kind === "data-map");
  const hasDataMapHigh = evidence.some(
    (item) => item.kind === "data-map" && item.detail?.includes("confidence=high") === true,
  );
  const hasStructural = evidence.some(
    (item) => item.kind === "rom-bytes" || item.kind === "file-directory" || item.kind === "text-scan",
  );
  const hasNonConfig = evidence.some((item) => item.kind !== "config");
  if (hasTrace && (hasDataMap || hasStructural)) return "high";
  if (hasDataMapHigh && hasStructureEvidence(evidence)) return "high";
  if (hasNonConfig) return "medium";
  return "low";
}

function hasStructureEvidence(evidence: GameModelExtractionEvidence[]): boolean {
  return evidence.some(
    (item) => item.kind === "rom-bytes" || item.kind === "file-directory" || item.kind === "text-scan",
  );
}

interface TraceRange {
  start: number;
  end: number;
}

function discoverFileEntriesForTrace(
  rom: Uint8Array,
  config: GameModelExtractionConfig,
): Array<{ name: string; address: number }> {
  if (config.files === undefined) return [];
  const directoryAddress = parseHexAddress(config.files.directoryAddress, "files.directoryAddress");
  const entries: Array<{ name: string; address: number }> = [];
  for (let index = 0; index < config.files.maxEntries; index++) {
    const offset = directoryAddress + index * 8;
    if (offset + 8 > rom.length) break;
    const namePtr = Buffer.from(rom.subarray(offset, offset + 4)).readUInt32BE(0);
    const dataPtr = Buffer.from(rom.subarray(offset + 4, offset + 8)).readUInt32BE(0);
    if (namePtr === 0) break;
    if (namePtr >= rom.length || dataPtr >= rom.length || dataPtr === 0) break;
    let end = namePtr;
    while (end < rom.length && rom[end] !== 0 && end - namePtr < 128) end++;
    if (end >= rom.length || rom[end] !== 0) break;
    entries.push({
      name: Buffer.from(rom.subarray(namePtr, end)).toString("latin1"),
      address: dataPtr,
    });
  }
  return entries.sort((a, b) => a.address - b.address);
}

function computeTraceRanges(rom: Uint8Array, config: GameModelExtractionConfig): TraceRange[] {
  const ranges: TraceRange[] = [];
  if (config.files !== undefined) {
    const directoryAddress = parseHexAddress(config.files.directoryAddress, "files.directoryAddress");
    const directoryEnd = Math.min(rom.length, directoryAddress + config.files.maxEntries * 8);
    if (directoryEnd > directoryAddress) ranges.push({ start: directoryAddress, end: directoryEnd });
    const entries = discoverFileEntriesForTrace(rom, config);
    const explicitEnd =
      config.files.endAddress !== undefined
        ? parseHexAddress(config.files.endAddress, "files.endAddress")
        : undefined;
    for (let index = 0; index < entries.length; index++) {
      const entry = entries[index]!;
      const override = getOwn(config.files.fileEnds, entry.name);
      let end: number;
      if (override !== undefined) {
        end = parseHexAddress(override, `files.fileEnds.${entry.name}`);
      } else if (entries[index + 1] !== undefined) {
        end = entries[index + 1]!.address;
      } else {
        end = explicitEnd ?? rom.length;
      }
      end = Math.min(end, rom.length);
      if (end > entry.address) ranges.push({ start: entry.address, end });
    }
  }
  for (const house of config.missions?.houses ?? []) {
    const start = parseHexAddress(house.textRange.start, `missions.houses.${house.id}.textRange.start`);
    const end = parseHexAddress(house.textRange.end, `missions.houses.${house.id}.textRange.end`);
    if (start >= 0 && end <= rom.length && end > start) ranges.push({ start, end });
  }
  if (ranges.length === 0) return [{ start: 0, end: Math.min(rom.length, 0x1000000) }];
  const sorted = ranges
    .map((range) => ({
      start: Math.max(0, range.start),
      end: Math.min(rom.length, range.end),
    }))
    .filter((range) => range.end > range.start)
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: TraceRange[] = [];
  for (const range of sorted) {
    const last = merged[merged.length - 1];
    if (last !== undefined && range.start <= last.end) {
      last.end = Math.max(last.end, range.end);
    } else {
      merged.push({ ...range });
    }
  }
  if (merged.length === 0) return [{ start: 0, end: Math.min(rom.length, 0x1000000) }];
  return merged;
}

function collectTraceData(rom: Uint8Array, config: GameModelExtractionConfig): TraceData {
  const observations = new Map<number, TraceObservation>();
  const summaries: GameModelExtractionReport["scenarios"] = [];
  const warnings: string[] = [];
  const traceRanges = computeTraceRanges(rom, config);

  for (const scenario of config.scenarios) {
    const inputFrames: EmulatorInputFrame[] = Array.from({ length: scenario.frames }, () => ({
      controller1: { inputMask: 0, type: "3-button" as const },
    }));
    let eventIndex = 0;
    let currentMask = 0;
    for (let frame = 0; frame < scenario.frames; frame++) {
      while (
        eventIndex < scenario.events.length &&
        scenario.events[eventIndex]!.frame === frame
      ) {
        currentMask = 0;
        for (const button of scenario.events[eventIndex]!.buttons) {
          currentMask |= INPUT_BIT[button];
        }
        eventIndex++;
      }
      inputFrames[frame] = { controller1: { inputMask: currentMask, type: "3-button" as const } };
    }
    const defaultMaxSteps = Math.min(50_000_000, Math.max(2_000_000, scenario.frames * 300_000));
    const result = runM68kEmulator(rom, {
      maxFrames: scenario.frames,
      maxSteps: scenario.maxSteps ?? defaultMaxSteps,
      cyclesPerFrame: cyclesPerFrameForRegion(scenario.region),
      vdpRegion: scenario.region,
      exceptionMode: "vector",
      traceLimit: 0,
      maxRecordedWrites: 0,
      inputFrames,
      memoryTrace: {
        addressRanges: traceRanges.map((range) => ({ start: range.start, end: range.end })),
        includeReads: true,
        includeWrites: false,
        includeInstructionAddress: true,
        maxRecords: scenario.maxMemoryRecords,
      },
    });
    if (result.stopReason !== "frame-limit") {
      warnings.push(
        `scenario '${scenario.id}' stopped early (${result.stopReason}) at step ${result.steps}, pc=${formatHex(result.registers.pc & 0xffffff)}`,
      );
    }
    if (result.memoryTraceTruncated) {
      warnings.push(
        `scenario '${scenario.id}' memory trace truncated at ${scenario.maxMemoryRecords} record(s); read evidence may be incomplete`,
      );
    }
    const runAddresses = new Set<number>();
    let traceReads = 0;
    for (const entry of result.memoryTrace) {
      if (entry.kind !== "read") continue;
      const address = entry.address & 0xffffff;
      if (address >= rom.length) continue;
      traceReads++;
      runAddresses.add(address);
      let observation = observations.get(address);
      if (!observation) {
        observation = { count: 0, firstSite: null, scenarios: new Set<string>() };
        observations.set(address, observation);
      }
      observation.count++;
      observation.scenarios.add(scenario.id);
      if (
        observation.firstSite === null &&
        entry.instructionAddress !== undefined
      ) {
        observation.firstSite = entry.instructionAddress & 0xffffff;
      }
    }
    summaries.push({
      id: scenario.id,
      frames: scenario.frames,
      region: scenario.region,
      stopReason: result.stopReason,
      steps: result.steps,
      traceReads,
      uniqueAddresses: runAddresses.size,
      truncated: result.memoryTraceTruncated,
    });
  }

  const sortedAddresses = [...observations.keys()].sort((a, b) => a - b);
  return { observations, sortedAddresses, summaries, warnings };
}

interface TraceQueryResult {
  readCount: number;
  uniqueAddresses: number;
  firstSite: number | null;
  scenarios: string[];
}

function queryTrace(trace: TraceData, start: number, end: number): TraceQueryResult {
  if (trace.sortedAddresses.length === 0 || end <= start) {
    return { readCount: 0, uniqueAddresses: 0, firstSite: null, scenarios: [] };
  }
  let lo = 0;
  let hi = trace.sortedAddresses.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (trace.sortedAddresses[mid]! < start) lo = mid + 1;
    else hi = mid;
  }
  let readCount = 0;
  let uniqueAddresses = 0;
  let firstSite: number | null = null;
  const scenarios = new Set<string>();
  for (let index = lo; index < trace.sortedAddresses.length; index++) {
    const address = trace.sortedAddresses[index]!;
    if (address >= end) break;
    const observation = trace.observations.get(address);
    if (!observation) continue;
    uniqueAddresses++;
    readCount += observation.count;
    if (firstSite === null && observation.firstSite !== null) firstSite = observation.firstSite;
    for (const scenario of observation.scenarios) scenarios.add(scenario);
  }
  return {
    readCount,
    uniqueAddresses,
    firstSite,
    scenarios: [...scenarios].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
  };
}

function addTraceEvidence(
  evidence: GameModelExtractionEvidence[],
  trace: TraceData,
  start: number,
  end: number,
  label: string,
): number {
  const result = queryTrace(trace, start, end);
  if (result.readCount > 0) {
    addEvidence(evidence, {
      kind: "trace",
      ref: `trace:${label}:${formatHex(start)}-${formatHex(Math.max(start, end - 1))}`,
      detail: `scenarios=${result.scenarios.join(",")}; reads=${result.readCount}; addresses=${result.uniqueAddresses}; firstSite=${
        result.firstSite !== null ? formatHex(result.firstSite) : "n/a"
      }`,
    });
  }
  return result.readCount;
}

function findDataMapTable(
  report: DataMapReport | null,
  address: number,
  endAddress: number,
): DataMapTableCandidate | undefined {
  if (!report) return undefined;
  return report.tables.find(
    (table) =>
      (table.address <= address && address < table.endAddress) ||
      table.address === address ||
      (table.address >= address && table.address < endAddress),
  );
}

function findDataMapText(
  report: DataMapReport | null,
  address: number,
): DataMapTextCandidate | undefined {
  if (!report) return undefined;
  return report.texts.find((text) => text.address === address);
}

function addDataMapTableEvidence(
  evidence: GameModelExtractionEvidence[],
  report: DataMapReport | null,
  address: number,
  endAddress: number,
): void {
  const candidate = findDataMapTable(report, address, endAddress);
  if (!candidate) return;
  const detail = `confidence=${candidate.confidence}; role=${candidate.role}; elementSize=${candidate.elementSize}; rows=${candidate.elementCount}`;
  addEvidence(evidence, {
    kind: "data-map",
    ref: `data-map:${candidate.id}`,
    detail: detail.slice(0, 512),
  });
}

function addDataMapTextEvidence(
  evidence: GameModelExtractionEvidence[],
  report: DataMapReport | null,
  address: number,
): string | undefined {
  const candidate = findDataMapText(report, address);
  if (!candidate) return undefined;
  addEvidence(evidence, {
    kind: "data-map",
    ref: `data-map:${candidate.id}`,
    detail:
      `confidence=${candidate.confidence}; references=${candidate.references.length}; runtimeReads=${candidate.runtimeReads}`.slice(
        0,
        512,
      ),
  });
  return candidate.id;
}

function extractRomFiles(
  rom: Uint8Array,
  config: GameModelExtractionConfig,
  trace: TraceData,
  dataMap: DataMapReport | null,
  warnings: string[],
): Map<string, RomFileEntry> {
  const files = new Map<string, RomFileEntry>();
  if (config.files === undefined) return files;
  const directoryAddress = parseHexAddress(config.files.directoryAddress, "files.directoryAddress");
  if (directoryAddress + 8 > rom.length) {
    throw new Error("game-model: files.directoryAddress is outside ROM");
  }
  const rawEntries: Array<{ name: string; address: number }> = [];
  let terminated = false;
  for (let index = 0; index < config.files.maxEntries; index++) {
    const offset = directoryAddress + index * 8;
    if (offset + 8 > rom.length) {
      throw new Error(`game-model: files directory exceeds ROM at entry ${index}`);
    }
    const namePtr = Buffer.from(rom.subarray(offset, offset + 4)).readUInt32BE(0);
    const dataPtr = Buffer.from(rom.subarray(offset + 4, offset + 8)).readUInt32BE(0);
    if (namePtr === 0) {
      terminated = true;
      break;
    }
    if (dataPtr === 0) {
      throw new Error(`game-model: files directory entry ${index} has a null data pointer`);
    }
    if (namePtr >= rom.length || dataPtr >= rom.length) {
      throw new Error(`game-model: files directory entry ${index} points outside ROM`);
    }
    let end = namePtr;
    while (end < rom.length && rom[end] !== 0 && end - namePtr < 128) end++;
    if (end >= rom.length || rom[end] !== 0) {
      throw new Error(`game-model: files directory entry ${index} has an unterminated file name`);
    }
    const nameBytes = rom.subarray(namePtr, end);
    for (const byte of nameBytes) {
      if (byte < 0x20 || byte > 0x7e) {
        throw new Error(`game-model: files directory entry ${index} has a non-ASCII file name`);
      }
    }
    const name = Buffer.from(nameBytes).toString("latin1");
    if (name.length === 0) {
      throw new Error(`game-model: files directory entry ${index} has an empty file name`);
    }
    if (rawEntries.some((entry) => entry.name === name)) {
      throw new Error(`game-model: duplicate ROM file name '${name}'`);
    }
    rawEntries.push({ name, address: dataPtr });
  }
  if (!terminated && config.files.maxEntries > 0) {
    warnings.push(
      `files: directory at ${config.files.directoryAddress} was not terminated within maxEntries=${config.files.maxEntries}`,
    );
  }
  if (rawEntries.length === 0) {
    throw new Error("game-model: files directory is empty");
  }
  const sorted = [...rawEntries].sort((a, b) => a.address - b.address);
  for (let index = 1; index < sorted.length; index++) {
    if (sorted[index]!.address === sorted[index - 1]!.address) {
      throw new Error(
        `game-model: duplicate data pointer ${formatHex(sorted[index]!.address)} in files directory`,
      );
    }
  }
  const explicitEnd =
    config.files.endAddress !== undefined
      ? parseHexAddress(config.files.endAddress, "files.endAddress")
      : undefined;
  if (explicitEnd !== undefined && explicitEnd > rom.length) {
    throw new Error("game-model: files.endAddress exceeds ROM size");
  }
  const endByAddress = new Map<number, number>();
  for (let index = 0; index < sorted.length; index++) {
    const item = sorted[index]!;
    const nextAddress = sorted[index + 1]?.address;
    const override = getOwn(config.files.fileEnds, item.name);
    let end: number;
    if (override !== undefined) {
      end = parseHexAddress(override, `files.fileEnds.${item.name}`);
      if (nextAddress !== undefined && end > nextAddress) {
        throw new Error(
          `game-model: file '${item.name}' end ${formatHex(end)} overlaps next file at ${formatHex(nextAddress)}`,
        );
      }
    } else if (nextAddress !== undefined) {
      if (nextAddress <= item.address) {
        throw new Error(`game-model: non-monotonic data pointers in files directory`);
      }
      end = nextAddress;
    } else {
      end = explicitEnd ?? rom.length;
    }
    if (end > rom.length) end = rom.length;
    if (end <= item.address) {
      throw new Error(
        `game-model: file '${item.name}' has invalid range ${formatHex(item.address)}..${formatHex(end)}`,
      );
    }
    endByAddress.set(item.address, end);
  }
  const directoryEvidence: GameModelExtractionEvidence[] = [
    {
      kind: "file-directory",
      ref: `files:${config.files.directoryAddress}`,
      detail: `${rawEntries.length} entries; entry size 8`,
    },
    {
      kind: "rom-bytes",
      ref: `directory:${formatHex(directoryAddress)}`,
      detail: `parsed ${rawEntries.length} entries`,
    },
  ];
  addTraceEvidence(directoryEvidence, trace, directoryAddress, directoryAddress + rawEntries.length * 8, "directory");
  addDataMapTableEvidence(
    directoryEvidence,
    dataMap,
    directoryAddress,
    directoryAddress + rawEntries.length * 8,
  );

  for (const entry of rawEntries) {
    const end = endByAddress.get(entry.address)!;
    const data = rom.subarray(entry.address, end);
    const evidence = mergeEvidence(directoryEvidence, [
      {
        kind: "rom-bytes",
        ref: `file:${entry.name}@${formatHex(entry.address)}`,
        detail: `${data.length} bytes`,
      },
    ]);
    addTraceEvidence(evidence, trace, entry.address, end, `file:${entry.name}`);
    addDataMapTableEvidence(evidence, dataMap, entry.address, end);
    files.set(entry.name, {
      name: entry.name,
      address: entry.address,
      byteLength: data.length,
      sha256: crypto.createHash("sha256").update(data).digest("hex"),
      evidence,
      confidence: computeConfidence(evidence),
    });
  }
  return files;
}

function parseIniSection(
  fileData: Uint8Array,
  fileAddress: number,
  sectionName: string,
  fileName: string,
): ParsedIniSection | null {
  const rows: Array<{ key: string; lineAddress: number; rawValue: string }> = [];
  let currentSection: string | null = null;
  let sectionHeaderAddress = -1;
  let sectionEndOffset = fileData.length;
  let nextSectionSeen = false;
  let lineStart = 0;
  for (let offset = 0; offset <= fileData.length; offset++) {
    const atEnd = offset === fileData.length;
    if (!atEnd && fileData[offset] !== 0x0a) continue;
    let lineEnd = offset;
    if (lineEnd > lineStart && fileData[lineEnd - 1] === 0x0d) lineEnd--;
    const line = Buffer.from(fileData.subarray(lineStart, lineEnd)).toString("latin1");
    if (/^[\x20-\x7E]*$/.test(line)) {
      const trimmed = line.trim();
      if (trimmed.length > 0) {
        if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
          const nextSection = trimmed.slice(1, -1).trim();
          if (currentSection === sectionName && nextSectionSeen === false) {
            sectionEndOffset = lineStart;
            nextSectionSeen = true;
          }
          currentSection = nextSection;
          if (currentSection === sectionName && sectionHeaderAddress === -1) {
            sectionHeaderAddress = fileAddress + lineStart;
          }
        } else if (currentSection === sectionName) {
          const equals = trimmed.indexOf("=");
          if (equals > 0) {
            const key = trimmed.slice(0, equals).trim();
            const rawValue = trimmed.slice(equals + 1).trim().slice(0, 256);
            if (key.length > 0 && key.length <= 128) {
              rows.push({ key, lineAddress: fileAddress + lineStart, rawValue });
            }
          }
        }
      }
    }
    lineStart = offset + 1;
  }
  if (sectionHeaderAddress === -1) return null;
  return {
    rows,
    headerAddress: sectionHeaderAddress,
    byteLength: Math.max(1, (nextSectionSeen ? sectionEndOffset : fileData.length) - (sectionHeaderAddress - fileAddress)),
  };
}

function parseTables(
  rom: Uint8Array,
  config: GameModelExtractionConfig,
  files: Map<string, RomFileEntry>,
  trace: TraceData,
  dataMap: DataMapReport | null,
  warnings: string[],
): GameModelExtractedTable[] {
  const tables: GameModelExtractedTable[] = [];
  const usedIds = new Set<string>();
  for (const tableConfig of config.tables) {
    const fileEntry = files.get(tableConfig.file);
    if (!fileEntry) {
      throw new Error(
        `game-model: table '${tableConfig.id}' references unknown ROM file '${tableConfig.file}'`,
      );
    }
    const data = rom.subarray(fileEntry.address, fileEntry.address + fileEntry.byteLength);
    const section = parseIniSection(data, fileEntry.address, tableConfig.section, fileEntry.name);
    if (!section) {
      throw new Error(
        `game-model: table '${tableConfig.id}' section '${tableConfig.section}' not found in '${fileEntry.name}'`,
      );
    }
    const id = uniqueIdentifier(tableConfig.id, usedIds);
    const rows: GameModelExtractedTableRow[] = [];
    const seenKeys = new Set<string>();
    for (const row of section.rows) {
      if (seenKeys.has(row.key)) {
        warnings.push(`table '${id}': duplicate row key '${row.key}' skipped`);
        continue;
      }
      seenKeys.add(row.key);
      if (tableConfig.mode === "key-value") {
        rows.push({
          key: row.key,
          lineAddress: formatHex(row.lineAddress),
          values: { value: row.rawValue },
        });
        continue;
      }
      const tokens = row.rawValue.split(",").map((token) => token.trim());
      const columns = Object.entries(tableConfig.columns ?? {});
      const values: Record<string, number> = {};
      let valid = true;
      for (const [fieldName, columnIndex] of columns) {
        const token = tokens[columnIndex];
        if (token === undefined || token.length === 0) {
          valid = false;
          break;
        }
        const number = Number(token);
        if (!Number.isFinite(number)) {
          valid = false;
          break;
        }
        values[fieldName] = number;
      }
      if (!valid) {
        warnings.push(`table '${id}': row '${row.key}' has invalid numeric columns and was skipped`);
        continue;
      }
      rows.push({ key: row.key, lineAddress: formatHex(row.lineAddress), values });
    }
    const evidence: GameModelExtractionEvidence[] = mergeEvidence(fileEntry.evidence, [
      {
        kind: "rom-bytes",
        ref: `table:${id}@${formatHex(section.headerAddress)}`,
        detail: `section ${tableConfig.section} from ${fileEntry.name}; ${rows.length} row(s)`,
      },
    ]);
    addTraceEvidence(evidence, trace, section.headerAddress, section.headerAddress + section.byteLength, `table:${id}`);
    addDataMapTableEvidence(evidence, dataMap, section.headerAddress, section.headerAddress + section.byteLength);
    tables.push({
      id,
      file: fileEntry.name,
      section: tableConfig.section,
      address: formatHex(section.headerAddress),
      byteLength: section.byteLength,
      rows,
      evidence,
      confidence: computeConfidence(evidence),
    });
  }
  return tables;
}

function numberOf(value: Record<string, number | string> | undefined, key: string): number | undefined {
  if (!value) return undefined;
  const candidate = value[key];
  return typeof candidate === "number" && Number.isFinite(candidate) ? candidate : undefined;
}

function extractEntities(
  config: GameModelExtractionConfig,
  tables: GameModelExtractedTable[],
  warnings: string[],
): {
  units: Record<string, GameModelUnitType>;
  buildings: Record<string, GameModelBuildingType>;
  entityReports: GameModelExtractedEntity[];
  autoResources: Set<string>;
} {
  const units: Record<string, GameModelUnitType> = {};
  const buildings: Record<string, GameModelBuildingType> = {};
  const entityReports: GameModelExtractedEntity[] = [];
  const autoResources = new Set<string>();
  const entitiesConfig = {
    defaultFaction: config.entities?.defaultFaction ?? ("player" as const),
    defaultKind: config.entities?.defaultKind ?? ("unit" as const),
    costResource: config.entities?.costResource ?? "credits",
    buildTimeMsPerTick: config.entities?.buildTimeMsPerTick ?? 1000,
    speedScale: config.entities?.speedScale ?? 1,
    overrides: config.entities?.overrides ?? {},
    ignoreRows: config.entities?.ignoreRows ?? [],
  };
  const ignored = new Set(entitiesConfig.ignoreRows);
  const constructTables = tables.filter((table) =>
    config.tables.some((tableConfig) => tableConfig.id === table.id && tableConfig.role === "construct"),
  );
  const combatTables = tables.filter((table) =>
    config.tables.some((tableConfig) => tableConfig.id === table.id && tableConfig.role === "combat"),
  );
  if (constructTables.length === 0) return { units, buildings, entityReports, autoResources };

  const combatRows = new Map<
    string,
    { row: GameModelExtractedTableRow; table: GameModelExtractedTable }
  >();
  for (const table of combatTables) {
    for (const row of table.rows) {
      if (!combatRows.has(row.key)) combatRows.set(row.key, { row, table });
    }
  }
  const usedIds = new Set<string>();
  for (const constructTable of constructTables) {
    for (const row of constructTable.rows) {
      if (ignored.has(row.key)) continue;
      const override = getOwn(entitiesConfig.overrides, row.key);
      const kind = override?.kind ?? entitiesConfig.defaultKind;
      const id = uniqueIdentifier(override?.id ?? slugifyRowKey(row.key), usedIds);
      const hp = numberOf(row.values, "hp");
      if (hp === undefined || !Number.isInteger(hp) || hp < 1) {
        warnings.push(`entity '${row.key}': missing or invalid hp; row skipped`);
        continue;
      }
      const costValue = numberOf(row.values, "cost");
      const costResource = override?.costResource ?? entitiesConfig.costResource;
      const cost: Record<string, number> = {};
      if (costValue !== undefined && costValue > 0) {
        cost[costResource] = Math.min(1_000_000_000, Math.round(costValue));
        if (!Object.hasOwn(config.resources, costResource)) autoResources.add(costResource);
      }
      const buildTimeTicks = numberOf(row.values, "buildTimeTicks") ?? 0;
      const buildTimeMsPerTick = override?.buildTimeMsPerTick ?? entitiesConfig.buildTimeMsPerTick;
      const buildTimeMs = Math.min(
        10_000_000,
        Math.max(0, Math.round(buildTimeTicks * buildTimeMsPerTick)),
      );
      const stats: Record<string, number> = {};
      for (const [field, value] of Object.entries(row.values)) {
        if (typeof value !== "number" || !Number.isFinite(value)) continue;
        if (field === "cost" || field === "hp" || field === "buildTimeTicks") continue;
        stats[field] = value;
      }
      const combat = combatRows.get(row.key);
      let attackRange: number | undefined;
      let speed = 0;
      const evidence = mergeEvidence(constructTable.evidence);
      if (combat) {
        for (const [field, value] of Object.entries(combat.row.values)) {
          if (typeof value !== "number" || !Number.isFinite(value)) continue;
          if (field === "range") {
            attackRange = value;
            stats.range = value;
          } else if (field === "speed") {
            speed = value * entitiesConfig.speedScale;
            stats.speed = value;
          } else {
            stats[field] = value;
          }
        }
        for (const item of combat.table.evidence) addEvidence(evidence, item);
      }
      if (override) {
        addEvidence(evidence, {
          kind: "config",
          ref: `entities.overrides.${row.key}`,
          detail: "entity metadata override",
        });
      }
      addEvidence(evidence, {
        kind: "rom-bytes",
        ref: `table:${constructTable.id}:row:${row.key}`,
        detail: `hp=${hp}; cost=${costValue ?? 0}; buildTimeTicks=${buildTimeTicks}`,
      });
      const confidence = computeConfidence(evidence);
      const name = override?.name ?? row.key;
      const faction = override?.faction ?? entitiesConfig.defaultFaction;
      if (kind === "building") {
        const building: GameModelBuildingType = {
          name,
          ...(override?.sprite !== undefined ? { sprite: override.sprite } : {}),
          ...(override?.animation !== undefined ? { animation: override.animation } : {}),
          faction,
          hp: Math.min(1_000_000_000, Math.trunc(hp)),
          stats,
          footprint: override?.footprint ?? { width: 1, height: 1 },
          cost,
          buildTimeMs,
          ...(override?.produces !== undefined ? { produces: [...override.produces] } : {}),
          ...(override?.requires !== undefined ? { requires: [...override.requires] } : {}),
          ...(override?.storage !== undefined ? { storage: { ...override.storage } } : {}),
          ...(override?.incomePerSecond !== undefined
            ? { incomePerSecond: { ...override.incomePerSecond } }
            : {}),
          ...(override?.tags !== undefined ? { tags: [...override.tags] } : {}),
        };
        buildings[id] = building;
      } else {
        const unit: GameModelUnitType = {
          name,
          ...(override?.sprite !== undefined ? { sprite: override.sprite } : {}),
          ...(override?.animation !== undefined ? { animation: override.animation } : {}),
          faction,
          hp: Math.min(1_000_000_000, Math.trunc(hp)),
          stats,
          speed: Math.max(0, Math.min(1_000_000, speed)),
          ...(attackRange !== undefined ? { attackRange: Math.max(0, Math.min(100_000, attackRange)) } : {}),
          width: override?.width ?? 16,
          height: override?.height ?? 16,
          movement: override?.movement ?? "ground",
          cost,
          buildTimeMs,
          ...(override?.produces !== undefined ? { produces: [...override.produces] } : {}),
          ...(override?.requires !== undefined ? { requires: [...override.requires] } : {}),
          ...(override?.tags !== undefined ? { tags: [...override.tags] } : {}),
        };
        units[id] = unit;
      }
      entityReports.push({
        id,
        kind,
        name,
        rowKey: row.key,
        tableId: constructTable.id,
        ...(combat ? { combatTableId: combat.table.id } : {}),
        stats,
        cost,
        evidence,
        confidence,
      });
    }
  }
  return { units, buildings, entityReports, autoResources };
}

interface ScannedText {
  address: number;
  text: string;
  byteLength: number;
}

function scanTextRange(
  rom: Uint8Array,
  start: number,
  end: number,
  minLength: number,
  label: string,
): ScannedText[] {
  if (start < 0 || end > rom.length || end <= start) {
    throw new Error(`game-model: ${label}.textRange ${formatHex(start)}..${formatHex(end)} is outside ROM`);
  }
  const texts: ScannedText[] = [];
  let offset = start;
  while (offset < end) {
    const byte = rom[offset]!;
    if (byte < 0x20 || byte > 0x7e) {
      offset++;
      continue;
    }
    const stringStart = offset;
    while (offset < end && rom[offset]! >= 0x20 && rom[offset]! <= 0x7e) offset++;
    const length = offset - stringStart;
    if (length >= minLength && length <= TEXT_SCAN_MAX_STRING) {
      texts.push({
        address: stringStart,
        text: Buffer.from(rom.subarray(stringStart, offset)).toString("latin1"),
        byteLength: length,
      });
    }
  }
  return texts;
}

function extractQuotaAmount(texts: string[], keyword: string): number | undefined {
  if (texts.length === 0) return undefined;
  const haystack = texts.join(" ");
  const lower = haystack.toLowerCase();
  const needle = keyword.toLowerCase();
  let best: number | undefined;
  let searchFrom = 0;
  while (searchFrom <= lower.length - needle.length) {
    const index = lower.indexOf(needle, searchFrom);
    if (index < 0) break;
    let cursor = index - 1;
    while (cursor >= 0 && /\s/.test(haystack[cursor]!)) cursor--;
    const end = cursor;
    while (cursor >= 0 && /[0-9,.]/.test(haystack[cursor]!)) cursor--;
    const token = haystack.slice(cursor + 1, end + 1).replace(/[,.]/g, "");
    if (token.length > 0 && /^[0-9]+$/.test(token)) {
      const parsed = Number.parseInt(token, 10);
      if (Number.isSafeInteger(parsed) && parsed > 0 && parsed <= 1_000_000_000) {
        if (best === undefined || parsed > best) best = parsed;
      }
    }
    searchFrom = index + needle.length;
  }
  return best;
}

function scriptKindForFile(name: string): GameModelExtractedScript["kind"] {
  const upper = name.toUpperCase();
  if (upper.endsWith(".EMC")) return "emc";
  if (upper.endsWith(".INI")) {
    if (upper.startsWith("SCEN")) return "scenario";
    return "ini";
  }
  return "other";
}

function matchesPattern(name: string, pattern: string): boolean {
  const star = pattern.indexOf("*");
  if (star < 0) return name === pattern;
  const prefix = pattern.slice(0, star);
  const suffix = pattern.slice(star + 1);
  return (
    name.length >= prefix.length + suffix.length &&
    name.startsWith(prefix) &&
    name.endsWith(suffix)
  );
}

interface DecodedGenesisScenario {
  placements: GameModelPlacement[];
  spawns: GameModelSpawn[];
  resources?: Record<string, number>;
  objectiveCondition: GameModelCondition;
  objectiveConditionKind: GameModelExtractedMission["objectiveConditionKind"];
  victory: GameModelOutcome;
  defeat: GameModelOutcome;
  quotaAmount?: number;
  startingCredits?: number;
  placementsCount: number;
  spawnsCount: number;
  loseFlags: number;
  winFlags: number;
  detail: string;
}

const ALWAYS_TRUE_CONDITION: GameModelCondition = { kind: "timeElapsed", ms: 0 };

function noStructuresCondition(
  faction: "player" | "enemy" | "neutral",
  buildingTypes: string[],
): GameModelCondition {
  if (buildingTypes.length === 0) return ALWAYS_TRUE_CONDITION;
  const conditions: GameModelCondition[] = [...buildingTypes]
    .sort()
    .map((entityType) => ({
      kind: "not",
      condition: { kind: "entityAlive", faction, entityType, atLeast: 1 },
    }));
  // Схема ограничивает allOf/anyOf 16 условиями; группируем по 16.
  const groups: GameModelCondition[] = [];
  for (let index = 0; index < conditions.length; index += 16) {
    const chunk = conditions.slice(index, index + 16);
    groups.push(chunk.length === 1 ? chunk[0]! : { kind: "allOf", conditions: chunk });
  }
  return combineAll(groups);
}

function combineAny(conditions: GameModelCondition[]): GameModelCondition {
  if (conditions.length === 0) return ALWAYS_TRUE_CONDITION;
  return conditions.length === 1 ? conditions[0]! : { kind: "anyOf", conditions };
}

function combineAll(conditions: GameModelCondition[]): GameModelCondition {
  if (conditions.length === 0) return ALWAYS_TRUE_CONDITION;
  return conditions.length === 1 ? conditions[0]! : { kind: "allOf", conditions };
}

function decodeGenesisScenarioMission(
  scenarioData: Uint8Array,
  plan: NonNullable<GameModelExtractionConfig["missions"]>,
  mapConfig: NonNullable<GameModelExtractionConfig["maps"][string]>,
  scenarioFile: string,
  units: Record<string, GameModelUnitType>,
  buildings: Record<string, GameModelBuildingType>,
  costResource: string,
  autoResources: Set<string>,
  warnings: string[],
): DecodedGenesisScenario {
  const format = plan.scenarioFormat;
  if (format === undefined) {
    throw new Error("scenario formatting config is missing");
  }
  const parsed = parseGenesisScenario(scenarioData);
  let remainingScenarioWarnings = 64;
  const warnScenario = (message: string): void => {
    if (remainingScenarioWarnings <= 0) return;
    remainingScenarioWarnings -= 1;
    warnings.push(message);
  };
  for (const warning of parsed.warnings) {
    warnScenario(`missions: scenario '${scenarioFile}': ${warning}`);
  }
  const playerHouse = parsed.houses.find((house) => house.brain === "H") ?? null;
  if (playerHouse === null) {
    warnScenario(`missions: scenario '${scenarioFile}': human house is not declared`);
  }
  const playerHouseId = playerHouse?.id ?? null;
  const warnedHouses = new Set<number>();
  const houseFaction = (houseId: number): "player" | "enemy" | "neutral" => {
    if (playerHouseId !== null && houseId === playerHouseId) return "player";
    if (houseId < 0 || houseId >= format.houseFactions.length) {
      if (!warnedHouses.has(houseId)) {
        warnedHouses.add(houseId);
        warnScenario(
          `missions: scenario '${scenarioFile}': house ${houseId} is outside houseFactions; treated as enemy`,
        );
      }
      return "enemy";
    }
    return format.houseFactions[houseId]!;
  };
  const placements: GameModelPlacement[] = [];
  const usedPlacementIds = new Set<string>();
  const playerBuildingCells: Array<{ x: number; y: number }> = [];
  const enemyBuildingCells: Array<{ x: number; y: number }> = [];
  const buildingsByHouse = new Map<number, Array<{ x: number; y: number }>>();
  const tileToCell = (position: number): { x: number; y: number } | null => {
    if (!Number.isInteger(position) || position < 0 || position > 0x0fff) return null;
    return { x: position & 0x3f, y: (position >> 6) & 0x3f };
  };

  const addPlacement = (
    baseId: string,
    type: string,
    faction: "player" | "enemy" | "neutral",
    houseId: number,
    position: number,
    buildingTypeIndex?: number,
  ): void => {
    if (placements.length >= 1000) {
      warnScenario(
        `missions: scenario '${scenarioFile}': placement limit reached; extra records skipped`,
      );
      return;
    }
    const cell = tileToCell(position);
    if (cell === null) {
      warnScenario(
        `missions: scenario '${scenarioFile}': placement '${baseId}' has invalid packed position ${position}`,
      );
      return;
    }
    if (cell.x >= mapConfig.width || cell.y >= mapConfig.height) {
      warnScenario(
        `missions: scenario '${scenarioFile}': placement '${baseId}' cell (${cell.x},${cell.y}) is outside map ${mapConfig.width}x${mapConfig.height}`,
      );
      return;
    }
    const id = uniqueIdentifier(baseId, usedPlacementIds);
    placements.push({ id, type, faction, cell });
    if (buildingTypeIndex !== undefined) {
      const cells = buildingsByHouse.get(houseId);
      if (cells) cells.push(cell);
      else buildingsByHouse.set(houseId, [cell]);
      if (faction === "player") {
        playerBuildingCells.push(cell);
      } else if (faction === "enemy") {
        enemyBuildingCells.push(cell);
      }
    }
  };

  for (const unit of parsed.units) {
    const unitType = format.unitTypes[unit.unitType];
    if (unitType === null) continue;
    if (unitType === undefined) {
      warnScenario(
        `missions: scenario '${scenarioFile}': unit record ${unit.index} has unknown unit type ${unit.unitType}`,
      );
      continue;
    }
    if (!Object.hasOwn(units, unitType)) {
      warnScenario(
        `missions: scenario '${scenarioFile}': unit record ${unit.index} maps to missing entity '${unitType}'`,
      );
      continue;
    }
    addPlacement(
      `unit_${unit.index}`,
      unitType,
      houseFaction(unit.house),
      unit.house,
      unit.position,
    );
  }
  for (const structure of parsed.structures) {
    const structureType = format.structureTypes[structure.structureType];
    if (structureType === null) continue;
    if (structureType === undefined) {
      warnScenario(
        `missions: scenario '${scenarioFile}': structure record ${structure.id} has unknown structure type ${structure.structureType}`,
      );
      continue;
    }
    if (!Object.hasOwn(buildings, structureType)) {
      warnScenario(
        `missions: scenario '${scenarioFile}': structure record ${structure.id} maps to missing entity '${structureType}'`,
      );
      continue;
    }
    addPlacement(
      `structure_${structure.id}`,
      structureType,
      houseFaction(structure.house),
      structure.house,
      structure.position,
      structure.structureType,
    );
  }
  for (const [index, part] of parsed.mapParts.entries()) {
    const structureType = format.structureTypes[part.structureType];
    if (structureType === null) continue;
    if (structureType === undefined) {
      warnScenario(
        `missions: scenario '${scenarioFile}': map part ${index} has unknown structure type ${part.structureType}`,
      );
      continue;
    }
    if (!Object.hasOwn(buildings, structureType)) {
      warnScenario(
        `missions: scenario '${scenarioFile}': map part ${index} maps to missing entity '${structureType}'`,
      );
      continue;
    }
    addPlacement(
      `map_${index}`,
      structureType,
      houseFaction(part.house),
      part.house,
      part.position,
      part.structureType,
    );
  }

  const fallbackAnchor = (
    zoneKind: string,
    defaultX: number,
    defaultY: number,
  ): { x: number; y: number } => {
    const zone = mapConfig.zones.find((candidate) => candidate.kind === zoneKind);
    if (!zone) return { x: defaultX, y: defaultY };
    return {
      x: Math.min(mapConfig.width - 1, Math.max(0, zone.x + Math.floor(zone.width / 2))),
      y: Math.min(mapConfig.height - 1, Math.max(0, zone.y + Math.floor(zone.height / 2))),
    };
  };
  const homeFallback = fallbackAnchor("start", 0, 0);
  const enemyFallback = fallbackAnchor("spawn", mapConfig.width - 1, mapConfig.height - 1);
  const spawns: GameModelSpawn[] = [];
  const usedSpawnIds = new Set<string>();
  for (const reinforcement of parsed.reinforcements) {
    if (spawns.length >= 64) {
      warnScenario(`missions: scenario '${scenarioFile}': reinforcement limit reached; extra records skipped`);
      break;
    }
    const unitType = format.unitTypes[reinforcement.unitType];
    if (unitType === null) continue;
    if (unitType === undefined || !Object.hasOwn(units, unitType)) {
      warnScenario(
        `missions: scenario '${scenarioFile}': reinforcement ${reinforcement.index} has unknown unit type ${reinforcement.unitType}`,
      );
      continue;
    }
    let anchor: { x: number; y: number } | null = null;
    if (reinforcement.location === 6) {
      anchor =
        buildingsByHouse.get(reinforcement.house)?.[0] ?? enemyBuildingCells[0] ?? enemyFallback;
    } else if (reinforcement.location === 7) {
      anchor =
        (playerHouseId !== null ? buildingsByHouse.get(playerHouseId)?.[0] : undefined) ??
        playerBuildingCells[0] ??
        homeFallback;
    } else {
      warnScenario(
        `missions: scenario '${scenarioFile}': reinforcement ${reinforcement.index} has unsupported location ${reinforcement.location}`,
      );
      continue;
    }
    const timeMs = Math.min(
      1_000_000_000,
      Math.max(0, Math.round(reinforcement.time * format.spawnTimeMsPerUnit)),
    );
    const entry: GameModelSpawn = {
      id: uniqueIdentifier(`reinforcement_${reinforcement.index}`, usedSpawnIds),
      trigger: { kind: "time", atMs: timeMs },
      units: [
        {
          unitType,
          faction: houseFaction(reinforcement.house),
          count: 1,
          cell: anchor,
          delayMs: 0,
        },
      ],
      buildings: [],
    };
    if (reinforcement.repeat) {
      entry.repeat = {
        everyMs: Math.min(10_000_000, Math.max(1, timeMs)),
        maxWaves: format.repeatMaxWaves,
      };
    }
    spawns.push(entry);
  }

  const quota = playerHouse?.quota ?? 0;
  const startingCredits = playerHouse?.credits;
  const resources: Record<string, number> | undefined =
    startingCredits !== undefined ? { [costResource]: startingCredits } : undefined;
  if (resources !== undefined) autoResources.add(costResource);
  const quotaCondition: GameModelCondition | undefined =
    quota > 0
      ? { kind: "resourceAtLeast", resource: plan.quotaResource, amount: quota }
      : undefined;
  if (quotaCondition !== undefined) autoResources.add(plan.quotaResource);

  // Сырые имена полей заголовка Dune II: ключ 7 («LoseFlags») задаёт условие
  // победы/непоражения, ключ 8 («WinFlags») — условие завершения миссии
  // (включая поражение при отсутствии построек игрока). Имена сохранены как в
  // оригинальном формате и отчёте.
  const loseFlags = parsed.basic.fields[7] ?? 0;
  const winFlags = parsed.basic.fields[8] ?? 0;
  const ignoredBuildings = new Set(format.victoryIgnoredBuildings);
  const countedBuildingTypes = Object.keys(buildings)
    .filter((buildingId) => !ignoredBuildings.has(buildingId))
    .sort();
  const noEnemyStructures = noStructuresCondition("enemy", countedBuildingTypes);
  const noPlayerStructures = noStructuresCondition("player", countedBuildingTypes);

  const finishParts: GameModelCondition[] = [];
  if ((winFlags & 1) !== 0) finishParts.push(noEnemyStructures);
  if ((winFlags & 2) !== 0) finishParts.push(noPlayerStructures);
  if ((winFlags & 4) !== 0) {
    if (quotaCondition !== undefined) finishParts.push(quotaCondition);
    else warnScenario(`missions: scenario '${scenarioFile}': winFlags quota bit without quota`);
  }
  if ((winFlags & 8) !== 0) {
    warnScenario(`missions: scenario '${scenarioFile}': winFlags timeout bit (0x8) is not modeled`);
  }
  const finishCondition =
    finishParts.length > 0 ? combineAny(finishParts) : noPlayerStructures;

  let winCondition: GameModelCondition | undefined;
  let winIncludesQuota = false;
  let winIncludesStructures = false;
  if ((loseFlags & 3) !== 0) {
    const parts: GameModelCondition[] = [];
    if ((loseFlags & 1) !== 0) {
      parts.push(noEnemyStructures);
      winIncludesStructures = true;
    }
    if ((loseFlags & 2) !== 0) {
      parts.push({ kind: "not", condition: noPlayerStructures });
      winIncludesStructures = true;
    }
    if (parts.length > 0) winCondition = combineAll(parts);
  }
  if ((loseFlags & 4) !== 0) {
    if (quotaCondition !== undefined) {
      winCondition =
        winCondition !== undefined ? combineAny([winCondition, quotaCondition]) : quotaCondition;
      winIncludesQuota = true;
    } else {
      warnScenario(`missions: scenario '${scenarioFile}': loseFlags quota bit without quota`);
    }
  }
  if ((loseFlags & 8) !== 0) {
    warnScenario(`missions: scenario '${scenarioFile}': loseFlags timeout bit (0x8) is not modeled`);
  }
  if (winCondition === undefined) {
    warnScenario(`missions: scenario '${scenarioFile}': no win condition flags are set`);
    winCondition = { kind: "not", condition: ALWAYS_TRUE_CONDITION };
  }
  const objectiveConditionKind: GameModelExtractedMission["objectiveConditionKind"] =
    winIncludesQuota && winIncludesStructures
      ? "resourceOrStructures"
      : winIncludesQuota
        ? "resourceAtLeast"
        : winIncludesStructures
          ? "structuresDestroyed"
          : "entityDefeated";
  const victory: GameModelOutcome = {
    mode: "all",
    conditions: [{ kind: "objectiveComplete", objectiveId: "primary" }],
  };
  const defeat: GameModelOutcome = {
    mode: "any",
    conditions: [
      combineAll([
        finishCondition,
        { kind: "not", condition: { kind: "objectiveComplete", objectiveId: "primary" } },
      ]),
    ],
  };
  const detail = [
    "decoded=genesis-scenario-v1",
    `placements=${placements.length}`,
    `spawns=${spawns.length}`,
    `credits=${startingCredits ?? "?"}`,
    `quota=${quota}`,
    `winFlags=${winFlags}`,
    `loseFlags=${loseFlags}`,
    `teams=${parsed.teams.length}`,
    `choam=${parsed.choam.length}`,
  ].join("; ");
  return {
    placements,
    spawns,
    ...(resources !== undefined ? { resources } : {}),
    objectiveCondition: winCondition,
    objectiveConditionKind,
    victory,
    defeat,
    ...(quota > 0 ? { quotaAmount: quota } : {}),
    ...(startingCredits !== undefined ? { startingCredits } : {}),
    placementsCount: placements.length,
    spawnsCount: spawns.length,
    loseFlags,
    winFlags,
    detail,
  };
}

function extractMissions(
  rom: Uint8Array,
  config: GameModelExtractionConfig,
  files: Map<string, RomFileEntry>,
  trace: TraceData,
  dataMap: DataMapReport | null,
  warnings: string[],
  autoResources: Set<string>,
  units: Record<string, GameModelUnitType>,
  buildings: Record<string, GameModelBuildingType>,
): {
  missions: Record<string, GameModelMission>;
  missionReports: GameModelExtractedMission[];
  textReports: GameModelExtractedText[];
} {
  const missions: Record<string, GameModelMission> = {};
  const missionReports: GameModelExtractedMission[] = [];
  const textReports: GameModelExtractedText[] = [];
  const plan = config.missions;
  const usedMissionIds = new Set<string>();
  const usedTextIds = new Set<string>();

  if (!plan) {
    const firstMapId = Object.keys(config.maps)[0]!;
    const missionId = "mission1";
    const condition: GameModelCondition = { kind: "entityDefeated", faction: "enemy", count: 1 };
    missions[missionId] = {
      name: "Mission 1",
      mapId: firstMapId,
      placements: [],
      variables: {},
      objectives: [
        {
          id: "primary",
          title: "Defeat all enemies",
          kind: "primary",
          condition,
        },
      ],
      victory: { mode: "all", conditions: [{ kind: "objectiveComplete", objectiveId: "primary" }] },
      defeat: {
        mode: "any",
        conditions: [
          { kind: "entityDefeated", faction: "player", count: 1 },
          { kind: "timeElapsed", ms: 600_000 },
        ],
      },
      spawns: [],
      scripts: [],
    };
    const evidence: GameModelExtractionEvidence[] = [
      { kind: "config", ref: "remake.gameModel.missions", detail: "no mission plan configured" },
    ];
    missionReports.push({
      id: missionId,
      name: missions[missionId]!.name!,
      house: "default",
      index: 1,
      mapId: firstMapId,
      scenarioFile: "-",
      scenarioAddress: formatHex(0),
      scenarioBytes: 1,
      scenarioSha256: crypto.createHash("sha256").update("").digest("hex"),
      objectiveId: "primary",
      objectiveConditionKind: "entityDefeated",
      textIds: [],
      scriptIds: [],
      evidence,
      confidence: computeConfidence(evidence),
    });
    return { missions, missionReports, textReports };
  }

  const quotaResource = plan.quotaResource;
  for (const house of plan.houses) {
    const start = parseHexAddress(house.textRange.start, `missions.houses.${house.id}.textRange.start`);
    const end = parseHexAddress(house.textRange.end, `missions.houses.${house.id}.textRange.end`);
    const scenarioFiles = [...files.values()]
      .map((file) => {
        if (!file.name.startsWith(house.filePrefix)) return null;
        const suffix = file.name.slice(house.filePrefix.length);
        const match = /^(\d{3})\.INI$/.exec(suffix);
        if (!match) return null;
        const index = Number.parseInt(match[1]!, 10);
        if (index < 1 || index > 999) return null;
        return { file, index };
      })
      .filter((entry): entry is { file: RomFileEntry; index: number } => entry !== null)
      .sort((a, b) => a.index - b.index);
    if (scenarioFiles.length === 0) {
      warnings.push(`missions: house '${house.id}' has no scenario files with prefix '${house.filePrefix}'`);
      continue;
    }
    const scanned = scanTextRange(rom, start, end, plan.minTextLength, `missions.houses.${house.id}`);
    const expectedTexts = scenarioFiles.length * house.roles.length;
    if (scanned.length < expectedTexts) {
      warnings.push(
        `missions: house '${house.id}' has ${scanned.length} text(s), expected ${expectedTexts} for ${scenarioFiles.length} mission(s) x ${house.roles.length} role(s)`,
      );
    } else if (scanned.length > expectedTexts) {
      warnings.push(
        `missions: house '${house.id}' has ${scanned.length} text(s), only first ${expectedTexts} used`,
      );
    }
    for (let missionIndex = 0; missionIndex < scenarioFiles.length; missionIndex++) {
      const scenario = scenarioFiles[missionIndex]!;
      const missionId = uniqueIdentifier(`${house.id}_mission${scenario.index}`, usedMissionIds);
      const scenarioData = rom.subarray(
        scenario.file.address,
        scenario.file.address + scenario.file.byteLength,
      );
      const scenarioSha256 = crypto.createHash("sha256").update(scenarioData).digest("hex");
      const textSlice = scanned.slice(
        missionIndex * house.roles.length,
        (missionIndex + 1) * house.roles.length,
      );
      const textByRole = new Map<string, ScannedText>();
      const textIds: string[] = [];
      for (let roleIndex = 0; roleIndex < house.roles.length; roleIndex++) {
        const role = house.roles[roleIndex]!;
        const text = textSlice[roleIndex];
        if (!text) continue;
        textByRole.set(role, text);
        const textId = uniqueIdentifier(
          `text_${text.address.toString(16).toUpperCase().padStart(6, "0")}`,
          usedTextIds,
        );
        const evidence: GameModelExtractionEvidence[] = [
          {
            kind: "text-scan",
            ref: `text:${house.id}@${formatHex(text.address)}`,
            detail: `role=${role}; null-terminated ASCII; ${text.byteLength} bytes`,
          },
        ];
        const dataMapId = addDataMapTextEvidence(evidence, dataMap, text.address);
        const runtimeReads = addTraceEvidence(
          evidence,
          trace,
          text.address,
          text.address + text.byteLength,
          `text:${textId}`,
        );
        textReports.push({
          id: textId,
          missionId,
          role,
          address: formatHex(text.address),
          byteLength: text.byteLength,
          text: text.text,
          ...(dataMapId !== undefined ? { dataMapId } : {}),
          runtimeReads,
          evidence,
          confidence: computeConfidence(evidence),
        });
        textIds.push(textId);
      }
      const briefing = textByRole.get("briefing") ?? textSlice[0];
      const hintText = textByRole.get("hint");
      const textQuota = extractQuotaAmount(
        [briefing?.text ?? "", hintText?.text ?? ""].filter((value) => value.length > 0),
        plan.quotaKeyword,
      );
      let decoded: DecodedGenesisScenario | null = null;
      if (plan.scenarioFormat !== undefined) {
        const mapConfig = config.maps[plan.mapId];
        if (mapConfig !== undefined) {
          try {
            decoded = decodeGenesisScenarioMission(
              scenarioData,
              plan,
              mapConfig,
              scenario.file.name,
              units,
              buildings,
              config.entities?.costResource ?? "credits",
              autoResources,
              warnings,
            );
          } catch (error) {
            warnings.push(
              `missions: scenario '${scenario.file.name}': ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
      }
      let objectiveCondition: GameModelCondition;
      let objectiveConditionKind: GameModelExtractedMission["objectiveConditionKind"];
      let quotaAmount: number | undefined;
      let victory: GameModelOutcome;
      let defeat: GameModelOutcome;
      if (decoded !== null) {
        objectiveCondition = decoded.objectiveCondition;
        objectiveConditionKind = decoded.objectiveConditionKind;
        quotaAmount = decoded.quotaAmount;
        victory = decoded.victory;
        defeat = decoded.defeat;
      } else {
        if (textQuota !== undefined) {
          objectiveConditionKind = "resourceAtLeast";
          quotaAmount = textQuota;
          objectiveCondition = {
            kind: "resourceAtLeast",
            resource: quotaResource,
            amount: textQuota,
          };
          if (!Object.hasOwn(config.resources, quotaResource)) autoResources.add(quotaResource);
        } else {
          objectiveConditionKind = "entityDefeated";
          objectiveCondition = { kind: "entityDefeated", faction: "enemy", count: 1 };
        }
        victory = { mode: "all", conditions: [{ kind: "objectiveComplete", objectiveId: "primary" }] };
        defeat = {
          mode: "any",
          conditions: [
            { kind: "entityDefeated", faction: "player", count: 1 },
            { kind: "timeElapsed", ms: plan.missionDurationMs },
          ],
        };
      }
      const objectiveDescription = [briefing?.text, hintText?.text]
        .filter((value): value is string => value !== undefined && value.length > 0)
        .join(" ");
      const missionName = `${house.label}: Mission ${scenario.index}`;
      const missionEvidence: GameModelExtractionEvidence[] = mergeEvidence(scenario.file.evidence);
      for (const report of textReports) {
        if (report.missionId !== missionId) continue;
        for (const item of report.evidence) addEvidence(missionEvidence, item);
      }
      addEvidence(missionEvidence, {
        kind: "rom-bytes",
        ref: `mission:${missionId}`,
        detail:
          decoded !== null
            ? `${decoded.detail}; texts=${textIds.length}`.slice(0, 512)
            : `objective=${objectiveConditionKind}${quotaAmount !== undefined ? `:${quotaAmount}` : ""}; texts=${textIds.length}`,
      });
      missions[missionId] = {
        name: missionName,
        mapId: plan.mapId,
        placements: decoded?.placements ?? [],
        ...(decoded?.resources !== undefined ? { resources: decoded.resources } : {}),
        variables: { missionMs: plan.missionDurationMs },
        objectives: [
          {
            id: "primary",
            title: truncateText(briefing?.text ?? missionName, 160),
            ...(objectiveDescription.length > 0
              ? { description: truncateText(objectiveDescription, 1000) }
              : {}),
            kind: "primary",
            condition: objectiveCondition,
          },
        ],
        victory,
        defeat,
        spawns: decoded?.spawns ?? [],
        scripts: [],
      };
      missionReports.push({
        id: missionId,
        name: missionName,
        house: house.id,
        index: scenario.index,
        mapId: plan.mapId,
        scenarioFile: scenario.file.name,
        scenarioAddress: formatHex(scenario.file.address),
        scenarioBytes: scenario.file.byteLength,
        scenarioSha256,
        objectiveId: "primary",
        objectiveConditionKind,
        ...(quotaAmount !== undefined ? { quotaAmount } : {}),
        ...(decoded?.startingCredits !== undefined
          ? { startingCredits: decoded.startingCredits }
          : {}),
        ...(decoded !== null
          ? {
              placements: decoded.placementsCount,
              spawns: decoded.spawnsCount,
              loseFlags: decoded.loseFlags,
              winFlags: decoded.winFlags,
            }
          : {}),
        textIds,
        scriptIds: [],
        evidence: missionEvidence,
        confidence: computeConfidence(missionEvidence),
      });
    }
  }
  return { missions, missionReports, textReports };
}

function extractScripts(
  config: GameModelExtractionConfig,
  files: Map<string, RomFileEntry>,
  missionReports: GameModelExtractedMission[],
  warnings: string[],
): GameModelExtractedScript[] {
  const scripts: GameModelExtractedScript[] = [];
  const missionByFile = new Map<string, string>();
  for (const mission of missionReports) {
    if (mission.scenarioFile !== "-") missionByFile.set(mission.scenarioFile, mission.id);
  }
  const usedIds = new Set<string>();
  for (const file of files.values()) {
    if (!config.scriptPatterns.some((pattern) => matchesPattern(file.name, pattern))) continue;
    const id = uniqueIdentifier(`script_${sanitizeIdentifier(file.name, "file")}`, usedIds);
    const missionId = missionByFile.get(file.name);
    const evidence = mergeEvidence(file.evidence);
    const script: GameModelExtractedScript = {
      id,
      file: file.name,
      kind: scriptKindForFile(file.name),
      address: formatHex(file.address),
      byteLength: file.byteLength,
      sha256: file.sha256,
      ...(missionId !== undefined ? { missionId } : {}),
      evidence,
      confidence: computeConfidence(evidence),
    };
    if (missionId !== undefined && missionByFile.size > 0) {
      // На случай коллизии файла с несколькими миссиями оставляем первую привязку.
      const existing = missionReports.find((mission) => mission.id === missionId);
      if (existing) existing.scriptIds.push(id);
    }
    scripts.push(script);
  }
  if (files.size > 0 && scripts.length === 0) {
    warnings.push("scripts: no files matched scriptPatterns");
  }
  return scripts;
}

function buildMaps(config: GameModelExtractionConfig): Record<string, GameModelMap> {
  const maps: Record<string, GameModelMap> = {};
  for (const [mapId, mapConfig] of Object.entries(config.maps)) {
    const cells =
      mapConfig.cells !== undefined
        ? [...mapConfig.cells]
        : Array.from({ length: mapConfig.width * mapConfig.height }, () => mapConfig.defaultTerrain!);
    const terrain: GameModelMap["terrain"] = {};
    for (const [terrainId, terrainConfig] of Object.entries(mapConfig.terrain)) {
      terrain[terrainId] = {
        ...(terrainConfig.name !== undefined ? { name: terrainConfig.name } : {}),
        passable: terrainConfig.passable,
        buildable: terrainConfig.buildable,
        movementCost: terrainConfig.movementCost,
      };
    }
    const zones = mapConfig.zones.map((zone) => ({
      id: zone.id,
      ...(zone.name !== undefined ? { name: zone.name } : {}),
      kind: zone.kind,
      x: zone.x,
      y: zone.y,
      width: zone.width,
      height: zone.height,
      ...(zone.resource !== undefined ? { resource: zone.resource } : {}),
    }));
    maps[mapId] = {
      ...(mapConfig.name !== undefined ? { name: mapConfig.name } : {}),
      width: mapConfig.width,
      height: mapConfig.height,
      cellWidth: mapConfig.cellWidth,
      cellHeight: mapConfig.cellHeight,
      terrain,
      cells,
      zones,
    };
  }
  return maps;
}

/**
 * Извлекает `game-model` v1 и отчёт `game-model-extraction` v1 из ROM:
 * файловый каталог → INI-таблицы (характеристики/стоимость/урон/броня) →
 * миссии/скрипты/тексты целей; evidence/confidence — из data-map, трасс
 * сценариев ввода и разбора байтов ROM. Детерминировано.
 */
export function extractGameModel(rom: Uint8Array, options: ExtractGameModelOptions): ExtractGameModelResult {
  if (!(rom instanceof Uint8Array) || rom.length < 8) {
    throw new Error("game-model: ROM must be a non-empty Uint8Array");
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(options.game) || options.game.length > 64) {
    throw new Error(`game-model: invalid game id '${options.game}'`);
  }
  const config = parseGameModelExtractionConfig(options.config);
  const warnings: string[] = [];

  let dataMap: DataMapReport | null = null;
  if (options.dataMap !== undefined) {
    dataMap = options.dataMap;
  } else if (config.dataMap !== false) {
    dataMap = analyzeRomDataMap(rom, (config.dataMap ?? {}) as DataMapOptions);
    for (const warning of dataMap.warnings) {
      warnings.push(`data-map: ${truncateText(warning, 900)}`);
    }
  }

  const trace = collectTraceData(rom, config);
  for (const warning of trace.warnings) warnings.push(warning);

  const files = extractRomFiles(rom, config, trace, dataMap, warnings);
  const tables = parseTables(rom, config, files, trace, dataMap, warnings);
  const { units, buildings, entityReports, autoResources } = extractEntities(config, tables, warnings);

  const resources: Record<string, GameModelResource> = {};
  for (const [resourceId, resourceConfig] of Object.entries(config.resources)) {
    resources[resourceId] = {
      ...(resourceConfig.name !== undefined ? { name: resourceConfig.name } : {}),
      initial: resourceConfig.initial,
      ...(resourceConfig.max !== undefined ? { max: resourceConfig.max } : {}),
      ...(resourceConfig.color !== undefined ? { color: resourceConfig.color } : {}),
    };
  }

  const maps = buildMaps(config);
  const { missions, missionReports, textReports } = extractMissions(
    rom,
    config,
    files,
    trace,
    dataMap,
    warnings,
    autoResources,
    units,
    buildings,
  );
  for (const resourceId of autoResources) {
    if (Object.hasOwn(resources, resourceId)) continue;
    resources[resourceId] = { name: titleCase(resourceId), initial: 0 };
    warnings.push(`resource '${resourceId}' auto-declared (not configured in remake.gameModel.resources)`);
  }
  const scripts = extractScripts(config, files, missionReports, warnings);

  // Привязка scriptIds у миссий: extractScripts могла добавить id сценарного файла,
  // но для миссий с пустым списком (или дублей) гарантируем ссылку на сценарий.
  const scriptByFile = new Map(scripts.map((script) => [script.file, script.id]));
  for (const mission of missionReports) {
    if (mission.scriptIds.length === 0) {
      const id = scriptByFile.get(mission.scenarioFile);
      if (id !== undefined) mission.scriptIds.push(id);
    }
  }

  if (config.startMission !== undefined && !Object.hasOwn(missions, config.startMission)) {
    throw new Error(
      `game-model: startMission '${config.startMission}' is not declared in extracted missions`,
    );
  }
  const firstMissionId = Object.keys(missions)[0];
  if (firstMissionId === undefined) {
    throw new Error("game-model: no missions were extracted (check remake.gameModel.missions/files)");
  }
  if (config.scenes !== undefined) {
    for (const [phase, sceneId] of Object.entries(config.scenes)) {
      if (sceneId !== undefined && sceneId.length === 0) {
        throw new Error(`game-model: scenes.${phase} must not be empty`);
      }
    }
  }
  const modelInput: GameModel = {
    schemaVersion: GAME_MODEL_SCHEMA_VERSION,
    format: GAME_MODEL_FORMAT,
    game: options.game,
    maps,
    resources,
    economy: { buildQueueMax: config.economy?.buildQueueMax ?? 8 },
    units,
    buildings,
    missions,
    ...(config.startMission !== undefined ? { startMission: config.startMission } : {}),
    scenes: config.scenes ?? {},
    warnings: warnings.slice(0, 256).map((warning) => truncateText(warning, 1024)),
  };
  const model = parseGameModel(modelInput);

  const confidenceCounts = { high: 0, medium: 0, low: 0 };
  const countConfidence = (items: Array<{ confidence: GameModelExtractionConfidence }>) => {
    for (const item of items) confidenceCounts[item.confidence]++;
  };
  countConfidence(tables);
  countConfidence(entityReports);
  countConfidence(textReports);
  countConfidence(missionReports);
  countConfidence(scripts);

  const reportInput: GameModelExtractionReport = {
    schemaVersion: GAME_MODEL_EXTRACTION_SCHEMA_VERSION,
    format: GAME_MODEL_EXTRACTION_FORMAT,
    game: options.game,
    rom: {
      size: rom.length,
      sha256: crypto.createHash("sha256").update(rom).digest("hex"),
    },
    dataMap: {
      enabled: dataMap !== null,
      tables: dataMap?.tables.length ?? 0,
      texts: dataMap?.texts.length ?? 0,
      rules: dataMap?.rules.length ?? 0,
      runtimeReads: dataMap?.fuzz.romReads ?? 0,
      readSites: dataMap?.fuzz.readSites ?? 0,
    },
    scenarios: trace.summaries,
    tables,
    entities: entityReports,
    texts: textReports,
    missions: missionReports,
    scripts,
    summary: {
      tables: tables.length,
      entities: entityReports.length,
      texts: textReports.length,
      missions: missionReports.length,
      scripts: scripts.length,
      highConfidence: confidenceCounts.high,
      mediumConfidence: confidenceCounts.medium,
      lowConfidence: confidenceCounts.low,
    },
    warnings: warnings.slice(0, 256).map((warning) => truncateText(warning, 1024)),
  };
  const report = parseGameModelExtractionReport(reportInput);

  fs.mkdirSync(options.outputDir, { recursive: true });
  const modelPath = path.join(options.outputDir, "game_model.json");
  const reportPath = path.join(options.outputDir, "extraction.json");
  fs.writeFileSync(modelPath, `${JSON.stringify(model, null, 2)}\n`, "utf8");
  fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  return { model, report, modelPath, reportPath };
}
