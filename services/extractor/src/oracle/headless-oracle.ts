import * as crypto from "crypto";
import * as fs from "fs";
import { createRequire } from "module";
import * as path from "path";
import { fileURLToPath, pathToFileURL } from "url";
import { PNG } from "pngjs";
import { encodeWavPcm16 } from "@ai-gen-reverser/runtime/core/audio-synth.js";
import {
  ORACLE_SPEC,
  OracleError,
  OraclePinError,
  OracleUnavailableError,
  collectOracleCorePinMismatches,
  collectOraclePackagePinMismatches,
  type OracleSpec,
} from "./oracle-spec.js";
import {
  buildOracleInputMaskTable,
  parseOracleInputScript,
  type OracleInputScript,
} from "./oracle-input.js";
import {
  buildHardwareTrace,
  diffByteArrays,
  unavailableCodeCoverage,
  type HardwareTrace,
  type HardwareTraceRamSnapshot,
  type HardwareTraceSoundDelta,
  type HardwareTraceVdpDelta,
} from "../core/hardware-trace.js";

const requireFromHere = createRequire(import.meta.url);

export const ORACLE_MAX_FRAMES = 100_000;
export const ORACLE_DEFAULT_FRAMES = 60;

const RETRO_MEMORY_SYSTEM_RAM = 2;
const RETRO_MEMORY_VIDEO_RAM = 3;
const RETRO_DEVICE_JOYPAD = 1;

// libretro environment commands (см. libretro.h)
const RETRO_ENVIRONMENT_SET_PIXEL_FORMAT = 10;
const RETRO_ENVIRONMENT_GET_CORE_OPTIONS_VERSION = 52;
const RETRO_ENVIRONMENT_GET_SYSTEM_DIRECTORY = 9;
const RETRO_ENVIRONMENT_GET_SAVE_DIRECTORY = 31;
const RETRO_ENVIRONMENT_GET_VARIABLE_UPDATE = 17;
const RETRO_ENVIRONMENT_GET_LOG_INTERFACE = 27;
const RETRO_ENVIRONMENT_GET_CAN_DUPE = 3;

export type OraclePixelFormat = 0 | 1 | 2;

export interface OracleRunOptions {
  rom: Uint8Array;
  /** Количество кадров (1..100000); кадры исполняются от 0-го. */
  frames: number;
  /** Скрипт ввода: события { frame, buttons[] } (RetroPad id), состояние держится до следующего события. */
  input?: unknown;
  /** Кадры (0-based), для которых вернуть PNG (base64). */
  capturePngFrames?: number[];
  /** Кадры (0-based), на которых снять снимки RAM/VRAM/state; по умолчанию последний кадр. */
  snapshotFrames?: number[];
  /** Добавить base64-байты RAM/VRAM в снимки (по умолчанию только SHA-256/размеры). */
  includeMemoryData?: boolean;
  /** Добавить WAV (base64) в результат (PCM строится только при запросе). */
  includeAudioWav?: boolean;
  /** Возвращать хеши всех кадров (по умолчанию true). */
  includeFrameDigests?: boolean;
  /** Этап 9.5: приложить HardwareTrace (VRAM/RAM-дельты, звук по кадрам, ввод; без регистров VDP/Z80 и покрытия кода). */
  captureHardwareTrace?: boolean | OracleHardwareTraceOptions;
}

export interface OracleHardwareTraceOptions {
  /** Кадры для снимков RAM в трассе (по умолчанию [0, frames-1]). */
  ramSnapshotFrames?: number[];
  /** Включать base64 RAM в снимки трассы (по умолчанию true). */
  includeRamData?: boolean;
  /** Включать base64 изменённых участков VRAM (по умолчанию false). */
  includeVdpDeltaData?: boolean;
  /** Максимум диапазонов VRAM в дельте (по умолчанию 256). */
  maxVdpDeltaRanges?: number;
}

export interface OracleObservedCoreInfo {
  packageVersion: string;
  wasmSha256: string;
  glueSha256: string;
  apiVersion: number;
  libraryName: string;
  libraryVersion: string;
  validExtensions: string;
  needFullpath: boolean;
  blockExtract: boolean;
}

export interface OracleIdentity {
  id: string;
  engine: string;
  role: string;
  includedInProduct: boolean;
  upstream: {
    repository: string;
    commit: string;
    romdevRepository: string;
  };
  package: {
    name: string;
    version: string;
    integrity: string;
    tarballUrl: string;
    shasum: string;
  };
  core: {
    libraryName: string;
    libraryVersion: string;
    apiVersion: number;
  };
  license: {
    id: string;
    name: string;
    url: string;
    nonCommercial: boolean;
    devOnly: boolean;
    bundledInProduct: boolean;
    note: string;
  };
  observed: OracleObservedCoreInfo;
}

export interface OracleAvInfo {
  geometry: {
    baseWidth: number;
    baseHeight: number;
    maxWidth: number;
    maxHeight: number;
    aspectRatio: number;
  };
  timing: {
    fps: number;
    sampleRate: number;
  };
}

export interface OracleFrameDigest {
  frame: number;
  width: number;
  height: number;
  sha256: string;
}

export interface OracleFrameCapture extends OracleFrameDigest {
  pngBase64: string;
}

export interface OracleMemoryRegionSnapshot {
  size: number;
  sha256: string | null;
  base64?: string;
}

export interface OracleMemorySnapshot {
  frame: number;
  ram: OracleMemoryRegionSnapshot;
  vram: OracleMemoryRegionSnapshot;
  state: {
    size: number;
    sha256: string | null;
  };
}

export interface OracleAudioResult {
  sampleRate: number;
  channels: 2;
  frames: number;
  bytes: number;
  sha256: string;
  wavBase64?: string;
}

export interface OracleRunResult {
  schemaVersion: 1;
  oracle: OracleIdentity;
  rom: { size: number; sha256: string };
  av: OracleAvInfo;
  input: OracleInputScript;
  frames: {
    requested: number;
    digests: OracleFrameDigest[];
  };
  captures: OracleFrameCapture[];
  snapshots: OracleMemorySnapshot[];
  audio: OracleAudioResult;
  hardwareTrace?: HardwareTrace;
}

export interface OracleInstallationStatus {
  pinned: OracleSpec;
  available: boolean;
  pinValid: boolean;
  packageRoot?: string;
  packageVersion?: string;
  wasmSha256?: string;
  glueSha256?: string;
  mismatches: string[];
  error?: string;
}

interface RenderedFrame {
  width: number;
  height: number;
  rgba: Buffer;
}

interface InstalledCorePackage {
  packageRoot: string;
  packageVersion: string;
  jsPath: string;
  wasmPath: string;
  wasmSha256: string;
  glueSha256: string;
}

interface EmscriptenCoreFilesystem {
  mkdirTree(path: string): void;
  writeFile(path: string, data: Uint8Array): void;
  unlink?(path: string): void;
}

interface EmscriptenCoreModule {
  FS: EmscriptenCoreFilesystem;
  HEAPU8: Uint8Array;
  HEAP32: Int32Array;
  _malloc(size: number): number;
  _free(pointer: number): void;
  UTF8ToString(pointer: number): string;
  stringToUTF8(value: string, pointer: number, maxBytes: number): void;
  addFunction(fn: (...args: number[]) => number, signature: string): number;
  removeFunction?(pointer: number): void;
  _retro_api_version(): number;
  _retro_set_environment(callback: number): void;
  _retro_set_video_refresh(callback: number): void;
  _retro_set_audio_sample(callback: number): void;
  _retro_set_audio_sample_batch(callback: number): void;
  _retro_set_input_poll(callback: number): void;
  _retro_set_input_state(callback: number): void;
  _retro_init(): void;
  _retro_deinit(): void;
  _retro_load_game(infoPointer: number): number;
  _retro_unload_game(): void;
  _retro_run(): void;
  _retro_get_system_info(infoPointer: number): void;
  _retro_get_system_av_info(infoPointer: number): void;
  _retro_set_controller_port_device(port: number, device: number): void;
  _retro_get_memory_data(id: number): number;
  _retro_get_memory_size(id: number): number;
  _retro_serialize_size(): number;
  _retro_serialize(pointer: number, size: number): number;
}

const LUT5 = new Uint8Array(32);
for (let i = 0; i < LUT5.length; i++) LUT5[i] = Math.round((i * 255) / 31);
const LUT6 = new Uint8Array(64);
for (let i = 0; i < LUT6.length; i++) LUT6[i] = Math.round((i * 255) / 63);

/** Конвертация libretro-кадра (0RGB1555 / XRGB8888 / RGB565) в RGBA8. */
export function convertOracleFrameToRgba(
  source: Uint8Array,
  sourceOffset: number,
  width: number,
  height: number,
  pitch: number,
  pixelFormat: OraclePixelFormat,
): Buffer {
  const bytesPerPixel = pixelFormat === 1 ? 4 : 2;
  if (width <= 0 || height <= 0) throw new Error(`Invalid oracle frame size ${width}x${height}`);
  if (pitch < width * bytesPerPixel) {
    throw new Error(`Invalid oracle frame pitch ${pitch} for ${width}px format ${pixelFormat}`);
  }
  if (sourceOffset < 0 || source.length < sourceOffset + pitch * height) {
    throw new Error("Oracle frame buffer is shorter than pitch * height");
  }
  const rgba = Buffer.alloc(width * height * 4);
  if (pixelFormat === 1) {
    for (let y = 0; y < height; y++) {
      let src = sourceOffset + y * pitch;
      let dst = y * width * 4;
      for (let x = 0; x < width; x++) {
        rgba[dst] = source[src + 2] ?? 0;
        rgba[dst + 1] = source[src + 1] ?? 0;
        rgba[dst + 2] = source[src] ?? 0;
        rgba[dst + 3] = 255;
        src += 4;
        dst += 4;
      }
    }
    return rgba;
  }
  for (let y = 0; y < height; y++) {
    let src = sourceOffset + y * pitch;
    let dst = y * width * 4;
    for (let x = 0; x < width; x++) {
      const word = (source[src] ?? 0) | ((source[src + 1] ?? 0) << 8);
      if (pixelFormat === 2) {
        rgba[dst] = LUT5[(word >> 11) & 0x1f];
        rgba[dst + 1] = LUT6[(word >> 5) & 0x3f];
        rgba[dst + 2] = LUT5[word & 0x1f];
      } else {
        rgba[dst] = LUT5[(word >> 10) & 0x1f];
        rgba[dst + 1] = LUT5[(word >> 5) & 0x1f];
        rgba[dst + 2] = LUT5[word & 0x1f];
      }
      rgba[dst + 3] = 255;
      src += 2;
      dst += 4;
    }
  }
  return rgba;
}

function sha256(bytes: Uint8Array): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function sha256File(filePath: string): string {
  return sha256(fs.readFileSync(filePath));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function resolveOracleIndexPathSync(): { path: string | null; checked: string[] } {
  const candidates: string[] = [];
  const envPath = process.env.ORACLE_PACKAGE_PATH?.trim();
  if (envPath) {
    let candidate = path.resolve(envPath);
    try {
      if (fs.statSync(candidate).isDirectory()) candidate = path.join(candidate, "index.js");
    } catch {
      // путь проверится ниже
    }
    candidates.push(candidate);
  } else {
    const workspaceEnv = process.env.WORKSPACE_PATH?.trim();
    if (workspaceEnv) {
      candidates.push(path.resolve(workspaceEnv, "oracle", ORACLE_SPEC.package.name, "index.js"));
    }
    candidates.push(
      path.resolve(process.cwd(), "workspace", "oracle", ORACLE_SPEC.package.name, "index.js"),
    );
    try {
      const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
      const repoCandidate = path.resolve(repoRoot, "workspace", "oracle", ORACLE_SPEC.package.name, "index.js");
      if (!candidates.includes(repoCandidate)) candidates.push(repoCandidate);
    } catch {
      // источник import.meta.url недоступен — остаются cwd/node_modules
    }
    try {
      candidates.push(requireFromHere.resolve(ORACLE_SPEC.package.name));
    } catch {
      // внешний dev-пакет не установлен в node_modules — это штатно
    }
  }
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) return { path: candidate, checked: candidates };
    } catch {
      // пробуем следующий кандидат
    }
  }
  return { path: null, checked: candidates };
}

/** Доступен ли dev-only оракул (в workspace/oracle, ORACLE_PACKAGE_PATH или node_modules). */
export function isOracleAvailable(): boolean {
  return resolveOracleIndexPathSync().path !== null;
}

async function resolveInstalledOracle(): Promise<InstalledCorePackage> {
  const resolved = resolveOracleIndexPathSync();
  if (!resolved.path) {
    throw new OracleUnavailableError(
      `Oracle package '${ORACLE_SPEC.package.name}@${ORACLE_SPEC.package.version}' is not installed. ` +
        "Run 'npm run oracle:install' to unpack the pinned dev-only oracle into workspace/oracle/ " +
        "(or set ORACLE_PACKAGE_PATH to the unpacked package/index.js). " +
        "The oracle is a dev-only tool, not a product dependency; it is never bundled into Runtime/Remake Pack/Base Pack.",
    );
  }
  const indexPath = resolved.path;

  let indexModule: unknown;
  try {
    indexModule = await import(pathToFileURL(indexPath).href);
  } catch (error) {
    throw new OracleUnavailableError(`Failed to load oracle package '${indexPath}': ${errorMessage(error)}`);
  }
  const core = (indexModule as { core?: { jsPath?: unknown; wasmPath?: unknown } }).core;
  if (!core || typeof core.jsPath !== "string" || typeof core.wasmPath !== "string") {
    throw new OracleUnavailableError("Oracle package does not export core.jsPath/core.wasmPath");
  }
  if (!fs.existsSync(core.jsPath) || !fs.existsSync(core.wasmPath)) {
    throw new OracleUnavailableError("Oracle package is missing its wasm/glue files");
  }
  const packageRoot = path.resolve(path.dirname(core.jsPath), "..");
  const packageJsonPath = path.join(packageRoot, "package.json");
  let packageVersion: unknown;
  try {
    packageVersion = (JSON.parse(fs.readFileSync(packageJsonPath, "utf8")) as { version?: unknown }).version;
  } catch (error) {
    throw new OracleUnavailableError(`Failed to read oracle package.json: ${errorMessage(error)}`);
  }
  if (typeof packageVersion !== "string") {
    throw new OracleUnavailableError("Oracle package.json has no string version");
  }
  return {
    packageRoot,
    packageVersion,
    jsPath: core.jsPath,
    wasmPath: core.wasmPath,
    wasmSha256: sha256File(core.wasmPath),
    glueSha256: sha256File(core.jsPath),
  };
}

/** Статус установленного оракула: наличие, версия, SHA-256 артефактов и соответствие пину. */
export async function getOracleInstallationStatus(): Promise<OracleInstallationStatus> {
  try {
    const installed = await resolveInstalledOracle();
    const mismatches = collectOraclePackagePinMismatches(
      installed.packageVersion,
      installed.wasmSha256,
      installed.glueSha256,
    );
    return {
      pinned: ORACLE_SPEC,
      available: true,
      pinValid: mismatches.length === 0,
      packageRoot: installed.packageRoot,
      packageVersion: installed.packageVersion,
      wasmSha256: installed.wasmSha256,
      glueSha256: installed.glueSha256,
      mismatches,
      ...(mismatches.length > 0 ? { error: `Oracle pin mismatch: ${mismatches.join("; ")}` } : {}),
    };
  } catch (error) {
    return {
      pinned: ORACLE_SPEC,
      available: false,
      pinValid: false,
      mismatches: [],
      error: errorMessage(error),
    };
  }
}

function validateRequestedFrames(frames: number): number {
  if (!Number.isInteger(frames) || frames < 1 || frames > ORACLE_MAX_FRAMES) {
    throw new Error(`Oracle frames must be an integer in 1..${ORACLE_MAX_FRAMES}`);
  }
  return frames;
}

function validateFrameList(value: number[] | undefined, totalFrames: number, label: string): number[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(`${label} must be an array of frame numbers`);
  const unique = new Set<number>();
  for (const frame of value) {
    if (!Number.isInteger(frame) || frame < 0 || frame >= totalFrames) {
      throw new Error(`${label} frame ${String(frame)} is outside 0..${totalFrames - 1}`);
    }
    unique.add(frame);
  }
  return [...unique].sort((a, b) => a - b);
}

function buildIdentity(observed: OracleObservedCoreInfo): OracleIdentity {
  return {
    id: ORACLE_SPEC.id,
    engine: ORACLE_SPEC.engine,
    role: ORACLE_SPEC.role,
    includedInProduct: ORACLE_SPEC.includedInProduct,
    upstream: { ...ORACLE_SPEC.upstream },
    package: {
      name: ORACLE_SPEC.package.name,
      version: ORACLE_SPEC.package.version,
      integrity: ORACLE_SPEC.package.integrity,
      tarballUrl: ORACLE_SPEC.package.tarballUrl,
      shasum: ORACLE_SPEC.package.shasum,
    },
    core: { ...ORACLE_SPEC.core },
    license: { ...ORACLE_SPEC.license },
    observed,
  };
}

function encodePngFrame(frame: RenderedFrame): Buffer {
  const png = new PNG({ width: frame.width, height: frame.height });
  png.data.set(frame.rgba);
  return PNG.sync.write(png);
}

function readSystemInfo(mod: EmscriptenCoreModule): {
  libraryName: string;
  libraryVersion: string;
  validExtensions: string;
  needFullpath: boolean;
  blockExtract: boolean;
} {
  const infoPointer = mod._malloc(16);
  try {
    mod._retro_get_system_info(infoPointer);
    const view = mod.HEAP32;
    const base = infoPointer >> 2;
    return {
      libraryName: mod.UTF8ToString(view[base]),
      libraryVersion: mod.UTF8ToString(view[base + 1]),
      validExtensions: mod.UTF8ToString(view[base + 2]),
      needFullpath: mod.HEAPU8[infoPointer + 12] !== 0,
      blockExtract: mod.HEAPU8[infoPointer + 13] !== 0,
    };
  } finally {
    mod._free(infoPointer);
  }
}

function readAvInfo(mod: EmscriptenCoreModule): OracleAvInfo {
  const infoPointer = mod._malloc(64);
  try {
    mod._retro_get_system_av_info(infoPointer);
    const view = new DataView(mod.HEAPU8.buffer, mod.HEAPU8.byteOffset + infoPointer, 40);
    const timing = {
      fps: view.getFloat64(24, true),
      sampleRate: view.getFloat64(32, true),
    };
    const geometry = {
      baseWidth: view.getUint32(0, true),
      baseHeight: view.getUint32(4, true),
      maxWidth: view.getUint32(8, true),
      maxHeight: view.getUint32(12, true),
      aspectRatio: view.getFloat32(16, true),
    };
    if (!Number.isFinite(timing.fps) || timing.fps <= 0) {
      throw new OracleError(`Oracle returned invalid fps: ${String(timing.fps)}`);
    }
    if (!Number.isFinite(timing.sampleRate) || timing.sampleRate <= 0) {
      throw new OracleError(`Oracle returned invalid sample rate: ${String(timing.sampleRate)}`);
    }
    return { geometry, timing };
  } finally {
    mod._free(infoPointer);
  }
}

function readOracleMemoryBytes(mod: EmscriptenCoreModule, id: number): Buffer | null {
  const size = mod._retro_get_memory_size(id);
  const pointer = mod._retro_get_memory_data(id);
  if (!size || !pointer) return null;
  return Buffer.from(mod.HEAPU8.subarray(pointer, pointer + size));
}

/**
 * Этап 12.6: libretro-регион work RAM оракула (GPGX) отдаёт 16-битные слова в порядке
 * little-endian хоста — приводим к каноническому big-endian порядку байтов 68k.
 */
export function normalizeOracleWorkRam(bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(bytes.length);
  for (let offset = 0; offset + 1 < bytes.length; offset += 2) {
    out[offset] = bytes[offset + 1]!;
    out[offset + 1] = bytes[offset]!;
  }
  if ((bytes.length & 1) === 1) out[bytes.length - 1] = bytes[bytes.length - 1]!;
  return out;
}

function snapshotMemory(
  mod: EmscriptenCoreModule,
  frame: number,
  includeMemoryData: boolean,
): OracleMemorySnapshot {
  const readRegion = (id: number, normalizeWorkRam = false): OracleMemoryRegionSnapshot => {
    const size = mod._retro_get_memory_size(id);
    const pointer = mod._retro_get_memory_data(id);
    if (!size || !pointer) return { size: 0, sha256: null };
    const raw = Buffer.from(mod.HEAPU8.subarray(pointer, pointer + size));
    const bytes = normalizeWorkRam ? Buffer.from(normalizeOracleWorkRam(raw)) : raw;
    return {
      size,
      sha256: sha256(bytes),
      ...(includeMemoryData ? { base64: bytes.toString("base64") } : {}),
    };
  };
  let stateSize = 0;
  let stateSha256: string | null = null;
  try {
    stateSize = mod._retro_serialize_size();
    if (stateSize > 0) {
      const pointer = mod._malloc(stateSize);
      try {
        if (mod._retro_serialize(pointer, stateSize)) {
          stateSha256 = sha256(Buffer.from(mod.HEAPU8.subarray(pointer, pointer + stateSize)));
        }
      } finally {
        mod._free(pointer);
      }
    }
  } catch {
    stateSize = 0;
    stateSha256 = null;
  }
  return {
    frame,
    ram: readRegion(RETRO_MEMORY_SYSTEM_RAM, true),
    vram: readRegion(RETRO_MEMORY_VIDEO_RAM),
    state: { size: stateSize, sha256: stateSha256 },
  };
}

/**
 * Запускает headless-эталон (Genesis Plus GX в WASM через libretro API) на заданное число
 * кадров и возвращает детерминированные отпечатки кадров/звука/памяти.
 */
export async function runOracle(options: OracleRunOptions): Promise<OracleRunResult> {
  const frames = validateRequestedFrames(options.frames);
  if (!(options.rom instanceof Uint8Array) || options.rom.length === 0) {
    throw new Error("Oracle ROM must be a non-empty Uint8Array");
  }
  const rom = options.rom;
  const inputScript =
    options.input === undefined
      ? ({ schemaVersion: 1, events: [] } as OracleInputScript)
      : parseOracleInputScript(options.input, frames);
  const inputMasks = buildOracleInputMaskTable(inputScript, frames);
  const pngFrames = validateFrameList(options.capturePngFrames, frames, "capturePngFrames");
  const snapshotFrames =
    options.snapshotFrames === undefined
      ? [frames - 1]
      : validateFrameList(options.snapshotFrames, frames, "snapshotFrames");
  const pngFrameSet = new Set(pngFrames);
  const snapshotFrameSet = new Set(snapshotFrames);
  const includeMemoryData = options.includeMemoryData === true;
  const includeAudioWav = options.includeAudioWav === true;
  const includeFrameDigests = options.includeFrameDigests !== false;

  const rawTrace = options.captureHardwareTrace;
  if (
    rawTrace !== undefined &&
    typeof rawTrace !== "boolean" &&
    (typeof rawTrace !== "object" || rawTrace === null || Array.isArray(rawTrace))
  ) {
    throw new Error("Oracle captureHardwareTrace must be a boolean or an options object");
  }
  const traceEnabled = rawTrace !== undefined && rawTrace !== false;
  const traceOptions: OracleHardwareTraceOptions =
    rawTrace !== undefined && typeof rawTrace === "object" ? rawTrace : {};
  const traceRamFrames =
    traceOptions.ramSnapshotFrames === undefined
      ? [...new Set([0, frames - 1])].sort((a, b) => a - b)
      : validateFrameList(traceOptions.ramSnapshotFrames, frames, "captureHardwareTrace.ramSnapshotFrames");
  const traceRamFrameSet = new Set(traceRamFrames);
  const traceIncludeRamData = traceOptions.includeRamData !== false;
  const traceIncludeVdpData = traceOptions.includeVdpDeltaData === true;
  let traceMaxVdpRanges = 256;
  if (traceOptions.maxVdpDeltaRanges !== undefined) {
    if (!Number.isInteger(traceOptions.maxVdpDeltaRanges) || traceOptions.maxVdpDeltaRanges < 1) {
      throw new Error("captureHardwareTrace.maxVdpDeltaRanges must be a positive integer");
    }
    traceMaxVdpRanges = traceOptions.maxVdpDeltaRanges;
  }

  const installed = await resolveInstalledOracle();
  const packageMismatches = collectOraclePackagePinMismatches(
    installed.packageVersion,
    installed.wasmSha256,
    installed.glueSha256,
  );
  if (packageMismatches.length > 0) throw new OraclePinError(packageMismatches);

  let glueModule: { default?: unknown };
  try {
    glueModule = (await import(pathToFileURL(installed.jsPath).href)) as { default?: unknown };
  } catch (error) {
    throw new OracleUnavailableError(`Failed to load oracle wasm glue: ${errorMessage(error)}`);
  }
  if (typeof glueModule.default !== "function") {
    throw new OracleUnavailableError("Oracle wasm glue has no default factory export");
  }
  const createCore = glueModule.default as (moduleArg?: Record<string, unknown>) => Promise<EmscriptenCoreModule>;

  const coreLogs: string[] = [];
  const mod = await createCore({
    locateFile: (file: string) =>
      file.endsWith(".wasm") ? installed.wasmPath : path.join(path.dirname(installed.jsPath), file),
    print: (line: string) => {
      coreLogs.push(line);
    },
    printErr: (line: string) => {
      coreLogs.push(line);
    },
  });

  const allocated: number[] = [];
  const callbackPointers: number[] = [];
  const allocate = (size: number): number => {
    const pointer = mod._malloc(size);
    if (!pointer) throw new OracleError(`Oracle malloc(${size}) failed`);
    allocated.push(pointer);
    return pointer;
  };
  const allocateString = (value: string): number => {
    const pointer = allocate(Buffer.byteLength(value, "utf8") + 1);
    mod.stringToUTF8(value, pointer, Buffer.byteLength(value, "utf8") + 1);
    return pointer;
  };
  const registerCallback = (fn: (...args: number[]) => number, signature: string): number => {
    const pointer = mod.addFunction(fn, signature);
    callbackPointers.push(pointer);
    return pointer;
  };

  let initialized = false;
  let loaded = false;
  let pixelFormat: OraclePixelFormat = 0;
  const romVfsPath = "/oracle/rom.gen";
  const audioChunks: Buffer[] = [];
  const audioHash = crypto.createHash("sha256");
  let audioFrames = 0;
  let currentInputMask = 0;
  let pendingFrame: RenderedFrame | null = null;
  let lastFrame: RenderedFrame | null = null;
  let callbackError: string | null = null;
  let frameAudioHash = crypto.createHash("sha256");
  let frameAudioFrames = 0;

  try {
    mod.FS.mkdirTree("/oracle");
    mod.FS.mkdirTree("/oracle/system");
    mod.FS.mkdirTree("/oracle/save");
    const systemDirPtr = allocateString("/oracle/system");
    const saveDirPtr = allocateString("/oracle/save");

    const envCallback = registerCallback((command, data) => {
      switch (command) {
        case RETRO_ENVIRONMENT_SET_PIXEL_FORMAT: {
          const format = mod.HEAP32[data >> 2];
          if (format === 0 || format === 1 || format === 2) {
            pixelFormat = format;
            return 1;
          }
          return 0;
        }
        case RETRO_ENVIRONMENT_GET_SYSTEM_DIRECTORY:
          if (data) mod.HEAP32[data >> 2] = systemDirPtr;
          return 1;
        case RETRO_ENVIRONMENT_GET_SAVE_DIRECTORY:
          if (data) mod.HEAP32[data >> 2] = saveDirPtr;
          return 1;
        case RETRO_ENVIRONMENT_GET_VARIABLE_UPDATE:
          if (data) mod.HEAP32[data >> 2] = 0;
          return 1;
        case RETRO_ENVIRONMENT_GET_CORE_OPTIONS_VERSION:
          return 0;
        case RETRO_ENVIRONMENT_GET_CAN_DUPE:
          return 0;
        case RETRO_ENVIRONMENT_GET_LOG_INTERFACE:
          return 0;
        default:
          return 0;
      }
    }, "iii");

    const videoCallback = registerCallback((dataPointer, width, height, pitch) => {
      try {
        if (!dataPointer) {
          if (lastFrame) pendingFrame = lastFrame;
          else callbackError = "video_refresh received null frame before any rendered frame";
          return 0;
        }
        const bytesPerPixel = pixelFormat === 1 ? 4 : 2;
        const bytes = pitch * height;
        if (width <= 0 || height <= 0 || pitch < width * bytesPerPixel || dataPointer + bytes > mod.HEAPU8.byteLength) {
          callbackError = `invalid video frame ${width}x${height} pitch=${pitch} format=${pixelFormat}`;
          return 0;
        }
        const source = new Uint8Array(mod.HEAPU8.buffer, mod.HEAPU8.byteOffset + dataPointer, bytes);
        const rgba = convertOracleFrameToRgba(source, 0, width, height, pitch, pixelFormat);
        const frame = { width, height, rgba };
        pendingFrame = frame;
        lastFrame = frame;
      } catch (error) {
        callbackError = errorMessage(error);
      }
      return 0;
    }, "viiii");

    const audioSampleCallback = registerCallback((left, right) => {
      const sample = Buffer.allocUnsafe(4);
      sample.writeInt16LE((left << 16) >> 16, 0);
      sample.writeInt16LE((right << 16) >> 16, 2);
      audioHash.update(sample);
      if (traceEnabled) {
        frameAudioHash.update(sample);
        frameAudioFrames++;
      }
      if (includeAudioWav) audioChunks.push(sample);
      audioFrames++;
      return 0;
    }, "vii");

    const audioBatchCallback = registerCallback((dataPointer, count) => {
      if (count <= 0 || !dataPointer) return 0;
      const bytes = mod.HEAPU8.subarray(dataPointer, dataPointer + count * 4);
      audioHash.update(bytes);
      if (traceEnabled) {
        frameAudioHash.update(bytes);
        frameAudioFrames += count;
      }
      if (includeAudioWav) audioChunks.push(Buffer.from(bytes));
      audioFrames += count;
      return count;
    }, "iii");

    const inputPollCallback = registerCallback(() => 0, "v");

    const inputStateCallback = registerCallback((port, device, index, id) => {
      if (port !== 0 || device !== RETRO_DEVICE_JOYPAD || index !== 0) return 0;
      if (id < 0 || id >= 16) return 0;
      return (currentInputMask & (1 << id)) !== 0 ? 1 : 0;
    }, "iiiii");

    mod._retro_set_environment(envCallback);
    mod._retro_set_video_refresh(videoCallback);
    mod._retro_set_audio_sample(audioSampleCallback);
    mod._retro_set_audio_sample_batch(audioBatchCallback);
    mod._retro_set_input_poll(inputPollCallback);
    mod._retro_set_input_state(inputStateCallback);
    mod._retro_init();
    initialized = true;

    const apiVersion = mod._retro_api_version();
    const systemInfo = readSystemInfo(mod);
    const coreMismatches = collectOracleCorePinMismatches(
      systemInfo.libraryName,
      systemInfo.libraryVersion,
      apiVersion,
    );
    if (coreMismatches.length > 0) throw new OraclePinError(coreMismatches);

    mod.FS.writeFile(romVfsPath, rom);
    const romPathPtr = allocateString(romVfsPath);
    const romDataPtr = allocate(rom.length);
    mod.HEAPU8.set(rom, romDataPtr);
    const gameInfoPtr = allocate(16);
    mod.HEAP32[gameInfoPtr >> 2] = romPathPtr;
    mod.HEAP32[(gameInfoPtr >> 2) + 1] = romDataPtr;
    mod.HEAP32[(gameInfoPtr >> 2) + 2] = rom.length;
    mod.HEAP32[(gameInfoPtr >> 2) + 3] = 0;

    if (!mod._retro_load_game(gameInfoPtr)) {
      const tail = coreLogs.length > 0 ? ` (${coreLogs.slice(-3).join(" | ")})` : "";
      throw new OracleError(`Oracle failed to load game ROM${tail}`);
    }
    loaded = true;
    mod._retro_set_controller_port_device(0, RETRO_DEVICE_JOYPAD);

    const av = readAvInfo(mod);
    const digests: OracleFrameDigest[] = [];
    const captures: OracleFrameCapture[] = [];
    const snapshots: OracleMemorySnapshot[] = [];
    const traceVdpDeltas: HardwareTraceVdpDelta[] = [];
    const traceSoundDeltas: HardwareTraceSoundDelta[] = [];
    const traceRamSnapshots: HardwareTraceRamSnapshot[] = [];
    const traceInputChanges: HardwareTrace["input"]["changes"] = [];
    let previousTraceVram = new Uint8Array(0);
    let previousTraceInputMask = -1;

    for (let frame = 0; frame < frames; frame++) {
      currentInputMask = inputMasks[frame];
      if (traceEnabled && currentInputMask !== previousTraceInputMask) {
        traceInputChanges.push({ frame, values: [currentInputMask] });
        previousTraceInputMask = currentInputMask;
      }
      if (traceEnabled) {
        frameAudioHash = crypto.createHash("sha256");
        frameAudioFrames = 0;
      }
      pendingFrame = null;
      mod._retro_run();
      if (callbackError) throw new OracleError(`Oracle frame ${frame}: ${callbackError}`);
      const rendered = (pendingFrame as RenderedFrame | null) ?? (lastFrame as RenderedFrame | null);
      if (!rendered) throw new OracleError(`Oracle frame ${frame} produced no video frame`);
      const digest: OracleFrameDigest = {
        frame,
        width: rendered.width,
        height: rendered.height,
        sha256: sha256(rendered.rgba),
      };
      if (includeFrameDigests) digests.push(digest);
      if (pngFrameSet.has(frame)) {
        captures.push({ ...digest, pngBase64: encodePngFrame(rendered).toString("base64") });
      }
      if (snapshotFrameSet.has(frame)) {
        snapshots.push(snapshotMemory(mod, frame, includeMemoryData));
      }
      if (traceEnabled) {
        const vram = readOracleMemoryBytes(mod, RETRO_MEMORY_VIDEO_RAM);
        const vramBytes = vram ?? new Uint8Array(0);
        if (previousTraceVram.length !== vramBytes.length) {
          previousTraceVram = new Uint8Array(vramBytes.length);
        }
        const vramDiff = diffByteArrays(previousTraceVram, vramBytes, {
          maxRanges: traceMaxVdpRanges,
          includeData: traceIncludeVdpData,
        });
        previousTraceVram = new Uint8Array(vramBytes);
        traceVdpDeltas.push({
          frame,
          vram: {
            size: Math.max(1, vramBytes.length),
            sha256: vramDiff.sha256,
            changedBytes: vramDiff.changedBytes,
            ranges: vramDiff.ranges,
            rangesTruncated: vramDiff.rangesTruncated,
          },
        });
        traceSoundDeltas.push({
          frame,
          audio: {
            generatedDelta: frameAudioFrames,
            capturedDelta: frameAudioFrames,
            pcmFrames: frameAudioFrames,
            pcmBytes: frameAudioFrames * 4,
            ...(frameAudioFrames > 0 ? { pcmSha256: frameAudioHash.digest("hex") } : {}),
          },
        });
        if (traceRamFrameSet.has(frame)) {
          const rawRam = readOracleMemoryBytes(mod, RETRO_MEMORY_SYSTEM_RAM);
          if (rawRam) {
            const ram = Buffer.from(normalizeOracleWorkRam(rawRam));
            traceRamSnapshots.push({
              frame,
              size: ram.length,
              sha256: sha256(ram),
              ...(traceIncludeRamData ? { ramBase64: ram.toString("base64") } : {}),
            });
          }
        }
      }
    }

    const audioBytes = audioFrames * 4;
    let wavBase64: string | undefined;
    if (includeAudioWav) {
      const pcmBuffer = Buffer.concat(audioChunks, audioBytes);
      const samples = new Int16Array(audioFrames * 2);
      for (let index = 0; index < samples.length; index++) {
        samples[index] = pcmBuffer.readInt16LE(index * 2);
      }
      wavBase64 = Buffer.from(encodeWavPcm16(samples, av.timing.sampleRate, 2)).toString("base64");
    }

    const observed: OracleObservedCoreInfo = {
      packageVersion: installed.packageVersion,
      wasmSha256: installed.wasmSha256,
      glueSha256: installed.glueSha256,
      apiVersion,
      libraryName: systemInfo.libraryName,
      libraryVersion: systemInfo.libraryVersion,
      validExtensions: systemInfo.validExtensions,
      needFullpath: systemInfo.needFullpath,
      blockExtract: systemInfo.blockExtract,
    };

    const identity = buildIdentity(observed);
    let hardwareTrace: HardwareTrace | undefined;
    if (traceEnabled) {
      hardwareTrace = buildHardwareTrace({
        source: {
          engine: "genesis-plus-gx",
          role: "oracle",
          version: observed.libraryVersion,
          oracle: {
            packageName: ORACLE_SPEC.package.name,
            packageVersion: installed.packageVersion,
            wasmSha256: installed.wasmSha256,
            glueSha256: installed.glueSha256,
            libraryVersion: observed.libraryVersion,
            apiVersion: observed.apiVersion,
          },
        },
        rom: { size: rom.length, sha256: sha256(rom) },
        config: {
          frames,
          audioSampleRate: Math.round(av.timing.sampleRate),
          fps: av.timing.fps,
        },
        input: {
          encoding: "retropad-buttons",
          controllers: 1,
          changes: traceInputChanges,
        },
        vdpDeltas: traceVdpDeltas,
        soundDeltas: traceSoundDeltas,
        ramSnapshots: traceRamSnapshots,
        codeCoverage: unavailableCodeCoverage(),
        warnings: [
          "Oracle HardwareTrace: libretro does not expose VDP registers/CRAM/VSRAM, Z80/YM2612/PSG state or executed PC coverage; traced sections are VRAM deltas, RAM snapshots, audio chunks and input.",
        ],
      });
    }

    const result: OracleRunResult = {
      schemaVersion: 1,
      oracle: identity,
      rom: { size: rom.length, sha256: sha256(rom) },
      av,
      input: inputScript,
      frames: { requested: frames, digests },
      captures,
      snapshots,
      audio: {
        sampleRate: av.timing.sampleRate,
        channels: 2,
        frames: audioFrames,
        bytes: audioBytes,
        sha256: audioHash.digest("hex"),
        ...(wavBase64 !== undefined ? { wavBase64 } : {}),
      },
      ...(hardwareTrace !== undefined ? { hardwareTrace } : {}),
    };
    return result;
  } finally {
    try {
      if (loaded) mod._retro_unload_game();
    } catch {
      // best-effort cleanup
    }
    try {
      if (initialized) mod._retro_deinit();
    } catch {
      // best-effort cleanup
    }
    for (const pointer of callbackPointers) {
      try {
        mod.removeFunction?.(pointer);
      } catch {
        // best-effort cleanup
      }
    }
    try {
      mod.FS.unlink?.(romVfsPath);
    } catch {
      // best-effort cleanup
    }
    for (const pointer of allocated) {
      try {
        mod._free(pointer);
      } catch {
        // best-effort cleanup
      }
    }
  }
}
