// Этап 16.2: тексты и шрифт — извлечение строк/глифов ROM, таблица texts, рендер шрифтом,
// слой data и редактор текстов Studio (критерий: правка строки в Studio видна в сборке).

import { describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { PNG } from "pngjs";
import { makeTmpWorkspace } from "./helpers/fixture-rom.js";
import { buildScreenRom } from "./helpers/synthetic-remake-workspace.js";
import {
  fontGlyphByteLength,
  parseRemakeFontAssetJson,
  parseTextsManifestJson,
  validateTextExtractConfig,
  validateTextsManifest,
} from "@ai-gen-reverser/contracts/texts.js";
import { parseRemakePack } from "@ai-gen-reverser/contracts/remake-pack.js";
import { extractTexts } from "@ai-gen-reverser/extractor/core/texts.js";
import { exportRemakePack } from "@ai-gen-reverser/builder/remake-export.js";
import { applyStudioEdit } from "@ai-gen-reverser/studio/studio-edit.js";
import {
  loadStudioWorkspace,
  renderStudioTextPreviewPng,
  saveStudioProject,
} from "@ai-gen-reverser/studio/studio-workspace.js";
import { renderStudioPage } from "@ai-gen-reverser/studio/studio-render.js";
import { decodePng, encodePngRgba } from "@ai-gen-reverser/studio/png.js";
import {
  drawSceneTexts,
  rasterizeRemakeText,
} from "@ai-gen-reverser/runtime/remake/font-renderer.js";

function solidPng(width = 320, height = 224, color: [number, number, number] = [8, 16, 32]): Buffer {
  const png = new PNG({ width, height });
  for (let offset = 0; offset < png.data.length; offset += 4) {
    png.data[offset] = color[0];
    png.data[offset + 1] = color[1];
    png.data[offset + 2] = color[2];
    png.data[offset + 3] = 255;
  }
  return PNG.sync.write(png);
}

function writeFile(root: string, relPath: string, content: string | Buffer): void {
  const full = path.join(root, ...relPath.split("/"));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

function palette16(): string[] {
  return ["#000000", "#FF0000", ...Array.from({ length: 14 }, () => "#FFFFFF")];
}

/** Синтетический ROM: 1bpp-шрифт (пробел + 'A') и null-terminated ASCII-строки. */
function buildTextFixtureRom(): Buffer {
  const rom = Buffer.alloc(0x1000, 0);
  rom.writeUInt32BE(0x00fffffc, 0);
  rom.writeUInt32BE(0x00000200, 4);
  // reset: бесконечный BRA.S
  rom.writeUInt16BE(0x60fe, 0x200);
  const fontAddress = 0x100;
  const glyphCount = 34;
  // Пробел (индекс 0) пустой, 'A' (код 65, индекс 33) — буква A.
  const glyphA = [0x3c, 0x42, 0x42, 0x7e, 0x42, 0x42, 0x42, 0x00];
  for (let y = 0; y < 8; y++) {
    rom[fontAddress + 33 * 8 + y] = glyphA[y]!;
  }
  rom.write("AAAA A", 0x300, "latin1");
  rom.write("HELLO WORLD", 0x310, "latin1");
  rom.write("SECOND LINE", 0x330, "latin1");
  void glyphCount;
  return rom;
}

function textFixtureConfig(): Record<string, unknown> {
  return {
    font: {
      source: "rom",
      address: "0x0100",
      firstChar: 32,
      glyphCount: 34,
      width: 8,
      height: 8,
      bitDepth: 1,
      advance: 8,
      lineHeight: 8,
      palette: palette16(),
    },
    strings: { minLength: 4, maxLength: 64, maxStrings: 32 },
    overlays: [
      {
        sceneId: "title",
        textAddress: "0x000300",
        x: 4,
        y: 4,
        clear: { x: 0, y: 0, width: 80, height: 16, color: "#000000" },
      },
    ],
  };
}

describe("этап 16.2: тексты и шрифт игры", () => {
  it("валидирует контракты texts/font: конфиг, манифест, шрифт и негативы", () => {
    const config = validateTextExtractConfig(textFixtureConfig());
    expect(config.font.source).toBe("rom");
    expect(config.font.advance).toBe(8);
    expect(() =>
      validateTextExtractConfig({
        font: { source: "rom", width: 8, height: 8 },
      }),
    ).toThrow(/requires address/);
    expect(() =>
      validateTextExtractConfig({
        font: { source: "vdp", frame: 10, tileBase: "0x0480", width: 16, height: 8 },
      }),
    ).toThrow(/8x8/);
    expect(() =>
      validateTextExtractConfig({
        font: { source: "rom", address: "0x0100", width: 7, height: 8 },
      }),
    ).toThrow(/width must be even/);

    const glyphBytes = fontGlyphByteLength(8, 8);
    expect(glyphBytes).toBe(32);
    const baseManifest = {
      schemaVersion: 1,
      format: "texts",
      game: "dune",
      font: {
        id: "font",
        asset: "texts/font.json",
        width: 8,
        height: 8,
        firstChar: 32,
        glyphCount: 1,
        advance: 8,
        lineHeight: 8,
      },
      strings: [{ id: "text_0x000300", address: "0x000300", text: "A" }],
      overlays: [{ sceneId: "title", textId: "text_0x000300", x: 1, y: 2, uppercase: false }],
      warnings: [],
    };
    expect(validateTextsManifest(baseManifest).overlays).toHaveLength(1);
    expect(() =>
      validateTextsManifest({
        ...baseManifest,
        strings: [
          { id: "same", address: "0x000300", text: "A" },
          { id: "same", address: "0x000304", text: "B" },
        ],
        overlays: [],
      }),
    ).toThrow(/duplicate string id/);
    expect(() =>
      validateTextsManifest({
        ...baseManifest,
        overlays: [{ sceneId: "title", textId: "missing", x: 0, y: 0, uppercase: false }],
      }),
    ).toThrow(/unknown text/);

    const fontAsset = {
      schemaVersion: 1,
      id: "font",
      width: 8,
      height: 8,
      firstChar: 32,
      glyphCount: 1,
      advance: 8,
      lineHeight: 8,
      palette: palette16(),
      tilesBase64: Buffer.alloc(32).toString("base64"),
    };
    expect(parseRemakeFontAssetJson(JSON.stringify(fontAsset)).glyphCount).toBe(1);
    expect(() =>
      parseRemakeFontAssetJson(JSON.stringify({ ...fontAsset, tilesBase64: Buffer.alloc(16).toString("base64") })),
    ).toThrow(/tilesBase64 must contain 32 byte/);
  });

  it("extractTexts извлекает 1bpp-глифы, строки ROM и разрешает overlays", () => {
    const ws = makeTmpWorkspace();
    try {
      const rom = buildTextFixtureRom();
      const outputDir = path.join(ws.root, "texts-a");
      const result = extractTexts(rom, {
        game: "dune",
        config: textFixtureConfig(),
        outputDir,
      });
      expect(result.manifest.format).toBe("texts");
      expect(result.manifest.font).toMatchObject({
        id: "font",
        asset: "texts/font.json",
        width: 8,
        height: 8,
        firstChar: 32,
        glyphCount: 34,
      });
      expect(result.manifest.strings).toEqual([
        { id: "text_0x000300", address: "0x000300", text: "AAAA A" },
        { id: "text_0x000310", address: "0x000310", text: "HELLO WORLD" },
        { id: "text_0x000330", address: "0x000330", text: "SECOND LINE" },
      ]);
      expect(result.manifest.overlays).toEqual([
        {
          sceneId: "title",
          textId: "text_0x000300",
          x: 4,
          y: 4,
          uppercase: false,
          clear: { x: 0, y: 0, width: 80, height: 16, color: "#000000" },
        },
      ]);
      expect(fs.existsSync(path.join(outputDir, "font.json"))).toBe(true);
      expect(parseTextsManifestJson(fs.readFileSync(path.join(outputDir, "texts.json"), "utf-8")).strings).toHaveLength(3);
      expect(parseRemakeFontAssetJson(fs.readFileSync(path.join(outputDir, "font.json"), "utf-8")).tilesBase64).toBe(
        result.fontAsset.tilesBase64,
      );

      // Детерминированность: повторный запуск даёт те же байты.
      const outputB = path.join(ws.root, "texts-b");
      const second = extractTexts(rom, { game: "dune", config: textFixtureConfig(), outputDir: outputB });
      expect(fs.readFileSync(path.join(outputB, "texts.json"), "utf-8")).toBe(
        fs.readFileSync(path.join(outputDir, "texts.json"), "utf-8"),
      );
      expect(second.fontAsset.tilesBase64).toBe(result.fontAsset.tilesBase64);

      // 1bpp глиф 'A' стал 4bpp-тайлом с цветом 1 в палитре.
      const raster = rasterizeRemakeText(result.fontAsset, "AAAA A", { background: "#000000", padding: 0 });
      expect(raster.width).toBe(6 * 8);
      expect(raster.height).toBe(8);
      const redPixels = Array.from({ length: raster.width * raster.height }, (_, index) => index * 4).filter(
        (offset) => raster.data[offset] === 0xff && raster.data[offset + 1] === 0 && raster.data[offset + 2] === 0,
      );
      expect(redPixels.length).toBeGreaterThan(10);

      // uppercase и перенос по ширине (advance=8, wrapWidth=16 -> 2 символа в строке).
      const lower = rasterizeRemakeText(result.fontAsset, "aa", { background: "#000000", padding: 0, uppercase: true });
      const upper = rasterizeRemakeText(result.fontAsset, "AA", { background: "#000000", padding: 0 });
      expect([...lower.data]).toEqual([...upper.data]);
      const wrapped = rasterizeRemakeText(result.fontAsset, "AAA AAA", {
        background: "#000000",
        padding: 0,
        wrapWidth: 24,
      });
      expect(wrapped.width).toBe(3 * 8);
      expect(wrapped.height).toBe(2 * 8);

      // maxStrings: принудительные строки overlay/include сохраняются, остальные усекаются с warning.
      const truncated = extractTexts(rom, {
        game: "dune",
        config: {
          ...textFixtureConfig(),
          strings: { minLength: 4, maxLength: 64, maxStrings: 1, includeAddresses: ["0x000330"] },
        },
        outputDir: path.join(ws.root, "texts-c"),
      });
      expect(truncated.manifest.strings.map((entry) => entry.id)).toEqual([
        "text_0x000300",
        "text_0x000330",
      ]);
      expect(truncated.manifest.warnings.join(" ")).toMatch(/string limit 1 reached/);
    } finally {
      ws.cleanup();
    }
  });

  it("extractTexts поддерживает source='vdp', принудительные адреса и отклоняет плохие адреса", () => {
    const ws = makeTmpWorkspace();
    try {
      const vdpResult = extractTexts(new Uint8Array(buildScreenRom()), {
        game: "dune",
        config: {
          font: {
            source: "vdp",
            frame: 1,
            tileBase: "0x0480",
            firstChar: 32,
            glyphCount: 2,
            width: 8,
            height: 8,
            paletteLine: 0,
          },
          strings: { minLength: 4, maxLength: 64, maxStrings: 4 },
        },
        outputDir: path.join(ws.root, "vdp"),
      });
      expect(vdpResult.fontAsset.palette).toHaveLength(16);
      expect(vdpResult.fontAsset.tilesBase64).toBe(Buffer.alloc(64).toString("base64"));

      const rom = buildTextFixtureRom();
      const forced = extractTexts(rom, {
        game: "dune",
        config: {
          ...textFixtureConfig(),
          strings: { minLength: 64, maxLength: 64, maxStrings: 8 },
          overlays: [
            {
              sceneId: "title",
              textAddress: "0x000310",
              x: 0,
              y: 0,
              uppercase: true,
            },
          ],
        },
        outputDir: path.join(ws.root, "forced"),
      });
      expect(forced.manifest.strings.map((entry) => entry.id)).toEqual(["text_0x000310"]);
      expect(forced.manifest.overlays[0]).toMatchObject({ uppercase: true, textId: "text_0x000310" });

      expect(() =>
        extractTexts(rom, {
          game: "dune",
          config: {
            ...textFixtureConfig(),
            strings: { includeAddresses: ["0x000201"] },
          },
          outputDir: path.join(ws.root, "bad"),
        }),
      ).toThrow(/non-printable byte/);
      expect(() =>
        extractTexts(rom, {
          game: "dune",
          config: {
            ...textFixtureConfig(),
            font: { ...(textFixtureConfig().font as Record<string, unknown>), address: "0x0FF0" },
          },
          outputDir: path.join(ws.root, "bad2"),
        }),
      ).toThrow(/exceeds ROM size/);
    } finally {
      ws.cleanup();
    }
  });

  it("текст из Studio (слой data) попадает в сборку пака и рендерится шрифтом игры", async () => {
    const ws = makeTmpWorkspace();
    try {
      const extractedDir = path.join(ws.root, "extracted");
      const game = "dune";
      const rom = buildTextFixtureRom();
      const textsDir = path.join(extractedDir, game, "texts");
      const extracted = extractTexts(rom, {
        game,
        config: textFixtureConfig(),
        outputDir: textsDir,
      });
      writeFile(ws.root, `extracted/${game}/manifest.json`, JSON.stringify({
        schemaVersion: 1,
        game,
        ok: true,
        header: { name: "TEXT TEST" },
        graphics: {
          status: "ok",
          titleScreenPath: `extracted/${game}/graphics/title_screen.png`,
          palettePath: `extracted/${game}/graphics/palette.json`,
        },
        sound: { status: "ok", tracks: [] },
        logic: { status: "ok", functions: [] },
        assets: [],
        warnings: [],
      }));
      writeFile(ws.root, `extracted/${game}/graphics/title_screen.png`, solidPng());
      writeFile(
        ws.root,
        `extracted/${game}/graphics/palette.json`,
        JSON.stringify({
          palettes: [{ colors: palette16().map((hex) => ({ hex })) }],
        }),
      );

      const first = await exportRemakePack({ workspaceRoot: ws.root, game });
      expect(first.pack.fonts).toHaveLength(1);
      expect(first.pack.fonts![0]).toMatchObject({ id: "font", asset: "assets/texts/font.json" });
      expect(first.pack.texts).toEqual(extracted.manifest.strings);
      expect(first.pack.scenes.find((scene) => scene.id === "title")?.texts).toEqual([
        {
          textId: "text_0x000300",
          x: 4,
          y: 4,
          uppercase: false,
          clear: { x: 0, y: 0, width: 80, height: 16, color: "#000000" },
        },
      ]);
      expect(first.basePack.assets.some((asset) => asset.kind === "font")).toBe(true);
      expect(parseRemakePack(first.pack).texts).toHaveLength(3);

      // Studio: правка строки создаёт change слоя data (text:<id>), Base Pack не меняется.
      const workspace = await loadStudioWorkspace(extractedDir, game);
      expect(workspace.snapshot.tree.data.texts.map((entry) => entry.id)).toContain("text_0x000300");
      expect(workspace.snapshot.tree.data.fonts[0]?.id).toBe("font");

      const edit = applyStudioEdit({
        base: workspace.base,
        project: workspace.project,
        edit: { type: "text-value", textId: "text_0x000300", text: "AAAA AAA" },
        pack: workspace.previewPack,
        assets: workspace.previewAssets,
      });
      expect(edit.layerId).toBe("layer:studio-text");
      expect(edit.layerKind).toBe("data");
      await saveStudioProject(extractedDir, game, edit.project);

      const after = await loadStudioWorkspace(extractedDir, game);
      const previewEntry = after.previewPack.texts!.find((entry) => entry.id === "text_0x000300");
      expect(previewEntry?.text).toBe("AAAA AAA");
      expect(after.base.remake.texts!.find((entry) => entry.id === "text_0x000300")?.text).toBe("AAAA A");
      expect(after.snapshot.tree.data.texts.find((entry) => entry.id === "text_0x000300")?.text).toBe(
        "AAAA AAA",
      );

      // PNG-превью строки шрифтом игры и серверный HTML редактора текстов.
      const previewPng = await renderStudioTextPreviewPng(after, "text_0x000300");
      const decoded = decodePng(previewPng);
      expect(decoded.width).toBe(8 * 8 + 8);
      expect(decoded.height).toBe(8 + 8);
      let red = 0;
      for (let offset = 0; offset < decoded.data.length; offset += 4) {
        if (decoded.data[offset] === 0xff && decoded.data[offset + 1] === 0 && decoded.data[offset + 2] === 0) {
          red++;
        }
      }
      expect(red).toBeGreaterThan(20);
      expect(encodePngRgba(decoded.width, decoded.height, decoded.data).subarray(0, 8).toString("hex")).toBe(
        "89504e470d0a1a0a",
      );
      const html = renderStudioPage({ snapshot: after.snapshot });
      expect(html).toContain('data-editor="text"');
      expect(html).toContain('data-edit-type="text-value"');
      expect(html).toContain('data-text-id="text_0x000300"');
      expect(html).toContain("text_0x000300");

      // Повторная сборка без правок кода: изменённая строка в итоговом паке, Base Pack прежний.
      const rebuilt = await exportRemakePack({ workspaceRoot: ws.root, game });
      expect(rebuilt.pack.texts!.find((entry) => entry.id === "text_0x000300")?.text).toBe("AAAA AAA");
      expect(rebuilt.basePack.remake.texts!.find((entry) => entry.id === "text_0x000300")?.text).toBe("AAAA A");
      expect(rebuilt.project.layers.some((layer) => layer.kind === "data")).toBe(true);
      expect(rebuilt.assembly.appliedChanges).toBeGreaterThan(0);

      // Runtime-рендер сцены с оверлеем: текст рисуется пикселями шрифта, правка меняет кадр.
      const fontAsset = parseRemakeFontAssetJson(
        fs.readFileSync(path.join(extractedDir, game, "texts", "font.json"), "utf-8"),
      );
      const draw = (text: string): string[] => {
        const calls: string[] = [];
        const ctx = {
          fillStyle: "",
          fillRect: (x: number, y: number, w: number, h: number) => {
            calls.push(`${ctx.fillStyle}:${x},${y},${w},${h}`);
          },
        };
        drawSceneTexts(
          ctx,
          { ...rebuilt.pack, texts: [{ id: "text_0x000300", text }] },
          rebuilt.pack.scenes.find((scene) => scene.id === "title")!,
          new Map([["font", fontAsset]]),
        );
        return calls;
      };
      expect(draw("AAAA A").length).toBeGreaterThan(10);
      expect(draw("AAAA AAA").length).toBeGreaterThan(draw("AAAA A").length);
    } finally {
      ws.cleanup();
    }
  });
});
