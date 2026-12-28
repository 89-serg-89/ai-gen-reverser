# Архитектура

Документ описывает устройство монорепозитория, контракты Base Pack / Project и границы сервисов. Технические форматы и ограничения подсистем — в [knowledge/README.md](../knowledge/README.md), команды — в [cli.md](cli.md), план развития — в [ROADMAP.md](../ROADMAP.md), история выполненных этапов — в [history.md](history.md).

## Поток данных

```text
ROM (.gen) ──► Extractor ──► Base Pack (неизменяемая база) ──► Studio/Project (слои правок) ──► Builder (Base + Project) ──► Remake Pack + статический рантайм
                (только здесь     remake/base/base.json +             remake/project.json              remake/pack.json +            extracted/<game>/remake/web/
                 есть ROM)        remake/base/assets/...             + remake/assets/...               remake/assets/...            (index.html, runtime.js, build.json)
```

- **Extractor** (`services/extractor`) — единственный сервис, знающий про ROM, radare2, LLM и встроенный эмулятор: инструменты извлечения, агенты, оракул и трассы, авторазбор без конфига (`code-map`, `data-map`, `extract-vdp-assets`).
- **Studio** (`services/studio`) — просмотрщик ассетов, Studio UI (`/studio/<game>/`: редакторы палитр/спрайтов/уровней/звука, инспектор сущностей, timeline, diff кадров, hot reload, конфликты/регрессии), игровые адаптеры (`games/`), `StudioProjectSession` (слои Project поверх неизменяемой Base Pack), регрессии/аудит (`validation.ts`). Не импортирует Builder/Extractor и не содержит ROM-полей.
- **Builder** (`services/builder`) — экспорт Remake Pack, сборка «Base + Project» (`assembleRemakePack`), статическая Vite-сборка браузерного рантайма.
- **Runtime** (`packages/runtime`) — общий браузерный движок без Node-зависимостей: рендер Canvas 2D, звук (детерминированный синтезатор `audio-synth` + `AudioEngine`), ввод, `GameRuntime`, хуки; с этапа 12.1 — VDP-железо/рендерер (`core/vdp.ts`: VRAM/CRAM/регистры, DMA, H/V-счётчики, снимки `vdp-state`, Canvas backend); с этапа 12.2 — звуковое железо (`core/genesis-audio-core.ts`/`genesis-audio-hardware.ts`: YM2612 + SN76489 + DAC, покадровый аккумулятор и захват PCM, команды по сэмплам), AudioWorklet-процессор/клиент (`core/audio-worklet.ts`) и HLE Z80-драйвер (`core/sound-driver-hle.ts`); с этапа 12.3 — регионы/контроллер/SRAM; с этапа 12.4 — HLE-система Genesis, Z80-интерпретатор и звуковая подсистема (`core/{hle-genesis,genesis-sound,z80}.ts`), загрузчик скомпилированного WASM-ядра (`core/native-core-wasm.ts`) и браузерная сессия точной копии (`core/native-core-session.ts`), сцены `native`/переключатель `fidelity`/`remake` в `remake/main.ts`; с этапа 12.5 — батч-исполнение WASM-ядра с ленивой синхронизацией HLE, headless-драйвер (`remake/native-headless.ts`) и `?headless=1` в `main.ts`. M68k-эмулятор/декодер в Runtime отсутствует (`getLogicState()` → `null`); точная копия исполняет только готовый артефакт exact-core.
- **SDK** (`packages/sdk`) — `createModHost`: чтение сущностей/событий/ассетов, безопасная регистрация хуков.

## Монорепозиторий и границы

npm workspaces (`packages/*`, `services/*`). Направленный граф импортов:

```text
contracts ← runtime ← sdk
extractor → { contracts, runtime }
studio    → { contracts, runtime, sdk }
builder   → { contracts, runtime, sdk, studio }
```

| Пакет / сервис | Назначение | Ключевые модули |
| --- | --- | --- |
| `packages/contracts` (`@ai-gen-reverser/contracts`) | браузерно-безопасные zod-схемы и типы; единственный Node-хелпер — `node/path-guard.ts` (подпуть `@ai-gen-reverser/contracts/node/path-guard.js`) | `types`, `remake-pack`, `sound-bank`, `gameplay`, `call-graph`, `full-report`, `base-pack`, `exact-core`, `project`, `mods`, `content-hash`, `vdp-state` |
| `packages/runtime` (`@ai-gen-reverser/runtime`) | браузерный движок (без Node-builtins): Canvas 2D-рендер, уровень/спрайты, `GameRuntime`, звук, ввод, `FixedStepLoop`, VDP- и звуковое железо/рендерер/AudioWorklet | `core/{audio-synth,vdp,genesis-audio-core,genesis-audio-hardware,audio-worklet,sound-driver-hle}`, `remake/{pack-loader,renderer,level-renderer,level-runtime,sprite-runtime,game-runtime,entity-renderer,overlay,audio-runtime,game-hooks,game-adapter,input,game-loop,main}` |
| `packages/sdk` (`@ai-gen-reverser/sdk`) | SDK модификаций v0 | `mod-host` |
| `services/extractor` (`@ai-gen-reverser/extractor`) | ROM/r2/LLM/эмулятор (CPU/HLE/звук): агенты, инструменты, декодеры, VDP реэкспорт, оракул | `agents/*`, `tools/*`, `core/*`, `oracle/*` (`vdp-golden`) |
| `services/studio` (`@ai-gen-reverser/studio`) | игры, проекты, просмотрщик, Studio UI, регрессии | `games/*`, `project-session`, `validation`, `server`, `pages`, `types`, `studio-*`, `png`, `http` |
| `services/builder` (`@ai-gen-reverser/builder`) | экспорт и сборка | `remake-export`, `remake-assemble`, `remake-build`, `remake-mods-bundle` |

Корневой `src/index.ts` — CLI-композиция (может импортировать всё). Сборка — `tsc -b tsconfig.json` (project references), импорты между пакетами только через `@ai-gen-reverser/<pkg>/<file>.js`, внутри пакета — относительные с `.js`. Жёсткие границы (граф импортов, отсутствие Node-builtins в браузерных пакетах, владение файлами) проверяет `tests/boundaries.test.ts` (`npm run check:boundaries`); сценарии Studio — `tests/separation.test.ts`.

## Base Pack v2

`packages/contracts/src/base-pack.ts`, `content-hash.ts`; тесты — `tests/base-pack.test.ts`.

- `BasePack` (`schemaVersion: 2`): `game`, `title?`, `contentHash`, вложенный `remake` (текущий Remake Pack), `assets[]` со стабильными ID, `core` (точное ядро: режим/артефакт/функции/память), `openLogic` (переписанная читаемая логика), `markup` (`entities/functions/bindings/hooks`), `traces[]` (эталонные трассы/отпечатки), `quality` (паспорт качества A/B/C/D: метрики, возможности, проверки, пробелы) и `warnings`.
- Стабильные ID (`<kind>:<value>`, например `rom:0x000EC0`, `scene:title`, `asset:level:...`) и `contentHash` (канонический JSON + SHA-256) обязательны для элементов и верхнего уровня. `sealBasePack` пересчитывает хеши, `validateBasePack`/`parseBasePack` проверяют схему, ссылки, уникальность ID и целостность хешей.
- `buildBasePackFromRemakePack(remake, options?)` строит Base Pack из текущего Remake Pack: ID/хеши ассетов, разметка и открытая логика из `logic.functions`, базовая оценка паспорта качества. ROM-пути (`romPath`/`romFile`) в Base Pack не попадают (локальный производный образ ROM `program.linked.rom` для точной копии — base-only ассет `kind: "core"`, этап 12.4).
- Этап 11.5: точное ядро — артефакт `exact-core` v1 (`packages/contracts/src/exact-core.ts`, генерация `services/extractor/src/core/exact-core.ts`) переносится `exportRemakePack` из `extracted/<game>/core/` в `remake/base/assets/core/` как base-only ассеты (`kind: "core"`, без `remake.assets` и итогового `RemakePack`; локально, не в git). `core` получает `mode: "recompiled"`, `artifact`, `functions[]`; `markup.functions` — карта реализаций (`native`/`open`/`override`) для диспетчера (`resolveBasePackFunctionMap`): функции ядра, совпавшие по адресу с открытой логикой, сохраняют `open`, остальные — `native`. `assembleRemakePack` проверяет base-only файлы, но не переносит их в пак. Подробности — `knowledge/exact-core-base-pack.md`. С 12.4 `exact-core` может нести `files.romImage` (`program.linked.rom`, образ ROM для браузерной HLE-памяти); при его наличии `exportRemakePack` добавляет сцену `kind: "native"` в `scenes[]`, а `buildRemakeWeb` встраивает base-only core-ассеты в `runtime.js` (`embedded.baseCore`) — `knowledge/native-scenes.md`.

## Project: слои правок поверх Base

`packages/contracts/src/project.ts`; тесты — `tests/project.test.ts`.

- `Project` (`schemaVersion: 1`): `id`, `name`, `game`, `version` (semver), `base` (привязка к `contentHash`/`game` Base Pack), `provenance` (`source: manual|extractor|llm|import|template|sdk`), `layers[]`, `conflictPolicy` (`onConflict: error|first-wins|last-wins` + явные `resolutions`) и `contentHash`. ROM-полей нет.
- Слои: `assets`, `data`, `bindings`, `hooks`, `overrides`, `patches`, `new`. У каждого `id`, `kind`, `name`, `version`, `enabled`, `order`, `provenance`, `contentHash` и типизированные `changes[]` с `targetId` — стабильным ID базы, а не позицией в массиве. `assets` — `replace/remove`; `data` — `set/patch/delete`; `bindings` — `set/remove`; `hooks` — `set/remove`; `overrides` — `replace` (код/ассет + контракт `inputs`/`outputs`/`preservesMemory`); `patches` — TS/diff/text-патч открытой логики (`function`/`open`/`asset`-цели, подсказки `name`/`address`); `new` — создание новых элементов.
- `sortProjectLayers` / `resolveProjectPlan`: порядок `assets → data → bindings → hooks → overrides → patches → new`, внутри вида — `order`, затем `id`; `enabled: false` исключаются. Конфликт — пересечение активных слоёв по `(kind, targetId)` (включая дубли нового ID); разрешается явным `resolutions`, иначе политикой. `error` оставляет конфликт неразрешённым (`ok: false`), `first-wins`/`last-wins` выбирают слой по порядку применения.
- `StudioProjectSession` (`services/studio/src/project-session.ts`): неизменяемая deep-freeze Base Pack + `addLayer`/`updateLayer`/`removeLayer`/`setConflictPolicy`/`plan`/`rebase`, пересчёт `contentHash`; `rebaseProjectToBase`/`rebaseProjectToBaseDetailed` (`services/studio/src/project-rebase.ts`) — перебазирование при изменении базы с переносом целей, повторным применением патчей и отчётом конфликтов (CLI `rebase-project`, `POST /studio/<game>/api/rebase`). Подробности — `knowledge/patches-rebase.md`.

## Сборка «Base + Project»

- `assembleRemakePack({ base, project?, baseDirAbs })` (`services/builder/src/remake-assemble.ts`) проверяет совместимость Project с базой, применяет план слоёв к `base.remake` и байтам базовых ассетов; неразрешённые конфликты, неизвестные цели/ассеты и удаление ссылаемого ассета — ошибка. Возвращает `{ pack, files, plan, report }`.
- `exportRemakePack` (`services/builder/src/remake-export.ts`) пишет неизменяемую базу `remake/base/base.json` + `remake/base/assets/...`, затем применяет Project (явный `--project` или дефолтный `remake/project.json`, создаваемый при первом экспорте и автоматически перебазируемый при изменении базы) и пишет итоговые `remake/pack.json` + `remake/assets/...`. Переизвлечение не уничтожает правки; несовместимый явный проект отклоняется.
- `buildRemakeWeb` (`services/builder/src/remake-build.ts`) собирает самодостаточный `extracted/<game>/remake/web/{index.html,runtime.js,build.json}`: Vite IIFE-бандл со встроенными паком и ассетами (data URL), детерминированный вывод, проверки путей/symlink, без ROM/Node/сети. `build.json` (`schemaVersion: 1`) содержит `packSha256`, `embedded`, `index`/`runtime` и секции `base`/`project`.
- Тесты: `tests/base-project-assembly.test.ts`, `tests/base-project-export.test.ts`, `tests/remake-build.test.ts`.

## SDK v0 и хуки

- `packages/contracts/src/mods.ts` — белый список точек хуков `MOD_HOOK_REGISTRY`/`MOD_HOOK_POINTS`: `input:before`, `frame:before`, `frame:after`, `entity:spawn`, `entity:damage:before/after`, `entity:defeated`, `phase:enter`. Виды `before`/`after`; `replace` зарезервирован и запрещён. Схемы `remakeModHookSchema`/`remakeModsSchema`, секция `RemakePack.mods?: { hooks, warnings }` (уникальные `id`, `asset` в `assets[]`).
- `packages/sdk/src/mod-host.ts` — `createModHost({ pack, assets?, handlers? })` → `RemakeModHost`: `entities.all/get/player/byFaction/count` (замороженные снимки), `events.on(type|"*")` с изоляцией ошибок слушателей, `assets.list/has/info/resolve`, `registerHook`/`validateModHookRegistration` (валидация точки/вида/функции, запрет дублей и регистрации во время dispatch, ошибки обработчика отключают только его, порядок детерминирован), автозагрузка `pack.mods.hooks`.
- Runtime: `packages/runtime/src/remake/game-hooks.ts` — типы снимков/payload'ов и `GameHookDispatcher`; `GameRuntime` принимает `{ hooks }`, вызывает точки в объявленных местах и предоставляет управляемые мутации (`setInputMask`, `updateEntity`, `setEntityStat`, `setVariable`, `setAmount`) без произвольного доступа к внутренностям движка.
- Сборка: `assembleRemakePack` переносит применённые hooks в `pack.mods.hooks`; `createRemakeModsVitePlugin` (`services/builder/src/remake-mods-bundle.ts`) генерирует `virtual:remake-mods` и компилирует каждый `handler`/`asset` в отдельный виртуальный TS-модуль `virtual:remake-hook-<n>` (без `eval`, совместимо с CSP `script-src 'self'`). Плагин подключён в `buildRemakeWeb`, `scripts/build-web.mjs` и `tests/helpers/headless-remake.ts`.
- Код хука — доверенный TS-код проекта, исполняется с правами страницы (песочницы нет); безопасность ограничена белым списком точек, валидацией регистрации/мутаций и изоляцией ошибок. Тесты — `tests/sdk-v0.test.ts`.

## Браузерное железо: VDP (Этап 12.1)

- `packages/runtime/src/core/vdp.ts` — VDP-модель и рендерер из VRAM/CRAM/регистров: плоскости/окно/спрайты/приоритеты/скролл, shadow/highlight, DMA (68k→VDP, fill, copy), H/V-счётчики и прерывания, палитровые циклы (`applyCramPaletteCycles`), Canvas 2D backend (`renderVdpFrameToImageData`/`drawVdp*ToCanvas`), снимки `vdp-state` v1 (`snapshotVdpState`/`createVdpFromSnapshot`/`loadStateSnapshot`). `services/extractor/src/core/vdp.ts` — реэкспорт для эмулятора/HLE/CLI (граница `extractor → runtime`).
- `packages/contracts/src/vdp-state.ts` — браузерно-безопасная zod-схема `vdp-state` v1 (VRAM 64 КБ/CRAM 128 Б/VSRAM 80 Б base64, 24 регистра, H/V/cycles, DMA/флаги/циклы) и валидация связей.
- Палитровый режим: `(reg0 & 0x04) === 0` ограничивает CRAM 1 битом на канал (маска `0x49`), как в оракуле GPGX; с битом — полная 9-битная палитра.
- `services/extractor/src/oracle/vdp-golden.ts` — dev-only golden-сверка отчёта `vdp-golden` v1 с оракулом (`compareVdpFrames` по квантованным 3-битным RGB + непрозрачности, `runVdpGoldenComparison`, CLI `vdp-golden`); оракул остаётся вне продукта и браузерных пакетов.
- Подробности формата/ограничений — `knowledge/vdp-renderer.md`.

## Браузерное звуковое железо (Этап 12.2)

- `packages/runtime/src/core/genesis-audio-core.ts` — самодостаточная фабрика `createGenesisAudioCore()`: `Ym2612` (FM/DAC), `Sn76489` (PSG), `GenesisAudioHardware` (общий тракт YM+PSG+DAC, AC high-pass, рациональный покадровый аккумулятор, захват PCM, очередь команд по абсолютным индексам сэмплов, DAC-поток `dac-sample`/`dac-stop`). Фабрика не импортирует внешние модули, поэтому её исходник через `Function.prototype.toString()` встраивается в AudioWorklet без дублирования моделей.
- `packages/runtime/src/core/genesis-audio-hardware.ts` — обёртка/типы, `frameStartSample`/`samplesForCycles`, `pcmToBase64`/`buildCapturedPcm`. `services/extractor/src/core/{ym2612,sn76489}.ts` — реэкспорты; `core/genesis-sound.ts` делегирует синтез/фильтр/захват `GenesisAudioHardware` (Z80-интерпретатор и handshake остаются в Extractor).
- `packages/runtime/src/core/audio-worklet.ts` — `createGenesisAudioWorkletSource` (модуль processor: `schedule`/`reset`/`set-capture`/`clear-capture`/`capture`/`error`, синтез и запись PCM в ворклете) и `attachGenesisAudioWorklet` (AudioContext + Blob-модуль + `AudioWorkletNode`, `schedule`/`reset`/`setCaptureAudio`/`clearCapture`/`capture()`/`resume`/`close`).
- `packages/runtime/src/core/sound-driver-hle.ts` — `HleZ80SoundDriver`: HLE-вариант Z80 (рекомпиляция Z80 не делается): проигрывает `SoundBank` музыки/SFX и планирует регистровые команды YM2612/PSG/DAC по кадрам (`scheduleFrame`/`scheduleFrames`); FM 5 голосов (канал 6 — DAC), PSG 3 тона + шум с покадровой огибающей, loop-регионы, key-off/остановка в начале следующего кадра.
- Подробности API, команд, протокола сообщений и ограничений — `knowledge/audio-hardware.md`.

## Ввод, регионы, SRAM, save states, reset (Этап 12.3)

- `packages/runtime/src/core/genesis-controller.ts` — модель геймпада Genesis 3/6 кнопок (раскладка бит как в GPGX, TH-протокол, счётчик фаз/таймаут, сериализация состояния) и перевод маски `InputState` ↔ раскладка геймпада; `packages/runtime/src/remake/input.ts` расширен до 12-битной маски (`x/y/z/mode`, клавиши `KeyV/B/N/M`, gamepad 4..7) без изменения младших 8 бит для `GameRuntime`.
- `packages/runtime/src/core/genesis-region.ts` — NTSC/PAL тайминг по сетке GPGX (3420 MCLK/строка, 68k=MCLK/7; `128006`/`152923` тактов/кадр, `lineBoundaryCycles`, reset/bus-refresh константы), `cyclesPerFrameForRegion`; используется VDP/HLE/эмулятором по умолчанию.
- `packages/runtime/src/core/genesis-sram.ts` — разбор заголовка `"RA"`/диапазона SRAM, 64 КБ память (`address & 0xffff`), снимки base64+SHA-256; в HLE и `GenesisMemory` SRAM приоритетнее ROM-зеркала и переживает `reset()`; HLE `summary().sram`, эмулятор `includeSramMemory`.
- `packages/contracts/src/remake-save-state.ts` — zod-схема `remake-save-state` v1, валидация/JSON round-trip; `GameRuntime.saveState()/loadState()/reset()`. HLE/эмулятор получили `reset()` (SRAM сохраняется); HLE/эмулятор принимают структурированные `inputFrames` (`{ inputMask, type? }`) и порты управления `0xA10009/0B/0D`.
- Подробности форматов, протокола и ограничений — `knowledge/input-regions-saves.md`.

## Сцены `native` и точная копия в Runtime (Этап 12.4)

- `packages/contracts/src/remake-pack.ts` — `remakeNativeSceneSchema` и `kind: "native"` в `remakeSceneSchema` (`artifact` → `assets/core/exact-core.json`, `region`, `controller`, `exceptionMode: "halt" | "vector"` (по умолчанию `halt`), необязательные чётный `entryAddress`/`maxFrames`, `captureAudio`); `artifacts` ядра остаются base-only (не требуются в `assets[]` пака). `packages/contracts/src/exact-core.ts` — обратно совместимое `files.romImage?`; `GameConfig.remake.native` (включая `exceptionMode`) управляет автосценой при экспорте.
- `services/extractor/src/core/exact-core.ts`, `src/index.ts` — `buildExactCoreArtifact(compiled, { rom })` и запись `program.linked.rom` рядом с `exact-core.json` в `extracted/<game>/core/` (локально, path-guard).
- `services/builder/src/remake-export.ts` — переносит `romImage` в base-only `assets/core/`, добавляет сцену `native` в `scenes[]` (уважает `remake.native.enabled:false`; при отключении сцены нет); `services/builder/src/remake-build.ts` — `collectBaseCoreBundleAssets` встраивает `kind: "core"` ассеты в `runtime.js` и заполняет `manifest.embedded.baseCore` **только при наличии в паке сцены `kind: "native"`** (иначе ROM-образ в web-сборку не попадает).
- `packages/runtime/src/core/hle-genesis.ts`, `genesis-sound.ts`, `z80.ts` — перенесены из Extractor (там тонкие реэкспорты); `GenesisHleSystem.setFrameInput(frame, input)` даёт живой ввод по кадрам.
- `packages/runtime/src/core/native-core-wasm.ts` — ABI-загрузчик `program.linked.wasm` (`loadNativeCoreWasm`), без IR/декодера; `core/native-core-session.ts` — `NativeCoreSession` (`runFrame(inputMask?)` → VDP-кадр/статус, прерывания/STOP/векторные исключения, `stateSnapshot()`, `takeCapturedAudio()`); динамический fallback `M68kState` в браузере не исполняется — halt с причиной.
- `packages/runtime/src/remake/native-assets.ts` — загрузка манифеста/ROM/WASM из встроенных data URL с проверкой SHA-256/размеров (требуется `files.romImage`); `remake/native-audio.ts` — ring-buffer + `ScriptProcessorNode` воспроизведение захваченного HLE PCM (без AudioWorklet/Blob, CSP `script-src 'self'`).
- `packages/runtime/src/remake/main.ts`, `index.html` — режим `fidelity` (`?mode=fidelity`/`?fidelity=1`, кнопка `#mode-button`) поверх Canvas 2D (`drawVdpFrameToCanvas`); по умолчанию `remake`; при недоступном/повреждённом ядре режим остаётся `remake`; `__remakeDebug.getMode/setMode/getNativeState`.
- Тесты — `tests/native-mode.test.ts`, границы — `tests/boundaries.test.ts` (12.4); подробности и ограничения — `knowledge/native-scenes.md`.

## Производительность, headless и корпус в браузере (Этап 12.5)

- `packages/runtime/src/core/native-core-wasm.ts` — прямые ссылки на `WebAssembly.Global` (без `Map`/строк на шаг) и `getCycles()`; `core/native-core-session.ts` — батч-исполнение `core.run({ maxSteps, maxCycles })` в `exceptionMode: "halt"`, бюджет до ближайшей границы VDP-строки (`GenesisVdp.cyclesUntilNextLineBoundary`)/таймера/кадра, ленивая синхронизация HLE-машины перед обращениями к памяти и в конце батча; при ожидающем прерывании/`vector`-режиме — пошагово. Dune headless: ~146–159 fps (было ~20–30).
- `packages/runtime/src/remake/native-headless.ts` — `runNativeHeadless({ rom, wasm, frames, ..., inputMasks, digest, now })`: детерминированные дайджесты VDP-кадров (SHA-256 RGBA), PCM-дайджест, stopReason, опциональный timing (createMs/runMs/msPerFrame/fps) без DOM/Canvas.
- `packages/runtime/src/remake/main.ts` — `?headless=1&frames=N`: синхронный headless-прогон без RAF/Canvas/сети, отчёт в `__remakeDebug.getHeadlessReport()`, `isHeadless()`; обычный режим не меняется.
- `services/builder/src/remake-build.ts` — `RemakeWebBudgets`/`DEFAULT_REMAKE_WEB_BUDGETS` (runtime 8 МиБ, index 64 КиБ, embedded data URL 8 МиБ, base core 7 МиБ), `resolveRemakeWebBudgets`, `evaluateRemakeWebBudgets`, `build.json.budgets { limits, actual, withinBudget, violations[] }` + warning при превышении; `collectBaseCoreBundleAssets` встраивает только `exact-core.json`, `linked-core.json`, WASM и ROM (без `program.linked.{json,ts}`).
- `services/extractor/src/oracle/browser-corpus.ts` — `runBrowserCorpus`, отчёт `browser-corpus` v1 (zod, parse/validate/stringify): компиляция `compileLinkedCore` + `runNativeHeadless`, классификация `corpus` (`starts/menu/gameplay/failed`), бюджеты старта (`maxStartupMs: 2000`) и кадра (`maxFrameMs: 1000/60`), `performance`, PCM-дайджест, `read-error`/`emulator-error`, CLI `corpus --browser [--audio] [--max-startup-ms/--max-frame-ms]` (конфликты с оракулом/артефактами).
- Тесты — `tests/runtime-headless.test.ts`, `tests/browser-corpus.test.ts`, дополнения `tests/native-mode.test.ts`/`tests/remake-build.test.ts`; подробности и ограничения — `knowledge/runtime-performance.md`.

## Разметка изменяемости (Этап 13.1)

- `packages/contracts/src/mutability-markup.ts` — браузерно-безопасный zod-контракт `mutability-markup` v1 (`format`, `schemaVersion`, `rom`, `mode`, `config`, `markup`, `sources`, `summary`, `warnings`): `parse*`/`validate*`/`stringify*`/`computeMutabilityMarkupHash`, проверка уникальности ID, ссылок и согласованности сводок. `packages/contracts/src/base-pack.ts` расширяет `BasePackMarkup`: `entities.evidence/confidence/source`, `functions.source/confidence/evidence`, привязки `kind: "memory"` с `role`/`access`/`endAddress`/`sizeBytes`/`source`, `events[]` (`basePackEventSchema`), у хуков `eventId`/`address`/`source`/`confidence`/`evidence`; `markup.bindings[].targetId` стал необязательным для самостоятельных memory-привязок; `sealBasePackMarkup` заполняет `contentHash` черновика; `buildBasePackFromRemakePack(..., { markupExtras })` сливает разметку Extractor с открытой логикой/ядром (совпавшие функции обогащаются без потери `open`/`native`, ID-ссылки перенаправляются по адресу).
- `services/extractor/src/core/mutability-markup.ts` — `analyzeRomMutabilityMarkup(rom, { config?, gameplay?, trace?, limits?, id?, name? })`: конфиг/gameplay (сущности, `knownAddresses`, таблицы/константы, entryPoints) → `code-map` (имена/функции, fuzz-покрытие) → трасса RAM `runM68kEmulator` (`memoryTrace` чтений/записей с сайтами инструкций, окно стека от initial SSP исключается) → кластеры ≤64 байт с `access`/ролью → события (`input/frame/frame-loop/vblank`, entryPoints) → точки-хуки из `MOD_HOOK_REGISTRY`. `--no-trace` даёт статический/конфиговый режим; для неразобранных игр функции и RAM-адреса выводятся по трассе.
- CLI `mutability-markup <rom> [output] [--game-config] [--gameplay] [--no-trace] ...` (отчёт по умолчанию `extracted/<slug>/analysis/mutability_markup.json`); `extract-all` пишет отчёт до экспорта; `services/builder/src/remake-export.ts` читает `analysis/mutability_markup.json` (если есть, с symlink/схема/ошибка→warning) и передаёт `markupExtras` в Base Pack. Подробности/ограничения — `knowledge/mutability-markup.md`; тесты — `tests/mutability-markup.test.ts`.

## Слой `bindings`: подмена отображения и звука (Этап 13.2)

- `packages/contracts/src/remake-pack.ts` — `remakeBindingSchema`/`REMAKE_BINDING_KINDS` (`entity/sprite/scene/palette/sound`) и необязательный `RemakePack.bindings[]` (`id`, `kind`, `targetId`, `sourceId`, `address?`, `description?`); `parseRemakePack`/`validateRemakePack` проверяют уникальность ID и ссылки на спрайты/сцены/палитры/треки/SFX. `packages/contracts/src/project.ts`/`base-pack.ts` — вид `palette`, цель `palette:vdp` в реестре стабильных ID; `buildBasePackFromRemakePack` переносит `remake.bindings` в `markup.bindings` (если не задан явный `markup`). Пак без `bindings` сериализуется как раньше.
- `services/builder/src/remake-assemble.ts` — `assembleRemakePack` применяет `bindings`-слой к `markup.bindings` и проецирует действующие привязки в `pack.bindings` с проверкой ссылок (`RemakeAssemblyError` на неизвестный спрайт/сцену/палитру/трек/SFX или неверный префикс); metadata-only и `logic/memory/hud/other` остаются в `report.markup`; пустой результат удаляет `pack.bindings`; база не изменяется.
- `packages/runtime/src/remake/presentation-bindings.ts` — `PresentationBindings`/`createPresentationBindings`, `resolveEntitySprite` (`entity` по instance id → type), цепочки `sprite`/`scene`/`palette`/`track`/`sfx` (циклы → предупреждение и исходный ID), `resolvePaletteLines`/`resolveVdpPaletteLines`, `resolveLevelPaletteOverride`, `summary()`/`warningsList()`.
- Runtime: `main.ts` применяет `entity`/`sprite` в `entity-renderer.ts` и спрайтах сцен, `scene` — к отображаемой сцене title/menu/фона (`resolveDisplayScene`), `palette` — `renderLevelFrame({ paletteLines })` (новый параметр в `level-renderer.ts`), `palette:vdp` — `NativeCoreSession`/`runNativeHeadless` через `paletteOverride` и `VdpRenderOptions.paletteOverride` (9-битный оверлей копии CRAM на рендере; VDP-состояние/PC/такты не меняются), `sound` — `playMusic`/`playSfx` (события/снимки `GameRuntime` остаются исходными); `__remakeDebug.getBindingsState()`. Документация/ограничения — `knowledge/bindings.md`; тесты — `tests/bindings-layer.test.ts`.

## Слой `overrides`: замена функций с контрактом (Этап 13.3)

- `packages/contracts/src/function-contracts.ts` — контракт функции (`inputs/outputs/registers/memory/preservesMemory/signature`): `functionContractSchema`, `overrideTraceSampleSchema`, `normalizeFunctionContract`, вывод входов из TS (`inferFunctionContractFromSource`), `matchFunctionTarget` (ID/имя/ключ/адрес), `checkFunctionContractCompatibility` (входы/выходы, регистры включая `preserved`, память reads/writes/preservesMemory, сигнатура, экспорт/арность), `verifyOverrideTraces` (наблюдения трасс против контракта).
- `packages/contracts/src/project.ts`/`base-pack.ts`/`remake-pack.ts` — `overrides`-изменение `replace` с `contract`/`traces`/`name`/`address`; `markup.functions[].contract?`; `RemakePack.overrides?` (`remakeOverrideSchema`, проверка ID/ассета/цели/адреса/дублей).
- `assembleRemakePack` — поиск цели по ID/имени/адресу, вывод контракта базы из `markup`/открытой TS-реализации, наследование контракта, проверка совместимости и трасс (`RemakeAssemblyError`), запись `pack.overrides[]` и `report.overrides`.
- Runtime: `packages/runtime/src/remake/function-overrides.ts` — `FunctionOverrideRegistry`/`createFunctionOverrides`, `resolve/getByName/getByAddress/getByTargetId`, `verifyTrace`/`traceState`, `summary`, `warningsList`; `main.ts` отдаёт `__remakeDebug.getOverridesState()` (включая headless). Подробности/ограничения — `knowledge/overrides.md`; тесты — `tests/overrides-layer.test.ts`.

## Studio UI: редакторы слоёв, предпросмотр и регрессии (Этап 13.4)

- Границы: `services/studio/src/{studio-workspace,studio-preview,studio-edit,png,studio-render,studio-client-source,studio-routes,http}.ts` + делегирование `/studio/*` из `server.ts`; Studio читает `workspace/extracted/<game>/`, пишет только `remake/project.json` (Base Pack неизменяема), не импортирует Builder/Extractor; просмотрщик ассетов остаётся без клиентского JS, Studio UI использует внешний self-скрипт под CSP `script-src 'self'`.
- Контракт: `StudioEdit` → слои Project `layer:studio-{palette,sprite,level,sound,assets}` (data/assets, сухой прогон `applyStudioProjectPreview` + `parseRemakePack` до записи), `StudioWorkspaceSnapshot` v1 (дерево/сущности/timeline/конфликты/регрессии/preview), маршруты `/studio/<game>/{api/state,api/revision,api/edit,api/diff,preview/*}`; `/remake/<game>/` отдаётся с `X-Frame-Options: SAMEORIGIN` и `frame-ancestors 'self'` для iframe предпросмотра.
- Форматы, редакторы, hot reload, diff PNG и ограничения — `knowledge/studio-ui.md`; тесты — `tests/studio-ui.test.ts`.

## Слой `patches` и перебазирование (Этап 13.5)

- `packages/contracts/src/project-patches.ts` — `resolvePatchTarget` (`function`/`open`/`asset` ID + `name`/`address`), `applyUnifiedDiff`/`parseUnifiedDiff` (строгий unified diff), `rebaseUnifiedDiff`/`rebasePatchToSource` (поиск сдвинутых хунков и переписывание заголовков `@@ -a,b +c,d @@`), `patchExportsFunction` (проверка экспорта целевой функции для TS/diff).
- `services/builder/src/remake-assemble.ts` — `patches` применяет TS/diff/text к открытой логике после `overrides` (цель по стабильному ID, переименование ассета слоем `assets` учитывается, отсутствие экспорта функции — `RemakeAssemblyError`); `applyUnifiedDiff` вынесен в contracts.
- `services/studio/src/project-rebase.ts` — `rebaseProjectToBaseDetailed`/`rebaseProjectToBase`/`ProjectRebaseError`: переносит цели по `previousBase`, переприменяет diff-патчи к новой открытой логике (переписывая хунки под новые строки), проверяет экспорт/контракты override, валидирует цели `data`/`assets`/`bindings`/`hooks`; отчёт `{ fromBaseHash, toBaseHash, unchanged, ok, remappedTargets, patches, conflicts, warnings }`, `onConflict: "error" | "keep"`.
- Интеграция: `StudioProjectSession.rebase(newBase, options?)` передаёт текущую базу как `previousBase`; `exportRemakePack` при переизвлечении автоматически перебазирует дефолтный `project.json` с `newBaseDirAbs` и отчётом конфликтов; CLI `rebase-project <game> [--project] [--dry-run] [--allow-conflicts]`; Studio `POST /studio/<game>/api/rebase`; `applyStudioProjectPreview` применяет `patches` к байтам предпросмотра. Подробности/ограничения — `knowledge/patches-rebase.md`; тесты — `tests/patches-rebase.test.ts`, дополнения `tests/base-project-export.test.ts`/`tests/studio-ui.test.ts`.

## Dev-only оракул и трассы

- **Оракул** — внешний dev-инструмент Genesis Plus GX (libretro core в WASM, некоммерческая лицензия), пакет `romdev-core-gpgx@0.15.3`. **Не входит** в `package.json`/`package-lock.json`/`Dockerfile`/CI-установку/продукт/Remake Pack/Base Pack/браузерную сборку; ставится локально в gitignored `workspace/oracle/` (`npm run oracle:install`) или подключается через `ORACLE_PACKAGE_PATH`. Пин версии/хешей/лицензии — `services/extractor/src/oracle/oracle-spec.ts`; импортируется динамически только из `services/extractor/src/oracle/`. Границы закреплены `tests/boundaries.test.ts`.
- **Трассы:** `HardwareTrace` (`core/hardware-trace.ts`, `schemaVersion: 1`) — версионируемый формат дельт VDP/звука, ввода, снимков RAM и покрытия кода; интегрирован в `runM68kEmulator`/`EmulatorStateTool` и оракул (`--trace`). Дифференциальный стенд — `oracle/differential-bench.ts` (кэш эталонных трасс в gitignored `workspace/traces/`), корпусный прогон — `oracle/corpus.ts`. Это dev/диагностические артефакты в `workspace/extracted/` и `workspace/traces/`, они не коммитятся и в продукт не входят.
- Документация: `knowledge/oracle.md`, `knowledge/hardware-trace.md`, `knowledge/differential-bench.md`, `knowledge/corpus.md`.

## Инварианты и безопасность

- Внешние процессы — только `execFile` с argv, никогда `exec` со строкой; `r2` — только для файлов `workspace/` (command-policy).
- Инструменты и CLI пишут только в `workspace/extracted/` (кэш трасс — в `workspace/traces/`) через path-guard + проверку symlink; входные ROM/скрипты — только из `workspace/`.
- Веб-сервер Studio отдаёт файлы только из `workspace/extracted/` с защитой от traversal/symlink, экранированием HTML и отдельной CSP для статического рантайма `/remake/<game>/`.
- ROM, байты реальных ассетов, `workspace/extracted/`, `workspace/oracle/`, `workspace/traces/`, `workspace/test-suites/` не коммитятся; golden-векторы — только метаданные (длины/SHA-256).
- Числа, адреса и отчёты — детерминированный рендер, не LLM; ответы LLM валидируются zod.
