import { describe, it, expect } from "vitest";
import * as crypto from "crypto";
import {
  GenesisVdp as RuntimeGenesisVdp,
  VDP_REG,
  applyCramPaletteCycles,
  base64ToBytes,
  bytesToBase64,
  createVdpFromSnapshot,
  drawVdpFrameToCanvas,
  drawVdpStateToCanvas,
  packCramWord,
  renderVdpFrame,
  renderVdpFrameToImageData,
  renderVdpState,
  snapshotVdpState,
  vdpColorToRgb,
  type VdpCanvas2D,
  type VdpRenderedFrame,
  type VdpStateSnapshot,
} from "@ai-gen-reverser/runtime/core/vdp.js";
import { GenesisVdp as ExtractorGenesisVdp } from "@ai-gen-reverser/extractor/core/vdp.js";
import {
  VdpStateValidationError,
  parseVdpStateSnapshot,
  parseVdpStateSnapshotJson,
  stringifyVdpStateSnapshot,
  validateVdpStateSnapshot,
} from "@ai-gen-reverser/contracts/vdp-state.js";

const CYCLES_PER_LINE = 488;

function writeReg(vdp: RuntimeGenesisVdp, reg: number, value: number): void {
  vdp.writeControl(0x8000 | ((reg & 0x1f) << 8) | (value & 0xff));
}

function setVramWrite(vdp: RuntimeGenesisVdp, address: number): void {
  vdp.writeControl(0x4000 | (address & 0x3fff));
  vdp.writeControl((address >> 14) & 3);
}

function setCramWrite(vdp: RuntimeGenesisVdp, address: number): void {
  vdp.writeControl(0xc000 | (address & 0x3fff));
  vdp.writeControl((address >> 14) & 3);
}

function writeWord(vdp: RuntimeGenesisVdp, address: number, word: number): void {
  setVramWrite(vdp, address);
  vdp.writeData(word);
}

function writeVramBlock(vdp: RuntimeGenesisVdp, address: number, bytes: number[]): void {
  setVramWrite(vdp, address);
  for (let i = 0; i + 1 < bytes.length; i += 2) {
    vdp.writeData(((bytes[i] & 0xff) << 8) | (bytes[i + 1] & 0xff));
  }
}

function writeTile(vdp: RuntimeGenesisVdp, tileIndex: number, rows: string[]): void {
  if (rows.length !== 8) throw new Error("tile needs 8 rows");
  const bytes: number[] = [];
  for (const row of rows) {
    if (row.length !== 8) throw new Error("tile row needs 8 hex digits");
    for (let i = 0; i < 8; i += 2) bytes.push(parseInt(row.slice(i, i + 2), 16));
  }
  writeVramBlock(vdp, tileIndex * 32, bytes);
}

function writeTilemapEntry(
  vdp: RuntimeGenesisVdp,
  tableBase: number,
  col: number,
  row: number,
  columns: number,
  word: number,
): void {
  writeWord(vdp, (tableBase + (row * columns + col) * 2) & 0xffff, word);
}

function writeCram(vdp: RuntimeGenesisVdp, entries: Record<number, number>): void {
  for (const [index, color] of Object.entries(entries)) {
    setCramWrite(vdp, Number(index) * 2);
    vdp.writeData(color);
  }
}

function setupH40(vdp: RuntimeGenesisVdp): void {
  writeReg(vdp, VDP_REG.MODE1, 0x04);
  writeReg(vdp, VDP_REG.MODE2, 0x04);
  writeReg(vdp, VDP_REG.MODE4, 0x81);
  writeReg(vdp, VDP_REG.PLANE_A, 0x30);
  writeReg(vdp, VDP_REG.PLANE_B, 0x07);
  writeReg(vdp, VDP_REG.WINDOW, 0x2c);
  writeReg(vdp, VDP_REG.SPRITE_TABLE, 0x78);
  writeReg(vdp, VDP_REG.HSCROLL_TABLE, 0x3d);
  writeReg(vdp, VDP_REG.AUTO_INCREMENT, 2);
}

function enableDisplay(vdp: RuntimeGenesisVdp): void {
  writeReg(vdp, VDP_REG.MODE2, vdp.regs[VDP_REG.MODE2] | 0x40);
}

function sha256Hex(bytes: Uint8Array): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function rgbaAt(frame: VdpRenderedFrame, x: number, y: number): [number, number, number, number] {
  const offset = (y * frame.width + x) * 4;
  return [frame.rgba[offset], frame.rgba[offset + 1], frame.rgba[offset + 2], frame.rgba[offset + 3]];
}

function buildScene(): RuntimeGenesisVdp {
  const vdp = new RuntimeGenesisVdp({ region: "ntsc" });
  setupH40(vdp);
  enableDisplay(vdp);
  writeReg(vdp, VDP_REG.MODE4, 0x89); // H40 + shadow/highlight
  writeCram(vdp, {
    0: 0x002,
    1: 0x00e,
    2: 0x0e0,
    3: 0x00e,
    4: 0x0e0,
    5: 0xe00,
    0x31: 0x0ee,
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
  writeReg(vdp, VDP_REG.WINDOW_X, 0x80 | 6);
  writeReg(vdp, VDP_REG.WINDOW_Y, 2);
  writeWord(vdp, 0xf402, 3);
  // VSRAM word1 (plane B) = 5
  vdp.writeControl(0x4000 | 2);
  vdp.writeControl(0x0010);
  vdp.writeData(5);
  writeTile(vdp, 5, Array(8).fill("55555555"));
  writeWord(vdp, 0xf000, 128 + 30);
  writeWord(vdp, 0xf002, 0x0400); // 2x2
  writeWord(vdp, 0xf004, 5 | 0x8000);
  writeWord(vdp, 0xf006, 128 + 150);
  return vdp;
}

class RecordingCanvas {
  readonly calls: Array<{ imageData: { width: number; height: number; data: Uint8ClampedArray }; dx: number; dy: number }> = [];
  readonly created: Array<{ width: number; height: number; data: Uint8ClampedArray }> = [];
  imageSmoothingEnabled = true;
  createImageData(width: number, height: number): { width: number; height: number; data: Uint8ClampedArray } {
    const imageData = { width, height, data: new Uint8ClampedArray(width * height * 4) };
    this.created.push(imageData);
    return imageData;
  }
  putImageData(imageData: { width: number; height: number; data: Uint8ClampedArray }, dx: number, dy: number): void {
    this.calls.push({ imageData, dx, dy });
  }
}

describe("Этап 12.1: VDP-рендерер Runtime (Canvas/ImageData) из VRAM/CRAM/регистров", () => {
  it("модуль VDP принадлежит Runtime и реэкспортируется Extractor без дублирования", () => {
    expect(RuntimeGenesisVdp).toBe(ExtractorGenesisVdp);
  });

  it("DMA и H/V-счётчик: состояние переносится снимком vdp-state v1 и рендерится идентично", () => {
    const vdp = new RuntimeGenesisVdp({ region: "ntsc" });
    writeReg(vdp, VDP_REG.MODE1, 0x04);
    writeReg(vdp, VDP_REG.MODE2, 0x14); // Mode 5 + DMA enable
    writeReg(vdp, VDP_REG.MODE4, 0x81); // H40
    writeReg(vdp, VDP_REG.AUTO_INCREMENT, 2);
    writeCram(vdp, { 0: 0x00e, 1: 0x0e0 });
    // DMA Fill VRAM: 8 слов байтом 0xab
    writeReg(vdp, VDP_REG.DMA_LENGTH_LOW, 8);
    writeReg(vdp, VDP_REG.DMA_LENGTH_HIGH, 0);
    writeReg(vdp, VDP_REG.DMA_SOURCE_LOW, 0);
    writeReg(vdp, VDP_REG.DMA_SOURCE_MID, 0);
    writeReg(vdp, VDP_REG.DMA_SOURCE_HIGH, 0x80);
    vdp.writeControl(0x4000 | 0x0100);
    vdp.writeControl(0x0080);
    vdp.writeData(0xab00);
    // Этап 12.6: DMA Fill продвигается по тактам — сначала завершаем его (8 байт, ~20 тактов).
    vdp.advance(100);
    // DMA Copy VRAM: 4 байта из 0x0100 в 0x0200
    writeReg(vdp, VDP_REG.DMA_LENGTH_LOW, 4);
    writeReg(vdp, VDP_REG.DMA_SOURCE_LOW, 0x00);
    writeReg(vdp, VDP_REG.DMA_SOURCE_MID, 0x01);
    writeReg(vdp, VDP_REG.DMA_SOURCE_HIGH, 0xc0);
    vdp.writeControl(0x4000 | 0x0200);
    vdp.writeControl(0x0080);
    // Этап 12.6: DMA Copy продвигается по тактам (rate GPGX) — 4 байта завершаются за ~24 такта.
    vdp.advance(100);
    expect(vdp.dma.fillOps).toBe(1);
    expect(vdp.dma.copyOps).toBe(1);
    // DMA Copy шагает по назначению автоинкрементом (2): 0x200, 0x202, 0x204, 0x206.
    expect(vdp.vram[0x200]).toBe(0xab);
    expect(vdp.vram[0x202]).toBe(0x00);
    expect(vdp.vram[0x204]).toBe(0xab);
    expect(vdp.vram[0x206]).toBe(0x00);

    writeReg(vdp, VDP_REG.MODE2, 0x64); // display + Mode 5
    // Этап 12.6: точные границы строк (ceil(37*3420/7)); выставляем cyclesIntoLine = 123.
    vdp.advance(Math.ceil((37 * 3420) / 7) + 123 - vdp.cycles);
    expect(vdp.line).toBe(37);
    expect(vdp.vCounter).toBe(37);
    expect(vdp.hCounter).toBe(Math.min(0xff, Math.floor((123 * 0x100) / vdp.cyclesPerLine)));
    const before = renderVdpFrame(vdp, 0);
    const snapshot = snapshotVdpState(vdp);
    expect(snapshot.format).toBe("vdp-state");
    expect(snapshot.dma).toEqual({ transfers: 0, fillOps: 1, copyOps: 1, wordsTransferred: 12 });
    expect(snapshot.hCounter).toBe(vdp.hCounter);
    expect(snapshot.vCounter).toBe(37);
    expect(snapshot.line).toBe(37);
    expect(snapshot.registers).toHaveLength(24);
    expect(validateVdpStateSnapshot(snapshot)).toEqual(snapshot);

    const restored = createVdpFromSnapshot(snapshot);
    expect(restored.region).toBe("ntsc");
    expect(restored.cycles).toBe(vdp.cycles);
    expect(restored.frame).toBe(vdp.frame);
    expect(restored.line).toBe(37);
    expect(restored.hCounter).toBe(vdp.hCounter);
    expect(restored.vCounter).toBe(37);
    expect(restored.dma).toEqual(snapshot.dma);
    expect(restored.interrupts).toEqual(snapshot.interrupts);
    expect(restored.regs).toEqual(vdp.regs);
    expect(Array.from(restored.vram.slice(0x100, 0x110))).toEqual(Array.from(vdp.vram.slice(0x100, 0x110)));
    expect(Array.from(restored.cram)).toEqual(Array.from(vdp.cram));
    expect(Array.from(restored.vsram)).toEqual(Array.from(vdp.vsram));
    const after = renderVdpFrame(restored, 0);
    expect(after.rgba).toEqual(before.rgba);
    expect(sha256Hex(after.rgba)).toBe(sha256Hex(before.rgba));

    // Детерминированное продолжение: одинаковый advance даёт одинаковые счётчики.
    vdp.advance(CYCLES_PER_LINE * 3 + 20);
    restored.advance(CYCLES_PER_LINE * 3 + 20);
    expect(restored.line).toBe(vdp.line);
    expect(restored.cyclesIntoLine).toBe(vdp.cyclesIntoLine);
    expect(restored.hCounter).toBe(vdp.hCounter);
    expect(restored.vCounter).toBe(vdp.vCounter);

    // Валидация несовместимости при загрузке в чужой VDP.
    const pal = new RuntimeGenesisVdp({ region: "pal" });
    expect(() => pal.loadStateSnapshot(snapshot)).toThrow(/region/);
    const otherCycles = new RuntimeGenesisVdp({ region: "ntsc", cyclesPerFrame: 100000 });
    expect(() => otherCycles.loadStateSnapshot(snapshot)).toThrow(/cyclesPerFrame/);
  });

  it("bytesToBase64/base64ToBytes: границы чанков 16384 символов", () => {
    for (const size of [0, 1, 2, 3, 12288, 12289, 24576, 32769]) {
      const bytes = Uint8Array.from({ length: size }, (_, index) => (index * 31 + 7) & 0xff);
      const encoded = bytesToBase64(bytes);
      expect(encoded.length).toBe(Math.ceil(size / 3) * 4);
      expect(Buffer.from(encoded, "base64").equals(Buffer.from(bytes))).toBe(true);
      expect(base64ToBytes(encoded, size)).toEqual(bytes);
    }
  });

  it("снимок vdp-state: JSON round-trip и негативы валидации", () => {
    const vdp = buildScene();
    vdp.advance(CYCLES_PER_LINE * 5 + 7);
    const snapshot = snapshotVdpState(vdp, {
      paletteCycles: [{ paletteLine: 1, start: 1, end: 4, speedMs: 100, reverse: false }],
    });
    const json = stringifyVdpStateSnapshot(snapshot);
    const parsed = parseVdpStateSnapshotJson(json);
    expect(parsed).toEqual(snapshot);
    expect(parsed.paletteCycles).toEqual([
      { paletteLine: 1, start: 1, end: 4, speedMs: 100, reverse: false },
    ]);

    const expectInvalid = (mutate: (value: Record<string, unknown>) => void, pattern: RegExp): void => {
      const clone = JSON.parse(JSON.stringify(snapshot)) as Record<string, unknown>;
      mutate(clone);
      expect(() => validateVdpStateSnapshot(clone)).toThrow(VdpStateValidationError);
      expect(() => validateVdpStateSnapshot(clone)).toThrow(pattern);
    };
    expectInvalid((value) => (value.format = "other"), /format/);
    expectInvalid((value) => value.registers && (value.registers as number[]).pop(), /registers/);
    expectInvalid((value) => ((value.registers as number[])[1] = 0x00), /displayEnabled|h40|v30/);
    expectInvalid((value) => (value.vramBase64 = (value.vramBase64 as string).slice(0, -4)), /vramBase64/);
    expectInvalid((value) => (value.cramBase64 = bytesToBase64(new Uint8Array(127))), /cramBase64/);
    expectInvalid((value) => (value.hCounter = (value.hCounter as number) + 1), /hCounter/);
    expectInvalid((value) => (value.vCounter = (value.vCounter as number) + 1), /vCounter/);
    expectInvalid((value) => (value.cyclesIntoLine = (value.cyclesIntoLine as number) + 1), /cyclesIntoLine/);
    expectInvalid((value) => (value.linesPerFrame = 313), /linesPerFrame/);
    expectInvalid((value) => (value.cyclesPerLine = (value.cyclesPerLine as number) + 1), /cyclesPerLine/);
    expectInvalid((value) => (value.activeWidth = 256), /activeWidth/);
    expectInvalid((value) => (value.flags as Record<string, unknown>).displayEnabled = false, /displayEnabled/);
    expectInvalid(
      (value) => ((value.paletteCycles as Array<Record<string, unknown>>)[0].start = 9),
      /start/,
    );
    expectInvalid((value) => (value.registers = (value.registers as number[]).map(() => 256)), /registers/);
    expect(() => parseVdpStateSnapshotJson("{broken")).toThrow(/JSON parse error/);
    expect(() => parseVdpStateSnapshot({ ...snapshot, region: "secam" })).toThrow(VdpStateValidationError);
  });

  it("палитровые циклы CRAM: вращение линии, reverse, исходная CRAM не мутирует", () => {
    const vdp = new RuntimeGenesisVdp({ region: "ntsc" });
    setupH40(vdp);
    writeReg(vdp, VDP_REG.BACKGROUND_COLOR, 0x01); // палитра 0, цвет 1
    writeCram(vdp, { 0: 0x000, 1: 0x00e, 2: 0x0e0, 3: 0xe00 });
    enableDisplay(vdp);
    const cycles = [{ paletteLine: 0, start: 1, end: 3, speedMs: 100, reverse: false }];
    const cramBefore = Array.from(vdp.cram);

    expect(rgbaAt(renderVdpFrame(vdp), 0, 0)).toEqual([238, 0, 0, 255]);
    expect(rgbaAt(renderVdpFrame(vdp, 0, { timeMs: 0, paletteCycles: cycles }), 0, 0)).toEqual([238, 0, 0, 255]);
    // offset 1: цвет 1 <- источник цвета 3 (синий), 2 <- 1 (красный), 3 <- 2 (зелёный)
    expect(rgbaAt(renderVdpFrame(vdp, 0, { timeMs: 100, paletteCycles: cycles }), 0, 0)).toEqual([0, 0, 238, 255]);
    expect(rgbaAt(renderVdpFrame(vdp, 0, { timeMs: 200, paletteCycles: cycles }), 0, 0)).toEqual([0, 238, 0, 255]);
    expect(rgbaAt(renderVdpFrame(vdp, 0, { timeMs: 300, paletteCycles: cycles }), 0, 0)).toEqual([238, 0, 0, 255]);
    // reverse: offset -1 => цвет 1 <- источник цвета 2 (зелёный)
    expect(
      rgbaAt(renderVdpFrame(vdp, 0, { timeMs: 100, paletteCycles: [{ ...cycles[0], reverse: true }] }), 0, 0),
    ).toEqual([0, 238, 0, 255]);
    expect(Array.from(vdp.cram)).toEqual(cramBefore);

    const rotated = applyCramPaletteCycles(vdp.cram, cycles, 100);
    expect(rotated[1]).toBe(packCramWord(0xe00));
    expect(rotated[2]).toBe(packCramWord(0x00e));
    expect(rotated[3]).toBe(packCramWord(0x0e0));
    const overlapCram = new Uint16Array(64);
    overlapCram[1] = 1;
    overlapCram[2] = 2;
    overlapCram[3] = 3;
    const overlap = applyCramPaletteCycles(
      overlapCram,
      [
        { paletteLine: 0, start: 1, end: 3, speedMs: 100, reverse: false },
        { paletteLine: 0, start: 1, end: 2, speedMs: 100, reverse: false },
      ],
      100,
    );
    // Второй цикл видит результат первого (как applyPaletteCycles уровней).
    expect([overlap[1], overlap[2], overlap[3]]).toEqual([1, 3, 2]);
    expect(() =>
      applyCramPaletteCycles(vdp.cram, [{ paletteLine: 0, start: 3, end: 1, speedMs: 100, reverse: false }], 100),
    ).toThrow(/range/);
    expect(() =>
      applyCramPaletteCycles(vdp.cram, [{ paletteLine: 4, start: 1, end: 2, speedMs: 100, reverse: false }], 100),
    ).toThrow(/palette line/);
    expect(() =>
      applyCramPaletteCycles(vdp.cram, [{ paletteLine: 0, start: 1, end: 2, speedMs: 0, reverse: false }], 100),
    ).toThrow(/speedMs/);

    // Снимок хранит циклы; рендер из снимка применяет их без исходного VDP.
    const snapshot = snapshotVdpState(vdp, { paletteCycles: cycles });
    expect(rgbaAt(renderVdpState(snapshot, { timeMs: 100 }), 0, 0)).toEqual([0, 0, 238, 255]);
    expect(rgbaAt(renderVdpState(snapshot, { timeMs: 100, paletteCycles: [] }), 0, 0)).toEqual([238, 0, 0, 255]);
  });

  it("Canvas 2D backend: putImageData, масштаб, смещение и валидация", () => {
    const vdp = buildScene();
    const frame = renderVdpFrame(vdp);
    expect(frame.width).toBe(320);
    expect(frame.height).toBe(224);

    const imageData = renderVdpFrameToImageData(frame, 1);
    expect(imageData.width).toBe(320);
    expect(imageData.height).toBe(224);
    expect(imageData.data.length).toBe(320 * 224 * 4);
    expect(Array.from(imageData.data.slice(0, 4))).toEqual(Array.from(frame.rgba.slice(0, 4)));
    expect(() => renderVdpFrameToImageData(frame, 0)).toThrow(/scale/);
    expect(() => renderVdpFrameToImageData(frame, 9)).toThrow(/scale/);
    expect(() =>
      renderVdpFrameToImageData({ ...frame, width: frame.width + 1 }, 1),
    ).toThrow(/RGBA length/);

    const ctx = new RecordingCanvas();
    drawVdpFrameToCanvas(ctx as unknown as VdpCanvas2D, frame, { dx: 5, dy: 7, scale: 2 });
    expect(ctx.imageSmoothingEnabled).toBe(false);
    expect(ctx.calls).toHaveLength(1);
    const call = ctx.calls[0];
    // В браузере putImageData требует настоящий ImageData из createImageData, не plain-объект.
    expect(call.imageData).toBe(ctx.created[0]);
    expect(call.dx).toBe(5);
    expect(call.dy).toBe(7);
    expect(call.imageData.width).toBe(640);
    expect(call.imageData.height).toBe(448);
    // nearest-neighbor: пиксель (0,0) продублирован в (0,0) и (1,1)
    const src0 = (0 * 320 + 0) * 4;
    expect(Array.from(call.imageData.data.slice(0, 4))).toEqual(Array.from(frame.rgba.slice(src0, src0 + 4)));
    expect(Array.from(call.imageData.data.slice(4, 8))).toEqual(Array.from(frame.rgba.slice(src0, src0 + 4)));
    const row1 = 640 * 4;
    expect(Array.from(call.imageData.data.slice(row1, row1 + 4))).toEqual(
      Array.from(frame.rgba.slice(src0, src0 + 4)),
    );

    // Рендер из снимка на Canvas (с масштабом и смещением).
    const snapshot = snapshotVdpState(vdp);
    const ctx2 = new RecordingCanvas();
    const drawn = drawVdpStateToCanvas(ctx2 as unknown as VdpCanvas2D, snapshot, {
      dx: 1,
      dy: 2,
      scale: 2,
    });
    expect(drawn.rgba).toEqual(renderVdpFrame(vdp).rgba);
    expect(ctx2.calls[0]).toMatchObject({ dx: 1, dy: 2, imageData: { width: 640, height: 448 } });
    expect(() =>
      drawVdpFrameToCanvas(ctx as unknown as VdpCanvas2D, frame, { dx: 1.5 }),
    ).toThrow(/dx\/dy/);
  });

  it("регистр 0 бит 2: без него CRAM ограничена 1 битом на канал (как в оракуле GPGX)", () => {
    const limited = new RuntimeGenesisVdp({ region: "ntsc" });
    setupH40(limited);
    writeReg(limited, VDP_REG.MODE1, 0x00); // снять full palette
    writeCram(limited, { 0: 0x0eee });
    enableDisplay(limited);
    expect(rgbaAt(renderVdpFrame(limited), 0, 0)).toEqual([34, 34, 34, 255]);
    writeReg(limited, VDP_REG.MODE1, 0x04);
    expect(rgbaAt(renderVdpFrame(limited), 0, 0)).toEqual([238, 238, 238, 255]);
    // Shadow/highlight — 4-битная шкала 0..15 (normal c=7 -> 14/15, shadow -> 7/15):
    // квантование в 3 бита совпадает с оракулом GPGX (115..119 -> 3).
    expect(vdpColorToRgb(packCramWord(0x00e), "normal")).toEqual([238, 0, 0]);
    expect(vdpColorToRgb(packCramWord(0x00e), "shadow")).toEqual([119, 0, 0]);
    expect(vdpColorToRgb(packCramWord(0x00e), "highlight")).toEqual([238, 119, 119]);
  });

  it("golden-сцена: детерминированный хеш кадра из VRAM/CRAM/регистров (сцена/окно/спрайты)", () => {
    // Синтетическая сцена: plane B, окно/plane A, H/V-скролл, палитровые линии,
    // спрайты (2x2, приоритет), shadow/highlight. Байты не из ROM — синтетика.
    const vdp = buildScene();
    const f1 = renderVdpFrame(vdp);
    const f2 = renderVdpFrame(vdp);
    expect(f2.rgba).toEqual(f1.rgba);
    expect(f1.width).toBe(320);
    expect(f1.height).toBe(224);
    expect(f1.displayEnabled).toBe(true);
    expect(f1.shadowHighlight).toBe(true);
    const hash = sha256Hex(f1.rgba);
    // Зафиксированный SHA-256 синтетического кадра 320×224 RGBA.
    expect(hash).toBe("51084365660eecaa1a7e31f8d4fafc6ea0542f5e8b3c6b7376e276f1479ee3b0");
    // Изменение CRAM меняет кадр.
    writeCram(vdp, { 1: 0xe00 });
    expect(sha256Hex(renderVdpFrame(vdp).rgba)).not.toBe(hash);
  });
});
