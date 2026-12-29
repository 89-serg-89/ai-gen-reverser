// Синтетический workspace для браузерных E2E/MCP-проверок (этапы 15.0a/15.0b).
// Без реальных ROM и ассетов Dune: всё строится из tests/helpers/remake-fixture.ts.

import * as fs from "fs";
import * as path from "path";
import type { BasePack } from "@ai-gen-reverser/contracts/base-pack.js";
import { compileLinkedCore } from "@ai-gen-reverser/extractor/core/m68k-linked-core.js";
import { buildExactCoreArtifact } from "@ai-gen-reverser/extractor/core/exact-core.js";
import { exportRemakePack } from "@ai-gen-reverser/builder/remake-export.js";
import { buildSyntheticRemakeFixture } from "./remake-fixture.js";
import { makeTmpWorkspace } from "./fixture-rom.js";

export interface SyntheticWorkspace {
  ws: ReturnType<typeof makeTmpWorkspace>;
  base: BasePack;
  rom: Buffer;
  wasm: Uint8Array;
}

/** Синтетический ROM: настраивает VDP, красный backdrop и крутится в бесконечном BRA. */
export function buildScreenRom(): Buffer {
  const rom = Buffer.alloc(0x1000);
  const writeLong = (offset: number, value: number): void => {
    rom.writeUInt32BE(value >>> 0, offset);
  };
  const writeWords = (offset: number, words: number[]): void => {
    for (let i = 0; i < words.length; i++) rom.writeUInt16BE(words[i]! & 0xffff, offset + i * 2);
  };
  writeLong(0, 0x00fffffc);
  writeLong(4, 0x00000200);
  writeWords(0x200, [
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

export function writeExtracted(wsRoot: string, relPath: string, content: string | Buffer): void {
  const full = path.join(wsRoot, "extracted", ...relPath.split("/"));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

/**
 * Собирает synthetic extracted/<game>/: графика, палитра, спрайты, уровень, gameplay,
 * манифест, games-configs и (опционально) core/exact-core, затем exportRemakePack.
 */
export async function setupSyntheticWorkspace(
  game: string,
  options: { withNative: boolean },
): Promise<SyntheticWorkspace> {
  const ws = makeTmpWorkspace();
  const fixture = buildSyntheticRemakeFixture();

  // Синтетическая фикстура в формате extracted/<game>/: exportRemakePack собирает из неё
  // Base Pack v2 с заглавным экраном, спрайтами, уровнем, gameplay и (опционально) native-сценой.
  writeExtracted(
    ws.root,
    `${game}/graphics/title_screen.png`,
    Buffer.from(fixture.assets.get("assets/graphics/title.png")!),
  );
  writeExtracted(
    ws.root,
    `${game}/graphics/palette.json`,
    JSON.stringify({
      palettes: fixture.pack.palettes[0]!.lines.map((line) => ({
        colors: line.map((hex) => ({ hex })),
      })),
    }),
  );
  writeExtracted(
    ws.root,
    `${game}/graphics/sprites/units.png`,
    Buffer.from(fixture.assets.get("assets/sprites/units.png")!),
  );
  for (const spriteId of ["missile", "explosion"]) {
    const atlas = JSON.parse(
      Buffer.from(fixture.assets.get(`assets/sprites/${spriteId}.json`)!).toString("utf-8"),
    ) as Record<string, unknown>;
    atlas.image = "units.png";
    writeExtracted(ws.root, `${game}/graphics/sprites/${spriteId}.json`, JSON.stringify(atlas));
  }
  writeExtracted(
    ws.root,
    `${game}/levels/arena.json`,
    Buffer.from(fixture.assets.get("assets/levels/arena.json")!),
  );
  writeExtracted(
    ws.root,
    `${game}/gameplay/gameplay.json`,
    Buffer.from(fixture.assets.get("assets/gameplay/gameplay.json")!),
  );
  // Этап 16.2: синтетические текст и шрифт игры (глифы A-Z как белые 8x8 блоки).
  const fontPalette = ["#000000", "#ffffff", ...Array.from({ length: 14 }, () => "#ffffff")];
  const glyphBytes = Buffer.alloc(26 * 32, 0xff);
  writeExtracted(
    ws.root,
    `${game}/texts/font.json`,
    JSON.stringify({
      schemaVersion: 1,
      id: "font",
      width: 8,
      height: 8,
      firstChar: 65,
      glyphCount: 26,
      advance: 8,
      lineHeight: 8,
      palette: fontPalette,
      tilesBase64: glyphBytes.toString("base64"),
    }),
  );
  writeExtracted(
    ws.root,
    `${game}/texts/texts.json`,
    JSON.stringify({
      schemaVersion: 1,
      format: "texts",
      game,
      font: {
        id: "font",
        asset: "texts/font.json",
        width: 8,
        height: 8,
        firstChar: 65,
        glyphCount: 26,
        advance: 8,
        lineHeight: 8,
      },
      strings: [{ id: "text_0x0e0000", address: "0x0E0000", text: "DUNE" }],
      overlays: [
        {
          sceneId: "title",
          textId: "text_0x0e0000",
          x: 16,
          y: 100,
          uppercase: false,
          clear: { x: 14, y: 98, width: 140, height: 12, color: "#000000" },
        },
      ],
      warnings: [],
    }),
  );
  writeExtracted(
    ws.root,
    `${game}/manifest.json`,
    JSON.stringify({
      schemaVersion: 1,
      game,
      ok: true,
      header: { name: "DUNE SYNTHETIC" },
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
  fs.mkdirSync(path.join(ws.root, "games-configs"), { recursive: true });
  fs.writeFileSync(
    path.join(ws.root, "games-configs", `${game}.json`),
    JSON.stringify({
      id: game,
      name: "Dune Synthetic Remake",
      remake: {
        title: "Dune Synthetic Remake",
        sceneSprites: [
          {
            sceneId: "title",
            sprite: "missile",
            animation: "idle",
            x: 80,
            y: 60,
            layer: "front",
            zIndex: 1,
            playing: true,
          },
        ],
      },
      levels: {
        arena: { sceneId: "mission", title: "Synthetic Arena" },
      },
    }),
  );

  let rom: Buffer = Buffer.alloc(0);
  let wasm = new Uint8Array(0);
  if (options.withNative) {
    rom = buildScreenRom();
    const compiled = compileLinkedCore(new Uint8Array(rom), { discoverRamCode: false });
    const exact = buildExactCoreArtifact(compiled, { rom: new Uint8Array(rom) });
    const coreDir = path.join(ws.root, "extracted", game, "core");
    fs.mkdirSync(coreDir, { recursive: true });
    for (const file of compiled.files) {
      const bytes =
        typeof file.content === "string" ? Buffer.from(file.content, "utf-8") : Buffer.from(file.content);
      const target = path.join(coreDir, ...file.path.split("/"));
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, bytes);
    }
    fs.writeFileSync(path.join(coreDir, "linked-core.json"), compiled.manifestJson, "utf-8");
    fs.writeFileSync(path.join(coreDir, "exact-core.json"), exact.manifestJson, "utf-8");
    if (exact.romImage) {
      fs.writeFileSync(path.join(coreDir, exact.romImage.file), Buffer.from(exact.romImage.content));
    }
    wasm = new Uint8Array(compiled.wasm);
  }

  const exported = await exportRemakePack({ workspaceRoot: ws.root, game });
  writeExtracted(ws.root, `${game}/remake/project.json`, `${JSON.stringify(exported.project, null, 2)}\n`);
  const base = exported.basePack;
  return { ws, base, rom, wasm };
}
