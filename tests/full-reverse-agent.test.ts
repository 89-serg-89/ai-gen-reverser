import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { FullReverseAgent } from "@ai-gen-reverser/extractor/agents/full-reverse-agent.js";
import { sharedContext } from "@ai-gen-reverser/extractor/core/shared-context.js";
import { makeTmpWorkspace } from "./helpers/fixture-rom.js";

let ws: ReturnType<typeof makeTmpWorkspace>;
let prev: string | undefined;

function r2Line(address: number, bytes: string, asm: string): string {
  return `0x${address.toString(16).padStart(8, "0")}      ${bytes}  ${asm}`;
}

function fakeDisassembler() {
  return {
    async execute(args: Record<string, unknown>) {
      const address = Number(args.startAddress);
      if (address !== 0x200) {
        return {
          toolCallId: "",
          success: false,
          error: `no disassembly at 0x${address.toString(16)}`,
        };
      }
      return {
        toolCallId: "",
        success: true,
        data: {
          disassembly: [
            r2Line(0x200, "103900a10003", "move.b 0xa10003.l, d0"),
            r2Line(0x206, "0200003f", "andi.b 0x3f, d0"),
            r2Line(0x20a, "4e75", "rts"),
          ].join("\n"),
          startAddress: "0x200",
          instructionCount: args.instructionCount,
        },
      };
    },
  };
}

function syntheticTrack(): Buffer {
  return Buffer.from([
    0x68, 0x50, 0x61, 0x05, 0x86, 0xc6, 0x3c, 0x83, 0xc3, 0x3e, 0x40, 0x60,
  ]);
}

function prepareSyntheticRom(): void {
  const rom = fs.readFileSync(ws.romPath);
  // 2 тайла 4bpp, plane 2x2, палитра.
  const tiles = Buffer.alloc(64);
  for (let y = 0; y < 8; y++) {
    tiles[y * 4] = 0x11;
    tiles[y * 4 + 1] = 0x11;
  }
  tiles.fill(0x22, 32, 64);
  tiles.copy(rom, 0x4000);
  rom.writeUInt16BE(0x0000, 0x5000);
  rom.writeUInt16BE(0x0001, 0x5002);
  rom.writeUInt16BE(0x0000, 0x5004);
  rom.writeUInt16BE(0x0001, 0x5006);
  rom.writeUInt16BE(0x0000, 0x6000);
  rom.writeUInt16BE(0x000e, 0x6002);
  // Синтетический GEMS Z80-драйвер и 68k-копировщик.
  Buffer.from([0xf3, 0xed, 0x56, 0x31, 0x20, 0x1b, 0xc3, 0xc3, 0x08]).copy(rom, 0x7000);
  Buffer.from([0x21, 0x00, 0x40, 0x32, 0x00, 0x40, 0x21, 0x11, 0x7f]).copy(rom, 0x7020);
  Buffer.from([0x41, 0xf9, 0x00, 0x00, 0x70, 0x00, 0x43, 0xf9, 0x00, 0x00, 0x71, 0x00]).copy(rom, 0x1200);
  Buffer.from([0x43, 0xf9, 0x00, 0xa0, 0x00, 0x00]).copy(rom, 0x120c);
  // Банк песни в 0x8000: table -> header (1 track) -> track.
  rom.writeUInt16LE(2, 0x8000);
  rom.writeUInt8(1, 0x8002);
  rom.writeUInt16LE(5, 0x8003);
  syntheticTrack().copy(rom, 0x8005);
  fs.writeFileSync(ws.romPath, rom);
}

function writeGameConfig(logicFunctions?: Record<string, unknown>): void {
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
      sounds: {
        z80Driver: { address: "0x7000", size: 256 },
        music: {
          mainTheme: { title: "Test Theme", bankAddress: "0x8000", songId: 0, durationTicks: 100 },
        },
      },
      graphics: {
        titleScreen: {
          tiles: { address: "0x4000", format: "none", count: 2 },
          planes: [{ address: "0x5000", format: "none", width: 2, height: 2 }],
          paletteSegments: [{ address: "0x6000", paletteCount: 1 }],
          viewport: { widthTiles: 2, heightTiles: 2 },
        },
      },
      logic: {
        functions: logicFunctions ?? {
          readJoystickInput: {
            address: "0x200",
            instructionCount: 3,
            description: "Читает контроллер 1.",
          },
        },
      },
    }),
  );
}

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

describe("FullReverseAgent", () => {
  it("сводит графику, звук и логику в manifest.json и report.md", async () => {
    prepareSyntheticRom();
    writeGameConfig();
    const agent = new FullReverseAgent({ disassembler: fakeDisassembler() });
    const result = await agent.reverse(ws.romPath);

    expect(result.reportPath).toBe("extracted/test-game/report.md");
    expect(result.manifestPath).toBe("extracted/test-game/manifest.json");
    const manifest = result.manifest;
    expect(manifest.ok).toBe(true);
    expect(manifest.schemaVersion).toBe(1);
    expect(manifest.game).toBe("test-game");
    expect(manifest.romPath).toBe("roms/test.gen");
    expect(manifest.header.name).toBe("TEST ROM (DOMESTIC)");
    expect(manifest.warnings).toEqual([]);

    expect(manifest.graphics).toMatchObject({
      status: "ok",
      titleScreenPath: "extracted/test-game/graphics/title_screen.png",
      palettePath: "extracted/test-game/graphics/palette.json",
      viewport: { widthTiles: 2, heightTiles: 2 },
      planeCount: 1,
      paletteSegmentCount: 1,
    });
    expect(manifest.sound.status).toBe("ok");
    expect(manifest.sound.driver).toMatchObject({
      driver: "GEMS",
      confidence: "high",
      romAddress: "0x007000",
      size: 256,
      savedPath: "extracted/test-game/sounds/driver.json",
    });
    expect(manifest.sound.musicSource).toBe("config");
    expect(manifest.sound.tracks).toHaveLength(1);
    expect(manifest.sound.tracks?.[0]).toMatchObject({
      key: "mainTheme",
      title: "Test Theme",
      bankAddress: "0x008000",
      songId: 0,
      midiPath: "extracted/test-game/sounds/main_theme.mid",
      trackCount: 1,
      noteCount: 3,
    });
    expect(manifest.logic).toMatchObject({
      status: "ok",
      source: "config",
    });
    expect(manifest.logic.functions).toHaveLength(1);
    expect(manifest.logic.functions?.[0]).toMatchObject({
      key: "readJoystickInput",
      name: "readJoystickInput",
      address: "0x000200",
      endAddress: "0x00020C",
      instructionCount: 3,
      filePath: "extracted/test-game/logic/read_joystick_input.ts",
      signatures: ["controller-read"],
      description: "Читает контроллер 1.",
    });
    expect(manifest.logic.callGraph).toEqual({
      nodes: [
        {
          key: "readJoystickInput",
          name: "readJoystickInput",
          address: "0x000200",
          endAddress: "0x00020C",
          calls: [],
          callers: [],
        },
      ],
      edges: [],
      unresolvedTargets: [],
      cycles: [],
    });

    expect(manifest.assets.map((asset) => `${asset.type}:${asset.path}`)).toEqual([
      "graphic:extracted/test-game/graphics/palette.json",
      "graphic:extracted/test-game/graphics/title_screen.png",
      "sound:extracted/test-game/sounds/driver.json",
      "sound:extracted/test-game/sounds/main_theme.mid",
      "logic:extracted/test-game/logic/read_joystick_input.ts",
    ]);

    const reportFile = path.join(ws.root, "extracted", "test-game", "report.md");
    const manifestFile = path.join(ws.root, "extracted", "test-game", "manifest.json");
    expect(fs.existsSync(reportFile)).toBe(true);
    expect(fs.existsSync(manifestFile)).toBe(true);
    expect(JSON.parse(fs.readFileSync(manifestFile, "utf-8"))).toEqual(manifest);
    const report = fs.readFileSync(reportFile, "utf-8");
    expect(report).toContain("# Full Reverse Report — TEST ROM (DOMESTIC)");
    expect(report).toContain("| Graphics | ok | 1 plane(s), 1 palette segment(s) |");
    expect(report).toContain("| Sound | ok | GEMS, 1 track(s) |");
    expect(report).toContain("| Logic | ok | config source, 1 function(s) |");
    expect(report).toContain("`extracted/test-game/graphics/title_screen.png`");
    expect(report).toContain("`extracted/test-game/sounds/main_theme.mid`");
    expect(report).toContain("`extracted/test-game/logic/read_joystick_input.ts`");
    expect(report).toContain("- **readJoystickInput:** Читает контроллер 1.");
    expect(report).toContain("### Call graph");
    expect(report).toContain("_No direct calls detected._");
    expect(report).toContain("- Header: Checksum mismatch:");
    expect(fs.existsSync(path.join(ws.root, "extracted", "test-game", "header.md"))).toBe(true);
    expect(fs.existsSync(path.join(ws.root, "extracted", "test-game", "graphics", "title_screen.png"))).toBe(true);
    expect(fs.existsSync(path.join(ws.root, "extracted", "test-game", "sounds", "main_theme.mid"))).toBe(true);
  });

  it("при падении второй функции логики не оставляет теневых .ts и ассетов, ok=false", async () => {
    prepareSyntheticRom();
    writeGameConfig({
      readJoystickInput: { address: "0x200", instructionCount: 3 },
      waitForVBlank: { address: "0x300", instructionCount: 3 },
    });
    const result = await new FullReverseAgent({ disassembler: fakeDisassembler() }).reverse(ws.romPath);
    const manifest = result.manifest;
    expect(manifest.ok).toBe(false);
    expect(manifest.graphics.status).toBe("ok");
    expect(manifest.sound.status).toBe("ok");
    expect(manifest.logic.status).toBe("failed");
    expect(manifest.logic.error).toMatch(/waitForVBlank/);
    expect(manifest.logic.functions).toBeUndefined();
    expect(manifest.assets.some((asset) => asset.type === "logic")).toBe(false);
    expect(fs.existsSync(path.join(ws.root, "extracted/test-game/logic/read_joystick_input.ts"))).toBe(false);
    expect(fs.existsSync(path.join(ws.root, "extracted/test-game/logic/wait_for_vblank.ts"))).toBe(false);
    expect(sharedContext.getExtractedAssets().filter((asset) => asset.type === "logic")).toEqual([]);
    const report = fs.readFileSync(path.join(ws.root, result.reportPath), "utf-8");
    expect(report).toContain("| Logic | failed |");
  });

  it("при ошибках секций продолжает пайплайн, пишет отчёт с ошибками и ok=false", async () => {
    const agent = new FullReverseAgent({ disassembler: fakeDisassembler() });
    const result = await agent.reverse(ws.romPath);
    const manifest = result.manifest;

    expect(manifest.ok).toBe(false);
    expect(manifest.game).toBe("test-rom-domestic");
    expect(manifest.graphics.status).toBe("failed");
    expect(manifest.graphics.error).toMatch(/graphics\.titleScreen/);
    expect(manifest.sound.status).toBe("failed");
    expect(manifest.sound.driverError).toMatch(/sound driver not detected/i);
    expect(manifest.sound.musicError).toMatch(/sounds\.music/);
    expect(manifest.logic.status).toBe("failed");
    expect(manifest.assets).toEqual([]);
    expect(manifest.warnings).toHaveLength(4);
    expect(manifest.warnings.join("\n")).toMatch(/Graphics:/);
    expect(manifest.warnings.join("\n")).toMatch(/Sound driver:/);
    expect(manifest.warnings.join("\n")).toMatch(/Sound music:/);
    expect(manifest.warnings.join("\n")).toMatch(/Logic:/);

    const report = fs.readFileSync(path.join(ws.root, result.reportPath), "utf-8");
    expect(report).toContain("- **Pipeline status:** incomplete");
    expect(report).toContain("| Graphics | failed |");
    expect(report).toContain("| Sound | failed |");
    expect(report).toContain("| Logic | failed |");
    expect(report).toContain("_No extracted assets._");
    expect(report).toContain("- Graphics:");
    expect(fs.existsSync(path.join(ws.root, result.manifestPath))).toBe(true);
  });
});
