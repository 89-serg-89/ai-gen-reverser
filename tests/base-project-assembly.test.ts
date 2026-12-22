// Этап 8.5: сборка «Base + Project» → Remake Pack; слои меняют ассеты/данные/новые элементы,
// база остаётся неизменяемой, конфликты отклоняются.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";
import {
  buildBasePackFromRemakePack,
  parseBasePack,
  stableAssetId,
  type BasePack,
} from "@ai-gen-reverser/contracts/base-pack.js";
import {
  createProjectForBase,
  sealProject,
  type Project,
} from "@ai-gen-reverser/contracts/project.js";
import { parseRemakePack } from "@ai-gen-reverser/contracts/remake-pack.js";
import {
  RemakeAssemblyError,
  assembleRemakePack,
} from "@ai-gen-reverser/builder/remake-assemble.js";
import { buildSyntheticRemakeFixture } from "./helpers/remake-fixture.js";
import { makeTmpWorkspace } from "./helpers/fixture-rom.js";

let ws: ReturnType<typeof makeTmpWorkspace>;

function writeBaseFixture(): { base: BasePack; baseDir: string } {
  const fixture = buildSyntheticRemakeFixture();
  const baseDir = path.join(ws.root, "base");
  for (const [relPath, bytes] of fixture.assets) {
    const abs = path.join(baseDir, ...relPath.split("/"));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, bytes);
  }
  const base = buildBasePackFromRemakePack(fixture.pack);
  return { base, baseDir };
}

function makeProject(base: BasePack, layers: unknown[]): Project {
  return sealProject(
    createProjectForBase(base, {
      id: "project-8-5",
      name: "Dune Edits",
      provenance: { source: "manual", tool: "test", baseContentHash: base.contentHash },
      layers,
    }),
  );
}

function layer(id: string, kind: string, changes: unknown[], extra: Record<string, unknown> = {}) {
  return {
    id,
    kind,
    name: `Layer ${id}`,
    version: "1.0.0",
    provenance: { source: "manual", tool: "test" },
    changes,
    ...extra,
  };
}

beforeEach(() => {
  ws = makeTmpWorkspace();
});

afterEach(() => {
  ws.cleanup();
});

describe("Этап 8.5: сборка «Base + Project»", () => {
  it("без проекта воспроизводит Base Pack и его байты ассетов", () => {
    const { base, baseDir } = writeBaseFixture();
    const assembled = assembleRemakePack({ base, baseDirAbs: baseDir });
    expect(assembled.report.appliedChanges).toBe(0);
    expect(assembled.pack).toEqual(base.remake);
    expect(assembled.pack.assets).toHaveLength(base.remake.assets.length);
    for (const asset of assembled.pack.assets) {
      expect(assembled.files.has(asset.path)).toBe(true);
      expect(assembled.files.get(asset.path)!.length).toBe(asset.bytes);
    }
  });

  it("применяет assets.replace с новым содержимым/путём, не меняя файлы базы", () => {
    const { base, baseDir } = writeBaseFixture();
    const titlePath = "assets/graphics/title.png";
    const titleId = stableAssetId({ kind: "title-screen", path: titlePath });
    const originalBaseBytes = fs.readFileSync(path.join(baseDir, ...titlePath.split("/")));
    const newBytes = Buffer.from("new-title-png-bytes");
    const project = makeProject(base, [
      layer("layer:assets", "assets", [
        {
          id: "change:title",
          op: "replace",
          targetId: titleId,
          asset: {
            path: "assets/graphics/title_v2.png",
            dataBase64: newBytes.toString("base64"),
          },
        },
      ]),
    ]);

    const assembled = assembleRemakePack({ base, project, baseDirAbs: baseDir });
    expect(assembled.report.appliedChanges).toBe(1);
    const titleAsset = assembled.pack.assets.find((asset) => asset.path === "assets/graphics/title_v2.png");
    expect(titleAsset).toBeDefined();
    expect(titleAsset!.bytes).toBe(newBytes.length);
    expect(assembled.files.get("assets/graphics/title_v2.png")!.toString()).toBe("new-title-png-bytes");
    expect(assembled.files.has(titlePath)).toBe(false);
    // Ссылка сцены обновилась на новый путь.
    const background = assembled.pack.scenes[0]!.background!;
    expect(background.type).toBe("image");
    if (background.type === "image") {
      expect(background.asset).toBe("assets/graphics/title_v2.png");
    }
    // Файл в каталоге базы не изменился.
    expect(fs.readFileSync(path.join(baseDir, ...titlePath.split("/")))).toEqual(originalBaseBytes);
    expect(base.remake.assets.some((asset) => asset.path === titlePath)).toBe(true);
    expect(parseRemakePack(assembled.pack).game).toBe("dune");
  });

  it("отклоняет data-слой с зарезервированными ключами и не загрязняет Object.prototype", () => {
    const { base, baseDir } = writeBaseFixture();
    delete (Object.prototype as Record<string, unknown>).polluted;
    const baseRaw = JSON.parse(JSON.stringify(makeProject(base, []))) as Record<string, unknown>;
    const pathProject = {
      ...baseRaw,
      layers: [
        layer("layer:data", "data", [
          {
            id: "change:proto-path",
            op: "set",
            targetId: "scene:title",
            path: "__proto__.polluted",
            value: 777,
          },
        ]),
      ],
    };
    expect(() =>
      assembleRemakePack({ base, project: pathProject as unknown as Project, baseDirAbs: baseDir }),
    ).toThrow();
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    const valueProject = {
      ...baseRaw,
      layers: [
        layer("layer:data", "data", [
          {
            id: "change:proto-value",
            op: "patch",
            targetId: "scene:title",
            path: "meta",
            value: JSON.parse('{"__proto__":{"polluted":true}}'),
          },
        ]),
      ],
    };
    expect(() =>
      assembleRemakePack({ base, project: valueProject as unknown as Project, baseDirAbs: baseDir }),
    ).toThrow();
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("применяет data-слой к JSON-ассету (gameplay) и к элементу пака (scene)", () => {
    const { base, baseDir } = writeBaseFixture();
    const gameplayAsset = base.assets.find((asset) => asset.kind === "gameplay")!;
    const project = makeProject(base, [
      layer("layer:data", "data", [
        {
          id: "change:raider-hp",
          op: "patch",
          targetId: "entity:raider",
          path: "stats",
          value: { hp: 5, armor: 2 },
        },
        {
          id: "change:scene-title",
          op: "set",
          targetId: "scene:title",
          path: "title",
          value: "Dune Edited",
        },
        {
          id: "change:delete-rule",
          op: "delete",
          targetId: gameplayAsset.id,
          path: "rules.defeatCondition",
        },
      ]),
    ]);

    const assembled = assembleRemakePack({ base, project, baseDirAbs: baseDir });
    const gameplayBytes = assembled.files.get(gameplayAsset.path)!;
    const gameplayDoc = JSON.parse(gameplayBytes.toString("utf-8"));
    expect(gameplayDoc.entities.raider.stats.hp).toBe(5);
    expect(gameplayDoc.entities.raider.stats.armor).toBe(2);
    expect(gameplayDoc.rules.defeatCondition).toBeUndefined();
    const updatedAsset = assembled.pack.assets.find((asset) => asset.path === gameplayAsset.path)!;
    expect(updatedAsset.bytes).toBe(gameplayBytes.length);
    expect(updatedAsset.sha256).not.toBe(gameplayAsset.sha256);
    expect(assembled.pack.scenes.find((scene) => scene.id === "title")!.title).toBe("Dune Edited");
    // База не изменилась.
    expect(base.remake.scenes.find((scene) => scene.id === "title")!.title).not.toBe("Dune Edited");
  });

  it("добавляет новые ассеты/сцену, применяет overrides и patches к открытой логике", () => {
    const fixture = buildSyntheticRemakeFixture();
    const baseDir = path.join(ws.root, "base-logic");
    fs.mkdirSync(path.join(baseDir, "assets", "logic"), { recursive: true });
    const logicAsset = {
      path: "assets/logic/read_input.ts",
      kind: "logic" as const,
      mediaType: "text/plain" as const,
      bytes: 0,
    };
    logicAsset.bytes = Buffer.byteLength("export function readInput() { return 0; }");
    const pack = parseRemakePack({
      ...fixture.pack,
      logic: {
        ...fixture.pack.logic,
        functions: [
          {
            name: "readInput",
            address: "0x000200",
            endAddress: "0x00020E",
            asset: logicAsset.path,
            signatures: ["controller-read"],
            warnings: [],
          },
        ],
      },
      assets: [...fixture.pack.assets, logicAsset],
    });
    for (const [relPath, bytes] of fixture.assets) {
      const abs = path.join(baseDir, ...relPath.split("/"));
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, bytes);
    }
    fs.writeFileSync(
      path.join(baseDir, ...logicAsset.path.split("/")),
      "export function readInput() { return 0; }",
    );
    const base = buildBasePackFromRemakePack(pack);
    const newAssetBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
    const project = makeProject(base, [
      layer("layer:override", "overrides", [
        {
          id: "change:override",
          op: "replace",
          targetId: "function:readInput",
          override: { code: "export function readInput(mem) { return 0xff; }" },
        },
      ]),
      layer("layer:patch", "patches", [
        {
          id: "change:patch",
          targetId: "function:readInput",
          format: "ts",
          patch: "export function readInput(mem) { return 0x01; }",
        },
      ]),
      layer("layer:new", "new", [
        {
          id: "change:new-asset",
          targetId: "asset:bonus-png",
          item: {
            type: "asset",
            definition: {
              path: "assets/graphics/bonus.png",
              kind: "title-screen",
              mediaType: "image/png",
              dataBase64: newAssetBytes.toString("base64"),
            },
          },
        },
        {
          id: "change:new-scene",
          targetId: "scene:bonus",
          item: {
            type: "scene",
            definition: {
              kind: "title",
              title: "Bonus",
              background: {
                type: "image",
                asset: "assets/graphics/bonus.png",
                width: 320,
                height: 224,
              },
              sprites: [],
            },
          },
        },
      ]),
    ]);

    const assembled = assembleRemakePack({ base, project, baseDirAbs: baseDir });
    expect(assembled.files.get("assets/graphics/bonus.png")).toEqual(newAssetBytes);
    expect(assembled.pack.scenes.some((scene) => scene.id === "bonus" && scene.title === "Bonus")).toBe(true);
    expect(assembled.pack.assets.some((asset) => asset.path === "assets/graphics/bonus.png")).toBe(true);
    // patches применяется после overrides → итоговый код из patches.
    expect(assembled.files.get("assets/logic/read_input.ts")!.toString()).toBe(
      "export function readInput(mem) { return 0x01; }",
    );
    expect(parseRemakePack(assembled.pack).logic.functions[0].asset).toBe("assets/logic/read_input.ts");
  });

  it("удаляет неиспользуемый ассет и запрещает удаление ссылаемого", () => {
    const fixture = buildSyntheticRemakeFixture();
    const unusedPath = "assets/misc/unused.bin";
    const pack = parseRemakePack({
      ...fixture.pack,
      assets: [
        ...fixture.pack.assets,
        { path: unusedPath, kind: "other", mediaType: "application/octet-stream" },
      ],
    });
    const baseDir = path.join(ws.root, "base-remove");
    for (const [relPath, bytes] of fixture.assets) {
      const abs = path.join(baseDir, ...relPath.split("/"));
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, bytes);
    }
    const unusedAbs = path.join(baseDir, ...unusedPath.split("/"));
    fs.mkdirSync(path.dirname(unusedAbs), { recursive: true });
    fs.writeFileSync(unusedAbs, Buffer.from([1, 2, 3]));
    const base = buildBasePackFromRemakePack(pack);

    const referencedId = stableAssetId({ kind: "title-screen", path: "assets/graphics/title.png" });
    const referencedProject = makeProject(base, [
      layer("layer:remove-ref", "assets", [
        { id: "change:remove-ref", op: "remove", targetId: referencedId },
      ]),
    ]);
    expect(() =>
      assembleRemakePack({ base, project: referencedProject, baseDirAbs: baseDir }),
    ).toThrow(/still referenced/i);

    const unusedId = stableAssetId({ kind: "other", path: unusedPath });
    const removeProject = makeProject(base, [
      layer("layer:remove", "assets", [
        { id: "change:remove", op: "remove", targetId: unusedId },
      ]),
    ]);
    const assembled = assembleRemakePack({ base, project: removeProject, baseDirAbs: baseDir });
    expect(assembled.pack.assets.some((asset) => asset.path === unusedPath)).toBe(false);
    expect(assembled.files.has(unusedPath)).toBe(false);
    // Файл базы остался на месте (база неизменяема).
    expect(fs.existsSync(unusedAbs)).toBe(true);
  });

  it("применяет bindings/hooks и new-элементы data предупреждениями для не-representable типов", () => {
    const { base, baseDir } = writeBaseFixture();
    const project = makeProject(base, [
      layer("layer:bindings", "bindings", [
        {
          id: "change:binding-set",
          op: "set",
          targetId: "binding:player-sprite",
          binding: { kind: "entity", targetId: "entity:player", sourceId: "sprite:missile" },
        },
        {
          id: "change:binding-temp-set",
          op: "set",
          targetId: "binding:temp",
          binding: { kind: "scene", targetId: "scene:title" },
        },
        { id: "change:binding-temp-remove", op: "remove", targetId: "binding:temp" },
      ]),
      layer("layer:hooks", "hooks", [
        {
          id: "change:hook-set",
          op: "set",
          targetId: "hook:double-speed",
          hook: {
            name: "doubleSpeed",
            point: "frame:update",
            kind: "before",
            targetId: "function:readInput",
            handler: "export function onFrame(ctx) { ctx.speed *= 2; }",
          },
        },
        {
          id: "change:hook-temp",
          op: "set",
          targetId: "hook:temp",
          hook: { name: "tempHook", point: "frame:input", handler: "export function noop() {}" },
        },
        { id: "change:hook-temp-remove", op: "remove", targetId: "hook:temp" },
      ]),
      layer("layer:new", "new", [
        {
          id: "change:new-data",
          targetId: "new:data",
          item: {
            type: "data",
            definition: { targetId: "scene:title", op: "set", path: "title", value: "Via New Data" },
          },
        },
        {
          id: "change:new-entity",
          targetId: "entity:new-unit",
          item: { type: "entity", definition: {} },
        },
        {
          id: "change:new-hook",
          targetId: "hook:new-hook",
          item: { type: "hook", definition: {} },
        },
        {
          id: "change:new-mechanic",
          targetId: "mechanic:new",
          item: { type: "mechanic", definition: {} },
        },
        {
          id: "change:new-other",
          targetId: "other:new",
          item: { type: "other", definition: {} },
        },
      ]),
    ]);

    const assembled = assembleRemakePack({ base, project, baseDirAbs: baseDir });
    expect(assembled.pack.scenes.find((scene) => scene.id === "title")!.title).toBe("Via New Data");
    expect(assembled.pack.warnings.some((warning) => warning.includes("entity:new-unit"))).toBe(true);
    expect(assembled.pack.warnings.some((warning) => warning.includes("hook:new-hook"))).toBe(true);
    expect(assembled.pack.warnings.some((warning) => warning.includes("mechanic:new"))).toBe(true);
    expect(assembled.pack.warnings.some((warning) => warning.includes("other:new"))).toBe(true);
    expect(assembled.report.warnings.some((warning) => warning.includes("mechanic:new"))).toBe(true);
    expect(assembled.report.markup.bindings.map((binding) => binding.id)).toEqual([
      "binding:player-sprite",
    ]);
    expect(assembled.report.markup.hooks.map((hook) => hook.id)).toEqual(["hook:double-speed"]);
    const hook = assembled.report.markup.hooks[0]!;
    expect(hook.handler).toContain("ctx.speed *= 2");
  });

  it("применяет patches format=diff (unified diff), включая многохуковый, и отклоняет битый/мультифайловый diff", () => {
    const fixture = buildSyntheticRemakeFixture();
    const baseDir = path.join(ws.root, "base-diff");
    const logicPath = "assets/logic/read_input.ts";
    const original = "export function readInput() {\n  const a = 1;\n--old\n  return a;\n}\n";
    const logicAsset = {
      path: logicPath,
      kind: "logic" as const,
      mediaType: "text/plain" as const,
      bytes: Buffer.byteLength(original),
    };
    const pack = parseRemakePack({
      ...fixture.pack,
      logic: {
        ...fixture.pack.logic,
        functions: [
          {
            name: "readInput",
            address: "0x000200",
            endAddress: "0x00020E",
            asset: logicPath,
            signatures: [],
            warnings: [],
          },
        ],
      },
      assets: [...fixture.pack.assets, logicAsset],
    });
    for (const [relPath, bytes] of fixture.assets) {
      const abs = path.join(baseDir, ...relPath.split("/"));
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, bytes);
    }
    const logicAbs = path.join(baseDir, ...logicPath.split("/"));
    fs.mkdirSync(path.dirname(logicAbs), { recursive: true });
    fs.writeFileSync(logicAbs, original);
    const base = buildBasePackFromRemakePack(pack);

    const diff = [
      "--- a/read_input.ts",
      "+++ b/read_input.ts",
      "@@ -1,5 +1,4 @@",
      " export function readInput() {",
      "-  const a = 1;",
      "+  const a = 2;",
      "---old",
      "   return a;",
      " }",
      "",
    ].join("\n");
    const project = makeProject(base, [
      layer("layer:diff", "patches", [
        {
          id: "change:diff",
          targetId: "function:readInput",
          format: "diff",
          patch: diff,
        },
      ]),
    ]);
    const assembled = assembleRemakePack({ base, project, baseDirAbs: baseDir });
    const patched = assembled.files.get(logicPath)!.toString("utf-8");
    expect(patched).toBe("export function readInput() {\n  const a = 2;\n  return a;\n}\n");

    // Многохуковый diff применяется с учётом сдвига строк.
    const multiHunk = [
      "@@ -1,2 +1,2 @@",
      " export function readInput() {",
      "-  const a = 2;",
      "+  const a = 3;",
      "@@ -3,2 +3,2 @@",
      "-  return a;",
      "+  return a + 1;",
      " }",
      "",
    ].join("\n");
    const multiBaseDir = path.join(ws.root, "base-diff-multi");
    fs.mkdirSync(path.join(multiBaseDir, "assets", "logic"), { recursive: true });
    for (const [relPath, bytes] of fixture.assets) {
      const abs = path.join(multiBaseDir, ...relPath.split("/"));
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, bytes);
    }
    fs.writeFileSync(path.join(multiBaseDir, ...logicPath.split("/")), patched);
    const multiProject = makeProject(base, [
      layer("layer:diff-multi", "patches", [
        { id: "change:diff-multi", targetId: "function:readInput", format: "diff", patch: multiHunk },
      ]),
    ]);
    const multiAssembled = assembleRemakePack({
      base,
      project: multiProject,
      baseDirAbs: multiBaseDir,
    });
    expect(multiAssembled.files.get(logicPath)!.toString("utf-8")).toBe(
      "export function readInput() {\n  const a = 3;\n  return a + 1;\n}\n",
    );

    const badContext = [
      "@@ -1,2 +1,2 @@",
      " export function readInput() {",
      "-  const a = 99;",
      "+  const a = 4;",
      "",
    ].join("\n");
    const badProject = makeProject(base, [
      layer("layer:bad", "patches", [
        { id: "change:bad", targetId: "function:readInput", format: "diff", patch: badContext },
      ]),
    ]);
    expect(() =>
      assembleRemakePack({ base, project: badProject, baseDirAbs: baseDir }),
    ).toThrow(/context mismatch/i);

    const multiFile = [
      "--- a/one.ts",
      "+++ b/one.ts",
      "@@ -1,1 +1,1 @@",
      "-  return a;",
      "+  return b;",
      "--- a/two.ts",
      "+++ b/two.ts",
      "@@ -1,1 +1,1 @@",
      "-  x",
      "+  y",
      "",
    ].join("\n");
    const multiFileProject = makeProject(base, [
      layer("layer:multi", "patches", [
        { id: "change:multi", targetId: "function:readInput", format: "diff", patch: multiFile },
      ]),
    ]);
    expect(() =>
      assembleRemakePack({ base, project: multiFileProject, baseDirAbs: baseDir }),
    ).toThrow(/Multi-file unified diff/i);
  });

  it("создаёт открытую реализацию override с code для функции из разметки без logic.functions", () => {
    const fixture = buildSyntheticRemakeFixture();
    const baseDir = path.join(ws.root, "base-markup-fn");
    for (const [relPath, bytes] of fixture.assets) {
      const abs = path.join(baseDir, ...relPath.split("/"));
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, bytes);
    }
    const base = buildBasePackFromRemakePack(fixture.pack, {
      markup: {
        entities: [],
        functions: [
          {
            id: "function:newFn",
            key: "newFn",
            name: "newFn",
            address: "0x000300",
            endAddress: "0x00030A",
            implementation: "native",
            signatures: [],
          },
        ],
        bindings: [],
        hooks: [],
      },
    });
    const project = makeProject(base, [
      layer("layer:override-new", "overrides", [
        {
          id: "change:override-new",
          op: "replace",
          targetId: "function:newFn",
          override: { code: "export function newFn() { return 7; }" },
        },
      ]),
    ]);
    const assembled = assembleRemakePack({ base, project, baseDirAbs: baseDir });
    const fn = assembled.pack.logic.functions.find((entry) => entry.name === "newFn");
    expect(fn).toBeDefined();
    expect(fn!.asset).toBe("assets/logic/newFn.ts");
    expect(assembled.files.get("assets/logic/newFn.ts")!.toString()).toBe(
      "export function newFn() { return 7; }",
    );
  });

  it("отклоняет несовместимый проект и неразрешённые конфликты слоёв", () => {
    const { base, baseDir } = writeBaseFixture();
    const target = "scene:title";
    const conflictProject = makeProject(base, [
      layer("layer:a", "data", [
        { id: "change:a", op: "set", targetId: target, path: "title", value: "A" },
      ]),
      layer("layer:b", "data", [
        { id: "change:b", op: "set", targetId: target, path: "title", value: "B" },
      ]),
    ]);
    expect(() => assembleRemakePack({ base, project: conflictProject, baseDirAbs: baseDir })).toThrow(
      RemakeAssemblyError,
    );

    const resolved = makeProject(base, [
      layer("layer:a", "data", [
        { id: "change:a", op: "set", targetId: target, path: "title", value: "A" },
      ]),
      layer("layer:b", "data", [
        { id: "change:b", op: "set", targetId: target, path: "title", value: "B" },
      ]),
    ]);
    const lastWins = sealProject({
      ...resolved,
      conflictPolicy: { onConflict: "last-wins", resolutions: [] },
    });
    const assembled = assembleRemakePack({ base, project: lastWins, baseDirAbs: baseDir });
    expect(assembled.pack.scenes.find((scene) => scene.id === "title")!.title).toBe("B");
    expect(assembled.report.skippedChanges).toBe(1);

    const otherBase = buildBasePackFromRemakePack({
      ...buildSyntheticRemakeFixture().pack,
      warnings: ["other version"],
    });
    expect(() => assembleRemakePack({ base: otherBase, project: resolved, baseDirAbs: baseDir })).toThrow(
      /not compatible|rebase/i,
    );
    expect(parseBasePack(base).contentHash).toBe(base.contentHash);
  });
});
