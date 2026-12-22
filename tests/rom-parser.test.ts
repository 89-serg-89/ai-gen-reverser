import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { RomParserTool } from "@ai-gen-reverser/extractor/tools/rom-parser-tool.js";
import {
  makeTmpWorkspace,
  buildFixtureRom,
  ENTRY_POINT,
  EXPECTED_CHECKSUM,
  ROM_SIZE,
  DUNE_PATH,
  REPO_WORKSPACE,
} from "./helpers/fixture-rom.js";

const tool = new RomParserTool();

describe("RomParserTool (фикстура)", () => {
  let ws: ReturnType<typeof makeTmpWorkspace>;
  let prev: string | undefined;
  beforeEach(() => {
    ws = makeTmpWorkspace();
    prev = process.env.WORKSPACE_PATH;
    process.env.WORKSPACE_PATH = ws.root;
  });
  afterEach(() => {
    ws.cleanup();
    prev === undefined ? delete process.env.WORKSPACE_PATH : (process.env.WORKSPACE_PATH = prev);
  });

  it("парсит заголовок и валидную чексумму", async () => {
    const res = await tool.execute({ romPath: ws.romPath });
    expect(res.success).toBe(true);
    const info = res.data as any;
    expect(info.consoleName).toBe("SEGA GENESIS");
    expect(info.copyright).toBe("(C)TEST 2026.DEC");
    expect(info.domesticName).toBe("TEST ROM (DOMESTIC)");
    expect(info.overseasName).toBe("TEST ROM (OVERSEAS)");
    expect(info.productType).toBe("GM 00000000-00");
    expect(info.region).toBe("JUE");
    expect(info.romStart).toBe(0);
    expect(info.romEnd).toBe(ROM_SIZE - 1);
    expect(info.ramStart).toBe(0xff0000);
    expect(info.ramEnd).toBe(0xffffff);
    expect(info.entryPoint).toBe(ENTRY_POINT);
    expect(info.initialStackPointer).toBe(0x00fffffc);
    expect(info.fileSize).toBe(ROM_SIZE);
    expect(info.checksum).toBe(EXPECTED_CHECKSUM);
    expect(info.calculatedChecksum).toBe(EXPECTED_CHECKSUM);
    expect(info.isValid).toBe(true);
    expect(info.warnings).toHaveLength(0);
  });

  it("ловит испорченную чексумму", async () => {
    const bad = buildFixtureRom();
    bad[0x301] = 0xff;
    fs.writeFileSync(ws.romPath, bad);
    const info = (await tool.execute({ romPath: ws.romPath })).data as any;
    expect(info.isValid).toBe(false);
    expect(info.calculatedChecksum).toBe(0x0de5);
    expect(info.warnings.length).toBeGreaterThan(0);
  });

  it("нечётный хвост: последний байт — старший байт слова", async () => {
    fs.writeFileSync(ws.romPath, Buffer.concat([buildFixtureRom(), Buffer.from([0xab])]));
    const info = (await tool.execute({ romPath: ws.romPath })).data as any;
    expect(info.calculatedChecksum).toBe(0xb7e6);
  });

  it("ошибка на слишком маленьком файле", async () => {
    fs.writeFileSync(ws.romPath, Buffer.alloc(0x100));
    expect((await tool.execute({ romPath: ws.romPath })).success).toBe(false);
  });

  it("запрещает путь вне workspace", async () => {
    const res = await tool.execute({ romPath: "/etc/passwd" });
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/workspace/);
  });

  it("ошибка на несуществующем файле", async () => {
    expect((await tool.execute({ romPath: path.join(ws.root, "roms", "nope.gen") })).success).toBe(false);
  });

  it.each([0x1b0, 0x1f0])("отклоняет усечённый заголовок длиной 0x%x", async (size) => {
    fs.writeFileSync(ws.romPath, Buffer.alloc(size));
    const res = await tool.execute({ romPath: ws.romPath });
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/too small/i);
  });

  it("предупреждает об отсутствии SEGA и пустом region", async () => {
    const rom = buildFixtureRom();
    rom.write("NOT A GENESIS   ", 0x100, 16, "ascii");
    rom.fill(0, 0x1f0, 0x1f4);
    fs.writeFileSync(ws.romPath, rom);
    const info = (await tool.execute({ romPath: ws.romPath })).data as any;
    expect(info.consoleName).toBe("NOT A GENESIS");
    expect(info.region).toBe("");
    expect(info.warnings.some((w: string) => /SEGA/.test(w))).toBe(true);
    expect(info.warnings.some((w: string) => /Region/.test(w))).toBe(true);
  });

  it("предупреждает о нечётной точке входа, выходе за ROM и несовпадении romEnd", async () => {
    const odd = buildFixtureRom();
    odd.writeUInt32BE(0x201, 0x4);
    fs.writeFileSync(ws.romPath, odd);
    let info = (await tool.execute({ romPath: ws.romPath })).data as any;
    expect(info.warnings.some((w: string) => /нечётн/i.test(w))).toBe(true);

    const outOfBounds = buildFixtureRom();
    outOfBounds.writeUInt32BE(ROM_SIZE, 0x4);
    fs.writeFileSync(ws.romPath, outOfBounds);
    info = (await tool.execute({ romPath: ws.romPath })).data as any;
    expect(info.warnings.some((w: string) => /за пределами ROM/i.test(w))).toBe(true);

    const badRomEnd = buildFixtureRom();
    badRomEnd.writeUInt32BE(ROM_SIZE - 2, 0x1a4);
    fs.writeFileSync(ws.romPath, badRomEnd);
    info = (await tool.execute({ romPath: ws.romPath })).data as any;
    expect(info.warnings.some((w: string) => /ROM end/i.test(w))).toBe(true);
  });
});

// ROADMAP: unit-тесты на dune.gen — включаются автоматически при наличии файла
describe.skipIf(!fs.existsSync(DUNE_PATH))("RomParserTool на dune.gen", () => {
  beforeEach(() => {
    process.env.WORKSPACE_PATH = REPO_WORKSPACE;
  });
  it("заголовок Dune читается", async () => {
    const res = await tool.execute({ romPath: DUNE_PATH });
    expect(res.success).toBe(true);
    const info = res.data as any;
    expect(info.consoleName.toUpperCase()).toContain("SEGA");
    expect(info.name.toUpperCase()).toContain("DUNE");
    console.log(
      `dune.gen: stored=0x${info.checksum.toString(16)} calc=0x${info.calculatedChecksum.toString(16)} valid=${info.isValid}`,
    );
  });
});
