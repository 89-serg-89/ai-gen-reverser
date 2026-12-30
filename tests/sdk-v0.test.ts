// Этап 8.6: SDK v0 — чтение сущностей, подписка на события, доступ к ассетам,
// безопасная регистрация хуков; headless-тест «хук меняет поведение, неизменённое совпадает».

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { PNG } from "pngjs";
import {
  buildBasePackFromRemakePack,
  stableAssetId,
  type BasePack,
} from "@ai-gen-reverser/contracts/base-pack.js";
import {
  createProjectForBase,
  sealProject,
  type Project,
} from "@ai-gen-reverser/contracts/project.js";
import {
  parseRemakePack,
  type RemakePack,
} from "@ai-gen-reverser/contracts/remake-pack.js";
import { isAllowedModHookKind } from "@ai-gen-reverser/contracts/mods.js";
import {
  SDK_VERSION,
  MOD_HOOK_POINTS,
  ModSdkError,
  createModHost,
  validateModHookRegistration,
  type RemakeModHost,
} from "@ai-gen-reverser/sdk";
import { createMapAssetStore } from "@ai-gen-reverser/runtime/remake/pack-loader.js";
import { GameRuntime } from "@ai-gen-reverser/runtime/remake/game-runtime.js";
import {
  INPUT_A,
  INPUT_START,
} from "@ai-gen-reverser/runtime/remake/input.js";
import { assembleRemakePack } from "@ai-gen-reverser/builder/remake-assemble.js";
import { bundleRemakeRuntime } from "@ai-gen-reverser/builder/remake-build.js";
import { normalizeRemakeHookSource } from "@ai-gen-reverser/builder/remake-mods-bundle.js";
import { recordGameReplay, compareReplayTraces } from "@ai-gen-reverser/studio/validation.js";
import { createGameSlice } from "@ai-gen-reverser/studio/games/index.js";
import {
  buildSyntheticRemakeFixture,
  SYNTHETIC_DEMO_SCRIPT,
  type SyntheticRemakeFixture,
} from "./helpers/remake-fixture.js";
import { SYNTHETIC_REMAKE_GOLDEN } from "./helpers/remake-golden.js";
import { startHeadlessRemake } from "./helpers/headless-remake.js";
import { makeTmpWorkspace } from "./helpers/fixture-rom.js";

let ws: ReturnType<typeof makeTmpWorkspace>;

beforeEach(() => {
  ws = makeTmpWorkspace();
});

afterEach(() => {
  ws.cleanup();
});

function makeSlice(fixture: SyntheticRemakeFixture) {
  return createGameSlice({
    pack: fixture.pack,
    gameplay: fixture.gameplay,
    levelAssets: new Map([[fixture.level.id, fixture.level]]),
  });
}

function makeStore(fixture: SyntheticRemakeFixture) {
  return createMapAssetStore(fixture.assetDataUrls);
}

function makeReferenceTrace(fixture = buildSyntheticRemakeFixture()) {
  const runtime = new GameRuntime(makeSlice(fixture));
  return recordGameReplay(runtime, SYNTHETIC_DEMO_SCRIPT, { stopOnTerminal: true });
}

function writeBaseFixture(fixture = buildSyntheticRemakeFixture()): {
  fixture: SyntheticRemakeFixture;
  base: BasePack;
  baseDir: string;
} {
  const baseDir = path.join(ws.root, "base");
  for (const [relPath, bytes] of fixture.assets) {
    const abs = path.join(baseDir, ...relPath.split("/"));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, bytes);
  }
  const base = buildBasePackFromRemakePack(fixture.pack);
  return { fixture, base, baseDir };
}

function makeProject(base: BasePack, layers: unknown[]): Project {
  return sealProject(
    createProjectForBase(base, {
      id: "project-sdk-e2e",
      name: "SDK v0 Project",
      provenance: { source: "manual", tool: "sdk-test", baseContentHash: base.contentHash },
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
    provenance: { source: "manual", tool: "sdk-test" },
    changes,
    ...extra,
  };
}

function makeAltTitlePng(): Buffer {
  const width = 320;
  const height = 224;
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const offset = (y * width + x) * 4;
      png.data[offset] = (x + 40) & 0xff;
      png.data[offset + 1] = (y * 2 + 10) & 0xff;
      png.data[offset + 2] = 200;
      png.data[offset + 3] = 255;
    }
  }
  return PNG.sync.write(png);
}

describe("Этап 8.6: SDK v0 — хост модов и API", () => {
  it("читает сущности, подписывается на события и получает доступ к ассетам", () => {
    expect(SDK_VERSION).toBe("0.1.0");
    const fixture = buildSyntheticRemakeFixture();
    const host = createModHost({ pack: fixture.pack, assets: makeStore(fixture) });
    const game = new GameRuntime(makeSlice(fixture), { hooks: host });
    host.bindRuntime(game);

    // Ассеты: метаданные пака + data URL из хранилища сборки.
    expect(host.assets.list().map((asset) => asset.path)).toEqual(
      fixture.pack.assets.map((asset) => asset.path),
    );
    expect(host.assets.has("assets/levels/arena.json")).toBe(true);
    expect(host.assets.has("assets/missing.json")).toBe(false);
    expect(host.assets.info("assets/sprites/units.png")).toMatchObject({
      kind: "sprite-atlas",
      mediaType: "image/png",
    });
    expect(host.assets.info("assets/missing.json")).toBeNull();
    expect(host.assets.resolve("assets/levels/arena.json")).toBe(
      fixture.assetDataUrls["assets/levels/arena.json"],
    );
    expect(host.assets.resolve("assets/missing.json")).toBeNull();
    // resolve не выдаёт URL путей, не объявленных в pack.assets (даже если они есть в store).
    const extraStore = createMapAssetStore({
      ...fixture.assetDataUrls,
      "assets/undeclared.bin": "data:application/octet-stream;base64,AA==",
    });
    const strictHost = createModHost({ pack: fixture.pack, assets: extraStore });
    expect(strictHost.assets.has("assets/undeclared.bin")).toBe(false);
    expect(strictHost.assets.resolve("assets/undeclared.bin")).toBeNull();
    expect(Object.isFrozen(strictHost.assets)).toBe(true);

    // Подписка на события: phase/music при boot, затем victory в демо-прогоне.
    const seen: string[] = [];
    const phaseStates: string[] = [];
    const off = host.events.on("*", (event, context) => {
      seen.push(event.type);
      phaseStates.push(context.state.phase);
      expect(Object.isFrozen(context.state)).toBe(true);
    });
    expect(host.events.count()).toBe(1);
    game.boot();
    expect(seen).toContain("phase");
    expect(seen).toContain("music");
    expect(phaseStates).toContain("title");

    const run = recordGameReplay(game, SYNTHETIC_DEMO_SCRIPT, { stopOnTerminal: true });
    expect(run.finalSnapshot.phase).toBe("victory");
    expect(seen).toContain("victory");
    expect(seen).toContain("shot");
    expect(seen).toContain("entityDefeated");
    off();
    expect(host.events.count()).toBe(0);

    // Сущности: замороженные снимки, мутация не влияет на рантайм.
    game.startMission();
    expect(host.entities.count()).toBe(3);
    const player = host.entities.player();
    expect(player?.id).toBe("player");
    expect(player?.faction).toBe("player");
    expect(player?.hp).toBe(3);
    expect(player?.maxHp).toBe(3);
    expect(player?.stats.hp).toBe(3);
    expect(host.entities.get("raider-1")?.faction).toBe("enemy");
    expect(host.entities.byFaction("enemy").map((entity) => entity.id)).toEqual([
      "raider-1",
      "raider-2",
    ]);
    expect(host.entities.get("missing")).toBeNull();
    expect(Object.isFrozen(player)).toBe(true);
    expect(Object.isFrozen(player?.stats)).toBe(true);
    expect(() => {
      (player as unknown as { hp: number }).hp = 99;
    }).toThrow(TypeError);
    expect(game.player?.hp).toBe(3);

    // Изоляция ошибок подписчика: второй слушатель получает событие, ошибочный отключается.
    let secondCalled = 0;
    let badCalls = 0;
    host.events.on("phase", () => {
      badCalls++;
      throw new Error("listener boom");
    });
    host.events.on("phase", () => {
      secondCalled++;
    });
    const stepResult = game.step(1 / 60, INPUT_START);
    expect(stepResult.phase).toBe("pause");
    expect(secondCalled).toBe(1);
    expect(badCalls).toBe(1);
    expect(host.errors.join("\n")).toContain("listener boom");
    game.step(1 / 60, 0);
    game.step(1 / 60, INPUT_START);
    expect(badCalls).toBe(1);
    expect(secondCalled).toBe(2);
    expect(() => host.events.on("unknown" as never, () => undefined)).toThrow(ModSdkError);
    expect(() =>
      host.events.on("phase", null as unknown as () => void),
    ).toThrow(ModSdkError);
  });

  it("безопасно регистрирует хуки: белый список, уникальность, изоляция ошибок и детерминированный порядок", () => {
    const fixture = buildSyntheticRemakeFixture();
    const pack = fixture.pack;
    expect(MOD_HOOK_POINTS).toContain("frame:before");
    expect(isAllowedModHookKind("frame:before", "before")).toBe(true);
    expect(isAllowedModHookKind("frame:before", "after")).toBe(false);
    expect(isAllowedModHookKind("frame:unknown" as never, "before")).toBe(false);
    expect(
      validateModHookRegistration({
        id: "hook:ok",
        name: "okHook",
        point: "frame:before",
        kind: "before",
        handler: () => undefined,
      }),
    ).toEqual([]);
    // Имя хука принимается по тому же правилу, что схемы Project/BasePack/Remake Pack.
    expect(
      validateModHookRegistration({
        id: "hook:schema-name",
        name: "boost-player.v2",
        point: "input:before",
        kind: "before",
        handler: () => undefined,
      }),
    ).toEqual([]);
    // Дефолт kind единый со схемой пака — "before"; для after-точки его нужно указать явно.
    expect(
      validateModHookRegistration({
        id: "hook:default-kind",
        name: "defaultKind",
        point: "frame:after",
        handler: () => undefined,
      }).join("\n"),
    ).toMatch(/kind 'before' is not allowed for point 'frame:after'/);
    expect(
      validateModHookRegistration({
        id: "hook:after-kind",
        name: "afterKind",
        point: "frame:after",
        kind: "after",
        handler: () => undefined,
      }),
    ).toEqual([]);
    expect(
      validateModHookRegistration({
        id: "bad",
        name: "bad name!",
        point: "frame:update",
        kind: "replace",
        handler: "not-a-fn",
      }).length,
    ).toBeGreaterThanOrEqual(4);

    const host = createModHost({ pack, assets: makeStore(fixture) });
    const invalidInputs: Array<Record<string, unknown>> = [
      { id: "hook:bad-point", name: "badPoint", point: "frame:update", kind: "before", handler: () => undefined },
      { id: "hook:bad-kind", name: "badKind", point: "frame:after", kind: "before", handler: () => undefined },
      { id: "hook:replace", name: "replaceHook", point: "frame:before", kind: "replace", handler: () => undefined },
      { id: "hook:bad-name", name: "bad name!", point: "frame:before", kind: "before", handler: () => undefined },
      { id: "hook:bad-handler", name: "badHandler", point: "frame:before", kind: "before", handler: "code" },
      { id: "hook:bad-target", name: "badTarget", point: "frame:before", kind: "before", targetId: "no-colon", handler: () => undefined },
    ];
    for (const input of invalidInputs) {
      expect(() => host.registerHook(input as never)).toThrow(ModSdkError);
    }
    expect(host.state().hookCount).toBe(0);

    const order: string[] = [];
    let throwCalls = 0;
    const handleA = host.registerHook({
      id: "hook:first",
      name: "firstHook",
      point: "input:before",
      handler: (ctx) => {
        order.push(`first:${ctx.phase}:${ctx.inputMask}`);
        ctx.setInputMask(INPUT_START);
      },
    });
    expect(handleA.isEnabled()).toBe(true);
    // Дубликат id отклоняется.
    expect(() =>
      host.registerHook({
        id: "hook:first",
        name: "duplicate",
        point: "input:before",
        handler: () => undefined,
      }),
    ).toThrow(/duplicate hook id/i);

    host.registerHook({
      id: "hook:throws",
      name: "throwsHook",
      point: "input:before",
      handler: () => {
        throwCalls++;
        throw new Error("hook boom");
      },
    });
    let registerDuringDispatchError: string | null = null;
    host.registerHook({
      id: "hook:third",
      name: "thirdHook",
      point: "input:before",
      handler: () => {
        order.push("third");
        try {
          host.registerHook({
            id: "hook:reentrant",
            name: "reentrantHook",
            point: "input:before",
            handler: () => undefined,
          });
        } catch (error) {
          registerDuringDispatchError = error instanceof Error ? error.message : String(error);
        }
      },
    });
    // Имя из схемы пака (с дефисом/точкой) регистрируется программно; невалидная форма — нет.
    const schemaNamedHandle = host.registerHook({
      id: "hook:schema-named",
      name: "boost-player.v2",
      point: "input:before",
      kind: "before",
      handler: () => undefined,
    });
    expect(schemaNamedHandle.isEnabled()).toBe(true);
    schemaNamedHandle.unregister();
    expect(() =>
      host.registerHook({
        id: "hook:bad-name-register",
        name: "bad name!",
        point: "frame:before",
        kind: "before",
        handler: () => undefined,
      } as never),
    ).toThrow(/hook\.name/);
    const game = new GameRuntime(makeSlice(fixture), { hooks: host });
    host.bindRuntime(game);
    game.boot();
    const firstStep = game.step(1 / 60, 0);
    // Хук first превратил ввод в START: title → menu, несмотря на 0 на входе.
    expect(firstStep.phase).toBe("menu");
    expect(firstStep.previousPhase).toBe("title");
    expect(order[0]).toBe("first:title:0");
    expect(order[1]).toBe("third");
    expect(registerDuringDispatchError).toContain("during hook dispatch");
    expect(throwCalls).toBe(1);
    expect(host.errors.join("\n")).toContain("Hook 'hook:throws' failed at 'input:before': hook boom");

    // Ошибочный хук отключён и больше не вызывается; порядок остальных стабилен.
    order.length = 0;
    game.step(1 / 60, INPUT_START);
    expect(order).toEqual(["first:menu:128", "third"]);
    expect(throwCalls).toBe(1);

    const state = host.state();
    expect(state.hooks.map((hook) => hook.id)).toEqual([
      "hook:first",
      "hook:throws",
      "hook:third",
    ]);
    expect(state.hooks[0].invocations).toBe(2);
    expect(state.hooks[1].enabled).toBe(false);
    expect(state.hooks[1].errors).toBe(1);
    expect(state.hooks[1].invocations).toBe(1);
    expect(state.hooks[2].invocations).toBe(2);
    expect(state.errors.length).toBe(1);

    // unregister удаляет хук; id можно занять снова.
    handleA.unregister();
    expect(handleA.isEnabled()).toBe(false);
    expect(host.state().hookCount).toBe(2);
    const reused = host.registerHook({
      id: "hook:first",
      name: "firstHook",
      point: "input:before",
      handler: () => undefined,
    });
    expect(reused.isEnabled()).toBe(true);
    host.dispose();
    expect(() =>
      host.registerHook({
        id: "hook:after-dispose",
        name: "afterDispose",
        point: "input:before",
        handler: () => undefined,
      }),
    ).toThrow(ModSdkError);
  });

  it("регистрирует хуки из pack.mods с предупреждениями на неподдерживаемые/без обработчика", () => {
    const fixture = buildSyntheticRemakeFixture();
    const pack = parseRemakePack({
      ...fixture.pack,
      mods: {
        hooks: [
          {
            id: "hook:valid",
            name: "valid-hook",
            point: "input:before",
            kind: "before",
            handler: "export function validHook(ctx) {}",
          },
          {
            id: "hook:unknown-point",
            name: "unknownPoint",
            point: "frame:update",
            kind: "before",
            handler: "export function unknownPoint(ctx) {}",
          },
          {
            id: "hook:wrong-kind",
            name: "wrongKind",
            point: "frame:after",
            kind: "before",
            handler: "export function wrongKind(ctx) {}",
          },
          {
            id: "hook:no-handler",
            name: "noHandler",
            point: "frame:before",
            kind: "before",
            handler: "export function noHandler(ctx) {}",
          },
        ],
      },
    });
    let validCalls = 0;
    const host = createModHost({
      pack,
      assets: makeStore(fixture),
      handlers: {
        "hook:valid": (ctx: { frame: number }) => {
          validCalls++;
          expect(typeof ctx.frame).toBe("number");
        },
        "hook:unknown-point": () => undefined,
        "hook:wrong-kind": () => undefined,
      },
    });
    const state = host.state();
    expect(state.hooks.map((hook) => hook.id)).toEqual(["hook:valid"]);
    expect(state.hooks[0].name).toBe("valid-hook");
    expect(state.hookCount).toBe(1);
    const warnings = host.warnings.join("\n");
    expect(warnings).toMatch(/hook:unknown-point.*not in SDK v0 allowlist/);
    expect(warnings).toMatch(/hook:wrong-kind.*not allowed for point 'frame:after'/);
    expect(warnings).toMatch(/hook:no-handler.*no compiled handler/);

    // Негативные ветки схемы mods: нет обработчика/ассета, чужой ассет, дубли id, kind replace.
    expect(() =>
      parseRemakePack({
        ...fixture.pack,
        mods: { hooks: [{ id: "hook:no-source", name: "noSource", point: "frame:before", kind: "before" }] },
      }),
    ).toThrow(/requires handler source or asset/);
    expect(() =>
      parseRemakePack({
        ...fixture.pack,
        mods: {
          hooks: [
            {
              id: "hook:asset-missing",
              name: "assetMissing",
              point: "frame:before",
              kind: "before",
              asset: "assets/hooks/missing.ts",
            },
          ],
        },
      }),
    ).toThrow(/not declared in assets\[\]/);
    expect(() =>
      parseRemakePack({
        ...fixture.pack,
        mods: {
          hooks: [
            { id: "hook:dup", name: "a", point: "frame:before", kind: "before", handler: "export default () => {};" },
            { id: "hook:dup", name: "b", point: "frame:before", kind: "before", handler: "export default () => {};" },
          ],
        },
      }),
    ).toThrow(/duplicate mod hook id/i);
    const replacePack = parseRemakePack({
      ...fixture.pack,
      mods: {
        hooks: [
          { id: "hook:replace", name: "repl", point: "frame:before", kind: "replace", handler: "export default () => {};" },
        ],
      },
    });
    const replaceHost = createModHost({
      pack: replacePack,
      assets: makeStore(fixture),
      handlers: { "hook:replace": () => undefined },
    });
    expect(replaceHost.state().hookCount).toBe(0);
    expect(replaceHost.warnings.join("\n")).toMatch(/hook:replace.*kind 'replace' is not allowed/);

    const game = new GameRuntime(makeSlice(fixture), { hooks: host });
    host.bindRuntime(game);
    game.boot();
    game.step(1 / 60, 0);
    expect(validCalls).toBe(1);
  });

  it("нормализует исходники хуков и обрабатывает метаданные/неизвестные ассеты в сборке", () => {
    expect(normalizeRemakeHookSource("export function f(ctx) {}", "f")).toContain(
      "export function f",
    );
    expect(normalizeRemakeHookSource("(ctx) => 1", "f")).toMatch(/^export default \(/);
    expect(normalizeRemakeHookSource("function f(ctx) {}", "f")).toMatch(/^export default \(/);
    expect(normalizeRemakeHookSource("async function f(ctx) {}", "f")).toMatch(/^export default \(/);
    expect(normalizeRemakeHookSource("const f = async (ctx) => 1;", "f")).toMatch(
      /typeof f === "function"/,
    );
    const multiFunction = normalizeRemakeHookSource(
      "function helper() { return 1; }\nfunction Hook(ctx) { return helper(); }",
      "Hook",
    );
    expect(multiFunction).not.toMatch(/^export default/);
    expect(multiFunction).toContain('typeof Hook === "function"');
    expect(normalizeRemakeHookSource('function f() { return "}"; }', "f")).toMatch(/^export default \(/);

    const { fixture, baseDir } = writeBaseFixture();
    const baseWithMetaHook = buildBasePackFromRemakePack(fixture.pack, {
      markup: {
        entities: [],
        functions: [],
        bindings: [],
        hooks: [{ id: "hook:meta", name: "meta", point: "frame:before" }],
      },
      openLogic: { functions: [] },
    });
    const metaAssembled = assembleRemakePack({ base: baseWithMetaHook, baseDirAbs: baseDir });
    expect(metaAssembled.pack.mods).toBeUndefined();
    expect(metaAssembled.report.warnings.join("\n")).toMatch(
      /hook:meta.*has no handler or asset/,
    );

    const base = buildBasePackFromRemakePack(fixture.pack);
    const missingAssetProject = makeProject(base, [
      layer("layer:hooks", "hooks", [
        {
          id: "change:hook-asset",
          op: "set",
          targetId: "hook:missing-asset",
          hook: {
            name: "missingAsset",
            point: "frame:before",
            kind: "before",
            asset: "assets/hooks/missing.ts",
          },
        },
      ]),
    ]);
    expect(() =>
      assembleRemakePack({ base, project: missingAssetProject, baseDirAbs: baseDir }),
    ).toThrow(/unknown asset/i);
  });

  it("выполняет хуки точек: input:before, frame:before/after, entity:spawn, entity:damage:*, entity:defeated, phase:enter", () => {
    const fixture = buildSyntheticRemakeFixture();
    const baseline = makeReferenceTrace(fixture);
    expect(baseline.hash).toBe(SYNTHETIC_REMAKE_GOLDEN.traceHash);

    function createHookedRuntime(options: { blockEnemyDamage?: boolean } = {}) {
      const host = createModHost({ pack: fixture.pack, assets: makeStore(fixture) });
      const log: string[] = [];
      let frameAfterEvents = 0;
      let sawFrozenState = false;
      host.registerHook({
        id: "hook:boost",
        name: "boostPlayer",
        point: "frame:before",
        handler: (ctx) => {
          log.push(`frame:before:${ctx.frame}`);
          sawFrozenState = Object.isFrozen(ctx.state) && Object.isFrozen(ctx.state.entities[0] ?? {});
          expect(ctx.updateEntity("missing", { speed: 1 })).toBe(false);
          expect(ctx.updateEntity("player", { speed: -1 })).toBe(false);
          expect(ctx.setVariable("bad key", 1)).toBe(false);
          expect(ctx.setVariable("__proto__", 1)).toBe(false);
          expect(ctx.setVariable("constructor", 1)).toBe(false);
          if (ctx.player) {
            // Атомарность: частично невалидный патч не меняет сущность.
            const beforeX = ctx.player.x;
            expect(ctx.updateEntity(ctx.player.id, { x: 10, width: -1 })).toBe(false);
            expect(ctx.player.x).toBe(beforeX);
            expect(ctx.setEntityStat(ctx.player.id, "prototype", 1)).toBe(false);
            expect(ctx.setEntityStat(ctx.player.id, "bad-key", 1)).toBe(false);
            expect(ctx.updateEntity(ctx.player.id, { speed: 200 })).toBe(true);
            expect(ctx.setEntityStat(ctx.player.id, "damage", 2)).toBe(true);
            expect(ctx.setEntityStat(ctx.player.id, "projectileSpeed", 1000)).toBe(true);
            expect(ctx.setVariable("boosted", 1)).toBe(true);
            ctx.setInputMask(ctx.inputMask | INPUT_A);
          }
        },
      });
      host.registerHook({
        id: "hook:after",
        name: "afterFrame",
        point: "frame:after",
        kind: "after",
        handler: (ctx) => {
          frameAfterEvents += ctx.events.length;
          log.push(`frame:after:${ctx.frame}:${ctx.previousPhase}`);
          expect(Object.isFrozen(ctx.events)).toBe(true);
          expect(ctx.dtSeconds).toBeGreaterThan(0);
        },
      });
      host.registerHook({
        id: "hook:spawn",
        name: "onSpawn",
        point: "entity:spawn",
        kind: "after",
        handler: (ctx) => {
          log.push(`spawn:${ctx.entityId}:${ctx.faction}`);
        },
      });
      host.registerHook({
        id: "hook:phase",
        name: "onPhase",
        point: "phase:enter",
        kind: "after",
        handler: (ctx) => {
          log.push(`phase:${ctx.previousPhase}>${ctx.phase}`);
        },
      });
      host.registerHook({
        id: "hook:damage-before",
        name: "onDamageBefore",
        point: "entity:damage:before",
        handler: (ctx) => {
          log.push(`damage:before:${ctx.entityId}:${ctx.amount}:${ctx.source}`);
          if (options.blockEnemyDamage && ctx.faction === "enemy") {
            ctx.setAmount(0);
            expect(ctx.amount).toBe(0);
          }
        },
      });
      host.registerHook({
        id: "hook:damage-after",
        name: "onDamageAfter",
        point: "entity:damage:after",
        kind: "after",
        handler: (ctx) => {
          log.push(`damage:after:${ctx.entityId}:${ctx.hpAfter}:${ctx.defeated}:${ctx.source}`);
        },
      });
      host.registerHook({
        id: "hook:defeated",
        name: "onDefeated",
        point: "entity:defeated",
        kind: "after",
        handler: (ctx) => {
          log.push(`defeated:${ctx.entityId}:${ctx.entityType}:${ctx.faction}`);
        },
      });
      const runtime = new GameRuntime(makeSlice(fixture), { hooks: host });
      host.bindRuntime(runtime);
      return { host, runtime, log, stats: () => ({ frameAfterEvents, sawFrozenState }) };
    }

    const hooked = createHookedRuntime();
    const trace = recordGameReplay(hooked.runtime, SYNTHETIC_DEMO_SCRIPT, {
      stopOnTerminal: true,
    });
    expect(trace.finalSnapshot.phase).toBe("victory");
    expect(trace.finalSnapshot.variables.boosted).toBe(1);
    expect(hooked.stats().frameAfterEvents).toBeGreaterThan(0);
    expect(hooked.stats().sawFrozenState).toBe(true);
    const logText = hooked.log.join("\n");
    expect(logText).toContain("phase:boot>title");
    expect(logText).toContain("phase:title>menu");
    expect(logText).toContain("phase:menu>level");
    expect(logText).toContain("phase:level>victory");
    expect(logText).toContain("spawn:player:player");
    expect(logText).toContain("spawn:raider-1:enemy");
    expect(logText).toContain("damage:before:raider-1:2:projectile");
    expect(logText).toContain("damage:after:raider-1:0:true:projectile");
    expect(logText).toContain("defeated:raider-1:raider:enemy");
    expect(logText).toContain("frame:after:");
    expect(trace.steps).toBeLessThan(baseline.steps);
    expect(trace.finalSnapshot).not.toEqual(baseline.finalSnapshot);
    expect(compareReplayTraces(baseline, trace).equal).toBe(false);
    const modState = hooked.host.state();
    expect(modState.errors).toEqual([]);
    expect(modState.warnings).toEqual([]);
    expect(modState.hooks.every((hook) => hook.enabled)).toBe(true);
    expect(modState.hooks.find((hook) => hook.id === "hook:boost")?.invocations).toBe(
      hooked.log.filter((entry) => entry.startsWith("frame:before:")).length,
    );
    expect(modState.hooks.find((hook) => hook.id === "hook:boost")?.invocations).toBeGreaterThan(0);

    // Детерминизм: второй прогон с теми же хуками даёт тот же hash/лог.
    const second = createHookedRuntime();
    const secondTrace = recordGameReplay(second.runtime, SYNTHETIC_DEMO_SCRIPT, {
      stopOnTerminal: true,
    });
    expect(secondTrace.hash).toBe(trace.hash);
    expect(second.log).toEqual(hooked.log);

    // entity:damage:before может обнулить урон врагу → победа не достигается.
    const blocked = createHookedRuntime({ blockEnemyDamage: true });
    const blockedTrace = recordGameReplay(blocked.runtime, SYNTHETIC_DEMO_SCRIPT, {
      stopOnTerminal: true,
    });
    expect(blockedTrace.finalSnapshot.phase).not.toBe("victory");
    expect(blockedTrace.finalSnapshot.enemiesLeft).toBe(2);
    expect(blocked.log.join("\n")).toContain("damage:before:raider-1:2:projectile");
  });

  it("поддерживает input:before: хук может изменить маску ввода и фазу", () => {
    const fixture = buildSyntheticRemakeFixture();
    const host = createModHost({ pack: fixture.pack, assets: makeStore(fixture) });
    host.registerHook({
      id: "hook:auto-start",
      name: "autoStart",
      point: "input:before",
      handler: (ctx) => {
        if (ctx.phase === "title" && ctx.inputMask === 0) ctx.setInputMask(INPUT_START);
        expect(ctx.entities).toEqual([]);
      },
    });
    const runtime = new GameRuntime(makeSlice(fixture), { hooks: host });
    host.bindRuntime(runtime);
    runtime.boot();
    const step = runtime.step(1 / 60, 0);
    expect(step.previousPhase).toBe("title");
    expect(step.phase).toBe("menu");
    expect(host.state().hooks[0].invocations).toBe(1);
    expect(host.state().errors).toEqual([]);

    // Без хука тот же шаг остаётся на title.
    const plain = new GameRuntime(makeSlice(fixture));
    plain.boot();
    expect(plain.step(1 / 60, 0).phase).toBe("title");
  });
});

describe("Этап 8.6: Base Pack + Project (assets/data/hooks) и headless", () => {
  it("неизменённое совпадает, а слои assets/data/hooks меняют поведение и детерминированы", async () => {
    const { fixture, base, baseDir } = writeBaseFixture();
    const baselineTrace = makeReferenceTrace(fixture);

    // 1) Неизменённое (база / отключённый слой хуков) совпадает с эталоном.
    const baselineHeadless = await startHeadlessRemake({
      bundle: { pack: fixture.pack, assets: fixture.assetDataUrls },
      search: "?demo=1",
    });
    let baselineRun: ReturnType<typeof baselineHeadless.runUntilTerminal>;
    try {
      baselineRun = baselineHeadless.runUntilTerminal({ maxFrames: 400 });
      expect(baselineRun.reachedTerminal).toBe(true);
      expect(baselineRun.finalSnapshot).toEqual(baselineTrace.finalSnapshot);
      expect(baselineRun.traceFrames).toEqual(baselineTrace.frames);
      expect(baselineRun.events).toEqual(baselineTrace.events);
      expect(baselineRun.fixedSteps).toBe(SYNTHETIC_REMAKE_GOLDEN.steps);
      expect(baselineRun.screenshots).toEqual(SYNTHETIC_REMAKE_GOLDEN.screenshots);
      expect(baselineHeadless.requests.fetches).toEqual([]);
      const mods = JSON.parse(JSON.stringify(baselineHeadless.debug().getModsState())) as {
        hookCount: number;
        warnings: string[];
        errors: string[];
      };
      expect(mods.hookCount).toBe(0);
      expect(mods.warnings).toEqual([]);
      expect(mods.errors).toEqual([]);
    } finally {
      baselineHeadless.dispose();
    }

    // Отключённый слой хуков не попадает в pack.mods и даёт ту же базу.
    const disabledProject = makeProject(base, [
      layer(
        "layer:hooks",
        "hooks",
        [
          {
            id: "change:disabled-hook",
            op: "set",
            targetId: "hook:disabled",
            hook: {
              name: "disabledHook",
              point: "frame:before",
              kind: "before",
              handler: "export function disabledHook(ctx) {}",
            },
          },
        ],
        { enabled: false },
      ),
    ]);
    const disabledAssembled = assembleRemakePack({
      base,
      project: disabledProject,
      baseDirAbs: baseDir,
    });
    expect(disabledAssembled.pack.mods).toBeUndefined();
    expect(disabledAssembled.pack).toEqual(base.remake);

    // 2) Проект с тремя слоями: assets (заглавный PNG), data (HP игрока), hooks (boost).
    const titlePath = "assets/graphics/title.png";
    const titleAssetId = stableAssetId({ kind: "title-screen", path: titlePath });
    const gameplayAsset = base.assets.find((asset) => asset.kind === "gameplay")!;
    const newTitle = makeAltTitlePng();
    const hookSource =
      "export function boostPlayer(ctx: { player: { id: string } | null; setVariable: (key: string, value: number) => boolean; updateEntity: (id: string, patch: Record<string, unknown>) => boolean }): void { if (!ctx.player) return; ctx.setVariable('boosted', 1); ctx.updateEntity(ctx.player.id, { speed: 200, stats: { damage: 2, projectileSpeed: 1000, fireCooldownMs: 60 } }); }";
    const assetHookSource =
      "export function markAsset(ctx: { player: { id: string } | null; setVariable: (key: string, value: number) => boolean }): void { if (ctx.player) ctx.setVariable('assetHook', 1); }";
    const project = makeProject(base, [
      layer("layer:assets", "assets", [
        {
          id: "change:title",
          op: "replace",
          targetId: titleAssetId,
          asset: { dataBase64: newTitle.toString("base64") },
        },
      ]),
      layer("layer:data", "data", [
        {
          id: "change:player-hp",
          op: "set",
          targetId: gameplayAsset.id,
          path: "entities.missile.stats.hp",
          value: 5,
        },
      ]),
      layer("layer:hooks", "hooks", [
        {
          id: "change:boost",
          op: "set",
          targetId: "hook:boost-player",
          hook: {
            name: "boostPlayer",
            point: "frame:before",
            kind: "before",
            handler: hookSource,
          },
        },
        {
          id: "change:asset-marker",
          op: "set",
          targetId: "hook:asset-marker",
          hook: {
            name: "markAsset",
            point: "frame:before",
            kind: "before",
            asset: "assets/hooks/asset_hook.ts",
          },
        },
      ]),
      layer("layer:new", "new", [
        {
          id: "change:asset-hook-file",
          targetId: "asset:asset-hook",
          item: {
            type: "asset",
            definition: {
              path: "assets/hooks/asset_hook.ts",
              kind: "other",
              mediaType: "text/plain",
              dataBase64: Buffer.from(assetHookSource, "utf-8").toString("base64"),
            },
          },
        },
      ]),
    ]);

    const assembled = assembleRemakePack({ base, project, baseDirAbs: baseDir });
    expect(assembled.report.markup.hooks.map((hook) => hook.id)).toEqual([
      "hook:boost-player",
      "hook:asset-marker",
    ]);
    expect(assembled.pack.mods?.hooks).toHaveLength(2);
    const boostMod = assembled.pack.mods?.hooks.find((hook) => hook.id === "hook:boost-player");
    expect(boostMod?.point).toBe("frame:before");
    expect(boostMod?.handler).toBe(hookSource);
    const assetMod = assembled.pack.mods?.hooks.find((hook) => hook.id === "hook:asset-marker");
    expect(assetMod?.asset).toBe("assets/hooks/asset_hook.ts");
    expect(assetMod?.handler).toBeUndefined();
    expect(assembled.files.get(titlePath)).toEqual(newTitle);
    expect(assembled.files.get("assets/hooks/asset_hook.ts")?.toString("utf-8")).toBe(assetHookSource);
    expect(assembled.pack.warnings).toEqual([]);

    const assetDataUrls: Record<string, string> = {};
    for (const asset of assembled.pack.assets) {
      const bytes = assembled.files.get(asset.path)!;
      assetDataUrls[asset.path] = `data:${asset.mediaType};base64,${bytes.toString("base64")}`;
    }
    const projectHeadless = await startHeadlessRemake({
      bundle: { pack: assembled.pack, assets: assetDataUrls },
      search: "?demo=1",
    });
    let projectRun: ReturnType<typeof projectHeadless.runUntilTerminal>;
    try {
      projectRun = projectHeadless.runUntilTerminal({ maxFrames: 400 });
      expect(projectRun.reachedTerminal).toBe(true);
      expect(projectRun.finalSnapshot.phase).toBe("victory");
      // Слой data изменил стартовые статы (HP игрока 5 вместо 3), оба хука выполнились.
      expect(projectRun.finalSnapshot.variables.boosted).toBe(1);
      expect(projectRun.finalSnapshot.variables.assetHook).toBe(1);
      const playerFinal = projectHeadless.getSnapshot();
      expect(playerFinal.entities.find((entity) => entity.id === "player")?.maxHp).toBe(5);
      // Хук изменил поведение: трасса/события отличаются от эталона.
      expect(projectRun.finalSnapshot).not.toEqual(baselineRun.finalSnapshot);
      expect(projectHeadless.debug().getError()).toBe("");
      expect(projectRun.traceFrames).not.toEqual(baselineRun.traceFrames);
      expect(projectRun.events).not.toEqual(baselineRun.events);
      // Слой assets заменил заглавный экран: скриншот title отличается.
      expect(projectRun.screenshots[0]?.phase).toBe("title");
      expect(projectRun.screenshots[0]?.hash).not.toBe(baselineRun.screenshots[0]?.hash);

      const modsState = JSON.parse(JSON.stringify(projectHeadless.debug().getModsState())) as {
        version: string;
        hookCount: number;
        hooks: Array<{ id: string; point: string; enabled: boolean; invocations: number; errors: number }>;
        warnings: string[];
        errors: string[];
      };
      expect(modsState.version).toBe(SDK_VERSION);
      expect(modsState.hookCount).toBe(2);
      const boostState = modsState.hooks.find((hook) => hook.id === "hook:boost-player");
      const assetState = modsState.hooks.find((hook) => hook.id === "hook:asset-marker");
      expect(boostState).toMatchObject({
        id: "hook:boost-player",
        point: "frame:before",
        enabled: true,
        errors: 0,
      });
      expect(assetState).toMatchObject({
        id: "hook:asset-marker",
        point: "frame:before",
        enabled: true,
        errors: 0,
      });
      expect(boostState!.invocations).toBeGreaterThan(0);
      expect(assetState!.invocations).toBeGreaterThan(0);
      expect(modsState.warnings).toEqual([]);
      expect(modsState.errors).toEqual([]);
      expect(projectHeadless.requests.fetches).toEqual([]);
      expect(
        projectHeadless.requests.images.every((url) => url.startsWith("data:image/png;base64,")),
      ).toBe(true);

      // Детерминизм: повторный запуск того же бандла даёт те же трассу/события/скриншоты.
      const second = await startHeadlessRemake({
        bundle: { pack: assembled.pack, assets: assetDataUrls },
        code: projectHeadless.code,
        search: "?demo=1",
      });
      try {
        const secondRun = second.runUntilTerminal({ maxFrames: 400 });
        expect(secondRun.traceFrames).toEqual(projectRun.traceFrames);
        expect(secondRun.events).toEqual(projectRun.events);
        expect(secondRun.screenshots).toEqual(projectRun.screenshots);
        const secondMods = JSON.parse(JSON.stringify(second.debug().getModsState())) as {
          hooks: Array<{ id: string; invocations: number }>;
        };
        expect(secondMods.hooks.map((hook) => [hook.id, hook.invocations])).toEqual(
          modsState.hooks.map((hook) => [hook.id, hook.invocations]),
        );
      } finally {
        second.dispose();
      }

      // Тот же пак и хуки собираются штатным Vite-конвейером builder (bundleRemakeRuntime).
      const builderCode = await bundleRemakeRuntime({
        pack: assembled.pack,
        assets: assetDataUrls,
      });
      const builderHeadless = await startHeadlessRemake({
        bundle: { pack: assembled.pack, assets: assetDataUrls },
        code: builderCode,
        search: "?demo=1",
      });
      try {
        const builderRun = builderHeadless.runUntilTerminal({ maxFrames: 400 });
        expect(builderRun.finalSnapshot).toEqual(projectRun.finalSnapshot);
        expect(builderRun.traceFrames).toEqual(projectRun.traceFrames);
        expect(builderRun.events).toEqual(projectRun.events);
        expect(builderRun.screenshots).toEqual(projectRun.screenshots);
        expect(builderHeadless.debug().getError()).toBe("");
        const builderMods = JSON.parse(JSON.stringify(builderHeadless.debug().getModsState())) as {
          hookCount: number;
          hooks: Array<{ id: string; invocations: number }>;
          errors: string[];
        };
        expect(builderMods.hookCount).toBe(2);
        expect(builderMods.errors).toEqual([]);
        expect(builderMods.hooks.every((hook) => hook.invocations > 0)).toBe(true);
      } finally {
        builderHeadless.dispose();
      }
    } finally {
      projectHeadless.dispose();
    }
  }, 120000);
});
