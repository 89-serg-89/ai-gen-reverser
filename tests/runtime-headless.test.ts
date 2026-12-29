// Этап 12.5: headless-прогон точной копии без DOM, перф-бюджеты 60 fps и startup.

import { describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { compileLinkedCore } from "@ai-gen-reverser/extractor/core/m68k-linked-core.js";
import { buildSyntheticCorpusEntries } from "@ai-gen-reverser/extractor/oracle/corpus.js";
import {
  loadNativeCoreWasm,
  MAX_HEADLESS_FRAMES,
  NativeCoreSession,
  runNativeHeadless,
  type NativeHeadlessResult,
} from "@ai-gen-reverser/runtime/index.js";
import { DUNE_PATH, REPO_WORKSPACE } from "./helpers/fixture-rom.js";

function compileSynthetic(program: "boot-only" | "menu-only" | "menu-gameplay" | "fatal-stop", frames = 8) {
  const entry = buildSyntheticCorpusEntries({ frames, programs: [program] })[0]!;
  const compiled = compileLinkedCore(entry.rom!, {});
  return { rom: entry.rom!, wasm: compiled.wasm };
}

describe("Этап 12.5: runNativeHeadless — детерминированный headless-прогон точной копии", () => {
  it("исполняет кадры без DOM, хеширует VDP-кадры и повторяется детерминированно", () => {
    const { rom, wasm } = compileSynthetic("menu-only");
    const first = runNativeHeadless({ rom, wasm, frames: 4 });
    expect(first.framesRun).toBe(4);
    expect(first.halted).toBe(false);
    expect(first.stopReason).toBe("frame-limit");
    expect(first.steps).toBeGreaterThan(0);
    expect(first.cycles).toBeGreaterThan(0);
    expect(first.digests).toHaveLength(4);
    expect(first.digests.map((d) => d.frame)).toEqual([0, 1, 2, 3]);
    // Этап 12.6: viewport GPGX отстаёт на кадр — кадр 0 256×192, далее 320×224.
    expect(first.digests[0]).toMatchObject({ width: 256, height: 192, displayEnabled: true });
    expect(first.digests[1]).toMatchObject({ width: 320, height: 224, displayEnabled: true });
    expect(first.digests[0]!.sha256).toMatch(/^[0-9a-f]{64}$/);
    // Статичный экран: все кадры (кроме переходного 0) совпадают; final — последний дайджест.
    expect(new Set(first.digests.slice(1).map((d) => d.sha256)).size).toBe(1);
    expect(first.final).toEqual(first.digests[3]);

    const second = runNativeHeadless({ rom, wasm, frames: 4 });
    expect(second).toEqual(first);

    const none = runNativeHeadless({ rom, wasm, frames: 4, digest: "none" });
    expect(none.digests).toEqual([]);
    expect(none.final?.sha256).toBe(first.final?.sha256);

    const subset = runNativeHeadless({ rom, wasm, frames: 4, digest: [1, 3] });
    expect(subset.digests.map((d) => d.frame)).toEqual([1, 3]);
    expect(subset.final?.sha256).toBe(first.final?.sha256);
  });

  it("учитывает inputMasks и отдаёт детерминированный дайджест PCM при captureAudio", () => {
    const { rom, wasm } = compileSynthetic("menu-gameplay", 16);
    const idle = runNativeHeadless({ rom, wasm, frames: 16, inputMasks: [] });
    const pressed = runNativeHeadless({
      rom,
      wasm,
      frames: 16,
      inputMasks: Array.from({ length: 16 }, (_, frame) => (frame >= 4 ? 0x20 : 0)),
    });
    expect(idle.final?.sha256).not.toBe(pressed.final?.sha256);

    const withAudio = runNativeHeadless({ rom, wasm, frames: 3, captureAudio: true });
    expect(withAudio.audio).toBeDefined();
    expect(withAudio.audio!.samples).toBeGreaterThan(0);
    expect(withAudio.audio!.bytes).toBe(withAudio.audio!.samples * 2);
    expect(withAudio.audio!.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(withAudio.audio!.rms).toBeGreaterThanOrEqual(0);
    const withAudioAgain = runNativeHeadless({ rom, wasm, frames: 3, captureAudio: true });
    expect(withAudioAgain.audio).toEqual(withAudio.audio);
    const withoutAudio = runNativeHeadless({ rom, wasm, frames: 3 });
    expect(withoutAudio.audio).toBeUndefined();

    // initialInputMask — маска по умолчанию для кадров без явного inputMasks;
    // явный inputMasks перекрывает её на своём кадре.
    const initialPressed = runNativeHeadless({
      rom,
      wasm,
      frames: 16,
      initialInputMask: 0x20,
    });
    const allPressed = runNativeHeadless({
      rom,
      wasm,
      frames: 16,
      inputMasks: Array.from({ length: 16 }, () => 0x20),
    });
    expect(initialPressed).toEqual(allPressed);
    expect(initialPressed.digests).not.toEqual(idle.digests);
    const overridden = runNativeHeadless({
      rom,
      wasm,
      frames: 16,
      initialInputMask: 0x20,
      inputMasks: Array.from({ length: 16 }, () => 0),
    });
    expect(overridden).toEqual(idle);
  });

  it("останавливается по halt-причине ядра и принимает инъекцию часов для timing", () => {
    const fatal = compileSynthetic("fatal-stop", 4);
    const halted: NativeHeadlessResult = runNativeHeadless({
      rom: fatal.rom,
      wasm: fatal.wasm,
      frames: 4,
    });
    expect(halted.framesRun).toBe(1);
    expect(halted.halted).toBe(true);
    expect(halted.stopReason).toBe("stop");

    const { rom, wasm } = compileSynthetic("menu-only");
    const ticks = [0, 10, 40];
    let calls = 0;
    const timed = runNativeHeadless({
      rom,
      wasm,
      frames: 4,
      now: () => {
        const value = ticks[calls++];
        if (value === undefined) throw new Error("unexpected clock call");
        return value;
      },
    });
    expect(calls).toBe(3);
    expect(timed.timing).toEqual({
      createMs: 10,
      runMs: 30,
      totalMs: 40,
      msPerFrame: 7.5,
      fps: 133.333,
    });

    const limitedByScene = runNativeHeadless({
      rom,
      wasm,
      frames: 4,
      maxFrames: 2,
    });
    expect(limitedByScene.framesRun).toBe(2);
    expect(limitedByScene.halted).toBe(true);
    expect(limitedByScene.stopReason).toBe("frame-limit");
  });

  it("валидирует аргументы headless-прогона", () => {
    const { rom, wasm } = compileSynthetic("menu-only");
    expect(() => runNativeHeadless({ rom: new Uint8Array(), wasm, frames: 1 })).toThrow(/ROM/);
    expect(() => runNativeHeadless({ rom, wasm: new Uint8Array(), frames: 1 })).toThrow(/WASM/);
    expect(() => runNativeHeadless({ rom, wasm, frames: 0 })).toThrow(/frames/);
    expect(() => runNativeHeadless({ rom, wasm, frames: 1.5 })).toThrow(/frames/);
    expect(() => runNativeHeadless({ rom, wasm, frames: MAX_HEADLESS_FRAMES + 1 })).toThrow(
      /frames/,
    );
    expect(() =>
      runNativeHeadless({ rom, wasm, frames: 1, inputMasks: "bad" as never }),
    ).toThrow(/inputMasks/);
    expect(() =>
      runNativeHeadless({ rom, wasm, frames: 1, inputMasks: [0x1000] }),
    ).toThrow(/inputMasks entries/);
    expect(() =>
      runNativeHeadless({ rom, wasm, frames: 1, inputMasks: [-1] }),
    ).toThrow(/inputMasks entries/);
    expect(() =>
      runNativeHeadless({ rom, wasm, frames: 1, digest: "bad" as never }),
    ).toThrow(/digest/);
    expect(() =>
      runNativeHeadless({ rom, wasm, frames: 1, digest: [-1] }),
    ).toThrow(/digest frame/);
  });

  it("loadNativeCoreWasm отдаёт getCycles в диапазоне исполнения", () => {
    const { rom, wasm } = compileSynthetic("menu-only");
    const core = loadNativeCoreWasm(wasm);
    const session = new NativeCoreSession(rom, core);
    expect(core.getCycles()).toBe(0);
    expect(session.runFrame(0).cycles).toBeGreaterThan(0);
    expect(core.getCycles()).toBe(session.cycles);
  });

  it("пересекает границу 2^32 без cycle-overflow и сохраняет полные счётчики", () => {
    const { rom, wasm } = compileSynthetic("menu-only");
    const core = loadNativeCoreWasm(wasm);
    const session = new NativeCoreSession(rom, core);
    const internal = session as unknown as {
      state: { cycles: number; refreshCycles: number; steps: number };
      machine: { cycles: number; frame: number };
    };
    // Подводим счётчики вплотную к границе 2^32 (реальный прогон ~33 тыс. кадров не ждём);
    // frame согласован с cycles, refresh — на 62 такта впереди (как после сброса).
    const startCycles = 0xffffffff;
    const startSteps = 0xffffffff;
    const startFrame = Math.floor(startCycles / 128006);
    internal.state.cycles = startCycles;
    internal.state.refreshCycles = startCycles + 62;
    internal.state.steps = startSteps;
    internal.machine.cycles = startCycles;
    internal.machine.frame = startFrame;
    // Наблюдаем getCycles() внутри run (из memory-callback'ов), а не только после кадра.
    const observedCycles: number[] = [];
    const originalRead8 = session.machine.read8.bind(session.machine);
    const originalRead16 = session.machine.read16.bind(session.machine);
    const originalWrite16 = session.machine.write16.bind(session.machine);
    session.machine.read8 = (address: number): number => {
      observedCycles.push(core.getCycles());
      return originalRead8(address);
    };
    session.machine.read16 = (address: number): number => {
      observedCycles.push(core.getCycles());
      return originalRead16(address);
    };
    session.machine.write16 = (address: number, value: number): void => {
      observedCycles.push(core.getCycles());
      originalWrite16(address, value);
    };
    const result = session.runFrame(0);
    expect(result.halted).toBe(false);
    expect(result.frame).toBe(startFrame + 1);
    expect(result.cycles).toBeGreaterThan(0xffffffff);
    expect(result.steps).toBeGreaterThan(0xffffffff);
    expect(session.cycles).toBe(result.cycles);
    expect(observedCycles.length).toBeGreaterThan(0);
    expect(observedCycles.every((value) => value >= startCycles && value <= result.cycles)).toBe(true);
    expect(observedCycles.some((value) => value > 0xffffffff)).toBe(true);
    expect(core.getCycles()).toBe(result.cycles);
    const next = session.runFrame(0);
    expect(next.halted).toBe(false);
    expect(next.cycles).toBeGreaterThan(result.cycles);
    expect(core.getCycles()).toBe(next.cycles);
  });

  it("пересекает границу 2^32 в exceptionMode: vector", () => {
    const { rom, wasm } = compileSynthetic("menu-only");
    const core = loadNativeCoreWasm(wasm);
    const session = new NativeCoreSession(rom, core, { exceptionMode: "vector" });
    const internal = session as unknown as {
      state: { cycles: number; refreshCycles: number; steps: number };
      machine: { cycles: number; frame: number };
    };
    const startCycles = 0xffffffff;
    const startSteps = 0xffffffff;
    const startFrame = Math.floor(startCycles / 128006);
    internal.state.cycles = startCycles;
    internal.state.refreshCycles = startCycles + 62;
    internal.state.steps = startSteps;
    internal.machine.cycles = startCycles;
    internal.machine.frame = startFrame;
    const result = session.runFrame(0);
    expect(result.halted).toBe(false);
    expect(result.cycles).toBeGreaterThan(0xffffffff);
    expect(result.steps).toBeGreaterThan(0xffffffff);
    expect(core.getCycles()).toBe(result.cycles);
  });
});

const duneWasm = path.join(REPO_WORKSPACE, "extracted", "dune", "core", "program.linked.wasm");
const duneAvailable = fs.existsSync(DUNE_PATH) && fs.existsSync(duneWasm);

describe("Этап 12.5: производительность точной копии (Dune, локально)", () => {
  it.skipIf(!duneAvailable)(
    "держит 60 fps и startup-бюджет на Dune-ядре в headless-прогоне",
    () => {
      const rom = new Uint8Array(fs.readFileSync(DUNE_PATH));
      const wasm = new Uint8Array(fs.readFileSync(duneWasm));
      // Прогрев холодной JIT-компиляции WASM (она иначе попадает в runMs первого прогона).
      runNativeHeadless({ rom, wasm, frames: 8, digest: "none" });
      const result = runNativeHeadless({
        rom,
        wasm,
        frames: 120,
        digest: "none",
        captureAudio: true,
        now: () => performance.now(),
      });
      expect(result.framesRun).toBe(120);
      expect(result.halted).toBe(false);
      expect(result.timing).toBeDefined();
      expect(result.timing!.createMs).toBeLessThanOrEqual(2000);
      expect(result.timing!.fps).toBeGreaterThanOrEqual(60);
      expect(result.audio?.samples ?? 0).toBeGreaterThan(0);
    },
    120000,
  );
});
