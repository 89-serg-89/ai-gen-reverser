import { SoundDriverKind } from "../types/index.js";

/**
 * Звуковая подсистема Sega Genesis.
 *
 * В статическом ROM нет готового образа Z80 RAM (0xA00000-0xA01FFF): 68k-код
 * копирует Z80-драйвер из ROM в Z80 RAM при инициализации. Поэтому детектор
 * ищет Z80-образ в ROM (по сигнатуре точки входа и/или ссылке из 68k-копировщика),
 * а не читает "Z80 RAM" из файла.
 */

export type DetectedSoundDriverKind = SoundDriverKind | "unknown";
export type DriverConfidence = "high" | "medium" | "low";

export const Z80_RAM_BASE = 0xa00000;
export const Z80_RAM_SIZE = 0x2000;
export const Z80_RAM_END = Z80_RAM_BASE + Z80_RAM_SIZE - 1;
export const MAX_DRIVER_SIZE = Z80_RAM_SIZE;

export const YM2612_PORT_0 = 0x4000;
export const YM2612_PORT_1 = 0x4002;
export const PSG_PORT = 0x7f11;

const Z80_ENTRY_SCAN_START = 0x200;
const GEMS_STACK_RANGE: [number, number] = [0x1b00, 0x1bff];
const SMPS_STACK_RANGE: [number, number] = [0x1f00, 0x1fff];

export interface Z80EntryInfo {
  /** DI; IM 1; LD SP,nn; JP nn — типичная сигнатура старта Z80-драйвера. */
  entrySignature: boolean;
  di: boolean;
  im1: boolean;
  stackPointer?: number;
  jumpTarget?: number;
}

export interface Z80HardwareAccess {
  ym2612References: number;
  psgReferences: number;
  ports: number[];
}

export interface SoundDriverCandidateReport {
  romAddress: number;
  romAddressHex: string;
  size: number;
  sizeInferred: boolean;
  discoveredBy: string[];
  entrySignature: boolean;
  im1: boolean;
  entryOffset?: number;
  stackPointer?: number;
  hardware: Z80HardwareAccess;
  /** Структурно определённое семейство (без учёта подсказки из конфига). */
  family: SoundDriverKind | "unknown";
  confidence: DriverConfidence;
  evidence: string[];
}

export interface SoundDriverDetection {
  driver: DetectedSoundDriverKind;
  confidence: DriverConfidence;
  mode: "explicit-address" | "auto-discovery";
  romAddress?: number;
  romAddressHex?: string;
  size?: number;
  entryOffset?: number;
  stackPointer?: number;
  evidence: string[];
  candidates: SoundDriverCandidateReport[];
}

export interface DetectSoundDriverOptions {
  /** Явное смещение Z80-образа в ROM; если не задано — авто-поиск. */
  address?: number;
  size?: number;
  /** Подсказка из game config (soundDriver); не отменяет проверку ROM-сигнатур. */
  hint?: SoundDriverKind;
}

function hexAddress(value: number, width = 6): string {
  return `0x${value.toString(16).toUpperCase().padStart(width, "0")}`;
}

function isInRange(value: number | undefined, [min, max]: [number, number]): boolean {
  return value !== undefined && value >= min && value <= max;
}

/** Разбирает заголовок Z80-драйвера: DI; IM 1; LD SP,nn; JP nn. */
export function analyzeZ80Entry(image: Buffer): Z80EntryInfo {
  let offset = 0;
  let di = false;
  let im1 = false;

  if (image.length > offset && image[offset] === 0xf3) {
    di = true;
    offset += 1;
  }
  if (image.length >= offset + 2 && image[offset] === 0xed && image[offset + 1] === 0x56) {
    im1 = true;
    offset += 2;
  }

  let stackPointer: number | undefined;
  if (image.length >= offset + 3 && image[offset] === 0x31) {
    stackPointer = image[offset + 1] | (image[offset + 2] << 8);
    offset += 3;
  }

  let jumpTarget: number | undefined;
  if (image.length >= offset + 3 && image[offset] === 0xc3) {
    jumpTarget = image[offset + 1] | (image[offset + 2] << 8);
  }

  const entrySignature =
    di &&
    im1 &&
    stackPointer !== undefined &&
    stackPointer > 0x400 &&
    stackPointer <= Z80_RAM_SIZE &&
    jumpTarget !== undefined &&
    jumpTarget < Z80_RAM_SIZE;

  return { entrySignature, di, im1, stackPointer, jumpTarget };
}

/** Косвенная оценка обращений Z80-кода к YM2612 (0x4000-0x4003) и PSG (0x7F11). */
export function analyzeZ80HardwareAccess(image: Buffer): Z80HardwareAccess {
  const knownPorts = new Set([YM2612_PORT_0, YM2612_PORT_0 + 1, YM2612_PORT_1, YM2612_PORT_1 + 1, PSG_PORT]);
  const ports = new Set<number>();
  let ym2612References = 0;
  let psgReferences = 0;

  // LD HL,nn / LD (nn),HL / LD (nn),A / LD A,(nn) / LD HL,(nn)
  const memoryOps = new Set([0x21, 0x22, 0x2a, 0x32, 0x3a]);
  for (let i = 0; i + 2 < image.length; i++) {
    if (!memoryOps.has(image[i])) continue;
    const address = image[i + 1] | (image[i + 2] << 8);
    if (!knownPorts.has(address)) continue;
    ports.add(address);
    if (address === PSG_PORT) psgReferences++;
    else ym2612References++;
  }

  return {
    ym2612References,
    psgReferences,
    ports: [...ports].sort((a, b) => a - b),
  };
}

function containsAsciiCI(image: Buffer, needle: string): boolean {
  if (image.length < needle.length) return false;
  return image.toString("latin1").toLowerCase().includes(needle.toLowerCase());
}

/**
 * Ищет размер Z80-образа по 68k-копировщику:
 * `LEA src.l,A0/An; ... LEA end.l,Am` (как в Dune: src=0x2952, end=0x41DC)
 * или по `MOVE.W #(size-1),Dn` рядом со ссылкой на источник/0xA00000.
 */
export function inferDriverSizeFromRom(rom: Buffer, address: number): number | undefined {
  if (!Number.isInteger(address) || address < 0 || address >= rom.length) return undefined;
  const needle = Buffer.alloc(4);
  needle.writeUInt32BE(address, 0);
  let immediateFallback: number | undefined;

  let pos = rom.indexOf(needle, Z80_ENTRY_SCAN_START);
  while (pos >= 0) {
    const opcodeAt = pos - 2;
    const isLea =
      opcodeAt >= 0 &&
      rom[opcodeAt] >= 0x40 &&
      rom[opcodeAt] <= 0x47 &&
      rom[opcodeAt + 1] === 0xf9;

    if (isLea) {
      const limit = Math.min(rom.length - 6, pos + 4 + 48);
      for (let q = pos + 4; q <= limit; q++) {
        if (rom[q] >= 0x40 && rom[q] <= 0x47 && rom[q + 1] === 0xf9) {
          const end = rom.readUInt32BE(q + 2);
          const size = end - address;
          if (size >= 0x40 && size <= MAX_DRIVER_SIZE) return size;
        }
      }
    }

    const windowStart = Math.max(0, pos - 48);
    const windowEnd = Math.min(rom.length - 4, pos + 4 + 48);
    for (let q = windowStart; q <= windowEnd; q++) {
      if ((rom[q] & 0xf0) === 0x30 && (rom[q + 1] === 0x3c || rom[q + 1] === 0x7c)) {
        const size = rom.readUInt16BE(q + 2) + 1;
        if (size >= 0x40 && size <= MAX_DRIVER_SIZE) {
          immediateFallback = immediateFallback === undefined ? size : Math.min(immediateFallback, size);
        }
      }
    }

    pos = rom.indexOf(needle, pos + 1);
  }

  return immediateFallback;
}

/** Сканирует ROM на типовые заголовки Z80-драйверов (DI; IM 1; LD SP,nn; JP nn). */
export function findZ80EntrySignatures(rom: Buffer): number[] {
  const result: number[] = [];
  for (let i = Z80_ENTRY_SCAN_START; i + 9 <= rom.length; i++) {
    if (rom[i] !== 0xf3 || rom[i + 1] !== 0xed || rom[i + 2] !== 0x56) continue;
    const entry = analyzeZ80Entry(rom.subarray(i, i + 16));
    if (entry.entrySignature) result.push(i);
  }
  return result;
}

/** Ищет источники Z80-образов рядом с 68k-ссылками на Z80 RAM (0xA00000). */
export function findCopyReferencedDrivers(rom: Buffer): Array<{ address: number; size?: number }> {
  const baseNeedle = Buffer.alloc(4);
  baseNeedle.writeUInt32BE(Z80_RAM_BASE, 0);
  const found = new Map<number, number | undefined>();

  let hit = rom.indexOf(baseNeedle, Z80_ENTRY_SCAN_START);
  while (hit >= 0) {
    const from = Math.max(0, hit - 64);
    const to = Math.min(rom.length - 6, hit + 64);
    for (let q = from; q <= to; q++) {
      if (!(rom[q] >= 0x40 && rom[q] <= 0x47 && rom[q + 1] === 0xf9)) continue;
      const value = rom.readUInt32BE(q + 2);
      if (value < Z80_ENTRY_SCAN_START || value + 0x20 > rom.length) continue;
      const entry = analyzeZ80Entry(rom.subarray(value, Math.min(rom.length, value + 16)));
      if (!entry.entrySignature) continue;
      const size = inferDriverSizeFromRom(rom, value);
      if (!found.has(value) || (found.get(value) === undefined && size !== undefined)) {
        found.set(value, size);
      }
    }
    hit = rom.indexOf(baseNeedle, hit + 1);
  }

  return [...found.entries()].map(([address, size]) => ({ address, size }));
}

interface CandidateSeed {
  address: number;
  size?: number;
  discoveredBy: Set<string>;
}

function discoverCandidateSeeds(rom: Buffer): CandidateSeed[] {
  const seeds = new Map<number, CandidateSeed>();
  const add = (address: number, size: number | undefined, source: string) => {
    const existing = seeds.get(address);
    if (existing) {
      existing.discoveredBy.add(source);
      if (existing.size === undefined && size !== undefined) existing.size = size;
    } else {
      seeds.set(address, { address, size, discoveredBy: new Set([source]) });
    }
  };

  for (const address of findZ80EntrySignatures(rom)) {
    add(address, inferDriverSizeFromRom(rom, address), "z80-entry-signature");
  }
  for (const ref of findCopyReferencedDrivers(rom)) {
    add(ref.address, ref.size ?? inferDriverSizeFromRom(rom, ref.address), "m68k-copy-routine");
  }
  return [...seeds.values()].sort((a, b) => a.address - b.address);
}

function classifyStructural(
  entry: Z80EntryInfo,
  hardware: Z80HardwareAccess,
  hasGemsString: boolean,
  hasSmpsString: boolean,
): { family: SoundDriverKind | "unknown"; confidence: DriverConfidence; evidence: string[] } {
  const evidence: string[] = [];
  if (entry.di) evidence.push("z80 entry: DI");
  if (entry.im1) evidence.push("z80 entry: IM 1");
  if (entry.stackPointer !== undefined) {
    evidence.push(`z80 entry: LD SP,0x${entry.stackPointer.toString(16).toUpperCase().padStart(4, "0")}`);
  }
  if (entry.jumpTarget !== undefined) {
    evidence.push(`z80 entry: JP 0x${entry.jumpTarget.toString(16).toUpperCase().padStart(4, "0")}`);
  }
  if (hardware.ym2612References > 0) {
    evidence.push(`YM2612 port references: ${hardware.ym2612References}`);
  }
  if (hardware.psgReferences > 0) {
    evidence.push(`PSG port references: ${hardware.psgReferences}`);
  }

  if (hasGemsString) {
    evidence.push("ASCII signature: GEMS");
    return { family: "GEMS", confidence: "high", evidence };
  }
  if (hasSmpsString) {
    evidence.push("ASCII signature: SMPS");
    return { family: "SMPS", confidence: "high", evidence };
  }

  if (entry.entrySignature && entry.im1 && isInRange(entry.stackPointer, GEMS_STACK_RANGE)) {
    evidence.push("z80 entry matches GEMS layout (IM 1 + stack pointer in 0x1B00-0x1BFF)");
    return { family: "GEMS", confidence: "medium", evidence };
  }
  if (entry.entrySignature && entry.im1 && isInRange(entry.stackPointer, SMPS_STACK_RANGE)) {
    evidence.push("z80 entry matches SMPS layout (IM 1 + stack pointer in 0x1F00-0x1FFF)");
    return { family: "SMPS", confidence: "medium", evidence };
  }

  const hasHardwareAccess = hardware.ym2612References > 0 || hardware.psgReferences > 0;
  if (entry.entrySignature && hasHardwareAccess) {
    evidence.push("no known driver signature; Z80 entry + sound hardware access detected");
    return { family: "custom", confidence: "medium", evidence };
  }
  if (entry.entrySignature) {
    evidence.push("Z80 driver entry detected, but no known driver signature or sound port references");
    return { family: "custom", confidence: "low", evidence };
  }
  evidence.push("no recognizable Z80 driver entry");
  return { family: "unknown", confidence: "low", evidence };
}

function analyzeCandidate(
  rom: Buffer,
  address: number,
  size: number,
  sizeInferred: boolean,
  discoveredBy: string[],
): SoundDriverCandidateReport {
  const image = rom.subarray(address, address + size);
  const entry = analyzeZ80Entry(image);
  const hardware = analyzeZ80HardwareAccess(image);
  const hasGemsString = containsAsciiCI(image, "GEMS");
  const hasSmpsString = containsAsciiCI(image, "SMPS");
  const structural = classifyStructural(entry, hardware, hasGemsString, hasSmpsString);

  return {
    romAddress: address,
    romAddressHex: hexAddress(address),
    size,
    sizeInferred,
    discoveredBy,
    entrySignature: entry.entrySignature,
    im1: entry.im1,
    entryOffset: entry.jumpTarget,
    stackPointer: entry.stackPointer,
    hardware,
    family: structural.family,
    confidence: structural.confidence,
    evidence: structural.evidence,
  };
}

function applyHint(
  candidate: SoundDriverCandidateReport,
  hint?: SoundDriverKind,
): { driver: DetectedSoundDriverKind; confidence: DriverConfidence; evidence: string[] } {
  const evidence = [...candidate.evidence];
  if (!hint) {
    return { driver: candidate.family, confidence: candidate.confidence, evidence };
  }

  if (candidate.family === hint) {
    evidence.push(`game config hint: ${hint} (confirmed by ROM structure)`);
    return {
      driver: hint,
      confidence: candidate.family === "custom" ? candidate.confidence : "high",
      evidence,
    };
  }

  if (candidate.family === "unknown" || candidate.family === "custom") {
    evidence.push(`game config hint: ${hint} (no conflicting ROM signature)`);
    return { driver: hint, confidence: "medium", evidence };
  }

  evidence.push(`game config hint: ${hint} conflicts with ROM signature (${candidate.family})`);
  return { driver: hint, confidence: "low", evidence };
}

function candidateScore(candidate: SoundDriverCandidateReport): number {
  let score = 0;
  if (candidate.family === "GEMS" || candidate.family === "SMPS") score += 4 + (candidate.confidence === "high" ? 2 : 0);
  else if (candidate.family === "custom") score += 1;
  if (candidate.entrySignature) score += 2;
  if (candidate.discoveredBy.includes("m68k-copy-routine")) score += 2;
  if (candidate.sizeInferred) score += 1;
  if (candidate.hardware.ym2612References > 0) score += 1;
  return score;
}

/** Детерминированная детекция звукового драйвера в ROM. */
export function detectSoundDriver(rom: Buffer, options: DetectSoundDriverOptions = {}): SoundDriverDetection {
  const { address, size, hint } = options;

  if (size !== undefined) {
    if (!Number.isInteger(size) || size < 0x20 || size > MAX_DRIVER_SIZE) {
      throw new Error(`size must be an integer in 0x20..0x${MAX_DRIVER_SIZE.toString(16)}`);
    }
    if (address === undefined) throw new Error("address is required when size is specified");
  }

  if (address !== undefined) {
    if (!Number.isInteger(address) || address < 0 || address >= rom.length) {
      throw new Error(`address out of bounds: ${address} (ROM size: ${rom.length})`);
    }
    const inferred = inferDriverSizeFromRom(rom, address);
    const resolvedSize = size ?? inferred ?? Math.min(MAX_DRIVER_SIZE, rom.length - address);
    if (resolvedSize < 0x20) {
      throw new Error(`driver image too small at 0x${address.toString(16)}: ${resolvedSize} bytes`);
    }
    if (address + resolvedSize > rom.length) {
      throw new Error(
        `driver image out of bounds: 0x${address.toString(16)} + ${resolvedSize} > ROM size ${rom.length}`,
      );
    }
    const candidate = analyzeCandidate(rom, address, resolvedSize, size === undefined && inferred !== undefined, [
      "explicit-address",
    ]);
    const classified = applyHint(candidate, hint);
    return {
      driver: classified.driver,
      confidence: classified.confidence,
      mode: "explicit-address",
      romAddress: candidate.romAddress,
      romAddressHex: candidate.romAddressHex,
      size: candidate.size,
      entryOffset: candidate.entryOffset,
      stackPointer: candidate.stackPointer,
      evidence: classified.evidence,
      candidates: [candidate],
    };
  }

  const seeds = discoverCandidateSeeds(rom);
  if (seeds.length === 0) {
    return {
      driver: "unknown",
      confidence: "low",
      mode: "auto-discovery",
      evidence: ["no Z80 driver entry signature or 68k copy reference found in ROM"],
      candidates: [],
    };
  }

  const candidates = seeds.map((seed) => {
    const inferred = seed.size === undefined ? inferDriverSizeFromRom(rom, seed.address) : undefined;
    const sizeInferred = seed.size !== undefined || inferred !== undefined;
    const resolvedSize = seed.size ?? inferred ?? Math.min(MAX_DRIVER_SIZE, rom.length - seed.address);
    return analyzeCandidate(rom, seed.address, resolvedSize, sizeInferred, [...seed.discoveredBy]);
  });

  const ranked = [...candidates].sort((a, b) => candidateScore(b) - candidateScore(a) || a.romAddress - b.romAddress);
  const selected = ranked[0];
  const classified = applyHint(selected, hint);
  if (hint) classified.evidence.push(`selected candidate: ${selected.romAddressHex} (${selected.size} bytes)`);

  return {
    driver: classified.driver,
    confidence: classified.confidence,
    mode: "auto-discovery",
    romAddress: selected.romAddress,
    romAddressHex: selected.romAddressHex,
    size: selected.size,
    entryOffset: selected.entryOffset,
    stackPointer: selected.stackPointer,
    evidence: classified.evidence,
    candidates,
  };
}
