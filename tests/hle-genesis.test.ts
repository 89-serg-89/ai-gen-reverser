import { describe, expect, it } from "vitest";
import ts from "typescript";
import {
  GenesisHleSystem,
  HleInterruptController,
  HleTimerController,
  type HleTimerFire,
} from "@ai-gen-reverser/extractor/core/hle-genesis.js";
import {
  createM68kHleCoreFromModule,
  createM68kHleCoreFromWasm,
  runM68kHle,
  type M68kHleCore,
  type M68kHleCoreState,
} from "@ai-gen-reverser/extractor/core/m68k-hle-runtime.js";
import { compileLinkedCore } from "@ai-gen-reverser/extractor/core/m68k-linked-core.js";
import { loadM68kWasmModule } from "@ai-gen-reverser/extractor/core/m68k-wasm-backend.js";

function writeLong(rom: Buffer, offset: number, value: number): void {
  rom.writeUInt32BE(value >>> 0, offset);
}

function writeWords(rom: Buffer, offset: number, words: number[]): void {
  for (let i = 0; i < words.length; i++) rom.writeUInt16BE(words[i] & 0xffff, offset + i * 2);
}

function baseRom(size = 0x1000): Buffer {
  const rom = Buffer.alloc(size);
  writeLong(rom, 0, 0x00fffffc);
  writeLong(rom, 4, 0x00000200);
  return rom;
}

interface LoadedTsCore {
  createM68kCoreState?(overrides?: Record<string, unknown>): M68kHleCoreState;
  runM68kCore(memory: never, state: M68kHleCoreState, options?: { maxSteps?: number; maxCycles?: number }): M68kHleCoreState;
}

function loadGeneratedTs(source: string): LoadedTsCore {
  const out = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, strict: true },
  });
  const exportsObject: Record<string, unknown> = {};
  const moduleObject = { exports: exportsObject };
  new Function("exports", "module", out.outputText)(exportsObject, moduleObject);
  return moduleObject.exports as unknown as LoadedTsCore;
}

function compileCoreForRom(rom: Buffer): { tsCore: M68kHleCore; wasmCore: M68kHleCore; wasmBytes: Uint8Array } {
  const compiled = compileLinkedCore(rom, { discoverRamCode: false });
  const loadedTs = loadGeneratedTs(compiled.typescript);
  const tsCore = createM68kHleCoreFromModule(loadedTs);
  const wasm = loadM68kWasmModule(compiled.wasm);
  const wasmCore = createM68kHleCoreFromWasm(wasm);
  return { tsCore, wasmCore, wasmBytes: compiled.wasm };
}

function buildVblankRom(): Buffer {
  const rom = baseRom(0x1000);
  // Вектор 30 (0x78) -> обработчик VBlank 0x400.
  writeLong(rom, 0x78, 0x00000400);
  const words = [
    0x46fc, 0x2000, // move.w #$2000,sr (маска 0)
    0x33fc, 0x8004, 0x00c0, 0x0004, // reg0 full 9-bit palette
    0x33fc, 0x8104, 0x00c0, 0x0004, // reg1 mode5
    0x33fc, 0x8c81, 0x00c0, 0x0004, // reg12 H40
    0x33fc, 0x8700, 0x00c0, 0x0004, // backdrop 0
    0x33fc, 0x8407, 0x00c0, 0x0004, // plane B
    0x33fc, 0x8f02, 0x00c0, 0x0004, // autoinc 2
    0x23fc, 0xc000, 0x0000, 0x00c0, 0x0004, // move.l #$C0000000,($C00004).l
    0x33fc, 0x000e, 0x00c0, 0x0000, // CRAM[0] = red 7
    0x33fc, 0x8164, 0x00c0, 0x0004, // display + VInt + mode5
    0x60fe, // bra.s *
  ];
  writeWords(rom, 0x200, words);
  writeWords(rom, 0x400, [
    0x5279, 0x00ff, 0x0000, // addq.w #1,($00FF0000).l
    0x3039, 0x00c0, 0x0004, // move.w ($00C00004).l,d0
    0x5281, // addq.l #1,d1
    0x4e73, // rte
  ]);
  return rom;
}

function buildStopVblankRom(): Buffer {
  const rom = baseRom(0x1000);
  writeLong(rom, 0x78, 0x00000400);
  writeWords(rom, 0x200, [
    0x46fc, 0x2000, // move.w #$2000,sr
    0x33fc, 0x8104, 0x00c0, 0x0004,
    0x33fc, 0x8c81, 0x00c0, 0x0004,
    0x33fc, 0x8164, 0x00c0, 0x0004,
    0x4e72, 0x2300, // stop #$2300 (маска 3: VBlank 6 принимается)
    0x60fa, // bra.s к stop
  ]);
  writeWords(rom, 0x400, [
    0x5279, 0x00ff, 0x0000, // addq.w #1,($00FF0000).l
    0x3039, 0x00c0, 0x0004, // move.w ($00C00004).l,d0
    0x5281, // addq.l #1,d1
    0x4e73, // rte
  ]);
  return rom;
}

describe("HLE Genesis (11.3): memory map and devices", () => {
  it("models ROM/work RAM mirrors, VDP/sound ports and controllers", () => {
    const rom = Buffer.alloc(0x100);
    for (let i = 0; i < rom.length; i++) rom[i] = i & 0xff;
    const machine = new GenesisHleSystem(rom, { cyclesPerFrame: 1000 });

    // ROM читается напрямую и зеркалируется в пределах 4MB-окна.
    expect(machine.read8(0x10)).toBe(0x10);
    expect(machine.read8(0x100 + 0x10)).toBe(0x10);
    expect(machine.read16(0x10)).toBe(0x1011);
    expect(machine.read32(0x20)).toBe(0x20212223);
    machine.write16(0x10, 0xdead);
    expect(machine.romWrites).toBe(1);
    expect(machine.read16(0x10)).toBe(0x1011);
    expect(machine.summary().warnings.some((warning) => warning.includes("write(s) to ROM"))).toBe(true);

    // Work RAM: 64KB и зеркала 0xE00000..0xFFFFFF.
    machine.write16(0xff0100, 0xabcd);
    expect(machine.read16(0xe00100)).toBe(0xabcd);
    machine.write32(0xe00200, 0x11223344);
    expect(machine.read32(0xff0200)).toBe(0x11223344);
    expect(machine.isMapped(0xff0100)).toBe(true);
    expect(machine.isMapped(0x400000)).toBe(false);
    expect(machine.read8(0x400000)).toBe(0);

    // VDP: запись VRAM через control/data порты и чтение обратно.
    machine.write16(0xc00004, 0x8104); // mode5 (нужен для двухсловных команд)
    machine.write16(0xc00004, 0x8f02); // autoinc = 2
    machine.write16(0xc00004, 0x4000); // VRAM write, addr high
    machine.write16(0xc00004, 0x0000); // addr low
    machine.write16(0xc00000, 0x1234);
    expect(machine.vdp.readVramWord(0)).toBe(0x1234);
    // Запись в зеркало data-порта 0xC00002 и чтение status/HV.
    machine.write16(0xc00002, 0x5678);
    expect(machine.vdp.readVramWord(2)).toBe(0x5678);
    // Word на 0xC00010 делит байты между VDP (high) и PSG (low): в VRAM идёт 0x5656.
    machine.write16(0xc00010, 0x5678);
    expect(machine.vdp.readVramWord(4)).toBe(0x5656);
    expect(typeof machine.read16(0xc00004)).toBe("number");
    expect(typeof machine.read16(0xc00008)).toBe("number");

    // Контроллеры отдают инъектированный байт.
    machine.controllerState[0] = 0xa5;
    machine.controllerState[1] = 0x5a;
    expect(machine.read8(0xa10003)).toBe(0xa5);
    expect(machine.read8(0xa10005)).toBe(0x5a);
    expect(machine.read16(0xa10003)).toBe(0xa500);

    // Z80 handshake: запрос шины + снятие reset -> окно Z80 RAM доступно.
    machine.write8(0xa11100, 0x01); // bus request
    machine.write8(0xa11200, 0x01); // снять reset (bit0=1)
    expect(machine.sound.busGranted).toBe(true);
    machine.write8(0xa00010, 0x5a);
    expect(machine.read8(0xa00010)).toBe(0x5a);
    expect(machine.ioReads.size).toBeGreaterThan(0);
    expect(machine.ioWrites.size).toBeGreaterThan(0);
    // PSG на 0xC00011 доступен и через word на стыке data/VDP-зеркала.
    machine.write8(0xc00011, 0x90);
    expect(machine.read8(0xc00011)).toBe(0xff);
  });

  it("supports raw/disabling mirror options", () => {
    const rom = Buffer.alloc(0x100, 0x11);
    const machine = new GenesisHleSystem(rom, { romMirror: false, workRamMirror: false });
    expect(machine.read8(0x100)).toBe(0);
    expect(machine.isMapped(0x100)).toBe(false);
    expect(machine.read8(0xe00000)).toBe(0);
    expect(machine.isMapped(0xe00000)).toBe(false);
  });
});

describe("HLE Genesis (11.3): interrupt controller and timers", () => {
  it("arbitrates interrupt levels, SR mask and acknowledgements", () => {
    const ic = new HleInterruptController();
    expect(ic.request("vdp", 6, 10)).toBe(true);
    expect(ic.request("vdp", 4, 20)).toBe(false); // уровень источника не понижается
    expect(ic.pendingLevel()).toBe(6);
    expect(ic.acceptedLevel(0x2700)).toBe(0);
    expect(ic.acceptedLevel(0x2000)).toBe(6);
    expect(ic.acceptedLevel(0x2600)).toBe(0);
    expect(ic.request("nmi", 7, 30)).toBe(true);
    expect(ic.acceptedLevel(0x2700)).toBe(7); // level 7 немаскируем
    expect(ic.pending().map((r) => r.source)).toEqual(["nmi", "vdp"]);
    expect(ic.acknowledge(7)).toBe("nmi");
    expect(ic.acknowledge(6)).toBe("vdp");
    expect(ic.acknowledge(6)).toBeNull();
    expect(ic.pendingLevel()).toBe(0);
    expect(ic.stats()).toMatchObject({ requests: 2, accepted: 2, cleared: 0, pending: 0 });
    ic.request("a", 3);
    ic.request("b", 3);
    expect(ic.acknowledge(3)).toBe("a");
    expect(ic.clear("b")).toBe(true);
    expect(ic.clear("b")).toBe(false);
    expect(ic.stats().cleared).toBe(1);
    // requestedAtCycle — непрерывное время, не обрезается по 2^32.
    const large = new HleInterruptController();
    large.request("vdp", 6, 0x100000007);
    expect(large.pending()[0]?.requestedAtCycle).toBe(0x100000007);
  });

  it("validates interrupt request arguments", () => {
    const ic = new HleInterruptController();
    expect(() => ic.request("", 1)).toThrow(/source/);
    expect(() => ic.request("vdp", 0)).toThrow(/1\.\.7/);
    expect(() => ic.request("vdp", 8)).toThrow(/1\.\.7/);
  });

  it("fires one-shot and periodic timers in deterministic cycle order", () => {
    const timers = new HleTimerController();
    timers.schedule({ id: "p", periodCycles: 10, level: 4, delayCycles: 5, periodic: true });
    timers.schedule({ id: "o", periodCycles: 100, level: 6, delayCycles: 10 });
    expect(timers.nextEventIn()).toBe(5);
    const fired: HleTimerFire[] = [];
    const returned = timers.advance(25, (fire) => fired.push(fire));
    expect(returned).toEqual(fired);
    expect(fired.map((f) => [f.id, f.cycle, f.fireCount])).toEqual([
      ["p", 5, 1],
      ["o", 10, 1],
      ["p", 15, 2],
      ["p", 25, 3],
    ]);
    expect(timers.cycles).toBe(25);
    expect(timers.nextEventIn()).toBe(10);
    expect(timers.list()).toEqual([
      { id: "p", source: "timer:p", level: 4, periodCycles: 10, remainingCycles: 10, periodic: true, fireCount: 3 },
    ]);
    expect(timers.cancel("p")).toBe(true);
    expect(timers.cancel("p")).toBe(false);
    expect(timers.nextEventIn()).toBeNull();
    expect(timers.stats()).toMatchObject({ scheduled: 2, fired: 4, cancelled: 1, active: 0 });
    expect(() => timers.schedule({ id: "p", periodCycles: 0, level: 1 })).toThrow(/periodCycles/);
    expect(() => timers.schedule({ id: "q", periodCycles: 1, level: 0 })).toThrow(/level/);
  });

  it("maps scheduled timers to machine interrupts with acknowledge/requeue", () => {
    const machine = new GenesisHleSystem(Buffer.alloc(0x200), { cyclesPerFrame: 1000 });
    machine.scheduleTimer({ id: "tick", periodCycles: 20, level: 4, delayCycles: 20, periodic: true });
    machine.tick(19);
    expect(machine.pendingInterruptLevel()).toBe(0);
    machine.tick(1);
    expect(machine.pendingInterruptLevel()).toBe(4);
    expect(machine.acceptedInterruptLevel(0x2000)).toBe(4);
    expect(machine.acknowledgeInterrupt(4)).toBe("timer:tick");
    expect(machine.pendingInterruptLevel()).toBe(0);
    expect(machine.acceptedInterruptLevel(0x2400)).toBe(0);
    machine.tick(20);
    expect(machine.pendingInterruptLevel()).toBe(4);
    expect(machine.acceptedInterruptLevel(0x2500)).toBe(0); // mask 5 блокирует level 4
    expect(machine.acceptedInterruptLevel(0x2300)).toBe(4); // mask 3 пропускает level 4
    expect(machine.timers.stats()).toMatchObject({ fired: 2, active: 1 });
  });

  it("connects VDP VBlank IRQ, status read clearing and acknowledge requeue", () => {
    const rom = baseRom(0x200);
    const machine = new GenesisHleSystem(rom, { cyclesPerFrame: 1000, captureVdpFrames: [0] });
    // Включаем VInt (reg1 bit5) и HInt (reg0 bit4, каждая строка), mode5.
    machine.write16(0xc00004, 0x8010);
    machine.write16(0xc00004, 0x8124);
    machine.write16(0xc00004, 0x8a00);
    // К моменту VBlank (line 224 из 262 при cyclesPerFrame=1000 -> 854 такта).
    machine.tick(853);
    expect(machine.pendingInterruptLevel()).toBeLessThan(6);
    machine.tick(1);
    expect(machine.pendingInterruptLevel()).toBe(6);
    expect(machine.acceptedInterruptLevel(0x2700)).toBe(0);
    expect(machine.acceptedInterruptLevel(0x2000)).toBe(6);
    expect(machine.acknowledgeInterrupt(6)).toBe("vdp");
    // HBlank (level 4) уже ожидал внутри VDP — requeue детерминированно выставляет 4.
    expect(machine.pendingInterruptLevel()).toBe(4);
    // Чтение статуса очищает pending-source VDP.
    machine.tick(10);
    machine.read16(0xc00004);
    expect(machine.interrupts.pending().some((r) => r.source === "vdp")).toBe(false);
    // Снятый кадр 0 детерминирован.
    expect(machine.capturedFrames).toHaveLength(1);
    // Этап 12.6: viewport GPGX отстаёт на кадр — кадр 0 ещё 256×192.
    expect(machine.capturedFrames[0]).toMatchObject({ frame: 0, width: 256, height: 192 });
    expect(Buffer.from(machine.capturedFrames[0]!.rgbaBase64, "base64").length).toBe(256 * 192 * 4);
  });
});

describe("HLE Genesis (11.3): frame synchronization", () => {
  it("applies per-frame inputs at frame boundaries and tracks cycles/frame", () => {
    const machine = new GenesisHleSystem(Buffer.alloc(0x200), {
      cyclesPerFrame: 100,
      inputFrames: [{ controller1: 0xaa }, { controller1: 0x55 }],
    });
    expect(machine.frame).toBe(0);
    expect(machine.controllerState[0]).toBe(0xaa);
    expect(machine.cyclesUntilNextFrame()).toBe(100);
    machine.tick(99);
    expect(machine.frame).toBe(0);
    expect(machine.controllerState[0]).toBe(0xaa);
    const step = machine.tick(1);
    expect(step.framesCompleted).toEqual([1]);
    expect(machine.frame).toBe(1);
    expect(machine.controllerState[0]).toBe(0x55);
    expect(machine.cyclesUntilNextFrame()).toBe(100);
    machine.tick(250);
    expect(machine.frame).toBe(3);
    expect(machine.controllerState[0]).toBe(0x55);
    expect(() => machine.tick(-1)).toThrow(/non-negative/);
    expect(() => machine.tick(1.5)).toThrow(/non-negative/);
  });
});

describe("HLE runtime (11.3): recompiled linked core on HLE devices", () => {
  it("delivers VDP VBlank interrupts and executes RTE on both TS and WASM cores", () => {
    const rom = buildVblankRom();
    const { tsCore, wasmCore } = compileCoreForRom(rom);
    const options = {
      // Этап 12.6 (GPGX): в кадре 0 VINT нет, первый VBlank IRQ — в начале кадра 1.
      maxFrames: 3,
      maxSteps: 300000,
      captureVdpFrames: [0],
      sentinelReturn: false,
    };
    const tsResult = runM68kHle(rom, tsCore, options);
    const wasmResult = runM68kHle(rom, wasmCore, options);

    for (const result of [tsResult, wasmResult]) {
      expect(result.stopReason).toBe("frame-limit");
      expect(result.halted).toBe(false);
      expect(result.frames).toBe(3);
      expect(result.interrupts.length).toBeGreaterThanOrEqual(2);
      expect(result.interrupts.every((entry) => entry.level === 6 && entry.vector === 30)).toBe(true);
      expect(result.machine.vdp.interrupts.vblankCount).toBeGreaterThanOrEqual(2);
      expect(result.registers.d[1]).toBeGreaterThanOrEqual(2); // addq.l #1,d1 в обработчике
      expect(result.vdpFrames).toHaveLength(1);
      // Этап 12.6: viewport GPGX отстаёт на кадр — кадр 0 ещё 256×192.
      expect(result.vdpFrames[0]).toMatchObject({ frame: 0, width: 256, height: 192, displayEnabled: true });
      const rgba = Buffer.from(result.vdpFrames[0]!.rgbaBase64, "base64");
      expect([rgba[0], rgba[1], rgba[2], rgba[3]]).toEqual([239, 0, 0, 255]);
      expect(result.warnings.some((warning) => warning.includes("approximate"))).toBe(true);
    }
    expect(wasmResult.registers.d).toEqual(tsResult.registers.d);
    expect(wasmResult.registers.pc).toBe(tsResult.registers.pc);
    expect(wasmResult.registers.a).toEqual(tsResult.registers.a);
    expect(wasmResult.interrupts).toEqual(tsResult.interrupts);
    expect(wasmResult.steps).toBe(tsResult.steps);
    expect(wasmResult.cycles).toBe(tsResult.cycles);
  });

  it("wakes STOP on VBlank interrupt and reaches the frame limit", () => {
    const rom = buildStopVblankRom();
    const { tsCore, wasmCore } = compileCoreForRom(rom);
    const options = { maxFrames: 3, maxSteps: 100000, sentinelReturn: false };
    const tsResult = runM68kHle(rom, tsCore, options);
    const wasmResult = runM68kHle(rom, wasmCore, options);
    for (const result of [tsResult, wasmResult]) {
      expect(result.stopReason).toBe("frame-limit");
      expect(result.frames).toBe(3);
      expect(result.interrupts.length).toBeGreaterThanOrEqual(2);
      expect(result.registers.d[1]).toBeGreaterThanOrEqual(2);
      expect(result.machine.vdp.interrupts.vblankCount).toBeGreaterThanOrEqual(2);
    }
    expect(wasmResult.registers).toEqual(tsResult.registers);
    expect(wasmResult.interrupts).toEqual(tsResult.interrupts);
  });

  it("delivers timer IRQ and halts STOP immediately when no source can wake it", () => {
    const rom = baseRom(0x600);
    // move.w #$2000,sr; moveq #0,d1; loop: addq.l #1,d1; bra.s loop
    writeWords(rom, 0x200, [0x46fc, 0x2000, 0x7200, 0x5281, 0x60fc]);
    // Вектор уровня 3 (автовектор 27 -> 0x6C) -> обработчик 0x400: addq.l #1,d2; rte
    writeLong(rom, 0x6c, 0x00000400);
    writeWords(rom, 0x400, [0x5282, 0x4e73]);
    const { tsCore, wasmCore } = compileCoreForRom(rom);
    const options = {
      maxSteps: 2000,
      sentinelReturn: false,
      timers: [{ id: "t3", periodCycles: 30, level: 3, delayCycles: 30, periodic: true }],
    };
    const tsResult = runM68kHle(rom, tsCore, options);
    const wasmResult = runM68kHle(rom, wasmCore, options);
    for (const result of [tsResult, wasmResult]) {
      expect(result.stopReason).toBe("step-limit");
      expect(result.interrupts.length).toBeGreaterThanOrEqual(2);
      expect(result.interrupts[0]).toMatchObject({ level: 3, vector: 27 });
      expect(result.registers.d[2]).toBeGreaterThanOrEqual(2); // обработчик таймера
      expect(result.machine.timers.fired).toBeGreaterThanOrEqual(2);
    }
    expect(wasmResult.registers.d).toEqual(tsResult.registers.d);
    expect(wasmResult.interrupts).toEqual(tsResult.interrupts);

    // STOP с маской 7 и без включённых источников останавливает прогон сразу.
    const stopRom = baseRom(0x400);
    writeWords(stopRom, 0x200, [0x4e72, 0x2700]);
    const stopCore = compileCoreForRom(stopRom).tsCore;
    const stopped = runM68kHle(stopRom, stopCore, { maxFrames: 1, sentinelReturn: false });
    expect(stopped.stopReason).toBe("stop");
    expect(stopped.halted).toBe(true);
    expect(stopped.interrupts).toHaveLength(0);
  });

  it("delivers interrupts to a user-mode program on SSP and restores USP via RTE", () => {
    const rom = baseRom(0x600);
    // move.w #0,sr (user); bra.s *
    writeWords(rom, 0x200, [0x46fc, 0x0000, 0x60fe]);
    // Вектор уровня 3 (автовектор 27 -> 0x6C) -> обработчик 0x400: addq.l #1,d2; rte
    writeLong(rom, 0x6c, 0x00000400);
    writeWords(rom, 0x400, [0x5282, 0x4e73]);
    const { tsCore, wasmCore } = compileCoreForRom(rom);
    const options = {
      maxSteps: 1000,
      sentinelReturn: false,
      initialRegisters: { usp: 0x00ff4000 },
      // Два одноразовых таймера: после обоих RTE программа гарантированно снова в user-режиме,
      // независимо от фазы доставки прерываний (этап 12.6 — точные тайминги GPGX).
      timers: [
        { id: "user-timer-a", periodCycles: 40, level: 3, delayCycles: 20, periodic: false },
        { id: "user-timer-b", periodCycles: 40, level: 3, delayCycles: 80, periodic: false },
      ],
    };
    const tsResult = runM68kHle(rom, tsCore, options);
    const wasmResult = runM68kHle(rom, wasmCore, options);
    for (const result of [tsResult, wasmResult]) {
      expect(result.interrupts.length).toBeGreaterThanOrEqual(2);
      expect(result.interrupts[0]!.fromSr & 0x2000).toBe(0); // прерывание пришло из user-режима
      expect(result.registers.d[2]).toBeGreaterThanOrEqual(2);
      expect(result.registers.sr & 0x2000).toBe(0); // RTE вернул user-режим
      expect(result.registers.a[7]).toBe(0x00ff4000); // активный стек снова USP
      expect(result.registers.usp).toBe(0x00ff4000);
      expect(result.registers.ssp).toBe(0x00fffffc); // SSP сохранён после RTE
    }
    expect(wasmResult.registers).toEqual(tsResult.registers);
    expect(wasmResult.interrupts).toEqual(tsResult.interrupts);
  });

  it("wakes STOP on a timer interrupt and supports capture of multiple PAL frames", () => {
    const rom = baseRom(0x600);
    // move.w #$2000,sr; stop #$2000; bra.s к stop (-6)
    writeWords(rom, 0x200, [0x46fc, 0x2000, 0x4e72, 0x2000, 0x60fa]);
    // Вектор уровня 3 (27 -> 0x6C) -> обработчик 0x400: addq.l #1,d2; rte
    writeLong(rom, 0x6c, 0x00000400);
    writeWords(rom, 0x400, [0x5282, 0x4e73]);
    const { tsCore, wasmCore } = compileCoreForRom(rom);
    const timerOptions = {
      maxSteps: 500,
      sentinelReturn: false,
      timers: [{ id: "wake", periodCycles: 30, level: 3, delayCycles: 30, periodic: true }],
    };
    const tsResult = runM68kHle(rom, tsCore, timerOptions);
    const wasmResult = runM68kHle(rom, wasmCore, timerOptions);
    for (const result of [tsResult, wasmResult]) {
      expect(result.stopReason).toBe("step-limit");
      expect(result.interrupts.length).toBeGreaterThanOrEqual(2);
      expect(result.registers.d[2]).toBeGreaterThanOrEqual(2);
    }
    expect(wasmResult.registers).toEqual(tsResult.registers);

    // PAL-регион и несколько кадров VDP в одном прогоне.
    const loopRom = baseRom(0x400);
    writeWords(loopRom, 0x200, [0x60fe]); // bra.s *
    const loopCore = compileCoreForRom(loopRom);
    const pal = runM68kHle(loopRom, loopCore.tsCore, {
      maxFrames: 2,
      maxSteps: 100000,
      region: "pal",
      captureVdpFrames: [0, 1],
      sentinelReturn: false,
    });
    expect(pal.stopReason).toBe("frame-limit");
    expect(pal.frames).toBe(2);
    expect(pal.machine.region).toBe("pal");
    expect(pal.vdpFrames.map((frame) => frame.frame)).toEqual([0, 1]);
    // Этап 12.6: viewport GPGX отстаёт на кадр и без записи регистров режима остаётся 256×192.
    expect(pal.vdpFrames[0]).toMatchObject({ width: 256, height: 192 });
    expect(pal.vdpFrames[1]).toMatchObject({ width: 256, height: 192 });
    // Цикл-лимит останавливает прогон и не считается halted.
    const limited = runM68kHle(loopRom, loopCore.tsCore, {
      maxCycles: 50,
      maxSteps: 100000,
      sentinelReturn: false,
    });
    expect(limited.stopReason).toBe("cycle-limit");
    expect(limited.halted).toBe(false);
    expect(limited.cycles).toBeGreaterThanOrEqual(50);
  });

  it("normalizes initial SSP/USP banks and truncates interrupt journal", () => {
    const rom = baseRom(0x400);
    writeWords(rom, 0x200, [0x60fe]); // bra.s *
    const { tsCore, wasmCore } = compileCoreForRom(rom);
    const initial = {
      maxSteps: 1,
      sentinelReturn: false,
      initialRegisters: { sr: 0x0000, usp: 0x00ff4000, ssp: 0x00ff8000 },
    };
    const tsInitial = runM68kHle(rom, tsCore, initial);
    const wasmInitial = runM68kHle(rom, wasmCore, initial);
    for (const result of [tsInitial, wasmInitial]) {
      expect(result.registers.sr).toBe(0);
      expect(result.registers.a[7]).toBe(0x00ff4000); // активный USP
      expect(result.registers.ssp).toBe(0x00ff8000); // сохранённый SSP
      expect(result.registers.usp).toBe(0x00ff4000);
    }
    expect(wasmInitial.registers).toEqual(tsInitial.registers);

    // Журнал прерываний усекается по maxInterruptRecords с предупреждением.
    const interruptRom = baseRom(0x600);
    writeWords(interruptRom, 0x200, [0x46fc, 0x2000, 0x60fe]);
    writeLong(interruptRom, 0x6c, 0x00000400);
    writeWords(interruptRom, 0x400, [0x5282, 0x4e73]);
    const truncated = runM68kHle(interruptRom, compileCoreForRom(interruptRom).tsCore, {
      maxSteps: 500,
      sentinelReturn: false,
      maxInterruptRecords: 1,
      timers: [{ id: "many", periodCycles: 30, level: 3, delayCycles: 10, periodic: true }],
    });
    expect(truncated.interrupts).toHaveLength(1);
    expect(truncated.interruptsTruncated).toBe(true);
    expect(truncated.warnings.some((warning) => warning.includes("interrupt records truncated"))).toBe(true);
  });

  it("supports memory-mapped program initialization, initialRAM and sentinel return", () => {
    const rom = baseRom(0x400);
    // move.w ($00FF0100).l,d0; addq.w #1,d0; move.w d0,($00FF0102).l; rts
    writeWords(rom, 0x200, [
      0x3039, 0x00ff, 0x0100,
      0x5240,
      0x33c0, 0x00ff, 0x0102,
      0x4e75,
    ]);
    const { tsCore, wasmCore } = compileCoreForRom(rom);
    const options = {
      maxSteps: 100,
      sentinelReturn: true,
      initialMemory: [{ address: 0x00ff0100, value: 0x1234, size: 2 as const }],
    };
    const tsResult = runM68kHle(rom, tsCore, options);
    const wasmResult = runM68kHle(rom, wasmCore, options);
    for (const result of [tsResult, wasmResult]) {
      expect(result.stopReason).toBe("returned");
      expect(result.registers.d[0]).toBe(0x1235);
      expect(result.machine.ioReads).toEqual([]);
    }
    expect(wasmResult.registers).toEqual(tsResult.registers);
    expect(() => runM68kHle(rom, tsCore, { maxSteps: 0 })).toThrow(/maxSteps/);
    expect(() => runM68kHle(rom, tsCore, { maxFrames: 0 })).toThrow(/maxFrames/);
    expect(() => runM68kHle(rom, tsCore, { initialMemory: [], maxCycles: 0 })).toThrow(/maxCycles/);
  });
});
