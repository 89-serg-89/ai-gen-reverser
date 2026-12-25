// Этап 9.4 + 12.2: звуковая подсистема Sega Genesis — Z80 (8 КБ RAM, банковый ROM-окно 0x8000),
// handshake 68k↔Z80 (bus request/reset, Z80 RAM area, bank register) и трассировка.
// Модели YM2612/SN76489, общий тракт YM+PSG+DAC, high-pass фильтр и захват PCM
// вынесены в браузерное звуковое железо Runtime (`GenesisAudioHardware`).

import {
  GenesisAudioHardware,
  GENESIS_M68K_CLOCK_HZ,
  type AudioCommand,
  type GenesisAudioHardwareOptions,
  type Sn76489Summary,
  type Ym2612Summary,
  type Ym2612,
  type Sn76489,
} from "./genesis-audio-hardware.js";
import { Z80Cpu, type Z80Bus } from "./z80.js";
import { bytesToBase64 } from "./vdp.js";

export const M68K_CLOCK_HZ = GENESIS_M68K_CLOCK_HZ;
export const Z80_CLOCK_HZ = 53693175 / 15;
export const DEFAULT_AUDIO_SAMPLE_RATE = 44100;
const Z80_RAM_SIZE = 0x2000;

export interface GenesisSoundOptions {
  /** Частота захватываемого PCM (по умолчанию 44100 Гц). */
  sampleRate?: number;
  /** Сохранять ли сгенерированный PCM (interleaved stereo Int16). */
  captureAudio?: boolean;
  /** Тактовая частота YM2612 (по умолчанию 7 670 453 Гц). */
  ymClockHz?: number;
  /** Тактов M68k на кадр (для покадровой синхронизации; по умолчанию 128006 — сетка GPGX NTSC). */
  cyclesPerFrame?: number;
  /** Этап 10.4: трассировка чтений ROM через банковое окно Z80 (для sound-map). */
  soundTrace?: boolean | SoundTraceOptions;
}

/** Этап 10.4: настройки трассировки обращений Z80 к ROM-окну. */
export interface SoundTraceOptions {
  /** Максимум уникальных адресов ROM в трассе (по умолчанию 200000). */
  maxRomReadAddresses?: number;
}

/** Этап 10.4: непрерывный диапазон прочитанных Z80 адресов ROM. */
export interface SoundTraceRomReadRange {
  start: number;
  end: number;
  byteLength: number;
  distinctAddresses: number;
  reads: number;
}

/** Этап 10.4: сводка звуковых обращений из прогона эмулятора. */
export interface SoundTraceSummary {
  enabled: true;
  z80RomReads: number;
  uniqueRomReadAddresses: number;
  truncated: boolean;
  bankWrites: number;
  z80RamZ80Writes: number;
  z80Ram68kWrites: number;
  ymRegisterWrites: number;
  psgWrites: number;
  readAddresses: number[];
  /** Число чтений для каждого элемента `readAddresses` (параллельный массив). */
  readCounts: number[];
  romReadRanges: SoundTraceRomReadRange[];
}

export const DEFAULT_SOUND_TRACE_MAX_ROM_READ_ADDRESSES = 200_000;
export const MAX_SOUND_TRACE_MAX_ROM_READ_ADDRESSES = 1_000_000;

class SoundTraceCollector {
  private readonly reads = new Map<number, number>();
  readonly maxAddresses: number;
  totalRomReads = 0;
  truncated = false;
  bankWrites = 0;
  z80RamZ80Writes = 0;
  z80Ram68kWrites = 0;

  constructor(options: SoundTraceOptions | boolean) {
    const raw =
      typeof options === "object" && options !== null
        ? options.maxRomReadAddresses
        : undefined;
    const max = raw ?? DEFAULT_SOUND_TRACE_MAX_ROM_READ_ADDRESSES;
    if (
      !Number.isInteger(max) ||
      max < 1 ||
      max > MAX_SOUND_TRACE_MAX_ROM_READ_ADDRESSES
    ) {
      throw new Error(
        `soundTrace.maxRomReadAddresses must be an integer in 1..${MAX_SOUND_TRACE_MAX_ROM_READ_ADDRESSES}`,
      );
    }
    this.maxAddresses = max;
  }

  recordRomRead(offset: number): void {
    this.totalRomReads++;
    const previous = this.reads.get(offset);
    if (previous !== undefined) {
      this.reads.set(offset, previous + 1);
    } else if (this.reads.size < this.maxAddresses) {
      this.reads.set(offset, 1);
    } else {
      this.truncated = true;
    }
  }

  summary(sound: GenesisSound): SoundTraceSummary {
    const addresses = [...this.reads.keys()].sort((a, b) => a - b);
    const readCounts = addresses.map((address) => this.reads.get(address) ?? 0);
    const ranges: SoundTraceRomReadRange[] = [];
    for (const address of addresses) {
      const reads = this.reads.get(address) ?? 0;
      const last = ranges[ranges.length - 1];
      if (last && address === last.end + 1) {
        last.end = address;
        last.byteLength = last.end - last.start + 1;
        last.distinctAddresses += 1;
        last.reads += reads;
      } else {
        ranges.push({
          start: address,
          end: address,
          byteLength: 1,
          distinctAddresses: 1,
          reads,
        });
      }
    }
    return {
      enabled: true,
      z80RomReads: this.totalRomReads,
      uniqueRomReadAddresses: this.reads.size,
      truncated: this.truncated,
      bankWrites: this.bankWrites,
      z80RamZ80Writes: this.z80RamZ80Writes,
      z80Ram68kWrites: this.z80Ram68kWrites,
      ymRegisterWrites: sound.ymRegisterWrites,
      psgWrites: sound.psgWrites,
      readAddresses: addresses,
      readCounts,
      romReadRanges: ranges,
    };
  }
}

export interface Z80StateSummary {
  pc: number;
  sp: number;
  a: number;
  f: number;
  b: number;
  c: number;
  d: number;
  e: number;
  h: number;
  l: number;
  ix: number;
  iy: number;
  iff1: boolean;
  im: number;
  halted: boolean;
  steps: number;
  cycles: number;
  unsupportedOpcodes: number;
  unsupportedSeen: number[];
}

export interface SoundStateSummary {
  z80Reset: boolean;
  busRequested: boolean;
  busGranted: boolean;
  bank: number;
  z80RamBytes: number;
  z80: Z80StateSummary;
  ym: Ym2612Summary;
  psg: Sn76489Summary;
  audio: {
    sampleRate: number;
    generatedSamples: number;
    capturedSamples: number;
    m68kCycles: number;
    z80CycleDebt: number;
  };
}

export interface AudioPcmCapture {
  sampleRate: number;
  channels: 2;
  frames: number;
  bytes: number;
  /** Interleaved signed 16-bit little-endian stereo PCM в base64. */
  pcmBase64: string;
  pcm: Int16Array;
}

export class GenesisSound implements Z80Bus {
  readonly rom: Uint8Array;
  readonly z80Ram = new Uint8Array(Z80_RAM_SIZE);
  readonly z80 = new Z80Cpu(this);
  /** Этап 12.2: браузерное звуковое железо (YM2612 + PSG + DAC, покадровый захват). */
  readonly audio: GenesisAudioHardware;
  readonly ym: Ym2612;
  readonly psg: Sn76489;
  readonly sampleRate: number;
  readonly captureAudio: boolean;
  /** Маска зеркалирования ROM (картридж с размером 2^n повторяется в адресном пространстве). */
  private readonly romMirrorMask: number;

  bank = 0;
  busRequested = false;
  /** Z80 удерживается в сбросе (на Genesis Z80 стартует в reset, пока 68k его не отпустит). */
  z80Reset = true;

  /** Шина Z80 отдана 68k: запрос сделан и Z80 не удерживается в сбросе. */
  get busGranted(): boolean {
    return this.busRequested && !this.z80Reset;
  }

  private z80CycleBudget = 0;
  private readonly soundTrace: SoundTraceCollector | null;
  ymRegisterWrites = 0;
  psgWrites = 0;
  ymReads = 0;

  constructor(rom: Uint8Array, options: GenesisSoundOptions = {}) {
    this.rom = rom;
    this.soundTrace =
      options.soundTrace !== undefined && options.soundTrace !== false
        ? new SoundTraceCollector(options.soundTrace)
        : null;
    const requestedSampleRate = Number.isFinite(options.sampleRate)
      ? Math.floor(options.sampleRate as number)
      : DEFAULT_AUDIO_SAMPLE_RATE;
    this.sampleRate = requestedSampleRate > 0 ? requestedSampleRate : DEFAULT_AUDIO_SAMPLE_RATE;
    this.captureAudio = options.captureAudio === true;
    this.romMirrorMask = rom.length > 0 ? 2 ** Math.floor(Math.log2(rom.length)) - 1 : 0;
    const hardwareOptions: GenesisAudioHardwareOptions = {
      sampleRate: this.sampleRate,
      captureAudio: this.captureAudio,
      ...(options.ymClockHz !== undefined ? { ymClockHz: options.ymClockHz } : {}),
      ...(options.cyclesPerFrame !== undefined ? { cyclesPerFrame: options.cyclesPerFrame } : {}),
    };
    this.audio = new GenesisAudioHardware(hardwareOptions);
    this.ym = this.audio.ym;
    this.psg = this.audio.psg;
    this.ym.setSampleRate(this.sampleRate);
  }

  reset(): void {
    this.z80Ram.fill(0);
    this.z80.reset();
    this.audio.reset();
    this.bank = 0;
    this.busRequested = false;
    this.z80Reset = true;
    this.z80CycleBudget = 0;
    this.ymRegisterWrites = 0;
    this.psgWrites = 0;
    this.ymReads = 0;
  }

  // --- Z80Bus ---

  read8(address: number): number {
    const a = address & 0xffff;
    if (a < Z80_RAM_SIZE) return this.z80Ram[a] ?? 0;
    if (a === 0x4000 || a === 0x4001 || a === 0x4002 || a === 0x4003) {
      this.ymReads++;
      return this.ym.readStatus();
    }
    if (a === 0x6000) return this.bank & 0xff;
    if (a === 0x6001) return (this.bank >> 8) & 0x01;
    if (a >= 0x8000) {
      // 32-КБ окно банка; адрес 68k зеркалируется по размеру ROM (1/2/4 МБ).
      let offset = ((this.bank & 0x1ff) << 15) | (a & 0x7fff);
      if (this.rom.length > 0) offset &= this.romMirrorMask;
      if (this.soundTrace && offset < this.rom.length) this.soundTrace.recordRomRead(offset);
      return offset < this.rom.length ? (this.rom[offset] ?? 0) : 0;
    }
    return 0;
  }

  write8(address: number, value: number): void {
    const a = address & 0xffff;
    const v = value & 0xff;
    if (a < Z80_RAM_SIZE) {
      this.z80Ram[a] = v;
      if (this.soundTrace) this.soundTrace.z80RamZ80Writes++;
      return;
    }
    if (a === 0x6000) {
      // Этап 12.6: банк-регистр Z80 — 9-битный сдвиговый регистр (Sega Technical Overview):
      // каждая запись сдвигает в него бит 0 данных, 9 записей LSB-first задают банк.
      this.bank = ((this.bank >> 1) | ((v & 1) << 8)) & 0x1ff;
      if (this.soundTrace) this.soundTrace.bankWrites++;
      return;
    }
    if (a === 0x6001) {
      return;
    }
    if (a >= 0x4000 && a <= 0x4003) {
      this.out8(a, v);
      return;
    }
    if (a === 0x7f11) {
      this.psgWrites++;
      this.psg.write(v);
    }
  }

  in8(port: number): number {
    const p = port & 0xffff;
    if ((p & 0xff00) === 0x4000) {
      const offset = p & 0xff;
      if (offset <= 3) {
        this.ymReads++;
        return this.ym.readStatus();
      }
    }
    return 0xff;
  }

  out8(port: number, value: number): void {
    const p = port & 0xffff;
    const v = value & 0xff;
    if ((p & 0xff00) === 0x4000) {
      const offset = p & 0xff;
      if (offset <= 3) {
        if ((offset & 1) === 0) this.ym.writeAddress(offset >> 1, v);
        else {
          this.ym.writeData(offset >> 1, v);
          this.ymRegisterWrites++;
        }
        return;
      }
    }
    if (p === 0x7f11 || ((p & 0xff00) === 0x7f00 && (p & 0xff) === 0x11)) {
      this.psgWrites++;
      this.psg.write(v);
    }
  }

  // --- 68k side ---

  /** Адреса 68k, обслуживаемые звуковой подсистемой (кроме VDP-диапазона PSG). */
  is68kSoundAddress(address: number): boolean {
    const a = address & 0xffffff;
    return (
      (a >= 0xa00000 && a <= 0xa01fff) ||
      (a >= 0xa04000 && a <= 0xa04003) ||
      (a >= 0xa06000 && a <= 0xa06001) ||
      (a >= 0xa11100 && a <= 0xa11101) ||
      (a >= 0xa11200 && a <= 0xa11201)
    );
  }

  /** Адрес PSG на 68k: 0xC00011 (и зеркала 0xC00013/15/17). */
  static isPsgAddress(address: number): boolean {
    const a = address & 0xffffff;
    if (a < 0xc00010 || a > 0xc00017) return false;
    return (a & 1) === 1;
  }

  read68k8(address: number): number {
    const a = address & 0xffffff;
    if (a >= 0xa00000 && a <= 0xa01fff) {
      if (!this.busGranted) return 0;
      return this.z80Ram[a - 0xa00000] ?? 0;
    }
    if (a >= 0xa04000 && a <= 0xa04003) {
      if (!this.busGranted) return 0;
      const offset = a - 0xa04000;
      if ((offset & 1) === 0) {
        this.ymReads++;
        return this.ym.readStatus();
      }
      return 0x00; // data port read: busy/не используется
    }
    if (a === 0xa06000) return this.busGranted ? this.bank & 0xff : 0;
    if (a === 0xa06001) return this.busGranted ? (this.bank >> 8) & 0x01 : 0;
    if (a === 0xa11100) return this.busRequested ? 0x00 : 0x01;
    if (a === 0xa11101) return 0x00;
    if (a === 0xa11200) return this.z80Reset ? 0x00 : 0x01;
    if (a === 0xa11201) return 0x00;
    return 0;
  }

  read68k16(address: number): number {
    const a = address & 0xffffff;
    if (a === 0xa11100) return this.busRequested ? 0x0000 : 0x0100;
    if (a === 0xa11200) return this.z80Reset ? 0x0000 : 0x0100;
    if (a === 0xa04000 || a === 0xa04002) {
      const status = this.read68k8(a);
      return ((status & 0xff) << 8) | 0;
    }
    return ((this.read68k8(a) & 0xff) << 8) | (this.read68k8((a + 1) & 0xffffff) & 0xff);
  }

  write68k8(address: number, value: number): void {
    const a = address & 0xffffff;
    const v = value & 0xff;
    if (a >= 0xa00000 && a <= 0xa01fff) {
      if (this.busGranted) {
        this.z80Ram[a - 0xa00000] = v;
        if (this.soundTrace) this.soundTrace.z80Ram68kWrites++;
      }
      return;
    }
    if (a >= 0xa04000 && a <= 0xa04003) {
      if (!this.busGranted) return;
      const offset = a - 0xa04000;
      if ((offset & 1) === 0) this.ym.writeAddress(offset >> 1, v);
      else {
        this.ym.writeData(offset >> 1, v);
        this.ymRegisterWrites++;
      }
      return;
    }
    if (a === 0xa06000) {
      if (this.busGranted) {
        this.bank = (this.bank & 0x100) | v;
        if (this.soundTrace) this.soundTrace.bankWrites++;
      }
      return;
    }
    if (a === 0xa06001) {
      if (this.busGranted) {
        this.bank = (this.bank & 0xff) | ((v & 1) << 8);
        if (this.soundTrace) this.soundTrace.bankWrites++;
      }
      return;
    }
    if (a === 0xa11100) {
      this.setBusRequested((v & 0x01) !== 0);
      return;
    }
    if (a === 0xa11101) return; // вторая половина слова не меняет bus request
    if (a === 0xa11200) {
      this.setZ80Reset((v & 0x01) === 0);
      return;
    }
    if (a === 0xa11201) return;
    if (GenesisSound.isPsgAddress(a)) {
      this.psgWrites++;
      this.psg.write(v);
      return;
    }
  }

  write68k16(address: number, value: number): void {
    const a = address & 0xffffff;
    const v = value & 0xffff;
    if (a === 0xa11100) {
      this.setBusRequested((v & 0x0100) !== 0);
      return;
    }
    if (a === 0xa11200) {
      this.setZ80Reset((v & 0x0100) === 0);
      return;
    }
    if (a === 0xa06000) {
      if (this.busGranted) {
        this.bank = v & 0x1ff;
        if (this.soundTrace) this.soundTrace.bankWrites++;
      }
      return;
    }
    if (a >= 0xa04000 && a <= 0xa04003) {
      this.write68k8(a, (v >> 8) & 0xff);
      this.write68k8(a + 1, v & 0xff);
      return;
    }
    this.write68k8(a, (v >> 8) & 0xff);
    this.write68k8(a + 1, v & 0xff);
  }

  private setBusRequested(requested: boolean): void {
    this.busRequested = requested;
    if (requested) this.z80CycleBudget = 0;
  }

  private setZ80Reset(asserted: boolean): void {
    if (asserted) {
      this.z80Reset = true;
      this.z80.reset();
      this.z80CycleBudget = 0;
    } else {
      this.z80Reset = false;
    }
  }

  /** Линия INT Z80 от VDP (VBlank/HInt): Z80-драйверы используют её для тиков музыки. */
  notifyVdpIrq(level: number): void {
    if (level <= 0 || this.z80Reset || this.busRequested) return;
    this.z80.requestInterrupt();
  }

  // --- Тактирование ---

  /** Продвинуть звуковую подсистему на deltaCycles тактов M68k. */
  advance(deltaCycles: number): void {
    if (!Number.isFinite(deltaCycles) || deltaCycles <= 0) return;

    // Z80 тактируется от общего мастера (~0.4667 такта Z80 на такт M68k).
    if (!this.z80Reset && !this.busRequested) {
      this.z80CycleBudget += (deltaCycles * Z80_CLOCK_HZ) / M68K_CLOCK_HZ;
      let guard = 0;
      while (this.z80CycleBudget >= 4 && guard++ < 100000) {
        const consumed = this.z80.step();
        this.z80CycleBudget -= consumed;
      }
      if (this.z80CycleBudget < -1000) this.z80CycleBudget = 0;
    } else {
      this.z80CycleBudget = 0;
    }

    // Аудио-сэмплы и захват PCM — в общем браузерном тракте GenesisAudioHardware.
    this.audio.advanceCycles(deltaCycles);
  }

  /** Этап 12.2: продвинуть звук ровно на целое число кадров (покадровая синхронизация). */
  advanceFrame(frames = 1): void {
    this.audio.advanceFrame(frames);
  }

  /** Этап 12.2: запланировать команды железу (для HLE/трасс) на оси сэмплов. */
  scheduleAudioCommands(commands: AudioCommand[]): void {
    this.audio.schedule(commands);
  }

  get captureFrames(): number {
    return this.audio.capturedFrames;
  }

  /** Копия захваченного interleaved stereo PCM. */
  getCapturedPcm(): Int16Array {
    return this.audio.getCapturedPcm();
  }

  /** Этап 9.5: срез захваченного PCM по диапазону кадров [fromFrame, toFrame) для дельт HardwareTrace. */
  getCapturedPcmSlice(fromFrame: number, toFrame: number): Int16Array {
    return this.audio.getCapturedPcmSlice(fromFrame, toFrame);
  }

  /** Захваченный PCM + base64 (для результата эмулятора). */
  getAudioCapture(): AudioPcmCapture | null {
    if (!this.captureAudio) return null;
    const pcm = this.getCapturedPcm();
    const bytes = new Uint8Array(pcm.length * 2);
    for (let i = 0; i < pcm.length; i++) {
      const sample = pcm[i] & 0xffff;
      bytes[i * 2] = sample & 0xff;
      bytes[i * 2 + 1] = (sample >> 8) & 0xff;
    }
    return {
      sampleRate: this.sampleRate,
      channels: 2,
      frames: this.captureFrames,
      bytes: bytes.length,
      pcmBase64: bytesToBase64(bytes),
      pcm,
    };
  }

  summary(): SoundStateSummary {
    return {
      z80Reset: this.z80Reset,
      busRequested: this.busRequested,
      busGranted: this.busGranted,
      bank: this.bank,
      z80RamBytes: Z80_RAM_SIZE,
      z80: {
        pc: this.z80.pc,
        sp: this.z80.sp,
        a: this.z80.a,
        f: this.z80.f,
        b: this.z80.b,
        c: this.z80.c,
        d: this.z80.d,
        e: this.z80.e,
        h: this.z80.h,
        l: this.z80.l,
        ix: this.z80.ix,
        iy: this.z80.iy,
        iff1: this.z80.iff1,
        im: this.z80.im,
        halted: this.z80.halted,
        steps: this.z80.steps,
        cycles: this.z80.cycles,
        unsupportedOpcodes: this.z80.unsupportedOpcodes,
        unsupportedSeen: [...this.z80.unsupportedSeen],
      },
      ym: this.ym.summary(),
      psg: this.psg.summary(),
      audio: {
        sampleRate: this.sampleRate,
        generatedSamples: this.audio.generatedSamples,
        capturedSamples: this.audio.capturedSamples,
        m68kCycles: this.audio.cycles,
        z80CycleDebt: this.z80CycleBudget,
      },
    };
  }

  /** Снимок Z80 RAM в base64 (для includeSoundMemory). */
  getZ80RamBase64(): string {
    return bytesToBase64(this.z80Ram);
  }

  /** Этап 10.4: сводка трассировки обращений Z80 к ROM (null, если soundTrace выключен). */
  getSoundTraceSummary(): SoundTraceSummary | null {
    return this.soundTrace ? this.soundTrace.summary(this) : null;
  }

  getWarnings(): string[] {
    const warnings: string[] = [];
    if (this.z80.unsupportedOpcodes > 0) {
      const seen = [...this.z80.unsupportedSeen].map((op) => `0x${op.toString(16).padStart(2, "0")}`).join(", ");
      warnings.push(`Z80: ${this.z80.unsupportedOpcodes} unsupported opcode(s) treated as NOP (${seen})`);
    }
    return warnings;
  }
}
