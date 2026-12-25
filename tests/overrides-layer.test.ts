// Этап 13.3: слой overrides — замена функции по имени/адресу с контрактом
// (входы/выходы/регистры/память), проверка совместимости и трасс.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import {
  buildBasePackFromRemakePack,
  type BasePack,
} from "@ai-gen-reverser/contracts/base-pack.js";
import {
  checkFunctionContractCompatibility,
  findExportedFunctionParams,
  functionContractSchema,
  inferFunctionContractFromSource,
  matchFunctionTarget,
  normalizeFunctionContract,
  parseSignatureContract,
  summarizeFunctionContract,
  verifyOverrideTraces,
  validateFunctionContract,
} from "@ai-gen-reverser/contracts/function-contracts.js";
import {
  createProjectForBase,
  parseProject,
  projectOverridesLayerSchema,
  sealProject,
  type Project,
} from "@ai-gen-reverser/contracts/project.js";
import {
  parseRemakePack,
  remakeOverrideSchema,
  validateRemakePack,
  type RemakeOverride,
  type RemakePack,
} from "@ai-gen-reverser/contracts/remake-pack.js";
import {
  RemakeAssemblyError,
  assembleRemakePack,
} from "@ai-gen-reverser/builder/remake-assemble.js";
import { createFunctionOverrides } from "@ai-gen-reverser/runtime/remake/function-overrides.js";
import { buildSyntheticRemakeFixture } from "./helpers/remake-fixture.js";
import { startHeadlessRemake } from "./helpers/headless-remake.js";
import { makeTmpWorkspace } from "./helpers/fixture-rom.js";

const BASE_CONTRACT = {
  inputs: ["mem", "input"],
  outputs: ["mask"],
  registers: { inputs: ["a0"], outputs: ["d0"], preserved: ["a1"] },
  memory: {
    reads: [{ address: "0xA10003", size: 1, access: "read" }],
    writes: [{ address: "0xFF0000", size: 2, access: "write" }],
  },
  preservesMemory: false,
  signature: "readInput(mem, input)",
};

const VALID_CODE = "export function readInput(mem, input) { return 1; }";

const VALID_TRACE = {
  id: "call-1",
  inputs: { mem: "mem", input: 1 },
  outputs: { mask: 1 },
  registers: {
    inputs: { a0: 0x1234 },
    outputs: { d0: 1 },
    preserved: { a1: { before: 7, after: 7 } },
  },
  memory: { reads: ["0xA10003"], writes: ["0xFF0000", "0xFF0001"] },
};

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

function makeProject(base: BasePack, layers: unknown[]): Project {
  return sealProject(
    createProjectForBase(base, {
      id: "project-13-3",
      name: "Overrides Project",
      provenance: { source: "manual", tool: "test", baseContentHash: base.contentHash },
      layers,
    }),
  );
}

function makeLogicBase(workspaceRoot: string) {
  const fixture = buildSyntheticRemakeFixture();
  const logicPath = "assets/logic/read_input.ts";
  const baseSource = "export function readInput(mem, input) { return 0; }";
  const baseDir = path.join(workspaceRoot, "base-overrides");
  fs.mkdirSync(path.join(baseDir, "assets", "logic"), { recursive: true });
  for (const [relPath, bytes] of fixture.assets) {
    const abs = path.join(baseDir, ...relPath.split("/"));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, bytes);
  }
  fs.writeFileSync(path.join(baseDir, "assets", "logic", "read_input.ts"), baseSource);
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
          signatures: ["readInput(mem, input)"],
          warnings: [],
        },
      ],
    },
    assets: [
      ...fixture.pack.assets,
      {
        path: logicPath,
        kind: "logic" as const,
        mediaType: "text/plain" as const,
        bytes: Buffer.byteLength(baseSource),
        sha256: crypto.createHash("sha256").update(Buffer.from(baseSource, "utf-8")).digest("hex"),
      },
    ],
  });
  const base = buildBasePackFromRemakePack(pack, {
    markup: {
      entities: [],
      functions: [
        {
          id: "function:readInput",
          key: "readInput",
          name: "readInput",
          address: "0x000200",
          endAddress: "0x00020E",
          signature: "readInput(mem, input)",
          implementation: "open",
          openLogicId: "open:readInput",
          signatures: ["readInput(mem, input)"],
          contract: BASE_CONTRACT,
        },
      ],
      bindings: [],
      hooks: [],
    },
    openLogic: {
      functions: [
        {
          id: "open:readInput",
          functionId: "function:readInput",
          name: "readInput",
          address: "0x000200",
          endAddress: "0x00020E",
          asset: logicPath,
          signature: "readInput(mem, input)",
          verifiedAgainstCore: false,
        },
      ],
    },
  });
  return { base, baseDir, fixture, logicPath };
}

describe("Этап 13.3: контракт функции и проверка совместимости", () => {
  it("разбирает контракт с входами/выходами/регистрами/памятью и defaults", () => {
    const contract = normalizeFunctionContract(BASE_CONTRACT);
    expect(contract.inputs).toEqual(["mem", "input"]);
    expect(contract.outputs).toEqual(["mask"]);
    expect(contract.registers).toEqual({ inputs: ["a0"], outputs: ["d0"], preserved: ["a1"] });
    expect(contract.memory.reads[0]).toMatchObject({ address: "0xA10003", size: 1, access: "read" });
    expect(contract.memory.writes[0]).toMatchObject({ address: "0xFF0000", size: 2, access: "write" });
    const minimal = functionContractSchema.parse({});
    expect(minimal.inputs).toEqual([]);
    expect(minimal.registers).toEqual({ inputs: [], outputs: [], preserved: [] });
    expect(minimal.memory).toEqual({ reads: [], writes: [] });
    expect(validateFunctionContract({ registers: { inputs: ["nope register"] } }).ok).toBe(false);
    expect(functionContractSchema.safeParse({ memory: { reads: [{ address: "0xZZ" }] } }).success).toBe(false);
  });

  it("выводит контракт из TS-исходника и строки-сигнатуры", () => {
    expect(findExportedFunctionParams("export function f(a: number, b = 1) { return a; }", "f")).toEqual(["a", "b"]);
    expect(findExportedFunctionParams("export const g = (x, y) => x + y;", "g")).toEqual(["x", "y"]);
    expect(findExportedFunctionParams("export const h = (a) => a;", "h")).toEqual(["a"]);
    expect(findExportedFunctionParams("function hidden() {}", "hidden")).toBeUndefined();
    const inferred = inferFunctionContractFromSource("export function foo(a, b) {}", "foo", "foo(a,b)");
    expect(inferred).toMatchObject({ inputs: ["a", "b"], signature: "foo(a,b)" });
    expect(parseSignatureContract("foo(a, b)")).toMatchObject({ inputs: ["a", "b"] });
    expect(summarizeFunctionContract(normalizeFunctionContract(BASE_CONTRACT))).toMatchObject({
      inputs: ["mem", "input"],
      registers: { preserved: ["a1"] },
    });
  });

  it("проверяет совместимость: входы/выходы/регистры/память/сигнатура/экспорт", () => {
    const ok = checkFunctionContractCompatibility(BASE_CONTRACT, BASE_CONTRACT, {
      functionName: "readInput",
      source: VALID_CODE,
    });
    expect(ok.ok).toBe(true);
    expect(ok.issues).toEqual([]);

    const missing = checkFunctionContractCompatibility(BASE_CONTRACT, {
      ...BASE_CONTRACT,
      outputs: [],
      registers: { inputs: ["a0"], outputs: ["d0"], preserved: [] },
    });
    expect(missing.ok).toBe(false);
    expect(missing.issues.join("\n")).toMatch(/missing base output 'mask'/);
    expect(missing.issues.join("\n")).toMatch(/does not preserve base register 'a1'/);

    const memory = checkFunctionContractCompatibility(BASE_CONTRACT, {
      ...BASE_CONTRACT,
      memory: { reads: [], writes: [{ address: "0x00FF0000", size: 1, access: "write" }] },
    });
    expect(memory.ok).toBe(false);
    expect(memory.issues.join("\n")).toMatch(/required memory write at 0xFF0000/);
    expect(memory.issues.join("\n")).toMatch(/required memory read at 0xA10003/);

    const writesWhenPreserved = checkFunctionContractCompatibility(
      { ...BASE_CONTRACT, preservesMemory: true, memory: { reads: [], writes: [] } },
      { ...BASE_CONTRACT, preservesMemory: true, memory: { reads: [], writes: [{ address: "0xFF0000" }] } },
    );
    expect(writesWhenPreserved.ok).toBe(false);
    expect(writesWhenPreserved.issues.join("\n")).toMatch(/preserves memory, but override declares memory writes/);

    const wrongSignature = checkFunctionContractCompatibility(BASE_CONTRACT, BASE_CONTRACT, {
      signature: "readInput(mem)",
    });
    expect(wrongSignature.ok).toBe(false);
    expect(wrongSignature.issues.join("\n")).toMatch(/differs from base signature/);

    const badSource = checkFunctionContractCompatibility(
      BASE_CONTRACT,
      normalizeFunctionContract({ ...BASE_CONTRACT, inputs: ["mem", "input", "extra"] }),
      { functionName: "readInput", source: "export function other(mem, input) { return 0; }" },
    );
    expect(badSource.ok).toBe(false);
    expect(badSource.issues.join("\n")).toMatch(/does not export function 'readInput'/);
  });

  it("проверяет наблюдения трасс против контракта", () => {
    const good = verifyOverrideTraces(BASE_CONTRACT, [VALID_TRACE]);
    expect(good.ok).toBe(true);
    expect(good.issues).toEqual([]);
    expect(good.coverage).toMatchObject({
      samples: 1,
      inputs: ["input", "mem"],
      outputs: ["mask"],
    });

    const bad = verifyOverrideTraces(BASE_CONTRACT, [
      {
        ...VALID_TRACE,
        outputs: { mask: 1, sneaky: 2 },
        registers: { preserved: { a1: { before: 7, after: 8 } } },
        memory: { reads: ["0xA10003"], writes: ["0xFF0004"] },
      },
    ]);
    expect(bad.ok).toBe(false);
    expect(bad.issues.join("\n")).toMatch(/undeclared output 'sneaky'/);
    expect(bad.issues.join("\n")).toMatch(/preserved register 'a1' changed/);
    expect(bad.issues.join("\n")).toMatch(/memory write at 0xFF0004 is outside the contract/);

    const writeWhenPreserved = verifyOverrideTraces(
      { inputs: [], outputs: [], preservesMemory: true },
      [{ memory: { reads: [], writes: ["0xFF0000"] } }],
    );
    expect(writeWhenPreserved.ok).toBe(false);
    expect(writeWhenPreserved.issues.join("\n")).toMatch(/violates preservesMemory=true/);

    const noSamples = verifyOverrideTraces(BASE_CONTRACT, []);
    expect(noSamples.ok).toBe(true);
    expect(noSamples.warnings.join("\n")).toMatch(/no trace samples/);
  });

  it("сопоставляет цель по ID, имени, ключу и адресу", () => {
    const fn = { id: "function:readInput", key: "readInput", name: "readInput", address: "0x000200" };
    expect(matchFunctionTarget(fn, "function:readInput")).toBe(true);
    expect(matchFunctionTarget(fn, "readInput")).toBe(true);
    expect(matchFunctionTarget(fn, "function:0x000200")).toBe(true);
    expect(matchFunctionTarget(fn, "0x200")).toBe(true);
    expect(matchFunctionTarget(fn, "READINPUT")).toBe(true);
    expect(matchFunctionTarget(fn, "function:other")).toBe(false);
  });
});

describe("Этап 13.3: Project и RemakePack overrides", () => {
  it("Project overrides layer принимает контракт с регистрами/памятью и трассы", () => {
    const parsed = projectOverridesLayerSchema.parse({
      ...layer("layer:overrides", "overrides", [
        {
          id: "change:override",
          op: "replace",
          targetId: "function:readInput",
          override: {
            code: VALID_CODE,
            signature: "readInput(mem, input)",
            contract: BASE_CONTRACT,
            traces: [VALID_TRACE],
          },
        },
      ]),
      contentHash: "a".repeat(64),
    });
    expect(parsed.kind).toBe("overrides");
    const change = parsed.changes[0];
    expect(change.op).toBe("replace");
    if (change.op === "replace") {
      expect(change.override.contract).toMatchObject({
        registers: { preserved: ["a1"] },
        memory: { writes: [{ address: "0xFF0000" }] },
      });
      expect(change.override.traces).toHaveLength(1);
    }
    // Старый формат контракта (inputs/outputs/preservesMemory) остаётся валидным.
    const legacy = projectOverridesLayerSchema.parse({
      ...layer("layer:legacy", "overrides", [
        {
          id: "change:legacy",
          op: "replace",
          targetId: "function:readInput",
          override: {
            code: "export function readInput() { return 1; }",
            contract: { inputs: ["memory"], outputs: ["mask"], preservesMemory: true },
          },
        },
      ]),
      contentHash: "a".repeat(64),
    });
    expect(legacy.changes[0]).toMatchObject({ op: "replace" });
    const wrapped = projectOverridesLayerSchema.safeParse({
      ...layer("layer:bad", "overrides", [
        {
          id: "change:bad",
          op: "replace",
          targetId: "function:readInput",
          override: {
            code: VALID_CODE,
            traces: [{ memory: { reads: ["nope"] } }],
          },
        },
      ]),
      contentHash: "a".repeat(64),
    });
    expect(wrapped.success).toBe(false);
  });

  it("валидирует RemakePack.overrides: ссылки, дубли и соответствие функции", () => {
    const fixture = buildSyntheticRemakeFixture();
    const logicPath = "assets/logic/tmp.ts";
    const withLogic = {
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
      assets: [
        ...fixture.pack.assets,
        {
          path: logicPath,
          kind: "logic",
          mediaType: "text/plain",
          bytes: 1,
          sha256: "a".repeat(64),
        },
      ],
    };
    const override = {
      id: "function:readInput",
      targetId: "function:readInput",
      name: "readInput",
      address: "0x000200",
      asset: logicPath,
      contract: BASE_CONTRACT,
    };
    const valid = parseRemakePack({ ...withLogic, overrides: [override] });
    expect(valid.overrides?.[0]).toMatchObject({ name: "readInput", address: "0x000200" });
    expect(remakeOverrideSchema.safeParse(override).success).toBe(true);
    expect(JSON.parse(JSON.stringify(valid)).overrides[0].contract.inputs).toEqual(["mem", "input"]);

    const unknownAsset = validateRemakePack({
      ...withLogic,
      overrides: [{ ...override, asset: "assets/logic/missing.ts" }],
    });
    expect(unknownAsset.success).toBe(false);
    if (!unknownAsset.success) expect(unknownAsset.errors.join("\n")).toMatch(/not declared in assets/);

    const unknownTarget = validateRemakePack({
      ...withLogic,
      overrides: [{ ...override, targetId: "function:nope", name: "nope" }],
    });
    expect(unknownTarget.success).toBe(false);
    if (!unknownTarget.success) expect(unknownTarget.errors.join("\n")).toMatch(/not declared in logic.functions/);

    const duplicate = validateRemakePack({
      ...withLogic,
      overrides: [override, { ...override }],
    });
    expect(duplicate.success).toBe(false);
    if (!duplicate.success) expect(duplicate.errors.join("\n")).toMatch(/duplicate override id/);

    const wrongAddress = validateRemakePack({
      ...withLogic,
      overrides: [{ ...override, address: "0x000400" }],
    });
    expect(wrongAddress.success).toBe(false);
    if (!wrongAddress.success) expect(wrongAddress.errors.join("\n")).toMatch(/does not match function/);
  });
});

describe("Этап 13.3: сборка Base + Project с overrides", () => {
  let ws: ReturnType<typeof makeTmpWorkspace>;
  beforeEach(() => {
    ws = makeTmpWorkspace();
  });
  afterEach(() => {
    ws.cleanup();
  });

  it("заменяет функцию по имени и по адресу, проверяет контракт и трассы, пишет pack.overrides", () => {
    const { base, baseDir, logicPath } = makeLogicBase(ws.root);
    const byName = makeProject(base, [
      layer("layer:overrides", "overrides", [
        {
          id: "change:read-input",
          op: "replace",
          targetId: "function:readInput",
          override: {
            code: VALID_CODE,
            signature: "readInput(mem, input)",
            contract: BASE_CONTRACT,
            traces: [VALID_TRACE],
          },
        },
      ]),
    ]);
    const assembled = assembleRemakePack({ base, project: byName, baseDirAbs: baseDir });
    expect(assembled.files.get(logicPath)!.toString("utf-8")).toBe(VALID_CODE);
    expect(assembled.pack.overrides).toHaveLength(1);
    expect(assembled.pack.overrides![0]).toMatchObject({
      id: "function:readInput",
      targetId: "function:readInput",
      name: "readInput",
      address: "0x000200",
      asset: logicPath,
      signature: "readInput(mem, input)",
    });
    expect(assembled.pack.overrides![0].contract.registers.preserved).toEqual(["a1"]);
    expect(assembled.report.overrides).toHaveLength(1);
    // База не изменена.
    expect(fs.readFileSync(path.join(baseDir, ...logicPath.split("/")), "utf-8")).not.toBe(VALID_CODE);

    const byAddress = makeProject(base, [
      layer("layer:overrides", "overrides", [
        {
          id: "change:by-address",
          op: "replace",
          targetId: "function:0x000200",
          override: {
            code: VALID_CODE,
            contract: BASE_CONTRACT,
          },
        },
      ]),
    ]);
    const assembledAddress = assembleRemakePack({ base, project: byAddress, baseDirAbs: baseDir });
    expect(assembledAddress.pack.overrides![0]).toMatchObject({
      name: "readInput",
      address: "0x000200",
      targetId: "function:0x000200",
    });

    const byPayloadName = makeProject(base, [
      layer("layer:overrides", "overrides", [
        {
          id: "change:by-name",
          op: "replace",
          targetId: "function:alias",
          override: {
            name: "readInput",
            code: VALID_CODE,
            contract: BASE_CONTRACT,
          },
        },
      ]),
    ]);
    const assembledByName = assembleRemakePack({ base, project: byPayloadName, baseDirAbs: baseDir });
    expect(assembledByName.pack.overrides![0]).toMatchObject({ name: "readInput", address: "0x000200" });
  });

  it("отклоняет несовместимый контракт и противоречащие трассе замены", () => {
    const { base, baseDir } = makeLogicBase(ws.root);
    const incompatible = makeProject(base, [
      layer("layer:overrides", "overrides", [
        {
          id: "change:bad-contract",
          op: "replace",
          targetId: "function:readInput",
          override: {
            code: VALID_CODE,
            contract: {
              ...BASE_CONTRACT,
              outputs: [],
              registers: { inputs: ["a0"], outputs: ["d0"], preserved: [] },
            },
          },
        },
      ]),
    ]);
    expect(() => assembleRemakePack({ base, project: incompatible, baseDirAbs: baseDir })).toThrow(
      RemakeAssemblyError,
    );
    expect(() => assembleRemakePack({ base, project: incompatible, baseDirAbs: baseDir })).toThrow(
      /incompatible with base contract.*missing base output.*does not preserve base register/,
    );

    const badTrace = makeProject(base, [
      layer("layer:overrides", "overrides", [
        {
          id: "change:bad-trace",
          op: "replace",
          targetId: "function:readInput",
          override: {
            code: VALID_CODE,
            contract: BASE_CONTRACT,
            traces: [
              {
                ...VALID_TRACE,
                memory: { reads: ["0xA10003"], writes: ["0xFF0010"] },
              },
            ],
          },
        },
      ]),
    ]);
    expect(() => assembleRemakePack({ base, project: badTrace, baseDirAbs: baseDir })).toThrow(
      /failed trace check.*memory write at 0xFF0010 is outside the contract/,
    );

    const wrongExport = makeProject(base, [
      layer("layer:overrides", "overrides", [
        {
          id: "change:wrong-export",
          op: "replace",
          targetId: "function:readInput",
          override: {
            code: "export function somethingElse() {}",
            contract: BASE_CONTRACT,
          },
        },
      ]),
    ]);
    expect(() => assembleRemakePack({ base, project: wrongExport, baseDirAbs: baseDir })).toThrow(
      /does not export function 'readInput'/,
    );
  });

  it("наследует контракт базы, если override не задал свой, и снимает override через remove", () => {
    const { base, baseDir } = makeLogicBase(ws.root);
    const inherited = makeProject(base, [
      layer("layer:overrides", "overrides", [
        {
          id: "change:inherit",
          op: "replace",
          targetId: "function:readInput",
          override: { code: VALID_CODE },
        },
      ]),
    ]);
    const assembled = assembleRemakePack({ base, project: inherited, baseDirAbs: baseDir });
    expect(assembled.pack.overrides![0].contract.inputs).toEqual(["mem", "input"]);
    expect(assembled.pack.overrides![0].contract.registers.preserved).toEqual(["a1"]);

    // remove без действующего override даёт предупреждение, но не падает.
    const remove = makeProject(base, [
      layer("layer:remove", "overrides", [
        { id: "change:remove", op: "remove", targetId: "function:readInput" },
      ]),
    ]);
    const removed = assembleRemakePack({ base, project: remove, baseDirAbs: baseDir });
    expect(removed.pack.overrides).toBeUndefined();
    expect(removed.report.warnings.join("\n")).toMatch(/remove for 'function:readInput'/);
  });
});

describe("Этап 13.3: Runtime-реестр overrides", () => {
  const override: RemakeOverride = {
    id: "function:readInput",
    targetId: "function:readInput",
    name: "readInput",
    address: "0x000200",
    asset: "assets/logic/read_input.ts",
    signature: "readInput(mem, input)",
    contract: normalizeFunctionContract(BASE_CONTRACT),
  };

  it("разрешает замену по ID/имени/адресу и проверяет трассы", () => {
    const warnings: string[] = [];
    const registry = createFunctionOverrides([override], { warnings });
    expect(registry.getByTargetId("function:readInput")).toBeDefined();
    expect(registry.getByName("readInput")).toBeDefined();
    expect(registry.getByAddress("0x200")).toBeDefined();
    expect(registry.resolve("function:0x000200")?.targetId).toBe("function:readInput");
    expect(registry.has("function:other")).toBe(false);
    expect(registry.summary()).toMatchObject({
      count: 1,
      entries: [{ name: "readInput", address: "0x000200" }],
      verifiedTraces: 0,
    });
    const good = registry.verifyTrace("readInput", [VALID_TRACE]);
    expect(good?.ok).toBe(true);
    const bad = registry.verifyTrace("0x000200", [{ ...VALID_TRACE, outputs: { unexpected: 1 } }]);
    expect(bad?.ok).toBe(false);
    expect(registry.summary().verifiedTraces).toBe(2);
    expect(registry.traceState()).toHaveLength(2);
    expect(registry.verifyTrace("unknown", [VALID_TRACE])).toBeUndefined();
  });

  it("отдаёт состояние overrides в headless-рантайме", async () => {
    const fixture = buildSyntheticRemakeFixture();
    const logicPath = "assets/logic/read_input.ts";
    const code = "export function readInput() { return 0; }";
    const assetBytes = Buffer.from(code, "utf-8");
    const pack: RemakePack = parseRemakePack({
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
      assets: [
        ...fixture.pack.assets,
        {
          path: logicPath,
          kind: "logic",
          mediaType: "text/plain",
          bytes: assetBytes.length,
          sha256: crypto.createHash("sha256").update(assetBytes).digest("hex"),
        },
      ],
      overrides: [
        {
          id: "function:readInput",
          targetId: "function:readInput",
          name: "readInput",
          address: "0x000200",
          asset: logicPath,
          contract: normalizeFunctionContract({ inputs: ["mem"], outputs: ["mask"], preservesMemory: true }),
        },
      ],
    });
    const assets = { ...fixture.assetDataUrls, [logicPath]: `data:text/plain;base64,${assetBytes.toString("base64")}` };
    const headless = await startHeadlessRemake({ bundle: { pack, assets } });
    try {
      const state = headless.debug().getOverridesState?.() as
        | { summary: { count: number; entries: Array<{ name: string; address: string }> }; warnings: string[] }
        | null;
      expect(state?.summary.count).toBe(1);
      expect(state?.summary.entries[0]).toMatchObject({ name: "readInput", address: "0x000200" });
    } finally {
      headless.dispose();
    }
  });
});
