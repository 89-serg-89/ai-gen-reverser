import { PNG } from "pngjs";

export type RGB = [number, number, number];

export interface PaletteColor {
  index: number;
  cram: string;
  rgb: RGB;
  hex: string;
}

export interface PaletteLine {
  index: number;
  colors: PaletteColor[];
}

export interface PaletteData {
  colorCount: number;
  palettes: PaletteLine[];
}

export interface TileSourceResult {
  data: Buffer;
  tileCount: number;
  chunks: number;
  declaredTileCount?: number;
}

export interface RenderPlane {
  words: number[];
  width: number;
  height: number;
  offsetX?: number;
  offsetY?: number;
  /** Базовый индекс тайлов в tilemap: индексы >= tileBase берутся из tiles как index - tileBase. */
  tileBase?: number;
  /** Цвет с индексом 0 на переднем плане прозрачен (показывается нижний слой). */
  transparentColor0?: boolean;
}

export interface RenderOptions {
  widthTiles: number;
  heightTiles: number;
  tiles: Buffer;
  planes: RenderPlane[];
  palettes: Array<Array<RGB>>;
}

export const TILE_SIZE = 8;
export const TILE_BYTES = 32;
export const PALETTE_SIZE = 16;

const MAX_ADDRESS = 0xffffffff;
const MAX_ADDRESS_STRING_LENGTH = 40;

/** Парсит число или hex-строку ("0x1A0000") в неотрицательное 32-битное целое. */
export function parseAddress(value: unknown, label = "address"): number {
  if (typeof value === "number") {
    if (!Number.isInteger(value) || value < 0 || value > MAX_ADDRESS) {
      throw new Error(`${label} must be a non-negative 32-bit integer`);
    }
    return value;
  }
  if (typeof value === "string") {
    const text = value.trim();
    if (text.length > MAX_ADDRESS_STRING_LENGTH) {
      throw new Error(`${label} is out of 32-bit range: ${text.slice(0, 32)}...`);
    }
    let parsed: number | undefined;
    if (/^0x[0-9a-f]+$/i.test(text)) parsed = parseInt(text.slice(2), 16);
    else if (/^\d+$/.test(text)) parsed = parseInt(text, 10);
    if (parsed !== undefined) {
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > MAX_ADDRESS) {
        throw new Error(`${label} must be in range 0..0xFFFFFFFF: ${text}`);
      }
      return parsed;
    }
  }
  throw new Error(`${label} must be a number or a hex string (e.g. 0x1A0000)`);
}

/** Genesis CRAM: 0000 BBB0 GGG0 RRR0 (по 3 бита на канал). */
export function cramWordToRgb(word: number): RGB {
  const safe = word & 0x0fff;
  const r = (safe >> 1) & 0x7;
  const g = (safe >> 5) & 0x7;
  const b = (safe >> 9) & 0x7;
  return [Math.round((r * 255) / 7), Math.round((g * 255) / 7), Math.round((b * 255) / 7)];
}

export function rgbToHex([r, g, b]: RGB): string {
  const hex = (v: number) => v.toString(16).padStart(2, "0").toUpperCase();
  return `#${hex(r)}${hex(g)}${hex(b)}`;
}

/** Преобразует последовательность 16-битных BE CRAM-слов в палитры по 16 цветов. */
export function parseCramBuffer(bytes: Buffer, paletteSize = 16): PaletteData {
  if (bytes.length < 2) throw new Error("Palette buffer is empty");
  if (bytes.length % 2 !== 0) throw new Error("Palette buffer length must be even");
  const colorCount = Math.floor(bytes.length / 2);
  const colors: PaletteColor[] = [];
  for (let i = 0; i < colorCount; i++) {
    const word = bytes.readUInt16BE(i * 2);
    const rgb = cramWordToRgb(word);
    colors.push({
      index: i,
      cram: `0x${word.toString(16).toUpperCase().padStart(4, "0")}`,
      rgb,
      hex: rgbToHex(rgb),
    });
  }
  const palettes: PaletteLine[] = [];
  for (let start = 0, line = 0; start < colors.length; start += paletteSize, line++) {
    const slice = colors.slice(start, start + paletteSize).map((color, i) => ({ ...color, index: i }));
    palettes.push({ index: line, colors: slice });
  }
  return { colorCount, palettes };
}

/**
 * Декодер LZSS, используемый в ROM Dune (Westwood-подобный формат).
 * Формат токенов восстановлен из процедуры 0x0C32 ROM:
 *  - 0x00..0x7F: копия из уже выведенных данных; длина = (t>>4)+3,
 *    смещение = ((t&0xF)<<8) | nextByte (12 бит, назад от текущей позиции)
 *  - 0x80: конец потока
 *  - 0x81..0xBF: литералы; длина = t & 0x3F
 *  - 0xC0..0xFD: копия из выведенного буфера по абсолютному смещению (LE16),
 *    длина = (t & 0x3F) + 3
 *  - 0xFE: RLE; длина = LE16, значение = следующий байт
 *  - 0xFF: копия по абсолютному смещению (LE16), длина = LE16 (сначала длина, потом смещение)
 */
export function decodeDuneLzss(
  rom: Buffer,
  srcOffset: number,
  options: { maxOutputBytes?: number } = {},
): Buffer {
  if (!Number.isInteger(srcOffset) || srcOffset < 0 || srcOffset >= rom.length) {
    throw new Error(`LZSS source offset out of bounds: ${srcOffset}`);
  }
  const maxOutput = options.maxOutputBytes ?? 4 * 1024 * 1024;
  const out: number[] = [];
  let s = srcOffset;
  const need = (n: number) => {
    if (s + n > rom.length) throw new Error(`Unexpected end of LZSS stream at 0x${s.toString(16)}`);
  };
  // Относительные ссылки допускают перекрытие (стандартный LZ copy).
  const copyRelative = (offset: number, len: number) => {
    if (offset <= 0) {
      throw new Error(`Invalid LZSS relative back-reference offset: ${offset}`);
    }
    const from = out.length - offset;
    if (from < 0) {
      throw new Error(`Invalid LZSS relative back-reference (offset ${offset}, output ${out.length})`);
    }
    for (let i = 0; i < len; i++) {
      const idx = from + i;
      out.push(idx < out.length ? out[idx] : 0);
    }
  };
  // Абсолютные ссылки читают из 64KB рабочего буфера; незаписанные байты считаются нулевыми.
  const copyAbsolute = (offset: number, len: number) => {
    if (offset < 0 || offset > 0xffff) {
      throw new Error(`Invalid LZSS absolute back-reference offset: ${offset}`);
    }
    for (let i = 0; i < len; i++) {
      const idx = offset + i;
      out.push(idx < out.length && idx <= 0xffff ? out[idx] : 0);
    }
  };
  const checkLimit = () => {
    if (out.length > maxOutput) throw new Error(`LZSS output exceeds limit (${maxOutput} bytes)`);
  };

  // Защита от damaged stream.
  let guard = 0;
  const maxTokens = rom.length - srcOffset + 16;
  while (true) {
    if (++guard > maxTokens) throw new Error("LZSS stream did not terminate");
    need(1);
    const token = rom[s++];
    if (token < 0x80) {
      const len = (token >> 4) + 3;
      need(1);
      const offset = ((token & 0x0f) << 8) | rom[s++];
      copyRelative(offset, len);
    } else if (token === 0x80) {
      return Buffer.from(out);
    } else if (token < 0xc0) {
      const len = token & 0x3f;
      need(len);
      for (let i = 0; i < len; i++) out.push(rom[s++]);
    } else if (token === 0xfe) {
      need(3);
      const len = rom[s] | (rom[s + 1] << 8);
      const value = rom[s + 2];
      s += 3;
      for (let i = 0; i < len; i++) out.push(value);
    } else if (token === 0xff) {
      need(4);
      const len = rom[s] | (rom[s + 1] << 8);
      const offset = rom[s + 2] | (rom[s + 3] << 8);
      s += 4;
      copyAbsolute(offset, len);
    } else {
      const len = (token & 0x3f) + 3;
      need(2);
      const offset = rom[s] | (rom[s + 1] << 8);
      s += 2;
      copyAbsolute(offset, len);
    }
    checkLimit();
  }
}

/**
 * Список чанков тайлов в формате Dune: пары (word, long pointer).
 * Старший бит word = данные сжаты LZSS, младшие 15 бит = число тайлов (или слов? для Dune — тайлов).
 * Терминатор — word == 0.
 */
export function decodeDuneTileList(rom: Buffer, listOffset: number): TileSourceResult {
  let p = listOffset;
  const parts: Buffer[] = [];
  let chunks = 0;
  let declaredTileCount = 0;
  const ensure = (n: number) => {
    if (p + n > rom.length) throw new Error(`Tile list at 0x${listOffset.toString(16)} out of bounds`);
  };
  while (true) {
    ensure(2);
    const word = rom.readUInt16BE(p);
    p += 2;
    if (word === 0) break;
    ensure(4);
    const ptr = rom.readUInt32BE(p);
    p += 4;
    const compressed = (word & 0x8000) !== 0;
    const count = word & 0x7fff;
    if (ptr >= rom.length) throw new Error(`Tile chunk pointer out of bounds: 0x${ptr.toString(16)}`);
    if (compressed) {
      const payload = decodeDuneLzss(rom, ptr);
      parts.push(payload.subarray(0, Math.min(payload.length, count * TILE_BYTES)));
    } else {
      if (ptr + count * TILE_BYTES > rom.length) throw new Error("Raw tile chunk out of bounds");
      parts.push(rom.subarray(ptr, ptr + count * TILE_BYTES));
    }
    declaredTileCount += count;
    chunks++;
  }
  const data = Buffer.concat(parts);
  return {
    data,
    tileCount: Math.floor(data.length / TILE_BYTES),
    chunks,
    declaredTileCount,
  };
}

export interface KosinskiDecodeResult {
  data: Buffer;
  /** Сколько байт ROM занял поток (до терминатора включительно). */
  consumedBytes: number;
}

export interface KosinskiDecodeOptions {
  maxOutputBytes?: number;
  /** Верхняя граница входного окна потока в ROM (байт); чтение за неё — ошибка. */
  maxInputBytes?: number;
}

/** Декодирует Kosinski-поток и возвращает только данные (см. `decodeKosinskiWithInfo`). */
export function decodeKosinski(
  rom: Buffer,
  srcOffset: number,
  options: KosinskiDecodeOptions = {},
): Buffer {
  return decodeKosinskiWithInfo(rom, srcOffset, options).data;
}

/**
 * Kosinski (Sega Genesis): LZSS-вариант с 16-битными дескрипторами.
 * Биты дескриптора читаются LSB-first: первый байт — биты 0..7, второй — биты 8..15
 * (16-битное слово little-endian, младший бит первым; при исчерпании слово читается сразу).
 * Ветки:
 *  - бит 1: литерал (следующий байт);
 *  - биты 0,1: полное совпадение; далее BE-пара байтов low/high:
 *    count = high & 7; если count != 0 — длина = count + 2;
 *    иначе следующий байт ext: 0 — конец потока, 1 — граница 0xA000 (пропуск),
 *    иначе длина = ext + 1;
 *    distance = ((high & 0xF8) << 5 | low) ^ 0x1FFF + 1 (1..0x2000);
 *  - биты 0,0: короткое совпадение; 2 бита длины (2 + 2*b1 + b2)
 *    и байт отрицательного расстояния (distance = 256 - byte).
 * Скользящее окно 0x2000 байт, копии допускают перекрытие.
 * `consumedBytes` — сколько байт ROM занял поток до терминатора включительно;
 * `maxInputBytes` ограничивает входное окно (поток обязан завершиться внутри него).
 */
export function decodeKosinskiWithInfo(
  rom: Buffer,
  srcOffset: number,
  options: KosinskiDecodeOptions = {},
): KosinskiDecodeResult {
  if (!Number.isInteger(srcOffset) || srcOffset < 0 || srcOffset >= rom.length) {
    throw new Error(`Kosinski source offset out of bounds: ${srcOffset}`);
  }
  const maxOutput = options.maxOutputBytes ?? 4 * 1024 * 1024;
  if (options.maxInputBytes !== undefined) {
    if (!Number.isInteger(options.maxInputBytes) || options.maxInputBytes < 1) {
      throw new Error("Kosinski maxInputBytes must be a positive integer");
    }
  }
  const inputEnd =
    options.maxInputBytes === undefined
      ? rom.length
      : Math.min(rom.length, srcOffset + options.maxInputBytes);
  const out: number[] = [];
  let s = srcOffset;
  let descriptor = 0;
  let descriptorBits = 0;

  const need = (n: number) => {
    if (s + n > inputEnd) {
      if (inputEnd < rom.length) {
        throw new Error(`Kosinski input exceeds limit (${options.maxInputBytes} bytes)`);
      }
      throw new Error(`Unexpected end of Kosinski stream at 0x${s.toString(16)}`);
    }
  };
  const readByte = (): number => {
    need(1);
    return rom[s++];
  };
  const loadDescriptor = () => {
    need(2);
    const low = rom[s++];
    const high = rom[s++];
    descriptor = low | (high << 8);
    descriptorBits = 16;
  };
  const popBit = (): boolean => {
    if (descriptorBits === 0) loadDescriptor();
    const bit = (descriptor & 1) !== 0;
    descriptor >>>= 1;
    descriptorBits--;
    if (descriptorBits === 0) loadDescriptor();
    return bit;
  };
  const checkLimit = () => {
    if (out.length > maxOutput) throw new Error(`Kosinski output exceeds limit (${maxOutput} bytes)`);
  };
  const copyMatch = (distance: number, length: number) => {
    if (distance <= 0 || distance > 0x2000) {
      throw new Error(`Invalid Kosinski match distance: ${distance}`);
    }
    if (out.length < distance) {
      throw new Error(`Invalid Kosinski back-reference (distance ${distance}, output ${out.length})`);
    }
    for (let i = 0; i < length; i++) {
      out.push(out[out.length - distance]);
    }
    checkLimit();
  };

  // Защита от повреждённого потока: каждая итерация потребляет минимум один бит дескриптора.
  let guard = 0;
  const maxTokens = (inputEnd - srcOffset) * 8 + 16;
  while (true) {
    if (++guard > maxTokens) throw new Error("Kosinski stream did not terminate");
    if (popBit()) {
      out.push(readByte());
      checkLimit();
      continue;
    }
    if (popBit()) {
      const low = readByte();
      const high = readByte();
      let count = high & 0x07;
      if (count !== 0) {
        count += 2;
      } else {
        const ext = readByte();
        if (ext === 0) return { data: Buffer.from(out), consumedBytes: s - srcOffset };
        if (ext === 1) continue;
        count = ext + 1;
      }
      const rawDistance = ((high & 0xf8) << 5) | low;
      const distance = 0x2000 - rawDistance;
      copyMatch(distance, count);
    } else {
      let count = 2;
      if (popBit()) count += 2;
      if (popBit()) count += 1;
      const distanceByte = readByte();
      const distance = (distanceByte ^ 0xff) + 1;
      copyMatch(distance, count);
    }
  }
}

/**
 * Enigma (Sega Genesis, big-endian): словарное сжатие 16-битных слов.
 * Заголовок: u8 packetLength (1..16 бит на слово), u8 bitfieldMask (5 бит,
 * какие биты 15..11 слова присутствуют в потоке, старший первым),
 * u16 BE incrementingValue, u16 BE commonValue.
 * Далее битовый поток (MSB-first, big-endian 16-битные слова):
 *  - бит 0: бит режима (0 — серия incrementingValue++, 1 — серия commonValue),
 *    затем 4 бита count (0..15) — число повторов = count + 1;
 *  - бит 1: 2 бита mode, 4 бита count (число слов = count + 1):
 *      mode 0/1 — слово с flags (один раз) и значением packetLength бит,
 *                 каждая следующая итерация +0/+1;
 *      mode 2 — как mode 0, но со decrement (-1) на каждой итерации;
 *      mode 3 — count == 0xF — конец потока; иначе count + 1 слов,
 *               для каждого свои flags и packetLength бит значения.
 * flags читаются битами из mask: для i=4..0, если mask & (1<<i), читается бит
 * и ставится в позицию 11+i (биты 15..11).
 */
export function decodeEnigma(
  rom: Buffer,
  srcOffset: number,
  options: { maxOutputBytes?: number } = {},
): Buffer {
  if (!Number.isInteger(srcOffset) || srcOffset < 0 || srcOffset >= rom.length) {
    throw new Error(`Enigma source offset out of bounds: ${srcOffset}`);
  }
  if (srcOffset + 6 > rom.length) {
    throw new Error(`Unexpected end of Enigma header at 0x${srcOffset.toString(16)}`);
  }
  const maxOutput = options.maxOutputBytes ?? 4 * 1024 * 1024;
  const packetLength = rom[srcOffset];
  const bitfieldMask = rom[srcOffset + 1];
  if (bitfieldMask > 0x1f) {
    throw new Error(`Invalid Enigma bitfield mask: 0x${bitfieldMask.toString(16)} (expected 0..0x1f)`);
  }
  if (packetLength < 1 || packetLength > 16) {
    throw new Error(`Invalid Enigma packet length: ${packetLength} (expected 1..16)`);
  }
  let incrementingValue = rom.readUInt16BE(srcOffset + 2);
  const commonValue = rom.readUInt16BE(srcOffset + 4);
  const bits = new MsbBitReader(rom, srcOffset + 6, "Enigma");

  const out: number[] = [];
  const emit = (word: number) => {
    if (out.length + 2 > maxOutput) throw new Error(`Enigma output exceeds limit (${maxOutput} bytes)`);
    out.push((word >> 8) & 0xff, word & 0xff);
  };
  const readBitfield = (): number => {
    let flags = 0;
    for (let i = 4; i >= 0; i--) {
      if ((bitfieldMask & (1 << i)) !== 0) {
        flags |= bits.getBit() << (11 + i);
      }
    }
    return flags;
  };

  let guard = 0;
  const maxTokens = (rom.length - srcOffset) * 8 + 16;
  while (true) {
    if (++guard > maxTokens) throw new Error("Enigma stream did not terminate");
    if (bits.getBit() === 1) {
      const mode = bits.readBits(2);
      const count = bits.readBits(4);
      if (mode === 3) {
        if (count === 0x0f) return Buffer.from(out);
        for (let i = 0; i <= count; i++) {
          const flags = readBitfield();
          const value = bits.readBits(packetLength);
          emit((value | flags) & 0xffff);
        }
      } else {
        const flags = readBitfield();
        let value = (bits.readBits(packetLength) | flags) & 0xffff;
        const delta = mode === 2 ? -1 : mode;
        for (let i = 0; i <= count; i++) {
          emit(value);
          value = (value + delta) & 0xffff;
        }
      }
    } else {
      const mode = bits.getBit();
      const count = bits.readBits(4);
      if (mode === 1) {
        for (let i = 0; i <= count; i++) emit(commonValue);
      } else {
        for (let i = 0; i <= count; i++) {
          emit(incrementingValue);
          incrementingValue = (incrementingValue + 1) & 0xffff;
        }
      }
    }
  }
}

interface NemesisRun {
  nibble: number;
  /** Длина серии в нибблах (1..8); 0xff — маркер inline-RLE. */
  count: number;
  inline?: boolean;
}

interface NemesisTrieNode {
  children: [NemesisTrieNode | null, NemesisTrieNode | null];
  run: NemesisRun | null;
}

/**
 * Nemesis (сжатие тайлов Genesis, 4bpp): 16-битный BE заголовок — число тайлов
 * (младшие 15 бит; бит 15 — режим XOR строк), затем таблица кодов до байта 0xFF.
 * Код в таблице: [0x80|nibble] (опционально, задаёт новый palette index; иначе
 * переиспользуется предыдущий), байт (repeat-1 в битах 6..4, длина кода в битах 3..0),
 * байт кода (значение, читается MSB-first). 0xFF завершает таблицу.
 * Бит 0x3F длиной 6 зарезервирован под inline-RLE: 3 бита (repeat-1) + 4 бита nibble.
 * Поток бит (MSB-first, байтовый): код по дереву; лист задаёт серию одинаковых
 * нибблов (1..8), которые пишутся в 4bpp тайлы (старший ниббл — первый пиксель).
 * Выход = число тайлов * 32 байта; в XOR-режиме каждый байт XOR-ится с байтом
 * на 4 позиции раньше (циклическая позиция внутри строки тайла).
 */
export function decodeNemesis(
  rom: Buffer,
  srcOffset: number,
  options: { maxOutputBytes?: number } = {},
): Buffer {
  if (!Number.isInteger(srcOffset) || srcOffset < 0 || srcOffset >= rom.length) {
    throw new Error(`Nemesis source offset out of bounds: ${srcOffset}`);
  }
  if (srcOffset + 2 > rom.length) {
    throw new Error(`Unexpected end of Nemesis header at 0x${srcOffset.toString(16)}`);
  }
  const maxOutput = options.maxOutputBytes ?? 4 * 1024 * 1024;
  const header = rom.readUInt16BE(srcOffset);
  const xorOutput = (header & 0x8000) !== 0;
  const tileCount = header & 0x7fff;
  let s = srcOffset + 2;

  const readHeaderByte = (): number => {
    if (s >= rom.length) throw new Error(`Unexpected end of Nemesis header at 0x${s.toString(16)}`);
    return rom[s++];
  };
  const newNode = (): NemesisTrieNode => ({ children: [null, null], run: null });
  const root = newNode();
  const insertCode = (code: number, length: number, nibble: number, count: number, inline = false) => {
    const masked = length === 0 ? 0 : code & ((1 << length) - 1);
    let node = root;
    for (let i = length - 1; i >= 0; i--) {
      if (node.run) {
        throw new Error("Invalid Nemesis header: code is a prefix of another code");
      }
      const bit = (masked >> i) & 1;
      if (!node.children[bit]) node.children[bit] = newNode();
      node = node.children[bit]!;
    }
    if (node.run || node.children[0] || node.children[1]) {
      throw new Error("Invalid Nemesis header: code conflicts with another code");
    }
    node.run = { nibble: nibble & 0x0f, count, inline };
  };

  let lastNibble = 0;
  while (true) {
    let b = readHeaderByte();
    if (b === 0xff) break;
    if ((b & 0x80) !== 0) {
      lastNibble = b & 0x0f;
      b = readHeaderByte();
    }
    const count = ((b & 0x70) >> 4) + 1;
    const length = b & 0x0f;
    if (length === 0 || length > 8) {
      throw new Error(`Invalid Nemesis code length ${length} in header`);
    }
    const code = readHeaderByte();
    insertCode(code, length, lastNibble, count);
  }
  // Зарезервированный inline-RLE код 0b111111 (длина 6).
  insertCode(0x3f, 6, 0, 0xff, true);

  const byteCount = tileCount * TILE_BYTES;
  if (byteCount > maxOutput) {
    throw new Error(`Nemesis output exceeds limit (${maxOutput} bytes)`);
  }
  if (tileCount === 0) return Buffer.alloc(0);

  const bits = new MsbBitReader(rom, s, "Nemesis");
  const out = Buffer.alloc(byteCount);
  const outputBitsTotal = byteCount * 8;
  let bitsWritten = 0;
  let nibbleIndex = 0;
  const writeRun = (count: number, nibble: number) => {
    if (nibbleIndex + count > byteCount * 2) {
      throw new Error("Invalid Nemesis stream: decoded data is longer than declared tile count");
    }
    bitsWritten += count * 4;
    for (let i = 0; i < count; i++) {
      const byteIndex = nibbleIndex >> 1;
      const value = nibble & 0x0f;
      if ((nibbleIndex & 1) === 0) out[byteIndex] = value << 4;
      else out[byteIndex] |= value;
      nibbleIndex++;
    }
  };

  while (bitsWritten < outputBitsTotal) {
    let node = root;
    while (!node.run) {
      const bit = bits.getBit();
      const next = node.children[bit];
      if (!next) throw new Error("Invalid Nemesis code in bitstream");
      node = next;
    }
    const run = node.run;
    if (run.inline) {
      const count = bits.readBits(3) + 1;
      const nibble = bits.readBits(4);
      writeRun(count, nibble);
    } else {
      writeRun(run.count, run.nibble);
    }
  }

  if (xorOutput) {
    for (let i = 4; i < out.length; i++) out[i] ^= out[i - 4];
  }
  return out;
}

/** Читатель битов MSB-first (byte-aligned поток; эквивалентен 8/16-битным BE-потокам Nemesis/Enigma). */
class MsbBitReader {
  private byteIndex: number;
  private bitIndex = 0;

  constructor(
    private readonly buffer: Buffer,
    start: number,
    private readonly streamName: string,
  ) {
    this.byteIndex = start;
  }

  getBit(): number {
    if (this.byteIndex >= this.buffer.length) {
      throw new Error(`Unexpected end of ${this.streamName} bitstream`);
    }
    const bit = (this.buffer[this.byteIndex] >> (7 - this.bitIndex)) & 1;
    this.bitIndex++;
    if (this.bitIndex === 8) {
      this.bitIndex = 0;
      this.byteIndex++;
    }
    return bit;
  }

  readBits(count: number): number {
    let value = 0;
    for (let i = 0; i < count; i++) {
      value = (value << 1) | this.getBit();
    }
    return value;
  }
}

export const DUNE_CHUNK_COMPRESSED = 0x8000;
export const DUNE_CHUNK_LENGTH_MASK = 0x7fff;

/**
 * Поток слоя (plane): последовательность чанков до word == 0.
 * Заголовок word: бит 0x8000 — сжатый LZSS-чанк, младшие 15 бит (0x7fff) — длина
 * распакованных данных в байтах. Для сжатого чанка далее BE uint32 указатель на LZSS-поток;
 * для несжатого (raw) данные длиной len идут сразу за заголовком.
 * Проверено по Dune: заголовок 0x9000 = compressed + 4096 байт (один чанк 128x16 tilemap).
 */
export function decodeDunePlaneStream(rom: Buffer, streamOffset: number): { data: Buffer; chunks: number } {
  if (!Number.isInteger(streamOffset) || streamOffset < 0 || streamOffset >= rom.length) {
    throw new Error(`Plane stream offset out of bounds: ${streamOffset}`);
  }
  let p = streamOffset;
  const parts: Buffer[] = [];
  let chunks = 0;
  while (true) {
    if (p + 2 > rom.length) throw new Error(`Plane stream at 0x${streamOffset.toString(16)} out of bounds`);
    const word = rom.readUInt16BE(p);
    p += 2;
    if (word === 0) break;
    const compressed = (word & DUNE_CHUNK_COMPRESSED) !== 0;
    const len = word & DUNE_CHUNK_LENGTH_MASK;
    if (compressed) {
      if (p + 4 > rom.length) throw new Error("Truncated compressed plane chunk header");
      const ptr = rom.readUInt32BE(p);
      p += 4;
      if (ptr >= rom.length) throw new Error(`Plane chunk pointer out of bounds: 0x${ptr.toString(16)}`);
      const payload = decodeDuneLzss(rom, ptr);
      if (payload.length < len) {
        throw new Error(
          `Compressed plane chunk decoded to ${payload.length} bytes, expected at least ${len} bytes`,
        );
      }
      parts.push(payload.length > len ? payload.subarray(0, len) : payload);
    } else {
      if (p + len > rom.length) throw new Error("Truncated raw plane chunk");
      parts.push(rom.subarray(p, p + len));
      p += len;
    }
    chunks++;
  }
  return { data: Buffer.concat(parts), chunks };
}

/** 4bpp packed tile: 2 пикселя в байте (старший ниббл — левый пиксель). */
export function decodeTileIndices(tileData: Buffer, tileIndex: number): Uint8Array {
  const base = tileIndex * TILE_BYTES;
  if (base < 0 || base + TILE_BYTES > tileData.length) {
    throw new Error(`Tile ${tileIndex} out of bounds (available ${Math.floor(tileData.length / TILE_BYTES)} tiles)`);
  }
  const pixels = new Uint8Array(TILE_SIZE * TILE_SIZE);
  for (let y = 0; y < TILE_SIZE; y++) {
    for (let x = 0; x < TILE_SIZE; x++) {
      const byte = tileData[base + y * 4 + (x >> 1)];
      pixels[y * TILE_SIZE + x] = (x & 1) === 0 ? byte >> 4 : byte & 0x0f;
    }
  }
  return pixels;
}

export function renderViewport(options: RenderOptions): Buffer {
  const { widthTiles, heightTiles, tiles, planes, palettes } = options;
  if (!Number.isInteger(widthTiles) || widthTiles <= 0 || widthTiles > 128) {
    throw new Error("widthTiles must be an integer in 1..128");
  }
  if (!Number.isInteger(heightTiles) || heightTiles <= 0 || heightTiles > 128) {
    throw new Error("heightTiles must be an integer in 1..128");
  }
  if (palettes.length === 0) throw new Error("At least one palette is required");

  const width = widthTiles * TILE_SIZE;
  const height = heightTiles * TILE_SIZE;
  const png = new PNG({ width, height });
  const tileCache = new Map<number, Uint8Array>();
  const tilePixels = (tileIndex: number, tx: number, ty: number): Uint8Array => {
    let pixels = tileCache.get(tileIndex);
    if (!pixels) {
      try {
        pixels = decodeTileIndices(tiles, tileIndex);
      } catch (error) {
        throw new Error(
          `Invalid tile index ${tileIndex} at viewport tile (${tx}, ${ty}): ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      tileCache.set(tileIndex, pixels);
    }
    return pixels;
  };

  for (const plane of planes) {
    if (plane.tileBase !== undefined && (!Number.isInteger(plane.tileBase) || plane.tileBase < 0 || plane.tileBase > 0x7ff)) {
      throw new Error("plane.tileBase must be an integer in 0..2047");
    }
  }

  for (let ty = 0; ty < heightTiles; ty++) {
    for (let tx = 0; tx < widthTiles; tx++) {
      for (const plane of planes) {
        const px = tx + (plane.offsetX ?? 0);
        const py = ty + (plane.offsetY ?? 0);
        let word = 0;
        const insidePlane = px >= 0 && px < plane.width && py >= 0 && py < plane.height;
        if (insidePlane) {
          word = plane.words[py * plane.width + px] ?? 0;
        }
        let tileIndex = word & 0x7ff;
        if (plane.tileBase !== undefined) {
          // Ячейки вне плоскости и пустые (word == 0) ячейки при явной базе не рисуются:
          // tile 0 в этом случае не является валидным тайлом изображения.
          if (!insidePlane || word === 0) continue;
          if (tileIndex < plane.tileBase) {
            throw new Error(
              `Invalid tile index ${tileIndex} below tileBase ${plane.tileBase} at viewport tile (${tx}, ${ty})`,
            );
          }
          tileIndex -= plane.tileBase;
        }
        const paletteLine = (word >> 13) & 0x3;
        const hflip = (word & 0x0800) !== 0;
        const vflip = (word & 0x1000) !== 0;
        const palette = palettes[paletteLine];
        if (!palette) {
          throw new Error(
            `Palette line ${paletteLine} is missing at viewport tile (${tx}, ${ty}) (available lines: ${palettes.length})`,
          );
        }
        const pixels = tilePixels(tileIndex, tx, ty);
        for (let py0 = 0; py0 < TILE_SIZE; py0++) {
          for (let px0 = 0; px0 < TILE_SIZE; px0++) {
            const sx = hflip ? 7 - px0 : px0;
            const sy = vflip ? 7 - py0 : py0;
            const colorIndex = pixels[sy * TILE_SIZE + sx];
            if (plane.transparentColor0 && colorIndex === 0) continue;
            const rgb = palette[colorIndex];
            if (!rgb) {
              throw new Error(
                `Palette line ${paletteLine} has no color ${colorIndex} at viewport tile (${tx}, ${ty}) (colors: ${palette.length})`,
              );
            }
            const out = ((ty * TILE_SIZE + py0) * width + (tx * TILE_SIZE + px0)) * 4;
            png.data[out] = rgb[0];
            png.data[out + 1] = rgb[1];
            png.data[out + 2] = rgb[2];
            png.data[out + 3] = 255;
          }
        }
      }
    }
  }
  return PNG.sync.write(png);
}

/** Извлекает палитры из JSON-документа PaletteExtractorTool в матрицу RGB[palette][color]. */
export function palettesFromJson(doc: Partial<PaletteData>): Array<Array<RGB>> {
  if (!Array.isArray(doc.palettes) || doc.palettes.length === 0) {
    throw new Error("Palette JSON does not contain palettes");
  }
  return doc.palettes.map((line) =>
    line.colors.map((c) => {
      if (!Array.isArray(c.rgb) || c.rgb.length !== 3) throw new Error("Invalid palette color rgb");
      return [Number(c.rgb[0]), Number(c.rgb[1]), Number(c.rgb[2])] as RGB;
    }),
  );
}

/** Разбивает сырые 16-битные слова tilemap на массив чисел (BE). Нечётная длина — ошибка. */
export function bytesToWords(bytes: Buffer): number[] {
  if (bytes.length % 2 !== 0) {
    throw new Error(`Tilemap data length must be even, got ${bytes.length} bytes`);
  }
  const words: number[] = [];
  for (let i = 0; i < bytes.length; i += 2) words.push(bytes.readUInt16BE(i));
  return words;
}
