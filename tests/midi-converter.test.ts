import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  MIDI_PPQ,
  MIDI_TICKS_PER_DRIVER_TICK,
  buildMidiFromGemsSong,
  convertGemsSongToMidi,
  parseGemsSong,
  tempoIncrementFromValue,
} from "../src/core/midi.js";
import { MidiConverterTool } from "../src/tools/midi-converter-tool.js";
import { DUNE_PATH, REPO_WORKSPACE, buildFixtureRom, makeTmpWorkspace } from "./helpers/fixture-rom.js";

const tool = new MidiConverterTool();
let ws: ReturnType<typeof makeTmpWorkspace>;
let prev: string | undefined;

interface ParsedMidiEvent {
  tick: number;
  type: string;
  channel?: number;
  pitch?: number;
  velocity?: number;
  instrument?: number;
  tempo?: number;
}

interface ParsedMidi {
  format: number;
  division: number;
  tracks: ParsedMidiEvent[][];
}

function readVlq(data: Buffer, start: number): { value: number; next: number } {
  let value = 0;
  let i = start;
  while (true) {
    const byte = data[i++];
    value = (value << 7) | (byte & 0x7f);
    if ((byte & 0x80) === 0) return { value, next: i };
  }
}

function parseMidiFile(data: Buffer): ParsedMidi {
  expect(data.subarray(0, 4).toString("ascii")).toBe("MThd");
  expect(data.readUInt32BE(4)).toBe(6);
  const format = data.readUInt16BE(8);
  const trackCount = data.readUInt16BE(10);
  const division = data.readUInt16BE(12);
  let pos = 14;
  const tracks: ParsedMidiEvent[][] = [];
  for (let t = 0; t < trackCount; t++) {
    expect(data.subarray(pos, pos + 4).toString("ascii")).toBe("MTrk");
    const length = data.readUInt32BE(pos + 4);
    const end = pos + 8 + length;
    let i = pos + 8;
    let tick = 0;
    const events: ParsedMidiEvent[] = [];
    while (i < end) {
      const delta = readVlq(data, i);
      tick += delta.value;
      i = delta.next;
      const status = data[i];
      if (status === 0xff) {
        const type = data[i + 1];
        i += 2;
        const len = readVlq(data, i);
        i = len.next;
        const payload = data.subarray(i, i + len.value);
        i += len.value;
        if (type === 0x51) {
          events.push({ tick, type: "tempo", tempo: payload.readUIntBE(0, 3) });
        } else if (type === 0x2f) {
          events.push({ tick, type: "end" });
        } else {
          events.push({ tick, type: `meta-${type}` });
        }
      } else if (status >= 0xc0 && status <= 0xdf) {
        const channel = status & 0x0f;
        const value = data[i + 1];
        i += 2;
        events.push({
          tick,
          type: status < 0xd0 ? "program" : "pressure",
          channel,
          instrument: status < 0xd0 ? value : undefined,
        });
      } else if (status >= 0x80 && status < 0xf0) {
        const channel = status & 0x0f;
        const data1 = data[i + 1];
        const data2 = data[i + 2];
        i += 3;
        if ((status & 0xf0) === 0x90 && data2 > 0) {
          events.push({ tick, type: "noteOn", channel, pitch: data1, velocity: data2 });
        } else if ((status & 0xf0) === 0x80 || ((status & 0xf0) === 0x90 && data2 === 0)) {
          events.push({ tick, type: "noteOff", channel, pitch: data1, velocity: data2 });
        } else {
          events.push({ tick, type: "channel", channel });
        }
      } else {
        throw new Error(`Unsupported MIDI status 0x${status.toString(16)} at ${i}`);
      }
    }
    tracks.push(events);
    pos = end;
  }
  expect(pos).toBe(data.length);
  return { format, division, tracks };
}

function buildSongBank(rom: Buffer, base: number, songs: Buffer[][]): void {
  const songCount = songs.length;
  const table: number[] = [];
  const parts: Buffer[] = [];
  let offset = songCount * 2;

  for (const tracks of songs) {
    const headerOffset = offset;
    table.push(headerOffset);
    const header = Buffer.alloc(1 + tracks.length * 2);
    header[0] = tracks.length;
    let trackOffset = headerOffset + header.length;
    for (let i = 0; i < tracks.length; i++) {
      header.writeUInt16LE(trackOffset, 1 + i * 2);
      trackOffset += tracks[i].length;
    }
    parts.push(header, ...tracks);
    offset += header.length + tracks.reduce((sum, track) => sum + track.length, 0);
  }

  for (let i = 0; i < table.length; i++) rom.writeUInt16LE(table[i], base + i * 2);
  let cursor = base + songCount * 2;
  for (const part of parts) {
    part.copy(rom, cursor);
    cursor += part.length;
  }
}

function syntheticTrack(): Buffer {
  return Buffer.from([
    0x68, 0x50, // tempo = 0x50
    0x61, 0x05, // instrument 5
    0x86, 0xc6, 0x3c, // gate 6, delay 6, note 0x3c (pitch 72)
    0x83, 0xc3, 0x3e, 0x40, // gate 3, delay 3, notes 0x3e, 0x40
    0x72, 0x04, 0x14, // global volume 20
    0x72, 0x05, 0x1e, // channel volume 30
    0x61, 0x0a, // instrument 10
    0x64, 0x02, // loop start (2 iterations)
    0x83, 0xc3, 0x42, // note 0x42 (pitch 78)
    0x65, // loop end
    0x60, // stop
  ]);
}

function syntheticRom(): Buffer {
  const rom = buildFixtureRom();
  buildSongBank(rom, 0x8000, [[syntheticTrack()]]);
  return rom;
}

beforeEach(() => {
  ws = makeTmpWorkspace();
  prev = process.env.WORKSPACE_PATH;
  process.env.WORKSPACE_PATH = ws.root;
});

afterEach(() => {
  ws.cleanup();
  prev === undefined ? delete process.env.WORKSPACE_PATH : (process.env.WORKSPACE_PATH = prev);
});

describe("core/midi: Dune GEMS sequence parser", () => {
  it("парсит песню, темп, громкость, инструменты, VLQ-длительности и цикл", () => {
    const rom = syntheticRom();
    const song = parseGemsSong(rom, { bankAddress: 0x8000, songId: 0, durationTicks: 100 });
    expect(song.trackCount).toBe(1);
    expect(song.tracks).toHaveLength(1);
    expect(song.trackCount).toBe(1);
    expect(song.tracks[0].startAddressHex).toBe("0x008005");
    expect(song.tracks[0].stoppedAtTick).toBe(27);
    expect(song.tracks[0].programChanges).toEqual([
      { tick: 0, instrument: 5 },
      { tick: 18, instrument: 10 },
    ]);

    const notes = song.tracks[0].notes;
    expect(notes.map((n) => [n.startTick, n.endTick, n.pitch, n.velocity])).toEqual([
      [0, 6, 72, 12],
      [6, 9, 74, 12],
      [9, 12, 76, 12],
      [21, 24, 78, 50],
      [24, 27, 78, 50],
    ]);
    expect(song.noteCount).toBe(5);

    expect(song.tempoEvents).toHaveLength(1);
    expect(song.tempoEvents[0]).toMatchObject({
      tick: 0,
      value: 0x50,
      tempoIncrement: tempoIncrementFromValue(0x50),
    });
    // inc=204, тик = 256/(60*204) c; 27 тиков -> 0.565 c
    expect(song.durationSeconds).toBeGreaterThan(2);
  });

  it("поддерживает многобайтный base64-VLQ, относительный переход и условный переход", () => {
    // gate=64 (0x81 0x80), delay=70 (0xC1 0xC6): 0x01*64 + 0x06 = 70
    const track = Buffer.from([
      0x81, 0x80, 0xc1, 0xc6, 0x3c, // gate 64, delay 70, note 0x3c
      0x6f, 0x02, 0x00, // relative jump +2
      0x3d, 0x3d, // skipped bytes (two notes)
      0x83, 0xc3, 0x3e, // note 0x3e
      0x70, 0x01, 0x01, // table[1] = 1
      0x71, 0x01, 0x01, 0x01, 0x02, // if table[1] == 1 jump +2
      0x3f, 0x3f, // skipped notes
      0x83, 0xc3, 0x40, // note 0x40
      0x60,
    ]);
    const rom = buildFixtureRom();
    buildSongBank(rom, 0x8000, [[track]]);
    const song = parseGemsSong(rom, { bankAddress: 0x8000, songId: 0, durationTicks: 500 });
    expect(song.tracks[0].notes.map((n) => n.pitch)).toEqual([72, 74, 76]);
    expect(song.tracks[0].notes[0].endTick).toBe(64);
    expect(song.tracks[0].notes[1].startTick).toBe(70);
  });

  it("завершает бесконечный цикл по durationTicks", () => {
    const track = Buffer.from([
      0x64, 0x7f, // loop forever
      0x83, 0xc3, 0x3c, // gate 3 delay 3 note 0x3c
      0x65,
    ]);
    const rom = buildFixtureRom();
    buildSongBank(rom, 0x8000, [[track]]);
    const song = parseGemsSong(rom, { bankAddress: 0x8000, songId: 0, durationTicks: 30 });
    expect(song.tracks[0].notes).toHaveLength(10);
    expect(song.tracks[0].notes.map((n) => n.startTick)).toEqual([0, 3, 6, 9, 12, 15, 18, 21, 24, 27]);
  });

  it("валидирует банк, songId, границы треков и пустые песни", () => {
    const rom = buildFixtureRom();
    expect(() => parseGemsSong(rom, { bankAddress: rom.length, songId: 0 })).toThrow(/out of bounds/);
    expect(() => parseGemsSong(rom, { bankAddress: 0x8000, songId: 0x4000 })).toThrow(/out of bounds/);
    const emptyRom = buildFixtureRom();
    emptyRom.writeUInt16LE(0, 0x8000);
    emptyRom.writeUInt8(0, 0x8002);
    expect(() => parseGemsSong(emptyRom, { bankAddress: 0x8000, songId: 0 })).toThrow(/empty/);
    const badCountRom = buildFixtureRom();
    badCountRom.writeUInt16LE(0, 0x8000);
    badCountRom.writeUInt8(17, 0x8002);
    expect(() => parseGemsSong(badCountRom, { bankAddress: 0x8000, songId: 0 })).toThrow(/track count/);
    expect(() => parseGemsSong(rom, { bankAddress: 0x8000, songId: 0, durationTicks: 0 })).toThrow(/durationTicks/);
  });

  it("отклоняет MIDI-экспорт трека с 60Hz-clock (команда 0x6d)", () => {
    const track = Buffer.from([0x6d, 0x83, 0xc3, 0x3c, 0x60]);
    const rom = buildFixtureRom();
    buildSongBank(rom, 0x8000, [[track]]);
    const song = parseGemsSong(rom, { bankAddress: 0x8000, songId: 0, durationTicks: 100 });
    expect(song.tracks[0].usesFrameClock).toBe(true);
    expect(() => buildMidiFromGemsSong(song)).toThrow(/60Hz/);
  });
});

describe("core/midi: SMF writer", () => {
  it("пишет валидный format 1 MIDI с conductor track, темпом, program change и нотами", () => {
    const rom = syntheticRom();
    const { midi, song } = convertGemsSongToMidi(rom, {
      bankAddress: 0x8000,
      songId: 0,
      durationTicks: 100,
      title: "Test Song",
    });
    const parsed = parseMidiFile(midi);
    expect(parsed.format).toBe(1);
    expect(parsed.division).toBe(MIDI_PPQ);
    expect(parsed.tracks).toHaveLength(2);

    const conductor = parsed.tracks[0];
    const tempoEvents = conductor.filter((e) => e.type === "tempo");
    expect(tempoEvents).toHaveLength(1);
    expect(tempoEvents[0].tick).toBe(0);
    expect(tempoEvents[0].tempo).toBe(Math.round(102_400_000 / tempoIncrementFromValue(0x50)));
    expect(conductor[conductor.length - 1]).toMatchObject({ type: "end", tick: 100 * MIDI_TICKS_PER_DRIVER_TICK });

    const notesTrack = parsed.tracks[1];
    const noteOns = notesTrack.filter((e) => e.type === "noteOn");
    const noteOffs = notesTrack.filter((e) => e.type === "noteOff");
    expect(noteOns.map((e) => [e.tick, e.channel, e.pitch, e.velocity])).toEqual([
      [0, 0, 72, 12],
      [6 * MIDI_TICKS_PER_DRIVER_TICK, 0, 74, 12],
      [9 * MIDI_TICKS_PER_DRIVER_TICK, 0, 76, 12],
      [21 * MIDI_TICKS_PER_DRIVER_TICK, 0, 78, 50],
      [24 * MIDI_TICKS_PER_DRIVER_TICK, 0, 78, 50],
    ]);
    expect(noteOffs.map((e) => e.tick)).toEqual(
      [6, 9, 12, 24, 27].map((tick) => tick * MIDI_TICKS_PER_DRIVER_TICK),
    );
    expect(notesTrack.filter((e) => e.type === "program").map((e) => [e.tick, e.instrument])).toEqual([
      [0, 5],
      [18 * MIDI_TICKS_PER_DRIVER_TICK, 10],
    ]);
    expect(song.noteCount).toBe(5);
  });
});

describe("MidiConverterTool", () => {
  it("сохраняет MIDI в extracted и возвращает метаданные", async () => {
    const rom = syntheticRom();
    fs.writeFileSync(ws.romPath, rom);
    const res = await tool.execute({
      romPath: ws.romPath,
      bankAddress: "0x8000",
      songId: 0,
      durationTicks: 100,
      outputPath: "extracted/test/sounds/test.mid",
    });
    expect(res.success).toBe(true);
    const data = res.data as any;
    expect(data.savedPath).toBe(path.join(ws.root, "extracted", "test", "sounds", "test.mid"));
    expect(data.trackCount).toBe(1);
    expect(data.noteCount).toBe(5);
    expect(data.durationTicks).toBe(100);
    expect(data.tempoEventCount).toBe(1);
    expect(data.tracks[0]).toMatchObject({ index: 0, noteCount: 5, stoppedAtTick: 27 });

    const bytes = fs.readFileSync(data.savedPath);
    expect(bytes.subarray(0, 4).toString("ascii")).toBe("MThd");
    expect(parseMidiFile(bytes).tracks).toHaveLength(2);
  });

  it("отклоняет outputPath вне extracted, ROM вне workspace и невалидные аргументы", async () => {
    fs.writeFileSync(ws.romPath, syntheticRom());

    const outside = await tool.execute({
      romPath: ws.romPath,
      bankAddress: "0x8000",
      songId: 0,
      outputPath: "roms/test.mid",
    });
    expect(outside.success).toBe(false);
    expect(outside.error).toMatch(/extracted/);

    const otherDir = fs.mkdtempSync(path.join(os.tmpdir(), "agr-midi-outside-"));
    const outsideRom = path.join(otherDir, "outside.gen");
    fs.writeFileSync(outsideRom, fs.readFileSync(ws.romPath));
    try {
      const result = await tool.execute({ romPath: outsideRom, bankAddress: "0x8000", songId: 0 });
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/workspace/);
    } finally {
      fs.rmSync(otherDir, { recursive: true, force: true });
    }

    const badSong = await tool.execute({ romPath: ws.romPath, bankAddress: "0x8000", songId: -1 });
    expect(badSong.success).toBe(false);
    expect(badSong.error).toMatch(/songId/);

    const badDuration = await tool.execute({
      romPath: ws.romPath,
      bankAddress: "0x8000",
      songId: 0,
      durationTicks: 0,
    });
    expect(badDuration.success).toBe(false);
    expect(badDuration.error).toMatch(/durationTicks/);

    const badBank = await tool.execute({ romPath: ws.romPath, bankAddress: "zzz", songId: 0 });
    expect(badBank.success).toBe(false);
    expect(badBank.error).toMatch(/bankAddress/);
  });
});

describe.skipIf(!fs.existsSync(DUNE_PATH))("MidiConverterTool на dune.gen", () => {
  beforeEach(() => {
    process.env.WORKSPACE_PATH = REPO_WORKSPACE;
  });

  it("конвертирует main theme (банк 0x0CF970, song 0) в MIDI с 6 треками и 1026 нотами", async () => {
    const res = await tool.execute({
      romPath: DUNE_PATH,
      bankAddress: "0x0CF970",
      songId: 0,
      durationTicks: 3072,
      title: "Dune Main Theme",
      outputPath: "extracted/dune/sounds/main_theme.mid",
    });
    expect(res.success).toBe(true);
    const data = res.data as any;
    expect(data.trackCount).toBe(6);
    expect(data.noteCount).toBe(1026);
    expect(data.tempoEventCount).toBe(9);
    expect(data.durationSeconds).toBeCloseTo(75.43, 2);
    expect(data.tracks.map((t: any) => t.noteCount)).toEqual([321, 110, 107, 148, 128, 212]);
    expect(data.tracks[4].stoppedAtTick).toBe(1908);
    expect(data.tracks[5].stoppedAtTick).toBe(1632);

    const file = path.join(REPO_WORKSPACE, "extracted", "dune", "sounds", "main_theme.mid");
    expect(fs.existsSync(file)).toBe(true);
    const parsed = parseMidiFile(fs.readFileSync(file));
    expect(parsed.format).toBe(1);
    expect(parsed.tracks).toHaveLength(7);
    const noteOns = parsed.tracks
      .slice(1)
      .flatMap((track) => track.filter((e) => e.type === "noteOn"));
    expect(noteOns).toHaveLength(1026);
    expect(Math.min(...noteOns.map((e) => e.pitch!))).toBeGreaterThanOrEqual(12);
    expect(Math.max(...noteOns.map((e) => e.pitch!))).toBeLessThanOrEqual(107);
    const tempos = parsed.tracks[0].filter((e) => e.type === "tempo");
    expect(tempos).toHaveLength(9);
    expect(tempos[0]).toMatchObject({ tick: 0, tempo: 501961 });
  });

  it("core parser на dune.gen даёт те же параметры и корректно обрабатывает tempo map", () => {
    const rom = fs.readFileSync(DUNE_PATH);
    const song = parseGemsSong(rom, { bankAddress: 0x0cf970, songId: 0, durationTicks: 3072 });
    expect(song.tempoEvents.map((e) => [e.tick, e.value])).toEqual([
      [0, 80],
      [768, 22],
      [780, 25],
      [792, 32],
      [1488, 30],
      [1500, 25],
      [1512, 20],
      [1524, 15],
      [1536, 80],
    ]);
    expect(song.noteCount).toBe(1026);
    expect(song.durationSeconds).toBeCloseTo(75.43, 2);
  });
});
