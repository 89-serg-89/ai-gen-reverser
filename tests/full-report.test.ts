import { describe, it, expect } from "vitest";
import { renderFullReportMarkdown, FullReverseManifest } from "@ai-gen-reverser/contracts/full-report.js";
import { RomInfo } from "@ai-gen-reverser/contracts/types.js";

function sampleHeader(overrides: Partial<RomInfo> = {}): RomInfo {
  return {
    name: "TEST ROM (DOMESTIC)",
    copyright: "(C)TEST 2026.DEC",
    consoleName: "SEGA GENESIS",
    domesticName: "TEST ROM (DOMESTIC)",
    overseasName: "TEST ROM (OVERSEAS)",
    productType: "GM 00000000-00",
    region: "JUE",
    romStart: 0,
    romEnd: 0xffff,
    ramStart: 0xff0000,
    ramEnd: 0xffffff,
    checksum: 0x0ce6,
    calculatedChecksum: 0x0ce6,
    isValid: true,
    fileSize: 0x10000,
    entryPoint: 0x200,
    initialStackPointer: 0x00fffffc,
    warnings: [],
    ...overrides,
  };
}

function sampleManifest(overrides: Partial<FullReverseManifest> = {}): FullReverseManifest {
  return {
    schemaVersion: 1,
    game: "test-game",
    romPath: "roms/test.gen",
    ok: true,
    header: sampleHeader(),
    graphics: {
      status: "ok",
      titleScreenPath: "extracted/test-game/graphics/title_screen.png",
      palettePath: "extracted/test-game/graphics/palette.json",
      viewport: { widthTiles: 40, heightTiles: 28 },
      planeCount: 2,
      paletteSegmentCount: 2,
    },
    sound: {
      status: "ok",
      driver: {
        driver: "GEMS",
        confidence: "high",
        hint: "GEMS",
        hintConflict: false,
        mode: "config",
        romAddress: "0x007000",
        size: 256,
        entryOffset: 0x08c3,
        stackPointer: 0x1b20,
        savedPath: "extracted/test-game/sounds/driver.json",
      },
      musicSource: "config",
      tracks: [
        {
          key: "mainTheme",
          title: "Test Theme",
          bankAddress: "0x008000",
          songId: 0,
          durationTicks: 100,
          midiPath: "extracted/test-game/sounds/main_theme.mid",
          midiSize: 128,
          trackCount: 1,
          noteCount: 3,
          tempoEventCount: 1,
          durationSeconds: 1.5,
        },
      ],
    },
    logic: {
      status: "ok",
      source: "config",
      functions: [
        {
          key: "readJoystickInput",
          name: "readJoystickInput",
          address: "0x000200",
          endAddress: "0x00020C",
          instructionCount: 3,
          filePath: "extracted/test-game/logic/read_joystick_input.ts",
          warnings: [],
          signatures: ["controller-read"],
          description: "Читает контроллер 1.",
        },
      ],
    },
    assets: [
      {
        type: "graphic",
        format: "png",
        path: "extracted/test-game/graphics/title_screen.png",
        metadata: { kind: "title_screen" },
      },
      {
        type: "sound",
        format: "midi",
        path: "extracted/test-game/sounds/main_theme.mid",
        metadata: { kind: "music" },
      },
      {
        type: "logic",
        format: "typescript",
        path: "extracted/test-game/logic/read_joystick_input.ts",
        metadata: { kind: "function" },
      },
    ],
    warnings: [],
    ...overrides,
  };
}

describe("renderFullReportMarkdown", () => {
  it("детерминированно рендерит единый отчёт со всеми секциями и ассетами", () => {
    const manifest = sampleManifest();
    const md = renderFullReportMarkdown(manifest);
    expect(md).toBe(renderFullReportMarkdown(sampleManifest()));
    expect(md).toContain("# Full Reverse Report — TEST ROM (DOMESTIC)");
    expect(md).toContain("- **Game:** test-game");
    expect(md).toContain("- **ROM path:** roms/test.gen");
    expect(md).toContain("- **Pipeline status:** ok");
    expect(md).toContain("- **Entry point (reset PC):** 0x00000200");
    expect(md).toContain("- **Initial stack pointer (SSP):** 0x00FFFFFC");
    expect(md).toContain("| Graphics | ok | 2 plane(s), 2 palette segment(s) |");
    expect(md).toContain("| Sound | ok | GEMS, 1 track(s) |");
    expect(md).toContain("| Logic | ok | config source, 1 function(s) |");
    expect(md).toContain("- **Title screen:** `extracted/test-game/graphics/title_screen.png`");
    expect(md).toContain("- **Palette:** `extracted/test-game/graphics/palette.json`");
    expect(md).toContain("- **Viewport:** 40x28 tiles");
    expect(md).toContain("- **Driver:** GEMS (high confidence)");
    expect(md).toContain("- **Driver image:** 0x007000 (256 bytes, entry 0x08C3, SP 0x1B20)");
    expect(md).toContain("| mainTheme | Test Theme | 0 | 0x008000 | 1 | 3 | 1.5s | `extracted/test-game/sounds/main_theme.mid` |");
    expect(md).toContain("| readJoystickInput | 0x000200 | 0x00020C | 3 | controller-read | `extracted/test-game/logic/read_joystick_input.ts` |");
    expect(md).toContain("- **readJoystickInput:** Читает контроллер 1.");
    expect(md).toContain("| logic | typescript | `extracted/test-game/logic/read_joystick_input.ts` | function |");
    expect(md).toContain("_No warnings._");
  });

  it("отражает Kosinski-сжатие драйвера в Driver image", () => {
    const manifest = sampleManifest();
    manifest.sound.driver = {
      ...manifest.sound.driver!,
      size: 10,
      romSize: 15,
      compression: "kosinski",
      decompressedSize: 10,
      sizeSource: "decoder",
    };
    const md = renderFullReportMarkdown(manifest);
    expect(md).toContain(
      "- **Driver image:** 0x007000 (10 bytes, kosinski-compressed 15 bytes in ROM, entry 0x08C3, SP 0x1B20)",
    );
  });

  it("рендерит секцию Call graph с рёбрами, неразрешёнными целями и циклами", () => {
    const md = renderFullReportMarkdown(
      sampleManifest({
        logic: {
          status: "ok",
          source: "config",
          functions: [
            {
              key: "mainLoop",
              name: "mainLoop",
              address: "0x000300",
              endAddress: "0x00030C",
              instructionCount: 3,
              filePath: "extracted/test-game/logic/main_loop.ts",
              warnings: [],
              signatures: ["main-loop"],
            },
          ],
          callGraph: {
            nodes: [
              {
                key: "mainLoop",
                name: "mainLoop",
                address: "0x000300",
                endAddress: "0x00030C",
                calls: ["readJoystickInput"],
                callers: ["readJoystickInput"],
              },
              {
                key: "readJoystickInput",
                name: "readJoystickInput",
                address: "0x000400",
                endAddress: "0x000406",
                calls: ["mainLoop"],
                callers: ["mainLoop"],
              },
            ],
            edges: [
              {
                from: "mainLoop",
                fromAddress: "0x000300",
                instructionAddress: "0x000300",
                to: "readJoystickInput",
                toAddress: "0x000400",
                mnemonic: "jsr",
                kind: "call",
              },
              {
                from: "mainLoop",
                fromAddress: "0x000300",
                instructionAddress: "0x000306",
                to: null,
                toAddress: "0x000900",
                mnemonic: "jsr",
                kind: "call",
              },
            ],
            unresolvedTargets: ["0x000900"],
            cycles: [["mainLoop", "readJoystickInput"]],
          },
        },
      }),
    );
    expect(md).toContain("### Call graph");
    expect(md).toContain("| Caller | At | Target | Target address | Kind |");
    expect(md).toContain("| mainLoop | 0x000300 | readJoystickInput | 0x000400 | call |");
    expect(md).toContain("| mainLoop | 0x000306 | unresolved | 0x000900 | call |");
    expect(md).toContain("- **Unresolved call targets:** 0x000900");
    expect(md).toContain("- **Recursion/cycles:** mainLoop -> readJoystickInput");
  });

  it("помечает пустой граф вызовов как отсутствие прямых вызовов", () => {
    const md = renderFullReportMarkdown(
      sampleManifest({
        logic: {
          status: "ok",
          source: "config",
          functions: [],
          callGraph: { nodes: [], edges: [], unresolvedTargets: [], cycles: [] },
        },
      }),
    );
    expect(md).toContain("### Call graph");
    expect(md).toContain("_No direct calls detected._");
    expect(md).not.toContain("| Caller | At | Target |");
  });

  it("выводит header.warnings с префиксом Header: и нормализует многострочные description/warnings", () => {
    const md = renderFullReportMarkdown(
      sampleManifest({
        header: sampleHeader({ warnings: ["Invalid ROM checksum\ncalculated differs"] }),
        logic: {
          status: "partial",
          source: "config",
          error: "second function failed",
          functions: [
            {
              key: "readJoystickInput",
              name: "readJoystickInput",
              address: "0x000200",
              endAddress: "0x00020C",
              instructionCount: 3,
              filePath: "extracted/test-game/logic/read_joystick_input.ts",
              warnings: ["first line\nsecond line"],
              signatures: [],
              description: "desc line 1\ndesc line 2",
            },
          ],
        },
        warnings: ["Logic: failed\nmore details"],
      }),
    );
    expect(md).toContain("| Logic | partial | config source, 1 function(s); second function failed |");
    expect(md).toContain("- **readJoystickInput:** desc line 1 desc line 2");
    expect(md).toContain("- **readJoystickInput:** first line second line");
    expect(md).toContain("- Header: Invalid ROM checksum calculated differs");
    expect(md).toContain("- Logic: failed more details");
    expect(md).not.toContain("desc line 1\ndesc line 2");
    expect(md).not.toContain("_No warnings._");
  });

  it("отражает ошибки секций, частичный статус звука, предупреждения и экранирование |", () => {
    const md = renderFullReportMarkdown(
      sampleManifest({
        ok: false,
        graphics: { status: "failed", error: "no graphics | config" },
        sound: {
          status: "partial",
          driverError: "driver not detected",
          musicSource: "config",
          tracks: [],
        },
        logic: {
          status: "ok",
          source: "signatures",
          functions: [
            {
              key: "waitForVBlank",
              name: "waitForVBlank",
              address: "0x000FD4",
              endAddress: "0x000FE0",
              instructionCount: 6,
              filePath: "extracted/test-game/logic/wait_for_v_blank.ts",
              warnings: ["TODO(unsupported): trap"],
              signatures: [],
            },
          ],
        },
        assets: [],
        warnings: ["Graphics: bad | thing", "Sound driver: driver not detected"],
      }),
    );
    expect(md).toContain("- **Pipeline status:** incomplete");
    expect(md).toContain("| Graphics | failed | no graphics \\| config |");
    expect(md).toContain("| Sound | partial | driver not detected |");
    expect(md).toContain("- **Error:** no graphics | config");
    expect(md).toContain("- **Driver error:** driver not detected");
    expect(md).toContain("- **Music source:** config");
    expect(md).toContain("- **waitForVBlank:** TODO(unsupported): trap");
    expect(md).toContain("_No extracted assets._");
    expect(md).toContain("- Graphics: bad | thing");
  });
});
