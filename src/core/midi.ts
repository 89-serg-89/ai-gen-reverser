/**
 * Dune GEMS-подобный музыкальный формат (Этап 4.2).
 *
 * Банк песни (bankAddress) начинается с таблицы 16-битных little-endian
 * смещений к заголовкам песен. Заголовок: u8 trackCount + trackCount × u16
 * смещений к трекам (все смещения относительно bankAddress).
 *
 * Трек — поток байтов (см. knowledge/sound-drivers.md):
 *   0x00-0x5F — нота (MIDI pitch = значение + 12)
 *   0x60-0x7F — команды 0x00..0x1F
 *   0x80-0xBF — VLQ (base64, старт 0x80..0xBF, продолжение 0x80..0xBF):
 *               длительность ноты (gate) в тиках
 *   0xC0-0xFF — VLQ (base64, старт 0xC0..0xFF, продолжение 0xC0..0xFF):
 *               задержка до следующего события в тиках
 *
 * Тик музыкального движка задаётся глобальным темпом (команда 0x68):
 * inc = floor((value + 0x28) * 436 / 256), тиков в секунду = VBLANK_HZ * inc / 256.
 */

export const DEFAULT_MIDI_DURATION_TICKS = 3072;
export const MIDI_PPQ = 480;
export const MIDI_TICKS_PER_DRIVER_TICK = 20;
export const GEMS_VBLANK_HZ = 60;
export const GEMS_DEFAULT_TEMPO_VALUE = 0x50;
export const GEMS_DEFAULT_GLOBAL_VOLUME = 12;
export const GEMS_MAX_TRACKS = 16;
export const GEMS_NOTE_PITCH_OFFSET = 12;

export interface ParseGemsSongOptions {
  /** Смещение банка песни в ROM (24-bit указатель драйвера, но в файле ROM — обычный offset). */
  bankAddress: number;
  /** Номер песни (индекс в таблице смещений банка). */
  songId: number;
  /** Сколько тиков драйвера экспортировать (по умолчанию 3072). */
  durationTicks?: number;
  /** Защита от зацикливания/битого потока. */
  maxSteps?: number;
  /** Глобальная громкость до явной команды 0x72 04 (по умолчанию 12; для 60Hz SFX — 127). */
  defaultGlobalVolume?: number;
}

export interface GemsTempoEvent {
  tick: number;
  /** Исходный байт команды 0x68. */
  value: number;
  tempoIncrement: number;
  /** BPM при MIDI_TICKS_PER_DRIVER_TICK и MIDI_PPQ. */
  bpm: number;
  microsecondsPerQuarter: number;
}

export interface GemsNote {
  startTick: number;
  endTick: number;
  /** MIDI pitch 0..127 (driver note + 12). */
  pitch: number;
  velocity: number;
  instrument: number | null;
}

export interface GemsProgramChange {
  tick: number;
  instrument: number;
}

export interface GemsTrack {
  index: number;
  startAddress: number;
  startAddressHex: string;
  notes: GemsNote[];
  programChanges: GemsProgramChange[];
  stoppedAtTick?: number;
  /** Команда 0x6d переводит трек на 60Hz-тик (эффекты); MIDI-экспорт её не поддерживает. */
  usesFrameClock: boolean;
}

export interface GemsSong {
  bankAddress: number;
  bankAddressHex: string;
  songId: number;
  headerAddress: number;
  headerAddressHex: string;
  trackCount: number;
  durationTicks: number;
  durationSeconds: number;
  tracks: GemsTrack[];
  tempoEvents: GemsTempoEvent[];
  noteCount: number;
}

export interface BuildGemsMidiOptions {
  /** Название MIDI-трека (conductor track). */
  title?: string;
}

interface RawNote {
  startTick: number;
  endTick: number;
  pitch: number;
  channelVolume: number;
  instrument: number | null;
}

interface RawTempoEvent {
  tick: number;
  value: number;
}

interface RawGlobalVolumeEvent {
  tick: number;
  value: number;
}

interface ParsedTrackInternal {
  index: number;
  startAddress: number;
  rawNotes: RawNote[];
  programChanges: GemsProgramChange[];
  tempoEvents: RawTempoEvent[];
  globalVolumeEvents: RawGlobalVolumeEvent[];
  stoppedAtTick?: number;
  usesFrameClock: boolean;
}

function hexAddress(value: number, width = 6): string {
  return `0x${value.toString(16).toUpperCase().padStart(width, "0")}`;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/**
 * GEMS volume (сумма global 0x72 04 и channel 0x72 05) — это затухание:
 * драйвер добавляет к TL несущих `floor(2*(127-TL)*volume/256)` (0 — громко, 127 — почти тишина).
 * Переводим в привычную громкость velocity (127 — громко, 1 — тихо) для MIDI/SoundBank.
 */
export function gemsVolumeToVelocity(volume: number): number {
  const attenuation = clamp(volume, 0, 127);
  return clamp(127 - attenuation, 1, 127);
}

function ensureRange(rom: Buffer, address: number, length: number, label: string): void {
  if (!Number.isInteger(address) || address < 0 || address + length > rom.length) {
    throw new Error(`${label} out of bounds: 0x${address.toString(16).toUpperCase()} (ROM size: ${rom.length})`);
  }
}

export function tempoIncrementFromValue(value: number): number {
  return Math.max(1, Math.floor(((value + 0x28) * 436) / 256));
}

export function tempoEventFromValue(tick: number, value: number): GemsTempoEvent {
  const tempoIncrement = tempoIncrementFromValue(value);
  const bpm = (150 * tempoIncrement) / 256;
  const microsecondsPerQuarter = Math.max(1, Math.round(102_400_000 / tempoIncrement));
  return { tick, value, tempoIncrement, bpm, microsecondsPerQuarter };
}

export function driverTickSeconds(value: number): number {
  return 256 / (GEMS_VBLANK_HZ * tempoIncrementFromValue(value));
}

export function parseGemsSong(rom: Buffer, options: ParseGemsSongOptions): GemsSong {
  const { bankAddress, songId } = options;
  const durationTicks = options.durationTicks ?? DEFAULT_MIDI_DURATION_TICKS;
  const maxSteps = options.maxSteps ?? 500_000;

  if (!Number.isInteger(bankAddress) || bankAddress < 0 || bankAddress >= rom.length) {
    throw new Error(`bankAddress out of bounds: 0x${bankAddress.toString(16)} (ROM size: ${rom.length})`);
  }
  if (!Number.isInteger(songId) || songId < 0) {
    throw new Error(`songId must be a non-negative integer (got ${String(songId)})`);
  }
  if (!Number.isInteger(durationTicks) || durationTicks < 1 || durationTicks > 1_000_000) {
    throw new Error(`durationTicks must be an integer in 1..1000000 (got ${String(durationTicks)})`);
  }
  if (!Number.isInteger(maxSteps) || maxSteps < 100) {
    throw new Error(`maxSteps must be an integer >= 100 (got ${String(maxSteps)})`);
  }

  const tableOffset = bankAddress + songId * 2;
  ensureRange(rom, tableOffset, 2, `song table entry ${songId}`);
  const headerOffset = rom.readUInt16LE(tableOffset);
  const headerAddress = bankAddress + headerOffset;
  ensureRange(rom, headerAddress, 1, `song ${songId} header`);
  const trackCount = rom[headerAddress];
  if (trackCount === 0) {
    throw new Error(`song ${songId} is empty (track count 0 at ${hexAddress(headerAddress)})`);
  }
  if (trackCount > GEMS_MAX_TRACKS) {
    throw new Error(
      `song ${songId} has invalid track count ${trackCount} at ${hexAddress(headerAddress)} (max ${GEMS_MAX_TRACKS})`,
    );
  }
  ensureRange(rom, headerAddress + 1, trackCount * 2, `song ${songId} track table`);

  const trackAddresses: number[] = [];
  for (let i = 0; i < trackCount; i++) {
    const offset = rom.readUInt16LE(headerAddress + 1 + i * 2);
    const trackAddress = bankAddress + offset;
    if (trackAddress < 0 || trackAddress >= rom.length) {
      throw new Error(
        `song ${songId} track ${i} address out of bounds: ${hexAddress(trackAddress)} (ROM size: ${rom.length})`,
      );
    }
    trackAddresses.push(trackAddress);
  }

  const sharedTable = new Uint8Array(256);

  interface TrackState {
    index: number;
    startAddress: number;
    pos: number;
    time: number;
    delay: number;
    gate: number;
    instrument: number | null;
    channelVolume: number;
    steps: number;
    stoppedAtTick?: number;
    usesFrameClock: boolean;
    done: boolean;
    loops: Array<{ count: number; pos: number }>;
    rawNotes: RawNote[];
    programChanges: GemsProgramChange[];
    tempoEvents: RawTempoEvent[];
    globalVolumeEvents: RawGlobalVolumeEvent[];
  }

  const states: TrackState[] = trackAddresses.map((address, index) => ({
    index,
    startAddress: address,
    pos: address,
    time: 0,
    delay: 0,
    gate: 0,
    instrument: null,
    channelVolume: 0,
    steps: 0,
    usesFrameClock: false,
    done: false,
    loops: [],
    rawNotes: [],
    programChanges: [],
    tempoEvents: [],
    globalVolumeEvents: [],
  }));

  const readByte = (state: TrackState): number => {
    if (state.pos < 0 || state.pos >= rom.length) {
      throw new Error(
        `song ${songId} track ${state.index} pointer out of bounds: ${hexAddress(state.pos)} (ROM size: ${rom.length})`,
      );
    }
    const byte = rom[state.pos];
    state.pos += 1;
    return byte;
  };

  const processToken = (state: TrackState): void => {
    state.steps += 1;
    if (state.steps > maxSteps) {
      throw new Error(
        `song ${songId} track ${state.index} exceeded maxSteps=${maxSteps} (possible zero-delay loop) at tick ${state.time}`,
      );
    }

    const token = readByte(state);

    if (token < 0x60) {
      const noteLength = state.gate > 0 ? state.gate : state.delay > 0 ? state.delay : 1;
      state.rawNotes.push({
        startTick: state.time,
        endTick: state.time + noteLength,
        pitch: token + GEMS_NOTE_PITCH_OFFSET,
        channelVolume: state.channelVolume,
        instrument: state.instrument,
      });
      state.time += state.delay;
      return;
    }

    if (token < 0x80) {
      const command = token - 0x60;
      switch (command) {
        case 0: // stop track
          state.stoppedAtTick = state.time;
          state.time = durationTicks;
          state.done = true;
          return;
        case 1: {
          const value = readByte(state);
          state.instrument = value;
          state.programChanges.push({ tick: state.time, instrument: value });
          state.time += state.delay;
          return;
        }
        case 2: // effect/sfx trigger (0x62)
        case 6: // flag bit6 (0x66)
        case 7: // flag bit7 (0x67)
        case 9: // channel mute/unmute (0x69)
        case 10: // channel control (0x6a)
        case 11: // song load/change trigger (0x6b)
        case 14: // instrument-specific byte (0x6e)
          readByte(state);
          state.time += state.delay;
          return;
        case 3: // wait current delay (0x63)
          state.time += state.delay;
          return;
        case 4: {
          const count = readByte(state);
          state.loops.push({ count, pos: state.pos });
          return; // immediate
        }
        case 5: {
          const entry = state.loops[state.loops.length - 1];
          if (!entry) {
            state.time += state.delay;
            return;
          }
          if (entry.count === 0x7f) {
            state.pos = entry.pos;
            return; // immediate infinite loop
          }
          entry.count -= 1;
          if (entry.count <= 0) {
            state.loops.pop();
            return;
          }
          state.pos = entry.pos;
          return;
        }
        case 8: {
          const value = readByte(state);
          state.tempoEvents.push({ tick: state.time, value });
          state.time += state.delay;
          return;
        }
        case 12: // pitch slide / envelope parameter pair (0x6c)
          readByte(state);
          readByte(state);
          state.time += state.delay;
          return;
        case 13: // 60Hz effect clock flag (0x6d)
          state.usesFrameClock = true;
          state.time += state.delay;
          return;
        case 15: {
          const lo = readByte(state);
          const hi = readByte(state);
          const signed = (lo | (hi << 8)) << 16 >> 16;
          state.pos += signed;
          return; // immediate relative jump
        }
        case 16: {
          const index = readByte(state);
          const value = readByte(state);
          sharedTable[index & 0xff] = value & 0xff;
          state.time += state.delay;
          return;
        }
        case 17: {
          const index = readByte(state);
          const op = readByte(state);
          const value = readByte(state);
          const jumpOffset = readByte(state);
          const current = sharedTable[index & 0xff];
          let take: boolean;
          switch (op) {
            case 1:
              take = value === current;
              break;
            case 2:
              take = value >= current;
              break;
            case 3:
              take = value > current;
              break;
            case 4:
              take = value <= current;
              break;
            case 5:
              take = value < current;
              break;
            case 6:
              take = value !== current;
              break;
            default:
              take = false;
          }
          if (take) state.pos += jumpOffset;
          return; // immediate
        }
        case 18: {
          const selector = readByte(state);
          const value = readByte(state);
          if (selector === 4) {
            state.globalVolumeEvents.push({ tick: state.time, value });
          } else if (selector === 5) {
            state.channelVolume = value;
          }
          state.time += state.delay;
          return;
        }
        default:
          // 0x73..0x7f: драйвер переходит к чтению следующего события без задержки.
          return;
      }
    }

    if (token < 0xc0) {
      // Gate duration VLQ: старт и продолжения в 0x80..0xBF, 6 бит на байт.
      let value = token & 0x3f;
      while (state.pos < rom.length && rom[state.pos] >= 0x80 && rom[state.pos] <= 0xbf) {
        const next = readByte(state);
        value = value * 64 + (next & 0x3f);
      }
      state.gate = value;
      return;
    }

    // Event delay VLQ: старт и продолжения в 0xC0..0xFF, 6 бит на байт.
    let value = token & 0x3f;
    while (state.pos < rom.length && rom[state.pos] >= 0xc0 && rom[state.pos] <= 0xff) {
      const next = readByte(state);
      value = value * 64 + (next & 0x3f);
    }
    state.delay = value;
  };

  // Тиковый планировщик: драйвер обрабатывает треки по очереди (track 0, track 1, ...)
  // на каждом музыкальном тике, поэтому общая таблица sharedTable (0x70/0x71)
  // должна видеть записи в хронологическом порядке, а не целиком по одному треку.
  while (true) {
    let currentTick = Infinity;
    for (const state of states) {
      if (state.done) continue;
      if (state.time < durationTicks && state.time < currentTick) currentTick = state.time;
    }
    if (!Number.isFinite(currentTick)) break;

    for (const state of states) {
      if (state.done || state.time !== currentTick) continue;
      while (!state.done && state.time === currentTick && state.time < durationTicks) {
        processToken(state);
      }
    }
  }

  const internalTracks: ParsedTrackInternal[] = states.map((state) => ({
    index: state.index,
    startAddress: state.startAddress,
    rawNotes: state.rawNotes,
    programChanges: state.programChanges,
    tempoEvents: state.tempoEvents,
    globalVolumeEvents: state.globalVolumeEvents,
    stoppedAtTick: state.stoppedAtTick,
    usesFrameClock: state.usesFrameClock,
  }));

  // Общий глобальный тайминг (команда 0x68) — последняя запись на том же тике
  // в порядке обработки треков драйвером (track 0, track 1, ...).
  const tempoByTick = new Map<number, number>();
  for (const track of internalTracks) {
    for (const event of track.tempoEvents) {
      if (event.tick < durationTicks) tempoByTick.set(event.tick, event.value);
    }
  }
  if (!tempoByTick.has(0)) tempoByTick.set(0, GEMS_DEFAULT_TEMPO_VALUE);
  const tempoEvents: GemsTempoEvent[] = [];
  let lastTempoValue: number | undefined;
  for (const tick of [...tempoByTick.keys()].sort((a, b) => a - b)) {
    const value = tempoByTick.get(tick)!;
    if (lastTempoValue !== undefined && value === lastTempoValue) continue;
    tempoEvents.push(tempoEventFromValue(tick, value));
    lastTempoValue = value;
  }

  let durationSeconds = 0;
  for (let i = 0; i < tempoEvents.length; i++) {
    const current = tempoEvents[i];
    const nextTick = i + 1 < tempoEvents.length ? tempoEvents[i + 1].tick : durationTicks;
    const span = Math.min(nextTick, durationTicks) - current.tick;
    if (span > 0) {
      durationSeconds += span * (256 / (GEMS_VBLANK_HZ * current.tempoIncrement));
    }
  }
  durationSeconds = Math.round(durationSeconds * 1000) / 1000;

  // Глобальная громкость (команда 0x72 04 XX) — также общая для всех треков.
  const globalVolumeByTick = new Map<number, number>();
  for (const track of internalTracks) {
    for (const event of track.globalVolumeEvents) {
      if (event.tick <= durationTicks) globalVolumeByTick.set(event.tick, event.value);
    }
  }
  const globalVolumeTicks = [...globalVolumeByTick.keys()].sort((a, b) => a - b);
  const globalVolumeAt = (tick: number): number => {
    let value = GEMS_DEFAULT_GLOBAL_VOLUME;
    for (const eventTick of globalVolumeTicks) {
      if (eventTick > tick) break;
      value = globalVolumeByTick.get(eventTick)!;
    }
    return value;
  };

  const tracks: GemsTrack[] = internalTracks.map((track) => {
    const notes: GemsNote[] = track.rawNotes.map((note) => ({
      startTick: note.startTick,
      endTick: note.endTick,
      pitch: clamp(note.pitch, 0, 127),
      // GEMS 0x72 04/05 задаёт затухание (0 — громче всего, 127 — тише всего);
      // MIDI/SoundBank velocity растёт с громкостью.
      velocity: gemsVolumeToVelocity(note.channelVolume + globalVolumeAt(note.startTick)),
      instrument: note.instrument,
    }));
    return {
      index: track.index,
      startAddress: track.startAddress,
      startAddressHex: hexAddress(track.startAddress),
      notes,
      programChanges: track.programChanges,
      stoppedAtTick: track.stoppedAtTick,
      usesFrameClock: track.usesFrameClock,
    };
  });

  const noteCount = tracks.reduce((sum, track) => sum + track.notes.length, 0);

  return {
    bankAddress,
    bankAddressHex: hexAddress(bankAddress),
    songId,
    headerAddress,
    headerAddressHex: hexAddress(headerAddress),
    trackCount,
    durationTicks,
    durationSeconds,
    tracks,
    tempoEvents,
    noteCount,
  };
}

/**
 * Проверяет содержательность распарсенной песни (защита от «мусорного» банка,
 * который технически парсится без исключений, но не является осмысленной песней).
 */
export function assertMeaningfulGemsSong(song: GemsSong): void {
  if (song.noteCount === 0) {
    throw new Error("song contains no notes");
  }
  for (const track of song.tracks) {
    for (const note of track.notes) {
      if (!Number.isFinite(note.startTick) || !Number.isFinite(note.endTick) || note.endTick <= note.startTick) {
        throw new Error(`track ${track.index} has a note with invalid duration at tick ${note.startTick}`);
      }
      if (note.pitch < 0 || note.pitch > 127) {
        throw new Error(`track ${track.index} has out-of-range pitch ${note.pitch} at tick ${note.startTick}`);
      }
      if (note.velocity < 1 || note.velocity > 127) {
        throw new Error(`track ${track.index} has out-of-range velocity ${note.velocity} at tick ${note.startTick}`);
      }
    }
  }

  // Осмысленный трек либо завершается командой 0x60 (stoppedAtTick), либо
  // реально играет до конца запрошенного окна extraction.
  const hasCleanStop = song.tracks.some((track) => track.stoppedAtTick !== undefined);
  const reachesEnd = song.tracks.some((track) => {
    const last = track.notes[track.notes.length - 1];
    return last !== undefined && last.endTick >= song.durationTicks;
  });
  if (!hasCleanStop && !reachesEnd) {
    throw new Error("song has no track that stops cleanly or reaches the extraction end");
  }
}

function encodeVlq(value: number): number[] {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`VLQ value must be a non-negative integer (got ${value})`);
  }
  const bytes = [value & 0x7f];
  let remaining = Math.floor(value / 128);
  while (remaining > 0) {
    bytes.unshift((remaining & 0x7f) | 0x80);
    remaining = Math.floor(remaining / 128);
  }
  return bytes;
}

interface RawMidiEvent {
  tick: number;
  priority: number;
  order: number;
  bytes: number[];
}

function metaTextEvent(type: number, text: string): number[] {
  const bytes = [...Buffer.from(text, "utf8")];
  return [0xff, type, ...encodeVlq(bytes.length), ...bytes];
}

function encodeTrackChunk(events: RawMidiEvent[], endTick?: number): Buffer {
  const sorted = [...events].sort((a, b) => a.tick - b.tick || a.priority - b.priority || a.order - b.order);
  const data: number[] = [];
  let previousTick = 0;
  for (const event of sorted) {
    if (event.tick < previousTick) {
      throw new Error(`MIDI events are not sorted: ${event.tick} < ${previousTick}`);
    }
    data.push(...encodeVlq(event.tick - previousTick), ...event.bytes);
    previousTick = event.tick;
  }
  const finalTick = endTick === undefined ? previousTick : Math.max(previousTick, endTick);
  if (finalTick > previousTick) {
    data.push(...encodeVlq(finalTick - previousTick));
  } else {
    data.push(0);
  }
  data.push(0xff, 0x2f, 0x00);

  const chunk = Buffer.alloc(8 + data.length);
  chunk.write("MTrk", 0, "ascii");
  chunk.writeUInt32BE(data.length, 4);
  for (let i = 0; i < data.length; i++) chunk[8 + i] = data[i];
  return chunk;
}

export function buildMidiFromGemsSong(song: GemsSong, options: BuildGemsMidiOptions = {}): Buffer {
  const frameClockTrack = song.tracks.find((track) => track.usesFrameClock);
  if (frameClockTrack) {
    throw new Error(
      `MIDI conversion does not support 60Hz effect-clock track ${frameClockTrack.index} (command 0x6d)`,
    );
  }

  const ticksPerDriverTick = MIDI_TICKS_PER_DRIVER_TICK;
  const toMidiTick = (driverTick: number): number => driverTick * ticksPerDriverTick;
  const endTick = toMidiTick(song.durationTicks);

  const conductorEvents: RawMidiEvent[] = [];
  let order = 0;
  const push = (events: RawMidiEvent[], tick: number, priority: number, bytes: number[]): void => {
    events.push({ tick, priority, order: order++, bytes });
  };

  const title = options.title && options.title.length > 0 ? options.title : `Dune GEMS song ${song.songId}`;
  push(conductorEvents, 0, 0, metaTextEvent(0x03, title));
  push(conductorEvents, 0, 1, [0xff, 0x58, 0x04, 0x04, 0x02, 0x18, 0x08]); // 4/4
  for (const tempo of song.tempoEvents) {
    const us = clamp(Math.round(tempo.microsecondsPerQuarter), 1, 0xffffff);
    push(conductorEvents, toMidiTick(tempo.tick), 2, [0xff, 0x51, 0x03, (us >> 16) & 0xff, (us >> 8) & 0xff, us & 0xff]);
  }

  const chunks: Buffer[] = [encodeTrackChunk(conductorEvents, endTick)];

  // Каналы уникальны для любого числа треков до GEMS_MAX_TRACKS (16).
  // До 15 треков пропускаем канал 10 (индекс 9, percussion); при 16 треках
  // занимаем все 16 MIDI-каналов, чтобы не смешивать треки 14 и 15.
  const useAllChannels = song.tracks.length >= GEMS_MAX_TRACKS;
  const channelByTrackIndex = new Map<number, number>();
  for (const track of song.tracks) {
    const channel = useAllChannels
      ? track.index % 16
      : track.index < 9
        ? track.index
        : (track.index + 1) % 16;
    channelByTrackIndex.set(track.index, channel);
  }

  for (const track of song.tracks) {
    const channel = channelByTrackIndex.get(track.index)!;
    const events: RawMidiEvent[] = [];
    push(events, 0, 0, metaTextEvent(0x03, `Track ${track.index}`));

    // Program changes: на одном тике побеждает последняя команда.
    const programsByTick = new Map<number, number>();
    for (const change of track.programChanges) {
      if (change.tick < song.durationTicks) programsByTick.set(change.tick, change.instrument);
    }
    for (const tick of [...programsByTick.keys()].sort((a, b) => a - b)) {
      const instrument = clamp(programsByTick.get(tick)!, 0, 127);
      push(events, toMidiTick(tick), 1, [0xc0 | channel, instrument]);
    }

    for (const note of track.notes) {
      if (note.startTick >= song.durationTicks) continue;
      const startTick = Math.max(0, note.startTick);
      let noteEnd = Math.min(note.endTick, song.durationTicks);
      if (noteEnd <= startTick) noteEnd = Math.min(song.durationTicks, startTick + 1);
      const pitch = clamp(Math.round(note.pitch), 0, 127);
      const velocity = clamp(Math.round(note.velocity), 1, 127);
      push(events, toMidiTick(startTick), 2, [0x90 | channel, pitch, velocity]);
      push(events, toMidiTick(noteEnd), 0, [0x80 | channel, pitch, 0]);
    }

    // Начальный program change, если нота ссылается на инструмент без явной команды 0x61.
    const firstNote = track.notes.find((note) => note.startTick < song.durationTicks);
    if (firstNote && firstNote.instrument !== null && programsByTick.size === 0) {
      push(events, toMidiTick(Math.max(0, firstNote.startTick)), 1, [0xc0 | channel, clamp(firstNote.instrument, 0, 127)]);
    }

    chunks.push(encodeTrackChunk(events));
  }

  const header = Buffer.alloc(14);
  header.write("MThd", 0, "ascii");
  header.writeUInt32BE(6, 4);
  header.writeUInt16BE(1, 8); // format 1
  header.writeUInt16BE(chunks.length, 10);
  header.writeUInt16BE(MIDI_PPQ, 12);
  return Buffer.concat([header, ...chunks]);
}

export interface GemsMidiResult {
  midi: Buffer;
  song: GemsSong;
}

export function convertGemsSongToMidi(
  rom: Buffer,
  options: ParseGemsSongOptions & BuildGemsMidiOptions,
): GemsMidiResult {
  const song = parseGemsSong(rom, options);
  const midi = buildMidiFromGemsSong(song, { title: options.title });
  return { midi, song };
}


/** Этап 7.4: детализированные события песни (для SoundBank/синтезатора). */
export interface GemsDetailedNote {
  track: number;
  startTick: number;
  endTick: number;
  pitch: number;
  velocity: number;
  instrument: number | null;
  pan: number;
  frameClock: boolean;
}

export interface GemsDetailedEffect {
  tick: number;
  /** Байт команды GEMS (0x62..0x72), включая управляющие/выразительные команды. */
  command: number;
  args: number[];
}

export interface GemsDetailedTrack {
  index: number;
  startAddress: number;
  startAddressHex: string;
  notes: GemsDetailedNote[];
  programChanges: GemsProgramChange[];
  sfxTriggers: Array<{ tick: number; value: number }>;
  /** Управляющие/выразительные команды (0x66/0x67/0x69/0x6B/0x6C/0x6E, 0x72 selector 0..3 и др.). */
  effects: GemsDetailedEffect[];
  /** Первый бесконечный цикл (0x64 0x7F ... 0x65) в тиках драйвера. */
  loopStartTick?: number;
  loopEndTick?: number;
  stoppedAtTick?: number;
  usesFrameClock: boolean;
}

export interface GemsDetailedSong {
  bankAddress: number;
  bankAddressHex: string;
  songId: number;
  headerAddress: number;
  headerAddressHex: string;
  trackCount: number;
  durationTicks: number;
  frameClock: boolean;
  tracks: GemsDetailedTrack[];
  tempoEvents: GemsTempoEvent[];
  /** Общий регион бесконечного цикла (если все зацикленные треки согласованы). */
  loopStartTick?: number;
  loopEndTick?: number;
  noteCount: number;
}

/**
 * Расширенный парсер GEMS-песни: сохраняет pan, SFX-триггеры (0x62),
 * frame-clock (0x6D) и сырые тики нот. MIDI-экспорт по-прежнему использует parseGemsSong.
 */
export function parseGemsSongDetailed(rom: Buffer, options: ParseGemsSongOptions): GemsDetailedSong {
  const { bankAddress, songId } = options;
  const durationTicks = options.durationTicks ?? DEFAULT_MIDI_DURATION_TICKS;
  const maxSteps = options.maxSteps ?? 500_000;

  if (!Number.isInteger(bankAddress) || bankAddress < 0 || bankAddress >= rom.length) {
    throw new Error(`bankAddress out of bounds: 0x${bankAddress.toString(16)} (ROM size: ${rom.length})`);
  }
  if (!Number.isInteger(songId) || songId < 0) {
    throw new Error(`songId must be a non-negative integer (got ${String(songId)})`);
  }
  if (!Number.isInteger(durationTicks) || durationTicks < 1 || durationTicks > 1_000_000) {
    throw new Error(`durationTicks must be an integer in 1..1000000 (got ${String(durationTicks)})`);
  }
  if (!Number.isInteger(maxSteps) || maxSteps < 100) {
    throw new Error(`maxSteps must be an integer >= 100 (got ${String(maxSteps)})`);
  }

  const tableOffset = bankAddress + songId * 2;
  ensureRange(rom, tableOffset, 2, `song table entry ${songId}`);
  const headerOffset = rom.readUInt16LE(tableOffset);
  const headerAddress = bankAddress + headerOffset;
  ensureRange(rom, headerAddress, 1, `song ${songId} header`);
  const trackCount = rom[headerAddress];
  if (trackCount === 0) {
    throw new Error(`song ${songId} is empty (track count 0 at ${hexAddress(headerAddress)})`);
  }
  if (trackCount > GEMS_MAX_TRACKS) {
    throw new Error(
      `song ${songId} has invalid track count ${trackCount} at ${hexAddress(headerAddress)} (max ${GEMS_MAX_TRACKS})`,
    );
  }
  ensureRange(rom, headerAddress + 1, trackCount * 2, `song ${songId} track table`);
  const trackAddresses: number[] = [];
  for (let i = 0; i < trackCount; i++) {
    const offset = rom.readUInt16LE(headerAddress + 1 + i * 2);
    const trackAddress = bankAddress + offset;
    if (trackAddress < 0 || trackAddress >= rom.length) {
      throw new Error(
        `song ${songId} track ${i} address out of bounds: ${hexAddress(trackAddress)} (ROM size: ${rom.length})`,
      );
    }
    trackAddresses.push(trackAddress);
  }

  const sharedTable = new Uint8Array(256);
  interface DetailedTrackState {
    index: number;
    startAddress: number;
    pos: number;
    time: number;
    delay: number;
    gate: number;
    instrument: number | null;
    channelVolume: number;
    pan: number;
    steps: number;
    stoppedAtTick?: number;
    usesFrameClock: boolean;
    done: boolean;
    loops: Array<{
      count: number;
      pos: number;
      startTick: number;
      loopStartTick?: number;
      loopEndTick?: number;
    }>;
    rawNotes: Array<Omit<GemsDetailedNote, "velocity" | "frameClock"> & { channelVolume: number }>;
    programChanges: GemsProgramChange[];
    sfxTriggers: Array<{ tick: number; value: number }>;
    effects: GemsDetailedEffect[];
    loopStartTick?: number;
    loopEndTick?: number;
    tempoEvents: Array<{ tick: number; value: number }>;
    globalVolumeEvents: Array<{ tick: number; value: number }>;
  }
  const states: DetailedTrackState[] = trackAddresses.map((address, index) => ({
    index,
    startAddress: address,
    pos: address,
    time: 0,
    delay: 0,
    gate: 0,
    instrument: null,
    channelVolume: 0,
    pan: 0x40,
    steps: 0,
    usesFrameClock: false,
    done: false,
    loops: [],
    rawNotes: [],
    programChanges: [],
    sfxTriggers: [],
    effects: [],
    tempoEvents: [],
    globalVolumeEvents: [],
  }));

  const readByte = (state: DetailedTrackState): number => {
    if (state.pos < 0 || state.pos >= rom.length) {
      throw new Error(
        `song ${songId} track ${state.index} pointer out of bounds: ${hexAddress(state.pos)} (ROM size: ${rom.length})`,
      );
    }
    const byte = rom[state.pos];
    state.pos += 1;
    return byte;
  };

  const processToken = (state: DetailedTrackState): void => {
    state.steps += 1;
    if (state.steps > maxSteps) {
      throw new Error(
        `song ${songId} track ${state.index} exceeded maxSteps=${maxSteps} (possible zero-delay loop) at tick ${state.time}`,
      );
    }
    const token = readByte(state);
    if (token < 0x60) {
      const noteLength = state.gate > 0 ? state.gate : state.delay > 0 ? state.delay : 1;
      state.rawNotes.push({
        track: state.index,
        startTick: state.time,
        endTick: state.time + noteLength,
        pitch: clamp(token + GEMS_NOTE_PITCH_OFFSET, 0, 127),
        instrument: state.instrument,
        pan: state.pan,
        channelVolume: state.channelVolume,
      });
      state.time += state.delay;
      return;
    }
    if (token < 0x80) {
      const command = token - 0x60;
      switch (command) {
        case 0:
          state.stoppedAtTick = state.time;
          state.time = durationTicks;
          state.done = true;
          return;
        case 1: {
          const value = readByte(state);
          state.instrument = value;
          state.programChanges.push({ tick: state.time, instrument: value });
          state.time += state.delay;
          return;
        }
        case 2: {
          const value = readByte(state);
          state.sfxTriggers.push({ tick: state.time, value });
          state.time += state.delay;
          return;
        }
        case 10: {
          const value = readByte(state);
          state.pan = value;
          state.time += state.delay;
          return;
        }
        case 6:
        case 7:
        case 9:
        case 11:
        case 14: {
          const value = readByte(state);
          // Управляющие команды не теряем молча: сохраняем сырые события для SoundBank.
          state.effects.push({ tick: state.time, command: 0x60 + command, args: [value] });
          state.time += state.delay;
          return;
        }
        case 3:
          state.time += state.delay;
          return;
        case 4: {
          const count = readByte(state);
          state.loops.push({ count, pos: state.pos, startTick: state.time });
          return;
        }
        case 5: {
          const entry = state.loops[state.loops.length - 1];
          if (!entry) {
            state.time += state.delay;
            return;
          }
          if (entry.count === 0x7f) {
            if (entry.loopStartTick === undefined) {
              entry.loopStartTick = entry.startTick;
              entry.loopEndTick = state.time;
              if (state.loopStartTick === undefined) {
                state.loopStartTick = entry.loopStartTick;
                state.loopEndTick = entry.loopEndTick;
              }
            }
            state.pos = entry.pos;
            return;
          }
          entry.count -= 1;
          if (entry.count <= 0) {
            state.loops.pop();
            return;
          }
          state.pos = entry.pos;
          return;
        }
        case 8: {
          const value = readByte(state);
          state.tempoEvents.push({ tick: state.time, value });
          state.time += state.delay;
          return;
        }
        case 12: {
          const first = readByte(state);
          const second = readByte(state);
          state.effects.push({ tick: state.time, command: 0x6c, args: [first, second] });
          state.time += state.delay;
          return;
        }
        case 13:
          state.usesFrameClock = true;
          state.time += state.delay;
          return;
        case 15: {
          const lo = readByte(state);
          const hi = readByte(state);
          const signed = (lo | (hi << 8)) << 16 >> 16;
          state.pos += signed;
          return;
        }
        case 16: {
          const index = readByte(state);
          const value = readByte(state);
          sharedTable[index & 0xff] = value & 0xff;
          state.time += state.delay;
          return;
        }
        case 17: {
          const index = readByte(state);
          const op = readByte(state);
          const value = readByte(state);
          const jumpOffset = readByte(state);
          const current = sharedTable[index & 0xff];
          let take: boolean;
          switch (op) {
            case 1:
              take = value === current;
              break;
            case 2:
              take = value >= current;
              break;
            case 3:
              take = value > current;
              break;
            case 4:
              take = value <= current;
              break;
            case 5:
              take = value < current;
              break;
            case 6:
              take = value !== current;
              break;
            default:
              take = false;
          }
          if (take) state.pos += jumpOffset;
          return;
        }
        case 18: {
          const selector = readByte(state);
          const value = readByte(state);
          if (selector === 4) {
            state.globalVolumeEvents.push({ tick: state.time, value });
          } else if (selector === 5) {
            state.channelVolume = value;
          } else {
            state.effects.push({ tick: state.time, command: 0x72, args: [selector, value] });
          }
          state.time += state.delay;
          return;
        }
        default:
          state.effects.push({ tick: state.time, command: token, args: [] });
          return;
      }
    }
    if (token < 0xc0) {
      let value = token & 0x3f;
      while (state.pos < rom.length && rom[state.pos] >= 0x80 && rom[state.pos] <= 0xbf) {
        const next = readByte(state);
        value = value * 64 + (next & 0x3f);
      }
      state.gate = value;
      return;
    }
    let value = token & 0x3f;
    while (state.pos < rom.length && rom[state.pos] >= 0xc0 && rom[state.pos] <= 0xff) {
      const next = readByte(state);
      value = value * 64 + (next & 0x3f);
    }
    state.delay = value;
  };

  while (true) {
    let currentTick = Infinity;
    for (const state of states) {
      if (state.done) continue;
      if (state.time < durationTicks && state.time < currentTick) currentTick = state.time;
    }
    if (!Number.isFinite(currentTick)) break;
    for (const state of states) {
      if (state.done || state.time !== currentTick) continue;
      while (!state.done && state.time === currentTick && state.time < durationTicks) {
        processToken(state);
      }
    }
  }

  const tempoByTick = new Map<number, number>();
  for (const state of states) {
    for (const event of state.tempoEvents) {
      if (event.tick < durationTicks) tempoByTick.set(event.tick, event.value);
    }
  }
  if (!tempoByTick.has(0)) tempoByTick.set(0, GEMS_DEFAULT_TEMPO_VALUE);
  const tempoEvents: GemsTempoEvent[] = [];
  let lastTempoValue: number | undefined;
  for (const tick of [...tempoByTick.keys()].sort((a, b) => a - b)) {
    const value = tempoByTick.get(tick)!;
    if (lastTempoValue !== undefined && value === lastTempoValue) continue;
    tempoEvents.push(tempoEventFromValue(tick, value));
    lastTempoValue = value;
  }

  const globalVolumeByTick = new Map<number, number>();
  for (const state of states) {
    for (const event of state.globalVolumeEvents) {
      if (event.tick <= durationTicks) globalVolumeByTick.set(event.tick, event.value);
    }
  }
  const globalVolumeTicks = [...globalVolumeByTick.keys()].sort((a, b) => a - b);
  const defaultGlobalVolume = options.defaultGlobalVolume ?? GEMS_DEFAULT_GLOBAL_VOLUME;
  const globalVolumeAt = (tick: number): number => {
    let value = defaultGlobalVolume;
    for (const eventTick of globalVolumeTicks) {
      if (eventTick > tick) break;
      value = globalVolumeByTick.get(eventTick)!;
    }
    return value;
  };

  const tracks: GemsDetailedTrack[] = states.map((state) => ({
    index: state.index,
    startAddress: state.startAddress,
    startAddressHex: hexAddress(state.startAddress),
    notes: state.rawNotes.map(({ channelVolume, ...note }) => ({
      ...note,
      // Громкость канала на момент ноты, а не финальная после разбора всего трека.
      // GEMS volume — затухание; velocity в SoundBank растёт с громкостью.
      velocity: gemsVolumeToVelocity(channelVolume + globalVolumeAt(note.startTick)),
      frameClock: state.usesFrameClock,
    })),
    programChanges: state.programChanges,
    sfxTriggers: state.sfxTriggers,
    effects: state.effects,
    loopStartTick: state.loopStartTick,
    loopEndTick: state.loopEndTick,
    stoppedAtTick: state.stoppedAtTick,
    usesFrameClock: state.usesFrameClock,
  }));
  const loopingTracks = tracks.filter(
    (track) =>
      track.loopStartTick !== undefined &&
      track.loopEndTick !== undefined &&
      track.loopEndTick > track.loopStartTick,
  );
  let loopStartTick: number | undefined;
  let loopEndTick: number | undefined;
  if (loopingTracks.length > 0) {
    const start = Math.max(...loopingTracks.map((track) => track.loopStartTick!));
    const end = Math.min(...loopingTracks.map((track) => track.loopEndTick!));
    if (end > start) {
      loopStartTick = start;
      loopEndTick = end;
    }
  }
  const noteCount = tracks.reduce((sum, track) => sum + track.notes.length, 0);
  return {
    bankAddress,
    bankAddressHex: hexAddress(bankAddress),
    songId,
    headerAddress,
    headerAddressHex: hexAddress(headerAddress),
    trackCount,
    durationTicks,
    frameClock: tracks.some((track) => track.usesFrameClock),
    tracks,
    tempoEvents,
    ...(loopStartTick !== undefined && loopEndTick !== undefined ? { loopStartTick, loopEndTick } : {}),
    noteCount,
  };
}

/** Переводит тик драйвера в секунды по карте темпов (60Hz VBLANK). */
export function gemsTickToSeconds(tick: number, tempoEvents: GemsTempoEvent[]): number {
  if (tick <= 0) return 0;
  let seconds = 0;
  let previousTick = 0;
  let increment = tempoIncrementFromValue(GEMS_DEFAULT_TEMPO_VALUE);
  for (const event of tempoEvents) {
    if (event.tick >= tick) break;
    if (event.tick > previousTick) {
      seconds += (event.tick - previousTick) * (256 / (GEMS_VBLANK_HZ * increment));
      previousTick = event.tick;
    }
    increment = event.tempoIncrement;
  }
  if (tick > previousTick) {
    seconds += (tick - previousTick) * (256 / (GEMS_VBLANK_HZ * increment));
  }
  return seconds;
}
