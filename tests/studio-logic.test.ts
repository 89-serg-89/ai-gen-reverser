// Этап 17.6: правка логики в Studio (patches/overrides) и регрессия «до/после» по сценарию.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";
import {
  buildBasePackFromRemakePack,
  parseBasePack,
  type BasePack,
} from "@ai-gen-reverser/contracts/base-pack.js";
import {
  GAME_MODEL_FORMAT,
  GAME_MODEL_SCHEMA_VERSION,
  parseGameModel,
  parseGameModelJson,
  type GameModel,
} from "@ai-gen-reverser/contracts/game-model.js";
import {
  validateOpenLogicConfig,
  validateOpenLogicScenario,
} from "@ai-gen-reverser/contracts/open-logic.js";
import {
  REMAKE_PACK_SCHEMA_VERSION,
  parseRemakePack,
} from "@ai-gen-reverser/contracts/remake-pack.js";
import {
  applyUnifiedDiff,
  createUnifiedDiff,
} from "@ai-gen-reverser/contracts/project-patches.js";
import { normalizeFunctionContract } from "@ai-gen-reverser/contracts/function-contracts.js";
import { assembleRemakePack } from "@ai-gen-reverser/builder/remake-assemble.js";
import { exportRemakePack } from "@ai-gen-reverser/builder/remake-export.js";
import { runOpenLogicScenario } from "@ai-gen-reverser/runtime/remake/open-logic.js";
import { applyStudioEdit, StudioEditError } from "@ai-gen-reverser/studio/studio-edit.js";
import { applyStudioProjectPreview } from "@ai-gen-reverser/studio/studio-preview.js";
import {
  runStudioLogicRegression,
  StudioLogicRegressionError,
} from "@ai-gen-reverser/studio/logic-regression.js";
import { startWebServer, type WebServerHandle } from "@ai-gen-reverser/studio/server.js";
import { createStudioProject } from "@ai-gen-reverser/studio/project-session.js";
import { loadStudioWorkspace } from "@ai-gen-reverser/studio/studio-workspace.js";
import { makeTmpWorkspace } from "./helpers/fixture-rom.js";

const GAME = "logictest";
const MODEL_PATH = "assets/game-model/game_model.json";
const LOGIC_PATH = "assets/logic/read_input.ts";
const LOGIC_SOURCE = "export function readInput(input) {\n  return input;\n}\n";

function makeLogicModel(): GameModel {
  const width = 12;
  const height = 8;
  return parseGameModel({
    schemaVersion: GAME_MODEL_SCHEMA_VERSION,
    format: GAME_MODEL_FORMAT,
    game: GAME,
    maps: {
      arena: {
        name: "Arena",
        width,
        height,
        cellWidth: 8,
        cellHeight: 8,
        terrain: {
          sand: { name: "Sand", passable: true, buildable: true, movementCost: 1 },
        },
        cells: Array.from({ length: width * height }, () => "sand"),
        zones: [{ id: "base", kind: "start", x: 0, y: 0, width: 3, height: 3 }],
      },
    },
    resources: {
      credits: { name: "Credits", initial: 0, max: 1000 },
    },
    economy: { buildQueueMax: 4 },
    units: {
      infantry: {
        name: "Infantry",
        faction: "player",
        hp: 30,
        stats: { damage: 10, armor: 2, reloadTicks: 30 },
        speed: 40,
        attackRange: 2,
        width: 8,
        height: 8,
        cost: { credits: 50 },
        buildTimeMs: 500,
      },
      raider: {
        name: "Raider",
        faction: "enemy",
        hp: 20,
        stats: { damage: 5, armor: 1, reloadTicks: 60 },
        speed: 30,
        attackRange: 1,
        width: 8,
        height: 8,
      },
    },
    buildings: {
      refinery: {
        name: "Refinery",
        faction: "player",
        hp: 100,
        footprint: { width: 2, height: 2 },
        cost: { credits: 200 },
        buildTimeMs: 1000,
        incomePerSecond: { credits: 5 },
        storage: { credits: 500 },
      },
    },
    missions: {
      mission1: {
        name: "Mission 1",
        mapId: "arena",
        variables: { missionMs: 1000, stage: 0 },
        objectives: [
          {
            id: "primary",
            title: "Earn credits",
            kind: "primary",
            condition: { kind: "resourceAtLeast", resource: "credits", amount: 500 },
          },
        ],
        victory: {
          mode: "all",
          conditions: [{ kind: "objectiveComplete", objectiveId: "primary" }],
        },
        defeat: {
          mode: "any",
          conditions: [
            { kind: "timeElapsed", ms: 1000 },
            { kind: "variable", name: "stage", op: ">=", value: 1 },
          ],
        },
        spawns: [],
        scripts: [
          {
            id: "s1",
            trigger: { kind: "time", atMs: 100 },
            repeat: { everyMs: 50, maxRuns: 2 },
            actions: [
              { kind: "setVariable", name: "stage", op: "set", value: 1 },
              { kind: "message", text: "hello" },
              { kind: "addResource", resource: "credits", amount: 5 },
            ],
          },
        ],
      },
    },
    startMission: "mission1",
    scenes: {},
  });
}

function makeLogicScenarios() {
  const events = [
    { frame: 0, buttons: ["start"] },
    { frame: 1, buttons: [] },
    { frame: 2, buttons: ["c"] },
    { frame: 3, buttons: [] },
    { frame: 4, buttons: ["c"] },
    { frame: 5, buttons: [] },
  ];
  return [
    validateOpenLogicScenario({
      id: "victory-flow",
      frames: 40,
      rules: "auto",
      initialState: {
        phase: "menu",
        resources: { credits: 500 },
        entities: [{ id: "inf1", type: "infantry", cell: { x: 1, y: 1 } }],
      },
      events,
      checkpoints: [
        {
          id: "level",
          frame: 4,
          expected: { phase: "level", missionId: "mission1", resources: { credits: 500 } },
          checkFrame: false,
        },
        {
          id: "victory",
          frame: 5,
          expected: { phase: "victory", missionId: "mission1" },
          checkFrame: false,
        },
      ],
    }),
    validateOpenLogicScenario({
      id: "defeat-flow",
      frames: 40,
      rules: "auto",
      initialState: {
        phase: "menu",
        resources: { credits: 0 },
        entities: [{ id: "inf1", type: "infantry", cell: { x: 1, y: 1 } }],
      },
      events,
      checkpoints: [
        {
          id: "level",
          frame: 4,
          expected: { phase: "level", missionId: "mission1", resources: { credits: 0 } },
          checkFrame: false,
        },
        {
          id: "defeat",
          frame: 20,
          expected: { phase: "defeat", missionId: "mission1" },
          checkFrame: false,
        },
      ],
    }),
  ];
}

interface LogicFixture {
  base: BasePack;
  baseAssets: Map<string, Buffer>;
  modelText: string;
}

function makeLogicFixture(): LogicFixture {
  const model = makeLogicModel();
  const modelText = `${JSON.stringify(model, null, 2)}\n`;
  const pack = parseRemakePack({
    schemaVersion: REMAKE_PACK_SCHEMA_VERSION,
    game: GAME,
    title: "Logic Test",
    viewport: { width: 320, height: 224 },
    logic: {
      functions: [
        {
          name: "readInput",
          address: "0x000200",
          endAddress: "0x000210",
          asset: LOGIC_PATH,
          signatures: ["readInput(input)"],
          warnings: [],
        },
      ],
    },
    gameModel: MODEL_PATH,
    assets: [
      { path: MODEL_PATH, kind: "game-model", mediaType: "application/json" },
      { path: LOGIC_PATH, kind: "logic", mediaType: "text/plain" },
    ],
  });
  const base = buildBasePackFromRemakePack(pack, {
    openLogicScenarios: makeLogicScenarios(),
  });
  const baseAssets = new Map<string, Buffer>([
    [MODEL_PATH, Buffer.from(modelText, "utf-8")],
    [LOGIC_PATH, Buffer.from(LOGIC_SOURCE, "utf-8")],
  ]);
  return { base, baseAssets, modelText };
}

function previewModel(
  base: BasePack,
  baseAssets: ReadonlyMap<string, Buffer>,
  project: Parameters<typeof applyStudioProjectPreview>[0]["project"],
): GameModel {
  const preview = applyStudioProjectPreview({ base, project: project ?? null, baseAssets });
  const buffer = preview.assets.get(MODEL_PATH);
  expect(buffer).toBeDefined();
  return parseGameModelJson(buffer!.toString("utf-8"));
}

describe("этап 17.6: unify diff и сценарии в Base Pack", () => {
  it("createUnifiedDiff строит строго применимый diff и пустой для равных текстов", () => {
    const original = "{\n  \"a\": 1,\n  \"b\": 2,\n  \"c\": 3\n}\n";
    const updated = "{\n  \"a\": 1,\n  \"b\": 20,\n  \"c\": 3\n}\n";
    const diff = createUnifiedDiff(original, updated);
    expect(diff).toContain("@@");
    expect(applyUnifiedDiff(original, diff)).toBe(updated);
    expect(createUnifiedDiff(original, original)).toBe("");
  });

  it("Base Pack хранит сценарии openLogic и валидирует их", () => {
    const { base } = makeLogicFixture();
    const parsed = parseBasePack(base);
    expect(parsed.openLogic.scenarios.map((scenario) => scenario.id)).toEqual([
      "victory-flow",
      "defeat-flow",
    ]);
    const withoutScenarios = buildBasePackFromRemakePack(base.remake);
    expect(withoutScenarios.openLogic.scenarios).toEqual([]);
    expect(withoutScenarios.contentHash).not.toBe(base.contentHash);
  });

  it("exportRemakePack переносит remake.openLogic в Base Pack и предупреждает о битой секции", async () => {
    const ws = makeTmpWorkspace();
    try {
      const gameDir = path.join(ws.root, "extracted", GAME);
      fs.mkdirSync(gameDir, { recursive: true });
      fs.writeFileSync(
        path.join(gameDir, "manifest.json"),
        JSON.stringify({ schemaVersion: 1, game: GAME, ok: true, warnings: [] }),
      );
      const configDir = path.join(ws.root, "games-configs");
      fs.mkdirSync(configDir, { recursive: true });
      const scenario = makeLogicScenarios()[0]!;
      fs.writeFileSync(
        path.join(configDir, `${GAME}.json`),
        JSON.stringify({ id: GAME, name: "Logic Test", remake: { openLogic: { scenarios: [scenario] } } }),
      );
      const exported = await exportRemakePack({ workspaceRoot: ws.root, game: GAME });
      expect(exported.basePack.openLogic.scenarios.map((entry) => entry.id)).toEqual([
        scenario.id,
      ]);

      fs.writeFileSync(
        path.join(configDir, `${GAME}.json`),
        JSON.stringify({ id: GAME, name: "Logic Test", remake: { openLogic: { scenarios: [] } } }),
      );
      const malformed = await exportRemakePack({ workspaceRoot: ws.root, game: GAME });
      expect(malformed.basePack.openLogic.scenarios).toEqual([]);
      expect(malformed.warnings.some((warning) => warning.includes("remake.openLogic: invalid"))).toBe(
        true,
      );
    } finally {
      ws.cleanup();
    }
  });
});

describe("этап 17.6: структурированные правки логики → слой patches", () => {
  it("правит переменную миссии, цель, правило, ресурс, статы и скрипт одним diff-патчем", () => {
    const { base, baseAssets, modelText } = makeLogicFixture();
    const pack = parseRemakePack(base.remake);
    let project = null as Parameters<typeof applyStudioEdit>[0]["project"];
    const edits = [
      {
        edit: {
          type: "logic-mission-variable" as const,
          missionId: "mission1",
          name: "missionMs",
          value: 5000,
        },
        check: (model: GameModel) => expect(model.missions.mission1!.variables.missionMs).toBe(5000),
      },
      {
        edit: {
          type: "logic-objective-amount" as const,
          missionId: "mission1",
          objectiveId: "primary",
          amount: 2000,
        },
        check: (model: GameModel) => {
          const condition = model.missions.mission1!.objectives[0]!.condition;
          expect(condition.kind === "resourceAtLeast" && condition.amount).toBe(2000);
        },
      },
      {
        edit: {
          type: "logic-condition-number" as const,
          missionId: "mission1",
          outcome: "defeat" as const,
          conditionKind: "timeElapsed" as const,
          value: 700,
        },
        check: (model: GameModel) => {
          const condition = model.missions.mission1!.defeat.conditions.find(
            (entry) => entry.kind === "timeElapsed",
          );
          expect(condition?.kind === "timeElapsed" && condition.ms).toBe(700);
        },
      },
      {
        edit: {
          type: "logic-resource" as const,
          resourceId: "credits",
          field: "max" as const,
          value: 3000,
        },
        check: (model: GameModel) => expect(model.resources.credits!.max).toBe(3000),
      },
      {
        edit: {
          type: "logic-type-stat" as const,
          kind: "unit" as const,
          typeId: "infantry",
          field: "damage" as const,
          value: 22,
        },
        check: (model: GameModel) => expect(model.units.infantry!.stats.damage).toBe(22),
      },
      {
        edit: {
          type: "logic-script-value" as const,
          missionId: "mission1",
          scriptId: "s1",
          actionIndex: 1,
          field: "text" as const,
          value: "bye",
        },
        check: (model: GameModel) => {
          const action = model.missions.mission1!.scripts[0]!.actions[1]!;
          expect(action.kind === "message" && action.text).toBe("bye");
        },
      },
      {
        edit: {
          type: "logic-resource" as const,
          resourceId: "credits",
          field: "max" as const,
          value: null,
        },
        check: (model: GameModel) => expect(model.resources.credits!.max).toBeUndefined(),
      },
      {
        edit: {
          type: "logic-condition-number" as const,
          missionId: "mission1",
          outcome: "defeat" as const,
          conditionKind: "variable" as const,
          value: 2,
        },
        check: (model: GameModel) => {
          const condition = model.missions.mission1!.defeat.conditions.find(
            (entry) => entry.kind === "variable",
          );
          expect(condition?.kind === "variable" && condition.value).toBe(2);
        },
      },
      {
        edit: {
          type: "logic-type-stat" as const,
          kind: "building" as const,
          typeId: "refinery",
          field: "cost" as const,
          resource: "credits",
          value: 150,
        },
        check: (model: GameModel) =>
          expect(model.buildings.refinery!.cost.credits).toBe(150),
      },
      {
        edit: {
          type: "logic-type-stat" as const,
          kind: "building" as const,
          typeId: "refinery",
          field: "incomePerSecond" as const,
          resource: "credits",
          value: 7,
        },
        check: (model: GameModel) =>
          expect(model.buildings.refinery!.incomePerSecond?.credits).toBe(7),
      },
      {
        edit: {
          type: "logic-type-stat" as const,
          kind: "building" as const,
          typeId: "refinery",
          field: "storage" as const,
          resource: "credits",
          value: 600,
        },
        check: (model: GameModel) =>
          expect(model.buildings.refinery!.storage?.credits).toBe(600),
      },
      {
        edit: {
          type: "logic-script-value" as const,
          missionId: "mission1",
          scriptId: "s1",
          actionIndex: 0,
          field: "atMs" as const,
          value: 120,
        },
        check: (model: GameModel) => {
          const trigger = model.missions.mission1!.scripts[0]!.trigger;
          expect(trigger.kind === "time" && trigger.atMs).toBe(120);
        },
      },
      {
        edit: {
          type: "logic-script-value" as const,
          missionId: "mission1",
          scriptId: "s1",
          actionIndex: 0,
          field: "everyMs" as const,
          value: 75,
        },
        check: (model: GameModel) =>
          expect(model.missions.mission1!.scripts[0]!.repeat?.everyMs).toBe(75),
      },
      {
        edit: {
          type: "logic-script-value" as const,
          missionId: "mission1",
          scriptId: "s1",
          actionIndex: 0,
          field: "maxRuns" as const,
          value: 3,
        },
        check: (model: GameModel) =>
          expect(model.missions.mission1!.scripts[0]!.repeat?.maxRuns).toBe(3),
      },
      {
        edit: {
          type: "logic-script-value" as const,
          missionId: "mission1",
          scriptId: "s1",
          actionIndex: 0,
          field: "value" as const,
          value: 2,
        },
        check: (model: GameModel) => {
          const action = model.missions.mission1!.scripts[0]!.actions[0]!;
          expect(action.kind === "setVariable" && action.value).toBe(2);
        },
      },
      {
        edit: {
          type: "logic-script-value" as const,
          missionId: "mission1",
          scriptId: "s1",
          actionIndex: 2,
          field: "amount" as const,
          value: 9,
        },
        check: (model: GameModel) => {
          const action = model.missions.mission1!.scripts[0]!.actions[2]!;
          expect(action.kind === "addResource" && action.amount).toBe(9);
        },
      },
    ];
    let previewPack = pack;
    let previewAssets: ReadonlyMap<string, Buffer> = baseAssets;
    for (const entry of edits) {
      const result = applyStudioEdit({
        base,
        project,
        edit: entry.edit,
        pack: previewPack,
        assets: previewAssets,
        baseAssets,
      });
      expect(result.layerKind).toBe("patches");
      expect(result.layerId).toBe("layer:studio-logic-patch");
      const layer = result.project.layers.find((item) => item.id === "layer:studio-logic-patch")!;
      expect(layer.kind).toBe("patches");
      expect(layer.changes).toHaveLength(1);
      const change = layer.changes[0]!;
      expect(change).toMatchObject({ format: "diff" });
      project = result.project;
      const preview = applyStudioProjectPreview({ base, project, baseAssets });
      previewPack = preview.pack;
      previewAssets = preview.assets;
      // Каждая правка пересобирает единый diff от чистой базы, поэтому несколько
      // последовательных правок применяются строго и накапливаются.
      const patch = (change as { patch: string }).patch;
      expect(applyUnifiedDiff(modelText, patch)).toBe(
        `${JSON.stringify(previewModel(base, baseAssets, project), null, 2)}\n`,
      );
      entry.check(previewModel(base, baseAssets, project));
    }
    // Base Pack и исходные байты не изменились.
    expect(baseAssets.get(MODEL_PATH)!.toString("utf-8")).toBe(modelText);

    // Финальный diff применяется в Builder (assembleRemakePack) к ассетам базы.
    const ws = makeTmpWorkspace();
    try {
      const baseDir = path.join(ws.root, "base");
      fs.mkdirSync(path.join(baseDir, "assets", "game-model"), { recursive: true });
      fs.mkdirSync(path.join(baseDir, "assets", "logic"), { recursive: true });
      fs.writeFileSync(path.join(baseDir, "assets", "game-model", "game_model.json"), modelText);
      fs.writeFileSync(path.join(baseDir, "assets", "logic", "read_input.ts"), LOGIC_SOURCE);
      const assembly = assembleRemakePack({ base, project: project!, baseDirAbs: baseDir });
      const assembled = parseGameModelJson(
        assembly.files.get(MODEL_PATH)!.toString("utf-8"),
      );
      expect(assembled.missions.mission1!.variables.missionMs).toBe(5000);
      expect(assembled.resources.credits!.max).toBeUndefined();
      expect(assembled.units.infantry!.stats.damage).toBe(22);
      expect(assembled.buildings.refinery!.cost.credits).toBe(150);
      expect(assembled.buildings.refinery!.incomePerSecond?.credits).toBe(7);
    } finally {
      ws.cleanup();
    }
  });

  it("отклоняет неизвестные цели, невалидные значения и отсутствие изменений", () => {
    const { base, baseAssets } = makeLogicFixture();
    const pack = parseRemakePack(base.remake);
    const apply = (edit: Parameters<typeof applyStudioEdit>[0]["edit"]) =>
      applyStudioEdit({ base, project: null, edit, pack, assets: baseAssets, baseAssets });
    expect(() =>
      apply({ type: "logic-mission-variable", missionId: "nope", name: "x", value: 1 }),
    ).toThrow(StudioEditError);
    expect(() =>
      apply({ type: "logic-objective-amount", missionId: "mission1", objectiveId: "nope", amount: 1 }),
    ).toThrow(StudioEditError);
    expect(() =>
      apply({
        type: "logic-condition-number",
        missionId: "mission1",
        outcome: "defeat",
        conditionKind: "timeElapsed",
        value: -5,
      }),
    ).toThrow(/invalid game model/i);
    expect(() =>
      apply({ type: "logic-mission-variable", missionId: "mission1", name: "missionMs", value: 1000 }),
    ).toThrow(/does not change/i);
    expect(() =>
      apply({ type: "logic-type-stat", kind: "building", typeId: "infantry", field: "hp", value: 1 }),
    ).toThrow(StudioEditError);
    expect(() =>
      apply({ type: "logic-type-stat", kind: "building", typeId: "refinery", field: "armor", value: null }),
    ).toThrow(StudioEditError);
    expect(() =>
      apply({
        type: "logic-script-value",
        missionId: "mission1",
        scriptId: "s1",
        actionIndex: 0,
        field: "text",
        value: "nope",
      }),
    ).toThrow(StudioEditError);
    expect(() =>
      apply({
        type: "logic-resource",
        resourceId: "credits",
        field: "initial",
        value: null,
      }),
    ).toThrow(StudioEditError);
    expect(() =>
      apply({
        type: "logic-mission-variable",
        missionId: "__proto__",
        name: "polluted",
        value: 1,
      }),
    ).toThrow(StudioEditError);
    expect(() =>
      apply({
        type: "logic-type-stat",
        kind: "unit",
        typeId: "constructor",
        field: "hp",
        value: 1,
      }),
    ).toThrow(StudioEditError);
  });

  it("откатывает правку логики к базе без ручного редактирования project.json", () => {
    const { base, baseAssets, modelText } = makeLogicFixture();
    const pack = parseRemakePack(base.remake);
    const setVariable = {
      type: "logic-mission-variable" as const,
      missionId: "mission1",
      name: "missionMs",
      value: 5000,
    };
    const edited = applyStudioEdit({
      base,
      project: null,
      edit: setVariable,
      pack,
      assets: baseAssets,
      baseAssets,
    });
    const preview = applyStudioProjectPreview({
      base,
      project: edited.project,
      baseAssets,
    });
    const reverted = applyStudioEdit({
      base,
      project: edited.project,
      edit: { ...setVariable, value: 1000 },
      pack: preview.pack,
      assets: preview.assets,
      baseAssets,
    });
    expect(reverted.project.layers.some((layer) => layer.id === "layer:studio-logic-patch")).toBe(
      false,
    );
    expect(previewModel(base, baseAssets, reverted.project).missions.mission1!.variables.missionMs).toBe(
      1000,
    );

    // Добавленная через Studio переменная удаляется и снимает патч.
    const added = applyStudioEdit({
      base,
      project: null,
      edit: {
        type: "logic-mission-variable",
        missionId: "mission1",
        name: "extra",
        value: 7,
      },
      pack,
      assets: baseAssets,
      baseAssets,
    });
    const addedPreview = applyStudioProjectPreview({
      base,
      project: added.project,
      baseAssets,
    });
    expect(previewModel(base, baseAssets, added.project).missions.mission1!.variables.extra).toBe(7);
    const removed = applyStudioEdit({
      base,
      project: added.project,
      edit: {
        type: "logic-mission-variable",
        missionId: "mission1",
        name: "extra",
        value: null,
      },
      pack: addedPreview.pack,
      assets: addedPreview.assets,
      baseAssets,
    });
    expect(removed.project.layers.some((layer) => layer.id === "layer:studio-logic-patch")).toBe(
      false,
    );
    expect(previewModel(base, baseAssets, removed.project).missions.mission1!.variables.extra).toBeUndefined();

    // В слое с другим change на том же game_model.json откат логики удаляет только свой change.
    const session = createStudioProject(base, {
      id: "project-extra-patch",
      name: "Extra patch",
      provenance: { source: "manual", tool: "test" },
    });
    const modelAsset = base.assets.find((asset) => asset.path === MODEL_PATH)!;
    session.addLayer({
      id: "layer:studio-logic-patch",
      kind: "patches",
      name: "Mixed logic patch",
      changes: [
        {
          id: "change:extra",
          targetId: modelAsset.id,
          format: "text",
          patch: modelText,
        },
      ],
    } as Parameters<typeof session.addLayer>[0]);
    const mixed = session.project;
    const mixedEdited = applyStudioEdit({
      base,
      project: mixed,
      edit: setVariable,
      pack,
      assets: baseAssets,
      baseAssets,
    });
    const mixedPreview = applyStudioProjectPreview({
      base,
      project: mixedEdited.project,
      baseAssets,
    });
    const mixedReverted = applyStudioEdit({
      base,
      project: mixedEdited.project,
      edit: { ...setVariable, value: 1000 },
      pack: mixedPreview.pack,
      assets: mixedPreview.assets,
      baseAssets,
    });
    const mixedLayer = mixedReverted.project.layers.find(
      (layer) => layer.id === "layer:studio-logic-patch",
    )!;
    expect(mixedLayer.changes.map((change) => change.id)).toEqual(["change:extra"]);
  });
});

describe("этап 17.6: overrides в Studio preview", () => {
  it("сохраняет и применяет override открытой функции без правки сгенерированного кода", () => {
    const { base, baseAssets } = makeLogicFixture();
    const pack = parseRemakePack(base.remake);
    const result = applyStudioEdit({
      base,
      project: null,
      edit: {
        type: "logic-override-set",
        targetId: "open:readInput",
        code: "export function readInput(input) {\n  return input * 2;\n}\n",
        description: "Double input",
      },
      pack,
      assets: baseAssets,
      baseAssets,
    });
    expect(result.layerKind).toBe("overrides");
    expect(result.layerId).toBe("layer:studio-logic-override");
    const layer = result.project.layers.find((item) => item.id === "layer:studio-logic-override")!;
    expect(layer.kind).toBe("overrides");
    const change = layer.changes[0] as { op: string; override?: { code: string; contract: unknown } };
    expect(change.op).toBe("replace");
    expect(change.override?.code).toContain("input * 2");
    expect(change.override?.contract).toBeDefined();

    const preview = applyStudioProjectPreview({
      base,
      project: result.project,
      baseAssets,
    });
    expect(preview.assets.get(LOGIC_PATH)!.toString("utf-8")).toContain("input * 2");
    expect(preview.pack.overrides).toHaveLength(1);
    expect(preview.pack.overrides![0]).toMatchObject({
      targetId: "open:readInput",
      name: "readInput",
      address: "0x000200",
    });

    // Удаление возвращает базовый ассет в preview.
    const removed = applyStudioEdit({
      base,
      project: result.project,
      edit: { type: "logic-override-remove", targetId: "open:readInput" },
      pack: preview.pack,
      assets: preview.assets,
      baseAssets,
    });
    const removedPreview = applyStudioProjectPreview({
      base,
      project: removed.project,
      baseAssets,
    });
    expect(removedPreview.assets.get(LOGIC_PATH)!.toString("utf-8")).toBe(LOGIC_SOURCE);
    expect(removedPreview.pack.overrides).toBeUndefined();
    expect(removed.project.layers.some((layer) => layer.kind === "overrides")).toBe(false);
    expect(() =>
      applyStudioEdit({
        base,
        project: null,
        edit: { type: "logic-override-remove", targetId: "open:readInput" },
        pack,
        assets: baseAssets,
        baseAssets,
      }),
    ).toThrow(/Unknown override/);

    // Remove из Studio не трогает чужой (ручной/импортированный) слой overrides.
    const foreignSession = createStudioProject(base, {
      id: "project-foreign-overrides",
      name: "Foreign overrides",
      provenance: { source: "manual", tool: "test" },
    });
    foreignSession.addLayer({
      id: "layer:custom-overrides",
      kind: "overrides",
      name: "Custom overrides",
      changes: [
        {
          id: "change:custom-override",
          targetId: "open:readInput",
          op: "replace",
          override: {
            code: LOGIC_SOURCE,
            name: "readInput",
            address: "0x000200",
            contract: normalizeFunctionContract({}),
            traces: [],
          },
        },
      ],
    } as Parameters<typeof foreignSession.addLayer>[0]);
    expect(() =>
      applyStudioEdit({
        base,
        project: foreignSession.project,
        edit: { type: "logic-override-remove", targetId: "open:readInput" },
        pack,
        assets: baseAssets,
        baseAssets,
      }),
    ).toThrow(/Unknown override/);
    expect(foreignSession.project.layers[0]!.changes).toHaveLength(1);

    // Studio-override собирается Builder'ом; несовместимая арность отклоняется.
    const ws = makeTmpWorkspace();
    try {
      const baseDir = path.join(ws.root, "base");
      fs.mkdirSync(path.join(baseDir, "assets", "game-model"), { recursive: true });
      fs.mkdirSync(path.join(baseDir, "assets", "logic"), { recursive: true });
      fs.writeFileSync(path.join(baseDir, "assets", "game-model", "game_model.json"), baseAssets.get(MODEL_PATH)!);
      fs.writeFileSync(path.join(baseDir, "assets", "logic", "read_input.ts"), LOGIC_SOURCE);
      const assembly = assembleRemakePack({ base, project: result.project, baseDirAbs: baseDir });
      expect(assembly.files.get(LOGIC_PATH)!.toString("utf-8")).toContain("input * 2");
      expect(assembly.pack.overrides).toHaveLength(1);

      const incompatible = applyStudioEdit({
        base,
        project: null,
        edit: {
          type: "logic-override-set",
          targetId: "open:readInput",
          code: "export function readInput(input, extra) {\n  return input + extra;\n}\n",
        },
        pack,
        assets: baseAssets,
        baseAssets,
      });
      expect(() =>
        assembleRemakePack({ base, project: incompatible.project, baseDirAbs: baseDir }),
      ).toThrow(/accepts 2 parameter/);
    } finally {
      ws.cleanup();
    }

    // Код, не экспортирующий целевую функцию, отклоняется.
    expect(() =>
      applyStudioEdit({
        base,
        project: null,
        edit: {
          type: "logic-override-set",
          targetId: "open:readInput",
          code: "export function other(input) { return input; }",
        },
        pack,
        assets: baseAssets,
        baseAssets,
      }),
    ).toThrow(/does not export function 'readInput'/);
    expect(() =>
      applyStudioEdit({
        base,
        project: null,
        edit: {
          type: "logic-override-set",
          targetId: "open:missing",
          code: "export function missing() { return 1; }",
        },
        pack,
        assets: baseAssets,
        baseAssets,
      }),
    ).toThrow(StudioEditError);
  });
});

describe("этап 17.6: регрессия открытой логики «до/после»", () => {
  it("без правок сценарии не меняются и проходят", () => {
    const { base, baseAssets } = makeLogicFixture();
    const report = runStudioLogicRegression({ base, baseAssets });
    expect(report.format).toBe("open-logic-regression");
    expect(report.ok).toBe(true);
    expect(report.regressions).toBe(0);
    expect(report.changed).toBe(0);
    expect(report.scenarios.map((scenario) => [scenario.id, scenario.status])).toEqual([
      ["victory-flow", "unchanged"],
      ["defeat-flow", "unchanged"],
    ]);
    expect(report.scenarios.every((scenario) => scenario.beforePassed && scenario.afterPassed)).toBe(
      true,
    );
  });

  it("показывает изменение состояния без регрессии (message скрипта)", () => {
    const { base, baseAssets } = makeLogicFixture();
    const pack = parseRemakePack(base.remake);
    const edited = applyStudioEdit({
      base,
      project: null,
      edit: {
        type: "logic-script-value",
        missionId: "mission1",
        scriptId: "s1",
        actionIndex: 1,
        field: "text",
        value: "bye",
      },
      pack,
      assets: baseAssets,
      baseAssets,
    });
    const report = runStudioLogicRegression({
      base,
      baseAssets,
      before: null,
      after: edited.project,
    });
    expect(report.ok).toBe(true);
    expect(report.regressions).toBe(0);
    expect(report.changed).toBe(1);
    const defeat = report.scenarios.find((scenario) => scenario.id === "defeat-flow")!;
    expect(defeat.status).toBe("changed");
    expect(defeat.changed).toBe(true);
    const changedPaths = defeat.checkpoints.flatMap((checkpoint) =>
      checkpoint.changes.map((change) => change.path),
    );
    expect(changedPaths.some((entry) => entry.includes("messages"))).toBe(true);
  });

  it("фиксирует регрессию, когда правка логики ломает прохождение сценария", () => {
    const { base, baseAssets } = makeLogicFixture();
    const pack = parseRemakePack(base.remake);
    const edited = applyStudioEdit({
      base,
      project: null,
      edit: {
        type: "logic-mission-variable",
        missionId: "mission1",
        name: "stage",
        value: 1,
      },
      pack,
      assets: baseAssets,
      baseAssets,
    });
    const report = runStudioLogicRegression({
      base,
      baseAssets,
      before: null,
      after: edited.project,
    });
    expect(report.ok).toBe(false);
    expect(report.regressions).toBe(1);
    const victory = report.scenarios.find((scenario) => scenario.id === "victory-flow")!;
    expect(victory.status).toBe("regression");
    expect(victory.beforePassed).toBe(true);
    expect(victory.afterPassed).toBe(false);
    expect(victory.checkpoints.at(-1)!.afterMismatches.join("; ")).toContain("phase");
  });

  it("поддерживает выбор сценария и отклоняет неизвестный id", () => {
    const { base, baseAssets } = makeLogicFixture();
    const single = runStudioLogicRegression({
      base,
      baseAssets,
      scenarioIds: ["victory-flow"],
    });
    expect(single.scenarios.map((scenario) => scenario.id)).toEqual(["victory-flow"]);
    expect(() =>
      runStudioLogicRegression({ base, baseAssets, scenarioIds: ["missing"] }),
    ).toThrow(StudioLogicRegressionError);
  });

  it("различает fixed, error, пустой список сценариев и бюджет кадров", () => {
    const { base, baseAssets } = makeLogicFixture();
    const baseScenario = makeLogicScenarios()[0]!;
    const fixedScenario = validateOpenLogicScenario({
      ...baseScenario,
      id: "expect-defeat",
      checkpoints: baseScenario.checkpoints.map((checkpoint) =>
        checkpoint.id === "victory"
          ? {
              ...checkpoint,
              expected: { phase: "defeat", missionId: "mission1" },
            }
          : checkpoint,
      ),
    });
    const fixedBase = buildBasePackFromRemakePack(base.remake, {
      openLogicScenarios: [fixedScenario],
    });
    const pack = parseRemakePack(fixedBase.remake);
    const edited = applyStudioEdit({
      base: fixedBase,
      project: null,
      edit: {
        type: "logic-mission-variable",
        missionId: "mission1",
        name: "stage",
        value: 1,
      },
      pack,
      assets: baseAssets,
      baseAssets,
    });
    const fixedReport = runStudioLogicRegression({
      base: fixedBase,
      baseAssets,
      before: null,
      after: edited.project,
    });
    expect(fixedReport.ok).toBe(true);
    expect(fixedReport.scenarios[0]!.status).toBe("fixed");
    expect(fixedReport.scenarios[0]!.beforePassed).toBe(false);
    expect(fixedReport.scenarios[0]!.afterPassed).toBe(true);

    const emptyBase = buildBasePackFromRemakePack(base.remake);
    const emptyReport = runStudioLogicRegression({ base: emptyBase, baseAssets });
    expect(emptyReport.ok).toBe(true);
    expect(emptyReport.scenarios).toEqual([]);
    expect(emptyReport.warnings.join(" ")).toContain("no open-logic scenarios");

    // Битый game_model после правки даёт error, а не исключение.
    const session = createStudioProject(base, {
      id: "project-broken-model",
      name: "Broken model",
      provenance: { source: "manual", tool: "test" },
    });
    const modelAsset = base.assets.find((asset) => asset.path === MODEL_PATH)!;
    session.addLayer({
      id: "layer:broken-model",
      kind: "patches",
      name: "Broken model patch",
      changes: [
        { id: "change:broken-model", targetId: modelAsset.id, format: "text", patch: "not json" },
      ],
    } as Parameters<typeof session.addLayer>[0]);
    const errorReport = runStudioLogicRegression({
      base,
      baseAssets,
      before: null,
      after: session.project,
    });
    expect(errorReport.ok).toBe(false);
    expect(errorReport.error).toContain("not valid JSON");
    expect(errorReport.scenarios.every((scenario) => scenario.status === "error")).toBe(true);

    const tooManyFrames = [1, 2, 3, 4].map((index) =>
      validateOpenLogicScenario({
        id: `huge-${index}`,
        frames: 60_000,
        events: [],
        checkpoints: [{ frame: 0, expected: {}, checkFrame: false }],
      }),
    );
    const budgetBase = buildBasePackFromRemakePack(base.remake, {
      openLogicScenarios: tooManyFrames,
    });
    expect(() =>
      runStudioLogicRegression({ base: budgetBase, baseAssets }),
    ).toThrow(/budget exceeded/);
  });

  it("ограничивает список изменений checkpoint и показывает changed", () => {
    const { base, baseAssets } = makeLogicFixture();
    const moveScenario = validateOpenLogicScenario({
      id: "move-many",
      frames: 20,
      rules: "manual",
      initialState: {
        phase: "level",
        entities: Array.from({ length: 80 }, (_, index) => ({
          id: `u${index}`,
          type: "infantry",
          cell: { x: index % 12, y: Math.floor(index / 12) },
          order: { kind: "move", x: 88, y: 8 },
        })),
      },
      events: [],
      checkpoints: [{ id: "move", frame: 10, expected: {}, checkFrame: false }],
    });
    const moveBase = buildBasePackFromRemakePack(base.remake, {
      openLogicScenarios: [moveScenario],
    });
    const pack = parseRemakePack(moveBase.remake);
    const edited = applyStudioEdit({
      base: moveBase,
      project: null,
      edit: {
        type: "logic-type-stat",
        kind: "unit",
        typeId: "infantry",
        field: "speed",
        value: 80,
      },
      pack,
      assets: baseAssets,
      baseAssets,
    });
    const report = runStudioLogicRegression({
      base: moveBase,
      baseAssets,
      before: null,
      after: edited.project,
    });
    expect(report.ok).toBe(true);
    expect(report.changed).toBe(1);
    const scenario = report.scenarios[0]!;
    expect(scenario.status).toBe("changed");
    expect(scenario.checkpoints[0]!.changed).toBe(true);
    expect(scenario.checkpoints[0]!.changes.length).toBe(64);
  });
});

describe("этап 17.6: Studio HTTP маршруты логики и регрессии", () => {
  let ws: ReturnType<typeof makeTmpWorkspace>;
  let handle: WebServerHandle;
  let extractedRoot: string;
  let fixture: LogicFixture;

  beforeAll(async () => {
    ws = makeTmpWorkspace();
    extractedRoot = path.join(ws.root, "extracted");
    fixture = makeLogicFixture();
    const gameDir = path.join(extractedRoot, GAME);
    fs.mkdirSync(path.join(gameDir, "remake", "base", "assets", "game-model"), { recursive: true });
    fs.mkdirSync(path.join(gameDir, "remake", "base", "assets", "logic"), { recursive: true });
    fs.writeFileSync(
      path.join(gameDir, "remake", "base", "base.json"),
      `${JSON.stringify(fixture.base, null, 2)}\n`,
    );
    fs.writeFileSync(
      path.join(gameDir, "remake", "base", "assets", "game-model", "game_model.json"),
      fixture.modelText,
    );
    fs.writeFileSync(
      path.join(gameDir, "remake", "base", "assets", "logic", "read_input.ts"),
      LOGIC_SOURCE,
    );
    fs.writeFileSync(
      path.join(gameDir, "manifest.json"),
      JSON.stringify({ schemaVersion: 1, game: GAME, ok: true, warnings: [] }),
    );
    handle = await startWebServer({
      workspaceRoot: ws.root,
      extractedRoot,
      port: 0,
      host: "127.0.0.1",
    });
  });

  afterAll(async () => {
    await handle?.close();
    ws?.cleanup();
  });

  async function postJson(
    requestPath: string,
    body: unknown,
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const response = await fetch(`${handle.url}${requestPath}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  }

  it("снимок и страница Studio показывают логику и сценарии", async () => {
    const workspace = await loadStudioWorkspace(extractedRoot, GAME);
    expect(workspace.snapshot.logic.scenarios.map((scenario) => scenario.id)).toEqual([
      "victory-flow",
      "defeat-flow",
    ]);
    expect(workspace.snapshot.logic.missions[0]).toMatchObject({
      id: "mission1",
      variables: { missionMs: 1000, stage: 0 },
    });
    expect(workspace.snapshot.logic.openFunctions[0]).toMatchObject({
      id: "open:readInput",
      name: "readInput",
    });
    const page = await fetch(`${handle.url}/studio/${GAME}/`);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('id="panel-logic"');
    expect(html).toContain("logic-mission-variable");
    expect(html).toContain("data-logic-regression-form");
    expect(html).toContain("logic-override-set");
  });

  it("POST /api/edit сохраняет логику, отвечает регрессией и /api/logic-regression работает", async () => {
    const edit = await postJson(`/studio/${GAME}/api/edit`, {
      edit: {
        type: "logic-mission-variable",
        missionId: "mission1",
        name: "missionMs",
        value: 5000,
      },
    });
    expect(edit.status).toBe(200);
    expect(edit.body.ok).toBe(true);
    expect(edit.body.layerKind).toBe("patches");
    const regression = edit.body.logicRegression as {
      format: string;
      ok: boolean;
      changed: number;
      scenarios: Array<{ id: string; status: string }>;
    };
    expect(regression.format).toBe("open-logic-regression");
    expect(regression.scenarios.map((scenario) => scenario.id)).toEqual([
      "victory-flow",
      "defeat-flow",
    ]);

    const projectPath = path.join(extractedRoot, GAME, "remake", "project.json");
    const saved = JSON.parse(fs.readFileSync(projectPath, "utf-8")) as {
      layers: Array<{ kind: string; changes: Array<{ format?: string }> }>;
    };
    expect(saved.layers.some((layer) => layer.kind === "patches")).toBe(true);
    expect(
      saved.layers
        .filter((layer) => layer.kind === "patches")
        .flatMap((layer) => layer.changes)
        .some((change) => change.format === "diff"),
    ).toBe(true);

    const standalone = await postJson(`/studio/${GAME}/api/logic-regression`, {});
    expect(standalone.status).toBe(200);
    expect((standalone.body.report as { ok: boolean }).ok).toBe(true);
    const single = await postJson(`/studio/${GAME}/api/logic-regression`, {
      scenarioIds: ["victory-flow"],
    });
    expect(single.status).toBe(200);
    expect(
      (single.body.report as { scenarios: Array<{ id: string }> }).scenarios.map((item) => item.id),
    ).toEqual(["victory-flow"]);
    const unknown = await postJson(`/studio/${GAME}/api/logic-regression`, {
      scenarioIds: ["missing"],
    });
    expect(unknown.status).toBe(400);
    const unknownKey = await postJson(`/studio/${GAME}/api/logic-regression`, {
      scenarioIds: ["victory-flow"],
      unexpected: true,
    });
    expect(unknownKey.status).toBe(400);
    const tooMany = await postJson(`/studio/${GAME}/api/logic-regression`, {
      scenarioIds: Array.from({ length: 17 }, (_, index) => `s${index}`),
    });
    expect(tooMany.status).toBe(400);

    // Правка, ломающая сценарий победы, возвращает регрессию в ответе edit.
    const breaking = await postJson(`/studio/${GAME}/api/edit`, {
      edit: {
        type: "logic-mission-variable",
        missionId: "mission1",
        name: "stage",
        value: 1,
      },
    });
    expect(breaking.status).toBe(200);
    const breakingRegression = breaking.body.logicRegression as {
      ok: boolean;
      regressions: number;
    };
    expect(breakingRegression.ok).toBe(false);
    expect(breakingRegression.regressions).toBe(1);
  });

  it("откат логики и remove override через /api/edit убирают пустые слои и возвращают регрессию", async () => {
    // Возврат обеих правок к базе снимает слой patches.
    const revertStage = await postJson(`/studio/${GAME}/api/edit`, {
      edit: {
        type: "logic-mission-variable",
        missionId: "mission1",
        name: "stage",
        value: 0,
      },
    });
    expect(revertStage.status).toBe(200);
    expect(revertStage.body.logicRegression).toBeDefined();
    const revertMission = await postJson(`/studio/${GAME}/api/edit`, {
      edit: {
        type: "logic-mission-variable",
        missionId: "mission1",
        name: "missionMs",
        value: 1000,
      },
    });
    expect(revertMission.status).toBe(200);
    const projectPath = path.join(extractedRoot, GAME, "remake", "project.json");
    const afterRevert = JSON.parse(fs.readFileSync(projectPath, "utf-8")) as {
      layers: Array<{ kind: string }>;
    };
    expect(afterRevert.layers.some((layer) => layer.kind === "patches")).toBe(false);

    const overrideSet = await postJson(`/studio/${GAME}/api/edit`, {
      edit: {
        type: "logic-override-set",
        targetId: "open:readInput",
        code: "export function readInput(input) {\n  return input + 1;\n}\n",
      },
    });
    expect(overrideSet.status).toBe(200);
    expect(overrideSet.body.layerKind).toBe("overrides");
    expect(overrideSet.body.logicRegression).toBeDefined();
    const overrideRemove = await postJson(`/studio/${GAME}/api/edit`, {
      edit: { type: "logic-override-remove", targetId: "open:readInput" },
    });
    expect(overrideRemove.status).toBe(200);
    expect(overrideRemove.body.logicRegression).toBeDefined();
    const afterRemove = JSON.parse(fs.readFileSync(projectPath, "utf-8")) as {
      layers: Array<{ kind: string }>;
    };
    expect(afterRemove.layers.some((layer) => layer.kind === "overrides")).toBe(false);
    const removeAgain = await postJson(`/studio/${GAME}/api/edit`, {
      edit: { type: "logic-override-remove", targetId: "open:readInput" },
    });
    expect(removeAgain.status).toBe(400);
  });
});

describe("этап 17.6: Dune-конфиг и первая миссия от меню до победы/поражения", () => {
  const config = JSON.parse(
    fs.readFileSync(path.resolve("workspace/games-configs/dune.json"), "utf-8"),
  ) as { remake: { openLogic?: unknown } };
  const scenarios = validateOpenLogicConfig(config.remake.openLogic).scenarios;
  const modelPath = path.resolve("workspace/extracted/dune/game-model/game_model.json");

  it("сценарии dune-mission1 структурно корректны (выполняется в CI без модели)", () => {
    for (const id of ["dune-mission1-victory", "dune-mission1-defeat"]) {
      expect(scenarios.some((scenario) => scenario.id === id)).toBe(true);
    }
    const duneMissionScenarios = scenarios.filter((entry) =>
      entry.id.startsWith("dune-mission1-"),
    );
    expect(duneMissionScenarios).toHaveLength(2);
    for (const scenario of duneMissionScenarios) {
      expect(scenario.rules).toBe("auto");
      expect(scenario.initialState?.phase).toBe("menu");
      expect(scenario.events.some((event) => event.buttons.includes("start"))).toBe(true);
      expect(scenario.checkpoints.map((checkpoint) => checkpoint.expected.phase)).toEqual(
        scenario.id.endsWith("defeat") ? ["level", "defeat"] : ["level", "victory"],
      );
      expect(scenario.checkpoints.at(-1)!.expected.missionId).toBe("atreides_mission1");
    }
  });

  it.skipIf(!fs.existsSync(modelPath))(
    "сценарии dune-mission1 проходят на извлечённой модели Dune",
    () => {
      const model = parseGameModelJson(fs.readFileSync(modelPath, "utf-8"));
      const victory = scenarios.find((scenario) => scenario.id === "dune-mission1-victory")!;
      const defeat = scenarios.find((scenario) => scenario.id === "dune-mission1-defeat")!;
      const victoryReport = runOpenLogicScenario(model, victory);
      expect(victoryReport.passed, JSON.stringify(victoryReport.checkpoints)).toBe(true);
      expect(victoryReport.checkpoints.map((checkpoint) => checkpoint.state.phase)).toEqual([
        "level",
        "victory",
      ]);
      expect(victoryReport.checkpoints[1]!.state.missionId).toBe("atreides_mission1");
      const defeatReport = runOpenLogicScenario(model, defeat);
      expect(defeatReport.passed, JSON.stringify(defeatReport.checkpoints)).toBe(true);
      expect(defeatReport.checkpoints.map((checkpoint) => checkpoint.state.phase)).toEqual([
        "level",
        "defeat",
      ]);
      expect(defeatReport.checkpoints[1]!.state.missionId).toBe("atreides_mission1");
    },
  );
});
