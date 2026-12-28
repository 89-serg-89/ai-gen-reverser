// Этап 13.5: патчи открытой логики (function/open/asset-цели, TS/diff/text,
// проверка экспорта) и перебазирование Project на новую версию Base Pack
// (перенос целей, повторное применение diff со сдвигом строк, отчёт конфликтов).

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "child_process";
import * as fs from "fs";
import * as path from "path";
import {
  buildBasePackFromRemakePack,
  stableAssetId,
  type BasePack,
} from "@ai-gen-reverser/contracts/base-pack.js";
import {
  createProjectForBase,
  parseProjectJson,
  resolveProjectPlan,
  sealProject,
  type Project,
} from "@ai-gen-reverser/contracts/project.js";
import { parseRemakePack } from "@ai-gen-reverser/contracts/remake-pack.js";
import {
  applyUnifiedDiff,
  rebaseUnifiedDiff,
  resolvePatchTarget,
} from "@ai-gen-reverser/contracts/project-patches.js";
import {
  RemakeAssemblyError,
  assembleRemakePack,
} from "@ai-gen-reverser/builder/remake-assemble.js";
import {
  ProjectRebaseError,
  StudioProjectSession,
  openStudioProject,
  rebaseProjectToBase,
  rebaseProjectToBaseDetailed,
} from "@ai-gen-reverser/studio/project-session.js";
import { applyStudioProjectPreview } from "@ai-gen-reverser/studio/studio-preview.js";
import { buildSyntheticRemakeFixture } from "./helpers/remake-fixture.js";
import { makeTmpWorkspace } from "./helpers/fixture-rom.js";

let ws: ReturnType<typeof makeTmpWorkspace>;

const LOGIC_PATH = "assets/logic/read_input.ts";
const LOGIC_ID = stableAssetId({ kind: "logic", path: LOGIC_PATH });
const ORIGINAL_SOURCE = [
  "export function readInput(mem) {",
  "  const a = 1;",
  "  return a;",
  "}",
  "",
].join("\n");

function makeBase(
  name: string,
  source: string,
  options: {
    address?: string;
    warnings?: string[];
    contract?: Record<string, unknown>;
    endAddress?: string;
  } = {},
): { base: BasePack; dir: string } {
  const fixture = buildSyntheticRemakeFixture();
  const address = options.address ?? "0x000200";
  const endAddress = options.endAddress ?? "0x00020E";
  const logicAsset = {
    path: LOGIC_PATH,
    kind: "logic" as const,
    mediaType: "text/plain" as const,
    bytes: Buffer.byteLength(source),
  };
  const pack = parseRemakePack({
    ...fixture.pack,
    logic: {
      ...fixture.pack.logic,
      functions: [
        {
          name: "readInput",
          address,
          endAddress,
          asset: LOGIC_PATH,
          signatures: [],
          warnings: [],
        },
      ],
    },
    assets: [...fixture.pack.assets, logicAsset],
  });
  const base = buildBasePackFromRemakePack(pack, {
    ...(options.warnings !== undefined ? { warnings: options.warnings } : {}),
    ...(options.contract !== undefined
      ? {
          markupExtras: {
            functions: [
              {
                id: "function:readInput",
                key: "readInput",
                name: "readInput",
                address,
                endAddress,
                implementation: "open",
                signatures: [],
                contract: options.contract,
              },
            ],
          },
        }
      : {}),
  });
  const dir = path.join(ws.root, name);
  for (const [relPath, bytes] of fixture.assets) {
    const abs = path.join(dir, ...relPath.split("/"));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, bytes);
  }
  const logicAbs = path.join(dir, ...LOGIC_PATH.split("/"));
  fs.mkdirSync(path.dirname(logicAbs), { recursive: true });
  fs.writeFileSync(logicAbs, source);
  return { base, dir };
}

function makeProject(base: BasePack, layers: unknown[]): Project {
  return sealProject(
    createProjectForBase(base, {
      id: "project-13-5",
      name: "Patches and Rebase",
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

const DIFF_PATCH = [
  "@@ -1,4 +1,4 @@",
  " export function readInput(mem) {",
  "-  const a = 1;",
  "+  const a = 2;",
  "   return a;",
  " }",
  "",
].join("\n");

beforeEach(() => {
  ws = makeTmpWorkspace();
});

afterEach(() => {
  ws.cleanup();
});

describe("Этап 13.5: patches поверх открытой логики", () => {
  it("разрешает цели function/open/адрес/asset ID, name-подсказку и применяет TS/diff", () => {
    const { base, dir } = makeBase("base-targets", ORIGINAL_SOURCE);
    const tsPatch = "export function readInput(mem) { return 0x01; }";
    for (const targetId of [
      "function:readInput",
      "open:readInput",
      "function:0x000200",
      LOGIC_ID,
    ]) {
      const project = makeProject(base, [
        layer("layer:patch", "patches", [
          { id: "change:patch", targetId, format: "ts", patch: tsPatch },
        ]),
      ]);
      const assembled = assembleRemakePack({ base, project, baseDirAbs: dir });
      expect(assembled.files.get(LOGIC_PATH)!.toString("utf-8")).toBe(tsPatch);
    }

    // Подсказка name позволяет найти open-функцию при нестандартном targetId.
    const hinted = makeProject(base, [
      layer("layer:hint", "patches", [
        {
          id: "change:hint",
          targetId: "open:custom-key",
          name: "readInput",
          format: "ts",
          patch: tsPatch,
        },
      ]),
    ]);
    const hintAssembled = assembleRemakePack({ base, project: hinted, baseDirAbs: dir });
    expect(hintAssembled.files.get(LOGIC_PATH)!.toString("utf-8")).toBe(tsPatch);

    const diffProject = makeProject(base, [
      layer("layer:diff", "patches", [
        { id: "change:diff", targetId: "open:readInput", format: "diff", patch: DIFF_PATCH },
      ]),
    ]);
    const diffAssembled = assembleRemakePack({ base, project: diffProject, baseDirAbs: dir });
    expect(diffAssembled.files.get(LOGIC_PATH)!.toString("utf-8")).toBe(
      "export function readInput(mem) {\n  const a = 2;\n  return a;\n}\n",
    );

    expect(resolvePatchTarget(base, "open:readInput")).toMatchObject({
      kind: "function",
      assetPath: LOGIC_PATH,
      functionName: "readInput",
    });
  });

  it("отклоняет патч функции, который не экспортирует целевую функцию", () => {
    const { base, dir } = makeBase("base-export-check", ORIGINAL_SOURCE);
    const project = makeProject(base, [
      layer("layer:bad", "patches", [
        {
          id: "change:bad",
          targetId: "function:readInput",
          format: "ts",
          patch: "export const somethingElse = 1;",
        },
      ]),
    ]);
    expect(() => assembleRemakePack({ base, project, baseDirAbs: dir })).toThrow(RemakeAssemblyError);
    expect(() => assembleRemakePack({ base, project, baseDirAbs: dir })).toThrow(/does not export function 'readInput'/);
  });

  it("переписывает заголовки unified diff при relocate", () => {
    const shifted = `// new header\n${ORIGINAL_SOURCE}`;
    const rebased = rebaseUnifiedDiff(shifted, DIFF_PATCH);
    expect(rebased.relocated).toBe(true);
    expect(rebased.patch.split("\n")[0]).toBe("@@ -2,4 +2,4 @@");
    expect(rebased.text).toBe(`// new header\nexport function readInput(mem) {\n  const a = 2;\n  return a;\n}\n`);
    expect(applyUnifiedDiff(shifted, rebased.patch)).toBe(rebased.text);
  });

  it("корректно пересчитывает многохуковый diff и relocated-флаг, отклоняет relocate вставки без контекста", () => {
    const source = ["a", "b", "c", "d", "e", ""].join("\n");
    const multi = [
      "@@ -1,1 +1,2 @@",
      "-a",
      "+a1",
      "+a2",
      "@@ -3,1 +4,1 @@",
      "-c",
      "+c1",
      "",
    ].join("\n");
    const same = rebaseUnifiedDiff(source, multi);
    expect(same.relocated).toBe(false);
    expect(same.text).toBe("a1\na2\nb\nc1\nd\ne\n");
    expect(same.patch.split("\n")[0]).toBe("@@ -1,1 +1,2 @@");
    expect(same.patch.split("\n")[4]).toBe("@@ -3,1 +4,1 @@");
    expect(applyUnifiedDiff(source, same.patch)).toBe(same.text);

    const shifted = `// shift\n${source}`;
    const relocated = rebaseUnifiedDiff(shifted, multi);
    expect(relocated.relocated).toBe(true);
    expect(relocated.text).toBe("// shift\na1\na2\nb\nc1\nd\ne\n");
    expect(relocated.patch.split("\n")[0]).toBe("@@ -2,1 +2,2 @@");
    expect(relocated.patch.split("\n")[4]).toBe("@@ -4,1 +5,1 @@");
    expect(applyUnifiedDiff(shifted, relocated.patch)).toBe(relocated.text);

    const insertion = ["@@ -2,0 +3,1 @@", "+inserted", ""].join("\n");
    expect(() => rebaseUnifiedDiff(shifted, insertion)).toThrow(
      /insertion hunk.*cannot be relocated/i,
    );
    // Строгая сборка на исходной базе вставку по-прежнему применяет.
    // @@ -2,0 +3,1 @@ — вставка после строки 2 ('b'), перед 'c'.
    expect(applyUnifiedDiff(source, insertion)).toContain("a\nb\ninserted\nc");
  });

  it("Studio preview применяет патч открытой логики к байтам предпросмотра", () => {
    const { base, dir } = makeBase("base-preview", ORIGINAL_SOURCE);
    const project = makeProject(base, [
      layer("layer:patch", "patches", [
        {
          id: "change:patch",
          targetId: "open:readInput",
          format: "ts",
          patch: "export function readInput(mem) { return 0x2a; }",
        },
      ]),
    ]);
    const baseAssets = new Map<string, Buffer>();
    const walk = (current: string): void => {
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        const abs = path.join(current, entry.name);
        if (entry.isDirectory()) walk(abs);
        else {
          const rel = path.relative(dir, abs).split(path.sep).join("/");
          baseAssets.set(rel, fs.readFileSync(abs));
        }
      }
    };
    walk(dir);
    const preview = applyStudioProjectPreview({ base, project, baseAssets });
    expect(preview.assets.get(LOGIC_PATH)!.toString("utf-8")).toBe(
      "export function readInput(mem) { return 0x2a; }",
    );
    expect(
      preview.warnings.some((warning) => warning.includes("not applied by Studio preview")),
    ).toBe(false);
    // База не изменилась.
    expect(fs.readFileSync(path.join(dir, ...LOGIC_PATH.split("/")), "utf-8")).toBe(ORIGINAL_SOURCE);
  });
});

describe("Этап 13.5: перебазирование Project на новую Base Pack", () => {
  it("переприменяет diff-патч к сдвинутой открытой логике и сохраняет возможность строгой сборки", () => {
    const { base, dir } = makeBase("base-v1", ORIGINAL_SOURCE);
    const project = makeProject(base, [
      layer("layer:patch", "patches", [
        { id: "change:patch", targetId: "open:readInput", format: "diff", patch: DIFF_PATCH },
      ]),
    ]);
    const newSource = `// rebuilt base v2\n${ORIGINAL_SOURCE}`;
    const v2 = makeBase("base-v2", newSource, { warnings: ["base v2"] });
    expect(v2.base.contentHash).not.toBe(base.contentHash);

    const result = rebaseProjectToBaseDetailed(project, v2.base, {
      previousBase: base,
      newBaseDirAbs: v2.dir,
    });
    expect(result.report.ok).toBe(true);
    expect(result.report.unchanged).toBe(false);
    expect(result.report.patches).toEqual([
      expect.objectContaining({
        changeId: "change:patch",
        status: "reapplied",
        message: "relocated hunks",
      }),
    ]);
    expect(result.report.warnings.some((warning) => warning.includes("Rebased"))).toBe(true);
    expect(result.project.base.contentHash).toBe(v2.base.contentHash);
    expect(result.project.contentHash).not.toBe(project.contentHash);
    const patchLayer = result.project.layers.find((entry) => entry.kind === "patches")!;
    const patchChange = patchLayer.changes[0] as { patch: string };
    expect(patchChange.patch.split("\n")[0]).toBe("@@ -2,4 +2,4 @@");
    expect(result.project.warnings.some((warning) => warning.includes("Rebased"))).toBe(true);

    // Строгая сборка уже перебазированного проекта на новой базе проходит.
    const assembled = assembleRemakePack({
      base: v2.base,
      project: result.project,
      baseDirAbs: v2.dir,
    });
    expect(assembled.files.get(LOGIC_PATH)!.toString("utf-8")).toBe(
      "// rebuilt base v2\nexport function readInput(mem) {\n  const a = 2;\n  return a;\n}\n",
    );
  });

  it("переносит цель патча при смене адреса функции по данным previousBase", () => {
    const { base } = makeBase("base-addr-v1", ORIGINAL_SOURCE, { address: "0x000200" });
    const project = makeProject(base, [
      layer("layer:patch", "patches", [
        {
          id: "change:patch",
          targetId: "function:0x000200",
          format: "ts",
          patch: "export function readInput(mem) { return 0x7f; }",
        },
      ]),
    ]);
    const v2 = makeBase("base-addr-v2", ORIGINAL_SOURCE, {
      address: "0x000300",
      endAddress: "0x00030E",
      warnings: ["address moved"],
    });

    const result = rebaseProjectToBaseDetailed(project, v2.base, {
      previousBase: base,
      newBaseDirAbs: v2.dir,
    });
    expect(result.report.ok).toBe(true);
    expect(result.report.remappedTargets).toEqual([
      expect.objectContaining({
        layerId: "layer:patch",
        changeId: "change:patch",
        from: "function:0x000200",
        to: "function:readInput",
        reason: "address",
      }),
    ]);
    const change = result.project.layers[0]!.changes[0] as { targetId: string };
    expect(change.targetId).toBe("function:readInput");
    const assembled = assembleRemakePack({
      base: v2.base,
      project: result.project,
      baseDirAbs: v2.dir,
    });
    expect(assembled.files.get(LOGIC_PATH)!.toString("utf-8")).toContain("return 0x7f");
  });

  it("сообщает конфликт diff-патча и не теряет слой; onConflict=keep сохраняет конфликт в warnings", () => {
    const { base } = makeBase("base-conflict-v1", ORIGINAL_SOURCE);
    const project = makeProject(base, [
      layer("layer:patch", "patches", [
        { id: "change:patch", targetId: "open:readInput", format: "diff", patch: DIFF_PATCH },
      ]),
    ]);
    const v2 = makeBase(
      "base-conflict-v2",
      "export function readInput(mem) {\n  const a = 99;\n  return a;\n}\n",
      { warnings: ["conflicting change"] },
    );
    const result = rebaseProjectToBaseDetailed(project, v2.base, {
      previousBase: base,
      newBaseDirAbs: v2.dir,
    });
    expect(result.report.ok).toBe(false);
    expect(result.report.conflicts).toEqual([
      expect.objectContaining({
        layerId: "layer:patch",
        changeId: "change:patch",
        code: "patch-conflict",
      }),
    ]);
    expect(result.report.patches[0]).toMatchObject({ status: "conflict" });
    expect(result.project.layers).toHaveLength(1);

    expect(() =>
      rebaseProjectToBase(project, v2.base, {
        previousBase: base,
        newBaseDirAbs: v2.dir,
      }),
    ).toThrow(ProjectRebaseError);

    const kept = rebaseProjectToBase(project, v2.base, {
      previousBase: base,
      newBaseDirAbs: v2.dir,
      onConflict: "keep",
    });
    expect(kept.base.contentHash).toBe(v2.base.contentHash);
    expect(kept.warnings.some((warning) => warning.includes("Rebase conflicts: 1"))).toBe(true);
    // Конфликтный слой и его change сохранены для ручного разрешения.
    expect(kept.layers[0]!.changes).toHaveLength(1);
  });

  it("находит отсутствующие цели и несовместимый контракт override в отчёте", () => {
    const { base } = makeBase("base-contract-v1", ORIGINAL_SOURCE);
    const project = makeProject(base, [
      layer("layer:patch-missing", "patches", [
        {
          id: "change:missing",
          targetId: "open:removedFn",
          format: "ts",
          patch: "export function removedFn() { return 1; }",
        },
      ]),
      layer("layer:override", "overrides", [
        {
          id: "change:override",
          targetId: "function:readInput",
          op: "replace",
          override: {
            code: "export function readInput() { return 1; }",
            contract: { inputs: [] },
          },
        },
      ]),
    ]);
    const v2 = makeBase("base-contract-v2", ORIGINAL_SOURCE, {
      warnings: ["contract tightened"],
      contract: { inputs: ["mem"] },
    });
    expect(v2.base.markup.functions.find((fn) => fn.id === "function:readInput")?.contract).toMatchObject({
      inputs: ["mem"],
    });
    const result = rebaseProjectToBaseDetailed(project, v2.base, {
      previousBase: base,
      newBaseDirAbs: v2.dir,
    });
    expect(result.report.ok).toBe(false);
    expect(result.report.conflicts.map((conflict) => conflict.code).sort()).toEqual([
      "contract-mismatch",
      "missing-target",
    ]);
    const contractConflict = result.report.conflicts.find((conflict) => conflict.code === "contract-mismatch")!;
    expect(contractConflict.layerId).toBe("layer:override");
    expect(contractConflict.message).toContain("missing base input 'mem'");
  });

  it("идемпотентен на той же базе, отклоняет чужую игру и поддерживает StudioProjectSession.rebase", () => {
    const { base, dir } = makeBase("base-same", ORIGINAL_SOURCE);
    const project = makeProject(base, [
      layer("layer:patch", "patches", [
        { id: "change:patch", targetId: "open:readInput", format: "ts", patch: ORIGINAL_SOURCE },
      ]),
    ]);
    const same = rebaseProjectToBaseDetailed(project, base, { newBaseDirAbs: dir });
    expect(same.report.unchanged).toBe(true);
    expect(same.report.ok).toBe(true);
    expect(same.project.contentHash).toBe(project.contentHash);

    const otherGamePack = parseRemakePack({ ...base.remake, game: "other" });
    const otherBase = buildBasePackFromRemakePack(otherGamePack);
    expect(() => rebaseProjectToBase(project, otherBase)).toThrow(/game/i);

    const session = openStudioProject(base, project);
    expect(session).toBeInstanceOf(StudioProjectSession);
    const v2 = makeBase("base-session-v2", ORIGINAL_SOURCE, { warnings: ["session v2"] });
    const rebased = session.rebase(v2.base, { newBaseDirAbs: v2.dir });
    expect(rebased.base.contentHash).toBe(v2.base.contentHash);
    expect(session.base.contentHash).toBe(v2.base.contentHash);
    expect(rebased.layers).toHaveLength(1);
    expect(rebased.warnings.some((warning) => warning.includes("Rebased"))).toBe(true);
  });

  it("переносит conflictPolicy.resolutions при remap цели и сообщает новые конфликты слоёв", () => {
    const { base } = makeBase("base-resolve-v1", ORIGINAL_SOURCE, { address: "0x000200" });
    const resolvedProject = makeProject(base, [
      layer("layer:patch-a", "patches", [
        {
          id: "change:a",
          targetId: "function:0x000200",
          format: "ts",
          patch: "export function readInput(mem) { return 1; }",
        },
      ]),
      layer("layer:patch-b", "patches", [
        {
          id: "change:b",
          targetId: "function:0x000200",
          format: "ts",
          patch: "export function readInput(mem) { return 2; }",
        },
      ]),
    ]);
    const v2 = makeBase("base-resolve-v2", ORIGINAL_SOURCE, {
      address: "0x000300",
      endAddress: "0x00030E",
      warnings: ["moved function"],
    });
    const withResolution = sealProject({
      ...resolvedProject,
      conflictPolicy: {
        onConflict: "error",
        resolutions: [
          {
            id: "resolution:patch",
            targetId: "function:0x000200",
            kind: "patches",
            layerId: "layer:patch-b",
          },
        ],
      },
    });
    const result = rebaseProjectToBaseDetailed(withResolution, v2.base, {
      previousBase: base,
      newBaseDirAbs: v2.dir,
    });
    expect(result.report.ok).toBe(true);
    expect(result.project.conflictPolicy.resolutions).toEqual([
      expect.objectContaining({
        id: "resolution:patch",
        targetId: "function:readInput",
        layerId: "layer:patch-b",
      }),
    ]);
    const assembled = assembleRemakePack({
      base: v2.base,
      project: result.project,
      baseDirAbs: v2.dir,
    });
    expect(assembled.files.get(LOGIC_PATH)!.toString("utf-8")).toBe(
      "export function readInput(mem) { return 2; }",
    );

    // Два разных старых targetId сливаются в один после remap → новый конфликт слоёв.
    const mergedProject = makeProject(base, [
      layer("layer:patch-a", "patches", [
        {
          id: "change:a",
          targetId: "function:0x000200",
          format: "ts",
          patch: "export function readInput(mem) { return 1; }",
        },
      ]),
      layer("layer:patch-b", "patches", [
        {
          id: "change:b",
          targetId: "function:readInput",
          format: "ts",
          patch: "export function readInput(mem) { return 2; }",
        },
      ]),
    ]);
    expect(resolveProjectPlan(mergedProject).conflicts).toEqual([]);
    const merged = rebaseProjectToBaseDetailed(mergedProject, v2.base, {
      previousBase: base,
      newBaseDirAbs: v2.dir,
    });
    expect(merged.report.ok).toBe(false);
    expect(merged.report.conflicts).toEqual([
      expect.objectContaining({
        code: "layer-conflict",
        layerKind: "patches",
        targetId: "function:readInput",
      }),
    ]);
    expect(() =>
      rebaseProjectToBase(mergedProject, v2.base, {
        previousBase: base,
        newBaseDirAbs: v2.dir,
      }),
    ).toThrow(ProjectRebaseError);
  });

  it("переносит override.asset/hook.asset при переименовании ассета и сообщает об отсутствующих", () => {
    const { base } = makeBase("base-asset-refs-v1", ORIGINAL_SOURCE);
    const logicAssetId = stableAssetId({ kind: "logic", path: LOGIC_PATH });
    const titleAssetId = stableAssetId({ kind: "title-screen", path: "assets/graphics/title.png" });
    const renamedPath = "assets/logic/read_input_v2.ts";
    const renamedTitlePath = "assets/graphics/title_v2.png";
    const project = makeProject(base, [
      layer("layer:assets", "assets", [
        {
          id: "change:rename-logic",
          targetId: logicAssetId,
          op: "replace",
          asset: { path: renamedPath },
        },
        {
          id: "change:rename-title",
          targetId: titleAssetId,
          op: "replace",
          asset: { path: renamedTitlePath },
        },
      ]),
      layer("layer:override", "overrides", [
        {
          id: "change:override",
          targetId: "function:readInput",
          op: "replace",
          override: { asset: LOGIC_PATH },
        },
      ]),
      layer("layer:hooks", "hooks", [
        {
          id: "change:hook",
          targetId: "hook:asset-hook",
          op: "set",
          hook: {
            name: "assetHook",
            point: "frame:before",
            kind: "before",
            asset: "assets/graphics/title.png",
          },
        },
      ]),
    ]);
    const v2 = makeBase("base-asset-refs-v2", ORIGINAL_SOURCE, { warnings: ["new base"] });
    const result = rebaseProjectToBaseDetailed(project, v2.base, {
      previousBase: base,
      newBaseDirAbs: v2.dir,
    });
    expect(result.report.ok).toBe(true);
    const overrideChange = result.project.layers.find((entry) => entry.kind === "overrides")!
      .changes[0] as { override: { asset?: string } };
    expect(overrideChange.override.asset).toBe(renamedPath);
    const hookChange = result.project.layers.find((entry) => entry.kind === "hooks")!
      .changes[0] as { hook: { asset?: string } };
    expect(hookChange.hook.asset).toBe(renamedTitlePath);
    expect(result.report.remappedTargets.map((entry) => entry.to)).toEqual(
      expect.arrayContaining([renamedPath, renamedTitlePath]),
    );
    const assembled = assembleRemakePack({
      base: v2.base,
      project: result.project,
      baseDirAbs: v2.dir,
    });
    expect(assembled.files.has(renamedPath)).toBe(true);
    expect(assembled.files.has(renamedTitlePath)).toBe(true);

    const missingProject = makeProject(base, [
      layer("layer:override", "overrides", [
        {
          id: "change:override-missing",
          targetId: "function:readInput",
          op: "replace",
          override: { asset: "assets/logic/missing.ts" },
        },
      ]),
      layer("layer:hooks", "hooks", [
        {
          id: "change:hook-missing",
          targetId: "hook:missing-asset",
          op: "set",
          hook: {
            name: "missingAssetHook",
            point: "frame:before",
            kind: "before",
            asset: "assets/missing_hook.ts",
          },
        },
      ]),
    ]);
    const missing = rebaseProjectToBaseDetailed(missingProject, v2.base, {
      previousBase: base,
      newBaseDirAbs: v2.dir,
    });
    expect(missing.report.ok).toBe(false);
    expect(missing.report.conflicts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ layerId: "layer:override", code: "missing-target" }),
        expect.objectContaining({ layerId: "layer:hooks", code: "missing-target" }),
      ]),
    );

    // Hook может ссылаться на ассет, создаваемый слоем new (валидируется после new).
    const newHookPath = "assets/hooks/new_hook.ts";
    const newHookSource = "export function onFrame() { return 1; }";
    const hookFromNewAsset = makeProject(base, [
      layer("layer:new-asset", "new", [
        {
          id: "change:new-hook-asset",
          targetId: "asset:new-hook-asset",
          item: {
            type: "asset",
            definition: {
              path: newHookPath,
              kind: "other",
              mediaType: "text/plain",
              dataBase64: Buffer.from(newHookSource, "utf-8").toString("base64"),
            },
          },
        },
      ]),
      layer("layer:hook-new", "hooks", [
        {
          id: "change:hook-new",
          targetId: "hook:new-asset-hook",
          op: "set",
          hook: {
            name: "newAssetHook",
            point: "frame:before",
            kind: "before",
            asset: newHookPath,
          },
        },
      ]),
    ]);
    const newHookResult = rebaseProjectToBaseDetailed(hookFromNewAsset, v2.base, {
      previousBase: base,
      newBaseDirAbs: v2.dir,
    });
    expect(newHookResult.report.ok).toBe(true);
    const assembledWithHook = assembleRemakePack({
      base: v2.base,
      project: newHookResult.project,
      baseDirAbs: v2.dir,
    });
    expect(assembledWithHook.files.get(newHookPath)!.toString("utf-8")).toBe(newHookSource);
    expect(assembledWithHook.pack.mods?.hooks.some((hook) => hook.asset === newHookPath)).toBe(true);
  });

  it("валидирует data/assets/bindings/hooks и помечает skipped/invalid-patch без каталога новой базы", () => {
    const { base } = makeBase("base-validation-v1", ORIGINAL_SOURCE);
    const validProject = makeProject(base, [
      layer("layer:data", "data", [
        {
          id: "change:data-scene",
          targetId: "scene:title",
          op: "set",
          path: "title",
          value: "Rebased Title",
        },
      ]),
      layer("layer:bindings", "bindings", [
        {
          id: "change:binding",
          targetId: "binding:player-sprite",
          op: "set",
          binding: { kind: "entity", targetId: "entity:player", sourceId: "sprite:missile" },
        },
      ]),
      layer("layer:hooks-handler", "hooks", [
        {
          id: "change:hook-handler",
          targetId: "hook:double-speed",
          op: "set",
          hook: {
            name: "doubleSpeed",
            point: "frame:after",
            kind: "after",
            handler: "export function onFrame(ctx) { ctx.setVariable('speed', 2); }",
          },
        },
      ]),
      layer("layer:assets-valid", "assets", [
        {
          id: "change:asset-valid",
          targetId: stableAssetId({ kind: "palette", path: "assets/graphics/palette.json" }),
          op: "replace",
          asset: { path: "assets/graphics/palette_v2.json" },
        },
      ]),
    ]);
    const v2 = makeBase("base-validation-v2", ORIGINAL_SOURCE, { warnings: ["validation v2"] });
    const validResult = rebaseProjectToBaseDetailed(validProject, v2.base, {
      previousBase: base,
      newBaseDirAbs: v2.dir,
    });
    expect(validResult.report.ok).toBe(true);

    const invalidProject = makeProject(base, [
      layer("layer:data-missing", "data", [
        {
          id: "change:scene-missing",
          targetId: "scene:missing",
          op: "set",
          path: "title",
          value: "Nope",
        },
        {
          id: "change:entity-missing",
          targetId: "entity:missing",
          op: "set",
          path: "x",
          value: 1,
        },
        {
          id: "change:data-missing",
          targetId: "data:missing",
          op: "set",
          path: "x",
          value: 1,
        },
        {
          id: "change:kind-unknown",
          targetId: "mystery:value",
          op: "set",
          path: "x",
          value: 1,
        },
      ]),
      layer("layer:assets-missing", "assets", [
        {
          id: "change:asset-missing",
          targetId: "asset:title-screen:missing.png",
          op: "replace",
          asset: { path: "assets/graphics/missing.png" },
        },
      ]),
      layer("layer:bindings-missing", "bindings", [
        {
          id: "change:binding-missing",
          targetId: "binding:broken",
          op: "set",
          binding: { kind: "sprite", targetId: "sprite:missile", sourceId: "sprite:ghost" },
        },
      ]),
      layer("layer:hooks-missing", "hooks", [
        {
          id: "change:hook-missing",
          targetId: "hook:broken",
          op: "set",
          hook: {
            name: "brokenHook",
            point: "frame:before",
            kind: "before",
            asset: "assets/hooks/missing.ts",
          },
        },
      ]),
    ]);
    const invalid = rebaseProjectToBaseDetailed(invalidProject, v2.base, {
      previousBase: base,
      newBaseDirAbs: v2.dir,
    });
    expect(invalid.report.ok).toBe(false);
    expect(
      [...new Set(invalid.report.conflicts.map((conflict) => conflict.layerId))].sort(),
    ).toEqual([
      "layer:assets-missing",
      "layer:bindings-missing",
      "layer:data-missing",
      "layer:hooks-missing",
    ]);
    expect(invalid.report.conflicts.every((conflict) => conflict.code === "missing-target")).toBe(true);
    expect(invalid.report.conflicts.filter((conflict) => conflict.layerId === "layer:data-missing")).toHaveLength(4);

    // Без newBaseDirAbs патчи не переприменяются: skipped + warning, без конфликта.
    const patchProject = makeProject(base, [
      layer("layer:patch", "patches", [
        { id: "change:patch", targetId: "open:readInput", format: "diff", patch: DIFF_PATCH },
      ]),
    ]);
    const skipped = rebaseProjectToBaseDetailed(patchProject, v2.base, { previousBase: base });
    expect(skipped.report.ok).toBe(true);
    expect(skipped.report.patches[0]).toEqual(
      expect.objectContaining({ status: "skipped" }),
    );
    expect(skipped.report.warnings.some((warning) => warning.includes("newBaseDirAbs"))).toBe(true);
    // Несуществующий каталог новой базы — тоже skipped, а не missing-target.
    const skippedMissingDir = rebaseProjectToBaseDetailed(patchProject, v2.base, {
      previousBase: base,
      newBaseDirAbs: path.join(ws.root, "no-such-base-dir"),
    });
    expect(skippedMissingDir.report.ok).toBe(true);
    expect(skippedMissingDir.report.patches[0]).toEqual(
      expect.objectContaining({ status: "skipped" }),
    );

    // TS-патч, теряющий экспорт функции, — invalid-patch.
    const invalidPatchProject = makeProject(base, [
      layer("layer:patch", "patches", [
        {
          id: "change:bad-patch",
          targetId: "open:readInput",
          format: "ts",
          patch: "export const notReadInput = 1;",
        },
      ]),
    ]);
    const invalidPatch = rebaseProjectToBaseDetailed(invalidPatchProject, v2.base, {
      previousBase: base,
      newBaseDirAbs: v2.dir,
    });
    expect(invalidPatch.report.ok).toBe(false);
    expect(invalidPatch.report.conflicts).toEqual([
      expect.objectContaining({ code: "invalid-patch", layerId: "layer:patch" }),
    ]);
  });

  it("Studio preview применяет патч после переименования логического ассета слоем assets", () => {
    const { base, dir } = makeBase("base-preview-rename", ORIGINAL_SOURCE);
    const renamedPath = "assets/logic/read_input_renamed.ts";
    const project = makeProject(base, [
      layer("layer:assets", "assets", [
        {
          id: "change:rename",
          targetId: LOGIC_ID,
          op: "replace",
          asset: { path: renamedPath },
        },
      ]),
      layer("layer:patch", "patches", [
        {
          id: "change:patch",
          targetId: "open:readInput",
          format: "ts",
          patch: "export function readInput(mem) { return 0x2a; }",
        },
      ]),
    ]);
    const baseAssets = new Map<string, Buffer>();
    const walk = (current: string): void => {
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        const abs = path.join(current, entry.name);
        if (entry.isDirectory()) walk(abs);
        else {
          const rel = path.relative(dir, abs).split(path.sep).join("/");
          baseAssets.set(rel, fs.readFileSync(abs));
        }
      }
    };
    walk(dir);
    const preview = applyStudioProjectPreview({ base, project, baseAssets });
    expect(preview.assets.get(renamedPath)!.toString("utf-8")).toBe(
      "export function readInput(mem) { return 0x2a; }",
    );
  });
});

describe("Этап 13.5: CLI rebase-project", () => {
  const repoRoot = process.cwd();
  const distEntry = path.join(repoRoot, "dist", "index.js");

  function copyDir(source: string, target: string): void {
    if (fs.existsSync(target)) fs.rmSync(target, { recursive: true, force: true });
    fs.mkdirSync(target, { recursive: true });
    for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
      const src = path.join(source, entry.name);
      const dst = path.join(target, entry.name);
      if (entry.isDirectory()) copyDir(src, dst);
      else fs.copyFileSync(src, dst);
    }
  }

  it("перебазирует проект, печатает отчёт, поддерживает --dry-run и код 1 при конфликте", () => {
    const oldBaseData = makeBase("cli-old", ORIGINAL_SOURCE);
    const newBaseData = makeBase("cli-new", `// new base\n${ORIGINAL_SOURCE}`, {
      warnings: ["cli new base"],
    });
    const project = makeProject(oldBaseData.base, [
      layer("layer:patch", "patches", [
        {
          id: "change:patch",
          targetId: "open:readInput",
          format: "diff",
          patch: DIFF_PATCH,
        },
      ]),
    ]);
    // Текущая база в extracted — новая, проект ещё привязан к старой.
    const baseTarget = path.join(ws.root, "extracted", "testgame", "remake", "base");
    copyDir(newBaseData.dir, baseTarget);
    fs.writeFileSync(
      path.join(baseTarget, "base.json"),
      `${JSON.stringify(newBaseData.base, null, 2)}\n`,
      "utf-8",
    );
    const projectPath = path.join(ws.root, "extracted", "testgame", "remake", "project.json");
    fs.writeFileSync(projectPath, `${JSON.stringify(project, null, 2)}\n`, "utf-8");
    const env = { ...process.env, WORKSPACE_PATH: ws.root };

    const dryRun = spawnSync(process.execPath, [distEntry, "rebase-project", "testgame", "--dry-run"], {
      cwd: repoRoot,
      env,
      encoding: "utf-8",
    });
    expect(dryRun.status).toBe(0);
    expect(dryRun.stdout).toContain("Rebase dry run completed");
    expect(parseProjectJson(fs.readFileSync(projectPath, "utf-8")).base.contentHash).toBe(
      oldBaseData.base.contentHash,
    );

    const run = spawnSync(process.execPath, [distEntry, "rebase-project", "testgame"], {
      cwd: repoRoot,
      env,
      encoding: "utf-8",
    });
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("Rebase completed");
    expect(run.stdout).toContain("Patch: layer:patch/change:patch reapplied");
    const saved = parseProjectJson(fs.readFileSync(projectPath, "utf-8"));
    expect(saved.base.contentHash).toBe(newBaseData.base.contentHash);
    expect((saved.layers[0]!.changes[0] as { patch: string }).patch.split("\n")[0]).toBe(
      "@@ -2,4 +2,4 @@",
    );

    // Конфликт: отсутствующая цель → код 1, project.json не меняется.
    const conflictProject = makeProject(newBaseData.base, [
      layer("layer:missing", "patches", [
        {
          id: "change:missing",
          targetId: "open:ghost",
          format: "ts",
          patch: "export function ghost() { return 1; }",
        },
      ]),
    ]);
    const conflictGameBase = path.join(ws.root, "extracted", "conflict", "remake", "base");
    copyDir(newBaseData.dir, conflictGameBase);
    fs.writeFileSync(
      path.join(conflictGameBase, "base.json"),
      `${JSON.stringify(oldBaseData.base, null, 2)}\n`,
      "utf-8",
    );
    const conflictProjectPath = path.join(ws.root, "extracted", "conflict", "remake", "project.json");
    const conflictBefore = `${JSON.stringify(conflictProject, null, 2)}\n`;
    fs.writeFileSync(conflictProjectPath, conflictBefore, "utf-8");
    const conflict = spawnSync(process.execPath, [distEntry, "rebase-project", "conflict"], {
      cwd: repoRoot,
      env,
      encoding: "utf-8",
    });
    expect(conflict.status).toBe(1);
    expect(conflict.stderr).toContain("Conflict:");
    expect(fs.readFileSync(conflictProjectPath, "utf-8")).toBe(conflictBefore);
  });
});
