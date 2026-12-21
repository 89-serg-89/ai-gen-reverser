import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  Z80_RAM_BASE,
  analyzeZ80Entry,
  analyzeZ80HardwareAccess,
  detectSoundDriver,
  findCopyReferencedDrivers,
  findZ80EntrySignatures,
  inferDriverSizeFromRom,
} from "../src/core/sound.js";
import { SoundDriverDetectorTool } from "../src/tools/sound-driver-detector-tool.js";
import { DUNE_PATH, REPO_WORKSPACE, buildFixtureRom, makeTmpWorkspace } from "./helpers/fixture-rom.js";

const tool = new SoundDriverDetectorTool();
let ws: ReturnType<typeof makeTmpWorkspace>;
let prev: string | undefined;

function buildDriverImage(
  options: { stackPointer?: number; tag?: "GEMS" | "SMPS"; firmware?: number[] } = {},
): Buffer {
  const image = Buffer.alloc(0x100, 0x00);
  const sp = options.stackPointer ?? 0x1b20;
  Buffer.from([0xf3, 0xed, 0x56, 0x31, sp & 0xff, (sp >> 8) & 0xff, 0xc3, 0xc3, 0x08]).copy(image, 0);
  // Обращения к YM2612 (0x4000) и PSG (0x7F11), характерные для звуковых драйверов.
  Buffer.from([0x21, 0x00, 0x40, 0x32, 0x00, 0x40, 0x21, 0x11, 0x7f, 0x32, 0x11, 0x7f]).copy(image, 0x20);
  if (options.tag) Buffer.from(options.tag, "ascii").copy(image, 0x60);
  if (options.firmware) Buffer.from(options.firmware).copy(image, 0x80);
  return image;
}

function writeDriver(
  offset: number,
  image: Buffer,
  copyRoutineAt?: number,
): void {
  const rom = fs.readFileSync(ws.romPath);
  image.copy(rom, offset);
  if (copyRoutineAt !== undefined) {
    // 68k: LEA driver.l,A0; LEA end.l,A1; ... LEA $A00000,A1
    const end = offset + image.length;
    const routine = Buffer.alloc(36, 0);
    routine[0] = 0x41;
    routine[1] = 0xf9;
    routine.writeUInt32BE(offset, 2);
    routine[6] = 0x43;
    routine[7] = 0xf9;
    routine.writeUInt32BE(end, 8);
    routine[12] = 0x43;
    routine[13] = 0xf9;
    routine.writeUInt32BE(Z80_RAM_BASE, 14);
    routine[18] = 0x33;
    routine[19] = 0xfc;
    routine.writeUInt16BE(0x0100, 20);
    routine[22] = 0x00;
    routine[23] = 0xa1;
    routine[24] = 0x11;
    routine[25] = 0x00;
    routine.copy(rom, copyRoutineAt);
  }
  fs.writeFileSync(ws.romPath, rom);
}

beforeEach(() => {
  ws = makeTmpWorkspace();
  prev = process.env.WORKSPACE_PATH;
  process.env.WORKSPACE_PATH = ws.root;
});

afterEach(() => {
  ws.cleanup();
  prev === undefined ? delete process.env.WORKSPACE_PATH : (process.env.WORKSPACE_PATH = prev);
});

describe("core/sound: Z80-детектор", () => {
  it("разбирает заголовок DI; IM 1; LD SP; JP и обращения к портам", () => {
    const image = buildDriverImage();
    const entry = analyzeZ80Entry(image);
    expect(entry).toMatchObject({
      entrySignature: true,
      di: true,
      im1: true,
      stackPointer: 0x1b20,
      jumpTarget: 0x08c3,
    });
    const access = analyzeZ80HardwareAccess(image);
    expect(access.ym2612References).toBeGreaterThanOrEqual(2);
    expect(access.psgReferences).toBeGreaterThanOrEqual(2);
    expect(access.ports).toEqual([0x4000, 0x7f11]);
  });

  it("находит заголовок Z80-драйвера в ROM и выводит размер по 68k-копировщику", () => {
    const image = buildDriverImage();
    writeDriver(0x3000, image, 0x1200);
    const rom = fs.readFileSync(ws.romPath);
    expect(findZ80EntrySignatures(rom)).toContain(0x3000);
    expect(inferDriverSizeFromRom(rom, 0x3000)).toBe(0x100);
    const refs = findCopyReferencedDrivers(rom);
    expect(refs).toContainEqual({ address: 0x3000, size: 0x100 });
  });

  it("явный адрес: определяет GEMS и сохраняет entry/stack/hardware", () => {
    writeDriver(0x3000, buildDriverImage());
    const rom = fs.readFileSync(ws.romPath);
    const detection = detectSoundDriver(rom, { address: 0x3000, size: 0x100, hint: "GEMS" });
    expect(detection.mode).toBe("explicit-address");
    expect(detection.driver).toBe("GEMS");
    expect(detection.confidence).toBe("high");
    expect(detection.romAddressHex).toBe("0x003000");
    expect(detection.size).toBe(0x100);
    expect(detection.entryOffset).toBe(0x08c3);
    expect(detection.stackPointer).toBe(0x1b20);
    expect(detection.evidence.some((line) => line.includes("game config hint: GEMS"))).toBe(true);
  });

  it("авто-поиск выбирает GEMS-кандидат по заголовку и 68k-ссылки", () => {
    writeDriver(0x3000, buildDriverImage(), 0x1200);
    const rom = fs.readFileSync(ws.romPath);
    const detection = detectSoundDriver(rom);
    expect(detection.mode).toBe("auto-discovery");
    expect(detection.driver).toBe("GEMS");
    expect(detection.confidence).toBe("medium");
    expect(detection.romAddress).toBe(0x3000);
    expect(detection.size).toBe(0x100);
    expect(detection.candidates[0].discoveredBy).toEqual(
      expect.arrayContaining(["z80-entry-signature", "m68k-copy-routine"]),
    );
  });

  it("различает SMPS (SP в 0x1Fxx / ASCII SMPS), custom и unknown", () => {
    writeDriver(0x3000, buildDriverImage({ stackPointer: 0x1f00 }));
    const smps = detectSoundDriver(fs.readFileSync(ws.romPath), { address: 0x3000, size: 0x100 });
    expect(smps.driver).toBe("SMPS");
    expect(smps.confidence).toBe("medium");

    writeDriver(0x3000, buildDriverImage({ stackPointer: 0x1d00 }));
    const custom = detectSoundDriver(fs.readFileSync(ws.romPath), { address: 0x3000, size: 0x100 });
    expect(custom.driver).toBe("custom");
    expect(custom.confidence).toBe("medium");

    // Чистая фикстура без Z80-драйвера.
    expect(detectSoundDriver(buildFixtureRom()).driver).toBe("unknown");
  });

  it("распознаёт сжатый Kosinski SMPS-драйвер без IM 1 (DI...DI; LD SP; без JP)", () => {
    // Минимальный валидный Kosinski-поток из 8 литералов + терминатор.
    const driver = Buffer.from([0xf3, 0xf3, 0xf3, 0xf3, 0x31, 0xfc, 0x1f, 0x00]);
    // descriptor: биты 0..7 = 1 (литералы), бит 8 = 0, бит 9 = 1 (separate match) => 0x02FF.
    const stream = Buffer.concat([Buffer.from([0xff, 0x02]), driver, Buffer.from([0x00, 0x00, 0x00])]);
    writeDriver(0x3000, stream, 0x1200);
    const rom = fs.readFileSync(ws.romPath);

    const entry = analyzeZ80Entry(driver);
    expect(entry).toMatchObject({ entrySignature: true, di: true, im1: false, stackPointer: 0x1ffc });
    expect(entry.jumpTarget).toBeUndefined();

    expect(findCopyReferencedDrivers(rom)).toContainEqual({ address: 0x3000, size: stream.length });
    const detection = detectSoundDriver(rom, { hint: "SMPS" });
    expect(detection.mode).toBe("auto-discovery");
    expect(detection.romAddress).toBe(0x3000);
    expect(detection.size).toBe(stream.length);
    expect(detection.driver).toBe("SMPS");
    expect(detection.confidence).toBe("high");
    expect(detection.stackPointer).toBe(0x1ffc);
    expect(detection.evidence.some((line) => line.includes("Kosinski-compressed Z80 image"))).toBe(true);
  });

  it("ASCII-тег GEMS/SMPS даёт высокую уверенность", () => {
    writeDriver(0x3000, buildDriverImage({ stackPointer: 0x1d00, tag: "SMPS" }));
    const smps = detectSoundDriver(fs.readFileSync(ws.romPath), { address: 0x3000, size: 0x100 });
    expect(smps.driver).toBe("SMPS");
    expect(smps.confidence).toBe("high");

    writeDriver(0x3000, buildDriverImage({ stackPointer: 0x1d00, tag: "GEMS" }));
    const gems = detectSoundDriver(fs.readFileSync(ws.romPath), { address: 0x3000, size: 0x100 });
    expect(gems.driver).toBe("GEMS");
    expect(gems.confidence).toBe("high");
  });

  it("подсказка конфига не скрывает конфликт с ROM-сигнатурой", () => {
    writeDriver(0x3000, buildDriverImage());
    const detection = detectSoundDriver(fs.readFileSync(ws.romPath), {
      address: 0x3000,
      size: 0x100,
      hint: "SMPS",
    });
    expect(detection.driver).toBe("GEMS");
    expect(detection.confidence).toBe("low");
    expect(detection.hint).toBe("SMPS");
    expect(detection.hintConflict).toBe(true);
    expect(detection.evidence.some((line) => line.includes("conflicts"))).toBe(true);
  });

  it("unknown/custom + подсказка конфига даёт medium", () => {
    writeDriver(0x3000, buildDriverImage({ stackPointer: 0x1d00 }));
    const custom = detectSoundDriver(fs.readFileSync(ws.romPath), {
      address: 0x3000,
      size: 0x100,
      hint: "GEMS",
    });
    expect(custom.driver).toBe("GEMS");
    expect(custom.confidence).toBe("medium");
    expect(custom.hintConflict).toBe(false);
    expect(custom.evidence.some((line) => line.includes("no conflicting ROM signature"))).toBe(true);
  });

  it("подсказка участвует в ранжировании кандидатов авто-поиска", () => {
    writeDriver(0x3000, buildDriverImage());
    writeDriver(0x4000, buildDriverImage({ stackPointer: 0x1f00 }));
    const rom = fs.readFileSync(ws.romPath);

    const withoutHint = detectSoundDriver(rom);
    expect(withoutHint.romAddress).toBe(0x3000);
    expect(withoutHint.driver).toBe("GEMS");

    const withSmpsHint = detectSoundDriver(rom, { hint: "SMPS" });
    expect(withSmpsHint.romAddress).toBe(0x4000);
    expect(withSmpsHint.driver).toBe("SMPS");
    expect(withSmpsHint.hintConflict).toBe(false);

    const withGemsHint = detectSoundDriver(rom, { hint: "GEMS" });
    expect(withGemsHint.romAddress).toBe(0x3000);
    expect(withGemsHint.driver).toBe("GEMS");
  });

  it("явный адрес без size выводит размер по 68k-копировщику и помечает sizeInferred", () => {
    writeDriver(0x3000, buildDriverImage(), 0x1200);
    const detection = detectSoundDriver(fs.readFileSync(ws.romPath), { address: 0x3000 });
    expect(detection.size).toBe(0x100);
    expect(detection.candidates[0].sizeInferred).toBe(true);
    expect(detection.evidence.some((line) => line.includes("size inferred"))).toBe(true);
  });

  it("распознаёт PC-relative LEA, MOVEA.L/MOVEA.W #imm и не путает ASCII GEMS с драйвером", () => {
    // MOVEA.L #$3000,A0; LEA end(pc),A1; LEA $A00000,A2
    writeDriver(0x3000, buildDriverImage());
    const rom = fs.readFileSync(ws.romPath);
    const end = 0x3100;
    const routine = Buffer.alloc(32, 0);
    const at = 0x1200;
    routine[0] = 0x20; // MOVEA.L #imm,A0
    routine[1] = 0x7c;
    routine.writeUInt32BE(0x3000, 2);
    routine[6] = 0x43; // LEA (d16,PC),A1
    routine[7] = 0xfa;
    routine.writeInt16BE(end - (at + 6 + 4), 8);
    routine[10] = 0x45; // LEA $A00000,A2
    routine[11] = 0xf9;
    routine.writeUInt32BE(Z80_RAM_BASE, 12);
    routine.copy(rom, at);
    fs.writeFileSync(ws.romPath, rom);

    expect(inferDriverSizeFromRom(rom, 0x3000)).toBe(0x100);
    expect(findCopyReferencedDrivers(rom)).toContainEqual({ address: 0x3000, size: 0x100 });

    // MOVEA.W #imm,An: src 0x3000 и end 0x3100 помещаются в знаковое 16-битное.
    const romWord = buildFixtureRom();
    buildDriverImage().copy(romWord, 0x3000);
    Buffer.from([0x30, 0x7c, 0x30, 0x00, 0x32, 0x7c, 0x31, 0x00]).copy(romWord, 0x1200);
    expect(inferDriverSizeFromRom(romWord, 0x3000)).toBe(0x100);

    // Строка "GEMS" в данных без Z80-входа не должна давать GEMS.
    const asciiRom = buildFixtureRom();
    Buffer.from("GEMS", "ascii").copy(asciiRom, 0x3000);
    expect(detectSoundDriver(asciiRom).driver).toBe("unknown");
  });

  it("валидирует address/size", () => {
    const rom = fs.readFileSync(ws.romPath);
    expect(() => detectSoundDriver(rom, { size: 0x100 })).toThrow(/address is required/);
    expect(() => detectSoundDriver(rom, { address: rom.length + 1 })).toThrow(/out of bounds/);
    expect(() => detectSoundDriver(rom, { address: 0x3000, size: 0x2001 })).toThrow(/size/);
    expect(() => detectSoundDriver(rom, { address: rom.length - 0x40, size: 0x100 })).toThrow(/out of bounds/);
  });
});

describe("SoundDriverDetectorTool", () => {
  it("пишет JSON-отчёт в extracted и возвращает данные детекции", async () => {
    writeDriver(0x3000, buildDriverImage(), 0x1200);
    const res = await tool.execute({
      romPath: ws.romPath,
      driverHint: "GEMS",
      outputPath: "extracted/test/sounds/driver.json",
    });
    expect(res.success).toBe(true);
    const data = res.data as any;
    expect(data.driver).toBe("GEMS");
    expect(data.confidence).toBe("high");
    expect(data.romAddress).toBe("0x003000");
    expect(data.size).toBe(0x100);
    expect(data.entryOffset).toBe(0x08c3);
    expect(data.stackPointer).toBe(0x1b20);
    expect(data.savedPath).toBe(path.join(ws.root, "extracted", "test", "sounds", "driver.json"));

    const doc = JSON.parse(fs.readFileSync(data.savedPath, "utf-8"));
    expect(doc.source.z80RamWindow).toBe("0xA00000-0xA01FFF");
    expect(doc.driver).toBe("GEMS");
    expect(doc.image).toMatchObject({
      romAddress: "0x003000",
      size: 0x100,
      entryOffset: "0x08C3",
      stackPointer: "0x1B20",
    });
  });

  it("защищает outputPath от symlink-escape и фиксирует конфликт подсказки", async () => {
    writeDriver(0x3000, buildDriverImage());
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "agr-sound-outside-"));
    const extracted = path.join(ws.root, "extracted");
    fs.mkdirSync(extracted, { recursive: true });
    const link = path.join(extracted, "link");
    try {
      fs.symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
      const escape = await tool.execute({
        romPath: ws.romPath,
        address: "0x3000",
        size: 0x100,
        outputPath: "extracted/link/driver.json",
      });
      expect(escape.success).toBe(false);
      expect(escape.error).toMatch(/symlink/);
    } finally {
      try {
        fs.unlinkSync(link);
      } catch {
        // ignore
      }
      fs.rmSync(outside, { recursive: true, force: true });
    }

    const conflict = await tool.execute({ romPath: ws.romPath, address: "0x3000", size: 0x100, driverHint: "SMPS" });
    expect(conflict.success).toBe(true);
    const data = conflict.data as any;
    expect(data.driver).toBe("GEMS");
    expect(data.confidence).toBe("low");
    expect(data.hint).toBe("SMPS");
    expect(data.hintConflict).toBe(true);
  });

  it("работает с явным адресом/размером без записи файла", async () => {
    writeDriver(0x3000, buildDriverImage({ stackPointer: 0x1f00 }));
    const res = await tool.execute({ romPath: ws.romPath, address: "0x3000", size: 0x100, driverHint: "SMPS" });
    expect(res.success).toBe(true);
    const data = res.data as any;
    expect(data.driver).toBe("SMPS");
    expect(data.confidence).toBe("high");
    expect(data.savedPath).toBeNull();
  });

  it("отклоняет outputPath вне extracted, путь ROM вне workspace и невалидные аргументы", async () => {
    writeDriver(0x3000, buildDriverImage());
    const outside = await tool.execute({
      romPath: ws.romPath,
      address: "0x3000",
      size: 0x100,
      outputPath: "roms/driver.json",
    });
    expect(outside.success).toBe(false);
    expect(outside.error).toMatch(/extracted/);

    const otherDir = fs.mkdtempSync(path.join(os.tmpdir(), "agr-outside-"));
    const outsideRom = path.join(otherDir, "outside.gen");
    fs.writeFileSync(outsideRom, fs.readFileSync(ws.romPath));
    try {
      const res = await tool.execute({ romPath: outsideRom, address: "0x3000", size: 0x100 });
      expect(res.success).toBe(false);
      expect(res.error).toMatch(/workspace/);
    } finally {
      fs.rmSync(otherDir, { recursive: true, force: true });
    }

    const badHint = await tool.execute({ romPath: ws.romPath, address: "0x3000", driverHint: "FOO" });
    expect(badHint.success).toBe(false);
    expect(badHint.error).toMatch(/driverHint/);

    const badSize = await tool.execute({ romPath: ws.romPath, address: "0x3000", size: 0x3000 });
    expect(badSize.success).toBe(false);
    expect(badSize.error).toMatch(/size/);
  });
});

describe.skipIf(!fs.existsSync(DUNE_PATH))("SoundDriverDetectorTool на dune.gen", () => {
  beforeEach(() => {
    process.env.WORKSPACE_PATH = REPO_WORKSPACE;
  });

  it("находит GEMS Z80-драйвер Dune в 0x002952 (6282 байт)", async () => {
    const res = await tool.execute({ romPath: DUNE_PATH, driverHint: "GEMS" });
    expect(res.success).toBe(true);
    const data = res.data as any;
    expect(data.driver).toBe("GEMS");
    expect(data.romAddress).toBe("0x002952");
    expect(data.size).toBe(6282);
    expect(data.entryOffset).toBe(0x08c3);
    expect(data.stackPointer).toBe(0x1b20);
  });
});
