// Этап 15.4: правовой контур — ROM и производные только локально;
// публикуется проект-ремейк или пользовательская сборка из своего ROM.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { spawnSync } from "child_process";
import { PNG } from "pngjs";
import {
  LEGAL_CONTOUR_FORMAT,
  LEGAL_CONTOUR_SCHEMA_VERSION,
  LEGAL_LOCAL_ONLY_NOTICE,
  LEGAL_OWN_ROM_ATTESTATION,
  LEGAL_REMAKE_PROJECT_NOTICE,
  LegalContourValidationError,
  computeLegalContourReportHash,
  evaluateLegalBuildDeclaration,
  parseLegalContourReportJson,
  stringifyLegalContourReport,
  validateLegalBuildDeclaration,
  validateLegalContourReport,
} from "@ai-gen-reverser/contracts/legal-contour.js";
import { buildRemakeWeb } from "@ai-gen-reverser/builder/remake-build.js";
import { exportRemakePack } from "@ai-gen-reverser/builder/remake-export.js";
import { startWebServer } from "@ai-gen-reverser/studio/server.js";
import type {
  StudioPublishRequest,
  StudioPublishService,
} from "@ai-gen-reverser/studio/studio-publish.js";
import {
  classifyExtractedGameArtifact,
  runLegalContour,
} from "@ai-gen-reverser/extractor/core/legal-contour.js";
import { compileLinkedCore } from "@ai-gen-reverser/extractor/core/m68k-linked-core.js";
import { buildExactCoreArtifact } from "@ai-gen-reverser/extractor/core/exact-core.js";
import { makeTmpWorkspace } from "./helpers/fixture-rom.js";

const repoRoot = process.cwd();
const distEntry = path.join(repoRoot, "dist", "index.js");

let ws: ReturnType<typeof makeTmpWorkspace>;

function makeTitlePng(): Buffer {
  const png = new PNG({ width: 16, height: 16 });
  for (let index = 0; index < 16 * 16; index++) {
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
      header: { name: "LEGAL CONTOUR TEST" },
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
    0x46fc, 0x2000,
    0x33fc, 0x8004, 0x00c0, 0x0004,
    0x33fc, 0x8104, 0x00c0, 0x0004,
    0x33fc, 0x8c81, 0x00c0, 0x0004,
    0x33fc, 0x8700, 0x00c0, 0x0004,
    0x33fc, 0x8407, 0x00c0, 0x0004,
    0x33fc, 0x8f02, 0x00c0, 0x0004,
    0x23fc, 0xc000, 0x0000, 0x00c0, 0x0004,
    0x33fc, 0x000e, 0x00c0, 0x0000,
    0x33fc, 0x8144, 0x00c0, 0x0004,
    0x60fe,
  ]);
  return rom;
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

function writeBuildManifest(game: string, manifest: Record<string, unknown>): void {
  const webDir = path.join(ws.root, "extracted", game, "remake", "web");
  fs.mkdirSync(webDir, { recursive: true });
  fs.writeFileSync(path.join(webDir, "build.json"), `${JSON.stringify(manifest, null, 2)}\n`);
}

beforeEach(() => {
  ws = makeTmpWorkspace();
});

afterEach(() => {
  ws.cleanup();
});

describe("этап 15.4: контракт правового контура", () => {
  it("классифицирует режимы сборки: local-only, проект-ремейк и сборка из своего ROM", () => {
    const local = evaluateLegalBuildDeclaration({
      publication: "local-build",
      hasNativeScene: true,
      baseCoreAssets: 4,
      containsRomImage: true,
    });
    expect(local.violations).toEqual([]);
    expect(local.declaration).toMatchObject({
      publication: "local-build",
      scope: "local-only",
      containsRomDerivatives: true,
      containsRomImage: true,
      containsRecompiledCore: true,
      nativeScenes: 1,
      notice: LEGAL_LOCAL_ONLY_NOTICE,
    });
    expect(local.declaration.ownRomAttestation).toBeUndefined();
    expect(validateLegalBuildDeclaration(local.declaration)).toEqual(local.declaration);

    const remake = evaluateLegalBuildDeclaration({
      publication: "remake-project",
      hasNativeScene: false,
      baseCoreAssets: 0,
      containsRomImage: false,
    });
    expect(remake.violations).toEqual([]);
    expect(remake.declaration).toMatchObject({
      publication: "remake-project",
      scope: "publishable",
      containsRomDerivatives: false,
      notice: LEGAL_REMAKE_PROJECT_NOTICE,
    });

    const forbidden = evaluateLegalBuildDeclaration({
      publication: "remake-project",
      hasNativeScene: true,
      baseCoreAssets: 4,
      containsRomImage: true,
    });
    expect(forbidden.violations.length).toBeGreaterThanOrEqual(2);
    expect(() => validateLegalBuildDeclaration(forbidden.declaration)).toThrow(LegalContourValidationError);

    const ownRom = evaluateLegalBuildDeclaration({
      publication: "own-rom-build",
      hasNativeScene: true,
      baseCoreAssets: 4,
      containsRomImage: true,
    });
    expect(ownRom.violations).toEqual([]);
    expect(ownRom.declaration).toMatchObject({
      publication: "own-rom-build",
      scope: "publishable",
      containsRomDerivatives: true,
      containsRomImage: true,
      ownRomAttestation: { declared: true, statement: LEGAL_OWN_ROM_ATTESTATION },
    });
    expect(validateLegalBuildDeclaration(ownRom.declaration)).toEqual(ownRom.declaration);

    const ownRomWithoutNative = evaluateLegalBuildDeclaration({
      publication: "own-rom-build",
      hasNativeScene: false,
      baseCoreAssets: 0,
      containsRomImage: false,
    });
    expect(ownRomWithoutNative.violations).toEqual([]);
    expect(ownRomWithoutNative.declaration).toMatchObject({
      publication: "own-rom-build",
      scope: "publishable",
      containsRomDerivatives: true,
      containsRomImage: false,
      containsRecompiledCore: false,
      nativeScenes: 0,
      ownRomAttestation: { declared: true, statement: LEGAL_OWN_ROM_ATTESTATION },
    });
    expect(validateLegalBuildDeclaration(ownRomWithoutNative.declaration)).toEqual(
      ownRomWithoutNative.declaration,
    );

    // Нельзя выдать локальную сборку с производными за publishable или publishable без аттестации.
    expect(() =>
      validateLegalBuildDeclaration({
        ...ownRom.declaration,
        publication: "local-build",
        scope: "publishable",
      }),
    ).toThrow(/local-build requires scope local-only/);
    expect(() =>
      validateLegalBuildDeclaration({
        publication: "own-rom-build",
        scope: "publishable",
        containsRomDerivatives: true,
        containsRomImage: true,
        containsRecompiledCore: true,
        nativeScenes: 1,
        notice: LEGAL_OWN_ROM_ATTESTATION,
      }),
    ).toThrow(/ownRomAttestation/);
  });

  it("классифицирует пути extracted/<game>/: только web-build может быть publishable", () => {
    expect(classifyExtractedGameArtifact("roms/test.gen")).toEqual({
      category: "extracted",
      scope: "local-only",
    });
    expect(classifyExtractedGameArtifact("remake/base/assets/core/program.linked.rom")).toEqual({
      category: "remake-base",
      scope: "local-only",
    });
    expect(classifyExtractedGameArtifact("core/exact-core.json")).toEqual({
      category: "exact-core",
      scope: "local-only",
    });
    expect(classifyExtractedGameArtifact("remake/project-export.json")).toEqual({
      category: "project-export",
      scope: "local-only",
    });
    expect(classifyExtractedGameArtifact("remake/pack.json")).toEqual({
      category: "remake-pack",
      scope: "local-only",
    });
    expect(classifyExtractedGameArtifact("remake/web/build.json")).toEqual({
      category: "web-build",
      scope: "local-only",
    });
    expect(classifyExtractedGameArtifact("manifest.json")).toEqual({
      category: "extracted",
      scope: "local-only",
    });
  });
});

describe("этап 15.4: сборка web и правовой контур", () => {
  it("remake-project публикуем и не содержит base-core; local-build помечен local-only", async () => {
    writeExtractedGame();
    const local = await buildRemakeWeb({ workspaceRoot: ws.root, game: "testgame" });
    expect(local.manifest.legal).toMatchObject({
      publication: "local-build",
      scope: "local-only",
      containsRomDerivatives: false,
    });
    expect(local.manifest.embedded.baseCore).toBeUndefined();

    const published = await buildRemakeWeb({
      workspaceRoot: ws.root,
      game: "testgame",
      publication: "remake-project",
    });
    expect(published.manifest.legal).toMatchObject({
      publication: "remake-project",
      scope: "publishable",
      containsRomDerivatives: false,
      containsRomImage: false,
      containsRecompiledCore: false,
      nativeScenes: 0,
      notice: LEGAL_REMAKE_PROJECT_NOTICE,
    });
    expect(published.manifest.embedded.baseCore).toBeUndefined();

    const audit = await runLegalContour({ workspaceRoot: ws.root, games: ["testgame"] });
    expect(audit.report.ok).toBe(true);
    expect(audit.report.roms).toMatchObject({ path: "workspace/roms", scope: "local-only", files: 1 });
    const game = audit.report.games[0]!;
    expect(game.publications).toHaveLength(1);
    expect(game.publications[0]).toMatchObject({
      kind: "web-build",
      path: "extracted/testgame/remake/web",
      publication: "remake-project",
      scope: "publishable",
      violations: [],
    });
    const webCategory = game.categories.find(
      (entry) => entry.category === "web-build" && entry.scope === "publishable",
    );
    expect(webCategory?.files).toBeGreaterThanOrEqual(3);
    expect(game.artifacts.publishableFiles).toBe(webCategory?.files);
    expect(game.artifacts.localOnlyFiles).toBeGreaterThan(0);
    expect(validateLegalContourReport(audit.report).success).toBe(true);
  }, 90000);

  it("native-сборка: remake-project отклоняется, own-rom-build требует явную декларацию", async () => {
    const gameRoot = writeExtractedGame("nativegame");
    writeExactCoreFiles(path.join(gameRoot, "core"), buildScreenRom());
    await exportRemakePack({ workspaceRoot: ws.root, game: "nativegame" });

    await expect(
      buildRemakeWeb({
        workspaceRoot: ws.root,
        game: "nativegame",
        publication: "remake-project",
      }),
    ).rejects.toThrow(/Legal contour violation/);

    const ownRom = await buildRemakeWeb({
      workspaceRoot: ws.root,
      game: "nativegame",
      publication: "own-rom-build",
    });
    expect(ownRom.manifest.legal).toMatchObject({
      publication: "own-rom-build",
      scope: "publishable",
      containsRomDerivatives: true,
      containsRomImage: true,
      containsRecompiledCore: true,
      nativeScenes: 1,
      ownRomAttestation: { declared: true, statement: LEGAL_OWN_ROM_ATTESTATION },
    });
    expect(ownRom.manifest.embedded.baseCore?.assets).toBe(4);
    const runtime = fs.readFileSync(ownRom.absoluteRuntimePath, "utf-8");
    expect(runtime).toContain("data:application/octet-stream;base64,");

    const audit = await runLegalContour({ workspaceRoot: ws.root, games: ["nativegame"] });
    expect(audit.report.ok).toBe(true);
    const game = audit.report.games[0]!;
    expect(game.publications[0]).toMatchObject({
      publication: "own-rom-build",
      scope: "publishable",
      containsRomImage: true,
      ownRomAttestation: true,
      violations: [],
    });
    // core/ остаётся local-only даже при publishable web-сборке.
    expect(
      game.categories.some((entry) => entry.category === "exact-core" && entry.scope === "local-only"),
    ).toBe(true);

    // Локальная сборка с производными — local-only и не нарушение.
    const local = await buildRemakeWeb({ workspaceRoot: ws.root, game: "nativegame" });
    expect(local.manifest.legal).toMatchObject({
      publication: "local-build",
      scope: "local-only",
      containsRomImage: true,
    });
    const localAudit = await runLegalContour({ workspaceRoot: ws.root, games: ["nativegame"] });
    expect(localAudit.report.ok).toBe(true);
    expect(localAudit.report.games[0]!.publications[0]).toMatchObject({
      publication: "local-build",
      scope: "local-only",
      violations: [],
    });
  }, 90000);

  it("находит утечку: publishable-декларация с производными или старая сборка с base-core", async () => {
    writeExtractedGame("leak");
    const built = await buildRemakeWeb({
      workspaceRoot: ws.root,
      game: "leak",
      publication: "remake-project",
    });
    const manifest = JSON.parse(fs.readFileSync(built.absoluteManifestPath, "utf-8")) as Record<string, unknown>;
    // Подмена: проект-ремейк объявляет встроенный base-core/ROM-образ (и встраивает его в манифест).
    const tampered = {
      ...manifest,
      embedded: {
        ...(manifest.embedded as Record<string, unknown>),
        baseCore: { assets: 4, assetBytes: 16, dataUrlBytes: 32 },
      },
      legal: {
        ...(manifest.legal as Record<string, unknown>),
        publication: "remake-project",
        scope: "publishable",
        containsRomDerivatives: true,
        containsRomImage: true,
      },
    };
    writeBuildManifest("leak", tampered);
    const leakAudit = await runLegalContour({ workspaceRoot: ws.root, games: ["leak"] });
    expect(leakAudit.report.ok).toBe(false);
    const violations = leakAudit.report.games[0]!.violations;
    expect(violations.some((message) => message.includes("remake-project"))).toBe(true);
    expect(violations.some((message) => message.includes("ROM derivatives"))).toBe(true);
    expect(leakAudit.report.games[0]!.publications[0]!.scope).toBe("publishable");

    // Легаси-манифест без legal, но с встроенным base-core — нарушение (нужна пересборка).
    const legacy = { ...manifest, embedded: tampered.embedded };
    delete (legacy as Record<string, unknown>).legal;
    writeBuildManifest("leak", legacy);
    const legacyAudit = await runLegalContour({ workspaceRoot: ws.root, games: ["leak"] });
    expect(legacyAudit.report.ok).toBe(false);
    expect(legacyAudit.report.games[0]!.publications[0]).toMatchObject({
      publication: "local-build",
      scope: "local-only",
    });
    expect(legacyAudit.report.games[0]!.violations.some((message) => message.includes("without a legal declaration"))).toBe(true);
  }, 90000);

  it("автообнаружение игр: игнорирует файлы, служебные каталоги и symlink-корни", async () => {
    writeExtractedGame("realgame");
    const extracted = path.join(ws.root, "extracted");
    fs.writeFileSync(path.join(extracted, "extract-all-dune.log"), "log");
    fs.writeFileSync(path.join(extracted, "test-corpus-report.json"), "{}");
    fs.mkdirSync(path.join(extracted, "legal"), { recursive: true });
    fs.writeFileSync(path.join(extracted, "legal", "report.json"), "{}");
    fs.mkdirSync(path.join(extracted, "corpus"), { recursive: true });
    fs.writeFileSync(path.join(extracted, "corpus", "passport.json"), "{}");
    fs.mkdirSync(path.join(extracted, "junkdir"), { recursive: true });
    fs.writeFileSync(path.join(extracted, "junkdir", "notes.txt"), "junk");

    const outside = makeTmpWorkspace();
    try {
      const outsideDir = path.join(outside.root, "extracted", "outsidegame");
      fs.mkdirSync(outsideDir, { recursive: true });
      fs.writeFileSync(path.join(outsideDir, "manifest.json"), "{}");
      const linkPath = path.join(extracted, "linked");
      try {
        fs.symlinkSync(outside.root, linkPath, process.platform === "win32" ? "junction" : "dir");
      } catch {
        // Среда без прав на symlink/junction — остальные проверки автообнаружения остаются.
      }
      const audit = await runLegalContour({ workspaceRoot: ws.root });
      expect(audit.games).toEqual(["realgame"]);
      expect(audit.report.games.map((entry) => entry.game)).toEqual(["realgame"]);
      expect(audit.report.ok).toBe(true);
      // Повторный запуск (и отчёт в extracted/legal/report.json) не делает служебный каталог игрой.
      fs.mkdirSync(path.join(extracted, "legal"), { recursive: true });
      fs.writeFileSync(
        path.join(extracted, "legal", "report.json"),
        JSON.stringify(audit.report, null, 2),
      );
      const again = await runLegalContour({ workspaceRoot: ws.root });
      expect(again.games).toEqual(["realgame"]);
      expect(again.report.games).toEqual(audit.report.games);
      if (fs.existsSync(linkPath)) {
        if (process.platform === "win32") fs.rmdirSync(linkPath);
        else fs.unlinkSync(linkPath);
      }
    } finally {
      outside.cleanup();
    }
  }, 60000);

  it("движок ловит отсутствующий build.json, невалидную/неполную декларацию и легаси без base-core", async () => {
    writeExtractedGame("edge");
    // web/ без build.json — нарушение.
    fs.mkdirSync(path.join(ws.root, "extracted", "edge", "remake", "web"), { recursive: true });
    let audit = await runLegalContour({ workspaceRoot: ws.root, games: ["edge"] });
    expect(audit.report.ok).toBe(false);
    expect(audit.report.games[0]!.violations.some((m) => m.includes("build.json is missing"))).toBe(true);

    // Легаси build.json без legal и без base-core — publishable remake-project + warning.
    writeBuildManifest("edge", { schemaVersion: 1, embedded: { assets: 1 } });
    audit = await runLegalContour({ workspaceRoot: ws.root, games: ["edge"] });
    expect(audit.report.ok).toBe(true);
    expect(audit.report.games[0]!.publications[0]).toMatchObject({
      publication: "remake-project",
      scope: "publishable",
      violations: [],
    });
    expect(audit.report.warnings.some((m) => m.includes("no legal declaration"))).toBe(true);

    // Невалидная zod-декларация.
    writeBuildManifest("edge", {
      schemaVersion: 1,
      embedded: { assets: 1 },
      legal: { publication: "remake-project", scope: "publishable", unknown: true },
    });
    audit = await runLegalContour({ workspaceRoot: ws.root, games: ["edge"] });
    expect(audit.report.ok).toBe(false);
    expect(audit.report.games[0]!.violations.some((m) => m.includes("legal declaration is invalid"))).toBe(true);

    // own-rom-build без аттестации.
    writeBuildManifest("edge", {
      schemaVersion: 1,
      embedded: { assets: 1 },
      legal: {
        publication: "own-rom-build",
        scope: "publishable",
        containsRomDerivatives: false,
        containsRomImage: false,
        containsRecompiledCore: false,
        nativeScenes: 0,
        notice: LEGAL_OWN_ROM_ATTESTATION,
      },
    });
    audit = await runLegalContour({ workspaceRoot: ws.root, games: ["edge"] });
    expect(audit.report.ok).toBe(false);
    expect(audit.report.games[0]!.violations.some((m) => m.includes("ownRomAttestation"))).toBe(true);

    // Слишком длинное сообщение невалидной декларации обрезается до лимита схемы.
    writeBuildManifest("edge", {
      schemaVersion: 1,
      embedded: { assets: 1 },
      legal: { publication: "x".repeat(5000), scope: "publishable" },
    });
    audit = await runLegalContour({ workspaceRoot: ws.root, games: ["edge"] });
    expect(audit.report.ok).toBe(false);
    expect(audit.report.games[0]!.violations.every((m) => m.length <= 512)).toBe(true);

    // own-rom-build с base-core, но без native-сцен — противоречие.
    writeBuildManifest("edge", {
      schemaVersion: 1,
      embedded: { baseCore: { assets: 4, assetBytes: 16, dataUrlBytes: 32 } },
      legal: {
        publication: "own-rom-build",
        scope: "publishable",
        containsRomDerivatives: true,
        containsRomImage: true,
        containsRecompiledCore: true,
        nativeScenes: 0,
        notice: LEGAL_OWN_ROM_ATTESTATION,
        ownRomAttestation: { declared: true, statement: LEGAL_OWN_ROM_ATTESTATION },
      },
    });
    audit = await runLegalContour({ workspaceRoot: ws.root, games: ["edge"] });
    expect(audit.report.ok).toBe(false);
    expect(
      audit.report.games[0]!.violations.some((m) => m.includes("nativeScenes=0")),
    ).toBe(true);

    // Промежуточный symlink extracted/<game>/remake наружу не читается как сборка.
    const symGame = writeExtractedGame("symremake");
    const outsideRemake = makeTmpWorkspace();
    try {
      const target = path.join(outsideRemake.root, "remake");
      fs.mkdirSync(path.join(target, "web"), { recursive: true });
      fs.writeFileSync(
        path.join(target, "web", "build.json"),
        JSON.stringify({ schemaVersion: 1, embedded: { assets: 1 } }),
      );
      try {
        fs.symlinkSync(target, path.join(symGame, "remake"), process.platform === "win32" ? "junction" : "dir");
      } catch {
        return;
      }
      const symAudit = await runLegalContour({ workspaceRoot: ws.root, games: ["symremake"] });
      expect(symAudit.report.ok).toBe(false);
      expect(
        symAudit.report.games[0]!.violations.some((m) => m.includes("remake directory must be a real directory")),
      ).toBe(true);
    } finally {
      outsideRemake.cleanup();
    }
  }, 60000);

  it("buildRemakeWeb отклоняет неизвестный publication до экспорта, симлинки не обходятся", async () => {
    writeExtractedGame("unknown");
    await expect(
      buildRemakeWeb({
        workspaceRoot: ws.root,
        game: "unknown",
        publication: "bogus" as never,
      }),
    ).rejects.toThrow(/Unknown remake web publication mode/);
    expect(fs.existsSync(path.join(ws.root, "extracted", "unknown", "remake", "pack.json"))).toBe(false);

    // Симлинк-файл внутри игры пропускается с предупреждением.
    const gameDir = path.join(ws.root, "extracted", "unknown");
    const linkFile = path.join(gameDir, "linked-outside.json");
    try {
      fs.symlinkSync(path.join(ws.root, "roms", "test.gen"), linkFile, "file");
    } catch {
      return;
    }
    const audit = await runLegalContour({ workspaceRoot: ws.root, games: ["unknown"] });
    expect(audit.report.games[0]!.warnings.some((m) => m.includes("symlink"))).toBe(true);
    expect(audit.report.warnings.some((m) => m.includes("symlink"))).toBe(true);
  }, 60000);

  it("отчёт сериализуется детерминированно и отклоняет подделку хэша/счётчиков", async () => {
    writeExtractedGame();
    await buildRemakeWeb({ workspaceRoot: ws.root, game: "testgame", publication: "remake-project" });
    const { report } = await runLegalContour({ workspaceRoot: ws.root, games: ["testgame"] });
    expect(report.format).toBe(LEGAL_CONTOUR_FORMAT);
    expect(report.schemaVersion).toBe(LEGAL_CONTOUR_SCHEMA_VERSION);
    expect(report.contentHash).toBe(computeLegalContourReportHash(report));
    const json = stringifyLegalContourReport(report);
    expect(json.endsWith("\n")).toBe(true);
    expect(stringifyLegalContourReport(report)).toBe(json);
    expect(parseLegalContourReportJson(json)).toEqual(report);

    const badHash = validateLegalContourReport({ ...report, contentHash: "0".repeat(64) });
    expect(badHash.success).toBe(false);
    const badSummary = validateLegalContourReport({
      ...report,
      summary: { ...report.summary, files: report.summary.files + 1 },
    });
    expect(badSummary.success).toBe(false);
    const badOk = validateLegalContourReport({
      ...report,
      ok: false,
      contentHash: computeLegalContourReportHash({ ...report, ok: false }),
    });
    expect(badOk.success).toBe(false);
    expect(() => parseLegalContourReportJson(42 as never)).toThrow(/expected JSON text string/);
    expect(() => parseLegalContourReportJson("{")).toThrow(/JSON parse error/);
  }, 90000);

  it("санитизирует управляющие символы в сообщениях о нарушениях", async () => {
    writeExtractedGame("ctrl");
    writeBuildManifest("ctrl", {
      schemaVersion: 1,
      embedded: { assets: 1 },
      legal: { publication: "bad\u001b[31m\nvalue", scope: "publishable" },
    });
    const audit = await runLegalContour({ workspaceRoot: ws.root, games: ["ctrl"] });
    expect(audit.report.ok).toBe(false);
    const violations = audit.report.games[0]!.violations;
    expect(violations.length).toBeGreaterThan(0);
    for (const message of violations) {
      expect(message).not.toMatch(/[\u0000-\u001f\u007f]/);
      expect(message.length).toBeLessThanOrEqual(512);
    }
    expect(validateLegalContourReport(audit.report).success).toBe(true);
  }, 60000);
});

describe("этап 15.4: режим публикации Studio", () => {
  it("по умолчанию публикует remake-project, own-rom-build — только явно, режим пробрасывается сервису", async () => {
    writeExtractedGame("studio");
    await exportRemakePack({ workspaceRoot: ws.root, game: "studio" });
    const modes: Array<StudioPublishRequest["mode"]> = [];
    const service: StudioPublishService = {
      async build(request) {
        modes.push(request.mode);
        const publication = request.mode ?? "remake-project";
        const legal = evaluateLegalBuildDeclaration({
          publication,
          hasNativeScene: false,
          baseCoreAssets: 0,
          containsRomImage: false,
        }).declaration;
        return {
          game: request.game,
          packPath: `extracted/${request.game}/remake/pack.json`,
          basePath: `extracted/${request.game}/remake/base/base.json`,
          outputDir: `extracted/${request.game}/remake/web`,
          indexPath: `extracted/${request.game}/remake/web/index.html`,
          runtimePath: `extracted/${request.game}/remake/web/runtime.js`,
          manifestPath: `extracted/${request.game}/remake/web/build.json`,
          manifest: { legal },
          legal,
          warnings: [],
        };
      },
      async exportProject(request) {
        throw new Error(`unexpected exportProject for ${request.game}`);
      },
    };
    const handle = await startWebServer({
      workspaceRoot: ws.root,
      extractedRoot: path.join(ws.root, "extracted"),
      host: "127.0.0.1",
      port: 0,
      publishService: service,
    });
    try {
      const post = async (body: unknown) => {
        const response = await fetch(`${handle.url}/studio/studio/api/publish`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        return { status: response.status, body: (await response.json()) as Record<string, unknown> };
      };
      const defaultCall = await post({});
      expect(defaultCall.status).toBe(200);
      expect(modes).toEqual(["remake-project"]);
      const defaultOutput = defaultCall.body.output as Record<string, unknown>;
      expect(defaultOutput.legal).toMatchObject({ publication: "remake-project", scope: "publishable" });

      const ownRom = await post({ mode: "own-rom-build" });
      expect(ownRom.status).toBe(200);
      expect(modes).toEqual(["remake-project", "own-rom-build"]);
      const ownOutput = ownRom.body.output as Record<string, unknown>;
      expect(ownOutput.legal).toMatchObject({
        publication: "own-rom-build",
        scope: "publishable",
        ownRomAttestation: { declared: true, statement: LEGAL_OWN_ROM_ATTESTATION },
      });

      expect((await post({ mode: "local-build" })).status).toBe(400);
      expect((await post({ mode: "remake-project", extra: true })).status).toBe(400);
      expect((await post([])).status).toBe(400);
    } finally {
      await handle.close();
    }
  }, 60000);
});

describe("этап 15.4: CLI legal-contour", () => {
  it("пишет отчёт, завершается 1 при нарушениях и валидирует опции", async () => {
    writeExtractedGame("cli");
    const built = await buildRemakeWeb({
      workspaceRoot: ws.root,
      game: "cli",
      publication: "remake-project",
    });
    const run = (args: string[]) =>
      spawnSync(process.execPath, [distEntry, "legal-contour", ...args], {
        cwd: repoRoot,
        env: { ...process.env, WORKSPACE_PATH: ws.root, OPENAI_API_KEY: "" },
        encoding: "utf-8",
        timeout: 120000,
      });
    const ok = run(["cli"]);
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.stdout).toContain("Legal contour: 1 game(s)");
    expect(ok.stdout).toContain("Legal contour report: workspace/extracted/legal/report.json");
    const reportPath = path.join(ws.root, "extracted", "legal", "report.json");
    expect(parseLegalContourReportJson(fs.readFileSync(reportPath, "utf-8")).ok).toBe(true);

    // Порча публикации: publishable-манифест без legal, но со встроенным base-core → код 1.
    const manifest = JSON.parse(fs.readFileSync(built.absoluteManifestPath, "utf-8")) as Record<string, unknown>;
    writeBuildManifest("cli", {
      ...manifest,
      embedded: {
        ...(manifest.embedded as Record<string, unknown>),
        baseCore: { assets: 4, assetBytes: 16, dataUrlBytes: 32 },
      },
      legal: undefined,
    });
    const failed = run(["cli", "--output", "extracted/legal/cli.json"]);
    expect(failed.status).toBe(1);
    expect(failed.stdout).toContain("Violation:");
    expect(fs.existsSync(path.join(ws.root, "extracted", "legal", "cli.json"))).toBe(true);

    const unknown = run(["--nope"]);
    expect(unknown.status).toBe(1);
    expect(unknown.stderr).toMatch(/Legal contour failed: unknown option --nope/);
    const outside = run(["cli", "--output", "outside.json"]);
    expect(outside.status).toBe(1);
    expect(outside.stderr).toMatch(/Legal contour failed/);
    const badGame = run(["../escape"]);
    expect(badGame.status).toBe(1);
    expect(badGame.stderr).toMatch(/Legal contour failed/);

    // build-remake: взаимоисключающие флаги правового режима отклоняются до сборки.
    const flags = spawnSync(
      process.execPath,
      [distEntry, "build-remake", "cli", "--publish", "--own-rom"],
      {
        cwd: repoRoot,
        env: { ...process.env, WORKSPACE_PATH: ws.root, OPENAI_API_KEY: "" },
        encoding: "utf-8",
        timeout: 60000,
      },
    );
    expect(flags.status).toBe(1);
    expect(flags.stderr).toMatch(/--publish cannot be combined with --own-rom/);
  }, 120000);
});
