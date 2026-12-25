// Этап 12.2: самоописываемое ядро браузерного звукового железа Genesis.
// Фабрика `createGenesisAudioCore` не ссылается на внешние модули: её исходный
// код (`Function.prototype.toString`) встраивается в AudioWorklet, поэтому
// YM2612 / SN76489 / тракт DAC и планировщик команд совпадают в основном
// потоке и внутри ворклета (без дублирования моделей).
//
// Внимание: внутри `createGenesisAudioCore` нельзя ссылаться на сущности
// модуля кроме типов (они стираются при компиляции). Всё необходимое — внутри.

export interface YmOperatorState {
  dt: number;
  mul: number;
  tl: number;
  ks: number;
  ar: number;
  am: boolean;
  d1r: number;
  d2r: number;
  d1l: number;
  rr: number;
  phase: number;
  prevOut: number;
  envAtten: number;
  stage: 0 | 1 | 2 | 3 | 4; // off, attack, decay, sustain, release
  envCounter: number;
  arRate: number;
  d1rRate: number;
  d2rRate: number;
  rrRate: number;
  /** Этап 12.6: key-scale rate (keycode >> (3 - KS)) для таблиц GPGX. */
  ksrValue: number;
  sustainUnits: number;
}

export interface YmChannelState {
  operators: YmOperatorState[];
  fnum: number;
  block: number;
  feedback: number;
  algorithm: number;
  panLeft: boolean;
  panRight: boolean;
  ams: number;
  fms: number;
  keyOnMask: number;
  feedbackPrev: number;
}

export interface Ym2612Options {
  /** Тактовая частота чипа (по умолчанию 7 670 453 Гц / 7). */
  clockHz?: number;
}

export interface Ym2612Summary {
  dacEnabled: boolean;
  dacValue: number;
  lfoEnabled: boolean;
  lfoRate: number;
  timerA: number;
  timerB: number;
  timerFlags: number;
  keyedChannels: number[];
  panChannels: number[];
  writes: number;
  samples: number;
}


export interface Sn76489Channel {
  period: number; // 10 бит для тона; для шума — control в noiseControl канала 3
  volume: number; // 0..15 (0 = громко, 15 = тишина)
}

export interface Sn76489Summary {
  latchChannel: number;
  latchType: "tone" | "volume";
  periods: [number, number, number];
  noiseControl: number;
  volumes: [number, number, number, number];
  lfsr: number;
  writes: number;
  samples: number;
}

export interface GenesisAudioHardwareOptions {
  /** Частота синтезируемого PCM (по умолчанию 44100 Гц). */
  sampleRate?: number;
  /** Тактов M68k на кадр (по умолчанию 128006, NTSC; этап 12.6 — точная сетка GPGX). */
  cyclesPerFrame?: number;
  /** Сохранять сгенерированный PCM (interleaved stereo Int16). */
  captureAudio?: boolean;
  /** Синтезировать сэмплы даже без captureAudio (нужно AudioWorklet/плееру). */
  renderAudio?: boolean;
  /** Тактовая частота YM2612 (по умолчанию 7 670 453 Гц). */
  ymClockHz?: number;
  /** Начальная ёмкость буфера захвата в кадрах (по умолчанию 4096). */
  captureInitialCapacity?: number;
}

export interface AudioHardwareSummary {
  sampleRate: number;
  cyclesPerFrame: number;
  cycles: number;
  generatedSamples: number;
  capturedSamples: number;
  renderedAudio: boolean;
  pendingCommands: number;
  ym: Ym2612Summary;
  psg: Sn76489Summary;
}

export type AudioCommand =
  | { atSample: number; kind: "ym-write"; port: number; address: number; value: number }
  | { atSample: number; kind: "ym-address"; port: number; value: number }
  | { atSample: number; kind: "ym-data"; port: number; value: number }
  | { atSample: number; kind: "psg"; value: number }
  | {
      atSample: number;
      kind: "dac-sample";
      dataBase64: string;
      rate?: number;
      loop?: boolean;
      /** Абсолютный индекс сэмпла, на котором остановить поток (не включая его). */
      endSample?: number;
    }
  | { atSample: number; kind: "dac-stop" };

export interface Ym2612Chip {
  readonly channels: YmChannelState[];
  readonly clockHz: number;
  readonly nativeSampleRate: number;
  addressLatch: [number, number];
  regs: [Uint8Array, Uint8Array];
  lfoEnabled: boolean;
  lfoRate: number;
  lfoPhase: number;
  dacEnabled: boolean;
  dacValue: number;
  timerA: number;
  timerB: number;
  timerACounter: number;
  timerBCounter: number;
  timerAFlag: boolean;
  timerBFlag: boolean;
  timerAEnable: boolean;
  timerBEnable: boolean;
  outLeft: number;
  outRight: number;
  reset(): void;
  writeAddress(port: number, value: number): void;
  writeData(port: number, value: number): void;
  write(port: number, address: number, value: number): void;
  readStatus(): number;
  renderSample(sampleRate?: number): void;
  setSampleRate(sampleRate: number): void;
  summary(): Ym2612Summary;
}

export interface Sn76489Chip {
  readonly channels: Sn76489Channel[];
  noiseControl: number;
  latchChannel: number;
  latchType: "tone" | "volume";
  out: number;
  reset(): void;
  write(value: number): void;
  renderSample(sampleRate?: number): void;
  summary(): Sn76489Summary;
}

export interface RenderedAudioBlock {
  left: Float32Array;
  right: Float32Array;
}

export interface GenesisAudioHardwareChip {
  readonly sampleRate: number;
  readonly cyclesPerFrame: number;
  readonly captureAudio: boolean;
  readonly renderAudio: boolean;
  readonly ym: Ym2612Chip;
  readonly psg: Sn76489Chip;
  readonly cycles: number;
  readonly generatedSamples: number;
  readonly capturedFrames: number;
  readonly capturedSamples: number;
  readonly pendingCommands: number;
  /** Последний сгенерированный сэмпл (Int16, L/R). */
  readonly lastLeft: number;
  readonly lastRight: number;
  advanceCycles(deltaCycles: number): void;
  advanceFrame(frames?: number): void;
  renderSample(): void;
  renderBlockInto(left: Float32Array, right: Float32Array, count?: number): void;
  renderBlock(count: number): RenderedAudioBlock;
  schedule(commands: AudioCommand[]): void;
  clearCommands(): void;
  hasPendingCommands(): boolean;
  reset(): void;
  resetCapture(): void;
  setCaptureAudio(enabled: boolean): void;
  getCapturedPcm(): Int16Array;
  getCapturedPcmSlice(fromFrame: number, toFrame: number): Int16Array;
  summary(): AudioHardwareSummary;
}

export interface GenesisAudioCore {
  Ym2612: { new (options?: Ym2612Options): Ym2612Chip };
  Sn76489: { new (): Sn76489Chip };
  GenesisAudioHardware: { new (options?: GenesisAudioHardwareOptions): GenesisAudioHardwareChip };
}

export function createGenesisAudioCore(): GenesisAudioCore {
const YM_NATIVE_SAMPLE_RATE = 53267;
const YM_CHANNELS = 6;
const YM_OPERATORS = 4;

const EG_MAX_ATT = 0x3ff;
const ENV_UNIT_DB = 96 / 1024;
// Этап 12.6: таблицы EG как в GPGX/MAME (rate_shift/rate_select/eg_inc/sl_table/fktable).
const EG_RATE_SHIFT = [11,11,11,11,11,11,11,11,11,11,11,11,11,11,11,11,11,11,11,11,11,11,11,11,11,11,11,11,11,11,11,11,11,11,11,11,10,10,10,10,9,9,9,9,8,8,8,8,7,7,7,7,6,6,6,6,5,5,5,5,4,4,4,4,3,3,3,3,2,2,2,2,1,1,1,1,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0];
const EG_RATE_SELECT = [18,18,18,18,18,18,18,18,18,18,18,18,18,18,18,18,18,18,18,18,18,18,18,18,18,18,18,18,18,18,18,18,18,18,2,3,0,1,2,3,0,1,2,3,0,1,2,3,0,1,2,3,0,1,2,3,0,1,2,3,0,1,2,3,0,1,2,3,0,1,2,3,0,1,2,3,0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,16,16,16,16,16,16,16,16,16,16,16,16,16,16,16,16,16,16,16,16,16,16,16,16,16,16,16,16,16,16,16,16,16,16,16];
const EG_INC = [
  0,1,0,1,0,1,0,1, 0,1,0,1,1,1,0,1, 0,1,1,1,0,1,1,1, 0,1,1,1,1,1,1,1,
  1,1,1,1,1,1,1,1, 1,1,1,2,1,1,1,2, 1,2,1,2,1,2,1,2, 1,2,2,2,1,2,2,2,
  2,2,2,2,2,2,2,2, 2,2,2,4,2,2,2,4, 2,4,2,4,2,4,2,4, 2,4,4,4,2,4,4,4,
  4,4,4,4,4,4,4,4, 4,4,4,8,4,4,4,8, 4,8,4,8,4,8,4,8, 4,8,8,8,4,8,8,8,
  8,8,8,8,8,8,8,8, 16,16,16,16,16,16,16,16, 0,0,0,0,0,0,0,0,
];
const EG_SL_TABLE = [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448, 992];
const EG_FK_TABLE = [0, 0, 0, 0, 0, 0, 0, 1, 2, 3, 3, 3, 3, 3, 3, 3];

// Таблица инкрементов затухания 96 дБ (как в ymfm/audio-synth).
const ATTENUATION_INCREMENT_TABLE = [
  0x00000000, 0x00000000, 0x10101010, 0x10101010,
  0x10101010, 0x10101010, 0x11101110, 0x11101110,
  0x10101010, 0x10111010, 0x11101110, 0x11111110,
  0x10101010, 0x10111010, 0x11101110, 0x11111110,
  0x10101010, 0x10111010, 0x11101110, 0x11111110,
  0x10101010, 0x10111010, 0x11101110, 0x11111110,
  0x10101010, 0x10111010, 0x11101110, 0x11111110,
  0x10101010, 0x10111010, 0x11101110, 0x11111110,
  0x10101010, 0x10111010, 0x11101110, 0x11111110,
  0x10101010, 0x10111010, 0x11101110, 0x11111110,
  0x10101010, 0x10111010, 0x11101110, 0x11111110,
  0x10101010, 0x10111010, 0x11101110, 0x11111110,
  0x11111111, 0x21112111, 0x21212121, 0x22212221,
  0x22222222, 0x42224222, 0x42424242, 0x44424442,
  0x44444444, 0x84448444, 0x84848484, 0x88848884,
  0x88888888, 0x88888888, 0x88888888, 0x88888888,
];

function attenuationIncrement(rate: number, index: number): number {
  const r = Math.max(0, Math.min(63, rate | 0));
  return (ATTENUATION_INCREMENT_TABLE[r] >>> (4 * (index & 7))) & 0x0f;
}

const SINE_SIZE = 4096;
const SINE_TABLE = (() => {
  const table = new Float32Array(SINE_SIZE);
  for (let i = 0; i < SINE_SIZE; i++) table[i] = Math.sin((2 * Math.PI * i) / SINE_SIZE);
  return table;
})();

function sine(phase: number): number {
  let p = phase - Math.floor(phase);
  if (p < 0) p += 1;
  return SINE_TABLE[Math.floor(p * SINE_SIZE) & (SINE_SIZE - 1)];
}

const LFO_FREQUENCIES = [0.6, 1.2, 2.4, 4.8, 9.6, 19.2, 38.4, 76.8];
const LFO_AMS_SHIFT = [0, 1, 2, 3];

// Индекс логического оператора (OP1..OP4) по группе регистра 0x30/0x40/...
// Группы 0,1,2,3 соответствуют физическим слотам S1,S3,S2,S4.
const REGISTER_GROUP_TO_OP = [0, 2, 1, 3];

function createOperator(): YmOperatorState {
  return {
    dt: 0,
    mul: 1,
    tl: 0,
    ks: 0,
    ar: 0,
    am: false,
    d1r: 0,
    d2r: 0,
    d1l: 0,
    rr: 0,
    phase: 0,
    prevOut: 0,
    envAtten: EG_MAX_ATT,
    stage: 0,
    envCounter: 0,
    arRate: 0,
    d1rRate: 0,
    d2rRate: 0,
    rrRate: 0,
    ksrValue: 0,
    sustainUnits: 0,
  };
}

function createChannel(): YmChannelState {
  return {
    operators: [createOperator(), createOperator(), createOperator(), createOperator()],
    fnum: 0,
    block: 0,
    feedback: 0,
    algorithm: 0,
    panLeft: false,
    panRight: false,
    ams: 0,
    fms: 0,
    keyOnMask: 0,
    feedbackPrev: 0,
  };
}

class Ym2612 {
  readonly channels: YmChannelState[] = Array.from({ length: YM_CHANNELS }, () => createChannel());
  readonly clockHz: number;
  /** Частота сэмплирования чипа при clockHz (по умолчанию 7 670 453 / 144 ≈ 53 267 Гц). */
  readonly nativeSampleRate: number;
  /** Выбранные адреса для портов 0/1 (последняя запись в адресный порт). */
  addressLatch: [number, number] = [0, 0];
  regs: [Uint8Array, Uint8Array] = [new Uint8Array(256), new Uint8Array(256)];

  lfoEnabled = false;
  lfoRate = 0;
  lfoPhase = 0;
  dacEnabled = false;
  dacValue = 0;

  timerA = 0;
  timerB = 0;
  timerACounter = 0;
  timerBCounter = 0;
  timerAFlag = false;
  timerBFlag = false;
  timerAEnable = false;
  timerBEnable = false;

  /** Последний сгенерированный стерео-сэмпл (нормализованные значения). */
  outLeft = 0;
  outRight = 0;

  private envPhase = 0;
  private egCount = 0;
  private timerAPhase = 0;
  private timerBPhase = 0;
  private sampleCount = 0;
  private writeCount = 0;

  constructor(options: Ym2612Options = {}) {
    this.clockHz = options.clockHz ?? 7670453;
    this.nativeSampleRate = this.clockHz / 144;
    // По умолчанию операторы слышимы (TL=0, MUL=1), но без key-on тишина;
    // pan по умолчанию выключен, как у регистров 0xB4 после сброса.
    for (const channel of this.channels) {
      for (const op of channel.operators) op.mul = 1;
    }
  }

  reset(): void {
    this.addressLatch = [0, 0];
    this.regs = [new Uint8Array(256), new Uint8Array(256)];
    for (let c = 0; c < YM_CHANNELS; c++) {
      this.channels[c] = createChannel();
      // GPGX YM2612ResetChip: 0xB4-0xB6 = 0xC0 на обоих портах -> pan L+R включён у всех 6 каналов.
      this.channels[c].panLeft = true;
      this.channels[c].panRight = true;
    }
    this.lfoEnabled = false;
    this.lfoRate = 0;
    this.lfoPhase = 0;
    this.dacEnabled = false;
    this.dacValue = 0;
    this.timerA = 0;
    this.timerB = 0;
    this.timerACounter = 0;
    this.timerBCounter = 0;
    this.timerAFlag = false;
    this.timerBFlag = false;
    this.timerAEnable = false;
    this.timerBEnable = false;
    this.outLeft = 0;
    this.outRight = 0;
    this.envPhase = 0;
    this.egCount = 0;
    this.timerAPhase = 0;
    this.timerBPhase = 0;
    this.sampleCount = 0;
    this.writeCount = 0;
  }

  /** Запись байта адреса в порт 0/1. */
  writeAddress(port: number, value: number): void {
    const p = port & 1;
    this.addressLatch[p] = value & 0xff;
  }

  /** Запись байта данных в порт 0/1 с использованием последнего адреса. */
  writeData(port: number, value: number): void {
    const p = port & 1;
    this.write(p, this.addressLatch[p], value & 0xff);
  }

  /** Прямая запись регистра (используется драйверами и тестами). */
  write(port: number, address: number, value: number): void {
    const p = port & 1;
    const reg = address & 0xff;
    const val = value & 0xff;
    this.regs[p][reg] = val;
    this.writeCount++;
    // Глобальные регистры (обычно порт 0).
    switch (reg) {
      case 0x22:
        this.lfoEnabled = (val & 0x08) !== 0;
        this.lfoRate = val & 0x07;
        return;
      case 0x24:
        this.timerA = (this.timerA & 0x003) | (val << 2);
        return;
      case 0x25:
        this.timerA = (this.timerA & 0x3fc) | (val & 0x03);
        return;
      case 0x26:
        this.timerB = val & 0xff;
        return;
      case 0x27:
        this.writeTimerControl(val);
        return;
      case 0x28:
        this.writeKeyOn(val);
        return;
      case 0x2a:
        this.dacValue = val;
        return;
      case 0x2b:
        this.dacEnabled = (val & 0x80) !== 0;
        return;
      default:
        break;
    }

    // Операторные регистры 0x30..0x9F.
    if (reg >= 0x30 && reg <= 0x9f) {
      const group = (reg >> 4) - 0x3; // 0..6 (DT/MUL, TL, KS/AR, AM/D1R, D2R, D1L/RR, SSG-EG)
      const low = reg & 0x0f;
      // YM2612/GPGX (OPN_CHAN=N&3, OPN_SLOT=(N>>2)&3): биты 1-0 — канал (0..2), биты 3-2 — слот оператора.
      const chWithin = low & 3;
      if (chWithin === 3) return;
      const opGroup = (low >> 2) & 3;
      const channelIndex = p * 3 + chWithin;
      if (channelIndex >= YM_CHANNELS) return;
      const channel = this.channels[channelIndex];
      const op = channel.operators[REGISTER_GROUP_TO_OP[opGroup]];
      switch (group) {
        case 0: // DT/MUL
          op.dt = (val >> 4) & 7;
          op.mul = val & 0x0f;
          return;
        case 1: // TL (в env-единицах 0.09375 дБ: TL << 3)
          op.tl = (val & 0x7f) << 3;
          return;
        case 2: // KS/AR
          op.ks = (val >> 6) & 3;
          op.ar = val & 0x1f;
          this.updateRates(channel, op);
          return;
        case 3: // AM/D1R
          op.am = (val & 0x80) !== 0;
          op.d1r = val & 0x1f;
          this.updateRates(channel, op);
          return;
        case 4: // D2R
          op.d2r = val & 0x1f;
          this.updateRates(channel, op);
          return;
        case 5: // D1L/RR
          op.d1l = (val >> 4) & 0x0f;
          op.rr = val & 0x0f;
          this.updateRates(channel, op);
          return;
        case 6: // SSG-EG (сохраняется в regs; в sample-based модели не разворачивается)
          return;
        default:
          return;
      }
    }

    // Частота/алгоритм/панорама.
    if (reg >= 0xa0 && reg <= 0xb7) {
      const chWithin = reg & 3;
      if (chWithin === 3) return;
      const channelIndex = p * 3 + chWithin;
      if (channelIndex >= YM_CHANNELS) return;
      const channel = this.channels[channelIndex];
      if (reg >= 0xa0 && reg <= 0xa3) {
        channel.fnum = (channel.fnum & 0x700) | val;
        for (const op of channel.operators) this.updateRates(channel, op);
      } else if (reg >= 0xa4 && reg <= 0xa7) {
        channel.block = (val >> 3) & 0x07;
        channel.fnum = (channel.fnum & 0xff) | ((val & 0x07) << 8);
        for (const op of channel.operators) this.updateRates(channel, op);
      } else if (reg >= 0xb0 && reg <= 0xb3) {
        channel.feedback = (val >> 3) & 0x07;
        channel.algorithm = val & 0x07;
      } else if (reg >= 0xb4 && reg <= 0xb7) {
        channel.panLeft = (val & 0x80) !== 0;
        channel.panRight = (val & 0x40) !== 0;
        channel.ams = (val >> 4) & 0x03;
        channel.fms = val & 0x07;
      }
    }
  }

  private writeTimerControl(value: number): void {
    this.timerAEnable = (value & 0x04) !== 0;
    this.timerBEnable = (value & 0x08) !== 0;
    if (value & 0x01) this.timerACounter = 0;
    if (value & 0x02) this.timerBCounter = 0;
    if (value & 0x10) this.timerAFlag = false;
    if (value & 0x20) this.timerBFlag = false;
  }

  private writeKeyOn(value: number): void {
    const ch = value & 0x07;
    if (ch === 3 || ch > 6) return;
    const channelIndex = ch < 4 ? ch : ch - 1;
    if (channelIndex < 0 || channelIndex >= YM_CHANNELS) return;
    const channel = this.channels[channelIndex];
    const prevMask = channel.keyOnMask;
    const mask = (value >> 4) & 0x0f;
    channel.keyOnMask = mask;
    // Регистр 0x28 побитово управляет операторами: 1 — key-on, 0 — key-off (FM_KEYON/FM_KEYOFF GPGX).
    for (let i = 0; i < YM_OPERATORS; i++) {
      const op = channel.operators[i];
      const nowOn = (mask & (1 << i)) !== 0;
      const wasOn = (prevMask & (1 << i)) !== 0;
      if (nowOn && !wasOn) {
        this.updateRates(channel, op);
        op.phase = 0;
        if (op.arRate + op.ksrValue < 94) {
          op.stage = op.envAtten <= 0 ? (op.sustainUnits === 0 ? 3 : 2) : 1;
        } else {
          op.envAtten = 0;
          op.stage = op.sustainUnits === 0 ? 3 : 2;
        }
      } else if (!nowOn && wasOn) {
        if (op.stage !== 0 && op.stage !== 4) op.stage = 4;
      }
    }
  }

  private keycode(channel: YmChannelState): number {
    const blk = Math.max(0, Math.min(7, channel.block));
    const fk = EG_FK_TABLE[(channel.fnum >> 7) & 0x0f] ?? 0;
    return ((blk << 2) | fk) & 31;
  }

  /** Пересчёт EG-ставок как в GPGX refresh_fc_eg_slot (encoded rates 32+2n) + KSR. */
  private updateRates(channel: YmChannelState, op: YmOperatorState): void {
    const kc = this.keycode(channel);
    op.ksrValue = kc >> (op.ks ^ 3);
    op.arRate = op.ar > 0 ? 32 + (op.ar << 1) : 0;
    op.d1rRate = op.d1r > 0 ? 32 + (op.d1r << 1) : 0;
    op.d2rRate = op.d2r > 0 ? 32 + (op.d2r << 1) : 0;
    op.rrRate = 34 + (op.rr << 2);
    op.sustainUnits = EG_SL_TABLE[op.d1l & 0x0f] ?? 0;
  }

  /** Точная EG-модель GPGX: глобальный eg_cnt (1/3 native), атака ~volume*inc>>4, decay/sus/release += inc. */
  private clockEnvelope(op: YmOperatorState): void {
    if (op.stage === 0) return;
    let encRate: number;
    let sh: number;
    let sel: number;
    if (op.stage === 1) {
      encRate = op.arRate;
      if (encRate >= 32 && encRate + op.ksrValue >= 94) {
        sh = 0;
        sel = 18;
      } else {
        const idx = Math.min(127, encRate + op.ksrValue);
        sh = EG_RATE_SHIFT[idx] ?? 0;
        sel = EG_RATE_SELECT[idx] ?? 18;
      }
    } else if (op.stage === 2) {
      encRate = op.d1rRate;
      const idx = Math.min(127, encRate + op.ksrValue);
      sh = EG_RATE_SHIFT[idx] ?? 0;
      sel = EG_RATE_SELECT[idx] ?? 18;
    } else if (op.stage === 3) {
      encRate = op.d2rRate;
      const idx = Math.min(127, encRate + op.ksrValue);
      sh = EG_RATE_SHIFT[idx] ?? 0;
      sel = EG_RATE_SELECT[idx] ?? 18;
    } else {
      encRate = op.rrRate;
      const idx = Math.min(127, encRate + op.ksrValue);
      sh = EG_RATE_SHIFT[idx] ?? 0;
      sel = EG_RATE_SELECT[idx] ?? 18;
    }
    if (sh > 0 && (this.egCount & ((1 << sh) - 1)) !== 0) return;
    const inc = EG_INC[sel * 8 + ((this.egCount >> sh) & 7)] ?? 0;
    if (inc === 0) return;
    if (op.stage === 1) {
      // ~volume отрицательный (как в двухкомплементарном C): ускоренное приближение к 0.
      op.envAtten += (~op.envAtten * inc) >> 4;
      if (op.envAtten <= 0) {
        op.envAtten = 0;
        op.stage = op.sustainUnits === 0 ? 3 : 2;
      }
    } else if (op.stage === 2) {
      op.envAtten += inc;
      if (op.envAtten >= op.sustainUnits) op.stage = 3;
    } else if (op.stage === 3) {
      op.envAtten += inc;
      if (op.envAtten > EG_MAX_ATT) op.envAtten = EG_MAX_ATT;
    } else {
      op.envAtten += inc;
      if (op.envAtten >= EG_MAX_ATT) {
        op.envAtten = EG_MAX_ATT;
        op.stage = 0;
      }
    }
    void encRate;
  }

  /** Чтение статуса (порт 0): bit0 Timer A, bit1 Timer B, bit7 busy. */
  readStatus(): number {
    let status = 0;
    if (this.timerAFlag) status |= 0x01;
    if (this.timerBFlag) status |= 0x02;
    // busy коротко не моделируется; сбрасываем флаги по чтению (как на железе).
    this.timerAFlag = false;
    this.timerBFlag = false;
    return status;
  }

  /** Сгенерировать один стерео-сэмпл с частотой sampleRate (44100 по умолчанию). */
  renderSample(sampleRate = 44100): void {
    const sr = sampleRate > 0 ? sampleRate : 44100;
    this.currentSampleRate = sr;
    const nativeRatio = this.nativeSampleRate / sr;

    // LFO фаза.
    const lfoHz = this.lfoEnabled ? LFO_FREQUENCIES[this.lfoRate & 7] : 0;
    this.lfoPhase += lfoHz / sr;
    if (this.lfoPhase >= 1) this.lfoPhase -= Math.floor(this.lfoPhase);
    const lfoTriangle = this.lfoEnabled ? 1 - 4 * Math.abs(this.lfoPhase - 0.5) : 0; // -1..1
    const lfoPitch = lfoTriangle * 0.06; // ±полутон-модуляция (упрощённо)

    // EG-клок = native/3 (на native-частоте YM2612 ~53.267 кГц).
    this.envPhase += (this.nativeSampleRate / 3) / sr;
    let envGuard = 0;
    while (this.envPhase >= 1 && envGuard++ < 16) {
      this.envPhase -= 1;
      this.egCount++;
      if (this.egCount === 4096) this.egCount = 1;
      for (const channel of this.channels) {
        for (const op of channel.operators) this.clockEnvelope(op);
      }
    }

    // Таймеры YM2612: A тикает каждые 72 мастер-такта (2× native), B — каждые 1152 (native/8).
    this.timerAPhase += (this.clockHz / 72) / sr;
    const timerASteps = Math.floor(this.timerAPhase);
    this.timerAPhase -= timerASteps;
    if (this.timerAEnable && timerASteps > 0) {
      this.timerACounter += timerASteps;
      const period = Math.max(1, 1024 - (this.timerA & 0x3ff));
      while (this.timerACounter >= period) {
        this.timerACounter -= period;
        this.timerAFlag = true;
      }
    }
    this.timerBPhase += (this.clockHz / 1152) / sr;
    const timerBSteps = Math.floor(this.timerBPhase);
    this.timerBPhase -= timerBSteps;
    if (this.timerBEnable && timerBSteps > 0) {
      this.timerBCounter += timerBSteps;
      const period = Math.max(1, 256 - (this.timerB & 0xff));
      while (this.timerBCounter >= period) {
        this.timerBCounter -= period;
        this.timerBFlag = true;
      }
    }

    let left = 0;
    let right = 0;
    const channelOut: number[] = [0, 0, 0, 0, 0, 0];
    for (let ci = 0; ci < YM_CHANNELS; ci++) {
      const channel = this.channels[ci];
      // Канал 6 (индекс 5) в режиме DAC отдаёт 8-битный PCM вместо FM.
      if (ci === 5 && this.dacEnabled) {
        // 8-битный unsigned DAC: 0x80 — середина; масштаб согласован с эталоном GPGX.
        const sample = (((this.dacValue & 0xff) - 128) / 128) * 1.28;
        channelOut[ci] = sample;
        if (channel.panLeft) left += sample;
        if (channel.panRight) right += sample;
        // FM-операторы канала 6 продолжают клокироваться, но не смешиваются.
        for (const op of channel.operators) {
          const mul = op.mul === 0 ? 0.5 : op.mul;
          const dtRaw = op.dt & 7;
          const dt = dtRaw < 4 ? dtRaw : dtRaw - 8;
          const detune = 1 + dt * 0.0015 + channel.fms * lfoPitch * 0.04;
          const block = Math.max(0, Math.min(7, channel.block));
          const phaseInc = (((channel.fnum & 0x7ff) * Math.pow(2, block) * mul * detune) / 2097152) * nativeRatio;
          op.phase += phaseInc;
          if (op.phase >= 1) op.phase -= Math.floor(op.phase);
        }
        continue;
      }
      const fm = this.renderChannel(channel, lfoPitch);
      channelOut[ci] = fm;
      if (channel.panLeft) left += fm;
      if (channel.panRight) right += fm;
    }
    // Этап 12.6: «ladder effect» дискретного YM2612 как в GPGX: +4*32 на канал при out>=0,
    // -((4 - muted) * 32) при out<0. В тишине это даёт DC +768 (boot-блип после HP-фильтра).
    let ladderLeft = 0;
    let ladderRight = 0;
    for (let ci = 0; ci < YM_CHANNELS; ci++) {
      const ch = this.channels[ci];
      const out = channelOut[ci] ?? 0;
      if (out < 0) {
        ladderLeft -= (4 - (ch.panLeft ? 1 : 0)) * 32;
        ladderRight -= (4 - (ch.panRight ? 1 : 0)) * 32;
      } else {
        ladderLeft += 4 * 32;
        ladderRight += 4 * 32;
      }
    }
    // Каждый канал FM ограничен по амплитуде; общий микс масштабируется (калибровка по RMS с оракулом).
    this.outLeft = Math.max(-4, Math.min(4, left * 0.217 + ladderLeft / 32768));
    this.outRight = Math.max(-4, Math.min(4, right * 0.217 + ladderRight / 32768));
    this.sampleCount++;
  }

  private currentSampleRate = 44100;

  private renderChannel(channel: YmChannelState, lfoPitch: number): number {
    const prev = [channel.operators[0].prevOut, channel.operators[1].prevOut, channel.operators[2].prevOut, channel.operators[3].prevOut];
    const mod = [0, 0, 0, 0];
    const fb = channel.feedback;
    mod[0] = fb > 0 ? (channel.feedbackPrev || 0) * fb * 0.05 : 0;
    const alg = channel.algorithm & 7;
    switch (alg) {
      case 0:
        mod[1] = prev[0];
        mod[2] = prev[1];
        mod[3] = prev[2];
        break;
      case 1:
        mod[2] = prev[0] + prev[1];
        mod[3] = prev[2];
        break;
      case 2:
        mod[2] = prev[1];
        mod[3] = prev[0] + prev[2];
        break;
      case 3:
        mod[1] = prev[0];
        mod[3] = prev[1] + prev[2];
        break;
      case 4:
        mod[1] = prev[0];
        mod[3] = prev[2];
        break;
      case 5:
        mod[1] = prev[0];
        mod[2] = prev[0];
        mod[3] = prev[0];
        break;
      case 6:
        mod[1] = prev[0];
        break;
      default:
        break;
    }
    let sum = 0;
    const amShift = LFO_AMS_SHIFT[channel.ams & 3];
    const lfoAm = this.lfoEnabled ? (0.5 - 0.5 * Math.cos(this.lfoPhase * Math.PI * 2)) * 0.15 : 0;
    for (let i = 0; i < YM_OPERATORS; i++) {
      const op = channel.operators[i];
      const mul = op.mul === 0 ? 0.5 : op.mul;
      const dtRaw = op.dt & 7;
      const dt = dtRaw < 4 ? dtRaw : dtRaw - 8;
      const detune = 1 + dt * 0.0015 + channel.fms * lfoPitch * 0.04;
      const block = Math.max(0, Math.min(7, channel.block));
      const fnum = channel.fnum & 0x7ff;
      const phaseInc = ((fnum * Math.pow(2, block) * mul * detune) / 2097152) * (this.nativeSampleRate / this.currentSampleRate);
      const phase = op.phase + mod[i] * 0.5;
      op.phase += phaseInc;
      if (op.phase >= 1) op.phase -= Math.floor(op.phase);
      if (op.stage === 0) {
        op.prevOut = 0;
        continue;
      }
      const amUnits = op.am && this.lfoEnabled ? (lfoAm * (2 << amShift)) / ENV_UNIT_DB : 0;
      const totalUnits = Math.min(EG_MAX_ATT, op.envAtten + op.tl + amUnits);
      const gain = totalUnits >= EG_MAX_ATT ? 0 : Math.pow(10, -(totalUnits * ENV_UNIT_DB) / 20);
      const value = sine(phase) * gain;
      op.prevOut = value;
      if (this.isCarrier(alg, i)) sum += value;
    }
    channel.feedbackPrev = channel.operators[0].prevOut;
    return sum;
  }

  private isCarrier(alg: number, op: number): boolean {
    switch (alg) {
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

  /** Установить sampleRate, используемый renderSample (для внутренних вычислений). */
  setSampleRate(sampleRate: number): void {
    this.currentSampleRate = sampleRate > 0 ? sampleRate : 44100;
  }

  summary(): Ym2612Summary {
    const keyedChannels: number[] = [];
    const panChannels: number[] = [];
    for (let i = 0; i < this.channels.length; i++) {
      const ch = this.channels[i];
      if (ch.keyOnMask !== 0) keyedChannels.push(i);
      panChannels.push((ch.panLeft ? 1 : 0) | (ch.panRight ? 2 : 0));
    }
    return {
      dacEnabled: this.dacEnabled,
      dacValue: this.dacValue,
      lfoEnabled: this.lfoEnabled,
      lfoRate: this.lfoRate,
      timerA: this.timerA & 0x3ff,
      timerB: this.timerB & 0xff,
      timerFlags: (this.timerAFlag ? 1 : 0) | (this.timerBFlag ? 2 : 0),
      keyedChannels,
      panChannels,
      writes: this.writeCount,
      samples: this.sampleCount,
    };
  }
}


const PSG_CLOCK_HZ = 3579545;
const PSG_CHANNELS = 4;

class Sn76489 {
  readonly channels: Sn76489Channel[] = [
    { period: 0, volume: 15 },
    { period: 0, volume: 15 },
    { period: 0, volume: 15 },
    { period: 0, volume: 15 },
  ];
  noiseControl = 0;
  latchChannel = 0;
  latchType: "tone" | "volume" = "tone";
  private tonePhases = [0, 0, 0];
  private lfsr = 0x7fff;
  private noisePhase = 0;
  private noiseOutput = 1;
  private writeCount = 0;
  private sampleCount = 0;
  out = 0;

  reset(): void {
    for (const channel of this.channels) {
      channel.period = 0;
      channel.volume = 15;
    }
    this.noiseControl = 0;
    this.latchChannel = 0;
    this.latchType = "tone";
    this.tonePhases = [0, 0, 0];
    this.lfsr = 0x7fff;
    this.noisePhase = 0;
    this.noiseOutput = 1;
    this.writeCount = 0;
    this.sampleCount = 0;
    this.out = 0;
  }

  write(value: number): void {
    const v = value & 0xff;
    this.writeCount++;
    if (v & 0x80) {
      this.latchChannel = (v >> 5) & 3;
      this.latchType = (v & 0x10) !== 0 ? "volume" : "tone";
      const data = v & 0x0f;
      if (this.latchType === "volume") {
        this.channels[this.latchChannel].volume = data;
      } else if (this.latchChannel === 3) {
        this.noiseControl = data & 0x07;
      } else {
        this.channels[this.latchChannel].period = (this.channels[this.latchChannel].period & 0x3f0) | data;
      }
      return;
    }
    // Байт данных (bit7=0) для ранее защёлкнутого канала/типа.
    const data = v & 0x3f;
    if (this.latchType === "volume") {
      this.channels[this.latchChannel].volume = data & 0x0f;
    } else if (this.latchChannel === 3) {
      this.noiseControl = data & 0x07;
    } else {
      const channel = this.channels[this.latchChannel];
      channel.period = (channel.period & 0x00f) | ((data & 0x3f) << 4);
    }
  }

  private noiseShiftRate(): number {
    const control = this.noiseControl & 0x07;
    // Фиксированные делители шума SN76489: clock/512, /1024, /2048; mode 3 — тон канала 2.
    switch (control & 3) {
      case 0:
        return PSG_CLOCK_HZ / 512;
      case 1:
        return PSG_CLOCK_HZ / 1024;
      case 2:
        return PSG_CLOCK_HZ / 2048;
      default: {
        const period = this.channels[2].period & 0x3ff;
        const divisor = period === 0 ? 1024 : period;
        return PSG_CLOCK_HZ / (32 * divisor);
      }
    }
  }

  private shiftNoise(): void {
    const white = (this.noiseControl & 0x04) !== 0;
    const feedback = (this.lfsr ^ (this.lfsr >> 1)) & 1;
    this.lfsr = (this.lfsr >> 1) | (feedback << 14);
    if (!white && (this.lfsr & 0x0f) === 0) this.lfsr = 0x7fff;
    this.noiseOutput = (this.lfsr & 1) === 0 ? 1 : -1;
  }

  /** Сгенерировать один моно-сэмпл с частотой sampleRate. */
  renderSample(sampleRate = 44100): void {
    const sr = sampleRate > 0 ? sampleRate : 44100;
    let mix = 0;
    for (let i = 0; i < 3; i++) {
      const channel = this.channels[i];
      const period = channel.period & 0x3ff;
      const divisor = period === 0 ? 1024 : period;
      const freq = PSG_CLOCK_HZ / (32 * divisor);
      let phase = this.tonePhases[i] ?? 0;
      phase += freq / sr;
      if (phase >= 1) phase -= Math.floor(phase);
      this.tonePhases[i] = phase;
      const volume = channel.volume & 0x0f;
      const amplitude = volume >= 15 ? 0 : Math.pow(10, (-2 * volume) / 20);
      const level = phase < 0.5 ? amplitude : -amplitude;
      mix += level;
    }
    // Шум (канал 3).
    const noiseVolume = this.channels[3].volume & 0x0f;
    if (noiseVolume < 15) {
      this.noisePhase += this.noiseShiftRate() / sr;
      let guard = 0;
      while (this.noisePhase >= 1 && guard++ < 64) {
        this.noisePhase -= 1;
        this.shiftNoise();
      }
      if (this.noisePhase >= 1) this.noisePhase = 0;
      const amplitude = noiseVolume >= 15 ? 0 : Math.pow(10, (-2 * noiseVolume) / 20);
      mix += this.noiseOutput * amplitude;
    }
    // 4 канала максимум ~4; масштаб (0.065 на канал) согласован по RMS с эталоном GPGX.
    const PSG_MASTER_GAIN = 0.065;
    this.out = mix * PSG_MASTER_GAIN;
    this.sampleCount++;
  }

  summary(): Sn76489Summary {
    return {
      latchChannel: this.latchChannel,
      latchType: this.latchType,
      periods: [
        this.channels[0].period & 0x3ff,
        this.channels[1].period & 0x3ff,
        this.channels[2].period & 0x3ff,
      ],
      noiseControl: this.noiseControl & 0x07,
      volumes: [
        this.channels[0].volume & 0x0f,
        this.channels[1].volume & 0x0f,
        this.channels[2].volume & 0x0f,
        this.channels[3].volume & 0x0f,
      ],
      lfsr: this.lfsr & 0x7fff,
      writes: this.writeCount,
      samples: this.sampleCount,
    };
  }
}



  // -------------------------------------------------------------------------
  // GenesisAudioHardware: общий тракт YM2612 + SN76489 + DAC, покадровая
  // синхронизация по тактам M68k и захват PCM. Внутри фабрики — без внешних
  // ссылок, чтобы тот же код исполнялся в AudioWorklet.
  // -------------------------------------------------------------------------
  const HARDWARE_M68K_CLOCK_NUMERATOR = 53693175; // M68K_CLOCK_HZ = numerator / 7
  const HARDWARE_M68K_CLOCK_DENOMINATOR = 7;
  const HARDWARE_HIGH_PASS_CUTOFF_HZ = 14;

  const CHIP_CLAMP16 = (value: number): number => {
    if (value > 1) return 32767;
    if (value < -1) return -32768;
    return Math.round(value * 32767);
  };

  const CHIP_DECODE_BASE64 = (value: string): Uint8Array => {
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    const clean = String(value).replace(/[^A-Za-z0-9+/=]/g, "");
    const padding = clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0;
    const out = new Uint8Array(Math.max(0, Math.floor((clean.length * 3) / 4) - padding));
    let buffer = 0;
    let bits = 0;
    let index = 0;
    for (let i = 0; i < clean.length; i++) {
      const ch = clean[i];
      if (ch === "=") break;
      const val = alphabet.indexOf(ch);
      if (val < 0) continue;
      buffer = (buffer << 6) | val;
      bits += 6;
      if (bits >= 8) {
        bits -= 8;
        out[index++] = (buffer >> bits) & 0xff;
      }
    }
    return out.subarray(0, index);
  };

  const validateCommand = (command: unknown, index: number): AudioCommand => {
    if (typeof command !== "object" || command === null) {
      throw new Error(`audio command #${index} must be an object`);
    }
    const raw = command as Record<string, unknown>;
    const atSample = raw.atSample;
    if (typeof atSample !== "number" || !Number.isInteger(atSample) || atSample < 0) {
      throw new Error(`audio command #${index}: atSample must be a non-negative integer`);
    }
    const kind = raw.kind;
    const byteField = (name: string): number => {
      const value = raw[name];
      if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 255) {
        throw new Error(`audio command #${index}: ${name} must be an integer in 0..255`);
      }
      return value;
    };
    const portField = (): number => {
      const value = raw.port;
      if (value !== 0 && value !== 1) {
        throw new Error(`audio command #${index}: port must be 0 or 1`);
      }
      return value;
    };
    if (kind === "ym-write") {
      return { atSample, kind: "ym-write", port: portField(), address: byteField("address"), value: byteField("value") };
    }
    if (kind === "ym-address") {
      return { atSample, kind: "ym-address", port: portField(), value: byteField("value") };
    }
    if (kind === "ym-data") {
      return { atSample, kind: "ym-data", port: portField(), value: byteField("value") };
    }
    if (kind === "psg") {
      return { atSample, kind: "psg", value: byteField("value") };
    }
    if (kind === "dac-stop") {
      return { atSample, kind: "dac-stop" };
    }
    if (kind === "dac-sample") {
      const dataBase64 = raw.dataBase64;
      if (typeof dataBase64 !== "string" || dataBase64.length === 0) {
        throw new Error(`audio command #${index}: dataBase64 must be a non-empty string`);
      }
      if (dataBase64.length > 16_000_000) {
        throw new Error(`audio command #${index}: dataBase64 is too large`);
      }
      let result: { atSample: number; kind: "dac-sample"; dataBase64: string; rate?: number; loop?: boolean; endSample?: number } = {
        atSample,
        kind: "dac-sample",
        dataBase64,
      };
      if (raw.rate !== undefined) {
        if (typeof raw.rate !== "number" || !Number.isFinite(raw.rate) || raw.rate <= 0 || raw.rate > 1_000_000) {
          throw new Error(`audio command #${index}: rate must be a positive number <= 1000000`);
        }
        result = { ...result, rate: raw.rate };
      }
      if (raw.loop !== undefined) {
        if (typeof raw.loop !== "boolean") {
          throw new Error(`audio command #${index}: loop must be a boolean`);
        }
        result = { ...result, loop: raw.loop };
      }
      if (raw.endSample !== undefined) {
        if (typeof raw.endSample !== "number" || !Number.isInteger(raw.endSample) || raw.endSample < atSample) {
          throw new Error(`audio command #${index}: endSample must be an integer >= atSample`);
        }
        result = { ...result, endSample: raw.endSample };
      }
      return result;
    }
    throw new Error(`audio command #${index}: unknown kind ${String(kind)}`);
  };

  interface ActiveDac {
    data: Uint8Array;
    step: number;
    pos: number;
    loop: boolean;
    endSample: number | null;
  }

  class GenesisAudioHardware {
    readonly sampleRate: number;
    readonly cyclesPerFrame: number;
    captureAudio: boolean;
    readonly renderAudio: boolean;
    readonly ym: Ym2612;
    readonly psg: Sn76489;
    private readonly highPassCoefficient: number;
    private hpPrevInputLeft = 0;
    private hpPrevInputRight = 0;
    private hpPrevOutputLeft = 0;
    private hpPrevOutputRight = 0;
    private sampleAccumulatorUnits = 0;
    private totalCycles = 0;
    private generatedAudioSamples = 0;
    private captured: Int16Array | null = null;
    private capturedFrameCount = 0;
    private captureCapacity = 0;
    private commands: AudioCommand[] = [];
    private activeDac: ActiveDac | null = null;
    private outLeftInt = 0;
    private outRightInt = 0;

    constructor(options: GenesisAudioHardwareOptions = {}) {
      if (
        options.sampleRate !== undefined &&
        (typeof options.sampleRate !== "number" || !Number.isFinite(options.sampleRate) || options.sampleRate <= 0)
      ) {
        throw new Error("sampleRate must be a positive number");
      }
      if (
        options.ymClockHz !== undefined &&
        (typeof options.ymClockHz !== "number" || !Number.isFinite(options.ymClockHz) || options.ymClockHz <= 0)
      ) {
        throw new Error("ymClockHz must be a positive number");
      }
      if (
        options.captureInitialCapacity !== undefined &&
        (typeof options.captureInitialCapacity !== "number" ||
          !Number.isInteger(options.captureInitialCapacity) ||
          options.captureInitialCapacity < 1)
      ) {
        throw new Error("captureInitialCapacity must be a positive integer");
      }
      const requested = Number.isFinite(options.sampleRate) ? Math.floor(options.sampleRate as number) : 44100;
      this.sampleRate = requested > 0 ? requested : 44100;
      const cpf = options.cyclesPerFrame ?? 128006;
      if (!Number.isInteger(cpf) || cpf < 1) {
        throw new Error("cyclesPerFrame must be a positive integer");
      }
      this.cyclesPerFrame = cpf;
      this.captureAudio = options.captureAudio === true;
      this.renderAudio = options.renderAudio === true || this.captureAudio;
      this.highPassCoefficient = Math.exp((-2 * Math.PI * HARDWARE_HIGH_PASS_CUTOFF_HZ) / this.sampleRate);
      this.ym = new Ym2612(options.ymClockHz !== undefined ? { clockHz: options.ymClockHz } : {});
      this.ym.setSampleRate(this.sampleRate);
      this.psg = new Sn76489();
      const initial = options.captureInitialCapacity;
      this.captureCapacity = initial !== undefined && Number.isFinite(initial) ? Math.max(1, Math.floor(initial)) : 4096;
      this.captured = this.captureAudio ? new Int16Array(this.captureCapacity * 2) : null;
    }

    get cycles(): number {
      return this.totalCycles;
    }

    get generatedSamples(): number {
      return this.generatedAudioSamples;
    }

    get capturedFrames(): number {
      return this.capturedFrameCount;
    }

    get capturedSamples(): number {
      return this.capturedFrameCount;
    }

    get lastLeft(): number {
      return this.outLeftInt;
    }

    get lastRight(): number {
      return this.outRightInt;
    }

    get pendingCommands(): number {
      return this.commands.length;
    }

    setCaptureAudio(enabled: boolean): void {
      this.captureAudio = enabled === true;
      if (this.captureAudio && !this.captured) {
        this.captureCapacity = Math.max(4096, this.capturedFrameCount);
        this.captured = new Int16Array(this.captureCapacity * 2);
      }
    }

    reset(): void {
      this.ym.reset();
      this.psg.reset();
      this.hpPrevInputLeft = 0;
      this.hpPrevInputRight = 0;
      this.hpPrevOutputLeft = 0;
      this.hpPrevOutputRight = 0;
      this.sampleAccumulatorUnits = 0;
      this.totalCycles = 0;
      this.generatedAudioSamples = 0;
      this.capturedFrameCount = 0;
      this.commands = [];
      this.activeDac = null;
      this.outLeftInt = 0;
      this.outRightInt = 0;
      if (this.captureAudio) {
        this.captured = new Int16Array(this.captureCapacity * 2);
      }
    }

    resetCapture(): void {
      this.capturedFrameCount = 0;
    }

    schedule(commands: AudioCommand[]): void {
      if (!Array.isArray(commands)) throw new Error("audio commands must be an array");
      // Атомарность: сначала валидируем весь пакет, и только потом меняем очередь.
      const normalized: AudioCommand[] = [];
      for (let i = 0; i < commands.length; i++) {
        normalized.push(validateCommand(commands[i], i));
      }
      for (let i = 0; i < normalized.length; i++) this.commands.push(normalized[i]);
      this.commands.sort((a, b) => a.atSample - b.atSample);
    }

    clearCommands(): void {
      this.commands = [];
    }

    hasPendingCommands(): boolean {
      return this.commands.length > 0;
    }

    private applyCommandsForSample(sampleIndex: number): void {
      while (this.commands.length > 0 && this.commands[0].atSample <= sampleIndex) {
        const command = this.commands.shift() as AudioCommand;
        switch (command.kind) {
          case "ym-write":
            this.ym.write(command.port, command.address, command.value);
            break;
          case "ym-address":
            this.ym.writeAddress(command.port, command.value);
            break;
          case "ym-data":
            this.ym.writeData(command.port, command.value);
            break;
          case "psg":
            this.psg.write(command.value);
            break;
          case "dac-stop":
            this.activeDac = null;
            this.ym.write(0, 0x2a, 0x80);
            this.ym.write(0, 0x2b, 0x00);
            break;
          case "dac-sample": {
            const data = CHIP_DECODE_BASE64(command.dataBase64);
            const rate = command.rate !== undefined && command.rate > 0 ? command.rate : 22050;
            if (data.length === 0) {
              this.activeDac = null;
              break;
            }
            this.activeDac = {
              data,
              step: rate / this.sampleRate,
              pos: 0,
              loop: command.loop === true,
              endSample: command.endSample ?? null,
            };
            break;
          }
        }
      }
    }

    private advanceDacForSample(sampleIndex: number): void {
      const dac = this.activeDac;
      if (!dac) return;
      if (dac.endSample !== null && sampleIndex >= dac.endSample) {
        this.activeDac = null;
        this.ym.write(0, 0x2a, 0x80);
        this.ym.write(0, 0x2b, 0x00);
        return;
      }
      let pos = dac.pos;
      if (pos >= dac.data.length) {
        if (!dac.loop) {
          this.activeDac = null;
          this.ym.write(0, 0x2a, 0x80);
          this.ym.write(0, 0x2b, 0x00);
          return;
        }
        pos %= dac.data.length;
      }
      const index = Math.floor(pos);
      const nextIndex = index + 1 < dac.data.length ? index + 1 : dac.loop ? 0 : index;
      const frac = pos - index;
      const value = dac.data[index] * (1 - frac) + dac.data[nextIndex] * frac;
      this.ym.write(0, 0x2b, 0x80);
      this.ym.write(0, 0x2a, Math.max(0, Math.min(255, Math.round(value))));
      dac.pos = pos + dac.step;
    }

    private generateAudioSample(): void {
      const sampleIndex = this.generatedAudioSamples;
      this.applyCommandsForSample(sampleIndex);
      this.advanceDacForSample(sampleIndex);
      this.ym.renderSample(this.sampleRate);
      this.psg.renderSample(this.sampleRate);
      const rawLeft = this.ym.outLeft + this.psg.out;
      const rawRight = this.ym.outRight + this.psg.out;
      const filteredLeft =
        rawLeft - this.hpPrevInputLeft + this.highPassCoefficient * this.hpPrevOutputLeft;
      const filteredRight =
        rawRight - this.hpPrevInputRight + this.highPassCoefficient * this.hpPrevOutputRight;
      this.hpPrevInputLeft = rawLeft;
      this.hpPrevInputRight = rawRight;
      this.hpPrevOutputLeft = filteredLeft;
      this.hpPrevOutputRight = filteredRight;
      const left = CHIP_CLAMP16(filteredLeft);
      const right = CHIP_CLAMP16(filteredRight);
      this.outLeftInt = left;
      this.outRightInt = right;
      this.generatedAudioSamples++;
      if (this.captureAudio && this.captured) {
        if (this.capturedFrameCount >= this.captureCapacity) {
          const nextCapacity = this.captureCapacity * 2;
          const next = new Int16Array(nextCapacity * 2);
          next.set(this.captured);
          this.captured = next;
          this.captureCapacity = nextCapacity;
        }
        this.captured[this.capturedFrameCount * 2] = left;
        this.captured[this.capturedFrameCount * 2 + 1] = right;
        this.capturedFrameCount++;
      }
    }

    advanceCycles(deltaCycles: number): void {
      if (!Number.isFinite(deltaCycles) || deltaCycles <= 0) return;
      this.totalCycles += deltaCycles;
      const denominator = HARDWARE_M68K_CLOCK_NUMERATOR;
      // Точный рациональный аккумулятор: clock M68k = 53693175/7 Гц.
      this.sampleAccumulatorUnits +=
        deltaCycles * this.sampleRate * HARDWARE_M68K_CLOCK_DENOMINATOR;
      if (this.renderAudio) {
        while (this.sampleAccumulatorUnits >= denominator) {
          this.sampleAccumulatorUnits -= denominator;
          this.generateAudioSample();
        }
      } else {
        const generated = Math.floor(this.sampleAccumulatorUnits / denominator);
        if (generated > 0) {
          this.sampleAccumulatorUnits -= generated * denominator;
          this.generatedAudioSamples += generated;
        }
      }
    }

    advanceFrame(frames = 1): void {
      if (!Number.isFinite(frames) || frames < 0) {
        throw new Error("frames must be a non-negative number");
      }
      this.advanceCycles(frames * this.cyclesPerFrame);
    }

    renderSample(): void {
      this.generateAudioSample();
    }

    renderBlockInto(left: Float32Array, right: Float32Array, count = left.length): void {
      if (!Number.isInteger(count) || count < 0 || count > left.length || count > right.length) {
        throw new Error("renderBlockInto count is invalid");
      }
      for (let i = 0; i < count; i++) {
        this.generateAudioSample();
        left[i] = this.outLeftInt / 32768;
        right[i] = this.outRightInt / 32768;
      }
    }

    renderBlock(count: number): RenderedAudioBlock {
      if (!Number.isInteger(count) || count < 0) {
        throw new Error("renderBlock count must be a non-negative integer");
      }
      const left = new Float32Array(count);
      const right = new Float32Array(count);
      this.renderBlockInto(left, right, count);
      return { left, right };
    }

    getCapturedPcm(): Int16Array {
      if (!this.captured || this.capturedFrameCount === 0) return new Int16Array(0);
      return this.captured.slice(0, this.capturedFrameCount * 2);
    }

    getCapturedPcmSlice(fromFrame: number, toFrame: number): Int16Array {
      const start = Math.max(0, Math.min(this.capturedFrameCount, Math.floor(fromFrame)));
      const end = Math.max(start, Math.min(this.capturedFrameCount, Math.floor(toFrame)));
      if (!this.captured || end <= start) return new Int16Array(0);
      return this.captured.slice(start * 2, end * 2);
    }

    summary(): AudioHardwareSummary {
      return {
        sampleRate: this.sampleRate,
        cyclesPerFrame: this.cyclesPerFrame,
        cycles: this.totalCycles,
        generatedSamples: this.generatedAudioSamples,
        capturedSamples: this.capturedFrameCount,
        renderedAudio: this.renderAudio,
        pendingCommands: this.commands.length,
        ym: this.ym.summary(),
        psg: this.psg.summary(),
      };
    }
  }

  return { Ym2612, Sn76489, GenesisAudioHardware };
}
