// Этап 7.1: загрузчик Remake Pack для браузерного рантайма (без Node-зависимостей).

import {
  parseRemakePack,
  parseRemakePackJson,
  type RemakePack,
  type RemakeScene,
} from "@ai-gen-reverser/contracts/remake-pack.js";

export interface RemakeAssetStore {
  /** Все доступные пути ассетов (относительно пака). */
  paths(): string[];
  /** URL/Data URL ассета либо undefined, если ассет отсутствует. */
  resolve(assetPath: string): string | undefined;
  has(assetPath: string): boolean;
}

export class RemakeAssetStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RemakeAssetStoreError";
  }
}

/** Хранилище ассетов поверх карты path → URL (в статической сборке — data URL). */
export function createMapAssetStore(urls: Readonly<Record<string, string>>): RemakeAssetStore {
  const map = new Map<string, string>(Object.entries(urls));
  return {
    paths: () => [...map.keys()].sort((a, b) => a.localeCompare(b)),
    resolve: (assetPath: string) => map.get(assetPath),
    has: (assetPath: string) => map.has(assetPath),
  };
}

/** Проверяет, что все ассеты, объявленные в паке, есть в хранилище; возвращает отсутствующие пути. */
export function findMissingPackAssets(pack: RemakePack, store: RemakeAssetStore): string[] {
  return pack.assets.map((asset) => asset.path).filter((assetPath) => !store.has(assetPath));
}

export interface LoadRemakePackOptions {
  /** Ожидаемый id игры (если задан и не совпадает — ошибка). */
  expectedGame?: string;
  /** Проверять наличие всех объявленных ассетов в store. */
  assetStore?: RemakeAssetStore;
}

/** Разбирает и валидирует pack.json (строку или уже распарсенный объект). */
export function loadRemakePack(input: string | unknown, options: LoadRemakePackOptions = {}): RemakePack {
  const pack = typeof input === "string" ? parseRemakePackJson(input) : parseRemakePack(input);
  if (options.expectedGame && pack.game !== options.expectedGame) {
    throw new Error(`Remake pack game '${pack.game}' does not match expected '${options.expectedGame}'`);
  }
  if (options.assetStore) {
    const missing = findMissingPackAssets(pack, options.assetStore);
    if (missing.length > 0) {
      throw new RemakeAssetStoreError(`Remake pack references missing assets: ${missing.join(", ")}`);
    }
  }
  return pack;
}

/** Находит сцену по id; без id — первую сцену kind='title', иначе первую сцену. */
export function resolveScene(pack: RemakePack, sceneId?: string): RemakeScene {
  if (sceneId !== undefined) {
    const found = pack.scenes.find((scene) => scene.id === sceneId);
    if (!found) throw new Error(`Scene '${sceneId}' not found in remake pack '${pack.game}'`);
    return found;
  }
  const title = pack.scenes.find((scene) => scene.kind === "title") ?? pack.scenes[0];
  if (!title) throw new Error(`Remake pack '${pack.game}' has no scenes`);
  return title;
}
