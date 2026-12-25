import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { EmulatorStateTool } from "@ai-gen-reverser/extractor/tools/emulator-state-tool.js";
import { makeTmpWorkspace } from "./helpers/fixture-rom.js";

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

function writeRom(words: number[], extra: Record<number, Buffer> = {}): string {
  const rom = Buffer.alloc(0x1000);
  rom.writeUInt32BE(0x00fffffc, 0);
  rom.writeUInt32BE(0x200, 4);
  words.forEach((word, i) => rom.writeUInt16BE(word & 0xffff, 0x200 + i * 2));
  for (const [address, data] of Object.entries(extra)) data.copy(rom, Number(address));
  const romPath = path.join(ws.root, "roms", "emulate.gen");
  fs.writeFileSync(romPath, rom);
  return romPath;
}

describe("EmulatorStateTool", () => {
  it("эмулирует фикстуру ROM (nop; moveq #0,d0; rts) и возвращает финальное состояние", async () => {
    const tool = new EmulatorStateTool();
    expect(tool.name).toBe("emulate_m68k");
    const result = await tool.execute({ romPath: ws.romPath });
    expect(result.success).toBe(true);
    const data = result.data as {
      entryPoint: string;
      stopReason: string;
      halted: boolean;
      steps: number;
      cycles: number;
      stopAddress: string;
      registers: { pc: string; sp: string; d: string[]; a: string[]; flags: Record<string, boolean> };
      trace: Array<{ instruction: string }>;
      warnings: string[];
      savedPath: string | null;
    };
    expect(data.entryPoint).toBe("0x000200");
    expect(data.stopReason).toBe("returned");
    expect(data.halted).toBe(true);
    expect(data.steps).toBe(3);
    expect(data.cycles).toBe(24);
    expect(data.stopAddress).toBe("0x000204");
    expect(data.registers.pc).toBe("0x000000");
    expect(data.registers.sp).toBe("0xFFFFFC");
    expect(data.registers.d[0]).toBe("0x00000000");
    expect(data.registers.flags.z).toBe(true);
    expect(data.trace.map((t) => t.instruction)).toEqual(["nop", "moveq #0x00, d0", "rts"]);
    expect(data.warnings.some((w) => w.includes("approximate"))).toBe(true);
    expect(data.savedPath).toBeNull();
  });

  it("поддерживает address, registers, initialMemory, maxSteps и сохраняет JSON в extracted", async () => {
    // 0x200: move.l 0x00FF0010,d0; add.l d3,d0; move.l d0,0x00FF0020; rts
    const romPath = writeRom([
      0x2039, 0x00ff, 0x0010,
      0xd083, // add.l d3,d0
      0x23c0, 0x00ff, 0x0020,
      0x4e75,
    ]);
    const tool = new EmulatorStateTool();
    const result = await tool.execute({
      romPath,
      address: "0x200",
      registers: { d3: "0x10" },
      initialMemory: [{ address: "0x00FF0010", value: "0x12345678", size: 4 }],
      outputPath: "extracted/test-game/logic/emulator_state.json",
    });
    expect(result.success).toBe(true);
    const data = result.data as {
      stopReason: string;
      registers: { d: string[] };
      memoryWrites: Array<{ address: string; size: number; value: string }>;
      savedPath: string;
    };
    expect(data.stopReason).toBe("returned");
    expect(data.registers.d[0]).toBe("0x12345688");
    expect(data.registers.d[3]).toBe("0x00000010");
    expect(data.memoryWrites.some((w) => w.address === "0xFF0020" && w.value === "0x12345688" && w.size === 4)).toBe(
      true,
    );
    expect(data.savedPath).toBe(path.join(ws.root, "extracted", "test-game", "logic", "emulator_state.json"));
    const saved = JSON.parse(fs.readFileSync(data.savedPath, "utf-8")) as { stopReason: string; registers: { d: string[] } };
    expect(saved.stopReason).toBe("returned");
    expect(saved.registers.d[0]).toBe("0x12345688");
  });

  it("логирует I/O-обращения и останавливается по maxSteps/maxCycles", async () => {
    // move.w #0x8004,0x00C00004; move.b 0x00A10003,d0; bra.s -2
    const romPath = writeRom([
      0x33fc, 0x8004, 0x00c0, 0x0004,
      0x1039, 0x00a1, 0x0003,
      0x60fe,
    ]);
    const tool = new EmulatorStateTool();
    const result = await tool.execute({ romPath, maxSteps: 5, traceLimit: 3 });
    expect(result.success).toBe(true);
    const data = result.data as {
      stopReason: string;
      halted: boolean;
      steps: number;
      ioReads: Array<{ address: string; size: number; count: number }>;
      ioWrites: Array<{ address: string; size: number; count: number }>;
      trace: Array<{ instruction: string }>;
    };
    expect(data.stopReason).toBe("step-limit");
    expect(data.halted).toBe(false);
    expect(data.steps).toBe(5);
    expect(data.ioWrites).toEqual([{ address: "0xC00004", size: 2, count: 1 }]);
    expect(data.ioReads).toEqual([{ address: "0xA10003", size: 1, count: 1 }]);
    expect(data.trace).toHaveLength(3);
    expect(data.trace[2].instruction).toContain("bra.s");

    const byCycles = await tool.execute({ romPath, maxSteps: 100, maxCycles: 10 });
    expect(byCycles.success).toBe(true);
    expect((byCycles.data as { stopReason: string }).stopReason).toBe("cycle-limit");
  });

  it("валидирует аргументы и запрещает outputPath вне extracted", async () => {
    const tool = new EmulatorStateTool();
    const missing = await tool.execute({});
    expect(missing.success).toBe(false);
    expect(missing.error).toMatch(/romPath is required/);

    const badAddress = await tool.execute({ romPath: ws.romPath, address: "zzz" });
    expect(badAddress.success).toBe(false);

    const badSteps = await tool.execute({ romPath: ws.romPath, maxSteps: 0 });
    expect(badSteps.success).toBe(false);
    expect(badSteps.error).toMatch(/maxSteps/);

    const badRegister = await tool.execute({ romPath: ws.romPath, registers: { x9: 1 } });
    expect(badRegister.success).toBe(false);
    expect(badRegister.error).toMatch(/Unknown register/);

    const badMemory = await tool.execute({ romPath: ws.romPath, initialMemory: [{ address: 0, value: 1, size: 3 }] });
    expect(badMemory.success).toBe(false);
    expect(badMemory.error).toMatch(/size must be 1, 2 or 4/);

    const badOutput = await tool.execute({
      romPath: ws.romPath,
      outputPath: "extracted/../outside.json",
    });
    expect(badOutput.success).toBe(false);
    expect(badOutput.error).toMatch(/outputPath/);

    const missingRom = await tool.execute({ romPath: path.join(ws.root, "roms", "missing.gen") });
    expect(missingRom.success).toBe(false);
    expect(missingRom.error).toMatch(/not found/);
  });

  it("12.3: принимает структурированные inputFrames, includeSramMemory и регион PAL", async () => {
    const header = Buffer.alloc(0x0c);
    header.write("RA", 0, "ascii");
    header[2] = 0xe0;
    header[3] = 0x20;
    header.writeUInt32BE(0x200000, 4);
    header.writeUInt32BE(0x203fff, 8);
    // move.b ($00A10003).l, d0; rts
    const romPath = writeRom([0x1039, 0x00a1, 0x0003, 0x4e75], { [0x1b0]: header });
    const tool = new EmulatorStateTool();
    const result = await tool.execute({
      romPath,
      maxSteps: 10,
      inputFrames: [{ controller1: { inputMask: 0x10, type: "6-button" } }],
      includeSramMemory: true,
      vdpRegion: "pal",
      hardwareTrace: true,
    });
    expect(result.success).toBe(true);
    const data = result.data as {
      stopReason: string;
      registers: { d: string[] };
      sramMemory?: { startAddress: number; endAddress: number; type: string; sha256: string };
      vdp: { region: string; cyclesPerFrame: number };
      hardwareTrace?: { input: { changes: Array<{ frame: number; values: number[] }> } };
    };
    expect(data.stopReason).toBe("returned");
    expect(data.registers.d[0]).toBe("0x0000007F"); // TH=1: кнопка A не видна в ?1CBRLDU
    expect(data.sramMemory).toMatchObject({ startAddress: 0x200000, endAddress: 0x203fff, type: "both" });
    expect(data.vdp.region).toBe("pal");
    expect(data.vdp.cyclesPerFrame).toBe(152744);
    expect(data.hardwareTrace?.input.changes[0]).toEqual({ frame: 0, values: [0x7f, 0, 0] });

    const badMask = await tool.execute({ romPath, inputFrames: [{ controller1: { inputMask: 5000 } }] });
    expect(badMask.success).toBe(false);
    expect(badMask.error).toMatch(/inputMask/);
    const badType = await tool.execute({
      romPath,
      inputFrames: [{ controller1: { inputMask: 0, type: "nope" } }],
    });
    expect(badType.success).toBe(false);
    expect(badType.error).toMatch(/type/);
    const badSramFlag = await tool.execute({ romPath, includeSramMemory: "yes" });
    expect(badSramFlag.success).toBe(false);
    expect(badSramFlag.error).toMatch(/includeSramMemory/);
  });
});

describe("EmulatorStateTool: MC68000 vector mode (step 9.2)", () => {
  it("passes exceptionMode=vector and exposes exceptions/ssp", async () => {
    const rom = Buffer.alloc(0x1000);
    rom.writeUInt32BE(0x00fffffc, 0);
    rom.writeUInt32BE(0x200, 4);
    rom.writeUInt32BE(0x300, 10 * 4); // LINE-A -> vector 10
    rom.writeUInt16BE(0xa000, 0x200);
    rom.writeUInt16BE(0x4e73, 0x300); // RTE
    const romPath = path.join(ws.root, "roms", "vector.gen");
    fs.writeFileSync(romPath, rom);

    const tool = new EmulatorStateTool();
    const result = await tool.execute({
      romPath,
      maxSteps: 1,
      exceptionMode: "vector",
      registers: { sr: "0x2700", ssp: "0x00fffffc" },
    });
    expect(result.success).toBe(true);
    const data = result.data as {
      stopReason: string;
      registers: { pc: string; ssp: string };
      exceptions: Array<{ vector: number; kind: string; pc: string }>;
      trace: Array<{ instruction: string }>;
    };
    expect(data.stopReason).toBe("step-limit");
    expect(data.registers.pc).toBe("0x000300");
    expect(data.registers.ssp).toBe("0xFFFFF2");
    expect(data.exceptions).toHaveLength(1);
    expect(data.exceptions[0]).toMatchObject({ vector: 10, kind: "line-a", pc: "0x000200" });
    expect(data.trace.map((entry) => entry.instruction)).toContain("line-a -> vector 10");
  });

  it("validates exceptionMode and interrupts and reaches a vector handler", async () => {
    const rom = Buffer.alloc(0x1000);
    rom.writeUInt32BE(0x00fffffc, 0);
    rom.writeUInt32BE(0x200, 4);
    rom.writeUInt32BE(0x300, 26 * 4); // level 2 autovector
    rom.writeUInt16BE(0x4e71, 0x200);
    rom.writeUInt16BE(0x4e71, 0x202);
    rom.writeUInt16BE(0x4e75, 0x204);
    rom.writeUInt16BE(0x5280, 0x300); // ADDQ.L #1,D0
    rom.writeUInt16BE(0x4e73, 0x302); // RTE
    const romPath = path.join(ws.root, "roms", "interrupt.gen");
    fs.writeFileSync(romPath, rom);

    const tool = new EmulatorStateTool();
    const bad = await tool.execute({ romPath, exceptionMode: "nope" });
    expect(bad.success).toBe(false);
    const missingAt = await tool.execute({ romPath, exceptionMode: "vector", interrupts: [{ level: 2 }] });
    expect(missingAt.success).toBe(false);
    const haltWithInterrupts = await tool.execute({ romPath, interrupts: [{ level: 2, atStep: 1 }] });
    expect(haltWithInterrupts.success).toBe(false);

    const result = await tool.execute({
      romPath,
      exceptionMode: "vector",
      maxSteps: 10,
      registers: { sr: "0x2000", d0: "0x0" },
      interrupts: [{ level: 2, atStep: 1 }],
    });
    expect(result.success).toBe(true);
    const data = result.data as {
      stopReason: string;
      registers: { d: string[]; sr: string };
      exceptions: Array<{ vector: number; level?: number }>;
    };
    expect(data.stopReason).toBe("returned");
    expect(data.registers.d[0]).toBe("0x00000001");
    expect(data.registers.sr).toBe("0x2000");
    expect(data.exceptions[0]).toMatchObject({ vector: 26, level: 2 });
  });
});
