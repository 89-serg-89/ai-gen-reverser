// Этап 16.4: звук ремейка из отчёта sound-map — боевые треки и SFX,
// привязка к сценам/событиям и привязки слоя bindings.
// Модуль браузерно-безопасен (только zod).

import { z } from "zod";
import {
  isSafeRemakeAssetPath,
  remakeAudioCuesSchema,
  remakeBindingSchema,
  type RemakeAudioCues,
} from "./remake-pack.js";

export const REMAKE_AUDIO_SCHEMA_VERSION = 1 as const;
export const REMAKE_AUDIO_FORMAT = "remake-audio" as const;

/** Разбивает стабильный id sound-привязки (`track:<id>`/`sfx:<id>`/...) на префикс и значение. */
export function splitRemakeAudioId(id: string): [string, string] {
  const separator = id.indexOf(":");
  return [id.slice(0, separator), id.slice(separator + 1)];
}

const identifierSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "must contain only letters, digits, '.', '_' or '-'");

const soundMapSongIdSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^song_0x[0-9A-Fa-f]{1,6}_\d+$/, "expected sound-map song id like song_0x0F6363_1");

const hexAddressSchema = z.string().regex(/^0x[0-9a-fA-F]{1,8}$/, "expected hex address like 0x0F6363");

const relativePathSchema = z
  .string()
  .min(1)
  .max(512)
  .refine(isSafeRemakeAssetPath, "expected a safe relative POSIX path");

/** Опции запуска sound-map для извлечения звука ремейка. */
export const remakeAudioSoundMapConfigSchema = z
  .object({
    trace: z.boolean().optional(),
    frames: z.number().int().min(1).max(600).optional(),
    region: z.enum(["ntsc", "pal"]).optional(),
    maxSteps: z.number().int().min(1).max(500_000_000).optional(),
    audioSampleRate: z.number().int().min(1000).max(192_000).optional(),
    maxSongs: z.number().int().min(1).max(256).optional(),
    maxPatchTables: z.number().int().min(1).max(256).optional(),
    musicDurationTicks: z.number().int().min(1).max(100_000).optional(),
    sfxDurationTicks: z.number().int().min(1).max(10_000).optional(),
    maxTraceAddresses: z.number().int().min(1).max(1_000_000).optional(),
  })
  .strict();

const audioTrackSongConfigSchema = z
  .object({
    song: soundMapSongIdSchema,
    title: z.string().min(1).max(160).optional(),
    patches: identifierSchema.optional(),
    durationTicks: z.number().int().min(1).max(1_000_000).optional(),
    loop: z.boolean().optional(),
  })
  .strict();

const audioSfxSongConfigSchema = z
  .object({
    song: soundMapSongIdSchema,
    title: z.string().min(1).max(160).optional(),
    patches: identifierSchema.optional(),
    durationTicks: z.number().int().min(1).max(10_000).optional(),
    loop: z.boolean().optional(),
  })
  .strict();

export type RemakeAudioCuesConfig = RemakeAudioCues;

export const remakeAudioSceneConfigSchema = z
  .object({ music: identifierSchema })
  .strict();

/** Конфиг `remake.audio` из workspace/games-configs/<game>.json. */
export const remakeAudioConfigSchema = z
  .object({
    soundMap: remakeAudioSoundMapConfigSchema.optional(),
    tracks: z.record(identifierSchema, audioTrackSongConfigSchema).default({}),
    sfx: z.record(identifierSchema, audioSfxSongConfigSchema).default({}),
    scenes: z.record(identifierSchema, remakeAudioSceneConfigSchema).default({}),
    cues: remakeAudioCuesSchema.optional(),
    bindings: z.array(remakeBindingSchema).max(64).optional(),
  })
  .strict()
  .superRefine((config, ctx) => {
    const limits: Array<["tracks" | "sfx" | "scenes", number, string]> = [
      ["tracks", 128, "tracks"],
      ["sfx", 256, "sfx"],
      ["scenes", 256, "scenes"],
    ];
    for (const [key, max, label] of limits) {
      if (Object.keys(config[key] ?? {}).length > max) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [key],
          message: `${label} declares more than ${max} entries`,
        });
      }
    }
    for (const id of Object.keys(config.tracks)) {
      if (Object.hasOwn(config.sfx, id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["sfx", id],
          message: `sound id '${id}' is declared in both tracks and sfx`,
        });
      }
    }
    for (const [index, binding] of (config.bindings ?? []).entries()) {
      if (binding.kind !== "sound") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["bindings", index, "kind"],
          message: "remake.audio.bindings supports only kind 'sound'",
        });
        continue;
      }
      const target = splitRemakeAudioId(binding.targetId);
      const source = splitRemakeAudioId(binding.sourceId);
      if (
        !(
          (target[0] === "track" && source[0] === "track") ||
          (target[0] === "sfx" && source[0] === "sfx")
        )
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["bindings", index],
          message: `binding '${binding.id}' must map track:<id> to track:<id> or sfx:<id> to sfx:<id>`,
        });
      }
    }
  });
export type RemakeAudioConfig = z.output<typeof remakeAudioConfigSchema>;

export interface RemakeAudioValidationFailure {
  success: false;
  errors: string[];
}

export type RemakeAudioValidationResult =
  | { success: true; config: RemakeAudioConfig }
  | RemakeAudioValidationFailure;

function formatZodIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const path = issue.path.length > 0 ? issue.path.join(".") : "(root)";
    return `${path}: ${issue.message}`;
  });
}

export function validateRemakeAudioConfig(input: unknown): RemakeAudioValidationResult {
  const result = remakeAudioConfigSchema.safeParse(input);
  if (result.success) return { success: true, config: result.data };
  return { success: false, errors: formatZodIssues(result.error) };
}

export function parseRemakeAudioConfig(input: unknown): RemakeAudioConfig {
  const result = remakeAudioConfigSchema.safeParse(input);
  if (result.success) return result.data;
  throw new Error(`Invalid remake.audio config: ${formatZodIssues(result.error).join("; ")}`);
}

/** Запись трека в манифесте `remake_audio.json`. */
export const remakeAudioManifestTrackSchema = z
  .object({
    id: identifierSchema,
    title: z.string().min(1).max(160).optional(),
    song: soundMapSongIdSchema,
    bankAddress: hexAddressSchema,
    songIdNumber: z.number().int().min(0).max(0xffff),
    durationTicks: z.number().int().min(1).max(1_000_000),
    durationSeconds: z.number().nonnegative(),
    loop: z.boolean().default(true),
    patches: identifierSchema.optional(),
    midiPath: relativePathSchema.optional(),
    warnings: z.array(z.string()).default([]),
  })
  .strict();
export type RemakeAudioManifestTrack = z.output<typeof remakeAudioManifestTrackSchema>;

/** Запись SFX в манифесте `remake_audio.json`. */
export const remakeAudioManifestSfxSchema = z
  .object({
    id: identifierSchema,
    title: z.string().min(1).max(160).optional(),
    song: soundMapSongIdSchema,
    bankAddress: hexAddressSchema,
    songIdNumber: z.number().int().min(0).max(0xffff),
    durationTicks: z.number().int().min(1).max(10_000),
    durationSeconds: z.number().nonnegative(),
    frameClock: z.boolean(),
    loop: z.boolean().default(false),
    patches: identifierSchema.optional(),
  })
  .strict();
export type RemakeAudioManifestSfx = z.output<typeof remakeAudioManifestSfxSchema>;

export const remakeAudioManifestSchema = z
  .object({
    schemaVersion: z.literal(REMAKE_AUDIO_SCHEMA_VERSION),
    format: z.literal(REMAKE_AUDIO_FORMAT),
    game: identifierSchema,
    soundMap: z
      .object({
        driver: z.string().min(1),
        songCount: z.number().int().nonnegative(),
        musicSongCount: z.number().int().nonnegative(),
        sfxSongCount: z.number().int().nonnegative(),
      })
      .strict(),
    tracks: z.array(remakeAudioManifestTrackSchema).max(128),
    sfx: z.array(remakeAudioManifestSfxSchema).max(256),
    scenes: z.record(identifierSchema, remakeAudioSceneConfigSchema).default({}),
    cues: remakeAudioCuesSchema.optional(),
    bindings: z.array(remakeBindingSchema).max(64).optional(),
    warnings: z.array(z.string()).default([]),
  })
  .strict()
  .superRefine((manifest, ctx) => {
    const trackIds = new Set<string>();
    manifest.tracks.forEach((track, index) => {
      if (trackIds.has(track.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["tracks", index, "id"],
          message: `duplicate track id '${track.id}'`,
        });
      }
      trackIds.add(track.id);
    });
    const sfxIds = new Set<string>();
    manifest.sfx.forEach((sfx, index) => {
      if (sfxIds.has(sfx.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["sfx", index, "id"],
          message: `duplicate sfx id '${sfx.id}'`,
        });
      }
      if (trackIds.has(sfx.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["sfx", index, "id"],
          message: `sfx id '${sfx.id}' duplicates a track id`,
        });
      }
      sfxIds.add(sfx.id);
    });
    if (manifest.bindings) {
      const ids = new Set<string>();
      manifest.bindings.forEach((binding, index) => {
        if (ids.has(binding.id)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["bindings", index, "id"],
            message: `duplicate binding id '${binding.id}'`,
          });
        }
        ids.add(binding.id);
        if (binding.kind !== "sound") {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["bindings", index, "kind"],
            message: "remake_audio bindings support only kind 'sound'",
          });
          return;
        }
        const [targetPrefix, targetId] = splitRemakeAudioId(binding.targetId);
        const [sourcePrefix, sourceId] = splitRemakeAudioId(binding.sourceId);
        if (
          ((targetPrefix === "track" && sourcePrefix === "track") ||
            (targetPrefix === "sfx" && sourcePrefix === "sfx")) &&
          targetId.length > 0 &&
          sourceId.length > 0
        ) {
          return;
        }
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["bindings", index],
          message: `binding '${binding.id}' must map track:<id> to track:<id> or sfx:<id> to sfx:<id>`,
        });
      });
    }
  });
export type RemakeAudioManifest = z.output<typeof remakeAudioManifestSchema>;

export function validateRemakeAudioManifest(
  input: unknown,
): { success: true; manifest: RemakeAudioManifest } | RemakeAudioValidationFailure {
  const result = remakeAudioManifestSchema.safeParse(input);
  if (result.success) return { success: true, manifest: result.data };
  return { success: false, errors: formatZodIssues(result.error) };
}

export function parseRemakeAudioManifest(input: unknown): RemakeAudioManifest {
  const result = remakeAudioManifestSchema.safeParse(input);
  if (result.success) return result.data;
  throw new Error(`Invalid remake_audio manifest: ${formatZodIssues(result.error).join("; ")}`);
}

export function parseRemakeAudioManifestJson(text: string): RemakeAudioManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(
      `Invalid remake_audio manifest JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return parseRemakeAudioManifest(parsed);
}
