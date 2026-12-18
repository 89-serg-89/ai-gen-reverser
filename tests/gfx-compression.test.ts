import { describe, it, expect } from "vitest";
import {
  decodeEnigma,
  decodeKosinski,
  decodeNemesis,
} from "../src/core/gfx.js";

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

  it("читает поток с ненулевого смещения и отклоняет повреждённые заголовки/потоки", () => {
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
  });
});
