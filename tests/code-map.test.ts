import { describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { spawnSync } from "child_process";
import {
  CODE_MAP_FORMAT,
  CODE_MAP_SCHEMA_VERSION,
  CodeMapValidationError,
  analyzeRomCodeMap,
  computeCodeMapHash,
  decodeM68kInstruction,
  parseCodeMapJson,
  validateCodeMap,
  vectorName,
} from "@ai-gen-reverser/extractor/core/code-map.js";
import { runM68kEmulator } from "@ai-gen-reverser/extractor/core/m68k-emulator.js";
import { buildFixtureRom, makeTmpWorkspace } from "./helpers/fixture-rom.js";

const repoRoot = process.cwd();
const distEntry = path.join(repoRoot, "dist", "index.js");

const ROM_SIZE = 0x10000;

function putBytes(rom: Buffer, offset: number, ...bytes: number[]): void {
  bytes.forEach((byte, index) => {
    rom[offset + index] = byte & 0xff;
  });
}

function putWord(rom: Buffer, offset: number, ...words: number[]): void {
  words.forEach((word, index) => rom.writeUInt16BE(word & 0xffff, offset + index * 2));
}

function putLong(rom: Buffer, offset: number, value: number): void {
  rom.writeUInt32BE(value >>> 0, offset);
}

function buildCodeMapRom(): Buffer {
  const rom = Buffer.alloc(ROM_SIZE);
  // Векторы 68000: reset PC, bus error (для функции с косвенным вызовом), VBlank (вектор 30).
  putLong(rom, 0, 0x00fffffc);
  putLong(rom, 4, 0x00000200);
  putLong(rom, 2 * 4, 0x00000600);
  putLong(rom, 30 * 4, 0x00000500);
  putLong(rom, 31 * 4, 0x00000800);
  // Данные: указатель на скрытую функцию 0x700 (читается только во время исполнения).
  putLong(rom, 0x1e0, 0x00000700);

  // 0x200 reset: nop; jsr 0x300; jsr 0x430; jmp 0x400
  putWord(rom, 0x200, 0x4e71);
  putWord(rom, 0x202, 0x4eb9);
  putLong(rom, 0x204, 0x00000300);
  putWord(rom, 0x208, 0x4eb9);
  putLong(rom, 0x20a, 0x00000430);
  putWord(rom, 0x20e, 0x4ef9);
  putLong(rom, 0x210, 0x00000400);

  // 0x300: move.b $A10003.l,d0; rts
  putWord(rom, 0x300, 0x1039);
  putLong(rom, 0x302, 0x00a10003);
  putWord(rom, 0x306, 0x4e75);

  // 0x400: lea 0x412(pc),a0; move.w (a0,d0.w),d0; rts
  putWord(rom, 0x400, 0x41fa, 0x0010);
  putWord(rom, 0x404, 0x3030, 0x0000);
  putWord(rom, 0x408, 0x4e75);
  // Таблица: signed16-смещения от 0x412 к 0x420 и 0x430, затем нулевой терминатор.
  putWord(rom, 0x412, 0x000e, 0x001e, 0x0000);
  putWord(rom, 0x420, 0x4e75);
  // 0x430: movea.l $1E0.l,a0; jmp (a0) — цель 0x700 неизвестна статически.
  putWord(rom, 0x430, 0x2079);
  putLong(rom, 0x432, 0x000001e0);
  putWord(rom, 0x436, 0x4ed0);

  // 0x500 VBlank: move.w $C00004.l,d0; btst #7,d0; beq 0x500; rts
  putWord(rom, 0x500, 0x3039);
  putLong(rom, 0x502, 0x00c00004);
  putWord(rom, 0x506, 0x0800, 0x0007);
  putWord(rom, 0x50a, 0x6700, 0xfff4);
  putWord(rom, 0x50e, 0x4e75);

  // 0x600: movea.l #$300,a0; jsr (a0); rts
  putWord(rom, 0x600, 0x207c);
  putLong(rom, 0x602, 0x00000300);
  putWord(rom, 0x606, 0x4e90);
  putWord(rom, 0x608, 0x4e75);

  // 0x800: lea 0x812(pc),a0; move.l (a0,d0.w*4),d1; rts — таблица абсолютных 32-битных адресов.
  putWord(rom, 0x800, 0x41fa, 0x0010);
  putWord(rom, 0x804, 0x2230, 0x0400);
  putWord(rom, 0x80a, 0x4e75);
  putLong(rom, 0x812, 0x00000820);
  putLong(rom, 0x816, 0x00000830);
  putLong(rom, 0x81a, 0x00000000);
  putWord(rom, 0x820, 0x4e75);
  putWord(rom, 0x830, 0x4e71, 0x4e75);

  // 0x700: rts (достигается только fuzz-исполнением).
  putWord(rom, 0x700, 0x4e75);
  return rom;
}

function findFunction(report: ReturnType<typeof analyzeRomCodeMap>, address: number) {
  const fn = report.functions.find((item) => item.address === address);
  if (!fn) throw new Error(`function at 0x${address.toString(16)} not found`);
  return fn;
}

describe("code map (10.1): static traversal without game config", () => {
  it("walks vectors, direct/indirect calls, jump tables and data references", () => {
    const rom = buildCodeMapRom();
    const report = analyzeRomCodeMap(rom, { fuzz: false });

    expect(report.schemaVersion).toBe(CODE_MAP_SCHEMA_VERSION);
    expect(report.format).toBe(CODE_MAP_FORMAT);
    expect(report.rom.size).toBe(rom.length);
    expect(report.fuzz.enabled).toBe(false);
    expect(report.vectors).toHaveLength(32);
    expect(report.vectors[1]).toMatchObject({ name: "resetPC", address: 0x200, isCodeTarget: true });
    expect(report.vectors[2]).toMatchObject({ name: "busError", address: 0x600, isCodeTarget: true });
    expect(report.vectors[30]).toMatchObject({ name: "interruptLevel6", address: 0x500, isCodeTarget: true });
    expect(vectorName(30)).toBe("interruptLevel6");

    const reset = findFunction(report, 0x200);
    expect(reset.entrySources).toContain("vector");
    expect(reset.vectorIndices).toEqual([1]);
    expect(reset.directCalls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ instructionAddress: 0x202, targetAddress: 0x300, resolvedFunctionKey: "sub_0300" }),
        expect.objectContaining({ instructionAddress: 0x208, targetAddress: 0x430, resolvedFunctionKey: "sub_0430" }),
        expect.objectContaining({
          instructionAddress: 0x20e,
          targetAddress: 0x400,
          mnemonic: "jmp",
          kind: "tail",
          resolvedFunctionKey: "sub_0400",
        }),
      ]),
    );

    const controllerFn = findFunction(report, 0x300);
    expect(controllerFn.nameCandidates.map((item) => item.name)).toContain("readControllerInput");
    expect(
      report.dataReferences.some(
        (ref) => ref.targetAddress === 0xa10003 && ref.region === "io" && ref.portName === "controller1Data",
      ),
    ).toBe(true);

    const dispatchFn = findFunction(report, 0x400);
    expect(dispatchFn.jumpTableSites).toEqual([0x404]);
    expect(dispatchFn.nameCandidates.map((item) => item.name)).toContain("dispatchJumpTable");
    expect(report.jumpTables).toHaveLength(2);
    const relativeTable = report.jumpTables.find((table) => table.tableAddress === 0x412);
    expect(relativeTable).toMatchObject({
      tableAddress: 0x412,
      entrySize: 2,
      interpretation: "signed16-relative",
      relativeBase: 0x412,
      entryCount: 2,
      targets: [0x420, 0x430],
    });
    // Цель таблицы 0x420 обойдена как блок той же функции.
    expect(dispatchFn.endAddress).toBeGreaterThanOrEqual(0x422);
    expect(report.dataRegions.some((region) => region.kind === "jump-table" && region.startAddress === 0x412)).toBe(true);

    const absoluteTable = report.jumpTables.find((table) => table.tableAddress === 0x812);
    expect(absoluteTable).toMatchObject({
      tableAddress: 0x812,
      entrySize: 4,
      interpretation: "absolute32",
      relativeBase: null,
      entryCount: 2,
      targets: [0x820, 0x830],
    });
    const absoluteDispatch = findFunction(report, 0x800);
    expect(absoluteDispatch.jumpTableSites).toEqual([0x804]);
    expect(absoluteDispatch.nameCandidates.map((item) => item.name)).toContain("dispatchJumpTable");

    const vblank = findFunction(report, 0x500);
    const vblankNames = vblank.nameCandidates.map((item) => item.name);
    expect(vblankNames).toContain("vblankInterruptHandler");
    expect(vblankNames).toContain("waitForVBlank");
    expect(report.dataReferences.some((ref) => ref.targetAddress === 0xc00004 && ref.region === "io")).toBe(true);

    const indirectFn = findFunction(report, 0x600);
    expect(indirectFn.indirectCalls).toEqual([
      {
        instructionAddress: 0x606,
        mnemonic: "jsr",
        operand: "(a0)",
        resolvedTargets: [0x300],
      },
    ]);
    expect(report.indirectCalls).toEqual([
      {
        functionKey: "sub_0430",
        instructionAddress: 0x436,
        mnemonic: "jmp",
        operand: "(a0)",
        resolvedTargets: [],
      },
      {
        functionKey: "sub_0600",
        instructionAddress: 0x606,
        mnemonic: "jsr",
        operand: "(a0)",
        resolvedTargets: [0x300],
      },
    ]);
    expect(report.functions.find((fn) => fn.address === 0x700)).toBeUndefined();
    // Указатель 0x1E0 читается как данные из 0x432, но не является кодом.
    expect(report.dataReferences.some((ref) => ref.instructionAddress === 0x430 && ref.targetAddress === 0x1e0)).toBe(true);
    expect(report.coverage.functionCount).toBe(report.functions.length);
    expect(validateCodeMap(report)).toEqual({ success: true, report });
  });

  it("expands coverage with deterministic fuzz inputs and discovers dynamic entry points", () => {
    const rom = buildCodeMapRom();
    const report = analyzeRomCodeMap(rom, { fuzz: { iterations: 3, frames: 2, seed: 123 } });
    expect(report.fuzz.enabled).toBe(true);
    expect(report.fuzz.runs).toHaveLength(3);
    expect(report.fuzz.runs[0]).toMatchObject({ id: "idle", seed: 0, frames: 2 });
    expect(report.fuzz.runs[0].steps).toBeGreaterThan(0);
    expect(report.fuzz.uniqueExecutedAddresses).toBeGreaterThan(0);
    expect(report.fuzz.executedRomAddresses).toBeGreaterThan(0);

    const discovered = findFunction(report, 0x700);
    expect(discovered.entrySources).toContain("fuzz");
    expect(discovered.reachedByFuzz).toBe(true);
    expect(report.fuzz.discoveredEntryPoints).toEqual([0x700]);
    expect(report.entryPoints.some((entry) => entry.address === 0x700 && entry.source === "fuzz")).toBe(true);
    expect(findFunction(report, 0x300).reachedByFuzz).toBe(true);
    expect(findFunction(report, 0x300).fuzzHitInstructions).toBeGreaterThan(0);
    expect(report.coverage.fuzzDiscoveredEntryPoints).toBe(1);
    expect(report.coverage.functionsReachedByFuzz).toBeGreaterThanOrEqual(5);
    expect(report.coverage.fuzzCoveredStaticInstructions).toBeGreaterThan(0);
    expect(validateCodeMap(report)).toEqual({ success: true, report });
  });

  it("is deterministic, serializable and hashable", () => {
    const rom = buildCodeMapRom();
    const a = analyzeRomCodeMap(rom, { fuzz: { iterations: 2, frames: 2, seed: 42 } });
    const b = analyzeRomCodeMap(rom, { fuzz: { iterations: 2, frames: 2, seed: 42 } });
    expect(b).toEqual(a);
    expect(computeCodeMapHash(b)).toBe(computeCodeMapHash(a));
    const roundTrip = parseCodeMapJson(JSON.stringify(a));
    expect(roundTrip).toEqual(a);
    expect(() => parseCodeMapJson("{bad")).toThrow(CodeMapValidationError);
    expect(() => parseCodeMapJson(JSON.stringify({ ...a, schemaVersion: 2 }))).toThrow(CodeMapValidationError);
    expect(validateCodeMap({ ...a, format: "other" }).success).toBe(false);
    const duplicate = {
      ...a,
      functions: [a.functions[0], { ...a.functions[0] }],
      coverage: { ...a.coverage, functionCount: 2 },
    };
    const duplicateResult = validateCodeMap(duplicate);
    expect(duplicateResult.success).toBe(false);
    if (!duplicateResult.success) expect(duplicateResult.errors.join("\n")).toContain("duplicate function key");
  });

  it("validates options and ROM input", () => {
    const rom = buildCodeMapRom();
    expect(() => analyzeRomCodeMap(new Uint8Array(10), { fuzz: false })).toThrow(/at least 0x200/);
    expect(() => analyzeRomCodeMap(rom, { maxFunctions: 0 })).toThrow(/maxFunctions/);
    expect(() => analyzeRomCodeMap(rom, { maxInstructions: -1 })).toThrow(/maxInstructions/);
    expect(() => analyzeRomCodeMap(rom, { maxJumpTableEntries: 0 })).toThrow(/maxJumpTableEntries/);
    expect(() => analyzeRomCodeMap(rom, { fuzz: { iterations: 0 } })).toThrow(/fuzz.iterations/);
    expect(() => analyzeRomCodeMap(rom, { fuzz: { frames: 999 } })).toThrow(/fuzz.frames/);
    expect(() => analyzeRomCodeMap(rom, { fuzz: { seed: -1 } })).toThrow(/fuzz.seed/);
    expect(() => analyzeRomCodeMap(rom, { maxInstructionsPerFunction: 0 })).toThrow(/maxInstructionsPerFunction/);
  });
});

describe("code-map CLI (10.1)", () => {
  it("builds and saves a code map for a workspace ROM", () => {
    const ws = makeTmpWorkspace();
    try {
      const run = spawnSync(
        process.execPath,
        [distEntry, "code-map", ws.romPath, "--no-fuzz", "--frames", "2"],
        {
          cwd: repoRoot,
          env: { ...process.env, WORKSPACE_PATH: ws.root },
          encoding: "utf-8",
        },
      );
      expect(run.status, run.stderr).toBe(0);
      expect(run.stdout).toContain("Code map saved:");
      expect(run.stdout).toContain("Functions: 1, instructions: 3");
      expect(run.stdout).toContain("sub_0200");
      expect(run.stdout).toContain("Fuzz: disabled");
      const outputPath = path.join(ws.root, "extracted", "test", "analysis", "code_map.json");
      expect(fs.existsSync(outputPath)).toBe(true);
      const report = parseCodeMapJson(fs.readFileSync(outputPath, "utf-8"));
      expect(report.fuzz.enabled).toBe(false);
      expect(report.functions[0]).toMatchObject({
        key: "sub_0200",
        address: 0x200,
        instructionCount: 3,
      });

      const fuzzRun = spawnSync(
        process.execPath,
        [
          distEntry,
          "code-map",
          ws.romPath,
          "extracted/custom/map.json",
          "--iterations",
          "1",
          "--frames",
          "1",
        ],
        {
          cwd: repoRoot,
          env: { ...process.env, WORKSPACE_PATH: ws.root },
          encoding: "utf-8",
        },
      );
      expect(fuzzRun.status, fuzzRun.stderr).toBe(0);
      expect(fuzzRun.stdout).toContain("Fuzz: 1 run(s)");
      const customPath = path.join(ws.root, "extracted", "custom", "map.json");
      const customReport = parseCodeMapJson(fs.readFileSync(customPath, "utf-8"));
      expect(customReport.fuzz.enabled).toBe(true);
      expect(customReport.fuzz.runs).toHaveLength(1);
    } finally {
      ws.cleanup();
    }
  });

  it("validates CLI arguments and output paths", () => {
    const ws = makeTmpWorkspace();
    try {
      const env = { ...process.env, WORKSPACE_PATH: ws.root };
      const missingRom = spawnSync(process.execPath, [distEntry, "code-map"], { cwd: repoRoot, env, encoding: "utf-8" });
      expect(missingRom.status).toBe(1);
      expect(missingRom.stderr).toMatch(/ROM path is required/);

      const badOutput = spawnSync(
        process.execPath,
        [distEntry, "code-map", ws.romPath, "../escape.json"],
        { cwd: repoRoot, env, encoding: "utf-8" },
      );
      expect(badOutput.status).toBe(1);
      expect(badOutput.stderr).toMatch(/inside workspace\/extracted/);

      const badOption = spawnSync(
        process.execPath,
        [distEntry, "code-map", ws.romPath, "--unknown"],
        { cwd: repoRoot, env, encoding: "utf-8" },
      );
      expect(badOption.status).toBe(1);
      expect(badOption.stderr).toMatch(/unknown option --unknown/);

      const badRange = spawnSync(
        process.execPath,
        [distEntry, "code-map", ws.romPath, "--frames", "999"],
        { cwd: repoRoot, env, encoding: "utf-8" },
      );
      expect(badRange.status).toBe(1);
      expect(badRange.stderr).toMatch(/fuzz.frames/);
    } finally {
      ws.cleanup();
    }
  });
});

describe("emulator instruction coverage (10.1)", () => {
  it("collects unique executed addresses and hit counts on demand", () => {
    const rom = buildFixtureRom();
    const result = runM68kEmulator(rom, { collectCodeCoverage: true });
    expect(result.codeCoverage).toBeDefined();
    expect(result.codeCoverage?.entries).toEqual([
      { address: 0x200, hits: 1 },
      { address: 0x202, hits: 1 },
      { address: 0x204, hits: 1 },
    ]);
    expect(result.codeCoverage?.uniqueInstructions).toBe(3);
    expect(result.codeCoverage?.truncated).toBe(false);
    const without = runM68kEmulator(rom);
    expect(without.codeCoverage).toBeUndefined();
  });

  it("keeps 16-bit immediate size for ORI/ANDI/EORI to SR and 8-bit for CCR", () => {
    const rom = new Uint8Array(0x300);
    const put = (offset: number, ...words: number[]): void => {
      words.forEach((word, index) => {
        rom[offset + index * 2] = (word >>> 8) & 0xff;
        rom[offset + index * 2 + 1] = word & 0xff;
      });
    };
    put(0x200, 0x007c, 0x0700); // ori #$0700,sr
    put(0x204, 0x027c, 0xf8ff); // andi #$f8ff,sr
    put(0x208, 0x0a7c, 0x2700); // eori #$2700,sr
    put(0x20c, 0x003c, 0x001f); // ori #$1f,ccr
    expect(decodeM68kInstruction(rom, 0x200)?.immediates).toEqual([{ value: 0x0700, size: 2 }]);
    expect(decodeM68kInstruction(rom, 0x204)?.immediates).toEqual([{ value: 0xf8ff, size: 2 }]);
    expect(decodeM68kInstruction(rom, 0x208)?.immediates).toEqual([{ value: 0x2700, size: 2 }]);
    expect(decodeM68kInstruction(rom, 0x20c)?.immediates).toEqual([{ value: 0x1f, size: 1 }]);
  });
});
