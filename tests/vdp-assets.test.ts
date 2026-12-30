import { describe, expect, it } from "vitest";
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { spawnSync } from "child_process";
import { PNG } from "pngjs";
import {
  VDP_ASSETS_FORMAT,
  VDP_ASSETS_SCHEMA_VERSION,
  VdpAssetsError,
  VdpAssetsValidationError,
  analyzeVdpTraceAssets,
  computeVdpAssetsReportHash,
  extractVdpAssetsFromRom,
  parseVdpAssetsReport,
  parseVdpAssetsReportJson,
  reconstructVdpTraceFrames,
  stringifyVdpAssetsReport,
  validateVdpAssetsReport,
} from "@ai-gen-reverser/extractor/core/vdp-assets.js";
import { runM68kEmulator } from "@ai-gen-reverser/extractor/core/m68k-emulator.js";
import { DUNE_PATH, makeTmpWorkspace } from "./helpers/fixture-rom.js";

const repoRoot = process.cwd();
const distEntry = path.join(repoRoot, "dist", "index.js");

// ---------------------------------------------------------------------------
// Генератор синтетического 68k-кода для VDP-сцены
// ---------------------------------------------------------------------------

type BranchFixup = { wordIndex: number; label: string; opcode: number };
type AbsFixup = { wordIndex: number; label: string };

class TestM68kBuilder {
  readonly words: number[] = [];
  private readonly labels = new Map<string, number>();
  private readonly branchFixups: BranchFixup[] = [];
  private readonly absFixups: AbsFixup[] = [];

  emit(...values: number[]): this {
    for (const value of values) this.words.push(value & 0xffff);
    return this;
  }

  label(name: string): this {
    if (this.labels.has(name)) throw new Error(`duplicate label ${name}`);
    this.labels.set(name, this.words.length);
    return this;
  }

  private longWords(value: number): [number, number] {
    const unsigned = value >>> 0;
    return [(unsigned >>> 16) & 0xffff, unsigned & 0xffff];
  }

  moveWordImmAbs(imm: number, address: number): this {
    return this.emit(0x33fc, imm & 0xffff, ...this.longWords(address));
  }

  moveLongImmAbs(imm: number, address: number): this {
    return this.emit(0x23fc, ...this.longWords(imm), ...this.longWords(address));
  }

  moveWordRegAbs(reg: number, address: number): this {
    return this.emit(0x33c0 | (reg & 7), ...this.longWords(address));
  }

  moveWordAbsD0(address: number): this {
    return this.emit(0x3039, ...this.longWords(address));
  }

  moveByteAbsD0(address: number): this {
    return this.emit(0x1039, ...this.longWords(address));
  }

  btstImmD0(bit: number): this {
    return this.emit(0x0800, bit & 0x1f);
  }

  andiWImmD0(imm: number): this {
    return this.emit(0x0240, imm & 0xffff);
  }

  addqWImm1D0(): this {
    return this.emit(0x5240);
  }

  addqBImm1Abs(address: number): this {
    return this.emit(0x5239, ...this.longWords(address));
  }

  jsrLabel(label: string): this {
    this.emit(0x4eb9, 0, 0);
    this.absFixups.push({ wordIndex: this.words.length - 2, label });
    return this;
  }

  rts(): this {
    return this.emit(0x4e75);
  }

  branch(opcode: 0x60 | 0x67, label: string): this {
    this.emit((opcode << 8) | 0);
    this.branchFixups.push({ wordIndex: this.words.length - 1, label, opcode });
    return this;
  }

  setVramWrite(address: number): this {
    return this.setVdpAddress(address, 1);
  }

  setCramWrite(address: number): this {
    return this.setVdpAddress(address, 3);
  }

  private setVdpAddress(address: number, code: number): this {
    const command = (((code & 3) << 14) | (address & 0x3fff)) << 16 | ((address >>> 14) & 3);
    return this.moveLongImmAbs(command >>> 0, 0xc00004);
  }

  writeDataWord(word: number): this {
    return this.moveWordImmAbs(word, 0xc00000);
  }

  writeDataLong(long: number): this {
    return this.moveLongImmAbs(long, 0xc00000);
  }

  writeRegister(register: number, value: number): this {
    return this.moveWordImmAbs(0x8000 | ((register & 0x1f) << 8) | (value & 0xff), 0xc00004);
  }

  finishAt(baseAddress: number): Buffer {
    for (const fixup of this.branchFixups) {
      const target = this.labels.get(fixup.label);
      if (target === undefined) throw new Error(`unknown label ${fixup.label}`);
      const afterByte = (fixup.wordIndex + 1) * 2;
      const targetByte = target * 2;
      const displacement = targetByte - afterByte;
      if (displacement < -128 || displacement > 127) {
        throw new Error(`branch to ${fixup.label} is out of short range: ${displacement}`);
      }
      this.words[fixup.wordIndex] = (fixup.opcode << 8) | (displacement & 0xff);
    }
    for (const fixup of this.absFixups) {
      const target = this.labels.get(fixup.label);
      if (target === undefined) throw new Error(`unknown label ${fixup.label}`);
      const address = baseAddress + target * 2;
      this.words[fixup.wordIndex] = (address >>> 16) & 0xffff;
      this.words[fixup.wordIndex + 1] = address & 0xffff;
    }
    const buffer = Buffer.alloc(this.words.length * 2);
    this.words.forEach((word, index) => buffer.writeUInt16BE(word & 0xffff, index * 2));
    return buffer;
  }
}

interface SyntheticVdpOptions {
  animate?: boolean;
  scroll?: boolean;
  sceneChange?: boolean;
}

function buildSyntheticVdpRom(options: SyntheticVdpOptions = {}): Buffer {
  const animate = options.animate !== false;
  const scroll = options.scroll !== false;
  const sceneChange = options.sceneChange !== false;
  const rom = Buffer.alloc(0x1000);
  rom.writeUInt32BE(0x00fffffc, 0);
  rom.writeUInt32BE(0x00000200, 4);
  rom.write("SEGA GENESIS    ", 0x100, 16, "ascii");

  const b = new TestM68kBuilder();
  // Базовые регистры VDP: Mode5, H40, Plane A 0xE000, Plane B 0xC000,
  // SAT 0xF000, HScroll 0xF800, размер плоскостей 64x32.
  b.writeRegister(1, 0x04);
  b.writeRegister(0x0c, 0x81);
  b.writeRegister(2, 0x38);
  b.writeRegister(4, 0x06);
  b.writeRegister(5, 0x78);
  b.writeRegister(7, 0x00);
  b.writeRegister(0x0b, 0x00);
  b.writeRegister(0x0d, 0x3e);
  b.writeRegister(0x0f, 0x02);
  b.writeRegister(0x10, 0x01);

  // Тайлы 1..3: сплошные цвета 1 (красный), 2 (зелёный), 3 (синий).
  const tileLongs: Array<[number, number]> = [
    [1, 0x11111111],
    [2, 0x22222222],
    [3, 0x33333333],
  ];
  for (const [tileIndex, pattern] of tileLongs) {
    b.setVramWrite(tileIndex * 32);
    for (let i = 0; i < 8; i++) b.writeDataLong(pattern);
  }

  // Палитра: линия 0 — цвета 1..3, линия 1 — цвет 1 (жёлтый).
  b.setCramWrite(0);
  b.writeDataWord(0x0000);
  b.writeDataWord(0x000e);
  b.writeDataWord(0x00e0);
  b.writeDataWord(0x0e00);
  b.setCramWrite(2 * (16 + 1));
  b.writeDataWord(0x00ee);

  // SAT: запись 0 — анимируемый спрайт (link=1), запись 1 — статичный (link=0).
  b.setVramWrite(0xf000);
  b.writeDataWord(160); // y = 32
  b.writeDataWord(0x0001); // size 1x1, link = 1
  b.writeDataWord(0x0001); // tile 1, palette 0
  b.writeDataWord(168); // x = 40
  b.writeDataWord(208); // y = 80
  b.writeDataWord(0x0000); // size 1x1, link = 0
  b.writeDataWord(0x0003); // tile 3
  b.writeDataWord(228); // x = 100

  // Plane A: (0,0)=tile1, (1,0)=tile2. Plane B: (0,0)=tile3.
  b.setVramWrite(0xe000);
  b.writeDataWord(1);
  b.writeDataWord(2);
  b.setVramWrite(0xc000);
  b.writeDataWord(3);

  // Включаем отображение (Mode5 + display, без VInt).
  b.writeRegister(1, 0x44);

  if (sceneChange) {
    for (let i = 0; i < 3; i++) b.jsrLabel("waitVBlank");
    // Меняем nametable Plane A: (2,0)=tile3 -> новая сигнатура сцены.
    b.setVramWrite(0xe004);
    b.writeDataWord(3);
  }

  b.label("mainLoop");
  b.jsrLabel("waitVBlank");
  if (animate || scroll) b.addqBImm1Abs(0xff0000);
  if (animate) {
    b.setVramWrite(0xf004); // attr записи 0 SAT
    b.moveByteAbsD0(0xff0000);
    b.andiWImmD0(0x01);
    b.addqWImm1D0();
    b.moveWordRegAbs(0, 0xc00000);
  }
  if (scroll) {
    b.setVramWrite(0xf800); // HScroll Plane A
    b.moveByteAbsD0(0xff0000);
    b.andiWImmD0(0x1f);
    b.moveWordRegAbs(0, 0xc00000);
  }
  b.branch(0x60, "mainLoop");

  b.label("waitVBlank");
  b.moveWordAbsD0(0xc00004);
  b.btstImmD0(7);
  b.branch(0x67, "waitVBlank");
  b.rts();

  b.finishAt(0x200).copy(rom, 0x200);
  return rom;
}

function decodeWords(base64: string): Buffer {
  return Buffer.from(base64, "base64");
}

function runDuneTrace(frames: number) {
  const rom = fs.readFileSync(DUNE_PATH);
  const result = runM68kEmulator(rom, {
    maxFrames: frames,
    exceptionMode: "vector",
    maxSteps: 50_000_000,
    traceLimit: 0,
    maxRecordedWrites: 0,
    hardwareTrace: { includeVdpDeltaData: true, includeRamData: false, ramSnapshots: [] },
  });
  if (!result.hardwareTrace) throw new Error("missing hardware trace");
  return result.hardwareTrace;
}

describe("vdp-assets (10.2): VDP trace reconstruction", () => {
  it("reconstructs per-frame VDP state from HardwareTrace deltas", () => {
    const rom = buildSyntheticVdpRom();
    const trace = runM68kEmulator(rom, {
      maxFrames: 8,
      exceptionMode: "vector",
      maxSteps: 1_000_000,
      hardwareTrace: { includeVdpDeltaData: true, includeRamData: false, ramSnapshots: [] },
    }).hardwareTrace;
    expect(trace).toBeDefined();
    const frames = reconstructVdpTraceFrames(trace!);
    expect(frames.length).toBeGreaterThanOrEqual(8);
    for (let index = 1; index < frames.length; index++) {
      expect(frames[index].frame).toBeGreaterThan(frames[index - 1].frame);
    }
    const last = frames[frames.length - 1].vdp;
    expect(last.regs[1]).toBe(0x44);
    expect(last.vram[0x20]).toBe(0x11);
    expect(last.vram[0x40]).toBe(0x22);
    expect(last.vram[0x60]).toBe(0x33);
    expect(last.cram[1]).toBe(0x007);
    const wordAt = (bytes: Uint8Array, offset: number) => (bytes[offset] << 8) | bytes[offset + 1];
    expect(wordAt(last.vram, 0xf004)).toBeGreaterThan(0);
    // HScroll таблица лежит по 0xF800; после анимации там ненулевое значение.
    const hscrollNonZero = frames.some((state) => wordAt(state.vdp.vram, 0xf800) !== 0);
    expect(hscrollNonZero).toBe(true);
  });

  it("rejects traces without register deltas, VRAM data, or with truncated ranges", () => {
    const rom = buildSyntheticVdpRom();
    const result = runM68kEmulator(rom, {
      maxFrames: 4,
      exceptionMode: "vector",
      maxSteps: 1_000_000,
      hardwareTrace: { includeVdpDeltaData: false, includeRamData: false, ramSnapshots: [] },
    });
    const noData = result.hardwareTrace!;
    expect(() => reconstructVdpTraceFrames(noData)).toThrow(VdpAssetsError);
    expect(() => reconstructVdpTraceFrames(noData)).toThrow(/includeVdpDeltaData/);

    const withData = runM68kEmulator(rom, {
      maxFrames: 4,
      exceptionMode: "vector",
      maxSteps: 1_000_000,
      hardwareTrace: { includeVdpDeltaData: true, includeRamData: false, ramSnapshots: [] },
    }).hardwareTrace!;

    const noRegisters = structuredClone(withData);
    for (const delta of noRegisters.vdpDeltas) delete delta.registers;
    expect(() => reconstructVdpTraceFrames(noRegisters)).toThrow(/no VDP register deltas/);

    const truncated = structuredClone(withData);
    truncated.vdpDeltas[0].vram.rangesTruncated = true;
    expect(() => reconstructVdpTraceFrames(truncated)).toThrow(/truncated VRAM ranges/);

    const missingBytes = structuredClone(withData);
    for (const delta of missingBytes.vdpDeltas) {
      for (const range of delta.vram.ranges) delete range.dataBase64;
    }
    expect(() => reconstructVdpTraceFrames(missingBytes)).toThrow(/includeVdpDeltaData/);

    const empty = structuredClone(withData);
    empty.vdpDeltas = [];
    expect(() => reconstructVdpTraceFrames(empty)).toThrow(/no vdpDeltas/);

    const badLength = structuredClone(withData);
    for (const delta of badLength.vdpDeltas) {
      for (const range of delta.vram.ranges) {
        if (range.dataBase64 !== undefined) {
          range.dataBase64 = Buffer.from(range.dataBase64, "base64").subarray(0, Math.max(0, range.length - 1)).toString("base64");
          break;
        }
      }
    }
    expect(() => reconstructVdpTraceFrames(badLength)).toThrow(/decoded byte/);
  });

  it("validates options and ROM/trace inputs", () => {
    const rom = buildSyntheticVdpRom();
    expect(() => extractVdpAssetsFromRom(Buffer.alloc(0))).toThrow(VdpAssetsError);
    expect(() => extractVdpAssetsFromRom(rom, { frames: 0 })).toThrow(/frames must be an integer/);
    expect(() => extractVdpAssetsFromRom(rom, { frames: 601 })).toThrow(/frames must be an integer/);
    expect(() => extractVdpAssetsFromRom(rom, { maxScenes: 0 })).toThrow(/maxScenes/);
    expect(() => extractVdpAssetsFromRom(rom, { sheetWidth: 32 })).toThrow(/sheetWidth/);
    expect(() => extractVdpAssetsFromRom(rom, { maxSteps: 0 })).toThrow(/maxSteps/);
    expect(() => extractVdpAssetsFromRom(rom, { region: "x" as never })).toThrow(/region/);
    expect(() => extractVdpAssetsFromRom(rom, { maxAnimations: 1000 })).toThrow(/maxAnimations/);
  });
});

describe("vdp-assets (10.2): graphics, sprites, animations, levels and scenes", () => {
  it("extracts scenes, palettes, tileset, levels, sprites and looped animations from a ROM run", () => {
    const rom = buildSyntheticVdpRom();
    const analysis = extractVdpAssetsFromRom(rom, { frames: 14 });
    const { report, files } = analysis;
    const validation = validateVdpAssetsReport(report);
    expect(validation).toEqual({ success: true, report });
    expect(report.schemaVersion).toBe(VDP_ASSETS_SCHEMA_VERSION);
    expect(report.format).toBe(VDP_ASSETS_FORMAT);
    expect(report.config).toMatchObject({ mode: "emulator", framesRequested: 14, region: "ntsc" });
    expect(report.config.analyzedFrames).toBe(report.summary.frames);
    expect(report.summary.frames).toBeGreaterThanOrEqual(14);
    expect(report.summary.displayEnabledFrames).toBeGreaterThan(0);
    expect(report.summary.displayDisabledFrames).toBeGreaterThan(0);

    // Две сцены: статичный экран до изменения nametable и прокручиваемая после.
    expect(report.scenes.length).toBeGreaterThanOrEqual(2);
    const [firstScene, secondScene] = report.scenes;
    expect(firstScene.id).toBe("scene_001");
    expect(firstScene.startFrame).toBeLessThan(secondScene.startFrame);
    expect(firstScene.endFrame).toBeLessThan(secondScene.startFrame);
    expect(firstScene.kind).toBe("static");
    expect(firstScene.frameDigests.static).toBe(true);
    expect(firstScene.scrollObserved.hscroll.changed).toBe(false);
    expect(secondScene.kind).toBe("scrolling");
    expect(secondScene.scrollObserved.hscroll.changed).toBe(true);
    expect(secondScene.frameDigests.static).toBe(false);
    expect(secondScene.frameDigests.uniqueFrameCount).toBeGreaterThan(1);
    expect(secondScene.frameDigests.uniquePaletteCount).toBe(1);
    for (const scene of report.scenes) {
      expect(scene.width).toBe(320);
      expect(scene.height).toBe(224);
      expect(scene.h40).toBe(true);
      expect(scene.v30).toBe(false);
      expect(scene.palettes).toHaveLength(4);
      expect(scene.planes).toHaveLength(2);
      expect(scene.layout).toMatchObject({
        planeABase: 0xe000,
        planeBBase: 0xc000,
        windowBase: 0,
        spriteBase: 0xf000,
        hscrollBase: 0xf800,
        hscrollMode: 0,
        vscrollMode: "full",
        planeColumns: 64,
        planeRows: 32,
      });
      expect(scene.image).toBe(`scenes/${scene.id}.png`);
    }

    // Plane A: сцена 1 содержит ячейки (0,0)=1 и (1,0)=2, сцена 2 добавляет (2,0)=3.
    const firstPlaneA = decodeWords(firstScene.planes[0].wordsBase64);
    expect(firstPlaneA.length).toBe(64 * 32 * 2);
    expect(firstPlaneA.readUInt16BE(0)).toBe(1);
    expect(firstPlaneA.readUInt16BE(2)).toBe(2);
    expect(firstPlaneA.readUInt16BE(4)).toBe(0);
    const secondPlaneA = decodeWords(secondScene.planes[0].wordsBase64);
    expect(secondPlaneA.readUInt16BE(4)).toBe(3);
    const firstPlaneB = decodeWords(firstScene.planes[1].wordsBase64);
    expect(firstPlaneB.readUInt16BE(0)).toBe(3);
    expect(firstScene.planes[0]).toMatchObject({ plane: "A", nonZeroEntries: 2, distinctTiles: 3 });
    expect(secondScene.planes[0].nonZeroEntries).toBe(3);
    expect(firstScene.planes[1]).toMatchObject({ plane: "B", nonZeroEntries: 1, distinctTiles: 2 });
    expect(firstScene.planes[0].nameTableSha256).toBe(
      crypto.createHash("sha256").update(firstPlaneA).digest("hex"),
    );

    // Палитры: линия 0 — цвета 1..3, линия 1 — жёлтый цвет 1.
    const line0 = report.palettes.find((palette) => palette.id === firstScene.palettes[0].paletteId)!;
    expect(line0.colors).toHaveLength(16);
    expect(line0.colors[1]).toMatchObject({ cram: 0x007, rgb: [238, 0, 0], hex: "#ee0000" });
    expect(line0.colors[2]).toMatchObject({ cram: 0x038, rgb: [0, 238, 0], hex: "#00ee00" });
    expect(line0.colors[3]).toMatchObject({ cram: 0x1c0, rgb: [0, 0, 238], hex: "#0000ee" });
    const line1 = report.palettes.find((palette) => palette.id === firstScene.palettes[1].paletteId)!;
    expect(line1.paletteLine).toBe(1);
    expect(line1.colors[1].cram).toBe(0x03f);
    expect(line1.sceneIds).toContain(firstScene.id);
    expect(line1.sceneIds).toContain(secondScene.id);

    // Тайлсет: используются тайлы 0..3 (0 — пустые ячейки nametable).
    expect(report.tileset.tileCount).toBe(report.tileset.tiles.length);
    expect(report.tileset.tiles.map((tile) => tile.sourceIndex)).toEqual([0, 1, 2, 3]);
    for (const tile of report.tileset.tiles) {
      expect(decodeWords(tile.dataBase64)).toHaveLength(32);
    }
    const tile1 = report.tileset.tiles.find((tile) => tile.sourceIndex === 1)!;
    expect([...decodeWords(tile1.dataBase64)]).toEqual(Array(32).fill(0x11));

    // Уровни: плоскости 64x32 больше экрана 40x28, поэтому обе сцены дают level-кандидаты.
    expect(report.levels.length).toBeGreaterThanOrEqual(2);
    const level = report.levels.find((entry) => entry.sceneId === secondScene.id && entry.plane === "A")!;
    expect(level).toBeDefined();
    expect(level).toMatchObject({
      columns: 64,
      rows: 32,
      widthPixels: 512,
      heightPixels: 256,
      oversized: true,
      scrollChanged: true,
      scrollable: true,
      nonZeroEntries: 3,
    });
    expect(decodeWords(level.wordsBase64).equals(secondPlaneA)).toBe(true);
    expect(secondScene.planes[0].levelId).toBe(level.id);
    const levelB = report.levels.find((entry) => entry.sceneId === secondScene.id && entry.plane === "B")!;
    expect(levelB.scrollable).toBe(true);
    expect(firstScene.planes[0].levelId).toBeDefined();

    // Спрайты: три уникальных визуальных кадра (tile1, tile2, tile3) 8x8.
    expect(report.summary.spriteFrames).toBe(3);
    expect(report.sprites).toHaveLength(3);
    const spriteColors = new Map<string, string>();
    for (const sprite of report.sprites) {
      expect(sprite.width).toBe(8);
      expect(sprite.height).toBe(8);
      expect(sprite.widthTiles).toBe(1);
      expect(sprite.heightTiles).toBe(1);
      expect(sprite.tiles).toHaveLength(1);
      expect(decodeWords(sprite.tileDataBase64)).toHaveLength(32);
      const tile = decodeWords(sprite.tileDataBase64);
      spriteColors.set(sprite.id, tile[0].toString(16).padStart(2, "0"));
      expect(sprite.paletteLine).toBe(0);
      expect(sprite.hflip).toBe(false);
      expect(sprite.vflip).toBe(false);
      expect(sprite.observations).toBeGreaterThan(0);
      expect(sprite.lastFrame).toBeGreaterThanOrEqual(sprite.firstFrame);
      expect(sprite.x).toBeGreaterThanOrEqual(0);
    }
    expect([...spriteColors.values()].sort()).toEqual(["11", "22", "33"]);
    const redSprite = report.sprites.find((sprite) => spriteColors.get(sprite.id) === "11")!;
    const greenSprite = report.sprites.find((sprite) => spriteColors.get(sprite.id) === "22")!;
    const blueSprite = report.sprites.find((sprite) => spriteColors.get(sprite.id) === "33")!;

    // Сцена 2: slot 0 — анимируемый спрайт, slot 1 — статичный синий.
    expect(secondScene.sprites.map((sprite) => sprite.slot)).toEqual([0, 1]);
    expect(secondScene.sprites[0].spriteId === redSprite.id || secondScene.sprites[0].spriteId === greenSprite.id).toBe(
      true,
    );
    expect(secondScene.sprites[1]).toMatchObject({
      slot: 1,
      spriteId: blueSprite.id,
      x: 100,
      y: 80,
    });

    // Анимация slot 0: цикл из двух кадров с повторами.
    expect(report.animations).toHaveLength(1);
    const animation = report.animations[0];
    expect(animation).toMatchObject({
      id: "anim_001",
      slot: 0,
      loop: true,
      repetitions: expect.any(Number),
    });
    expect(animation.repetitions).toBeGreaterThanOrEqual(2);
    expect(animation.frames).toHaveLength(2);
    expect(new Set(animation.frames.map((frame) => frame.spriteId))).toEqual(new Set([redSprite.id, greenSprite.id]));
    expect(animation.frameCount).toBe(animation.frames.reduce((sum, frame) => sum + frame.durationFrames, 0) * animation.repetitions);
    expect(animation.endFrame - animation.startFrame + 1).toBe(animation.frameCount);

    // Спрайт-лист и PNG-файлы.
    expect(files).toHaveLength(report.scenes.length + 1);
    expect(report.artifacts).toHaveLength(files.length);
    expect(report.spriteSheet.frames).toHaveLength(3);
    expect(new Set(report.spriteSheet.frames.map((frame) => frame.spriteId))).toEqual(
      new Set(report.sprites.map((sprite) => sprite.id)),
    );
    const sheetFile = files.find((file) => file.kind === "sprite-sheet")!;
    expect(sheetFile.path).toBe("sprites/sheet.png");
    const sheetPng = PNG.sync.read(sheetFile.png);
    expect(sheetPng.width).toBe(report.spriteSheet.width);
    expect(sheetPng.height).toBe(report.spriteSheet.height);
    for (const frame of report.spriteSheet.frames) {
      expect(frame.x + frame.width).toBeLessThanOrEqual(report.spriteSheet.width);
      expect(frame.y + frame.height).toBeLessThanOrEqual(report.spriteSheet.height);
    }
    for (const scene of report.scenes) {
      const file = files.find((candidate) => candidate.path === scene.image)!;
      expect(file.kind).toBe("scene");
      expect(file.width).toBe(scene.width);
      expect(file.height).toBe(scene.height);
      const png = PNG.sync.read(file.png);
      expect(png.width).toBe(320);
      expect(png.height).toBe(224);
    }

    // Round-trip JSON, валидация и детерминизм.
    const json = stringifyVdpAssetsReport(report);
    const parsed = parseVdpAssetsReportJson(json);
    expect(computeVdpAssetsReportHash(parsed)).toBe(computeVdpAssetsReportHash(report));
    const again = extractVdpAssetsFromRom(rom, { frames: 14 });
    expect(computeVdpAssetsReportHash(again.report)).toBe(computeVdpAssetsReportHash(report));
    expect(again.files.map((file) => file.sha256)).toEqual(files.map((file) => file.sha256));
  });

  it("keeps a truly static screen as one static scene without animations", () => {
    const rom = buildSyntheticVdpRom({ animate: false, scroll: false, sceneChange: false });
    const { report } = extractVdpAssetsFromRom(rom, { frames: 8 });
    expect(validateVdpAssetsReport(report).success).toBe(true);
    expect(report.scenes).toHaveLength(1);
    const scene = report.scenes[0];
    expect(scene.kind).toBe("static");
    expect(scene.frameDigests).toMatchObject({ static: true, uniqueFrameCount: 1, uniquePaletteCount: 1 });
    expect(scene.scrollObserved.hscroll.changed).toBe(false);
    expect(scene.scrollObserved.vscroll.changed).toBe(false);
    expect(report.summary.staticScenes).toBe(1);
    expect(report.summary.dynamicScenes).toBe(0);
    expect(report.summary.scrollingScenes).toBe(0);
    expect(report.animations).toHaveLength(0);
    expect(report.sprites).toHaveLength(2);
    expect(scene.sprites.map((sprite) => sprite.slot)).toEqual([0, 1]);
    // Плоскости всё ещё oversized -> levels присутствуют, но scrollChanged=false.
    expect(report.levels.length).toBeGreaterThanOrEqual(2);
    for (const level of report.levels) {
      expect(level.scrollChanged).toBe(false);
      expect(level.scrollable).toBe(true);
    }
  });

  it("honors extraction limits and reports truncation warnings", () => {
    const rom = buildSyntheticVdpRom();
    const analysis = extractVdpAssetsFromRom(rom, {
      frames: 14,
      maxScenes: 1,
      maxSpriteFrames: 1,
      maxAnimations: 0,
      maxLevels: 0,
    });
    const { report } = analysis;
    expect(validateVdpAssetsReport(report).success).toBe(true);
    expect(report.scenes).toHaveLength(1);
    expect(report.levels).toHaveLength(0);
    expect(report.animations).toHaveLength(0);
    expect(report.sprites).toHaveLength(1);
    expect(report.warnings.join("\n")).toMatch(/scenes truncated to 1/);
    expect(report.warnings.join("\n")).toMatch(/sprite frames truncated to 1/);
    expect(report.warnings.join("\n")).toMatch(/levels truncated to 0/);
    // При обрезании сцен и спрайтов отчёт остаётся самосогласованным.
    for (const scene of report.scenes) {
      for (const sprite of scene.sprites) {
        expect(report.sprites.some((frame) => frame.id === sprite.spriteId)).toBe(true);
      }
    }
  });

  it("truncates long animations and applies maxAnimationFrames", () => {
    const rom = buildSyntheticVdpRom();
    const trace = runM68kEmulator(rom, {
      maxFrames: 12,
      exceptionMode: "vector",
      maxSteps: 2_000_000,
      hardwareTrace: { includeVdpDeltaData: true, includeRamData: false, ramSnapshots: [] },
    }).hardwareTrace!;
    const analysis = analyzeVdpTraceAssets(trace, { maxAnimationFrames: 2 });
    expect(validateVdpAssetsReport(analysis.report).success).toBe(true);
    for (const animation of analysis.report.animations) {
      expect(animation.frames.length).toBeLessThanOrEqual(2);
    }
  });
});

describe("vdp-assets (10.2): report schema validation", () => {
  it("rejects malformed reports and JSON", () => {
    const rom = buildSyntheticVdpRom();
    const { report } = extractVdpAssetsFromRom(rom, { frames: 12 });
    expect(parseVdpAssetsReportJson(stringifyVdpAssetsReport(report))).toEqual(report);
    expect(() => parseVdpAssetsReportJson("{bad")).toThrow(VdpAssetsValidationError);
    expect(() => parseVdpAssetsReport({ ...report, schemaVersion: 2 })).toThrow(VdpAssetsValidationError);
    expect(validateVdpAssetsReport({ ...report, format: "other" }).success).toBe(false);
    expect(validateVdpAssetsReport({ ...report, extra: true }).success).toBe(false);

    const badSummary = structuredClone(report);
    badSummary.summary.scenes += 1;
    expect(validateVdpAssetsReport(badSummary).success).toBe(false);

    const badScene = structuredClone(report);
    badScene.scenes[0].frameCount += 1;
    expect(validateVdpAssetsReport(badScene).success).toBe(false);

    const badPalette = structuredClone(report);
    badPalette.palettes[0].colors[1].rgb = [0, 0, 0];
    expect(validateVdpAssetsReport(badPalette).success).toBe(false);

    const badTile = structuredClone(report);
    badTile.tileset.tiles[1].dataBase64 = badTile.tileset.tiles[2].dataBase64;
    expect(validateVdpAssetsReport(badTile).success).toBe(false);

    const badWords = structuredClone(report);
    badWords.scenes[0].planes[0].wordsBase64 = Buffer.alloc(8).toString("base64");
    expect(validateVdpAssetsReport(badWords).success).toBe(false);

    const badSpriteSheet = structuredClone(report);
    badSpriteSheet.spriteSheet.frames[0].x = badSpriteSheet.spriteSheet.width + 100;
    expect(validateVdpAssetsReport(badSpriteSheet).success).toBe(false);

    const badAnimation = structuredClone(report);
    if (badAnimation.animations.length > 0) {
      badAnimation.animations[0].frameCount += 1;
      expect(validateVdpAssetsReport(badAnimation).success).toBe(false);
    }

    const duplicateArtifact = structuredClone(report);
    duplicateArtifact.artifacts.push({ ...duplicateArtifact.artifacts[0] });
    duplicateArtifact.summary.artifacts = duplicateArtifact.artifacts.length;
    expect(validateVdpAssetsReport(duplicateArtifact).success).toBe(false);

    const badPath = structuredClone(report);
    badPath.artifacts[0].path = "../escape.png";
    expect(validateVdpAssetsReport(badPath).success).toBe(false);

    expect(() => parseVdpAssetsReport({ ...report, schemaVersion: 3 })).toThrow(/Invalid vdp-assets report/);
  });
});

describe("vdp-assets (10.2): CLI extract-vdp-assets", () => {
  it("saves report and PNG artifacts for a workspace ROM, supports custom output and --trace", () => {
    const ws = makeTmpWorkspace();
    try {
      const rom = buildSyntheticVdpRom();
      const romRel = "roms/vdp.gen";
      const romAbs = path.join(ws.root, romRel);
      fs.writeFileSync(romAbs, rom);
      const env = { ...process.env, WORKSPACE_PATH: ws.root };

      const run = spawnSync(
        process.execPath,
        [distEntry, "extract-vdp-assets", romAbs, "--frames", "12"],
        { cwd: repoRoot, env, encoding: "utf-8" },
      );
      expect(run.status, run.stderr).toBe(0);
      expect(run.stdout).toContain("VDP assets saved:");
      expect(run.stdout).toMatch(/Scenes: \d+/);
      expect(run.stdout).toContain("scene_001");
      const reportPath = path.join(ws.root, "extracted", "vdp", "vdp", "vdp_assets.json");
      expect(fs.existsSync(reportPath)).toBe(true);
      const report = parseVdpAssetsReportJson(fs.readFileSync(reportPath, "utf-8"));
      expect(report.config).toMatchObject({ mode: "emulator", framesRequested: 12 });
      expect(report.scenes.length).toBeGreaterThanOrEqual(2);
      for (const scene of report.scenes) {
        const imagePath = path.join(path.dirname(reportPath), ...scene.image.split("/"));
        expect(fs.existsSync(imagePath)).toBe(true);
        const png = PNG.sync.read(fs.readFileSync(imagePath));
        expect(png.width).toBe(320);
        expect(png.height).toBe(224);
      }
      const sheetPath = path.join(path.dirname(reportPath), "sprites", "sheet.png");
      expect(fs.existsSync(sheetPath)).toBe(true);
      expect(PNG.sync.read(fs.readFileSync(sheetPath)).width).toBe(report.spriteSheet.width);

      // Пользовательский output-path + флаги лимитов.
      const custom = spawnSync(
        process.execPath,
        [distEntry, "extract-vdp-assets", romRel, "extracted/custom/vdp.json", "--frames", "12", "--max-scenes", "1"],
        { cwd: repoRoot, env, encoding: "utf-8" },
      );
      expect(custom.status, custom.stderr).toBe(0);
      const customPath = path.join(ws.root, "extracted", "custom", "vdp.json");
      expect(fs.existsSync(customPath)).toBe(true);
      const customReport = parseVdpAssetsReportJson(fs.readFileSync(customPath, "utf-8"));
      expect(customReport.scenes).toHaveLength(1);
      expect(customReport.config.maxScenes).toBe(1);
      expect(fs.existsSync(path.join(ws.root, "extracted", "custom", "scenes", "scene_001.png"))).toBe(true);

      // --trace: анализ готовой HardwareTrace без запуска эмулятора.
      const trace = runM68kEmulator(rom, {
        maxFrames: 10,
        exceptionMode: "vector",
        maxSteps: 2_000_000,
        hardwareTrace: { includeVdpDeltaData: true, includeRamData: false, ramSnapshots: [] },
      }).hardwareTrace!;
      const traceAbs = path.join(ws.root, "traces", "synthetic-trace.json");
      fs.mkdirSync(path.dirname(traceAbs), { recursive: true });
      fs.writeFileSync(traceAbs, `${JSON.stringify(trace)}\n`);
      const fromTrace = spawnSync(
        process.execPath,
        [distEntry, "extract-vdp-assets", romRel, "extracted/trace/vdp.json", "--trace", "traces/synthetic-trace.json"],
        { cwd: repoRoot, env, encoding: "utf-8" },
      );
      expect(fromTrace.status, fromTrace.stderr).toBe(0);
      expect(fromTrace.stdout).toContain("VDP assets saved:");
      const traceReport = parseVdpAssetsReportJson(
        fs.readFileSync(path.join(ws.root, "extracted", "trace", "vdp.json"), "utf-8"),
      );
      expect(traceReport.config.mode).toBe("trace");
      expect(traceReport.config.framesRequested).toBe(trace.config.frames);
      expect(traceReport.scenes.length).toBeGreaterThanOrEqual(1);
    } finally {
      ws.cleanup();
    }
  });

  it("validates CLI arguments, paths and trace input", () => {
    const ws = makeTmpWorkspace();
    try {
      const rom = buildSyntheticVdpRom();
      const romAbs = path.join(ws.root, "roms", "vdp.gen");
      fs.writeFileSync(romAbs, rom);
      const env = { ...process.env, WORKSPACE_PATH: ws.root };
      const runCli = (args: string[]) =>
        spawnSync(process.execPath, [distEntry, "extract-vdp-assets", ...args], {
          cwd: repoRoot,
          env,
          encoding: "utf-8",
        });

      const missingRom = runCli([]);
      expect(missingRom.status).toBe(1);
      expect(missingRom.stderr).toMatch(/ROM path is required/);

      const escapeOutput = runCli([romAbs, "../escape.json", "--frames", "2"]);
      expect(escapeOutput.status).toBe(1);
      expect(escapeOutput.stderr).toMatch(/inside workspace\/extracted/);

      const unknown = runCli([romAbs, "--frames", "2", "--unknown"]);
      expect(unknown.status).toBe(1);
      expect(unknown.stderr).toMatch(/unknown option --unknown/);

      const badFrames = runCli([romAbs, "--frames", "0"]);
      expect(badFrames.status).toBe(1);
      expect(badFrames.stderr).toMatch(/frames must be an integer/);

      const badRegion = runCli([romAbs, "--region", "mars", "--frames", "2"]);
      expect(badRegion.status).toBe(1);
      expect(badRegion.stderr).toMatch(/--region must be 'ntsc' or 'pal'/);

      const missingTrace = runCli([romAbs, "--trace", "traces/none.json"]);
      expect(missingTrace.status).toBe(1);

      const trace = runM68kEmulator(rom, {
        maxFrames: 4,
        exceptionMode: "vector",
        maxSteps: 1_000_000,
        hardwareTrace: { includeVdpDeltaData: true, includeRamData: false, ramSnapshots: [] },
      }).hardwareTrace!;
      const traceAbs = path.join(ws.root, "traces", "t.json");
      fs.mkdirSync(path.dirname(traceAbs), { recursive: true });
      fs.writeFileSync(traceAbs, JSON.stringify(trace));
      const combined = runCli([romAbs, "--trace", "traces/t.json", "--frames", "4"]);
      expect(combined.status).toBe(1);
      expect(combined.stderr).toMatch(/--frames\/--max-steps cannot be used with --trace/);
      const regionWithTrace = runCli([romAbs, "--trace", "traces/t.json", "--region", "pal"]);
      expect(regionWithTrace.status).toBe(1);
      expect(regionWithTrace.stderr).toMatch(/--region cannot be used with --trace/);
      const badOutputBeforeRom = runCli(["roms/does-not-exist.gen", "../escape.json"]);
      expect(badOutputBeforeRom.status).toBe(1);
      expect(badOutputBeforeRom.stderr).toMatch(/inside workspace\/extracted/);

      const mismatch = runCli([ws.romPath, "--trace", "traces/t.json"]);
      expect(mismatch.status).toBe(1);
      expect(mismatch.stderr).toMatch(/does not match/);

      const badTracePath = path.join(ws.root, "traces", "bad.json");
      fs.writeFileSync(badTracePath, "{not json");
      const badTrace = runCli([romAbs, "--trace", "traces/bad.json"]);
      expect(badTrace.status).toBe(1);
      expect(badTrace.stderr).toMatch(/Invalid HardwareTrace|JSON parse/);
    } finally {
      ws.cleanup();
    }
  });
});

const duneAvailable = fs.existsSync(DUNE_PATH);

describe.skipIf(!duneAvailable)("vdp-assets (10.2): local Dune integration", () => {
  it("extracts a validated report from a real Dune VDP trace", () => {
    const trace = runDuneTrace(120);
    const analysis = analyzeVdpTraceAssets(trace);
    const { report, files } = analysis;
    expect(validateVdpAssetsReport(report)).toEqual({ success: true, report });
    expect(report.config).toMatchObject({ mode: "trace", region: "ntsc" });
    expect(report.scenes.length).toBeGreaterThanOrEqual(1);
    expect(report.palettes.length).toBeGreaterThanOrEqual(4);
    expect(report.artifacts).toHaveLength(files.length);
    for (const scene of report.scenes) {
      expect(scene.width).toBe(320);
      expect(scene.height).toBe(224);
      const file = files.find((candidate) => candidate.path === scene.image)!;
      const png = PNG.sync.read(file.png);
      expect(png.width).toBe(320);
      expect(png.height).toBe(224);
    }
    const again = analyzeVdpTraceAssets(trace);
    expect(computeVdpAssetsReportHash(again.report)).toBe(computeVdpAssetsReportHash(report));
    expect(again.files.map((file) => file.sha256)).toEqual(files.map((file) => file.sha256));
  });
});
