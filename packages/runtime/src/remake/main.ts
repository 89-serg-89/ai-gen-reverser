// Этап 7.6: точка входа браузерного рантайма ремейка — вертикальный срез.
// Читает только встроенный Remake Pack и ассеты (data URL); ROM/Node/сеть не требуются.
// Игровой слой: GameRuntime (состояния/сущности/физика/камера/правила/HUD) + адаптер игры.

import { bundle } from "virtual:remake-bundle";
import { createGameDemoScript, createGameSlice } from "virtual:remake-game";
import { createRemakeMods } from "virtual:remake-mods";
import {
  parseLevelJson,
  parseRemakePack,
  parseSpriteAtlasJson,
  type LevelAsset,
  type RemakePack,
  type RemakeScene,
  type SpriteAtlas,
} from "@ai-gen-reverser/contracts/remake-pack.js";
import { parseGameplayAssetJson, type GameplayAsset } from "@ai-gen-reverser/contracts/gameplay.js";
import {
  parseGameModelJson,
  resolveGameModelScenes,
  type GameModel,
} from "@ai-gen-reverser/contracts/game-model.js";
import { FixedStepLoop } from "./game-loop.js";
import { attachKeyboardInput, gamepadMask, INPUT_C, InputState } from "./input.js";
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
import { loadNativeCoreAssets } from "./native-assets.js";
import { loadNativeCoreWasm } from "../core/native-core-wasm.js";
import { NativeCoreSession } from "../core/native-core-session.js";
import { MAX_HEADLESS_FRAMES, runNativeHeadless } from "./native-headless.js";
import { drawVdpFrameToCanvas } from "../core/vdp.js";
import { attachNativeAudioOutput, type NativeAudioOutput } from "./native-audio.js";
import {
  advanceSceneSprites,
  createSceneSpriteRuntime,
  drawSceneSprites,
  drawSceneWithSprites,
} from "./sprite-runtime.js";
import {
  GameRuntime,
  replayInputAt,
  replayLength,
  type GameEntityState,
  type GameEvent,
  type GamePhase,
} from "./game-runtime.js";
import {
  OpenLogicCampaign,
  type CampaignEvent,
  type CampaignPhase,
  type CampaignSfxCue,
  type OpenLogicCampaignSnapshot,
} from "./campaign.js";
import { drawRuntimeEntities, drawRuntimeProjectiles } from "./entity-renderer.js";
import { drawHudOverlay } from "./overlay.js";
import { drawSceneTexts } from "./font-renderer.js";
import { parseRemakeFontAssetJson, type RemakeFontAsset } from "@ai-gen-reverser/contracts/texts.js";
import {
  createPresentationBindings,
  resolveLevelPaletteOverride,
} from "./presentation-bindings.js";
import { createFunctionOverrides } from "./function-overrides.js";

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
  // Этап 13.2: слой bindings — подмена отображения/звука при сохранении логики.
  const bindingsWarnings: string[] = [];
  const presentation = createPresentationBindings(pack.bindings, { warnings: bindingsWarnings });
  for (const warning of presentation.warningsList()) {
    console.warn(`Bindings: ${warning}`);
  }
  // Этап 13.3: реестр overrides функций (разрешение по ID/имени/адресу и контракт).
  const overrideWarnings: string[] = [];
  const functionOverrides = createFunctionOverrides(pack.overrides, { warnings: overrideWarnings });
  const overridesState = (): Record<string, unknown> => ({
    summary: functionOverrides.summary(),
    traces: functionOverrides.traceState(),
    warnings: functionOverrides.warningsList(),
  });
  const titleScene = resolveScene(pack);
  const nativeScene = pack.scenes.find((scene) => scene.kind === "native" && scene.native) ?? null;
  const params = new URLSearchParams(typeof location !== "undefined" ? location.search : "");

  // Этап 12.5: headless-режим (`?headless=1&frames=N`) — синхронный прогон точной копии
  // без Canvas/RAF/загрузки ремейк-UI; результат доступен через `__remakeDebug.getHeadlessReport()`.
  if (params.get("headless") === "1") {
    headingElement.textContent = pack.title ?? `Remake: ${pack.game}`;
    document.title = `${pack.title ?? pack.game} — Headless`;
    let report: Record<string, unknown> & { error?: string };
    try {
      if (!nativeScene?.native) throw new Error("в паке нет сцены native");
      const framesRaw = params.get("frames") ?? "60";
      if (!/^\d+$/.test(framesRaw)) {
        throw new Error(`headless frames must be an integer in 1..${MAX_HEADLESS_FRAMES}`);
      }
      const frames = Number(framesRaw);
      if (frames < 1 || frames > MAX_HEADLESS_FRAMES) {
        throw new Error(`headless frames must be an integer in 1..${MAX_HEADLESS_FRAMES}`);
      }
      const loaded = loadNativeCoreAssets(nativeScene.native, store);
      const headlessPalette = presentation.resolveVdpPaletteLines(pack);
      const headless = runNativeHeadless({
        rom: loaded.rom,
        wasm: loaded.wasm,
        frames,
        region: nativeScene.native.region,
        controller: nativeScene.native.controller,
        exceptionMode: nativeScene.native.exceptionMode,
        ...(nativeScene.native.entryAddress !== undefined
          ? { entryPoint: nativeScene.native.entryAddress }
          : {}),
        ...(nativeScene.native.maxFrames !== undefined
          ? { maxFrames: nativeScene.native.maxFrames }
          : {}),
        ...(headlessPalette !== undefined ? { paletteOverride: headlessPalette } : {}),
        // Headless-режим не рисует Canvas и не отдаёт звук: дайджесты всех кадров и PCM
        // отключаются (final-хеш считается всегда); `audio=1` включает PCM-дайджест,
        // если сцена не запретила `captureAudio`.
        digest: "none",
        captureAudio: params.get("audio") === "1" && nativeScene.native.captureAudio !== false,
        now: () => performance.now(),
      });
      report = { ...(headless as unknown as Record<string, unknown>) };
      statusElement.textContent = `Headless: ${pack.game} · frames ${headless.framesRun} · ${
        headless.halted ? `halted: ${headless.stopReason}` : "ok"
      } · final ${headless.final?.sha256.slice(0, 12) ?? "—"}`;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      report = { error: message };
      statusElement.textContent = `Headless недоступен: ${message}`;
    }
    const headlessDebug = {
      version: 1,
      demoMode: false,
      isHeadless: () => true,
      getMode: () => "fidelity",
      setMode: () => false,
      getHeadlessReport: () => report,
      getNativeState: () => report,
      getSnapshot: () => null,
      getPhase: () => "boot",
      getEvents: () => [],
      getStatus: () => statusElement.textContent ?? "",
      getError: () => (typeof report.error === "string" ? report.error : ""),
      getFixedSteps: () => Number(report.framesRun ?? 0),
      saveState: () => null,
      loadState: () => false,
      getLastLoadError: () => null,
      getLogicState: () => null,
      getAudioState: () => null,
      getModsState: () => null,
      getBindingsState: () => ({
        summary: presentation.summary(),
        warnings: presentation.warningsList(),
      }),
      getOverridesState: () => overridesState(),
    };
    (window as unknown as { __remakeDebug?: typeof headlessDebug }).__remakeDebug = headlessDebug;
    return;
  }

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

  // Этап 16.2: шрифты текстов (JSON-ассеты из пака).
  const fontAssets = new Map<string, RemakeFontAsset>();
  for (const font of pack.fonts ?? []) {
    const fontUrl = store.resolve(font.asset);
    if (!fontUrl) throw new Error(`Не найден ассет шрифта '${font.id}'`);
    const parsedFont = parseRemakeFontAssetJson(await loadTextAsset(fontUrl));
    if (parsedFont.id !== font.id) {
      throw new Error(`Ассет шрифта '${font.id}' содержит id '${parsedFont.id}'`);
    }
    fontAssets.set(font.id, parsedFont);
  }

  // Спрайты сцен (7.2 + 13.2): sprite bindings применяются к spriteId при отображении;
  // для каждой сцены — свой runtime анимаций (логика/сцены пака не мутируются).
  const presentedScenes = new Map<string, RemakeScene>();
  const sceneSpriteRuntimes = new Map<string, ReturnType<typeof createSceneSpriteRuntime>>();
  for (const rawScene of pack.scenes) {
    const presented: RemakeScene = {
      ...rawScene,
      sprites: rawScene.sprites.map((placement) => ({
        ...placement,
        spriteId: presentation.resolveSpriteId(placement.spriteId),
      })),
    };
    presentedScenes.set(rawScene.id, presented);
    const runtime = createSceneSpriteRuntime(
      presented,
      (spriteId) => spriteAtlases.get(spriteId),
      (spriteId) => spriteImages.get(spriteId),
    );
    sceneSpriteRuntimes.set(rawScene.id, runtime);
    if (runtime.missing.length > 0) {
      console.warn(`Отсутствуют спрайты сцены '${rawScene.id}': ${runtime.missing.join(", ")}`);
    }
  }
  const resolveDisplayScene = (sceneId: string | undefined): RemakeScene => {
    const base = sceneId !== undefined ? pack.scenes.find((scene) => scene.id === sceneId) : undefined;
    const source = base ?? titleScene;
    const mappedId = presentation.resolveSceneId(source.id);
    const mapped = pack.scenes.find((scene) => scene.id === mappedId) ?? source;
    return presentedScenes.get(mapped.id) ?? mapped;
  };
  const spriteRuntimeFor = (scene: RemakeScene) =>
    sceneSpriteRuntimes.get(scene.id) ?? createSceneSpriteRuntime(
      scene,
      (spriteId) => spriteAtlases.get(spriteId),
      (spriteId) => spriteImages.get(spriteId),
    );

  // Этап 7.5/8.4: данные игры из пака. logic/program.json в браузерном Runtime не исполняется.
  let gameplayAsset: GameplayAsset | null = null;
  if (pack.logic.gameplay) {
    const gameplayUrl = store.resolve(pack.logic.gameplay);
    if (!gameplayUrl) throw new Error(`Не найден ассет данных игры: ${pack.logic.gameplay}`);
    gameplayAsset = parseGameplayAssetJson(await loadTextAsset(gameplayUrl));
    if (gameplayAsset.game !== pack.game) {
      throw new Error(`Ассет gameplay относится к игре '${gameplayAsset.game}', а не '${pack.game}'`);
    }
  }

  // Этап 17.1: data-driven игровая модель (общая, без ветвлений по id игры).
  let gameModel: GameModel | null = null;
  if (pack.gameModel) {
    const gameModelUrl = store.resolve(pack.gameModel);
    if (!gameModelUrl) throw new Error(`Не найден ассет игровой модели: ${pack.gameModel}`);
    gameModel = parseGameModelJson(await loadTextAsset(gameModelUrl));
    if (gameModel.game !== pack.game) {
      throw new Error(`Ассет игровой модели относится к игре '${gameModel.game}', а не '${pack.game}'`);
    }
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
    if (nativeAudio) {
      try {
        await nativeAudio.resume();
      } catch {
        // audio can stay suspended until a user gesture
      }
    }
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
      audioEngine.playSfx(presentation.resolveSfxId(sfxIds[digit - 1]!));
    } else if (event.code === "KeyP") {
      audioEngine.togglePause();
    }
  });

  // Этап 12.4: переключатель режимов fidelity (точная копия) / remake (ремейк).
  const demoMode = params.get("demo") === "1";
  const modeButton = document.getElementById("mode-button") as HTMLButtonElement | null;
  let mode: "remake" | "fidelity" = "remake";
  let nativeSession: NativeCoreSession | null = null;
  let nativeAudio: NativeAudioOutput | null = null;
  let nativeError: string | null = null;
  let remakeMusicPausedByMode = false;

  const ensureNativeSession = (): NativeCoreSession | null => {
    if (nativeSession) return nativeSession;
    if (!nativeScene?.native) {
      nativeError = "в паке нет сцены native";
      return null;
    }
    try {
      const loaded = loadNativeCoreAssets(nativeScene.native, store);
      const core = loadNativeCoreWasm(loaded.wasm);
      // PCM захватывается с частотой AudioContext: иначе при 48 кГц вывод на 44.1 кГц
      // (или наоборот) звучит ускоренно/с изменённым тоном.
      const wantAudio = nativeScene.native.captureAudio !== false;
      if (wantAudio) {
        nativeAudio = attachNativeAudioOutput();
      }
      const nativePalette = presentation.resolveVdpPaletteLines(pack);
      nativeSession = new NativeCoreSession(loaded.rom, core, {
        region: nativeScene.native.region,
        controller: nativeScene.native.controller,
        exceptionMode: nativeScene.native.exceptionMode,
        ...(nativeScene.native.entryAddress !== undefined
          ? { entryPoint: nativeScene.native.entryAddress }
          : {}),
        ...(nativeScene.native.maxFrames !== undefined ? { maxFrames: nativeScene.native.maxFrames } : {}),
        ...(nativePalette !== undefined ? { paletteOverride: nativePalette } : {}),
        captureAudio: wantAudio,
        ...(wantAudio && nativeAudio ? { audioSampleRate: nativeAudio.sampleRate } : {}),
      });
      nativeError = null;
      return nativeSession;
    } catch (error) {
      nativeAudio?.close();
      nativeAudio = null;
      nativeSession = null;
      nativeError = error instanceof Error ? error.message : String(error);
      console.warn("Режим точной копии недоступен:", nativeError);
      return null;
    }
  };

  const updateModeButton = (): void => {
    if (!modeButton) return;
    if (!nativeScene) {
      modeButton.style.display = "none";
      return;
    }
    modeButton.style.display = "inline-block";
    modeButton.textContent = mode === "fidelity" ? "Режим: Точная копия" : "Режим: Ремейк";
  };

  const setMode = (next: string): boolean => {
    if (next !== "remake" && next !== "fidelity") return false;
    if (next === "fidelity") {
      if (!ensureNativeSession()) {
        updateModeButton();
        return false;
      }
      // У режимов разные звуковые тракты: музыка ремейка не должна продолжать
      // играть поверх точной копии (и наоборот).
      if (audioEngine) {
        const remakeAudio = audioEngine.state();
        if (remakeAudio.musicSongId !== null && !remakeAudio.musicPaused) {
          audioEngine.pauseMusic();
          remakeMusicPausedByMode = true;
        }
        audioEngine.stopSfx();
      }
      void nativeAudio?.resume();
      mode = "fidelity";
    } else {
      // Не оставлять недоигранный PCM точной копии после возврата в ремейк.
      nativeAudio?.queue.clear();
      if (remakeMusicPausedByMode) {
        audioEngine?.resumeMusic();
        remakeMusicPausedByMode = false;
      }
      mode = "remake";
    }
    updateModeButton();
    return true;
  };

  if (modeButton) {
    modeButton.addEventListener("click", (event) => {
      event.stopPropagation();
      if (mode === "fidelity") setMode("remake");
      else {
        const ok = setMode("fidelity");
        if (!ok && nativeError) {
          statusElement.textContent = `Режим точной копии недоступен: ${nativeError}`;
        }
      }
    });
  }
  updateModeButton();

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

  // Этап 8.6: SDK v0 — хост модов/хуков из Base Pack + Project (виртуальный модуль).
  const mods = createRemakeMods({ pack, assets: store });
  for (const warning of mods.warnings ?? []) console.warn(`Mods: ${warning}`);

  // Этап 7.6/18.1: игровой слой. С извлечённой game-model браузерный ремейк
  // ведёт кампанию на открытой логике (`OpenLogicCampaign`); без модели —
  // прежний generic `GameRuntime` по gameplay.json (обратная совместимость).
  type RuntimeEvent = GameEvent | CampaignEvent;
  const slice = createGameSlice({ pack, gameplay: gameplayAsset, gameModel, levelAssets });
  const campaign = gameModel
    ? new OpenLogicCampaign(gameModel, {
        viewport: { width: pack.viewport.width, height: pack.viewport.height },
      })
    : null;
  const game = campaign ? null : new GameRuntime(slice, { hooks: mods });
  if (game) mods.bindRuntime?.(game);
  const titleDisplayScene = resolveDisplayScene(slice.titleSceneId);
  const menuDisplayScene =
    slice.menuSceneId !== undefined ? resolveDisplayScene(slice.menuSceneId) : titleDisplayScene;
  const selectDisplayScene =
    slice.selectSceneId !== undefined ? resolveDisplayScene(slice.selectSceneId) : menuDisplayScene;
  const briefingDisplayScene =
    slice.briefingSceneId !== undefined
      ? resolveDisplayScene(slice.briefingSceneId)
      : menuDisplayScene;
  const hudBackgroundScene = resolveDisplayScene(
    slice.hudSceneId ?? slice.backgroundSceneId,
  );
  const victoryDisplayScene =
    slice.victorySceneId !== undefined ? resolveDisplayScene(slice.victorySceneId) : null;
  const defeatDisplayScene =
    slice.defeatSceneId !== undefined ? resolveDisplayScene(slice.defeatSceneId) : null;
  const levelSceneId = slice.levelSceneId;
  const levelAsset = slice.level ?? null;

  const packSfxIds = new Set(pack.audio.sfx.map((entry) => entry.id));
  const campaignSfxId = (cue: CampaignSfxCue): string | undefined => {
    switch (cue) {
      case "select":
        return packSfxIds.has("sfxSelect") ? "sfxSelect" : undefined;
      case "move":
        return packSfxIds.has("sfxMove") ? "sfxMove" : undefined;
      case "confirm":
        return slice.audio?.startSfx ?? (packSfxIds.has("sfxConfirm") ? "sfxConfirm" : undefined);
      case "cancel":
        return packSfxIds.has("sfxCancel") ? "sfxCancel" : undefined;
      case "victory":
        return slice.audio?.victorySfx;
      case "defeat":
        return slice.audio?.defeatSfx;
    }
  };
  const campaignMusicForPhase = (phase: CampaignPhase | "boot"): string | undefined => {
    switch (phase) {
      case "title":
        return slice.audio?.titleMusic;
      case "menu":
        return slice.audio?.menuMusic ?? slice.audio?.titleMusic;
      case "select":
        return slice.audio?.selectMusic ?? slice.audio?.menuMusic ?? slice.audio?.titleMusic;
      case "briefing":
        return slice.audio?.briefingMusic ?? slice.audio?.menuMusic ?? slice.audio?.titleMusic;
      case "level":
        return slice.audio?.levelMusic;
      case "victory":
      case "finale":
        return slice.audio?.victoryMusic;
      case "defeat":
        return slice.audio?.defeatMusic;
      default:
        return undefined;
    }
  };

  const recordedEvents: RuntimeEvent[] = [];
  let loadStateError: string | null = null;
  const applyGameEvents = (events: readonly RuntimeEvent[]): void => {
    for (const event of events) {
      recordedEvents.push(event);
      if (event.type === "music") {
        audioEngine?.playMusic(presentation.resolveTrackId(event.id));
      } else if (event.type === "sfx") {
        if ("cue" in event) {
          const id = campaignSfxId(event.cue);
          if (id !== undefined) audioEngine?.playSfx(presentation.resolveSfxId(id));
        } else {
          audioEngine?.playSfx(presentation.resolveSfxId(event.id));
        }
      } else if (event.type === "phase") {
        if (campaign) {
          if (event.phase === "pause") audioEngine?.pauseMusic();
          else if (event.previous === "pause" && event.phase === "level") audioEngine?.resumeMusic();
          else if ((event.phase as CampaignPhase | "boot") !== "boot") {
            const track = campaignMusicForPhase(event.phase as CampaignPhase);
            if (track !== undefined) audioEngine?.playMusic(presentation.resolveTrackId(track));
          }
        } else if (event.phase === "pause") audioEngine?.pauseMusic();
        else if (event.previous === "pause" && event.phase === "level") audioEngine?.resumeMusic();
      }
    }
  };
  applyGameEvents(campaign ? campaign.boot() : game!.boot());
  void resumeAudio();

  const demoScript = createGameDemoScript(pack.game, pack);
  const demoLength = replayLength(demoScript);
  let demoStep = 0;
  let nativeDemoStep = 0;

  const loop = new FixedStepLoop();
  // Режим точной копии привязан к реальному времени: один эмуляционный кадр
  // Genesis = 1/60 с (NTSC) или 1/50 с (PAL), независимо от частоты монитора
  // (на 144-Гц requestAnimationFrame иначе ускоряет и игру, и звук).
  const nativeStepSeconds = nativeScene?.native?.region === "pal" ? 1 / 50 : 1 / 60;
  const nativeLoop = new FixedStepLoop({
    stepSeconds: nativeStepSeconds,
    maxFrameSeconds: nativeStepSeconds * 3,
  });
  let lastTime = performance.now();
  let lastStatus = "";

  // Этап 7.7/18.1: read-only отладочный снимок состояния для headless-валидации/регрессий.
  const debugApi = {
    version: 1,
    demoMode,
    isHeadless: () => false,
    getHeadlessReport: () => null,
    getMode: () => mode,
    setMode: (next: string) => setMode(next),
    getNativeState: () =>
      nativeSession
        ? { ...nativeSession.stateSnapshot(), mode, error: nativeError }
        : { mode, error: nativeError, frame: 0, halted: true, initialized: false },
    getSnapshot: () => (campaign ? campaign.gameSnapshot() : game!.snapshot()),
    getPhase: () => (campaign ? campaign.gameSnapshot().phase : game!.phase),
    getEvents: () => recordedEvents.slice(),
    getStatus: () => statusElement.textContent ?? "",
    getError: () => document.getElementById("error")?.textContent ?? "",
    getFixedSteps: () => loop.stepCount,
    // Этап 15.0a/18.1: сохранение/восстановление состояния (GameRuntime или кампании open-logic).
    // Контракт loadState: true при успехе, false при ошибке валидации/чужой игре;
    // текст ошибки доступен через getLastLoadError() (TD-50).
    saveState: () => (campaign ? campaign.saveState() : game!.saveState()),
    loadState: (input: unknown) => {
      try {
        if (campaign) campaign.loadState(input);
        else game!.loadState(input);
        loadStateError = null;
        return true;
      } catch (error) {
        loadStateError = error instanceof Error ? error.message : String(error);
        return false;
      }
    },
    getLastLoadError: () => loadStateError,
    getLogicState: () => (campaign ? campaign.stateView() : null),
    getAudioState: () => audioEngine?.state() ?? null,
    getModsState: () => (mods.state?.() as Record<string, unknown> | undefined) ?? null,
    getBindingsState: () => ({
      summary: presentation.summary(),
      warnings: presentation.warningsList(),
    }),
    getOverridesState: () => overridesState(),
    // Этап 18.1: кампания/прогресс/миссии для отладки и E2E.
    getCampaignState: () => (campaign ? campaign.snapshot() : null),
    getCampaignProgress: () => (campaign ? campaign.progressView : null),
    getCampaignMissions: () => (campaign ? campaign.missions() : null),
    getCampaignHud: () => (campaign ? campaign.hud() : null),
    getOpenLogicState: () => (campaign ? campaign.stateView() : null),
  };
  (window as unknown as { __remakeDebug?: typeof debugApi }).__remakeDebug = debugApi;

  // ?mode=fidelity|remake (и совместимый ?fidelity=1) выбирает стартовый режим.
  const requestedMode = params.get("mode") ?? (params.get("fidelity") === "1" ? "fidelity" : null);
  if (requestedMode === "fidelity" || requestedMode === "remake") {
    if (!setMode(requestedMode)) {
      console.warn(`Режим '${requestedMode}' недоступен: ${nativeError ?? "unknown error"}`);
    }
  }

  const openLogicEntityViews = (snapshot: OpenLogicCampaignSnapshot): GameEntityState[] => {
    return snapshot.entities.map((entity) => {
      const definition =
        entity.kind === "unit"
          ? gameModel?.units[entity.type]
          : gameModel?.buildings[entity.type];
      return {
        id: entity.id,
        type: entity.type,
        ...(entity.name !== undefined ? { name: entity.name } : {}),
        ...(definition?.sprite !== undefined ? { sprite: definition.sprite } : {}),
        ...(definition?.animation !== undefined ? { animation: definition.animation } : {}),
        faction: entity.faction,
        x: entity.x,
        y: entity.y,
        width: entity.width,
        height: entity.height,
        speed: 0,
        stats: {},
        hp: entity.hp,
        maxHp: entity.maxHp ?? Math.max(1, entity.hp),
        alive: entity.alive,
        hflip: false,
        vflip: false,
        zIndex: 0,
        animationMs: snapshot.missionTimeMs,
        fireCooldownMs: 0,
        contactCooldownMs: 0,
        hitMs: 0,
        aimX: 0,
        aimY: 0,
      };
    });
  };

  const campaignSceneForPhase = (phase: CampaignPhase): RemakeScene | null => {
    if (!campaign || !gameModel) return null;
    const modelScenes = resolveGameModelScenes(gameModel, campaign.missionId ?? undefined);
    const mappedKey = phase === "finale" ? "victory" : phase;
    const sceneId =
      mappedKey === "title" ||
      mappedKey === "menu" ||
      mappedKey === "select" ||
      mappedKey === "briefing" ||
      mappedKey === "victory" ||
      mappedKey === "defeat"
        ? modelScenes[mappedKey]
        : undefined;
    if (sceneId !== undefined) {
      const found = pack.scenes.find((scene) => scene.id === sceneId);
      if (found) return resolveDisplayScene(found.id);
    }
    switch (phase) {
      case "title":
        return titleDisplayScene;
      case "menu":
        return menuDisplayScene;
      case "select":
        return selectDisplayScene;
      case "briefing":
        return briefingDisplayScene;
      case "victory":
      case "finale":
        return victoryDisplayScene;
      case "defeat":
        return defeatDisplayScene;
      default:
        return null;
    }
  };

  const drawLevelScene = (phase: GamePhase | CampaignPhase) => {
    const campaignView = campaign ? campaign.snapshot() : null;
    const camera = campaignView ? campaignView.camera : game!.camera;
    const missionTimeMs = campaignView ? campaignView.missionTimeMs : game!.missionTimeMs;
    if (levelAsset) {
      const rawLevelScene =
        levelSceneId !== undefined ? pack.scenes.find((scene) => scene.id === levelSceneId) : undefined;
      const levelPaletteOverride = resolveLevelPaletteOverride(presentation, pack, {
        ...(levelSceneId !== undefined ? { sceneId: levelSceneId } : {}),
        ...(rawLevelScene?.paletteId !== undefined ? { scenePaletteId: rawLevelScene.paletteId } : {}),
        levelId: levelAsset.id,
      });
      const frame = renderLevelFrame(levelAsset, {
        viewport: { width: pack.viewport.width, height: pack.viewport.height },
        camera,
        timeMs: missionTimeMs,
        ...(levelPaletteOverride !== undefined ? { paletteLines: levelPaletteOverride } : {}),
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
      drawScene(drawContext, pack, hudBackgroundScene, (assetPath) => images.get(assetPath));
    }
    const entitySources = {
      resolveAtlas: (spriteId: string) => spriteAtlases.get(spriteId),
      resolveImage: (spriteId: string) => spriteImages.get(spriteId),
      resolveSpriteId: (entity: { id?: string; type?: string; sprite?: string }) =>
        presentation.resolveEntitySprite(entity),
    };
    if (phase !== "gameOver" && phase !== "defeat" && phase !== "finale") {
      // Этап 16.3: спрайты level-сцены (SAT/UI поверх реального тайлового фона).
      if (levelSceneId !== undefined) {
        const presentedLevelScene = resolveDisplayScene(levelSceneId);
        if (presentedLevelScene.sprites.length > 0) {
          drawSceneSprites(
            drawContext,
            presentedLevelScene,
            spriteRuntimeFor(presentedLevelScene).handles,
          );
        }
      }
      if (campaignView) {
        drawRuntimeEntities(
          drawContext,
          openLogicEntityViews(campaignView),
          campaignView.camera,
          entitySources,
        );
      } else if (game) {
        drawRuntimeEntities(drawContext, game.entities, game.camera, entitySources);
        drawRuntimeProjectiles(drawContext, game.projectiles, game.camera);
      }
    }
    if (levelSceneId !== undefined) {
      const rawLevelScene = pack.scenes.find((scene) => scene.id === levelSceneId);
      if (rawLevelScene) drawSceneTexts(drawContext, pack, rawLevelScene, fontAssets);
    }
  };

  const render = () => {
    let hud: { lines: readonly string[]; prompt: string };
    if (campaign) {
      const phase = campaign.phase;
      if (phase === "title" || phase === "menu" || phase === "select" || phase === "briefing") {
        const scene = campaignSceneForPhase(phase);
        if (scene) {
          drawSceneWithSprites(
            drawContext,
            pack,
            scene,
            (assetPath) => images.get(assetPath),
            spriteRuntimeFor(scene).handles,
          );
          drawSceneTexts(drawContext, pack, scene, fontAssets);
        }
      } else if (phase === "victory" || phase === "finale") {
        const scene = campaignSceneForPhase("victory");
        if (scene) {
          drawSceneWithSprites(
            drawContext,
            pack,
            scene,
            (assetPath) => images.get(assetPath),
            spriteRuntimeFor(scene).handles,
          );
          drawSceneTexts(drawContext, pack, scene, fontAssets);
        } else {
          drawLevelScene(phase);
        }
      } else if (phase === "defeat") {
        const scene = campaignSceneForPhase("defeat");
        if (scene) {
          drawSceneWithSprites(
            drawContext,
            pack,
            scene,
            (assetPath) => images.get(assetPath),
            spriteRuntimeFor(scene).handles,
          );
          drawSceneTexts(drawContext, pack, scene, fontAssets);
        } else {
          drawLevelScene(phase);
        }
      } else {
        drawLevelScene(phase);
      }
      hud = campaign.hud();
    } else {
      const runtime = game!;
      const phase = runtime.phase;
      if (phase === "title" || phase === "menu" || phase === "select" || phase === "briefing" || phase === "boot") {
        const scene =
          phase === "menu"
            ? menuDisplayScene
            : phase === "select"
              ? selectDisplayScene
              : phase === "briefing"
                ? briefingDisplayScene
                : titleDisplayScene;
        drawSceneWithSprites(
          drawContext,
          pack,
          scene,
          (assetPath) => images.get(assetPath),
          spriteRuntimeFor(scene).handles,
        );
        drawSceneTexts(drawContext, pack, scene, fontAssets);
      } else if (phase === "victory" && victoryDisplayScene) {
        drawSceneWithSprites(
          drawContext,
          pack,
          victoryDisplayScene,
          (assetPath) => images.get(assetPath),
          spriteRuntimeFor(victoryDisplayScene).handles,
        );
        drawSceneTexts(drawContext, pack, victoryDisplayScene, fontAssets);
      } else if (phase === "gameOver" && defeatDisplayScene) {
        drawSceneWithSprites(
          drawContext,
          pack,
          defeatDisplayScene,
          (assetPath) => images.get(assetPath),
          spriteRuntimeFor(defeatDisplayScene).handles,
        );
        drawSceneTexts(drawContext, pack, defeatDisplayScene, fontAssets);
      } else {
        drawLevelScene(phase);
      }
      hud = runtime.hud();
    }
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

    // Этап 12.4: режим точной копии — скомпилированное ядро на HLE-железе, VDP-кадр на Canvas.
    if (mode === "fidelity" && nativeSession) {
      try {
        const framesToRun = nativeLoop.advance(deltaSeconds, () => undefined);
        if (framesToRun === 0) {
          // Тик монитора короче кадра Genesis (например, 144-Гц): кадр ещё не накопился.
          requestAnimationFrame(frame);
          return;
        }
        const heldMask = keyboard.mask | gamepad.mask;
        let nativeResult: ReturnType<NativeCoreSession["runFrame"]> | null = null;
        for (let step = 0; step < framesToRun; step++) {
          let inputMask = heldMask;
          if (demoMode && inputMask === 0) {
            if (nativeDemoStep < demoLength) inputMask = replayInputAt(demoScript, nativeDemoStep);
            nativeDemoStep++;
          }
          const frameResult = nativeSession.runFrame(inputMask);
          const nativePcm = nativeSession.takeCapturedAudio();
          if (nativePcm.length > 0) nativeAudio?.pushPcm(nativePcm);
          nativeResult = frameResult;
          if (frameResult.halted) break;
        }
        if (!nativeResult) {
          requestAnimationFrame(frame);
          return;
        }
        context.imageSmoothingEnabled = false;
        context.fillStyle = "#000000";
        context.fillRect(0, 0, pack.viewport.width, pack.viewport.height);
        const dx = Math.max(0, Math.floor((pack.viewport.width - nativeResult.rendered.width) / 2));
        const dy = Math.max(0, Math.floor((pack.viewport.height - nativeResult.rendered.height) / 2));
        drawVdpFrameToCanvas(
          context as unknown as Parameters<typeof drawVdpFrameToCanvas>[0],
          nativeResult.rendered,
          { dx, dy },
        );
        const pressedNative = [...new Set([...keyboard.pressedButtons(), ...gamepad.pressedButtons()])];
        const nativeState = nativeSession.stateSnapshot();
        const nativeStatus = `Game: ${pack.game} · Mode: fidelity (точная копия) · Native frame: ${
          nativeResult.frame
        } · PC: 0x${nativeState.pc.toString(16).padStart(6, "0")} · Steps: ${nativeResult.steps} · ${
          nativeResult.halted ? `Остановлено: ${nativeResult.stopReason}` : "Работает"
        }${nativeAudio ? ` · Audio [${nativeAudio.state()}]` : ""} · Input: ${
          pressedNative.length > 0 ? pressedNative.join(", ") : "—"
        }`;
        if (nativeStatus !== lastStatus) {
          statusElement.textContent = nativeStatus;
          lastStatus = nativeStatus;
        }
        requestAnimationFrame(frame);
        return;
      } catch (error) {
        nativeError = error instanceof Error ? error.message : String(error);
        console.warn("Ошибка режима точной копии, переход в ремейк:", nativeError);
        setMode("remake");
      }
    }

    loop.advance(deltaSeconds, (dt) => {
      let inputMask = keyboard.mask | gamepad.mask;
      if (demoMode && inputMask === 0) {
        if (campaign) {
          // Кампания-демо: подтверждение раз в 24 шага (титул → меню → выбор →
          // брифинг → уровень → победа → следующая миссия → финал).
          if (demoStep % 24 === 0) inputMask = INPUT_C;
          demoStep++;
        } else {
          const runtime = game!;
          const terminal = runtime.phase === "victory" || runtime.phase === "gameOver";
          if (!terminal && demoStep < demoLength) {
            inputMask = replayInputAt(demoScript, demoStep);
          }
          demoStep++;
        }
      }
      for (const runtime of sceneSpriteRuntimes.values()) {
        advanceSceneSprites(runtime.handles, dt * 1000);
      }
      if (campaign) {
        const result = campaign.step(inputMask);
        applyGameEvents(result.events);
      } else {
        const result = game!.step(dt, inputMask);
        applyGameEvents(result.events);
      }
    });

    render();

    const pressed = [...new Set([...keyboard.pressedButtons(), ...gamepad.pressedButtons()])];
    const audioState = audioEngine?.state();
    const audioStatus = audioState
      ? ` · Audio: ${audioState.musicSongId ?? "—"}${audioState.musicPaused ? " (paused)" : ""}${
          audioOutput ? ` [${audioOutput.context.state}]` : ""
        }${sfxIds.length > 0 ? ` · SFX: 1-${sfxIds.length}` : ""}`
      : "";
    let status: string;
    if (campaign) {
      const view = campaign.snapshot();
      const alive = view.entities.filter((entity) => entity.alive).length;
      status = `Game: ${pack.game} · Phase: ${view.phase}${demoMode ? " (demo)" : ""} · House: ${
        view.houseId ?? "—"
      } · Mission: ${view.missionId ?? "—"} · Time: ${Math.round(
        view.missionTimeMs / 1000,
      )}s · Entities: ${alive}/${view.entities.length} · Enemies: ${view.enemiesLeft} · Fixed steps: ${
        loop.stepCount
      } · Input: ${pressed.length > 0 ? pressed.join(", ") : "—"}${audioStatus}`;
    } else {
      const runtime = game!;
      const player = runtime.player;
      status = `Game: ${pack.game} · Phase: ${runtime.phase}${demoMode ? " (demo)" : ""} · Time: ${Math.round(
        runtime.missionTimeMs / 1000,
      )}s${player ? ` · HP: ${Math.ceil(player.hp)}/${Math.ceil(player.maxHp)}` : ""} · Entities: ${
        runtime.entities.filter((entity) => entity.alive).length
      }/${runtime.entities.length} · Enemies: ${runtime.getEnemyCount()} · Fixed steps: ${loop.stepCount} · Input: ${
        pressed.length > 0 ? pressed.join(", ") : "—"
      }${audioStatus}`;
    }
    if (status !== lastStatus) {
      statusElement.textContent = status;
      lastStatus = status;
    }

    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}

boot().catch(showError);
