import { describe, expect, it } from "vitest";
import {
  M68kState,
  GenesisMemory,
  runM68kEmulator,
  type M68kMemoryBus,
} from "@ai-gen-reverser/extractor/core/m68k-emulator.js";

/** Плоская 16 МБ память для тестов MC68000 (big-endian). */
class FlatMemory implements M68kMemoryBus {
  readonly data = new Uint8Array(0x1000000);

  read8(address: number): number {
    return this.data[address & 0xffffff];
  }

  read16(address: number): number {
    const a = address & 0xffffff;
    return ((this.data[a] << 8) | this.data[(a + 1) & 0xffffff]) & 0xffff;
  }

  read32(address: number): number {
    const a = address & 0xffffff;
    return (
      ((this.data[a] << 24) |
        (this.data[(a + 1) & 0xffffff] << 16) |
        (this.data[(a + 2) & 0xffffff] << 8) |
        this.data[(a + 3) & 0xffffff]) >>>
      0
    );
  }

  write8(address: number, value: number): void {
    this.data[address & 0xffffff] = value & 0xff;
  }

  write16(address: number, value: number): void {
    const a = address & 0xffffff;
    this.data[a] = (value >>> 8) & 0xff;
    this.data[(a + 1) & 0xffffff] = value & 0xff;
  }

  write32(address: number, value: number): void {
    const a = address & 0xffffff;
    this.data[a] = (value >>> 24) & 0xff;
    this.data[(a + 1) & 0xffffff] = (value >>> 16) & 0xff;
    this.data[(a + 2) & 0xffffff] = (value >>> 8) & 0xff;
    this.data[(a + 3) & 0xffffff] = value & 0xff;
  }

  isMapped(): boolean {
    return true;
  }
}

function putWords(memory: FlatMemory, address: number, ...words: number[]): void {
  words.forEach((word, index) => memory.write16(address + index * 2, word));
}

function setVector(memory: FlatMemory, vector: number, handler: number): void {
  memory.write32(vector * 4, handler);
}

function makeCpu(vectors: Array<[number, number]> = []): { cpu: M68kState; memory: FlatMemory } {
  const memory = new FlatMemory();
  for (const [vector, handler] of vectors) setVector(memory, vector, handler);
  const cpu = new M68kState(memory, { exceptionMode: "vector", maxRecordedWrites: 200, traceLimit: 100 });
  cpu.pc = 0x1000;
  cpu.ssp = 0x8000;
  cpu.usp = 0x7000;
  cpu.a[7] = cpu.ssp;
  cpu.sr = 0x2700;
  return { cpu, memory };
}

function readSspWords(cpu: M68kState, memory: FlatMemory, count: number): number[] {
  const words: number[] = [];
  for (let i = 0; i < count; i++) words.push(memory.read16(cpu.a[7] + i * 2));
  return words;
}

describe("MC68000 full CPU core (step 9.2)", () => {
  it("delivers ILLEGAL, LINE-A/F, TRAP, TRAPV, DIV0 and CHK through vectors with 6-byte frames", () => {
    const cases: Array<{
      name: string;
      words: number[];
      vector: number;
      framePc: number;
      before?: (cpu: M68kState) => void;
    }> = [
      { name: "illegal", words: [0x4afc], vector: 4, framePc: 0x1000 },
      { name: "line-a", words: [0xa000], vector: 10, framePc: 0x1000 },
      { name: "line-f", words: [0xf000], vector: 11, framePc: 0x1000 },
      { name: "trap #3", words: [0x4e43], vector: 35, framePc: 0x1002 },
      {
        name: "trapv",
        words: [0x4e76],
        vector: 7,
        framePc: 0x1002,
        before: (cpu) => {
          cpu.sr |= 0x0002;
        },
      },
      { name: "divu by zero", words: [0x80fc, 0x0000], vector: 5, framePc: 0x1004 },
      {
        name: "chk",
        words: [0x4181], // CHK.W D1,D0
        vector: 6,
        framePc: 0x1002,
        before: (cpu) => {
          cpu.d[0] = 5;
          cpu.d[1] = 1;
        },
      },
    ];

    for (const testCase of cases) {
      const handler = 0x4000 + testCase.vector * 0x10;
      const { cpu, memory } = makeCpu([[testCase.vector, handler]]);
      putWords(memory, 0x1000, ...testCase.words);
      testCase.before?.(cpu);
      const oldSr = cpu.sr;
      const result = cpu.step();
      expect(result.halt, testCase.name).toBeUndefined();
      expect(cpu.pc, testCase.name).toBe(handler);
      expect(cpu.sr & 0x2000, testCase.name).not.toBe(0);
      expect(cpu.sr & 0x8000, testCase.name).toBe(0);
      expect(cpu.a[7], testCase.name).toBe(0x7ffa);
      expect(readSspWords(cpu, memory, 3), testCase.name).toEqual([
        oldSr,
        testCase.framePc >>> 16,
        testCase.framePc & 0xffff,
      ]);
      expect(cpu.exceptions.at(-1), testCase.name).toMatchObject({
        vector: testCase.vector,
        pc: testCase.framePc,
      });
    }
  });

  it("keeps the legacy halt mode when exceptionMode is not enabled", () => {
    const memory = new FlatMemory();
    putWords(memory, 0x1000, 0x4afc);
    const cpu = new M68kState(memory, { traceLimit: 4 });
    cpu.pc = 0x1000;
    const result = cpu.step();
    expect(result.halt).toBe("illegal");
    expect(cpu.pc).toBe(0x1002);
    expect(cpu.a[7]).toBe(0);

    // Halt-режим: запись SR с S=0 не переключает банк стека (USP не поддерживается).
    const rom = Buffer.alloc(0x1000);
    rom.writeUInt32BE(0x00fffffc, 0);
    rom.writeUInt32BE(0x200, 4);
    putWords(memory, 0x200, 0x46fc, 0x0000, 0x4e71, 0x4e75); // MOVE #0,SR; NOP; RTS
    rom.set(memory.data.subarray(0x200, 0x208), 0x200);
    const legacy = runM68kEmulator(new Uint8Array(rom), { maxSteps: 10 });
    expect(legacy.stopReason).toBe("returned");
    expect(legacy.registers.a[7]).toBe(0x00fffffc);
    expect(legacy.registers.sr).toBe(0);

    // Halt-режим: DIVU на 0 по-прежнему останавливает за 4 такта (как в 6.3).
    const divRom = Buffer.alloc(0x1000);
    divRom.writeUInt32BE(0x00fffffc, 0);
    divRom.writeUInt32BE(0x200, 4);
    divRom.writeUInt16BE(0x80fc, 0x200);
    divRom.writeUInt16BE(0x0000, 0x202);
    const div = runM68kEmulator(new Uint8Array(divRom), { maxSteps: 1 });
    expect(div.stopReason).toBe("division-by-zero");
    expect(div.cycles).toBe(4);
  });

  it("implements CHK.W flags and bounds (no trap and trap)", () => {
    const { cpu, memory } = makeCpu();
    cpu.sr = 0x271f;
    cpu.d[0] = 1;
    cpu.d[1] = 5;
    putWords(memory, 0x1000, 0x4181);
    cpu.step();
    expect(cpu.pc).toBe(0x1002);
    // X сохраняется, N/Z/V/C сбрасываются по результату (1 != 0, >= 0).
    expect(cpu.sr).toBe(0x2710);
    expect(cpu.exceptions).toHaveLength(0);

    const second = makeCpu([[6, 0x6000]]);
    second.memory.write16(0x1000, 0x4181);
    second.cpu.d[0] = 0x0010;
    second.cpu.d[1] = 0x0005;
    second.cpu.sr = 0x2700;
    second.cpu.step();
    expect(second.cpu.pc).toBe(0x6000);
    expect(second.cpu.exceptions[0]).toMatchObject({ vector: 6, pc: 0x1002 });
    // N=0, Z=0, V=0, C=0 при положительном Dn.
    expect(second.cpu.sr & 0x1f).toBe(0);

    const negative = makeCpu([[6, 0x6000]]);
    negative.memory.write16(0x1000, 0x4181);
    negative.cpu.d[0] = 0xffff; // -1
    negative.cpu.d[1] = 10;
    negative.cpu.sr = 0x2700;
    negative.cpu.step();
    expect(negative.cpu.exceptions[0]?.vector).toBe(6);
    expect(negative.cpu.sr & 0x0008).not.toBe(0);
  });

  it("enforces supervisor mode, switches USP/SSP banks and permits MOVE from SR in user mode", () => {
    // MOVE.W D0,SR в user mode -> privilege violation (vector 8).
    const moveToSr = makeCpu([[8, 0x4800]]);
    moveToSr.memory.write16(0x1000, 0x46c0);
    moveToSr.cpu.sr = 0x0000;
    moveToSr.cpu.a[7] = moveToSr.cpu.usp;
    moveToSr.cpu.step();
    expect(moveToSr.cpu.pc).toBe(0x4800);
    expect(moveToSr.cpu.supervisor).toBe(true);
    expect(moveToSr.cpu.a[7]).toBe(0x8000 - 6);
    expect(moveToSr.cpu.usp).toBe(0x7000);
    expect(moveToSr.cpu.exceptions[0]).toMatchObject({ vector: 8, kind: "privilege violation", pc: 0x1000 });

    // MOVE.W SR,D1 в user mode разрешён (MC68000, в отличие от 68010+).
    const fromSr = makeCpu();
    fromSr.memory.write16(0x1000, 0x40c1);
    fromSr.cpu.sr = 0x0015;
    fromSr.cpu.a[7] = fromSr.cpu.usp;
    fromSr.cpu.step();
    expect(fromSr.cpu.pc).toBe(0x1002);
    expect(fromSr.cpu.d[1] & 0xffff).toBe(0x0015);
    expect(fromSr.cpu.exceptions).toHaveLength(0);

    for (const [opcode, words] of [
      [0x4e70, []], // RESET
      [0x4e72, [0x2700]], // STOP
      [0x4e60, []], // MOVE.L A0,USP
      [0x4e73, []], // RTE
      [0x007c, [0x2700]], // ORI.W #imm,SR
    ] as Array<[number, number[]]>) {
      const { cpu, memory } = makeCpu([[8, 0x4800]]);
      putWords(memory, 0x1000, opcode, ...words);
      cpu.sr = 0x0000;
      cpu.a[7] = cpu.usp;
      cpu.step();
      expect(cpu.pc, `privilege for opcode ${opcode.toString(16)}`).toBe(0x4800);
      expect(cpu.exceptions[0]?.vector, `vector for opcode ${opcode.toString(16)}`).toBe(8);
    }

    // MOVE.L A0,USP / MOVE.L USP,A1 в supervisor mode.
    const usp = makeCpu();
    usp.cpu.a[0] = 0x11223344;
    putWords(usp.memory, 0x1000, 0x4e60, 0x4e69);
    usp.cpu.step();
    expect(usp.cpu.usp).toBe(0x11223344);
    usp.cpu.step();
    expect(usp.cpu.a[1]).toBe(0x11223344);
  });

  it("RTE restores SR and switches back from supervisor to user stack", () => {
    const { cpu, memory } = makeCpu([[4, 0x4000]]);
    // User-режим: MOVEQ #1,D0; ILLEGAL. Обработчик: RTE.
    putWords(memory, 0x1000, 0x7001);
    putWords(memory, 0x1002, 0x4afc);
    putWords(memory, 0x4000, 0x4e73);
    cpu.sr = 0x0010; // user, X=1
    cpu.a[7] = cpu.usp;
    cpu.step(); // MOVEQ
    cpu.step(); // ILLEGAL -> supervisor
    expect(cpu.supervisor).toBe(true);
    expect(readSspWords(cpu, memory, 3)).toEqual([0x0010, 0x0000, 0x1002]);
    expect(cpu.a[7]).toBe(0x7ffa);
    cpu.step(); // RTE
    expect(cpu.supervisor).toBe(false);
    expect(cpu.sr).toBe(0x0010);
    expect(cpu.pc).toBe(0x1002);
    expect(cpu.a[7]).toBe(0x7000);
    expect(cpu.usp).toBe(0x7000);
    expect(cpu.ssp).toBe(0x8000);
  });

  it("accepts interrupts by mask, treats level 7 as non-maskable and returns via RTE", () => {
    const { cpu, memory } = makeCpu([[27, 0x5000]]);
    putWords(memory, 0x1000, 0x4e71);
    putWords(memory, 0x5000, 0x4e73);
    cpu.sr = 0x2000; // S=1, mask=0
    cpu.setInterrupt(3);
    const result = cpu.step();
    expect(result.instruction).toBe("interrupt level 3 -> vector 27");
    expect(cpu.pc).toBe(0x5000);
    expect(cpu.sr).toBe(0x2300);
    expect(cpu.pendingInterrupt).toBe(0);
    expect(readSspWords(cpu, memory, 3)).toEqual([0x2000, 0x0000, 0x1000]);
    expect(cpu.exceptions[0]).toMatchObject({ vector: 27, level: 3 });
    cpu.step(); // RTE
    expect(cpu.pc).toBe(0x1000);
    expect(cpu.sr).toBe(0x2000);
    expect(cpu.a[7]).toBe(0x8000);

    // Маскированный уровень 3 не принимается при mask=3.
    const masked = makeCpu([[27, 0x5000]]);
    putWords(masked.memory, 0x1000, 0x4e71);
    masked.cpu.sr = 0x2300;
    masked.cpu.setInterrupt(3);
    masked.cpu.step();
    expect(masked.cpu.pc).toBe(0x1002);
    expect(masked.cpu.pendingInterrupt).toBe(3);
    expect(masked.cpu.exceptions).toHaveLength(0);

    // Уровень 7 принимается даже при mask=7, вектор 31.
    const nmi = makeCpu([[31, 0x5100]]);
    nmi.memory.write16(0x1000, 0x4e71);
    nmi.cpu.sr = 0x2700;
    nmi.cpu.setInterrupt(7);
    nmi.cpu.step();
    expect(nmi.cpu.pc).toBe(0x5100);
    expect(nmi.cpu.exceptions[0]).toMatchObject({ vector: 31, level: 7 });
    expect(nmi.cpu.sr).toBe(0x2700);
    expect(() => nmi.cpu.setInterrupt(0)).toThrow();
    expect(() => nmi.cpu.setInterrupt(8)).toThrow();
  });

  it("STOP waits for an interrupt; an accepted interrupt wakes the CPU", () => {
    const { cpu, memory } = makeCpu([[30, 0x5200]]);
    putWords(memory, 0x1000, 0x4e72, 0x2000, 0x4e71);
    let result = cpu.step();
    expect(result.instruction).toMatch(/^stop /);
    expect(cpu.stopped).toBe(true);
    expect(cpu.pc).toBe(0x1004);
    expect(cpu.exceptions).toHaveLength(0);

    // Без прерывания остановленная машина не исполняет инструкции.
    result = cpu.step();
    expect(result.instruction).toContain("stopped");
    expect(cpu.pc).toBe(0x1004);

    cpu.setInterrupt(6);
    result = cpu.step();
    expect(result.instruction).toBe("interrupt level 6 -> vector 30");
    expect(cpu.stopped).toBe(false);
    expect(cpu.pc).toBe(0x5200);
    expect(cpu.sr).toBe(0x2600); // S=1, mask=6, T=0
    expect(readSspWords(cpu, memory, 3)).toEqual([0x2000, 0x0000, 0x1004]);
    expect(cpu.exceptions[0]).toMatchObject({ vector: 30, level: 6 });
  });

  it("takes trace exceptions (vector 9) after an instruction when T is set", () => {
    const { cpu, memory } = makeCpu([[9, 0x5300]]);
    putWords(memory, 0x1000, 0x4e71);
    putWords(memory, 0x5300, 0x4e73);
    cpu.sr = 0xa700; // T + S + mask 7
    const result = cpu.step();
    expect(result.instruction).toContain("trace");
    expect(cpu.pc).toBe(0x5300);
    expect(cpu.sr).toBe(0x2700); // T снят, S и маска сохранены
    expect(readSspWords(cpu, memory, 3)).toEqual([0xa700, 0x0000, 0x1002]);
    expect(cpu.exceptions[0]).toMatchObject({ vector: 9, kind: "trace", pc: 0x1002 });

    // RTE возвращает T, после чего trace срабатывает снова на следующей инструкции.
    cpu.step();
    expect(cpu.pc).toBe(0x5300);
    expect(readSspWords(cpu, memory, 3)).toEqual([0xa700, 0x0000, 0x1002]);
  });

  it("builds a 14-byte address-error frame and halts on a double fault", () => {
    const { cpu, memory } = makeCpu([[3, 0x5400]]);
    cpu.sr = 0x2700;
    // MOVE.W D0,(A0) с нечётным адресом.
    memory.write16(0x1000, 0x3080);
    cpu.a[0] = 0x00005001;
    cpu.d[0] = 0x1234;
    cpu.step();
    expect(cpu.pc).toBe(0x5400);
    expect(cpu.a[7]).toBe(0x8000 - 14);
    const frame = readSspWords(cpu, memory, 7);
    expect(frame[1] * 0x10000 + frame[2]).toBe(0x00005001);
    expect(frame[3]).toBe(0x3080);
    expect(frame[4]).toBe(0x2700);
    expect(frame[5] * 0x10000 + frame[6]).toBe(0x1002);
    // SSW целиком: старший байт — IR (0x30), младший — write 0xA0 | FC=5 (supervisor data).
    expect(frame[0]).toBe(0x30a5);
    expect(cpu.exceptions[0]).toMatchObject({ vector: 3, kind: "address-error" });

    // Двойная ошибка: нечётный SSP при попытке разложить кадр исключения.
    const doubleFault = makeCpu([[4, 0x6000]]);
    doubleFault.memory.write16(0x1000, 0x4afc);
    doubleFault.cpu.sr = 0x2700;
    doubleFault.cpu.ssp = 0x8001;
    doubleFault.cpu.a[7] = 0x8001;
    const halted = doubleFault.cpu.step();
    expect(halted.halt).toBe("address-error");
    expect(doubleFault.cpu.fatalHalt).toBe("address-error");
    expect(doubleFault.cpu.step().halt).toBe("address-error");
  });

  it("address error SSW uses user/supervisor and data/program function codes", () => {
    // User data read с нечётного адреса: FC=1, IR в старшем байте SSW.
    const userData = makeCpu([[3, 0x5400]]);
    userData.memory.write16(0x1000, 0x3010); // MOVE.W (A0),D0
    userData.cpu.a[0] = 0x00005001;
    userData.cpu.sr = 0x0000;
    userData.cpu.a[7] = userData.cpu.usp;
    userData.cpu.step();
    expect(userData.cpu.a[7]).toBe(0x8000 - 14);
    expect(userData.cpu.usp).toBe(0x7000);
    const userFrame = readSspWords(userData.cpu, userData.memory, 7);
    expect(userFrame[0]).toBe(0x30b1); // IR=0x3010, read data FC=1
    expect(userFrame[4] & 0x2000).toBe(0); // в кадре старый user SR
    expect(userData.cpu.supervisor).toBe(true);

    // User instruction fetch с нечётного PC: FC=2 (program), IR=0.
    const userFetch = makeCpu([[3, 0x5400]]);
    userFetch.cpu.sr = 0x0000;
    userFetch.cpu.a[7] = userFetch.cpu.usp;
    userFetch.cpu.pc = 0x1001;
    userFetch.cpu.step();
    expect(readSspWords(userFetch.cpu, userFetch.memory, 7)[0]).toBe(0x00b2);
    expect(userFetch.cpu.usp).toBe(0x7000);

    // Supervisor instruction fetch с нечётного PC: FC=6 (program).
    const superFetch = makeCpu([[3, 0x5400]]);
    superFetch.cpu.pc = 0x1001;
    superFetch.cpu.step();
    expect(readSspWords(superFetch.cpu, superFetch.memory, 7)[0]).toBe(0x00b6);
  });

  it("reset() loads SSP/PC from vectors 0/1 and sets supervisor mode", () => {
    const { cpu, memory } = makeCpu();
    memory.write32(0, 0x00007fff);
    memory.write32(4, 0x00002000);
    cpu.sr = 0x0000;
    cpu.pc = 0x1000;
    cpu.reset();
    expect(cpu.ssp).toBe(0x7fff);
    expect(cpu.a[7]).toBe(0x7fff);
    expect(cpu.pc).toBe(0x2000);
    expect(cpu.sr).toBe(0x2700);
  });

  it("runM68kEmulator schedules interrupts via options in vector mode", () => {
    const rom = Buffer.alloc(0x1000);
    rom.writeUInt32BE(0x00fffffc, 0);
    rom.writeUInt32BE(0x00000200, 4);
    rom.writeUInt32BE(0x00000300, 26 * 4);
    for (let i = 0; i < 4; i++) rom.writeUInt16BE(0x4e71, 0x200 + i * 2); // NOP x4
    rom.writeUInt16BE(0x4e75, 0x208); // RTS (сентинел)
    rom.writeUInt16BE(0x5280, 0x300); // ADDQ.L #1,D0
    rom.writeUInt16BE(0x4e73, 0x302); // RTE

    const result = runM68kEmulator(new Uint8Array(rom), {
      exceptionMode: "vector",
      maxSteps: 20,
      interrupts: [{ level: 2, atStep: 2 }],
      initialRegisters: { d0: 0, sr: 0x2000 },
    });
    expect(result.stopReason).toBe("returned");
    expect(result.registers.d[0]).toBe(1);
    expect(result.exceptions).toHaveLength(1);
    expect(result.exceptions[0]).toMatchObject({ vector: 26, level: 2 });
    expect(result.trace.map((entry) => entry.instruction)).toContain("interrupt level 2 -> vector 26");
    expect(result.registers.ssp).toBe(0x00fffffc);
    expect(result.warnings.some((warning) => warning.includes("approximate"))).toBe(true);
  });

  it("STOP is woken by future atStep and atFrame interrupts in runM68kEmulator", () => {
    const buildRom = (): Buffer => {
      const rom = Buffer.alloc(0x1000);
      rom.writeUInt32BE(0x00fffffc, 0);
      rom.writeUInt32BE(0x00000200, 4);
      rom.writeUInt32BE(0x00000300, 30 * 4); // level 6 autovector
      rom.writeUInt16BE(0x4e72, 0x200);
      rom.writeUInt16BE(0x2000, 0x202); // STOP #0x2000 (S=1, mask 0)
      rom.writeUInt16BE(0x4e71, 0x204); // NOP после возврата
      rom.writeUInt16BE(0x4e75, 0x206); // RTS
      rom.writeUInt16BE(0x5280, 0x300); // ADDQ.L #1,D0
      rom.writeUInt16BE(0x4e73, 0x302); // RTE
      return rom;
    };

    const byStep = runM68kEmulator(new Uint8Array(buildRom()), {
      exceptionMode: "vector",
      maxSteps: 20,
      initialRegisters: { d0: 0 },
      interrupts: [{ level: 6, atStep: 2 }],
    });
    expect(byStep.stopReason).toBe("returned");
    expect(byStep.registers.d[0]).toBe(1);
    expect(byStep.exceptions[0]).toMatchObject({ vector: 30, level: 6 });
    expect(byStep.trace.some((entry) => entry.instruction.includes("stopped (waiting"))).toBe(true);

    const byFrame = runM68kEmulator(new Uint8Array(buildRom()), {
      exceptionMode: "vector",
      maxSteps: 30,
      cyclesPerFrame: 4,
      initialRegisters: { d0: 0 },
      interrupts: [{ level: 6, atFrame: 1 }],
    });
    expect(byFrame.stopReason).toBe("returned");
    expect(byFrame.registers.d[0]).toBe(1);
    expect(byFrame.exceptions[0]).toMatchObject({ vector: 30, level: 6 });
    expect(byFrame.frames).toBeGreaterThanOrEqual(1);

    // Без будущих запросов STOP завершает прогон как раньше.
    const plainStop = runM68kEmulator(new Uint8Array(buildRom()), {
      exceptionMode: "vector",
      maxSteps: 10,
    });
    expect(plainStop.stopReason).toBe("stop");
    expect(plainStop.halted).toBe(true);
  });

  it("validates interrupt options, clearInterrupt priority and traceEnabled=false", () => {
    const memory = new FlatMemory();
    expect(() =>
      runM68kEmulator(new Uint8Array(16), {
        exceptionMode: "vector",
        interrupts: [{ level: 2.5, atStep: 1 }],
      }),
    ).toThrow(/level/);
    expect(() =>
      runM68kEmulator(new Uint8Array(16), {
        exceptionMode: "vector",
        interrupts: [{ level: 3, atStep: -1 }],
      }),
    ).toThrow(/atStep/);
    expect(() =>
      runM68kEmulator(new Uint8Array(16), {
        exceptionMode: "vector",
        interrupts: [{ level: 3, atFrame: 1.5 }],
      }),
    ).toThrow(/atFrame/);

    const cpu = new M68kState(memory, { exceptionMode: "vector" });
    cpu.setInterrupt(3);
    cpu.setInterrupt(5);
    expect(cpu.pendingInterrupt).toBe(5);
    cpu.clearInterrupt(3);
    expect(cpu.pendingInterrupt).toBe(5);
    cpu.clearInterrupt(5);
    expect(cpu.pendingInterrupt).toBe(0);

    const quiet = new M68kState(memory, {
      exceptionMode: "vector",
      traceEnabled: false,
    });
    quiet.pc = 0x2000;
    quiet.sr = 0xa700;
    memory.write16(0x2000, 0x4e71);
    quiet.step();
    expect(quiet.pc).toBe(0x2002);
    expect(quiet.sr).toBe(0xa700);
    expect(quiet.exceptions).toHaveLength(0);
  });

  it("vector mode is also available on GenesisMemory with ROM vectors", () => {
    const rom = Buffer.alloc(0x400);
    rom.writeUInt32BE(0x00fffffc, 0);
    rom.writeUInt32BE(0x00000200, 4);
    rom.writeUInt32BE(0x00000300, 10 * 4);
    rom.writeUInt16BE(0xa123, 0x200); // LINE-A
    rom.writeUInt16BE(0x4e73, 0x300); // RTE
    const memory = new GenesisMemory(new Uint8Array(rom));
    const cpu = new M68kState(memory, { exceptionMode: "vector" });
    cpu.pc = 0x200;
    cpu.ssp = 0x00fffffc;
    cpu.a[7] = cpu.ssp;
    cpu.sr = 0x2700;
    cpu.step();
    expect(cpu.pc).toBe(0x300);
    expect(cpu.a[7]).toBe(0x00fffff6);
    expect(memory.read32(0x00fffff8)).toBe(0x200);
    expect(memory.read16(0x00fffff6)).toBe(0x2700);
    cpu.step(); // RTE
    expect(cpu.pc).toBe(0x200);
    expect(cpu.a[7]).toBe(0x00fffffc);
  });
});

