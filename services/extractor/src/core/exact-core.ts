// Этап 11.5: компактный артефакт «точное ядро» (`exact-core` v1) над `linked-core`.
// Собирает манифест с картой скомпилированных функций и ссылками на файлы ядра;
// браузерно-безопасная схема/валидация — `@ai-gen-reverser/contracts/exact-core.js`.

import {
  EXACT_CORE_FORMAT,
  EXACT_CORE_GENERATOR,
  EXACT_CORE_GENERATOR_VERSION,
  EXACT_CORE_MANIFEST_FILE,
  EXACT_CORE_ROM_FILE,
  EXACT_CORE_SCHEMA_VERSION,
  computeExactCoreHash,
  parseExactCoreArtifact,
  type ExactCoreArtifact,
  type ExactCoreFileRef,
} from "@ai-gen-reverser/contracts/exact-core.js";
import { sha256Hex } from "@ai-gen-reverser/contracts/content-hash.js";
import {
  LINKED_CORE_MANIFEST_FILE,
  type LinkedCoreCompileResult,
} from "./m68k-linked-core.js";

function textBytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function fileRef(file: string, bytes: Uint8Array): ExactCoreFileRef {
  return { file, bytes: bytes.length, sha256: sha256Hex(bytes) };
}

export interface ExactCoreArtifactBuildOptions {
  /** Этап 12.4: образ ROM для HLE-памяти браузерного режима точной копии (локально, base-only). */
  rom?: Uint8Array;
  /** Имя файла образа ROM внутри каталога core (по умолчанию `program.linked.rom`). */
  romFile?: string;
}

export interface ExactCoreArtifactBuildResult {
  manifest: ExactCoreArtifact;
  manifestJson: string;
  /** Образ ROM, если передан в options (записывается рядом с манифестом). */
  romImage?: { file: string; content: Uint8Array };
}

/** Строит `exact-core` v1 из результата `compileLinkedCore` (функции + ссылки на файлы). */
export function buildExactCoreArtifact(
  compiled: LinkedCoreCompileResult,
  options: ExactCoreArtifactBuildOptions = {},
): ExactCoreArtifactBuildResult {
  const { manifest: linkedManifest, linked, files } = compiled;
  const linkedManifestBytes = textBytes(compiled.manifestJson);
  const linkedFiles = new Map(files.map((file) => [file.path, file]));
  const refFor = (file: string): ExactCoreFileRef => {
    const entry = linkedFiles.get(file);
    if (!entry) {
      throw new Error(`Linked core artifact file '${file}' is missing from compile result`);
    }
    const bytes = typeof entry.content === "string" ? textBytes(entry.content) : entry.content;
    return fileRef(file, bytes);
  };
  let romImage: { file: string; content: Uint8Array } | undefined;
  let romRef: ExactCoreFileRef | undefined;
  if (options.rom !== undefined) {
    if (!(options.rom instanceof Uint8Array) || options.rom.length === 0) {
      throw new Error("rom image must be a non-empty Uint8Array");
    }
    const romFile = options.romFile ?? EXACT_CORE_ROM_FILE;
    romImage = { file: romFile, content: options.rom };
    romRef = fileRef(romFile, options.rom);
  }

  const draft: Omit<ExactCoreArtifact, "contentHash"> = {
    schemaVersion: EXACT_CORE_SCHEMA_VERSION,
    format: EXACT_CORE_FORMAT,
    generator: EXACT_CORE_GENERATOR,
    generatorVersion: EXACT_CORE_GENERATOR_VERSION,
    entryAddress: linked.entryAddress,
    linkedCore: {
      contentHash: linkedManifest.contentHash,
      linkedHash: linkedManifest.linkedHash,
      manifest: fileRef(LINKED_CORE_MANIFEST_FILE, linkedManifestBytes),
    },
    files: {
      linkedIr: refFor(linkedManifest.files.linkedIr.file),
      typescript: refFor(linkedManifest.files.typescript.file),
      wasm: refFor(linkedManifest.files.wasm.file),
      ...(romRef !== undefined ? { romImage: romRef } : {}),
    },
    counts: linkedManifest.counts,
    functions: linked.functions
      .map((fn) => ({
        id: fn.id,
        name: fn.name,
        entryAddress: fn.entryAddress,
        endAddress: fn.endAddress,
        region: fn.region,
        instructionCount: fn.instructionCount,
        implementation: "native" as const,
      }))
      .sort((a, b) => a.entryAddress - b.entryAddress),
    warnings: [...linkedManifest.warnings],
  };
  const manifest: ExactCoreArtifact = {
    ...draft,
    contentHash: computeExactCoreHash(draft),
  };
  const validated = parseExactCoreArtifact(manifest);
  return {
    manifest: validated,
    manifestJson: `${JSON.stringify(validated, null, 2)}\n`,
    ...(romImage !== undefined ? { romImage } : {}),
  };
}

export { EXACT_CORE_MANIFEST_FILE };
