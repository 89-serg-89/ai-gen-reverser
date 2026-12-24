// Этап 11.5: артефакт «точное ядро» (exact-core v1) в Base Pack (локально) и карта функций
// с реализациями для диспетчера.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { PNG } from "pngjs";
import {
  buildBasePackFromRemakePack,
  parseBasePack,
  resolveBasePackFunctionMap,
  validateBasePack,
} from "@ai-gen-reverser/contracts/base-pack.js";
import {
  ExactCoreValidationError,
  computeExactCoreHash,
  parseExactCoreArtifact,
  parseExactCoreArtifactJson,
  stringifyExactCoreArtifact,
} from "@ai-gen-reverser/contracts/exact-core.js";
import { parseRemakePack } from "@ai-gen-reverser/contracts/remake-pack.js";
import { compileLinkedCore } from "@ai-gen-reverser/extractor/core/m68k-linked-core.js";
import { buildExactCoreArtifact } from "@ai-gen-reverser/extractor/core/exact-core.js";
import { assembleRemakePack } from "@ai-gen-reverser/builder/remake-assemble.js";
import { exportRemakePack } from "@ai-gen-reverser/builder/remake-export.js";
import { buildSyntheticRemakeFixture } from "./helpers/remake-fixture.js";
import { makeTmpWorkspace } from "./helpers/fixture-rom.js";

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function sha256(buffer: Buffer): string {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function compileSyntheticExactCore(rom: Buffer) {
  const compiled = compileLinkedCore(new Uint8Array(rom));
  const exact = buildExactCoreArtifact(compiled);
  return { compiled, exact };
}

function writeExactCoreFiles(coreDir: string, rom: Buffer): void {
  const { compiled, exact } = compileSyntheticExactCore(rom);
  fs.mkdirSync(coreDir, { recursive: true });
  for (const file of compiled.files) {
    fs.writeFileSync(
      path.join(coreDir, ...file.path.split("/")),
      typeof file.content === "string" ? file.content : Buffer.from(file.content),
    );
  }
  fs.writeFileSync(path.join(coreDir, "linked-core.json"), compiled.manifestJson, "utf-8");
  fs.writeFileSync(path.join(coreDir, "exact-core.json"), exact.manifestJson, "utf-8");
}

function makeTitlePng(width = 16, height = 16): Buffer {
  const png = new PNG({ width, height });
  for (let index = 0; index < width * height; index++) {
    png.data[index * 4] = index & 0xff;
    png.data[index * 4 + 1] = (index * 3) & 0xff;
    png.data[index * 4 + 2] = (index * 7) & 0xff;
    png.data[index * 4 + 3] = 255;
  }
  return PNG.sync.write(png);
}

function writeExtractedGame(game = "testgame"): string {
  const gameRoot = path.join(ws.root, "extracted", game);
  fs.mkdirSync(path.join(gameRoot, "graphics"), { recursive: true });
  fs.writeFileSync(
    path.join(gameRoot, "graphics", "palette.json"),
    JSON.stringify({ palettes: [{ colors: [{ hex: "#000000" }, { hex: "#ffffff" }] }] }),
  );
  fs.writeFileSync(path.join(gameRoot, "graphics", "title_screen.png"), makeTitlePng());
  fs.writeFileSync(
    path.join(gameRoot, "manifest.json"),
    JSON.stringify({
      schemaVersion: 1,
      game,
      ok: true,
      header: { name: "EXACT CORE TEST" },
      graphics: {
        status: "ok",
        titleScreenPath: `extracted/${game}/graphics/title_screen.png`,
        palettePath: `extracted/${game}/graphics/palette.json`,
      },
      sound: { status: "ok", tracks: [] },
      logic: { status: "ok", functions: [] },
      assets: [],
      warnings: [],
    }),
  );
  return gameRoot;
}

let ws: ReturnType<typeof makeTmpWorkspace>;

beforeEach(() => {
  ws = makeTmpWorkspace();
});

afterEach(() => {
  ws.cleanup();
});

describe("Этап 11.5: артефакт exact-core v1", () => {
  it("собирает манифест над linked-core с картой функций и ссылками на файлы", () => {
    const rom = fs.readFileSync(ws.romPath);
    const { compiled, exact } = compileSyntheticExactCore(rom);
    const manifest = parseExactCoreArtifactJson(exact.manifestJson);

    expect(manifest.schemaVersion).toBe(1);
    expect(manifest.format).toBe("exact-core");
    expect(manifest.entryAddress).toBe(compiled.linked.entryAddress);
    expect(manifest.counts).toEqual(compiled.manifest.counts);
    expect(manifest.counts.functions).toBe(compiled.linked.functions.length);
    expect(manifest.functions).toHaveLength(manifest.counts.functions);
    expect(manifest.functions[0]).toMatchObject({
      id: compiled.linked.functions[0]!.id,
      name: compiled.linked.functions[0]!.name,
      entryAddress: compiled.linked.functions[0]!.entryAddress,
      endAddress: compiled.linked.functions[0]!.endAddress,
      region: compiled.linked.functions[0]!.region,
      implementation: "native",
    });
    expect(manifest.linkedCore.contentHash).toBe(compiled.manifest.contentHash);
    expect(manifest.linkedCore.manifest.file).toBe("linked-core.json");
    expect(manifest.linkedCore.manifest.bytes).toBe(Buffer.byteLength(compiled.manifestJson));
    expect(manifest.files.linkedIr).toEqual(compiled.manifest.files.linkedIr);
    expect(manifest.files.typescript).toEqual(compiled.manifest.files.typescript);
    expect(manifest.files.wasm).toEqual(compiled.manifest.files.wasm);
    expect(manifest.contentHash).toBe(computeExactCoreHash(manifest));
    expect(stringifyExactCoreArtifact(manifest)).toBe(exact.manifestJson);

    // Валидация ловит подмену contentHash/пути/дубль функций.
    const tampered = clone(manifest);
    tampered.contentHash = "0".repeat(64);
    expect(() => parseExactCoreArtifact(tampered)).toThrow(ExactCoreValidationError);
    expect(() => parseExactCoreArtifactJson("{bad")).toThrow(ExactCoreValidationError);

    const unsafePath = clone(manifest);
    unsafePath.files.wasm.file = "../escape.wasm";
    expect(() => parseExactCoreArtifact(unsafePath)).toThrow(/safe relative POSIX path|unsafe path/);

    const duplicated = clone(manifest);
    duplicated.functions.push({ ...duplicated.functions[0]! });
    duplicated.counts.functions = duplicated.functions.length;
    expect(() => parseExactCoreArtifact(duplicated)).toThrow(/duplicate function id|sorted/);
  });
});

describe("Этап 11.5: точное ядро в Base Pack и карта функций для диспетчера", () => {
  it("сливает core-функции с открытой логикой по адресу и строит карту реализаций", () => {
    const fixture = buildSyntheticRemakeFixture();
    const logicSource = Buffer.from("export function readInput() { return 0; }\n", "utf-8");
    const logicAsset = {
      path: "assets/logic/read_input.ts",
      kind: "logic" as const,
      mediaType: "text/plain" as const,
      bytes: logicSource.length,
      sha256: sha256(logicSource),
    };
    const remake = parseRemakePack({
      ...fixture.pack,
      assets: [...fixture.pack.assets, logicAsset],
      logic: {
        ...fixture.pack.logic,
        functions: [
          {
            name: "readInput",
            address: "0x000EC0",
            endAddress: "0x000F44",
            instructionCount: 39,
            asset: logicAsset.path,
            signatures: ["controller-read"],
            warnings: [],
          },
        ],
      },
    });
    const coreAsset = {
      path: "assets/core/exact-core.json",
      kind: "core" as const,
      mediaType: "application/json" as const,
      bytes: 2,
      sha256: "1".repeat(64),
    };
    const base = buildBasePackFromRemakePack(remake, {
      core: {
        mode: "recompiled",
        artifact: coreAsset.path,
        functions: [
          {
            id: "function:0x000ec0",
            name: "sub_0ec0",
            address: 0x000ec0,
            endAddress: 0x000f44,
            implementation: "native",
          },
          {
            id: "function:0x000200",
            name: "sub_0200",
            address: "0x000200",
            endAddress: "0x00020E",
            implementation: "native",
          },
        ],
        memory: { ramBytes: 65536 },
        warnings: [],
      },
      extraAssets: [coreAsset],
    });

    expect(base.core.mode).toBe("recompiled");
    expect(base.core.artifact).toBe("assets/core/exact-core.json");
    expect(base.core.functions.map((fn) => fn.id)).toEqual([
      "function:readInput",
      "function:0x000200",
    ]);
    // Открытая функция сохраняет реализацию open (диспетчер выбирает её), core-запись остаётся native.
    expect(base.markup.functions).toHaveLength(2);
    expect(base.markup.functions.find((fn) => fn.id === "function:readInput")).toMatchObject({
      implementation: "open",
      openLogicId: "open:readInput",
      address: "0x000EC0",
    });
    expect(base.markup.functions.find((fn) => fn.id === "function:0x000200")).toMatchObject({
      implementation: "native",
      key: "sub_0200",
      address: "0x000200",
      endAddress: "0x00020E",
    });
    expect(base.assets.some((asset) => asset.path === "assets/core/exact-core.json")).toBe(true);
    expect(base.quality.metrics.coreFunctions).toBe(2);
    expect(base.quality.capabilities.exactCore).toBe(true);
    expect(validateBasePack(base)).toEqual({ success: true, pack: base });
    expect(parseBasePack(clone(base))).toEqual(base);

    const map = resolveBasePackFunctionMap(base);
    expect(map.map((entry) => [entry.address, entry.implementation])).toEqual([
      ["0x000200", "native"],
      ["0x000EC0", "open"],
    ]);
    expect(map[0]).toMatchObject({
      coreImplementation: "native",
      coreArtifact: "assets/core/exact-core.json",
    });
    expect(map[1]).toMatchObject({
      openLogicAsset: "assets/logic/read_input.ts",
      coreImplementation: "native",
      coreArtifact: "assets/core/exact-core.json",
    });
  });

  it("экспорт переносит exact-core в Base Pack локально, не включая его в Remake Pack", async () => {
    const gameRoot = writeExtractedGame();
    const coreDir = path.join(gameRoot, "core");
    writeExactCoreFiles(coreDir, fs.readFileSync(ws.romPath));

    const exported = await exportRemakePack({ workspaceRoot: ws.root, game: "testgame" });
    const base = parseBasePack(exported.basePack);

    expect(base.core.mode).toBe("recompiled");
    expect(base.core.artifact).toBe("assets/core/exact-core.json");
    expect(base.core.functions.length).toBeGreaterThanOrEqual(1);
    expect(base.core.functions[0]).toMatchObject({
      implementation: "native",
      address: "0x000200",
    });
    expect(base.markup.functions.length).toBe(base.core.functions.length);
    expect(base.markup.functions.every((fn) => fn.implementation === "native")).toBe(true);

    const coreFiles = [
      "exact-core.json",
      "linked-core.json",
      "program.linked.json",
      "program.linked.ts",
      "program.linked.wasm",
    ];
    for (const file of coreFiles) {
      expect(base.assets.some((asset) => asset.path === `assets/core/${file}`)).toBe(true);
      expect(fs.existsSync(path.join(exported.absoluteBaseDir, "assets", "core", file))).toBe(true);
      // В сам Remake Pack (и его assets[]) локальные байты ядра не попадают.
      expect(exported.pack.assets.some((asset) => asset.path === `assets/core/${file}`)).toBe(false);
    }
    const manifestAsset = base.assets.find((asset) => asset.path === "assets/core/exact-core.json")!;
    expect(manifestAsset.kind).toBe("core");
    expect(manifestAsset.sha256).toBe(
      sha256(fs.readFileSync(path.join(exported.absoluteBaseDir, "assets", "core", "exact-core.json"))),
    );
    expect(parseExactCoreArtifactJson(
      fs.readFileSync(path.join(exported.absoluteBaseDir, "assets", "core", "exact-core.json"), "utf-8"),
    ).counts.functions).toBe(base.core.functions.length);

    // Сборка «Base + Project» по-прежнему работает и не тянет base-only артефакты в итоговый пак.
    const assembled = assembleRemakePack({ base, baseDirAbs: exported.absoluteBaseDir });
    expect(assembled.pack).toEqual(exported.pack);

    // Карта диспетчера строится из сохранённого base.json.
    const persisted = parseBasePack(
      JSON.parse(fs.readFileSync(path.join(exported.absoluteBaseDir, "base.json"), "utf-8")),
    );
    const map = resolveBasePackFunctionMap(persisted);
    expect(map.length).toBe(persisted.core.functions.length);
    expect(map[0]!.coreArtifact).toBe("assets/core/exact-core.json");
  });

  it("пропускает повреждённый exact-core с предупреждением, сохраняя базу без ядра", async () => {
    const gameRoot = writeExtractedGame();
    const coreDir = path.join(gameRoot, "core");
    writeExactCoreFiles(coreDir, fs.readFileSync(ws.romPath));
    // Портим байты wasm: sha256 в манифесте перестаёт совпадать.
    const wasmPath = path.join(coreDir, "program.linked.wasm");
    const wasm = fs.readFileSync(wasmPath);
    wasm[0] ^= 0xff;
    fs.writeFileSync(wasmPath, wasm);

    const exported = await exportRemakePack({ workspaceRoot: ws.root, game: "testgame" });
    expect(exported.basePack.core.mode).toBe("none");
    expect(exported.basePack.core.functions).toEqual([]);
    expect(exported.warnings.some((warning) => warning.includes("core.exactCore"))).toBe(true);
    expect(exported.basePack.assets.some((asset) => asset.path.startsWith("assets/core/"))).toBe(false);
    expect(
      fs.existsSync(path.join(exported.absoluteBaseDir, "assets", "core", "exact-core.json")),
    ).toBe(false);
  });
});
