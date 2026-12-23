// Этап 9.4: регистровая модель SN76489 (PSG Sega Genesis): 3 тональных канала + шум,
// 10-битные делители частоты, 4-битные аттенюаторы (2 дБ/шаг), 15-битный LFSR шума.
// Выход моно (PSG на Genesis слышен в обоих каналах); тактирование — sample-based и детерминированное.

export const PSG_CLOCK_HZ = 3579545;
export const PSG_CHANNELS = 4;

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

export class Sn76489 {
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
