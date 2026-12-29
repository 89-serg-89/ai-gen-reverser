# Архитектура

Документ описывает устройство монорепозитория, контракты Base Pack / Project и границы сервисов. Технические форматы и ограничения подсистем — в [knowledge/README.md](../knowledge/README.md), команды — в [cli.md](cli.md), план развития — в [ROADMAP.md](../ROADMAP.md), история выполненных этапов — в [history.md](history.md).

## Поток данных

```text
ROM (.gen) ──► Extractor ──► Base Pack (неизменяемая база) ──► Studio/Project (слои правок) ──► Builder (Base + Project) ──► Remake Pack + статический рантайм
                (только здесь     remake/base/base.json +             remake/project.json              remake/pack.json +            extracted/<game>/remake/web/
                 есть ROM)        remake/base/assets/...             + remake/assets/...               remake/assets/...            (index.html, runtime.js, build.json)
```

- **Extractor** (`services/extractor`) — единственный сервис, знающий про ROM, radare2, LLM и встроенный эмулятор: инструменты извлечения, агенты, оракул и трассы, авторазбор без конфига (`code-map`, `data-map`, `extract-vdp-assets`).
- **Studio** (`services/studio`) — просмотрщик ассетов, Studio UI (`/studio/<game>/`: редакторы палитр/спрайтов/уровней/звука, инспектор сущностей, timeline, diff кадров, hot reload, конфликты/регрессии), единый обобщённый адаптер (`games/index.ts` → `games/generic.ts`, без адаптеров под конкретную игру с 14.3), `StudioProjectSession` (слои Project поверх неизменяемой Base Pack), регрессии/аудит (`validation.ts`). Не импортирует Builder/Extractor и не содержит ROM-полей.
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

## Контракты подсистем (этапы 12–15)

Детальные форматы, API и ограничения — в соответствующих `knowledge/*.md`; здесь только контрактные границы и владение.

| Область | Контракт и границы | Детали |
| --- | --- | --- |
| VDP Runtime (12.1) | Runtime владеет `core/vdp.ts` (VRAM/CRAM/регистры, DMA, H/V, IRQ, Canvas 2D backend, снимки `vdp-state`); Extractor реэкспортирует. Контракт снимка — `packages/contracts/src/vdp-state.ts`; палитровый режим `reg0 & 4` (1 бит/канал, маска `0x49`). | `knowledge/vdp-renderer.md` |
| Звуковое железо (12.2) | Runtime: `core/genesis-audio-core.ts` (самодостаточная фабрика для AudioWorklet), `genesis-audio-hardware.ts`, `audio-worklet.ts`, `sound-driver-hle.ts`; Extractor реэкспортирует `ym2612`/`sn76489`, `genesis-sound` делегирует синтез/захват. | `knowledge/audio-hardware.md` |
| Ввод/регионы/SRAM/сейвы (12.3) | Runtime: `genesis-controller/region/sram`, 12-битная маска ввода, `GameRuntime.saveState/loadState/reset`; контракт снимка — `contracts/remake-save-state.ts`; HLE/эмулятор принимают структурированные `inputFrames`, SRAM переживает reset. | `knowledge/input-regions-saves.md` |
| Сцены `native` (12.4) | `remakeNativeSceneSchema` + `kind: "native"`; `files.romImage?` в `exact-core`; ядро и ROM — base-only `assets/core/` (не в `RemakePack`, локально, не в git), встраиваются в web только при наличии native-сцены; Runtime: `NativeCoreSession`/`native-core-wasm` без динамического fallback, `?mode=fidelity`; HLE Genesis/Z80/звук перенесены в Runtime. | `knowledge/native-scenes.md` |
| Производительность/headless (12.5) | Батч WASM с ленивой синхронизацией HLE; `runNativeHeadless`/`?headless=1`; бюджеты `build.json.budgets` (`DEFAULT_REMAKE_WEB_BUDGETS`); `browser-corpus` v1 и `corpus --browser`. | `knowledge/runtime-performance.md` |
| Точность Dune (12.6) | HLE-тайминги GPGX (NTSC 128006 / PAL 152923 тактов, `ceil(line*3420/7)`), VDP vblank-first, `indirect-bounds`, аудио-эквивалентность по объективным метрикам (sample-based звук не побитовый, `M68kState` приближён). | `knowledge/runtime-performance.md`, `knowledge/m68k-equivalence.md` |
| Разметка изменяемости (13.1) | Контракт `mutability-markup` v1 + расширения `BasePackMarkup` (memory-привязки с ролями/доступом, события, hooks); `analyzeRomMutabilityMarkup` в Extractor, `extract-all` пишет отчёт, `exportRemakePack` передаёт `markupExtras`; `sealBasePackMarkup` считает хеш. | `knowledge/mutability-markup.md` |
| `bindings` (13.2) | `RemakePack.bindings[]` (`entity/sprite/scene/palette/sound`), слой Project, проекция в `pack.bindings` при сборке; Runtime `PresentationBindings` (`palette:vdp` — оверлей рендера без изменения VDP-состояния); слой применяется до `hooks`/`overrides`/`patches`. | `knowledge/bindings.md` |
| `overrides` (13.3) | Контракт функции (`inputs/outputs/registers/memory/preservesMemory/signature`), `RemakePack.overrides[]`, проверка совместимости и трасс в `assembleRemakePack`; Runtime `FunctionOverrideRegistry` (TS не исполняется через `eval` — замена через ассет логики/запись `pack.overrides`). | `knowledge/overrides.md` |
| Studio UI (13.4) | Studio читает `workspace/extracted/<game>/`, пишет только `remake/project.json` (Base неизменяема), не импортирует Builder/Extractor; `StudioEdit` → слои `layer:studio-*`, `StudioWorkspaceSnapshot` v1, маршруты `/studio/<game>/{api/state,api/revision,api/edit,api/diff,preview/*}`, внешний self-скрипт под CSP `script-src 'self'`, `/remake/<game>/` в iframe с `SAMEORIGIN`. | `knowledge/studio-ui.md` |
| `patches` и rebase (13.5) | `resolvePatchTarget`/`applyUnifiedDiff`/`rebaseUnifiedDiff`/`patchExportsFunction` в contracts; `assembleRemakePack` применяет `patches` после `overrides` и проверяет экспорт; `rebaseProjectToBaseDetailed` переносит цели, переприменяет diff и проверяет контракты; auto-rebase дефолтного `project.json` в `exportRemakePack`, CLI `rebase-project`, `POST /studio/<game>/api/rebase`. | `knowledge/patches-rebase.md` |
| ИИ-ассистент Studio (13.6) | `StudioAssistantModel` внедряется из CLI (Studio не импортирует Extractor); контекст только Base Pack + markup + SDK; ответ LLM валидируется zod (`StudioEdit`/hook), handler исполняется в изолированном `vm`-контексте (без codegen, JSON I/O, таймаут 200 мс на вызов, бюджет 12000 кадров на запрос), каждое изменение подтверждается `runStudioHeadless`; маршрут `GET/POST /studio/<game>/api/assistant`. | `knowledge/studio-assistant.md` |
| Публикация/экспорт (13.7) | `project-export` v1 (`includes{baseAssets:false,romImage:false}`, только слои); `StudioPublishService` внедряется в `startWebServer` из CLI (Studio без импорта Builder); `POST /studio/<game>/api/publish` и `/api/export-project`; Builder-адаптер сериализует операции и проверяет пути. | `knowledge/publish-export.md` |
| `lifted-program` (14.1) | Контракт `lifted-program` v1; `liftM68kProgram` + генерация читаемого TS по подсистемам, детерминированно без LLM; CLI `lift-ir`, `extract-all` пишет `extracted/<game>/lifted/`. | `knowledge/semantic-lift.md` |
| `subsystem-migration` (14.2) | Контракт `subsystem-migration` v1 с фиксированным `MIGRATION_ORDER`; `migrateSubsystems` исполняет сгенерированные из IR функции через `runM68kHle` и сверяет с эталоном по каждому кадру; сгенерированный модуль транспилируется и исполняется в `node:vm` с таймаутом/без codegen; CLI `migrate-subsystems`. | `knowledge/semantic-migration.md` |
| `generated-rules` (14.3) | Контракт `generated-rules` v1 + `GameplayAsset`; `generateRules` детерминированно без LLM/ветвлений по игре; ручные config/gameplay — явные патчи; CLI `generate-rules` (`extracted/<game>/gameplay/`), `extract-all` вызывает после `lift-ir`; Studio — единый generic-адаптер. | `knowledge/generated-rules.md` |
| `semantic-coverage` (14.4) | Контракты `semantic-coverage` v1 и `semantic-retelling` v1; `computeSemanticCoverage` считает долю по `lifted-program`/`subsystem-migration`/retellings и историю версий; CLI `semantic-coverage`; без игровых ветвлений. | `knowledge/semantic-coverage.md` |
| Очередь (15.1) | Контракты `process-queue` v1 / `process-queue-cache` v1; движок `runProcessQueue` в Extractor, CLI `process-all` — тонкая обвязка (дочерние процессы, path-guard, атомарная запись, сигналы). | `knowledge/process-queue.md` |
| Паспорт качества (15.2) | Контракт `quality-passport` v1 + движок `runQualityPassport`/`quality-passport-artifacts`; грейды/кластеры/очередь/история, безопасный сбор `extracted/<game>/`; CLI `quality-passport` — тонкая обвязка, отчёт `extracted/corpus/passport.json`. | `knowledge/quality-passport.md` |
| Бюджеты и версии контрактов (15.3) | Контракты `game-budgets-config`/`game-usage`/`game-budgets` v1 и движок `runGameBudgets` (время/размер/стоимость ИИ, безопасное измерение `extracted/<game>/`); единый реестр `CONTRACT_DESCRIPTORS` + `detectContractDocument` и цепочечные `ContractMigration` (`contract-migrations` v1); CLI `game-budgets` (отчёт/`record`) и `migrate-contracts` (dry-run/`--write`/`--check`). | `knowledge/game-budgets.md`, `knowledge/contract-versions.md` |
| Правовой контур (15.4) | ROM и производные (`extracted/**`, `remake/base`, `core`, `remake/{pack,project,assets}`, `project-export`) — только локально; `build.json.legal` классифицирует web-сборку (`local-build`/`local-only`, `remake-project`/`publishable` без ROM-образа и exact-core, `own-rom-build`/`publishable` с явной `ownRomAttestation`); `buildRemakeWeb({publication})`, Studio `POST /api/publish` (`mode`, по умолчанию `remake-project`), движок/CLI `legal-contour` и отчёт `legal-contour` v1. | `knowledge/legal-contour.md` |

## Dev-only оракул и трассы

- **Оракул** — внешний dev-инструмент Genesis Plus GX (libretro core в WASM, некоммерческая лицензия), пакет `romdev-core-gpgx@0.15.3`. **Не входит** в `package.json`/`package-lock.json`/`Dockerfile`/CI-установку/продукт/Remake Pack/Base Pack/браузерную сборку; ставится локально в gitignored `workspace/oracle/` (`npm run oracle:install`) или подключается через `ORACLE_PACKAGE_PATH`. Пин версии/хешей/лицензии — `services/extractor/src/oracle/oracle-spec.ts`; импортируется динамически только из `services/extractor/src/oracle/`. Границы закреплены `tests/boundaries.test.ts`.
- **Трассы:** `HardwareTrace` (`core/hardware-trace.ts`, `schemaVersion: 1`) — версионируемый формат дельт VDP/звука, ввода, снимков RAM и покрытия кода; интегрирован в `runM68kEmulator`/`EmulatorStateTool` и оракул (`--trace`). Дифференциальный стенд — `oracle/differential-bench.ts` (кэш эталонных трасс в gitignored `workspace/traces/`), корпусный прогон — `oracle/corpus.ts`. Это dev/диагностические артефакты в `workspace/extracted/` и `workspace/traces/`, они не коммитятся и в продукт не входят.
- Документация: `knowledge/oracle.md`, `knowledge/hardware-trace.md`, `knowledge/differential-bench.md`, `knowledge/corpus.md`.

## Инварианты и безопасность

Базовые правила (внешние процессы только через `execFile` с argv, `r2` только по `workspace/`, path-guard/realpath для входов/выходов, zod-валидация LLM, детерминизм чисел/адресов) — в [AGENTS.md](../AGENTS.md) («Конвенции»). Специфика архитектуры:

- Studio отдаёт файлы только из `workspace/extracted/` с защитой от traversal/symlink, экранирует HTML и отдаёт `/remake/<game>/` с отдельной CSP; Studio UI использует внешний self-скрипт под `script-src 'self'`.
- Studio не импортирует Builder/Extractor: ассистент и публикация подключаются внедряемыми сервисами из CLI; код хуков — доверенный код проекта без песочницы (CSP + белый список точек/мутаций).
- ROM, байты реальных ассетов, `workspace/extracted/`, `workspace/oracle/`, `workspace/traces/`, `workspace/test-suites/` не коммитятся; golden-векторы — только метаданные (длины/SHA-256). `remake/web`, `project-export.json` и рекомпилированный код — локальные производные; публикуемость web-сборки определяется декларацией `build.json.legal` (`remake-project` или `own-rom-build` с аттестацией, см. `knowledge/legal-contour.md`).
