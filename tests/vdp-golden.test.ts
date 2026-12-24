import { describe, it, expect } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { spawnSync } from "child_process";
import {
  VDP_GOLDEN_FORMAT,
  VDP_GOLDEN_SCHEMA_VERSION,
  VdpGoldenError,
  VdpGoldenReportValidationError,
  compareVdpFrames,
  parseVdpGoldenReport,
  parseVdpGoldenReportJson,
  quantizeGenesisChannel,
  runVdpGoldenComparison,
  stringifyVdpGoldenReport,
  validateVdpGoldenReport,
  type VdpGoldenOracleFrame,
  type VdpGoldenRendererFrame,
  type VdpGoldenReport,
} from "@ai-gen-reverser/extractor/oracle/vdp-golden.js";
import { ORACLE_SPEC } from "@ai-gen-reverser/extractor/oracle/oracle-spec.js";
import { isOracleAvailable } from "@ai-gen-reverser/extractor/oracle/headless-oracle.js";
import { makeTmpWorkspace } from "./helpers/fixture-rom.js";

const repoRoot = process.cwd();
const distEntry = path.join(repoRoot, "dist", "index.js");
const oracleAvailable = isOracleAvailable();

function frame(width: number, height: number, rgba: number[]): { width: number; height: number; rgba: Uint8Array } {
  const bytes = new Uint8Array(width * height * 4);
  bytes.set(rgba);
  return { width, height, rgba: bytes };
}

function solid(width: number, height: number, r: number, g: number, b: number, a = 255): Uint8Array {
  const bytes = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    bytes[i * 4] = r;
    bytes[i * 4 + 1] = g;
    bytes[i * 4 + 2] = b;
    bytes[i * 4 + 3] = a;
  }
  return bytes;
}

const fakeObserved = {
  packageVersion: ORACLE_SPEC.package.version,
  wasmSha256: ORACLE_SPEC.package.wasmSha256,
  glueSha256: ORACLE_SPEC.package.glueSha256,
  apiVersion: ORACLE_SPEC.core.apiVersion,
  libraryName: ORACLE_SPEC.core.libraryName,
  libraryVersion: ORACLE_SPEC.core.libraryVersion,
  validExtensions: "gen|smd|md|bin",
  needFullpath: false,
  blockExtract: false,
};

function fakeOracleFrame(width: number, height: number, rgba: Uint8Array): VdpGoldenOracleFrame {
  return { width, height, rgba, sha256: "a".repeat(64), observed: fakeObserved };
}

function fakeRendererFrame(width: number, height: number, rgba: Uint8Array): VdpGoldenRendererFrame {
  return {
    width,
    height,
    rgba,
    sha256: "b".repeat(64),
    stopReason: "frame-limit",
    halted: false,
    frames: 4,
    steps: 1234,
    cycles: 4567,
    warnings: ["synthetic warning"],
  };
}

function tileWords(rows: string[]): number[] {
  if (rows.length !== 8) throw new Error("tile needs 8 rows");
  const words: number[] = [];
  for (const row of rows) {
    if (row.length !== 8) throw new Error("tile row needs 8 hex digits");
    const bytes: number[] = [];
    for (let i = 0; i < 8; i += 2) bytes.push(parseInt(row.slice(i, i + 2), 16));
    words.push(((bytes[0] ?? 0) << 8) | (bytes[1] ?? 0), ((bytes[2] ?? 0) << 8) | (bytes[3] ?? 0));
  }
  return words;
}

function vramDmaCommand(destination: number): number {
  return ((((0x4000 | (destination & 0x3fff)) & 0xffff) << 16) | 0x0080 | ((destination >> 14) & 3)) >>> 0;
}

/**
 * Синтетический VDP-probe: тайлы/плоскости A+B, окно, H/V-скролл, SAT из 3 спрайтов,
 * палитровые линии, S/H (reg12=0x89 по умолчанию) и палитровый режим reg0 (0x04/0x00).
 * Всё загружается через VDP DMA из ROM-таблиц; ROM не является реальной игрой.
 */
function buildVdpProbeRom(options: { reg0?: number; reg12?: number } = {}): Buffer {
  const reg0 = options.reg0 ?? 0x04;
  const reg12 = options.reg12 ?? 0x89;
  const rom = Buffer.alloc(0x10000);

  const writeWordsAt = (offset: number, words: number[]): void => {
    for (let i = 0; i < words.length; i++) rom.writeUInt16BE(words[i] & 0xffff, offset + i * 2);
  };

  // --- ROM-таблицы (вне кода 0x200..0x4000) ---
  const CRAM_OFFSET = 0x4000;
  const TILES_OFFSET = 0x5000;
  const PLANE_A_OFFSET = 0x6000;
  const PLANE_B_OFFSET = 0x7000;
  const WINDOW_OFFSET = 0x8000;
  const SAT_OFFSET = 0x9000;
  const HSCROLL_OFFSET = 0xa000;

  // CRAM: 4 палитровые линии по 16 цветов (bus-слова BBB0GGG0RRR0).
  const cram: number[] = [];
  const baseColors = [0x0000, 0x000e, 0x00e0, 0x0e00, 0x0eee, 0x0e0e, 0x0ee0, 0x00ee];
  for (let line = 0; line < 4; line++) {
    for (let c = 0; c < 16; c++) {
      if (c < baseColors.length) cram.push(baseColors[(c + line) % baseColors.length] ?? 0);
      else cram.push(0);
    }
  }
  writeWordsAt(CRAM_OFFSET, cram);

  // Тайлы 0..7 (4bpp, 8x8): tile1..3 — для плоскостей/окна, tile4..7 — для спрайта 2x2.
  const tiles = new Array<number>(16 * 8).fill(0);
  const placeTile = (index: number, rows: string[]): void => {
    const words = tileWords(rows);
    for (let i = 0; i < words.length; i++) tiles[index * 16 + i] = words[i] ?? 0;
  };
  placeTile(1, Array(8).fill("11111111"));
  placeTile(2, Array(8).fill("22222222"));
  placeTile(3, [
    "12343210",
    "23454321",
    "34565432",
    "45676543",
    "11111111",
    "22222222",
    "33333333",
    "44444444",
  ]);
  placeTile(4, Array(8).fill("44444444"));
  placeTile(5, Array(8).fill("22222222"));
  placeTile(6, Array(8).fill("33333333"));
  placeTile(7, Array(8).fill("11111111"));
  writeWordsAt(TILES_OFFSET, tiles);

  // Plane A (32x32): прозрачный фон + несколько видимых тайлов с приоритетом/палитрой.
  const planeA = new Array<number>(32 * 32).fill(0);
  for (let row = 4; row < 10; row++) {
    for (let col = 2; col < 10; col++) {
      planeA[row * 32 + col] = col === 2 ? 0x8000 : 2 | (((col + row) & 3) << 13) | ((row & 1) === 0 ? 0x8000 : 0);
    }
  }
  writeWordsAt(PLANE_A_OFFSET, planeA);

  // Plane B (32x32): мозаика из тайлов 1..3 с палитровыми линиями и частью high-priority.
  const planeB = new Array<number>(32 * 32).fill(0);
  for (let row = 0; row < 32; row++) {
    for (let col = 0; col < 32; col++) {
      const tile = 1 + ((row * 3 + col) % 3);
      const palette = (col >> 2) & 3;
      const priority = (row + col) % 5 === 0 ? 0x8000 : 0;
      planeB[row * 32 + col] = tile | (palette << 13) | priority;
    }
  }
  writeWordsAt(PLANE_B_OFFSET, planeB);

  // Window (H40: 128 байт/строку = 64 тайла, 32 строки) — правый столбец экрана.
  const windowTable = new Array<number>(32 * 64).fill(0);
  for (let row = 0; row < 32; row++) {
    for (let col = 0; col < 64; col++) {
      windowTable[row * 64 + col] = 3 | (((row + col) & 3) << 13) | ((row % 3) === 0 ? 0x8000 : 0);
    }
  }
  writeWordsAt(WINDOW_OFFSET, windowTable);

  // SAT: 80 записей по 4 слова; цепочка 0 -> 1 -> 2 -> 0.
  const sat = new Array<number>(80 * 4).fill(0);
  const setSat = (
    index: number,
    entry: { y: number; x: number; size: number; link: number; attr: number },
  ): void => {
    sat[index * 4] = (entry.y + 128) & 0x1ff;
    sat[index * 4 + 1] = ((entry.size & 0x0f) << 8) | (entry.link & 0x7f);
    sat[index * 4 + 2] = entry.attr & 0xffff;
    sat[index * 4 + 3] = (entry.x + 128) & 0x1ff;
  };
  setSat(0, { y: 20, x: 30, size: 0x05, link: 1, attr: 4 }); // 2x2 tiles 4..7, palette 0, low priority
  setSat(1, { y: 60, x: 100, size: 0x00, link: 2, attr: 1 | (1 << 13) | 0x0800 | 0x8000 }); // hflip, palette 1, high
  setSat(2, { y: 100, x: 200, size: 0x00, link: 0, attr: 2 | (2 << 13) | 0x1000 }); // vflip, palette 2, low
  writeWordsAt(SAT_OFFSET, sat);

  // HScroll: строка 0 -> A=3, B=5; остальные строки для полноты.
  const hscroll = new Array<number>(32 * 2).fill(0);
  for (let line = 0; line < 32; line++) {
    hscroll[line * 2] = (line === 0 ? 3 : (line * 3) & 0x1f) & 0xff;
    hscroll[line * 2 + 1] = (line === 0 ? 5 : (line * 5) & 0x1f) & 0xff;
  }
  writeWordsAt(HSCROLL_OFFSET, hscroll);

  // --- ROM-заголовок и код ---
  rom.writeUInt32BE(0x00fffffc, 0);
  rom.writeUInt32BE(0x200, 4);
  rom.write("SEGA GENESIS    ", 0x100, 16, "ascii");
  rom.write("(C)TEST 2026.DEC", 0x110, 16, "ascii");
  rom.write("TEST ROM (DOMESTIC)".padEnd(48), 0x120, 48, "ascii");
  rom.write("TEST ROM (OVERSEAS)".padEnd(48), 0x150, 48, "ascii");
  rom.write("GM 00000000-00", 0x180, 14, "ascii");
  rom.writeUInt32BE(0x00000000, 0x1a0);
  rom.writeUInt32BE(0x0000ffff, 0x1a4);
  rom.writeUInt32BE(0x00ff0000, 0x1a8);
  rom.writeUInt32BE(0x00ffffff, 0x1ac);
  rom.write("JUE", 0x1f0, 3, "ascii");

  let off = 0x200;
  const emitWord = (word: number): void => {
    rom.writeUInt16BE(word & 0xffff, off);
    off += 2;
  };
  const emitReg = (reg: number, value: number): void => {
    rom.writeUInt16BE(0x33fc, off);
    rom.writeUInt16BE(((0x80 | (reg & 0x1f)) << 8) | (value & 0xff), off + 2);
    rom.writeUInt32BE(0x00c00004, off + 4);
    off += 8;
  };
  const emitControlLong = (value: number): void => {
    rom.writeUInt16BE(0x23fc, off);
    rom.writeUInt32BE(value >>> 0, off + 2);
    rom.writeUInt32BE(0x00c00004, off + 6);
    off += 10;
  };
  const emitDataWord = (value: number): void => {
    rom.writeUInt16BE(0x33fc, off);
    rom.writeUInt16BE(value & 0xffff, off + 2);
    rom.writeUInt32BE(0x00c00000, off + 4);
    off += 8;
  };
  const emitDma = (sourceOffset: number, words: number, command: number): void => {
    const sourceWord = sourceOffset >> 1;
    emitReg(19, words & 0xff);
    emitReg(20, (words >> 8) & 0xff);
    emitReg(21, sourceWord & 0xff);
    emitReg(22, (sourceWord >> 8) & 0xff);
    emitReg(23, (sourceWord >> 16) & 0x7f);
    emitControlLong(command);
  };

  // move.w #$2000,sr
  emitWord(0x46fc);
  emitWord(0x2000);
  emitReg(0, reg0);
  emitReg(1, 0x14); // mode5 + DMA enable, display off
  emitReg(12, reg12); // H40 (+ S/H если 0x08)
  emitReg(2, 0x30); // plane A 0xC000
  emitReg(4, 0x07); // plane B 0xE000
  emitReg(3, 0x2c); // window 0xB000
  emitReg(5, 0x78); // SAT 0xF000
  emitReg(13, 0x3d); // HScroll 0xF400
  emitReg(15, 0x02); // auto increment 2
  emitReg(16, 0x00); // 32x32 tilemap
  emitReg(11, 0x00); // full HScroll per line
  emitReg(7, 0x00); // backdrop = CRAM[0]

  // DMA 68k -> VDP: тайлы, плоскости, окно, SAT, HScroll; CRAM пишем через data-порт.
  emitControlLong(0xc0000000);
  for (const color of cram) emitDataWord(color);
  emitDma(TILES_OFFSET, tiles.length, vramDmaCommand(0x0000));
  emitDma(PLANE_A_OFFSET, planeA.length, vramDmaCommand(0xc000));
  emitDma(PLANE_B_OFFSET, planeB.length, vramDmaCommand(0xe000));
  emitDma(WINDOW_OFFSET, windowTable.length, vramDmaCommand(0xb000));
  emitDma(SAT_OFFSET, sat.length, vramDmaCommand(0xf000));
  emitDma(HSCROLL_OFFSET, hscroll.length, vramDmaCommand(0xf400));

  // VSRAM: word0 (plane A) = 2, word1 (plane B) = 4.
  rom.writeUInt16BE(0x33fc, off);
  rom.writeUInt16BE(0x4000, off + 2);
  rom.writeUInt32BE(0x00c00004, off + 4);
  off += 8;
  rom.writeUInt16BE(0x33fc, off);
  rom.writeUInt16BE(0x0010, off + 2);
  rom.writeUInt32BE(0x00c00004, off + 4);
  off += 8;
  emitDataWord(0x0002);
  emitDataWord(0x0004);

  // Окно: правые 48px (Window X = right 17*16), без full-line split.
  emitReg(17, 0x80 | 17);
  emitReg(18, 0x00);
  // Display on + VInt + mode5 + DMA enable.
  emitReg(1, 0x74);
  // bra.s *
  emitWord(0x60fe);

  let checksum = 0;
  for (let offset = 0x200; offset + 1 < rom.length; offset += 2) {
    checksum = (checksum + rom.readUInt16BE(offset)) & 0xffff;
  }
  rom.writeUInt16BE(checksum, 0x18e);
  return rom;
}

describe("Этап 12.1: сравнение кадров VDP-рендерера с оракулом", () => {
  it("квантует 8-битный канал в 3-битный уровень CRAM", () => {
    expect(quantizeGenesisChannel(0)).toBe(0);
    expect(quantizeGenesisChannel(36)).toBe(1);
    expect(quantizeGenesisChannel(255)).toBe(7);
    expect(quantizeGenesisChannel(248)).toBe(7);
    expect(quantizeGenesisChannel(128)).toBe(4);
    expect(quantizeGenesisChannel(Number.NaN)).toBe(0);
  });

  it("точное совпадение квантованных цветов (RGB565 оракула vs RGB8 рендерера)", () => {
    const oracle = frame(2, 2, [248, 0, 0, 255, 0, 248, 0, 255, 0, 0, 248, 255, 248, 248, 248, 255]);
    const renderer = frame(2, 2, [255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255]);
    const result = compareVdpFrames(oracle, renderer);
    expect(result).toMatchObject({
      sizeMatch: true,
      quantization: "rgb-3bit-per-channel",
      comparedPixels: 4,
      matchedPixels: 4,
      differingPixels: 0,
      colorMismatchPixels: 0,
      alphaMismatchPixels: 0,
      matchRatio: 1,
      firstMismatch: null,
      minMatchRatio: 1,
      equal: true,
      passed: true,
    });
  });

  it("фиксирует расхождение цвета, alpha и правило minMatchRatio", () => {
    const oracle = frame(2, 2, [73, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255]);
    const renderer = frame(2, 2, [255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 0, 255, 255, 255, 255]);
    const result = compareVdpFrames(oracle, renderer);
    expect(result).toMatchObject({
      sizeMatch: true,
      comparedPixels: 4,
      matchedPixels: 2,
      differingPixels: 2,
      colorMismatchPixels: 1,
      alphaMismatchPixels: 1,
      matchRatio: 0.5,
      equal: false,
      passed: false,
    });
    expect(result.firstMismatch).toEqual({
      x: 0,
      y: 0,
      oracle: [73, 0, 0, 255],
      renderer: [255, 0, 0, 255],
    });
    const tolerant = compareVdpFrames(oracle, renderer, { minMatchRatio: 0.5 });
    expect(tolerant.equal).toBe(false);
    expect(tolerant.passed).toBe(true);
    expect(tolerant.minMatchRatio).toBe(0.5);
    expect(compareVdpFrames(oracle, renderer, { minMatchRatio: 0.51 }).passed).toBe(false);
  });

  it("размерные расхождения и негативы аргументов", () => {
    const oracle = frame(2, 1, [255, 0, 0, 255, 0, 255, 0, 255]);
    const renderer = frame(1, 1, [255, 0, 0, 255]);
    const mismatch = compareVdpFrames(oracle, renderer);
    expect(mismatch).toMatchObject({
      sizeMatch: false,
      comparedPixels: 0,
      matchedPixels: 0,
      differingPixels: 0,
      matchRatio: 0,
      firstMismatch: null,
      equal: false,
      passed: false,
    });
    expect(compareVdpFrames(oracle, renderer, { minMatchRatio: 0 }).passed).toBe(false);
    expect(() => compareVdpFrames(oracle, renderer, { minMatchRatio: 1.5 })).toThrow(VdpGoldenError);
    expect(() =>
      compareVdpFrames({ width: 2, height: 2, rgba: new Uint8Array(4) }, renderer),
    ).toThrow(/RGBA length/);
    expect(() =>
      compareVdpFrames({ width: 0, height: 1, rgba: new Uint8Array(0) }, renderer),
    ).toThrow(/dimensions/);
  });
});

describe("Этап 12.1: отчёт и запуск vdp-golden с внедрёнными зависимостями", () => {
  it("собирает валидированный отчёт vdp-golden v1, учитывает ввод и предупреждения", async () => {
    const rom = new Uint8Array(0x400);
    rom.set(buildVdpProbeRom().subarray(0, 0x400));
    const oracleRgba = solid(3, 2, 248, 0, 0);
    const rendererRgba = solid(3, 2, 255, 0, 0);
    let receivedOracleRequest: unknown;
    let receivedRendererRequest: unknown;
    const deps = {
      captureOracleFrame: (request: { rom: Uint8Array; frames: number; frame: number; input: { events: unknown[] } }) => {
        receivedOracleRequest = request;
        return fakeOracleFrame(3, 2, oracleRgba);
      },
      captureRendererFrame: (request: { frames: number; frame: number; region: string; inputFrames: unknown[] }) => {
        receivedRendererRequest = request;
        return fakeRendererFrame(3, 2, rendererRgba);
      },
    };
    const report = await runVdpGoldenComparison(
      {
        rom,
        frames: 4,
        frame: 2,
        input: { schemaVersion: 1, events: [{ frame: 0, buttons: ["start", "a"] }] },
        region: "pal",
        cyclesPerFrame: 120000,
        maxSteps: 5000,
      },
      deps,
    );
    expect(report.schemaVersion).toBe(VDP_GOLDEN_SCHEMA_VERSION);
    expect(report.format).toBe(VDP_GOLDEN_FORMAT);
    expect(report.source).toEqual({ engine: "ai-gen-reverser", role: "runtime-vdp-renderer", version: "0.1.0" });
    expect(report.oracle).toEqual({ engine: ORACLE_SPEC.engine, id: ORACLE_SPEC.id, observed: fakeObserved });
    expect(report.rom.size).toBe(rom.length);
    expect(report.config).toMatchObject({
      frames: 4,
      frame: 2,
      region: "pal",
      cyclesPerFrame: 120000,
      inputEvents: 1,
      maxSteps: 5000,
      minMatchRatio: 1,
    });
    expect(report.renderer).toEqual({
      stopReason: "frame-limit",
      halted: false,
      frames: 4,
      steps: 1234,
      cycles: 4567,
    });
    expect(report.frames.oracle).toMatchObject({ width: 3, height: 2, opaquePixels: 6 });
    expect(report.frames.renderer).toMatchObject({ width: 3, height: 2, opaquePixels: 6 });
    expect(report.frames.comparison).toMatchObject({
      sizeMatch: true,
      comparedPixels: 6,
      matchedPixels: 6,
      equal: true,
      passed: true,
      firstMismatch: null,
    });
    expect(report.warnings).toEqual([
      expect.stringContaining("Input parity"),
      "synthetic warning",
    ]);
    expect(report.warnings[0]).toContain("start");
    expect(receivedOracleRequest).toMatchObject({ frames: 4, frame: 2 });
    expect((receivedOracleRequest as { input: { events: unknown[] } }).input.events).toHaveLength(1);
    expect(receivedRendererRequest).toMatchObject({ frames: 4, frame: 2, region: "pal", cyclesPerFrame: 120000, maxSteps: 5000 });
    expect((receivedRendererRequest as { inputFrames: unknown[] }).inputFrames).toHaveLength(4);

    const json = stringifyVdpGoldenReport(report);
    expect(parseVdpGoldenReportJson(json)).toEqual(report);
    expect(parseVdpGoldenReport(JSON.parse(json))).toEqual(report);
    const again = await runVdpGoldenComparison(
      { rom, frames: 4, frame: 2, input: { schemaVersion: 1, events: [{ frame: 0, buttons: ["start", "a"] }] }, region: "pal", cyclesPerFrame: 120000, maxSteps: 5000 },
      deps,
    );
    expect(again).toEqual(report);
  });

  it("фиксирует mismatch и порог minMatchRatio в отчёте", async () => {
    const rom = new Uint8Array([1, 2, 3, 4]);
    const oracleRgba = solid(2, 2, 0, 0, 255);
    const rendererRgba = solid(2, 2, 0, 0, 255);
    rendererRgba.set([255, 0, 0, 255], 0); // первый пиксель отличается (синий -> красный)
    const deps = {
      captureOracleFrame: () => fakeOracleFrame(2, 2, oracleRgba),
      captureRendererFrame: () => fakeRendererFrame(2, 2, rendererRgba),
    };
    const strict = await runVdpGoldenComparison({ rom, frames: 1, minMatchRatio: 1 }, deps);
    expect(strict.frames.comparison).toMatchObject({
      comparedPixels: 4,
      matchedPixels: 3,
      differingPixels: 1,
      colorMismatchPixels: 1,
      equal: false,
      passed: false,
      firstMismatch: { x: 0, y: 0, oracle: [0, 0, 255, 255], renderer: [255, 0, 0, 255] },
    });
    const tolerant = await runVdpGoldenComparison({ rom, frames: 1, minMatchRatio: 0.75 }, deps);
    expect(tolerant.frames.comparison).toMatchObject({ equal: false, passed: true, matchRatio: 0.75 });
    expect(validateVdpGoldenReport(tolerant)).toEqual(tolerant);

    const sizeMismatch = await runVdpGoldenComparison(
      { rom, frames: 1 },
      {
        captureOracleFrame: () => fakeOracleFrame(2, 2, oracleRgba),
        captureRendererFrame: () => fakeRendererFrame(1, 1, new Uint8Array([0, 0, 255, 255])),
      },
    );
    expect(sizeMismatch.frames.comparison).toMatchObject({
      sizeMatch: false,
      comparedPixels: 0,
      matchedPixels: 0,
      matchRatio: 0,
      firstMismatch: null,
      passed: false,
    });
    expect(validateVdpGoldenReport(sizeMismatch)).toEqual(sizeMismatch);
  });

  it("валидирует опции и пробрасывает ошибки внедрённых зависимостей", async () => {
    const rom = new Uint8Array(8);
    const deps = {
      captureOracleFrame: () => fakeOracleFrame(1, 1, new Uint8Array([0, 0, 0, 255])),
      captureRendererFrame: () => fakeRendererFrame(1, 1, new Uint8Array([0, 0, 0, 255])),
    };
    await expect(runVdpGoldenComparison({ rom: new Uint8Array(0) }, deps)).rejects.toThrow(/rom/);
    await expect(runVdpGoldenComparison({ rom, frames: 0 }, deps)).rejects.toThrow(/frames/);
    await expect(runVdpGoldenComparison({ rom, frames: 601 }, deps)).rejects.toThrow(/frames/);
    await expect(runVdpGoldenComparison({ rom, frames: 2, frame: 2 }, deps)).rejects.toThrow(/frame/);
    await expect(runVdpGoldenComparison({ rom, frames: 2, frame: -1 }, deps)).rejects.toThrow(/frame/);
    await expect(runVdpGoldenComparison({ rom, region: "secam" as never }, deps)).rejects.toThrow(/region/);
    await expect(runVdpGoldenComparison({ rom, cyclesPerFrame: 0 }, deps)).rejects.toThrow(/cyclesPerFrame/);
    await expect(runVdpGoldenComparison({ rom, maxSteps: 50_000_001 }, deps)).rejects.toThrow(/maxSteps/);
    await expect(runVdpGoldenComparison({ rom, minMatchRatio: 2 }, deps)).rejects.toThrow(/minMatchRatio/);
    await expect(
      runVdpGoldenComparison({ rom, frames: 1, input: { schemaVersion: 1, events: [{ frame: 1, buttons: [] }] } }, deps),
    ).rejects.toThrow(/frame/);
    await expect(
      runVdpGoldenComparison(
        { rom, frames: 1 },
        {
          captureOracleFrame: () => {
            throw new Error("oracle exploded");
          },
          captureRendererFrame: () => fakeRendererFrame(1, 1, new Uint8Array(4)),
        },
      ),
    ).rejects.toThrow("oracle exploded");
    const report = await runVdpGoldenComparison({ rom, frames: 1 }, deps);
    const tamper = (mutate: (value: Record<string, unknown>) => void, pattern: RegExp): void => {
      const clone = JSON.parse(JSON.stringify(report)) as Record<string, unknown>;
      mutate(clone);
      expect(() => validateVdpGoldenReport(clone)).toThrow(VdpGoldenReportValidationError);
      expect(() => validateVdpGoldenReport(clone)).toThrow(pattern);
    };
    tamper((value) => (value.format = "other"), /format/);
    tamper((value) => (value.config as Record<string, unknown>).frame = 1, /frame must be less/);
    tamper((value) => (value.config as Record<string, unknown>).minMatchRatio = 0.5, /minMatchRatio/);
    tamper((value) => ((value.frames as Record<string, unknown>).comparison as Record<string, unknown>).matchRatio = 0.5, /matchRatio/);
    tamper((value) => ((value.frames as Record<string, unknown>).comparison as Record<string, unknown>).equal = false, /equal/);
    tamper((value) => ((value.frames as Record<string, unknown>).comparison as Record<string, unknown>).passed = false, /passed/);
    tamper((value) => ((value.frames as Record<string, unknown>).comparison as Record<string, unknown>).sizeMatch = false, /sizeMatch/);
    tamper((value) => ((value.frames as Record<string, unknown>).oracle as Record<string, unknown>).width = 2, /sizeMatch|comparedPixels/);
    expect(() => parseVdpGoldenReportJson("{oops")).toThrow(/JSON parse error/);
  });
});

describe("Этап 12.1: CLI vdp-golden — валидация без оракула", () => {
  it("печатает Usage без ROM и отклоняет неверные опции/пути", () => {
    const usage = spawnSync(process.execPath, [distEntry, "vdp-golden"], {
      cwd: repoRoot,
      encoding: "utf-8",
    });
    expect(usage.status).toBe(1);
    expect(`${usage.stdout}${usage.stderr}`).toContain("Usage: vdp-golden <rom-path> [frames]");

    const ws = makeTmpWorkspace();
    try {
      fs.writeFileSync(ws.romPath, buildVdpProbeRom());
      const env = { ...process.env, WORKSPACE_PATH: ws.root };
      const run = (args: string[]) =>
        spawnSync(process.execPath, [distEntry, "vdp-golden", ...args], {
          cwd: repoRoot,
          encoding: "utf-8",
          env,
        });
      const badFrames = run([ws.romPath, "0"]);
      expect(badFrames.status).toBe(1);
      expect(`${badFrames.stdout}${badFrames.stderr}`).toMatch(/frames must be an integer in 1\.\.600/);
      const tooMany = run([ws.romPath, "601"]);
      expect(tooMany.status).toBe(1);
      expect(`${tooMany.stdout}${tooMany.stderr}`).toMatch(/frames must be an integer in 1\.\.600/);
      const badFrame = run([ws.romPath, "2", "--frame", "-1"]);
      expect(badFrame.status).toBe(1);
      expect(`${badFrame.stdout}${badFrame.stderr}`).toMatch(/--frame/);
      const badRegion = run([ws.romPath, "2", "--region", "mars"]);
      expect(badRegion.status).toBe(1);
      expect(`${badRegion.stdout}${badRegion.stderr}`).toMatch(/--region/);
      const badRatio = run([ws.romPath, "2", "--min-match-ratio", "2"]);
      expect(badRatio.status).toBe(1);
      expect(`${badRatio.stdout}${badRatio.stderr}`).toMatch(/--min-match-ratio/);
      const unknown = run([ws.romPath, "2", "--nope"]);
      expect(unknown.status).toBe(1);
      expect(`${unknown.stdout}${unknown.stderr}`).toMatch(/unknown option/);
      const extra = run([ws.romPath, "2", "extra"]);
      expect(extra.status).toBe(1);
      expect(`${extra.stdout}${extra.stderr}`).toMatch(/unexpected argument/);
      const badOutput = run([ws.romPath, "2", "--output", "outside/report.json"]);
      expect(badOutput.status).toBe(1);
      expect(`${badOutput.stdout}${badOutput.stderr}`).toMatch(/--output|must|inside|within/i);
      const badOutputExt = run([ws.romPath, "2", "--output", "extracted/report.txt"]);
      expect(badOutputExt.status).toBe(1);
      expect(`${badOutputExt.stdout}${badOutputExt.stderr}`).toMatch(/\.json/);
      const inputPath = path.join(ws.root, "bad-input.json");
      fs.writeFileSync(inputPath, "{broken");
      const badInput = run([ws.romPath, "2", "--input", inputPath]);
      expect(badInput.status).toBe(1);
      expect(`${badInput.stdout}${badInput.stderr}`).toMatch(/failed to parse --input JSON/);
    } finally {
      ws.cleanup();
    }
  });

  it.skipIf(oracleAvailable)("сообщает о недоступном оракуле с кодом 1", () => {
    const ws = makeTmpWorkspace();
    try {
      fs.writeFileSync(ws.romPath, buildVdpProbeRom());
      const result = spawnSync(process.execPath, [distEntry, "vdp-golden", ws.romPath, "1"], {
        cwd: repoRoot,
        encoding: "utf-8",
        env: { ...process.env, WORKSPACE_PATH: ws.root },
      });
      expect(result.status).toBe(1);
      expect(`${result.stdout}${result.stderr}`).toMatch(/oracle|Oracle|unavailable/i);
    } finally {
      ws.cleanup();
    }
  });
});

describe.skipIf(!oracleAvailable)("Этап 12.1: golden-сверка с оракулом (Genesis Plus GX)", () => {
  it("синтетический VDP-probe (тайлы/плоскости/окно/скролл/SAT/S-H и reg0 1-бит): совпадение 100%", async () => {
    for (const [name, options] of [
      ["full + S/H", {}],
      ["full plain", { reg12: 0x81 }],
      ["limited palette + S/H", { reg0: 0x00 }],
      ["limited palette plain", { reg0: 0x00, reg12: 0x81 }],
    ] as const) {
      const report = await runVdpGoldenComparison({ rom: buildVdpProbeRom(options), frames: 5, frame: 4 });
      expect(validateVdpGoldenReport(report), name).toEqual(report);
      expect(report.frames.comparison.sizeMatch, name).toBe(true);
      expect(report.frames.comparison.differingPixels, name).toBe(0);
      expect(report.frames.comparison.equal, name).toBe(true);
      expect(report.frames.comparison.passed, name).toBe(true);
      expect(report.frames.comparison.matchRatio, name).toBe(1);
      expect(report.frames.comparison.firstMismatch, name).toBeNull();
    }
  }, 60000);

  it("CLI vdp-golden пишет валидированный JSON в workspace/extracted/", () => {
    const ws = makeTmpWorkspace();
    try {
      fs.writeFileSync(ws.romPath, buildVdpProbeRom());
      const result = spawnSync(
        process.execPath,
        [
          distEntry,
          "vdp-golden",
          ws.romPath,
          "3",
          "--frame",
          "2",
          "--output",
          "extracted/testgame/analysis/vdp-golden.json",
        ],
        {
          cwd: repoRoot,
          encoding: "utf-8",
          env: { ...process.env, WORKSPACE_PATH: ws.root },
        },
      );
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("VDP golden:");
      expect(result.stdout).toContain("Comparison:");
      expect(result.stdout).toContain("VDP golden report saved:");
      const outPath = path.join(ws.root, "extracted", "testgame", "analysis", "vdp-golden.json");
      const report: VdpGoldenReport = parseVdpGoldenReportJson(fs.readFileSync(outPath, "utf8"));
      expect(report.config.frame).toBe(2);
      expect(report.frames.comparison.passed).toBe(true);
    } finally {
      ws.cleanup();
    }
  }, 60000);
});
