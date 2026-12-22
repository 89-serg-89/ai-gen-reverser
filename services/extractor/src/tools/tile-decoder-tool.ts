import * as fs from "fs";
import * as path from "path";
import { Tool, ToolResult } from "@ai-gen-reverser/contracts/types.js";
import { messageBus } from "../core/message-bus.js";
import {
  getWorkspaceRoot,
  isInside,
  resolveExistingInsideWorkspace,
  resolveInsideWorkspace,
  resolveRealPath,
} from "@ai-gen-reverser/contracts/node/path-guard.js";
import {
  PALETTE_SIZE,
  RGB,
  RenderPlane,
  TILE_BYTES,
  TILE_SIZE,
  bytesToWords,
  decodeDuneLzss,
  decodeDunePlaneStream,
  decodeDuneTileList,
  decodeEnigma,
  decodeKosinski,
  decodeNemesis,
  palettesFromJson,
  parseAddress,
  renderViewport,
} from "../core/gfx.js";

type DataFormat = "none" | "dune-lzss" | "dune-lzss-list" | "kosinski" | "nemesis" | "enigma";
const DATA_FORMATS: DataFormat[] = [
  "none",
  "dune-lzss",
  "dune-lzss-list",
  "kosinski",
  "nemesis",
  "enigma",
];

function parseFormat(value: unknown, fallback: DataFormat = "none"): DataFormat {
  if (value === undefined) return fallback;
  if (value === "none" || value === "raw") return "none";
  if (value === "dune-lzss" || value === "dune-lzss-list") return value;
  if (value === "kosinski" || value === "nemesis" || value === "enigma") return value;
  throw new Error(`Unknown data format: ${String(value)} (expected ${DATA_FORMATS.join(", ")})`);
}

function resolveExtractedCandidate(filePath: string, label: string): { abs: string; extractedRoot: string } {
  const extractedRoot = path.join(getWorkspaceRoot(), "extracted");
  const workspaceRelative = path.isAbsolute(filePath)
    ? filePath
    : path.resolve(getWorkspaceRoot(), filePath);
  const cwdRelative = resolveInsideWorkspace(filePath);
  const candidate = isInside(extractedRoot, workspaceRelative) ? workspaceRelative : cwdRelative;
  if (!candidate || !isInside(extractedRoot, candidate)) {
    throw new Error(`${label} must be inside workspace/extracted: ${filePath}`);
  }
  return { abs: candidate, extractedRoot };
}

async function readExtractedFile(filePath: string, label: string): Promise<string> {
  const { abs, extractedRoot } = resolveExtractedCandidate(filePath, label);
  const realRoot = await resolveRealPath(extractedRoot);
  const realFile = await resolveRealPath(abs);
  if (!isInside(realRoot, realFile)) throw new Error(`${label} escapes workspace/extracted via symlink: ${filePath}`);
  return fs.readFileSync(abs, "utf-8");
}

async function resolveOutputPath(outputPath: string): Promise<string> {
  const { abs, extractedRoot } = resolveExtractedCandidate(outputPath, "outputPath");
  const realRoot = await resolveRealPath(extractedRoot);
  const realOut = await resolveRealPath(abs);
  if (!isInside(realRoot, realOut)) throw new Error(`outputPath escapes workspace/extracted via symlink: ${outputPath}`);
  return abs;
}

function parseInlineHex(hex: string): RGB {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex.trim());
  if (!m) throw new Error(`Invalid hex color: ${hex}`);
  return [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)];
}

function parseInlinePalettes(value: unknown): Array<Array<RGB>> {
  if (!Array.isArray(value) || value.length === 0) throw new Error("palettes must be a non-empty array");
  return value.map((line, li) => {
    if (!Array.isArray(line)) throw new Error(`palettes[${li}] must be an array of colors`);
    return line.map((color) => {
      if (typeof color === "string") return parseInlineHex(color);
      if (Array.isArray(color) && color.length === 3) {
        const channels = color.map((channel) => Number(channel));
        if (channels.some((channel) => !Number.isInteger(channel) || channel < 0 || channel > 255)) {
          throw new Error(`Invalid RGB channel in palettes[${li}] (expected integers 0..255)`);
        }
        return [channels[0], channels[1], channels[2]] as RGB;
      }
      throw new Error(`Invalid color in palettes[${li}]`);
    });
  });
}

function parseTiles(rom: Buffer, raw: unknown): Buffer {
  if (!raw || typeof raw !== "object") throw new Error("tiles must be an object");
  const spec = raw as Record<string, unknown>;
  const address = parseAddress(spec.address, "tiles.address");
  const format = parseFormat(spec.format);
  const count = spec.count === undefined ? undefined : Number(spec.count);
  if (count !== undefined && (!Number.isInteger(count) || count < 1)) {
    throw new Error("tiles.count must be a positive integer");
  }

  let data: Buffer;
  if (format === "none") {
    if (address < 0 || address >= rom.length) throw new Error(`tiles.address out of bounds: ${address}`);
    if (count === undefined) throw new Error("tiles.count is required for raw tile data");
    const bytes = count * TILE_BYTES;
    if (address + bytes > rom.length) throw new Error("Raw tile data out of bounds");
    data = rom.subarray(address, address + bytes);
  } else if (format === "dune-lzss") {
    data = decodeDuneLzss(rom, address);
    if (count !== undefined) {
      if (data.length < count * TILE_BYTES) throw new Error("Compressed tile stream is shorter than tiles.count");
      data = data.subarray(0, count * TILE_BYTES);
    }
  } else if (format === "dune-lzss-list") {
    const result = decodeDuneTileList(rom, address);
    data = result.data;
    if (count !== undefined) {
      if (data.length < count * TILE_BYTES) throw new Error("Tile list is shorter than tiles.count");
      data = data.subarray(0, count * TILE_BYTES);
    }
  } else {
    if (format === "kosinski") data = decodeKosinski(rom, address);
    else if (format === "nemesis") data = decodeNemesis(rom, address);
    else data = decodeEnigma(rom, address);
    if (count !== undefined) {
      if (data.length < count * TILE_BYTES) throw new Error("Compressed tile stream is shorter than tiles.count");
      data = data.subarray(0, count * TILE_BYTES);
    }
  }
  if (data.length < TILE_BYTES) throw new Error("Tile data is empty");
  return data;
}

function parsePlanes(rom: Buffer, rawPlanes: unknown): RenderPlane[] {
  if (!Array.isArray(rawPlanes) || rawPlanes.length === 0) throw new Error("planes must be a non-empty array");
  return rawPlanes.map((raw, i) => {
    if (!raw || typeof raw !== "object") throw new Error(`planes[${i}] must be an object`);
    const spec = raw as Record<string, unknown>;
    const address = parseAddress(spec.address, `planes[${i}].address`);
    const format = parseFormat(spec.format);
    const width = Number(spec.width);
    if (!Number.isInteger(width) || width < 1 || width > 512) {
      throw new Error(`planes[${i}].width must be an integer in 1..512`);
    }
    const heightArg = spec.height === undefined ? undefined : Number(spec.height);
    if (heightArg !== undefined && (!Number.isInteger(heightArg) || heightArg < 1 || heightArg > 512)) {
      throw new Error(`planes[${i}].height must be an integer in 1..512`);
    }
    const offsetX = spec.offsetX === undefined ? 0 : Number(spec.offsetX);
    const offsetY = spec.offsetY === undefined ? 0 : Number(spec.offsetY);
    if (!Number.isInteger(offsetX) || !Number.isInteger(offsetY)) {
      throw new Error(`planes[${i}] offsets must be integers`);
    }
    const tileBase = spec.tileBase === undefined ? undefined : Number(spec.tileBase);
    if (tileBase !== undefined && (!Number.isInteger(tileBase) || tileBase < 0 || tileBase > 0x7ff)) {
      throw new Error(`planes[${i}].tileBase must be an integer in 0..2047`);
    }

    let bytes: Buffer;
    if (format === "none") {
      if (heightArg === undefined) throw new Error(`planes[${i}].height is required for raw plane data`);
      const size = width * heightArg * 2;
      if (address < 0 || address + size > rom.length) throw new Error(`planes[${i}] raw data out of bounds`);
      bytes = rom.subarray(address, address + size);
    } else if (format === "dune-lzss") {
      bytes = decodeDuneLzss(rom, address);
    } else if (format === "dune-lzss-list") {
      bytes = decodeDunePlaneStream(rom, address).data;
    } else if (format === "kosinski") {
      bytes = decodeKosinski(rom, address);
    } else if (format === "nemesis") {
      bytes = decodeNemesis(rom, address);
    } else {
      bytes = decodeEnigma(rom, address);
    }

    const words = bytesToWords(bytes);
    let height: number;
    if (heightArg !== undefined) {
      if (words.length < width * heightArg) {
        throw new Error(
          `planes[${i}] data is shorter than width*height (${words.length} words, expected ${width * heightArg})`,
        );
      }
      height = heightArg;
    } else {
      if (words.length === 0) throw new Error(`planes[${i}] has no data`);
      if (words.length % width !== 0) {
        throw new Error(
          `planes[${i}] auto-height is ambiguous: ${words.length} words is not a multiple of width ${width}`,
        );
      }
      height = words.length / width;
    }
    return {
      words,
      width,
      height,
      offsetX,
      offsetY,
      ...(tileBase !== undefined ? { tileBase } : {}),
      transparentColor0: spec.transparentColor0 === true,
    };
  });
}

export class TileDecoderTool implements Tool {
  name = "decode_tiles";
  description =
    "Декодирует 4bpp тайлы Genesis (2 пикселя/байт, 8x8) и tilemap-слои (поддерживает Dune LZSS/списки чанков, Kosinski, Nemesis, Enigma), рендерит viewport в PNG через pngjs внутрь workspace/extracted.";

  parameters = {
    type: "object",
    properties: {
      romPath: { type: "string", description: "Путь к ROM внутри workspace" },
      outputPath: { type: "string", description: "PNG-файл внутри workspace/extracted" },
      palettePath: { type: "string", description: "JSON палитры из PaletteExtractorTool внутри workspace/extracted" },
      palettes: {
        type: "array",
        description: "Инлайн-палитры (альтернатива palettePath): массив линий из hex-цветов",
      },
      viewport: {
        type: "object",
        properties: {
          widthTiles: { type: "number" },
          heightTiles: { type: "number" },
        },
      },
      tiles: {
        type: "object",
        properties: {
          address: { type: ["string", "number"] },
          format: { type: "string", enum: DATA_FORMATS },
          count: { type: "number" },
        },
        required: ["address"],
      },
      planes: {
        type: "array",
        items: {
          type: "object",
          properties: {
            address: { type: ["string", "number"] },
            format: { type: "string", enum: DATA_FORMATS },
            width: { type: "number" },
            height: { type: "number" },
            offsetX: { type: "number" },
            offsetY: { type: "number" },
            tileBase: { type: "number" },
            transparentColor0: { type: "boolean" },
          },
          required: ["address", "width"],
        },
      },
    },
    required: ["romPath", "outputPath", "tiles", "planes"],
  };

  async execute(args: Record<string, unknown>): Promise<ToolResult> {
    const fail = (error: string): ToolResult => ({ toolCallId: "", success: false, error });
    const romPath = args.romPath as string;
    const outputPath = args.outputPath as string;
    let absRom: string;
    try {
      absRom = await resolveExistingInsideWorkspace(romPath, "ROM path");
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }
    if (typeof outputPath !== "string" || outputPath.length === 0) return fail("outputPath is required");

    let absOut: string;
    try {
      absOut = await resolveOutputPath(outputPath);
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }

    try {
      const viewportRaw = (args.viewport ?? {}) as Record<string, unknown>;
      const widthTiles = viewportRaw.widthTiles === undefined ? 40 : Number(viewportRaw.widthTiles);
      const heightTiles = viewportRaw.heightTiles === undefined ? 28 : Number(viewportRaw.heightTiles);
      if (!Number.isInteger(widthTiles) || widthTiles < 1 || widthTiles > 128) {
        return fail("viewport.widthTiles must be an integer in 1..128");
      }
      if (!Number.isInteger(heightTiles) || heightTiles < 1 || heightTiles > 128) {
        return fail("viewport.heightTiles must be an integer in 1..128");
      }

      let palettes: Array<Array<RGB>>;
      if (args.palettePath !== undefined) {
        const paletteText = await readExtractedFile(String(args.palettePath), "palettePath");
        palettes = palettesFromJson(JSON.parse(paletteText));
      } else if (args.palettes !== undefined) {
        palettes = parseInlinePalettes(args.palettes);
      } else {
        return fail("palettePath or palettes is required");
      }
      if (palettes.some((line) => line.length === 0 || line.length > PALETTE_SIZE)) {
        return fail(`Each palette line must contain 1..${PALETTE_SIZE} colors`);
      }

      const rom = fs.readFileSync(absRom);
      const tiles = parseTiles(rom, args.tiles);
      const planes = parsePlanes(rom, args.planes);
      const png = renderViewport({ widthTiles, heightTiles, tiles, planes, palettes });

      fs.mkdirSync(path.dirname(absOut), { recursive: true });
      fs.writeFileSync(absOut, png);

      const width = widthTiles * TILE_SIZE;
      const height = heightTiles * TILE_SIZE;
      messageBus.log("TileDecoderTool", "info", `Rendered ${width}x${height} PNG: ${outputPath}`);

      return {
        toolCallId: "",
        success: true,
        data: {
          outputPath,
          width,
          height,
          tileCount: Math.floor(tiles.length / TILE_BYTES),
          planeCount: planes.length,
        },
      };
    } catch (error) {
      return fail(`Tile decoding failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
