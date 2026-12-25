// Этап 12.3: SRAM (backup RAM) картриджа Sega Genesis.
// Заголовок ROM 0x1B0..0x1BB: 'RA' + конфигурация + start/end (24-bit).
// Оригинальная реализация по документации заголовка/карты памяти; поведение
// сверено с dev-only эталоном Genesis Plus GX (см. knowledge/input-regions-saves.md),
// код эталона не переносился. Массив 64 КБ (индекс `address & 0xffff`),
// активный диапазон [startAddress, endAddress], по умолчанию заполнен 0xFF.
// Браузерно-безопасный модуль без Node-builtins.

import { sha256Hex } from "@ai-gen-reverser/contracts/content-hash.js";
import { base64ToBytes, bytesToBase64 } from "./vdp.js";

export const GENESIS_SRAM_SIZE = 0x10000;
export const GENESIS_SRAM_HEADER_OFFSET = 0x1b0;
export const GENESIS_SRAM_DEFAULT_START = 0x200000;
export const GENESIS_SRAM_DEFAULT_END = 0x20ffff;
export const GENESIS_SRAM_MIN_ADDRESS = 0x200000;
export const GENESIS_SRAM_MAX_ADDRESS = 0x3fffff;

export type GenesisSramType = "even" | "odd" | "both" | "unknown";

export interface GenesisSramConfig {
  startAddress: number;
  endAddress: number;
  type: GenesisSramType;
}

export interface GenesisSramSnapshot {
  startAddress: number;
  endAddress: number;
  type: GenesisSramType;
  dataBase64: string;
  sha256: string;
}

function readUint32BE(bytes: Uint8Array, offset: number): number | null {
  if (offset < 0 || offset + 3 >= bytes.length) return null;
  return (
    (((bytes[offset] ?? 0) << 24) |
      ((bytes[offset + 1] ?? 0) << 16) |
      ((bytes[offset + 2] ?? 0) << 8) |
      (bytes[offset + 3] ?? 0)) >>>
    0
  );
}

function sramTypeFromConfig(configByte: number): GenesisSramType {
  const width = (configByte >>> 3) & 0x03;
  if (width === 0x00) return "both";
  if (width === 0x02) return "even";
  if (width === 0x03) return "odd";
  return "unknown";
}

/**
 * Определяет SRAM по заголовку ROM. Без явного 'RA' возвращает null
 * (исключения/эвристики GPGX для игр с битым заголовком не применяются).
 */
export function detectGenesisSramConfig(rom: Uint8Array): GenesisSramConfig | null {
  if (!(rom instanceof Uint8Array) || rom.length < GENESIS_SRAM_HEADER_OFFSET + 0x0c) return null;
  if (rom[0x1b0] !== 0x52 || rom[0x1b1] !== 0x41) return null; // 'RA'
  const rawStart = readUint32BE(rom, 0x1b4);
  const rawEnd = readUint32BE(rom, 0x1b8);
  if (rawStart === null || rawEnd === null) return null;
  let start = rawStart & 0xffffff;
  let end = rawEnd & 0xffffff;
  if (start === 0xff0000) return null;
  if (start >= 0x800000) {
    start = GENESIS_SRAM_DEFAULT_START;
    end = GENESIS_SRAM_DEFAULT_END;
  } else if (start < GENESIS_SRAM_MIN_ADDRESS || start > GENESIS_SRAM_MAX_ADDRESS) {
    return null;
  } else if (start > end || end - start >= GENESIS_SRAM_SIZE) {
    end = Math.min(GENESIS_SRAM_MAX_ADDRESS, start + 0xffff);
  }
  if (end < GENESIS_SRAM_MIN_ADDRESS || end > GENESIS_SRAM_MAX_ADDRESS || end < start) return null;
  return { startAddress: start, endAddress: end, type: sramTypeFromConfig(rom[0x1b2] ?? 0) };
}

export class GenesisSram {
  readonly startAddress: number;
  readonly endAddress: number;
  readonly type: GenesisSramType;
  readonly data = new Uint8Array(GENESIS_SRAM_SIZE);
  writes = 0;

  constructor(config: GenesisSramConfig, data?: Uint8Array) {
    if (
      !Number.isInteger(config.startAddress) ||
      !Number.isInteger(config.endAddress) ||
      config.startAddress < GENESIS_SRAM_MIN_ADDRESS ||
      config.endAddress > GENESIS_SRAM_MAX_ADDRESS ||
      config.endAddress < config.startAddress ||
      config.endAddress - config.startAddress >= GENESIS_SRAM_SIZE
    ) {
      throw new Error("SRAM range must be a non-empty range inside 0x200000..0x3FFFFF (max 64KB)");
    }
    if (config.type !== "even" && config.type !== "odd" && config.type !== "both" && config.type !== "unknown") {
      throw new Error("SRAM type must be 'even', 'odd', 'both' or 'unknown'");
    }
    this.startAddress = config.startAddress;
    this.endAddress = config.endAddress;
    this.type = config.type;
    this.data.fill(0xff);
    if (data) {
      if (data.length !== GENESIS_SRAM_SIZE) throw new Error("SRAM data must be 64KB");
      this.data.set(data);
    }
  }

  static fromRom(rom: Uint8Array): GenesisSram | null {
    const config = detectGenesisSramConfig(rom);
    return config ? new GenesisSram(config) : null;
  }

  get usedBytes(): number {
    return this.endAddress - this.startAddress + 1;
  }

  contains(address: number): boolean {
    const a = address & 0xffffff;
    return a >= this.startAddress && a <= this.endAddress;
  }

  indexOf(address: number): number {
    return address & 0xffff;
  }

  read8(address: number): number {
    return this.data[this.indexOf(address)] ?? 0xff;
  }

  write8(address: number, value: number): void {
    this.data[this.indexOf(address)] = value & 0xff;
    this.writes++;
  }

  resetForPowerOn(): void {
    this.data.fill(0xff);
    this.writes = 0;
  }

  sha256(): string {
    return sha256Hex(this.data);
  }

  summary(): GenesisSramSummary {
    return {
      present: true,
      startAddress: this.startAddress,
      endAddress: this.endAddress,
      type: this.type,
      usedBytes: this.usedBytes,
      writes: this.writes,
      sha256: sha256Hex(this.data),
    };
  }

  toSnapshot(): GenesisSramSnapshot {
    return {
      startAddress: this.startAddress,
      endAddress: this.endAddress,
      type: this.type,
      dataBase64: bytesToBase64(this.data),
      sha256: sha256Hex(this.data),
    };
  }

  loadSnapshot(snapshot: GenesisSramSnapshot): void {
    if (snapshot.startAddress !== this.startAddress || snapshot.endAddress !== this.endAddress) {
      throw new Error(
        `SRAM snapshot range ${snapshot.startAddress}..${snapshot.endAddress} does not match ${this.startAddress}..${this.endAddress}`,
      );
    }
    if (snapshot.type !== this.type) {
      throw new Error(`SRAM snapshot type '${snapshot.type}' does not match '${this.type}'`);
    }
    const bytes = base64ToBytes(snapshot.dataBase64, GENESIS_SRAM_SIZE, "sram.dataBase64");
    const hash = sha256Hex(bytes);
    if (snapshot.sha256 !== hash) {
      throw new Error("SRAM snapshot sha256 does not match data");
    }
    this.data.set(bytes);
    this.writes = 0;
  }
}

export interface GenesisSramSummary {
  present: boolean;
  startAddress: number | null;
  endAddress: number | null;
  type: GenesisSramType | null;
  usedBytes: number;
  writes: number;
  sha256: string | null;
}

export function emptyGenesisSramSummary(): GenesisSramSummary {
  return {
    present: false,
    startAddress: null,
    endAddress: null,
    type: null,
    usedBytes: 0,
    writes: 0,
    sha256: null,
  };
}
