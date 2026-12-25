// Этап 13.2: слой bindings — подмена отображения и звука без изменения логики.
// Чистый браузерно-безопасный резолвер по действующим привязкам RemakePack.bindings:
//   entity  : entity:<type|instance id> -> sprite:<id>   (спрайт сущности)
//   sprite  : sprite:<from>             -> sprite:<to>   (глобальная подмена спрайта)
//   scene   : scene:<from>              -> scene:<to>    (отображаемая сцена)
//   palette : palette:<id|vdp>          -> palette:<id>  (палитра уровня/CRAM точной копии)
//   sound   : track:<from> -> track:<to> | sfx:<from> -> sfx:<to> (музыка/SFX)
// Привязки никогда не мутируют состояние игры: только выбирают, что нарисовать/сыграть.

import type {
  RemakeBinding,
  RemakePack,
  RemakePalette,
} from "@ai-gen-reverser/contracts/remake-pack.js";

export interface EntitySpriteBindingTarget {
  id?: string;
  type?: string;
  sprite?: string;
}

export interface PresentationBindingsOptions {
  /** Предупреждения о циклах/некорректных ссылках (для консоли/отладки). */
  warnings?: string[];
}

export interface PresentationBindingsSummary {
  entity: number;
  sprite: number;
  scene: number;
  palette: number;
  sound: number;
}

function parseStableId(id: string): { prefix: string; value: string } | null {
  const separator = id.indexOf(":");
  if (separator <= 0 || separator === id.length - 1) return null;
  return { prefix: id.slice(0, separator), value: id.slice(separator + 1) };
}

function cloneLines(lines: ReadonlyArray<ReadonlyArray<string>>): string[][] {
  return lines.map((line) => line.slice());
}

/**
 * Детерминированный резолвер привязок представления. Порядок привязок — порядок пака;
 * при совпадении ключа побеждает последняя привязка (как слои Project поверх базы).
 */
export class PresentationBindings {
  private readonly entityMap = new Map<string, string>();
  private readonly spriteMap = new Map<string, string>();
  private readonly sceneMap = new Map<string, string>();
  private readonly paletteMap = new Map<string, string>();
  private readonly trackMap = new Map<string, string>();
  private readonly sfxMap = new Map<string, string>();
  private readonly warnings: string[];
  private readonly cycleWarnings = new Set<string>();
  private readonly bindingCounts: PresentationBindingsSummary = {
    entity: 0,
    sprite: 0,
    scene: 0,
    palette: 0,
    sound: 0,
  };

  constructor(bindings: readonly RemakeBinding[] = [], options: PresentationBindingsOptions = {}) {
    this.warnings = options.warnings ?? [];
    for (const binding of bindings) {
      this.register(binding);
    }
  }

  private warn(message: string): void {
    if (!this.warnings.includes(message)) this.warnings.push(message);
  }

  private register(binding: RemakeBinding): void {
    const target = parseStableId(binding.targetId);
    const source = parseStableId(binding.sourceId);
    if (!target || !source) {
      this.warn(`binding '${binding.id}': invalid stable id target/source; ignored`);
      return;
    }
    switch (binding.kind) {
      case "entity":
        if (target.prefix !== "entity" || source.prefix !== "sprite") {
          this.warn(`binding '${binding.id}': entity binding requires entity:* -> sprite:*; ignored`);
          return;
        }
        this.entityMap.set(target.value, source.value);
        break;
      case "sprite":
        if (target.prefix !== "sprite" || source.prefix !== "sprite") {
          this.warn(`binding '${binding.id}': sprite binding requires sprite:* -> sprite:*; ignored`);
          return;
        }
        this.spriteMap.set(target.value, source.value);
        break;
      case "scene":
        if (target.prefix !== "scene" || source.prefix !== "scene") {
          this.warn(`binding '${binding.id}': scene binding requires scene:* -> scene:*; ignored`);
          return;
        }
        this.sceneMap.set(target.value, source.value);
        break;
      case "palette":
        if (target.prefix !== "palette" || source.prefix !== "palette") {
          this.warn(`binding '${binding.id}': palette binding requires palette:* -> palette:*; ignored`);
          return;
        }
        this.paletteMap.set(target.value, source.value);
        break;
      case "sound":
        if (target.prefix === "track" && source.prefix === "track") {
          this.trackMap.set(target.value, source.value);
        } else if (target.prefix === "sfx" && source.prefix === "sfx") {
          this.sfxMap.set(target.value, source.value);
        } else {
          this.warn(`binding '${binding.id}': sound binding requires track:*->track:* or sfx:*->sfx:*; ignored`);
          return;
        }
        break;
      default:
        this.warn(`binding '${binding.id}': unsupported kind '${String(binding.kind)}'; ignored`);
        return;
    }
    this.bindingCounts[binding.kind]++;
  }

  private resolveChain(
    map: ReadonlyMap<string, string>,
    id: string,
    label: string,
  ): string {
    if (!map.has(id)) return id;
    let current = id;
    const visited = new Set<string>([current]);
    for (let depth = 0; depth < 64; depth++) {
      const next = map.get(current);
      if (next === undefined) return current;
      if (visited.has(next)) {
        const key = `${label}:${id}`;
        if (!this.cycleWarnings.has(key)) {
          this.cycleWarnings.add(key);
          this.warn(`binding cycle in ${label} '${id}'; using original value`);
        }
        return id;
      }
      visited.add(next);
      current = next;
    }
    this.warn(`binding chain in ${label} '${id}' is too deep; using original value`);
    return id;
  }

  summary(): PresentationBindingsSummary {
    return { ...this.bindingCounts };
  }

  warningsList(): string[] {
    return this.warnings.slice();
  }

  /** Спрайт для отображения сущности: сначала точный instance id, затем type. */
  resolveEntitySprite(entity: EntitySpriteBindingTarget): string | undefined {
    const candidates: string[] = [];
    if (entity.id) candidates.push(entity.id);
    if (entity.type) candidates.push(entity.type);
    for (const candidate of candidates) {
      const mapped = this.entityMap.get(candidate);
      if (mapped !== undefined) return this.resolveSpriteId(mapped);
    }
    if (entity.sprite !== undefined) return this.resolveSpriteId(entity.sprite);
    return undefined;
  }

  hasEntityBinding(entity: EntitySpriteBindingTarget): boolean {
    return Boolean(
      (entity.id !== undefined && this.entityMap.has(entity.id)) ||
        (entity.type !== undefined && this.entityMap.has(entity.type)),
    );
  }

  resolveSpriteId(spriteId: string): string {
    return this.resolveChain(this.spriteMap, spriteId, "sprite");
  }

  resolveSceneId(sceneId: string): string {
    return this.resolveChain(this.sceneMap, sceneId, "scene");
  }

  resolvePaletteId(paletteId: string): string {
    return this.resolveChain(this.paletteMap, paletteId, "palette");
  }

  resolveTrackId(trackId: string): string {
    return this.resolveChain(this.trackMap, trackId, "track");
  }

  resolveSfxId(sfxId: string): string {
    return this.resolveChain(this.sfxMap, sfxId, "sfx");
  }

  resolveSoundId(id: string): string {
    // Звуковые события не помечены префиксом: id может быть треком или SFX.
    const asTrack = this.resolveTrackId(id);
    if (asTrack !== id) return asTrack;
    return this.resolveSfxId(id);
  }

  private paletteById(pack: RemakePack, paletteId: string): RemakePalette | undefined {
    return pack.palettes.find((palette) => palette.id === paletteId);
  }

  /**
   * Замещающие линии палитры для уровня/сцены. Возвращает undefined, если для paletteId
   * нет привязки или целевая палитра отсутствует в паке (с предупреждением).
   */
  resolvePaletteLines(pack: RemakePack, paletteId: string): string[][] | undefined {
    const mapped = this.resolvePaletteId(paletteId);
    if (mapped === paletteId) return undefined;
    const palette = this.paletteById(pack, mapped);
    if (!palette) {
      this.warn(`binding palette '${paletteId}' -> '${mapped}': palette not found; ignored`);
      return undefined;
    }
    return cloneLines(palette.lines);
  }

  /** Палитра для VDP точной копии: binding `palette:vdp` -> `palette:<id>`. */
  resolveVdpPaletteLines(pack: RemakePack): string[][] | undefined {
    return this.resolvePaletteLines(pack, "vdp");
  }
}

export function createPresentationBindings(
  bindings: readonly RemakeBinding[] | undefined,
  options: PresentationBindingsOptions = {},
): PresentationBindings {
  return new PresentationBindings(bindings ?? [], options);
}

/**
 * Подбирает палитру для тайлового уровня: сцена (scenePaletteId), иначе `level_<levelId>`.
 * Возвращает замещающие линии или undefined (логика/ассет уровня не меняются).
 */
export function resolveLevelPaletteOverride(
  bindings: PresentationBindings,
  pack: RemakePack,
  input: { sceneId?: string; scenePaletteId?: string; levelId: string },
): string[][] | undefined {
  const candidates: string[] = [];
  if (input.scenePaletteId) candidates.push(input.scenePaletteId);
  if (input.sceneId) candidates.push(input.sceneId);
  candidates.push(`level_${input.levelId}`);
  candidates.push(input.levelId);
  for (const candidate of candidates) {
    const lines = bindings.resolvePaletteLines(pack, candidate);
    if (lines) return lines;
  }
  return undefined;
}
