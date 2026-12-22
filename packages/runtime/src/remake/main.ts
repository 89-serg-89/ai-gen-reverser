// Этап 7.6: точка входа браузерного рантайма ремейка — вертикальный срез.
// Читает только встроенный Remake Pack и ассеты (data URL); ROM/Node/сеть не требуются.
// Игровой слой: GameRuntime (состояния/сущности/физика/камера/правила/HUD) + адаптер игры.

import { bundle } from "virtual:remake-bundle";
import {
  parseLevelJson,
  parseLogicProgramJson,
  parseRemakePack,
  parseSpriteAtlasJson,
  type LevelAsset,
  type RemakePack,
  type SpriteAtlas,
} from "@ai-gen-reverser/contracts/remake-pack.js";
import { parseGameplayAssetJson, type GameplayAsset } from "@ai-gen-reverser/contracts/gameplay.js";
import { RemakeLogicRuntime } from "../core/remake-logic.js";
import { createGameDemoScript, createGameSlice } from "../games/index.js";
import { FixedStepLoop } from "./game-loop.js";
import { attachKeyboardInput, gamepadMask, InputState } from "./input.js";
import { parseSoundBankJson, type SoundBank } from "@ai-gen-reverser/contracts/sound-bank.js";
import {
  attachBrowserAudioOutput,
  AudioEngine,
  createBrowserAudioContext,
  type BrowserAudioOutput,
} from "./audio-runtime.js";
import { createMapAssetStore, findMissingPackAssets, resolveScene } from "./pack-loader.js";
import { computeIntegerScale, drawScene, type RemakeDrawContext } from "./renderer.js";
import { renderLevelFrame } from "./level-renderer.js";
import {
  advanceSceneSprites,
  createSceneSpriteRuntime,
  drawSceneWithSprites,
} from "./sprite-runtime.js";
import {
  GameRuntime,
  replayInputAt,
  replayLength,
  type GameEvent,
  type GamePhase,
} from "./game-runtime.js";
import { drawRuntimeEntities, drawRuntimeProjectiles } from "./entity-renderer.js";
import { drawHudOverlay } from "./overlay.js";
import { GameLogicBridge } from "./logic-bridge.js";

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
  const titleScene = resolveScene(pack);

  // Фоновые изображения всех сцен пака (title/menu/level-background).
  const images = new Map<string, HTMLImageElement>();
  for (const scene of pack.scenes) {
    if (!scene.background || images.has(scene.background.asset)) continue;
    const backgroundUrl = store.resolve(scene.background.asset);
    if (!backgroundUrl) {
      throw new Error(`Не найден URL фонового ассета сцены: ${scene.background.asset}`);
    }
    images.set(scene.background.asset, await loadImage(backgroundUrl));
  }

  // JSON-ассеты тайловых уровней (загружаются из пака по data URL).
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
  const levelCanvas = document.createElement("canvas");
  levelCanvas.width = pack.viewport.width;
  levelCanvas.height = pack.viewport.height;
  const levelContext = levelCanvas.getContext("2d");

  // Спрайт-атласы (PNG+JSON) из пака.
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

  // Спрайты заглавной сцены (7.2).
  const titleSpriteRuntime = createSceneSpriteRuntime(
    titleScene,
    (spriteId) => spriteAtlases.get(spriteId),
    (spriteId) => spriteImages.get(spriteId),
  );
  if (titleSpriteRuntime.missing.length > 0) {
    console.warn(`Отсутствуют спрайты сцены: ${titleSpriteRuntime.missing.join(", ")}`);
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
  const logicBridge =
    logicRuntime && gameplayAsset && gameplayAsset.entryPoints.length > 0
      ? new GameLogicBridge(logicRuntime, gameplayAsset.entryPoints)
      : null;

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

  // Этап 7.6: игровой слой — адаптер игры + детерминированный GameRuntime.
  const game = new GameRuntime(
    createGameSlice({ pack, gameplay: gameplayAsset, levelAssets }),
  );
  const sceneById = (sceneId: string | undefined) =>
    sceneId !== undefined ? pack.scenes.find((scene) => scene.id === sceneId) : undefined;
  const titleDisplayScene = sceneById(game.definition.titleSceneId) ?? titleScene;
  const menuDisplayScene = sceneById(game.definition.menuSceneId) ?? titleDisplayScene;
  const levelBackgroundScene = sceneById(game.definition.backgroundSceneId) ?? titleDisplayScene;
  const levelAsset = game.definition.level ?? null;

  const recordedEvents: GameEvent[] = [];
  const applyGameEvents = (events: readonly GameEvent[]): void => {
    for (const event of events) {
      recordedEvents.push(event);
      if (event.type === "music") {
        audioEngine?.playMusic(event.id);
      } else if (event.type === "sfx") {
        audioEngine?.playSfx(event.id);
      } else if (event.type === "phase") {
        if (event.phase === "pause") audioEngine?.pauseMusic();
        else if (event.previous === "pause" && event.phase === "level") audioEngine?.resumeMusic();
      }
    }
  };
  applyGameEvents(game.boot());
  void resumeAudio();

  const params = new URLSearchParams(typeof location !== "undefined" ? location.search : "");
  const demoMode = params.get("demo") === "1";
  const demoScript = createGameDemoScript(pack.game);
  const demoLength = replayLength(demoScript);
  let demoStep = 0;

  const loop = new FixedStepLoop();
  let lastTime = performance.now();
  let lastStatus = "";

  // Этап 7.7: read-only отладочный снимок состояния для headless-валидации/регрессий.
  const debugApi = {
    version: 1,
    demoMode,
    getSnapshot: () => game.snapshot(),
    getPhase: () => game.phase,
    getEvents: () => recordedEvents.slice(),
    getStatus: () => statusElement.textContent ?? "",
    getError: () => document.getElementById("error")?.textContent ?? "",
    getFixedSteps: () => loop.stepCount,
    getLogicState: () => logicBridge?.state() ?? null,
    getAudioState: () => audioEngine?.state() ?? null,
  };
  (window as unknown as { __remakeDebug?: typeof debugApi }).__remakeDebug = debugApi;

  const drawLevelScene = (phase: GamePhase) => {
    if (levelAsset) {
      const frame = renderLevelFrame(levelAsset, {
        viewport: { width: pack.viewport.width, height: pack.viewport.height },
        camera: game.camera,
        timeMs: game.missionTimeMs,
      });
      if (levelContext) {
        const imageData = levelContext.createImageData(frame.width, frame.height);
        imageData.data.set(frame.data);
        levelContext.putImageData(imageData, 0, 0);
        context.imageSmoothingEnabled = false;
        context.drawImage(levelCanvas, 0, 0, pack.viewport.width, pack.viewport.height);
      } else {
        context.fillStyle = "#000";
        context.fillRect(0, 0, pack.viewport.width, pack.viewport.height);
      }
    } else {
      drawScene(drawContext, pack, levelBackgroundScene, (assetPath) => images.get(assetPath));
    }
    const entitySources = {
      resolveAtlas: (spriteId: string) => spriteAtlases.get(spriteId),
      resolveImage: (spriteId: string) => spriteImages.get(spriteId),
    };
    if (phase !== "gameOver") {
      drawRuntimeEntities(drawContext, game.entities, game.camera, entitySources);
      drawRuntimeProjectiles(drawContext, game.projectiles, game.camera);
    }
  };

  const render = () => {
    const phase = game.phase;
    if (phase === "title" || phase === "menu" || phase === "boot") {
      const scene = phase === "menu" ? menuDisplayScene : titleDisplayScene;
      drawSceneWithSprites(
        drawContext,
        pack,
        scene,
        (assetPath) => images.get(assetPath),
        titleSpriteRuntime.handles,
      );
    } else {
      drawLevelScene(phase);
    }
    const hud = game.hud();
    drawHudOverlay(
      context as unknown as Parameters<typeof drawHudOverlay>[0],
      {
        viewport: pack.viewport,
        lines: hud.lines,
        prompt: hud.prompt,
      },
    );
  };

  const frame = (now: number) => {
    const deltaSeconds = (now - lastTime) / 1000;
    lastTime = now;

    const pads = typeof navigator.getGamepads === "function" ? navigator.getGamepads() : [];
    const activePad = Array.from(pads).find((pad) => pad !== null && pad.connected) ?? null;
    gamepad.setMask(gamepadMask(activePad));

    loop.advance(deltaSeconds, (dt) => {
      let inputMask = keyboard.mask | gamepad.mask;
      if (demoMode && inputMask === 0) {
        const terminal = game.phase === "victory" || game.phase === "gameOver";
        if (!terminal && demoStep < demoLength) {
          inputMask = replayInputAt(demoScript, demoStep);
        }
        demoStep++;
      }
      advanceSceneSprites(titleSpriteRuntime.handles, dt * 1000);
      const result = game.step(dt, inputMask);
      applyGameEvents(result.events);
      if (logicBridge && game.phase === "level") logicBridge.applyInput(inputMask);
    });

    render();

    const pressed = [...new Set([...keyboard.pressedButtons(), ...gamepad.pressedButtons()])];
    const player = game.player;
    const logicState = logicBridge?.state();
    const logicStatus = logicState
      ? ` · Logic: ${logicState.calls} call(s), ${logicState.lastStopReason ?? "—"}${
          logicState.inputEntry ? ` (${logicState.inputEntry})` : ""
        }`
      : "";
    const audioState = audioEngine?.state();
    const audioStatus = audioState
      ? ` · Audio: ${audioState.musicSongId ?? "—"}${audioState.musicPaused ? " (paused)" : ""}${
          audioOutput ? ` [${audioOutput.context.state}]` : ""
        }${sfxIds.length > 0 ? ` · SFX: 1-${sfxIds.length}` : ""}`
      : "";
    const status = `Game: ${pack.game} · Phase: ${game.phase}${demoMode ? " (demo)" : ""} · Time: ${Math.round(
      game.missionTimeMs / 1000,
    )}s${player ? ` · HP: ${Math.ceil(player.hp)}/${Math.ceil(player.maxHp)}` : ""} · Entities: ${
      game.entities.filter((entity) => entity.alive).length
    }/${game.entities.length} · Enemies: ${game.getEnemyCount()} · Fixed steps: ${loop.stepCount} · Input: ${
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
