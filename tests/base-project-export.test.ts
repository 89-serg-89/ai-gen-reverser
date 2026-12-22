// Этап 8.5: remake-export/build-remake переведены на сборку «Base + Project»:
// извлечённый Dune-пак становится Base Pack v2 (remake/base/base.json), правки живут в project.json.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { PNG } from "pngjs";
import { makeTmpWorkspace } from "./helpers/fixture-rom.js";
import { buildRemakeWeb } from "@ai-gen-reverser/builder/remake-build.js";
import { exportRemakePack } from "@ai-gen-reverser/builder/remake-export.js";
import { parseBasePackJson } from "@ai-gen-reverser/contracts/base-pack.js";
import { parseProjectJson } from "@ai-gen-reverser/contracts/project.js";
import { parseRemakePackJson } from "@ai-gen-reverser/contracts/remake-pack.js";
import { openStudioProject } from "@ai-gen-reverser/studio/project-session.js";

let ws: ReturnType<typeof makeTmpWorkspace>;

function makeTitlePng(width = 320, height = 224): Buffer {
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const offset = (y * width + x) * 4;
      png.data[offset] = (x * 3) & 0xff;
      png.data[offset + 1] = (y * 5) & 0xff;
      png.data[offset + 2] = ((x + y) * 2) & 0xff;
      png.data[offset + 3] = 255;
    }
  }
  return PNG.sync.write(png);
}

function writeExtractedGame(game = "testgame", warning?: string): string {
  const gameRoot = path.join(ws.root, "extracted", game);
  fs.mkdirSync(path.join(gameRoot, "graphics"), { recursive: true });
  fs.writeFileSync(
    path.join(gameRoot, "graphics", "palette.json"),
    JSON.stringify({
      palettes: [{ colors: [{ hex: "#000000" }, { hex: "#ffffff" }, { hex: "#ff8c42" }] }],
    }),
  );
  fs.writeFileSync(path.join(gameRoot, "graphics", "title_screen.png"), makeTitlePng());
  fs.writeFileSync(
    path.join(gameRoot, "manifest.json"),
    JSON.stringify({
      schemaVersion: 1,
      game,
      ok: true,
      header: { name: "BASE PROJECT TEST" },
      graphics: {
        status: "ok",
        titleScreenPath: `extracted/${game}/graphics/title_screen.png`,
        palettePath: `extracted/${game}/graphics/palette.json`,
      },
      sound: { status: "ok", tracks: [] },
      logic: { status: "ok", functions: [] },
      assets: [],
      warnings: warning ? [warning] : [],
    }),
  );
  return gameRoot;
}

beforeEach(() => {
  ws = makeTmpWorkspace();
});

afterEach(() => {
  ws.cleanup();
});

describe("Этап 8.5: remake-export/build-remake через Base Pack + Project", () => {
  it("экспортирует Base Pack, дефолтный Project и собирает итоговый pack из слоёв Project", async () => {
    const gameRoot = writeExtractedGame();
    const exported = await exportRemakePack({ workspaceRoot: ws.root, game: "testgame" });

    const basePath = path.join(gameRoot, "remake", "base", "base.json");
    const baseDir = path.join(gameRoot, "remake", "base");
    const projectPath = path.join(gameRoot, "remake", "project.json");
    const packPath = path.join(gameRoot, "remake", "pack.json");
    expect(fs.existsSync(basePath)).toBe(true);
    expect(fs.existsSync(projectPath)).toBe(true);
    expect(fs.existsSync(packPath)).toBe(true);
    expect(fs.existsSync(path.join(baseDir, "assets", "graphics", "title_screen.png"))).toBe(true);
    expect(fs.existsSync(path.join(gameRoot, "remake", "assets", "graphics", "title_screen.png"))).toBe(true);
    expect(exported.basePath).toBe("extracted/testgame/remake/base/base.json");
    expect(exported.projectPath).toBe("extracted/testgame/remake/project.json");
    expect(exported.packPath).toBe("extracted/testgame/remake/pack.json");
    expect(exported.assembly.appliedChanges).toBe(0);

    const base = parseBasePackJson(fs.readFileSync(basePath, "utf-8"));
    expect(base.game).toBe("testgame");
    expect(base.schemaVersion).toBe(2);
    const project = parseProjectJson(fs.readFileSync(projectPath, "utf-8"));
    expect(project.base.contentHash).toBe(base.contentHash);
    expect(project.layers).toHaveLength(0);
    // Текущий pack — первый Base Pack.
    expect(base.remake.scenes[0].title).toBe("BASE PROJECT TEST");

    // Редактируем проект как в Studio: data-слой меняет заголовок сцены.
    const session = openStudioProject(base, project);
    const edited = session.addLayer({
      id: "layer:title",
      kind: "data",
      name: "Change title",
      changes: [
        {
          id: "change:title",
          targetId: "scene:title",
          op: "set",
          path: "title",
          value: "Edited Title",
        },
      ],
    });
    fs.writeFileSync(projectPath, `${JSON.stringify(edited, null, 2)}\n`, "utf-8");

    const built = await buildRemakeWeb({ workspaceRoot: ws.root, game: "testgame" });
    const pack = parseRemakePackJson(fs.readFileSync(packPath, "utf-8"));
    expect(pack.scenes[0].title).toBe("Edited Title");
    // База при этом неизменна: в base.json старый заголовок.
    const baseAfter = parseBasePackJson(fs.readFileSync(basePath, "utf-8"));
    expect(baseAfter.contentHash).toBe(base.contentHash);
    expect(baseAfter.remake.scenes[0].title).toBe("BASE PROJECT TEST");
    expect(built.manifest.base.contentHash).toBe(base.contentHash);
    expect(built.manifest.base.file).toBe("base/base.json");
    expect(built.manifest.project.layers).toBe(1);
    expect(built.manifest.project.appliedChanges).toBe(1);
    expect(built.manifest.project.contentHash).toBe(edited.contentHash);
    expect(built.manifest.project.source).toBe("extracted/testgame/remake/project.json");
    expect(built.manifest.project.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(built.manifest.project.contentHash).not.toBe(project.contentHash);
  }, 90000);

  it("принимает явный projectPath и не перезаписывает дефолтный project.json", async () => {
    const gameRoot = writeExtractedGame();
    const exported = await exportRemakePack({ workspaceRoot: ws.root, game: "testgame" });
    const base = parseBasePackJson(fs.readFileSync(exported.absoluteBasePath, "utf-8"));
    const session = openStudioProject(base, exported.project);
    const customProject = session.addLayer({
      id: "layer:custom",
      kind: "data",
      name: "Custom title",
      changes: [
        {
          id: "change:custom-title",
          targetId: "scene:title",
          op: "set",
          path: "title",
          value: "Custom Title",
        },
      ],
    });
    const customPath = path.join(ws.root, "custom-project.json");
    fs.writeFileSync(customPath, `${JSON.stringify(customProject, null, 2)}\n`, "utf-8");
    const defaultBefore = fs.readFileSync(exported.absoluteProjectPath!, "utf-8");

    const result = await exportRemakePack({
      workspaceRoot: ws.root,
      game: "testgame",
      projectPath: "custom-project.json",
    });
    expect(result.pack.scenes[0].title).toBe("Custom Title");
    expect(result.projectPath).toBe("custom-project.json");
    expect(result.assembly.appliedChanges).toBe(1);
    expect(fs.readFileSync(path.join(gameRoot, "remake", "project.json"), "utf-8")).toBe(defaultBefore);
    expect(parseRemakePackJson(fs.readFileSync(path.join(gameRoot, "remake", "pack.json"), "utf-8")).scenes[0].title).toBe(
      "Custom Title",
    );

    // buildRemakeWeb также принимает явный projectPath и встраивает собранный из проекта пак.
    const builtFromPath = await buildRemakeWeb({
      workspaceRoot: ws.root,
      game: "testgame",
      projectPath: "custom-project.json",
    });
    expect(builtFromPath.manifest.project.source).toBe("custom-project.json");
    expect(builtFromPath.manifest.project.appliedChanges).toBe(1);
    expect(builtFromPath.manifest.project.contentHash).toBe(customProject.contentHash);
    expect(
      parseRemakePackJson(fs.readFileSync(path.join(gameRoot, "remake", "pack.json"), "utf-8")).scenes[0].title,
    ).toBe("Custom Title");
    expect(fs.readFileSync(path.join(gameRoot, "remake", "project.json"), "utf-8")).toBe(defaultBefore);

    // И inline-объект project тоже поддерживается buildRemakeWeb.
    const builtFromObject = await buildRemakeWeb({
      workspaceRoot: ws.root,
      game: "testgame",
      project: customProject,
    });
    expect(builtFromObject.manifest.project.appliedChanges).toBe(1);
    expect(builtFromObject.manifest.project.contentHash).toBe(customProject.contentHash);

    // Явный несовместимый проект (другая версия базы) отклоняется.
    const incompatible = { ...customProject, base: { ...customProject.base, contentHash: "0".repeat(64) } };
    await expect(
      exportRemakePack({ workspaceRoot: ws.root, game: "testgame", project: incompatible }),
    ).rejects.toThrow(/incompatible|contentHash/i);
  }, 120000);

  it("при переизвлечении базы автоматически перебазирует сохранённый дефолтный проект", async () => {
    writeExtractedGame();
    const first = await exportRemakePack({ workspaceRoot: ws.root, game: "testgame" });
    const session = openStudioProject(first.basePack, first.project);
    const edited = session.addLayer({
      id: "layer:keep",
      kind: "data",
      name: "Keep me",
      changes: [
        {
          id: "change:keep",
          targetId: "scene:title",
          op: "set",
          path: "title",
          value: "Kept Title",
        },
      ],
    });
    fs.writeFileSync(first.absoluteProjectPath!, `${JSON.stringify(edited, null, 2)}\n`, "utf-8");

    // Переизвлечение изменило базу (например, добавилось предупреждение).
    writeExtractedGame("testgame", "re-extracted base");
    const second = await exportRemakePack({ workspaceRoot: ws.root, game: "testgame" });
    expect(second.basePack.contentHash).not.toBe(first.basePack.contentHash);
    expect(second.project.layers).toHaveLength(1);
    expect(second.project.base.contentHash).toBe(second.basePack.contentHash);
    expect(second.project.warnings.some((warning) => warning.includes("Rebased"))).toBe(true);
    expect(second.warnings.some((warning) => warning.includes("rebased"))).toBe(true);
    expect(second.pack.scenes[0].title).toBe("Kept Title");
  }, 90000);
});
