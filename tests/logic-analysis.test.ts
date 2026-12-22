import { describe, it, expect } from "vitest";
import {
  analyzeM68kDisassembly,
  logicAnalysisComments,
  scanRomForSignatureCandidates,
} from "@ai-gen-reverser/extractor/core/logic.js";

const CONTROLLER_DISASM = [
  "0x00000200      103900a10003  move.b 0xa10003.l, d0",
  "0x00000206      0200003f      andi.b 0x3f, d0",
  "0x0000020a      4e75          rts",
].join("\n");

const VBLANK_DISASM = [
  "0x00000200      08390003000c0004  btst 0x3, 0xc00004.l",
  "0x00000208      67f6              beq.s 0x00000200",
  "0x0000020a      4e75              rts",
].join("\n");

const MAIN_LOOP_DISASM = [
  "0x00000300      4eb900000400  jsr 0x00000400.l",
  "0x00000306      4eb900000420  jsr 0x00000420.l",
  "0x0000030c      60f2          bra.s 0x00000300",
].join("\n");

const COMBAT_DISASM = [
  "0x00000200      4e56fff0      link a6, -0x10",
  "0x00000204      32280010      move.w 0x10(a0), d1",
  "0x00000208      c2fc000a      mulu.w 0xa, d1",
  "0x0000020c      32280014      move.w 0x14(a0), d1",
  "0x00000210      92780012      sub.w 0x12(a0), d1",
  "0x00000214      4e5e          unlk a6",
  "0x00000216      4e75          rts",
].join("\n");

describe("core/logic: сигнатуры функций", () => {
  it("распознаёт чтение джойстика и предлагает readJoystickInput", () => {
    const analysis = analyzeM68kDisassembly(CONTROLLER_DISASM);
    const controller = analysis.signatures.find((s) => s.kind === "controller-read");
    expect(controller).toBeDefined();
    expect(controller?.confidence).toBe("high");
    expect(controller?.evidence.join(" ")).toContain("0xa10003");
    expect(analysis.suggestedName).toBe("readJoystickInput");
    expect(analysis.referencedPorts).toContain("0xA10003");
    expect(analysis.warnings).toEqual([]);
  });

  it("распознаёт ожидание VBlank (опрос 0xC00004 + обратная ветвь)", () => {
    const analysis = analyzeM68kDisassembly(VBLANK_DISASM);
    expect(analysis.signatures.map((s) => s.kind)).toContain("vblank-wait");
    expect(analysis.signatures.find((s) => s.kind === "vblank-wait")?.confidence).toBe("high");
    expect(analysis.suggestedName).toBe("waitForVBlank");
    expect(analysis.backwardBranches).toBe(1);
  });

  it("распознаёт главный цикл с вызовами подпрограмм и обратной ветвью", () => {
    const analysis = analyzeM68kDisassembly(MAIN_LOOP_DISASM);
    expect(analysis.signatures.map((s) => s.kind)).toContain("main-loop");
    expect(analysis.callCount).toBe(2);
    expect(analysis.suggestedName).toBe("mainLoop");
  });

  it("распознаёт jump-таблицу, арифметику боя и поля структур", () => {
    const jump = analyzeM68kDisassembly("0x00000200      4ed0          jmp (a0)");
    expect(jump.signatures.map((s) => s.kind)).toContain("jump-table");
    expect(jump.suggestedName).toBe("dispatchJumpTable");

    const combat = analyzeM68kDisassembly(COMBAT_DISASM);
    const kinds = combat.signatures.map((s) => s.kind);
    expect(kinds).toContain("math");
    expect(kinds).toContain("struct-access");
    expect(combat.suggestedName).toBe("calculateCombat");

    const update = analyzeM68kDisassembly(
      [
        "0x00000200      30280010      move.w 0x10(a0), d0",
        "0x00000204      d0680004      add.w 0x4(a0), d0",
        "0x00000208      31400010      move.w d0, 0x10(a0)",
      ].join("\n"),
    );
    expect(update.signatures.map((s) => s.kind)).toContain("struct-access");
    expect(update.suggestedName).toBe("updateUnitPosition");
  });

  it("распознаёт DBcc-обратные ветви (dbf/dbra/dbcc) в backwardBranches и сигнатурах", () => {
    for (const mnemonic of ["dbf", "dbra", "dbcc"]) {
      const loop = analyzeM68kDisassembly(`0x00000200      51c8fffe      ${mnemonic} d0, 0x000001fe`);
      expect(loop.backwardBranches, mnemonic).toBe(1);

      const vblankLoop = analyzeM68kDisassembly(
        [
          "0x00000300      08390003000c0004  btst 0x3, 0xc00004.l",
          `0x00000308      51c8fff6      ${mnemonic} d0, 0x00000300`,
          "0x0000030a      4e75          rts",
        ].join("\n"),
      );
      expect(vblankLoop.signatures.map((s) => s.kind), mnemonic).toContain("vblank-wait");
      expect(vblankLoop.suggestedName, mnemonic).toBe("waitForVBlank");
    }

    const mainLoop = analyzeM68kDisassembly(
      [
        "0x00000200      4eb900000400  jsr 0x00000400.l",
        "0x00000206      51c8fff8      dbra d0, 0x00000200",
        "0x00000208      4e75          rts",
      ].join("\n"),
    );
    expect(mainLoop.signatures.map((s) => s.kind)).toContain("main-loop");
    expect(mainLoop.suggestedName).toBe("mainLoop");
  });

  it("не выдумывает сигнатуры для нейтральной функции и формирует комментарии", () => {
    const neutral = analyzeM68kDisassembly(
      ["0x00000200      4e71          nop", "0x00000202      7000          moveq 0x0, d0", "0x00000204      4e75          rts"].join("\n"),
    );
    expect(neutral.signatures).toEqual([]);
    expect(neutral.suggestedName).toBeNull();
    expect(logicAnalysisComments(neutral)).toEqual([]);

    const comments = logicAnalysisComments(analyzeM68kDisassembly(CONTROLLER_DISASM));
    expect(comments).toHaveLength(1);
    expect(comments[0]).toMatch(/Detected signature controller-read \(high\)/);
  });
});

describe("core/logic: скан сырого ROM по сигнатурам портов", () => {
  it("находит кандидатов перед ссылками на 0xA10003 и 0xC00004", () => {
    const rom = Buffer.alloc(0x1000);
    // Предыдущая функция завершилась RTS, следующая начинается с move.b 0xa10003.l, d0.
    rom.writeUInt16BE(0x4e75, 0x300);
    Buffer.from("103900a10003", "hex").copy(rom, 0x302);

    // Функция с LINK A6 и опросом статуса VDP 0xc00004.
    rom.writeUInt16BE(0x4e56, 0x500);
    rom.writeUInt16BE(0xfff0, 0x502);
    Buffer.from("0839000300c00004", "hex").copy(rom, 0x504);

    const candidates = scanRomForSignatureCandidates(rom);
    const controller = candidates.find((c) => c.address === 0x302);
    expect(controller).toBeDefined();
    expect(controller?.signatures).toContain("controller-read");
    expect(controller?.ports).toContain("0xA10003");
    expect(controller?.referenceAddresses).toContain(0x304);

    const vblank = candidates.find((c) => c.address === 0x500);
    expect(vblank).toBeDefined();
    expect(vblank?.signatures).toContain("vblank-wait");
    expect(vblank?.ports).toContain("0xC00004");
  });

  it("возвращает пустой список для ROM без ссылок на порты", () => {
    expect(scanRomForSignatureCandidates(Buffer.alloc(0x400))).toEqual([]);
  });
});
