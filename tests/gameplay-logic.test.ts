import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { spawnSync } from "child_process";
import {
  buildGameplayAsset,
  extractDataTable,
  parseGameplayAssetJson,
  validateGameplayConfig,
  validateLogicDataConfig,
  validateGameplayAsset,
} from "@ai-gen-reverser/contracts/gameplay.js";
import { DataTableTool } from "@ai-gen-reverser/extractor/tools/data-table-tool.js";
import { GameplayAnalyzerAgent } from "@ai-gen-reverser/extractor/agents/gameplay-analyzer-agent.js";
import { sharedContext } from "@ai-gen-reverser/extractor/core/shared-context.js";
import {
  RemakeLogicRuntime,
  RemakeMemory,
  hexToBytes,
} from "@ai-gen-reverser/extractor/core/remake-logic.js";
import {
  parseLogicProgram,
  parseLogicProgramJson,
  parseRemakePack,
  validateLogicProgram,
  validateRemakePack,
} from "@ai-gen-reverser/contracts/remake-pack.js";
import { exportRemakePack } from "@ai-gen-reverser/builder/remake-export.js";
import { runM68kEmulator } from "@ai-gen-reverser/extractor/core/m68k-emulator.js";
import { buildM68kCodeImage, parseM68kDisassembly } from "@ai-gen-reverser/extractor/core/m68k.js";
import { makeTmpWorkspace, REPO_WORKSPACE } from "./helpers/fixture-rom.js";

/** Собирает 24-битный ROM с кодом по фиксированным адресам (hex-строки). */
function buildSyntheticRom(regions: Array<{ address: number; hex: string }>, size = 0x1000): Buffer {
  const rom = Buffer.alloc(size);
  rom.writeUInt32BE(0x00fffffc, 0);
  rom.writeUInt32BE(0x200, 4);
  for (const region of regions) {
    const bytes = Buffer.from(region.hex, "hex");
    bytes.copy(rom, region.address);
  }
  return rom;
}

const UPDATE_PLAYER_HEX = [
  "103900a10003", // move.b 0xa10003.l,d0 (input)
  "02000001", // andi.b #1,d0
  "123900ff0010", // move.b 0xff0010.l,d1
  "d200", // add.b d0,d1
  "13c100ff0010", // move.b d1,0xff0010.l
  "4eb900000300", // jsr 0x300
  "4e75", // rts
].join("");

const HELPER_HEX = [
  "343900ff0020", // move.w 0xff0020.l,d2
  "5242", // addq.w #1,d2
  "33c200ff0020", // move.w d2,0xff0020.l
  "4e75", // rts
].join("");

const DISPATCH_HEX = [
  "41f900000500", // lea 0x500.l,a0
  "303900ff0030", // move.w 0xff0030.l,d0
  "e548", // lsl.w #2,d0
  "22700000", // move.l (a0,d0.w),a1 (d0 already = index*4)
  "4ed1", // jmp (a1)
].join("");

const TARGET1_HEX = "33fc111100ff00404e75"; // move.w #0x1111,0xff0040.l; rts
const TARGET2_HEX = "33fc222200ff00404e75"; // move.w #0x2222,0xff0040.l; rts

function syntheticProgram(game = "test-game") {
  return parseLogicProgram({
    schemaVersion: 1,
    game,
    functions: [
      {
        key: "updatePlayer",
        name: "updatePlayer",
        address: "0x000200",
        endAddress: "0x000220",
        instructionCount: 7,
        codeHex: UPDATE_PLAYER_HEX,
      },
      {
        key: "helper",
        name: "helper",
        address: "0x000300",
        endAddress: "0x000310",
        instructionCount: 4,
        codeHex: HELPER_HEX,
      },
      {
        key: "dispatch",
        name: "dispatch",
        address: "0x000400",
        endAddress: "0x000414",
        instructionCount: 5,
        codeHex: DISPATCH_HEX,
      },
      {
        key: "target1",
        name: "target1",
        address: "0x000600",
        endAddress: "0x00060a",
        instructionCount: 2,
        codeHex: TARGET1_HEX,
      },
      {
        key: "target2",
        name: "target2",
        address: "0x000620",
        endAddress: "0x00062a",
        instructionCount: 2,
        codeHex: TARGET2_HEX,
      },
    ],
    warnings: [],
  });
}

describe("gameplay: схемы, таблицы данных и GameplayAnalyzerAgent (Этап 7.5)", () => {
  let ws: ReturnType<typeof makeTmpWorkspace>;
  let prev: string | undefined;

  beforeEach(() => {
    ws = makeTmpWorkspace();
    prev = process.env.WORKSPACE_PATH;
    process.env.WORKSPACE_PATH = ws.root;
    sharedContext.reset();
  });

  afterEach(() => {
    ws.cleanup();
    sharedContext.reset();
    prev === undefined ? delete process.env.WORKSPACE_PATH : (process.env.WORKSPACE_PATH = prev);
  });

  it("валидирует gameplay/logic.data и извлекает таблицы с типами полей", () => {
    expect(() => validateGameplayConfig({ entities: { tank: { stats: { hp: 100 } } } })).not.toThrow();
    expect(() => validateGameplayConfig({ entities: { [""]: {} } })).toThrow(/Invalid GameplayConfig/);
    expect(() =>
      validateLogicDataConfig({
        tables: {
          bad: {
            address: "0x1000",
            entrySize: 2,
            count: 1,
            fields: [{ name: "wide", offset: 1, type: "u16" }],
          },
        },
      }),
    ).toThrow(/exceeds entrySize/);
    expect(() =>
      validateLogicDataConfig({
        entryPoints: { broken: {} },
      }),
    ).toThrow(/requires 'function' or 'address'/);

    const rom = Buffer.alloc(0x1100);
    // Запись 0: hp=0x0102, armor=0xFFFE (-2), name=0x41
    // Запись 1: hp=0x0304, armor=0x0005, name=0x42
    Buffer.from("0102fffe41", "hex").copy(rom, 0x1000);
    Buffer.from("0304000542", "hex").copy(rom, 0x1005);
    const table = extractDataTable(rom, "units", {
      address: "0x1000",
      entrySize: 5,
      count: 2,
      fields: [
        { name: "hp", offset: 0, type: "u16" },
        { name: "armor", offset: 2, type: "i16" },
        { name: "kind", offset: 4, type: "u8" },
      ],
    });
    expect(table.address).toBe("0x001000");
    expect(table.rows).toEqual([
      { hp: 0x0102, armor: -2, kind: 0x41 },
      { hp: 0x0304, armor: 5, kind: 0x42 },
    ]);

    // i8/i32/u32
    const rom2 = Buffer.alloc(0x100);
    Buffer.from("feffffff7f7f000000", "hex").copy(rom2, 0x10);
    const table2 = extractDataTable(rom2, "mixed", {
      address: "0x10",
      entrySize: 9,
      count: 1,
      fields: [
        { name: "s8", offset: 0, type: "i8" },
        { name: "s32", offset: 1, type: "i32" },
        { name: "u8", offset: 5, type: "u8" },
        { name: "u32", offset: 5, type: "u32" },
      ],
    });
    expect(table2.rows[0]).toEqual({ s8: -2, s32: -129, u8: 0x7f, u32: 0x7f000000 });

    // Выход за границы ROM и неизвестный id.
    expect(() =>
      extractDataTable(rom, "oob", {
        address: "0x10f0",
        entrySize: 32,
        count: 2,
        fields: [{ name: "a", offset: 0, type: "u32" }],
      }),
    ).toThrow(/exceeds ROM size/);
    expect(() =>
      extractDataTable(rom, "bad id!", {
        address: "0",
        entrySize: 1,
        count: 1,
        fields: [{ name: "a", offset: 0, type: "u8" }],
      }),
    ).toThrow(/Invalid data table id/);
  });

  it("собирает GameplayAsset из конфига и предупреждает о неизвестных типах/таблицах", () => {
    const rom = Buffer.alloc(0x200);
    Buffer.from("123400", "hex").copy(rom, 0x100);
    const asset = buildGameplayAsset({
      game: "test-game",
      rom,
      gameplay: {
        entities: { tank: { name: "Tank", faction: "player", stats: { hp: 10, speed: 2 } } },
        initialState: {
          entities: [
            { id: "p1", type: "tank", x: 16, y: 24 },
            { type: "ghost", x: 0, y: 0 },
          ],
          variables: { score: 0 },
        },
      },
      logicData: {
        tables: {
          units: {
            address: "0x100",
            entrySize: 3,
            count: 1,
            fields: [
              { name: "hp", offset: 0, type: "u16" },
              { name: "kind", offset: 2, type: "u8" },
            ],
          },
        },
        constants: { maxUnits: 8 },
        entryPoints: { update: { function: "updatePlayer", description: "Update tick" } },
      },
    });
    expect(asset.entities.tank).toMatchObject({ id: "tank", faction: "player", stats: { hp: 10, speed: 2 } });
    expect(asset.initialState.entities).toHaveLength(2);
    expect(asset.initialState.entities[1].stats).toEqual({});
    expect(asset.tables[0].rows).toEqual([{ hp: 0x1234, kind: 0 }]);
    expect(asset.constants.maxUnits).toBe(8);
    expect(asset.entryPoints[0]).toEqual({
      name: "update",
      function: "updatePlayer",
      description: "Update tick",
    });
    expect(asset.warnings.some((warning) => warning.includes("ghost"))).toBe(true);
    expect(validateGameplayAsset(asset)).toEqual(asset);
    expect(parseGameplayAssetJson(JSON.stringify(asset))).toEqual(asset);
    expect(() => validateGameplayAsset({ ...asset, schemaVersion: 2 })).toThrow(/Invalid GameplayAsset/);

    expect(() => buildGameplayAsset({ game: "test-game", gameplay: { initialState: { entities: [] } } })).not.toThrow();
    expect(() =>
      buildGameplayAsset({
        game: "test-game",
        logicData: {
          tables: {
            t: { address: "0", entrySize: 1, count: 1, fields: [{ name: "a", offset: 0, type: "u8" }] },
          },
        },
      }),
    ).toThrow(/ROM bytes are required/);
  });

  it("DataTableTool пишет JSON только в extracted и умеет фильтровать таблицу", async () => {
    const rom = Buffer.from(fs.readFileSync(ws.romPath));
    Buffer.from("0a000b00", "hex").copy(rom, 0x800);
    fs.writeFileSync(ws.romPath, rom);
    const tables = {
      a: { address: "0x800", entrySize: 2, count: 2, fields: [{ name: "value", offset: 0, type: "u16" }] },
      b: { address: "0x802", entrySize: 1, count: 1, fields: [{ name: "byte", offset: 0, type: "u8" }] },
    };
    const tool = new DataTableTool();
    expect(tool.name).toBe("extract_data_table");

    const saved = await tool.execute({
      romPath: ws.romPath,
      game: "test-game",
      tables,
      outputPath: "extracted/test-game/logic/data_tables.json",
    });
    expect(saved.success).toBe(true);
    const data = saved.data as { tables: Array<{ id: string; rows: unknown[] }>; savedPath: string };
    expect(data.tables.map((table) => table.id)).toEqual(["a", "b"]);
    expect(data.tables[0].rows).toEqual([{ value: 0x0a00 }, { value: 0x0b00 }]);
    const parsed = JSON.parse(fs.readFileSync(data.savedPath, "utf-8")) as {
      schemaVersion: number;
      game: string;
      tables: unknown[];
    };
    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.game).toBe("test-game");
    expect(parsed.tables).toHaveLength(2);

    const onlyB = await tool.execute({ romPath: ws.romPath, game: "test-game", tables, id: "b" });
    expect(onlyB.success).toBe(true);
    expect((onlyB.data as { tables: Array<{ id: string }> }).tables.map((table) => table.id)).toEqual(["b"]);

    expect((await tool.execute({ romPath: ws.romPath, game: "test-game", tables, id: "missing" })).success).toBe(false);
    expect((await tool.execute({ romPath: ws.romPath, game: "test-game", tables, outputPath: "../evil.json" })).success).toBe(false);
    expect((await tool.execute({ romPath: ws.romPath, tables: { x: { address: "0", entrySize: 1, count: 1, fields: [] } } })).success).toBe(false);
  });

  it("CLI smoke: extract-data-table и analyze-gameplay (без r2/LLM)", () => {
    const rom = Buffer.from(fs.readFileSync(ws.romPath));
    Buffer.from("0a0001", "hex").copy(rom, 0x400);
    fs.writeFileSync(ws.romPath, rom);
    const configDir = path.join(ws.root, "games-configs");
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(
      path.join(configDir, "test-game.json"),
      JSON.stringify({
        id: "test-game",
        name: "Test Game",
        romFile: "test.gen",
        soundDriver: "GEMS",
        knownCompression: [],
        logic: {
          functions: { tick: { address: "0x200", instructionCount: 3 } },
          data: {
            tables: {
              units: {
                address: "0x400",
                entrySize: 3,
                count: 1,
                fields: [
                  { name: "hp", offset: 0, type: "u16" },
                  { name: "kind", offset: 2, type: "u8" },
                ],
              },
            },
          },
        },
        gameplay: { entities: { tank: { stats: { hp: 10 } } } },
      }),
    );
    const distEntry = path.join(process.cwd(), "dist", "index.js");
    const env = { ...process.env, WORKSPACE_PATH: ws.root, OPENAI_API_KEY: "" };

    const tableRun = spawnSync(process.execPath, [distEntry, "extract-data-table", ws.romPath, "units"], {
      cwd: process.cwd(),
      env,
      encoding: "utf-8",
    });
    expect(tableRun.status, tableRun.stderr).toBe(0);
    expect(tableRun.stdout).toContain("Table 'units': 1 row(s), 2 field(s) at 0x000400");
    expect(
      spawnSync(process.execPath, [distEntry, "extract-data-table", ws.romPath, "missing"], {
        cwd: process.cwd(),
        env,
        encoding: "utf-8",
      }).status,
    ).toBe(1);
    const savedTables = JSON.parse(
      fs.readFileSync(path.join(ws.root, "extracted", "test-game", "logic", "data_tables.json"), "utf-8"),
    ) as { tables: Array<{ id: string; rows: Array<Record<string, number>> }> };
    expect(savedTables.tables[0].rows).toEqual([{ hp: 0x0a00, kind: 1 }]);

    const gameplayRun = spawnSync(process.execPath, [distEntry, "analyze-gameplay", ws.romPath], {
      cwd: process.cwd(),
      env,
      encoding: "utf-8",
    });
    expect(gameplayRun.status, gameplayRun.stderr).toBe(0);
    expect(gameplayRun.stdout).toContain(
      "Gameplay data saved: workspace/extracted/test-game/gameplay/gameplay.json",
    );
    expect(gameplayRun.stdout).toContain("Entities: 1, placements: 0, tables: 1");
    const savedGameplay = parseGameplayAssetJson(
      fs.readFileSync(path.join(ws.root, "extracted", "test-game", "gameplay", "gameplay.json"), "utf-8"),
    );
    expect(savedGameplay.entities.tank.stats.hp).toBe(10);
  });

  it("GameplayAnalyzerAgent пишет gameplay.json по конфигу игры и без секций ошибается", async () => {
    const rom = Buffer.from(fs.readFileSync(ws.romPath));
    Buffer.from("2a0001", "hex").copy(rom, 0x400);
    fs.writeFileSync(ws.romPath, rom);
    const configDir = path.join(ws.root, "games-configs");
    fs.mkdirSync(configDir, { recursive: true });
    const baseConfig = {
      id: "test-game",
      name: "Test Game",
      romFile: "test.gen",
      soundDriver: "GEMS",
      knownCompression: [],
    };
    fs.writeFileSync(path.join(configDir, "test-game.json"), JSON.stringify(baseConfig));
    await expect(new GameplayAnalyzerAgent().analyze(ws.romPath)).rejects.toThrow(/no gameplay\/logic\.data/);

    sharedContext.reset();
    fs.writeFileSync(
      path.join(configDir, "test-game.json"),
      JSON.stringify({
        ...baseConfig,
        logic: {
          functions: { updatePlayer: { address: "0x200", instructionCount: 3 } },
          data: {
            tables: {
              units: {
                address: "0x400",
                entrySize: 3,
                count: 1,
                fields: [
                  { name: "hp", offset: 0, type: "u16" },
                  { name: "kind", offset: 2, type: "u8" },
                ],
              },
            },
            constants: { tick: 1 },
            entryPoints: { update: { function: "updatePlayer" }, bad: { function: "missingFn" } },
          },
        },
        gameplay: {
          entities: { tank: { faction: "player", stats: { hp: 10 } } },
          initialState: { entities: [{ type: "tank", x: 4, y: 8 }], variables: { score: 0 } },
        },
      }),
    );
    const result = await new GameplayAnalyzerAgent().analyze(ws.romPath);
    expect(result.game).toBe("test-game");
    expect(result.filePath).toBe("extracted/test-game/gameplay/gameplay.json");
    expect(fs.existsSync(result.absolutePath)).toBe(true);
    const asset = parseGameplayAssetJson(fs.readFileSync(result.absolutePath, "utf-8"));
    expect(asset.entities.tank.stats.hp).toBe(10);
    expect(asset.tables[0].rows).toEqual([{ hp: 0x2a00, kind: 1 }]);
    expect(asset.constants.tick).toBe(1);
    expect(asset.warnings.some((warning) => warning.includes("missingFn"))).toBe(true);
    expect(sharedContext.getExtractedAssets()).toHaveLength(1);
  });
});

describe("remake-logic: RemakeMemory, исполняемая модель и сверка с эмулятором (Этап 7.5)", () => {
  it("RemakeMemory обслуживает RAM, регионы, контроллеры, VDP/sound бэкенд и кадры", () => {
    const vdpWrites: Array<{ address: number; size: number; value: number }> = [];
    const soundWrites: Array<{ address: number; size: number; value: number }> = [];
    const memory = new RemakeMemory({
      io: {
        readController: (controller) => (controller === 0 ? 0x5a : 0),
        writeVdp: (address, size, value) => vdpWrites.push({ address, size, value }),
        writeSound: (address, size, value) => soundWrites.push({ address, size, value }),
      },
      frameCounterAddress: 0xff0040,
      frameCounterSize: 2,
    });
    memory.loadRegion(0x200, hexToBytes("4e71"), "code");
    memory.loadRegion(0x300, hexToBytes("1234"), "data");
    memory.writeRam32(0xff0010, 0x11223344);
    expect(memory.readRam32(0xff0010)).toBe(0x11223344);
    expect(memory.read8(0xff0010)).toBe(0x11);
    expect(memory.read32(0xff0010)).toBe(0x11223344);
    expect(memory.read8(0x300)).toBe(0x12);
    expect(memory.read16(0x300)).toBe(0x1234);
    expect(memory.read8(0xa10003)).toBe(0x5a);
    expect(memory.read8(0xa10005)).toBe(0);
    memory.write16(0xc00004, 0x8004);
    memory.write16(0xa00000, 0x1234);
    memory.write8(0x300, 0xff); // запись в read-only регион игнорируется
    expect(memory.read8(0x300)).toBe(0x12);
    expect(vdpWrites).toEqual([{ address: 0xc00004, size: 2, value: 0x8004 }]);
    expect(soundWrites).toEqual([{ address: 0xa00000, size: 2, value: 0x1234 }]);
    expect(memory.ioReadList().map((entry) => entry.address)).toEqual([0xa10003, 0xa10005]);
    expect(memory.ioWriteList().map((entry) => entry.address)).toEqual([0xa00000, 0xc00004]);
    expect(memory.ignoredRegionWrites).toBe(1);

    expect(memory.isMapped(0x200)).toBe(true);
    expect(memory.isMapped(0x300)).toBe(false);
    expect(memory.isMapped(0xff0000)).toBe(true);
    memory.tickFrame();
    memory.tickFrame();
    expect(memory.frame).toBe(2);
    expect(memory.readRam16(0xff0040)).toBe(2);
    const snap = memory.snapshotRam();
    snap[0] = 0xff;
    expect(memory.ram[0]).not.toBe(0xff);
  });

  it("валидирует LogicProgram: длины кода, hex, ключи и пересечения", () => {
    const program = syntheticProgram();
    expect(parseLogicProgramJson(JSON.stringify(program)).functions).toHaveLength(5);
    expect(validateLogicProgram({ ...program, schemaVersion: 2 }).success).toBe(false);
    const badLength = JSON.parse(JSON.stringify(program)) as { functions: Array<{ codeHex: string }> };
    badLength.functions[0].codeHex = "00";
    expect(validateLogicProgram(badLength).success).toBe(false);
    const badHex = JSON.parse(JSON.stringify(program)) as { functions: Array<{ codeHex: string }> };
    badHex.functions[0].codeHex = "zz".repeat(16);
    expect(validateLogicProgram(badHex).success).toBe(false);
    const duplicate = JSON.parse(JSON.stringify(program)) as { functions: Array<{ key: string }> };
    duplicate.functions[1].key = duplicate.functions[0].key;
    expect(validateLogicProgram(duplicate).success).toBe(false);
    expect(() => parseLogicProgramJson("{not-json")).toThrow(/Invalid remake pack/);

    const disasm = parseM68kDisassembly(
      [
        "0x00000200      103900a10003  move.b 0xa10003.l, d0",
        "0x00000206      4e75          rts",
      ].join("\n"),
    );
    const image = buildM68kCodeImage(disasm);
    expect(image.startAddress).toBe(0x200);
    expect(image.endAddress).toBe(0x208);
    expect(image.codeHex).toBe("103900a100034e75");
    expect(image.warnings).toEqual([]);
  });

  it("исполняет функцию с вводом, реальным JSR и данными, состояние совпадает с эмулятором", () => {
    const program = syntheticProgram();
    const runtime = new RemakeLogicRuntime(program, { controllerState: [0x01, 0, 0] });
    runtime.memory.writeRam8(0xff0010, 5);
    runtime.memory.writeRam16(0xff0020, 10);
    // Таблица jump-таблицы (2 записи по 4 байта), как данные из ROM.
    const jumpTable = Buffer.alloc(8);
    jumpTable.writeUInt32BE(0x00000600, 0);
    jumpTable.writeUInt32BE(0x00000620, 4);
    runtime.loadDataRegion(0x500, jumpTable);
    const result = runtime.callFunction("updatePlayer", { maxSteps: 200 });
    expect(result.stopReason).toBe("returned");
    expect(result.halted).toBe(true);
    expect(result.function).toMatchObject({ key: "updatePlayer", address: 0x200 });
    expect(runtime.memory.readRam8(0xff0010)).toBe(6);
    expect(runtime.memory.readRam16(0xff0020)).toBe(11);
    expect(result.registers.a[7]).toBe(0x00fffffc);
    expect(result.trace.some((entry) => entry.address === 0x300)).toBe(true);

    // Тот же сценарий в M68k-эмуляторе: RAM-состояние и регистры должны совпасть.
    const rom = buildSyntheticRom([
      { address: 0x200, hex: UPDATE_PLAYER_HEX },
      { address: 0x300, hex: HELPER_HEX },
      { address: 0x500, hex: jumpTable.toString("hex") },
    ]);
    const emulated = runM68kEmulator(rom, {
      entryPoint: 0x200,
      maxSteps: 200,
      inputFrames: [{ controller1: 0x01 }],
      initialMemory: [
        { address: 0x00ff0010, value: 5, size: 1 },
        { address: 0x00ff0020, value: 10, size: 2 },
      ],
    });
    expect(emulated.stopReason).toBe("returned");
    expect(emulated.registers.d[0]).toBe(result.registers.d[0]);
    expect(emulated.registers.d[1]).toBe(result.registers.d[1]);
    expect(emulated.registers.d[2]).toBe(result.registers.d[2]);
    expect(emulated.registers.a[7]).toBe(result.registers.a[7]);
    expect(emulated.memoryWrites.map((write) => [write.address, write.size, write.value])).toEqual(
      result.trace.length > 0
        ? runtime.cpu.memoryWrites.map((write) => [write.address, write.size, write.value])
        : [],
    );

    // Ввод = 0 не двигает счётчик, но helper всё равно вызывается.
    runtime.memory.setController(0, 0);
    runtime.memory.writeRam8(0xff0010, 5);
    const zero = runtime.callFunction("updatePlayer", { maxSteps: 200 });
    expect(zero.stopReason).toBe("returned");
    expect(runtime.memory.readRam8(0xff0010)).toBe(5);
    expect(runtime.memory.readRam16(0xff0020)).toBe(12);
  });

  it("разрешает косвенный JMP и jump-таблицу, загруженную как данные", () => {
    const program = syntheticProgram();
    const runtime = new RemakeLogicRuntime(program);
    const jumpTable = Buffer.alloc(8);
    jumpTable.writeUInt32BE(0x00000600, 0);
    jumpTable.writeUInt32BE(0x00000620, 4);
    runtime.loadDataRegion(0x500, jumpTable);

    runtime.memory.writeRam16(0xff0030, 0);
    const first = runtime.callFunction("dispatch", { maxSteps: 50 });
    expect(first.stopReason).toBe("returned");
    expect(runtime.memory.readRam16(0xff0040)).toBe(0x1111);

    runtime.memory.writeRam16(0xff0030, 1);
    const second = runtime.callFunction("dispatch", { maxSteps: 50 });
    expect(second.stopReason).toBe("returned");
    expect(runtime.memory.readRam16(0xff0040)).toBe(0x2222);

    // Неизвестная функция и выход за окно кода дают понятные ошибки/останов.
    expect(() => runtime.callFunction("nope")).toThrow(/not found in program/);
    runtime.memory.writeRam16(0xff0030, 5);
    const missing = runtime.callFunction("dispatch", { maxSteps: 50 });
    expect(missing.stopReason).toBe("address-error");
    expect(missing.halted).toBe(true);
  });

  it("пошагово-покадровый эмулятор: ввод по кадрам, снимки RAM, entryHits и memoryTrace", () => {
    const loopHex = [
      "103900a10003", // move.b 0xa10003.l,d0
      "13c000ff0010", // move.b d0,0xff0010.l
      "60f2", // bra.s -14 (back to 0x200)
    ].join("");
    const rom = buildSyntheticRom([{ address: 0x200, hex: loopHex }]);
    const result = runM68kEmulator(rom, {
      maxFrames: 2,
      cyclesPerFrame: 100,
      maxSteps: 5000,
      inputFrames: [{ controller1: 0x01 }, { controller1: 0x02 }],
      frameCounter: { address: 0x00ff0020, size: 2 },
      snapshots: [
        { atFrame: 0, label: "start" },
        { atFrame: 1, label: "frame1" },
      ],
      entryPoints: [{ address: 0x200, name: "loop" }],
      memoryTrace: { addresses: [0xa10003, 0xff0010], includeReads: true, includeWrites: true, maxRecords: 100 },
    });
    expect(result.stopReason).toBe("frame-limit");
    expect(result.halted).toBe(false);
    expect(result.frames).toBe(2);
    expect(result.snapshots.map((snapshot) => snapshot.label)).toEqual(["start", "frame1"]);
    const frame1 = Buffer.from(result.snapshots[1].ramBase64, "base64");
    expect(frame1[0x10]).toBe(0x01);
    // Финальное состояние: после перехода на кадр 2 записался ввод 0x02.
    expect(result.memoryWrites.some((write) => write.address === 0xff0010 && write.value === 0x02)).toBe(true);
    expect(result.memoryWrites.some((write) => write.address === 0xff0010 && write.value === 0x01)).toBe(true);
    expect(result.entryHits.length).toBeGreaterThan(1);
    expect(result.entryHits[0]).toMatchObject({ address: 0x200, name: "loop", frame: 0 });
    expect(result.memoryTrace.some((entry) => entry.kind === "read" && entry.address === 0xa10003)).toBe(true);
    expect(result.memoryTrace.some((entry) => entry.kind === "write" && entry.address === 0xff0010 && entry.value === 0x01)).toBe(true);
    expect(result.memoryTrace.length).toBeLessThanOrEqual(100);

    expect(() => runM68kEmulator(rom, { maxFrames: 0 })).toThrow(/maxFrames/);
    expect(() => runM68kEmulator(rom, { cyclesPerFrame: 0 })).toThrow(/cyclesPerFrame/);
  });
});

describe("remake export: program.json и gameplay.json в паке (Этап 7.5)", () => {
  let ws: ReturnType<typeof makeTmpWorkspace>;

  beforeEach(() => {
    ws = makeTmpWorkspace();
  });

  afterEach(() => {
    ws.cleanup();
  });

  function writeJson(filePath: string, value: unknown): void {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(value, null, 2), "utf-8");
  }

  it("копирует валидные program/gameplay и деградирует с warning при битых", async () => {
    const gameRoot = path.join(ws.root, "extracted", "test-game");
    fs.mkdirSync(path.join(gameRoot, "graphics"), { recursive: true });
    fs.mkdirSync(path.join(gameRoot, "logic"), { recursive: true });
    fs.mkdirSync(path.join(gameRoot, "gameplay"), { recursive: true });
    const tinyPng = Buffer.alloc(24);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(tinyPng, 0);
    tinyPng.writeUInt32BE(320, 16);
    tinyPng.writeUInt32BE(224, 20);
    fs.writeFileSync(path.join(gameRoot, "graphics", "title_screen.png"), tinyPng);
    writeJson(path.join(gameRoot, "manifest.json"), {
      schemaVersion: 1,
      game: "test-game",
      ok: true,
      graphics: {
        status: "ok",
        titleScreenPath: "extracted/test-game/graphics/title_screen.png",
        viewport: { widthTiles: 40, heightTiles: 28 },
      },
      logic: { status: "ok", functions: [] },
      warnings: [],
    });
    const program = syntheticProgram("test-game");
    writeJson(path.join(gameRoot, "logic", "program.json"), program);
    const gameplay = buildGameplayAsset({
      game: "test-game",
      gameplay: { entities: { tank: { stats: { hp: 10 } } } },
    });
    writeJson(path.join(gameRoot, "gameplay", "gameplay.json"), gameplay);

    const result = await exportRemakePack({ workspaceRoot: ws.root, game: "test-game" });
    expect(result.pack.logic.program).toBe("assets/logic/program.json");
    expect(result.pack.logic.gameplay).toBe("assets/gameplay/gameplay.json");
    expect(fs.existsSync(path.join(gameRoot, "remake", "assets", "logic", "program.json"))).toBe(true);
    expect(fs.existsSync(path.join(gameRoot, "remake", "assets", "gameplay", "gameplay.json"))).toBe(true);
    // В пак не попадает полный ROM/romPath.
    expect(JSON.stringify(result.pack)).not.toMatch(/romPath|\.gen/);
    expect(validateRemakePack(result.pack).success).toBe(true);
    expect(parseRemakePack(result.pack).logic.program).toBe("assets/logic/program.json");

    // Битые program/gameplay → warnings и пак без них.
    writeJson(path.join(gameRoot, "logic", "program.json"), { schemaVersion: 1, game: "test-game", functions: [] });
    writeJson(path.join(gameRoot, "gameplay", "gameplay.json"), { schemaVersion: 99 });
    const degraded = await exportRemakePack({ workspaceRoot: ws.root, game: "test-game" });
    expect(degraded.pack.logic.program).toBeUndefined();
    expect(degraded.pack.logic.gameplay).toBeUndefined();
    expect(degraded.warnings.some((warning) => warning.includes("logic.program"))).toBe(true);
    expect(degraded.warnings.some((warning) => warning.includes("gameplay.data"))).toBe(true);

    // Пак с ссылкой на необъявленный ассет отклоняется схемой.
    const badPack = {
      schemaVersion: 1,
      game: "test-game",
      logic: { program: "assets/logic/program.json" },
    };
    const validation = validateRemakePack(badPack);
    expect(validation.success).toBe(false);
  });

  it("репозиторный конфиг игры не содержит невалидных секций gameplay/logic.data (если они есть)", () => {
    const configDir = path.join(REPO_WORKSPACE, "games-configs");
    for (const file of fs.readdirSync(configDir).filter((name) => name.endsWith(".json"))) {
      const raw = JSON.parse(fs.readFileSync(path.join(configDir, file), "utf-8")) as {
        gameplay?: unknown;
        logic?: { data?: unknown };
      };
      if (raw.gameplay !== undefined) expect(() => validateGameplayConfig(raw.gameplay)).not.toThrow();
      const logicData = raw.logic?.data;
      if (logicData !== undefined) expect(() => validateLogicDataConfig(logicData)).not.toThrow();
    }
  });
});
