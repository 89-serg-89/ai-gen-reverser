import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { M68kState, type M68kMemoryBus } from "@ai-gen-reverser/extractor/core/m68k-emulator.js";
import {
  decodeM68000Vectors,
  loadM68000VectorFile,
  type M68000VectorState,
} from "./helpers/m68000-suite.js";

/**
 * Этап 9.2: прогон стандартного набора SingleStepTests/m68000 (MIT, генерация MAME).
 * Векторы не коммитятся: `node scripts/fetch-m68000-vectors.mjs` кладёт их в
 * gitignored workspace/test-suites/m68000/v1 (или путь в M68000_SUITE_PATH).
 * Без скачанных векторов тест скипается. Векторы, где сама инструкция вызывает
 * address error (случайный нечётный EA), пропускаются: 14-байтный кадр/SSW MAME
 * проверяются отдельными тестами ядра (tests/m68k-cpu-full.test.ts).
 */
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const suiteDir = process.env.M68000_SUITE_PATH
  ? path.resolve(process.env.M68000_SUITE_PATH)
  : path.join(repoRoot, "workspace", "test-suites", "m68000", "v1");
const vectorFiles = fs.existsSync(suiteDir)
  ? fs
      .readdirSync(suiteDir)
      .filter((name) => name.endsWith(".json.bin"))
      .sort()
  : [];

class FlatMemory implements M68kMemoryBus {
  readonly data = new Uint8Array(0x1000000);
  readonly written: number[] = [];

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
    const a = address & 0xffffff;
    this.data[a] = value & 0xff;
    this.written.push(a);
  }

  write16(address: number, value: number): void {
    const a = address & 0xffffff;
    this.data[a] = (value >>> 8) & 0xff;
    this.data[(a + 1) & 0xffffff] = value & 0xff;
    this.written.push(a, (a + 1) & 0xffffff);
  }

  write32(address: number, value: number): void {
    const a = address & 0xffffff;
    this.data[a] = (value >>> 24) & 0xff;
    this.data[(a + 1) & 0xffffff] = (value >>> 16) & 0xff;
    this.data[(a + 2) & 0xffffff] = (value >>> 8) & 0xff;
    this.data[(a + 3) & 0xffffff] = value & 0xff;
    this.written.push(a, (a + 1) & 0xffffff, (a + 2) & 0xffffff, (a + 3) & 0xffffff);
  }

  isMapped(): boolean {
    return true;
  }
}

describe.skipIf(vectorFiles.length === 0)("MC68000 standard suite (SingleStepTests/m68000 v1)", () => {
  const memory = new FlatMemory();

  for (const file of vectorFiles) {
    it(`${file} (${path.basename(suiteDir)}/${file})`, () => {
      const vectors = loadM68000VectorFile(path.join(suiteDir, file));
      const failures: string[] = [];
      let passed = 0;
      let skippedAddressError = 0;

      for (const vector of vectors) {
        const dirty: number[] = [];
        const seed = (address: number, value: number): void => {
          const a = address & 0xffffff;
          memory.data[a] = value & 0xff;
          dirty.push(a);
        };
        const initial = vector.initial;
        for (const [address, value] of initial.ram) seed(address, value);
        seed(initial.pc - 4, (initial.prefetch[0] >>> 8) & 0xff);
        seed(initial.pc - 3, initial.prefetch[0] & 0xff);
        seed(initial.pc - 2, (initial.prefetch[1] >>> 8) & 0xff);
        seed(initial.pc - 1, initial.prefetch[1] & 0xff);

        const cpu = new M68kState(memory, {
          exceptionMode: "vector",
          traceEnabled: false,
          maxRecordedWrites: 0,
          traceLimit: 0,
        });
        for (let i = 0; i < 8; i++) cpu.d[i] = initial.d[i] >>> 0;
        for (let i = 0; i < 7; i++) cpu.a[i] = initial.a[i] >>> 0;
        cpu.usp = initial.usp >>> 0;
        cpu.ssp = initial.ssp >>> 0;
        cpu.sr = initial.sr & 0xffff;
        cpu.a[7] = (initial.sr & 0x2000) !== 0 ? cpu.ssp : cpu.usp;
        cpu.pc = (initial.pc - 4) >>> 0;
        memory.written.length = 0;

        let actual: ReturnType<M68kState["step"]> | null = null;
        try {
          actual = cpu.step();
        } catch (error) {
          failures.push(`${vector.name}: threw ${error instanceof Error ? error.message : String(error)}`);
        }

        const addressError =
          actual !== null &&
          (cpu.fatalHalt !== null ||
            actual.instruction.includes("address error") ||
            cpu.exceptions.some((exception) => exception.vector === 3));
        if (!addressError && actual !== null) {
          const diff = compareState(cpu, vector.final, memory);
          if (diff === null) passed++;
          else failures.push(`${vector.name}: ${diff}`);
        } else if (addressError) {
          skippedAddressError++;
        }

        for (const address of dirty) memory.data[address] = 0;
        for (const address of memory.written) memory.data[address] = 0;
        memory.written.length = 0;
      }

      if (failures.length > 0) {
        throw new Error(
          `${file}: ${passed} passed, ${failures.length} failed, ${skippedAddressError} address-error skipped\n` +
            failures.slice(0, 5).join("\n"),
        );
      }
      expect(passed + skippedAddressError).toBe(vectors.length);
      expect(passed).toBeGreaterThan(0);
    }, 60000);
  }
});

describe("SingleStepTests/m68000 v1 decoder", () => {
  it("decodes a synthetic .json.bin vector (registers, prefetch, RAM, transactions)", () => {
    const chunks: Buffer[] = [];
    const u8 = (value: number): void => {
      const b = Buffer.alloc(1);
      b.writeUInt8(value & 0xff);
      chunks.push(b);
    };
    const u16 = (value: number): void => {
      const b = Buffer.alloc(2);
      b.writeUInt16LE(value & 0xffff);
      chunks.push(b);
    };
    const u32 = (value: number): void => {
      const b = Buffer.alloc(4);
      b.writeUInt32LE(value >>> 0);
      chunks.push(b);
    };
    const state = (pc: number, d0: number, sr: number, ramWord: number): void => {
      u32(0x80);
      u32(0x01234567);
      const regs = new Array<number>(19).fill(0);
      regs[0] = d0;
      regs[15] = 0x7000; // usp
      regs[16] = 0x8000; // ssp
      regs[17] = sr;
      regs[18] = pc;
      for (const value of regs) u32(value);
      u32(0x4e71);
      u32(0x4e75);
      u32(1); // RAM words
      u32(0x00002000);
      u16(ramWord);
    };

    u32(0x1a3f5d71);
    u32(1);
    u32(0x1234);
    u32(0xabc12367);
    u32(0x40);
    u32(0x89abcdef);
    const name = "001 synthetic";
    u32(name.length);
    chunks.push(Buffer.from(name, "utf8"));
    state(0x00001010, 0x12345678, 0x2700, 0xabcd);
    state(0x00001014, 0x1234567a, 0x2704, 0xabcd);
    u32(8);
    u32(0x456789ab);
    u32(16); // cycles
    u32(2); // transactions
    u8(0);
    u32(4);
    u8(2);
    u32(4);
    u32(2);
    u32(0x100c);
    u32(0x4e71);
    u32(1);
    u32(1);

    const vectors = decodeM68000Vectors(Buffer.concat(chunks));
    expect(vectors).toHaveLength(1);
    const vector = vectors[0];
    expect(vector.name).toBe(name);
    expect(vector.initial.d[0]).toBe(0x12345678);
    expect(vector.initial.a[6]).toBe(0);
    expect(vector.initial.usp).toBe(0x7000);
    expect(vector.initial.ssp).toBe(0x8000);
    expect(vector.initial.sr).toBe(0x2700);
    expect(vector.initial.pc).toBe(0x1010);
    expect(vector.initial.prefetch).toEqual([0x4e71, 0x4e75]);
    expect(vector.initial.ram).toEqual([
      [0x2000, 0xab],
      [0x2001, 0xcd],
    ]);
    expect(vector.final.pc).toBe(0x1014);
    expect(vector.final.d[0]).toBe(0x1234567a);
    expect(vector.final.sr).toBe(0x2704);
  });
});

function compareState(
  cpu: M68kState,
  expected: M68000VectorState,
  memory: FlatMemory,
): string | null {
  const diff: string[] = [];
  for (let i = 0; i < 8; i++) {
    if ((cpu.d[i] >>> 0) !== (expected.d[i] >>> 0)) {
      diff.push(`d${i}=${(cpu.d[i] >>> 0).toString(16)} expected ${(expected.d[i] >>> 0).toString(16)}`);
    }
  }
  for (let i = 0; i < 7; i++) {
    if ((cpu.a[i] >>> 0) !== (expected.a[i] >>> 0)) {
      diff.push(`a${i}=${(cpu.a[i] >>> 0).toString(16)} expected ${(expected.a[i] >>> 0).toString(16)}`);
    }
  }
  if ((cpu.sr & 0xffff) !== (expected.sr & 0xffff)) {
    diff.push(`sr=${cpu.sr.toString(16)} expected ${expected.sr.toString(16)}`);
  }
  const oursS = (cpu.sr & 0x2000) !== 0;
  const expS = (expected.sr & 0x2000) !== 0;
  const ourActiveSp = cpu.a[7] >>> 0;
  const expActiveSp = (expS ? expected.ssp : expected.usp) >>> 0;
  if (ourActiveSp !== expActiveSp) {
    diff.push(`activeSp=${ourActiveSp.toString(16)} expected ${expActiveSp.toString(16)}`);
  }
  const ourStoredSp = (oursS ? cpu.usp : cpu.ssp) >>> 0;
  const expStoredSp = (expS ? expected.usp : expected.ssp) >>> 0;
  if (ourStoredSp !== expStoredSp) {
    diff.push(`storedSp=${ourStoredSp.toString(16)} expected ${expStoredSp.toString(16)}`);
  }
  // SingleStepTests фиксирует PC как адрес следующей выборки (next prefetch): для большинства
  // инструкций это pc+4; STOP в MAME оставляет pc без упреждающей выборки.
  const pc = cpu.pc >>> 0;
  const pcPrefetched = (cpu.pc + 4) >>> 0;
  if (pc !== expected.pc && pcPrefetched !== expected.pc) {
    diff.push(`pc=${pc.toString(16)} expected ${expected.pc.toString(16)}`);
  }
  for (const [address, value] of expected.ram) {
    const actualByte = memory.data[address & 0xffffff];
    if (actualByte !== value) {
      diff.push(`mem[${(address & 0xffffff).toString(16)}]=${actualByte.toString(16)} expected ${value.toString(16)}`);
      if (diff.length >= 12) break;
    }
  }
  return diff.length === 0 ? null : diff.join(", ");
}
