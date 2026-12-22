// Этап 8.2: Base Pack v2 — стабильные ID, contentHash, разметка, трассы и паспорт качества.

import { describe, expect, it } from "vitest";
import * as crypto from "crypto";
import {
  BASE_PACK_SCHEMA_VERSION,
  BasePackValidationError,
  buildBasePackFromRemakePack,
  isStableId,
  makeAddressStableId,
  makeStableId,
  normalizeRomAddress,
  parseBasePack,
  parseBasePackJson,
  parseStableId,
  sealBasePack,
  stableAssetId,
  validateBasePack,
  verifyBasePackHashes,
  type BasePack,
} from "@ai-gen-reverser/contracts/base-pack.js";
import {
  canonicalJson,
  computeContentHash,
  computeElementContentHash,
  sha256Hex,
} from "@ai-gen-reverser/contracts/content-hash.js";
import { parseRemakePack, type RemakePack } from "@ai-gen-reverser/contracts/remake-pack.js";
import { buildSyntheticRemakeFixture } from "./helpers/remake-fixture.js";

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function buildManualBasePack(remake: RemakePack): Record<string, unknown> {
  const assets = remake.assets.map((asset) => ({
    ...asset,
    id: stableAssetId(asset),
  }));
  return {
    schemaVersion: BASE_PACK_SCHEMA_VERSION,
    game: remake.game,
    ...(remake.title !== undefined ? { title: remake.title } : {}),
    remake,
    assets,
    core: {
      mode: "interpreter-fallback",
      functions: [
        {
          id: "function:readInput",
          name: "readInput",
          address: "0x000200",
          endAddress: "0x00020E",
          implementation: "interpretive",
        },
      ],
      memory: { ramBytes: 65536, romBytes: 524288 },
      warnings: [],
    },
    openLogic: { functions: [] },
    markup: {
      entities: [
        {
          id: "entity:player",
          name: "Player",
          kind: "player",
          gameplayType: "missile",
          spriteId: "missile",
          address: "0xFF0010",
          sizeBytes: 16,
          fields: [
            { name: "x", offset: 0, size: 2, type: "i16" },
            { name: "y", offset: 2, size: 2, type: "i16" },
          ],
        },
      ],
      functions: [
        {
          id: "function:readInput",
          key: "readInput",
          name: "readInput",
          address: "0x000200",
          endAddress: "0x00020E",
          signature: "readInput()",
          implementation: "native",
          signatures: ["controller-read"],
        },
      ],
      bindings: [
        {
          id: "binding:player-sprite",
          kind: "entity",
          targetId: "entity:player",
          sourceId: "sprite:missile",
          description: "Player renders with missile sprite",
        },
      ],
      hooks: [
        {
          id: "hook:before-input",
          name: "beforeInput",
          point: "frame:input",
          kind: "before",
          targetId: "function:readInput",
          signature: "(frame: number) => void",
        },
      ],
    },
    traces: [
      {
        id: "trace:demo",
        kind: "replay",
        asset: "assets/levels/arena.json",
        hash: "0123456789abcdef",
        steps: 58,
        game: "dune",
        script: [
          { frames: 2, input: 0 },
          { frames: 1, input: 16 },
        ],
      },
    ],
    quality: {
      grade: "B",
      score: 72.5,
      metrics: { frameMatchPercent: 99.7, ramMatchPercent: 100 },
      capabilities: { boot: true, gameplay: true, moddable: true },
      checks: [
        { id: "check:boot", name: "Boots to title", status: "pass" },
        { id: "check:menu", name: "Reaches menu", status: "unknown" },
      ],
      gaps: ["full Dune campaign is not covered yet"],
      notes: ["synthetic base pack"],
    },
    warnings: [],
  };
}

describe("Этап 8.2: contentHash (канонический JSON + SHA-256)", () => {
  it("sha256Hex совпадает с эталонными векторами и Node crypto", () => {
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    for (const sample of ["dune", "привет", "a".repeat(1000), "{\"a\":1}"]) {
      expect(sha256Hex(sample)).toBe(crypto.createHash("sha256").update(sample, "utf8").digest("hex"));
    }
    const bytes = new Uint8Array([0, 1, 2, 253, 254, 255]);
    expect(sha256Hex(bytes)).toBe(crypto.createHash("sha256").update(bytes).digest("hex"));
  });

  it("canonicalJson стабилен к порядку ключей и опускает undefined", () => {
    expect(canonicalJson({ b: 1, a: 2 })).toBe(canonicalJson({ a: 2, b: 1 }));
    expect(canonicalJson({ a: 1, b: undefined, c: [2, { z: 1, y: 0 }] })).toBe(
      '{"a":1,"c":[2,{"y":0,"z":1}]}',
    );
    expect(computeContentHash({ b: 1, a: 2 })).toBe(computeContentHash({ a: 2, b: 1 }));
    expect(computeContentHash({ a: 1 })).not.toBe(computeContentHash({ a: 2 }));
    expect(computeContentHash({ a: 1 })).toMatch(/^[0-9a-f]{64}$/);
  });

  it("computeElementContentHash игнорирует собственный contentHash", () => {
    const item = { id: "entity:player", x: 1, contentHash: "a".repeat(64) };
    expect(computeElementContentHash(item)).toBe(
      computeContentHash({ id: "entity:player", x: 1 }),
    );
  });
});

describe("Этап 8.2: стабильные ID", () => {
  it("строит, разбирает и валидирует стабильные ID", () => {
    expect(makeStableId("scene", "title")).toBe("scene:title");
    expect(makeStableId("asset", "level", "abcdef0123456789")).toBe("asset:level:abcdef0123456789");
    expect(parseStableId("rom:0x000EC0")).toEqual({ kind: "rom", value: "0x000EC0" });
    expect(parseStableId("Bad:value")).toBeNull();
    expect(parseStableId("no-colon")).toBeNull();
    expect(isStableId("function:readInput")).toBe(true);
    expect(isStableId(":nope")).toBe(false);
    expect(() => makeStableId("BadKind", "x")).toThrow();
    expect(() => makeStableId("scene", "bad value")).toThrow();
    expect(() => makeStableId("scene")).toThrow();
  });

  it("нормализует адреса и формирует адресные ID", () => {
    expect(normalizeRomAddress("0xec0")).toBe("0x000EC0");
    expect(normalizeRomAddress(0xff0000)).toBe("0xFF0000");
    expect(makeAddressStableId("rom", "0x000200")).toBe("rom:0x000200");
    expect(makeAddressStableId("ram", 0xff0010)).toBe("ram:0xFF0010");
    expect(() => normalizeRomAddress(0x1000000)).toThrow();
    expect(() => normalizeRomAddress("zzz")).toThrow();
  });

  it("stableAssetId зависит от пути и kind, но не от содержимого", () => {
    const a = stableAssetId({ kind: "level", path: "assets/levels/arena.json" });
    const b = stableAssetId({ kind: "level", path: "assets/levels/arena.json" });
    const c = stableAssetId({ kind: "level", path: "assets/levels/other.json" });
    const d = stableAssetId({ kind: "gameplay", path: "assets/levels/arena.json" });
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).not.toBe(d);
    expect(isStableId(a)).toBe(true);
  });
});

describe("Этап 8.2: BasePack v2 из Remake Pack", () => {
  it("собирает валидный Base Pack со стабильными ID и contentHash", () => {
    const fixture = buildSyntheticRemakeFixture();
    const base = buildBasePackFromRemakePack(fixture.pack);

    expect(base.schemaVersion).toBe(2);
    expect(base.game).toBe("dune");
    expect(base.title).toBe("Dune Synthetic Remake");
    expect(base.remake).toEqual(fixture.pack);
    expect(base.assets).toHaveLength(fixture.pack.assets.length);
    expect(base.assets.every((asset) => isStableId(asset.id))).toBe(true);
    expect(new Set(base.assets.map((asset) => asset.id)).size).toBe(base.assets.length);
    for (const asset of base.assets) {
      expect(asset.contentHash).toBe(computeElementContentHash(asset));
      const remakeAsset = fixture.pack.assets.find((entry) => entry.path === asset.path);
      expect(remakeAsset).toBeDefined();
      expect(asset.sha256).toBe(remakeAsset!.sha256);
    }
    expect(base.core.mode).toBe("none");
    expect(base.core.functions).toEqual([]);
    expect(base.markup.entities).toEqual([]);
    expect(base.markup.functions).toEqual([]);
    expect(base.quality.grade).toBe("C");
    expect(base.quality.checks.map((check) => check.id)).toEqual(["check:scenes", "check:assets"]);
    expect(base.contentHash).toMatch(/^[0-9a-f]{64}$/);
    expect(validateBasePack(base)).toEqual({ success: true, pack: base });
    expect(verifyBasePackHashes(base)).toEqual([]);

    // Детерминизм и идемпотентность seal.
    const again = buildBasePackFromRemakePack(clone(fixture.pack));
    expect(again).toEqual(base);
    expect(sealBasePack(clone(base))).toEqual(base);

    // JSON round-trip не меняет hash.
    const json = JSON.stringify(base, null, 2);
    expect(parseBasePackJson(json)).toEqual(base);
    expect(json).not.toMatch(/romPath|romFile|\.gen"/);
  });

  it("выводит открытую логику и разметку функций из remake.logic.functions", () => {
    const fixture = buildSyntheticRemakeFixture();
    const logicAsset = {
      path: "assets/logic/read_joystick_input.ts",
      kind: "logic" as const,
      mediaType: "text/plain" as const,
      bytes: 42,
      sha256: "a".repeat(64),
    };
    const remake = parseRemakePack({
      ...fixture.pack,
      assets: [...fixture.pack.assets, logicAsset],
      logic: {
        ...fixture.pack.logic,
        functions: [
          {
            name: "readJoystickInput",
            address: "0x000EC0",
            endAddress: "0x000F44",
            instructionCount: 39,
            asset: logicAsset.path,
            description: "Reads controllers",
            signatures: ["controller-read"],
            warnings: [],
          },
        ],
      },
    });
    const base = buildBasePackFromRemakePack(remake);

    expect(base.markup.functions).toHaveLength(1);
    expect(base.markup.functions[0]).toMatchObject({
      id: "function:readJoystickInput",
      key: "readJoystickInput",
      name: "readJoystickInput",
      address: "0x000EC0",
      endAddress: "0x000F44",
      implementation: "open",
      openLogicId: "open:readJoystickInput",
      signature: "controller-read",
      description: "Reads controllers",
    });
    expect(base.markup.functions[0].contentHash).toBe(
      computeElementContentHash(base.markup.functions[0]),
    );
    expect(base.openLogic.functions).toHaveLength(1);
    expect(base.openLogic.functions[0]).toMatchObject({
      id: "open:readJoystickInput",
      functionId: "function:readJoystickInput",
      asset: "assets/logic/read_joystick_input.ts",
      verifiedAgainstCore: false,
    });
    expect(validateBasePack(base).success).toBe(true);
  });

  it("принимает полную разметку/ядро/трассы/паспорт и пересчитывает hash при seal", () => {
    const fixture = buildSyntheticRemakeFixture();
    const input = buildManualBasePack(fixture.pack);
    const sealed = sealBasePack(input);

    expect(sealed.core.mode).toBe("interpreter-fallback");
    expect(sealed.core.functions[0].contentHash).toBe(
      computeElementContentHash(sealed.core.functions[0]),
    );
    expect(sealed.markup.entities[0].id).toBe("entity:player");
    expect(sealed.markup.bindings[0].sourceId).toBe("sprite:missile");
    expect(sealed.markup.hooks[0].targetId).toBe("function:readInput");
    expect(sealed.traces[0].hash).toBe("0123456789abcdef");
    expect(sealed.quality.grade).toBe("B");
    expect(validateBasePack(sealed)).toEqual({ success: true, pack: sealed });

    // Повторный seal не меняет contentHash.
    expect(sealBasePack(clone(sealed)).contentHash).toBe(sealed.contentHash);

    // Изменение данных меняет contentHash (и требует пересчёта).
    const changed = clone(input);
    (changed.quality as Record<string, unknown>).grade = "A";
    const resealed = sealBasePack(changed);
    expect(resealed.quality.grade).toBe("A");
    expect(resealed.contentHash).not.toBe(sealed.contentHash);
  });
});

describe("Этап 8.2: валидация Base Pack v2", () => {
  function validBase(): BasePack {
    const fixture = buildSyntheticRemakeFixture();
    return sealBasePack(buildManualBasePack(fixture.pack));
  }

  it("ловит неверную версию, отсутствие паспорта качества и небезопасные пути", () => {
    const fixture = buildSyntheticRemakeFixture();
    const input = buildManualBasePack(fixture.pack);
    expect(validateBasePack({ ...input, schemaVersion: 1 }).success).toBe(false);
    expect(validateBasePack({ ...input, game: "../dune" }).success).toBe(false);
    const withoutQuality = { ...input } as Record<string, unknown>;
    delete withoutQuality.quality;
    expect(validateBasePack(withoutQuality).success).toBe(false);
    expect(validateBasePack({ ...input, schemaVersion: 2, quality: { ...(input.quality as object), grade: "E" } }).success).toBe(false);
    expect(validateBasePack({ ...input, schemaVersion: 2, assets: [{ ...((input.assets as unknown[])[0] as object), path: "../escape.png" }] }).success).toBe(false);
  });

  it("ловит подмену contentHash на верхнем уровне и у элементов", () => {
    const base = validBase();
    const resealed = sealBasePack(clone(base));
    expect(validateBasePack(resealed).success).toBe(true);

    const tamperedTop = clone(base);
    tamperedTop.title = "Tampered";
    const topResult = validateBasePack(tamperedTop);
    expect(topResult.success).toBe(false);
    if (!topResult.success) expect(topResult.errors.join("\n")).toMatch(/contentHash: content hash mismatch/);

    const tamperedAsset = clone(base);
    tamperedAsset.assets[0].id = "asset:title-screen:0000000000000000";
    const assetResult = validateBasePack(tamperedAsset);
    expect(assetResult.success).toBe(false);
    if (!assetResult.success) {
      expect(assetResult.errors.join("\n")).toMatch(/assets\[0\]\.contentHash/);
    }

    const tamperedAssetMetadata = clone(base);
    tamperedAssetMetadata.assets[0].bytes = 999999;
    const metadataResult = validateBasePack(tamperedAssetMetadata);
    expect(metadataResult.success).toBe(false);
    if (!metadataResult.success) {
      expect(metadataResult.errors.join("\n")).toMatch(/base asset bytes differs from remake bytes/);
    }

    const tamperedMarkup = clone(base);
    tamperedMarkup.markup.entities[0].name = "Renamed";
    const markupResult = validateBasePack(tamperedMarkup);
    expect(markupResult.success).toBe(false);
    if (!markupResult.success) {
      expect(markupResult.errors.join("\n")).toMatch(/markup\.entities\[0\]\.contentHash/);
    }

    const tamperedQuality = clone(base);
    tamperedQuality.quality.grade = "A";
    const qualityResult = validateBasePack(tamperedQuality);
    expect(qualityResult.success).toBe(false);
    if (!qualityResult.success) expect(qualityResult.errors.join("\n")).toMatch(/quality\.contentHash/);
  });

  it("ловит нарушенные перекрёстные ссылки и дубликаты стабильных ID", () => {
    const fixture = buildSyntheticRemakeFixture();
    const input = buildManualBasePack(fixture.pack);
    input.contentHash = "0".repeat(64);

    const cases: Array<{ label: string; mutate: (draft: Record<string, any>) => void; match: RegExp }> = [
      {
        label: "remake asset not in base assets",
        mutate: (draft) => {
          draft.assets = draft.assets.filter((asset: any) => asset.path !== "assets/levels/arena.json");
        },
        match: /not declared in base assets/,
      },
      {
        label: "duplicate asset id",
        mutate: (draft) => {
          draft.assets[1].id = draft.assets[0].id;
        },
        match: /duplicate asset id/,
      },
      {
        label: "duplicate entity id",
        mutate: (draft) => {
          draft.markup.entities.push({ ...draft.markup.entities[0] });
        },
        match: /duplicate entity id/,
      },
      {
        label: "binding target unknown",
        mutate: (draft) => {
          draft.markup.bindings[0].targetId = "entity:missing";
        },
        match: /unknown stable id 'entity:missing'/,
      },
      {
        label: "binding source unknown",
        mutate: (draft) => {
          draft.markup.bindings[0].sourceId = "sprite:missing";
        },
        match: /unknown stable id 'sprite:missing'/,
      },
      {
        label: "hook target unknown",
        mutate: (draft) => {
          draft.markup.hooks[0].targetId = "function:missing";
        },
        match: /unknown stable id 'function:missing'/,
      },
      {
        label: "core function not in markup",
        mutate: (draft) => {
          draft.core.functions[0].id = "function:orphan";
        },
        match: /function 'function:orphan' is not declared in markup\.functions/,
      },
      {
        label: "open logic function not open",
        mutate: (draft) => {
          draft.openLogic.functions = [
            {
              id: "open:readInput",
              functionId: "function:readInput",
              name: "readInput",
              asset: "assets/logic/program.json",
            },
          ];
        },
        match: /has implementation 'native', expected 'open'/,
      },
      {
        label: "trace asset missing",
        mutate: (draft) => {
          draft.traces[0].asset = "assets/traces/missing.json";
        },
        match: /asset 'assets\/traces\/missing\.json' is not declared/,
      },
      {
        label: "duplicate trace id",
        mutate: (draft) => {
          draft.traces.push({ ...draft.traces[0] });
        },
        match: /duplicate trace id/,
      },
      {
        label: "duplicate check id",
        mutate: (draft) => {
          draft.quality.checks.push({ ...draft.quality.checks[0] });
        },
        match: /duplicate check id/,
      },
      {
        label: "quality check invalid status",
        mutate: (draft) => {
          draft.quality.checks[0].status = "maybe";
        },
        match: /status/,
      },
      {
        label: "unsafe asset path",
        mutate: (draft) => {
          draft.assets[0].path = "../outside.png";
        },
        match: /safe relative POSIX asset path|not declared in base assets/,
      },
    ];

    for (const testCase of cases) {
      const draft = clone(input);
      testCase.mutate(draft);
      const sealedInput = clone(draft) as Record<string, unknown>;
      // Заполняем/пересчитываем хеши, чтобы проверить именно ссылки, а не устаревший хеш.
      let result;
      try {
        result = validateBasePack(sealBasePack(sealedInput));
      } catch (error) {
        result = {
          success: false as const,
          errors: [error instanceof Error ? error.message : String(error)],
        };
      }
      expect(result.success, testCase.label).toBe(false);
      if (!result.success) {
        expect(result.errors.join("\n"), testCase.label).toMatch(testCase.match);
      }
    }
  });

  it("parseBasePackJson сообщает о синтаксических ошибках и ошибках схемы", () => {
    expect(() => parseBasePackJson("{not json")).toThrow(BasePackValidationError);
    expect(() => parseBasePackJson(JSON.stringify({ schemaVersion: 2 }))).toThrow(/Invalid base pack/);
    const base = validBase();
    expect(parseBasePack(clone(base))).toEqual(base);
  });
});
