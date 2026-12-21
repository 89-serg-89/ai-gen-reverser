import { SoundDriverKind } from "../types/index.js";
import { decodeKosinskiWithInfo } from "./gfx.js";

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
  /** Если Z80-образ в ROM сжат Kosinski — размер сжатого потока/распакованного образа. */
  compression?: "kosinski";
  decompressedSize?: number;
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
  /** Подсказка из game config, если была передана. */
  hint?: SoundDriverKind;
  /** Подсказка конфликтует со структурно определённым семейством ROM. */
  hintConflict?: boolean;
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

  // Некоторые драйверы (например SMPS 68k DAC-драйвер Sonic 1) начинаются с
  // нескольких DI подряд и не содержат IM 1/JP — допускаем такую вариацию.
  while (image.length > offset && image[offset] === 0xf3) {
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
    stackPointer !== undefined &&
    stackPointer > 0x400 &&
    stackPointer <= Z80_RAM_SIZE &&
    (jumpTarget === undefined || jumpTarget < Z80_RAM_SIZE);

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

type AddressOperandKind = "lea-abs" | "lea-pc" | "lea-short" | "movea-l" | "movea-w";

interface AddressOperand {
  q: number;
  next: number;
  target: number;
  kind: AddressOperandKind;
}

/**
 * Разбирает 68k-инструкцию в позиции q, если она загружает константный адрес:
 * LEA abs.L/(d16,PC)/(xxx).W,An; MOVEA.L #imm,An; MOVEA.W #imm,An.
 */
function readAddressOperandAt(rom: Buffer, q: number): AddressOperand | undefined {
  if (q < 0 || q + 4 > rom.length) return undefined;
  const b0 = rom[q];
  const b1 = rom[q + 1];

  if (b0 >= 0x41 && b0 <= 0x47) {
    if (b1 === 0xf9 && q + 6 <= rom.length) {
      return { q, next: q + 6, target: rom.readUInt32BE(q + 2), kind: "lea-abs" };
    }
    if (b1 === 0xfa) {
      const displacement = rom.readInt16BE(q + 2);
      return { q, next: q + 4, target: q + 4 + displacement, kind: "lea-pc" };
    }
    if (b1 === 0xf8) {
      const target = rom.readInt16BE(q + 2);
      return { q, next: q + 4, target, kind: "lea-short" };
    }
  }

  if (b1 === 0x7c && (b0 & 0xf1) === 0x20 && q + 6 <= rom.length) {
    return { q, next: q + 6, target: rom.readUInt32BE(q + 2), kind: "movea-l" };
  }
  if (b1 === 0x7c && (b0 & 0xf1) === 0x30) {
    return { q, next: q + 4, target: rom.readInt16BE(q + 2), kind: "movea-w" };
  }
  return undefined;
}

function findAddressReferences(rom: Buffer, address: number): AddressOperand[] {
  const refs: AddressOperand[] = [];
  for (let q = Z80_ENTRY_SCAN_START; q + 4 <= rom.length; q++) {
    const op = readAddressOperandAt(rom, q);
    if (!op || op.target !== address) continue;
    refs.push(op);
    q = op.next - 1;
  }
  return refs;
}

/**
 * Ищет размер Z80-образа по 68k-копировщику:
 * `LEA/MOVEA src,..., ... LEA/MOVEA end,...` (как в Dune: src=0x2952, end=0x41DC)
 * или по `MOVE.W/MOVEA.W #(size-1),...` рядом с распознанной ссылкой на источник.
 */
export function inferDriverSizeFromRom(rom: Buffer, address: number): number | undefined {
  if (!Number.isInteger(address) || address < 0 || address >= rom.length) return undefined;
  const refs = findAddressReferences(rom, address);
  let immediateFallback: number | undefined;

  for (const ref of refs) {
    const limit = Math.min(rom.length - 6, ref.next + 48);
    for (let q = ref.next; q <= limit; q++) {
      const endRef = readAddressOperandAt(rom, q);
      if (!endRef) continue;
      const size = endRef.target - address;
      if (size >= 0x40 && size <= MAX_DRIVER_SIZE) return size;
    }

    const windowStart = Math.max(0, ref.q - 48);
    const windowEnd = Math.min(rom.length - 4, ref.next + 48);
    for (let q = windowStart; q <= windowEnd; q++) {
      if ((rom[q] & 0xf0) === 0x30 && (rom[q + 1] === 0x3c || rom[q + 1] === 0x7c)) {
        const size = rom.readUInt16BE(q + 2) + 1;
        if (size >= 0x40 && size <= MAX_DRIVER_SIZE) {
          immediateFallback = immediateFallback === undefined ? size : Math.min(immediateFallback, size);
        }
      }
    }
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
interface DriverImageInspection {
  image: Buffer;
  romBytes: number;
  compression?: "kosinski";
}

/** Читает Z80-образ из ROM; если он сжат Kosinski, пробует декодировать его. */
function inspectDriverImage(rom: Buffer, address: number, size?: number): DriverImageInspection {
  const rawSize = size ?? Math.min(MAX_DRIVER_SIZE, rom.length - address);
  if (rawSize <= 0) return { image: Buffer.alloc(0), romBytes: 0 };
  const rawImage = rom.subarray(address, address + rawSize);
  if (analyzeZ80Entry(rawImage).entrySignature) {
    return { image: rawImage, romBytes: rawSize };
  }

  try {
    const decoded = decodeKosinskiWithInfo(rom, address, { maxOutputBytes: MAX_DRIVER_SIZE });
    if (decoded.data.length >= 0x08 && analyzeZ80Entry(decoded.data).entrySignature) {
      return { image: decoded.data, romBytes: decoded.consumedBytes, compression: "kosinski" };
    }
  } catch {
    // не Kosinski-поток — оставляем сырой образ
  }
  return { image: rawImage, romBytes: rawSize };
}

export function findCopyReferencedDrivers(rom: Buffer): Array<{ address: number; size?: number }> {
  const baseNeedle = Buffer.alloc(4);
  baseNeedle.writeUInt32BE(Z80_RAM_BASE, 0);
  const found = new Map<number, number | undefined>();

  let hit = rom.indexOf(baseNeedle, Z80_ENTRY_SCAN_START);
  while (hit >= 0) {
    const from = Math.max(0, hit - 64);
    const to = Math.min(rom.length - 6, hit + 64);
    for (let q = from; q <= to; q++) {
      const op = readAddressOperandAt(rom, q);
      if (!op) continue;
      const value = op.target;
      if (value < Z80_ENTRY_SCAN_START || value + 0x20 > rom.length) continue;
      const inspected = inspectDriverImage(rom, value);
      if (!analyzeZ80Entry(inspected.image).entrySignature) continue;
      const size = inspected.compression ? inspected.romBytes : inferDriverSizeFromRom(rom, value);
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
  if (entry.entrySignature && isInRange(entry.stackPointer, SMPS_STACK_RANGE)) {
    evidence.push(
      `z80 entry matches SMPS layout (${entry.im1 ? "IM 1 + " : ""}stack pointer in 0x1F00-0x1FFF)`,
    );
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
  const inspected = inspectDriverImage(rom, address, size);
  const effectiveSize = inspected.compression ? inspected.romBytes : size;
  const image = inspected.compression ? inspected.image : rom.subarray(address, address + size);
  const entry = analyzeZ80Entry(image);
  const hardware = analyzeZ80HardwareAccess(image);
  const hasGemsString = containsAsciiCI(image, "GEMS");
  const hasSmpsString = containsAsciiCI(image, "SMPS");
  const structural = classifyStructural(entry, hardware, hasGemsString, hasSmpsString);
  if (inspected.compression) {
    structural.evidence.unshift(
      `Kosinski-compressed Z80 image: ${effectiveSize} bytes in ROM -> ${image.length} bytes decompressed`,
    );
  }
  if (sizeInferred) {
    structural.evidence.push(`driver size inferred heuristically as ${effectiveSize} bytes (verify via sounds.z80Driver config)`);
  }

  return {
    romAddress: address,
    romAddressHex: hexAddress(address),
    size: effectiveSize,
    sizeInferred,
    discoveredBy,
    entrySignature: entry.entrySignature,
    im1: entry.im1,
    entryOffset: entry.jumpTarget,
    stackPointer: entry.stackPointer,
    hardware,
    ...(inspected.compression ? { compression: inspected.compression, decompressedSize: image.length } : {}),
    family: structural.family,
    confidence: structural.confidence,
    evidence: structural.evidence,
  };
}

function applyHint(
  candidate: SoundDriverCandidateReport,
  hint?: SoundDriverKind,
): { driver: DetectedSoundDriverKind; confidence: DriverConfidence; evidence: string[]; hintConflict: boolean } {
  const evidence = [...candidate.evidence];
  if (!hint) {
    return { driver: candidate.family, confidence: candidate.confidence, evidence, hintConflict: false };
  }

  if (candidate.family === hint) {
    evidence.push(`game config hint: ${hint} (confirmed by ROM structure)`);
    return {
      driver: hint,
      confidence: candidate.family === "custom" ? candidate.confidence : "high",
      evidence,
      hintConflict: false,
    };
  }

  if (candidate.family === "unknown" || candidate.family === "custom") {
    evidence.push(`game config hint: ${hint} (no conflicting ROM signature)`);
    return { driver: hint, confidence: "medium", evidence, hintConflict: false };
  }

  evidence.push(
    `game config hint: ${hint} conflicts with ROM signature (${candidate.family}); reporting structural family ${candidate.family}`,
  );
  return { driver: candidate.family, confidence: "low", evidence, hintConflict: true };
}

function candidateScore(candidate: SoundDriverCandidateReport, hint?: SoundDriverKind): number {
  let score = 0;
  if (candidate.family === "GEMS" || candidate.family === "SMPS") score += 4 + (candidate.confidence === "high" ? 2 : 0);
  else if (candidate.family === "custom") score += 1;
  if (candidate.entrySignature) score += 2;
  if (candidate.discoveredBy.includes("m68k-copy-routine")) score += 2;
  if (candidate.sizeInferred) score += 1;
  if (candidate.hardware.ym2612References > 0) score += 1;
  if (hint) {
    if (candidate.family === hint) score += 4;
    else if (candidate.family !== "unknown" && candidate.family !== "custom") score -= 4;
  }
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
      hint,
      hintConflict: classified.hintConflict,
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
      hint,
      hintConflict: false,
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

  const ranked = [...candidates].sort(
    (a, b) => candidateScore(b, hint) - candidateScore(a, hint) || a.romAddress - b.romAddress,
  );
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
    hint,
    hintConflict: classified.hintConflict,
    evidence: classified.evidence,
    candidates,
  };
}
