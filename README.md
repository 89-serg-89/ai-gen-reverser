# 🎮 AI Genesis Reverser

> Система AI-агентов для извлечения графики, звуков и игровой логики из ROM-файлов Sega Genesis / Mega Drive (.gen) с целью создания современных браузерных ремейков.

---

## 💡 Идея проекта

Старые игры — это не просто развлечение, это **цифровое наследие**. Но их код заперт в бинарных файлах, написанных на ассемблере Motorola 68000, с хитрыми форматами сжатия и специфичной работой с памятью. Разобраться в этом вручную — работа на месяцы для опытного реверс-инженера.

**AI Genesis Reverser** — это попытка автоматизировать этот процесс с помощью оркестра специализированных AI-агентов. Каждый агент решает свою узкую задачу: один парсит заголовок ROM, другой дизассемблирует код, третий ищет графику, четвёртый переводит ассемблер в TypeScript.

### Ключевая философия

Мы **не** строим эмулятор на JavaScript.  
Мы **не** пытаемся переписать весь ROM в TypeScript (это нереально из-за memory-mapped I/O и таймингов).

Мы строим **конвейер извлечения знаний**:

```raw
┌─────────────┐ ┌────────────────────────┐ ┌──────────────────────┐
│ .gen ROM │ ───▶ │ AI-агенты (оркестр) │ ───▶ │ Извлечённые данные │
│ (бинарник) │ │ │ │ │
└─────────────┘ │ • Inspector │ │ • PNG тайлы/спрайты │
│ • AssetHunter │ │ • JSON палитры/карты│
│ • LogicAnalyzer │ │ • TS-функции логики │
│ • TeamLead │ │ • MIDI звуки │
└────────────────────────┘ │ • MD документация │
└──────────┬───────────┘
│
▼
┌─────────────────────────┐
│ Браузерный ремейк │
│ (Canvas/Phaser/React) │
└─────────────────────────┘
```

### Почему именно так?

1. **Sega Genesis использует memory-mapped I/O.** Запись по адресу `0xC00004` — это не "сохранить переменную", а "отправить команду видеочипу VDP". В JS нет VDP, поэтому прямая трансляция всего кода невозможна.
2. **Код и данные перемешаны.** В ROM нет чёткой границы — LLM не может просто "прочитать весь файл". Нужен итеративный анализ по частям.
3. **Изолированные алгоритмы — идеальная задача для AI.** Функция расчёта урона юнита или чтения джойстика легко переводится в чистый TypeScript без побочных эффектов.
4. **Масштабируемость через конфиги.** Ядро универсально для любой GEN игры. Специфика (адреса, драйвер звука, алгоритмы сжатия) вынесена в `workspace/games-configs/<game>.json`.

---

## 🎯 Что получаем на выходе

| Тип данных               | Формат             | Применение                                             |
| ------------------------ | ------------------ | ------------------------------------------------------ |
| Графика (тайлы, спрайты) | PNG, JSON          | Рендер в Canvas/WebGL                                  |
| Палитры                  | JSON (hex-цвета)   | Настройка рендерера                                    |
| Карты уровней            | JSON-массивы       | Загрузка в игровой движок                              |
| Игровая логика           | TypeScript-функции | Прямое использование в ремейке                         |
| Музыка                   | MIDI, JSON         | Замена на современные треки или использование как есть |
| Документация             | Markdown           | Понимание структуры игры                               |

### Что проект НЕ делает

- ❌ Не запускает оригинальный ROM в браузере (для этого есть готовые эмуляторы на WASM)
- ❌ Не патчит оригинальный `.gen` файл (это отдельная задача ROM-хакинга)
- ❌ Не переписывает весь ROM в TypeScript (физически невозможно)
- ❌ Не заменяет живого реверс-инженера в сложных случаях (агент — помощник, а не волшебник)

---

## 🛠️ Основные функции

> Фактическое состояние — по `ROADMAP.md`. Реализовано на Этапах 1–3: парсинг заголовка, дизассемблер, извлечение сырых байтов, workspace/git/command-инструменты, детерминированный `inspect`, извлечение палитр/тайлов, рендер заглавного экрана (`extract-graphics`) и LZSS-декодер сцен Dune. Этап 4.1: детекция звукового драйвера (`SoundDriverDetectorTool`, `extract-sounds`) и отчёт `driver.json`. Этап 4.2: парсер музыкальных банков Dune GEMS-формата и конвертация в MIDI (`MidiConverterTool`, `extract-midi` → `main_theme.mid`). Этап 4.3: агент поиска музыки (`SoundHunterAgent`, `AssetHunterAgent.huntSounds`, `extract-music` — все треки `sounds.music` или LLM-поиск банка/трека). Этап 5.1: детерминированный перевод функции M68k в TypeScript (`LogicConverterTool`, `analyze-function` → `extracted/<game>/logic/sub_<addr>.ts`). Этап 5.2: `LogicAnalyzerAgent` + `TeamLeadAgent` (`analyze-logic`) — ключевые функции из `logic.functions`, LLM-поиска или скана сигнатур ROM. Этап 5.3: единый пайплайн `full-reverse` (инспекция + графика + звук + логика → `manifest.json` и `report.md`). Этап 6.3: встроенный детерминированный M68k-эмулятор (`EmulatorStateTool` / `emulate`) для проверки гипотез о регистрах, флагах, ветвях и обращениях к VDP/контроллерам. Этап 6: локальный веб-интерфейс просмотра извлечённых ассетов (`web [port] [host]`). Этап 6.5: декодеры Kosinski, Nemesis и Enigma (`decodeKosinski`/`decodeNemesis`/`decodeEnigma` в `services/extractor/src/core/gfx.ts`, форматы `kosinski`/`nemesis`/`enigma` в `TileDecoderTool` и `TitleScreenConfig`). Этап 6.6: межфункциональный граф прямых вызовов `JSR`/`BSR`/`JMP` и именованные цели вызовов (`services/extractor/src/core/call-graph.ts`, `callTargets` в `LogicConverterTool`, секция `### Call graph` в `report.md` и `manifest.logic.callGraph`). Этап 7.1: контракт Remake Pack (`packages/contracts/src/remake-pack.ts`), экспорт пака из уже извлечённых ассетов (`remake [game]` → `extracted/<game>/remake/pack.json`) и каркас браузерного рантайма (`packages/runtime/src/remake/`, статическая сборка `npm run build:web` → `dist/web/index.html` с заглавным экраном Dune). Этап 7.2: спрайты Genesis (SAT/definitions, палитровые линии, flips, приоритет), спрайт-атласы PNG+JSON (`SpriteExtractorTool`, `extract-sprites`), анимированные спрайты в паке и рантайме (слои/zIndex, детерминированное проигрывание анимаций, `packages/runtime/src/remake/sprite-runtime.ts`, `knowledge/vdp-registers.md`). Этап 7.4: звук ремейка — FM/PSG/PCM-патчи, SFX/60Hz-треки, loop-регионы и события, единый `SoundBank` JSON v2 (`packages/contracts/src/sound-bank.ts`), детерминированный синтезатор — приближённая модель YM2612+SN76489 (`packages/runtime/src/core/audio-synth.ts`: алгоритмы/feedback/дБ-огибающие/pan/LFO, PSG-аттенюатор/огибающие, DAC), WAV-рендер 44100 Гц (`extract-audio`) и браузерный аудио-менеджер (`packages/runtime/src/remake/audio-runtime.ts`); special mode/SSG-EG не моделируются и помечаются warning. Этап 7.5: исполняемая модель логики (`logic/program.json` — окна кода функций, `services/extractor/src/core/remake-logic.ts`: браузерно-безопасные `RemakeMemory` + `RemakeLogicRuntime` с реальными JSR/RTS, косвенными JMP/JSR и jump-таблицами, I/O-бэкендом input/VDP/sound), данные игры (`gameplay`/`logic.data` → `gameplay.json`, `DataTableTool`/`GameplayAnalyzerAgent`, таблицы u8..i32, сущности/статы/начальное состояние/entry points), расширенный M68k-эмулятор (покадровый режим, инъекция ввода, снимки RAM, entryHits/memoryTrace) и сверка состояния с рантаймом. Этап 7.6: игровой слой вертикального среза — `GameRuntime` (фазы boot/title/menu/level/pause/gameOver/victory, сущности, физика/коллизии, камера, правила победы/поражения, HUD, события музыки/SFX, детерминированные реплеи), адаптеры `services/studio/src/games/` (Dune и generic), `GameLogicBridge` (ввод в entry point `input`), рендер сущностей/оверлей в браузере и `?demo=1` для скриптованного демо. Этап 8.1–8.6: npm workspaces с направленными границами импортов, `BasePack` v2 и `Project` (слои правок), разделение сервисов — эмулятор/M68k-логика в Extractor, игровые адаптеры/регрессии/`StudioProjectSession` в Studio, Runtime остаётся общим движком без ROM и без адаптеров конкретных игр, `remake-export`/`build-remake` собирают итоговый пак из «Base + Project», текущий Dune-пак становится первым Base Pack, а SDK v0 даёт чтение сущностей/событий/ассетов и безопасную регистрацию хуков (`pack.mods.hooks` → компиляция в бандл без eval, `modsState` в debug API). Этап 9.1: внешний dev-only headless-эталон (Genesis Plus GX в WASM, некоммерческая лицензия, ставится в gitignored `workspace/oracle/` через `npm run oracle:install`, в продукт не входит) с зафиксированной версией/хешами, детерминированными кадрами/звуком/снимками RAM/VRAM/state и CLI `oracle`. Этап 9.2: полный MC68000 в `m68k-emulator.ts` (`exceptionMode: "vector"`): все инструкции 68000, привилегированный/пользовательский режимы и банки SSP/USP, исключения и 6/14-байтные кадры, address error/double fault, trace, прерывания по уровням/автовекторам, STOP/RTE, `interrupts` в `runM68kEmulator`/`EmulatorStateTool`; сверка со стандартным набором SingleStepTests/m68000 (`npm run fetch:m68000-tests`, тест `tests/m68k-standard-suite.test.ts`, векторы не коммитятся) и синтетические тесты `tests/m68k-cpu-full.test.ts`. Этап 9.3: VDP в `services/extractor/src/core/vdp.ts` (`GenesisVdp`, `renderVdpFrame`): регистры 0..23, VRAM 64КБ/CRAM 64×9/VSRAM, data/control/status/HV-порты, DMA 68k→VDP/fill/copy, H/V-счётчики, VBlank (IRQ 6)/HBlank (IRQ 4), растеризация RGBA-кадра (плоскости A/B, скролл, окно, SAT/спрайты с лимитами/маской/overflow/collision, приоритеты, shadow/highlight, left-column blanking); интеграция в `GenesisMemory`/`runM68kEmulator` (`vdpRegion`, `captureVdpFrames`, `includeVdpMemory`, `vdp`-сводка), `EmulatorStateTool`/`emulate_m68k` и CLI `render-vdp <rom> [frames] [output-path] [--region ntsc|pal]`, тесты `tests/vdp.test.ts`. Этап 10.1: карта кода/данных без конфига (`services/extractor/src/core/code-map.ts`, CLI `code-map`, отчёт `code-map` v1) — обход от векторов 68000, прямых/косвенных `JSR`/`JMP`, jump-таблиц, границы функций, ссылки на данные/порты, кандидаты имён с evidence и расширение покрытия детерминированными fuzz-входами через `collectCodeCoverage` эмулятора (`knowledge/code-map.md`, `tests/code-map.test.ts`). Этап 10.2: графика/спрайты/анимации/уровни/сцены из VDP-трасс без декодеров сжатия (`services/extractor/src/core/vdp-assets.ts`, CLI `extract-vdp-assets`, отчёт `vdp-assets` v1 + PNG `scenes/*.png`/`sprites/sheet.png`): реконструкция VDP по `HardwareTrace` (регистры + данные VRAM-дельт), сегментация сцен по сигнатуре nametable-ов/режима, палитры CRAM, тайлсет использованных тайлов, nametable-уровни, спрайт-кадры и циклы анимаций по SAT-слотам, валидация отчёта и `--trace`; тесты `tests/vdp-assets.test.ts`, документация `knowledge/vdp-assets.md`. Этап 10.3: таблицы данных/ASCII-тексты/правила из закономерностей чтения памяти (`services/extractor/src/core/data-map.ts`, CLI `data-map`, отчёт `data-map` v1): статические ссылки/индексные обращения из `code-map` + трасса чтений ROM `runM68kEmulator` (`memoryTrace.addressRanges`/`includeInstructionAddress`), `tables[]` (elementSize/elementCount/recordStride/role/references), `texts[]` (static/runtime/table-pointer ссылки), `rules[]` (немедленные константы инструкций в memory-context, `occurrences[]`, evidence); тесты `tests/data-map.test.ts`, документация `knowledge/data-map.md`. Разделы ниже без пометки «planned» — план следующих этапов.

### 🧱 Монорепозиторий (Этап 8.1)

Код разделён на npm workspaces с жёсткими границами импортов (`tests/boundaries.test.ts`, `npm run check:boundaries`):

| Пакет / сервис | Назначение | Можно импортировать |
| --- | --- | --- |
| `packages/contracts` (`@ai-gen-reverser/contracts`) | zod-схемы, типы, отчётные структуры, `node/path-guard` | — |
| `packages/runtime` (`@ai-gen-reverser/runtime`) | браузерный движок без Node-зависимостей: рендер, звук, ввод, `GameRuntime`, контракт `game-adapter`; без адаптеров игр и эмулятора | `contracts` |
| `packages/sdk` (`@ai-gen-reverser/sdk`) | SDK модификаций v0: чтение сущностей, подписка на события, доступ к ассетам, безопасная регистрация хуков (`createModHost`) | `contracts`, `runtime` |
| `services/extractor` (`@ai-gen-reverser/extractor`) | всё про ROM/r2/LLM и эмулятор: инструменты, агенты, извлечение ассетов, `m68k-emulator`, `remake-logic`, `logic-bridge` | `contracts`, `runtime` |
| `services/studio` (`@ai-gen-reverser/studio`) | игра и правки без ROM: просмотрщик ассетов, `StudioProjectSession` (слои Project), адаптеры `games/`, регрессии `validation.ts` | `contracts`, `runtime`, `sdk` |
| `services/builder` (`@ai-gen-reverser/builder`) | экспорт Base Pack + Project, сборка «Base + Project» → Remake Pack и статическая сборка (внедряет адаптеры Studio в Runtime-бандл) | `contracts`, `runtime`, `sdk`, `studio` |

Корневой `src/index.ts` — CLI-композиция; сборка `tsc -b tsconfig.json` собирает пакеты/сервисы (project references) и CLI в `dist/index.js`. Runtime и SDK не используют Node-builtins, Studio и Runtime не импортируют Extractor. Runtime не знает ни про ROM/эмулятор (Extractor), ни про игру/правки (Studio): игровые адаптеры подставляются на этапе сборки через `virtual:remake-game`.

### 🧬 Base Pack v2 (Этап 8.2)

Неизменяемая база для Studio/Builder/Runtime описана в `packages/contracts/src/base-pack.ts` и `packages/contracts/src/content-hash.ts`:

- `BasePack` (`schemaVersion: 2`): `game`, `title?`, `contentHash`, вложенный `remake` (текущий Remake Pack), `assets[]` со стабильными ID, `core` (точное ядро: режим/артефакт/функции/память), `openLogic` (открытая логика), `markup` (`entities/functions/bindings/hooks`), `traces[]` (эталонные трассы/отпечатки) и `quality` (паспорт качества A/B/C/D, метрики, возможности, проверки, пробелы).
- Стабильные ID (`<kind>:<value>`, например `rom:0x000EC0`, `scene:title`, `asset:level:...`) и детерминированные `contentHash` (канонический JSON + чистый SHA-256) обязательны для элементов и верхнего уровня; `sealBasePack` пересчитывает хеши, `validateBasePack`/`parseBasePack` проверяют схему, ссылки, уникальность ID и целостность хешей.
- `buildBasePackFromRemakePack(remake, options?)` собирает Base Pack из текущего Remake Pack: стабильные ID/хеши ассетов, разметка и открытая логика из `logic.functions`, базовая оценка паспорта качества; разметку/ядро/трассы/паспорт можно передать явно. ROM/`romPath` в Base Pack не попадают.

### 🧩 Project: слои правок поверх Base (Этап 8.3)

Контракт модифицируемости проекта описан в `packages/contracts/src/project.ts`:

- `Project` (`schemaVersion: 1`): `id`, `name`, `game`, `version` (semver), `base` (`schemaVersion`/`game`/`contentHash`/`title?` — привязка к конкретной Base Pack), `provenance` (источник `manual|extractor|llm|import|template|sdk`, инструмент/автор/`baseContentHash`), `layers[]`, `conflictPolicy` (`onConflict: error|last-wins|first-wins` + явные `resolutions`) и `contentHash`.
- Слои `assets` / `data` / `bindings` / `hooks` / `overrides` / `patches` / `new`: у каждого `id`, `kind`, `name`, `version`, `enabled`, `order`, `provenance`, `contentHash` и типизированные `changes[]` с `id`, `targetId` (стабильные ID базы, не позиции массивов) и операциями (`replace/remove`, `set/patch/delete`, `set/remove`, `apply`/`replace`, создание новых элементов). Патчи и хуки хранят читаемый TS/handler или ссылку на ассет; override требует `code` или `asset` и опциональный контракт (`inputs`/`outputs`/`preservesMemory`). Слои не содержат ROM-полей и путей к ROM; base-ассеты правятся по стабильному ID.
- `sealProject`, `validateProject`, `parseProject`, `parseProjectJson`, `verifyProjectHashes` нормализуют defaults и проверяют схему, уникальность ID слоёв/изменений/новых элементов, безопасные пути, ссылки явных разрешений на существующие слои и реально затрагиваемые ими цели, а также хеши слоёв и верхнего уровня. `createProjectForBase(base, options)` создаёт проект, привязанный к Base Pack; `checkProjectBase` сигнализирует о несовпадении игры или `base.contentHash` (нужно перебазирование).
- `sortProjectLayers` / `resolveProjectPlan`: детерминированный порядок применения `assets → data → bindings → hooks → overrides → patches → new`, внутри kind — `order`, затем `id`; `enabled: false` исключаются. Конфликт — пересечение разных активных слоёв по `(kind, targetId)` (включая создание одинакового нового ID); несколько изменений одного слоя применяются последовательно. Явное разрешение побеждает политику; `error` оставляет конфликт неразрешённым (`ok: false`, конфликтующие изменения не применяются), `first-wins`/`last-wins` выбирают слой по порядку применения. План содержит `layers`, `entries`, `applied`, `skipped` (с `supersededBy`), `conflicts`, `unresolved`.
- Тесты: `tests/project.test.ts`.

### 🧭 Разделение сервисов (Этап 8.4)

Код разделён по ответственности; границы закреплены `tests/boundaries.test.ts`, сценарии Studio — `tests/separation.test.ts`:

- **Extractor — ROM/r2/эмулятор.** `m68k-emulator.ts`, `remake-logic.ts` (`RemakeMemory`, `RemakeLogicRuntime`) и `logic-bridge.ts` (`GameLogicBridge`) находятся в `services/extractor/src/core/`; `EmulatorStateTool` работает с локальным эмулятором. Runtime не содержит M68k-эмулятора и не исполняет `logic/program.json`.
- **Studio — игра и правки.** `games/` (generic/Dune-адаптеры, демо-скрипты), `validation.ts` (запись/сравнение трасс, аудит пака, внешние URL), `project-session.ts` (`StudioProjectSession`: неизменяемая deep-freeze Base Pack + `addLayer`/`updateLayer`/`removeLayer`/`setConflictPolicy`/`plan`/`rebase` с пересчётом `contentHash`) и `types.ts` (`StudioManifest` без `romPath`/`romFile`). `server.ts`/`pages.ts` не импортируют ROM-типы и не пропускают ROM-поля из `manifest.json`.
- **Runtime — только движок.** `GameRuntime`, рендер, звук, ввод, `pack-loader`, контракт `game-adapter.ts`; адаптеры игры внедряются Vite-сборкой (`services/builder/src/remake-build.ts`, `scripts/build-web.mjs`, headless-хелпер) через `virtual:remake-game`; `builder` зависит от `studio`. В `packages/runtime/src` нет `core/m68k-emulator.ts`, `core/remake-logic.ts`, `core/remake-validation.ts`, `remake/logic-bridge.ts` и `games/`.
- **Хуки SDK v0 (Этап 8.6):** `packages/runtime/src/remake/game-hooks.ts` определяет точки/виды и payload'ы хуков; `GameRuntime` принимает `{ hooks }` и вызывает диспетчер в точках `input:before`, `frame:before`, `frame:after`, `entity:spawn`, `entity:damage:before/after`, `entity:defeated`, `phase:enter`; хост модов `virtual:remake-mods` создаётся на сборке из `pack.mods.hooks` (компиляция `handler`/`asset` в TS-модули бандла, без eval).

### 🧱 Сборка «Base + Project» (Этап 8.5)

`remake-export` и `build-remake` переведены на сборку «Base + Project»; текущий Dune-пак становится первым Base Pack:

- `exportRemakePack` (CLI `remake` / `export-remake-pack`) сначала собирает неизменяемую Base Pack v2 из извлечённых данных и пишет её в `remake/base/base.json` + байты базовых ассетов в `remake/base/assets/...`; затем применяет Project (явный `project`/`projectPath`, `--project <path>`, либо дефолтный `remake/project.json`, создаваемый при первом экспорте) и пишет итоговый Remake Pack в `remake/pack.json` + ассеты в `remake/assets/...`.
- `assembleRemakePack` (`services/builder/src/remake-assemble.ts`): проверяет совместимость Project с базой и `resolveProjectPlan` (неразрешённые конфликты — ошибка), применяет слои в каноническом порядке `assets → data → bindings → hooks → overrides → patches → new`: замена/удаление ассетов (с переименованием ссылок), `set/patch/delete` по данным (JSON-ассеты, сущности/таблицы gameplay, сцены/уровни/спрайты/палитры/аудио/функции), overrides/patches открытой логики (TS-замена или unified diff), новые ассеты/сцены/палитры/спрайты/уровни/функции; привязки/хуки возвращаются в отчёте сборки. База и файлы `remake/base/` при этом не изменяются.
- Переизвлечение игры, меняющее `contentHash` базы, автоматически перебазирует сохранённый дефолтный `project.json` (слои сохраняются); явный несовместимый проект отклоняется с требованием перебазирования. `buildRemakeWeb` пробрасывает `project`/`projectPath`, а `build.json` дополнительно содержит `base { file, contentHash, sha256 }` и `project { contentHash, sha256, source, layers, appliedChanges, skippedChanges }`.
- Тесты: `tests/base-project-assembly.test.ts` (сборка без проекта, `assets.replace`, `data` по gameplay/сцене, overrides/patches/new, конфликты и несовместимость), `tests/base-project-export.test.ts` (экспорт Base Pack + Project, правка через `StudioProjectSession`, `projectPath`, автоперебазирование).

### 🧷 SDK v0 и хуки моделей (Этап 8.6)

- `packages/contracts/src/mods.ts`: белый список точек хуков `MOD_HOOK_REGISTRY`/`MOD_HOOK_POINTS` — `input:before`, `frame:before`, `frame:after`, `entity:spawn`, `entity:damage:before/after`, `entity:defeated`, `phase:enter` (допустимые виды `before`/`after`; `replace` в SDK v0 запрещён), схемы `remakeModHookSchema` (`handler` или `asset`) и `remakeModsSchema`; в `RemakePack` добавлена необязательная секция `mods?: { hooks, warnings }` (уникальные `id`, `asset` должен быть в `assets[]`).
- `packages/sdk/src/mod-host.ts` (`@ai-gen-reverser/sdk`): `createModHost({ pack, assets?, handlers? })` → `RemakeModHost`:
  - **сущности:** `entities.all()/get()/player()/byFaction()/count()` возвращают замороженные копии снимков (`GameHookEntitySnapshot`: faction, x/y, hp/maxHp, speed, stats…);
  - **события:** `events.on(type | "*", listener)` с типами `music/sfx/phase/victory/defeat/shot/entityDefeated`, `state` в контексте заморожен; ошибки слушателей ловятся, слушатель отключается;
  - **ассеты:** `assets.list()/has()/info()/resolve()` (метаданные пака + URL из хранилища сборки);
  - **хуки:** `registerHook`/`validateModHookRegistration` проверяют `id` (стабильный), `name`, `point` (белый список), `kind` (только разрешённый для точки), `targetId`, функцию-обработчик; дубликаты/не-функции/лимиты и регистрация во время dispatch отклоняются `ModSdkError`; порядок вызовов детерминирован; ошибка обработчика записывается в `errors/warnings`, отключает только его; хуки из `pack.mods.hooks` автозагружаются по скомпилированной карте `handlers`, неподдерживаемые/без обработчика дают warning и пропускаются.
- Runtime: `packages/runtime/src/remake/game-hooks.ts` описывает снимки, payload'ы и `GameHookDispatcher`; `GameRuntime(definition, { hooks })` вызывает `dispatch` в объявленных точках и `emitEvents` после `boot`/`returnToTitle`/`startMission`/`step`; управляемые мутации хуков (`setInputMask`, `updateEntity` с валидацией полей/статов/границ, `setEntityStat`, `setVariable`, `setAmount`) не дают произвольного доступа к внутренностям движка. `main.ts` создаёт хост через `virtual:remake-mods`, передаёт его `GameRuntime`, вызывает `bindRuntime(game)`, печатает предупреждения и отдаёт `__remakeDebug.getModsState()`.
- Сборка: `assembleRemakePack` переносит применённые hooks (Base Pack + Project) в `pack.mods.hooks`; `createRemakeModsVitePlugin` (`services/builder/src/remake-mods-bundle.ts`, резолв SDK через зависимость `builder → @ai-gen-reverser/sdk`) генерирует `virtual:remake-mods` (импорт `createModHost` из SDK) и компилирует каждый `handler`/`asset` в отдельный виртуальный TS-модуль `virtual:remake-hook-<n>` (поддержка модуля с `export`, голой функции/стрелки и скрипта с функцией-обработчиком) — в бандл попадает только скомпилированный код, без `eval` (совместимо с CSP `script-src 'self'`). Плагин подключён в `buildRemakeWeb`, `scripts/build-web.mjs` и headless-хелпере. Код хука — доверенный код проекта (исполняется с правами страницы, песочницы нет); белый список/валидация ограничивают только API движка.
- T1 и тесты: `tests/sdk-v0.test.ts` — API сущностей/событий/ассетов, валидация/изоляция/порядок хуков, все точки хуков и мутации, автозагрузка `pack.mods` с warning, а также headless-прогон Base Pack + Project со слоями `assets` (замена заглавного PNG), `data` (статы gameplay) и `hooks` (`frame:before`): неизменённое (база/отключённый слой) совпадает с эталонной трассой/скриншотами (`SYNTHETIC_REMAKE_GOLDEN`), слои меняют трассу/события/скриншот title, `modsState` показывает вызовы хука без ошибок, повторный прогон детерминирован, внешних запросов нет.

### 🧪 Headless-эталон (Этап 9.1, dev-only)

Проверенный внешний эмулятор подключён как dev-инструмент в `services/extractor/src/oracle/` и **не входит в продукт** (нет в Runtime, Remake Pack, Base Pack и браузерной сборке):

- **Движок и пин:** Genesis Plus GX (libretro core в WASM) через внешний dev-пакет `romdev-core-gpgx@0.15.3`, устанавливаемый в gitignored `workspace/oracle/` командой `npm run oracle:install` (не входит в `package.json`/`package-lock.json`/Docker-образ/CI-установку/продукт); зафиксированы версия пакета + integrity, SHA-256 `wasm`/JS-glue, upstream commit и отчёт ядра (`Genesis Plus GX v1.7.4 162c343`, libretro API 1) — любое расхождение даёт `OraclePinError` до запуска ROM (`oracle-spec.ts`).
- **Лицензия:** Genesis Plus GX license — некоммерческая; поэтому оракул внешний dev-инструмент: код-обёртка только в `services/extractor/src/oracle/`, импорт динамический, а `tests/boundaries.test.ts` запрещает пакет в зависимостях/локе и его импорт в Contracts/Runtime/SDK/Studio/Builder. Для коммерческого продукта оракул нужно исключить/заменить, не меняя границы сервисов.
- **Запуск:** `runOracle({ rom, frames, input?, capturePngFrames?, snapshotFrames?, includeMemoryData?, includeAudioWav? })` создаёт свежий WASM-модуль, прогоняет кадры фиксированным шагом и возвращает детерминированные SHA-256 кадров (RGBA8), PNG (base64), снимки RAM/VRAM (`RETRO_MEMORY_*`) и `retro_serialize`-state (hashes/размеры, байты — по запросу), SHA-256 PCM-аудио и WAV. Ввод — скрипт кнопок RetroPad по кадрам (`{ schemaVersion: 1, events: [{ frame, buttons }] }`).
- **CLI:** `node dist/index.js oracle --status` (пин/лицензия/установленный пакет, `Pin: ok` или код 1), `node dist/index.js oracle <rom> [frames] [--capture a,b] [--snapshot a,b] [--memory] [--wav] [--trace] [--output extracted/...json] [--input script.json]`; ROM/вход только из `workspace/`, вывод только в `workspace/extracted/`. `--trace` (Этап 9.5) добавляет `hardwareTrace` — VRAM-дельты, PCM-чанки кадров, ввод RetroPad и снимки RAM в едином формате `HardwareTrace`.
- **Тесты:** `tests/oracle.test.ts` — пин/расхождения, валидация ввода, конвертация RGB565/XRGB8888/0RGB1555, детерминизм двух запусков, PNG/WAV/снимки памяти с base64 и без, влияние ввода на RAM, `OracleUnavailableError` при недоступном/неверном `ORACLE_PACKAGE_PATH`, CLI smoke, локальный `skipIf`-прогон Dune (64 кадра, 320×224, звук). Документация — `knowledge/oracle.md`; без установленного оракула интеграционные тесты скипаются.

### 🔍 Анализ ROM (реализовано)

- Парсинг заголовка Sega ROM (название, copyright, контрольная сумма, адреса ROM/RAM, region)
- Валидация чексуммы и предупреждения о некорректном заголовке
- Генерация детерминированного Markdown-отчёта (`workspace/extracted/<game>/header.md`)
- Сохранение `RomInfo` в общем контексте для следующих агентов

### 🎨 Извлечение графики (реализовано, Этап 3)

- Декодирование 4bpp тайлов Genesis 8×8 (2 пикселя/байт) через `TileDecoderTool`
- Извлечение палитр CRAM (BGR 4-bit → RGB 8-bit) в `palette.json` через `PaletteExtractorTool`
- Декодер LZSS-потоков и списков чанков Dune для тайлов и plane-слоёв
- Дополнительные форматы сжатия (реализовано, Этап 6): Kosinski (`kosinski`, LZSS с 16-битными дескрипторами LSB-first), Nemesis (`nemesis`, 4bpp тайлы с префиксным деревом, inline-RLE и XOR-режимом) и Enigma (`enigma`, словарное сжатие 16-битных big-endian слов); детали и ограничения — `knowledge/compression-algorithms.md`
- Детерминированный рендер сцены `viewport` в PNG через `pngjs` (флипы, палитровые линии, прозрачность, `offsetX/offsetY`, `tileBase` для tilemap с ненулевой базой индексов: при `tileBase` пустые/внеплоскостные ячейки прозрачны, индекс ниже базы — ошибка конфига)
- `AssetHunterAgent`: поиск ресурсов по `games-configs` или LLM (в LLM-ветке — анализ точки входа через r2, первые 500 инструкций), пайплайн `inspect` → `extract-graphics` → `title_screen.png` + `palette.json`

### 🎵 Извлечение звуков (Этапы 4.1–4.3)

- Детекция звукового драйвера (GEMS, SMPS, custom) по Z80-образу в ROM: `SoundDriverDetectorTool`, `extract-sounds` → `workspace/extracted/<game>/sounds/driver.json` (реализовано, 4.1)
- Поиск Z80-образа драйвера по классической сигнатуре `DI; IM 1; LD SP; JP` (усечённый пролог `DI...DI; LD SP` без `IM 1/JP` допускается только для Kosinski-сжатых образов при наличии портов/ASCII-тега) и 68k-копировщику в Z80 RAM (`0xA00000–0xA01FFF`), 68k-паттерны `LEA abs.L/(d16,PC)/(xxx).W` и `MOVEA.L/W #imm`; поддерживается Kosinski-сжатый драйвер (`sounds.z80Driver.compression: "kosinski"`, в `driver.json`: `image.size` — размер Z80-образа, `image.romSize` — байт потока в ROM, `image.compression`, `image.sizeSource`); подсказка из `sounds.z80Driver`/`soundDriver` конфига игры участвует в ранжировании кандидатов, а при конфликте со структурой ROM отдаётся структурное семейство с `confidence: "low"` и `hintConflict: true`
- Парсинг музыкальных банков Dune GEMS-формата: таблица песен → заголовок треков → поток событий (ноты/инструменты/темп/циклы/gate+delay VLQ, относительные и условные переходы) — реализовано, 4.2 (`services/extractor/src/core/midi.ts`)
- Конвертация в стандартный MIDI (SMF format 1, PPQ 480, темповая карта, program change, velocity, note on/off): `MidiConverterTool`, `extract-midi` → `workspace/extracted/<game>/sounds/<track>.mid`; для Dune — `main_theme.mid` (реализовано, 4.2)
- `SoundHunterAgent` (`AssetHunterAgent.huntSounds`): детерминированное извлечение всех треков `sounds.music` (или одного по ключу) и LLM-поиск банка/трека при отсутствии конфига — реализовано, 4.3
- Поддержка музыкальных банков других игр и 60Hz effect-clock треков (`0x6d`) — planned/ограничение; патчи YM2612 (FM-регистры) в MIDI не разворачиваются (индекс инструмента → program change)

### 🧠 Анализ игровой логики (Этап 5)

- Дизассемблирование функции Motorola 68000 через `radare2` (`DisassemblerTool`, `analyze-function <rom> <address> [instructionCount] [outputPath]`) — реализовано, 5.1
- Детерминированный перевод M68k → TypeScript (`services/extractor/src/core/m68k.ts`, `LogicConverterTool`): валидный TS-модуль с `M68kMemory`, регистрами, флагами и state machine по адресам инструкций (ветви/вызовы/циклы сохраняются); неподдерживаемые инструкции помечаются `// TODO(unsupported)` с предупреждениями — реализовано, 5.1
- `LogicAnalyzerAgent` + `TeamLeadAgent` (`analyze-logic`): ключевые функции из `logic.functions`, LLM-поиска или детерминированного скана сигнатур ROM, осмысленные имена `camelCase` и комментарии `Description`/`Note: Detected signature` — реализовано, 5.2
- Единый пайплайн `full-reverse`: инспекция + графика + звук (драйвер и треки) + логика → `extracted/<game>/manifest.json` и детерминированный `report.md`; ошибки секций отражаются в отчёте, не прерывая остальные — реализовано, 5.3
- Встроенный детерминированный M68k-эмулятор (`services/extractor/src/core/m68k-emulator.ts`, `EmulatorStateTool` / `emulate_m68k`, CLI `emulate`): запуск подмножества 68000 на N инструкций/тактов с адреса (или reset PC), финальные регистры/флаги, trace, записи RAM и логирование I/O-обращений к VDP/контроллерам — реализовано, 6.3; с 9.2 доступен режим полного MC68000 (`exceptionMode: "vector"`, привилегии, векторы исключений, прерывания, trace, address error) (подробности и ограничения — `knowledge/emulator.md`)
- Автоматическое переименование `JSR`-целей и межфункциональный граф вызовов (реализовано, 6.6): `services/extractor/src/core/call-graph.ts` строит узлы/рёбра/`unresolvedTargets`/циклы прямых вызовов между функциями; `callTargets` в `LogicConverterTool` добавляет в TS комментарии `// jsr -> <name> (0x...)` с сохранением семантики; граф попадает в `LogicAnalyzerAgent`/`TeamLeadAgent`/`manifest.logic.callGraph`, секцию `### Call graph` отчёта и сводку CLI. Ограничение: разрешаются только прямые статические цели в пределах известных проанализированных функций (косвенные вызовы/jump-таблицы остаются эвристикой)

### 📦 Инфраструктура

- Полная изоляция в Docker (не засоряет хост)
- Извлечённые данные (производные от лицензированного ROM) хранятся локально в `workspace/extracted/` и не коммитятся в git
- Белый список команд для безопасности
- Масштабируемость на любые GEN игры через конфиги
- RAG-база знаний по архитектуре Genesis (реализовано, Этап 6.2): детерминированный лексический поиск `services/extractor/src/core/knowledge.ts`, инструмент `search_knowledge` в LLM-агентах, автоподстановка релевантных разделов `knowledge/` в промпты, CLI `search-knowledge`
- Веб-интерфейс просмотра извлечённых ассетов (реализовано, Этап 6): локальный HTTP-сервер `node:http` (`services/studio/src/server.ts` + `services/studio/src/pages.ts`), CLI `web [port] [host]` — список игр из `workspace/extracted`, каталог игры с `manifest.json`/`report.md`, превью PNG, палитр свотчами, JSON, Markdown, TS-логики и бинарных файлов, страница MIDI со скачиванием/raw; раздача только внутри `extracted/` с защитой от traversal/symlink и экранированием HTML, без клиентского JS

---

## 🏗️ Архитектура

### Агенты

| Агент                | Статус            | Роль                                                                             |
| -------------------- | ----------------- | -------------------------------------------------------------------------------- |
| `RomInspectorAgent`  | реализован        | Детерминированно парсит заголовок и пишет `header.md`                            |
| `AssetHunterAgent`   | реализован        | Находит и извлекает графику заглавного экрана в PNG/JSON; поддерживает LLM-режим; `huntSounds` для музыки |
| `SoundHunterAgent`   | реализован (4.3)  | Извлекает музыкальные треки по `sounds.music` или ищет банк/трек через LLM        |
| `LogicAnalyzerAgent` | реализован (5.2)  | Планирует и переводит ключевые функции логики в TS с комментариями               |
| `TeamLeadAgent`      | реализован (5.2)  | Итеративно запускает анализ ключевых функций по единому плану                    |
| `FullReverseAgent`   | реализован (5.3)  | Сводит инспекцию, графику, звук и логику в `manifest.json` + `report.md`          |
| `GameplayAnalyzerAgent` | реализован (7.5) | Извлекает сущности/статы/таблицы/начальное состояние в `gameplay.json`          |

### Инструменты (Tools)

| Инструмент                | Статус           | Назначение                                                       |
| ------------------------- | ---------------- | ---------------------------------------------------------------- |
| `RomParserTool`           | реализован       | Парсинг заголовка ROM                                            |
| `DisassemblerTool`        | реализован       | Обёртка над `radare2`                                            |
| `AssetExtractorTool`      | реализован       | Выгрузка сырых байтов                                            |
| `WorkspaceTool`           | реализован       | Файлы: чтение `extracted`/`roms`, запись только в `extracted`    |
| `GitTool`                 | реализован       | Read-only git (`status`/`log`/`diff`); `extracted` не коммитится |
| `CommandTool`             | реализован       | Безопасный запуск CLI                                            |
| `TileDecoderTool`         | реализован       | Декодирование тайлов/plane-слоёв в PNG (Dune LZSS, Kosinski, Nemesis, Enigma) |
| `PaletteExtractorTool`    | реализован       | Извлечение палитры CRAM в JSON                                   |
| `SpriteExtractorTool`     | реализован (7.2) | Спрайты Genesis (SAT/definitions) → PNG-атлас + JSON (frames/animations) |
| `LevelExtractorTool`      | реализован (7.3) | Тайловые уровни (plane-тайлмапы, метатайлы, коллизии, палитровые циклы, HUD/шрифты) → JSON + PNG-превью |
| `SoundDriverDetectorTool` | реализован (4.1) | Определение звукового драйвера (GEMS/SMPS/custom)               |
| `MidiConverterTool`       | реализован (4.2) | Конвертация GEMS-подобных музыкальных банков Dune в MIDI         |
| `LogicConverterTool`      | реализован (5.1) | Детерминированный перевод функции M68k (r2) в TypeScript-модуль  |
| `KnowledgeSearchTool`     | реализован (6.2) | Поиск релевантных разделов в базе знаний `knowledge/` (RAG)       |
| `EmulatorStateTool`       | реализован (6.3/7.5) | Запуск M68k-эмулятора (регистры/trace/покадровый режим/ввод/снимки RAM/трассировка) |
| `DataTableTool`           | реализован (7.5) | Извлечение типизированных таблиц данных ROM (`logic.data.tables`)                |

### Ядро (переиспользовано из `ai-start`)

- `agent.ts` — базовый цикл агента с tool-calling
- `llm-provider.ts` — абстракция над LLM
- `message-bus.ts` — логирование и коммуникация
- `shared-context.ts` — общий контекст между агентами

---

## 🧱 Технологии

- **Runtime:** Node.js 24 + TypeScript
- **AI:** OpenAI API (GPT-4o) и OpenAI-совместимые API через `OPENAI_BASE_URL` (например, Ollama); Claude — planned
- **Реверс-инжиниринг:** Radare2 (дизассемблер M68k)
- **Графика (Этапы 3, 6):** `pngjs` (рендер PNG); детерминированные декодеры Dune LZSS, Kosinski, Nemesis, Enigma в `services/extractor/src/core/gfx.ts`
- **Звук (Этап 4):** детекция драйвера (4.1) и конвертация в MIDI (4.2, детерминированный SMF-writer в `services/extractor/src/core/midi.ts`)
- **Валидация:** `zod` (схемы данных)
- **Structured outputs (Этап 6):** `json_schema` (`response_format`, `strict: false` — optional-поля схем; обязательна последующая zod-валидация) для ответов LLM агентов (`LogicAnalyzerAgent`, `SoundHunterAgent`, `AssetHunterAgent`) с fallback на обычный JSON при неподдержке провайдером; `BaseAgent` не отправляет `response_format` вместе с `tools` (схема запрашивается отдельным финальным вызовом без инструментов)
- **RAG по `knowledge/` (Этап 6.2):** локальный детерминированный BM25-подобный поиск по секциям Markdown (`services/extractor/src/core/knowledge.ts`), инструмент `search_knowledge` и автоподстановка контекста в discovery-промпты LLM-агентов
- **M68k-эмулятор (Этап 6.3):** детерминированное подмножество 68000 в `services/extractor/src/core/m68k-emulator.ts` (ROM + 64KB RAM + логирование I/O, сырые опкоды, регистры/флаги/trace, приближённые такты); инструмент `emulate_m68k` для LLM-ветки `LogicAnalyzerAgent` и CLI `emulate`
- **Изоляция:** Docker + docker-compose
- **История:** Git (только код и конфиги; извлечённые данные не версионируются)

---

## 🚀 Быстрый старт

### Коротко: запустить игру в браузере через менеджер

Нужны всего три шага (Node.js 22+ или Docker):

```bash
# 1. Распаковать игру одной командой (ROM лежит в workspace/roms/<game>/)
node dist/index.js extract-all "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen"

# 2. Собрать браузерный ремейк игры
node dist/index.js build-remake dune

# 3. Запустить менеджер распакованных игр
node dist/index.js web
```

Открыть `http://127.0.0.1:3000` → карточка игры → **«Ремейк»**. Ремейк откроется по адресу `/remake/<game>/`.

Можно объединить шаги 2–3: `node dist/index.js build-remake dune --serve` — команда соберёт ремейк и сразу напечатает ссылку на предпросмотр через менеджер.

В Docker:

```bash
docker-compose build
docker-compose run --rm ai-reverser extract-all "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen"
docker-compose run --rm ai-reverser build-remake dune
docker-compose run --rm -p 3000:3000 ai-reverser web 3000 0.0.0.0
```

Подробный список команд: `node dist/index.js help` (основные) и `node dist/index.js help --advanced` (все).

### 1. Клонирование и настройка

```bash
git clone https://github.com/89-serg-89/ai-gen-reverser.git
cd ai-gen-reverser
cp .env.example .env
# Заполни OPENAI_API_KEY (или другую LLM) в .env
```

### 2. Положи ROM в workspace

```bash
mkdir -p workspace/roms/dune
cp /path/to/Dune.gen "workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen"
```

### 3. Запуск в Docker

```bash
# Пересобрать образ (обязательно после обновления кода)
docker-compose build

# Инспекция ROM (создаёт workspace/extracted/dune/header.md; LLM не требуется)
docker-compose run --rm ai-reverser inspect "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen"

# Извлечение графики заглавного экрана (для Dune использует games-configs/dune.json; LLM не требуется)
docker-compose run --rm ai-reverser extract-graphics "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen"

# Палитра из конфига игры (graphics.titleScreen.paletteSegments; для Dune — все 4 линии)
docker-compose run --rm ai-reverser extract-palette "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen"

# Точечное извлечение одной палитры по сырому смещению в ROM (0x0A6D98 — палитра 0 Dune)
docker-compose run --rm ai-reverser extract-palette "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" 0x0A6D98 16

# Детекция звукового драйвера (Этап 4.1; для Dune — GEMS Z80-образ 0x2952, 6282 байт)
docker-compose run --rm ai-reverser extract-sounds "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen"

# MIDI главной темы (Этап 4.2; bank 0x0CF970, song 0 из sounds.music.mainTheme)
docker-compose run --rm ai-reverser extract-midi "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen"

# Все треки sounds.music через SoundHunterAgent (Этап 4.3; без конфига — LLM-поиск)
docker-compose run --rm ai-reverser extract-music "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen"

# Звук ремейка (Этап 7.4): FM/PSG/PCM-патчи + музыка + SFX/60Hz → sound_bank.json и WAV
docker-compose run --rm ai-reverser extract-audio "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen"

# Детерминированный M68k → TypeScript для функции (Этап 5.1; 50 инструкций с 0x4000)
docker-compose run --rm ai-reverser analyze-function "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" 0x4000 50

# Ключевые функции логики через TeamLead + LogicAnalyzerAgent (Этап 5.2; для Dune — logic.functions из конфига)
docker-compose run --rm ai-reverser analyze-logic "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen"

# Полный пайплайн: графика + звук + логика → report.md и manifest.json (Этап 5.3)
docker-compose run --rm ai-reverser full-reverse "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen"

# ВСЯ распаковка одной командой: full-reverse + спрайты graphics.sprites + уровни levels + экспорт Remake Pack
docker-compose run --rm ai-reverser extract-all "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen"

# Поиск по базе знаний knowledge/ (Этап 6.2; RAG, без LLM и ROM)
docker-compose run --rm ai-reverser search-knowledge GEMS music bank

# Запуск M68k-эмулятора на N инструкций (Этап 6.3; без LLM; по умолчанию reset PC, 1000 шагов)
docker-compose run --rm ai-reverser emulate "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" 0x4000 200

# Веб-интерфейс просмотра извлечённых ассетов (без ROM и LLM; локально http://127.0.0.1:3000)
docker-compose run --rm -p 3000:3000 ai-reverser web 3000 0.0.0.0

# Спрайты из graphics.sprites конфига в PNG-атлас + JSON (Этап 7.2)
docker-compose run --rm ai-reverser extract-sprites "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen"

# Тайловые уровни из levels конфига в JSON + PNG-превью (Этап 7.3; если секция levels задана)
docker-compose run --rm ai-reverser extract-levels "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen"

# Remake Pack из уже извлечённых ассетов (Этап 7.1; после full-reverse; ROM/LLM не нужны)
docker-compose run --rm ai-reverser remake dune

# Публикационная сборка: пак + статический рантайм extracted/dune/remake/web/ (Этап 7.8)
docker-compose run --rm ai-reverser build-remake dune
# Экспорт только пака (алиас remake)
docker-compose run --rm ai-reverser export-remake-pack dune

# Статическая сборка браузерного рантайма на хосте (dist/web/index.html с заглавным экраном Dune)
npm run build:web

# Вторая команда: собрать браузерный рантайм и открыть его в браузере (по умолчанию — единственная извлечённая игра)
npm run play
# или явно игру / без открытия браузера:
npm run play -- dune
node dist/index.js play dune --no-open
```

### 4. Результаты

Все извлечённые данные попадают в workspace/extracted/<game>/ (каталог в `.gitignore` — производные от лицензированного ROM ассеты не коммитятся)

```raw
workspace/extracted/dune/
├── header.md # Отчёт инспектора
├── report.md # Единый отчёт полного реверса (Этап 5.3)
├── manifest.json # Машиночитаемый индекс ассетов и статусов секций (Этап 5.3)
├── graphics/
│   ├── title_screen.png # Заглавный экран
│   ├── palette.json # Палитра
│   └── sprites/ # Этап 7.2: <name>.png + <name>.json (спрайт-атласы)
├── levels/ # Этап 7.3: <name>.json (тайлы/слои/коллизии/циклы/HUD) + <name>.png превью
├── sounds/
│   ├── driver.json # Отчёт детекции звукового драйвера (Этап 4.1)
│   └── main_theme.mid # MIDI главной темы (Этап 4.2)
├── logic/
│   ├── sub_4000.ts # Детерминированный TypeScript-перевод функции (Этап 5.1)
│   ├── main_entry.ts # Ключевые функции из analyze-logic / full-reverse (Этап 5.2–5.3)
│   ├── program.json # Этап 7.5: исполняемая модель логики (окна кода функций/codeHex)
│   └── data_tables.json # Этап 7.5: таблицы данных из logic.data.tables (DataTableTool)
├── gameplay/
│   └── gameplay.json # Этап 7.5: сущности/статы/таблицы/начальное состояние/entry points
└── remake/ # Этап 7.1: Remake Pack
    ├── pack.json # Версионируемый контракт данных ремейка (zod-схема)
    ├── assets/ # Копии ассетов для рантайма (graphics/sounds/logic/gameplay)
    └── web/ # Этап 7.8: публикационная статическая сборка (index.html, runtime.js, build.json)
```

### 📚 База знаний

В папке `knowledge/` хранится документация для агентов; RAG-поиск по ней (`services/extractor/src/core/knowledge.ts`, `search_knowledge`, CLI `search-knowledge`) реализован на Этапе 6.2:

- `m68k-instructions.md` — справочник по ассемблеру Motorola 68000 (реализовано)
- `m68k-to-ts.md` — соглашения детерминированного перевода M68k → TypeScript, поддерживаемые инструкции/шаблоны и ограничения (реализовано, Этап 5.1)
- `logic-patterns.md` — шаблоны игровой логики Genesis, сигнатуры `services/extractor/src/core/logic.ts`, формат `logic.functions`, LLM-контракт `LogicAnalyzerAgent` и `TeamLeadAgent` (реализовано, Этапы 5.2–5.3)
- `genesis-memory-map.md` — карта памяти Sega Genesis (реализовано)
- `vdp-registers.md` — регистры видеочипа VDP: SAT/спрайты, палитровые линии, формат спрайт-атласа, конфиг `graphics.sprites`, тайлмапы/скролл/параллакс, палитровые циклы, HUD/шрифты, карты коллизий и формат уровня (реализовано, Этапы 7.2–7.3)
- `vdp-assets.md` — извлечение графики/спрайтов/анимаций/уровней/сцен из VDP-трасс без декодеров сжатия: реконструкция `HardwareTrace`, отчёт `vdp-assets` v1, CLI `extract-vdp-assets`, ограничения эвристик (реализовано, Этап 10.2)
- `data-map.md` — таблицы данных/ASCII-тексты/правила из закономерностей чтения памяти: статические ссылки/индексные обращения `code-map` + трасса чтений ROM `runM68kEmulator`, отчёт `data-map` v1, CLI `data-map`, evidence/confidence и ограничения (реализовано, Этап 10.3)
- `compression-algorithms.md` — алгоритмы сжатия Kosinski, Nemesis, Enigma: форматы потоков, конфигурация `graphics.titleScreen`, ограничения декодеров (реализовано, Этап 6)
- `sound-drivers.md` — форматы GEMS, SMPS, Z80, детекция драйвера, формат музыкальных банков/треков Dune для MIDI и SoundHunterAgent (реализовано, Этапы 4.1–4.3)
- `emulator.md` — M68k-эмулятор для валидации гипотез: запуск, адресное пространство, результат, поддерживаемые инструкции, ограничения и типовые сценарии (реализовано, Этап 6.3)

### 🎮 Примеры использования

#### Реализовано: `inspect`

```bash
npm run build
node dist/index.js inspect "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen"
```

Результат: `workspace/extracted/dune/header.md` (детерминированный Markdown из `RomInfo`), плюс `RomInfo`/`gameConfig` сохраняются в общем контексте.

#### Реализовано (Этап 3): `extract-graphics` и `extract-palette`

```bash
# Пайплайн: RomInspectorAgent → AssetHunterAgent → PaletteExtractorTool + TileDecoderTool
node dist/index.js extract-graphics "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen"

# Палитра из конфига игры (segments из graphics.titleScreen.paletteSegments, без адреса)
node dist/index.js extract-palette "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen"

# Палитра напрямую (смещение в ROM, число цветов) — Dune, палитра 0
node dist/index.js extract-palette "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" 0x0A6D98 16
```

Форматы вызова `extract-palette`:
`node dist/index.js extract-palette <rom-path> [address colorCount] [outputPath]` — при указании `address` используется точечный режим; без него — `graphics.titleScreen.paletteSegments` из `workspace/games-configs/<game>.json` (поддерживаются `paletteCount` или `colorCount` в сегменте, но не оба одновременно).

Результат: `workspace/extracted/dune/graphics/title_screen.png` (320×224) и `workspace/extracted/dune/graphics/palette.json`.

#### Реализовано (Этап 4.1): `extract-sounds`

```bash
node dist/index.js extract-sounds "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen"
```

Результат: `workspace/extracted/dune/sounds/driver.json` — определение драйвера (`GEMS`), смещение и размер Z80-образа в ROM, точка входа/SP, доказательства и список кандидатов. Для Dune: `0x002952`, 6282 байт, entry `0x08C3`, SP `0x1B20`, уверенность `high` (подтверждено конфигом и структурой ROM). Для Kosinski-сжатого драйвера (Sonic 1: `0x072E7C`, SMPS DAC-драйвер) `image.size` — размер распакованного Z80-образа, `image.romSize` — длина сжатого потока в ROM, `image.compression: "kosinski"`, `image.sizeSource: "decoder"`; CLI печатает `kosinski compressed N bytes in ROM`. Без `sounds.z80Driver` в конфиге инструмент ищет драйвер авто-детекцией.

#### Реализовано (Этап 4.2): `extract-midi`

```bash
# MIDI главной темы Dune (sounds.music.mainTheme из games-configs/dune.json)
node dist/index.js extract-midi "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen"

# Другой трек из sounds.music и/или явный путь вывода (внутри workspace/extracted)
node dist/index.js extract-midi "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" mainTheme extracted/dune/sounds/custom.mid
```

Формат вызова: `extract-midi <rom-path> [track-name] [output-path]`. Ключ трека ищется в `sounds.music.<track-name>` конфига игры (`{ title?, bankAddress, songId, durationTicks? }`); по умолчанию `mainTheme` → `extracted/<game>/sounds/main_theme.mid`. Для Dune: банк `0x0CF970`, `songId: 0`, 3072 тика → 6 MIDI-треков, 1026 нот, 9 темповых событий, ~75.43 с. Темп драйвера (`0x68`) переводится в темповую карту MIDI (PPQ 480, 20 MIDI-тиков на тик драйвера), громкость/инструменты/циклы учитываются. Однотрековые 60Hz effect-clock треки (`0x6d`) не поддерживаются и отклоняются; YM2612-патчи не разворачиваются (индекс инструмента → program change). Формат и ограничения — в `knowledge/sound-drivers.md`.

#### Реализовано (Этап 4.3): `extract-music` / `SoundHunterAgent`

```bash
# Все треки из sounds.music конфига игры (детерминированно, без LLM)
node dist/index.js extract-music "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen"

# Только один трек по ключу sounds.music.<track-name>
node dist/index.js extract-music "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" mainTheme
```

`SoundHunterAgent` (и `AssetHunterAgent.huntSounds`) при наличии `sounds.music` в `workspace/games-configs/<game>.json` валидирует его zod-схемой, конвертирует все треки (или указанный `trackKey`) в `extracted/<game>/sounds/<snake_case>.mid` и регистрирует ассеты `type: "sound"` в общем контексте; при ошибке на любом треке частичные файлы не остаются. Если `sounds.music` не задан, а LLM настроен, агент запускает `BaseAgent` с `SOUND_HUNTER_SYSTEM_PROMPT` (инструменты r2/байты/детектор драйвера/конвертер MIDI), валидирует JSON-ответ zod-схемой, реальным парсингом и проверкой содержательности песни (до 2 попыток с feedback) и извлекает найденные треки. Без конфига и LLM — понятная ошибка с подсказкой добавить `sounds.music` или `OPENAI_API_KEY`.

#### Реализовано (Этап 5.1): `analyze-function`

```bash
node dist/index.js analyze-function "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" 0x4000 50
```

Формат вызова: `analyze-function <rom-path> <address> [instructionCount] [output-path]`. Адрес задаётся hex-строкой (`0x4000`) или числом; `instructionCount` — от 1 до 1000 (по умолчанию 100); `output-path` — только внутри `workspace/extracted/`. Команда запускает `RomInspectorAgent` (определяет `<game>`), дизассемблирует функцию через `radare2` (`DisassemblerTool`) и детерминированно переводит её в валидный TS-модуль (`services/extractor/src/core/m68k.ts`, `LogicConverterTool`). Результат: `workspace/extracted/<game>/logic/sub_<addr>.ts` (для примера — `workspace/extracted/dune/logic/sub_4000.ts`). Неподдерживаемые инструкции не роняют конвертацию: в коде остаётся `// TODO(unsupported): ...`, а CLI печатает список предупреждений. Соглашения и ограничения — в `knowledge/m68k-to-ts.md`.

#### Реализовано (Этап 6.3): `emulate`

```bash
# Выполнить до 200 инструкций с адреса 0x4000 через встроенный M68k-эмулятор
node dist/index.js emulate "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" 0x4000 200

# С сохранением JSON-состояния (внутри workspace/extracted/)
node dist/index.js emulate "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" 0x4000 200 extracted/dune/logic/emulator_state.json
```

Формат вызова: `emulate <rom-path> [address] [maxSteps] [output-path]`. Без `address` старт берётся из reset PC (вектор `0x4`), `maxSteps` по умолчанию 1000 (до 100000). Эмулятор выполняет подмножество инструкций Motorola 68000 из сырых байт ROM, отдаёт финальные регистры/флаги, `stopReason` (`returned`, `step-limit`, `cycle-limit`, `unsupported-opcode` и др.), последние инструкции (`trace`), записи в RAM и агрегированные I/O-обращения к VDP/контроллерам (`ioReads`/`ioWrites`). Исторически (6.3) I/O-чтения возвращали 0, а VDP/Z80/прерывания не моделировались; с 9.2 доступен режим полного MC68000 с прерываниями, с 9.3 VDP-порты `0xC00000..0xC0001F` обслуживаются `GenesisVdp`, а с 9.4 работают Z80/YM2612/SN76489/DAC и handshake 68k↔Z80 (захват PCM — `captureAudio`/`render-audio`); такты приближённые. Инструмент `emulate_m68k` доступен LLM-ветке `LogicAnalyzerAgent` (без `outputPath`). Детали и ограничения — в `knowledge/emulator.md`.

#### Реализовано (Этап 9.3): VDP, `render-vdp`

```bash
# Прогнать ROM на 60 кадрах и сохранить кадр 59 PNG в workspace/extracted/
node dist/index.js render-vdp "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" 60 extracted/dune/vdp/frame_59.png

# PAL-регион и только сводка VDP без сохранения файла
node dist/index.js render-vdp "./workspace/roms/sonic/Sonic The Hedgehog (USA, Europe).gen" 30 --region pal
```

`render-vdp <rom> [frames] [output-path] [--region ntsc|pal]` прогоняет ROM через M68k-эмулятор с VDP (`runM68kEmulator({ vdpRegion, maxFrames: frames, captureVdpFrames: [frames-1] })`) и печатает сводку: регион/разрешение/display/статус, кадр/строка/такты/H/V, DMA (transfers/fills/copies/words), счётчики VBlank/HBlank; `output-path` (только внутри `workspace/extracted/`, `.png`) сохраняет растеризованный кадр. VDP-ядро (`services/extractor/src/core/vdp.ts`) покрыто `tests/vdp.test.ts`; ограничения 9.3 (приближённые такты/HV-тайминг) — в `knowledge/emulator.md`.

#### Реализовано (Этап 9.4): звук Z80/YM2612/SN76489/DAC, `render-audio`

```bash
# Прогнать ROM на 120 кадрах и сохранить захваченный PCM WAV в workspace/extracted/
node dist/index.js render-audio "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" 120 extracted/dune/audio/first_120.wav

# Только сводка, другая частота захвата и PAL-тайминг
node dist/index.js render-audio "./workspace/roms/sonic/Sonic The Hedgehog (USA, Europe).gen" 60 --sample-rate 22050 --region pal
```

Этап 9.4 добавляет детерминированный Z80 (`services/extractor/src/core/z80.ts`), регистровую sample-based модель YM2612 с DAC (`ym2612.ts`), SN76489 PSG (`sn76489.ts`) и звуковую подсистему Genesis (`genesis-sound.ts`): 8 КБ Z80 RAM, банковое ROM-окно, handshake 68k↔Z80 (`A11100` bus request, `A11200` reset, окно `A00000`/bank/YM доступны 68k только при `busGranted`), порты YM2612 `A04000..3` и PSG `C00011`, memory-mapped/I/O доступ Z80, VDP IRQ → Z80 INT, stereo PCM 44.1 кГц с AC high-pass (~14 Гц). `runM68kEmulator`/`emulate_m68k` получили `captureAudio`, `audioSampleRate`, `includeSoundMemory` и поля результата `sound`/`audio`/`soundMemory`. `render-audio <rom> [frames] [output-path] [--region ntsc|pal] [--sample-rate hz]` сохраняет WAV только внутри `workspace/extracted/`. Тесты `tests/sound-hardware.test.ts` (16 тестов) включают локальную `skipIf`-сверку PCM с headless-эталоном (PSG, Z80 handshake + memory-mapped PSG, DAC YM2612); ограничения (sample-based, без SSG-EG/CH3 special mode, приближённые такты; PCM-синтез только при `captureAudio=true`) — в `knowledge/emulator.md`.

#### Реализовано (Этап 9.5): формат `HardwareTrace`, `hardware-trace`

```bash
# Собрать HardwareTrace встроенным эмулятором и сохранить в workspace/extracted/
node dist/index.js hardware-trace "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" 60 extracted/dune/hardware-trace.json \
  --region ntsc --snapshot 0,59 --vdp-data

# Трасса оракула в том же формате
node dist/index.js oracle "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" 60 --trace --output extracted/dune/oracle-trace.json
```

`services/extractor/src/core/hardware-trace.ts` — версионируемый формат трассы железа (`schemaVersion: 1`, `format: "hardware-trace"`, zod): `source`, `rom`, `config`, `input` (изменения состояния портов/RetroPad), `vdpDeltas` (регистры/видеорежим, приращения DMA/прерываний, VRAM-дифф диапазонами `offset/length/dataBase64?`, CRAM/VSRAM), `soundDeltas` (изменённые поля Z80/YM2612/PSG + PCM-чанк кадра с SHA-256), `ramSnapshots` (SHA-256 + опциональный base64 64 КБ RAM), `codeCoverage` (`entries[{address,hits}]`, `totalInstructions`, `truncated`), `warnings`. Валидация — `validateHardwareTrace`/`parseHardwareTrace`/`parseHardwareTraceJson`/`stringifyHardwareTrace`; `diffByteArrays` считает детерминированный diff VRAM. Коллектор `HardwareTraceCollector` интегрирован в `runM68kEmulator` (`hardwareTrace: true | { ramSnapshots?, includeRamData?, includeVdpDeltaData?, maxCoverageAddresses?, maxVdpDeltaRanges? }`), `EmulatorStateTool`/`emulate_m68k` (`hardwareTrace: true`) и `runOracle` (`captureHardwareTrace`); у оракула доступны VRAM-дельты, PCM-чанки, ввод и RAM-снимки (регистры VDP/Z80/YM/PSG и покрытие кода libretro не отдаёт). Формат и ограничения — в `knowledge/hardware-trace.md`; тесты — `tests/hardware-trace.test.ts`.

#### Реализовано (Этап 9.6): дифференциальный стенд «наш эмулятор vs эталон», `diff-bench`

```bash
# Сравнить 60 кадров Dune с Genesis Plus GX: кадры, RAM-снимки, PCM-diff, кэш эталонной трассы
node dist/index.js diff-bench "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" 60 \
  --snapshot 0,59 --output extracted/dune/diff-bench.json

# С RetroPad-скриптом ввода, без кэша
node dist/index.js diff-bench "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen" 120 \
  --input workspace/scripts/input.json --no-cache --output extracted/dune/diff-bench-120.json
```

`services/extractor/src/oracle/differential-bench.ts` (`runDifferentialBench`, zod-схема `differential-bench` v1, `validateDifferentialReport`/`parseDifferentialReport*`) прогоняет ROM через оракул (с локальным кэшем эталонной трассы) и `runM68kEmulator` (`exceptionMode: "vector"`, `maxFrames`, `captureVdpFrames`, снимки RAM на `oracleFrame+1`, `captureAudio`, `hardwareTrace` для покадровых PCM-хешей) и формирует отчёт: `frames { requested, compared, matched, firstDivergence, entries[] }` (SHA-256 RGBA-кадров, первый расходящийся кадр), `ram { snapshots[{ frame, status, oracle/emulator { size, sha256 }, sizeMatch, differingBytes, firstDifference, ranges[{offset,length}], rangesTruncated }], firstDivergentFrame, totalDifferingBytes }`, `audio { oracle/emulator { sampleRate, channels, frames, bytes, sha256 }, equal, firstDivergingFrame, frames[] (покадровые pcmFrames/pcmSha256), pcm { comparedFrames, differingSampleFrames, firstDifferingSample, maxAbsDelta, meanAbsDelta, rmsOracle/rmsEmulator/rmsDelta, peakOracle/peakEmulator, alignment { bestLagSamples, correlation, ... } } }`, `cache { enabled, hit, written, key, file? }`, `emulator { stopReason, frames, steps, cycles }`, `warnings`. `diffAudioPcm` ищет лучший лаг оракула относительно эмулятора в окне ±`maxLagSamples` (2048 стерео-сэмплов) на участке до 4096 сэмплов от первого ненулевого сигнала и считает метрики на выровненном пересечении. Чистые `compareFrameDigests`/`diffRamBytes`/`diffAudioPcm` покрыты `tests/differential-bench.test.ts`.

Эталонные трассы кэшируются локально в gitignored `workspace/traces/oracle-cache/<sha256>.json` (формат `oracle-trace-cache` v1: `cacheKey`, `request { romSha256, frames, input, snapshotFrames }`, `result { oracle, rom, frames.digests, snapshots с base64, audio.pcmBase64+sha256, soundFrames }`); ключ включает пин `ORACLE_SPEC`, ROM, кадры, нормализованный ввод и снимки; файл валидируется zod + пересчётом base64↔size↔SHA-256, сверкой `result.oracle` с пином `ORACLE_SPEC`, пишется атомарно; битый/несовпавший — warning и перезапись; `--no-cache`/`useCache:false` отключает кэш, но `--cache-dir`/`cacheDir` всё равно валидируется; каталог и файл кэша проверяются на symlink-escape (относительный `--cache-dir`: от корня workspace `traces/...` или от cwd `workspace/traces/...`, если попадает в `workspace/traces/`). Отчёт-схема дополнительно проверяет кросс-полевые инварианты (`compared`/`matched`/`firstDivergence`, `ram.snapshots`↔`config.snapshotFrames`, `ram.firstDivergentFrame`/`totalDifferingBytes`, `audio.firstDivergingFrame`/`equal`, `cache.hit`/`written`/`enabled`). `maxSteps` по умолчанию `min(50_000_000, max(1_000_000, frames * 200_000))`, `--max-steps` ограничен 1..50000000; статус отсутствующего снимка RAM — `missing-emulator`; нулевой промежуточный PCM-чанк эмулятора сохраняет позицию логического кадра. Ввод RetroPad маппится в активный-low байт 3-кнопочного контроллера (`up/down/left/right/b/a`; `start/select/x/y/l/r` не представимы и дают warning). CLI `diff-bench <rom> [frames] [--input file] [--snapshot a,b] [--region ntsc|pal] [--no-cache] [--cache-dir path] [--max-steps n] [--output path]` пишет JSON-отчёт только в `workspace/extracted/`, ROM/`--input` читает только из `workspace/`, код 0 даже при расхождениях (диагностика), 1 — при ошибке/недоступном оракуле; без ROM печатает Usage `diff-bench` до общего guard. Документация — `knowledge/differential-bench.md`; локальный Dune-прогон (`skipIf(!duneAvailable)`) и CLI с реальным оракулом — `skipIf` в `tests/differential-bench.test.ts` (20 тестов), чистые тесты (включая `oracleResultToTraceData` и негативы WAV/PCM) и тесты с внедрёнными зависимостями идут без оракула. Ограничения: RAM-diff только по снимкам work RAM, PCM-модель приближённая (на Dune 120 кадрах эмулятор пока тише эталона), выравнивание ограничено окном, ввод — 3-кнопочный байт; кэш/стенд — dev-инструмент Extractor, в продукт/Remake Pack/Base Pack не входит.

#### Реализовано (Этап 9.7): корпусный прогон ROM, `corpus`

```bash
# Встроенный синтетический корпус (4 ROM: boot-only/menu-only/menu-gameplay/fatal-stop)
node dist/index.js corpus --frames 24 --output extracted/corpus/synthetic.json

# Локальные ROM из workspace/roms + оракул, трассы и эталонные кадры
node dist/index.js corpus --no-synthetic --include-local --frames 60 \
  --oracle --artifacts extracted/corpus/local --trace --oracle-frames \
  --output extracted/corpus/local-report.json
```

`services/extractor/src/oracle/corpus.ts` (`runCorpus`, `classifyCorpusRun`, zod-схема `rom-corpus` v1, `validateCorpusReport`/`parseCorpusReport*`, `computeCorpusReportHash`) прогоняет каждую запись через `runM68kEmulator` (`exceptionMode:"vector"`, кадры VDP всех кадров, RetroPad-скрипт → 3-кнопочный байт; опционально `HardwareTrace`) и классифицирует стадии: `starts` — CPU дошёл до кадра без фатальной остановки; `menu` — стабильный видимый экран (`>= stableFrames` одинаковых кадров) или смена видимого кадра после события ввода; `gameplay` — устойчивая динамика (`>= dynamicFrames` подряд меняющихся кадров) после меню в окне события ввода. Отчёт содержит `config`, `summary { total, byKind, started, menu, gameplay, failed, oracleCompared, oracleFramesMatched, oracleAudioEqual }`, `entries[]` (`rom { size, sha256, path? }`, `input`, `emulator`, `frames[{frame,width,height,sha256,displayEnabled}]`, `milestones`, `evidence`, `failure { category, detail }`, опционально `oracle`/`artifacts`, `warnings`) и `warnings`; zod проверяет кросс-инварианты (монотонность стадий, `failure`↔`emulator`, порядок кадров, совпадение `summary` и записей, уникальность id). `failure.category`: `read-error`, `emulator-error`, `fatal-stop`, `step-limit`, `no-display`, `no-menu`, `no-gameplay`; `read-error`/`emulator-error` не прерывают корпус.

Встроенная синтетика: `buildSyntheticCorpusEntries({ frames?, programs? })` — детерминированные 64-КБ ROM `boot-only` (display off → starts/no-display), `menu-only` (статический VDP → menu/no-gameplay), `menu-gameplay` (по `a` на кадре `floor(frames/3)` — смена цвета 0 каждый кадр → gameplay; порт читается байтом `move.b $A10003.l`), `fatal-stop` (`STOP #$2700` → failed/fatal-stop). Manifest (`validateCorpusManifest`/`parseCorpusManifest`, `CorpusManifestValidationError`): `schemaVersion:1`, `entries[]` с `id`/`kind: synthetic|homebrew|local`/`synthetic?`/`romPath?` (relative внутри workspace)/`frames?`/`region?`/`input?`/`maxSteps?`/`compareOracle?`; `corpusEntryFromManifest`.

Оракул: при `compareOracle` вызывается `runDifferentialBench` (кэш `oracle-trace-cache`), в запись попадает компактная сводка `oracle { engine, id, libraryVersion, framesRequested/Compared/Matched, firstDivergenceFrame, ram*, audio*, pcmRmsOracle/pcmRmsEmulator, pcmMaxAbsDelta, pcmBestLagSamples, cacheHit, cacheWritten, cacheKey }`; ошибка/отсутствие оракула даёт warning (CLI `--oracle` проверяет установку заранее). Артефакты (`--artifacts dir` только в `workspace/extracted/`): в `<dir>/<id>/` — `emulator-frame-<n>.png` в вехах starts/menu/gameplay/last, при `--trace` — `emulator-trace.json` и `oracle-trace.json` (`HardwareTrace`), при `--oracle` — `differential-bench.json`, при `--oracle-frames` — эталонные `oracle-frame-<n>.png` (отдельный запуск `runOracle`). В отчёте пути артефактов `<label>/<id>/<file>`. CLI `corpus [--frames n] [--region ntsc|pal] [--no-synthetic] [--include-local] [--rom path] [--manifest file] [--oracle] [--no-cache] [--cache-dir path] [--output path] [--artifacts dir] [--trace] [--oracle-frames]`: `--include-local` сканирует `workspace/roms/**/*.{gen,bin,md,smd}` (`local-<путь>`), `--rom`/`--manifest` читают только внутри workspace (путь от workspace или cwd), `--output`/`--artifacts` только в `workspace/extracted/`; печатает `Corpus: N ROM(s)`, `Milestones: starts/menu/gameplay/failed`, строки по записям; код 0 при любых стадиях, 1 — ошибка опций/путей/оракула. Тесты `tests/corpus.test.ts` (23 теста) и `tests/boundaries.test.ts` (`oracle/corpus.ts` в границах Extractor); документация — `knowledge/corpus.md`. Ограничения: классификация — детерминированная эвристика (не семантический разбор игр), анимированное меню без стабильной паузы ловится только реакцией на ввод, `gameplay` требует устойчивой динамики сразу после события ввода, `start/select/x/y/l/r` и TH/6-кнопочный протокол не моделируются, `--oracle-frames` делает отдельный прогон оракула.

#### Реализовано (Этап 6): `web` — веб-просмотрщик ассетов

```bash
# Локальный сервер на http://127.0.0.1:3000 (ROM не требуется)
node dist/index.js web

# Другой порт/хост (0.0.0.0 — например, внутри Docker с -p 3000:3000)
node dist/index.js web 8080 0.0.0.0
```

Формат вызова: `web [port] [host]`. Сервер читает только `workspace/extracted/` и отдаёт: главную со списком игр; `/game/<game>/` — сводку из `manifest.json` (графика/звук/логика), карточку «Ремейк» со ссылкой на `/remake/<game>/` (если собрана статическая сборка) или подсказкой `build-remake`, миниатюры PNG, все файлы и безопасно отрендеренный `report.md`; `/view/<game>/<path>` — превью PNG, палитр свотчами, pretty JSON, Markdown, TypeScript/текста и бинарных файлов, а для MIDI — страницу со скачиванием и ссылкой raw; `/raw/<game>/<path>` — сырой файл потоком; `/remake/<game>/` — статическую сборку `remake/web/` (index.html/runtime.js/build.json) с отдельной CSP `script-src 'self'` и data: для изображений (просмотрщик и рантайм не смешиваются). Клиентского JS у просмотрщика нет, весь пользовательский текст экранируется; `manifest.json` валидируется по структуре (битый/частичный не роняет страницу), path traversal, выход через symlink, лишние HTTP-методы и отдача неизвестных файлов как HTML заблокированы. Для Docker с доступом с хоста: `docker-compose run --rm -p 3000:3000 ai-reverser web 3000 0.0.0.0`.

#### Быстрый маршрут: `extract-all` и `play`

```bash
# 1. Вся распаковка игры одной командой (в Docker или на хосте):
#    inspect + графика + звук + логика + спрайты graphics.sprites + Remake Pack
docker-compose run --rm ai-reverser extract-all "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen"
# → workspace/extracted/dune/{header.md,report.md,manifest.json,graphics/...,sounds/...,logic/...,remake/pack.json}

# 2. Сборка браузерного рантайма и открытие в браузере на хосте:
npm run play
# или: node dist/index.js play [game] [--no-open]  (Vite-сборка dist/web + открытие index.html)
```

`extract-all <rom-path>` последовательно запускает `full-reverse`, извлекает все спрайты из `graphics.sprites` (если секция есть в конфиге) и экспортирует Remake Pack; ошибки отдельных секций не прерывают остальные, но команда завершается кодом 1. `play [game] [--no-open]` экспортирует актуальный Remake Pack, собирает `dist/web/index.html` + `runtime.js` через `scripts/build-web.mjs` и открывает страницу в браузере (`--no-open` или `REMAKE_NO_OPEN=1` — только собрать и напечатать путь). Без аргумента `game` выбирается единственная извлечённая игра с `manifest.json`.

#### Реализовано (Этап 7.1): `remake` и браузерный рантайм

```bash
# 1. Экспорт Remake Pack из уже извлечённых ассетов (без ROM, r2, LLM)
node dist/index.js remake dune
# → workspace/extracted/dune/remake/pack.json + remake/assets/...

# 2. Статическая сборка браузерного рантайма (по умолчанию dune)
npm run build:web
# → dist/web/index.html + dist/web/runtime.js (пак и ассеты встроены)

# Другая игра
node dist/index.js remake sonic
node scripts/build-web.mjs sonic
```

`remake [game]` читает `workspace/extracted/<game>/manifest.json` и уже извлечённые PNG/палитру/MIDI/TS-логику, копирует их в `remake/assets/{graphics,sounds,logic}/` и пишет `remake/pack.json` по zod-схеме `RemakePack` (`schemaVersion: 1`, `game`, `viewport`, `palettes`, `tilesets`, `sprites`, `scenes`, `levels`, `audio`, `logic`, `assets`, `warnings`). ROM и `romPath` в пак не попадают, пути из манифеста защищены от выхода за `extracted/<game>`/symlink, отсутствующие ассеты дают `warnings` и частичный пак. Необязательный блок конфига игры `remake: { title?, titleMusic?, viewport? }` задаёт название, трек заглавного экрана и виртуальный экран.

Рантайм `packages/runtime/src/remake/` (Canvas 2D, без Node-зависимостей): загрузчик/валидация пака, фиксированный шаг 1/60 с, ввод клавиатуры (стрелки/WASD, Z/X/C, Enter/Space) и геймпада, целочисленное масштабирование 320×224, рендер заглавного экрана из пака и анимированных спрайтов (атласы PNG+JSON, слои back/front, zIndex, origin, hflip/vflip, hitbox; `sprite-runtime.ts`). `npm run build:web` собирает IIFE-бандл `dist/web/runtime.js` и `dist/web/index.html` со встроенным паком и ассетами (data URL) — страница открывается без сервера, Node.js и ROM. Этап 7.2: `extract-sprites <rom> [sprite]` → `extracted/<game>/graphics/sprites/<name>.{png,json}`; `remake` копирует атласы в пак (`sprites[]`, `assets/sprites/...`) и размещения из `remake.sceneSprites` в `scenes[].sprites[]`. Ограничения 7.2: уровни/звук/исполнение логики — следующие подэтапы; подробности — `knowledge/browser-remake.md`, `knowledge/vdp-registers.md`.

#### Реализовано (Этап 7.5): `analyze-gameplay`, `extract-data-table` и исполняемая логика

```bash
# Извлечь таблицы из logic.data.tables (можно одну по имени)
node dist/index.js extract-data-table "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen"

# Собрать данные игры: gameplay.entities/initialState + logic.data.tables/constants/entryPoints
node dist/index.js analyze-gameplay "./workspace/roms/dune/Dune - The Battle for Arrakis (USA).gen"
# → workspace/extracted/dune/gameplay/gameplay.json
# analyze-logic / extract-all также пишут logic/program.json (окна кода функций для RemakeLogicRuntime)
```

- `extract-data-table <rom> [table-name]` (`DataTableTool`, `extract_data_table`): поля `u8/i8/u16/i16/u32/i32`, `entrySize`, `count`, проверка выхода за ROM; результат `extracted/<game>/logic/data_tables.json`.
- `analyze-gameplay <rom>` (`GameplayAnalyzerAgent`): детерминированно по секциям `gameplay` и `logic.data` конфига игры (`workspace/games-configs/<game>.json`, zod-валидация) собирает `extracted/<game>/gameplay/gameplay.json`: сущности/статы/фракции, начальные размещения/переменные, извлечённые таблицы, константы, точки входа и предупреждения (например, о неизвестном типе сущности/функции entry point).
- `analyze-logic <rom>` дополнительно пишет `logic/program.json` (`functions[].codeHex` — только байты окна инструкций функции, не ROM), `unresolvedTargets` и `warnings` (неподдерживаемые инструкции). `remake <game>` копирует `program.json`/`gameplay.json` в `assets/logic/program.json` и `assets/gameplay/gameplay.json` (`logic.program`/`logic.gameplay`), битые файлы дают `warnings` и деградацию.
- Эмулятор и исполнитель M68k-логики принадлежат Extractor (`services/extractor/src/core/remake-logic.ts`, `m68k-emulator.ts`, `logic-bridge.ts`, без Node-зависимостей): `RemakeMemory` (work RAM, регионы кода/данных, контроллеры, VDP/sound I/O-бэкенд, тики кадров) и `RemakeLogicRuntime` (вызов функций по ключу/адресу, реальные JSR/RTS, косвенные JMP и jump-таблицы, снимки RAM). С этапа 8.4 браузерный Runtime не исполняет `logic/program.json`; `main.ts` загружает только `gameplay.json` и использует игровые адаптеры из Studio через `virtual:remake-game`.
- Эмулятор `emulate_m68k`/`runM68kEmulator` для сверки: `maxFrames`+`cyclesPerFrame`, `inputFrames`, `frameCounter`, `snapshots` (`ramBase64`), `entryPoints` (`entryHits`), `memoryTrace`; `emulate` CLI принимает базовые `address/maxSteps`, расширенные поля доступны через `EmulatorStateTool` и API. Подробности — `knowledge/browser-remake.md`.

#### Реализовано (Этап 7.6): игровой вертикальный срез — `GameRuntime`, адаптеры Dune/generic, HUD и демо

```bash
# Собрать пак/рантайм и открыть срез (стрелки/WASD — движение, Z/J — огонь, Enter/Space — старт/пауза)
npm run play

# Скриптованный демо-реплей title → menu → mission → победа в браузере
# (открыть dist/web/index.html?demo=1; в файле file:// параметр тоже работает)
```

- `packages/runtime/src/remake/game-runtime.ts` (браузерно-безопасно): `GameRuntime` — фазы `boot → title → menu → level ⇄ pause → gameOver/victory`, фронт-детекция ввода, сущности из `gameplay.entities`/`initialState`, движение/диагонали/границы, преследование и стрельба врагов, снаряды, подбор предметов, коллизии с `LevelAsset` (`moveLevelRect`/`isSolidLevelPixel`), камера с clamp, правила `defeatEnemies`/`collectAll`/`reachGoal`/`surviveMs`, поражение `playerDead`/`timeout`, HUD, события `music`/`sfx`/`phase`/`victory`/`defeat`/`shot`/`entityDefeated`, `snapshot()`, `runGameReplay`/`replayInputAt`/`replayLength`.
- `services/studio/src/games/`: `generic.ts` (`createGenericSlice`: сущности/правила из `gameplay.json`, строки условий и константы, level-сцены/фон, музыка), `dune/index.ts` (`createDuneSlice`: Dune-сущности `missile`/`raider`, fallback-позиции, анимации из атласов, SFX `missionSelect`/`titleCue`), `dune/demo.ts` (`DUNE_DEMO_SCRIPT`), `index.ts` (реестр адаптеров и демо). В `gameplay.json` добавлено поле `rules` (строковые `player`/`victoryCondition`/`defeatCondition`); конфиг Dune дополнен боевыми сущностями, миссией из 3 размещений, `missionMs` и условиями победы/поражения.
- `packages/runtime/src/remake/`: `entity-renderer.ts` (сущности из атласов с камерой/flips, снаряды), `overlay.ts` (HUD-панель/подсказки), `game-adapter.ts` (контракт `GameAdapterContext`/`RemakeGameModule`), `main.ts` переведён на `GameRuntime` + внедряемый адаптер из Studio (отрисовка фаз/уровня/сущностей/HUD, музыка/SFX/пауза по событиям, `?demo=1`; `getLogicState()` → `null`, статус без Logic).
- Тесты: `tests/game-slice.test.ts` (автомат фаз/пауза/рестарт, поражение/таймаут/дальний бой, коллизии/камера, детерминизм/реплеи, Dune-срез и демо до победы, generic-правила/level-сцена, рендер/HUD, мост логики, валидность конфига Dune). Подробности и ограничения — `knowledge/browser-remake.md` (раздел 7.6).

#### Реализовано (Этап 7.7): дифференциальная валидация и регрессии

- `services/studio/src/validation.ts` (браузерно-безопасно): `recordGameReplay` — покадровая трасса `GameReplayTrace` (`frames[{step, events, snapshot}]`, `events`, `eventSummary`, `finalSnapshot`, FNV-1a `hash`), `computeReplayTraceHash`, `compareReplayTraces` (diff путей + `hashEqual`), `formatGameEvent`/`summarizeGameEvents`; `auditRemakePack` — проверка отсутствующих/лишних ассетов, ROM-сигнатур/расширений/`romPath`, внешних URL и бюджетов размеров (`pack.json` 1 МБ, всего 8 МБ, ассет 4 МБ), `findExternalUrlReferences`.
- Headless-валидация (`tests/helpers/headless-remake.ts`): Vite собирает реальный IIFE-бандл `packages/runtime/src/remake/main.ts` с виртуальным паком, исполняет в `node:vm` с детерминированными DOM/Canvas2D/Image/RAF/fetch-моками (PNG через `pngjs`, программная растеризация Canvas 2D, хэши скриншотов, запросы/предупреждения, `runUntilTerminal`); `main.ts` отдаёт read-only `window.__remakeDebug` для снимков/событий/статуса.
- Синтетическая фикстура (`tests/helpers/remake-fixture.ts`) + golden-метаданные (`tests/helpers/remake-golden.ts`): без реальных ROM/ассетов; тесты `tests/remake-validation.test.ts` проверяют трассы/сравнение, аудит пака, headless `?demo=1` до победы с совпадением эталонной трассы/событий/скриншотов/аудио-событий, отсутствие сети/внешних URL и бюджеты, детерминизм повтора, `title` без демо, отсутствие исполнения M68k-логики в Runtime (`Logic:` нет, `getLogicState() === null`), сверку `GameLogicBridge`/`RemakeLogicRuntime` (Extractor) с `runM68kEmulator` по маскам ввода; реальный `workspace/extracted/dune/remake/pack.json` — опционально (`skipIf`). Подробности — `knowledge/browser-remake.md` (раздел 7.7).

#### Реализовано (Этап 7.8): сборка для публикации и предпросмотр

```bash
# Публикационная сборка: экспорт пака + статический рантайм в extracted/<game>/remake/web/
node dist/index.js build-remake dune
# → workspace/extracted/dune/remake/web/{index.html, runtime.js, build.json}

# Локальный предпросмотр через web-просмотрщик (ссылка из /game/dune/ и /remake/dune/)
node dist/index.js build-remake dune --serve --port 3000 --host 127.0.0.1

# Только экспорт Remake Pack (алиас remake)
node dist/index.js export-remake-pack dune
```

- `services/builder/src/remake-mods-bundle.ts` (Этап 8.6): Vite-плагин `createRemakeModsVitePlugin` генерирует `virtual:remake-mods` и компилирует `pack.mods.hooks[].handler/asset` в виртуальные TS-модули `virtual:remake-hook-<n>` (карта `id → функция` для `createModHost`), без `eval`/CSP-нарушений; подключён в `remake-build.ts`, `scripts/build-web.mjs` и `tests/helpers/headless-remake.ts`. `packages/sdk/src/mod-host.ts` — SDK v0 (`createModHost`, сущности/события/ассеты/хуки, безопасная регистрация и изоляция ошибок); `packages/runtime/src/remake/game-hooks.ts` — точки хуков `GameRuntime`; `packages/contracts/src/mods.ts` — белый список точек и схема `mods`.
- `services/builder/src/remake-build.ts`: `buildRemakeWeb` собирает самодостаточный каталог `extracted/<game>/remake/web/` — IIFE `runtime.js` (Vite, встроенные пак и ассеты как data URL), `index.html` со скриптом `./runtime.js`, `build.json` (`schemaVersion: 1`, `packSha256`, `base`/`project` (с Этапа 8.5 — сборка «Base + Project»), `embedded { assets, assetBytes, dataUrlBytes }`, `index`/`runtime { file, bytes, sha256 }`, `warnings`); детерминированный вывод, проверки путей/symlink, нет ROM/Node/сети в артефакте. Готовый каталог открывается по `file://` или раздаётся статическим сервером; для публикации копируется вне репозитория (извлечённые данные не коммитятся).
- CLI `build-remake [game] [--project <path>] [--serve] [--port <port>] [--host <host>]` и `export-remake-pack [game] [--project <path>]`, npm-скрипты `build-remake`/`export-remake-pack`.
- `web`-просмотрщик: маршрут `/remake/<game>/` (и файлы `remake/web/*` по белому списку расширений) с отдельной CSP `script-src 'self'`/`img-src data:`/`connect-src data:`; карточка «Ремейк» в `/game/<game>/` со ссылкой или подсказкой `build-remake`; бейджи `remake web`/`remake pack` на главной.
- Тесты `tests/remake-build.test.ts` (сборка/манифест/детерминизм, отсутствие внешних URL, headless-запуск собранного бандла, раздача через web-сервер/CSP/404/traversal, CLI smoke и валидация опций). Итоговая архитектура, ограничения и «как добавить игру» — `knowledge/browser-remake.md` (раздел 7.8).

#### Работа с другой игрой

```bash
# В репозитории уже есть конфиг Sonic 1: workspace/games-configs/sonic.json
# (romFile: "sonic/Sonic The Hedgehog (USA, Europe).gen"; titleScreen: Nemesis-тайлы,
# Enigma-tilemap 34x22 с tileBase 512 и offset (3,3); сжатый Kosinski Z80 DAC-драйвер).
# Инспекция Sonic — тот же код, другой конфиг
node dist/index.js inspect "./workspace/roms/sonic/Sonic The Hedgehog (USA, Europe).gen"
```

## 🧑‍💻 Разработка

Зависимости и версии — в `package.json` (источник правды). Node.js ≥ 22 (Docker: 24).

npm install
npm test # vitest: фикстура всегда; r2/dune-сьюты — при наличии
npm run typecheck # tsc по src + tests
npm run build

# golden-сверка декодеров Sonic 1 (байты ассетов не коммитятся): положить
# Flowers at Ending.kos, Sega Logo (REV00).nem и Sega Logo (REV00).eni
# в workspace/roms/sonic/golden/ (gitignored) или задать SONIC_GOLDEN_PATH;
# без файлов golden-тесты скипаются, в CI гоняется синтетика.

# интеграционные тесты с radare2 и реальным ROM — в контейнере:

docker-compose run --rm --entrypoint npm ai-reverser test

Конвенции и команды для AI-агентов — в [AGENTS.md](AGENTS.md).
