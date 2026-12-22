// Этап 8.4: разделение сервисов — Studio владеет игрой и правками (Project),
// Extractor — ROM/эмулятором, Runtime не знает ни о том, ни о другом.

import { describe, expect, it } from "vitest";
import { buildBasePackFromRemakePack, type BasePack } from "@ai-gen-reverser/contracts/base-pack.js";
import { resolveProjectPlan, sealProject } from "@ai-gen-reverser/contracts/project.js";
import {
  StudioProjectError,
  StudioProjectSession,
  createStudioProject,
  openStudioProject,
} from "@ai-gen-reverser/studio/project-session.js";
import { buildSyntheticRemakeFixture } from "./helpers/remake-fixture.js";

function buildBase(): BasePack {
  return buildBasePackFromRemakePack(buildSyntheticRemakeFixture().pack);
}

function createSession(base = buildBase()): { base: BasePack; session: StudioProjectSession } {
  const session = createStudioProject(base, {
    id: "project-dune-edit",
    name: "Dune Edit",
    provenance: { source: "manual", tool: "studio", baseContentHash: base.contentHash },
  });
  return { base, session };
}

describe("Этап 8.4: Studio ProjectSession — игра и правки без ROM", () => {
  it("создаёт проект поверх неизменяемой Base Pack и добавляет слой с пересчётом contentHash", () => {
    const { base, session } = createSession();
    expect(Object.isFrozen(session.base)).toBe(true);
    expect(Object.isFrozen(session.base.assets)).toBe(true);
    const baseBefore = JSON.stringify(session.base);

    const targetAsset = base.assets[0];
    const project = session.addLayer({
      id: "layer:balance",
      kind: "data",
      name: "Balance tuning",
      changes: [
        {
          id: "change:hp",
          targetId: targetAsset.id,
          op: "set",
          path: "entities.raider.stats.hp",
          value: 5,
        },
      ],
    });

    expect(project.layers).toHaveLength(1);
    expect(project.layers[0].kind).toBe("data");
    expect(project.layers[0].enabled).toBe(true);
    expect(project.layers[0].version).toBe("1.0.0");
    expect(project.layers[0].provenance.source).toBe("manual");
    expect(project.layers[0].contentHash).toMatch(/^[0-9a-f]{64}$/);
    expect(project.contentHash).toMatch(/^[0-9a-f]{64}$/);
    expect(project.base.contentHash).toBe(base.contentHash);
    // База не изменилась и остаётся замороженной.
    expect(JSON.stringify(session.base)).toBe(baseBefore);
    expect(() => {
      (session.base as unknown as { game: string }).game = "hacked";
    }).toThrow(TypeError);
    // Возвращаемый project — копия: мутация не меняет сессию.
    (project.layers[0] as unknown as { name: string }).name = "outside";
    expect(session.project.layers[0].name).toBe("Balance tuning");
  });

  it("обновляет/удаляет слои, управляет конфликтами и отдаёт план применения", () => {
    const { base, session } = createSession();
    const target = base.assets[0].id;
    session.addLayer({
      id: "layer:a",
      kind: "data",
      name: "A",
      order: 1,
      changes: [{ id: "change:a", targetId: target, op: "set", path: "x", value: 1 }],
    });
    session.addLayer({
      id: "layer:b",
      kind: "data",
      name: "B",
      order: 2,
      changes: [{ id: "change:b", targetId: target, op: "set", path: "x", value: 2 }],
    });

    const unresolved = session.plan();
    expect(unresolved.ok).toBe(false);
    expect(unresolved.conflicts).toHaveLength(1);
    expect(unresolved.conflicts[0].targetId).toBe(target);

    session.setConflictPolicy({
      onConflict: "last-wins",
      resolutions: [],
    });
    const resolved = session.plan();
    expect(resolved.ok).toBe(true);
    expect(resolved.conflicts[0].winnerLayerId).toBe("layer:b");
    expect(resolved.skipped.map((entry) => entry.layerId)).toEqual(["layer:a"]);

    session.updateLayer("layer:a", { enabled: false, name: "A disabled" });
    expect(session.layer("layer:a")?.enabled).toBe(false);
    expect(session.plan().conflicts).toEqual([]);

    session.removeLayer("layer:b");
    expect(session.layer("layer:b")).toBeUndefined();
    expect(() => session.removeLayer("layer:b")).toThrow(StudioProjectError);
    expect(() =>
      session.addLayer({
        id: "layer:a",
        kind: "data",
        name: "duplicate",
        changes: [],
      }),
    ).toThrow(StudioProjectError);
  });

  it("открывает сериализованный проект, проверяет привязку к базе и перебазирует слои", () => {
    const { base, session } = createSession();
    const target = base.assets[0].id;
    session.addLayer({
      id: "layer:asset",
      kind: "assets",
      name: "Replace asset metadata",
      changes: [
        {
          id: "change:asset",
          targetId: target,
          op: "replace",
          asset: { mediaType: "application/json", bytes: 2, sha256: "a".repeat(64) },
        },
      ],
    });

    const reopened = openStudioProject(base, session.serialize());
    expect(reopened.project.contentHash).toBe(session.project.contentHash);
    expect(reopened.project.layers).toHaveLength(1);
    expect(sealProject(reopened.project).contentHash).toBe(session.project.contentHash);
    expect(resolveProjectPlan(reopened.project).ok).toBe(true);

    // Другая версия базы → нужен rebase; слои сохраняются.
    const baseV2 = buildBasePackFromRemakePack(buildSyntheticRemakeFixture().pack, {
      warnings: ["base v2"],
    });
    expect(baseV2.contentHash).not.toBe(base.contentHash);
    expect(reopened.checkBase(baseV2).compatible).toBe(false);
    expect(() => openStudioProject(baseV2, reopened.project)).toThrow(StudioProjectError);
    // Возвращаемые plan()/layer() — копии, внешняя мутация не меняет сессию.
    const layerCopy = reopened.layer("layer:asset")!;
    (layerCopy as unknown as { name: string }).name = "outside";
    expect(reopened.layer("layer:asset")?.name).toBe("Replace asset metadata");
    const planCopy = reopened.plan();
    planCopy.layers.length = 0;
    expect(reopened.plan().layers).toHaveLength(1);

    const rebased = reopened.rebase(baseV2);
    expect(rebased.base.contentHash).toBe(baseV2.contentHash);
    expect(reopened.base.contentHash).toBe(baseV2.contentHash);
    expect(rebased.layers).toHaveLength(1);
    expect(rebased.warnings.some((warning) => warning.includes("Rebased"))).toBe(true);
    expect(resolveProjectPlan(rebased).ok).toBe(true);
    expect(reopened.checkBase(baseV2).compatible).toBe(true);
    // Повторный rebase на ту же базу — идемпотентен; на чужую игру — ошибка.
    expect(reopened.rebase(baseV2).contentHash).toBe(rebased.contentHash);
    expect(() =>
      reopened.rebase({ ...baseV2, game: "other-game" } as unknown as BasePack),
    ).toThrow(/game|Invalid base/i);
  });

  it("отклоняет невалидную Base Pack и несовместимый/битый проект", () => {
    const { base, session } = createSession();
    expect(() =>
      createStudioProject({ ...base, contentHash: "0".repeat(64) } as BasePack, {
        id: "broken-project",
        name: "Broken",
        provenance: { source: "manual" },
      }),
    ).toThrow(/contentHash|Invalid base/i);

    const otherGameBase = { ...base, game: "other-game" } as unknown as BasePack;
    expect(() => openStudioProject(otherGameBase, session.project)).toThrow(/Invalid base pack|other-game/);
    expect(() => openStudioProject(base, "{not-json")).toThrow();
  });
});
