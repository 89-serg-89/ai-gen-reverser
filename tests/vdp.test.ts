import { describe, it, expect } from "vitest";
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { spawnSync } from "child_process";
import { PNG } from "pngjs";
import { EmulatorStateTool } from "@ai-gen-reverser/extractor/tools/emulator-state-tool.js";
import { makeTmpWorkspace } from "./helpers/fixture-rom.js";
import {
  GenesisVdp,
  VDP_REG,
  packCramWord,
  renderVdpFrame,
  unpackCramWord,
  vdpColorToRgb,
  type VdpRenderedFrame,
} from "@ai-gen-reverser/extractor/core/vdp.js";
import { GenesisMemory, runM68kEmulator } from "@ai-gen-reverser/extractor/core/m68k-emulator.js";

const CYCLES_PER_FRAME = 128006;
// Этап 12.6: точные границы строк GPGX (3420 MCLK/7 ≈ 488.57 такта) — шаг ceil(CF/262)=489.
const CYCLES_PER_LINE = Math.ceil(CYCLES_PER_FRAME / 262);

function writeReg(vdp: GenesisVdp, reg: number, value: number): void {
  vdp.writeControl(0x8000 | ((reg & 0x1f) << 8) | (value & 0xff));
}

function setVramWrite(vdp: GenesisVdp, address: number): void {
  vdp.writeControl(0x4000 | (address & 0x3fff));
  vdp.writeControl((address >> 14) & 3);
}

function setVramRead(vdp: GenesisVdp, address: number): void {
  vdp.writeControl(address & 0x3fff);
  vdp.writeControl((address >> 14) & 3);
}

function setCramWrite(vdp: GenesisVdp, address: number): void {
  vdp.writeControl(0xc000 | (address & 0x3fff));
  vdp.writeControl((address >> 14) & 3);
}

function setCramRead(vdp: GenesisVdp, address: number): void {
  vdp.writeControl(address & 0x3fff);
  vdp.writeControl(0x0020 | ((address >> 14) & 3));
}

function setVsramWrite(vdp: GenesisVdp, address: number): void {
  vdp.writeControl(0x4000 | (address & 0x3fff));
  vdp.writeControl(0x0010 | ((address >> 14) & 3));
}

function setVsramRead(vdp: GenesisVdp, address: number): void {
  vdp.writeControl(address & 0x3fff);
  vdp.writeControl(0x0010 | ((address >> 14) & 3));
}

function writeVramBlock(vdp: GenesisVdp, address: number, bytes: number[]): void {
  setVramWrite(vdp, address);
  for (let i = 0; i + 1 < bytes.length; i += 2) {
    vdp.writeData(((bytes[i] & 0xff) << 8) | (bytes[i + 1] & 0xff));
  }
}

function writeCram(vdp: GenesisVdp, entries: Record<number, number>): void {
  for (const [index, color] of Object.entries(entries)) {
    setCramWrite(vdp, Number(index) * 2);
    vdp.writeData(color);
  }
}

/** Записывает тайл 4bpp: 8 строк по 8 hex-цифр (0..f). */
function advanceToLine(vdp: GenesisVdp, targetLine: number): void {
  const exact = vdp.cyclesPerFrame === (vdp.region === "pal" ? 152923 : 128006);
  const targetCycles = exact
    ? Math.ceil((targetLine * 3420) / 7)
    : Math.floor((targetLine * vdp.cyclesPerFrame) / vdp.linesPerFrame);
  if (targetCycles > vdp.cycles) vdp.advance(targetCycles - vdp.cycles);
}

function writeTile(vdp: GenesisVdp, tileIndex: number, rows: string[]): void {
  if (rows.length !== 8) throw new Error("tile needs 8 rows");
  const bytes: number[] = [];
  for (const row of rows) {
    if (row.length !== 8) throw new Error("tile row needs 8 hex digits");
    for (let i = 0; i < 8; i += 2) {
      bytes.push(parseInt(row.slice(i, i + 2), 16));
    }
  }
  writeVramBlock(vdp, tileIndex * 32, bytes);
}

function writeTilemapEntry(vdp: GenesisVdp, tableBase: number, col: number, row: number, columns: number, word: number): void {
  setVramWrite(vdp, (tableBase + (row * columns + col) * 2) & 0xffff);
  vdp.writeData(word);
}

function writeWord(vdp: GenesisVdp, address: number, word: number): void {
  setVramWrite(vdp, address);
  vdp.writeData(word);
}

function setupH40(vdp: GenesisVdp): void {
  writeReg(vdp, VDP_REG.MODE1, 0x04); // full 9-bit palette (reg0 bit2)
  writeReg(vdp, VDP_REG.MODE2, 0x04); // Mode 5 (VDP enable), display off
  writeReg(vdp, VDP_REG.MODE4, 0x81); // H40
  writeReg(vdp, VDP_REG.PLANE_A, 0x30); // 0xC000
  writeReg(vdp, VDP_REG.PLANE_B, 0x07); // 0xE000
  writeReg(vdp, VDP_REG.WINDOW, 0x2c); // 0xB000
  writeReg(vdp, VDP_REG.SPRITE_TABLE, 0x78); // 0xF000
  writeReg(vdp, VDP_REG.HSCROLL_TABLE, 0x3d); // 0xF400
  writeReg(vdp, VDP_REG.AUTO_INCREMENT, 2);
}

function enableDisplay(vdp: GenesisVdp): void {
  const current = vdp.regs[VDP_REG.MODE2];
  writeReg(vdp, VDP_REG.MODE2, current | 0x40);
}

function rgbaAt(frame: VdpRenderedFrame, x: number, y: number): [number, number, number, number] {
  const offset = (y * frame.width + x) * 4;
  return [frame.rgba[offset], frame.rgba[offset + 1], frame.rgba[offset + 2], frame.rgba[offset + 3]];
}

/** Минимальный ROM-цикл: включает VDP (H40, display+VInt, красный backdrop) и крутится. */
function buildLoopRom(): Buffer {
  const rom = Buffer.alloc(0x1000);
  rom.writeUInt32BE(0x00fffffc, 0);
  rom.writeUInt32BE(0x200, 4);
  const words = [
    0x46fc, 0x2000, // move.w #$2000,sr
    0x33fc, 0x8004, 0x00c0, 0x0004, // reg0 full palette
    0x33fc, 0x8104, 0x00c0, 0x0004, // reg1 mode5
    0x33fc, 0x8c81, 0x00c0, 0x0004, // reg12 H40
    0x33fc, 0x8700, 0x00c0, 0x0004, // reg7 backdrop 0
    0x23fc, 0xc000, 0x0000, 0x00c0, 0x0004, // move.l #$C0000000,(C00004) CRAM addr 0
    0x33fc, 0x000e, 0x00c0, 0x0000, // move.w #0x000E,(C00000) red 7
    0x33fc, 0x8164, 0x00c0, 0x0004, // display on + VInt enable + mode5
    0x60fe, // bra.s *
  ];
  for (let i = 0; i < words.length; i++) rom.writeUInt16BE(words[i], 0x200 + i * 2);
  return rom;
}

function sha256Hex(bytes: Uint8Array): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

describe("Этап 9.3: VDP — порты, память, счётчики", () => {
  it("регистры, data-порт, VRAM/CRAM/VSRAM, автоинкремент и чтение", () => {
    const vdp = new GenesisVdp();
    writeReg(vdp, VDP_REG.MODE2, 0x04);
    writeReg(vdp, VDP_REG.AUTO_INCREMENT, 2);
    expect(vdp.regs[VDP_REG.MODE2]).toBe(0x04);
    expect(vdp.regs[VDP_REG.AUTO_INCREMENT]).toBe(2);

    setVramWrite(vdp, 0x1000);
    vdp.writeData(0x1234);
    vdp.writeData(0xabcd);
    expect(Array.from(vdp.vram.slice(0x1000, 0x1004))).toEqual([0x12, 0x34, 0xab, 0xcd]);

    setVramRead(vdp, 0x1000);
    expect(vdp.readData()).toBe(0x1234);
    expect(vdp.readData()).toBe(0xabcd);
    // Адрес продолжает инкрементироваться после чтения
    expect(vdp.readData()).toBe(0x0000);

    // Нечётный адрес VRAM меняет байты местами (big-endian word store)
    setVramWrite(vdp, 0x1001);
    vdp.writeData(0x1122);
    expect(Array.from(vdp.vram.slice(0x1000, 0x1004))).toEqual([0x22, 0x11, 0xab, 0xcd]);

    // CRAM: упаковка 16-бит шины (BBB0GGG0RRR0) <-> 9-бит (BBBGGGRRR)
    expect(packCramWord(0x0e00)).toBe(0x1c0);
    expect(unpackCramWord(packCramWord(0x00e0))).toBe(0x00e0);
    setCramWrite(vdp, 0x20); // палитра 1, цвет 0 (байтовый адрес 32)
    vdp.writeData(0x0eee);
    expect(vdp.cram[0x10]).toBe(packCramWord(0x0eee));
    setCramRead(vdp, 0x20);
    expect(vdp.readData()).toBe(0x0eee);

    // VSRAM: запись/чтение, старшие биты чтения маскируются 11 битами
    setVsramWrite(vdp, 0x0c);
    vdp.writeData(0xffff);
    expect(vdp.vsram[6]).toBe(0xffff);
    setVsramRead(vdp, 0x0c);
    expect(vdp.readData()).toBe(0x07ff);

    // Цвета CRAM (9-битный packed BBBGGGRRR): биты 0..2=R, 3..5=G, 6..8=B
    expect(vdpColorToRgb(packCramWord(0x00e), "normal")).toEqual([238, 0, 0]);
    expect(vdpColorToRgb(packCramWord(0x00e), "shadow")).toEqual([119, 0, 0]);
    expect(vdpColorToRgb(packCramWord(0x00e), "highlight")).toEqual([238, 119, 119]);
    expect(vdpColorToRgb(packCramWord(0xe00), "normal")).toEqual([0, 0, 238]);
    expect(vdpColorToRgb(packCramWord(0x0e0), "normal")).toEqual([0, 238, 0]);

    // 8-битное чтение VRAM (код 0x0C): байт по адресу
    vdp.writeControl(0x1000);
    vdp.writeControl(0x0030); // code 0x0c, addr high 0
    expect(vdp.readData()).toBe(0x22);
  });

  it("зеркалирование регистров 24..31, reset и валидация advance", () => {
    const vdp = new GenesisVdp();
    writeReg(vdp, 0x18, 0x12); // reg24 -> reg0
    expect(vdp.regs[0]).toBe(0x12);
    writeReg(vdp, 0x1f, 0x34); // reg31 -> reg7
    expect(vdp.regs[7]).toBe(0x34);
    writeReg(vdp, 0x00, 0x04);
    writeReg(vdp, 0x01, 0x64);
    setCramWrite(vdp, 0);
    vdp.writeData(0x00e);
    setVramWrite(vdp, 0x100);
    vdp.writeData(0xabcd);
    vdp.advance(CYCLES_PER_LINE * 5);
    expect(() => vdp.advance(-1)).toThrow(/non-negative/);
    vdp.reset();
    expect(Array.from(vdp.regs)).toEqual(new Array(24).fill(0));
    expect(vdp.cram[0]).toBe(0);
    expect(vdp.readVramWord(0x100)).toBe(0);
    expect(vdp.cycles).toBe(0);
    expect(vdp.frame).toBe(0);
    expect(vdp.line).toBe(0);
    expect(vdp.summary().flags.displayEnabled).toBe(false);
  });

  it("H/V-счётчики следуют строкам, V-счётчик заворачивается как на NTSC/PAL", () => {
    const vdp = new GenesisVdp({ region: "ntsc" });
    writeReg(vdp, VDP_REG.MODE2, 0x04);
    for (let line = 0; line < 10; line++) vdp.advance(CYCLES_PER_LINE);
    expect(vdp.line).toBe(10);
    expect(vdp.vCounter).toBe(10);
    const hv = vdp.readHvCounter();
    expect((hv >> 8) & 0xff).toBe(10);
    expect(hv & 0xff).toBe(vdp.hCounter);

    // NTSC: после 234 отображаемый V-счётчик уходит в минус (0xEA..0xFF)
    vdp.advance(CYCLES_PER_LINE * 230); // line 240
    expect(vdp.line).toBe(240);
    expect(vdp.vCounter).toBe((240 - 262) & 0xff);
    expect(vdp.vCounter).toBe(0xea);

    // Строка завершает кадр на 262-й
    vdp.advance(CYCLES_PER_LINE * 22);
    expect(vdp.frame).toBe(1);
    expect(vdp.line).toBe(0);

    const pal = new GenesisVdp({ region: "pal" });
    writeReg(pal, VDP_REG.MODE2, 0x04);
    expect(pal.linesPerFrame).toBe(313);
    expect(pal.currentStatusWord() & 1).toBe(1);
    advanceToLine(pal, 250);
    expect(pal.line).toBe(250);
    expect(pal.vCounter).toBe(250);
    pal.advance(pal.cyclesPerFrame - pal.cycles + 1); // добираем до следующего кадра
    expect(pal.frame).toBe(1);
    expect(pal.line).toBe(0);
  });

  it("статус: VBlank flag, регион, палитра/display, сброс флагов чтением", () => {
    const vdp = new GenesisVdp({ region: "ntsc" });
    // Без display инициализации status VBLANK flag взведён (как в железе), FIFO empty = bit9
    expect(vdp.currentStatusWord() & 0x0008).not.toBe(0);
    expect(vdp.currentStatusWord() & 0x0200).not.toBe(0);
    expect(vdp.currentStatusWord() & 0x0001).toBe(0);

    writeReg(vdp, VDP_REG.MODE2, 0x04);
    writeReg(vdp, VDP_REG.MODE4, 0x01);
    enableDisplay(vdp);
    expect(vdp.currentStatusWord() & 0x0008).toBe(0);

    // Доходим до строки 224 (начало VBlank) в пределах первого кадра
    vdp.advance(CYCLES_PER_LINE * 223);
    expect(vdp.line).toBe(223);
    expect(vdp.currentStatusWord() & 0x0008).toBe(0);
    vdp.advance(CYCLES_PER_LINE);
    expect(vdp.line).toBe(224);
    expect(vdp.currentStatusWord() & 0x0008).not.toBe(0);
    expect(vdp.currentStatusWord() & 0x0080).not.toBe(0);
    const status = vdp.readStatus();
    expect(status & 0x0080).not.toBe(0);
    // Чтение статуса очищает VInt-флаг
    expect(vdp.currentStatusWord() & 0x0080).toBe(0);
    // display включён, но строка 224 всё ещё VBlank
    expect(vdp.currentStatusWord() & 0x0008).not.toBe(0);
  });

  it("прерывания: VBlank — уровень 6, HBlank — уровень 4", () => {
    const vdp = new GenesisVdp();
    writeReg(vdp, VDP_REG.MODE2, 0x24); // display off + VInt enable + mode5
    writeReg(vdp, VDP_REG.MODE1, 0x10); // HInt enable
    writeReg(vdp, VDP_REG.HINT_RATE, 3); // каждые 4 строки

    const events: Array<{ line: number; level: number }> = [];
    for (let i = 0; i < 230; i++) {
      const level = vdp.advance(CYCLES_PER_LINE);
      if (level > 0) events.push({ line: vdp.line, level });
    }
    const hblankEvents = events.filter((event) => event.level === 4);
    expect(hblankEvents.length).toBeGreaterThan(50);
    expect(hblankEvents[0]?.line).toBe(4);
    expect(hblankEvents.every((event) => event.line % 4 === 0)).toBe(true);

    const vblankEvents = events.filter((event) => event.level === 6);
    expect(vblankEvents.length).toBeGreaterThanOrEqual(1);
    expect(vblankEvents[0]?.line).toBe(224);
    expect(vdp.interrupts.vblankCount).toBeGreaterThanOrEqual(1);

    // ACK VBlank очищает флаг VInt
    expect(vdp.acknowledgeInterrupt(6)).toBeLessThanOrEqual(6);
    expect(vdp.vCounter).toBe(230);

    // Без IE0 VBlank-флаг взводится, но IRQ не приходит
    const noIrq = new GenesisVdp();
    writeReg(noIrq, VDP_REG.MODE2, 0x04);
    let any = 0;
    for (let i = 0; i < 230; i++) any |= noIrq.advance(CYCLES_PER_LINE);
    expect(any).toBe(0);
    expect(noIrq.interrupts.vblankCount).toBe(0);
    expect(noIrq.currentStatusWord() & 0x0080).not.toBe(0);
  });
});

describe("Этап 9.3: VDP DMA", () => {
  it("DMA Fill VRAM и CRAM", () => {
    const vdp = new GenesisVdp();
    writeReg(vdp, VDP_REG.MODE2, 0x14); // Mode5 + DMA enable
    writeReg(vdp, VDP_REG.AUTO_INCREMENT, 2);
    writeReg(vdp, VDP_REG.DMA_LENGTH_LOW, 0x10);
    writeReg(vdp, VDP_REG.DMA_LENGTH_HIGH, 0x00);
    writeReg(vdp, VDP_REG.DMA_SOURCE_LOW, 0);
    writeReg(vdp, VDP_REG.DMA_SOURCE_MID, 0);
    writeReg(vdp, VDP_REG.DMA_SOURCE_HIGH, 0x80); // DMD=10 -> VRAM fill
    vdp.writeControl(0x4000 | 0x0100);
    vdp.writeControl(0x0080); // DMA to VRAM 0x0100
    expect(vdp.summary().flags.dmaFillPending).toBe(true);
    expect(vdp.currentStatusWord() & 0x0002).not.toBe(0);

    vdp.writeData(0xaa55); // первая запись + запуск fill (16 байт, шаг 2)
    expect(vdp.vram[0x0100]).toBe(0xaa);
    expect(vdp.vram[0x0101]).toBe(0x55);
    // Этап 12.6: DMA Fill идёт со скоростью GPGX (166 байт/строку при выключенном display) — ждём завершения.
    vdp.advance(100);
    for (let i = 0; i < 16; i++) {
      expect(vdp.vram[0x0102 + i * 2]).toBe(0xaa);
      if (i < 15) expect(vdp.vram[0x0103 + i * 2]).toBe(0);
    }
    expect(vdp.dma.fillOps).toBe(1);
    expect(vdp.dma.wordsTransferred).toBe(16);
    expect(vdp.regs[VDP_REG.DMA_LENGTH_LOW]).toBe(0);
    expect(vdp.regs[VDP_REG.DMA_LENGTH_HIGH]).toBe(0);
    expect(vdp.summary().flags.dmaFillPending).toBe(false);

    // CRAM fill: 4 слова, цвет 0x00E (красный 7)
    writeReg(vdp, VDP_REG.DMA_LENGTH_LOW, 4);
    writeReg(vdp, VDP_REG.DMA_LENGTH_HIGH, 0);
    writeReg(vdp, VDP_REG.DMA_SOURCE_HIGH, 0x80);
    vdp.writeControl(0xc000); // CRAM DMA dest 0
    vdp.writeControl(0x0080);
    vdp.writeData(0x000e);
    vdp.advance(100);
    const expected = packCramWord(0x000e);
    expect(vdp.cram[0]).toBe(expected);
    for (let i = 1; i <= 4; i++) expect(vdp.cram[i]).toBe(expected);
    expect(vdp.dma.fillOps).toBe(2);
  });

  it("DMA 68k->VRAM читает ROM и RAM через шину, уважает 128KB окно и enable", () => {
    const rom = new Uint8Array(0x40000);
    rom.set([0x12, 0x34, 0x56, 0x78, 0x9a, 0xbc, 0xde, 0xf0], 0x100);
    // На границе 128KB (0x20000) лежат данные из начала ROM
    rom.set([0xaa, 0xbb], 0x00000);
    const memory = new GenesisMemory(rom);
    const vdp = memory.vdp;
    writeReg(vdp, VDP_REG.MODE2, 0x14);
    writeReg(vdp, VDP_REG.AUTO_INCREMENT, 2);
    writeReg(vdp, VDP_REG.DMA_LENGTH_LOW, 4);
    writeReg(vdp, VDP_REG.DMA_LENGTH_HIGH, 0);
    // source = (high<<17) | (reg21/22<<1) -> 0x100 => source-words = 0x80
    writeReg(vdp, VDP_REG.DMA_SOURCE_LOW, 0x80);
    writeReg(vdp, VDP_REG.DMA_SOURCE_MID, 0);
    writeReg(vdp, VDP_REG.DMA_SOURCE_HIGH, 0x00);
    // long write в control-порт: команда VRAM DMA dest 0x2000 = 0x60000080
    memory.write32(0xc00004, 0x60000080);
    expect(Array.from(vdp.vram.slice(0x2000, 0x2008))).toEqual([0x12, 0x34, 0x56, 0x78, 0x9a, 0xbc, 0xde, 0xf0]);
    expect(vdp.dma.transfers).toBe(1);
    expect(vdp.dma.wordsTransferred).toBe(4);
    expect(vdp.regs[VDP_REG.DMA_SOURCE_LOW]).toBe(0x84);
    expect(vdp.regs[VDP_REG.DMA_LENGTH_LOW]).toBe(0);

    // Источник в work RAM
    memory.ram[0x200] = 0xde;
    memory.ram[0x201] = 0xad;
    memory.ram[0x202] = 0xbe;
    memory.ram[0x203] = 0xef;
    writeReg(vdp, VDP_REG.DMA_LENGTH_LOW, 2);
    writeReg(vdp, VDP_REG.DMA_SOURCE_LOW, 0x00);
    writeReg(vdp, VDP_REG.DMA_SOURCE_MID, 0x01); // source words 0x0100 -> byte 0x200? wait 0x0100<<1=0x200 relative window
    writeReg(vdp, VDP_REG.DMA_SOURCE_HIGH, 0x7b); // high bits: 0x7b? source = (0x7b<<17)|(0x100<<1) > mask
    // Проще: используем RAM-адрес 0xFF0200: source word = 0x7F8100? DMA 68k RAM special reads work_ram for source in 0xFF0000.. у GPGX
    // В нашей шине адрес вычисляется 24-битным: (high & 0x7f)<<17 | words<<1.
    // Для 0xFF0200: high=0x7F (0xFE0000), words=(0xFF0200-0xFE0000)>>1 = 0x8100.
    writeReg(vdp, VDP_REG.DMA_SOURCE_HIGH, 0x7f);
    writeReg(vdp, VDP_REG.DMA_SOURCE_LOW, 0x00);
    writeReg(vdp, VDP_REG.DMA_SOURCE_MID, 0x81);
    memory.write32(0xc00004, 0x60100080); // dest VRAM 0x2010: high word 0x6010, low 0x0080
    expect(Array.from(vdp.vram.slice(0x2010, 0x2014))).toEqual([0xde, 0xad, 0xbe, 0xef]);

    // 128KB boundary wrap: source words 0x1FFFF? word addr 0xFFFF -> byte 0x1FFFE (high=0)
    writeReg(vdp, VDP_REG.DMA_LENGTH_LOW, 2);
    writeReg(vdp, VDP_REG.DMA_SOURCE_LOW, 0xff);
    writeReg(vdp, VDP_REG.DMA_SOURCE_MID, 0xff);
    writeReg(vdp, VDP_REG.DMA_SOURCE_HIGH, 0x00);
    memory.write32(0xc00004, 0x60300080); // dest 0x2030
    // Первое слово из 0x1FFFE (в ROM не задано -> 0), второе заворачивается на начало 128KB окна (0x00 = 0xAA,0xBB)
    expect(vdp.vram[0x2032]).toBe(0xaa);
    expect(vdp.vram[0x2033]).toBe(0xbb);

    // DMA disabled (bit4 reg1 сброшен) — команда не запускает передачу
    writeReg(vdp, VDP_REG.MODE2, 0x04);
    writeReg(vdp, VDP_REG.DMA_LENGTH_LOW, 2);
    writeReg(vdp, VDP_REG.DMA_SOURCE_LOW, 0x80);
    writeReg(vdp, VDP_REG.DMA_SOURCE_MID, 0);
    writeReg(vdp, VDP_REG.DMA_SOURCE_HIGH, 0);
    const transfersBefore = vdp.dma.transfers;
    memory.write32(0xc00004, 0x60500080); // dest 0x2050
    expect(vdp.dma.transfers).toBe(transfersBefore);
    expect(Array.from(vdp.vram.slice(0x2050, 0x2054))).toEqual([0, 0, 0, 0]);
  });

  it("DMA Copy копирует байты VRAM", () => {
    const vdp = new GenesisVdp();
    writeReg(vdp, VDP_REG.MODE2, 0x14);
    writeReg(vdp, VDP_REG.AUTO_INCREMENT, 2);
    writeVramBlock(vdp, 0x0100, [0x11, 0x22, 0x33, 0x44]);
    writeReg(vdp, VDP_REG.DMA_LENGTH_LOW, 4);
    writeReg(vdp, VDP_REG.DMA_LENGTH_HIGH, 0);
    writeReg(vdp, VDP_REG.DMA_SOURCE_LOW, 0x00);
    writeReg(vdp, VDP_REG.DMA_SOURCE_MID, 0x01); // source VRAM byte address 0x100
    writeReg(vdp, VDP_REG.DMA_SOURCE_HIGH, 0xc0); // DMD=11 copy
    vdp.writeControl(0x4000 | 0x0200);
    vdp.writeControl(0x0080); // dest VRAM 0x200
    vdp.advance(100); // Этап 12.6: DMA Copy завершается по тактам (rate GPGX)
    expect(vdp.vram[0x0200]).toBe(0x11);
    expect(vdp.vram[0x0202]).toBe(0x22);
    expect(vdp.vram[0x0204]).toBe(0x33);
    expect(vdp.vram[0x0206]).toBe(0x44);
    expect(vdp.dma.copyOps).toBe(1);
    expect(vdp.dma.wordsTransferred).toBe(4);
    expect(vdp.regs[VDP_REG.DMA_SOURCE_LOW]).toBe(0x04);
    expect(vdp.regs[VDP_REG.DMA_SOURCE_MID]).toBe(0x01);
  });

  it("DMA Fill VSRAM (fill-слово, шаг автоинкремента, статистика)", () => {
    const vdp = new GenesisVdp();
    writeReg(vdp, VDP_REG.MODE2, 0x14);
    writeReg(vdp, VDP_REG.AUTO_INCREMENT, 2);
    writeReg(vdp, VDP_REG.DMA_LENGTH_LOW, 4);
    writeReg(vdp, VDP_REG.DMA_LENGTH_HIGH, 0);
    writeReg(vdp, VDP_REG.DMA_SOURCE_LOW, 0);
    writeReg(vdp, VDP_REG.DMA_SOURCE_MID, 0);
    writeReg(vdp, VDP_REG.DMA_SOURCE_HIGH, 0x80); // DMD=10 fill
    // VSRAM DMA dest 0: command 0x40000090 (high word 0x4000, low 0x0090)
    vdp.writeControl(0x4000);
    vdp.writeControl(0x0090);
    expect(vdp.summary().flags.dmaFillPending).toBe(true);
    vdp.writeData(0x1234);
    expect(vdp.vsram[0]).toBe(0x1234);
    vdp.advance(100); // Этап 12.6: DMA Fill продвигается по тактам
    for (let i = 1; i <= 4; i++) expect(vdp.vsram[i]).toBe(0x1234);
    expect(vdp.dma.fillOps).toBe(1);
    expect(vdp.dma.wordsTransferred).toBe(4);
    // 5-я запись (слово 5) остаётся нетронутой
    expect(vdp.vsram[5]).toBe(0);
    expect(vdp.regs[VDP_REG.DMA_LENGTH_LOW]).toBe(0);
    expect(vdp.summary().flags.dmaFillPending).toBe(false);
  });

  it("DMA 68k->CRAM и 68k->VSRAM из ROM", () => {
    const rom = new Uint8Array(0x1000);
    const data = [0x0eee, 0x000e, 0x0040, 0x0080, 0x0123, 0x0456];
    for (let i = 0; i < data.length; i++) {
      rom[0x100 + i * 2] = (data[i] >> 8) & 0xff;
      rom[0x100 + i * 2 + 1] = data[i] & 0xff;
    }
    const memory = new GenesisMemory(rom);
    const vdp = memory.vdp;
    writeReg(vdp, VDP_REG.MODE2, 0x14);
    writeReg(vdp, VDP_REG.AUTO_INCREMENT, 2);
    writeReg(vdp, VDP_REG.DMA_LENGTH_LOW, 2);
    writeReg(vdp, VDP_REG.DMA_LENGTH_HIGH, 0);
    writeReg(vdp, VDP_REG.DMA_SOURCE_LOW, 0x80);
    writeReg(vdp, VDP_REG.DMA_SOURCE_MID, 0);
    writeReg(vdp, VDP_REG.DMA_SOURCE_HIGH, 0);
    memory.write32(0xc00004, 0xc0000080); // CRAM DMA dest 0
    expect(vdp.cram[0]).toBe(packCramWord(0x0eee));
    expect(vdp.cram[1]).toBe(packCramWord(0x000e));

    writeReg(vdp, VDP_REG.DMA_LENGTH_LOW, 2);
    writeReg(vdp, VDP_REG.DMA_SOURCE_LOW, 0x84); // ROM 0x108
    memory.write32(0xc00004, 0x40000090); // VSRAM DMA dest 0
    expect(vdp.vsram[0]).toBe(0x0123);
    expect(vdp.vsram[1]).toBe(0x0456);
  });
});

describe("Этап 9.3: растеризация VDP", () => {
  it("фон/display off и backdrop (палитра из reg7)", () => {
    const vdp = new GenesisVdp();
    writeReg(vdp, VDP_REG.MODE1, 0x04);
    writeReg(vdp, VDP_REG.MODE2, 0x04);
    writeReg(vdp, VDP_REG.AUTO_INCREMENT, 2);
    writeCram(vdp, { 0: 0x00e, 0x10: 0x0e0 });
    writeReg(vdp, VDP_REG.BACKGROUND_COLOR, 0x00);
    let frame = renderVdpFrame(vdp);
    expect(frame.width).toBe(256);
    expect(frame.height).toBe(224);
    expect(frame.displayEnabled).toBe(false);
    expect(rgbaAt(frame, 0, 0)).toEqual([238, 0, 0, 255]);
    expect(rgbaAt(frame, 255, 223)).toEqual([238, 0, 0, 255]);

    // H40 + backdrop = палитра 1 цвет 0 (зелёный)
    setupH40(vdp);
    writeReg(vdp, VDP_REG.BACKGROUND_COLOR, 0x10);
    enableDisplay(vdp);
    frame = renderVdpFrame(vdp);
    expect(frame.width).toBe(320);
    expect(frame.height).toBe(224);
    expect(frame.displayEnabled).toBe(true);
    expect(rgbaAt(frame, 100, 100)).toEqual([0, 238, 0, 255]);
  });

  it("плоскости A/B, палитры, flip и приоритет", () => {
    const vdp = new GenesisVdp();
    setupH40(vdp);
    enableDisplay(vdp);
    writeCram(vdp, {
      0: 0x000,
      1: 0x00e, // красный
      2: 0x0e0, // зелёный
      17: 0x00e, // палитра 1 цвет 1
      18: 0x0e0, // палитра 1 цвет 2
      34: 0x0e0, // палитра 2 цвет 2 (зелёный)
      49: 0xe00, // палитра 3 цвет 1 (синий)
      50: 0x0ee, // палитра 3 цвет 2 (жёлтый)
    });
    // Тайл 1: сплошной цвет 1; тайл 2: сплошной цвет 2
    writeTile(vdp, 1, Array(8).fill("11111111"));
    writeTile(vdp, 2, Array(8).fill("22222222"));
    // Тайл 3: асимметричный (цвет 1 только в (0,0))
    writeTile(vdp, 3, ["10000000", "00000000", "00000000", "00000000", "00000000", "00000000", "00000000", "00000000"]);
    // Plane B: tile1 в (2,3), tile2 в (3,3), tile3 в (4,3) с hflip, tile3 в (5,3) vflip
    writeTilemapEntry(vdp, 0xe000, 2, 3, 32, 1);
    writeTilemapEntry(vdp, 0xe000, 3, 3, 32, 2);
    writeTilemapEntry(vdp, 0xe000, 4, 3, 32, 3 | 0x0800);
    writeTilemapEntry(vdp, 0xe000, 5, 3, 32, 3 | 0x1000);
    // Палитра 1/2 через биты 13-14
    writeTilemapEntry(vdp, 0xe000, 6, 3, 32, 1 | (1 << 13));
    writeTilemapEntry(vdp, 0xe000, 7, 3, 32, 2 | (2 << 13));
    writeTilemapEntry(vdp, 0xe000, 8, 3, 32, 1 | (3 << 13));
    writeTilemapEntry(vdp, 0xe000, 9, 3, 32, 2 | (3 << 13));
    let frame = renderVdpFrame(vdp);
    expect(rgbaAt(frame, 16, 24)).toEqual([238, 0, 0, 255]);
    expect(rgbaAt(frame, 24, 24)).toEqual([0, 238, 0, 255]);
    // hflip тайла 3: пиксель (0,0) переезжает в (7,0) тайла 4,3 -> экран (39,24)
    expect(rgbaAt(frame, 39, 24)).toEqual([238, 0, 0, 255]);
    expect(rgbaAt(frame, 32, 24)).toEqual([0, 0, 0, 255]);
    // vflip тайла 3: пиксель (0,0) переезжает в (0,7) тайла 5,3 -> экран (40,31)
    expect(rgbaAt(frame, 40, 31)).toEqual([238, 0, 0, 255]);
    expect(rgbaAt(frame, 40, 24)).toEqual([0, 0, 0, 255]);
    // Палитровые линии
    expect(rgbaAt(frame, 48, 24)).toEqual([238, 0, 0, 255]);
    expect(rgbaAt(frame, 56, 24)).toEqual([0, 238, 0, 255]);
    expect(rgbaAt(frame, 64, 24)).toEqual([0, 0, 238, 255]);
    expect(rgbaAt(frame, 72, 24)).toEqual([238, 238, 0, 255]);

    // Приоритет: Plane A низкий поверх Plane B низкого
    writeTilemapEntry(vdp, 0xc000, 3, 3, 32, 1);
    writeTilemapEntry(vdp, 0xe000, 3, 3, 32, 2);
    frame = renderVdpFrame(vdp);
    expect(rgbaAt(frame, 24, 24)).toEqual([238, 0, 0, 255]);
    // Plane B высокий приоритет (0x8000) бьёт Plane A низкий
    writeTilemapEntry(vdp, 0xe000, 3, 3, 32, 2 | 0x8000);
    frame = renderVdpFrame(vdp);
    expect(rgbaAt(frame, 24, 24)).toEqual([0, 238, 0, 255]);
    // Plane A высокий приоритет бьёт Plane B высокий
    writeTilemapEntry(vdp, 0xc000, 3, 3, 32, 1 | 0x8000);
    frame = renderVdpFrame(vdp);
    expect(rgbaAt(frame, 24, 24)).toEqual([238, 0, 0, 255]);
    // Высокий приоритет прозрачного пикселя A отдаёт место B
    writeTilemapEntry(vdp, 0xc000, 3, 3, 32, 0x8000); // tile0 прозрачный
    frame = renderVdpFrame(vdp);
    expect(rgbaAt(frame, 24, 24)).toEqual([0, 238, 0, 255]);
  });

  it("скролл: HScroll по строкам/режимам и VSRAM (включая 2-cell)", () => {
    const vdp = new GenesisVdp();
    setupH40(vdp);
    enableDisplay(vdp);
    writeCram(vdp, { 0: 0x000, 1: 0x00e, 2: 0x0e0 });
    writeTile(vdp, 1, Array(8).fill("11111111"));
    writeTile(vdp, 2, Array(8).fill("22222222"));

    // Plane B 64x32 (reg16 = 0x01): HSZ=01 -> 64 cols
    writeReg(vdp, VDP_REG.TILEMAP_SIZE, 0x01);
    // Тайл 1 в world col 10, row 0; тайл 2 в world col 20, row 5
    writeTilemapEntry(vdp, 0xe000, 10, 0, 64, 1);
    writeTilemapEntry(vdp, 0xe000, 20, 5, 64, 2);
    // HScroll table 0xF400: plane A word0 (не используется), plane B word1: scroll=8px
    writeWord(vdp, 0xf402, 8);
    let frame = renderVdpFrame(vdp);
    // world col 10 (x 80..87) при scroll 8 отображается на x 88..95
    expect(rgbaAt(frame, 88, 0)).toEqual([238, 0, 0, 255]);
    expect(rgbaAt(frame, 80, 0)).toEqual([0, 0, 0, 255]);

    // VScroll: VSRAM word1 (plane B) = 4 -> world row 5 (y40) на экране y=36
    writeWord(vdp, 0xf402, 0); // hscroll 0
    setVsramWrite(vdp, 2);
    vdp.writeData(4);
    frame = renderVdpFrame(vdp);
    expect(rgbaAt(frame, 160, 36)).toEqual([0, 238, 0, 255]);
    expect(rgbaAt(frame, 160, 40)).toEqual([0, 238, 0, 255]); // всё ещё внутри тайла (y36..43)
    expect(rgbaAt(frame, 160, 44)).toEqual([0, 0, 0, 255]);

    // 2-cell vertical scroll (reg11 bit2): колонка 0 (x 0..15) scroll=4, колонка 1 (x 16..31) scroll=8
    writeReg(vdp, VDP_REG.MODE3, 0x04);
    setVsramWrite(vdp, 0); // word0 (A), word1 (B) колонка 0
    vdp.writeData(0);
    vdp.writeData(4);
    setVsramWrite(vdp, 4); // колонка 1: word2 (A)=0, word3 (B)=8
    vdp.writeData(0);
    vdp.writeData(8);
    // В столбце 1 тайл 2 (world col 20 => x=160 — не в col1!). Используем тайл 2 в col 2 (x16..23), row5
    writeReg(vdp, VDP_REG.TILEMAP_SIZE, 0x01);
    writeTilemapEntry(vdp, 0xe000, 2, 5, 64, 2);
    frame = renderVdpFrame(vdp);
    // колонка 1 (x=16..23): vscroll=8 -> тайл (world y40..47) на экране y=32..39
    expect(rgbaAt(frame, 16, 32)).toEqual([0, 238, 0, 255]);
    expect(rgbaAt(frame, 16, 39)).toEqual([0, 238, 0, 255]);
    expect(rgbaAt(frame, 16, 40)).toEqual([0, 0, 0, 255]);

    // Режимы hscroll: entry 0,1,8,9 различаются; строка 9
    writeReg(vdp, VDP_REG.TILEMAP_SIZE, 0x00); // 32 cols
    // поместим красный тайл в world col 10, tile row 1 (y=8..15, строка 9 при VScroll=4); на экране x=80-scroll
    writeTilemapEntry(vdp, 0xe000, 10, 1, 32, 1);
    const setScroll = (entry: number, px: number) => writeWord(vdp, 0xf400 + entry * 4 + 2, px);
    setScroll(0, 0);
    setScroll(1, 8);
    setScroll(8, 16);
    setScroll(9, 24);
    // mode 3 (mask 0xFF): строка 9 -> entry 9 -> scroll 24 -> x=104
    writeReg(vdp, VDP_REG.MODE3, 0);
    // mode 0 (mask 0x00): entry 0 -> scroll 0 -> x=80
    expect(rgbaAt(renderVdpFrame(vdp), 80, 9)).toEqual([238, 0, 0, 255]);
    // mode 1 (mask 0x07): строка 9 -> entry 1 -> scroll 8 -> x=88
    writeReg(vdp, VDP_REG.MODE3, 0x01);
    expect(rgbaAt(renderVdpFrame(vdp), 88, 9)).toEqual([238, 0, 0, 255]);
    // mode 2 (mask 0xF8): строка 9 -> entry 8 -> scroll 16 -> x=96
    writeReg(vdp, VDP_REG.MODE3, 0x02);
    expect(rgbaAt(renderVdpFrame(vdp), 96, 9)).toEqual([238, 0, 0, 255]);
    // mode 3 (mask 0xFF): entry 9 -> scroll 24 -> x=104
    writeReg(vdp, VDP_REG.MODE3, 0x03);
    expect(rgbaAt(renderVdpFrame(vdp), 104, 9)).toEqual([238, 0, 0, 255]);
  });

  it("размеры плоскостей 64×64 (reg16=0x11) и 128×32 (reg16=0x03), режим V30 (240 строк)", () => {
    const vdp = new GenesisVdp();
    setupH40(vdp);
    enableDisplay(vdp);
    writeCram(vdp, { 0: 0x000, 1: 0x00e, 2: 0x0e0 });
    writeTile(vdp, 1, Array(8).fill("11111111"));
    writeTile(vdp, 2, Array(8).fill("22222222"));

    // 64×64: тайл в world (col 2, row 40) виден на строке 40 при VScroll=280 (320-40)
    writeReg(vdp, VDP_REG.TILEMAP_SIZE, 0x11);
    writeTilemapEntry(vdp, 0xe000, 2, 40, 64, 1);
    setVsramWrite(vdp, 2); // plane B global (word 1)
    vdp.writeData(280);
    let frame = renderVdpFrame(vdp);
    expect(rgbaAt(frame, 16, 40)).toEqual([238, 0, 0, 255]);
    expect(rgbaAt(frame, 16, 39)).toEqual([0, 0, 0, 255]);

    // 128×32: тайл в world (col 100, row 0) при HScroll=240 виден на x=(800+240)&1023=16 строки 0
    writeReg(vdp, VDP_REG.TILEMAP_SIZE, 0x03);
    writeTilemapEntry(vdp, 0xe000, 100, 0, 128, 2);
    setVsramWrite(vdp, 2);
    vdp.writeData(0);
    writeWord(vdp, 0xf402, 240); // plane B HScroll
    frame = renderVdpFrame(vdp);
    expect(rgbaAt(frame, 16, 0)).toEqual([0, 238, 0, 255]);

    // V30 (reg1 bit3): 240 строк активно, backdrop виден до строки 239
    writeReg(vdp, VDP_REG.TILEMAP_SIZE, 0x00);
    writeWord(vdp, 0xf402, 0);
    writeReg(vdp, VDP_REG.MODE2, 0x04 | 0x40 | 0x08);
    frame = renderVdpFrame(vdp);
    expect(frame.height).toBe(240);
    expect(frame.activeHeight).toBe(240);
    expect(rgbaAt(frame, 100, 239)).toEqual([0, 0, 0, 255]);
    vdp.advance(CYCLES_PER_LINE * 240);
    expect(vdp.line).toBe(240);
    expect(vdp.currentStatusWord() & 0x0008).not.toBe(0);
    expect(vdp.vCounter).toBe(240);
  });

  it("окно: split X (слева/справа), полная строка, вертикальная полоса и L-форма", () => {
    const vdp = new GenesisVdp();
    setupH40(vdp);
    enableDisplay(vdp);
    writeCram(vdp, { 0: 0x000, 1: 0x00e, 2: 0x0e0, 3: 0xee0 });
    writeTile(vdp, 1, Array(8).fill("11111111"));
    writeTile(vdp, 2, Array(8).fill("22222222"));
    writeTile(vdp, 3, Array(8).fill("33333333"));
    // Plane A заполнен тайлом 1 на все 28 строк
    for (let row = 0; row < 28; row++) {
      for (let col = 0; col < 32; col++) writeTilemapEntry(vdp, 0xc000, col, row, 32, 1);
    }
    // Window table (H40: 128 байт/строку = 64 тайла): заполняем 40 колонок × 28 строк тайлом 2
    for (let row = 0; row < 28; row++) {
      const rowBytes: number[] = [];
      for (let col = 0; col < 40; col++) rowBytes.push(0x00, 0x02);
      writeVramBlock(vdp, 0xb000 + row * 128, rowBytes);
    }
    // В строке 10 окна: колонка 5 -> тайл 3 (циан)
    writeTilemapEntry(vdp, 0xb000, 5, 10, 64, 3);

    // Window X = 4 (64px) слева; Y выключен (0)
    writeReg(vdp, VDP_REG.WINDOW_X, 4);
    writeReg(vdp, VDP_REG.WINDOW_Y, 0);
    let frame = renderVdpFrame(vdp);
    expect(rgbaAt(frame, 0, 0)).toEqual([0, 238, 0, 255]);
    expect(rgbaAt(frame, 63, 0)).toEqual([0, 238, 0, 255]);
    expect(rgbaAt(frame, 64, 0)).toEqual([238, 0, 0, 255]);

    // Window X = 4 справа (бит 7 = RIGHT): plane A слева, window справа
    writeReg(vdp, VDP_REG.WINDOW_X, 0x80 | 4);
    frame = renderVdpFrame(vdp);
    expect(rgbaAt(frame, 63, 0)).toEqual([238, 0, 0, 255]);
    expect(rgbaAt(frame, 64, 0)).toEqual([0, 238, 0, 255]);
    expect(rgbaAt(frame, 319, 0)).toEqual([0, 238, 0, 255]);

    // hp=0 -> окно выключено по горизонтали
    writeReg(vdp, VDP_REG.WINDOW_X, 0);
    frame = renderVdpFrame(vdp);
    expect(rgbaAt(frame, 0, 0)).toEqual([238, 0, 0, 255]);
    expect(rgbaAt(frame, 200, 0)).toEqual([238, 0, 0, 255]);

    // WINDOW_Y: down=1, split=80 (0x80|10): строки < 80 — только горизонтальный split (0 -> plane A),
    // строки >= 80 — окно на всю ширину строки.
    writeReg(vdp, VDP_REG.WINDOW_X, 0);
    writeReg(vdp, VDP_REG.WINDOW_Y, 0x80 | 10);
    frame = renderVdpFrame(vdp);
    // строка 79 (<80): plane A
    expect(rgbaAt(frame, 240, 79)).toEqual([238, 0, 0, 255]);
    // строка 80 (>=80): окно на всю строку; x=240 = col 30 -> тайл 2; x=40 = col5 -> тайл 3
    expect(rgbaAt(frame, 240, 80)).toEqual([0, 238, 0, 255]);
    expect(rgbaAt(frame, 40, 80)).toEqual([0, 238, 238, 255]);

    // WINDOW_Y down=0, split=16: строки <16 окно на всю ширину, >=16 горизонтальный split (X=4 слева)
    writeReg(vdp, VDP_REG.WINDOW_X, 4);
    writeReg(vdp, VDP_REG.WINDOW_Y, 0 | 2); // split=16
    frame = renderVdpFrame(vdp);
    expect(rgbaAt(frame, 240, 0)).toEqual([0, 238, 0, 255]);
    expect(rgbaAt(frame, 240, 20)).toEqual([238, 0, 0, 255]);
    expect(rgbaAt(frame, 0, 20)).toEqual([0, 238, 0, 255]);
  });

  it("спрайты: размеры, column-major, flip, палитра, порядок цепочки, маска, overflow/collision", () => {
    const vdp = new GenesisVdp();
    setupH40(vdp);
    enableDisplay(vdp);
    writeCram(vdp, {
      0: 0x000,
      1: 0x00e,
      2: 0x0e0,
      3: 0xee0, // cyan (g+b)
      4: 0xe00,
      17: 0xee0, // палитра 1 цвет 1 (cyan)
    });
    writeTile(vdp, 1, Array(8).fill("11111111"));
    writeTile(vdp, 2, Array(8).fill("22222222"));
    writeTile(vdp, 3, Array(8).fill("33333333"));
    writeTile(vdp, 4, Array(8).fill("44444444"));
    // Асимметричный тайл 5: цвет 1 в (0,0)
    writeTile(vdp, 5, ["10000000", "00000000", "00000000", "00000000", "00000000", "00000000", "00000000", "00000000"]);

    const writeSatEntry = (
      index: number,
      entry: { y: number; size?: number; link?: number; attr?: number; x: number },
    ): void => {
      const base = 0xf000 + index * 8;
      writeWord(vdp, base + 0, (entry.y + 128) & 0x1ff);
      writeWord(vdp, base + 2, (((entry.size ?? 0) & 0x0f) << 8) | ((entry.link ?? 0) & 0x7f));
      writeWord(vdp, base + 4, entry.attr ?? 0);
      writeWord(vdp, base + 6, (entry.x + 128) & 0x1ff);
    };

    // Одиночный спрайт 1x1 в (20,10) тайл 1 цвет 1
    writeSatEntry(0, { y: 10, x: 20, attr: 1 });
    let frame = renderVdpFrame(vdp);
    expect(rgbaAt(frame, 20, 10)).toEqual([238, 0, 0, 255]);
    expect(rgbaAt(frame, 27, 17)).toEqual([238, 0, 0, 255]);
    expect(rgbaAt(frame, 28, 10)).toEqual([0, 0, 0, 255]);

    // Спрайт 2x2 (size=0x05: widthTiles-1=1, heightTiles-1=1), baseTile=6:
    // column-major: col0 row0=6, col0 row1=7, col1 row0=8, col1 row1=9
    writeTile(vdp, 6, Array(8).fill("11111111"));
    writeTile(vdp, 7, Array(8).fill("22222222"));
    writeTile(vdp, 8, Array(8).fill("33333333"));
    writeTile(vdp, 9, Array(8).fill("44444444"));
    writeSatEntry(0, { y: 40, x: 40, size: 0x05, attr: 6 });
    frame = renderVdpFrame(vdp);
    expect(rgbaAt(frame, 40, 40)).toEqual([238, 0, 0, 255]);
    expect(rgbaAt(frame, 40, 47)).toEqual([238, 0, 0, 255]);
    expect(rgbaAt(frame, 40, 48)).toEqual([0, 238, 0, 255]);
    expect(rgbaAt(frame, 48, 40)).toEqual([0, 238, 238, 255]);
    expect(rgbaAt(frame, 48, 48)).toEqual([0, 0, 238, 255]);
    // hflip: тайлы колонок меняются местами (col0 -> правая половина)
    writeSatEntry(0, { y: 40, x: 40, size: 0x05, attr: 6 | 0x0800 });
    frame = renderVdpFrame(vdp);
    expect(rgbaAt(frame, 40, 40)).toEqual([0, 238, 238, 255]);
    expect(rgbaAt(frame, 48, 40)).toEqual([238, 0, 0, 255]);
    // vflip: верх/низ меняются
    writeSatEntry(0, { y: 40, x: 40, size: 0x05, attr: 6 | 0x1000 });
    frame = renderVdpFrame(vdp);
    expect(rgbaAt(frame, 40, 40)).toEqual([0, 238, 0, 255]);
    expect(rgbaAt(frame, 40, 48)).toEqual([238, 0, 0, 255]);

    // Палитра 1 (бит 13) и размер 1x1 + hflip асимметричного тайла:
    writeSatEntry(0, { y: 10, x: 20, attr: 5 | 0x0800 | (1 << 13) });
    frame = renderVdpFrame(vdp);
    expect(rgbaAt(frame, 27, 10)).toEqual([0, 238, 238, 255]);
    expect(rgbaAt(frame, 20, 10)).toEqual([0, 0, 0, 255]);

    // Порядок цепочки: sprite0 (красный) перекрывает sprite1 (зелёный)
    writeTile(vdp, 10, Array(8).fill("11111111"));
    writeTile(vdp, 11, Array(8).fill("22222222"));
    writeSatEntry(0, { y: 80, x: 80, attr: 10, link: 1 });
    writeSatEntry(1, { y: 80, x: 84, attr: 11, link: 0 });
    frame = renderVdpFrame(vdp);
    expect(rgbaAt(frame, 84, 80)).toEqual([238, 0, 0, 255]);
    expect(rgbaAt(frame, 90, 80)).toEqual([0, 238, 0, 255]);
    expect(frame.spriteCollision).toBe(true);

    // Маска X=0: sprite1 с X=0 (raw=0 -> x=-128) маскирует sprite2
    writeSatEntry(0, { y: 100, x: 60, attr: 10, link: 1 });
    writeSatEntry(1, { y: 100, x: -128, attr: 10, link: 2 });
    writeSatEntry(2, { y: 100, x: 120, attr: 11, link: 0 });
    frame = renderVdpFrame(vdp);
    expect(rgbaAt(frame, 60, 100)).toEqual([238, 0, 0, 255]);
    expect(rgbaAt(frame, 120, 100)).toEqual([0, 0, 0, 255]);

    // Overflow: 21 спрайт на одной строке в H40 -> spriteOverflow и статус bit6
    for (let i = 0; i < 21; i++) {
      // Все спрайты 1x1 на строке 150, цепочка 0->1->...->20; X=-100 (за левым краем, без коллизий)
      writeSatEntry(i, { y: 150, x: -100, attr: 10, link: i === 20 ? 0 : i + 1 });
    }
    frame = renderVdpFrame(vdp);
    expect(frame.spriteOverflow).toBe(true);
    expect(frame.spriteCollision).toBe(false);
    // Статус-флаги выставляются и при построчном сканировании VDP (advanceLine)
    vdp.advance(CYCLES_PER_LINE * 151);
    let status = vdp.readStatus();
    expect(status & 0x0040).not.toBe(0);
    expect(status & 0x0020).toBe(0);
    // После чтения флаги очищены
    expect(vdp.currentStatusWord() & 0x0040).toBe(0);

    // Collision flags через advanceLine и статус bit5
    writeSatEntry(0, { y: 60, x: 100, attr: 10, link: 1 });
    writeSatEntry(1, { y: 60, x: 104, attr: 11, link: 0 });
    // Переходим к строке 60 следующего кадра (из строки 151)
    const linesToCollision = vdp.linesPerFrame - vdp.line + 60;
    vdp.advance(CYCLES_PER_LINE * linesToCollision);
    status = vdp.readStatus();
    expect(status & 0x0020).not.toBe(0);

    // Пиксельный лимит 320/строку: 14 спрайтов 3×1 (24px; 14×24=336>320) в H40 дают overflow
    writeTile(vdp, 20, Array(8).fill("11111111"));
    for (let i = 0; i < 14; i++) {
      writeSatEntry(i, { y: 180, x: -100, size: 0x08, attr: 20, link: i === 13 ? 0 : i + 1 });
    }
    const pixelLimitFrame = renderVdpFrame(vdp);
    expect(pixelLimitFrame.spriteOverflow).toBe(true);
    expect(pixelLimitFrame.spriteCollision).toBe(false);

    // Приоритет спрайтов относительно плоскостей
    writeTile(vdp, 12, Array(8).fill("11111111"));
    writeTilemapEntry(vdp, 0xc000, 2, 20, 32, 12 | 0x8000); // Plane A high priority в (16..23,160..167)
    writeSatEntry(0, { y: 160, x: 16, attr: 11, link: 0 }); // sprite low priority
    frame = renderVdpFrame(vdp);
    expect(rgbaAt(frame, 16, 160)).toEqual([238, 0, 0, 255]); // plane A (tile 12 red)
    // Sprite high priority бьёт plane A high
    writeSatEntry(0, { y: 160, x: 16, attr: 11 | 0x8000, link: 0 });
    frame = renderVdpFrame(vdp);
    expect(rgbaAt(frame, 16, 160)).toEqual([0, 238, 0, 255]); // sprite green
    // Sprite low priority поверх plane A low
    writeTilemapEntry(vdp, 0xc000, 2, 20, 32, 12); // low priority
    writeSatEntry(0, { y: 160, x: 16, attr: 11, link: 0 });
    frame = renderVdpFrame(vdp);
    expect(rgbaAt(frame, 16, 160)).toEqual([0, 238, 0, 255]);
  });

  it("shadow/highlight: затемнение фона и спец-цвета спрайтов", () => {
    const vdp = new GenesisVdp();
    setupH40(vdp);
    enableDisplay(vdp);
    writeReg(vdp, VDP_REG.MODE4, 0x89); // H40 + S/H
    writeCram(vdp, {
      0: 0x000,
      1: 0x00e, // красный 7
      2: 0x0e0, // зелёный 7
      0x31: 0x0ee, // палитра 3 цвет 1 (для 14/15 не используется как цвет)
    });
    writeTile(vdp, 1, Array(8).fill("11111111"));
    writeTile(vdp, 2, Array(8).fill("22222222"));
    // Plane B: low-priority красный тайл в (0,0) (x0..7,y0..7)
    writeTilemapEntry(vdp, 0xe000, 0, 0, 32, 1);
    // Plane B: high-priority зелёный тайл в (1,0) (x8..15,y0..7)
    writeTilemapEntry(vdp, 0xe000, 1, 0, 32, 2 | 0x8000);
    let frame = renderVdpFrame(vdp);
    // низкий приоритет -> затемнение (shadow красного = [128,0,0])
    expect(rgbaAt(frame, 0, 0)).toEqual([119, 0, 0, 255]);
    // высокий приоритет -> нормальный
    expect(rgbaAt(frame, 8, 0)).toEqual([0, 238, 0, 255]);

    // Спрайт обычного цвета низкого приоритета на затемнённом фоне -> тоже затемнён
    writeTile(vdp, 3, Array(8).fill("22222222"));
    const writeSat = (entry: { y: number; x: number; attr: number }) => {
      writeWord(vdp, 0xf000 + 0, (entry.y + 128) & 0x1ff);
      writeWord(vdp, 0xf002, 0);
      writeWord(vdp, 0xf004, entry.attr);
      writeWord(vdp, 0xf006, (entry.x + 128) & 0x1ff);
    };
    const writeSatEntryClear = (target: GenesisVdp) => {
      writeWord(target, 0xf000, 0);
      writeWord(target, 0xf002, 0);
      writeWord(target, 0xf004, 0);
      writeWord(target, 0xf006, 0);
    };
    writeSat({ y: 0, x: 0, attr: 3 }); // зелёный low приоритет поверх красного low фона
    frame = renderVdpFrame(vdp);
    expect(rgbaAt(frame, 0, 0)).toEqual([0, 119, 0, 255]);
    // Спрайт высокого приоритета -> нормальный
    writeSat({ y: 0, x: 0, attr: 3 | 0x8000 });
    frame = renderVdpFrame(vdp);
    expect(rgbaAt(frame, 0, 0)).toEqual([0, 238, 0, 255]);
    // Цвет 14 обычной палитры (индекс 14) не затемняется
    writeTile(vdp, 4, Array(8).fill("eeeeeeee"));
    writeCram(vdp, { 14: 0x0ee0 }); // cyan
    writeSat({ y: 0, x: 0, attr: 4 });
    frame = renderVdpFrame(vdp);
    expect(rgbaAt(frame, 0, 0)).toEqual([0, 238, 238, 255]);

    // Спец-цвет палитры 3 цвет 14 (highlight, код цвета 14):
    // на затемнённом фоне (rawPriority=false) -> нормальный цвет фона
    writeTile(vdp, 5, Array(8).fill("eeeeeeee"));
    writeSat({ y: 0, x: 0, attr: 5 | (3 << 13) | 0x8000 }); // палитра 3, цвет 14, высокий приоритет
    frame = renderVdpFrame(vdp);
    expect(rgbaAt(frame, 0, 0)).toEqual([238, 0, 0, 255]); // фон красный normal
    // На нормальном (high priority) фоне -> highlight
    writeTilemapEntry(vdp, 0xe000, 0, 0, 32, 1 | 0x8000);
    frame = renderVdpFrame(vdp);
    expect(rgbaAt(frame, 0, 0)).toEqual([238, 119, 119, 255]); // highlight красного
    // Спец-цвет палитры 3 цвет 15 -> shadow фона даже при высоком приоритете
    writeTile(vdp, 6, Array(8).fill("ffffffff"));
    writeSat({ y: 0, x: 0, attr: 6 | (3 << 13) | 0x8000 });
    frame = renderVdpFrame(vdp);
    expect(rgbaAt(frame, 0, 0)).toEqual([119, 0, 0, 255]);

    // Прозрачный пиксель Plane A с высоким приоритетом учитывается в S/H (документированное
    // поведение: приоритет берётся из атрибута тайла, даже если color 0 / пиксель прозрачен),
    // поэтому низкоприоритетный фон B остаётся нормальным, а не затемняется.
    writeSatEntryClear(vdp);
    writeTilemapEntry(vdp, 0xc000, 0, 0, 32, 0x8000); // tile0 (прозрачный), priority=1
    writeTilemapEntry(vdp, 0xe000, 0, 0, 32, 1); // low priority красный фон
    frame = renderVdpFrame(vdp);
    expect(rgbaAt(frame, 0, 0)).toEqual([238, 0, 0, 255]);
  });

  it("H32: 256×224 и окно со stride 64 байта", () => {
    const vdp = new GenesisVdp();
    writeReg(vdp, VDP_REG.MODE1, 0x04); // full palette
    writeReg(vdp, VDP_REG.MODE2, 0x04); // mode5
    writeReg(vdp, VDP_REG.MODE4, 0x00); // H32
    writeReg(vdp, VDP_REG.WINDOW, 0x28); // window base 0xA000 (H32 маска 0xF800)
    writeReg(vdp, VDP_REG.AUTO_INCREMENT, 2);
    writeCram(vdp, { 0: 0x000, 1: 0x00e });
    writeTile(vdp, 1, Array(8).fill("11111111"));
    // H32: window row5 col3 -> address 0xA000 + 5*64 + 3*2 = 0xA146
    writeTilemapEntry(vdp, 0xa000, 3, 5, 32, 1);
    writeReg(vdp, VDP_REG.WINDOW_X, 4); // окно слева 64px
    writeReg(vdp, VDP_REG.WINDOW_Y, 0);
    enableDisplay(vdp);
    const frame = renderVdpFrame(vdp);
    expect(frame.width).toBe(256);
    expect(frame.h40).toBe(false);
    expect(rgbaAt(frame, 24, 40)).toEqual([238, 0, 0, 255]);
    expect(rgbaAt(frame, 32, 40)).toEqual([0, 0, 0, 255]);
    expect(rgbaAt(frame, 200, 100)).toEqual([0, 0, 0, 255]);
  });

  it("left-column blanking, детерминизм и golden-хеш сцены", () => {
    const buildScene = (): GenesisVdp => {
      const vdp = new GenesisVdp();
      setupH40(vdp);
      enableDisplay(vdp);
      writeCram(vdp, {
        0: 0x002,
        1: 0x00e,
        2: 0x0e0,
        3: 0x00e,
        4: 0x0e0,
        5: 0xe00,
        0x30: 0x444,
      });
      writeTile(vdp, 1, [
        "11111111",
        "12222221",
        "12333321",
        "12322321",
        "12333321",
        "12222221",
        "11111111",
        "00000000",
      ]);
      writeTile(vdp, 2, Array(8).fill("22222222"));
      writeTile(vdp, 3, Array(8).fill("44444444"));
      for (let col = 0; col < 32; col++) {
        for (let row = 0; row < 28; row++) {
          if ((col + row) % 3 === 0) writeTilemapEntry(vdp, 0xe000, col, row, 32, 1 | ((col & 3) << 13));
          else writeTilemapEntry(vdp, 0xe000, col, row, 32, 2);
        }
      }
      writeTile(vdp, 4, Array(8).fill("33333333"));
      for (let col = 0; col < 40; col++) writeTilemapEntry(vdp, 0xb000, col, 2, 64, 4);
      writeReg(vdp, VDP_REG.WINDOW_X, 0x80 | 6); // справа 96px
      writeReg(vdp, VDP_REG.WINDOW_Y, 2); // выше 16px
      writeWord(vdp, 0xf402, 3);
      setVsramWrite(vdp, 2);
      vdp.writeData(5);
      // спрайты
      writeTile(vdp, 5, Array(8).fill("55555555"));
      writeWord(vdp, 0xf000, 128 + 30);
      writeWord(vdp, 0xf002, 0x0408); // 2x2 size=0x04, link=8? link byte 8? bad -> link must 0
      writeWord(vdp, 0xf002, 0x0400);
      writeWord(vdp, 0xf004, 5 | 0x8000);
      writeWord(vdp, 0xf006, 128 + 150);
      return vdp;
    };
    const scene = buildScene();
    const f1 = renderVdpFrame(scene);
    const f2 = renderVdpFrame(scene);
    expect(f1.rgba).toEqual(f2.rgba);
    expect(sha256Hex(f1.rgba)).toBe(sha256Hex(f2.rgba));
    // Левая колонка blanking (8px)
    writeReg(scene, VDP_REG.MODE1, 0x20);
    const blanked = renderVdpFrame(scene);
    // blanking показывает backdrop (CRAM[0] = палитра bus-слово 0x002 -> packed 1 -> тёмно-красный 36,0,0)
    expect(rgbaAt(blanked, 0, 0)).toEqual([34, 0, 0, 255]);
    expect(rgbaAt(blanked, 7, 100)).toEqual([34, 0, 0, 255]);
    // Сцена не пустая: есть разнообразные цвета
    const colors = new Set<string>();
    for (let i = 0; i < f1.rgba.length; i += 4) {
      colors.add(`${f1.rgba[i]},${f1.rgba[i + 1]},${f1.rgba[i + 2]}`);
    }
    expect(colors.size).toBeGreaterThan(3);
  });
});

describe("Этап 9.3: интеграция VDP с эмулятором", () => {
  it("GenesisMemory маршрутизирует порты VDP и DMA, пишет/читает I/O-лог", () => {
    const rom = new Uint8Array(0x400);
    const memory = new GenesisMemory(rom, { vdpRegion: "ntsc", vdpCyclesPerFrame: CYCLES_PER_FRAME });
    // Запись регистра через шину (word на 0xC00004)
    memory.write16(0xc00004, 0x8104);
    expect(memory.vdp.regs[VDP_REG.MODE2]).toBe(0x04);
    // Запись команды и данных longword'ом
    memory.write32(0xc00004, 0x40000000); // VRAM write addr 0
    memory.write16(0xc00000, 0x1234);
    expect(memory.vdp.readVramWord(0)).toBe(0x1234);
    // Чтение data-порта
    memory.write32(0xc00004, 0x00000000); // VRAM read addr 0
    expect(memory.read16(0xc00000)).toBe(0x1234);
    // Статус читается и логируется
    const status = memory.read16(0xc00004);
    expect(status & 0x0200).not.toBe(0);
    expect(memory.ioWrites.has(`${0xc00004}:2`)).toBe(true);
    expect(memory.ioReads.has(`${0xc00004}:2`)).toBe(true);
    // VDP не является исполняемой памятью
    expect(memory.isMapped(0xc00000)).toBe(false);
    // DMA через память: ROM->VRAM
    rom.set([0xab, 0xcd], 0x100);
    memory.write16(0xc00004, 0x8f02); // autoinc=2
    memory.write16(0xc00004, 0x9302); // length low=2
    memory.write16(0xc00004, 0x9400);
    memory.write16(0xc00004, 0x9580); // source low=0x80 (0x100>>1)
    memory.write16(0xc00004, 0x9600);
    memory.write16(0xc00004, 0x9700);
    memory.write16(0xc00004, 0x8114); // DMA enable + mode5
    // dest 0x1000: high word = 0x4000|0x1000 = 0x5000, low word = 0x0080 (DMA bit)
    memory.write32(0xc00004, 0x50000080);
    expect(memory.vdp.readVramWord(0x1000)).toBe(0xabcd);
  });

  it("68k ROM: VBlank прерывание доставляется, кадр VDP рендерится и детерминирован", () => {
    // Синтетический ROM: настраивает VDP (H40, backdrop красный), включает display+VInt,
    // крутится в бесконечном цикле; обработчик VBlank (вектор 30 = 0x78) инкрементит RAM-счётчик и читает статус.
    const rom = new Uint8Array(0x1000);
    const write32 = (address: number, value: number) => {
      rom[address] = (value >>> 24) & 0xff;
      rom[address + 1] = (value >>> 16) & 0xff;
      rom[address + 2] = (value >>> 8) & 0xff;
      rom[address + 3] = value & 0xff;
    };
    const write16 = (address: number, value: number) => {
      rom[address] = (value >>> 8) & 0xff;
      rom[address + 1] = value & 0xff;
    };
    write32(0, 0x00fffffc); // SSP
    write32(4, 0x00000200); // PC
    write32(0x78, 0x00000400); // VBlank (уровень 6 -> вектор 30)
    write16(0x18e, 0); // checksum не проверяется эмулятором

    // Код с 0x200: снимаем маску прерываний (move.w #$2000,sr), затем move.w #imm,(abs.l) = 33FC imm 00C00004
    const code: number[] = [0x46, 0xfc, 0x20, 0x00];
    const emitMoveWordImmAbs = (imm: number, abs: number) => {
      code.push(0x33, 0xfc, (imm >> 8) & 0xff, imm & 0xff, (abs >> 24) & 0xff, (abs >> 16) & 0xff, (abs >> 8) & 0xff, abs & 0xff);
    };
    // Регистры VDP
    emitMoveWordImmAbs(0x8004, 0xc00004); // full 9-bit palette
    emitMoveWordImmAbs(0x8104, 0xc00004); // Mode 5
    emitMoveWordImmAbs(0x8c81, 0xc00004); // H40
    emitMoveWordImmAbs(0x8700, 0xc00004); // backdrop = цвет 0
    emitMoveWordImmAbs(0x8407, 0xc00004); // plane B = 0xE000
    emitMoveWordImmAbs(0x8f02, 0xc00004); // autoinc 2
    // CRAM write addr 0: longword 0xC0000000
    code.push(0x23, 0xfc, 0xc0, 0x00, 0x00, 0x00, 0x00, 0xc0, 0x00, 0x04); // move.l #imm,($C00004).l
    emitMoveWordImmAbs(0x000e, 0xc00000); // red 7 в CRAM[0]
    emitMoveWordImmAbs(0x8164, 0xc00004); // display on + VInt enable + mode5
    // bra.s *: 60 FE
    code.push(0x60, 0xfe);
    for (let i = 0; i < code.length; i++) rom[0x200 + i] = code[i];

    // Обработчик 0x400: addq.w #1,$00FF0000.l ; move.w $00C00004.l,d0 ; rte
    const handler: number[] = [
      0x52, 0x79, 0x00, 0xff, 0x00, 0x00, // addq.w #1,(0x00FF0000).l
      0x30, 0x39, 0x00, 0xc0, 0x00, 0x04, // move.w (0x00C00004).l,d0
      0x4e, 0x73, // rte
    ];
    for (let i = 0; i < handler.length; i++) rom[0x400 + i] = handler[i];

    const runOptions = {
      exceptionMode: "vector" as const,
      sentinelReturn: false,
      maxSteps: 300000,
      maxFrames: 2,
      traceLimit: 0,
      vdpRegion: "ntsc" as const,
      captureVdpFrames: [0],
      snapshots: [{ atFrame: 1 }],
    };
    const result = runM68kEmulator(rom, runOptions);
    expect(result.stopReason).toBe("frame-limit");
    expect(result.frames).toBe(2);
    expect(result.vdp.interrupts.vblankCount).toBeGreaterThanOrEqual(1);
    expect(result.exceptions.some((exc) => exc.kind === "interrupt level 6" && exc.vector === 30)).toBe(true);
    expect(result.warnings.some((warning) => warning.includes("approximate"))).toBe(true);
    // Обработчик успел инкрементировать RAM-счётчик (word по 0x00FF0000)
    const snapshot = result.snapshots.find((entry) => entry.frame >= 1);
    expect(snapshot).toBeDefined();
    const ram = Buffer.from(snapshot!.ramBase64, "base64");
    expect(ram.readUInt16BE(0)).toBeGreaterThanOrEqual(1);
    // Кадр 0 снят и целиком красный backdrop (320x224),
    expect(result.vdpFrames).toHaveLength(1);
    const frame = result.vdpFrames[0];
    expect(frame.frame).toBe(0);
    expect(frame.width).toBe(320);
    expect(frame.height).toBe(224);
    expect(frame.displayEnabled).toBe(true);
    const rgba = Buffer.from(frame.rgbaBase64, "base64");
    expect(rgba.length).toBe(320 * 224 * 4);
    expect([rgba[0], rgba[1], rgba[2], rgba[3]]).toEqual([238, 0, 0, 255]);
    expect([rgba[rgba.length - 4], rgba[rgba.length - 3], rgba[rgba.length - 2], rgba[rgba.length - 1]]).toEqual([238, 0, 0, 255]);

    // Детерминизм повторного прогона
    const again = runM68kEmulator(rom, runOptions);
    expect(again.vdp).toEqual(result.vdp);
    expect(again.vdpFrames).toEqual(result.vdpFrames);
    expect(again.exceptions).toEqual(result.exceptions);

    // Параметры валидируются
    expect(() => runM68kEmulator(rom, { vdpRegion: "pal" as never, maxSteps: 1 })).not.toThrow();
    expect(() => runM68kEmulator(rom, { vdpRegion: "bad" as never })).toThrow(/vdpRegion/);
    expect(() => runM68kEmulator(rom, { captureVdpFrames: [-1] })).toThrow(/captureVdpFrames/);
  });

  it("HInt (уровень 4) доставляется в vector-режиме и подтверждается через VDP", () => {
    // Проверяем связку шины памяти и VDP на уровне исключений без сложного ROM:
    // short ROM: включает HInt (reg0=0x10, reg10=0) и VInt выключен, крутится; вектор 28 (0x70) = rte.
    const rom = new Uint8Array(0x400);
    rom[0] = 0x00; // SSP = 0x00fffffc
    rom[1] = 0xff;
    rom[2] = 0xff;
    rom[3] = 0xfc;
    rom[4] = 0x00;
    rom[5] = 0x00;
    rom[6] = 0x02;
    rom[7] = 0x00;
    rom[0x70] = 0x00;
    rom[0x71] = 0x00;
    rom[0x72] = 0x04;
    rom[0x73] = 0x00;
    rom[0x400] = 0x4e; // rte
    rom[0x401] = 0x73;
    // Вектор 30 тоже rte (не используется)
    rom[0x78] = 0x00;
    rom[0x79] = 0x00;
    rom[0x7a] = 0x04;
    rom[0x7b] = 0x00;
    const code = [
      0x46, 0xfc, 0x20, 0x00, // move.w #$2000,sr (снять маску прерываний)
      0x33, 0xfc, 0x80, 0x10, 0x00, 0xc0, 0x00, 0x04, // move.w #0x8010,($C00004) reg0=0x10 (HInt enable)
      0x33, 0xfc, 0x81, 0x04, 0x00, 0xc0, 0x00, 0x04, // reg1=0x04 mode5
      0x33, 0xfc, 0x8a, 0x00, 0x00, 0xc0, 0x00, 0x04, // reg10=0 (каждая строка)
      0x60, 0xfe,
    ];
    for (let i = 0; i < code.length; i++) rom[0x200 + i] = code[i];
    const result = runM68kEmulator(rom, {
      exceptionMode: "vector",
      sentinelReturn: false,
      maxSteps: 3000,
      maxFrames: 1,
      traceLimit: 0,
      vdpRegion: "ntsc",
    });
    expect(result.stopReason === "frame-limit" || result.stopReason === "step-limit").toBe(true);
    expect(result.vdp.interrupts.hblankCount).toBeGreaterThan(10);
    expect(result.exceptions.some((exc) => exc.kind === "interrupt level 4" && exc.vector === 28)).toBe(true);
  });

  it("STOP #$2300 просыпается по VBlank-прерыванию VDP и доходит до frame-limit", () => {
    const rom = new Uint8Array(0x1000);
    const write32 = (address: number, value: number) => {
      rom[address] = (value >>> 24) & 0xff;
      rom[address + 1] = (value >>> 16) & 0xff;
      rom[address + 2] = (value >>> 8) & 0xff;
      rom[address + 3] = value & 0xff;
    };
    const write16 = (address: number, value: number) => {
      rom[address] = (value >>> 8) & 0xff;
      rom[address + 1] = value & 0xff;
    };
    write32(0, 0x00fffffc);
    write32(4, 0x00000200);
    write32(0x78, 0x00000400); // VBlank -> вектор 30
    const words = [
      0x46fc, 0x2000, // move.w #$2000,sr
      0x33fc, 0x8104, 0x00c0, 0x0004, // reg1 mode5
      0x33fc, 0x8c81, 0x00c0, 0x0004, // reg12 H40
      0x33fc, 0x8164, 0x00c0, 0x0004, // display on + VInt enable + mode5
      0x4e72, 0x2300, // stop #$2300 (маска 3: VBlank level 6 принимается)
      0x60fa, // bra.s к stop (-6 байт)
    ];
    for (let i = 0; i < words.length; i++) write16(0x200 + i * 2, words[i]);
    // Обработчик: addq.w #1,$00FF0000.l; move.w $00C00004.l,d0; rte
    const handler = [
      0x52, 0x79, 0x00, 0xff, 0x00, 0x00,
      0x30, 0x39, 0x00, 0xc0, 0x00, 0x04,
      0x4e, 0x73,
    ];
    for (let i = 0; i < handler.length; i++) rom[0x400 + i] = handler[i];
    const result = runM68kEmulator(rom, {
      exceptionMode: "vector",
      sentinelReturn: false,
      maxSteps: 500000,
      maxFrames: 2,
      traceLimit: 0,
      vdpRegion: "ntsc",
      snapshots: [{ atFrame: 1 }],
    });
    expect(result.stopReason).toBe("frame-limit");
    expect(result.frames).toBe(2);
    expect(result.vdp.interrupts.vblankCount).toBeGreaterThanOrEqual(1);
    expect(result.exceptions.some((exc) => exc.kind === "interrupt level 6" && exc.vector === 30)).toBe(true);
    const snapshot = result.snapshots.find((entry) => entry.frame >= 1);
    expect(snapshot).toBeDefined();
    const ram = Buffer.from(snapshot!.ramBase64, "base64");
    expect(ram.readUInt16BE(0)).toBeGreaterThanOrEqual(1);
  });

  it("captureVdpFrames снимает несколько кадров (включая неотсортированный список)", () => {
    const result = runM68kEmulator(buildLoopRom(), {
      exceptionMode: "vector",
      sentinelReturn: false,
      maxSteps: 500000,
      maxFrames: 3,
      traceLimit: 0,
      vdpRegion: "ntsc",
      captureVdpFrames: [2, 0],
    });
    expect(result.stopReason).toBe("frame-limit");
    expect(result.vdpFrames.map((frame) => frame.frame)).toEqual([0, 2]);
    for (const frame of result.vdpFrames) {
      expect(frame.width).toBe(320);
      expect(frame.height).toBe(224);
      const rgba = Buffer.from(frame.rgbaBase64, "base64");
      expect([rgba[0], rgba[1], rgba[2], rgba[3]]).toEqual([238, 0, 0, 255]);
    }
  });

  it("EmulatorStateTool: vdpRegion/captureVdpFrames/includeVdpMemory и форматирование VDP", async () => {
    const ws = makeTmpWorkspace();
    const prev = process.env.WORKSPACE_PATH;
    process.env.WORKSPACE_PATH = ws.root;
    try {
      const romPath = path.join(ws.root, "roms", "vdp-loop.gen");
      fs.writeFileSync(romPath, buildLoopRom());
      const tool = new EmulatorStateTool();
      const result = await tool.execute({
        romPath,
        exceptionMode: "vector",
        maxSteps: 100000,
        maxFrames: 2,
        captureVdpFrames: [0],
        includeVdpMemory: true,
        vdpRegion: "ntsc",
      });
      expect(result.success).toBe(true);
      const data = result.data as {
        vdp: {
          region: string;
          linesPerFrame: number;
          activeWidth: number;
          activeHeight: number;
          h40: boolean;
          status: string;
          registers: string[];
          dma: { transfers: number };
          interrupts: { vblankCount: number };
          flags: { displayEnabled: boolean };
        };
        vdpFrames: Array<{
          frame: number;
          width: number;
          height: number;
          rgbaBase64: string;
          displayEnabled: boolean;
        }>;
        vdpMemory: { vramBase64: string; cramBase64: string; vsramBase64: string };
      };
      expect(data.vdp.region).toBe("ntsc");
      expect(data.vdp.linesPerFrame).toBe(262);
      expect(data.vdp.activeWidth).toBe(320);
      expect(data.vdp.activeHeight).toBe(224);
      expect(data.vdp.h40).toBe(true);
      expect(data.vdp.flags.displayEnabled).toBe(true);
      expect(data.vdp.registers).toHaveLength(24);
      expect(data.vdp.interrupts.vblankCount).toBeGreaterThanOrEqual(1);
      expect(data.vdpFrames).toHaveLength(1);
      expect(data.vdpFrames[0]).toMatchObject({ frame: 0, width: 320, height: 224, displayEnabled: true });
      const rgba = Buffer.from(data.vdpFrames[0].rgbaBase64, "base64");
      expect(rgba.length).toBe(320 * 224 * 4);
      expect([rgba[0], rgba[1], rgba[2], rgba[3]]).toEqual([238, 0, 0, 255]);
      expect(Buffer.from(data.vdpMemory.vramBase64, "base64").length).toBe(65536);
      expect(Buffer.from(data.vdpMemory.cramBase64, "base64").length).toBe(128);
      expect(Buffer.from(data.vdpMemory.vsramBase64, "base64").length).toBe(80);

      // Ошибки валидации параметров
      const badRegion = await tool.execute({ romPath, vdpRegion: "secam" });
      expect(badRegion.success).toBe(false);
      expect(badRegion.error).toMatch(/vdpRegion/);
      const tooMany = await tool.execute({ romPath, captureVdpFrames: [0, 1, 2, 3, 4, 5, 6, 7, 8] });
      expect(tooMany.success).toBe(false);
      expect(tooMany.error).toMatch(/at most 8/);
      const badMemory = await tool.execute({ romPath, includeVdpMemory: "yes" });
      expect(badMemory.success).toBe(false);
      expect(badMemory.error).toMatch(/includeVdpMemory/);
    } finally {
      prev === undefined ? delete process.env.WORKSPACE_PATH : (process.env.WORKSPACE_PATH = prev);
      ws.cleanup();
    }
  });

  it("CLI render-vdp пишет PNG кадр в extracted и печатает сводку VDP", () => {
    const ws = makeTmpWorkspace();
    const distEntry = path.join(process.cwd(), "dist", "index.js");
    const romPath = path.join(ws.root, "roms", "vdp-loop.gen");
    fs.writeFileSync(romPath, buildLoopRom());
    const run = spawnSync(
      process.execPath,
      [distEntry, "render-vdp", romPath, "2", "extracted/testgame/vdp/frame.png", "--region", "ntsc"],
      {
        cwd: process.cwd(),
        env: { ...process.env, WORKSPACE_PATH: ws.root },
        encoding: "utf-8",
      },
    );
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("VDP: NTSC 320x224");
    expect(run.stdout).toContain("display on");
    expect(run.stdout).toContain("Frame 1: 320x224");
    expect(run.stdout).toContain("VDP frame saved:");
    const outPath = path.join(ws.root, "extracted", "testgame", "vdp", "frame.png");
    expect(fs.existsSync(outPath)).toBe(true);
    const png = PNG.sync.read(fs.readFileSync(outPath));
    expect(png.width).toBe(320);
    expect(png.height).toBe(224);
    expect([png.data[0], png.data[1], png.data[2], png.data[3]]).toEqual([238, 0, 0, 255]);
    // Ошибки аргументов
    const badFrames = spawnSync(process.execPath, [distEntry, "render-vdp", romPath, "0"], {
      cwd: process.cwd(),
      env: { ...process.env, WORKSPACE_PATH: ws.root },
      encoding: "utf-8",
    });
    expect(badFrames.status).toBe(1);
    const badRegion = spawnSync(process.execPath, [distEntry, "render-vdp", romPath, "1", "--region", "secam"], {
      cwd: process.cwd(),
      env: { ...process.env, WORKSPACE_PATH: ws.root },
      encoding: "utf-8",
    });
    expect(badRegion.status).toBe(1);
    const badExt = spawnSync(process.execPath, [distEntry, "render-vdp", romPath, "1", "extracted/a.png/../x.jpg"], {
      cwd: process.cwd(),
      env: { ...process.env, WORKSPACE_PATH: ws.root },
      encoding: "utf-8",
    });
    expect(badExt.status).toBe(1);
    const extraArg = spawnSync(process.execPath, [distEntry, "render-vdp", romPath, "1", "extracted/x.png", "extra"], {
      cwd: process.cwd(),
      env: { ...process.env, WORKSPACE_PATH: ws.root },
      encoding: "utf-8",
    });
    expect(extraArg.status).toBe(1);
    expect(extraArg.stderr).toMatch(/Unexpected argument/);
    // PAL-регион через CLI (без сохранения файла)
    const pal = spawnSync(process.execPath, [distEntry, "render-vdp", romPath, "1", "--region", "pal"], {
      cwd: process.cwd(),
      env: { ...process.env, WORKSPACE_PATH: ws.root },
      encoding: "utf-8",
    });
    expect(pal.status).toBe(0);
    expect(pal.stdout).toContain("VDP: PAL 320x224");
    ws.cleanup();
  });
});
