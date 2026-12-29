// Этап 16.4: звук ремейка из отчёта sound-map.
// Отбирает боевые треки/SFX по стабильным id sound-map (`song_0x..._N`),
// достраивает общий SoundBank (существующие sounds.music/sfx + новые записи),
// пишет MIDI для музыкальных треков и манифест `sounds/remake_audio.json`
// (треки, SFX, привязка к сценам/событиям, bindings). Node-only модуль.

import * as fs from "fs";
import * as path from "path";
import {
  REMAKE_AUDIO_FORMAT,
  REMAKE_AUDIO_SCHEMA_VERSION,
  parseRemakeAudioConfig,
  parseRemakeAudioManifest,
  splitRemakeAudioId,
  type RemakeAudioConfig,
  type RemakeAudioCuesConfig,
  type RemakeAudioManifest,
  type RemakeAudioManifestSfx,
  type RemakeAudioManifestTrack,
} from "@ai-gen-reverser/contracts/remake-audio.js";
import type { GameSoundConfig } from "@ai-gen-reverser/contracts/types.js";
import type { RemakeBinding } from "@ai-gen-reverser/contracts/remake-pack.js";
import {
  analyzeRomSoundMap,
  type SoundMapOptions,
  type SoundMapReport,
  type SoundMapSongCandidate,
} from "./sound-map.js";
import { buildSoundBankFromConfig } from "./audio-extract.js";
import { parseAddress } from "./gfx.js";
import { convertGemsSongToMidi } from "./midi.js";
import { toSnakeCase } from "./text.js";

export interface ExtractRemakeAudioOptions {
  game: string;
  /** Конфиг `remake.audio` из workspace/games-configs/<game>.json. */
  config: unknown;
  /** Каталог `extracted/<game>/sounds` (проверяется CLI path-guard). */
  outputDir: string;
  /** Существующая секция `sounds` игры (патчи, старые треки/SFX) для объединённого SoundBank. */
  soundsConfig?: GameSoundConfig;
  /** Готовый отчёт sound-map (для тестов/повторного использования); иначе рассчитывается по ROM. */
  soundMap?: SoundMapReport;
}

export interface ExtractRemakeAudioResult {
  manifest: RemakeAudioManifest;
  manifestPath: string;
  soundBankPath: string;
  midiPaths: string[];
}

interface ResolvedSong {
  song: SoundMapSongCandidate;
  patches?: string;
}

function soundMapOptionsFromConfig(config: RemakeAudioConfig): SoundMapOptions {
  return { ...(config.soundMap ?? {}) };
}

function resolveSong(
  report: SoundMapReport,
  id: string,
  expectedKind: "music" | "sfx",
  label: string,
): SoundMapSongCandidate {
  const song = report.songs.find((candidate) => candidate.id === id);
  if (!song) {
    throw new Error(
      `remake.audio: ${label} references sound-map song '${id}' not found in report ` +
        `(${report.songs.length} candidate(s); run with trace/maxSongs options or check id)`,
    );
  }
  if (song.kind !== expectedKind) {
    throw new Error(
      `remake.audio: ${label} song '${id}' has kind '${song.kind}', expected '${expectedKind}'`,
    );
  }
  return song;
}

function validateSoundReferences(
  config: RemakeAudioConfig,
  trackIds: ReadonlySet<string>,
  sfxIds: ReadonlySet<string>,
): void {
  for (const [sceneId, entry] of Object.entries(config.scenes)) {
    if (!trackIds.has(entry.music)) {
      throw new Error(
        `remake.audio.scenes.${sceneId}: track '${entry.music}' is not declared in tracks or sounds.music`,
      );
    }
  }
  for (const [cue, id] of Object.entries(config.cues ?? {})) {
    if (id !== undefined && !sfxIds.has(id)) {
      throw new Error(
        `remake.audio.cues.${cue}: sfx '${id}' is not declared in sfx or sounds.sfx`,
      );
    }
  }
  for (const binding of config.bindings ?? []) {
    const [targetPrefix, targetId] = splitRemakeAudioId(binding.targetId);
    const [sourcePrefix, sourceId] = splitRemakeAudioId(binding.sourceId);
    const known = targetPrefix === "track" ? trackIds : sfxIds;
    for (const [prefix, id] of [
      [targetPrefix, targetId],
      [sourcePrefix, sourceId],
    ] as const) {
      if (prefix !== targetPrefix || !known.has(id)) {
        throw new Error(
          `remake.audio.bindings '${binding.id}': undeclared ${prefix} '${id}' in ${binding.targetId} -> ${binding.sourceId}`,
        );
      }
    }
  }
}

function pickCues(config: RemakeAudioConfig): RemakeAudioCuesConfig | undefined {
  if (!config.cues) return undefined;
  const cues: RemakeAudioCuesConfig = {};
  for (const key of ["start", "shot", "hit", "enemyDown", "victory", "defeat"] as const) {
    const value = config.cues[key];
    if (value !== undefined) cues[key] = value;
  }
  return Object.keys(cues).length > 0 ? cues : undefined;
}

/**
 * Извлекает `remake.audio`: песни из sound-map → SoundBank/MIDI + манифест.
 * Детерминирован: порядок ключей конфига сохраняется; повторный запуск перезаписывает файлы.
 */
export function extractRemakeAudio(
  rom: Buffer,
  options: ExtractRemakeAudioOptions,
): ExtractRemakeAudioResult {
  if (rom.length === 0) throw new Error("remake.audio: ROM is empty");
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(options.game)) {
    throw new Error(`remake.audio: invalid game id '${options.game}'`);
  }
  const config = parseRemakeAudioConfig(options.config);
  const report =
    options.soundMap ?? analyzeRomSoundMap(rom, soundMapOptionsFromConfig(config)).report;
  const warnings: string[] = [];
  const soundsConfig: GameSoundConfig = options.soundsConfig ?? {};
  const patchConfigs = soundsConfig.patches ?? {};
  if (Object.keys(patchConfigs).length === 0 && (Object.keys(config.tracks).length > 0 || Object.keys(config.sfx).length > 0)) {
    throw new Error(
      "remake.audio requires sounds.patches.<set> { fmTableAddress, psgTableAddress?, pcmTableAddress? } to build the SoundBank",
    );
  }

  const derivedMusic: NonNullable<GameSoundConfig["music"]> = {};
  const derivedSfx: NonNullable<GameSoundConfig["sfx"]> = {};
  const resolvedTracks: Array<{ id: string; resolved: ResolvedSong; durationTicks: number; loop: boolean }> = [];
  const resolvedSfx: Array<{ id: string; resolved: ResolvedSong; durationTicks: number; loop: boolean }> = [];

  for (const [id, entry] of Object.entries(config.tracks)) {
    const song = resolveSong(report, entry.song, "music", `tracks.${id}`);
    const durationTicks = entry.durationTicks ?? song.durationTicks;
    const loop = entry.loop !== false;
    if (soundsConfig.music && Object.hasOwn(soundsConfig.music, id)) {
      warnings.push(`tracks.${id}: overrides sounds.music.${id}`);
    }
    derivedMusic[id] = {
      ...(entry.title !== undefined ? { title: entry.title } : { title: id }),
      bankAddress: song.hexBankAddress,
      songId: song.songId,
      durationTicks,
      ...(entry.patches !== undefined ? { patches: entry.patches } : {}),
    };
    resolvedTracks.push({ id, resolved: { song, ...(entry.patches !== undefined ? { patches: entry.patches } : {}) }, durationTicks, loop });
  }

  for (const [id, entry] of Object.entries(config.sfx)) {
    const song = resolveSong(report, entry.song, "sfx", `sfx.${id}`);
    const durationTicks = entry.durationTicks ?? song.durationTicks;
    const loop = entry.loop === true;
    if (soundsConfig.sfx && Object.hasOwn(soundsConfig.sfx, id)) {
      warnings.push(`sfx.${id}: overrides sounds.sfx.${id}`);
    }
    derivedSfx[id] = {
      ...(entry.title !== undefined ? { title: entry.title } : { title: id }),
      bankAddress: song.hexBankAddress,
      songId: song.songId,
      durationTicks,
      loop,
      ...(entry.patches !== undefined ? { patches: entry.patches } : {}),
    };
    resolvedSfx.push({ id, resolved: { song, ...(entry.patches !== undefined ? { patches: entry.patches } : {}) }, durationTicks, loop });
  }

  const mergedSounds: GameSoundConfig = {
    ...soundsConfig,
    music: { ...(soundsConfig.music ?? {}), ...derivedMusic },
    sfx: { ...(soundsConfig.sfx ?? {}), ...derivedSfx },
  };

  const trackIds = new Set(Object.keys(mergedSounds.music ?? {}));
  const sfxIds = new Set(Object.keys(mergedSounds.sfx ?? {}));
  validateSoundReferences(config, trackIds, sfxIds);

  const built = buildSoundBankFromConfig({
    rom,
    game: options.game,
    sounds: mergedSounds,
    includeMusic: true,
    includeSfx: true,
    parseAddress,
  });
  // Предупреждения патч-таблиц остаются в sound_bank.json; в манифест не дублируем.

  fs.mkdirSync(options.outputDir, { recursive: true });
  const soundBankPath = path.join(options.outputDir, "sound_bank.json");
  // Компактный JSON: SoundBank с несколькими треками иначе раздувает пак отступами.
  fs.writeFileSync(soundBankPath, `${JSON.stringify(built.bank)}\n`, "utf8");

  const manifestTracks: RemakeAudioManifestTrack[] = [];
  const midiPaths: string[] = [];
  const usedMidiFiles = new Map<string, string>();
  for (const entry of resolvedTracks) {
    const song = entry.resolved.song;
    const fileKey = toSnakeCase(entry.id) || "track";
    const previous = usedMidiFiles.get(fileKey);
    if (previous) {
      throw new Error(`remake.audio: tracks '${previous}' and '${entry.id}' map to the same MIDI file '${fileKey}.mid'`);
    }
    usedMidiFiles.set(fileKey, entry.id);
    let midiPath: string | undefined;
    const trackWarnings: string[] = [];
    try {
      const converted = convertGemsSongToMidi(rom, {
        bankAddress: Number.parseInt(song.hexBankAddress, 16),
        songId: song.songId,
        durationTicks: entry.durationTicks,
        title: config.tracks[entry.id]?.title ?? entry.id,
      });
      const midiAbs = path.join(options.outputDir, `${fileKey}.mid`);
      fs.writeFileSync(midiAbs, converted.midi);
      midiPath = `sounds/${fileKey}.mid`;
      midiPaths.push(midiAbs);
    } catch (error) {
      trackWarnings.push(`MIDI export skipped: ${error instanceof Error ? error.message : String(error)}`);
      warnings.push(`tracks.${entry.id}: ${trackWarnings[trackWarnings.length - 1]}`);
    }
    manifestTracks.push({
      id: entry.id,
      ...(config.tracks[entry.id]?.title !== undefined ? { title: config.tracks[entry.id]!.title } : {}),
      song: song.id,
      bankAddress: song.hexBankAddress,
      songIdNumber: song.songId,
      durationTicks: entry.durationTicks,
      durationSeconds: song.durationSeconds,
      loop: entry.loop,
      ...(entry.resolved.patches !== undefined ? { patches: entry.resolved.patches } : {}),
      ...(midiPath !== undefined ? { midiPath } : {}),
      warnings: trackWarnings,
    });
  }

  const manifestSfx: RemakeAudioManifestSfx[] = resolvedSfx.map((entry) => ({
    id: entry.id,
    ...(config.sfx[entry.id]?.title !== undefined ? { title: config.sfx[entry.id]!.title } : {}),
    song: entry.resolved.song.id,
    bankAddress: entry.resolved.song.hexBankAddress,
    songIdNumber: entry.resolved.song.songId,
    durationTicks: entry.durationTicks,
    durationSeconds: entry.resolved.song.durationSeconds,
    frameClock: entry.resolved.song.frameClock,
    loop: entry.loop,
    ...(entry.resolved.patches !== undefined ? { patches: entry.resolved.patches } : {}),
  }));

  const cues = pickCues(config);
  const bindings: RemakeBinding[] | undefined =
    config.bindings && config.bindings.length > 0
      ? config.bindings.map((binding) => ({ ...binding }))
      : undefined;

  const manifest = parseRemakeAudioManifest({
    schemaVersion: REMAKE_AUDIO_SCHEMA_VERSION,
    format: REMAKE_AUDIO_FORMAT,
    game: options.game,
    soundMap: {
      driver: report.driver.driver,
      songCount: report.summary.songCount,
      musicSongCount: report.summary.musicSongCount,
      sfxSongCount: report.summary.sfxSongCount,
    },
    tracks: manifestTracks,
    sfx: manifestSfx,
    scenes: Object.fromEntries(
      Object.entries(config.scenes).map(([sceneId, entry]) => [sceneId, { music: entry.music }]),
    ),
    ...(cues !== undefined ? { cues } : {}),
    ...(bindings !== undefined ? { bindings } : {}),
    warnings,
  });

  const manifestPath = path.join(options.outputDir, "remake_audio.json");
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  return { manifest, manifestPath, soundBankPath, midiPaths };
}
