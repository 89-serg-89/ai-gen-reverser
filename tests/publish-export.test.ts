// Этап 13.7: публикация Studio одной кнопкой (Base + Project → web-сборка)
// и экспорт проекта (JSON-слои) отдельно от базы.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { spawnSync } from "child_process";
import {
  buildBasePackFromRemakePack,
  parseBasePackJson,
  type BasePack,
} from "@ai-gen-reverser/contracts/base-pack.js";
import {
  buildProjectExport,
  parseProjectExportJson,
  stringifyProjectExport,
  validateProjectExport,
  PROJECT_EXPORT_FORMAT,
  PROJECT_EXPORT_SCHEMA_VERSION,
} from "@ai-gen-reverser/contracts/project-export.js";
import {
  parseProjectJson,
  type Project,
} from "@ai-gen-reverser/contracts/project.js";
import { parseRemakePackJson } from "@ai-gen-reverser/contracts/remake-pack.js";
import { exportProject } from "@ai-gen-reverser/builder/project-export.js";
import { exportRemakePack } from "@ai-gen-reverser/builder/remake-export.js";
import { buildRemakeWeb } from "@ai-gen-reverser/builder/remake-build.js";
import { startWebServer, type WebServerHandle } from "@ai-gen-reverser/studio/server.js";
import { createStudioProject } from "@ai-gen-reverser/studio/project-session.js";
import type { StudioPublishService } from "@ai-gen-reverser/studio/studio-publish.js";
import { buildSyntheticRemakeFixture } from "./helpers/remake-fixture.js";
import { makeTmpWorkspace } from "./helpers/fixture-rom.js";

const repoRoot = process.cwd();
const distEntry = path.join(repoRoot, "dist", "index.js");

let ws: ReturnType<typeof makeTmpWorkspace>;
let fixture: ReturnType<typeof buildSyntheticRemakeFixture>;
let base: BasePack;

function writeExtracted(relPath: string, content: string | Buffer): void {
  const full = path.join(ws.root, "extracted", ...relPath.split("/"));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

function writeExtractedGame(game: string): void {
  const titlePng = Buffer.from(fixture.assets.get("assets/graphics/title.png")!);
  writeExtracted(`${game}/graphics/title_screen.png`, titlePng);
  writeExtracted(
    `${game}/graphics/palette.json`,
    JSON.stringify({ palettes: [{ colors: [{ hex: "#000000" }, { hex: "#ffffff" }, { hex: "#ff8c42" }] }] }),
  );
  writeExtracted(
    `${game}/manifest.json`,
    JSON.stringify({
      schemaVersion: 1,
      game,
      ok: true,
      header: { name: `${game.toUpperCase()} TEST` },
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
}

async function setupGame(game: string): Promise<BasePack> {
  writeExtractedGame(game);
  const exported = await exportRemakePack({ workspaceRoot: ws.root, game });
  writeExtracted(`${game}/remake/project.json`, `${JSON.stringify(exported.project, null, 2)}\n`);
  return exported.basePack;
}

function makeProject(basePack: BasePack): Project {
  const session = createStudioProject(basePack, {
    id: "project-dune",
    name: "Dune Project",
    provenance: { source: "manual", tool: "test" },
  });
  return session.addLayer({
    id: "layer:title",
    kind: "data",
    name: "Change title",
    changes: [
      {
        id: "change:title",
        targetId: "scene:title",
        op: "set",
        path: "title",
        value: "Published Title",
      },
      {
        id: "change:palette",
        targetId: "palette:title",
        op: "set",
        path: "lines.0.0",
        value: "#010203",
      },
    ],
  });
}

function makePublishService(): StudioPublishService {
  return {
    async build(request) {
      const result = await buildRemakeWeb({ game: request.game, workspaceRoot: request.workspaceRoot });
      const rel = (abs: string) => path.relative(request.workspaceRoot, abs).split(path.sep).join("/");
      return {
        game: result.game,
        packPath: result.packPath,
        basePath: result.basePath,
        ...(result.projectPath !== undefined ? { projectPath: result.projectPath } : {}),
        outputDir: result.outputDir,
        indexPath: rel(result.absoluteIndexPath),
        runtimePath: rel(result.absoluteRuntimePath),
        manifestPath: rel(result.absoluteManifestPath),
        manifest: result.manifest as unknown as Record<string, unknown>,
        warnings: result.warnings,
      };
    },
    async exportProject(request) {
      const result = await exportProject({ game: request.game, workspaceRoot: request.workspaceRoot });
      const gameDir = path.join(request.workspaceRoot, "extracted", request.game);
      const rel = path.relative(gameDir, result.absoluteExportPath).split(path.sep).join("/");
      return {
        game: result.game,
        exportPath: result.exportPath,
        ...(!rel.startsWith("..") ? { relativePath: rel } : {}),
        bytes: result.bytes,
        sha256: result.sha256,
        layers: result.layers,
        changes: result.changes,
        projectContentHash: result.project.contentHash,
        warnings: result.warnings,
      };
    },
  };
}

async function postJson(
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, body: JSON.parse(text) as Record<string, unknown> };
}

let handle: WebServerHandle;

beforeAll(async () => {
  ws = makeTmpWorkspace();
  fixture = buildSyntheticRemakeFixture();
  base = await setupGame("dune");
  writeExtracted("dune/remake/project.json", `${JSON.stringify(makeProject(base), null, 2)}\n`);

  // Устаревший проект на другой базе: публикация — 409, экспорт проекта — можно.
  const staleBasePack = await setupGame("stale");
  const otherBase = buildBasePackFromRemakePack(staleBasePack.remake, { warnings: ["base v2"] });
  writeExtracted(
    "stale/remake/project.json",
    `${JSON.stringify(makeProject(otherBase), null, 2)}\n`,
  );

  // Повреждённый project.json.
  await setupGame("corrupt");
  writeExtracted("corrupt/remake/project.json", "{ not json");

  // Конфликт слоёв без разрешения.
  const conflictBase = await setupGame("conflict");
  const conflictBaseSession = createStudioProject(conflictBase, {
    id: "project-conflict",
    name: "Conflict",
    provenance: { source: "manual", tool: "test" },
  });
  conflictBaseSession.addLayer({
    id: "layer:one",
    kind: "data",
    name: "One",
    changes: [
      { id: "change:one", targetId: "scene:title", op: "set", path: "title", value: "One" },
    ],
  });
  writeExtracted(
    "conflict/remake/project.json",
    `${JSON.stringify(
      conflictBaseSession.addLayer({
        id: "layer:two",
        kind: "data",
        name: "Two",
        changes: [
          { id: "change:two", targetId: "scene:title", op: "set", path: "title", value: "Two" },
        ],
      }),
      null,
      2,
    )}\n`,
  );

  handle = await startWebServer({
    workspaceRoot: ws.root,
    extractedRoot: path.join(ws.root, "extracted"),
    host: "127.0.0.1",
    port: 0,
    publishService: makePublishService(),
  });
});

afterAll(async () => {
  if (handle) await handle.close();
  ws?.cleanup();
});

describe("этап 13.7: контракт project-export", () => {
  it("строит, валидирует и детерминированно сериализует JSON-слои отдельно от базы", () => {
    const project = makeProject(base);
    const exported = buildProjectExport(project);
    expect(exported.format).toBe(PROJECT_EXPORT_FORMAT);
    expect(exported.schemaVersion).toBe(PROJECT_EXPORT_SCHEMA_VERSION);
    expect(exported.game).toBe("dune");
    expect(exported.base.contentHash).toBe(base.contentHash);
    expect(exported.includes).toEqual({ baseAssets: false, romImage: false });
    expect(exported.project.contentHash).toBe(project.contentHash);
    expect(exported.project.layers).toHaveLength(1);

    const json = stringifyProjectExport(exported);
    expect(json.endsWith("\n")).toBe(true);
    expect(stringifyProjectExport(exported)).toBe(json);
    expect(parseProjectExportJson(json)).toEqual(exported);

    const badSection = validateProjectExport({ ...exported, includes: { baseAssets: true, romImage: false } });
    expect(badSection.success).toBe(false);
    const badGame = validateProjectExport({ ...exported, game: "other" });
    expect(badGame.success).toBe(false);
    const badBase = validateProjectExport({
      ...exported,
      base: { ...exported.base, contentHash: "0".repeat(64) },
    });
    expect(badBase.success).toBe(false);
    const extraField = validateProjectExport({ ...exported, unexpected: true });
    expect(extraField.success).toBe(false);
    const badTitle = validateProjectExport({
      ...exported,
      base: { ...exported.base, title: "Other title" },
    });
    expect(badTitle.success).toBe(false);
  });
});

describe("этап 13.7: exportProject (Builder и CLI)", () => {
  it("экспортирует project-export.json без байтов базовых ассетов и без копирования базы", async () => {
    const exportBase = await setupGame("exportgame");
    const project = makeProject(exportBase);
    writeExtracted("exportgame/remake/project.json", `${JSON.stringify(project, null, 2)}\n`);
    fs.rmSync(path.join(ws.root, "extracted", "exportgame", "remake", "pack.json"), { force: true });
    fs.rmSync(path.join(ws.root, "extracted", "exportgame", "remake", "assets"), {
      recursive: true,
      force: true,
    });

    const result = await exportProject({ workspaceRoot: ws.root, game: "exportgame" });
    expect(result.game).toBe("exportgame");
    expect(result.exportPath).toBe("extracted/exportgame/remake/project-export.json");
    expect(fs.existsSync(result.absoluteExportPath)).toBe(true);
    expect(result.layers).toBe(1);
    expect(result.changes).toBe(2);
    expect(result.warnings).toEqual([]);

    const parsed = parseProjectExportJson(fs.readFileSync(result.absoluteExportPath, "utf-8"));
    expect(parsed.project.layers).toHaveLength(1);
    expect(parsed.includes).toEqual({ baseAssets: false, romImage: false });
    expect(parsed.base.contentHash).toBe(exportBase.contentHash);
    expect(result.sha256).toMatch(/^[0-9a-f]{64}$/);

    const exportedText = fs.readFileSync(result.absoluteExportPath, "utf-8");
    const titlePng = fixture.assets.get("assets/graphics/title.png")!;
    expect(exportedText).not.toContain(Buffer.from(titlePng).subarray(0, 32).toString("base64"));
    expect(exportedText).not.toContain('"remake":{');
    // В каталоге remake/ нет копии ассетов базы — только base/, project.json и project-export.json.
    const remakeEntries = fs.readdirSync(path.join(ws.root, "extracted/exportgame/remake")).sort();
    expect(remakeEntries).toEqual(["base", "project-export.json", "project.json"]);

    const second = await exportProject({ workspaceRoot: ws.root, game: "exportgame" });
    expect(second.sha256).toBe(result.sha256);

    // Явный --output внутри extracted работает, вне extracted — отклоняется.
    const custom = await exportProject({
      workspaceRoot: ws.root,
      game: "exportgame",
      outputPath: "extracted/exportgame/exports/custom-project.json",
    });
    expect(fs.existsSync(custom.absoluteExportPath)).toBe(true);
    await expect(
      exportProject({
        workspaceRoot: ws.root,
        game: "exportgame",
        outputPath: "project-export.json",
      }),
    ).rejects.toThrow(/inside workspace\/extracted/);
    await expect(
      exportProject({
        workspaceRoot: ws.root,
        game: "exportgame",
        outputPath: "extracted/exportgame/remake/base/base.json",
      }),
    ).rejects.toThrow(/protected/);
    await expect(
      exportProject({
        workspaceRoot: ws.root,
        game: "exportgame",
        outputPath: "extracted/exportgame/remake/project.json",
      }),
    ).rejects.toThrow(/protected/);

    // Symlink/junction внутри extracted на каталог base/ не должен обходить защиту.
    const baseLink = path.join(ws.root, "extracted", "exportgame", "remake", "base-link");
    try {
      fs.symlinkSync(
        path.join(ws.root, "extracted", "exportgame", "remake", "base"),
        baseLink,
        process.platform === "win32" ? "junction" : "dir",
      );
    } catch {
      // На среде без прав на symlink/junction тест остаётся лексическим.
    }
    if (fs.existsSync(baseLink)) {
      await expect(
        exportProject({
          workspaceRoot: ws.root,
          game: "exportgame",
          outputPath: "extracted/exportgame/remake/base-link/base.json",
        }),
      ).rejects.toThrow(/protected/);
      if (process.platform === "win32") fs.rmdirSync(baseLink);
      else fs.unlinkSync(baseLink);
    }

    // Явный --project: путь внутри workspace работает, вне workspace — отклоняется до чтения.
    const customProjectPath = path.join(ws.root, "export-custom-project.json");
    fs.writeFileSync(customProjectPath, `${JSON.stringify(project, null, 2)}\n`);
    const explicit = await exportProject({
      workspaceRoot: ws.root,
      game: "exportgame",
      projectPath: "export-custom-project.json",
    });
    expect(explicit.exported.project.contentHash).toBe(project.contentHash);
    await expect(
      exportProject({
        workspaceRoot: ws.root,
        game: "exportgame",
        projectPath: path.resolve(ws.root, "..", "outside-project.json"),
      }),
    ).rejects.toThrow(/inside workspace/);

    // Без project.json, но с base.json экспортируется пустой проект для базы.
    await setupGame("emptyproject");
    fs.rmSync(path.join(ws.root, "extracted", "emptyproject", "remake", "project.json"));
    const empty = await exportProject({ workspaceRoot: ws.root, game: "emptyproject" });
    expect(empty.layers).toBe(0);
    expect(empty.warnings.some((warning) => warning.includes("not found"))).toBe(true);
    expect(parseProjectExportJson(fs.readFileSync(empty.absoluteExportPath, "utf-8")).project.layers).toEqual([]);
  });

  it("экспортирует проект со старой версией базы с предупреждением (без ошибки)", async () => {
    const currentBase = await setupGame("stalexport");
    const oldBase = buildBasePackFromRemakePack(currentBase.remake, { warnings: ["base v2"] });
    const project = makeProject(oldBase);
    writeExtracted("stalexport/remake/project.json", `${JSON.stringify(project, null, 2)}\n`);
    const result = await exportProject({ workspaceRoot: ws.root, game: "stalexport" });
    expect(result.warnings.some((warning) => warning.includes("rebase required"))).toBe(true);
    expect(result.exported.project.contentHash).toBe(project.contentHash);
  });

  it("CLI export-project пишет JSON-слои и валидирует опции", async () => {
    const cliBase = await setupGame("cligame");
    writeExtracted("cligame/remake/project.json", `${JSON.stringify(makeProject(cliBase), null, 2)}\n`);
    const run = spawnSync(process.execPath, [distEntry, "export-project", "cligame"], {
      cwd: repoRoot,
      env: { ...process.env, WORKSPACE_PATH: ws.root },
      encoding: "utf-8",
    });
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain("Project export: workspace/extracted/cligame/remake/project-export.json");
    expect(run.stdout).toContain("Project layers: 1 layer(s), 2 change(s)");
    expect(run.stdout).toContain("Project export completed");
    const exportedPath = path.join(ws.root, "extracted", "cligame", "remake", "project-export.json");
    expect(parseProjectExportJson(fs.readFileSync(exportedPath, "utf-8")).project.layers).toHaveLength(1);

    const badFlag = spawnSync(process.execPath, [distEntry, "export-project", "cligame", "--nope"], {
      cwd: repoRoot,
      env: { ...process.env, WORKSPACE_PATH: ws.root },
      encoding: "utf-8",
    });
    expect(badFlag.status).toBe(1);
    expect(badFlag.stderr).toMatch(/unknown option --nope/);

    const missing = spawnSync(process.execPath, [distEntry, "export-project", "missing"], {
      cwd: repoRoot,
      env: { ...process.env, WORKSPACE_PATH: ws.root },
      encoding: "utf-8",
    });
    expect(missing.status).toBe(1);
    expect(missing.stderr).toMatch(/Project export failed/);
  }, 60000);
});

describe("этап 13.7: публикация и экспорт проекта из Studio", () => {
  it("UI содержит панель публикации/экспорта и кнопку сборки одной кнопкой", async () => {
    const page = await fetch(`${handle.url}/studio/dune/`);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('id="panel-publish"');
    expect(html).toContain("data-publish-form");
    expect(html).toContain("data-export-project-form");
    expect(html).toContain('data-publish-url="/studio/dune/api/publish"');
    expect(html).toContain('data-export-project-url="/studio/dune/api/export-project"');
    expect(html).toContain("Опубликовать игру");
    expect(html).toContain("Экспортировать JSON-слои");
    const script = await (await fetch(`${handle.url}/studio/studio-client.js`)).text();
    expect(script).toContain("data-publish-form");
    expect(script).toContain("data-export-project-form");
    expect(script).not.toContain("eval(");
  });

  it("POST /api/publish собирает модифицированную игру (Base + Project) и обновляет состояние", async () => {
    const response = await postJson(`${handle.url}/studio/dune/api/publish`, {});
    expect(response.status).toBe(200);
    const body = response.body;
    expect(body.ok).toBe(true);
    expect(body.published).toBe(true);
    const output = body.output as Record<string, unknown>;
    expect(output.url).toBe("/remake/dune/");
    expect(output.outputDir).toBe("extracted/dune/remake/web");
    expect(output.indexPath).toBe("extracted/dune/remake/web/index.html");
    expect(output.runtimePath).toBe("extracted/dune/remake/web/runtime.js");
    expect(output.manifestPath).toBe("extracted/dune/remake/web/build.json");
    const warnings = body.warnings as unknown[];
    expect(Array.isArray(warnings)).toBe(true);

    const webDir = path.join(ws.root, "extracted", "dune", "remake", "web");
    for (const file of ["index.html", "runtime.js", "build.json"]) {
      expect(fs.existsSync(path.join(webDir, file)), file).toBe(true);
    }
    const build = JSON.parse(fs.readFileSync(path.join(webDir, "build.json"), "utf-8"));
    expect(build.game).toBe("dune");
    expect(build.project.layers).toBe(1);
    expect(build.project.appliedChanges).toBe(2);

    const pack = parseRemakePackJson(
      fs.readFileSync(path.join(ws.root, "extracted", "dune", "remake", "pack.json"), "utf-8"),
    );
    expect(pack.scenes.find((scene) => scene.id === "title")?.title).toBe("Published Title");
    expect(pack.palettes.find((palette) => palette.id === "title")?.lines[0]?.[0]).toBe("#010203");
    // База не изменилась.
    const baseOnDisk = parseBasePackJson(
      fs.readFileSync(path.join(ws.root, "extracted", "dune", "remake", "base", "base.json"), "utf-8"),
    );
    expect(baseOnDisk.contentHash).toBe(base.contentHash);
    expect(baseOnDisk.remake.scenes[0].title).not.toBe("Published Title");

    const preview = await fetch(`${handle.url}/remake/dune/`);
    expect(preview.status).toBe(200);
    const state = body.state as Record<string, unknown>;
    const previewInfo = state.preview as Record<string, unknown>;
    expect((previewInfo.web as Record<string, unknown>).present).toBe(true);
  }, 90000);

  it("POST /api/export-project пишет JSON-слои и отдаёт ссылку на скачивание", async () => {
    const response = await postJson(`${handle.url}/studio/dune/api/export-project`, {});
    expect(response.status).toBe(200);
    const body = response.body;
    expect(body.ok).toBe(true);
    const exported = body.export as Record<string, unknown>;
    expect(exported.path).toBe("extracted/dune/remake/project-export.json");
    expect(exported.relativePath).toBe("remake/project-export.json");
    expect(exported.url).toBe("/raw/dune/remake/project-export.json");
    expect(exported.layers).toBe(1);
    expect(exported.changes).toBe(2);
    expect(exported.bytes).toBeGreaterThan(0);
    expect(exported.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(exported.includes).toEqual({ baseAssets: false, romImage: false });

    const download = await fetch(`${handle.url}/raw/dune/remake/project-export.json`);
    expect(download.status).toBe(200);
    const parsed = parseProjectExportJson(await download.text());
    expect(parsed.project.layers).toHaveLength(1);
    expect(parsed.project.contentHash).toBe(
      parseProjectJson(
        fs.readFileSync(path.join(ws.root, "extracted", "dune", "remake", "project.json"), "utf-8"),
      ).contentHash,
    );
  });

  it("валидирует конфликты, несовместимую базу, Origin и методы", async () => {
    const corrupt = await postJson(`${handle.url}/studio/corrupt/api/publish`, {});
    expect(corrupt.status).toBe(409);
    const corruptExport = await postJson(`${handle.url}/studio/corrupt/api/export-project`, {});
    expect(corruptExport.status).toBe(409);

    const stale = await postJson(`${handle.url}/studio/stale/api/publish`, {});
    expect(stale.status).toBe(409);
    expect(stale.body.ok).toBe(false);
    // Экспорт проекта не зависит от совместимости с базой.
    const staleExport = await postJson(`${handle.url}/studio/stale/api/export-project`, {});
    expect(staleExport.status).toBe(200);
    const staleExported = staleExport.body.export as Record<string, unknown>;
    expect(staleExported.layers).toBe(1);

    const conflict = await postJson(`${handle.url}/studio/conflict/api/publish`, {});
    expect(conflict.status).toBe(409);
    expect(conflict.body.ok).toBe(false);

    const crossOrigin = await postJson(
      `${handle.url}/studio/dune/api/publish`,
      {},
      { Origin: "http://evil.example" },
    );
    expect(crossOrigin.status).toBe(403);

    const wrongMethod = await fetch(`${handle.url}/studio/dune/api/publish`);
    expect(wrongMethod.status).toBe(405);
    const exportWrongMethod = await fetch(`${handle.url}/studio/dune/api/export-project`);
    expect(exportWrongMethod.status).toBe(405);
    const exportCrossOrigin = await postJson(
      `${handle.url}/studio/dune/api/export-project`,
      {},
      { Origin: "http://evil.example" },
    );
    expect(exportCrossOrigin.status).toBe(403);

    const nonJson = await fetch(`${handle.url}/studio/dune/api/publish`, {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: "{}",
    });
    expect(nonJson.status).toBe(415);
  });

  it("без внедрённого сервиса публикации API отвечает 503", async () => {
    const bare = await startWebServer({
      workspaceRoot: ws.root,
      extractedRoot: path.join(ws.root, "extracted"),
      host: "127.0.0.1",
      port: 0,
    });
    try {
      const publish = await postJson(`${bare.url}/studio/dune/api/publish`, {});
      expect(publish.status).toBe(503);
      const exportProjectRes = await postJson(`${bare.url}/studio/dune/api/export-project`, {});
      expect(exportProjectRes.status).toBe(503);
    } finally {
      await bare.close();
    }
  });
});
