// Этап 12.2: HLE-модель Z80-звукового драйвера для браузерного рантайма.
// Вместо интерпретации Z80-кода ROM драйвер высокоуровнево проигрывает
// извлечённый `SoundBank` (музыка/SFX) и превращает ноты/патчи в регистровые
// команды настоящему железу `GenesisAudioHardware` (YM2612 + SN76489 + DAC).
// Команды привязаны к абсолютным индексам PCM-сэмплов; планирование идёт по
// кадрам (`scheduleFrame`), поэтому звук синхронизирован с кадром и одинаково
// исполняется в AudioWorklet и в Node-тестах.

import {
  DEFAULT_DAC_SAMPLE_RATE,
  type FmPatch,
  type PsgPatch,
  type SoundBank,
  type SoundBankNote,
  type SoundBankPatchSet,
  type SoundBankSong,
  type SoundPatch,
} from "@ai-gen-reverser/contracts/sound-bank.js";
import {
  frameStartSample,
  GENESIS_DEFAULT_AUDIO_SAMPLE_RATE,
  GENESIS_DEFAULT_CYCLES_PER_FRAME,
  type AudioCommand,
} from "./genesis-audio-hardware.js";

const HLE_Z80_FM_CHANNELS = 5; // канал 6 (индекс 5) занят DAC
export const HLE_Z80_DEFAULT_MAX_SFX = 4;
const HLE_PATCH_KIND_FM = "fm";
const PSG_TONE_CHANNELS = 3;
const PSG_NOISE_CHANNEL = 3;

export interface HleZ80SoundDriverOptions {
  sampleRate?: number;
  cyclesPerFrame?: number;
  /** Тактовая частота YM2612 для расчёта FNUM/блока (по умолчанию 7 670 453 Гц). */
  ymClockHz?: number;
  maxSfx?: number;
}

export interface HleZ80SoundDriverState {
  musicSongId: string | null;
  musicLoop: boolean;
  sfxSongIds: string[];
  nextFrame: number;
  activeFmVoices: number;
  activePsgVoices: number;
}

interface ActiveSongInstance {
  serial: number;
  song: SoundBankSong;
  patchSet: SoundBankPatchSet;
  isMusic: boolean;
  loop: boolean;
  startFrame: number;
  startSample: number;
  sortedNotes: SoundBankNote[];
  dacActive: boolean;
}

interface FmVoice {
  channel: number;
  owner: ActiveSongInstance | null;
  track: number;
  endSample: number;
  keyedOff: boolean;
}

interface PsgVoice {
  channel: number;
  owner: ActiveSongInstance | null;
  track: number;
  endSample: number;
  released: boolean;
  envState: 0 | 1 | 2 | 3 | 4;
  volume: number;
  attackStep: number;
  decayTarget: number;
  decayStep: number;
  sustainLevel: number;
  releaseStep: number;
  lastAtten: number;
  startedAtSample: number;
}

interface PendingNoteStart {
  atSample: number;
  endSample: number;
  order: number;
  instance: ActiveSongInstance;
  note: SoundBankNote;
}

interface SongSegment {
  songStart: number;
  songEnd: number;
  shift: number;
}

function hleClamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function hlePitchToFrequency(pitch: number): number {
  return 440 * Math.pow(2, (pitch - 69) / 12);
}

/** Та же поправка TL несущих, что у драйвера Dune GEMS (см. audio-synth). */
function hleGemsCarrierTl(tl: number, velocity: number): number {
  const baseTl = hleClamp(tl, 0, 127);
  const attenuation = hleClamp(127 - hleClamp(velocity, 1, 127), 0, 127);
  return Math.min(127, baseTl + Math.floor((2 * (127 - baseTl) * attenuation) / 256));
}

function hleIsCarrier(algorithm: number, op: number): boolean {
  switch (algorithm & 7) {
    case 0:
    case 1:
    case 2:
    case 3:
      return op === 3;
    case 4:
      return op === 1 || op === 3;
    case 5:
    case 6:
      return op === 1 || op === 2 || op === 3;
    default:
      return true;
  }
}

/** Логический оператор (0..3) → группа регистров YM2612 (S1,S2,S3,S4 = 0,2,1,3). */
const HLE_OP_TO_REGISTER_GROUP = [0, 2, 1, 3];

function hleChannelPortAndLow(channel: number): { port: 0 | 1; low: number } {
  if (channel < 3) return { port: 0, low: channel };
  return { port: 1, low: channel - 3 };
}

function hleChannelKeyCode(channel: number): number {
  // Регистр 0x28: коды 0,1,2 = каналы 1..3; 4,5,6 = каналы 4..6 (код 3 пропущен).
  return channel < 3 ? channel : channel + 1;
}

/** FNUM/BLOCK YM2612 для MIDI-ноты (частота = fnum * 2^block * clock / (144 * 2^21)). */
export function hleYmFrequencyToFnumBlock(
  pitch: number,
  clockHz = 7670453,
): { fnum: number; block: number } {
  const frequency = hlePitchToFrequency(pitch);
  let fnum = (frequency * 144 * 2 ** 21) / clockHz;
  let block = 0;
  while (fnum > 2047 && block < 7) {
    fnum /= 2;
    block++;
  }
  while (fnum < 512 && block > 0) {
    fnum *= 2;
    block--;
  }
  return {
    fnum: hleClamp(Math.round(fnum), 1, 2047),
    block: hleClamp(block, 0, 7),
  };
}

function buildSongSegments(
  song: SoundBankSong,
  loop: boolean,
  t0: number,
  t1: number,
): SongSegment[] {
  const segments: SongSegment[] = [];
  if (t1 <= 0) return segments;
  const duration = song.durationSeconds;
  const hasLoop =
    loop &&
    song.loopStartSeconds !== undefined &&
    song.loopEndSeconds !== undefined &&
    song.loopEndSeconds > song.loopStartSeconds;
  if (!hasLoop) {
    if (t0 < duration) segments.push({ songStart: 0, songEnd: duration, shift: 0 });
    return segments;
  }
  const loopStart = hleClamp(song.loopStartSeconds as number, 0, duration);
  const loopEnd = hleClamp(song.loopEndSeconds as number, loopStart, duration);
  const loopLength = loopEnd - loopStart;
  if (loopLength <= 1e-9) {
    if (t0 < duration) segments.push({ songStart: 0, songEnd: duration, shift: 0 });
    return segments;
  }
  if (loopStart > 0 && t0 < loopStart && t1 > 0) {
    segments.push({ songStart: 0, songEnd: loopStart, shift: 0 });
  }
  let k = Math.max(0, Math.floor((t0 - loopStart) / loopLength));
  for (let guard = 0; guard < 100000; guard++, k++) {
    const shift = k * loopLength;
    const elapsedStart = shift + loopStart;
    if (elapsedStart >= t1) break;
    const elapsedEnd = shift + loopEnd;
    if (elapsedEnd <= t0) continue;
    segments.push({ songStart: loopStart, songEnd: loopEnd, shift });
  }
  return segments;
}

function lowerBoundNote(notes: SoundBankNote[], timeSeconds: number): number {
  let low = 0;
  let high = notes.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if ((notes[mid].startSeconds ?? 0) < timeSeconds) low = mid + 1;
    else high = mid;
  }
  return low;
}

function psgToneBytes(channel: number, period: number): [number, number] {
  const p = hleClamp(Math.round(period), 1, 1023);
  return [0x80 | ((channel & 3) << 5) | (p & 0x0f), (p >> 4) & 0x3f];
}

function psgVolumeByte(channel: number, volume: number): number {
  return 0x80 | ((channel & 3) << 5) | 0x10 | (hleClamp(Math.round(volume), 0, 15) & 0x0f);
}

function psgNoiseByte(control: number): number {
  return 0x80 | (3 << 5) | (control & 0x07);
}

function createFmVoice(channel: number): FmVoice {
  return { channel, owner: null, track: 0, endSample: 0, keyedOff: true };
}

function createPsgVoice(channel: number): PsgVoice {
  return {
    channel,
    owner: null,
    track: 0,
    endSample: 0,
    released: true,
    envState: 0,
    volume: 0xff,
    attackStep: 0xff,
    decayTarget: 0xf0,
    decayStep: 5,
    sustainLevel: 0x70,
    releaseStep: 5,
    lastAtten: 15,
    startedAtSample: 0,
  };
}

/**
 * HLE Z80-драйвер: одна музыка + несколько SFX, ноты `SoundBank` → регистровые
 * команды YM2612 (FM/DAC) и SN76489 (PSG); планирование по кадрам.
 */
export class HleZ80SoundDriver {
  readonly bank: SoundBank;
  readonly sampleRate: number;
  readonly cyclesPerFrame: number;
  readonly ymClockHz: number;
  readonly maxSfx: number;

  private nextFrame = 0;
  private nextSerial = 1;
  private nextNoteOrder = 1;
  private instances: ActiveSongInstance[] = [];
  private readonly fmVoices: FmVoice[] = Array.from({ length: HLE_Z80_FM_CHANNELS }, (_, ch) =>
    createFmVoice(ch),
  );
  private readonly psgVoices: PsgVoice[] = [0, 1, 2, 3].map((ch) => createPsgVoice(ch));
  private pendingCommands: AudioCommand[] = [];
  private activeDacOwner: ActiveSongInstance | null = null;
  private readonly patchSets = new Map<string, SoundBankPatchSet>();

  constructor(bank: SoundBank, options: HleZ80SoundDriverOptions = {}) {
    this.bank = bank;
    const sampleRate = options.sampleRate ?? GENESIS_DEFAULT_AUDIO_SAMPLE_RATE;
    if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
      throw new Error("sampleRate must be a positive number");
    }
    this.sampleRate = sampleRate;
    const cpf = options.cyclesPerFrame ?? GENESIS_DEFAULT_CYCLES_PER_FRAME;
    if (!Number.isInteger(cpf) || cpf < 1) {
      throw new Error("cyclesPerFrame must be a positive integer");
    }
    this.cyclesPerFrame = cpf;
    this.ymClockHz = options.ymClockHz ?? 7670453;
    if (!Number.isFinite(this.ymClockHz) || this.ymClockHz <= 0) {
      throw new Error("ymClockHz must be a positive number");
    }
    const maxSfx = options.maxSfx ?? HLE_Z80_DEFAULT_MAX_SFX;
    if (!Number.isInteger(maxSfx) || maxSfx < 1) {
      throw new Error("maxSfx must be a positive integer");
    }
    this.maxSfx = maxSfx;
    for (const patchSet of bank.patchSets) this.patchSets.set(patchSet.id, patchSet);
  }

  state(): HleZ80SoundDriverState {
    const music = this.instances.find((instance) => instance.isMusic) ?? null;
    return {
      musicSongId: music?.song.id ?? null,
      musicLoop: music?.loop ?? false,
      sfxSongIds: this.instances.filter((instance) => !instance.isMusic).map((instance) => instance.song.id),
      nextFrame: this.nextFrame,
      activeFmVoices: this.fmVoices.filter((voice) => voice.owner !== null && !voice.keyedOff).length,
      activePsgVoices: this.psgVoices.filter((voice) => voice.owner !== null && voice.envState !== 0).length,
    };
  }

  reset(): void {
    this.instances = [];
    this.pendingCommands = [];
    this.activeDacOwner = null;
    this.nextFrame = 0;
    this.nextSerial = 1;
    this.nextNoteOrder = 1;
    this.fmVoices.forEach((voice) => {
      voice.owner = null;
      voice.endSample = 0;
      voice.keyedOff = true;
    });
    this.psgVoices.forEach((voice) => {
      voice.owner = null;
      voice.endSample = 0;
      voice.released = true;
      voice.envState = 0;
      voice.volume = 0xff;
      voice.lastAtten = 15;
    });
  }

  playMusic(songId: string, options: { loop?: boolean; restart?: boolean } = {}): boolean {
    const song = this.findSong(songId, true);
    if (!song) return false;
    const patchSet = this.findPatchSet(song);
    if (!patchSet) return false;
    const existing = this.instances.find((instance) => instance.isMusic);
    if (existing && existing.song.id === songId && !options.restart) {
      existing.loop = options.loop ?? existing.song.loop;
      return true;
    }
    if (existing) this.stopInstance(existing);
    const instance = this.createInstance(song, patchSet, true, options.loop ?? song.loop);
    this.instances.push(instance);
    return true;
  }

  stopMusic(): void {
    const existing = this.instances.find((instance) => instance.isMusic);
    if (existing) this.stopInstance(existing);
  }

  playSfx(songId: string, options: { loop?: boolean } = {}): boolean {
    const song = this.findSong(songId, false);
    if (!song) return false;
    const patchSet = this.findPatchSet(song);
    if (!patchSet) return false;
    const sfxInstances = this.instances.filter((instance) => !instance.isMusic);
    while (sfxInstances.length >= this.maxSfx) {
      const oldest = sfxInstances.shift();
      if (oldest) this.stopInstance(oldest);
    }
    const instance = this.createInstance(song, patchSet, false, options.loop ?? false);
    this.instances.push(instance);
    return true;
  }

  stopSfx(songId?: string): void {
    for (const instance of [...this.instances]) {
      if (instance.isMusic) continue;
      if (songId === undefined || instance.song.id === songId) this.stopInstance(instance);
    }
  }

  stopAll(): void {
    for (const instance of [...this.instances]) this.stopInstance(instance);
  }

  private createInstance(
    song: SoundBankSong,
    patchSet: SoundBankPatchSet,
    isMusic: boolean,
    loop: boolean,
  ): ActiveSongInstance {
    const startFrame = this.nextFrame;
    return {
      serial: this.nextSerial++,
      song,
      patchSet,
      isMusic,
      loop,
      startFrame,
      startSample: frameStartSample(startFrame, this.sampleRate, this.cyclesPerFrame),
      sortedNotes: [...song.notes].sort(
        (a, b) =>
          a.startSeconds - b.startSeconds ||
          a.track - b.track ||
          a.pitch - b.pitch ||
          a.instrument! - b.instrument!,
      ),
      dacActive: false,
    };
  }

  private findSong(songId: string, preferMusic: boolean): SoundBankSong | null {
    const byId = this.bank.songs.filter((song) => song.id === songId);
    if (byId.length === 0) return null;
    if (preferMusic) {
      return byId.find((song) => song.kind === "music") ?? byId[0];
    }
    return byId.find((song) => song.kind === "sfx") ?? byId[0];
  }

  private findPatchSet(song: SoundBankSong): SoundBankPatchSet | null {
    return this.patchSets.get(song.patchSet) ?? null;
  }

  private stopInstance(instance: ActiveSongInstance): void {
    const index = this.instances.indexOf(instance);
    if (index >= 0) this.instances.splice(index, 1);
    const stopSample = frameStartSample(this.nextFrame, this.sampleRate, this.cyclesPerFrame);
    for (const voice of this.fmVoices) {
      if (voice.owner !== instance) continue;
      if (!voice.keyedOff) {
        this.pendingCommands.push({
          atSample: stopSample,
          kind: "ym-write",
          port: 0,
          address: 0x28,
          value: hleChannelKeyCode(voice.channel),
        });
      }
      voice.keyedOff = true;
      voice.owner = null;
    }
    for (const voice of this.psgVoices) {
      if (voice.owner !== instance) continue;
      if (voice.lastAtten !== 15) {
        this.pendingCommands.push({ atSample: stopSample, kind: "psg", value: psgVolumeByte(voice.channel, 15) });
      }
      voice.lastAtten = 15;
      voice.envState = 0;
      voice.owner = null;
    }
    if (this.activeDacOwner === instance) {
      this.pendingCommands.push({ atSample: stopSample, kind: "dac-stop" });
      this.activeDacOwner = null;
    }
    instance.dacActive = false;
  }

  /** Спланировать команды на один кадр (вызывать строго последовательно с frame=0). */
  scheduleFrame(frame: number): AudioCommand[] {
    if (!Number.isInteger(frame) || frame < 0) {
      throw new Error("frame must be a non-negative integer");
    }
    if (frame !== this.nextFrame) {
      throw new Error(
        `scheduleFrame must be called sequentially: expected frame ${this.nextFrame}, got ${frame}`,
      );
    }
    const frameStart = frameStartSample(frame, this.sampleRate, this.cyclesPerFrame);
    const frameEnd = frameStartSample(frame + 1, this.sampleRate, this.cyclesPerFrame);
    const commands: AudioCommand[] = this.pendingCommands;
    this.pendingCommands = [];

    const starts: PendingNoteStart[] = [];
    for (const instance of [...this.instances]) {
      const t0 = (frameStart - instance.startSample) / this.sampleRate;
      const t1 = (frameEnd - instance.startSample) / this.sampleRate;
      if (t1 <= 0) continue;
      const segments = buildSongSegments(instance.song, instance.loop, t0, t1);
      for (const segment of segments) {
        const fromIndex = lowerBoundNote(instance.sortedNotes, segment.songStart - 1e-9);
        for (let index = fromIndex; index < instance.sortedNotes.length; index++) {
          const note = instance.sortedNotes[index];
          if (note.startSeconds >= segment.songEnd - 1e-9) break;
          if (note.startSeconds < segment.songStart - 1e-9) continue;
          const elapsed = segment.shift + note.startSeconds;
          if (elapsed < t0 || elapsed >= t1) continue;
          const atSample = instance.startSample + Math.floor(elapsed * this.sampleRate);
          if (atSample < frameStart || atSample >= frameEnd) continue;
          const endElapsed = segment.shift + Math.min(note.endSeconds, segment.songEnd);
          let endSample = instance.startSample + Math.floor(endElapsed * this.sampleRate);
          if (endSample <= atSample) endSample = atSample + 1;
          starts.push({
            atSample,
            endSample,
            order: this.nextNoteOrder++,
            instance,
            note,
          });
        }
      }
    }
    starts.sort((a, b) => a.atSample - b.atSample || a.order - b.order);

    // Хронологически чередуем key-off активных FM-голосов и старты нот.
    let noteCursor = 0;
    for (let guard = 0; guard < 200000; guard++) {
      let dueVoice: FmVoice | null = null;
      for (const voice of this.fmVoices) {
        if (voice.owner === null || voice.keyedOff) continue;
        if (voice.endSample >= frameEnd) continue;
        if (dueVoice === null || voice.endSample < dueVoice.endSample) dueVoice = voice;
      }
      const nextStart = noteCursor < starts.length ? starts[noteCursor] : null;
      if (dueVoice === null && nextStart === null) break;
      if (dueVoice !== null && (nextStart === null || dueVoice.endSample <= nextStart.atSample)) {
        const keyoffSample = Math.max(frameStart, dueVoice.endSample);
        this.emitFmKeyOff(dueVoice, keyoffSample, commands);
        continue;
      }
      const start = nextStart as PendingNoteStart;
      this.startNote(start, commands);
      noteCursor++;
    }

    this.tickPsgEnvelopes(Math.max(frameStart, frameEnd - 1), frameEnd, commands);
    this.nextFrame++;
    commands.sort((a, b) => a.atSample - b.atSample);
    return commands;
  }

  /** Все команды для нескольких последовательных кадров одним списком. */
  scheduleFrames(count: number): AudioCommand[] {
    if (!Number.isInteger(count) || count < 0) {
      throw new Error("count must be a non-negative integer");
    }
    const all: AudioCommand[] = [];
    for (let i = 0; i < count; i++) all.push(...this.scheduleFrame(this.nextFrame));
    all.sort((a, b) => a.atSample - b.atSample);
    return all;
  }

  private emitFmKeyOff(voice: FmVoice, atSample: number, commands: AudioCommand[]): void {
    if (voice.keyedOff) return;
    commands.push({
      atSample,
      kind: "ym-write",
      port: 0,
      address: 0x28,
      value: hleChannelKeyCode(voice.channel),
    });
    voice.keyedOff = true;
    voice.owner = null;
  }

  private allocateFmChannel(atSample: number, commands: AudioCommand[]): FmVoice {
    for (const voice of this.fmVoices) {
      if (voice.owner === null) return voice;
    }
    let chosen = this.fmVoices[0];
    for (const voice of this.fmVoices) {
      if (voice.endSample < chosen.endSample) chosen = voice;
    }
    if (!chosen.keyedOff) this.emitFmKeyOff(chosen, atSample, commands);
    return chosen;
  }

  private startNote(start: PendingNoteStart, commands: AudioCommand[]): void {
    const { instance, note, atSample, endSample } = start;
    const patch =
      note.instrument !== null && note.instrument !== undefined
        ? instance.patchSet.patches.find((candidate) => candidate.index === note.instrument)
        : undefined;
    if (!patch) return;
    if (patch.kind === HLE_PATCH_KIND_FM) {
      this.startFmNote(instance, note, patch, atSample, endSample, commands);
    } else if (patch.kind === "psg") {
      this.startPsgNote(instance, note, patch, atSample, endSample, commands);
    } else if (patch.kind === "dac") {
      this.startDacNote(instance, note, atSample, endSample, commands);
    }
  }

  private startFmNote(
    instance: ActiveSongInstance,
    note: SoundBankNote,
    patch: FmPatch,
    atSample: number,
    endSample: number,
    commands: AudioCommand[],
  ): void {
    const voice = this.allocateFmChannel(atSample, commands);
    const channel = voice.channel;
    const { port, low } = hleChannelPortAndLow(channel);
    const write = (address: number, value: number) => {
      commands.push({
        atSample,
        kind: "ym-write",
        port,
        address,
        value: value & 0xff,
      });
    };
    commands.push({ atSample, kind: "ym-write", port: 0, address: 0x22, value: patch.lfo & 0xff });
    const algorithm = patch.feedbackAlgorithm & 0x07;
    for (let opIndex = 0; opIndex < 4; opIndex++) {
      const op = patch.operators[opIndex];
      const group = HLE_OP_TO_REGISTER_GROUP[opIndex];
      const operatorOffset = group * 4 + low;
      const tl = hleIsCarrier(algorithm, opIndex)
        ? hleGemsCarrierTl(op.tl, note.velocity)
        : op.tl & 0x7f;
      write(0x30 + operatorOffset, op.dtMul & 0xff);
      write(0x40 + operatorOffset, tl & 0xff);
      write(0x50 + operatorOffset, op.ksAr & 0xff);
      write(0x60 + operatorOffset, op.amD1r & 0xff);
      write(0x70 + operatorOffset, op.d2r & 0xff);
      write(0x80 + operatorOffset, op.d1lRr & 0xff);
    }
    const { fnum, block } = hleYmFrequencyToFnumBlock(note.pitch, this.ymClockHz);
    write(0xa0 + low, fnum & 0xff);
    write(0xa4 + low, ((block & 7) << 3) | ((fnum >> 8) & 7));
    write(0xb0 + low, patch.feedbackAlgorithm & 0x3f);
    write(0xb4 + low, patch.panFms & 0xff);
    commands.push({
      atSample,
      kind: "ym-write",
      port: 0,
      address: 0x28,
      value: 0xf0 | hleChannelKeyCode(channel),
    });
    voice.owner = instance;
    voice.track = note.track;
    voice.endSample = endSample;
    voice.keyedOff = false;
  }

  private allocatePsgVoice(isNoise: boolean, atSample: number): PsgVoice {
    if (isNoise) return this.psgVoices[PSG_NOISE_CHANNEL];
    let chosen: PsgVoice | null = null;
    for (let channel = 0; channel < PSG_TONE_CHANNELS; channel++) {
      const voice = this.psgVoices[channel];
      if (voice.owner === null || voice.envState === 0) {
        chosen = voice;
        break;
      }
    }
    if (!chosen) {
      for (let channel = 0; channel < PSG_TONE_CHANNELS; channel++) {
        const voice = this.psgVoices[channel];
        if (!chosen || voice.startedAtSample < chosen.startedAtSample) chosen = voice;
      }
    }
    return chosen as PsgVoice;
  }

  private startPsgNote(
    instance: ActiveSongInstance,
    note: SoundBankNote,
    patch: PsgPatch,
    atSample: number,
    endSample: number,
    commands: AudioCommand[],
  ): void {
    const isNoise = patch.variant === "noise";
    const voice = this.allocatePsgVoice(isNoise, atSample);
    const channel = voice.channel;
    const params = patch.params;
    if (isNoise) {
      commands.push({ atSample, kind: "psg", value: psgNoiseByte(params[0] ?? 0) });
    } else {
      const frequency = hlePitchToFrequency(note.pitch);
      const period = hleClamp(Math.round(3579545 / (32 * Math.max(1, frequency))), 1, 1023);
      const bytes = psgToneBytes(channel, period);
      commands.push({ atSample, kind: "psg", value: bytes[0] });
      commands.push({ atSample, kind: "psg", value: bytes[1] });
    }
    commands.push({ atSample, kind: "psg", value: psgVolumeByte(channel, 15) });
    voice.owner = instance;
    voice.track = note.track;
    voice.endSample = endSample;
    voice.released = false;
    voice.envState = 1;
    voice.volume = 0xff;
    voice.attackStep = hleClamp(params[1] ?? 0xff, 0, 255);
    voice.decayTarget = hleClamp(params[2] ?? 0x0f, 0, 15) << 4;
    voice.sustainLevel = hleClamp(params[3] ?? 0x07, 0, 15) << 4;
    voice.decayStep = hleClamp(params[4] ?? 0x05, 0, 255);
    voice.releaseStep = hleClamp(params[5] ?? 0x05, 0, 255);
    voice.lastAtten = 15;
    voice.startedAtSample = atSample;
  }

  private startDacNote(
    instance: ActiveSongInstance,
    note: SoundBankNote,
    atSample: number,
    endSample: number,
    commands: AudioCommand[],
  ): void {
    const driverNote = note.pitch - 12;
    const sampleIndex = ((driverNote - 0x30) % 96 + 96) % 96;
    const sample = instance.patchSet.dacSamples?.find((candidate) => candidate.index === sampleIndex);
    if (!sample) return;
    commands.push({ atSample, kind: "ym-write", port: 1, address: 0xb6, value: 0xc0 });
    commands.push({
      atSample,
      kind: "dac-sample",
      dataBase64: sample.dataBase64,
      rate: sample.rate ?? DEFAULT_DAC_SAMPLE_RATE,
      loop: sample.loop === true,
      endSample,
    });
    instance.dacActive = true;
    this.activeDacOwner = instance;
  }

  private tickPsgEnvelopes(tickSample: number, frameEnd: number, commands: AudioCommand[]): void {
    for (const voice of this.psgVoices) {
      if (voice.owner === null || voice.envState === 0) continue;
      if (!voice.released && voice.endSample <= frameEnd) {
        voice.released = true;
        voice.envState = 4;
      }
      const state = voice.envState;
      if (state === 1) {
        const next = voice.volume - voice.attackStep;
        if (next < 0 || next <= voice.sustainLevel) {
          voice.volume = voice.sustainLevel;
          voice.envState = 2;
        } else {
          voice.volume = next;
        }
      } else if (state === 2) {
        const target = voice.decayTarget;
        const step = voice.decayStep;
        if (voice.volume < target) {
          voice.volume += step;
          if (voice.volume > 255 || voice.volume >= target) {
            voice.volume = target;
            voice.envState = 3;
          }
        } else if (voice.volume > target) {
          voice.volume -= step;
          if (voice.volume < 0 || voice.volume <= target) {
            voice.volume = target;
            voice.envState = 3;
          }
        } else {
          voice.volume = target;
          voice.envState = 3;
        }
      } else if (state === 4) {
        const next = voice.volume + voice.releaseStep;
        if (next > 255) {
          voice.volume = 0xff;
          voice.envState = 0;
        } else {
          voice.volume = next;
        }
      }
      const atten = hleClamp(voice.volume >> 4, 0, 15);
      if (atten !== voice.lastAtten) {
        commands.push({ atSample: tickSample, kind: "psg", value: psgVolumeByte(voice.channel, atten) });
        voice.lastAtten = atten;
      }
      if (voice.envState === 0) {
        if (voice.lastAtten !== 15) {
          commands.push({ atSample: tickSample, kind: "psg", value: psgVolumeByte(voice.channel, 15) });
          voice.lastAtten = 15;
        }
        voice.owner = null;
      }
    }
  }
}
