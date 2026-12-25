// Этап 13.4: минимальный PNG-декодер/энкодер (8 бит, не чересстрочный) и
// детерминированный diff RGBA-кадров для панели «diff кадров» Studio UI.
// Studio — Node-сервис, поэтому допускается node:zlib; браузерный рантайм это не импортирует.

import * as zlib from "zlib";

export interface RgbaFrame {
  width: number;
  height: number;
  /** RGBA, 4 байта на пиксель, alpha = 255 у непрозрачных кадров. */
  data: Uint8Array;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

let crcTable: Uint32Array | null = null;

function getCrcTable(): Uint32Array {
  if (crcTable) return crcTable;
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  crcTable = table;
  return table;
}

function crc32(bytes: Uint8Array): number {
  const table = getCrcTable();
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = table[(crc ^ bytes[i]!) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBuffer = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 0);
  return Buffer.concat([length, typeBuffer, data, crc]);
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

export class PngCodecError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PngCodecError";
  }
}

/** Декодирует нечересстрочный PNG 8 бит/канал (grayscale/RGB/gray+alpha/RGBA) в RGBA. */
export function decodePng(bytes: Uint8Array): RgbaFrame {
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  if (buffer.length < 8 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new PngCodecError("Not a PNG file (invalid signature)");
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let sawHeader = false;
  const idatParts: Buffer[] = [];
  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString("ascii", offset + 4, offset + 8);
    offset += 8;
    if (offset + length + 4 > buffer.length) {
      throw new PngCodecError(`PNG chunk '${type}' is truncated`);
    }
    const data = buffer.subarray(offset, offset + length);
    offset += length + 4; // skip CRC
    if (type === "IHDR") {
      if (length !== 13) throw new PngCodecError("Invalid PNG IHDR length");
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8]!;
      colorType = data[9]!;
      const compression = data[10]!;
      const filter = data[11]!;
      interlace = data[12]!;
      if (width < 1 || height < 1 || width > 4096 || height > 4096 || width * height > 16 * 1024 * 1024) {
        throw new PngCodecError(`Invalid PNG dimensions ${width}x${height} (max 4096x4096)`);
      }
      if (bitDepth !== 8) throw new PngCodecError(`Unsupported PNG bit depth ${bitDepth} (expected 8)`);
      if (compression !== 0 || filter !== 0) throw new PngCodecError("Unsupported PNG compression/filter method");
      if (interlace !== 0) throw new PngCodecError("Interlaced PNG is not supported");
      if (![0, 2, 4, 6].includes(colorType)) {
        throw new PngCodecError(`Unsupported PNG color type ${colorType}`);
      }
      sawHeader = true;
    } else if (type === "IDAT") {
      idatParts.push(Buffer.from(data));
    } else if (type === "IEND") {
      break;
    }
  }
  if (!sawHeader) throw new PngCodecError("PNG is missing IHDR");
  if (idatParts.length === 0) throw new PngCodecError("PNG is missing IDAT");
  const channels = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 4 ? 2 : 4;
  const stride = width * channels;
  const expected = (stride + 1) * height;
  let raw: Buffer;
  try {
    raw = zlib.inflateSync(Buffer.concat(idatParts), { maxOutputLength: expected + 1024 });
  } catch (error) {
    throw new PngCodecError(
      `PNG IDAT inflate failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (raw.length < expected) {
    throw new PngCodecError(`PNG image data is truncated (${raw.length} < ${expected})`);
  }
  const pixels = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const filterType = raw[y * (stride + 1)]!;
    const rowStart = y * (stride + 1) + 1;
    const outStart = y * stride;
    for (let x = 0; x < stride; x++) {
      const filtered = raw[rowStart + x]!;
      const left = x >= channels ? pixels[outStart + x - channels]! : 0;
      const up = y > 0 ? pixels[outStart + x - stride]! : 0;
      const upLeft = y > 0 && x >= channels ? pixels[outStart + x - stride - channels]! : 0;
      let value: number;
      switch (filterType) {
        case 0:
          value = filtered;
          break;
        case 1:
          value = filtered + left;
          break;
        case 2:
          value = filtered + up;
          break;
        case 3:
          value = filtered + Math.floor((left + up) / 2);
          break;
        case 4:
          value = filtered + paethPredictor(left, up, upLeft);
          break;
        default:
          throw new PngCodecError(`Unsupported PNG filter type ${filterType}`);
      }
      pixels[outStart + x] = value & 0xff;
    }
  }
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const src = i * channels;
    const dst = i * 4;
    if (colorType === 0) {
      const gray = pixels[src]!;
      rgba[dst] = gray;
      rgba[dst + 1] = gray;
      rgba[dst + 2] = gray;
      rgba[dst + 3] = 255;
    } else if (colorType === 2) {
      rgba[dst] = pixels[src]!;
      rgba[dst + 1] = pixels[src + 1]!;
      rgba[dst + 2] = pixels[src + 2]!;
      rgba[dst + 3] = 255;
    } else if (colorType === 4) {
      const gray = pixels[src]!;
      rgba[dst] = gray;
      rgba[dst + 1] = gray;
      rgba[dst + 2] = gray;
      rgba[dst + 3] = pixels[src + 1]!;
    } else {
      rgba[dst] = pixels[src]!;
      rgba[dst + 1] = pixels[src + 1]!;
      rgba[dst + 2] = pixels[src + 2]!;
      rgba[dst + 3] = pixels[src + 3]!;
    }
  }
  return { width, height, data: rgba };
}

/** Кодирует RGBA-кадр в PNG (8 бит RGBA, без интерлейса, фильтр 0). */
export function encodePngRgba(width: number, height: number, rgba: Uint8Array): Buffer {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width > 4096 || height > 4096) {
    throw new PngCodecError("PNG dimensions must be positive integers (max 4096x4096)");
  }
  if (rgba.length !== width * height * 4) {
    throw new PngCodecError(`RGBA buffer length ${rgba.length} does not match ${width}x${height}x4`);
  }
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    const row = rgba.subarray(y * stride, (y + 1) * stride);
    raw.set(row, y * (stride + 1) + 1);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 6; // RGBA
  header[10] = 0;
  header[11] = 0;
  header[12] = 0;
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk("IHDR", header),
    pngChunk("IDAT", zlib.deflateSync(raw, { level: 9 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

export interface FrameDiffStats {
  equal: boolean;
  dimensionMismatch: boolean;
  left: { width: number; height: number };
  right: { width: number; height: number };
  width: number;
  height: number;
  totalPixels: number;
  differingPixels: number;
  differingRatio: number;
  maxChannelDelta: number;
  meanChannelDelta: number;
  bbox?: { x: number; y: number; width: number; height: number };
}

export interface FrameDiffResult extends FrameDiffStats {
  /** RGBA diff-картинка: изменённые пиксели красные, совпавшие — приглушённый серый. */
  diff: RgbaFrame;
  diffPng: Buffer;
}

/** Сравнивает два RGBA-кадра пиксель в пиксель и строит визуальный diff. */
export function diffRgbaFrames(left: RgbaFrame, right: RgbaFrame): FrameDiffResult {
  const width = Math.max(left.width, right.width);
  const height = Math.max(left.height, right.height);
  const dimensionMismatch = left.width !== right.width || left.height !== right.height;
  const diffData = new Uint8Array(width * height * 4);
  let differingPixels = 0;
  let maxChannelDelta = 0;
  let sumChannelDelta = 0;
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const inLeft = x < left.width && y < left.height;
      const inRight = x < right.width && y < right.height;
      const dst = (y * width + x) * 4;
      if (!inLeft || !inRight) {
        differingPixels++;
        maxChannelDelta = Math.max(maxChannelDelta, 255);
        sumChannelDelta += 255;
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
        diffData[dst] = 255;
        diffData[dst + 1] = 0;
        diffData[dst + 2] = 128;
        diffData[dst + 3] = 255;
        continue;
      }
      const li = (y * left.width + x) * 4;
      const ri = (y * right.width + x) * 4;
      let pixelDelta = 0;
      for (let c = 0; c < 4; c++) {
        const delta = Math.abs(left.data[li + c]! - right.data[ri + c]!);
        if (delta > pixelDelta) pixelDelta = delta;
        sumChannelDelta += delta;
      }
      if (pixelDelta > 0) {
        differingPixels++;
        if (pixelDelta > maxChannelDelta) maxChannelDelta = pixelDelta;
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
        diffData[dst] = 255;
        diffData[dst + 1] = 0;
        diffData[dst + 2] = 128;
        diffData[dst + 3] = 255;
      } else {
        const lum = Math.floor(
          (left.data[li]! * 0.299 + left.data[li + 1]! * 0.587 + left.data[li + 2]! * 0.114) * 0.35,
        );
        diffData[dst] = lum;
        diffData[dst + 1] = lum;
        diffData[dst + 2] = lum;
        diffData[dst + 3] = 255;
      }
    }
  }
  const totalPixels = width * height;
  const differingRatio = totalPixels > 0 ? differingPixels / totalPixels : 0;
  const diff: RgbaFrame = { width, height, data: diffData };
  const stats: FrameDiffStats = {
    equal: differingPixels === 0 && !dimensionMismatch,
    dimensionMismatch,
    left: { width: left.width, height: left.height },
    right: { width: right.width, height: right.height },
    width,
    height,
    totalPixels,
    differingPixels,
    differingRatio,
    maxChannelDelta,
    meanChannelDelta: totalPixels > 0 ? sumChannelDelta / (totalPixels * 4) : 0,
    ...(maxX >= 0 ? { bbox: { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 } } : {}),
  };
  return {
    ...stats,
    diff,
    diffPng: encodePngRgba(width, height, diffData),
  };
}

/** Декодирует два PNG и сравнивает их; удобно для HTTP-эндпоинта diff кадров. */
export function diffPngBuffers(leftPng: Uint8Array, rightPng: Uint8Array): FrameDiffResult {
  return diffRgbaFrames(decodePng(leftPng), decodePng(rightPng));
}

export function rgbaFrameToPng(frame: RgbaFrame): Buffer {
  return encodePngRgba(frame.width, frame.height, frame.data);
}

export function pngToDataUrl(png: Uint8Array): string {
  return `data:image/png;base64,${Buffer.from(png).toString("base64")}`;
}
