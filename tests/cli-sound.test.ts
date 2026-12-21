import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { execFileSync, spawnSync } from "child_process";
import { makeTmpWorkspace } from "./helpers/fixture-rom.js";

const repoRoot = process.cwd();
const distEntry = path.join(repoRoot, "dist", "index.js");
const tscBin = path.join(repoRoot, "node_modules", "typescript", "bin", "tsc");

let ws: ReturnType<typeof makeTmpWorkspace>;
let prev: string | undefined;

function syntheticTrack(): Buffer {
  return Buffer.from([
    0x68, 0x50,
    0x61, 0x05,
    0x86, 0xc6, 0x3c,
    0x83, 0xc3, 0x3e, 0x40,
    0x60,
  ]);
}

function buildSongBank(rom: Buffer, base: number, tracks: Buffer[]): void {
  const header = Buffer.alloc(1 + tracks.length * 2);
  header[0] = tracks.length;
  let trackOffset = 2 + header.length;
  for (let i = 0; i < tracks.length; i++) {
    header.writeUInt16LE(trackOffset, 1 + i * 2);
    trackOffset += tracks[i].length;
  }
  rom.writeUInt16LE(2, base);
  header.copy(rom, base + 2);
  let cursor = base + 2 + header.length;
  for (const track of tracks) {
    track.copy(rom, cursor);
    cursor += track.length;
  }
}

beforeAll(() => {
  execFileSync(process.execPath, [tscBin, "-p", "tsconfig.json"], { cwd: repoRoot, stdio: "pipe" });
});

beforeEach(() => {
  ws = makeTmpWorkspace();
  prev = process.env.WORKSPACE_PATH;
  process.env.WORKSPACE_PATH = ws.root;

  const rom = fs.readFileSync(ws.romPath);
  buildSongBank(rom, 0x7000, [syntheticTrack()]);
  // Синтетический GEMS Z80-драйвер и 68k-копировщик.
  Buffer.from([0xf3, 0xed, 0x56, 0x31, 0x20, 0x1b, 0xc3, 0xc3, 0x08]).copy(rom, 0x7000 + 0x400);
  Buffer.from([0x21, 0x00, 0x40, 0x32, 0x00, 0x40, 0x21, 0x11, 0x7f]).copy(rom, 0x7000 + 0x420);
  Buffer.from([0x41, 0xf9, 0x00, 0x00, 0x74, 0x00, 0x43, 0xf9, 0x00, 0x00, 0x75, 0x00]).copy(rom, 0x1200);
  Buffer.from([0x43, 0xf9, 0x00, 0xa0, 0x00, 0x00]).copy(rom, 0x120c);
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
      sounds: {
        z80Driver: { address: "0x7400", size: 0x100 },
        music: {
          mainTheme: { title: "Test Theme", bankAddress: "0x7000", songId: 0, durationTicks: 100 },
        },
      },
    }),
  );
});

afterEach(() => {
  ws.cleanup();
  prev === undefined ? delete process.env.WORKSPACE_PATH : (process.env.WORKSPACE_PATH = prev);
});

describe("CLI smoke: extract-midi / extract-sounds", () => {
  it("extract-midi принимает явный outputPath внутри extracted и отклоняет путь вне extracted", () => {
    const ok = spawnSync(
      process.execPath,
      [distEntry, "extract-midi", ws.romPath, "mainTheme", "extracted/test-game/sounds/custom.mid"],
      { cwd: repoRoot, env: { ...process.env, WORKSPACE_PATH: ws.root }, encoding: "utf-8" },
    );
    expect(ok.status).toBe(0);
    expect(fs.existsSync(path.join(ws.root, "extracted", "test-game", "sounds", "custom.mid"))).toBe(true);

    const bad = spawnSync(
      process.execPath,
      [distEntry, "extract-midi", ws.romPath, "mainTheme", "roms/evil.mid"],
      { cwd: repoRoot, env: { ...process.env, WORKSPACE_PATH: ws.root }, encoding: "utf-8" },
    );
    expect(bad.status).toBe(1);
    expect(`${bad.stdout}${bad.stderr}`).toMatch(/extracted/);
    expect(fs.existsSync(path.join(ws.root, "roms", "evil.mid"))).toBe(false);
  });

  it("extract-audio пишет SoundBank JSON и WAV-рендер", () => {
    const rom = fs.readFileSync(ws.romPath);
    // FM patch table (1 запись: тип 0, 0x27 байт), PSG table (1 запись), DAC table (1 сэмпл).
    const patchBase = 0x5000;
    const rec = Buffer.alloc(0x27);
    rec[0] = 0;
    rec[1] = 0x0f;
    rec[2] = 0x00;
    rec[3] = 0x30;
    rec[4] = 0xc0;
    for (let op = 0; op < 4; op++) {
      const base = 5 + op * 6;
      rec[base] = 1;
      rec[base + 1] = 0x10 + op;
      rec[base + 2] = 0x1f;
      rec[base + 3] = 0x0f;
      rec[base + 4] = 1;
      rec[base + 5] = 0x0f;
    }
    // 6 записей: синтетический трек использует instrument 5.
    rom.writeUInt16LE(12, patchBase);
    for (let i = 0; i < 6; i++) {
      rom.writeUInt16LE(12 + i * 0x27, patchBase + i * 2);
      rec.copy(rom, patchBase + 12 + i * 0x27);
    }
    const psgBase = 0x5200;
    rom.writeUInt16LE(2, psgBase);
    rom.writeUInt16LE(2, psgBase + 2);
    Buffer.from([0, 0, 5, 0x0c, 0xfe, 5]).copy(rom, psgBase + 2);
    const dacBase = 0x5300;
    rom[dacBase] = 0x45;
    rom.writeUInt32LE(12, dacBase + 1);
    rom.writeUInt32LE(16, dacBase + 6);
    for (let i = 0; i < 16; i++) rom[dacBase + 12 + i] = 128 + i;
    fs.writeFileSync(ws.romPath, rom);

    const configPath = path.join(ws.root, "games-configs", "test-game.json");
    const config = JSON.parse(fs.readFileSync(configPath, "utf-8"));
    config.sounds.patches = {
      main: { fmTableAddress: "0x5000", psgTableAddress: "0x5200", pcmTableAddress: "0x5300" },
    };
    config.sounds.music.mainTheme.patches = "main";
    config.sounds.music.mainTheme.songId = 0;
    config.sounds.sfx = {
      testSfx: { bankAddress: "0x7000", songId: 0, durationTicks: 100, patches: "main" },
    };
    fs.writeFileSync(configPath, JSON.stringify(config));

    const run = spawnSync(process.execPath, [distEntry, "extract-audio", ws.romPath], {
      cwd: repoRoot,
      env: { ...process.env, WORKSPACE_PATH: ws.root },
      encoding: "utf-8",
    });
    expect(run.status).toBe(0);
    const bankPath = path.join(ws.root, "extracted", "test-game", "sounds", "sound_bank.json");
    expect(fs.existsSync(bankPath)).toBe(true);
    const bank = JSON.parse(fs.readFileSync(bankPath, "utf-8"));
    expect(bank.patchSets[0].patches).toHaveLength(6);
    expect(bank.songs.map((song: { id: string }) => song.id)).toEqual(["mainTheme", "testSfx"]);
    for (const name of ["main_theme.wav", "test_sfx.wav"]) {
      const wavPath = path.join(ws.root, "extracted", "test-game", "sounds", "rendered", name);
      expect(fs.existsSync(wavPath)).toBe(true);
      expect(fs.readFileSync(wavPath).subarray(0, 4).toString("ascii")).toBe("RIFF");
    }
    const single = spawnSync(process.execPath, [distEntry, "extract-audio", ws.romPath, "testSfx"], {
      cwd: repoRoot,
      env: { ...process.env, WORKSPACE_PATH: ws.root },
      encoding: "utf-8",
    });
    expect(single.status).toBe(0);
    const filtered = JSON.parse(fs.readFileSync(bankPath, "utf-8"));
    expect(filtered.songs.map((song: { id: string }) => song.id)).toEqual(["testSfx"]);
  });

  it("extract-sounds при конфликте подсказки отдаёт структурное семейство ROM и hintConflict", () => {
    const configPath = path.join(ws.root, "games-configs", "test-game.json");
    const config = JSON.parse(fs.readFileSync(configPath, "utf-8"));
    config.soundDriver = "SMPS";
    fs.writeFileSync(configPath, JSON.stringify(config));

    const run = spawnSync(process.execPath, [distEntry, "extract-sounds", ws.romPath], {
      cwd: repoRoot,
      env: { ...process.env, WORKSPACE_PATH: ws.root },
      encoding: "utf-8",
    });
    expect(run.status).toBe(0);
    expect(run.stdout).toMatch(/Sound driver: GEMS \(low confidence, config hint 'SMPS' conflicts with ROM\)/);

    const doc = JSON.parse(
      fs.readFileSync(path.join(ws.root, "extracted", "test-game", "sounds", "driver.json"), "utf-8"),
    );
    expect(doc.driver).toBe("GEMS");
    expect(doc.confidence).toBe("low");
    expect(doc.hint).toBe("SMPS");
    expect(doc.hintConflict).toBe(true);
  });
});
