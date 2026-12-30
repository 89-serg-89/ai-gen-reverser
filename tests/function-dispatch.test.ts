import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { PNG } from "pngjs";
import {
  buildBasePackFromRemakePack,
  type BasePack,
} from "@ai-gen-reverser/contracts/base-pack.js";
import {
  FUNCTION_DISPATCH_FORMAT,
  FunctionDispatchValidationError,
  resolveFunctionDispatchPlan,
  validateFunctionDispatchPlan,
} from "@ai-gen-reverser/contracts/function-dispatch.js";
import {
  FunctionDispatchError,
  createFunctionDispatcher,
  type NativeFunctionProvider,
} from "@ai-gen-reverser/runtime/remake/function-dispatcher.js";
import { buildRemakeWeb } from "@ai-gen-reverser/builder/remake-build.js";
import { compileLinkedCore } from "@ai-gen-reverser/extractor/core/m68k-linked-core.js";
import { buildExactCoreArtifact } from "@ai-gen-reverser/extractor/core/exact-core.js";
import { buildSyntheticRemakeFixture } from "./helpers/remake-fixture.js";
import { makeTmpWorkspace } from "./helpers/fixture-rom.js";

import type { RemakeOverride } from "@ai-gen-reverser/contracts/remake-pack.js";

const EMPTY_CONTRACT = {
  inputs: [] as string[],
  outputs: [] as string[],
  registers: { inputs: [] as string[], outputs: [] as string[], preserved: [] as string[] },
  memory: { reads: [] as never[], writes: [] as never[] },
};

function overrideEntry(
  id: string,
  targetId: string,
  name: string,
  address: string,
  asset: string,
): RemakeOverride {
  return {
    id,
    targetId,
    name,
    address,
    asset,
    contract: EMPTY_CONTRACT,
  };
}

function openBase(): BasePack {
  const { pack } = buildSyntheticRemakeFixture();
  return buildBasePackFromRemakePack(pack, {
    core: {
      mode: "recompiled",
      artifact: "assets/core/exact-core.json",
      functions: [
        { id: "function:0x000100", name: "nativeOne", address: "0x000100", implementation: "native" },
        { id: "function:0x000200", name: "openOne", address: "0x000200", implementation: "native" },
        { id: "function:0x000300", name: "nativeTwo", address: "0x000300", implementation: "native" },
      ],
    },
    openLogic: {
      functions: [
        {
          id: "open:openOne",
          functionId: "function:0x000200",
          name: "openOne",
          address: "0x000200",
          asset: "assets/logic/open_one.ts",
          verifiedAgainstCore: true,
        },
      ],
    },
    markup: {
      functions: [
        {
          id: "function:0x000100",
          key: "nativeOne",
          name: "nativeOne",
          address: "0x000100",
          implementation: "native",
        },
        {
          id: "function:0x000200",
          key: "openOne",
          name: "openOne",
          address: "0x000200",
          implementation: "open",
          openLogicId: "open:openOne",
        },
        {
          id: "function:0x000300",
          key: "nativeTwo",
          name: "nativeTwo",
          address: "0x000300",
          implementation: "native",
        },
      ],
    },
    extraAssets: [
      {
        path: "assets/core/exact-core.json",
        kind: "core",
        mediaType: "application/json",
        bytes: 2,
        sha256: "1".repeat(64),
      },
      {
        path: "assets/logic/open_one.ts",
        kind: "logic",
        mediaType: "text/plain",
        bytes: 2,
        sha256: "2".repeat(64),
      },
    ],
  });
}

function openOnlyBase(): BasePack {
  const { pack } = buildSyntheticRemakeFixture();
  return buildBasePackFromRemakePack(pack, {
    core: {
      mode: "recompiled",
      artifact: "assets/core/exact-core.json",
      functions: [
        { id: "function:0x000200", name: "openOne", address: "0x000200", implementation: "native" },
      ],
    },
    openLogic: {
      functions: [
        {
          id: "open:openOne",
          functionId: "function:0x000200",
          name: "openOne",
          address: "0x000200",
          asset: "assets/logic/open_one.ts",
          verifiedAgainstCore: true,
        },
      ],
    },
    markup: {
      functions: [
        {
          id: "function:0x000200",
          key: "openOne",
          name: "openOne",
          address: "0x000200",
          implementation: "open",
          openLogicId: "open:openOne",
        },
      ],
    },
    extraAssets: [
      {
        path: "assets/core/exact-core.json",
        kind: "core",
        mediaType: "application/json",
        bytes: 2,
        sha256: "1".repeat(64),
      },
      {
        path: "assets/logic/open_one.ts",
        kind: "logic",
        mediaType: "text/plain",
        bytes: 2,
        sha256: "2".repeat(64),
      },
    ],
  });
}

describe("этап 17.5: диспетчер native/open/override", () => {
  it("local-oracle: native/open/override разрешены, карта детерминирована", () => {
    const base = openBase();
    const plan = resolveFunctionDispatchPlan(base, { mode: "local-oracle" });
    expect(plan.format).toBe(FUNCTION_DISPATCH_FORMAT);
    expect(plan.ok).toBe(true);
    expect(plan.violations).toEqual([]);
    expect(plan.entries.map((entry) => [entry.address, entry.implementation])).toEqual([
      ["0x000100", "native"],
      ["0x000200", "open"],
      ["0x000300", "native"],
    ]);
    expect(plan.summary).toEqual({ total: 3, native: 2, open: 1, override: 0, unresolved: 0 });
    expect(plan.entries[1]).toMatchObject({
      id: "function:0x000200",
      requestedImplementation: "open",
      openLogicId: "open:openOne",
      openLogicAsset: "assets/logic/open_one.ts",
      coreArtifact: "assets/core/exact-core.json",
    });
    expect(validateFunctionDispatchPlan(plan)).toEqual(plan);
    expect(resolveFunctionDispatchPlan(base, { mode: "local-oracle" })).toEqual(plan);

    const overridden = resolveFunctionDispatchPlan(base, {
      mode: "local-oracle",
      overrides: [
        overrideEntry(
          "function:override-native-two",
          "function:0x000300",
          "nativeTwo",
          "0x000300",
          "assets/logic/override_two.ts",
        ),
      ],
    });
    expect(overridden.ok).toBe(true);
    expect(overridden.entries[2]).toMatchObject({
      implementation: "override",
      requestedImplementation: "native",
      overrideId: "function:override-native-two",
      asset: "assets/logic/override_two.ts",
    });
    expect(overridden.summary).toEqual({ total: 3, native: 1, open: 1, override: 1, unresolved: 0 });
  });

  it("published-remake требует все игровые функции open (override только поверх open)", () => {
    const base = openBase();
    const published = resolveFunctionDispatchPlan(base, { mode: "published-remake" });
    expect(published.ok).toBe(false);
    expect(published.violations).toHaveLength(2);
    expect(published.violations.join("\n")).toContain("function 'function:0x000100'");
    expect(published.violations.join("\n")).toContain("not allowed in published remake");
    expect(published.summary).toEqual({ total: 3, native: 2, open: 1, override: 0, unresolved: 0 });

    const overrideNative = resolveFunctionDispatchPlan(base, {
      mode: "published-remake",
      overrides: [
        overrideEntry(
          "function:override-native",
          "function:0x000100",
          "nativeOne",
          "0x000100",
          "assets/logic/override.ts",
        ),
      ],
    });
    expect(overrideNative.ok).toBe(false);
    expect(overrideNative.violations.join("\n")).toContain("override over native is not allowed");

    const openOnly = openOnlyBase();
    const ok = resolveFunctionDispatchPlan(openOnly, { mode: "published-remake" });
    expect(ok.ok).toBe(true);
    expect(ok.summary).toEqual({ total: 1, native: 0, open: 1, override: 0, unresolved: 0 });

    const overrideOpen = resolveFunctionDispatchPlan(openOnly, {
      mode: "published-remake",
      overrides: [
        overrideEntry(
          "function:override-open",
          "function:0x000200",
          "openOne",
          "0x000200",
          "assets/logic/override_open.ts",
        ),
      ],
    });
    expect(overrideOpen.ok).toBe(true);
    expect(overrideOpen.entries[0]).toMatchObject({
      implementation: "override",
      requestedImplementation: "open",
      overrideId: "function:override-open",
    });

    // unresolved и native без функции точного ядра дают нарушения.
    const broken = buildBasePackFromRemakePack(openOnly.remake, {
      core: { mode: "none", functions: [] },
      openLogic: { functions: [] },
      markup: {
        functions: [
          {
            id: "function:0x000500",
            key: "unknownFn",
            name: "unknownFn",
            address: "0x000500",
            implementation: "unresolved",
          },
          {
            id: "function:0x000600",
            key: "nativeMissing",
            name: "nativeMissing",
            address: "0x000600",
            implementation: "native",
          },
        ],
      },
      extraAssets: [],
    });
    const brokenPlan = resolveFunctionDispatchPlan(broken, { mode: "local-oracle" });
    expect(brokenPlan.ok).toBe(false);
    expect(brokenPlan.violations.join("\n")).toContain("unresolved implementation");
    expect(brokenPlan.violations.join("\n")).toContain("has no exact-core function");

    // Базовая реализация "override" без записи overrides не обходит политику.
    const overrideBase = buildBasePackFromRemakePack(openOnly.remake, {
      core: { mode: "none", functions: [] },
      openLogic: { functions: [] },
      markup: {
        functions: [
          {
            id: "function:0x000700",
            key: "baseOverride",
            name: "baseOverride",
            address: "0x000700",
            implementation: "override",
          },
        ],
      },
      extraAssets: [],
    });
    for (const mode of ["local-oracle", "published-remake"] as const) {
      const plan = resolveFunctionDispatchPlan(overrideBase, { mode });
      expect(plan.ok).toBe(false);
      expect(plan.violations.join("\n")).toContain("has no matching project override record");
    }

    // Override сопоставляется и по имени/адресу (не только по стабильному id).
    const byName = resolveFunctionDispatchPlan(openOnly, {
      mode: "published-remake",
      overrides: [
        overrideEntry(
          "function:override-by-name",
          "function:other-id",
          "openOne",
          "0x000999",
          "assets/logic/override_by_name.ts",
        ),
      ],
    });
    expect(byName.ok).toBe(true);
    expect(byName.entries[0]).toMatchObject({
      id: "function:0x000200",
      implementation: "override",
      overrideId: "function:override-by-name",
      asset: "assets/logic/override_by_name.ts",
    });
  });

  it("валидирует план диспетчера (сводка/ok/violations)", () => {
    const plan = resolveFunctionDispatchPlan(openBase(), { mode: "local-oracle" });
    expect(() =>
      validateFunctionDispatchPlan({ ...plan, summary: { ...plan.summary, native: 99 } }),
    ).toThrow(FunctionDispatchValidationError);
    expect(() => validateFunctionDispatchPlan({ ...plan, ok: false })).toThrow(/ok must equal/);
    expect(() => validateFunctionDispatchPlan({ ...plan, extra: true })).toThrow();
    // Fail-closed по умолчанию: без mode native-функции дают нарушения published-remake.
    expect(resolveFunctionDispatchPlan(openBase()).mode).toBe("published-remake");
    expect(resolveFunctionDispatchPlan(openBase()).ok).toBe(false);
    // Рукотворный published-план с ok:true не может протащить native/override поверх native.
    const publishedNative = resolveFunctionDispatchPlan(openBase(), { mode: "published-remake" });
    expect(() =>
      validateFunctionDispatchPlan({
        ...publishedNative,
        ok: true,
        violations: [],
      }),
    ).toThrow(/must not contain native/);
    const openPlan = resolveFunctionDispatchPlan(openOnlyBase(), { mode: "published-remake" });
    expect(() =>
      validateFunctionDispatchPlan({
        ...openPlan,
        entries: [
          {
            ...openPlan.entries[0]!,
            implementation: "override",
            overrideId: "function:override-open",
            asset: "assets/logic/override.ts",
            requestedImplementation: "native",
          },
        ],
        summary: { total: 1, native: 0, open: 0, override: 1, unresolved: 0 },
      }),
    ).toThrow(/override only over an open base/);
    expect(() =>
      validateFunctionDispatchPlan({
        ...openPlan,
        entries: [{ ...openPlan.entries[0]!, openLogicAsset: undefined }],
      }),
    ).toThrow(/requires openLogicId and openLogicAsset/);
    // Адрес override сопоставляется по числовому значению (ведущие нули не важны).
    const paddedOverride = resolveFunctionDispatchPlan(openOnlyBase(), {
      mode: "published-remake",
      overrides: [
        overrideEntry(
          "function:override-padded",
          "function:other",
          "otherName",
          "0x200",
          "assets/logic/override_padded.ts",
        ),
      ],
    });
    expect(paddedOverride.ok).toBe(true);
    expect(paddedOverride.entries[0]?.overrideId).toBe("function:override-padded");
  });

  it("runtime-диспетчер вызывает open/override/native и не даёт native вне local-oracle", () => {
    const base = openBase();
    const plan = resolveFunctionDispatchPlan(base, {
      mode: "local-oracle",
      overrides: [
        overrideEntry(
          "function:override-native-two",
          "function:0x000300",
          "nativeTwo",
          "0x000300",
          "assets/logic/override_two.ts",
        ),
      ],
    });
    let providerCalls = 0;
    const provider: NativeFunctionProvider = {
      invoke(id, args) {
        providerCalls += 1;
        return `${id}:${args.join(",")}`;
      },
    };
    const dispatcher = createFunctionDispatcher(plan, {
      handlers: {
        open: { "open:openOne": (value) => Number(value) + 1 },
        override: { "function:override-native-two": () => "patched" },
      },
      nativeProvider: provider,
    });
    expect(dispatcher.mode).toBe("local-oracle");
    expect(dispatcher.entries).toHaveLength(3);
    expect(dispatcher.resolve("function:0x000200")?.implementation).toBe("open");
    expect(dispatcher.invoke("function:0x000200", 41)).toBe(42);
    expect(dispatcher.invoke("function:0x000300")).toBe("patched");
    expect(dispatcher.invoke("function:0x000100", "a", 1)).toBe("function:0x000100:a,1");
    expect(providerCalls).toBe(1);
    expect(() => dispatcher.invoke("function:missing")).toThrow(FunctionDispatchError);
    expect(() => createFunctionDispatcher(resolveFunctionDispatchPlan(base, { mode: "published-remake" }))).toThrow(
      /Function dispatch plan is invalid/,
    );

    const openOnlyPlan = resolveFunctionDispatchPlan(openOnlyBase(), { mode: "published-remake" });
    const published = createFunctionDispatcher(openOnlyPlan, {
      handlers: { open: { "function:0x000200": () => "open-result" } },
    });
    expect(published.mode).toBe("published-remake");
    expect(published.invoke("function:0x000200")).toBe("open-result");
    expect(() => published.invoke("function:0x000100")).toThrow(/Unknown game function/);
    expect(() => createFunctionDispatcher(openOnlyPlan, { handlers: {} }).invoke("function:0x000200")).toThrow(
      /Missing open handler/,
    );

    const publishedOverridePlan = resolveFunctionDispatchPlan(openOnlyBase(), {
      mode: "published-remake",
      overrides: [
        overrideEntry(
          "function:override-open",
          "function:0x000200",
          "openOne",
          "0x000200",
          "assets/logic/override_open.ts",
        ),
      ],
    });
    const publishedOverride = createFunctionDispatcher(publishedOverridePlan, {
      handlers: { override: { "function:override-open": () => "override-result" } },
    });
    expect(publishedOverride.invoke("function:0x000200")).toBe("override-result");
  });
});

function makeTitlePng(): Buffer {
  const png = new PNG({ width: 16, height: 16 });
  png.data.fill(255);
  return PNG.sync.write(png);
}

function writeExtractedGame(root: string, game: string): string {
  const gameRoot = path.join(root, "extracted", game);
  fs.mkdirSync(path.join(gameRoot, "graphics"), { recursive: true });
  fs.writeFileSync(
    path.join(gameRoot, "graphics", "palette.json"),
    JSON.stringify({ palettes: [{ colors: [{ hex: "#000000" }, { hex: "#ffffff" }] }] }),
  );
  fs.writeFileSync(path.join(gameRoot, "graphics", "title_screen.png"), makeTitlePng());
  fs.writeFileSync(
    path.join(gameRoot, "manifest.json"),
    JSON.stringify({
      schemaVersion: 1,
      game,
      ok: true,
      header: { name: "DISPATCH TEST" },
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
  return gameRoot;
}

function writeExactCoreFiles(coreDir: string, rom: Buffer): void {
  const compiled = compileLinkedCore(new Uint8Array(rom));
  const exact = buildExactCoreArtifact(compiled, { rom: new Uint8Array(rom) });
  fs.mkdirSync(coreDir, { recursive: true });
  for (const file of compiled.files) {
    fs.writeFileSync(
      path.join(coreDir, ...file.path.split("/")),
      typeof file.content === "string" ? file.content : Buffer.from(file.content),
    );
  }
  fs.writeFileSync(path.join(coreDir, "linked-core.json"), compiled.manifestJson, "utf-8");
  fs.writeFileSync(path.join(coreDir, "exact-core.json"), exact.manifestJson, "utf-8");
  if (exact.romImage) {
    fs.writeFileSync(path.join(coreDir, exact.romImage.file), Buffer.from(exact.romImage.content));
  }
}

describe("этап 17.5: сборка и диспетчер функций", () => {
  let ws: ReturnType<typeof makeTmpWorkspace>;
  beforeEach(() => {
    ws = makeTmpWorkspace();
  });
  afterEach(() => {
    ws.cleanup();
  });

  it("local-build допускает native (локальный оракул), remake-project требует все функции open", async () => {
    const gameRoot = writeExtractedGame(ws.root, "testgame");
    writeExactCoreFiles(path.join(gameRoot, "core"), fs.readFileSync(ws.romPath));
    const configDir = path.join(ws.root, "games-configs");
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(
      path.join(configDir, "testgame.json"),
      JSON.stringify({ name: "Dispatch Test", remake: { native: { enabled: false } } }),
    );
    const local = await buildRemakeWeb({ workspaceRoot: ws.root, game: "testgame", publication: "local-build" });
    expect(local.manifest.functionDispatch.mode).toBe("local-oracle");
    expect(local.manifest.functionDispatch.summary.native).toBeGreaterThanOrEqual(1);
    expect(local.manifest.functionDispatch.violations).toEqual([]);
    await expect(
      buildRemakeWeb({ workspaceRoot: ws.root, game: "testgame", publication: "remake-project" }),
    ).rejects.toThrow(/Function dispatch violation/);
  }, 60000);
});

describe("этап 17.6: неоднозначное сопоставление override", () => {
  it("не привязывает override по имени/адресу, если кандидатов несколько", () => {
    const { pack } = buildSyntheticRemakeFixture();
    const base = buildBasePackFromRemakePack(pack, {
      markup: {
        functions: [
          {
            id: "function:dupA",
            key: "dupA",
            name: "dupName",
            address: "0x000400",
            implementation: "unresolved",
          },
          {
            id: "function:dupB",
            key: "dupB",
            name: "dupName",
            address: "0x000400",
            implementation: "unresolved",
          },
        ],
      },
    });
    const plan = resolveFunctionDispatchPlan(base, {
      mode: "local-oracle",
      overrides: [overrideEntry("function:other", "function:other", "dupName", "0x000400", "assets/logic/open_one.ts")],
    });
    expect(plan.violations.some((message) => message.includes("ambiguous"))).toBe(true);
    expect(plan.summary.override).toBe(0);
    expect(plan.entries.every((entry) => entry.implementation === "unresolved")).toBe(true);
  });
});
