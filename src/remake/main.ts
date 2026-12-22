// Этап 7.1: точка входа браузерного рантайма ремейка.
// Читает только встроенный Remake Pack и ассеты (data URL); ROM/Node/сеть не требуются.

import { bundle } from "virtual:remake-bundle";
import {
  parseLevelJson,
  parseLogicProgramJson,
  parseRemakePack,
  parseSpriteAtlasJson,
  type LevelAsset,
  type RemakePack,
  type SpriteAtlas,
} from "../core/remake-pack.js";
import { parseGameplayAssetJson, type GameplayAsset } from "../core/gameplay.js";
import { RemakeLogicRuntime } from "../core/remake-logic.js";
import { FixedStepLoop } from "./game-loop.js";
import { attachKeyboardInput, gamepadMask, InputState } from "./input.js";
import {
  advanceLevelRuntime,
  createLevelRuntime,
  renderLevelRuntime,
  type LevelRuntime,
} from "./level-runtime.js";
import { parseSoundBankJson, type SoundBank } from "../core/sound-bank.js";
import {
  attachBrowserAudioOutput,
  AudioEngine,
  createBrowserAudioContext,
  type BrowserAudioOutput,
} from "./audio-runtime.js";
import { createMapAssetStore, findMissingPackAssets, resolveScene } from "./pack-loader.js";
import { computeIntegerScale, type RemakeDrawContext } from "./renderer.js";
import {
  advanceSceneSprites,
  createSceneSpriteRuntime,
  drawSceneSprites,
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
  if (scene.background) {
    const backgroundUrl = store.resolve(scene.background.asset);
    if (!backgroundUrl) {
      throw new Error(`Не найден URL фонового ассета сцены: ${scene.background.asset}`);
    }
    images.set(scene.background.asset, await loadImage(backgroundUrl));
  }

  // Этап 7.3: JSON-ассеты тайловых уровней (загружаются из пака по data URL).
  const levelAssets = new Map<string, LevelAsset>();
  for (const levelEntry of pack.levels) {
    const levelUrl = store.resolve(levelEntry.asset);
    if (!levelUrl) throw new Error(`Не найден ассет уровня '${levelEntry.id}'`);
    const parsedLevel = parseLevelJson(await loadTextAsset(levelUrl));
    if (parsedLevel.id !== levelEntry.id) {
      throw new Error(`Ассет уровня '${levelEntry.id}' содержит id '${parsedLevel.id}'`);
    }
    levelAssets.set(levelEntry.id, parsedLevel);
  }
  let levelRuntime: LevelRuntime | null = null;
  if (scene.levelId) {
    const levelAsset = levelAssets.get(scene.levelId);
    if (!levelAsset) throw new Error(`Уровень сцены '${scene.levelId}' не найден в паке`);
    levelRuntime = createLevelRuntime(levelAsset, {
      viewport: { width: pack.viewport.width, height: pack.viewport.height },
    });
  }
  const levelCanvas = document.createElement("canvas");
  levelCanvas.width = pack.viewport.width;
  levelCanvas.height = pack.viewport.height;
  const levelContext = levelCanvas.getContext("2d");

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

  // Этап 7.5: исполняемая модель логики и данные игры из пака (браузерный M68k-рантайм).
  let logicRuntime: RemakeLogicRuntime | null = null;
  let gameplayAsset: GameplayAsset | null = null;
  if (pack.logic.gameplay) {
    const gameplayUrl = store.resolve(pack.logic.gameplay);
    if (!gameplayUrl) throw new Error(`Не найден ассет данных игры: ${pack.logic.gameplay}`);
    gameplayAsset = parseGameplayAssetJson(await loadTextAsset(gameplayUrl));
    if (gameplayAsset.game !== pack.game) {
      throw new Error(`Ассет gameplay относится к игре '${gameplayAsset.game}', а не '${pack.game}'`);
    }
  }
  if (pack.logic.program) {
    const programUrl = store.resolve(pack.logic.program);
    if (!programUrl) throw new Error(`Не найден ассет программы логики: ${pack.logic.program}`);
    const program = parseLogicProgramJson(await loadTextAsset(programUrl));
    if (program.game !== pack.game) {
      throw new Error(`Ассет логики относится к игре '${program.game}', а не '${pack.game}'`);
    }
    logicRuntime = new RemakeLogicRuntime(program);
  }

  // Этап 7.4: SoundBank + браузерный FM/PSG-синтезатор и аудио-менеджер.
  let soundBank: SoundBank | null = null;
  if (pack.audio.soundBank) {
    const bankUrl = store.resolve(pack.audio.soundBank);
    if (!bankUrl) throw new Error(`Не найден ассет SoundBank: ${pack.audio.soundBank}`);
    soundBank = parseSoundBankJson(await loadTextAsset(bankUrl));
  }
  let audioContext: AudioContext | null = null;
  if (soundBank) {
    try {
      audioContext = createBrowserAudioContext();
    } catch (error) {
      console.warn("WebAudio недоступен:", error);
    }
  }
  const audioEngine = soundBank
    ? new AudioEngine(soundBank, audioContext ? { sampleRate: audioContext.sampleRate } : {})
    : null;
  let audioOutput: BrowserAudioOutput | null = null;
  if (audioEngine) {
    try {
      audioOutput = await attachBrowserAudioOutput(
        audioEngine,
        audioContext ? { context: audioContext } : {},
      );
    } catch (error) {
      console.warn("Аудио недоступно:", error);
    }
  }
  const audioButton = document.getElementById("audio-button") as HTMLButtonElement | null;
  const updateAudioButton = () => {
    if (!audioButton) return;
    if (!audioOutput || !audioEngine) {
      audioButton.style.display = "none";
      return;
    }
    audioButton.style.display = "inline-block";
    const state = audioEngine.state().masterVolume;
    if (audioOutput.context.state !== "running") {
      audioButton.textContent = "🔇 Включить звук";
    } else if (state <= 0) {
      audioButton.textContent = "🔇 Звук выключен";
    } else {
      audioButton.textContent = "🔊 Звук включён";
    }
  };
  updateAudioButton();
  const resumeAudio = async () => {
    if (!audioOutput || !audioEngine) return;
    try {
      await audioOutput.resume();
      if (audioEngine.state().masterVolume <= 0) audioEngine.setMasterVolume(1);
    } catch (error) {
      console.warn("Не удалось запустить аудио:", error);
    }
    updateAudioButton();
  };
  if (audioButton) {
    audioButton.addEventListener("click", (event) => {
      event.stopPropagation();
      if (!audioOutput || !audioEngine) return;
      if (audioOutput.context.state === "running" && audioEngine.state().masterVolume > 0) {
        audioEngine.setMasterVolume(0);
        updateAudioButton();
      } else {
        void resumeAudio();
      }
    });
  }
  window.addEventListener("pointerdown", () => void resumeAudio());
  window.addEventListener("keydown", () => void resumeAudio());
  if (audioEngine && scene.music) {
    audioEngine.playMusic(scene.music);
  }
  // Пытаемся запустить звук сразу (сработает, если браузер разрешает автозапуск).
  // Если политика автозапуска блокирует AudioContext, звук включится по первому жесту/кнопке.
  void resumeAudio();
  const sfxIds = pack.audio.sfx.map((event) => event.id);
  window.addEventListener("keydown", (event) => {
    if (!audioEngine) return;
    const digit = Number.parseInt(event.key, 10);
    if (Number.isInteger(digit) && digit >= 1 && digit <= sfxIds.length) {
      audioEngine.playSfx(sfxIds[digit - 1]);
    } else if (event.code === "KeyP") {
      audioEngine.togglePause();
    }
  });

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

    const inputMask = keyboard.mask | gamepad.mask;
    loop.advance(deltaSeconds, (dt) => {
      // 7.2: анимации спрайтов сцены продвигаются детерминированно на фиксированном шаге.
      advanceSceneSprites(spriteRuntime.handles, dt * 1000);
      // 7.3: время/камера/автопрокрутка/палитровые циклы уровня.
      if (levelRuntime) advanceLevelRuntime(levelRuntime, dt, inputMask);
    });

    if (levelRuntime) {
      const frame = renderLevelRuntime(levelRuntime);
      if (levelContext) {
        const imageData = levelContext.createImageData(frame.width, frame.height);
        imageData.data.set(frame.data);
        levelContext.putImageData(imageData, 0, 0);
        drawContext.imageSmoothingEnabled = false;
        drawContext.drawImage(levelCanvas as unknown as CanvasImageSource, 0, 0, pack.viewport.width, pack.viewport.height);
      }
      drawSceneSprites(drawContext, scene, spriteRuntime.handles);
    } else {
      drawSceneWithSprites(
        drawContext,
        pack,
        scene,
        (assetPath) => images.get(assetPath),
        spriteRuntime.handles,
      );
    }

    const pressed = [...new Set([...keyboard.pressedButtons(), ...gamepad.pressedButtons()])];
    const levelStatus = levelRuntime
      ? ` · Level: ${levelRuntime.level.id} camera ${Math.round(levelRuntime.camera.x)},${Math.round(
          levelRuntime.camera.y,
        )}`
      : "";
    const audioState = audioEngine?.state();
    const audioStatus = audioState
      ? ` · Audio: ${audioState.musicSongId ?? "—"}${audioState.musicPaused ? " (paused)" : ""}${
          audioOutput ? ` [${audioOutput.context.state}]` : ""
        }${sfxIds.length > 0 ? ` · SFX: 1-${sfxIds.length}` : ""}`
      : "";
    const logicStatus = logicRuntime
      ? ` · Logic: ${logicRuntime.program.functions.length} fn${
          gameplayAsset
            ? `, entities: ${Object.keys(gameplayAsset.entities).length}, tables: ${gameplayAsset.tables.length}`
            : ""
        }`
      : "";
    const status = `Game: ${pack.game} · Scene: ${scene.id} (${scene.kind})${levelStatus} · Sprites: ${
      spriteRuntime.handles.length
    } · Fixed steps: ${loop.stepCount} · Input: ${
      pressed.length > 0 ? pressed.join(", ") : "—"
    }${logicStatus}${audioStatus}`;
    if (status !== lastStatus) {
      statusElement.textContent = status;
      lastStatus = status;
    }

    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}

boot().catch(showError);
