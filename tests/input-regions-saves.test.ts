import { describe, expect, it } from "vitest";
import {
  GENESIS_NTSC_CYCLES_PER_FRAME,
  GENESIS_PAL_CYCLES_PER_FRAME,
  cyclesPerFrameForRegion,
  nominalFpsForRegion,
} from "@ai-gen-reverser/runtime/core/genesis-region.js";
import {
  GENESIS_PAD_BUTTON,
  GenesisControllerPad,
  genesisPadButtonsFromInputMask,
  inputMaskFromGenesisPadButtons,
} from "@ai-gen-reverser/runtime/core/genesis-controller.js";
import {
  GENESIS_SRAM_SIZE,
  GenesisSram,
  detectGenesisSramConfig,
  emptyGenesisSramSummary,
} from "@ai-gen-reverser/runtime/core/genesis-sram.js";
import {
  INPUT_A,
  INPUT_B,
  INPUT_C,
  INPUT_DOWN,
  INPUT_LEFT,
  INPUT_MODE,
  INPUT_RIGHT,
  INPUT_START,
  INPUT_UP,
  INPUT_X,
  INPUT_Y,
  INPUT_Z,
  InputState,
  gamepadMask,
  keyboardCodeToButton,
} from "@ai-gen-reverser/runtime/remake/input.js";
import { GameRuntime, type GameSliceDefinition } from "@ai-gen-reverser/runtime/remake/game-runtime.js";
import { GenesisVdp } from "@ai-gen-reverser/runtime/core/vdp.js";
import {
  parseRemakeSaveState,
  parseRemakeSaveStateJson,
  RemakeSaveStateValidationError,
  stringifyRemakeSaveState,
  validateRemakeSaveState,
} from "@ai-gen-reverser/contracts/remake-save-state.js";
import { GenesisHleSystem } from "@ai-gen-reverser/extractor/core/hle-genesis.js";
import { GenesisMemory, runM68kEmulator } from "@ai-gen-reverser/extractor/core/m68k-emulator.js";
import { RemakeMemory } from "@ai-gen-reverser/extractor/core/remake-logic.js";

function writeU32(rom: Buffer, offset: number, value: number): void {
  rom.writeUInt32BE(value >>> 0, offset);
}

function writeU16(rom: Buffer, offset: number, value: number): void {
  rom.writeUInt16BE(value & 0xffff, offset);
}

function makeRomWithSram(
  extraBytes = 0,
  startAddress = 0x200000,
  endAddress = 0x203fff,
  configByte = 0xe0, // %1x1yz000: yz=00 -> both
): Buffer {
  const rom = Buffer.alloc(0x4000 + extraBytes);
  writeU32(rom, 0, 0x00fffffc);
  writeU32(rom, 4, 0x00000200);
  rom.write("RA", 0x1b0, "ascii");
  rom[0x1b2] = configByte;
  rom[0x1b3] = 0x20; // abc=001 -> SRAM
  writeU32(rom, 0x1b4, startAddress);
  writeU32(rom, 0x1b8, endAddress);
  return rom;
}

function simpleDefinition(overrides: Partial<GameSliceDefinition> = {}): GameSliceDefinition {
  return {
    game: "test-game",
    title: "Test Game",
    viewport: { width: 320, height: 224 },
    entities: {
      hero: {
        id: "hero",
        faction: "player",
        speed: 60,
        width: 16,
        height: 16,
        stats: { hp: 3, damage: 1, fireCooldownMs: 100, projectileSpeed: 120 },
      },
      foe: {
        id: "foe",
        faction: "enemy",
        speed: 30,
        width: 16,
        height: 16,
        stats: { hp: 2 },
      },
    },
    playerType: "hero",
    initialEntities: [
      { id: "p", type: "hero", x: 20, y: 20 },
      { id: "e", type: "foe", x: 100, y: 20 },
    ],
    rules: { victory: "defeatEnemies", defeat: ["playerDead"] },
    ...overrides,
  };
}

function enterMission(runtime: GameRuntime): void {
  runtime.step(1 / 60, 0);
  runtime.step(1 / 60, INPUT_START);
  runtime.step(1 / 60, 0);
  runtime.step(1 / 60, INPUT_START);
}

describe("Этап 12.3: регионы NTSC/PAL", () => {
  it("задаёт детерминированный тайминг 488 тактов/строка для обоих регионов", () => {
    expect(GENESIS_NTSC_CYCLES_PER_FRAME).toBe(128006);
    expect(GENESIS_PAL_CYCLES_PER_FRAME).toBe(152923);
    expect(cyclesPerFrameForRegion("ntsc")).toBe(GENESIS_NTSC_CYCLES_PER_FRAME);
    expect(cyclesPerFrameForRegion("pal")).toBe(GENESIS_PAL_CYCLES_PER_FRAME);
    expect(nominalFpsForRegion("ntsc")).toBeGreaterThan(59.9);
    expect(nominalFpsForRegion("ntsc")).toBeLessThan(60);
    expect(nominalFpsForRegion("pal")).toBeGreaterThan(49.7);
    expect(nominalFpsForRegion("pal")).toBeLessThan(49.8);
  });

  it("VDP/HLE/эмулятор используют региональный cyclesPerFrame по умолчанию", () => {
    const ntsc = new GenesisVdp({ region: "ntsc" });
    const pal = new GenesisVdp({ region: "pal" });
    expect(ntsc.cyclesPerFrame).toBe(128006);
    expect(pal.cyclesPerFrame).toBe(152923);
    expect(ntsc.linesPerFrame).toBe(262);
    expect(pal.linesPerFrame).toBe(313);

    const hlePal = new GenesisHleSystem(Buffer.alloc(0x200), { region: "pal" });
    expect(hlePal.cyclesPerFrame).toBe(152923);
    expect(hlePal.vdp.cyclesPerFrame).toBe(152923);
    const hleExplicit = new GenesisHleSystem(Buffer.alloc(0x200), { region: "pal", cyclesPerFrame: 1000 });
    expect(hleExplicit.cyclesPerFrame).toBe(1000);

    const rom = Buffer.alloc(0x400);
    writeU32(rom, 0, 0x00fffffc);
    writeU32(rom, 4, 0x200);
    writeU16(rom, 0x200, 0x60fe); // bra.s *
    const palRun = runM68kEmulator(rom, {
      vdpRegion: "pal",
      maxFrames: 2,
      maxSteps: 100000,
      cyclesPerFrame: undefined,
    });
    expect(palRun.frames).toBe(2);
    expect(palRun.vdp.region).toBe("pal");
    expect(palRun.vdp.linesPerFrame).toBe(313);
    expect(palRun.vdp.cyclesPerFrame).toBe(152923);
    const directPal = new GenesisMemory(rom, { vdpRegion: "pal" });
    expect(directPal.vdp.cyclesPerFrame).toBe(152923);
    expect(directPal.sound.audio.cyclesPerFrame).toBe(152923);
    expect(hlePal.sound.audio.cyclesPerFrame).toBe(152923);
  });
});

describe("Этап 12.3: ввод клавиатуры/геймпада 3/6 кнопок", () => {
  it("Runtime InputState поддерживает 12-битную маску и клавиши 6-кнопочного пада", () => {
    expect(keyboardCodeToButton("KeyV")).toBe("x");
    expect(keyboardCodeToButton("KeyB")).toBe("y");
    expect(keyboardCodeToButton("KeyN")).toBe("z");
    expect(keyboardCodeToButton("KeyM")).toBe("mode");
    expect(keyboardCodeToButton("KeyQ")).toBeNull();

    const state = new InputState();
    state.set("x", true);
    state.set("y", true);
    state.set("z", true);
    state.set("mode", true);
    expect(state.mask).toBe(INPUT_X | INPUT_Y | INPUT_Z | INPUT_MODE);
    expect(state.pressedButtons()).toEqual(["x", "y", "z", "mode"]);
    state.setMask(0xffff);
    expect(state.mask).toBe(0x0fff);
    state.clear();
    expect(state.mask).toBe(0);
  });

  it("маппинг геймпада W3C расширен кнопками 4..7 для X/Y/Z/Mode без ломки 3-кнопочной раскладки", () => {
    const buttons = Array.from({ length: 16 }, () => ({ pressed: false }));
    buttons[0].pressed = true; // A
    buttons[1].pressed = true; // B
    buttons[2].pressed = true; // C
    buttons[4].pressed = true; // X
    buttons[5].pressed = true; // Y
    buttons[6].pressed = true; // Z
    buttons[7].pressed = true; // Mode
    buttons[9].pressed = true; // Start
    expect(gamepadMask({ buttons, axes: [0, 0] })).toBe(
      INPUT_A | INPUT_B | INPUT_C | INPUT_X | INPUT_Y | INPUT_Z | INPUT_MODE | INPUT_START,
    );
  });

  it("преобразование маски InputState в раскладку Genesis и обратно", () => {
    const mask = INPUT_UP | INPUT_DOWN | INPUT_LEFT | INPUT_RIGHT | INPUT_A | INPUT_B | INPUT_C | INPUT_START | INPUT_X | INPUT_Y | INPUT_Z | INPUT_MODE;
    const buttons = genesisPadButtonsFromInputMask(mask);
    expect(buttons).toBe(0x0fff);
    expect(buttons & GENESIS_PAD_BUTTON.a).toBeTruthy();
    expect(inputMaskFromGenesisPadButtons(buttons)).toBe(mask);
    expect(inputMaskFromGenesisPadButtons(genesisPadButtonsFromInputMask(INPUT_Z))).toBe(INPUT_Z);
  });

  it("3-кнопочный протокол TH: высокий/низкий уровень и активный-low", () => {
    const pad = new GenesisControllerPad({
      type: "3-button",
      buttons: GENESIS_PAD_BUTTON.up | GENESIS_PAD_BUTTON.b | GENESIS_PAD_BUTTON.a,
    });
    // TH=1: ?1CBRLDU (U=bit0, B=bit4 активный-low)
    expect(pad.read()).toBe(0x7f & ~(GENESIS_PAD_BUTTON.up | GENESIS_PAD_BUTTON.b));
    // TH выход низкий (control bit6=1, data bit6=0) -> ?0SA00DU
    pad.writePort(0x00, 0x40);
    expect(pad.read()).toBe(0x3f & ~((GENESIS_PAD_BUTTON.up & 0x03) | ((GENESIS_PAD_BUTTON.a >> 2) & 0x30) | 0x0c));
    // TH выход высокий (data bit6=1)
    pad.writePort(0x40, 0x40);
    expect(pad.read()).toBe(0x7f & ~(GENESIS_PAD_BUTTON.up | GENESIS_PAD_BUTTON.b));
    // TH как input (control bit6=0) подтянут высоко
    pad.writePort(0x00, 0x00);
    expect(pad.th).toBe(true);
  });

  it("6-кнопочный протокол отдаёт X/Y/Z/Mode на 4-й высокой фазе и не делает этого у 3-кнопочного", () => {
    const buttons =
      GENESIS_PAD_BUTTON.right |
      GENESIS_PAD_BUTTON.a |
      GENESIS_PAD_BUTTON.x |
      GENESIS_PAD_BUTTON.y |
      GENESIS_PAD_BUTTON.z |
      GENESIS_PAD_BUTTON.mode;
    const six = new GenesisControllerPad({ type: "6-button", buttons });
    const three = new GenesisControllerPad({ type: "3-button", buttons });
    expect(six.read()).toBe(0x77);
    expect(three.read()).toBe(0x77);
    const reads: number[] = [];
    let data = 0x40;
    let control = 0x40;
    for (const nextData of [0x00, 0x40, 0x00, 0x40, 0x00, 0x40, 0x00, 0x40]) {
      data = nextData;
      six.writePort(data, control);
      reads.push(six.read());
    }
    expect(reads[0]).toBe(0x23); // первая низкая фаза: U/D + S/A, биты 2..3 = 0
    expect(reads[2]).toBe(0x23);
    expect(reads[4]).toBe(0x20); // третья низкая: ?0SA0000
    expect(reads[5]).toBe(0x70); // четвёртая высокая: ?1CBMXYZ (X/Y/Z/Mode активный-low)
    expect(reads[6]).toBe(0x2f); // четвёртая низкая: ?0SA1111
    expect(reads[7]).toBe(0x77); // дальше снова обычный 3-кнопочный режим

    // 3-кнопочный не выставляет extra-биты ни на одной фазе.
    const threeReads: number[] = [];
    for (const nextData of [0x00, 0x40, 0x00, 0x40, 0x00, 0x40, 0x00, 0x40]) {
      three.writePort(nextData, control);
      threeReads.push(three.read());
    }
    expect(three.counter).toBe(0);
    expect(threeReads).toEqual([0x23, 0x77, 0x23, 0x77, 0x23, 0x77, 0x23, 0x77]);

    // Таймаут 25 кадров сбрасывает счётчик 6-кнопочного пада.
    const timed = new GenesisControllerPad({ type: "6-button" });
    timed.writePort(0x40, 0x40); // high -> низкий (без инкремента)
    timed.writePort(0x00, 0x40);
    timed.writePort(0x40, 0x40); // 0->1 => counter=2
    expect(timed.counter).toBe(2);
    for (let i = 0; i < 25; i++) timed.onFrame();
    expect(timed.counter).toBe(2);
    timed.onFrame();
    expect(timed.counter).toBe(0);

    const saved = six.state();
    const restored = new GenesisControllerPad();
    restored.loadState(saved);
    expect(restored.state()).toEqual(saved);
    expect(() => restored.loadState({ ...saved, counter: 3 })).toThrow(/counter/);
    expect(() => new GenesisControllerPad({ type: "nope" as never })).toThrow(/type/);
  });

  it("HLE читает 6-кнопочный пад через TH/регистры порта, а сырой байт сохраняет старое поведение", () => {
    const rom = Buffer.alloc(0x400);
    writeU32(rom, 0, 0x00fffffc);
    writeU32(rom, 4, 0x200);
    const machine = new GenesisHleSystem(rom, {
      cyclesPerFrame: 1000,
      inputFrames: [
        {
          controller1: {
            inputMask: INPUT_RIGHT | INPUT_A | INPUT_X | INPUT_Y | INPUT_Z | INPUT_MODE,
            type: "6-button",
          },
          controller2: 0xaa,
        },
      ],
    });
    expect(machine.read8(0xa10003)).toBe(0x77);
    expect(machine.read8(0xa10005)).toBe(0xaa);
    // TH=0: data bit6=0, control bit6=1
    machine.write8(0xa10003, 0x00);
    machine.write8(0xa10009, 0x40);
    expect(machine.read8(0xa10003)).toBe(0x23);
    // Три импульса TH: high -> extra X/Y/Z/Mode на 4-й высокой фазе.
    machine.write8(0xa10003, 0x40); // counter=2, TH=1
    expect(machine.read8(0xa10003)).toBe(0x77);
    machine.write8(0xa10003, 0x00); // TH=0
    expect(machine.read8(0xa10003)).toBe(0x23);
    machine.write8(0xa10003, 0x40); // counter=4, TH=1
    expect(machine.read8(0xa10003)).toBe(0x77);
    machine.write8(0xa10003, 0x00); // третья низкая фаза ?0SA0000
    expect(machine.read8(0xa10003)).toBe(0x20);
    machine.write8(0xa10003, 0x40); // counter=6, TH=1 -> ?1CBMXYZ
    expect(machine.read8(0xa10003)).toBe(0x70);
    machine.write8(0xa10003, 0x00); // четвёртая низкая ?0SA1111
    expect(machine.read8(0xa10003)).toBe(0x2f);
    // Word-записи управления и данных тоже обновляют пад.
    machine.write8(0xa10003, 0x00);
    machine.write16(0xa10008, 0x0040);
    expect(machine.controllerControlRegisters[0]).toBe(0x40);
    expect(machine.controllerPads[0]?.th).toBe(false);
    // Сырой контроллер 2 не реагирует на TH.
    machine.write8(0xa1000b, 0x40);
    machine.write8(0xa10005, 0x00);
    expect(machine.read8(0xa10005)).toBe(0xaa);
    expect(machine.read8(0xa10009)).toBe(0x40);
    expect(machine.summary().controllerState).toEqual([0x77, 0xaa, 0]);
  });

  it("HLE: пад при переходе с сырого байта получает ранее записанные регистры порта", () => {
    const rom = Buffer.alloc(0x400);
    writeU32(rom, 0, 0x00fffffc);
    writeU32(rom, 4, 0x200);
    const machine = new GenesisHleSystem(rom, {
      cyclesPerFrame: 100,
      inputFrames: [
        { controller1: 0x00 },
        { controller1: { inputMask: INPUT_A, type: "3-button" } },
      ],
    });
    expect(machine.read8(0xa10003)).toBe(0x00);
    machine.write8(0xa10009, 0x40); // TH = output, data bit6 = 0 => низкий уровень
    machine.tick(100);
    expect(machine.controllerPads[0]).not.toBeNull();
    expect(machine.controllerPads[0]!.th).toBe(false);
    expect(machine.read8(0xa10003)).toBe(0x23);
  });

  it("HLE переключает контроллер обратно на сырой байт следующим кадром", () => {
    const rom = Buffer.alloc(0x400);
    writeU32(rom, 0, 0x00fffffc);
    writeU32(rom, 4, 0x200);
    const machine = new GenesisHleSystem(rom, {
      cyclesPerFrame: 100,
      inputFrames: [
        { controller1: { inputMask: INPUT_A, type: "6-button" } },
        { controller1: 0x5a },
      ],
    });
    expect(machine.controllerPads[0]).not.toBeNull();
    expect(machine.read8(0xa10003)).toBe(0x7f);
    machine.tick(100);
    expect(machine.controllerPads[0]).toBeNull();
    expect(machine.read8(0xa10003)).toBe(0x5a);
  });
});

describe("Этап 12.3: SRAM", () => {
  it("детектирует заголовок 'RA', диапазон и тип", () => {
    const rom = makeRomWithSram();
    expect(detectGenesisSramConfig(rom)).toEqual({
      startAddress: 0x200000,
      endAddress: 0x203fff,
      type: "both",
    });
    const odd = makeRomWithSram(0, 0x200001, 0x203fff, 0xf8);
    expect(detectGenesisSramConfig(odd)).toEqual({
      startAddress: 0x200001,
      endAddress: 0x203fff,
      type: "odd",
    });
    expect(detectGenesisSramConfig(Buffer.alloc(0x200))).toBeNull();
    const bad = Buffer.from(rom);
    writeU32(bad, 0x1b4, 0x204000);
    writeU32(bad, 0x1b8, 0x203fff);
    // end < start => нормализуется до 64KB-диапазона от start
    expect(detectGenesisSramConfig(bad)).toEqual({
      startAddress: 0x204000,
      endAddress: 0x213fff,
      type: "both",
    });
    const outside = Buffer.from(rom);
    writeU32(outside, 0x1b4, 0xff0000);
    expect(detectGenesisSramConfig(outside)).toBeNull();
  });

  it("хранит 64KB с индексом address & 0xffff, по умолчанию 0xFF, снимок round-trip", () => {
    const sram = new GenesisSram({ startAddress: 0x200001, endAddress: 0x203fff, type: "odd" });
    expect(sram.data.length).toBe(GENESIS_SRAM_SIZE);
    expect(sram.read8(0x200001)).toBe(0xff);
    sram.write8(0x200001, 0x12);
    sram.write8(0x200003, 0x34);
    expect(sram.read8(0x200001)).toBe(0x12);
    expect(sram.indexOf(0x200003)).toBe(3);
    expect(sram.writes).toBe(2);
    const snapshot = sram.toSnapshot();
    expect(snapshot.startAddress).toBe(0x200001);
    expect(snapshot.sha256).toHaveLength(64);
    const restored = new GenesisSram({
      startAddress: 0x200001,
      endAddress: 0x203fff,
      type: "odd",
    });
    restored.loadSnapshot(snapshot);
    expect(restored.read8(0x200001)).toBe(0x12);
    expect(restored.read8(0x200003)).toBe(0x34);
    expect(() => restored.loadSnapshot({ ...snapshot, sha256: "0".repeat(64) })).toThrow(/sha256/);
    expect(() =>
      restored.loadSnapshot({ ...snapshot, startAddress: 0x200000, endAddress: 0x203ffe }),
    ).toThrow(/range/);
    expect(() => restored.loadSnapshot({ ...snapshot, type: "even" })).toThrow(/type/);
    expect(restored.writes).toBe(0);
    expect(() => new GenesisSram({ startAddress: 0x100000, endAddress: 0x200000, type: "odd" })).toThrow(/range/);
    expect(emptyGenesisSramSummary().present).toBe(false);
    sram.resetForPowerOn();
    expect(sram.read8(0x200001)).toBe(0xff);
  });

  it("HLE: SRAM приоритетнее ROM-зеркала, пишется байтами/словами/long, переживает reset", () => {
    const rom = makeRomWithSram();
    const machine = new GenesisHleSystem(rom, { romMirror: true, cyclesPerFrame: 1000 });
    expect(machine.sram).not.toBeNull();
    expect(machine.isMapped(0x200001)).toBe(true);
    machine.write8(0x200001, 0x11);
    machine.write16(0x200002, 0x2233);
    machine.write32(0x200004, 0x44556677);
    expect(machine.read8(0x200001)).toBe(0x11);
    expect(machine.read16(0x200002)).toBe(0x2233);
    expect(machine.read32(0x200004)).toBe(0x44556677);
    expect(machine.romWrites).toBe(0);
    expect(machine.summary().sram).toMatchObject({
      present: true,
      startAddress: 0x200000,
      endAddress: 0x203fff,
      type: "both",
      writes: 7,
    });
    machine.ram[0x10] = 0x55;
    machine.write16(0xc00004, 0x8104);
    machine.write8(0xa10003, 0x42);
    machine.reset();
    expect(machine.ram[0x10]).toBe(0);
    expect(machine.vdp.regs[1]).toBe(0);
    expect(machine.cycles).toBe(0);
    expect(machine.frame).toBe(0);
    expect(machine.controllerState).toEqual([0, 0, 0]);
    expect(machine.timers.stats()).toEqual({ scheduled: 0, fired: 0, cancelled: 0, active: 0 });
    expect(machine.read8(0x200001)).toBe(0x11);
    expect(machine.read32(0x200004)).toBe(0x44556677);
  });

  it("HLE: reset заново применяет inputFrames[0] и пересоздаёт структурированный пад", () => {
    const rom = Buffer.alloc(0x400);
    writeU32(rom, 0, 0x00fffffc);
    writeU32(rom, 4, 0x200);
    const machine = new GenesisHleSystem(rom, {
      cyclesPerFrame: 100,
      inputFrames: [
        { controller1: { inputMask: INPUT_A, type: "6-button" } },
        { controller1: 0x5a },
      ],
    });
    machine.tick(100);
    expect(machine.frame).toBe(1);
    expect(machine.controllerPads[0]).toBeNull();
    expect(machine.read8(0xa10003)).toBe(0x5a);
    machine.reset();
    expect(machine.frame).toBe(0);
    expect(machine.controllerPads[0]).not.toBeNull();
    expect(machine.controllerPads[0]!.type).toBe("6-button");
    expect(machine.read8(0xa10003)).toBe(0x7f);
  });

  it("эмулятор: GenesisMemory и runM68kEmulator читают/пишут SRAM, в том числе из 68k-кода", () => {
    const rom = makeRomWithSram(0x300000); // перекрывает 0x200000..0x3FFFFF, проверяем приоритет
    rom.fill(0xa5, 0x200000, 0x200010);
    const memory = new GenesisMemory(rom);
    expect(memory.sram).not.toBeNull();
    expect(memory.read8(0x200001)).toBe(0xff);
    memory.write8(0x200001, 0x7e);
    expect(memory.read8(0x200001)).toBe(0x7e);
    expect(memory.romWrites).toBe(0);
    memory.write16(0x200002, 0x1234);
    memory.write32(0x200004, 0xdeadbeef);
    expect(memory.read16(0x200002)).toBe(0x1234);
    expect(memory.read32(0x200004)).toBe(0xdeadbeef);
    memory.ram[5] = 1;
    memory.reset();
    expect(memory.ram[5]).toBe(0);
    expect(memory.read8(0x200001)).toBe(0x7e);

    const programRom = makeRomWithSram();
    // move.l #$12345678,($00200000).l; move.l ($00200000).l,d0; rts
    writeU16(programRom, 0x200, 0x23fc);
    writeU32(programRom, 0x202, 0x12345678);
    writeU32(programRom, 0x206, 0x00200000);
    writeU16(programRom, 0x20a, 0x2039);
    writeU32(programRom, 0x20c, 0x00200000);
    writeU16(programRom, 0x210, 0x4e75);
    const result = runM68kEmulator(programRom, {
      includeSramMemory: true,
      maxSteps: 100,
    });
    expect(result.stopReason).toBe("returned");
    expect(result.registers.d[0]).toBe(0x12345678);
    expect(result.sramMemory).toBeDefined();
    expect(result.sramMemory).toMatchObject({
      startAddress: 0x200000,
      endAddress: 0x203fff,
      type: "both",
    });
    const bytes = Buffer.from(result.sramMemory!.dataBase64, "base64");
    expect(bytes.subarray(0, 4).toString("hex")).toBe("12345678");

    const noSram = runM68kEmulator(Buffer.from([0x60, 0xfe]), { includeSramMemory: true, maxSteps: 2 });
    expect(noSram.sramMemory).toBeUndefined();
  });

  it("эмулятор: 68k-код пульсирует TH по регистру управления, structured input виден в hardwareTrace", () => {
    const rom = Buffer.alloc(0x400);
    writeU32(rom, 0, 0x00fffffc);
    writeU32(rom, 4, 0x200);
    // move.b #$40,($00A10009).l; bra.s *
    Buffer.from("13fc004000a1000960fe", "hex").copy(rom, 0x200);
    const result = runM68kEmulator(rom, {
      maxFrames: 2,
      cyclesPerFrame: 100,
      maxSteps: 1000,
      inputFrames: [
        { controller1: { inputMask: INPUT_A, type: "6-button" } },
        { controller1: { inputMask: INPUT_A, type: "6-button" } },
      ],
      hardwareTrace: { includeRamData: false, includeVdpDeltaData: false, ramSnapshots: [] },
    });
    expect(result.stopReason).toBe("frame-limit");
    expect(result.hardwareTrace).toBeDefined();
    const changes = result.hardwareTrace!.input.changes;
    expect(changes[0]).toEqual({ frame: 0, values: [0x7f, 0, 0] });
    // К кадру 1 регистр 0xA10009=0x40 уже записан -> TH=0, active-low байт ?0SA00DU.
    expect(changes.some((change) => change.frame === 1 && change.values[0] === 0x23)).toBe(true);
  });

  it("RemakeMemory.applyInputFrame: объект { inputMask } даёт логический байт маски, а не active-low", () => {
    const memory = new RemakeMemory();
    memory.applyInputFrame({
      controller1: { inputMask: INPUT_RIGHT | INPUT_A | INPUT_C, type: "6-button" },
      controller2: 0x123,
      controller3: 0x45,
    });
    expect(memory.controllerState).toEqual([0x58, 0x23, 0x45]);
    memory.applyInputFrame({ controller1: { inputMask: INPUT_X | INPUT_START } });
    expect(memory.controllerState[0]).toBe(0x80); // 12-битная маска режется до 8 бит
    expect(() => memory.applyInputFrame({ controller1: null as never })).toThrow(/raw byte|inputMask/);
    expect(() => memory.applyInputFrame({ controller1: { inputMask: Number.NaN } })).toThrow(/inputMask/);
  });

  it("эмулятор: структурированный геймпад через файлы портов 0xA10003/09", () => {
    const rom = Buffer.alloc(0x400);
    writeU32(rom, 0, 0x00fffffc);
    writeU32(rom, 4, 0x200);
    const memory = new GenesisMemory(rom);
    const pad = new GenesisControllerPad({
      type: "6-button",
      buttons: genesisPadButtonsFromInputMask(INPUT_RIGHT | INPUT_A | INPUT_X | INPUT_Z),
    });
    memory.controllerPads[0] = pad;
    expect(memory.read8(0xa10003)).toBe(0x77);
    memory.write8(0xa10009, 0x40);
    memory.write8(0xa10003, 0x00);
    expect(memory.read8(0xa10003)).toBe(0x23);
    memory.write8(0xa10003, 0x40);
    memory.write8(0xa10003, 0x00);
    memory.write8(0xa10003, 0x40);
    memory.write8(0xa10003, 0x00);
    memory.write8(0xa10003, 0x40);
    expect(memory.read8(0xa10003)).toBe(0x7a); // ?1CBMXYZ: X(bit0)+Z(bit2) активный-low
  });
});

describe("Этап 12.3: save states и reset GameRuntime", () => {
  it("save/load сохраняет полное состояние и детерминированно продолжает прогон", () => {
    const definition = simpleDefinition();
    const runtime = new GameRuntime(definition);
    const twin = new GameRuntime(definition);
    enterMission(runtime);
    enterMission(twin);
    for (let i = 0; i < 15; i++) {
      runtime.step(1 / 60, INPUT_RIGHT | INPUT_A);
      twin.step(1 / 60, INPUT_RIGHT | INPUT_A);
    }
    const state = runtime.saveState();
    expect(state.schemaVersion).toBe(1);
    expect(state.format).toBe("remake-save-state");
    expect(state.game).toBe("test-game");
    expect(state.phase).toBe("level");
    expect(state.entities.length).toBeGreaterThan(0);
    expect(validateRemakeSaveState(state)).toEqual(state);
    const json = stringifyRemakeSaveState(state);
    expect(parseRemakeSaveStateJson(json)).toEqual(state);
    expect(parseRemakeSaveState(JSON.parse(json))).toEqual(state);

    const restored = new GameRuntime(definition);
    restored.loadState(state);
    expect(restored.snapshot()).toEqual(runtime.snapshot());
    expect(restored.saveState()).toEqual(state);
    for (let i = 0; i < 20; i++) {
      runtime.step(1 / 60, INPUT_RIGHT | INPUT_B);
      restored.step(1 / 60, INPUT_RIGHT | INPUT_B);
      twin.step(1 / 60, INPUT_RIGHT | INPUT_B);
    }
    expect(restored.snapshot()).toEqual(runtime.snapshot());
    expect(restored.saveState()).toEqual(runtime.saveState());
  });

  it("reset возвращает к boot/title, обнуляет прогресс и отдаёт события", () => {
    const runtime = new GameRuntime(simpleDefinition());
    enterMission(runtime);
    for (let i = 0; i < 10; i++) runtime.step(1 / 60, INPUT_RIGHT);
    expect(runtime.phase).toBe("level");
    const events = runtime.reset();
    expect(runtime.phase).toBe("title");
    expect(runtime.frame).toBe(0);
    expect(runtime.missionTimeMs).toBe(0);
    expect(runtime.timeMs).toBe(0);
    expect(runtime.entities).toEqual([]);
    expect(runtime.projectiles).toEqual([]);
    expect(runtime.variables).toEqual({});
    expect(runtime.playerId).toBeNull();
    expect(runtime.camera).toEqual({ x: 0, y: 0 });
    expect(events).toContainEqual({ type: "phase", phase: "title", previous: "boot" });
  });

  it("валидирует save state: формат, игра и опасные ключи", () => {
    const runtime = new GameRuntime(simpleDefinition());
    enterMission(runtime);
    const state = runtime.saveState();
    expect(() => parseRemakeSaveState({ ...state, schemaVersion: 2 })).toThrow(RemakeSaveStateValidationError);
    expect(() => parseRemakeSaveState({ ...state, phase: "unknown" })).toThrow(RemakeSaveStateValidationError);
    expect(() => parseRemakeSaveState({ ...state, extra: true })).toThrow(RemakeSaveStateValidationError);
    expect(() => parseRemakeSaveStateJson("{broken")).toThrow(/JSON parse error/);
    const other = new GameRuntime(simpleDefinition({ game: "other-game" }));
    expect(() => other.loadState(state)).toThrow(/does not match/);
    const unsafe = { ...state, variables: JSON.parse('{"__proto__":1}') as Record<string, number> };
    expect(() => runtime.loadState(unsafe)).toThrow(RemakeSaveStateValidationError);
    const badStats = {
      ...state,
      entities: [{ ...state.entities[0]!, stats: JSON.parse('{"constructor":1}') as Record<string, number> }],
    };
    expect(() => runtime.loadState(badStats)).toThrow(RemakeSaveStateValidationError);
    const dupEntity = { ...state, entities: [state.entities[0]!, { ...state.entities[0]! }] };
    expect(() => validateRemakeSaveState(dupEntity)).toThrow(/duplicate entity id/);
    expect(() => validateRemakeSaveState({ ...state, playerId: "missing" })).toThrow(/playerId/);
    const badProjectile = {
      ...state,
      projectiles: [
        {
          id: "p1",
          ownerId: "missing",
          faction: "player" as const,
          x: 0,
          y: 0,
          vx: 0,
          vy: 0,
          radius: 1,
          damage: 1,
          ttlMs: 1,
          alive: true,
        },
      ],
    };
    expect(() => validateRemakeSaveState(badProjectile)).toThrow(/ownerId/);
    expect(() => validateRemakeSaveState({ ...state, prevInputMask: 0x100 })).toThrow(RemakeSaveStateValidationError);
  });

  it("save/load работает в фазе pause и сохраняет prevInputMask/таймеры кулдаунов", () => {
    const definition = simpleDefinition({
      entities: {
        hero: {
          id: "hero",
          faction: "player",
          speed: 60,
          width: 16,
          height: 16,
          stats: { hp: 3, damage: 1, fireCooldownMs: 100, projectileSpeed: 120 },
        },
      },
      initialEntities: [{ id: "p", type: "hero", x: 20, y: 20 }],
      rules: { victory: "surviveMs", defeat: ["playerDead"], missionMs: 5000 },
    });
    const runtime = new GameRuntime(definition);
    enterMission(runtime);
    runtime.step(1 / 60, INPUT_A);
    runtime.step(1 / 60, INPUT_START);
    expect(runtime.phase).toBe("pause");
    const state = runtime.saveState();
    const restored = new GameRuntime(definition);
    restored.loadState(state);
    expect(restored.phase).toBe("pause");
    expect(restored.snapshot()).toEqual(runtime.snapshot());
    restored.step(1 / 60, 0);
    runtime.step(1 / 60, 0);
    restored.step(1 / 60, INPUT_START);
    runtime.step(1 / 60, INPUT_START);
    expect(restored.phase).toBe("level");
    expect(restored.snapshot()).toEqual(runtime.snapshot());
  });
});
