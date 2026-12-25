// Этап 12.3: модель геймпада Sega Genesis 3/6 кнопок (TH-протокол MK-1653-50).
// Браузерно-безопасно: чистые функции и класс без DOM/Node.
// Оригинальная реализация документированного протокола; поведение сверено с
// dev-only эталоном Genesis Plus GX (см. knowledge/input-regions-saves.md),
// исходник/таблицы эталона в репозиторий не переносились.
// Раскладка бит `GenesisPadButtons` выбрана совместимой с входными масками
// Genesis Plus GX: U/D/L/R/B/C/A/Start/X/Y/Z/Mode.
// Протокол реализует TH-фазы (без 172-тактовой задержки TH); таймаут 25 кадров
// реализован в onFrame().

export const GENESIS_PAD_BUTTON = {
  up: 0x0001,
  down: 0x0002,
  left: 0x0004,
  right: 0x0008,
  b: 0x0010,
  c: 0x0020,
  a: 0x0040,
  start: 0x0080,
  x: 0x0100,
  y: 0x0200,
  z: 0x0400,
  mode: 0x0800,
} as const;

export const GENESIS_PAD_BUTTON_MASK = 0x0fff;

export type GenesisControllerType = "3-button" | "6-button";

/** Раскладка маски InputState/Remake Runtime (up=1..mode=2048) -> биты геймпада Genesis. */
export function genesisPadButtonsFromInputMask(inputMask: number): number {
  const mask = (Math.trunc(inputMask) || 0) & 0x0fff;
  let buttons = 0;
  if (mask & 0x0001) buttons |= GENESIS_PAD_BUTTON.up;
  if (mask & 0x0002) buttons |= GENESIS_PAD_BUTTON.down;
  if (mask & 0x0004) buttons |= GENESIS_PAD_BUTTON.left;
  if (mask & 0x0008) buttons |= GENESIS_PAD_BUTTON.right;
  if (mask & 0x0010) buttons |= GENESIS_PAD_BUTTON.a;
  if (mask & 0x0020) buttons |= GENESIS_PAD_BUTTON.b;
  if (mask & 0x0040) buttons |= GENESIS_PAD_BUTTON.c;
  if (mask & 0x0080) buttons |= GENESIS_PAD_BUTTON.start;
  if (mask & 0x0100) buttons |= GENESIS_PAD_BUTTON.x;
  if (mask & 0x0200) buttons |= GENESIS_PAD_BUTTON.y;
  if (mask & 0x0400) buttons |= GENESIS_PAD_BUTTON.z;
  if (mask & 0x0800) buttons |= GENESIS_PAD_BUTTON.mode;
  return buttons;
}

/** Обратное преобразование бит геймпада Genesis -> маска InputState. */
export function inputMaskFromGenesisPadButtons(buttons: number): number {
  const mask = (Math.trunc(buttons) || 0) & GENESIS_PAD_BUTTON_MASK;
  let input = 0;
  if (mask & GENESIS_PAD_BUTTON.up) input |= 0x0001;
  if (mask & GENESIS_PAD_BUTTON.down) input |= 0x0002;
  if (mask & GENESIS_PAD_BUTTON.left) input |= 0x0004;
  if (mask & GENESIS_PAD_BUTTON.right) input |= 0x0008;
  if (mask & GENESIS_PAD_BUTTON.a) input |= 0x0010;
  if (mask & GENESIS_PAD_BUTTON.b) input |= 0x0020;
  if (mask & GENESIS_PAD_BUTTON.c) input |= 0x0040;
  if (mask & GENESIS_PAD_BUTTON.start) input |= 0x0080;
  if (mask & GENESIS_PAD_BUTTON.x) input |= 0x0100;
  if (mask & GENESIS_PAD_BUTTON.y) input |= 0x0200;
  if (mask & GENESIS_PAD_BUTTON.z) input |= 0x0400;
  if (mask & GENESIS_PAD_BUTTON.mode) input |= 0x0800;
  return input;
}

export interface GenesisControllerPadState {
  type: GenesisControllerType;
  buttons: number;
  th: boolean;
  counter: number;
  timeout: number;
}

/**
 * Геймпад Genesis: активный-low байт порта данных (0xA10003/05/07) по TH,
 * для 6-кнопочного — возврат X/Y/Z/Mode на 4-й высокой фазе TH.
 * Вход `writePort` повторяет логику gamepad_write: dataRegister — байт порта
 * данных, controlRegister — байт управления (бит 6 — TH как выход).
 */
export class GenesisControllerPad {
  type: GenesisControllerType;
  buttons = 0;
  th = true;
  /** Счётчик TH-фаз 6-кнопочного пада (0..8, как в GPGX). */
  counter = 0;
  /** Кадров без переключения TH; после 25 сбрасывает counter (gamepad_refresh). */
  timeout = 0;

  constructor(options: { type?: GenesisControllerType; buttons?: number } = {}) {
    this.type = options.type ?? "3-button";
    if (this.type !== "3-button" && this.type !== "6-button") {
      throw new Error("controller type must be '3-button' or '6-button'");
    }
    this.buttons = (Math.trunc(options.buttons ?? 0) || 0) & GENESIS_PAD_BUTTON_MASK;
  }

  setButtons(buttons: number): void {
    this.buttons = (Math.trunc(buttons) || 0) & GENESIS_PAD_BUTTON_MASK;
  }

  setInputMask(inputMask: number): void {
    this.setButtons(genesisPadButtonsFromInputMask(inputMask));
  }

  setType(type: GenesisControllerType): void {
    if (type !== "3-button" && type !== "6-button") {
      throw new Error("controller type must be '3-button' or '6-button'");
    }
    if (this.type !== type) {
      this.type = type;
      this.counter = 0;
    }
  }

  /** Сброс геймпада (TH по умолчанию подтянут высоко, кнопки отпущены). */
  reset(): void {
    this.buttons = 0;
    this.th = true;
    this.counter = 0;
    this.timeout = 0;
  }

  /**
   * Запись в регистры порта (порт данных и/или управление), как gamepad_write.
   * Вызывается при записи в 0xA10003/05/07 (data) или 0xA10009/0B/0D (control).
   */
  writePort(dataRegister: number, controlRegister: number): void {
    const mask = controlRegister & 0xff;
    let nextTh: boolean;
    if ((mask & 0x40) !== 0) {
      // TH настроен как выход: уровень берётся из бита 6 регистра данных.
      nextTh = (dataRegister & 0x40) !== 0;
      if (nextTh && !this.th && this.type === "6-button" && this.counter < 8) {
        this.counter += 2;
        this.timeout = 0;
      }
    } else {
      // TH не настроен как выход — линия подтянута высоко.
      nextTh = true;
    }
    this.th = nextTh;
  }

  /** Чтение байта порта данных (активный-low; D7 не подключён = 0). */
  read(): number {
    const base = this.th ? 0x7f : 0x3f;
    const pad = this.buttons;
    const step = this.counter | (this.th ? 1 : 0);
    // TH=1: ?1CBRLDU; TH=0: ?0SA00DU (L/R при TH=0 не отдаются, биты 2..3 = 0).
    if (step === 4) {
      // Третья низкая фаза 6-кнопочного: ?0SA0000.
      return (base & ~(((pad >> 2) & 0x30) | 0x0f)) & 0x3f;
    }
    if (step === 7) {
      // Четвёртая высокая фаза: ?1CBMXYZ.
      return (base & ~((pad & 0x30) | ((pad >> 8) & 0x0f))) & 0x7f;
    }
    if (step === 6) {
      // Четвёртая низкая фаза: ?0SA1111.
      return (base & ~((pad >> 2) & 0x30)) & 0x3f;
    }
    if (this.th) {
      return (base & ~(pad & 0x3f)) & 0x7f;
    }
    return (base & ~((pad & 0x03) | ((pad >> 2) & 0x30) | 0x0c)) & 0x3f;
  }

  /** Вызывается на границе кадра: сбрасывает счётчик после 25 кадров без TH-переключений. */
  onFrame(): void {
    this.timeout++;
    if (this.timeout > 25) {
      this.counter = 0;
      this.timeout = 0;
    }
  }

  state(): GenesisControllerPadState {
    return {
      type: this.type,
      buttons: this.buttons,
      th: this.th,
      counter: this.counter,
      timeout: this.timeout,
    };
  }

  loadState(state: GenesisControllerPadState): void {
    if (state.type !== "3-button" && state.type !== "6-button") {
      throw new Error("controller type must be '3-button' or '6-button'");
    }
    const counter = Math.trunc(state.counter);
    if (!Number.isInteger(counter) || counter < 0 || counter > 8 || (counter & 1) !== 0) {
      throw new Error("controller counter must be an even integer in 0..8");
    }
    const timeout = Math.trunc(state.timeout);
    if (!Number.isInteger(timeout) || timeout < 0) {
      throw new Error("controller timeout must be a non-negative integer");
    }
    this.type = state.type;
    this.buttons = (Math.trunc(state.buttons) || 0) & GENESIS_PAD_BUTTON_MASK;
    this.th = state.th === true;
    this.counter = counter;
    this.timeout = timeout;
  }
}
