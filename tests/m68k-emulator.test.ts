import { describe, expect, it } from "vitest";
import { runM68kEmulator, type EmulatorOptions } from "@ai-gen-reverser/extractor/core/m68k-emulator.js";

/** Собирает минимальный ROM: векторы SSP/PC + слова кода с 0x200. */
function romWith(words: number[], extra: Record<number, Buffer> = {}): Buffer {
  const rom = Buffer.alloc(0x1000);
  rom.writeUInt32BE(0x00fffffc, 0);
  rom.writeUInt32BE(0x200, 4);
  for (let i = 0; i < words.length; i++) {
    rom.writeUInt16BE(words[i] & 0xffff, 0x200 + i * 2);
  }
  for (const [address, data] of Object.entries(extra)) {
    data.copy(rom, Number(address));
  }
  return rom;
}

function run(words: number[], options: EmulatorOptions = {}, extra: Record<number, Buffer> = {}) {
  return runM68kEmulator(romWith(words, extra), options);
}

describe("M68k emulator core", () => {
  it("executes NOP; MOVEQ #0,D0; RTS and returns via sentinel", () => {
    const result = run([0x4e71, 0x7000, 0x4e75]);
    expect(result.stopReason).toBe("returned");
    expect(result.halted).toBe(true);
    expect(result.steps).toBe(3);
    expect(result.registers.d[0]).toBe(0);
    expect(result.registers.pc).toBe(0);
    expect(result.registers.a[7]).toBe(0x00fffffc);
    expect(result.registers.flags.z).toBe(true);
    expect(result.registers.flags.n).toBe(false);
    expect(result.trace.map((t) => t.instruction)).toEqual(["nop", "moveq #0x00, d0", "rts"]);
  });

  it("implements arithmetic, flags and stack-based MOVE", () => {
    // moveq #5,d0; addq.l #3,d0; move.w d0,-(sp); move.w (sp)+,d1; subq.l #3,d1; rts
    const result = run([0x7005, 0x5680, 0x3f00, 0x321f, 0x5781, 0x4e75]);
    expect(result.stopReason).toBe("returned");
    expect(result.registers.d[0]).toBe(8);
    expect(result.registers.d[1]).toBe(5);
    expect(result.registers.flags.z).toBe(false);
    expect(result.registers.flags.n).toBe(false);
    expect(result.registers.flags.c).toBe(false);
  });

  it("runs a counted loop with BNE.S and DBRA", () => {
    // moveq #5,d0; moveq #0,d1;
    // loop: add.l d0,d1; subq.l #1,d0; bne.s loop; rts
    const sum = run([0x7005, 0x7200, 0xd280, 0x5380, 0x66fa, 0x4e75]);
    expect(sum.stopReason).toBe("returned");
    expect(sum.registers.d[0]).toBe(0);
    expect(sum.registers.d[1]).toBe(15);
    expect(sum.registers.flags.z).toBe(true);
    expect(sum.steps).toBe(18);

    // moveq #3,d0; moveq #0,d1; loop: addq.l #1,d1; dbra d0,loop; rts
    // dbra d0: 0x51C8; loop offset: target 0x204, extAddr 0x208 => disp -4 = 0xFFFC
    const dbra = run([0x7003, 0x7200, 0x5281, 0x51c8, 0xfffc, 0x4e75]);
    expect(dbra.stopReason).toBe("returned");
    expect(dbra.registers.d[1]).toBe(4);
    expect(dbra.registers.d[0] & 0xffff).toBe(0xffff);
  });

  it("supports JSR/BSR, LINK/UNLK and memory operands", () => {
    // 0x200: jsr 0x300; rts
    // 0x300: link a6,#-4; move.l #0x11223344,-4(a6); move.l -4(a6),d0; unlk a6; rts
    const sub = Buffer.alloc(0x40);
    const subWords = [
      0x4e56, 0xfffc, // link a6,#-4
      0x2d7c, 0x1122, 0x3344, 0xfffc, // move.l #0x11223344,-4(a6)
      0x202e, 0xfffc, // move.l -4(a6),d0
      0x4e5e, // unlk a6
      0x4e75, // rts
    ];
    subWords.forEach((word, i) => sub.writeUInt16BE(word, i * 2));
    const result = run([0x4eb9, 0x0000, 0x0300, 0x4e75], {}, { 0x300: sub });
    expect(result.stopReason).toBe("returned");
    expect(result.registers.d[0]).toBe(0x11223344);
    expect(result.registers.a[6]).toBe(0);
    expect(result.registers.a[7]).toBe(0x00fffffc);
    expect(result.memoryWriteCount).toBeGreaterThan(0);
    expect(result.memoryWrites.some((w) => w.address === 0xffffec && w.value === 0x11223344)).toBe(true);
  });

  it("supports BSR and PC-relative LEA", () => {
    // 0x200: bsr.w 0x210; rts; 0x210: lea 0x200(pc),a0; moveq #1,d2; rts
    // lea (d16,PC),A0 = 0x41FA; displacement from ext word addr 0x212 to 0x200 = -18 (0xFFEE)
    const rom = romWith([0x6100, 0x000e, 0x4e75]);
    rom.writeUInt16BE(0x41fa, 0x210);
    rom.writeUInt16BE(0xffee, 0x212);
    rom.writeUInt16BE(0x7401, 0x214);
    rom.writeUInt16BE(0x4e75, 0x216);
    const result = runM68kEmulator(rom);
    expect(result.stopReason).toBe("returned");
    expect(result.registers.a[0]).toBe(0x200);
    expect(result.registers.d[2]).toBe(1);
  });

  it("implements MULU/MULS/DIVU/DIVS", () => {
    // move.w #0xFFFD,d2; moveq #4,d3; muls.w d3,d2; moveq #2,d4; divu.w d4,d2
    // 0x343C FFFD; 0x7604; 0xC5C3; 0x7802; 0x84C4
    const result = run([0x343c, 0xfffd, 0x7604, 0xc5c3, 0x7802, 0x84c4, 0x4e75]);
    expect(result.stopReason).toBe("returned");
    // -3 * 4 = -12 = 0xFFFFFFF4; divu 0xFFFFFFF4 / 2 overflow (quotient > 0xffff) -> V=1, d2 unchanged
    expect(result.registers.d[2]).toBe(0xfffffff4);
    expect(result.registers.flags.v).toBe(true);

    // moveq #7,d0; moveq #3,d1; divu.w d1,d0 => d0 = (rem=1 << 16) | quot=2
    const divu = run([0x7007, 0x7203, 0x80c1, 0x4e75]);
    expect(divu.stopReason).toBe("returned");
    expect(divu.registers.d[0]).toBe(0x00010002);
    expect(divu.registers.flags.v).toBe(false);

    // move.w #-100,d0 (0x303C FF9C); ext.l d0 (0x48C0); move.w #7,d1; divs.w d1,d0 => -100/7 = -14 rem -2
    const divs = run([0x303c, 0xff9c, 0x48c0, 0x323c, 0x0007, 0x81c1, 0x4e75]);
    expect(divs.stopReason).toBe("returned");
    expect(divs.registers.d[0] >>> 16).toBe(0xfffe);
    expect(divs.registers.d[0] & 0xffff).toBe(0xfff2);
    expect(divs.registers.flags.n).toBe(true);
  });

  it("handles shifts, rotates and bit operations", () => {
    // moveq #1,d0; lsl.w #4,d0; moveq #0,d1; bset #3,d1; btst #3,d1; bclr #3,d1; rts
    const result = run([0x7001, 0xe948, 0x7200, 0x08c1, 0x0003, 0x0801, 0x0003, 0x0881, 0x0003, 0x4e75]);
    expect(result.stopReason).toBe("returned");
    expect(result.registers.d[0]).toBe(16);
    expect(result.registers.d[1]).toBe(0);
    // bclr вернул старый бит 1 -> Z=0
    expect(result.registers.flags.z).toBe(false);

    // move.w #0xFFF8,d1; asr.w #2,d1; rts  => 0xFFFE
    const asr = run([0x323c, 0xfff8, 0xe441, 0x4e75]);
    expect(asr.registers.d[1] & 0xffff).toBe(0xfffe);
    expect(asr.registers.flags.n).toBe(true);
    expect(asr.registers.flags.c).toBe(false);

    // swap d0: move.l #0x12345678,d0 (0x203C ...); swap d0 (0x4840)
    const swap = run([0x203c, 0x1234, 0x5678, 0x4840, 0x4e75]);
    expect(swap.registers.d[0]).toBe(0x56781234);
  });

  it("logs I/O reads/writes and ignores ROM writes", () => {
    // move.w #0x8004,0x00C00004; move.b 0x00A10003,d0; move.w 0x00C00004,d1
    // move.w #1,0x00000300 (write to ROM); rts
    const result = run([
      0x33fc, 0x8004, 0x00c0, 0x0004,
      0x1039, 0x00a1, 0x0003,
      0x3239, 0x00c0, 0x0004,
      0x33fc, 0x0001, 0x0000, 0x0300,
      0x4e75,
    ]);
    expect(result.stopReason).toBe("returned");
    expect(result.ioWrites).toEqual([{ address: 0x00c00004, size: 2, count: 1 }]);
    expect(result.ioReads).toEqual([
      { address: 0x00a10003, size: 1, count: 1 },
      { address: 0x00c00004, size: 2, count: 1 },
    ]);
    expect(result.romWrites).toBe(1);
    expect(result.warnings.some((w) => w.includes("write(s) to ROM"))).toBe(true);
  });

  it("stops on STOP, ILLEGAL, TRAP, LINE-A and unsupported opcodes", () => {
    expect(run([0x4e72, 0x2700]).stopReason).toBe("stop");
    expect(run([0x4afc]).stopReason).toBe("illegal");
    expect(run([0x4e40]).stopReason).toBe("trap");
    expect(run([0xa000]).stopReason).toBe("line-a");
    expect(run([0xf000]).stopReason).toBe("line-f");
    expect(run([0x4e74]).stopReason).toBe("unsupported-opcode");
    expect(run([0x4e71], { entryPoint: 0x201 }).stopReason).toBe("address-error");
    expect(run([0x4e71], { entryPoint: 0x50000 }).stopReason).toBe("address-error");
  });

  it("respects step and cycle limits", () => {
    // bra.s -2 (бесконечный цикл)
    const bySteps = run([0x60fe], { maxSteps: 10 });
    expect(bySteps.stopReason).toBe("step-limit");
    expect(bySteps.halted).toBe(false);
    expect(bySteps.steps).toBe(10);
    expect(bySteps.trace).toHaveLength(10);

    const byCycles = run([0x60fe], { maxSteps: 1000, maxCycles: 25 });
    expect(byCycles.stopReason).toBe("cycle-limit");
    expect(byCycles.cycles).toBeGreaterThanOrEqual(25);
    expect(byCycles.steps).toBeLessThan(10);
  });

  it("supports initial registers/memory and records RAM writes", () => {
    // move.l 0x00FF0010,d0; move.l d0,0x00FF0020; addq.l #1,d0; rts
    const result = run(
      [0x2039, 0x00ff, 0x0010, 0x23c0, 0x00ff, 0x0020, 0x5280, 0x4e75],
      {
        initialRegisters: { d3: 0x55, sr: 0x2704 },
        initialMemory: [{ address: 0x00ff0010, value: 0x12345678, size: 4 }],
        traceLimit: 2,
      },
    );
    expect(result.stopReason).toBe("returned");
    expect(result.registers.d[0]).toBe(0x12345679);
    expect(result.registers.d[3]).toBe(0x55);
    expect(result.memoryWrites.some((w) => w.address === 0xff0020 && w.value === 0x12345678 && w.size === 4)).toBe(true);
    expect(result.trace).toHaveLength(2);
    expect(result.registers.flags.z).toBe(false);
  });

  it("handles MOVEM, EXT and Scc/DBcc helpers", () => {
    // movem.l d0-d1,-(sp) / movem.l (sp)+,d2-d3
    // moveq #1,d0; moveq #2,d1; moveq #0,d2; moveq #0,d3
    // movem.l d0-d1,-(sp)  (0x48E7, mask D0,D1 = 0x0003? для predec mask bit0=A7 ... D0/D1 = bits 15,14 = 0xC000)
    // movem.l (sp)+,d2-d3  (0x4CDF, mask D2,D3 = 0x000C? mem->reg bit2=D2 bit3=D3 = 0x000C)
    const result = run([
      0x7001, 0x7202, 0x7400, 0x7600,
      0x48e7, 0xc000,
      0x4cdf, 0x000c,
      0x4e75,
    ]);
    expect(result.stopReason).toBe("returned");
    expect(result.registers.d[2]).toBe(1);
    expect(result.registers.d[3]).toBe(2);
    expect(result.registers.a[7]).toBe(0x00fffffc);

    // move.l #0x123456FF,d0; ext.w d0; rts => 0x1234FFFF (старшая половина не меняется)
    const ext = run([0x203c, 0x1234, 0x56ff, 0x4880, 0x4e75]);
    expect(ext.registers.d[0]).toBe(0x1234ffff);

    // moveq #5,d0; moveq #0,d1; cmp.w d0,d1 -> sub: d1-d0 negative; seq d2 (0x57C2)
    const scc = run([0x7005, 0x7200, 0x9240, 0x57c2, 0x4e75]);
    expect(scc.registers.flags.n).toBe(true);
    expect(scc.registers.d[2] & 0xff).toBe(0x00);

    // moveq #-1,d0; addq.l #1,d0 (Z=1,C=1); sne d1 (0x56C1) => 0x00; seq d2 (0x57C2) => 0xFF
    const sccTrue = run([0x70ff, 0x5280, 0x56c1, 0x57c2, 0x4e75]);
    expect(sccTrue.registers.d[1] & 0xff).toBe(0);
    expect(sccTrue.registers.d[2] & 0xff).toBe(0xff);
  });

  it("handles BCD arithmetic (ABCD/SBCD/NBCD) and ADDX", () => {
    // moveq #0x15,d0; moveq #0x27,d1; abcd d0,d1 (0xC100 | (dst D1<<9) | src D0) => 0x42
    const abcd = run([0x7015, 0x7227, 0xc300, 0x4e75]);
    expect(abcd.registers.d[1] & 0xff).toBe(0x42);

    // sbcd: d0=0x42, d1=0x15, sbcd d1,d0 (0x8100 | (dst D0<<9) | src D1) => 0x27
    const sbcd = run([0x7042, 0x7215, 0x8101, 0x4e75]);
    expect(sbcd.registers.d[1] & 0xff).toBe(0x15);
    expect(sbcd.registers.d[0] & 0xff).toBe(0x27);

    // move.l #0xFFFFFFFF,d0; moveq #0,d1; move.w #0x001F,ccr; addx.l d0,d1 => 0, X=C=1, Z сохраняется
    const addx = run([0x203c, 0xffff, 0xffff, 0x7200, 0x44fc, 0x001f, 0xd380, 0x4e75]);
    expect(addx.registers.d[0]).toBe(0xffffffff);
    expect(addx.registers.d[1]).toBe(0);
    expect(addx.registers.flags.x).toBe(true);
    expect(addx.registers.flags.c).toBe(true);
    expect(addx.registers.flags.z).toBe(true);
  });

  it("sets V on ASL overflow, clears V on logical/arithmetic right shifts, updates N/Z on count=0", () => {
    // move.l #0x40000000,d0; asl.l #1,d0; rts
    const asl = run([0x203c, 0x4000, 0x0000, 0xe380, 0x4e75]);
    expect(asl.registers.d[0]).toBe(0x80000000);
    expect(asl.registers.flags.n).toBe(true);
    expect(asl.registers.flags.v).toBe(true);
    expect(asl.registers.flags.c).toBe(false);

    // 0xC0000000 ASL 1 => 0x80000000: знак не менялся, V=0
    const aslNoOverflow = run([0x203c, 0xc000, 0x0000, 0xe380, 0x4e75]);
    expect(aslNoOverflow.registers.d[0]).toBe(0x80000000);
    expect(aslNoOverflow.registers.flags.v).toBe(false);

    // move.w #0x8001,d1; lsr.w #1,d1; rts => 0x4000, C=1, V=0, N=0
    const lsr = run([0x323c, 0x8001, 0xe249, 0x4e75]);
    expect(lsr.registers.d[1] & 0xffff).toBe(0x4000);
    expect(lsr.registers.flags.v).toBe(false);
    expect(lsr.registers.flags.c).toBe(true);
    expect(lsr.registers.flags.n).toBe(false);

    // move.w #0x8001,d1; move.w #0,ccr; moveq #0,d0; lsr.w d0,d1; rts
    // count=0: N/Z по операнду (N=1, Z=0), C=V=0, X сохранён (0).
    const countZero = run([0x323c, 0x8001, 0x44fc, 0x0000, 0x7000, 0xe069, 0x4e75]);
    expect(countZero.registers.d[1] & 0xffff).toBe(0x8001);
    expect(countZero.registers.flags.n).toBe(true);
    expect(countZero.registers.flags.z).toBe(false);
    expect(countZero.registers.flags.v).toBe(false);
    expect(countZero.registers.flags.c).toBe(false);
    expect(countZero.registers.flags.x).toBe(false);

    // X сохраняется при count=0: ccr=0x10, значение 0x8001 -> X=1
    const preserveX = run([0x323c, 0x8001, 0x44fc, 0x0010, 0x7000, 0xe069, 0x4e75]);
    expect(preserveX.registers.flags.x).toBe(true);
    expect(preserveX.registers.flags.n).toBe(true);

    // memory shift ASL.B #1 на 0x40 => 0x80 (проверяем значение после чтения)
    const memoryAsl = run(
      [0x13fc, 0x0040, 0x00ff, 0x0010, 0xe1f9, 0x00ff, 0x0010, 0x1039, 0x00ff, 0x0010, 0x4e75],
    );
    expect(memoryAsl.stopReason).toBe("returned");
    expect(memoryAsl.registers.d[0] & 0xff).toBe(0x80);
    // Отдельный прогон без последующего MOVE (он сбрасывает флаги): V=1, N=1 после ASL.
    const memoryAslFlags = run([0x13fc, 0x0040, 0x00ff, 0x0010, 0xe1f9, 0x00ff, 0x0010, 0x4e75]);
    expect(memoryAslFlags.stopReason).toBe("returned");
    expect(memoryAslFlags.registers.flags.n).toBe(true);
    expect(memoryAslFlags.registers.flags.v).toBe(true);
  });

  it("keeps initialMemory and sentinel silent; reports odd data accesses and invalid encodings", () => {
    const silent = run([0x4e71, 0x4e75], {
      initialMemory: [
        { address: 0x00ff0010, value: 0x12345678, size: 4 },
        { address: 0x00a10003, value: 0x12, size: 1 },
        { address: 0x00000300, value: 0xabcd, size: 2 },
      ],
    });
    expect(silent.stopReason).toBe("returned");
    expect(silent.ioWrites).toEqual([]);
    expect(silent.romWrites).toBe(0);
    expect(silent.memoryWriteCount).toBe(0);
    expect(silent.memoryWrites).toEqual([]);
    expect(silent.warnings.some((warning) => /ROM/i.test(warning))).toBe(false);

    // move.w 0x00FF0001,d0 (нечётный адрес) -> address-error
    const oddRead = run([0x3039, 0x00ff, 0x0001, 0x4e75]);
    expect(oddRead.stopReason).toBe("address-error");
    // move.w #1,0x00FF0001 -> address-error
    const oddWrite = run([0x33fc, 0x0001, 0x00ff, 0x0001, 0x4e75]);
    expect(oddWrite.stopReason).toBe("address-error");

    // MOVEA.B, JSR (An)+, JSR -(An), JMP (An)+, Scc (d16,PC) — невалидные кодировки
    expect(run([0x1040]).stopReason).toBe("unsupported-opcode");
    expect(run([0x4e98]).stopReason).toBe("unsupported-opcode");
    expect(run([0x4ea0]).stopReason).toBe("unsupported-opcode");
    expect(run([0x4ed8]).stopReason).toBe("unsupported-opcode");
    expect(run([0x50fa, 0x0002]).stopReason).toBe("unsupported-opcode");
  });
});
