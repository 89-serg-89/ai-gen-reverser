# 📋 План развития AI Genesis Reverser

> Краткий статус и план. Подробные записи «Реализовано» выполненных этапов — в [docs/history.md](docs/history.md).
> Технические форматы и ограничения — в [knowledge/README.md](knowledge/README.md).
> Архитектура монорепозитория и контрактов — в [docs/architecture.md](docs/architecture.md), команды — в [docs/cli.md](docs/cli.md).

## Выполнено: этапы 0–10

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

```
ROM ──► [A. Extractor] ──► Base Pack ──► [B. Studio/Modifier] ──► Project (слои) ──► [C. Runtime/Builder] ──► браузерная игра
         (только здесь       (неизменяемая     (визуал, звук, логика,          (общий движок + сборка)
          есть ROM)          база)             данные, механики)                точная копия ИЛИ ремейк
```

Общие пакеты: `contracts` (схемы данных), `runtime` (движок, встраивается в сборку и в предпросмотр Studio), `sdk` (Mod API). Позже опционально `registry` (каталог баз и проектов с версиями).

**Структура монорепозитория:**

- `packages/contracts` — zod-схемы `BasePack`, `Project`, слоёв, трасс, паспорта качества; стабильные ID, contentHash, версии схем и миграции.
- `packages/runtime` — браузерный движок без Node-зависимостей: рендер (Canvas/WebGL), звук (AudioWorklet), ввод, игровой цикл, память с оригинальной раскладкой, HLE-устройства, диспетчер функций, headless-режим.
- `packages/sdk` — публичный Mod API: доступ к сущностям, кадру, вводу, звуку, ассетам, событиям; регистрация хуков, привязок, замен функций; тестовые хелперы.
- `services/extractor` — всё, что знает про ROM/r2/эмулятор-эталон/LLM-разбор: авторазбор, трассы, извлечение ассетов/данных/звука, разметка, рекомпиляция, эталонные прогоны, паспорт качества.
- `services/studio` — проекты пользователя: слои правок, редакторы, живой предпросмотр, регрессии, перебазирование, ИИ-ассистент по проекту.
- `services/builder` — сборка «Base + Project» в финальный пак и статический бандл (`build-remake`), headless-проверки сборки.

**Сервис A. Extractor — «вытащить из ROM всё, что можно».** Навыки: инспекция ROM; авторазбор без ручного конфига (трассы, карта кода, таблицы данных); извлечение графики/палитр/спрайтов/уровней/звука; рекомпиляция логики; **разметка изменяемости** (стабильные ID, имена сущностей и функций, адреса переменных, точки-хуки, сигнатуры, зависимости); эталонные трассы; паспорт качества A/B/C/D. Выход — `Base Pack`: ассеты, сцены, уровни, таблицы, шрифты; точное ядро (локально, не в git); открытая логика; разметка (`entities`, `functions` с адресом/именем/сигнатурой/реализацией, `bindings`, `hooks`, `dataTables`, `scenes`); эталонные трассы/скриншоты/звуковые отпечатки; предупреждения и паспорт качества.

**Сервис B. Studio / Modifier — «доработать игру по извлечённым данным».** Проект = слои поверх неизменяемой базы:

| Слой        | Что меняет                                                                         | Нужно ли понимать код игры |
| ----------- | ---------------------------------------------------------------------------------- | -------------------------- |
| `assets`    | палитры, тайлы, спрайты, шрифты, музыка, SFX, UI                                   | нет                        |
| `data`      | статы юнитов, цены, тексты, таблицы спавна, клетки уровней                         | нет                        |
| `bindings`  | «показывай игрока моим спрайтом», «замени HUD» — через адреса/сущности из разметки | нет                        |
| `hooks`     | свой код на события: кадр, ввод, спавн, урон, смена сцены                          | минимально (API движка)    |
| `overrides` | замена конкретной функции игры своей реализацией с тем же контрактом               | да, одну функцию           |
| `patches`   | правка уже открытой логики в читаемом TS                                           | да                         |
| `new`       | новые ассеты, сущности, сцены, механики, режимы                                    | да                         |

Навыки: визуал поверх точной копии (логика оригинальная, картинка/HUD свои); замена звука; логика от хука до замены подсистемы; данные и уровни; живой предпросмотр (hot reload); автоматическая регрессия эталонных сценариев (неизменённое — должно совпасть, изменённое — новая норма); ИИ-ассистент, обязанный подтверждать изменения headless-прогоном; перебазирование на новую версию Base Pack с отчётом конфликтов. Выход — `Modified Pack` (Base + слои) и статическая браузерная сборка.

**Сервис C. Runtime / Builder.** Рендер, звук FM/PSG/PCM, ввод, игровой цикл, сохранения; два исполнителя логики (точное ядро на HLE-железе и открытая логика), переключаемые по подсистемам; Mod SDK; сборка статики без Node/сети/ROM; headless-режим для проверок и ИИ.

**Контракт модифицируемости:**

1. **Стабильные ID:** адрес происхождения (`rom:0x1234`, `vram:...`, `scene:title`) + `contentHash`; слои ссылаются на ID, не на позиции массивов.
2. **База неизменяема:** Studio может только создавать слой.
3. **Порядок применения слоёв:** база → данные → привязки → хуки → замены → патчи → новое; конфликты обнаруживаются явно.
4. **Проверяемость:** у базы эталонные трассы, у проекта — свои; замена принимается только при соблюдении контракта и прохождении тестов.
5. **Граница ROM:** в типах Studio нет ROM-полей; ROM-инструменты не импортируются.
6. **Перебазирование:** новая версия Extractor → новый Base Pack → слои накатываются автоматически, конфликты — списком.

### ~~Этап 8: Границы сервисов и контракт модифицируемости (~2–3 недели)~~ (реализовано)

**Что делаем:**

- **8.1.** Монорепо-пакеты `contracts`, `runtime`, `sdk`, `extractor`, `studio`, `builder`; жёсткие границы импортов (правила/линтер/тесты на запрет импортов).
- **8.2.** Схема `BasePack` v2: ассеты, точное ядро, открытая логика, разметка (`entities/functions/bindings/hooks`), трассы, паспорт качества; стабильные ID и contentHash.
- **8.3.** Схема `Project`: слои `assets/data/bindings/hooks/overrides/patches/new`, версии, происхождение, порядок применения, разрешение конфликтов.
- **8.4.** Разделение кода: всё про ROM/r2/эмулятор → Extractor; всё про игру и правки → Studio; Runtime не знает ни о том, ни о другом.
- **8.5.** `remake-export`/`build-remake` переводятся на сборку «Base + Project»; текущий Dune-пак становится первым Base Pack.
- **8.6.** SDK v0: чтение сущностей, подписка на события, доступ к ассетам, безопасная регистрация хуков; headless-тест «хук меняет поведение, неизменённое совпадает».

**Результат:** два чётких сервиса и слоистый формат проекта; Dune открывается как проект и уже может менять ассеты и данные без ROM.

Подробные записи «Реализовано (8.1–8.6)» — в [docs/history.md](docs/history.md#этап-8-границы-сервисов-и-контракт-модифицируемости).

### ~~Этап 9: Оракул и трассы (Extractor) (~4–6 недель)~~

**Что делаем:**

- **9.1.** Headless-эталон (проверенный эмулятор как dev-инструмент, фиксация версии и лицензии; в продукт не входит).
- **9.2.** Полный M68k в проекте: все инструкции, исключения, прерывания, режимы; тесты на стандартных наборах.
- **9.3.** VDP: регистры, VRAM/CRAM/VSRAM, плоскости, окно, SAT, DMA, H/V-счётчики, прерывания; растеризация кадра из состояния.
- **9.4.** Z80 + YM2612 + SN76489 + DAC, handshake 68k↔Z80, сверка PCM с эталоном.
- **9.5.** Формат `HardwareTrace` (zod, версионируемый): дельты VDP, звук, ввод, снимки RAM, покрытие кода.
- **9.6.** Дифференциальный стенд «наш эмулятор vs эталон»: первый расходящийся кадр, RAM-diff, звуковой diff; кэш эталонных трасс локально, не в git.
- **9.7.** Корпусный прогон ROM (синтетика, homebrew, локально доступные игры): сколько запускается, доходит до меню, до геймплея.

**Результат:** любой ROM детерминированно запускается, есть эталон и трасса для сравнения.

Подробные записи «Реализовано (9.1–9.7)» — в [docs/history.md](docs/history.md#этап-9-оракул-и-трассы).

### Этап 10 (продолжение): авторазбор без конфига — 10.6 (реализовано)

10.1–10.6 реализованы (см. выше).

**Результат:** новая игра разбирается сама; Dune-специфика помечена как необязательная; метрики по корпусу считаются `corpus-metrics`.

### Этап 11: Рекомпиляция — точное ядро (Extractor + Runtime) (~4–6 недель)

**Что делаем:**

- **11.1 (реализовано).** M68k → IR с точной семантикой флагов; бэкенды TS (читаемость) и WASM (скорость/размер) из одного IR; AOT на сборке пака (`m68k-ir`, `m68k-ts-backend`, `m68k-wasm-backend`, `m68k-native-core`, CLI `recompile`, AOT в `extract-all`; подробности — `knowledge/m68k-ir.md`).
- **11.2 (реализовано).** Линковка всей программы: код, данные, код в RAM, jump-таблицы, косвенные вызовы с проверкой границ (`m68k-linked-program`, `m68k-linked-core`, `recompile --link`, `linked-core.json`, halt `indirect-bounds` в TS/WASM; подробности — `knowledge/m68k-linked-program.md`).
- **11.3 (реализовано).** HLE-устройства и модель памяти/прерываний/таймеров; покадровая синхронизация (`hle-genesis.ts`: ROM/work RAM зеркала, VDP/звук/контроллеры, `HleInterruptController`, `HleTimerController`, `GenesisHleSystem`; `m68k-hle-runtime.ts`: `runM68kHle`, доставка IRQ по маске SR, `STOP`/пробуждение, банки SSP/USP в TS/WASM-бэкендах, покадровые `inputFrames`/`vdpFrames`; CLI `recompile --link --run <frames> [--region ntsc|pal]`; подробности — `knowledge/hle-genesis.md`).
- **11.4 (реализовано).** Дифференциальная эквивалентность с оракулом на скриптах и fuzz-сценариях (`oracle/differential-equivalence.ts`, `m68k-equivalence` v1, CLI `equivalence`); векторные исключения compiled-ядра (`TRAP`/`TRAPV`/`CHK`/`ILLEGAL`/`LINE-A/F`/`DIV0`/trace) и запасная динамическая интерпретация нестатических случаев (`M68kState`) с автоматической пометкой адресов/диапазонов/причин/самомодификации (подробности — `knowledge/m68k-equivalence.md`).
- **11.5 (реализовано, с оговоркой).** Артефакт «точное ядро» (`exact-core` v1) в Base Pack локально, не в git: `assets/core/{exact-core.json,linked-core.json,program.linked.*}` как base-only ассеты, `core { mode: "recompiled", artifact, functions[] }`; карта функций с реализациями для диспетчера (`markup.functions` + `resolveBasePackFunctionMap`, слияние `open`/`native`); экспорт из `extracted/<game>/core/` в `remake-export`, `recompile --link`/`extract-all` пишут `exact-core.json` (подробности — `knowledge/exact-core-base-pack.md`). Артефакт и карта готовы. Историческая проверка 11.5 (777 функций, 59/60 кадров, RAM 1/2) уточнена в 12.6: на Dune 789 функций (источник `pointer`), VDP-кадры и RAM совпадают с оракулом, аудио эквивалентно по объективным метрикам (см. 12.6).

**Результат:** артефакт точного ядра и карта реализаций готовы для Runtime (11.5); исполнение любого ROM точно на переносимом рантайме и полная эквивалентность Dune (T4) — цель этапа 12 (закрыта на Dune в 12.6 по кадрам/RAM/аудио-метрикам, с оговоркой о sample-based звуке и приближённой модели тактов `M68kState`).

### Этап 12: Браузерное железо (Runtime) (~3–5 недель)

**Что делаем:**

- **12.1 (реализовано).** VDP-рендерер Runtime (`packages/runtime/src/core/vdp.ts`, Extractor реэкспортирует): модель/рендер из VRAM/CRAM/регистров — плоскости, окно, спрайты/приоритеты, скролл, shadow/highlight, палитровые линии/тени (`normal=2c`, `shadow=c`, `highlight=c+7`, RGB8 по шкале 0..15; merge-LUT S/H как в GPGX), палитровые циклы (`applyCramPaletteCycles`), DMA (68k→VDP, fill, copy), H/V-счётчики и прерывания; палитровый режим `reg0 & 4` как в GPGX; HScroll-сдвиг плоскостей вправо (`world = screen - scroll`) как в GPGX; снимки `vdp-state` v1 (`packages/contracts/src/vdp-state.ts`); Canvas 2D backend (`putImageData`, целочисленный масштаб); golden-сверка с оракулом `vdp-golden` v1 (`services/extractor/src/oracle/vdp-golden.ts`, CLI `vdp-golden`, synthetic probe: тайлы/плоскости/окно/скролл/спрайты/S-H и 1-битная палитра — 100% квантованных пикселей, скипы без оракула); подробности — `knowledge/vdp-renderer.md`. WebGL-бэкенд не реализован (Canvas 2D); Runtime-подключение сцен/точного копирования — 12.4.
- **12.2 (реализовано).** Аудио в AudioWorklet: YM2612 + SN76489 + DAC, `GenesisAudioHardware` (общий тракт, покадровый аккумулятор `frameStartSample`, захват PCM, команды по сэмплам и DAC-поток), AudioWorklet-процессор из самодостаточной фабрики + клиент `attachGenesisAudioWorklet`, HLE Z80-драйвер `HleZ80SoundDriver` (`SoundBank` → регистры YM2612/SN76489/DAC); Extractor реэкспортирует модели/железо, Z80-интерпретатор с 12.4 — в Runtime; подробности — `knowledge/audio-hardware.md`.
- **12.3 (реализовано; тайминги уточнены в 12.6).** Ввод/регионы/сейвы: клавиатура/W3C-геймпад 3/6 кнопок (12-битная маска `x/y/z/mode` в Runtime, TH-протокол MK-1653-50 в `GenesisControllerPad`, структурированные `inputFrames` и регистры портов данных/управления в HLE/эмуляторе, сырые байты сохранены); регионы NTSC/PAL (в 12.3 было 488 тактов/строка, 127856/152744 тактов/кадр; с 12.6 — точная сетка GPGX 128006/152923 тактов/кадр, `ceil(line*3420/7)`); SRAM картриджа по заголовку `"RA"` (64 КБ, приоритет над ROM-зеркалом, снимки, HLE `summary().sram`, эмулятор `includeSramMemory`/`emulate_m68k`); save state `remake-save-state` v1 (`GameRuntime.saveState/loadState`); `GenesisHleSystem.reset()`/`GenesisMemory.reset()` с сохранением SRAM и `GameRuntime.reset()`; подробности и ограничения — `knowledge/input-regions-saves.md`.
- **12.4 (реализовано).** Сцены `native` в паке: `kind: "native"` + `remakeNativeSceneSchema` (`artifact`, `region`, `controller`, `exceptionMode: halt|vector`, `entryAddress?`, `maxFrames?`, `captureAudio`), `files.romImage` (`program.linked.rom`) в `exact-core` v1, автосцена при экспорте (`exportRemakePack`/`GameConfig.remake.native`) и встраивание base-only ядра/ROM в `runtime.js` только при наличии native-сцены (`embedded.baseCore`; при `enabled:false` ROM в web-сборку не попадает); HLE Genesis/Z80/звук перенесены в Runtime (`core/{hle-genesis,genesis-sound,z80}.ts`), исполнение WASM-ядра (`core/native-core-wasm.ts`, `core/native-core-session.ts` — `NativeCoreSession`: кадр VDP/прерывания/STOP/векторные исключения/живой ввод 3-6 кнопок/PCM), режим точной копии в `main.ts` (`?mode=fidelity`, Canvas 2D VDP, звук через `ScriptProcessorNode`), переключатель `fidelity`/`remake` (`#mode-button`, `__remakeDebug.getMode/setMode/getNativeState`); подробности и ограничения (нет динамического fallback в браузере, приближённые HLE-тайминги, точность Dune/60 fps — 12.5) — `knowledge/native-scenes.md`.
- **12.5 (реализовано).** Производительность и headless: батч-исполнение WASM-ядра с ленивой синхронизацией HLE (`NativeCoreSession`, `getCycles`, `GenesisVdp.cyclesUntilNextLineBoundary`) — локальный Dune ~146–159 fps (было ~20–30); `runNativeHeadless` (`remake/native-headless.ts`) и `?headless=1&frames=N` (без Canvas/RAF/сети, `getHeadlessReport`); бюджеты размера сборки (`build.json.budgets`, `DEFAULT_REMAKE_WEB_BUDGETS`, встраивание только `exact-core`/`linked-core`/WASM/ROM без IR/TS-исходников) и бюджеты старта/fps (`maxStartupMs 2000`, `maxFrameMs 1000/60`); корпус в браузере `corpus --browser [--audio] [--max-startup-ms/--max-frame-ms]` → отчёт `browser-corpus` v1 с классификацией `starts/menu/gameplay/failed` и `performance`; подробности и ограничения — `knowledge/runtime-performance.md`.
- **12.6 (реализовано, с оговоркой): доведение точной копии до T4 и звук режимов.**
  - **Динамические цели линковки (сделано).** В `m68k-linked-program` добавлен источник точки входа `pointer` (указатель на код в памяти: граница кода + линейный проход до терминатора). Dune компилирует 789 функции (было 777; 32054 инструкции, 352 codeRegions, 63 jump-таблицы, 61 косвенный сайт, 279 сегментов данных), `indirect-bounds` закрыт: `recompile --link` и браузерный `fidelity` проходят 420 кадров до `frame-limit` без halt и без fallback.
  - **Точность HLE-таймингов (сделано).** Региональная сетка GPGX (`3420 MCLK/строка / 7`: NTSC 128006, PAL 152923; `lineBoundaryCycles = ceil(n*3420/7)`); VDP `vblank-first` (VINT +110 H32/+113 H40, подавление в кадре 0), геометрия кадра с лагом 1 кадр, RGB565, асинхронный DMA Fill/Copy по строкам и 68k-DMA-стол; скомпилированные ядра — точные статические/динамические такты GPGX (EA/ветви/DBcc/Scc/сдвиги/биты/CHK/MUL/DIV, bus-refresh `refreshCycles` +2), HLE-прерывания 50..59 тактов, старт CPU в кадре 0 на `112066/123792`, синхронизация машины без двойного refresh, serial-регистр банка Z80. Dune: 420 кадров VDP-дайджестов 0 расхождений (первое визуальное изменение — кадр 113), RAM-снимки 0 отличий байт, `equivalence` 60 кадров — `equivalent` (кадры 60/60, RAM 1/1); `emulator`/`M68kState` остаются на прежней приближённой модели тактов (оговорка).
  - **Аудио-эквивалентность точной копии (сделано, приближённая модель).** YM2612 ladder effect (+768 DC в тишине), EG-модель GPGX, панорама L+R при сбросе, gain 0.217, исходное отображение слотов регистров. PCM 420 кадров: 309098 vs 309097 stereo-кадров; boot-блип кадров 0–4 RMS совпадает ~1%, музыка стартует на кадре 365; RMS ratio 0.97 (60 кадров 0.99), корреляция огибающей 0.9999/0.99, лаговая корреляция 0.9999/0.75. `differential-equivalence` сравнивает PCM объективно (`rms`, `envelope`, `alignment`, `maxAbsDelta`, `tolerance`, `reasons`), а не по SHA-256; mismatch-код `audio`; оракул нормализует work RAM swap-ом 16-битных слов; `corpus --browser --audio`/WAV-сравнение доступны. Звук — sample-based и не побитово идентичен оракулу (оговорка).
  - **Звук ремейка и режимов (сделано).** `AudioEngine` на HLE-тракте (`HleZ80SoundDriver` + `GenesisAudioHardware`, YM2612/PSG/DAC); при входе в `fidelity` музыка ремейка ставится на паузу, SFX останавливаются, при возврате — музыка возобновляется, очередь PCM очищается; `__remakeDebug.getAudioState()` и тест `tests/native-mode.test.ts` проверяют изоляцию режимов.
  - **DoD 12.6:** T4 на Dune закрыта по VDP-кадрам (420/420), RAM (0 отличий байт) и аудио по объективным метрикам без fallback; переключение режимов не даёт продолжения звука другого режима. Открытый дефект 25.12 закрыт: `fidelity` больше не молчит из-за `indirect-bounds` (музыка с кадра 365), `remake` использует HLE-тракт; остаётся оговорка о приближённости sample-based синтеза и модели тактов `M68kState`.

**Результат:** браузерный Runtime с VDP/звуком/HLE и точной копией Dune: сцены `native` (WASM exact-core) и `remake` исполняются в браузере; на Dune VDP-кадры (420/420) и RAM совпадают с оракулом без fallback, звук эквивалентен по объективным метрикам (sample-based модель приближённая), режимы изолированы по звуку. Это **не** «готовый продукт»: точная копия не побитовая по звуку, `M68kState`-эмулятор сохраняет приближённые такты, WebGL-бэкенд не реализован, а текущий режим ремейка — каркас-демо (2 сцены, 3 logic-функции, 0 уровней, 3 сущности), а не восстановленная оригинальная игра. Играбельный точный продукт — после этапов 13–14.

### Этап 13: Полный Mod SDK и Studio (~4–6 недель)

**Что делаем:**

- **13.1 (реализовано).** Разметка изменяемости в Extractor: `mutability-markup` v1 (`services/extractor/src/core/mutability-markup.ts`, контракт `packages/contracts/src/mutability-markup.ts`, CLI `mutability-markup`, отчёт в `extracted/<game>/analysis/mutability_markup.json` и перенос в Base Pack.markup через `markupExtras`): сущности/функции, привязки адресов памяти с ролями (`player/camera/hp/inventory/score/timer/input/state/other`) и доступом, события и точки-хуки `MOD_HOOK_REGISTRY`; для неразобранных игр — функции и RAM-адреса по трассам эмулятора (стек исключается, кластеры ≤64 байт). Подробности/ограничения — `knowledge/mutability-markup.md`.
- **13.2 (реализовано).** Слой `bindings`: `RemakePack.bindings` (`RemakePack.bindings` виды `entity/sprite/scene/palette/sound`, валидация ссылок), проекция из Project/Base markup в `assembleRemakePack` (`pack.bindings`, `RemakeAssemblyError` на неизвестные цели), `PresentationBindings` в Runtime: подмена спрайтов сущностей/сцен, отображаемой сцены title/menu/фона, палитры тайлового уровня, палитры VDP точной копии (`palette:vdp` → `paletteOverride` на рендере без изменения CRAM/логики), треков/SFX; события/снимки/трассы `GameRuntime` неизменны; `getBindingsState()`. Подробности/ограничения — `knowledge/bindings.md`.
- **13.3 (реализовано).** `overrides`: замена функции по имени/адресу с контрактом (входы/выходы/регистры/память), проверка совместимости и трасс (`function-contracts.ts`: `checkFunctionContractCompatibility`/`verifyOverrideTraces`; `RemakePack.overrides[]`; `assembleRemakePack` — цель по ID/имени/адресу, наследование контракта, `RemakeAssemblyError` на несовместимость/трассу, `report.overrides`; Runtime `FunctionOverrideRegistry`, `__remakeDebug.getOverridesState()`). Подробности/ограничения — `knowledge/overrides.md`.
- **13.4 (реализовано).** Studio UI: дерево сцен/ассетов/данных, редакторы палитр/спрайтов/уровней/звука, инспектор сущностей, timeline трасс, diff кадров, предпросмотр с hot reload, панель конфликтов и регрессий (`services/studio/src/{studio-workspace,studio-preview,studio-edit,png,studio-render,studio-client-source,studio-routes,http}.ts`, маршруты `/studio/...`, `StudioEdit` → слои `project.json` без изменения базы, CSP `script-src 'self'`; тесты — `tests/studio-ui.test.ts`). Подробности/ограничения — `knowledge/studio-ui.md`.
- **13.5 (реализовано).** `patches` поверх открытой логики; перебазирование проекта на новую версию Base Pack: цели `function`/`open`/`asset` (плюс подсказки `name`/`address`), TS/diff/text-патчи с проверкой экспорта функции (`project-patches.ts`), перебазирование с переносом целей по `previousBase`, повторным применением unified diff со сдвигом строк и переписыванием заголовков хунков под новую базу, проверкой контрактов override/целей `data`/`assets`/`bindings`/`hooks`, отчётом конфликтов (`ProjectRebaseReport`), auto-rebase в `exportRemakePack`, CLI `rebase-project`, Studio `POST /studio/<game>/api/rebase` и применение `patches` в предпросмотре. Подробности/ограничения — `knowledge/patches-rebase.md`; тесты — `tests/patches-rebase.test.ts` + дополнения `tests/base-project-export.test.ts`/`tests/studio-ui.test.ts`.
- **13.6 (реализовано).** ИИ-ассистент Studio: `services/studio/src/{studio-assistant,studio-headless}.ts`, `POST/GET /studio/<game>/api/assistant`, панель Studio UI; контекст собирается только из Base Pack/разметки/SDK (без ROM/диска/сети), ответ LLM валидируется zod, действия — `StudioEdit` или SDK-хук (`MOD_HOOK_REGISTRY`, только `before`/`after`); handler исполняется в изолированном `vm`-контексте (`codeGeneration` strings/wasm off, только примитивный JSON payload/effects, таймаут 200 мс на вызов); каждое изменение применяется к Project и подтверждается детерминированным headless-прогоном `GameRuntime` с SDK-хуками (сравнение digest двух запусков, бюджет 12000 кадров на запрос), при провале отклоняется; конкурентное изменение `project.json` → 409. LLM-провайдер остаётся в Extractor и внедряется в `startWebServer` из CLI (`OPENAI_API_KEY`). Контекст LLM без `core`-ассетов/ROM-путей. Подробности/ограничения — `knowledge/studio-assistant.md`; тесты — `tests/studio-assistant.test.ts`.
- **13.7 (реализовано).** Публикация: сборка модифицированной игры одной кнопкой (`POST /studio/<game>/api/publish`, панель `#panel-publish` в Studio UI, внедряемый `StudioPublishService` поверх `buildRemakeWeb`, проверка проекта/базы/конфликтов → 409, без сервиса 503); экспорт проекта (JSON-слои) отдельно от базы: `project-export` v1 (`packages/contracts/src/project-export.ts`, `includes: { baseAssets:false, romImage:false }`), Builder `exportProject` → `extracted/<game>/remake/project-export.json`, CLI `export-project [game] [--project] [--output]`, Studio `POST /studio/<game>/api/export-project` и ссылка на `/raw/...`. Подробности/ограничения — `knowledge/publish-export.md`; тесты — `tests/publish-export.test.ts`.

**Результат:** игру можно полноценно дорабатывать и публиковать; база обновляема. Этап 13 закрыт (13.1–13.7).

### Этап 14: Автоматический семантический ремейк (~6–10 недель)

**Что делаем:**

- **14.1 (реализовано).** Автоаннотация и подъём IR в читаемый TS по подсистемам: `lifted-program` v1 (`packages/contracts/src/lifted-program.ts`) + `services/extractor/src/core/{ir-lift,ir-lift-ts}.ts` — детерминированный подъём `m68k-linked-program`/ROM в отдельные TS-функции с `runtime.ts` и модулями подсистем (`input/movement/ai/combat/hud/menu/map/audio/video/system/other`), автоимена из markup/config/code-map, аннотации портов (контроллеры/VDP/YM2612/Z80), RAM-привязок по ролям, сегментов данных и вызовов, классификация подсистем с confidence/evidence и распространением по графу вызовов, структурированные циклы/переходы (при пересечении CFG — локальный диспетчер `state.pc`); CLI `lift-ir` и автоматическая запись в `extract-all` (`extracted/<game>/lifted/lifted-program.json` + `*.ts`). Подробности/ограничения — `knowledge/semantic-lift.md`; тесты — `tests/lifted-program.test.ts`.
- **14.2 (реализовано).** Миграция «удушающим» методом: отчёт `subsystem-migration` v1 (`packages/contracts/src/subsystem-migration.ts`) и движок `services/extractor/src/core/subsystem-migration.ts` — фиксированный порядок `input → movement → ai → combat → hud → menu → map`, пошаговая замена функций очередной подсистемы из `lifted-program` сгенерированными из IR TS-функциями (тот же `M68kTsBodyEmitter`, `state.steps++`/bus-refresh/`state.pc`, проверки `indirect-bounds`) поверх точного WASM-ядра в `runM68kHle`, эталонный прогон и сверка по каждому кадру (SHA-256 VDP-кадров и RAM), регистрам/тактам/остановке/прерываниям и опционально PCM; подсистема закрепляется только при совпадении и покрытии функций, при расхождении/неисполнении — `failed`, следующие — `pending`; CLI `migrate-subsystems <rom> [lifted] [--linked] [--output] [--id] [--frames] [--region] [--input-masks] [--audio] [--max-steps] [--no-ram-discovery] [--fallback] [--skip-coverage]` → `extracted/<game>/lifted/subsystem-migration.json` (path-guard). Подробности/ограничения — `knowledge/semantic-migration.md`; тесты — `tests/subsystem-migration.test.ts`.
- **14.3 (реализовано).** Автогенерация правил и данных без адаптеров под игру: `generated-rules` v1 (`packages/contracts/src/generated-rules.ts`) + движок `services/extractor/src/core/generated-rules.ts` (`generateRules`) — детерминированно без LLM и игровых ветвлений собирает `GameplayAsset` и правила с `confidence`/`evidence` из `code-map`/`data-map`/`mutability-markup`/`lifted-program` и ручных патчей (`GameConfig`/`GameplayAsset`): сущности/фракции/статы (fallback-игрок), размещения от spawn/вьюпорта, правила игрока/победы/поражения/миссии/спавна/подсистем, таблицы с чтением строк из ROM, числовые константы, entry points и тексты-метаданные; CLI `generate-rules <rom> [output] [--game-config] [--gameplay] [--markup] [--lifted] [--code-map] [--data-map] [--id]` пишет `extracted/<game>/gameplay/{generated-rules.json,gameplay.json}` (path-guard), `extract-all` вызывает автоматически после `lift-ir`. Studio использует единый обобщённый `createGameSlice` → `createGenericSlice` и один demo-скрипт; Dune-адаптер (`games/dune/`) удалён. Подробности/ограничения — `knowledge/generated-rules.md`; тесты — `tests/generated-rules.test.ts`.
- **14.4 (реализовано).** Метрика «доля пересказанного кода» по каждой игре и рост от версии к версии: `semantic-coverage` v1 (`packages/contracts/src/semantic-coverage.ts`) + движок `services/extractor/src/core/semantic-coverage.ts` (`computeSemanticCoverage`) — детерминированно считает знаменатель по всем функциям/статическим инструкциям `lifted-program` v1, а числитель — по подтверждённым свидетельствам: `migrated`-функциям `subsystem-migration` v1 (со сверкой `liftedProgramHash`/ROM/game) и входному манифесту пересказа `semantic-retelling` v1 (`manual|generated|override`, селекторы `functionId`/`entryAddress`/`name`, `sourceSha256`, evidence); доля по инструкциям (`share`, 6 знаков), счётчики функций/инструкций, разбивка по подсистемам (`complete`), `history[]` версий с `growth` (`deltaShare`/`deltaRetold*`) и суммарный `summary` (`complete` только при 100% функциях и инструкциях, все подсистемы `complete`); валидатор проверяет агрегаты, канонический порядок `kinds`, арифметику дельт истории, последний снимок = `sources`/`summary`, `contentHash`. CLI `semantic-coverage <rom> [lifted] [--migration <path>] [--retellings <path>] [--previous <path>] [--output <path>] [--id <id>] [--version <label>] [--reset-history]` пишет `extracted/<game>/analysis/semantic-coverage.json` (path-guard, symlink-проверки), при повторном запуске читает существующий отчёт/`--previous` и добавляет/идемпотентно заменяет версию; Dune — эталон 100% (все функции пересказаны, история показывает рост от 0% до 100%, без игровых ветвлений в коде). Подробности/ограничения — `knowledge/semantic-coverage.md`; тесты — `tests/semantic-coverage.test.ts`.

**Результат:** автоматический семантический ремейк извлекается и измеряется детерминированно: IR/TS-подъём (14.1), удушающая миграция с проверкой точным ядром (14.2), правила/данные без адаптеров (14.3) и метрика доли пересказанного кода с историей версий (14.4); Dune — эталон 100% по метрике (через `migrated`/манифест пересказа, без захардкоженных игровых ветвлений).

### Этап 15: Фабрика и корпус (параллельно с 10+)

**Что делаем:**

- **15.0a (реализовано; обязательно, первым в этапе 15). E2E-обвязка продукта в настоящем браузере.** Закрывает разрыв между `node:vm`-заглушкой (`tests/helpers/headless-remake.ts`) и реальным браузером: сейчас собранный продукт (`remake/web`, `dist/web`, Studio UI) проверяется только структурно (строки в бандле, HTML) и через мок DOM/Canvas/RAF; `corpus --browser` — это Node + WASM, а не браузер. Делаем dev-only Playwright (Apache-2.0, браузеры в gitignored-каталоге по образцу `workspace/oracle/`, не в продукте/Remake Pack/браузерной сборке; `tests/boundaries.test.ts` запрещает импорт playwright из `packages`/`services`), общую библиотеку-обвязку (HTTP-сервер Studio на эфемерном порту, запуск собранных артефактов на синтетической фикстуре без ROM и ассетов Dune, сбор отчёта: ошибки консоли/`unhandledrejection`/`securitypolicyviolation`, `__remakeDebug.*`, дайджесты кадров) и сценарии: страница поднимается без ошибок и с непустым канвасом; `?headless=1&frames=N` в реальном браузере даёт тот же дайджест, что `runNativeHeadless` в Node (перекрёстная сверка, а не самопроверка); `?mode=fidelity`/переключение кнопкой, ввод, save/load, `?demo=1`; сквозной сценарий Studio: правка → revision → `POST /studio/<game>/api/publish` → открыть `/remake/<game>/` в том же браузере и увидеть изменение. Гейт — отдельная команда `npm run test:e2e` (`skipIf` без установленного браузера), чтобы `npm test` в Docker оставался быстрым и зелёным; эталоны — только дайджесты/метаданные (PNG-скриншоты допустимы только синтетической фикстуры), реальный Dune — локально. Подробности/ограничения — `knowledge/browser-testing.md`; тесты — `tests/browser-e2e.test.ts`; строка в `AGENTS.md` (команда). Реализовано: `scripts/browser-harness.mjs` (+ `.d.mts`), `scripts/fetch-browser.mjs` (`npm run e2e:install`, gitignored `workspace/browsers/`), `vitest.e2e.config.ts` / `npm run test:e2e`, `__remakeDebug.saveState/loadState` в `main.ts`, `REMAKE_OUT_DIR` в `scripts/build-web.mjs`; границы — `tests/boundaries.test.ts`.
- **15.0b (реализовано; обязательно). MCP-сервер верификации продукта локально.** Dev-only `scripts/mcp-browser.mjs` (или отдельный пакет вне `workspaces`) на `@modelcontextprotocol/sdk` поверх той же обвязки 15.0a, подключается в `opencode.json` как локальный MCP; продукт/Remake Pack/браузерную сборку не затрагивает. Семантические инструменты: `serve_build`/`close` (эфемерный localhost-сервер для `workspace/extracted/<game>/remake/web` или `dist/web`), `open` (`?mode=fidelity`, `?demo=1`, `?headless=1&frames=N`), `report` (`getHeadlessReport`/`getAudioState`/`getMode`/`getNativeState` + ошибки консоли и CSP), `frame_digest` (сверка с `runNativeHeadless`), `screenshot` (PNG в gitignored `workspace/`), `input` (клавиши/геймпад на N кадров), `publish` (правка → публикация → перезагрузка и проверка изменения). Безопасность: только localhost-сервер, поднятый самим MCP, только `workspace/` через path-guard, никаких произвольных URL/путей. Generic Playwright MCP можно использовать рядом; проектный MCP даёт семантические инструменты поверх `__remakeDebug`. Результаты MCP — не гейт: закрытие подэтапа всё равно только `test + typecheck + build + test:e2e`. Подробности — `knowledge/browser-testing.md` (MCP-раздел); тесты — `tests/mcp-verify.test.ts` (список тулов/схемы/отказ на чужие URL и пути, `skipIf` без браузера). Реализовано: `scripts/mcp-browser.mjs` (8 тулов), `@modelcontextprotocol/sdk` в devDependencies корня, запись `mcp.browser-verify` в `opencode.json`, `tests/mcp-verify.test.ts` (без браузера и браузерные сценарии), `tests/helpers/synthetic-remake-workspace.ts` (общая синтетическая фикстура с 15.0a); границы — `tests/boundaries.test.ts`.
- **15.1 (реализовано).** Очередь «обработать всё»: контракт `process-queue` v1 + `process-queue-cache` v1 (`packages/contracts/src/process-queue.ts`), движок `services/extractor/src/core/process-queue.ts` (`runProcessQueue`, `discoverProcessQueueInputs`) и CLI `process-all [--mode exact|remake] [--jobs n] [--no-scan] [--rom <path>]... [--force] [--dry-run] [--output <path>] [--cache <path>]`: обход `workspace/roms` (детерминированно, без symlink-детей) и явные ROM, кэш по хэшу ROM+режим+игра с `pipelineVersion` (старый кэш игнорируется с предупреждением) и проверкой ключевых выходов (`core/` + манифесты; сверка sha ROM из `linked-core.json`/`exact-core.json`, когерентность манифестов; для `remake` — и `pack.game` с ассетами `pack.json`), дедупликация одинаковых ROM, параллельные дочерние задачи (1..16), продолжаемость после прерывания (`pending` + атомарная запись кэша/отчёта после каждой задачи, `SIGINT`/`SIGTERM`), режимы «только точная копия» (`exact` → `recompile --link` в `extracted/<game>/core/`) и «с ремейком» (`remake` → `extract-all`), коллизии `game` → `failed`; общее определение игры вынесено в `core/game-identity.ts`. Подробности/ограничения — `knowledge/process-queue.md`; тесты — `tests/process-queue.test.ts`.
- **15.2 (реализовано).** Паспорт качества A/B/C/D, кластеризация ошибок («одна причина — много игр»), автоочередь доработок, перепрогон корпуса после каждого улучшения: контракт `quality-passport` v1 (`packages/contracts/src/quality-passport.ts`) + движок `services/extractor/src/core/{quality-passport,quality-passport-artifacts}.ts` + CLI `quality-passport [--rom <path>]... [--no-scan] [--frames n] [--region ntsc|pal] [--oracle] [--output <path>] [--tool-fingerprint <label>] [--improvement <label>] [--force-rerun]` → `extracted/corpus/passport.json`: грейды A (gameplay + согласованное точное ядро + валидный Remake Pack + полные lifted/rules/markup/`semantic-coverage` + подтверждённая оракулом/`equivalence` точная копия), B (играбельное ядро/пак с пробелами верификации/пересказа), C (только starts/menu или gameplay без ядра/пака), D (`failed`/`no-display`); причины нормализуются без путей/чисел/хэшей и кластеризуются (`clusters[]`), очередь (`queue[]`) ранжирует причины по числу игр с ростом грейда (`expectedChanges[]`, `potentialBestGrade`, `action`, пересчёт потенциала для каждой причины отдельно); `rerun` с fingerprint (`frames/region/compareOracle/toolFingerprint` + версии правил/контракта), `improvement` и историей до 100 запусков + `changes` (улучшенные/ухудшенные грейды, закрытые/новые/оставшиеся причины); без изменений — кэш, после улучшения (`--tool-fingerprint`/`--improvement`/`--force-rerun`) — автоматический перепрогон `runCorpus` и пересборка паспортов; ошибки `extracted/queue/report.json` прикрепляются к игре как не-гейт причина; артефакты читаются безопасно (realpath/запрет symlink/лимиты, парсеры контрактов, сверка `rom.sha256`). Подробности/ограничения — `knowledge/quality-passport.md`; тесты — `tests/quality-passport.test.ts`.
- **15.3.** Бюджеты на игру (время, размер, стоимость ИИ), версионирование контрактов и миграции.
- **15.4.** Правовой контур: ROM и производные только локально; публикуется проект-ремейк или пользовательская сборка из своего ROM.
- **15.5.** Опционально позже: отдельные сервисы/HTTP и Registry при появлении реальных потребителей.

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
- Закрытие каждого подэтапа — только зелёными `test + typecheck + build`.

## Этап 16: Горизонт (потом)

- Поддержка других консолей (NES, SNES, Game Boy) (по вопросам)
- Экспорт в современные движки (Godot, Unity) через JSON-конфиги на основе формата Remake Pack
- Дополнительные целевые игры и расширение универсальности экстракторов

## Этап 17 (горизонт): хостинг-платформа после Dune и Sonic

**Триггер:** две полноценные игры — Dune и Sonic — прошли полный конвейер (точная копия + ремейк) и собираются локально. Черновик идей — [IDEAS.md](IDEAS.md), внедряется постепенно.

**Предусловия:** этап 15 (особенно 15.4 правовой контур — что можно хранить и отдавать; 15.3 версии контрактов и миграции; 15.5 выделение сервисов/Registry).

**Предварительный порядок:**

1. Каталог опубликованных сборок и страница игры (раздача `/remake/<game>/`, без БД — индекс по манифесту).
2. Настройки на игру для пользователя (сначала локально в браузере, затем в аккаунте).
3. Редактор текстов/переводов в Studio (слой `data`; для точной копии — отдельная проработка рендера текста).
4. БД как индекс (SQLite): прогоны, паспорта качества, публикации; позже пользователи, проекты, моды.
5. Моды как пользовательский контент: распространение только слоёв (`project-export`), доступ по пользователям.
6. Авторизация и доступ к конкретным играм/модам.
7. Облачные сейвы, серверное логирование/реалтайм — только как адаптер хостинга поверх `remake-save-state`, не в ядре рантайма.

**Сохраняемые инварианты:** рантайм остаётся офлайн-способным (сеть — только в хост-обвязке по явному согласию); файлы и контракты — канон, БД — индекс; ROM и производные (включая базовые ассеты) не хостятся; серверные подсистемы — отдельные сервисы вне `packages/runtime`.
