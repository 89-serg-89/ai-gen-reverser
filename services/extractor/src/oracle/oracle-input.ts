import { z } from "zod";

// Этап 9.1: детерминированный ввод оракула — состояние кнопок RetroPad по кадрам
// (имена/номера соответствуют libretro RETRO_DEVICE_ID_JOYPAD_*).
export const ORACLE_RETROPAD_BUTTONS = [
  "b",
  "y",
  "select",
  "start",
  "up",
  "down",
  "left",
  "right",
  "a",
  "x",
  "l",
  "r",
] as const;

export type OracleButton = (typeof ORACLE_RETROPAD_BUTTONS)[number];

export const ORACLE_RETROPAD_BUTTON_IDS: Record<OracleButton, number> = {
  b: 0,
  y: 1,
  select: 2,
  start: 3,
  up: 4,
  down: 5,
  left: 6,
  right: 7,
  a: 8,
  x: 9,
  l: 10,
  r: 11,
};

export const oracleButtonSchema = z.enum(ORACLE_RETROPAD_BUTTONS);

export const oracleInputEventSchema = z
  .object({
    frame: z.number().int().nonnegative(),
    buttons: z.array(oracleButtonSchema).max(ORACLE_RETROPAD_BUTTONS.length),
  })
  .strict();

export const oracleInputScriptSchema = z
  .object({
    schemaVersion: z.literal(1),
    events: z.array(oracleInputEventSchema),
  })
  .strict();

export type OracleInputEvent = z.infer<typeof oracleInputEventSchema>;
export type OracleInputScript = z.infer<typeof oracleInputScriptSchema>;

/** Битовая маска кнопок RetroPad: бит N = кнопка с id N. */
export function buttonsToMask(buttons: readonly OracleButton[]): number {
  let mask = 0;
  for (const button of buttons) {
    const id = ORACLE_RETROPAD_BUTTON_IDS[button];
    if (id === undefined) throw new Error(`Unknown oracle button: ${String(button)}`);
    mask |= 1 << id;
  }
  return mask;
}

/**
 * Валидирует JSON-скрипт ввода: события идут строго по возрастанию кадров (0-based),
 * кнопки в событии уникальны, кадр события внутри прогона (если totalFrames задан).
 * Состояние кнопок из события действует с этого кадра до следующего события.
 */
export function parseOracleInputScript(value: unknown, totalFrames?: number): OracleInputScript {
  const parsed = oracleInputScriptSchema.parse(value);
  let previousFrame = -1;
  for (const event of parsed.events) {
    if (event.frame <= previousFrame) {
      throw new Error(
        `Oracle input events must have strictly increasing unique frames (got frame ${event.frame} after ${previousFrame})`,
      );
    }
    previousFrame = event.frame;
    if (totalFrames !== undefined && event.frame >= totalFrames) {
      throw new Error(`Oracle input event frame ${event.frame} is outside 0..${totalFrames - 1}`);
    }
    if (new Set(event.buttons).size !== event.buttons.length) {
      throw new Error(`Oracle input event at frame ${event.frame} contains duplicate buttons`);
    }
  }
  return {
    schemaVersion: 1,
    events: parsed.events.map((event) => ({ frame: event.frame, buttons: [...event.buttons] })),
  };
}

/** Таблица масок кнопок по кадрам (0..frames-1) для передачи в input_state оракула. */
export function buildOracleInputMaskTable(script: OracleInputScript, frames: number): Uint16Array {
  const masks = new Uint16Array(frames);
  let current = 0;
  let eventIndex = 0;
  for (let frame = 0; frame < frames; frame++) {
    while (eventIndex < script.events.length && script.events[eventIndex].frame === frame) {
      current = buttonsToMask(script.events[eventIndex].buttons);
      eventIndex++;
    }
    masks[frame] = current;
  }
  return masks;
}
