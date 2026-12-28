// Единое определение идентификатора игры по ROM (конфиг в workspace/games-configs или заголовок).
// Используется RomInspectorAgent и очередью «обработать всё» (15.1), чтобы оба пути давали
// один и тот же slug каталога extracted/<game>/.

import type { Dirent } from "fs";
import * as fs from "fs/promises";
import * as path from "path";
import type { GameConfig } from "@ai-gen-reverser/contracts/types.js";

export function slugifyGameName(value: string): string {
  const slug = value
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  // Контракты (process-queue/quality-passport и др.) ограничивают game 128 символами.
  const limited = slug.length > 128 ? slug.slice(0, 128).replace(/-+$/g, "") : slug;
  return limited || "game";
}

/** Детерминированный порядок без localeCompare (не зависит от ICU/локали). */
export function compareNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export interface GameConfigEntry {
  file: string;
  config: GameConfig;
}

function normalizePathForMatch(value: string): string {
  return value.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
}

export async function loadGameConfigEntries(
  workspaceRoot: string,
  onWarning?: (file: string) => void,
): Promise<GameConfigEntry[]> {
  const configDir = path.join(workspaceRoot, "games-configs");
  let entries: Dirent[];
  try {
    entries = await fs.readdir(configDir, { withFileTypes: true });
  } catch {
    return [];
  }
  entries.sort((a, b) => compareNames(a.name, b.name));
  const configs: GameConfigEntry[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    try {
      const raw = await fs.readFile(path.join(configDir, entry.name), "utf-8");
      const parsed = JSON.parse(raw) as Partial<GameConfig>;
      if (typeof parsed.id === "string" && typeof parsed.romFile === "string") {
        configs.push({ file: entry.name, config: parsed as GameConfig });
      }
    } catch {
      onWarning?.(entry.name);
    }
  }
  return configs;
}

export function configMatchesRom(config: GameConfig, workspaceRoot: string, absRomPath: string): boolean {
  const romsRoot = path.join(workspaceRoot, "roms");
  const candidates = [
    path.relative(workspaceRoot, absRomPath),
    path.relative(romsRoot, absRomPath),
    path.basename(absRomPath),
  ].map(normalizePathForMatch);
  const romFile = normalizePathForMatch(config.romFile);
  return candidates.some((candidate) => candidate === romFile || candidate.endsWith(`/${romFile}`));
}

export function findMatchingConfigEntry(
  entries: readonly GameConfigEntry[],
  workspaceRoot: string,
  absRomPath: string,
): GameConfigEntry | undefined {
  return entries.find((entry) => configMatchesRom(entry.config, workspaceRoot, absRomPath));
}

export function findMatchingConfig(
  configs: readonly GameConfig[],
  workspaceRoot: string,
  absRomPath: string,
): GameConfig | undefined {
  return configs.find((config) => configMatchesRom(config, workspaceRoot, absRomPath));
}

/** Имя игры из заголовка ROM (domestic, затем overseas); undefined для файлов короче заголовка. */
export function romHeaderName(romBytes: Uint8Array): string | undefined {
  if (romBytes.length < 0x180) return undefined;
  // Декодирование как Buffer.toString("ascii") в RomParserTool: 7-битная маска и удаление NUL.
  const ascii = (start: number, end: number): string => {
    let result = "";
    for (let offset = start; offset < end && offset < romBytes.length; offset++) {
      const masked = (romBytes[offset] ?? 0) & 0x7f;
      if (masked === 0) continue;
      result += String.fromCharCode(masked);
    }
    return result.trim();
  };
  const domestic = ascii(0x120, 0x150);
  if (domestic.length > 0) return domestic;
  const overseas = ascii(0x150, 0x180);
  return overseas.length > 0 ? overseas : undefined;
}

export interface ResolveGameIdentityOptions {
  romBytes: Uint8Array;
  absRomPath: string;
  workspaceRoot: string;
  /** Заранее загруженные конфиги (чтобы не читать каталог на каждый ROM). */
  configEntries?: readonly GameConfigEntry[];
}

export interface GameIdentity {
  game: string;
  config?: GameConfig;
  configFile?: string;
}

export async function resolveGameIdentityForRom(options: ResolveGameIdentityOptions): Promise<GameIdentity> {
  const entries = options.configEntries ?? (await loadGameConfigEntries(options.workspaceRoot));
  const match = findMatchingConfigEntry(entries, options.workspaceRoot, options.absRomPath);
  if (match) {
    return { game: slugifyGameName(match.config.id), config: match.config, configFile: match.file };
  }
  const baseName = path.basename(options.absRomPath, path.extname(options.absRomPath));
  const headerName = romHeaderName(options.romBytes);
  return { game: slugifyGameName(headerName || baseName) };
}
