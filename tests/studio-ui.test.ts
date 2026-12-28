// Этап 13.4: Studio UI — дерево, редакторы палитр/спрайтов/уровней/звука,
// инспектор сущностей, timeline трасс, diff кадров, hot reload, конфликты и регрессии.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";
import {
  buildBasePackFromRemakePack,
  type BasePack,
} from "@ai-gen-reverser/contracts/base-pack.js";
import { parseBasePack } from "@ai-gen-reverser/contracts/base-pack.js";
import { parseProjectJson } from "@ai-gen-reverser/contracts/project.js";
import { startWebServer, type WebServerHandle } from "@ai-gen-reverser/studio/server.js";
import { createStudioProject } from "@ai-gen-reverser/studio/project-session.js";
import {
  applyStudioEdit,
  StudioEditError,
} from "@ai-gen-reverser/studio/studio-edit.js";
import {
  loadStudioWorkspace,
  readStudioRevision,
  saveStudioProject,
} from "@ai-gen-reverser/studio/studio-workspace.js";
import {
  decodePng,
  diffRgbaFrames,
  encodePngRgba,
  type RgbaFrame,
} from "@ai-gen-reverser/studio/png.js";
import { buildSyntheticRemakeFixture } from "./helpers/remake-fixture.js";
import { makeTmpWorkspace } from "./helpers/fixture-rom.js";

let ws: ReturnType<typeof makeTmpWorkspace>;
let handle: WebServerHandle;
let fixture: ReturnType<typeof buildSyntheticRemakeFixture>;
let base: BasePack;
let extractedRoot: string;

function writeExtracted(relPath: string, content: string | Buffer): void {
  const full = path.join(ws.root, "extracted", ...relPath.split("/"));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

function makeFrame(colors: Array<[number, number, number, number]>): RgbaFrame {
  const width = 2;
  const height = 2;
  const data = new Uint8Array(width * height * 4);
  colors.forEach((color, index) => {
    data.set(color, index * 4);
  });
  return { width, height, data };
}

async function postJson(
  requestPath: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: Record<string, unknown>; headers: Headers }> {
  const response = await fetch(`${handle.url}${requestPath}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: JSON.parse(text) as Record<string, unknown>,
    headers: response.headers,
  };
}

async function getJson(requestPath: string): Promise<Record<string, unknown>> {
  const response = await fetch(`${handle.url}${requestPath}`);
  expect(response.status, requestPath).toBe(200);
  return (await response.json()) as Record<string, unknown>;
}

beforeAll(async () => {
  ws = makeTmpWorkspace();
  extractedRoot = path.join(ws.root, "extracted");
  fixture = buildSyntheticRemakeFixture();
  base = buildBasePackFromRemakePack(fixture.pack, {
    traces: [
      {
        id: "trace:demo",
        kind: "replay",
        description: "Synthetic input trace",
        hash: "0123456789abcdef",
        game: "dune",
        steps: 5,
        script: [
          { frames: 2, input: 0 },
          { frames: 3, input: 0x80 },
        ],
      },
    ],
  });

  writeExtracted("dune/remake/base/base.json", `${JSON.stringify(base, null, 2)}\n`);
  for (const [assetPath, bytes] of fixture.assets) {
    writeExtracted(`dune/remake/base/${assetPath}`, Buffer.from(bytes));
  }
  writeExtracted(
    "dune/manifest.json",
    JSON.stringify({ schemaVersion: 1, game: "dune", ok: true, warnings: [] }),
  );
  writeExtracted("dune/remake/web/index.html", "<!doctype html><title>Dune preview</title>");
  writeExtracted(
    "dune/remake/web/build.json",
    JSON.stringify({
      schemaVersion: 1,
      game: "dune",
      pack: "pack.json",
      packSha256: "a".repeat(64),
      budgets: { actual: { runtimeBytes: 100, indexBytes: 50 }, withinBudget: true, violations: [] },
    }),
  );
  const frameA = makeFrame([
    [0, 0, 0, 255],
    [255, 255, 255, 255],
    [10, 20, 30, 255],
    [40, 50, 60, 255],
  ]);
  const frameB = makeFrame([
    [0, 0, 0, 255],
    [255, 0, 0, 255],
    [10, 20, 30, 255],
    [40, 50, 60, 255],
  ]);
  writeExtracted("dune/frames/a.png", encodePngRgba(2, 2, frameA.data));
  writeExtracted("dune/frames/b.png", encodePngRgba(2, 2, frameB.data));
  writeExtracted("dune/frames/bad.png", "not a png");

  const writeBaseGame = (name: string, basePack: BasePack): void => {
    writeExtracted(`${name}/remake/base/base.json`, `${JSON.stringify(basePack, null, 2)}\n`);
    for (const [assetPath, bytes] of fixture.assets) {
      writeExtracted(`${name}/remake/base/${assetPath}`, Buffer.from(bytes));
    }
  };
  const writeProject = (name: string, project: unknown): void => {
    writeExtracted(`${name}/remake/project.json`, `${JSON.stringify(project, null, 2)}\n`);
  };

  // Устаревший проект на другой версии Base Pack (base mismatch).
  const staleBase = buildBasePackFromRemakePack(fixture.pack, { warnings: ["base v2"] });
  writeBaseGame("stale", staleBase);
  const staleSession = createStudioProject(base, {
    id: "project-stale",
    name: "Stale project",
    provenance: { source: "manual", tool: "test" },
  });
  writeProject(
    "stale",
    staleSession.addLayer({
      id: "layer:stale",
      kind: "data",
      name: "Stale edit",
      changes: [
        {
          id: "change:stale",
          targetId: "palette:title",
          op: "set",
          path: "lines.0.0",
          value: "#010101",
        },
      ],
    }),
  );

  // Новая игра без project.json (создание проекта с нуля правкой).
  writeBaseGame("fresh", base);

  // Повреждённый project.json.
  writeBaseGame("corrupt", base);
  writeExtracted("corrupt/remake/project.json", "{ not valid json");

  // Проект с конфликтующими слоями по одной цели.
  writeBaseGame("conflict", base);
  const conflictSession = createStudioProject(base, {
    id: "project-conflict",
    name: "Conflict project",
    provenance: { source: "manual", tool: "test" },
  });
  conflictSession.addLayer({
    id: "layer:one",
    kind: "data",
    name: "One",
    changes: [
      { id: "change:one", targetId: "palette:title", op: "set", path: "lines.0.0", value: "#111111" },
    ],
  });
  writeProject(
    "conflict",
    conflictSession.addLayer({
      id: "layer:two",
      kind: "data",
      name: "Two",
      changes: [
        { id: "change:two", targetId: "palette:title", op: "set", path: "lines.0.1", value: "#222222" },
      ],
    }),
  );

  handle = await startWebServer({
    extractedRoot,
    host: "127.0.0.1",
    port: 0,
  });
});

afterAll(async () => {
  if (handle) await handle.close();
  ws?.cleanup();
});

describe("этап 13.4: Studio UI", () => {
  it("PNG-кодек и diff кадров детерминированы, декодируют PNG pngjs", () => {
    const frameA = makeFrame([
      [1, 2, 3, 255],
      [4, 5, 6, 255],
      [7, 8, 9, 255],
      [10, 11, 12, 255],
    ]);
    const encoded = encodePngRgba(2, 2, frameA.data);
    expect(encoded.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    const decoded = decodePng(encoded);
    expect(decoded.width).toBe(2);
    expect(decoded.height).toBe(2);
    expect([...decoded.data]).toEqual([...frameA.data]);

    const same = diffRgbaFrames(decoded, frameA);
    expect(same.equal).toBe(true);
    expect(same.differingPixels).toBe(0);
    const frameB = makeFrame([
      [1, 2, 3, 255],
      [200, 5, 6, 255],
      [7, 8, 9, 255],
      [10, 11, 12, 255],
    ]);
    const diff = diffRgbaFrames(frameA, frameB);
    expect(diff.equal).toBe(false);
    expect(diff.differingPixels).toBe(1);
    expect(diff.differingRatio).toBeCloseTo(0.25);
    expect(diff.maxChannelDelta).toBe(196);
    expect(diff.bbox).toEqual({ x: 1, y: 0, width: 1, height: 1 });
    expect(decodePng(diff.diffPng).width).toBe(2);

    // pngjs-совместимая PNG из фикстуры (с фильтрами pngjs) декодируется нашим кодеком.
    const titlePng = fixture.assets.get("assets/graphics/title.png")!;
    const title = decodePng(titlePng);
    expect(title.width).toBe(320);
    expect(title.height).toBe(224);
    expect(diffRgbaFrames(title, title).equal).toBe(true);
  });

  it("индекс /studio/ и страница Studio UI содержат все панели, CSP и внешний скрипт", async () => {
    const index = await fetch(`${handle.url}/studio/`);
    expect(index.status).toBe(200);
    const indexHtml = await index.text();
    expect(indexHtml).toContain("Studio");
    expect(indexHtml).toContain("/studio/dune/");
    expect(index.headers.get("content-security-policy")).toContain("script-src 'self'");

    const page = await fetch(`${handle.url}/studio/dune/`);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toContain("script-src 'self'");
    expect(page.headers.get("content-security-policy")).not.toContain("unsafe-eval");
    const html = await page.text();
    expect(html).toContain('data-panel="tree"');
    expect(html).toContain('data-editor="palette"');
    expect(html).toContain('data-editor="sprite"');
    expect(html).toContain('data-editor="level"');
    expect(html).toContain('data-editor="sound"');
    expect(html).toContain('data-panel="entities"');
    expect(html).toContain('data-panel="timeline"');
    expect(html).toContain('data-panel="frame-diff"');
    expect(html).toContain('data-panel="preview"');
    expect(html).toContain('data-panel="conflicts"');
    expect(html).toContain('src="/studio/studio-client.js"');
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/i);
    expect(html).toContain("Dune Synthetic Remake");
    expect(html).toContain("title");
    expect(html).toContain("arena");
    expect(html).toContain("mainTheme");
    expect(html).toContain("iframe");
    expect(html).toContain("/remake/dune/");

    const remake = await fetch(`${handle.url}/remake/dune/`);
    expect(remake.status).toBe(200);
    expect(remake.headers.get("x-frame-options")).toBe("SAMEORIGIN");
    expect(remake.headers.get("content-security-policy")).toContain("frame-ancestors 'self'");

    const client = await fetch(`${handle.url}/studio/studio-client.js`);
    expect(client.status).toBe(200);
    expect(client.headers.get("content-type")).toContain("text/javascript");
    const js = await client.text();
    expect(js).toContain("fetch(state.editUrl");
    expect(js).toContain("applyRevision");
    expect(js).toContain("poll");
    expect(js).not.toContain("eval(");
    expect(js).not.toContain("innerHTML");
  });

  it("api/state отдаёт дерево сцен/ассетов/данных, инспектор сущностей, timeline и регрессии", async () => {
    const state = await getJson("/studio/dune/api/state");
    expect(state.schemaVersion).toBe(1);
    expect(state.game).toBe("dune");
    expect(state.revision).toMatch(/^[0-9a-f]{64}$/);

    const tree = state.tree as Record<string, any>;
    expect(tree.scenes.map((scene: any) => scene.id)).toEqual(["title", "mission"]);
    expect(tree.assets.some((asset: any) => asset.path === "assets/levels/arena.json")).toBe(true);
    expect(tree.data.palettes[0].id).toBe("title");
    expect(tree.data.palettes[0].lines[0][1]).toBe("#ffffff");
    const missile = tree.data.sprites.find((sprite: any) => sprite.id === "missile");
    expect(missile.atlas.frames.map((frame: any) => frame.id)).toEqual(["idle0", "idle1"]);
    expect(missile.atlas.animations.idle.frames).toHaveLength(2);
    const arena = tree.data.levels[0];
    expect(arena.id).toBe("arena");
    expect(arena.widthTiles).toBe(40);
    expect(arena.heightTiles).toBe(28);
    expect(arena.layers[0].words).toHaveLength(40 * 28);
    expect(tree.data.sound.tracks[0].id).toBe("mainTheme");
    expect(tree.data.sound.sfx.map((sfx: any) => sfx.id)).toEqual(["missionSelect", "titleCue"]);
    expect(tree.data.gameplay.entities.map((entity: any) => entity.id)).toEqual(["missile", "raider"]);
    expect(tree.data.logic.some((fn: any) => fn.name === "readInput")).toBe(true);

    const entities = state.entities as any[];
    const missileEntity = entities.find((entity) => entity.id === "entity:missile");
    expect(missileEntity).toBeTruthy();
    expect(missileEntity.stats.hp).toBe(3);
    expect(missileEntity.placements).toHaveLength(1);
    expect(missileEntity.sceneRefs.some((ref: any) => ref.sceneId === "title")).toBe(true);
    expect(entities.some((entity) => entity.id === "entity:raider")).toBe(true);

    const timeline = state.timeline as any;
    expect(timeline.traces[0].id).toBe("trace:demo");
    expect(timeline.traces[0].totalFrames).toBe(5);
    expect(timeline.traces[0].segments[1].buttons).toEqual(["start"]);
    expect(timeline.runtime).toBeTruthy();
    expect(timeline.runtime.totalFrames).toBeGreaterThan(0);
    expect(timeline.runtime.milestones.some((m: any) => m.kind === "phase")).toBe(true);

    const conflicts = state.conflicts as any;
    expect(conflicts.hasProject).toBe(false);
    expect(conflicts.ok).toBe(true);
    const regressions = state.regressions as any[];
    expect(regressions.find((entry) => entry.id === "project:open").status).toBe("skip");
    expect(regressions.find((entry) => entry.id === "pack:audit").status).toBe("pass");
    expect(regressions.find((entry) => entry.id === "build:web").status).toBe("pass");
    expect(regressions.find((entry) => entry.id === "quality:check:scenes").status).toBe("pass");

    const preview = state.preview as any;
    expect(preview.frameFiles).toContain("frames/a.png");
    expect(preview.web.present).toBe(true);
    expect(preview.hotReload.pollUrl).toBe("/studio/dune/api/revision");
    expect(preview.hotReload.editUrl).toBe("/studio/dune/api/edit");
  });

  it("api/revision совпадает с revision снимка и меняется после правки", async () => {
    const state = await getJson("/studio/dune/api/state");
    const rev = await getJson("/studio/dune/api/revision");
    expect(rev.revision).toBe(state.revision);
    expect(rev.game).toBe("dune");
    expect(rev.webBuildPresent).toBe(true);

    const before = await loadStudioWorkspace(extractedRoot, "dune");
    const edit = applyStudioEdit({
      base: before.base,
      project: before.project,
      edit: { type: "palette-color", paletteId: "title", line: 0, index: 1, color: "#123456" },
      pack: before.previewPack,
      assets: before.previewAssets,
    });
    expect(edit.layerId).toBe("layer:studio-palette");
    expect(edit.layerKind).toBe("data");
    await saveStudioProject(extractedRoot, "dune", edit.project);
    const revAfter = await readStudioRevision(extractedRoot, "dune");
    const stateAfter = await getJson("/studio/dune/api/state");
    expect(revAfter.revision).toBe(stateAfter.revision);
    expect(revAfter.revision).not.toBe(rev.revision);
  });

  it("редактор палитр меняет цвет слоем Project, не трогая Base Pack", async () => {
    const baseFile = path.join(extractedRoot, "dune", "remake", "base", "base.json");
    const baseBefore = fs.readFileSync(baseFile, "utf-8");
    const paletteBefore = await fetch(`${handle.url}/studio/dune/preview/palette/title.png`);
    expect(paletteBefore.status).toBe(200);
    expect(paletteBefore.headers.get("content-type")).toBe("image/png");
    const pngBefore = Buffer.from(await paletteBefore.arrayBuffer());

    const response = await postJson("/studio/dune/api/edit", {
      edit: { type: "palette-color", paletteId: "title", line: 0, index: 1, color: "#654321" },
    });
    expect(response.status).toBe(200);
    expect(response.body.ok).toBe(true);
    expect(response.body.layerId).toBe("layer:studio-palette");
    expect(response.body.layerKind).toBe("data");
    const newRevision = response.body.revision as string;
    expect(newRevision).toMatch(/^[0-9a-f]{64}$/);
    const state = response.body.state as Record<string, any>;
    expect(state.tree.data.palettes[0].lines[0][1]).toBe("#654321");
    expect(state.conflicts.hasProject).toBe(true);
    expect(state.conflicts.ok).toBe(true);
    expect(state.conflicts.layers[0]).toMatchObject({
      id: "layer:studio-palette",
      kind: "data",
      changes: 1,
    });

    // Base Pack и его файлы не изменены.
    expect(fs.readFileSync(baseFile, "utf-8")).toBe(baseBefore);
    const projectPath = path.join(extractedRoot, "dune", "remake", "project.json");
    const project = parseProjectJson(fs.readFileSync(projectPath, "utf-8"));
    expect(project.layers[0].id).toBe("layer:studio-palette");
    expect(project.base.contentHash).toBe(base.contentHash);

    const paletteAfter = await fetch(`${handle.url}/studio/dune/preview/palette/title.png`);
    expect(paletteAfter.status).toBe(200);
    const pngAfter = Buffer.from(await paletteAfter.arrayBuffer());
    expect(pngAfter.equals(pngBefore)).toBe(false);

    // Регрессии с открытым проектом остаются зелёными.
    expect((state.regressions as any[]).find((entry) => entry.id === "project:open").status).toBe("pass");
    expect((state.regressions as any[]).find((entry) => entry.id === "plan:layer-conflicts").status).toBe("pass");

    // Невалидный цвет отклоняется без порчи project.json.
    const invalid = await postJson("/studio/dune/api/edit", {
      edit: { type: "palette-color", paletteId: "title", line: 0, index: 0, color: "red" },
    });
    expect(invalid.status).toBe(400);
    expect(invalid.body.ok).toBe(false);
    expect(fs.readFileSync(projectPath, "utf-8")).toBe(`${JSON.stringify(project, null, 2)}\n`);
  });

  it("редактор спрайтов меняет свойства (data) и кадры/анимации атласа (assets)", async () => {
    const metaPath = path.join(
      extractedRoot,
      "dune",
      "remake",
      "base",
      "assets",
      "sprites",
      "missile.json",
    );
    const metaBefore = fs.readFileSync(metaPath, "utf-8");

    const props = await postJson("/studio/dune/api/edit", {
      edit: {
        type: "sprite-properties",
        spriteId: "missile",
        properties: { paletteId: "title", width: 34, animations: ["idle", "walk"] },
      },
    });
    expect(props.status).toBe(200);
    const stateProps = props.body.state as Record<string, any>;
    const spriteProps = stateProps.tree.data.sprites.find((sprite: any) => sprite.id === "missile");
    expect(spriteProps.width).toBe(34);
    expect(spriteProps.paletteId).toBe("title");
    expect(spriteProps.animations).toEqual(["idle", "walk"]);
    expect(props.body.layerId).toBe("layer:studio-sprite");

    const frame = await postJson("/studio/dune/api/edit", {
      edit: {
        type: "sprite-frame",
        spriteId: "missile",
        frameId: "idle0",
        x: 0,
        y: 0,
        width: 16,
        height: 16,
        originX: 7,
        originY: 6,
      },
    });
    expect(frame.status).toBe(200);
    expect(frame.body.layerId).toBe("layer:studio-assets");
    const stateFrame = frame.body.state as Record<string, any>;
    const spriteFrame = stateFrame.tree.data.sprites
      .find((sprite: any) => sprite.id === "missile")
      .atlas.frames.find((entry: any) => entry.id === "idle0");
    expect(spriteFrame.originX).toBe(7);
    expect(spriteFrame.originY).toBe(6);

    const duration = await postJson("/studio/dune/api/edit", {
      edit: {
        type: "sprite-animation-duration",
        spriteId: "missile",
        animation: "idle",
        frameIndex: 1,
        durationMs: 250,
      },
    });
    expect(duration.status).toBe(200);
    const stateDuration = duration.body.state as Record<string, any>;
    const animation = stateDuration.tree.data.sprites
      .find((sprite: any) => sprite.id === "missile")
      .atlas.animations.idle;
    expect(animation.frames[1].durationMs).toBe(250);

    // Исходный metadata-ассет базы не тронут; проект содержит замену ассета.
    expect(fs.readFileSync(metaPath, "utf-8")).toBe(metaBefore);
    const project = parseProjectJson(
      fs.readFileSync(path.join(extractedRoot, "dune", "remake", "project.json"), "utf-8"),
    );
    const assetsLayer = project.layers.find((layer) => layer.id === "layer:studio-assets");
    expect(assetsLayer?.kind).toBe("assets");

    const projectPath = path.join(extractedRoot, "dune", "remake", "project.json");
    const projectBeforeInvalid = fs.readFileSync(projectPath, "utf-8");
    const unknownPalette = await postJson("/studio/dune/api/edit", {
      edit: { type: "sprite-properties", spriteId: "missile", properties: { paletteId: "missing-palette" } },
    });
    expect(unknownPalette.status).toBe(400);
    expect(String(unknownPalette.body.error)).toContain("invalid Remake Pack");
    expect(fs.readFileSync(projectPath, "utf-8")).toBe(projectBeforeInvalid);

    const removedAnimation = await postJson("/studio/dune/api/edit", {
      edit: { type: "sprite-properties", spriteId: "missile", properties: { animations: ["walk"] } },
    });
    expect(removedAnimation.status).toBe(400);
    expect(fs.readFileSync(projectPath, "utf-8")).toBe(projectBeforeInvalid);

    const negativeFrame = await postJson("/studio/dune/api/edit", {
      edit: {
        type: "sprite-frame",
        spriteId: "missile",
        frameId: "idle0",
        x: -1,
        y: 0,
        width: 16,
        height: 16,
        originX: 0,
        originY: 0,
      },
    });
    expect(negativeFrame.status).toBe(400);
    expect(fs.readFileSync(projectPath, "utf-8")).toBe(projectBeforeInvalid);

    const outOfBounds = await postJson("/studio/dune/api/edit", {
      edit: {
        type: "sprite-frame",
        spriteId: "missile",
        frameId: "idle0",
        x: 100,
        y: 0,
        width: 16,
        height: 16,
        originX: 0,
        originY: 0,
      },
    });
    expect(outOfBounds.status).toBe(400);
  });

  it("редактор уровней меняет тайл/палитру/spawn и обновляет PNG-предпросмотр", async () => {
    const levelBefore = await fetch(`${handle.url}/studio/dune/preview/level/arena.png`);
    expect(levelBefore.status).toBe(200);
    expect(levelBefore.headers.get("content-type")).toBe("image/png");
    const pngBefore = Buffer.from(await levelBefore.arrayBuffer());
    expect(decodePng(pngBefore).width).toBe(320);
    expect(decodePng(pngBefore).height).toBe(224);

    const cell = await postJson("/studio/dune/api/edit", {
      edit: { type: "level-cell", levelId: "arena", layerIndex: 0, x: 3, y: 2, word: 1 },
    });
    expect(cell.status).toBe(200);
    expect(cell.body.layerId).toBe("layer:studio-level");
    const arenaCell = (cell.body.state as Record<string, any>).tree.data.levels.find(
      (level: any) => level.id === "arena",
    );
    expect(arenaCell.layers[0].words[2 * 40 + 3]).toBe(1);

    const palette = await postJson("/studio/dune/api/edit", {
      edit: { type: "level-palette-color", levelId: "arena", line: 0, index: 1, color: "#112233" },
    });
    expect(palette.status).toBe(200);
    const arenaPalette = (palette.body.state as Record<string, any>).tree.data.levels.find(
      (level: any) => level.id === "arena",
    );
    expect(arenaPalette.paletteLines[0][1]).toBe("#112233");

    const spawn = await postJson("/studio/dune/api/edit", {
      edit: { type: "level-spawn", levelId: "arena", x: 100, y: 50 },
    });
    expect(spawn.status).toBe(200);
    const arenaSpawn = (spawn.body.state as Record<string, any>).tree.data.levels.find(
      (level: any) => level.id === "arena",
    );
    expect(arenaSpawn.spawn).toEqual({ x: 100, y: 50 });

    const levelAfter = await fetch(`${handle.url}/studio/dune/preview/level/arena.png`);
    expect(levelAfter.status).toBe(200);
    const pngAfter = Buffer.from(await levelAfter.arrayBuffer());
    expect(pngAfter.equals(pngBefore)).toBe(false);

    const badCell = await postJson("/studio/dune/api/edit", {
      edit: { type: "level-cell", levelId: "arena", layerIndex: 0, x: 999, y: 2, word: 1 },
    });
    expect(badCell.status).toBe(400);
    void StudioEditError;
  });

  it("редактор звука меняет title/loop/duration трека", async () => {
    const title = await postJson("/studio/dune/api/edit", {
      edit: { type: "track-title", trackId: "mainTheme", title: "Studio Theme" },
    });
    expect(title.status).toBe(200);
    expect(title.body.layerId).toBe("layer:studio-sound");
    const trackTitle = (title.body.state as Record<string, any>).tree.data.sound.tracks.find(
      (track: any) => track.id === "mainTheme",
    );
    expect(trackTitle.title).toBe("Studio Theme");

    const loop = await postJson("/studio/dune/api/edit", {
      edit: { type: "track-loop", trackId: "mainTheme", loop: true },
    });
    expect(loop.status).toBe(200);
    expect(
      (loop.body.state as Record<string, any>).tree.data.sound.tracks.find(
        (track: any) => track.id === "mainTheme",
      ).loop,
    ).toBe(true);

    const duration = await postJson("/studio/dune/api/edit", {
      edit: { type: "track-duration", trackId: "mainTheme", durationSeconds: 12.5 },
    });
    expect(duration.status).toBe(200);
    expect(
      (duration.body.state as Record<string, any>).tree.data.sound.tracks.find(
        (track: any) => track.id === "mainTheme",
      ).durationSeconds,
    ).toBe(12.5);

    const clearTitle = await postJson("/studio/dune/api/edit", {
      edit: { type: "track-title", trackId: "mainTheme", title: null },
    });
    expect(clearTitle.status).toBe(200);
    expect(
      (clearTitle.body.state as Record<string, any>).tree.data.sound.tracks.find(
        (track: any) => track.id === "mainTheme",
      ).title,
    ).toBeUndefined();
  });

  it("diff кадров отдаёт статистику и картинку через API и страницу", async () => {
    const same = await getJson("/studio/dune/api/diff?left=frames/a.png&right=frames/a.png");
    expect(same.ok).toBe(true);
    expect((same.stats as any).equal).toBe(true);
    expect((same.stats as any).differingPixels).toBe(0);
    expect(String(same.diffDataUrl)).toMatch(/^data:image\/png;base64,/);

    const different = await getJson("/studio/dune/api/diff?left=frames/a.png&right=frames/b.png");
    expect((different.stats as any).equal).toBe(false);
    expect((different.stats as any).differingPixels).toBe(1);
    expect((different.stats as any).bbox).toEqual({ x: 1, y: 0, width: 1, height: 1 });
    expect(String(different.leftDataUrl)).toMatch(/^data:image\/png;base64,/);

    const page = await fetch(
      `${handle.url}/studio/dune/?left=frames/a.png&right=frames/b.png`,
    );
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("data-diff-summary");
    expect(html).toContain("Отличий: 1 / 4");
    expect(html).toContain('data-diff-left');
    expect(html).toContain('data-diff-right');

    const traversal = await fetch(
      `${handle.url}/studio/dune/api/diff?left=${encodeURIComponent("../secret.png")}&right=frames/a.png`,
    );
    expect([400, 403, 404]).toContain(traversal.status);
    const missing = await fetch(`${handle.url}/studio/dune/api/diff?left=frames/nope.png&right=frames/a.png`);
    expect(missing.status).toBe(404);
    const bad = await fetch(`${handle.url}/studio/dune/api/diff?left=frames/bad.png&right=frames/a.png`);
    expect(bad.status).toBe(422);
    const noParams = await fetch(`${handle.url}/studio/dune/api/diff`);
    expect(noParams.status).toBe(400);
  });

  it("защита маршрутов Studio: методы, Content-Type, Origin, path traversal, 404", async () => {
    const getEdit = await fetch(`${handle.url}/studio/dune/api/edit`);
    expect(getEdit.status).toBe(405);
    expect(getEdit.headers.get("allow")).toBe("POST");

    const noJson = await fetch(`${handle.url}/studio/dune/api/edit`, {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: "{}",
    });
    expect(noJson.status).toBe(415);

    const badOrigin = await postJson(
      "/studio/dune/api/edit",
      { edit: { type: "track-title", trackId: "mainTheme", title: "x" } },
      { Origin: "http://evil.example" },
    );
    expect(badOrigin.status).toBe(403);

    const htmlMethod = await fetch(`${handle.url}/studio/dune/`, { method: "POST" });
    expect(htmlMethod.status).toBe(405);
    expect(htmlMethod.headers.get("allow")).toBe("GET, HEAD");

    const unknown = await fetch(`${handle.url}/studio/missing/`);
    expect(unknown.status).toBe(404);
    const badApi = await fetch(`${handle.url}/studio/dune/api/unknown`);
    expect(badApi.status).toBe(404);

    const encodedSlash = await fetch(`${handle.url}/studio/dune/..%2f..%2f`);
    expect([400, 403, 404]).toContain(encodedSlash.status);

    const unknownLevel = await fetch(`${handle.url}/studio/dune/preview/level/nope.png`);
    expect(unknownLevel.status).toBe(404);
    const unknownPalette = await fetch(`${handle.url}/studio/dune/preview/palette/nope.png`);
    expect(unknownPalette.status).toBe(404);

    const head = await fetch(`${handle.url}/studio/dune/api/state`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect((await head.text()).length).toBe(0);

    const headPage = await fetch(`${handle.url}/studio/dune/`, { method: "HEAD" });
    expect(headPage.status).toBe(200);
    expect((await headPage.text()).length).toBe(0);

    const previewPost = await fetch(`${handle.url}/studio/dune/preview/level/arena.png`, {
      method: "POST",
    });
    expect(previewPost.status).toBe(405);
    expect(previewPost.headers.get("allow")).toBe("GET, HEAD");

    const indexPost = await fetch(`${handle.url}/studio/`, { method: "POST" });
    expect(indexPost.status).toBe(405);
    expect(indexPost.headers.get("allow")).toBe("GET, HEAD");
  });

  it("устаревший проект: base mismatch виден в конфликтах/регрессиях, правка отклоняется", async () => {
    const state = await getJson("/studio/stale/api/state");
    const conflicts = state.conflicts as any;
    expect(conflicts.hasProject).toBe(true);
    expect(conflicts.baseCompatible).toBe(false);
    expect(conflicts.baseErrors.length).toBeGreaterThan(0);
    expect(conflicts.ok).toBe(false);
    const regressions = state.regressions as any[];
    expect(regressions.find((entry) => entry.id === "project:open").status).toBe("fail");
    expect(regressions.find((entry) => entry.id === "project:open").detail).toContain("rebase");
    // Предпросмотр не применяет несовместимый проект и показывает базу.
    expect((state.tree as any).data.palettes[0].lines[0][0]).toBe("#000000");
    expect((state.warnings as string[]).some((warning) => warning.includes("not compatible"))).toBe(true);

    const projectPath = path.join(extractedRoot, "stale", "remake", "project.json");
    const projectBefore = fs.readFileSync(projectPath, "utf-8");
    const edit = await postJson("/studio/stale/api/edit", {
      edit: { type: "track-title", trackId: "mainTheme", title: "Should fail" },
    });
    expect(edit.status).toBe(400);
    expect(fs.readFileSync(projectPath, "utf-8")).toBe(projectBefore);
  });

  it("повреждённый project.json: регрессия fail, правка отклоняется 409", async () => {
    const state = await getJson("/studio/corrupt/api/state");
    expect(state.projectContentHash).toBeNull();
    const regressions = state.regressions as any[];
    expect(regressions.find((entry) => entry.id === "project:parse").status).toBe("fail");
    const before = fs.readFileSync(path.join(extractedRoot, "corrupt", "remake", "project.json"), "utf-8");
    const edit = await postJson("/studio/corrupt/api/edit", {
      edit: { type: "track-title", trackId: "mainTheme", title: "Nope" },
    });
    expect(edit.status).toBe(409);
    expect(edit.body.ok).toBe(false);
    expect(
      fs.readFileSync(path.join(extractedRoot, "corrupt", "remake", "project.json"), "utf-8"),
    ).toBe(before);
  });

  it("создание проекта с нуля, предупреждение preview-слоёв и панель конфликтов", async () => {
    const initial = await getJson("/studio/fresh/api/state");
    expect((initial.conflicts as any).hasProject).toBe(false);
    expect((initial.regressions as any[]).find((entry) => entry.id === "project:open").status).toBe(
      "skip",
    );
    const created = await postJson("/studio/fresh/api/edit", {
      edit: { type: "track-title", trackId: "mainTheme", title: "Fresh Theme" },
    });
    expect(created.status).toBe(200);
    expect(created.body.createdProject).toBe(true);
    expect(created.body.createdLayer).toBe(true);
    expect((created.body.state as any).tree.data.sound.tracks[0].title).toBe("Fresh Theme");
    expect(fs.existsSync(path.join(extractedRoot, "fresh", "remake", "project.json"))).toBe(true);

    const fresh = await loadStudioWorkspace(extractedRoot, "fresh");
    const { openStudioProject } = await import("@ai-gen-reverser/studio/project-session.js");
    const session = openStudioProject(fresh.base, fresh.project!);
    session.addLayer({
      id: "layer:studio-bindings-test",
      kind: "bindings",
      name: "Bindings preview warning",
      changes: [
        {
          id: "change:bind-test",
          targetId: "layer:bind-test",
          op: "set",
          binding: {
            kind: "sprite",
            targetId: "sprite:missile",
            sourceId: "sprite:explosion",
          },
        },
      ],
    });
    await saveStudioProject(extractedRoot, "fresh", session.project);
    const withBindings = await getJson("/studio/fresh/api/state");
    expect(
      (withBindings.warnings as string[]).some(
        (warning) =>
          warning.includes("layer:studio-bindings-test") &&
          warning.includes("not applied by Studio preview"),
      ),
    ).toBe(true);

    const conflictState = await getJson("/studio/conflict/api/state");
    const conflicts = conflictState.conflicts as any;
    expect(conflicts.ok).toBe(false);
    expect(conflicts.unresolved).toHaveLength(1);
    expect(conflicts.unresolved[0].targetId).toBe("palette:title");
    expect((conflictState.regressions as any[]).find((entry) => entry.id === "plan:layer-conflicts").status).toBe(
      "fail",
    );
    const conflictPage = await fetch(`${handle.url}/studio/conflict/`);
    expect(conflictPage.status).toBe(200);
    const conflictHtml = await conflictPage.text();
    expect(conflictHtml).toContain("неразрешённых: 1");
    expect(conflictHtml).toContain("palette:title");
  });

  it("POST /studio/<game>/api/rebase перебазирует проект на текущую базу и отдаёт конфликты 409", async () => {
    const writeGameWithBase = (name: string, basePack: BasePack): void => {
      writeExtracted(`${name}/remake/base/base.json`, `${JSON.stringify(basePack, null, 2)}\n`);
      for (const [assetPath, bytes] of fixture.assets) {
        writeExtracted(`${name}/remake/base/${assetPath}`, Buffer.from(bytes));
      }
    };
    const targetBase = buildBasePackFromRemakePack(fixture.pack, { warnings: ["rebase target"] });
    writeGameWithBase("rebaseable", targetBase);
    const oldSession = createStudioProject(base, {
      id: "project-rebaseable",
      name: "Rebaseable",
      provenance: { source: "manual", tool: "test" },
    });
    writeExtracted(
      "rebaseable/remake/project.json",
      `${JSON.stringify(
        oldSession.addLayer({
          id: "layer:palette",
          kind: "data",
          name: "Palette edit",
          changes: [
            {
              id: "change:palette",
              targetId: "palette:title",
              op: "set",
              path: "lines.0.0",
              value: "#020202",
            },
          ],
        }),
        null,
        2,
      )}\n`,
    );
    const before = await getJson("/studio/rebaseable/api/state");
    expect((before.conflicts as any).baseCompatible).toBe(false);

    const rebased = await postJson("/studio/rebaseable/api/rebase", {});
    expect(rebased.status).toBe(200);
    expect(rebased.body.ok).toBe(true);
    const report = rebased.body.report as any;
    expect(report.ok).toBe(true);
    expect(report.toBaseHash).toBe(targetBase.contentHash);
    const saved = parseProjectJson(
      fs.readFileSync(path.join(extractedRoot, "rebaseable", "remake", "project.json"), "utf-8"),
    );
    expect(saved.base.contentHash).toBe(targetBase.contentHash);
    expect(saved.layers).toHaveLength(1);
    const stateAfter = await getJson("/studio/rebaseable/api/state");
    expect((stateAfter.conflicts as any).baseCompatible).toBe(true);

    // Конфликт: патч ссылается на отсутствующую цель — 409 без перезаписи project.json.
    writeGameWithBase("rebase-conflict", targetBase);
    const conflictSession = createStudioProject(base, {
      id: "project-rebase-conflict",
      name: "Rebase conflict",
      provenance: { source: "manual", tool: "test" },
    });
    const conflictProject = conflictSession.addLayer({
      id: "layer:patch",
      kind: "patches",
      name: "Missing target",
      changes: [
        {
          id: "change:patch",
          targetId: "open:ghost",
          format: "ts",
          patch: "export function ghost() { return 1; }",
        },
      ],
    });
    writeExtracted(
      "rebase-conflict/remake/project.json",
      `${JSON.stringify(conflictProject, null, 2)}\n`,
    );
    const conflictPath = path.join(extractedRoot, "rebase-conflict", "remake", "project.json");
    const conflictBefore = fs.readFileSync(conflictPath, "utf-8");
    const conflictResult = await postJson("/studio/rebase-conflict/api/rebase", {});
    expect(conflictResult.status).toBe(409);
    expect(conflictResult.body.ok).toBe(false);
    expect((conflictResult.body.report as any).conflicts[0].code).toBe("missing-target");
    expect(fs.readFileSync(conflictPath, "utf-8")).toBe(conflictBefore);
    // dry-run не пишет проект.
    const dryRun = await postJson("/studio/rebase-conflict/api/rebase", {
      allowConflicts: true,
      dryRun: true,
    });
    expect(dryRun.status).toBe(200);
    expect(fs.readFileSync(conflictPath, "utf-8")).toBe(conflictBefore);
    // allowConflicts сохраняет конфликтное изменение и новую привязку к базе.
    const allowed = await postJson("/studio/rebase-conflict/api/rebase", {
      allowConflicts: true,
    });
    expect(allowed.status).toBe(200);
    const keptProject = parseProjectJson(fs.readFileSync(conflictPath, "utf-8"));
    expect(keptProject.base.contentHash).toBe(targetBase.contentHash);
    expect(keptProject.layers[0]!.changes).toHaveLength(1);
    expect(keptProject.warnings.some((warning) => warning.includes("Rebase conflicts: 1"))).toBe(true);
  });
});
