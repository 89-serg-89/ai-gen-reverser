// Этап 7.4: единый SoundBank JSON (музыка, SFX, патчи, PCM-сэмплы, события).
// Модуль браузерно-безопасен (только zod): его импортируют и Node-экспортёр, и рантайм.

import { z } from "zod";

export const SOUND_BANK_SCHEMA_VERSION = 1 as const;

const identifierSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "must contain only letters, digits, '.', '_' or '-'");

const base64Schema = z
  .string()
  .min(1)
  .max(4_000_000)
  .regex(/^[A-Za-z0-9+/]*={0,2}$/, "expected base64 data");

/** 6 байт оператора YM2612: DT/MUL, TL, KS/AR, AM/D1R, D2R, D1L/RR. */
export const fmOperatorSchema = z.object({
  dtMul: z.number().int().min(0).max(255),
  tl: z.number().int().min(0).max(255),
  ksAr: z.number().int().min(0).max(255),
  amD1r: z.number().int().min(0).max(255),
  d2r: z.number().int().min(0).max(255),
  d1lRr: z.number().int().min(0).max(255),
});

export const fmPatchSchema = z.object({
  index: z.number().int().min(0).max(255),
  kind: z.literal("fm"),
  /** Регистр LFO 0x22 (patch byte 1). */
  lfo: z.number().int().min(0).max(255),
  /** Регистр 0xB0: feedback (bits 5..3) + algorithm (bits 2..0). */
  feedbackAlgorithm: z.number().int().min(0).max(255),
  /** Бит 6 байта FB/ALG (GEMS-флаг специального режима канала 3/6). */
  specialMode: z.boolean().default(false),
  /** Регистр 0xB4 (AMS/FMS/стерео). */
  panFms: z.number().int().min(0).max(255),
  operators: z.array(fmOperatorSchema).length(4),
  /** SSG-EG (0 для FM-патчей Dune). */
  ssgEg: z.number().int().min(0).max(255).default(0),
});

export const psgPatchSchema = z.object({
  index: z.number().int().min(0).max(255),
  kind: z.literal("psg"),
  /** tone — квадратный канал, noise — шумовой/ударный. */
  variant: z.enum(["tone", "noise"]),
  /** Сырые параметры записи (до 6 байт). */
  params: z.array(z.number().int().min(0).max(255)).max(16),
});

export const dacPatchSchema = z.object({
  index: z.number().int().min(0).max(255),
  kind: z.literal("dac"),
  /** Режим из записи типа 1 (обычно 0x04). */
  mode: z.number().int().min(0).max(255),
});

export const patchSchema = z.discriminatedUnion("kind", [
  fmPatchSchema,
  psgPatchSchema,
  dacPatchSchema,
]);

export const dacSampleSchema = z.object({
  index: z.number().int().min(0).max(255),
  offset: z.number().int().nonnegative().optional(),
  length: z.number().int().positive().max(1_000_000),
  /** 8-bit unsigned PCM (центр 128) в base64. */
  dataBase64: base64Schema,
});

export const patchSetSchema = z.object({
  id: identifierSchema,
  fmAddress: z.string().optional(),
  psgAddress: z.string().optional(),
  pcmAddress: z.string().optional(),
  patches: z.array(patchSchema),
  /** Сырые записи таблицы PSG-инструментов (для отладки/будущих расширений). */
  psgInstruments: z.array(z.array(z.number().int().min(0).max(255))).optional(),
  dacSamples: z.array(dacSampleSchema).optional(),
});

export const soundBankNoteSchema = z
  .object({
    track: z.number().int().min(0).max(255),
    startSeconds: z.number().nonnegative(),
    endSeconds: z.number().nonnegative(),
    pitch: z.number().int().min(0).max(127),
    velocity: z.number().int().min(1).max(127),
    instrument: z.number().int().min(0).max(255).nullable().optional(),
    pan: z.number().int().min(0).max(255).optional(),
    frameClock: z.boolean().default(false),
  })
  .superRefine((note, ctx) => {
    if (note.endSeconds < note.startSeconds) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["endSeconds"],
        message: "endSeconds must be >= startSeconds",
      });
    }
  });

export const soundBankTempoEventSchema = z.object({
  tick: z.number().int().nonnegative(),
  value: z.number().int().min(0).max(255),
  timeSeconds: z.number().nonnegative(),
});

export const soundBankTrackSchema = z.object({
  index: z.number().int().min(0).max(255),
  frameClock: z.boolean().default(false),
  noteCount: z.number().int().nonnegative(),
  trackCount: z.number().int().positive().optional(),
});

export const soundBankSongSchema = z.object({
  id: identifierSchema,
  title: z.string().min(1).optional(),
  kind: z.enum(["music", "sfx"]),
  bankAddress: z.string().min(1).optional(),
  songId: z.number().int().min(0).optional(),
  patchSet: identifierSchema,
  frameClock: z.boolean().default(false),
  durationSeconds: z.number().positive().max(3600),
  loop: z.boolean().default(false),
  tempoEvents: z.array(soundBankTempoEventSchema).default([]),
  tracks: z.array(soundBankTrackSchema).default([]),
  notes: z.array(soundBankNoteSchema).default([]),
});

export const soundBankSchema = z
  .object({
    schemaVersion: z.literal(SOUND_BANK_SCHEMA_VERSION),
    game: identifierSchema,
    patchSets: z.array(patchSetSchema).min(1).max(64),
    songs: z.array(soundBankSongSchema).max(256),
  })
  .superRefine((bank, ctx) => {
    const issues: string[] = [];
    const seenPatchSets = new Set<string>();
    const patchSetIds = new Set<string>();
    bank.patchSets.forEach((set, index) => {
      if (seenPatchSets.has(set.id)) {
        issues.push(`patchSets[${index}]: duplicate patchSet id '${set.id}'`);
      }
      seenPatchSets.add(set.id);
      patchSetIds.add(set.id);
      const seenPatch = new Set<number>();
      set.patches.forEach((patch, patchIndex) => {
        if (seenPatch.has(patch.index)) {
          issues.push(`patchSets[${index}].patches[${patchIndex}]: duplicate patch index ${patch.index}`);
        }
        seenPatch.add(patch.index);
      });
    });
    const seenSongs = new Set<string>();
    bank.songs.forEach((song, index) => {
      if (seenSongs.has(song.id)) issues.push(`songs[${index}]: duplicate song id '${song.id}'`);
      seenSongs.add(song.id);
      if (!patchSetIds.has(song.patchSet)) {
        issues.push(`songs[${index}].patchSet: patchSet '${song.patchSet}' is not declared in patchSets[]`);
      }
      song.notes.forEach((note, noteIndex) => {
        if (note.instrument !== undefined && note.instrument !== null) {
          const set = bank.patchSets.find((candidate) => candidate.id === song.patchSet);
          if (set && !set.patches.some((patch) => patch.index === note.instrument)) {
            issues.push(
              `songs[${index}].notes[${noteIndex}].instrument: patch ${note.instrument} is not declared in patchSet '${song.patchSet}'`,
            );
          }
        }
      });
    });
    for (const issue of issues) {
      const [issuePath, ...rest] = issue.split(": ");
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: issuePath ? issuePath.split(".") : [],
        message: rest.join(": ") || issue,
      });
    }
  });

export type FmOperator = z.infer<typeof fmOperatorSchema>;
export type FmPatch = z.infer<typeof fmPatchSchema>;
export type PsgPatch = z.infer<typeof psgPatchSchema>;
export type DacPatch = z.infer<typeof dacPatchSchema>;
export type SoundPatch = z.infer<typeof patchSchema>;
export type DacSample = z.infer<typeof dacSampleSchema>;
export type SoundBankPatchSet = z.infer<typeof patchSetSchema>;
export type SoundBankNote = z.infer<typeof soundBankNoteSchema>;
export type SoundBankTempoEvent = z.infer<typeof soundBankTempoEventSchema>;
export type SoundBankTrack = z.infer<typeof soundBankTrackSchema>;
export type SoundBankSong = z.infer<typeof soundBankSongSchema>;
export type SoundBank = z.output<typeof soundBankSchema>;

export class SoundBankValidationError extends Error {
  readonly issues: string[];

  constructor(issues: string[]) {
    super(`Invalid sound bank: ${issues.join("; ")}`);
    this.name = "SoundBankValidationError";
    this.issues = issues;
  }
}

export type SoundBankValidationResult =
  | { success: true; bank: SoundBank }
  | { success: false; errors: string[] };

function formatIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const path = issue.path.length > 0 ? issue.path.join(".") : "(root)";
    return `${path}: ${issue.message}`;
  });
}

export function validateSoundBank(input: unknown): SoundBankValidationResult {
  const result = soundBankSchema.safeParse(input);
  if (result.success) return { success: true, bank: result.data as SoundBank };
  return { success: false, errors: formatIssues(result.error) };
}

export function parseSoundBank(input: unknown): SoundBank {
  const result = soundBankSchema.safeParse(input);
  if (!result.success) throw new SoundBankValidationError(formatIssues(result.error));
  return result.data as SoundBank;
}

export function parseSoundBankJson(text: string): SoundBank {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new SoundBankValidationError([
      `JSON parse error: ${error instanceof Error ? error.message : String(error)}`,
    ]);
  }
  return parseSoundBank(parsed);
}
