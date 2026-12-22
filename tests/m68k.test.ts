import { describe, it, expect } from "vitest";
import ts from "typescript";
import {
  MAX_LOGIC_INSTRUCTION_COUNT,
  convertM68kToTypeScript,
  defaultFunctionName,
  isValidTsIdentifier,
  logicFunctionFileName,
  parseM68kDisassembly,
  parseM68kNumber,
  parseM68kOperand,
  parseM68kRegister,
  splitM68kOperands,
} from "@ai-gen-reverser/extractor/core/m68k.js";

function checkTypeScript(source: string): ts.Diagnostic[] {
  const result = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      strict: true,
    },
    reportDiagnostics: true,
  });
  return result.diagnostics ?? [];
}

function loadGeneratedFunction(source: string, name: string): (memory: Record<string, unknown>) => void {
  const result = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      strict: true,
    },
  });
  const mod: { exports: Record<string, (memory: unknown) => void> } = { exports: {} };
  new Function("exports", "module", result.outputText)(mod.exports, mod);
  return mod.exports[name] as (memory: Record<string, unknown>) => void;
}

function memoryMock() {
  const bytes = new Map<number, number>();
  const writes: Array<[string, number, number]> = [];
  const memory = {
    read8: (address: number) => bytes.get(address) ?? 0,
    read16: (address: number) => ((bytes.get(address) ?? 0) << 8) | (bytes.get(address + 1) ?? 0),
    read32: (address: number) =>
      (((bytes.get(address) ?? 0) << 24) |
        ((bytes.get(address + 1) ?? 0) << 16) |
        ((bytes.get(address + 2) ?? 0) << 8) |
        (bytes.get(address + 3) ?? 0)) >>>
      0,
    write8: (address: number, value: number) => {
      bytes.set(address, value & 0xff);
      writes.push(["b", address, value & 0xff]);
    },
    write16: (address: number, value: number) => {
      bytes.set(address, (value >>> 8) & 0xff);
      bytes.set(address + 1, value & 0xff);
      writes.push(["w", address, value & 0xffff]);
    },
    write32: (address: number, value: number) => {
      bytes.set(address, (value >>> 24) & 0xff);
      bytes.set(address + 1, (value >>> 16) & 0xff);
      bytes.set(address + 2, (value >>> 8) & 0xff);
      bytes.set(address + 3, value & 0xff);
      writes.push(["l", address, value >>> 0]);
    },
  };
  return { memory, writes };
}

describe("core/m68k: парсинг примитивов", () => {
  it("делит операнды по запятым верхнего уровня", () => {
    expect(splitM68kOperands("d0-d2/a3, -(sp)")).toEqual(["d0-d2/a3", "-(sp)"]);
    expect(splitM68kOperands("0x10(a0, d0.w), d1")).toEqual(["0x10(a0, d0.w)", "d1"]);
  });

  it("парсит числа в разных форматах r2/M68k", () => {
    expect(parseM68kNumber("0x8004")).toBe(0x8004);
    expect(parseM68kNumber("$8004")).toBe(0x8004);
    expect(parseM68kNumber("8004h")).toBe(0x8004);
    expect(parseM68kNumber("-0x10")).toBe(-16);
    expect(parseM68kNumber("0xb293e.l")).toBe(0xb293e);
    expect(parseM68kNumber("1234")).toBe(1234);
    expect(parseM68kNumber("nope")).toBeNull();
  });

  it("парсит регистры, включая sp и r0..r15", () => {
    expect(parseM68kRegister("d3")).toEqual({ kind: "d", index: 3 });
    expect(parseM68kRegister("a7")).toEqual({ kind: "a", index: 7 });
    expect(parseM68kRegister("sp")).toEqual({ kind: "a", index: 7 });
    expect(parseM68kRegister("r0")).toEqual({ kind: "d", index: 0 });
    expect(parseM68kRegister("r15")).toEqual({ kind: "a", index: 7 });
    expect(parseM68kRegister("pc")).toEqual({ kind: "special", name: "pc" });
    expect(parseM68kRegister("nope")).toBeNull();
  });

  it("парсит эффективные адреса M68k", () => {
    expect(parseM68kOperand("#$8004")).toEqual({ kind: "imm", value: 0x8004 });
    expect(parseM68kOperand("0xc00004.w")).toEqual({ kind: "abs", address: 0xc00004 });
    expect(parseM68kOperand("(a0)")).toEqual({ kind: "ind", reg: 0 });
    expect(parseM68kOperand("(a0)+")).toEqual({ kind: "postinc", reg: 0 });
    expect(parseM68kOperand("-(a7)")).toEqual({ kind: "predec", reg: 7 });
    expect(parseM68kOperand("0x10(a0)")).toEqual({ kind: "disp", disp: 0x10, reg: 0 });
    expect(parseM68kOperand("-0x10(a0)")).toEqual({ kind: "disp", disp: -0x10, reg: 0 });
    expect(parseM68kOperand("0x1234(pc)")).toEqual({ kind: "pcrel", disp: 0x1234, absolute: true });
    expect(parseM68kOperand("(0x10,pc)")).toEqual({ kind: "pcrel", disp: 0x10, absolute: false });
    expect(parseM68kOperand("0x10(a1, d2.w*4)")).toEqual({
      kind: "indexed",
      disp: 0x10,
      base: { kind: "a", reg: 1 },
      index: { kind: "d", index: 2 },
      indexSize: "w",
      scale: 4,
      pcDispAbsolute: false,
    });
  });

  it("парсит вывод r2 pd и отбрасывает комментарии", () => {
    const text = [
      "0x00000200      4e71          nop",
      "",
      "0x00000202      7000          moveq 0x0, d0 ; comment",
      "some garbage line",
      "0x00000204      4e75          rts",
      "0x00000206      33fc010000..  move.w 0x100, 0xa11100.l",
    ].join("\n");
    const instructions = parseM68kDisassembly(text);
    expect(instructions).toHaveLength(4);
    expect(instructions[0]).toMatchObject({ address: 0x200, bytes: "4e71", mnemonic: "nop" });
    expect(instructions[1].operands).toEqual(["0x0", "d0"]);
    expect(instructions[1]).toMatchObject({ mnemonic: "moveq", operandText: "0x0, d0" });
    // r2 может обрезать колонку байт длинной инструкции символом ".." — строка не теряется.
    expect(instructions[3]).toMatchObject({ address: 0x206, mnemonic: "move.w" });
  });
});

describe("core/m68k: преобразование в TypeScript", () => {
  it("генерирует валидный TS-модуль для базового кода фикстуры", () => {
    const converted = convertM68kToTypeScript({
      disassembly: [
        "0x00000200  4e71  nop",
        "0x00000202  7000  moveq 0x0, d0",
        "0x00000204  4e75  rts",
      ].join("\n"),
      source: "test.gen",
    });
    expect(converted.name).toBe("sub_0200");
    expect(converted.startAddress).toBe(0x200);
    expect(converted.endAddress).toBe(0x206);
    expect(converted.instructionCount).toBe(3);
    expect(converted.warnings).toEqual([]);
    expect(converted.typescript).toContain("export function sub_0200(memory: M68kMemory): void");
    expect(converted.typescript).toContain("case 0x000200:");
    expect(converted.typescript).toContain("case 0x000202:");
    expect(converted.typescript).toContain("case 0x000204:");
    expect(converted.typescript).toContain("return;");
    expect(converted.typescript).toContain("// Source: test.gen");
    expect(checkTypeScript(converted.typescript)).toEqual([]);
  });

  it("поддерживает ветви, вызовы, стек и цикл через switch(pc)", () => {
    const converted = convertM68kToTypeScript({
      disassembly: [
        "0x00000200  4e56fffc  link a6, 0xfffc",
        "0x00000204  7000      moveq 0x0, d0",
        "0x00000206  4e71      nop",
        "0x00000208  6604      bne 0x00020e",
        "0x0000020a  4eb900000300  jsr 0x000300.l",
        "0x00000210  51c8fffe  dbf d0, 0x000210",
        "0x00000214  4e5e      unlk a6",
        "0x00000216  4e75      rts",
      ].join("\n"),
      functionName: "doThing",
    });
    expect(converted.name).toBe("doThing");
    expect(converted.warnings).toEqual([]);
    expect(converted.typescript).toContain("sp = (sp - 4) >>> 0;");
    expect(converted.typescript).toContain("write32(sp, a6);");
    expect(converted.typescript).toContain("sp = (sp + (-0x4)) >>> 0;");
    expect(converted.typescript).toContain("if (flags.z === 0) { pc = 0x00020E; }");
    expect(converted.typescript).toContain("pc = _target;");
    expect(converted.typescript).toContain("if ((d0 & 0xffff) !== 0xffff && true)");
    expect(converted.typescript).toContain("a6 = read32(sp);");
    expect(checkTypeScript(converted.typescript)).toEqual([]);
  });

  it("транслирует move/add/sub/cmp/and/shift/movem/битовые операции", () => {
    const converted = convertM68kToTypeScript({
      disassembly: [
        "0x00000200  13fc00001234  move.b 0x12, 0x4000.w",
        "0x00000206  7005      moveq 0x5, d0",
        "0x00000208  5240      addq.w 0x1, d0",
        "0x0000020a  04400001  subi.w 0x1, d0",
        "0x0000020e  c0fc0003  muls.w 0x3, d0",
        "0x00000212  e248      lsr.w 0x1, d0",
        "0x00000214  08000001  btst 0x1, d0",
        "0x00000218  4cdf0003  movem.w (sp)+, d0-d1",
        "0x0000021c  4e75      rts",
      ].join("\n"),
    });
    expect(converted.warnings).toEqual([]);
    expect(converted.typescript).toContain("write8(0x004000, _v);");
    expect(converted.typescript).toContain('_setAddFlags(_d, 0x1, "w")');
    expect(converted.typescript).toContain('_setSubFlags(_d, 0x1, "w")');
    expect(converted.typescript).toContain("Math.imul");
    expect(converted.typescript).toContain('_shift("lsr", _d, 0x1, "w")');
    expect(converted.typescript).toContain("flags.z = ((d0 >>> (_bit & 31))");
    expect(converted.typescript).toContain("_signExtend((_d0) & 0xffff, 16) >>> 0");
    expect(checkTypeScript(converted.typescript)).toEqual([]);
  });

  it("исправляет pc-relative адрес из r2 (абсолютный target) и индексированный режим", () => {
    const converted = convertM68kToTypeScript({
      disassembly: [
        "0x00000200  41fa0100  lea 0x000302(pc), a0",
        "0x00000204  20300002  move.l 0x000302(pc,d0.w), d1",
        "0x00000208  4e75      rts",
      ].join("\n"),
    });
    expect(converted.warnings).toEqual([]);
    expect(converted.typescript).toContain("a0 = (0x000302) >>> 0;");
    expect(converted.typescript).toContain("read32(((0x000302 + _signExtend(d0 & 0xffff, 16)) >>> 0))");
  });

  it("выполняет сгенерированную функцию на mock-памяти", () => {
    const converted = convertM68kToTypeScript({
      disassembly: [
        "0x00000200  7005      moveq 0x5, d0",
        "0x00000202  5240      addq.l 0x3, d0",
        "0x00000204  23c000001000  move.l d0, 0x00001000.l",
        "0x0000020a  4e75      rts",
      ].join("\n"),
    });
    const { memory, writes } = memoryMock();
    const fn = loadGeneratedFunction(converted.typescript, "sub_0200");
    fn(memory);
    expect(writes).toContainEqual(["l", 0x1000, 8]);
  });

  it("неизвестная инструкция превращается в TODO и предупреждение", () => {
    const converted = convertM68kToTypeScript({
      disassembly: ["0x00000200  ffff  invalid", "0x00000202  4e75  rts"].join("\n"),
      functionName: "withUnknown",
    });
    expect(converted.warnings).toHaveLength(1);
    expect(converted.warnings[0]).toMatch(/invalid/);
    expect(converted.typescript).toContain("// TODO(unsupported): invalid");
    expect(checkTypeScript(converted.typescript)).toEqual([]);
  });

  it("ограничивает количество инструкций и валидирует имя/вход", () => {
    const converted = convertM68kToTypeScript({
      disassembly: [
        "0x00000200  4e71  nop",
        "0x00000202  4e71  nop",
        "0x00000204  4e71  nop",
      ].join("\n"),
      instructionCount: 2,
    });
    expect(converted.instructionCount).toBe(2);
    expect(converted.endAddress).toBe(0x204);
    expect(MAX_LOGIC_INSTRUCTION_COUNT).toBe(1000);

    expect(() =>
      convertM68kToTypeScript({
        disassembly: "0x00000200  4e71  nop",
        functionName: "class",
      }),
    ).toThrow(/Invalid function name/);
    expect(() => convertM68kToTypeScript({ disassembly: "not a disassembly" })).toThrow(/no M68k instructions/);
    expect(() => convertM68kToTypeScript({ disassembly: "0x00000200  4e71  nop", instructionCount: 0 })).toThrow(
      /instructionCount/,
    );
  });

  it("RMW-инструкции с (An)+/-(An): эффективный адрес вычисляется один раз, запись по нему", () => {
    const converted = convertM68kToTypeScript({
      disassembly: [
        "0x00000200  46d8      not.w (a0)+",
        "0x00000202  d158      add.w d0, (a0)+",
        "0x00000204  5258      addq.w 0x1, (a0)+",
        "0x00000206  5258      addq.w 0x1, -(a0)",
        "0x00000208  01d8      bset d0, (a0)+",
        "0x0000020a  4e75      rts",
      ].join("\n"),
    });
    expect(converted.warnings).toEqual([]);
    const ts = converted.typescript;
    // (An)+: ровно один инкремент на инструкцию (3 слова + bset как байт), чтение и запись по _ea.
    expect(ts.match(/a0 = \(a0 \+ 2\) >>> 0;/g)).toHaveLength(3);
    expect(ts.match(/a0 = \(a0 \+ 1\) >>> 0;/g)).toHaveLength(1);
    // -(An): ровно один декремент и запись по _ea.
    expect(ts.match(/a0 = \(a0 - 2\) >>> 0;/g)).toHaveLength(1);
    expect(ts).toContain("const _ea = (a0) >>> 0;");
    expect(ts).toContain("write16(_ea, _v);");
    expect(ts).toContain("write8(_ea, _v);");
    expect(checkTypeScript(ts)).toEqual([]);

    // Исполняем not.w (a0)+ отдельно: запись по старому адресу (a0 = 0), не по a0+2.
    const notConverted = convertM68kToTypeScript({
      disassembly: [
        "0x00000200  46d8      not.w (a0)+",
        "0x00000202  4e75      rts",
      ].join("\n"),
    });
    const { memory, writes } = memoryMock();
    memory.write16(0, 0x00ff);
    writes.length = 0;
    const fn = loadGeneratedFunction(notConverted.typescript, "sub_0200");
    fn(memory);
    expect(writes).toEqual([["w", 0, 0xff00]]);
  });

  it("warnings не зависят от текста description/comments", () => {
    const converted = convertM68kToTypeScript({
      disassembly: ["0x00000200  4e71      nop", "0x00000202  4e75      rts"].join("\n"),
      description: "Комментарий // TODO(unsupported): это не инструкция",
      comments: ["// TODO(unsupported): и это тоже"],
    });
    expect(converted.warnings).toEqual([]);

    const unsupportedOnly = convertM68kToTypeScript({
      disassembly: ["0x00000200  ffff      invalid", "0x00000202  4e75      rts"].join("\n"),
    });
    expect(unsupportedOnly.warnings).toHaveLength(1);
    expect(unsupportedOnly.warnings[0]).toMatch(/Unsupported instruction 'invalid' at 0x000200/);
  });

  it("хелперы имён и файлов", () => {
    expect(defaultFunctionName(0x4000)).toBe("sub_4000");
    expect(defaultFunctionName(0x123)).toBe("sub_0123");
    expect(isValidTsIdentifier("sub_4000")).toBe(true);
    expect(isValidTsIdentifier("doThing$")).toBe(true);
    expect(isValidTsIdentifier("class")).toBe(false);
    expect(isValidTsIdentifier("1abc")).toBe(false);
    expect(isValidTsIdentifier("__proto__")).toBe(false);
    expect(isValidTsIdentifier("constructor")).toBe(false);
    expect(isValidTsIdentifier("prototype")).toBe(false);
    expect(logicFunctionFileName("sub_4000")).toBe("sub_4000.ts");
    expect(logicFunctionFileName("doThing")).toBe("do_thing.ts");
  });
});
