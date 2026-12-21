// Этап 7.1: детерминированный игровой цикл с фиксированным шагом (без Node/DOM зависимостей).

export const FIXED_STEP_SECONDS = 1 / 60;
export const DEFAULT_MAX_FRAME_SECONDS = 0.25;

export interface FixedStepLoopOptions {
  stepSeconds?: number;
  /** Ограничение «долгого кадра» (вкладка была скрыта и т.п.), чтобы не копить шаги. */
  maxFrameSeconds?: number;
}

/**
 * Накапливает реальное время и вызывает update ровно с фиксированным stepSeconds.
 * Детерминизм: при одинаковой последовательности delta результат (число шагов/время) одинаков.
 */
export class FixedStepLoop {
  readonly stepSeconds: number;
  readonly maxFrameSeconds: number;
  private accumulator = 0;
  private elapsed = 0;
  private steps = 0;

  constructor(options: FixedStepLoopOptions = {}) {
    const step = options.stepSeconds ?? FIXED_STEP_SECONDS;
    const maxFrame = options.maxFrameSeconds ?? DEFAULT_MAX_FRAME_SECONDS;
    if (!Number.isFinite(step) || step <= 0) throw new Error("stepSeconds must be a positive finite number");
    if (!Number.isFinite(maxFrame) || maxFrame < step) {
      throw new Error("maxFrameSeconds must be a finite number >= stepSeconds");
    }
    this.stepSeconds = step;
    this.maxFrameSeconds = maxFrame;
  }

  /** Сколько fixed-шагов выполнено с последнего reset(). */
  get stepCount(): number {
    return this.steps;
  }

  /** Суммарное виртуальное время выполненных шагов (секунды). */
  get time(): number {
    return this.elapsed;
  }

  /** Остаток аккумулятора, ещё не превращённый в шаг (секунды). */
  get remainder(): number {
    return this.accumulator;
  }

  reset(): void {
    this.accumulator = 0;
    this.elapsed = 0;
    this.steps = 0;
  }

  /**
   * Продвигает цикл на deltaSeconds (например, из requestAnimationFrame).
   * Отрицательные/NaN/0 значения игнорируются; слишком большой delta обрезается maxFrameSeconds.
   * Возвращает число выполненных fixed-шагов.
   */
  advance(deltaSeconds: number, update: (stepSeconds: number) => void): number {
    if (!Number.isFinite(deltaSeconds) || deltaSeconds <= 0) return 0;
    this.accumulator += Math.min(deltaSeconds, this.maxFrameSeconds);
    const epsilon = this.stepSeconds * 1e-9;
    let executed = 0;
    while (this.accumulator + epsilon >= this.stepSeconds) {
      this.accumulator -= this.stepSeconds;
      if (this.accumulator < 0) this.accumulator = 0;
      this.elapsed = (this.steps + 1) * this.stepSeconds;
      this.steps++;
      executed++;
      update(this.stepSeconds);
    }
    return executed;
  }
}
