# Браузерный ремейк: Remake Pack и рантайм (Этап 7)

## Архитектура

Extract once → Remake Pack → Runtime.

- **Экспорт (Node)**: `services/builder/src/remake-export.ts` читает `workspace/extracted/<game>/manifest.json` и уже извлечённые ассеты (PNG заглавного экрана, `palette.json`, MIDI, TS-функции логики), копирует их в `workspace/extracted/<game>/remake/assets/` и пишет `remake/pack.json`. ROM, radare2 и LLM не нужны.
- **Remake Pack (данные)**: версионируемый JSON (`schemaVersion: 1`) по zod-схеме `packages/contracts/src/remake-pack.ts`. Содержит `game`, `title?`, `viewport`, `palettes`, `tilesets`, `sprites`, `scenes`, `levels`, `audio`, `logic`, `assets`, `warnings`. Пути ассетов — безопасные относительные POSIX-пути внутри пака; `romPath` и байты ROM в пак не попадают. Невалидный/частичный пак отклоняется с понятными ошибками (`RemakePackValidationError`), а отсутствующие при экспорте ассеты дают `warnings` и деградацию (например, пустой `scenes`).
- **Runtime (браузер)**: `packages/runtime/src/remake/` не импортирует Node-модули. Читает только пак и ассеты. Сборка `npm run build:web` встраивает пак и ассеты (data URL) в `dist/web/runtime.js` + `dist/web/index.html`; страница открывается без сервера, Node.js и ROM.

## Команды

Экспорт пака и сборка web: `remake`/`export-remake-pack`, `build-remake`, `npm run build:web`/`play`; синтаксис и опции — [../docs/cli.md](../docs/cli.md), быстрый старт — [../README.md](../README.md).

## Секции Remake Pack

| Секция | Назначение в 7.1 | Задел на следующие этапы |
| --- | --- | --- |
| `palettes` | `[{ id, lines: hex[][] }]` из `palette.json` (по 16 цветов) | палитровые циклы, несколько палитр |
| `tilesets` | `[]` | тайлсеты/тайлмапы уровней (7.3) |
| `sprites` | `[{ id, asset (PNG), metadata (JSON атласа), width, height, animations[], paletteId? }]` (7.2) | — |
| `scenes` | заглавный экран `{ id: "title", kind: "title", background: { type: "image", asset, width, height }, paletteId?, music?, sprites: [...] }`; `sprites[]` — размещения анимированных спрайтов (7.2) | меню/уровни/катсцены |
| `fonts`, `texts` | `fonts: [{ id, asset, width, height, firstChar, glyphCount, advance, lineHeight }]`, `texts: [{ id, address?, text }]`, `scenes[].texts: [{ textId, fontId?, x, y, uppercase, wrapWidth?, clear? }]` (16.2; подробности — [texts.md](texts.md)) | рендер текста шрифтом игры (`font-renderer.ts`) |
| `levels` | `[{ id, sceneId?, title, width, height, asset }]` (7.3: JSON-ассет уровня: тайлы, слои, коллизии, палитровые циклы, HUD) | — |
| `audio` | `{ tracks: [{ id, asset, format: "midi"\|"wav"\|"soundbank", ... }], sfx: [{ id, asset, format? }], patches: [{ id, asset, format? }], soundBank?: asset }`; `soundBank` — ассет `assets/sounds/sound_bank.json` (7.4), `sfx`/`patches` ссылаются на него | — |
| `logic` | функции из `manifest.logic.functions` + `callGraph?`; 7.5: `program?` (JSON исполняемой модели), `gameplay?` (JSON данных игры) | игровой цикл (7.6) |
| `assets` | `[{ path, kind, mediaType, bytes, sha256 }]` | все бинарные/текстовые ассеты пака |
| `warnings` | предупреждения экспорта/манифеста | — |

## Рантайм-каркас (`packages/runtime/src/remake/`)

- `pack-loader.ts` — `loadRemakePack`, `createMapAssetStore`, `findMissingPackAssets`, `resolveScene` (сцена по id или первая `kind: "title"`).
- `game-loop.ts` — `FixedStepLoop` с шагом 1/60 с и обрезкой долгого кадра (`maxFrameSeconds`, по умолчанию 0.25 с); детерминирован по последовательности `deltaSeconds`.
- `input.ts` — `InputState` (битовая маска), маппинг клавиатуры (стрелки/WASD, Z/X/C, Enter/Space) и стандартного геймпада W3C, DOM-адаптер `attachKeyboardInput`.
- `renderer.ts` — `computeIntegerScale` (целочисленное масштабирование 320×224), `drawScene`/`drawSceneBackground` (Canvas 2D, `imageSmoothingEnabled = false`).
- `sprite-runtime.ts` (7.2) — `createSceneSpriteRuntime` (атласы + изображения + состояния анимаций), `advanceSceneSprites`/`advanceSpriteAnimation` (детерминированный шаг: loop по модулю, non-loop держит последний кадр), `resolveSpriteAnimationFrame`, `sortSceneSprites` (слой → zIndex → порядок), `drawSceneWithSprites` (чёрный фон → слой `back` → фоновая картинка → слой `front`; frame-подпрямоугольник атласа, origin, hflip/vflip через Canvas-трансформации), `drawSceneSprites` (только спрайты поверх готового фона), `computeSpriteHitboxScreenRect`.
- `level-renderer.ts` (7.3) — `renderLevelFrame` (детерминированный RGBA-рендер тайлового уровня: слои `background → foreground → hud`, камера/параллакс/автопрокрутка/wrap, flips/палитровые линии/прозрачный 0), `decodeLevelTiles`, `applyPaletteCycles`.
- `level-runtime.ts` (7.3) — `createLevelRuntime`, `advanceLevelRuntime` (время + камера по маске ввода, clamp к границам уровня), `setLevelCamera`, `clampLevelCamera`, `renderLevelRuntime`, API коллизий `isSolidLevelTile`/`isSolidLevelPixel`/`levelRectCollides`/`moveLevelRect` (шаг ≤1 px, раздельные оси).
- `font-renderer.ts` (16.2) — рендер текста глифами шрифта игры (4bpp-тайлы + палитра): `drawRemakeText`/`drawSceneTexts` (пиксели через `fillRect`, `uppercase`, перенос `wrapWidth`, `clear`), `rasterizeRemakeText` (RGBA для Studio-превью/тестов).
- `main.ts` + `index.html` — загрузка встроенного пака, атласов, уровней и шрифтов (JSON/PNG из data URL), отрисовка сцены со спрайтами и текстовыми оверлеями `scenes[].texts` (или level-сцены через offscreen canvas), HUD-строка статуса (игра/сцена/уровень/камера/спрайты/шаги/ввод), ошибки показываются в `#error`.

## Конфиг игры

В `workspace/games-configs/<game>.json` добавлен обратно совместимый необязательный блок:

```json
"remake": {
  "title": "Dune: The Battle for Arrakis — Remake",
  "titleMusic": "mainTheme",
  "viewport": { "width": 320, "height": 224 },
  "texts": {
    "font": { "source": "vdp", "frame": 2200, "tileBase": "0x0480", "firstChar": 32, "glyphCount": 95 },
    "overlays": [{ "sceneId": "menu", "textAddress": "0x0173FC", "x": 112, "y": 196 }]
  }
}
```

`title` попадает в заголовок сцены/страницы, `titleMusic` выбирает трек из `audio.tracks` для заглавного экрана (если не найден — warning и первый трек), `viewport` задаёт виртуальный экран.

## Спрайты, анимации и атласы (Этап 7.2)

1. В конфиге игры добавляется секция `graphics.sprites.<name>`: `tiles` (адрес/формат,
   поддерживаются `none`, `dune-lzss`, `dune-lzss-list`, `kosinski`, `nemesis`, `enigma`),
   `paletteSegments`, источник кадров `source` (`sat` — сырая таблица SAT в ROM,
   `followLinks`/`count`; или `definitions` — явные SAT-подобные записи), необязательные
   `animations`, `origin`, `hitbox`, `atlasWidth`.
2. `node dist/index.js extract-sprites <rom> [sprite-name]` (или `SpriteExtractorTool` с
   `name: "extract_sprites"`) пишет `extracted/<game>/graphics/sprites/<name>.png` +
   `<name>.json` (формат `spriteAtlasSchema`: frames/origin/hitbox/paletteLine/priority/animations).
3. В `remake` (конфиг игры) можно добавить `sceneSprites: [{ sprite, animation?, x, y, layer?, zIndex?, hflip?, vflip?, playing?, sceneId? }]`;
   `remake <game>` копирует атласы в пак (`assets/sprites/...`, `sprites[]`) и добавляет
   размещения в `scenes[].sprites[]`. Отсутствующие атласы/анимации/спрайты дают `warnings`.
4. `npm run build:web` встраивает PNG+JSON атласов в data URL; рантайм проигрывает анимации
   на фиксированном шаге 1/60 с и рисует спрайты поверх/под фоном с корректными палитрами
   (цвета уже запечены в PNG по paletteLine), flips, origin и hitbox.

Подробности формата SAT и атласа — `knowledge/vdp-registers.md`.

## Уровни, тайлмапы, скролл и коллизии (Этап 7.3)

1. В конфиге игры добавляется секция `levels.<name>`: `tiles` и `paletteSegments` (общие для
   уровня), `layers[]` (`id`, `role: background|foreground|hud`, `plane` с адресом/форматом/
   размерами/offsetX/offsetY/`tileBase`/`transparentColor0`, опциональные `metatiles`,
   `scroll { factorX, factorY, autoX, autoY, wrapX, wrapY }`), `collision` (`layer?`,
   `solidTiles?`, `treatEmptyAsSolid?`), `paletteCycles`, `hud` (`font` + `texts`),
   `spawn`, `sceneId`/`title`/`music`.
2. `node dist/index.js extract-levels <rom> [level]` (или `LevelExtractorTool` с
   `name: "extract_levels"`) пишет `extracted/<game>/levels/<name>.json` (формат
   `levelSchema`: `tilesBase64`, `paletteLines`, `layers[]`, `collision`, `paletteCycles`,
   `spawn`) и `<name>.png` — превью стартового кадра. Поддерживаются plane-форматы `none`,
   `dune-lzss`, `dune-lzss-list` (chunk-list Dune), `kosinski`, `nemesis`, `enigma`.
3. `remake <game>` копирует уровни в `assets/levels/...`, добавляет `levels[]`, палитру
   `level_<name>` и сцену `kind: "level"` с `levelId` (из `levels.<name>.sceneId`, по
   умолчанию `level_<name>`) и `music`/`title`. Отсутствующие/битые уровни дают `warnings`.
4. Рантайм (`level-renderer.ts` + `level-runtime.ts`) рендерит многослойный скролл с
   камерой (стрелки/WASD/геймпад), параллаксом, автопрокруткой, зацикливанием, HUD и
   палитровыми циклами; предоставляет API коллизий (`levelRectCollides`,
   `moveLevelRect`, `isSolidLevelPixel`, `isSolidLevelTile`). `build-web.mjs` встраивает
   JSON уровней в data URL, `main.ts` рисует их через offscreen canvas.

Подробности формата уровня/конфига и API — `knowledge/vdp-registers.md`.

## Ограничения 7.3

- Заглавный экран рендерится как статическое PNG-изображение из пака; level-сцена рисуется
  программным тайловым рендерером (7.3). Приоритет plane по биту 15, VDP-окно,
  растровые HInt-эффекты и DMA-анимации CRAM не моделируются.
- Спрайты сцены рисуются поверх уровня в экранных координатах; привязка сущностей к миру,
  камера за игроком, физика и игровой цикл — 7.5–7.6.
- Анимации спрайтов/уровня задаются в конфиге, автоматическое восстановление из кода не
  реализовано; переключение анимаций логикой — 7.5–7.6.
- Звук (7.4): в пак встраивается SoundBank JSON; браузерный рантайм синтезирует YM2612 4-op FM + SN76489 PSG + DAC-сэмплы через `AudioEngine`/`SongSynthesizer` (WebAudio ScriptProcessor). MIDI/WAV-ассеты остаются в паке для совместимости/внешних плееров; точное соответствие аппаратному YM2612 (LFO/SSG-EG/точные тайминги Z80) не моделируется, PSG-патчи Dune аппроксимированы (tone/noise + огибающая).
- Логика (7.5): исполняемая модель `logic/program.json` загружается в браузерный `RemakeLogicRuntime` (браузерно-безопасный M68k-интерпретатор `M68kState` + `RemakeMemory`); в 7.6 мост `GameLogicBridge` передаёт маску ввода в entry point `input` на каждом кадре уровня.
- Игровой слой и вертикальный срез — 7.6 (см. раздел ниже).
- Добавление новой игры: получить `manifest.json` через `full-reverse`, при необходимости добавить `remake`/`graphics.sprites`/`levels` в конфиг, выполнить `extract-sprites`/`extract-levels <rom>`, затем `remake <game>` и `node scripts/build-web.mjs <game>`.

## Логика как исполняемая модель и данные игры (Этап 7.5)

- **Программа логики (`extracted/<game>/logic/program.json`)** — версионируемый JSON (`remakeLogicProgramSchema`, `schemaVersion: 1`, `game`, `functions[{ key, name, address, endAddress, instructionCount, codeHex }]`, `unresolvedTargets`, `warnings`). `LogicAnalyzerAgent` (и `TeamLeadAgent`/`analyze-logic`) собирает `codeHex` из `buildM68kCodeImage` (только байты окна функции, не ROM целиком) и пишет файл рядом с `.ts`; `remake` копирует его в `assets/logic/program.json` и ставит `logic.program`.
- **Исполняемая модель (`services/extractor/src/core/remake-logic.ts`, браузерно-безопасно)**:
  - `RemakeMemory` (`M68kMemoryBus`): 64KB work RAM `0xFF0000–0xFFFFFF`, загружаемые регионы кода/данных по оригинальным адресам, контроллеры `0xA10003/05/07`, I/O-бэкенд `{ readController?, readVdp?/writeVdp?, readSound?/writeSound?, read?, write?, onFrame? }`, `tickFrame()` (счётчик VBlank в RAM, по умолчанию `0xFF0006`, + `onFrame`), снимки RAM (`snapshotRamBase64`), `ioReadList`/`ioWriteList`.
  - `RemakeLogicRuntime(program, options)`: загружает окна кода функций в `RemakeMemory` и вызывает функцию по ключу/имени/адресу через `callFunction(target, { maxSteps?, maxCycles?, registers?, preserveRegisters? })`. Исполнение идёт тем же детерминированным `M68kState` (подмножество 68000, что и у эмулятора): реальные `JSR`/`BSR`/`RTS` между функциями по адресам, прямые и косвенные `JMP (An)`/`JSR (An)`, jump-таблицы через `loadDataRegion(address, bytes)`; `RTS` на сентинел `0` завершает вызов (`stopReason: "returned"`), возвращаются регистры/флаги/`trace`/предупреждения. Неподдерживаемые инструкции/выход за окно кода дают останов (`unsupported-opcode`/`address-error`), а не молчаливый `TODO`.
  - Тот же сценарий в `runM68kEmulator` (ROM + `initialMemory` + `inputFrames`) даёт идентичные RAM/регистры — это используется в тестах как эталонная сверка. С этапа 8.4 исполняемая модель принадлежит Extractor и в браузерном Runtime не запускается; `GameLogicBridge` (`services/extractor/src/core/logic-bridge.ts`) — тоже инструмент Extractor для сверки/отладки, а не часть браузерного игрового цикла.
- **Данные игры (`packages/contracts/src/gameplay.ts`)** — секции конфига:
  - `gameplay`: `entities` (статы/спрайт/фракция/speed/attackRange/размеры), `initialState` (`level?`, `entities[{ id?, type, x, y, stats? }]`, `variables`), `rules` (`player?`, `damageFormula?`, `victoryCondition?`, `defeatCondition?`);
  - `logic.data`: `tables` (`{ address, entrySize, count, fields[{ name, offset, type }] }`, типы `u8/i8/u16/i16/u32/i32`), `constants`, `entryPoints` (`{ function? | address?, description? }`);
  - `node dist/index.js extract-data-table <rom> [table]` (`DataTableTool`, `extract_data_table`) → `extracted/<game>/logic/data_tables.json`; `node dist/index.js analyze-gameplay <rom>` (`GameplayAnalyzerAgent`) → `extracted/<game>/gameplay/gameplay.json` (`gameplayAssetSchema`); `extract-all` запускает агента, если секции заданы; `remake` копирует файл в `assets/gameplay/gameplay.json` и ставит `logic.gameplay`. Битые/несовпадающие файлы → `warnings` и деградация пака.
- **Эмулятор для валидации (7.5)** — `runM68kEmulator`/`emulate_m68k`: `maxFrames` + `cyclesPerFrame` (по умолчанию 128006 тактов/кадр NTSC / 152923 PAL, stop `frame-limit`), `inputFrames[{ controller1?, controller2?, controller3? }]`, `frameCounter { address, size }`, `snapshots[{ atStep?/atFrame?, label? }]` → `ramBase64`, `entryPoints` → `entryHits`, `memoryTrace { addresses?, includeReads?, includeWrites?, maxRecords? }`; всё детерминировано.
- **Ограничения 7.5**: окна функций ограничены `instructionCount` (1..1000) и не содержат автоматически переходы между окнами/вызываемые вне плана функции — такие цели попадают в `unresolvedTargets`/останов; данные таблиц нужно загружать в `RemakeMemory` по их оригинальным адресам (в 7.6 это свяжет игровой слой); `gameplay`/`logic.data` пока описываются конфигом игры (LLM-автопоиск данных не реализован); `M68kState` по-прежнему не моделирует VDP/Z80/прерывания и точные тайминги.

## Звук ремейка (Этап 7.4): SoundBank, FM/PSG-синтез, SFX

- Конфиг: `sounds.patches.<set> { fmTableAddress, psgTableAddress?, pcmTableAddress? }`,
  `sounds.music.<key>.patches?`, `sounds.sfx.<key> { title?, bankAddress, songId, durationTicks?, patches?, loop? }`.
  Подробности формата GEMS-патчей/DAC/SFX — в `knowledge/sound-drivers.md` (раздел 9).
- `node dist/index.js extract-audio <rom> [track-or-sfx]` (`npm run extract-audio`) собирает
  `extracted/<game>/sounds/sound_bank.json` (единый `SoundBank`: патчи FM/PSG/DAC, PCM-сэмплы,
  музыка и SFX с нотами в секундах) и рендерит WAV в `extracted/<game>/sounds/rendered/*.wav`.
- Экспорт `remake <game>` копирует `sound_bank.json` в `assets/sounds/`, заполняет
  `audio.soundBank`, `audio.sfx[]` и `audio.patches[]`; сцена выбирает музыку через `scene.music`
  (id песни SoundBank). MIDI-треки остаются в `audio.tracks[]`.
- Рантайм (`packages/runtime/src/remake/audio-runtime.ts`): `AudioEngine` управляет музыкой (цикл с возвратом в
  loop-регион `loopStartSeconds`/`loopEndSeconds` песни, смена/пауза), SFX по событиям и громкостью, применяет один
  мягкий лимитер на общем выходе; с 12.6 рендер идёт через `HleZ80SoundDriver` (`core/sound-driver-hle.ts`) и
  `GenesisAudioHardware` (`core/genesis-audio-hardware.ts`, YM2612 + SN76489 + DAC), а не через упрощённый
  `SongSynthesizer` (остался для Node-WAV `extract-audio`/тестов). `attachBrowserAudioOutput` подключает движок к
  WebAudio (`AudioWorkletNode` с fallback на AudioBuffer, `resume()` по первому жесту).
  `packages/runtime/src/core/audio-synth.ts` — общий детерминированный синтезатор для Node-WAV (44100 Гц) и
  браузера: FM-алгоритмы 0..7 (alg 6 исправлен), feedback, DT/MUL, TL 0.75 дБ/ед., огибающие в
  дБ-домене (D1R=0/D2R=0 удерживают, D1L до −93 дБ, release не обрезается через 0.35 с), KS,
  LFO enable/rate, AMS/FMS, стерео-биты `panFms`, PSG tone/noise с 4-битным аттенюатором
  (2 дБ/шаг), 15-битным LFSR и pitch-последовательностями `psgInstruments`, DAC-сэмплы с
  `rate`/`loop`. В `main.ts` музыка сцены запускается автоматически, SFX — клавишами `1..N`,
  пауза — `P`.
- С этапа 16.4 звук ремейка собирается из `sound-map` по конфигу `remake.audio`
  (треки/SFX, `scenes[].music`, `audio.cues`, звуковые `bindings`); generic-адаптер
  отдаёт музыку всех фаз потока экранов и SFX-события из `cues`, а Studio правит
  привязки слоем `bindings` — см. `knowledge/remake-audio.md`, `knowledge/bindings.md`.
- Ограничения: синтезатор — компактная детерминированная модель, а не побитовая эмуляция
  YM2612/Z80: таблица EG-скоростей/LFO/PSG-огибающие аппроксимированы, special mode канала 3/6
  и SSG-EG не моделируются (патчи помечаются warning в SoundBank), точная калибровка против
  эталонного рендера не гарантируется.

## Игровой слой и вертикальный срез (Этап 7.6)

- **`packages/runtime/src/remake/game-runtime.ts`** (браузерно-безопасно, без Node/DOM):
  - `GameRuntime(definition)` — детерминированный конечный автомат фаз:
    `boot → title → menu → level ⇄ pause → victory/gameOver → рестарт/возврат`.
    Ввод — битовая маска `INPUT_*`, «нажатие» определяется по фронту (бит появился
    относительно предыдущего `step`), поэтому удержание кнопки не повторяет переход.
    `boot()`/`step()` из `boot` запускают музыку title; `A`/`Start` в title открывает меню,
    в меню начинает миссию, `Start` в уровне ставит паузу, `B` из паузы/результата возвращает
    на заглавный экран, `A`/`Start` в `victory`/`gameOver` перезапускает миссию.
  - `GameSliceDefinition` — контракт адаптера: `game`, `title`, `viewport`, id сцен
    (`titleSceneId`/`menuSceneId`/`backgroundSceneId`/`levelSceneId`), опциональный
    `LevelAsset`, `entities` (фракция/спрайт/анимация/статы/скорость/размеры/attackRange),
    `playerType`, `initialEntities`, `initialVariables`, `rules`
    (`victory`: `defeatEnemies`/`collectAll`/`reachGoal`/`surviveMs`; `defeat`:
    `playerDead`/`timeout`; `missionMs`, `goal`, `enemyChase`), `audio` (id музыки/SFX) и
    `labels`.
  - Сущности: игрок движется по 8 направлениям с нормализацией диагонали, враги преследуют
    и/или стреляют при `attackRange` + `projectileSpeed`/`damage`, контактный урон
    `contactDamage` с кулдауном; игрок стреляет при удержании `A`, если заданы
    `damage`/`projectileSpeed`/`fireCooldownMs`/`attackRange`. Снаряды имеют TTL, радиус,
    урон, сталкиваются с твёрдыми тайлами уровня (`isSolidLevelPixel`) и сущностями
    противоположной фракции; нейтральные `collectible` подбираются касанием.
  - Коллизии/камера: при наличии `level.collision` движение идёт через `moveLevelRect`
    (шаг ≤1px, раздельные оси), затем clamp к границам арены; камера центрируется на игроке
    и ограничивается `arena - viewport`, в fallback-арене (viewport) остаётся `(0,0)`.
  - События шага (`GameEvent`): `music`/`sfx` (id), `phase`, `victory`, `defeat`
    (`reason`), `shot`, `entityDefeated`; `hud()` отдаёт строки/подсказку для фазы;
    `snapshot()` — сериализуемое состояние для регрессий/реплеев.
  - `runGameReplay(runtime, script, { stepSeconds?, stopOnTerminal? })`,
    `replayInputAt(script, step)`, `replayLength(script)` — детерминированные скриптованные
    прогоны (фиксированные отрезки `{ frames, input }`), основа для 7.7 и `?demo=1`.
- **Игровая модель (17.1):** `packages/contracts/src/game-model.ts` задаёт общий
  контракт `game-model` v1 (карта/сетка, юниты/здания, ресурсы/экономика, цели,
  победа/поражение, спавн/волны, кооперация сцен) и детерминированную оценку
  условий/исхода миссии; `RemakePack.gameModel` указывает JSON-ассет
  (`assets/game-model/game_model.json`, `asset kind: "game-model"`). `main.ts` грузит
  модель и передаёт в `createGameSlice`; generic-адаптер при наличии модели строит
  сущности/размещения/переменные/сцены/правила из выбранной миссии, иначе работает
  по `gameplay.json`. Подробности — [game-model.md](game-model.md).
- **Кампания на открытой логике (18.1):** при наличии `pack.gameModel` браузерный
  `main.ts` вместо generic `GameRuntime` создаёт `OpenLogicCampaign`
  (`packages/runtime/src/remake/campaign.ts`) поверх `OpenLogicSession`: все миссии
  модели по домам с прогрессом/блокировкой закрытых, победа → следующая миссия/финал
  дома, поражение → повтор/меню, save/load через `remake-save-state` (`engine:
  "open-logic"`). Рендер: сцены фаз из `game-model.scenes` (фолбэк `screenFlow`),
  `level/pause` — тайловый уровень + сущности модели, музыка фаз и SFX пака по
  абстрактным cue; `?demo=1` подтверждает экраны до финала. `__remakeDebug` отдаёт
  `getCampaignState/getCampaignProgress/getCampaignMissions/getOpenLogicState`,
  `saveState/loadState` работают с кампанией, а `getSnapshot/getPhase/getLogicState`
  совместимы с `GameRuntime`-снимком (`defeat` → `gameOver`, `finale` → `victory`).
  Без `gameModel` поведение прежнее. Подробности — [open-logic.md](open-logic.md),
  [input-regions-saves.md](input-regions-saves.md).
- **Адаптер `services/studio/src/games/` (с 14.3 без адаптеров под игру)**:
  - `generic.ts` — `createGenericSlice`: строит срез из `gameplay.entities`/`initialState`,
    выводит `rules` из строк `gameplay.rules` (`victoryCondition`/`defeatCondition`) и
    констант/переменных (`goalX/Y/Width/Height`, `missionMs`), выбирает level-сцену/ассет
    (или фон title-сцены), музыку сцен.
  - `index.ts` — единый реестр: `createGameSlice(context)` всегда вызывает
    `createGenericSlice(context)`, `createGameDemoScript(game)` возвращает один и тот же
    детерминированный demo-скрипт для любой игры (`?demo=1`: title → menu → mission → победа,
    после терминальной фазы ввод обнуляется). Ветвлений по id игры нет.
  - Исторический Dune-адаптер (`games/dune/index.ts` с `createDuneSlice`, fallback-сущностями
    `missile`/`raider`, аудио id `missionSelect`/`titleCue` и подписями; `games/dune/demo.ts`)
    удалён на этапе 14.3 вместе с `DUNE_DEMO_SCRIPT`: данные игры и правила теперь приходят
    из автогенерации `generated-rules`/`gameplay.json` (`generate-rules`, `extract-all`),
    см. [generated-rules.md](generated-rules.md).
- **Рантайм/браузер**: `entity-renderer.ts` рисует сущности из атласов (`drawAtlasFrame`,
  анимация по `animationMs`, камера, origin, hflip) и снаряды; `overlay.ts` — HUD-панель
  с полупрозрачным фоном и подсказками; текст рисуется встроенным пиксельным шрифтом 5x7
  (`packages/runtime/src/remake/pixel-font.ts`, `fillRect`-пиксели, ASCII + кириллица, перенос по словам),
  а не `fillText`, поэтому строки HUD остаются чёткими при целочисленном масштабировании
  канваса и не зависят от системных шрифтов. С этапа 8.4 Runtime не исполняет M68k-логику:
  `GameLogicBridge`/`RemakeLogicRuntime` живут в Extractor (`core/logic-bridge.ts`,
  `core/remake-logic.ts`), а `main.ts` получает игровой адаптер на сборке через
  `virtual:remake-game` (реализация — `services/studio/src/games/`), создаёт
  `GameRuntime(createGameSlice(...))`, применяет события к `AudioEngine`
  (музыка/пауза/SFX), рендерит фазу/уровень/сущности/HUD и обновляет статус;
  `getLogicState()` возвращает `null`.
  В `index.html` для канваса оставлен `image-rendering: pixelated` (без `crisp-edges`).
- **Тесты**: `tests/game-slice.test.ts`; ограничения — физика/правила являются
  детерминированной моделью рантайма, а не побитовой эмуляцией 68k; мост логики (Extractor)
  исполняет `input`, но не изменяет физику и не подключён к браузерному Runtime; точные
  тайминги/прерывания VDP не моделируются.

## Дифференциальная валидация и регрессии (Этап 7.7)

- **`services/studio/src/validation.ts`** (браузерно-безопасно, без Node-зависимостей):
  - `recordGameReplay(runtime, script, { stepSeconds?, stopOnTerminal? })` — покадровая
    трасса `GameReplayTrace` (`schemaVersion: 1`, `frames[{ step, events, snapshot }]`,
    агрегированные `events`, `eventSummary`, `finalSnapshot`, 64-битный FNV-1a `hash`);
    `computeReplayTraceHash`, `compareReplayTraces(expected, actual, { maxDifferences? })`
    (рекурсивный diff путей с лимитом, `hashEqual`), `formatGameEvent`/`summarizeGameEvents`.
  - `findExternalUrlReferences(text)` — поиск `http(s)://`/`ws(s)://`/`ftp://`.
  - `auditRemakePack(pack, assets, { budgets? })` — аудит Remake Pack и ассетов:
    отсутствующие/лишние ассеты (`warnings`), ROM-сигнатуры (`SEGA GENESIS`,
    `SEGA MEGA DRIVE`, `SEGA 32X/PICO/CD`), ROM-расширения (`.gen/.smd/.md/.32x/.bin`) и
    поля `romPath`/`romFile` в JSON, внешние URL в `pack.json`/текстовых ассетах,
    бюджеты размеров (`DEFAULT_REMAKE_SIZE_BUDGETS`: `pack.json` 1 МБ, суммарно 8 МБ,
    один ассет 4 МБ) и статистика `bytes` по каждому ассету.
- **Отладочный мост `window.__remakeDebug`** (только чтение) в `packages/runtime/src/remake/main.ts`:
  `getSnapshot`, `getPhase`, `getEvents`, `getStatus`, `getError`, `getFixedSteps`,
  `getLogicState`, `getAudioState` — используется headless-валидацией; события,
  применённые к аудио/игре, дополнительно копятся в `recordedEvents`.
- **Headless-рантайм (`tests/helpers/headless-remake.ts`)** — аналог Playwright без
  браузера: Vite собирает реальный IIFE-бандл `packages/runtime/src/remake/main.ts` в память с виртуальным
  паком (`virtual:remake-bundle`), код исполняется в `node:vm` с детерминированными
  DOM/Canvas2D/Image/RAF/fetch-моками. Canvas-мок программно растеризует `fillRect`,
  `drawImage` (source/dest rect, translate/scale, flips, alpha-blend), `putImageData`,
  PNG декодируется через `pngjs`; `screenshotHash()`/`screenshotPng()` дают эталон
  кадра. `startHeadlessRemake({ bundle, search: "?demo=1" })` возвращает запросы
  (`requests.images`/`requests.fetches`), `warnings`, `tick`, `runUntilTerminal` (снимки
  по шагам, события, скриншоты на сменах фаз).
- **Синтетическая фикстура (`tests/helpers/remake-fixture.ts`)**: генерируемый Dune-пак
  без реальных ROM/ассетов — заглавный PNG, два спрайт-атласа, тайловый уровень 40×28 с
  коллизиями, `gameplay.json` (`missile`/`raider`), программа `readInput`, SoundBank и
  MIDI-заглушка; `tests/helpers/remake-golden.ts` хранит только golden-метаданные
  (`traceHash`, длины, сводку событий, хэши скриншотов фаз) — без байтов ассетов.
- **Регрессионные тесты (`tests/remake-validation.test.ts`)**: синтетический срез в CI
  проходит `?demo=1` до победы (58 fixed-шагов), совпадает с записанной трассой
  `GameRuntime` по шагам/событиям/снимкам, golden-скриншотам `title→menu→level→victory`
  и аудио-событиям; проверяются отсутствие `fetch`/внешних URL в бандле, data-URL
  картинок, бюджеты размера/времени, мост `readInput`, детерминизм повторного прогона,
  режим без демо (остаётся `title`), аудит пака (ROM/URL/бюджеты), сверка
  `GameLogicBridge` с `runM68kEmulator` по маскам ввода; реальный Dune-пак
  (`workspace/extracted/dune/remake/pack.json`) проверяется опционально (`skipIf`).
- **Ограничения**: headless-мок не заменяет настоящий браузер (WebAudio/AudioWorklet,
  GPU/Canvas-блике, системные шрифты не проверяются; звук проверяется по событиям
  `GameEvent` и состоянию `AudioEngine`); WebAudio в headless намеренно недоступен,
  поэтому ожидаемы предупреждения `WebAudio недоступен`/`Аудио недоступно`.

## Экспорт, упаковка и публикация (Этап 7.8)

- **`services/builder/src/remake-build.ts`** (Node-only) — публикационная сборка:
  - `buildRemakeWeb({ game?, workspaceRoot?, project?, projectPath?, warnings? })` экспортирует
    «Base + Project» → Remake Pack (`exportRemakePack`) и собирает всё в `workspace/extracted/<game>/remake/web/`:
    `runtime.js` (IIFE-бандл `packages/runtime/src/remake/main.ts` через Vite, с встроенным паком и
    ассетами как data URL), `index.html` (шаблон `packages/runtime/src/remake/index.html` с
    `<script src="./runtime.js"></script>`) и `build.json`.
  - `build.json` (`schemaVersion: 1`, `game`, `title?`, `pack: "pack.json"`,
    `packSha256`, `base { file, contentHash, sha256 }`,
    `project { contentHash, sha256?, source?, layers, appliedChanges, skippedChanges }`,
    `embedded { assets, assetBytes, dataUrlBytes }`,
    `index`/`runtime { file, bytes, sha256 }`, `warnings`). Сборка детерминирована
    (одинаковый пак → те же SHA-256) и не содержит ROM/внешних URL; готовый каталог
    `web/` самодостаточен — открывается по `file://` или раздаётся любым статическим
    сервером без Node, сервера и сети.
  - Экспортные хелперы: `collectRemakeBundleAssets` (data URL ассетов пака с проверкой
    путей), `bundleRemakeRuntime` (in-memory Vite-сборка IIFE), `buildRemakeIndexHtml`,
    `resolveRemakeAppRoot`.
- **CLI / npm** (синтаксис `build-remake` и опции — в `docs/cli.md`):
  - `build-remake` (`npm run build-remake`) — печатает `Remake pack:`, `Base pack:`, `Remake web build:`,
    `Remake runtime: ... (N bytes, M embedded asset(s))`, `Remake build manifest:`,
    `Remake web build completed`. `--serve` после сборки поднимает локальный
    `startWebServer` (`--port` 1..65535, по умолчанию 3000; `--host` по умолчанию
    `127.0.0.1`) и печатает `Remake preview: <url>/remake/<game>/` и `Web viewer: <url>`
    (Ctrl+C — остановить). Валидация опций: неизвестный флаг/лишний аргумент/порт —
    ошибка с кодом 1.
  - `node dist/index.js export-remake-pack [game] [--project <path>]` (`npm run export-remake-pack`) —
    алиас `remake`: только экспорт `extracted/<game>/remake/pack.json` + `assets/...`
    (через сборку Base Pack + Project, см. раздел 8.5), без сборки рантайма.
    `npm run build:web`/`play` по-прежнему собирают `dist/web`
    (`scripts/build-web.mjs`) для быстрого запуска на хосте.
- **Предпросмотр и связка с `web`-просмотрщиком** (`services/studio/src/server.ts`/`pages.ts`):
  - Маршрут `/remake/<game>/` раздаёт `extracted/<game>/remake/web/index.html`, а
    `/remake/<game>/<file>` — только файлы из `remake/web/` с белым списком расширений
    (`.html`, `.js`, `.json`, `.css`, `.png`, `.wasm`) через общий `resolveSafe`
    (traversal/symlink-escape заблокированы). Для HTML действует отдельная CSP:
    `default-src 'none'; script-src 'self' 'wasm-unsafe-eval' blob:; style-src 'unsafe-inline'; img-src data:;
    media-src data: blob:; connect-src data:; base-uri 'none'; form-action 'none'` —
    `'wasm-unsafe-eval'` нужен WASM точной копии, `blob:` — AudioWorklet-модулю (Blob URL
    создаёт сам runtime);
    статический просмотрщик и рантайм не смешиваются (у просмотрщика по-прежнему
    `script-src 'none'`).
  - `/game/<game>/` показывает карточку «Ремейк»: при наличии web-сборки — кнопку
    `▶ Открыть ремейк` (`/remake/<game>/`), при наличии только `remake/pack.json` —
    подсказку выполнить `build-remake <game>`; главная показывает бейджи
    `remake web`/`remake pack`. Если сборки нет, `/remake/<game>/` возвращает 404 с
    подсказкой `build-remake`.
- **Публикация**: `workspace/extracted/` в `.gitignore` — в репозиторий не коммитятся ни
  ROM, ни извлечённые ассеты, ни `remake/web/`. Для публикации копируется весь каталог
  `extracted/<game>/remake/web/` (index.html + runtime.js + build.json; ассеты уже
  встроены) на любой статический хостинг или в дистрибутив. Пакет `remake/pack.json` +
  `assets/` переносим отдельно; ROM в артефактах отсутствует.

## Сборка «Base + Project» и SDK v0

Устройство Base Pack/Project, порядок слоёв, сборка и SDK/хуки — канон в [../docs/architecture.md](../docs/architecture.md) (разделы «Base Pack v2», «Project», «Сборка «Base + Project»», «SDK v0 и хуки»).

## Поток экранов (Этап 16.1)

- **Контракт:** `packages/contracts/src/screen-flow.ts` (`screen-flow` v1) — конфиг захвата
  (`frames` 1..60 000, `region`, `events[{frame, buttons[]}]`, `captures[{id, kind, frame,
  title?, options?, reference?}]`) и манифест `extracted/<game>/graphics/screens/screens.json`
  (`captures[].asset = graphics/screens/<id>.png`, `sha256` RGBA-кадра, `width/height`,
  `reference { frame, minMatchRatio }` для dev-сверки с оракулом). Фазы сцен:
  `title`, `menu`, `select`, `briefing`, `hud`, `victory`, `defeat`.
- **Extractor:** `services/extractor/src/core/screen-flow.ts` (`extractScreenFlow`) прогоняет
  ROM встроенным `runM68kEmulator` с `inputFrames` (`InputState`-маска кнопок, NTSC 128006/PAL
  152923 тактов/кадр, `exceptionMode: "vector"`) до `frames`, снимает `captureVdpFrames` и
  пишет PNG + манифест детерминированно (устаревшие PNG в каталоге не удаляются; Builder читает только манифест). `extract-all` вызывает захват при наличии
  `remake.screens` в конфиге игры.
- **Builder:** `exportRemakePack` читает `screens.json`, копирует PNG в `assets/graphics/<id>.png`
  (`kind: "screen"`), создаёт/обновляет сцены с `capture` (кадр, sha256, `reference`) и
  `options`, строит `pack.screenFlow` (`start` + шаги `title → menu → select → briefing → hud`,
  финалы `victory/defeat` ведут `accept → hud`, `back → title`). Валидация пака проверяет
  уникальность шагов/фаз, совпадение `scene.kind` с фазой, существование `accept/back`-целей.
- **Runtime:** `GameRuntime` получил фазы `select`/`briefing`; `GameSliceDefinition` —
  поля `selectSceneId`/`briefingSceneId`/`hudSceneId`/`victorySceneId`/`defeatSceneId`,
  `screenFlow` и `screenOptions`. Переходы идут по `screenFlow` (`accept`/`back`), выбор
  опций — `left/up` и `right/down` (сброс в 0 при входе в `select`, `selectedOptionIndex`
  сохраняется в `remake-save-state`). `main.ts` рисует фазу соответствующей сценой пака
  (HUD-фон используется как fallback, если нет `level`-ассета; финалы — сцены `victory`/`defeat`).
  Generic-адаптер выводит id сцен/flow/options из пака, demo-скрипт добавляет `Start` для
  дополнительных экранов.
- **Dune и сверка:** `workspace/games-configs/dune.json` → `remake.screens`: 6 сцен
  (`menu` кадр 2000, `select` 2400, `briefing` 3000, `hud` 5900, `victory` 5300, `defeat` 400;
  существующий `title` — `title_screen.png`). Локальная dev-сверка `tests/screen-flow.test.ts`
  сравнивает PNG с кадрами оракула (`compareVdpFrames`, 3-битные RGB/alpha, порог 0.99):
  Dune — `select/briefing/victory` 1.0, `menu` 0.9998, `hud` 0.9982, `defeat` 0.993 (различия —
  курсор/счётчик spice/звёзды из-за сдвига тайминга загрузки; без байтов ROM/кадров в git).
- **Бюджеты web-сборки (16.1):** дефолты `DEFAULT_REMAKE_WEB_BUDGETS` подняты под local-build
  с native-ядром и экранами Dune (значения и обоснование — канон в
  `knowledge/runtime-performance.md`); публикуемая `remake-project`-сборка остаётся ~1–2 МБ.

## Графика и уровни (Этап 16.3)

Канон — [remake-graphics.md](remake-graphics.md).

### Итог: формат Remake Pack и архитектура рантайма

- **Remake Pack** (`packages/contracts/src/remake-pack.ts`, `schemaVersion: 1`, zod-валидация):
  `game`, `title?`, `viewport`, `palettes[]`, `tilesets[]`, `sprites[]` (PNG+JSON
  атласа), `scenes[]` (title/menu/level, фон/музыка/спрайты/`levelId`), `levels[]`
  (JSON тайлового уровня), `audio { tracks[], sfx[], patches[], soundBank? }`,
  `logic { functions[], callGraph?, program?, gameplay? }`, `assets[]` (path/kind/
  mediaType/bytes/sha256), `warnings[]`. Все ссылки — на безопасные относительные пути
  внутри пака; ROM/`romPath` отсутствуют.
- **Рантайм** (`packages/runtime/src/remake/`, без Node/LLM/сети): Canvas 2D 320×224 с целочисленным
  масштабированием и фиксированным шагом 1/60 с; загрузка пака/ассетов из встроенного
  бандла; сцены/спрайты/уровни (`sprite-runtime.ts`, `level-renderer.ts`,
  `level-runtime.ts`); `GameRuntime` (фазы boot→title→menu→level⇄pause→victory/
  gameOver, сущности/физика/камера/правила/HUD/события) + адаптеры `services/studio/src/games/`
  (Dune + generic), внедряемые на Vite-сборке через `virtual:remake-game`; M68k-эмулятор,
  `RemakeLogicRuntime`/`GameLogicBridge` принадлежат Extractor и в браузерном Runtime не
  исполняются; звук — `AudioEngine` на HLE-тракте `HleZ80SoundDriver` + `GenesisAudioHardware`
  (YM2612 + SN76489 + DAC; WebAudio AudioWorklet/fallback); `SongSynthesizer` остаётся для Node-WAV; `?demo=1` — детерминированный скриптованный реплей.
- **Ограничения (итог)**: это не эмулятор ROM и не побитовая эмуляция железа —
  физика/правила/синтез являются детерминированными моделями; VDP-растры/HInt,
  окно, точные тайминги 68k/Z80 и YM2612 (SSG-EG/special mode) не моделируются;
  логика исполняется окнами инструкций из плана (`program.json`) только в инструментах Extractor
  (сверка/отладка); браузерный Runtime с этапа 8.4 её не исполняет; новые игры требуют описания секций
  конфига (и при необходимости адаптера в `services/studio/src/games/`, подключаемого на сборке).
- **Как добавить игру**: (1) описать адреса/форматы в
  `workspace/games-configs/<game>.json` (минимум `graphics.titleScreen`; далее
  `graphics.sprites`, `levels`, `sounds.music/sfx/patches`, `logic.functions/data`,
  `gameplay`, `remake`); (2) выполнить `inspect`/`full-reverse`/`extract-all`, при
  необходимости `extract-audio`, `analyze-gameplay`; (3) `build-remake <game>`
  (или `build-remake <game> --serve` для предпросмотра); (4) для нестандартной игры —
  зарегистрировать адаптер в `services/studio/src/games/index.ts` (generic-адаптер покрывает игры с
  `gameplay.json` и level-сценой); (5) для реального ROM опционально прогнать
  `tests/remake-validation.test.ts` (skipIf-тест) и аудит пака.
- **Тесты 7.8**: `tests/remake-build.test.ts` (сборка/`build.json`/детерминизм,
  отсутствие внешних URL, headless-запуск собранного `runtime.js`, раздача
  `/remake/<game>/` с CSP и ссылками, 404/traversal, CLI smoke `build-remake`/
  `export-remake-pack` и валидация опций).
