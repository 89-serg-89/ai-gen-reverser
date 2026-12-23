import { describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { spawnSync } from "child_process";
import {
  DATA_MAP_FORMAT,
  DATA_MAP_SCHEMA_VERSION,
  DataMapValidationError,
  analyzeRomDataMap,
  computeDataMapHash,
  parseDataMapReportJson,
  stringifyDataMapReport,
  validateDataMapReport,
} from "@ai-gen-reverser/extractor/core/data-map.js";
import { runM68kEmulator } from "@ai-gen-reverser/extractor/core/m68k-emulator.js";
import { DUNE_PATH, makeTmpWorkspace } from "./helpers/fixture-rom.js";

const repoRoot = process.cwd();
const distEntry = path.join(repoRoot, "dist", "index.js");
const ROM_SIZE = 0x10000;

class CodeBuilder {
  readonly rom: Buffer;
  address: number;
  private readonly labels = new Map<string, number>();
  private readonly branchFixups: Array<{ wordOffset: number; label: string }> = [];

  constructor(rom: Buffer, start: number) {
    this.rom = rom;
    this.address = start;
  }

  private word(value: number): void {
    this.rom.writeUInt16BE(value & 0xffff, this.address);
    this.address += 2;
  }

  private long(value: number): void {
    this.rom.writeUInt32BE(value >>> 0, this.address);
    this.address += 4;
  }

  label(name: string): this {
    if (this.labels.has(name)) throw new Error(`duplicate label ${name}`);
    this.labels.set(name, this.address);
    return this;
  }

  moveq(immediate: number, dn: number): this {
    this.word(0x7000 | ((dn & 7) << 9) | (immediate & 0xff));
    return this;
  }

  lea(an: number, address: number): this {
    this.word(0x41f9 | ((an & 7) << 9));
    this.long(address);
    return this;
  }

  moveWordIndexed(an: number, indexDn: number, scaleBits: number, dstDn: number): this {
    this.word(0x3000 | ((dstDn & 7) << 9) | (6 << 3) | (an & 7));
    this.word(((indexDn & 7) << 12) | ((scaleBits & 3) << 9));
    return this;
  }

  moveLongIndexed(an: number, indexDn: number, scaleBits: number, dstDn: number): this {
    this.word(0x2000 | ((dstDn & 7) << 9) | (6 << 3) | (an & 7));
    this.word(((indexDn & 7) << 12) | ((scaleBits & 3) << 9));
    return this;
  }

  addqWord(dn: number, immediate: number): this {
    const quick = immediate === 8 ? 0 : immediate & 7;
    this.word(0x5000 | (quick << 9) | 0x0040 | (dn & 7));
    return this;
  }

  cmpiWord(dn: number, immediate: number): this {
    this.word(0x0c00 | 0x0040 | (dn & 7));
    this.word(immediate & 0xffff);
    return this;
  }

  cmpiByte(dn: number, immediate: number): this {
    this.word(0x0c00 | (dn & 7));
    this.word(immediate & 0xff);
    return this;
  }

  andiByte(dn: number, immediate: number): this {
    this.word(0x0200 | (dn & 7));
    this.word(immediate & 0xff);
    return this;
  }

  moveByteAbsToDn(dn: number, address: number): this {
    this.word(0x1000 | ((dn & 7) << 9) | 0x0039);
    this.long(address);
    return this;
  }

  bne(label: string): this {
    const wordOffset = this.address;
    this.word(0x6600);
    this.branchFixups.push({ wordOffset, label });
    return this;
  }

  rts(): this {
    this.word(0x4e75);
    return this;
  }

  resolve(): void {
    for (const fixup of this.branchFixups) {
      const target = this.labels.get(fixup.label);
      if (target === undefined) throw new Error(`unknown label ${fixup.label}`);
      const displacement = target - (fixup.wordOffset + 2);
      if (displacement < -128 || displacement > 127) {
        throw new Error(`branch to ${fixup.label} out of short range: ${displacement}`);
      }
      const word = this.rom.readUInt16BE(fixup.wordOffset);
      this.rom.writeUInt16BE((word & 0xff00) | (displacement & 0xff), fixup.wordOffset);
    }
  }
}

function buildDataMapRom(): Buffer {
  const rom = Buffer.alloc(ROM_SIZE);
  rom.writeUInt32BE(0x00fffffc, 0x0); // initial SSP
  rom.writeUInt32BE(0x00000200, 0x4); // reset PC

  // Таблица lookup: 6 x u16, читается post-index по *2.
  [10, 20, 30, 40, 50, 60].forEach((value, index) => {
    rom.writeUInt16BE(value, 0x1000 + index * 2);
  });

  // Таблица записей: 4 записи по 4 байта, читается первое u16-поле каждой.
  [100, 200, 300, 400].forEach((value, index) => {
    rom.writeUInt16BE(value, 0x1100 + index * 4);
    rom.writeUInt16BE(0x1111, 0x1100 + index * 4 + 2);
  });

  // Таблица указателей на строки (все строки начинаются с 'A', чтобы code-map
  // не принял таблицу за jump-таблицу по декодируемости первого слова строки).
  rom.writeUInt32BE(0x00002000, 0x1200);
  rom.writeUInt32BE(0x00002020, 0x1204);
  rom.writeUInt32BE(0x00002040, 0x1208);

  rom.write("ALERT MESSAGE", 0x2000, "ascii");
  rom[0x2000 + "ALERT MESSAGE".length] = 0;
  rom.write("ARE YOU SURE", 0x2020, "ascii");
  rom[0x2020 + "ARE YOU SURE".length] = 0;
  rom.write("ATTACK NOW", 0x2040, "ascii");
  rom[0x2040 + "ATTACK NOW".length] = 0;

  const code = new CodeBuilder(rom, 0x200);
  // lookup-таблица (stride 2)
  code.label("start").moveq(0, 0).lea(0, 0x1000).label("loop_lookup");
  code.moveWordIndexed(0, 0, 0, 1);
  code.cmpiWord(1, 0x0064);
  code.addqWord(0, 2);
  code.cmpiWord(0, 12);
  code.bne("loop_lookup");
  // record-таблица (stride 4, d0 идёт шагом 4)
  code.label("record_start").moveq(0, 0).lea(0, 0x1100).label("loop_record");
  code.moveWordIndexed(0, 0, 0, 1);
  code.addqWord(0, 4);
  code.cmpiWord(0, 16);
  code.bne("loop_record");
  // pointer-таблица (stride 4, d0 идёт шагом 4)
  code.label("pointer_start").moveq(0, 0).lea(0, 0x1200).label("loop_pointer");
  code.moveLongIndexed(0, 0, 0, 1);
  code.addqWord(0, 4);
  code.cmpiWord(0, 12);
  code.bne("loop_pointer");
  // чтение контроллера + маска/порог
  code.label("controller_read").moveByteAbsToDn(0, 0xa10003);
  code.label("controller_mask").andiByte(0, 0x7f);
  code.label("controller_threshold").cmpiByte(0, 0x10);
  code.rts();
  code.resolve();
  return rom;
}

function findTable(report: ReturnType<typeof analyzeRomDataMap>, address: number) {
  const table = report.tables.find((item) => item.address === address);
  if (!table) throw new Error(`table at ${address.toString(16)} not found`);
  return table;
}

function findText(report: ReturnType<typeof analyzeRomDataMap>, address: number) {
  const text = report.texts.find((item) => item.address === address);
  if (!text) throw new Error(`text at ${address.toString(16)} not found`);
  return text;
}

function findRule(report: ReturnType<typeof analyzeRomDataMap>, value: number, size?: number) {
  const rule = report.rules.find(
    (item) => item.value === value && (size === undefined || item.size === size),
  );
  if (!rule) throw new Error(`rule ${value.toString(16)} not found`);
  return rule;
}

describe("data map (10.3): tables, texts, rules from memory read patterns", () => {
  it("detects data tables, texts and rules with evidence", () => {
    const rom = buildDataMapRom();
    const report = analyzeRomDataMap(rom);

    expect(report.schemaVersion).toBe(DATA_MAP_SCHEMA_VERSION);
    expect(report.format).toBe(DATA_MAP_FORMAT);
    expect(report.rom).toMatchObject({ size: rom.length });
    expect(report.fuzz.enabled).toBe(true);
    expect(report.fuzz.runs).toHaveLength(2);
    expect(report.fuzz.romReads).toBeGreaterThan(0);
    expect(report.fuzz.readSites).toBeGreaterThan(0);
    expect(report.summary.runtimeRomReads).toBe(report.fuzz.romReads);
    expect(report.summary.runtimeRomReadSites).toBe(report.fuzz.readSites);

    // lookup-таблица
    const lookup = findTable(report, 0x1000);
    expect(lookup).toMatchObject({
      id: "table_0x001000",
      elementSize: 2,
      elementCount: 6,
      recordStride: 2,
      role: "lookup-table",
      encoding: "u16be",
      confidence: "high",
    });
    expect(lookup.valuesPreview.map((value) => value.unsigned)).toEqual([10, 20, 30, 40, 50, 60]);
    expect(lookup.readPattern.runtimeReads).toBeGreaterThanOrEqual(12);
    expect(lookup.readPattern.distinctAddresses).toBe(6);
    expect(lookup.readPattern.accessSizes).toEqual([2]);
    expect(lookup.readPattern.observedStride).toBe(2);
    expect(lookup.references.some((ref) => ref.kind === "indexed-access")).toBe(true);
    expect(lookup.references.some((ref) => ref.kind === "runtime-read" && ref.readCount !== undefined)).toBe(true);
    expect(lookup.evidence.length).toBeGreaterThan(0);

    // record-таблица
    const records = findTable(report, 0x1100);
    expect(records).toMatchObject({
      elementSize: 2,
      elementCount: 4,
      recordStride: 4,
      role: "record-table",
      confidence: "high",
    });
    expect(records.valuesPreview.map((value) => value.unsigned)).toEqual([100, 200, 300, 400]);
    expect(records.readPattern.observedStride).toBe(4);
    expect(records.evidence.join("\n")).toContain("record stride");

    // pointer-таблица
    const pointers = findTable(report, 0x1200);
    expect(pointers).toMatchObject({
      elementSize: 4,
      elementCount: 3,
      recordStride: 4,
      role: "pointer-table",
      encoding: "u32be",
      confidence: "high",
    });
    expect(pointers.valueStats.inRomPointerCount).toBe(3);
    expect(pointers.valuesPreview.map((value) => value.unsigned)).toEqual([0x2000, 0x2020, 0x2040]);

    // тексты + ссылки из pointer-таблицы
    const alert = findText(report, 0x2000);
    expect(alert).toMatchObject({
      text: "ALERT MESSAGE",
      nullTerminated: true,
      byteLength: "ALERT MESSAGE".length,
      rawLength: "ALERT MESSAGE".length + 1,
      confidence: "high",
    });
    expect(alert.references.some((ref) => ref.kind === "table-pointer" && ref.tableId === pointers.id)).toBe(
      true,
    );
    expect(findText(report, 0x2020).text).toBe("ARE YOU SURE");
    expect(findText(report, 0x2040).text).toBe("ATTACK NOW");
    expect(report.summary.referencedTextCount).toBe(3);

    // правила
    const threshold = findRule(report, 0x64, 2);
    expect(threshold).toMatchObject({
      hexValue: "0x0064",
      signedValue: 100,
      role: "threshold",
      confidence: "high",
    });
    expect(threshold.readContextCount).toBeGreaterThan(0);
    expect(threshold.occurrences[0].memoryContext).toBe("runtime-read");
    expect(threshold.evidence.length).toBeGreaterThan(0);

    const mask = findRule(report, 0x7f, 1);
    expect(mask).toMatchObject({ role: "mask", confidence: "high" });
    expect(mask.occurrences[0].memoryContext).toBe("static-ref");
    expect(mask.occurrences[0].pairedInstructionAddress).not.toBeNull();
    expect(findRule(report, 0x10, 1)).toMatchObject({ role: "threshold", confidence: "high" });
    // addq #1 отфильтрован как тривиальный, addq #2 остаётся как modifier.
    expect(report.rules.some((rule) => rule.value === 1)).toBe(false);
    expect(findRule(report, 2, 2).role).toBe("modifier");

    expect(validateDataMapReport(report)).toEqual({ success: true, report });
    expect(parseDataMapReportJson(JSON.stringify(report))).toEqual(report);
    expect(parseDataMapReportJson(stringifyDataMapReport(report))).toEqual(report);
  });

  it("is deterministic, hashable and validates report invariants", () => {
    const rom = buildDataMapRom();
    const a = analyzeRomDataMap(rom);
    const b = analyzeRomDataMap(rom);
    expect(b).toEqual(a);
    expect(computeDataMapHash(b)).toBe(computeDataMapHash(a));

    expect(validateDataMapReport({ ...a, schemaVersion: 2 }).success).toBe(false);
    expect(validateDataMapReport({ ...a, format: "other" }).success).toBe(false);
    expect(() => parseDataMapReportJson("{bad")).toThrow(DataMapValidationError);

    const duplicate = {
      ...a,
      tables: [a.tables[0], { ...a.tables[0] }],
      summary: { ...a.summary, tableCount: 2 },
    };
    const duplicateResult = validateDataMapReport(duplicate);
    expect(duplicateResult.success).toBe(false);
    if (!duplicateResult.success) expect(duplicateResult.errors.join("\n")).toContain("duplicate table id");

    const badTable = {
      ...a,
      tables: [{ ...a.tables[0], byteLength: a.tables[0].byteLength + 1 }],
    };
    expect(validateDataMapReport(badTable).success).toBe(false);

    const badRule = {
      ...a,
      rules: [
        {
          ...a.rules[0],
          occurrences: [{ ...a.rules[0].occurrences[0], signedValue: 999999 }],
        },
      ],
    };
    const badRuleResult = validateDataMapReport(badRule);
    expect(badRuleResult.success).toBe(false);
    if (!badRuleResult.success) expect(badRuleResult.errors.join("\n")).toContain("signedValue");

    const badSummary = {
      ...a,
      summary: { ...a.summary, ruleCount: a.summary.ruleCount + 1 },
    };
    expect(validateDataMapReport(badSummary).success).toBe(false);

    const badFuzz = {
      ...a,
      fuzz: { ...a.fuzz, romReads: a.fuzz.romReads + 1 },
    };
    expect(validateDataMapReport(badFuzz).success).toBe(false);

    const badPreview = {
      ...a,
      tables: [
        {
          ...a.tables[0],
          valuesPreview: [{ ...a.tables[0].valuesPreview[0], index: 1 }],
        },
      ],
    };
    const badPreviewResult = validateDataMapReport(badPreview);
    expect(badPreviewResult.success).toBe(false);
    if (!badPreviewResult.success) expect(badPreviewResult.errors.join("\n")).toContain("indices");

    const badOccurrence = {
      ...a,
      rules: [
        {
          ...a.rules[0],
          occurrences: [{ ...a.rules[0].occurrences[0], value: a.rules[0].value + 1 }],
        },
      ],
    };
    const badOccurrenceResult = validateDataMapReport(badOccurrence);
    expect(badOccurrenceResult.success).toBe(false);
    if (!badOccurrenceResult.success) {
      expect(badOccurrenceResult.errors.join("\n")).toContain("occurrence value/size");
    }
  });

  it("covers remaining classifier branches: data-table, constant rule, medium/low text and truncated trace", () => {
    const rom = Buffer.alloc(ROM_SIZE);
    rom.writeUInt32BE(0x00fffffc, 0x0);
    rom.writeUInt32BE(0x00000200, 0x4);
    // u16-таблица со значениями > 0xFF и без pointer/record/lookup-признаков — data-table.
    [1000, 2000, 3000, 4000].forEach((value, index) => {
      rom.writeUInt16BE(value, 0x1000 + index * 2);
    });
    // Незавершённая ASCII-строка вне кода (medium), и короткая строка (low).
    rom.write("BARE TEXT WITHOUT NULL", 0x2000, "ascii");
    rom[0x2000 + "BARE TEXT WITHOUT NULL".length] = 0xff;
    rom.write("TEST", 0x2200, "ascii");
    rom[0x2200 + 4] = 0;
    // Строка внутри кода без ссылок будет отброшена, а с runtime-чтением — low/medium.
    const code = new CodeBuilder(rom, 0x200);
    code.label("start").moveq(0, 0).lea(0, 0x1000).label("loop");
    code.moveWordIndexed(0, 0, 0, 1);
    code.moveq(0x2a, 2); // constant rule 0x2a, без чтения памяти рядом (после move.w? всё же lookback)
    code.addqWord(0, 2);
    code.cmpiWord(0, 8);
    code.bne("loop");
    code.rts();
    code.resolve();

    const report = analyzeRomDataMap(rom, { fuzz: { iterations: 1, frames: 1, maxStepsPerRun: 500, maxMemoryRecords: 2 } });
    expect(validateDataMapReport(report).success).toBe(true);
    const table = findTable(report, 0x1000);
    expect(table.role).toBe("data-table");
    // Трасса усечена лимитом 2 записей — таблица видна только по первым двум чтениям.
    expect(table.valuesPreview.map((value) => value.unsigned)).toEqual([1000, 2000]);
    expect(table.readPattern.runtimeReads).toBe(2);
    const bare = findText(report, 0x2000);
    expect(bare.nullTerminated).toBe(false);
    expect(bare.confidence).toBe("medium");
    expect(findText(report, 0x2200).confidence).toBe("low");
    // Правило-константа из MOVEQ #$2A остаётся кандидатом (в т.ч. без role threshold/mask).
    expect(findRule(report, 0x2a, 1).role).toBe("constant");
    // Маленький лимит записей трассы даёт warning и счётчик усечённых прогонов.
    expect(report.fuzz.runs[0].truncated).toBe(true);
    expect(report.summary.fuzzTruncatedRuns).toBe(1);
    expect(report.warnings.some((warning) => warning.includes("truncated"))).toBe(true);
  });

  it("supports static-only mode without fuzz and limits candidates", () => {
    const rom = buildDataMapRom();
    const report = analyzeRomDataMap(rom, { fuzz: false });
    expect(report.fuzz.enabled).toBe(false);
    expect(report.fuzz.runs).toEqual([]);
    expect(report.fuzz.romReads).toBe(0);
    expect(report.summary.runtimeRomReads).toBe(0);
    const lookup = findTable(report, 0x1000);
    expect(lookup.confidence).toBe("low");
    expect(lookup.readPattern.runtimeReads).toBe(0);
    expect(lookup.evidence.join("\n")).toContain("static");

    const limited = analyzeRomDataMap(rom, { maxTables: 1, maxTexts: 1, maxRules: 1 });
    expect(limited.tables.length).toBeLessThanOrEqual(1);
    expect(limited.texts.length).toBeLessThanOrEqual(1);
    expect(limited.rules.length).toBeLessThanOrEqual(1);
    expect(limited.warnings.some((warning) => warning.includes("Table candidates truncated"))).toBe(true);
    expect(limited.warnings.some((warning) => warning.includes("Text candidates truncated"))).toBe(true);
    expect(limited.warnings.some((warning) => warning.includes("Rule candidates truncated"))).toBe(true);
    // Ссылки на отброшенную таблицу указателей не должны появляться у текстов.
    for (const text of limited.texts) {
      expect(text.references.some((ref) => ref.kind === "table-pointer")).toBe(false);
    }
  });

  it("validates options and ROM input", () => {
    const rom = buildDataMapRom();
    expect(() => analyzeRomDataMap(new Uint8Array(10))).toThrow(/at least 0x200/);
    expect(() => analyzeRomDataMap(rom, { maxTables: 0 })).toThrow(/maxTables/);
    expect(() => analyzeRomDataMap(rom, { maxTexts: 0 })).toThrow(/maxTexts/);
    expect(() => analyzeRomDataMap(rom, { maxRules: 0 })).toThrow(/maxRules/);
    expect(() => analyzeRomDataMap(rom, { minTextLength: 0 })).toThrow(/minTextLength/);
    expect(() => analyzeRomDataMap(rom, { maxTableSpanBytes: 0 })).toThrow(/maxTableSpanBytes/);
    expect(() => analyzeRomDataMap(rom, { maxStaticTableElements: 0 })).toThrow(/maxStaticTableElements/);
    expect(() => analyzeRomDataMap(rom, { fuzz: { iterations: 0 } })).toThrow(/fuzz.iterations/);
    expect(() => analyzeRomDataMap(rom, { fuzz: { frames: 999 } })).toThrow(/fuzz.frames/);
    expect(() => analyzeRomDataMap(rom, { fuzz: { seed: -1 } })).toThrow(/fuzz.seed/);
    expect(() => analyzeRomDataMap(rom, { fuzz: { maxStepsPerRun: 0 } })).toThrow(/fuzz.maxStepsPerRun/);
    expect(() => analyzeRomDataMap(rom, { fuzz: { region: "bad" as "ntsc" } })).toThrow(/fuzz.region/);
    expect(() => analyzeRomDataMap(rom, { fuzz: { maxMemoryRecords: 0 } })).toThrow(/fuzz.maxMemoryRecords/);
    expect(() => analyzeRomDataMap(rom, { fuzz: null as unknown as boolean })).toThrow(
      /fuzz must be a boolean or an options object/,
    );
  });
});

describe("emulator memory trace extensions for data-map (10.3)", () => {
  it("filters by address ranges and annotates instructionAddress on demand", () => {
    const rom = buildDataMapRom();
    const result = runM68kEmulator(rom, {
      maxSteps: 400,
      exceptionMode: "vector",
      memoryTrace: {
        addressRanges: [{ start: 0x1000, end: 0x1010 }],
        includeReads: true,
        includeWrites: false,
        includeInstructionAddress: true,
        maxRecords: 64,
      },
    });
    expect(result.memoryTrace.length).toBeGreaterThan(0);
    for (const entry of result.memoryTrace) {
      expect(entry.kind).toBe("read");
      expect(entry.address).toBeGreaterThanOrEqual(0x1000);
      expect(entry.address).toBeLessThan(0x1010);
      expect(entry.instructionAddress).toBeDefined();
      expect(entry.instructionAddress!).toBeGreaterThanOrEqual(0x200);
    }
    expect(result.memoryTrace.every((entry) => entry.size === 2)).toBe(true);

    const withoutPc = runM68kEmulator(rom, {
      maxSteps: 50,
      memoryTrace: {
        addressRanges: [{ start: 0x1000, end: 0x1010 }],
        includeReads: true,
        includeWrites: false,
        maxRecords: 16,
      },
    });
    expect(withoutPc.memoryTrace.length).toBeGreaterThan(0);
    expect(withoutPc.memoryTrace.every((entry) => entry.instructionAddress === undefined)).toBe(true);

    // Исключающая граница 0x1000000 (весь 24-битный диапазон) и пустой диапазон.
    const fullRange = runM68kEmulator(rom, {
      maxSteps: 500,
      memoryTrace: {
        addressRanges: [{ start: 0, end: 0x1000000 }],
        includeReads: true,
        includeWrites: false,
        maxRecords: 64,
      },
    });
    expect(fullRange.memoryTrace.some((entry) => entry.address >= 0x1000)).toBe(true);
    const emptyRange = runM68kEmulator(rom, {
      maxSteps: 500,
      memoryTrace: {
        addressRanges: [{ start: 0x2000, end: 0x1000 }],
        includeReads: true,
        includeWrites: false,
        maxRecords: 64,
      },
    });
    expect(emptyRange.memoryTrace).toEqual([]);
  });
});

const duneAvailable = fs.existsSync(DUNE_PATH);

describe.skipIf(!duneAvailable)("data-map (10.3): local Dune integration", () => {
  it("builds a validated report with evidence for a real Dune ROM", () => {
    const rom = fs.readFileSync(DUNE_PATH);
    const report = analyzeRomDataMap(rom, {
      maxTables: 32,
      maxTexts: 32,
      maxRules: 32,
      fuzz: { iterations: 1, frames: 2, maxStepsPerRun: 120_000 },
    });
    expect(validateDataMapReport(report)).toEqual({ success: true, report });
    expect(report.rom.size).toBe(rom.length);
    expect(report.fuzz.runs).toHaveLength(1);
    expect(report.fuzz.romReads).toBeGreaterThan(0);
    expect(report.tables.length).toBeGreaterThan(0);
    expect(report.texts.length).toBeGreaterThan(0);
    expect(report.rules.length).toBeGreaterThan(0);
    expect(report.tables.some((table) => table.references.length > 0)).toBe(true);
    expect(
      report.tables.some(
        (table) => table.readPattern.runtimeReads > 0 && table.evidence.length > 0,
      ),
    ).toBe(true);
    expect(report.texts.some((text) => text.evidence.length > 0)).toBe(true);
    expect(report.rules.every((rule) => rule.evidence.length > 0)).toBe(true);
    expect(report.texts.some((text) => /START GAME|OPTIONS|DUNE/i.test(text.text))).toBe(true);
    // Детерминизм и валидность сериализации
    const again = analyzeRomDataMap(rom, {
      maxTables: 32,
      maxTexts: 32,
      maxRules: 32,
      fuzz: { iterations: 1, frames: 2, maxStepsPerRun: 120_000 },
    });
    expect(computeDataMapHash(again)).toBe(computeDataMapHash(report));
    expect(parseDataMapReportJson(stringifyDataMapReport(report))).toEqual(report);
  }, 60_000);
});

describe("data-map CLI (10.3)", () => {
  it("builds and saves a data map for a workspace ROM", () => {
    const ws = makeTmpWorkspace();
    try {
      fs.writeFileSync(ws.romPath, buildDataMapRom());
      const run = spawnSync(
        process.execPath,
        [distEntry, "data-map", ws.romPath, "--iterations", "1", "--frames", "2"],
        {
          cwd: repoRoot,
          env: { ...process.env, WORKSPACE_PATH: ws.root },
          encoding: "utf-8",
        },
      );
      expect(run.status, run.stderr).toBe(0);
      expect(run.stdout).toContain("Data map saved:");
      expect(run.stdout).toContain("Tables: 3");
      expect(run.stdout).toContain("table_0x001000");
      expect(run.stdout).toContain("text_0x002000");
      expect(run.stdout).toContain("rule_0x0064_2");
      expect(run.stdout).toContain("Fuzz: 1 run(s)");
      const outputPath = path.join(ws.root, "extracted", "test", "analysis", "data_map.json");
      expect(fs.existsSync(outputPath)).toBe(true);
      const report = parseDataMapReportJson(fs.readFileSync(outputPath, "utf-8"));
      expect(report.fuzz.runs).toHaveLength(1);
      expect(report.tables.length).toBe(3);
      expect(findText(report, 0x2000).text).toBe("ALERT MESSAGE");

      const noFuzzRun = spawnSync(
        process.execPath,
        [
          distEntry,
          "data-map",
          ws.romPath,
          "extracted/custom/data_map.json",
          "--no-fuzz",
          "--min-text-length",
          "6",
          "--max-rules",
          "4",
        ],
        {
          cwd: repoRoot,
          env: { ...process.env, WORKSPACE_PATH: ws.root },
          encoding: "utf-8",
        },
      );
      expect(noFuzzRun.status, noFuzzRun.stderr).toBe(0);
      expect(noFuzzRun.stdout).toContain("Fuzz: disabled");
      const customPath = path.join(ws.root, "extracted", "custom", "data_map.json");
      const customReport = parseDataMapReportJson(fs.readFileSync(customPath, "utf-8"));
      expect(customReport.fuzz.enabled).toBe(false);
      expect(customReport.config.minTextLength).toBe(6);
      expect(customReport.rules.length).toBeLessThanOrEqual(4);
    } finally {
      ws.cleanup();
    }
  });

  it("validates CLI arguments and output paths", () => {
    const ws = makeTmpWorkspace();
    try {
      fs.writeFileSync(ws.romPath, buildDataMapRom());
      const env = { ...process.env, WORKSPACE_PATH: ws.root };
      const missingRom = spawnSync(process.execPath, [distEntry, "data-map"], {
        cwd: repoRoot,
        env,
        encoding: "utf-8",
      });
      expect(missingRom.status).toBe(1);
      expect(missingRom.stderr).toMatch(/ROM path is required/);

      const badOutput = spawnSync(
        process.execPath,
        [distEntry, "data-map", ws.romPath, "../escape.json"],
        { cwd: repoRoot, env, encoding: "utf-8" },
      );
      expect(badOutput.status).toBe(1);
      expect(badOutput.stderr).toMatch(/inside workspace\/extracted/);

      const badOption = spawnSync(
        process.execPath,
        [distEntry, "data-map", ws.romPath, "--unknown"],
        { cwd: repoRoot, env, encoding: "utf-8" },
      );
      expect(badOption.status).toBe(1);
      expect(badOption.stderr).toMatch(/unknown option --unknown/);

      const badRange = spawnSync(
        process.execPath,
        [distEntry, "data-map", ws.romPath, "--frames", "999"],
        { cwd: repoRoot, env, encoding: "utf-8" },
      );
      expect(badRange.status).toBe(1);
      expect(badRange.stderr).toMatch(/fuzz.frames/);

      const badRegion = spawnSync(
        process.execPath,
        [distEntry, "data-map", ws.romPath, "--region", "mars"],
        { cwd: repoRoot, env, encoding: "utf-8" },
      );
      expect(badRegion.status).toBe(1);
      expect(badRegion.stderr).toMatch(/--region must be 'ntsc' or 'pal'/);

      const noFuzzConflict = spawnSync(
        process.execPath,
        [distEntry, "data-map", ws.romPath, "--no-fuzz", "--frames", "2"],
        { cwd: repoRoot, env, encoding: "utf-8" },
      );
      expect(noFuzzConflict.status).toBe(1);
      expect(noFuzzConflict.stderr).toMatch(/--no-fuzz cannot be combined/);
    } finally {
      ws.cleanup();
    }
  });
});
