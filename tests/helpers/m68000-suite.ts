import fs from "node:fs";

export interface M68000VectorState {
  d: number[];
  a: number[];
  usp: number;
  ssp: number;
  sr: number;
  pc: number;
  prefetch: [number, number];
  ram: Array<[number, number]>;
}

export interface M68000Vector {
  name: string;
  initial: M68000VectorState;
  final: M68000VectorState;
}

const REGISTER_ORDER = [
  "d0", "d1", "d2", "d3", "d4", "d5", "d6", "d7",
  "a0", "a1", "a2", "a3", "a4", "a5", "a6", "usp", "ssp", "sr", "pc",
] as const;

/**
 * Декодер бинарного формата SingleStepTests/m68000 v1 (`.json.bin`).
 * Формат: заголовок файла (magic+count), затем тесты (magic, имя, 2 состояния, транзакции).
 */
export function decodeM68000Vectors(bytes: Uint8Array): M68000Vector[] {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 0;
  const readU8 = (): number => buffer.readUInt8(offset++);
  const readU16 = (): number => {
    const value = buffer.readUInt16LE(offset);
    offset += 2;
    return value;
  };
  const readU32 = (): number => {
    const value = buffer.readUInt32LE(offset);
    offset += 4;
    return value;
  };
  const readState = (): M68000VectorState => {
    offset += 8; // numbytes + magic состояния (0x01234567)
    const registers: Record<string, number> = {};
    for (const name of REGISTER_ORDER) registers[name] = readU32();
    const prefetch: [number, number] = [readU32(), readU32()];
    const ramCount = readU32();
    const ram: Array<[number, number]> = [];
    for (let i = 0; i < ramCount; i++) {
      const address = readU32();
      const word = readU16();
      ram.push([address, (word >>> 8) & 0xff], [address | 1, word & 0xff]);
    }
    return {
      d: Array.from({ length: 8 }, (_, i) => registers[`d${i}`] >>> 0),
      a: Array.from({ length: 7 }, (_, i) => registers[`a${i}`] >>> 0),
      usp: registers.usp >>> 0,
      ssp: registers.ssp >>> 0,
      sr: registers.sr & 0xffff,
      pc: registers.pc >>> 0,
      prefetch,
      ram,
    };
  };

  if (readU32() !== 0x1a3f5d71) throw new Error("invalid m68000 vector magic");
  const count = readU32();
  const vectors: M68000Vector[] = [];
  for (let i = 0; i < count; i++) {
    // Заголовок теста (numbytes+magic) и заголовок строки имени (numbytes+magic).
    offset += 16;
    const length = readU32();
    const name = buffer.toString("utf8", offset, offset + length);
    offset += length;
    const initial = readState();
    const final = readState();
    offset += 8; // numbytes + magic транзакций
    offset += 4; // numCycles
    const transactionCount = readU32();
    for (let j = 0; j < transactionCount; j++) {
      const type = readU8();
      offset += 4; // cycles
      if (type !== 0) offset += 20; // fc, addr, data, UDS, LDS
    }
    vectors.push({ name, initial, final });
  }
  return vectors;
}

export function loadM68000VectorFile(filePath: string): M68000Vector[] {
  return decodeM68000Vectors(fs.readFileSync(filePath));
}
