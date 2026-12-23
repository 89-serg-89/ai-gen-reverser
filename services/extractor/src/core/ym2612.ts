// Этап 9.4: регистровая модель YM2612 (OPN2) для звукового сопроцессора Genesis.
// 6 FM-каналов × 4 оператора, 8 алгоритмов, feedback, TL, ADSR-огибающие (EG),
// LFO (FMS/AMS), stereo pan, DAC на канале 6 (регистры 0x2A/0x2B), таймеры A/B и статус.
// Модель детерминированная, sample-based (не такт-в-такт кремний); SSG-EG и CH3 special mode
// (CSM) отмечены в ограничениях и не разворачиваются.

export const YM_NATIVE_SAMPLE_RATE = 53267;
export const YM_CHANNELS = 6;
export const YM_OPERATORS = 4;

const EG_MAX_ATT = 0x3ff;
const ENV_UNIT_DB = 96 / 1024;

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

export class Ym2612 {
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
      const group = (reg >> 4) - 0x3; // 0..6
      const low = reg & 0x0f;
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
        case 1: // TL
          op.tl = val & 0x7f;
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
    const mask = (value >> 4) & 0x0f;
    channel.keyOnMask = mask;
    // Регистр 0x28 побитово управляет операторами: 1 — key-on, 0 — key-off.
    for (let i = 0; i < YM_OPERATORS; i++) {
      const op = channel.operators[i];
      if ((mask & (1 << i)) === 0) {
        if (op.stage !== 0) op.stage = 4;
        continue;
      }
      this.updateRates(channel, op);
      op.envCounter = 0;
      if (op.ar > 0) {
        const rate = op.arRate;
        if (rate >= 62) {
          op.envAtten = 0;
          op.stage = 2;
        } else {
          op.envAtten = EG_MAX_ATT;
          op.stage = 1;
        }
      } else {
        op.envAtten = EG_MAX_ATT;
        op.stage = 0;
      }
    }
  }

  private keycode(channel: YmChannelState): number {
    return Math.max(0, Math.min(31, (channel.block << 2) | ((channel.fnum >> 8) & 3)));
  }

  private updateRates(channel: YmChannelState, op: YmOperatorState): void {
    const keycode = this.keycode(channel);
    const ksrval = keycode >> (op.ks ^ 3);
    op.arRate = op.ar > 0 ? Math.min(63, op.ar * 2 + ksrval) : 0;
    op.d1rRate = op.d1r > 0 ? Math.min(63, op.d1r * 2 + ksrval) : 0;
    op.d2rRate = op.d2r > 0 ? Math.min(63, op.d2r * 2 + ksrval) : 0;
    op.rrRate = Math.min(63, op.rr * 4 + 2 + ksrval);
    let sustainLevel = op.d1l & 0x0f;
    sustainLevel |= (sustainLevel + 1) & 0x10;
    op.sustainUnits = sustainLevel << 5;
  }

  private clockEnvelope(op: YmOperatorState): void {
    if (op.stage === 0) return;
    op.envCounter = (op.envCounter + 1) >>> 0;
    if (op.stage === 1 && op.envAtten === 0) op.stage = 2;
    if (op.stage === 2 && op.envAtten >= op.sustainUnits) op.stage = 3;
    const rate = op.stage === 1 ? op.arRate : op.stage === 2 ? op.d1rRate : op.stage === 3 ? op.d2rRate : op.rrRate;
    if (rate <= 0) return;
    const rateShift = rate >> 2;
    const shifted = (op.envCounter << rateShift) >>> 0;
    if ((shifted & 0x7ff) !== 0) return;
    const relevantBits = (shifted >>> (rateShift <= 11 ? 11 : rateShift)) & 0x07;
    const increment = attenuationIncrement(rate, relevantBits);
    if (increment === 0) return;
    if (op.stage === 1) {
      op.envAtten = Math.max(0, op.envAtten - ((((op.envAtten + 1) * increment) >> 4) >>> 0));
      if (op.envAtten === 0) op.stage = 2;
    } else {
      op.envAtten = Math.min(EG_MAX_ATT, op.envAtten + increment);
      if (op.stage === 4 && op.envAtten >= EG_MAX_ATT) op.stage = 0;
    }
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
    for (let ci = 0; ci < YM_CHANNELS; ci++) {
      const channel = this.channels[ci];
      // Канал 6 (индекс 5) в режиме DAC отдаёт 8-битный PCM вместо FM.
      if (ci === 5 && this.dacEnabled) {
        // 8-битный unsigned DAC: 0x80 — середина; масштаб согласован с эталоном GPGX.
        const sample = (((this.dacValue & 0xff) - 128) / 128) * 1.28;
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
      if (channel.panLeft) left += fm;
      if (channel.panRight) right += fm;
    }
    // Каждый канал FM ограничен по амплитуде; общий микс масштабируется.
    this.outLeft = Math.max(-4, Math.min(4, left * 0.2));
    this.outRight = Math.max(-4, Math.min(4, right * 0.2));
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
      const totalUnits = Math.min(EG_MAX_ATT, op.envAtten + (op.tl & 0x7f) * 8 + amUnits);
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
