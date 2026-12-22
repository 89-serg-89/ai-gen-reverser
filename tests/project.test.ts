// Этап 8.3: Project — слои правок поверх Base Pack, версии, происхождение,
// порядок применения и разрешение конфликтов.

import { describe, expect, it } from "vitest";
import {
  BASE_PACK_SCHEMA_VERSION,
  buildBasePackFromRemakePack,
  stableAssetId,
  type BasePack,
} from "@ai-gen-reverser/contracts/base-pack.js";
import {
  PROJECT_LAYER_APPLY_ORDER,
  PROJECT_SCHEMA_VERSION,
  ProjectValidationError,
  checkProjectBase,
  createProjectForBase,
  parseProject,
  parseProjectJson,
  projectLayerKindRank,
  resolveProjectPlan,
  sealProject,
  sortProjectLayers,
  validateProject,
  verifyProjectHashes,
  type Project,
  type ProjectProvenance,
} from "@ai-gen-reverser/contracts/project.js";
import { buildSyntheticRemakeFixture } from "./helpers/remake-fixture.js";

const base: BasePack = buildBasePackFromRemakePack(buildSyntheticRemakeFixture().pack);
const firstAsset = base.assets[0];
const firstAssetId = firstAsset.id;

function provenance(extra: Partial<ProjectProvenance> = {}): ProjectProvenance {
  return {
    source: "manual",
    tool: "studio",
    author: "tester",
    baseContentHash: base.contentHash,
    ...extra,
  };
}

function layer(
  id: string,
  kind: string,
  changes: unknown[],
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    kind,
    name: `Layer ${id}`,
    version: "1.0.0",
    provenance: provenance(),
    contentHash: "0".repeat(64),
    changes,
    ...extra,
  };
}

function buildFullProject(): Project {
  const layers = [
    layer("layer:assets", "assets", [
      {
        id: "change:asset-title",
        op: "replace",
        targetId: firstAssetId,
        asset: { path: "assets/graphics/title.png", mediaType: "image/png", dataBase64: "AAAA" },
      },
      {
        id: "change:asset-remove",
        op: "remove",
        targetId: stableAssetId({ kind: "other", path: "assets/old.bin" }),
      },
    ]),
    layer("layer:data", "data", [
      {
        id: "change:data-stats",
        op: "patch",
        targetId: "entity:raider",
        path: "stats",
        value: { hp: 20, speed: 2 },
      },
      { id: "change:data-clear", op: "delete", targetId: "data:table", path: "old" },
    ]),
    layer("layer:bindings", "bindings", [
      {
        id: "change:binding-player",
        op: "set",
        targetId: "binding:player-sprite",
        binding: { kind: "entity", targetId: "entity:player", sourceId: "sprite:missile" },
      },
    ]),
    layer("layer:hooks", "hooks", [
      {
        id: "change:hook-speed",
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
    ]),
    layer("layer:overrides", "overrides", [
      {
        id: "change:override-read-input",
        op: "replace",
        targetId: "function:readInput",
        override: {
          code: "export function readInput(mem) { return 0; }",
          contract: { inputs: ["memory"], outputs: ["mask"], preservesMemory: true },
        },
      },
    ]),
    layer("layer:patches", "patches", [
      {
        id: "change:patch-read-input",
        targetId: "function:readInput",
        format: "ts",
        patch: "return mem.read8(0xA10003) ^ 0xff;",
      },
    ]),
    layer("layer:new", "new", [
      {
        id: "change:new-scene",
        targetId: "scene:bonus",
        item: { type: "scene", definition: { kind: "level", title: "Bonus" } },
      },
    ]),
  ];
  return createProjectForBase(base, {
    id: "dune-mods",
    name: "Dune Mods",
    version: "1.2.0",
    provenance: provenance({ source: "template" }),
    layers,
    conflictPolicy: {
      onConflict: "error",
      resolutions: [
        {
          id: "resolution:read-input",
          targetId: "function:readInput",
          layerId: "layer:overrides",
        },
      ],
    },
  });
}

describe("Этап 8.3: Project schema", () => {
  it("создаёт пустой проект, привязанный к Base Pack, с версиями и происхождением", () => {
    const project = createProjectForBase(base, {
      id: "empty",
      name: "Empty Project",
      provenance: { source: "manual" },
    });
    expect(project.schemaVersion).toBe(PROJECT_SCHEMA_VERSION);
    expect(project.game).toBe(base.game);
    expect(project.version).toBe("1.0.0");
    expect(project.base).toEqual({
      schemaVersion: BASE_PACK_SCHEMA_VERSION,
      game: base.game,
      contentHash: base.contentHash,
      ...(base.title !== undefined ? { title: base.title } : {}),
    });
    expect(project.layers).toEqual([]);
    expect(project.conflictPolicy).toEqual({ onConflict: "error", resolutions: [] });
    expect(project.warnings).toEqual([]);
    expect(project.contentHash).toMatch(/^[0-9a-f]{64}$/);
    expect(parseProject(project)).toEqual(project);
    expect(validateProject(project).success).toBe(true);
  });

  it("принимает все семь видов слоёв, заполняет defaults и считает contentHash", () => {
    const project = buildFullProject();
    expect(project.layers.map((l) => l.kind)).toEqual([
      "assets",
      "data",
      "bindings",
      "hooks",
      "overrides",
      "patches",
      "new",
    ]);
    for (const l of project.layers) {
      expect(l.enabled).toBe(true);
      expect(l.order).toBe(0);
      expect(l.version).toBe("1.0.0");
      expect(l.contentHash).toMatch(/^[0-9a-f]{64}$/);
      expect(l.provenance.baseContentHash).toBe(base.contentHash);
    }
    const hooksLayer = project.layers.find((l) => l.kind === "hooks");
    const hookChange = hooksLayer?.kind === "hooks" ? hooksLayer.changes[0] : undefined;
    expect(hookChange?.op === "set" ? hookChange.hook.kind : undefined).toBe("before");
    expect(hookChange?.targetId).toBe("hook:double-speed");
    const patchLayer = project.layers.find((l) => l.kind === "patches");
    expect(patchLayer?.kind === "patches" && patchLayer.changes[0].format).toBe("ts");
    expect(verifyProjectHashes(project)).toEqual([]);
    expect(parseProjectJson(JSON.stringify(project))).toEqual(project);
  });

  it("sealProject идемпотентен, детерминирован и пересчитывает хеши после правки", () => {
    const project = buildFullProject();
    const resealed = sealProject(JSON.parse(JSON.stringify(project)));
    expect(resealed.contentHash).toBe(project.contentHash);
    expect(verifyProjectHashes(resealed)).toEqual([]);

    const raw = JSON.parse(JSON.stringify(project));
    // Убираем hash у слоя: seal должен восстановить тот же самый hash.
    delete raw.layers[0].contentHash;
    const restored = sealProject(raw);
    expect(restored.layers[0].contentHash).toBe(project.layers[0].contentHash);
    expect(restored.contentHash).toBe(project.contentHash);

    const edited = JSON.parse(JSON.stringify(project));
    edited.layers[0].changes[0].asset.path = "assets/graphics/title2.png";
    const sealedEdited = sealProject(edited);
    expect(sealedEdited.contentHash).not.toBe(project.contentHash);
    expect(sealedEdited.layers[0].contentHash).not.toBe(project.layers[0].contentHash);
    expect(sealedEdited.layers[1].contentHash).toBe(project.layers[1].contentHash);
  });

  it("обнаруживает подмену contentHash слоя и верхнего уровня", () => {
    const tamperedLayer = JSON.parse(JSON.stringify(buildFullProject()));
    tamperedLayer.layers[0].name = "Tampered";
    expect(validateProject(tamperedLayer).success).toBe(false);
    expect(verifyProjectHashes(tamperedLayer)[0]).toContain("layers[0].contentHash");

    const tamperedTop = JSON.parse(JSON.stringify(buildFullProject()));
    tamperedTop.version = "9.9.9";
    const result = validateProject(tamperedTop);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.errors[0]).toContain("contentHash: content hash mismatch");
    expect(() => parseProject(tamperedTop)).toThrow(ProjectValidationError);
  });

  it("отклоняет несовпадение игры базы, дубликаты, небезопасные пути и неверные поля", () => {
    const wrongGame = JSON.parse(JSON.stringify(buildFullProject()));
    wrongGame.game = "sonic";
    const wrongGameResult = validateProject(wrongGame);
    expect(wrongGameResult.success).toBe(false);
    if (!wrongGameResult.success) expect(wrongGameResult.errors.join("\n")).toContain("base.game");

    // createProjectForBase вызывает sealProject → parseProject и обязан упасть на дубликате слоя.
    expect(() =>
      createProjectForBase(base, {
        id: "dup",
        name: "Dup",
        provenance: provenance(),
        layers: [
          layer("layer:same", "data", [{ id: "change:a", op: "delete", targetId: "entity:a" }]),
          layer("layer:same", "assets", [{ id: "change:b", op: "remove", targetId: firstAssetId }]),
        ],
      }),
    ).toThrow(ProjectValidationError);
  });

  it("сообщает об ошибках валидации конкретных слоёв и изменений", () => {
    const cases: Array<{ mutate: (project: Record<string, any>) => void; expected: string }> = [
      {
        mutate: (p) => {
          p.layers = [
            layer("layer:dup", "data", [{ id: "change:a", op: "delete", targetId: "entity:a" }]),
            layer("layer:dup", "assets", [{ id: "change:b", op: "remove", targetId: firstAssetId }]),
          ];
          p.conflictPolicy = { onConflict: "error", resolutions: [] };
        },
        expected: "duplicate layer id",
      },
      {
        mutate: (p) => {
          p.layers[0].changes = [
            { id: "change:dup", op: "remove", targetId: firstAssetId },
            { id: "change:dup", op: "replace", targetId: firstAssetId, asset: { path: "assets/x.png" } },
          ];
          p.conflictPolicy = { onConflict: "error", resolutions: [] };
        },
        expected: "duplicate change id",
      },
      {
        mutate: (p) => {
          p.layers = [
            layer("layer:new", "new", [
              {
                id: "change:new1",
                targetId: "scene:bonus",
                item: { type: "scene", definition: {} },
              },
              {
                id: "change:new2",
                targetId: "scene:bonus",
                item: { type: "scene", definition: {} },
              },
            ]),
          ];
          p.conflictPolicy = { onConflict: "error", resolutions: [] };
        },
        expected: "duplicate new item id",
      },
      {
        mutate: (p) => {
          p.layers = [
            layer("layer:assets", "assets", [
              { id: "change:unsafe", op: "replace", targetId: firstAssetId, asset: { path: "../escape.png" } },
            ]),
          ];
          p.conflictPolicy = { onConflict: "error", resolutions: [] };
        },
        expected: "safe relative POSIX asset path",
      },
      {
        mutate: (p) => {
          p.layers[0].version = "1.0";
        },
        expected: "semver",
      },
      {
        mutate: (p) => {
          p.provenance = { source: "unknown-source" };
        },
        expected: "provenance.source",
      },
      {
        mutate: (p) => {
          p.layers = [
            layer("layer:override", "overrides", [
              { id: "change:override", op: "replace", targetId: "function:x", override: {} },
            ]),
          ];
          p.conflictPolicy = { onConflict: "error", resolutions: [] };
        },
        expected: "override replace requires code or asset",
      },
      {
        mutate: (p) => {
          p.layers = [
            layer("layer:hook", "hooks", [
              {
                id: "change:hook",
                op: "set",
                targetId: "hook:x",
                hook: { name: "x", point: "frame:update" },
              },
            ]),
          ];
          p.conflictPolicy = { onConflict: "error", resolutions: [] };
        },
        expected: "hook set requires handler code or asset",
      },
      {
        mutate: (p) => {
          p.layers = [
            layer("layer:asset", "assets", [
              { id: "change:empty-asset", op: "replace", targetId: firstAssetId, asset: {} },
            ]),
          ];
          p.conflictPolicy = { onConflict: "error", resolutions: [] };
        },
        expected: "asset replacement requires at least one",
      },
      {
        mutate: (p) => {
          p.layers = [
            layer("layer:data", "data", [
              {
                id: "change:data",
                op: "set",
                targetId: "entity:player",
                value: { bad: Number.POSITIVE_INFINITY },
              },
            ]),
          ];
          p.conflictPolicy = { onConflict: "error", resolutions: [] };
        },
        expected: "finite number",
      },
    ];

    for (const { mutate, expected } of cases) {
      const raw = JSON.parse(JSON.stringify(buildFullProject()));
      mutate(raw);
      const result = validateProject(raw);
      expect(result.success, expected).toBe(false);
      if (!result.success) expect(result.errors.join("\n")).toContain(expected);
    }
  });

  it("отклоняет data-пути и JSON-значения с зарезервированными ключами (prototype pollution)", () => {
    const pathCases = [
      "__proto__.polluted",
      "constructor.prototype.polluted",
      "prototype.polluted",
      "stats.__proto__.hp",
      "stats[0].__proto__.hp",
    ];
    for (const badPath of pathCases) {
      const raw = JSON.parse(JSON.stringify(buildFullProject()));
      raw.layers[1].changes[0].path = badPath;
      const result = validateProject(raw);
      expect(result.success, `${badPath} должен быть отклонён`).toBe(false);
      if (!result.success) expect(result.errors.join("\n")).toContain("reserved keys");
    }

    const badValue = JSON.parse(JSON.stringify(buildFullProject()));
    badValue.layers[1].changes[0].value = JSON.parse('{"__proto__":{"polluted":true}}');
    let result = validateProject(badValue);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.errors.join("\n")).toContain("reserved keys");

    const nestedBadValue = JSON.parse(JSON.stringify(buildFullProject()));
    nestedBadValue.layers[1].changes[0].value = {
      nested: JSON.parse('{"constructor":{"prototype":{"polluted":true}}}'),
    };
    result = validateProject(nestedBadValue);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.errors.join("\n")).toContain("reserved keys");

    const badNewDefinition = JSON.parse(JSON.stringify(buildFullProject()));
    badNewDefinition.layers[6].changes[0].item.definition = JSON.parse('{"__proto__":{"polluted":true}}');
    result = validateProject(badNewDefinition);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.errors.join("\n")).toContain("reserved keys");

    // Валидные пути и значения с обычными ключами по-прежнему принимаются.
    const valid = JSON.parse(JSON.stringify(buildFullProject()));
    valid.layers[1].changes[0].path = "stats.hp";
    valid.layers[1].changes[0].value = { hp: 12, tags: ["a", "b"], nested: { ok: true } };
    expect(validateProject(sealProject(valid)).success).toBe(true);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("валидирует явные разрешения конфликтов", () => {
    const unknownLayer = JSON.parse(JSON.stringify(buildFullProject()));
    unknownLayer.conflictPolicy.resolutions[0].layerId = "layer:missing";
    let result = validateProject(unknownLayer);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.errors.join("\n")).toContain("unknown layer id");

    const notTouching = JSON.parse(JSON.stringify(buildFullProject()));
    notTouching.conflictPolicy.resolutions[0].targetId = firstAssetId;
    notTouching.conflictPolicy.resolutions[0].layerId = "layer:overrides";
    result = validateProject(notTouching);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.errors.join("\n")).toContain("does not modify target");

    const kindMismatch = JSON.parse(JSON.stringify(buildFullProject()));
    kindMismatch.conflictPolicy.resolutions[0].kind = "assets";
    result = validateProject(kindMismatch);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.errors.join("\n")).toContain("expected");

    const duplicate = JSON.parse(JSON.stringify(buildFullProject()));
    duplicate.conflictPolicy.resolutions.push({
      id: "resolution:other",
      targetId: "function:readInput",
      layerId: "layer:patch",
    });
    // layer:patches правит тот же targetId — дубликат разрешения должен быть отклонён.
    result = validateProject(duplicate);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.errors.join("\n")).toContain("duplicate resolution");
  });
});

describe("Этап 8.3: порядок применения и конфликты", () => {
  it("сортирует слои: канонический порядок kind → order → id", () => {
    expect(PROJECT_LAYER_APPLY_ORDER).toEqual([
      "assets",
      "data",
      "bindings",
      "hooks",
      "overrides",
      "patches",
      "new",
    ]);
    expect(projectLayerKindRank("assets")).toBeLessThan(projectLayerKindRank("data"));
    expect(projectLayerKindRank("new")).toBe(6);

    const sorted = sortProjectLayers([
      { id: "layer:z", kind: "data", order: 1 },
      { id: "layer:b", kind: "assets", order: 5 },
      { id: "layer:a", kind: "assets", order: 5 },
      { id: "layer:c", kind: "new", order: 0 },
      { id: "layer:y", kind: "data", order: 0 },
      { id: "layer:m", kind: "hooks", order: 2 },
    ]);
    expect(sorted.map((l) => l.id)).toEqual([
      "layer:a",
      "layer:b",
      "layer:y",
      "layer:z",
      "layer:m",
      "layer:c",
    ]);
  });

  it("строит план без конфликтов и исключает выключенные слои", () => {
    const project = createProjectForBase(base, {
      id: "order",
      name: "Order",
      provenance: provenance(),
      layers: [
        layer("layer:new", "new", [
          { id: "change:new", targetId: "scene:bonus", item: { type: "scene", definition: {} } },
        ]),
        layer("layer:data", "data", [
          { id: "change:data", op: "set", targetId: "entity:player", value: 1 },
        ]),
        layer("layer:assets", "assets", [
          { id: "change:asset", op: "remove", targetId: firstAssetId },
        ]),
        layer(
          "layer:disabled",
          "data",
          [{ id: "change:disabled", op: "set", targetId: "entity:enemy", value: 2 }],
          { enabled: false },
        ),
      ],
    });
    const plan = resolveProjectPlan(project);
    expect(plan.ok).toBe(true);
    expect(plan.conflicts).toEqual([]);
    expect(plan.unresolved).toEqual([]);
    expect(plan.layers.map((l) => l.id)).toEqual(["layer:assets", "layer:data", "layer:new"]);
    expect(plan.applied.map((e) => e.changeId)).toEqual(["change:asset", "change:data", "change:new"]);
    expect(plan.skipped).toEqual([]);
    expect(plan.applied.every((e) => e.applied)).toBe(true);
  });

  it("обнаруживает конфликт между слоями и по умолчанию оставляет его неразрешённым", () => {
    const project = createProjectForBase(base, {
      id: "conflict",
      name: "Conflict",
      provenance: provenance(),
      layers: [
        layer("layer:data-a", "data", [
          { id: "change:a", op: "set", targetId: "entity:raider", value: { hp: 10 } },
          { id: "change:a-unique", op: "set", targetId: "entity:player", value: { hp: 100 } },
        ]),
        layer("layer:data-b", "data", [
          { id: "change:b", op: "patch", targetId: "entity:raider", value: { speed: 3 } },
        ]),
      ],
    });
    const plan = resolveProjectPlan(project);
    expect(plan.ok).toBe(false);
    expect(plan.conflicts).toHaveLength(1);
    const conflict = plan.conflicts[0];
    expect(conflict).toMatchObject({
      id: "conflict:data:entity:raider",
      kind: "data",
      targetId: "entity:raider",
      layerIds: ["layer:data-a", "layer:data-b"],
      changeIds: ["change:a", "change:b"],
      resolution: "unresolved",
    });
    expect(conflict.winnerLayerId).toBeUndefined();
    expect(plan.unresolved).toEqual([conflict]);
    // Конфликтующие изменения не применяются, несвязанное изменение применяется.
    expect(plan.applied.map((e) => e.changeId)).toEqual(["change:a-unique"]);
    expect(plan.skipped.map((e) => e.changeId)).toEqual(["change:a", "change:b"]);
  });

  it("разрешает конфликт политиками last-wins / first-wins с учётом order", () => {
    const make = (onConflict: "last-wins" | "first-wins") =>
      createProjectForBase(base, {
        id: "policy",
        name: "Policy",
        provenance: provenance(),
        layers: [
          // Объявлен первым, но order=10 → применяется позже.
          layer(
            "layer:late",
            "data",
            [{ id: "change:late", op: "set", targetId: "entity:raider", value: 20 }],
            { order: 10 },
          ),
          layer(
            "layer:early",
            "data",
            [{ id: "change:early", op: "set", targetId: "entity:raider", value: 10 }],
            { order: 0 },
          ),
        ],
        conflictPolicy: { onConflict },
      });

    const last = resolveProjectPlan(make("last-wins"));
    expect(last.ok).toBe(true);
    expect(last.conflicts[0]).toMatchObject({
      resolution: "last-wins",
      winnerLayerId: "layer:late",
      layerIds: ["layer:early", "layer:late"],
    });
    expect(last.applied.map((e) => e.changeId)).toEqual(["change:late"]);
    expect(last.skipped).toEqual([
      expect.objectContaining({ changeId: "change:early", supersededBy: "layer:late" }),
    ]);

    const first = resolveProjectPlan(make("first-wins"));
    expect(first.ok).toBe(true);
    expect(first.conflicts[0]).toMatchObject({
      resolution: "first-wins",
      winnerLayerId: "layer:early",
    });
    expect(first.applied.map((e) => e.changeId)).toEqual(["change:early"]);
  });

  it("явное разрешение побеждает политику и может адресоваться по kind", () => {
    const project = createProjectForBase(base, {
      id: "explicit",
      name: "Explicit",
      provenance: provenance(),
      layers: [
        layer("layer:data-a", "data", [
          { id: "change:a", op: "set", targetId: "entity:raider", value: 1 },
        ]),
        layer("layer:data-b", "data", [
          { id: "change:b", op: "set", targetId: "entity:raider", value: 2 },
        ]),
        layer("layer:data-c", "data", [
          { id: "change:c", op: "set", targetId: "entity:raider", value: 3 },
        ]),
      ],
      conflictPolicy: {
        onConflict: "last-wins",
        resolutions: [
          { id: "resolution:explicit", kind: "data", targetId: "entity:raider", layerId: "layer:data-a" },
        ],
      },
    });
    const plan = resolveProjectPlan(project);
    expect(plan.ok).toBe(true);
    expect(plan.conflicts).toHaveLength(1);
    expect(plan.conflicts[0]).toMatchObject({
      resolution: "explicit",
      winnerLayerId: "layer:data-a",
      resolutionId: "resolution:explicit",
    });
    expect(plan.applied.map((e) => e.changeId)).toEqual(["change:a"]);
    expect(plan.skipped.map((e) => e.changeId)).toEqual(["change:b", "change:c"]);
    expect(plan.skipped.every((e) => e.supersededBy === "layer:data-a")).toBe(true);
  });

  it("конфликтует по одинаковым targetId в разных слоях, но не внутри одного слоя и не по разным kind", () => {
    const project = createProjectForBase(base, {
      id: "scopes",
      name: "Scopes",
      provenance: provenance(),
      layers: [
        layer("layer:data", "data", [
          { id: "change:data-1", op: "set", targetId: "entity:player", path: "hp", value: 10 },
          { id: "change:data-2", op: "set", targetId: "entity:player", path: "hp", value: 20 },
        ]),
        layer("layer:patches", "patches", [
          { id: "change:patch", targetId: "entity:player", patch: "// same id, other kind" },
        ]),
        layer("layer:patches-2", "patches", [
          { id: "change:patch-other", targetId: "function:render", patch: "// disjoint" },
        ]),
      ],
    });
    const plan = resolveProjectPlan(project);
    expect(plan.ok).toBe(true);
    expect(plan.conflicts).toEqual([]);
    expect(plan.applied.map((e) => e.changeId)).toEqual([
      "change:data-1",
      "change:data-2",
      "change:patch",
      "change:patch-other",
    ]);
  });

  it("конфликтует при создании одинакового нового элемента в двух new-слоях", () => {
    const project = createProjectForBase(base, {
      id: "new-conflict",
      name: "New conflict",
      provenance: provenance(),
      layers: [
        layer("layer:new-a", "new", [
          {
            id: "change:a",
            targetId: "scene:bonus",
            item: { type: "scene", definition: { title: "A" } },
          },
        ]),
        layer("layer:new-b", "new", [
          {
            id: "change:b",
            targetId: "scene:bonus",
            item: { type: "scene", definition: { title: "B" } },
          },
        ]),
      ],
      conflictPolicy: { onConflict: "first-wins" },
    });
    const plan = resolveProjectPlan(project);
    expect(plan.ok).toBe(true);
    expect(plan.conflicts).toHaveLength(1);
    expect(plan.conflicts[0]).toMatchObject({
      id: "conflict:new:scene:bonus",
      kind: "new",
      resolution: "first-wins",
      winnerLayerId: "layer:new-a",
    });
    expect(plan.applied.map((e) => e.changeId)).toEqual(["change:a"]);
  });

  it("проверяет совместимость проекта с Base Pack и указывает на необходимость перебазирования", () => {
    const project = buildFullProject();
    expect(checkProjectBase(project, base)).toEqual({
      compatible: true,
      gameMatches: true,
      baseHashMatches: true,
      errors: [],
    });

    const mismatch = checkProjectBase(project, { game: base.game, contentHash: "f".repeat(64) });
    expect(mismatch.compatible).toBe(false);
    expect(mismatch.baseHashMatches).toBe(false);
    expect(mismatch.errors.join("\n")).toContain("rebase required");

    const otherGame = checkProjectBase(project, { game: "sonic", contentHash: base.contentHash });
    expect(otherGame.compatible).toBe(false);
    expect(otherGame.gameMatches).toBe(false);
    expect(otherGame.errors.join("\n")).toContain("targets base game");
  });
});
