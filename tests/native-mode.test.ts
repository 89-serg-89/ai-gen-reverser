// Этап 12.4: сцены native (точная копия) в паке, режим fidelity в браузерном рантайме
// и переключатель fidelity/remake.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { PNG } from "pngjs";
import {
  parseRemakePack,
  parseRemakePackJson,
  remakeNativeSceneSchema,
  remakeSceneSchema,
  validateRemakePack,
} from "@ai-gen-reverser/contracts/remake-pack.js";
import {
  computeExactCoreHash,
  parseExactCoreArtifactJson,
  EXACT_CORE_ROM_FILE,
} from "@ai-gen-reverser/contracts/exact-core.js";
import { parseBasePackJson } from "@ai-gen-reverser/contracts/base-pack.js";
import { compileLinkedCore } from "@ai-gen-reverser/extractor/core/m68k-linked-core.js";
import { buildExactCoreArtifact } from "@ai-gen-reverser/extractor/core/exact-core.js";
import { loadM68kWasmModule } from "@ai-gen-reverser/extractor/core/m68k-wasm-backend.js";
import { runM68kHle, type M68kHleCore } from "@ai-gen-reverser/extractor/core/m68k-hle-runtime.js";
import { collectBaseCoreBundleAssets } from "@ai-gen-reverser/builder/remake-build.js";
import { exportRemakePack } from "@ai-gen-reverser/builder/remake-export.js";
import { buildRemakeWeb } from "@ai-gen-reverser/builder/remake-build.js";
import {
  GenesisAudioHardware,
  NativeAudioQueue,
  attachNativeAudioOutput,
  NativeCoreAssetError,
  NativeCoreSession,
  createMapAssetStore,
  decodeDataUrlBytes,
  loadNativeCoreAssets,
  loadNativeCoreWasm,
  pumpNativeAudio,
  type NativeAudioOutput,
} from "@ai-gen-reverser/runtime/index.js";
import { renderVdpFrame } from "@ai-gen-reverser/runtime/core/vdp.js";
import { buildRemakeRuntimeCode, startHeadlessRemake } from "./helpers/headless-remake.js";
import { buildSyntheticRemakeFixture } from "./helpers/remake-fixture.js";
import { makeTmpWorkspace } from "./helpers/fixture-rom.js";

function sha256(buffer: Buffer | Uint8Array): string {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function writeLong(rom: Buffer, offset: number, value: number): void {
  rom.writeUInt32BE(value >>> 0, offset);
}

function writeWords(rom: Buffer, offset: number, words: number[]): void {
  for (let i = 0; i < words.length; i++) rom.writeUInt16BE(words[i] & 0xffff, offset + i * 2);
}

/** Синтетический ROM: настраивает VDP, красит фон/палитру и крутится в бесконечном BRA. */
function buildScreenRom(): Buffer {
  const rom = Buffer.alloc(0x1000);
  writeLong(rom, 0, 0x00fffffc);
  writeLong(rom, 4, 0x00000200);
  writeWords(rom, 0x200, [
    0x46fc, 0x2000, // move.w #$2000,sr
    0x33fc, 0x8004, 0x00c0, 0x0004, // reg0: full 9-bit palette
    0x33fc, 0x8104, 0x00c0, 0x0004, // reg1: display off/mode5
    0x33fc, 0x8c81, 0x00c0, 0x0004, // reg12: H40
    0x33fc, 0x8700, 0x00c0, 0x0004, // backdrop = color 0
    0x33fc, 0x8407, 0x00c0, 0x0004, // plane A
    0x33fc, 0x8f02, 0x00c0, 0x0004, // autoinc 2
    0x23fc, 0xc000, 0x0000, 0x00c0, 0x0004, // move.l #$C0000000,($C00004).l
    0x33fc, 0x000e, 0x00c0, 0x0000, // CRAM[0] = red (BGR 0x000E)
    0x33fc, 0x8144, 0x00c0, 0x0004, // display + mode5 (VInt выключен, IRQ не нужен)
    0x60fe, // bra.s *
  ]);
  return rom;
}

function baseRom(size = 0x1000): Buffer {
  const rom = Buffer.alloc(size);
  writeLong(rom, 0, 0x00fffffc);
  writeLong(rom, 4, 0x00000200);
  return rom;
}

function compileSessionCore(rom: Buffer, options: Parameters<typeof compileLinkedCore>[1] = {}) {
  const compiled = compileLinkedCore(new Uint8Array(rom), {
    discoverRamCode: false,
    ...options,
  });
  return { compiled, core: loadNativeCoreWasm(compiled.wasm) };
}

function dataUrl(mediaType: string, bytes: Uint8Array | string): string {
  const data = typeof bytes === "string" ? Buffer.from(bytes, "utf-8") : Buffer.from(bytes);
  return `data:${mediaType};base64,${data.toString("base64")}`;
}

function exactCoreDataUrls(rom: Buffer): {
  urls: Record<string, string>;
  manifest: ReturnType<typeof parseExactCoreArtifactJson>;
  compiled: ReturnType<typeof compileLinkedCore>;
  exact: ReturnType<typeof buildExactCoreArtifact>;
} {
  const compiled = compileLinkedCore(new Uint8Array(rom), { discoverRamCode: false });
  const exact = buildExactCoreArtifact(compiled, { rom: new Uint8Array(rom) });
  const manifest = parseExactCoreArtifactJson(exact.manifestJson);
  const urls: Record<string, string> = {
    "assets/core/exact-core.json": dataUrl("application/json", exact.manifestJson),
    [`assets/core/${manifest.linkedCore.manifest.file}`]: dataUrl(
      "application/json",
      compiled.manifestJson,
    ),
    [`assets/core/${manifest.files.wasm.file}`]: dataUrl("application/octet-stream", compiled.wasm),
  };
  for (const file of compiled.files) {
    if (file.path.endsWith(".json") || file.path.endsWith(".ts")) {
      const bytes =
        typeof file.content === "string" ? Buffer.from(file.content, "utf-8") : Buffer.from(file.content);
      urls[`assets/core/${file.path}`] = dataUrl(
        file.path.endsWith(".json") ? "application/json" : "text/plain",
        bytes,
      );
    }
  }
  if (exact.romImage) {
    urls[`assets/core/${exact.romImage.file}`] = dataUrl(
      "application/octet-stream",
      exact.romImage.content,
    );
  }
  return { urls, manifest, compiled, exact };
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
      header: { name: "NATIVE MODE TEST" },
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

function writeExactCoreFiles(coreDir: string, rom: Buffer): void {
  const compiled = compileLinkedCore(new Uint8Array(rom));
  const exact = buildExactCoreArtifact(compiled, { rom: new Uint8Array(rom) });
  fs.mkdirSync(coreDir, { recursive: true });
  for (const file of compiled.files) {
    fs.writeFileSync(
      path.join(coreDir, ...file.path.split("/")),
      typeof file.content === "string" ? file.content : Buffer.from(file.content),
    );
  }
  fs.writeFileSync(path.join(coreDir, "linked-core.json"), compiled.manifestJson, "utf-8");
  fs.writeFileSync(path.join(coreDir, "exact-core.json"), exact.manifestJson, "utf-8");
  if (exact.romImage) {
    fs.writeFileSync(path.join(coreDir, exact.romImage.file), Buffer.from(exact.romImage.content));
  }
}

let ws: ReturnType<typeof makeTmpWorkspace>;

beforeEach(() => {
  ws = makeTmpWorkspace();
});

afterEach(() => {
  ws.cleanup();
});

describe("Этап 12.4: контракт native-сцены и ROM-образа exact-core", () => {
  it("валидирует сцену native и отклоняет некорректные комбинации", () => {
    const valid = remakeSceneSchema.parse({
      id: "native",
      kind: "native",
      title: "Точная копия",
      native: { artifact: "assets/core/exact-core.json" },
    });
    expect(valid.native).toMatchObject({
      artifact: "assets/core/exact-core.json",
      region: "ntsc",
      controller: "3-button",
      captureAudio: true,
    });

    expect(() =>
      remakeSceneSchema.parse({ id: "native", kind: "native" }),
    ).toThrow(/native/);
    expect(() =>
      remakeSceneSchema.parse({
        id: "title",
        kind: "title",
        background: { type: "image", asset: "assets/graphics/title.png", width: 320, height: 224 },
        native: { artifact: "assets/core/exact-core.json" },
      }),
    ).toThrow(/only scenes with kind 'native'/);
    expect(() =>
      remakeSceneSchema.parse({
        id: "native",
        kind: "native",
        background: { type: "image", asset: "assets/graphics/title.png", width: 320, height: 224 },
        native: { artifact: "assets/core/exact-core.json" },
      }),
    ).toThrow(/cannot declare background/);

    // Пак с native-сценой не требует её artifact в assets[] (это base-only ассет).
    const pack = parseRemakePack({
      schemaVersion: 1,
      game: "testgame",
      scenes: [{ id: "native", kind: "native", native: { artifact: "assets/core/exact-core.json" } }],
    });
    expect(pack.scenes[0]?.kind).toBe("native");
    expect(validateRemakePack(pack).success).toBe(true);
  });

  it("buildExactCoreArtifact с ROM добавляет romImage и валидирует его", () => {
    const rom = buildScreenRom();
    const compiled = compileLinkedCore(new Uint8Array(rom));
    const exact = buildExactCoreArtifact(compiled, { rom: new Uint8Array(rom) });
    expect(exact.romImage?.file).toBe(EXACT_CORE_ROM_FILE);
    const manifest = parseExactCoreArtifactJson(exact.manifestJson);
    expect(manifest.files.romImage).toEqual({
      file: EXACT_CORE_ROM_FILE,
      bytes: rom.length,
      sha256: sha256(rom),
    });
    // Без ROM манифест обратно совместим и не содержит romImage.
    const legacy = buildExactCoreArtifact(compiled);
    expect(parseExactCoreArtifactJson(legacy.manifestJson).files.romImage).toBeUndefined();
  });
});

describe("Этап 12.4: NativeCoreSession (WASM-ядро на HLE-железе)", () => {
  it("совпадает с runM68kHle по шагам/тактам/регистрам и рендерит тот же VDP-кадр", () => {
    const rom = buildScreenRom();
    const compiled = compileLinkedCore(new Uint8Array(rom));
    const wasmCore: M68kHleCore = loadM68kWasmModule(compiled.wasm);
    const hle = runM68kHle(new Uint8Array(rom), wasmCore, {
      maxFrames: 3,
      region: "ntsc",
      captureVdpFrames: [0, 1, 2],
    });
    const session = new NativeCoreSession(new Uint8Array(rom), loadNativeCoreWasm(compiled.wasm), {
      region: "ntsc",
    });
    let lastFrame = 0;
    for (let i = 0; i < 3; i++) {
      const result = session.runFrame(0);
      expect(result.halted).toBe(false);
      lastFrame = result.frame;
      if (i === 2) {
        expect(result.rendered.rgba.length).toBe(result.rendered.width * result.rendered.height * 4);
        // Кадр не чёрный: CRAM[0] = красный, backdrop залит этим цветом.
        const first = Array.from(result.rendered.rgba.slice(0, 3));
        // Этап 12.6: рендер точной копии — RGB565-палитра как у GPGX (нормальный уровень: 239).
        expect(first).toEqual([239, 0, 0]);
        expect(result.rendered.rgba[3]).toBe(255);
      }
    }
    expect(lastFrame).toBe(3);
    expect(session.steps).toBe(hle.steps);
    expect(session.cycles).toBe(hle.cycles);
    expect(session.registers).toEqual({ pc: hle.registers.pc, sr: hle.registers.sr });
    expect(session.stateSnapshot().halted).toBe(false);
    expect(session.machine.frame).toBe(3);
    expect(hle.frames).toBe(3);

    // Прямой рендер из VDP сессии совпадает с последним кадром сессии.
    const direct = renderVdpFrame(session.machine.vdp, undefined, { colorSpace: "rgb565" });
    expect(Buffer.from(direct.rgba).equals(Buffer.from(session.runFrame(0).rendered.rgba))).toBe(
      true,
    );
  });

  it("применяет живой ввод (12-битная маска → геймпад 1) и отдаёт PCM/состояние", () => {
    const rom = buildScreenRom();
    const compiled = compileLinkedCore(new Uint8Array(rom));
    const session = new NativeCoreSession(new Uint8Array(rom), loadNativeCoreWasm(compiled.wasm), {
      region: "ntsc",
      controller: "6-button",
      captureAudio: true,
    });
    const before = session.machine.read8(0xa10003);
    session.runFrame(0x08); // right
    const after = session.machine.read8(0xa10003);
    expect(before).toBe(0x7f);
    expect(after).toBe(0x77);
    const state = session.stateSnapshot();
    expect(state.frame).toBe(1);
    expect(state).toMatchObject({ halted: false, stopReason: "running" });
    expect(state.pc).toBeGreaterThanOrEqual(0x200);
    // captureAudio: PCM генерируется детерминированно (тишина/нули без записей в звук).
    const pcm = session.takeCapturedAudio();
    expect(pcm.length).toBeGreaterThan(0);
    expect(pcm.length % 2).toBe(0);
    expect(session.takeCapturedAudio().length).toBe(0);
  });

  it("передаёт audioSampleRate в HLE-звук (браузерный AudioContext 48 кГц не ускоряет PCM)", () => {
    const rom = buildScreenRom();
    const compiled = compileLinkedCore(new Uint8Array(rom));
    const wasm = loadNativeCoreWasm(compiled.wasm);
    const session48 = new NativeCoreSession(new Uint8Array(rom), wasm, {
      region: "ntsc",
      controller: "6-button",
      captureAudio: true,
      audioSampleRate: 48000,
    });
    const session44 = new NativeCoreSession(new Uint8Array(rom), wasm, {
      region: "ntsc",
      controller: "6-button",
      captureAudio: true,
      audioSampleRate: 44100,
    });
    expect(session48.machine.sound.sampleRate).toBe(48000);
    expect(session44.machine.sound.sampleRate).toBe(44100);
    session48.runFrame(0);
    session44.runFrame(0);
    const pcm48 = session48.takeCapturedAudio();
    const pcm44 = session44.takeCapturedAudio();
    expect(pcm48.length).toBeGreaterThan(0);
    expect(pcm44.length).toBeGreaterThan(0);
    expect(pcm48.length / pcm44.length).toBeGreaterThan(1.05);
    expect(pcm48.length / pcm44.length).toBeLessThan(1.12);
  });
});

describe("Этап 12.4: NativeCoreSession — прерывания, STOP, исключения, лимиты и halt-причины", () => {
  it("доставляет TRAP #2 вектором в exceptionMode:'vector' и останавливается в 'halt'", () => {
    const rom = baseRom();
    writeLong(rom, 34 * 4, 0x00000400); // TRAP #2 -> вектор 34
    writeWords(rom, 0x200, [
      0x46fc, 0x2000, // move.w #$2000,sr
      0x4e42, // trap #2
      0x60fe, // bra.s *
    ]);
    writeWords(rom, 0x400, [
      0x5279, 0x00ff, 0x0000, // addq.w #1,($00FF0000).l
      0x4e73, // rte
    ]);
    const { core } = compileSessionCore(rom, { extraEntryPoints: [0x400] });

    const halted = new NativeCoreSession(new Uint8Array(rom), core, { exceptionMode: "halt" });
    const haltedResult = halted.runFrame(0);
    expect(haltedResult.halted).toBe(true);
    expect(haltedResult.stopReason).toBe("trap");

    const vectored = new NativeCoreSession(new Uint8Array(rom), core, { exceptionMode: "vector" });
    const result = vectored.runFrame(0);
    expect(result.halted).toBe(false);
    expect(result.exceptions.map((exc) => exc.vector)).toContain(34);
    expect(result.exceptions.find((exc) => exc.vector === 34)?.kind).toBe("trap#2");
    // Обработчик вернулся по RTE и выполнил addq.w #1 в RAM.
    expect(vectored.machine.read16(0xff0000)).toBe(1);
  });

  it("доставляет VBlank-прерывание с переключением банка стека и будит STOP", () => {
    const rom = baseRom();
    writeLong(rom, 0x78, 0x00000400); // VBlank vector
    writeWords(rom, 0x200, [
      0x46fc, 0x2000, // move.w #$2000,sr (маска 0)
      0x33fc, 0x8164, 0x00c0, 0x0004, // display + VInt + mode5
      0x4e72, 0x2000, // stop #$2000
      0x60fe, // bra.s *
    ]);
    writeWords(rom, 0x400, [
      0x5279, 0x00ff, 0x0000, // addq.w #1,($00FF0000).l
      0x3039, 0x00c0, 0x0004, // move.w ($00C00004).l,d0 (снять VDP status)
      0x4e73, // rte
    ]);
    const { core } = compileSessionCore(rom);
    const session = new NativeCoreSession(new Uint8Array(rom), core, { region: "ntsc" });
    // Этап 12.6 (GPGX): в кадре 0 VINT ещё не приходит; STOP будится VBlank'ом в кадре 1.
    const first = session.runFrame(0);
    expect(first.halted).toBe(false);
    expect(first.interrupts).toHaveLength(0);
    const second = session.runFrame(0);
    expect(second.halted).toBe(false);
    expect(second.interrupts.length).toBeGreaterThan(0);
    expect(second.interrupts[0]).toMatchObject({ level: 6, vector: 30 });
    expect(session.machine.read16(0xff0000)).toBeGreaterThan(0);

    // STOP с маской 7 непробуждаем VBlank (level 6) — сессия честно останавливается.
    const blockedRom = baseRom();
    writeWords(blockedRom, 0x200, [
      0x46fc, 0x2700, // move.w #$2700,sr (маска 7)
      0x4e72, 0x2700, // stop #$2700
      0x60fe,
    ]);
    const blocked = compileSessionCore(blockedRom);
    const blockedSession = new NativeCoreSession(new Uint8Array(blockedRom), blocked.core);
    const blockedResult = blockedSession.runFrame(0);
    expect(blockedResult.halted).toBe(true);
    expect(blockedResult.stopReason).toBe("stop");
  });

  it("соблюдает frame-limit/step-limit и честно останавливается на нестатическом случае", () => {
    const loopRom = baseRom();
    writeWords(loopRom, 0x200, [0x46fc, 0x2000, 0x60fe]);
    const loop = compileSessionCore(loopRom);

    const limited = new NativeCoreSession(new Uint8Array(loopRom), loop.core, { maxFrames: 1 });
    expect(limited.runFrame(0).halted).toBe(false);
    const frameLimit = limited.runFrame(0);
    expect(frameLimit.halted).toBe(true);
    expect(frameLimit.stopReason).toBe("frame-limit");

    const stepLimited = new NativeCoreSession(new Uint8Array(loopRom), loop.core, {
      maxStepsPerFrame: 10,
    });
    const stepLimit = stepLimited.runFrame(0);
    expect(stepLimit.halted).toBe(true);
    expect(stepLimit.stopReason).toBe("step-limit");
    expect(stepLimit.steps).toBeLessThanOrEqual(10);

    const indirectRom = baseRom();
    writeWords(indirectRom, 0x200, [
      0x46fc, 0x2000,
      0x2f3c, 0x0000, 0x1000, // move.l #$00001000,-(a7)
      0x4e75, // rts -> возврат за пределы связанного кода (out-of-range)
    ]);
    const indirect = compileSessionCore(indirectRom);
    const indirectResult = new NativeCoreSession(new Uint8Array(indirectRom), indirect.core).runFrame(0);
    expect(indirectResult.halted).toBe(true);
    expect(indirectResult.stopReason).toMatch(/out-of-range|indirect-bounds/);
  });

  it("ловит нечётный SP (address-error) и валидирует опции сессии", () => {
    const rom = baseRom();
    writeLong(rom, 0x78, 0x00000400);
    writeWords(rom, 0x200, [
      0x46fc, 0x2000,
      0x33fc, 0x8164, 0x00c0, 0x0004, // VInt включён
      0x2e7c, 0x00ff, 0x0001, // move.l #$00FF0001,a7 (нечётный SP)
      0x60fe,
    ]);
    writeWords(rom, 0x400, [0x4e73]);
    const { core } = compileSessionCore(rom);
    const session = new NativeCoreSession(new Uint8Array(rom), core);
    // Этап 12.6 (GPGX): нечётный SP обнаруживается при доставке VBlank-прерывания (кадр 1).
    const firstFrame = session.runFrame(0);
    expect(firstFrame.halted).toBe(false);
    const result = session.runFrame(0);
    expect(result.halted).toBe(true);
    expect(result.stopReason).toBe("address-error");

    expect(() => new NativeCoreSession(new Uint8Array(rom), core, { initialInputMask: -1 })).toThrow(
      /initialInputMask/,
    );
    expect(() => new NativeCoreSession(new Uint8Array(rom), core, { initialInputMask: 1.5 })).toThrow(
      /initialInputMask/,
    );
    expect(() => new NativeCoreSession(new Uint8Array(rom), core, { entryPoint: 0x201 })).toThrow(
      /entryPoint must be even/,
    );
    expect(() => new NativeCoreSession(new Uint8Array(rom), core, { maxStepsPerFrame: 0 })).toThrow(
      /maxStepsPerFrame/,
    );
    expect(
      () => new NativeCoreSession(new Uint8Array(rom), core, { exceptionMode: "nope" as never }),
    ).toThrow(/exceptionMode/);
  });
});

describe("Этап 12.4: негативы ассетов ядра, аудио-очереди и настроек экспорта", () => {
  it("loadNativeCoreAssets проверяет манифест, размеры/SHA-256, data URL и обязательный romImage", () => {
    const rom = buildScreenRom();
    const built = exactCoreDataUrls(rom);
    const native = remakeNativeSceneSchema.parse({ artifact: "assets/core/exact-core.json" });
    const store = () => createMapAssetStore({ ...built.urls });
    const loaded = loadNativeCoreAssets(native, store());
    expect(loaded.rom.length).toBe(rom.length);
    expect(loaded.wasm.length).toBeGreaterThan(0);

    // Повреждённый WASM (тот же размер, другой байт) -> sha256 mismatch.
    const badWasm = { ...built.urls };
    const wasmRef = built.manifest.files.wasm;
    const wasmBytes = Buffer.from(loaded.wasm);
    wasmBytes[0] ^= 0xff;
    badWasm[`assets/core/${wasmRef.file}`] = dataUrl("application/octet-stream", wasmBytes);
    expect(() => loadNativeCoreAssets(native, createMapAssetStore(badWasm))).toThrow(
      NativeCoreAssetError,
    );
    expect(() => loadNativeCoreAssets(native, createMapAssetStore(badWasm))).toThrow(/sha256/);

    // Повреждённый ROM -> sha256/size mismatch.
    const badRom = { ...built.urls };
    const romRef = built.manifest.files.romImage!;
    const romBytes = Buffer.from(rom);
    romBytes[romBytes.length - 1] ^= 0x55;
    badRom[`assets/core/${romRef.file}`] = dataUrl("application/octet-stream", romBytes);
    expect(() => loadNativeCoreAssets(native, createMapAssetStore(badRom))).toThrow(
      /ROM image sha256/,
    );

    // Манифест без romImage (с пересчитанным contentHash) -> явная ошибка.
    const noRomManifest = JSON.parse(JSON.stringify(built.manifest)) as Record<string, any>;
    delete noRomManifest.files.romImage;
    delete noRomManifest.contentHash;
    noRomManifest.contentHash = computeExactCoreHash(noRomManifest as never);
    const noRomUrls = {
      ...built.urls,
      "assets/core/exact-core.json": dataUrl(
        "application/json",
        JSON.stringify(noRomManifest),
      ),
    };
    expect(() => loadNativeCoreAssets(native, createMapAssetStore(noRomUrls))).toThrow(
      /no ROM image/,
    );

    // Не data URL / отсутствующий ассет -> понятные ошибки (сеть в рантайме запрещена).
    const network = {
      ...built.urls,
      "assets/core/exact-core.json": "https://example.invalid/exact-core.json",
    };
    expect(() => loadNativeCoreAssets(native, createMapAssetStore(network))).toThrow(
      /embedded data URL/,
    );
    const missing = { ...built.urls };
    delete missing["assets/core/exact-core.json"];
    expect(() => loadNativeCoreAssets(native, createMapAssetStore(missing))).toThrow(/missing/);

    // percent-encoded data URL декодирует байты, не перекодируя их UTF-8.
    expect(Array.from(decodeDataUrlBytes("data:application/octet-stream,%00%FF%41", "x"))).toEqual([
      0, 255, 65,
    ]);
    expect(decodeDataUrlBytes("data:text/plain,hello%20world", "x").length).toBe(11);
    expect(() => decodeDataUrlBytes("data:text/plain,%2", "x")).toThrow(/percent-encoded/);
  });

  it("NativeAudioQueue: чётность PCM, переполнение/потери, чтение и pumpNativeAudio", () => {
    const queue = new NativeAudioQueue(64);
    expect(queue.capacityFrames).toBe(64);
    expect(() => queue.pushInt16(new Int16Array([1, 2, 3]))).toThrow(/even/);
    const full = new Int16Array(128);
    for (let i = 0; i < full.length; i++) full[i] = i + 1; // 64 кадра [1,2]..[127,128]
    queue.pushInt16(full);
    expect(queue.droppedFrames).toBe(0);
    expect(queue.availableFrames).toBe(64);
    const left = new Float32Array(3);
    const right = new Float32Array(3);
    expect(queue.read(left, right, 3)).toBe(3);
    expect(Array.from(left)).toEqual([1 / 32768, 3 / 32768, 5 / 32768]);
    expect(Array.from(right)).toEqual([2 / 32768, 4 / 32768, 6 / 32768]);
    expect(queue.availableFrames).toBe(61);
    queue.pushInt16(new Int16Array([1, 2, 3, 4, 5, 6, 7, 8])); // 61+4 > 64: теряется 1 старый кадр
    expect(queue.droppedFrames).toBe(1);
    expect(queue.availableFrames).toBe(64);
    expect(queue.read(left, right, 3)).toBe(3);
    queue.clear();
    expect(queue.availableFrames).toBe(0);
    expect(queue.droppedFrames).toBe(0);
    expect(queue.read(left, right, 3)).toBe(0);
    expect(Array.from(left)).toEqual([0, 0, 0]);

    const hardware = new GenesisAudioHardware({ sampleRate: 44100, captureAudio: true });
    hardware.advanceFrame(1);
    let pushed: Int16Array[] = [];
    const output = {
      pushPcm(pcm: Int16Array) {
        pushed.push(pcm);
      },
    } as unknown as NativeAudioOutput;
    pumpNativeAudio(hardware, output);
    expect(pushed.length).toBe(1);
    expect(pushed[0]!.length).toBeGreaterThan(0);
    pumpNativeAudio(hardware, output);
    expect(pushed.length).toBe(1); // захват сброшен

    // Без AudioContext адаптер возвращает null (headless/старые окружения).
    expect(attachNativeAudioOutput(undefined)).toBeNull();
  });

  it("collectBaseCoreBundleAssets отклоняет небезопасные/отсутствующие пути", () => {
    const base = { assets: [] } as never;
    (base as { assets: unknown[] }).assets = [
      {
        id: "asset:core:x",
        kind: "core",
        path: "../escape.json",
        mediaType: "application/json",
        contentHash: "0".repeat(64),
      },
    ];
    expect(() => collectBaseCoreBundleAssets(base, ws.root)).toThrow(/Unsafe base core asset path/);
    (base as { assets: unknown[] }).assets = [
      {
        id: "asset:core:missing",
        kind: "core",
        path: "assets/core/missing.json",
        mediaType: "application/json",
        contentHash: "0".repeat(64),
      },
    ];
    expect(() => collectBaseCoreBundleAssets(base, ws.root)).toThrow(/missing/);
  });

  it("exportRemakePack уважает remake.native (enabled:false, sceneId, поля) и не встраивает ROM без native-сцены", async () => {
    const gameRoot = writeExtractedGame();
    writeExactCoreFiles(path.join(gameRoot, "core"), buildScreenRom());
    const configPath = path.join(ws.root, "games-configs", "testgame.json");
    fs.mkdirSync(path.dirname(configPath), { recursive: true });

    fs.writeFileSync(
      configPath,
      JSON.stringify({ id: "testgame", name: "Test", remake: { native: { enabled: false } } }),
    );
    const disabled = await exportRemakePack({ workspaceRoot: ws.root, game: "testgame" });
    expect(disabled.pack.scenes.some((scene) => scene.kind === "native")).toBe(false);
    const built = await buildRemakeWeb({ workspaceRoot: ws.root, game: "testgame" });
    expect(built.manifest.embedded.baseCore).toBeUndefined();
    const runtimeCode = fs.readFileSync(built.absoluteRuntimePath, "utf-8");
    expect(runtimeCode).not.toContain("data:application/octet-stream;base64,");

    // Занятый/невалидный sceneId — предупреждение, сцена не создаётся.
    fs.writeFileSync(
      configPath,
      JSON.stringify({ remake: { native: { sceneId: "title" } } }),
    );
    const occupied = await exportRemakePack({ workspaceRoot: ws.root, game: "testgame" });
    expect(occupied.warnings.some((w) => w.includes("remake.native.sceneId"))).toBe(true);
    expect(occupied.pack.scenes.some((scene) => scene.kind === "native")).toBe(false);
    fs.writeFileSync(
      configPath,
      JSON.stringify({ remake: { native: { sceneId: "bad id" } } }),
    );
    const invalid = await exportRemakePack({ workspaceRoot: ws.root, game: "testgame" });
    expect(invalid.warnings.some((w) => w.includes("invalid scene id"))).toBe(true);
    expect(invalid.pack.scenes.some((scene) => scene.kind === "native")).toBe(false);

    // Кастомные поля сцены native прокидываются в пак и валидируются.
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        remake: {
          native: {
            sceneId: "copy",
            title: "Точная копия",
            region: "pal",
            controller: "6-button",
            exceptionMode: "vector",
            entryAddress: 512,
            maxFrames: 7,
            captureAudio: false,
          },
        },
      }),
    );
    const custom = await exportRemakePack({ workspaceRoot: ws.root, game: "testgame" });
    const scene = custom.pack.scenes.find((candidate) => candidate.id === "copy");
    expect(scene).toMatchObject({
      kind: "native",
      title: "Точная копия",
      native: {
        artifact: "assets/core/exact-core.json",
        region: "pal",
        controller: "6-button",
        exceptionMode: "vector",
        entryAddress: 512,
        maxFrames: 7,
        captureAudio: false,
      },
    });

    // Нечётный entryAddress отклоняется схемой.
    expect(() =>
      remakeNativeSceneSchema.parse({
        artifact: "assets/core/exact-core.json",
        entryAddress: 513,
      }),
    ).toThrow(/even/);
  }, 90000);
});

describe("Этап 12.4: экспорт native-сцены, сборка web и переключатель fidelity/remake", () => {
  it("экспорт добавляет сцену native и переносит ROM-образ в base-only ассеты", async () => {
    const gameRoot = writeExtractedGame();
    writeExactCoreFiles(path.join(gameRoot, "core"), buildScreenRom());

    const exported = await exportRemakePack({ workspaceRoot: ws.root, game: "testgame" });
    const nativeScene = exported.pack.scenes.find((scene) => scene.kind === "native");
    expect(nativeScene).toMatchObject({
      id: "native",
      kind: "native",
      native: {
        artifact: "assets/core/exact-core.json",
        region: "ntsc",
        controller: "3-button",
        captureAudio: true,
      },
    });
    expect(nativeScene?.native?.artifact).toBe("assets/core/exact-core.json");
    const base = parseBasePackJson(fs.readFileSync(path.join(exported.absoluteBaseDir, "base.json"), "utf-8"));
    expect(base.assets.some((asset) => asset.path === `assets/core/${EXACT_CORE_ROM_FILE}`)).toBe(true);
    expect(exported.pack.assets.some((asset) => asset.path.startsWith("assets/core/"))).toBe(false);
    expect(base.remake.scenes.some((scene) => scene.kind === "native")).toBe(true);
  }, 60000);

  it("buildRemakeWeb встраивает ядро/ROM и headless исполняет fidelity, переключает режимы", async () => {
    const gameRoot = writeExtractedGame();
    writeExactCoreFiles(path.join(gameRoot, "core"), buildScreenRom());

    const built = await buildRemakeWeb({ workspaceRoot: ws.root, game: "testgame" });
    // Этап 12.5: в runtime.js встраиваются только нужные ядру файлы (exact/linked-core, WASM, ROM),
    // без тяжёлых program.linked.{json,ts}.
    expect(built.manifest.embedded.baseCore?.assets).toBe(4);
    expect(built.manifest.budgets.withinBudget).toBe(true);
    expect(built.manifest.budgets.actual.runtimeBytes).toBe(built.manifest.runtime.bytes);
    const pack = parseRemakePackJson(
      fs.readFileSync(path.join(gameRoot, "remake", "pack.json"), "utf-8"),
    );
    const runtimeCode = fs.readFileSync(built.absoluteRuntimePath, "utf-8");
    expect(runtimeCode).toContain("data:application/octet-stream;base64,");
    expect(runtimeCode).not.toContain("program.linked.ts");
    expect(runtimeCode.length).toBeLessThan(2 * 1024 * 1024);

    const fidelity = await startHeadlessRemake({
      bundle: { pack, assets: {} },
      code: runtimeCode,
      search: "?mode=fidelity",
    });
    try {
      expect(fidelity.getError()).toBe("");
      expect(fidelity.debug().getMode?.()).toBe("fidelity");
      expect(fidelity.debug().getNativeState?.()).toMatchObject({ halted: false });
      fidelity.tick();
      fidelity.tick();
      const state = fidelity.debug().getNativeState?.();
      expect(state?.frame).toBeGreaterThanOrEqual(2);
      expect(state?.halted).toBe(false);
      expect(fidelity.getStatus()).toContain("Mode: fidelity");
      expect(fidelity.getStatus()).toContain("Native frame");
      expect(fidelity.requests.fetches).toEqual([]);
      // Экран точной копии — не пустой (backdrop красный).
      const shot = fidelity.screenshotPng();
      const pixels = PNG.sync.read(shot);
      expect(pixels.width).toBe(320);
      expect(pixels.height).toBe(224);
      expect(Array.from(pixels.data.slice(0, 4))).toEqual([239, 0, 0, 255]);
      const hashA = fidelity.screenshotHash();
      // Детерминированность: повторный запуск в том же режиме даёт тот же кадр.
      const second = await startHeadlessRemake({
        bundle: { pack, assets: {} },
        code: runtimeCode,
        search: "?mode=fidelity",
      });
      try {
        second.tick();
        second.tick();
        expect(second.screenshotHash()).toBe(hashA);
      } finally {
        second.dispose();
      }
      // Совместимый query-параметр ?fidelity=1 включает тот же режим.
      const legacyQuery = await startHeadlessRemake({
        bundle: { pack, assets: {} },
        code: runtimeCode,
        search: "?fidelity=1",
      });
      try {
        expect(legacyQuery.getError()).toBe("");
        expect(legacyQuery.debug().getMode?.()).toBe("fidelity");
        legacyQuery.tick();
        expect(legacyQuery.getStatus()).toContain("Mode: fidelity");
      } finally {
        legacyQuery.dispose();
      }
    } finally {
      fidelity.dispose();
    }

    // Этап 12.5: headless-режим (?headless=1&frames=3) исполняет ядро синхронно без RAF/Canvas
    // и отдаёт детерминированный отчёт через __remakeDebug.getHeadlessReport().
    const headlessMode = await startHeadlessRemake({
      bundle: { pack, assets: {} },
      code: runtimeCode,
      search: "?headless=1&frames=3",
    });
    try {
      expect(headlessMode.getError()).toBe("");
      expect(headlessMode.pendingFrames()).toBe(0); // RAF не планируется — режим без анимационного цикла
      expect(headlessMode.debug().isHeadless?.()).toBe(true);
      expect(headlessMode.debug().getMode?.()).toBe("fidelity");
      const report = headlessMode.debug().getHeadlessReport?.();
      expect(report).toMatchObject({ framesRun: 3, halted: false, stopReason: "frame-limit" });
      expect(typeof (report?.final as { sha256?: unknown } | undefined)?.sha256).toBe("string");
      expect(headlessMode.getStatus()).toContain("Headless: testgame");
      expect(headlessMode.requests.fetches).toEqual([]);
      const secondHeadless = await startHeadlessRemake({
        bundle: { pack, assets: {} },
        code: runtimeCode,
        search: "?headless=1&frames=3",
      });
      try {
        expect(
          (secondHeadless.debug().getHeadlessReport?.()?.final as { sha256?: string }).sha256,
        ).toBe((report?.final as { sha256?: string }).sha256);
      } finally {
        secondHeadless.dispose();
      }
      // Некорректный frames — ошибка в отчёте headless-режима, а не зависание.
      const badHeadless = await startHeadlessRemake({
        bundle: { pack, assets: {} },
        code: runtimeCode,
        search: "?headless=1&frames=0",
      });
      try {
        expect(badHeadless.debug().getHeadlessReport?.()).toMatchObject({
          error: expect.stringMatching(/headless frames/),
        });
        expect(badHeadless.getStatus()).toContain("Headless недоступен");
        expect(badHeadless.getError()).toMatch(/headless frames/);
      } finally {
        badHeadless.dispose();
      }
    } finally {
      headlessMode.dispose();
    }

    // По умолчанию — ремейк; переключатель fidelity/remake работает через debug API.
    const toggled = await startHeadlessRemake({
      bundle: { pack, assets: {} },
      code: runtimeCode,
      search: "",
    });
    try {
      expect(toggled.getError()).toBe("");
      expect(toggled.debug().getMode?.()).toBe("remake");
      toggled.tick();
      expect(toggled.getStatus()).toContain("Phase: title");
      expect(toggled.debug().setMode?.("fidelity")).toBe(true);
      expect(toggled.debug().getMode?.()).toBe("fidelity");
      toggled.tick();
      expect(toggled.debug().getNativeState?.()).toMatchObject({ halted: false });
      expect((toggled.debug().getNativeState?.().frame as number) ?? 0).toBeGreaterThanOrEqual(1);
      expect(toggled.getStatus()).toContain("Mode: fidelity");
      expect(toggled.debug().setMode?.("remake")).toBe(true);
      toggled.tick();
      expect(toggled.debug().getMode?.()).toBe("remake");
      expect(toggled.getStatus()).toContain("Phase: title");
      expect(toggled.debug().setMode?.("bogus" as never)).toBe(false);
    } finally {
      toggled.dispose();
    }
  }, 120000);

  it("режимы fidelity/remake изолируют звук: музыка ремейка на паузе в fidelity и возобновляется при возврате", async () => {
    const fixture = buildSyntheticRemakeFixture();
    const rom = buildScreenRom();
    const coreAssets = exactCoreDataUrls(rom).urls;
    const pack = parseRemakePack({
      ...fixture.pack,
      scenes: [
        ...fixture.pack.scenes,
        { id: "native", kind: "native", native: { artifact: "assets/core/exact-core.json" } },
      ],
    });
    const bundle = { pack, assets: { ...fixture.assetDataUrls, ...coreAssets } };
    const code = await buildRemakeRuntimeCode(bundle);
    const headless = await startHeadlessRemake({ bundle, code, search: "" });
    try {
      expect(headless.getError()).toBe("");
      // Boot-title сцена с music: "mainTheme" запускает музыку ремейка.
      expect(headless.debug().getAudioState()).toMatchObject({
        musicSongId: "mainTheme",
        musicPaused: false,
      });
      expect(headless.debug().setMode?.("fidelity")).toBe(true);
      expect(headless.debug().getMode?.()).toBe("fidelity");
      // В точной копии музыка ремейка ставится на паузу (не продолжает играть поверх PCM).
      expect(headless.debug().getAudioState()).toMatchObject({
        musicSongId: "mainTheme",
        musicPaused: true,
      });
      expect(headless.debug().setMode?.("remake")).toBe(true);
      // Возврат в ремейк возобновляет ту же музыку; очередь PCM точной копии очищается.
      expect(headless.debug().getAudioState()).toMatchObject({
        musicSongId: "mainTheme",
        musicPaused: false,
      });
      expect(headless.debug().getNativeState?.()).toMatchObject({ halted: false });
    } finally {
      headless.dispose();
    }
  }, 120000);

  it("без встроенного exact-core режим fidelity недоступен и остаётся remake", async () => {
    const gameRoot = writeExtractedGame();
    writeExactCoreFiles(path.join(gameRoot, "core"), buildScreenRom());
    const exported = await exportRemakePack({ workspaceRoot: ws.root, game: "testgame" });
    // Собираем рантайм с паком (и native-сценой), но без base-only ассетов ядра в bundle.
    const assets: Record<string, string> = {};
    for (const asset of exported.pack.assets) {
      const file = path.join(exported.absoluteRemakeDir, ...asset.path.split("/"));
      assets[asset.path] = `data:${asset.mediaType};base64,${fs.readFileSync(file).toString("base64")}`;
    }
    const code = await buildRemakeRuntimeCode({ pack: exported.pack, assets });
    const headlessNoCore = await startHeadlessRemake({
      bundle: { pack: exported.pack, assets },
      code,
      search: "?headless=1&frames=1",
    });
    try {
      expect(headlessNoCore.debug().getHeadlessReport?.()).toMatchObject({
        error: expect.stringMatching(/missing/),
      });
      expect(headlessNoCore.getStatus()).toContain("Headless недоступен");
    } finally {
      headlessNoCore.dispose();
    }
    const headless = await startHeadlessRemake({
      bundle: { pack: exported.pack, assets },
      code,
      search: "?mode=fidelity",
    });
    try {
      expect(headless.getError()).toBe("");
      expect(headless.debug().getMode?.()).toBe("remake");
      expect(headless.debug().setMode?.("fidelity")).toBe(false);
      expect((headless.debug().getNativeState?.().error as string) ?? "").toMatch(/missing/);
      headless.tick();
      expect(headless.getStatus()).toContain("Phase: title");
    } finally {
      headless.dispose();
    }
  }, 120000);
});
