# 📋 План развития AI Genesis Reverser

> Краткий статус и план. Выполнено: этапы 0–15.4, шаг 15.5 закрыт решением «отложено до реальных потребителей», шаги 16.0 (диагностика ремейка Dune), 16.1 (поток экранов), 16.2 (тексты и шрифт), 16.3 (графика и уровни), 16.4 (звук из `sound-map`), 17.1 (контракт data-driven игровой модели), 17.2 (извлечение реальных таблиц Dune), 17.3 (открытые функции потока/ввода/камеры/HUD и скриптовые сценарии), 17.4 (движение/приказы, бой, экономика/постройка, ИИ противника с пошаговой сверкой), 17.5 (скрипты миссий, правила победы/поражения, диспетчер native/open/override), 17.6 (правка логики в Studio через `patches`/`overrides`, регрессия «до/после», первая миссия Dune от меню до победы/поражения на открытой логике), 18.1 (все миссии кампании на открытой логике, прогресс по домам, сохранения/загрузка `remake-save-state`, победа/поражение/финал в браузерном `main.ts`), 18.2 (сквозной браузерный E2E кампании без ROM/точного ядра, бюджеты сборки, ноль ошибок/предупреждений), 19.1 (один проект Studio: графика + тексты + логика → предпросмотр → `publish` → изменённая игра в браузере) и 19.2 (пользовательские сценарии правок без кода: спрайты/палитры/тайлы, правила и скрипты логики, руководство в README) и 20.1 (конвейер ремейка на Sonic, паспорта качества A/B/C/D, отчёт о покрытии и пробелах) и 20.2 (сверка с Definition of Done, OOM длинных прогонов, Start в 3-кнопочном TH-протоколе, `corpus.input` в паспорте, один разбор JSON артефактов) и 20.3 (реальные данные кампании Dune всех 27 миссий и локальный прогон трёх домов до финала, закрытие TD-148). Впереди — этапы 21–22 (горизонт). Подробные записи «Реализовано» — в [docs/history.md](docs/history.md) (архив).
> Технические форматы и ограничения — в [knowledge/README.md](knowledge/README.md).
> Архитектура монорепозитория и контрактов — в [docs/architecture.md](docs/architecture.md), команды — в [docs/cli.md](docs/cli.md).

## Этапы 0–10 (выполнено)

### Этап 0–4: базовый пайплайн

- **0–2:** перенос ядра агентов из `ai-start`, инструменты ROM (`RomParserTool`, `DisassemblerTool`, `AssetExtractorTool`), `RomInspectorAgent`/`inspect` → `header.md`, command-policy для r2.
- **3:** графика заглавного экрана: палитры CRAM, 4bpp-тайлы, Dune LZSS, `AssetHunterAgent`, `extract-graphics` → `title_screen.png` + `palette.json`.
- **4.1–4.3:** детекция Z80-драйвера (`extract-sounds` → `driver.json`), MIDI из GEMS-банков Dune (`extract-midi`), `SoundHunterAgent` (`extract-music`, LLM-fallback).

### Этап 5: извлечение игровой логики

- **5.1:** детерминированный перевод окна функции M68k → TypeScript (`m68k.ts`, `LogicConverterTool`, `analyze-function`).
- **5.2:** `LogicAnalyzerAgent` + `TeamLeadAgent` (`analyze-logic`): план из `logic.functions`, LLM-поиска или скана сигнатур ROM, осмысленные имена и комментарии.
- **5.3:** `FullReverseAgent`/`full-reverse`: инспекция + графика + звук + логика → `manifest.json` и детерминированный `report.md`; ошибки секций не прерывают остальные.

### Этап 6: полировка и RAG

- **6.1:** внеплановые правки, golden-векторы сжатия Sonic 1 (только метаданные), CI (Ubuntu + Windows); `tileBase` и `decodeKosinskiWithInfo`; уточнённая детекция сжатого Z80-драйвера.
- **6.2:** RAG по `knowledge/` — детерминированный лексический поиск, `search_knowledge`, `search-knowledge`, автоподстановка контекста в discovery-промпты.
- **6.3:** встроенный M68k-эмулятор (`runM68kEmulator`, `EmulatorStateTool`/`emulate_m68k`, CLI `emulate`).
- **6.4/веб:** локальный просмотрщик извлечённых ассетов (`web`, `services/studio/src/server.ts`/`pages.ts`), без клиентского JS и ROM.
- **6.5:** декодеры Kosinski, Nemesis, Enigma (`gfx.ts`, форматы в `TileDecoderTool`/`TitleScreenConfig`).
- **6.6:** межфункциональный граф прямых вызовов (`call-graph.ts`, `callTargets` в `LogicConverterTool`, секция `### Call graph` в `report.md`).

### Этап 7: браузерный ремейк (реализовано)

**Цель:** по одному ROM и конфигу игры получать статический браузерный ремейк, который запускается без сервера, Node.js и ROM в рантайме, использует извлечённые ассеты и восстановленную логику (не WASM-эмулятор ROM) и проходит воспроизводимый вертикальный срез: заглавный экран → выбор/старт миссии → игровой процесс → победа/поражение.

**Архитектурный принцип:** Extract once → Remake Pack → Runtime; рантайм читает только пак и не знает про ROM/r2/LLM; схемы пака — zod в `packages/contracts`, из них типы рантайма; детерминизм и проверяемость по фиксированным входам.

- **7.1:** контракт `RemakePack` и экспорт `remake`, каркас браузерного рантайма (`packages/runtime/src/remake/`), сборка `npm run build:web`.
- **7.2:** спрайты Genesis (SAT/definitions, палитровые линии, flips), атласы PNG+JSON, `extract-sprites`, анимации в рантайме.
- **7.3:** уровни: plane-тайлмапы, метатайлы, слои, скролл/параллакс, коллизии, палитровые циклы, HUD/шрифты, `extract-levels`, рендерер и API коллизий.
- **7.4:** звук ремейка: FM/PSG/PCM-патчи, SFX/60Hz-треки, единый `SoundBank` v2, детерминированный синтезатор YM2612/SN76489/DAC, `extract-audio`, `AudioEngine`.
- **7.5:** исполняемая модель логики (`logic/program.json`, `RemakeLogicRuntime`, окна кода M68k), данные игры (`gameplay.json`, `DataTableTool`, `GameplayAnalyzerAgent`), расширения эмулятора (покадровый режим, ввод, снимки RAM, memoryTrace).
- **7.6:** игровой слой и вертикальный срез: `GameRuntime` (фазы, сущности, физика, бой, правила, HUD, события, реплеи), адаптеры Dune/generic в Studio, `?demo=1`.
- **7.7:** дифференциальная валидация: трассы реплеев и сравнение, аудит пака (ROM-сигнатуры, внешние URL, бюджеты), headless-аналог Playwright на `node:vm`.
- **7.8:** экспорт и публикация: `build-remake` → `remake/web/{index.html,runtime.js,build.json}`, `--serve`/маршрут `/remake/<game>/` в `web`, `export-remake-pack`.

### Этап 8: границы сервисов и контракт модифицируемости (реализовано)

- **8.1:** монорепозиторий npm workspaces (`contracts`, `runtime`, `sdk`, `extractor`, `studio`, `builder`), направленный граф импортов, `tests/boundaries.test.ts`.
- **8.2:** `BasePack` v2: стабильные ID, `contentHash`, разметка, открытая логика, трассы, паспорт качества; `buildBasePackFromRemakePack`.
- **8.3:** `Project`: слои `assets/data/bindings/hooks/overrides/patches/new`, версии, порядок применения, конфликты и `resolveProjectPlan`.
- **8.4:** разделение ответственности: ROM/r2/эмулятор — Extractor, игровые адаптеры/правки — Studio, Runtime — общий движок, адаптеры внедряются через `virtual:remake-game`.
- **8.5:** сборка «Base + Project»: `assembleRemakePack`, `remake/base/`, автоперебазирование `project.json`, `build.json` с `base`/`project`.
- **8.6:** SDK v0 и хуки: белый список точек, `createModHost`, `pack.mods.hooks`, компиляция обработчиков без `eval`, `GameHookDispatcher` в `GameRuntime`.

Подробности — [docs/architecture.md](docs/architecture.md) и [docs/history.md](docs/history.md#этап-8-границы-сервисов-и-контракт-модифицируемости).

### Этап 9: оракул и трассы (реализовано)

- **9.1:** dev-only headless-эталон Genesis Plus GX (WASM) с зафиксированным пином/лицензией, `runOracle`, CLI `oracle`; в продукт не входит.
- **9.2:** полный MC68000 в эмуляторе (`exceptionMode: "vector"`): все инструкции, исключения, привилегии/банки стека, прерывания, STOP/RTE; сверка со стандартным набором SingleStepTests/m68000.
- **9.3:** VDP (`GenesisVdp`, `renderVdpFrame`): регистры, VRAM/CRAM/VSRAM, DMA, H/V-счётчики, VBlank/HBlank IRQ, растеризация кадра; CLI `render-vdp`.
- **9.4:** звук: Z80, sample-based YM2612/SN76489/DAC, handshake 68k↔Z80, захват PCM; CLI `render-audio`.
- **9.5:** `HardwareTrace` v1 — дельты VDP/звука, ввод, снимки RAM, покрытие кода; CLI `hardware-trace`.
- **9.6:** дифференциальный стенд (`diff-bench`): первый расходящийся кадр, RAM-diff, PCM-diff с выравниванием, локальный кэш трасс в `workspace/traces/`.
- **9.7:** корпусный прогон (`corpus`): синтетика/manifest/локальные ROM, классификация `starts/menu/gameplay/failed`, опционально оракул, артефакты.

Подробности — `knowledge/{oracle,hardware-trace,differential-bench,corpus}.md` и [docs/history.md](docs/history.md#этап-9-оракул-и-трассы).

### Этап 10: авторазбор без конфига (10.1–10.6 реализованы)

**Что делаем:**

- **10.1 (реализовано).** Карта кода/данных: обход от векторов, `JSR`/`JMP`, jump-таблицы, границы функций, кандидаты имён, fuzz-покрытие (`core/code-map.ts`, CLI `code-map`, `knowledge/code-map.md`).
- **10.2 (реализовано).** Графика/спрайты/анимации/уровни/сцены из состояния VDP без декодеров сжатия (`core/vdp-assets.ts`, CLI `extract-vdp-assets`, `knowledge/vdp-assets.md`).
- **10.3 (реализовано).** Таблицы данных/ASCII-тексты/правила из статических ссылок и трасс чтений памяти с evidence (`core/data-map.ts`, CLI `data-map`, `knowledge/data-map.md`).
- **10.4 (реализовано).** Звук из трасс: `soundTrace` читает ROM-окно Z80 и PCM, GEMS-песни/таблицы патчей через существующие парсеры с evidence/confidence, MIDI/WAV-артефакты (`core/sound-map.ts`, CLI `sound-map`, `knowledge/sound-map.md`).
- **10.5 (реализовано).** Автогенерация `autoconfig` с evidence/confidence из `code-map`/`data-map`/`sound-map`/`vdp-assets`; ручные конфиги не обязательны; diff с ручным конфигом Dune (`core/auto-config.ts`, CLI `autoconfig`, `knowledge/autoconfig.md`).
- **10.6 (реализовано).** Метрики по корпусу: покрытие кода, доля разобранных данных, частые пробелы (`core/corpus-metrics.ts`, CLI `corpus-metrics`, `knowledge/corpus-metrics.md`).

**Результат:** новая игра разбирается сама; Dune-специфика помечена как необязательная. Подробности по 10.1–10.6 — [docs/history.md](docs/history.md#этап-10-авторазбор-без-конфига-101103).

## Этап 8+: Гибридный ремейк любого ROM, модифицируемость и сервисы

### Цель продукта (North Star)

Из любого ROM Sega Mega Drive / Genesis одной командой получается браузерная игра, которая:

- **(а) ведёт себя как оригинал** на уровне кадров, логики и звука (режим `fidelity`);
- **(б) собрана как ремейк** из извлечённых ассетов, данных и читаемой логики (режим `remake`);
- **(в) модифицируема**: поверх готовой игры можно менять визуал, звук, данные, логику и добавлять механики, не трогая ROM и не ломая неизменённое поведение;
- работает **без ROM, эмулятора, Node и сети** в рантайме.

**Definition of Done:**

- Dune закрыта полностью (титул → меню → все миссии → финал) в обоих режимах и модифицируема в Studio.
- Один и тот же конвейер проходит **любое количество ROM без ручного конфига**; ручные правки — только явные патчи поверх автогенерации.
- Метрики приёмки: совпадение кадров ≥ 99.5% на скриптовых сценариях, совпадение RAM-снимков на чекпойнтах, совпадение аудио-отпечатков, 0 вручную вписанных адресов на универсальном маршруте.
- Метрика массовости: паспорта качества A/B/C/D по корпусу ROM; после каждого улучшения инструмента корпус перепрогоняется автоматически.

### Ключевые решения

1. **Гибрид двух слоёв.** Сначала автоматически получаем точную копию любой игры (перевод кода ROM + программные двойники железа), затем автоматически/вручную превращаем её в понятный ремейк по кусочкам, проверяя каждый шаг по точной копии.
2. **Три состояния логики.** Одна и та же игра может быть наполовину ремейком, наполовину точной копией:
   - **Точное ядро** — код ROM переводится инструкция за инструкцией в переносимый модуль (TS/WASM). Поведение и раскладка памяти оригинальные, байты ROM в рантайме не интерпретируются. Для экзотических ROM, не поддающихся статическому переводу, — запасная динамическая интерпретация.
   - **Открытая логика** — понятые функции/подсистемы, переписанные в читаемый TS и проверенные по точному ядру.
   - **Правки поверх (Mod SDK)** — хуки, замены функций, привязки к памяти; TS-код пользователя работает рядом с ядром или вместо отдельных кусков.
3. **Диспетчер функций.** У каждой функции в карте есть реализация: `native` (точное ядро), `override` (TS пользователя) или `open` (переписанный TS). Вызовы из игры идут через диспетчер. Обработчики не разбирают машинные инструкции — они используют готовую разметку (адреса, сигнатуры, привязки, события).
4. **ROM не покидает Extractor.** Studio и Runtime физически не импортируют ROM-инструменты и не содержат ROM-путей/байтов.
5. **Base неизменяема, проект — слои поверх неё.** Переизвлечение базы не уничтожает доработки пользователя.
6. **Монорепозиторий с жёсткими границами импортов.** Отдельные процессы/HTTP — только при появлении реальных потребителей.
7. **LLM — только имена, аннотации, гипотезы.** Числа, адреса и поведение — детерминированно и с проверкой.
8. **Dune — первый тест цепочки, а не цель.** Метрика успеха — корпус ROM, а не одна игра.
9. **Право:** ROM и производные (включая рекомпилированный код) — только локально у пользователя; не в git и не в публичных сборках; публикуется проект-ремейк или пользовательская сборка из своего ROM.

### Архитектура: сервисы и монорепозиторий

Поток: ROM → Extractor → Base Pack → Studio/Project → Builder → Remake Pack + статический рантайм. Границы пакетов, владение, схемы Base Pack/Project/слоёв/Mod SDK/оракула — в [docs/architecture.md](docs/architecture.md); технические форматы и ограничения — в [knowledge/README.md](knowledge/README.md).

### Этап 11: Рекомпиляция — точное ядро (Extractor + Runtime) (реализовано)

- **11.1** M68k → IR с точной семантикой флагов, TS/WASM-бэкенды, AOT `native-core`, CLI `recompile`, AOT в `extract-all` — `knowledge/m68k-ir.md`.
- **11.2** Линковка программы (ROM/RAM, jump-таблицы, указатели-цели, `indirect-bounds`), `linked-core`, `recompile --link` — `knowledge/m68k-linked-program.md`.
- **11.3** HLE-устройства Genesis, память/прерывания/таймеры, покадровая синхронизация, `runM68kHle`, `recompile --link --run` — `knowledge/hle-genesis.md`.
- **11.4** Дифференциальная эквивалентность HLE-ядра с оракулом (`m68k-equivalence` v1, CLI `equivalence`), векторные исключения и fallback `M68kState` — `knowledge/m68k-equivalence.md`.
- **11.5** `exact-core` v1 в Base Pack: base-only `assets/core/`, карта функций/реализаций (`native`/`open`/`override`), `recompile --link`/`extract-all` пишут `exact-core.json`; историческая проверка уточнена в 12.6 — `knowledge/exact-core-base-pack.md`.

**Результат:** артефакт точного ядра и карта реализаций готовы для Runtime; полная эквивалентность Dune (T4) достигнута в 12.6 (с оговоркой о sample-based звуке и приближённых тактах `M68kState`). Подробные записи — [docs/history.md](docs/history.md).

### Этап 12: Браузерное железо (Runtime) (реализовано)

- **12.1** VDP-модель/рендерер Runtime (`core/vdp.ts`), `vdp-state` v1, Canvas 2D backend, палитровый режим `reg0 & 4`; golden-сверка `vdp-golden` — `knowledge/vdp-renderer.md`.
- **12.2** Звуковое железо Runtime (YM2612/SN76489/DAC, AudioWorklet, HLE Z80-драйвер) — `knowledge/audio-hardware.md`.
- **12.3** Ввод 3/6 кнопок, регионы NTSC/PAL, SRAM, save states `remake-save-state` v1, reset — `knowledge/input-regions-saves.md`.
- **12.4** Сцены `native`, `files.romImage`, base-only ядро/ROM в web только при native-сцене, HLE Genesis/Z80/звук в Runtime, `NativeCoreSession` без динамического fallback, режим `fidelity` — `knowledge/native-scenes.md`.
- **12.5** Батч WASM с ленивой синхронизацией HLE, `runNativeHeadless`/`?headless=1`, бюджеты `build.json.budgets`, `corpus --browser` — `knowledge/runtime-performance.md`.
- **12.6** Точность Dune: 789 функций (источник `pointer`), `indirect-bounds` закрыт, VDP-кадры 420/420 и RAM 0 отличий, аудио-эквивалентность по объективным метрикам (sample-based звук не побитовый, `M68kState` приближён), изоляция звука `fidelity`/`remake` — `knowledge/runtime-performance.md`, `knowledge/m68k-equivalence.md`.

**Результат:** браузерный Runtime с VDP/звуком/HLE и точной копией Dune; режимы `fidelity`/`remake` изолированы по звуку. Это не «готовый продукт»: точная копия не побитовая по звуку, `M68kState` сохраняет приближённые такты, WebGL-бэкенд не реализован, режим ремейка — каркас-демо; играбельный продукт — после этапов 13–14. Подробные записи — [docs/history.md](docs/history.md).

### Этап 13: Полный Mod SDK и Studio (реализовано)

- **13.1** Разметка изменяемости `mutability-markup` v1 → `BasePack.markup` (`markupExtras`) — `knowledge/mutability-markup.md`.
- **13.2** Слой `bindings`: подмена сущностей/спрайтов/сцен/палитр/звука без изменения логики, `palette:vdp` — `knowledge/bindings.md`.
- **13.3** Слой `overrides`: замена функции с контрактом и проверкой трасс — `knowledge/overrides.md`.
- **13.4** Studio UI: `StudioEdit` → слои Project, `StudioWorkspaceSnapshot`, редакторы, hot reload, diff кадров, конфликты/регрессии — `knowledge/studio-ui.md`.
- **13.5** Слой `patches` (TS/diff/text поверх открытой логики) и перебазирование Project с отчётом конфликтов, auto-rebase в `exportRemakePack` — `knowledge/patches-rebase.md`.
- **13.6** ИИ-ассистент Studio: контекст Base Pack/markup/SDK, zod-валидация, изолированный `vm` для хуков, подтверждение headless-прогоном — `knowledge/studio-assistant.md`.
- **13.7** Публикация одной кнопкой (`POST /api/publish`) и экспорт слоёв проекта (`project-export` v1, CLI `export-project`) — `knowledge/publish-export.md`.

**Результат:** игру можно дорабатывать и публиковать; база обновляема. Подробные записи — [docs/history.md](docs/history.md).

### Этап 14: Автоматический семантический ремейк (реализовано)

- **14.1** Автоаннотация и подъём IR в читаемый TS по подсистемам (`lifted-program` v1, CLI `lift-ir`) — `knowledge/semantic-lift.md`.
- **14.2** «Удушающая» миграция подсистем (`subsystem-migration` v1) с пошаговой сверкой по точному ядру (VDP/RAM/регистры/такты/исключения/PCM), CLI `migrate-subsystems` — `knowledge/semantic-migration.md`.
- **14.3** Автогенерация правил и данных без адаптеров под игру (`generated-rules` v1, CLI `generate-rules`), единый generic-адаптер Studio — `knowledge/generated-rules.md`.
- **14.4** Метрика «доля пересказанного кода» и история роста версий (`semantic-coverage` v1 + `semantic-retelling` v1, CLI `semantic-coverage`; Dune — эталон 100% без игровых ветвлений) — `knowledge/semantic-coverage.md`.

**Результат:** автоматический семантический ремейк извлекается и измеряется детерминированно. Подробные записи — [docs/history.md](docs/history.md).

### Этап 15: Фабрика и корпус (параллельно с 10+)

- **15.0a (реализовано)** E2E-обвязка продукта в настоящем браузере (dev-only Playwright, отдельный гейт `npm run test:e2e`, синтетическая фикстура) — `knowledge/browser-testing.md`.
- **15.0b (реализовано)** Dev-only MCP-сервер верификации `browser-verify` (`scripts/mcp-browser.mjs`, `opencode.json`), 8 семантических инструментов поверх той же обвязки — `knowledge/browser-testing.md`.
- **15.1 (реализовано)** Очередь «обработать всё» (`process-queue` v1 / `process-queue-cache` v1, CLI `process-all`): обход ROM, кэш по хэшу, параллельность, продолжаемость, режимы `exact`/`remake` — `knowledge/process-queue.md`.
- **15.2 (реализовано)** Паспорт качества A/B/C/D, кластеры причин, автоочередь доработок, перепрогон корпуса после улучшения (`quality-passport` v1, CLI `quality-passport`) — `knowledge/quality-passport.md`.
- **15.3 (реализовано).** Бюджеты на игру (время, размер, стоимость ИИ), версионирование контрактов и миграции: контракты `game-budgets-config`/`game-usage`/`game-budgets` v1 и движок `runGameBudgets` (безопасное измерение `extracted/<game>/`, агрегация журнала, `contentHash`, `--strict`), CLI `game-budgets` (отчёт и `record`); единый реестр `CONTRACT_DESCRIPTORS`/`detectContractDocument` + цепочечные `ContractMigration` и отчёт `contract-migrations` v1, CLI `migrate-contracts` (dry-run/`--write`/`--check`) — `knowledge/game-budgets.md`, `knowledge/contract-versions.md`.
- **15.4 (реализовано).** Правовой контур: ROM и производные только локально; публикуется проект-ремейк или пользовательская сборка из своего ROM — `knowledge/legal-contour.md`.
- **15.5 (отложено, решение зафиксировано).** Опционально позже: отдельные сервисы/HTTP и Registry при появлении реальных потребителей. Реальных потребителей нет — сервисы остаются библиотеками, HTTP-сервер есть только у локального Studio, Registry отсутствует; триггеры переоткрытия и контур будущего выделения закреплены в `knowledge/service-extraction.md` и тесте границ `tests/boundaries.test.ts`.

Подробные записи 15.0a–15.5 — [docs/history.md](docs/history.md).

### Уровни качества (паспорт ROM)

| Уровень | Что получает пользователь                                                      | Кто попадает                             |
| ------- | ------------------------------------------------------------------------------ | ---------------------------------------- |
| A       | Точная браузерная копия (кадры, память, звук) + авто-ремейк в освоенном объёме | Хорошо поддерживаемые игры               |
| B       | Играбельно до конца, известные мелкие расхождения в отчёте                     | Игры с таймингами, нестандартным железом |
| C       | Работает часть игры, точная причина в отчёте                                   | Редкие форматы, сложные трюки            |
| D       | Не запустилось, причина классифицирована и попала в очередь                    | Пока не покрытые возможности             |

D — не тупик, а задача для инструмента: закрыли причину — весь корпус с ней поднялся выше.

### Куда переезжает существующий код

- `services/extractor/src/tools`, `services/extractor/src/agents`, `src/core/*extract*`, часть `remake-export`, `games-configs` → `services/extractor`.
- `packages/runtime/src/remake/*`, `services/studio/src/games/*`, `build-remake`, `remake-validation`, `headless-remake` → `packages/runtime` / `services/builder`; `GameRuntime`/`GameSlice` становятся основой Mod SDK, а не ручной моделью конкретной игры.
- `services/studio/src/*` → основа Studio (просмотр ассетов уже есть; добавляются редакторы и проекты).
- `RemakePack` → `BasePack`; `Project` — новый слой поверх.

### Контрольные точки Dune

| Точка | Когда | Что доказано                                                                                                                                                                   |
| ----- | ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| T1    | 8.6   | Dune открывается как Base Pack + Project; слои меняют ассеты/данные/хук; неизменённое совпадает (в CI — синтетическая фикстура, реальный Dune — локально по извлечённому паку) |
| T2    | 9.7   | Dune идёт в оракуле/своём эмуляторе, есть трассы и эталонные кадры всех экранов                                                                                                |
| T3    | 10.6  | Ассеты и уровни Dune извлекаются из трасс без адресов в конфиге                                                                                                                |
| T4    | 11.5/12.6 | Dune играется под рекомпиляцией и совпадает с оракулом — **закрыта в 12.6 (с оговоркой)**: `linked-core` — 789 функций/32054 инструкции/352 codeRegions/63 jump-таблицы/61 косвенный сайт/279 сегментов данных, `recompile --link --run 420` без fallback; VDP-дайджеты 420/420, RAM 0 отличий байт, аудио — `equal` по объективным метрикам (sample-based звук не побитовый; `M68kState`-эмулятор сохраняет приближённые такты); браузерная точная копия исполняет то же WASM-ядро (12.4–12.6) |
| T5    | 12.5  | То же в браузере, 60 fps, без сети и ROM: `runNativeHeadless`/`corpus --browser` исполняют exact-core WASM на браузерной HLE без DOM/сети, бюджет старта/кадра проверяется (`browser-corpus` v1), батч-ядро даёт ~146–159 fps на Dune в Node headless (реальный браузерный Canvas/WebAudio-профайлинг — вне замера); сборка `build.json.budgets` ограничивает размер |
| T6    | 13.7  | Dune модифицируется в Studio (визуал, звук, данные, логика) и публикуется: одна кнопка `POST /studio/<game>/api/publish` собирает Base+Project в `remake/web/` (синтетика в `tests/publish-export.test.ts`; реальный Dune — локально по извлечённому паку); `project-export` v1 выгружает JSON-слои отдельно от базы |
| T7    | 14.4  | Dune как эталон 100% по метрике «доля пересказанного кода»: все функции пересказаны (migration/`semantic-retelling`), история версий показывает рост от 0% до 100% (`semantic-coverage`, без игровых ветвлений; синтетика в `tests/semantic-coverage.test.ts`, реальный Dune — локально по извлечённому паку) |
| T7b   | 15.0a/15.0b | Продукт проверен в настоящем браузере: E2E-гейты (`npm run test:e2e`) на синтетической фикстуре — загрузка собранного `remake/web`/`dist/web` без ошибок консоли/CSP, дайджест `?headless=1` совпадает с `runNativeHeadless`, режимы/ввод/save-load, правка → publish → `/remake/<game>/`; MCP-сервер верификации даёт агенту локальные инструменты (отчёт, дайджест, скриншот, ввод, публикация) поверх той же обвязки |
| T8    | 15.2  | **Закрыта в 15.2:** корпус ROM с паспортами качества A/B/C/D, кластерами «одна причина — много игр», автоочередью доработок и автоматическим перепрогоном после улучшения (`quality-passport`; синтетический корпус в `tests/quality-passport.test.ts`, реальный корпус — локально через CLI) |
| T9    | 16.2  | Текст изменён в Studio → пересборка → изменённая строка в ремейке, без правки кода (редактор текстов и шрифт игры) |
| T10   | 17.6  | **Закрыта в 17.6:** первая миссия Dune (`atreides_mission1`) проходится в сценариях открытой логики `dune-mission1-victory`/`dune-mission1-defeat` от меню до победы/поражения; правка логики в Studio (`patches`-diff/`overrides`) проверяется регрессией «до/после» по сценарию (синтетика и Dune-сценарии в `tests/studio-logic.test.ts`; браузерный `main.ts` по-прежнему использует generic `GameRuntime`) |
| T11   | 18.2  | **Частично закрыта в 18.2 (решение пользователя 2026-12-30):** на синтетической модели кампании в реальном Chromium пройден титул → меню → все миссии дома → финал на открытой логике без ROM/точного ядра (`remake-project`, нет `native`/`baseCore`), бюджеты в норме (`withinBudget`, `violations: []`), ноль ошибок/предупреждений; реальная извлечённая Dune-модель без placements/спавнов/дохода (TD-148, блокер перенесённого результата) — данные кампании Dune и прогон 27 миссий вынесены в этап 20. `tests/browser-e2e.test.ts`, `tests/campaign.test.ts` |
| T12   | 19.1  | **Закрыта в 19.1:** один проект Studio (синтетическая модель кампании в реальном Chromium): правка текста + палитры уровня + цели миссии → предпросмотр (PNG текста/уровня и регрессия open-logic «до/после») → `publish` (`remake-project`) → опубликованная игра играется с изменённым текстом, цветом уровня и логикой миссии (E2E на каждое измерение, `tests/browser-e2e.test.ts`) |
| T13   | 20.1  | **Подтверждена в 20.1:** конвейер `extract-all → process-all → build-remake` пройден на Sonic, паспорта качества A/B/C/D и отчёт о покрытии/пробелах построены на корпусе Dune+Sonic (A/B/C/D — на синтетическом корпусе тестов; реальные игры — C с прозрачными причинами и автоочередью; см. `docs/process/universalization-20.1-20261230.md`) |

### Риски и заранее принятые решения

- **Тайминг:** покадровой синхронизации может не хватить для raster-эффектов и H/V-счётчика → цикл-учёт M68k и точки синхронизации с VDP/аудио.
- **Экзотика ROM:** самомодифицирующийся код, код в RAM, защита от копирования, региональные проверки, SRAM → отдельные пункты в 11.2/11.4/12.3; запасная интерпретация.
- **Право:** рекомпилированный код — производная ROM; только локально; публичный артефакт — semantic-remake или сборка пользователя из своего ROM.
- **Не переинвестировать в ручную модель Dune:** текущий `GameRuntime`-срез — контракт рантайма, его ручные правила/сущности заменяются этапами 13–14.
- **Стоимость ИИ:** бюджеты на игру, ИИ не в детерминированном ядре.

### Порядок и зависимости

`8 → 9 → (10 ∥ 13 в части SDK/UI) → 11 → 12 → 13 → 14`; этап 15 идёт параллельно с 10+; 15.0a и 15.0b (обязательные) — первыми в этапе 15, до 15.2 (паспорт качества и перепрогон корпуса опираются на продуктовые браузерные гейты).

- 8 фиксирует контракт и границы сервисов, без которых модифицируемость не заложить в данные.
- 9 даёт эталон и трассы для 10, 11 и 12.
- 10 питает 11 (карта кода) и 13/14 (разметка, данные).
- 11 и 12 дают точную браузерную копию; 13 — полноценную модификацию и публикацию; 14 — автоматический ремейк.
- 15.0a/15.0b дают доверенный сигнал «продукт работает в настоящем браузере» до паспорта качества 15.2 (подэтапы, меняющие продуктовую оболочку/Studio UI, дополнительно закрываются зелёным `npm run test:e2e`).
- Программа ремейка: `16 → 17 → 18 → 19 → 20`; 16.0 (диагностика) — первым, до 16.1. 16 даёт реальный контент и редакторы графики/текстов/звука, 17 — открытую логику и игровую модель, 18 — полную кампанию Dune, 19 — сквозное редактирование и публикацию, 20 — универсализацию на Sonic и корпус. 21–22 (горизонт) — после 20.
- Закрытие каждого подэтапа — только зелёными `test + typecheck + build`.

## Этап 16: Контент настоящего ремейка (экраны, тексты, графика, звук)

**Цель:** режим `remake` перестаёт быть generic-демо и воспроизводит реальный Dune из извлечённых данных; правка текста/графики/звука в Studio видна в ремейке. Точное ядро (`fidelity`) используется только как эталон сверки и локальная подпорка, в публикуемую сборку не входит.

- **16.0 (диагностика — выполнено).** Пересобрать Dune текущим конвейером (`extract-all`, `autoconfig`, `lift-ir`, `mutability-markup`, `generate-rules`, `semantic-coverage`, `build-remake`), прогнать `remake` в браузере/headless и зафиксировать разрыв: экраны, миссии, уровни, спрайты, тексты, звук, логика, предупреждения сборки. Отчёт — [docs/process/dune-remake-gap-20261229.md](docs/process/dune-remake-gap-20261229.md) (без байтов ROM/ассетов); попутно исправлены дефекты `lift-ir` (indirect `jmp`, вызовы из CFG-блоков вне диапазона функции).
- **16.1 (реализовано).** Поток экранов: титул → меню/выбор миссии → брифинг → HUD → победа/поражение как реальные сцены пака с переходами, сверенные с эталоном по кадрам. Перед стартом — чистый прогон `extract-all` с `r2` (Docker-образ), разбор предупреждений точного ядра и бюджета сборки. Реализация: `screen-flow` v1 (`packages/contracts/src/screen-flow.ts`), захват `extractScreenFlow` встроенным эмулятором (`services/extractor/src/core/screen-flow.ts`, `extract-all` по `remake.screens`), реальные сцены и `pack.screenFlow` в Builder, фазы `select/briefing` + выбор опций + финальные сцены в `GameRuntime`/`main.ts`/generic-адаптере, бюджеты web-сборки 12/10/8 МиБ; Dune-сцены сверены с оракулом (3-битные RGB/alpha, порог 0.99: `select/briefing/victory` 1.0, `menu` 0.9998, `hud` 0.9982, `defeat` 0.993). Подробности — `knowledge/browser-remake.md`, `tests/screen-flow.test.ts`, `docs/process/dune-step-16.1-20261229.md`.
- **16.2 (реализовано).** Тексты и шрифт: извлечение строк и глифов ROM в редактируемую таблицу `texts` (ID + исходный адрес + текст), рендер шрифтом игры, слой `data`, редактор текстов в Studio. Критерий: строка, изменённая в Studio, появляется в ремейке после сборки без правки кода. Реализация: контракт `texts` v1 и JSON-шрифт 4bpp+палитра (`packages/contracts/src/texts.ts`, `pack.fonts/texts`, `scenes[].texts`), `extractTexts` (ROM-тайлы 1/4 bpp или VRAM кадра эмулятора + палитра CRAM, null-terminated ASCII строки; `extract-all` по `remake.texts`), рендер `font-renderer.ts` (глифы `fillRect`, перенос/uppercase/clear) в `main.ts` и PNG-превью Studio, редактор `text-value` (слой `data`, `text:<id>`) + маршрут `/preview/text/<id>.png`, Dune-конфиг шрифта/overlays на `menu`. Подробности — `knowledge/texts.md`, `tests/texts.test.ts`.
- **16.3 (реализовано).** Графика и уровни: реальные тайлсеты, метатайлы, палитры, спрайты/анимации и карты миссий; довести редакторы тайлов/спрайтов/палитр Studio до реальных данных. Критерий: правка тайла/палитры/спрайта видна в ремейке. Реализация: контракт `remake.graphics` и JSON тайлсета/манифест `tilesets` (`packages/contracts/src/remake-graphics.ts`), Extractor `core/remake-graphics.ts` (VDP-кадр: VRAM-тайлы, nametable plane A/B, CRAM-палитры, метатайлы, SAT-спрайты/анимации; `extract-all` по `remake.graphics`), Builder переносит `pack.tilesets[]` и применяет `data`-правки `level:<id>` к JSON-ассету уровня, Runtime рисует реальный `mission1` (уровень из VDP-кадра) в фазе HUD/level + `pixelOffsetX/Y` слоёв + спрайты level-сцены (`drawSceneSprites`), Studio — редактирование пикселя тайла (`level-tile-pixel`) + прежние `level-cell`/`level-palette-color`/`sprite-frame`/`palette-color`; Dune-конфиг: уровень `mission1` (5900-й кадр, `planeAddress` 0xC000/0xE000, `offsetX 16` + `pixelOffset 7/7`, 4 палитры, 2×2 метатайлы 40×28) и 6 VDP-спрайтов из SAT (`unit_infantry`, `unit_raider`, `cursor_brackets`, `hud_digits`, `minimap`, `minimap_marker`) с размещением 16 экземпляров на `level_mission1` в добавление к `missile`/`explosion`. Подробности — `knowledge/remake-graphics.md`, `tests/remake-graphics.test.ts`.
- **16.4 (реализовано).** Звук: боевые треки и SFX из `sound-map`, привязка к сценам, правка через слой `bindings`. Реализация: контракт `remake.audio` и манифест `remake_audio.json` (`packages/contracts/src/remake-audio.ts`), Extractor `core/remake-audio.ts` (выбор песен/SFX по id `sound-map`, проверка kind, сборка SoundBank из `sounds.patches` + существующих `sounds.music/sfx`, MIDI-экспорт музыкальных треков, манифест со сценами/cues/bindings; `extract-all` по `remake.audio`), Builder переносит треки/SFX (`audio.tracks/sfx`), `scenes[].music`, `audio.cues` и `pack.bindings`, `generic.ts`/`GameRuntime` играют музыку фаз (menu/select/briefing/hud/victory/defeat) и SFX-cues, Studio — правка звука через Project-слой `bindings` (`binding-set`/`binding-remove`, форма в `#editor-sound`, предпросмотр применяет слой `bindings`), Dune-конфиг: 4 трека (`missionTheme`, `combatTheme`, `victoryTheme`, `defeatTheme`) и 8 SFX из банка `0x0F6363`, сцены `menu/house-select/briefing/hud/victory/defeat` и cues `start/shot/hit/enemyDown/victory/defeat`. Подробности — `knowledge/remake-audio.md`, `tests/remake-audio.test.ts`.

**Результат:** все видимые и слышимые ресурсы Dune — извлечённые данные с рабочими редакторами; поток экранов совпадает с оригиналом.

## Этап 17: Игровая модель и логика ремейка

**Цель:** читаемая открытая логика Dune (не точное ядро и не сгенерированный IR-код), проверенная по точному ядру, с правкой через Studio/Mod SDK.

- **17.1 (реализовано).** Контракт data-driven игровой модели (общий, без ветвлений по id игры): карта/сетка, юниты и здания, ресурсы/экономика, цели миссии, победа/поражение, спавн/волны, кооперация сцен. Реализация: `packages/contracts/src/game-model.ts` (`game-model` v1, `.strict()`-схемы с перекрёстной валидацией, лимитами и `evaluateGameModel*` — детерминированная оценка условий, целей, спавн-триггеров и исхода миссии с приоритетом поражения), `RemakePack.gameModel` + `asset kind: "game-model"`, Builder переносит `game-model/game_model.json` с warning-фолбэком, Runtime `main.ts` и generic-адаптер используют модель (сущности/размещения/переменные/сцены/совместимые правила) без ветвлений по id игры. Подробности — `knowledge/game-model.md`, `tests/game-model.test.ts`.
- **17.2 (реализовано).** Извлечение реальных таблиц Dune (характеристики юнитов/зданий, стоимость, урон/броня, миссии, скрипты, тексты целей) через `data-map` и трассы, с `evidence`/`confidence`; недостающее — сценариями ввода. Реализация: контракт `remake.gameModel` и отчёт `game-model-extraction` v1 (`packages/contracts/src/game-model-extraction.ts`, дескрипторы `game-model`/`game-model-extraction` в `CONTRACT_DESCRIPTORS`), Extractor `core/game-model-extract.ts` (`extractGameModel`: каталог файлов ROM с `fileEnds`, INI-таблицы `construct`/`combat`/`ranking`/`houses`, сущности с `cost`/`hp`/`armor`/`damage`/`speed`/`attackRange`, миссии/скрипты/тексты целей с `evidence`/`confidence` из `data-map`, трасс `runM68kEmulator` и разбора ROM), `extract-all` пишет `extracted/<game>/game-model/{game_model.json,extraction.json}`; Dune-конфиг извлекает 27 юнитов, 19 зданий, 108 текстов, 27 миссий (3 дома × 9), 37 скриптов (`*.EMC` + `*.INI`, включая `UNIT.EMC` 19 116 байт) — все элементы `high`. Подробности — `knowledge/game-model-extraction.md`, `tests/game-model-extraction.test.ts`.
- **17.3 (реализовано).** Поток меню/миссий, ввод и выделение, камера/карта, HUD — открытые функции, сверка с эталоном на скриптовых сценариях (кадры/состояние). Реализация: контракт `open-logic` v1 (`packages/contracts/src/open-logic.ts`: `openLogicStateSchema`, `openLogicConfigSchema`/`openLogicScenarioConfigSchema`, `openLogicReportSchema`, `remake.openLogic` в `GameRemakeConfig`), Runtime `packages/runtime/src/remake/open-logic.ts` (`OpenLogicSession`, `listOpenMissionGroups`/`resolveOpenMissionSelection`, `moveOpenCursor`/`selectOpenEntityAt`/`cycleOpenSelection`, `computeOpenCamera`/`resolveOpenCamera`, `buildOpenHud`, `runOpenLogicScenario`, каталог `OPEN_LOGIC_FUNCTIONS`), dev-only сверка `services/extractor/src/oracle/open-logic-verify.ts` (`verifyOpenLogicScenario`: состояние checkpoint + кадры встроенного эмулятора против оракула); Dune-сценарий `dune-flow` (6000 кадров) даёт `passed` (кадры `menu` 0.9998 / `select` 1.0 / `briefing` 1.0 / `hud` 0.9982). Подробности — `knowledge/open-logic.md`, `tests/open-logic.test.ts`.
- **17.4 (реализовано).** Движение/приказы, бой, экономика и постройка, ИИ противника — открытые функции с пошаговой сверкой. Реализация: контракт `open-logic` расширен (`openLogicOrderSchema`, `openLogicEntityStateSchema`, `openLogicProductionEntrySchema`, `openLogicSpawnStateSchema`, `initialState.entities/faction/production`, `OpenLogicState` — `entities/production/spawns/collectedResources`, ожидания по сущностям/очереди/волнам); Runtime `remake/open-logic-sim.ts` (планирование пути, движение по местности/воздуху, приказы move/attack/hold/stop, урон/кулдаун/поиск цели, доход/storage/производство/размещение, ИИ) и `remake/open-logic.ts` (пошаговый цикл дохода → производства → спавна → ИИ → движения → боя, комбо `A+B`/`B+C`, `startProduction`, `triggerSpawn`); Dune-сценарий `dune-gameplay` (5250 кадров, реалистичные сущности из таблиц Dune, постройка `concrete`, гибель `inf1` от `raid1`, переход ИИ на `yard`); локальная сверка с оракулом (`RUN_DUNE_OPEN_LOGIC=1`) `passed: true` (состояние на `enter`/`tick`/`built`, кадры `tick`/`built` 1.0). Подробности — `knowledge/open-logic.md`, `tests/open-logic-sim.test.ts`.
- **17.5 (реализовано).** Скрипты миссий и правила победы/поражения; диспетчер `native/open/override`: точное ядро — локальный оракул, в публикуемой `remake`-сборке все игровые функции `open`. Реализация: `game-model` расширен `scripts[]` (trigger `time`/`condition`/`manual`, `repeat { everyMs, maxRuns }`, действия `setVariable`/`addResource`/`collectResource`/`spawn`/`message`/`finishMission`, перекрёстная валидация и preflight); `open-logic` v1 расширен состоянием `variables/messages/scripts`, ожиданиями и `rules: "auto"|"manual"`; Runtime `open-logic` исполняет скрипты, `collectedResources`, ручной `triggerScript`, автоматическую оценку `evaluateGameModelMission` с приоритетом поражения и `outcome` события; контракт `function-dispatch` v1 (`resolveFunctionDispatchPlan`: `local-oracle`/`published-remake`, override поверх open, native только локальный оракул), Builder проверяет план (`buildRemakeWeb` отклоняет `remake-project` с `native`/`unresolved`, пишет `build.json.functionDispatch`), Runtime `function-dispatcher`; Dune-сценарии `dune-victory`/`dune-defeat`, локальная сверка с оракулом `passed: true`. Подробности — `knowledge/open-logic.md`, `knowledge/function-dispatch.md`, `tests/open-logic-sim.test.ts`, `tests/function-dispatch.test.ts`.
- **17.6 (реализовано).** Правка логики в Studio: `patches`/`overrides` + регрессионный прогон «до/после» по сценарию; без ручного редактирования сгенерированного кода. Реализация: `BasePack.openLogic.scenarios[]` из `remake.openLogic` (`exportRemakePack`, `buildBasePackFromRemakePack(..., { openLogicScenarios })`, legacy-базы по умолчанию `[]`); `createUnifiedDiff` (`packages/contracts/src/project-patches.ts`); структурированные `StudioEdit` (`logic-mission-variable`/`logic-objective-amount`/`logic-condition-number`/`logic-resource`/`logic-type-stat`/`logic-script-value` → один unified-diff `patches`-change на ассет `game_model.json` от чистой базы с валидацией `validateGameModel`; `logic-override-set`/`logic-override-remove` → слой `overrides` с проверкой экспорта функции и контрактом из базы); `applyStudioProjectPreview` применяет `overrides`; `services/studio/src/logic-regression.ts` (`runStudioLogicRegression`, отчёт `open-logic-regression` v1: `before`/`after` по сценариям, `unchanged/changed/regression/fixed/error`, пути/значения изменений checkpoint, `beforeDigest`/`afterDigest`); маршрут `POST /studio/<game>/api/logic-regression` и авто-регрессия в ответе `/api/edit` для `patches`/`overrides`; панель `#panel-logic` (формы правок логики/override, запуск регрессии, отчёт); Dune-сценарии `dune-mission1-victory`/`dune-mission1-defeat` (меню→брифинг→уровень→победа/поражение на `atreides_mission1`). Подробности — `knowledge/studio-logic.md`, `tests/studio-logic.test.ts`.

## Этап 18: Полная кампания Dune

- **18.1 (реализовано).** Все миссии кампании, прогресс, сохранения/загрузка (`remake-save-state`), поражение/победа/финал. Реализация: Runtime `packages/runtime/src/remake/campaign.ts` (`OpenLogicCampaign` поверх `OpenLogicSession`: выбор дома/миссии по `game-model` с блокировкой закрытых миссий, прогресс по домам — пройденные миссии, следующая открытая, `finaleReached`/финал после последней миссии дома, победа → следующая миссия/финал, поражение → повтор/меню, HUD/события для аудио); `openLogicSessionStateSchema`/`campaignProgressSchema`/`remakeCampaignSaveStateSchema` (`remake-save-state` v1, `engine: "open-logic"`, прежний формат `GameRuntime` не изменён, общий `parseRemakeSaveStateDocument` для миграций), `OpenLogicSession.exportSessionState`/`importSessionState` (детерминированное продолжение со счётчиками/накопителями), `isMissionAvailable`/`previousInputMask` в опциях сессии; браузерный `main.ts` при наличии `pack.gameModel` играет кампанию на открытой логике (рендер сцен/уровня/сущностей из модели, музыка фаз и SFX пака, `?demo=1` ведёт кампанию до финала, `__remakeDebug` — `getCampaignState`/`getCampaignProgress`/`getCampaignMissions`/`getOpenLogicState`, save/load кампании), без модели — прежний generic `GameRuntime`. Тесты — `tests/campaign.test.ts` (миссии/прогресс/финал/поражение/пауза, save/load и валидация, сериализация сессии, headless-бандл `main.ts` до финала).
- **18.2 (реализовано).** Сквозной E2E в настоящем браузере: титул → меню → все миссии → финал без ROM/точного ядра; бюджеты сборки, ноль ошибок/предупреждений. Реализация: `tests/helpers/synthetic-remake-workspace.ts` — синтетическая `game-model` кампании (2 дома, 3 миссии, достижимые цели) и опция `gameModel` для workspace без `core/`; `tests/browser-e2e.test.ts` — сборка `publication: "remake-project"` без ROM/точного ядра (проверки правового контура, `functionDispatch` `published-remake/ok`, `embedded.baseCore` отсутствует, `budgets.withinBudget`/`violations: []`, `warnings: []`), затем кампания в headless Chromium клавиатурой от титула до финала дома (заблокированные миссии, все миссии дома, прогресс, финальный HUD, события фаз, save/load кампании `engine: "open-logic"` с негативом чужой игры, выход из финала с сохранением прогресса) при нулевых ошибках/предупреждениях консоли, pageerror/unhandledrejection/CSP/неудачных запросов; `main.ts` — `__remakeDebug.getCampaignHud()`; `campaign.ts` — `saveState()` сохраняет авторитетный `previousInputMask` кампании (фронт нажатия после загрузки в victory/finale, где сессия не шагала); `scripts/browser-harness.mjs` — поля кампании в `getRemakeDebugState`, авто-политика Chromium и чтение Canvas-дайджеста через копию `willReadFrequently` без предупреждений браузера. Тесты — `tests/browser-e2e.test.ts`, регрессия `previousInputMask` в `tests/campaign.test.ts`.

**Результат (закрыт с оговоркой, решение пользователя 2026-12-30):** универсальный слой кампании на открытой логике реализован и проверен сквозным E2E в Chromium на синтетической модели (титул → меню → все миссии дома → финал, без ROM/точного ядра, бюджеты сборки, ноль ошибок/предупреждений). Реальная извлечённая Dune-модель без `placements`/спавнов/дохода не доходит дальше миссии 1: реальные данные кампании Dune и прогон всех 27 миссий до финала вынесены в этап 20 (TD-148 — блокер перенесённого результата); до этого этап 18 не доказывает прохождение реальной Dune до финала.

## Этап 19: Редактирование end-to-end

- **19.1 (реализовано).** Один проект Studio: правка графики + текстов + логики → предпросмотр → `publish` → изменённая игра играется; E2E на каждое измерение. Проверено в реальном Chromium на синтетической модели кампании; подробности, изменения и ограничения — в [docs/history.md](docs/history.md), сценарий — `knowledge/browser-testing.md` (сценарий 6).
- **19.2 (реализовано).** Пользовательские сценарии правок без ручного кода (тексты, спрайты/палитры/тайлы, правила и скрипты логики) и документация: руководство в [README.md](README.md) («Правка ремейка без кода (Studio)»), E2E-сценарий 7 в `knowledge/browser-testing.md` и `tests/browser-e2e.test.ts` (спрайт/палитра/тайл и правило/скрипт → предпросмотр/регрессия → `publish` → изменённая игра в Chromium); подробности — [docs/history.md](docs/history.md), сценарий — `knowledge/browser-testing.md` (сценарий 7).

**Результат (закрыт с оговоркой):** ремейк модифицируем через Studio (правки `assets`/`data`/`patches`/`bindings` → предпросмотр/регрессия → `publish` одной кнопкой) и играется в браузере; проверено на синтетической модели (реальные данные Dune — этап 20, TD-148), `overrides`/SDK-хуки в режиме кампании не исполняются (TD-149).

**Закрытие этапа:** аудит этапа 19 — [docs/process/audit-opencode-20261230-162200.md](docs/process/audit-opencode-20261230-162200.md) (P0/P1 нет; P2 закрыты, остаточные пробелы — TD-133/TD-149/TD-150); подробности — [docs/history.md](docs/history.md).

## Этап 20: Универсализация

- **20.1 (реализовано).** Перенос конвейера на Sonic и корпус ROM, паспорта качества A/B/C/D, отчёт о покрытии и пробелах. Реализация: `extract-all`/`process-all` больше не валятся из-за опциональных секций `full-reverse` (SMPS-музыка/`logic.functions` без r2/LLM) — Sonic проходит `extract-all` → `process-all --mode remake` → `build-remake`; `quality-passport` по умолчанию берёт 240 кадров (реальные игры показывают экран после ~105–134 кадров) и читает `lifted-program.json` до 64 МиБ (реальные Dune/Sonic 20–40 МиБ); локальные Dune/Sonic получили паспорта C (меню + ядро/пак + валидные lifted/rules/markup; причины — `corpus.no-gameplay`, расхождения оракула, `semantic.coverage-missing`), `corpus-metrics` дал отчёт о покрытии и 12 пробелах, найденный OOM корпуса на длинных прогонах вынесен в TD-151. Подробности — [docs/process/universalization-20.1-20261230.md](docs/process/universalization-20.1-20261230.md), `knowledge/quality-passport.md`, [docs/history.md](docs/history.md).
- **20.2 (реализовано).** Сверка с Definition of Done из North Star; закрытие оставшихся разрывов. Реализация: устранён OOM длинных прогонов корпуса (TD-151 — `bytesToBase64` собирается кусками с одним `join`, Sonic 600 кадров ~14 с/~237 МБ heap), RetroPad-скрипты маппятся в структурированный 3-кнопочный геймпад с TH-протоколом (`start`/`a` читаются на TH=0; `start` поддержан в `corpus`/`diff-bench`/`vdp-golden`/`equivalence`), в `GameConfig` добавлен явный `corpus.input` (входит в `corpusDigest`, события вне `--frames` отбрасываются), Sonic-конфиг получил `Start` на 540-м кадре и паспорт поднялся C→B (75) при `--frames 600`, а Dune остался C (50); `quality-passport-artifacts` разбирает крупный JSON один раз (TD-152). Сверка с DoD и честный перечень оставшихся разрывов (TD-148 → 20.3, TD-149, TD-150, грейд A/семантика/эквивалентность, контент Sonic) — в [docs/process/universalization-20.2-20261230.md](docs/process/universalization-20.2-20261230.md); подробности — [docs/history.md](docs/history.md), `knowledge/quality-passport.md`, `knowledge/corpus.md`, `knowledge/differential-bench.md`.
- **20.3 (выполнено, закрывает TD-148).** Реальные данные кампании Dune (placements/спавны/доход для всех 27 миссий) и прогон всех миссий трёх домов до финала на реальной извлечённой модели (плюс автоматический локальный прогон). Реализация: `game-model` v1 расширен `missions.<id>.resources` и `faction` в `placements`/`spawns` (учитываются `OpenLogicSession`, `createInitialGameModelContext`, `buildMissionEntities`, `spawnWave`); `game-model-extraction` v1 — конфиг-управляемый декодер бинарных сценариев Genesis (`missions.scenarioFormat: genesis-scenario-v1`, `services/extractor/src/core/scenario-genesis.ts`), переносящий реальные placements юнитов/структур/стен с фракциями, spawns из подкреплений (время/локация/repeat с `maxWaves`), стартовые кредиты и квоту дома, victory/defeat из `LoseFlags`/`WinFlags`; `entities.overrides` — `storage`/`incomePerSecond`; отчёт получил `objectiveConditionKind` (`structuresDestroyed`, `resourceOrStructures`) и поля `startingCredits/placements/spawns/loseFlags/winFlags`. Dune-конфиг: `scenarioFormat` (маппинги 27 юнитов/19 структур, `houseFactions`, `victoryIgnoredBuildings`), карта 64×64, модельные параметры `Refinery.incomePerSecond.credits=300`, `buildTimeMsPerTick=50`, `repeatMaxWaves=1`; сценарии `openLogic` синхронизированы с реальными данными (credits 990/985, размещения/камера/выделение, поражение без построек). `OpenLogicCampaign.issueOrder`/`startProduction` — публичные делегаты; локальный детерминированный автоигрок и тест `tests/dune-campaign.test.ts` (`tests/helpers/dune-campaign-runner.ts`) проходят все 27 миссий (atreides/ordos/harkonnen, 9/9 → finale, 117 887 кадров суммарно) на реальной извлечённой модели (извлечение из ROM, `warnings: []`). Подробности — [docs/process/universalization-20.3-20270102.md](docs/process/universalization-20.3-20270102.md), `knowledge/game-model-extraction.md`, `knowledge/open-logic.md`; TD-148 закрыт в [docs/tech-debt.md](docs/tech-debt.md).

**Результат:** исходная идея «любой ROM → играбельный модифицируемый ремейк» подтверждена на корпусе, а не только на Dune; реальная кампания Dune (27 миссий трёх домов до финала) пройдена на извлечённой модели; честная граница DoD и открытые остатки зафиксированы в отчётах 20.2/20.3 и [docs/tech-debt.md](docs/tech-debt.md).

**Закрытие этапа:** аудит этапа 20 — [docs/process/audit-opencode-20270102-140809.md](docs/process/audit-opencode-20270102-140809.md) (P0/P1 нет; P2 закрыты: сводка техдолга 23/47/30/15/4 = 119, флаг терминатора декодера, `docs/README`, опечатка `LoseFlags`, тесты группировки >16 типов зданий и лимита 64 предупреждений); подробности — [docs/history.md](docs/history.md).

## Этап 21: Горизонт (потом)

- Поддержка других консолей (NES, SNES, Game Boy) (по вопросам)
- Экспорт в современные движки (Godot, Unity) через JSON-конфиги на основе формата Remake Pack
- Дополнительные целевые игры и расширение универсальности экстракторов

## Этап 22 (горизонт): хостинг-платформа после Dune и Sonic

**Триггер:** две полноценные игры — Dune и Sonic — прошли полный конвейер (точная копия + ремейк) и собираются локально. Черновик идей — [IDEAS.md](IDEAS.md), внедряется постепенно.

**Предусловия:** этап 15 (особенно 15.4 правовой контур — что можно хранить и отдавать; 15.3 версии контрактов и миграции; 15.5 — триггеры и контур выделения сервисов/Registry, см. `knowledge/service-extraction.md`: вернуться к выделению при появлении реальных потребителей).

**Предварительный порядок:**

1. Каталог опубликованных сборок и страница игры (раздача `/remake/<game>/`, без БД — индекс по манифесту).
2. Настройки на игру для пользователя (сначала локально в браузере, затем в аккаунте).
3. Локализация/переводы пользовательских текстов в Studio (базовый редактор текстов и рендер шрифтом — этап 16.2; для точной копии — отдельная проработка).
4. БД как индекс (SQLite): прогоны, паспорта качества, публикации; позже пользователи, проекты, моды.
5. Моды как пользовательский контент: распространение только слоёв (`project-export`), доступ по пользователям.
6. Авторизация и доступ к конкретным играм/модам.
7. Облачные сейвы, серверное логирование/реалтайм — только как адаптер хостинга поверх `remake-save-state`, не в ядре рантайма.

**Сохраняемые инварианты:** рантайм остаётся офлайн-способным (сеть — только в хост-обвязке по явному согласию); файлы и контракты — канон, БД — индекс; ROM и производные (включая базовые ассеты) не хостятся; серверные подсистемы — отдельные сервисы вне `packages/runtime`.
