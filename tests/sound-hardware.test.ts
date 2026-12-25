import { describe, it, expect } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { spawnSync } from "child_process";
import {
  GenesisSound,
  M68K_CLOCK_HZ,
} from "@ai-gen-reverser/extractor/core/genesis-sound.js";
import { Z80Cpu, type Z80Bus } from "@ai-gen-reverser/extractor/core/z80.js";
import { Ym2612 } from "@ai-gen-reverser/extractor/core/ym2612.js";
import { Sn76489 } from "@ai-gen-reverser/extractor/core/sn76489.js";
import { GenesisMemory, runM68kEmulator } from "@ai-gen-reverser/extractor/core/m68k-emulator.js";
import { EmulatorStateTool } from "@ai-gen-reverser/extractor/tools/emulator-state-tool.js";

import { isOracleAvailable } from "@ai-gen-reverser/extractor/oracle/headless-oracle.js";

const oracleAvailable = isOracleAvailable();

// ---------------------------------------------------------------------------
// Z80 helpers
// ---------------------------------------------------------------------------

class TestZ80Bus implements Z80Bus {
  ram = new Uint8Array(0x10000);
  outLog: Array<{ port: number; value: number }> = [];
  inValue = 0xab;
  read8(address: number): number {
    return this.ram[address & 0xffff];
  }
  write8(address: number, value: number): void {
    this.ram[address & 0xffff] = value & 0xff;
  }
  in8(port: number): number {
    void port;
    return this.inValue;
  }
  out8(port: number, value: number): void {
    this.outLog.push({ port: port & 0xffff, value: value & 0xff });
  }
}

function runZ80Program(
  code: number[],
  options: { start?: number; maxSteps?: number; setup?: (bus: TestZ80Bus, cpu: Z80Cpu) => void } = {},
) {
  const bus = new TestZ80Bus();
  const start = options.start ?? 0;
  for (let i = 0; i < code.length; i++) bus.ram[start + i] = code[i] & 0xff;
  const cpu = new Z80Cpu(bus);
  cpu.pc = start;
  cpu.sp = 0xf000;
  options.setup?.(bus, cpu);
  const maxSteps = options.maxSteps ?? 10000;
  let steps = 0;
  while (steps < maxSteps) {
    const wasHalted = cpu.halted;
    const before = cpu.pc;
    cpu.step();
    steps++;
    if (cpu.halted) break;
    if (wasHalted) break;
    void before;
  }
  return { bus, cpu, steps };
}

// ---------------------------------------------------------------------------
// ROM helpers (синтетические 68k-программы для звука)
// ---------------------------------------------------------------------------

function makeRomWithWords(words: number[]): Buffer {
  const rom = Buffer.alloc(0x10000);
  rom.writeUInt32BE(0x00fffffc, 0);
  rom.writeUInt32BE(0x200, 4);
  rom.write("SEGA GENESIS    ", 0x100, 16, "ascii");
  rom.write("(C)TEST 2026.DEC", 0x110, 16, "ascii");
  rom.write("TEST ROM (DOMESTIC)".padEnd(48), 0x120, 48, "ascii");
  rom.write("TEST ROM (OVERSEAS)".padEnd(48), 0x150, 48, "ascii");
  rom.write("GM 00000000-00", 0x180, 14, "ascii");
  rom.writeUInt32BE(0, 0x1a0);
  rom.writeUInt32BE(0xffff, 0x1a4);
  rom.writeUInt32BE(0xff0000, 0x1a8);
  rom.writeUInt32BE(0xffffff, 0x1ac);
  rom.write("JUE", 0x1f0, 3, "ascii");
  for (let i = 0; i < words.length; i++) rom.writeUInt16BE(words[i] & 0xffff, 0x200 + i * 2);
  return rom;
}

function moveByteImmToAbs(value: number, address: number): number[] {
  return [0x13fc, value & 0xff, (address >> 16) & 0xffff, address & 0xffff];
}

function moveWordImmToAbs(value: number, address: number): number[] {
  return [0x33fc, value & 0xffff, (address >> 16) & 0xffff, address & 0xffff];
}

const SHORT_DELAY_WORDS = [0x323c, 0x0400, 0x51c9, 0xfffe];

interface Z80ProbeProgram {
  bytes: number[];
  description: string;
}

/** Z80-программа, пишущая PSG (memory-mapped 0x7F11) и DAC YM2612 (0x4000/0x4001). */
function buildZ80PsgAndDacProgram(psgPeriod = 254, dacValue = 0x55): Z80ProbeProgram {
  const bytes: number[] = [];
  const emit = (...values: number[]) => bytes.push(...values);
  emit(0xf3); // DI
  emit(0x31, 0x00, 0x1b); // LD SP,0x1B00
  // PSG ch0 period 0x0FE -> ~440 Hz: latch 0x8E, data high 0x0F, volume 0 (loud)
  emit(0x3e, 0x80 | (psgPeriod & 0x0f), 0x32, 0x11, 0x7f);
  emit(0x3e, (psgPeriod >> 4) & 0x3f, 0x32, 0x11, 0x7f);
  emit(0x3e, 0x90, 0x32, 0x11, 0x7f);
  emit(0x3e, 0x00, 0x32, 0x11, 0x7f);
  // YM2612 DAC enable + data (memory-mapped ports 0/1)
  emit(0x3e, 0x2b, 0x32, 0x00, 0x40);
  emit(0x3e, 0x80, 0x32, 0x01, 0x40);
  emit(0x3e, 0x2a, 0x32, 0x00, 0x40);
  emit(0x3e, dacValue & 0xff, 0x32, 0x01, 0x40);
  emit(0x3e, 0xb6, 0x32, 0x02, 0x40);
  emit(0x3e, 0xc0, 0x32, 0x03, 0x40);
  emit(0x76); // HALT (чипы продолжают звучать)
  return { bytes, description: "psg+dac" };
}

/** 68k-программа: сброс/запрос шины Z80, копирование байтов в Z80 RAM, запуск Z80, цикл. */
function buildHandshakeRom(z80Program: number[]): Buffer {
  const words: number[] = [];
  // release Z80 reset first, then request bus and wait a little
  words.push(...moveWordImmToAbs(0x0100, 0xa11200));
  words.push(...moveWordImmToAbs(0x0100, 0xa11100));
  words.push(...SHORT_DELAY_WORDS);
  for (let i = 0; i < z80Program.length; i++) {
    words.push(...moveByteImmToAbs(z80Program[i], 0xa00000 + i));
  }
  // release bus, pulse reset so Z80 starts at PC=0 with the copied program
  words.push(...moveWordImmToAbs(0x0000, 0xa11100));
  words.push(...moveWordImmToAbs(0x0000, 0xa11200));
  words.push(...SHORT_DELAY_WORDS);
  words.push(...moveWordImmToAbs(0x0100, 0xa11200));
  words.push(0x60fe); // bra.s *
  return makeRomWithWords(words);
}

/** 68k-программа: прямая запись PSG (0xC00011) с периодическим тоном 440 Гц. */
function buildDirectPsgRom(period = 254): Buffer {
  const words = [
    ...moveWordImmToAbs(0x0000, 0xa11200),
    ...moveByteImmToAbs(0x80 | (period & 0x0f), 0xc00011),
    ...moveByteImmToAbs((period >> 4) & 0x3f, 0xc00011),
    ...moveByteImmToAbs(0x90, 0xc00011),
    ...moveByteImmToAbs(0x00, 0xc00011),
    0x60fe,
  ];
  return makeRomWithWords(words);
}

/** 68k-программа: корректный handshake (release reset -> request bus), DAC YM2612 = значение. */
function buildYmDacRom(value: number): Buffer {
  const words = [
    ...moveWordImmToAbs(0x0100, 0xa11200), // release reset
    ...moveWordImmToAbs(0x0100, 0xa11100), // request bus
    ...SHORT_DELAY_WORDS,
    ...moveByteImmToAbs(0x2b, 0xa04000),
    ...moveByteImmToAbs(0x80, 0xa04001),
    ...moveByteImmToAbs(0xb6, 0xa04002),
    ...moveByteImmToAbs(0xc0, 0xa04003),
    ...moveByteImmToAbs(0x2a, 0xa04000),
    ...moveByteImmToAbs(value & 0xff, 0xa04001),
    0x60fe,
  ];
  return makeRomWithWords(words);
}

function decodePcmBase64(base64: string): Int16Array {
  const bytes = Buffer.from(base64, "base64");
  const pcm = new Int16Array(Math.floor(bytes.length / 4));
  for (let i = 0; i < pcm.length; i++) pcm[i] = bytes.readInt16LE(i * 4);
  return pcm;
}

function rms(samples: Int16Array, start = 0, end = samples.length): number {
  let sum = 0;
  let count = 0;
  for (let i = Math.max(0, start); i < Math.min(samples.length, end); i++) {
    const v = samples[i] ?? 0;
    sum += v * v;
    count++;
  }
  return count > 0 ? Math.sqrt(sum / count) : 0;
}

function bestAbsCorrelation(a: Int16Array, b: Int16Array, start = 300, length = 1200, maxLag = 150): number {
  let best = 0;
  const len = Math.min(length, a.length - start, b.length - start - maxLag);
  if (len < 100) return 0;
  for (let lag = -maxLag; lag <= maxLag; lag++) {
    let sx = 0;
    let sy = 0;
    let sxx = 0;
    let syy = 0;
    let sxy = 0;
    let n = 0;
    for (let i = 0; i < len; i++) {
      const ai = start + i;
      const bi = ai + lag;
      if (bi < 0 || bi >= b.length) continue;
      const x = a[ai] ?? 0;
      const y = b[bi] ?? 0;
      sx += x;
      sy += y;
      sxx += x * x;
      syy += y * y;
      sxy += x * y;
      n++;
    }
    if (n < 100) continue;
    const denom = Math.sqrt(Math.max(1e-9, (sxx - (sx * sx) / n) * (syy - (sy * sy) / n)));
    const corr = (sxy - (sx * sy) / n) / denom;
    if (Math.abs(corr) > Math.abs(best)) best = corr;
  }
  return best;
}

// ---------------------------------------------------------------------------
// Z80 CPU
// ---------------------------------------------------------------------------

describe("Этап 9.4: Z80 CPU", () => {
  it("8-битная арифметика, логика, DAA, флаги и вращения", () => {
    let r = runZ80Program([0x3e, 0x7f, 0xc6, 0x01, 0x76]);
    expect(r.cpu.a).toBe(0x80);
    expect(r.cpu.f & 0x80).toBe(0x80); // S
    expect(r.cpu.f & 0x40).toBe(0); // Z
    expect(r.cpu.f & 0x10).toBe(0x10); // H
    expect(r.cpu.f & 0x04).toBe(0x04); // PV overflow
    expect(r.cpu.f & 0x01).toBe(0); // C
    expect(r.cpu.f & 0x02).toBe(0); // N

    r = runZ80Program([0x3e, 0x00, 0xd6, 0x01, 0x76]);
    expect(r.cpu.a).toBe(0xff);
    expect(r.cpu.f & 0x02).toBe(0x02); // N
    expect(r.cpu.f & 0x01).toBe(0x01); // C
    expect(r.cpu.f & 0x10).toBe(0x10); // H

    r = runZ80Program([
      0x3e, 0x15, 0xc6, 0x27, 0x27, 0x32, 0x00, 0x10,
      0x3e, 0x99, 0xc6, 0x01, 0x27, 0x32, 0x01, 0x10,
      0x3e, 0x42, 0x2f, 0x32, 0x02, 0x10,
      0x3e, 0x81, 0x07, 0x32, 0x03, 0x10,
      0x76,
    ]);
    expect(r.bus.ram[0x1000]).toBe(0x42);
    expect(r.bus.ram[0x1001]).toBe(0x00);
    expect(r.bus.ram[0x1002]).toBe(0xbd);
    expect(r.bus.ram[0x1003]).toBe(0x03);

    r = runZ80Program([0x3e, 0x81, 0x07, 0x76]);
    expect(r.cpu.a).toBe(0x03);
    expect(r.cpu.f & 0x01).toBe(0x01);

    // CP flag semantics
    r = runZ80Program([0x3e, 0x10, 0xfe, 0x10, 0x76]); // CP 0x10
    expect(r.cpu.a).toBe(0x10);
    expect(r.cpu.f & 0x40).toBe(0x40); // Z

    // PV/V: знаковое переполнение 8- и 16-битных ADD/SUB/ADC/SBC/NEG
    const flagsAfter = (code: number[]) => runZ80Program([...code, 0x76]).cpu.f;
    expect(flagsAfter([0x3e, 0xc0, 0xc6, 0xc0]) & 0x04).toBe(0); // -64 + -64 = -128, V=0
    expect(flagsAfter([0x3e, 0x80, 0xc6, 0x80]) & 0x04).toBe(0x04); // -128 + -128 -> 0, V=1
    expect(flagsAfter([0x3e, 0x81, 0xc6, 0x7f]) & 0x04).toBe(0); // -127 + 127 = 0, V=0
    expect(flagsAfter([0x3e, 0x00, 0xd6, 0x80]) & 0x04).toBe(0x04); // 0 - (-128) -> -128, V=1
    expect(flagsAfter([0x3e, 0x80, 0xd6, 0x01]) & 0x04).toBe(0x04); // -128 - 1 -> 127, V=1
    expect(flagsAfter([0x21, 0x00, 0x80, 0x01, 0x00, 0x80, 0xb7, 0xed, 0x4a]) & 0x04).toBe(0x04); // ADC HL 8000+8000
    expect(flagsAfter([0x21, 0x00, 0xc0, 0x01, 0x00, 0xc0, 0xb7, 0xed, 0x4a]) & 0x04).toBe(0); // ADC HL C000+C000
    expect(flagsAfter([0x21, 0x00, 0x80, 0x01, 0x01, 0x00, 0xb7, 0xed, 0x42]) & 0x04).toBe(0x04); // SBC HL 8000-0001 -> 7FFF
    expect(flagsAfter([0x3e, 0x80, 0xed, 0x44]) & 0x04).toBe(0x04); // NEG 80 (-(-128)) -> 80 overflow

    // LD A,I / LD A,R: PV = IFF2, не паритет результата
    r = runZ80Program([0xf3, 0x3e, 0x00, 0xed, 0x57, 0x76]); // DI; LD A,0; LD A,I
    expect(r.cpu.a).toBe(0);
    expect(r.cpu.f & 0x04).toBe(0); // IFF2=0 -> PV=0
    expect(r.cpu.f & 0x40).toBe(0x40); // Z сохраняется
    r = runZ80Program([0xfb, 0x3e, 0x00, 0xed, 0x57, 0x76]); // EI; LD A,0; LD A,I
    expect(r.cpu.f & 0x04).toBe(0x04); // IFF2=1 -> PV=1
    r = runZ80Program([0xf3, 0x3e, 0x01, 0xed, 0x5f, 0x76]); // DI; LD A,1; LD A,R
    expect(r.cpu.f & 0x04).toBe(0);
    r = runZ80Program([0xfb, 0x3e, 0x01, 0xed, 0x5f, 0x76]); // EI; LD A,1; LD A,R
    expect(r.cpu.f & 0x04).toBe(0x04);
  });

  it("CB-биты, сдвиги и 16-битные ED-операции, RLD/RRD", () => {
    let r = runZ80Program([
      0x06, 0x81, // LD B,81
      0xcb, 0xc0, // SET 0,B -> 81
      0xcb, 0xb8, // RES 7,B -> 01
      0xcb, 0x00, // RLC B -> 02
      0xcb, 0x40, // BIT 0,B -> 0 => Z
      0x76,
    ]);
    expect(r.cpu.b).toBe(0x02);
    expect(r.cpu.f & 0x40).toBe(0x40);
    expect(r.cpu.f & 0x01).toBe(0);

    // SBC/ADC HL, negation, LD (nn),rr
    r = runZ80Program([
      0x21, 0x34, 0x12, // LD HL,1234
      0x01, 0x11, 0x11, // LD BC,1111
      0xb7, // OR A -> clear C
      0xed, 0x42, // SBC HL,BC -> 0123
      0x22, 0x00, 0x20, // LD (2000),HL
      0xed, 0x44, // NEG A (A=0) -> 0
      0x76,
    ]);
    expect(r.bus.ram[0x2000]).toBe(0x23);
    expect(r.bus.ram[0x2001]).toBe(0x01);
    expect(r.cpu.a).toBe(0);

    // RLD / RRD
    r = runZ80Program([
      0x21, 0x00, 0x30, // LD HL,3000
      0x36, 0x7a, // LD (HL),7A
      0x3e, 0x31, // LD A,31
      0xed, 0x6f, // RLD -> A=37, (HL)=A1
      0x32, 0x01, 0x30, // LD (3001),A
      0xed, 0x67, // RRD -> обратно (HL)=7A, A=31
      0x32, 0x02, 0x30,
      0x76,
    ]);
    expect(r.bus.ram[0x3000]).toBe(0x7a);
    expect(r.bus.ram[0x3001]).toBe(0x37);
    expect(r.bus.ram[0x3002]).toBe(0x31);
  });

  it("строковые операции LDIR/CPIR/OTIR и IX/IY-адресация (включая DD 36)", () => {
    let r = runZ80Program(
      [
        0x21, 0x00, 0x10, // LD HL,1000 src
        0x11, 0x00, 0x20, // LD DE,2000 dst
        0x01, 0x04, 0x00, // LD BC,0004
        0xed, 0xb0, // LDIR
        0x76,
      ],
      {
        setup(bus) {
          bus.ram[0x1000] = 1;
          bus.ram[0x1001] = 2;
          bus.ram[0x1002] = 3;
          bus.ram[0x1003] = 4;
        },
      },
    );
    expect(Array.from(r.bus.ram.slice(0x2000, 0x2004))).toEqual([1, 2, 3, 4]);
    expect(r.cpu.b).toBe(0);
    expect(r.cpu.c).toBe(0);
    expect(r.cpu.h).toBe(0x10);
    expect(r.cpu.l).toBe(0x04);

    r = runZ80Program(
      [
        0x21, 0x00, 0x10, // LD HL,1000
        0x01, 0x04, 0x00, // LD BC,4
        0x3e, 0x03, // LD A,3
        0xed, 0xb1, // CPIR
        0x76,
      ],
      {
        setup(bus) {
          bus.ram[0x1000] = 1;
          bus.ram[0x1001] = 2;
          bus.ram[0x1002] = 3;
          bus.ram[0x1003] = 4;
        },
      },
    );
    expect(r.cpu.h).toBe(0x10);
    expect(r.cpu.l).toBe(0x03);
    expect(r.cpu.c).toBe(0x01);
    expect(r.cpu.f & 0x40).toBe(0x40);

    r = runZ80Program([
      0x21, 0x00, 0x10, // source
      0x01, 0x02, 0x02, // BC=0x0202 -> 2 байта и 2 итерации OTIR
      0xed, 0xb3, // OTIR
      0x76,
    ], {
      setup(bus) {
        bus.ram[0x1000] = 0xaa;
        bus.ram[0x1001] = 0xbb;
      },
    });
    // OUTI/OTIR выводит по порту BC, затем декрементирует B
    expect(r.bus.outLog).toEqual([
      { port: 0x0202, value: 0xaa },
      { port: 0x0102, value: 0xbb },
    ]);
    expect(r.cpu.b).toBe(0x00);

    r = runZ80Program([
      0xdd, 0x21, 0x00, 0x10, // LD IX,1000
      0xdd, 0x36, 0x02, 0x5a, // LD (IX+2),5A
      0xdd, 0x7e, 0x02, // LD A,(IX+2)
      0x32, 0x00, 0x20,
      0xfd, 0x21, 0x00, 0x10, // LD IY,1000
      0xfd, 0x36, 0x03, 0x77, // LD (IY+3),77
      0xfd, 0x7e, 0x03,
      0x32, 0x01, 0x20,
      // DD CB d op: SET 7,(IX+1)
      0xdd, 0xcb, 0x01, 0xfe,
      0x76,
    ], {
      setup(bus) {
        bus.ram[0x1001] = 0x01;
      },
    });
    expect(r.bus.ram[0x1002]).toBe(0x5a);
    expect(r.bus.ram[0x1003]).toBe(0x77);
    expect(r.bus.ram[0x2000]).toBe(0x5a);
    expect(r.bus.ram[0x2001]).toBe(0x77);
    expect(r.bus.ram[0x1001]).toBe(0x81);

    // DD/FD 66/6E/74/75: при работе с (IX+d)/(IY+d) H/L — обычные регистры, не IXH/IXL
    r = runZ80Program(
      [
        0xdd, 0x21, 0x00, 0x10, // LD IX,1000
        0xdd, 0x66, 0x04, // LD H,(IX+4) -> H=11, IXH остаётся 10
        0xdd, 0x6e, 0x05, // LD L,(IX+5) -> L=22
        0x22, 0x02, 0x20, // LD (2002),HL
        0x21, 0x44, 0x33, // LD HL,3344
        0xdd, 0x74, 0x06, // LD (IX+6),H -> 33
        0xdd, 0x75, 0x07, // LD (IX+7),L -> 44
        0xdd, 0x22, 0x04, 0x20, // LD (2004),IX
        0xfd, 0x21, 0x00, 0x30, // LD IY,3000
        0xfd, 0x66, 0x01, // LD H,(IY+1) -> H=99
        0xfd, 0x75, 0x02, // LD (IY+2),L -> L=44
        0x76,
      ],
      {
        setup(bus) {
          bus.ram[0x1004] = 0x11;
          bus.ram[0x1005] = 0x22;
          bus.ram[0x3001] = 0x99;
        },
      },
    );
    expect(r.bus.ram[0x2002]).toBe(0x22);
    expect(r.bus.ram[0x2003]).toBe(0x11);
    expect(r.bus.ram[0x1006]).toBe(0x33);
    expect(r.bus.ram[0x1007]).toBe(0x44);
    expect(r.bus.ram[0x2004]).toBe(0x00);
    expect(r.bus.ram[0x2005]).toBe(0x10);
    expect(r.cpu.h).toBe(0x99);
    expect(r.bus.ram[0x3002]).toBe(0x44);

    // DDCB с r != 6: операция над (IX+d) + недокументированное копирование в регистр
    r = runZ80Program(
      [
        0xdd, 0x21, 0x00, 0x10, // LD IX,1000
        0xdd, 0xcb, 0x01, 0x00, // RLC (IX+1) (r=B) -> память и B = 03
        0x76,
      ],
      {
        setup(bus) {
          bus.ram[0x1001] = 0x81;
        },
      },
    );
    expect(r.bus.ram[0x1001]).toBe(0x03);
    expect(r.cpu.b).toBe(0x03);
    expect(r.cpu.f & 0x01).toBe(0x01);
  });

  it("стек/CALL/RET/DJNZ, ввод-вывод, прерывания IM1/IM2, NMI и HALT", () => {
    let r = runZ80Program([
      0x31, 0x00, 0x20, // LD SP,2000
      0xcd, 0x10, 0x00, // CALL 0010
      0x76,
      0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
      0x3e, 0x42, // 0010: LD A,42
      0xc9, // RET
    ]);
    expect(r.cpu.a).toBe(0x42);
    expect(r.cpu.halted).toBe(true);

    r = runZ80Program([
      0x06, 0x05, // LD B,5
      0x3e, 0x00,
      0x3c, // INC A
      0x10, 0xfd, // DJNZ -3 -> to INC A
      0x76,
    ]);
    expect(r.cpu.a).toBe(5);

    r = runZ80Program([
      0x01, 0x34, 0x12, // LD BC,1234
      0x3e, 0x55, // LD A,55
      0xed, 0x79, // OUT (C),A
      0x06, 0x00, // LD B,00 -> BC=0034
      0xed, 0x78, // IN A,(C)
      0x76,
    ]);
    expect(r.bus.outLog).toEqual([{ port: 0x1234, value: 0x55 }]);
    expect(r.cpu.a).toBe(0xab);

    // ED 70 IN (C) (без записи в регистр) и ED 71 OUT (C),0
    r = runZ80Program([
      0x01, 0x10, 0x05, // LD BC,0510
      0xed, 0x70, // IN (C) -> только флаги, B остаётся 05
      0xed, 0x71, // OUT (C),0 -> 0 на порт 0510
      0x76,
    ]);
    expect(r.cpu.b).toBe(0x05);
    expect(r.bus.outLog).toEqual([{ port: 0x0510, value: 0x00 }]);

    // EI; HALT; обработчик INT (IM1) по адресу 0x38; RETI возвращает после HALT.
    // INT сбрасывает и IFF1, и IFF2 — без EI в обработчике RETI не включает прерывания.
    const intProgram = new Array<number>(0x50).fill(0);
    intProgram.splice(0, 6, 0x31, 0x00, 0x20, 0xfb, 0x76, 0x76);
    intProgram.splice(0x38, 4, 0x3e, 0x42, 0xed, 0x4d); // LD A,42; RETI
    const bus = new TestZ80Bus();
    for (let i = 0; i < intProgram.length; i++) bus.ram[i] = intProgram[i];
    const cpu = new Z80Cpu(bus);
    cpu.pc = 0;
    cpu.step(); // LD SP
    cpu.step(); // EI
    cpu.step(); // HALT
    expect(cpu.halted).toBe(true);
    cpu.requestInterrupt();
    cpu.step(); // accept interrupt -> 0x38
    expect(cpu.pc).toBe(0x38);
    expect(cpu.iff1).toBe(false);
    expect(cpu.iff2).toBe(false);
    cpu.step(); // LD A,42
    cpu.step(); // RETI
    expect(cpu.pc).toBe(5);
    expect(cpu.a).toBe(0x42);
    expect(cpu.halted).toBe(false);
    expect(cpu.iff1).toBe(false);

    // Обработчик с EI; RETI восстанавливает прерывания через IFF2
    const intProgram2 = new Array<number>(0x50).fill(0);
    intProgram2.splice(0, 6, 0x31, 0x00, 0x20, 0xfb, 0x76, 0x76);
    intProgram2.splice(0x38, 5, 0x3e, 0x43, 0xfb, 0xed, 0x4d); // LD A,43; EI; RETI
    const bus2 = new TestZ80Bus();
    for (let i = 0; i < intProgram2.length; i++) bus2.ram[i] = intProgram2[i];
    const cpu2 = new Z80Cpu(bus2);
    cpu2.pc = 0;
    cpu2.step(); // LD SP
    cpu2.step(); // EI
    cpu2.step(); // HALT
    cpu2.requestInterrupt();
    cpu2.step(); // accept
    cpu2.step(); // LD A,43
    cpu2.step(); // EI
    cpu2.step(); // RETI
    expect(cpu2.a).toBe(0x43);
    expect(cpu2.iff1).toBe(true);

    // NMI поверх INT-обработчика: IFF2 получает старое IFF1 (false), RETN не включает прерывания
    const nmiProgram = new Array<number>(0x80).fill(0);
    nmiProgram.splice(0, 6, 0x31, 0x00, 0x20, 0xfb, 0x76, 0x76);
    nmiProgram.splice(0x38, 4, 0x3e, 0x11, 0xed, 0x4d); // LD A,11; RETI
    nmiProgram.splice(0x66, 4, 0x3e, 0x55, 0xed, 0x45); // LD A,55; RETN
    const bus3 = new TestZ80Bus();
    for (let i = 0; i < nmiProgram.length; i++) bus3.ram[i] = nmiProgram[i];
    const cpu3 = new Z80Cpu(bus3);
    cpu3.pc = 0;
    cpu3.step();
    cpu3.step();
    cpu3.step();
    cpu3.requestInterrupt();
    cpu3.step(); // INT -> 0x38, iff1=false, iff2=false
    cpu3.step(); // LD A,11
    cpu3.requestNmi();
    cpu3.step(); // NMI -> 0x66, iff2=old iff1 (false), iff1=false
    expect(cpu3.pc).toBe(0x66);
    expect(cpu3.iff1).toBe(false);
    expect(cpu3.iff2).toBe(false);
    cpu3.step(); // LD A,55
    cpu3.step(); // RETN
    expect(cpu3.a).toBe(0x55);
    expect(cpu3.iff1).toBe(false);

    // IM2: I=0x10, вектор из (0x10FF)=0x0040
    const im2Bus = new TestZ80Bus();
    const im2: number[] = [
      0xf3, // DI
      0x31, 0x00, 0x20, // LD SP,2000
      0x3e, 0x10, 0xed, 0x47, // LD A,10; LD I,A
      0xed, 0x5e, // IM 2
      0xfb, // EI
      0x76, // HALT
      0x76,
    ];
    for (let i = 0; i < im2.length; i++) im2Bus.ram[i] = im2[i];
    im2Bus.ram[0x10ff] = 0x40;
    im2Bus.ram[0x1100] = 0x00;
    im2Bus.ram[0x40] = 0x3e;
    im2Bus.ram[0x41] = 0x77;
    im2Bus.ram[0x42] = 0xed;
    im2Bus.ram[0x43] = 0x4d;
    const im2Cpu = new Z80Cpu(im2Bus);
    im2Cpu.pc = 0;
    for (let i = 0; i < 10 && im2Cpu.pc !== 0x40; i++) {
      if (i === 7) im2Cpu.requestInterrupt();
      im2Cpu.step();
    }
    expect(im2Cpu.pc).toBe(0x40);
    im2Cpu.step();
    expect(im2Cpu.a).toBe(0x77);

    // NMI -> 0x66
    const nmiBus = new TestZ80Bus();
    const nmiCpu = new Z80Cpu(nmiBus);
    nmiCpu.pc = 0;
    nmiCpu.sp = 0x2000;
    nmiBus.ram[0x2000 - 1] = 0;
    nmiBus.ram[0x66] = 0x76;
    nmiCpu.requestNmi();
    nmiCpu.step();
    expect(nmiCpu.pc).toBe(0x66);

    // неизвестный ED-опкод учитывается и не ломает исполнение
    r = runZ80Program([0xed, 0x00, 0x3e, 0x12, 0x76]);
    expect(r.cpu.a).toBe(0x12);
    expect(r.cpu.unsupportedOpcodes).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// YM2612
// ---------------------------------------------------------------------------

function configureYmChannel1(ym: Ym2612, tl = 0, pan = 0xc0, algorithm = 7): void {
  const write = (port: number, address: number, value: number) => ym.write(port, address, value);
  for (const group of [0, 1, 2, 3]) {
    const offset = group * 4; // ch1 (low bits 0)
    write(0, 0x30 + offset, 0x01); // DT=0, MUL=1
    write(0, 0x40 + offset, tl);
    write(0, 0x50 + offset, 0x1f); // AR=31
    write(0, 0x60 + offset, 0x00); // D1R=0
    write(0, 0x70 + offset, 0x00); // D2R=0
    write(0, 0x80 + offset, 0x0f); // D1L=0, RR=15
  }
  // fnum=1083, block=4 -> ~440 Hz
  write(0, 0xa0, 1083 & 0xff);
  write(0, 0xa4, (4 << 3) | ((1083 >> 8) & 0x07));
  write(0, 0xb0, algorithm & 0x07);
  write(0, 0xb4, pan);
  write(0, 0x28, 0xf0); // key on all operators ch1
}

describe("Этап 9.4: YM2612 и SN76489", () => {
  it("YM2612: FM-тон ~440 Гц, панорама, TL и key-off", () => {
    const ym = new Ym2612();
    configureYmChannel1(ym, 0, 0xc0, 7);
    expect(ym.summary().keyedChannels).toEqual([0]);
    expect(ym.summary().panChannels[0]).toBe(3);
    const samples: number[] = [];
    for (let i = 0; i < 4410; i++) {
      ym.renderSample(44100);
      samples.push(ym.outLeft);
    }
    expect(ym.outLeft).toBeCloseTo(ym.outRight, 6);
    let max = 0;
    for (const s of samples) max = Math.max(max, Math.abs(s));
    expect(max).toBeGreaterThan(0.1);
    let crossings = 0;
    for (let i = 1001; i < samples.length; i++) {
      if (Math.sign(samples[i]) !== Math.sign(samples[i - 1])) crossings++;
    }
    const freq = crossings / 2 / ((samples.length - 1001) / 44100);
    expect(freq).toBeGreaterThan(420);
    expect(freq).toBeLessThan(460);

    // Панорама вправо: левый канал тихий
    const right = new Ym2612();
    configureYmChannel1(right, 0, 0x40, 7);
    for (let i = 0; i < 500; i++) right.renderSample(44100);
    // Этап 12.6: ladder DC даёт небольшой остаток в «тихом» канале, но сигнал справа доминирует.
    expect(Math.abs(right.outLeft)).toBeLessThan(0.05);
    expect(Math.abs(right.outRight)).toBeGreaterThan(Math.abs(right.outLeft) * 3);

    // TL=64 заметно тише TL=0
    const quiet = new Ym2612();
    configureYmChannel1(quiet, 64, 0xc0, 7);
    let quietPeak = 0;
    let loudPeak = 0;
    for (let i = 0; i < 2000; i++) {
      quiet.renderSample(44100);
      quietPeak = Math.max(quietPeak, Math.abs(quiet.outLeft));
      ym.renderSample(44100);
      loudPeak = Math.max(loudPeak, Math.abs(ym.outLeft));
    }
    expect(quietPeak).toBeLessThan(loudPeak * 0.5);

    // key-off -> release и затухание
    ym.write(0, 0x28, 0x00);
    for (let i = 0; i < 2205; i++) ym.renderSample(44100);
    const end = Math.abs(ym.outLeft) + Math.abs(ym.outRight);
    // После release остаётся только DC ladder (±128..768/32768), тона уже нет.
    expect(end).toBeLessThan(0.06);
    expect(end).toBeGreaterThan(0.03);
    expect(ym.summary().keyedChannels).toEqual([]);

    // clockHz участвует в расчёте частоты: удвоенный клок -> ~880 Гц
    const fast = new Ym2612({ clockHz: 7670453 * 2 });
    configureYmChannel1(fast, 0, 0xc0, 7);
    const fastSamples: number[] = [];
    for (let i = 0; i < 4410; i++) {
      fast.renderSample(44100);
      fastSamples.push(fast.outLeft);
    }
    let fastCrossings = 0;
    for (let i = 1001; i < fastSamples.length; i++) {
      if (Math.sign(fastSamples[i]) !== Math.sign(fastSamples[i - 1])) fastCrossings++;
    }
    const fastFreq = fastCrossings / 2 / ((fastSamples.length - 1001) / 44100);
    expect(fastFreq).toBeGreaterThan(840);
    expect(fastFreq).toBeLessThan(920);
  });

  it("YM2612: DAC на канале 6, масштаб, статус таймера и сводка", () => {
    const ym = new Ym2612();
    ym.write(1, 0xb6, 0xc0); // pan ch6 both
    ym.write(0, 0x2b, 0x80); // DAC enable
    ym.write(0, 0x2a, 0xff);
    ym.renderSample(44100);
    // Этап 12.6: масштаб микса 0.217 (калибровка по RMS с оракулом) + DC ladder YM2612:
    // 5 незадействованных каналов и DAC>=0 дают по +128/32768 (итого 768/32768).
    expect(ym.outLeft).toBeCloseTo(((0xff - 0x80) / 128) * 1.28 * 0.217 + 768 / 32768, 5);
    expect(ym.outRight).toBeCloseTo(((0xff - 0x80) / 128) * 1.28 * 0.217 + 768 / 32768, 5);
    ym.write(0, 0x2a, 0x00);
    ym.renderSample(44100);
    // DAC<0: канал 6 с pan L+R даёт -(4-1)*32=-96, остальные 5 каналов +128 => 544/32768.
    expect(ym.outLeft).toBeCloseTo((-128 / 128) * 1.28 * 0.217 + 544 / 32768, 5);
    ym.write(0, 0x2a, 0x80);
    ym.renderSample(44100);
    expect(ym.outLeft).toBeCloseTo(768 / 32768, 5);
    expect(ym.summary().dacEnabled).toBe(true);
    expect(ym.summary().dacValue).toBe(0x80);

    // Таймер A (период 1) + быстрый клок по регистру 0x27 и сброс по чтению
    const timer = new Ym2612();
    timer.write(0, 0x24, 0xff);
    timer.write(0, 0x25, 0x03);
    timer.write(0, 0x27, 0x05); // load+enable A
    for (let i = 0; i < 20; i++) timer.renderSample(44100);
    expect((timer.readStatus() & 0x01) !== 0).toBe(true);
    expect(timer.readStatus() & 0x01).toBe(0);
    expect(timer.summary().writes).toBeGreaterThanOrEqual(3);

    // Таймер B: тик = clock/1152, период 256-N; при N=0xFE (период 2) флаг не раньше ~14 сэмплов
    const timerB = new Ym2612();
    timerB.write(0, 0x26, 0xfe);
    timerB.write(0, 0x27, 0x0a); // load+enable B
    for (let i = 0; i < 3; i++) timerB.renderSample(44100);
    expect((timerB.readStatus() & 0x02) !== 0).toBe(false);
    for (let i = 0; i < 20; i++) timerB.renderSample(44100);
    expect((timerB.readStatus() & 0x02) !== 0).toBe(true);
    expect(timerB.readStatus() & 0x02).toBe(0);

    // Частичный key-on/off: сброшенный бит маски выключает соответствующий оператор
    const partial = new Ym2612();
    configureYmChannel1(partial, 0, 0xc0, 7);
    expect(partial.summary().keyedChannels).toEqual([0]);
    partial.write(0, 0x28, 0xe0);
    expect(partial.channels[0].keyOnMask).toBe(0x0e);
    expect(partial.channels[0].operators[0].stage).toBe(4); // release
    expect(partial.channels[0].operators[1].stage).not.toBe(0);
    partial.write(0, 0x28, 0x00);
    expect(partial.summary().keyedChannels).toEqual([]);
    for (const op of partial.channels[0].operators) expect(op.stage).toBe(4);
  });

  it("SN76489: тон 440 Гц, аттенюатор/тишина, шум и reset", () => {
    const psg = new Sn76489();
    expect(psg.summary().volumes).toEqual([15, 15, 15, 15]); // после сброса тишина
    psg.write(0x8e); // ch0 period low nibble E
    psg.write(0x0f); // period high bits -> 0x0FE = 254 (~440 Hz)
    psg.write(0x90);
    psg.write(0x00); // volume 0
    expect(psg.summary().periods[0]).toBe(254);
    expect(psg.summary().volumes[0]).toBe(0);
    const samples: number[] = [];
    for (let i = 0; i < 2205; i++) {
      psg.renderSample(44100);
      samples.push(psg.out);
    }
    let crossings = 0;
    for (let i = 1; i < samples.length; i++) {
      if (Math.sign(samples[i]) !== Math.sign(samples[i - 1])) crossings++;
    }
    const freq = crossings / 2 / (samples.length / 44100);
    expect(freq).toBeGreaterThan(420);
    expect(freq).toBeLessThan(460);
    const loudPeak = Math.max(...samples.map((s) => Math.abs(s)));
    expect(loudPeak).toBeCloseTo(0.065, 3);

    psg.write(0x94); // volume 4 (~8 dB тише)
    let quietPeak = 0;
    for (let i = 0; i < 1000; i++) {
      psg.renderSample(44100);
      quietPeak = Math.max(quietPeak, Math.abs(psg.out));
    }
    expect(quietPeak).toBeLessThan(loudPeak * 0.5);

    psg.write(0x9f); // volume 15 = полная тишина (не 30 дБ!)
    for (let i = 0; i < 10; i++) psg.renderSample(44100);
    expect(Math.abs(psg.out)).toBe(0);

    // Шум: control 0x04 = white, volume 0
    const noise = new Sn76489();
    noise.write(0xe4);
    noise.write(0xf0);
    noise.write(0x00);
    let changes = 0;
    let prev = 0;
    for (let i = 0; i < 2000; i++) {
      noise.renderSample(44100);
      const level = Math.sign(noise.out);
      if (i > 10 && level !== prev) changes++;
      prev = level;
    }
    expect(changes).toBeGreaterThan(20);
    expect(noise.summary().noiseControl).toBe(4);

    // Частота шума: rate 0 в 4 раза быстрее rate 2 (clock/512 vs clock/2048)
    const countNoiseChanges = (control: number): number => {
      const chip = new Sn76489();
      chip.write(0xe0 | control);
      chip.write(0xf0);
      chip.write(0x00);
      let count = 0;
      let prevSign = 0;
      for (let i = 0; i < 4410; i++) {
        chip.renderSample(44100);
        const sign = Math.sign(chip.out);
        if (i > 20 && sign !== prevSign) count++;
        prevSign = sign;
      }
      return count;
    };
    const fastNoise = countNoiseChanges(0x04);
    const slowNoise = countNoiseChanges(0x06);
    expect(slowNoise).toBeGreaterThan(10);
    expect(fastNoise).toBeGreaterThan(slowNoise * 2.2);

    psg.reset();
    expect(psg.summary().volumes).toEqual([15, 15, 15, 15]);
    expect(psg.summary().lfsr).toBe(0x7fff);
  });
});

// ---------------------------------------------------------------------------
// GenesisSound и интеграция с эмулятором
// ---------------------------------------------------------------------------

describe("Этап 9.4: handshake 68k↔Z80 и захват PCM", () => {
  it("bus request/reset/Z80 RAM/bank window/порты 68k", () => {
    const rom = new Uint8Array(0x20000);
    rom[0x8000] = 0x5a;
    rom[0x18000] = 0xa5;
    const sound = new GenesisSound(rom);

    expect(sound.z80Reset).toBe(true);
    expect(sound.busGranted).toBe(false);
    // пока reset удерживается, окно Z80 RAM недоступно даже при запросе
    // bus request при удержанном reset: чтение bit0/word отражает запрос, но окно ещё закрыто
    sound.write68k16(0xa11100, 0x0100);
    expect(sound.busRequested).toBe(true);
    expect(sound.busGranted).toBe(false);
    expect(sound.read68k8(0xa11100)).toBe(0x00);
    expect(sound.read68k16(0xa11100)).toBe(0x0000);
    sound.write68k16(0xa11100, 0x0000);

    // release reset -> request bus -> окно доступно
    sound.write68k16(0xa11200, 0x0100);
    expect(sound.z80Reset).toBe(false);
    sound.write68k16(0xa11100, 0x0100);
    expect(sound.busGranted).toBe(true);
    expect(sound.read68k16(0xa11100)).toBe(0x0000);
    sound.write68k16(0xa00000, 0x1234);
    expect(sound.read68k8(0xa00000)).toBe(0x12);
    expect(sound.read68k8(0xa00001)).toBe(0x34);
    expect(sound.read68k16(0xa00000)).toBe(0x1234);

    // bank register (68k window 0xA06000) -> Z80 окно 0x8000-0xFFFF
    sound.write68k16(0xa06000, 0x0001);
    expect(sound.bank).toBe(1);
    expect(sound.read8(0x8000)).toBe(0x5a);
    sound.write68k16(0xa06000, 0x0003);
    expect(sound.bank).toBe(3);
    expect(sound.read8(0x8000)).toBe(0xa5);
    // Z80-запись банка: 9-битный сдвиговый регистр (LSB-first, только бит 0 данных)
    sound.write8(0x6000, 0x01);
    expect(sound.bank).toBe(0x101); // (0x003 >> 1) | (1 << 8)
    for (let i = 0; i < 8; i++) sound.write8(0x6000, 0x00);
    expect(sound.bank).toBe(0x01);
    // 68k не может писать в Z80 RAM после освобождения шины
    sound.write68k16(0xa11100, 0x0000);
    expect(sound.busGranted).toBe(false);
    sound.write68k16(0xa00000, 0xffff);
    expect(sound.read8(0x0000)).toBe(0x12);
    expect(sound.read8(0x0001)).toBe(0x34);

    // 68k-порты YM2612 (0xA04000..3) и PSG (0xC00011)
    sound.write68k16(0xa11200, 0x0100);
    sound.write68k16(0xa11100, 0x0100);
    sound.write68k8(0xa04000, 0x2b);
    sound.write68k8(0xa04001, 0x80);
    expect(sound.ym.summary().dacEnabled).toBe(true);
    sound.write68k8(0xc00011, 0x9f);
    expect(sound.psg.summary().volumes[0]).toBe(15);
    sound.write68k8(0xc00011, 0x90);
    expect(sound.psg.summary().volumes[0]).toBe(0);

    // reset Z80 не сбрасывает YM/PSG (только сам Z80); полный reset() — сбрасывает всё
    sound.write68k16(0xa11100, 0x0000);
    sound.write68k16(0xa11200, 0x0000);
    expect(sound.z80Reset).toBe(true);
    expect(sound.z80.pc).toBe(0);
    expect(sound.ym.summary().dacEnabled).toBe(true);
    sound.reset();
    expect(sound.ym.summary().dacEnabled).toBe(false);
    expect(sound.psg.summary().volumes).toEqual([15, 15, 15, 15]);
  });

  it("word-доступ на стыке PSG/VDP не теряет ни PSG, ни VDP-байт", () => {
    const memory = new GenesisMemory(new Uint8Array(0x1000));
    // Mode 5 (иначе control-порт не принимает двухсловные команды)
    memory.write16(0xc00004, 0x8104);
    // Установить VRAM-адрес записи 0x100
    memory.write16(0xc00004, 0x4000 | 0x100);
    memory.write16(0xc00004, 0x0000);
    // 0xC00010 (VDP data mirror) + 0xC00011 (PSG): word 0xAB8E
    memory.write16(0xc00010, 0xab8e);
    expect(Array.from(memory.vdp.vram.slice(0x100, 0x102))).toEqual([0xab, 0xab]);
    expect(memory.sound.psg.summary().latchChannel).toBe(0);
    expect(memory.sound.psg.summary().latchType).toBe("tone");
    expect(memory.sound.psg.summary().periods[0] & 0x0f).toBe(0x0e);

    // Чтение слова: старший байт из VDP, младший (PSG) = 0xFF
    memory.write16(0xc00004, 0x100 & 0x3fff);
    memory.write16(0xc00004, 0x0000);
    expect(memory.read16(0xc00010)).toBe(0xabff);
    // Байтовая запись в зеркало PSG 0xC00013 работает
    memory.write8(0xc00013, 0x8f);
    expect(memory.sound.psg.summary().periods[0] & 0x0f).toBe(0x0f);
    memory.write8(0xc00013, 0x0f);
    expect(memory.sound.psg.summary().periods[0]).toBe(0xff);
  });

  it("Z80 исполняет программу из RAM через handshake, пишет в PSG/YM и даёт PCM", () => {
    const sound = new GenesisSound(new Uint8Array(0x1000), { captureAudio: true });
    const program = buildZ80PsgAndDacProgram(254, 0x55).bytes;
    // release reset -> request bus
    sound.write68k16(0xa11200, 0x0100);
    sound.write68k16(0xa11100, 0x0100);
    for (let i = 0; i < program.length; i++) sound.write68k8(0xa00000 + i, program[i]);
    // release bus; pulse reset so Z80 starts at 0
    sound.write68k16(0xa11100, 0x0000);
    sound.write68k16(0xa11200, 0x0000);
    sound.write68k16(0xa11200, 0x0100);

    sound.advance(200000);
    const summary = sound.summary();
    expect(summary.z80.steps).toBeGreaterThan(5);
    expect(summary.z80.halted).toBe(true);
    expect(summary.z80.unsupportedOpcodes).toBe(0);
    expect(summary.psg.periods[0]).toBe(254);
    expect(summary.psg.volumes[0]).toBe(0);
    expect(summary.ym.dacEnabled).toBe(true);
    expect(summary.ym.dacValue).toBe(0x55);
    expect(summary.ym.panChannels[5]).toBe(3);

    const capture = sound.getAudioCapture();
    expect(capture).not.toBeNull();
    expect(capture!.sampleRate).toBe(44100);
    expect(capture!.channels).toBe(2);
    expect(capture!.frames).toBe(Math.floor((200000 * 44100) / M68K_CLOCK_HZ));
    expect(capture!.bytes).toBe(capture!.frames * 4);
    expect(rms(capture!.pcm)).toBeGreaterThan(100);

    // Пауза Z80 при bus request
    const stepsBefore = sound.summary().z80.steps;
    sound.write68k16(0xa11100, 0x0100);
    sound.advance(100000);
    expect(sound.summary().z80.steps).toBe(stepsBefore);

    // Детерминизм захвата
    const sound2 = new GenesisSound(new Uint8Array(0x1000), { captureAudio: true });
    sound2.reset();
    sound2.write68k16(0xa11200, 0x0100);
    sound2.write68k16(0xa11100, 0x0100);
    for (let i = 0; i < program.length; i++) sound2.write68k8(0xa00000 + i, program[i]);
    sound2.write68k16(0xa11100, 0x0000);
    sound2.write68k16(0xa11200, 0x0000);
    sound2.write68k16(0xa11200, 0x0100);
    sound2.advance(200000);
    expect(sound2.getAudioCapture()!.pcmBase64).toBe(capture!.pcmBase64);
    expect(sound2.summary().z80.steps).toBe(summary.z80.steps);
  });

  it("runM68kEmulator: синтетический ROM с handshake, PCM, Z80 RAM и валидацией", () => {
    const rom = buildHandshakeRom(buildZ80PsgAndDacProgram(254, 0x55).bytes);
    const result = runM68kEmulator(rom, {
      exceptionMode: "vector",
      sentinelReturn: false,
      maxFrames: 2,
      maxSteps: 2_000_000,
      traceLimit: 0,
      captureAudio: true,
      includeSoundMemory: true,
    });
    expect(result.stopReason).toBe("frame-limit");
    expect(result.sound.z80Reset).toBe(false);
    expect(result.sound.busRequested).toBe(false);
    expect(result.sound.z80.steps).toBeGreaterThan(5);
    expect(result.sound.z80.halted).toBe(true);
    expect(result.sound.psg.periods[0]).toBe(254);
    expect(result.sound.psg.volumes[0]).toBe(0);
    expect(result.sound.ym.dacEnabled).toBe(true);
    expect(result.sound.ym.dacValue).toBe(0x55);
    expect(result.audio).toBeDefined();
    expect(result.audio!.sampleRate).toBe(44100);
    expect(result.audio!.channels).toBe(2);
    expect(result.audio!.frames).toBe(Math.floor((result.cycles * 44100) / M68K_CLOCK_HZ));
    expect(result.audio!.bytes).toBe(result.audio!.frames * 4);
    const pcm = decodePcmBase64(result.audio!.pcmBase64);
    expect(rms(pcm)).toBeGreaterThan(100);
    expect(result.soundMemory).toBeDefined();
    const z80Ram = Buffer.from(result.soundMemory!.z80RamBase64, "base64");
    expect(z80Ram.length).toBe(0x2000);
    expect(z80Ram[0]).toBe(0xf3);
    expect(result.warnings.some((w) => w.includes("approximate"))).toBe(true);

    // Детерминизм
    const again = runM68kEmulator(rom, {
      exceptionMode: "vector",
      sentinelReturn: false,
      maxFrames: 2,
      maxSteps: 2_000_000,
      traceLimit: 0,
      captureAudio: true,
    });
    expect(again.audio!.pcmBase64).toBe(result.audio!.pcmBase64);
    expect(again.sound).toEqual(result.sound);

    // Другая частота захвата
    const halfRate = runM68kEmulator(rom, {
      exceptionMode: "vector",
      sentinelReturn: false,
      maxFrames: 1,
      maxSteps: 2_000_000,
      traceLimit: 0,
      captureAudio: true,
      audioSampleRate: 22050,
    });
    expect(halfRate.audio!.sampleRate).toBe(22050);
    expect(halfRate.audio!.frames).toBeGreaterThan(350);
    expect(halfRate.audio!.frames).toBeLessThan(380);

    // Без captureAudio поле audio отсутствует
    const noCapture = runM68kEmulator(rom, {
      exceptionMode: "vector",
      sentinelReturn: false,
      maxFrames: 1,
      maxSteps: 2_000_000,
      traceLimit: 0,
    });
    expect(noCapture.audio).toBeUndefined();
    expect(noCapture.sound.audio.generatedSamples).toBeGreaterThan(0);

    // Валидация
    expect(() => runM68kEmulator(rom, { audioSampleRate: 100 })).toThrow(/audioSampleRate/);
    expect(() => runM68kEmulator(rom, { audioSampleRate: 999999 })).toThrow(/audioSampleRate/);
    expect(() => runM68kEmulator(rom, { audioSampleRate: 44100.5 })).toThrow(/audioSampleRate/);
  });

  it("EmulatorStateTool: captureAudio/audioSampleRate/includeSoundMemory и ошибки", async () => {
    const ws = makeTmpWorkspaceForSound();
    const prev = process.env.WORKSPACE_PATH;
    process.env.WORKSPACE_PATH = ws.root;
    try {
      const romPath = path.join(ws.root, "roms", "sound-probe.gen");
      fs.writeFileSync(romPath, buildHandshakeRom(buildZ80PsgAndDacProgram(254, 0x55).bytes));
      const tool = new EmulatorStateTool();
      const ok = await tool.execute({
        romPath,
        maxFrames: 2,
        maxSteps: 100_000,
        traceLimit: 0,
        captureAudio: true,
        audioSampleRate: 22050,
        includeSoundMemory: true,
      });
      expect(ok.success).toBe(true);
      const data = ok.data as {
        sound: {
          z80: { halted: boolean; steps: number; pc: string };
          ym: { dacEnabled: boolean; dacValue: number };
          psg: { periods: number[]; volumes: number[] };
        };
        audio?: { sampleRate: number; frames: number; bytes: number; pcmBase64: string };
        soundMemory?: { z80RamBase64: string };
        warnings: string[];
      };
      expect(data.sound.z80.halted).toBe(true);
      expect(data.sound.ym.dacEnabled).toBe(true);
      expect(data.sound.ym.dacValue).toBe(0x55);
      expect(data.sound.psg.periods[0]).toBe(254);
      expect(data.audio?.sampleRate).toBe(22050);
      expect(data.audio?.frames).toBeGreaterThan(350);
      expect(Buffer.from(data.audio!.pcmBase64, "base64").length).toBe(data.audio!.bytes);
      expect(Buffer.from(data.soundMemory!.z80RamBase64, "base64").length).toBe(0x2000);
      expect(data.warnings.some((w) => w.includes("approximate"))).toBe(true);

      const badRate = await tool.execute({ romPath, audioSampleRate: 10 });
      expect(badRate.success).toBe(false);
      expect(badRate.error).toMatch(/audioSampleRate/);
      const badCapture = await tool.execute({ romPath, captureAudio: "yes" });
      expect(badCapture.success).toBe(false);
      expect(badCapture.error).toMatch(/captureAudio/);
      const badMemory = await tool.execute({ romPath, includeSoundMemory: 1 });
      expect(badMemory.success).toBe(false);
      expect(badMemory.error).toMatch(/includeSoundMemory/);
    } finally {
      if (prev === undefined) delete process.env.WORKSPACE_PATH;
      else process.env.WORKSPACE_PATH = prev;
      ws.cleanup();
    }
  });

  it("CLI render-audio: WAV в extracted/ и валидация аргументов", () => {
    const ws = makeTmpWorkspaceForSound();
    try {
      const romPath = path.join(ws.root, "roms", "sound-probe.gen");
      fs.writeFileSync(romPath, buildDirectPsgRom(254));
      const distEntry = path.join(process.cwd(), "dist", "index.js");
      const env = { ...process.env, WORKSPACE_PATH: ws.root };
      const ok = spawnSync(
        process.execPath,
        [distEntry, "render-audio", romPath, "2", "extracted/testgame/audio.wav", "--sample-rate", "44100"],
        { encoding: "utf8", env },
      );
      expect(ok.status).toBe(0);
      expect(ok.stdout).toContain("Audio: 44100 Hz stereo");
      expect(ok.stdout).toContain("WAV saved:");
      expect(ok.stdout).toContain("nonzero");
      const wavPath = path.join(ws.root, "extracted", "testgame", "audio.wav");
      const wav = fs.readFileSync(wavPath);
      expect(wav.subarray(0, 4).toString("ascii")).toBe("RIFF");
      expect(wav.subarray(8, 12).toString("ascii")).toBe("WAVE");
      expect(wav.length).toBeGreaterThan(44);

      const badRate = spawnSync(
        process.execPath,
        [distEntry, "render-audio", romPath, "1", "--sample-rate", "100"],
        { encoding: "utf8", env },
      );
      expect(badRate.status).not.toBe(0);
      expect(badRate.stderr).toMatch(/sample-rate/);

      const badExt = spawnSync(
        process.execPath,
        [distEntry, "render-audio", romPath, "1", "extracted/x.mp3"],
        { encoding: "utf8", env },
      );
      expect(badExt.status).not.toBe(0);
      expect(badExt.stderr).toMatch(/\.wav/);

      const extra = spawnSync(
        process.execPath,
        [distEntry, "render-audio", romPath, "1", "extracted/x.wav", "extra"],
        { encoding: "utf8", env },
      );
      expect(extra.status).not.toBe(0);
      expect(extra.stderr).toMatch(/Unexpected argument/);
    } finally {
      ws.cleanup();
    }
  });
});

function makeTmpWorkspaceForSound() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agr-sound-test-"));
  fs.mkdirSync(path.join(root, "roms"), { recursive: true });
  fs.mkdirSync(path.join(root, "extracted"), { recursive: true });
  return {
    root,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
  };
}

// ---------------------------------------------------------------------------
// Сверка PCM с headless-эталоном (Genesis Plus GX)
// ---------------------------------------------------------------------------

describe.skipIf(!oracleAvailable)("Этап 9.4: сверка PCM с эталоном (Genesis Plus GX)", () => {
  it("PSG: прямая запись 68k -> тон 440 Гц, форма и частота совпадают с эталоном", async () => {
    const { runOracle } = await import("@ai-gen-reverser/extractor/oracle/headless-oracle.js");
    const rom = buildDirectPsgRom(254);
    const oracle = await runOracle({ rom, frames: 4, includeAudioWav: true, includeFrameDigests: false });
    const ours = runM68kEmulator(rom, {
      exceptionMode: "vector",
      sentinelReturn: false,
      maxFrames: 4,
      maxSteps: 1_000_000,
      traceLimit: 0,
      captureAudio: true,
    });
    expect(ours.audio).toBeDefined();
    const wav = Buffer.from(oracle.audio.wavBase64 ?? "", "base64");
    const oracleSamples = new Int16Array(Math.floor((wav.length - 44) / 4));
    for (let i = 0; i < oracleSamples.length; i++) oracleSamples[i] = wav.readInt16LE(44 + i * 4);
    const ourSamples = decodePcmBase64(ours.audio!.pcmBase64);
    expect(Math.abs(oracleSamples.length - ourSamples.length)).toBeLessThan(20);
    expect(rms(oracleSamples, 1000, 2500)).toBeGreaterThan(100);
    expect(rms(ourSamples, 1000, 2500)).toBeGreaterThan(100);
    // амплитуда PSG согласована по RMS с эталоном (в пределах 20%)
    const oracleRms = rms(oracleSamples, 1000, 2500);
    const ourRms = rms(ourSamples, 1000, 2500);
    expect(Math.abs(ourRms / oracleRms - 1)).toBeLessThan(0.2);
    const corr = bestAbsCorrelation(oracleSamples, ourSamples, 1000, 1500, 160);
    expect(Math.abs(corr)).toBeGreaterThan(0.8);
    // одинаковое число полупериодов за окно (частота совпадает)
    const crossings = (samples: Int16Array) => {
      let count = 0;
      for (let i = 1001; i < 2500; i++) {
        if (Math.sign(samples[i]) !== Math.sign(samples[i - 1])) count++;
      }
      return count;
    };
    expect(Math.abs(crossings(oracleSamples) - crossings(ourSamples))).toBeLessThanOrEqual(2);
  });

  it("Z80 handshake + memory-mapped PSG: программа из RAM звучит так же, как у эталона", async () => {
    const { runOracle } = await import("@ai-gen-reverser/extractor/oracle/headless-oracle.js");
    const rom = buildHandshakeRom(buildZ80PsgAndDacProgram(254, 0x55).bytes);
    const oracle = await runOracle({ rom, frames: 4, includeAudioWav: true, includeFrameDigests: false });
    const ours = runM68kEmulator(rom, {
      exceptionMode: "vector",
      sentinelReturn: false,
      maxFrames: 4,
      maxSteps: 1_000_000,
      traceLimit: 0,
      captureAudio: true,
    });
    expect(ours.sound.z80.steps).toBeGreaterThan(5);
    expect(ours.sound.z80.halted).toBe(true);
    expect(ours.sound.psg.periods[0]).toBe(254);
    expect(ours.audio).toBeDefined();
    const wav = Buffer.from(oracle.audio.wavBase64 ?? "", "base64");
    const oracleSamples = new Int16Array(Math.floor((wav.length - 44) / 4));
    for (let i = 0; i < oracleSamples.length; i++) oracleSamples[i] = wav.readInt16LE(44 + i * 4);
    const ourSamples = decodePcmBase64(ours.audio!.pcmBase64);
    expect(rms(oracleSamples, 1000, 2500)).toBeGreaterThan(50);
    expect(rms(ourSamples, 1000, 2500)).toBeGreaterThan(50);
    const corr = bestAbsCorrelation(oracleSamples, ourSamples, 1000, 1200, 200);
    expect(Math.abs(corr)).toBeGreaterThan(0.75);
  });

  it("YM2612 DAC: запись через 68k после bus grant даёт тот же уровень DC, что у эталона", async () => {
    const { runOracle } = await import("@ai-gen-reverser/extractor/oracle/headless-oracle.js");
    for (const value of [0x00, 0x40, 0x80, 0xff]) {
      const rom = buildYmDacRom(value);
      const oracle = await runOracle({ rom, frames: 3, includeAudioWav: true, includeFrameDigests: false });
      const ours = runM68kEmulator(rom, {
        exceptionMode: "vector",
        sentinelReturn: false,
        maxFrames: 3,
        maxSteps: 1_000_000,
        traceLimit: 0,
        captureAudio: true,
      });
      const wav = Buffer.from(oracle.audio.wavBase64 ?? "", "base64");
      const oracleSamples = new Int16Array(Math.floor((wav.length - 44) / 4));
      for (let i = 0; i < oracleSamples.length; i++) oracleSamples[i] = wav.readInt16LE(44 + i * 4);
      const ourSamples = decodePcmBase64(ours.audio!.pcmBase64);
      if (value === 0x80) {
        const oracleMean = oracleSamples.slice(-500).reduce((a, b) => a + b, 0) / 500;
        const ourMean = ourSamples.slice(-500).reduce((a, b) => a + b, 0) / 500;
        expect(Math.abs(oracleMean)).toBeLessThan(60);
        expect(Math.abs(ourMean)).toBeLessThan(60);
        expect(ours.sound.ym.dacEnabled).toBe(true);
        expect(ours.sound.ym.dacValue).toBe(value);
        continue;
      }
      const peak = (samples: Int16Array) => {
        let index = 0;
        let value = 0;
        for (let i = 0; i < Math.min(samples.length, 1500); i++) {
          if (Math.abs(samples[i]) > Math.abs(value)) {
            value = samples[i];
            index = i;
          }
        }
        return { index, value };
      };
      const oraclePeak = peak(oracleSamples);
      const ourPeak = peak(ourSamples);
      const expectedSign = value < 0x80 ? -1 : 1;
      expect(Math.sign(oraclePeak.value)).toBe(expectedSign);
      expect(Math.sign(ourPeak.value)).toBe(expectedSign);
      // амплитуда ступени DAC и форма экспоненциального спада (AC-фильтр) совпадают
      // Этап 12.6: модель DAC — unsigned-ступень * gain 0.217 + DC ladder; расхождение пика с
      // оракулом до 20% (на value=0x00 DC ladder частично гасит отрицательную ступень).
      expect(Math.abs(ourPeak.value / oraclePeak.value - 1)).toBeLessThan(0.2);
      const len = Math.min(800, oracleSamples.length - oraclePeak.index - 10);
      const corr = bestAbsCorrelation(
        oracleSamples.subarray(oraclePeak.index).slice(0, len),
        ourSamples.subarray(ourPeak.index).slice(0, len),
        0,
        len,
        5,
      );
      expect(Math.abs(corr)).toBeGreaterThan(0.95);
      expect(ours.sound.ym.dacEnabled).toBe(true);
      expect(ours.sound.ym.dacValue).toBe(value);
    }
  });
});
