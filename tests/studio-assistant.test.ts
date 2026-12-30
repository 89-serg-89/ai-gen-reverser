// Этап 13.6: ИИ-ассистент Studio — контекст только Base Pack/markup/SDK,
// валидация предложений и подтверждение каждого изменения headless-прогоном.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";
import {
  buildBasePackFromRemakePack,
  type BasePack,
} from "@ai-gen-reverser/contracts/base-pack.js";
import {
  parseProjectJson,
  sealProject,
  type ProjectHookChange,
} from "@ai-gen-reverser/contracts/project.js";
import {
  STUDIO_ASSISTANT_EDIT_TYPES,
  STUDIO_ASSISTANT_SYSTEM_PROMPT,
  StudioAssistantError,
  buildStudioAssistantContext,
  isAssistantAllowedStudioEdit,
  parseStudioAssistantProposal,
  runStudioAssistant,
  type StudioAssistantModel,
} from "@ai-gen-reverser/studio/studio-assistant.js";
import {
  collectStudioEffectiveHooks,
  compileStudioHookHandler,
  runStudioHeadless,
} from "@ai-gen-reverser/studio/studio-headless.js";
import { startWebServer, type WebServerHandle } from "@ai-gen-reverser/studio/server.js";
import { createStudioProject } from "@ai-gen-reverser/studio/project-session.js";
import { buildSyntheticRemakeFixture } from "./helpers/remake-fixture.js";
import { makeTmpWorkspace } from "./helpers/fixture-rom.js";

let ws: ReturnType<typeof makeTmpWorkspace>;
let fixture: ReturnType<typeof buildSyntheticRemakeFixture>;
let base: BasePack;
let baseAssets: Map<string, Buffer>;

function makeModel(proposal: unknown): StudioAssistantModel & { calls: number; lastInput: unknown } {
  const model = {
    calls: 0,
    lastInput: null as unknown,
    async complete(input: { context: unknown }): Promise<string> {
      model.calls++;
      model.lastInput = input;
      return typeof proposal === "string" ? proposal : JSON.stringify(proposal);
    },
  };
  return model;
}

function writeExtracted(relPath: string, content: string | Buffer): void {
  const full = path.join(ws.root, "extracted", ...relPath.split("/"));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

beforeAll(() => {
  ws = makeTmpWorkspace();
  fixture = buildSyntheticRemakeFixture();
  baseAssets = new Map<string, Buffer>();
  for (const [assetPath, bytes] of fixture.assets) {
    baseAssets.set(assetPath, Buffer.from(bytes));
  }
  base = buildBasePackFromRemakePack(fixture.pack, {
    traces: [
      {
        id: "trace:demo",
        kind: "replay",
        description: "Synthetic input trace",
        hash: "0123456789abcdef",
        game: "dune",
        steps: 5,
        script: [{ frames: 5, input: 0 }],
      },
    ],
    markupExtras: {
      entities: [{ id: "entity:missile", name: "Missile", kind: "player" }],
      bindings: [
        {
          id: "binding:player-hp",
          kind: "memory",
          role: "hp",
          access: "read-write",
          address: "0xff0000",
        },
      ],
      events: [{ id: "event:input", name: "input", kind: "input" }],
      hooks: [
        {
          id: "hook:existing",
          name: "existing",
          point: "input:before",
          kind: "before",
          description: "Existing metadata hook",
        },
      ],
    },
  });
});

afterAll(() => {
  ws?.cleanup();
});

describe("этап 13.6: контекст и SDK-хуки", () => {
  it("контекст ограничен Base Pack, разметкой и SDK (без ROM-полей)", () => {
    const context = buildStudioAssistantContext({
      game: "dune",
      base,
      project: null,
      baseAssets,
    });
    expect(context.scope).toBe("base-pack+markup+sdk");
    expect(context.game).toBe("dune");
    expect(context.baseContentHash).toBe(base.contentHash);
    expect(context.basePack.palettes.map((entry) => entry.id)).toContain("title");
    expect(context.basePack.sprites.map((entry) => String(entry.id))).toContain("missile");
    expect(context.basePack.levels.map((entry) => String(entry.id))).toContain("arena");
    expect(context.markup.entities.map((entry) => entry.id)).toContain("entity:missile");
    expect(context.markup.bindings.map((entry) => entry.id)).toContain("binding:player-hp");
    expect(context.sdk.hookPoints.map((entry) => entry.point)).toContain("frame:before");
    const serialized = JSON.stringify(context);
    expect(serialized).not.toMatch(/\b(?:romPath|romFile)\b/);
    expect(serialized).not.toContain("MThd-synthetic-midi");
    // core-ассеты (включая romImage) не попадают в контекст LLM.
    const withCore = {
      ...base,
      assets: [
        ...base.assets,
        {
          ...base.assets[0]!,
          id: "asset:core:rom",
          path: "assets/core/program.linked.rom",
          kind: "core",
        },
      ],
    } as unknown as BasePack;
    const coreContext = buildStudioAssistantContext({
      game: "dune",
      base: withCore,
      project: null,
      baseAssets,
    });
    const coreSerialized = JSON.stringify(coreContext);
    expect(coreSerialized).not.toContain("assets/core/program.linked.rom");
    expect(coreSerialized).not.toContain('"kind":"core"');
  });

  it("SDK-хук компилируется в изолированном контексте и исполняется в headless", () => {
    const compiled = compileStudioHookHandler(
      '(ctx) => { if (ctx.phase === "title") ctx.setVariable("assistant", 1); }',
    );
    expect(typeof compiled.invoke).toBe("function");
    const payload = {
      hookId: "hook:test",
      hookName: "test",
      point: "frame:before",
      kind: "before",
      state: {
        phase: "title",
        frame: 1,
        timeMs: 0,
        missionTimeMs: 0,
        entities: [],
        playerId: null,
      },
      playerId: null,
      dtSeconds: 1 / 60,
      inputMask: 0,
    };
    expect(JSON.parse(compiled.invoke(JSON.stringify(payload)))).toEqual([
      { op: "setVariable", key: "assistant", value: 1 },
    ]);
    const assetsHandler = compileStudioHookHandler(
      '(ctx) => { if (ctx.assets.has("assets/levels/arena.json")) ctx.setVariable("seen", 1); if (ctx.assets.resolve("assets/levels/arena.json") === null) ctx.setVariable("noResolve", 1); }',
    );
    expect(
      JSON.parse(
        assetsHandler.invoke(
          JSON.stringify({
            ...payload,
            assets: [{ path: "assets/levels/arena.json", kind: "level", mediaType: "application/json" }],
          }),
        ),
      ),
    ).toEqual([
      { op: "setVariable", key: "seen", value: 1 },
      { op: "setVariable", key: "noResolve", value: 1 },
    ]);
    expect(() => compileStudioHookHandler("(ctx) => { import x from 'node:fs'; }")).toThrow();
    expect(() => compileStudioHookHandler("not a function")).toThrow();
    const effective = collectStudioEffectiveHooks(base, null, baseAssets);
    expect(effective.hooks).toEqual([]);
    expect(effective.issues).toEqual([]);
  });

  it("песочница handler'а блокирует побег к host-объектам и eval/Function/import", () => {
    const payload = JSON.stringify({
      hookId: "hook:escape",
      hookName: "escape",
      point: "frame:before",
      kind: "before",
      state: {
        phase: "title",
        frame: 1,
        timeMs: 0,
        missionTimeMs: 0,
        entities: [],
        playerId: null,
      },
      playerId: null,
      dtSeconds: 1 / 60,
      inputMask: 0,
    });
    const attempts = [
      '(ctx) => { const C = "con" + "structor"; const O = Object.getPrototypeOf(this); return O[C][C]("return pro" + "cess.version")(); }',
      '(ctx) => { const C = "con" + "structor"; return ctx.setVariable[C][C]("return pro" + "cess.version")(); }',
      '(ctx) => { const C = "con" + "structor"; return Object.getPrototypeOf(ctx)[C][C]("return pro" + "cess.version")(); }',
      '(ctx) => { return Function("return pro" + "cess.version")(); }',
      '(ctx) => { return eval("1 + 1"); }',
      '(ctx) => { return import("node:fs"); }',
      '(ctx) => { return WebAssembly.compile(new Uint8Array()); }',
      '(ctx) => { return process.version; }',
      '(ctx) => { return this.constructor.constructor("return pro" + "cess.version")(); }',
    ];
    for (const source of attempts) {
      const compiled = compileStudioHookHandler(source);
      expect(() => compiled.invoke(payload), source).toThrow();
    }
  });

  it("таймаут вызова handler'а прерывает бесконечный цикл", () => {
    const compiled = compileStudioHookHandler("(ctx) => { while (true) {} }");
    const startedAt = Date.now();
    expect(() =>
      compiled.invoke(
        JSON.stringify({
          hookId: "hook:loop",
          hookName: "loop",
          point: "frame:before",
          kind: "before",
          state: { phase: "title", frame: 1, timeMs: 0, missionTimeMs: 0, entities: [], playerId: null },
          playerId: null,
        }),
      ),
    ).toThrow(/timed out|invocation failed/i);
    expect(Date.now() - startedAt).toBeLessThan(1000);
  });

  it("headless-прогон детерминирован и возвращает digest/фазу", () => {
    const first = runStudioHeadless({
      game: "dune",
      base,
      project: null,
      baseAssets,
      maxFrames: 60,
    });
    const second = runStudioHeadless({
      game: "dune",
      base,
      project: null,
      baseAssets,
      maxFrames: 60,
    });
    expect(first.ok, first.error).toBe(true);
    expect(first.deterministic).toBe(true);
    expect(first.framesRun).toBeGreaterThan(0);
    expect(first.framesRun).toBeLessThanOrEqual(60);
    expect(first.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(second.digest).toBe(first.digest);
    expect(first.finalPhase).not.toBe("boot");
  });
});

describe("этап 13.6: предложения ассистента", () => {
  it("принимает валидную правку палитры и SDK-хук, каждую подтверждает headless-прогоном", async () => {
    const model = makeModel({
      message: "Тёплая палитра и авто-старт миссии через SDK-хук.",
      actions: [
        {
          kind: "edit",
          edit: { type: "palette-color", paletteId: "title", line: 0, index: 1, color: "#332211" },
          rationale: "Сделать титул теплее",
        },
        {
          kind: "hook-set",
          id: "hook:assistant-warmup",
          name: "assistantWarmup",
          point: "frame:before",
          hookKind: "before",
          handler: '(ctx) => { if (ctx.phase === "title") ctx.setVariable("warm", 1); }',
          description: "Warmup hook",
        },
      ],
    });
    const result = await runStudioAssistant({
      game: "dune",
      base,
      project: null,
      baseAssets,
      prompt: "Сделай палитру теплее и добавь хук",
      model,
      maxFrames: 60,
    });
    expect(result.ok).toBe(true);
    expect(result.accepted).toBe(2);
    expect(result.rejected).toBe(0);
    expect(result.actions.every((entry) => entry.status === "accepted")).toBe(true);
    expect(result.actions.every((entry) => entry.headless?.confirmed === true)).toBe(true);
    expect(result.baselineHeadless.ok).toBe(true);
    expect(result.finalHeadless.ok).toBe(true);
    expect(result.finalHeadless.hooks.registered).toBe(1);
    expect(result.finalHeadless.hooks.invocations).toBeGreaterThan(0);
    expect(result.project).not.toBeNull();
    const project = parseProjectJson(JSON.stringify(result.project));
    expect(project.provenance.source).toBe("llm");
    expect(project.layers.find((layer) => layer.id === "layer:studio-hooks")?.kind).toBe("hooks");
    expect(project.layers.find((layer) => layer.id === "layer:studio-palette")?.provenance.source).toBe("llm");
    // Запрос к модели содержал только безопасный контекст и системный промпт.
    expect(model.calls).toBe(1);
    const input = model.lastInput as { system: string; context: { scope: string } };
    expect(input.system).toContain("Studio");
    expect(input.system).toBe(STUDIO_ASSISTANT_SYSTEM_PROMPT);
    expect(input.context.scope).toBe("base-pack+markup+sdk");
  });

  it("отклоняет неизвестную цель без headless, а хук с ошибкой рантайма — по результату headless", async () => {
    const model = makeModel({
      message: "Пробуем правки",
      actions: [
        {
          kind: "edit",
          edit: { type: "palette-color", paletteId: "missing", line: 0, index: 0, color: "#000000" },
        },
        {
          kind: "hook-set",
          id: "hook:bad-runtime",
          name: "badRuntime",
          point: "frame:before",
          hookKind: "before",
          handler: '(ctx) => { throw new Error("boom"); }',
        },
        {
          kind: "hook-set",
          name: "badPoint",
          point: "frame:unknown",
          hookKind: "before",
          handler: "(ctx) => {}",
        },
        {
          kind: "hook-set",
          name: "replaceHook",
          point: "frame:before",
          hookKind: "replace",
          handler: "(ctx) => {}",
        },
        {
          kind: "hook-set",
          name: "forbiddenGlobals",
          point: "frame:before",
          hookKind: "before",
          handler: "(ctx) => { process.exit(0); }",
        },
        {
          kind: "edit",
          edit: { type: "track-title", trackId: "mainTheme", title: "Assistant Theme" },
        },
      ],
    });
    const result = await runStudioAssistant({
      game: "dune",
      base,
      project: null,
      baseAssets,
      prompt: "Проверь отклонения",
      model,
      maxFrames: 30,
    });
    const statuses = result.actions.map((entry) => [entry.index, entry.status]);
    expect(statuses).toEqual([
      [0, "rejected"],
      [1, "rejected"],
      [2, "rejected"],
      [3, "rejected"],
      [4, "rejected"],
      [5, "accepted"],
    ]);
    expect(result.accepted).toBe(1);
    expect(result.rejected).toBe(5);
    expect(result.actions[0]!.reason).toMatch(/Unknown palette/);
    expect(result.actions[1]!.headless?.confirmed).toBe(false);
    expect(result.actions[1]!.reason).toMatch(/headless confirmation failed/);
    expect(result.actions[2]!.reason).toMatch(/not in SDK allowlist/);
    expect(result.actions[3]!.reason).toMatch(/not allowed/);
    expect(result.actions[4]!.reason).toMatch(/forbidden identifier/);
    expect(result.finalHeadless.hooks.registered).toBe(0);
  });

  it("отклоняет хук с методом/эффектом чужой точки SDK", async () => {
    const result = await runStudioAssistant({
      game: "dune",
      base,
      project: null,
      baseAssets,
      prompt: "Неверные методы точек",
      model: makeModel({
        message: "Проверка контракта точек",
        actions: [
          {
            kind: "hook-set",
            id: "hook:phase-write",
            name: "phaseWrite",
            point: "phase:enter",
            hookKind: "after",
            handler: '(ctx) => { ctx.setVariable("bad", 1); }',
          },
          {
            kind: "hook-set",
            id: "hook:input-entity",
            name: "inputEntity",
            point: "input:before",
            hookKind: "before",
            handler: '(ctx) => { ctx.updateEntity("player", { x: 1 }); }',
          },
          {
            kind: "hook-set",
            id: "hook:frame-after-write",
            name: "frameAfterWrite",
            point: "frame:after",
            hookKind: "after",
            handler: '(ctx) => { ctx.setVariable("bad", 1); }',
          },
        ],
      }),
      maxFrames: 30,
    });
    expect(result.actions.map((entry) => entry.status)).toEqual([
      "rejected",
      "rejected",
      "rejected",
    ]);
    expect(result.actions[0]!.reason).toMatch(/headless confirmation failed/);
    expect(result.finalHeadless.hooks.registered).toBe(0);
  });

  it("принимает удаление SDK-хуков из Project и Base Pack markup, отклоняет неизвестный id", async () => {
    const first = await runStudioAssistant({
      game: "dune",
      base,
      project: null,
      baseAssets,
      prompt: "Добавь хук",
      model: makeModel({
        message: "Хук",
        actions: [
          {
            kind: "hook-set",
            id: "hook:temporary",
            name: "temporary",
            point: "frame:before",
            hookKind: "before",
            handler: '(ctx) => { ctx.setVariable("temp", 1); }',
          },
        ],
      }),
      maxFrames: 30,
    });
    expect(first.accepted).toBe(1);
    const second = await runStudioAssistant({
      game: "dune",
      base,
      project: first.project,
      baseAssets,
      prompt: "Убери хуки",
      model: makeModel({
        message: "Удаляем",
        actions: [
          { kind: "hook-remove", id: "hook:temporary" },
          { kind: "hook-remove", id: "hook:missing" },
          { kind: "hook-remove", id: "hook:existing" },
        ],
      }),
      maxFrames: 30,
    });
    expect(second.actions.map((entry) => entry.status)).toEqual([
      "accepted",
      "rejected",
      "accepted",
    ]);
    expect(second.actions[1]!.reason).toMatch(/not present/);
    expect(second.finalHeadless.ok).toBe(true);
    expect(second.finalHeadless.hooks.registered).toBe(0);
    const project = parseProjectJson(JSON.stringify(second.project));
    const hookLayer = project.layers.find((layer) => layer.id === "layer:studio-hooks");
    expect(hookLayer?.provenance.source).toBe("llm");
    expect(
      hookLayer?.changes.some(
        (change) =>
          change.targetId === "hook:temporary" &&
          (change as ProjectHookChange).op === "remove",
      ),
    ).toBe(true);
    expect(
      hookLayer?.changes.some(
        (change) =>
          change.targetId === "hook:existing" &&
          (change as ProjectHookChange).op === "remove",
      ),
    ).toBe(true);
  });

  it("отклоняет побег из песочницы, зависание и недетерминированный handler по headless", async () => {
    const startedAt = Date.now();
    const result = await runStudioAssistant({
      game: "dune",
      base,
      project: null,
      baseAssets,
      prompt: "Вредные хуки",
      model: makeModel({
        message: "Попытки",
        actions: [
          {
            kind: "hook-set",
            id: "hook:escape",
            name: "escape",
            point: "frame:before",
            hookKind: "before",
            handler:
              '(ctx) => { const C = "con" + "structor"; return Object.getPrototypeOf(this)[C][C]("return pro" + "cess.version")(); }',
          },
          {
            kind: "hook-set",
            id: "hook:loop",
            name: "loop",
            point: "frame:before",
            hookKind: "before",
            handler: "(ctx) => { while (true) {} }",
          },
          {
            kind: "hook-set",
            id: "hook:random",
            name: "random",
            point: "frame:before",
            hookKind: "before",
            handler: '(ctx) => { ctx.setVariable("r", Math.random()); }',
          },
        ],
      }),
      maxFrames: 10,
    });
    expect(Date.now() - startedAt).toBeLessThan(5000);
    expect(result.actions.map((entry) => entry.status)).toEqual([
      "rejected",
      "rejected",
      "rejected",
    ]);
    expect(result.actions[0]!.reason).toMatch(/headless confirmation failed/);
    expect(result.actions[1]!.reason).toMatch(/headless confirmation failed/);
    expect(result.actions[1]!.headless?.after.error).toMatch(/timed out|failed/i);
    expect(result.actions[2]!.reason).toMatch(/headless confirmation failed/);
    expect(result.actions[2]!.headless?.after.deterministic).toBe(false);
    expect(result.finalHeadless.hooks.registered).toBe(0);
  });

  it("обновляет provenance существующего слоя и отклоняет невалидный baseline", async () => {
    const manual = createStudioProject(base, {
      id: "project-manual",
      name: "Manual",
      provenance: { source: "manual", tool: "test" },
    });
    const withLayer = manual.addLayer({
      id: "layer:studio-palette",
      kind: "data",
      name: "Manual palettes",
      changes: [
        {
          id: "change:manual",
          targetId: "palette:title",
          op: "set",
          path: "lines.0.0",
          value: "#010101",
        },
      ],
    });
    const result = await runStudioAssistant({
      game: "dune",
      base,
      project: withLayer,
      baseAssets,
      prompt: "Поправь палитру",
      model: makeModel({
        message: "Палитра",
        actions: [
          {
            kind: "edit",
            edit: { type: "palette-color", paletteId: "title", line: 0, index: 1, color: "#222222" },
          },
        ],
      }),
      maxFrames: 30,
    });
    expect(result.accepted).toBe(1);
    const layer = result.project?.layers.find((entry) => entry.id === "layer:studio-palette");
    expect(layer?.provenance.source).toBe("llm");
    expect(layer?.provenance.tool).toBe("studio-assistant");

    const broken = manual.addLayer({
      id: "layer:broken-hooks",
      kind: "hooks",
      name: "Broken",
      changes: [
        {
          id: "change:broken",
          targetId: "hook:broken",
          op: "set",
          hook: {
            name: "broken",
            point: "frame:before",
            kind: "before",
            handler: "(ctx) => {",
          },
        },
      ],
    });
    await expect(
      runStudioAssistant({
        game: "dune",
        base,
        project: broken,
        baseAssets,
        prompt: "Почини",
        model: makeModel({ message: "Нет", actions: [] }),
        maxFrames: 5,
      }),
    ).rejects.toMatchObject({ status: 409 });
  });

  it("валидирует ответ модели через zod и нормализует fenced JSON", async () => {
    const fenced = '```json\n{"message":"ok","actions":[]}\n```';
    expect(parseStudioAssistantProposal(fenced).message).toBe("ok");
    expect(() => parseStudioAssistantProposal('{"message":"x","actions":[{"kind":"unknown"}]}')).toThrow(
      StudioAssistantError,
    );
    expect(() =>
      parseStudioAssistantProposal(
        JSON.stringify({
          message: "x",
          actions: Array.from({ length: 33 }, () => ({ kind: "hook-remove", id: "hook:x" })),
        }),
      ),
    ).toThrow(StudioAssistantError);
    expect(() =>
      parseStudioAssistantProposal(
        JSON.stringify({
          message: "x",
          actions: [
            {
              kind: "hook-set",
              name: "big",
              point: "frame:before",
              hookKind: "before",
              handler: "x".repeat(8193),
            },
          ],
        }),
      ),
    ).toThrow(StudioAssistantError);
    expect(() =>
      parseStudioAssistantProposal(
        JSON.stringify({
          message: "x",
          actions: [
            {
              kind: "hook-set",
              id: "bad-id",
              name: "bad",
              point: "frame:before",
              hookKind: "before",
              handler: "(ctx) => {}",
            },
          ],
        }),
      ),
    ).toThrow(StudioAssistantError);
    const model = makeModel("not json");
    await expect(
      runStudioAssistant({
        game: "dune",
        base,
        project: null,
        baseAssets,
        prompt: "сломай ответ",
        model,
        maxFrames: 10,
      }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      runStudioAssistant({
        game: "dune",
        base,
        project: null,
        baseAssets,
        prompt: "   ",
        model,
      }),
    ).rejects.toMatchObject({ status: 400 });
  });

  it("не принимает от LLM logic-override-* и пропускает только allowlist типов", async () => {
    expect(STUDIO_ASSISTANT_EDIT_TYPES).toContain("text-value");
    expect(isAssistantAllowedStudioEdit({ type: "logic-override-set" })).toBe(false);
    expect(isAssistantAllowedStudioEdit({ type: "logic-override-remove" })).toBe(false);
    expect(isAssistantAllowedStudioEdit({ type: "logic-mission-variable" })).toBe(false);
    for (const type of ["logic-override-set", "logic-override-remove"] as const) {
      const proposal =
        type === "logic-override-set"
          ? {
              kind: "edit",
              edit: {
                type,
                targetId: "open:readInput",
                code: "import fs from 'fs'; export function readInput() { return fs; }",
              },
            }
          : { kind: "edit", edit: { type, targetId: "open:readInput" } };
      expect(() =>
        parseStudioAssistantProposal(JSON.stringify({ message: "x", actions: [proposal] })),
      ).toThrow(StudioAssistantError);
    }
    expect(
      parseStudioAssistantProposal(
        JSON.stringify({
          message: "ok",
          actions: [
            { kind: "edit", edit: { type: "text-value", textId: "title", text: "New" } },
          ],
        }),
      ).message,
    ).toBe("ok");
    await expect(
      runStudioAssistant({
        game: "dune",
        base,
        project: null,
        baseAssets,
        prompt: "Запиши произвольный код",
        model: makeModel({
          message: "x",
          actions: [
            {
              kind: "edit",
              edit: {
                type: "logic-override-set",
                targetId: "open:readInput",
                code: "export function readInput() { return 0; }",
              },
            },
          ],
        }),
        maxFrames: 10,
      }),
    ).rejects.toMatchObject({ status: 422 });
  });
});

describe("этап 13.6: HTTP API и Studio UI ассистента", () => {
  let handle: WebServerHandle;
  let noModelHandle: WebServerHandle;
  let modelQueue: unknown[] = [];
  const model: StudioAssistantModel = {
    async complete(input) {
      const next = modelQueue.shift();
      if (next instanceof Error) throw next;
      if (typeof next === "function") {
        return await (next as () => string | Promise<string>)();
      }
      return typeof next === "string" ? next : JSON.stringify(next ?? { message: "empty", actions: [] });
    },
  };

  beforeAll(async () => {
    writeExtracted("assistant/remake/base/base.json", `${JSON.stringify(base, null, 2)}\n`);
    for (const [assetPath, bytes] of fixture.assets) {
      writeExtracted(`assistant/remake/base/${assetPath}`, Buffer.from(bytes));
    }
    writeExtracted(
      "assistant/manifest.json",
      JSON.stringify({ schemaVersion: 1, game: "assistant", ok: true, warnings: [] }),
    );
    writeExtracted("assistant-bad/remake/base/base.json", `${JSON.stringify(base, null, 2)}\n`);
    for (const [assetPath, bytes] of fixture.assets) {
      writeExtracted(`assistant-bad/remake/base/${assetPath}`, Buffer.from(bytes));
    }
    writeExtracted("assistant-bad/remake/project.json", "{ not valid json");
    handle = await startWebServer({
      extractedRoot: path.join(ws.root, "extracted"),
      host: "127.0.0.1",
      port: 0,
      assistantModel: model,
    });
    noModelHandle = await startWebServer({
      extractedRoot: path.join(ws.root, "extracted"),
      host: "127.0.0.1",
      port: 0,
    });
  });

  afterAll(async () => {
    if (handle) await handle.close();
    if (noModelHandle) await noModelHandle.close();
  });

  it("GET /api/assistant сообщает доступность и allowlist SDK", async () => {
    const response = await fetch(`${handle.url}/studio/assistant/api/assistant`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.available).toBe(true);
    expect(body.scope).toBe("base-pack+markup+sdk");
    expect(body.hookPoints).toContain("input:before");
    const noModel = await fetch(`${noModelHandle.url}/studio/assistant/api/assistant`);
    const noModelBody = (await noModel.json()) as Record<string, unknown>;
    expect(noModelBody.available).toBe(false);
  });

  it("POST /api/assistant применяет подтверждённые правки, сохраняет project.json и обновляет revision", async () => {
    const beforeState = (await (
      await fetch(`${handle.url}/studio/assistant/api/state`)
    ).json()) as { revision: string };
    modelQueue.push({
      message: "Меняем заголовок трека и добавляем палитру.",
      actions: [
        { kind: "edit", edit: { type: "track-title", trackId: "mainTheme", title: "AI Theme" } },
        { kind: "edit", edit: { type: "palette-color", paletteId: "title", line: 0, index: 2, color: "#123456" } },
      ],
    });
    const response = await fetch(`${handle.url}/studio/assistant/api/assistant`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "Обнови трек и палитру", maxFrames: 30 }),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, any>;
    expect(body.ok).toBe(true);
    expect(body.applied).toBe(true);
    expect(body.accepted).toBe(2);
    expect(body.rejected).toBe(0);
    expect(body.headless.baseline.ok).toBe(true);
    expect(body.headless.final.ok).toBe(true);
    expect(body.revision).not.toBe(beforeState.revision);
    const saved = parseProjectJson(
      fs.readFileSync(path.join(ws.root, "extracted", "assistant", "remake", "project.json"), "utf-8"),
    );
    expect(saved.provenance.source).toBe("llm");
    const paletteLayer = saved.layers.find((layer) => layer.id === "layer:studio-palette");
    expect(
      paletteLayer?.changes.some(
        (change) => "path" in change && change.path === "lines.0.2",
      ),
    ).toBe(true);
    // dry-run не меняет project.json.
    const savedBefore = fs.readFileSync(
      path.join(ws.root, "extracted", "assistant", "remake", "project.json"),
      "utf-8",
    );
    modelQueue.push({
      message: "Сухой прогон",
      actions: [{ kind: "edit", edit: { type: "track-loop", trackId: "mainTheme", loop: true } }],
    });
    const dry = await fetch(`${handle.url}/studio/assistant/api/assistant`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "Проверь без сохранения", apply: false, maxFrames: 30 }),
    });
    expect(dry.status).toBe(200);
    const dryBody = (await dry.json()) as Record<string, any>;
    expect(dryBody.ok).toBe(true);
    expect(dryBody.applied).toBe(false);
    expect(dryBody.accepted).toBe(1);
    expect(
      fs.readFileSync(path.join(ws.root, "extracted", "assistant", "remake", "project.json"), "utf-8"),
    ).toBe(savedBefore);
  });

  it("POST /api/assistant валидирует запрос, Origin, доступность модели и ответ модели", async () => {
    const empty = await fetch(`${handle.url}/studio/assistant/api/assistant`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: " " }),
    });
    expect(empty.status).toBe(400);
    const badOrigin = await fetch(`${handle.url}/studio/assistant/api/assistant`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://evil.example" },
      body: JSON.stringify({ prompt: "x" }),
    });
    expect(badOrigin.status).toBe(403);
    const noJson = await fetch(`${handle.url}/studio/assistant/api/assistant`, {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: "{}",
    });
    expect(noJson.status).toBe(415);
    const unauthorized = await fetch(`${noModelHandle.url}/studio/assistant/api/assistant`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "x" }),
    });
    expect(unauthorized.status).toBe(503);
    modelQueue.push("not-json");
    const badModel = await fetch(`${handle.url}/studio/assistant/api/assistant`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "x" }),
    });
    expect(badModel.status).toBe(422);
    modelQueue.push(new Error("network down"));
    const modelError = await fetch(`${handle.url}/studio/assistant/api/assistant`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "x" }),
    });
    expect(modelError.status).toBe(502);
    const wrongMethod = await fetch(`${handle.url}/studio/assistant/api/assistant`, {
      method: "PUT",
    });
    expect(wrongMethod.status).toBe(405);
    const head = await fetch(`${handle.url}/studio/assistant/api/assistant`, { method: "HEAD" });
    expect(head.status).toBe(200);
    const longPrompt = await fetch(`${handle.url}/studio/assistant/api/assistant`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "x".repeat(4001) }),
    });
    expect(longPrompt.status).toBe(400);
    const badApply = await fetch(`${handle.url}/studio/assistant/api/assistant`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "x", apply: "false" }),
    });
    expect(badApply.status).toBe(400);
    const badFrames = await fetch(`${handle.url}/studio/assistant/api/assistant`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "x", maxFrames: 5000 }),
    });
    expect(badFrames.status).toBe(400);
    const huge = await fetch(`${handle.url}/studio/assistant/api/assistant`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "x", padding: "y".repeat(70 * 1024) }),
    });
    expect(huge.status).toBe(413);
    const invalidProject = await fetch(`${handle.url}/studio/assistant-bad/api/assistant`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "x" }),
    });
    expect(invalidProject.status).toBe(409);
  });

  it("POST /api/assistant обнаруживает конкурентное изменение project.json и не перезаписывает его", async () => {
    const projectPath = path.join(
      ws.root,
      "extracted",
      "assistant",
      "remake",
      "project.json",
    );
    const original = fs.readFileSync(projectPath, "utf-8");
    const doc = JSON.parse(original) as Record<string, unknown>;
    doc.name = "Concurrent change";
    delete doc.contentHash;
    const concurrent = sealProject(doc);
    modelQueue.push(() => {
      fs.writeFileSync(projectPath, `${JSON.stringify(concurrent, null, 2)}\n`, "utf-8");
      return JSON.stringify({
        message: "Правка",
        actions: [{ kind: "edit", edit: { type: "track-loop", trackId: "mainTheme", loop: false } }],
      });
    });
    const response = await fetch(`${handle.url}/studio/assistant/api/assistant`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "Измени трек", maxFrames: 10 }),
    });
    expect(response.status).toBe(409);
    const body = (await response.json()) as Record<string, unknown>;
    expect(String(body.error)).toMatch(/changed while assistant was running/);
    expect(fs.readFileSync(projectPath, "utf-8")).toBe(`${JSON.stringify(concurrent, null, 2)}\n`);
    fs.writeFileSync(projectPath, original, "utf-8");
  });

  it("Studio UI содержит панель ассистента, а self-скрипт — обработчик формы", async () => {
    const page = await fetch(`${handle.url}/studio/assistant/`);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('data-panel="assistant"');
    expect(html).toContain("data-assistant-form");
    expect(html).toContain('data-assistant-url="/studio/assistant/api/assistant"');
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/i);
    const client = await fetch(`${handle.url}/studio/studio-client.js`);
    expect(client.status).toBe(200);
    const js = await client.text();
    expect(js).toContain("data-assistant-form");
    expect(js).toContain("submitAssistant");
    expect(js).not.toMatch(/\beval\s*\(/);
  });
});
