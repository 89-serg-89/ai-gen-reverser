// Этап 7.1: точка входа браузерного рантайма ремейка.
// Читает только встроенный Remake Pack и ассеты (data URL); ROM/Node/сеть не требуются.

import { bundle } from "virtual:remake-bundle";
import {
  parseRemakePack,
  parseSpriteAtlasJson,
  type RemakePack,
  type SpriteAtlas,
} from "../core/remake-pack.js";
import { FixedStepLoop } from "./game-loop.js";
import { attachKeyboardInput, gamepadMask, InputState } from "./input.js";
import { createMapAssetStore, findMissingPackAssets, resolveScene } from "./pack-loader.js";
import { computeIntegerScale, type RemakeDrawContext } from "./renderer.js";
import {
  advanceSceneSprites,
  createSceneSpriteRuntime,
  drawSceneWithSprites,
} from "./sprite-runtime.js";

function elementById<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing DOM element #${id}`);
  return element as T;
}

function showError(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  const errorElement = document.getElementById("error");
  const statusElement = document.getElementById("status");
  if (statusElement) statusElement.textContent = "Ремейк не загружен.";
  if (errorElement) {
    errorElement.textContent = `Ошибка рантайма: ${message}`;
    errorElement.style.display = "block";
  }
  console.error(error);
}

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.decoding = "async";
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("Не удалось декодировать изображение из пака"));
    image.src = url;
  });
}

async function loadTextAsset(url: string): Promise<string> {
  if (!url.startsWith("data:")) {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Не удалось загрузить текстовый ассет пака (${response.status})`);
    return response.text();
  }
  const comma = url.indexOf(",");
  if (comma < 0) throw new Error("Повреждённый data URL текстового ассета пака");
  const meta = url.slice(5, comma);
  const payload = url.slice(comma + 1);
  if (!meta.includes(";base64")) return decodeURIComponent(payload);
  const binary = atob(payload);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

async function boot(): Promise<void> {
  const canvas = elementById<HTMLCanvasElement>("screen");
  const statusElement = elementById<HTMLDivElement>("status");
  const headingElement = elementById<HTMLHeadingElement>("heading");

  if (!bundle || bundle.pack === null || bundle.pack === undefined) {
    throw new Error(
      "В статическую сборку не встроен Remake Pack. Сначала выполните 'remake <game>' и пересоберите 'npm run build:web'.",
    );
  }

  const pack: RemakePack = parseRemakePack(bundle.pack);
  const store = createMapAssetStore(bundle.assets ?? {});
  const missing = findMissingPackAssets(pack, store);
  if (missing.length > 0) {
    throw new Error(`В сборке отсутствуют ассеты пака: ${missing.join(", ")}`);
  }
  const scene = resolveScene(pack);

  const images = new Map<string, HTMLImageElement>();
  const backgroundUrl = store.resolve(scene.background.asset);
  if (!backgroundUrl) {
    throw new Error(`Не найден URL фонового ассета сцены: ${scene.background.asset}`);
  }
  images.set(scene.background.asset, await loadImage(backgroundUrl));

  const spriteAtlases = new Map<string, SpriteAtlas>();
  const spriteImages = new Map<string, HTMLImageElement>();
  for (const sprite of pack.sprites) {
    const metadataUrl = store.resolve(sprite.metadata);
    const imageUrl = store.resolve(sprite.asset);
    if (!metadataUrl || !imageUrl) {
      throw new Error(`Не найдены ассеты спрайт-атласа '${sprite.id}'`);
    }
    const atlas = parseSpriteAtlasJson(await loadTextAsset(metadataUrl));
    if (atlas.name !== sprite.id) {
      throw new Error(`Атлас спрайта '${sprite.id}' содержит имя '${atlas.name}'`);
    }
    spriteAtlases.set(sprite.id, atlas);
    spriteImages.set(sprite.id, await loadImage(imageUrl));
  }
  const spriteRuntime = createSceneSpriteRuntime(
    scene,
    (spriteId) => spriteAtlases.get(spriteId),
    (spriteId) => spriteImages.get(spriteId),
  );
  if (spriteRuntime.missing.length > 0) {
    console.warn(`Отсутствуют спрайты сцены: ${spriteRuntime.missing.join(", ")}`);
  }

  canvas.width = pack.viewport.width;
  canvas.height = pack.viewport.height;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Canvas 2D недоступен в браузере");
  const drawContext = context as unknown as RemakeDrawContext;

  headingElement.textContent = pack.title ?? `Remake: ${pack.game}`;
  document.title = `${pack.title ?? pack.game} — Remake`;

  const keyboard = new InputState();
  const gamepad = new InputState();
  const detachKeyboard = attachKeyboardInput(window, keyboard);
  window.addEventListener("beforeunload", () => detachKeyboard(), { once: true });

  const applyScale = () => {
    const maxWidth = Math.max(1, window.innerWidth - 32);
    const maxHeight = Math.max(1, window.innerHeight - 140);
    const fitted = computeIntegerScale(pack.viewport.width, pack.viewport.height, maxWidth, maxHeight);
    canvas.style.width = `${fitted.width}px`;
    canvas.style.height = `${fitted.height}px`;
  };
  applyScale();
  window.addEventListener("resize", applyScale);

  const loop = new FixedStepLoop();
  let lastTime = performance.now();
  let lastStatus = "";

  const frame = (now: number) => {
    const deltaSeconds = (now - lastTime) / 1000;
    lastTime = now;

    const pads = typeof navigator.getGamepads === "function" ? navigator.getGamepads() : [];
    const activePad = Array.from(pads).find((pad) => pad !== null && pad.connected) ?? null;
    gamepad.setMask(gamepadMask(activePad));

    loop.advance(deltaSeconds, (dt) => {
      // 7.2: анимации спрайтов сцены продвигаются детерминированно на фиксированном шаге.
      advanceSceneSprites(spriteRuntime.handles, dt * 1000);
    });

    drawSceneWithSprites(
      drawContext,
      pack,
      scene,
      (assetPath) => images.get(assetPath),
      spriteRuntime.handles,
    );

    const pressed = [...new Set([...keyboard.pressedButtons(), ...gamepad.pressedButtons()])];
    const status = `Game: ${pack.game} · Scene: ${scene.id} (${scene.kind}) · Sprites: ${
      spriteRuntime.handles.length
    } · Fixed steps: ${loop.stepCount} · Input: ${
      pressed.length > 0 ? pressed.join(", ") : "—"
    }`;
    if (status !== lastStatus) {
      statusElement.textContent = status;
      lastStatus = status;
    }

    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}

boot().catch(showError);
