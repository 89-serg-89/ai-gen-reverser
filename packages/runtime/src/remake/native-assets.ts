// Этап 12.4: загрузка ассетов точного ядра (exact-core v1) из встроенного хранилища пака.
// Работает только с data URL (статика без сети); проверяет SHA-256/размеры по манифесту.

import {
  parseExactCoreArtifactJson,
  type ExactCoreArtifact,
} from "@ai-gen-reverser/contracts/exact-core.js";
import { sha256Hex } from "@ai-gen-reverser/contracts/content-hash.js";
import type { RemakeNativeScene } from "@ai-gen-reverser/contracts/remake-pack.js";
import type { RemakeAssetStore } from "./pack-loader.js";

export class NativeCoreAssetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NativeCoreAssetError";
  }
}

/** Декодирует data URL (base64 или percent-encoded) в байты без fetch/Node. */
export function decodeDataUrlBytes(url: string, label: string): Uint8Array {
  if (typeof url !== "string" || !url.startsWith("data:")) {
    throw new NativeCoreAssetError(`${label}: expected an embedded data URL (no network in runtime)`);
  }
  const comma = url.indexOf(",");
  if (comma < 0) throw new NativeCoreAssetError(`${label}: malformed data URL`);
  const meta = url.slice(5, comma);
  const payload = url.slice(comma + 1);
  if (meta.includes(";base64")) {
    let binary: string;
    try {
      binary = atob(payload);
    } catch {
      throw new NativeCoreAssetError(`${label}: invalid base64 data URL`);
    }
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }
  // Percent-encoded data URL: декодируем байты (включая бинарные %XX), не перекодируя строку.
  const out: number[] = [];
  for (let i = 0; i < payload.length; i++) {
    const ch = payload.charCodeAt(i);
    if (ch === 0x25 /* % */) {
      if (i + 2 >= payload.length) {
        throw new NativeCoreAssetError(`${label}: invalid percent-encoded data URL`);
      }
      const hex = payload.slice(i + 1, i + 3);
      if (!/^[0-9a-fA-F]{2}$/.test(hex)) {
        throw new NativeCoreAssetError(`${label}: invalid percent-encoded data URL`);
      }
      out.push(Number.parseInt(hex, 16));
      i += 2;
      continue;
    }
    out.push(ch & 0xff);
  }
  return Uint8Array.from(out);
}

/** Декодирует data URL как UTF-8 текст. */
export function decodeDataUrlText(url: string, label: string): string {
  const bytes = decodeDataUrlBytes(url, label);
  return new TextDecoder().decode(bytes);
}

export function resolveCoreAssetPath(artifact: string, file: string): string {
  const slash = artifact.lastIndexOf("/");
  const dir = slash < 0 ? "" : artifact.slice(0, slash + 1);
  return `${dir}${file}`;
}

export interface LoadedNativeCore {
  manifest: ExactCoreArtifact;
  artifactPath: string;
  wasm: Uint8Array;
  rom: Uint8Array;
  paths: { linkedCore: string; wasm: string; rom: string };
}

function readStoreAsset(
  store: RemakeAssetStore,
  artifact: string,
  file: string,
  label: string,
): { path: string; url: string } {
  const path = resolveCoreAssetPath(artifact, file);
  const url = store.resolve(path);
  if (!url) throw new NativeCoreAssetError(`${label}: asset '${path}' is missing from the runtime bundle`);
  return { path, url };
}

/**
 * Загружает манифест exact-core и проверяет встроенные файлы ядра (linked-core, wasm, ROM-образ).
 * Требует `files.romImage` (без образа ROM исполнение точного ядра в браузере невозможно).
 */
export function loadNativeCoreAssets(
  native: RemakeNativeScene,
  store: RemakeAssetStore,
): LoadedNativeCore {
  const artifactPath = native.artifact;
  const manifestUrl = store.resolve(artifactPath);
  if (!manifestUrl) {
    throw new NativeCoreAssetError(`exact-core manifest '${artifactPath}' is missing from the runtime bundle`);
  }
  const manifest = parseExactCoreArtifactJson(decodeDataUrlText(manifestUrl, artifactPath));

  const linked = readStoreAsset(store, artifactPath, manifest.linkedCore.manifest.file, "exact-core linked manifest");
  const linkedBytes = decodeDataUrlBytes(linked.url, linked.path);
  if (linkedBytes.length !== manifest.linkedCore.manifest.bytes) {
    throw new NativeCoreAssetError(
      `exact-core linked manifest size mismatch (expected ${manifest.linkedCore.manifest.bytes}, got ${linkedBytes.length})`,
    );
  }
  if (sha256Hex(linkedBytes) !== manifest.linkedCore.manifest.sha256) {
    throw new NativeCoreAssetError("exact-core linked manifest sha256 mismatch");
  }

  const wasmRef = readStoreAsset(store, artifactPath, manifest.files.wasm.file, "exact-core wasm");
  const wasm = decodeDataUrlBytes(wasmRef.url, wasmRef.path);
  if (wasm.length !== manifest.files.wasm.bytes) {
    throw new NativeCoreAssetError(
      `exact-core wasm size mismatch (expected ${manifest.files.wasm.bytes}, got ${wasm.length})`,
    );
  }
  if (sha256Hex(wasm) !== manifest.files.wasm.sha256) {
    throw new NativeCoreAssetError("exact-core wasm sha256 mismatch");
  }

  if (!manifest.files.romImage) {
    throw new NativeCoreAssetError(
      "exact-core artifact has no ROM image (recompile/export with ROM image to enable fidelity scenes)",
    );
  }
  const romRef = readStoreAsset(store, artifactPath, manifest.files.romImage.file, "exact-core ROM image");
  const rom = decodeDataUrlBytes(romRef.url, romRef.path);
  if (rom.length !== manifest.files.romImage.bytes) {
    throw new NativeCoreAssetError(
      `exact-core ROM image size mismatch (expected ${manifest.files.romImage.bytes}, got ${rom.length})`,
    );
  }
  if (sha256Hex(rom) !== manifest.files.romImage.sha256) {
    throw new NativeCoreAssetError("exact-core ROM image sha256 mismatch");
  }

  return {
    manifest,
    artifactPath,
    wasm,
    rom,
    paths: { linkedCore: linked.path, wasm: wasmRef.path, rom: romRef.path },
  };
}
