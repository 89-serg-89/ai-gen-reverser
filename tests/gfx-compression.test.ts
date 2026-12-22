import { createHash } from "node:crypto";
import { describe, it, expect } from "vitest";
import {
  decodeEnigma,
  decodeKosinski,
  decodeKosinskiWithInfo,
  decodeNemesis,
} from "@ai-gen-reverser/extractor/core/gfx.js";
import {
  loadGoldenCompression,
  type CompressionGoldenVector,
} from "./helpers/compression-golden.js";

const golden = loadGoldenCompression();

function sha256(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function expectGolden(vector: CompressionGoldenVector, decode: (rom: Buffer, offset: number) => Buffer): void {
  expect(vector.compressed.length).toBe(vector.compressedLength);
  for (const offset of [0, 0x20]) {
    const rom = Buffer.concat([Buffer.alloc(offset, 0xcc), vector.compressed]);
    const output = decode(rom, offset);
    expect(output.length).toBe(vector.expectedLength);
    expect(sha256(output)).toBe(vector.expectedSha256);
  }
}

describe.skipIf(!golden)("gfx: независимые golden-векторы из реальных ассетов Sonic 1", () => {
  const g = golden!;

  it("Kosinski: Flowers at Ending (s1disasm artkos) совпадает с эталонным декодером", () => {
    expectGolden(g.kosinski, decodeKosinski);
  });

  it("Nemesis: Sega Logo REV00 в XOR-режиме (s1disasm artnem) совпадает с эталонным декодером", () => {
    // Реальный заголовок ассета имеет установленный бит XOR (0x8000) и 123 тайла.
    expect(g.nemesis.compressed.readUInt16BE(0) & 0x7fff).toBe(123);
    expect((g.nemesis.compressed.readUInt16BE(0) & 0x8000) !== 0).toBe(true);
    expectGolden(g.nemesis, decodeNemesis);
  });

  it("Enigma: Sega Logo REV00 (s1disasm tilemaps) совпадает с эталонным декодером", () => {
    expectGolden(g.enigma, decodeEnigma);
  });

  it("decodeKosinskiWithInfo: golden-поток потреблён до терминатора (в файле есть хвостовой padding)", () => {
    const info = decodeKosinskiWithInfo(g.kosinski.compressed, 0);
    expect(info.consumedBytes).toBe(1419);
    expect(info.consumedBytes).toBeLessThanOrEqual(g.kosinski.compressed.length);
    expect(info.data.length).toBe(g.kosinski.expectedLength);
  });
});

/** Упаковка битов MSB-first в байты (независимый от декодеров помощник для тестовых векторов). */
function packBitsMsb(bits: number[]): Buffer {
  const out = Buffer.alloc(Math.ceil(bits.length / 8));
  for (let i = 0; i < bits.length; i++) {
    if (bits[i]) out[i >> 3] |= 0x80 >> (i & 7);
  }
  return out;
}

function bitsWriter() {
  const bits: number[] = [];
  return {
    bit(value: number) {
      bits.push(value & 1);
    },
    value(value: number, width: number) {
      for (let i = width - 1; i >= 0; i--) bits.push((value >> i) & 1);
    },
    bytes(): Buffer {
      return packBitsMsb(bits);
    },
  };
}

type KosinskiToken =
  | { kind: "literal"; byte: number }
  | { kind: "match"; distance: number; length: number }
  | { kind: "short"; distance: number; length: number }
  | { kind: "boundary" }
  | { kind: "end" };

/**
 * Простой тестовый энкодер Kosinski, моделирующий eager-reload дескриптора:
 * 16-й бит дескриптора сразу резервирует следующий 16-битный дескриптор в потоке
 * (до байтов данных текущего токена). Нужен для round-trip проверок декодера.
 */
function encodeKosinski(tokens: KosinskiToken[]): Buffer {
  const out: number[] = [];
  let descriptorPos = -1;
  let bitsUsed = 16;

  const startDescriptor = () => {
    descriptorPos = out.length;
    out.push(0, 0);
    bitsUsed = 0;
  };
  const pushBit = (bit: number) => {
    if (bitsUsed === 16) startDescriptor();
    if (bit) out[descriptorPos + (bitsUsed >> 3)] |= 1 << (bitsUsed & 7);
    bitsUsed++;
    if (bitsUsed === 16) startDescriptor();
  };

  startDescriptor();
  for (const token of tokens) {
    if (token.kind === "literal") {
      pushBit(1);
      out.push(token.byte & 0xff);
    } else if (token.kind === "short") {
      pushBit(0);
      pushBit(0);
      const len = token.length;
      pushBit(len >= 4 ? 1 : 0);
      pushBit((len - 2) & 1);
      out.push((256 - token.distance) & 0xff);
    } else if (token.kind === "match") {
      pushBit(0);
      pushBit(1);
      const raw = 0x2000 - token.distance;
      const low = raw & 0xff;
      let high = (raw >>> 5) & 0xf8;
      if (token.length >= 3 && token.length <= 9) {
        high |= token.length - 2;
        out.push(low, high);
      } else {
        out.push(low, high, token.length - 1);
      }
    } else if (token.kind === "boundary") {
      pushBit(0);
      pushBit(1);
      out.push(0x00, 0x00, 0x01);
    } else {
      pushBit(0);
      pushBit(1);
      out.push(0x00, 0xf0, 0x00);
    }
  }
  return Buffer.from(out);
}

/** Тестовый энкодер Nemesis: только inline-RLE коды (пустая таблица кодов). */
function encodeNemesisInline(rawBytes: Buffer, xorMode = false): Buffer {
  if (rawBytes.length % 32 !== 0) throw new Error("tile buffer must be multiple of 32 bytes");
  const tileCount = rawBytes.length / 32;
  const desired = xorMode
    ? Buffer.from(
        rawBytes.map((byte, index) => (index >= 4 ? byte ^ rawBytes[index - 4] : byte)),
      )
    : rawBytes;
  const writer = bitsWriter();
  const nibbles: number[] = [];
  for (const byte of desired) nibbles.push(byte >> 4, byte & 0x0f);
  let i = 0;
  while (i < nibbles.length) {
    let run = 1;
    while (i + run < nibbles.length && run < 8 && nibbles[i + run] === nibbles[i]) run++;
    writer.value(0x3f, 6);
    writer.value(run - 1, 3);
    writer.value(nibbles[i], 4);
    i += run;
  }
  const header = Buffer.alloc(2);
  header.writeUInt16BE((xorMode ? 0x8000 : 0) | tileCount, 0);
  return Buffer.concat([header, Buffer.from([0xff]), writer.bytes()]);
}

/** Тестовый энкодер Enigma: mode 3 (по слову) с packetLength=16 и mask=0. */
function encodeEnigmaWords(words: number[]): Buffer {
  const writer = bitsWriter();
  // mode 3 с count=0xF — терминатор, поэтому в группе максимум 15 слов.
  for (let pos = 0; pos < words.length; pos += 15) {
    const group = words.slice(pos, pos + 15);
    writer.bit(1);
    writer.value(3, 2);
    writer.value(group.length - 1, 4);
    for (const word of group) writer.value(word & 0xffff, 16);
  }
  writer.bit(1);
  writer.value(3, 2);
  writer.value(0x0f, 4);
  return Buffer.concat([enigmaHeader(16, 0, 0, 0), writer.bytes()]);
}

/** Enigma-заголовок (big-endian): packetLength, bitfieldMask, incrementingValue, commonValue. */
function enigmaHeader(
  packetLength: number,
  bitfieldMask: number,
  incrementingValue: number,
  commonValue: number,
): Buffer {
  const header = Buffer.alloc(6);
  header[0] = packetLength;
  header[1] = bitfieldMask;
  header.writeUInt16BE(incrementingValue, 2);
  header.writeUInt16BE(commonValue, 4);
  return header;
}

describe("gfx: Kosinski", () => {
  it("декодирует литералы, полное совпадение и терминатор", () => {
    // Биты дескриптора: literal, literal, literal, (0,1) full match, (0,1) terminator.
    // low byte = 0b01010111 = 0x57; данные: ABC + low=0xFD high=0xF9 (dist=3, len=3) + 00 F0 00.
    const stream = Buffer.from([
      0x57, 0x00,
      0x41, 0x42, 0x43,
      0xfd, 0xf9,
      0x00, 0xf0, 0x00,
    ]);
    expect(decodeKosinski(stream, 0).toString("ascii")).toBe("ABCABC");
  });

  it("поддерживает inline-совпадение (перекрытие) и расстояние 1", () => {
    // literal 'A'; inline: 0,0 + count bits 0,0 (len=2) + distance byte 0xFF (dist=1); terminator 0,1.
    // descriptor low = bits 0..7 = 1,0,0,0,0,0,1,0 = 0x41.
    const stream = Buffer.from([0x41, 0x00, 0x41, 0xff, 0x00, 0xf0, 0x00]);
    expect(decodeKosinski(stream, 0).toString("ascii")).toBe("AAA");
  });

  it("поддерживает extended full match (длина ext+1) с перекрытием", () => {
    // literal 'A'; full match: low=0xFF high=0xF8 (dist=1), count=0, ext=3 (len=4); terminator.
    // bits: 1, (0,1), (0,1) -> low byte bits = 1,0,1,0,1,0,0,0 = 0x15.
    const stream = Buffer.from([0x15, 0x00, 0x41, 0xff, 0xf8, 0x03, 0x00, 0xf0, 0x00]);
    expect(decodeKosinski(stream, 0).toString("ascii")).toBe("AAAAA");
  });

  it("пропускает границу 0xA000 (ext=1) без вывода", () => {
    // literal 'A'; full match count=0 ext=1 (continue), literal 'B'; terminator.
    // bits: 1, (0,1), 1, (0,1) -> low byte bits = 1,0,1,1,0,1,0,0 = 0x2D.
    const stream = Buffer.from([
      0x2d, 0x00,
      0x41, 0x00, 0x00, 0x01,
      0x42,
      0x00, 0xf0, 0x00,
    ]);
    expect(decodeKosinski(stream, 0).toString("ascii")).toBe("AB");
  });

  it("читает новый 16-битный дескриптор сразу после исчерпания предыдущего", () => {
    // 15 литералов 'A' (биты 0..14), бит15 = 0 (начало пары терминатора) -> eager reload:
    // следующий descriptor low=0x01 (bit0=1 — вторая половина пары), затем данные терминатора.
    // Биты дескриптора читаются LSB-first: 15 единиц и 0 в бите 15 -> low=0xFF, high=0x7F.
    const descriptors = Buffer.from([0xff, 0x7f]);
    const literals = Buffer.alloc(15, 0x41);
    const nextDescriptor = Buffer.from([0x01, 0x00]);
    const terminatorData = Buffer.from([0x00, 0xf0, 0x00]);
    const stream = Buffer.concat([descriptors, literals, nextDescriptor, terminatorData]);
    expect(decodeKosinski(stream, 0).toString("ascii")).toBe("A".repeat(15));
  });

  it("16-й бит дескриптора — литерал: новый дескриптор читается до байта литерала (eager reload)", () => {
    // 15 литералов 'A' (биты 0..14), бит15=1 — литерал 'B'. Eager reload читает desc2
    // сразу после 16-го бита, до данных 'B'; затем desc2 начинает терминатор (bits 0,1).
    const stream = Buffer.concat([
      Buffer.from([0xff, 0xff]),
      Buffer.alloc(15, 0x41),
      Buffer.from([0x02, 0x00]),
      Buffer.from([0x42]),
      Buffer.from([0x00, 0xf0, 0x00]),
    ]);
    expect(decodeKosinski(stream, 0).toString("ascii")).toBe(`${"A".repeat(15)}B`);
  });

  it("16-й бит дескриптора — второй бит полного совпадения: новый дескриптор до данных совпадения", () => {
    // 14 литералов 'A' (биты 0..13), биты 14,15 = 0,1 — полное совпадение distance=1 len=3.
    // Eager reload читает desc2 до данных совпадения (low/high), затем desc2 — термин.
    const stream = Buffer.concat([
      Buffer.from([0xff, 0xbf]),
      Buffer.alloc(14, 0x41),
      Buffer.from([0x02, 0x00]),
      Buffer.from([0xff, 0xf9]),
      Buffer.from([0x00, 0xf0, 0x00]),
    ]);
    expect(decodeKosinski(stream, 0).toString("ascii")).toBe("A".repeat(17));
  });

  it("round-trip: литералы длиннее 16 бит, совпадения и граница 0xA000 через тестовый энкодер", () => {
    const tokens: KosinskiToken[] = [];
    const expected = Buffer.from("ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcdefghijklmnopqrstuvwxyz", "ascii");
    for (const byte of expected) tokens.push({ kind: "literal", byte });
    // совпадения: полное (len 3..9), extended (len >= 10), короткое (2..5) и граница
    tokens.push({ kind: "match", distance: 10, length: 5 });
    tokens.push({ kind: "match", distance: 20, length: 12 });
    tokens.push({ kind: "short", distance: 1, length: 4 });
    const encoded = encodeKosinski(tokens);
    // decodeKosinski ожидает термин внутри tokens; добавим отдельный поток с термином.
    const withEnd = encodeKosinski([...tokens, { kind: "end" }]);
    expect(encoded.length).toBeGreaterThan(0);
    const layout = decodeKosinski(withEnd, 0);
    let sim: number[] = [...expected];
    for (let i = 0; i < 5; i++) sim.push(sim[sim.length - 10]);
    for (let i = 0; i < 12; i++) sim.push(sim[sim.length - 20]);
    for (let i = 0; i < 4; i++) sim.push(sim[sim.length - 1]);
    expect(layout).toEqual(Buffer.from(sim));

    // boundary не выводит байт, затем литерал 'Z' и конец.
    const boundaryStream = encodeKosinski([
      { kind: "literal", byte: 0x41 },
      { kind: "boundary" },
      { kind: "literal", byte: 0x5a },
      { kind: "end" },
    ]);
    expect(decodeKosinski(boundaryStream, 0).toString("ascii")).toBe("AZ");

    // Разные фиксированные последовательности байт (в т.ч. > 16 литералов подряд).
    for (let length = 1; length <= 40; length++) {
      const data = Buffer.alloc(length);
      let value = 0x1234 + length;
      for (let i = 0; i < length; i++) {
        value = (value * 1103515245 + 12345) & 0x7fffffff;
        data[i] = value & 0xff;
      }
      const tokens: KosinskiToken[] = [];
      for (let i = 0; i < data.length; i++) tokens.push({ kind: "literal", byte: data[i] });
      tokens.push({ kind: "end" });
      const stream = encodeKosinski(tokens);
      expect(decodeKosinski(stream, 0)).toEqual(data);
    }
  });

  it("decodeKosinskiWithInfo: consumedBytes, eager-reload, srcOffset>0 и maxInputBytes", () => {
    // Eager-reload boundary: 15 литералов, затем новый дескриптор + терминатор.
    const boundaryStream = Buffer.concat([
      Buffer.from([0xff, 0x7f]),
      Buffer.alloc(15, 0x41),
      Buffer.from([0x01, 0x00]),
      Buffer.from([0x00, 0xf0, 0x00]),
    ]);
    const info = decodeKosinskiWithInfo(boundaryStream, 0);
    expect(info.consumedBytes).toBe(boundaryStream.length);
    expect(info.data.equals(decodeKosinski(boundaryStream, 0))).toBe(true);

    // Ненулевое смещение: consumedBytes считается от начала потока, не от начала ROM.
    const withPrefix = Buffer.concat([Buffer.alloc(8, 0xcc), boundaryStream]);
    const offsetInfo = decodeKosinskiWithInfo(withPrefix, 8);
    expect(offsetInfo.consumedBytes).toBe(boundaryStream.length);
    expect(offsetInfo.data.toString("ascii")).toBe("A".repeat(15));

    // 16-й бит дескриптора — литерал (второй eager-reload случай).
    const literal16 = Buffer.concat([
      Buffer.from([0xff, 0xff]),
      Buffer.alloc(15, 0x41),
      Buffer.from([0x02, 0x00]),
      Buffer.from([0x42]),
      Buffer.from([0x00, 0xf0, 0x00]),
    ]);
    expect(decodeKosinskiWithInfo(literal16, 0).consumedBytes).toBe(literal16.length);

    // Лимит входного окна: поток, не завершившийся внутри него, отклоняется.
    expect(() => decodeKosinskiWithInfo(withPrefix, 8, { maxInputBytes: boundaryStream.length - 1 })).toThrow(
      /input exceeds limit/i,
    );
    expect(decodeKosinskiWithInfo(withPrefix, 8, { maxInputBytes: boundaryStream.length }).consumedBytes).toBe(
      boundaryStream.length,
    );
    expect(() => decodeKosinskiWithInfo(boundaryStream, 0, { maxInputBytes: 0 })).toThrow(/maxInputBytes/);
  });

  it("обрабатывает смещение в ROM, лимит вывода и ошибки повреждённого потока", () => {
    const rom = Buffer.concat([Buffer.alloc(4, 0xcc), Buffer.from([0x57, 0x00, 0x41, 0x42, 0x43, 0xfd, 0xf9, 0x00, 0xf0, 0x00])]);
    expect(decodeKosinski(rom, 4).toString("ascii")).toBe("ABCABC");
    expect(() => decodeKosinski(rom, 4, { maxOutputBytes: 5 })).toThrow(/exceeds limit/i);
    expect(() => decodeKosinski(rom, rom.length)).toThrow(/out of bounds/i);
    expect(() => decodeKosinski(Buffer.from([0x00]), 0)).toThrow(/Unexpected end/i);
    expect(() => decodeKosinski(Buffer.from([0x02, 0x00, 0xff, 0xf8, 0x02]), 0)).toThrow(/back-reference/i);
  });
});

describe("gfx: Enigma", () => {
  it("декодирует серии incrementingValue и commonValue до терминатора", () => {
    const w = bitsWriter();
    // increment: mode=0, count=2 -> 3 слова (0x1234..0x1236)
    w.bit(0);
    w.bit(0);
    w.value(2, 4);
    // common: mode=1, count=1 -> 2 слова 0x5678
    w.bit(0);
    w.bit(1);
    w.value(1, 4);
    // terminator: 1 + mode 3 + count 0xF
    w.bit(1);
    w.value(3, 2);
    w.value(0xf, 4);
    const stream = Buffer.concat([enigmaHeader(11, 0, 0x1234, 0x5678), w.bytes()]);
    expect(decodeEnigma(stream, 0)).toEqual(
      Buffer.from([0x12, 0x34, 0x12, 0x35, 0x12, 0x36, 0x56, 0x78, 0x56, 0x78]),
    );
  });

  it("поддерживает режимы 0/1/2, mode 3 и bitfield-флаги", () => {
    const packetLength = 11;
    const w = bitsWriter();
    const value = (v: number) => w.value(v, packetLength);

    // mode 0, count=1: flags (mask=0x01 -> один бит в позицию 11), значение, два одинаковых слова
    w.value(1, 1);
    w.value(0, 2);
    w.value(1, 4);
    w.bit(1); // flags = 0x0800
    value(0x123);
    // mode 1, count=1: инкремент (+1): 0x0100, 0x0101
    w.value(1, 1);
    w.value(1, 2);
    w.value(1, 4);
    w.bit(0);
    value(0x100);
    // mode 2, count=1: декремент (-1): 0x0002, 0x0001
    w.value(1, 1);
    w.value(2, 2);
    w.value(1, 4);
    w.bit(0);
    value(0x2);
    // mode 3, count=1 (не терминатор): 2 слова с собственными flags
    w.value(1, 1);
    w.value(3, 2);
    w.value(1, 4);
    w.bit(1);
    value(0x00a);
    w.bit(0);
    value(0x00b);
    // terminator
    w.value(1, 1);
    w.value(3, 2);
    w.value(0xf, 4);

    const stream = Buffer.concat([enigmaHeader(packetLength, 0x01, 0x1000, 0x2000), w.bytes()]);
    const expectedWords = [
      0x0923, 0x0923,
      0x0100, 0x0101,
      0x0002, 0x0001,
      0x080a, 0x000b,
    ];
    const expected = Buffer.alloc(expectedWords.length * 2);
    expectedWords.forEach((word, i) => expected.writeUInt16BE(word, i * 2));
    expect(decodeEnigma(stream, 0)).toEqual(expected);
  });

  it("round-trip: произвольные слова (включая >16 слов и несколько групп mode 3)", () => {
    const words: number[] = [];
    let value = 0x0001;
    for (let i = 0; i < 37; i++) {
      value = (value * 7 + 0x1357) & 0xffff;
      words.push(value);
    }
    const encoded = encodeEnigmaWords(words);
    const decoded = decodeEnigma(encoded, 0);
    const expected = Buffer.alloc(words.length * 2);
    words.forEach((word, index) => expected.writeUInt16BE(word, index * 2));
    expect(decoded).toEqual(expected);
  });

  it("читает поток с ненулевого смещения и отклоняет битые заголовки/потоки", () => {
    const w = bitsWriter();
    w.bit(1);
    w.value(3, 2);
    w.value(0xf, 4);
    const valid = Buffer.concat([enigmaHeader(11, 0, 0, 0), w.bytes()]);
    const rom = Buffer.concat([Buffer.alloc(8, 0xaa), valid]);
    expect(decodeEnigma(rom, 8)).toEqual(Buffer.alloc(0));

    expect(() => decodeEnigma(rom, rom.length)).toThrow(/out of bounds/i);
    expect(() => decodeEnigma(Buffer.alloc(3), 0)).toThrow(/Unexpected end of Enigma header/i);
    expect(() =>
      decodeEnigma(Buffer.concat([enigmaHeader(11, 0x20, 0, 0), w.bytes()]), 0),
    ).toThrow(/bitfield mask/i);
    expect(() =>
      decodeEnigma(Buffer.concat([enigmaHeader(0, 0, 0, 0), w.bytes()]), 0),
    ).toThrow(/packet length/i);
    expect(() =>
      decodeEnigma(Buffer.concat([enigmaHeader(17, 0, 0, 0), w.bytes()]), 0),
    ).toThrow(/packet length/i);
    expect(() => decodeEnigma(Buffer.concat([enigmaHeader(11, 0, 0, 0), Buffer.from([0x00])]), 0)).toThrow(
      /Unexpected end/i,
    );
    const common = Buffer.concat([
      enigmaHeader(11, 0, 0, 0),
      Buffer.from([0x7f, 0xf8]), // common count=15 (16 слов) + terminator
    ]);
    expect(() => decodeEnigma(common, 0, { maxOutputBytes: 16 })).toThrow(/exceeds limit/i);
    expect(decodeEnigma(common, 0)).toEqual(Buffer.alloc(32));
  });
});

describe("gfx: Nemesis", () => {
  it("декодирует таблицу кодов и серии нибблов в 4bpp тайлы", () => {
    // 1 тайл, код 0 (длина 1) = серия 8 нибблов 1; 8 серий => 64 ниббла 1 = 32 байта 0x11.
    const stream = Buffer.from([
      0x00, 0x01, // tileCount=1, XOR=0
      0x81, // новая palette index = 1
      0x71, // repeat-1=7 (8), длина кода=1
      0x00, // код = 0b0
      0xff, // конец таблицы
      0x00, // восемь нулевых битов кодов
    ]);
    expect(decodeNemesis(stream, 0)).toEqual(Buffer.alloc(32, 0x11));
  });

  it("поддерживает inline-RLE (код 0b111111) и пустую таблицу кодов", () => {
    const w = bitsWriter();
    for (let run = 0; run < 8; run++) {
      w.value(0x3f, 6); // inline marker
      w.value(7, 3); // repeat-1 = 7 -> 8 нибблов
      w.value(1, 4); // nibble = 1
    }
    const stream = Buffer.concat([Buffer.from([0x00, 0x01, 0xff]), w.bytes()]);
    expect(decodeNemesis(stream, 0)).toEqual(Buffer.alloc(32, 0x11));
  });

  it("поддерживает XOR-режим (бит 15 заголовка)", () => {
    // raw-выход — 32 байта 0x11; XOR с байтом на 4 позиции раньше даёт период 8 байт: 11*4, 00*4.
    const stream = Buffer.from([
      0x80, 0x01, // tileCount=1, XOR=1
      0x81, 0x71, 0x00, 0xff,
      0x00,
    ]);
    const out = decodeNemesis(stream, 0);
    const expected = Buffer.alloc(32);
    for (let i = 0; i < 32; i++) expected[i] = i % 8 < 4 ? 0x11 : 0x00;
    expect(out).toEqual(expected);
  });

  it("переиспользует palette index и разбирает несколько кодов разной длины", () => {
    const w = bitsWriter();
    for (let i = 0; i < 4; i++) w.value(0b00, 2); // 4 серии по 8 нибблов 2 = 32 ниббла -> 16 байт 0x22
    for (let i = 0; i < 16; i++) w.value(0b01, 2); // 16 серий по 2 ниббла 2 = 32 ниббла -> 16 байт 0x22
    const stream = Buffer.concat([
      Buffer.from([
        0x00, 0x01,
        0x82, 0x72, 0x00, // новая palette index 2, repeat-1=7 (8), length=2, code=00
        0x12, 0x01, // без 0x80: тот же nibble, repeat-1=1 (2), length=2, code=01
        0xff,
      ]),
      w.bytes(),
    ]);
    expect(decodeNemesis(stream, 0)).toEqual(Buffer.alloc(32, 0x22));
  });

  it("round-trip: произвольные 4bpp тайлы в обычном и XOR-режиме через inline-RLE энкодер", () => {
    for (const xorMode of [false, true]) {
      const data = Buffer.alloc(32 * 5);
      let value = 0x2468;
      for (let i = 0; i < data.length; i++) {
        value = (value * 1103515245 + 12345) & 0x7fffffff;
        data[i] = value & 0xff;
      }
      decodeNemesis(encodeNemesisInline(data, xorMode), 0);
      expect(decodeNemesis(encodeNemesisInline(data, xorMode), 0)).toEqual(data);
    }
  });

  it("отклоняет длину кода 0, выход за tileCount и читает поток с ненулевого смещения", () => {
    const valid = Buffer.from([0x00, 0x01, 0x81, 0x71, 0x00, 0xff, 0x00]);
    const rom = Buffer.concat([Buffer.alloc(6, 0xcc), valid]);
    expect(decodeNemesis(rom, 6)).toEqual(Buffer.alloc(32, 0x11));
    expect(() => decodeNemesis(rom, rom.length)).toThrow(/out of bounds/i);
    expect(() => decodeNemesis(Buffer.from([0x00]), 0)).toThrow(/Unexpected end of Nemesis header/i);
    expect(() => decodeNemesis(Buffer.from([0x00, 0x01, 0x81]), 0)).toThrow(/Unexpected end of Nemesis header/i);
    // длина кода > 8
    expect(() => decodeNemesis(Buffer.from([0x00, 0x01, 0x81, 0x79, 0x00, 0xff]), 0)).toThrow(/code length/i);
    // префиксный конфликт: код "0" length=1, затем код "00" length=2
    expect(() =>
      decodeNemesis(Buffer.from([0x00, 0x01, 0x81, 0x01, 0x00, 0x02, 0x00, 0xff]), 0),
    ).toThrow(/prefix/i);
    // конфликт с зарезервированным inline-кодом 0b111111: код "1" length=1
    expect(() => decodeNemesis(Buffer.from([0x00, 0x01, 0x81, 0x01, 0x01, 0xff]), 0)).toThrow(/prefix/i);
    // невалидный код в битовом потоке: таблица только "00", поток начинается с "1"
    expect(() =>
      decodeNemesis(Buffer.from([0x00, 0x01, 0x81, 0x72, 0x00, 0xff, 0x40]), 0),
    ).toThrow(/Invalid Nemesis code/i);
    // обрыв битового потока (после заголовка нет байтов)
    expect(() => decodeNemesis(Buffer.from([0x00, 0x01, 0x81, 0x71, 0x00, 0xff]), 0)).toThrow(/Unexpected end/i);
    // лимит вывода
    expect(() =>
      decodeNemesis(Buffer.from([0x00, 0x01, 0xff]), 0, { maxOutputBytes: 16 }),
    ).toThrow(/exceeds limit/i);
    // tileCount = 0 -> пустой вывод
    expect(decodeNemesis(Buffer.from([0x00, 0x00, 0xff]), 0)).toEqual(Buffer.alloc(0));
    // длина кода 0 недопустима (эталонный формат: 1..8)
    expect(() => decodeNemesis(Buffer.from([0x00, 0x01, 0x81, 0x70, 0x00, 0xff]), 0)).toThrow(/code length/i);
    // Серия длиннее заявленного tileCount — ошибка повреждённого потока:
    // tileCount=1 (64 ниббла), код длины 1 (0) = серия 7 нибблов; 10 серий дают переполнение.
    const overflowStream = Buffer.from([
      0x00, 0x01,
      0x81, 0x61, 0x00,
      0xff,
      0x00, 0x00,
    ]);
    expect(() => decodeNemesis(overflowStream, 0)).toThrow(/longer than declared/i);
  });
});
