import { describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { spawnSync } from "child_process";
import {
  MIGRATION_ORDER,
  SubsystemMigrationValidationError,
  computeSubsystemMigrationHash,
  parseSubsystemMigration,
  parseSubsystemMigrationJson,
  stringifySubsystemMigration,
  validateSubsystemMigration,
  type MigrationFunction,
  type MigrationRunSummary,
  type SubsystemMigrationReport,
} from "@ai-gen-reverser/contracts/subsystem-migration.js";
import { liftM68kProgram } from "@ai-gen-reverser/extractor/core/ir-lift.js";
import {
  computeLinkedInstructionHash,
  computeM68kLinkedProgramHash,
  linkM68kProgram,
  stringifyM68kLinkedProgram,
} from "@ai-gen-reverser/extractor/core/m68k-linked-program.js";
import { computeLiftedProgramHash } from "@ai-gen-reverser/contracts/lifted-program.js";
import {
  compareMigrationRuns,
  migrateSubsystems,
  summarizeMigrationRun,
  type MigrationRunDigest,
} from "@ai-gen-reverser/extractor/core/subsystem-migration.js";
import { makeTmpWorkspace } from "./helpers/fixture-rom.js";

const repoRoot = process.cwd();
const distEntry = path.join(repoRoot, "dist", "index.js");

function makeRom(write: (ctx: { put: (address: number, words: number[]) => void; rom: Buffer }) => void): Buffer {
  const rom = Buffer.alloc(0x2000);
  rom.writeUInt32BE(0x00fffffc, 0);
  rom.writeUInt32BE(0x00000200, 4);
  const put = (address: number, words: number[]): void => {
    for (let i = 0; i < words.length; i++) rom.writeUInt16BE(words[i] & 0xffff, address + i * 2);
  };
  write({ put, rom });
  return rom;
}

const SUBSYSTEM_FUNCTIONS: Array<{ address: number; name: string; ram: number }> = [
  { address: 0x300, name: "readControllerInput", ram: 0xff0010 },
  { address: 0x400, name: "updatePlayerPosition", ram: 0xff0012 },
  { address: 0x500, name: "updateEnemyAi", ram: 0xff0014 },
  { address: 0x600, name: "resolveCombatDamage", ram: 0xff0016 },
  { address: 0x700, name: "updateHudScore", ram: 0xff0018 },
  { address: 0x800, name: "handleMenuOptions", ram: 0xff001a },
  { address: 0x900, name: "updateMapLevel", ram: 0xff001c },
];

const TEST_MARKUP = {
  functions: SUBSYSTEM_FUNCTIONS.map((fn) => ({ address: `0x000${fn.address.toString(16).toUpperCase()}`, name: fn.name })),
};

/** Синтетический ROM: главный цикл вызывает функции подсистем; menu опционально не исполняется. */
function migrationRom(options: { exerciseMenu?: boolean } = {}): Buffer {
  const exerciseMenu = options.exerciseMenu !== false;
  return makeRom(({ put }) => {
    let addr = 0x200;
    for (const target of [0x300, 0x400, 0x500, 0x600, 0x700]) {
      put(addr, [0x4eb9, 0x0000, target]);
      addr += 6;
    }
    if (!exerciseMenu) {
      // tst.w 0xFF0020; beq.s +6 (пропуск следующего jsr); при RAM=0 переход выполняется.
      put(addr, [0x4a79, 0x00ff, 0x0020]);
      addr += 6;
      put(addr, [0x6706]);
      addr += 2;
    }
    put(addr, [0x4eb9, 0x0000, 0x0800]);
    addr += 6;
    put(addr, [0x4eb9, 0x0000, 0x0900]);
    addr += 6;
    const next = addr + 2;
    const disp = 0x200 - next;
    put(addr, [0x6000 | (disp & 0xff)]);
    // input: move.b 0xA10003, d0; andi.b #0x0F, d0; rts
    put(0x300, [0x1039, 0x00a1, 0x0003, 0x0200, 0x000f, 0x4e75]);
    for (const fn of SUBSYSTEM_FUNCTIONS.slice(1)) {
      // addq.w #1, <ram>; rts
      put(fn.address, [0x5279, (fn.ram >>> 16) & 0xffff, fn.ram & 0xffff, 0x4e75]);
    }
  });
}

function emptyDigest(overrides: Partial<MigrationRunDigest> = {}): MigrationRunDigest {
  const base: MigrationRunDigest = {
    frames: 1,
    steps: 10,
    cycles: 100,
    stopReason: "frame-limit",
    halted: false,
    frameFrames: [0],
    frameDigests: ["0:320x224:1:0:0:0:0:aaaa"],
    frameHashes: ["aaaa"],
    framesDigestSha256: "f".repeat(64),
    finalFrameSha256: "aaaa",
    ramFrames: [0],
    ramDigests: ["0:bbbb"],
    ramHashes: ["bbbb"],
    ramDigestSha256: "e".repeat(64),
    finalRamSha256: "bbbb",
    finalStateSha256: "d".repeat(64),
    audioSha256: null,
    interrupts: 1,
    exceptions: 0,
    interruptsSha256: "c".repeat(64),
    exceptionsSha256: "b".repeat(64),
    registers: {
      pc: 0x200,
      sr: 0x2700,
      usp: 0,
      ssp: 0xfffffc,
      d: [0, 0, 0, 0, 0, 0, 0, 0],
      a: [0, 0, 0, 0, 0, 0, 0xfffffc, 0],
    },
  };
  return { ...base, ...overrides };
}

describe("subsystem-migration (этап 14.2)", () => {
  it("идёт по порядку input → movement → ai → combat → hud → menu → map и закрепляет подсистемы после сверки с точным ядром", () => {
    const rom = migrationRom();
    const lifted = liftM68kProgram(rom, {
      game: "synthetic",
      markup: TEST_MARKUP,
      linkOptions: { discoverRamCode: false },
    });
    expect(lifted.functions.map((fn) => fn.subsystem)).toEqual(
      expect.arrayContaining([...MIGRATION_ORDER]),
    );

    const options = {
      rom,
      lifted,
      linkOptions: { discoverRamCode: false },
      frames: 2,
    } as const;
    const report = migrateSubsystems(options);
    const again = migrateSubsystems(options);
    expect(stringifySubsystemMigration(report)).toBe(stringifySubsystemMigration(again));
    expect(report.format).toBe("subsystem-migration");
    expect(report.game).toBe("synthetic");
    expect(report.order).toEqual([...MIGRATION_ORDER]);
    expect(report.contentHash).toBe(computeSubsystemMigrationHash(report));
    expect(report.liftedProgramHash).toBe(lifted.contentHash);

    const parsed = parseSubsystemMigrationJson(stringifySubsystemMigration(report));
    expect(parsed.contentHash).toBe(report.contentHash);
    expect(validateSubsystemMigration(parsed).valid).toBe(true);

    expect(report.stages.map((stage) => stage.subsystem)).toEqual([...MIGRATION_ORDER]);
    expect(report.stages.every((stage) => stage.status === "migrated")).toBe(true);
    for (const stage of report.stages) {
      expect(stage.functions.length).toBeGreaterThan(0);
      expect(stage.verification).toBeDefined();
      expect(stage.verification!.matches).toBe(true);
      expect(stage.verification!.divergence).toBeUndefined();
      expect(stage.verification!.coverage).toMatchObject({
        functions: stage.functions.length,
        exercisedFunctions: stage.functions.length,
        missingFunctionIds: [],
      });
      expect(stage.verification!.coverage.executedInstructions).toBeGreaterThan(0);
      expect(stage.verification!.expected).toEqual(stage.verification!.actual);
      expect(stage.verification!.expected.finalRamSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(stage.functions.map((fn) => fn.liftedSourceSha256)).toEqual(
        stage.functions.map((fn) => lifted.functions.find((f) => f.id === fn.id)!.sourceSha256),
      );
      for (const fn of stage.functions) expect(fn.steppedSourceSha256).toMatch(/^[0-9a-f]{64}$/);
      // список функций стадии отсортирован по адресу
      const addresses = stage.functions.map((fn) => fn.entryAddress);
      expect(addresses).toEqual([...addresses].sort((a, b) => a - b));
    }
    expect(report.summary).toMatchObject({
      subsystems: 7,
      migrated: 7,
      failed: 0,
      pending: 0,
      empty: 0,
      functionsFailed: 0,
      functionsPending: 0,
      functionsOutsideOrder: 0,
      verifiedFrames: 2,
    });
    expect(report.summary.functionsTotal).toBe(report.summary.functionsMigrated);
  });

  it("останавливается на неисполненной подсистеме (failed по покрытию) и оставляет следующие pending", () => {
    const rom = migrationRom({ exerciseMenu: false });
    const lifted = liftM68kProgram(rom, {
      game: "synthetic",
      markup: TEST_MARKUP,
      linkOptions: { discoverRamCode: false },
    });
    expect(lifted.functions.some((fn) => fn.subsystem === "menu")).toBe(true);

    const report = migrateSubsystems({
      rom,
      lifted,
      linkOptions: { discoverRamCode: false },
      frames: 2,
    });
    const bySubsystem = new Map(report.stages.map((stage) => [stage.subsystem, stage]));
    expect(bySubsystem.get("input")!.status).toBe("migrated");
    expect(bySubsystem.get("movement")!.status).toBe("migrated");
    expect(bySubsystem.get("ai")!.status).toBe("migrated");
    expect(bySubsystem.get("combat")!.status).toBe("migrated");
    expect(bySubsystem.get("hud")!.status).toBe("migrated");
    const menu = bySubsystem.get("menu")!;
    expect(menu.status).toBe("failed");
    expect(menu.reason).toMatch(/not exercised/);
    expect(menu.verification?.matches).toBe(true);
    expect(menu.verification?.coverage.missingFunctionIds.length).toBe(1);
    const map = bySubsystem.get("map")!;
    expect(map.status).toBe("pending");
    expect(map.reason).toMatch(/blocked by failed subsystem 'menu'/);
    expect(map.verification).toBeUndefined();
    expect(report.summary).toMatchObject({
      migrated: 5,
      failed: 1,
      pending: 1,
      empty: 0,
      functionsPending: map.functions.length,
    });

    const relaxed = migrateSubsystems({
      rom,
      lifted,
      linkOptions: { discoverRamCode: false },
      frames: 2,
      requireCoverage: false,
    });
    expect(relaxed.stages.find((stage) => stage.subsystem === "menu")!.status).toBe("migrated");
    expect(relaxed.stages.find((stage) => stage.subsystem === "map")!.status).toBe("migrated");
    expect(relaxed.summary.pending).toBe(0);
    expect(relaxed.warnings.some((warning) => warning.includes("unexercised"))).toBe(true);
  });

  it("не исполняет недоверенный текст инструкций из linked/lifted JSON (инъекция через U+2028 не срабатывает)", () => {
    const rom = migrationRom();
    const linked = linkM68kProgram(rom, { discoverRamCode: false });
    const lifted = liftM68kProgram(rom, {
      game: "injection",
      markup: TEST_MARKUP,
      linked,
    });
    const tamperedLinked = JSON.parse(JSON.stringify(linked)) as typeof linked;
    const fn = tamperedLinked.functions.find((entry) => entry.entryAddress === 0x300)!;
    fn.instructions[0]!.text = "injected\u2028globalThis.__migrationInject = true;//\u2029";
    fn.instructionHash = computeLinkedInstructionHash(fn.instructions);
    tamperedLinked.contentHash = computeM68kLinkedProgramHash(tamperedLinked);

    const liftedDraft = JSON.parse(JSON.stringify(lifted)) as typeof lifted;
    delete (liftedDraft as { contentHash?: string }).contentHash;
    liftedDraft.source.linkedHash = tamperedLinked.contentHash;
    const tamperedLifted = {
      ...liftedDraft,
      contentHash: computeLiftedProgramHash(liftedDraft),
    };
    delete (globalThis as { __migrationInject?: boolean }).__migrationInject;
    const report = migrateSubsystems({
      rom,
      lifted: tamperedLifted,
      linked: tamperedLinked,
      frames: 1,
    });
    expect(report.summary.migrated).toBe(7);
    expect((globalThis as { __migrationInject?: boolean }).__migrationInject).toBeUndefined();
    expect(JSON.stringify(report)).not.toContain("injected");
  });

  it("помечает подсистемы без функций как empty и продолжает миграцию", () => {
    const rom = makeRom(({ put }) => {
      // 0x200: loop: jsr 0x300; jsr 0x400; bra.s 0x200
      put(0x200, [0x4eb9, 0x0000, 0x0300, 0x4eb9, 0x0000, 0x0400]);
      put(0x20c, [0x60f2]);
      put(0x300, [0x1039, 0x00a1, 0x0003, 0x0200, 0x000f, 0x4e75]);
      put(0x400, [0x5279, 0x00ff, 0x0010, 0x4e75]);
    });
    const lifted = liftM68kProgram(rom, {
      game: "partial",
      markup: {
        functions: [
          { address: "0x000300", name: "readControllerInput" },
          { address: "0x000400", name: "updatePlayerPosition" },
        ],
      },
      linkOptions: { discoverRamCode: false },
    });
    const report = migrateSubsystems({
      rom,
      lifted,
      linkOptions: { discoverRamCode: false },
      frames: 2,
    });
    const statuses = Object.fromEntries(report.stages.map((stage) => [stage.subsystem, stage.status]));
    expect(statuses.input).toBe("migrated");
    expect(statuses.movement).toBe("migrated");
    for (const emptySubsystem of ["ai", "combat", "hud", "menu", "map"]) {
      expect(statuses[emptySubsystem]).toBe("empty");
    }
    expect(report.summary.empty).toBe(5);
    expect(report.summary.pending).toBe(0);
    expect(report.summary.failed).toBe(0);
    expect(validateSubsystemMigration(report).valid).toBe(true);
  });

  it("поддерживает inputMasks/audio и отвергает несовместимые входы", () => {
    const rom = migrationRom();
    const lifted = liftM68kProgram(rom, {
      game: "synthetic",
      markup: TEST_MARKUP,
      linkOptions: { discoverRamCode: false },
    });
    const withInput = migrateSubsystems({
      rom,
      lifted,
      linkOptions: { discoverRamCode: false },
      frames: 3,
      inputMasks: [0x0010, 0x0001],
      audio: true,
    });
    expect(withInput.stages.every((stage) => stage.status === "migrated")).toBe(true);
    expect(withInput.verification.inputMasksSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(withInput.warnings.some((warning) => warning.includes("missing frames default to 0"))).toBe(true);

    const zeroInput = migrateSubsystems({
      rom,
      lifted,
      linkOptions: { discoverRamCode: false },
      frames: 3,
      inputMasks: [0, 0, 0],
    });
    expect(zeroInput.verification.inputMasksSha256).not.toBe(withInput.verification.inputMasksSha256);

    expect(() =>
      migrateSubsystems({ rom: migrationRom().subarray(0, 0x100), lifted, frames: 1 }),
    ).toThrow(/different ROM/);
    expect(() => migrateSubsystems({ rom, lifted, frames: 0 })).toThrow(/frames must be an integer in 1\.\.600/);
    expect(() => migrateSubsystems({ rom, lifted, frames: 601 })).toThrow(/frames must be an integer in 1\.\.600/);
    expect(() =>
      migrateSubsystems({ rom, lifted, frames: 1, inputMasks: [0x1000] }),
    ).toThrow(/inputMasks\[0\]/);
    expect(() =>
      migrateSubsystems({ rom, lifted, frames: 1, maxSteps: 0 }),
    ).toThrow(/maxSteps must be a positive integer/);
  });

  it("compareMigrationRuns находит первое расхождение (halt/frame/ram/audio/state)", () => {
    const base = emptyDigest();
    expect(compareMigrationRuns(base, { ...base, registers: { ...base.registers } })).toBeNull();

    expect(compareMigrationRuns(base, { ...base, stopReason: "halted" })?.kind).toBe("halt");
    expect(compareMigrationRuns(base, { ...base, frames: 2 })?.kind).toBe("halt");
    expect(
      compareMigrationRuns(base, { ...base, frameDigests: ["0:320x224:1:0:0:0:0:cccc"] }),
    ).toMatchObject({ kind: "frame", frame: 0 });
    expect(compareMigrationRuns(base, { ...base, ramDigests: ["0:dddd"] })).toMatchObject({
      kind: "ram",
      frame: 0,
    });
    expect(compareMigrationRuns(base, { ...base, audioSha256: "1".repeat(64) })?.kind).toBe("audio");
    expect(compareMigrationRuns(base, { ...base, steps: 11 })?.kind).toBe("state");
    expect(compareMigrationRuns(base, { ...base, cycles: 101 })?.kind).toBe("state");
    expect(
      compareMigrationRuns(base, {
        ...base,
        registers: { ...base.registers, d: [1, 0, 0, 0, 0, 0, 0, 0] },
      }),
    ).toMatchObject({ kind: "state", detail: "register d0 mismatch" });
    expect(compareMigrationRuns(base, { ...base, interrupts: 2 })?.kind).toBe("state");
    expect(
      compareMigrationRuns(base, { ...base, interruptsSha256: "9".repeat(64) }),
    ).toMatchObject({ kind: "state", detail: "interrupt delivery sequence mismatch" });
    expect(
      compareMigrationRuns(base, { ...base, exceptionsSha256: "8".repeat(64) }),
    ).toMatchObject({ kind: "state", detail: "exception delivery sequence mismatch" });

    const liftedDigest: MigrationRunDigest = {
      ...base,
      audioSha256: "a".repeat(64),
    };
    const summary: MigrationRunSummary = summarizeMigrationRun(liftedDigest);
    expect(summary.audioSha256).toBe("a".repeat(64));
    expect(summary.framesDigestSha256).toBe(base.framesDigestSha256);
  });

  it("валидация отчёта ловит подделку contentHash, порядка стадий и несогласованный статус", () => {
    const rom = migrationRom();
    const lifted = liftM68kProgram(rom, {
      game: "synthetic",
      markup: TEST_MARKUP,
      linkOptions: { discoverRamCode: false },
    });
    const report = migrateSubsystems({
      rom,
      lifted,
      linkOptions: { discoverRamCode: false },
      frames: 2,
    });
    const tampered = {
      ...report,
      contentHash: "0".repeat(64),
    };
    expect(validateSubsystemMigration(tampered)).toMatchObject({ valid: false });
    expect(() => parseSubsystemMigration(tampered)).toThrow(SubsystemMigrationValidationError);

    const withHash = (draft: Omit<SubsystemMigrationReport, "contentHash">) => ({
      ...draft,
      contentHash: computeSubsystemMigrationHash(draft),
    });
    const badOrder = JSON.parse(JSON.stringify(report)) as SubsystemMigrationReport;
    badOrder.stages[0]!.subsystem = "movement";
    const badOrderResult = validateSubsystemMigration(withHash(badOrder));
    expect(badOrderResult.valid).toBe(false);
    if (!badOrderResult.valid) {
      expect(badOrderResult.errors.some((issue) => issue.includes("stages[0].subsystem"))).toBe(true);
    }

    const badStatus = JSON.parse(JSON.stringify(report)) as SubsystemMigrationReport;
    badStatus.stages[0]!.status = "pending";
    const badStatusResult = validateSubsystemMigration(withHash(badStatus));
    expect(badStatusResult.valid).toBe(false);
    if (!badStatusResult.valid) {
      expect(
        badStatusResult.errors.some(
          (issue) => issue.includes("pending stage must not have verification") || issue.includes("summary.migrated"),
        ),
      ).toBe(true);
    }

    const badFunctions = JSON.parse(JSON.stringify(report)) as SubsystemMigrationReport;
    const fn = badFunctions.stages[0]!.functions[0] as MigrationFunction;
    fn.hexAddress = "0xFFFFFF";
    const badFunctionsResult = validateSubsystemMigration(withHash(badFunctions));
    expect(badFunctionsResult.valid).toBe(false);
  });

  it("CLI migrate-subsystems: строит отчёт по lifted-program, поддерживает опции и path-guard", () => {
    const ws = makeTmpWorkspace();
    try {
      const rom = migrationRom();
      fs.writeFileSync(ws.romPath, rom);
      const markupPath = path.join(ws.root, "lifted-markup.json");
      fs.writeFileSync(markupPath, JSON.stringify(TEST_MARKUP));
      const masksPath = path.join(ws.root, "input-masks.json");
      fs.writeFileSync(masksPath, JSON.stringify([0x0010, 0x0000, 0x0001]));
      const env = { ...process.env, WORKSPACE_PATH: ws.root, OPENAI_API_KEY: "" };
      const runCli = (command: string, args: string[]) =>
        spawnSync(process.execPath, [distEntry, command, ...args], {
          cwd: repoRoot,
          env,
          encoding: "utf-8",
        });

      const liftedRun = runCli("lift-ir", [
        ws.romPath,
        "--id",
        "synth",
        "--markup",
        markupPath,
        "--no-ram-discovery",
      ]);
      expect(liftedRun.status, liftedRun.stderr).toBe(0);
      const liftedPath = path.join(ws.root, "extracted", "synth", "lifted", "lifted-program.json");
      expect(fs.existsSync(liftedPath)).toBe(true);

      const run = runCli("migrate-subsystems", [
        ws.romPath,
        liftedPath,
        "--id",
        "synth",
        "--no-ram-discovery",
        "--frames",
        "3",
        "--input-masks",
        masksPath,
      ]);
      expect(run.status, run.stderr).toBe(0);
      expect(run.stdout).toContain(
        "Subsystem migration saved: workspace/extracted/synth/lifted/subsystem-migration.json",
      );
      expect(run.stdout).toContain("input:migrated");
      expect(run.stdout).toContain("migrated 7/7 stage(s)");
      const reportPath = path.join(ws.root, "extracted", "synth", "lifted", "subsystem-migration.json");
      const report = parseSubsystemMigrationJson(fs.readFileSync(reportPath, "utf-8"));
      expect(report.game).toBe("synth");
      expect(report.summary.migrated).toBe(7);
      expect(report.verification.frames).toBe(3);
      expect(report.verification.inputMasksSha256).toMatch(/^[0-9a-f]{64}$/);

      const custom = runCli("migrate-subsystems", [
        ws.romPath,
        liftedPath,
        "--id",
        "synth",
        "--no-ram-discovery",
        "--frames",
        "2",
        "--output",
        "extracted/synth/lifted/custom-migration.json",
      ]);
      expect(custom.status, custom.stderr).toBe(0);

      const linked = linkM68kProgram(rom, { discoverRamCode: false });
      const linkedPath = path.join(ws.root, "extracted", "synth", "lifted", "linked.json");
      fs.writeFileSync(linkedPath, stringifyM68kLinkedProgram(linked));
      const viaLinked = runCli("migrate-subsystems", [
        ws.romPath,
        liftedPath,
        "--id",
        "synth",
        "--linked",
        linkedPath,
        "--frames",
        "2",
      ]);
      expect(viaLinked.status, viaLinked.stderr).toBe(0);
      expect(viaLinked.stdout).toContain("migrated 7/7 stage(s)");

      const escape = runCli("migrate-subsystems", [
        ws.romPath,
        liftedPath,
        "--no-ram-discovery",
        "--frames",
        "2",
        "--output",
        "../escape.json",
      ]);
      expect(escape.status).toBe(1);
      expect(escape.stderr).toMatch(/inside workspace\/extracted/);

      const badFrames = runCli("migrate-subsystems", [ws.romPath, "--frames", "0"]);
      expect(badFrames.status).toBe(1);
      expect(badFrames.stderr).toMatch(/--frames must be an integer in 1\.\.600/);

      const unknown = runCli("migrate-subsystems", [ws.romPath, "--wat"]);
      expect(unknown.status).toBe(1);
      expect(unknown.stderr).toMatch(/unknown option --wat/);

      const missingLifted = runCli("migrate-subsystems", [
        ws.romPath,
        "extracted/synth/lifted/missing.json",
        "--no-ram-discovery",
      ]);
      expect(missingLifted.status).toBe(1);
      expect(missingLifted.stderr).toMatch(/not found|does not exist|ENOENT|inside workspace/i);

      const noRom = runCli("migrate-subsystems", []);
      expect(noRom.status).toBe(1);
      expect(noRom.stderr).toMatch(/ROM path is required/);

      const linkedConflict = runCli("migrate-subsystems", [
        ws.romPath,
        liftedPath,
        "--linked",
        "x.json",
        "--no-ram-discovery",
      ]);
      expect(linkedConflict.status).toBe(1);
      expect(linkedConflict.stderr).toMatch(/--no-ram-discovery is only used when linking/);
    } finally {
      ws.cleanup();
    }
  });
});
