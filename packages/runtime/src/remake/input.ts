// Этап 7.1: ввод клавиатуры/геймпада для браузерного рантайма ремейка.
// Чистые функции (маска кнопок, маппинг клавиш/геймпада) отделены от DOM-адаптера.

export const INPUT_BUTTONS = ["up", "down", "left", "right", "a", "b", "c", "start", "x", "y", "z", "mode"] as const;
export type InputButton = (typeof INPUT_BUTTONS)[number];

export const INPUT_BIT: Record<InputButton, number> = {
  up: 1 << 0,
  down: 1 << 1,
  left: 1 << 2,
  right: 1 << 3,
  a: 1 << 4,
  b: 1 << 5,
  c: 1 << 6,
  start: 1 << 7,
  x: 1 << 8,
  y: 1 << 9,
  z: 1 << 10,
  mode: 1 << 11,
};

export const INPUT_UP = INPUT_BIT.up;
export const INPUT_DOWN = INPUT_BIT.down;
export const INPUT_LEFT = INPUT_BIT.left;
export const INPUT_RIGHT = INPUT_BIT.right;
export const INPUT_A = INPUT_BIT.a;
export const INPUT_B = INPUT_BIT.b;
export const INPUT_C = INPUT_BIT.c;
export const INPUT_START = INPUT_BIT.start;
export const INPUT_X = INPUT_BIT.x;
export const INPUT_Y = INPUT_BIT.y;
export const INPUT_Z = INPUT_BIT.z;
export const INPUT_MODE = INPUT_BIT.mode;

/** Общая маска логических кнопок (12 бит: 8 кнопок 3-button + X/Y/Z/Mode). */
export const INPUT_MASK_ALL = 0x0fff;

/** Маска ввода (битовая, детерминированная). */
export class InputState {
  private bits = 0;

  get mask(): number {
    return this.bits;
  }

  set(button: InputButton, pressed: boolean): void {
    const bit = INPUT_BIT[button];
    if (pressed) this.bits |= bit;
    else this.bits &= ~bit;
  }

  setMask(mask: number): void {
    this.bits = mask & INPUT_MASK_ALL;
  }

  isDown(button: InputButton): boolean {
    return (this.bits & INPUT_BIT[button]) !== 0;
  }

  clear(): void {
    this.bits = 0;
  }

  /** Список нажатых кнопок в стабильном порядке (для статуса/отладки). */
  pressedButtons(): InputButton[] {
    return INPUT_BUTTONS.filter((button) => this.isDown(button));
  }
}

const KEY_TO_BUTTON: Record<string, InputButton> = {
  ArrowUp: "up",
  KeyW: "up",
  ArrowDown: "down",
  KeyS: "down",
  ArrowLeft: "left",
  KeyA: "left",
  ArrowRight: "right",
  KeyD: "right",
  KeyZ: "a",
  KeyJ: "a",
  KeyX: "b",
  KeyK: "b",
  KeyC: "c",
  KeyL: "c",
  KeyV: "x",
  KeyB: "y",
  KeyN: "z",
  KeyM: "mode",
  Enter: "start",
  Space: "start",
};

export function keyboardCodeToButton(code: string): InputButton | null {
  return KEY_TO_BUTTON[code] ?? null;
}

export interface GamepadLike {
  buttons?: ReadonlyArray<{ pressed?: boolean }>;
  axes?: ReadonlyArray<number>;
  connected?: boolean;
}

/** Стандартный маппинг W3C Gamepad: 0=A, 1=B, 2/3=C, 4=X, 5=Y, 6=Z, 7=Mode, 9=Start, 12..15 d-pad. */
export function gamepadMask(gamepad: GamepadLike | null | undefined): number {
  if (!gamepad) return 0;
  if (gamepad.connected === false) return 0;
  const buttons = gamepad.buttons ?? [];
  const pressed = (index: number) => buttons[index]?.pressed === true;
  const axes = gamepad.axes ?? [];
  const axisX = typeof axes[0] === "number" ? axes[0] : 0;
  const axisY = typeof axes[1] === "number" ? axes[1] : 0;
  const threshold = 0.5;

  let mask = 0;
  if (pressed(12) || axisY <= -threshold) mask |= INPUT_UP;
  if (pressed(13) || axisY >= threshold) mask |= INPUT_DOWN;
  if (pressed(14) || axisX <= -threshold) mask |= INPUT_LEFT;
  if (pressed(15) || axisX >= threshold) mask |= INPUT_RIGHT;
  if (pressed(0)) mask |= INPUT_A;
  if (pressed(1)) mask |= INPUT_B;
  if (pressed(2) || pressed(3)) mask |= INPUT_C;
  if (pressed(4)) mask |= INPUT_X;
  if (pressed(5)) mask |= INPUT_Y;
  if (pressed(6)) mask |= INPUT_Z;
  if (pressed(7)) mask |= INPUT_MODE;
  if (pressed(9)) mask |= INPUT_START;
  return mask;
}

export interface KeyboardTargetLike {
  addEventListener: (type: string, listener: (event: unknown) => void) => void;
  removeEventListener: (type: string, listener: (event: unknown) => void) => void;
}

interface KeyboardEventLike {
  code?: string;
  preventDefault?: () => void;
}

/** Подключает обработчики keydown/keyup к target (window/document) и возвращает функцию отписки. */
export function attachKeyboardInput(target: KeyboardTargetLike, state: InputState): () => void {
  const onKeyDown = (raw: unknown) => {
    const event = raw as KeyboardEventLike;
    const button = typeof event.code === "string" ? keyboardCodeToButton(event.code) : null;
    if (!button) return;
    state.set(button, true);
    event.preventDefault?.();
  };
  const onKeyUp = (raw: unknown) => {
    const event = raw as KeyboardEventLike;
    const button = typeof event.code === "string" ? keyboardCodeToButton(event.code) : null;
    if (!button) return;
    state.set(button, false);
    event.preventDefault?.();
  };
  target.addEventListener("keydown", onKeyDown);
  target.addEventListener("keyup", onKeyUp);
  return () => {
    target.removeEventListener("keydown", onKeyDown);
    target.removeEventListener("keyup", onKeyUp);
  };
}
